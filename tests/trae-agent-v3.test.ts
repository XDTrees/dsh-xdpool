/**
 * TRAE CN 的 Agent V3 回退链路回归（B3 起直测 TS 源码）。
 *
 * 测试口径：不再从 shipped `pack.js` 切代码段用 `new Function` 执行，改为直接 import
 * `vendor/channel-pack/src/` 下的真实 TS 模块：
 *   - 纯函数（封包、准入、压平、工具白名单/schema 过滤、脱敏、错误分类、粘性表）直接
 *     调用 `trae-agent-v3.ts` 与 `trae-errors.ts` 的导出；
 *   - 状态机用例直接运行真实 `TraeAdapter.stream()`、`agentV3Turn`、`agentV3Events`，
 *     只替换传输层（`fetchImpl` / `send`）与池选号桩（`accountPool`）；
 *   - 模块级粘性表/失败摘要在每个用例后通过 `resetTraeAgentV3StateForTests()` 清理，
 *     不用共享 Map 交叉污染用例。
 *   - `tests/trae-rotation-271.test.ts` 亦已改为直测 TS 源码。
 * 全部使用假凭据（`device_id` / `machine_id` 都是明显的测试值），不联网、不读写用户数据。
 */
import { describe, expect, it, afterEach, vi } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { MIGRATED_MARKERS } from '../scripts/lib/channel-pack-gate.mjs'
import { join } from 'node:path'
import { LlmError } from '@deepseek-ai/dsh-llm'

import {
  TRAE_AGENT_V3_OLD_IMAGE,
  TRAE_AGENT_V3_RAW_RULES_MAX_CHARS,
  resetTraeAgentV3StateForTests,
  traeAgentV3Available,
  traeAgentV3BodySummary,
  traeAgentV3CallBlocked,
  traeAgentV3Device,
  traeAgentV3Enterprise,
  traeAgentV3Error,
  traeAgentV3FailureDigest,
  traeAgentV3Flatten,
  traeAgentV3Headers,
  traeAgentV3Held,
  traeAgentV3Hold,
  traeAgentV3MergeArgs,
  traeAgentV3RefusedRequest,
  traeAgentV3Release,
  traeAgentV3RememberFailure,
  traeAgentV3Scrub,
  traeAgentV3Seal,
  traeAgentV3StickyKey,
  traeAgentV3TaskFor,
  traeAgentV3Tools,
  traeAgentV3Unseal,
  traeAgentV3UnwrapCall,
  traeAgentV3ValueFits,
  traeAgentV3WhyOf,
} from '../vendor/channel-pack/src/trae-agent-v3.ts'
import {
  classifyTraeError,
  isTrae4011,
  isTraeAccessRejected,
  recordsTraeRateLimit,
  shouldRotateTraeAccount,
  traeRetryAfterMs,
} from '../vendor/channel-pack/src/trae-errors.ts'
import {
  TraeAdapter,
  serializeTraeMessages as realSerializeTraeMessages,
} from '../vendor/channel-pack/src/trae-adapter.ts'
import { traeModalityOverride } from '../vendor/channel-pack/src/trae.ts'
import { TRAE } from '../vendor/channel-pack/src/trae-product.ts'


type TestLlmError = LlmError & {
  agentV3Why?: unknown
  agentV3RequestRefused?: boolean
  agentV3Emitted?: boolean
  upstreamCode?: number
}
// 值别名指向真实 `LlmError`：被测 TS 模块抛出的真实 `LlmError` 均满足 `instanceof TestLlmError`。
const TestLlmError = LlmError

function v3Module() {
  return {
    traeAgentV3Seal, traeAgentV3Unseal, traeAgentV3Enterprise, traeAgentV3Device, traeAgentV3Flatten,
    traeAgentV3Tools, traeAgentV3MergeArgs, traeAgentV3UnwrapCall, traeAgentV3RefusedRequest,
    traeAgentV3StickyKey, traeAgentV3Held, traeAgentV3Hold, traeAgentV3Release, traeAgentV3WhyOf,
    traeAgentV3Headers, traeAgentV3Available, traeAgentV3CallBlocked,
    traeAgentV3FailureDigest, classifyTraeError, isTrae4011, isTraeAccessRejected,
    shouldRotateTraeAccount, recordsTraeRateLimit, traeRetryAfterMs,
    traeAgentV3Scrub, traeAgentV3BodySummary, traeAgentV3RememberFailure, traeAgentV3Error,
    traeAgentV3ValueFits,
  }
}

/**
 * 以真实 `TraeAdapter` 实例为底座构造测试宿主：`Object.assign` 覆盖 host 上显式给出的
 * 字段与桩方法（`send` / `consumeSse` / `fetchImpl` / `ensureRemoteModels` 等），
 * 未覆盖的方法（`stream` / `agentV3Eligible` / `agentV3Turn` / `agentV3Events` /
 * `agentV3Task` / `agentV3Model`）全部走 `TraeAdapter.prototype` 的真实 TS 实现。
 */
function makeTraeAdapterFromHost(host: Record<string, unknown>): TraeAdapter {
  const hostOptions = (host.options !== null && typeof host.options === 'object')
    ? host.options as Record<string, unknown>
    : {}
  const adapter = new TraeAdapter({
    product: (host.product ?? TRAE) as never,
    credentialRef: 'TRAE_ACCESS_TOKEN',
    resolveCredential: async () => undefined,
    refresh: async () => {},
    ...hostOptions,
  } as never)
  return Object.assign(adapter as unknown as Record<string, unknown>, host) as unknown as TraeAdapter
}

function adapterClass(): new (host: Record<string, unknown>) => TraeAdapter & Record<string, any> {
  const HarnessCtor = function (this: unknown, host: Record<string, unknown>) {
    return makeTraeAdapterFromHost(host)
  }
  return HarnessCtor as unknown as new (host: Record<string, unknown>) => TraeAdapter & Record<string, any>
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
  resetTraeAgentV3StateForTests()
  delete process.env.DSH_TRAE_AGENT_V3
  delete process.env.DSH_TRAE_TEXT_ONLY
  delete process.env.DSH_TRAE_VISION_MODELS
  delete process.env.DSH_XDPOOL_TRAE_VISION_ON
  delete process.env.DSH_XDPOOL_TRAE_VISION_OFF
})

/** 真实 `agentV3Events` 跑一段 SSE；tools 就是宿主声明的工具清单。 */
function agentEvents(sseText: string, tools: unknown[]) {
  const Adapter = adapterClass()
  const host = new Adapter({
    product: { agentHost: 'https://trae-api-cn.mchost.guru', appId: 'app' },
    remoteMeta: new Map(),
    fallbackIndex: new Map(),
    options: { model: 'glm-5.2', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools },
  })
  return (host as unknown as { agentV3Events: (r: Response, o: unknown, k: string) => AsyncGenerator<Record<string, unknown>> })
    .agentV3Events(response(200, sseText, 'text/event-stream'), { tools }, 'sticky-key')
}

/** 一段带正文 + 若干 tool_call 的 agent task 回包。 */
function toolTurn(events: Array<[string, unknown]>): string {
  return sse([
    ['thought', { thought: '我来调用工具' }],
    ...events,
    ['turn_completion', { finish_reason: 'tool_calls' }],
  ])
}

function toolBlocks(chunks: Array<Record<string, unknown>>): Array<{ name: string, arguments: string }> {
  return chunks
    .filter(chunk => chunk.type === 'block-end' && (chunk.block as { type?: string })?.type === 'tool-call')
    .map(chunk => chunk.block as { name: string, arguments: string })
}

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
    // X-Device-Id 只接受纯十进制且 0 < id ≤ 4503599627370494：派生值必须落在这个区间，
    // 不能回退成 32 位 hex，也不能越界。
    expect(BigInt(legacy.deviceId) > 0n).toBe(true)
    expect(BigInt(legacy.deviceId) <= 4503599627370494n).toBe(true)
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

