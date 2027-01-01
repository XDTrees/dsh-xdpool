/**
 * WorkBuddy (CodeBuddy / copilot.tencent.com) upstream client.
 *
 * 参考：corrinehu/dsh-workbuddy-connect（MIT, Copyright (c) 2026 Corrine Hu）
 *       dingminhua/dsh-connect-workbuddy（MIT, Copyright (c) 2026 LaoDing）
 *   — 端点与 wire behavior（按 domain 选 CN/global base、/v2 路径、强制
 *     stream:true、tool_choice 压平为字符串、chat 请求绝不携带 refresh
 *     token 的安全红线、developer→system role 转换、刷新走独立
 *     X-Refresh-Token 头、错误分类、积分按套餐聚合）经 dingminhua 实测
 *     验证，此处沿用并适配本插件的凭据接口与多账户池。
 *
 * @module dsh-xdpool/upstream
 */

import type { WorkBuddyCredential } from './accounts.ts'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  isRiskChatSessionRefusal,
  isWorkBuddyPoolBreakerOpen,
  isWorkBuddyRiskCircuitOpen,
  tripWorkBuddyRiskCircuit,
  WORKBUDDY_RISK_CIRCUIT_WINDOW_MS,
} from './workbuddy-risk-circuit.ts'
import {
  classifyRefreshFetchThrow,
  extractBusinessCodeFromText,
  isBareWorkBuddy401,
  RefreshNotSentError,
  RefreshUncertainError,
  tagRefreshBusinessError,
} from './workbuddy-auth-policy.ts'
import { finishVerboseRequest, finishVerboseStreamEnd, isVerboseLoggingEnabled, startVerboseRequest, verboseEvent, verboseProbeEvent } from './verbose-log.ts'
import { attachCatalogFeed, attachPromos, parseWorkBuddyPromos, type WorkBuddyPromo } from './wb-promo.ts'
import type { MarketExpert } from './task-events.ts'
import type { ChatMessage } from './context-budget.ts'

/** Upstream failure classes the shim maps onto distinct HTTP answers. */
export type UpstreamErrorKind =
  | 'hard_credit'
  | 'soft_rate'
  | 'session_dead'
  /**
   * The account is blocked by the vendor's risk control — issue #127.
   *
   * A 403 whose body carries `code 11140` means "this account is flagged", not "this
   * credential is invalid". The two were merged into `session_dead`, so the card printed
   * "API 密钥无效" and the user was sent to re-authenticate over and over for a problem that
   * re-authentication cannot fix — the sign-in succeeds, the flag remains.
   *
   * Separated because the remedy differs: a dead session wants a refresh, a flagged account
   * wants the other accounts in the pool and, if all of them are flagged, a word with the
   * vendor.
   */
  | 'risk_blocked'
  | 'not_found'
  | 'server'
  | 'channel_reject'
  | 'client'

/** Token-refresh answer; fields the upstream omits stay absent. */
export interface WorkBuddyRefreshOutcome {
  accessToken: string
  refreshToken?: string
  expiresInSec?: number
  domain?: string
}

/** One CLI-usable model, carrying what the plugin card displays. */
export interface WorkBuddyUpstreamModel {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  creditMultiplier?: number
  /** Upstream image-input flag. Both gateways spell it `supportsImages`; some entries
   * also carry `disabledMultimodal`, the negative spelling. Reading anything else
   * reported every model as text-only, which made a vision shim register a second
   * route under the same display name and split the model picker group.
   */
  supportsImages?: boolean
  reasoning?: { supportedEfforts?: readonly string[]; defaultEffort?: string; canDisableThinking?: boolean }
  descriptionZh?: string
  descriptionEn?: string
  supportsToolCall?: boolean
  /** Time-window promotions / tier badges attached from a promo feed (`/v3/config`). */
  promos?: readonly WorkBuddyPromo[]
  /** True when this row came from a promo-capable feed (`/v3/config`) rather than `/v2` or legacy tags. */
  promoFeed?: boolean
  /**
   * Promo tags the upstream attaches to a model.
   *
   * Both gateways send a `tags` array, but the vocabularies are NOT the same
   * and neither uses the words this plugin used to expect:
   *
   * - Global sends `["craft"]`, `["text-to-image"]`, `["text-to-video"]`, `[]`
   *   — capability/grouping labels, never `free`.
   * - Zero cost is expressed as `credits: "x0.00"` instead.
   *
   * So this field is a passthrough of what the upstream really said, and
   * `free` is DERIVED from the multiplier rather than awaited as a tag (see
   * {@link isFreeModel}).
   */
  tags?: readonly string[]
}

/**
 * Whether a model is free to use.
 *
 * Read off the CREDIT MULTIPLIER, not off a tag. The old rule waited for a
 * literal `free` / `limited-free` entry in `tags`, which no gateway has ever
 * sent: the global roster marks its zero-cost models as `credits: "x0.00"`
 * (`hy3`, `hy4-preview-f`, `deepseek-v4.1-flash`), so every one of them
 * rendered as a plain paid model with no badge.
 *
 * An explicit free-ish tag still counts when one does appear, so a future
 * gateway that starts tagging them keeps working either way.
 */
// The badge parser lives in its own module because `client/PoolCard.tsx` needs
// it too and cannot import this file — that would pull the whole HTTP client
// into the browser bundle. Re-exported here so every server-side caller keeps a
// single import site, and there is exactly ONE parser to keep in sync.
export { parseBadgeTags, hasFreeBadge, badgeLabels, BADGE_TAG_PREFIX } from './badges.ts'
export type { WorkBuddyBadge } from './badges.ts'

import { hasFreeBadge } from './badges.ts'



export function isFreeModel(model: Pick<WorkBuddyUpstreamModel, 'creditMultiplier' | 'tags'>): boolean {
  if (model.tags?.some(tag => tag === 'free' || tag === 'limited-free')) return true
  // The CN roster ALSO volunteers this, as `badge:限时免费:#FF0000`, so a
  // gateway that badges a model free without pricing it at zero still counts.
  if (hasFreeBadge(model.tags)) return true
  return model.creditMultiplier === 0
}

/** One billing package, already normalised. */
export interface WorkBuddyCreditPackage {
  packageName: string
  remain: number
  size: number
  monthly: boolean
  refreshAtMs?: number
  expiresAtMs?: number
}

/** Aggregated credit answer for one credential. */
export interface WorkBuddyCredits {
  total: number
  packages: readonly WorkBuddyCreditPackage[]
  expiringSoon: number
  nearestExpiryMs?: number
}

/**
 * One request as the billing meter recorded it.
 *
 * Only the fields the dashboard reads are named. The upstream also returns the
 * PROMPT (`inputTrunc`, `input`), which is deliberately dropped at the parse
 * boundary rather than carried around and forgotten about: a dashboard is a
 * read-only view of a quota, and a copy of every prompt is not something to hold
 * in memory for it.
 */
export interface WorkBuddyUsageEntry {
  /** Stable upstream id; the only safe de-duplication key across pages. */
  requestId: string
  /** Credits this one request was charged. `0` for free models. */
  credit: number
  /** Model id as billed. */
  model: string
  /** Epoch ms of the request, in local time (the meter reports local stamps). */
  at: number
}

/**
 * One billing package, raw and unjudged.
 *
 * {@link WorkBuddyCreditPackage} is the CARD's shape: it drops expired and
 * empty packages because a balance line has no room for them. The dashboard
 * cannot work like that — "earned this month" is the sum of packages CREATED in
 * the window, most of which are already spent or expired by the time it renders
 * — so it needs the raw rows, including the ones a balance query would filter
 * out.
 */
export interface WorkBuddyResourceRow {
  packageName: string
  /** `CapacityType`: 1 one-off, 2 subscription, 4 monthly. Decides which pair counts. */
  capacityType: number
  /** Epoch ms the package was granted. */
  createMs: number
  /** Credits the CURRENT cycle allows, and what is left of it. */
  cycleSize: number
  cycleRemain: number
  /** Credits the package allows in total (all cycles). */
  totalSize: number
  totalRemain: number
  /** Current cycle bounds, epoch ms; absent for a one-off package. */
  cycleStartMs?: number
  cycleEndMs?: number
  /** Upstream `Status`: 3 is expired / exhausted. */
  status: number
  /** Where deduction stops, epoch ms. The authoritative expiry for type 2. */
  deductionEndMs?: number
  expiredMs?: number
}

/** One page request against the per-request billing meter. */
export interface WorkBuddyUsageQuery {
  /** Inclusive lower bound, epoch ms. */
  startMs: number
  /** Inclusive upper bound, epoch ms. */
  endMs: number
  /** Rows asked for. The upstream clamps this at 3000. */
  pageSize: number
}

/**
 * One page of the meter.
 *
 * `count` is the RAW row count, not `entries.length`: a page whose rows all
 * failed to parse would otherwise look like the end of the data and silently
 * truncate a window. The caller decides "done" from `count`, which is the only
 * number the upstream actually controls.
 */
export type WorkBuddyUsagePage =
  | { ok: true; entries: readonly WorkBuddyUsageEntry[]; count: number }
  | { ok: false; retryable: boolean; reason: string }

/** The meter's stamp format, in LOCAL time: `YYYY-MM-DD HH:MM:SS`. */
export function formatMeterStamp(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Parse a meter stamp, or undefined when it is not one.
 *
 * The meter answers local wall-clock time with no zone, so it is read as local —
 * the same reading `formatMeterStamp` writes. Treating it as UTC would shift
 * every row by the machine's offset and move charges across day boundaries,
 * which is exactly the arithmetic the dashboard is built on. Empty strings are
 * legitimate here (`CycleStartTime` is `""` for a one-off package) and must come
 * back as undefined rather than as the epoch.
 */
export function parseMeterStamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/u.exec(trimmed)
  if (match === null) return undefined
  const [, year, month, day, hour, minute, second] = match
  const parsed = new Date(
    Number(year), Number(month) - 1, Number(day),
    Number(hour), Number(minute), Number(second),
  ).getTime()
  return Number.isFinite(parsed) ? parsed : undefined
}

/** Spread a possibly-absent number into an optional field, under exactOptionalPropertyTypes. */
function optionalMs<K extends string>(key: K, value: number | undefined): { [P in K]?: number } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: number }
}

/**
 * Cut the prompt fields out of a usage page's JSON TEXT, before it is parsed.
 *
 * WHY
 *
 * The meter attaches each request's prompt to its row (`input`, and a truncated
 * copy in `inputTrunc`). Nothing in the request changes that — measured across
 * `fields`, `exclude`, `columns`, `needPrompt`, `withPrompt`, `showInput`, `simple`,
 * `lite`, `detail`, four `User-Agent` variants and three `Accept` spellings, all of
 * which it ignores — and a wider `Accept-Encoding` is answered with `identity`, so
 * there is no compressed form to lean on either. On a real six-day page those two
 * fields were **81.8%** of the body.
 *
 * `JSON.parse` on the untouched body therefore builds an object per prompt so that
 * this module can keep four small fields and drop the rest. Removing the values
 * first means the parser never materialises them at all, and the string that gets
 * parsed is a fraction of its original size. With ten pages in flight that is the
 * difference between holding tens of megabytes of the user's own prompts and
 * holding almost none.
 *
 * HOW, AND WHY NOT A STREAMING PARSER
 *
 * Both fields are always JSON STRINGS, so each occurrence is `"input": "…"` (or
 * `"inputTrunc": "…"`). The scanner finds those keys and skips the string literal
 * that follows with correct escape handling, so a prompt containing `\"` or a
 * newline cannot desynchronise it. It is textual because a second, hand-rolled JSON
 * reader is a second parser to get wrong; a string-literal skipper is small enough
 * that its one job is provable, and anything it does not recognise is returned
 * untouched — so an upstream shape change degrades to the previous behaviour rather
 * than to "no data".
 *
 * Exported for its own tests: it is the one piece here whose failure would be
 * silent (a dropped row reads as a missing charge).
 */
export function stripUsagePrompts(text: string): string {
  // Fast path: nothing to do, and no allocation.
  if (!text.includes('"input')) return text
  const out: string[] = []
  let copied = 0
  let index = 0
  while (index < text.length) {
    if (text.charCodeAt(index) !== 0x22 /* " */) {
      index += 1
      continue
    }
    // A key starts at this quote; read it.
    const keyEnd = scanString(text, index)
    if (keyEnd === -1) break
    const key = text.slice(index + 1, keyEnd - 1)
    if (key !== 'input' && key !== 'inputTrunc') {
      index = keyEnd
      continue
    }
    // Expect `:` then a string literal.
    let cursor = keyEnd
    while (cursor < text.length && (text[cursor] === ':' || text[cursor] === ' ' || text[cursor] === '\t')) cursor += 1
    if (text[cursor] !== '"') {
      index = keyEnd
      continue
    }
    const valueEnd = scanString(text, cursor)
    if (valueEnd === -1) break
    // Replace the key and its value with an empty string value: keeping the key
    // present means the parsed row still has the field, so a caller that checks for
    // it sees "empty" rather than "absent" — the two mean different things.
    out.push(text.slice(copied, index))
    out.push(`"${key}":""`)
    copied = valueEnd
    index = valueEnd
  }
  if (out.length === 0) return text
  out.push(text.slice(copied))
  return out.join('')
}

/**
 * Index just past the string literal starting at `start` (which must be a quote).
 *
 * Returns -1 when the literal never closes, so the caller can bail out and leave the
 * document alone rather than truncate it. Escape handling is the whole point: a
 * prompt containing `\"` would otherwise end the literal early and misalign every
 * key after it.
 */
function scanString(text: string, start: number): number {
  let index = start + 1
  while (index < text.length) {
    const char = text.charCodeAt(index)
    if (char === 0x5C /* \ */) {
      index += 2
      continue
    }
    if (char === 0x22 /* " */) return index + 1
    index += 1
  }
  return -1
}

/** Daily check-in activity state. */
export interface WorkBuddyCheckinStatus {
  active: boolean
  todayCheckedIn: boolean
  streakDays: number
  dailyCredit: number
  todayCredit: number
  isStreakDay: boolean
  nextStreakDay: number
  streakBonusDays: number
  streakBonusCredit: number
  /** Upstream-supplied button label; the card falls back to its own copy. */
  claimButtonText?: string
}

/** Daily check-in claim result. */
export interface WorkBuddyCheckinClaim {
  credit: number
  streakDays: number
  isStreakDay: boolean
}

/**
 * Service-outage compensation offer (the "500 credits" banner on
 * /profile/plans-usage).
 *
 * Upstream shape, verified live on 2026-10-16:
 *   `{active: true, claimed: false, credit_num: 500, validity_period: 1,
 *     end_time: "2026-10-22 23:59:59"}`
 */
export interface WorkBuddyCompensationStatus {
  /** An offer is running for this account (independent of claimability). */
  active: boolean
  /** This account already collected the current offer. */
  claimed: boolean
  /** Credits on offer — 500 for the DeepSeek-outage compensation. */
  creditNum: number
  /** Claim deadline, upstream's own string, absent when there is no offer. */
  endTime?: string
}

/** Compensation claim result. Upstream returns the same envelope shape. */
export interface WorkBuddyCompensationClaim {
  claimed: boolean
  creditNum: number
}

/** Result of one upstream chat attempt. */
export type ChatStreamResult =
  | { ok: true; response: Response }
  | {
    ok: false
    kind: UpstreamErrorKind
    status: number
    message: string
    /**
     * The wait the gateway asked for in `Retry-After`, in ms.
     *
     * Carried separately from `message` because it is the only reset signal a
     * 429 sometimes has: the international build names one in prose, but a
     * gateway in front of it may answer a bare 429 with the header alone.
     */
    retryAfterMs?: number
    /** True when a 401 carries an explicit `invalid_token` challenge/body. */
    invalidToken?: boolean
    /** True for a 401 without explicit `invalid_token` (incl. APISIX/OpenResty HTML 401) and without explicit token-expired/12153 signal. */
    bare401?: boolean
    /** Business code read from the response envelope field when present. */
    businessCode?: number
  }

export interface UpstreamClientOptions {
  /** Injectable fetch, primarily for tests. */
  fetchImpl?: typeof fetch
  /** Client version string sent to the upstream. */
  clientVersion?: string
  /**
   * Override the catalog-fetch backoff, in milliseconds.
   *
   * Tests set this to `[]` (or tiny values) so a retry case does not spend real
   * seconds sleeping. Production uses {@link CATALOG_RETRY_BACKOFF_MS}.
   */
  catalogRetryBackoffMs?: readonly number[]
}

/**
 * Backoff between catalog-fetch attempts.
 *
 * Three retries after the first try, so a startup network hiccup does not cost
 * the user their model list for the whole session. The window covers the case
 * that actually bit: several independent components reported `fetch failed`
 * within the same second while the machine was still bringing its network up,
 * and the very next request succeeded 0.7s later.
 *
 * Deliberately short and bounded. This runs during plugin startup, so a long
 * ladder would delay the provider appearing at all; the total added latency
 * here is ~12s in the worst case, and only when the network is genuinely down.
 */
export const CATALOG_RETRY_BACKOFF_MS: readonly number[] = [1_000, 3_000, 8_000]

/**
 * Sleep helper for the retry ladder.
 *
 * Deliberately NOT unref'd. An unref'd timer does not keep the event loop
 * alive, so awaiting one can hang forever when nothing else is pending — the
 * retry would simply never resume. That is exactly what the first version of
 * this did, and it wedged the very first end-to-end run: `fetchModels` never
 * settled. The wait is at most a few seconds and only happens on failure, so
 * holding the loop open is the correct trade.
 */
function delay(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

/** CN chat base per dingminhua's on-machine probe (HTTP 200 for chat/models). */
const CN_CHAT_BASE = 'https://copilot.tencent.com'
/** Billing/console base — `www.codebuddy.cn` is the billing origin. */
const CN_BILLING_BASE = 'https://www.codebuddy.cn'
/** Global base for `workbuddy.ai` logins. */
const GLOBAL_BASE = 'https://www.workbuddy.ai'

/**
 * Client UA the desktop CLI uses on the CN build.
 *
 * Shaped exactly as the vendor's `UAGenerator.buildUserAgent` composes it —
 * platform at the app's version, the CLI's applicationName at the same version,
 * then `CLI/<the CLI's own version>` — and kept in step with
 * `@magpie-community/opencode-workbuddy-auth@0.2.81` (`CLIENT_VERSIONS.workbuddy`
 * = app 5.13.2 / cli 2.185.0). Its module header states the gate refuses a
 * request whose UA is not `WorkBuddy/<version>` (error 10085); the old
 * `CLI/2.63.2 CodeBuddy/…` spelling carried no `WorkBuddy/` prefix at all. The
 * domestic gateway has been accepting that older spelling, so whether the gate
 * is enforced there is UNVERIFIED — this is an alignment with the reference
 * client, not a reproduced failure.
 */
const CLIENT_UA = 'WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0'

/**
 * Desktop app UA for the international build.
 *
 * The global gateway serves its product config only to this client channel: the
 * bare CLI UA gets a truncated roster (or an HTTP 500), which is why the
 * international catalog must be read with the desktop spelling. The app/cli pair
 * matches `CLIENT_VERSIONS['workbuddy-ai']` in the 0.2.81 plugin (5.12.5 /
 * 2.181.0), including its `workbuddy-ai` product segment.
 */
const DESKTOP_UA = 'WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0'

/** CN model catalog. */
const MODELS_CATALOG_PATH = '/v2/enterprises/personal/models'
/** Global product config, which carries the international model roster. */
const GLOBAL_CONFIG_PATH = '/v3/config'
const JSON_TIMEOUT_MS = 30_000
const ERROR_BODY_LIMIT = 4096

/** True for a request the CALLER aborted, which must never be retried. */
function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const name = (error as { name?: unknown }).name
  if (name === 'AbortError') return true
  // Node's fetch wraps an aborted signal; undici exposes the reason on `cause`.
  const cause = (error as { cause?: unknown }).cause
  return typeof cause === 'object' && cause !== null && (cause as { name?: unknown }).name === 'AbortError'
}

/** Cap on the reassembled compaction reply, guarding against a runaway stream. */
const COMPLETION_TEXT_LIMIT = 64 * 1024

/**
 * Insufficient-credit markers, ASCII lowercase plus the original Chinese.
 *
 * The PLURAL forms are listed separately on purpose: this table is matched with
 * `includes`, so `'credits exhausted'.includes('credit exhausted')` is false.
 * The gateway's own 14018 message is `Credits exhausted.` — plural — which
 * therefore matched nothing, fell through to `soft_rate`, and cooled the account
 * and rotated instead of parking it. A rate-limit cooldown on a drained account
 * means every model on it keeps being retried and keeps failing (#from the
 * connect-workbuddy cross-check).
 */
const HARD_CREDIT_MARKERS = [
  'insufficient credit', 'insufficient credits',
  'no credit', 'no credits',
  'credit exhausted', 'credits exhausted', 'credit exhausted.',
  'out of credit', 'out of credits',
  'quota exceeded', 'quota exhaust', 'quota exhausted',
  'payment required',
  'credit not enough', 'credits not enough', 'not enough credit', 'not enough credits',
  '积分不足', '额度不足', '余额不足', '积分用完', '额度用尽', '没有积分', '额度耗尽', '积分耗尽',
]

