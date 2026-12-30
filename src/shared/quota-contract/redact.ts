/**
 * Privacy-safe snapshot export + offline fixture replay.
 *
 * Adapts src/client/privacy-mask.ts and closes the Hub `row.id || access` leak:
 * token-shaped values in ANY string position (including accountId / id) are
 * replaced by `<REDACTED>`, never merely prefix-truncated.
 */

import type { BridgeQuotaSnapshot } from './schema.ts'
import { validateBridgeQuotaSnapshot, type SnapshotValidationResult } from './schema.ts'

const REDACTED = '<REDACTED>'
const SECRET_PREFIX_RE = /^(sk-[a-z0-9_-]{4,}|oc_s[a-z0-9_-]*|ms-[a-z0-9_-]+|gh[pous]_[a-z0-9_]+|AIza[a-z0-9_-]{8,}|xox[bpas]-[a-z0-9-]+|Bearer\s+\S+)/iu
const JWT_RE = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/gu
const JWT_TEST_RE = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/u
const INLINE_SECRET_RE = /(Bearer\s+[A-Za-z0-9._~+/-]{8,}=*|sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,})/giu
const HEX_TOKEN_RE = /^(?:0x)?[a-f0-9]{24,}$/iu
const OPAQUE_TOKEN_RE = /^[A-Za-z0-9_-]{24,}={0,2}$/u
const LONG_ID_RE = /^[a-f0-9-]{16,}$/iu
const EMAIL_IN_TEXT_RE = /([a-zA-Z0-9._%+-]+)@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/gu
const PHONE_RE = /(\+?86[-\s]?)?(1[3-9]\d)(\d{4})(\d{4})/gu
const IAM_RE = /iam::[a-z0-9]+:user:[a-z0-9_-]+/giu

const SECRET_KEY_NAMES = new Set([
  'authorization', 'cookie', 'cookies', 'set-cookie', 'proxy-authorization',
  'token', 'tokens', 'accesstoken', 'access_token', 'refreshtoken', 'refresh_token',
  'apikey', 'api_key', 'api-key', 'key', 'apiKey', 'secret', 'clientsecret', 'client_secret',
  'password', 'passwd', 'credential', 'credentials', 'privatekey', 'private_key', 'access',
])
const IDENTITY_KEYS = new Set(['label', 'user', 'alias', 'username', 'accountname', 'displayname', 'email'])

function normalizeKey(key: string): string {
  return key.trim().toLowerCase().replace(/[\s_-]/gu, '')
}

function isSecretKey(key: string): boolean {
  return SECRET_KEY_NAMES.has(key.toLowerCase()) || SECRET_KEY_NAMES.has(normalizeKey(key))
}

export function maskEmail(value: string): string {
  const trimmed = value.trim()
  const at = trimmed.indexOf('@')
  if (at <= 0 || trimmed.indexOf('@', at + 1) !== -1) return trimmed
  const local = trimmed.slice(0, at)
  const domain = trimmed.slice(at + 1)
  if (!domain.includes('.')) return trimmed
  if (local.length <= 2) return `${local[0] ?? '*'}*@${domain}`
  return `${local[0]}***${local[local.length - 1]}@${domain}`
}

export function looksLikeTokenValue(value: string): boolean {
  const s = value.trim()
  if (s === '') return false
  return SECRET_PREFIX_RE.test(s) || JWT_TEST_RE.test(s) || HEX_TOKEN_RE.test(s) || OPAQUE_TOKEN_RE.test(s) || LONG_ID_RE.test(s)
}

function maskIdentifierValue(value: string): string {
  const s = value.trim()
  if (s === '') return ''
  if (s.includes('@')) {
    const masked = s.replace(EMAIL_IN_TEXT_RE, (full) => maskEmail(full))
    if (masked !== s) return masked
  }
  if (s.length <= 2) return `${s[0] ?? '*'}*`
  if (s.length <= 6) return `${s[0]}***${s[s.length - 1]}`
  return `${s.slice(0, 2)}***${s.slice(-2)}`
}

