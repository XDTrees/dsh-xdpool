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
  APIXD_FREE_GROUP_ID,
  APIXD_INFERENCE_BASE,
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
  prettyModelName,
  type ApixdAccountSnapshot,
  type ApixdBootstrap,
  type ApixdCatalogGroup,
  type ApixdKey,
  type ApixdKeyTest,
  type ApixdModelTest,
  type ApixdModelSelection,
  type ApixdRewards,
  type ApixdRouteStatus,
  type ApixdStats,
} from './apixd.ts'
import { providerApiKeys, readAggregateSettingsSync, updateProviderSetting } from './store.ts'
import { cacheApixdCatalog, clearApixdSession, readApixdSettingsSync, rememberApixdMember } from './apixd-store.ts'
import { getProvider } from './providers.ts'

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

/**
 * Listeners told when the locally bound keys change.
 *
 * WHY THIS EXISTS
 *
 * The model picker is built from `aggregate.json`, but this module writes that
 * file DIRECTLY: a fresh key is adopted here, and a refused one is dropped by
 * `reconcileKeyOwnership` from a plain card read. Neither goes through the
 * settings route that refreshes the aggregate catalogue, so without a signal
 * the host keeps publishing the roster it built at startup — the exact "I bound
 * a key and DSH still shows nothing" symptom this lane is meant to avoid.
 *
 * Deliberately a plain listener list rather than an event bus: one subscriber
 * (the plugin's own catalogue refresh), no payload, no ordering rules.
 */
type ApixdBindingListener = () => void

const bindingListeners = new Set<ApixdBindingListener>()

/** Subscribe to binding changes; the return value unsubscribes. */
export function onApixdBindingChanged(listener: ApixdBindingListener): () => void {
  bindingListeners.add(listener)
  return () => {
    bindingListeners.delete(listener)
  }
}

/**
 * Tell the host the bound keys moved.
 *
 * A listener that throws must not fail the write that already happened: the
 * key IS adopted at this point, and reporting an error would send the user to
 * retry a create that already spent the one-time plaintext.
 */
function notifyBindingChanged(): void {
  for (const listener of [...bindingListeners]) {
    try {
      listener()
    } catch {
      // The write is already durable; a refresh failure is reported by the
      // listener's own logger, not by losing this key.
    }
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
  /**
   * Resolve and check the owner BEFORE the vendor issues anything.
   *
   * The plaintext comes back exactly once and is never shown again, so a refusal
   * after the create call costs the user a live key they can no longer see,
   * test, or bind. Both failure modes — "the account cannot be identified" and
   * "these are another account's keys" — are therefore answered before the POST,
   * where the only cost is pressing the button again.
   */
  const owner = await ensureMemberId(readApixdSettingsSync().session)
  assertOwnedBy(owner)
  const trimmed = name.trim() === '' ? `XD Pool ${new Date().toISOString().slice(0, 10)}` : name.trim().slice(0, 32)
  const payload = await portalRequest(APIXD_KEYS_PATH, {
    method: 'POST',
    body: { name: trimmed, group_id: groupId, quota: 0, days: 0 },
  })
  const record = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<string, unknown>
  const data = (typeof record['data'] === 'object' && record['data'] !== null ? record['data'] : record) as Record<string, unknown>
  const issued = typeof data['issued'] === 'string' ? data['issued'] : ''
  const row = normalizeKeys({ data: { items: [data['item'] ?? data] } })[0]
  if (issued !== '') await adoptIssuedKey(issued, owner)
  if (row === undefined) {
    throw new ApixdPortalError('bad-create-response', 0, '创建成功但未读到 Key 记录')
  }
  return row
}

/**
 * The account the stored keys are stamped with, or 0 for a binding written
 * before owners were recorded.
 */
function parseOwnerMemberId(raw: unknown): number {
  const parsed = typeof raw === 'string' ? Number(raw) : Number.NaN
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
}

function boundOwnerMemberId(): number {
  return parseOwnerMemberId(readAggregateSettingsSync().providers?.['apixd']?.ownerMemberId)
}

/**
 * Refuse to mix two apixd accounts in one local pool.
 *
 * THE PRODUCT RULE, NOT AN EDGE CASE
 *
 * This lane is single-account ON PURPOSE: the vendor's free domestic quota is
 * per member, and a plugin that quietly aggregated several members would be
 * exactly the "one person, many accounts" farming the operator is defending
 * against. So a second account is not merged — it is refused, with the one
 * action that makes it legal spelled out (sign out first).
 */
function assertOwnedBy(memberId: number): void {
  const owner = boundOwnerMemberId()
  if (owner > 0 && memberId > 0 && owner !== memberId) {
    throw new ApixdPortalError(
      'account-mismatch',
      409,
      '本机已绑定另一个 apixd 账号的 Key。本插件只支持单账号：请先在卡片里「退出本地会话」，再登录并绑定新账号。',
    )
  }
}

/**
 * Resolve the current account's id once, and remember it.
 *
 * `apixd.json` normally learns the id when the session is adopted; this covers
 * the ordering where a key is created before anything has read `/bootstrap`.
 */
async function ensureMemberId(session: string): Promise<number> {
  const known = readApixdSettingsSync().memberId
  if (known > 0) return known
  const bootstrap = await readBootstrap(session)
  if (bootstrap.memberId > 0) await rememberApixdMember(bootstrap.memberId)
  return bootstrap.memberId
}

/**
 * Write a freshly issued key into the aggregate provider settings.
 *
 * Kept separate so the write is obvious and testable: this is the ONLY path
 * from "the vendor issued a key" to "inference can use it".
 *
 * APPEND, NEVER REPLACE. One account may legitimately hold one key per group
 * (`#91` free domestic models, `#92` a paid line), and the card creates them one
 * at a time. The old `apiKey: key, apiKeys: [key]` write dropped every earlier
 * binding: creating a second key made the first unreachable locally while it
 * stayed alive upstream — a key the user could no longer see, revoke or test
 * from here. `updateProviderSetting`'s `appendApiKey` keeps the stored order and
 * drops a duplicate, so the same key adopted twice is stored once.
 */
export async function adoptIssuedKey(issued: string, memberId?: number): Promise<void> {
  const key = issued.trim()
  if (key === '') return
  const owner = memberId !== undefined && Number.isSafeInteger(memberId) && memberId > 0
    ? memberId
    : readApixdSettingsSync().memberId
  assertOwnedBy(owner)
  await updateProviderSetting('apixd', {
    enabled: true,
    appendApiKey: key,
    ...(owner > 0 ? { ownerMemberId: String(owner) } : {}),
  })
  notifyBindingChanged()
}

export async function testKey(keyId: number): Promise<ApixdKeyTest> {
  if (!Number.isSafeInteger(keyId) || keyId <= 0) {
    throw new ApixdPortalError('bad-key-id', 0, 'Key id 无效')
  }
  return normalizeKeyTest(await portalRequest(APIXD_KEYS_TEST_PATH, { method: 'POST', body: { id: keyId } }))
}

const APIXD_MODEL_TEST_TIMEOUT_MS = 30_000

/** The vendor's own short reason, stripped of the credential, if it gave one. */
function modelTestHint(body: string, key: string): string {
  const redact = (text: string): string => (key === '' ? text : text.split(key).join('***'))
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } | string; message?: unknown }
    const error = parsed.error
    const raw = typeof error === 'string'
      ? error
      : (typeof error?.message === 'string' ? error.message : (typeof parsed.message === 'string' ? parsed.message : ''))
    const trimmed = redact(raw).replace(/\s+/gu, ' ').trim()
    return trimmed === '' ? '' : ` · ${trimmed.slice(0, 120)}`
  } catch {
    return ''
  }
}

