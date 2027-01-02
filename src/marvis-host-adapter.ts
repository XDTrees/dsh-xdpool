/**
 * Marvis as a host adapter — the fifteenth login channel.
 *
 * Registered the same way every other channel is (`ctx.llm.registerAdapter`), because the model
 * PICKER reads that registry and nothing else. The wire is `marvis-upstream.ts`.
 *
 * WHAT IS DIFFERENT ABOUT THIS CHANNEL
 *
 *   - The account is an OAuth session (QQ or WeChat), not a cookie jar, and every request has to
 *     carry the device id it was authorised on.
 *   - `model` takes a slot name, and the reply reports the real model it routed to. The display
 *     name here is the REAL model, so a reader can tell what answered; the id stays the slot.
 *
 * @module dsh-xdpool/marvis-host-adapter
 */
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  ToolCallId,
  LlmAdapter,
  LlmError,
  QUOTA_EXCEEDED_CODE,
  ReasoningEffortId,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  MarvisSignatureError,
  normalizeMarvisUskeyMode,
  type MarvisAccount,
  type MarvisUskeyMode,
} from './marvis-protocol.ts'
import { MARVIS_MODELS, canonicalMarvisModelId, findMarvisModel } from './marvis-models.ts'
import { resolveImageCapability, type ImageOverride } from './model-visibility.ts'
import {
  MarvisError,
  isTransientMarvisInvalidParameter,
  marvisChat,
  nextBeijingMidnight,
  setMarvisWalletObserver,
  type MarvisDelta,
  type MarvisFirstLineOption,
  type MarvisImageResolver,
  type MarvisResult,
  type MarvisWallet,
} from './marvis-upstream.ts'
import { refreshMarvisAccount, MarvisRefreshExpiredError } from './marvis-refresh.ts'
import { saveMarvisAccount } from './marvis-store.ts'
import { recordMarvisServedModel } from './marvis-served-model.ts'
import {
  clearMarvisDeviceCooldown,
  marvisDeviceCooldownEpoch,
  marvisDeviceCooldownRemaining,
  marvisDeviceKey,
  noteMarvisDeviceCooldown,
  resetMarvisDeviceCooldownsForTest,
} from './marvis-cooldown.ts'

/** The provider id the picker groups by. */
export const MARVIS_PROVIDER_ID = 'marvis'

/** The name the picker shows. */
export const MARVIS_PROVIDER_NAME = '腾讯 Marvis'

/** The output ceiling the slots declare. */
const MAX_OUTPUT_TOKENS = 32_000

/** The ladder's display names. */
const EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: '低',
  mid: '中',
  high: '高',
  max: '最高',
}

export interface MarvisHostAdapterOptions {
  /** The stored account, read per call so a sign-in is visible without a restart. */
  account: () => Promise<MarvisAccount | undefined>
  /**
   * Optional multi-account provider for automatic failover, risk cooldown, and
   * configurable per-account soft-cap rotation. Falls back to `[await account()]`.
   */
  accounts?: () => Promise<readonly MarvisAccount[]>
  /**
   * Optional per-account daily token soft cap (e.g. `4_000_000`).
   * `0` (default) disables soft-cap rotation while keeping failover active.
   */
  softCapTokens?: () => number
  /**
   * Reads one durable image attachment into a `data:` URL.
   *
   * The bytes live in the host's attachment store, which only the plugin context can reach — so
   * the wiring supplies this and the adapter stays free of filesystem knowledge.
   */
  readImage?: MarvisImageResolver
  /**
   * 首行改写的当前配置。
   *
   * 以 getter 传入而不是值：设置页改完立刻生效，不必重启宿主 —— 与账号读取同一个理由。
   */
  firstLine?: () => MarvisFirstLineOption
  /**
   * uskey 生成模式；缺省 auto。每次请求现读，改设置立刻生效。
   * `local` 是旧设置里的已移除模式，仍允许透传，进入请求前会被归一为 auto。
   */
  uskeyMode?: () => MarvisUskeyMode | 'local'
  /**
   * 卡片上取消勾选的模型 id（同 `doubaoDisabledModels` 的语义）。
   *
   * 以 getter 传入：卡片改完立刻生效。`listModels()` 据此收窄选择器；
   * `stream()` 也据此拒绝 —— 旧对话里残留的选择绕过了卡片，但它不能被放行。
   */
  disabled?: () => readonly string[]
  /**
   * 卡片上逐模型设定的图像开关（与其它渠道同一份设置）。
   *
   * `describe()` 是选择器与附件准入共同读的那一处，所以覆写只在这里生效一次；
   * 以 getter 传入，卡片改完立刻可见。缺省返回 undefined 就沿用模型的 `vision`。
   */
  imageOverride?: (modelId: string) => ImageOverride | undefined
  /** 诊断日志：原生签名失败时调用，由宿主接到自己的 logger。 */
  log?: (message: string) => void
}

