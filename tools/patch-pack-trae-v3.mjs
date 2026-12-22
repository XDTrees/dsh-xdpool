/**
 * TRAE CN 的 Agent V3 回退链路（`POST /api/agent/v3/create_agent_task`）。
 *
 * 上游症状（plugins#2204 / #2409）：2026-12-21 起，部分 TRAE CN 账号的
 * `llm_utils_chat` 在所有模型、设备形状与 function 上都返回业务码 4011，而**同一
 * 账号、同一 token、同一设备**问 `create_agent_task` 是 200 并正常回答。4011 因此
 * 不总是限流，把账号直接写进冷却会白白丢掉本来可用的通道。
 *
 * 本补丁把 `@magpie-community/opencode-trae-auth@0.2.85` 的 `agentv3.mjs` 移植进
 * `vendor/channel-pack/pack.js`（该文件是自包含 bundle，不能跨目录 import）：
 *
 *   1. 准入：只对 TRAE CN 站点（`agentHost === TRAE_AGENT_HOST`）；凭据明确带企业
 *      console host 时跳过；最后一轮用户消息带图片时跳过。**不因 `enterprise_id`
 *      跳过** —— 实测带 `enterprise_id` 但没有企业 host 的 CN 账号同样
 *      `llm_utils_chat=4011` / `create_agent_task=200`。早前轮次的图片按 0.2.85
 *      替换成占位符。
 *   2. 封包与请求头：AES-256-GCM（固定 key 前 8 字节与随机 8 字节 salt 异或、
 *      12 字节 nonce、AAD = ASCII 的 `X-Requested-At`），body 为
 *      `base64(nonce || ciphertext || tag)`；`X-Request-Pin` / `X-Requested-At` /
 *      `X-Requested-At-Ms` 与 0.2.85 的客户端版本头一致。15 位 `device_id` /
 *      64 hex `machine_id` 原样使用，旧的 16/32 形状只在请求时派生（`chatDevice`
 *      规则），绝不回写磁盘。
 *   3. 模型名：只在模型不是目录里的独立条目时剥离 `-max`（`qwen4-max` 这类自身
 *      以 `-max` 结尾的模型保留原名），对齐 0.2.85 的 `!entry` 判断。
 *   4. 工具：单个 `client` MCP server，`mcp_tool_name` 是 map；SSE 里 `tool_call`
 *      分片按 id 聚合（`mergeArgs`），`run_mcp` 拆包还原真实工具名（剥离
 *      `client_` 前缀），`turn_completion` 收敛 finish；缺 `turn_completion` 或
 *      完全无输出按错误返回。
 *   5. 触发与粘性：`llm_utils_chat` 以 4011 拒绝该账号时（HTTP 层或 SSE 层），
 *      **先**问一次 agent task，再决定冷却 / 换号。task 成功后该账号进入 1 小时
 *      内存粘性（键是账号 id 或 token 的 SHA-256 摘要，有界且带过期，不写
 *      `state.json`），此期间直接问 task。
 *   6. 错误分流：task 的拒绝若针对**本次请求**（0.2.85 `taskRefusedRequest`：
 *      有名有姓的业务码，且不是 4011 / 4008 / 1005 / 1001 / 401，也不是 401、
 *      429、5xx 或带登录/额度措辞的 403），保留粘性并直接返回 task 的原始错误，
 *      不触发账号 4011 冷却；若仍是 4011 / 鉴权类，清除粘性并回到既有的
 *      4011 轮换 / 冷却 / QUOTA_EXCEEDED 路径。
 *   7. 已输出后不换号：`agentV3Turn` 只要已经 yield 过块（正文 / 思考 / 工具调用），
 *      之后任何错误都原样抛出并打上 `agentV3Emitted`，三处回退点据此停止换号与
 *      回退 chat —— 与 chat SSE 的 `emittedAnyOutput` 保护等价。宿主已经收到
 *      index 0 的块，换号重放会让块索引从头再来（重复 / 错位输出）。未输出时仍按
 *      账号级分类走原有的轮换与冷却。
 *
 * 顺序：本脚本排在 `patch-pack-trae-device.mjs`（提供 `randomBytesTrae` /
 * `randomIntTrae` 别名与 15/64 设备形状）与 `patch-pack-trae-4011.mjs`（共用
 * `isTrae4011`）之后执行。
 *
 * Idempotent: 每处替换先看目标文本是否已存在；全部已应用时不改文件。
 *
 * 换行：`pack.js` 同时含 CRLF 与 LF，本脚本只替换命中的锚点区域并保留该区域原有
 * 换行，不把整个文件统一成一种风格。
 *
 * 维护：升级 `channel-pack` 后依次重跑 device → 4011 → v3 三个脚本；锚点失效会
 * 直接报错，不会静默跳过。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
const PACK = join(ROOT, 'vendor', 'channel-pack', 'pack.js')

let text = readFileSync(PACK, 'utf8')
let changed = false

/**
 * 替换一个唯一的文本锚点，保留锚点区域的换行风格。
 *
 * 同一个锚点在 CRLF 与 LF 两种写法下各找一次；两种写法都存在说明文件本身
 * 不一致，视为锚点不唯一并报错，而不是猜一个改。
 */
function replaceOnce(from, to, label) {
  const variants = [...new Map([
    [from.replaceAll('\n', '\r\n'), to.replaceAll('\n', '\r\n')],
    [from, to],
  ]).entries()]
  const countOf = needle => text.split(needle).length - 1
  const applied = variants
    .map(([source, replacement]) => ({ source, replacement, count: countOf(replacement) }))
    .filter(entry => entry.count > 0)
  if (applied.length > 1) {
    throw new Error(`${label}: both EOL variants of the patched text are present`)
  }
  if (applied.length === 1) {
    if (applied[0].count > 1) {
      throw new Error(`${label}: patched text is not unique (${String(applied[0].count)} matches)`)
    }
    // 新旧锚点同时存在说明只应用了一部分（或应用到了错误位置）；不能静默跳过。
    if (variants.some(([source]) => countOf(source) > 0)) {
      throw new Error(`${label}: patched text and its source anchor are both present`)
    }
    console.log(`already applied ${label}`)
    return
  }
  const matches = []
  for (const [source, replacement] of variants) {
    let at = text.indexOf(source)
    while (at !== -1) {
      matches.push({ at, source, replacement })
      at = text.indexOf(source, at + 1)
    }
  }
  if (matches.length === 0) throw new Error(`${label}: anchor missing — pack layout moved`)
  if (matches.length > 1) throw new Error(`${label}: anchor is not unique`)
  const { at, source, replacement } = matches[0]
  text = text.slice(0, at) + replacement + text.slice(at + source.length)
  changed = true
  console.log(`patched ${label}`)
}

/**
 * 纯插入式补丁的幂等版：`marker` 只存在于插入文本里。
 *
 * `replaceOnce` 用「目标文本已存在」判断是否已应用，但纯插入的目标文本里带着原
 * 锚点，回跑时会被判成「新旧同时存在」。这里的判据是插入文本独有的 `marker`，
 * 因此可以安全地重复执行。锚点仍要求唯一，缺失直接报错。
 */