/**
 * Exercise ONE model of ONE selling group with that group's own key.
 *
 * WHY THIS IS NOT `testKey`
 *
 * `testKey` asks the PORTAL to test a key (`/portal-api/keys/test`), which
 * spends about 0.09 of the daily free points and never says which model the
 * answer belongs to. The card now lists models one per row, so the honest
 * question there is "does THIS model answer on THIS group's key" — which is an
 * ordinary inference call against `/v1/chat/completions` with `max_tokens: 1`,
 * exactly the endpoint a real turn uses.
 *
 * GROUP ISOLATION IS THE POINT. The key is selected by the group's own tails
 * (`groupKeys[groupId]`), and the model must be in that group's published
 * roster, so a paid row cannot be tested with the free key or the reverse. No
 * key, no roster entry, or a second account's keys → refused before anything is
 * sent, following the one-account rule the rest of this module enforces.
 */
export async function testApixdModel(groupId: number, modelId: string): Promise<ApixdModelTest> {
  const model = modelId.trim()
  if (!Number.isSafeInteger(groupId) || groupId <= 0) {
    throw new ApixdPortalError('bad-group-id', 0, '分组无效')
  }
  if (model === '') throw new ApixdPortalError('bad-model', 0, '模型无效')
  const setting = readAggregateSettingsSync().providers?.['apixd']
  if (setting === undefined) throw new ApixdPortalError('not-configured', 0, '还没有绑定 apixd Key')
  const owner = parseOwnerMemberId(setting.ownerMemberId)
  const memberId = readApixdSettingsSync().memberId
  if (owner > 0 && memberId > 0 && owner !== memberId) {
    throw new ApixdPortalError('account-mismatch', 0, '本机保存的 apixd Key 属于另一个账号，已拒绝使用')
  }
  const groupKey = String(groupId)
  const roster = setting.groupModels?.[groupKey] ?? []
  if (!roster.includes(model)) {
    throw new ApixdPortalError('unknown-model', 0, `分组 #${groupKey} 不提供 ${model}`)
  }
  const tails = new Set(
    (setting.groupKeys?.[groupKey] ?? []).map(tail => tail.trim().toLowerCase()).filter(tail => tail !== ''),
  )
  const key = providerApiKeys(setting).find(candidate => tails.has(candidate.slice(-4).toLowerCase()))
  if (key === undefined) {
    throw new ApixdPortalError('no-key', 0, `分组 #${groupKey} 在本机没有可用的 Key`)
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), APIXD_MODEL_TEST_TIMEOUT_MS)
  const started = Date.now()
  try {
    const response = await fetch(`${APIXD_INFERENCE_BASE}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'ping' }],
        // The smallest call the vendor will accept: this is a liveness probe,
        // not a chat, and the row reports what it cost in latency only.
        max_tokens: 1,
        stream: false,
      }),
      redirect: 'error',
      signal: controller.signal,
    })
    const latencyMs = Date.now() - started
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      return { ok: false, latencyMs, model, message: `上游返回 HTTP ${String(response.status)}${modelTestHint(detail, key)}` }
    }
    // Drain so the socket is reusable; the body itself is never inspected.
    await response.text().catch(() => '')
    return { ok: true, latencyMs, model, message: '模型可用' }
  } catch {
    const latencyMs = Date.now() - started
    return {
      ok: false,
      latencyMs,
      model,
      message: controller.signal.aborted ? '请求超时（30s）' : '网络请求失败',
    }
  } finally {
    clearTimeout(timer)
  }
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
    // honest state after deleting the last key is "configured, but off". The
    // owner stamp goes with the keys it described — keeping it would let a
    // later account's id look like the same owner.
    ...
      remaining.length === 0
        // The published roster belonged to the keys that just went away, so it
        // goes with them: a DSH picker still offering a model whose key this
        // machine no longer holds answers 401 on the first turn.
        ? {
          enabled: false,
          ownerMemberId: '',
          discovered: [],
          modelLabels: {},
          modelKeys: {},
          disabledModels: [],
          // The group lanes were built from that key, so they go with it.
          groupModels: {},
          groupKeys: {},
          groupLabels: {},
          groupNames: {},
        }
        : {},
  })
  notifyBindingChanged()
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

/** Drop every locally bound key, and the owner stamp that authorised them. */
async function dropBoundKeys(): Promise<void> {
  // Nothing bound, nothing to drop: writing anyway would create a row whose only
  // content is `enabled: false` on a machine that never configured this lane.
  if (readAggregateSettingsSync().providers?.['apixd'] === undefined) return
  await updateProviderSetting('apixd', {
    // An empty `apiKey` clears the pair (`apiKey` + `apiKeys`) inside the same
    // transaction, `enabled: false` keeps the row from becoming a guaranteed
    // 401, and the empty `ownerMemberId` removes the stamp itself rather than
    // leaving it for the next account to overwrite.
    apiKey: '',
    ownerMemberId: '',
    enabled: false,
    // The model roster and its rate labels described THESE keys. Publishing them
    // after a sign-out would leave DSH offering a whole vendor whose credential
    // no longer exists — and, worse, a next account would inherit labels that
    // name the previous owner's groups.
    discovered: [],
    modelLabels: {},
    modelKeys: {},
    // The OFF set described those keys' roster; keeping it would switch models
    // off for the NEXT account by ids it may well serve.
    disabledModels: [],
    // Every per-group lane belonged to those keys: their rosters, tails, labels
    // and names all go, so no group heading outlives the credential behind it.
    groupModels: {},
    groupKeys: {},
    groupLabels: {},
    groupNames: {},
  })
  notifyBindingChanged()
}

/**
 * Sign out locally: session, derived caches AND every key bound to that account.
 *
 * WHY THE KEYS GO TOO
 *
 * The vendor hands out one plaintext key per group and never shows it again, so
 * a key on this disk means nothing without the account it was issued to. A
 * sign-out that deleted only `apixd.json` left those keys in `aggregate.json`,
 * where the NEXT account's session would happily keep using them — account A's
 * credential serving account B's traffic, which is both a quota leak and the
 * exact "multi-account" state this lane refuses to be in.
 *
 * ORDER: keys first, then the session. If the second write fails the account is
 * still signed in but nothing is bound, which is recoverable; the reverse would
 * leave live credentials behind a session that no longer owns them.
 */
export async function signOutApixd(): Promise<void> {
  await dropBoundKeys()
  // The line-status board is the one cache held in process memory; the catalog
  // cache lives in `apixd.json` and goes with the session below.
  resetRouteStatusCache()
  await clearApixdSession()
}

/**
 * The four-character tail the vendor itself prints for a key.
 *
 * The same join `unbindLocalKey` uses: the plaintext never comes back, so a
 * tail is the only thing that can tie a stored key to a row upstream.
 */
function keyTail(key: string): string {
  const text = key.trim()
  return text.length <= 4 ? text.toLowerCase() : text.slice(-4).toLowerCase()
}

/** `0.09` → `x0.09`, the spelling every other lane's picker already uses. */
function multiplierLabel(multiplier: number): string {
  if (!Number.isFinite(multiplier)) return ''
  if (multiplier === 0) return '免费'
  return `x${multiplier.toFixed(2)}`
}

/**
 * The rate a group's models are sold at, as the picker writes it — or `''` for
 * "print no rate at all".
 *
 * TWO REASONS TO PRINT NOTHING
 *
 *  - `#91` is the member's daily free quota, not a price. It is routinely
 *    missing from the public catalog, and both possible spellings were worse
 *    than silence: `· x?` reads as a bug, and `· 免费1×` — which this used to
 *    write — reads as a rate on a lane whose cost is points that expire at
 *    midnight. The rule is now simply: the free lane carries no suffix.
 *  - A group the catalog does not list, and that is not `#91`, is unknown. An
 *    invented number would be a wrong price on a row the user is about to pick.
 *
 * When the same model is also sold by a paid group, the paid rate is the one
 * that shows: the row would otherwise list two, and the free lane's would be
 * the misleading half.
 */
function groupRateLabel(groupId: number, groups: readonly ApixdCatalogGroup[]): string {
  if (groupId === APIXD_FREE_GROUP_ID) return ''
  const group = groups.find(entry => entry.id === groupId)
  if (group !== undefined) return multiplierLabel(group.rateMultiplier)
  return ''
}

/**
 * Model ids from one listing answer, tolerantly.
 *
 * apixd speaks the OpenAI dialect (`{data:[{id}]}`), but the reader accepts the
 * two other spellings the aggregate lane already has to cope with so that a
 * proxy in front of the vendor cannot turn a working key into "no models".
 */
function listingIds(payload: unknown): string[] | null {
  const record = (value: unknown): Record<string, unknown> | null =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(record(payload)?.['data'])
      ? record(payload)?.['data'] as unknown[]
      : Array.isArray(record(payload)?.['models'])
        ? record(payload)?.['models'] as unknown[]
        : null
  if (rows === null) return null
  const seen = new Set<string>()
  for (const row of rows) {
    const entry = typeof row === 'string' ? { id: row } : record(row)
    if (entry === null) continue
    for (const field of ['id', 'name', 'model']) {
      const value = typeof entry[field] === 'string' ? (entry[field] as string).trim() : ''
      if (value !== '') {
        seen.add(value)
        break
      }
    }
  }
  return [...seen]
}

const APIXD_MODELS_TIMEOUT_MS = 15_000
/**
 * The pause before the single retry a failed listing round gets.
 *
 * `GET /v1/models` is the one call a fresh binding cannot skip: without it the
 * group's lane stays empty and the card says so. The failures worth covering are
 * the transient ones — a 429 as the vendor settles after a key was issued, a
 * proxy hiccup, a socket that died mid-response — and those are usually gone by
 * the time a request has been re-signed and re-sent. Long enough to be a
 * different moment, short enough that the adopt click still feels immediate.
 */
const APIXD_MODELS_RETRY_MS = 300

/**
 * One key's live model listing, or `null` when the round failed.
 *
 * INFERENCE, NOT PORTAL. This is `https://api.apixd.top/v1/models` with
 * `Authorization: Bearer <key>` — the endpoint a real turn uses — so the ids it
 * returns are exactly the ids that turn will accept. The portal cookie is not
 * attached and does not need to be: a key on its own is enough.
 *
 * Nothing from the response is logged, and the body never reaches a message:
 * a vendor that echoes the rejected credential back would otherwise put it in
 * the host's durable log.
 */
async function listModelIdsForKey(key: string): Promise<string[] | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), APIXD_MODELS_TIMEOUT_MS)
  try {
    const response = await fetch(`${APIXD_INFERENCE_BASE}/models`, {
      headers: { accept: 'application/json', authorization: `Bearer ${key}` },
      redirect: 'error',
      signal: controller.signal,
    })
    if (!response.ok) return null
    return listingIds(JSON.parse(await response.text()) as unknown)
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The best display name this side can produce for a model id.
 *
 * THREE SOURCES, IN ORDER
 *
 *  1. The registry's own name for the five seeded models (`GLM 5.4`,
 *     `Kimi K3.1 Pro`) — matched case-insensitively, because the vendor lists
 *     `glm-5.4` while the registry records `GLM-5.4`.
 *  2. `prettyModelName` for everything a live listing returns. Without it a
 *     dated row (`deepseek-v4.1-flash-1214`) and every newly added vendor row
 *     printed as the bare lowercase id — the same shape the official channels
 *     print as `DeepSeek-V4.1-Flash-1214`.
 *  3. The id itself, when even the formatter declines (`vendor:model`).
 *
 * DISPLAY ONLY. What goes on the wire is the id from `discovered`, which this
 * never touches.
 */
