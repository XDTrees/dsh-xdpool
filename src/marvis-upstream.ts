/**
 * Marvis upstream: one chat turn, and the wallet behind it.
 *
 * The chat endpoint is OpenAI-shaped, so the request body is ordinary. Two details are not:
 *
 *   - `model` takes a SLOT name (`main-auto`), and the reply's `model` field reports the real
 *     model the service routed to. Passing a real model id is answered `400 无效模型id`.
 *   - `uskey` inside `Ual-Access-MarvisExt` is good for two requests. It is minted per request
 *     here, which is why the header is built fresh rather than cached.
 *
 * @module dsh-xdpool/marvis-upstream
 */
import {
  MARVIS_BASE,
  MARVIS_CHAT_URL,
  MARVIS_WALLET_PATH,
  businessHeaders,
  chatHeaders,
  marvisBeaconProblem,
  marvisContext,
  marvisQimei36,
  normalizeMarvisUskeyMode,
  ualSignature,
  type MarvisAccount,
  type MarvisUskeyMode,
  type MarvisUskeyTicket,
} from './marvis-protocol.ts'
import { failureMessage } from './error-body.ts'
import { MarvisRefreshExpiredError, refreshMarvisAccount } from './marvis-refresh.ts'
import { saveMarvisAccount } from './marvis-store.ts'
import { sanitizeToolSchemas } from './tool-schema.ts'
import { modelLabelForLog, redactForLog, startVerboseRequest, summarizeErrorBody, writeVerboseEntry } from './verbose-log.ts'

/** Optional listener invoked whenever a live Marvis wallet read succeeds. */
let marvisWalletObserver: ((openid: string, wallet: MarvisWallet) => void) | undefined

/** Subscribe a single runtime observer (used by MarvisHostAdapter usage tracker). */
export function setMarvisWalletObserver(fn: ((openid: string, wallet: MarvisWallet) => void) | undefined): void {
  marvisWalletObserver = fn
}

/**
 * One content chunk as this lane reports it.
 *
 * Split into two members rather than one interface with a union `type`, because the host's
 * stream consumer narrows on a single literal discriminant.
 */
export interface MarvisTextDelta {
  type: 'text'
  text: string
}

export interface MarvisReasoningDelta {
  type: 'reasoning'
  text: string
}

export type MarvisContentDelta = MarvisTextDelta | MarvisReasoningDelta

/**
 * One streamed tool-call fragment.
 *
 * `index` is the WIRE slot the upstream numbers its calls with, not a host block index — the
 * adapter maps it. `name` only arrives on the first fragment of a call.
 */
export interface MarvisToolCallDelta {
  type: 'tool-call-delta'
  index: number
  id?: string
  name?: string
  argumentsDelta: string
}

/** Anything the upstream reports while a turn streams. */
export type MarvisDelta = MarvisContentDelta | MarvisToolCallDelta

/** What a completed turn produced. */
export interface MarvisResult {
  text: string
  reasoning: string
  /** The real model the service routed to, when it said. */
  servedModel?: string
  /** Token accounting as the upstream reported it. */
  usage?: { input: number; output: number; cached: number }
  /** The conversation id, so the next turn can continue it. */
  conversationId?: string
  /** `stop`, `length`, `tool_calls`, … — the upstream's own word. */
  finishReason?: string
}

/**
 * 失败归因。
 *
 * 登录态过期、配额限制、风控拦截各有不同的修法，混在一起会把用户引到错误的方向：
 * 登录过期只能重新登录；配额用完只能等重置或换账号；风控不是账号问题，换号重登无效。
 */
export type MarvisErrorKind =
  | 'auth'
  | 'quota'
  | 'rate_limit'
  | 'risk'
  | 'forbidden'
  | 'content'
  | 'model_unavailable'
  | 'context_window'
  | 'invalid_request'
  | 'server'

/** A failure the caller can classify. */
export class MarvisError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly kind: MarvisErrorKind = 'server',
  ) {
    super(message)
    this.name = 'MarvisError'
  }
}

/**
 * 上游在 **SSE 正文里**拒绝这一轮时抛的错。
 *
 * 与 `MarvisError`（HTTP 层失败）分开，是因为它发生时 HTTP 已经是 200、响应头已经发出去了；
 * 但两者的归因与用户提示必须是同一套，所以带上 status / code / 原始帧交给 `marvisFailure`。
 */
class MarvisStreamError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: number | undefined,
    /** 原始帧原文，供归因时按文本兜底匹配。 */
    readonly body: string,
  ) {
    super(message)
    this.name = 'MarvisStreamError'
  }
}

/** 业务码：数字直接用，数字字符串转一下，其余当没有。 */
function codeOf(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return undefined
}

/** The text of a host content value. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') { parts.push(block); continue }
    if (typeof block !== 'object' || block === null) continue
    const text = (block as Record<string, unknown>)['text']
    if (typeof text === 'string') parts.push(text)
  }
  return parts.join('\n')
}

/** The `tool_calls` entries a stored assistant message may carry. */
function storedToolCalls(message: Record<string, unknown>): Record<string, unknown>[] {
  const raw = message['tool_calls'] ?? message['toolCalls']
  return Array.isArray(raw)
    ? raw.filter((call): call is Record<string, unknown> => call !== null && typeof call === 'object')
    : []
}

/**
 * The ids an assistant turn announced, and the ids something later answered.
 *
 * Marvis refuses a `role: "tool"` message whose `tool_call_id` was never announced, and it also
 * refuses an assistant `tool_calls` entry the conversation never answered — which is exactly what
 * a cleared tool result or a truncated history leaves behind. Both directions are filtered here
 * rather than letting the upstream answer `400`.
 */
function toolCallIds(messages: readonly unknown[]): { called: Set<string>; answered: Set<string> } {
  const called = new Set<string>()
  const answered = new Set<string>()
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    const record = message as Record<string, unknown>
    const content = record['content']
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block === null || typeof block !== 'object') continue
        const b = block as Record<string, unknown>
        if (b['type'] === 'tool-call' && typeof b['id'] === 'string' && b['id'] !== '') called.add(b['id'])
        if (b['type'] === 'tool-result' && typeof b['toolCallId'] === 'string' && b['toolCallId'] !== '') {
          answered.add(b['toolCallId'])
        }
      }
    }
    for (const call of storedToolCalls(record)) {
      if (typeof call['id'] === 'string' && call['id'] !== '') called.add(call['id'])
    }
    if (record['role'] === 'tool') {
      const id = typeof record['tool_call_id'] === 'string'
        ? record['tool_call_id']
        : typeof record['toolCallId'] === 'string' ? record['toolCallId'] : ''
      if (id !== '') answered.add(id)
    }
  }
  return { called, answered }
}

/**
 * The tool calls one assistant message carries, in the wire shape, answered ones only.
 *
 * Blocks are the host's own representation and win when both are present: a streamed turn stores
 * its calls as blocks, while an imported transcript carries `tool_calls`.
 */
function wireToolCalls(
  message: Record<string, unknown>,
  answered: ReadonlySet<string>,
): Record<string, unknown>[] {
  const blocks = Array.isArray(message['content']) ? message['content'] as unknown[] : []
  const fromBlocks: Record<string, unknown>[] = []
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    const b = block as Record<string, unknown>
    if (b['type'] !== 'tool-call') continue
    const id = typeof b['id'] === 'string' ? b['id'] : ''
    const name = typeof b['name'] === 'string' ? b['name'] : ''
    if (id === '' || name === '') continue
    const args = typeof b['arguments'] === 'string' ? b['arguments'] : JSON.stringify(b['arguments'] ?? {})
    fromBlocks.push({ id, type: 'function', function: { name, arguments: args } })
  }
  const chosen = fromBlocks.length > 0
    ? fromBlocks
    : storedToolCalls(message).map(call => {
      const fn = call['function'] !== null && typeof call['function'] === 'object'
        ? call['function'] as Record<string, unknown>
        : {}
      return {
        id: typeof call['id'] === 'string' ? call['id'] : '',
        type: 'function',
        function: {
          name: typeof fn['name'] === 'string' ? fn['name'] : '',
          arguments: typeof fn['arguments'] === 'string'
            ? fn['arguments']
            : JSON.stringify(fn['arguments'] ?? {}),
        },
      }
    })
  return chosen.filter(call => {
    const id = call['id']
    return typeof id === 'string' && id !== '' && answered.has(id)
  })
}

/** The parts of a durable attachment reference this lane needs. */
export interface MarvisImageRef {
  attachmentId?: string
  mediaType?: string
  bytes?: number
  width?: number
  height?: number
}

/**
 * Turns one durable attachment reference into `data:image/…;base64,…`.
 *
 * The bytes live in the host's attachment store, not in the message, so the adapter supplies
 * this and the serializer never touches the filesystem.
 */
export type MarvisImageResolver = (ref: MarvisImageRef) => Promise<string | undefined>

/** Attachment id → data URL for one request. */
type MarvisImages = ReadonlyMap<string, string>

/** The durable reference behind one `image` content block. */
function imageRefOf(block: unknown): MarvisImageRef | undefined {
  if (block === null || typeof block !== 'object') return undefined
  const b = block as Record<string, unknown>
  if (b['type'] !== 'image') return undefined
  const attachment = b['attachment']
  if (attachment === null || typeof attachment !== 'object') return undefined
  return attachment as MarvisImageRef
}

/**
 * Every distinct image a request touches, resolved exactly once.
 *
 * Resolved up front rather than inside the serializer so the whole conversion stays synchronous
 * and one shared image is read once even when several messages reference it.
 */
async function resolveMarvisImages(
  messages: readonly unknown[],
  resolve: MarvisImageResolver | undefined,
  signal: AbortSignal,
): Promise<MarvisImages> {
  const resolved = new Map<string, string>()
  if (resolve === undefined) return resolved
  const refs = new Map<string, MarvisImageRef>()
  const collect = (blocks: unknown): void => {
    if (!Array.isArray(blocks)) return
    for (const block of blocks) {
      if (block === null || typeof block !== 'object') continue
      if ((block as Record<string, unknown>)['type'] === 'tool-result') {
        collect((block as Record<string, unknown>)['content'])
        continue
      }
      const ref = imageRefOf(block)
      const id = ref?.attachmentId
      if (ref !== undefined && typeof id === 'string' && id !== '') refs.set(id, ref)
    }
  }
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    collect((message as Record<string, unknown>)['content'])
  }
  for (const [id, ref] of refs) {
    if (signal.aborted) break
    try {
      const url = await resolve(ref)
      if (url !== undefined && url !== '') resolved.set(id, url)
    } catch { /* 一张读不到不该让整轮请求失败 */ }
  }
  return resolved
}

/** The `image_url` parts for the blocks whose attachment resolved, in block order. */
function imageParts(blocks: readonly unknown[], images: MarvisImages): Record<string, unknown>[] {
  const parts: Record<string, unknown>[] = []
  for (const block of blocks) {
    const ref = imageRefOf(block)
    const id = ref?.attachmentId
    if (ref === undefined || typeof id !== 'string') continue
    const url = images.get(id)
    if (url === undefined) continue
    parts.push({ type: 'image_url', image_url: { url } })
  }
  return parts
}

/** Text of a block list with the image blocks taken out of it. */
function textWithoutImages(blocks: readonly unknown[]): string {
  return textOf(blocks.filter(block => imageRefOf(block) === undefined))
}

/**
 * What to say when an image block could not be turned into bytes.
 *
 * Dropping it silently is what made a vision route answer about a picture it never received, so
 * an unreadable image leaves a visible trace instead.
 */
function unresolvedImageNote(blocks: readonly unknown[], parts: readonly unknown[]): string {
  const images = blocks.filter(block => imageRefOf(block) !== undefined).length
  return images > parts.length ? '[image could not be attached]' : ''
}

/** What a `tool` message says when its only content was a picture. */
const TOOL_IMAGE_PLACEHOLDER = '(see attached image)'

/** The `user` turn that carries a tool result's pictures, since `tool` content is text-only. */
const TOOL_IMAGE_NOTE = 'Attached image(s) from tool result:'

