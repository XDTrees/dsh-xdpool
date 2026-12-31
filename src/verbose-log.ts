/**
 * Opt-in, forcibly redacted verbose upstream trace (`verbose.log`).
 *
 * Default OFF: when disabled (or overridden off by `DSH_XDPOOL_VERBOSE=0`),
 * callers get `undefined` from `startVerboseRequest` and `verboseEvent` returns
 * before touching the filesystem — zero extra disk I/O and zero console spam.
 *
 * WHAT IS WRITTEN (and what can never be written)
 *
 * - Method, host and path (query strings stripped — query API keys never land here),
 *   a random 12-hex requestId, channel, and sha256(uid)[:8] account fingerprint.
 * - An explicit allowlist of non-secret client header values (UA, X-Product,
 *   X-IDE-*, X-Client-*) plus length/format only for X-Conversation-* ids.
 *   Authorization, Cookie, X-Refresh-Token, X-Device-Token, X-Userinfo are never
 *   read or copied.
 * - Request body shape counts only (`model`, message count, `systemChars`,
 *   `toolsCount`, `stream`, total chars). Prompt/response content is never read
 *   into the log entry.
 * - Upstream status, content-type, elapsed/TTFT ms, and a classified + scrubbed
 *   short error summary (APISIX HTML 401 / invalid_token / 12153 / 11140 / 5xx).
 *
 * Rotation: `verbose.log` rotates to `verbose.log.1` at 2 MiB (at most ~4 MiB total).
 * Every path swallows its own errors so logging can never break a chat request.
 *
 * @module dsh-xdpool/verbose-log
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { pluginDataDir } from './ignored.ts'

export const VERBOSE_ENV_NAME = 'DSH_XDPOOL_VERBOSE'
export const VERBOSE_CONFIG_FILE = 'verbose-log.json'
export const VERBOSE_LOG_FILE_NAME = 'verbose.log'
export const VERBOSE_MAX_BYTES = 2 * 1024 * 1024
export const VERBOSE_MAX_LINE_CHARS = 2048
const CONFIG_TTL_MS = 2_000

const TRUE_ENV = new Set(['1', 'true', 'yes', 'on'])
const FALSE_ENV = new Set(['0', 'false', 'no', 'off'])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

const SAFE_HEADER_ALLOWLIST = [
  'User-Agent',
  'X-Product',
  'X-IDE-Name',
  'X-IDE-Type',
  'X-IDE-Version',
  'X-Client-Version',
  'X-Client-Platform',
  'X-Client-Product',
] as const

const SHAPE_ONLY_HEADERS = [
  'X-Conversation-ID',
  'X-Conversation-Request-ID',
  'X-Conversation-Message-ID',
  'X-Request-ID',
] as const

interface ConfigCacheEntry { value: boolean; checkedAt: number }
const configCache = new Map<string, ConfigCacheEntry>()
const sizeCache = new Map<string, number>()

export function verboseConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(pluginDataDir(env), VERBOSE_CONFIG_FILE)
}

export function verboseLogPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(pluginDataDir(env), VERBOSE_LOG_FILE_NAME)
}

function envOverride(env: NodeJS.ProcessEnv): boolean | undefined {
  const raw = env[VERBOSE_ENV_NAME]
  if (raw === undefined) return undefined
  const normalized = raw.trim().toLowerCase()
  if (TRUE_ENV.has(normalized)) return true
  if (FALSE_ENV.has(normalized)) return false
  return undefined
}

function readStoredEnabled(path: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return parsed !== null && typeof parsed === 'object' && (parsed as Record<string, unknown>)['enabled'] === true
  } catch {
    return false
  }
}

/** Whether verbose logging is currently active (env override > file setting, default off). */
export function isVerboseLoggingEnabled(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): boolean {
  const override = envOverride(env)
  if (override !== undefined) return override
  const path = verboseConfigPath(env)
  const hit = configCache.get(path)
  if (hit !== undefined && nowMs - hit.checkedAt < CONFIG_TTL_MS) return hit.value
  const value = readStoredEnabled(path)
  configCache.set(path, { value, checkedAt: nowMs })
  return value
}

