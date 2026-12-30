/**
 * TRAE Agent V3（`/api/agent/v3/create_agent_task`）准入、封包、工具 schema
 * fail-closed 校验、SSE 事件解析与 1 小时内存粘性。
 *
 * 源码化自历史本地 Agent V3 补丁（已随 B4b 全量源码化后退役）的等价实现（2026-12-21
 * 起部分 CN 账号 `llm_utils_chat` 在所有模型 / 设备形状 / function 上返回 4011，
 * 而同一 token、同一设备问 `create_agent_task` 是 200，见 plugins#2204、#2409；
 * 协议形状与 `@magpie-community/opencode-trae-auth` 0.2.85 对齐）：
 *
 *   * body 用 AES-256-GCM 封：客户端 key 的前 8 字节与随机 8 字节 salt 异或
 *     （hex 作 `X-Request-Pin`），12 字节 nonce，`X-Requested-At`（Unix 秒）
 *     作 AAD，`body = base64(nonce || ciphertext || tag)`；
 *   * 对话压成一段 `user_input`；工具的 `mcp_tool_name` 必须是 map
 *     （`{ client: [name...] }`，列表是 400），调用以 `run_mcp` 回来；
 *   * `config_name` / `model_name` 用基础模型，非目录条目剥离 `-max`（4001）；
 *   * 准入只看 CN 站点与企业 console host，不因 `enterprise_id` 跳过；15 位
 *     `device_id` / 64 hex `machine_id` 原样使用，旧形状仅在请求内派生；
 *   * 请求头必须同时带非空 `X-Helios` / `X-Medusa`（缺任一返回 403
 *     `access_rejected [U002]`），`available_tool_list` 至少 16 项（不足用
 *     不注册、不转发的唯一占位名补齐）。
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { TRAE_AGENT_HOST } from './trae-product.js'
import { isTraeAccessRejected, scrubTraeSecrets, traeErrorBodySummary } from './trae-errors.js'
import { normalizeHarnessMessages } from './message-shape.js'
import { resolveEmptyResponseReason } from './sse.js'
import type { TraeCredential } from './trae.js'

export const TRAE_AGENT_V3_PATH = '/api/agent/v3/create_agent_task'
export const TRAE_AGENT_V3_HOST = 'https://api5-normal.mchost.guru'
export const TRAE_AGENT_V3_CLIENT = { version: '3.4.38', code: '20261124' } as const

// 0.2.85 里 Trae CN 客户端自己的 key（同样见 trae2api-hub）；只用于封本次请求的 body。
const TRAE_AGENT_V3_BASE_KEY = '6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955'
const TRAE_AGENT_V3_BRAND = 'ASUS TUF Gaming A15 FA507RM_FA507RM'
const TRAE_AGENT_V3_MAX_SUFFIX = '-max'
// B1：Trae CN 会丢弃超长的 raw_rules（0.2.114 实测 70k 字符到达、90k 不到达）。
// standard（~6.6k）与常规 ptc（~57.8k）仍走 raw_rules；超过此阈值时把 system 前置到
// 主提示正文（对齐 opencode-trae-auth 0.2.96+ 的 prompt 布局），避免整段丢失。
export const TRAE_AGENT_V3_RAW_RULES_MAX_CHARS = 64_000
export const TRAE_AGENT_V3_OLD_IMAGE = '[历史图片（早前轮次已发过，本轮未重新附上）]'
const TRAE_AGENT_V3_ENTERPRISE_HOST = 'console.enterprise.trae.cn'

const TRAE_AGENT_V3_LAPSED: readonly unknown[] = [1001, '1001', 401, '401']
const TRAE_AGENT_V3_QUOTA: readonly unknown[] = [4008, '4008', 1005, '1005', 4011, '4011']
const TRAE_AGENT_V3_REFUSED: readonly unknown[] = [4011, '4011']
const TRAE_AGENT_V3_SESSION_CODE = 4000105

export const TRAE_AGENT_V3_STICKY_MS = 36e5
const TRAE_AGENT_V3_STICKY_LIMIT = 256
export const TRAE_AGENT_V3_TOOL_SLOTS = 16
export const TRAE_AGENT_V3_TOOL_SLOT = '__trae_client_tool_slot_'
const TRAE_AGENT_V3_INTERNAL_TOOLS: ReadonlySet<string> = new Set([
  'ToolSearch', 'DeferExecuteTool', 'Agent', 'SendMessage', 'new_context', 'parent_agent_run_id',
])
// subagent 受控别名（Agent 虽在内部工具表中，但在 CallBlocked / UnwrapCall 中先走别名判定）。
const TRAE_AGENT_V3_TASK_ALIASES: readonly string[] = ['Task', 'task', 'Agent', 'agent']
const TRAE_AGENT_V3_LAPSED_WORDS = /not ?log(ged)? ?in|unauthori[sz]ed|token (is )?(expired|invalid)|jwt|未登录|登录(已)?(过期|失效)/i
const TRAE_AGENT_V3_QUOTA_WORDS = /quota|credit|insufficient|exceed|limit|额度|积分|次数|上限|用完/i

export interface TraeAgentV3Why {
  status: number
  code: unknown
  message: string
}

export interface TraeAgentV3LlmError extends LlmError {
  agentV3Why?: TraeAgentV3Why
  agentV3RequestRefused?: boolean
  agentV3Emitted?: boolean
}

/** 最近一次 agent task 失败的脱敏摘要（只留内存一条，供 RPC / 排查读取）。 */
let lastAgentV3Failure: {
  at: number
  endpoint: string
  status: number
  body: string
  availableToolCount: number
  hasHelios: boolean
  hasMedusa: boolean
} | null = null

/** 测试与诊断入口：手动记录一条 agent task 失败摘要（内部委托同一 `rememberAgentV3Failure`）。 */
export function traeAgentV3RememberFailure(
  status: number,
  text: string,
  task: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): void {
  rememberAgentV3Failure(status, text, task, headers)
}

function rememberAgentV3Failure(
  status: number,
  text: string,
  task: Record<string, unknown>,
  headers: Record<string, string>,
): void {
  lastAgentV3Failure = {
    at: Date.now(),
    endpoint: TRAE_AGENT_V3_PATH,
    status: Number(status) || 0,
    body: traeErrorBodySummary(text),
    availableToolCount: Array.isArray(task.available_tool_list) ? task.available_tool_list.length : 0,
    hasHelios: typeof headers['X-Helios'] === 'string' && headers['X-Helios'].length > 0,
    hasMedusa: typeof headers['X-Medusa'] === 'string' && headers['X-Medusa'].length > 0,
  }
}

export function traeAgentV3FailureDigest(): Record<string, unknown> | null {
  return lastAgentV3Failure === null ? null : { ...lastAgentV3Failure }
}

export function traeAgentV3Scrub(value: unknown): string {
  return scrubTraeSecrets(value)
}

export function traeAgentV3BodySummary(text: unknown): string {
  return traeErrorBodySummary(text)
}

// [xdpool-migrated: trae-agent-v3-sticky]
/**
 * 粘性表只存「账号 id 或 token 的 SHA-256 摘要 → 到期时刻」：键里没有明文凭据，
 * 有界（写满先删最早的一条），每条 1 小时后自我过期；不写 state.json，重启即清空。
 */
const traeAgentV3Sticky = new Map<string, number>()

export function traeAgentV3StickyKey(credential: Pick<TraeCredential, 'access_token'> | undefined | null, accountId?: string): string {
  const id = typeof accountId === 'string' ? accountId : ''
  const seed = id.length > 0 ? `account:${id}` : `token:${String(credential?.access_token ?? '')}`
  return createHash('sha256').update(seed, 'utf8').digest('hex')
}