function insertOnce(anchor, block, marker, label, where = 'before') {
  const markerCount = text.split(marker).length - 1
  if (markerCount > 0) {
    if (markerCount > 1) throw new Error(`${label}: inserted text is not unique (${String(markerCount)} matches)`)
    console.log(`already applied ${label}`)
    return
  }
  const variants = [...new Map([
    [anchor.replaceAll('\n', '\r\n'), block.replaceAll('\n', '\r\n')],
    [anchor, block],
  ]).entries()]
  const matches = []
  for (const [source, replacement] of variants) {
    let at = text.indexOf(source)
    while (at !== -1) {
      matches.push({ at, source, replacement })
      at = text.indexOf(source, at + 1)
    }
  }
  if (matches.length === 0) throw new Error(`${label}: anchor missing — pack layout moved`)
  if (matches.length > 1) throw new Error(`${label}: anchor is not unique`)
  const { at, source, replacement } = matches[0]
  const inserted = where === 'after' ? source + replacement : replacement + source
  text = text.slice(0, at) + inserted + text.slice(at + source.length)
  changed = true
  console.log(`patched ${label}`)
}

// 1. AES-256-GCM 需要 createCipheriv。device 补丁的 import 行（randomBytes /
//    randomInt 别名）是它自己的锚点，绝不改动；这里另起一行导入自己的别名。
insertOnce(
  'import { createHash as createHash3, randomBytes as randomBytesTrae, randomInt as randomIntTrae } from "node:crypto";',
  '\nimport { createCipheriv as createCipherivTrae } from "node:crypto";',
  'import { createCipheriv as createCipherivTrae } from "node:crypto";',
  'trae crypto import',
  'after',
)