/** Persist the switch atomically (0600) and refresh the in-process cache immediately. */
export function setVerboseLogging(value: boolean, env: NodeJS.ProcessEnv = process.env): void {
  const path = verboseConfigPath(env)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, `${JSON.stringify({ enabled: value, updatedAt: new Date().toISOString() }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, path)
  try { rmSync(tmp, { force: true }) } catch { /* already renamed */ }
  configCache.set(path, { value, checkedAt: Date.now() })
  if (value) verboseEvent({ event: 'verbose_log_switch', detail: 'verbose logging enabled' }, env)
}

/** Test-only reset of caches (does not touch files). */
export function resetVerboseLogForTests(): void {
  configCache.clear()
  sizeCache.clear()
}

/** Short non-reversible account fingerprint; never returns the raw uid. */
export function uidShortHash(uid: string | undefined): string | undefined {
  if (typeof uid !== 'string' || uid === '') return undefined
  return createHash('sha256').update(uid).digest('hex').slice(0, 8)
}

/**
 * Scrub token/email/phone/long-random strings and control characters from a short
 * diagnostic string. Applied before truncation as well as after.
 */
export function redactForLog(value: string, maxChars = 160): string {
  let text = value.replace(/[\u0000-\u001f\u007f]/gu, ' ')
  text = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/giu, 'Bearer [redacted]')
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/gu, '[redacted-jwt]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, '[redacted-email]')
    .replace(/\b1[3-9]\d{9}\b/gu, '[redacted-phone]')
    .replace(/((?:access_token|refresh_token|token|api_key|apikey|secret|uskey|password|key)\s*["']?\s*[:=]\s*["']?)[^\s"',;}]+/giu, '$1[redacted]')
    .replace(/\b[A-Za-z0-9_-]{28,}\b/gu, '[redacted-long]')
  const collapsed = text.replace(/\s+/gu, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, Math.max(0, maxChars - 1))}…`
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower && typeof headers[key] === 'string') return headers[key]
  }
  return undefined
}

/**
 * Explicit header allowlist: only known non-secret client identity headers by
 * value, and X-Conversation-* / X-Request-ID by `{ length, uuid }` shape ONLY.
 */
export function summarizeSafeHeaders(headers: Record<string, string>): Record<string, unknown> {
  const values: Record<string, string> = {}
  for (const name of SAFE_HEADER_ALLOWLIST) {
    const raw = headerValue(headers, name)
    if (raw !== undefined && raw !== '') values[name] = redactForLog(raw, 80)
  }
  const shapes: Record<string, { length: number; format: string }> = {}
  for (const name of SHAPE_ONLY_HEADERS) {
    const raw = headerValue(headers, name)
    if (raw === undefined) continue
    shapes[name] = { length: raw.length, format: UUID_RE.test(raw) ? 'uuid' : 'other' }
  }
  return { values, shapes }
}

function contentCharsOf(content: unknown): number {
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return 0
  let total = 0
  for (const part of content) {
    if (part !== null && typeof part === 'object' && typeof (part as Record<string, unknown>)['text'] === 'string') {
      total += ((part as Record<string, unknown>)['text'] as string).length
    }
  }
  return total
}

/** Body statistics ONLY: model label, counts and character lengths — never text. */
export function summarizeChatBodyShape(raw: string | undefined): Record<string, unknown> {
  if (raw === undefined) return { present: false }
  const base: Record<string, unknown> = { present: true, bodyChars: raw.length }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { ...base, parseable: true }
    const obj = parsed as Record<string, unknown>
    const messages = Array.isArray(obj['messages']) ? obj['messages'] : []
    let systemChars = 0
    for (const entry of messages) {
      if (entry === null || typeof entry !== 'object') continue
      const record = entry as Record<string, unknown>
      if (record['role'] === 'system') systemChars += contentCharsOf(record['content'])
    }
    const modelRaw = typeof obj['model'] === 'string' ? obj['model'] : undefined
    return {
      ...base,
      parseable: true,
      ...(modelRaw === undefined ? {} : { model: redactForLog(modelRaw, 60) }),
      messagesCount: messages.length,
      systemChars,
      toolsCount: Array.isArray(obj['tools']) ? obj['tools'].length : 0,
      stream: obj['stream'] === true,
    }
  } catch {
    return { ...base, parseable: false }
  }
}

