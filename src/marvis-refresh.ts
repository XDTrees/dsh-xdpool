/**
 * 腾讯 Marvis 凭据续期（用户反馈「Marvis 用不了」）。
 *
 * 协议对照 iJetLi/dsh-providers-hub `marvis-auth.ts:547-618` 真机验证：
 *   POST {MARVIS_BASE}/marvis_client_login/marvis_refresh_token
 *   body {userInfo:{openId, refreshToken, accessToken, loginType:'Marvis'}}
 *   —— loginType 恒为 'Marvis'（不是 QC/WX）。
 *
 * 两个必须遵守的坑：
 * 1. 续期响应的 access_token 可能与旧值**相同**（Marvis 只重置有效期）——
 *    不能因为"token 没变"就判定失败。
 * 2. refresh_token 可能回空串——必须保留旧值，否则账号变单向门。
 * 3. `expires_in` 是字符串（如 "7200"），要宽容解析。
 * 4. -107 / -101 是终态（refresh token 已死），只能重新登录。
 *
 * 本机实测：用户现有 3 个账号的 refresh token 已终态失效（-107）——
 * 所以这个模块装好后仍需用户重新登录一次才能恢复。
 *
 * @module dsh-xdpool/marvis-refresh
 */
import { MARVIS_BASE, businessHeaders, type MarvisAccount } from './marvis-protocol.ts'

const REFRESH_PATH = '/marvis_client_login/marvis_refresh_token'

/** refresh token 已死：必须重新登录，不要再刷。 */
export class MarvisRefreshExpiredError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MarvisRefreshExpiredError'
  }
}

/** 每个 openid 一次刷新，避免同号并发把 refresh token 用坏。 */
const inflight = new Map<string, Promise<MarvisAccount>>()

function terminal(code: number, msg: string): boolean {
  return code === -107 || code === -101 || /refresh.{0,20}(expired|invalid)/iu.test(msg)
}

async function doRefresh(account: MarvisAccount): Promise<MarvisAccount> {
  if (account.refreshToken === undefined || account.refreshToken === '') {
    throw new MarvisRefreshExpiredError('Marvis 登录已过期，且没有可用的 refresh token，请重新登录')
  }
  const body = JSON.stringify({
    userInfo: {
      openId: account.openid,
      refreshToken: account.refreshToken,
      accessToken: account.accessToken,
      loginType: 'Marvis',
    },
  })
  const response = await fetch(`${MARVIS_BASE}${REFRESH_PATH}`, {
    method: 'POST',
    headers: businessHeaders(account, body),
    body,
    signal: AbortSignal.timeout(20_000),
  })
  const text = await response.text()
  let json: {
    code?: unknown
    msg?: unknown
    user_info?: { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown }
  }
  try {
    json = JSON.parse(text) as typeof json
  } catch {
    throw new Error(`Marvis 续期响应不是 JSON（HTTP ${String(response.status)}）：${text.slice(0, 160)}`)
  }
  const code = typeof json.code === 'number' ? json.code : Number(json.code ?? 0)
  const msg = typeof json.msg === 'string' ? json.msg : ''
  if (code !== 0) {
    if (terminal(code, msg)) throw new MarvisRefreshExpiredError(`Marvis refresh token 已失效（${String(code)}）：请重新登录`)
    throw new Error(`Marvis 续期失败（${String(code)}）：${msg}`)
  }
  const info = json.user_info
  const access = typeof info?.access_token === 'string' && info.access_token !== ''
    ? info.access_token
    : account.accessToken // 有些响应只重置有效期，不换 token
  const refresh = typeof info?.refresh_token === 'string' && info.refresh_token !== ''
    ? info.refresh_token
    : account.refreshToken // 空串必须保留旧值，否则单向门
  const rawExpiry = info?.expires_in
  const seconds = typeof rawExpiry === 'number' ? rawExpiry : Number(rawExpiry ?? 0)
  const expiresAt = Number.isFinite(seconds) && seconds > 0
    ? Date.now() + seconds * 1000
    : account.expiresAt
  return { ...account, accessToken: access, refreshToken: refresh, expiresAt }
}

/** 续期一个账号（同号并发去重）。 */
export async function refreshMarvisAccount(account: MarvisAccount): Promise<MarvisAccount> {
  const key = `${account.openid}:${account.loginType}`
  const pending = inflight.get(key)
  if (pending !== undefined) return pending
  const run = doRefresh(account).finally(() => { inflight.delete(key) })
  inflight.set(key, run)
  return run
}
