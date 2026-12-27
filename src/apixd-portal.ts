/**
 * The ONLY place that talks to apixd.top.
 *
 * WHY EVERY UPSTREAM CALL IS IN THIS ONE FILE
 *
 * The operator is expected to move things: the portal already grew its own
 * `/portal-api/*` layer on top of the stock backend, and when it moves again
 * the only edits should be here plus a constant. Nothing above this module
 * knows a URL, a header or a field name.
 *
 * HARD RULES ENCODED HERE
 *
 *  - `X-XD-Web: 1` on every request; POSTs also carry `Origin`/`Referer`, or
 *    the portal answers `403 ORIGIN`.
 *  - The session cookie is read from the secret store, sent upstream, and NEVER
 *    logged, echoed or put into an error message.
 *  - `/portal-api/keys` may be read; a key may be CREATED or DELETED at the
 *    user's explicit click. `/portal-api/keys/reveal` is never called —
 *    recovering plaintext is the one primitive that turns a bug into a leaked
 *    credential.
 *  - Nothing here signs in, checks in, draws a prize or touches `benefit/*`.
 *    Those flows are Turnstile + device-fingerprint protected and are not this
 *    plugin's business.
 *
 * @module dsh-xdpool/apixd-portal
 */
import {
  APIXD_BOOTSTRAP_PATH,
  APIXD_CATALOG_PATH,
  APIXD_CATALOG_TTL_MS,
  APIXD_KEYS_PATH,
  APIXD_KEYS_TEST_PATH,
  APIXD_REWARDS_PATH,
  APIXD_ROUTE_METRICS_PATH,
  APIXD_ROUTES_TTL_MS,
  APIXD_SITE,
  APIXD_STATS_PATH,
  normalizeBootstrap,
  normalizeCatalog,
  normalizeKeys,
  normalizeKeyTest,
  normalizeRewards,
  normalizeRouteMetrics,
  normalizeStats,
  type ApixdAccountSnapshot,
  type ApixdBootstrap,
  type ApixdCatalogGroup,
  type ApixdKey,
  type ApixdKeyTest,
  type ApixdRewards,
  type ApixdRouteStatus,
  type ApixdStats,
} from './apixd.ts'
import { providerApiKeys, readAggregateSettingsSync, updateProviderSetting, writeAggregateSettings } from './store.ts'
import { cacheApixdCatalog, readApixdSettingsSync } from './apixd-store.ts'

/**
 * A failure the card may print.
 *
 * The message is built from a status code and the vendor's own short error
 * token. It never contains the cookie, the key, or a response body — a body can
 * echo either.
 */
export class ApixdPortalError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, status: number, message: string) {
    super(message)
    this.name = 'ApixdPortalError'
    this.code = code
    this.status = status
  }
}

interface PortalRequestInit {
  method?: 'GET' | 'POST' | 'DELETE'
  body?: unknown
  /** Session cookie override; defaults to the stored one. */
  session?: string
  /** Whether a missing session is fatal (catalog works signed-out). */
  requireSession?: boolean
  /**
   * Accept a 2xx answer with no body as success.
   *
   * A DELETE on some vendor builds answers `200` with an empty body; treating
   * that as a parse failure would report "delete failed" for a key that is
   * already gone, and the local binding would never be cleared.
   */
  acceptEmptyBody?: boolean
}

/** Headers every portal call carries. Exported for the tests. */
export function portalHeaders(init: { method?: string; session?: string } = {}): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-XD-Web': '1',
    Accept: 'application/json',
  }
  const session = init.session?.trim() ?? ''
  if (session !== '') headers['Cookie'] = session
  if ((init.method ?? 'GET').toUpperCase() !== 'GET') {
    headers['Origin'] = APIXD_SITE
    headers['Referer'] = `${APIXD_SITE}/`
  }
  return headers
}

/** Read the vendor's short error token without echoing the body. */
function errorToken(payload: unknown): string {
  if (typeof payload !== 'object' || payload === null) return ''
  const record = payload as Record<string, unknown>
  for (const key of ['error', 'code', 'message']) {
    const value = record[key]
    if (typeof value === 'string' && value !== '') return value.slice(0, 40)
  }
  return ''
}

