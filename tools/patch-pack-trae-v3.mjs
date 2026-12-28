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
 * 2026-12-26 追加（上游对同一端点加严，见文件末尾第 4~17 步）：
 *
 *   8. 请求头同时带非空的 `X-Helios` / `X-Medusa`（缺一个或空串都是
 *      `HTTP 403 {"code":4011,"message":"access_rejected [U002]"}`）；
 *   9. `available_tool_list` 补足 16 槽：真实工具按 `client_<name>` 原样保留，
 *      不足的槽位用唯一占位名 `__trae_client_tool_slot_<i>` 补齐；占位名不进
 *      `mcp_tool_list` / `mcp_tool_name`，响应侧一律拦截；
 *  10. 回包只转发宿主**声明过**的工具名：`run_mcp` 仅允许 `server_name === "client"`，
 *      裸工具名也必须在白名单里；`ToolSearch` / `DeferExecuteTool` / `Agent` /
 *      `SendMessage` / `new_context`、`parent_agent_run_id` 与
 *      `require_local_execution: false` 的远端调用全部过滤；`Task` 只在宿主声明了
 *      唯一 `subagent` 且参数与 schema 兼容时映射。工具调用在还原出真实宿主工具名
 *      之前不 emit，宿主永远看不到 `run_mcp` / `Task` / 占位名，也不会留下悬挂块；
 *  11. `access_rejected` 单独成类（`403` + JSON 正文 + `access_rejected` 三条腿）：
 *      不换号、不写冷却、不刷新 token，只在上游真的给了 `Retry-After` 时才带进错误。
 *      **顺序**：chat 被拒不等于 task 被拒（两条路径各自校验请求头 / 工具槽），所以
 *      403 U002 先走一次 agent task；task 也拒绝、准入不满足或回退失败时，才判定为
 *      端点拒绝并抛出；
 *  12. 内存里留一条**脱敏**的失败摘要（endpoint / 状态 / 正文摘要 / 槽位数 / 两个
 *      准入头是否存在），token / cookie / pin / 封包体一律不入内；
 *  13. `DSH_TRAE_AGENT_V3=0` 可跳过回退（默认开启）。
 *  14. 2026-12-26 代码审查（第 18 步）：`Task → subagent` 的参数校验改为 fail-closed
 *      —— 缺 schema / schema 形状不认识 / 缺 required / 未知字段 / 类型不符一律判为
 *      不兼容，该调用直接丢弃，不再「没有 schema 就放行」；
 *  15. 2026-12-26 代码审查（第 19 步）：凭据字段按大小写不敏感的 camelCase /
 *      snake_case / kebab-case 识别（`accessToken` / `refreshToken` / `idToken` /
 *      `sessionToken` / `apiKey` / `clientSecret` / `authorization` / `cookie` …），值
 *      一律抹成 `<redacted>`；上游回显的 `Authorization` 值与裸 JWT 一并抹掉。失败
 *      摘要、`whyOf`、错误消息三条出口共用同一个 scrubber。
 *  16. 2026-12-26 代码审查第二轮（第 20 步）：把第 18 步的 fail-closed 校验再收紧
 *      —— `required` 缺失或形状不对、`type` 名未识别、出现未实现的约束关键字
 *      （`pattern` / `format` / `minimum` / `$ref` …）都直接判为不兼容，不再有任何
 *      「默认放行」分支；对象 / 数组按 `properties` / `items` 递归校验。
 *
 * 2026-12-27 追加（第 24~26 步，`deepseek-v4.1-flash-1214` 报 403 U002 的排查结论）：
 *
 *  17. `access_rejected` 的文案不再断言「一定是请求形状问题」—— 同一报文也可能来自
 *      账号侧，响应上没有可区分字段；
 *  18. `access_rejected` 允许**换号重试一次**（不写冷却、不刷新 token、只换一次）：
 *      池里还有未试过的账号时先换号重发，备号也拒才按端点拒绝抛出，并把各账号的
 *      失败原因带进消息。`shouldRotateTraeAccount` 的既有判定**不变**（该类别仍然是
 *      「不该无限轮」），重试由分支自己控制；
 *  19. 档位防御：`options.reasoningEffort` 只在该模型**声明过**的档位集合内才发
 *      （实测 `deepseek-v4.1-flash-1214` 是 `light / high / extra_high`，没有 `low`）；
 *      声明未知时保持原行为。
 *
 * 2026-12-28 追加（第 28~29 步，带图 403 的复现结论）：
 *
 *  20. 能力覆盖表：`TRAE_TEXT_ONLY_MODELS`（默认 `deepseek-v4.1-flash-1214`）+
 *      `DSH_TRAE_TEXT_ONLY` 追加，命中即 `['text']`。远端 `display_config.multimodal`
 *      对该模型说了谎 —— 带图必被上游 403 `access_rejected [U002]`，同一段 `image_url`
 *      装配在别的模型上不报错；
 *  21. 历史图剥离：只把**最后一条人类 user 消息**里的图发给上游，更早轮次换成
 *      `TRAE_AGENT_V3_OLD_IMAGE` 占位文本。上游只认当前轮的图，而失败轮没有 assistant
 *      收尾，老图会一直算「当前轮」，让之后每条纯文字都继续 403。
 *
 * 2026-12-28 补刀（第 30 步）：
 *
 *  22. 默认表补上不带 `-1214` 后缀的 `deepseek-v4.1-flash`（真实报障用的就是它），并把
 *      优先级改回三档：`DSH_TRAE_VISION_MODELS`（显式开）> `DSH_TRAE_TEXT_ONLY` +
 *      默认表（显式/默认关）> 远端 `multimodal`。只钉不放开等于把用户锁死在纯文本。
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
 *
 * `appliedMarker` 给那些「后续步骤会再改这段产物」的补丁用：只存在于替换文本里、
 * 且后续步骤不会碰的一小段文本。回跑时看到它就判定已应用，不必要求整段替换文本
 * 还在原位（否则第 8 步的产物被第 18 步局部改写后，回跑会误报锚点丢失）。
 */