function registryModelLabel(modelId: string): string {
  const wanted = modelId.trim().toLowerCase()
  const declared = getProvider('apixd')?.models.find(model => model.id.trim().toLowerCase() === wanted)
  if (declared !== undefined && declared.name.trim() !== '') return declared.name.trim()
  return prettyModelName(modelId)
}

/**
 * Publish what the BOUND KEYS actually serve, with their groups' rates.
 *
 * THE BREAK THIS FIXES
 *
 * The lane's registry entry carries five seed models because, at registration
 * time, nobody knows which groups this account bought. Before this ran, a user
 * who bound a key saw those five seeds and nothing else until a DSH restart —
 * and after a restart, still only the seeds, because nothing ever asked the
 * vendor. Reading `/v1/models` per key is the only honest source.
 *
 * WHAT IS WRITTEN, AND WHAT IS NOT
 *
 *  - `discovered` — the union of the keys' listings, which is the roster the
 *    picker draws from. Never `models`: that field is the user's own CHOICE, and
 *    writing a fetch into it would silently re-enable everything they unticked.
 *  - `modelLabels` — display only. The same model is often sold by several
 *    groups at different multipliers and the picker has one row per id, so the
 *    label lists the PAID rate it is sold at (`· x0.09`). The free lane `#91`
 *    contributes nothing: its rows are paid with daily points, so a rate there
 *    would be a price it never charges. `id` is untouched either way.
 *  - `modelKeys` — model id → the tails of the keys that listed it. The vendor
 *    refuses a model that a key's group does not carry, so the forwarding path
 *    puts a matching key first instead of spending the turn on key 0.
 *
 * A round where EVERY key failed writes nothing: a flaky listing must not delete
 * a roster the user can actually use. A round where SOME keys failed is additive
 * — the answering keys' ids are unioned onto the published roster, because a key
 * that did not answer proves nothing about its models. Only a round where every
 * key answered is authoritative: it replaces, and an empty listing then clears.
 */
