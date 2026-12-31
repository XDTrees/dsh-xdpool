/**
 * WorkBuddy 鉴权 / 刷新 / 判死的纯策略函数。
 *
 * 本文件不 import `accounts.ts` 或 `upstream.ts`，也不做任何文件/网络 I/O，
 * 供上游客户端、账号池与 shim 共同复用（避免循环依赖）。
 */

/** 主动续期最大提前量：5 天（不采用 Magpie 的 24h AGED_MS）。 */
export const PROACTIVE_REFRESH_MARGIN_CAP_MS = 5 * 86_400_000
/** 退避阶梯：1 / 2 / 4 / 8 / 16 分钟。 */
export const REFRESH_BACKOFF_STEPS_MS = [60_000, 120_000, 240_000, 480_000, 960_000] as const
/** 同一措辞连续失败上限（达到即暂停自动续刷，保留 RT，直到重登/重启）。 */
export const REFRESH_BACKOFF_SAME_LIMIT = 6
/** 累计临时失败上限（达到即暂停自动续刷，保留 RT，直到重登/重启）。 */
export const REFRESH_BACKOFF_TOTAL_LIMIT = 12
/** 发送前失败（RefreshNotSent）的重试间隔：最多重试 3 次。 */
export const REFRESH_NOT_SENT_RETRY_DELAYS_MS = [1_000, 2_000, 2_000] as const
/** 403/11140 风控隔离默认 12 小时。 */
export const WORKBUDDY_RISK_BLOCK_COOLDOWN_MS = 12 * 3_600_000
/** 重登频率风控提醒窗口与阈值：30 分钟内第 4 次重登触发告警。 */
export const RELOGIN_RISK_WINDOW_MS = 30 * 60_000
export const RELOGIN_RISK_THRESHOLD = 4
/** AT 寿命反演兜底（仅当既没有 lastRefreshAtMs、JWT iat，也没有 expiresInSec 时使用）。 */
export const DEFAULT_AT_LIFE_MS = 28 * 86_400_000

/** 后台主动续期错峰间隔：3–5 分钟随机化（防固定整点扎堆）。 */
export const PROACTIVE_SPACING_MIN_MS = 3 * 60_000
export const PROACTIVE_SPACING_MAX_MS = 5 * 60_000

export type CredentialOwnerKind = 'plugin' | 'channel-pack' | 'desktop' | 'import'

export interface CredentialOwnerInput {
  owner?: string | undefined
  sourcePath: string
}

/** 解析凭据所有者：显式 owner 优先；否则按来源路径分类。 */
export function credentialOwnerOf(credential: CredentialOwnerInput): CredentialOwnerKind {
  if (credential.owner === 'plugin') return 'plugin'
  if (credential.owner === 'desktop') return 'desktop'
  if (credential.owner === 'import') return 'import'
  if (credential.sourcePath.startsWith('channel-pack:')) return 'channel-pack'
  const normalized = credential.sourcePath.replace(/\\/g, '/')
  const name = normalized.split('/').pop() ?? ''
  if (name.startsWith('workbuddy-desktop') && name.endsWith('.info')) return 'desktop'
  if (normalized.includes('/.workbuddy/auth/')) return 'desktop'
  return 'import'
}

/** 桌面端与来源不可信导入 JSON 的自动路径只读（不主动花 RT）。 */
export function isReadOnlyCredentialOwner(credential: CredentialOwnerInput): boolean {
  const kind = credentialOwnerOf(credential)
  return kind === 'desktop' || kind === 'import'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** 从 JSON 字符串里提取业务 code（若存在数字或字符串数字）。 */
export function extractBusinessCodeFromText(text: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (isRecord(parsed)) {
      const raw = parsed['code'] ?? parsed['businessCode']
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw
      if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) return Number(raw.trim())
      const err = parsed['error']
      if (isRecord(err) && typeof err['code'] === 'number') return err['code']
    }
  } catch {
    // 非 JSON（如 HTML / 纯文本）：走下面的宽松提取，但必须排除 HTML 标签号。
  }
  return undefined
}

function errorRecord(error: unknown): { record?: Record<string, unknown> | undefined; message: string; causeMessage?: string | undefined } {
  const record = isRecord(error) ? error : undefined
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : String(error ?? '')
  const cause = record?.['cause']
  const causeMessage = cause instanceof Error ? cause.message : undefined
  return { record, message, causeMessage }
}

/**
 * 判断是否为「肯定式吊销 / 确定会话失效」措辞。
 *
 * 规格：
 * - `refresh token revoked` / `Session has been revoked`：直接算肯定式吊销；
 * - 单词 `revoked` 只有伴随 `12153` 或 `401`（业务码 / HTTP 状态 / 上下文）才算；
 * - 真实上游会话失效报文 `Offline user session not found` 在 12153 / 401 / invalid_grant 语境下属于确定失效；
 * - 裸 `invalid_grant`、无吊销措辞的裸 `12153`、裸 401、negative 表述（`not revoked` 等）一律不算。
 */
