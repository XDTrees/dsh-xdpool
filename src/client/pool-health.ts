/**
 * Account-pool health and status helpers for the info-center view.
 *
 * Kept as pure functions (no React, no RPC) so the judgement rules are testable
 * without a DOM:
 *
 *   · channelHealth — is this channel usable at all, partly degraded, or dead?
 *   · claimState    — is today's check-in done, still owed, or not applicable?
 *   · relativeAge   — "just now / 7 minutes ago" for the last successful read.
 *
 * The product rule behind them: the account pool is opened to answer "is my
 * stuff alive" in one glance, so the badge has to be right even when a channel
 * is "connected" and its only account expired months ago — the exact lie the
 * old green pill told.
 *
 * @module dsh-xdpool/client/pool-health
 */

/** What one channel's roster currently amounts to. */
export type ChannelHealthTone = 'ok' | 'warn' | 'err' | 'none'

export interface ChannelHealth {
  tone: ChannelHealthTone
  /** Every account on the channel, enabled or not. */
  total: number
  /** Enabled accounts whose expiry has not passed (or that never expire). */
  live: number
  /** Enabled accounts whose `expiresAt` is at or before `now`. */
  expired: number
}

/**
 * Judge a channel from its accounts alone.
 *
 * `enabled: false` counts as not live: a switched-off account cannot serve a
 * request, so a channel whose every account is switched off is "dead" for the
 * reader just like an expired one. `expiresAt` is epoch ms; a value at or
 * before `now` is expired.
 */
export function channelHealth(
  accounts: readonly { expiresAt?: number | undefined; enabled?: boolean | undefined }[],
  now: number = Date.now(),
): ChannelHealth {
  const total = accounts.length
  if (total === 0) return { tone: 'none', total: 0, live: 0, expired: 0 }
  const enabled = accounts.filter(account => account.enabled !== false)
  const expired = enabled.filter(account =>
    typeof account.expiresAt === 'number' && Number.isFinite(account.expiresAt) && account.expiresAt <= now).length
  const live = enabled.length - expired
  const tone: ChannelHealthTone = live === 0 ? 'err' : expired > 0 ? 'warn' : 'ok'
  return { tone, total, live, expired }
}

/** What today's check-in still owes the reader. */
export type ClaimTone = 'done' | 'todo' | 'unknown' | 'none'

export interface ClaimState {
  tone: ClaimTone
  /** Accounts that already checked in today. */
  claimed: number
  /** Enabled accounts, i.e. the denominator the pack reports against. */
  total: number
  /** Enabled accounts still owed a check-in. */
  left: number
  /**
   * Enabled accounts whose state could not be read.
   *
   * They are neither "checked in" nor "definitely not": the pack answered
   * `null`, so the card must not count them as owed (that is the "0/N even
   * though I signed in" lie) and must not hide them either.
   */
  unknown: number
}

/**
 * Turn the pack's per-account check-in flags into the one line the card shows.
 *
 * `canClaim` is false for a channel the pack has no check-in path for (and for
 * Marvis), where "0/N" would read as "you are behind" instead of "there is
 * nothing to collect". A zero-account channel is `none` for the same reason.
 */
export function claimState(input: {
  claimed: number
  enabled: number
  canClaim: boolean
  /** Accounts whose status could not be read; counted apart from `left`. */
  unknown?: number
}): ClaimState {
  const total = Math.max(0, Math.trunc(input.enabled))
  const claimed = Math.min(Math.max(0, Math.trunc(input.claimed)), total)
  const unknown = Math.min(Math.max(0, Math.trunc(input.unknown ?? 0)), total - claimed)
  const left = total - claimed - unknown
  if (!input.canClaim || total === 0) return { tone: 'none', claimed, total, left: 0, unknown: 0 }
  if (left > 0) return { tone: 'todo', claimed, total, left, unknown }
  if (unknown > 0) return { tone: 'unknown', claimed, total, left: 0, unknown }
  return { tone: 'done', claimed, total, left: 0, unknown: 0 }
}