function replaceOnce(from, to, label, appliedMarker = '') {
  if (appliedMarker.length > 0) {
    const markerCount = text.split(appliedMarker).length - 1
    if (markerCount > 1) throw new Error(`${label}: applied marker is not unique (${String(markerCount)} matches)`)
    if (markerCount === 1) {
      if (text.split(from).length - 1 > 0 || text.split(from.replaceAll('\n', '\r\n')).length - 1 > 0) {
        throw new Error(`${label}: applied marker and its source anchor are both present`)
      }
      console.log(`already applied ${label}`)
      return
    }
  }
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
//
// 纯插入（而不是把「分类 + 换号判断」两行一起替换）：2026-12-26 的端点级拒绝
// 补丁要插在同一对行之间，两边都按两行锚点改就会互相把对方的锚点拆掉。
insertOnce(
  '        if (this.options.accountPool === void 0 || !shouldRotateTraeAccount(lastKind)) break;',
  [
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
    '',
  ].join('\n'),
  '        // [xdpool-local] traeAgentV3: chat 以业务码 4011 拒绝这个账号时，先问一次',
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

// ---------------------------------------------------------------------------
// 2026-12-26 上游加严（`access_rejected [U002]`）：三处必须一起改。
//
// 1. 请求头必须同时带非空的 `X-Helios` / `X-Medusa`（缺一个或空串都是
//    `HTTP 403 {"code":4011,"message":"access_rejected [U002]"}`）；
// 2. `available_tool_list` 少于 16 项同样被拒；
// 3. 回包侧原来只剥 `client_` 前缀就无条件放行，于是 Trae 自己的 `Task` /
//    `ToolSearch` / `DeferExecuteTool` 等内置工具名会原样 emit 给宿主。
//
// 参考实现：`dsh-providers-hub` 的 `buildAgentTaskHeaders`（头形状与取值语义）、
// `dsh-connect-trae@4.20.2` 的 `availableToolListForUpstream` /
// `unwrapToolCall`（16 槽补位与白名单拆包）。
// ---------------------------------------------------------------------------

// 4. 模块常量：准入槽位、占位名前缀、Trae 内部工具表、脱敏失败摘要。
insertOnce(
  'var TRAE_AGENT_V3_STICKY_MS = 36e5;\nvar TRAE_AGENT_V3_STICKY_LIMIT = 256;\n',
  [
    '',
    '// [xdpool-local] 2026-12-26 上游 create_agent_task 新增的准入校验：',
    '//   * 请求头必须**同时**带非空的 X-Helios / X-Medusa —— 缺一个或空串都是',
    '//     `HTTP 403 {"code":4011,"message":"access_rejected [U002]"}`，在进入模型',
    '//     之前就被拒（不是凭证失效，刷新 / 重登都不会恢复）；',
    '//   * available_tool_list 少于 16 项同样被拒。',
    '// 真实宿主工具名通常没有 16 个，所以不足的槽位用唯一占位名补齐：占位名只用于',
    '// 过闸，既不会注册成 MCP 工具（mcp_tool_list / mcp_tool_name 只放真实工具），',
    '// 也不会转发回宿主（响应侧一律拦截）。',
    'var TRAE_AGENT_V3_TOOL_SLOTS = 16;',
    'var TRAE_AGENT_V3_TOOL_SLOT = "__trae_client_tool_slot_";',
    '// Trae 自己的内部工具：它们不在宿主声明的工具集里，原样 emit 只会在宿主侧变成',
    '// 「未知工具」。Task / task 走 traeAgentV3UnwrapCall 的受控别名映射。',
    'var TRAE_AGENT_V3_INTERNAL_TOOLS = /* @__PURE__ */ new Set(["ToolSearch", "DeferExecuteTool", "Agent", "SendMessage", "new_context", "parent_agent_run_id"]);',
    'var TRAE_AGENT_V3_TASK_ALIASES = ["Task", "task"];',
    '',
    '// 最近一次 agent task 失败的**脱敏**摘要，只在内存里留一条，供排查用：',
    '// endpoint / HTTP 状态 / 正文摘要 / available_tool_list 长度 / 两个准入头是否带上。',
    '// token、cookie、Authorization、pin、封包体一律不入内。',
    'var traeAgentV3LastFailure = null;',
    'function traeAgentV3BodySummary(text) {',
    '  const raw = typeof text === "string" ? text.replace(/\\s+/g, " ").trim() : "";',
    '  if (raw.length === 0) return "";',
    '  const scrubbed = raw.replace(/("?(?:authorization|proxy-authorization|access_token|refresh_token|token|cookie|x-request-pin|pin)"?\\s*[:=]\\s*"?)[^",;}\\s]+/gi, "$1<redacted>");',
    '  return scrubbed.slice(0, 300);',
    '}',
    'function traeAgentV3RememberFailure(status, text, task, headers) {',
    '  traeAgentV3LastFailure = {',
    '    at: Date.now(),',
    '    endpoint: TRAE_AGENT_V3_PATH,',
    '    status: Number(status) || 0,',
    '    body: traeAgentV3BodySummary(text),',
    '    availableToolCount: Array.isArray(task?.available_tool_list) ? task.available_tool_list.length : 0,',
    '    hasHelios: typeof headers?.["X-Helios"] === "string" && headers["X-Helios"].length > 0,',
    '    hasMedusa: typeof headers?.["X-Medusa"] === "string" && headers["X-Medusa"].length > 0,',
    '  };',
    '}',
    'function traeAgentV3FailureDigest() {',
    '  return traeAgentV3LastFailure === null ? null : { ...traeAgentV3LastFailure };',
    '}',
    '',
  ].join('\n'),
  'var TRAE_AGENT_V3_TOOL_SLOTS = 16;',
  'trae agent v3 admission constants',
  'after',
)

// 5. available_tool_list：真实工具用 client_<name>（与 mcp_tool_list 的 full_label
//    一致），不足 16 项用唯一占位名补满；占位名不参与 mcp_tool_list / mcp_tool_name。
insertOnce(
  'function traeAgentV3Tools(tools, toolChoice) {',
  [
    'function traeAgentV3Available(names) {',
    '  const unique = [];',
    '  for (const name of names) {',
    '    const trimmed = String(name ?? "").trim();',
    '    if (trimmed.length === 0 || unique.includes(trimmed)) continue;',
    '    unique.push(trimmed);',
    '  }',
    '  const length = Math.max(TRAE_AGENT_V3_TOOL_SLOTS, unique.length);',
    '  const slots = [];',
    '  for (let index = 0; index < length; index++) slots.push(unique[index] ?? TRAE_AGENT_V3_TOOL_SLOT + index);',
    '  return slots;',
    '}',
    '',
  ].join('\n'),
  'function traeAgentV3Available(names) {',
  'trae agent v3 available tool list helper',
)

// 6. tools 结构带上 available；0 个工具也要补满 16 槽。
replaceOnce(
  [
    '  if (out.length === 0) return { list: [], names: {}, declared: [] };',
    '  return { list: [{ server_name: "client", defer_loading_server_name: "client", tools: out }], names: { client: out.map((tool) => tool.name) }, declared: out.map((tool) => tool.name) };',
  ].join('\n'),
  [
    '  if (out.length === 0) return { list: [], names: {}, declared: [], available: traeAgentV3Available([]) };',
    '  return { list: [{ server_name: "client", defer_loading_server_name: "client", tools: out }], names: { client: out.map((tool) => tool.name) }, declared: out.map((tool) => tool.name), available: traeAgentV3Available(out.map((tool) => "client_" + tool.name)) };',
  ].join('\n'),
  'trae agent v3 tools available list',
)

replaceOnce(
  '  if (toolChoice === "none" || !Array.isArray(tools)) return { list: [], names: {}, declared: [] };',
  '  if (toolChoice === "none" || !Array.isArray(tools)) return { list: [], names: {}, declared: [], available: traeAgentV3Available([]) };',
  'trae agent v3 tools empty available list',
)

// 7. 请求头：X-Helios / X-Medusa 必须同时非空。取值与 X-Custom-Trace-Id 同源 ——
//    上游只校验「存在且非空」（本机实测任意值都过），同源生成保证若将来与
//    Traceparent 关联校验也天然对得上。
replaceOnce(
  [
    '    "X-Lgw-Req-Sdk-Type": "3",',
    '    "X-Custom-Trace-Id": trace,',
  ].join('\n'),
  [
    '    "X-Lgw-Req-Sdk-Type": "3",',
    '    "X-Helios": `1:${trace}:${span}`,',
    '    "X-Medusa": "m" + trace.slice(0, 16),',
    '    "X-Custom-Trace-Id": trace,',
  ].join('\n'),
  'trae agent v3 admission headers',
)

// 8. 工具白名单 + 受控 Task 别名：只有宿主真的声明过的工具才允许转发。
replaceOnce(
  [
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
  ].join('\n'),
  [
    '// 宿主工具白名单：只转发 options.tools 里真实声明过的工具名。上游会把自己的内置',
    '// 工具（Task / ToolSearch / DeferExecuteTool / Agent / SendMessage …）也作为',
    '// tool_call 发回来，原样 emit 给 DSH 只会得到「未知工具」。',
    'function traeAgentV3DeclaredSet(declared) {',
    '  if (declared instanceof Set) return declared;',
    '  return new Set(Array.isArray(declared) ? declared.map((name) => String(name ?? "").trim()).filter((name) => name.length > 0) : []);',
    '}',
    'function traeAgentV3PlaceholderName(name) {',
    '  return String(name ?? "").trim().startsWith(TRAE_AGENT_V3_TOOL_SLOT);',
    '}',
    'function traeAgentV3InternalName(name) {',
    '  const raw = String(name ?? "").trim();',
    '  return raw.length > 0 && TRAE_AGENT_V3_INTERNAL_TOOLS.has(raw);',
    '}',
    '// 裸工具名（或 client_<name>）只有在白名单里才放行；否则返回空串 = 拦截。',
    'function traeAgentV3HostToolName(name, declared) {',
    '  const raw = String(name ?? "").trim();',
    '  if (raw.length === 0 || traeAgentV3PlaceholderName(raw) || traeAgentV3InternalName(raw)) return "";',
    '  if (declared.has(raw)) return raw;',
    '  if (raw.startsWith("client_") && declared.has(raw.slice(7))) return raw.slice(7);',
    '  return "";',
    '}',
    '// Task → subagent 的唯一别名目标：白名单里必须**恰好**有一个 subagent。',
    'function traeAgentV3SubagentName(declared) {',
    '  let found = "";',
    '  let count = 0;',
    '  for (const name of declared) {',
    '    if (String(name).toLowerCase() !== "subagent") continue;',
    '    count += 1;',
    '    found = String(name);',
    '  }',
    '  return count === 1 ? found : "";',
    '}',
    '// 参数兼容：给了声明 schema 就按 required / properties 判，未知字段一律视为不兼容',
    '// —— 宁可拦截上游的 Task 形状，也不把猜出来的参数塞给宿主的 subagent。',
    'function traeAgentV3ArgsFit(schema, args) {',
    '  if (args === null || typeof args !== "object" || Array.isArray(args)) return false;',
    '  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return true;',
    '  const required = Array.isArray(schema.required) ? schema.required : [];',
    '  for (const key of required) {',
    '    if (!Object.prototype.hasOwnProperty.call(args, key)) return false;',
    '  }',
    '  const properties = schema.properties;',
    '  if (properties !== null && typeof properties === "object" && !Array.isArray(properties)) {',
    '    for (const key of Object.keys(args)) {',
    '      if (!Object.prototype.hasOwnProperty.call(properties, key)) return false;',
    '    }',
    '  }',
    '  return true;',
    '}',
    'function traeAgentV3SchemaOf(schemas, name) {',
    '  if (schemas instanceof Map) return schemas.get(name);',
    '  if (schemas !== null && typeof schemas === "object") return schemas[name];',
    '  return void 0;',
    '}',
    'function traeAgentV3Record(value) {',
    '  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};',
    '}',
    '// 名字级预判：blocked 的调用连块都不发（发了 block-start 就会留下没有 block-end',
    '// 的悬挂块）。run_mcp / Task 要等参数聚合完才知道真实宿主工具名，这里不拦。',
    'function traeAgentV3CallBlocked(name, declared) {',
    '  const whitelist = traeAgentV3DeclaredSet(declared);',
    '  const raw = String(name ?? "").trim();',
    '  if (raw.length === 0) return false;',
    '  if (traeAgentV3PlaceholderName(raw) || traeAgentV3InternalName(raw)) return true;',
    '  if (raw === "run_mcp") return false;',
    '  if (TRAE_AGENT_V3_TASK_ALIASES.includes(raw)) return traeAgentV3SubagentName(whitelist).length === 0;',
    '  return traeAgentV3HostToolName(raw, whitelist).length === 0;',
    '}',
    'function traeAgentV3UnwrapCall(name, args, declared, schemas) {',
    '  const whitelist = traeAgentV3DeclaredSet(declared);',
    '  const record = traeAgentV3Record(args);',
    '  const raw = String(name ?? "").trim();',
    '  if (raw.length === 0 || traeAgentV3PlaceholderName(raw) || traeAgentV3InternalName(raw)) return { name: "", args: {} };',
    '  if (raw === "run_mcp") {',
    '    // server_name 只允许 client：显式给了别的 server 一律拦截。缺省按单一 client',
    '    // server 处理（工具名仍必须在白名单里，等价于「这个工具只可能来自 client」）。',
    '    const server = record.server_name;',
    '    if (server !== void 0 && server !== null && String(server).trim() !== "client") return { name: "", args: {} };',
    '    const target = traeAgentV3HostToolName(record.tool_name ?? record.name, whitelist);',
    '    let callArgs = record.args ?? record.arguments;',
    '    if (typeof callArgs === "string") {',
    '      try {',
    '        callArgs = JSON.parse(callArgs);',
    '      } catch {',
    '        callArgs = { arguments: callArgs };',
    '      }',
    '    }',
    '    if (target.length === 0) return { name: "", args: {} };',
    '    return { name: target, args: traeAgentV3Record(callArgs) };',
    '  }',
    '  const direct = traeAgentV3HostToolName(raw, whitelist);',
    '  if (direct.length > 0) return { name: direct, args: record };',
    '  // 受控别名：只有宿主确实声明了唯一的 subagent 且参数兼容时才映射，否则拦截。',
    '  if (TRAE_AGENT_V3_TASK_ALIASES.includes(raw)) {',
    '    const alias = traeAgentV3SubagentName(whitelist);',
    '    if (alias.length > 0 && traeAgentV3ArgsFit(traeAgentV3SchemaOf(schemas, alias), record)) return { name: alias, args: record };',
    '  }',
    '  return { name: "", args: {} };',
    '}',
  ].join('\n'),
  'trae agent v3 declared tool whitelist',
  'function traeAgentV3CallBlocked(name, declared) {',
)

// 9. 请求体：available_tool_list 走补位后的列表。
replaceOnce(
  '      history_id_list: [], missing_history: null, available_tool_list: [],',
  '      history_id_list: [], missing_history: null, available_tool_list: tools.available,',
  'trae agent v3 available_tool_list',
)

// 10. agentV3Turn：请求头只构造一次（诊断要读它），失败时留脱敏摘要，
//     端点级拒绝单独分流（不换号、不冷却、不刷新 token）。
replaceOnce(
  [
    '    const sealed = traeAgentV3Seal(JSON.stringify(task));',
    '    const device = traeAgentV3Device(credential);',
    '    let response;',
    '    try {',
    '      response = await this.fetchImpl(`${TRAE_AGENT_V3_HOST}${TRAE_AGENT_V3_PATH}`, {',
    '        method: "POST",',
    '        headers: traeAgentV3Headers(credential, this.product, device, sealed),',
  ].join('\n'),
  [
    '    const sealed = traeAgentV3Seal(JSON.stringify(task));',
    '    const device = traeAgentV3Device(credential);',
    '    const headers = traeAgentV3Headers(credential, this.product, device, sealed);',
    '    let response;',
    '    try {',
    '      response = await this.fetchImpl(`${TRAE_AGENT_V3_HOST}${TRAE_AGENT_V3_PATH}`, {',
    '        method: "POST",',
    '        headers,',
  ].join('\n'),
  'trae agent v3 request headers hoist',
)

replaceOnce(
  [
    '    if (!response.ok) {',
    '      const text = await response.text().catch(() => "");',
    '      throw traeAgentV3Error(traeAgentV3WhyOf(response.status, text));',
    '    }',
    '    const contentType = response.headers.get("content-type") ?? "";',
    '    if (!/event-stream/i.test(contentType)) {',
    '      const text = await response.text().catch(() => "");',
    '      throw traeAgentV3Error(traeAgentV3WhyOf(response.status, text));',
    '    }',
  ].join('\n'),
  [
    '    if (!response.ok) {',
    '      const text = await response.text().catch(() => "");',
    '      traeAgentV3RememberFailure(response.status, text, task, headers);',
    '      if (isTraeAccessRejected(response.status, text)) throw traeAgentV3EndpointRejected(response.status, traeAgentV3WhyOf(response.status, text));',
    '      throw traeAgentV3Error(traeAgentV3WhyOf(response.status, text));',
    '    }',
    '    const contentType = response.headers.get("content-type") ?? "";',
    '    if (!/event-stream/i.test(contentType)) {',
    '      const text = await response.text().catch(() => "");',
    '      traeAgentV3RememberFailure(response.status, text, task, headers);',
    '      if (isTraeAccessRejected(response.status, text)) throw traeAgentV3EndpointRejected(response.status, traeAgentV3WhyOf(response.status, text));',
    '      throw traeAgentV3Error(traeAgentV3WhyOf(response.status, text));',
    '    }',
  ].join('\n'),
  'trae agent v3 endpoint rejection',
)

// 11. agentV3Events：白名单 + 参数 schema + 工具调用先过闸再聚合。
replaceOnce(
  '    const declared = new Set((Array.isArray(options.tools) ? options.tools : []).map((tool) => String(tool?.name ?? "")).filter((name) => name.length > 0));',
  [
    '    const declared = new Set((Array.isArray(options.tools) ? options.tools : []).map((tool) => String(tool?.name ?? "").trim()).filter((name) => name.length > 0));',
    '    // 宿主声明的工具参数 schema：Task→subagent 的参数兼容判定要用它。',
    '    const declaredSchemas = new Map();',
    '    for (const tool of Array.isArray(options.tools) ? options.tools : []) {',
    '      const toolName = String(tool?.name ?? "").trim();',
    '      if (toolName.length === 0) continue;',
    '      let parameters = tool?.parameters;',
    '      if (typeof parameters === "string") {',
    '        try {',
    '          parameters = JSON.parse(parameters);',
    '        } catch {',
    '          parameters = void 0;',
    '        }',
    '      }',
    '      if (parameters !== null && typeof parameters === "object" && !Array.isArray(parameters)) declaredSchemas.set(toolName, parameters);',
    '    }',
  ].join('\n'),
  'trae agent v3 declared tool set',
)

replaceOnce(
  [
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
  ].join('\n'),
  [
    '      if (event === "tool_call") {',
    '        const id = String(d.toolcall_id ?? d.tool_call_id ?? d.toolCallId ?? "").trim();',
    '        const name = String(d.tool_name ?? d.name ?? "").trim();',
    '        if (id.length === 0 && name.length === 0) return out;',
    '        // 子代理 / 远端执行的内层事件不属于本次对话：`parent_agent_run_id` 是子代理',
    '        // 的调用链，`require_local_execution: false` 表示这次调用由上游远端执行。',
    '        if (d.parent_agent_run_id !== void 0 && d.parent_agent_run_id !== null && String(d.parent_agent_run_id).length > 0) return out;',
    '        if (d.require_local_execution === false) return out;',
    '        const key = id.length > 0 ? id : "name:" + name;',
    '        let call = calls.get(key);',
    '        if (call === void 0) {',
    '          // 占位名 / Trae 内部工具 / 未声明的裸工具名连槽位都不建：发了 block-start',
    '          // 就会在宿主侧留下一个永远等不到 block-end 的悬挂块。',
    '          if (name.length > 0 && traeAgentV3CallBlocked(name, declared)) return out;',
    '          call = { index: nextIndex++, id: id.length > 0 ? id : traeAgentV3Uuid(), name: "", pieces: [], announced: false, blocked: false };',
    '          calls.set(key, call);',
    '        }',
    '        if (name.length > 0) call.name = name;',
    '        if (!call.announced && call.name.length > 0) {',
    '          call.announced = true;',
    '          call.blocked = traeAgentV3CallBlocked(call.name, declared);',
    '          if (!call.blocked) toolOrder.push(call.index);',
    '        }',
    '        if (call.blocked) return out;',
    '        const args = d.arguments ?? d.args;',
    '        const fragment = args === null || args === void 0 ? "" : typeof args === "string" ? args : JSON.stringify(args);',
    '        if (fragment.length > 0) call.pieces.push(args);',
    '        // 真实宿主工具名要等 run_mcp / Task 的参数聚合完才确定，所以这里只聚合，',
    '        // 不提前把 run_mcp / Task 这些上游名字交给宿主。',
    '        return out;',
    '      }',
    '      if (event === "token_usage") {',
  ].join('\n'),
  'trae agent v3 tool call whitelist',
)

// 12. 收尾：只有真正还原成宿主工具名的调用才 emit（block-start / delta / block-end
//     都在这里发，宿主永远不会看到 run_mcp / Task / 占位名）。
replaceOnce(
  [
    '    let blockCount = 0;',
    '    for (const index of toolOrder) {',
    '      const call = [...calls.values()].find((candidate) => candidate.index === index);',
    '      if (call === void 0) continue;',
    '      const merged = traeAgentV3UnwrapCall(call.name, traeAgentV3MergeArgs(call.pieces), declared);',
    '      if (merged.name.length === 0) continue;',
    '      blockCount += 1;',
    '      yield { type: "block-end", index, block: { type: "tool-call", id: ToolCallId5(call.id), name: merged.name, arguments: JSON.stringify(merged.args) } };',
    '    }',
  ].join('\n'),
  [
    '    let blockCount = 0;',
    '    let emittedCalls = 0;',
    '    for (const index of toolOrder) {',
    '      const call = [...calls.values()].find((candidate) => candidate.index === index);',
    '      if (call === void 0) continue;',
    '      const merged = traeAgentV3UnwrapCall(call.name, traeAgentV3MergeArgs(call.pieces), declared, declaredSchemas);',
    '      if (merged.name.length === 0) continue;',
    '      blockCount += 1;',
    '      emittedCalls += 1;',
    '      yield { type: "block-start", index, blockType: "tool-call" };',
    '      yield { type: "tool-call-delta", index, id: ToolCallId5(call.id), name: merged.name, argumentsDelta: JSON.stringify(merged.args) };',
    '      yield { type: "block-end", index, block: { type: "tool-call", id: ToolCallId5(call.id), name: merged.name, arguments: JSON.stringify(merged.args) } };',
    '    }',
  ].join('\n'),
  'trae agent v3 tool call emit',
)

replaceOnce(
  '    const reason = toolOrder.length > 0 || finishReason === "tool_calls" ? { kind: "tool-calls" } : finishReason === "length" ? { kind: "max-tokens" } : { kind: "stop" };',
  '    const reason = emittedCalls > 0 ? { kind: "tool-calls" } : finishReason === "length" ? { kind: "max-tokens" } : { kind: "stop" };',
  'trae agent v3 finish reason',
)

// 13. 端点级拒绝的分类：HTTP 403 + JSON 正文含 access_rejected 与普通限流 /
//     登录态失效分开。`4011` 同时承担多种含义，所以三条腿缺一不可。
insertOnce(
  'function classifyTraeError(status, body) {',
  [
    '// [xdpool-local] 2026-12-26 U002：HTTP 403 + JSON 正文 message 含 `access_rejected`',
    '// 是**端点级**请求形状拒绝（本次是 create_agent_task 的 SDK 请求头校验），不是限流，',
    '// 也不是登录态失效。三条腿必须同时成立：只看裸 `4011` 子串会误伤普通限流 ——',
    '// U002 报文恰好也带 `code:4011`；非 403 上的同名文案尚未取证，不擅自扩大。',
    'function isTraeAccessRejected(status, body) {',
    '  if (Number(status) !== 403) return false;',
    '  const text = typeof body === "string" ? body.trim() : "";',
    '  if (text.length === 0) return false;',
    '  let parsed;',
    '  try {',
    '    parsed = JSON.parse(text);',
    '  } catch {',
    '    return false;',
    '  }',
    '  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;',
    '  const nested = parsed.error !== null && typeof parsed.error === "object" && !Array.isArray(parsed.error) ? parsed.error.message : void 0;',
    '  return [parsed.message, parsed.msg, nested].some((value) => typeof value === "string" && value.toLowerCase().includes("access_rejected"));',
    '}',
    '// 上游**真的**给了 Retry-After 才解析（秒数或 HTTP-date）；没有就返回 undefined。',
    '// 本地那套 1 小时兜底冷却不是上游解禁时间，不能伪装成它。',
    'function traeRetryAfterMs(headers) {',
    '  const raw = typeof headers?.get === "function" ? headers.get("retry-after") : null;',
    '  const text = typeof raw === "string" ? raw.trim() : "";',
    '  if (text.length === 0) return void 0;',
    '  if (/^\\d+$/.test(text)) {',
    '    const seconds = Number(text);',
    '    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1e3 : void 0;',
    '  }',
    '  const at = Date.parse(text);',
    '  if (Number.isNaN(at)) return void 0;',
    '  return Math.max(0, at - Date.now());',
    '}',
    '// 端点级拒绝的统一错误：不换号、不写冷却、不刷新 token。码不能用 AUTH（宿主 UI',
    '// 会替换成「请登录」），也不能用 RATE_LIMIT / QUOTA_EXCEEDED（会触发自动续跑与',
    '// 限额徽章）：INVALID_REQUEST + status 422 不在宿主默认重试表内。',
    'function traeAccessRejectedError(model, body, headers) {',
    '  const retryAfterMs = traeRetryAfterMs(headers);',
    '  const retryAfter = retryAfterMs === void 0 ? "" : `；上游 Retry-After 约 ${Math.ceil(retryAfterMs / 1e3)} 秒`;',
    '  const error = new LlmError8(',
    '    `trae: 上游拒绝了该端点的对话请求（模型 ${model}，HTTP 403 ${errorDetail5(body)}）——这是上游网关的请求形状校验，不是凭证失效，刷新或重新登录不会恢复${retryAfter}。若本插件已是最新版本，请把「插件版本 / 模型 / 发生时间 / 这条原文」反馈到仓库 issue。`,',
    '    "INVALID_REQUEST",',
    '    { status: 422 }',
    '  );',
    '  error.retryAfterMs = retryAfterMs;',
    '  error.traeAccessRejected = true;',
    '  return error;',
    '}',
    '',
    '',
  ].join('\n'),
  'function isTraeAccessRejected(status, body) {',
  'trae access rejected classifier',
)

replaceOnce(
  'function classifyTraeError(status, body) {\n  const lower = body.toLowerCase();\n',
  [
    'function classifyTraeError(status, body) {',
    '  // 端点级拒绝优先于一切关键词：报文里同时带 4011，落进 soft-rate 会写 1 小时',
    '  // 冷却、刷新 token、连续换号，把一个端点形状问题放大成「全池不可用」。',
    '  if (isTraeAccessRejected(status, body)) return "access-rejected";',
    '  const lower = body.toLowerCase();',
    '',
  ].join('\n'),
  'trae classify access rejected first',
)

replaceOnce(
  'function shouldRotateTraeAccount(kind) {\n  return kind !== "none";\n}',
  [
    'function shouldRotateTraeAccount(kind) {',
    '  // access-rejected 是端点级拒绝而非账号级限流：换号只会把请求放大到全池，',
    '  // 最终错误还会变成误导性的「所有账号均不可用」。',
    '  return kind !== "none" && kind !== "access-rejected";',
    '}',
  ].join('\n'),
  'trae rotate excludes access rejected',
  // 第 27 步会重写这段注释（access_rejected 现在允许分支内换号重试一次），届时整段
  // `to` 不再原样存在；用块内独有的一句做已应用判据。
  '账号侧那种可能由 stream 分支自己',
)

// 14. HTTP 分支：端点级拒绝不换号、不冷却、不刷新 token，但**先让 agent task 试一次**
//     —— chat 与 task 是两条各自校验请求头 / 工具槽的路径，前者 403 U002 不代表后者也
//     被拒。task 成功即整体成功；task 也拒绝（`agentV3RequestRefused`）、准入不满足或
//     回退失败，才按端点级拒绝收口。
replaceOnce(
  [
    '        lastKind = classifyTraeError(response.status, lastErrorText);',
    '        // [xdpool-local] traeAgentV3: chat 以业务码 4011 拒绝这个账号时，先问一次',
  ].join('\n'),
  [
    '        lastKind = classifyTraeError(response.status, lastErrorText);',
    '        // [xdpool-local] 2026-12-26 U002：端点级请求形状拒绝。换号只会把同一个',
    '        // 请求放大到全池，刷新 token 无效，本地 1 小时冷却也不代表上游解禁时间。',
    '        // 但 chat 被拒不代表 agent task 也被拒：准入满足时先问一次 task，它也拒绝',
    '        // 才判定为端点拒绝（与下面 4011 分支共用同一套「请求级拒绝」分流）。',
    '        if (lastKind === "access-rejected") {',
    '          if (this.agentV3Eligible(credential, options)) {',
    '            const agentV3KeyRejected = traeAgentV3StickyKey(credential, currentAccountId);',
    '            try {',
    '              yield* this.agentV3Turn(credential, options, agentV3KeyRejected);',
    '              return;',
    '            } catch (error) {',
    '              if (options.signal?.aborted) throw error;',
    '              if (!(error instanceof LlmError8)) throw error;',
    '              if (error.agentV3Why !== void 0) {',
    '                // 请求级拒绝：保留粘性，后续请求直接拿 task 的诊断，不再先白撞 chat。',
    '                if (error.agentV3RequestRefused === true) {',
    '                  traeAgentV3Hold(agentV3KeyRejected);',
    '                  throw error;',
    '                }',
    '                // 已经输出过内容：原错误抛出，不再回退、不再换号。',
    '                if (error.agentV3Emitted === true) throw error;',
    '                traeAgentV3Release(agentV3KeyRejected);',
    '              }',
    '            }',
    '          }',
    '          throw traeAccessRejectedError(options.model, lastErrorText, response.headers);',
    '        }',
    '        // [xdpool-local] traeAgentV3: chat 以业务码 4011 拒绝这个账号时，先问一次',
  ].join('\n'),
  'trae stream access rejected',
  // 第 25 步会把这块末尾的 `throw` 换成「先换号重试一次」，届时整段 `to` 不再原样
  // 存在；用块内一句独有的注释做已应用判据，回跑才不会误报锚点丢失。
  '// 但 chat 被拒不代表 agent task 也被拒',
)

// 15. 模块作用域的端点级拒绝错误（chat 与 agent task 共用同一套语义）。
insertOnce(
  'function traeAgentV3FailureCode(why) {',
  [
    '// agent task 端点级拒绝：与 chat 的 access_rejected 同一类，标记为请求级拒绝，',
    '// 调用方据此保留粘性、不换号、不冷却。',
    'function traeAgentV3EndpointRejected(status, why) {',
    '  const detail = why.code === null || why.code === void 0 || why.code === "" ? "" : ` (code ${String(why.code)})`;',
    '  const said = why.message === "" ? "no message" : why.message.slice(0, 300);',
    '  const error = new LlmError8(`trae: 上游拒绝了 agent task 端点（HTTP ${status}${detail}: ${said}）——这是请求形状校验（请求头 / available_tool_list），不是凭证失效，刷新或重新登录不会恢复。`, "INVALID_REQUEST", { status: 422 });',
    '  error.agentV3Why = why;',
    '  error.agentV3RequestRefused = true;',
    '  return error;',
    '}',
    '',
  ].join('\n'),
  'function traeAgentV3EndpointRejected(status, why) {',
  'trae agent v3 endpoint rejected',
)

// 16. 403 的刷新分支：`access_rejected` 不是凭证问题，先看正文再决定要不要刷新，
//     否则会先花一次 refresh + 一次上游重发，才落到错误分类上。这里**不能直接抛**：
//     chat 的 403 不代表 agent task 也被拒，正文命中时只是跳过刷新，把响应交给下面的
//     换号循环（`access-rejected` 分支先试 agent task，两个端点都拒才收口）。
replaceOnce(
  [
    '        traeAgentV3Release(agentV3Key);',
    '      }',
    '    }',
    '    let response = await this.send(credential, body, options);',
    '    if (!response.ok && (response.status === 401 || response.status === 403)) {',
    '      await this.options.refresh();',
  ].join('\n'),
  [
    '        traeAgentV3Release(agentV3Key);',
    '      }',
    '    }',
    '    let response = await this.send(credential, body, options);',
    '    // [xdpool-local] 2026-12-26 U002：403 正文若是 access_rejected，刷新 token 不会让',
    '    // 它恢复（缺的是请求头形状，不是新凭据），只会多打一次上游。',
    '    const chatRefusal = !response.ok && response.status === 403 ? await response.clone().text().catch(() => "") : "";',
    '    const chatEndpointRejected = isTraeAccessRejected(response.status, chatRefusal);',
    '    if (!response.ok && !chatEndpointRejected && (response.status === 401 || response.status === 403)) {',
    '      await this.options.refresh();',
  ].join('\n'),
  'trae 403 refresh guard',
)

// 17. 排查开关：默认开启回退（llm_utils_chat 现在存在端点级拒绝，默认关掉会让这些
//     账号彻底不可用），只在显式 DSH_TRAE_AGENT_V3=0 时跳过。
replaceOnce(
  [
    '  agentV3Eligible(credential, options) {',
    '    if (this.product.agentHost !== TRAE_AGENT_HOST) return false;',
  ].join('\n'),
  [
    '  agentV3Eligible(credential, options) {',
    '    // [xdpool-local] 2026-12-26：只做排查用的关闭开关。默认开启 —— llm_utils_chat',
    '    // 现在存在端点级拒绝，默认关掉回退会让这些账号彻底不可用。',
    '    if (process.env.DSH_TRAE_AGENT_V3 === "0") return false;',
    '    if (this.product.agentHost !== TRAE_AGENT_HOST) return false;',
  ].join('\n'),
  'trae agent v3 kill switch',
)

// 18. 代码审查返工（fail-closed）：`Task → subagent` 的参数校验不能因为「没有 schema」
//     就放行。缺 schema / schema 形状不认识 / 缺 required / 未知字段 / 类型不符一律判
//     为不兼容 —— 该调用在 emit 阶段被丢弃（name 为空），宿主既收不到未校验的
//     tool-call，也不会留下悬挂块（block-start 同样只在 emit 阶段发）。
replaceOnce(
  [
    '// 参数兼容：给了声明 schema 就按 required / properties 判，未知字段一律视为不兼容',
    '// —— 宁可拦截上游的 Task 形状，也不把猜出来的参数塞给宿主的 subagent。',
    'function traeAgentV3ArgsFit(schema, args) {',
    '  if (args === null || typeof args !== "object" || Array.isArray(args)) return false;',
    '  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return true;',
    '  const required = Array.isArray(schema.required) ? schema.required : [];',
    '  for (const key of required) {',
    '    if (!Object.prototype.hasOwnProperty.call(args, key)) return false;',
    '  }',
    '  const properties = schema.properties;',
    '  if (properties !== null && typeof properties === "object" && !Array.isArray(properties)) {',
    '    for (const key of Object.keys(args)) {',
    '      if (!Object.prototype.hasOwnProperty.call(properties, key)) return false;',
    '    }',
    '  }',
    '  return true;',
    '}',
  ].join('\n'),
  String.raw`// [xdpool-local] 2026-12-26 代码审查：Task → subagent 的参数校验改为 fail-closed。
// 缺 schema、schema 形状不认识、缺 required、未知字段、类型不符一律判为不兼容 ——
// 宁可拦截上游的 Task 形状，也不把没校验过的参数塞给宿主的 subagent。
function traeAgentV3TypeFits(type, value) {
  switch (type) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    case "array": return Array.isArray(value);
    case "object": return value !== null && typeof value === "object" && !Array.isArray(value);
    case "null": return value === null;
    default: return true;
  }
}
function traeAgentV3ValueFits(schema, value) {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return false;
  if (Array.isArray(schema.enum)) return schema.enum.some((allowed) => allowed === value);
  const branches = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null;
  if (branches !== null) return branches.some((branch) => traeAgentV3ValueFits(branch, value));
  if (typeof schema.type === "string") return traeAgentV3TypeFits(schema.type, value);
  if (Array.isArray(schema.type)) return schema.type.some((type) => traeAgentV3TypeFits(type, value));
  return true;
}
function traeAgentV3ArgsFit(schema, args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return false;
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return false;
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) return false;
    if (args[key] === void 0) return false;
  }
  const properties = schema.properties;
  const hasProperties = properties !== null && typeof properties === "object" && !Array.isArray(properties);
  const keys = Object.keys(args);
  if (keys.length > 0 && !hasProperties) return false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(properties, key)) return false;
    if (!traeAgentV3ValueFits(properties[key], args[key])) return false;
  }
  return true;
}`,
  'trae agent v3 task args fail-closed',
  'function traeAgentV3TypeFits(type, value) {',
)

// 19. 代码审查返工（脱敏）：凭据字段按大小写不敏感的 camelCase / snake_case /
//     kebab-case 识别，值一律抹成 <redacted>；上游正文里回显的 Authorization 值、
//     裸 JWT 也抹掉。顺序上先抹 header 形状再走 key:value —— `Bearer <token>` 的值
//     里没有分隔符，先走 key:value 只会把 `Bearer` 换成 <redacted> 而把 token 留下。
//     失败摘要 / whyOf / 错误消息三条出口共用这一个 scrubber。
replaceOnce(
  String.raw`function traeAgentV3BodySummary(text) {
  const raw = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (raw.length === 0) return "";
  const scrubbed = raw.replace(/("?(?:authorization|proxy-authorization|access_token|refresh_token|token|cookie|x-request-pin|pin)"?\s*[:=]\s*"?)[^",;}\s]+/gi, "$1<redacted>");
  return scrubbed.slice(0, 300);
}`,
  String.raw`// [xdpool-local] 2026-12-26 代码审查：凭据字段大小写不敏感（camelCase /
// snake_case / kebab-case 都算），值一律 <redacted>；上游回显的 Authorization 值
// 与裸 JWT 同样抹掉。失败摘要 / whyOf / 错误消息共用这一个 scrubber。
// 键本身直接写进正则（而不是「先抓任意键再 test」）：那样外层 message 的整段引号值
// 会被吞掉，嵌在正文里的 accessToken=... 就再也扫不到了。
var TRAE_AGENT_V3_SECRET_PAIR = /(["']?(?:authorization|proxy-authorization|access[-_]?token|refresh[-_]?token|id[-_]?token|session[-_]?token|api[-_]?key|client[-_]?secret|secret|password|passwd|cookie|x-request-pin|pin|token|signature|credential)["']?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^,;}\]\s]+)/gi;
function traeAgentV3Scrub(value) {
  let text = typeof value === "string" ? value : "";
  if (text.length === 0) return "";
  text = text.replace(/\b(Bearer|Basic|Digest)\s+[A-Za-z0-9\-._~+/=]{8,}/gi, "$1 <redacted>");
  text = text.replace(/\beyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}/g, "<redacted>");
  text = text.replace(TRAE_AGENT_V3_SECRET_PAIR, '$1"<redacted>"');
  return text;
}
function traeAgentV3BodySummary(text) {
  const raw = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (raw.length === 0) return "";
  return traeAgentV3Scrub(raw).slice(0, 300);
}`,
  'trae agent v3 credential scrub',
)

replaceOnce(
  '  return { status: Number(status) || 0, code, message: message.length > 0 ? message : raw.slice(0, 300) };',
  '  return { status: Number(status) || 0, code, message: traeAgentV3Scrub(message.length > 0 ? message : raw).slice(0, 300) };',
  'trae agent v3 why scrub',
)

replaceOnce(
  '  const message = `trae: agent task refused${detail}: ${why.message === "" ? "no message" : why.message.slice(0, 300)}`;',
  '  const message = `trae: agent task refused${detail}: ${why.message === "" ? "no message" : traeAgentV3Scrub(why.message).slice(0, 300)}`;',
  'trae agent v3 error scrub',
)

// 20. 代码审查第二轮：第 18 步仍留着「默认放行」的缺口 —— `traeAgentV3TypeFits` 的
//     `default` 返回 true、`traeAgentV3ValueFits` 在既无 type 也无 enum 时返回 true、
//     `required` 形状不对时被当成空数组。这里整块换成严格版：未识别的 type 名、
//     未实现的约束关键字（pattern / format / $ref / minimum …）一律判为不兼容，
//     对象按 properties / required / additionalProperties、数组按 items 递归校验，
//     不再忽略任何判不了的约束。锚点是第 18 步的产物，回跑由 marker 判已应用。
replaceOnce(
  String.raw`// [xdpool-local] 2026-12-26 代码审查：Task → subagent 的参数校验改为 fail-closed。
// 缺 schema、schema 形状不认识、缺 required、未知字段、类型不符一律判为不兼容 ——
// 宁可拦截上游的 Task 形状，也不把没校验过的参数塞给宿主的 subagent。
function traeAgentV3TypeFits(type, value) {
  switch (type) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    case "array": return Array.isArray(value);
    case "object": return value !== null && typeof value === "object" && !Array.isArray(value);
    case "null": return value === null;
    default: return true;
  }
}
function traeAgentV3ValueFits(schema, value) {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return false;
  if (Array.isArray(schema.enum)) return schema.enum.some((allowed) => allowed === value);
  const branches = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null;
  if (branches !== null) return branches.some((branch) => traeAgentV3ValueFits(branch, value));
  if (typeof schema.type === "string") return traeAgentV3TypeFits(schema.type, value);
  if (Array.isArray(schema.type)) return schema.type.some((type) => traeAgentV3TypeFits(type, value));
  return true;
}
function traeAgentV3ArgsFit(schema, args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return false;
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return false;
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) return false;
    if (args[key] === void 0) return false;
  }
  const properties = schema.properties;
  const hasProperties = properties !== null && typeof properties === "object" && !Array.isArray(properties);
  const keys = Object.keys(args);
  if (keys.length > 0 && !hasProperties) return false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(properties, key)) return false;
    if (!traeAgentV3ValueFits(properties[key], args[key])) return false;
  }
  return true;
}`,
  String.raw`// [xdpool-local] 2026-12-26 代码审查（第二轮）：Task → subagent 的参数校验严格
// fail-closed。缺 schema、schema 形状不认识、required 缺失或形状不对、未知字段、
// 未识别的 type 名、未实现的约束关键字、约束与类型不匹配 —— 一律判为不兼容。
// 这里没有「默认放行」的分支：判不出来就拦截。
var TRAE_AGENT_V3_SCHEMA_TYPES = /* @__PURE__ */ new Set(["string", "number", "integer", "boolean", "array", "object", "null"]);
var TRAE_AGENT_V3_SCHEMA_ANNOTATIONS = /* @__PURE__ */ new Set(["description", "title", "default", "examples", "example", "deprecated", "$comment", "$schema", "readOnly", "writeOnly"]);
var TRAE_AGENT_V3_SCHEMA_KEYWORDS = /* @__PURE__ */ new Set(["type", "enum", "const", "allOf", "anyOf", "oneOf", "nullable", "properties", "required", "additionalProperties", "items"]);
function traeAgentV3Has(schema, key) {
  return Object.prototype.hasOwnProperty.call(schema, key);
}
// 只认注解与已实现的约束。出现 pattern / format / $ref / minimum … 说明这条约束我们
// 判不了，按不兼容处理，而不是忽略它放行。
function traeAgentV3SchemaKnown(schema) {
  for (const key of Object.keys(schema)) {
    if (TRAE_AGENT_V3_SCHEMA_ANNOTATIONS.has(key)) continue;
    if (TRAE_AGENT_V3_SCHEMA_KEYWORDS.has(key)) continue;
    return false;
  }
  return true;
}
function traeAgentV3SameValue(left, right) {
  if (left === right) return true;
  if (left === null || right === null) return false;
  if (typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && traeAgentV3SameValue(left[key], right[key]));
}
function traeAgentV3TypeFits(type, value) {
  switch (type) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    case "array": return Array.isArray(value);
    case "object": return value !== null && typeof value === "object" && !Array.isArray(value);
    case "null": return value === null;
    default: return false;
  }
}
function traeAgentV3TypesOf(schema) {
  if (!traeAgentV3Has(schema, "type")) {
    if (traeAgentV3Has(schema, "properties") || traeAgentV3Has(schema, "required") || traeAgentV3Has(schema, "additionalProperties")) return ["object"];
    if (traeAgentV3Has(schema, "items")) return ["array"];
    return [];
  }
  const declared = schema.type;
  if (typeof declared === "string") return [declared];
  if (Array.isArray(declared) && declared.length > 0 && declared.every((entry) => typeof entry === "string")) return declared;
  return null;
}
function traeAgentV3ObjectFits(schema, value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  let required = [];
  if (traeAgentV3Has(schema, "required")) {
    if (!Array.isArray(schema.required) || !schema.required.every((key) => typeof key === "string" && key.length > 0)) return false;
    required = schema.required;
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) return false;
    if (value[key] === void 0) return false;
  }
  let properties = null;
  if (traeAgentV3Has(schema, "properties")) {
    if (schema.properties === null || typeof schema.properties !== "object" || Array.isArray(schema.properties)) return false;
    properties = schema.properties;
  }
  let extra = null;
  if (traeAgentV3Has(schema, "additionalProperties")) {
    const declared = schema.additionalProperties;
    if (declared === true) extra = true;
    else if (declared !== null && typeof declared === "object" && !Array.isArray(declared)) extra = declared;
    else if (declared !== false) return false;
  }
  for (const key of Object.keys(value)) {
    const isDeclared = properties !== null && Object.prototype.hasOwnProperty.call(properties, key);
    if (isDeclared) {
      if (!traeAgentV3ValueFits(properties[key], value[key])) return false;
      continue;
    }
    if (extra === true) continue;
    if (extra === null) return false;
    if (!traeAgentV3ValueFits(extra, value[key])) return false;
  }
  return true;
}
function traeAgentV3ArrayFits(schema, value) {
  if (!Array.isArray(value)) return false;
  if (!traeAgentV3Has(schema, "items")) return value.length === 0;
  const items = schema.items;
  if (items === null || typeof items !== "object" || Array.isArray(items)) return false;
  return value.every((entry) => traeAgentV3ValueFits(items, entry));
}
function traeAgentV3ValueFits(schema, value) {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return false;
  if (value === void 0) return false;
  if (!traeAgentV3SchemaKnown(schema)) return false;
  let constrained = false;
  if (traeAgentV3Has(schema, "const")) {
    constrained = true;
    if (!traeAgentV3SameValue(schema.const, value)) return false;
  }
  if (traeAgentV3Has(schema, "enum")) {
    constrained = true;
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) return false;
    if (!schema.enum.some((allowed) => traeAgentV3SameValue(allowed, value))) return false;
  }
  for (const keyword of ["allOf", "anyOf", "oneOf"]) {
    if (!traeAgentV3Has(schema, keyword)) continue;
    constrained = true;
    const branches = schema[keyword];
    if (!Array.isArray(branches) || branches.length === 0) return false;
    const fits = branches.map((branch) => traeAgentV3ValueFits(branch, value));
    if (keyword === "allOf" ? !fits.every(Boolean) : !fits.some(Boolean)) return false;
  }
  if (value === null && schema.nullable === true) return true;
  const types = traeAgentV3TypesOf(schema);
  if (types === null) return false;
  if (types.length === 0) return constrained;
  if (types.some((entry) => !TRAE_AGENT_V3_SCHEMA_TYPES.has(entry))) return false;
  if ((traeAgentV3Has(schema, "properties") || traeAgentV3Has(schema, "required") || traeAgentV3Has(schema, "additionalProperties")) && !types.includes("object")) return false;
  if (traeAgentV3Has(schema, "items") && !types.includes("array")) return false;
  const matched = types.filter((entry) => traeAgentV3TypeFits(entry, value));
  if (matched.length === 0) return false;
  const structural = traeAgentV3Has(schema, "properties") || traeAgentV3Has(schema, "required") || traeAgentV3Has(schema, "additionalProperties") || traeAgentV3Has(schema, "items");
  if (constrained && !structural) return true;
  for (const entry of matched) {
    if (entry === "object" && !traeAgentV3ObjectFits(schema, value)) return false;
    if (entry === "array" && !traeAgentV3ArrayFits(schema, value)) return false;
  }
  return true;
}
function traeAgentV3ArgsFit(schema, args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return false;
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return false;
  return traeAgentV3ValueFits(schema, args);
}`,
  'trae agent v3 task args strict fail-closed',
  'function traeAgentV3SchemaKnown(schema) {',
)

// 21. 代码审查第三轮：三处语义修正 ——
//     (a) `required` 提到类型分支之前单独判定（独立 helper），不再依赖「值恰好被判成
//         object」才检查；
//     (b) `oneOf` 改成「恰好一个分支通过」，`some()` 会把两个都命中的情况放过；
//     (c) `nullable` 只在类型名白名单与「约束 / 类型一致性」都判过之后才放宽 null，
//         不再拿它绕过未识别的 type 名或结构声明冲突。
replaceOnce(
  String.raw`function traeAgentV3ValueFits(schema, value) {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return false;
  if (value === void 0) return false;
  if (!traeAgentV3SchemaKnown(schema)) return false;
  let constrained = false;
  if (traeAgentV3Has(schema, "const")) {
    constrained = true;
    if (!traeAgentV3SameValue(schema.const, value)) return false;
  }
  if (traeAgentV3Has(schema, "enum")) {
    constrained = true;
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) return false;
    if (!schema.enum.some((allowed) => traeAgentV3SameValue(allowed, value))) return false;
  }
  for (const keyword of ["allOf", "anyOf", "oneOf"]) {
    if (!traeAgentV3Has(schema, keyword)) continue;
    constrained = true;
    const branches = schema[keyword];
    if (!Array.isArray(branches) || branches.length === 0) return false;
    const fits = branches.map((branch) => traeAgentV3ValueFits(branch, value));
    if (keyword === "allOf" ? !fits.every(Boolean) : !fits.some(Boolean)) return false;
  }
  if (value === null && schema.nullable === true) return true;
  const types = traeAgentV3TypesOf(schema);
  if (types === null) return false;
  if (types.length === 0) return constrained;
  if (types.some((entry) => !TRAE_AGENT_V3_SCHEMA_TYPES.has(entry))) return false;
  if ((traeAgentV3Has(schema, "properties") || traeAgentV3Has(schema, "required") || traeAgentV3Has(schema, "additionalProperties")) && !types.includes("object")) return false;
  if (traeAgentV3Has(schema, "items") && !types.includes("array")) return false;
  const matched = types.filter((entry) => traeAgentV3TypeFits(entry, value));
  if (matched.length === 0) return false;
  const structural = traeAgentV3Has(schema, "properties") || traeAgentV3Has(schema, "required") || traeAgentV3Has(schema, "additionalProperties") || traeAgentV3Has(schema, "items");
  if (constrained && !structural) return true;
  for (const entry of matched) {
    if (entry === "object" && !traeAgentV3ObjectFits(schema, value)) return false;
    if (entry === "array" && !traeAgentV3ArrayFits(schema, value)) return false;
  }
  return true;
}`,
  String.raw`// required 是否齐备：单独一个判定，先于类型分支执行。值不是对象时由类型检查兜住
// （这里只负责「形状合法的 required 列表 + 对象值必须齐备」）。
function traeAgentV3RequiredFits(schema, value) {
  if (!traeAgentV3Has(schema, "required")) return true;
  if (!Array.isArray(schema.required) || !schema.required.every((key) => typeof key === "string" && key.length > 0)) return false;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return true;
  for (const key of schema.required) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) return false;
    if (value[key] === void 0) return false;
  }
  return true;
}
function traeAgentV3ValueFits(schema, value) {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return false;
  if (value === void 0) return false;
  if (!traeAgentV3SchemaKnown(schema)) return false;
  let constrained = false;
  if (traeAgentV3Has(schema, "const")) {
    constrained = true;
    if (!traeAgentV3SameValue(schema.const, value)) return false;
  }
  if (traeAgentV3Has(schema, "enum")) {
    constrained = true;
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) return false;
    if (!schema.enum.some((allowed) => traeAgentV3SameValue(allowed, value))) return false;
  }
  for (const keyword of ["allOf", "anyOf", "oneOf"]) {
    if (!traeAgentV3Has(schema, keyword)) continue;
    constrained = true;
    const branches = schema[keyword];
    if (!Array.isArray(branches) || branches.length === 0) return false;
    const hits = branches.filter((branch) => traeAgentV3ValueFits(branch, value)).length;
    if (keyword === "allOf" && hits !== branches.length) return false;
    if (keyword === "anyOf" && hits === 0) return false;
    if (keyword === "oneOf" && hits !== 1) return false;
  }
  if (!traeAgentV3RequiredFits(schema, value)) return false;
  const types = traeAgentV3TypesOf(schema);
  if (types === null) return false;
  if (types.length === 0) return constrained;
  if (types.some((entry) => !TRAE_AGENT_V3_SCHEMA_TYPES.has(entry))) return false;
  if ((traeAgentV3Has(schema, "properties") || traeAgentV3Has(schema, "required") || traeAgentV3Has(schema, "additionalProperties")) && !types.includes("object")) return false;
  if (traeAgentV3Has(schema, "items") && !types.includes("array")) return false;
  if (value === null && schema.nullable === true) return true;
  const matched = types.filter((entry) => traeAgentV3TypeFits(entry, value));
  if (matched.length === 0) return false;
  const structural = traeAgentV3Has(schema, "properties") || traeAgentV3Has(schema, "required") || traeAgentV3Has(schema, "additionalProperties") || traeAgentV3Has(schema, "items");
  if (constrained && !structural) return true;
  for (const entry of matched) {
    if (entry === "object" && !traeAgentV3ObjectFits(schema, value)) return false;
    if (entry === "array" && !traeAgentV3ArrayFits(schema, value)) return false;
  }
  return true;
}`,
  'trae agent v3 required oneOf nullable fix',
  'function traeAgentV3RequiredFits(schema, value) {',
)

// 22. 代码审查第四轮：对象类 schema 必须显式声明 `required`。缺这个键时无法判断
//     哪些字段是必填的，按项目既定的 fail-closed 策略直接拒绝（`required: []` 表示
//     「没有必填字段」，属于已声明）。顶层与嵌套对象共用 `traeAgentV3ObjectFits`。
replaceOnce(
  String.raw`  let required = [];
  if (traeAgentV3Has(schema, "required")) {
    if (!Array.isArray(schema.required) || !schema.required.every((key) => typeof key === "string" && key.length > 0)) return false;
    required = schema.required;
  }`,
  String.raw`  // fail-closed：对象类 schema 必须显式声明 required（空数组 = 没有必填字段）。
  // 缺这个键就无从判断哪些字段必填，一律拒绝，而不是当成「全都可选」放行。
  if (!traeAgentV3Has(schema, "required")) return false;
  if (!Array.isArray(schema.required) || !schema.required.every((key) => typeof key === "string" && key.length > 0)) return false;
  const required = schema.required;`,
  'trae agent v3 require declared required',
  '// fail-closed：对象类 schema 必须显式声明 required（空数组 = 没有必填字段）。',
)

// 23. 代码审查第五轮：`nullable` 的 null 快速返回原先排在「对象类 schema 必须显式
//     声明 required」之前，`{type:["object","null"], nullable:true, properties:{…}}`
//     缺 required 时传 null 会直接 return true，绕过 fail-closed。这里把这道**只看
//     schema 本身**的结构检查提到 nullable 之前；顶层与嵌套都走同一条
//     `traeAgentV3ValueFits`，不需要改 `traeAgentV3ObjectFits` 的既有判定。
insertOnce(
  'function traeAgentV3RequiredFits(schema, value) {',
  String.raw`// 对象类 schema 的口径与 traeAgentV3ObjectFits 一致：type 含 object，或带对象结构字段。
function traeAgentV3IsObjectSchema(schema, types) {
  if (types.includes("object")) return true;
  return traeAgentV3Has(schema, "properties") || traeAgentV3Has(schema, "additionalProperties");
}
// 只看 schema：是否显式声明了合法的 required（空数组也算已声明）。
function traeAgentV3RequiredDeclared(schema) {
  if (!traeAgentV3Has(schema, "required")) return false;
  return Array.isArray(schema.required) && schema.required.every((key) => typeof key === "string" && key.length > 0);
}
`,
  'function traeAgentV3RequiredDeclared(schema) {',
  'trae agent v3 required declared helpers',
)

replaceOnce(
  String.raw`  if (traeAgentV3Has(schema, "items") && !types.includes("array")) return false;
  if (value === null && schema.nullable === true) return true;`,
  String.raw`  if (traeAgentV3Has(schema, "items") && !types.includes("array")) return false;
  // 对象类 schema 的 required 声明检查必须在 nullable 之前：它只看 schema 本身，
  // 不因 value 是 null 而跳过，否则 {type:["object","null"], nullable:true} 缺 required
  // 时会绕过 fail-closed。顶层与嵌套都经过这里。
  if (traeAgentV3IsObjectSchema(schema, types) && !traeAgentV3RequiredDeclared(schema)) return false;
  if (value === null && schema.nullable === true) return true;`,
  'trae agent v3 required declared before nullable',
  '// 对象类 schema 的 required 声明检查必须在 nullable 之前',
)

// 24. 2026-12-27：`access_rejected` 的文案不再断言「一定是请求形状问题」。
//     同一个 403 报文也可能是**账号侧**拒绝（该账号在上游被单独判死），响应上没有可
//     区分字段。第 25 步的换号重试会把结论带进消息，所以这里加一个可选的 `note`
//     参数：缺省时与旧调用完全一致（宿主拿到的仍是 INVALID_REQUEST + status 422）。
replaceOnce(
  [
    'function traeAccessRejectedError(model, body, headers) {',
    '  const retryAfterMs = traeRetryAfterMs(headers);',
    '  const retryAfter = retryAfterMs === void 0 ? "" : `；上游 Retry-After 约 ${Math.ceil(retryAfterMs / 1e3)} 秒`;',
    '  const error = new LlmError8(',
    '    `trae: 上游拒绝了该端点的对话请求（模型 ${model}，HTTP 403 ${errorDetail5(body)}）——这是上游网关的请求形状校验，不是凭证失效，刷新或重新登录不会恢复${retryAfter}。若本插件已是最新版本，请把「插件版本 / 模型 / 发生时间 / 这条原文」反馈到仓库 issue。`,',
  ].join('\n'),
  [
    'function traeAccessRejectedError(model, body, headers, note = "") {',
    '  const retryAfterMs = traeRetryAfterMs(headers);',
    '  const retryAfter = retryAfterMs === void 0 ? "" : `；上游 Retry-After 约 ${Math.ceil(retryAfterMs / 1e3)} 秒`;',
    '  const error = new LlmError8(',
    '    `trae: 上游拒绝了该端点的对话请求（模型 ${model}，HTTP 403 ${errorDetail5(body)}）——可能是账号侧（该账号被上游判为 access_rejected）也可能是端点侧（请求形状不符）拒绝，两者在响应上无法区分；不是凭证失效，刷新或重新登录不会恢复${retryAfter}。${note}若本插件已是最新版本，请把「插件版本 / 模型 / 发生时间 / 这条原文」反馈到仓库 issue。`,',
  ].join('\n'),
  'trae access rejected message',
  '（该账号被上游判为 access_rejected）',
)

// 25. 2026-12-27：`access_rejected` 允许**换号重试一次**。
//     403 + `access_rejected [U002]` 原先一律按端点级拒绝收口，理由是「请求形状不对，
//     换号只会把请求放大到全池」。但 2026-12-27 的实测推翻了单因结论：同一台机器、
//     同一模型、同一档位（`light` / `high` / `extra_high`）连打 20 余次全部 200，而
//     报障账号在桌面端稳定 403 —— 同一个报文也可能来自**账号侧**（该账号在上游被
//     单独拒绝），响应上没有可区分字段。所以：池里还有未试过的账号且未达
//     `DSH_TRAE_MAX_ROTATE` 时先换一个号重发一次；备号也拒（或无备号）才按端点拒绝
//     抛出，并把「已换号重试一次」与各账号失败原因写进消息。
//     **只换一次**、且不写冷却（`recordsTraeRateLimit` 对 access-rejected 为 false）：
//     判错的代价只是一次多余请求，不会把请求放大到全池，也不会白白丢账号。
replaceOnce(
  [
    '    let emptyRetried = false;',
    '    let lastStatus = response.status;',
  ].join('\n'),
  [
    '    let emptyRetried = false;',
    '    // [xdpool-local] access_rejected 只换号重试一次（见下面的分支），不是无限轮。',
    '    let accessRejectedRotated = false;',
    '    let lastStatus = response.status;',
  ].join('\n'),
  'trae access rejected rotation flag',
  'let accessRejectedRotated = false;',
)

replaceOnce(
  [
    '          }',
    '          throw traeAccessRejectedError(options.model, lastErrorText, response.headers);',
  ].join('\n'),
  [
    '          }',
    '          // [xdpool-local] 2026-12-27：403 + access_rejected 也可能是账号侧拒绝（该账号在上游',
    '          // 被单独判死），与端点侧请求形状不符在响应上无法区分。池里还有未试过的账号、',
    '          // 未达 DSH_TRAE_MAX_ROTATE 时先换一个号重发一次；备号也拒（或无备号）才抛出。',
    '          // 只换一次、不写冷却：这不是账号级限流，不该把请求放大到全池，判错的代价只是',
    '          // 一次多余请求。换号成功即 continue，本轮由新账号继续走上面的 HTTP/SSE 判定。',
    '          if (!accessRejectedRotated && this.options.accountPool !== void 0 && canRotate()) {',
    '            accessRejectedRotated = true;',
    '            failures.push(traeRotateFailureNote(currentAccountId, lastStatus, lastErrorText));',
    '            const retried = await this.rotateTraeAccount(options, triedAccounts, currentAccountId, false);',
    '            if (retried !== void 0) {',
    '              rotations += 1;',
    '              credential = retried.credential;',
    '              currentAccountId = retried.accountId;',
    '              response = await this.send(credential, body, options);',
    '              continue;',
    '            }',
    '          }',
    '          const accessRejectedNote = accessRejectedRotated ? `已换号重试一次，备号同样被拒${traeRotateFailureSuffix(failures)}。` : "";',
    '          throw traeAccessRejectedError(options.model, lastErrorText, response.headers, accessRejectedNote);',
  ].join('\n'),
  'trae access rejected rotate once',
  'accessRejectedNote = accessRejectedRotated ?',
)

// 26. 2026-12-27：防御性档位校验。`reasoningFor(model).efforts` 是上游声明的可选
//     档位（实测 `deepseek-v4.1-flash-1214` 是 `light / high / extra_high`，**没有**
//     `low`）；宿主带一个未声明的档位上来时，网关会按请求形状拒掉整个请求。这里
//     与 `pack.js` 里另一家适配器的写法对齐（`efforts.includes(...)` 才发），只是
//     Trae 的声明来自 `reasoningFor`。声明未知（远端元数据没加载）时保持原行为，
//     不擅自省略 —— 否则会静默丢掉用户选的档位。
replaceOnce(
  [
    '    if (options.reasoningEffort !== void 0) {',
    '      openaiBody.reasoning_effort = options.reasoningEffort;',
    '    }',
  ].join('\n'),
  [
    '    const declaredEfforts = this.reasoningFor?.(options.model)?.efforts?.map((effort) => effort.id) ?? [];',
    '    if (options.reasoningEffort !== void 0 && (declaredEfforts.length === 0 || declaredEfforts.includes(options.reasoningEffort))) {',
    '      openaiBody.reasoning_effort = options.reasoningEffort;',
    '    }',
  ].join('\n'),
  'trae reasoning effort declared only',
  'const declaredEfforts = this.reasoningFor?.(',
)

// 27. 第 25 步改了行为，两处注释必须跟着改，否则下一个人会照着「不换号」维护：
//     `shouldRotateTraeAccount` 的排除理由，以及 `traeAccessRejectedError` 头上的
//     「不换号」结论（现在是最多换一次，由 stream 分支自己封顶）。
replaceOnce(
  [
    'function shouldRotateTraeAccount(kind) {',
    '  // access-rejected 是端点级拒绝而非账号级限流：换号只会把请求放大到全池，',
    '  // 最终错误还会变成误导性的「所有账号均不可用」。',
    '  return kind !== "none" && kind !== "access-rejected";',
  ].join('\n'),
  [
    'function shouldRotateTraeAccount(kind) {',
    '  // access-rejected 不走这条**无限轮换**：它可能只是端点级请求形状问题，全池轮转还会',
    '  // 把最终错误变成误导性的「所有账号均不可用」。账号侧那种可能由 stream 分支自己',
    '  // 换号重试一次（`accessRejectedRotated`），那里有明确上限，不经过这里。',
    '  return kind !== "none" && kind !== "access-rejected";',
  ].join('\n'),
  'trae rotate comment after single retry',
  '不经过这里。',
)

replaceOnce(
  '// 端点级拒绝的统一错误：不换号、不写冷却、不刷新 token。码不能用 AUTH（宿主 UI',
  '// 端点级拒绝的统一错误：不写冷却、不刷新 token、至多换号重试一次（封顶在 stream 分支）。码不能用 AUTH（宿主 UI',
  'trae access rejected error comment',
  '至多换号重试一次',
)

// 28. 2026-12-28：能力覆盖表。远端 `display_config.multimodal` 会骗人 —— 实测
//     `deepseek-v4.1-flash-1214` 在目录里声明多模态，带图却稳定被上游 403
//     `access_rejected [U002]`（同一张图在别的模型上不报）。命中覆盖表就直接报纯
//     文本，DSH 会在附件准入阶段把图换成占位文本，用户看到「当前模型不支持图片」，
//     而不是整轮对话变成 403。`DSH_TRAE_TEXT_ONLY=id1,id2` 可追加（大小写不敏感，
//     带 provider 前缀的 id 取最后一段比较）。
insertOnce(
  'var TRAE_MAX_MODE_TYPE = 1;',
  [
    '',
    '// [xdpool-local] 2026-12-28 能力覆盖表：远端 multimodal 声明不可信时以这里为准。',
    '// 实测：deepseek-v4.1-flash-1214 声明多模态，带图必被上游 403 access_rejected [U002]。',
    'var TRAE_TEXT_ONLY_MODELS = ["deepseek-v4.1-flash-1214"];',
    'function traeTextOnlyModel(model) {',
    '  const raw = typeof model === "string" ? model.trim().toLowerCase() : "";',
    '  if (raw.length === 0) return false;',
    '  const bare = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;',
    '  const extra = typeof process.env.DSH_TRAE_TEXT_ONLY === "string" ? process.env.DSH_TRAE_TEXT_ONLY : "";',
    '  return [...TRAE_TEXT_ONLY_MODELS, ...extra.split(",")].some((entry) => {',
    '    const id = String(entry).trim().toLowerCase();',
    '    if (id.length === 0) return false;',
    '    const idBare = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;',
    '    return idBare === bare;',
    '  });',
    '}',
  ].join('\n'),
  '// [xdpool-local] 2026-12-28 能力覆盖表',
  'trae text only model table',
  'after',
)

replaceOnce(
  [
    '  inputModalitiesFor(model) {',
    '    return this.remoteMeta.get(model)?.multimodal === true ? ["text", "image"] : ["text"];',
  ].join('\n'),
  [
    '  inputModalitiesFor(model) {',
    '    // [xdpool-local] 2026-12-28：覆盖表优先 —— 远端的 multimodal 声明不可信（见',
    '    // TRAE_TEXT_ONLY_MODELS）。命中即纯文本，图在附件准入阶段就被换成占位文本。',
    '    if (traeTextOnlyModel(model)) return ["text"];',
    '    return this.remoteMeta.get(model)?.multimodal === true ? ["text", "image"] : ["text"];',
  ].join('\n'),
  'trae modality text only override',
  // 第 30 步会把这段换成三档 `traeModalityOverride`，届时 `traeTextOnlyModel` 那行不在了；
  // 用最终态那一行做已应用判据，回跑才不会误报锚点丢失。
  'if (override === "on") return ["text", "image"];',
)

// 29. 2026-12-28：历史图剥离。上游只认**当前轮**（最后一条 assistant 之后）的图；
//     更早轮次的图不仅没用，还是「会话中毒」的成因 —— 失败的一轮没有 assistant 收尾，
//     之后用户打的字仍属于同一轮，那张老图就一直是「当前轮」的图，于是每条纯文字都
//     继续 403。所以只把最后一条**人类** user 消息的图发出去（tool 结果转换出来的
//     user 消息不算），其余换成 `TRAE_AGENT_V3_OLD_IMAGE` 占位文本（V3 通道早就在用
//     同一句话）。
replaceOnce(
  [
    'function userContentParts4(content, imageUrls) {',
    '  const parts = [];',
    '  let hasImage = false;',
    '  for (const raw of content) {',
    '    if (typeof raw !== "object" || raw === null) continue;',
    '    const block = raw;',
    '    if (block.type === "text") {',
    '      const text = String(block.text ?? "");',
    '      if (text.length > 0) parts.push({ type: "text", text });',
    '      continue;',
    '    }',
    '    if (block.type === "image") {',
    '      hasImage = true;',
    '      const url = block.attachment?.attachmentId === void 0 ? void 0 : imageUrls.get(String(block.attachment.attachmentId));',
    '      parts.push(url === void 0 ? { type: "text", text: "[image unavailable]" } : { type: "image_url", image_url: { url } });',
    '      continue;',
    '    }',
  ].join('\n'),
  [
    'function userContentParts4(content, imageUrls, keepImages = true) {',
    '  const parts = [];',
    '  let hasImage = false;',
    '  for (const raw of content) {',
    '    if (typeof raw !== "object" || raw === null) continue;',
    '    const block = raw;',
    '    if (block.type === "text") {',
    '      const text = String(block.text ?? "");',
    '      if (text.length > 0) parts.push({ type: "text", text });',
    '      continue;',
    '    }',
    '    if (block.type === "image") {',
    '      hasImage = true;',
    '      // [xdpool-local] 2026-12-28：非当前轮的图换成占位文本，不发给上游。',
    '      if (!keepImages) {',
    '        parts.push({ type: "text", text: TRAE_AGENT_V3_OLD_IMAGE });',
    '        continue;',
    '      }',
    '      const url = block.attachment?.attachmentId === void 0 ? void 0 : imageUrls.get(String(block.attachment.attachmentId));',
    '      parts.push(url === void 0 ? { type: "text", text: "[image unavailable]" } : { type: "image_url", image_url: { url } });',
    '      continue;',
    '    }',
  ].join('\n'),
  'trae history image placeholder',
  '// [xdpool-local] 2026-12-28：非当前轮的图换成占位文本，不发给上游。',
)

replaceOnce(
  '      const inner = userContentParts4(block.content, imageUrls);',
  '      const inner = userContentParts4(block.content, imageUrls, keepImages);',
  'trae tool image keep flag',
  'userContentParts4(block.content, imageUrls, keepImages)',
)

replaceOnce(
  [
    '  let pendingToolImages = [];',
    '  const flushToolImages = () => {',
    '    if (pendingToolImages.length === 0) return;',
    '    wire.push({',
    '      role: "user",',
    '      content: [{ type: "text", text: TOOL_RESULT_IMAGE_TEXT4 }, ...pendingToolImages]',
    '    });',
    '    pendingToolImages = [];',
    '  };',
    '  for (const message2 of normalized) {',
  ].join('\n'),
  [
    '  let pendingToolImages = [];',
    '  const flushToolImages = () => {',
    '    if (pendingToolImages.length === 0) return;',
    '    wire.push({',
    '      role: "user",',
    '      content: [{ type: "text", text: TOOL_RESULT_IMAGE_TEXT4 }, ...pendingToolImages]',
    '    });',
    '    pendingToolImages = [];',
    '  };',
    '  // [xdpool-local] 2026-12-28：最后一条**人类** user 消息的下标 —— 只有它的图发给上游，',
    '  // 其余换成占位文本（tool 结果转换出来的 user 消息不算「人类」，否则一张图配一次工具调用',
    '  // 就会把当前轮的图判成历史图）。',
    '  let lastUserIndex = -1;',
    '  for (let index = 0; index < normalized.length; index += 1) {',
    '    const candidate = normalized[index];',
    '    if (candidate.role !== "user") continue;',
    '    const blocks = Array.isArray(candidate.content) ? candidate.content : [];',
    '    const onlyToolResults = blocks.length > 0 && blocks.every((block) => typeof block === "object" && block !== null && block.type === "tool-result");',
    '    if (!onlyToolResults) lastUserIndex = index;',
    '  }',
    '  for (let messageIndex = 0; messageIndex < normalized.length; messageIndex += 1) {',
    '    const message2 = normalized[messageIndex];',
  ].join('\n'),
  'trae serialize last user index',
  'let lastUserIndex = -1;',
)

replaceOnce(
  '    const parts = imageUrls === void 0 ? void 0 : userContentParts4(outerContent, imageUrls);',
  '    const parts = imageUrls === void 0 ? void 0 : userContentParts4(outerContent, imageUrls, messageIndex === lastUserIndex);',
  'trae serialize user parts keep flag',
  'userContentParts4(outerContent, imageUrls, messageIndex === lastUserIndex)',
)

replaceOnce(
  '      const innerParts = imageUrls === void 0 ? void 0 : Array.isArray(result.content) ? userContentParts4(result.content, imageUrls) : void 0;',
  '      const innerParts = imageUrls === void 0 ? void 0 : Array.isArray(result.content) ? userContentParts4(result.content, imageUrls, messageIndex === lastUserIndex) : void 0;',
  'trae serialize tool parts keep flag',
  'userContentParts4(result.content, imageUrls, messageIndex === lastUserIndex)',
)

// 30. 2026-12-28 补刀：默认表补上**不带 `-1214` 后缀**的 `deepseek-v4.1-flash`
//     （真实报障用的就是这个 id，只钉 `-1214` 等于没钉），并把「手动开启」提到最高
//     优先级：`DSH_TRAE_VISION_MODELS`（显式 ON）> `DSH_TRAE_TEXT_ONLY` + 默认表
//     （显式/默认 OFF）> 远端 `multimodal`。与 `src/catalog.ts` 里 WorkBuddy 的口径
//     一致（开着优先于关掉，关掉优先于上游声明），这样上游恢复后用户能自己开回来。
replaceOnce(
  [
    'var TRAE_TEXT_ONLY_MODELS = ["deepseek-v4.1-flash-1214"];',
    'function traeTextOnlyModel(model) {',
    '  const raw = typeof model === "string" ? model.trim().toLowerCase() : "";',
    '  if (raw.length === 0) return false;',
    '  const bare = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;',
    '  const extra = typeof process.env.DSH_TRAE_TEXT_ONLY === "string" ? process.env.DSH_TRAE_TEXT_ONLY : "";',
    '  return [...TRAE_TEXT_ONLY_MODELS, ...extra.split(",")].some((entry) => {',
    '    const id = String(entry).trim().toLowerCase();',
    '    if (id.length === 0) return false;',
    '    const idBare = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;',
    '    return idBare === bare;',
    '  });',
    '}',
  ].join('\n'),
  [
    '// 实测报障用的是不带 -1214 后缀的 id，两个都要钉。',
    'var TRAE_TEXT_ONLY_MODELS = ["deepseek-v4.1-flash", "deepseek-v4.1-flash-1214"];',
    'function traeEnvModelList(name) {',
    '  const raw = typeof process.env[name] === "string" ? process.env[name] : "";',
    '  return raw.split(",").map((entry) => entry.trim().toLowerCase()).filter((entry) => entry.length > 0);',
    '}',
    '// provider 前缀（`trae/xxx`）与大小写都不参与比较。',
    'function traeBareModelId(model) {',
    '  const raw = typeof model === "string" ? model.trim().toLowerCase() : "";',
    '  return raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;',
    '}',
    'function traeModelListed(model, ids) {',
    '  const bare = traeBareModelId(model);',
    '  if (bare.length === 0) return false;',
    '  return ids.some((entry) => traeBareModelId(entry) === bare);',
    '}',
    '// 三档优先级：手动开启 > 手动/默认关掉 > 远端 multimodal。「开启」必须能压过默认表，',
    '// 否则上游恢复视觉后用户没有任何办法改回来。',
    'function traeModalityOverride(model) {',
    '  if (traeModelListed(model, traeEnvModelList("DSH_TRAE_VISION_MODELS"))) return "on";',
    '  const off = [...traeEnvModelList("DSH_TRAE_TEXT_ONLY"), ...TRAE_TEXT_ONLY_MODELS];',
    '  if (traeModelListed(model, off)) return "off";',
    '  return void 0;',
    '}',
  ].join('\n'),
  'trae modality override three tiers',
  'function traeModalityOverride(model) {',
)

replaceOnce(
  [
    '    // [xdpool-local] 2026-12-28：覆盖表优先 —— 远端的 multimodal 声明不可信（见',
    '    // TRAE_TEXT_ONLY_MODELS）。命中即纯文本，图在附件准入阶段就被换成占位文本。',
    '    if (traeTextOnlyModel(model)) return ["text"];',
  ].join('\n'),
  [
    '    // [xdpool-local] 2026-12-28：手动开关优先于默认表和远端声明（见 traeModalityOverride）。',
    '    // 「关」的时候图在附件准入阶段就被换成占位文本，不会走到上游。',
    '    const override = traeModalityOverride(model);',
    '    if (override === "on") return ["text", "image"];',
    '    if (override === "off") return ["text"];',
  ].join('\n'),
  'trae modality override applied',
  'if (override === "on") return ["text", "image"];',
)

// 31. 2026-12-29：卡片上的逐模型视觉开关要能透到这里。
//
//     `inputModalitiesFor()` 是**宿主的附件准入闸门**：不声明 `image`，图片在
//     入库阶段就被拒，请求根本不会到上游。而这个判定住在 channel-pack 的 bundle
//     里，插件设置传不进来 —— 唯一的同进程通道是 `process.env`，插件侧写、这里
//     读，因此新增两个只有插件会写的变量：
//
//       DSH_XDPOOL_TRAE_VISION_ON   卡片上「手动开启」的模型
//       DSH_XDPOOL_TRAE_VISION_OFF  卡片上「手动关闭」的模型
//
//     五档优先级（与 `src/model-visibility.ts` 一字不差）：
//       运维环境变量（ON 后 OFF）> 卡片手动开启 > 卡片手动关闭 > 默认覆盖表 > 远端
//
//     刻意不复用 `DSH_TRAE_VISION_MODELS` / `DSH_TRAE_TEXT_ONLY`：那两个是给运维
//     留的手动开关，优先级必须高于卡片 —— 把 UI 的值写进去等于悄悄覆盖用户的设置。
replaceOnce(
  [
    'function traeModalityOverride(model) {',
    '  if (traeModelListed(model, traeEnvModelList("DSH_TRAE_VISION_MODELS"))) return "on";',
    '  const off = [...traeEnvModelList("DSH_TRAE_TEXT_ONLY"), ...TRAE_TEXT_ONLY_MODELS];',
    '  if (traeModelListed(model, off)) return "off";',
    '  return void 0;',
    '}',
  ].join('\n'),
  [
    'function traeModalityOverride(model) {',
    '  // [xdpool-local] 2026-12-29：五档优先级（运维 env > 卡片开启 > 卡片关闭 > 默认表 > 远端），',
    '  // 卡片的两个变量由 src/index.ts 的 syncTraeVisionEnv 写进同一个进程的环境。',
    '  // 1) 运维环境变量：显式 ON 压过显式 OFF（设了 ON 就是要开）。',
    '  if (traeModelListed(model, traeEnvModelList("DSH_TRAE_VISION_MODELS"))) return "on";',
    '  if (traeModelListed(model, traeEnvModelList("DSH_TRAE_TEXT_ONLY"))) return "off";',
    '  // 2) 卡片上的逐模型开关（插件写进同一个进程的环境变量，见 src/index.ts',
    '  //    syncTraeVisionEnv）。手动开启必须能压过下面的默认表，否则上游恢复视觉后',
    '  //    用户没有任何办法改回来。',
    '  if (traeModelListed(model, traeEnvModelList("DSH_XDPOOL_TRAE_VISION_ON"))) return "on";',
    '  if (traeModelListed(model, traeEnvModelList("DSH_XDPOOL_TRAE_VISION_OFF"))) return "off";',
    '  // 3) 默认覆盖表：远端 multimodal 不可信（见 TRAE_TEXT_ONLY_MODELS）。',
    '  if (traeModelListed(model, TRAE_TEXT_ONLY_MODELS)) return "off";',
    '  return void 0;',
    '}',
  ].join('\n'),
  'trae modality override reads the card',
  'DSH_XDPOOL_TRAE_VISION_ON',
)

if (!changed) {
  console.log('already patched — nothing to do')
  process.exit(0)
}
writeFileSync(PACK, text)
console.log('pack.js patched')