export function traeAgentV3Held(key: string): boolean {
  const until = traeAgentV3Sticky.get(key)
  if (until === undefined) return false
  if (until <= Date.now()) {
    traeAgentV3Sticky.delete(key)
    return false
  }
  return true
}

export function traeAgentV3Hold(key: string): void {
  const now = Date.now()
  for (const [entry, until] of traeAgentV3Sticky) {
    if (until <= now) traeAgentV3Sticky.delete(entry)
  }
  if (!traeAgentV3Sticky.has(key) && traeAgentV3Sticky.size >= TRAE_AGENT_V3_STICKY_LIMIT) {
    const oldest = traeAgentV3Sticky.keys().next()
    if (!oldest.done) traeAgentV3Sticky.delete(oldest.value)
  }
  traeAgentV3Sticky.set(key, now + TRAE_AGENT_V3_STICKY_MS)
}

export function traeAgentV3Release(key: string): void {
  traeAgentV3Sticky.delete(key)
}

/** 仅供测试清理模块级粘性表与失败摘要（生产代码不调用）。 */
export function resetTraeAgentV3StateForTests(): void {
  traeAgentV3Sticky.clear()
  lastAgentV3Failure = null
}

/** 企业席位只看站点 `console.enterprise.trae.cn`，不看 `enterprise_id` 字段。 */
export function traeAgentV3Enterprise(credential: { host?: unknown } | undefined | null): boolean {
  const host = typeof credential?.host === 'string' ? credential.host : ''
  if (host.length === 0) return false
  try {
    return new URL(host).hostname.toLowerCase() === TRAE_AGENT_V3_ENTERPRISE_HOST
  } catch {
    return false
  }
}

/** 已是 15 位 / 64 hex 原样用；旧形状只在请求内派生，绝不改写磁盘凭据。 */
export function traeAgentV3Device(credential: TraeCredential): { deviceId: string; machineId: string } {
  const uid = String(credential.uid ?? '')
  let deviceId = String(credential.device_id ?? '')
  if (!/^\d{15}$/.test(deviceId)) {
    if (deviceId.length === 0 && uid.length === 0) {
      deviceId = ''
    } else {
      const n = BigInt(`0x${createHash('sha256').update(`trae-cn-device\0${deviceId}\0${uid}`, 'utf8').digest('hex').slice(0, 30)}`)
      deviceId = String(100000000000000n + n % 900000000000000n)
    }
  }
  const machine = String(credential.machine_id ?? '')
  const machineId = /^[0-9a-f]{64}$/i.test(machine)
    ? machine
    : createHash('sha256').update(`trae-cn-machine\0${machine}\0${uid}`, 'utf8').digest('hex')
  return { deviceId, machineId }
}

// [xdpool-migrated: trae-agent-v3-seal]
export function traeAgentV3Seal(plain: string): { body: string; pin: string; at: string } {
  const salt = randomBytes(8)
  const nonce = randomBytes(12)
  const at = Math.floor(Date.now() / 1000)
  const key = Buffer.from(TRAE_AGENT_V3_BASE_KEY, 'hex')
  for (let i = 0; i < 8; i++) key[i] = (key[i] ?? 0) ^ (salt[i] ?? 0)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(String(at), 'ascii'))
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plain, 'utf8')), cipher.final()])
  return {
    body: Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64'),
    pin: salt.toString('hex'),
    at: String(at),
  }
}

/** `traeAgentV3Seal` 的逆运算（供测试与离线排查用，不起请求）。 */
export function traeAgentV3Unseal(body: string, pin: string, at: string): string {
  const key = Buffer.from(TRAE_AGENT_V3_BASE_KEY, 'hex')
  const salt = Buffer.from(pin, 'hex')
  for (let i = 0; i < 8; i++) key[i] = (key[i] ?? 0) ^ (salt[i] ?? 0)
  const bytes = Buffer.from(body, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  decipher.setAAD(Buffer.from(String(at), 'ascii'))
  decipher.setAuthTag(bytes.subarray(bytes.length - 16))
  return Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]).toString('utf8')
}

export function traeAgentV3Uuid(): string {
  const bytes = randomBytes(16)
  bytes[6] = ((bytes[6] ?? 0) & 15) | 64
  bytes[8] = ((bytes[8] ?? 0) & 63) | 128
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function traeAgentV3Headers(
  credential: TraeCredential,
  product: { appId: string },
  device: { deviceId: string; machineId: string },
  sealed: { pin: string; at: string },
): Record<string, string> {
  const trace = randomBytes(16).toString('hex')
  const span = randomBytes(8).toString('hex')
  return {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'User-Agent': 'TraeClient/TTNet',
    Authorization: `Cloud-IDE-JWT ${credential.access_token}`,
    'X-Cloudide-Token': credential.access_token,
    'X-Ide-Token': credential.access_token,
    'X-Uid': String(credential.uid ?? ''),
    'X-App-Id': product.appId,
    'App-Version': TRAE_AGENT_V3_CLIENT.version,
    'X-App-Version': TRAE_AGENT_V3_CLIENT.version,
    'X-Ide-Version': TRAE_AGENT_V3_CLIENT.version,
    'X-Ide-Version-Code': TRAE_AGENT_V3_CLIENT.code,
    'X-App-Version-Code': TRAE_AGENT_V3_CLIENT.code,
    'X-Ide-Version-Type': 'stable',
    'X-Plugin-Channel': 'stable_cn',
    'Package-Type': 'stable_cn',
    'X-Device-Id': device.deviceId,
    'X-Machine-Id': device.machineId,
    'X-Device-Type': 'windows',
    'X-Device-Cpu': 'Intel',
    'X-OS-Version': 'Windows 11 Pro',
    'X-Device-Brand': encodeURIComponent(TRAE_AGENT_V3_BRAND),
    'Request-Traffic-Type': 'prod',
    'X-User-Region': 'CN',
    'X-Harness': '1',
    'X-Bridge-Transport': 'aha',
    'X-Agent-Host-Type': '0',
    'X-Lgw-Req-Sdk-Type': '3',
    'X-Helios': `1:${trace}:${span}`,
    'X-Medusa': `m${trace.slice(0, 16)}`,
    'X-Custom-Trace-Id': trace,
    Traceparent: `00-${trace}-${span}-01`,
    'X-Flow-Traceparent': `04-${trace}-${span}-01`,
    'X-Request-Id': `req_${traeAgentV3Uuid()}`,
    'X-Trae-Request-Id': traeAgentV3Uuid(),
    'X-Request-Pin': sealed.pin,
    'X-Requested-At': sealed.at,
    'X-Requested-At-Ms': String(Date.now()),
  }
}

type AnyRecord = Record<string, any>

export function traeAgentV3HasImage(content: unknown): boolean {
  if (!Array.isArray(content)) return false
  for (const raw of content) {
    if (raw === null || typeof raw !== 'object') continue
    const block = raw as AnyRecord
    if (block.type === 'image' || block.type === 'image_url' || block.type === 'input_image' || block.image_url != null) return true
    if (block.type === 'tool-result' && Array.isArray(block.content) && traeAgentV3HasImage(block.content)) return true
  }
  return false
}

export function traeAgentV3TextOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block)
      continue
    }
    if (block === null || typeof block !== 'object') continue
    const b = block as AnyRecord
    if (b.type === 'image' || b.type === 'image_url' || b.type === 'input_image') {
      parts.push(TRAE_AGENT_V3_OLD_IMAGE)
      continue
    }
    if (b.type === 'text' || b.type === 'input_text' || b.type === 'output_text') {
      parts.push(String(b.text ?? ''))
      continue
    }
    if (b.type === 'tool-result' && Array.isArray(b.content)) {
      parts.push(traeAgentV3TextOf(b.content))
    }
  }
  return parts.filter(part => part.length > 0).join('\n').trim()
}