// 2. 模块作用域的 V3 常量、封包、准入、消息压平、工具与错误分流。
const V3_MODULE = [
  '// [xdpool-local] traeAgentV3 — see tools/patch-pack-trae-v3.mjs',
  '//',
  '// Trae CN 自己的 agent task：POST /api/agent/v3/create_agent_task。2026-12-21 起，',
  '// 部分账号的 llm_utils_chat 在所有模型 / 设备形状 / function 上返回 4011，而同一',
  '// token、同一设备问这个 task 是 200 并正常回答（plugins#2204、#2409）。移植自',
  '// @magpie-community/opencode-trae-auth 0.2.85 的 agentv3.mjs：',
  '//',
  '//   * body 用 AES-256-GCM 封：客户端 key 的前 8 字节与随机 8 字节 salt 异或',
  '//     （hex 作 X-Request-Pin），12 字节 nonce，X-Requested-At（Unix 秒）作 AAD，',
  '//     body = base64(nonce || ciphertext || tag)；',
  '//   * 对话压成一段 user_input；工具的 mcp_tool_name 必须是 map',
  '//     （{ client: [name...] }，列表是 400），调用以 run_mcp 回来；',
  '//   * config_name / model_name 用基础模型，绝不带 -max（4001）。',
  '//',
  '// 准入只看 CN 站点与企业 console host，不因 enterprise_id 跳过：实测带',
  '// enterprise_id、没有企业 host 的 CN 账号同样 llm_utils_chat=4011 /',
  '// create_agent_task=200。15 位 device_id / 64 hex machine_id 原样使用，旧的',
  '// 16/32 形状只在请求时派生，绝不回写磁盘。',
  'var TRAE_AGENT_V3_PATH = "/api/agent/v3/create_agent_task";',
  'var TRAE_AGENT_V3_HOST = "https://api5-normal.mchost.guru";',
  'var TRAE_AGENT_V3_CLIENT = { version: "3.4.38", code: "20261124" };',
  '// 0.2.85 里 Trae CN 客户端自己的 key（同样见 trae2api-hub）；只用于封本次请求的 body。',
  'var TRAE_AGENT_V3_BASE_KEY = "6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955";',
  '// 0.2.85 的站点 brand（X-Device-Brand 只作客户端指纹提示，不参与鉴权）。',
  'var TRAE_AGENT_V3_BRAND = "ASUS TUF Gaming A15 FA507RM_FA507RM";',
  'var TRAE_AGENT_V3_MAX_SUFFIX = "-max";',
  'var TRAE_AGENT_V3_OLD_IMAGE = "[历史图片（早前轮次已发过，本轮未重新附上）]";',
  'var TRAE_AGENT_V3_ENTERPRISE_HOST = "console.enterprise.trae.cn";',
  'var TRAE_AGENT_V3_LAPSED = [1001, "1001", 401, "401"];',
  'var TRAE_AGENT_V3_QUOTA = [4008, "4008", 1005, "1005", 4011, "4011"];',
  'var TRAE_AGENT_V3_REFUSED = [4011, "4011"];',
  'var TRAE_AGENT_V3_STICKY_MS = 36e5;',
  'var TRAE_AGENT_V3_STICKY_LIMIT = 256;',
  'var TRAE_AGENT_V3_LAPSED_WORDS = /not ?log(ged)? ?in|unauthori[sz]ed|token (is )?(expired|invalid)|jwt|未登录|登录(已)?(过期|失效)/i;',
  'var TRAE_AGENT_V3_QUOTA_WORDS = /quota|credit|insufficient|exceed|limit|额度|积分|次数|上限|用完/i;',
  '',
  '// 粘性表只存「账号 id 或 token 的 SHA-256 摘要 → 到期时刻」：键里没有明文凭据，',
  '// 有界（写满先删最早的一条），每条 1 小时后自我过期；不写 state.json，重启即清空。',
  'var traeAgentV3Sticky = /* @__PURE__ */ new Map();',
  'function traeAgentV3StickyKey(credential, accountId) {',
  '  const id = typeof accountId === "string" ? accountId : "";',
  '  const seed = id.length > 0 ? "account:" + id : "token:" + String(credential?.access_token ?? "");',
  '  return createHash3("sha256").update(seed, "utf8").digest("hex");',
  '}',
  'function traeAgentV3Held(key) {',
  '  const until = traeAgentV3Sticky.get(key);',
  '  if (until === void 0) return false;',
  '  if (until <= Date.now()) {',
  '    traeAgentV3Sticky.delete(key);',
  '    return false;',
  '  }',
  '  return true;',
  '}',
  'function traeAgentV3Hold(key) {',
  '  const now = Date.now();',
  '  for (const [entry, until] of traeAgentV3Sticky) {',
  '    if (until <= now) traeAgentV3Sticky.delete(entry);',
  '  }',
  '  if (!traeAgentV3Sticky.has(key) && traeAgentV3Sticky.size >= TRAE_AGENT_V3_STICKY_LIMIT) {',
  '    const oldest = traeAgentV3Sticky.keys().next();',
  '    if (!oldest.done) traeAgentV3Sticky.delete(oldest.value);',
  '  }',
  '  traeAgentV3Sticky.set(key, now + TRAE_AGENT_V3_STICKY_MS);',
  '}',
  'function traeAgentV3Release(key) {',
  '  traeAgentV3Sticky.delete(key);',
  '}',
  '',
  '// 企业席位只看站点 console host（对齐 0.2.85 的 isEnterprise）。没有 host 字段的',
  '// 账号哪怕带 enterprise_id 也照常走 agent task：只看 enterprise_id 会把实测可用的',
  '// 账号误跳过，退回必然 4011 的 llm_utils_chat。',
  'function traeAgentV3Enterprise(credential) {',
  '  const host = typeof credential?.host === "string" ? credential.host : "";',
  '  if (host.length === 0) return false;',
  '  try {',
  '    return new URL(host).hostname.toLowerCase() === TRAE_AGENT_V3_ENTERPRISE_HOST;',
  '  } catch {',
  '    return false;',
  '  }',
  '}',
  '',
  '// 0.2.85 的 chatDevice：已是 15 位 device_id / 64 hex machine_id 就原样用，旧的',
  '// 16/32 形状只在请求时派生一个临时 15/64（不改写磁盘上的凭据，换 device 会让旧',
  '// token 报 1001）。',
  'function traeAgentV3Device(credential) {',
  '  const uid = String(credential?.uid ?? "");',
  '  let deviceId = String(credential?.device_id ?? "");',
  '  if (!/^\\d{15}$/.test(deviceId)) {',
  '    if (deviceId.length === 0 && uid.length === 0) {',
  '      deviceId = "";',
  '    } else {',
  '      const n = BigInt("0x" + createHash3("sha256").update(`trae-cn-device\\0${deviceId}\\0${uid}`, "utf8").digest("hex").slice(0, 30));',
  '      deviceId = String(100000000000000n + n % 900000000000000n);',
  '    }',
  '  }',
  '  const machine = String(credential?.machine_id ?? "");',
  '  const machineId = /^[0-9a-f]{64}$/i.test(machine) ? machine : createHash3("sha256").update(`trae-cn-machine\\0${machine}\\0${uid}`, "utf8").digest("hex");',
  '  return { deviceId, machineId };',
  '}',
  '',
  'function traeAgentV3Seal(plain) {',
  '  const salt = randomBytesTrae(8);',
  '  const nonce = randomBytesTrae(12);',
  '  const at = Math.floor(Date.now() / 1000);',
  '  const key = Buffer.from(TRAE_AGENT_V3_BASE_KEY, "hex");',
  '  for (let i = 0; i < 8; i++) key[i] ^= salt[i];',
  '  const cipher = createCipherivTrae("aes-256-gcm", key, nonce);',
  '  cipher.setAAD(Buffer.from(String(at), "ascii"));',
  '  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plain, "utf8")), cipher.final()]);',
  '  return { body: Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString("base64"), pin: salt.toString("hex"), at: String(at) };',
  '}',
  '// unseal 是 seal 的逆运算，供测试与排查用：不起请求。',
  'function traeAgentV3Unseal(body, pin, at) {',
  '  const key = Buffer.from(TRAE_AGENT_V3_BASE_KEY, "hex");',
  '  const salt = Buffer.from(pin, "hex");',
  '  for (let i = 0; i < 8; i++) key[i] ^= salt[i];',
  '  const bytes = Buffer.from(body, "base64");',
  '  const decipher = createDecipherivTrae("aes-256-gcm", key, bytes.subarray(0, 12));',
  '  decipher.setAAD(Buffer.from(String(at), "ascii"));',
  '  decipher.setAuthTag(bytes.subarray(bytes.length - 16));',
  '  return Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]).toString("utf8");',
  '}',
  'function traeAgentV3Uuid() {',
  '  const bytes = randomBytesTrae(16);',
  '  bytes[6] = bytes[6] & 15 | 64;',
  '  bytes[8] = bytes[8] & 63 | 128;',
  '  const hex = bytes.toString("hex");',
  '  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;',
  '}',
  'function traeAgentV3Headers(credential, product, device, sealed) {',
  '  const trace = randomBytesTrae(16).toString("hex");',
  '  const span = randomBytesTrae(8).toString("hex");',
  '  return {',
  '    "Content-Type": "application/json",',
  '    Accept: "text/event-stream",',
  '    "User-Agent": "TraeClient/TTNet",',
  '    Authorization: `Cloud-IDE-JWT ${credential.access_token}`,',
  '    "X-Cloudide-Token": credential.access_token,',
  '    "X-Ide-Token": credential.access_token,',
  '    "X-Uid": String(credential.uid ?? ""),',
  '    "X-App-Id": product.appId,',
  '    "App-Version": TRAE_AGENT_V3_CLIENT.version,',
  '    "X-App-Version": TRAE_AGENT_V3_CLIENT.version,',
  '    "X-Ide-Version": TRAE_AGENT_V3_CLIENT.version,',
  '    "X-Ide-Version-Code": TRAE_AGENT_V3_CLIENT.code,',
  '    "X-App-Version-Code": TRAE_AGENT_V3_CLIENT.code,',
  '    "X-Ide-Version-Type": "stable",',
  '    "X-Plugin-Channel": "stable_cn",',
  '    "Package-Type": "stable_cn",',
  '    "X-Device-Id": device.deviceId,',
  '    "X-Machine-Id": device.machineId,',
  '    "X-Device-Type": "windows",',
  '    "X-Device-Cpu": "Intel",',
  '    "X-OS-Version": "Windows 11 Pro",',
  '    "X-Device-Brand": encodeURIComponent(TRAE_AGENT_V3_BRAND),',
  '    "Request-Traffic-Type": "prod",',
  '    "X-User-Region": "CN",',
  '    "X-Harness": "1",',
  '    "X-Bridge-Transport": "aha",',
  '    "X-Agent-Host-Type": "0",',
  '    "X-Lgw-Req-Sdk-Type": "3",',
  '    "X-Custom-Trace-Id": trace,',
  '    Traceparent: `00-${trace}-${span}-01`,',
  '    "X-Flow-Traceparent": `04-${trace}-${span}-01`,',
  '    "X-Request-Id": "req_" + traeAgentV3Uuid(),',
  '    "X-Trae-Request-Id": traeAgentV3Uuid(),',
  '    "X-Request-Pin": sealed.pin,',
  '    "X-Requested-At": sealed.at,',
  '    "X-Requested-At-Ms": String(Date.now()),',
  '  };',
  '}',
  '',
  '// 图片判定要认得 harness 的 image block 与 OpenAI 风格的 image_url。',
  'function traeAgentV3HasImage(content) {',
  '  if (!Array.isArray(content)) return false;',
  '  for (const block of content) {',
  '    if (block === null || typeof block !== "object") continue;',
  '    if (block.type === "image" || block.type === "image_url" || block.type === "input_image" || block.image_url != null) return true;',
  '    if (block.type === "tool-result" && Array.isArray(block.content) && traeAgentV3HasImage(block.content)) return true;',
  '  }',
  '  return false;',
  '}',
  'function traeAgentV3TextOf(content) {',
  '  if (typeof content === "string") return content;',
  '  if (!Array.isArray(content)) return "";',
  '  const parts = [];',
  '  for (const block of content) {',
  '    if (typeof block === "string") {',
  '      parts.push(block);',
  '      continue;',
  '    }',
  '    if (block === null || typeof block !== "object") continue;',
  '    if (block.type === "image" || block.type === "image_url" || block.type === "input_image") {',
  '      parts.push(TRAE_AGENT_V3_OLD_IMAGE);',
  '      continue;',
  '    }',
  '    if (block.type === "text" || block.type === "input_text" || block.type === "output_text") {',
  '      parts.push(String(block.text ?? ""));',
  '      continue;',
  '    }',
  '    if (block.type === "tool-result" && Array.isArray(block.content)) {',
  '      parts.push(traeAgentV3TextOf(block.content));',
  '    }',
  '  }',
  '  return parts.filter((part) => part.length > 0).join("\\n").trim();',
  '}',
  '// flatten 是 0.2.85 flatten 的 harness 版本：对话压成一段 prompt，system 另存。',
  '// 最后一轮用户消息带图片时返回 null（agent task 只收已上传的图片）。',
  'function traeAgentV3Flatten(messages) {',
  '  if (!Array.isArray(messages)) return null;',
  '  let turn = messages.length;',
  '  while (turn > 0 && messages[turn - 1]?.role === "user") turn--;',
  '  for (let i = turn; i < messages.length; i++) {',
  '    if (traeAgentV3HasImage(messages[i]?.content)) return null;',
  '  }',
  '  const names = new Map();',
  '  for (const message of messages) {',
  '    for (const block of Array.isArray(message?.content) ? message.content : []) {',
  '      if (block?.type === "tool-call" && block.id !== void 0 && block.name !== void 0) names.set(String(block.id), String(block.name));',
  '    }',
  '  }',
  '  const blocks = [];',
  '  const system = [];',
  '  for (const message of messages) {',
  '    if (message === null || typeof message !== "object") continue;',
  '    const role = String(message.role ?? "user").toLowerCase();',
  '    const content = Array.isArray(message.content) ? message.content : [];',
  '    if (role === "system" || role === "developer") {',
  '      const said = traeAgentV3TextOf(message.content);',
  '      if (said.length > 0) system.push(said);',
  '      continue;',
  '    }',
  '    if (role === "user") {',
  '      const results = content.filter((block) => block?.type === "tool-result");',
  '      for (const result of results) {',
  '        const id = String(result.toolCallId ?? "");',
  '        const name = names.get(id) ?? "";',
  '        blocks.push(`Tool result (call_id=${id}${name.length > 0 ? ", name=" + name : ""}):\\n` + traeAgentV3TextOf(result.content));',
  '      }',
  '      const said = traeAgentV3TextOf(results.length > 0 ? content.filter((block) => block?.type !== "tool-result") : message.content);',
  '      if (said.length > 0) blocks.push("User: " + said);',
  '      continue;',
  '    }',
  '    if (role === "assistant") {',
  '      const said = traeAgentV3TextOf(message.content);',
  '      let out = said.length > 0 ? "Assistant: " + said : "Assistant:";',
  '      for (const block of content) {',
  '        if (block?.type !== "tool-call") continue;',
  '        const name = String(block.name ?? "").trim();',
  '        const args = typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? {});',
  '        out += `\\n[Assistant called tool ${name} (call_id=${block.id ?? ""}) with arguments: ${args}]`;',
  '      }',
  '      blocks.push(out);',
  '      continue;',
  '    }',
  '    if (role === "tool" || role === "function") {',
  '      const id = String(message.toolCallId ?? message.tool_call_id ?? "");',
  '      const name = String(message.name ?? names.get(id) ?? "").trim();',
  '      blocks.push(`Tool result (call_id=${id}${name.length > 0 ? ", name=" + name : ""}):\\n` + traeAgentV3TextOf(message.content));',
  '      continue;',
  '    }',
  '    const said = traeAgentV3TextOf(message.content);',
  '    blocks.push(role + ": " + said);',
  '  }',
  '  if (blocks.length === 0) return null;',
  '  return { prompt: blocks.join("\\n\\n"), system: system.join("\\n\\n") };',
  '}',
  '',
  '// tools 是单个 client MCP server；mcp_tool_name 必须是 map（列表是 400）。',
  'function traeAgentV3Tools(tools, toolChoice) {',
  '  if (toolChoice === "none" || !Array.isArray(tools)) return { list: [], names: {}, declared: [] };',
  '  const only = typeof toolChoice === "object" && toolChoice !== null ? String(toolChoice.function?.name ?? toolChoice.name ?? "") : typeof toolChoice === "string" && !["auto", "required", "any", ""].includes(toolChoice) ? toolChoice : "";',
  '  const out = [];',
  '  const seen = new Set();',
  '  for (const tool of tools) {',
  '    const name = String(tool?.name ?? "").trim();',
  '    if (name.length === 0 || seen.has(name) || (only.length > 0 && name !== only)) continue;',
  '    seen.add(name);',
  '    const schema = typeof tool.parameters === "string" ? tool.parameters : JSON.stringify(tool.parameters ?? { type: "object", properties: {} });',
  '    out.push({ name, full_label: "client_" + name, description: String(tool.description ?? ""), input_schema: schema });',
  '  }',
  '  if (out.length === 0) return { list: [], names: {}, declared: [] };',
  '  return { list: [{ server_name: "client", defer_loading_server_name: "client", tools: out }], names: { client: out.map((tool) => tool.name) }, declared: out.map((tool) => tool.name) };',
  '}',
  '',
  'function traeAgentV3DayOf(now) {',
  '  const format = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", weekday: "long" });',
  '  const parts = Object.fromEntries(format.formatToParts(now).map((part) => [part.type, part.value]));',
  '  return { date: `${parts.year}-${parts.month}-${parts.day}`, stamp: `${parts.year}${parts.month}${parts.day} 00:00:00, ${parts.weekday}` };',
  '}',
  '// variables 与 0.2.85 的 variablesOf 逐字段一致：agent task 的渲染上下文。',
  'function traeAgentV3Variables(credential, model, prompt, system, now) {',
  '  const day = traeAgentV3DayOf(now);',
  '  return {',
  '    agent_name: "Agent", agent_type: "solo_agent", is_solo_mode: true, is_in_chat_mode: false, is_in_plan_v2: true,',
  '    finish_tool_name: "finish", response_can_be_text: true, native_function_call: true, is_auto_mode: false,',
  '    powered_by: model, date: day.date, current_time: day.stamp, user_timezone: "Asia/Shanghai",',
  '    workspace_folder: "", workspace_folders: "", workspace_rule: "", global_rule: "", left_turns: null,',
  '    enable_multi_agent_reader: false, sub_agents: null, parent_agent_instruction: null, user_auto_run_prompt: null,',
  '    custom_agent_prompt: system.length > 0 ? system : null, system_type: "Windows", locale: "zh-cn", language_settings: "zh-cn",',
  '    environment_context: "", os_version: "Windows 11 Pro", available_commands: null, actived_environments: "",',
  '    supported_environments: "", init_env_enabled: "true", has_terminal_info: true, max_terminals_count: 5,',
  '    available_terminals_count: 0,',
  '    available_terminals: "<available_terminal>\\nNo available terminals. Running command will automatically create a new terminal.\\n</available_terminal>",',
  '    terminal_shell_type: "powershell7+", memory_info: null, project_chat_memory_folder: "", chat_memory_folder: "",',
  '    project_id_for_chat_memory: "", enable_chat_memory_with_history: false, enable_todo_list: true, empty_todo_list: true,',
  '    current_filename: "", brand: "Trae", hash_workspace: false, hash_code: 0, hash_file: 0, hash_folder: 0,',
  '    is_command: false, identifier: "", is_inline_chat: false, badge_clickable: true, workspace_path: "", file_path: null,',
  '    is_workspace_folder_changed: false, is_worktree: false, home_dir: "", unique_user_id: String(credential?.device_id || credential?.uid || ""),',
  '    workspace_id: "", user_data_dir: "", skills_dir: null, vm_session_base_dir: null, work_dir: null, upload_dir: null,',
  '    design_libraries_dir: null, enable_terminal_tool: null, enable_plan_mode: null, language: "", raw_input: prompt,',
  '    input: prompt, doc_type: "", sandbox_mode_enabled: "true", sandbox_filesystem_config: "", sandbox_network_config: null,',
  '    ralph_loop_context: null, is_scheduled_task: null,',
  '  };',
  '}',
  '',
  '// mergeArgs / unwrapCall 是 0.2.85 对 run_mcp 的分片聚合与拆包：Trae 把每个参数的',
  '// 字符串分片发回来（可能是到目前为止的整段，也可能是增量），其余值一次发全。',
  'function traeAgentV3MergeArgs(pieces) {',
  '  const keys = new Map();',
  '  for (const piece of pieces) {',
  '    let obj = piece;',
  '    if (typeof obj === "string") {',
  '      try {',
  '        obj = JSON.parse(obj);',
  '      } catch {',
  '        continue;',
  '      }',
  '    }',
  '    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) continue;',
  '    for (const [name, value] of Object.entries(obj)) {',
  '      const slot = keys.get(name) ?? { text: "", raw: void 0, isText: false };',
  '      keys.set(name, slot);',
  '      if (typeof value === "string") {',
  '        if (value.length === 0) continue;',
  '        slot.isText = true;',
  '        slot.text = slot.text.length > 0 && value.startsWith(slot.text) ? value : slot.text + value;',
  '      } else {',
  '        slot.raw = value;',
  '      }',
  '    }',
  '  }',
  '  const out = {};',
  '  for (const [name, slot] of keys) {',
  '    if (slot.isText) out[name] = slot.text;',
  '    else if (slot.raw !== void 0) out[name] = slot.raw;',
  '  }',
  '  return out;',
  '}',
  'function traeAgentV3UnwrapCall(name, args, declared) {',
  '  if (name !== "run_mcp" || args === null || typeof args !== "object") return { name, args: args !== null && typeof args === "object" ? args : {} };',
  '  let inner = String(args.tool_name ?? args.name ?? "").trim();',
  '  if (inner.length === 0) return { name, args };',
  '  if (!declared.has(inner) && inner.startsWith("client_") && declared.has(inner.slice(7))) inner = inner.slice(7);',
  '  let callArgs = args.args ?? args.arguments;',
  '  if (typeof callArgs === "string") {',
  '    try {',
  '      callArgs = JSON.parse(callArgs);',
  '    } catch {',
  '      callArgs = { arguments: callArgs };',
  '    }',
  '  }',
  '  return { name: inner, args: callArgs !== null && typeof callArgs === "object" && !Array.isArray(callArgs) ? callArgs : {} };',
  '}',
  '',
  '// 0.2.85 taskRefusedRequest：task 拒绝的是本次请求而不是账号。',
  'function traeAgentV3RefusedRequest(why) {',
  '  if (why === null || why === void 0) return false;',
  '  if (why.code === "" || why.code === null || why.code === void 0) return false;',
  '  return !TRAE_AGENT_V3_REFUSED.includes(why.code) && !TRAE_AGENT_V3_QUOTA.includes(why.code) && !TRAE_AGENT_V3_LAPSED.includes(why.code) && why.status !== 401 && why.status !== 429 && why.status < 500 && !(why.status === 403 && (TRAE_AGENT_V3_LAPSED_WORDS.test(why.message) || TRAE_AGENT_V3_QUOTA_WORDS.test(why.message)));',
  '}',
  'function traeAgentV3WhyOf(status, text) {',
  '  const raw = typeof text === "string" ? text.trim() : "";',
  '  let code = null;',
  '  let message = "";',
  '  if (raw.length > 0) {',
  '    try {',
  '      const parsed = JSON.parse(raw);',
  '      if (parsed !== null && typeof parsed === "object") {',
  '        code = parsed.code ?? parsed.error?.code ?? null;',
  '        message = String(parsed.message ?? parsed.msg ?? parsed.error?.message ?? "");',
  '      }',
  '    } catch {',
  '      message = raw;',
  '    }',
  '  }',
  '  return { status: Number(status) || 0, code, message: message.length > 0 ? message : raw.slice(0, 300) };',
  '}',
  'function traeAgentV3FailureCode(why) {',
  '  if (TRAE_AGENT_V3_REFUSED.includes(why.code) || TRAE_AGENT_V3_QUOTA.includes(why.code)) return "QUOTA_EXCEEDED";',
  '  if (TRAE_AGENT_V3_LAPSED.includes(why.code) || why.status === 401) return "AUTH";',
  '  if (why.status >= 400) return httpErrorCode5(why.status);',
  '  return "SERVER";',
  '}',
  '// 错误里只带 Trae 自己的 code / message：body、pin、token 都不进日志。',
  'function traeAgentV3Error(why) {',
  '  const detail = why.code === null || why.code === void 0 || why.code === "" ? "" : ` (code ${String(why.code)})`;',
  '  const message = `trae: agent task refused${detail}: ${why.message === "" ? "no message" : why.message.slice(0, 300)}`;',
  '  const error = new LlmError8(message, traeAgentV3FailureCode(why), why.status > 0 ? { status: why.status } : void 0);',
  '  error.agentV3Why = why;',
  '  error.agentV3RequestRefused = traeAgentV3RefusedRequest(why);',
  '  return error;',
  '}',
  '// 给 SSE 的可换号错误带上上游业务码：只有 4011 才触发 agent task（4008/1005 是',
  '// 积分 / 套餐，task 也答不了）。这段直接在 consumeSse 的 throw 处写，不另设 helper，',
  '// 免得既有 consumeSse 的单测切片缺依赖。',
]
insertOnce(
  'var TRAE_RATE_LIMIT_FALLBACK_MS = 36e5;',
  `${V3_MODULE.join('\n')}\n`,
  'var TRAE_AGENT_V3_PATH = "/api/agent/v3/create_agent_task";',
  'trae agent v3 module',
)