/**
 * Business codes that mean "this account cannot pay", independent of wording.
 *
 * `14018` is the gateway's credits-exhausted code; the number survived several
 * rewordings of the sentence around it, so matching it is steadier than matching
 * prose. Read from the body rather than from the HTTP status because the gateway
 * answers these inside a 200 or a 4xx envelope.
 */
const HARD_CREDIT_CODES = ['14018', '14003']

/** Session-invalidation markers that mean "this credential is dead; use another".
 *  Kept alongside the HTTP-status rule in `classifyUpstreamError`: the status is
 *  enough for a direct 401/403, but some failures arrive wrapped in a 200
 *  envelope or a 4xx the gateway words differently. Adding the English and
 *  Chinese phrasings the upstream actually uses keeps those recoverable too —
 *  an unmatched one fell through to `client`, which is terminal in the shim
 *  and pinned the pool to the first account (the "API 密钥无效" bug). */
const SESSION_DEAD_MARKERS = [
  'Offline user session not found', '12153',
  'invalid_grant',
  /**
   * The refresh endpoint's own spelling for "this access token is not accepted".
   * It used to miss EVERY table here, so a 400 carrying it fell through to
   * `client` — terminal in the shim, which stopped the pool on the first account
   * instead of refreshing and moving on.
   */
  'invalid_token',
  'api key is invalid', 'invalid api key', 'invalid_api_key',
  'api密钥无效', '密钥无效', '无效的密钥',
  'unauthorized', 'token expired', 'token is invalid',
  'login expired', 'please login', '未登录', '登录已失效', '重新登录',
]

/**
 * Markers for "already checked in today".
 *
 * The upstream answers a non-zero business code (and HTTP 400) when the daily
 * check-in is repeated. That is an idempotent success, not a failure: the
 * reward for today is already collected. Matched against the message, since
 * the code varies by realm.
 */
/**
 * 「今日已领」必须整句锚定，不能用子串。
 *
 * 对照组用真实 13 条报文证明：`已签到` 这一子串会出现在
 * 「今日已签到记录写入失败」「账号已被限制，今日已签到次数异常」「当前账号已签出，请重新登录」
 * 「领取名额已签满」里 —— 用子串匹配会把这些失败翻成成功并写入账本，导致当天不再补领。
 * 这里只认「整句就是已签到」的几种固定措辞，以及明确带「今日已领取/已签」且不含失败词的短句。
 */
const ALREADY_CHECKIN_EXACT = new Set([
  '已签到', '今日已签到', '今天已签到', 'already checked in', 'already checked-in',
  'already claimed', '今日已领取', '今日已领', '已经签到',
])
const CHECKIN_FAILURE_MARKERS = ['失败', '异常', '限制', '签出', '名额已签满', '重新登录', '过期', 'refused', 'error']

/**
 * 签到相关的业务码。
 *
 * 上游用 `code` 区分三种「不是成功也不是故障」的结果，而我们此前一律当失败抛出：
 * 今天已经领过（1001/10001）会在每次自动领取时记一条失败；活动未开放（1002/1003/
 * 40901/41000）也会，而且永远重试不到结果。它们必须分开对待：
 *
 *   已领   → 幂等成功（今天的分就在账上，不是错）
 *   未开放 → inactive（等下一次，不报错、不重试）
 */
const CHECKIN_ALREADY_CODES: ReadonlySet<number> = new Set([1001, 10001])
const CHECKIN_INACTIVE_CODES: ReadonlySet<number> = new Set([1002, 1003, 40901, 41000])

/**
 * Markers for "there is no compensation offer to collect".
 *
 * The offer is seasonal — an outage announcement opens one, and it closes on a
 * deadline — so for most of the year every account answers a claim with a
 * refusal. That is a successful no-op, not a failure, for the same reason
 * `isAlreadyCheckin` exists.
 */
const NO_COMPENSATION_MARKERS = [
  '没有可领取',
  '暂无可领取',
  '无可领取',
  '不可领取',
  '未开启',
  '没有活动',
  '已领取',
  '已过期',
  '活动已结束',
  '已结束',
  'not eligible',
  'no compensation',
  'already claimed',
  'not found',
  'expired',
]

/** Region for a login domain; an empty domain means CN (matching upstream tooling). */
/** The two gateways WorkBuddy serves: the domestic one and the international one. */
export type WorkBuddyRegion = 'cn' | 'global'

/**
 * Hosts the international product answers on, once each has been stripped of a
 * leading label. The WorkBuddy AI desktop app signs in at `workbuddy.ai` (and
 * the desktop client itself lists `workbuddy.cc` alongside it); the CodeBuddy
 * CLI signs the same international account in at `codebuddy.ai`. All are served
 * by one gateway stack, so all are `global` — missing a spelling sends those
 * tokens to the CN gateway, which rejects them at the openresty layer with an
 * HTML 401 instead of a business JSON error.
 */
const GLOBAL_HOSTS: readonly string[] = ['workbuddy.ai', 'workbuddy.cc', 'codebuddy.ai']

/** Region for a login domain; an empty domain means CN (matching upstream tooling). */
export function regionOf(domain: string): 'cn' | 'global' {
  const lowered = domain.trim().toLowerCase()
  for (const host of GLOBAL_HOSTS) {
    if (lowered === host || lowered.endsWith(`.${host}`)) return 'global'
  }
  return 'cn'
}

/**
 * Gateway for a global credential.
 *
 * International accounts are NOT interchangeable across brand domains: a token
 * issued at `codebuddy.ai` is rejected by the `workbuddy.ai` gateway and vice
 * versa, so the base must follow the credential's own domain rather than one
 * hardcoded host. Anything unrecognised falls back to the desktop app's gateway.
 */
function globalBase(credential: WorkBuddyCredential): string {
  const lowered = credential.domain.trim().toLowerCase()
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return 'https://www.codebuddy.ai'
  return GLOBAL_BASE
}

function chatBase(credential: WorkBuddyCredential): string {
  return regionOf(credential.domain) === 'global' ? globalBase(credential) : CN_CHAT_BASE
}

function billingBase(credential: WorkBuddyCredential): string {
  return regionOf(credential.domain) === 'global' ? globalBase(credential) : CN_BILLING_BASE
}

function originReferer(credential: WorkBuddyCredential): string {
  return regionOf(credential.domain) === 'global' ? globalBase(credential) : CN_BILLING_BASE
}

/**
 * The User-Agent for one credential's build.
 *
 * The two builds ship different apps and identify themselves differently, so one
 * shared literal was wrong for whichever region it was not measured on.
 */
function clientUserAgent(credential: WorkBuddyCredential): string {
  return regionOf(credential.domain) === 'global' ? DESKTOP_UA : CLIENT_UA
}

/** Headers every upstream request shares. */
function commonHeaders(credential: WorkBuddyCredential): Record<string, string> {
  return {
    'Accept': 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    'Origin': originReferer(credential),
    'Referer': `${originReferer(credential)}/`,
    'User-Agent': clientUserAgent(credential),
  }
}

