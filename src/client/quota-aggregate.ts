/**
 * Pure 3-level quota aggregation (Channel -> Account -> Resource Package).
 *
 * Strict correctness invariants:
 * 1. Never double-count summary windows (`Total credits` / `总积分`) together
 *    with their `aside: true` sub-packages.
 * 2. Never mix different units (credits vs tokens vs other).
 * 3. Only classify credits as expiring when a real timestamp (`runsOutAt` or
 *    `resetsAt`) falls within the explicit horizon (default 30 days).
 * 4. Only classify credits as permanent when API explicitly marks non-expiring
 *    (`outlasts > 0` or `unlimited === true`).
 * 5. Remaining credits with no expiry timestamp and no permanent marker go into
 *    `unknownExpiry` ("到期时间未知"), never silently into permanent.
 * 6. Channel/account percentages are computed from summed totals, never by
 *    averaging per-account percentages.
 */

export const DEFAULT_EXPIRING_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

export type ResourceUnitKind = 'credits' | 'tokens' | 'other'
export type PackageRole = 'summary' | 'package'

export interface RawQuotaWindow {
  name: string
  used: number | null
  remaining: number | null
  amount?: number | null
  limit: number | null
  unit: string
  resetsAt: string | null
  runsOutAt?: string | null
  runsOut?: number | null
  outlasts?: number | null
  aside?: boolean
  unlimited?: boolean
  display: string
}

export interface RawQuotaEntry {
  provider: string
  name: string
  kind: string
  plan?: string
  user?: string
  alias?: string
  balance?: string
  error?: string
  readAt?: string
  lastServedAt?: string
  last?: boolean
  windows: RawQuotaWindow[]
}

export interface RawAccountEntry {
  provider: string
  id: string
  label: string
  kind: string
  enabled: boolean
  plan?: string
  user?: string
}

export interface UnitTotals {
  total: number
  used: number
  remaining: number
  remainingPercent: number | null
}

export interface CreditBreakdown extends UnitTotals {
  expiringSoon: number
  permanent: number
  unknownExpiry: number
  expiringWindowDays: number
}

export interface PackageNode {
  name: string
  unitKind: ResourceUnitKind
  unitLabel: string
  role: PackageRole
  usedAmount: number | null
  totalAmount: number | null
  remainingAmount: number | null
  remainingPercent: number | null
  expiresAt: string | null
  expiringSoonAmount: number
  permanentAmount: number
  unknownExpiryAmount: number
  isExpiringSoon: boolean
  display: string
  readAt: string | null
}

export interface AccountQuotaNode {
  key: string
  provider: string
  accountId: string
  label: string
  alias?: string
  user?: string
  plan?: string
  kind: string
  enabled: boolean
  error?: string
  balance?: string
  readAt: string | null
  lastServedAt: string | null
  credits: CreditBreakdown | null
  tokens: UnitTotals | null
  packages: PackageNode[]
}

export interface ChannelQuotaSummary {
  provider: string
  name: string
  accountCount: number
  enabledAccountCount: number
  credits: CreditBreakdown | null
  tokens: UnitTotals | null
  latestReadAt: string | null
  latestServedAt: string | null
  accounts: AccountQuotaNode[]
}

const SUMMARY_NAME_RE = /^(total\s*credits|总积分)$/iu
const TOKEN_NAME_RE = /\btokens?\b|令牌/iu

export function classifyUnit(w: Pick<RawQuotaWindow, 'unit' | 'name'>): ResourceUnitKind {
  const unit = (w.unit || '').trim().toLowerCase()
  if (unit === 'credits' || unit === 'credit' || unit === '积分') return 'credits'
  if (unit === 'tokens' || unit === 'token') return 'tokens'
  if (TOKEN_NAME_RE.test(w.name)) return 'tokens'
  if (/credit|积分/iu.test(w.name)) return 'credits'
  return 'other'
}