/** One per-account check-in row as the pack's `credits.status` reports it. */
export interface CheckinStatusLike {
  todayCheckedIn?: boolean | undefined
}

/** The WorkBuddy lane's per-account check-in map. */
export interface LaneCheckinLike {
  checkin?: ReadonlyMap<string, boolean> | undefined
}

/**
 * One answer for "did this account check in today?".
 *
 * The pack's `credits.status` and the plugin's WorkBuddy lane status are two
 * halves of the same fact. The top chip used to merge them while the account
 * card read only the pack row, which is how a checked-in WorkBuddy account
 * could still say 未领取 on its own card.
 */
export function isAccountCheckedIn(
  account: { id: string },
  status: CheckinStatusLike | undefined,
  lane: LaneCheckinLike | undefined,
): boolean {
  return status?.todayCheckedIn === true || lane?.checkin?.get(account.id) === true
}

/** `YYYY-MM-DD` in the user's own calendar (not UTC), for day-scoped state. */
export function localDateKey(now: Date = new Date()): string {
  const year = String(now.getFullYear()).padStart(4, '0')
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** What one account's check-in state actually is. */
export type CheckinState = 'checked-in' | 'not-checked-in' | 'unknown'

export interface CheckinStateInput {
  account: { id: string }
  /** The pack's `credits.status` row; `unknown` marks a failed read. */
  status?: (CheckinStatusLike & { unknown?: boolean | undefined; observedOn?: string | undefined }) | undefined
  /** The WorkBuddy lane's per-account map, when this row is a lane account. */
  lane?: LaneCheckinLike | undefined
  /**
   * The local date an explicit claim confirmed (`YYYY-MM-DD`), if any.
   *
   * Only TODAY's confirmation counts: one kept past midnight would hide the
   * upstream's fresh "not checked in" answer and show 已签 forever.
   */
  confirmedDate?: string | undefined
  /** Today's local date key (`localDateKey()`). */
  today: string
}

/**
 * Decide one account's check-in state.
 *
 * Order matters: a positive answer (upstream `todayCheckedIn` or a same-day
 * local confirmation) wins; then an unreadable row is `unknown` — NOT
 * `not-checked-in`, which is the bug this function exists to prevent; only a
 * row the upstream actually answered is "未签".
 */
export function checkinStateOf(input: CheckinStateInput): CheckinState {
  const { account, status, lane, confirmedDate, today } = input
  const laneAnswer = lane?.checkin?.get(account.id)
  if (laneAnswer === true) return 'checked-in'
  if (confirmedDate !== undefined && confirmedDate === today) return 'checked-in'
  if (laneAnswer === false) return 'not-checked-in'
  /*
   * No row at all means "we have never read this account" (first load, refused
   * call, provider without status) — that is unknown, never "未签".
   */
  if (status === undefined) return 'unknown'
  if (status.unknown === true) return 'unknown'
  /*
   * A check-in state is a DAILY fact: a row only speaks for the day it was
   * observed. The stored snapshot survives up to seven days, so neither
   * yesterday's `checked_in: true` NOR yesterday's explicit "未签" may stand in
   * for today after an unreadable re-read — both are stale and become unknown.
   */
  if (status.observedOn !== today) return 'unknown'
  return status.todayCheckedIn === true ? 'checked-in' : 'not-checked-in'
}

/**
 * Drop a row's stale 签到 failure badge once the reason it was set has moved on.
 *
 * The badge is recorded by `claimOne()` and must survive an ordinary failure: a
 * healthy account whose 签到 got an HTTP 500 keeps its message until the user
 * retries or the situation changes. So this clears ONLY on positive evidence the
 * reason is gone:
 *
 *   - the account is now confirmed signed in today (`confirmedToday`), or
 *   - its credential recovered this pass — `credentialDead` flipped true → false.
 *
 * It deliberately does NOT clear on `!credentialDead` alone: that would erase a
 * genuine failure the moment the next render saw a healthy row. Returns the SAME
 * map reference when nothing changed, so a React setter with it is a no-op.
 */
export interface CheckinFailurePruneInput {
  failed: ReadonlyMap<string, string>
  /** `credentialDead` from the previous account snapshot, by id. */
  wasDead: ReadonlyMap<string, boolean>
  /** `credentialDead` now, by id. */
  isDead: ReadonlyMap<string, boolean>
  /** Account ids whose check-in is confirmed for today. */
  confirmedToday: ReadonlySet<string>
}

export function pruneCheckinFailures(input: CheckinFailurePruneInput): ReadonlyMap<string, string> {
  const { failed, wasDead, isDead, confirmedToday } = input
  let next: Map<string, string> | undefined
  for (const id of failed.keys()) {
    const recovered = wasDead.get(id) === true && isDead.get(id) !== true
    if (!confirmedToday.has(id) && !recovered) continue
    next ??= new Map(failed)
    next.delete(id)
  }
  return next ?? failed
}

/**
 * The account a pack-managed channel will reach for next.
 *
 * The pack has no preferred-account field: each vendor's account array IS the
 * priority list, walked in order (and `account.reorder` rewrites exactly that
 * array). So "first choice" is the first USABLE row — the single definition the
 * 首选 badge, the ⋯ menu and the reorder request all have to share, or the card
 * would show one account as preferred while the pack serves another.
 */

/** One row's usability for "first choice" purposes. */
export interface FirstChoiceAccountLike {
  id: string
  enabled?: boolean | undefined
  /** Credential/package expiry, epoch ms; a passed value cannot serve. */
  expiresAt?: number | undefined
  /** The upstream already said this sign-in is dead. */
  credentialDead?: boolean | undefined
}

/**
 * Can this account be preferred?
 *
 * Disabled, expired and dead sign-ins are all skipped by the pack, so marking
 * one as 首选 would show a badge for an account that can never serve. The ⋯
 * menu, the defensive guard in `preferAccount` and the badge all ask this one
 * question.
 */
export function accountUsable(account: FirstChoiceAccountLike, now: number = Date.now()): boolean {
  if (account.enabled === false) return false
  if (account.credentialDead === true) return false
  if (typeof account.expiresAt === 'number' && Number.isFinite(account.expiresAt) && account.expiresAt <= now) return false
  return true
}

export function firstChoiceAccountId(
  accounts: readonly FirstChoiceAccountLike[],
  now: number = Date.now(),
): string | undefined {
  return accounts.find(account => accountUsable(account, now))?.id
}

/**
 * The ONE account allowed to render as 首选 for a pack channel.
 *
 * Two signals can name a favourite at the same time — a `preferred` flag left in
 * the stored snapshot and the array order `account.reorder` persists — and
 * honouring both painted two cards as 「首选」 at once. The explicit flag wins
 * (it is what the detail page writes), the order is only the fallback, and the
 * result is a single id: `undefined` means nothing is preferred.
 */
export function singlePreferredId(
  accounts: readonly (FirstChoiceAccountLike & { preferred?: boolean | undefined })[],
  now: number = Date.now(),
): string | undefined {
  const usable = accounts.filter(account => accountUsable(account, now))
  return usable.find(account => account.preferred === true)?.id ?? usable[0]?.id
}

/** The credits flags a channel declares (a subset of the roster row). */
export interface ChannelCreditFlagsLike {
  credits?: { status?: boolean | undefined; claim?: boolean | undefined } | undefined
}

/**
 * Should the card read this channel's `credits.status`?
 *
 * `status` is the documented flag, but `claim` is equally sufficient: a channel
 * that can claim has a check-in state worth reading. Requiring `status` alone
 * made the card silently skip TRAE whenever the host's channel document was
 * older than the roster (only `claim` declared) — the claim succeeded, the
 * answer was never asked for, and the page sat at 「今日未签 0/N」 forever.
 */
export function supportsCreditStatus(channel: ChannelCreditFlagsLike | undefined): boolean {
  return channel?.credits?.status === true || channel?.credits?.claim === true
}

/** One account's check-in row, as `credits.status` reports it. */
export interface CreditStatusLike {
  accountId: string
  nickname?: string
  todayCheckedIn?: boolean
  todayCredit?: number
  /** The pack could not read this account (upstream row was `null`). */
  unknown?: true
  /**
   * Local date (`YYYY-MM-DD`) this row was observed.
   *
   * Set for EVERY explicit upstream answer (checked-in and not-checked-in), so
   * a later merge/derivation can tell whether the row still speaks for today.
   */
  observedOn?: string
}

/** Downgrade any explicit answer whose observation date is not today. */
function expireStaleCheckedIn<T extends CreditStatusLike>(row: T, today: string): T {
  if (row.unknown === true || row.observedOn === today) return row
  return {
    accountId: row.accountId,
    ...(row.nickname === undefined ? {} : { nickname: row.nickname }),
    unknown: true as const,
  } as T
}

/**
 * Merge a fresh `credits.status` read over the previous one.
 *
 * `null` from the pack means "could not read", NOT "not checked in". Replacing
 * a known `todayCheckedIn: true` with it flips the badge back to 未签 for what
 * is only a failed read — the exact "signed in, then reverted" report. An
 * unknown row therefore keeps the previous answer; a row the upstream actually
 * answered (even `checked_in: false`) replaces it.
 *
 * An empty answer keeps everything it can still vouch for: rows observed today
 * survive, while ANY explicit answer from an earlier day — checked-in or not —
 * is downgraded to `unknown` — the cache lives seven days, the day does not.
 */
export function mergeCreditStatuses<T extends CreditStatusLike>(
  previous: readonly T[],
  next: readonly T[],
  today: string = localDateKey(),
): readonly T[] {
  if (next.length === 0) return previous.map(row => expireStaleCheckedIn(row, today))
  const before = new Map(previous.map(row => [row.accountId, row]))
  const merged: T[] = []
  for (const row of next) {
    const old = before.get(row.accountId)
    if (row.unknown === true && old !== undefined) {
      const kept = expireStaleCheckedIn(old, today)
      if (kept.unknown !== true) {
        merged.push({ ...kept, ...(row.nickname === undefined ? {} : { nickname: row.nickname }) })
        continue
      }
    }
    merged.push(row)
  }
  return merged
}

/**
 * Human age of a timestamp, for the header's "更新于 …" line.
 *
 * Deliberately coarse: the number exists to answer "is this stale", not to be a
 * clock. `undefined` means there was never a successful read to date.
 */
export function relativeAge(at: number | undefined, now: number = Date.now()): string | undefined {
  if (at === undefined || !Number.isFinite(at) || at <= 0) return undefined
  const seconds = Math.max(0, Math.floor((now - at) / 1000))
  if (seconds < 45) return '刚刚'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 1) return '不到 1 分钟前'
  if (minutes < 60) return `${String(minutes)} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${String(hours)} 小时前`
  return `${String(Math.floor(hours / 24))} 天前`
}