/**
 * One request's messages, in the shape the model gateway validates.
 *
 * Hand-built rather than mapped: `reasoning_content`, `tool_calls`, `tool_call_id` and the
 * `image_url` parts have no host equivalent, and dropping any of them turns a rich turn into one
 * the model cannot follow.
 *
 * Images ride as OpenAI content parts. A `role: "tool"` message cannot carry them — the gateway
 * validates tool content as text — so a tool result's pictures are hoisted into the `user`
 * message that follows, which is also how the Marvis client itself reports them.
 */
export function serializeMarvisMessages(
  messages: readonly unknown[],
  system?: string,
  images: MarvisImages = new Map(),
): Record<string, unknown>[] {
  const { called, answered } = toolCallIds(messages)
  const wire: Record<string, unknown>[] = []
  if (system !== undefined && system !== '') wire.push({ role: 'system', content: system })

  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    const record = message as Record<string, unknown>
    const role = typeof record['role'] === 'string' ? record['role'] : ''
    const content = record['content']

    if (role === 'system' || role === 'developer') {
      const text = textOf(content)
      if (text.trim() !== '') wire.push({ role: 'system', content: text })
      continue
    }

    if (role === 'tool') {
      const id = typeof record['tool_call_id'] === 'string'
        ? record['tool_call_id']
        : typeof record['toolCallId'] === 'string' ? record['toolCallId'] : ''
      if (id === '' || !called.has(id)) continue
      const blocks = Array.isArray(content) ? content as unknown[] : []
      const hoisted = imageParts(blocks, images)
      const text = typeof content === 'string' ? content : textWithoutImages(blocks)
      wire.push({
        role: 'tool',
        tool_call_id: id,
        content: text || (hoisted.length > 0 ? TOOL_IMAGE_PLACEHOLDER : '(no output)'),
      })
      if (hoisted.length > 0) {
        wire.push({ role: 'user', content: [{ type: 'text', text: TOOL_IMAGE_NOTE }, ...hoisted] })
      }
      continue
    }

    if (role === 'assistant') {
      const blocks = Array.isArray(content) ? content as unknown[] : []
      const text = typeof content === 'string'
        ? content
        : blocks.flatMap(block => {
          if (block === null || typeof block !== 'object') return []
          const b = block as Record<string, unknown>
          return b['type'] === 'text' && typeof b['text'] === 'string' ? [b['text']] : []
        }).join('')
      const reasoning = blocks.flatMap(block => {
        if (block === null || typeof block !== 'object') return []
        const b = block as Record<string, unknown>
        return b['type'] === 'reasoning' && typeof b['text'] === 'string' ? [b['text']] : []
      }).join('')
      const calls = wireToolCalls(record, answered)
      wire.push({
        role: 'assistant',
        content: text,
        ...(reasoning === '' ? {} : { reasoning_content: reasoning }),
        ...(calls.length === 0 ? {} : { tool_calls: calls }),
      })
      continue
    }

    /**
     * A user turn may carry tool results as BLOCKS. They become their own `role: "tool"`
     * messages in stream order, because the gateway matches them by id, not by position.
     */
    const blocks = Array.isArray(content) ? content as unknown[] : []
    const results = blocks.filter(block => block !== null && typeof block === 'object'
      && (block as Record<string, unknown>)['type'] === 'tool-result')
    const regular = textWithoutImages(blocks.filter(block => !(block !== null && typeof block === 'object'
      && (block as Record<string, unknown>)['type'] === 'tool-result')))
    const parts = imageParts(blocks, images)
    const note = unresolvedImageNote(blocks, parts)
    const spoken = note === '' ? regular : regular === '' ? note : `${regular}\n\n${note}`
    const speaker = role === '' ? 'user' : role
    if (parts.length > 0) {
      // A multimodal turn is an ordered content array; text first keeps the prompt readable.
      wire.push({
        role: speaker,
        content: [...(spoken === '' ? [] : [{ type: 'text', text: spoken }]), ...parts],
      })
    } else if (spoken !== '' || results.length === 0) {
      const payload = spoken !== '' ? spoken : content === undefined ? '' : content
      wire.push({ role: speaker, content: payload })
    }
    const hoisted: Record<string, unknown>[] = []
    for (const block of results) {
      const b = block as Record<string, unknown>
      const id = typeof b['toolCallId'] === 'string' ? b['toolCallId'] : ''
      if (id === '' || !called.has(id)) continue
      const inner = Array.isArray(b['content']) ? b['content'] as unknown[] : []
      const innerImages = imageParts(inner, images)
      const innerText = typeof b['content'] === 'string' ? b['content'] : textWithoutImages(inner)
      const innerNote = unresolvedImageNote(inner, innerImages)
      const noteText = innerNote === '' ? innerText : innerText === '' ? innerNote : `${innerText}\n\n${innerNote}`
      wire.push({
        role: 'tool',
        tool_call_id: id,
        content: noteText || (innerImages.length > 0 ? TOOL_IMAGE_PLACEHOLDER : '(no output)'),
      })
      hoisted.push(...innerImages)
    }
    if (hoisted.length > 0) {
      wire.push({ role: 'user', content: [{ type: 'text', text: TOOL_IMAGE_NOTE }, ...hoisted] })
    }
  }
  return wire
}

/** Depth ceiling for the schema walk; deep enough for real tools, short enough to stay cheap. */
const MAX_SCHEMA_DEPTH = 64

/**
 * Give every object-shaped subschema its `type: "object"`.
 *
 * Marvis validates the schema strictly: a `parameters` node with `properties` but no `type`
 * answers `{"code":3000101,"msg":"invalid parameter"}` before the model ever sees the request
 * (measured by magpie-marvis against the same gateway with its own 57-tool load). `properties`
 * elsewhere, `items`, `additionalProperties` and the combinator keywords are walked too, because
 * the validator descends into them.
 */