function parseTimestamp(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string' || iso.trim() === '') return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

function resolveAmounts(w: RawQuotaWindow): { total: number | null; used: number | null; remaining: number | null } {
  const total = typeof w.limit === 'number' && Number.isFinite(w.limit) && w.limit > 0 ? w.limit : null
  if (total === null) return { total: null, used: null, remaining: null }
  let used: number | null = null
  if (typeof w.amount === 'number' && Number.isFinite(w.amount) && w.amount >= 0) {
    used = Math.min(total, w.amount)
  } else if (typeof w.used === 'number' && Number.isFinite(w.used) && w.used >= 0 && w.used <= 100) {
    used = (total * w.used) / 100
  } else if (typeof w.remaining === 'number' && Number.isFinite(w.remaining) && w.remaining >= 0 && w.remaining <= 100) {
    used = total - (total * w.remaining) / 100
  }
  const remaining = used !== null ? Math.max(0, total - used) : null
  return { total, used, remaining }
}

function makeUnitTotals(total: number, used: number, remaining: number): UnitTotals {
  return {
    total,
    used,
    remaining,
    remainingPercent: total > 0 ? Math.max(0, Math.min(100, (remaining / total) * 100)) : null,
  }
}

function isSummaryWindow(w: RawQuotaWindow, allSameUnit: readonly RawQuotaWindow[]): boolean {
  if (w.aside === true) return false
  if (SUMMARY_NAME_RE.test(w.name.trim())) return true
  const hasAsideSiblings = allSameUnit.some((other) => other !== w && other.aside === true)
  return hasAsideSiblings
}

function buildPackageNode(
  w: RawQuotaWindow,
  unitKind: ResourceUnitKind,
  role: PackageRole,
  readAt: string | null,
  nowMs: number,
  horizonMs: number,
): PackageNode {
  const { total, used, remaining } = resolveAmounts(w)
  const expiresAt = w.runsOutAt ?? w.resetsAt ?? null
  const expiresMs = parseTimestamp(expiresAt)
  const isExpiringSoon = expiresMs !== null && expiresMs >= nowMs && expiresMs <= nowMs + horizonMs

  let expiringSoonAmount = 0
  let permanentAmount = 0
  let unknownExpiryAmount = 0

  if (unitKind === 'credits' && remaining !== null) {
    const explicitRunsOut = typeof w.runsOut === 'number' && Number.isFinite(w.runsOut) && w.runsOut > 0 ? w.runsOut : null
    const explicitOutlasts = typeof w.outlasts === 'number' && Number.isFinite(w.outlasts) && w.outlasts > 0 ? w.outlasts : null

    if (explicitRunsOut !== null && isExpiringSoon) {
      expiringSoonAmount = Math.min(remaining, explicitRunsOut)
    } else if (isExpiringSoon) {
      expiringSoonAmount = remaining
    }

    if (explicitOutlasts !== null) {
      permanentAmount = Math.min(Math.max(0, remaining - expiringSoonAmount), explicitOutlasts)
    } else if (w.unlimited === true) {
      permanentAmount = Math.max(0, remaining - expiringSoonAmount)
    }

    // Any remaining credits neither timed to expire nor explicitly marked permanent -> unknownExpiry
    if (expiresMs === null && explicitOutlasts === null && w.unlimited !== true) {
      unknownExpiryAmount = Math.max(0, remaining - expiringSoonAmount - permanentAmount)
    }
  }

  return {
    name: w.name,
    unitKind,
    unitLabel: w.unit || (unitKind === 'credits' ? 'credits' : unitKind === 'tokens' ? 'tokens' : ''),
    role,
    usedAmount: used,
    totalAmount: total,
    remainingAmount: remaining,
    remainingPercent: total !== null && remaining !== null && total > 0
      ? Math.max(0, Math.min(100, (remaining / total) * 100))
      : w.remaining,
    expiresAt,
    expiringSoonAmount,
    permanentAmount,
    unknownExpiryAmount,
    isExpiringSoon,
    display: w.display,
    readAt,
  }
}

export function buildChannelHierarchy(options: {
  quotas: readonly RawQuotaEntry[]
  accounts?: readonly RawAccountEntry[]
  nowMs?: number
  expiringDays?: number
}): ChannelQuotaSummary[] {
  const nowMs = options.nowMs ?? Date.now()
  const expiringDays = options.expiringDays ?? DEFAULT_EXPIRING_DAYS
  const horizonMs = expiringDays * DAY_MS

  const channelMap = new Map<string, {
    provider: string
    name: string
    accounts: AccountQuotaNode[]
  }>()

  const ensureChannel = (provider: string, name: string) => {
    let ch = channelMap.get(provider)
    if (ch === undefined) {
      ch = { provider, name: name || provider, accounts: [] }
      channelMap.set(provider, ch)
    } else if (ch.name === ch.provider && name && name !== provider) {
      ch.name = name
    }
    return ch
  }

  const matchedAccountIds = new Set<string>()
  const accountsByProvider = new Map<string, RawAccountEntry[]>()
  for (const acc of options.accounts ?? []) {
    const list = accountsByProvider.get(acc.provider) ?? []
    list.push(acc)
    accountsByProvider.set(acc.provider, list)
  }

  // 1. Build account nodes from quota entries
  for (let i = 0; i < options.quotas.length; i += 1) {
    const q = options.quotas[i]!
    const ch = ensureChannel(q.provider, q.name)
    const providerAccounts = accountsByProvider.get(q.provider) ?? []
    const matched = providerAccounts.find((a) =>
      !matchedAccountIds.has(`${a.provider}:${a.id}`) && (
        (q.alias !== undefined && a.label === q.alias)
        || (q.user !== undefined && (a.user === q.user || a.label === q.user))
      ),
    )
    if (matched !== undefined) matchedAccountIds.add(`${matched.provider}:${matched.id}`)

    const creditWindows = q.windows.filter((w) => classifyUnit(w) === 'credits')
    const tokenWindows = q.windows.filter((w) => classifyUnit(w) === 'tokens')
    const otherWindows = q.windows.filter((w) => classifyUnit(w) === 'other')

    const summaryCreditWindows = creditWindows.filter((w) => isSummaryWindow(w, creditWindows))
    const authoritativeCreditWindows = summaryCreditWindows.length > 0
      ? summaryCreditWindows
      : creditWindows.filter((w) => w.aside !== true).length > 0
        ? creditWindows.filter((w) => w.aside !== true)
        : creditWindows

    const packages: PackageNode[] = [
      ...creditWindows.map((w) => buildPackageNode(
        w,
        'credits',
        summaryCreditWindows.includes(w) ? 'summary' : 'package',
        q.readAt ?? null,
        nowMs,
        horizonMs,
      )),
      ...tokenWindows.map((w) => buildPackageNode(w, 'tokens', 'package', q.readAt ?? null, nowMs, horizonMs)),
      ...otherWindows.map((w) => buildPackageNode(w, 'other', 'package', q.readAt ?? null, nowMs, horizonMs)),
    ]

    // Sort packages: earliest expiry first, then unknown/no-expiry
    packages.sort((a, b) => {
      const am = parseTimestamp(a.expiresAt)
      const bm = parseTimestamp(b.expiresAt)
      if (am !== null && bm !== null) return am - bm
      if (am !== null) return -1
      if (bm !== null) return 1
      if (a.role !== b.role) return a.role === 'summary' ? 1 : -1
      return a.name.localeCompare(b.name)
    })

    // Aggregate credits strictly from authoritative windows (zero double counting)
    let credits: CreditBreakdown | null = null
    if (authoritativeCreditWindows.length > 0) {
      let cTotal = 0
      let cUsed = 0
      let cRem = 0
      let cExp = 0
      let cPerm = 0
      let cUnk = 0
      let hasAny = false
      for (const w of authoritativeCreditWindows) {
        const node = buildPackageNode(w, 'credits', 'summary', q.readAt ?? null, nowMs, horizonMs)
        if (node.totalAmount !== null && node.usedAmount !== null && node.remainingAmount !== null) {
          hasAny = true
          cTotal += node.totalAmount
          cUsed += node.usedAmount
          cRem += node.remainingAmount
          cExp += node.expiringSoonAmount
          cPerm += node.permanentAmount
          cUnk += node.unknownExpiryAmount
        }
      }
      if (hasAny) {
        credits = {
          ...makeUnitTotals(cTotal, cUsed, cRem),
          expiringSoon: cExp,
          permanent: cPerm,
          unknownExpiry: cUnk,
          expiringWindowDays: expiringDays,
        }
      }
    }

    // Aggregate tokens separately (never mixed with credits)
    let tokens: UnitTotals | null = null
    if (tokenWindows.length > 0) {
      let tTotal = 0
      let tUsed = 0
      let tRem = 0
      let hasAny = false
      for (const w of tokenWindows) {
        const { total, used, remaining } = resolveAmounts(w)
        if (total !== null && used !== null && remaining !== null) {
          hasAny = true
          tTotal += total
          tUsed += used
          tRem += remaining
        }
      }
      if (hasAny) tokens = makeUnitTotals(tTotal, tUsed, tRem)
    }

    const displayLabel = q.alias || q.user || matched?.label || q.name || `账号 ${i + 1}`
    ch.accounts.push({
      key: `${q.provider}:${matched?.id ?? q.alias ?? q.user ?? i}`,
      provider: q.provider,
      accountId: matched?.id ?? `${q.provider}-${i}`,
      label: displayLabel,
      ...(q.alias ? { alias: q.alias } : {}),
      ...(q.user ? { user: q.user } : {}),
      ...(q.plan ? { plan: q.plan } : {}),
      kind: matched?.kind ?? q.kind,
      enabled: matched?.enabled ?? true,
      ...(q.error ? { error: q.error } : {}),
      ...(q.balance ? { balance: q.balance } : {}),
      readAt: q.readAt ?? null,
      lastServedAt: q.lastServedAt ?? null,
      credits,
      tokens,
      packages,
    })
  }

  // 2. Include remaining accounts that do not have quota readings (API keys, etc.)
  for (const acc of options.accounts ?? []) {
    if (matchedAccountIds.has(`${acc.provider}:${acc.id}`)) continue
    const ch = ensureChannel(acc.provider, acc.provider)
    ch.accounts.push({
      key: `${acc.provider}:${acc.id}`,
      provider: acc.provider,
      accountId: acc.id,
      label: acc.label,
      ...(acc.user ? { user: acc.user } : {}),
      ...(acc.plan ? { plan: acc.plan } : {}),
      kind: acc.kind,
      enabled: acc.enabled,
      readAt: null,
      lastServedAt: null,
      credits: null,
      tokens: null,
      packages: [],
    })
  }

  // 3. Roll up channel summaries using summed totals (never average percentages)
  const channels: ChannelQuotaSummary[] = []
  for (const ch of channelMap.values()) {
    let cTotal = 0
    let cUsed = 0
    let cRem = 0
    let cExp = 0
    let cPerm = 0
    let cUnk = 0
    let hasCredits = false

    let tTotal = 0
    let tUsed = 0
    let tRem = 0
    let hasTokens = false

    let latestReadMs = -1
    let latestReadAt: string | null = null
    let latestServedMs = -1
    let latestServedAt: string | null = null

    for (const acc of ch.accounts) {
      if (acc.credits !== null) {
        hasCredits = true
        cTotal += acc.credits.total
        cUsed += acc.credits.used
        cRem += acc.credits.remaining
        cExp += acc.credits.expiringSoon
        cPerm += acc.credits.permanent
        cUnk += acc.credits.unknownExpiry
      }
      if (acc.tokens !== null) {
        hasTokens = true
        tTotal += acc.tokens.total
        tUsed += acc.tokens.used
        tRem += acc.tokens.remaining
      }
      const rm = parseTimestamp(acc.readAt)
      if (rm !== null && rm > latestReadMs) {
        latestReadMs = rm
        latestReadAt = acc.readAt
      }
      const sm = parseTimestamp(acc.lastServedAt)
      if (sm !== null && sm > latestServedMs) {
        latestServedMs = sm
        latestServedAt = acc.lastServedAt
      }
    }

    channels.push({
      provider: ch.provider,
      name: ch.name,
      accountCount: ch.accounts.length,
      enabledAccountCount: ch.accounts.filter((a) => a.enabled).length,
      credits: hasCredits
        ? {
            ...makeUnitTotals(cTotal, cUsed, cRem),
            expiringSoon: cExp,
            permanent: cPerm,
            unknownExpiry: cUnk,
            expiringWindowDays: expiringDays,
          }
        : null,
      tokens: hasTokens ? makeUnitTotals(tTotal, tUsed, tRem) : null,
      latestReadAt,
      latestServedAt,
      accounts: ch.accounts,
    })
  }

  // Sort channels: channels with credits first (by remaining desc), then tokens, then alphabetical
  channels.sort((a, b) => {
    if (a.credits !== null && b.credits === null) return -1
    if (a.credits === null && b.credits !== null) return 1
    if (a.credits !== null && b.credits !== null && b.credits.remaining !== a.credits.remaining) {
      return b.credits.remaining - a.credits.remaining
    }
    return a.name.localeCompare(b.name)
  })

  return channels
}

export function pickDockChannel(channels: readonly ChannelQuotaSummary[]): {
  channel: ChannelQuotaSummary | undefined
  basis: 'recent' | 'waiting'
} {
  let best: ChannelQuotaSummary | undefined
  let bestMs = -1
  for (const ch of channels) {
    if (!ch.latestServedAt) continue
    const ms = Date.parse(ch.latestServedAt)
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms
      best = ch
    }
  }
  if (best !== undefined) return { channel: best, basis: 'recent' }
  return { channel: undefined, basis: 'waiting' }
}

