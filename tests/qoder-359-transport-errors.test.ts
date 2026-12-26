/**
 * Qoder 传输层错误分类（3.5.9 专项）。
 *
 * 症状来源：池里有多个账号，但 429 / 5xx / 非额度 401/403 一律被折成一句
 * `provider_error` ⇒ 第二个账号**从未被尝试**，`Retry-After` 被丢掉；
 * 同时 `10605` 的单次等待被 10s 上限切成 6 轮重发，每轮都可能重新排到队尾。
 *
 * 这里不复制实现，而是把 bundle 里**真实的**函数与 `QoderAdapter` 类切出来执行：
 * 假 fetch 返回真实形态的响应，断言换号、冷却时长、等待时长与错误码。
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const pack = readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')
  .replaceAll('\r\n', '\n')

/** 从 bundle 中切出一段源码（起止锚点都必须存在，起点必须唯一）。 */
function sliceBetween(startMarker: string, endMarker: string): string {
  const start = pack.indexOf(startMarker)
  if (start < 0) throw new Error(`pack.js: missing start marker ${startMarker}`)
  if (pack.indexOf(startMarker, start + startMarker.length) !== -1) {
    throw new Error(`pack.js: start marker is not unique: ${startMarker}`)
  }
  const end = pack.indexOf(endMarker, start + startMarker.length)
  if (end < 0) throw new Error(`pack.js: missing end marker ${endMarker}`)
  return pack.slice(start, end)
}

/** 业务码 / 队列码 / 换号文案的共享判定（与 pack 内的 model-queue.ts 同一段真实源码）。 */
const codeHelpers = sliceBetween('var QUEUE_BUSINESS_CODE = ', 'var QUEUE_MAX_DELAY_MS = ')
const queueHelpers = sliceBetween('var QUEUE_MAX_DELAY_MS = ', '// vendor/channel-pack/src/models.ts')
const classifier = sliceBetween(
  '// [xdpool-local] qoder-failure-classes — see tools/patch-pack-qoder-transport-errors.mjs',
  'var parseQoderQueueError = parseQueueError;',
)
const transportErrors = sliceBetween('function errorMessage4(error) {', 'var RAW_SNIPPET_LIMIT')
/** 切片跨过 `import` 行（bundle 的 ESM 顶部），`new Function` 里不能留 import。 */
const envelope = sliceBetween('// vendor/channel-pack/src/qoder-envelope.ts', '// vendor/channel-pack/src/qoder-product.ts')
  .replace(/^import .*$/gmu, '')
const adapterSource = sliceBetween('var parseQoderQueueError = parseQueueError;', '// vendor/channel-pack/src/trae-adapter.ts')

class LlmError extends Error {
  readonly code: string
  readonly options: Record<string, unknown> | undefined
  constructor(message: string, code: string, options?: Record<string, unknown>) {
    super(message)
    this.name = 'LlmError'
    this.code = code
    this.options = options
  }
}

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
  readonly adapter: { stream: (options: Record<string, unknown>) => AsyncGenerator<Chunk> }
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

/** 把真实适配器装配起来：假 fetch、假账号池、可观测的 sleep。 */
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

  const consumeOpenAiSse = async function* (response: Response) {
    yield { type: 'text-delta', index: 0, text: await response.text() }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  const QoderEncryptedInfer = {
    create: async () => ({
      prepareInfer: () => ({
        url: 'https://api2.qoder.sh/agent_chat_generation',
        headers: { authorization: 'Bearer COSY.test' },
        body: '{}',
      }),
    }),
  }

  const factory = new Function(
    'LlmError5', 'LlmError6', 'LlmError7', 'QUOTA_EXCEEDED_CODE', 'LlmAdapter4', 'ReasoningEffortId4',
    'consumeOpenAiSse', 'serializeMessages4', 'collectImages3', 'projectRequestImage',
    'QoderEncryptedInfer', 'isQoderExpired', 'providerCatalogVisible', 'laneAllowedIds',
    'registerAdapterIdempotent',
    `${codeHelpers}
     ${queueHelpers}
     ${classifier}
     ${transportErrors}
     ${envelope}
     ${adapterSource}
     return { QoderAdapter };`,
  )

  const { QoderAdapter } = factory(
    LlmError,
    LlmError,
    LlmError,
    'QUOTA_EXCEEDED',
    class {},
    (id: string) => id,
    consumeOpenAiSse,
    (messages: Array<{ role: string, content: unknown }>) => messages.map(message => ({
      role: message.role,
      content: typeof message.content === 'string' ? message.content : '',
    })),
    () => {},
    async () => undefined,
    QoderEncryptedInfer,
    () => false,
    async () => true,
    () => undefined,
    () => {},
  ) as { QoderAdapter: new (options: Record<string, unknown>) => Harness['adapter'] }

  const adapter = new QoderAdapter({
    product: { id: 'qoder', displayName: 'Qoder', fallbackModels: [], encryptedInferBase: 'https://api2.qoder.sh' },
    fetchImpl,
    resolveCredential: async () => credential('acct-A'),
    refresh: async () => { refreshCount += 1 },
    currentAccountId: () => 'acct-A',
    accountPool: pool,
    sleep: async (ms: number) => { sleeps.push(ms) },
  })

  return { adapter, poolCalls, sleeps, requests, refreshCount: () => refreshCount }
}

