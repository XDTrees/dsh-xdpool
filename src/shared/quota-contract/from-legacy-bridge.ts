/**
 * Legacy Bridge payload (`quotas` + optional `accounts`/`usage`/`partialErrors`)
 * → BridgeQuotaSnapshot v1 pure adapter.
 *
 * Unit isolation, summary-mirror de-duplication, permanent markers, 30-day
 * expiring horizon and earliest-expiry ordering are ported from quota-aggregate.ts.
 * Pure browser-safe code: no I/O and no host imports.
 */

import { withSnapshotId } from './canonical-id.ts'
import type {
  BridgeErrorCode,
  BridgeQuotaSnapshot,
  CheckinState,
  ExpiryKind,
  QuotaAction,
  QuotaGroup,
  QuotaMetric,
  QuotaUnit,
} from './schema.ts'

export const DEFAULT_EXPIRING_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

export interface LegacyQuotaWindow {
  name: string
  used?: number | null
  remaining?: number | null
  amount?: number | null
  limit?: number | null
  unit?: string
  resetsAt?: string | null
  runsOutAt?: string | null
  runsOut?: number | null
  outlasts?: number | null
  aside?: boolean
  unlimited?: boolean
  display?: string
  kind?: string | null
  resourceType?: string | null
  estimated?: boolean
  estimate?: boolean
}

export interface LegacyQuotaEntry {
  provider: string
  name: string
  kind?: string
  plan?: string
  user?: string
  alias?: string
  balance?: string
  error?: string
  readAt?: string | null
  lastServedAt?: string | null
  windows?: LegacyQuotaWindow[]
  checkinState?: CheckinState
}

export interface LegacyAccountEntry {
  provider: string
  id: string
  label: string
  kind?: string
  enabled?: boolean
  user?: string
  plan?: string
  checkinState?: CheckinState
}

export type LegacyPartialError =
  | string
  | { provider?: string; message?: string; error?: string; code?: string }

export interface LegacyBridgePayload {
  quotas: readonly LegacyQuotaEntry[]
  accounts?: readonly LegacyAccountEntry[]
  /** Accepted for source compatibility; never mixed into credit/token/request balances. */
  usage?: unknown
  partialErrors?: readonly LegacyPartialError[] | Record<string, string>
  previousGoodSnapshot?: BridgeQuotaSnapshot
}

export interface LegacyAdapterOptions {
  now?: string | number | Date
  nowMs?: number
  expiringDays?: number
  bridgeVersion?: string
  sourceMode?: 'live' | 'cache' | 'fixture'
  fetchedAt?: string | null
  previousGoodSnapshot?: BridgeQuotaSnapshot
  staleReason?: BridgeErrorCode
  checkinByProvider?: Record<string, CheckinState>
  capabilities?: Partial<BridgeQuotaSnapshot['capabilities']>
}

type LegacyUnitKind = 'credits' | 'tokens' | 'requests' | 'other'
interface ResolvedUnit {
  kind: LegacyUnitKind
  id: string
  label: string
  estimated: boolean
}

const SUMMARY_NAME_RE = /^(total\s*credits|总积分)$/iu
const TOKEN_NAME_RE = /\btokens?\b|令牌|词元/iu
const CREDIT_NAME_RE = /\bcredits?\b|积分/iu
const REQUEST_NAME_RE = /\brequests?\b|\bcalls?\b|请求次数|调用次数/iu
const ESTIMATE_RE = /估算|预估|估计|\best\b|≈|~/iu
const CREDIT_UNIT_KEYS = new Set(['credit', 'credits', '积分'])
const TOKEN_UNIT_KEYS = new Set(['token', 'tokens', 'tok', '令牌', '词元'])
const REQUEST_UNIT_KEYS = new Set(['request', 'requests', 'call', 'calls', '次', '次数', '请求', '请求次数', '调用', '调用次数'])

function finiteOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function normalizeUnitKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s_\-–—:：/\\()（）[\]【】]+/gu, '')
}

function unitKindFromKey(key: string): LegacyUnitKind | null {
  if (CREDIT_UNIT_KEYS.has(key)) return 'credits'
  if (TOKEN_UNIT_KEYS.has(key)) return 'tokens'
  if (REQUEST_UNIT_KEYS.has(key)) return 'requests'
  return null
}