async function portalRequest(path: string, init: PortalRequestInit = {}): Promise<unknown> {
  const stored = init.session ?? readApixdSettingsSync().session
  const session = stored.trim()
  const requireSession = init.requireSession ?? true
  if (requireSession && session === '') {
    throw new ApixdPortalError('not-configured', 0, '尚未绑定 apixd 会话')
  }
  const method = init.method ?? 'GET'
  let response: Response
  try {
    response = await fetch(`${APIXD_SITE}${path}`, {
      method,
      headers: portalHeaders({ method, ...(session === '' ? {} : { session }) }),
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    })
  } catch {
    throw new ApixdPortalError('network', 0, '无法连接 apixd.top')
  }
  const raw = await response.text()
  let payload: unknown = undefined
  try {
    payload = JSON.parse(raw) as unknown
  } catch {
    payload = undefined
  }
  if (!response.ok) {
    const token = errorToken(payload)
    throw new ApixdPortalError(
      token === '' ? `http-${response.status}` : token,
      response.status,
      `apixd 返回 HTTP ${response.status}${token === '' ? '' : `（${token}）`}`,
    )
  }
  if (payload === undefined) {
    if (init.acceptEmptyBody === true) return {}
    throw new ApixdPortalError('bad-json', response.status, 'apixd 返回了非 JSON 响应')
  }
  return payload
}

export async function readBootstrap(session?: string): Promise<ApixdBootstrap> {
  return normalizeBootstrap(await portalRequest(APIXD_BOOTSTRAP_PATH, { ...(session === undefined ? {} : { session }) }))
}

export async function readStats(days = 7, session?: string): Promise<ApixdStats> {
  const clamped = Math.min(30, Math.max(1, Math.round(days)))
  const payload = await portalRequest(`${APIXD_STATS_PATH}?days=${clamped}`, {
    ...(session === undefined ? {} : { session }),
  })
  return normalizeStats(payload, clamped)
}

export async function readRewards(session?: string): Promise<ApixdRewards> {
  return normalizeRewards(await portalRequest(APIXD_REWARDS_PATH, { ...(session === undefined ? {} : { session }) }))
}

export async function readKeys(session?: string): Promise<ApixdKey[]> {
  const payload = await portalRequest(`${APIXD_KEYS_PATH}?page=1&size=50`, {
    ...(session === undefined ? {} : { session }),
  })
  return normalizeKeys(payload)
}

/**
 * Read the catalog, reusing a cached copy for {@link APIXD_CATALOG_TTL_MS}.
 *
 * The catalog needs no session, which matters: the group picker must work for
 * a user who has not bound a session yet — that is exactly the moment they are
 * choosing which group to buy.
 */
export async function readCatalog(options: { force?: boolean } = {}): Promise<{ groups: ApixdCatalogGroup[]; fetchedAt: number; cached: boolean }> {
  const settings = readApixdSettingsSync()
  const cache = settings.catalog
  const now = Date.now()
  if (options.force !== true && cache !== undefined && now - cache.at < APIXD_CATALOG_TTL_MS && cache.groups.length > 0) {
    return { groups: cache.groups, fetchedAt: cache.at, cached: true }
  }
  const session = settings.session.trim()
  const payload = await portalRequest(APIXD_CATALOG_PATH, {
    requireSession: false,
    ...(session === '' ? {} : { session }),
  })
  const groups = normalizeCatalog(payload)
  if (groups.length > 0) await cacheApixdCatalog(groups, now)
  return { groups, fetchedAt: now, cached: false }
}

/**
 * Create one key in one group, at the user's explicit click, and adopt it.
 *
 * The plaintext (`issued`) exists only inside this function: it goes straight
 * into the aggregate provider settings, which is the only place inference reads
 * a key from. The return value is the redacted row, so a caller — or a log, or
 * a stack trace — cannot leak it.
 */
export async function createKeyForGroup(groupId: number, name: string): Promise<ApixdKey> {
  if (!Number.isSafeInteger(groupId) || groupId <= 0) {
    throw new ApixdPortalError('bad-group', 0, '分组 id 无效')
  }
  const trimmed = name.trim() === '' ? `XD Pool ${new Date().toISOString().slice(0, 10)}` : name.trim().slice(0, 32)
  const payload = await portalRequest(APIXD_KEYS_PATH, {
    method: 'POST',
    body: { name: trimmed, group_id: groupId, quota: 0, days: 0 },
  })
  const record = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<string, unknown>
  const data = (typeof record['data'] === 'object' && record['data'] !== null ? record['data'] : record) as Record<string, unknown>
  const issued = typeof data['issued'] === 'string' ? data['issued'] : ''
  const row = normalizeKeys({ data: { items: [data['item'] ?? data] } })[0]
  if (issued !== '') await adoptIssuedKey(issued)
  if (row === undefined) {
    throw new ApixdPortalError('bad-create-response', 0, '创建成功但未读到 Key 记录')
  }
  return row
}