export type ErrorSummaryKind =
  | 'apisix_html_401'
  | 'json_invalid_token'
  | 'code_12153'
  | 'code_11140'
  | 'http_5xx'
  | 'transport'
  | 'http_error'

export interface ErrorSummary {
  kind: ErrorSummaryKind
  status: number
  businessCode?: number
  snippet: string
}

/** Classify common upstream refusal shapes and produce a bounded scrubbed snippet. */
export function summarizeErrorBody(status: number, text: string): ErrorSummary {
  const isHtml = /<html\b|<!doctype\s+html|<title>401\s+Authorization\s+Required/iu.test(text)
  let kind: ErrorSummaryKind
  if (status === 401 && isHtml) kind = 'apisix_html_401'
  else if (/12153/u.test(text)) kind = 'code_12153'
  else if (/11140/u.test(text)) kind = 'code_11140'
  else if (/invalid_token|invalid_grant/iu.test(text)) kind = 'json_invalid_token'
  else if (status === 0) kind = 'transport'
  else if (status >= 500) kind = 'http_5xx'
  else kind = 'http_error'

  const codeMatch = /["']?(?:code|error_code)["']?\s*[:=]\s*(\d{3,8})/u.exec(text)
  const businessCode = codeMatch?.[1] === undefined ? undefined : Number.parseInt(codeMatch[1], 10)
  // Strip script/style bodies and HTML tags before scrubbing so error pages do not
  // fill the snippet with markup or inline scripts.
  const noScripts = text
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, ' ')
    .replace(/<[^>]{0,200}>/gu, ' ')
  const snippet = redactForLog(noScripts, 160)
  return {
    kind,
    status,
    ...(businessCode !== undefined && Number.isFinite(businessCode) ? { businessCode } : {}),
    snippet,
  }
}

function appendBoundedLine(path: string, lineText: string, maxBytes: number = VERBOSE_MAX_BYTES): void {
  let line = lineText
  if (line.length > VERBOSE_MAX_LINE_CHARS) line = `${line.slice(0, VERBOSE_MAX_LINE_CHARS - 16)}…"[truncated]"}`
  line += '\n'
  const lineBytes = Buffer.byteLength(line, 'utf8')
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  let currentSize = sizeCache.get(path)
  if (currentSize === undefined) {
    try {
      currentSize = existsSync(path) ? statSync(path).size : 0
    } catch {
      currentSize = 0
    }
  }
  if (currentSize > 0 && currentSize + lineBytes > maxBytes) {
    const rotated = `${path}.1`
    try {
      rmSync(rotated, { force: true })
      renameSync(path, rotated)
      currentSize = 0
    } catch {
      // If rotation fails (e.g. lock), fall back to truncating the active file so
      // growth is still strictly bounded rather than unbounded.
      try {
        writeFileSync(path, '', { encoding: 'utf8', mode: 0o600 })
        currentSize = 0
      } catch {
        sizeCache.delete(path)
        return
      }
    }
  }
  appendFileSync(path, line, { encoding: 'utf8', mode: 0o600 })
  sizeCache.set(path, currentSize + lineBytes)
}

function emitEntry(entry: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    let json = JSON.stringify(entry)
    if (json.length > VERBOSE_MAX_LINE_CHARS) {
      // Never truncate inside a JSON escape in a way that corrupts parsing: drop
      // optional error detail first, then write a minimal well-formed line.
      const { error: _error, ...withoutError } = entry
      json = JSON.stringify({ ...withoutError, truncated: true })
    }
    appendBoundedLine(verboseLogPath(env), `${new Date().toISOString()} ${json}`)
    return true
  } catch {
    return false
  }
}

export interface VerboseRequestContext {
  readonly requestId: string
  readonly channel: string
  readonly method: string
  readonly host: string
  readonly path: string
  readonly headers: Record<string, unknown>
  readonly body: Record<string, unknown>
  readonly uidHash?: string
  readonly startedAtMs: number
}