/** 到期前 5 分钟就算过期，和上游 refresh 的 lead time 一致。 */
const REFRESH_MARGIN_MS = 5 * 60_000
const MARVIS_DAILY_QUOTA_TOKENS = 10_000_000
const MARVIS_DEFAULT_RISK_COOLDOWN_MS = 180_000

interface MarvisUsageEntry {
  used: number
  total: number
  available: number
  resetAt: number
  syncedAt: number
  localDelta: number
}

const marvisUsageTracker = new Map<string, MarvisUsageEntry>()
const marvisCooldownUntil = new Map<string, number>()
const marvisFatalAuthOpenids = new Set<string>()
let marvisActiveFillOpenid: string | undefined
let marvisRoundRobinLastOpenid: string | undefined

/** Risk/rate-limit per-account cooldown duration in ms (env `DSH_MARVIS_RISK_COOLDOWN_MS`). */
export function marvisRiskCooldownMs(): number {
  const raw = Number.parseInt(process.env['DSH_MARVIS_RISK_COOLDOWN_MS'] ?? '', 10)
  return Number.isFinite(raw) && raw >= 0 ? raw : MARVIS_DEFAULT_RISK_COOLDOWN_MS
}

/**
 * Effective soft-cap token threshold: explicit config getter > env `DSH_MARVIS_SOFT_CAP_TOKENS` > `0` (off).
 */
export function resolveMarvisSoftCapTokens(configured?: number): number {
  if (typeof configured === 'number' && Number.isFinite(configured) && configured > 0) {
    return Math.min(MARVIS_DAILY_QUOTA_TOKENS, Math.floor(configured))
  }
  const raw = Number.parseInt(process.env['DSH_MARVIS_SOFT_CAP_TOKENS'] ?? '', 10)
  return Number.isFinite(raw) && raw > 0 ? Math.min(MARVIS_DAILY_QUOTA_TOKENS, raw) : 0
}

/** Record a live wallet snapshot into the in-memory usage tracker. */
export function recordMarvisWalletSnapshot(openid: string, wallet: MarvisWallet | undefined): void {
  if (openid === '' || wallet === undefined || wallet.error !== undefined) return
  marvisFatalAuthOpenids.delete(openid)
  const now = Date.now()
  marvisUsageTracker.set(openid, {
    used: Math.max(0, Number(wallet.used) || 0),
    total: Math.max(0, Number(wallet.total) || 0),
    available: Math.max(0, Number(wallet.available) || 0),
    resetAt: typeof wallet.resetAt === 'number' && wallet.resetAt > now ? wallet.resetAt : nextBeijingMidnight(now),
    syncedAt: now,
    localDelta: 0,
  })
}

setMarvisWalletObserver(recordMarvisWalletSnapshot)

/** Read effective daily usage for an account (resets automatically at next Beijing midnight). */
export function effectiveMarvisUsage(openid: string, nowMs: number = Date.now()): {
  known: boolean
  used: number
  total: number
  available: number
  exhausted: boolean
} {
  const entry = marvisUsageTracker.get(openid)
  if (entry === undefined) {
    return { known: false, used: 0, total: 0, available: 0, exhausted: false }
  }
  if (nowMs >= entry.resetAt) {
    return { known: false, used: 0, total: entry.total, available: entry.total, exhausted: false }
  }
  const used = entry.used + entry.localDelta
  const total = entry.total
  const available = total > 0 ? Math.max(0, total - used) : Math.max(0, entry.available - entry.localDelta)
  const exhausted = total > 0 && used >= total
  return { known: true, used, total, available, exhausted }
}

