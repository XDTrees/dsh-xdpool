/**
 * XD apixd（apixd.top）的常量、形状与纯函数。
 *
 * WHY THIS MODULE HAS NO IMPORTS
 *
 * The card runs in the BROWSER and the portal adapter runs in the Host, and
 * both need the same links, the same route names and the same field mapping.
 * Keeping them here — with no `node:` import anywhere — is what lets the client
 * bundle import it without dragging `node:fs` in (a bundle containing `node:fs`
 * does not load at all; that is how the plugin entry once vanished).
 *
 * The vendor's own links are declared here ONCE so that a change of domain,
 * promo code or portal route is one edit, not a hunt through JSX.
 *
 * @module dsh-xdpool/apixd
 */

/** Vendor home page. Every "console / top up / manage" link points here. */
export const APIXD_SITE = 'https://apixd.top'
/** Sign-up link, carrying this pool's promo code. */
export const APIXD_SIGNUP_URL = 'https://apixd.top/sign-up?promo=XDPOOL'
/** Daily welfare / check-in page. Opening it is the user's own click. */
export const APIXD_REWARDS_URL = 'https://apixd.top/rewards'
/**
 * Inference base URL. Inference is deliberately decoupled from the portal
 * session: a request carries the user's own `sk-…` key and nothing else.
 */
export const APIXD_INFERENCE_BASE = 'https://api.apixd.top/v1'
/**
 * The welfare group whose free domestic quota the card reads (`group91`).
 *
 * It is pinned here because the PUBLIC catalog does not always list it: the
 * group exists for every signed-in member, yet a catalog read can come back
 * with 33 of the 34 groups and no #91. Anything that keys off the group id —
 * the card's fallback name, the roster's rate label — therefore has to know the
 * number without asking the catalog for it.
 */
export const APIXD_FREE_GROUP_ID = 91
/**
 * The provider id `xd apixd` is registered under inside `aggregate.json`.
 *
 * Distinct from the DSH provider ROUTE (`XDPOOL_APIXD_PROVIDER`) on purpose:
 * this one names a vendor in the settings document and is the prefix of every
 * composite model id (`apixd/deepseek-v4.1-flash-1214`), which is what the
 * loopback shim parses. Changing the route must NOT change this.
 */
export const APIXD_PROVIDER_ID = 'apixd'

/**
 * Our own route prefix for the portal adapter.
 *
 * The vendor's portal lives at the same prefix on ITS origin; this constant
 * names the prefix on OUR origin (the Host's web server). Renaming it — because
 * another plugin claimed the path, say — is this one line plus the client's,
 * which imports it from here.
 */
export const APIXD_PORTAL_PREFIX = '/portal-api'
export const APIXD_BOOTSTRAP_PATH = `${APIXD_PORTAL_PREFIX}/bootstrap`
export const APIXD_STATS_PATH = `${APIXD_PORTAL_PREFIX}/stats`
export const APIXD_REWARDS_PATH = `${APIXD_PORTAL_PREFIX}/rewards`
export const APIXD_CATALOG_PATH = `${APIXD_PORTAL_PREFIX}/catalog`
export const APIXD_KEYS_PATH = `${APIXD_PORTAL_PREFIX}/keys`
export const APIXD_KEYS_TEST_PATH = `${APIXD_PORTAL_PREFIX}/keys/test`
export const APIXD_SESSION_PATH = `${APIXD_PORTAL_PREFIX}/session`
/**
 * The vendor's line-status feed (`/portal-api/route-metrics`).
 *
 * Public: the board fetches it with `credentials: 'omit'`, so one signed-out
 * GET answers for every group and no session ever touches this route.
 */
export const APIXD_ROUTE_METRICS_PATH = `${APIXD_PORTAL_PREFIX}/route-metrics`
/**
 * The card's model roster: `GET` answers what the bound keys serve plus the ids
 * the user switched OFF, `POST` writes that OFF set back.
 *
 * A route rather than a field on `/bootstrap` because it is the only half of the
 * card that outlives the session's own read: `bootstrap` answers ¥ and quota,
 * this answers which rows the picker should offer. It also keeps every write of
 * `disabledModels` in one place, which is what makes "sync must not undo the
 * user's ticks" checkable.
 */
