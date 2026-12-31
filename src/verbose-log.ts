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
 * Rotation: `verbose.log` rotates through `verbose.log.1` and `verbose.log.2` at
 * 5 MiB per file (3 files total, at most ~15 MiB).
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
export const VERBOSE_MAX_BYTES = 5 * 1024 * 1024
/** Total retained files including the active `verbose.log` (active + `.1` + `.2`). */
export const VERBOSE_MAX_FILES = 3
export const VERBOSE_MAX_LINE_CHARS = 4096
export const VERBOSE_SNIPPET_MAX_CHARS = 512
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
export function redactForLog(value: string, maxChars = VERBOSE_SNIPPET_MAX_CHARS): string {
  let text = value.replace(/[\u0000-\u001f\u007f]/gu, ' ')
  text = text
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, ' ')
    .replace(/<[^>]{0,200}>/gu, ' ')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/giu, '[redacted-bearer]')
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/gu, '[redacted-jwt]')
    .replace(/((?:Cookie)\s*[:=]\s*)\\?["']?[^\n"']+/giu, '$1[redacted-cookie]')
    .replace(/\b(cf_clearance|sessionid|session|sessdata|sid)\s*=\s*[^\s;,"'}\\]+/giu, '$1=[redacted]')
    .replace(/((?:access_token|refresh_token|token|api_key|apikey|secret|uskey|password|key|qimei36|qimei|request_id|requestid)\s*\\?["']?\s*[:=]\s*)\\?["']?[^\s"',;}\\]+/giu, '$1[redacted]')
    .replace(/(\b(?:uid|openid)\s*\\?["']?\s*[:=]\s*)\\?["']?[^\s"',;}\\]+/giu, '$1[redacted]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, '[redacted-email]')
    .replace(/\b1[3-9]\d{9}\b/gu, '[redacted-phone]')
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

/**
 * Model IDs are identifiers, not free-form prompts: hyphenated IDs such as
 * `deepseek-v4-1-flash-261017-antidowngrade` (38 chars of `[A-Za-z0-9-]`) would otherwise hit
 * `redactForLog`'s 28-char `[redacted-long]` rule. Allow the normal model-ID charset and length
 * budget verbatim, but reject anything containing whitespace/`=`/quotes, bearer/token/api-key
 * markers, JWT/hex-token shapes or overlong values.
 */
export function modelLabelForLog(value: string): string {
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > 128) return '[redacted-model]'
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u.test(trimmed)) return '[redacted-model]'
  if (/^(?:eyJ)/u.test(trimmed) || /^[0-9a-f]{32,}$/iu.test(trimmed)) return '[redacted-model]'
  if (/(?:bearer|token|secret|password|api[_-]?key|qimei)/iu.test(trimmed)) return '[redacted-model]'
  return trimmed
}

/**
 * Enum / reason codes (`risk_circuit_trip` reason `401_12153_after_token_refresh` is 29 chars)
 * are machine identifiers, not free-form text: allow safe snake/short codes (segments <= 16 chars,
 * no separators/whitespace, not JWT/bearer/secret prefixes) verbatim past `redactForLog`'s 28-char
 * random-token rule; everything else falls back to normal redaction.
 */
export function reasonCodeForLog(value: string, maxChars = 80): string {
  const budget = Math.max(1, Math.min(80, Math.trunc(maxChars)))
  const trimmed = value.trim()
  if (
    trimmed !== ''
    && trimmed.length <= budget
    && /^[A-Za-z0-9][A-Za-z0-9_]*$/u.test(trimmed)
    && !/^eyJ/iu.test(trimmed)
    && !/^(?:sk[-_]|bearer)/iu.test(trimmed)
    && !/(?:password|secret|api[_-]?key)/iu.test(trimmed)
    && trimmed.split('_').every(part => part.length <= 16)
  ) {
    return trimmed
  }
  return redactForLog(value, budget)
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
      ...(modelRaw === undefined ? {} : { model: modelLabelForLog(modelRaw) }),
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

  const codeMatch = /["']?(?:code|error_code)["']?\s*[:=]\s*["']?(\d{3,8})/u.exec(text)
  const businessCode = codeMatch?.[1] === undefined ? undefined : Number.parseInt(codeMatch[1], 10)
  // redactForLog strips script/style bodies, HTML tags and secrets BEFORE cutting
  // at VERBOSE_SNIPPET_MAX_CHARS so a long `extError.message` survives intact.
  const snippet = redactForLog(text, VERBOSE_SNIPPET_MAX_CHARS)
  return {
    kind,
    status,
    ...(businessCode !== undefined && Number.isFinite(businessCode) ? { businessCode } : {}),
    snippet,
  }
}

function appendBoundedLine(path: string, lineText: string, maxBytes: number = VERBOSE_MAX_BYTES): void {
  const line = `${lineText}\n`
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
    try {
      // Keep VERBOSE_MAX_FILES total files (active + .1 + .2 by default): drop the
      // oldest slot first, shift the rest up one slot, then move active to `.1`.
      rmSync(`${path}.${VERBOSE_MAX_FILES - 1}`, { force: true })
      for (let slot = VERBOSE_MAX_FILES - 1; slot >= 2; slot -= 1) {
        const from = `${path}.${slot - 1}`
        if (existsSync(from)) renameSync(from, `${path}.${slot}`)
      }
      if (existsSync(path)) renameSync(path, `${path}.1`)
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
    const prefix = `${new Date().toISOString()} `
    const maxJsonChars = VERBOSE_MAX_LINE_CHARS - prefix.length
    let json = JSON.stringify(entry)
    if (json.length > maxJsonChars) {
      // Never string-slice JSON (would break escaping/quotes). Drop `error` first,
      // then fall back to a minimal well-formed line that always fits the budget.
      const { error: _error, ...withoutError } = entry
      json = JSON.stringify({ ...withoutError, truncated: true })
      if (json.length > maxJsonChars) {
        json = JSON.stringify({
          event: typeof entry['event'] === 'string' ? redactForLog(entry['event'], 48) : 'verbose',
          truncated: true,
        })
      }
    }
    appendBoundedLine(verboseLogPath(env), `${prefix}${json}`)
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
    ...(input.reason === undefined ? {} : { reason: reasonCodeForLog(input.reason, 80) }),
    ...(input.detail === undefined ? {} : { detail: redactForLog(input.detail, 160) }),
  }, env)
}

/** Write one pre-built verbose entry (re-checks the switch; swallows all I/O errors). */
export function writeVerboseEntry(
  entry: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): void {
  try {
    if (!isVerboseLoggingEnabled(env)) return
    emitEntry(entry, env)
  } catch { /* logging must never break the caller */ }
}

/** Record the terminal state of a stream previously logged as `upstream_chat`. */
export function finishVerboseStreamEnd(
  ctx: VerboseRequestContext | undefined,
  input: { ttftMs?: number | undefined; totalMs: number; outcome: 'eof' | 'abort' | 'error' },
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (ctx === undefined) return
  const ttftMs = input.ttftMs === undefined ? undefined : Math.max(0, Math.round(input.ttftMs))
  writeVerboseEntry({
    event: 'upstream_chat_end',
    requestId: ctx.requestId,
    channel: ctx.channel,
    ...(ttftMs === undefined ? {} : { ttftMs }),
    totalMs: Math.max(ttftMs ?? 0, Math.max(0, Math.round(input.totalMs))),
    outcome: input.outcome,
  }, env)
}

/**
 * WorkBuddy quota / catalog / checkin / token-refresh probe trace. Only host and
 * pathname are taken from `url` (query strings dropped); `snippet` is produced
 * by `summarizeErrorBody` (HTML strip + redaction + 512-char bound).
 */
export function verboseProbeEvent(input: {
  action: string
  channel?: string | undefined
  url?: string | undefined
  uid?: string | undefined
  ok: boolean
  status: number
  errorKind?: string | undefined
  businessCode?: number | undefined
  elapsedMs: number
  errorText?: string | undefined
  source?: string | undefined
}, env: NodeJS.ProcessEnv = process.env): void {
  try {
    if (!isVerboseLoggingEnabled(env)) return
    let host = ''
    let path = '/'
    if (input.url !== undefined) {
      try {
        const parsed = new URL(input.url)
        host = parsed.hostname
        path = parsed.pathname
      } catch {
        host = ''
        path = '[unparseable-url]'
      }
    }
    const uidHash = uidShortHash(input.uid)
    const includeSnippet = input.errorText !== undefined || !input.ok
    const errorKind = input.errorKind ?? (input.ok ? undefined : summarizeErrorBody(input.status, input.errorText ?? '').kind)
    emitEntry({
      event: redactForLog(input.action, 32),
      action: redactForLog(input.action, 32),
      ...(input.channel === undefined ? {} : { channel: redactForLog(input.channel, 24) }),
      ...(uidHash === undefined ? {} : { uidHash }),
      host: redactForLog(host, 80),
      path: redactForLog(path, 160),
      ok: input.ok,
      status: Math.round(input.status),
      ...(errorKind === undefined ? {} : { errorKind: redactForLog(errorKind, 40) }),
      ...(input.businessCode === undefined || !Number.isFinite(input.businessCode) ? {} : { businessCode: Math.round(input.businessCode) }),
      elapsedMs: Math.max(0, Math.round(input.elapsedMs)),
      ...(input.source === undefined ? {} : { source: redactForLog(input.source, 16) }),
      ...(includeSnippet ? { snippet: summarizeErrorBody(input.status, input.errorText ?? '').snippet } : {}),
    }, env)
  } catch { /* logging must never break a probe */ }
}

/** Test-only helper to exercise rotation with a tiny byte cap on an arbitrary tmp path. */
export function appendVerboseLineForTest(path: string, line: string, maxBytes: number): void {
  appendBoundedLine(path, line, maxBytes)
}