/** Record billable token usage from a finished turn into the in-memory tracker. */
export function recordMarvisTurnUsage(
  openid: string,
  usage: { input: number; output: number; cached: number } | undefined,
  nowMs: number = Date.now(),
): void {
  if (openid === '' || usage === undefined) return
  const cached = Math.max(0, Number(usage.cached) || 0)
  const rawInput = Math.max(0, Number(usage.input) || 0)
  const nonCachedInput = cached > 0 ? Math.max(0, rawInput - cached) : rawInput
  const output = Math.max(0, Number(usage.output) || 0)
  // Marvis bills cached input at 0x and non-cached input/output at 0.5x.
  const billable = Math.ceil((nonCachedInput + output) * 0.5)
  const prev = marvisUsageTracker.get(openid)
  if (prev !== undefined && nowMs < prev.resetAt) {
    prev.localDelta += billable
  } else {
    marvisUsageTracker.set(openid, {
      used: 0,
      total: MARVIS_DAILY_QUOTA_TOKENS,
      available: Math.max(0, MARVIS_DAILY_QUOTA_TOKENS - billable),
      resetAt: nextBeijingMidnight(nowMs),
      syncedAt: 0,
      localDelta: billable,
    })
  }
}

/** Mark an account as daily-quota exhausted until next Beijing midnight. */
export function markMarvisQuotaExhausted(openid: string, nowMs: number = Date.now()): void {
  if (openid === '') return
  const prev = marvisUsageTracker.get(openid)
  const total = prev !== undefined && prev.total > 0 ? prev.total : MARVIS_DAILY_QUOTA_TOKENS
  marvisUsageTracker.set(openid, {
    used: total,
    total,
    available: 0,
    resetAt: prev !== undefined && prev.resetAt > nowMs ? prev.resetAt : nextBeijingMidnight(nowMs),
    syncedAt: nowMs,
    localDelta: 0,
  })
}

/** Put an account into cooldown after risk/rate-limit errors. */
export function markMarvisAccountCooldown(openid: string, durationMs: number, nowMs: number = Date.now()): void {
  if (openid === '' || durationMs <= 0) return
  const until = nowMs + durationMs
  const prev = marvisCooldownUntil.get(openid) ?? 0
  if (until > prev) marvisCooldownUntil.set(openid, until)
}

/** Reset in-memory scheduling state (for deterministic unit tests). */
export function resetMarvisSchedulingStateForTest(): void {
  marvisUsageTracker.clear()
  marvisCooldownUntil.clear()
  marvisFatalAuthOpenids.clear()
  marvisActiveFillOpenid = undefined
  marvisRoundRobinLastOpenid = undefined
  resetMarvisDeviceCooldownsForTest()
}

/**
 * 设备还在 4100404 冷却里时给出的失败。
 *
 * 与上游那句「风控拦截」分开写：这一条是**本地**拒绝 —— 请求根本没出网，用户等窗口过去就好，
 * 换账号也没用（上游按设备判）。
 *
 * 文案刻意说「整机」而不是「换号」：冷却键是设备 guid（`marvisDeviceKey`），同一台机器上
 * 所有 Marvis 账号共用它。写成「换个号再试」会把人推去做一件既没有用、又会把风控窗口
 * 拖长的事（`marvis-cooldown.ts` 里 0.2.61 的实测结论）。
 */
function marvisDeviceCooldownFailure(remainingMs: number, cause?: MarvisError): LlmError {
  const minutes = Math.max(1, Math.ceil(remainingMs / 60_000))
  const prefix = cause === undefined ? 'Marvis 这台设备刚被上游风控拦截。' : `${cause.message}\n`
  return new LlmError(
    `${prefix}已按设备冷却：这台机器上的所有 Marvis 账号共用一个设备标识，`
      + `请整机等待，约 ${String(minutes)} 分钟后重试；冷却期内换号也没有用。`,
    'PERMISSION',
    cause === undefined ? {} : { status: cause.status, cause },
  )
}

function cyclicOrderFrom<T>(list: readonly T[], startIndex: number): T[] {
  if (list.length <= 1 || startIndex <= 0) return [...list]
  return [...list.slice(startIndex), ...list.slice(0, startIndex)]
}

function nextCyclicInSubset(
  fullList: readonly MarvisAccount[],
  subset: readonly MarvisAccount[],
  afterOpenid: string | undefined,
): MarvisAccount[] {
  if (subset.length === 0) return []
  if (subset.length === 1) return [...subset]
  const subsetSet = new Set(subset.map(a => a.openid))
  const orderedInFull = fullList.filter(a => subsetSet.has(a.openid))
  if (orderedInFull.length === 0) return [...subset]
  const anchorIdx = typeof afterOpenid === 'string' && afterOpenid !== ''
    ? fullList.findIndex(a => a.openid === afterOpenid)
    : -1
  if (anchorIdx === -1) return orderedInFull
  for (let step = 1; step <= fullList.length; step += 1) {
    const cand = fullList[(anchorIdx + step) % fullList.length]
    if (cand !== undefined && subsetSet.has(cand.openid)) {
      const pos = orderedInFull.findIndex(a => a.openid === cand.openid)
      return cyclicOrderFrom(orderedInFull, pos)
    }
  }
  return orderedInFull
}