export const APIXD_MODELS_PATH = `${APIXD_PORTAL_PREFIX}/models`
/**
 * Our own one-click sign-in route: `POST` opens a browser window and reads the
 * session back, `GET` reports progress, `DELETE` cancels and closes it.
 */
export const APIXD_LOGIN_PATH = `${APIXD_PORTAL_PREFIX}/login`

/**
 * How long a catalog read is reused before the adapter asks again.
 *
 * The catalog is 34 groups with per-model price tables — tens of kilobytes that
 * change when the operator re-tunes prices, i.e. rarely. 20 minutes keeps the
 * picker honest without hammering a page that costs the operator bandwidth.
 */
export const APIXD_CATALOG_TTL_MS = 20 * 60 * 1000

/**
 * How long one line-status read is reused.
 *
 * 90 seconds sits inside the 60–120s window the card promises: two tabs opening
 * together cost the operator one request, while a refresh still shows last
 * minute's numbers. Nothing polls this on a timer.
 */
export const APIXD_ROUTES_TTL_MS = 90 * 1000

/** One price interval of one model, as the catalog reports it. */
export interface ApixdPriceTier {
  minTokens: number
  maxTokens: number
  label: string
  inputPrice: number
  outputPrice: number
  perRequestPrice: number
}
/** One model inside a group. */
export interface ApixdCatalogModel {
  name: string
  platform: string
  /** `per-token`, `per-request`, … as the vendor spells it. */
  billingMode: string
  tiers: ApixdPriceTier[]
}
/** One purchasable group (the unit a key is bound to). */
export interface ApixdCatalogGroup {
  id: number
  name: string
  platform: string
  /** `0.09` means 9% of list price. */
  rateMultiplier: number
  /** `subscription` / `pay-as-you-go` — shown as a chip. */
  subscriptionType: string
  exclusive: boolean
  /** Operator's own one-paragraph pitch; carries the rate-limit hints. */
  intro: string
  tag: string
  models: ApixdCatalogModel[]
}
/** Wallet / concurrency half of the account card. */
export interface ApixdBootstrap {
  memberId: number
  /** Wallet balance in ¥. */
  balance: number
  frozenBalance: number
  concurrency: number
  rpmLimit: number
  status: string
  /** ¥ per USD, as the vendor quotes it. */
  fx: number
  fxKind: string
  siteName: string
  apiBaseUrl: string
  features: Record<string, boolean>
}
/** Usage half of the account card. */
export interface ApixdTrendPoint {
  /** `YYYY-MM-DD` as the portal reports it. */
  date: string
  requests: number
  tokens: number
  cost: number
}

export interface ApixdStats {
  requests: number
  tokens: number
  cacheReadTokens: number
  todayRequests: number
  todayTokens: number
  todayCacheReadTokens: number
  todayActualCost: number
  todayFreePoints: number
  totalFreePoints: number
  /** Per-day series from `report.trend`; empty when the portal omits it. */
  trend: ApixdTrendPoint[]
  /** `report.end` (`YYYY-MM-DD`): the last day of the portal's own window. */
  trendEnd: string
  days: number
}
/** Free-points block: the daily allowance, the streak, the reset clock. */
export interface ApixdRewards {
  remaining: number
  dailyCap: number
  active: boolean
  expiresAt: string
  streakCurrent: number
  streakTotal: number
  /**
   * The seven-day check-in ladder: points awarded on day 1 … day 7.
   *
   * This is `streak.ladder` from the portal — the same numbers the vendor's own
   * page shows. It is NOT `tiers` (those are the long-run membership tiers) and
   * it is always padded/truncated to exactly seven entries.
   */
  ladder: number[]
  checkedToday: boolean
  nextResetAt: string
  tiers: { tier: string; name: string; threshold: number; cashMultiplier: number; status: string }[]
}
/** One key, already redacted: the plaintext never leaves the Host. */
export interface ApixdKey {
  id: number
  name: string
  groupId: number
  status: string
  quota: number
  quotaUsed: number
  currentConcurrency: number
  walletFallback: boolean
  /** Last four characters, as the vendor reports them. */
  suffix: string
  todayFreePoints: number
  totalFreePoints: number
}
/** Result of the operator-side connectivity probe. */
export interface ApixdKeyTest {
  ok: boolean
  mode: string
  latencyMs: number
  modelsCount: number
  model: string
  message: string
  warn: boolean
}
/**
 * One model's liveness probe on one selling group's own key.
 *
 * Lives here, not in the portal module, because the CARD renders it: the portal
 * module imports `node:fs` and can never be pulled into the browser bundle, so
 * this shape has to be reachable from a module with no `node:` import at all.
 * `message` is built by the Host and never carries the key.
 */