/**
 * 把 harness 消息压成单段 `user_input` 与 `system` 文本。最后一轮（连续的尾部
 * `role==='user'` 消息）带图片时返回 `null`（agent task 只收已上传的图片；
 * 非当前轮的旧图转成文字占位，不会被上传）。
 */
export function traeAgentV3Flatten(messages: unknown): { prompt: string; system: string } | null {
  if (!Array.isArray(messages)) return null
  const list = messages as AnyRecord[]
  let turn = list.length
  while (turn > 0 && list[turn - 1]?.role === 'user') turn--
  for (let i = turn; i < list.length; i++) {
    if (traeAgentV3HasImage(list[i]?.content)) return null
  }
  const names = new Map<string, string>()
  for (const message of list) {
    for (const raw of Array.isArray(message?.content) ? message.content : []) {
      const block = raw as AnyRecord
      if (block?.type === 'tool-call' && block.id !== undefined && block.name !== undefined) {
        names.set(String(block.id), String(block.name))
      }
    }
  }
  const blocks: string[] = []
  const system: string[] = []
  for (const message of list) {
    if (message === null || typeof message !== 'object') continue
    const role = String(message.role ?? 'user').toLowerCase()
    const content = Array.isArray(message.content) ? message.content : []
    if (role === 'system' || role === 'developer') {
      const said = traeAgentV3TextOf(message.content)
      if (said.length > 0) system.push(said)
      continue
    }
    if (role === 'user') {
      const results = content.filter((b: AnyRecord) => b?.type === 'tool-result')
      for (const result of results) {
        const id = String(result.toolCallId ?? '')
        const name = names.get(id) ?? ''
        blocks.push(`Tool result (call_id=${id}${name.length > 0 ? `, name=${name}` : ''}):\n${traeAgentV3TextOf(result.content)}`)
      }
      const said = traeAgentV3TextOf(results.length > 0 ? content.filter((b: AnyRecord) => b?.type !== 'tool-result') : message.content)
      if (said.length > 0) blocks.push(`User: ${said}`)
      continue
    }
    if (role === 'assistant') {
      const said = traeAgentV3TextOf(message.content)
      let out = said.length > 0 ? `Assistant: ${said}` : 'Assistant:'
      for (const block of content) {
        if (block?.type !== 'tool-call') continue
        const name = String(block.name ?? '').trim()
        const args = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {})
        out += `\n[Assistant called tool ${name} (call_id=${block.id ?? ''}) with arguments: ${args}]`
      }
      blocks.push(out)
      continue
    }
    if (role === 'tool' || role === 'function') {
      const id = String(message.toolCallId ?? message.tool_call_id ?? '')
      const name = String(message.name ?? names.get(id) ?? '').trim()
      blocks.push(`Tool result (call_id=${id}${name.length > 0 ? `, name=${name}` : ''}):\n${traeAgentV3TextOf(message.content)}`)
      continue
    }
    const said = traeAgentV3TextOf(message.content)
    blocks.push(`${role}: ${said}`)
  }
  if (blocks.length === 0) return null
  return { prompt: blocks.join('\n\n'), system: system.join('\n\n') }
}

export function traeAgentV3Available(names: readonly string[]): string[] {
  const unique: string[] = []
  for (const name of names) {
    const trimmed = String(name ?? '').trim()
    if (trimmed.length === 0 || unique.includes(trimmed)) continue
    unique.push(trimmed)
  }
  const length = Math.max(TRAE_AGENT_V3_TOOL_SLOTS, unique.length)
  const slots: string[] = []
  for (let index = 0; index < length; index++) slots.push(unique[index] ?? `${TRAE_AGENT_V3_TOOL_SLOT}${index}`)
  return slots
}

export function traeAgentV3Tools(tools: unknown, toolChoice?: unknown): {
  list: Array<Record<string, unknown>>
  names: Record<string, string[]>
  declared: string[]
  available: string[]
} {
  if (toolChoice === 'none' || !Array.isArray(tools)) {
    return { list: [], names: {}, declared: [], available: traeAgentV3Available([]) }
  }
  const only = typeof toolChoice === 'object' && toolChoice !== null
    ? String((toolChoice as AnyRecord).function?.name ?? (toolChoice as AnyRecord).name ?? '')
    : typeof toolChoice === 'string' && !['auto', 'required', 'any', ''].includes(toolChoice)
      ? toolChoice
      : ''
  const out: Array<{ name: string; full_label: string; description: string; input_schema: string }> = []
  const seen = new Set<string>()
  for (const raw of tools) {
    const tool = (raw ?? {}) as AnyRecord
    const name = String(tool.name ?? '').trim()
    if (name.length === 0 || seen.has(name) || (only.length > 0 && name !== only)) continue
    seen.add(name)
    const schema = typeof tool.parameters === 'string'
      ? tool.parameters
      : JSON.stringify(tool.parameters ?? { type: 'object', properties: {} })
    out.push({ name, full_label: `client_${name}`, description: String(tool.description ?? ''), input_schema: schema })
  }
  if (out.length === 0) return { list: [], names: {}, declared: [], available: traeAgentV3Available([]) }
  return {
    list: [{ server_name: 'client', defer_loading_server_name: 'client', tools: out }],
    names: { client: out.map(tool => tool.name) },
    declared: out.map(tool => tool.name),
    available: traeAgentV3Available(out.map(tool => `client_${tool.name}`)),
  }
}

export function traeAgentV3DayOf(now: Date): { date: string; stamp: string } {
  const format = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long' })
  const parts = Object.fromEntries(format.formatToParts(now).map(part => [part.type, part.value])) as Record<string, string>
  return { date: `${parts.year}-${parts.month}-${parts.day}`, stamp: `${parts.year}${parts.month}${parts.day} 00:00:00, ${parts.weekday}` }
}

export function traeAgentV3Variables(
  credential: TraeCredential,
  model: string,
  prompt: string,
  system: string,
  now: Date,
  systemInPrompt = false,
): Record<string, unknown> {
  const day = traeAgentV3DayOf(now)
  return {
    agent_name: 'Agent', agent_type: 'solo_agent', is_solo_mode: true, is_in_chat_mode: false, is_in_plan_v2: true,
    finish_tool_name: 'finish', response_can_be_text: true, native_function_call: true, is_auto_mode: false,
    powered_by: model, date: day.date, current_time: day.stamp, user_timezone: 'Asia/Shanghai',
    workspace_folder: '', workspace_folders: '', workspace_rule: '', global_rule: '', left_turns: null,
    enable_multi_agent_reader: false, sub_agents: null, parent_agent_instruction: null, user_auto_run_prompt: null,
    custom_agent_prompt: !systemInPrompt && system.length > 0 ? system : null, system_type: 'Windows', locale: 'zh-cn', language_settings: 'zh-cn',
    environment_context: '', os_version: 'Windows 11 Pro', available_commands: null, actived_environments: '',
    supported_environments: '', init_env_enabled: 'true', has_terminal_info: true, max_terminals_count: 5,
    available_terminals_count: 0,
    available_terminals: '<available_terminal>\nNo available terminals. Running command will automatically create a new terminal.\n</available_terminal>',
    terminal_shell_type: 'powershell7+', memory_info: null, project_chat_memory_folder: '', chat_memory_folder: '',
    project_id_for_chat_memory: '', enable_chat_memory_with_history: false, enable_todo_list: true, empty_todo_list: true,
    current_filename: '', brand: 'Trae', hash_workspace: false, hash_code: 0, hash_file: 0, hash_folder: 0,
    is_command: false, identifier: '', is_inline_chat: false, badge_clickable: true, workspace_path: '', file_path: null,
    is_workspace_folder_changed: false, is_worktree: false, home_dir: '', unique_user_id: String(credential.device_id || credential.uid || ''),
    workspace_id: '', user_data_dir: '', skills_dir: null, vm_session_base_dir: null, work_dir: null, upload_dir: null,
    design_libraries_dir: null, enable_terminal_tool: null, enable_plan_mode: null, language: '', raw_input: prompt,
    input: prompt, doc_type: '', sandbox_mode_enabled: 'true', sandbox_filesystem_config: '', sandbox_network_config: null,
    ralph_loop_context: null, is_scheduled_task: null,
  }
}

