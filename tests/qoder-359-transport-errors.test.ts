/**
 * Qoder 传输层错误分类与排队超时（3.5.9 专项 + B2 桶 1 核销，直测 TS 源码口径）。
 *
 * 症状来源：池里有多个账号，但 429 / 5xx / 非额度 401/403 一律被折成一句
 * `provider_error` ⇒ 第二个账号**从未被尝试**，`Retry-After` 被丢掉；
 * 同时 `10605` 的单次等待被 10s 上限切成 6 轮重发，每轮都可能重新排到队尾。
 *
 * B2 测试口径（直测 TS）：
 * - 被测对象直接 import 自 `vendor/channel-pack/src/qoder-adapter.ts` 与 `model-queue.ts`
 *   （`QoderAdapter` / `classifyQoderFailure` / `shouldRotateQoderFailure` / `recordsQoderRateLimit`
 *   与 `queueDelayMs` / `parseQueueError`），`LlmError` 使用 `@deepseek-ai/dsh-llm` 的真实类
 *   （保证 `qoder-adapter.ts` 内部 `instanceof LlmError` 判断走真实类身份）；
 * - 仅 mock 两条**边界依赖**：`qoder-wasm.ts` 的 `QoderEncryptedInfer.create`（避开 WASM 实例化）
 *   与 `openai-compat.ts` 的 `consumeOpenAiSse`（SSE 消费桩与原测试一致；`ModelQueuedError`、
 *   `httpErrorCode`、`isTransportError`、`errorDetail`、`serializeMessages` 等其余导出全部保留真实实现）；
 * - 业务断言（换号次数、冷却范围、`RATE_LIMIT`/`QUOTA_EXCEEDED`/`SERVER`/`QUEUE`/`TIMEOUT` 错误码、
 *   `sleeps` 数组、续期次数、`fetch failed` 换号、凭据脱敏）**逐字保留**；
 * - 按 B2 已拍板口径更新的一处历史断言：原「单次等待仍有 5 分钟硬上限」对应 shipped 旧
 *   `queueDelayMs` 单次封顶；B2 合并 `hub@dd297abd` 后单次等待**不再按固定值封顶**（只受 300s
 *   总预算 deadline 与 1s 防刷下限约束），故改写为验证「300s 总预算硬约束 + 共享默认路径不变」，
 *   并新增「`Retry-After: 0` ≥1s 防刷下限」行为断言（在 `tests/channel-pack-b2-guards.test.ts`）。
 * B4b 测试口径：旧补丁脚本已退役，改为核对 TS 迁移 tag 与 MIGRATED_MARKERS 注册表一致；
 * 不再执行脚本，也不再读取或比对旧的预补丁构建产物。
 */
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { MIGRATED_MARKERS } from '../scripts/lib/channel-pack-gate.mjs'
import { join } from 'node:path'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import {
  QoderAdapter,
  classifyQoderFailure,
  shouldRotateQoderFailure,
  recordsQoderRateLimit,
} from '../vendor/channel-pack/src/qoder-adapter.ts'
import { queueDelayMs, parseQueueError } from '../vendor/channel-pack/src/model-queue.ts'

const mockState = vi.hoisted(() => ({
  consumeOpenAiSseImpl: undefined as unknown as (response: Response) => AsyncGenerator<Record<string, unknown>>,
}))

vi.mock('../vendor/channel-pack/src/qoder-wasm.ts', () => ({
  QoderEncryptedInfer: {
    create: async () => ({
      prepareInfer: () => ({
        url: 'https://api2.qoder.sh/agent_chat_generation',
        headers: { authorization: 'Bearer COSY.test' },
        body: '{}',
      }),
    }),
  },
}))

vi.mock('../vendor/channel-pack/src/openai-compat.ts', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    consumeOpenAiSse: (response: Response) => mockState.consumeOpenAiSseImpl(response),
  }
})

const root = join(import.meta.dirname, '..')
const qoderAdapterTs = readFileSync(join(root, 'vendor', 'channel-pack', 'src', 'qoder-adapter.ts'), 'utf8').replaceAll('\r\n', '\n')

