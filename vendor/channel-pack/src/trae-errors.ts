/**
 * TRAE 上游错误分类与错误构造。
 *
 * 移植自 `trae2api/internal/upstream/client.go:19-92`（Go）的 `Classify()`
 * 与 `solosse.go:60-68` 的 `Kind()`，并收口本仓本地补丁（`#339` 严格 4011、
 * U002 `access_rejected` 分类与有限换号）及上游无冲突小项。
 *
 * ## 与 Go 版的差异：只移植分类，不移植自动冷却状态机
 *
 * 与 `lobsterai-errors.ts` 的 D2 设计哲学一致：只把 HTTP 状态码 + 响应体
 * 判定为有限几类，供上层决定「该换号还是该报错」。不在这里引入自动冷却
 * 或账号禁用——那属于 `AccountPool` 的 `modelRateLimits` + Channel Pack UI 的
 * 「重测/重置」按钮的职责范围。
 *
 * ## 限流标记的落点
 *
 * 换号循环中，调用方本模块外处理，在发现 `hard-plan` / `soft-rate` 时
 * 调用 `accountPool.updateModelRateLimit(...)` 写入限流标记。
 */

import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError } from '@deepseek-ai/dsh-llm'

/**
 * TRAE 上游错误类别。
 */
export type TraeErrorKind =
  /** 成功（HTTP < 400）。 */
  | 'none'
  /** Plan 权益不足（1005） → 长冷却（12h）。 */
  | 'hard-plan'
  /** 429 软限流或频率超限（4011） → 短冷却（60s）。 */
  | 'soft-rate'
  /** 会话终止：refresh_token / access_token 失效 → 需重新登录。 */
  | 'session-dead'
  /** 配额超限（4008：ide_credits 耗尽）→ 等每日重置或签到。 */
  | 'quota-exceeded'
  /** HTTP 403 `access_rejected`：账号侧或端点侧准入拒绝（不换号、不冷却、不刷新）。 */
  | 'access-rejected'
  /** 404 → 短冷却且不累计 errCount。 */
  | 'not-found'
  /** 5xx 上游故障。 */
  | 'server'
  /** 其他 4xx / 业务错误。 */
  | 'client'

/**
 * 会话死亡标记。
 *
 * 对齐 Go 端 `sessionDeadMarkers`（`client.go:61`）。
 */
export const SESSION_DEAD_MARKERS: readonly string[] = [
  'login', 'token 失效', 'token invalid', 'session', 'unauthorized', '401',
]

/**
 * Plan 权益不足标记。
 */
export const PLAN_LIMIT_MARKERS: readonly string[] = ['"code":1005', '1005']

/**
 * 配额超限标记（ide_credits 耗尽）。
 */
export const QUOTA_EXCEEDED_MARKERS: readonly string[] = ['4008', '"code":4008', 'quota', 'exceeded the quota']

/** 从错误体提取可读 detail 文本。 */
export function errorDetail(body: string): string {
  try {
    const data = JSON.parse(body) as Record<string, unknown> | null
    if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
      const parts = [
        typeof data.code === 'number' || typeof data.code === 'string' ? `code=${String(data.code)}` : undefined,
        typeof data.message === 'string' ? data.message : undefined,
        typeof data.msg === 'string' ? data.msg : undefined,
      ].filter((value): value is string => value !== undefined)
      if (parts.length > 0) return parts.join(' ')
    }
  } catch { /* 非 JSON 错误体 */ }
  return body
}

/** HTTP 状态码映射。 */
export function httpErrorCode(status: number): string {
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 400) return 'INVALID_REQUEST'
  if (status >= 500) return 'SERVER'
  return `HTTP_${status}`
}

// [xdpool-migrated: trae-4011-strict]
/**
 * 严格判定上游业务码 4011（`#339`）。
 *
 * - 非字符串或空白 → `false`；
 * - `JSON.parse` 成功：仅当顶层是对象（非数组、非 null）且 `code` 严格等于
 *   `4011` 或 `'4011'` 才为 `true`；**解析成功但业务码不符绝不回退正则**，
 *   也不认嵌套的 `error.code`；
 * - 只有非 JSON（`JSON.parse` 抛错）才用排除词字符与连字符的词边界兜底，
 *   不误伤 `40110` / `14011` / `req-4011-x`。
 */
export function isTrae4011(raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  const text = raw.trim()
  if (text.length === 0) return false
  try {
    const parsed: unknown = JSON.parse(text)
    return (
      typeof parsed === 'object'
      && parsed !== null
      && !Array.isArray(parsed)
      && ((parsed as { code?: unknown }).code === 4011 || (parsed as { code?: unknown }).code === '4011')
    )
  } catch {
    return /(?:^|[^\w-])4011(?:$|[^\w-])/.test(text)
  }
}