async function runApixdModelSync(): Promise<void> {
  const setting = readAggregateSettingsSync().providers?.['apixd']
  if (setting === undefined) return
  const keys = providerApiKeys(setting)
  if (keys.length === 0) return
  const settings = readApixdSettingsSync()
  const owner = parseOwnerMemberId(setting.ownerMemberId)
  // Two known, unequal ids: these keys are another account's and
  // `reconcileKeyOwnership` is about to drop them. Publishing their roster in
  // the meantime would put a second account's models in this picker.
  if (owner > 0 && settings.memberId > 0 && owner !== settings.memberId) return
  // Which group each key was issued for. A failed read only costs the rate
  // label, so it is not fatal to the round.
  const groupOfKey = new Map<string, number>()
  if (settings.session.trim() !== '') {
    try {
      for (const row of await readKeys(settings.session)) {
        if (row.suffix.trim() !== '') groupOfKey.set(row.suffix.trim().toLowerCase(), row.groupId)
      }
    } catch {
      // Rate labels drop out (no group id, so no rate); the roster still publishes.
    }
  }
  const groups = settings.catalog?.groups ?? []
  const ids = new Set<string>()
  const ratesByModel = new Map<string, string[]>()
  const tailsByModel = new Map<string, string[]>()
  /**
   * The per-group half of the same round.
   *
   * `groupOf` is what makes a group lane possible: the vendor issues one key per
   * selling group, and the `/keys` row is the only place that says which. A key
   * whose group is unknown cannot form a lane — publishing it under a guessed
   * group would send a paid request with a free key (or the reverse), which is
   * exactly the crossing the split exists to prevent.
   */
  const groupOf = new Map<string, string>()
  const boundGroups = new Set<string>()
  const answeredGroups = new Set<string>()
  const failedGroups = new Set<string>()
  const groupRoster = new Map<string, Set<string>>()
  const groupTails = new Map<string, Set<string>>()
  for (const key of keys) {
    const groupId = groupOfKey.get(keyTail(key))
    if (groupId === undefined) continue
    groupOf.set(key, String(groupId))
    boundGroups.add(String(groupId))
  }
  /** Fold one answering key's listing into this round's accumulators. */
  const record = (key: string, listed: readonly string[]): void => {
    const groupKey = groupOf.get(key)
    const tail = keyTail(key)
    if (groupKey !== undefined) {
      answeredGroups.add(groupKey)
      const roster = groupRoster.get(groupKey) ?? new Set<string>()
      for (const modelId of listed) roster.add(modelId)
      groupRoster.set(groupKey, roster)
      const tails = groupTails.get(groupKey) ?? new Set<string>()
      tails.add(tail)
      groupTails.set(groupKey, tails)
    }
    // No group id means the `/keys` read failed. Leaving the rate off is the
    // honest answer; assuming #91 would label a paid line as free.
    const groupId = groupOfKey.get(tail)
    const rate = groupId === undefined ? '' : groupRateLabel(groupId, groups)
    for (const modelId of listed) {
      ids.add(modelId)
      if (rate !== '') {
        const rates = ratesByModel.get(modelId) ?? []
        if (!rates.includes(rate)) rates.push(rate)
        ratesByModel.set(modelId, rates)
      }
      const tails = tailsByModel.get(modelId) ?? []
      if (!tails.includes(tail)) tails.push(tail)
      tailsByModel.set(modelId, tails)
    }
  }
  const answered = new Set<string>()
  const failed = new Set<string>()
  for (const key of keys) {
    const listed = await listModelIdsForKey(key)
    if (listed === null) {
      failed.add(key)
      continue
    }
    answered.add(key)
    record(key, listed)
  }
  /**
   * ONE RETRY, FOR THE KEYS THAT FAILED — the fix for "bound a key, got no models".
   *
   * A group's lane is built from its key's listing, so a listing that failed
   * leaves that group with no roster at all: the card draws its heading from the
   * vendor's key list, finds nothing under it, and prints "还没有同步到模型名册".
   * Previously the only way out was a round that happened to run later — and for
   * a group whose siblings already had a roster, nothing ever ran one.
   *
   * Retrying here, once, is the cheapest honest repair: the failures that matter
   * are transient by nature, and a key that still fails keeps its group in
   * `failedGroups`, so the previous roster is unioned rather than replaced. No
   * timer, no scheduled round — one extra pass, only when something failed.
   */
  if (failed.size > 0) {
    await new Promise<void>((resolve) => { setTimeout(resolve, APIXD_MODELS_RETRY_MS) })
    for (const key of [...failed]) {
      const listed = await listModelIdsForKey(key)
      if (listed === null) continue
      failed.delete(key)
      answered.add(key)
      record(key, listed)
    }
  }
  for (const key of failed) {
    const groupKey = groupOf.get(key)
    if (groupKey !== undefined) failedGroups.add(groupKey)
  }
  if (answered.size === 0) return
  /**
   * A PARTIAL round must not prune.
   *
   * `answered === 0` already returns above, so "every key failed" keeps the
   * previous roster. This is the middle case: some keys answered, some did not.
   * Taking only the answering keys' union would silently RETRACT the models
   * served exclusively by a key that just got a 502 or a timeout — they leave
   * the picker on a round that proved nothing about them, and only come back
   * when that key happens to answer next time.
   *
   * So a partial round is additive: the new ids are unioned onto what is already
   * published, and the stored label / key tails are kept for every id this round
   * did not re-describe. A FULL round stays authoritative and replaces, which is
   * what makes a deleted key's models disappear.
   */
  const partial = answered.size < keys.length
  const previousIds = setting.discovered ?? []
  const ordered = partial ? [...new Set([...previousIds, ...ids])] : [...ids]
  const modelLabels: Record<string, string> = {}
  const modelKeys: Record<string, string[]> = {}
  for (const modelId of ordered) {
    const rates = ratesByModel.get(modelId)
    const name = registryModelLabel(modelId)
    // A label is written even when no rate is known: the pretty name is the
    // whole point, and `· x?` would be a wrong claim where the bare name is not.
    const declaredLabel = setting.modelLabels?.[modelId]
    const keptLabel = typeof declaredLabel === 'string' ? declaredLabel.trim() : ''
    if (rates === undefined || rates.length === 0) {
      // Retained from the previous round, or listed by a group with no rate:
      // the stored label is the only one that can still be true.
      modelLabels[modelId] = partial && keptLabel !== '' ? keptLabel : name
    } else {
      modelLabels[modelId] = `${name} · ${rates.join(' / ')}`
    }
    const tails = tailsByModel.get(modelId)
    const keptTails = partial ? setting.modelKeys?.[modelId] : undefined
    const merged = tails ?? keptTails
    // An id nobody described cannot claim a key; it is dropped rather than
    // stored as an empty list the picker would read as "served by nobody".
    if (merged !== undefined && merged.length > 0) modelKeys[modelId] = [...merged]
  }
  /**
   * One roster per selling group, published alongside the union.
   *
   * A group is a lane now, so its roster follows the same two rules the union
   * does: a group whose keys all answered is replaced (that is how a deleted
   * key's models leave), and a group with a failed key is unioned onto what it
   * had (a 502 proved nothing about that group's other models either). A group
   * with no bound key any more is dropped outright — its lane must disappear.
   */
  const previousGroups = setting.groupModels ?? {}
  const groupModels: Record<string, string[]> = {}
  const groupKeysOut: Record<string, string[]> = {}
  const groupLabelsOut: Record<string, Record<string, string>> = {}
  const groupNamesOut: Record<string, string> = { ...setting.groupNames }
  const catalogName = new Map(groups.map(group => [String(group.id), group.name]))
  for (const groupKey of new Set([...boundGroups, ...answeredGroups])) {
    const fresh = groupRoster.get(groupKey)
    const previously = [...(previousGroups[groupKey] ?? [])]
    const roster = fresh === undefined
      ? previously
      : failedGroups.has(groupKey) ? [...new Set([...previously, ...fresh])] : [...fresh]
    if (roster.length === 0) continue
    groupModels[groupKey] = roster
    const freshTails = groupTails.get(groupKey)
    const keptTails = setting.groupKeys?.[groupKey] ?? []
    const tails = freshTails === undefined || freshTails.size === 0 ? [...keptTails] : [...freshTails]
    if (tails.length > 0) groupKeysOut[groupKey] = tails
    const name = catalogName.get(groupKey) ?? setting.groupNames?.[groupKey] ?? ''
    if (name.trim() !== '') groupNamesOut[groupKey] = name.trim()
    // The rate is a property of the group, which is why each lane labels its own
    // rows: `#91` prints the bare name (it costs daily points, not ¥) while `#92`
    // prints `· x0.09`. `groupRateLabel` already owns that rule.
    const numeric = Number.parseInt(groupKey, 10)
    const rate = Number.isSafeInteger(numeric) ? groupRateLabel(numeric, groups) : ''
    const previousLabels = setting.groupLabels?.[groupKey] ?? {}
    const labels: Record<string, string> = {}
    for (const modelId of roster) {
      const pretty = registryModelLabel(modelId)
      const described = fresh !== undefined && fresh.has(modelId)
      const next = rate === '' ? pretty : `${pretty} · ${rate}`
      labels[modelId] = described ? next : previousLabels[modelId] ?? next
    }
    groupLabelsOut[groupKey] = labels
  }
  await updateProviderSetting('apixd', {
    discovered: ordered,
    modelLabels,
    modelKeys,
    groupModels,
    groupKeys: groupKeysOut,
    groupLabels: groupLabelsOut,
    groupNames: groupNamesOut,
  })
  notifyBindingChanged()
}