/** Ported evidence order: estimated-token safety rule -> unit -> kind/resourceType -> name -> custom unit. */
export function classifyLegacyUnit(w: LegacyQuotaWindow): ResolvedUnit {
  const rawUnit = typeof w.unit === 'string' ? w.unit.trim() : ''
  const name = typeof w.name === 'string' ? w.name : ''
  const display = typeof w.display === 'string' ? w.display : ''
  const estimated = w.estimated === true || w.estimate === true || ESTIMATE_RE.test(name) || ESTIMATE_RE.test(display)
  const estimatedToken = estimated && (TOKEN_NAME_RE.test(name) || TOKEN_NAME_RE.test(display))

  let kind: LegacyUnitKind | null = estimatedToken ? 'tokens' : unitKindFromKey(normalizeUnitKey(rawUnit))
  if (kind === null) {
    for (const meta of [w.resourceType, w.kind]) {
      if (typeof meta !== 'string' || meta.trim() === '') continue
      if (TOKEN_NAME_RE.test(meta)) { kind = 'tokens'; break }
      if (CREDIT_NAME_RE.test(meta)) { kind = 'credits'; break }
      if (REQUEST_NAME_RE.test(meta)) { kind = 'requests'; break }
    }
  }
  if (kind === null) {
    if (TOKEN_NAME_RE.test(name)) kind = 'tokens'
    else if (CREDIT_NAME_RE.test(name)) kind = 'credits'
    else if (REQUEST_NAME_RE.test(name)) kind = 'requests'
  }
  const resolved = kind ?? 'other'
  const label = resolved === 'credits' ? '积分'
    : resolved === 'tokens' ? 'Token'
      : resolved === 'requests' ? '次'
        : rawUnit || '自定义额度'
  return { kind: resolved, id: resolved === 'other' ? normalizeUnitKey(rawUnit) || 'other' : resolved, label, estimated }
}

function validIsoOrNull(v: unknown): string | null {
  return typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null
}