export function hasPositiveRevocationWording(
  text: string,
  context?: { businessCode?: number | undefined; httpStatus?: number | undefined },
): boolean {
  if (typeof text !== 'string' || text.trim() === '') return false
  const lower = text.toLowerCase()
  // 排除明确的否定式表述与布尔假标记（防 JSON 字段名误判）。
  if (/\bnot\s+revoked\b|\bnever\s+revoked\b|\bunrevoked\b|"revoked"\s*:\s*false|\brevoked\s*[:=]\s*false\b/.test(lower)) {
    return false
  }
  if (/refresh\s+token\s+revoked/.test(lower)) return true
  if (/session\s+has\s+been\s+revoked/.test(lower)) return true

  const businessCode = context?.businessCode ?? extractBusinessCodeFromText(text)
  const has12153 = businessCode === 12153 || /(?:^|\D)12153(?!\d)/.test(text)
  const has401 = context?.httpStatus === 401 || /\b(?:http\s*)?401\b/i.test(text)
  if (has12153 || has401) {
    if (/\brevoked\b|\brevocation\b/.test(lower)) return true
    if (lower.includes('offline user session not found')) return true
  }
  return false
}

export function isPositiveRevocationError(error: unknown): boolean {
  if (!isRecord(error) && !(error instanceof Error)) return false
  const { record, message, causeMessage } = errorRecord(error)
  const businessCode = typeof record?.['businessCode'] === 'number' ? record['businessCode'] as number : undefined
  const httpStatus = typeof record?.['httpStatus'] === 'number'
    ? record['httpStatus'] as number
    : typeof record?.['status'] === 'number' ? record['status'] as number : undefined
  return hasPositiveRevocationWording(`${message}\n${causeMessage ?? ''}`, { businessCode, httpStatus })
}

/** 确定性 12153 会话拒绝（聊天响应 / 错误）：业务码 12153 或文本携带 12153。 */
export function isDeterministic12153(input: {
  businessCode?: number | undefined
  status?: number | undefined
  message?: string | undefined
  body?: string | undefined
}): boolean {
  if (input.businessCode === 12153) return true
  const text = input.body ?? input.message ?? ''
  if (text.trim() === '') return false
  return extractBusinessCodeFromText(text) === 12153 || /(?:^|\D)12153(?!\d)/.test(text)
}

/**
 * bare 401：HTTP 401 且没有明确 `invalid_token`（WWW-Authenticate 或错误体），
 * 同时没有明确 AT 失效语义（`token expired` / `access token expired` / 12153）。
 * HTML 网关 401（APISIX / OpenResty）在无 `invalid_token` 时属于 bare 401。
 */
export function isBareWorkBuddy401(input: {
  status: number
  body?: string | undefined
  contentType?: string | undefined
  wwwAuthenticate?: string | null | undefined
}): boolean {
  if (input.status !== 401) return false
  const challenge = input.wwwAuthenticate ?? ''
  const body = input.body ?? ''
  if (/invalid_token/i.test(challenge)) return false
  const contentType = (input.contentType ?? '').toLowerCase()
  const looksHtml = contentType.includes('html') || /<\s*html\b|<head>\s*<title>\s*401\b|openresty|apisix/i.test(body)
  if (!looksHtml && /\binvalid_token\b/i.test(body)) return false
  if (isDeterministic12153({ body })) return false
  if (!looksHtml && /offline user session not found/i.test(body)) return false
  if (!looksHtml && /(?:access\s+token|token|jwt)\s+(?:is\s+)?expired|token_expired/i.test(body)) return false
  return true
}

/** 从 JWT access token 解出签发时间（iat，统一成 ms）；非 JWT 或缺 iat 返回 undefined。 */
export function jwtIssuedAtMs(accessToken: string): number | undefined {
  const parts = accessToken.split('.')
  if (parts.length < 2 || !parts[1]) return undefined
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as unknown
    if (!isRecord(payload)) return undefined
    const iat = payload['iat']
    if (typeof iat !== 'number' || !Number.isFinite(iat) || iat <= 0) return undefined
    return iat < 1e11 ? iat * 1_000 : iat
  } catch {
    return undefined
  }
}

export interface RefreshClockCredential {
  accessToken: string
  expiresAtMs: number
  lastRefreshAtMs?: number | undefined
  expiresInSec?: number | undefined
}

/**
 * 凭据签发时间基准：lastRefreshAtMs → JWT iat → (exp - expiresInSec)。
 * 严禁使用文件 mtime 或 createdAt。
 */