export function traeAgentV3MergeArgs(pieces: unknown[]): Record<string, unknown> {
  const keys = new Map<string, { text: string; raw: unknown; isText: boolean }>()
  for (const piece of pieces) {
    let obj: unknown = piece
    if (typeof obj === 'string') {
      try {
        obj = JSON.parse(obj)
      } catch {
        continue
      }
    }
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) continue
    for (const [name, value] of Object.entries(obj as AnyRecord)) {
      const slot = keys.get(name) ?? { text: '', raw: undefined as unknown, isText: false }
      keys.set(name, slot)
      if (typeof value === 'string') {
        if (value.length === 0) continue
        slot.isText = true
        slot.text = slot.text.length > 0 && value.startsWith(slot.text) ? value : slot.text + value
      } else {
        slot.raw = value
      }
    }
  }
  const out: Record<string, unknown> = {}
  for (const [name, slot] of keys) {
    if (slot.isText) out[name] = slot.text
    else if (slot.raw !== undefined) out[name] = slot.raw
  }
  return out
}

function traeAgentV3DeclaredSet(declared: unknown): Set<string> {
  if (declared instanceof Set) return declared as Set<string>
  return new Set(Array.isArray(declared) ? declared.map(name => String(name ?? '').trim()).filter(name => name.length > 0) : [])
}

function traeAgentV3PlaceholderName(name: unknown): boolean {
  return String(name ?? '').trim().startsWith(TRAE_AGENT_V3_TOOL_SLOT)
}

function traeAgentV3InternalName(name: unknown): boolean {
  const raw = String(name ?? '').trim()
  return raw.length > 0 && TRAE_AGENT_V3_INTERNAL_TOOLS.has(raw)
}

function traeAgentV3HostToolName(name: unknown, declared: ReadonlySet<string>): string {
  const raw = String(name ?? '').trim()
  if (raw.length === 0 || traeAgentV3PlaceholderName(raw) || traeAgentV3InternalName(raw)) return ''
  if (declared.has(raw)) return raw
  if (raw.startsWith('client_') && declared.has(raw.slice(7))) return raw.slice(7)
  return ''
}

function traeAgentV3SubagentName(declared: Iterable<string>): string {
  let found = ''
  let count = 0
  for (const name of declared) {
    if (String(name).toLowerCase() !== 'subagent') continue
    count += 1
    found = String(name)
  }
  return count === 1 ? found : ''
}

const TRAE_AGENT_V3_SCHEMA_TYPES: ReadonlySet<string> = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null'])
const TRAE_AGENT_V3_SCHEMA_ANNOTATIONS: ReadonlySet<string> = new Set(['description', 'title', 'default', 'examples', 'example', 'deprecated', '$comment', '$schema', 'readOnly', 'writeOnly'])
const TRAE_AGENT_V3_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set(['type', 'enum', 'const', 'allOf', 'anyOf', 'oneOf', 'nullable', 'properties', 'required', 'additionalProperties', 'items'])

function traeAgentV3Has(schema: AnyRecord, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(schema, key)
}

function traeAgentV3SchemaKnown(schema: AnyRecord): boolean {
  for (const key of Object.keys(schema)) {
    if (TRAE_AGENT_V3_SCHEMA_ANNOTATIONS.has(key)) continue
    if (TRAE_AGENT_V3_SCHEMA_KEYWORDS.has(key)) continue
    return false
  }
  return true
}

function traeAgentV3SameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (left === null || right === null) return false
  if (typeof left !== 'object' || typeof right !== 'object') return false
  if (Array.isArray(left) !== Array.isArray(right)) return false
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every(key => Object.prototype.hasOwnProperty.call(right, key)
    && traeAgentV3SameValue((left as AnyRecord)[key], (right as AnyRecord)[key]))
}

function traeAgentV3TypeFits(type: string, value: unknown): boolean {
  switch (type) {
    case 'string': return typeof value === 'string'
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'boolean': return typeof value === 'boolean'
    case 'array': return Array.isArray(value)
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value)
    case 'null': return value === null
    default: return false
  }
}

function traeAgentV3TypesOf(schema: AnyRecord): string[] | null {
  if (!traeAgentV3Has(schema, 'type')) {
    if (traeAgentV3Has(schema, 'properties') || traeAgentV3Has(schema, 'required') || traeAgentV3Has(schema, 'additionalProperties')) return ['object']
    if (traeAgentV3Has(schema, 'items')) return ['array']
    return []
  }
  const declared = schema.type
  if (typeof declared === 'string') return [declared]
  if (Array.isArray(declared) && declared.length > 0 && declared.every(entry => typeof entry === 'string')) return declared as string[]
  return null
}

function traeAgentV3ObjectFits(schema: AnyRecord, value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  // fail-closed：对象类 schema 必须显式声明 required（空数组 = 没有必填字段）。
  if (!traeAgentV3Has(schema, 'required')) return false
  if (!Array.isArray(schema.required) || !schema.required.every((key: unknown) => typeof key === 'string' && key.length > 0)) return false
  for (const key of schema.required as string[]) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) return false
    if ((value as AnyRecord)[key] === undefined) return false
  }
  let properties: AnyRecord | null = null
  if (traeAgentV3Has(schema, 'properties')) {
    if (schema.properties === null || typeof schema.properties !== 'object' || Array.isArray(schema.properties)) return false
    properties = schema.properties as AnyRecord
  }
  let extra: true | AnyRecord | null = null
  if (traeAgentV3Has(schema, 'additionalProperties')) {
    const declared = schema.additionalProperties
    if (declared === true) extra = true
    else if (declared !== null && typeof declared === 'object' && !Array.isArray(declared)) extra = declared as AnyRecord
    else if (declared !== false) return false
  }
  for (const key of Object.keys(value)) {
    if (properties !== null && Object.prototype.hasOwnProperty.call(properties, key)) {
      if (!traeAgentV3ValueFits(properties[key], (value as AnyRecord)[key])) return false
      continue
    }
    if (extra === true) continue
    if (extra === null) return false
    if (!traeAgentV3ValueFits(extra, (value as AnyRecord)[key])) return false
  }
  return true
}

function traeAgentV3ArrayFits(schema: AnyRecord, value: unknown): boolean {
  if (!Array.isArray(value)) return false
  if (!traeAgentV3Has(schema, 'items')) return value.length === 0
  const items = schema.items
  if (items === null || typeof items !== 'object' || Array.isArray(items)) return false
  return value.every(entry => traeAgentV3ValueFits(items, entry))
}

function traeAgentV3IsObjectSchema(schema: AnyRecord, types: readonly string[]): boolean {
  if (types.includes('object')) return true
  return traeAgentV3Has(schema, 'properties') || traeAgentV3Has(schema, 'additionalProperties')
}

function traeAgentV3RequiredDeclared(schema: AnyRecord): boolean {
  if (!traeAgentV3Has(schema, 'required')) return false
  return Array.isArray(schema.required) && schema.required.every((key: unknown) => typeof key === 'string' && key.length > 0)
}