/**
 * HTTP 403 `access_rejected` 判定：状态码必须严格 403，正文必须是可解析 JSON
 * 对象且 `message` / `msg` / `error.message` 含 `access_rejected`。
 * 纯文本里偶然出现同名字符串不算，普通 429/4011 限流也不算。
 */
export function isTraeAccessRejected(status: unknown, body: unknown): boolean {
  if (Number(status) !== 403 || typeof body !== 'string' || body.trim().length === 0) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(body.trim())
  } catch {
    return false
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false
  const obj = parsed as { message?: unknown; msg?: unknown; error?: unknown }
  const errMsg = typeof obj.error === 'object' && obj.error !== null
    ? (obj.error as { message?: unknown }).message
    : undefined
  return [obj.message, obj.msg, errMsg].some(
    (value) => typeof value === 'string' && value.toLowerCase().includes('access_rejected'),
  )
}

/**
 * 只解析上游响应头里真实存在的 `Retry-After`（秒数或 HTTP-date），
 * 不把本地默认冷却时长伪装成上游给的值。
 */
export function traeRetryAfterMs(headers: { get(name: string): string | null } | undefined | null): number | undefined {
  if (headers === undefined || headers === null || typeof headers.get !== 'function') return undefined
  const raw = headers.get('retry-after')
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  if (text.length === 0) return undefined
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const ms = Math.round(Number(text) * 1000)
    return Number.isSafeInteger(ms) ? ms : undefined
  }
  const at = Date.parse(text)
  if (!Number.isFinite(at)) return undefined
  return Math.max(0, at - Date.now())
}

// ── 凭据脱敏（V3 失败摘要 / whyOf / 错误文案与 access_rejected 错误共用）──