export function credentialIssuedAtMs(credential: RefreshClockCredential): number | undefined {
  if (typeof credential.lastRefreshAtMs === 'number' && Number.isFinite(credential.lastRefreshAtMs) && credential.lastRefreshAtMs > 0) {
    return credential.lastRefreshAtMs
  }
  const jwtIat = jwtIssuedAtMs(credential.accessToken)
  if (jwtIat !== undefined) return jwtIat
  if (typeof credential.expiresInSec === 'number' && Number.isFinite(credential.expiresInSec) && credential.expiresInSec > 0
    && credential.expiresAtMs > 0) {
    return credential.expiresAtMs - credential.expiresInSec * 1_000
  }
  return undefined
}

/**
 * 5 天余量阈值：`max(2 * refreshLead, min(5 天, life * 25%))`，并以 `life * 50%` 封顶。
 * 对 50% 寿命封顶保证短 token 永不退化（不会刚刷完又立刻满足刷新条件）。
 */
export function proactiveRefreshMarginMs(credential: RefreshClockCredential, refreshLeadMs: number): number {
  const issuedAt = credentialIssuedAtMs(credential)
  const lifeMs = issuedAt !== undefined && credential.expiresAtMs > issuedAt
    ? credential.expiresAtMs - issuedAt
    : DEFAULT_AT_LIFE_MS
  const cap = Math.min(PROACTIVE_REFRESH_MARGIN_CAP_MS, lifeMs * 0.25)
  const floor = Math.max(2 * Math.max(0, refreshLeadMs), cap)
  return Math.max(1_000, Math.min(floor, lifeMs * 0.5))
}

/** 主动续期判定（不含 owner 检查）：`expiresAtMs` 未知/已过期，或剩余寿命 <= margin。 */
export function needsProactiveRefresh(credential: RefreshClockCredential, refreshLeadMs: number, nowMs: number): boolean {
  if (!Number.isFinite(credential.expiresAtMs) || credential.expiresAtMs <= 0) return true
  return credential.expiresAtMs - nowMs <= proactiveRefreshMarginMs(credential, refreshLeadMs)
}

// ---------------------------------------------------------------------------
// 刷新传输/结果分类
// ---------------------------------------------------------------------------

export type RefreshFailureClass = 'not-sent' | 'uncertain' | 'business'

/** 发送前失败：可安全重试（DNS/TLS/连接被拒，请求未发出）。 */
export class RefreshNotSentError extends Error {
  readonly refreshFailureClass = 'not-sent' as const
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'RefreshNotSentError'
  }
}

/** 发送后结果未知：严禁自动重放同一枚旧 RT。 */
export class RefreshUncertainError extends Error {
  readonly refreshFailureClass = 'uncertain' as const
  httpStatus?: number
  businessCode?: number
  constructor(message: string, options?: { cause?: unknown; httpStatus?: number; businessCode?: number }) {
    super(message, options)
    this.name = 'RefreshUncertainError'
    if (options?.httpStatus !== undefined) this.httpStatus = options.httpStatus
    if (options?.businessCode !== undefined) this.businessCode = options.businessCode
  }
}

function causeCodes(error: unknown): string[] {
  const codes: string[] = []
  let cursor: unknown = error
  for (let depth = 0; depth < 4 && isRecord(cursor); depth += 1) {
    if (typeof cursor['code'] === 'string') codes.push(cursor['code'])
    cursor = cursor['cause']
  }
  return codes
}

/** 将真实 fetch 抛出的异常分类为 not-sent（发送前）或 uncertain（发送后/超时/结果未知）。 */
export function classifyRefreshFetchThrow(error: unknown): 'not-sent' | 'uncertain' {
  const names: string[] = []
  let cursor: unknown = error
  for (let depth = 0; depth < 4 && (cursor instanceof Error || isRecord(cursor)); depth += 1) {
    const record = cursor as Record<string, unknown>
    if (typeof record['name'] === 'string') names.push(record['name'])
    cursor = record['cause']
  }
  if (names.some(name => name === 'TimeoutError' || name === 'AbortError')) return 'uncertain'
  const codes = causeCodes(error)
  const preSendCodes = new Set([
    'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT',
    'ERR_TLS_CERT_ALTNAME_INVALID', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_HAS_EXPIRED', 'ERR_SSL_WRONG_VERSION_NUMBER',
  ])
  if (codes.some(code => preSendCodes.has(code))) return 'not-sent'
  const { message, causeMessage } = errorRecord(error)
  const combined = `${message} ${causeMessage ?? ''}`
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|getaddrinfo|self[- ]signed|certificate|TLS handshake/i.test(combined)) {
    return 'not-sent'
  }
  // 其余 fetch 抛错（ECONNRESET、EPIPE、UND_ERR_SOCKET、连接中断等）一律按发送后结果未知处理。
  return 'uncertain'
}

