/**
 * Unified privacy masking helpers for XDPool × Magpie UI.
 *
 * Security rule:
 * - Secrets (API keys, bearer/access tokens, gateway keys) ALWAYS stay masked
 *   regardless of the UI privacy toggle.
 * - Non-secret PII (emails, phone numbers, account labels, user IDs) are masked
 *   by default and can be revealed on demand during the current view session.
 */

const SECRET_PREFIX_RE = /^(sk-|oc_s|ms-|ghp_|gho_|AIza|xox[bpas]-|Bearer\s+)/iu
const EMAIL_RE = /^([^@\s]+)@([^@\s]+)$/u
const PHONE_RE = /(\+?86[-\s]?)?(1[3-9]\d)(\d{4})(\d{4})/gu
const IAM_RE = /iam::[a-z0-9]+:user:[a-z0-9_-]+/giu

export function looksLikeSecret(value: string): boolean {
  const s = value.trim()
  if (s === '') return false
  if (SECRET_PREFIX_RE.test(s)) return true
  if (s.includes('…') && /^[a-z0-9_-]{2,12}…[a-z0-9_-]{2,8}$/iu.test(s)) return true
  return false
}

export function maskSecret(value: string): string {
  const s = value.trim()
  if (s === '') return ''
  if (s.includes('…') || s.includes('***')) return s
  if (s.length <= 8) return `${s.slice(0, 2)}****`
  return `${s.slice(0, 4)}…${s.slice(-4)}`
}

export function maskEmail(value: string): string {
  const trimmed = value.trim()
  const match = EMAIL_RE.exec(trimmed)
  if (!match) return trimmed
  const local = match[1] ?? ''
  const domain = match[2] ?? ''
  if (local.length <= 2) return `${local[0] ?? '*'}*@${domain}`
  return `${local[0]}***${local[local.length - 1]}@${domain}`
}

export function maskIdentifier(value: string): string {
  const s = value.trim()
  if (s === '') return ''
  if (looksLikeSecret(s)) return maskSecret(s)
// Email inside text like "user@example.com (GitHub)"
  const replacedEmails = s.replace(/([a-zA-Z0-9._%+-]+)@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/gu, (full) => maskEmail(full))
  const replacedPhones = replacedEmails.replace(PHONE_RE, (_m, pfx, head, _mid, tail) => `${pfx ?? ''}${head}****${tail}`)
  const replacedIam = replacedPhones.replace(IAM_RE, (m) => `${m.slice(0, 9)}***${m.slice(-4)}`)
  if (replacedIam !== s) return replacedIam
  // Long UUID or opaque user ID
  if (/^[a-f0-9-]{16,}$/iu.test(s) || /^Raccoon-[a-z0-9-]{10,}$/iu.test(s)) {
    return `${s.slice(0, 6)}***${s.slice(-4)}`
  }
  if (s.length <= 2) return `${s[0]}*`
  if (s.length <= 5) return `${s[0]}**${s[s.length - 1]}`
  return `${s.slice(0, 2)}***${s.slice(-2)}`
}

/**
 * Format a potentially sensitive non-secret field (account name, email, user ID,
 * gateway key label). Secrets are always kept masked even when `revealed=true`.
 */
export function displaySensitive(value: string | undefined, revealed: boolean): string {
  if (typeof value !== 'string' || value.trim() === '') return ''
  if (looksLikeSecret(value)) return maskSecret(value)
  return revealed ? value : maskIdentifier(value)
}

/** Mask auth summary lines such as "signed in as user@example.com" or "sk-t…0000". */
export function displayAuthSummary(summary: string | undefined, revealed: boolean): string {
  if (typeof summary !== 'string' || summary.trim() === '') return ''
  const trimmed = summary.trim()
  if (looksLikeSecret(trimmed)) return maskSecret(trimmed)
  if (revealed) return trimmed
  const signedIn = /^(signed in as\s+)(.+)$/iu.exec(trimmed)
  if (signedIn) return `${signedIn[1]}${maskIdentifier(signedIn[2] ?? '')}`
  return maskIdentifier(trimmed)
}