/**
 * Coalesce concurrent sync rounds into one.
 *
 * Two callers legitimately ask at the same moment: the adopt path publishes as
 * the key lands, and the card repairs an empty group the instant it is expanded.
 * Letting both run would spend two rounds of upstream listings for one answer,
 * and the second would write from a disk state the first is still replacing. A
 * caller arriving mid-round waits for that round instead of starting another.
 */
let apixdSyncInFlight: Promise<void> | undefined
export function syncApixdModels(): Promise<void> {
  if (apixdSyncInFlight !== undefined) return apixdSyncInFlight
  const run: Promise<void> = runApixdModelSync().finally(() => {
    if (apixdSyncInFlight === run) apixdSyncInFlight = undefined
  })
  apixdSyncInFlight = run
  return run
}

/**
 * Whether the published roster has never been filled in for the keys on disk.
 *
 * The one case `syncApixdModels` cannot reach on its own: a user who bound keys
 * BEFORE this version existed never creates or deletes one afterwards, so
 * nothing would ever ask the vendor and the picker would keep showing the
 * registry's seeds. Startup calls this and refreshes once; every later change
 * comes from the adoption/removal paths, so no timer is needed.
 *
 * TWO SHAPES COUNT AS STALE, and the second one is the upgrade this exists for.
 * The obvious one is "bound a key, never listed" (`discovered` empty). The other
 * is a roster published BEFORE the per-group split: it has `discovered` — so the
 * old check called it done — but no `groupModels`, which left every group lane
 * unregistered and the card stuck on the anonymous `未分组` fallback forever.
 * Anything that can publish groups clears both, so "no groups" is the honest
 * read of "the file predates the split, or the last round never landed".
 */