export type ExpiryUrgency = 'today' | 'soon' | 'later' | 'permanent' | 'unknown'

export interface ExpiryBadgeInfo {
  label: string
  urgency: ExpiryUrgency
  sortKey: number
  expiresAt: string | null
}

const HOUR_MS = 60 * 60 * 1000
const PERMANENT_SORT_KEY = Number.MAX_SAFE_INTEGER - 2
const UNKNOWN_SORT_KEY = Number.MAX_SAFE_INTEGER - 1

/**
 * Classify a package's expiry/reset timestamp into a human-readable Chinese
 * time tag and a deterministic sort key (earliest expiring first -> permanent -> unknown).
 */
export function classifyExpiry(
  expiresAt: string | null,
  permanentAmount: number,
  unknownExpiryAmount: number,
  nowMs = Date.now(),
): ExpiryBadgeInfo {
  const ms = parseTimestamp(expiresAt)
  if (ms !== null) {
    const diff = ms - nowMs
    const nowDate = new Date(nowMs)
    const expDate = new Date(ms)
    const sameCalendarDay = nowDate.getFullYear() === expDate.getFullYear()
      && nowDate.getMonth() === expDate.getMonth()
      && nowDate.getDate() === expDate.getDate()
    const tomorrow = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + 1)
    const isTomorrow = tomorrow.getFullYear() === expDate.getFullYear()
      && tomorrow.getMonth() === expDate.getMonth()
      && tomorrow.getDate() === expDate.getDate()

    if (diff <= 0) {
      return { label: '已到期/待重置', urgency: 'today', sortKey: ms, expiresAt }
    }
    if (sameCalendarDay || diff <= 12 * HOUR_MS) {
      const hours = Math.max(1, Math.ceil(diff / HOUR_MS))
      return {
        label: sameCalendarDay ? `今日到期 (${hours}h)` : `${hours} 小时后到期`,
        urgency: 'today',
        sortKey: ms,
        expiresAt,
      }
    }
    if (isTomorrow || diff <= 2 * DAY_MS) {
      return { label: '明日到期', urgency: 'soon', sortKey: ms, expiresAt }
    }
    const days = Math.ceil(diff / DAY_MS)
    if (days <= DEFAULT_EXPIRING_DAYS) {
      return { label: `${days} 天后到期`, urgency: 'soon', sortKey: ms, expiresAt }
    }
    return { label: `${days} 天后到期`, urgency: 'later', sortKey: ms, expiresAt }
  }
  if (permanentAmount > 0) {
    return { label: '永久有效', urgency: 'permanent', sortKey: PERMANENT_SORT_KEY, expiresAt: null }
  }
  if (unknownExpiryAmount > 0) {
    return { label: '到期未知', urgency: 'unknown', sortKey: UNKNOWN_SORT_KEY, expiresAt: null }
  }
  return { label: '到期未知', urgency: 'unknown', sortKey: UNKNOWN_SORT_KEY, expiresAt: null }
}