export interface ApixdModelTest {
  ok: boolean
  latencyMs: number
  model: string
  message: string
}
/**
 * The vendor's four line states.
 *
 * Thresholds are theirs (`route-board` colours ≥99% green, ≥95% amber, below
 * that red, and an empty bucket grey), and `empty` deliberately means "no calls
 * in that hour", not "broken" — the board says the same in its own legend.
 */
export type ApixdRouteHealth = 'ok' | 'warn' | 'low' | 'empty'
/**
 * Where the one-click sign-in stands.
 *
 * `closed` covers both "the user shut the window" and "the user cancelled";
 * neither is an error, so the card says so instead of showing a failure.
 */
export type ApixdLoginState = 'idle' | 'launching' | 'waiting' | 'ok' | 'closed' | 'timeout' | 'error'
/** One status poll of the sign-in window. Never carries a credential. */
export interface ApixdLoginStatus {
  state: ApixdLoginState
  /** One short line for the card; contains no cookie and no response body. */
  message: string
  startedAt: number
}
/** One hour of one group, in the strip's left-to-right (oldest → newest) order. */
export interface ApixdRouteHour {
  /** Epoch ms of the hour this bucket ends at; used for the hover label only. */
  at: number
  calls: number
  ok: number
  state: ApixdRouteHealth
}
/** 24h line health for one group, already aggregated across its models. */
export interface ApixdRouteStatus {
  groupId: number
  calls: number
  ok: number
  /** Success share in percent (0–100, two decimals); `null` when no calls. */
  availability: number | null
  /** Time to first token in ms, from the best-sampled model; `null` when none. */
  ttftMs: number | null
  hours: ApixdRouteHour[]
  state: ApixdRouteHealth
}
/** What the account card needs in one document. */
export interface ApixdAccountSnapshot {
  /** `false` when no session credential is configured yet. */
  configured: boolean
  bootstrap: ApixdBootstrap | null
  stats: ApixdStats | null
  rewards: ApixdRewards | null
  keys: ApixdKey[]
  /** Why the last read failed, already credential-free. */
  error?: string
}
/**
 * One row of the card's "编辑模型" list.
 *
 * `id` is what a request is built from, unchanged; `label` is what the picker
 * prints (the pretty name plus a paid rate when the group has one). The two are
 * kept apart here for the same reason they are apart in `modelLabels`: the card
 * must never hand back a label where the wire expects an id.
 */
export interface ApixdModelChoice {
  id: string
  label: string
  /** `false` when this row is switched off (in this group, or everywhere). */
  enabled: boolean
  /**
   * What the card sends back when this row is toggled: `"91:deepseek-v4.1-flash"`
   * for a group-scoped row, or the bare id when the install predates groups.
   *
   * Storage spelling only. `id` is what a request is built from and never moves.
   */
  key: string
}
/** One bound selling group, as the card's "编辑模型" list draws it. */
export interface ApixdModelGroup {
  /** Vendor group id (`91`, `92`, …); `0` for a pre-split install with no groups. */
  id: number
  /** The operator's own name, e.g. `国模 · 新人免费体验`. */
  name: string
  models: ApixdModelChoice[]
}
/** What `/portal-api/models` answers: the roster, and which ids are switched OFF. */
export interface ApixdModelSelection {
  /** Every id the bound keys serve, in the published order (the union view). */
  models: ApixdModelChoice[]
  /** The entries the user switched OFF, exactly as stored (`gid:model` or bare). */
  disabled: string[]
  /**
   * The same roster split per selling group.
   *
   * This is the list the card renders: `#91` and `#92` sell the SAME twelve ids,
   * so a single flat list could not say which of them the user just switched off
   * — or which one a picker heading will charge for.
   */
  groups: ApixdModelGroup[]
  /** `true` when no key is bound, so the card can say why the list is empty. */
  unbound: boolean
}

