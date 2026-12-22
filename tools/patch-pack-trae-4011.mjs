/**
 * TRAE issue #339 的三处本地补丁：
 *
 *   1. `registerTraeLlm` 的 `resolveCredential` 在回退读取单凭据
 *      `TRAE_ACCESS_TOKEN`（`TRAE.defaultCredentialRef`）之前，先调用
 *      `throwIfAllAccountsRateLimited(TRAE, modelId)`。账号池里的 TRAE 号全部
 *      限流时直接报 QUOTA_EXCEEDED，不再把「池内全限流」拖到单凭据路径上，
 *      误报成「未配置凭据 / 登录失效」。池为空（只用单凭据）时该检查不抛错。
 *   2. `resolveChannelList()` 的 fallback 通道表：剔除已不可用的 `solo_agent`
 *      与 `builder_v3`，并按上游实测的优先级重排；`DSH_TRAE_CHANNELS` 覆盖
 *      的逻辑保持原样。
 *   3. `classifyTraeError()` 与 `TraeAdapter.stream()` 的 HTTP 穷尽分支共用
 *      `isTrae4011(raw)`：正文是合法 JSON 时只认业务码字段（`code === 4011`
 *      或 `"4011"`），JSON 解析成功但不是 4011 时绝不回退正则；只有非 JSON
 *      正文才用词边界兜底（`req-4011-x` 这类带连字符的普通 ID 不算）。命中时
 *      统一映射为 QUOTA_EXCEEDED，并注明「上游 4011 限流/风控，非登录态失效」。
 *      旧映射按 HTTP 状态码走，401 会被报成 AUTH，误导用户重新登录。
 *
 * Idempotent: 每处替换先看目标文本是否已存在；全部已应用时不改文件。
 *
 * 换行：`pack.js` 同时含 CRLF（多数行）与 LF（旧补丁脚本写入的区域），本脚本
 * 只替换命中的锚点区域并保留该区域原有换行，不把整个文件统一成一种风格。
 *
 * 维护：升级 `channel-pack` 后重跑本脚本；锚点失效会直接报错，不会静默跳过。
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

// 1. 共用 isTrae4011：JSON 只认业务码字段，非 JSON 才回退词边界正则。
replaceOnce(
  [
    'var QUOTA_EXCEEDED_MARKERS = ["4008", \'"code":4008\', "quota", "exceeded the quota"];',
    'function classifyTraeError(status, body) {',
  ].join('\n'),
  [
    'var QUOTA_EXCEEDED_MARKERS = ["4008", \'"code":4008\', "quota", "exceeded the quota"];',
    '// [xdpool-local] issue #339: HTTP 正文里的 4011 是业务码，不是普通数字。',
    '// classifyTraeError 与 TraeAdapter.stream 的穷尽分支共用这一个判定：',
    '// 正文是合法 JSON 时只看业务码字段（code === 4011 或 "4011"），JSON 一旦',
    '// 解析成功就不再回退正则，避免 request_id 等字段里的数字撞词；只有非 JSON',
    '// 正文才用词边界兜底。现有调用点传入的都是 response.text() 原文，没有',
    '// HTTP/SSE 前缀；上游 4011 的正文也是顶层 code 字段，未见 error.code。',
    'function isTrae4011(raw) {',
    '  if (typeof raw !== "string") return false;',
    '  const text = raw.trim();',
    '  if (text.length === 0) return false;',
    '  try {',
    '    const parsed = JSON.parse(text);',
    '    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;',
    '    return parsed.code === 4011 || parsed.code === "4011";',
    '  } catch {',
    '    // 非 JSON 才回退。前后不能是标识符字符或连字符：`40110`、`14011`、',
    '    // `req-4011-x` 不算，`error 4011` / `code:4011` 仍算。',
    '    return /(?:^|[^\\w-])4011(?:$|[^\\w-])/.test(text);',
    '  }',
    '}',
    'function classifyTraeError(status, body) {',
  ].join('\n'),
  'shared isTrae4011 helper',
)

// 2. classifyTraeError 用共用判定替换宽松的 includes。
replaceOnce(
  [
    '  if (body.includes("4011") || body.includes(\'"code":4011\')) {',
    '    return "soft-rate";',
    '  }',
  ].join('\n'),
  [
    '  if (isTrae4011(body)) {',
    '    return "soft-rate";',
    '  }',
  ].join('\n'),
  'classifyTraeError uses isTrae4011',
)

// 3. 池内 TRAE 账号全部限流时，在单凭据回退之前拦下。
replaceOnce(
  [
    '      const available2 = await pool.getAvailableAccount(TRAE.id, modelId ?? "");',
    '      if (available2) {',
    '        reportLedgerAccount(TRAE.id, available2.entry.id);',
    '        return available2.credential;',
    '      }',
    '      const resolved = await ctx.credentials.resolve(credentialRef16(TRAE.defaultCredentialRef));',
  ].join('\n'),
  [
    '      const available2 = await pool.getAvailableAccount(TRAE.id, modelId ?? "");',
    '      if (available2) {',
    '        reportLedgerAccount(TRAE.id, available2.entry.id);',
    '        return available2.credential;',
    '      }',
    '      // [xdpool-local] issue #339: 池内 TRAE 账号全部限流时，必须在回退到',
    '      // `TRAE_ACCESS_TOKEN` 单凭据之前拦下；否则池内全限流会被拖到单凭据路径上，',
    '      // 误报成「未配置凭据 / 登录失效」。池为空（只用单凭据）时该检查不抛错。',
    '      throwIfAllAccountsRateLimited(TRAE, modelId);',
    '      const resolved = await ctx.credentials.resolve(credentialRef16(TRAE.defaultCredentialRef));',
  ].join('\n'),
  'pool exhaustion before the TRAE single-credential fallback',
)

// 4. fallback 通道表：剔除 solo_agent / builder_v3 并重排。
replaceOnce(
  [
    '  const fallback = [',
    '    // ── 通用通道（顺序即优先级）──',
    '    "solo_agent",',
    '    "solo_work_lite",',
    '    "solo_agent_remote",',
    '    "solo_work_remote",',
    '    "solo_agent_lite",',
    '    // ── 专用通道（只有通用通道都不含某模型时才会命中）──',
    '    "chat_v3",',
    '    "builder_v3",',
    '    "solo_coder",',
    '    "solo_design_lite",',
    '    "solo_design_remote",',
    '    "git_ai",',
    '    "code_reviewer",',
    '    "code_review_summary",',
    '    "multimodal",',
    '    "system_diagnosis"',
    '  ];',
  ].join('\n'),
  [
    '  // [xdpool-local] issue #339: 上游可用通道已变化：剔除 `solo_agent` / `builder_v3`，',
    '  // 并按以下优先级排序。`DSH_TRAE_CHANNELS` 显式覆盖的逻辑保持原样。',
    '  const fallback = [',
    '    // ── 通用 / Work 通道（顺序即优先级）──',
    '    "solo_work_remote",',
    '    "solo_work_lite",',
    '    "solo_agent_remote",',
    '    // ── 专用通道（只有通用通道都不含某模型时才会命中）──',
    '    "chat_v3",',
    '    "solo_coder",',
    '    "solo_agent_lite",',
    '    "solo_design_lite",',
    '    "solo_design_remote",',
    '    "git_ai",',
    '    "code_reviewer",',
    '    "code_review_summary",',
    '    "multimodal",',
    '    "system_diagnosis"',
    '  ];',
  ].join('\n'),
  'TRAE fallback channel list',
)

// 5. HTTP 穷尽分支把 4011 统一映射为 QUOTA_EXCEEDED。
replaceOnce(
  [
    '      }',
    '    }',
    '    if (this.options.accountPool !== void 0 && shouldRotateTraeAccount(lastKind)) {',
  ].join('\n'),
  [
    '      }',
    '    }',
    '    // [xdpool-local] issue #339: 上游以业务码 4011 表示限流/风控。HTTP 层穷尽换号后',
    '    // 原先按 HTTP 状态码映射（401 会变成 AUTH），把「限流」误报成「登录态失效」，',
    '    // 引导用户重新登录。共用 isTrae4011：JSON 正文只认业务码字段，非 JSON 才用',
    '    // 词边界兜底（`40110`、`14011`、`req-4011-x` 都不算），命中即统一映射为',
    '    // QUOTA_EXCEEDED。',
    '    if (isTrae4011(lastErrorText)) {',
    '      throw new LlmError8(',
    '        `trae: 上游 4011 限流/风控，非登录态失效（模型 ${options.model}）：${errorDetail5(lastErrorText)}${traeRotateFailureSuffix(failures)}`,',
    '        "QUOTA_EXCEEDED",',
    '        { status: lastStatus }',
    '      );',
    '    }',
    '    if (this.options.accountPool !== void 0 && shouldRotateTraeAccount(lastKind)) {',
  ].join('\n'),
  'HTTP exhaustion maps upstream 4011 to QUOTA_EXCEEDED',
)

if (!changed) {
  console.log('already patched — nothing to do')
  process.exit(0)
}
writeFileSync(PACK, text)
console.log('pack.js patched')