/** Sort packages of an account earliest-expiring-first without merging distinct items. */
export function sortPackagesByExpiry(packages: readonly PackageNode[], nowMs = Date.now()): PackageNode[] {
  return [...packages].sort((a, b) => {
    // Keep non-summary packages before redundant summary mirrors when sortKey ties
    const ea = classifyExpiry(a.expiresAt, a.permanentAmount, a.unknownExpiryAmount, nowMs)
    const eb = classifyExpiry(b.expiresAt, b.permanentAmount, b.unknownExpiryAmount, nowMs)
    if (ea.sortKey !== eb.sortKey) return ea.sortKey - eb.sortKey
    if (a.role !== b.role) return a.role === 'package' ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}

/** Compute the earliest expiry badge across an account's packages. */
export function earliestAccountExpiry(acc: AccountQuotaNode, nowMs = Date.now()): ExpiryBadgeInfo {
  let best: ExpiryBadgeInfo = { label: '到期未知', urgency: 'unknown', sortKey: UNKNOWN_SORT_KEY, expiresAt: null }
  for (const pkg of acc.packages) {
    const info = classifyExpiry(pkg.expiresAt, pkg.permanentAmount, pkg.unknownExpiryAmount, nowMs)
    if (info.sortKey < best.sortKey) best = info
  }
  return best
}

/** Compute the earliest expiry badge across all accounts in a channel. */
export function earliestChannelExpiry(ch: ChannelQuotaSummary, nowMs = Date.now()): ExpiryBadgeInfo {
  let best: ExpiryBadgeInfo = { label: '到期未知', urgency: 'unknown', sortKey: UNKNOWN_SORT_KEY, expiresAt: null }
  for (const acc of ch.accounts) {
    const info = earliestAccountExpiry(acc, nowMs)
    if (info.sortKey < best.sortKey) best = info
  }
  return best
}

export interface ExpiringQuotaItem {
  id: string
  provider: string
  channelName: string
  accountKey: string
  accountLabel: string
  packageName: string
  unitKind: ResourceUnitKind
  usedAmount: number | null
  remainingAmount: number | null
  totalAmount: number | null
  remainingPercent: number | null
  accountTotalCredits: number | null
  accountTotalTokens: number | null
  display: string
  expiry: ExpiryBadgeInfo
}

/**
 * Build an expiry-priority list of quota items across channels (today -> soonest -> permanent -> unknown).
 * Never mixes units, never merges distinct packages of the same account, and skips redundant
 * summary windows when sub-packages exist on the same account.
 */
export function buildExpiringQueue(channels: readonly ChannelQuotaSummary[], nowMs = Date.now()): ExpiringQuotaItem[] {
  const items: ExpiringQuotaItem[] = []
  for (const ch of channels) {
    for (const acc of ch.accounts) {
      const hasSubPackages = acc.packages.some((p) => p.role === 'package')
      const sourcePkgs = hasSubPackages
        ? acc.packages.filter((p) => p.role === 'package')
        : acc.packages
      for (let i = 0; i < sourcePkgs.length; i += 1) {
        const pkg = sourcePkgs[i]!
        const expiry = classifyExpiry(pkg.expiresAt, pkg.permanentAmount, pkg.unknownExpiryAmount, nowMs)
        items.push({
          id: `${acc.key}::${pkg.name}::${i}`,
          provider: ch.provider,
          channelName: ch.name,
          accountKey: acc.key,
          accountLabel: acc.label,
          packageName: pkg.name,
          unitKind: pkg.unitKind,
          usedAmount: pkg.usedAmount,
          remainingAmount: pkg.remainingAmount,
          totalAmount: pkg.totalAmount,
          remainingPercent: pkg.remainingPercent,
          accountTotalCredits: acc.credits?.total ?? null,
          accountTotalTokens: acc.tokens?.total ?? null,
          display: pkg.display,
          expiry,
        })
      }
    }
  }
  items.sort((a, b) => {
    if (a.expiry.sortKey !== b.expiry.sortKey) return a.expiry.sortKey - b.expiry.sortKey
    if (a.channelName !== b.channelName) return a.channelName.localeCompare(b.channelName)
    return a.accountLabel.localeCompare(b.accountLabel)
  })
  return items
}

/** Providers that have an official Magpie check-in capability. */
export function supportsMagpieCheckin(provider: string): boolean {
  return provider.trim().toLowerCase() === 'workbuddy'
}

export interface UsageMetricsSummary {
  totalTokens: number
  cacheHitRate: number | null
  avgDecodeTokPerSec: number | null
  avgTtftMs: number | null
  errorRate: number | null
}

/**
 * Derive honest usage metrics strictly from Magpie's real usage payload.
 * Returns `null` (displayed as 不可用) whenever the underlying denominator is 0 or absent.
 */
export function computeUsageMetrics(usage: {
  calls: number
  errors: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  timed?: number
  ttftMs?: number
  decodeMs?: number
  decodeOut?: number
} | undefined): UsageMetricsSummary | null {
  if (usage === undefined) return null
  const totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite
  const cacheDenom = usage.input + usage.cacheRead
  const cacheHitRate = cacheDenom > 0 ? (usage.cacheRead / cacheDenom) * 100 : null
  const decodeMs = usage.decodeMs ?? 0
  const decodeOut = usage.decodeOut ?? 0
  const avgDecodeTokPerSec = decodeMs > 0 && decodeOut > 0 ? decodeOut / (decodeMs / 1000) : null
  const timed = usage.timed ?? 0
  const ttftMs = usage.ttftMs ?? 0
  const avgTtftMs = timed > 0 && ttftMs > 0 ? ttftMs / timed : null
  const errorRate = usage.calls > 0 ? (usage.errors / usage.calls) * 100 : 0
  return {
    totalTokens,
    cacheHitRate,
    avgDecodeTokPerSec,
    avgTtftMs,
    errorRate,
  }
}

/** Clean recognizable monogram & restrained accent color for known channels. */
export function channelGlyph(provider: string, name: string): { glyph: string; tone: string } {
  const key = provider.trim().toLowerCase()
  if (key.includes('workbuddy')) return { glyph: 'W', tone: '#34d399' }
  if (key.includes('marvis')) return { glyph: 'M', tone: '#38bdf8' }
  if (key.includes('kiro')) return { glyph: 'K', tone: '#a78bfa' }
  if (key.includes('codearts')) return { glyph: 'C', tone: '#60a5fa' }
  if (key.includes('trae')) return { glyph: 'T', tone: '#fb7185' }
  if (key.includes('raccoon') || key.includes('sensetime')) return { glyph: 'R', tone: '#f59e0b' }
  if (key.includes('doubao')) return { glyph: 'D', tone: '#38bdf8' }
  if (key.includes('deepseek')) return { glyph: 'D', tone: '#818cf8' }
  if (key.includes('today')) return { glyph: 'T', tone: '#34d399' }
  const first = (name.trim()[0] ?? provider.trim()[0] ?? 'X').toUpperCase()
  return { glyph: first, tone: '#818cf8' }
}