// 3. 粘性：该账号最近一小时内由 agent task 答过时，直接问 task。
replaceOnce(
  [
    '    const bodyObj = transformToSOLOBody(openaiBody, void 0, this.channelFor(options.model));',
    '    const body = JSON.stringify(bodyObj);',
    '    let response = await this.send(credential, body, options);',
  ].join('\n'),
  [
    '    const bodyObj = transformToSOLOBody(openaiBody, void 0, this.channelFor(options.model));',
    '    const body = JSON.stringify(bodyObj);',
    '    // [xdpool-local] traeAgentV3: 该账号最近一小时内由 agent task 答过（llm_utils_chat',
    '    // 对它一直 4011），直接问 task，不必先白撞一次 chat。',
    '    const agentV3Key = traeAgentV3StickyKey(credential, currentAccountId);',
    '    if (traeAgentV3Held(agentV3Key) && this.agentV3Eligible(credential, options)) {',
    '      try {',
    '        yield* this.agentV3Turn(credential, options, agentV3Key);',
    '        return;',
    '      } catch (error) {',
    '        if (options.signal?.aborted) throw error;',
    '        if (!(error instanceof LlmError8) || error.agentV3Why === void 0) throw error;',
    '        // 请求级拒绝：chat 对这个账号本来就是 4011，task 的拒绝只说明本次请求；',
    '        // 写下 1 小时粘性，让后续请求直接拿到 task 的明确错误，而不是再撞一次 4011。',
    '        if (error.agentV3RequestRefused === true) {',
    '          traeAgentV3Hold(agentV3Key);',
    '          throw error;',
    '        }',
    '        // 已经向调用方输出过正文 / 思考 / 工具调用：原错误抛出，不回退 chat、不换号。',
    '        if (error.agentV3Emitted === true) throw error;',
    '        traeAgentV3Release(agentV3Key);',
    '      }',
    '    }',
    '    let response = await this.send(credential, body, options);',
  ].join('\n'),
  'trae agent v3 sticky path',
)