/* ============================================================
   渠道积分资产汇总
   ------------------------------------------------------------
   口径与 `balancesTotal` 一致：只把 `balanceAmount()` 读得出来的
   账号余额计入总积分；读不到（error / 无 balance）就是 0。

   包（packages）只负责把总积分拆成「永久 / 临期」，不再另加一遍：
   临期 = min(总积分, 未来到期包之和)，永久 = 总积分 - 临期。
   因此每层都严格闭合 total === permanent + expiring；已过期的包
   不计入临期（也不是「即将过期」），但它的金额仍留在厂商报的
   总余额里，最后落在永久残值上 —— 这与 `balancesTotal` 不读
   packages 的现有口径一致。
   ============================================================ */

/** One package as the asset card needs it (a subset of ChannelCreditPackage). */
export interface CreditPackageEntry {
  amount?: number | undefined
  total?: number | undefined
  expiresAt?: number | undefined
}

/** One account's readable balance plus its dated packages. */
export interface CreditAccountEntry {
  id: string
  name?: string | undefined
  /** `balanceAmount(balance.balance)`; undefined means unreadable, not zero. */
  total?: number | undefined
  packages?: readonly CreditPackageEntry[] | undefined
  /**
   * Account-level expiry, only used when the balance carries no dated package.
   *
   * WorkBuddy lanes report `account.credits.total` plus `account.expiresAt`
   * (the same pair the `.acct` card prints); without this fallback the asset
   * card saw no balance row and painted 0 / 0 / 0 / —.
   */
  expiresAt?: number | undefined
}