function traeAgentV3RequiredFits(schema: AnyRecord, value: unknown): boolean {
  if (!traeAgentV3Has(schema, 'required')) return true
  if (!Array.isArray(schema.required) || !schema.required.every((key: unknown) => typeof key === 'string' && key.length > 0)) return false
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return true
  for (const key of schema.required as string[]) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) return false
    if ((value as AnyRecord)[key] === undefined) return false
  }
  return true
}

// [xdpool-migrated: trae-agent-v3-schema]
/**
 * 严格 fail-closed JSON schema 兼容判定：缺 `required` 声明、未知关键字
 * （`pattern`/`format`/`$ref`/`minimum`…）、未识别 `type`、约束与类型冲突一律拒绝，
 * 绝不走「默认放行」。`nullable` 也不能绕过对象 `required` 声明。
 */
export function traeAgentV3ValueFits(schema: unknown, value: unknown): boolean {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return false
  if (value === undefined) return false
  const s = schema as AnyRecord
  if (!traeAgentV3SchemaKnown(s)) return false
  let constrained = false
  if (traeAgentV3Has(s, 'const')) {
    constrained = true
    if (!traeAgentV3SameValue(s.const, value)) return false
  }
  if (traeAgentV3Has(s, 'enum')) {
    constrained = true
    if (!Array.isArray(s.enum) || s.enum.length === 0) return false
    if (!s.enum.some(allowed => traeAgentV3SameValue(allowed, value))) return false
  }
  for (const keyword of ['allOf', 'anyOf', 'oneOf'] as const) {
    if (!traeAgentV3Has(s, keyword)) continue
    constrained = true
    const branches = s[keyword]
    if (!Array.isArray(branches) || branches.length === 0) return false
    const hits = branches.filter(branch => traeAgentV3ValueFits(branch, value)).length
    if (keyword === 'allOf' && hits !== branches.length) return false
    if (keyword === 'anyOf' && hits === 0) return false
    if (keyword === 'oneOf' && hits !== 1) return false
  }
  if (!traeAgentV3RequiredFits(s, value)) return false
  const types = traeAgentV3TypesOf(s)
  if (types === null) return false
  if (types.length === 0) return constrained
  if (types.some(entry => !TRAE_AGENT_V3_SCHEMA_TYPES.has(entry))) return false
  if ((traeAgentV3Has(s, 'properties') || traeAgentV3Has(s, 'required') || traeAgentV3Has(s, 'additionalProperties')) && !types.includes('object')) return false
  if (traeAgentV3Has(s, 'items') && !types.includes('array')) return false
  // 对象类 schema 的 required 声明检查必须在 nullable 之前。
  if (traeAgentV3IsObjectSchema(s, types) && !traeAgentV3RequiredDeclared(s)) return false
  if (value === null && s.nullable === true) return true
  const matched = types.filter(entry => traeAgentV3TypeFits(entry, value))
  if (matched.length === 0) return false
  const structural = traeAgentV3Has(s, 'properties') || traeAgentV3Has(s, 'required') || traeAgentV3Has(s, 'additionalProperties') || traeAgentV3Has(s, 'items')
  if (constrained && !structural) return true
  for (const entry of matched) {
    if (entry === 'object' && !traeAgentV3ObjectFits(s, value)) return false
    if (entry === 'array' && !traeAgentV3ArrayFits(s, value)) return false
  }
  return true
}

function traeAgentV3ArgsFit(schema: unknown, args: unknown): boolean {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return false
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return false
  return traeAgentV3ValueFits(schema, args)
}

function traeAgentV3SchemaOf(schemas: unknown, name: string): unknown {
  if (schemas instanceof Map) return schemas.get(name)
  if (schemas !== null && typeof schemas === 'object') return (schemas as AnyRecord)[name]
  return undefined
}

function traeAgentV3Record(value: unknown): AnyRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as AnyRecord) : {}
}

/**
 * subagent 别名路径（Task / task / Agent / agent）的参数宽容裁剪：
 * 宿主 schema 声明 `prompt` 且未声明 `query` 时，若参数缺 `prompt` 但有字符串 `query`，先把 `query` 映射为 `prompt`；
 * 随后剥离未在 `properties`（及 `required`）中声明的多余键（如 `subagent_type` / `response_language`），
 * 再复用严格 schema 校验确保必填键存在且所有保留键的类型/枚举通过；否则返回 null（fail-closed）。
 */
function traeAgentV3SubagentAliasArgs(schema: unknown, args: unknown): Record<string, unknown> | null {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return null
  const s = schema as AnyRecord
  if (traeAgentV3Has(s, 'properties') && (s.properties === null || typeof s.properties !== 'object' || Array.isArray(s.properties))) {
    return null
  }
  const props = traeAgentV3Has(s, 'properties') ? (s.properties as AnyRecord) : {}
  const candidate: Record<string, unknown> = { ...traeAgentV3Record(args) }
  if (
    traeAgentV3Has(props, 'prompt')
    && !traeAgentV3Has(props, 'query')
    && !traeAgentV3Has(candidate, 'prompt')
    && typeof candidate.query === 'string'
  ) {
    candidate.prompt = candidate.query
  }
  const allowedKeys = new Set<string>(Object.keys(props))
  if (Array.isArray(s.required)) {
    for (const key of s.required) {
      if (typeof key === 'string') allowedKeys.add(key)
    }
  }
  const pruned: Record<string, unknown> = {}
  for (const key of Object.keys(candidate)) {
    if (allowedKeys.has(key)) pruned[key] = candidate[key]
  }
  return traeAgentV3ArgsFit(s, pruned) ? pruned : null
}

export function traeAgentV3CallBlocked(name: unknown, declared: unknown): boolean {
  const whitelist = traeAgentV3DeclaredSet(declared)
  const raw = String(name ?? '').trim()
  if (raw.length === 0) return false
  if (traeAgentV3PlaceholderName(raw)) return true
  // 受控别名优先于内部工具早退（Agent 在内部表中，但仅在宿主存在唯一 subagent 时放行）。
  if (TRAE_AGENT_V3_TASK_ALIASES.includes(raw)) return traeAgentV3SubagentName(whitelist).length === 0
  if (traeAgentV3InternalName(raw)) return true
  if (raw === 'run_mcp') return false
  return traeAgentV3HostToolName(raw, whitelist).length === 0
}

export function traeAgentV3UnwrapCall(
  name: unknown,
  args: unknown,
  declared: unknown,
  schemas?: unknown,
): { name: string; args: Record<string, unknown> } {
  const whitelist = traeAgentV3DeclaredSet(declared)
  const record = traeAgentV3Record(args)
  const raw = String(name ?? '').trim()
  if (raw.length === 0 || traeAgentV3PlaceholderName(raw)) return { name: '', args: {} }
  // 受控别名：宿主确实声明了唯一的 subagent 且裁剪后参数通过其 schema 才映射。
  if (TRAE_AGENT_V3_TASK_ALIASES.includes(raw)) {
    const alias = traeAgentV3SubagentName(whitelist)
    if (alias.length === 0) return { name: '', args: {} }
    const mapped = traeAgentV3SubagentAliasArgs(traeAgentV3SchemaOf(schemas, alias), args)
    return mapped === null ? { name: '', args: {} } : { name: alias, args: mapped }
  }
  if (traeAgentV3InternalName(raw)) return { name: '', args: {} }
  if (raw === 'run_mcp') {
    // `server_name` 只允许 `client`（显式给别的 server 一律拦截）；缺省按 client 处理。
    const server = record.server_name
    if (server !== undefined && server !== null && String(server).trim() !== 'client') return { name: '', args: {} }
    const target = traeAgentV3HostToolName(record.tool_name ?? record.name, whitelist)
    let callArgs: unknown = record.args ?? record.arguments
    if (typeof callArgs === 'string') {
      try {
        callArgs = JSON.parse(callArgs)
      } catch {
        callArgs = { arguments: callArgs }
      }
    }
    if (target.length === 0) return { name: '', args: {} }
    return { name: target, args: traeAgentV3Record(callArgs) }
  }
  const direct = traeAgentV3HostToolName(raw, whitelist)
  if (direct.length > 0) return { name: direct, args: record }
  return { name: '', args: {} }
}