function parseMs(iso: string | null): number | null {
  if (iso === null) return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

interface Amounts { limit: number | null; used: number | null; remaining: number | null; percent: number | null }

/** Never fabricate 0: missing limit/used/remaining stays null; valid standalone remaining is preserved. */
function resolveWindowAmounts(w: LegacyQuotaWindow): Amounts {
  const limit = finiteOrNull(w.limit)
  const positiveLimit = limit !== null && limit > 0 ? limit : null
  const amount = finiteOrNull(w.amount)
  const rawUsed = finiteOrNull(w.used)
  const rawRemaining = finiteOrNull(w.remaining)
  let used: number | null = null
  if (positiveLimit !== null && amount !== null && amount >= 0) used = Math.min(positiveLimit, amount)
  else if (positiveLimit !== null && rawUsed !== null && rawUsed >= 0 && rawUsed <= 100) used = (positiveLimit * rawUsed) / 100
  else if (positiveLimit !== null && rawRemaining !== null && rawRemaining >= 0 && rawRemaining <= 100) used = positiveLimit - (positiveLimit * rawRemaining) / 100
  const remaining = rawRemaining ?? (used !== null && positiveLimit !== null ? Math.max(0, positiveLimit - used) : null)
  const barUsed = amount !== null && positiveLimit !== null ? Math.min(positiveLimit, Math.max(0, amount)) : (used !== null ? Math.max(0, positiveLimit !== null ? Math.min(positiveLimit, used) : used) : null)
  const percent = positiveLimit !== null && remaining !== null
    ? Math.max(0, Math.min(100, (remaining / positiveLimit) * 100))
    : null
  return { limit: positiveLimit, used: barUsed, remaining, percent }
}

function isSummaryWindow(w: LegacyQuotaWindow, sameBucket: readonly LegacyQuotaWindow[]): boolean {
  if (w.aside === true) return false
  if (SUMMARY_NAME_RE.test((w.name || '').trim())) return true
  return sameBucket.some((other) => other !== w && other.aside === true)
}

/** Select authoritative windows per unit bucket so summary mirrors + aside packages never double-count. */
function selectAuthoritativeWindows(windows: readonly LegacyQuotaWindow[], unitOf: (w: LegacyQuotaWindow) => ResolvedUnit): Array<{ w: LegacyQuotaWindow; unit: ResolvedUnit }> {
  const buckets = new Map<string, Array<{ w: LegacyQuotaWindow; unit: ResolvedUnit }>>()
  for (const w of windows) {
    const unit = unitOf(w)
    const key = `${unit.kind}:${unit.id}`
    const list = buckets.get(key) ?? []
    list.push({ w, unit })
    buckets.set(key, list)
  }
  const selected: Array<{ w: LegacyQuotaWindow; unit: ResolvedUnit }> = []
  for (const entries of buckets.values()) {
    const allW = entries.map((entry) => entry.w)
    const summaries = entries.filter((entry) => isSummaryWindow(entry.w, allW))
    if (summaries.length > 0) selected.push(...summaries)
    else {
      const nonAside = entries.filter((entry) => entry.w.aside !== true)
      selected.push(...(nonAside.length > 0 ? nonAside : entries))
    }
  }
  return selected
}

function asCheckinState(v: unknown): CheckinState | undefined {
  return v === 'signed' || v === 'unsigned' || v === 'unknown' ? v : undefined
}

function supportsMagpieCheckin(provider: string): boolean {
  return provider.trim().toLowerCase() === 'workbuddy'
}

function partialIssuesForProvider(partialErrors: LegacyBridgePayload['partialErrors'], provider: string): string[] {
  if (partialErrors === undefined) return []
  if (Array.isArray(partialErrors)) {
    const out: string[] = []
    for (const item of partialErrors) {
      if (typeof item === 'string') { out.push(item); continue }
      if (item.provider === undefined || item.provider === provider || item.provider === '*') {
        out.push(item.message ?? item.error ?? item.code ?? '上游部分数据读取失败')
      }
    }
    return out
  }
  const record = partialErrors as Record<string, string>
  const out: string[] = []
  for (const [key, value] of Object.entries(record)) {
    if (key === provider || key === '*' || key === 'quotas') out.push(String(value))
  }
  return out
}

function cleanDetail(text: string): string {
  return text.replace(/[\r\n]+/gu, ' ').trim().slice(0, 180) || '部分上游数据读取失败'
}

function expiryKindFor(w: LegacyQuotaWindow, unit: ResolvedUnit, nowMs: number, horizonMs: number, expiresAt: string | null): ExpiryKind | undefined {
  if (unit.kind !== 'credits') return undefined
  const expMs = parseMs(expiresAt)
  const isExpiringSoon = expMs !== null && expMs >= nowMs && expMs <= nowMs + horizonMs
  if (isExpiringSoon) return 'expiring'
  const outlasts = finiteOrNull(w.outlasts)
  if ((outlasts !== null && outlasts > 0) || w.unlimited === true) return 'permanent'
  return 'unknown'
}

function buildMetric(
  entryIndex: number,
  windowIndex: number,
  w: LegacyQuotaWindow,
  unit: ResolvedUnit,
  nowMs: number,
  horizonMs: number,
): QuotaMetric {
  const amounts = resolveWindowAmounts(w)
  const expiresAt = validIsoOrNull(w.runsOutAt ?? w.resetsAt)
  const expiryKind = expiryKindFor(w, unit, nowMs, horizonMs, expiresAt)
  const metricUnit: QuotaUnit = unit.kind === 'other' ? 'other' : unit.kind
  const badge = expiryKind === 'expiring' ? { label: '临期', tone: 'warn' as const }
    : expiryKind === 'permanent' ? { label: '永久有效', tone: 'good' as const }
      : expiryKind === 'unknown' && unit.kind === 'credits' ? { label: '到期未知', tone: 'default' as const }
        : unit.estimated ? { label: '估算', tone: 'warn' as const } : undefined
  const metric: QuotaMetric = {
    id: `w-${entryIndex}-${windowIndex}-${unit.kind}`,
    label: w.name || '额度窗口',
    value: amounts.remaining,
    unit: metricUnit,
    unitLabel: unit.label,
    bar: { used: amounts.used, limit: amounts.limit, remaining: amounts.remaining, percent: amounts.percent },
  }
  if (expiryKind !== undefined) {
    metric.expiryKind = expiryKind
    metric.expiresAt = expiresAt
  } else if (expiresAt !== null) {
    metric.expiresAt = expiresAt
  }
  if (badge !== undefined) metric.badge = badge
  if (unit.estimated) metric.estimated = true
  return metric
}

function metricSortInfo(m: QuotaMetric, expiresAtMs: number | null): { ms: number | null; rank: number } {
  const rank = m.expiryKind === 'expiring' ? 0 : m.expiryKind === 'permanent' ? 1 : 2
  return { ms: expiresAtMs, rank }
}

/** Convert a previously good snapshot into a stale snapshot, mutating only source.stale + source.staleReason. */
export function markSnapshotStale(previous: BridgeQuotaSnapshot, reason: BridgeErrorCode = 'SNAPSHOT_STALE'): BridgeQuotaSnapshot {
  const copy: BridgeQuotaSnapshot = JSON.parse(JSON.stringify(previous)) as BridgeQuotaSnapshot
  return {
    ...copy,
    source: { ...copy.source, stale: true, staleReason: reason },
  }
}

export function fromLegacyBridge(payload: LegacyBridgePayload, options: LegacyAdapterOptions = {}): BridgeQuotaSnapshot {
  const previous = options.previousGoodSnapshot ?? payload.previousGoodSnapshot
  if (previous !== undefined) return markSnapshotStale(previous, options.staleReason ?? 'UNREACHABLE')

  const rawNow = options.now !== undefined ? new Date(options.now) : new Date(options.nowMs ?? Date.now())
  const nowMs = Number.isFinite(rawNow.getTime()) ? rawNow.getTime() : Date.now()
  const generatedAt = new Date(nowMs).toISOString()
  const expiringDays = options.expiringDays ?? DEFAULT_EXPIRING_DAYS
  const horizonMs = expiringDays * DAY_MS

  const accountsByProvider = new Map<string, LegacyAccountEntry[]>()
  for (const acc of payload.accounts ?? []) {
    const list = accountsByProvider.get(acc.provider) ?? []
    list.push(acc)
    accountsByProvider.set(acc.provider, list)
  }
  const matchedAccountIds = new Set<string>()
  const grouped = new Map<string, { name: string; entries: Array<{ q: LegacyQuotaEntry; index: number }> }>()
  ;(payload.quotas ?? []).forEach((q, index) => {
    const current = grouped.get(q.provider) ?? { name: q.name || q.provider, entries: [] }
    current.entries.push({ q, index })
    grouped.set(q.provider, current)
  })
  for (const acc of payload.accounts ?? []) {
    if (!grouped.has(acc.provider)) grouped.set(acc.provider, { name: acc.provider, entries: [] })
  }

  const hasWorkbuddy = [...grouped.keys()].some(supportsMagpieCheckin)
  const capabilities: BridgeQuotaSnapshot['capabilities'] = {
    supportsCheckin: options.capabilities?.supportsCheckin ?? hasWorkbuddy,
    supportsPerAccountCheckin: options.capabilities?.supportsPerAccountCheckin ?? false,
    supportsRefresh: options.capabilities?.supportsRefresh ?? true,
  }

  const groups: QuotaGroup[] = []
  let latestReadMs = -1
  let latestReadAt: string | null = null

  for (const [provider, bucket] of grouped) {
    const metricsWithTime: Array<{ metric: QuotaMetric; ms: number | null }> = []
    const accountSummaries: NonNullable<QuotaGroup['accounts']> = []
    const seenAccountIds = new Set<string>()
    const entryErrors: string[] = []

    for (const { q, index } of bucket.entries) {
      const providerAccounts = accountsByProvider.get(provider) ?? []
      const matched = providerAccounts.find((a) =>
        !matchedAccountIds.has(`${a.provider}:${a.id}`) && (
          (q.alias !== undefined && a.label === q.alias)
          || (q.user !== undefined && (a.user === q.user || a.label === q.user))
        ))
      if (matched !== undefined) matchedAccountIds.add(`${matched.provider}:${matched.id}`)
      const accountId = matched?.id ?? `${provider}-${index}`
      const label = q.alias || q.user || matched?.label || q.name || `账号 ${index + 1}`
      if (!seenAccountIds.has(accountId)) {
        seenAccountIds.add(accountId)
        accountSummaries.push({
          id: accountId,
          label,
          checkinState: asCheckinState(q.checkinState) ?? asCheckinState(matched?.checkinState) ?? options.checkinByProvider?.[provider] ?? 'unknown',
        })
      }

      const readMs = typeof q.readAt === 'string' ? Date.parse(q.readAt) : Number.NaN
      if (Number.isFinite(readMs) && readMs > latestReadMs) { latestReadMs = readMs; latestReadAt = q.readAt ?? null }
      if (typeof q.error === 'string' && q.error.trim() !== '') entryErrors.push(q.error)

      const windows = Array.isArray(q.windows) ? q.windows : []
      const authoritative = selectAuthoritativeWindows(windows, classifyLegacyUnit)
      const built = authoritative.map(({ w, unit }, wi) => {
        const metric = buildMetric(index, wi, w, unit, nowMs, horizonMs)
        if (bucket.entries.length > 1) metric.label = `${label} · ${metric.label}`
        return { metric, ms: parseMs(metric.expiresAt ?? null) }
      })
      metricsWithTime.push(...built)
    }

    for (const acc of payload.accounts ?? []) {
      if (acc.provider === provider && !matchedAccountIds.has(`${acc.provider}:${acc.id}`) && !seenAccountIds.has(acc.id)) {
        seenAccountIds.add(acc.id)
        accountSummaries.push({ id: acc.id, label: acc.label || acc.id, checkinState: asCheckinState(acc.checkinState) ?? 'unknown' })
      }
    }

    metricsWithTime.sort((a, b) => {
      const ia = metricSortInfo(a.metric, a.ms)
      const ib = metricSortInfo(b.metric, b.ms)
      if (ia.ms !== null && ib.ms !== null && ia.ms !== ib.ms) return ia.ms - ib.ms
      if (ia.ms !== null && ib.ms !== null) return a.metric.id.localeCompare(b.metric.id)
      if (ia.ms !== null) return -1
      if (ib.ms !== null) return 1
      if (ia.rank !== ib.rank) return ia.rank - ib.rank
      return a.metric.id.localeCompare(b.metric.id)
    })

    const partialMessages = partialIssuesForProvider(payload.partialErrors, provider)
    const hasPartial = partialMessages.length > 0
    const hasEntryError = entryErrors.length > 0
    const status: QuotaGroup['status'] = hasPartial ? 'warn' : hasEntryError ? 'warn' : 'ok'
    const detailSource = hasPartial ? partialMessages.join('；') : hasEntryError ? entryErrors.join('；') : undefined

    const checkinState = accountSummaries.find((a) => a.checkinState !== 'unknown')?.checkinState ?? 'unknown'
    const actions: QuotaAction[] = [{
      id: 'refresh',
      label: '刷新额度',
      scope: 'group',
      ...(capabilities.supportsRefresh ? {} : { disabled: true, disabledReason: '当前 Bridge 不支持刷新' }),
    }]
    if (capabilities.supportsCheckin || supportsMagpieCheckin(provider)) {
      const checkinAction: QuotaAction = {
        id: 'checkin',
        label: '签到',
        scope: capabilities.supportsPerAccountCheckin ? 'account' : 'group',
        checkinState,
      }
      actions.push(checkinAction)
    }

    const group: QuotaGroup = {
      id: provider,
      title: bucket.name,
      providerId: provider,
      status,
      metrics: metricsWithTime.map((m) => m.metric),
      actions,
      ...(accountSummaries.length > 0 ? { accounts: accountSummaries } : {}),
      ...(status !== 'ok' ? { errorCode: hasPartial ? 'UPSTREAM_PARTIAL' as const : 'UNKNOWN_ERROR' as const } : {}),
      ...(detailSource !== undefined ? { detail: cleanDetail(detailSource) } : {}),
    }
    groups.push(group)
  }

  const snapshot: BridgeQuotaSnapshot = {
    schemaVersion: 1,
    bridgeVersion: options.bridgeVersion ?? '0.1.0',
    generatedAt,
    snapshotId: '',
    source: {
      mode: options.sourceMode ?? 'live',
      fetchedAt: options.fetchedAt !== undefined ? options.fetchedAt : (latestReadAt ?? generatedAt),
      lastGoodAt: generatedAt,
      stale: false,
    },
    capabilities,
    groups,
  }
  return withSnapshotId(snapshot)
}
