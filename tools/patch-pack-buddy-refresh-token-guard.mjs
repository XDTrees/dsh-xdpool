/**
 * Patch channel-pack: never overwrite a usable token with an empty one.
 *
 * `BuddyAuth.refreshCredential()` writes whatever the refresh response carried:
 *
 *   access_token: token.accessToken,
 *   refresh_token: token.refreshToken,
 *   expires_at: token.expiresAt,
 *   refresh_expires_at: token.refreshExpiresAt,
 *
 * `parseTokenData()` returns `""` for every field the response omits, so one
 * refresh answer without `refreshToken` (or with a whitespace-only one) replaces
 * the stored credential with an empty refresh token. That is a one-way door:
 * the old token is gone, the new one cannot renew anything, and the account only
 * comes back through a fresh sign-in. This plugin already refuses the same write
 * on its own side (`src/upstream.ts` keeps the old value unless the answer is
 * non-empty) — the vendored lane simply never got the guard.
 *
 * The expiry fields get the same treatment: `""` is not "no expiry", it is "we
 * did not learn one", and writing it makes `shouldRefreshNow()` fire on every
 * run and makes a healthy account look expired to the host.
 *
 * `access_token` is different: an answer without one did not renew anything, so
 * the method throws instead of returning a half-written credential.
 *
 * Idempotent: re-running finds the marker and stops. `--check` only reports.
 */
import { readFileSync, writeFileSync } from 'node:fs'

const PATH = 'vendor/channel-pack/pack.js'
const MARKER = '// [xdpool-local] 空值保护（3.5.9）'

/** The one `refreshToken(...)` call inside `BuddyAuth.refreshCredential`. */
const TOKEN_LINE = 'const token = await refreshToken(credential, this.fetchImpl, void 0, this.product);'

/** The four-field assignment this patch replaces, as it ships upstream. */
const OLD_BLOCK = [
  'access_token: token.accessToken,',
  'refresh_token: token.refreshToken,',
  'expires_at: token.expiresAt,',
  'refresh_expires_at: token.refreshExpiresAt,',
]

const NEW_BLOCK = [
  `      ${MARKER}：缺失 / 空串 / 纯空白都不覆盖旧值。`,
  '      access_token: token.accessToken,',
  '      refresh_token: typeof token.refreshToken === "string" && token.refreshToken.trim().length > 0',
  '        ? token.refreshToken',
  '        : credential.refresh_token,',
  '      expires_at: typeof token.expiresAt === "string" && token.expiresAt.trim().length > 0',
  '        && (Number.isFinite(Number(token.expiresAt))',
  '          ? Number(token.expiresAt) > 0',
  '          : Number.isFinite(Date.parse(token.expiresAt)))',
  '        ? token.expiresAt',
  '        : credential.expires_at,',
  '      refresh_expires_at: typeof token.refreshExpiresAt === "string" && token.refreshExpiresAt.trim().length > 0',
  '        && (Number.isFinite(Number(token.refreshExpiresAt))',
  '          ? Number(token.refreshExpiresAt) > 0',
  '          : Number.isFinite(Date.parse(token.refreshExpiresAt)))',
  '        ? token.refreshExpiresAt',
  '        : credential.refresh_expires_at,',
]

const GUARD = [
  '    // [xdpool-local] 空 access_token 视为续期失败，不写回半条凭据（3.5.9）。',
  '    if (typeof token.accessToken !== "string" || token.accessToken.trim().length === 0) {',
  '      throw new Error("刷新 token 响应缺少 access_token，凭据未更新");',
  '    }',
]

const check = process.argv.includes('--check')

/** Split on `\n` only, so each element keeps its `\r` and is written back verbatim. */
const lines = readFileSync(PATH, 'utf8').split('\n')

const patched = lines.some(line => line.includes(MARKER))

if (patched) {
  console.log(check ? 'buddy-refresh-token guard present' : 'already patched')
  process.exit(0)
}

if (check) {
  console.log('buddy-refresh-token guard missing')
  process.exit(1)
}

const tokenAt = lines.findIndex(line => line.trim() === TOKEN_LINE)
const tokenHits = lines.filter(line => line.trim() === TOKEN_LINE).length
if (tokenHits !== 1) {
  throw new Error(`expected 1 refreshToken call in refreshCredential, found ${String(tokenHits)}`)
}

/** The block must sit directly under that call, or the patch is aimed at the wrong method. */
const blockStart = tokenAt + 3
const block = lines.slice(blockStart, blockStart + OLD_BLOCK.length)
const blockMatches = block.every((line, offset) => line.trim() === OLD_BLOCK[offset])
  && lines[tokenAt + 1]?.trim() === 'return {'
  && lines[tokenAt + 2]?.trim() === '...credential,'
if (!blockMatches) {
  throw new Error('refreshCredential field block is not where this patch expects it — re-derive the patch')
}
if (!block[0].startsWith('      ') || block[0].startsWith('       ')) {
  throw new Error('refreshCredential field block moved to an unexpected indentation — re-derive the patch')
}

lines.splice(blockStart, OLD_BLOCK.length, ...NEW_BLOCK)
lines.splice(tokenAt + 1, 0, ...GUARD)

writeFileSync(PATH, lines.join('\n'))
console.log(`patched ${PATH}: guarded refreshToken/expiresAt fields`)