/** Read a finite number, or `fallback`. */
function num(value: unknown, fallback = 0): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}
/** Read a non-empty string, or ''. */
function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}
/** Read a record, or `{}`. */
function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
/** Read an array, or `[]`. */
function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/**
 * The vendor wraps every portal answer in `{ data }`. Accept both the wrapper
 * and a bare payload: the operator's portal has already changed shape once, and
 * an unwrapping bug reads as "everything is zero", which is worse than a
 * visible failure.
 */
export function unwrapData(raw: unknown): unknown {
  const body = record(raw)
  return 'data' in body ? body['data'] : raw
}

export function normalizeBootstrap(raw: unknown): ApixdBootstrap {
  const data = record(unwrapData(raw))
  const member = record(data['member'])
  const site = record(data['site'])
  const features: Record<string, boolean> = {}
  for (const [key, value] of Object.entries(record(data['features']))) {
    if (typeof value === 'boolean') features[key] = value
  }
  return {
    memberId: num(member['id']),
    balance: num(member['balance']),
    frozenBalance: num(member['frozen_balance']),
    concurrency: num(member['concurrency']),
    rpmLimit: num(member['rpm_limit']),
    status: text(member['status']),
    fx: num(data['fx']),
    fxKind: text(data['fxKind']),
    siteName: text(site['site_name']),
    apiBaseUrl: text(site['api_base_url']) || APIXD_INFERENCE_BASE,
    features,
  }
}

export function normalizeStats(raw: unknown, days: number): ApixdStats {
  const data = record(unwrapData(raw))
  // `report.trend` is the only per-day series the portal sends. It carries
  // days that actually had traffic, so it can be shorter than `days`.
  const report = record(data['report'])
  return {
    requests: num(data['total_requests']),
    tokens: num(data['total_tokens']),
    cacheReadTokens: num(data['total_cache_read_tokens']),
    todayRequests: num(data['today_requests']),
    todayTokens: num(data['today_tokens']),
    todayCacheReadTokens: num(data['today_cache_read_tokens']),
    todayActualCost: num(data['today_actual_cost']),
    todayFreePoints: num(data['today_free_points']),
    totalFreePoints: num(data['total_free_points']),
    trend: list(report['trend']).map(entry => {
      const point = record(entry)
      return {
        date: text(point['date']),
        requests: num(point['requests']),
        tokens: num(point['total_tokens']) || num(point['tokens']),
        cost: num(point['actual_cost']) || num(point['cost']),
      }
    }),
    trendEnd: text(report['end']),
    days,
  }
}

export function normalizeRewards(raw: unknown): ApixdRewards {
  const data = record(unwrapData(raw))
  const group91 = record(data['group91'])
  const streak = record(data['streak'])
  const ladderRaw = list(streak['ladder']).map(entry => num(entry))
  // The card always draws seven days; a short ladder gets zero-padding rather
  // than silently shrinking to the streak length.
  const ladder = Array.from({ length: 7 }, (_unused, index) => ladderRaw[index] ?? 0)
  const tiers = list(data['tiers']).map(entry => {
    const tier = record(entry)
    return {
      tier: text(tier['tier']),
      name: text(tier['name']),
      threshold: num(tier['threshold']),
      cashMultiplier: num(tier['cash_mult']),
      status: text(tier['status']),
    }
  })
  return {
    remaining: num(group91['remaining']),
    dailyCap: num(group91['daily_cap']),
    active: group91['active'] === true,
    expiresAt: text(group91['expires_at']),
    streakCurrent: num(streak['current']),
    streakTotal: num(streak['total']),
    ladder,
    checkedToday: streak['checked_today'] === true,
    nextResetAt: text(data['next_reset_at']),
    tiers,
  }
}