/** 上游 `taskRefusedRequest`：task 拒绝的是本次请求（形状/参数）而不是账号。 */
export function traeAgentV3RefusedRequest(why: TraeAgentV3Why | null | undefined): boolean {
  if (why === null || why === undefined) return false
  if (why.code === '' || why.code === null || why.code === undefined) return false
  const message = String(why.message ?? '')
  return !TRAE_AGENT_V3_REFUSED.includes(why.code)
    && !TRAE_AGENT_V3_QUOTA.includes(why.code)
    && !TRAE_AGENT_V3_LAPSED.includes(why.code)
    && why.status !== 401
    && why.status !== 429
    && why.status < 500
    && !(why.status === 403 && (TRAE_AGENT_V3_LAPSED_WORDS.test(message) || TRAE_AGENT_V3_QUOTA_WORDS.test(message)))
}

export function traeAgentV3WhyOf(status: unknown, text: unknown): TraeAgentV3Why {
  const raw = typeof text === 'string' ? text.trim() : ''
  let code: unknown = null
  let message = ''
  if (raw.length > 0) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed !== null && typeof parsed === 'object') {
        const obj = parsed as AnyRecord
        code = obj.code ?? obj.error?.code ?? null
        message = String(obj.message ?? obj.msg ?? obj.error?.message ?? '')
      }
    } catch {
      message = raw
    }
  }
  return { status: Number(status) || 0, code, message: traeAgentV3Scrub(message.length > 0 ? message : raw).slice(0, 300) }
}

export function traeAgentV3EndpointRejected(status: number, why: TraeAgentV3Why): TraeAgentV3LlmError {
  const detail = why.code === null || why.code === undefined || why.code === '' ? '' : ` (code ${String(why.code)})`
  const said = why.message === '' ? 'no message' : why.message.slice(0, 300)
  const error = new LlmError(
    `trae: 上游拒绝了 agent task 端点（HTTP ${status}${detail}: ${said}）——这是请求形状校验（请求头 / available_tool_list），不是凭证失效，刷新或重新登录不会恢复，不会写入冷却。`,
    'INVALID_REQUEST',
    { status: 422 },
  ) as TraeAgentV3LlmError
  error.agentV3Why = why
  error.agentV3RequestRefused = true
  return error
}

function traeAgentV3FailureCode(why: TraeAgentV3Why): string {
  // [xdpool-migrated: trae-session-code-4000105]（hub@a62a6b3 分类修正：归 INVALID_REQUEST 而非 SERVER）
  if (why.code === TRAE_AGENT_V3_SESSION_CODE || String(why.code) === String(TRAE_AGENT_V3_SESSION_CODE)) return 'INVALID_REQUEST'
  if (TRAE_AGENT_V3_REFUSED.includes(why.code) || TRAE_AGENT_V3_QUOTA.includes(why.code)) return 'QUOTA_EXCEEDED'
  if (TRAE_AGENT_V3_LAPSED.includes(why.code) || why.status === 401) return 'AUTH'
  if (why.status >= 500) return 'SERVER'
  if (why.status === 429) return 'RATE_LIMIT'
  if (why.status === 400) return 'INVALID_REQUEST'
  if (why.status === 401 || why.status === 403) return 'AUTH'
  if (why.status >= 400) return `HTTP_${why.status}`
  return 'SERVER'
}

export function traeAgentV3Error(why: TraeAgentV3Why): TraeAgentV3LlmError {
  const detail = why.code === null || why.code === undefined || why.code === '' ? '' : ` (code ${String(why.code)})`
  const sessionHint = why.code === TRAE_AGENT_V3_SESSION_CODE || String(why.code) === String(TRAE_AGENT_V3_SESSION_CODE)
    ? '（上游会话轮次/计数限制 4000105，属请求会话状态而非服务端故障）'
    : ''
  const message = `trae: agent task refused${detail}: ${why.message === '' ? 'no message' : traeAgentV3Scrub(why.message).slice(0, 300)}${sessionHint}`
  const error = new LlmError(message, traeAgentV3FailureCode(why), why.status > 0 ? { status: why.status } : undefined) as TraeAgentV3LlmError
  error.agentV3Why = why
  error.agentV3RequestRefused = traeAgentV3RefusedRequest(why)
  return error
}

/** 由 `TraeAdapter` 注入的最小上下文（保持测试可用 `Object.create` 注入 mock）。 */
export interface TraeAgentV3HostContext {
  product: { agentHost: string; appId: string }
  remoteMeta?: { has(key: string): boolean }
  fallbackIndex?: { has(key: string): boolean }
  fetchImpl: typeof fetch
}

export function traeAgentV3EligibleFor(ctx: TraeAgentV3HostContext, credential: TraeCredential, options: GenerateOptions): boolean {
  // 排查用关闭开关 `DSH_TRAE_AGENT_V3=0`；默认开启（llm_utils_chat 端点级拒绝时回退 task）。
  if (process.env.DSH_TRAE_AGENT_V3 === '0') return false
  if (ctx.product.agentHost !== TRAE_AGENT_HOST) return false
  if (traeAgentV3Enterprise(credential as unknown as { host?: unknown })) return false
  return traeAgentV3TaskFor(ctx, credential, options) !== null
}

/** 非目录条目的 `-max` 后缀剥离（`qwen4-max` 这类独立条目保留原名）。 */
export function traeAgentV3ModelFor(ctx: Pick<TraeAgentV3HostContext, 'remoteMeta' | 'fallbackIndex'>, base: string): string {
  if (typeof base !== 'string' || !base.endsWith(TRAE_AGENT_V3_MAX_SUFFIX)) return base
  const known = ctx.remoteMeta?.has?.(base) === true || ctx.fallbackIndex?.has?.(base) === true
  return known ? base : base.slice(0, -TRAE_AGENT_V3_MAX_SUFFIX.length)
}