/**
 * Begin a verbose trace for one upstream call. Returns `undefined` immediately
 * when disabled — callers pass the context to `finishVerboseRequest`.
 */
export function startVerboseRequest(input: {
  url: string
  method: string
  headers: Record<string, string>
  body?: string | undefined
  uid?: string | undefined
  channel?: string | undefined
  nowMs?: number | undefined
}): VerboseRequestContext | undefined {
  if (!isVerboseLoggingEnabled()) return undefined
  let host = ''
  let path = '/'
  let channel = input.channel ?? 'wb'
  try {
    const parsed = new URL(input.url)
    host = parsed.hostname
    path = parsed.pathname // pathname excludes search/query — never log query keys
    if (input.channel === undefined) channel = host.endsWith('workbuddy.ai') || host.endsWith('codebuddy.ai') ? 'global' : 'cn'
  } catch {
    // Non-URL string: keep host empty and generic path, never the raw string.
    path = '[unparseable-url]'
  }
  const uidHash = uidShortHash(input.uid)
  return {
    requestId: randomBytes(6).toString('hex'),
    channel,
    method: input.method.toUpperCase(),
    host: redactForLog(host, 80),
    path: redactForLog(path, 160),
    headers: summarizeSafeHeaders(input.headers),
    body: summarizeChatBodyShape(input.body),
    ...(uidHash === undefined ? {} : { uidHash }),
    startedAtMs: input.nowMs ?? Date.now(),
  }
}

/** Record the outcome of an upstream request previously started with startVerboseRequest. */
export function finishVerboseRequest(
  ctx: VerboseRequestContext | undefined,
  result: {
    ok: boolean
    status: number
    contentType?: string | null
    ttftMs?: number
    elapsedMs?: number
    errorText?: string
    outcomeKind?: string
  },
  nowMs: number = Date.now(),
): void {
  if (ctx === undefined) return
  const elapsedMs = result.elapsedMs ?? Math.max(0, nowMs - ctx.startedAtMs)
  emitEntry({
    event: 'upstream_chat',
    requestId: ctx.requestId,
    channel: ctx.channel,
    method: ctx.method,
    host: ctx.host,
    path: ctx.path,
    ...(ctx.uidHash === undefined ? {} : { uidHash: ctx.uidHash }),
    req: { headers: ctx.headers, body: ctx.body },
    ok: result.ok,
    status: result.status,
    contentType: result.contentType == null ? '' : redactForLog(result.contentType, 60),
    ...(result.ttftMs === undefined ? {} : { ttftMs: Math.max(0, Math.round(result.ttftMs)) }),
    elapsedMs: Math.max(0, Math.round(elapsedMs)),
    ...(result.outcomeKind === undefined ? {} : { outcomeKind: redactForLog(result.outcomeKind, 40) }),
    ...(result.errorText !== undefined ? { error: summarizeErrorBody(result.status, result.errorText) } : {}),
  })
}

/** Log one non-request decision event (refresh / rotate / circuit / skip). No-op when off. */
export function verboseEvent(input: {
  event: string
  channel?: string | undefined
  uid?: string | undefined
  status?: number | undefined
  reason?: string | undefined
  detail?: string | undefined
}, env: NodeJS.ProcessEnv = process.env): void {
  if (!isVerboseLoggingEnabled(env)) return
  const uidHash = uidShortHash(input.uid)
  emitEntry({
    event: redactForLog(input.event, 48),
    ...(input.channel === undefined ? {} : { channel: redactForLog(input.channel, 24) }),
    ...(uidHash === undefined ? {} : { uidHash }),
    ...(input.status === undefined ? {} : { status: input.status }),
    ...(input.reason === undefined ? {} : { reason: redactForLog(input.reason, 80) }),
    ...(input.detail === undefined ? {} : { detail: redactForLog(input.detail, 160) }),
  }, env)
}

/** Test-only helper to exercise rotation with a tiny byte cap on an arbitrary tmp path. */
export function appendVerboseLineForTest(path: string, line: string, maxBytes: number): void {
  appendBoundedLine(path, line, maxBytes)
}