// 4. HTTP 4011：先问一次 task，再判定账号。
replaceOnce(
  [
    '        lastKind = classifyTraeError(response.status, lastErrorText);',
    '        if (this.options.accountPool === void 0 || !shouldRotateTraeAccount(lastKind)) break;',
  ].join('\n'),
  [
    '        lastKind = classifyTraeError(response.status, lastErrorText);',
    '        // [xdpool-local] traeAgentV3: chat 以业务码 4011 拒绝这个账号时，先问一次',
    '        // agent task 再判定账号 —— 否则账号会在 task 还能答的时候被写进 4011 冷却。',
    '        if (lastKind === "soft-rate" && isTrae4011(lastErrorText) && this.agentV3Eligible(credential, options)) {',
    '          const agentV3Key2 = traeAgentV3StickyKey(credential, currentAccountId);',
    '          try {',
    '            yield* this.agentV3Turn(credential, options, agentV3Key2);',
    '            return;',
    '          } catch (error) {',
    '            if (options.signal?.aborted) throw error;',
    '            if (!(error instanceof LlmError8) || error.agentV3Why === void 0) throw error;',
    '            if (error.agentV3RequestRefused === true) {',
    '              traeAgentV3Hold(agentV3Key2);',
    '              throw error;',
    '            }',
    '            // 已经输出过内容：原错误抛出，不再换号重发。',
    '            if (error.agentV3Emitted === true) throw error;',
    '            traeAgentV3Release(agentV3Key2);',
    '          }',
    '        }',
    '        if (this.options.accountPool === void 0 || !shouldRotateTraeAccount(lastKind)) break;',
  ].join('\n'),
  'trae agent v3 after http 4011',
)