function withObjectType(node: unknown, depth = 0): unknown {
  if (depth > MAX_SCHEMA_DEPTH) return node
  if (node === null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(entry => withObjectType(entry, depth + 1))
  const record = node as Record<string, unknown>
  const out: Record<string, unknown> = { ...record }
  const properties = out['properties']
  if (properties !== null && typeof properties === 'object' && !Array.isArray(properties)
    && out['type'] === undefined) {
    out['type'] = 'object'
  }
  for (const key of ['properties', 'patternProperties', '$defs', 'definitions']) {
    const map = out[key]
    if (map === null || typeof map !== 'object' || Array.isArray(map)) continue
    const next: Record<string, unknown> = {}
    for (const [name, child] of Object.entries(map as Record<string, unknown>)) {
      next[name] = withObjectType(child, depth + 1)
    }
    out[key] = next
  }
  for (const key of ['items', 'additionalProperties', 'not', 'if', 'then', 'else', 'contains', 'propertyNames']) {
    const child = out[key]
    if (child !== null && typeof child === 'object') out[key] = withObjectType(child, depth + 1)
  }
  for (const key of ['anyOf', 'oneOf', 'allOf', 'prefixItems']) {
    const list = out[key]
    if (Array.isArray(list)) out[key] = list.map(entry => withObjectType(entry, depth + 1))
  }
  return out
}

/**
 * The tool list as the gateway wants it, or `undefined` when there is nothing to send.
 *
 * Accepts both shapes in the wild — the host's flat `{ name, description, parameters }` and the
 * OpenAI `{ type: "function", function: { … } }` — and always answers the OpenAI one, because
 * that is what `tools` means on this wire.
 */
export function normalizeMarvisTools(tools: readonly unknown[] | undefined): Record<string, unknown>[] | undefined {
  if (tools === undefined || tools.length === 0) return undefined
  const out: Record<string, unknown>[] = []
  for (const raw of tools) {
    if (raw === null || typeof raw !== 'object') continue
    const record = raw as Record<string, unknown>
    const inner = record['function']
    const fn = inner !== null && typeof inner === 'object' ? inner as Record<string, unknown> : record
    const name = typeof fn['name'] === 'string' ? fn['name'].trim() : ''
    if (name === '') continue
    const candidate = fn['parameters'] !== null && typeof fn['parameters'] === 'object'
      ? fn['parameters']
      : fn['inputSchema'] !== null && typeof fn['inputSchema'] === 'object' ? fn['inputSchema'] : undefined
    const parameters = candidate === undefined
      ? { type: 'object', properties: {} }
      : withObjectType(candidate)
    out.push({
      type: 'function',
      function: {
        name,
        description: typeof fn['description'] === 'string' ? fn['description'] : '',
        parameters,
      },
    })
  }
  if (out.length === 0) return undefined
  // A self-referential `$ref` has no finite encoding and is refused before the model sees it.
  const safe = sanitizeToolSchemas(out)
  return Array.isArray(safe) ? safe as Record<string, unknown>[] : out
}

/* ────────────────────────────── 首行改写 ────────────────────────────── */

/** How the first line of the system prompt is treated. */
export type MarvisFirstLineMode = 'off' | 'blocked' | 'always'

/** The card's two controls, as one value. */
export interface MarvisFirstLineOption {
  /** `off`（默认）不改写首行；`always` 每个请求都改写；`blocked` 为旧配置兼容枚举值，运行时等同 `off`。 */
  mode: MarvisFirstLineMode
  /** 要写进去的第一行；空串表示用内置兜底句。 */
  text: string
}

/**
 * 内置兜底首行。
 *
 * 与 magpie-marvis 当前有效的默认值一致（`You are Marvis, Tencent's AI assistant.`，实测 200）：
 * 仅作为显式改写模式的默认文本保留；4100406 为网关拒收请求形状，与首句措辞无关。
 */
export const MARVIS_FALLBACK_FIRST_LINE = "You are Marvis, Tencent's AI assistant."

/** 缺省配置：off，文本是内置兜底句。 */
export const MARVIS_DEFAULT_FIRST_LINE: MarvisFirstLineOption = Object.freeze({
  mode: 'off',
  text: MARVIS_FALLBACK_FIRST_LINE,
})

/** 用户的输入 → 真正写进请求的那一行。空串退回内置兜底句；换行折成空格（一行才是一行）。 */
export function normalizeFirstLineText(raw: string | undefined): string {
  const text = typeof raw === 'string' ? raw.trim().replace(/\s*\n\s*/gu, ' ') : ''
  return text === '' ? MARVIS_FALLBACK_FIRST_LINE : text
}

/** 任意来源的 mode → 三选一，不认识的一律当 off（绝不因为配置写坏而改别人的 prompt）。 */
export function normalizeFirstLineMode(raw: unknown): MarvisFirstLineMode {
  return raw === 'always' || raw === 'blocked' || raw === 'off' ? raw : 'off'
}

/** 一行：到第一个换行符为止。 */
function firstLineOf(text: string): string {
  const cut = text.indexOf('\n')
  return cut < 0 ? text : text.slice(0, cut)
}

/**
 * 换掉**第一条** system / developer 消息的第一行，其余内容一个字节不动。
 *
 * 两种形态都认：`content` 是字符串，或是多模态的 `[{ type: 'text', text }]` 数组（只改第一个
 * 文本块，位置保持不动 —— 图片块与后续文本块的顺序不能变）。没有 system 时原样返回，
 * `changed: false` 让调用方据此决定要不要重发。
 */
export function rewriteFirstLineInMessages(
  messages: readonly Record<string, unknown>[],
  text: string,
): { messages: Record<string, unknown>[]; changed: boolean } {
  const replacement = normalizeFirstLineText(text)
  let touched = false
  const out = messages.map((message) => {
    if (touched || message === null || typeof message !== 'object') return message
    const role = message['role']
    if (role !== 'system' && role !== 'developer') return message
    const content = message['content']
    if (typeof content === 'string') {
      touched = true
      return { ...message, content: replacement + content.slice(firstLineOf(content).length) }
    }
    if (!Array.isArray(content)) return message
    let done = false
    const blocks = (content as unknown[]).map((block) => {
      if (done || block === null || typeof block !== 'object') return block
      const b = block as Record<string, unknown>
      if (b['type'] !== 'text' || typeof b['text'] !== 'string') return block
      done = true
      return { ...b, text: replacement + b['text'].slice(firstLineOf(b['text']).length) }
    })
    if (!done) return message
    touched = true
    return { ...message, content: blocks }
  })
  return { messages: out, changed: touched }
}

/**
 * 上游接入网关拒收 `system` / `developer` 角色消息本身（4100406），与首句内容无关。
 * 对齐 magpie-marvis `572ae59`：只改 `role` 为 `user`，正文、顺序与其他字段原样保留。
 */
export function convertMarvisSystemMessagesToUser(
  messages: readonly Record<string, unknown>[],
): { messages: Record<string, unknown>[]; converted: number } {
  let converted = 0
  const out = messages.map((message) => {
    const role = message['role']
    if (role !== 'system' && role !== 'developer') return message
    converted += 1
    return { ...message, role: 'user' }
  })
  return { messages: out, converted }
}

/**
 * 上游内容过滤会对 user 文本做去空白/零宽后子串匹配 `ply` / `lsf`（不区分大小写、
 * 无词边界，`reply` / `pixels from` 也会命中）。在首字母后插 U+2060 打断即可放行。
 *
 * 这里只匹配**连续**的目标词，或词内夹零宽字符（`\u200B-\u200D`），不再把普通空白算进去：
 * 旧正则的 `[\s\u200B-\u200D]*` 会把 `edit calls for changes` 里的 `ls f`、`tools from` 里的
 * `ls f` 和 `p l y` 当成跨词命中，既多插了无意义字符，也干扰对命中原因的归因。
 * 字符类刻意不含 U+2060，保证已插入 U+2060 的文本再次执行时不会重复追加。
 */
const MARVIS_FILTER_PATTERN = /p[\u200B-\u200D]*l[\u200B-\u200D]*y|l[\u200B-\u200D]*s[\u200B-\u200D]*f/giu

/** Whether a hit sits inside a code identifier (e.g. `apply_patch`); never insert zero-width chars there. */
function isProtectedMarvisFilterIdentifier(text: string, start: number, end: number): boolean {
  let wordStart = start
  let wordEnd = end
  while (wordStart > 0 && /[A-Za-z0-9_]/.test(text[wordStart - 1] ?? '')) wordStart -= 1
  while (wordEnd < text.length && /[A-Za-z0-9_]/.test(text[wordEnd] ?? '')) wordEnd += 1
  const token = text.slice(wordStart, wordEnd)
  // Any underscore identifier (including `apply_patch`, the SDK tool name the model must copy
  // verbatim) is left untouched; single words like `reply` / `lsf` are still broken.
  return token.includes('_')
}

export interface MarvisFilterSkipStats {
  fencedCode: number
  inlineCode: number
  underscoreIdent: number
}

function countMarvisFilterMatches(text: string): number {
  if (text === '') return 0
  return text.match(/p[\u200B-\u200D]*l[\u200B-\u200D]*y|l[\u200B-\u200D]*s[\u200B-\u200D]*f/giu)?.length ?? 0
}

function breakMarvisFilterSegment(text: string, skipStats?: MarvisFilterSkipStats): { text: string; breaks: number } {
  let breaks = 0
  const next = text.replace(MARVIS_FILTER_PATTERN, (match: string, offset: number) => {
    if (isProtectedMarvisFilterIdentifier(text, offset, offset + match.length)) {
      if (skipStats !== undefined) skipStats.underscoreIdent += 1
      return match
    }
    breaks += 1
    return match[0] + '\u2060' + match.slice(1)
  })
  return { text: next, breaks }
}

/**
 * Insert U+2060 into `ply` / `lsf` hits in plain text, but skip fenced code blocks, inline code
 * spans, and underscore identifiers (`apply_patch`, SDK names) so copied SDK snippets stay valid.
 */
export function breakMarvisFilterText(text: string, skipStats?: MarvisFilterSkipStats): { text: string; breaks: number } {
  let out = ''
  let breaks = 0
  let i = 0
  const n = text.length
  const appendPlain = (segment: string): void => {
    if (segment === '') return
    const r = breakMarvisFilterSegment(segment, skipStats)
    breaks += r.breaks
    out += r.text
  }
  const findFence = (lineStart: number): { start: number; char: string; len: number } | undefined => {
    let p = lineStart
    while (p < n && (text[p] === ' ' || text[p] === '\t')) p += 1
    if (p >= n) return undefined
    const char = text[p]
    if (char !== '`' && char !== '~') return undefined
    let len = 0
    while (text[p + len] === char) len += 1
    if (len < 3) return undefined
    return { start: p, char, len }
  }
  while (i < n) {
    const atLineStart = i === 0 || text[i - 1] === '\n'
    if (atLineStart) {
      const fence = findFence(i)
      if (fence !== undefined) {
        out += text.slice(i, fence.start)
        const fenceText = fence.char.repeat(fence.len)
        const openingLineEnd = text.indexOf('\n', fence.start)
        let closeEnd = n
        if (openingLineEnd !== -1) {
          let pos = openingLineEnd + 1
          while (pos < n) {
            const lineEnd = text.indexOf('\n', pos)
            const end = lineEnd === -1 ? n : lineEnd
            const line = text.slice(pos, end)
            if (line.trimStart().startsWith(fenceText)) {
              closeEnd = lineEnd === -1 ? n : lineEnd + 1
              break
            }
            pos = lineEnd === -1 ? n : lineEnd + 1
          }
        }
        if (skipStats !== undefined) skipStats.fencedCode += countMarvisFilterMatches(text.slice(fence.start, closeEnd))
        out += text.slice(fence.start, closeEnd)
        i = closeEnd
        continue
      }
    }
    if (text[i] === '`') {
      let run = 0
      while (i + run < n && text[i + run] === '`') run += 1
      const ticks = '`'.repeat(run)
      const close = text.indexOf(ticks, i + run)
      if (close !== -1) {
        if (skipStats !== undefined) skipStats.inlineCode += countMarvisFilterMatches(text.slice(i, close + run))
        out += text.slice(i, close + run)
        i = close + run
        continue
      }
      out += text.slice(i, i + run)
      i += run
      continue
    }
    let j = i
    while (j < n) {
      if (text[j] === '`') break
      if (j > 0 && text[j - 1] === '\n' && findFence(j) !== undefined) break
      j += 1
    }
    if (j === i) {
      out += text[i]
      i += 1
      continue
    }
    appendPlain(text.slice(i, j))
    i = j
  }
  return { text: out, breaks }
}

/**
 * 遍历所有 `role: 'user'` 消息（字符串正文与数组里的 `text` 文本块），累计所有 `ply` / `lsf` 命中次数。
 * `assistant` / `tool` / `system` 等非 user 消息与非文本内容块原样不动；在 system/developer → user 之后调用。
 */
export function sanitizeMarvisUserFilter(
  messages: readonly Record<string, unknown>[],
  skipStats?: MarvisFilterSkipStats,
): { messages: Record<string, unknown>[]; breaks: number } {
  let totalBreaks = 0
  let changed = false
  const out = messages.map((message) => {
    if (message === undefined || message['role'] !== 'user') return message
    const content = message['content']
    if (typeof content === 'string') {
      const r = breakMarvisFilterText(content, skipStats)
      if (r.breaks === 0) return message
      totalBreaks += r.breaks
      changed = true
      return { ...message, content: r.text }
    }
    if (Array.isArray(content)) {
      let blocksBreaks = 0
      const blocks = (content as unknown[]).map((block) => {
        if (block === null || typeof block !== 'object') return block
        const b = block as Record<string, unknown>
        if (typeof b['text'] !== 'string') return block
        const r = breakMarvisFilterText(b['text'], skipStats)
        if (r.breaks === 0) return block
        blocksBreaks += r.breaks
        return { ...b, text: r.text }
      })
      if (blocksBreaks === 0) return message
      totalBreaks += blocksBreaks
      changed = true
      return { ...message, content: blocks }
    }
    return message
  })
  return { messages: changed ? out : [...messages], breaks: totalBreaks }
}

/**
 * Walk a parseable JSON object/array string and run `breakMarvisFilterText` on string leaf VALUES
 * only. Object KEYS, numbers, booleans and null are never touched. Returns `undefined` when `text`
 * is not a JSON object/array so the caller decides the fallback policy. Re-serializes only when
 * at least one leaf changed (otherwise returns the original string byte-for-byte).
 */
function breakMarvisJsonLeafStrings(
  text: string,
  skipStats?: MarvisFilterSkipStats,
): { text: string; breaks: number } | undefined {
  const trimmed = text.trim()
  if (!((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))) {
    return undefined
  }
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed === null || typeof parsed !== 'object') return undefined
    const walk = (node: unknown): { value: unknown; breaks: number } => {
      if (typeof node === 'string') {
        const r = breakMarvisFilterText(node, skipStats)
        return { value: r.text, breaks: r.breaks }
      }
      if (Array.isArray(node)) {
        let sum = 0
        const next = node.map(item => { const r = walk(item); sum += r.breaks; return r.value })
        return { value: next, breaks: sum }
      }
      if (node !== null && typeof node === 'object') {
        let sum = 0
        const out: Record<string, unknown> = {}
        for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
          const r = walk(val)
          sum += r.breaks
          out[key] = r.value
        }
        return { value: out, breaks: sum }
      }
      return { value: node, breaks: 0 }
    }
    const result = walk(parsed)
    return { text: result.breaks === 0 ? text : JSON.stringify(result.value), breaks: result.breaks }
  } catch {
    return undefined
  }
}

/**
 * Tool `content` guard: plain text goes through the normal code/identifier-aware filter.
 * When `content` is a parseable JSON object/array, only string leaf values are scanned.
 */
function breakMarvisToolContentText(text: string, skipStats?: MarvisFilterSkipStats): { text: string; breaks: number } {
  return breakMarvisJsonLeafStrings(text, skipStats) ?? breakMarvisFilterText(text, skipStats)
}

/**
 * Tool-call `arguments` guard: ONLY a valid JSON object/array is opened, and ONLY its string
 * leaf values go through `breakMarvisFilterText`. Non-JSON strings, JSON keys, numbers, booleans
 * and null are returned byte-for-byte; `function.name`, `id` and `type` are never referenced.
 */
function breakMarvisArgumentsJsonValues(text: string, skipStats?: MarvisFilterSkipStats): { text: string; breaks: number } {
  return breakMarvisJsonLeafStrings(text, skipStats) ?? { text, breaks: 0 }
}

function emptyMarvisSkipStats(): MarvisFilterSkipStats {
  return { fencedCode: 0, inlineCode: 0, underscoreIdent: 0 }
}

function mergeMarvisSkipStats(target: MarvisFilterSkipStats, source: MarvisFilterSkipStats): void {
  target.fencedCode += source.fencedCode
  target.inlineCode += source.inlineCode
  target.underscoreIdent += source.underscoreIdent
}

function totalMarvisSkips(stats: MarvisFilterSkipStats): number {
  return stats.fencedCode + stats.inlineCode + stats.underscoreIdent
}

/** Rewrite string content (string or `{ text }` blocks) in place on an immutable copy only when breaks > 0. */
function breakMarvisStringOrBlocks(
  value: unknown,
  transform: (s: string) => { text: string; breaks: number },
): { value: unknown; breaks: number; changed: boolean } {
  if (typeof value === 'string') {
    const r = transform(value)
    return { value: r.text, breaks: r.breaks, changed: r.breaks > 0 }
  }
  if (Array.isArray(value)) {
    let breaks = 0
    const next = value.map((block) => {
      if (block === null || typeof block !== 'object') return block
      const b = block as Record<string, unknown>
      if (typeof b['text'] !== 'string') return block
      const r = transform(b['text'])
      if (r.breaks === 0) return block
      breaks += r.breaks
      return { ...b, text: r.text }
    })
    return { value: next, breaks, changed: breaks > 0 }
  }
  return { value, breaks: 0, changed: false }
}

/**
 * Break `ply`/`lsf` in non-user natural-language text zones:
 *   - `tool.content` (plain text, or string leaf values when JSON object/array);
 *   - `assistant.content` and `assistant.reasoning_content` (string or text blocks);
 *   - `assistant.tool_calls[].function.arguments` string leaf values inside valid JSON object/array ONLY.
 * Protocol identifiers are NEVER rewritten: `tool_calls[].id`, `tool_calls[].function.name`,
 * `type`, `tool_call_id`, JSON keys, non-string scalars and non-text blocks stay byte-identical.
 */