export interface NearestExpiry {
  /** The earliest exact expiry timestamp. */
  at: number
  /** Everything expiring on that same local calendar day. */
  amount: number
  /** Whole local days from `now` to that day; 0 means today. */
  daysLeft: number
}

export interface AccountCreditSummary {
  id: string
  name: string
  total: number
  permanent: number
  expiring: number
  nearestExpiry: NearestExpiry | null
}

export interface PoolCreditSummary {
  total: number
  permanent: number
  expiring: number
  nearestExpiry: NearestExpiry | null
  accounts: readonly AccountCreditSummary[]
}

const CREDIT_DAY_MS = 86_400_000

/** Local midnight for a timestamp, so "same day" and daysLeft follow the user's calendar. */
function localDayStart(at: number): number {
  const day = new Date(at)
  day.setHours(0, 0, 0, 0)
  return day.getTime()
}

function localDaysLeft(at: number, now: number): number {
  return Math.max(0, Math.round((localDayStart(at) - localDayStart(now)) / CREDIT_DAY_MS))
}

interface DatedAmount {
  at: number
  amount: number
}

/** Future, positive packages only; expired bundles are gone, not expiring. */
function futureDatedAmounts(packages: readonly CreditPackageEntry[] | undefined, now: number): DatedAmount[] {
  const out: DatedAmount[] = []
  for (const pkg of packages ?? []) {
    const amount = pkg.amount
    const at = pkg.expiresAt
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) continue
    if (typeof at !== 'number' || !Number.isFinite(at) || at <= now) continue
    out.push({ at, amount })
  }
  return out
}

