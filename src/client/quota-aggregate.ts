/**
 * Pure 3-level quota aggregation (Channel -> Account -> Resource Package).
 *
 * Strict correctness invariants:
 * 0. Every window resolves to exactly ONE `ResourceUnitInfo` first. Structured
 *    metadata (`unit`, `kind`/`resourceType`, `estimated`) wins; the display name
 *    is only the documented legacy fallback for payloads that omit it (Magpie's
 *    WorkBuddy pack is `deepseek-v4.1-flash tokens (est.)` with no `unit` at all).
 *    An explicitly estimated token resource is never allowed into the credit
 *    ledger, even when a vendor mirrors it under a generic `unit: credits` —
 *    letting it through would inflate the credit total by hundreds of millions.
 * 1. Never double-count summary windows (`Total credits` / `总积分`) together
 *    with their `aside: true` sub-packages.
 * 2. Never mix different units: credits / tokens / requests / each vendor custom
 *    unit are summed, displayed and ordered separately. No cross-unit "account
 *    total" is ever produced.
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

export type ResourceUnitKind = 'credits' | 'tokens' | 'requests' | 'other'
export type PackageRole = 'summary' | 'package'
export type UnitEvidence = 'unit' | 'metadata' | 'name' | 'display' | 'unknown'

/**
 * One resolved unit of measure. Figures of different units never meet: no sum,
 * no percentage and no "account total" is computed across two `ResourceUnitInfo`s.
 */
export interface ResourceUnitInfo {
  kind: ResourceUnitKind
  /** Stable grouping id inside `kind`; each custom unit keeps its own id. */
  id: string
  /** Label printed next to a figure. */
  label: string
  /** `tokens (est.)`-style estimate: kept visible, never counted as credits. */
  estimated: boolean
  evidence: UnitEvidence
}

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
  /** Optional structured unit metadata that Magpie / vendors may attach. */
  kind?: string | null
  resourceType?: string | null
  estimated?: boolean
  estimate?: boolean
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

export interface TokenTotals extends UnitTotals {
  /** True when at least one token bucket is an estimate rather than a billed balance. */
  includesEstimate: boolean
}

export interface CustomUnitTotals extends UnitTotals {
  unit: ResourceUnitInfo
}

export interface CreditBreakdown extends UnitTotals {
  expiringSoon: number
  permanent: number
  unknownExpiry: number
  expiringWindowDays: number
}

export interface PackageNode {
  name: string
  unit: ResourceUnitInfo
  unitKind: ResourceUnitKind
  unitLabel: string
  estimated: boolean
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
  tokens: TokenTotals | null
  requests: UnitTotals | null
  others: CustomUnitTotals[]
  packages: PackageNode[]
}

export interface ChannelQuotaSummary {
  provider: string
  name: string
  accountCount: number
  enabledAccountCount: number
  credits: CreditBreakdown | null
  tokens: TokenTotals | null
  requests: UnitTotals | null
  others: CustomUnitTotals[]
  latestReadAt: string | null
  latestServedAt: string | null
  accounts: AccountQuotaNode[]
}

const SUMMARY_NAME_RE = /^(total\s*credits|总积分)$/iu
const TOKEN_NAME_RE = /\btokens?\b|令牌|词元/iu
const CREDIT_NAME_RE = /\bcredits?\b|积分/iu
const REQUEST_NAME_RE = /\brequests?\b|\bcalls?\b|请求次数|调用次数/iu
const ESTIMATE_RE = /估算|预估|估计|\best\b|≈|~/iu

const CREDIT_UNIT_KEYS = new Set(['credit', 'credits', '积分'])
const TOKEN_UNIT_KEYS = new Set(['token', 'tokens', 'tok', '令牌', '词元'])
const REQUEST_UNIT_KEYS = new Set([
  'request', 'requests', 'call', 'calls', '次', '次数', '请求', '请求次数', '调用', '调用次数',
])

function normalizeUnitKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s_\-–—:：/\\()（）[\]【】]+/gu, '')
}

function unitKindFromKey(key: string): ResourceUnitKind | null {
  if (key === '') return null
  if (CREDIT_UNIT_KEYS.has(key)) return 'credits'
  if (TOKEN_UNIT_KEYS.has(key)) return 'tokens'
  if (REQUEST_UNIT_KEYS.has(key)) return 'requests'
  return null
}

function unitKindFromMetadata(w: Pick<RawQuotaWindow, 'kind' | 'resourceType'>): ResourceUnitKind | null {
  for (const raw of [w.resourceType, w.kind]) {
    if (typeof raw !== 'string' || raw.trim() === '') continue
    if (TOKEN_NAME_RE.test(raw)) return 'tokens'
    if (CREDIT_NAME_RE.test(raw)) return 'credits'
    if (REQUEST_NAME_RE.test(raw)) return 'requests'
  }
  return null
}

function unitLabelFor(kind: ResourceUnitKind, rawUnit: string): string {
  switch (kind) {
    case 'credits': return '积分'
    case 'tokens': return 'Token'
    case 'requests': return '次'
    case 'other': return rawUnit.trim() || '自定义额度'
  }
}

function makeUnit(
  kind: ResourceUnitKind,
  rawUnit: string,
  estimated: boolean,
  evidence: UnitEvidence,
): ResourceUnitInfo {
  return {
    kind,
    id: kind === 'other' ? normalizeUnitKey(rawUnit) || 'other' : kind,
    label: unitLabelFor(kind, rawUnit),
    estimated,
    evidence,
  }
}

/**
 * Resolve one window to exactly one unit.
 *
 * Evidence order:
 * 1. an explicit estimated-token resource (safety rule, see invariant 0);
 * 2. the structured `unit` field Magpie forwards;
 * 3. `kind` / `resourceType` metadata;
 * 4. the display name (legacy fallback; the WorkBuddy token pack has no `unit`);
 * 5. an unrecognised `unit` string stays a vendor custom unit, never credits.
 */
export function classifyResourceUnit(
  w: Pick<RawQuotaWindow, 'unit' | 'name' | 'display' | 'kind' | 'resourceType' | 'estimated' | 'estimate'>,
): ResourceUnitInfo {
  const rawUnit = typeof w.unit === 'string' ? w.unit.trim() : ''
  const name = typeof w.name === 'string' ? w.name : ''
  const display = typeof w.display === 'string' ? w.display : ''
  const estimated = w.estimated === true || w.estimate === true
    || ESTIMATE_RE.test(name) || ESTIMATE_RE.test(display)
  const nameLooksToken = TOKEN_NAME_RE.test(name)
  const displayLooksToken = TOKEN_NAME_RE.test(display)

  // Safety rule 0: an explicitly estimated token resource is never credits.
  if (estimated && (nameLooksToken || displayLooksToken)) {
    return makeUnit('tokens', rawUnit, true, nameLooksToken ? 'name' : 'display')
  }

  const fromUnit = unitKindFromKey(normalizeUnitKey(rawUnit))
  if (fromUnit !== null) return makeUnit(fromUnit, rawUnit, estimated, 'unit')

  const fromMetadata = unitKindFromMetadata(w)
  if (fromMetadata !== null) return makeUnit(fromMetadata, rawUnit, estimated, 'metadata')

  if (nameLooksToken) return makeUnit('tokens', rawUnit, estimated, 'name')
  if (CREDIT_NAME_RE.test(name)) return makeUnit('credits', rawUnit, estimated, 'name')
  if (REQUEST_NAME_RE.test(name)) return makeUnit('requests', rawUnit, estimated, 'name')

  return makeUnit('other', rawUnit || name, estimated, rawUnit === '' ? 'unknown' : 'unit')
}