// 5. SSE 里的 4011：与 HTTP 4011 同义，先问一次 task。
/**
 * 上游业务码的 JSON 类型不固定：同一个 4011 可能以数字 `4011` 或字符串 `"4011"`
 * 出现。旧判定只认数字，字符串形态会静默跳过 V3 回退，把本来能答的账号写进冷却。
 * 这一行先把已打过旧版补丁的 bundle 升到字符串比较；下面的第 5 步只生成新文本，
 * 所以全新文件与已打补丁的文件最终是同一段代码。
 */
const LEGACY_SSE_4011 = '          if (error.upstreamCode === 4011 && this.agentV3Eligible(credential, options)) {'
const CURRENT_SSE_4011 = '          if (error.upstreamCode != null && String(error.upstreamCode) === "4011" && this.agentV3Eligible(credential, options)) {'
const legacySseCount = text.split(LEGACY_SSE_4011).length - 1
if (legacySseCount > 1) throw new Error('sse 4011 upgrade: legacy text is not unique')
if (legacySseCount === 1) {
  if (text.includes(CURRENT_SSE_4011)) throw new Error('sse 4011 upgrade: legacy and current text are both present')
  text = text.replace(LEGACY_SSE_4011, CURRENT_SSE_4011)
  changed = true
  console.log('patched trae agent v3 sse 4011 string compare')
}

replaceOnce(
  [
    '        if (error instanceof LlmError8 && error.code === TRAE_ROTATABLE_STREAM_ERROR) {',
    '          if (this.options.accountPool === void 0) throw new LlmError8(error.message, "QUOTA_EXCEEDED");',
  ].join('\n'),
  [
    '        if (error instanceof LlmError8 && error.code === TRAE_ROTATABLE_STREAM_ERROR) {',
    '          // [xdpool-local] traeAgentV3: SSE 内的 4011 与 HTTP 4011 同义 —— 先问一次',
    '          // agent task，再决定这个账号要不要进冷却 / 换号。',
    '          if (error.upstreamCode != null && String(error.upstreamCode) === "4011" && this.agentV3Eligible(credential, options)) {',
    '            const agentV3Key3 = traeAgentV3StickyKey(credential, currentAccountId);',
    '            try {',
    '              yield* this.agentV3Turn(credential, options, agentV3Key3);',
    '              return;',
    '            } catch (v3Error) {',
    '              if (options.signal?.aborted) throw v3Error;',
    '              if (!(v3Error instanceof LlmError8) || v3Error.agentV3Why === void 0) throw v3Error;',
    '              if (v3Error.agentV3RequestRefused === true) {',
    '                traeAgentV3Hold(agentV3Key3);',
    '                throw v3Error;',
    '              }',
    '              // 已经输出过内容：原错误抛出，不再换号重发。',
    '              if (v3Error.agentV3Emitted === true) throw v3Error;',
    '              traeAgentV3Release(agentV3Key3);',
    '            }',
    '          }',
    '          if (this.options.accountPool === void 0) throw new LlmError8(error.message, "QUOTA_EXCEEDED");',
  ].join('\n'),
  'trae agent v3 after sse 4011',
)

// 6. SSE 可换号错误带上上游业务码，供上一步只认 4011。
replaceOnce(
  [
    '                    if (isRotatableStreamError(ev.errorCode) && !emittedAnyOutput) {',
    '                      throw new LlmError8(message2, TRAE_ROTATABLE_STREAM_ERROR);',
    '                    }',
  ].join('\n'),
  [
    '                    if (isRotatableStreamError(ev.errorCode) && !emittedAnyOutput) {',
    '                      // [xdpool-local] traeAgentV3: 带上上游业务码，供 stream 只对 4011',
    '                      // 触发 agent task（4008 / 1005 是积分 / 套餐，task 也答不了）。',
    '                      const rotatable = new LlmError8(message2, TRAE_ROTATABLE_STREAM_ERROR);',
    '                      rotatable.upstreamCode = ev.errorCode;',
    '                      throw rotatable;',
    '                    }',
  ].join('\n'),
  'trae rotatable stream error carries upstream code',
)