/** Earliest expiry and the sum of everything on that same local day. */
function nearestOf(dated: readonly DatedAmount[], now: number): NearestExpiry | null {
  if (dated.length === 0) return null
  const earliest = dated.reduce((min, row) => (row.at < min.at ? row : min), dated[0] as DatedAmount)
  const day = localDayStart(earliest.at)
  const amount = dated
    .filter(row => localDayStart(row.at) === day)
    .reduce((sum, row) => sum + row.amount, 0)
  return { at: earliest.at, amount, daysLeft: localDaysLeft(earliest.at, now) }
}

/** 卡片上「余额」一栏该画什么。 */
export type AccountCreditDisplay = 'pending' | 'unknown' | 'known'

/**
 * 账号余额该画成数字、省略号，还是「未知」。
 *
 * WHY THIS EXISTS
 *
 * 卡片以前写的是 `amount(value ?? 0)`：读不到余额时 `value` 是 undefined，
 * 于是屏幕上出现一个**真实的 0**。配合一个绿色的「正常」徽标，用户看到的是
 * 「这个账号有 0 积分」——而事实是「这次没读到」。两者要采取的动作完全不同
 * （一个是「没额度了」，一个是「登录态被拒，去重登」），所以这里把三态拆开：
 *
 * - `pending`：还在读，先画省略号，不假装知道；
 * - `unknown`：读失败且没有上一次的值，不能画 0；
 * - `known`：上游真的给了数，0 就是 0。
 */
export function accountCreditDisplay(value: number | undefined, pending: boolean): AccountCreditDisplay {
  if (typeof value === 'number' && Number.isFinite(value)) return 'known'
  return pending ? 'pending' : 'unknown'
}

/**
 * Summarize one channel's credits, per account and in total.
 *
 * Accounts keep their roster order only until sorting: soonest expiry first,
 * then larger totals first, then the rest by total. Parsing is deliberately
 * strict — no `package.remaining` (that is a percentage on some vendors) and
 * no invented fields.
 */