export function traeAgentV3TaskFor(ctx: Pick<TraeAgentV3HostContext, 'remoteMeta' | 'fallbackIndex'>, credential: TraeCredential, options: GenerateOptions): Record<string, unknown> | null {
  const flat = traeAgentV3Flatten(normalizeForFlatten(options.messages))
  if (flat === null) return null
  const model = traeAgentV3ModelFor(ctx, options.model)
  const tools = traeAgentV3Tools(options.tools, (options as unknown as { toolChoice?: unknown }).toolChoice)
  const promoteSystem = flat.system.length > TRAE_AGENT_V3_RAW_RULES_MAX_CHARS
  // B1：超长 system 不能完整通过 raw_rules 到达；对齐 0.2.114，把 system 放在主提示最前。
  // 0.2.114 将组合后的 prompt 传给 variablesOf，raw_input/input 才是上游实际取用的主提示；
  // query/text_content 仍保留用户提示，custom_agent_prompt 与 raw_rules 置空，避免多字段重复放大。
  const mainPrompt = promoteSystem
    ? (flat.prompt.length > 0 ? `${flat.system}\n\n${flat.prompt}` : flat.system)
    : flat.prompt
  const query = JSON.stringify([{ type: 'text', data: { content: flat.prompt } }])
  const task: Record<string, unknown> = {
    agent_id: null, tunnel_id: null, is_custom_model: false, provider: '',
    conversation_id: traeAgentV3Uuid(),
    // 每次 task 请求生成新的随机 session_id（不复用宿主会话 id），从构造上避免同一
    // session_id 反复轮次触发上游 4000105（见 hub@a62a6b3 的问题背景）。
    session_id: randomBytes(12).toString('hex'),
    user_id: String(credential.uid ?? ''), device_id: traeAgentV3Device(credential).deviceId,
    ide_version: TRAE_AGENT_V3_CLIENT.version, plugin_channel: 'stable_cn',
    agent_type: 'solo_agent', function: 'solo_agent', config_name: model, model_name: model, config_source: 1,
    agent_version: 'v3', mode_type: 2, is_solo_mode: true, session_type: 'side_chat', permission_profile_id: 'auto_approval',
    extra: { auth_token: credential.access_token, user_scope: 'marscode' },
    query,
    user_input: { id: randomBytes(12).toString('hex'), messages: [{ type: 'text', text_content: flat.prompt }], query },
    history_id_list: [], missing_history: null, available_tool_list: tools.available,
    mcp_tool_list: tools.list, mcp_tool_name: tools.names,
    render_context: { variables: JSON.stringify(traeAgentV3Variables(credential, model, mainPrompt, flat.system, new Date(), promoteSystem)), references: {} },
    request_seq: 1, queue_id: null, custom_agent_list: [], custom_subagent_info: {},
    extra_config: {
      disable_parallel_agent: true, enable_todo_list: true, enable_core_memory: false,
      enable_ask_user_question_tool_user_config: true, enable_init_command_user_config: false,
      enable_chat_memory_user_config: false, enable_cloud_memory_client_config: false,
      disable_exit_plan_mode_tool: true, visible_session_ids: null, hooks_configured: false,
    },
    skill_list: [], skill_list_changed: false, access_type: 0, is_remote_req: false, mcp_folder_base_path: '',
    enable_decouple_model_extra_config: true, history_message_limit: 600,
    raw_rules: !promoteSystem && flat.system.length > 0 ? [{ file_path: 'SYSTEM_INSTRUCTIONS.md', content: flat.system, rule_type: 'always_apply' }] : [],
  }
  if (typeof options.reasoningEffort === 'string' && options.reasoningEffort.length > 0) {
    task.reasoning_effort_level = options.reasoningEffort
  }
  return task
}

function normalizeForFlatten(messages: GenerateOptions['messages']): unknown {
  return normalizeHarnessMessages(messages as unknown as Parameters<typeof normalizeHarnessMessages>[0])
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  try {
    return String(error)
  } catch {
    return 'unknown error'
  }
}

// [xdpool-migrated: trae-agent-v3-turn]
/**
 * 问一次 agent task 并把 SSE 转成适配器的块事件。成功时写入 1 小时粘性；
 * 一旦已向宿主输出任何块，后续错误挂 `agentV3Emitted = true`（禁止换号 / 回退 chat 重放）。
 */
export async function* traeAgentV3TurnFor(
  ctx: TraeAgentV3HostContext,
  credential: TraeCredential,
  options: GenerateOptions,
  stickyKey: string,
): AsyncGenerator<StreamChunk> {
  const task = traeAgentV3TaskFor(ctx, credential, options)
  if (task === null) throw new LlmError('trae: agent task cannot carry this request', 'UNSUPPORTED_CONTENT')
  const sealed = traeAgentV3Seal(JSON.stringify(task))
  const device = traeAgentV3Device(credential)
  const headers = traeAgentV3Headers(credential, ctx.product, device, sealed)
  let response: Response
  try {
    response = await ctx.fetchImpl(`${TRAE_AGENT_V3_HOST}${TRAE_AGENT_V3_PATH}`, {
      method: 'POST',
      headers,
      body: sealed.body,
      signal: options.signal,
    })
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new LlmError(`trae: agent task transport error: ${errorMessage(error)}`, 'TRANSPORT', { cause: error })
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    rememberAgentV3Failure(response.status, text, task, headers)
    if (isTraeAccessRejected(response.status, text)) throw traeAgentV3EndpointRejected(response.status, traeAgentV3WhyOf(response.status, text))
    throw traeAgentV3Error(traeAgentV3WhyOf(response.status, text))
  }
  const contentType = response.headers.get('content-type') ?? ''
  if (!/event-stream/i.test(contentType)) {
    const text = await response.text().catch(() => '')
    rememberAgentV3Failure(response.status, text, task, headers)
    if (isTraeAccessRejected(response.status, text)) throw traeAgentV3EndpointRejected(response.status, traeAgentV3WhyOf(response.status, text))
    throw traeAgentV3Error(traeAgentV3WhyOf(response.status, text))
  }
  let emittedAnyOutput = false
  try {
    for await (const chunk of traeAgentV3EventsFor(ctx, response, options, stickyKey)) {
      emittedAnyOutput = true
      yield chunk
    }
  } catch (error) {
    if (emittedAnyOutput && error instanceof LlmError) (error as TraeAgentV3LlmError).agentV3Emitted = true
    throw error
  }
}


/**
 * agent task 的 SSE：`thought` 里正文（`thought`）与思考（`reasoning_content`）
 * 分开，`tool_call` 分片按 id 聚合、`run_mcp` 拆包并经宿主白名单 + schema 过滤后
 * 在 `turn_completion` 一次性 emit 工具块；缺 `turn_completion` 或零块按错误 finish。
 */