/**
 * Order candidate accounts according to health, cooldown, and optional soft-cap threshold.
 *
 * - When `softCapTokens > 0`:
 *   1. `fill-cap`: stay on the current active account until its usage reaches `softCapTokens`,
 *      then move to the next under-cap healthy account.
 *   2. `round-robin`: once all healthy accounts reached `softCapTokens`, rotate cyclically across
 *      accounts with remaining daily quota.
 * - When `softCapTokens <= 0`: keep stored order for healthy accounts with automatic failover.
 */
export function selectOrderedMarvisAccounts(
  candidateAccounts: readonly MarvisAccount[],
  softCapTokens: number,
  nowMs: number = Date.now(),
): { phase: 'fill-cap' | 'round-robin' | 'ordered' | 'fallback'; ordered: MarvisAccount[] } {
  const authScoreOf = (a: MarvisAccount): number => {
    if (marvisFatalAuthOpenids.has(a.openid)) return 3
    if (a.expiresAt > 0 && nowMs >= a.expiresAt) return a.refreshToken ? 1 : 2
    return 0
  }
  const tierA: MarvisAccount[] = []
  const tierB: MarvisAccount[] = []
  const tierC: { acc: MarvisAccount; rank: number }[] = []

  for (const acc of candidateAccounts) {
    const authScore = authScoreOf(acc)
    const usage = effectiveMarvisUsage(acc.openid, nowMs)
    const cooledDown = (marvisCooldownUntil.get(acc.openid) ?? 0) > nowMs
    if (authScore <= 1 && !usage.exhausted && !cooledDown) {
      if (softCapTokens > 0 && usage.used < softCapTokens) tierA.push(acc)
      else tierB.push(acc)
    } else {
      const rank = authScore >= 3 ? 4 : authScore === 2 ? 3 : usage.exhausted ? 2 : 1
      tierC.push({ acc, rank })
    }
  }
  tierC.sort((x, y) => x.rank - y.rank)
  const fallbackC = tierC.map(x => x.acc)

  if (softCapTokens <= 0) {
    if (tierB.length > 0) return { phase: 'ordered', ordered: [...tierB, ...fallbackC] }
    return { phase: 'fallback', ordered: fallbackC }
  }

  if (tierA.length > 0) {
    const activeIdx = typeof marvisActiveFillOpenid === 'string'
      ? tierA.findIndex(a => a.openid === marvisActiveFillOpenid)
      : -1
    const orderedA = activeIdx !== -1
      ? cyclicOrderFrom(tierA, activeIdx)
      : nextCyclicInSubset(candidateAccounts, tierA, marvisActiveFillOpenid)
    const head = orderedA[0]
    if (head !== undefined) marvisActiveFillOpenid = head.openid
    const orderedB = nextCyclicInSubset(candidateAccounts, tierB, marvisRoundRobinLastOpenid)
    return { phase: 'fill-cap', ordered: [...orderedA, ...orderedB, ...fallbackC] }
  }
  if (tierB.length > 0) {
    const orderedB = nextCyclicInSubset(candidateAccounts, tierB, marvisRoundRobinLastOpenid)
    const head = orderedB[0]
    if (head !== undefined) marvisRoundRobinLastOpenid = head.openid
    return { phase: 'round-robin', ordered: [...orderedB, ...fallbackC] }
  }
  return { phase: 'fallback', ordered: fallbackC }
}

/**
 * 把 Marvis 的失败归因翻译成宿主认识的 `LlmError` 码。
 *
 * 宿主对 `AUTH` / `QUOTA` / `RATE_LIMIT` 有固定文案，所以登录过期、配额用完、风控拦截
 * 必须用各自的字面量；风控、普通 403 与内容过滤用 `PERMISSION` 让上游原文透出，不能被渲染成
 * 「密钥无效」或「额度用完」。`QUOTA_EXCEEDED_CODE` 的字面量是 `QUOTA`，直接引用常量。
 */