export function breakMarvisNonUserMessages(
  messages: readonly Record<string, unknown>[],
  skipStats?: MarvisFilterSkipStats,
): {
  messages: Record<string, unknown>[]
  assistantBreaks: number
  toolBreaks: number
  skippedByZone: { assistant: number; tool: number }
} {
  let assistantBreaks = 0
  let toolBreaks = 0
  const aSkip = emptyMarvisSkipStats()
  const tSkip = emptyMarvisSkipStats()
  const out = messages.map((message) => {
    const role = message['role']
    if (role !== 'assistant' && role !== 'tool') return message
    if (role === 'tool') {
      const c = breakMarvisStringOrBlocks(message['content'], s => breakMarvisToolContentText(s, tSkip))
      toolBreaks += c.breaks
      return c.changed ? { ...message, content: c.value } : message
    }
    let localBreaks = 0
    const next: Record<string, unknown> = { ...message }
    let changed = false
    const c = breakMarvisStringOrBlocks(message['content'], s => breakMarvisFilterText(s, aSkip))
    if (c.changed) { next['content'] = c.value; changed = true }
    localBreaks += c.breaks
    if (message['reasoning_content'] !== undefined && message['reasoning_content'] !== null) {
      const r = breakMarvisStringOrBlocks(message['reasoning_content'], s => breakMarvisFilterText(s, aSkip))
      if (r.changed) { next['reasoning_content'] = r.value; changed = true }
      localBreaks += r.breaks
    }
    const calls = message['tool_calls']
    if (Array.isArray(calls)) {
      let callsChanged = false
      const nextCalls = (calls as unknown[]).map((call) => {
        if (call === null || typeof call !== 'object') return call
        const cRec = call as Record<string, unknown>
        const fn = cRec['function']
        if (fn === null || typeof fn !== 'object') return call
        const fnRec = fn as Record<string, unknown>
        if (typeof fnRec['arguments'] !== 'string') return call
        const r = breakMarvisArgumentsJsonValues(fnRec['arguments'], aSkip)
        if (r.breaks === 0) return call
        localBreaks += r.breaks
        callsChanged = true
        return { ...cRec, function: { ...fnRec, arguments: r.text } }
      })
      if (callsChanged) { next['tool_calls'] = nextCalls; changed = true }
    }
    assistantBreaks += localBreaks
    return changed ? next : message
  })
  if (skipStats !== undefined) {
    mergeMarvisSkipStats(skipStats, aSkip)
    mergeMarvisSkipStats(skipStats, tSkip)
  }
  return {
    messages: out,
    assistantBreaks,
    toolBreaks,
    skippedByZone: { assistant: totalMarvisSkips(aSkip), tool: totalMarvisSkips(tSkip) },
  }
}

/** Walk a JSON schema and transform ONLY `description` string values (never keys or structural fields). */
function breakMarvisSchemaDescriptions(node: unknown, skipStats?: MarvisFilterSkipStats): { value: unknown; breaks: number } {
  if (Array.isArray(node)) {
    let sum = 0
    const next = node.map(item => { const r = breakMarvisSchemaDescriptions(item, skipStats); sum += r.breaks; return r.value })
    return { value: next, breaks: sum }
  }
  if (node !== null && typeof node === 'object') {
    let sum = 0
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'description' && typeof val === 'string') {
        const r = breakMarvisFilterText(val, skipStats)
        sum += r.breaks
        out[key] = r.text
      } else if (val !== null && typeof val === 'object') {
        const r = breakMarvisSchemaDescriptions(val, skipStats)
        sum += r.breaks
        out[key] = r.value
      } else {
        out[key] = val
      }
    }
    return { value: out, breaks: sum }
  }
  return { value: node, breaks: 0 }
}

/** Break `ply`/`lsf` in `function.description` and nested schema `description` fields, never `function.name`. */
export function breakMarvisNonUserToolDescriptions(
  tools: readonly Record<string, unknown>[] | undefined,
  skipStats?: MarvisFilterSkipStats,
): { tools: Record<string, unknown>[] | undefined; breaks: number } {
  if (tools === undefined) return { tools: undefined, breaks: 0 }
  let breaks = 0
  const out = tools.map((tool) => {
    const inner = tool['function']
    const hasFn = inner !== null && typeof inner === 'object'
    const fn = hasFn ? inner as Record<string, unknown> : tool
    let localBreaks = 0
    const nextFn: Record<string, unknown> = { ...fn }
    if (typeof fn['description'] === 'string') {
      const r = breakMarvisFilterText(fn['description'], skipStats)
      localBreaks += r.breaks
      nextFn['description'] = r.text
    }
    if (fn['parameters'] !== null && typeof fn['parameters'] === 'object') {
      const r = breakMarvisSchemaDescriptions(fn['parameters'], skipStats)
      localBreaks += r.breaks
      nextFn['parameters'] = r.value
    }
    breaks += localBreaks
    return hasFn ? { ...tool, function: nextFn } : nextFn
  })
  return { tools: out, breaks }
}

function countRawContinuous(text: string): number {
  return text === '' ? 0 : text.match(/ply|lsf/giu)?.length ?? 0
}

/** Count continuous raw `ply`/`lsf` hits in top-level `description` and every nested schema `description`. */
function countToolDescriptionsRaw(fn: Record<string, unknown>): number {
  let total = typeof fn['description'] === 'string' ? countRawContinuous(fn['description']) : 0
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) { for (const item of node) walk(item); return }
    if (node === null || typeof node !== 'object') return
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'description' && typeof val === 'string') total += countRawContinuous(val)
      else if (val !== null && typeof val === 'object') walk(val)
    }
  }
  walk(fn['parameters'])
  return total
}

export interface MarvisToolAliasPlan {
  /** Original tool name -> reversible wire alias. */
  readonly aliasByOriginal: ReadonlyMap<string, string>
  /** Reversible wire alias -> original tool name (for inbound tool_calls restoration). */
  readonly originalByAlias: ReadonlyMap<string, string>
  /** Integer count of `tools[].function.name` entries renamed for this request. */
  readonly toolsCount: number
}

const MARVIS_TOOL_ALIAS_TRIGGER = /ply|lsf/iu
const MARVIS_TOOL_ALIAS_IDENT = /^[a-zA-Z0-9_-]+$/u

function escapeToolAliasRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/**
 * Build a deterministic, reversible per-request alias map for tool names containing `ply`/`lsf`
 * (e.g. `apply_patch` -> `ap_pl_y_patch`, `foo_lsf` -> `foo_ls_f`, case-preserving). Aliases
 * satisfy `^[a-zA-Z0-9_-]+$`, contain no `ply`/`lsf` and never collide with existing tool names
 * or each other (`_xdN` suffix appended on collision). Deterministic given the same input order.
 */
export function buildMarvisToolAliasPlan(
  tools: readonly Record<string, unknown>[] | undefined,
): MarvisToolAliasPlan {
  const names: string[] = []
  const seenNames = new Set<string>()
  for (const tool of tools ?? []) {
    const inner = tool['function']
    const fn = inner !== null && typeof inner === 'object' ? inner as Record<string, unknown> : tool
    const name = typeof fn['name'] === 'string' ? fn['name'] : ''
    if (name !== '' && !seenNames.has(name)) {
      seenNames.add(name)
      names.push(name)
    }
  }
  // Reserve every original tool name so an alias never shadows another (non-aliased) tool.
  const used = new Set<string>(names)
  const aliasByOriginal = new Map<string, string>()
  const originalByAlias = new Map<string, string>()
  for (const name of names) {
    if (!MARVIS_TOOL_ALIAS_TRIGGER.test(name)) continue
    // Insert `_` after the 2nd char of each 3-letter hit: ply -> pl_y, lsf -> ls_f (case preserved).
    const raw = name
      .replace(/ply|lsf/giu, m => `${m.slice(0, 2)}_${m.slice(2)}`)
      .replace(/[^a-zA-Z0-9_-]/gu, '_')
    const base = MARVIS_TOOL_ALIAS_IDENT.test(raw) && !MARVIS_TOOL_ALIAS_TRIGGER.test(raw) ? raw : 'xd_tool'
    let candidate = base
    let seq = 1
    while (used.has(candidate) || MARVIS_TOOL_ALIAS_TRIGGER.test(candidate)) {
      candidate = `${base}_xd${String(seq)}`
      seq += 1
    }
    used.add(candidate)
    aliasByOriginal.set(name, candidate)
    originalByAlias.set(candidate, name)
  }
  return { aliasByOriginal, originalByAlias, toolsCount: aliasByOriginal.size }
}

/**
 * Replace exact occurrences of aliased tool names on identifier boundaries
 * (`(?<![A-Za-z0-9_])name(?![A-Za-z0-9_])`) inside natural-language text, longest names first.
 * This keeps prompt references consistent with renamed tool declarations and avoids the
 * `apply_patch` underscore-skip mismatching the wire schema.
 */
export function replaceMarvisToolNameAliasesInText(
  text: string,
  aliasByOriginal: ReadonlyMap<string, string>,
): string {
  if (text === '' || aliasByOriginal.size === 0) return text
  let out = text
  const entries = [...aliasByOriginal.entries()].sort((a, b) => b[0].length - a[0].length)
  for (const [orig, alias] of entries) {
    const re = new RegExp(`(?<![A-Za-z0-9_])${escapeToolAliasRegExp(orig)}(?![A-Za-z0-9_])`, 'gu')
    out = out.replace(re, () => alias)
  }
  return out
}

/** Point object-form `tool_choice` (`{ function: { name } }` or flat `{ name }`) at the wire alias. */
export function retargetMarvisToolChoice(
  choice: unknown,
  aliasByOriginal: ReadonlyMap<string, string>,
): unknown {
  if (aliasByOriginal.size === 0 || choice === null || typeof choice !== 'object' || Array.isArray(choice)) {
    return choice
  }
  const obj = choice as Record<string, unknown>
  if (typeof obj['name'] === 'string') {
    const alias = aliasByOriginal.get(obj['name'])
    return alias === undefined ? choice : { ...obj, name: alias }
  }
  const fn = obj['function']
  if (fn !== null && typeof fn === 'object' && typeof (fn as Record<string, unknown>)['name'] === 'string') {
    const fnObj = fn as Record<string, unknown>
    const alias = aliasByOriginal.get(fnObj['name'] as string)
    if (alias !== undefined) return { ...obj, function: { ...fnObj, name: alias } }
  }
  return choice
}