export async function* traeAgentV3EventsFor(
  _ctx: TraeAgentV3HostContext,
  response: Response,
  options: GenerateOptions,
  stickyKey: string,
): AsyncGenerator<StreamChunk> {
  if (response.body === null || response.body === undefined) throw new LlmError('trae: empty agent task response body', 'EMPTY_RESPONSE')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const blocks: Array<{ index: number; kind: string; text: string }> = []
  const calls = new Map<string, { index: number; id: string; name: string; pieces: unknown[]; announced: boolean; blocked: boolean }>()
  const toolOrder: number[] = []
  const blockedNativeSubagentCalls = new Set<string>()
  const declared = new Set(
    (Array.isArray(options.tools) ? options.tools : [])
      .map(tool => String(tool?.name ?? '').trim())
      .filter(name => name.length > 0),
  )
  const declaredSchemas = new Map<string, AnyRecord>()
  for (const tool of Array.isArray(options.tools) ? options.tools : []) {
    const toolName = String(tool?.name ?? '').trim()
    if (toolName.length === 0) continue
    let parameters: unknown = tool.parameters
    if (typeof parameters === 'string') {
      try {
        parameters = JSON.parse(parameters)
      } catch {
        parameters = undefined
      }
    }
    if (parameters !== null && typeof parameters === 'object' && !Array.isArray(parameters)) {
      declaredSchemas.set(toolName, parameters as AnyRecord)
    }
  }
  let buffer = ''
  let currentEvent = ''
  let currentData = ''
  let nextIndex = 0
  let finishReason = ''
  let done = false
  let sawEvent = false
  let usage: { inputTokens: number; outputTokens: number; reasoningTokens?: number } | undefined

  const textBlock = (): { index: number; kind: string; text: string } => {
    let block = blocks.find(candidate => candidate.kind === 'text')
    if (block === undefined) {
      block = { index: nextIndex++, kind: 'text', text: '' }
      blocks.push(block)
    }
    return block
  }

  const onEvent = (event: string, data: unknown): StreamChunk[] => {
    const out: StreamChunk[] = []
    const d: AnyRecord = data !== null && typeof data === 'object' ? (data as AnyRecord) : {}
    if (event === 'error') {
      const inner = d.error as AnyRecord | undefined
      throw traeAgentV3Error({
        status: 200,
        code: d.code ?? inner?.code ?? null,
        message: String(d.message ?? d.msg ?? inner?.message ?? ''),
      })
    }
    if (event === 'thought' || event === 'output' || event === 'message') {
      const reasoning = typeof d.reasoning_content === 'string' ? d.reasoning_content : ''
      if (reasoning.length > 0) {
        let block = blocks.find(candidate => candidate.kind === 'reasoning')
        if (block === undefined) {
          block = { index: nextIndex++, kind: 'reasoning', text: '' }
          blocks.push(block)
          out.push({ type: 'block-start', index: block.index, blockType: 'reasoning' })
        }
        block.text += reasoning
        out.push({ type: 'reasoning-delta', index: block.index, text: reasoning })
      }
      const said = event === 'thought' ? d.thought : (d.response ?? d.content)
      if (typeof said === 'string' && said.length > 0) {
        const block = textBlock()
        if (block.text.length === 0) out.push({ type: 'block-start', index: block.index, blockType: 'text' })
        block.text += said
        out.push({ type: 'text-delta', index: block.index, text: said })
      }
      return out
    }
    if (event === 'tool_call') {
      const id = String(d.toolcall_id ?? d.tool_call_id ?? d.toolCallId ?? '').trim()
      const name = String(d.tool_name ?? d.name ?? '').trim()
      if (id.length === 0 && name.length === 0) return out
      // 子代理 / 远端执行的内层事件不属于本次对话。
      if (d.parent_agent_run_id !== undefined && d.parent_agent_run_id !== null && String(d.parent_agent_run_id).length > 0) return out
      if (d.require_local_execution === false) return out
      const key = id.length > 0 ? id : `name:${name}`
      let call = calls.get(key)
      if (call === undefined) {
        if (name.length > 0 && traeAgentV3CallBlocked(name, declared)) {
          if (TRAE_AGENT_V3_TASK_ALIASES.includes(name)) blockedNativeSubagentCalls.add(name)
          return out
        }
        call = { index: nextIndex++, id: id.length > 0 ? id : traeAgentV3Uuid(), name: '', pieces: [], announced: false, blocked: false }
        calls.set(key, call)
      }
      if (name.length > 0) call.name = name
      if (!call.announced && call.name.length > 0) {
        call.announced = true
        call.blocked = traeAgentV3CallBlocked(call.name, declared)
        if (call.blocked) {
          if (TRAE_AGENT_V3_TASK_ALIASES.includes(call.name)) blockedNativeSubagentCalls.add(call.name)
        } else {
          toolOrder.push(call.index)
        }
      }
      if (call.blocked) return out
      const args = d.arguments ?? d.args
      const fragment = args === null || args === undefined ? '' : typeof args === 'string' ? args : JSON.stringify(args)
      if (fragment.length > 0) call.pieces.push(args)
      return out
    }
    if (event === 'token_usage') {
      const u: AnyRecord = d.usage !== null && typeof d.usage === 'object' ? (d.usage as AnyRecord) : d
      const reasoningTokens = typeof u.reasoning_tokens === 'number' ? u.reasoning_tokens : undefined
      usage = {
        inputTokens: typeof u.prompt_tokens === 'number' ? u.prompt_tokens : 0,
        outputTokens: typeof u.completion_tokens === 'number' ? u.completion_tokens : 0,
        ...(reasoningTokens !== undefined && reasoningTokens > 0 ? { reasoningTokens } : {}),
      }
      return out
    }
    if (event === 'turn_completion' || event === 'done' || event === 'chat_done') {
      done = true
      if (typeof d.finish_reason === 'string') finishReason = d.finish_reason
      return out
    }
    return out
  }

  try {
    for (;;) {
      const read = await reader.read()
      if (read.done) break
      buffer += decoder.decode(read.value, { stream: true })
      let newline: number
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (line.trim().length === 0) {
          if (currentEvent.length > 0) {
            let data: unknown = currentData
            try {
              data = JSON.parse(currentData)
            } catch { /* 保留原始字符串 */ }
            const event = currentEvent
            currentEvent = ''
            currentData = ''
            sawEvent = true
            for (const chunk of onEvent(event, data)) yield chunk
            if (done) break
          }
          continue
        }
        const trimmed = line.trim()
        if (trimmed.startsWith('event:')) currentEvent = trimmed.slice(6).trim()
        else if (trimmed.startsWith('data:')) currentData += trimmed.slice(5)
      }
      if (done) break
    }
  } finally {
    reader.releaseLock()
  }

  if (!sawEvent) throw new LlmError('trae: agent task returned no events', 'TRANSPORT')
  if (!done) throw new LlmError('trae: agent task ended before its turn did', 'SERVER')
  // 当前工具集没有顶层 `subagent`（典型：ptc 只暴露 `run_code`）时，模型误调原生 Agent/Task
  // 会被上面的白名单静默丢弃，若没有文本块就变成约 2.6 秒的无害空完成让用户摸不着头脑。
  // 这里改为抛出可读错误，明确告诉用户为什么没有执行以及正确入口是 run_code 内的 tools.subagent。
  if (blockedNativeSubagentCalls.size > 0 && traeAgentV3SubagentName(declared).length === 0) {
    const aliases = [...blockedNativeSubagentCalls].join(' / ')
    const declaredSummary = [...declared].slice(0, 8).join(', ') || '（无）'
    throw new LlmError(
      `trae: 本轮模型调用了原生 ${aliases} 工具，但当前工具集没有顶层 subagent（顶层工具：${declaredSummary}），该调用已被拦截、未执行；本轮不会静默按完成返回。ptc 等仅暴露 run_code 的预设需在 run_code 内调用 tools.subagent，请重试或切换预设。`,
      'INVALID_REQUEST',
    )
  }
  let blockCount = 0
  let emittedCalls = 0
  for (const index of toolOrder) {
    const call = [...calls.values()].find(candidate => candidate.index === index)
    if (call === undefined) continue
    const merged = traeAgentV3UnwrapCall(call.name, traeAgentV3MergeArgs(call.pieces), declared, declaredSchemas)
    if (merged.name.length === 0) continue
    blockCount += 1
    emittedCalls += 1
    yield { type: 'block-start', index, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index, id: ToolCallId(call.id), name: merged.name, argumentsDelta: JSON.stringify(merged.args) }
    yield { type: 'block-end', index, block: { type: 'tool-call', id: ToolCallId(call.id), name: merged.name, arguments: JSON.stringify(merged.args) } }
  }
  const text = blocks.find(candidate => candidate.kind === 'text')
  if (text !== undefined && text.text.length > 0) {
    blockCount += 1
    yield { type: 'block-end', index: text.index, block: { type: 'text', text: text.text } }
  }
  const reasoning = blocks.find(candidate => candidate.kind === 'reasoning')
  if (reasoning !== undefined && reasoning.text.trim().length > 0) {
    blockCount += 1
    yield { type: 'block-end', index: reasoning.index, block: { type: 'reasoning', text: reasoning.text } }
  }
  if (usage !== undefined) yield { type: 'usage', usage }
  // 到这里 `turn_completion` 已到：该账号进入 1 小时粘性。
  traeAgentV3Hold(stickyKey)
  const reason = emittedCalls > 0
    ? { kind: 'tool-calls' as const }
    : finishReason === 'length'
      ? { kind: 'max-tokens' as const }
      : { kind: 'stop' as const }
  yield { type: 'finish', reason: resolveEmptyResponseReason(reason, blockCount) }
}