export function apixdModelsStale(): boolean {
  const setting = readAggregateSettingsSync().providers?.['apixd']
  if (setting === undefined) return false
  if (providerApiKeys(setting).length === 0) return false
  return Object.keys(setting.groupModels ?? {}).length === 0
}

/**
 * The card's "编辑模型" list: every id the bound keys serve, plus the OFF set.
 *
 * READ FROM `aggregate.json`, not from the vendor: the roster was published by
 * the last sync round, and this card is showing what the PICKER is serving right
 * now. Asking upstream here would let the card and the picker disagree whenever
 * a listing round failed.
 *
 * `disabled` is intersected with the roster on the way out, so a stale id left
 * behind by a deleted key cannot make the count read `7/8` on a list of six.
 *
 * The GROUP half is what the card actually draws. Two groups sell the same
 * twelve ids, so a flat list cannot say which copy the user switched off, nor
 * which copy a picker heading will charge for — both questions are answered per
 * group here, and the flat `models` / `disabled` pair stays as the union view.
 */
export function readApixdModelSelection(): ApixdModelSelection {
  const setting = readAggregateSettingsSync().providers?.['apixd']
  const off = new Set([...new Set((setting?.disabledModels ?? []).map(id => id.trim()))].filter(id => id !== ''))
  const unionLabel = (id: string): string => {
    const label = setting?.modelLabels?.[id]
    return typeof label === 'string' && label.trim() !== '' ? label.trim() : registryModelLabel(id)
  }
  const models = (setting?.discovered ?? []).map(id => ({
    id,
    label: unionLabel(id),
    // A bare entry still switches the id off everywhere — the spelling older
    // installs wrote, and the only one a pre-split roster can understand.
    enabled: !off.has(id),
    key: id,
  }))
  const known = new Set(models.map(model => model.id))
  const groupEntries = Object.entries(setting?.groupModels ?? {})
    .map(([key, roster]) => ({ key, id: Number.parseInt(key, 10), roster }))
    .filter(entry => Number.isSafeInteger(entry.id) && entry.roster.length > 0)
    .sort((left, right) => left.id - right.id)
  const groups = groupEntries.map(entry => ({
    id: entry.id,
    name: setting?.groupNames?.[entry.key] ?? '',
    models: entry.roster.map(modelId => {
      const scoped = `${entry.key}:${modelId}`
      const label = setting?.groupLabels?.[entry.key]?.[modelId]
      return {
        id: modelId,
        label: typeof label === 'string' && label.trim() !== '' ? label.trim() : registryModelLabel(modelId),
        // Either spelling switches it off: the group-scoped one is what this card
        // writes, the bare one is what an older install left behind.
        enabled: !off.has(scoped) && !off.has(modelId),
        key: scoped,
      }
    }),
  }))
  // Pre-split installs have no group map; one anonymous group keeps the card
  // usable instead of hiding the roster it can still see.
  const visibleGroups = groups.length > 0
    ? groups
    : models.length === 0 ? [] : [{ id: 0, name: '', models }]
  const disabled = [...off].filter(id => known.has(id) || groupEntries.some(entry => id.startsWith(`${entry.key}:`)))
  return {
    models,
    disabled,
    groups: visibleGroups,
    unbound: setting === undefined || providerApiKeys(setting).length === 0,
  }
}