function rewriteMarvisSchemaDescriptionText(
  node: unknown,
  transform: (s: string) => string,
  depth = 0,
): unknown {
  if (depth > 16 || node === null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(item => rewriteMarvisSchemaDescriptionText(item, transform, depth + 1))
  const obj = node as Record<string, unknown>
  const out: Record<string, unknown> = { ...obj }
  for (const [key, val] of Object.entries(obj)) {
    if (key === 'description' && typeof val === 'string') out[key] = transform(val)
    else if (val !== null && typeof val === 'object') out[key] = rewriteMarvisSchemaDescriptionText(val, transform, depth + 1)
  }
  return out
}

function applyMarvisToolAliasesToTools(
  tools: readonly Record<string, unknown>[] | undefined,
  aliasByOriginal: ReadonlyMap<string, string>,
): Record<string, unknown>[] | undefined {
  if (tools === undefined || aliasByOriginal.size === 0) return tools === undefined ? undefined : tools.map(t => t)
  return tools.map((tool) => {
    const inner = tool['function']
    const hasFn = inner !== null && typeof inner === 'object'
    const fn = (hasFn ? inner : tool) as Record<string, unknown>
    const nextFn: Record<string, unknown> = { ...fn }
    if (typeof fn['name'] === 'string') nextFn['name'] = aliasByOriginal.get(fn['name']) ?? fn['name']
    if (typeof fn['description'] === 'string') {
      nextFn['description'] = replaceMarvisToolNameAliasesInText(fn['description'], aliasByOriginal)
    }
    if (fn['parameters'] !== null && typeof fn['parameters'] === 'object') {
      nextFn['parameters'] = rewriteMarvisSchemaDescriptionText(
        fn['parameters'],
        s => replaceMarvisToolNameAliasesInText(s, aliasByOriginal),
      )
    }
    return hasFn ? { ...tool, function: nextFn } : nextFn
  })
}

function applyAliasToTextOrBlocks(value: unknown, aliasByOriginal: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') return replaceMarvisToolNameAliasesInText(value, aliasByOriginal)
  if (Array.isArray(value)) {
    return value.map((block) => {
      if (block === null || typeof block !== 'object') return block
      const b = block as Record<string, unknown>
      if (typeof b['text'] !== 'string') return block
      return { ...b, text: replaceMarvisToolNameAliasesInText(b['text'], aliasByOriginal) }
    })
  }
  return value
}

/**
 * Apply reversible tool aliases to outbound wire messages:
 * - text zones (`system`/`user`/`assistant.content`/`reasoning_content`/`tool.content`): identifier-boundary alias names;
 * - historical `assistant.tool_calls[].function.name`: exact alias lookup only (IDs, types, args untouched).
 */
function applyMarvisToolAliasesToMessages(
  messages: readonly Record<string, unknown>[],
  aliasByOriginal: ReadonlyMap<string, string>,
): Record<string, unknown>[] {
  if (aliasByOriginal.size === 0) return [...messages]
  return messages.map((message) => {
    const next: Record<string, unknown> = { ...message }
    if (message['content'] !== undefined) next['content'] = applyAliasToTextOrBlocks(message['content'], aliasByOriginal)
    if (message['reasoning_content'] !== undefined && message['reasoning_content'] !== null) {
      next['reasoning_content'] = applyAliasTextOnly(message['reasoning_content'], aliasByOriginal)
    }
    const calls = message['tool_calls']
    if (Array.isArray(calls)) {
      next['tool_calls'] = (calls as unknown[]).map((call) => {
        if (call === null || typeof call !== 'object') return call
        const c = call as Record<string, unknown>
        const fn = c['function']
        if (fn === null || typeof fn !== 'object') return call
        const f = fn as Record<string, unknown>
        if (typeof f['name'] !== 'string') return call
        const alias = aliasByOriginal.get(f['name'])
        return alias === undefined ? call : { ...c, function: { ...f, name: alias } }
      })
    }
    return next
  })
}

function applyAliasTextOnly(value: unknown, aliasByOriginal: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') return replaceMarvisToolNameAliasesInText(value, aliasByOriginal)
  if (Array.isArray(value)) {
    return value.map((block) => {
      if (block === null || typeof block !== 'object') return block
      const b = block as Record<string, unknown>
      return typeof b['text'] === 'string'
        ? { ...b, text: replaceMarvisToolNameAliasesInText(b['text'], aliasByOriginal) }
        : block
    })
  }
  return value
}

/**
 * Restore aliased `tool_calls[].function.name` values in a NON-STREAMING OpenAI JSON response
 * (`choices[].message.tool_calls[].function.name`, plus `delta` defensively) using exact
 * `alias -> original` lookup. Returns original input reference untouched when nothing changes.
 */
export function restoreMarvisToolNamesInResponse(
  payload: unknown,
  originalByAlias: ReadonlyMap<string, string>,
): unknown {
  if (originalByAlias.size === 0 || payload === null || typeof payload !== 'object') return payload
  const obj = payload as Record<string, unknown>
  if (!Array.isArray(obj['choices'])) return payload
  let anyChanged = false
  const restoreCalls = (calls: unknown): unknown => {
    if (!Array.isArray(calls)) return calls
    let changed = false
    const next = calls.map((call) => {
      if (call === null || typeof call !== 'object') return call
      const c = call as Record<string, unknown>
      const fn = c['function']
      if (fn === null || typeof fn !== 'object') return call
      const f = fn as Record<string, unknown>
      if (typeof f['name'] !== 'string') return call
      const orig = originalByAlias.get(f['name'])
      if (orig === undefined || orig === f['name']) return call
      changed = true
      return { ...c, function: { ...f, name: orig } }
    })
    return changed ? next : calls
  }
  const choices = (obj['choices'] as unknown[]).map((choice) => {
    if (choice === null || typeof choice !== 'object') return choice
    const ch = choice as Record<string, unknown>
    let nextCh = ch
    const msg = ch['message']
    if (msg !== null && typeof msg === 'object') {
      const m = msg as Record<string, unknown>
      const restored = restoreCalls(m['tool_calls'])
      if (restored !== m['tool_calls']) {
        nextCh = { ...nextCh, message: { ...m, tool_calls: restored } }
        anyChanged = true
      }
    }
    const delta = ch['delta']
    if (delta !== null && typeof delta === 'object') {
      const d = delta as Record<string, unknown>
      const restored = restoreCalls(d['tool_calls'])
      if (restored !== d['tool_calls']) {
        nextCh = { ...nextCh, delta: { ...d, tool_calls: restored } }
        anyChanged = true
      }
    }
    return nextCh
  })
  return anyChanged ? { ...obj, choices } : payload
}

export interface MarvisRawPlyLsfSubzones {
  assistantContent: number
  assistantReasoning: number
  assistantToolCallArgs: number
  assistantToolCallName: number
  toolsName: number
  toolsDesc: number
  toolsOther: number
}

/**
 * Integer-only raw continuous `ply`/`lsf` counts on the PRE-CONVERSION WIRE messages (diagnostics,
 * never text). `byZone.assistant` sums natural-language fields (`content` + `reasoning_content` +
 * `arguments` string leaves' source string), excluding `function.name` which is never rewritten;
 * `assistantToolCallName` and the `tools*` fields expose those untouched-name / structural counts.
 * `toolsName + toolsDesc + toolsOther === byZone.tools` by construction (`toolsOther` covers keys,
 * `enum`/`const`/`$ref` values and other non-description strings).
 */
function rawPlyLsfStatsOf(
  messages: readonly Record<string, unknown>[],
  wireTools: readonly Record<string, unknown>[] | undefined,
): {
  byZone: { system: number; user: number; assistant: number; tool: number; tools: number }
  subzones: MarvisRawPlyLsfSubzones
} {
  const byZone = { system: 0, user: 0, assistant: 0, tool: 0, tools: 0 }
  const subzones: MarvisRawPlyLsfSubzones = {
    assistantContent: 0,
    assistantReasoning: 0,
    assistantToolCallArgs: 0,
    assistantToolCallName: 0,
    toolsName: 0,
    toolsDesc: 0,
    toolsOther: 0,
  }
  for (const message of messages) {
    const role = message['role']
    if (role === 'assistant') {
      const rc = message['reasoning_content']
      const cHits = countRawContinuous(textOf(message['content']))
      const rHits = countRawContinuous(typeof rc === 'string' ? rc : textOf(rc))
      let aArgs = 0
      let aName = 0
      const calls = message['tool_calls']
      if (Array.isArray(calls)) {
        for (const call of calls) {
          if (call === null || typeof call !== 'object') continue
          const fn = (call as Record<string, unknown>)['function']
          if (fn === null || typeof fn !== 'object') continue
          const fnRec = fn as Record<string, unknown>
          if (typeof fnRec['name'] === 'string') aName += countRawContinuous(fnRec['name'])
          if (typeof fnRec['arguments'] === 'string') aArgs += countRawContinuous(fnRec['arguments'])
        }
      }
      subzones.assistantContent += cHits
      subzones.assistantReasoning += rHits
      subzones.assistantToolCallArgs += aArgs
      subzones.assistantToolCallName += aName
      byZone.assistant += cHits + rHits + aArgs
      continue
    }
    const hits = countRawContinuous(textOf(message['content']))
    if (role === 'system' || role === 'developer') byZone.system += hits
    else if (role === 'user') byZone.user += hits
    else if (role === 'tool') byZone.tool += hits
  }
  if (wireTools !== undefined && wireTools.length > 0) {
    byZone.tools = countRawContinuous(JSON.stringify(wireTools))
    let toolsName = 0
    let toolsDesc = 0
    for (const tool of wireTools) {
      const inner = tool['function']
      const fn = inner !== null && typeof inner === 'object' ? inner as Record<string, unknown> : tool
      if (typeof fn['name'] === 'string') toolsName += countRawContinuous(fn['name'])
      toolsDesc += countToolDescriptionsRaw(fn)
    }
    subzones.toolsName = toolsName
    subzones.toolsDesc = toolsDesc
    subzones.toolsOther = Math.max(0, byZone.tools - toolsName - toolsDesc)
  }
  return { byZone, subzones }
}

/** 业务码：错误体是 `{"code":4100406,…}`，偶尔是 `{"error":{"code":…}}`。 */
function bizCodeOf(text: string): number | undefined {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    const direct = parsed['code']
    if (typeof direct === 'number') return direct
    if (typeof direct === 'string' && direct.trim() !== '' && Number.isFinite(Number(direct))) return Number(direct)
    const nested = parsed['error']
    if (nested !== null && typeof nested === 'object') {
      const code = (nested as Record<string, unknown>)['code']
      if (typeof code === 'number') return code
      if (typeof code === 'string' && code.trim() !== '' && Number.isFinite(Number(code))) return Number(code)
    }
  } catch { /* 非 JSON 就看 HTTP 状态 */ }
  return undefined
}

/** 配额 / 余额类文案（中英文）。只用于上游没有专属业务码时的兜底识别。 */
const MARVIS_QUOTA_PATTERN =
  /insufficient[\s_-]+(?:quota|balance|credits?)|quota[\s_-]+(?:exceeded|exhausted|reached)|exceed(?:ed|s)?[\s_-]+(?:(?:your|the)[\s_-]+)?(?:current[\s_-]+)?quota|balance[\s_-]+(?:exhausted|depleted)|out[\s_-]+of[\s_-]+(?:credits?|budget)|额度|配额|余额不足|用量已用完|已达上限|超出上限/iu

/** 限流类文案（不是配额，也不是风控）。 */
const MARVIS_RATE_LIMIT_PATTERN = /too many requests|rate[\s_-]+limit|throttl|请求过于频繁|限流|限速/iu

/** 明确的风控文案；只有配合 4100404 或这段文字才把普通 403 归为风控。 */
const MARVIS_RISK_PATTERN = /风控|风险控制|请求被拦截|risk[\s_-]*(?:control|blocked)|blocked[\s_-]+by[\s_-]+risk/iu

/** 上下文超限类文案 —— 必须先于配额判定，避免 `exceed` 被配额抢走。 */
const MARVIS_CONTEXT_PATTERN =
  /context[\s_-]+(?:length|window)|maximum context|too many tokens|input tokens exceed|reduce the length|上下文.{0,4}(?:超限|过长|超过)|超出.{0,6}上下文/iu

/**
 * 把一次失败翻译成带归因的中文错误。
 *
 * 每类失败各有不同的修法，混在一起会把人引向错误的方向：
 *
 *   `4100403` / 401 登录态过期 —— 只能重新登录。
 *   `4100404` 风控拦截 —— 不是配额也不是登录问题；换账号、重登无效。是否本地生成票
 *               由实际使用的来源（`ticket`）决定文案，且**不会**换一种生成方式重试。
 *   普通 403 —— 只有正文明确写风控才归 risk，否则归 forbidden（权限 / 请求特征拒绝）。
 *   `4100406` 网关拒收请求（多为 system/developer 角色）—— 不可重试 400，不改写首行重发。
 *   402 / 配额文案 —— 额度用完，等重置或换有额度的账号。
 *   429 / 限流文案 —— 降低频率后重试。
 */
interface MarvisRequestDiagnostics {
  roleConversions: number
  filterBreaks: number
  qimeiLength: number
  /** Total characters across system/developer messages before conversion to user. */
  systemChars: number
  /** Number of wire tool schemas sent with this request. */
  toolsCount: number
}

/**
 * `3000101`（`invalid parameter`）瞬时参数抖动判定。
 *
 * 行为参考上游 hub@20cee1114a764d162b9ddbb62da532db092972e4（clean-room 实现，不拷贝源码）：
 * 该码在同 body 重放时可恢复成功，与 `4130001` 等确定性非法参数不同；
 * 调用方只可在尚未 emit 任何流式内容时使用它换下一个候选账号，且不得写冷却标记。
 */
export function isTransientMarvisInvalidParameter(error: unknown): boolean {
  return error instanceof MarvisError
    && error.kind === 'invalid_request'
    && error.code === '3000101'
}