export function summarizePoolCredits(
  entries: readonly CreditAccountEntry[],
  now: number = Date.now(),
): PoolCreditSummary {
  const allDated: DatedAmount[] = []
  const accounts: AccountCreditSummary[] = entries.map(entry => {
    const readable = typeof entry.total === 'number' && Number.isFinite(entry.total)
    const total = readable ? Math.max(0, entry.total as number) : 0
    // A zero/absent balance has no available credits to classify, even if the
    // vendor sent packages: taking their expiry would make the card highlight
    // credits that the account cannot spend.
    let dated = readable && total > 0 ? futureDatedAmounts(entry.packages, now) : []
    /*
      WorkBuddy 的 lane 账号没有 credits.balances 行：`.acct` 卡用的是
      `account.credits.total` 与 `account.expiresAt`。资产卡与它同源：
      没有带日期的包时，把整笔余额挂到账号到期时间上。若账号卡没有
      到期时间，就仍是全永久。
    */
    if (dated.length === 0 && total > 0
      && typeof entry.expiresAt === 'number' && Number.isFinite(entry.expiresAt)
      && entry.expiresAt > now) {
      dated = [{ at: entry.expiresAt, amount: total }]
    }
    allDated.push(...dated)
    const expiringRaw = dated.reduce((sum, row) => sum + row.amount, 0)
    const expiring = Math.min(total, expiringRaw)
    return {
      id: entry.id,
      name: entry.name === undefined || entry.name === '' ? entry.id : entry.name,
      total,
      permanent: total - expiring,
      expiring,
      nearestExpiry: nearestOf(dated, now),
    }
  })

  accounts.sort((a, b) => {
    if (a.nearestExpiry !== null && b.nearestExpiry !== null) {
      if (a.nearestExpiry.at !== b.nearestExpiry.at) return a.nearestExpiry.at - b.nearestExpiry.at
      return b.total - a.total
    }
    if (a.nearestExpiry !== null) return -1
    if (b.nearestExpiry !== null) return 1
    return b.total - a.total
  })

  return {
    total: accounts.reduce((sum, row) => sum + row.total, 0),
    permanent: accounts.reduce((sum, row) => sum + row.permanent, 0),
    expiring: accounts.reduce((sum, row) => sum + row.expiring, 0),
    nearestExpiry: nearestOf(allDated, now),
    accounts,
  }
}

/** The two-tone level gauge for one account card. */
export interface AccountCreditGauge {
  remaining: number
  permanent: number
  expiring: number
  /** Sum of package capacities; 0 when nothing reports a usable total. */
  capacity: number
  permanentPct: number
  expiringPct: number
}

/**
 * Turn one account's credits into fill percentages.
 *
 * `permanent` / `expiring` come from the SAME `summarizePoolCredits` split the
 * asset card uses, so the card and the asset table cannot disagree.
 *
 * Capacity is per package: a real `total > 0` is the full bucket (at least the
 * remaining amount), otherwise the package's absolute `amount` is the full
 * bucket because we have no better denominator. The used part is the blank
 * remainder — it is never painted.
 */
export function accountCreditGauge(entry: CreditAccountEntry, now: number = Date.now()): AccountCreditGauge {
  const summary = summarizePoolCredits([entry], now).accounts[0]
  const remaining = summary?.total ?? 0
  const permanent = summary?.permanent ?? 0
  const expiring = summary?.expiring ?? 0
  let capacity = 0
  for (const pkg of entry.packages ?? []) {
    const amount = pkg.amount
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) continue
    const total = pkg.total
    capacity += typeof total === 'number' && Number.isFinite(total) && total > 0
      ? Math.max(total, amount)
      : amount
  }
  const full = Math.max(capacity, remaining)
  if (remaining <= 0 || full <= 0) {
    return { remaining, permanent, expiring, capacity: full, permanentPct: 0, expiringPct: 0 }
  }
  const rawPermanent = (permanent / full) * 100
  const permanentPct = Math.min(100, Math.max(0, rawPermanent))
  const expiringPct = Math.min(100 - permanentPct, Math.max(0, (expiring / full) * 100))
  return { remaining, permanent, expiring, capacity: full, permanentPct, expiringPct }
}
