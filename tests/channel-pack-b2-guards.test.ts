/**
 * B2 补充守卫单测（全部直测 TS 源码；仅 mock WASM 加密客户端与 SSE 消费器两个外部边界）。
 *
 * 覆盖用户指定的新增用例组：
 * - `wb-refresh-suppress`（假定时器 spy：启动首轮 + 3 个 30min 定时周期均不调 workbuddy `refreshAll`，
 *   其余渠道照常刷新，手动 `refresh` 路径与单 provider 失败隔离不受影响）；
 * - `config-volatile-guard`（`withVolatileSchema`：有 `.volatile` 调用一次；无 `.volatile` 的真实
 *   `@deepseek-ai/schemastery` schema 原样返回不抛 TypeError；非函数 `.volatile` 防御）；
 * - `#155`（`shrinkQoderPayload` 纯函数预算/不可变/保留工具 schema + `prepareInfer` 在写入 WASM glue
 *   加密前已完成瘦身，原 `ask` 不变，`qoder-auth-wasm.wasm` 字节哈希不变）；
 * - B4-08（假定时器证明 `clearTimeout(headerTimer)` 让响应头计时器在拿到响应后立即销毁、长流不被掐断；
 *   `Retry-After: 0` / `retryAfterSeconds: 0` ≥1s 防刷下限；无 body 延迟字段时回退 `Retry-After` 头）；
 * - `cancel` / 溢出保护（`discardQoderResponseBody` 跳过已消费/锁定流、吞同步 throw 与异步 reject、
 *   409 重发集成调用一次 `cancel`；`parseQoderRetryAfterMs` 与 `queueDelayMs(..., null)` 拒绝超
 *   2_147_483_647ms 或非安全整数的重试值，防止 `setTimeout` 溢出变 1ms 忙重试）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import {
  AUTO_REFRESH_SUPPRESSED_PROVIDERS,
  filterAutoRefreshTargets,
  runScheduledRefreshRound,
} from '../vendor/channel-pack/src/refresh.ts'
import { withVolatileSchema } from '../vendor/channel-pack/src/settings-compat.ts'
import {
  QODER_PAYLOAD_BYTE_BUDGET,
  QoderEncryptedInfer,
  shrinkQoderPayload,
} from '../vendor/channel-pack/src/qoder-wasm.ts'
import {
  QoderAdapter,
  discardQoderResponseBody,
  parseQoderRetryAfterMs,
} from '../vendor/channel-pack/src/qoder-adapter.ts'
import { MAX_QODER_TIMEOUT_DELAY_MS, queueDelayMs } from '../vendor/channel-pack/src/model-queue.ts'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

const mockState = vi.hoisted(() => ({
  consumeOpenAiSseImpl: undefined as unknown as (response: Response) => AsyncGenerator<Record<string, unknown>>,
}))

vi.mock('../vendor/channel-pack/src/qoder-wasm.ts', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  const RealClass = actual['QoderEncryptedInfer'] as new (...args: unknown[]) => unknown
  // 函数包装器本身是构造器，委托给真实 `RealClass` 构造实例（保留 `prototype` 上的真实 `prepareInfer`），
  // 只把静态 `create` 替换成离线桩，避免测试 `stream` 时走 WASM 加密初始化。
  const wrapper = function (this: unknown, ...args: unknown[]) {
    return Reflect.construct(RealClass, args, RealClass)
  } as unknown as new (...args: unknown[]) => unknown
  wrapper.prototype = RealClass.prototype
  Object.assign(wrapper, {
    create: async () => ({
      prepareInfer: () => ({
        url: 'https://api2.qoder.sh/agent_chat_generation',
        headers: { authorization: 'Bearer COSY.test' },
        body: '{}',
      }),
    }),
  })
  return { ...actual, QoderEncryptedInfer: wrapper }
})

vi.mock('../vendor/channel-pack/src/openai-compat.ts', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    consumeOpenAiSse: (response: Response) => mockState.consumeOpenAiSseImpl(response),
  }
})

const root = join(import.meta.dirname, '..')
const ts = (rel: string) => readFileSync(join(root, rel), 'utf8').replaceAll('\r\n', '\n')

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// ============================================================================
// 1. wb-refresh-suppress（假定时器 spy）
// ============================================================================

describe('wb-refresh-suppress：停用 workbuddy 自动定时 refreshAll，保留其他渠道与手动路径', () => {
  it('假定时器下启动首轮 + 3 个 30min 周期均不触发 workbuddy.refreshAll，其他渠道全部触发', async () => {
    vi.useFakeTimers()
    const workbuddyRefreshAll = vi.fn(async () => {})
    const others = {
      codearts: vi.fn(async () => {}),
      buddy: vi.fn(async () => {}),
      trae: vi.fn(async () => {}),
    }
    const warn = vi.fn()

    const refreshTargets = filterAutoRefreshTargets([
      ['codearts', others.codearts] as const,
      ['buddy', others.buddy] as const,
      ['workbuddy', workbuddyRefreshAll] as const,
      ['trae', others.trae] as const,
    ])
    const runRound = () => runScheduledRefreshRound(refreshTargets, {} as Record<string, never>, warn)

    // 与 `index.ts` 装配一致：立即跑启动首轮 + 30 分钟周期定时器
    void runRound()
    const refreshTimer = setInterval(() => { void runRound() }, 1_800_000)

    await vi.advanceTimersByTimeAsync(0)
    expect(workbuddyRefreshAll).not.toHaveBeenCalled()
    expect(others.codearts).toHaveBeenCalledTimes(1)
    expect(others.buddy).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1_800_000 * 3)
    await vi.advanceTimersByTimeAsync(0)

    expect(workbuddyRefreshAll).toHaveBeenCalledTimes(0)
    expect(others.codearts).toHaveBeenCalledTimes(4)
    expect(others.buddy).toHaveBeenCalledTimes(4)
    expect(others.trae).toHaveBeenCalledTimes(4)
    expect(warn).not.toHaveBeenCalled()

    clearInterval(refreshTimer)
  })

  it('单渠道 refreshAll 抛错只告警不中断其余渠道', async () => {
    const warn = vi.fn()
    const okSpy = vi.fn(async () => {})
    const targets = filterAutoRefreshTargets([
      ['buddy', (async () => { throw new Error('boom') }) as (p: object) => Promise<void>] as const,
      ['workbuddy', vi.fn(async () => {})] as const,
      ['trae', okSpy] as const,
    ])
    await runScheduledRefreshRound(targets, {} as Record<string, never>, warn)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain('buddy')
    expect(okSpy).toHaveBeenCalledTimes(1)
  })

  it('只抑制批量自动表项：手动 workbuddy.refresh / 登录刷新与 30min 间隔常量未被改动', () => {
    expect([...AUTO_REFRESH_SUPPRESSED_PROVIDERS]).toEqual(['workbuddy'])
    const indexTs = ts('vendor/channel-pack/src/index.ts')
    const refreshTs = ts('vendor/channel-pack/src/refresh.ts')
    expect(indexTs).toContain('const REFRESH_INTERVAL_MS = 30 * 60 * 1000')
    expect(indexTs).toContain('filterAutoRefreshTargets<AccountPool>([')
    expect(indexTs).toContain("['workbuddy', (p) => workbuddy.refreshAll(p)]")
    expect(indexTs).toContain("createPoolRefresh(pool, 'workbuddy', workbuddy)")
    expect(refreshTs).not.toContain('async refresh(')
  })
})

// ============================================================================
// 2. config-volatile-guard
// ============================================================================

describe('config-volatile-guard：withVolatileSchema 运行时防御 IIFE 语义', () => {
  it('schema 提供函数 .volatile 时调用一次（this 绑定原 schema）并返回其结果', () => {
    const wrapped = { kind: 'volatile-schema' }
    const volatileSpy = vi.fn(function (this: unknown) {
      expect(this).toBe(schemaObj)
      return wrapped
    })
    const schemaObj = { name: 'dict', volatile: volatileSpy }
    const result = withVolatileSchema(schemaObj)
    expect(result).toBe(wrapped)
    expect(volatileSpy).toHaveBeenCalledTimes(1)
  })

  it('真实 @deepseek-ai/schemastery 3.18.2 的 Schema.dict().default() 无 .volatile：原样返回且不抛 TypeError', () => {
    const realSchema = Schema.dict(Schema.any()).default({})
    expect((realSchema as unknown as { volatile?: unknown }).volatile).toBeUndefined()
    expect(() => withVolatileSchema(realSchema)).not.toThrow()
    expect(withVolatileSchema(realSchema)).toBe(realSchema)
    // 真实校验仍然可用
    expect(realSchema({ workbuddy: { enabled: true } })).toEqual({ workbuddy: { enabled: true } })
  })

  it('.volatile 为非函数属性时防御性回退原 schema', () => {
    const oddSchema = { volatile: true as unknown as () => object }
    expect(withVolatileSchema(oddSchema)).toBe(oddSchema)
  })

  it('index.ts Config.providers 走 withVolatileSchema，不再残留 B1 临时 `as any` 调用 .volatile', () => {
    const indexTs = ts('vendor/channel-pack/src/index.ts')
    expect(indexTs).toContain('withVolatileSchema(Schema.dict(Schema.any()).default({})')
    expect(indexTs).not.toContain('as any).volatile()')
    expect(indexTs).not.toMatch(/as\s+any\s*\)\s*\.volatile\s*\(/u)
  })
})

// ============================================================================
// 3. #155 Qoder 载荷内存预算瘦身（prepareInfer 写加密前裁剪 + WASM 本体不动）
// ============================================================================

function makeFakeWasmGlue() {
  const buffer = new ArrayBuffer(16 * 1024 * 1024)
  const view = new DataView(buffer)
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const stringsByPtr = new Map<number, string>()
  let nextPtr = 2048
  let lastLength = 0
  let writtenBodyJson = ''

  const allocWrite = (s: string): number => {
    const bytes = encoder.encode(s)
    const ptr = nextPtr
    new Uint8Array(buffer, ptr, bytes.length).set(bytes)
    nextPtr += bytes.length + 64
    stringsByPtr.set(ptr, s)
    lastLength = bytes.length
    return ptr
  }
  const writeRet = (stack: number, value: string) => {
    const ptr = allocWrite(value)
    view.setInt32(stack + 0, ptr, true)
    view.setInt32(stack + 4, encoder.encode(value).length, true)
  }

  const g = {
    view: () => view,
    writeString: (s: string) => allocWrite(s),
    lastLength: () => lastLength,
    readString: (ptr: number, len: number) => decoder.decode(new Uint8Array(buffer, ptr, len)),
    callPointer: (fn: (stack: number) => void) => { fn(512); return 4242 },
    takeObject: (_h: number) => new Map<string, string>([['authorization', 'Bearer COSY.test']]),
    exports: {
      qodercontext_prepareInferRequest: (
        _stack: number, _ctx: number, _hostPtr: number, _hostLen: number, bodyPtr: number,
      ) => {
        writtenBodyJson = stringsByPtr.get(bodyPtr) ?? ''
      },
      requestresult_headers: () => 1,
      requestresult_url: (stack: number) => writeRet(stack, 'https://api2.qoder.sh/agent_chat_generation?Encode=1'),
      requestresult_body: (stack: number) => writeRet(stack, 'encrypted-binary-placeholder'),
      __wbindgen_add_to_stack_pointer: () => 64,
    },
  }
  return { g, getWrittenBodyJson: () => writtenBodyJson }
}

describe('#155 Qoder 载荷预算瘦身（700 KiB，加密前裁剪）', () => {
  it('预算内载荷原样返回同一引用（零拷贝）；超预算时优先丢弃最老消息且保留至少 2 条、不改入参', () => {
    const small = { messages: [{ role: 'user', content: 'hi' }] }
    expect(shrinkQoderPayload(small)).toBe(small)

    const bigMessages = Array.from({ length: 16 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `turn-${i}-` + 'x'.repeat(90_000),
    }))
    const bigPayload = { model: 'qfmodel', messages: structuredClone(bigMessages) }
    const beforeSnapshot = JSON.stringify(bigPayload)

    const shrunk = shrinkQoderPayload(bigPayload)
    expect(Buffer.byteLength(JSON.stringify(shrunk), 'utf8')).toBeLessThanOrEqual(QODER_PAYLOAD_BYTE_BUDGET)
    const outMessages = shrunk['messages'] as Array<{ content: string }>
    expect(outMessages.length).toBeGreaterThanOrEqual(2)
    expect(outMessages.length).toBeLessThan(bigMessages.length)
    // 保留最新的消息（最后一条不动）
    expect(outMessages.at(-1)?.content).toBe(bigMessages.at(-1)!.content)
    // 纯函数：入参不被修改
    expect(JSON.stringify(bigPayload)).toBe(beforeSnapshot)
  })

  it('prepareInfer 在写入 WASM glue 进行加密之前已完成瘦身，原始 ask 不被修改且 WASM 文件哈希不变', () => {
    const { g, getWrittenBodyJson } = makeFakeWasmGlue()
    // TS `private` 编译后只是普通属性；用 `Reflect.construct` 注入假 `g` 走真实 `prepareInfer`
    const client = Reflect.construct(QoderEncryptedInfer, [
      g, 777, { client_type: 'test', business_product: 'test', business_type: 'test', scene: 'test' },
      'https://api2.qoder.sh',
    ]) as InstanceType<typeof QoderEncryptedInfer>

    const history = Array.from({ length: 16 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `history-${i}-` + 'y'.repeat(90_000),
    }))
    const originalHistoryLength = history.length
    const originalFirstLen = history[0]!.content.length

    const req = client.prepareInfer({ modelKey: 'qfmodel', userText: '当前问题', history })
    expect(req.url).toContain('agent_chat_generation')
    expect(req.headers['authorization']).toBe('Bearer COSY.test')

    const bodySentToWasm = getWrittenBodyJson()
    expect(bodySentToWasm.length).toBeGreaterThan(0)
    expect(Buffer.byteLength(bodySentToWasm, 'utf8')).toBeLessThanOrEqual(QODER_PAYLOAD_BYTE_BUDGET)
    const parsed = JSON.parse(bodySentToWasm) as { messages: unknown[] }
    expect(parsed.messages.length).toBeGreaterThanOrEqual(2)
    expect(parsed.messages.length).toBeLessThan(originalHistoryLength)

    // 原始 ask.history 未被原地修改
    expect(history).toHaveLength(originalHistoryLength)
    expect(history[0]!.content).toHaveLength(originalFirstLen)

    // WASM 二进制本体字节完全未动
    const wasmSha = createHash('sha256')
      .update(readFileSync(join(root, 'vendor', 'channel-pack', 'qoder-auth-wasm.wasm')))
      .digest('hex')
    expect(wasmSha).toBe('6419471effa631519def7797d76d7ede38b9fcfa9a83c2148c8ef5d43355b43d')
  })
})

// ============================================================================
// QoderAdapter 公共测试装配（仅 mock qoder-wasm.create 与 consumeOpenAiSse）
// ============================================================================

function makeQoderHarness(responses: Array<(init: { signal?: AbortSignal }) => Response | Promise<Response>>, accounts = ['acct-A']) {
  const queue = [...responses]
  const requests: string[] = []
  const signals: Array<AbortSignal | undefined> = []
  const sleeps: number[] = []
  const cancelCalls: number[] = []

  const fetchImpl = async (url: string, init: { signal?: AbortSignal }) => {
    requests.push(url)
    signals.push(init.signal)
    const next = queue.length > 1 ? queue.shift()! : queue[0]!
    return await next(init)
  }
  mockState.consumeOpenAiSseImpl = async function* (response: Response) {
    yield { type: 'text-delta', index: 0, text: await response.text() }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  const adapter = new QoderAdapter({
    credentialRef: 'QODER_TEST_CREDENTIAL',
    product: { id: 'qoder', displayName: 'Qoder', fallbackModels: [], encryptedInferBase: 'https://api2.qoder.sh', clientMetadata: {} },
    fetchImpl: fetchImpl as unknown as typeof fetch,
    resolveCredential: async () => ({
      uid: 'uid-A', access_token: 'tok', security_oauth_token: 'sot', machine_id: 'm',
    }),
    refresh: async () => {},
    currentAccountId: () => 'acct-A',
    accountPool: {
      updateModelRateLimit: async () => {},
      getAvailableAccount: async (_p: string, _m: string, tried: Set<string>) => {
        const next = accounts.find(id => !tried.has(id))
        return next === undefined ? null : {
          entry: { id: next },
          credential: { uid: `uid-${next}`, access_token: 'tok2', security_oauth_token: 'sot2', machine_id: 'm' },
        }
      },
    } as never,
    sleep: async (ms: number) => { sleeps.push(ms) },
  } as unknown as ConstructorParameters<typeof QoderAdapter>[0])

  return {
    async collect() {
      const out: unknown[] = []
      const opts: GenerateOptions = {
        model: 'qfmodel',
        messages: [{ role: 'user', content: 'hi' }],
      } as unknown as GenerateOptions
      for await (const chunk of adapter.stream(opts)) out.push(chunk)
      return out
    },
    requests,
    signals,
    sleeps,
    cancelCalls,
  }
}

const sseOk = (text = 'ok') => new Response(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"${text}"}}]}\n\n`), {
  status: 200,
  headers: { 'content-type': 'text/event-stream' },
})

// ============================================================================
// 4. B4-08：clearTimeout（假定时器）与 Retry-After: 0 防刷下限
// ============================================================================

describe('B4-08：响应头计时器拿到响应即 clearTimeout + Retry-After: 0 ≥1s', () => {
  it('拿到响应头后 clearTimeout：假定时器计数归零，推进 300s 也不会 abort 长流 signal', async () => {
    const previous = process.env['DSH_QODER_SSE_FIRST_TOKEN_TIMEOUT_MS']
    process.env['DSH_QODER_SSE_FIRST_TOKEN_TIMEOUT_MS'] = '120000'
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const h = makeQoderHarness([() => sseOk('long-stream-body')])
      expect(vi.getTimerCount()).toBe(0)

      const chunks = await h.collect()
      expect(chunks.length).toBeGreaterThan(0)
      // 关键：`finally { clearTimeout(headerTimer) }` 已执行，假定时器堆中不再残留头阶段计时器
      expect(vi.getTimerCount()).toBe(0)

      const streamSignal = h.signals[0]
      expect(streamSignal).toBeDefined()
      expect(streamSignal?.aborted).toBe(false)
      // 推进到远超 120s 头预算（300s），旧的头计时器若未清掉早已触发 abort
      await vi.advanceTimersByTimeAsync(300_000)
      expect(streamSignal?.aborted).toBe(false)
    } finally {
      if (previous === undefined) delete process.env['DSH_QODER_SSE_FIRST_TOKEN_TIMEOUT_MS']
      else process.env['DSH_QODER_SSE_FIRST_TOKEN_TIMEOUT_MS'] = previous
    }
  })

  it('连续多次请求结束后均无计时器残留（不累积后台定时器）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const h = makeQoderHarness([
      () => sseOk('r1'), () => sseOk('r2'), () => sseOk('r3'),
    ])
    await h.collect()
    await h.collect()
    await h.collect()
    expect(h.requests).toHaveLength(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('body retryAfterSeconds: 0（及 Retry-After: 0 头）不低于 1000ms 防刷下限', async () => {
    const queuedZero = JSON.stringify({
      code: '10605',
      message: JSON.stringify({ isQueued: true, modelKey: 'qfmodel', retryAfterSeconds: 0 }),
    })
    const h = makeQoderHarness([
      () => new Response(queuedZero, { status: 403, headers: { 'content-type': 'application/json', 'retry-after': '0' } }),
      () => sseOk('released'),
    ])
    await h.collect()
    expect(h.sleeps).toEqual([1_000])
    expect(h.requests).toHaveLength(2)
  })

  it('body 无 retryAfterSeconds 而仅有 Retry-After: 0 响应头时同样等 1000ms；有正数头时按头等待', async () => {
    const queuedNoDelay = JSON.stringify({
      code: '10605',
      message: JSON.stringify({ isQueued: true, modelKey: 'qfmodel' }),
    })
    const hZero = makeQoderHarness([
      () => new Response(queuedNoDelay, { status: 403, headers: { 'retry-after': '0' } }),
      () => sseOk(),
    ])
    await hZero.collect()
    expect(hZero.sleeps).toEqual([1_000])

    const hPos = makeQoderHarness([
      () => new Response(queuedNoDelay, { status: 403, headers: { 'retry-after': '7' } }),
      () => sseOk(),
    ])
    await hPos.collect()
    expect(hPos.sleeps).toEqual([7_000])
  })
})

// ============================================================================
// 5. cancel 未消费响应体防连接泄漏（ofm@2d52fce4 / 98b350d2）
// ============================================================================

describe('cancel：discardQoderResponseBody 未消费响应体取消（仅 Qoder 路径）', () => {
  it('空响应 / bodyUsed / locked / 无 cancel 方法时均跳过且不抛错', () => {
    const cancelSpy = vi.fn()
    expect(() => discardQoderResponseBody(null)).not.toThrow()
    expect(() => discardQoderResponseBody(undefined)).not.toThrow()
    discardQoderResponseBody({ bodyUsed: true, body: { cancel: cancelSpy } })
    discardQoderResponseBody({ bodyUsed: false, body: { locked: true, cancel: cancelSpy } })
    discardQoderResponseBody({ bodyUsed: false, body: { locked: false } })
    discardQoderResponseBody({ bodyUsed: false, body: null })
    expect(cancelSpy).not.toHaveBeenCalled()
  })

  it('正常流调用一次 cancel；cancel 同步 throw 或异步 reject 均被吞掉，不产生未捕获异常', async () => {
    const okCancel = vi.fn(async () => undefined)
    discardQoderResponseBody({ bodyUsed: false, body: { locked: false, cancel: okCancel } })
    expect(okCancel).toHaveBeenCalledTimes(1)

    expect(() => discardQoderResponseBody({
      bodyUsed: false,
      body: { locked: false, cancel: () => { throw new Error('sync cancel boom') } },
    })).not.toThrow()

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      discardQoderResponseBody({
        bodyUsed: false,
        body: { locked: false, cancel: async () => { throw new Error('async cancel boom') } },
      })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('stream 遇 409 duplicate_request 重发前取消未读响应体（cancel 恰好 1 次，重发成功）', async () => {
    const cancelSpy = vi.fn(async () => undefined)
    const resp409 = {
      ok: false,
      status: 409,
      bodyUsed: false,
      body: { locked: false, cancel: cancelSpy },
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => '{"code":"duplicate_request"}',
    } as unknown as Response

    const h = makeQoderHarness([() => resp409, () => sseOk('after-409')])
    const chunks = await h.collect()
    expect(chunks.length).toBeGreaterThan(0)
    expect(h.requests).toHaveLength(2)
    expect(cancelSpy).toHaveBeenCalledTimes(1)
  })
})

// ============================================================================
// 6. 溢出保护（ofm@0786f16b：拒绝换算后超安全整数 / 32 位 setTimeout 上限的重试毫秒）
// ============================================================================

describe('重试秒数溢出保护：超安全整数与 32 位 setTimeout 上限（2_147_483_647ms）', () => {
  it('parseQoderRetryAfterMs：合法秒数/0 正常解析，超 32 位毫秒上限与非安全整数一律返回 undefined', () => {
    expect(parseQoderRetryAfterMs(new Headers({ 'retry-after': '60' }))).toBe(60_000)
    expect(parseQoderRetryAfterMs(new Headers({ 'retry-after': '0' }))).toBe(0)
    // 3_000_000s = 3e9 ms > 2_147_483_647 ms（Node setTimeout 溢出会被 V8 截成 1ms）
    expect(parseQoderRetryAfterMs(new Headers({ 'retry-after': '3000000' }))).toBeUndefined()
    expect(parseQoderRetryAfterMs(new Headers({ 'retry-after': String(2_147_484) }))).toBeUndefined()
    expect(parseQoderRetryAfterMs(new Headers({ 'retry-after': '9007199254740993' }))).toBeUndefined()
    expect(parseQoderRetryAfterMs(new Headers({ 'retry-after': '99999999999999999999' }))).toBeUndefined()
    expect(parseQoderRetryAfterMs(new Headers({ 'retry-after': 'abc' }))).toBeUndefined()
    expect(parseQoderRetryAfterMs(undefined)).toBeUndefined()
  })

  it('queueDelayMs：仅 uncapped（maxDelayMs=null，Qoder 路径）做溢出拒绝，1 参共享默认路径语义完全不变', () => {
    expect(MAX_QODER_TIMEOUT_DELAY_MS).toBe(2_147_483_647)
    expect(queueDelayMs({ retryAfterSeconds: 3_000_000 }, null)).toBeUndefined()
    expect(queueDelayMs({ retryAfterSeconds: (Number.MAX_SAFE_INTEGER + 10) / 1000 }, null)).toBeUndefined()
    expect(queueDelayMs({ retryAfterSeconds: 60 }, null)).toBe(60_000)
    // 默认 1 参路径：非 Qoder 渠道继续使用 `Math.min(ms, 10_000)`，不抛错也不改变返回值
    expect(queueDelayMs({ retryAfterSeconds: 3_000_000 })).toBe(10_000)
    expect(queueDelayMs({ retryAfterSeconds: 60 })).toBe(10_000)
  })

  it('stream 收到 429 + 溢出 Retry-After 头时不会把溢出毫秒写进冷却或错误 options', async () => {
    const h = makeQoderHarness([
      () => new Response('{"code":"RATE_LIMIT"}', { status: 429, headers: { 'retry-after': '3000000' } }),
    ], ['acct-A'])
    let caught: (Error & { code?: string; options?: Record<string, unknown> }) | undefined
    try {
      await h.collect()
    } catch (error) {
      caught = error as Error & { code?: string; options?: Record<string, unknown> }
    }
    expect(caught).toBeDefined()
    expect(caught?.code).toBe('RATE_LIMIT')
    expect(caught?.message).not.toContain('3000000s')
    expect(caught?.options?.['retryAfterMs']).toBeUndefined()
  })
})