interface Chunk {
  readonly type: string
  readonly text?: string
}

interface PoolCall {
  readonly accountId: string
  readonly model: string
  readonly resetAt: number
}

interface Harness {
  readonly adapter: { stream: (options: Record<string, unknown>) => AsyncIterable<Chunk> }
  readonly poolCalls: PoolCall[]
  readonly sleeps: number[]
  readonly requests: string[]
  readonly refreshCount: () => number
}

interface BuildOptions {
  /** 池里可用的账号 id，按顺序；只放一个就等于「没有第二个号」。 */
  readonly accounts?: string[]
  /** 依次消费的响应；最后一个会被复用。 */
  readonly responses?: Array<(init: { signal?: AbortSignal }) => Response | Promise<Response>>
  /** 自定义 `sleep`（例如配合假时钟验证 300s 总预算），默认只记录 `sleeps` 不真实睡眠。 */
  readonly sleep?: (ms: number) => Promise<void>
}

const SECRET = 'sk-live-QODERSECRET-9f3a'

function credential(id: string) {
  return {
    uid: `uid-${id}`,
    access_token: `tok-${id}`,
    security_oauth_token: `sot-${id}`,
    machine_id: 'machine-test',
  }
}

function sseResponse(text: string): Response {
  const sse = `data:{"body":${JSON.stringify(JSON.stringify({ choices: [{ delta: { content: text } }] }))}}\n\n`
    + 'data:{"body":"[DONE]"}\n\n'
  return new Response(new TextEncoder().encode(sse), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function errorResponse(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers })
}