const STREAM_OPTIONS = {
  model: 'qfmodel',
  messages: [{ role: 'user', content: 'hi' }],
  sessionId: 'session-1',
}

async function collect(harness: Harness): Promise<Chunk[]> {
  const chunks: Chunk[] = []
  for await (const chunk of harness.adapter.stream(STREAM_OPTIONS)) chunks.push(chunk)
  return chunks
}

async function failure(harness: Harness): Promise<LlmError & { code: string }> {
  try {
    for await (const _chunk of harness.adapter.stream(STREAM_OPTIONS)) {
      // drain
    }
  } catch (error) {
    return error as LlmError
  }
  throw new Error('expected stream() to throw')
}

describe('失败分类表（与 dsh-providers-hub 语义逐格对齐）', () => {
  const classify = (code: string, text: string): string => {
    const factory = new Function(
      `${codeHelpers}\n${classifier}\nreturn { classifyQoderFailure, shouldRotateQoderFailure, recordsQoderRateLimit };`,
    )
    return (factory() as { classifyQoderFailure: (c: string, t: string) => string }).classifyQoderFailure(code, text)
  }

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
})

describe('HTTP 429：换号 + 按 Retry-After 抬高冷却', () => {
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

describe('10605 排队：按上游建议的 30/60s 等待，而不是切成 10s 一片', () => {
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

  it('单次等待仍有 5 分钟硬上限', async () => {
    const factory = new Function(
      `${codeHelpers}\n${queueHelpers}\nreturn { queueDelayMs, parseQueueError };`,
    )
    const mod = factory() as {
      queueDelayMs: (info: Record<string, unknown> | undefined) => number | undefined
      parseQueueError: (body: string) => Record<string, unknown> | undefined
    }
    expect(mod.queueDelayMs({ retryAfterSeconds: 3600 })).toBe(300_000)
    expect(mod.queueDelayMs({ retry_after_ms: 30_000 })).toBe(30_000)
    expect(mod.queueDelayMs(undefined)).toBeUndefined()
    const parsed = mod.parseQueueError(JSON.stringify({
      code: '10605',
      message: JSON.stringify({ isQueued: true, retryAfterSeconds: 30 }),
    }))
    expect(parsed?.retryAfterSeconds).toBe(30)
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

describe('补丁守卫：产物里必须留下这些形状', () => {
  it('适配器按类别换号，且 auth/upstream 不写冷却', () => {
    expect(adapterSource).toContain('classifyQoderFailure(httpErrorCode4(response.status), errorText)')
    expect(adapterSource).toContain('switchAccountOnQuota(options, triedAccounts, activeAccountId, "auth")')
    expect(adapterSource).toContain('switchAccountOnQuota(options, triedAccounts, activeAccountId, "transport")')
    expect(adapterSource).toContain('recordsQoderRateLimit(cls)')
    expect(adapterSource).toContain('parseQoderRetryAfterMs(response.headers)')
  })

  it('等待响应头的计时器在 finally 里清掉（否则会掐断长回复）', () => {
    expect(adapterSource).toContain('headerController')
    expect(adapterSource).toContain('clearTimeout(headerTimer)')
    expect(adapterSource).toContain('AbortSignal.any')
  })
})

describe('补丁脚本本身可重放', () => {
  const script = join(import.meta.dirname, '..', 'tools', 'patch-pack-qoder-transport-errors.mjs')

  /** 一个只含 `vendor/channel-pack/pack.js` 的临时树。 */
  function tree(packText: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'xdpool-qoder-patch-'))
    mkdirSync(join(dir, 'vendor', 'channel-pack'), { recursive: true })
    writeFileSync(join(dir, 'vendor', 'channel-pack', 'pack.js'), packText, 'utf8')
    return dir
  }

  const run = (dir: string, ...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8' })

  it('--check 在已打好补丁的产物上成功，在未打补丁的上失败', () => {
    const patched = run(tree(pack), '--check')
    expect(patched.status).toBe(0)
    expect(patched.stdout).toContain('present')

    const stripped = tree(pack.replaceAll('[xdpool-local] qoder-failure-classes', '[xdpool-local] removed'))
    expect(run(stripped, '--check').status).toBe(1)
  })

  it('重复执行不再改动产物（幂等）', () => {
    const dir = tree(pack)
    const before = readFileSync(join(dir, 'vendor', 'channel-pack', 'pack.js'), 'utf8')
    const again = run(dir)
    expect(again.status).toBe(0)
    expect(again.stdout).toContain('already patched')
    expect(readFileSync(join(dir, 'vendor', 'channel-pack', 'pack.js'), 'utf8')).toBe(before)
  })
})