/**
 * Store the ids the user switched OFF in the card's "编辑模型" list.
 *
 * KEPT ON DISK, NOT IN THE ROSTER. `discovered` is what the vendor answered and
 * is rewritten by every sync; this is the user's own choice and must survive
 * those rewrites, which is the whole reason it is a separate field. A sync that
 * comes back with a new model therefore leaves the OFF set alone and the new
 * model simply appears enabled — what someone who just bound a key for a new
 * group is asking to see.
 *
 * Entries are intersected with the current roster and stored in roster order: an
 * id the keys do not serve can never be "switched off" into a state nothing can
 * act on, and the file does not churn between two saves of the same set.
 *
 * TWO SPELLINGS, ONE STORE. `"91:deepseek-v4.1-flash"` switches the model off in
 * that group only — what the per-group card writes, and the only spelling that
 * can express "keep the free copy, drop the paid one". A bare
 * `"deepseek-v4.1-flash"` still means "off everywhere", which is what a
 * pre-split install left on disk and cannot be told apart from a deliberate
 * global choice, so it keeps working.
 */
export async function saveApixdDisabledModels(ids: readonly string[]): Promise<string[]> {
  const setting = readAggregateSettingsSync().providers?.['apixd']
  if (setting === undefined) return []
  const requested = new Set(ids.map(id => id.trim()).filter(id => id !== ''))
  const union = setting.discovered ?? []
  const groups = Object.entries(setting.groupModels ?? {})
    .filter(([, roster]) => roster.length > 0)
    .sort(([left], [right]) => (Number.parseInt(left, 10) || 0) - (Number.parseInt(right, 10) || 0))
  const disabled: string[] = []
  for (const [key, roster] of groups) {
    for (const modelId of roster) {
      const scoped = `${key}:${modelId}`
      if (requested.has(scoped)) disabled.push(scoped)
    }
  }
  for (const modelId of union) {
    if (requested.has(modelId)) disabled.push(modelId)
  }
  await updateProviderSetting('apixd', { disabledModels: disabled })
  // The picker is rebuilt from `aggregate.json`, so the new OFF set has to reach
  // the host the same way a new key does — otherwise "编辑模型" would appear to
  // do nothing until the next restart.
  notifyBindingChanged()
  return [...disabled]
}