export function refreshFailureClassOf(error: unknown): RefreshFailureClass | undefined {
  if (!isRecord(error)) return undefined
  const raw = error['refreshFailureClass']
  return raw === 'not-sent' || raw === 'uncertain' || raw === 'business' ? raw : undefined
}

export function isRefreshUncertainError(error: unknown): boolean {
  if (error instanceof RefreshUncertainError) return true
  return refreshFailureClassOf(error) === 'uncertain'
}

export function isRefreshNotSentError(error: unknown): boolean {
  if (error instanceof RefreshNotSentError) return true
  return refreshFailureClassOf(error) === 'not-sent'
}

/** 给错误对象挂上稳定的分类标记（保留原始 message/httpStatus/businessCode）。 */
export function tagRefreshBusinessError(error: unknown, httpStatus: number, businessCode?: number): Error {
  const base = error instanceof Error ? error : new Error(String(error))
  Object.assign(base, {
    refreshFailureClass: 'business' as RefreshFailureClass,
    httpStatus,
    ...(businessCode !== undefined ? { businessCode } : {}),
  })
  return base
}

/**
 * 退避原因归一化键（不携带 token / 原始报文，只区分错误种类用于“同措辞连败”计数）。
 */
export function refreshFailureReasonKey(error: unknown): string {
  const { record, message } = errorRecord(error)
  const httpStatus = typeof record?.['httpStatus'] === 'number'
    ? record['httpStatus'] as number
    : typeof record?.['status'] === 'number' ? record['status'] as number : 0
  const businessCode = typeof record?.['businessCode'] === 'number' ? record['businessCode'] as number : undefined
  const lower = message.toLowerCase()
  if (lower.includes('invalid_grant')) return `invalid_grant:${httpStatus}:${businessCode ?? ''}`
  if (/(?:^|\D)12153(?!\d)/.test(message) || businessCode === 12153) return `code_12153:${httpStatus}`
  if (record?.['failureKind'] === 'gateway_401_html' || (httpStatus === 401 && lower.includes('gateway rejected'))) {
    return `gateway_html_401`
  }
  if (httpStatus > 0 || businessCode !== undefined) return `http_${httpStatus}:code_${businessCode ?? ''}`
  if (isRefreshNotSentError(error)) return `not_sent:${causeCodes(error)[0] ?? 'connect'}`
  return `transient:${lower.slice(0, 48)}`
}

export interface RefreshBackoffState {
  reasonKey: string
  sameCount: number
  totalCount: number
  nextAttemptAtMs: number
  paused: boolean
}

/** 纯函数：推进一次临时失败退避（1/2/4/8/16 分钟，同因 6 次或累计 12 次暂停）。 */
export function nextRefreshBackoff(
  previous: RefreshBackoffState | undefined,
  reasonKey: string,
  nowMs: number,
): RefreshBackoffState {
  const sameCount = previous !== undefined && previous.reasonKey === reasonKey ? previous.sameCount + 1 : 1
  const totalCount = (previous?.totalCount ?? 0) + 1
  const paused = sameCount >= REFRESH_BACKOFF_SAME_LIMIT || totalCount >= REFRESH_BACKOFF_TOTAL_LIMIT
  const step = REFRESH_BACKOFF_STEPS_MS[Math.min(sameCount, REFRESH_BACKOFF_STEPS_MS.length) - 1]!
  return {
    reasonKey,
    sameCount,
    totalCount,
    nextAttemptAtMs: paused ? Number.POSITIVE_INFINITY : nowMs + step,
    paused,
  }
}

// ---------------------------------------------------------------------------
// 重登频率风控提醒（进程内滑动窗口计数）
// ---------------------------------------------------------------------------

const reloginEvents = new Map<string, number[]>()

export function noteWorkBuddyReloginWindow(
  key: string,
  nowMs: number = Date.now(),
): { count: number; warning?: string } {
  const recent = (reloginEvents.get(key) ?? []).filter(at => nowMs - at < RELOGIN_RISK_WINDOW_MS)
  recent.push(nowMs)
  reloginEvents.set(key, recent)
  if (recent.length >= RELOGIN_RISK_THRESHOLD) {
    return {
      count: recent.length,
      warning:
        `该 WorkBuddy 账号在 30 分钟内已第 ${String(recent.length)} 次重登（阈值第 ${String(RELOGIN_RISK_THRESHOLD)} 次）。`
        + '频繁重新登录容易触发上游风控（403/11140 冻结或会话吊销），请确认这是本人主动操作并暂停非必要自动重登。',
    }
  }
  return { count: recent.length }
}

export function resetWorkBuddyReloginWindowForTests(): void {
  reloginEvents.clear()
}
