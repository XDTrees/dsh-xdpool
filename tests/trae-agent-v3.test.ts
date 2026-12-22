/**
 * TRAE CN 的 Agent V3 回退链路回归。
 *
 * `pack.js` 是另一个仓库的构建产物，本仓库以 `[xdpool-local]` 原地补丁维护
 * （`tools/patch-pack-trae-v3.mjs`）。这里同样把 bundle 里**真实的**实现切出来
 * 执行，而不是只对文本做存在性检查：
 *
 *   1. 封包：AES-256-GCM + `X-Request-Pin` / `X-Requested-At`（AAD）往返，篡改即失败；
 *   2. 准入：CN + `enterprise_id` 但无企业 host 走 V3；企业 console host / 非 CN 跳过；
 *      最后一轮用户消息带图片跳过，早前轮次图片替换为占位符；
 *   3. 模型名：`foo-max` 剥离 `-max`，目录里的 `qwen4-max` 保留原名；
 *   4. 工具：`mcp_tool_name` map、分片 `tool_call` 聚合、`run_mcp` 拆包剥离 `client_`；
 *   5. SSE：`thought` 正文与 `reasoning_content` 分离、正常 `turn_completion`、
 *      缺 `turn_completion` / 空输出报错；
 *   6. 状态机（真实的 `stream()` + 真实的 `agentV3Turn` / `agentV3Events`，只有
 *      `fetch` 与 chat 的 `send` 是假的）：chat 全 4011 → task 200 且不进冷却、
 *      1 小时内直走 V3；task 请求级拒绝 → 保留粘性、原错误抛出、不冷却；task
 *      账号级 4011 → 清粘性并回到既有轮换。
 *
 * 全部使用假凭据（`device_id` / `machine_id` 都是明显的测试值），不联网、不读写
 * 用户数据。
 */
import { describe, expect, it, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt } from 'node:crypto'

import { fileURLToPath } from 'node:url'

const packPath = new URL('../vendor/channel-pack/pack.js', import.meta.url)
const scriptPath = fileURLToPath(new URL('../tools/patch-pack-trae-v3.mjs', import.meta.url))
/** pack.js 同时含 CRLF 与 LF；切片与断言统一在 LF 视图上做。 */
const pack = readFileSync(packPath, 'utf8').replaceAll('\r\n', '\n')

function sliceBetween(text: string, start: string, end: string): string {
  const at = text.indexOf(start)
  if (at < 0) throw new Error(`pack.js: missing start marker ${start}`)
  if (text.indexOf(start, at + start.length) !== -1) throw new Error(`pack.js: start marker is not unique: ${start}`)
  const endAt = text.indexOf(end, at + start.length)
  if (endAt < 0) throw new Error(`pack.js: missing end marker ${end}`)
  return text.slice(at, endAt)
}

/** 错误分类 + 换号预算 / 诊断 + HTTP 映射（同一作用域里互相调用真实实现）。 */
const sharedSource = [
  sliceBetween(pack, 'var SESSION_DEAD_MARKERS = [', 'function isTraeTerminalError(kind) {'),
  sliceBetween(pack, 'var TRAE_RATE_LIMIT_FALLBACK_MS = 36e5;', 'var TRAE_MACHINE_ID_ROTATE_EVERY'),
  sliceBetween(pack, 'function errorDetail5(body) {', 'function traeStreamErrorMessage'),
].join('\n')

const v3ModuleSource = sliceBetween(
  pack,
  '// [xdpool-local] traeAgentV3 — see tools/patch-pack-trae-v3.mjs',
  'var TRAE_RATE_LIMIT_FALLBACK_MS = 36e5;',
)

const v3MethodsSource = sliceBetween(pack, '  agentV3Eligible(credential, options) {', '  async send(credential, body, options) {')

/**
 * 切一个方法：`header` 在同一 bundle 里可能有多个同名方法（各家适配器的
 * `stream`），所以先用方法体里**唯一**的 `inside` 定位，再向前找它的 header。
 */
function sliceMethod(header: string, inside: string, end: string): string {
  const insideAt = pack.indexOf(inside)
  if (insideAt < 0) throw new Error(`pack.js: missing inside marker ${inside}`)
  if (pack.indexOf(inside, insideAt + inside.length) !== -1) throw new Error(`pack.js: inside marker is not unique: ${inside}`)
  const at = pack.lastIndexOf(header, insideAt)
  if (at < 0) throw new Error(`pack.js: no ${header} before the inside marker`)
  const endAt = pack.indexOf(end, insideAt)
  if (endAt < 0) throw new Error(`pack.js: missing end marker ${end}`)
  return pack.slice(at, endAt)
}

const streamSource = sliceMethod(
  '  async *stream(options) {',
  '    await this.ensureRemoteModels();\n    let credential = await this.options.resolveCredential(options.model);',
  '  async rotateTraeAccount(options, tried, currentAccountId, markRateLimit) {',
)