/**
 * Drop locally bound keys that cannot belong to the session on disk.
 *
 * Runs wherever the evidence appears: after a sign-in, after a manually pasted
 * cookie, and on the card's own snapshot read (which already fetched both the
 * member id and the account's key list, so it costs no extra upstream call).
 *
 * TWO WITNESSES, IN THIS ORDER
 *
 *  1. The owner stamp against the session's member id. Two known, unequal ids
 *     are proof: the keys belong to somebody else.
 *  2. When either id is unknown — a binding written before stamps existed, or a
 *     session whose owner has not been resolved — the account's own upstream key
 *     list decides. Keys whose tails match no row there are not this account's.
 *
 * A failed upstream read proves nothing, so it never destroys a credential:
 * "cannot tell" keeps the binding and the next read asks again.
 *
 * Returns what it did, so the caller can say it out loud instead of deleting
 * part of a user's configuration silently.
 */
export async function reconcileKeyOwnership(
  upstreamKeys?: readonly ApixdKey[],
): Promise<'kept' | 'cleared'> {
  const setting = readAggregateSettingsSync().providers?.['apixd']
  const keys = setting === undefined ? [] : providerApiKeys(setting)
  if (keys.length === 0) return 'kept'
  const owner = parseOwnerMemberId(setting?.ownerMemberId)
  const settings = readApixdSettingsSync()
  const memberId = settings.memberId
  if (owner > 0 && memberId > 0) {
    if (owner === memberId) return 'kept'
    await dropBoundKeys()
    return 'cleared'
  }
  const session = settings.session.trim()
  if (session === '') return 'kept'
  let rows = upstreamKeys
  if (rows === undefined) {
    try {
      rows = await readKeys(session)
    } catch {
      return 'kept'
    }
  }
  const tails = rows
    .map(row => row.suffix.trim().toLowerCase())
    .filter(suffix => suffix !== '')
  const belongs = tails.some(suffix => keys.some(key => key.toLowerCase().endsWith(suffix)))
  if (belongs) return 'kept'
  await dropBoundKeys()
  return 'cleared'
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
  /**
   * The one write this read performs.
   *
   * It is here because this is where both halves of the ownership question
   * arrive in a single round: `/bootstrap` names the account, `/keys` lists what
   * that account actually holds. Checking anywhere else means either an extra
   * upstream call or a stale keys file surviving until someone opens the right
   * page — which is how a signed-out account's key kept serving traffic.
   */
  if (memberId > 0) await rememberApixdMember(memberId)
  const ownership = await reconcileKeyOwnership(
    keys.status === 'fulfilled' ? keys.value : undefined,
  )
  return {
    configured: true,
    bootstrap: bootstrap.status === 'fulfilled' ? bootstrap.value : null,
    stats: stats.status === 'fulfilled' ? stats.value : null,
    rewards: rewards.status === 'fulfilled' ? rewards.value : null,
    // A cleared binding is gone from disk, so the list this round fetched no
    // longer describes what is bound here — show nothing rather than keys this
    // machine has just refused to keep.
    keys: ownership === 'cleared' ? [] : keys.status === 'fulfilled' ? keys.value : [],
    ...(ownership === 'cleared'
      ? { error: '检测到不属于当前 apixd 账号的本地 Key，已清除绑定（本插件只支持单账号）' }
      : message === undefined ? {} : { error: message }),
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