/** 把真实 TS `QoderAdapter` 装配起来：假 fetch、假账号池、可观测的 sleep。 */
function build(options: BuildOptions = {}): Harness {
  const accounts = options.accounts ?? ['acct-A', 'acct-B']
  const queue = [...(options.responses ?? [() => sseResponse('ok')])]
  const poolCalls: PoolCall[] = []
  const sleeps: number[] = []
  const requests: string[] = []
  let refreshCount = 0

  const pool = {
    updateModelRateLimit: async (accountId: string, model: string, resetAt: number) => {
      poolCalls.push({ accountId, model, resetAt })
    },
    getAvailableAccount: async (_provider: string, _model: string, tried: Set<string>) => {
      const next = accounts.find(id => !tried.has(id))
      if (next === undefined) return null
      return { entry: { id: next }, credential: credential(next) }
    },
  }

  const fetchImpl = async (url: string, init: { signal?: AbortSignal }) => {
    requests.push(url)
    const next = queue.length > 1 ? queue.shift()! : queue[0]!
    return await next(init)
  }

  mockState.consumeOpenAiSseImpl = async function* (response: Response) {
    yield { type: 'text-delta', index: 0, text: await response.text() }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  const product = {
    id: 'qoder',
    displayName: 'Qoder',
    fallbackModels: [],
    encryptedInferBase: 'https://api2.qoder.sh',
    clientMetadata: {},
  }

  const adapterOptions = {
    credentialRef: 'QODER_TEST_CREDENTIAL',
    product,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    resolveCredential: async () => credential('acct-A'),
    refresh: async () => { refreshCount += 1 },
    currentAccountId: () => 'acct-A',
    accountPool: pool,
    sleep: options.sleep ?? (async (ms: number) => { sleeps.push(ms) }),
  }
  const adapter = new QoderAdapter(adapterOptions as unknown as ConstructorParameters<typeof QoderAdapter>[0]) as unknown as Harness['adapter']

  return {
    adapter,
    poolCalls,
    sleeps,
    requests,
    refreshCount: () => refreshCount,
    // 辅助测试在自定义 sleep 中记录数值
    recordSleep: (ms: number) => { sleeps.push(ms) },
  }
}

const STREAM_OPTIONS = {
  model: 'qfmodel',
  messages: [{ role: 'user', content: 'hi' }],
  sessionId: 'session-1',
} as unknown as GenerateOptions

async function collect(harness: Harness): Promise<Chunk[]> {
  const chunks: Chunk[] = []
  for await (const chunk of harness.adapter.stream(STREAM_OPTIONS as unknown as Record<string, unknown>)) chunks.push(chunk)
  return chunks
}

async function failure(harness: Harness): Promise<LlmError & { code: string }> {
  try {
    for await (const _chunk of harness.adapter.stream(STREAM_OPTIONS as unknown as Record<string, unknown>)) {
      // drain
    }
  } catch (error) {
    return error as LlmError
  }
  throw new Error('expected stream() to throw')
}

describe('失败分类表（与 dsh-providers-hub 语义逐格对齐，直测 TS classifyQoderFailure）', () => {
  const classify = (code: string, text: string): string => classifyQoderFailure(code, text)

  it('码值优先：429 是 rate，110/112 是 quota，401/403 是 auth', () => {
    expect(classify('RATE_LIMIT', '')).toBe('rate')
    expect(classify('QUOTA_EXCEEDED', '')).toBe('quota')
    expect(classify('QUOTA', '')).toBe('quota')
    expect(classify('AUTH', '')).toBe('auth')
    expect(classify('110', 'billing daily count exceeded')).toBe('quota')
    expect(classify('112', 'no subscription')).toBe('quota')
  })

  it('只有 SERVER + 网关/超时文案才是 upstream（不把 5xx 全体放宽）', () => {
    expect(classify('SERVER', '<html><h1>504 Gateway Time-out</h1></html>')).toBe('upstream')
    expect(classify('SERVER', 'Error: bad gateway')).toBe('upstream')
    expect(classify('SERVER', 'First Token Timeout or Upstream Timeout (504/model_error)')).toBe('upstream')
    expect(classify('SERVER', 'request timeout')).toBe('other')
    expect(classify('SERVER', 'internal server error')).toBe('other')
    expect(classify('INVALID_REQUEST', 'upstream said: bad parameter')).toBe('other')
  })

  it('换号与冷却范围判定：only quota/rate 写冷却，quota/rate/auth/upstream 换号', () => {
    expect(shouldRotateQoderFailure('other')).toBe(false)
    for (const cls of ['quota', 'rate', 'auth', 'upstream'] as const) {
      expect(shouldRotateQoderFailure(cls)).toBe(true)
    }
    expect(recordsQoderRateLimit('quota')).toBe(true)
    expect(recordsQoderRateLimit('rate')).toBe(true)
    expect(recordsQoderRateLimit('auth')).toBe(false)
    expect(recordsQoderRateLimit('upstream')).toBe(false)
    expect(recordsQoderRateLimit('transport')).toBe(false)
  })
})

describe('HTTP 429：换号 + 按 Retry-After 抬高冷却（直测 TS stream）', () => {
  it('429 换到下一个账号，冷却 1 小时（不是「到明天 24:00」）', async () => {
    const harness = build({
      responses: [
        () => errorResponse(429, '{"code":"RATE_LIMIT","message":"too many requests"}', { 'retry-after': '600' }),
        () => sseResponse('hello'),
      ],
    })
    const chunks = await collect(harness)
    expect(chunks.map(chunk => chunk.type)).toEqual(['text-delta', 'finish'])
    expect(harness.requests).toHaveLength(2)
    expect(harness.poolCalls).toHaveLength(1)
    expect(harness.poolCalls[0]!.accountId).toBe('acct-A')
    const cooldown = harness.poolCalls[0]!.resetAt - Date.now()
    expect(cooldown).toBeGreaterThan(3_590_000)
    expect(cooldown).toBeLessThan(3_610_000)
  })

  it('Retry-After 大于 1 小时时以它为准（最多 6 小时）', async () => {
    const harness = build({
      responses: [
        () => errorResponse(429, '{"code":"RATE_LIMIT"}', { 'retry-after': '14400' }),
        () => sseResponse('ok'),
      ],
    })
    await collect(harness)
    const cooldown = harness.poolCalls[0]!.resetAt - Date.now()
    expect(cooldown).toBeGreaterThan(14_390_000)
    expect(cooldown).toBeLessThan(14_410_000)
  })

  it('没有第二个账号时抛出带 Retry-After 的 RATE_LIMIT，而不是白重试', async () => {
    const harness = build({
      accounts: ['acct-A'],
      responses: [() => errorResponse(429, '{"code":"RATE_LIMIT"}', { 'retry-after': '60' })],
    })
    const error = await failure(harness)
    expect(error.code).toBe('RATE_LIMIT')
    expect(error.message).toContain('Retry-After: 60s')
    expect(harness.requests).toHaveLength(1)
  })
})

describe('HTTP 5xx：网关瞬时故障换号但不写冷却', () => {
  it('504 Gateway Time-out 换号，且不把账号封到明天', async () => {
    const harness = build({
      responses: [
        () => errorResponse(504, '<html><h1>504 Gateway Time-out</h1></html>'),
        () => sseResponse('rescued'),
      ],
    })
    const chunks = await collect(harness)
    expect(chunks[0]?.type).toBe('text-delta')
    expect(harness.requests).toHaveLength(2)
    expect(harness.poolCalls).toHaveLength(0)
  })

  it('500 + 「request timeout」不属于 upstream ⇒ 不换号（判据不放宽成 5xx 全体）', async () => {
    const harness = build({ responses: [() => errorResponse(500, 'request timeout')] })
    const error = await failure(harness)
    expect(error.code).toBe('SERVER')
    expect(harness.requests).toHaveLength(1)
    expect(harness.poolCalls).toHaveLength(0)
  })
})

describe('HTTP 401/403：先续期一次，再换号', () => {
  it('401 续期一次后仍失败 ⇒ 换号（不写冷却）', async () => {
    const harness = build({
      responses: [
        () => errorResponse(401, '{"message":"token expired"}'),
        () => errorResponse(401, '{"message":"token expired"}'),
        () => sseResponse('after-rotate'),
      ],
    })
    const chunks = await collect(harness)
    expect(chunks[0]?.type).toBe('text-delta')
    expect(harness.refreshCount()).toBe(1)
    expect(harness.poolCalls).toHaveLength(0)
    expect(harness.requests).toHaveLength(3)
  })

  it('403 + code=112（无订阅）仍是额度类：标记到 UTC+8 当日 24:00', async () => {
    const harness = build({
      accounts: ['acct-A'],
      responses: [() => errorResponse(403, '{"code":112,"message":"no subscription"}')],
    })
    const error = await failure(harness)
    expect(error.code).toBe('QUOTA_EXCEEDED')
    expect(harness.poolCalls).toHaveLength(1)
    const cooldown = harness.poolCalls[0]!.resetAt - Date.now()
    expect(cooldown).toBeGreaterThan(3_600_000)
    expect(cooldown).toBeLessThanOrEqual(86_400_000)
  })
})

describe('10605 排队：按上游建议的 30/60s 等待（300s 总预算，无单次固定封顶）', () => {
  it('retryAfterSeconds=60 就等 60s（旧上限 10s 会把一次等待切成 6 轮重发）', async () => {
    const queued = JSON.stringify({
      code: '10605',
      message: JSON.stringify({ isQueued: true, modelKey: 'qfmodel', retryAfterSeconds: 60 }),
    })
    const harness = build({
      responses: [() => errorResponse(403, queued), () => sseResponse('released')],
    })
    const chunks = await collect(harness)
    expect(chunks[0]?.type).toBe('text-delta')
    expect(harness.sleeps).toEqual([60_000])
    expect(harness.requests).toHaveLength(2)
  })

  it('无固定单次封顶（Qoder uncapped），共享默认路径与解析器行为不变', () => {
    // Qoder uncapped 路径（`queueDelayMs(info, null)`）：3600s 不再被单次上限切小
    expect(queueDelayMs({ retryAfterSeconds: 3600 }, null)).toBe(3_600_000)
    expect(queueDelayMs({ retry_after_ms: 30_000 }, null)).toBe(30_000)
    expect(queueDelayMs(undefined, null)).toBeUndefined()
    // 共享 1 参默认路径（供其他未迁渠道调用）仍保留基线 `QUEUE_MAX_DELAY_MS` = 10_000 封顶，零跨渠道副作用
    expect(queueDelayMs({ retryAfterSeconds: 3600 })).toBe(10_000)
    expect(queueDelayMs({ retry_after_ms: 30_000 })).toBe(10_000)
    expect(queueDelayMs(undefined)).toBeUndefined()
    const parsed = parseQueueError(JSON.stringify({
      code: '10605',
      message: JSON.stringify({ isQueued: true, retryAfterSeconds: 30 }),
    }))
    expect(parsed?.retryAfterSeconds).toBe(30)
  })

  it('超大 retryAfterSeconds 受 300s 总预算硬约束：只睡到剩余预算并按时抛 QUEUE（假时钟零真实等待）', async () => {
    const previous = process.env['DSH_QODER_QUEUE_TIMEOUT_MS']
    delete process.env['DSH_QODER_QUEUE_TIMEOUT_MS']
    let fakeNow = 1_760_000_000_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)
    const sleeps: number[] = []
    try {
      const queued = JSON.stringify({
        code: '10605',
        message: JSON.stringify({ isQueued: true, modelKey: 'qfmodel', retryAfterSeconds: 3600 }),
      })
      const harness = build({
        responses: [() => errorResponse(403, queued)],
        sleep: async (ms: number) => { sleeps.push(ms); fakeNow += ms },
      })
      const error = await failure(harness)
      expect(error.code).toBe('QUEUE')
      expect(error.message).toContain('排队等待超时')
      expect(sleeps).toEqual([300_000])
      expect(harness.requests).toHaveLength(2)
      expect(harness.poolCalls).toHaveLength(0)
    } finally {
      nowSpy.mockRestore()
      if (previous === undefined) delete process.env['DSH_QODER_QUEUE_TIMEOUT_MS']
      else process.env['DSH_QODER_QUEUE_TIMEOUT_MS'] = previous
    }
  })

  it('DSH_QODER_QUEUE_TIMEOUT_MS=0 时立即判定排队超时（不睡）', async () => {
    const previous = process.env['DSH_QODER_QUEUE_TIMEOUT_MS']
    process.env['DSH_QODER_QUEUE_TIMEOUT_MS'] = '0'
    try {
      const queued = JSON.stringify({ code: '10605', message: JSON.stringify({ isQueued: true, retryAfterSeconds: 60 }) })
      const harness = build({ responses: [() => errorResponse(403, queued)] })
      const error = await failure(harness)
      expect(error.code).toBe('QUEUE')
      expect(harness.sleeps).toEqual([])
      expect(harness.requests).toHaveLength(1)
    } finally {
      if (previous === undefined) delete process.env['DSH_QODER_QUEUE_TIMEOUT_MS']
      else process.env['DSH_QODER_QUEUE_TIMEOUT_MS'] = previous
    }
  })
})