export function normalizeCatalog(raw: unknown): ApixdCatalogGroup[] {
  const data = unwrapData(raw)
  const groups = Array.isArray(data) ? data : list(record(data)['groups'])
  const out: ApixdCatalogGroup[] = []
  for (const entry of groups) {
    const group = record(entry)
    const id = num(group['id'], -1)
    if (id < 0) continue
    const storefront = record(group['storefront'])
    const models: ApixdCatalogModel[] = []
    for (const modelEntry of list(group['models'])) {
      const model = record(modelEntry)
      const pricing = record(model['pricing'])
      const name = text(model['name'])
      if (name === '') continue
      const tiers = list(pricing['intervals']).map(tierEntry => {
        const tier = record(tierEntry)
        return {
          minTokens: num(tier['min_tokens']),
          maxTokens: num(tier['max_tokens']),
          label: text(tier['tier_label']),
          inputPrice: num(tier['input_price']),
          outputPrice: num(tier['output_price']),
          perRequestPrice: num(tier['per_request_price']),
        }
      })
      models.push({
        name,
        platform: text(model['platform']),
        billingMode: text(pricing['billing_mode']),
        tiers,
      })
    }
    out.push({
      id,
      name: text(group['name']) || `#${id}`,
      platform: text(group['platform']),
      rateMultiplier: num(group['rate_multiplier'], 1),
      subscriptionType: text(group['subscription_type']),
      exclusive: group['is_exclusive'] === true,
      intro: text(storefront['intro']),
      tag: text(storefront['tag']),
      models,
    })
  }
  out.sort((left, right) => left.rateMultiplier - right.rateMultiplier || left.id - right.id)
  return out
}

export function normalizeKeys(raw: unknown): ApixdKey[] {
  const data = record(unwrapData(raw))
  return list(data['items']).map(entry => {
    const key = record(entry)
    const usage = record(key['usage'])
    return {
      id: num(key['id'], -1),
      name: text(key['name']),
      groupId: num(key['group_id']),
      status: text(key['status']),
      quota: num(key['quota']),
      quotaUsed: num(key['quota_used']),
      currentConcurrency: num(key['current_concurrency']),
      walletFallback: key['wallet_fallback'] === true,
      suffix: text(key['suffix']),
      todayFreePoints: num(usage['today_free_points']),
      totalFreePoints: num(usage['total_free_points']),
    }
  }).filter(key => key.id >= 0)
}

export function normalizeKeyTest(raw: unknown): ApixdKeyTest {
  const data = record(unwrapData(raw))
  return {
    ok: data['ok'] === true,
    mode: text(data['mode']),
    latencyMs: num(data['latency_ms']),
    modelsCount: num(data['models_count']),
    model: text(data['model']),
    message: text(data['message']),
    warn: data['warn'] === true,
  }
}

/** One hour slot's state, using the vendor's own cut-offs. */
export function routeHealth(calls: number, ok: number): ApixdRouteHealth {
  if (calls <= 0) return 'empty'
  const ratio = ok / calls
  if (ratio >= 0.99) return 'ok'
  if (ratio >= 0.95) return 'warn'
  return 'low'
}

const ROUTE_HOUR_MS = 60 * 60 * 1000
const ROUTE_SLOTS = 24

/**
 * Turn `GET /portal-api/route-metrics` into one row per GROUP.
 *
 * WHAT THE UPSTREAM ACTUALLY SENDS
 *
 * `{ at, version, windowHours, stepMinutes, rows }` where each row is a
 * positional array `[groupId, modelName, calls, ok, ttftSamples, ttftMs,
 * speedSamples, speed, hours, detail]` — one row per (group, MODEL), so a group
 * with four models arrives four times. The site's own board aggregates those
 * with the same rules used here: sum the counters, union the hourly buckets,
 * and take the first-token figure from the model with the most samples instead
 * of averaging a mean (a 3-sample model must not outweigh a 300-sample one).
 *
 * `hours` is a sparse `[hourIndex, calls, ok]` list where index 0 is the LAST
 * hour, not midnight: the board renders it right-aligned ("越靠右越新"). This
 * function flips it into the strip's chronological order and fills the gaps, so
 * the client never has to reason about the vendor's indexing.
 */