/** Back-compat shorthand: the unit kind only. */
export function classifyUnit(
  w: Pick<RawQuotaWindow, 'unit' | 'name' | 'display' | 'kind' | 'resourceType' | 'estimated' | 'estimate'>,
): ResourceUnitKind {
  return classifyResourceUnit(w).kind
}

function parseTimestamp(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string' || iso.trim() === '') return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

function resolveAmounts(w: RawQuotaWindow): { total: number | null; used: number | null; remaining: number | null } {
  const total = typeof w.limit === 'number' && Number.isFinite(w.limit) && w.limit > 0 ? w.limit : null
  if (total === null) {
    // Without a positive limit, `remaining` is an absolute remaining amount (not a percentage).
    const absoluteRemaining = typeof w.remaining === 'number' && Number.isFinite(w.remaining) && w.remaining >= 0
      ? w.remaining
      : null
    return { total: null, used: null, remaining: absoluteRemaining }
  }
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
  unit: ResourceUnitInfo,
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

  if (unit.kind === 'credits' && remaining !== null) {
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
    unit,
    unitKind: unit.kind,
    unitLabel: unit.label,
    estimated: unit.estimated,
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

    const classified = q.windows.map((w) => ({ w, unit: classifyResourceUnit(w) }))
    const creditEntries = classified.filter((entry) => entry.unit.kind === 'credits')
    const tokenEntries = classified.filter((entry) => entry.unit.kind === 'tokens')
    const requestEntries = classified.filter((entry) => entry.unit.kind === 'requests')
    const otherEntries = classified.filter((entry) => entry.unit.kind === 'other')

    const creditWindows = creditEntries.map((entry) => entry.w)
    const summaryCreditWindows = creditWindows.filter((w) => isSummaryWindow(w, creditWindows))
    const summaryCreditSet = new Set(summaryCreditWindows)
    const authoritativeCreditWindows = summaryCreditWindows.length > 0
      ? summaryCreditWindows
      : creditWindows.filter((w) => w.aside !== true).length > 0
        ? creditWindows.filter((w) => w.aside !== true)
        : creditWindows

    const packages: PackageNode[] = classified.map(({ w, unit }) => buildPackageNode(
      w,
      unit,
      unit.kind === 'credits' && summaryCreditSet.has(w) ? 'summary' : 'package',
      q.readAt ?? null,
      nowMs,
      horizonMs,
    ))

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
        const node = buildPackageNode(w, classifyResourceUnit(w), 'summary', q.readAt ?? null, nowMs, horizonMs)
        if (node.remainingAmount !== null) {
          hasAny = true
          cRem += node.remainingAmount
          cExp += node.expiringSoonAmount
          cPerm += node.permanentAmount
          cUnk += node.unknownExpiryAmount
        }
        if (node.totalAmount !== null && node.usedAmount !== null) {
          hasAny = true
          cTotal += node.totalAmount
          cUsed += node.usedAmount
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
    let tokens: TokenTotals | null = null
    if (tokenEntries.length > 0) {
      let tTotal = 0
      let tUsed = 0
      let tRem = 0
      let hasAny = false
      let includesEstimate = false
      for (const { w, unit } of tokenEntries) {
        const { total, used, remaining } = resolveAmounts(w)
        if (remaining !== null) {
          hasAny = true
          tRem += remaining
        }
        if (total !== null && used !== null) {
          hasAny = true
          tTotal += total
          tUsed += used
        }
        if (unit.estimated) includesEstimate = true
      }
      if (hasAny) tokens = { ...makeUnitTotals(tTotal, tUsed, tRem), includesEstimate }
    }

    // Requests / calls are a third, independent dimension.
    let requests: UnitTotals | null = null
    if (requestEntries.length > 0) {
      let qTotal = 0
      let qUsed = 0
      let qRem = 0
      let hasAny = false
      for (const { w } of requestEntries) {
        const { total, used, remaining } = resolveAmounts(w)
        if (remaining !== null) {
          hasAny = true
          qRem += remaining
        }
        if (total !== null && used !== null) {
          hasAny = true
          qTotal += total
          qUsed += used
        }
      }
      if (hasAny) requests = makeUnitTotals(qTotal, qUsed, qRem)
    }

    // Vendor custom units stay split per unit: `images` + `requests` is meaningless.
    const otherGroups = new Map<string, { unit: ResourceUnitInfo; total: number; used: number; remaining: number; hasAny: boolean }>()
    for (const { w, unit } of otherEntries) {
      const group = otherGroups.get(unit.id)
        ?? { unit, total: 0, used: 0, remaining: 0, hasAny: false }
      const { total, used, remaining } = resolveAmounts(w)
      if (remaining !== null) {
        group.hasAny = true
        group.remaining += remaining
      }
      if (total !== null && used !== null) {
        group.hasAny = true
        group.total += total
        group.used += used
      }
      otherGroups.set(unit.id, group)
    }
    const others: CustomUnitTotals[] = [...otherGroups.values()]
      .filter((group) => group.hasAny)
      .map((group) => ({ ...makeUnitTotals(group.total, group.used, group.remaining), unit: group.unit }))
      .sort((a, b) => a.unit.label.localeCompare(b.unit.label) || a.unit.id.localeCompare(b.unit.id))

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
      requests,
      others,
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
      requests: null,
      others: [],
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
    let tokensIncludeEstimate = false

    let rTotal = 0
    let rUsed = 0
    let rRem = 0
    let hasRequests = false

    const otherAgg = new Map<string, { unit: ResourceUnitInfo; total: number; used: number; remaining: number; hasAny: boolean }>()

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
        if (acc.tokens.includesEstimate) tokensIncludeEstimate = true
      }
      if (acc.requests !== null) {
        hasRequests = true
        rTotal += acc.requests.total
        rUsed += acc.requests.used
        rRem += acc.requests.remaining
      }
      for (const entry of acc.others) {
        const group = otherAgg.get(entry.unit.id)
          ?? { unit: entry.unit, total: 0, used: 0, remaining: 0, hasAny: false }
        group.hasAny = true
        group.total += entry.total
        group.used += entry.used
        group.remaining += entry.remaining
        otherAgg.set(entry.unit.id, group)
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
      tokens: hasTokens
        ? { ...makeUnitTotals(tTotal, tUsed, tRem), includesEstimate: tokensIncludeEstimate }
        : null,
      requests: hasRequests ? makeUnitTotals(rTotal, rUsed, rRem) : null,
      others: [...otherAgg.values()]
        .filter((group) => group.hasAny)
        .map((group) => ({ ...makeUnitTotals(group.total, group.used, group.remaining), unit: group.unit }))
        .sort((a, b) => a.unit.label.localeCompare(b.unit.label) || a.unit.id.localeCompare(b.unit.id)),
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

export interface ChannelUnitSummary {
  credits: CreditBreakdown | null
  tokens: TokenTotals | null
  requests: UnitTotals | null
  others: CustomUnitTotals[]
}

/**
 * Sum one unit across channels. Same-unit sums are legitimate (17,602 credits is
 * 17,602 credits), but this function never adds a token, a call or a custom unit
 * to the credit bucket — each dimension is returned separately.
 */
export function summarizeChannels(channels: readonly ChannelQuotaSummary[]): ChannelUnitSummary {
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
  let tokensIncludeEstimate = false

  let rTotal = 0
  let rUsed = 0
  let rRem = 0
  let hasRequests = false

  const otherAgg = new Map<string, { unit: ResourceUnitInfo; total: number; used: number; remaining: number; hasAny: boolean }>()

  for (const ch of channels) {
    if (ch.credits !== null) {
      hasCredits = true
      cTotal += ch.credits.total
      cUsed += ch.credits.used
      cRem += ch.credits.remaining
      cExp += ch.credits.expiringSoon
      cPerm += ch.credits.permanent
      cUnk += ch.credits.unknownExpiry
    }
    if (ch.tokens !== null) {
      hasTokens = true
      tTotal += ch.tokens.total
      tUsed += ch.tokens.used
      tRem += ch.tokens.remaining
      if (ch.tokens.includesEstimate) tokensIncludeEstimate = true
    }
    if (ch.requests !== null) {
      hasRequests = true
      rTotal += ch.requests.total
      rUsed += ch.requests.used
      rRem += ch.requests.remaining
    }
    for (const entry of ch.others) {
      const group = otherAgg.get(entry.unit.id)
        ?? { unit: entry.unit, total: 0, used: 0, remaining: 0, hasAny: false }
      group.hasAny = true
      group.total += entry.total
      group.used += entry.used
      group.remaining += entry.remaining
      otherAgg.set(entry.unit.id, group)
    }
  }

  return {
    credits: hasCredits
      ? {
          ...makeUnitTotals(cTotal, cUsed, cRem),
          expiringSoon: cExp,
          permanent: cPerm,
          unknownExpiry: cUnk,
          expiringWindowDays: DEFAULT_EXPIRING_DAYS,
        }
      : null,
    tokens: hasTokens
      ? { ...makeUnitTotals(tTotal, tUsed, tRem), includesEstimate: tokensIncludeEstimate }
      : null,
    requests: hasRequests ? makeUnitTotals(rTotal, rUsed, rRem) : null,
    others: [...otherAgg.values()]
      .filter((group) => group.hasAny)
      .map((group) => ({ ...makeUnitTotals(group.total, group.used, group.remaining), unit: group.unit }))
      .sort((a, b) => a.unit.label.localeCompare(b.unit.label) || a.unit.id.localeCompare(b.unit.id)),
  }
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

/**
 * Compute the earliest expiry badge for ONE unit across an account's packages.
 * A token reset must never answer a credits question (and vice versa), so the
 * dimension is explicit instead of "whatever package expires first".
 */
export function earliestAccountExpiry(
  acc: AccountQuotaNode,
  nowMs = Date.now(),
  unitKind: ResourceUnitKind = 'credits',
): ExpiryBadgeInfo {
  let best: ExpiryBadgeInfo = { label: '到期未知', urgency: 'unknown', sortKey: UNKNOWN_SORT_KEY, expiresAt: null }
  for (const pkg of acc.packages) {
    if (pkg.unitKind !== unitKind) continue
    const info = classifyExpiry(pkg.expiresAt, pkg.permanentAmount, pkg.unknownExpiryAmount, nowMs)
    if (info.sortKey < best.sortKey) best = info
  }
  return best
}

/** Compute the earliest expiry badge for ONE unit across all accounts in a channel. */
export function earliestChannelExpiry(
  ch: ChannelQuotaSummary,
  nowMs = Date.now(),
  unitKind: ResourceUnitKind = 'credits',
): ExpiryBadgeInfo {
  let best: ExpiryBadgeInfo = { label: '到期未知', urgency: 'unknown', sortKey: UNKNOWN_SORT_KEY, expiresAt: null }
  for (const acc of ch.accounts) {
    const info = earliestAccountExpiry(acc, nowMs, unitKind)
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
  unit: ResourceUnitInfo
  unitKind: ResourceUnitKind
  unitLabel: string
  estimated: boolean
  usedAmount: number | null
  remainingAmount: number | null
  totalAmount: number | null
  remainingPercent: number | null
  accountTotalCredits: number | null
  accountTotalTokens: number | null
  accountTotalRequests: number | null
  /** Total of THIS item's own unit on the account. Never a cross-unit sum. */
  accountUnitTotal: number | null
  display: string
  expiry: ExpiryBadgeInfo
}

function accountUnitTotal(acc: AccountQuotaNode, unit: ResourceUnitInfo): number | null {
  switch (unit.kind) {
    case 'credits': return acc.credits?.total ?? null
    case 'tokens': return acc.tokens?.total ?? null
    case 'requests': return acc.requests?.total ?? null
    case 'other': return acc.others.find((entry) => entry.unit.id === unit.id)?.total ?? null
  }
}

/**
 * Build an expiry-priority list for ONE unit across channels
 * (today -> soonest -> permanent -> unknown).
 *
 * Only packages of `unitKind` enter the list: credits sort among credits, tokens
 * among tokens, requests among requests, each custom unit among its own kind.
 * Distinct packages are never merged, and redundant summary windows are skipped
 * when sub-packages exist on the same account.
 */
export function buildExpiringQueue(
  channels: readonly ChannelQuotaSummary[],
  nowMs = Date.now(),
  unitKind: ResourceUnitKind = 'credits',
): ExpiringQuotaItem[] {
  const items: ExpiringQuotaItem[] = []
  for (const ch of channels) {
    for (const acc of ch.accounts) {
      const unitPackages = acc.packages.filter((pkg) => pkg.unitKind === unitKind)
      if (unitPackages.length === 0) continue
      const hasSubPackages = unitPackages.some((p) => p.role === 'package')
      const sourcePkgs = hasSubPackages
        ? unitPackages.filter((p) => p.role === 'package')
        : unitPackages
      for (let i = 0; i < sourcePkgs.length; i += 1) {
        const pkg = sourcePkgs[i]!
        const expiry = classifyExpiry(pkg.expiresAt, pkg.permanentAmount, pkg.unknownExpiryAmount, nowMs)
        items.push({
          id: `${acc.key}::${unitKind}::${pkg.unit.id}::${pkg.name}::${i}`,
          provider: ch.provider,
          channelName: ch.name,
          accountKey: acc.key,
          accountLabel: acc.label,
          packageName: pkg.name,
          unit: pkg.unit,
          unitKind,
          unitLabel: pkg.unit.label,
          estimated: pkg.estimated,
          usedAmount: pkg.usedAmount,
          remainingAmount: pkg.remainingAmount,
          totalAmount: pkg.totalAmount,
          remainingPercent: pkg.remainingPercent,
          accountTotalCredits: acc.credits?.total ?? null,
          accountTotalTokens: acc.tokens?.total ?? null,
          accountTotalRequests: acc.requests?.total ?? null,
          accountUnitTotal: accountUnitTotal(acc, pkg.unit),
          display: pkg.display,
          expiry,
        })
      }
    }
  }
  items.sort((a, b) => {
    // Custom units keep their own ordering; two different vendors' units never interleave.
    if (unitKind === 'other' && a.unit.id !== b.unit.id) return a.unit.id.localeCompare(b.unit.id)
    if (a.expiry.sortKey !== b.expiry.sortKey) return a.expiry.sortKey - b.expiry.sortKey
    if (a.channelName !== b.channelName) return a.channelName.localeCompare(b.channelName)
    if (a.accountLabel !== b.accountLabel) return a.accountLabel.localeCompare(b.accountLabel)
    return a.packageName.localeCompare(b.packageName)
  })
  return items
}

export interface ExpiringQueues {
  credits: ExpiringQuotaItem[]
  tokens: ExpiringQuotaItem[]
  requests: ExpiringQuotaItem[]
  others: ExpiringQuotaItem[]
}

/** One expiry queue per unit dimension — the UI never has to filter a mixed list. */
export function buildExpiringQueues(
  channels: readonly ChannelQuotaSummary[],
  nowMs = Date.now(),
): ExpiringQueues {
  return {
    credits: buildExpiringQueue(channels, nowMs, 'credits'),
    tokens: buildExpiringQueue(channels, nowMs, 'tokens'),
    requests: buildExpiringQueue(channels, nowMs, 'requests'),
    others: buildExpiringQueue(channels, nowMs, 'other'),
  }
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
