/**
 * What an HTTP status means to a user, per channel.
 *
 * EVERY CHANNEL SHOWED `HTTP 401`
 *
 * A 401 is not "the request failed" — it is "your credential is no longer accepted, sign in
 * again", which is a different action from retrying. Reporting the bare status sent users to
 * check their network when the fix was to paste a fresh key. These helpers turn the two statuses
 * that actually mean something into a sentence, and leave everything else alone so a genuinely
 * unexpected status still reads as what it is.
 *
 * @module dsh-xdpool/credential-errors
 */

/** What a status means for a credential, or undefined when it means nothing special. */
export function credentialMessage(status: number, channel: string): string | undefined {
  if (status === 401) return `${channel} 的登录态已失效，请重新登录一次`
  if (status === 403) return `${channel} 拒绝了这个凭据（可能权限不足或被风控），请重新登录或换一个账号`
  if (status === 429) return `${channel} 触发了限流，稍等一会儿再试`
  return undefined
}

/**
 * Turn a failed response into a sentence.
 *
 * `body` is whatever text the vendor returned; when it carries something readable the sentence
 * keeps it, because a vendor's own words are often more specific than anything generic.
 */
export function explainFailure(input: {
  status: number
  channel: string
  body?: string
}): string {
  const known = credentialMessage(input.status, input.channel)
  const detail = input.body === undefined ? '' : input.body.trim().slice(0, 200)
  if (known !== undefined) return detail === '' ? known : `${known}（上游：${detail}）`
  return detail === '' ? `HTTP ${String(input.status)}` : `HTTP ${String(input.status)}：${detail}`
}

/**
 * 一次上游失败的分类标签（脱敏：不含账号、域名、令牌或响应正文）。
 *
 * WHY A TAG AND NOT JUST THE MESSAGE
 *
 * 「网关回了 401 的 HTML 页」和「上游回了一份 401 的 JSON」在界面上长得一样
 * （都是一个 401），但要做的事完全不同：前者是登录态被网关整页拒了，只能重新
 * 登录；后者常常只是业务字段里的一个码。此前两条路径都落进同一个
 * `creditsError` 字符串，卡片只能把整段英文协议文案印出来，用户看不出该点哪里。
 * 这里给出一个稳定的机器可读标签，界面文案与日志分类都从它派生。
 */
export type UpstreamFailureKind =
  | 'gateway_401_html'
  | 'gateway_403_html'
  | 'gateway_html'
  | 'http_401'
  | 'http_403'
  | 'http_429'
  | 'network'
  | 'other'

/** Classify one upstream failure without reading any secret. */
export function upstreamFailureKind(error: unknown): UpstreamFailureKind {
  const carrier = error as { failureKind?: unknown; httpStatus?: unknown; contentType?: unknown } | undefined
  const declared = typeof carrier?.failureKind === 'string' ? carrier.failureKind : undefined
  if (declared === 'gateway_401_html' || declared === 'gateway_403_html') return declared
  if (declared === 'gateway_html') return 'gateway_html'
  const status = typeof carrier?.httpStatus === 'number' ? carrier.httpStatus : undefined
  if (status === 401) return 'http_401'
  if (status === 403) return 'http_403'
  if (status === 429) return 'http_429'
  const message = error instanceof Error ? error.message : String(error)
  if (/gateway rejected this credential/i.test(message)) return 'gateway_html'
  if (/fetch failed|network|ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|aborted|timeout/i.test(message)) return 'network'
  return 'other'
}

/**
 * 一句能照做的中文，替换卡片上那段英文协议文案。
 *
 * 只给网关/网络这类「用户能动作」的失败用；业务错误仍然走
 * {@link explainFailure}，因为那种文案里上游自己的话更有用。
 */
export function shortFailureText(error: unknown): string {
  switch (upstreamFailureKind(error)) {
    case 'gateway_401_html':
      return '登录已失效（HTTP 401，上游网关拒绝）：请在账号池卡片点「重新登录」或「添加账号」重新授权'
    case 'gateway_403_html':
      return '凭据被上游网关拒绝（HTTP 403）：请在账号池卡片点「重新登录」或「添加账号」重新授权'
    case 'gateway_html':
      return '上游网关拒绝了这次请求：请在账号池卡片点「重新登录」或「添加账号」重新授权'
    case 'http_401':
      return '上游返回 401：登录态已失效，请在账号池卡片点「重新登录」或「添加账号」重新授权'
    case 'http_403':
      return '上游返回 403：凭据被拒绝，请在账号池卡片点「重新登录」或「添加账号」重新授权'
    case 'http_429':
      return '上游限流（429），稍后会自动重试'
    case 'network':
      return '网络请求失败，稍后会自动重试'
    default:
      return '查询失败，稍后会自动重试'
  }
}