class TestLlmError extends Error {
  readonly code: string
  readonly extra: unknown
  agentV3Why?: unknown
  agentV3RequestRefused?: boolean
  agentV3Emitted?: boolean
  upstreamCode?: number

  constructor(message: string, code: string, extra?: unknown) {
    super(message)
    this.name = 'TestLlmError'
    this.code = code
    this.extra = extra
  }
}

const identity = <T>(value: T): T => value

const resolveEmptyResponseReason = new Function(
  'EMPTY_RESPONSE_CODE',
  `${sliceBetween(pack, 'function resolveEmptyResponseReason(reason, blockCount) {', 'function createBlankReasoningSuppressor() {')}
   return resolveEmptyResponseReason;`,
)('EMPTY_RESPONSE') as (reason: Record<string, unknown>, blockCount: number) => Record<string, unknown>

/** V3 模块用到的宿主依赖；与适配器工厂共用同一份。 */
function makeEnv() {
  return {
    createHash3: createHash,
    randomBytesTrae: randomBytes,
    randomIntTrae: randomInt,
    createCipherivTrae: createCipheriv,
    createDecipherivTrae: createDecipheriv,
    LlmError8: TestLlmError,
    ToolCallId5: (id: string) => id,
    errorMessage5: (error: unknown) => (error instanceof Error ? error.message : String(error)),
    normalizeHarnessMessages: identity,
    resolveEmptyResponseReason,
    clampTraeMaxTokens: (value: unknown) => value,
    TRAE_AGENT_HOST: 'https://trae-api-cn.mchost.guru',
    collectImages4: () => undefined,
    serializeTraeMessages: (messages: unknown) => messages,
    isTraeExpired: () => false,
    transformToSOLOBody: (body: Record<string, unknown>) => ({ ...body, function: 'solo_work_lite' }),
  }
}

/** 纯 V3 模块：封包、准入、压平、工具、错误分流、粘性表。 */
function v3Module() {
  const env = makeEnv()
  return new Function(
    'env',
    `const { createHash3, randomBytesTrae, randomIntTrae, createCipherivTrae, createDecipherivTrae, LlmError8, normalizeHarnessMessages } = env;
     ${sharedSource}
     ${v3ModuleSource}
     return {
       traeAgentV3Seal, traeAgentV3Unseal, traeAgentV3Enterprise, traeAgentV3Device, traeAgentV3Flatten,
       traeAgentV3Tools, traeAgentV3MergeArgs, traeAgentV3UnwrapCall, traeAgentV3RefusedRequest,
       traeAgentV3StickyKey, traeAgentV3Held, traeAgentV3Hold, traeAgentV3Release, traeAgentV3WhyOf,
     };`,
  )(env) as {
    traeAgentV3Seal: (plain: string) => { body: string, pin: string, at: string }
    traeAgentV3Unseal: (body: string, pin: string, at: string) => string
    traeAgentV3Enterprise: (credential: Record<string, unknown>) => boolean
    traeAgentV3Device: (credential: Record<string, unknown>) => { deviceId: string, machineId: string }
    traeAgentV3Flatten: (messages: unknown[]) => { prompt: string, system: string } | null
    traeAgentV3Tools: (tools: unknown[], toolChoice?: unknown) => { list: Array<Record<string, unknown>>, names: Record<string, string[]>, declared: string[] }
    traeAgentV3MergeArgs: (pieces: unknown[]) => Record<string, unknown>
    traeAgentV3UnwrapCall: (name: string, args: Record<string, unknown>, declared: Set<string>) => { name: string, args: Record<string, unknown> }
    traeAgentV3RefusedRequest: (why: { status: number, code: unknown, message: string }) => boolean
    traeAgentV3StickyKey: (credential: Record<string, unknown>, accountId: string) => string
    traeAgentV3Held: (key: string) => boolean
    traeAgentV3Hold: (key: string) => void
    traeAgentV3Release: (key: string) => void
    traeAgentV3WhyOf: (status: number, text: string) => { status: number, code: unknown, message: string }
  }
}

/** 真实适配器：`stream`、V3 方法与 V3 模块都是 bundle 里的实现。 */
function adapterClass() {
  const env = makeEnv()
  return new Function(
    'env',
    `const { createHash3, randomBytesTrae, randomIntTrae, createCipherivTrae, createDecipherivTrae, LlmError8, ToolCallId5, errorMessage5, clampTraeMaxTokens, normalizeHarnessMessages, resolveEmptyResponseReason, TRAE_AGENT_HOST, collectImages4, serializeTraeMessages, isTraeExpired, transformToSOLOBody } = env;
     ${sharedSource}
     ${v3ModuleSource}
     return class {
       constructor(host) { Object.assign(this, host); }
       ${v3MethodsSource}
       ${streamSource}
     };`,
  )(env) as new (host: Record<string, unknown>) => {
    stream: (options: Record<string, unknown>) => AsyncGenerator<Record<string, unknown>>
    agentV3Model: (model: string) => string
    agentV3Eligible: (credential: Record<string, unknown>, options: Record<string, unknown>) => boolean
    agentV3Task: (credential: Record<string, unknown>, options: Record<string, unknown>) => Record<string, unknown> | null
  }
}