// 键本身直接写进正则（而不是「先抓任意键再 test」）：那样外层 message 的整段引号值
// 会被吞掉，嵌在正文里的 accessToken=... 就再也扫不到了。
const SCRUB_SECRET_PAIR = /(["']?(?:authorization|proxy-authorization|access[-_]?token|refresh[-_]?token|id[-_]?token|session[-_]?token|api[-_]?key|client[-_]?secret|secret|password|passwd|cookie|x-request-pin|pin|token|signature|credential)["']?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^,;}\]\s]+)/gi

/**
 * 抹掉凭据字段（camelCase / snake_case / kebab-case 大小写不敏感）、Authorization
 * 值与裸 JWT。`traeAgentV3BodySummary` / `traeAgentV3WhyOf` / `traeAgentV3Error` 共用。
 */
export function scrubTraeSecrets(value: unknown): string {
  let text = typeof value === 'string' ? value : ''
  if (text.length === 0) return ''
  text = text.replace(/\b(Bearer|Basic|Digest)\s+[A-Za-z0-9\-._~+/=]{8,}/gi, '$1 <redacted>')
  text = text.replace(/\beyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}/g, '<redacted>')
  return text.replace(SCRUB_SECRET_PAIR, '$1"<redacted>"')
}

/** 错误正文摘要（先折叠空白，脱敏后截断到 300 字）。 */
export function traeErrorBodySummary(body: unknown): string {
  const raw = typeof body === 'string' ? body.replace(/\s+/g, ' ').trim() : ''
  if (raw.length === 0) return ''
  return scrubTraeSecrets(raw).slice(0, 300)
}

// [xdpool-migrated: trae-u002-access-rejected]
/**
 * 上游链路对账头白名单（clean-room 行为吸收自 `hub@56e0aa7` / `hub@7247cf7` / `hub@96bd497`）。
 *
 * 阿里云 CDN 与火山链路出现的头不一定相同（阿里链路可能没有 `x-dsa-*`），
 * 因此按白名单逐项读取、只拼接真实存在的项；**不收 `x-tt-trace-host`**，
 * 一个都没有时整段省略（绝不出现 `key=undefined` 或空标题）。
 */
export const TRAE_TRACE_HEADER_KEYS: readonly string[] = [
  'x-tt-logid',
  'x-tt-trace-id',
  'x-dsa-trace-id',
  'x-dsa-origin-status',
  'x-alicdn-da-ups-status',
  'server-timing',
  'server',
]

export function traeTraceHeadersSummary(headers: { get(name: string): string | null } | undefined | null): string {
  if (headers === undefined || headers === null || typeof headers.get !== 'function') return ''
  const pairs: string[] = []
  for (const key of TRAE_TRACE_HEADER_KEYS) {
    const value = headers.get(key)
    if (typeof value === 'string' && value.trim().length > 0) pairs.push(`${key}: ${value.trim()}`)
  }
  return pairs.length > 0 ? `上游对账头：${pairs.join('；')}` : ''
}

export interface TraeAccessRejectedError extends LlmError {
  retryAfterMs?: number
  traeAccessRejected: boolean
}

/**
 * 构造 `403 access_rejected` 对应的 `INVALID_REQUEST`（HTTP 422）错误。
 *
 * 保留本仓实测结论（`llm_utils_chat` 端点、账号侧与端点侧在响应上无法区分、
 * 允许上层最多换号一次），不覆盖为其他上游分支的端点归因。
 * 文案同时吸收 `hub@96bd497` / `hub@7247cf7` 的无冲突部分：不断言工具数 /
 * schema 形状 / IDE 版本号是单一成因，不引导盲目升级重登或换出口 IP，并附
 * 对账头白名单（缺失项不出现）。
 */
export function traeAccessRejectedError(
  model: string,
  body: string,
  headers?: { get(name: string): string | null },
  note = '',
): TraeAccessRejectedError {
  const retryAfterMs = traeRetryAfterMs(headers)
  const traceSummary = traeTraceHeadersSummary(headers)
  const parts = [
    `trae: 上游 403 access_rejected（模型 ${model}）${note.length > 0 ? ` ${note}` : ''} —— `
    + '这既不是额度耗尽，也不是 token 过期：它可能是账号侧被上游单独限制，也可能是端点侧拒绝，两者在响应上无法区分。',
    '插件不会因此刷新 token，也不会给账号写入限流冷却。实测中工具数、工具 schema 形状、IDE 版本号均未被证实为该错误的单一成因；'
    + '同账号反复重登、反复升级或盲目更换出口 IP 通常无帮助（同账号换出口结果一致）。',
  ]
  if (retryAfterMs !== undefined) {
    parts.push(`上游 Retry-After 提示可等待 ${retryAfterMs % 1000 === 0 ? `${retryAfterMs / 1000}` : (retryAfterMs / 1000).toFixed(1)} 秒后再试。`)
  }
  if (traceSummary.length > 0) parts.push(`${traceSummary}。`)
  parts.push(`上游原文摘要：${traeErrorBodySummary(body)}`)
  const error = new LlmError(parts.join('\n'), 'INVALID_REQUEST', { status: 422 }) as TraeAccessRejectedError
  if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs
  error.traeAccessRejected = true
  return error
}

// [xdpool-migrated: trae-u001-context-limit]
/**
 * 实测（`hub@5e5a594` / `bea18be` / `ec8b10f` 提交说明中的对照实验）：
 * `messages` 文本约 480KB（≈122.9k token）返回 200，512KB（≈128k token）被
 * 403 `[U001]` 拒绝。闸门取保守阈值 110k token，且**只看 `messages` 文本**，
 * 不看 tools（实测 tools 到 1MB 而 messages 为 `hi` 仍 200）。
 */
export const TRAE_LIKELY_CONTEXT_LIMIT_TOKENS = 110_000

/**
 * 宽字符判定（码点级，含 CJK 标点、全角符号、谚文、扩展 A/B、Emoji 等）。
 * clean-room 吸收自 `hub@ec8b10f` 并按 `hub@737651a` 修正码点范围：
 * 纯 `chars / 4` 会把中文低估 2–4 倍，导致 12 万汉字估成 3 万 token 而漏判超窗。
 */
const TRAE_WIDE_CJK_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/u
const TRAE_WIDE_ASTRAL_RE = /[\u{1f000}-\u{1faff}\u{20000}-\u{3ffff}]/u

/** 按码点加权估算 token：CJK/宽字符约 1 token/字，其余约 4 字符/token。 */
export function tokensOfText(text: string): number {
  if (text.length === 0) return 0
  let wide = 0
  let narrow = 0
  for (const ch of text) {
    if (TRAE_WIDE_CJK_RE.test(ch) || TRAE_WIDE_ASTRAL_RE.test(ch)) wide += 1
    else narrow += 1
  }
  return Math.ceil(wide + narrow / 4)
}

/** 估算 `messages` 文本 token（递归遍历消息字段，跳过图片/base64 URL 字段）。 */
export function estimateTraeMessageTokens(messages: unknown): number {
  let total = 0
  const walk = (node: unknown, key?: string): void => {
    if (typeof node === 'string') {
      if (key === 'url' || key === 'image_url' || key === 'data' || key === 'base64') return
      total += tokensOfText(node)
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    if (typeof node === 'object' && node !== null) {
      for (const [childKey, childValue] of Object.entries(node)) walk(childValue, childKey)
    }
  }
  walk(messages)
  return total
}

/**
 * `[U001]` 上下文尺寸拒绝判据（clean-room 吸收自 `hub@5e5a594`，并含 `hub@737651a`
 * 的 R2 回归修复）：只认 `[u001]`，明确排除 `[u002]` —— 长中文会话若回的是
 * `[U002]` 端点/账号准入拒绝，绝不能因文本超长被误升级为 `CONTEXT_WINDOW_EXCEEDED`。
 */
export function isTraeContextSizeRejection(body: unknown): boolean {
  if (typeof body !== 'string') return false
  const lower = body.toLowerCase()
  return lower.includes('access_rejected') && !lower.includes('[u002]') && lower.includes('[u001]')
}

/** 构造 `[U001]` 超长上下文拒绝错误（`CONTEXT_WINDOW_EXCEEDED`，HTTP 413）。 */
export function traeContextOverflowError(
  model: string,
  body: string,
  estimatedTokens: number,
): LlmError {
  return new LlmError(
    `trae: 模型 ${model} 请求文本超出上游上下文窗口（messages 估算约 ${estimatedTokens} tokens，`
    + `上游实测约 480KB（~12.3 万 ASCII token）通过、512KB（~12.8 万 token）返回 [U001] access_rejected，`
    + `本仓阈值 ${TRAE_LIKELY_CONTEXT_LIMIT_TOKENS}）。请精简历史或压缩上下文后重试；`
    + `这不是账号限流，不会刷新 token，也不会写入限流冷却。上游原文摘要：${traeErrorBodySummary(body)}`,
    CONTEXT_WINDOW_EXCEEDED_CODE,
    { status: 413 },
  )
}

/**
 * 按 HTTP 状态码 + 响应体判定错误类别。
 *
 * 判定顺序：
 *
 * 1. HTTP 403 + `access_rejected` JSON → `access-rejected`（最高优先，端点/账号准入拒绝）
 * 2. body 含 1005 + plan → `hard-plan`
 * 3. body 含 4008 / quota → `quota-exceeded`（先于 4011，避免额度耗尽被当成短时限流）
 * 4. `isTrae4011(body)` → `soft-rate`（严格业务码 / 非 JSON 词边界，不误伤 `40110`）
 * 5. HTTP 401 → `session-dead`
 * 6. HTTP 429 → `soft-rate`
 * 7. HTTP 404 → `not-found`
 * 8. >= 500 → `server`
 * 9. >= 400 → `client`
 * 10. 否则 `none`
 */
export function classifyTraeError(status: number, body: string): TraeErrorKind {
  if (isTraeAccessRejected(status, body)) return 'access-rejected'
  const lower = body.toLowerCase()

  // 1. Plan 权益不足
  for (const marker of PLAN_LIMIT_MARKERS) {
    if (body.includes(marker) && lower.includes('plan')) {
      return 'hard-plan'
    }
  }

  // 2. 配额超限（4008，ide_credits 耗尽）—— 必须排在 4011 之前
  for (const marker of QUOTA_EXCEEDED_MARKERS) {
    if (body.includes(marker)) return 'quota-exceeded'
  }

  // 3. 频率超限（4011，严格判定）
  // [xdpool-migrated: trae-4011-strict]
  if (isTrae4011(body)) {
    return 'soft-rate'
  }

  // 4. Session 失效
  if (status === 401) {
    return 'session-dead'
  }

  // 5. 429 软限流
  if (status === 429) return 'soft-rate'

  // 6. 404
  if (status === 404) return 'not-found'

  // 7. 5xx 上游故障
  if (status >= 500) return 'server'

  // 8. 其他 4xx
  if (status >= 400) return 'client'

  return 'none'
}

/**
 * 该类别是否应当触发「换下一个账号」。
 *
 * `access-rejected` 不走普通轮换（由 `stream` 内独立的单次换号标志控制，
 * 整个请求最多换一次、不写冷却、不刷 token）；`none` 也不换号。
 */
export function shouldRotateTraeAccount(kind: TraeErrorKind): boolean {
  return kind !== 'none' && kind !== 'access-rejected'
}

/**
 * 该类别的失败是否应记为该模型的限流标记。
 *
 * 只包含真正需要冷却的类别：
 * - `hard-plan`：权益不足（可视为限流）
 * - `soft-rate`：短冷却
 * - `not-found`：短冷却
 * - `quota-exceeded`：配额超限（长冷却）
 *
 * `session-dead`、`access-rejected`、`server` / `client` 不记限流标记。
 */
export function recordsTraeRateLimit(kind: TraeErrorKind): boolean {
  return kind === 'hard-plan' || kind === 'soft-rate' || kind === 'not-found' || kind === 'quota-exceeded'
}

/**
 * 该类别是否属于终态（重试无意义，只能重新登录）。
 */
export function isTraeTerminalError(kind: TraeErrorKind): boolean {
  return kind === 'session-dead'
}