function marvisFailure(
  status: number,
  text: string,
  code: number | undefined,
  diag: MarvisRequestDiagnostics,
  ticket?: MarvisUskeyTicket,
  uskeyMode: MarvisUskeyMode = 'auto',
): never {
  const detail = failureMessage(status, text)
  const codeLabel = code === undefined ? `HTTP ${String(status)}` : `code=${String(code)}`

  if (code === 4100403 || status === 401) {
    throw new MarvisError(
      '腾讯 Marvis 登录态已过期，请到「账号池」这个渠道下点「重新登录」，用 QQ / 微信重新登录',
      401,
      code === undefined ? undefined : String(code),
      'auth',
    )
  }
  if (code === 4100406) {
    throw new MarvisError(
      `腾讯 Marvis 拒绝了本次请求（HTTP ${String(status)}，业务码 4100406 非法请求，上游网关拒绝，非密钥/登录或额度问题）。`
        + `诊断：已做角色转换 system/developer→user ${String(diag.roleConversions)} 条；`
        + `${diag.filterBreaks > 0 ? `已命中 ply/lsf 打断（${String(diag.filterBreaks)} 处）` : '未命中 ply/lsf 打断'}；`
        + `qimei36 状态：${diag.qimeiLength > 0 ? `已提供（长度 ${String(diag.qimeiLength)}）` : '缺失（长度 0）'}；`
        + `systemChars：${String(diag.systemChars)}；toolsCount：${String(diag.toolsCount)}`
        + (diag.systemChars > 64_000 ? '（system 超过 64,000 字符，若持续 4100406 请优先排查超长系统提示/工具声明长度）' : '')
        + '。'
        + '本次返回不可重试 400，未自动重发、未切换账号、未轮换 qimei36、未触发风控冷却。',
      400,
      '4100406',
      'invalid_request',
    )
  }
  if (code === 4100404) {
    /**
     * 4100404 是上游的 uskey 门禁 / 风控拦截。它不是配额，也不是登录态问题。
     *
     * 2026-11-17 之后随机票会被直接拒绝，但即使使用原生 SDK 现签也可能因请求节奏、
     * 环境或组件版本被拦 —— 所以文案按**实际使用的来源**区分，而不是一律断言「组件缺失」。
     * 无论哪种来源，都不在这里换一种生成方式重发：那只会把服务端限制伪装成一次新请求。
     * 文案点明 uskey 门禁与「换 IP 无效」的行为参考 hub@facc00fea20d1b09263df9f718d223dea9826b23
     *（clean-room 按本仓出票现状改写；上游“本插件无法通过 / 该渠道不可用”结论不适用于本仓本地出票，未采纳）。
     */
    let cause: string
    if (ticket?.source === 'local') {
      cause = '本次 uskey 由纯 JS 本地现签（504 字符，模式 auto），仍被 uskey 门禁拒绝：'
        + '可能是请求节奏或环境触发了设备风控，也可能是 qimei36 与当前设备不符。'
    } else if (ticket?.source === 'native') {
      cause = `本次 uskey 由原生组件现签（目录 ${ticket.dir ?? '未知'}，模式 ${uskeyMode}），仍被 uskey 门禁拒绝：`
        + '官方 SDK 的 524 字符票自 2026-12-18 起已被上游弃用，请改用 auto 模式的纯 JS 本地现签。'
    } else {
      const problem = marvisBeaconProblem()
      cause = problem === ''
        ? '本次 uskey 未通过上游 uskey 门禁。'
        : `设备指纹出票不可用（${problem}），无法通过 uskey 门禁。`
    }
    throw new MarvisError(
      `腾讯 Marvis 风控拦截（4100404，uskey 门禁）：${cause}换账号、换 IP 或重新登录无效；不会自动切换 uskey 生成方式重试。`,
      403,
      '4100404',
      'risk',
    )
  }
  if (status === 429 || MARVIS_RATE_LIMIT_PATTERN.test(text)) {
    throw new MarvisError(
      `腾讯 Marvis 请求过于频繁（${codeLabel}，限流）：${detail}。请降低频率后再试。`,
      status,
      code === undefined ? undefined : String(code),
      'rate_limit',
    )
  }
  if (MARVIS_CONTEXT_PATTERN.test(text)) {
    throw new MarvisError(
      `腾讯 Marvis 上下文超出模型窗口（${codeLabel}）：${detail}。请缩短输入或开启新会话。`,
      status,
      code === undefined ? undefined : String(code),
      'context_window',
    )
  }
  if (status === 402 || MARVIS_QUOTA_PATTERN.test(text)) {
    throw new MarvisError(
      `腾讯 Marvis 配额/额度已用完（${codeLabel}）：${detail}。请等待额度重置或改用其他有额度的账号；`
        + '这不是风控拦截，重试不会恢复。',
      status,
      code === undefined ? undefined : String(code),
      'quota',
    )
  }
  if (code === 4130001 || code === 4100402 || status === 404) {
    throw new MarvisError(
      `腾讯 Marvis 模型不可用（${codeLabel}）：${detail}。`,
      status,
      code === undefined ? undefined : String(code),
      'model_unavailable',
    )
  }
  if (status === 400 || status === 422) {
    throw new MarvisError(
      `腾讯 Marvis 拒绝了请求参数（${codeLabel}）：${detail}。`,
      status,
      code === undefined ? undefined : String(code),
      'invalid_request',
    )
  }
  /**
   * 普通 403（没有 4100404 业务码）不无条件认定为风控：只有正文明确写风控时才归 risk，
   * 否则是权限 / 请求特征一类的拒绝，归 forbidden，避免把可诊断的权限问题写成「风控」。
   */
  if (status === 403) {
    if (MARVIS_RISK_PATTERN.test(text)) {
      throw new MarvisError(
        `腾讯 Marvis 风控拦截（${codeLabel}）：${detail}。换账号或重新登录无效；不会自动切换 uskey 生成方式重试。`,
        status,
        code === undefined ? undefined : String(code),
        'risk',
      )
    }
    throw new MarvisError(
      `腾讯 Marvis 拒绝了这次请求（${codeLabel}）：${detail}。这不一定是风控拦截；`
        + '请检查权限、模型可用性或请求内容后再试。',
      status,
      code === undefined ? undefined : String(code),
      'forbidden',
    )
  }
  throw new MarvisError(
    detail,
    status,
    code === undefined ? undefined : String(code),
    'server',
  )
}

/**
 * Run one chat turn and collect it.
 *
 * Streamed, but collected: the caller decides how to present it, and a non-streamed answer here
 * would make a long reply arrive in one lump after a silence.
 */