const fakeCredential = (overrides: Record<string, unknown> = {}) => ({
  access_token: 'fake-token-not-a-real-credential',
  uid: '1234567890123456',
  device_id: '123456789012345',
  machine_id: 'a'.repeat(64),
  ...overrides,
})

const sse = (events: Array<[string, unknown]>): string =>
  events.map(([name, data]) => `event:${name}\ndata:${JSON.stringify(data)}\n\n`).join('')

const answerEvents: Array<[string, unknown]> = [
  ['agent_identity', {}],
  ['thought', { thought: 'ok' }],
  ['turn_completion', { finish_reason: 'end_turn' }],
]

function response(status: number, body: string, contentType = 'application/json'): Response {
  return new Response(body, { status, headers: { 'content-type': contentType } })
}

/** 消费生成器并收集块；抛错时把错误交给调用方断言。 */
async function drain(iterator: AsyncGenerator<Record<string, unknown>>): Promise<{ chunks: Array<Record<string, unknown>>, error?: TestLlmError }> {
  const chunks: Array<Record<string, unknown>> = []
  try {
    for await (const chunk of iterator) chunks.push(chunk)
    return { chunks }
  } catch (error) {
    if (error instanceof TestLlmError) return { chunks, error }
    throw error
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('Agent V3 封包（AES-256-GCM + pin + AAD）', () => {
  it('seal / unseal 往返，pin 是 16 hex、at 是 Unix 秒，body 带 nonce 与 tag', () => {
    const v3 = v3Module()
    const plain = JSON.stringify({ model_name: 'glm-5.2', query: '你好' })
    const sealed = v3.traeAgentV3Seal(plain)
    expect(sealed.pin).toMatch(/^[0-9a-f]{16}$/)
    expect(sealed.at).toMatch(/^\d{10}$/)
    const bytes = Buffer.from(sealed.body, 'base64')
    // 12 字节 nonce + 密文 + 16 字节 tag
    expect(bytes.length).toBeGreaterThanOrEqual(12 + 16)
    expect(v3.traeAgentV3Unseal(sealed.body, sealed.pin, sealed.at)).toBe(plain)
  })

  it('AAD 用的是 X-Requested-At：换掉 at 或 pin 都解不开', () => {
    const v3 = v3Module()
    const sealed = v3.traeAgentV3Seal('{"a":1}')
    expect(() => v3.traeAgentV3Unseal(sealed.body, sealed.pin, String(Number(sealed.at) + 1))).toThrow()
    expect(() => v3.traeAgentV3Unseal(sealed.body, '0'.repeat(16), sealed.at)).toThrow()
  })
})

describe('Agent V3 准入与设备号', () => {
  it('enterprise_id 但没有企业 console host 时不跳过（实测这类 CN 账号可用）', () => {
    const v3 = v3Module()
    expect(v3.traeAgentV3Enterprise(fakeCredential({ enterprise_id: 'ent-12345678' }))).toBe(false)
  })

  it('凭据明确带企业 console host 时跳过', () => {
    const v3 = v3Module()
    expect(v3.traeAgentV3Enterprise(fakeCredential({ host: 'https://console.enterprise.trae.cn' }))).toBe(true)
    expect(v3.traeAgentV3Enterprise(fakeCredential({ host: 'https://console.enterprise.trae.cn/usage' }))).toBe(true)
    expect(v3.traeAgentV3Enterprise(fakeCredential({ host: 'https://api.trae.cn' }))).toBe(false)
    expect(v3.traeAgentV3Enterprise(fakeCredential({ host: 'not a url' }))).toBe(false)
  })

  it('已是 15 位 / 64 hex 的凭据原样使用，旧的 16/32 只在请求时派生', () => {
    const v3 = v3Module()
    const current = v3.traeAgentV3Device(fakeCredential())
    expect(current).toEqual({ deviceId: '123456789012345', machineId: 'a'.repeat(64) })

    const legacy = v3.traeAgentV3Device(fakeCredential({
      device_id: '1234567890123456',
      machine_id: 'b'.repeat(32),
    }))
    expect(legacy.deviceId).toMatch(/^\d{15}$/)
    expect(legacy.deviceId).not.toBe('1234567890123456')
    expect(legacy.machineId).toMatch(/^[0-9a-f]{64}$/)
    // 同一凭据派生结果稳定，不会每次请求漂移。
    expect(v3.traeAgentV3Device(fakeCredential({ device_id: '1234567890123456', machine_id: 'b'.repeat(32) }))).toEqual(legacy)
  })

  it('模型名：foo-max 剥离，目录里的 qwen4-max 保留', () => {
    const Adapter = adapterClass()
    const host = new Adapter({ product: { agentHost: 'https://trae-api-cn.mchost.guru', appId: 'app' }, remoteMeta: new Map([['qwen4-max', {}]]), fallbackIndex: new Map() })
    expect(host.agentV3Model('foo-max')).toBe('foo')
    expect(host.agentV3Model('qwen4-max')).toBe('qwen4-max')
    expect(host.agentV3Model('glm-5.2')).toBe('glm-5.2')
  })

  it('最后一轮用户消息带图片时 task 拒绝承载；早前轮次图片替换为占位符', () => {
    const v3 = v3Module()
    expect(v3.traeAgentV3Flatten([
      { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', attachment: { attachmentId: 'x' } }] },
    ])).toBeNull()

    const flat = v3.traeAgentV3Flatten([
      { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', attachment: { attachmentId: 'x' } }] },
      { role: 'assistant', content: [{ type: 'text', text: '看到了' }] },
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
    ])
    expect(flat).not.toBeNull()
    expect(flat?.prompt).toContain('历史图片')
    expect(flat?.prompt).toContain('User: 继续')
  })

  it('system 走 raw_rules，不进 prompt', () => {
    const v3 = v3Module()
    const flat = v3.traeAgentV3Flatten([
      { role: 'system', content: '你是助手' },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ])
    expect(flat).toEqual({ prompt: 'User: hi', system: '你是助手' })
  })
})

describe('Agent V3 工具协议', () => {
  it('mcp_tool_name 是 map，mcp_tool_list 只有 client 一个 server', () => {
    const v3 = v3Module()
    const tools = v3.traeAgentV3Tools([
      { name: 'get_time', description: 'now', parameters: { type: 'object', properties: {} } },
      { name: 'get_time', description: 'duplicate' },
    ])
    expect(tools.names).toEqual({ client: ['get_time'] })
    expect(tools.list).toHaveLength(1)
    const server = tools.list[0] as { server_name: string, defer_loading_server_name: string, tools: Array<Record<string, string>> }
    expect(server.server_name).toBe('client')
    expect(server.defer_loading_server_name).toBe('client')
    expect(server.tools[0]?.full_label).toBe('client_get_time')
    expect(typeof server.tools[0]?.input_schema).toBe('string')
    expect(v3.traeAgentV3Tools([{ name: 'a' }], 'none')).toEqual({ list: [], names: {}, declared: [] })
  })

  it('分片 tool_call 按 id 聚合，run_mcp 拆包并剥离 client_ 前缀', () => {
    const v3 = v3Module()
    const merged = v3.traeAgentV3MergeArgs([
      '{"tool_name":"client_get_time"}',
      '{"args":{"timezone":"Asia/Shanghai"},"server_name":"client"}',
    ])
    expect(merged).toEqual({ tool_name: 'client_get_time', args: { timezone: 'Asia/Shanghai' }, server_name: 'client' })
    const unwrapped = v3.traeAgentV3UnwrapCall('run_mcp', merged, new Set(['get_time']))
    expect(unwrapped).toEqual({ name: 'get_time', args: { timezone: 'Asia/Shanghai' } })
  })

  it('整段重复发送的字符串参数不会翻倍', () => {
    const v3 = v3Module()
    expect(v3.traeAgentV3MergeArgs(['{"a":"hello"}', '{"a":"hello"}'])).toEqual({ a: 'hello' })
  })
})

describe('Agent V3 错误分流（请求级 vs 账号级）', () => {
  it('有名有姓且不是 4011 / 4008 / 1005 / 1001 的 4xx 是请求级', () => {
    const v3 = v3Module()
    expect(v3.traeAgentV3RefusedRequest({ status: 400, code: 4001, message: 'config item is empty' })).toBe(true)
    expect(v3.traeAgentV3RefusedRequest({ status: 200, code: 4003, message: 'bad tool' })).toBe(true)
  })

  it('4011 / 4008 / 1005 / 1001 / 401 / 429 / 5xx / 额度措辞的 403 是账号级', () => {
    const v3 = v3Module()
    for (const why of [
      { status: 200, code: 4011, message: 'rate limit' },
      { status: 200, code: '4011', message: 'rate limit' },
      { status: 200, code: 4008, message: 'quota' },
      { status: 200, code: 1005, message: 'plan' },
      { status: 200, code: 1001, message: 'sign in again' },
      { status: 401, code: 4003, message: 'whoever' },
      { status: 429, code: 4003, message: 'slow down' },
      { status: 502, code: 4003, message: 'bad gateway' },
      { status: 403, code: 4003, message: 'quota exceeded' },
      { status: 200, code: '', message: 'no code' },
    ]) {
      expect(v3.traeAgentV3RefusedRequest(why), JSON.stringify(why)).toBe(false)
    }
  })

  it('whyOf 只取业务码与 message，不把整个 body 当消息', () => {
    const v3 = v3Module()
    expect(v3.traeAgentV3WhyOf(429, '{"code":4011,"message":"exceeded the rate limit"}')).toEqual({
      status: 429,
      code: 4011,
      message: 'exceeded the rate limit',
    })
    expect(v3.traeAgentV3WhyOf(400, 'not json body')).toEqual({ status: 400, code: null, message: 'not json body' })
  })
})

describe('Agent V3 粘性表', () => {
  it('成功后 1 小时内命中，过期即释放；键里没有明文 token', () => {
    const v3 = v3Module()
    const credential = fakeCredential()
    const key = v3.traeAgentV3StickyKey(credential, 'acc-1')
    expect(key).toMatch(/^[0-9a-f]{64}$/)
    expect(key).not.toContain('fake-token')
    expect(v3.traeAgentV3StickyKey(credential, 'acc-2')).not.toBe(key)

    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-23T00:00:00Z'))
    v3.traeAgentV3Hold(key)
    expect(v3.traeAgentV3Held(key)).toBe(true)
    vi.setSystemTime(new Date('2026-12-23T00:59:59Z'))
    expect(v3.traeAgentV3Held(key)).toBe(true)
    vi.setSystemTime(new Date('2026-12-23T01:00:00Z'))
    expect(v3.traeAgentV3Held(key)).toBe(false)

    v3.traeAgentV3Hold(key)
    v3.traeAgentV3Release(key)
    expect(v3.traeAgentV3Held(key)).toBe(false)
  })
})

describe('Agent V3 SSE 解析（真实 agentV3Events）', () => {
  function eventsOf(sseText: string, tools: unknown[] = []) {
    const Adapter = adapterClass()
    const host = new Adapter({
      product: { agentHost: 'https://trae-api-cn.mchost.guru', appId: 'app' },
      remoteMeta: new Map(),
      fallbackIndex: new Map(),
      options: { model: 'glm-5.2', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools },
    })
    const generator = (host as unknown as { agentV3Events: (r: Response, o: unknown, k: string) => AsyncGenerator<Record<string, unknown>> })
      .agentV3Events(response(200, sseText, 'text/event-stream'), { tools }, 'sticky-key')
    return generator
  }

  it('thought 正文与 reasoning_content 分开，turn_completion 收敛 finish', async () => {
    const generator = eventsOf(sse([
      ['thought', { reasoning_content: '想一想' }],
      ['thought', { thought: 'ok' }],
      ['token_usage', { prompt_tokens: 3, completion_tokens: 1 }],
      ['turn_completion', { finish_reason: 'end_turn' }],
    ]))
    const { chunks, error } = await drain(generator)
    expect(error).toBeUndefined()
    expect(chunks.find(chunk => chunk.type === 'reasoning-delta')?.text).toBe('想一想')
    expect(chunks.find(chunk => chunk.type === 'text-delta')?.text).toBe('ok')
    expect(chunks.find(chunk => chunk.type === 'usage')?.usage).toEqual({ inputTokens: 3, outputTokens: 1 })
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('分片 tool_call 聚合成 run_mcp 拆包后的真实工具', async () => {
    const generator = eventsOf(sse([
      ['tool_call', { toolcall_id: 'c1', tool_name: 'run_mcp', arguments: '{"tool_name":"client_get_time"}' }],
      ['tool_call', { toolcall_id: 'c1', arguments: '{"args":{"timezone":"Asia/Shanghai"},"server_name":"client"}' }],
      ['turn_completion', { finish_reason: 'tool_calls' }],
    ]), [{ name: 'get_time', description: 'now', parameters: { type: 'object' } }])
    const { chunks, error } = await drain(generator)
    expect(error).toBeUndefined()
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
    const blockEnd = chunks.find(chunk => chunk.type === 'block-end') as { block: { type: string, name: string, arguments: string } }
    expect(blockEnd.block.type).toBe('tool-call')
    expect(blockEnd.block.name).toBe('get_time')
    expect(JSON.parse(blockEnd.block.arguments)).toEqual({ timezone: 'Asia/Shanghai' })
  })

  it('缺 turn_completion 按错误返回', async () => {
    const generator = eventsOf(sse([['thought', { thought: 'ok' }]]))
    const { error } = await drain(generator)
    expect(error?.message).toContain('ended before its turn did')
  })

  it('完全无输出按错误 finish 返回', async () => {
    const generator = eventsOf(sse([
      ['agent_status', {}],
      ['turn_completion', { finish_reason: 'stop' }],
    ]))
    const { chunks, error } = await drain(generator)
    expect(error).toBeUndefined()
    const finish = chunks.at(-1) as { reason: { kind: string, failure: { code: string } } }
    expect(finish.reason.kind).toBe('error')
    expect(finish.reason.failure.code).toBe('EMPTY_RESPONSE')
  })
})

describe('Agent V3 状态机（真实 stream + 真实 agentV3Turn）', () => {
  interface Scenario {
    chatResponses: Response[]
    v3Responses: Response[]
    consumeSseError?: () => Error
  }

  function makeAdapter(scenario: Scenario) {
    const Adapter = adapterClass()
    const fetched: Array<{ url: string, headers: Record<string, string>, body: string }> = []
    const sent: number[] = []
    const rateLimited: string[] = []
    const accounts: Record<string, Record<string, unknown>> = {
      'acc-1': fakeCredential(),
      'acc-2': fakeCredential({ device_id: '987654321098765', machine_id: 'c'.repeat(64) }),
    }
    const pool = {
      async findAccountIdByCredential(_provider: string, token: string) {
        const id = Object.keys(accounts).find(candidate => accounts[candidate]?.access_token === token)
        return id ?? ''
      },
      async getAvailableAccount(_provider: string, _model: string, tried: Set<string>) {
        const id = Object.keys(accounts).find(candidate => !tried.has(candidate))
        return id === undefined ? null : { entry: { id }, credential: accounts[id] }
      },
      async updateModelRateLimit(accountId: string) {
        rateLimited.push(accountId)
      },
    }
    const host = Object.assign(new Adapter({
      product: { id: 'trae', agentHost: 'https://trae-api-cn.mchost.guru', appId: 'test-app' },
      remoteMeta: new Map(),
      fallbackIndex: new Map(),
      ensureRemoteModels: async () => undefined,
      inputModalitiesFor: () => ['text'],
      channelFor: () => 'solo_work_lite',
      maxModeFor: () => false,
      options: {
        model: 'glm-5.2',
        messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
        resolveCredential: async () => accounts['acc-1'],
        refresh: async () => undefined,
        accountPool: pool,
      },
      async send() {
        sent.push(Date.now())
        const next = scenario.chatResponses.shift()
        if (next === undefined) throw new Error("unexpected chat request")
        return next.clone()
      },
      async *consumeSse() {
        if (scenario.consumeSseError !== undefined) throw scenario.consumeSseError()
        yield { type: 'text-delta', index: 0, text: 'chat' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
      async fetchImpl(url: string, init: { headers: Record<string, string>, body: string }) {
        fetched.push({ url, headers: init.headers, body: init.body })
        const next = scenario.v3Responses.shift()
        if (next === undefined) throw new Error('unexpected create_agent_task request')
        return next
      },
      async rotateTraeAccount(_options: unknown, tried: Set<string>, currentAccountId: string, markRateLimit: boolean) {
        if (markRateLimit) rateLimited.push(currentAccountId)
        const id = await pool.getAvailableAccount('trae', 'glm-5.2', tried)
        if (id === null) return undefined
        tried.add(id.entry.id)
        return { credential: id.credential, accountId: id.entry.id }
      },
    }) as unknown as Record<string, unknown>, { remoteMeta: new Map(), fallbackIndex: new Map() })
    return { host, fetched, sent, rateLimited }
  }

  const chat4011 = () => response(429, '{"code":4011,"message":"exceeded the rate limit"}')
  const chatOK = () => response(200, sse([['output', { response: 'chat' }], ['done', { finish_reason: 'stop' }]]), 'text/event-stream')
  const v3OK = () => response(200, sse(answerEvents), 'text/event-stream')
  const v3Refused = () => response(400, '{"code":4001,"message":"config item is empty"}')
  const v3Account = () => response(429, '{"code":4011,"message":"exceeded the rate limit"}')

  it('chat 全 4011 → task 200：不进冷却，1 小时内下一请求直走 V3', async () => {
    const scenario: Scenario = { chatResponses: [chat4011()], v3Responses: [v3OK(), v3OK()] }
    const { host, fetched, sent, rateLimited } = makeAdapter(scenario)
    const options = (host as unknown as { options: Record<string, unknown> }).options

    const first = await drain((host as unknown as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(options))
    expect(first.error).toBeUndefined()
    expect(first.chunks.find(chunk => chunk.type === 'text-delta')?.text).toBe('ok')
    expect(sent).toHaveLength(1)
    expect(rateLimited).toEqual([])
    expect(fetched).toHaveLength(1)

    // 请求头与 body 都按 0.2.85 的约定
    const call = fetched[0]!
    expect(call.url).toBe('https://api5-normal.mchost.guru/api/agent/v3/create_agent_task')
    expect(call.headers['X-Request-Pin']).toMatch(/^[0-9a-f]{16}$/)
    expect(call.headers['X-Requested-At']).toMatch(/^\d{10}$/)
    expect(call.headers['X-Requested-At-Ms']).toMatch(/^\d{13}$/)
    expect(call.headers.Authorization).toBe('Cloud-IDE-JWT fake-token-not-a-real-credential')
    expect(call.headers['X-App-Id']).toBe('test-app')

    const v3 = v3Module()
    const task = JSON.parse(v3.traeAgentV3Unseal(call.body, call.headers['X-Request-Pin']!, call.headers['X-Requested-At']!)) as Record<string, unknown>
    expect(task.model_name).toBe('glm-5.2')
    expect(task.config_name).toBe('glm-5.2')
    expect(task.device_id).toBe('123456789012345')
    expect(task.mcp_tool_name).toEqual({})
    expect(task.raw_rules).toEqual([])

    // 第二个请求：chat 不再被问，V3 直接答
    const second = await drain((host as unknown as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(options))
    expect(second.error).toBeUndefined()
    expect(sent).toHaveLength(1)
    expect(fetched).toHaveLength(2)
  })

  it('task 请求级拒绝：保留粘性、原错误抛出、不冷却账号', async () => {
    const scenario: Scenario = { chatResponses: [chat4011()], v3Responses: [v3Refused(), v3Refused()] }
    const { host, fetched, sent, rateLimited } = makeAdapter(scenario)
    const options = (host as unknown as { options: Record<string, unknown> }).options

    const first = await drain((host as unknown as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(options))
    expect(first.error?.message).toContain('4001')
    expect(first.error?.message).toContain('config item is empty')
    expect(rateLimited).toEqual([])
    expect(sent).toHaveLength(1)

    // 粘性保留：下一次仍先问 task（chat 不再被问）
    const second = await drain((host as unknown as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(options))
    expect(second.error?.message).toContain('4001')
    expect(sent).toHaveLength(1)
    expect(fetched).toHaveLength(2)
  })

  it('task 账号级 4011：清粘性并回到既有换号 / 冷却路径', async () => {
    const scenario: Scenario = { chatResponses: [chat4011(), chatOK(), chatOK()], v3Responses: [v3Account()] }
    const { host, fetched, sent, rateLimited } = makeAdapter(scenario)
    const options = (host as unknown as { options: Record<string, unknown> }).options

    const first = await drain((host as unknown as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(options))
    expect(first.error).toBeUndefined()
    expect(rateLimited).toEqual(['acc-1'])
    expect(sent).toHaveLength(2)
    expect(fetched).toHaveLength(1)

    // 粘性已清：下一轮先问 chat 并成功，不再先问 task
    const second = await drain((host as unknown as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(options))
    expect(second.error).toBeUndefined()
    expect(sent).toHaveLength(3)
    expect(fetched).toHaveLength(1)
  })

  it('SSE 里的 4011 也触发 V3；4008 不触发', async () => {
    const rotatable = (code: number) => () => {
      const error = new TestLlmError('rotatable', 'TRAE_ROTATABLE_STREAM_ERROR')
      error.upstreamCode = code
      return error
    }
    const scenario: Scenario = { chatResponses: [chatOK()], v3Responses: [v3OK()], consumeSseError: rotatable(4011) }
    const { host, fetched } = makeAdapter(scenario)
    const options = (host as unknown as { options: Record<string, unknown> }).options
    const { chunks, error } = await drain((host as unknown as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(options))
    expect(error).toBeUndefined()
    expect(fetched).toHaveLength(1)
    expect(chunks.find(chunk => chunk.type === 'text-delta')?.text).toBe('ok')

    const skipped: Scenario = { chatResponses: [chatOK(), chatOK()], v3Responses: [], consumeSseError: rotatable(4008) }
    const second = makeAdapter(skipped)
    const secondOptions = (second.host as unknown as { options: Record<string, unknown> }).options
    await drain((second.host as unknown as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(secondOptions))
    expect(second.fetched).toHaveLength(0)
  })

  // V3 已经把块交给调用方之后就不能换号重放：宿主已经收到 index 0 的正文 / 工具调用，
  // 换到新账号后块索引从头再来，用户会看到重复或错位的输出。
  const v3TextThenError = (code: number) => response(200, sse([
    ['thought', { thought: '半截正文' }],
    ['error', { code, message: 'rate limit' }],
  ]), 'text/event-stream')
  const v3ToolThenError = (code: number) => response(200, sse([
    ['tool_call', { toolcall_id: 'c1', tool_name: 'run_mcp', arguments: '{"tool_name":"client_get_time"}' }],
    ['error', { code, message: 'rate limit' }],
  ]), 'text/event-stream')
  const v3SilentError = (code: number) => response(200, sse([
    ['error', { code, message: 'rate limit' }],
  ]), 'text/event-stream')

  it('V3 输出正文后收到 4011：不换号、不冷却、不重复输出', async () => {
    const scenario: Scenario = { chatResponses: [chat4011(), chatOK()], v3Responses: [v3TextThenError(4011)] }
    const { host, fetched, sent, rateLimited } = makeAdapter(scenario)
    const options = (host as unknown as { options: Record<string, unknown> }).options

    const { chunks, error } = await drain((host as unknown as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(options))
    expect(error?.message).toContain('4011')
    // 错误上带「已输出」标记，调用方据此判断不能换号。
    expect(error?.agentV3Emitted).toBe(true)
    expect(sent).toHaveLength(1)
    expect(fetched).toHaveLength(1)
    expect(rateLimited).toEqual([])
    // 只有 V3 已经交出去的那一段；没有第二个账号的 chat 输出，也没有 finish。
    expect(chunks.filter(chunk => chunk.type === 'text-delta')).toHaveLength(1)
    expect(chunks.map(chunk => chunk.type)).not.toContain('finish')
  })

  it('V3 输出工具调用后收到 4011：不换号、不冷却、工具调用不重放', async () => {
    const scenario: Scenario = { chatResponses: [chat4011(), chatOK()], v3Responses: [v3ToolThenError(4011)] }
    const { host, fetched, sent, rateLimited } = makeAdapter(scenario)
    const options = (host as unknown as { options: Record<string, unknown> }).options

    const { chunks, error } = await drain((host as unknown as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(options))
    expect(error?.message).toContain('4011')
    expect(sent).toHaveLength(1)
    expect(fetched).toHaveLength(1)
    expect(rateLimited).toEqual([])
    expect(chunks.filter(chunk => chunk.type === 'tool-call-delta')).toHaveLength(1)
    expect(chunks.map(chunk => chunk.type)).not.toContain('finish')
  })

  it('V3 尚未输出任何内容时收到 4011：仍按账号级失败换号并冷却', async () => {
    const scenario: Scenario = { chatResponses: [chat4011(), chatOK()], v3Responses: [v3SilentError(4011)] }
    const { host, fetched, sent, rateLimited } = makeAdapter(scenario)
    const options = (host as unknown as { options: Record<string, unknown> }).options

    const { chunks, error } = await drain((host as unknown as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(options))
    expect(error).toBeUndefined()
    expect(rateLimited).toEqual(['acc-1'])
    expect(sent).toHaveLength(2)
    expect(fetched).toHaveLength(1)
    expect(chunks.find(chunk => chunk.type === 'text-delta')?.text).toBe('chat')
  })

  it('V3 输出正文后收到请求级 4001：保留粘性、不冷却、不换号', async () => {
    const scenario: Scenario = { chatResponses: [chat4011(), chatOK()], v3Responses: [v3TextThenError(4001), v3TextThenError(4001)] }
    const { host, fetched, sent, rateLimited } = makeAdapter(scenario)
    const options = (host as unknown as { options: Record<string, unknown> }).options

    const first = await drain((host as unknown as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(options))
    expect(first.error?.message).toContain('4001')
    expect(sent).toHaveLength(1)
    expect(rateLimited).toEqual([])

    // 粘性仍在：下一次仍然直问 task，chat 不再被问。
    const second = await drain((host as unknown as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(options))
    expect(second.error?.message).toContain('4001')
    expect(sent).toHaveLength(1)
    expect(fetched).toHaveLength(2)
  })

  it('粘性直走 V3 时输出后出错：不回退 chat、不换号', async () => {
    const scenario: Scenario = { chatResponses: [chat4011()], v3Responses: [v3OK(), v3TextThenError(4011), chatOK()] }
    const { host, fetched, sent, rateLimited } = makeAdapter(scenario)
    const options = (host as unknown as { options: Record<string, unknown> }).options

    const first = await drain((host as unknown as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(options))
    expect(first.error).toBeUndefined()
    expect(sent).toHaveLength(1)

    const second = await drain((host as unknown as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(options))
    expect(second.error?.message).toContain('4011')
    expect(sent).toHaveLength(1)
    expect(fetched).toHaveLength(2)
    expect(rateLimited).toEqual([])
    expect(second.chunks.filter(chunk => chunk.type === 'text-delta')).toHaveLength(1)
  })

  it('chat SSE 4011 触发 V3，V3 输出后出错：同样不换号、不重复输出', async () => {
    const rotatable = () => {
      const error = new TestLlmError('rotatable', 'TRAE_ROTATABLE_STREAM_ERROR')
      error.upstreamCode = 4011
      return error
    }
    const scenario: Scenario = { chatResponses: [chatOK(), chatOK()], v3Responses: [v3TextThenError(4011)], consumeSseError: rotatable }
    const { host, fetched, sent, rateLimited } = makeAdapter(scenario)
    const options = (host as unknown as { options: Record<string, unknown> }).options

    const { chunks, error } = await drain((host as unknown as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(options))
    expect(error?.message).toContain('4011')
    expect(error?.agentV3Emitted).toBe(true)
    expect(sent).toHaveLength(1)
    expect(fetched).toHaveLength(1)
    expect(rateLimited).toEqual([])
    expect(chunks.filter(chunk => chunk.type === 'text-delta')).toHaveLength(1)
  })
})

describe('补丁脚本幂等性', () => {
  it('重复执行不报错且 pack.js 字节不变', () => {
    const before = readFileSync(packPath)
    const first = execFileSync(process.execPath, [scriptPath], { encoding: 'utf8' })
    const middle = readFileSync(packPath)
    const second = execFileSync(process.execPath, [scriptPath], { encoding: 'utf8' })
    const after = readFileSync(packPath)
    expect(first).toContain('already applied')
    expect(second).toContain('already applied')
    expect(second).toContain('already patched')
    expect(middle.equals(before)).toBe(true)
    expect(after.equals(before)).toBe(true)
  })
})