export function normalizeRouteMetrics(raw: unknown): ApixdRouteStatus[] {
  const data = record(unwrapData(raw))
  const at = num(data['at'])
  const now = at > 0 ? at : Date.now()
  const end = Math.floor(now / ROUTE_HOUR_MS) * ROUTE_HOUR_MS
  interface Bucket { calls: number; ok: number }
  interface Group { calls: number; ok: number; ttft: number; ttftSamples: number; hours: Map<number, Bucket> }
  const byGroup = new Map<number, Group>()

  for (const entry of list(data['rows'])) {
    if (!Array.isArray(entry) || entry.length < 9) continue
    const groupId = num(entry[0])
    if (!Number.isSafeInteger(groupId) || groupId <= 0) continue
    const calls = Math.max(0, num(entry[2]))
    const ok = Math.min(calls, Math.max(0, num(entry[3])))
    const ttftSamples = Math.max(0, num(entry[4]))
    const ttft = num(entry[5])
    const group = byGroup.get(groupId) ?? { calls: 0, ok: 0, ttft: 0, ttftSamples: 0, hours: new Map<number, Bucket>() }
    group.calls += calls
    group.ok += ok
    if (ttftSamples > group.ttftSamples && ttft > 0) {
      group.ttft = ttft
      group.ttftSamples = ttftSamples
    }
    for (const bucketRaw of list(entry[8])) {
      if (!Array.isArray(bucketRaw) || bucketRaw.length < 3) continue
      const index = num(bucketRaw[0])
      if (!Number.isSafeInteger(index) || index < 0 || index >= ROUTE_SLOTS) continue
      const bucketCalls = Math.max(0, num(bucketRaw[1]))
      const bucketOk = Math.min(bucketCalls, Math.max(0, num(bucketRaw[2])))
      const bucket = group.hours.get(index) ?? { calls: 0, ok: 0 }
      bucket.calls += bucketCalls
      bucket.ok += bucketOk
      group.hours.set(index, bucket)
    }
    byGroup.set(groupId, group)
  }

  const out: ApixdRouteStatus[] = []
  for (const [groupId, group] of byGroup) {
    const hours: ApixdRouteHour[] = []
    for (let slot = ROUTE_SLOTS - 1; slot >= 0; slot -= 1) {
      const bucket = group.hours.get(slot)
      const calls = bucket?.calls ?? 0
      const ok = bucket?.ok ?? 0
      hours.push({ at: end - slot * ROUTE_HOUR_MS, calls, ok, state: routeHealth(calls, ok) })
    }
    out.push({
      groupId,
      calls: group.calls,
      ok: group.ok,
      availability: group.calls > 0 ? Math.floor((group.ok / group.calls) * 1e4) / 100 : null,
      ttftMs: group.ttftSamples > 0 && group.ttft > 0 ? group.ttft : null,
      hours,
      state: routeHealth(group.calls, group.ok),
    })
  }
  return out.sort((left, right) => left.groupId - right.groupId)
}

/** `¥12.34` — the wallet column, always two decimals. */
export function formatYuan(value: number): string {
  return `¥${value.toFixed(2)}`
}
/** `0.09×` — a rate multiplier with its multiplication sign. */
export function formatMultiplier(value: number): string {
  const digits = value >= 1 ? 2 : 3
  return `${value.toFixed(digits).replace(/0+$/, '').replace(/\.$/, '')}×`
}
/** `99.8%`, or `暂无调用` — never a fake `0%`, which would read as an outage. */
export function formatAvailability(value: number | null): string {
  if (value === null) return '暂无调用'
  return `${String(Number(value.toFixed(2)))}%`
}
/** `709 ms` / `1.24 s` / `—`; sub-second stays in ms so 0.71s vs 0.83s is visible. */
export function formatLatency(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return '—'
  return ms < 1000 ? `${String(Math.round(ms))} ms` : `${(ms / 1000).toFixed(2)} s`
}
/** `12-28 03:00` in Beijing time, for a bar's hover label. */
export function formatHourLabel(at: number): string {
  const date = new Date(at)
  if (!Number.isFinite(date.getTime())) return ''
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const pick = (type: string): string => parts.find(part => part.type === type)?.value ?? ''
  return `${pick('month')}-${pick('day')} ${pick('hour')}:00`
}