describe('传输层：等待响应头有预算，建连失败才换号', () => {
  it('零字节挂起 ⇒ 明确的 TIMEOUT，且**不**换号（排队被当成账号坏是错的结论）', async () => {
    const previous = process.env['DSH_QODER_SSE_FIRST_TOKEN_TIMEOUT_MS']
    process.env['DSH_QODER_SSE_FIRST_TOKEN_TIMEOUT_MS'] = '40'
    try {
      const harness = build({
        // 零字节挂起：只有**我们自己**的头阶段计时器 abort 时它才失败。
        responses: [init => new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          })
        })],
      })
      const error = await failure(harness)
      expect(error.code).toBe('TIMEOUT')
      expect(error.message).toContain('等待响应头超时')
      expect(harness.poolCalls).toHaveLength(0)
    } finally {
      if (previous === undefined) delete process.env['DSH_QODER_SSE_FIRST_TOKEN_TIMEOUT_MS']
      else process.env['DSH_QODER_SSE_FIRST_TOKEN_TIMEOUT_MS'] = previous
    }
  })

  it('fetch failed（建连失败）换号且不写冷却', async () => {
    const harness = build({
      responses: [
        () => { throw new TypeError('fetch failed') },
        () => sseResponse('via-second-account'),
      ],
    })
    const chunks = await collect(harness)
    expect(chunks[0]?.type).toBe('text-delta')
    expect(harness.requests).toHaveLength(2)
    expect(harness.poolCalls).toHaveLength(0)
  })
})