/**
 * Write a freshly issued key into the aggregate provider settings.
 *
 * Kept separate so the write is obvious and testable: this is the ONLY path
 * from "the vendor issued a key" to "inference can use it".
 */
export async function adoptIssuedKey(issued: string): Promise<void> {
  const key = issued.trim()
  if (key === '') return
  const store = readAggregateSettingsSync()
  const providers = { ...(store.providers ?? {}) }
  const previous = providers['apixd'] ?? {}
  providers['apixd'] = {
    ...previous,
    enabled: true,
    apiKey: key,
    apiKeys: [key],
    addedAt: previous.addedAt ?? new Date().toISOString(),
  }
  await writeAggregateSettings({ ...store, providers })
}

export async function testKey(keyId: number): Promise<ApixdKeyTest> {
  if (!Number.isSafeInteger(keyId) || keyId <= 0) {
    throw new ApixdPortalError('bad-key-id', 0, 'Key id 无效')
  }
  return normalizeKeyTest(await portalRequest(APIXD_KEYS_TEST_PATH, { method: 'POST', body: { id: keyId } }))
}

/**
 * Drop the local binding whose plaintext ends with `suffix`.
 *
 * The vendor never hands the plaintext back, so the four-character tail is the
 * only join between "a row upstream" and "a key in `aggregate.json`". Returns
 * whether anything was actually removed; a `false` is reported to the card
 * instead of being hidden, because "deleted upstream, still configured here"
 * is a state the user has to see.
 */
export async function unbindLocalKey(suffix: string): Promise<boolean> {
  const tail = suffix.trim().toLowerCase()
  if (tail === '') return false
  const store = readAggregateSettingsSync()
  const setting = store.providers?.['apixd']
  if (setting === undefined) return false
  const existing = providerApiKeys(setting)
  const remaining = existing.filter(key => !key.toLowerCase().endsWith(tail))
  if (remaining.length === existing.length) return false
  await updateProviderSetting('apixd', {
    apiKeys: remaining,
    // A provider left switched on with no key is a guaranteed 401 row; the
    // honest state after deleting the last key is "configured, but off".
    ...(remaining.length === 0 ? { enabled: false } : {}),
  })
  return true
}

/**
 * Delete one key upstream, then drop the local binding it belonged to.
 *
 * ORDER MATTERS. The upstream call goes first: a vendor refusal (already
 * deleted, wrong account, session expired) must leave the local key exactly
 * where it was, or the pool would lose a working credential for a key that
 * still exists. The suffix is resolved BEFORE the call because the row is gone
 * afterwards.
 */
export async function deleteKey(keyId: number, suffixHint = ''): Promise<{ id: number; unbound: boolean }> {
  if (!Number.isSafeInteger(keyId) || keyId <= 0) {
    throw new ApixdPortalError('bad-key-id', 0, 'Key id 无效')
  }
  let suffix = suffixHint.trim()
  if (suffix === '') {
    try {
      suffix = (await readKeys()).find(row => row.id === keyId)?.suffix ?? ''
    } catch {
      // A failed pre-read must not block the delete the user asked for; the
      // local binding simply stays and the card says so.
      suffix = ''
    }
  }
  await portalRequest(APIXD_KEYS_PATH, { method: 'DELETE', body: { id: keyId }, acceptEmptyBody: true })
  return { id: keyId, unbound: await unbindLocalKey(suffix) }
}

/**
 * Everything the account card shows, in one round.
 *
 * A single failing read does not blank the card: the portal's own reads have
 * different failure modes (session expiry hits the member half first), and a
 * card that shows the wallet while saying "score read failed" is more useful
 * than an empty one.
 */