export function marvisLlmFailure(error: Error): Error {
  if (error instanceof MarvisError) {
    const code = error.kind === 'auth'
      ? 'AUTH'
      : error.kind === 'quota'
        ? QUOTA_EXCEEDED_CODE
        : error.kind === 'rate_limit'
          ? 'RATE_LIMIT'
          : error.kind === 'risk' || error.kind === 'forbidden' || error.kind === 'content'
            ? 'PERMISSION'
            : error.kind === 'context_window'
              ? CONTEXT_WINDOW_EXCEEDED_CODE
              : error.kind === 'model_unavailable' || error.kind === 'invalid_request'
                ? 'INVALID_REQUEST'
                : 'SERVER'
    return new LlmError(error.message, code, { status: error.status, cause: error })
  }
  if (error instanceof MarvisSignatureError) {
    // 本地出票失败：不是账号或配额问题，重试不会自愈；保留原文让用户看到修法。
    return new LlmError(error.message, 'INVALID_REQUEST', { cause: error })
  }
  return error
}

/**
 * The adapter.
 *
 * `listModels` answers EMPTY when no account is stored — the same gate every other channel has.
 * Without it a deleted account would leave its group in the picker forever, offering models that
 * cannot answer.
 */
export class MarvisHostAdapter extends LlmAdapter {
  private readonly options: MarvisHostAdapterOptions
  /** 同一条签名失败只记一次日志，避免每次请求刷屏。 */
  private readonly logged = new Set<string>()

  constructor(options: MarvisHostAdapterOptions) {
    super()
    this.options = options
  }

  override providerInfo(_provider: string): LlmProviderInfo {
    return { id: MARVIS_PROVIDER_ID, name: MARVIS_PROVIDER_NAME }
  }

  private async loadAccounts(): Promise<readonly MarvisAccount[]> {
    if (this.options.accounts !== undefined) {
      const list = (await this.options.accounts()).filter(a => a.accessToken !== '')
      if (list.length > 0) return list
    }
    const single = await this.options.account()
    return single !== undefined && single.accessToken !== '' ? [single] : []
  }

  /**
   * 卡片上关掉的模型 id。
   *
   * 每次现读：设置是 volatile 的，卡片改完宿主不必重启 —— 与账号读取同一个理由。
   * 未接 getter（老装配、测试）时是空集，即「一个都没关」，也就是这个功能出现之前的行为。
   */
  private disabledIds(): ReadonlySet<string> {
    if (this.options.disabled === undefined) return new Set<string>()
    try {
      const ids = new Set<string>()
      for (const id of this.options.disabled()) {
        if (typeof id !== 'string' || id === '') continue
        ids.add(canonicalMarvisModelId(id))
      }
      return ids
    } catch {
      // 读设置抛错不该把整个选择器打空：当作「没有关任何模型」继续。
      return new Set<string>()
    }
  }

