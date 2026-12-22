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
 *   3. `TraeAdapter.stream()` 的 HTTP 穷尽分支：用 `/\b4011\b/.test(lastErrorText)`
 *      确认正文确实是上游业务码 4011（带词边界，`40110` / `14011` / 请求 id 内嵌
 *      的数字都不算），命中时统一映射为 QUOTA_EXCEEDED，并注明
 *      「上游 4011 限流/风控，非登录态失效」。旧映射按 HTTP 状态码走，401 会被
 *      报成 AUTH，误导用户重新登录。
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
  for (const [, replacement] of variants) {
    if (text.includes(replacement)) {
      console.log(`already applied ${label}`)
      return
    }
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

// 1. 池内 TRAE 账号全部限流时，在单凭据回退之前拦下。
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

// 2. fallback 通道表：剔除 solo_agent / builder_v3 并重排。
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

// 3. HTTP 穷尽分支把 4011 统一映射为 QUOTA_EXCEEDED。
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
    '    // 引导用户重新登录。这里用带词边界的正则确认正文确实是 4011（`40110`、`14011`',
    '    // 或请求 id 里内嵌的数字都不算），命中即统一映射为 QUOTA_EXCEEDED。',
    '    if (/\\b4011\\b/.test(lastErrorText)) {',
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