// 7. TraeAdapter 的 V3 方法：准入、task 组装、请求与 SSE 消费。
const V3_METHODS = [
  '  /**',
  '   * [xdpool-local] traeAgentV3 准入：只对 TRAE CN 站点启用，且 task 能承载这个',
  '   * 请求（最后一轮用户消息没有图片）。企业 console host 的席位跳过；只有',
  '   * enterprise_id、没有 host 的账号照常走。',
  '   */',
  '  agentV3Eligible(credential, options) {',
  '    if (this.product.agentHost !== TRAE_AGENT_HOST) return false;',
  '    if (traeAgentV3Enterprise(credential)) return false;',
  '    return this.agentV3Task(credential, options) !== null;',
  '  }',
  '  /**',
  '   * 0.2.85 的模型名处理：`-max` 只在模型不是目录里的独立条目时剥离。`qwen4-max`',
  '   * 这类自身以 -max 结尾的模型按原名问，切成 `qwen4` 是上游没有的模型（4001）。',
  '   */',
  '  agentV3Model(base) {',
  '    if (typeof base !== "string" || !base.endsWith(TRAE_AGENT_V3_MAX_SUFFIX)) return base;',
  '    const known = this.remoteMeta?.has?.(base) === true || this.fallbackIndex?.has?.(base) === true;',
  '    return known ? base : base.slice(0, -TRAE_AGENT_V3_MAX_SUFFIX.length);',
  '  }',
  '  /**',
  '   * agent task 的请求体（0.2.85 v3Body）。null 表示这个请求 task 承载不了。',
  '   */',
  '  agentV3Task(credential, options) {',
  '    const flat = traeAgentV3Flatten(normalizeHarnessMessages(options.messages));',
  '    if (flat === null) return null;',
  '    const model = this.agentV3Model(options.model);',
  '    const tools = traeAgentV3Tools(options.tools, options.toolChoice);',
  '    const query = JSON.stringify([{ type: "text", data: { content: flat.prompt } }]);',
  '    const task = {',
  '      agent_id: null, tunnel_id: null, is_custom_model: false, provider: "",',
  '      conversation_id: traeAgentV3Uuid(),',
  '      session_id: randomBytesTrae(12).toString("hex"),',
  '      user_id: String(credential.uid ?? ""), device_id: traeAgentV3Device(credential).deviceId,',
  '      ide_version: TRAE_AGENT_V3_CLIENT.version, plugin_channel: "stable_cn",',
  '      agent_type: "solo_agent", function: "solo_agent", config_name: model, model_name: model, config_source: 1,',
  '      agent_version: "v3", mode_type: 2, is_solo_mode: true, session_type: "side_chat", permission_profile_id: "auto_approval",',
  '      extra: { auth_token: credential.access_token, user_scope: "marscode" },',
  '      query,',
  '      user_input: { id: randomBytesTrae(12).toString("hex"), messages: [{ type: "text", text_content: flat.prompt }], query },',
  '      history_id_list: [], missing_history: null, available_tool_list: [],',
  '      mcp_tool_list: tools.list, mcp_tool_name: tools.names,',
  '      render_context: { variables: JSON.stringify(traeAgentV3Variables(credential, model, flat.prompt, flat.system, new Date())), references: {} },',
  '      request_seq: 1, queue_id: null, custom_agent_list: [], custom_subagent_info: {},',
  '      extra_config: {',
  '        disable_parallel_agent: true, enable_todo_list: true, enable_core_memory: false,',
  '        enable_ask_user_question_tool_user_config: true, enable_init_command_user_config: false,',
  '        enable_chat_memory_user_config: false, enable_cloud_memory_client_config: false,',
  '        disable_exit_plan_mode_tool: true, visible_session_ids: null, hooks_configured: false,',
  '      },',
  '      skill_list: [], skill_list_changed: false, access_type: 0, is_remote_req: false, mcp_folder_base_path: "",',
  '      enable_decouple_model_extra_config: true, history_message_limit: 600,',
  '      raw_rules: flat.system.length > 0 ? [{ file_path: "SYSTEM_INSTRUCTIONS.md", content: flat.system, rule_type: "always_apply" }] : [],',
  '    };',
  '    if (typeof options.reasoningEffort === "string" && options.reasoningEffort.length > 0) task.reasoning_effort_level = options.reasoningEffort;',
  '    return task;',
  '  }',
  '  /**',
  '   * 问一次 agent task 并把它的 SSE 转成适配器的块事件。成功时给账号写 1 小时',
  '   * 粘性；拒绝时抛出带 `agentV3Why` 的错误，由调用方按请求 / 账号分流。',
  '   */',
  '  async *agentV3Turn(credential, options, stickyKey) {',
  '    const task = this.agentV3Task(credential, options);',
  '    if (task === null) throw new LlmError8("trae: agent task cannot carry this request", "UNSUPPORTED_CONTENT");',
  '    const sealed = traeAgentV3Seal(JSON.stringify(task));',
  '    const device = traeAgentV3Device(credential);',
  '    let response;',
  '    try {',
  '      response = await this.fetchImpl(`${TRAE_AGENT_V3_HOST}${TRAE_AGENT_V3_PATH}`, {',
  '        method: "POST",',
  '        headers: traeAgentV3Headers(credential, this.product, device, sealed),',
  '        body: sealed.body,',
  '        signal: options.signal',
  '      });',
  '    } catch (error) {',
  '      if (options.signal?.aborted) throw error;',
  '      throw new LlmError8(`trae: agent task transport error: ${errorMessage5(error)}`, "TRANSPORT", { cause: error });',
  '    }',
  '    if (!response.ok) {',
  '      const text = await response.text().catch(() => "");',
  '      throw traeAgentV3Error(traeAgentV3WhyOf(response.status, text));',
  '    }',
  '    const contentType = response.headers.get("content-type") ?? "";',
  '    if (!/event-stream/i.test(contentType)) {',
  '      const text = await response.text().catch(() => "");',
  '      throw traeAgentV3Error(traeAgentV3WhyOf(response.status, text));',
  '    }',
  '    // 一旦有块交给调用方，之后的错误就不能再换号 / 回退：宿主已经收到 index 0 的',
  '    // 正文 / 工具调用，换号重放会让块索引从头再来（重复或错位输出）。与 chat SSE 的',
  '    // emittedAnyOutput 保护等价；未输出时错误照旧交给调用方按账号级分流。',
  '    let emittedAnyOutput = false;',
  '    try {',
  '      for await (const chunk of this.agentV3Events(response, options, stickyKey)) {',
  '        emittedAnyOutput = true;',
  '        yield chunk;',
  '      }',
  '    } catch (error) {',
  '      if (emittedAnyOutput && error instanceof LlmError8) error.agentV3Emitted = true;',
  '      throw error;',
  '    }',
  '  }',
  '  /**',
  '   * agent task 的 SSE：`thought` 里正文（thought）与思考（reasoning_content）分开，',
  '   * `tool_call` 分片按 id 聚合、`run_mcp` 拆包，`turn_completion` 收敛 finish。',
  '   * 缺 turn_completion 或完全无输出按错误返回（对齐 0.2.85）。',
  '   */',
  '  async *agentV3Events(response, options, stickyKey) {',
  '    if (response.body === null || response.body === void 0) throw new LlmError8("trae: empty agent task response body", "EMPTY_RESPONSE");',
  '    const reader = response.body.getReader();',
  '    const decoder = new TextDecoder();',
  '    const blocks = [];',
  '    const calls = new Map();',
  '    const toolOrder = [];',
  '    const declared = new Set((Array.isArray(options.tools) ? options.tools : []).map((tool) => String(tool?.name ?? "")).filter((name) => name.length > 0));',
  '    let buffer = "";',
  '    let currentEvent = "";',
  '    let currentData = "";',
  '    let nextIndex = 0;',
  '    let finishReason = "";',
  '    let done = false;',
  '    let sawEvent = false;',
  '    let usage;',
  '    const textBlock = () => {',
  '      let block = blocks.find((candidate) => candidate.kind === "text");',
  '      if (block === void 0) {',
  '        block = { index: nextIndex++, kind: "text", text: "" };',
  '        blocks.push(block);',
  '      }',
  '      return block;',
  '    };',
  '    const onEvent = (event, data) => {',
  '      const out = [];',
  '      const d = data !== null && typeof data === "object" ? data : {};',
  '      if (event === "error") {',
  '        throw traeAgentV3Error({ status: 200, code: d.code ?? d.error?.code ?? null, message: String(d.message ?? d.msg ?? d.error?.message ?? "") });',
  '      }',
  '      if (event === "thought" || event === "output" || event === "message") {',
  '        const reasoning = typeof d.reasoning_content === "string" ? d.reasoning_content : "";',
  '        if (reasoning.length > 0) {',
  '          let block = blocks.find((candidate) => candidate.kind === "reasoning");',
  '          if (block === void 0) {',
  '            block = { index: nextIndex++, kind: "reasoning", text: "" };',
  '            blocks.push(block);',
  '            out.push({ type: "block-start", index: block.index, blockType: "reasoning" });',
  '          }',
  '          block.text += reasoning;',
  '          out.push({ type: "reasoning-delta", index: block.index, text: reasoning });',
  '        }',
  '        const said = event === "thought" ? d.thought : d.response ?? d.content;',
  '        if (typeof said === "string" && said.length > 0) {',
  '          const block = textBlock();',
  '          if (block.text.length === 0) out.push({ type: "block-start", index: block.index, blockType: "text" });',
  '          block.text += said;',
  '          out.push({ type: "text-delta", index: block.index, text: said });',
  '        }',
  '        return out;',
  '      }',
  '      if (event === "tool_call") {',
  '        const id = String(d.toolcall_id ?? d.tool_call_id ?? d.toolCallId ?? "").trim();',
  '        const name = String(d.tool_name ?? d.name ?? "").trim();',
  '        if (id.length === 0 && name.length === 0) return out;',
  '        const key = id.length > 0 ? id : "name:" + name;',
  '        let call = calls.get(key);',
  '        if (call === void 0) {',
  '          call = { index: nextIndex++, id: id.length > 0 ? id : traeAgentV3Uuid(), name: "", pieces: [], announced: false };',
  '          calls.set(key, call);',
  '        }',
  '        if (name.length > 0) call.name = name;',
  '        const args = d.arguments ?? d.args;',
  '        const fragment = args === null || args === void 0 ? "" : typeof args === "string" ? args : JSON.stringify(args);',
  '        if (fragment.length > 0) call.pieces.push(args);',
  '        if (!call.announced && call.name.length > 0) {',
  '          call.announced = true;',
  '          toolOrder.push(call.index);',
  '          out.push({ type: "block-start", index: call.index, blockType: "tool-call" });',
  '          out.push({ type: "tool-call-delta", index: call.index, id: ToolCallId5(call.id), name: call.name, argumentsDelta: fragment });',
  '        } else if (call.announced) {',
  '          out.push({ type: "tool-call-delta", index: call.index, id: ToolCallId5(call.id), argumentsDelta: fragment });',
  '        }',
  '        return out;',
  '      }',
  '      if (event === "token_usage") {',
  '        const u = d.usage !== null && typeof d.usage === "object" ? d.usage : d;',
  '        const reasoningTokens = typeof u.reasoning_tokens === "number" ? u.reasoning_tokens : void 0;',
  '        usage = {',
  '          inputTokens: typeof u.prompt_tokens === "number" ? u.prompt_tokens : 0,',
  '          outputTokens: typeof u.completion_tokens === "number" ? u.completion_tokens : 0,',
  '          ...reasoningTokens !== void 0 && reasoningTokens > 0 ? { reasoningTokens } : {},',
  '        };',
  '        return out;',
  '      }',
  '      if (event === "turn_completion" || event === "done" || event === "chat_done") {',
  '        done = true;',
  '        if (typeof d.finish_reason === "string") finishReason = d.finish_reason;',
  '        return out;',
  '      }',
  '      return out;',
  '    };',
  '    try {',
  '      for (; ; ) {',
  '        const read = await reader.read();',
  '        if (read.done) break;',
  '        buffer += decoder.decode(read.value, { stream: true });',
  '        let newline;',
  '        while ((newline = buffer.indexOf("\\n")) !== -1) {',
  '          const line = buffer.slice(0, newline);',
  '          buffer = buffer.slice(newline + 1);',
  '          if (line.trim().length === 0) {',
  '            if (currentEvent.length > 0) {',
  '              let data = currentData;',
  '              try {',
  '                data = JSON.parse(currentData);',
  '              } catch {',
  '              }',
  '              const event = currentEvent;',
  '              currentEvent = "";',
  '              currentData = "";',
  '              sawEvent = true;',
  '              for (const chunk of onEvent(event, data)) yield chunk;',
  '              if (done) break;',
  '            }',
  '            continue;',
  '          }',
  '          const trimmed = line.trim();',
  '          if (trimmed.startsWith("event:")) currentEvent = trimmed.slice(6).trim();',
  '          else if (trimmed.startsWith("data:")) currentData += trimmed.slice(5);',
  '        }',
  '        if (done) break;',
  '      }',
  '    } finally {',
  '      reader.releaseLock();',
  '    }',
  '    if (!sawEvent) throw new LlmError8("trae: agent task returned no events", "TRANSPORT");',
  '    if (!done) throw new LlmError8("trae: agent task ended before its turn did", "SERVER");',
  '    let blockCount = 0;',
  '    for (const index of toolOrder) {',
  '      const call = [...calls.values()].find((candidate) => candidate.index === index);',
  '      if (call === void 0) continue;',
  '      const merged = traeAgentV3UnwrapCall(call.name, traeAgentV3MergeArgs(call.pieces), declared);',
  '      if (merged.name.length === 0) continue;',
  '      blockCount += 1;',
  '      yield { type: "block-end", index, block: { type: "tool-call", id: ToolCallId5(call.id), name: merged.name, arguments: JSON.stringify(merged.args) } };',
  '    }',
  '    const text = blocks.find((candidate) => candidate.kind === "text");',
  '    if (text !== void 0 && text.text.length > 0) {',
  '      blockCount += 1;',
  '      yield { type: "block-end", index: text.index, block: { type: "text", text: text.text } };',
  '    }',
  '    const reasoning = blocks.find((candidate) => candidate.kind === "reasoning");',
  '    if (reasoning !== void 0 && reasoning.text.trim().length > 0) {',
  '      blockCount += 1;',
  '      yield { type: "block-end", index: reasoning.index, block: { type: "reasoning", text: reasoning.text } };',
  '    }',
  '    if (usage !== void 0) yield { type: "usage", usage };',
  '    // 到这里 turn_completion 已到且有输出：该账号进入 1 小时粘性。',
  '    traeAgentV3Hold(stickyKey);',
  '    const reason = toolOrder.length > 0 || finishReason === "tool_calls" ? { kind: "tool-calls" } : finishReason === "length" ? { kind: "max-tokens" } : { kind: "stop" };',
  '    yield { type: "finish", reason: resolveEmptyResponseReason(reason, blockCount) };',
  '  }',
]
insertOnce(
  [
    '  async send(credential, body, options) {',
    '    this.sendCount += 1;',
  ].join('\n'),
  `${V3_METHODS.join('\n')}\n`,
  '  agentV3Eligible(credential, options) {',
  'trae agent v3 adapter methods',
)

if (!changed) {
  console.log('already patched — nothing to do')
  process.exit(0)
}
writeFileSync(PACK, text)
console.log('pack.js patched')