/**
 * Vendors whose brand casing is not title-case.
 *
 * Only the FIRST id segment needs this: `deepseek` → `DeepSeek`, `glm` → `GLM`.
 * Capitalising each segment would print `Glm-5.3-Flash`, which is not what the
 * vendor, the official channel or the operator call it.
 */
const VENDOR_CASE: Readonly<Record<string, string>> = {
  deepseek: 'DeepSeek',
  glm: 'GLM',
  kimi: 'Kimi',
  qwen: 'Qwen',
  minimax: 'MiniMax',
  claude: 'Claude',
  gemini: 'Gemini',
  llama: 'Llama',
  mistral: 'Mistral',
  grok: 'Grok',
  doubao: 'Doubao',
  ernie: 'Ernie',
  hunyuan: 'Hunyuan',
  moonshot: 'Moonshot',
  step: 'Step',
  mimo: 'MiMo',
}

/**
 * `deepseek-v4.1-flash-1214` → `DeepSeek-V4.1-Flash-1214`, the spelling the
 * official channels print.
 *
 * WHY A FORMATTER AND NOT ONLY A DICTIONARY
 *
 * The pool's own tables (`catalog.ts`, the pack's `MODEL_DISPLAY_NAMES`) map a
 * KNOWN id to a name, and fall back to the raw id otherwise. A gateway that
 * publishes dated rows (`…-1214`) or a newly added vendor row therefore showed
 * a bare lowercase id in the picker — which reads as "this plugin does not know
 * this model", not as a model name.
 *
 * Rules, in one line: split on `-`, brand-case the first segment, keep version
 * tokens (`v4.1`, `5.3`, `1214`) as they are with their dots, title-case the
 * rest, join with `-`.
 *
 * Returns the id UNCHANGED for anything it does not understand — a namespaced
 * id (`vendor:model`), a path, an id with spaces. A wrong guess would be worse
 * than the raw id: the picker's text is how a user matches a row to a bill.
 */
export function prettyModelName(modelId: string): string {
  const id = modelId.trim()
  if (id === '' || !/^[a-z0-9][a-z0-9.+_-]*$/u.test(id)) return id
  const parts = id.split('-').filter(part => part !== '')
  if (parts.length === 0) return id
  const out = parts.map((part, index) => {
    const brand = index === 0 ? VENDOR_CASE[part.toLowerCase()] : undefined
    // Capitalising is enough for the rest: a version or a date keeps its digits
    // and dots (`V4.1`, `5.3`, `1214`), and a word becomes `Flash` / `Pro`.
    return brand ?? part.charAt(0).toUpperCase() + part.slice(1)
  })
  return out.join('-')
}

/**
 * The card the group picker draws for the free domestic lane (`#91`).
 *
 * WHY IT IS SYNTHESISED RATHER THAN FETCHED
 *
 * `#91` exists for every signed-in member, but the PUBLIC catalog routinely
 * comes back with 33 of the 34 groups and no `#91` — the welfare lane is not
 * part of the storefront it publishes. Without this card the picker silently
 * omits the one group a new account is supposed to start with, and the only way
 * to reach it was to already have a key in it.
 *
 * `models` is empty on purpose: the vendor never lists that group's roster
 * publicly, and inventing names would put models in the picker that the group
 * may not carry. The card therefore shows a purpose line instead of a count.
 */
export const APIXD_FREE_GROUP_CARD: ApixdCatalogGroup = {
  id: APIXD_FREE_GROUP_ID,
  name: '免费国模积分 · 国模 · 新人免费体验',
  platform: 'openai',
  rateMultiplier: 1,
  subscriptionType: '',
  exclusive: false,
  intro: '当日积分优先，默认用完暂停；开启余额接续后按 #92 计费',
  tag: '免费',
  models: [],
}

/**
 * The group list the picker draws: the catalog, plus `#91` when it is missing.
 *
 * Appended through one function so "does the picker show the free lane" has a
 * single answer — a card added in the component would be invisible to every
 * other reader, and a catalog that DOES list the group must not get a second
 * copy of it.
 */
export function pickerGroups(groups: readonly ApixdCatalogGroup[]): ApixdCatalogGroup[] {
  if (groups.some(group => group.id === APIXD_FREE_GROUP_ID)) return [...groups]
  return [APIXD_FREE_GROUP_CARD, ...groups]
}