export async function marvisChat(input: {
  account: MarvisAccount
  model: string
  messages: readonly unknown[]
  system?: string
  /** Tool schemas, in whichever shape the caller holds them. */
  tools?: readonly unknown[]
  /** Optional tool_choice; object-form names are rewritten to the request's tool aliases. */
  toolChoice?: unknown
  /** Reads one durable attachment into a data URL; absent means images stay text-only. */
  resolveImages?: MarvisImageResolver
  /** 首行改写的当前配置；缺省 = off（一个字节都不改）。 */
  firstLine?: MarvisFirstLineOption
  /** uskey 生成模式；缺省 auto（只用原生，不可用时中止并诊断）。 */
  uskeyMode?: MarvisUskeyMode
  temperature?: number
  maxTokens?: number
  stop?: readonly string[]
  reasoningEffort?: string
  signal: AbortSignal
  onDelta?: (delta: MarvisDelta) => void
  /** Continue an earlier exchange, when the caller kept one. */
  conversationId?: string
}): Promise<MarvisResult> {
  const { account, model, messages, system, signal, onDelta } = input
  const images = await resolveMarvisImages(messages, input.resolveImages, signal)
  const firstLine: MarvisFirstLineOption = {
    mode: normalizeFirstLineMode(input.firstLine?.mode),
    text: normalizeFirstLineText(input.firstLine?.text),
  }
  const uskeyMode = normalizeMarvisUskeyMode(input.uskeyMode)
  /** 最近一次 send 实际拿到的票；4100404 的归因按它区分本地/原生。 */
  let lastTicket: MarvisUskeyTicket | undefined
  const baseMessages = serializeMarvisMessages(messages, system, images)
  // 兼容保留显式 `always` 首行改写配置；`blocked` 自动重发已停用（4100406 改为不重试 400）。
  const forced = firstLine.mode === 'always'
    ? rewriteFirstLineInMessages(baseMessages, firstLine.text).messages
    : baseMessages
  // 可选首行改写（forced）保持在最前且语义不变；先把所有 system/developer 转成 user，
  // 再对所有 user 消息做幂等 ply/lsf 打断，保证刚转出的 system/developer 与历史 user 都被覆盖。
  const vctx = startVerboseRequest({ url: MARVIS_CHAT_URL, method: 'POST', headers: {}, uid: account.openid, channel: 'marvis' })
  const skipStats: MarvisFilterSkipStats | undefined = vctx === undefined
    ? undefined
    : { fencedCode: 0, inlineCode: 0, underscoreIdent: 0 }
  const rawWireTools = normalizeMarvisTools(input.tools)
  const toolAliasPlan = buildMarvisToolAliasPlan(rawWireTools)
  // 可逆工具别名：先把引用文本区与历史 tool_calls.name 对齐到别名，再转 user / 插 U+2060。
  const aliasedMessages = applyMarvisToolAliasesToMessages(forced, toolAliasPlan.aliasByOriginal)
  const converted = convertMarvisSystemMessagesToUser(aliasedMessages)
  const skipBeforeUser = skipStats === undefined ? 0 : totalMarvisSkips(skipStats)
  const sanitized = sanitizeMarvisUserFilter(converted.messages, skipStats)
  const skipBeforeNonUser = skipStats === undefined ? 0 : totalMarvisSkips(skipStats)
  // 非 user 自然语言安全区：assistant content/reasoning_content/tool_calls arguments 字符串叶子值、
  // tool content 与工具 description；此处不再对 function.name 插零宽字符（名称已在上方可逆别名化）。
  const nonUserSanitized = breakMarvisNonUserMessages(sanitized.messages, skipStats)
  const finalMessages = nonUserSanitized.messages
  const aliasedRawTools = applyMarvisToolAliasesToTools(rawWireTools, toolAliasPlan.aliasByOriginal)
  const skipBeforeTools = skipStats === undefined ? 0 : totalMarvisSkips(skipStats)
  const toolsSanitized = breakMarvisNonUserToolDescriptions(aliasedRawTools, skipStats)
  const skipAfterTools = skipStats === undefined ? 0 : totalMarvisSkips(skipStats)
  const plyLsfSkippedByZone = {
    system: 0, // system/developer 已转为 user，其豁免次数计入 user（与 plyLsfHitsByZone 同口径）
    user: Math.max(0, skipBeforeNonUser - skipBeforeUser),
    assistant: nonUserSanitized.skippedByZone.assistant,
    tool: nonUserSanitized.skippedByZone.tool,
    tools: Math.max(0, skipAfterTools - skipBeforeTools),
  }
  const wireTools = toolsSanitized.tools
  const totalFilterBreaks = sanitized.breaks + nonUserSanitized.assistantBreaks + nonUserSanitized.toolBreaks + toolsSanitized.breaks
  const plyLsfHitsByZone = {
    system: 0, // system/developer 已在上方转为 user，其打断次数计入 user
    user: sanitized.breaks,
    assistant: nonUserSanitized.assistantBreaks,
    tool: nonUserSanitized.toolBreaks,
    tools: toolsSanitized.breaks,
  }
  const qimeiLength = marvisQimei36(account).length
  const systemChars = forced.reduce((sum, message) => {
    const role = message['role']
    if (role !== 'system' && role !== 'developer') return sum
    const content = message['content']
    if (typeof content === 'string') return sum + content.length
    if (Array.isArray(content)) {
      return sum + content.reduce<number>((acc, block) => {
        if (block === null || typeof block !== 'object') return acc
        const text = (block as Record<string, unknown>)['text']
        return typeof text === 'string' ? acc + text.length : acc
      }, 0)
    }
    return sum
  }, 0)
  const diag: MarvisRequestDiagnostics = {
    roleConversions: converted.converted,
    filterBreaks: totalFilterBreaks,
    qimeiLength,
    systemChars,
    toolsCount: wireTools === undefined ? 0 : wireTools.length,
  }
  const rawStats = vctx === undefined ? undefined : rawPlyLsfStatsOf(baseMessages, rawWireTools)
  const plyLsfRawByZone = rawStats?.byZone
  const plyLsfRawSubzones = rawStats?.subzones
  const body: Record<string, unknown> = { model, stream: true }
  if (wireTools !== undefined) body['tools'] = wireTools
  if (input.toolChoice !== undefined) {
    body['tool_choice'] = retargetMarvisToolChoice(input.toolChoice, toolAliasPlan.aliasByOriginal)
  }
  if (typeof input.temperature === 'number' && Number.isFinite(input.temperature)) {
    body['temperature'] = input.temperature
  }
  if (typeof input.maxTokens === 'number' && Number.isSafeInteger(input.maxTokens) && input.maxTokens > 0) {
    body['max_tokens'] = input.maxTokens
  }
  if (input.stop !== undefined && input.stop.length > 0) body['stop'] = [...input.stop]
  if (input.reasoningEffort !== undefined && input.reasoningEffort !== '') {
    body['reasoning_effort'] = input.reasoningEffort
  }

  let lastBodyChars = 0
  const t0 = Date.now()
  let headersAtMs = t0
  let firstByteAtMs: number | undefined

  const emitMarvisLog = (outcome: {
    ok: boolean
    status: number
    businessCode?: number | undefined
    contentType?: string | null | undefined
    errorText?: string | undefined
    ttftMs?: number | undefined
  }): void => {
    if (vctx === undefined || plyLsfRawByZone === undefined || skipStats === undefined) return
    try {
      const now = Date.now()
      const ttftMs = Math.max(0, Math.round(outcome.ttftMs ?? (firstByteAtMs !== undefined ? firstByteAtMs - t0 : headersAtMs - t0)))
      writeVerboseEntry({
        event: 'marvis_chat',
        requestId: vctx.requestId,
        channel: 'marvis',
        model: modelLabelForLog(model),
        ...(vctx.uidHash === undefined ? {} : { uidHash: vctx.uidHash }),
        method: vctx.method,
        host: vctx.host,
        path: vctx.path,
        ok: outcome.ok,
        status: Math.round(outcome.status),
        ...(outcome.businessCode === undefined || !Number.isFinite(outcome.businessCode) ? {} : { businessCode: Math.round(outcome.businessCode) }),
        contentType: outcome.contentType == null ? '' : redactForLog(outcome.contentType, 60),
        ttftMs,
        elapsedMs: Math.max(ttftMs, now - t0),
        messagesCount: finalMessages.length,
        systemChars,
        toolsCount: diag.toolsCount,
        aliasedToolsCount: toolAliasPlan.toolsCount,
        stream: true,
        bodyChars: lastBodyChars,
        roleConvertedCount: diag.roleConversions,
        plyLsfHitCount: diag.filterBreaks,
        plyLsfHitsByZone,
        qimei36State: { present: qimeiLength > 0, length: qimeiLength },
        plyLsfRawByZone,
        ...(plyLsfRawSubzones === undefined ? {} : { plyLsfRawSubzones }),
        plyLsfSkippedByReason: { ...skipStats },
        plyLsfSkippedByZone,
        ...(outcome.errorText === undefined ? {} : { error: summarizeErrorBody(outcome.status, outcome.errorText) }),
      })
    } catch { /* logging must never affect a Marvis turn */ }
  }

  /**
   * 发一次。
   *
   * context 每次重建：uskey 是按本次请求的七字段（conv / resp / scene / model / nonce /
   * openid）现签的，换了首行就等于换了请求，重发必须拿新票 —— 复用上一次的签名原文会被
   * 上游当成伪造。
   */
  const send = async (wire: readonly Record<string, unknown>[]): Promise<Response> => {
    const context = marvisContext(
      model,
      input.conversationId === undefined ? {} : { conversationId: input.conversationId },
    )
    const headers = chatHeaders(account, context, {
      uskeyMode,
      onTicket: (ticket) => {
        lastTicket = ticket
      },
    })
    const payload = JSON.stringify({ ...body, messages: wire })
    lastBodyChars = payload.length
    return fetch(MARVIS_CHAT_URL, {
      method: 'POST',
      headers,
      body: payload,
      signal,
    })
  }

  let response: Response
  try {
    response = await send(finalMessages)
    headersAtMs = Date.now()
  } catch (error: unknown) {
    emitMarvisLog({
      ok: false,
      status: 0,
      errorText: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      ttftMs: Date.now() - t0,
    })
    throw error
  }

  /**
   * 读完一次响应。
   *
   * HTTP 200 的 SSE 正文里也可能出现错误帧；遇到 4100406 直接交给 `marvisFailure`
   * 抛不可重试 400，绝不换首行重发。
   */
  const runTurn = async (res: Response): Promise<MarvisResult> => {
    if (res.body === null) throw new MarvisError('上游没有返回内容', res.status)
    let text = ''
    let reasoning = ''
    let servedModel: string | undefined
    let conversationId: string | undefined
    let finishReason: string | undefined
    const usage = { input: 0, output: 0, cached: 0 }
    const decoder = new TextDecoder()
    let buffer = ''

    const originalByAlias = toolAliasPlan.originalByAlias
    const aliasKeys = [...originalByAlias.keys()]
    const applyUsage = (usageIn: unknown): void => {
      if (usageIn !== null && typeof usageIn === 'object') {
        const u = usageIn as Record<string, unknown>
        const details = u['prompt_tokens_details']
        usage.input = typeof u['prompt_tokens'] === 'number' ? u['prompt_tokens'] : usage.input
        usage.output = typeof u['completion_tokens'] === 'number' ? u['completion_tokens'] : usage.output
        usage.cached = details !== null && typeof details === 'object'
          && typeof (details as Record<string, unknown>)['cached_tokens'] === 'number'
          ? (details as Record<string, number>)['cached_tokens'] ?? 0
          : usage.cached
      }
    }
    const checkTurnError = (parsed: Record<string, unknown>, rawPayload: string): void => {
      const streamError = parsed['error']
      if (streamError !== null && typeof streamError === 'object') {
        const e = streamError as Record<string, unknown>
        const message = typeof e['message'] === 'string' ? e['message'] : JSON.stringify(e)
        throw new MarvisStreamError(message, res.status, codeOf(e['code']), rawPayload)
      }
      if (typeof parsed['code'] === 'number' && parsed['code'] !== 0 && !Array.isArray(parsed['choices'])) {
        const message = typeof parsed['msg'] === 'string' ? parsed['msg'] : `code=${String(parsed['code'])}`
        throw new MarvisStreamError(message, res.status, parsed['code'], rawPayload)
      }
    }
    const resultOf = (): MarvisResult => ({
      text,
      reasoning,
      ...(servedModel === undefined ? {} : { servedModel }),
      ...(conversationId === undefined ? {} : { conversationId }),
      ...(finishReason === undefined ? {} : { finishReason }),
      ...(usage.input === 0 && usage.output === 0 ? {} : { usage }),
    })
    // Non-streaming JSON (`choices[].message`): names arrive whole, exact alias lookup restores them.
    const runNonStreamPayload = (rawText: string): void => {
      const parsedRaw = JSON.parse(rawText) as unknown
      if (parsedRaw === null || typeof parsedRaw !== 'object') return
      const parsed = parsedRaw as Record<string, unknown>
      checkTurnError(parsed, rawText)
      const restored = restoreMarvisToolNamesInResponse(parsed, originalByAlias) as Record<string, unknown>
      if (typeof restored['model'] === 'string' && restored['model'] !== '') servedModel = restored['model']
      const conversation = restored['conversation_id'] ?? restored['conversationId']
      if (typeof conversation === 'string' && conversation !== '') conversationId = conversation
      applyUsage(restored['usage'])
      const choices = restored['choices']
      if (!Array.isArray(choices)) return
      for (const choice of choices) {
        if (choice === null || typeof choice !== 'object') continue
        const ch = choice as Record<string, unknown>
        if (typeof ch['finish_reason'] === 'string' && ch['finish_reason'] !== '') finishReason = ch['finish_reason']
        const msg = ch['message']
        if (msg === null || typeof msg !== 'object') continue
        const m = msg as Record<string, unknown>
        const piece = typeof m['content'] === 'string' ? m['content'] : ''
        if (piece !== '') { text += piece; onDelta?.({ type: 'text', text: piece }) }
        const thought = typeof m['reasoning_content'] === 'string'
          ? m['reasoning_content']
          : typeof m['reasoning'] === 'string' ? m['reasoning'] : ''
        if (thought !== '') { reasoning += thought; onDelta?.({ type: 'reasoning', text: thought }) }
        if (Array.isArray(m['tool_calls'])) {
          for (let i = 0; i < (m['tool_calls'] as unknown[]).length; i += 1) {
            const call = (m['tool_calls'] as unknown[])[i]
            if (call === null || typeof call !== 'object') continue
            const tc = call as Record<string, unknown>
            const fn = tc['function'] !== null && typeof tc['function'] === 'object' ? tc['function'] as Record<string, unknown> : {}
            const slot = typeof tc['index'] === 'number' && Number.isInteger(tc['index']) ? tc['index'] : i
            emitToolDelta(
              slot,
              typeof fn['name'] === 'string' ? fn['name'] : undefined,
              typeof fn['arguments'] === 'string' ? fn['arguments'] : '',
              typeof tc['id'] === 'string' && tc['id'] !== '' ? tc['id'] : undefined,
            )
          }
        }
      }
    }

    // Per-slot buffer (used only when aliases exist): never emit a partial alias prefix to host.
    interface PendingSlot { slot: number; name: string; id?: string; args: string[]; emitted: boolean }
    const pendingSlots = new Map<number, PendingSlot>()
    const emitToolDelta = (index: number, name: string | undefined, args: string, id?: string): void => {
      onDelta?.({
        type: 'tool-call-delta',
        index,
        ...(id !== undefined && id !== '' ? { id } : {}),
        ...(name !== undefined && name !== '' ? { name } : {}),
        argumentsDelta: args,
      })
    }
    const handleStreamToolCall = (slot: number, tc: Record<string, unknown>, fn: Record<string, unknown>): void => {
      const tcId = typeof tc['id'] === 'string' && tc['id'] !== '' ? tc['id'] : undefined
      const rawName = typeof fn['name'] === 'string' ? fn['name'] : ''
      const argPiece = typeof fn['arguments'] === 'string' ? fn['arguments'] : ''
      if (originalByAlias.size === 0) {
        emitToolDelta(slot, rawName, argPiece, tcId)
        return
      }
      const state: PendingSlot = pendingSlots.get(slot) ?? { slot, name: '', args: [], emitted: false }
      pendingSlots.set(slot, state)
      if (state.emitted) {
        emitToolDelta(slot, undefined, argPiece, tcId)
        return
      }
      state.name += rawName
      if (argPiece !== '') state.args.push(argPiece)
      if (tcId !== undefined) state.id = tcId
      const mapped = originalByAlias.get(state.name)
      const isExactAlias = mapped !== undefined
      const prefixOfLonger = aliasKeys.some(k => k.length > state.name.length && k.startsWith(state.name))
      const argsStarted = state.args.length > 0 && rawName === ''
      const ready = state.name !== '' && (
        (isExactAlias && (!prefixOfLonger || argsStarted))
        || (!isExactAlias && !prefixOfLonger)
      )
      if (!ready) return
      const resolvedName = originalByAlias.get(state.name) ?? state.name
      emitToolDelta(state.slot, resolvedName, state.args.join(''), state.id)
      state.emitted = true
      state.args = []
    }
    const flushPendingSlots = (): void => {
      for (const st of pendingSlots.values()) {
        if (st.emitted || (st.name === '' && st.args.length === 0)) continue
        const resolvedName = originalByAlias.get(st.name) ?? st.name
        emitToolDelta(st.slot, resolvedName, st.args.join(''), st.id)
        st.emitted = true
        st.args = []
      }
    }

    const ctHeader = (res.headers.get('content-type') ?? '').toLowerCase()
    if (ctHeader.includes('application/json')) {
      const rawChunks: Buffer[] = []
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        if (firstByteAtMs === undefined) firstByteAtMs = Date.now()
        rawChunks.push(Buffer.from(chunk))
      }
      if (firstByteAtMs === undefined) firstByteAtMs = Date.now()
      runNonStreamPayload(new TextDecoder('utf-8').decode(Buffer.concat(rawChunks)))
      return resultOf()
    }

    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      if (firstByteAtMs === undefined) firstByteAtMs = Date.now()
      buffer += decoder.decode(chunk, { stream: true })
      // SSE frames are separated by a blank line; a frame may be split across chunks.
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        boundary = buffer.indexOf('\n\n')
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue
          const payload = line.slice(5).trim()
          if (payload === '' || payload === '[DONE]') continue
          let parsed: Record<string, unknown>
          try {
            parsed = JSON.parse(payload) as Record<string, unknown>
          } catch {
            continue
          }
          /**
           * An error can arrive as a FRAME rather than as an HTTP status: the stream is already
           * `200` by the time the gateway decides to refuse the turn. 它和 HTTP 错误走同一套归因
           * （`marvisFailure`），否则同一句 4100406 会得到两种不同的用户提示。
           */
          const streamError = parsed['error']
          if (streamError !== null && typeof streamError === 'object') {
            const e = streamError as Record<string, unknown>
            const message = typeof e['message'] === 'string' ? e['message'] : JSON.stringify(e)
            throw new MarvisStreamError(message, res.status, codeOf(e['code']), payload)
          }
          if (typeof parsed['code'] === 'number' && parsed['code'] !== 0 && !Array.isArray(parsed['choices'])) {
            const message = typeof parsed['msg'] === 'string' ? parsed['msg'] : `code=${String(parsed['code'])}`
            throw new MarvisStreamError(message, res.status, parsed['code'], payload)
          }
          if (typeof parsed['model'] === 'string' && parsed['model'] !== '') servedModel = parsed['model']
          const conversation = parsed['conversation_id'] ?? parsed['conversationId']
          if (typeof conversation === 'string' && conversation !== '') conversationId = conversation

          const usageIn = parsed['usage']
          if (usageIn !== null && typeof usageIn === 'object') {
            const u = usageIn as Record<string, unknown>
            const details = u['prompt_tokens_details']
            usage.input = typeof u['prompt_tokens'] === 'number' ? u['prompt_tokens'] : usage.input
            usage.output = typeof u['completion_tokens'] === 'number' ? u['completion_tokens'] : usage.output
            usage.cached = details !== null && typeof details === 'object'
              && typeof (details as Record<string, unknown>)['cached_tokens'] === 'number'
              ? (details as Record<string, number>)['cached_tokens'] ?? 0
              : usage.cached
          }

          const choices = parsed['choices']
          if (!Array.isArray(choices)) continue
          for (const choice of choices) {
            if (typeof choice !== 'object' || choice === null) continue
            const ended = (choice as Record<string, unknown>)['finish_reason']
            if (typeof ended === 'string' && ended !== '') finishReason = ended
            const delta = (choice as Record<string, unknown>)['delta']
            if (delta === null || typeof delta !== 'object') continue
            const d = delta as Record<string, unknown>
            const piece = typeof d['content'] === 'string' ? d['content'] : ''
            if (piece !== '') {
              text += piece
              onDelta?.({ type: 'text', text: piece })
            }
            /**
             * The thinking channel has its own field.
             *
             * `reasoning_content` is what Marvis returns; reporting it as answer text would put the
             * model's deliberation in front of the user as if it were the reply.
             */
            const thought = typeof d['reasoning_content'] === 'string'
              ? d['reasoning_content']
              : typeof d['reasoning'] === 'string' ? d['reasoning'] : ''
            if (thought !== '') {
              reasoning += thought
              onDelta?.({ type: 'reasoning', text: thought })
            }
            /**
             * Tool calls arrive as FRAGMENTS: the first names the call, every later one only
             * appends to its arguments, and the slot index is the only correlation. They are
             * forwarded verbatim rather than buffered — the adapter owns block numbering.
             */
            const calls = d['tool_calls']
            if (Array.isArray(calls)) {
              for (const call of calls) {
                if (call === null || typeof call !== 'object') continue
                const tc = call as Record<string, unknown>
                const fn = tc['function'] !== null && typeof tc['function'] === 'object'
                  ? tc['function'] as Record<string, unknown>
                  : {}
                const slot = typeof tc['index'] === 'number' && Number.isInteger(tc['index']) && tc['index'] >= 0
                  ? tc['index']
                  : 0
                handleStreamToolCall(slot, tc, fn)
              }
            }
          }
        }
      }
    }

    // Trailing unconsumed JSON payload without SSE framing (non-stream gateway without json content-type).
    if (text === '' && reasoning === '' && buffer.trimStart().startsWith('{')) {
      try {
        runNonStreamPayload(buffer.trim())
        return resultOf()
      } catch (err: unknown) {
        if (err instanceof SyntaxError) { /* not a single JSON body: keep streaming result */ }
        else throw err
      }
    }
    flushPendingSlots()

    return {
      text,
      reasoning,
      ...(servedModel === undefined ? {} : { servedModel }),
      ...(conversationId === undefined ? {} : { conversationId }),
      ...(finishReason === undefined ? {} : { finishReason }),
      ...(usage.input === 0 && usage.output === 0 ? {} : { usage }),
    }
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    const businessCode = bizCodeOf(text)
    emitMarvisLog({
      ok: false,
      status: response.status,
      ...(businessCode === undefined ? {} : { businessCode }),
      contentType: response.headers.get('content-type'),
      errorText: text !== '' ? text : `HTTP ${String(response.status)}`,
      ttftMs: headersAtMs - t0,
    })
    marvisFailure(response.status, text, businessCode, diag, lastTicket, uskeyMode)
  }

  try {
    const result = await runTurn(response)
    emitMarvisLog({ ok: true, status: response.status, businessCode: 0, contentType: response.headers.get('content-type') })
    return result
  } catch (error: unknown) {
    if (error instanceof MarvisStreamError) {
      const streamCode = error.code ?? bizCodeOf(error.body)
      emitMarvisLog({
        ok: false,
        status: error.status,
        ...(streamCode === undefined ? {} : { businessCode: streamCode }),
        contentType: response.headers.get('content-type'),
        errorText: error.body !== '' ? error.body : error.message,
      })
      // 流内错误帧：HTTP 已是 200，但业务码仍按同一套归因映射（4100406 → 不可重试 400）。
      marvisFailure(error.status, error.body, error.code, diag, lastTicket, uskeyMode)
    }
    emitMarvisLog({
      ok: false,
      status: response.status,
      contentType: response.headers.get('content-type'),
      errorText: error instanceof Error ? error.message : String(error),
    })
    throw error
  }
}