function scrubText(value: string): string {
  let out = value
  // Reset stateful regex lastIndex before each use by calling matchAll/replace (replace resets automatically for /g).
  out = out.replace(JWT_RE, REDACTED)
  out = out.replace(INLINE_SECRET_RE, REDACTED)
  if (looksLikeTokenValue(out)) return REDACTED
  out = out.replace(EMAIL_IN_TEXT_RE, (full) => maskEmail(full))
  out = out.replace(PHONE_RE, (_m, pfx: string | undefined, head: string, _mid: string, tail: string) => `${pfx ?? ''}${head}****${tail}`)
  out = out.replace(IAM_RE, (m) => `${m.slice(0, 9)}***${m.slice(-4)}`)
  return out
}

function redactValue(value: unknown, keyContext: string, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    const scrubbed = scrubText(value)
    if (scrubbed === REDACTED || scrubbed !== value) {
      // If an identity string had a short raw name replaced inside surrounding text, mask remainder safely below.
      return scrubbed
    }
    const normalizedKey = normalizeKey(keyContext)
    const identityField = IDENTITY_KEYS.has(normalizedKey) || normalizedKey === 'accountid'
    if (identityField) return maskIdentifierValue(scrubbed)
    // Short opaque/non-email account ids under generic `id` are masked too; long readable ids stay correlatable.
    if (normalizedKey === 'id' && scrubbed.trim().length <= 6) return maskIdentifierValue(scrubbed)
    return scrubbed
  }
  if (value === null || typeof value !== 'object') {
    return typeof value === 'number' && !Number.isFinite(value) ? null : value
  }
  if (seen.has(value)) return '<CIRCULAR>'
  seen.add(value)
  if (Array.isArray(value)) {
    const arr = value.map((item) => redactValue(item, keyContext, seen))
    seen.delete(value)
    return arr
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSecretKey(k)) continue
    // `snapshotId` is a public SHA-256 content fingerprint, not a bearer secret.
    if (k === 'snapshotId' && typeof v === 'string') { out[k] = v; continue }
    out[k] = redactValue(v, k, seen)
  }
  seen.delete(value)
  return out
}

/** Lossy, safe-for-diagnostics snapshot copy. Original input is never mutated. */
export function redactSnapshot(snapshot: BridgeQuotaSnapshot): BridgeQuotaSnapshot {
  return redactValue(snapshot, '$', new WeakSet<object>()) as BridgeQuotaSnapshot
}

export interface DiagnosticSnapshotExport {
  format: 'xdpool-bridge-diagnostic/1'
  exportedAt: string
  meta: Record<string, unknown>
  snapshot: BridgeQuotaSnapshot
}

export function exportDiagnosticSnapshot(snapshot: BridgeQuotaSnapshot, meta: Record<string, unknown> = {}): DiagnosticSnapshotExport {
  const rawExportedAt = meta.exportedAt
  const exportedAt = typeof rawExportedAt === 'string' && Number.isFinite(Date.parse(rawExportedAt))
    ? rawExportedAt
    : new Date().toISOString()
  const cleanMeta = redactValue({ ...meta, exportedAt: undefined }, '$meta', new WeakSet<object>())
  const metaRecord = cleanMeta !== null && typeof cleanMeta === 'object' && !Array.isArray(cleanMeta)
    ? cleanMeta as Record<string, unknown>
    : {}
  return {
    format: 'xdpool-bridge-diagnostic/1',
    exportedAt,
    meta: metaRecord,
    snapshot: redactSnapshot(snapshot),
  }
}

export type LoadFixtureResult = SnapshotValidationResult

/** Parse JSON (or object), validate schema FIRST, then optionally redact. Never throws on bad JSON/schema. */
export function loadFixtureSnapshot(raw: string | unknown, options: { redact?: boolean } = {}): LoadFixtureResult {
  let parsed: unknown = raw
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw) as unknown
    } catch (err) {
      return {
        ok: false,
        code: 'SCHEMA_MISMATCH',
        issues: [{ path: '$', message: `JSON 解析失败：${err instanceof Error ? err.message : String(err)}` }],
      }
    }
  }
  const checked = validateBridgeQuotaSnapshot(parsed)
  if (!checked.ok) return checked
  return { ok: true, value: options.redact === true ? redactSnapshot(checked.value) : checked.value }
}