export async function readAccountSnapshot(): Promise<ApixdAccountSnapshot> {
  const session = readApixdSettingsSync().session.trim()
  if (session === '') {
    return { configured: false, bootstrap: null, stats: null, rewards: null, keys: [] }
  }
  const results = await Promise.allSettled([
    readBootstrap(session),
    readStats(7, session),
    readRewards(session),
    readKeys(session),
  ] as const)
  const [bootstrap, stats, rewards, keys] = results
  const failure = results.find(entry => entry.status === 'rejected')
  const message = failure !== undefined && failure.status === 'rejected'
    ? (failure.reason instanceof ApixdPortalError ? failure.reason.message : 'apixd 读取失败')
    : undefined
  // A dead cookie can still answer 200 with an anonymous, all-zero member.
  // Showing "¥0.00 / 0 并发 / 已连接" for that is worse than showing nothing:
  // treat "no member id" as a dead session instead of as a real wallet.
  const memberId = bootstrap.status === 'fulfilled' ? bootstrap.value.memberId : 0
  if (bootstrap.status === 'fulfilled' && memberId <= 0) {
    return {
      configured: true,
      bootstrap: null,
      stats: null,
      rewards: null,
      keys: [],
      error: 'apixd 会话已失效（读不到会员信息），请重新绑定 Cookie',
    }
  }
  return {
    configured: true,
    bootstrap: bootstrap.status === 'fulfilled' ? bootstrap.value : null,
    stats: stats.status === 'fulfilled' ? stats.value : null,
    rewards: rewards.status === 'fulfilled' ? rewards.value : null,
    keys: keys.status === 'fulfilled' ? keys.value : [],
    ...(message === undefined ? {} : { error: message }),
  }
}

/**
 * One section, one upstream read.
 *
 * `/stats`, `/rewards` and `/keys` used to answer with `readAccountSnapshot()`,
 * which fires all four portal reads per call — four times the upstream traffic
 * for one number. Each route now reads only its own half; the shape it returns
 * is unchanged, and the redaction rules still apply because the values come
 * from the same normalisers.
 */
async function readSection<T>(
  read: (session: string) => Promise<T>,
  fallback: string,
): Promise<{ configured: boolean; value: T | null; error?: string }> {
  const session = readApixdSettingsSync().session.trim()
  if (session === '') return { configured: false, value: null }
  try {
    return { configured: true, value: await read(session) }
  } catch (error: unknown) {
    return {
      configured: true,
      value: null,
      error: error instanceof ApixdPortalError ? error.message : fallback,
    }
  }
}

export function readStatsSection(days: number): Promise<{ configured: boolean; value: ApixdStats | null; error?: string }> {
  return readSection(session => readStats(days, session), 'apixd 用量读取失败')
}

export function readRewardsSection(): Promise<{ configured: boolean; value: ApixdRewards | null; error?: string }> {
  return readSection(session => readRewards(session), 'apixd 积分读取失败')
}

export function readKeysSection(): Promise<{ configured: boolean; value: ApixdKey[] | null; error?: string }> {
  return readSection(session => readKeys(session), 'apixd Key 列表读取失败')
}

/**
 * The line-status feed, cached in process for {@link APIXD_ROUTES_TTL_MS}.
 *
 * WHY A MEMORY CACHE AND NOTHING ELSE
 *
 * The vendor's board refetches this on a timer; this card must not. A 90-second
 * in-memory copy means opening two tabs, or reopening the card, costs the
 * operator one request, and no timer ever runs in the background. It is not
 * persisted: a restart simply reads once.
 */
let routeStatusCache: { at: number; groups: ApixdRouteStatus[] } | undefined

/** Test hook: drop the cached read so the next call hits the stub again. */
export function resetRouteStatusCache(): void {
  routeStatusCache = undefined
}

export async function readRouteStatus(
  options: { force?: boolean } = {},
): Promise<{ groups: ApixdRouteStatus[]; fetchedAt: number; cached: boolean }> {
  const now = Date.now()
  if (options.force !== true && routeStatusCache !== undefined && now - routeStatusCache.at < APIXD_ROUTES_TTL_MS) {
    return { groups: routeStatusCache.groups, fetchedAt: routeStatusCache.at, cached: true }
  }
  // The vendor serves this signed-out (`credentials: 'omit'` on its own board),
  // so the session cookie is deliberately not attached here either.
  const payload = await portalRequest(APIXD_ROUTE_METRICS_PATH, { requireSession: false, session: '' })
  const groups = normalizeRouteMetrics(payload)
  // An empty answer is NOT cached: one transient read failure would otherwise
  // hide every status strip for the next 90 seconds.
  if (groups.length > 0) routeStatusCache = { at: now, groups }
  return { groups, fetchedAt: now, cached: false }
}