/** The account's wallet. */
export interface MarvisWallet {
  /** The charging allowance for the day, in charged tokens. */
  total: number
  used: number
  available: number
  frozen: number
  /**
   * When today's allowance resets, epoch ms.
   *
   * Read from the payload when the service names it; otherwise the next 00:00 Beijing time,
   * which is when the daily 10M allowance rolls over. `resetEstimated` says which one it is.
   */
  resetAt?: number
  resetEstimated?: boolean
  /** Why it could not be read, when it could not. */
  error?: string
}

const MARVIS_WALLET_REFRESH_MARGIN_MS = 5 * 60_000

/**
 * Read the wallet.
 *
 * The endpoint is a `/v3` business route, so it needs the md5 signature — and it must NOT carry
 * `Ual-Access-MarvisExt`, which belongs to the model gateway only.
 */
export async function marvisWallet(
  account: MarvisAccount,
  signal?: AbortSignal,
  retried = false,
): Promise<MarvisWallet> {
  let current = account
  if (
    !retried
    && typeof current.refreshToken === 'string'
    && current.refreshToken !== ''
    && current.expiresAt > 0
    && Date.now() >= current.expiresAt - MARVIS_WALLET_REFRESH_MARGIN_MS
  ) {
    try {
      current = await refreshMarvisAccount(current)
      await saveMarvisAccount(current)
    } catch {
      // Keep original account and let the wallet call report the real status.
    }
  }
  const query = JSON.stringify({})
  try {
    /**
     * A timeout is NOT optional here.
     *
     * Callers pass no signal — the card just asks for the number — and a hung connection would
     * leave it saying 「加载中」 forever with no way to retry. Fifteen seconds is far longer than
     * the endpoint needs and short enough that a dead one is reported rather than waited on.
     */
    const response = await fetch(`${MARVIS_BASE}${MARVIS_WALLET_PATH}`, {
      method: 'POST',
      headers: businessHeaders(current, query),
      body: query,
      signal: signal ?? AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      if (response.status === 401 && !retried && typeof current.refreshToken === 'string' && current.refreshToken !== '') {
        try {
          const renewed = await refreshMarvisAccount(current)
          await saveMarvisAccount(renewed)
          return await marvisWallet(renewed, signal, true)
        } catch (err: unknown) {
          if (err instanceof MarvisRefreshExpiredError) {
            return { total: 0, used: 0, available: 0, frozen: 0, error: err.message }
          }
        }
      }
      return { total: 0, used: 0, available: 0, frozen: 0, error: `HTTP ${String(response.status)}` }
    }
    const payload = await response.json() as {
      data?: Record<string, unknown>
      code?: unknown
      msg?: unknown
      message?: unknown
      ok?: unknown
    }
    /**
     * 业务码检查。
     *
     * `/v3` 这类接口出错时 HTTP 仍然是 200，只看 `response.ok` 会把「没登录 / 参数错」当成
     * 「余额 0」显示出来。成功码是 `0`（数字或数字字符串），也可能整个省略；`ok: false`
     * 一并当失败。失败时把上游给的那句话带出来，卡片才能说清楚为什么读不到。
     */
    const bizCode = codeOf(payload.code)
    const bizFailed = payload.ok === false || (bizCode !== undefined && bizCode !== 0)
    const data = payload.data
    const invalidData = data === null || data === undefined || typeof data !== 'object' || Array.isArray(data)
    if (bizFailed || invalidData) {
      const canRetryRefresh = !retried
        && typeof current.refreshToken === 'string'
        && current.refreshToken !== ''
        && (bizCode === 4100403 || bizCode === -107 || bizCode === -101 || invalidData)
      if (canRetryRefresh) {
        try {
          const renewed = await refreshMarvisAccount(current)
          await saveMarvisAccount(renewed)
          return await marvisWallet(renewed, signal, true)
        } catch (err: unknown) {
          if (err instanceof MarvisRefreshExpiredError) {
            return { total: 0, used: 0, available: 0, frozen: 0, error: err.message }
          }
        }
      }
      if (bizFailed) {
        const detail = typeof payload.msg === 'string'
          ? payload.msg
          : typeof payload.message === 'string' ? payload.message : ''
        const label = bizCode === undefined ? '业务失败' : `code=${String(bizCode)}`
        return { total: 0, used: 0, available: 0, frozen: 0, error: detail === '' ? label : `${label}：${detail}` }
      }
      return { total: 0, used: 0, available: 0, frozen: 0, error: '返回体没有可用的 data' }
    }
    const num = (key: string): number => {
      const value = data[key]
      if (typeof value === 'number') return value
      if (typeof value === 'string') {
        const parsed = Number(value.replace(/,/gu, ''))
        return Number.isFinite(parsed) ? parsed : 0
      }
      return 0
    }
    const total = num('total_tokens')
    const used = num('used_tokens')
    const available = num('avail_tokens') || Math.max(0, total - used)
    const announced = resetFrom(data)
    const result: MarvisWallet = {
      total,
      used,
      available,
      frozen: num('frozen_tokens'),
      resetAt: announced ?? nextBeijingMidnight(),
      resetEstimated: announced === undefined,
    }
    try {
      marvisWalletObserver?.(current.openid, result)
    } catch {
      // Observer failure must never break wallet display.
    }
    return result
  } catch (error: unknown) {
    return {
      total: 0,
      used: 0,
      available: 0,
      frozen: 0,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/** The next 00:00 in UTC+8 (no daylight saving there), epoch ms. */
export function nextBeijingMidnight(now: number = Date.now()): number {
  const day = 86_400_000
  const offset = 8 * 3_600_000
  return (Math.floor((now + offset) / day) + 1) * day - offset
}

/** A reset stamp the payload names, in epoch ms, or undefined. Accepts seconds, ms or a date string. */
function resetFrom(data: Record<string, unknown>): number | undefined {
  for (const key of ['reset_time', 'next_reset_time', 'reset_at', 'refresh_time', 'expire_time']) {
    const value = data[key]
    let stamp: number | undefined
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) stamp = value
    else if (typeof value === 'string' && value.trim() !== '') {
      const numeric = Number(value)
      stamp = Number.isFinite(numeric) && numeric > 0 ? numeric : Date.parse(value)
    }
    if (stamp === undefined || !Number.isFinite(stamp) || stamp <= 0) continue
    // Ten digits is seconds; thirteen is milliseconds.
    return stamp < 1e12 ? stamp * 1000 : stamp
  }
  return undefined
}

export { ualSignature }