  override async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    const accounts = await this.loadAccounts()
    if (accounts.length === 0) return []
    const disabled = this.disabledIds()
    return MARVIS_MODELS.filter(model => !disabled.has(model.id)).map(model => this.describe(model))
  }

  override async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const known = findMarvisModel(model)
    // An unknown id is described from itself rather than refused: the upstream is the authority
    // on which slots exist, and a 400 from it names the real problem.
    return this.describe(known ?? { id: model, name: model, contextWindow: 128_000 })
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const resolved = await this.resolveModel(provider, model, signal)
    return {
      model: resolved,
      stream: (streamOptions: GenerateOptions) => this.stream(streamOptions),
    }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const stored = await this.loadAccounts()
    if (stored.length === 0) {
      throw new LlmError('还没有登录态。请在 Marvis 卡片里用 QQ 或微信登录一次。', 'auth')
    }
    const modelId = canonicalMarvisModelId(typeof options['model'] === 'string' ? options['model'] : '')
    if (modelId === '') throw new LlmError('这条请求没有指定模型', 'invalid')
    /**
     * 卡片上关掉的模型在这里也要拒。
     *
     * 选择器被 `listModels()` 收窄之后，旧对话里存着的那个模型 id 仍然能发过来
     * （会话记录、外部的模型固定、宿主缓存都会带旧值）。只靠选择器隐藏等于把
     * 「我关了它」当成一句界面上的建议 —— 用户按下的是开关，这里就该拒绝，
     * 而且要在出网前拒绝：这条请求不该花掉任何额度。
     */
    if (this.disabledIds().has(modelId)) {
      throw new LlmError(
        `模型「${modelId}」已在 Marvis 卡片上被关闭。要使用它，请在卡片的「编辑模型」里重新勾选。`,
        'INVALID_REQUEST',
      )
    }

    const messages = Array.isArray(options['messages']) ? options['messages'] as unknown[] : []
    const system = typeof options['system'] === 'string' ? options['system'] : ''
    const tools = Array.isArray(options['tools']) ? options['tools'] as unknown[] : undefined
    const temperature = typeof options['temperature'] === 'number' ? options['temperature'] : undefined
    const maxTokens = typeof options['maxTokens'] === 'number' ? options['maxTokens'] : undefined
    const stop = Array.isArray(options['stop']) ? options['stop'] as string[] : undefined
    const requested = options['reasoningEffort']
    const effort = typeof requested === 'string' && ['low', 'high', 'max'].includes(requested)
      ? requested
      : undefined
    const signal = options['signal'] instanceof AbortSignal
      ? options['signal'] as AbortSignal
      : new AbortController().signal
    const uskeyMode = normalizeMarvisUskeyMode(this.options.uskeyMode?.() ?? 'auto')
    const softCap = resolveMarvisSoftCapTokens(this.options.softCapTokens?.())
    const ordered = stored.length > 1
      ? selectOrderedMarvisAccounts(stored, softCap).ordered
      : [...stored]

    let lastFailure: Error | undefined
    for (let idx = 0; idx < ordered.length; idx += 1) {
      const candidate = ordered[idx]
      if (candidate === undefined) continue
      const hasNext = idx + 1 < ordered.length

      let usable = candidate
      if (usable.expiresAt <= Date.now() + REFRESH_MARGIN_MS) {
        try {
          usable = await refreshMarvisAccount(usable)
          await saveMarvisAccount(usable)
          marvisFatalAuthOpenids.delete(usable.openid)
        } catch (error: unknown) {
          if (error instanceof MarvisRefreshExpiredError) {
            marvisFatalAuthOpenids.add(usable.openid)
          }
          const hint = error instanceof MarvisRefreshExpiredError
            ? error.message
            : `Marvis 续期失败：${error instanceof Error ? error.message : String(error)}`
          lastFailure = new LlmError(hint, 'auth')
          if (hasNext) continue
          throw lastFailure
        }
      }

      /** 这台设备（guid）是所有账号共享的冷却键 —— 上游按设备判风控，不按账号。 */
      const deviceKey = marvisDeviceKey(usable)
      let retriedAuth = false
      while (true) {
        /**
         * 设备级冷却：冷却期内这台设备**一个请求都不发**。
         *
         * 不是「换个号再试」—— 同一台设备换号只会把风控窗口拖得更长。候选都不可用时把
         * 最后一条冷却说明抛出去，用户看到的是一句可执行的等待提示，而不是上游原文。
         */
        const cooling = marvisDeviceCooldownRemaining(deviceKey)
        if (cooling > 0) {
          lastFailure = marvisDeviceCooldownFailure(cooling)
          if (hasNext) break
          throw lastFailure
        }
        /**
         * 发请求前采集冷却版本号：本轮成功只有版本没变才允许清退避。
         * 否则「冷却触发前就在途」的旧请求晚到成功，会把刚建立的冷却清掉。
         */
        const attemptEpoch = marvisDeviceCooldownEpoch(deviceKey)
        /** Chunks are queued and drained so a long answer arrives progressively. */
        const queue: MarvisDelta[] = []
        let done = false
        let failure: Error | undefined
        let finished: MarvisResult | undefined
        /** First servedModel seen in this attempt (SSE frame callback; one record per turn). */
        let reportedServedModel: string | undefined
        let emittedAny = false

        const turn = marvisChat({
          account: usable,
          model: modelId,
          messages,
          ...(system === '' ? {} : { system }),
          ...(tools === undefined ? {} : { tools }),
          ...(this.options.readImage === undefined ? {} : { resolveImages: this.options.readImage }),
          ...(this.options.firstLine === undefined ? {} : { firstLine: this.options.firstLine() }),
          uskeyMode,
          ...(temperature === undefined ? {} : { temperature }),
          ...(maxTokens === undefined ? {} : { maxTokens }),
          ...(stop === undefined ? {} : { stop }),
          ...(effort === undefined ? {} : { reasoningEffort: effort }),
          signal,
          onServedModel: (served) => {
            if (reportedServedModel !== undefined) return
            reportedServedModel = served
            recordMarvisServedModel(modelId, served)
          },
          onDelta: delta => { queue.push(delta) },
        })
          .then((result) => { finished = result })
          .catch((error: unknown) => {
            const caught = error instanceof Error ? error : new Error(String(error))
            failure = caught
            if (caught instanceof MarvisSignatureError) {
              const line = `Marvis uskey 签名失败（模式 ${uskeyMode}）：${caught.message}`
              if (!this.logged.has(line)) {
                this.logged.add(line)
                this.options.log?.(line)
              }
            }
          })
          .finally(() => { done = true })

        let nextBlockIdx = 0
        let reasoningIdx: number | undefined
        let reasoningBuf = ''
        let textIdx: number | undefined
        let textBuf = ''
        interface ToolBlock {
          index: number
          callId: string
          name: string
          args: string
          announced: boolean
        }
        const toolBlocks = new Map<number, ToolBlock>()

        function* closeOpenContent(): Generator<StreamChunk> {
          if (reasoningIdx !== undefined) {
            yield { type: 'block-end', index: reasoningIdx, block: { type: 'reasoning', text: reasoningBuf } }
            reasoningIdx = undefined
            reasoningBuf = ''
          }
          if (textIdx !== undefined) {
            yield { type: 'block-end', index: textIdx, block: { type: 'text', text: textBuf } }
            textIdx = undefined
            textBuf = ''
          }
        }

        while (!done || queue.length > 0) {
          const next = queue.shift()
          if (next === undefined) {
            if (done) break
            await Promise.race([turn, new Promise(resolve => setTimeout(resolve, 20))])
            continue
          }
          emittedAny = true

          if (next.type === 'reasoning') {
            if (textIdx !== undefined) {
              yield { type: 'block-end', index: textIdx, block: { type: 'text', text: textBuf } }
              textIdx = undefined
              textBuf = ''
            }
            if (reasoningIdx === undefined) {
              reasoningIdx = nextBlockIdx++
              reasoningBuf = ''
              yield { type: 'block-start', index: reasoningIdx, blockType: 'reasoning' }
            }
            reasoningBuf += next.text
            yield { type: 'reasoning-delta', index: reasoningIdx, text: next.text }
            continue
          }

          if (next.type === 'text') {
            if (reasoningIdx !== undefined) {
              yield { type: 'block-end', index: reasoningIdx, block: { type: 'reasoning', text: reasoningBuf } }
              reasoningIdx = undefined
              reasoningBuf = ''
            }
            if (textIdx === undefined) {
              textIdx = nextBlockIdx++
              textBuf = ''
              yield { type: 'block-start', index: textIdx, blockType: 'text' }
            }
            textBuf += next.text
            yield { type: 'text-delta', index: textIdx, text: next.text }
            continue
          }

          yield* closeOpenContent()
          const slot = next.index
          let block = toolBlocks.get(slot)
          if (block === undefined) {
            block = {
              index: nextBlockIdx++,
              callId: next.id ?? `call_${String(slot)}`,
              name: '',
              args: '',
              announced: false,
            }
            toolBlocks.set(slot, block)
          }
          if (next.id !== undefined && next.id !== '') block.callId = next.id
          if (next.name !== undefined && next.name !== '') block.name = next.name
          block.args += next.argumentsDelta
          if (!block.announced) {
            if (block.name === '') continue
            block.announced = true
            yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
            yield {
              type: 'tool-call-delta',
              index: block.index,
              id: ToolCallId(block.callId),
              name: block.name,
              argumentsDelta: block.args,
            }
          } else {
            yield {
              type: 'tool-call-delta',
              index: block.index,
              id: ToolCallId(block.callId),
              ...(block.name === '' ? {} : { name: block.name }),
              argumentsDelta: next.argumentsDelta,
            }
          }
        }
        await turn

        if (failure !== undefined) {
          /*
            风控冷却**必须先于早退**：HTTP 200 的 SSE 也可能在吐过几段 delta 之后才回 4100404
            —— 那仍然是上游判的风控，不记冷却就等于让设备继续被打。本地 AbortError 不是
            MarvisError/risk，不会被误记。记完冷却立刻抛：不重试、不换号、不换出票方式。
          */
          if (failure instanceof MarvisError && failure.kind === 'risk') {
            const cooldown = noteMarvisDeviceCooldown(deviceKey)
            throw marvisDeviceCooldownFailure(cooldown, failure)
          }
          if (emittedAny || signal.aborted || failure instanceof MarvisSignatureError) {
            throw marvisLlmFailure(failure)
          }
          if (failure instanceof MarvisError) {
            if (failure.kind === 'auth') {
              if (!retriedAuth && typeof usable.refreshToken === 'string' && usable.refreshToken !== '') {
                retriedAuth = true
                try {
                  usable = await refreshMarvisAccount(usable)
                  await saveMarvisAccount(usable)
                  marvisFatalAuthOpenids.delete(usable.openid)
                  continue
                } catch (refreshErr: unknown) {
                  if (refreshErr instanceof MarvisRefreshExpiredError) {
                    marvisFatalAuthOpenids.add(usable.openid)
                  }
                }
              } else {
                marvisFatalAuthOpenids.add(usable.openid)
              }
              lastFailure = marvisLlmFailure(failure)
              if (hasNext) break
              throw lastFailure
            }
            if (isTransientMarvisInvalidParameter(failure)) {
              /**
               * 3000101（invalid parameter）上游瞬时抖动换号（行为参考 hub@20cee11，clean-room 实现）：
               * 不写账号冷却 / 配额耗尽 / 设备退避标记；已 emit 内容或已中止的请求在上面已早退；
               * 全池试完抛原文 INVALID_REQUEST（不落入 QUOTA_EXCEEDED / AUTH 终态）。
               */
              lastFailure = marvisLlmFailure(failure)
              if (hasNext) break
              throw lastFailure
            }
            if (failure.kind === 'quota') {
              markMarvisQuotaExhausted(usable.openid)
              lastFailure = marvisLlmFailure(failure)
              if (hasNext) break
              throw lastFailure
            }
            if (failure.kind === 'rate_limit') {
              markMarvisAccountCooldown(usable.openid, marvisRiskCooldownMs())
              lastFailure = marvisLlmFailure(failure)
              if (hasNext) break
              throw lastFailure
            }
          }
          throw marvisLlmFailure(failure)
        }

        yield* closeOpenContent()
        let calledTools = false
        for (const block of toolBlocks.values()) {
          if (!block.announced && block.name !== '') {
            block.announced = true
            yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
            yield {
              type: 'tool-call-delta',
              index: block.index,
              id: ToolCallId(block.callId),
              name: block.name,
              argumentsDelta: block.args,
            }
          }
          if (!block.announced) continue
          calledTools = true
          yield {
            type: 'block-end',
            index: block.index,
            block: { type: 'tool-call', id: ToolCallId(block.callId), name: block.name, arguments: block.args },
          }
        }

        if (reportedServedModel === undefined && finished?.servedModel !== undefined) {
          recordMarvisServedModel(modelId, finished.servedModel)
        }

        const used = finished?.usage
        if (used !== undefined) {
          recordMarvisTurnUsage(usable.openid, used)
          const cached = used.cached
          yield {
            type: 'usage',
            usage: {
              inputTokens: cached > 0 ? Math.max(0, used.input - cached) : used.input,
              outputTokens: used.output,
              ...(cached > 0 ? { cacheReadTokens: cached } : {}),
            },
          }
        }

        const ended = finished?.finishReason
        const kind: 'tool-calls' | 'max-tokens' | 'stop' = calledTools
          ? 'tool-calls'
          : ended === 'length' || ended === 'max_tokens' ? 'max-tokens' : 'stop'
        // 这一轮真的跑通了：只有冷却版本没变才清退避（迟到的成功不能清新冷却）。
        clearMarvisDeviceCooldown(deviceKey, attemptEpoch)
        yield { type: 'finish', reason: { kind } }
        return
      }
    }

    throw lastFailure ?? new LlmError('所有 Marvis 账号均不可用，请检查登录态或额度。', 'auth')
  }

  /** Everything the picker shows for one model. */
  private describe(model: { id: string; name: string; contextWindow: number; efforts?: readonly string[]; vision?: boolean }): LlmResolvedModelInfo {
    const efforts = model.efforts ?? []
    /*
     * 三档优先级：卡片手动开 / 手动关 / 模型自己的 `vision`。
     * 这一处同时喂给选择器和附件准入（没有 `image` 时图片在入库阶段就被拒），
     * 所以覆写只需要在这里做一次。
     */
    const override = this.options.imageOverride?.(model.id)
    return {
      provider: MARVIS_PROVIDER_ID,
      id: model.id,
      // The REAL model, not the slot: the service routes per account, and the slot name says
      // nothing about what actually answered.
      name: model.name,
      inputModalities: resolveImageCapability({
        modelId: model.id,
        on: override?.on,
        off: override?.off,
        upstream: model.vision === true,
      })
        ? ['text', 'image']
        : ['text'],
      defaultMaxTokens: MAX_OUTPUT_TOKENS,
      context: { contextWindow: model.contextWindow },
      ...(efforts.length === 0
        ? {}
        : {
          reasoning: {
            efforts: efforts.map(effort => ({
              id: ReasoningEffortId(effort),
              name: EFFORT_LABELS[effort] ?? effort,
            })),
            defaultEffort: ReasoningEffortId(efforts.includes('high') ? 'high' : efforts[0] ?? 'high'),
          },
        }),
    }
  }
}
