/**
 * 并发闸门：每个账号的「在飞」上限 + 大请求体的单飞。
 *
 * 池子是「每请求现挑一个号」的，挑号时只看冷却与失败次数，不看**此刻有几个请求
 * 正压在这个号上**。于是同一个号会同时收下七八个流式请求，上游按并发判超限，
 * 一起 429，池子再把整个号冷却掉——表现就是「明明还有别的号，却突然全线限流」。
 *
 * 两个旋钮，都可用环境变量覆盖：
 *
 * - `DSH_XDPOOL_ACCOUNT_CONCURRENCY`（默认 3）：单账号同时在飞上限。超了就排队
 *   等空位，不报错——排队比拒绝更接近用户预期，`signal` 取消时直接退出。
 * - `DSH_XDPOOL_BODY_THRESHOLD`（默认 200000 字节）：超过这个体量的请求体算「大
 *   请求」。大请求**同一时刻只放一个**过去，避免好几个长上下文请求一起把上游
 *   的请求体配额打满（上游那时会直接断连，比 429 更难收拾）。
 * - `DSH_XDPOOL_BODY_CONCURRENCY`（默认 1）：上面那条的单飞宽度，调大即允许多个
 *   大请求并行。
 *
 * 大请求排队等不到时就抛 {@link PoolBusyError}，调用方回 503 `request_body_busy`
 * 并带上「别自动重试」的头——这一类失败重试也没用，只会把队列压得更死。
 */

/** 503 与响应头里用的稳定错误码。 */
export const POOL_BUSY_CODE = 'request_body_busy'

/** 排队超时后抛出的「现在真的挤不进去」。 */
export class PoolBusyError extends Error {
  readonly code = POOL_BUSY_CODE
  /** 建议客户端多久之后再试（毫秒）。 */
  readonly retryAfterMs: number
  constructor(message: string, retryAfterMs = 1000) {
    super(message)
    this.name = 'PoolBusyError'
    this.retryAfterMs = retryAfterMs
  }
}

/** 小工具：正整数环境变量，坏值退回默认。 */
function envInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number.parseInt(raw, 10)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

/**
 * 请求体的字节数估算。
 *
 * 走 `JSON.stringify` 而不是读 `Content-Length`：走到这一步时 body 已经被解析成
 * 对象了，长度是「上游将看到的」那个近似值——比客户端声称的长度更可信。
 * 估算失败（循环引用等）算 0，即「不当作大请求」，绝不因为估不出大小就拒绝。
 */
export function bodyBytesOf(value: unknown): number {
  try {
    if (value === undefined || value === null) return 0
    if (typeof value === 'string') return Buffer.byteLength(value, 'utf8')
    return Buffer.byteLength(JSON.stringify(value), 'utf8')
  } catch {
    return 0
  }
}

interface Waiter {
  resolve: () => void
  reject: (error: unknown) => void
  signal: AbortSignal | undefined
  onAbort: (() => void) | undefined
}

/** 一个「最多 N 个在飞」的计数闸门，带取消安全的排队。 */
class CountingGate {
  private inFlight = 0
  private readonly waiting: Waiter[] = []
  constructor(private readonly limit: number) {}

  get active(): number {
    return this.inFlight
  }
  get queued(): number {
    return this.waiting.length
  }

  /** 拿一个位置；`signal` 取消时以 `abortReason` 退出队列。 */
  async acquire(signal: AbortSignal | undefined, abortReason: unknown): Promise<void> {
    if (signal?.aborted === true) throw abortReason
    if (this.inFlight < this.limit) {
      this.inFlight += 1
      return
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal, onAbort: undefined }
      if (signal !== undefined) {
        waiter.onAbort = () => {
          const at = this.waiting.indexOf(waiter)
          if (at >= 0) this.waiting.splice(at, 1)
          reject(abortReason)
        }
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      this.waiting.push(waiter)
    })
  }

  release(): void {
    const next = this.waiting.shift()
    if (next !== undefined) {
      if (next.signal !== undefined && next.onAbort !== undefined) {
        next.signal.removeEventListener('abort', next.onAbort)
      }
      // 位置直接转交给队首，`inFlight` 不变。
      next.resolve()
      return
    }
    this.inFlight = Math.max(0, this.inFlight - 1)
  }
}

/** 池级并发闸门。一个 shim 一份，跨请求共享。 */
export class ConcurrencyGate {
  private readonly accounts = new Map<string, CountingGate>()
  private readonly body: CountingGate
  readonly accountLimit: number
  readonly bodyThreshold: number
  readonly bodyLimit: number

  constructor(options: { accountLimit?: number; bodyThreshold?: number; bodyLimit?: number } = {}) {
    this.accountLimit = options.accountLimit ?? envInt('DSH_XDPOOL_ACCOUNT_CONCURRENCY', 3)
    this.bodyThreshold = options.bodyThreshold ?? envInt('DSH_XDPOOL_BODY_THRESHOLD', 200_000)
    this.bodyLimit = options.bodyLimit ?? envInt('DSH_XDPOOL_BODY_CONCURRENCY', 1)
    this.body = new CountingGate(this.bodyLimit)
  }

  private gateFor(accountId: string): CountingGate {
    let gate = this.accounts.get(accountId)
    if (gate === undefined) {
      gate = new CountingGate(this.accountLimit)
      this.accounts.set(accountId, gate)
    }
    return gate
  }

  /**
   * 占用 `accountId` 的一个在飞位置，返回释放函数（幂等）。
   *
   * 同一个账号的第 `limit + 1` 个请求会在这里排队；`signal` 一取消就退出队列，
   * 抛 `signal.reason`，调用方按「请求被取消」处理即可。
   */
  async acquireAccountSlot(accountId: string, signal?: AbortSignal): Promise<() => void> {
    const gate = this.gateFor(accountId)
    await gate.acquire(signal, signal?.reason ?? new DOMException('aborted', 'AbortError'))
    let released = false
    return () => {
      if (released) return
      released = true
      gate.release()
    }
  }

  /**
   * 小请求直接返回 `undefined`（不占任何位置）；大请求占一个单飞位置。
   *
   * 大请求排不进去时抛 {@link PoolBusyError}——调用方回 503，并告诉客户端别
   * 自动重试。
   */
  async acquireBodySlot(bytes: number, signal?: AbortSignal, queueTimeoutMs = 30_000): Promise<(() => void) | undefined> {
    if (bytes < this.bodyThreshold) return undefined
    const callerReason = signal?.reason ?? new DOMException('aborted', 'AbortError')
    const timeout = AbortSignal.timeout(queueTimeoutMs)
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    try {
      await this.body.acquire(combined, callerReason)
    } catch (error) {
      // 只有「调用方自己取消」才算取消；排队超时是「现在满」，要让上层回 503。
      if (signal?.aborted === true) throw callerReason
      throw new PoolBusyError(
        `request body of ~${Math.round(bytes / 1024)} KiB is larger than the ${Math.round(this.bodyThreshold / 1024)} KiB single-flight threshold and the slot stayed busy for ${Math.round(queueTimeoutMs / 1000)}s`,
        1000,
      )
    }
    let released = false
    return () => {
      if (released) return
      released = true
      this.body.release()
    }
  }

  /** 卡片/诊断用：当前压在各账号上的请求数。 */
  snapshot(): { accounts: Record<string, { active: number; queued: number }>; body: { active: number; queued: number } } {
    const accounts: Record<string, { active: number; queued: number }> = {}
    for (const [id, gate] of this.accounts) accounts[id] = { active: gate.active, queued: gate.queued }
    return { accounts, body: { active: this.body.active, queued: this.body.queued } }
  }
}
