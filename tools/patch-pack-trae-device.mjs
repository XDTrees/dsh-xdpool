/**
 * Give a fresh Trae CN sign-in the device shape its own client registers:
 * a 15-digit `device_id` that never starts with 0, and a 64-hex `machine_id`.
 *
 * Upstream evidence (magpie-community/plugins#2354, measured 2026-12-11): the
 * official Trae CN client registers a 15-digit device id plus a 64-hex
 * (32-byte) machine id. On one account in one hour, no client installed, a
 * fresh 15/64 sign-in answered `llm_utils_chat` 200 while a fresh 16/32 one
 * answered 4011 (surfaced as 429) on both the plain and the encrypted path.
 * Nothing here reads the client's `storage.json`, and the transport stays
 * `llm_utils_chat` — the device shape alone decides that refusal.
 *
 * Maintenance: re-run this script after every re-vendor of `channel-pack`.
 * Once the vendored bundle itself ships the Trae CN device-shape fix, delete
 * this script and the local patch, keeping the behaviour tests.
 *
 * Before this patch the pack minted a 32-hex device id and a 32-hex machine id
 * for every channel account; both are now Trae CN's own shape (this pack has no
 * Trae Global product, so there is no 19/32 case to preserve).
 *
 * An auth stored with the old shape is deliberately NOT rebound in place:
 * swapping `device_id` under an existing token makes Trae answer 1001, and
 * signing the account out automatically would cut off an auth that still works.
 * The owner signs in again to pick up the new shape. The same 4011 can also be
 * account-level risk control (`ABNORMAL_ACCOUNT_LIMIT`); this patch only fixes
 * the device-shape mismatch.
 *
 * A rotated machine id (`DSH_TRAE_ROTATE_MACHINE_ID=1`) keeps the same shape:
 * it used to be truncated to 32 hex, which no longer matches the 64-hex
 * machine_id every other path sends.
 *
 * Idempotent: every replacement first checks whether its patched text is
 * already present, so re-running on a bundle that has some/all steps applied
 * only fills in the missing ones.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
const PACK = join(ROOT, 'vendor', 'channel-pack', 'pack.js')

const raw = readFileSync(PACK, 'utf8')
const eol = raw.includes('\r\n') ? '\r\n' : '\n'
let text = raw.replaceAll('\r\n', '\n')
let changed = false

function replaceOnce(from, to, label) {
  if (text.includes(to)) {
    console.log(`already applied ${label}`)
    return
  }
  const first = text.indexOf(from)
  if (first === -1) throw new Error(`${label}: anchor missing — pack layout moved`)
  if (text.indexOf(from, first + 1) !== -1) throw new Error(`${label}: anchor is not unique`)
  text = text.slice(0, first) + to + text.slice(first + from.length)
  changed = true
  console.log(`patched ${label}`)
}

// 1. The trae module needs randomBytes for the 64-hex machine id. The bundle
//    already imports node:crypto here, so extend that import with a local alias
//    instead of relying on another module's binding surviving re-vendoring.
replaceOnce(
  'import { createHash as createHash3 } from "node:crypto";',
  'import { createHash as createHash3, randomBytes as randomBytesTrae, randomInt as randomIntTrae } from "node:crypto";',
  'trae crypto import',
)

// 2. Fresh sign-ins mint the client's shape.
replaceOnce(
  `function generateMachineId() {
  const buf = new Uint8Array(16);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}
function generateDeviceId() {
  const buf = new Uint8Array(16);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}`,
  `// [xdpool-local] traeCnDeviceShape — see tools/patch-pack-trae-device.mjs
//
// Trae CN 客户端注册的是「15 位、首位非 0 的 device_id + 64 hex（32 字节）
// machine_id」。同账号同时段、未装官方客户端的对照实测（plugins#2354，
// 2026-12-11）：新登录的 15/64 调 llm_utils_chat 返回 200，旧的 16/32 在
// 明文与加密两条路径都返回 4011（前端按 429 展示）。旧实现这里生成的是
// 两个 32-hex 值，形状与客户端不一致。
//
// 旧形状的已存凭证**不原地改绑**：换掉 device_id 会让旧 token 报 1001，
// 自动登出又会打断本来还能用的凭证 —— 由用户重新登录来换成新形状。
// 4011 也可能对应账号级风控（ABNORMAL_ACCOUNT_LIMIT），本修复只解决设备
// 指纹形状不匹配这一类。
function generateMachineId() {
  return randomBytesTrae(32).toString("hex");
}
function generateDeviceId() {
  // crypto.randomInt 按位取 1-9 / 0-9，避免 randomBytes 取模的偏差；
  // 首位 1-9、后 14 位 0-9，长度严格为 15。
  const digits = [String(randomIntTrae(1, 10))];
  for (let i = 0; i < 14; i++) digits.push(String(randomIntTrae(0, 10)));
  return digits.join("");
}`,
  'Trae CN device generators',
)

// 3. Check-in prefers the account's own 15-digit device id. Older 16-digit /
//    32-hex credentials keep the existing derived 15-digit id, unchanged.
replaceOnce(
  `function traeCheckinHeaders(credential, product, userId) {
  const deviceId = deriveDeviceId15(userId);`,
  `function traeCheckinHeaders(credential, product, userId) {
  const deviceId = traeCheckinDeviceId(credential, userId);`,
  'check-in device selection',
)

replaceOnce(
  `function deriveDeviceId15(userId) {
  return seededDigits(15, userId, "devid");
}`,
  `function deriveDeviceId15(userId) {
  const digits = seededDigits(15, userId, "devid");
  // 派生值同样要满足「15 位、首位非 0」，否则签到设备形状又不对。
  return digits[0] === "0" ? \`\${1 + Number(digits[1] ?? "0") % 9}\${digits.slice(1)}\` : digits;
}
// [xdpool-local] traeCnDeviceShape — 签到设备 id。
//
// 已按新形状登录（15 位、首位非 0）的账号直接复用自己的 device_id；
// 旧的 16 位 / 32-hex 凭证不原地改绑，仍按 uid 派生一个 15 位 id
// （与旧行为一致），保证旧账号的签到不断。
function traeCheckinDeviceId(credential, userId) {
  const own = typeof credential?.device_id === "string" ? credential.device_id.trim() : "";
  return /^[1-9]\\d{14}$/.test(own) ? own : deriveDeviceId15(userId);
}`,
  'check-in device helper',
)

// 4. A rotated machine id keeps the length it was signed in with: 32 hex for
//    an old auth, 64 hex for a new one. The old code always sliced to 32 hex,
//    which shortened a new account's machine id (and mismatched the client).
replaceOnce(
  'function deriveRotatingMachineId(baseMachineId, generation) {\n' +
    '  if (!Number.isFinite(generation) || generation <= 0) return baseMachineId;\n' +
    '  return createHash3("sha256").update(`${baseMachineId}#machine${Math.floor(generation)}`, "utf8").digest("hex").slice(0, 32);\n' +
    '}',
  'function deriveRotatingMachineId(baseMachineId, generation) {\n' +
    '  if (!Number.isFinite(generation) || generation <= 0) {\n' +
    '    return baseMachineId;\n' +
    '  }\n' +
    '  const digest = createHash3("sha256")\n' +
    '    .update(`${baseMachineId}#machine${Math.floor(generation)}`, "utf8")\n' +
    '    .digest("hex");\n' +
    '  return digest.slice(0, baseMachineId.length);\n' +
    '}',
  'rotated machine_id length',
)

if (!changed) {
  console.log('already patched — nothing to do')
  process.exit(0)
}
writeFileSync(PACK, eol === '\r\n' ? text.replaceAll('\n', '\r\n') : text)
console.log('pack.js patched')
