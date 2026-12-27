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
        ? { enabled: false, ownerMemberId: '', discovered: [], modelLabels: {}, modelKeys: {} }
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
 * a roster the user can actually use. A round that answered with an empty
 * listing is authoritative and does clear it.
 */
export async function syncApixdModels(): Promise<void> {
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
  let answered = 0
  for (const key of keys) {
    const listed = await listModelIdsForKey(key)
    if (listed === null) continue
    answered += 1
    const tail = keyTail(key)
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
  if (answered === 0) return
  const modelLabels: Record<string, string> = {}
  for (const modelId of ids) {
    const rates = ratesByModel.get(modelId) ?? []
    const name = registryModelLabel(modelId)
    // A label is written even when no rate is known: the pretty name is the
    // whole point, and `· x?` would be a wrong claim where the bare name is not.
    modelLabels[modelId] = rates.length === 0 ? name : `${name} · ${rates.join(' / ')}`
  }
  const modelKeys: Record<string, string[]> = {}
  for (const [modelId, tails] of tailsByModel) modelKeys[modelId] = tails
  await updateProviderSetting('apixd', {
    discovered: [...ids],
    modelLabels,
    modelKeys,
  })
  notifyBindingChanged()
}

/**
 * Whether the published roster has never been filled in for the keys on disk.
 *
 * The one case `syncApixdModels` cannot reach on its own: a user who bound keys
 * BEFORE this version existed never creates or deletes one afterwards, so
 * nothing would ever ask the vendor and the picker would keep showing the
 * registry's seeds. Startup calls this and refreshes once; every later change
 * comes from the adoption/removal paths, so no timer is needed.
 */
export function apixdModelsStale(): boolean {
  const setting = readAggregateSettingsSync().providers?.['apixd']
  if (setting === undefined) return false
  if (providerApiKeys(setting).length === 0) return false
  return (setting.discovered?.length ?? 0) === 0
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