describe('B1：超长 system 前移至主提示（阈值切换）', () => {
  const userText = '3 加 5 等于几？'
  const userPrompt = `User: ${userText}`

  function taskFor(system: string, tools: unknown[] = []): Record<string, any> {
    const task = traeAgentV3TaskFor(
      { remoteMeta: new Map(), fallbackIndex: new Map() },
      fakeCredential() as never,
      {
        model: 'deepseek-v4.1-flash-1214',
        messages: [
          { role: 'system', content: [{ type: 'text', text: system }] },
          { role: 'user', content: [{ type: 'text', text: userText }] },
        ],
        tools,
      } as never,
    )
    expect(task).not.toBeNull()
    return task as Record<string, any>
  }

  function variablesOf(task: Record<string, any>): Record<string, any> {
    return JSON.parse(String(task.render_context.variables)) as Record<string, any>
  }

  function queryContentOf(query: unknown): string {
    const parsed = JSON.parse(String(query)) as Array<{ type: string, data: { content: string } }>
    expect(parsed[0]?.type).toBe('text')
    return parsed[0]!.data.content
  }

  it('未超阈值（含 57.8k 常规 ptc 与 64,000 边界）维持 raw_rules[0] + custom_agent_prompt', () => {
    for (const system of ['你是助手', 'P'.repeat(57_800), 'B'.repeat(TRAE_AGENT_V3_RAW_RULES_MAX_CHARS)]) {
      const task = taskFor(system)
      expect(task.raw_rules).toEqual([{ file_path: 'SYSTEM_INSTRUCTIONS.md', content: system, rule_type: 'always_apply' }])
      expect(variablesOf(task).custom_agent_prompt).toBe(system)
      expect(variablesOf(task).raw_input).toBe(userPrompt)
      expect(variablesOf(task).input).toBe(userPrompt)
      expect(task.user_input.messages[0].text_content).toBe(userPrompt)
      expect(queryContentOf(task.query)).toBe(userPrompt)
      expect(queryContentOf(task.user_input.query)).toBe(userPrompt)
    }
  })

  it.each([70_000, 97_000])('超阈值 %i：system 完整前置，raw_rules/custom_agent_prompt 清空，且不重复膨胀到 4 个字段', (size) => {
    const head = 'B1_SYSTEM_HEAD '
    const tail = ' B1_SYSTEM_TAIL_MARKER'
    const system = `${head}${'x'.repeat(size - head.length - tail.length)}${tail}`
    expect(system.length).toBe(size)
    const task = taskFor(system)
    const promoted = `${system}\n\n${userPrompt}`
    const vars = variablesOf(task)
    const serialized = JSON.stringify(task)

    expect(task.raw_rules).toEqual([])
    expect(vars.custom_agent_prompt).toBeNull()
    // 0.2.114 的 variablesOf 接收组合后的 prompt，raw_input/input 是上游实际取用的主提示。
    expect(vars.raw_input).toBe(promoted)
    expect(vars.input).toBe(promoted)
    expect(vars.raw_input.startsWith(system)).toBe(true)
    expect(vars.raw_input.endsWith(userPrompt)).toBe(true)
    // query/text_content 维持原始用户提示，不重复塞入超长 system。
    expect(task.user_input.messages[0].text_content).toBe(userPrompt)
    expect(queryContentOf(task.query)).toBe(userPrompt)
    expect(queryContentOf(task.user_input.query)).toBe(userPrompt)
    // 仅 raw_input/input 两处承载完整 promoted 文本，不得再落入 raw_rules/custom_agent_prompt/query/text_content。
    expect(serialized.split('B1_SYSTEM_TAIL_MARKER').length - 1).toBe(2)
    expect(serialized.length).toBeLessThan(system.length * 4)
  })

  it('阈值边界 64,001 即切换，且与 B2 拦截 / standard 唯一 subagent 别名映射共存', () => {
    const justOver = 'B'.repeat(TRAE_AGENT_V3_RAW_RULES_MAX_CHARS + 1)
    expect(taskFor(justOver).raw_rules).toEqual([])
    expect(variablesOf(taskFor(justOver)).custom_agent_prompt).toBeNull()

    const subagentSchema = {
      type: 'object',
      required: ['prompt'],
      properties: { prompt: { type: 'string' } },
    }
    const system = `B1_TOOL_MARKER ${'z'.repeat(70_000)}`
    const task = taskFor(system, [
      { name: 'run_code', description: 'run', parameters: { type: 'object', properties: {} } },
      { name: 'subagent', description: 'sub', parameters: subagentSchema },
    ])
    expect(task.raw_rules).toEqual([])
    expect(task.mcp_tool_name).toEqual({ client: ['run_code', 'subagent'] })
    expect((task.available_tool_list as string[]).slice(0, 2)).toEqual(['client_run_code', 'client_subagent'])
    // 未声明唯一 subagent 时 B2 仍拦截原生 Agent；声明后 standard 的 Agent/Task→subagent 映射仍可用。
    expect(traeAgentV3CallBlocked('Agent', ['run_code'])).toBe(true)
    expect(traeAgentV3CallBlocked('Agent', ['run_code', 'subagent'])).toBe(false)
    expect(traeAgentV3UnwrapCall(
      'Agent',
      { query: '1+1', subagent_type: '通用' },
      ['run_code', 'subagent'],
      new Map([['subagent', subagentSchema]]),
    )).toEqual({ name: 'subagent', args: { prompt: '1+1' } })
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
    expect(v3.traeAgentV3Tools([{ name: 'a' }], 'none')).toMatchObject({ list: [], names: {}, declared: [] })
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
    // 每个新宿主对应独立的模块粘性表（等价于旧 harness 每次 `new Function` 新建 Map）；
    // 同一宿主上的后续多轮请求继续共享该粘性，验证「1h 直走 V3」等真实粘性断言。
    resetTraeAgentV3StateForTests()
    const Adapter = adapterClass()
    const fetched: Array<{ url: string, headers: Record<string, string>, body: string }> = []
    const sent: number[] = []
    /** 每次 chat 请求实际发出去的 body（字符串，未解析）—— 档位校验按它断言。 */
    const bodies: string[] = []
    const rateLimited: string[] = []
    const refreshed: number[] = []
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
        refresh: async () => {
          refreshed.push(Date.now())
        },
        accountPool: pool,
      },
      async send(_credential: unknown, body: string) {
        sent.push(Date.now())
        bodies.push(body)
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
    return { host, fetched, sent, bodies, rateLimited, refreshed }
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

  // 工具调用在**还原出宿主工具名之前**不会交给宿主（否则 run_mcp / Task 这些上游
  // 名字会直接泄漏）。所以「只收到工具分片就出错」时宿主什么都没看到，换号是安全的
  // —— 与「正文/思考已交出后不换号」不是同一件事。
  it('V3 只收到工具分片就收到 4011：宿主未收到任何块，可以换号且不重放工具调用', async () => {
    const scenario: Scenario = { chatResponses: [chat4011(), chatOK()], v3Responses: [v3ToolThenError(4011)] }
    const { host, fetched, sent, rateLimited } = makeAdapter(scenario)
    const options = (host as unknown as { options: Record<string, unknown> }).options

    const { chunks, error } = await drain((host as unknown as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(options))
    expect(error).toBeUndefined()
    expect(sent).toHaveLength(2)
    expect(fetched).toHaveLength(1)
    expect(rateLimited).toEqual(['acc-1'])
    expect(chunks.filter(chunk => chunk.type === 'tool-call-delta')).toHaveLength(0)
    expect(chunks.find(chunk => chunk.type === 'text-delta')?.text).toBe('chat')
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

  // 2026-12-26：`HTTP 403 {"code":4011,"message":"access_rejected [U002]"}` 是端点级
  // 请求形状拒绝。它带着 4011，旧分类会落进 soft-rate → 写 1 小时冷却 + 刷新 token +
  // 连续换号，把一个端点问题放大成「全池不可用」。
  //
  // 但它**不能**直接判终态：chat 与 task 是两条各自校验请求头 / `available_tool_list`
  // 的路径，chat 403 不代表 task 也 403。顺序是先试一次 `create_agent_task`，
  // task 也拒绝、或回退不可用时才收口。
  const u002 = () => new Response('{"code":4011,"message":"access_rejected [U002]"}', {
    status: 403,
    headers: { 'content-type': 'application/json' },
  })
  const u002Retry = () => new Response('{"code":4011,"message":"access_rejected [U002]"}', {
    status: 403,
    headers: { 'content-type': 'application/json', 'retry-after': '30' },
  })
  const streamOf = (host: unknown) =>
    (host as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(
      (host as { options: Record<string, unknown> }).options,
    )

  it('chat 403 access_rejected：先发一次 create_agent_task，task 200 即整体成功', async () => {
    // 第二个 chat 响应是哨兵：任何再撞一次 chat 的实现都会把它消费掉并因此失败。
    const scenario: Scenario = { chatResponses: [u002(), u002()], v3Responses: [v3OK()] }
    const { host, fetched, sent, rateLimited, refreshed } = makeAdapter(scenario)

    const { chunks, error } = await drain(streamOf(host))
    expect(error).toBeUndefined()
    expect(chunks.find(chunk => chunk.type === 'text-delta')?.text).toBe('ok')
    expect(sent).toHaveLength(1)
    expect(fetched).toHaveLength(1)
    expect(fetched[0]?.url).toContain('/api/agent/v3/create_agent_task')
    expect(fetched[0]?.headers['X-Helios']).toBeTruthy()
    expect(fetched[0]?.headers['X-Medusa']).toBeTruthy()
    expect(rateLimited).toEqual([])
    expect(refreshed).toEqual([])
  })

  it('chat 403 access_rejected 且 task 也 403 U002：才抛出 access-rejected，且不刷新 token', async () => {
    const scenario: Scenario = { chatResponses: [u002(), u002()], v3Responses: [u002(), v3OK()] }
    const { host, fetched, sent, rateLimited, refreshed } = makeAdapter(scenario)

    const { error } = await drain(streamOf(host))
    expect(error?.code).toBe('INVALID_REQUEST')
    expect((error?.failure as { status?: number }).status).toBe(422)
    expect(error?.message).toContain('access_rejected')
    expect(error?.message).toContain('agent task 端点')
    expect(sent).toHaveLength(1)
    expect(fetched).toHaveLength(1)
    expect(rateLimited).toEqual([])
    expect(refreshed).toEqual([])

    // 两个端点都拒绝后保留粘性：下一个请求直走 task，不再先白撞一次 chat。
    const second = await drain(streamOf(host))
    expect(second.error).toBeUndefined()
    expect(second.chunks.find(chunk => chunk.type === 'text-delta')?.text).toBe('ok')
    expect(sent).toHaveLength(1)
    expect(fetched).toHaveLength(2)
  })

  it('chat 403 access_rejected 且回退被关闭：换号重试一次后收口，并遵守上游 Retry-After', async () => {
    const previous = process.env.DSH_TRAE_AGENT_V3
    process.env.DSH_TRAE_AGENT_V3 = '0'
    try {
      const scenario: Scenario = { chatResponses: [u002Retry(), u002Retry()], v3Responses: [] }
      const { host, fetched, sent, rateLimited, refreshed } = makeAdapter(scenario)

      const { error } = await drain(streamOf(host))
      expect(error?.code).toBe('INVALID_REQUEST')
      expect((error?.failure as { status?: number }).status).toBe(422)
      expect(error?.message).toContain('access_rejected')
      expect(error?.message).toContain('30 秒')
      expect((error as unknown as { retryAfterMs?: number }).retryAfterMs).toBe(30_000)
      // 2026-12-27：备号也拒 → 只换一次（chat 被打了两次），错误里带上「已换号重试一次」
      // 与各账号原因；冷却与 token 刷新仍然不发生。
      expect(sent).toHaveLength(2)
      expect(error?.message).toContain('已换号重试一次')
      expect(error?.message).toContain('（已尝试')
      expect(fetched).toHaveLength(0)
      expect(rateLimited).toEqual([])
      expect(refreshed).toEqual([])
    } finally {
      if (previous === undefined) delete process.env.DSH_TRAE_AGENT_V3
      else process.env.DSH_TRAE_AGENT_V3 = previous
    }
  })

  it('task 端点 403 access_rejected：按请求级拒绝处理（保留粘性、不冷却、不换号）', async () => {
    const u002 = () => new Response('{"code":4011,"message":"access_rejected [U002]"}', {
      status: 403,
      headers: { 'content-type': 'application/json' },
    })
    const scenario: Scenario = { chatResponses: [chat4011(), chatOK()], v3Responses: [u002()] }
    const { host, fetched, sent, rateLimited, refreshed } = makeAdapter(scenario)
    const options = (host as unknown as { options: Record<string, unknown> }).options

    const { error } = await drain((host as unknown as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(options))
    expect(error?.code).toBe('INVALID_REQUEST')
    expect(error?.message).toContain('agent task 端点')
    expect(error?.message).toContain('access_rejected')
    expect(sent).toHaveLength(1)
    expect(fetched).toHaveLength(1)
    expect(rateLimited).toEqual([])
    expect(refreshed).toEqual([])

    // 脱敏失败摘要：只有 endpoint / 状态 / 正文 / available_tool_list 长度与两个准入头，
    // 不含 token、封包体、pin。
    const digest = (host as unknown as { agentV3FailureDigest: () => Record<string, unknown> | null }).agentV3FailureDigest()
    expect(digest).toMatchObject({
      endpoint: '/api/agent/v3/create_agent_task',
      status: 403,
      availableToolCount: 16,
      hasHelios: true,
      hasMedusa: true,
    })
    expect(String(digest?.body)).toContain('access_rejected')
    expect(JSON.stringify(digest)).not.toContain('fake-token-not-a-real-credential')
  })

  // 2026-12-27：403 + `access_rejected` 也可能来自**账号侧**（该账号在上游被单独判死），
  // 与端点侧请求形状不符在响应上无法区分。所以允许换号重试一次：备号 200 即整体成功，
  // 备号也拒才按端点拒绝抛出。只换一次、仍不写冷却、不刷新 token。
  // 这里关掉 Agent V3（`DSH_TRAE_AGENT_V3=0`）把断言收在换号分支本身：task 那一层
  // 「先试一次再收口」由上面的用例覆盖。
  const withoutAgentV3 = async (body: () => Promise<void>) => {
    const previous = process.env.DSH_TRAE_AGENT_V3
    process.env.DSH_TRAE_AGENT_V3 = '0'
    try {
      await body()
    } finally {
      if (previous === undefined) delete process.env.DSH_TRAE_AGENT_V3
      else process.env.DSH_TRAE_AGENT_V3 = previous
    }
  }

  it('chat 403 access_rejected：换号一次后备用账号 200 → 整体成功，且不写冷却', async () => {
    await withoutAgentV3(async () => {
      const scenario: Scenario = { chatResponses: [u002(), chatOK()], v3Responses: [] }
      const { host, sent, rateLimited, refreshed } = makeAdapter(scenario)

      const { chunks, error } = await drain(streamOf(host))
      expect(error).toBeUndefined()
      expect(sent).toHaveLength(2)
      expect(chunks.find(chunk => chunk.type === 'text-delta')?.text).toBe('chat')
      // access-rejected 仍是「不写冷却」的类别：换号只是把本次请求交给下一个账号。
      expect(rateLimited).toEqual([])
      expect(refreshed).toEqual([])
    })
  })

  it('chat 403 access_rejected：所有账号都拒 → 抛原错误并带上已试账号的原因', async () => {
    await withoutAgentV3(async () => {
      const scenario: Scenario = { chatResponses: [u002(), u002()], v3Responses: [] }
      const { host, sent, rateLimited, refreshed } = makeAdapter(scenario)

      const { error } = await drain(streamOf(host))
      expect(error?.code).toBe('INVALID_REQUEST')
      expect((error?.failure as { status?: number }).status).toBe(422)
      expect(error?.message).toContain('可能是账号侧')
      expect(error?.message).toContain('已换号重试一次')
      expect(error?.message).toContain('（已尝试 1 个账号：acc-1')
      // 池里只有两个账号：换一次就停，不会继续找第三个。
      expect(sent).toHaveLength(2)
      expect(rateLimited).toEqual([])
      expect(refreshed).toEqual([])
    })
  })
})

describe('2026-12-26 准入头（X-Helios / X-Medusa）', () => {
  it('create_agent_task 的请求头同时带非空 X-Helios 与 X-Medusa，且不动既有版本串', () => {
    const v3 = v3Module()
    const sealed = v3.traeAgentV3Seal('{"model_name":"glm-5.2"}')
    const headers = v3.traeAgentV3Headers(
      fakeCredential(),
      { appId: 'app' },
      { deviceId: '123456789012345', machineId: 'a'.repeat(64) },
      sealed,
    )
    // 形状 `1:<trace>:<span>` / `m<trace 前缀>`，与 X-Custom-Trace-Id 同源。
    expect(headers['X-Helios']).toMatch(/^1:[0-9a-f]{32}:[0-9a-f]{16}$/)
    expect(headers['X-Medusa']).toMatch(/^m[0-9a-f]{16}$/)
    expect(headers['X-Helios']!.split(':')[1]).toBe(headers['X-Custom-Trace-Id'])
    expect(headers['X-Helios']!.length).toBeGreaterThan(0)
    expect(headers['X-Medusa']!.length).toBeGreaterThan(0)
    // 两个准入头之外的既有约定保持不变。
    expect(headers['App-Version']).toBe('3.4.38')
    expect(headers['X-Request-Pin']).toBe(sealed.pin)
    expect(headers['X-Requested-At']).toBe(sealed.at)
  })

  it('两个头每次请求都重新生成，服务端不可能拿到空串', () => {
    const v3 = v3Module()
    const device = { deviceId: '123456789012345', machineId: 'a'.repeat(64) }
    const first = v3.traeAgentV3Headers(fakeCredential(), { appId: 'app' }, device, v3.traeAgentV3Seal('{}'))
    const second = v3.traeAgentV3Headers(fakeCredential(), { appId: 'app' }, device, v3.traeAgentV3Seal('{}'))
    expect(first['X-Helios']).not.toBe(second['X-Helios'])
    expect(first['X-Medusa']).not.toBe(second['X-Medusa'])
    for (const headers of [first, second]) {
      expect(headers['X-Helios']!.trim()).not.toBe('')
      expect(headers['X-Medusa']!.trim()).not.toBe('')
    }
  })
})

describe('available_tool_list 补足到 16 槽', () => {
  const realTools = (count: number) => Array.from({ length: count }, (_, index) => ({
    name: `tool_${index}`,
    description: 'd',
    parameters: { type: 'object', properties: {} },
  }))

  it('0 / 3 / 20 个工具时长度 ≥ 16、占位名唯一且不污染 mcp_tool_list', () => {
    const v3 = v3Module()

    const zero = v3.traeAgentV3Tools([], 'auto')
    expect(zero.available).toHaveLength(16)
    expect(zero.available.every(name => name.startsWith('__trae_client_tool_slot_'))).toBe(true)
    expect(new Set(zero.available).size).toBe(16)
    expect(zero.list).toEqual([])
    expect(zero.names).toEqual({})
    expect(zero.declared).toEqual([])

    const few = v3.traeAgentV3Tools(realTools(3), 'auto')
    expect(few.available).toHaveLength(16)
    expect(few.available.slice(0, 3)).toEqual(['client_tool_0', 'client_tool_1', 'client_tool_2'])
    expect(new Set(few.available).size).toBe(few.available.length)
    expect(few.names).toEqual({ client: ['tool_0', 'tool_1', 'tool_2'] })
    expect(JSON.stringify(few.list)).not.toContain('__trae_client_tool_slot_')
    expect(JSON.stringify(few.names)).not.toContain('__trae_client_tool_slot_')

    const many = v3.traeAgentV3Tools(realTools(20), 'auto')
    expect(many.available).toHaveLength(20)
    expect(many.available.every(name => name.startsWith('client_'))).toBe(true)
    expect(new Set(many.available).size).toBe(20)
    expect(many.declared).toHaveLength(20)
  })

  it('请求体用补位后的 available_tool_list，mcp_tool_list / mcp_tool_name 只有真实工具', () => {
    const Adapter = adapterClass()
    const tools = [{ name: 'get_time', parameters: { type: 'object', properties: {} } }]
    const host = new Adapter({
      product: { agentHost: 'https://trae-api-cn.mchost.guru', appId: 'app' },
      remoteMeta: new Map(),
      fallbackIndex: new Map(),
    })
    const task = (host as unknown as { agentV3Task: (c: unknown, o: unknown) => Record<string, unknown> })
      .agentV3Task(fakeCredential(), { model: 'glm-5.2', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools })
    expect(task).not.toBeNull()
    const available = task!.available_tool_list as string[]
    expect(available).toHaveLength(16)
    expect(available[0]).toBe('client_get_time')
    expect(new Set(available).size).toBe(16)
    expect(task!.mcp_tool_name).toEqual({ client: ['get_time'] })
    expect(JSON.stringify(task!.mcp_tool_list)).not.toContain('__trae_client_tool_slot_')
    expect(JSON.stringify(task!.mcp_tool_name)).not.toContain('__trae_client_tool_slot_')
  })
})

describe('回包侧工具白名单', () => {
  const tools = [{ name: 'get_time', parameters: { type: 'object', properties: {} } }]

  it('占位名与 Trae 内部工具都不 emit 给宿主', async () => {
    for (const name of [
      '__trae_client_tool_slot_3',
      'ToolSearch',
      'DeferExecuteTool',
      'SendMessage',
      'new_context',
    ]) {
      const { chunks, error } = await drain(agentEvents(toolTurn([
        ['tool_call', { toolcall_id: 'c1', tool_name: name, arguments: '{"a":1}' }],
      ]), tools))
      expect(error, name).toBeUndefined()
      expect(toolBlocks(chunks), name).toHaveLength(0)
      expect(JSON.stringify(chunks), name).not.toContain(name)
    }
  })

  it('require_local_execution: false 的远端执行调用不透传', async () => {
    const { chunks } = await drain(agentEvents(toolTurn([
      ['tool_call', { toolcall_id: 'c9', tool_name: 'get_time', arguments: '{}', require_local_execution: false }],
    ]), tools))
    expect(toolBlocks(chunks)).toHaveLength(0)
    expect(JSON.stringify(chunks)).not.toContain('get_time')
  })

  it('parent_agent_run_id 的子代理调用不透传', async () => {
    const { chunks } = await drain(agentEvents(toolTurn([
      ['tool_call', { toolcall_id: 'c9', tool_name: 'get_time', arguments: '{}', parent_agent_run_id: 'run-1' }],
    ]), tools))
    expect(toolBlocks(chunks)).toHaveLength(0)
  })

  it('run_mcp 只放行 server_name=client 且工具已声明', async () => {
    const ok = await drain(agentEvents(toolTurn([
      ['tool_call', { toolcall_id: 'c1', tool_name: 'run_mcp', arguments: '{"tool_name":"client_get_time","server_name":"client"}' }],
      ['tool_call', { toolcall_id: 'c1', arguments: '{"args":{"timezone":"CST"},"server_name":"client"}' }],
    ]), tools))
    const blocks = toolBlocks(ok.chunks)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]!.name).toBe('get_time')
    expect(JSON.parse(blocks[0]!.arguments)).toEqual({ timezone: 'CST' })

    for (const args of [
      '{"tool_name":"client_get_time","server_name":"other"}',
      '{"tool_name":"client_undeclared","server_name":"client"}',
      '{"tool_name":"Task","server_name":"client"}',
      '{"tool_name":"ToolSearch","server_name":"client"}',
    ]) {
      const { chunks } = await drain(agentEvents(toolTurn([
        ['tool_call', { toolcall_id: 'c1', tool_name: 'run_mcp', arguments: args }],
      ]), tools))
      expect(toolBlocks(chunks), args).toHaveLength(0)
    }
  })

  it('ptc 只有 run_code 却误调原生 Agent/Task 时不再静默空完成，返回清晰可见的 INVALID_REQUEST 诊断', async () => {
    const ptcTools = [{
      name: 'run_code',
      parameters: {
        type: 'object',
        required: ['code', 'description'],
        properties: { code: { type: 'string' }, description: { type: 'string' } },
      },
    }]
    for (const alias of ['Agent', 'agent', 'Task', 'task']) {
      const { chunks, error } = await drain(agentEvents(toolTurn([
        ['tool_call', { toolcall_id: 'c1', tool_name: alias, arguments: '{"prompt":"x"}' }],
      ]), ptcTools))
      expect(toolBlocks(chunks), alias).toHaveLength(0)
      expect(JSON.stringify(chunks), alias).not.toContain(alias)
      expect(error?.code, alias).toBe('INVALID_REQUEST')
      expect(error?.message, alias).toContain('没有顶层 subagent')
      expect(error?.message, alias).toContain(alias)
      expect(error?.message, alias).toContain('run_code')
      expect(error?.message, alias).toContain('tools.subagent')
    }
  })

  it('未声明的裸工具名一律拦截，已声明的照常转发', async () => {
    const blocked = await drain(agentEvents(toolTurn([
      ['tool_call', { toolcall_id: 'c1', tool_name: 'shell', arguments: '{}' }],
    ]), tools))
    expect(toolBlocks(blocked.chunks)).toHaveLength(0)
    expect(JSON.stringify(blocked.chunks)).not.toContain('shell')

    const allowed = await drain(agentEvents(toolTurn([
      ['tool_call', { toolcall_id: 'c1', tool_name: 'get_time', arguments: '{"timezone":"CST"}' }],
    ]), tools))
    expect(toolBlocks(allowed.chunks).map(block => block.name)).toEqual(['get_time'])
  })
})

describe('Task → subagent 受控映射', () => {
  const subagent = {
    name: 'subagent',
    parameters: {
      type: 'object',
      required: ['prompt'],
      properties: { prompt: { type: 'string' }, description: { type: 'string' } },
    },
  }

  const taskTurn = (args: string) => toolTurn([
    ['tool_call', { toolcall_id: 't1', tool_name: 'Task', arguments: args }],
  ])

  it('宿主声明了唯一 subagent 且参数兼容时映射过去', async () => {
    const { chunks } = await drain(agentEvents(taskTurn('{"prompt":"查一下","description":"子任务"}'), [subagent, { name: 'get_time' }]))
    const blocks = toolBlocks(chunks)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]!.name).toBe('subagent')
    expect(JSON.parse(blocks[0]!.arguments)).toEqual({ prompt: '查一下', description: '子任务' })
    expect(JSON.stringify(chunks)).not.toContain('"Task"')
  })

  it('目标工具没有 schema 时不放行（fail-closed，不再「没 schema 就当兼容」）', async () => {
    for (const tool of [{ name: 'subagent' }, { name: 'subagent', parameters: null }]) {
      const { chunks } = await drain(agentEvents(taskTurn('{"prompt":"x"}'), [tool]))
      expect(toolBlocks(chunks), JSON.stringify(tool)).toHaveLength(0)
      expect(JSON.stringify(chunks), JSON.stringify(tool)).not.toContain('subagent')
    }
  })

  it('参数不符合 schema（类型 / 缺 required / 无 properties）时不放行', async () => {
    const cases: Array<{ label: string, args: string, tools?: unknown[] }> = [
      { label: 'prompt 类型不符', args: '{"prompt":123}' },
      { label: 'prompt 是 null', args: '{"prompt":null}' },
      { label: '缺 required', args: '{"description":"没有 prompt"}' },
      { label: 'properties 缺失却带参数', args: '{"prompt":"x"}', tools: [{ name: 'subagent', parameters: { type: 'object' } }] },
    ]
    for (const entry of cases) {
      const { chunks } = await drain(agentEvents(taskTurn(entry.args), entry.tools ?? [subagent]))
      expect(toolBlocks(chunks), entry.label).toHaveLength(0)
    }
  })

  it('合法参数（含 enum / 可选字段省略）仍然放行', async () => {
    const withEnum = {
      name: 'subagent',
      parameters: {
        type: 'object',
        required: ['prompt', 'mode'],
        properties: { prompt: { type: 'string' }, mode: { type: 'string', enum: ['fast', 'deep'] } },
      },
    }
    const ok = await drain(agentEvents(taskTurn('{"prompt":"查一下","mode":"deep"}'), [withEnum]))
    expect(toolBlocks(ok.chunks).map(block => block.name)).toEqual(['subagent'])

    const badEnum = await drain(agentEvents(taskTurn('{"prompt":"x","mode":"other"}'), [withEnum]))
    expect(toolBlocks(badEnum.chunks)).toHaveLength(0)

    const bare = await drain(agentEvents(taskTurn('{"prompt":"只给必填"}'), [subagent]))
    expect(toolBlocks(bare.chunks).map(block => block.name)).toEqual(['subagent'])
  })

  it('required 缺失或形状不对时一律拒绝', async () => {
    const cases: Array<{ label: string, args: string, parameters: unknown }> = [
      {
        label: 'required 写成字符串',
        args: '{"prompt":"x"}',
        parameters: { type: 'object', required: 'prompt', properties: { prompt: { type: 'string' } } },
      },
      {
        label: 'required 含非字符串',
        args: '{"prompt":"x"}',
        parameters: { type: 'object', required: ['prompt', 1], properties: { prompt: { type: 'string' } } },
      },
      {
        label: 'required 写成对象',
        args: '{"prompt":"x"}',
        parameters: { type: 'object', required: { prompt: true }, properties: { prompt: { type: 'string' } } },
      },
      {
        label: '嵌套对象的 required 缺失',
        args: '{"box":{}}',
        parameters: {
          type: 'object',
          required: ['box'],
          properties: { box: { type: 'object', required: ['a'], properties: { a: { type: 'string' } } } },
        },
      },
    ]
    for (const entry of cases) {
      const { chunks } = await drain(agentEvents(taskTurn(entry.args), [{ name: 'subagent', parameters: entry.parameters }]))
      expect(toolBlocks(chunks), entry.label).toHaveLength(0)
      expect(JSON.stringify(chunks), entry.label).not.toContain('subagent')
    }
  })

  it('未识别的 schema 类型与约束不放行（哪怕参数值本身合规）', async () => {
    const cases: Array<{ label: string, args: string, parameters: unknown }> = [
      { label: 'type 名拼错', args: '{"prompt":"x"}', parameters: { type: 'object', properties: { prompt: { type: 'strng' } } } },
      { label: '顶层 type 未知', args: '{"prompt":"x"}', parameters: { type: 'tuple', properties: { prompt: { type: 'string' } } } },
      { label: 'type 不是字符串', args: '{"prompt":"x"}', parameters: { type: 3 } },
      { label: 'pattern 未实现', args: '{"prompt":"x"}', parameters: { type: 'object', properties: { prompt: { type: 'string', pattern: '^x' } } } },
      { label: 'format 未实现', args: '{"prompt":"x"}', parameters: { type: 'object', properties: { prompt: { type: 'string', format: 'date' } } } },
      { label: '$ref 未实现', args: '{"prompt":"x"}', parameters: { type: 'object', properties: { prompt: { $ref: '#/$defs/prompt' } } } },
      { label: 'minimum 未实现', args: '{"n":5}', parameters: { type: 'object', properties: { n: { type: 'integer', minimum: 1 } } } },
      { label: 'additionalProperties 取值非法', args: '{"prompt":"x"}', parameters: { type: 'object', properties: { prompt: { type: 'string' } }, additionalProperties: 'nope' } },
      { label: 'properties 不是对象', args: '{"prompt":"x"}', parameters: { type: 'object', properties: [] } },
      { label: 'enum 不是数组', args: '{"mode":"fast"}', parameters: { type: 'object', properties: { mode: { enum: 'fast' } } } },
      { label: 'enum 是空数组', args: '{"mode":"fast"}', parameters: { type: 'object', properties: { mode: { type: 'string', enum: [] } } } },
      { label: 'items 与 type 冲突', args: '{"prompt":"x"}', parameters: { type: 'object', items: { type: 'string' } } },
      { label: '空 schema（无 type 无约束）', args: '{}', parameters: {} },
    ]
    for (const entry of cases) {
      const { chunks } = await drain(agentEvents(taskTurn(entry.args), [{ name: 'subagent', parameters: entry.parameters }]))
      expect(toolBlocks(chunks), entry.label).toHaveLength(0)
    }
  })

  it('递归结构（items / 嵌套对象 / additionalProperties）按声明校验', async () => {
    const nested = {
      name: 'subagent',
      parameters: {
        type: 'object',
        required: ['prompt'],
        properties: {
          prompt: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          box: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
          loose: { type: 'object', additionalProperties: { type: 'string' }, required: [] },
        },
      },
    }
    const ok = await drain(agentEvents(taskTurn('{"prompt":"x","tags":["a"],"box":{"a":"y"},"loose":{"k":"v"}}'), [nested]))
    expect(toolBlocks(ok.chunks).map(block => block.name)).toEqual(['subagent'])

    const bad: Array<{ label: string, args: string }> = [
      { label: 'items 元素类型不符', args: '{"prompt":"x","tags":[1]}' },
      { label: '嵌套对象缺 required', args: '{"prompt":"x","box":{}}' },
      { label: '数组缺 items 且非空', args: '{"prompt":"x","tags":["a"]}' },
      { label: 'additionalProperties schema 不符', args: '{"prompt":"x","loose":{"k":1}}' },
    ]
    for (const entry of bad) {
      const tools = entry.label === '数组缺 items 且非空'
        ? [{ name: 'subagent', parameters: { type: 'object', properties: { prompt: { type: 'string' }, tags: { type: 'array' } } } }]
        : [nested]
      const { chunks } = await drain(agentEvents(taskTurn(entry.args), tools))
      expect(toolBlocks(chunks), entry.label).toHaveLength(0)
    }
  })

  it('schema 本身缺少 required 时拒绝（顶层与嵌套都覆盖）', async () => {
    // 参数齐备也拒绝：判据是「schema 没声明 required」，不是「参数缺字段」。
    const topNoRequired = [{
      name: 'subagent',
      parameters: { type: 'object', properties: { prompt: { type: 'string' } } },
    }]
    const filled = await drain(agentEvents(taskTurn('{"prompt":"参数是齐的"}'), topNoRequired))
    expect(toolBlocks(filled.chunks)).toHaveLength(0)

    const empty = await drain(agentEvents(taskTurn('{}'), topNoRequired))
    expect(toolBlocks(empty.chunks)).toHaveLength(0)

    // 嵌套对象同样要求显式 required。
    const nestedNoRequired = [{
      name: 'subagent',
      parameters: {
        type: 'object',
        required: ['box'],
        properties: { box: { type: 'object', properties: { inner: { type: 'string' } } } },
      },
    }]
    const nested = await drain(agentEvents(taskTurn('{"box":{"inner":"x"}}'), nestedNoRequired))
    expect(toolBlocks(nested.chunks)).toHaveLength(0)

    // required: [] 属于「已声明且没有必填字段」，应当放行。
    const declaredEmpty = [{
      name: 'subagent',
      parameters: { type: 'object', required: [], properties: { note: { type: 'string' } } },
    }]
    const allowed = await drain(agentEvents(taskTurn('{"note":"x"}'), declaredEmpty))
    expect(toolBlocks(allowed.chunks).map(block => block.name)).toEqual(['subagent'])
  })

  it('required 属性缺失时拒绝（独立用例：顶层 / 嵌套 / 只缺必填）', async () => {
    const top = {
      name: 'subagent',
      parameters: {
        type: 'object',
        required: ['prompt'],
        properties: { prompt: { type: 'string' }, description: { type: 'string' } },
      },
    }
    const onlyOptional = await drain(agentEvents(taskTurn('{"description":"只有可选字段"}'), [top]))
    expect(toolBlocks(onlyOptional.chunks)).toHaveLength(0)

    const nested = {
      name: 'subagent',
      parameters: {
        type: 'object',
        required: ['box'],
        properties: { box: { type: 'object', required: ['inner'], properties: { inner: { type: 'string' } } } },
      },
    }
    const nestedMissing = await drain(agentEvents(taskTurn('{"box":{}}'), [nested]))
    expect(toolBlocks(nestedMissing.chunks)).toHaveLength(0)

    const complete = await drain(agentEvents(taskTurn('{"prompt":"x","description":"可选也给了"}'), [top]))
    expect(toolBlocks(complete.chunks).map(block => block.name)).toEqual(['subagent'])
  })

  it('oneOf 必须恰好一个分支通过', async () => {
    const wrap = (branch: unknown[]) => [{
      name: 'subagent',
      parameters: { type: 'object', required: ['v'], properties: { v: { oneOf: branch } } },
    }]

    const exactlyOne = await drain(agentEvents(taskTurn('{"v":{"k":1}}'), wrap([
      { type: 'object', additionalProperties: true, required: [] },
      { type: 'string' },
    ])))
    expect(toolBlocks(exactlyOne.chunks).map(block => block.name)).toEqual(['subagent'])

    const twoHits = await drain(agentEvents(taskTurn('{"v":{"k":1}}'), wrap([
      { type: 'object', additionalProperties: true, required: [] },
      { type: 'object', additionalProperties: true, required: [] },
    ])))
    expect(toolBlocks(twoHits.chunks)).toHaveLength(0)

    const zeroHits = await drain(agentEvents(taskTurn('{"v":true}'), wrap([
      { type: 'string' },
      { type: 'number' },
    ])))
    expect(toolBlocks(zeroHits.chunks)).toHaveLength(0)
  })

  it('nullable 只放宽 null，不绕过类型与结构检查', async () => {
    const build = (note: unknown) => [{
      name: 'subagent',
      parameters: { type: 'object', required: ['note'], properties: { note } },
    }]

    const okNull = await drain(agentEvents(taskTurn('{"note":null}'), build({ type: 'string', nullable: true })))
    expect(toolBlocks(okNull.chunks).map(block => block.name)).toEqual(['subagent'])

    const noNullable = await drain(agentEvents(taskTurn('{"note":null}'), build({ type: 'string' })))
    expect(toolBlocks(noNullable.chunks)).toHaveLength(0)

    // nullable 不能把未识别的 type 名放行
    const unknownType = await drain(agentEvents(taskTurn('{"note":null}'), build({ type: 'nope', nullable: true })))
    expect(toolBlocks(unknownType.chunks)).toHaveLength(0)

    // nullable 不能把「结构声明与 type 冲突」放行
    const conflict = await drain(agentEvents(taskTurn('{"note":null}'), build({ type: 'array', properties: { a: { type: 'string' } }, nullable: true })))
    expect(toolBlocks(conflict.chunks)).toHaveLength(0)

    // nullable 也不能跳过 enum
    const enumNull = await drain(agentEvents(taskTurn('{"note":null}'), build({ type: 'string', enum: ['a'], nullable: true })))
    expect(toolBlocks(enumNull.chunks)).toHaveLength(0)
  })

  it('nullable + type:["object","null"] 不得绕过 required 声明检查', async () => {
    const v3 = v3Module()
    const objNull = (extra: Record<string, unknown> = {}) => ({
      type: ['object', 'null'],
      nullable: true,
      properties: { prompt: { type: 'string' } },
      ...extra,
    })

    // 顶层：缺 required 时，null 与普通对象都必须拒绝（结构检查只看 schema）。
    expect(v3.traeAgentV3ValueFits(objNull(), null)).toBe(false)
    expect(v3.traeAgentV3ValueFits(objNull(), { prompt: 'x' })).toBe(false)
    // 顶层正向对照：required: [] 属已声明。
    expect(v3.traeAgentV3ValueFits(objNull({ required: [] }), null)).toBe(true)
    expect(v3.traeAgentV3ValueFits(objNull({ required: [] }), { prompt: 'x' })).toBe(true)

    // 嵌套：同一份逻辑经 traeAgentV3ValueFits 递归生效。
    const nested = (box: Record<string, unknown>) => ({ type: 'object', required: ['box'], properties: { box } })
    expect(v3.traeAgentV3ValueFits(nested(objNull()), { box: null })).toBe(false)
    expect(v3.traeAgentV3ValueFits(nested(objNull({ required: [] })), { box: null })).toBe(true)

    // 非对象 schema 的 nullable 不受影响。
    expect(v3.traeAgentV3ValueFits({ type: 'string', nullable: true }, null)).toBe(true)

    // 事件级：嵌套对象传 null，缺 required 的调用不得 emit。
    const wrap = (box: Record<string, unknown>) => [{
      name: 'subagent',
      parameters: { type: 'object', required: ['box'], properties: { box } },
    }]
    const blocked = await drain(agentEvents(taskTurn('{"box":null}'), wrap(objNull())))
    expect(toolBlocks(blocked.chunks)).toHaveLength(0)

    const allowed = await drain(agentEvents(taskTurn('{"box":null}'), wrap(objNull({ required: [] }))))
    expect(toolBlocks(allowed.chunks).map(block => block.name)).toEqual(['subagent'])
  })

  it('宿主没有 subagent 时 Task / task 都被拦截，绝不 emit 未知工具名，并返回可见诊断', async () => {
    for (const name of ['Task', 'task']) {
      const { chunks, error } = await drain(agentEvents(toolTurn([
        ['tool_call', { toolcall_id: 't1', tool_name: name, arguments: '{"prompt":"x"}' }],
      ]), [{ name: 'get_time' }]))
      expect(toolBlocks(chunks), name).toHaveLength(0)
      expect(JSON.stringify(chunks), name).not.toContain(name)
      expect(error?.code, name).toBe('INVALID_REQUEST')
      expect(error?.message, name).toContain('没有顶层 subagent')
      expect(error?.message, name).toContain(name)
    }
  })

  it('subagent 不唯一 / 参数不兼容时不映射', async () => {
    const cases: Array<{ label: string, tools: unknown[], args: string }> = [
      { label: '两个 subagent', tools: [subagent, { name: 'Subagent' }], args: '{"prompt":"x"}' },
      { label: '缺 required', tools: [subagent], args: '{"description":"没有 prompt"}' },
      { label: '参数不是对象', tools: [subagent], args: '"just a string"' },
    ]
    for (const entry of cases) {
      const { chunks, error } = await drain(agentEvents(taskTurn(entry.args), entry.tools))
      expect(toolBlocks(chunks), entry.label).toHaveLength(0)
      if (entry.label === '两个 subagent') {
        expect(error?.code).toBe('INVALID_REQUEST')
        expect(error?.message).toContain('没有顶层 subagent')
      } else {
        expect(error, entry.label).toBeUndefined()
      }
    }
  })

  it('别名路径只剥离未声明多余键，已声明键与嵌套对象仍按 schema 严格校验', async () => {
    const ok = await drain(agentEvents(taskTurn('{"prompt":"x","unknown_key":1,"subagent_type":"通用"}'), [subagent]))
    expect(toolBlocks(ok.chunks)).toHaveLength(1)
    expect(toolBlocks(ok.chunks)[0]!.name).toBe('subagent')
    expect(JSON.parse(toolBlocks(ok.chunks)[0]!.arguments)).toEqual({ prompt: 'x' })
  })
})

describe('Agent / agent → subagent 条件映射与 0.2.89 参数宽容裁剪', () => {
  const subagent = {
    name: 'subagent',
    parameters: {
      type: 'object',
      required: ['prompt'],
      properties: { prompt: { type: 'string' }, description: { type: 'string' } },
      additionalProperties: false,
    },
  }
  const subagentBothRequired = {
    name: 'subagent',
    parameters: {
      type: 'object',
      required: ['prompt', 'description'],
      properties: { prompt: { type: 'string' }, description: { type: 'string' } },
    },
  }
  const declared = ['subagent', 'get_time']
  const schemas = new Map<string, unknown>([['subagent', subagent.parameters]])
  const bothSchemas = new Map<string, unknown>([['subagent', subagentBothRequired.parameters]])

  const namedTurn = (name: string, args: string, extra: Record<string, unknown> = {}) => toolTurn([
    ['tool_call', { toolcall_id: 'ta1', tool_name: name, arguments: args, ...extra }],
  ])
  const finishReason = (chunks: Array<Record<string, unknown>>) =>
    chunks.find(chunk => chunk.type === 'finish')?.reason
  const schemaMapOf = (tools: Array<Record<string, unknown>>) => new Map(
    tools.filter(tool => tool.parameters !== undefined).map(tool => [String(tool.name), tool.parameters]),
  )

  it('Agent / agent + TRAE 多余键解包为 subagent，参数只剩声明子集且 finish 为 tool-calls（不再静默成 stop）', async () => {
    const input = { description: '验证加法', prompt: '计算 1+1', subagent_type: '通用', response_language: '中文' }
    const expected = { description: '验证加法', prompt: '计算 1+1' }
    for (const name of ['Agent', 'agent']) {
      expect(traeAgentV3CallBlocked(name, declared)).toBe(false)
      expect(traeAgentV3UnwrapCall(name, input, declared, schemas)).toEqual({ name: 'subagent', args: expected })

      const { chunks, error } = await drain(agentEvents(namedTurn(name, JSON.stringify(input)), [subagent]))
      expect(error, name).toBeUndefined()
      const blocks = toolBlocks(chunks)
      expect(blocks, name).toHaveLength(1)
      expect(blocks[0]!.name).toBe('subagent')
      expect(JSON.parse(blocks[0]!.arguments)).toEqual(expected)
      expect(Object.keys(JSON.parse(blocks[0]!.arguments) as Record<string, unknown>).sort()).toEqual(['description', 'prompt'])
      expect(finishReason(chunks), name).toEqual({ kind: 'tool-calls' })
    }
  })

  it('Task + { description, query, subagent_type } 映射为 subagent 且 query 转为 prompt', async () => {
    const input = { description: '计算题', query: '1+1', subagent_type: '通用' }
    const expected = { description: '计算题', prompt: '1+1' }
    expect(traeAgentV3UnwrapCall('Task', input, declared, schemas)).toEqual({ name: 'subagent', args: expected })

    const { chunks, error } = await drain(agentEvents(namedTurn('Task', JSON.stringify(input)), [subagent]))
    expect(error).toBeUndefined()
    const blocks = toolBlocks(chunks)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]!.name).toBe('subagent')
    expect(JSON.parse(blocks[0]!.arguments)).toEqual(expected)
    expect(finishReason(chunks)).toEqual({ kind: 'tool-calls' })
  })

  it('无唯一 subagent（未声明 / 重名冲突 / 只声明 Agent）时 Agent 与 agent 仍被拦截', async () => {
    const hostVariants: Array<Record<string, unknown>[]> = [
      [{ name: 'get_time', parameters: { type: 'object', required: [], properties: {} } }],
      [subagent, { name: 'Subagent', parameters: subagent.parameters }],
      [{ name: 'Agent', parameters: { type: 'object', required: [], properties: {} } }],
    ]
    for (const tools of hostVariants) {
      const names = tools.map(tool => String(tool.name))
      const toolSchemas = schemaMapOf(tools)
      for (const alias of ['Agent', 'agent']) {
        expect(traeAgentV3CallBlocked(alias, names), JSON.stringify(names)).toBe(true)
        expect(traeAgentV3UnwrapCall(alias, { prompt: 'x' }, names, toolSchemas)).toEqual({ name: '', args: {} })

        const { chunks, error } = await drain(agentEvents(namedTurn(alias, '{"prompt":"x"}'), tools))
        expect(toolBlocks(chunks)).toHaveLength(0)
        expect(error?.code).toBe('INVALID_REQUEST')
        expect(error?.message).toContain('没有顶层 subagent')
        expect(error?.message).toContain(alias)
      }
    }
  })

  it('带非空 parent_agent_run_id 或 require_local_execution === false 的 Agent 仍被忽略（对照组正常放行）', async () => {
    const args = JSON.stringify({ description: '子任务', prompt: '查一下' })

    const byParent = await drain(agentEvents(namedTurn('Agent', args, { parent_agent_run_id: 'run-parent-1' }), [subagent]))
    expect(toolBlocks(byParent.chunks)).toHaveLength(0)
    expect(finishReason(byParent.chunks)).toEqual({ kind: 'stop' })

    const byLocalFlag = await drain(agentEvents(namedTurn('Agent', args, { require_local_execution: false }), [subagent]))
    expect(toolBlocks(byLocalFlag.chunks)).toHaveLength(0)

    // parent_agent_run_id 为空字符串不算非空子代理内层事件，正常映射。
    const emptyParent = await drain(agentEvents(namedTurn('Agent', args, { parent_agent_run_id: '' }), [subagent]))
    expect(toolBlocks(emptyParent.chunks).map(block => block.name)).toEqual(['subagent'])

    // 无过滤字段的同参数对照组正常 emit。
    const control = await drain(agentEvents(namedTurn('Agent', args), [subagent]))
    expect(toolBlocks(control.chunks).map(block => block.name)).toEqual(['subagent'])
  })

  it('缺必填 prompt / query、query 非字符串或已声明键类型/枚举错误时仍 fail-closed 拦截', async () => {
    const enumSchema = {
      name: 'subagent',
      parameters: {
        type: 'object',
        required: ['prompt', 'mode'],
        properties: { prompt: { type: 'string' }, mode: { type: 'string', enum: ['fast', 'deep'] } },
      },
    }
    const cases: Array<{ label: string, args: unknown, tools: unknown[], schemasMap: unknown }> = [
      { label: '缺 prompt 且无 query', args: { description: '只有描述' }, tools: [subagent], schemasMap: schemas },
      { label: 'prompt 为 null', args: { prompt: null }, tools: [subagent], schemasMap: schemas },
      { label: 'prompt 为数字', args: { prompt: 42 }, tools: [subagent], schemasMap: schemas },
      { label: 'query 非字符串', args: { query: 123 }, tools: [subagent], schemasMap: schemas },
      { label: 'query 为 null', args: { query: null }, tools: [subagent], schemasMap: schemas },
      { label: '显式错误 prompt 不被 query 覆盖', args: { prompt: null, query: '兜底文本' }, tools: [subagent], schemasMap: schemas },
      { label: 'query 映射后仍缺其它必填 description', args: { query: '1+1', subagent_type: '通用' }, tools: [subagentBothRequired], schemasMap: bothSchemas },
      { label: 'enum 非法值不放宽', args: { prompt: 'x', mode: 'turbo', subagent_type: '通用' }, tools: [enumSchema], schemasMap: schemaMapOf([enumSchema]) },
    ]
    for (const entry of cases) {
      for (const alias of ['Agent', 'Task']) {
        const unwrapped = traeAgentV3UnwrapCall(alias, entry.args, declared, entry.schemasMap)
        expect(unwrapped, `${entry.label}/${alias}`).toEqual({ name: '', args: {} })
      }
      const { chunks } = await drain(agentEvents(namedTurn('Agent', JSON.stringify(entry.args)), entry.tools))
      expect(toolBlocks(chunks), entry.label).toHaveLength(0)
    }
  })

  it('query 仅在缺 prompt 时映射（已有合法 prompt 不被覆盖），裁剪仅限 subagent 别名路径', () => {
    // 已有合法 prompt 时保留 prompt，未声明的 query 作为多余键剥离。
    expect(traeAgentV3UnwrapCall('Agent', { prompt: '保留原值', query: '不要覆盖' }, declared, schemas)).toEqual({
      name: 'subagent',
      args: { prompt: '保留原值' },
    })

    // 宿主 schema 同时声明 query 与 prompt 时不做改名，query 按已声明键原样透传。
    const withQuery = {
      subagent: { type: 'object', required: ['query'], properties: { query: { type: 'string' }, prompt: { type: 'string' } } },
    }
    expect(traeAgentV3UnwrapCall('Agent', { query: '原始 query', subagent_type: '通用' }, ['subagent'], withQuery)).toEqual({
      name: 'subagent',
      args: { query: '原始 query' },
    })

    // 直接以宿主工具名 subagent 调用属于 direct 路径：不做宽容裁剪、不改动原参数。
    const directArgs = { description: 'd', prompt: 'p', subagent_type: '通用' }
    expect(traeAgentV3UnwrapCall('subagent', directArgs, declared, schemas)).toEqual({
      name: 'subagent',
      args: directArgs,
    })

    // run_mcp 内部工具名不走 Task / Agent 别名解包。
    expect(traeAgentV3UnwrapCall('run_mcp', { tool_name: 'Agent', server_name: 'client', args: { prompt: 'p' } }, declared, schemas)).toEqual({
      name: '',
      args: {},
    })
  })

  it('SendMessage / TodoWrite / ToolSearch / DeferExecuteTool 在声明 subagent 后仍被拦截', async () => {
    const whitelist = ['subagent', 'get_time']
    for (const name of ['SendMessage', 'TodoWrite', 'ToolSearch', 'DeferExecuteTool', 'new_context']) {
      expect(traeAgentV3CallBlocked(name, whitelist), name).toBe(true)
      expect(traeAgentV3UnwrapCall(name, { description: 'd', prompt: 'p' }, whitelist, schemas), name).toEqual({ name: '', args: {} })
    }

    for (const name of ['SendMessage', 'TodoWrite']) {
      const { chunks } = await drain(agentEvents(namedTurn(name, '{"description":"d","prompt":"p"}'), [subagent]))
      expect(toolBlocks(chunks), name).toHaveLength(0)
    }
  })
})

describe('诊断与错误输出的凭据脱敏', () => {
  /** 一条上游回显：camelCase / snake_case / kebab-case 凭据字段 + Authorization + cookie。 */
  const leaky = JSON.stringify({
    code: 4011,
    message: 'access_rejected [U002] accessToken=at-1a2b3c apiKey=ak-7g8h9i',
    accessToken: 'at-1a2b3c',
    refreshToken: 'rt-4d5e6f',
    apiKey: 'ak-7g8h9i',
    idToken: 'id-0j1k2l',
    clientSecret: 'cs-3m4n5o',
    sessionToken: 'st-6p7q8r',
    Authorization: 'Bearer sk-9s0t1u2v',
    cookie: 'sid=u2v3w4x5',
    safe: 'keep-me',
  })
  const secrets = ['at-1a2b3c', 'rt-4d5e6f', 'ak-7g8h9i', 'id-0j1k2l', 'cs-3m4n5o', 'st-6p7q8r', 'sk-9s0t1u2v', 'u2v3w4x5']

  it('camelCase 凭据字段在失败摘要里被抹掉，非敏感字段保留', () => {
    const v3 = v3Module()
    const summary = v3.traeAgentV3BodySummary(leaky)
    for (const secret of secrets) expect(summary, secret).not.toContain(secret)
    expect(summary).toContain('<redacted>')
    // 摘要有 300 字上限，非敏感字段用未截断的 scrubber 结果断言。
    expect(v3.traeAgentV3Scrub(leaky)).toContain('keep-me')
  })

  it('snake_case 凭据与上游正文里的 Authorization 值、裸 JWT 也被抹掉', () => {
    const v3 = v3Module()
    const snake = v3.traeAgentV3Scrub('access_token=at-1a2b3c refresh_token=rt-4d5e6f x-request-pin=pin-2x3y4z')
    for (const secret of ['at-1a2b3c', 'rt-4d5e6f', 'pin-2x3y4z']) expect(snake, secret).not.toContain(secret)

    const header = v3.traeAgentV3Scrub('GET /x Authorization: Bearer sk-9s0t1u2v')
    expect(header).not.toContain('sk-9s0t1u2v')

    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXNpZ25hdHVyZQ'
    expect(v3.traeAgentV3Scrub(`echo: ${jwt}`)).not.toContain(jwt)
  })

  it('whyOf 与错误消息沿用同一套脱敏，业务码与拒绝原因仍然可读', () => {
    const v3 = v3Module()
    const why = v3.traeAgentV3WhyOf(403, leaky)
    expect(why.code).toBe(4011)
    expect(why.message).toContain('access_rejected [U002]')
    for (const secret of secrets) expect(why.message, secret).not.toContain(secret)

    const error = v3.traeAgentV3Error(why)
    expect(error.message).toContain('agent task refused (code 4011)')
    expect(error.message).toContain('access_rejected [U002]')
    for (const secret of secrets) expect(error.message, secret).not.toContain(secret)
  })

  it('失败摘要只留 300 字，且诊断字段不受脱敏影响', () => {
    const v3 = v3Module()
    v3.traeAgentV3RememberFailure(403, `{"accessToken":"at-1a2b3c","message":"${'x'.repeat(400)}"}`, { available_tool_list: [] }, { 'X-Helios': 'h', 'X-Medusa': '' })
    const digest = v3.traeAgentV3FailureDigest()
    expect(digest).not.toBeNull()
    const body = String(digest!.body)
    expect(body).not.toContain('at-1a2b3c')
    expect(body.length).toBeLessThanOrEqual(300)
    expect(digest!.availableToolCount).toBe(0)
    expect(digest!.hasHelios).toBe(true)
    expect(digest!.hasMedusa).toBe(false)
  })
})

describe('HTTP 403 access_rejected [U002] 分类', () => {
  const U002 = '{"code":4011,"message":"access_rejected [U002]"}'

  it('与普通限流 / 登录态失效分开', () => {
    const v3 = v3Module()
    expect(v3.isTraeAccessRejected(403, U002)).toBe(true)
    expect(v3.isTraeAccessRejected(403, '{"error":{"message":"access_rejected [U002]"}}')).toBe(true)
    expect(v3.isTraeAccessRejected(429, U002)).toBe(false)
    expect(v3.isTraeAccessRejected(403, '{"code":4011,"message":"exceeded the rate limit"}')).toBe(false)
    expect(v3.isTraeAccessRejected(403, 'not json')).toBe(false)

    expect(v3.classifyTraeError(403, U002)).toBe('access-rejected')
    expect(v3.classifyTraeError(429, '{"code":4011,"message":"exceeded the rate limit"}')).toBe('soft-rate')
    expect(v3.classifyTraeError(401, '{"code":1001,"message":"sign in again"}')).toBe('session-dead')
    // 403 上的额度措辞仍按额度处理，不被端点级拒绝吞掉。
    expect(v3.classifyTraeError(403, '{"code":4008,"message":"quota exceeded"}')).toBe('quota-exceeded')

    expect(v3.shouldRotateTraeAccount('access-rejected')).toBe(false)
    expect(v3.recordsTraeRateLimit('access-rejected')).toBe(false)
  })

  it('只解析上游真的给了的 Retry-After', () => {
    const v3 = v3Module()
    expect(v3.traeRetryAfterMs({ get: name => (name.toLowerCase() === 'retry-after' ? '30' : null) })).toBe(30_000)
    expect(v3.traeRetryAfterMs({ get: () => '0' })).toBe(0)
    expect(v3.traeRetryAfterMs({ get: () => null })).toBeUndefined()
    expect(v3.traeRetryAfterMs({ get: () => 'not a date' })).toBeUndefined()
  })
})

describe('Agent V3 排查开关', () => {
  it('默认开启，只有 DSH_TRAE_AGENT_V3=0 才跳过回退', () => {
    const Adapter = adapterClass()
    const host = new Adapter({
      product: { agentHost: 'https://trae-api-cn.mchost.guru', appId: 'app' },
      remoteMeta: new Map(),
      fallbackIndex: new Map(),
    })
    const options = { model: 'glm-5.2', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
    expect(host.agentV3Eligible(fakeCredential(), options)).toBe(true)

    process.env.DSH_TRAE_AGENT_V3 = '0'
    try {
      expect(host.agentV3Eligible(fakeCredential(), options)).toBe(false)
    } finally {
      delete process.env.DSH_TRAE_AGENT_V3
    }
    expect(host.agentV3Eligible(fakeCredential(), options)).toBe(true)
  })
})

describe('Agent V3 迁移源码 tag 与门禁注册表一致（替代已退役脚本检查）', () => {
  it('MIGRATED_MARKERS 注册的 trae-agent-v3* 条目全部在 TS 源码中有对应迁移 tag 且计数达标', () => {
    const entries = MIGRATED_MARKERS.filter(e => e.id.startsWith('trae-agent-v3'))
    expect(entries.map(e => e.id)).toEqual(
      expect.arrayContaining(['trae-agent-v3-seal', 'trae-agent-v3-sticky', 'trae-agent-v3-schema', 'trae-agent-v3-turn']),
    )
    expect(entries.length).toBeGreaterThanOrEqual(4)

    const srcDir = join(import.meta.dirname, '..', 'vendor', 'channel-pack', 'src')
    const allSrc = readdirSync(srcDir)
      .filter(name => name.endsWith('.ts'))
      .map(name => readFileSync(join(srcDir, name), 'utf8'))
      .join('\n')

    for (const e of entries) {
      expect(e.minCount, e.id).toBeGreaterThanOrEqual(1)
      expect(e.minSourceTags, e.id).toBeGreaterThanOrEqual(1)
      const tag = `// [xdpool-migrated: ${e.id}]`
      const tagCount = allSrc.split(tag).length - 1
      expect(tagCount, e.id + ' source tags').toBeGreaterThanOrEqual(e.minSourceTags)
    }
  })
})

/**
 * 2026-12-27：`reasoning_effort` 只在模型**声明过**的档位集合内才发。
 *
 * `deepseek-v4.1-flash-1214` 实测声明的是 `light / high / extra_high`（没有 `low`），
 * 宿主带一个没声明的档位上来时网关会按请求形状拒掉整个请求。声明取不到（远端元数据
 * 还没加载）时保持原行为，不擅自省略用户选的档位。
 */
describe('TRAE 档位防御性校验（只发声明过的 reasoning_effort）', () => {
  const declared = () => ({
    efforts: [
      { id: 'light', name: 'Light' },
      { id: 'high', name: 'High' },
      { id: 'extra_high', name: 'Extra High' },
    ],
    defaultEffort: 'high',
  })

  /** 最小宿主：chat 直接 200，只为拿到真正发出去的 body。 */
  function effortHost(reasoningFor?: () => unknown) {
    const Adapter = adapterClass()
    const bodies: string[] = []
    const host = new Adapter({
      product: { id: 'trae', agentHost: 'https://trae-api-cn.mchost.guru', appId: 'test-app' },
      remoteMeta: new Map(),
      fallbackIndex: new Map(),
      ensureRemoteModels: async () => undefined,
      inputModalitiesFor: () => ['text'],
      channelFor: () => 'solo_work_lite',
      maxModeFor: () => false,
      reasoningFor,
      options: {
        model: 'deepseek-v4.1-flash-1214',
        messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
        resolveCredential: async () => fakeCredential(),
        refresh: async () => undefined,
      },
      async send(_credential: unknown, body: string) {
        bodies.push(body)
        return response(200, sse([['output', { response: 'ok' }], ['done', { finish_reason: 'stop' }]]), 'text/event-stream')
      },
      async *consumeSse() {
        yield { type: 'text-delta', index: 0, text: 'ok' }
      },
    }) as unknown as Record<string, unknown>
    return { host, bodies }
  }

  async function sentBody(reasoningFor: (() => unknown) | undefined, effort: string) {
    const { host, bodies } = effortHost(reasoningFor)
    const options = (host as { options: Record<string, unknown> }).options
    options.reasoningEffort = effort
    const { error } = await drain(
      (host as { stream: (o: unknown) => AsyncGenerator<Record<string, unknown>> }).stream(options),
    )
    expect(error).toBeUndefined()
    expect(bodies).toHaveLength(1)
    return JSON.parse(bodies[0] ?? '{}') as Record<string, unknown>
  }

  it('未声明的档位（low）不发', async () => {
    const body = await sentBody(declared, 'low')
    expect(body).not.toHaveProperty('reasoning_effort')
  })

  it('声明过的档位原样发出', async () => {
    const body = await sentBody(declared, 'extra_high')
    expect(body.reasoning_effort).toBe('extra_high')
  })

  it('声明未知（远端元数据未加载）时不省略', async () => {
    const body = await sentBody(undefined, 'low')
    expect(body.reasoning_effort).toBe('low')
  })
})

/**
 * 2026-12-28：图片能力纠偏。
 *
 * 本机回环网关实测（`trae/deepseek-v4.1-flash-1214`）：单轮纯文字 200，**当前轮**带任意
 * PNG 必 422 / 上游 `403 code=4011 access_rejected [U002]`；同一张图放在更早轮次（后面隔着
 * 一条 assistant）则 200。也就是远端 `display_config.multimodal` 对该模型说了谎，而失败的
 * 一轮没有 assistant 收尾，老图会一直算「当前轮」，于是之后每条纯文字都继续 403。
 *
 * 这里切 bundle 里的真实实现，只把 harness 侧的四个辅助函数换成桩：
 *  1. 覆盖表命中即纯文本（即使远端 `multimodal: true`）；
 *  2. `DSH_TRAE_TEXT_ONLY` 追加，大小写与 provider 前缀都容错；
 *  3. `serializeTraeMessages` 只保留最后一条人类 user 消息的图，更早轮次换占位文本。
 */
describe('TRAE 图片能力纠偏（覆盖表 + 历史图剥离）', () => {
  // 直接调用 TS 模块 `trae.ts` 的 `traeModalityOverride`、`trae-agent-v3.ts` 的
  // `TRAE_AGENT_V3_OLD_IMAGE` 常量、`TraeAdapter.prototype.inputModalitiesFor`
  // 与 `trae-adapter.ts` 的真实 `serializeTraeMessages`。
  const inputModalitiesFor = function (this: unknown, model: string): string[] {
    const proto = TraeAdapter.prototype as unknown as {
      inputModalitiesFor(this: unknown, m: string): readonly string[]
    }
    return [...proto.inputModalitiesFor.call(this, model)]
  }
  const oldImageText = TRAE_AGENT_V3_OLD_IMAGE
  const serializeTraeMessages = (
    messages: unknown[],
    imageUrls?: Map<string, string>,
  ): Array<{ role: string, content: unknown }> =>
    realSerializeTraeMessages(messages as never, imageUrls, undefined) as Array<{ role: string, content: unknown }>

  const imageBlock = { type: 'image', attachment: { attachmentId: 'img-1' } }
  const imageUrls = () => new Map([['img-1', 'data:image/png;base64,AAAA']])
  const asJson = (wire: Array<{ role: string, content: unknown }>) => JSON.stringify(wire)

  afterEach(() => {
    delete process.env.DSH_TRAE_TEXT_ONLY
    delete process.env.DSH_TRAE_VISION_MODELS
    delete process.env.DSH_XDPOOL_TRAE_VISION_ON
    delete process.env.DSH_XDPOOL_TRAE_VISION_OFF
  })

  it('默认表同时钉住带后缀与不带后缀的 id：远端 multimodal: true 也只报纯文本', () => {
    const host = {
      remoteMeta: new Map([
        ['deepseek-v4.1-flash', { multimodal: true }],
        ['deepseek-v4.1-flash-1214', { multimodal: true }],
      ]),
    }
    expect(inputModalitiesFor.call(host, 'deepseek-v4.1-flash')).toEqual(['text'])
    expect(inputModalitiesFor.call(host, 'deepseek-v4.1-flash-1214')).toEqual(['text'])
    // 同一个宿主上的其它模型不受影响，仍然按远端声明走。
    expect(inputModalitiesFor.call({ remoteMeta: new Map([['glm-5.2', { multimodal: true }]]) }, 'glm-5.2'))
      .toEqual(['text', 'image'])
  })

  it('手动开启（DSH_TRAE_VISION_MODELS）压过默认表，视觉能力能开回来', () => {
    const host = { remoteMeta: new Map([['deepseek-v4.1-flash', { multimodal: true }]]) }
    expect(inputModalitiesFor.call(host, 'deepseek-v4.1-flash')).toEqual(['text'])
    process.env.DSH_TRAE_VISION_MODELS = 'deepseek-v4.1-flash'
    expect(inputModalitiesFor.call(host, 'deepseek-v4.1-flash')).toEqual(['text', 'image'])
    // 没被手动开启的同族 id 仍然按默认表走纯文本。
    expect(traeModalityOverride('deepseek-v4.1-flash-1214')).toBe('off')
  })

  it('三档优先级：手动开启 > 手动关掉 > 默认表 > 远端', () => {
    expect(traeModalityOverride('deepseek-v4.1-flash')).toBe('off')
    expect(traeModalityOverride('glm-5.2')).toBeUndefined()
    process.env.DSH_TRAE_TEXT_ONLY = ' Qwen-3.7-Plus , trae/deepseek-v4.1-flash-1214 ,, '
    expect(traeModalityOverride('qwen-3.7-plus')).toBe('off')
    expect(traeModalityOverride('trae/qwen-3.7-plus')).toBe('off')
    expect(traeModalityOverride('')).toBeUndefined()
    expect(traeModalityOverride('glm-5.2')).toBeUndefined()
    // 同一个 id 两边都写了：开着的赢。
    process.env.DSH_TRAE_TEXT_ONLY = 'deepseek-v4.1-flash'
    process.env.DSH_TRAE_VISION_MODELS = 'TRAE/DeepSeek-V4.1-Flash'
    expect(traeModalityOverride('deepseek-v4.1-flash')).toBe('on')
  })

  /**
   * 2026-12-29：卡片上的逐模型开关。
   *
   * 插件把 UI 答案写进 `DSH_XDPOOL_TRAE_VISION_ON` / `_OFF`（同一个进程的环境
   * 变量），bundle 在 `traeModalityOverride` 里读。五档顺序必须与
   * `src/model-visibility.ts` 一致：运维 env > 卡片开启 > 卡片关闭 > 默认表 > 远端。
   */
  it('卡片的逐模型开关：压过默认表，但压不过运维环境变量', () => {
    // 默认表仍然钉着这两个 id（没有卡片意见时就是纯文本）。
    expect(traeModalityOverride('deepseek-v4.1-flash')).toBe('off')
    // 卡片「手动开启」压过默认表 —— 上游恢复视觉后用户得能自己开回来。
    process.env.DSH_XDPOOL_TRAE_VISION_ON = 'trae/DeepSeek-V4.1-Flash'
    expect(traeModalityOverride('deepseek-v4.1-flash')).toBe('on')
    expect(traeModalityOverride('deepseek-v4.1-flash-1214')).toBe('off')
    // 卡片「手动关闭」对目录里没有的模型同样生效。
    process.env.DSH_XDPOOL_TRAE_VISION_OFF = 'glm-5.2'
    expect(traeModalityOverride('glm-5.2')).toBe('off')
    // 运维把它写进 DSH_TRAE_TEXT_ONLY 时，优先级高于卡片的「开」。
    process.env.DSH_TRAE_TEXT_ONLY = 'deepseek-v4.1-flash'
    expect(traeModalityOverride('deepseek-v4.1-flash')).toBe('off')
    // 运维的 ON 永远第一。
    process.env.DSH_TRAE_VISION_MODELS = 'glm-5.2'
    expect(traeModalityOverride('glm-5.2')).toBe('on')
  })

  it('多轮含图：只有最后一条人类 user 消息保留图片，更早轮次换成占位文本', () => {
    const wire = serializeTraeMessages(
      [
        { role: 'user', content: [{ type: 'text', text: 'look' }, imageBlock] },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'hi' },
      ],
      imageUrls(),
    )
    const json = asJson(wire)
    expect(json).not.toContain('image_url')
    expect(json).toContain(oldImageText)
    expect(wire.at(-1)).toEqual({ role: 'user', content: 'hi' })
  })

  it('图片就在最后一条人类 user 消息里：原样保留 image_url', () => {
    const wire = serializeTraeMessages(
      [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: [{ type: 'text', text: 'hi' }, imageBlock] },
      ],
      imageUrls(),
    )
    expect(asJson(wire)).toContain('"type":"image_url"')
    expect(asJson(wire)).not.toContain(oldImageText)
  })

  it('单轮即带图：这是「当前轮」，不能被当成历史图剥掉', () => {
    const wire = serializeTraeMessages(
      [{ role: 'user', content: [{ type: 'text', text: 'look' }, imageBlock] }],
      imageUrls(),
    )
    expect(asJson(wire)).toContain('"type":"image_url"')
    expect(asJson(wire)).not.toContain(oldImageText)
  })

  it('失败后补发纯文字（没有 assistant 分隔）：旧图照样被剥掉', () => {
    // 这正是实测里那股「越拖越长」的 403：发图那轮没有 assistant 收尾，
    // 用户接着补的 `ok` 与它同属一轮，老图不剥就会一直算「当前轮」。
    const wire = serializeTraeMessages(
      [
        { role: 'user', content: [{ type: 'text', text: 'look' }, imageBlock] },
        { role: 'user', content: 'ok' },
      ],
      imageUrls(),
    )
    const json = asJson(wire)
    expect(json).not.toContain('image_url')
    expect(json).toContain(oldImageText)
    expect(wire.at(-1)).toEqual({ role: 'user', content: 'ok' })
  })
})