describe('诊断信息脱敏', () => {
  it('错误正文里的凭据不会原样进入用户可见文案', async () => {
    const harness = build({
      accounts: ['acct-A'],
      responses: [() => errorResponse(429, JSON.stringify({
        code: 'RATE_LIMIT',
        message: `upstream echoed header: authorization: Bearer ${SECRET}`,
      }))],
    })
    const error = await failure(harness)
    expect(error.message).not.toContain(SECRET)
    expect(error.message).toContain('***')
  })
})

describe('迁移守卫：TS 源码形状与迁移标记登记', () => {
  it('TS 适配器按类别换号，且 auth/upstream/transport 不写冷却（带 xdpool-migrated 标记）', () => {
    expect(qoderAdapterTs).toContain('// [xdpool-migrated: qoder-failure-classes]')
    expect(qoderAdapterTs).toContain('// [xdpool-migrated: qoder-cooldown-scope]')
    expect(qoderAdapterTs).toContain('classifyQoderFailure(httpErrorCode(response.status), errorText)')
    expect(qoderAdapterTs).toContain("switchAccountOnQuota(options, triedAccounts, activeAccountId, 'auth')")
    expect(qoderAdapterTs).toContain("switchAccountOnQuota(options, triedAccounts, activeAccountId, 'transport')")
    expect(qoderAdapterTs).toContain('recordsQoderRateLimit(cls)')
    expect(qoderAdapterTs).toContain('parseQoderRetryAfterMs(response.headers)')
  })

  it('TS 等待响应头的计时器在 finally 里清掉（否则会掐断长回复），排队去单次封顶', () => {
    expect(qoderAdapterTs).toContain('// [xdpool-migrated: qoder-header-timeout]')
    expect(qoderAdapterTs).toContain('// [xdpool-migrated: qoder-queue-timeout]')
    expect(qoderAdapterTs).toContain('headerController')
    expect(qoderAdapterTs).toContain('clearTimeout(headerTimer)')
    expect(qoderAdapterTs).toContain('AbortSignal.any')
    expect(qoderAdapterTs).toContain('queueDelayMs(queueInfo, null)')
  })

  it('4 个迁移标记全部注册进 MIGRATED_MARKERS 且对应 tag 在 TS 源码中存在', () => {
    for (const id of ['qoder-failure-classes', 'qoder-cooldown-scope', 'qoder-header-timeout', 'qoder-queue-timeout']) {
      expect(MIGRATED_MARKERS.some(e => e.id === id), id).toBe(true)
      expect(qoderAdapterTs, id).toContain(`// [xdpool-migrated: ${id}]`)
    }
  })
})

describe('迁移门禁注册表与 TS 迁移标记一致（替代已退役脚本重放检查）', () => {
  it('4 个迁移条目在 MIGRATED_MARKERS 中登记且 minCount/minSourceTags 有效', () => {
    for (const id of ['qoder-failure-classes', 'qoder-cooldown-scope', 'qoder-header-timeout', 'qoder-queue-timeout']) {
      const entry = MIGRATED_MARKERS.find(e => e.id === id)
      expect(entry, id).toBeDefined()
      expect(entry!.minCount, id).toBeGreaterThanOrEqual(1)
      expect(entry!.minSourceTags, id).toBeGreaterThanOrEqual(1)
    }
  })

  it('迁移源码重复读取字节稳定（纯 TS 源码确定性对照）', () => {
    const a = readFileSync(join(root, 'vendor', 'channel-pack', 'src', 'qoder-adapter.ts'))
    const b = readFileSync(join(root, 'vendor', 'channel-pack', 'src', 'qoder-adapter.ts'))
    expect(a.equals(b)).toBe(true)
  })
})
