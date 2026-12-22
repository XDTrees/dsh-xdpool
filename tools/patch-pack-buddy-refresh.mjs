/**
 * Patch channel-pack: stop the WorkBuddy 30-minute `refreshAll` sweep.
 *
 * `src/index.ts` arms one timer for every provider:
 *
 *   const REFRESH_INTERVAL_MS = 30 * 60 * 1e3;
 *   const refreshTargets = [ ... ["workbuddy", (p) => workbuddy.refreshAll(p)] ... ];
 *
 * For WB that sweep re-hits the upstream refresh endpoint every half hour even
 * when nothing is near expiry, which is what keeps the WB accounts in a
 * refresh loop the user reports as "it keeps re-logging in". Removing the one
 * entry stops the timer only for WorkBuddy: every other provider keeps its
 * 30-minute renewal, and WB login plus the manual `refresh` /
 * `refreshAccountCredential` paths are untouched (they do not go through this
 * array).
 *
 * Idempotent: re-running finds the marker and stops. `--check` only reports.
 */
import { readFileSync, writeFileSync } from 'node:fs'

const PATH = 'vendor/channel-pack/pack.js'
const MARKER = '// [xdpool-local] WorkBuddy 定时 refreshAll 已暂停'
/**
 * One line, no newline, so the anchor is CRLF-agnostic. Matched against the
 * trimmed line so a `\r` from a CRLF checkout cannot hide it.
 */
const ANCHOR = '["workbuddy", (p) => workbuddy.refreshAll(p)],'
const INDENT = '    '

const COMMENT_LINES = [
  `${INDENT}${MARKER}（3.5.8）。`,
  `${INDENT}// 30 分钟一轮的批量续期会对 WB 账号反复打上游刷新接口；本版本只由登录与`,
  `${INDENT}// 手动刷新驱动（workbuddy.refresh / refreshAccountCredential 不受影响）。`,
  `${INDENT}// 其他渠道的定时续期保持原样。`,
  `${INDENT}// ${ANCHOR}`,
]

const check = process.argv.includes('--check')

/** Split on `\n` only, so each element keeps its `\r` and is written back verbatim. */
const lines = readFileSync(PATH, 'utf8').split('\n')
const hits = lines
  .map((line, index) => ({ line, index }))
  .filter(({ line }) => line.trim() === ANCHOR)

const patched = lines.some(line => line.includes(MARKER))

if (patched) {
  console.log(check ? 'wb-refresh patch present' : 'already patched')
  process.exit(0)
}

if (check) {
  console.log('wb-refresh patch missing')
  process.exit(1)
}

if (hits.length !== 1) {
  throw new Error(`expected 1 anchor, found ${String(hits.length)} — pack.js changed shape, re-derive the patch`)
}

const { index } = hits[0]
const eol = lines[index].endsWith('\r') ? '\r' : ''
lines[index] = COMMENT_LINES.map(text => `${text}${eol}`).join('\n')

writeFileSync(PATH, lines.join('\n'))
console.log('wb-refresh patch applied')