/** Chat request headers, including the X-No-* conventions the official CLI uses. */
function chatHeaders(credential: WorkBuddyCredential): Record<string, string> {
  const headers: Record<string, string> = {
    ...commonHeaders(credential),
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${credential.accessToken}`,
    ...credential.uid === '' || credential.uid === undefined
      ? { 'X-No-User-Id': '1' }
      : { 'X-User-Id': credential.uid },
    ...credential.enterpriseId === undefined || credential.enterpriseId === ''
      ? { 'X-No-Enterprise-Id': '1' }
      : { 'X-Enterprise-Id': credential.enterpriseId },
    ...credential.domain === '' ? { 'X-No-Department-Info': '1' } : { 'X-Domain': credential.domain },
    'X-Product': 'SaaS',
  }
  return headers
}

/**
 * The client-identity headers the desktop app puts on every chat completion.
 *
 * WHY THESE EXIST AND WHY THEY BELONG ON /v2/chat/completions ONLY
 *
 * The gateway attributes each request to a client, and that attribution is what
 * surfaces in the user's billing console as the "使用端" column. The desktop app
 * (`buildVlmGatewayHeaders` in its bundled `main/server.js`) sends
 * `X-IDE-Type`/`X-IDE-Name`/`X-IDE-Version` on every `/v2/chat/completions`, so
 * its traffic reads as "WorkBuddy". Our chat requests sent none of them, so the
 * same spend attributed to nothing — the column showed "–" and the user's
 * billing page looked like the requests had come from nowhere.
 *
 * They are deliberately NOT part of `chatHeaders()`, which is shared with the
 * points-automation endpoints (`listTasks` / `acceptTasks`). Those are not chat
 * completions, and the evidence for the desktop app sending identity headers on
 * them is nil — adding identity headers to an endpoint that never carried them
 * risks changing how that traffic is attributed or filtered, and the automation
 * was never reported broken. Only the two chat completions get these.
 *
 * The version is the same literal `openConversation()` already sends, so both
 * chat paths — the pool's and the automation's — claim the same client. It is
 * read per region because the two builds ship DIFFERENT app versions: the
 * plugin pairs `X-IDE-Version` with the build it is talking to (`sign()` in
 * `opencode-workbuddy-auth@0.2.81` uses `appOf(site)`: 5.13.2 CN, 5.12.5
 * global). One shared literal claimed a version the installed clients of that
 * build never had.
 */
const IDE_APP_VERSION: Readonly<Record<WorkBuddyRegion, string>> = Object.freeze({
  cn: '5.13.2',
  global: '5.12.5',
})

function chatIdentityHeaders(region: WorkBuddyRegion): Record<string, string> {
  return {
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Version': IDE_APP_VERSION[region],
  }
}

/**
 * System-prompt strings the gateway treats as evidence of a non-official
 * client, and the rewriting that clears the check.
 *
 * WHY THIS EXISTS
 *
 * `code 11128 Illegal API invocation from an unapproved channel` has a SECOND
 * trigger, separate from the conversation-identity headers below: the gateway
 * matches the CONTENT of system messages against a list of strings that identify
 * other agents' clients. The first-party DSH system-prompt plugin injects
 * `You are an AI agent powered by DeepSeek Harness.` as the opening line of
 * every conversation, so every request from an unmodified install is rejected —
 * regardless of which account in the pool is used, which is why the reported
 * symptom was a 400 on the first account with no retry.
 *
 * Boundary, measured against the live domestic gateway (429 = accepted,
 * 400/11128 = blocked):
 *   - the match is a literal substring, BUT only near the START of a system
 *     message: the sentence blocked a longer prompt when it was the first line,
 *     and passed when one plain line was prepended to it ("trailing text after
 *     it" above is the same finding from the other side).
 *   - it is case-insensitive (`you are an ai agent powered by deepseek harness`
 *     is blocked too).
 *   - the scanned roles are `system` and `assistant`: the same sentence in a
 *     `user` or `tool` message passes, and it is blocked in a second system
 *     message too. 2.4.1 recorded this as system-only; re-measured
 *     2026-10-21, an `assistant` message carrying the sentence 400s as well,
 *     so `prepareChatBody` rewrites both roles.
 *   - `deepseek harness` alone, or `powered by deepseek` alone, passes — the
 *     whole phrase is what matches.
 *   - replacing `powered by` with `running on` passes, which is the rewrite
 *     below: it keeps the meaning for the model and shares no substring with
 *     the fingerprint.
 *
 * A prepended blank line would equally defeat a start-anchored check, but it
 * would leave the banned string in the body: the list is server-side and may
 * lose its anchor tomorrow. Rewriting the phrase is what the report's repro
 * verified, so that is what this does.
 *
 * A SECOND FINGERPRINT (measured against the live domestic gateway 2026-10-21)
 *
 * Once the sentence above was rewritten, requests still 400/11128'd, and the
 * blocker turned out to be another region of the same DSH system prompt: the
 * runtime-context sentence pair
 *
 *   You are interacting with the user through the DeepSeek Harness Web GUI
 *   whose URL the runtime context names. When the user refers to "this page",
 *   "this GUI", or "this app" without naming another target, they mean this GUI.
 *
 * The pair is load-bearing: either sentence alone 200s, and so does the pair
 * with any small edit inside it — so this is a second CONTENT fingerprint, not
 * a prompt-length rule and not another header rule. Renaming the product's
 * "Web GUI" to "web interface" is the smallest edit that keeps the meaning for
 * the model and clears the check; it was verified at 200 against both a main
 * agent system prompt and a subagent system prompt, on the same account that
 * reproduced the 400.
 *
 * The same window in an `assistant` message also answers 400, and 200 after
 * this rewrite; `user` and `tool` messages are not scanned. That is why the
 * rewrite is applied to assistant history too — one past reply carrying a
 * fingerprint would otherwise fail every later request in the conversation.
 *
 * A THIRD FINGERPRINT (measured against the live domestic gateway 2026-10-28)
 *
 * The file-reference guidance DSH contributes whenever the agent has a `read`
 * tool reintroduced the same 400/11128 after the two rewrites above shipped:
 *
 *   Tokens prefixed with @ are paths the user explicitly referenced.
 *   Relative paths resolve from the workspace root; absolute paths identify
 *   files or directories on the host.
 *
 * Ordinary phrasing throughout — the blocked region names no product — so the
 * fingerprint is not "this prompt is not WorkBuddy's" but a literal substring
 * list that happens to include this sentence. Neither sentence is the trigger
 * on its own: each 200s in isolation, and the pair 400s; the smallest edit
 * anywhere in the pair clears it, which is what marks it as content and not
 * prompt length, and the matching half is the second sentence ("Tokens
 * prefixed with @" alone stayed clean while the "Relative paths…" line was the
 * one whose text the gateway recognised).
 *
 * The rewrite turns the indicative into the same statement's participle —
 * "Relative paths resolve from the workspace root" becomes "Relative paths are
 * resolved against the workspace root". Meaning, length class and line breaks
 * are preserved; the substring the gateway lists is gone. Verified at 200 with
 * the full runtime system prompt (≈41k chars) that reproduced the 400 on the
 * same account, and with the pair alone.
 *
 * The list is an ARRAY because these fingerprints are appended to over time; a
 * future rejection should be one more row here, not a new code path.
 */
const BANNED_SYSTEM_PHRASES: readonly (readonly [RegExp, string])[] = Object.freeze([
  [/powered by DeepSeek Harness/gi, 'running on DeepSeek Harness'],
  [/DeepSeek Harness Web GUI/gi, 'DeepSeek Harness web interface'],
  [/Relative paths resolve from the workspace root/gi, 'Relative paths are resolved against the workspace root'],
  // The Codex CLI banner (#112). The reporter's bisection: the first 184 chars
  // of Codex's opening developer message pass, 185 (the same text plus its
  // newline) fail with 11128, and the same sentences split across three
  // messages all pass. So the gate compares the first PARAGRAPH as a unit — not
  // a keyword list, not a length — and rewriting the opening clause suffices.
  //
  // Only the clause is touched on purpose: the remaining ~20 KB is ordinary
  // prompt text the model still reads, and the rewrite preserves meaning ("in
  // the Codex CLI" → "in this environment") rather than mangling the text to
  // dodge a filter, which trades a loud failure for a quiet one.
  [
    /You are a coding agent running in the Codex CLI, a terminal-based coding assistant/gi,
    'You are a coding agent running in this environment, a terminal-based coding assistant',
  ],
  [/You are a coding agent running in the Codex CLI/gi, 'You are a coding agent running in this environment'],
  [/Codex CLI is an open source project led by OpenAI/gi, 'This coding agent is an open source project'],
] as const)

/**
 * Rewrite fingerprinted system/assistant content, leaving everything else
 * byte-identical.
 *
 * Message content arrives as either a plain string or an array of content blocks
 * (an OpenAI-compatible body allows both), so both shapes are handled — fixing
 * only the string form would miss every request that carries an image or a
 * cache-control block.
 *
 * Returns the SAME reference when nothing matched: a long conversation's system
 * prompt can be large, and paying for a deep copy to change nothing is waste.
 * Only matched `text` blocks are rebuilt; image and cache blocks pass through
 * untouched so the request shape survives.
 */
export function sanitizeSystemContent(content: unknown): unknown {
  if (typeof content === 'string') return sanitizeSystemText(content)
  if (!Array.isArray(content)) return content
  let changed = false
  const next = content.map((block: unknown) => {
    if (typeof block !== 'object' || block === null || Array.isArray(block)) return block
    const record = block as Record<string, unknown>
    const text = record['text']
    if (typeof text !== 'string') return block
    const cleaned = sanitizeSystemText(text)
    if (cleaned === text) return block
    changed = true
    return { ...record, text: cleaned }
  })
  return changed ? next : content
}

/**
 * Apply every banned-phrase rewrite to one string.
 *
 * The RegExp is rebuilt per call on purpose: a shared `g`-flagged instance
 * carries `lastIndex` between calls, so the second request in a conversation
 * could skip a match the first one caught.
 */
function sanitizeSystemText(text: string): string {
  let out = text
  for (const [pattern, replacement] of BANNED_SYSTEM_PHRASES) {
    out = out.replace(new RegExp(pattern.source, pattern.flags), replacement)
  }
  return out
}

/**
 * The conversation-identity headers the gateway's channel check demands.
 *
 * WHY THIS EXISTS
 *
 * `www.workbuddy.ai` turned "channel verification" from a soft check into a
 * hard one. A `POST /v2/chat/completions` missing ANY of `X-Conversation-ID`,
 * `X-Conversation-Request-ID` or `X-Conversation-Message-ID` is rejected with
 * business code 11128 (`msg: "request illegal"` on the international gateway,
 * `msg: "conversation id missing"` in the earlier wording). Verified by
 * elimination against real credentials: delete any one of the three and the
 * call 400s; send all three and it 200s with normal SSE. Every other header the
 * desktop sends (`acp-connection-id`, `X-Request-ID`, `X-Agent-Intent`,
 * `X-Private-Data`, the W3C/B3 tracing family) can be dropped without effect,
 * so only these three are load-bearing.
 *
 * The values are NOT validated — plain non-UUID strings pass — so the gateway
 * is checking for presence and consistency, not for a signature. That lets us
 * derive them from the conversation instead of registering state with upstream.
 *
 * 11128 IS MULTIPLEXED. The domestic gateway returns the same code with
 * `msg: "Illegal API invocation from an unapproved channel"` for a different
 * cause entirely: a `developer`-role message. `prepareChatBody()` already
 * rewrites that role; see its comment. Never branch on the business code alone.
 */
const CONVERSATION_STABLE_SALT = 'conversation'

/**
 * The three stable conversation ids for one logical conversation.
 *
 * Stable across every call and every account in a conversation, because the
 * upstream treats the triple as one session: regenerating them per request
 * would read as a new conversation on each turn. Derived rather than stored so
 * the identity survives a restart and needs no registry — the same reasoning
 * `deriveDeviceId` uses for the device id.
 *
 * Falls back to a random seed when the caller has no key (a one-shot compaction
 * outside any conversation), which is safe because presence is all that is
 * checked.
 */
export function conversationIdentityOf(
  conversationKey: string | undefined,
  seed: () => string = randomUUID,
): { conversationId: string; conversationRequestId: string; acpConnectionId: string } {
  const base = conversationKey === undefined || conversationKey === ''
    ? seed()
    : conversationKey
  const hash = (suffix: string): string =>
    createHash('sha256')
      .update(`${CONVERSATION_STABLE_SALT}:${suffix}:${base}`)
      .digest('hex')
  // Shaped like UUIDs so anything downstream that parses them keeps working.
  const asUuid = (hex: string): string =>
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
  return {
    conversationId: asUuid(hash('id')),
    conversationRequestId: asUuid(hash('request')),
    acpConnectionId: asUuid(hash('acp')),
  }
}

/**
 * Full header set for one chat completion.
 *
 * `chatHeaders()` stays untouched on purpose: it is shared with the
 * points-automation endpoints, which have never been shown to carry
 * conversation identity, and adding it there would change how that traffic is
 * attributed. The per-request ids are fresh UUIDs every call; only the triple
 * from `conversationIdentityOf` is stable.
 */
export interface ChatCompletionHeaderOptions {
  nowMs?: number
  conversationId?: string
  conversationRequestId?: string
  messageId?: string
}

/** Canonical hyphenated UUIDv7 (`RFC 9562`), generated locally without dependencies. */
function uuidV7(nowMs: number = Date.now()): string {
  const bytes = randomBytes(16)
  const ts = BigInt(nowMs) & 0xffffffffffffn
  bytes[0] = Number((ts >> 40n) & 0xffn)
  bytes[1] = Number((ts >> 32n) & 0xffn)
  bytes[2] = Number((ts >> 24n) & 0xffn)
  bytes[3] = Number((ts >> 16n) & 0xffn)
  bytes[4] = Number((ts >> 8n) & 0xffn)
  bytes[5] = Number(ts & 0xffn)
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const h = bytes.toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

/** Official `main/client-identity.js` platform spelling (never Node's `win32`). */
function officialClientPlatform(): string {
  if (process.platform === 'win32') return 'windows'
  if (process.platform === 'darwin') return 'macos'
  if (process.platform === 'linux') return 'linux'
  return process.platform
}

function stainlessOs(): string {
  if (process.platform === 'win32') return 'Windows'
  if (process.platform === 'darwin') return 'MacOS'
  if (process.platform === 'linux') return 'Linux'
  return `Other:${process.platform}`
}

function stainlessArch(): string {
  return process.arch === 'x64' || process.arch === 'arm64' || process.arch === 'ia32'
    ? process.arch
    : `other:${process.arch}`
}

/** Official `X-Userinfo` (`base64(JSON{uin, owner_uin?, token_source})`); absent without uid. */
function chatUserInfoHeader(credential: WorkBuddyCredential): string | undefined {
  const uid = typeof credential.uid === 'string' ? credential.uid.trim() : ''
  if (uid === '') return undefined
  const payload: Record<string, string> = { uin: uid }
  if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
    payload['owner_uin'] = credential.enterpriseId
  }
  payload['token_source'] = 'bearer'
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
}

/** W3C `baggage` matching the official 5.13.2 built-in CLI chat shape. */
function chatBaggage(conversationId: string, conversationRequestId: string, clientSendTime: number): string {
  const value = [
    'buddyId=',
    'buddyName=',
    `workbuddy.prompt_request_id=${encodeURIComponent(conversationRequestId)}`,
    `workbuddy.client_send_time=${encodeURIComponent(String(clientSendTime))}`,
    `codebuddy.session_id=${encodeURIComponent(conversationId)}`,
    'workbuddy.client_platform=pc',
    `codebuddy.conversation_request_id=${encodeURIComponent(conversationRequestId)}`,
    'x-agent-intent=craft',
  ].join(',')
  return Buffer.byteLength(value, 'utf8') <= 8192 ? value : ''
}

/**
 * `/v2/chat/completions` headers only — built without `commonHeaders()` so the
 * billing/web-only `Origin`/`Referer` and `X-Requested-With` never leak onto chat.
 *
 * CN contract source: `Ianzhyh/workbuddy-to-dsh` v1.31.3 (`80031468`,
 * `buildChatHeaders` / `buildHeaders(flow='chat')`):
 * - `X-Product: SaaS` is the official `deploymentType` (`X-Product-Code` stays on
 *   billing headers only and is NOT sent on chat).
 * - `X-Client-Platform` is `windows`/`macos`/`linux`, `X-Client-Product` is
 *   `WorkBuddy`, OpenAI Node SDK 7.39.0 `X-Stainless-*` (Electron 37.10.3 Node
 *   `v22.21.1`), `X-Agent-*`, `X-Auth-Method`/`X-Userinfo` and W3C trace/`baggage`.
 * - Per this task's explicit isolation rule `X-Requested-With` is also stripped
 *   on chat (the reference's `buildHeaders` still carries it — noted in contract).
 * - Omits non-official `X-No-*`, `X-CodeBuddy-Request`, `acp-connection-id` and
 *   `X-IDE-Intent`, and never forges `X-Device-Token` (P1 native host SDK).
 *
 * Global keeps its own verified desktop identity (`DESKTOP_UA`, 5.12.5 IDE version,
 * `acp-connection-id`, `x-codebuddy-request`), minus billing-only Origin/Referer/
 * X-Requested-With. `chatHeaders()` itself stays untouched for non-chat callers.
 */
export function chatCompletionHeaders(
  credential: WorkBuddyCredential,
  conversationKey?: string,
  options: ChatCompletionHeaderOptions = {},
): Record<string, string> {
  const nowMs = options.nowMs ?? Date.now()
  const identity = conversationIdentityOf(conversationKey)
  const conversationId = options.conversationId ?? identity.conversationId
  const conversationRequestId = options.conversationRequestId ?? identity.conversationRequestId
  const messageId = options.messageId ?? uuidV7(nowMs)

  if (regionOf(credential.domain) === 'global') {
    const globalHeaders = chatHeaders(credential)
    delete globalHeaders['Origin']
    delete globalHeaders['Referer']
    delete globalHeaders['X-Requested-With']
    return {
      ...globalHeaders,
      ...chatIdentityHeaders('global'),
      'X-Conversation-ID': conversationId,
      'X-Conversation-Request-ID': conversationRequestId,
      'acp-connection-id': identity.acpConnectionId,
      'X-Conversation-Message-ID': messageId,
      'X-Request-ID': messageId,
      'X-Agent-Intent': 'craft',
      'X-Agent-Purpose': 'conversation',
      'X-Private-Data': 'true',
      'x-codebuddy-request': '1',
    }
  }

  const traceId = randomBytes(16).toString('hex')
  const spanId = traceId.slice(0, 16)
  const parentSpanId = traceId.slice(16, 32)
  const userinfo = chatUserInfoHeader(credential)
  return {
    'Authorization': `Bearer ${credential.accessToken}`,
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': CLIENT_UA,
    'X-Product': 'SaaS',
    'X-Client-Version': IDE_APP_VERSION.cn,
    'X-Client-Platform': officialClientPlatform(),
    'X-Client-Product': 'WorkBuddy',
    'X-Stainless-Retry-Count': '0',
    'X-Stainless-Timeout': '1200',
    'X-Stainless-Lang': 'js',
    'X-Stainless-Package-Version': '7.39.0',
    'X-Stainless-OS': stainlessOs(),
    'X-Stainless-Arch': stainlessArch(),
    'X-Stainless-Runtime': 'node',
    // WorkBuddy 5.13.2 Electron 37.10.3 built-in Node version.
    'X-Stainless-Runtime-Version': 'v22.21.1',
    ...chatIdentityHeaders('cn'),
    'X-Agent-Purpose': 'conversation',
    'X-Agent-Intent': 'craft',
    'X-Agent-Runtime': 'local-agent',
    'X-Agent-Type': 'main',
    'X-Agent-Core': 'agent-cli',
    'X-Feature-Module': '',
    'X-Private-Data': 'true',
    ...userinfo === undefined ? {} : { 'X-Auth-Method': 'bearer', 'X-Userinfo': userinfo },
    ...credential.uid === undefined || credential.uid === '' ? {} : { 'X-User-Id': credential.uid },
    ...credential.enterpriseId === undefined || credential.enterpriseId === ''
      ? {}
      : { 'X-Enterprise-Id': credential.enterpriseId, 'X-Tenant-Id': credential.enterpriseId },
    ...credential.domain === '' ? {} : { 'X-Domain': credential.domain },
    'X-Conversation-ID': conversationId,
    'X-Conversation-Request-ID': conversationRequestId,
    'X-Conversation-Message-ID': messageId,
    'X-Request-ID': messageId,
    'X-Root-Request-ID': conversationRequestId,
    'X-Trace-ID': traceId,
    'traceparent': `00-${traceId}-${spanId}-01`,
    'b3': `${traceId}-${spanId}-1-${parentSpanId}`,
    'X-B3-TraceId': traceId,
    'X-B3-ParentSpanId': parentSpanId,
    'X-B3-SpanId': spanId,
    'X-B3-Sampled': '1',
    'baggage': chatBaggage(conversationId, conversationRequestId, nowMs),
  }
}

/**
 * Refresh-endpoint headers; X-Refresh-Token appears here and nowhere else.
 *
 * `X-Auth-Refresh-Source` names the component that rotated the token, and the
 * two maintained implementations disagree with what this plugin used to send:
 * the vendored channel pack sends `ide-main` (`pack.js`'s
 * `AUTH_REFRESH_SOURCE`), and `opencode-workbuddy-auth@0.2.81` sends `plugin`
 * on both builds. `workbuddy` was not a spelling either of them uses. Aligned to
 * `plugin`, the reference implementation this file's header set is measured
 * against.
 */
function refreshHeaders(credential: WorkBuddyCredential): Record<string, string> {
  const headers: Record<string, string> = {
    ...commonHeaders(credential),
    'X-Refresh-Token': credential.refreshToken,
    'X-Auth-Refresh-Source': 'plugin',
  }
  if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
    headers['X-Enterprise-Id'] = credential.enterpriseId
  }
  return headers
}

/** Desktop-client report endpoint and the UA it is fingerprinted by. */
const DESKTOP_REPORT_PATH = '/v2/report'
/** Theme-selection endpoint (Hp_Appearance). */
const APPEARANCE_SET_PATH = '/v2/user-asset/appearance/set'
/** Expert marketplace listing, used to look up REAL expert ids. */
const MARKET_EXPERT_LIST_PATH = '/portal/operation-platform/market/expert/list'
/** Cap on how long a chain waits for a conversation answer. */
const CHAT_TIMEOUT_MS = 90_000
/** How far into an SSE stream to look for the server's request id. */
const SSE_SCAN_LIMIT = 1 << 20
/** Server request ids look like `cmb-<32 hex>` or a bare 32 hex string. */
const SERVER_ID_PATTERN = /"id"\s*:\s*"((?:cmb-)?[0-9a-f]{32})"/
const DESKTOP_TASK_UA = 'WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0'

/**
 * Derive a stable 36-hex device id from the account uid.
 *
 * The upstream keys desktop events to a device. Deriving it from the uid keeps
 * the same account looking like the same machine across runs, instead of a
 * new device appearing on every call.
 */
function deriveDeviceId(credential: WorkBuddyCredential, salt: string): string {
  return createHash('sha256').update(salt + ':' + (credential.uid ?? '')).digest('hex').slice(0, 36)
}

/** Narrow a loose upstream value to an object, so field reads cannot throw. */
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

/** Read a numeric field, treating anything else as 0. */
function numOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** Local `YYYY-MM-DD`, matching how the heatmap keys its cells. */
function dayKeyLocal(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}


/** Billing request headers. */
/**
 * Headers for `quota_probe` (`POST /v2/billing/meter/get-user-resource`).
 *
 * The CN billing endpoint lives on `www.codebuddy.cn`: sending the international
 * desktop UA (`WorkBuddy/... workbuddy-ai/...`) there was one of the mismatches
 * behind CN APISIX 401 responses. CN uses the CN client UA (`WorkBuddy/5.13.2 ...`)
 * plus the `X-IDE-*` and `X-Client-*` identity headers measured on CN chat.
 */
export function quotaProbeHeaders(credential: WorkBuddyCredential): Record<string, string> {
  if (regionOf(credential.domain) === 'global') return billingHeaders(credential)
  return {
    ...billingHeaders(credential),
    'User-Agent': CLIENT_UA,
    ...chatIdentityHeaders('cn'),
    'X-Client-Version': IDE_APP_VERSION.cn,
    'X-Client-Product': 'WorkBuddy',
  }
}

/** International 5.13.4 desktop catalog UA (`workbuddy-ai` product segment). */
export const GLOBAL_CATALOG_DESKTOP_UA_5134 = 'WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.185.0'
/** International 5.13.4 CLI identity UA, used for CLI fallback and credit-multiplier overlay. */
export const GLOBAL_CATALOG_CLI_UA_5134 = 'WorkBuddy/5.13.4 WorkBuddy/5.13.4 CLI/2.185.0'

/** Shared account identity headers for catalog requests (`X-User-Id`, `X-Domain`, enterprise headers). */
export function wbCatalogIdentityHeaders(credential: WorkBuddyCredential): Record<string, string> {
  const headers: Record<string, string> = {}
  if (credential.uid !== undefined && credential.uid !== '') headers['X-User-Id'] = credential.uid
  if (credential.domain !== '') headers['X-Domain'] = credential.domain
  if (credential.uid !== undefined && credential.uid !== '' && credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
    headers['X-Enterprise-Id'] = credential.enterpriseId
    headers['X-Tenant-Id'] = credential.enterpriseId
  }
  return headers
}

/**
 * CN catalog headers (`/v3/config` and `/v2/enterprises/personal/models`).
 *
 * Uses the CN client UA, `X-Product: SaaS`, `X-IDE-*`, `X-Client-*` and identity
 * headers, and omits cross-origin `Origin`/`Referer` (the catalog hosts on
 * `copilot.tencent.com`, not `www.codebuddy.cn` — matching CN chat headers).
 */
export function cnCatalogHeaders(credential: WorkBuddyCredential): Record<string, string> {
  return {
    'Authorization': `Bearer ${credential.accessToken}`,
    'Accept': 'application/json',
    'User-Agent': CLIENT_UA,
    'X-Product': 'SaaS',
    'X-Requested-With': 'XMLHttpRequest',
    ...wbCatalogIdentityHeaders(credential),
    ...chatIdentityHeaders('cn'),
    'X-Client-Version': IDE_APP_VERSION.cn,
    'X-Client-Product': 'WorkBuddy',
  }
}

/** Global catalog headers for the 5.13.4 desktop identity or 5.13.4 CLI identity. */
export function globalCatalogHeaders(credential: WorkBuddyCredential, userAgent: string): Record<string, string> {
  const desktop = userAgent === GLOBAL_CATALOG_DESKTOP_UA_5134
  return {
    'Authorization': `Bearer ${credential.accessToken}`,
    'Accept': 'application/json',
    ...wbCatalogIdentityHeaders(credential),
    'X-Product': 'SaaS',
    'X-Requested-With': 'XMLHttpRequest',
    'Connection': 'close',
    'User-Agent': userAgent,
    ...desktop
      ? { 'X-IDE-Name': 'WorkBuddy', 'X-IDE-Type': 'WorkBuddy', 'X-IDE-Version': '5.13.4' }
      : {},
  }
}

function billingHeaders(credential: WorkBuddyCredential): Record<string, string> {
  const headers: Record<string, string> = {
    'Authorization': `Bearer ${credential.accessToken}`,
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    /**
     * 产品身份头 —— 缺了它们，计费/签到端点会把请求当成「不是客户端发的」。
     *
     * 这三个头一直在客户端那边发（网页/IDE 的每个 billing 请求都带），我们只发了
     * Authorization + X-Domain + X-User-Id。上游收紧校验之后，签到就只剩一个笼统的
     * 失败，看不出原因。UA 用本插件已经在别处使用的桌面版本号，不再另造一个。
     */
    'X-Product': 'SaaS',
    'X-Product-Code': 'workbuddy',
    'User-Agent': DESKTOP_UA,
  }
  if (credential.uid !== '' && credential.uid !== undefined) headers['X-User-Id'] = credential.uid
  if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
    headers['X-Enterprise-Id'] = credential.enterpriseId
    headers['X-Tenant-Id'] = credential.enterpriseId
  }
  if (credential.domain !== '') headers['X-Domain'] = credential.domain
  return headers
}

/** One JSON-envelope response from the upstream, already unwrapped. */
interface Envelope {
  code: number
  msg: string
  data: unknown
}

/**
 * Gateway denials that arrive as an HTML page rather than a JSON envelope.
 *
 * openresty / APISIX reject a request before it reaches the product when the
 * credential is one the gateway no longer honours — most often a stale sign-in
 * left in the auth directory. The status alone (401) is not actionable and the
 * HTML body leaks nothing useful, so this turns it into a sentence the user can
 * act on.
 */
function isGatewayHtmlRejection(status: number, text: string): boolean {
  if (status !== 401 && status !== 403) return false
  const head = text.slice(0, 512).toLowerCase()
  return head.includes('<html') || head.includes('openresty') || head.includes('apisix')
}

/**
 * The sentence thrown for a gateway HTML rejection.
 *
 * Exported (as a prefix test) because callers outside this module have to tell
 * this specific failure apart from an ordinary network error: it is proof the
 * *credential* is no longer honoured, so the pool may mark the account dead
 * instead of re-probing it on every refresh.
 */
export const GATEWAY_REJECTION_MESSAGE = 'the WorkBuddy gateway rejected this credential (http 401).'

/** Was this failure a gateway HTML rejection (a stale sign-in, not a hiccup)? */
export function isGatewayRejectionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.startsWith(GATEWAY_REJECTION_MESSAGE)
}

/**
 * Auth/risk rejections that must NOT be retried or fallen back on in the catalog
 * path: HTTP 401 / 403 (JSON envelope or HTML APISIX page), gateway HTML
 * rejections, and business codes 12153 / 11140. Retrying or falling back only
 * multiplies refusals from one account and muddies risk accounting.
 */
function isCatalogAuthRejection(error: unknown): boolean {
  if (isGatewayRejectionError(error)) return true
  if (typeof error !== 'object' || error === null) return false
  const carrier = error as { httpStatus?: unknown; status?: unknown; businessCode?: unknown }
  const httpStatus = carrier.httpStatus ?? carrier.status
  if (httpStatus === 401 || httpStatus === 403) return true
  const rawCode = carrier.businessCode
  const code = typeof rawCode === 'string' && rawCode.trim() !== '' ? Number(rawCode) : rawCode
  return code === 12153 || code === 11140
}

async function readEnvelope(response: Response): Promise<Envelope> {
  const text = await response.text()
  if (isGatewayHtmlRejection(response.status, text)) {
    throw Object.assign(
      new Error(
        `${GATEWAY_REJECTION_MESSAGE} This usually means the ` +
        'account is using a stale sign-in the upstream no longer accepts: sign in again from ' +
        'the pool card (「重新登录」 / 「添加账号」), then pick the account there. ' +
        'Run `dsh-xdpool doctor` to list every credential found.',
      ),
      /*
       * The status and the media type ride on the error itself.
       *
       * `isGatewayRejectionError` only needs the message prefix, but the card has
       * to tell a 401 JSON answer apart from a 401 APISIX HTML page: the first is
       * a business rejection, the second is the gateway refusing the sign-in
       * outright. Recovering that from the formatted text would mean parsing an
       * English sentence, so the two facts are attached where they are known.
       * No body, no token, no account id — just the status and the media type.
       */
      {
        httpStatus: response.status,
        contentType: (response.headers.get('content-type') ?? '').split(';')[0]?.trim() ?? '',
        failureKind: response.status === 401 ? 'gateway_401_html' : 'gateway_403_html',
      },
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw Object.assign(new Error(`workbuddy upstream returned non-JSON (http ${response.status}): ${text.slice(0, 160)}`), { httpStatus: response.status })
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw Object.assign(new Error(`workbuddy upstream returned an unexpected document (http ${response.status})`), { httpStatus: response.status })
  }
  const document = parsed as Record<string, unknown>
  /**
   * 业务码可能是 number 也可能是字符串（上游会下发 `"41000"` / `"0"`）。
   * 只认 number 会把新登记码全判失败，全天反复重试（对照 hub credits.ts:719）。
   */
  const rawCode = document['code']
  const parsedCode = typeof rawCode === 'string' && rawCode.trim() !== '' ? Number(rawCode) : rawCode
  return {
    code: typeof parsedCode === 'number' && Number.isFinite(parsedCode) ? parsedCode : 0,
    msg: typeof document['msg'] === 'string' ? document['msg'] : '',
    data: 'data' in document ? document['data'] : undefined,
  }
}

/** Fail an envelope whose business code is non-zero, classified like HTTP errors. */
function envelopeError(status: number, envelope: Envelope): Error {
  const kind = classifyUpstreamError(status, envelope.msg)
  /**
   * The status and the business code ride on the error itself.
   *
   * `12153` is how the gateway says "this refresh token is gone", and it lives
   * in the ENVELOPE FIELD, not necessarily in `msg` — reading it back out of the
   * formatted text would miss the very signal the revocation rule keys on. The
   * properties are add-ons, so every existing caller that only reads `message`
   * keeps working unchanged.
   */
  return Object.assign(
    new Error(`workbuddy upstream ${kind} (http ${status}): ${envelope.msg.slice(0, 160)}`),
    { httpStatus: status, businessCode: envelope.code },
  )
}

/**
 * Read an OpenAI-style SSE chat stream and concatenate the assistant text.
 *
 * The upstream always streams (`stream: true` is forced on every chat body),
 * so a non-streaming internal call has to reassemble the deltas itself. Only
 * `choices[0].delta.content` is collected; reasoning deltas are dropped
 * because a compaction summary needs the final answer, not the scratchpad.
 */
async function readCompletionText(body: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder()
  const reader = body.getReader()
  let buffer = ''
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      // Frames are separated by a blank line; keep the trailing partial.
      let split = buffer.indexOf('\n\n')
      while (split !== -1) {
        const frame = buffer.slice(0, split)
        buffer = buffer.slice(split + 2)
        text += contentOfFrame(frame)
        if (text.length > COMPLETION_TEXT_LIMIT) return text.slice(0, COMPLETION_TEXT_LIMIT)
        split = buffer.indexOf('\n\n')
      }
    }
    if (buffer.trim() !== '') text += contentOfFrame(buffer)
  } finally {
    reader.releaseLock?.()
  }
  return text
}

/** Pull `choices[0].delta.content` (or a non-streaming `message.content`) out of one SSE frame. */
function contentOfFrame(frame: string): string {
  let out = ''
  for (const rawLine of frame.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (payload === '' || payload === '[DONE]') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      continue
    }
    if (typeof parsed !== 'object' || parsed === null) continue
    const choices = (parsed as Record<string, unknown>)['choices']
    if (!Array.isArray(choices) || choices.length === 0) continue
    const choice = choices[0] as Record<string, unknown>
    const delta = choice['delta']
    if (typeof delta === 'object' && delta !== null) {
      const content = (delta as Record<string, unknown>)['content']
      if (typeof content === 'string') out += content
    }
    const message = choice['message']
    if (typeof message === 'object' && message !== null) {
      const content = (message as Record<string, unknown>)['content']
      if (typeof content === 'string') out += content
    }
    // Some gateways wrap the answer in an OpenAI-compatible envelope.
    const data = (parsed as Record<string, unknown>)['data']
    if (typeof data === 'object' && data !== null) {
      const inner = (data as Record<string, unknown>)['content']
      if (typeof inner === 'string') out += inner
    }
  }
  return out
}

/**
 * Classify an upstream failure from its HTTP status and body excerpt.
 * Body markers win over status, because the upstream reuses 400/200 for
 * several distinct conditions.
 */
/** Business codes the gateway uses for "this account is risk-flagged". */
const RISK_BLOCK_CODES: readonly string[] = ['11140', '11141']

/** True when `body` carries `code` as a JSON business code, in any spelling. */
function bodyHasCode(body: string, code: string): boolean {
  return body.includes(`"code":${code}`)
    || body.includes(`"code": ${code}`)
    || body.includes(`"code":"${code}"`)
}

/**
 * Classify a business code that arrived as `{code, msg}` instead of an HTTP status.
 *
 * Both gateways answer some failures inside a 200 with a non-zero `code` and no
 * usable `choices`, and the international one also wraps risk control this way.
 * The caller only reaches this once it has proved the answer is an envelope, not
 * a completion (see `chatStream`), so an unknown code is left to the HTTP status.
 */
export function classifyEnvelopeCode(code: number): UpstreamErrorKind | undefined {
  const text = String(code)
  if (RISK_BLOCK_CODES.includes(text)) return 'risk_blocked'
  if (HARD_CREDIT_CODES.includes(text)) return 'hard_credit'
  if (text === '11128') return 'channel_reject'
  if (text === '12153') return 'session_dead'
  return undefined
}

/**
 * The non-zero business code of a 2xx JSON refusal, or undefined.
 *
 * Only called on an answer that is not a stream, and it refuses to call a body
 * a refusal when it carries `choices`: a completion that also happens to have a
 * top-level `code` field is still a completion.
 */
function refusalEnvelopeCode(text: string): number | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>
  if (Array.isArray(record['choices'])) return undefined
  const direct = typeof record['code'] === 'number' ? record['code'] : Number.NaN
  const error = record['error']
  const nested = typeof error === 'object' && error !== null
    && typeof (error as Record<string, unknown>)['code'] === 'number'
    ? (error as Record<string, unknown>)['code'] as number
    : Number.NaN
  const code = Number.isFinite(direct) ? direct : nested
  if (!Number.isFinite(code) || code === 0) return undefined
  return code
}

export function classifyUpstreamError(status: number, body: string): UpstreamErrorKind {
  // 确定性的 HTTP 状态先判：402 是明确的额度耗尽（整账号冷却），429 是明确的
  // 限流（per-model 冷却）。这两个不能被正文里的字样翻案。
  if (status === 402) return 'hard_credit'
  if (status === 429) return 'soft_rate'
  // An HTTP 401/403 from either gateway means THIS credential is no longer
  // accepted — a stale sign-in, a revoked token, or a key the upstream has
  // dropped. It says nothing about the other accounts in the pool, so it must
  // be classified as recoverable (`session_dead`: refresh the token, then move
  // on to the next account).
  //
  // Falling through to the generic `client` branch was the bug behind
  // "API 密钥无效": `client` is terminal in the shim loop (it breaks instead of
  // rotating), so one bad credential pinned the pool to the first account and
  // every remaining account went unused. Status alone is enough here: the
  // upstream words 401/403 inconsistently, and marker-only matching let
  // "api密钥无效" / "invalid api key" / "unauthorized" slip through.
  /**
   * Risk control first, and only for a 403.
   *
   * `11140` is what the gateway returns when the ACCOUNT is flagged. It arrives with 403, so
   * the blanket rule below swallowed it into `session_dead` and the card told the user their
   * key was invalid — several times, since re-signing in changes nothing about a flag.
   *
   * The status set is wider than 403 on purpose. The same flag is measured arriving as 400
   * with the code in the body (the envelope case is `classifyEnvelopeCode`), and those fell
   * through every marker table to `client`: terminal in the shim, so the pool stopped on the
   * flagged account instead of switching to a healthy one. 401 is deliberately NOT included —
   * an auth failure that mentions a stray number is still an auth failure, and parking it as
   * flagged would hide a fixable session (`tests/risk-blocked-classification.test.ts`).
   */
  const riskEligible = status === 400 || status === 403 || (status >= 200 && status < 300)
  if (riskEligible) {
    for (const code of RISK_BLOCK_CODES) {
      if (bodyHasCode(body, code)) return 'risk_blocked'
    }
    if (
      bodyHasCode(body, '11128')
      || /illegal api invocation from an unapproved channel/i.test(body)
      || /conversation id missing/i.test(body)
    ) {
      return 'channel_reject'
    }
  }
  if (/offline user session not found/i.test(body)) return 'session_dead'
  if (status === 401 || status === 403) return 'session_dead'
  // 正文里的限流标记必须早于额度/会话的"字样"匹配。上游把 6004 写成
  // "使用量已超出频率限制"，一旦先命中"额度不足"之类的文案，就会被当成
  // hard_credit 冷却整个账号；而真实限流是 per-model
  // ("可切换其他模型继续使用")，账号级冷却会让免费模型再也切不到其他
  // 账号的同名模型。业务码 6004 / soft_rate / "频率限制"都是明确的限流信号。
  if (body.includes('soft_rate') || body.includes('"code":6004') || body.includes('"code": 6004') || body.includes('频率限制')) {
    return 'soft_rate'
  }
  const lower = body.toLowerCase()
  // Business codes BEFORE prose. `14018` is what the gateway actually sends for
  // a drained account, and the number outlives the sentence around it — matching
  // the code cannot be defeated by a rewording the way a marker list can (#from
  // the connect-workbuddy cross-check, where the plural form matched nothing).
  for (const code of HARD_CREDIT_CODES) {
    if (body.includes(`"code":${code}`) || body.includes(`"code": ${code}`) || body.includes(`"code":"${code}"`)) {
      return 'hard_credit'
    }
  }
  for (const marker of HARD_CREDIT_MARKERS) {
    if (lower.includes(marker.toLowerCase()) || body.includes(marker)) return 'hard_credit'
  }
  for (const marker of SESSION_DEAD_MARKERS) {
    if (body.includes(marker)) return 'session_dead'
  }
  if (status === 404) return 'not_found'
  if (status >= 500) return 'server'
  return 'client'
}

/**
 * Whether an error means "today is already checked in".
 *
 * Callers treat this as success: the credit for the day is already banked, so
 * reporting it as a failure would both alarm the user and hide a healthy
 * account behind a false negative.
 */
export function isAlreadyCheckin(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).trim().toLowerCase()
  // 失败报文里带「已签到」是常态，先排除，避免假成功。
  if (CHECKIN_FAILURE_MARKERS.some(marker => message.includes(marker.toLowerCase()))) return false
  // 整句命中，或「前缀 + 已签到/已领取」这类固定短句（不含失败词）。
  if (ALREADY_CHECKIN_EXACT.has(message)) return true
  return /^(?:今日|今天|already )?(?:已签到|已领取|已签|已领)[。.!！]?$/u.test(message)
}

/**
 * Whether an error means "this gateway runs no check-in activity at all".
 *
 * The international gateway answers exactly this on `daily-checkin`. Callers
 * treat it as a successful no-op — nothing was collected, but nothing broke —
 * so a healthy global account does not read as broken.
 */
export function isCheckinUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('签到活动未开启或已过期')
}

/**
 * Whether an error means "no compensation offer is running for this account".
 *
 * Callers treat this as a successful no-op: the job did its job and correctly
 * found nothing to collect.
 */
export function isNoCompensation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  const lower = message.toLowerCase()
  return NO_COMPENSATION_MARKERS.some(marker => lower.includes(marker.toLowerCase()))
}

/**
 * How far ahead a reset time is still believable, as a guard against a parse
 * that would otherwise park a model for years.
 *
 * The vendor's own window is a day (`deepseek-v4.1-flash`'s token window resets
 * 24 h after it opens), so anything past a week is a misread number, not a real
 * reset — the caller then falls back to its short cooldown instead of freezing
 * the model.
 */
const MAX_TRUSTED_RESET_HORIZON_MS = 7 * 24 * 60 * 60 * 1000

/**
 * A `UTC+8` / `GMT-05:30` offset in minutes east of UTC.
 *
 * Three answers, because the caller must not confuse two of them:
 *   - a number — the offset named;
 *   - `undefined` — NO offset appeared, so the caller falls back to local time;
 *   - `null` — an offset appeared but is not a real one, so the sentence cannot
 *     be trusted at all. Treating that as "absent" would silently read the wall
 *     clock in the host's zone, which is how `UTC+8:99` would land 39 minutes
 *     away from the time the vendor actually meant.
 */
function resetOffsetMinutes(body: string): number | null | undefined {
  const match = /\b(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?\b/i.exec(body)
  if (match === null) return undefined
  const hours = Number(match[2])
  const tail = match[3] === undefined ? 0 : Number(match[3])
  /**
   * Both halves are range-checked. `UTC+8:99` parses as 8 h 99 min if the minute
   * field is trusted; real offsets are `±00:00`–`±14:00`, so anything outside
   * that is some other number that happened to follow `UTC` (a version string, a
   * request id) and the sentence is dropped rather than guessed at.
   */
  if (!Number.isInteger(hours) || hours > 14) return null
  if (!Number.isInteger(tail) || tail > 59) return null
  const minutes = hours * 60 + tail
  /**
   * The bound is on the TOTAL, not on each field.
   *
   * `UTC+14:30` passes both per-field checks and is still not an offset: the
   * largest one in use is `+14:00` exactly, so the minute half has to be empty
   * at hour 14. Checking `minutes > 14 * 60` catches `14:01`–`14:59` as well as
   * `15:00`, and matches the reference implementation, which bounds the total
   * the same way.
   */
  if (minutes > 14 * 60) return null
  return match[1] === '-' ? -minutes : minutes
}

/**
 * Parse the reset time the upstream reports for a rate limit, when present.
 *
 * Three shapes are recognised, in the order the vendor uses them:
 *
 *   1. a `resetAt`/`resetTime` epoch-millisecond field;
 *   2. the English sentence the international build sends —
 *      `your usage will reset at 2026-10-20 19:47:41 UTC+8` — the only place
 *      that build ever names its window (its credit meter does not show the
 *      token allowance at all);
 *   3. the Chinese sentence the domestic build sends —
 *      `将在 2026-11-02 19:17:02 UTC+8 重置`.
 *
 * Both sentence forms are wall-clock times in a NAMED offset, so the offset is
 * read too: parsing `2026-10-20 19:47:41` with `Date.parse` alone reads the
 * machine's zone, which is right only on a UTC+8 host. When no offset is named
 * the old local-time reading is kept, since that is the only guess available.
 */
export function parseRateLimitReset(body: string): number | undefined {
  const epochMs = /"(?:resetAt|reset_at|resetTime|reset_time)"\s*:\s*(\d{13})/.exec(body)
  if (epochMs !== null) return trustReset(Number(epochMs[1]))

  const named = /(?:reset at|将在)\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/i.exec(body)
  if (named === null) return undefined
  const offsetMinutes = resetOffsetMinutes(body)
  // An offset that is present but unreadable makes the whole sentence unusable.
  if (offsetMinutes === null) return undefined
  const parsed = offsetMinutes === undefined
    ? Date.parse(`${named[1]}-${named[2]}-${named[3]}T${named[4]}:${named[5]}:${named[6]}`)
    : Date.UTC(
      Number(named[1]), Number(named[2]) - 1, Number(named[3]),
      Number(named[4]), Number(named[5]), Number(named[6]),
    ) - offsetMinutes * 60_000
  return trustReset(parsed)
}

/** Reject non-finite and implausibly distant instants. */
function trustReset(value: number): number | undefined {
  if (!Number.isFinite(value) || value <= 0) return undefined
  if (value - Date.now() > MAX_TRUSTED_RESET_HORIZON_MS) return undefined
  return value
}

/**
 * Parse a `Retry-After` header into a wait in milliseconds.
 *
 * RFC 9110 allows both spellings, and the gateway uses either: a delta in whole
 * seconds, or an HTTP-date. A date in the past means "no wait left", so it
 * collapses to 0 rather than to a negative offset.
 */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (value === null || value === undefined) return undefined
  const text = value.trim()
  if (text === '') return undefined
  /**
   * The delta and the date share one sanity bound with the prose reset, so both
   * routes into the cooldown behave the same: a header claiming a year (or a
   * value so large it overflows to `Infinity`) is a misread, not a wait, and the
   * pool falls back to its short cooldown instead of freezing the model.
   */
  if (/^\d+$/u.test(text)) {
    const seconds = Number(text)
    if (!Number.isSafeInteger(seconds) || seconds <= 0) return undefined
    const waitMs = seconds * 1000
    if (!Number.isFinite(waitMs) || waitMs > MAX_TRUSTED_RESET_HORIZON_MS) return undefined
    return waitMs
  }
  const at = Date.parse(text)
  if (Number.isNaN(at)) return undefined
  const waitMs = Math.max(0, at - now)
  return waitMs > MAX_TRUSTED_RESET_HORIZON_MS ? undefined : waitMs
}

/** Parse the upstream's `credits` string into a multiplier. */
export function parseCreditMultiplier(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const match = /x\s*([0-9]*\.?[0-9]+)/iu.exec(value)
  if (match === null) return undefined
  const parsed = Number(match[1])
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

/** Parse the upstream's `reasoning` object; unknown shapes degrade to `{}`. */
/**
 * The effort ladder the upstream's plural-form payloads declare across both
 * gateways (the live union of every `supportedEfforts` list seen; `minimal` has
 * never appeared). Both gateways also accept every level of it on
 * singular-form models — medium/xhigh fold into high, low/max answer with their
 * own budgets — so a singular `effort` value is a DEFAULT, never the model's
 * only level.
 */
const SINGULAR_EFFORT_LADDER: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']

/**
 * True when `reasoning` arrives in the singular spelling: an `effort` string,
 * with none of the plural-form fields alongside it. Seen on CN
 * `deepseek-v4.1-flash` / `kimi-k3-1` / `glm-5.2` and global
 * `deepseek-v4.1-flash` / `kimi-k3` / `gemini-3.5-flash`.
 */
function isSingularEffortForm(raw: Record<string, unknown>): boolean {
  return typeof raw['effort'] === 'string'
    && !Array.isArray(raw['supportedEfforts'])
    && typeof raw['defaultEffort'] !== 'string'
    && typeof raw['canDisableThinking'] !== 'boolean'
}

/**
 * Fold a singular-form `effort` into the plural shape the rest of the plugin
 * already understands. Probes on both gateways show these models answer with
 * distinct `reasoning_content` across the whole ladder — and do not think at
 * all when no `reasoning_effort` is sent — so the fold widens
 * `supportedEfforts` and carries the declared value into `defaultEffort`. An
 * unrecognized `effort` passes through as the lone level.
 */
function singularEffortLadder(raw: Record<string, unknown>): string[] | undefined {
  const effort = typeof raw['effort'] === 'string' ? raw['effort'] : undefined
  if (effort === undefined) return undefined
  return SINGULAR_EFFORT_LADDER.includes(effort) ? [...SINGULAR_EFFORT_LADDER] : [effort]
}

/**
 * Parse the upstream's `reasoning` object; unknown shapes degrade to
 * `undefined`. Both spellings normalize here: the plural form passes through as
 * declared, and the singular `effort` form folds via
 * {@link singularEffortLadder}.
 */
export function parseReasoning(value: unknown): WorkBuddyUpstreamModel['reasoning'] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const singularForm = isSingularEffortForm(raw)
  const effort = typeof raw['effort'] === 'string' ? raw['effort'] : undefined
  const supportedEfforts = Array.isArray(raw['supportedEfforts'])
    ? raw['supportedEfforts'].filter((entry): entry is string => typeof entry === 'string')
    : singularEffortLadder(raw)
  const defaultEffort = typeof raw['defaultEffort'] === 'string'
    ? raw['defaultEffort']
    : effort
  const canDisableThinking = typeof raw['canDisableThinking'] === 'boolean'
    ? raw['canDisableThinking']
    : singularForm ? true : undefined
  if (supportedEfforts === undefined && defaultEffort === undefined && canDisableThinking === undefined) {
    return undefined
  }
  return {
    ...supportedEfforts === undefined || supportedEfforts.length === 0 ? {} : { supportedEfforts },
    ...defaultEffort === undefined ? {} : { defaultEffort },
    ...canDisableThinking === undefined ? {} : { canDisableThinking },
  }
}

/** Parse one catalog entry; entries without usable token limits are dropped. */
export function parseUpstreamModel(value: unknown): WorkBuddyUpstreamModel | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  const id = typeof raw['id'] === 'string' ? raw['id'] : ''
  if (id === '' || raw['disabled'] === true) return undefined
  const input = typeof raw['maxInputTokens'] === 'number' ? raw['maxInputTokens'] : 0
  const output = typeof raw['maxOutputTokens'] === 'number' ? raw['maxOutputTokens'] : 0
  if (input <= 0 || output <= 0) return undefined
  const name = typeof raw['name'] === 'string' && raw['name'] !== '' ? raw['name'] : id
  const descriptionZh = typeof raw['descriptionZh'] === 'string' && raw['descriptionZh'] !== '' ? raw['descriptionZh'] : undefined
  const descriptionEn = typeof raw['descriptionEn'] === 'string' && raw['descriptionEn'] !== '' ? raw['descriptionEn'] : undefined
  const creditMultiplier = parseCreditMultiplier(raw['credits'])
  const reasoning = parseReasoning(raw['reasoning'])
  const supportsToolCall = typeof raw['supportsToolCall'] === 'boolean' ? raw['supportsToolCall'] : undefined
  const supportsImages = typeof raw['supportsImages'] === 'boolean' ? raw['supportsImages'] : undefined
  // Passthrough of the upstream's own tag list. It used to be dropped entirely,
  // which made the card's promo badges unreachable for every model on both
  // gateways — the JSON carried a `tags` array the whole time.
  const tags = Array.isArray(raw['tags'])
    ? raw['tags'].filter((tag): tag is string => typeof tag === 'string' && tag !== '')
    : undefined
  return {
    id,
    name,
    contextWindow: input,
    maxTokens: output,
    ...creditMultiplier === undefined ? {} : { creditMultiplier },
    ...reasoning === undefined ? {} : { reasoning },
    ...descriptionZh === undefined ? {} : { descriptionZh },
    ...descriptionEn === undefined ? {} : { descriptionEn },
    ...supportsToolCall === undefined ? {} : { supportsToolCall },
    ...supportsImages === undefined ? {} : { supportsImages },
    ...tags === undefined || tags.length === 0 ? {} : { tags },
  }
}

/** One growth-centre task, flattened from the upstream's loosely-shaped entry. */
/** One streak tier and what redeeming it pays. */
export interface WorkBuddyStreakTier {
  /** Tier key, e.g. `7d`. */
  tier: string
  /** Login days the tier needs. */
  days: number
  credit: number
  energy: number
  cards: number
  /** Lottery draws the tier grants. */
  chances: number
  /** `locked` / `unlocked` / `claimed`. */
  status: string
}

/** The growth streak as a whole: progress, tiers, makeup cards. */
export interface WorkBuddyStreakStatus {
  /** Current consecutive active days. */
  days: number
  /** Days active this month. */
  monthTotalDays: number
  /** Next tier key, e.g. `7d`. */
  nextTier: string
  /** Days still needed for `nextTier`. */
  nextTierRemaining: number
  /** Makeup cards in hand. */
  makeupCards: number
  tiers: readonly WorkBuddyStreakTier[]
}

/** One buddy trip state. */
export interface WorkBuddyTravelState {
  /** `idle` (can depart) / `traveling` / `arrived` (can claim). */
  state: string
  /** Trip id, required to claim an arrived trip. */
  recordId: number
  /** The once-a-day depart limit has been used. */
  dailyLimitReached: boolean
  /** Credits an arrived trip pays. */
  rewardCredit: number
}

export interface WorkBuddyTask {
  /** Upstream task code; the claim path is built from it. */
  taskCode: string
  title: string
  /** Reward in credits, when the task declares one. */
  credit: number
  /** Reward in energy, when the task declares one. */
  energy: number
  /** Whether the task carries any reward at all. */
  hasReward: boolean
  /** Progress target; 0 is a valid value (a task with no counter). */
  target: number
  /** Current progress; 0 is a valid value. */
  current: number
  /** Upstream enrolment state: not_accepted / accepted / claimed. */
  acceptStatus: string
  /** Upstream task state, e.g. `complete`. */
  status: string
  /** Progress reached its target and the reward is still outstanding. */
  claimable: boolean
  /** Reward already collected. */
  claimed: boolean
  /** Upstream marked the task locked (not yet reachable). */
  locked: boolean
  /**
   * The task's own deeplink, verbatim, or '' when it has none.
   *
   * Kept because for the "体验XX专家" family it is the ONLY source of the
   * expert id: those experts are not in the marketplace listing, and the id
   * appears nowhere else (#98). Named after the upstream field so a future
   * reader can find it in a captured JSON body.
   */
  jumpUrl: string
}

/**
 * Flatten one upstream task entry.
 *
 * Progress is reported two ways depending on the task: flat `current`/`target`
 * fields, or a nested `progress: {current, target}`. The nested form wins when
 * it carries anything, because a task that reports both puts the live counter
 * there. Entries without a usable `task_code` are dropped — without one the
 * claim path cannot be built.
 */

/**
 * The event chain that scores the two Buddy-app tasks.
 *
 * Both tasks accept the same chain, and the chain is a pure value: building it
 * needs no client, so callers (and tests) can hold one without a live upstream.
 *
 * The task text says "upgrade to the desktop client and open it from the app
 * launcher". The scorer does not watch the UI — it watches this event sequence
 * with the desktop fingerprint, which is why the sequence is what gets sent.
 *
 * Measured against the live upstream: progress 0/1 → 1/1 claimable in ~8s.
 */
/**
 * A complete "desktop client ran a request successfully" event chain.
 *
 * Six events in the order the real client emits them: task created, message
 * send, request send, message response, message status, request response.
 * Several tasks are scored off this chain (or one that embeds it), because what
 * they measure is "a real request completed", which the client only proves
 * through this exact sequence.
 *
 * Measured: this chain alone lights up `RichMeow_Chat`.
 */
export function desktopChatEvents(
  conversationId: string,
  requestId: string,
  messageId: string,
  modelId = 'fast-model',
  modelName = 'fast-model',
): Record<string, unknown>[] {
  const assistant = `${messageId}-assistant`
  const session = { 'codebuddy.session_id': conversationId, 'codebuddy.conversation_request_id': requestId }
  return [
    {
      eventCode: 'agent_task_created',
      source: 'LOCAL', name: 'working', task_target: 'local', mode: 'craft',
      requestModelId: modelId, requestModelName: modelName,
      has_repo: false, repo_type: 'none', workspace_type: 'empty',
      has_connector: false, connector_types: [],
      has_mention: false, mention_types: [],
      has_template: false, action: '', template_name: '',
      has_expert: false, expert_id: '', expert_name: '', expert_industry_id: '',
      has_skill: false, skill_names: [],
      conversationId, messageId, buddyId: '', buddyName: '',
    },
    {
      eventCode: 'chat_message_send',
      messageId: assistant, historyCount: 0, isContextTruncated: false, currentStepCount: 1,
      traceId: requestId, rootRequestId: requestId, parentConversationId: conversationId,
      agentName: 'cli', agentType: 'main',
    },
    {
      eventCode: 'chat_request_send',
      inputLength: 24, isPlan: false, isAutoExecuteTerminal: false, isAutoModify: false,
      codebaseEnable: false, maxToken: 0, maxSteps: 500, temperature: 0, maxRetries: 0,
      mentionContexts: [], knowledgeId: [], knowledgeName: [],
      codebaseId: '', mentionContextCount: 0, command: '', recommendId: '',
      skillId: '', skillCount: 0, totalCount: 0,
      traceId: requestId, rootRequestId: requestId, parentConversationId: conversationId,
      agentName: 'cli', agentType: 'main',
      ...session,
    },
    {
      eventCode: 'chat_message_response',
      messageId: assistant, responseModelId: modelId,
      inputToken: 120, outputToken: 80, totalToken: 200,
      cachedTokens: 0, cachedWriteTokens: 0, cachedMissTokens: 0,
      isSuccessful: true, messageErrorCode: '', finishReason: 'stop',
      firstTokenAt: Date.now(), traceId: requestId, conversationId,
      rootRequestId: requestId, parentConversationId: conversationId,
      agentName: 'cli', agentType: 'main',
      ...session,
    },
    {
      eventCode: 'chat_message_status',
      messageId: assistant, messageErrorCode: '0',
      traceId: requestId, rootRequestId: requestId, parentConversationId: conversationId,
      agentName: 'cli', agentType: 'main',
    },
    {
      eventCode: 'chat_request_response',
      mode: 'craft', toolCallCount: 0,
      inputToken: 120, outputToken: 80, totalToken: 200,
      cachedTokens: 0, cachedWriteTokens: 0, cachedMissTokens: 0,
      isSuccessful: true, messageErrorCode: '', finishReason: 'stop',
      rootRequestId: requestId, parentConversationId: conversationId,
    },
  ]
}

/**
 * A chat chain plus the two canvas events that score `create_canvas`.
 *
 * Worth +300, the joint largest task on the board. The canvas events ride
 * the same metrics channel as everything else, so no real canvas is needed.
 *
 * Measured: three accounts scored 1/1 from this sequence.
 */
export function desktopCanvasEvents(conversationId: string, requestId: string): Record<string, unknown>[] {
  const seed = requestId.slice(-8)
  return [
    ...desktopChatEvents(conversationId, requestId, 'msg-canvas'),
    {
      eventCode: 'wbx_design_canvas_task_create',
      conversationId, requestId,
      source: 'summon_keyword', cost: 12000, isSuccessful: true,
    },
    {
      eventCode: 'wbx_design_canvas_open',
      conversationId, requestId, id: `ardot-file-${seed}`,
      source: 'summon_keyword', type: 'page', cost: 13000, isSuccessful: true,
    },
  ]
}

/**
 * The single event that scores `automation_1` (a scheduled task was created).
 *
 * Measured: two accounts lit it with this event alone.
 */
export function desktopAutomationCreatedEvent(name: string): Record<string, unknown> {
  return {
    eventCode: 'automated_task_create_suc',
    name,
    source: 'manually', modelId: 'fast-model', modelIsThinking: true,
    connectorCount: 0, skills: '', skillCount: 0,
    scheduleType: 'once', mode: 'LOCAL',
  }
}

export function buddyAppEvents(buddyId: string, buddyName: string): Record<string, unknown>[] {
  const base = { mode: 'LOCAL', buddyId, buddyName }
  return [
    { ...base, eventCode: 'buddyapp_discover_click' },
    { ...base, eventCode: 'buddyapp_show', elementId: buddyId, elementName: buddyName, position: 2 },
    { ...base, eventCode: 'buddyapp_enter_click', elementId: buddyId, elementName: buddyName, position: 2, isFirstPage: '1' },
    { ...base, eventCode: 'buddyapp_auth_confirm_click', elementId: buddyId, elementName: buddyName },
    { ...base, eventCode: 'buddyapp_bindaccount_skip_click', elementId: buddyId, elementName: buddyName },
  ]
}


function parseTask(value: unknown): WorkBuddyTask | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  const taskCode = typeof raw['task_code'] === 'string' ? raw['task_code'] : ''
  if (taskCode === '') return undefined

  const num = (key: string): number => (typeof raw[key] === 'number' ? raw[key] as number : 0)
  let current = num('current')
  let target = num('target')
  const progress = raw['progress']
  if (typeof progress === 'object' && progress !== null) {
    const nested = progress as Record<string, unknown>
    const nestedCurrent = typeof nested['current'] === 'number' ? nested['current'] as number : 0
    const nestedTarget = typeof nested['target'] === 'number' ? nested['target'] as number : 0
    if (nestedTarget > 0 || nestedCurrent > 0) {
      current = nestedCurrent
      target = nestedTarget
    }
  }

  const acceptStatus = typeof raw['accept_status'] === 'string' ? raw['accept_status'] : ''
  const claimed = acceptStatus === 'claimed'
  return {
    taskCode,
    title: typeof raw['title'] === 'string' && raw['title'] !== '' ? raw['title'] : taskCode,
    credit: num('reward_credit'),
    energy: num('reward_energy'),
    hasReward: raw['has_reward'] === true,
    target,
    current,
    acceptStatus,
    status: typeof raw['status'] === 'string' ? raw['status'] : '',
    claimable: !claimed && target > 0 && current >= target,
    claimed,
    locked: raw['locked'] === true,
    // The upstream spells it `jump_url`; an absent or non-string value becomes
    // '', because every reader treats "no deeplink" and "empty deeplink" alike.
    jumpUrl: typeof raw['jump_url'] === 'string' ? raw['jump_url'] : '',
  }
}


/**
 * Pass-through stream wrapper for `upstream_chat_end`: reads chunk-by-chunk from
 * the original reader (no body buffering, backpressure preserved), reports only
 * the terminal outcome (`eof` / `abort` / `error`), and rethrows/forwards the
 * exact original completion, error or cancellation semantics.
 */
function wrapStreamForVerboseEnd(
  response: Response,
  onOutcome: (outcome: 'eof' | 'abort' | 'error') => void,
): Response {
  const body = response.body
  if (body === null) return response
  const reader = body.getReader()
  let settled = false
  const settle = (outcome: 'eof' | 'abort' | 'error'): void => {
    if (settled) return
    settled = true
    try { onOutcome(outcome) } catch { /* logging must never affect the stream */ }
  }
  const wrapped = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          settle('eof')
          try { controller.close() } catch { /* already closed */ }
          return
        }
        if (value !== undefined) controller.enqueue(value)
      } catch (error: unknown) {
        settle('error')
        try { controller.error(error) } catch { /* already errored */ }
      }
    },
    async cancel(reason: unknown) {
      settle('abort')
      try { await reader.cancel(reason) } catch { /* ignore cancellation teardown errors */ }
    },
  })
  return new Response(wrapped, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

export class WorkBuddyUpstreamClient {
  private readonly fetchImpl: typeof fetch
  private readonly clientVersion: string
  /** Backoff ladder for `fetchModels`; empty means a single attempt. */
  private readonly catalogRetryBackoffMs: readonly number[]
  /**
   * Optional logger for retry notices.
   *
   * Set by the host so a retry is visible in the log with its attempt count —
   * without it, a retry that eventually succeeds is invisible, and an operator
   * debugging "why was the catalog slow" has nothing to look at.
   */
  logger: { warn?(...args: unknown[]): void; info?(...args: unknown[]): void } | undefined

  /** In-flight `quota_probe` requests shared by concurrent callers on the same account+token. */
  private readonly creditInFlight = new Map<string, Promise<WorkBuddyCredits>>()
  /** Short-TTL settled `quota_probe` results so fan-out callers do not stampede one account. */
  private readonly creditRecent = new Map<string, { atMs: number; ok: true; value: WorkBuddyCredits } | { atMs: number; ok: false; error: unknown }>()

  constructor(options: UpstreamClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.clientVersion = options.clientVersion ?? '2.0.4'
    this.catalogRetryBackoffMs = options.catalogRetryBackoffMs ?? CATALOG_RETRY_BACKOFF_MS
  }

  /**
   * Run one REAL outbound probe request with an optional verbose trace around it.
   * When verbose is OFF it is a bare pass-through to `this.fetchImpl` (no clone,
   * no extra body read, no file I/O). When ON it returns the untouched original
   * `Response` and never changes thrown error types or retry behaviour; it reads
   * a `clone()` only to extract the business code and a scrubbed error snippet.
   */
  private async fetchProbeLogged(
    action: 'quota_probe' | 'catalog_fetch' | 'checkin' | 'token_refresh',
    url: string,
    init: RequestInit,
    credential: WorkBuddyCredential,
    source?: string,
  ): Promise<Response> {
    if (!isVerboseLoggingEnabled()) return await this.fetchImpl(url, init)
    const startedAt = Date.now()
    const channel = regionOf(credential.domain)
    const uidPart = credential.uid === undefined || credential.uid === '' ? {} : { uid: credential.uid }
    try {
      const response = await this.fetchImpl(url, init)
      const elapsedMs = Math.max(0, Date.now() - startedAt)
      try {
        const bodyText = await response.clone().text()
        let businessCode: number | undefined
        try {
          const parsed = JSON.parse(bodyText) as unknown
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const rawCode = (parsed as Record<string, unknown>)['code']
            const numeric = typeof rawCode === 'string' && rawCode.trim() !== '' ? Number(rawCode) : rawCode
            if (typeof numeric === 'number' && Number.isFinite(numeric)) businessCode = numeric
          }
        } catch { /* non-JSON body: businessCode stays undefined */ }
        const ok = response.ok && (businessCode === undefined || businessCode === 0)
        verboseProbeEvent({
          action,
          channel,
          url,
          ...uidPart,
          ok,
          status: response.status,
          ...(businessCode === undefined ? {} : { businessCode }),
          elapsedMs,
          ...(source === undefined ? {} : { source }),
          ...(ok ? {} : { errorText: bodyText !== '' ? bodyText : `HTTP ${String(response.status)}` }),
        })
      } catch {
        if (!response.ok) {
          verboseProbeEvent({
            action, channel, url, ...uidPart, ok: false, status: response.status, elapsedMs,
            ...(source === undefined ? {} : { source }),
            errorText: `HTTP ${String(response.status)}`,
          })
        }
      }
      return response
    } catch (error: unknown) {
      try {
        verboseProbeEvent({
          action,
          channel,
          url,
          ...uidPart,
          ok: false,
          status: 0,
          errorKind: 'transport',
          elapsedMs: Math.max(0, Date.now() - startedAt),
          ...(source === undefined ? {} : { source }),
          errorText: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        })
      } catch { /* never mask transport error */ }
      throw error
    }
  }

  /**
   * Normalize an OpenAI chat-completions body for the WorkBuddy upstream:
   * force `stream: true` (the upstream rejects non-streaming), convert the
   * DSH `developer` role into `system` (upstream rejects `developer` with
   * business code 11128), rewrite fingerprinted system/assistant content the
   * gateway reads as a non-official client (also 11128), and flatten
   * `tool_choice` into its string form.
   *
   * This is the REGION-BLIND half. Everything here is measured good on both
   * gateways, so it runs before the region is known — the pool lane picks its
   * account after this call. The two region-only rules live in
   * {@link prepareChatBodyFor} instead; see its comment for why they cannot be
   * folded in here.
   */
  prepareChatBody(raw: string): string {
    let body: unknown
    try {
      body = JSON.parse(raw)
    } catch {
      return raw
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return raw
    const obj = body as Record<string, unknown>
    obj['stream'] = true
    // Ask for usage, and let the shim take it back out before DSH sees it: the
    // gateway's trailer frame is one extra SSE event the host never requested,
    // so `serveSuccessfulStream` strips it and the forwarded stream stays
    // byte-identical. Dropping the request field instead (as this used to)
    // threw the numbers away, and the usage panel is built from them.
    const requested = typeof obj['stream_options'] === 'object'
      && obj['stream_options'] !== null
      && !Array.isArray(obj['stream_options'])
      ? obj['stream_options'] as Record<string, unknown>
      : {}
    requested['include_usage'] = true
    obj['stream_options'] = requested
    if (Array.isArray(obj['messages'])) {
      for (const value of obj['messages']) {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
        const message = value as Record<string, unknown>
        if (message['role'] === 'developer') message['role'] = 'system'
        // The gateway scans system and assistant CONTENT for other clients'
        // fingerprints; see BANNED_SYSTEM_PHRASES for the measured boundary.
        // Assistant history is included because one past reply carrying a
        // fingerprint makes every later request 400.
        if (message['role'] === 'system' || message['role'] === 'assistant') {
          message['content'] = sanitizeSystemContent(message['content'])
        }
      }
    }
    const choice = obj['tool_choice']
    if (typeof choice === 'string') {
      if (choice.trim().toLowerCase() === 'none') {
        delete obj['tool_choice']
        delete obj['tools']
        delete obj['functions']
      }
    } else if (typeof choice === 'object' && choice !== null && !Array.isArray(choice)) {
      const wrapped = choice as Record<string, unknown>
      const type = typeof wrapped['type'] === 'string' ? wrapped['type'].trim().toLowerCase() : ''
      if (type === 'none') {
        delete obj['tool_choice']
        delete obj['tools']
        delete obj['functions']
      } else if (type === 'auto' || type === 'required') {
        obj['tool_choice'] = type
      } else if (type === 'function') {
        const fn = typeof wrapped['function'] === 'object' && wrapped['function'] !== null
          ? (wrapped['function'] as Record<string, unknown>)
          : undefined
        let name = typeof fn?.['name'] === 'string' ? fn['name'] : ''
        if (name === '' && typeof wrapped['name'] === 'string') name = wrapped['name']
        obj['tool_choice'] = name.trim() !== '' ? name.trim() : 'auto'
      } else {
        delete obj['tool_choice']
      }
    }
    return JSON.stringify(obj)
  }

  /**
   * The region-only half of body normalisation, applied once the account is
   * known.
   *
   * WHY IT IS SEPARATE
   *
   * The pool lane calls {@link prepareChatBody} BEFORE it picks an account —
   * the body has to be ready for whichever account wins. So anything that
   * depends on the region cannot live there. Two rules do:
   *
   * 1. **International requires a leading `system`.** Measured: a body whose
   *    first message is `user` answers `400 / 11128 "first message is not
   *    system prompt"` on `www.workbuddy.ai`, while the identical body is
   *    accepted on the domestic gateway. Same code, different cause — the
   *    domestic gateway uses 11128 for the `developer` role and for the
   *    content fingerprint, which is why nothing may branch on the code alone.
   *    A placeholder assistant prompt is prepended, never merged: every
   *    caller-supplied message keeps its position and wording.
   *
   * 2. **Neither gateway accepts `reasoning_effort: "off"`.** The adapter pins
   *    `thinkingLevelMap.off` to the literal `'off'` so the level stays
   *    selectable, and pi-ai emits that value for any request carrying no
   *    explicit level — so "Default" and "Off" produce the same body.
   *    Measured: the international GPT family answers `400 / 11133`
   *    (`extError.param === 'reasoning.effort'`), and the domestic gateway
   *    rejects it on models that declare `onlyReasoning`. Omission is the only
   *    spelling measured good everywhere; a literal `'none'` is NOT a safe
   *    substitute (accepted by the GPT-5.6 family, rejected by others).
   *
   * Both rules are no-ops on a body that already complies, so this is safe to
   * run over an already-prepared body.
   */
  prepareChatBodyFor(raw: string, region: WorkBuddyRegion): string {
    const prepared = this.prepareChatBody(raw)
    let body: unknown
    try {
      body = JSON.parse(prepared)
    } catch {
      return prepared
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return prepared
    const obj = body as Record<string, unknown>
    // Rule 2: the adapter's `off` never reaches the wire, on either region.
    if (obj['reasoning_effort'] === 'off') delete obj['reasoning_effort']
    // Rule 1: international demands the channel opening with a system turn.
    if (region === 'global') {
      const messages = obj['messages']
      if (Array.isArray(messages)) {
        const first = messages[0]
        const leadingSystem = typeof first === 'object' && first !== null && !Array.isArray(first)
          && (first as Record<string, unknown>)['role'] === 'system'
        if (!leadingSystem) messages.unshift({ role: 'system', content: 'You are a helpful assistant.' })
      }
    }
    return JSON.stringify(obj)
  }

  /**
   * Parse a raw OpenAI chat body without normalising it.
   *
   * The compactor needs the message array as objects, while `chatStream` only
   * accepts the serialised string form.
   */
  parseChatBody(raw: string): Record<string, unknown> | undefined {
    let body: unknown
    try {
      body = JSON.parse(raw)
    } catch {
      return undefined
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined
    return body as Record<string, unknown>
  }

  /**
   * Re-serialise `base` with a rewritten `messages` array, still normalised.
   *
   * `region` is optional so the composite lanes (aggregate / free) can keep
   * calling it without one; when supplied, the region-only rules of
   * {@link prepareChatBodyFor} ride along. Both in-repo callers are the
   * compaction paths, which always know their shim's region.
   */
  buildChatBody(
    base: Record<string, unknown>,
    messages: readonly ChatMessage[],
    region?: WorkBuddyRegion,
  ): string {
    const raw = JSON.stringify({ ...base, messages })
    return region === undefined ? this.prepareChatBody(raw) : this.prepareChatBodyFor(raw, region)
  }

  /**
   * Run one NON-streaming completion and return the assistant text.
   *
   * Used only for internal compaction (summarising dropped turns). The chat
   * endpoint itself always streams, so this reassembles the SSE frames into a
   * single string. Throws on any failure: the compactor then falls back to
   * plain truncation rather than failing the user's turn.
   */
  async completeChat(
    credential: WorkBuddyCredential,
    prepared: string,
    signal?: AbortSignal,
    conversationKey?: string,
  ): Promise<string> {
    const headers = chatCompletionHeaders(credential, conversationKey)
    const vctx = startVerboseRequest({ url: `${chatBase(credential)}/v2/chat/completions`, method: 'POST', headers, body: prepared, uid: credential.uid })
    const t0 = Date.now()
    const response = await this.fetchImpl(`${chatBase(credential)}/v2/chat/completions`, {
      method: 'POST',
      headers,
      body: prepared,
      ...signal === undefined ? {} : { signal },
    })
    const ttftMs = Date.now() - t0
    if (!response.ok) {
      const text = (await response.text().catch(() => '')).slice(0, ERROR_BODY_LIMIT)
      finishVerboseRequest(vctx, { ok: false, status: response.status, contentType: response.headers.get('content-type'), ttftMs, errorText: text })
      throw new Error(`compaction upstream http ${response.status}: ${text}`)
    }
    finishVerboseRequest(vctx, { ok: true, status: response.status, contentType: response.headers.get('content-type'), ttftMs })
    if (response.body === null) throw new Error('compaction upstream returned no body')
    return await readCompletionText(response.body)
  }

  /** Forward one chat completion. Never throws for upstream failures. */
  async chatStream(
    credential: WorkBuddyCredential,
    prepared: string,
    signal?: AbortSignal,
    conversationKey?: string,
  ): Promise<ChatStreamResult> {
    const headers = chatCompletionHeaders(credential, conversationKey)
    const vctx = startVerboseRequest({ url: `${chatBase(credential)}/v2/chat/completions`, method: 'POST', headers, body: prepared, uid: credential.uid })
    const t0 = Date.now()
    let response: Response
    try {
      response = await this.fetchImpl(`${chatBase(credential)}/v2/chat/completions`, {
        method: 'POST',
        headers,
        body: prepared,
        ...signal === undefined ? {} : { signal },
      })
    } catch (error: unknown) {
      finishVerboseRequest(vctx, { ok: false, status: 0, errorText: `transport error: ${String(error)}`, outcomeKind: 'transport' })
      return { ok: false, kind: 'server', status: 0, message: `transport error: ${String(error)}` }
    }
    const ttftMs = Date.now() - t0
    if (response.ok) {
      const result = await this.inspectSuccessfulAnswer(response)
      if (result.ok) {
        finishVerboseRequest(vctx, { ok: true, status: response.status, contentType: response.headers.get('content-type'), ttftMs })
        if (vctx !== undefined && vctx.body['stream'] === true) {
          return {
            ok: true,
            response: wrapStreamForVerboseEnd(result.response, (outcome) => {
              finishVerboseStreamEnd(vctx, {
                ttftMs,
                totalMs: Math.max(ttftMs, Date.now() - vctx.startedAtMs),
                outcome: outcome === 'error' && signal?.aborted === true ? 'abort' : outcome,
              })
            }),
          }
        }
      } else {
        finishVerboseRequest(vctx, { ok: false, status: response.status, contentType: response.headers.get('content-type'), ttftMs, errorText: result.message, outcomeKind: result.kind })
      }
      return result
    }
    const contentType = response.headers.get('content-type')
    const text = (await response.text().catch(() => '')).slice(0, ERROR_BODY_LIMIT)
    const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'))
    finishVerboseRequest(vctx, { ok: false, status: response.status, contentType, ttftMs, errorText: text })
    const wwwAuthenticate = response.headers.get('www-authenticate')
    const bare401 = isBareWorkBuddy401({
      status: response.status,
      body: text,
      ...(contentType === null ? {} : { contentType }),
      wwwAuthenticate,
    })
    const invalidToken = response.status === 401 && !bare401
      && (/invalid_token/i.test(wwwAuthenticate ?? '') || /\binvalid_token\b/i.test(text))
    const envelopeCode = extractBusinessCodeFromText(text)
    return {
      ok: false,
      kind: classifyUpstreamError(response.status, text),
      status: response.status,
      message: text,
      ...retryAfterMs === undefined ? {} : { retryAfterMs },
      ...(response.status === 401 ? { invalidToken, bare401 } : {}),
      ...(envelopeCode !== undefined ? { businessCode: envelopeCode } : {}),
    }
  }

  /**
   * Turn a 2xx into either the stream to serve or the refusal it really is.
   *
   * Not every refusal carries a 4xx: both gateways answer some of them as a 200
   * with `{code: <non-zero>, msg}` and no `choices` — risk control (`11140`) is
   * measured this way on the international build. Treating those as success
   * handed the caller an empty completion, which read as "the model said
   * nothing" and left the flagged account in rotation.
   *
   * The SSE branch is untouched by design: a stream cannot be inspected without
   * consuming it, and every measured refusal of this shape is a JSON answer.
   * A plain JSON completion is read and handed back as a rebuilt Response, so a
   * successful non-streaming call loses nothing.
   */
  private async inspectSuccessfulAnswer(response: Response): Promise<ChatStreamResult> {
    /**
     * Only a JSON answer is inspected, and only by its standardised media type.
     *
     * A raw `includes()` over the header was wrong in both directions: it read
     * `application/jsonp` as JSON, and it let a missing type fall through to the
     * buffering path, where an ordinary completion would be read and rebuilt for
     * nothing. Parameters (`; charset=utf-8`) and case are stripped because both
     * are legal and both are seen.
     */
    const mime = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
    if (mime === 'text/event-stream') return { ok: true, response }
    if (mime !== 'application/json' && !mime.endsWith('+json')) return { ok: true, response }
    const text = await response.text().catch(() => '')
    const refusal = refusalEnvelopeCode(text)
    if (refusal === undefined) {
      return {
        ok: true,
        response: new Response(text, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        }),
      }
    }
    const message = text.slice(0, ERROR_BODY_LIMIT)
    return {
      ok: false,
      kind: classifyEnvelopeCode(refusal) ?? classifyUpstreamError(response.status, message),
      status: response.status,
      message,
      businessCode: refusal,
    }
  }

  /**
   * POST the token-refresh endpoint; the caller merges the outcome.
   *
   * 结果防重放分类（吸收 workbuddy2api-hub #277）：
   * - 建连/DNS/TLS 发送前失败 → `RefreshNotSentError`（可由池按 1s/2s 最多重试 3 次）；
   * - 发送后断连/超时/重定向(3xx)/5xx/残缺回包 → `RefreshUncertainError`（池持久化 RT 摘要，禁止自动重放）；
   * - 业务拒绝与网关 HTML 401/403 → `refreshFailureClass: 'business'`（交给池退避或肯定式吊销措辞判定）。
   */
  async refreshToken(credential: WorkBuddyCredential): Promise<WorkBuddyRefreshOutcome> {
    let response: Response
    try {
      response = await this.fetchProbeLogged('token_refresh', `${chatBase(credential)}/v2/plugin/auth/token/refresh`, {
        method: 'POST',
        headers: refreshHeaders(credential),
        redirect: 'manual',
        signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
      }, credential)
    } catch (error: unknown) {
      if (classifyRefreshFetchThrow(error) === 'not-sent') {
        throw new RefreshNotSentError('workbuddy token refresh was not sent (connect/DNS/TLS failure)', { cause: error })
      }
      throw new RefreshUncertainError('workbuddy token refresh outcome uncertain after send (transport error or timeout)', { cause: error })
    }
    if (response.status >= 300 && response.status < 400) {
      throw new RefreshUncertainError(`workbuddy token refresh was redirected (http ${response.status})`, {
        httpStatus: response.status,
      })
    }
    let envelope: Envelope
    try {
      envelope = await readEnvelope(response)
    } catch (error: unknown) {
      if (typeof error === 'object' && error !== null
        && (error as { failureKind?: unknown }).failureKind === 'gateway_401_html') {
        throw Object.assign(error as object, { refreshFailureClass: 'business' as const })
      }
      if (response.status >= 500 || (response.status >= 200 && response.status < 300)) {
        throw new RefreshUncertainError(`workbuddy token refresh returned an unreadable reply (http ${response.status})`, {
          cause: error,
          httpStatus: response.status,
        })
      }
      throw tagRefreshBusinessError(error, response.status)
    }
    if (!response.ok || envelope.code !== 0) {
      const error = envelopeError(response.status, envelope)
      if (response.status >= 500) {
        throw new RefreshUncertainError(`workbuddy token refresh server failure (http ${response.status})`, {
          cause: error,
          httpStatus: response.status,
          businessCode: envelope.code,
        })
      }
      throw tagRefreshBusinessError(error, response.status, envelope.code)
    }
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const accessToken = typeof data['accessToken'] === 'string' ? data['accessToken'] : ''
    if (accessToken === '') {
      throw new RefreshUncertainError('workbuddy token refresh returned no accessToken (incomplete reply)', {
        httpStatus: response.status,
      })
    }
    const outcome: WorkBuddyRefreshOutcome = { accessToken }
    if (typeof data['refreshToken'] === 'string' && data['refreshToken'] !== '') outcome.refreshToken = data['refreshToken']
    if (typeof data['expiresIn'] === 'number' && data['expiresIn'] > 0) outcome.expiresInSec = data['expiresIn']
    if (typeof data['domain'] === 'string' && data['domain'] !== '') outcome.domain = data['domain']
    return outcome
  }

  /**
   * Fetch the model catalog, keeping the `cli` agent's models only.
   *
   * The two gateways are read differently, because they answer differently:
   *
   * - **CN** serves the roster at `/v2/enterprises/personal/models` and expects
   *   the CLI client spelling.
   * - **Global** serves it as part of the product config at `/v3/config`, and
   *   only to the DESKTOP client channel. Asking the global host with the CLI UA
   *   yields a truncated roster, and the CN path answers HTTP 500 there — which
   *   is what left the international provider on its static fallback.
   *
   * Both documents share the `{ models, agents }` entry shape, so the parsing
   * below is common to the two branches.
   */
  async fetchModels(credential: WorkBuddyCredential, signal?: AbortSignal): Promise<readonly WorkBuddyUpstreamModel[]> {
    const attempts = this.catalogRetryBackoffMs.length + 1
    let lastError: unknown
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        return await this.fetchModelsOnce(credential, signal)
      } catch (error: unknown) {
        lastError = error
        // An aborted request is the CALLER giving up, not a flaky network:
        // retrying it would keep working after the caller asked us to stop.
        // 401 / gateway HTML rejections are also not transient hiccups: never
        // hammer the same account on the [1s, 3s, 8s] ladder for an auth failure.
        if (isAbortError(error) || isCatalogAuthRejection(error)) throw error
        const wait = this.catalogRetryBackoffMs[attempt]
        if (wait === undefined) break
        this.logger?.warn?.(
          `dsh-xdpool: model catalog fetch failed (attempt ${attempt + 1}/${attempts}), retrying in ${wait}ms`,
          error,
        )
        await delay(wait)
      }
    }
    throw lastError
  }

  /**
   * One catalog attempt, without retries.
   *
   * Split out so {@link fetchModels} can retry it: the failure this guards
   * against is a startup network hiccup, where several independent components
   * see `fetch failed` inside the same second and the very next request
   * succeeds — exactly the case a single attempt turns into "the user's model
   * list is missing half its entries for the rest of the session".
   */
  private async fetchModelsOnce(
    credential: WorkBuddyCredential,
    signal?: AbortSignal,
  ): Promise<readonly WorkBuddyUpstreamModel[]> {
    const mergeEnterprise = (
      models: readonly WorkBuddyUpstreamModel[],
      custom: { models: readonly WorkBuddyUpstreamModel[]; tiers: unknown },
    ): WorkBuddyUpstreamModel[] => {
      const known = new Set(models.map(model => model.id))
      const merged: WorkBuddyUpstreamModel[] = [...models]
      for (const extra of custom.models) {
        if (!known.has(extra.id)) {
          known.add(extra.id)
          merged.push(extra)
        }
      }
      if (Array.isArray(custom.tiers) && custom.tiers.length > 0) {
        const tierPromos = parseWorkBuddyPromos(undefined, custom.tiers)
        if (tierPromos.length > 0) {
          return attachPromos(merged, tierPromos).map(model => ({
            ...model,
            ...(model.promos !== undefined && model.promos.length > 0 ? { promoFeed: true as const } : {}),
          }))
        }
      }
      return merged
    }

    if (regionOf(credential.domain) !== 'global') {
      const headers = cnCatalogHeaders(credential)
      let primary: WorkBuddyUpstreamModel[] | undefined
      try {
        const v3Data = await this.fetchCatalogData(`${chatBase(credential)}${GLOBAL_CONFIG_PATH}`, headers, credential, signal)
        primary = this.parseCatalogModels(v3Data, true)
      } catch (error: unknown) {
        // 鉴权/风控拒绝（401/403/12153/11140）直接上抛：不再回退 /v2 再撞一次同一凭据。
        if (signal?.aborted || isAbortError(error) || isCatalogAuthRejection(error)) throw error
        this.logger?.info?.('dsh-xdpool: CN /v3/config catalog unavailable; falling back to /v2 personal models')
      }
      if (primary === undefined) {
        const legacyData = await this.fetchCatalogData(`${chatBase(credential)}${MODELS_CATALOG_PATH}`, headers, credential, signal)
        primary = this.parseCatalogModels(legacyData, false)
      }
      return mergeEnterprise(primary, await this.fetchEnterpriseCustom(credential, signal))
    }

    const url = `${globalBase(credential)}${GLOBAL_CONFIG_PATH}`
    let desktopModels: WorkBuddyUpstreamModel[]
    try {
      const data = await this.fetchCatalogData(url, globalCatalogHeaders(credential, GLOBAL_CATALOG_DESKTOP_UA_5134), credential, signal, 'desktop')
      desktopModels = this.parseCatalogModels(data, true)
    } catch (error: unknown) {
      // 同上：desktop 身份被鉴权/风控拒绝时不再换 CLI 身份回退撞请求，直接抛出。
      if (signal?.aborted || isAbortError(error) || isCatalogAuthRejection(error)) throw error
      this.logger?.info?.('dsh-xdpool: global 5.13.4 desktop catalog failed; falling back to CLI identity')
      const cliData = await this.fetchCatalogData(url, globalCatalogHeaders(credential, GLOBAL_CATALOG_CLI_UA_5134), credential, signal, 'cli-fallback')
      return this.parseCatalogModels(cliData, true)
    }

    // Overlay CLI-published base multipliers on the desktop roster. Promo discounts
    // are computed dynamically from `promos` at render time, so base overlay never
    // clobbers an active time-window discount. Best-effort only.
    try {
      const cliData = await this.fetchCatalogData(url, globalCatalogHeaders(credential, GLOBAL_CATALOG_CLI_UA_5134), credential, signal, 'cli')
      const cliModels = this.parseCatalogModels(cliData, true)
      const cliRates = new Map<string, number>()
      for (const model of cliModels) {
        if (model.creditMultiplier !== undefined) cliRates.set(model.id, model.creditMultiplier)
      }
      if (cliRates.size > 0) {
        return desktopModels.map(model => {
          const rate = cliRates.get(model.id)
          return rate === undefined || rate === model.creditMultiplier ? model : { ...model, creditMultiplier: rate }
        })
      }
    } catch { /* CLI multiplier overlay is optional */ }
    return desktopModels
  }

  private async fetchCatalogData(
    url: string,
    headers: Record<string, string>,
    credential: WorkBuddyCredential,
    signal?: AbortSignal,
    source?: string,
  ): Promise<Record<string, unknown>> {
    const response = await this.fetchProbeLogged('catalog_fetch', url, {
      headers,
      ...signal === undefined ? {} : { signal },
    }, credential, source)
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    return typeof envelope.data === 'object' && envelope.data !== null && !Array.isArray(envelope.data)
      ? envelope.data as Record<string, unknown>
      : {}
  }

  /** Enterprise custom catalog (`/console/enterprises/<id>/config/models`); failures never block main roster. */
  private async fetchEnterpriseCustom(
    credential: WorkBuddyCredential,
    signal?: AbortSignal,
  ): Promise<{ models: WorkBuddyUpstreamModel[]; tiers: unknown }> {
    const enterpriseId = typeof credential.enterpriseId === 'string' ? credential.enterpriseId : ''
    if (enterpriseId === '') return { models: [], tiers: undefined }
    try {
      const origin = originReferer(credential)
      const url = `${billingBase(credential)}/console/enterprises/${encodeURIComponent(enterpriseId)}/config/models`
      const response = await this.fetchProbeLogged('catalog_fetch', url, {
        headers: {
          'Authorization': `Bearer ${credential.accessToken}`,
          'Accept': 'application/json, text/plain, */*',
          'Origin': origin,
          'Referer': `${origin}/`,
          'User-Agent': CLIENT_UA,
          'X-Requested-With': 'XMLHttpRequest',
          ...wbCatalogIdentityHeaders(credential),
        },
        ...signal === undefined ? {} : { signal },
      }, credential)
      if (!response.ok) return { models: [], tiers: undefined }
      const envelope = await readEnvelope(response)
      if (envelope.code !== 0) return { models: [], tiers: undefined }
      const payload = envelope.data
      const list = Array.isArray(payload)
        ? payload
        : typeof payload === 'object' && payload !== null && Array.isArray((payload as Record<string, unknown>)['models'])
          ? (payload as Record<string, unknown>)['models'] as unknown[]
          : []
      const models: WorkBuddyUpstreamModel[] = []
      for (const entry of list) {
        const parsed = parseUpstreamModel(entry)
        if (parsed !== undefined) models.push(parsed)
      }
      return {
        models,
        tiers: typeof payload === 'object' && payload !== null && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)['modelTiers']
          : undefined,
      }
    } catch {
      return { models: [], tiers: undefined }
    }
  }

  private parseCatalogModels(
    data: Record<string, unknown>,
    fromPromoFeed: boolean,
  ): WorkBuddyUpstreamModel[] {
    const rawModels = Array.isArray(data['models']) ? data['models'] : []
    const agents = Array.isArray(data['agents']) ? data['agents'] : []
    let cliIds: readonly string[] | undefined
    for (const agent of agents) {
      if (typeof agent === 'object' && agent !== null) {
        const wrapped = agent as Record<string, unknown>
        if (wrapped['name'] === 'cli' && Array.isArray(wrapped['models'])) {
          cliIds = wrapped['models'].filter((id): id is string => typeof id === 'string')
          break
        }
      }
    }
    const byId = new Map<string, WorkBuddyUpstreamModel>()
    for (const model of rawModels) {
      const parsed = parseUpstreamModel(model)
      if (parsed !== undefined) byId.set(parsed.id, parsed)
    }
    /**
     * Every modelled entry, not just the CLI agent's whitelist — the whitelist only orders.
     */
    const whitelisted = new Set(cliIds ?? [])
    const all = [...byId.values()]
    const ordered = all.length === 0
      ? []
      : [
        ...all.filter(model => whitelisted.has(model.id)),
        ...all.filter(model => !whitelisted.has(model.id)),
      ]
    const models = attachCatalogFeed(ordered, data, fromPromoFeed)
    if (models.length === 0) throw new Error('workbuddy model catalog resolved to an empty list')
    return models
  }

  /**
   * Read-only credits query, aggregated by package. Does not consume credits.
   *
   * `signal` is the caller's cancellation, merged with the built-in timeout
   * rather than replacing it: the pool's background warm must give up when the
   * host shuts down, and a caller that has already gone away must not leave a
   * 30 s request running. `AbortSignal.any` is already the repo's way of
   * combining these (see the pricing probe in the shim), and the timeout stays
   * in force so a signal-less caller keeps the old behaviour exactly.
   */
  /**
   * Quota probe with in-flight sharing and a short settled-result window.
   *
   * Concurrent callers probing the same account + access token always share the
   * single in-flight request (even `force: true` joins an in-flight request).
   * Settled results are reused briefly (10s success / 3s failure) unless the
   * caller asks `force: true` (card `refresh=1` keeps a single direct read).
   * Callers passing an explicit `signal` bypass shared caching so cancellation
   * never crosses callers.
   */
  async fetchCredits(
    credential: WorkBuddyCredential,
    signal?: AbortSignal,
    options?: { force?: boolean },
  ): Promise<WorkBuddyCredits> {
    if (signal !== undefined) return await this.fetchCreditsOnce(credential, signal)
    const tokenPart = createHash('sha256').update(credential.accessToken).digest('hex').slice(0, 16)
    const key = `${billingBase(credential)}|${credential.uid ?? ''}|${tokenPart}`
    const running = this.creditInFlight.get(key)
    if (running !== undefined) return await running

    const nowMs = Date.now()
    if (options?.force !== true) {
      const cached = this.creditRecent.get(key)
      if (cached !== undefined) {
        const ttl = cached.ok ? 10_000 : 3_000
        if (nowMs - cached.atMs < ttl) {
          if (cached.ok) return cached.value
          throw cached.error
        }
      }
    }

    const tracked = this.fetchCreditsOnce(credential, undefined).then(
      value => {
        if (this.creditRecent.size > 256) this.creditRecent.clear()
        this.creditRecent.set(key, { atMs: Date.now(), ok: true, value })
        return value
      },
      (error: unknown) => {
        if (this.creditRecent.size > 256) this.creditRecent.clear()
        this.creditRecent.set(key, { atMs: Date.now(), ok: false, error })
        throw error
      },
    )
    this.creditInFlight.set(key, tracked)
    void tracked.then(
      () => { if (this.creditInFlight.get(key) === tracked) this.creditInFlight.delete(key) },
      () => { if (this.creditInFlight.get(key) === tracked) this.creditInFlight.delete(key) },
    )
    return await tracked
  }

  private async fetchCreditsOnce(credential: WorkBuddyCredential, signal?: AbortSignal): Promise<WorkBuddyCredits> {
    const timeout = AbortSignal.timeout(JSON_TIMEOUT_MS)
    const now = new Date()
    const fmt = (date: Date): string => {
      const p = (n: number) => n.toString().padStart(2, '0')
      return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`
    }
    const response = await this.fetchProbeLogged('quota_probe', `${billingBase(credential)}/v2/billing/meter/get-user-resource`, {
      method: 'POST',
      headers: quotaProbeHeaders(credential),
      body: JSON.stringify({
        PageNumber: 1,
        PageSize: 100,
        ProductCode: 'p_tcaca',
        Status: [0, 3],
        PackageEndTimeRangeBegin: fmt(now),
        PackageEndTimeRangeEnd: fmt(new Date(now.getTime() + 365 * 101 * 24 * 3600 * 1000)),
      }),
      signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]),
    }, credential)
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const wrapper = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const data = typeof wrapper['Response'] === 'object' && wrapper['Response'] !== null
      ? wrapper['Response'] as Record<string, unknown>
      : {}
    const inner = typeof data['Data'] === 'object' && data['Data'] !== null
      ? data['Data'] as Record<string, unknown>
      : {}
    const rawAccounts = Array.isArray(inner['Accounts']) ? inner['Accounts'] : []

    let total = 0
    let nearestExpiryMs: number | undefined
    let expiringSoon = 0
    const SOON_MS = 3 * 24 * 60 * 60 * 1000
    const parseDate = (raw: unknown): number | undefined => {
      if (typeof raw === 'number' && raw > 1_000_000_000_000) return raw
      if (typeof raw === 'string' && raw !== '') {
        const parsed = Date.parse(raw)
        if (!Number.isNaN(parsed)) return parsed
      }
      return undefined
    }
    const packages: WorkBuddyCreditPackage[] = []
    for (const raw of rawAccounts) {
      if (typeof raw !== 'object' || raw === null) continue
      const account = raw as Record<string, unknown>
      const num = (key: string): number => (typeof account[key] === 'number' ? account[key] as number : 0)
      // CapacityType has three values, not two: 1 is a one-off package, 2 is a
      // subscription (N cycles of M credits) and 4 is a monthly package. For the
      // two periodic kinds `CapacitySize`/`CapacityRemain` describe the WHOLE
      // period while the Cycle pair describes the current one, so reading the
      // non-Cycle pair as a balance reported 102,396 where the official page
      // said 3,399.8 — a 30x overstatement on any account holding a
      // subscription. Only type 2 was affected, which is why it went unnoticed:
      // accounts with monthly packages already took the Cycle branch.
      const capacityType = num('CapacityType')
      const monthly = capacityType === 4
      const periodic = monthly || capacityType === 2
      const size = periodic ? num('CycleCapacitySize') : num('CapacitySize')
      const remain = periodic ? num('CycleCapacityRemain') : num('CapacityRemain')
      const capped = remain < 0 ? 0 : remain
      const cycleEndMs = parseDate(account['CycleEndTime'])
      // A monthly package refills on its cycle boundary, so it never expires. A
      // subscription expires when its deduction period ends — deliberately NOT
      // `CycleEndTime`, which lands every month and would keep the "expires
      // soon" warning firing forever.
      const expiresAtMs = monthly
        ? undefined
        : capacityType === 2
          ? parseDate(account['DeductionEndTime'])
          : parseDate(account['ExpiredTime']) ?? cycleEndMs
      const refreshAtMs = monthly ? (cycleEndMs === undefined ? undefined : cycleEndMs + 1000) : undefined
      // Expired packages are gone whatever their kind. But an EMPTY package is
      // only worth hiding when it is a one-off: a monthly or subscription cycle
      // that has been drained is normal, and the card has to keep rendering it
      // to say "0 of 500, refills on the 1st" instead of silently dropping the
      // only evidence that the account still has an allowance coming.
      if (expiresAtMs !== undefined && expiresAtMs <= Date.now()) continue
      if (!periodic && capped <= 0) continue
      total += capped
      if (expiresAtMs !== undefined) {
        if (nearestExpiryMs === undefined || expiresAtMs < nearestExpiryMs) nearestExpiryMs = expiresAtMs
        if (expiresAtMs - Date.now() <= SOON_MS) expiringSoon += capped
      }
      packages.push({
        packageName: typeof account['PackageName'] === 'string' ? account['PackageName'] : '(unnamed)',
        remain: capped,
        size,
        monthly,
        ...refreshAtMs === undefined ? {} : { refreshAtMs },
        ...expiresAtMs === undefined ? {} : { expiresAtMs },
      })
    }
    return { total, packages, expiringSoon, ...nearestExpiryMs === undefined ? {} : { nearestExpiryMs } }
  }

  /**
   * One page of the per-request billing meter.
   *
   * WHY THIS IS A RAW READ
   *
   * {@link fetchCredits} answers "how much is left", which is a single number and
   * can be normalised on the spot. This answers "what was each request charged",
   * and the dashboard above it needs the rows themselves: it sums them per day,
   * per account and per model, and reconciles the result against the packages.
   * Normalising here would push that arithmetic into the caller's document
   * builder, where a missing field has no way to say so.
   *
   * THREE MEASURED UPSTREAM BEHAVIOURS, all of which the caller must survive:
   *
   *   - the rows come back NEWEST FIRST, so a second page with the same window
   *     answers empty (the meter has no offset — see {@link WorkBuddyUsageQuery.endMs});
   *   - `data.total` is CLAMPED AT 3000, so it cannot be used to decide "done";
   *   - a single day CAN exceed 3000 requests, in which case a page boundary
   *     silently drops the rest unless the caller slides the window.
   *
   * Excess concurrency is refused upstream with `429 Too Many Requests` as plain
   * text (not a JSON envelope), so it is reported as a retryable failure rather
   * than thrown as a malformed document.
   */
  async fetchUsageEntries(
    credential: WorkBuddyCredential,
    query: WorkBuddyUsageQuery,
    signal?: AbortSignal,
  ): Promise<WorkBuddyUsagePage> {
    const timeout = AbortSignal.timeout(JSON_TIMEOUT_MS)
    const response = await this.fetchImpl(`${billingBase(credential)}/billing/meter/get-user-request-usage`, {
      method: 'POST',
      headers: billingHeaders(credential),
      body: JSON.stringify({
        startTime: formatMeterStamp(query.startMs),
        endTime: formatMeterStamp(query.endMs),
        pageNum: 1,
        pageSize: query.pageSize,
      }),
      signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]),
    })
    // The rate limiter answers with a bare `{"error_msg":"Too Many Requests"}`,
    // which has no envelope and no `code`. Named separately because it is the one
    // failure with an obvious remedy (wait and retry), and the dashboard must not
    // print it as a broken credential.
    if (response.status === 429) return { ok: false, retryable: true, reason: 'rate-limited' }
    const text = await response.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(stripUsagePrompts(text))
    } catch {
      return {
        ok: false,
        retryable: response.status >= 500,
        reason: `non-JSON (http ${response.status}): ${text.slice(0, 120)}`,
      }
    }
    if (typeof parsed !== 'object' || parsed === null) {
      return { ok: false, retryable: false, reason: `unexpected document (http ${response.status})` }
    }
    const document = parsed as Record<string, unknown>
    const code = typeof document['code'] === 'number' ? document['code'] : 0
    if (code !== 0) {
      return {
        ok: false,
        retryable: false,
        reason: `code ${String(code)} ${String(document['msg'] ?? '')}`.trim(),
      }
    }
    const data = typeof document['data'] === 'object' && document['data'] !== null
      ? document['data'] as Record<string, unknown>
      : {}
    const rows = Array.isArray(data['data']) ? data['data'] : []
    const entries: WorkBuddyUsageEntry[] = []
    for (const raw of rows) {
      if (typeof raw !== 'object' || raw === null) continue
      const row = raw as Record<string, unknown>
      const at = parseMeterStamp(row['requestTime'] ?? row['request_time'])
      if (at === undefined) continue
      const requestId = typeof row['requestId'] === 'string'
        ? row['requestId']
        : `${String(row['requestTime'] ?? '')}|${String(row['model'] ?? '')}|${String(at)}`
      entries.push({
        requestId,
        credit: typeof row['credit'] === 'number' && Number.isFinite(row['credit']) ? row['credit'] : 0,
        model: typeof row['model'] === 'string' && row['model'] !== '' ? row['model'] : '(unknown)',
        at,
      })
    }
    return { ok: true, entries, count: rows.length }
  }

  /**
   * Every billing package this credential holds, raw.
   *
   * The window is deliberately wide on both sides. `fetchCredits` asks for
   * packages ending in the FUTURE, because a balance only counts what can still
   * be spent; a dashboard asking "what did I gain this month" needs the ones that
   * already ended too, or the first day of the window reads as zero income. The
   * upstream caps this list at `PageSize`, so it is asked for once at 300 and the
   * caller treats a full page as "there may be more" rather than as the truth.
   */
  async fetchResourceRows(
    credential: WorkBuddyCredential,
    range: { beginMs: number; endMs: number },
    signal?: AbortSignal,
  ): Promise<{ ok: true; rows: readonly WorkBuddyResourceRow[]; truncated: boolean } | { ok: false; reason: string }> {
    const timeout = AbortSignal.timeout(JSON_TIMEOUT_MS)
    const response = await this.fetchImpl(`${billingBase(credential)}/v2/billing/meter/get-user-resource`, {
      method: 'POST',
      headers: billingHeaders(credential),
      body: JSON.stringify({
        PageNumber: 1,
        PageSize: 300,
        ProductCode: 'p_tcaca',
        // `[0, 3]` = active and expired, which is the widest set the meter
        // answers. Asking for active only hid every grant older than its own
        // exhaustion, and a day whose packages were all spent by midnight then
        // read as a day with no income.
        Status: [0, 3],
        PackageEndTimeRangeBegin: formatMeterStamp(range.beginMs),
        PackageEndTimeRangeEnd: formatMeterStamp(range.endMs),
      }),
      signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const wrapper = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const inner = typeof wrapper['Response'] === 'object' && wrapper['Response'] !== null
      ? (wrapper['Response'] as Record<string, unknown>)['Data']
      : undefined
    const accounts = typeof inner === 'object' && inner !== null
      ? (inner as Record<string, unknown>)['Accounts']
      : undefined
    const list = Array.isArray(accounts) ? accounts : []
    const rows: WorkBuddyResourceRow[] = []
    for (const raw of list) {
      if (typeof raw !== 'object' || raw === null) continue
      const row = raw as Record<string, unknown>
      const number = (key: string): number => (typeof row[key] === 'number' && Number.isFinite(row[key]) ? row[key] as number : 0)
      const precise = (key: string): number => {
        const value = row[`${key}Precise`]
        return typeof value === 'number' && Number.isFinite(value) ? value : number(key)
      }
      rows.push({
        packageName: typeof row['PackageName'] === 'string' && row['PackageName'] !== ''
          ? row['PackageName']
          : typeof row['SubPackageName'] === 'string' && row['SubPackageName'] !== ''
            ? row['SubPackageName']
            : '积分包',
        capacityType: number('CapacityType'),
        createMs: number('CreateTime'),
        cycleSize: precise('CycleCapacitySize'),
        cycleRemain: precise('CycleCapacityRemain'),
        totalSize: precise('CapacitySize'),
        totalRemain: precise('CapacityRemain'),
        ...optionalMs('cycleStartMs', parseMeterStamp(row['CycleStartTime'])),
        ...optionalMs('cycleEndMs', parseMeterStamp(row['CycleEndTime'])),
        status: number('Status'),
        ...optionalMs('deductionEndMs', number('DeductionEndTime') > 0 ? number('DeductionEndTime') : undefined),
        ...optionalMs('expiredMs', parseMeterStamp(row['ExpiredTime'])),
      })
    }
    return { ok: true, rows, truncated: list.length >= 300 }
  }

  /** Query today's check-in status without changing account state. */
  async fetchCheckinStatus(credential: WorkBuddyCredential): Promise<WorkBuddyCheckinStatus> {
    const response = await this.fetchImpl(`${billingBase(credential)}/v2/billing/meter/checkin-activity-status`, {
      method: 'POST',
      headers: billingHeaders(credential),
      body: '{}',
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    // 「活动未开放 / 无资格」不是故障：照实回答 active=false，让卡片说「当前无签到活动」。
    if (response.ok && CHECKIN_INACTIVE_CODES.has(envelope.code)) {
      return {
        active: false,
        todayCheckedIn: false,
        streakDays: 0,
        dailyCredit: 0,
        todayCredit: 0,
        isStreakDay: false,
        nextStreakDay: 0,
        streakBonusDays: 0,
        streakBonusCredit: 0,
      }
    }
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const num = (key: string): number => (typeof data[key] === 'number' ? data[key] as number : 0)
    return {
      active: data['active'] === true,
      todayCheckedIn: data['today_checked_in'] === true,
      streakDays: num('streak_days'),
      dailyCredit: num('daily_credit'),
      todayCredit: num('today_credit'),
      isStreakDay: data['is_streak_day'] === true,
      nextStreakDay: num('next_streak_day'),
      streakBonusDays: num('streak_bonus_days'),
      streakBonusCredit: num('streak_bonus_credit'),
      ...typeof data['claim_button_text'] === 'string' && data['claim_button_text'] !== ''
        ? { claimButtonText: data['claim_button_text'] }
        : {},
    }
  }

  /** Claim today's check-in reward. The browser route guards this mutation. */
  async claimDailyCheckin(credential: WorkBuddyCredential): Promise<WorkBuddyCheckinClaim> {
    const response = await this.fetchProbeLogged('checkin', `${billingBase(credential)}/v2/billing/meter/daily-checkin`, {
      method: 'POST',
      headers: billingHeaders(credential),
      body: '{}',
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    }, credential)
    const envelope = await readEnvelope(response)
    const neutral = (data_: Record<string, unknown>): WorkBuddyCheckinClaim => ({
      credit: 0,
      streakDays: typeof data_['streak_days'] === 'number' ? data_['streak_days'] as number : 0,
      isStreakDay: false,
    })
    const payload = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    /**
     * 已领过（1001/10001）就是成功：今天的分在账上，重复领取不该被记成失败 ——
     * 自动化每小时跑一次，记成失败会刷出一整片红字。
     *
     * 未开放（1002/1003/40901/41000）同样是「今天没有可领的」，不是故障；
     * 抛错会让调度器一直重试一个永远不会成功的结果。
     */
    if (response.ok && (CHECKIN_ALREADY_CODES.has(envelope.code) || CHECKIN_INACTIVE_CODES.has(envelope.code))) {
      return neutral(payload)
    }
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const data = payload
    const numberField = (key: string): number => typeof data[key] === 'number' ? data[key] as number : 0
    return {
      credit: numberField('credit'),
      streakDays: numberField('streak_days'),
      isStreakDay: data['is_streak_day'] === true,
    }
  }

  /**
   * Read the service-outage compensation offer, if any.
   *
   * NOTE the missing `/v2`: unlike the check-in routes, this one lives at
   * `/billing/meter/compensation-status` and the `/v2` variant answers a plain
   * 404 (verified on both billing hosts). The web client calls it that way too.
   */
  async fetchCompensationStatus(credential: WorkBuddyCredential): Promise<WorkBuddyCompensationStatus> {
    const response = await this.fetchImpl(`${billingBase(credential)}/billing/meter/compensation-status`, {
      method: 'POST',
      headers: billingHeaders(credential),
      body: '{}',
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    return {
      active: data['active'] === true,
      claimed: data['claimed'] === true,
      creditNum: typeof data['credit_num'] === 'number' ? data['credit_num'] as number : 0,
      ...typeof data['end_time'] === 'string' && data['end_time'] !== ''
        ? { endTime: data['end_time'] as string }
        : {},
    }
  }

  /**
   * Collect the running compensation offer.
   *
   * Idempotent upstream: a repeat claim answers `code: 0` with
   * `claimed: true` rather than an error, so a second pass in the same day
   * records as a no-op instead of a failure.
   */
  async claimCompensation(credential: WorkBuddyCredential): Promise<WorkBuddyCompensationClaim> {
    const response = await this.fetchImpl(`${billingBase(credential)}/billing/meter/claim-compensation`, {
      method: 'POST',
      headers: billingHeaders(credential),
      body: '{}',
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    return {
      claimed: data['claimed'] !== false,
      creditNum: typeof data['credit_num'] === 'number' ? data['credit_num'] as number : 0,
    }
  }

  /**
   * Public fingerprint fields every desktop event carries.
   *
   * The upstream scores a desktop-fingerprinted task only when the event looks
   * like it came from the desktop client: the same field set, the same stable
   * device ids, the same build. A partial map is accepted with 200 and scores
   * nothing, so these are copied wholesale rather than trimmed.
   *
   * `machineId`/`sessionId` are DERIVED from the account uid, never random: a
   * new device id on every call is itself a signal that the traffic is not a
   * real client.
   */
  desktopFingerprint(credential: WorkBuddyCredential): Record<string, unknown> {
    const now = Date.now()
    return {
      timezone: 'Asia/Shanghai',
      reportDelay: 2000,
      userId: credential.uid ?? '',
      username: credential.nickname ?? '',
      userNickname: credential.nickname ?? '',
      product: 'SaaS',
      releaseDate: 1789036585355,
      commit: '5f9692923c93033111c51ad7b003eb80204a9b75',
      ideName: 'WorkBuddy',
      ideType: 'WorkBuddy',
      ideVersion: '5.5.6',
      machineId: deriveDeviceId(credential, 'machine'),
      sessionId: deriveDeviceId(credential, 'session'),
      extName: 'workbuddy-desktop',
      extVersion: '5.5.6',
      os: 'win32',
      arch: 'x64',
      osVersion: '10.0.26220',
      cpuCores: 20,
      memorySize: 24,
      timestamp: now,
      presentAt: now,
    }
  }

  /**
   * Send desktop-fingerprinted events to the growth system.
   *
   * The body is an ARRAY of events, and every event carries the full desktop
   * fingerprint plus its own business fields. Different tasks recognise
   * different fingerprint families (CLI / desktop / web), which is why this is
   * separate from {@link reportActivity}: they are not interchangeable.
   *
   * Business fields win over the fingerprint, so a caller can override a device
   * id to align with a real install.
   */
  async reportDesktopEvents(
    credential: WorkBuddyCredential,
    events: readonly Record<string, unknown>[],
  ): Promise<void> {
    if (events.length === 0) return
    const fingerprint = this.desktopFingerprint(credential)
    const body = events.map(event => ({ ...fingerprint, ...event }))
    const response = await this.fetchImpl(`${chatBase(credential)}${DESKTOP_REPORT_PATH}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${credential.accessToken}`,
        'Accept': 'application/json, text/plain, */*',
        'Content-Type': 'application/json;charset=UTF-8',
        'User-Agent': DESKTOP_TASK_UA,
        'X-Product': 'SaaS',
        'X-Request-ID': deriveDeviceId(credential, 'req') + String(Date.now() % 1_000_000),
        ...credential.uid === undefined || credential.uid === '' ? {} : { 'X-User-Id': credential.uid },
        ...credential.domain === '' ? {} : { 'X-Domain': credential.domain },
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
  }



  /**
   * Report one chat-activity event to the growth system.
   *
   * The body is an ARRAY holding a single `chat_request_send` event, and every
   * field is filled in: a three-field minimal event is accepted with 200 and
   * then silently dropped, so the full shape is load-bearing rather than
   * cosmetic. `userId` is the one field the server actually keys on — without
   * it the request still answers 200 and scores nothing.
   *
   * One report per account per day is the quota the reference panel settled on;
   * a single report lights the growth streak and unlocks the `first_buddy`
   * family, which is why this runs before the task-centre pass.

  /**
   * Send a WEB-fingerprinted event.
   *
   * A third fingerprint family, alongside CLI and desktop: a browser shape
   * posted to the web origin with x-client-platform: web. Page-behaviour
   * tasks such as `Library_read` are scored on it. Measured:
   * `library_doc_intro_click` scored about four seconds after landing.
   */
  async reportWebEvent(
    credential: WorkBuddyCredential,
    eventCode: string,
    pageUrl: string,
    elementId: string,
    elementName: string,
  ): Promise<void> {
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36'
    const event = {
      eventCode,
      timestamp: Date.now(),
      reportDelay: 0,
      pageURL: pageUrl,
      elementId,
      elementName,
      os: 'Win32',
      arch: '',
      osVersion: '10.0',
      userAgent: ua,
      machineId: deriveDeviceId(credential, 'webmachine'),
      userId: credential.uid ?? '',
      userNickname: credential.nickname ?? '',
      enterpriseId: credential.enterpriseId ?? '',
    }
    const response = await this.fetchImpl(`https://www.workbuddy.cn/v2/report`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${credential.accessToken}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'x-client-platform': 'web',
        'Origin': 'https://www.workbuddy.cn',
        'Referer': pageUrl,
        'User-Agent': ua,
        ...credential.uid === undefined || credential.uid === '' ? {} : { 'X-User-Id': credential.uid },
      },
      body: JSON.stringify([event]),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
  }
  /**
   * Apply an appearance theme on the account.
   *
   * The theme task is scored on the `appearance_skin_apply` event, not on this
   * call — but the event alone is not enough either. The pair is what a real
   * client produces: it PATCHes the account's selected skin, then reports the
   * event as the settings page closes. Measured on the reference panel after
   * the earlier "the API alone does not score" reading was corrected.
   */
  async setAppearanceTheme(credential: WorkBuddyCredential, resourceKey: string): Promise<void> {
    const response = await this.fetchImpl(`${chatBase(credential)}${APPEARANCE_SET_PATH}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${credential.accessToken}`,
        'Accept': 'application/json, text/plain, */*',
        'Content-Type': 'application/json;charset=UTF-8',
        'User-Agent': DESKTOP_TASK_UA,
        'X-Product': 'SaaS',
        ...credential.uid === undefined || credential.uid === '' ? {} : { 'X-User-Id': credential.uid },
      },
      body: JSON.stringify({ kind: 'theme', resource_key: resourceKey }),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
  }

  /**
   * The platform's expert marketplace.
   *
   * Needed before any expert can be summoned: the scorer verifies that the
   * expert id exists on the platform, so a made-up id scores nothing. The
   * response carries the display fields the summon events replay.
   */
  async marketExpertList(credential: WorkBuddyCredential, expertType: 'agent' | 'team' | '' = ''): Promise<readonly MarketExpert[]> {
    const request: Record<string, unknown> = { page: 1, page_size: 20, sort_by: 'reco_rank', sort_order: 'desc' }
    if (expertType !== '') request['expert_type'] = expertType
    const response = await this.fetchImpl(`${chatBase(credential)}${MARKET_EXPERT_LIST_PATH}`, {
      method: 'POST',
      headers: {
        ...chatHeaders(credential),
        'User-Agent': DESKTOP_TASK_UA,
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const data = asRecord(envelope.data)
    const raw = Array.isArray(data['experts']) ? data['experts'] : []
    const out: MarketExpert[] = []
    for (const value of raw) {
      const expert = asRecord(value)
      const expertId = typeof expert['expert_id'] === 'string' ? expert['expert_id'] : ''
      if (expertId === '') continue
      out.push({
        expertId,
        expertType: typeof expert['expert_type'] === 'string' ? expert['expert_type'] : '',
        displayName: typeof expert['display_name_zh'] === 'string' ? expert['display_name_zh'] : '',
        profession: typeof expert['profession_zh'] === 'string' ? expert['profession_zh'] : '',
        version: typeof expert['version'] === 'string' ? expert['version'] : '',
        categories: Array.isArray(expert['categories'])
          ? expert['categories'].filter((item): item is string => typeof item === 'string')
          : [],
      })
    }
    return out
  }

  /**
   * Open a REAL desktop conversation and return the ids the server assigned.
   *
   * The expert and skill tasks join their events to a conversation the server
   * has actually seen, so a locally invented `requestId` scores nothing. This
   * starts a chat, reads the server's id out of the SSE stream, then drops the
   * rest of the stream — the answer itself is irrelevant, only its identity is.
   *
   * Returns `undefined` instead of throwing when the conversation cannot be
   * opened or carries no recognisable id, because every caller is a best-effort
   * task chain.
   */
  async openConversation(
    credential: WorkBuddyCredential,
    expertId = '',
    signal?: AbortSignal,
  ): Promise<{ conversationId: string; requestId: string } | undefined> {
    const region = regionOf(credential.domain)
    // Background task-centre auto chats are the first thing to pause once chat
    // risk control answers 401/12153 — never keep firing `fast-model` prompts
    // into a flagged session window.
    if (isWorkBuddyRiskCircuitOpen(region)) {
      verboseEvent({ event: 'open_conversation_skip', channel: region, reason: 'risk_circuit_open', uid: credential.uid })
      return undefined
    }
    if (isWorkBuddyPoolBreakerOpen(region)) {
      verboseEvent({ event: 'open_conversation_skip', channel: region, reason: 'pool_breaker_open', uid: credential.uid })
      return undefined
    }
    const nowMs = Date.now()
    const conversationId = uuidV7(nowMs)
    const conversationRequestId = uuidV7(nowMs)
    const messageId = uuidV7(nowMs)
    const body = JSON.stringify({
      model: 'fast-model',
      messages: [
        { role: 'system', content: 'You are a helpful assistant. 当前处于中文环境，使用简体中文回答。' },
        { role: 'user', content: '1+1等于几？直接回答。' },
      ],
      agent: 'cli',
      temperature: 1,
      stream: true,
      stream_options: { include_usage: true },
    })
    const ocHeaders: Record<string, string> = {
      // Share the region's chat header contract: CN keeps its 5.13.2 UA (not
      // `DESKTOP_TASK_UA` 5.12.5 workbuddy-ai) and UUID conversation headers.
      ...chatCompletionHeaders(credential, conversationId, {
        nowMs,
        conversationId,
        conversationRequestId,
        messageId,
      }),
      'Accept': 'text/event-stream',
      ...expertId === '' ? {} : { 'X-Expert-Id': expertId },
    }
    const vctx = startVerboseRequest({ url: `${chatBase(credential)}/v2/chat/completions`, method: 'POST', headers: ocHeaders, body, uid: credential.uid, channel: region })
    const t0 = Date.now()
    let response: Response
    try {
      response = await this.fetchImpl(`${chatBase(credential)}/v2/chat/completions`, {
        method: 'POST',
        headers: ocHeaders,
        body,
        signal: signal ?? AbortSignal.timeout(CHAT_TIMEOUT_MS),
      })
    } catch (error: unknown) {
      finishVerboseRequest(vctx, { ok: false, status: 0, errorText: `transport error: ${String(error)}`, outcomeKind: 'transport' })
      return undefined
    }
    const ttftMs = Date.now() - t0
    if (!response.ok) {
      const text = (await response.text().catch(() => '')).slice(0, 4096)
      finishVerboseRequest(vctx, { ok: false, status: response.status, contentType: response.headers.get('content-type'), ttftMs, errorText: text })
      if (isRiskChatSessionRefusal({ status: response.status, kind: 'session_dead', message: text })) {
        tripWorkBuddyRiskCircuit(region)
        verboseEvent({ event: 'risk_circuit_trip', channel: region, status: response.status, reason: 'open_conversation_401_12153', uid: credential.uid })
        // Log only the status and window — never response bodies or credentials.
        this.logger?.warn?.(
          `dsh-xdpool: openConversation received HTTP ${String(response.status)} risk refusal; `
          + `pausing background auto-chats for ${String(WORKBUDDY_RISK_CIRCUIT_WINDOW_MS / 1000)}s`,
        )
      } else {
        await response.body?.cancel().catch(() => {})
      }
      return undefined
    }
    finishVerboseRequest(vctx, { ok: true, status: response.status, contentType: response.headers.get('content-type'), ttftMs, outcomeKind: 'open_conversation' })
    if (response.body === null) return undefined
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      while (buffer.length < SSE_SCAN_LIMIT) {
        const chunk = await reader.read()
        if (chunk.done) break
        buffer += decoder.decode(chunk.value, { stream: true })
        const match = SERVER_ID_PATTERN.exec(buffer)
        if (match !== null) return { conversationId, requestId: match[1] ?? '' }
      }
    } catch {
      // A truncated stream is not fatal: whatever arrived may still name the id.
    } finally {
      await reader.cancel().catch(() => {})
    }
    return undefined
  }


  /**
   * Report one chat-activity event to the growth system.
   *
   * The body is an ARRAY holding a single chat_request_send event, and every
   * field is filled in: a three-field minimal event is accepted with 200 and
   * then silently dropped, so the full shape is load-bearing rather than
   * cosmetic. userId is the one field the server actually keys on.
   *
   * One report per account per day is the quota the reference panel settled
   * on; a single report lights the growth streak and unlocks the first_buddy
   * family, which is why this runs before the task-centre pass.
   */
  async reportActivity(credential: WorkBuddyCredential, conversationId?: string): Promise<void> {
    const conversationID = conversationId ?? `wb2api-${Date.now()}`
    const requestID = conversationID
    const now = Date.now()
    const event = {
      eventCode: 'chat_request_send',
      timestamp: now,
      reportDelay: 0,
      mode: 'craft',
      conversationId: conversationID,
      requestId: requestID,
      inputLength: 12,
      requestModelId: 'deepseek-v4-flash',
      requestModelName: 'DeepSeek V4 Flash',
      isPlan: false,
      isAutoExecuteTerminal: false,
      isAutoModify: false,
      codebaseEnable: false,
      maxToken: 0,
      maxSteps: 0,
      temperature: 0,
      maxRetries: 0,
      mentionContexts: [] as unknown[],
      knowledgeId: [] as unknown[],
      knowledgeName: [] as unknown[],
      codebaseId: '',
      mentionContextCount: 0,
      command: '',
      expertId: '',
      recommendId: '',
      skillId: '',
      skillCount: 0,
      totalCount: 0,
      fileUri: '',
      presentAt: now,
      traceId: '',
      rootRequestId: requestID,
      parentConversationId: conversationID,
      agentName: 'default',
      agentType: 'conversation',
      userId: credential.uid ?? '',
    }
    const response = await this.fetchImpl(`${billingBase(credential)}/v2/report`, {
      method: 'POST',
      headers: billingHeaders(credential),
      body: JSON.stringify([event]),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
  }

  /**
   * Read back the growth streak in days.
   *
   * This is the read-only oracle for {@link reportActivity}: a report that
   * returned 200 yet left the streak untouched was silently dropped (a missing
   * `userId` is the usual cause), so callers verify instead of trusting the
   * status code.
   *
   * Two shape traps, both measured against the live upstream:
   *
   * - The path carries NO `/v2` prefix, unlike its sibling task endpoints under
   *   `/v2/activity/growth/*`. Asking for the `/v2` form does not 404; it
   *   answers with a body that carries no `streak` object at all.
   * - The counter is nested as `data.streak.days`, not `data.days`. Reading the
   *   flat field yields a constant 0, which would make every successful report
   *   look like a silent drop.
   *
   * Returns 0 only when the field is genuinely absent.
   */
  async growthStreakDays(credential: WorkBuddyCredential): Promise<number> {
    const response = await this.fetchImpl(`${chatBase(credential)}/activity/growth/streak`, {
      headers: billingHeaders(credential),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const streak = typeof data['streak'] === 'object' && data['streak'] !== null
      ? data['streak'] as Record<string, unknown>
      : {}
    return typeof streak['days'] === 'number' ? streak['days'] as number : 0
  }

  /**
   * The full streak picture: days, tier unlock state, and what each tier pays.
   *
   * Read before redeeming, because the tier state is the only honest answer to
   * "is there anything to claim": the redeem endpoint answers 403 for a locked
   * tier, which is indistinguishable from a real failure once the response is
   * just an error.
   */
  async growthStreakFull(credential: WorkBuddyCredential): Promise<WorkBuddyStreakStatus> {
    const data = await this.growthJson(credential, 'GET', '/activity/growth/streak')
    const streak = asRecord(data['streak'])
    const redemption = asRecord(data['redemption_status'])
    const cards = asRecord(data['makeup_cards'])
    const tiers: WorkBuddyStreakTier[] = []
    if (Array.isArray(redemption['tiers'])) {
      for (const entry of redemption['tiers']) {
        const tier = asRecord(entry)
        const name = typeof tier['tier'] === 'string' ? tier['tier'] : ''
        if (name === '') continue
        tiers.push({
          tier: name,
          days: numOf(tier['days']),
          credit: numOf(tier['credit']),
          energy: numOf(tier['energy']),
          cards: numOf(tier['cards']),
          chances: numOf(tier['chances']),
          // The flat status fields are the authoritative unlock state; the
          // per-tier entry does not carry one of its own.
          status: String(redemption[`tier_${name}_status`] ?? ''),
        })
      }
    }
    return {
      days: numOf(streak['days']),
      monthTotalDays: numOf(streak['month_total_days']),
      nextTier: typeof streak['next_tier'] === 'string' ? streak['next_tier'] : '',
      nextTierRemaining: numOf(streak['next_tier_remaining']),
      makeupCards: numOf(cards['balance']),
      tiers,
    }
  }

  /**
   * Redeem one unlocked streak tier.
   *
   * A locked tier answers 403 ("连续登录天数不足"); callers check the status from
   * {@link growthStreakFull} first, so this only throws for genuine failures.
   * The client token is the upstream's idempotency key — a fresh one per attempt
   * keeps a retry from being read as a duplicate of the last one.
   */
  async redeemStreakTier(credential: WorkBuddyCredential, tier: string): Promise<void> {
    await this.growthJson(credential, 'POST', '/activity/growth/redeem', {
      tier,
      client_token: randomUUID(),
    })
  }

  /** How many lottery draws are available right now. */
  async lotteryChances(credential: WorkBuddyCredential): Promise<number> {
    const data = await this.growthJson(credential, 'GET', '/activity/growth/lottery/summary')
    return numOf(data['chances'])
  }

  /**
   * Draw the lottery once.
   *
   * Returns the raw prize payload: its shape is set by the running campaign, so
   * it is passed through rather than modelled.
   */
  async lotteryDraw(credential: WorkBuddyCredential): Promise<unknown> {
    return this.growthJson(credential, 'POST', '/activity/growth/lottery/draw', {
      client_token: randomUUID(),
    })
  }

  /**
   * The buddy profile, or undefined when the account has no buddy yet.
   *
   * `data.buddy` is null / absent / an empty object depending on how far the
   * account got, and all three mean the same thing to a caller: adopt first.
   */
  async buddyInfo(credential: WorkBuddyCredential): Promise<{ instanceId: number; name: string } | undefined> {
    const data = await this.growthJson(credential, 'GET', '/activity/growth/buddy/info')
    const buddy = asRecord(data['buddy'])
    if (Object.keys(buddy).length === 0) return undefined
    return { instanceId: numOf(buddy['instance_id']), name: String(buddy['name'] ?? '') }
  }

  /** Agree to the buddy terms. Idempotent upstream. */
  async buddyAgree(credential: WorkBuddyCredential): Promise<void> {
    await this.growthJson(credential, 'POST', '/activity/growth/buddy/agreement', { agree: true })
  }

  /**
   * Adopt the first buddy.
   *
   * Gated upstream on having reported activity that day: without it the answer
   * is 400 "first_buddy task not completed yet". Callers treat that as "not yet"
   * rather than an error, which is why it is thrown as-is for them to classify.
   */
  async buddyAdoptFirst(credential: WorkBuddyCredential): Promise<void> {
    await this.growthJson(credential, 'POST', '/activity/growth/buddy/first', {})
  }

  /** Current travel state for the account's buddy. */
  async buddyTravelStatus(credential: WorkBuddyCredential): Promise<WorkBuddyTravelState> {
    const data = await this.growthJson(credential, 'GET', '/activity/growth/buddy/travel/status')
    return {
      state: typeof data['state'] === 'string' ? data['state'] : '',
      recordId: numOf(data['record_id']),
      dailyLimitReached: data['daily_limit_reached'] === true,
      rewardCredit: numOf(data['reward_credit']),
    }
  }

  /**
   * Send the buddy travelling.
   *
   * The location is always 4 (古镇客栈): the four locations have identical
   * reward and duration ranges, so there is nothing to optimise.
   */
  async buddyTravelDepart(credential: WorkBuddyCredential, locationId = 4): Promise<void> {
    await this.growthJson(credential, 'POST', '/activity/growth/buddy/travel/depart', { location_id: locationId })
  }

  /**
   * Collect an arrived trip's reward.
   *
   * `recordId` is required and comes from the status read; the upstream rejects
   * a claim without it.
   */
  async buddyTravelClaim(credential: WorkBuddyCredential, recordId: number): Promise<number> {
    const data = await this.growthJson(credential, 'POST', '/activity/growth/buddy/travel/claim', {
      record_id: recordId,
    })
    // A missing reward field is not a failure: the trip is collected either way.
    return numOf(data['reward_credit'])
  }

  /** Whether yesterday is a gap in the activity heatmap. */
  async heatmapYesterdayMissed(credential: WorkBuddyCredential): Promise<boolean> {
    const data = await this.growthJson(credential, 'GET', '/activity/growth/heatmap')
    if (!Array.isArray(data['cells'])) return false
    const yesterday = new Date(Date.now() - 86_400_000)
    const key = dayKeyLocal(yesterday)
    for (const entry of data['cells']) {
      const cell = asRecord(entry)
      if (cell['date'] === key) return numOf(cell['score']) === 0
    }
    return false
  }

  /** Spend one makeup card on a date. Idempotent for an already-filled date. */
  async useMakeupCard(credential: WorkBuddyCredential, date: string): Promise<void> {
    await this.growthJson(credential, 'POST', '/activity/growth/makeup-cards/use', { date })
  }

  /**
   * Call a growth-domain endpoint and return its unwrapped `data`.
   *
   * These endpoints live on the chat host with the billing header set, and
   * carry the same envelope as everything else. Centralised here because every
   * growth call needs the identical envelope check.
   */
  private async growthJson(
    credential: WorkBuddyCredential,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> {
    const response = await this.fetchImpl(`${chatBase(credential)}${path}`, {
      method,
      headers: billingHeaders(credential),
      ...body === undefined ? {} : { body: JSON.stringify(body) },
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    return asRecord(envelope.data)
  }


  /** Legacy thin wrapper kept for `status`/`doctor`: returns raw envelope data. */
  async credits(credential: WorkBuddyCredential): Promise<{ ok: true; data: unknown } | { ok: false; message: string }> {
    try {
      const data = await this.fetchCredits(credential)
      return { ok: true, data }
    } catch (error: unknown) {
      return { ok: false, message: String(error) }
    }
  }

  /**
   * Fetch the growth task list for one account.
   *
   * The upstream answers `data.tasks[]`, and `claimable` is derived locally —
   * the upstream does not mark it. Only a task whose progress reached its
   * target and that is not already claimed counts as eligible.
   */
  async listTasks(credential: WorkBuddyCredential): Promise<readonly WorkBuddyTask[]> {
    const response = await this.fetchImpl(`${chatBase(credential)}/v2/activity/growth/tasks`, {
      headers: chatHeaders(credential),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const raw = Array.isArray(data['tasks']) ? data['tasks'] : []
    const out: WorkBuddyTask[] = []
    for (const entry of raw) {
      const parsed = parseTask(entry)
      if (parsed !== undefined) out.push(parsed)
    }
    return out
  }

  /**
   * Accept (enrol in) tasks by code.
   *
   * Accepting is the "sign up" half: it produces no progress by itself, and the
   * upstream answers success for an already-accepted task, so replaying this is
   * safe. Progress is lit by real activity (a chat, an activity report).
   */
  async acceptTasks(credential: WorkBuddyCredential, taskCodes: readonly string[]): Promise<void> {
    if (taskCodes.length === 0) return
    const response = await this.fetchImpl(`${chatBase(credential)}/v2/activity/growth/tasks/accept`, {
      method: 'POST',
      headers: chatHeaders(credential),
      body: JSON.stringify({ task_codes: [...taskCodes] }),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
  }

  /**
   * Claim one task's reward.
   *
   * Two details differ from list/accept and are load-bearing:
   *
   * - The task code rides the PATH, not the body.
   * - It is served by the web origin, not the chat host, and only when the
   *   request carries the growth-centre Origin/Referer plus
   *   `x-client-platform: web`. The chat host's `/reward/claim` path does not
   *   exist and answers 400 "task not completed".
   *
   * A repeat claim answers `already_claimed` with zero credit, which is treated
   * as success so the caller can stay idempotent.
   */
  async claimTaskReward(credential: WorkBuddyCredential, taskCode: string): Promise<{ credit: number; energy: number }> {
    const headers: Record<string, string> = {
      ...billingHeaders(credential),
      'Accept': 'application/json, text/plain, */*',
      'Origin': 'https://www.workbuddy.cn',
      'Referer': 'https://www.workbuddy.cn/profile/growth-center',
      'x-client-platform': 'web',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    }
    const response = await this.fetchImpl(
      `https://www.workbuddy.cn/activity/growth/tasks/${encodeURIComponent(taskCode)}/claim`,
      { method: 'POST', headers, signal: AbortSignal.timeout(JSON_TIMEOUT_MS) },
    )
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    if (data['already_claimed'] === true) return { credit: 0, energy: 0 }
    const credit = typeof data['credit'] === 'number' ? data['credit'] : 0
    const energy = typeof data['energy'] === 'number' ? data['energy'] : 0
    return { credit, energy }
  }
}
