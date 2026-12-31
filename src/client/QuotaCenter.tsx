/**
 * Unified XDPool Quota Center component (single layout, no parallel Bridge panel).
 *
 * Preserves the original QuotaCenter layout, visual hierarchy, hero summary, view/unit
 * switchers, `qc-*` classes, `--qc-*` / `--dsw-alias-*` theme tokens, number formatting
 * and Magpie Usage Statistics Center, while consuming Bridge v1 directly from
 * `center.bridge` (single `BridgeSnapshotStore` source, zero component-level polling).
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from 'react'
import {
  channelGlyph,
  computeUsageMetrics,
  type ResourceUnitKind,
} from './quota-aggregate.ts'
import { displaySensitive } from './privacy-mask.ts'
import { switchRunMode, type ModeSettingsScope } from './mode-switch.ts'
import type { QuotaUsagePeriod, useQuotaCenter } from './useQuotaCenter.ts'
import {
  GOLDEN_FIXTURE_OPTIONS,
  isBridgePairingRejected,
  selectBridgePairingView,
  type BridgePanelModel,
} from './bridge-snapshot-store.ts'
import type {
  ActionVM,
  CheckinState,
  GroupVM,
  MetricVM,
} from '../shared/quota-contract/index.ts'

export type QuotaCenterModel = ReturnType<typeof useQuotaCenter>

export interface QuotaCenterProps {
  variant: 'popover' | 'fullscreen'
  center: QuotaCenterModel
  privacyRevealed: boolean
  onTogglePrivacy?: () => void
  bridgeUrl?: string | undefined
  settingsScope?: ModeSettingsScope | undefined
  onModeSwitched?: () => void
  onClose?: () => void
  /** Optional download hook for redacted diagnostic JSON (defaults to browser Blob download). */
  onDownloadBridgeExport?: (filename: string, text: string) => void
  /** Optional filter/section focus in fullscreen mode */
  section?: 'all' | 'quotas' | 'usage'
}

function fmtNum(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '未知'
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(n)
}

function fmtTokens(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '未知'
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(2)} 亿`
  if (n >= 10_000) return `${(n / 10_000).toFixed(1)} 万`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(Math.trunc(n))
}

function fmtClock(ts: number | undefined): string {
  if (ts === undefined) return '—'
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function fmtIsoShort(iso: string | null | undefined): string {
  if (!iso) return '未知'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  return new Date(ms).toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function pctTone(pct: number | null | undefined): 'ok' | 'warn' | 'danger' {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return 'ok'
  if (pct <= 15) return 'danger'
  if (pct <= 35) return 'warn'
  return 'ok'
}

export function metricUnitKind(unit: MetricVM['unit']): ResourceUnitKind {
  if (unit === 'credits') return 'credits'
  if (unit === 'tokens') return 'tokens'
  if (unit === 'requests') return 'requests'
  return 'other'
}

/** Original QuotaCenter number formatting (`fmtTokens` compact for tokens, thousand-separated `fmtNum` otherwise). */
export function formatMetricAmount(value: number | null | undefined, unit: MetricVM['unit']): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '未知'
  return unit === 'tokens' ? fmtTokens(value) : fmtNum(value)
}

export function metricUnitLabel(metric: MetricVM): string {
  if (metric.unitLabel !== undefined && metric.unitLabel !== '') return metric.unitLabel
  if (metric.unit === 'credits') return '积分'
  if (metric.unit === 'tokens') return 'Token'
  if (metric.unit === 'requests') return '请求次数'
  if (metric.unit === 'currency') return '货币'
  return '其他'
}

function checkinStateText(state: CheckinState | null | undefined): string {
  if (state === 'signed') return '已签到'
  if (state === 'unsigned') return '未签到'
  return '签到状态未知'
}

function checkinStateColor(state: CheckinState | null | undefined): string {
  if (state === 'signed') return 'var(--qc-ok)'
  if (state === 'unsigned') return 'var(--qc-warn)'
  return 'var(--qc-dim)'
}

export function groupStatusText(status: GroupVM['status']): string {
  if (status === 'ok') return '正常'
  if (status === 'warn') return '部分异常'
  if (status === 'error') return '错误'
  return '未知'
}

function badgeStyle(tone: string): CSSProperties {
  if (tone === 'good') return { color: 'var(--qc-ok)', background: 'var(--qc-ok-bg)', borderColor: 'rgba(52,211,153,0.3)' }
  if (tone === 'warn') return { color: 'var(--qc-warn)', background: 'var(--qc-warn-bg)', borderColor: 'rgba(245,158,11,0.3)' }
  if (tone === 'bad') return { color: 'var(--qc-bad)', background: 'var(--qc-bad-bg)', borderColor: 'rgba(248,113,113,0.3)' }
  return { color: 'var(--qc-muted)', background: 'var(--qc-s2)', borderColor: 'var(--qc-bd)' }
}

function barFillColor(percent: number): string {
  if (percent <= 15) return 'var(--qc-bad)'
  if (percent <= 35) return 'var(--qc-warn)'
  return 'var(--qc-ok)'
}

export interface MetricTagView {
  key: string
  label: string
  kind: 'expiry' | 'badge'
  tone: 'default' | 'good' | 'warn' | 'bad'
  urgency: string
  expiryKind: string | null
}

function urgencyForBadgeTone(tone: 'default' | 'good' | 'warn' | 'bad'): string {
  if (tone === 'good') return 'permanent'
  if (tone === 'warn') return 'soon'
  if (tone === 'bad') return 'today'
  return 'normal'
}

function expiryFallbackTag(metric: MetricVM): MetricTagView | null {
  if (metric.expiryKind === 'permanent') {
    return { key: 'expiry', label: '永久有效', kind: 'expiry', tone: 'good', urgency: 'permanent', expiryKind: 'permanent' }
  }
  if (metric.expiryKind === 'expiring') {
    return { key: 'expiry', label: '临期', kind: 'expiry', tone: 'warn', urgency: 'soon', expiryKind: 'expiring' }
  }
  if (metric.expiryKind === 'unknown') {
    return { key: 'expiry', label: '到期未知', kind: 'expiry', tone: 'default', urgency: 'normal', expiryKind: 'unknown' }
  }
  return null
}

function tagsOverlapExpiry(kind: string | undefined, label: string): boolean {
  if (kind === 'expiring') return label.includes('临期')
  if (kind === 'permanent') return label.includes('永久') || label.includes('长期')
  if (kind === 'unknown') return label.includes('未知')
  return false
}

/**
 * Deduplicate tags on the SAME metric:
 *  - `expiryKind` + overlapping `badge` (e.g. `临期` + `临期到期` / `临期` + `临期`) collapse into ONE tag;
 *  - `estimated` never adds a second `估算` tag when `badge` already says `估算`.
 */
export function dedupeMetricTags(metric: MetricVM): MetricTagView[] {
  const expiry = expiryFallbackTag(metric)
  const rawBadge = metric.badge ?? null
  const badge: MetricTagView | null = rawBadge !== null
    ? {
        key: 'badge',
        label: rawBadge.label === '临期到期' ? '临期' : rawBadge.label,
        kind: 'badge',
        tone: rawBadge.tone,
        urgency: urgencyForBadgeTone(rawBadge.tone),
        expiryKind: metric.expiryKind ?? null,
      }
    : null

  const out: MetricTagView[] = []
  if (expiry !== null && badge !== null) {
    if (tagsOverlapExpiry(metric.expiryKind, badge.label) || expiry.label === badge.label) {
      // Keep badge tone but concise label; emit ONLY this one tag for expiry.
      out.push({ ...badge, label: badge.label === '临期到期' ? '临期' : badge.label })
    } else {
      out.push(expiry, badge)
    }
  } else if (badge !== null) {
    out.push(badge)
  } else if (expiry !== null) {
    out.push(expiry)
  }

  const estimatedCovered = out.some((t) => t.label.includes('估算'))
  if (metric.estimated === true && !estimatedCovered) {
    out.push({ key: 'estimated', label: '估算', kind: 'badge', tone: 'warn', urgency: 'soon', expiryKind: null })
  }
  return out
}

/** Valid `bar.limit` (> 0 finite): ONLY these metrics may draw a progress bar. */
export function metricBarPercent(metric: MetricVM): { percent: number; percentText: string } | null {
  const bar = metric.bar
  if (bar === null || bar.limit === null || !Number.isFinite(bar.limit) || bar.limit <= 0) return null
  let pct: number | null = null
  if (bar.percent !== null && Number.isFinite(bar.percent)) pct = bar.percent
  else if (bar.remaining !== null && Number.isFinite(bar.remaining)) pct = (bar.remaining / bar.limit) * 100
  else if (metric.value !== null && Number.isFinite(metric.value)) pct = (metric.value / bar.limit) * 100
  if (pct === null) return null
  const clamped = Math.min(100, Math.max(0, pct))
  return { percent: clamped, percentText: `${Math.round(clamped)}%` }
}

export interface UnitMetricSummary {
  kind: ResourceUnitKind
  count: number
  knownCount: number
  unknownCount: number
  remaining: number | null
  /** Percent only over metrics that have BOTH a known value and a positive limit. */
  percent: number | null
  expiringSoon: number
  permanent: number
  unknownExpiry: number
  includesEstimate: boolean
  latestExpiresAt: string | null
}

export function summarizeUnitMetrics(metrics: readonly MetricVM[], kind: ResourceUnitKind): UnitMetricSummary {
  const list = metrics.filter((m) => metricUnitKind(m.unit) === kind)
  const otherKeys = new Set(list.map((m) => m.unitLabel ?? m.unit))
  // Never sum mixed custom/currency units together under "other".
  const canSumOther = kind !== 'other' || otherKeys.size <= 1
  let remaining = 0
  let knownCount = 0
  let expiringSoon = 0
  let permanent = 0
  let unknownExpiry = 0
  let limitSum = 0
  let limitedRemaining = 0
  for (const m of list) {
    const v = m.value
    const validV = typeof v === 'number' && Number.isFinite(v)
    if (validV) {
      remaining += v
      knownCount += 1
      if (m.expiryKind === 'expiring') expiringSoon += v
      else if (m.expiryKind === 'permanent') permanent += v
      else if (m.expiryKind === 'unknown') unknownExpiry += v
      const limit = m.bar?.limit ?? null
      if (limit !== null && Number.isFinite(limit) && limit > 0) {
        limitSum += limit
        limitedRemaining += v
      }
    }
  }
  const limit = canSumOther ? limitSum : 0
  return {
    kind,
    count: list.length,
    knownCount: canSumOther ? knownCount : 0,
    unknownCount: canSumOther ? list.length - knownCount : list.length,
    remaining: canSumOther && knownCount > 0 ? remaining : null,
    percent: limit > 0 ? (limitedRemaining / limit) * 100 : null,
    expiringSoon: canSumOther ? expiringSoon : 0,
    permanent: canSumOther ? permanent : 0,
    unknownExpiry: canSumOther ? unknownExpiry : 0,
    includesEstimate: list.some((m) => m.estimated === true || m.badge?.label.includes('估算') === true),
    latestExpiresAt: list.find((m) => m.expiresAt !== undefined && m.expiresAt !== null)?.expiresAt ?? null,
  }
}

function metricExpirySortRank(metric: MetricVM): number {
  if (metric.expiryKind === 'expiring') return 0
  if (metric.expiryKind === 'permanent') return 2
  return 1
}

function runBridgeAction(bridge: BridgePanelModel, actionId: string): void {
  if (actionId === 'refresh') {
    void bridge.actions.refresh(true)
    return
  }
  if (actionId === 'checkin' || actionId.startsWith('checkin')) {
    void bridge.actions.checkin()
    return
  }
  void bridge.actions.refresh(false)
}

export function QuotaCenter({
  variant,
  center,
  privacyRevealed,
  onTogglePrivacy,
  bridgeUrl,
  onDownloadBridgeExport,
  settingsScope,
  onModeSwitched,
  onClose,
  section = 'all',
}: QuotaCenterProps): ReactElement {
  const isPop = variant === 'popover'
  const bridge = center.bridge
  const bState = bridge.state
  const vm = bridge.vm
  const effective = center.snapshot
  const dimmed = bridge.dimmed

  const [viewMode, setViewMode] = useState<'expiry' | 'channels'>('expiry')
  const [unitView, setUnitView] = useState<ResourceUnitKind>('credits')
  const [query, setQuery] = useState('')
  const [providerFilter, setProviderFilter] = useState('all')
  const [expandedChannels, setExpandedChannels] = useState<Set<string>>(() =>
    new Set(center.dockChannel ? [center.dockChannel.provider] : []),
  )
  const [expansionTouched, setExpansionTouched] = useState(false)
  const [usageExpanded, setUsageExpanded] = useState(!isPop)
  const [confirmLocal, setConfirmLocal] = useState(false)
  const [switchingMode, setSwitchingMode] = useState(false)
  const [modeErr, setModeErr] = useState<string | undefined>(undefined)

  const pairingView = selectBridgePairingView(bState)
  const paired = pairingView.paired
  const [settingsOpen, setSettingsOpen] = useState(() => bState.status !== null && !paired)
  const [controlUrlInput, setControlUrlInput] = useState<string>(
    bState.status?.controlUrl ?? bState.status?.magpieMode?.controlUrl ?? 'http://127.0.0.1:3477',
  )
  const settingsInitializedRef = useRef(false)
  useEffect(() => {
    if (settingsInitializedRef.current) return
    const status = bState.status
    if (status === null) return
    settingsInitializedRef.current = true
    const statusPaired = status.paired === true || status.magpieMode?.paired === true
    setSettingsOpen(!statusPaired)
    const nextUrl = status.controlUrl ?? status.magpieMode?.controlUrl
    if (typeof nextUrl === 'string' && nextUrl.trim() !== '') setControlUrlInput(nextUrl)
  }, [bState.status])

  // P2 #11: 存在未来 cooldownUntil 时挂单次 setTimeout 到期触发一次重渲染，并在 cleanup 中 clearTimeout。
  const nowForCooldown = Date.now()
  const nextCooldownMs = [bState.checkinCooldownUntil, bState.cooldownUntil].reduce<number | null>((min, iso) => {
    if (iso === null) return min
    const ms = Date.parse(iso)
    if (!Number.isFinite(ms) || ms <= nowForCooldown) return min
    return min === null ? ms : Math.min(min, ms)
  }, null)
  const [, setCooldownTick] = useState(0)
  useEffect(() => {
    if (nextCooldownMs === null) return undefined
    const delay = Math.max(0, nextCooldownMs - Date.now()) + 25
    const timer = setTimeout(() => { setCooldownTick((tick) => tick + 1) }, delay)
    return () => { clearTimeout(timer) }
  }, [nextCooldownMs])

  const [exportNote, setExportNote] = useState<{ ok: boolean; text: string } | null>(null)

  const allGroups: GroupVM[] = vm?.groups ?? []
  const groupKey = (g: GroupVM): string => g.providerId ?? g.id

  const filteredGroups = useMemo(() => {
    const q = query.trim().toLowerCase()
    return allGroups.filter((g) => {
      const key = groupKey(g)
      if (providerFilter !== 'all' && key !== providerFilter) return false
      if (q === '') return true
      if (`${g.title} ${g.providerId ?? ''} ${key}`.toLowerCase().includes(q)) return true
      if (g.metrics.some((m) => m.label.toLowerCase().includes(q))) return true
      return g.accounts.some((acc) => acc.label.toLowerCase().includes(q))
    })
  }, [allGroups, query, providerFilter])

  const unitPresence = useMemo(() => {
    const present: Record<ResourceUnitKind, boolean> = { credits: false, tokens: false, requests: false, other: false }
    for (const g of allGroups) {
      for (const m of g.metrics) present[metricUnitKind(m.unit)] = true
    }
    return present
  }, [allGroups])

  const allMetrics = useMemo(() => allGroups.flatMap((g) => g.metrics), [allGroups])
  const unitCounts = useMemo(() => ({
    credits: allMetrics.filter((m) => metricUnitKind(m.unit) === 'credits').length,
    tokens: allMetrics.filter((m) => metricUnitKind(m.unit) === 'tokens').length,
    requests: allMetrics.filter((m) => metricUnitKind(m.unit) === 'requests').length,
    other: allMetrics.filter((m) => metricUnitKind(m.unit) === 'other').length,
  }), [allMetrics])

  const unitTabs = useMemo(() => ([
    { kind: 'credits' as const, label: '积分', count: unitCounts.credits },
    { kind: 'tokens' as const, label: 'Token', count: unitCounts.tokens },
    { kind: 'requests' as const, label: '请求次数', count: unitCounts.requests },
    { kind: 'other' as const, label: '其他单位', count: unitCounts.other },
  ]).filter((tab) => tab.kind === 'credits' || unitPresence[tab.kind]), [unitCounts, unitPresence])
  const selectedUnitLabel = unitTabs.find((tab) => tab.kind === unitView)?.label ?? '额度'
  const selectedUnitSummary = useMemo(() => summarizeUnitMetrics(allMetrics, unitView), [allMetrics, unitView])

  // Flat expiry-first entries (unit isolated by unitView; NEVER mixes credits/tokens/requests).
  const filteredExpiry = useMemo(() => {
    const q = query.trim().toLowerCase()
    const rows = filteredGroups.flatMap((g) =>
      g.metrics
        .filter((m) => metricUnitKind(m.unit) === unitView)
        .filter((m) => q === '' || `${g.title} ${m.label} ${groupKey(g)}`.toLowerCase().includes(q))
        .map((m) => ({ group: g, metric: m })),
    )
    return rows
      .map((item, index) => ({ item, index }))
      .sort((a, b) => {
        const ra = metricExpirySortRank(a.item.metric)
        const rb = metricExpirySortRank(b.item.metric)
        if (ra !== rb) return ra - rb
        if (ra === 0) {
          const ta = Date.parse(a.item.metric.expiresAt ?? '') || Number.MAX_SAFE_INTEGER
          const tb = Date.parse(b.item.metric.expiresAt ?? '') || Number.MAX_SAFE_INTEGER
          if (ta !== tb) return ta - tb
        }
        return a.index - b.index
      })
      .map((x) => x.item)
  }, [filteredGroups, unitView, query])

  const visibleExpiry = isPop ? filteredExpiry.slice(0, 12) : filteredExpiry

  const toggleChannel = (key: string) => {
    setExpansionTouched(true)
    setExpandedChannels((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const isGroupExpanded = (g: GroupVM, index: number): boolean => {
    const key = groupKey(g)
    if (!expansionTouched && expandedChannels.size === 0) return index === 0
    return expandedChannels.has(key)
  }

  const handleConfirmSwitchLocal = async () => {
    if (switchingMode) return
    setSwitchingMode(true)
    setModeErr(undefined)
    try {
      const res = await switchRunMode('local', settingsScope)
      if (!res.ok) {
        setConfirmLocal(false)
        setModeErr(res.error ?? '切换到 Local 模式失败，已保留 Magpie 模式。')
        return
      }
      if (res.warning !== undefined) setModeErr(res.warning)
      setConfirmLocal(false)
      onModeSwitched?.()
    } finally {
      setSwitchingMode(false)
    }
  }

  // Hero channel/group (same visual placement; unit-separated v1 summary).
  const heroGroup: GroupVM | undefined = allGroups.find(
    (g) => groupKey(g) === center.dockChannel?.provider || g.id === center.dockChannel?.provider,
  ) ?? allGroups[0]
  const heroCredits = useMemo(() => summarizeUnitMetrics(heroGroup?.metrics ?? [], 'credits'), [heroGroup])
  const heroTokens = useMemo(() => summarizeUnitMetrics(heroGroup?.metrics ?? [], 'tokens'), [heroGroup])
  const heroRequests = useMemo(() => summarizeUnitMetrics(heroGroup?.metrics ?? [], 'requests'), [heroGroup])
  const heroOtherGroups = useMemo(() => {
    const map = new Map<string, MetricVM[]>()
    for (const m of heroGroup?.metrics ?? []) {
      if (metricUnitKind(m.unit) !== 'other') continue
      const k = metricUnitLabel(m)
      const arr = map.get(k) ?? []
      arr.push(m)
      map.set(k, arr)
    }
    return [...map.entries()]
  }, [heroGroup])

  const activeUsage = center.activeUsage
  const metrics = useMemo(() => computeUsageMetrics(activeUsage), [activeUsage])
  const todayTokens = center.todayUsage
    ? center.todayUsage.input + center.todayUsage.output + center.todayUsage.cacheRead + center.todayUsage.cacheWrite
    : null
  const weekTokens = center.weekUsage
    ? center.weekUsage.input + center.weekUsage.output + center.weekUsage.cacheRead + center.weekUsage.cacheWrite
    : null

  const sortedModels = useMemo(() => {
    const list = activeUsage?.models ?? []
    return [...list].sort((a, b) =>
      (b.input + b.output + b.cacheRead + b.cacheWrite) - (a.input + a.output + a.cacheRead + a.cacheWrite),
    )
  }, [activeUsage])

  const sortedProviders = useMemo(() => {
    const list = activeUsage?.providers ?? []
    return [...list].sort((a, b) =>
      (b.input + b.output + b.cacheRead + b.cacheWrite) - (a.input + a.output + a.cacheRead + a.cacheWrite),
    )
  }, [activeUsage])

  const series = useMemo(() => {
    const raw = activeUsage?.series ?? []
    if (isPop && raw.length > 14) return raw.slice(-14)
    return raw
  }, [activeUsage, isPop])

  const maxSeriesTotal = useMemo(() => {
    let max = 1
    for (const pt of series) {
      const sum = pt.input + pt.output + pt.cacheRead + pt.cacheWrite
      if (sum > max) max = sum
    }
    return max
  }, [series])

  const supportsGlobalCheckin = effective?.capabilities.supportsCheckin === true

  const renderGlobalCheckinControl = (): ReactElement => {
    if (!supportsGlobalCheckin) {
      return <span style={{ fontSize: 10.5, color: 'var(--qc-dim)' }} data-testid="qc-checkin-unsupported">不支持签到</span>
    }
    if (bState.checkingIn) {
      return <span style={{ fontSize: 11, color: 'var(--qc-accent)' }}>签到执行中…</span>
    }
    const cooldownUntil = bState.checkinCooldownUntil ?? null
    const cooling = cooldownUntil !== null && Number.isFinite(Date.parse(cooldownUntil)) && Date.parse(cooldownUntil) > Date.now()
    const disabled = bState.checkingIn || cooling || bState.fixture !== null
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
        <button
          type="button"
          className="qc-btn"
          data-testid="bridge-global-checkin-btn"
          style={{ padding: '2px 7px', fontSize: 10.5 }}
          disabled={disabled}
          title={cooldownUntil !== null ? `冷却截止 ${cooldownUntil}` : 'WorkBuddy 全局日签（签到后不立即强拉实时额度）'}
          onClick={(e) => {
            e.stopPropagation()
            void bridge.actions.checkin()
          }}
        >
          手动签到
        </button>
      </span>
    )
  }

  const renderActionRow = (actions: ActionVM[]) => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%' }} data-testid="qc-group-actions">
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'flex-start' }}>
        {actions.map((action) => {
          const isCheckin = action.id === 'checkin' || action.id.startsWith('checkin')
          const busyDisabled = (action.id === 'refresh' && (bState.refreshing || bState.fixture !== null))
            || (isCheckin && bState.checkingIn)
          const isDisabled = action.disabled || busyDisabled
          return (
            <div
              key={action.id}
              data-testid="qc-bridge-action"
              data-action-id={action.id}
              style={{ display: 'flex', flexDirection: 'column', gap: 2, maxWidth: '100%' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="qc-btn"
                  data-testid="qc-action-btn"
                  data-action-id={action.id}
                  disabled={isDisabled}
                  title={action.disabledReason ?? (action.cooldownUntil !== null ? `冷却截止 ${action.cooldownUntil}` : undefined)}
                  onClick={(e) => {
                    e.stopPropagation()
                    runBridgeAction(bridge, action.id)
                  }}
                >
                  {action.label}
                </button>
                {action.checkinState !== null && (
                  <span
                    className="qc-unit-tag"
                    data-testid="qc-action-checkin-state"
                    data-state={action.checkinState}
                    style={{ color: checkinStateColor(action.checkinState) }}
                  >
                    {checkinStateText(action.checkinState)}
                  </span>
                )}
              </div>
              {action.disabledReason !== null && (
                <span data-testid="qc-action-disabled-reason" style={{ fontSize: 10.5, color: 'var(--qc-muted)' }}>
                  {action.disabledReason}
                </span>
              )}
              {action.cooldownUntil !== null && (
                <span data-testid="qc-action-cooldown" title={action.cooldownUntil} style={{ fontSize: 10.5, color: 'var(--qc-warn)' }}>
                  冷却截止：{fmtIsoShort(action.cooldownUntil)}
                </span>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )

  const renderTags = (metric: MetricVM) => {
    const tags = dedupeMetricTags(metric)
    if (tags.length === 0) return null
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
        {tags.map((tag) => (
          <span
            key={tag.key}
            className="qc-exp-tag"
            data-urgency={tag.urgency}
            data-tone={tag.tone}
            data-testid={tag.kind === 'expiry' ? 'qc-metric-expiry' : 'qc-metric-badge'}
            data-expiry-kind={tag.expiryKind}
            style={badgeStyle(tag.tone)}
          >
            {tag.label}
          </span>
        ))}
      </span>
    )
  }

  const handleExport = async () => {
    const res = await bridge.actions.exportDiagnostic()
    if (!res.ok) {
      setExportNote({ ok: false, text: `导出失败（${res.code}）：${res.message}` })
      return
    }
    const text = JSON.stringify(res.payload, null, 2)
    if (onDownloadBridgeExport !== undefined) {
      onDownloadBridgeExport(res.filename, text)
      setExportNote({ ok: true, text: `已生成脱敏诊断文件：${res.filename}` })
      return
    }
    try {
      const blob = new Blob([text], { type: 'application/json;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = res.filename
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      setTimeout(() => { URL.revokeObjectURL(url) }, 1000)
      setExportNote({ ok: true, text: `已导出脱敏诊断 JSON：${res.filename}` })
    } catch (error) {
      setExportNote({ ok: false, text: `浏览器下载失败：${error instanceof Error ? error.message : String(error)}` })
    }
  }

  const hasPartial = bState.warningCode === 'UPSTREAM_PARTIAL'
    || (vm !== null && vm.groups.some((g) => g.errorCode === 'UPSTREAM_PARTIAL'))
  // 无快照时不再叠一层大红框：错误/认证拒绝原因并入下面的紧凑空态卡。
  const mergeBridgeErrorIntoEmpty = vm === null && bState.fixture === null
  const showPairingCard = bState.fixture === null
    && (bState.bridgeActive || bState.status !== null || bState.errorCode !== null)
    && (!paired || bState.pairing.pending)
  const manageUrl = bState.status?.manageUrl ?? bState.status?.controlUrl ?? bridgeUrl
  const footerBridgeUrl = manageUrl !== undefined && manageUrl !== '' ? manageUrl : undefined

  // Groups that carry check-in actions or account check-in states -> compact strip in expiry view.
  const actionSummaryGroups = filteredGroups.filter((g) =>
    g.actions.some((a) => a.id !== 'refresh') || g.accounts.length > 0,
  )

  const showQuotas = section === 'all' || section === 'quotas'
  const showUsage = section === 'all' || section === 'usage'

  const bodyContent = (
    <>
      {confirmLocal && (
        <div
          className="qc-hero"
          style={{ borderColor: 'var(--qc-warn)', background: 'var(--qc-warn-bg)' }}
          data-testid="qc-confirm-local"
        >
          <strong style={{ fontSize: 12.5 }}>确认切换到 Local 模式？</strong>
          <div style={{ fontSize: 11.5, color: 'var(--qc-muted)' }}>
            模型请求将恢复走本地 XDPool；Magpie 配对信息、账号池、渠道与自动化配置均完整保留，不会关闭 Magpie 程序。
          </div>
          <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
            <button
              type="button"
              className="qc-btn qc-btn-primary"
              disabled={switchingMode}
              onClick={() => { void handleConfirmSwitchLocal() }}
            >
              {switchingMode ? '切换中…' : '确认切回 Local'}
            </button>
            <button
              type="button"
              className="qc-btn"
              disabled={switchingMode}
              onClick={() => { setConfirmLocal(false) }}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {modeErr !== undefined && (
        <div className="qc-hero" style={{ borderColor: 'var(--qc-bad)', background: 'var(--qc-bad-bg)', fontSize: 11.5 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ color: 'var(--qc-bad)' }}>{modeErr}</span>
            <button type="button" className="qc-btn qc-btn-icon" onClick={() => { setModeErr(undefined) }}>×</button>
          </div>
        </div>
      )}

      {/* Bridge status banners (never inside dimmed area, never duplicate each other) */}
      {bState.fixtureError !== null && (
        <div
          className="qc-hero"
          role="alert"
          data-testid="bridge-fixture-error"
          data-code={bState.fixtureError.code}
          style={{ borderColor: 'var(--qc-bad)', background: 'var(--qc-bad-bg)' }}
        >
          <strong style={{ color: 'var(--qc-bad)' }}>{bState.fixtureError.code}：离线回放数据格式不兼容</strong>
          <span style={{ fontSize: 11.5, color: 'var(--qc-muted)' }}>
            {bState.fixtureError.message}（要求 schemaVersion = 1，已拒绝非法版本并保留上一份读数）
          </span>
          <ul style={{ margin: '2px 0 0', paddingLeft: 18, fontSize: 11, color: 'var(--qc-bad)' }}>
            {bState.fixtureError.issues.slice(0, 6).map((issue, idx) => (
              <li key={`${issue.path}-${idx}`} data-testid="bridge-fixture-issue">
                {issue.path}：{issue.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {vm?.banner != null ? (
        <div
          className="qc-hero"
          role="status"
          data-testid="bridge-stale-banner"
          data-kind={vm.banner.kind}
          data-tone={vm.banner.tone}
          style={{
            borderColor: vm.banner.tone === 'bad' ? 'var(--qc-bad)' : 'var(--qc-warn)',
            background: vm.banner.tone === 'bad' ? 'var(--qc-bad-bg)' : 'var(--qc-warn-bg)',
          }}
        >
          <strong style={{ color: vm.banner.tone === 'bad' ? 'var(--qc-bad)' : 'var(--qc-warn)' }}>
            {vm.banner.text}
          </strong>
          <span style={{ fontSize: 11.5, color: 'var(--qc-muted)' }}>
            上次成功更新时间（lastGoodAt）：{vm.banner.lastGoodAt ?? vm.lastGoodAt ?? '未知'}
          </span>
        </div>
      ) : (bState.errorCode !== null && bState.fixture === null && bState.errorCode !== 'UPSTREAM_PARTIAL' && !mergeBridgeErrorIntoEmpty) && (
        <div
          className="qc-hero"
          role="alert"
          data-testid="bridge-error-banner"
          data-code={bState.errorCode}
          style={{
            borderColor: bState.errorCode === 'RATE_LIMITED' ? 'var(--qc-warn)' : 'var(--qc-bad)',
            background: bState.errorCode === 'RATE_LIMITED' ? 'var(--qc-warn-bg)' : 'var(--qc-bad-bg)',
          }}
        >
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <span className="qc-exp-tag" style={badgeStyle(bState.errorCode === 'RATE_LIMITED' ? 'warn' : 'bad')}>
              {bState.errorCode}
            </span>
            <strong style={{ fontSize: 12 }}>{bState.errorMessage ?? 'Bridge 请求未成功'}</strong>
          </div>
          {effective !== null && (
            <div style={{ fontSize: 11.5, color: 'var(--qc-muted)' }}>
              已保留上一份额度数值（不清零为 0）；上次成功更新于 {effective.source.lastGoodAt ?? '未知'}。
            </div>
          )}
        </div>
      )}

      {hasPartial && (
        <div
          className="qc-hero"
          role="status"
          data-testid="bridge-partial-banner"
          data-code="UPSTREAM_PARTIAL"
          style={{ borderColor: 'var(--qc-warn)', background: 'var(--qc-warn-bg)', fontSize: 11.5, color: 'var(--qc-warn)', padding: '8px 12px' }}
        >
          UPSTREAM_PARTIAL：部分上游读数未取回，缺失指标显示「未知」（不伪造 0），其余读数照常展示；详见对应分组说明。
        </div>
      )}

      {/* Settings fold: loopback warning, pairing, reset handshake, redacted export, local JSON replay */}
      <div
        className="qc-hero"
        style={{ padding: '10px 12px', gap: settingsOpen ? 10 : 0, border: '1px solid var(--qc-bd-sub)', borderRadius: 12 }}
        data-testid="qc-bridge-settings"
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="qc-btn"
            data-testid="qc-bridge-settings-toggle"
            aria-expanded={settingsOpen}
            onClick={() => { settingsInitializedRef.current = true; setSettingsOpen((v) => !v) }}
          >
            {settingsOpen ? '▾' : '▸'} 连接与设置（回环安全 · 配对 · 脱敏导出 / 本地回放）
          </button>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span
              className="qc-unit-tag"
              data-testid="qc-bridge-conn-tag"
              data-tone={pairingView.tone}
              style={{ borderRadius: 999, border: '1px solid var(--qc-bd-sub)', padding: '2px 10px', color: pairingView.tone === 'ok' ? 'var(--qc-ok)' : pairingView.tone === 'warn' ? 'var(--qc-warn)' : 'var(--qc-muted)' }}
            >
              {pairingView.label}
            </span>
          </div>
        </div>

        {settingsOpen && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, borderTop: '1px solid var(--qc-bd-sub)', paddingTop: 10, minWidth: 0 }}>
            {/* Loopback notice + diagnostic export card */}
            <div
              style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px', border: '1px solid var(--qc-bd-sub)', borderRadius: 10, background: 'var(--qc-s1)', minWidth: 0 }}
            >
              <div
                data-testid="bridge-loopback-warning"
                style={{ fontSize: 11.5, color: 'var(--qc-muted)', display: 'flex', flexDirection: 'column', gap: 3 }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <strong style={{ color: 'var(--qc-accent)' }}>仅限本地回环</strong>
                  <span style={{ fontSize: 10.5, color: 'var(--qc-dim)' }}>Bridge v{effective?.bridgeVersion ?? '0.3'} · schemaVersion 1</span>
                </div>
                <div>
                  {bState.status?.warning
                    ?? '仅连接本机 127.0.0.1 / ::1 上的 XDPool Bridge；额度查看与配对独立于模型 lane 切换，非回环地址直接拒绝。'}
                </div>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                <button
                  type="button"
                  className="qc-btn"
                  data-testid="bridge-export-diag-btn"
                  onClick={() => { void handleExport() }}
                >
                  导出脱敏 JSON
                </button>
                <button
                  type="button"
                  className="qc-btn"
                  data-testid="bridge-reset-handshake-btn"
                  disabled={bState.resetting}
                  title="调用 Bridge /pair/reset（scope=self）撤销当前 DSH 客户端握手；本地保留旧数值并标记非实时"
                  onClick={() => { void bridge.actions.resetHandshake() }}
                >
                  {bState.resetting ? '重置中…' : '重置握手'}
                </button>
              </div>

              {exportNote !== null && (
                <div style={{ fontSize: 11, color: exportNote.ok ? 'var(--qc-ok)' : 'var(--qc-bad)' }} data-testid="bridge-export-note">
                  {exportNote.text}
                </div>
              )}
            </div>

            {/* Local fixture replay card */}
            <div
              style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center', padding: '10px 12px', border: '1px solid var(--qc-bd-sub)', borderRadius: 10, background: 'var(--qc-s1)', minWidth: 0 }}
              data-testid="bridge-fixture-toolbar"
            >
              <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--qc-ink)' }}>本地 JSON 回放</span>
              <div style={{ width: '100%', maxWidth: 280, minWidth: 160, flex: '0 1 280px' }}>
                <select
                  aria-label="选择回放夹具"
                  data-testid="bridge-fixture-select"
                  className="select"
                  style={{ width: '100%', borderColor: 'var(--line-2, var(--qc-bd-sub))', background: 'var(--surface, var(--qc-s2))', color: 'var(--text, var(--qc-ink))' }}
                  value={bState.fixture?.key ?? ''}
                  onChange={(event) => {
                    const next = event.target.value
                    if (next === '') void bridge.actions.clearFixture()
                    else bridge.actions.loadGoldenFixture(next)
                  }}
                >
                  <option value="">关闭回放（Bridge 快照）</option>
                  {GOLDEN_FIXTURE_OPTIONS.map((item) => (
                    <option key={item.key} value={item.key}>{item.label}</option>
                  ))}
                </select>
              </div>
              <label className="qc-btn" style={{ cursor: 'pointer', margin: 0 }}>
                导入本地 JSON
                <input
                  type="file"
                  accept="application/json,.json"
                  data-testid="bridge-fixture-file"
                  style={{ display: 'none' }}
                  onChange={(event) => {
                    const input = event.currentTarget
                    const file = input.files?.[0]
                    if (file === undefined) return
                    void file.text().then((text) => {
                      bridge.actions.loadFixtureText(text, file.name)
                    })
                    input.value = ''
                  }}
                />
              </label>
              {bState.fixture !== null && (
                <button
                  type="button"
                  className="qc-btn"
                  data-testid="bridge-fixture-exit-btn"
                  onClick={() => { void bridge.actions.clearFixture() }}
                >
                  退出回放
                </button>
              )}
            </div>

            {showPairingCard && (
              <div
                style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px', border: '1px solid var(--qc-bd-sub)', borderRadius: 10, background: 'var(--qc-s1)', minWidth: 0 }}
                data-testid="bridge-pairing-card"
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: 12.5 }}>连接本机 XDPool Bridge</strong>
                  <span
                    className="qc-unit-tag"
                    data-testid="bridge-handshake-state"
                    style={{ borderRadius: 999, border: '1px solid var(--qc-bd-sub)', padding: '2px 10px' }}
                  >
                    {bState.pairing.pending ? '等待批准' : pairingView.paired ? '已配对' : pairingView.label}
                  </span>
                </div>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 11.5, color: 'var(--qc-muted)', width: '100%', maxWidth: 360 }}>
                  Bridge 控制地址（仅允许 http://127.0.0.1、localhost 或 [::1]）
                  <input
                    type="text"
                    className="input"
                    data-testid="bridge-control-url-input"
                    value={controlUrlInput}
                    placeholder="http://127.0.0.1:3477"
                    onChange={(event) => { settingsInitializedRef.current = true; setControlUrlInput(event.target.value) }}
                    style={{ width: '100%', borderColor: 'var(--line-2, var(--qc-bd-sub))', background: 'var(--surface, var(--qc-s3))', color: 'var(--text, var(--qc-ink))' }}
                  />
                </label>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                  <button
                    type="button"
                    className="qc-btn qc-btn-primary"
                    data-testid="bridge-pair-start-btn"
                    disabled={bState.pairingBusy}
                    onClick={() => { void bridge.actions.startPairing(controlUrlInput || undefined) }}
                  >
                    {bState.pairingBusy ? '发起中…' : '发起配对'}
                  </button>
                  <button
                    type="button"
                    className="qc-btn"
                    data-testid="bridge-pair-check-btn"
                    disabled={!bState.pairing.pending || bState.pairing.checking}
                    onClick={() => { void bridge.actions.pollPairing() }}
                  >
                    {bState.pairing.checking ? '检查中…' : '检查配对状态'}
                  </button>
                  {manageUrl !== undefined && manageUrl !== '' && (
                    <a href={manageUrl} target="_blank" rel="noopener noreferrer" style={{ fontSize: 11.5, color: 'var(--qc-accent)' }}>
                      打开本机 Bridge 管理页 ↗
                    </a>
                  )}
                </div>
                {bState.pairing.code !== undefined && (
                  <div style={{ fontSize: 12, background: 'var(--qc-s3)', borderRadius: 8, padding: '8px 10px' }} data-testid="bridge-pair-code-box">
                    <div>配对验证码：<strong data-testid="bridge-pair-code" style={{ fontSize: 16, color: 'var(--qc-accent)', letterSpacing: 2 }}>{bState.pairing.code}</strong></div>
                    <div style={{ fontSize: 11, color: 'var(--qc-muted)', marginTop: 4 }}>
                      请求编号 requestId：<code>{bState.pairing.requestId ?? '—'}</code>
                      {bState.pairing.expiresAt !== undefined ? ` · 过期时间：${fmtIsoShort(bState.pairing.expiresAt)}` : ''}
                    </div>
                  </div>
                )}
                {bState.pairing.message !== undefined && (
                  <div style={{ fontSize: 11, color: 'var(--qc-muted)' }} data-testid="bridge-pair-message">{bState.pairing.message}</div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {bState.notice !== null && (
        <div style={{ fontSize: 11, color: 'var(--qc-accent)' }} data-testid="bridge-notice">{bState.notice}</div>
      )}

      {/* Dimmed quota metric area: stale/offline/AUTH_INVALID greyed out; values NEVER zeroed */}
      {showQuotas && (
      <div
        data-testid="qc-quota-area"
        data-dimmed={String(dimmed)}
        data-stale={String(vm?.stale ?? false)}
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
          opacity: dimmed ? 0.56 : 1,
          filter: dimmed ? 'grayscale(0.45)' : 'none',
          transition: 'opacity 0.16s ease, filter 0.16s ease',
        }}
      >
        {/* 1. Hero Channel Overview (original QuotaCenter hero markup & hierarchy) */}
        {heroGroup !== undefined && (
          <div className="qc-hero" data-testid="qc-hero-channel">
            <div className="qc-hero-top">
              <div className="qc-hero-name">
                {(() => {
                  const cg = channelGlyph(heroGroup.providerId ?? heroGroup.id, heroGroup.title)
                  return <span className="qc-glyph" style={{ background: cg.tone }}>{cg.glyph}</span>
                })()}
                <span>{heroGroup.title}</span>
                <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--qc-muted)' }}>
                  {allGroups.length > 1 ? `Bridge 概览 · 当前分组（共 ${allGroups.length} 组）` : '渠道概览'}
                </span>
              </div>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                {renderGlobalCheckinControl()}
                <button
                  type="button"
                  className="qc-btn"
                  data-testid="bridge-refresh-btn"
                  disabled={bState.refreshing || bState.fixture !== null}
                  title={bState.fixture !== null ? '本地回放中，退出回放后可刷新 Bridge 实时快照' : '手动触发服务端受冷却保护的实时刷新'}
                  onClick={() => { void center.refreshAll(true) }}
                >
                  {bState.refreshing ? '刷新中…' : '刷新额度'}
                </button>
              </div>
            </div>

            {heroCredits.knownCount > 0 ? (
              <>
                <div className="qc-hero-figure">
                  <span className="qc-hero-rem">{fmtNum(heroCredits.remaining)}</span>
                  <span className="qc-hero-tot">{heroCredits.percent !== null ? ' 积分' : ' 积分（已知剩余合计）'}</span>
                  {heroCredits.percent !== null && (
                    <span className="qc-hero-pct" data-tone={pctTone(heroCredits.percent)}>
                      剩余 {Math.round(heroCredits.percent)}%
                    </span>
                  )}
                </div>
                <div className="qc-hero-meta">
                  {heroCredits.expiringSoon > 0 && (
                    <span className="is-warn">临期积分：{fmtNum(heroCredits.expiringSoon)}</span>
                  )}
                  {heroCredits.permanent > 0 && <span>永久积分：{fmtNum(heroCredits.permanent)}</span>}
                  {heroCredits.unknownExpiry > 0 && <span>到期未知：{fmtNum(heroCredits.unknownExpiry)}</span>}
                  {heroCredits.unknownCount > 0 && <span>未计入未知指标：{heroCredits.unknownCount} 项</span>}
                  <span>刷新于 {fmtIsoShort(effective?.source.fetchedAt ?? effective?.generatedAt)}</span>
                </div>
                {heroTokens.count > 0 && (
                  <div className="qc-hero-unit" data-testid="qc-hero-tokens">
                    Token 资源：剩余 <strong>{formatMetricAmount(heroTokens.remaining, 'tokens')}</strong>
                    {heroTokens.percent !== null && ' · 按已知上限计'} · 独立计量，不参与积分汇总
                    {heroTokens.includesEstimate ? ' · 含估算' : ''}
                  </div>
                )}
                {heroRequests.count > 0 && (
                  <div className="qc-hero-unit">
                    请求次数：剩余 <strong>{formatMetricAmount(heroRequests.remaining, 'requests')}</strong>
                    {' · 独立计量，不参与积分汇总'}
                  </div>
                )}
                {heroOtherGroups.map(([label, list]) => {
                  const s = summarizeUnitMetrics(list, 'other')
                  return (
                    <div key={label} className="qc-hero-unit">
                      {label}：剩余 <strong>{formatMetricAmount(s.remaining, 'other')}</strong>
                      {' · 独立计量，不参与积分汇总'}
                    </div>
                  )
                })}
              </>
            ) : heroTokens.knownCount > 0 ? (
              <>
                <div className="qc-hero-figure">
                  <span className="qc-hero-rem">{formatMetricAmount(heroTokens.remaining, 'tokens')}</span>
                  <span className="qc-hero-tot">tok</span>
                  {heroTokens.percent !== null && (
                    <span className="qc-hero-pct" data-tone={pctTone(heroTokens.percent)}>
                      剩余 {Math.round(heroTokens.percent)}%
                    </span>
                  )}
                </div>
                <div className="qc-hero-meta">
                  {heroTokens.includesEstimate && <span>含估算 Token 资源，独立计量</span>}
                  <span>刷新于 {fmtIsoShort(effective?.source.fetchedAt ?? effective?.generatedAt)}</span>
                </div>
              </>
            ) : heroRequests.knownCount > 0 ? (
              <>
                <div className="qc-hero-figure" data-testid="qc-hero-requests">
                  <span className="qc-hero-rem">{formatMetricAmount(heroRequests.remaining, 'requests')}</span>
                  <span className="qc-hero-tot">{heroRequests.percent !== null ? ' 次' : ' 次（已知剩余合计）'}</span>
                  {heroRequests.percent !== null && (
                    <span className="qc-hero-pct" data-tone={pctTone(heroRequests.percent)}>
                      剩余 {Math.round(heroRequests.percent)}%
                    </span>
                  )}
                </div>
                <div className="qc-hero-meta">
                  <span>请求次数独立计量，不参与积分汇总</span>
                  <span>刷新于 {fmtIsoShort(effective?.source.fetchedAt ?? effective?.generatedAt)}</span>
                </div>
              </>
            ) : heroOtherGroups.some(([, list]) => summarizeUnitMetrics(list, 'other').knownCount > 0) ? (
              <>
                {heroOtherGroups.map(([label, list]) => {
                  const s = summarizeUnitMetrics(list, 'other')
                  if (s.knownCount <= 0) return null
                  return (
                    <div key={label}>
                      <div className="qc-hero-figure" data-testid="qc-hero-other">
                        <span className="qc-hero-rem">{formatMetricAmount(s.remaining, 'other')}</span>
                        <span className="qc-hero-tot"> {label}{s.percent !== null ? '' : '（已知剩余合计）'}</span>
                        {s.percent !== null && (
                          <span className="qc-hero-pct" data-tone={pctTone(s.percent)}>
                            剩余 {Math.round(s.percent)}%
                          </span>
                        )}
                      </div>
                    </div>
                  )
                })}
                <div className="qc-hero-meta">
                  <span>其他单位独立计量，不参与积分汇总</span>
                  <span>刷新于 {fmtIsoShort(effective?.source.fetchedAt ?? effective?.generatedAt)}</span>
                </div>
              </>
            ) : (
              <div className="qc-hero-meta" data-testid="qc-hero-unknown">
                当前分组暂无可量化读数（未知指标均显示「未知」，不以 0 填充） · 刷新于 {fmtIsoShort(effective?.source.fetchedAt ?? effective?.generatedAt)}
              </div>
            )}
          </div>
        )}

        {showQuotas && vm !== null && heroGroup === undefined && (
          <div className="qc-hero" data-testid="qc-hero-empty">
            <span style={{ fontSize: 12, color: 'var(--qc-muted)' }}>快照中暂无额度分组；可在上方设置中切换回放或检查 Bridge 数据源。</span>
          </div>
        )}

        {showQuotas && vm === null && (
          <div className="qc-hero" data-testid="qc-bridge-empty-state" style={{ padding: '8px 10px', gap: 5, borderRadius: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <strong style={{ fontSize: 12 }}>
                {pairingView.paired ? '暂无 Bridge 额度快照' : pairingView.label}
              </strong>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                {bState.fixture === null && !pairingView.paired && !settingsOpen && (
                  <button
                    type="button"
                    className="qc-btn"
                    data-testid="bridge-empty-open-pairing-btn"
                    onClick={() => { settingsInitializedRef.current = true; setSettingsOpen(true) }}
                  >
                    去配对
                  </button>
                )}
                <button
                  type="button"
                  className="qc-btn qc-btn-primary"
                  data-testid="bridge-empty-refresh-btn"
                  disabled={bState.refreshing || bState.loading || (!pairingView.paired && bState.fixture === null)}
                  title={!pairingView.paired && bState.fixture === null ? '请先完成 Bridge 配对后再刷新额度' : '读取本机 Bridge 快照'}
                  onClick={() => { void bridge.actions.refresh(true) }}
                >
                  {bState.refreshing || bState.loading ? '刷新中…' : '刷新额度'}
                </button>
              </div>
            </div>
            <span style={{ fontSize: 11, color: 'var(--qc-muted)' }}>
              {bState.loading
                ? '正在读取本机 Bridge 快照…'
                : bState.fixture !== null
                  ? '回放快照暂无分组读数；可在「连接与设置」切换回放或读取实时 Bridge。'
                  : pairingView.paired
                    ? '点击「刷新额度」读取本机 Bridge 快照；也可在「连接与设置」回放本地夹具。'
                    : pairingView.label === 'Bridge 未连接'
                      ? '本机 Bridge 未连接；请在上方「连接与设置」检查回环地址，或回放本地夹具。'
                      : '请先在上方「连接与设置」完成配对，配对后再点击「刷新额度」。'}
            </span>
            {mergeBridgeErrorIntoEmpty && bState.errorCode !== null && bState.errorCode !== 'UPSTREAM_PARTIAL' && (
              <span
                data-testid="bridge-empty-error"
                data-code={bState.errorCode}
                style={{ fontSize: 11, color: isBridgePairingRejected(bState.errorCode, bState.errorStatus) ? 'var(--qc-warn)' : 'var(--qc-bad)' }}
              >
                {isBridgePairingRejected(bState.errorCode, bState.errorStatus)
                  ? 'Bridge 未接受当前配对凭据（需重新配对），请在「连接与设置」发起配对。'
                  : (bState.errorMessage ?? bState.errorCode)}
              </span>
            )}
          </div>
        )}

        {/* 2. Quotas View Switcher & Filters (original layout) */}
        {showQuotas && vm !== null && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="qc-section-head">
              <div className="qc-seg" role="tablist" aria-label="额度视图模式">
                <button
                  type="button"
                  className="qc-seg-btn"
                  data-active={viewMode === 'expiry' ? 'true' : 'false'}
                  onClick={() => { setViewMode('expiry') }}
                >
                  临期优先 ({filteredExpiry.length})
                </button>
                <button
                  type="button"
                  className="qc-seg-btn"
                  data-active={viewMode === 'channels' ? 'true' : 'false'}
                  onClick={() => { setViewMode('channels') }}
                >
                  渠道明细 ({filteredGroups.length})
                </button>
              </div>

              {!isPop && (
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <input
                    type="search"
                    className="mp-input"
                    placeholder="搜索账号 / 分组 / 指标"
                    value={query}
                    onChange={(e) => { setQuery(e.target.value) }}
                    style={{ width: 160 }}
                  />
                  <select
                    className="mp-select"
                    value={providerFilter}
                    onChange={(e) => { setProviderFilter(e.target.value) }}
                  >
                    <option value="all">全部渠道 ({allGroups.length})</option>
                    {allGroups.map((g) => (
                      <option key={groupKey(g)} value={groupKey(g)}>{g.title}</option>
                    ))}
                  </select>
                  {viewMode === 'channels' && (
                    <>
                      <button
                        type="button"
                        className="qc-btn"
                        data-testid="qc-expand-all-btn"
                        onClick={() => {
                          setExpansionTouched(true)
                          setExpandedChannels(new Set(filteredGroups.map((g) => groupKey(g))))
                        }}
                      >
                        展开全部
                      </button>
                      <button
                        type="button"
                        className="qc-btn"
                        onClick={() => {
                          setExpansionTouched(true)
                          setExpandedChannels(new Set())
                        }}
                      >
                        全部折叠
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Per-unit bar & summary (strict unit separation, original classes) */}
            {viewMode === 'expiry' && (
              <div className="qc-unit-bar" data-testid="qc-unit-bar">
                <div className="qc-unit-tabs" role="tablist" aria-label="计量单位">
                  {unitTabs.map((tab) => (
                    <button
                      key={tab.kind}
                      type="button"
                      className="qc-unit-tab"
                      data-active={unitView === tab.kind ? 'true' : 'false'}
                      data-testid={`qc-unit-tab-${tab.kind}`}
                      onClick={() => { setUnitView(tab.kind) }}
                    >
                      {tab.label} ({tab.count})
                    </button>
                  ))}
                </div>
                <div className="qc-unit-summary" data-testid="qc-unit-summary">
                  {selectedUnitSummary.count === 0 ? (
                    <span>当前「{selectedUnitLabel}」下暂无指标</span>
                  ) : (
                    <span>
                      {selectedUnitLabel}：剩余 <strong>{formatMetricAmount(selectedUnitSummary.remaining, unitView === 'other' ? 'other' : unitView)}</strong>
                      {selectedUnitSummary.percent !== null && `（${Math.round(selectedUnitSummary.percent)}%）`}
                      {selectedUnitSummary.unknownCount > 0 && ` · 未知 ${selectedUnitSummary.unknownCount} 项未计入合计`}
                      {unitView !== 'credits' && ' · 独立计量，不参与积分汇总'}
                    </span>
                  )}
                </div>
              </div>
            )}

            {/* 3A. Expiry-first flat list using original .qc-exp-list / .qc-exp-row */}
            {viewMode === 'expiry' && (
              <div className="qc-exp-list" data-testid="qc-expiry-list">
                {visibleExpiry.length === 0 ? (
                  <div style={{ padding: '14px 13px', fontSize: 11.5, color: 'var(--qc-muted)' }} data-testid="qc-expiry-empty">
                    该单位维度下暂无匹配指标
                  </div>
                ) : visibleExpiry.map(({ group, metric }) => {
                  const limit = metric.bar?.limit ?? null
                  const hasLimit = limit !== null && Number.isFinite(limit) && limit > 0
                  const barInfo = metricBarPercent(metric)
                  return (
                    <div
                      key={`${group.id}:${metric.id}`}
                      className="qc-exp-row"
                      data-testid="qc-metric-row"
                      data-metric-id={metric.id}
                      data-group-id={group.id}
                      data-unit={metric.unit}
                    >
                      <div className="qc-exp-left">
                        <div className="qc-exp-ch">
                          {(() => {
                            const cg = channelGlyph(group.providerId ?? group.id, group.title)
                            return <span className="qc-glyph qc-glyph-sm" style={{ background: cg.tone }}>{cg.glyph}</span>
                          })()}
                          <span>{group.title}</span>
                        </div>
                        <div className="qc-exp-main" style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span>{metric.label}</span>
                          <span className="qc-unit-tag" data-unit={metric.unit}>{metricUnitLabel(metric)}</span>
                        </div>
                        {(hasLimit || (metric.expiresAt !== undefined && metric.expiresAt !== null && metric.expiresAt !== '')) && (
                          <div style={{ fontSize: 11, color: 'var(--qc-muted)', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            {hasLimit && <span>上限 {formatMetricAmount(limit, metric.unit)}</span>}
                            {metric.expiresAt !== undefined && metric.expiresAt !== null && metric.expiresAt !== '' && (
                              <span>到期 {fmtIsoShort(metric.expiresAt)}</span>
                            )}
                          </div>
                        )}
                        {barInfo !== null && (
                          <div data-testid="qc-metric-bar" style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 3 }}>
                            <div
                              role="progressbar"
                              aria-label={`${metric.label} 剩余比例`}
                              aria-valuemin={0}
                              aria-valuemax={100}
                              aria-valuenow={Math.round(barInfo.percent)}
                              style={{ width: 160, maxWidth: '100%', height: 5, borderRadius: 999, background: 'var(--qc-s3)', overflow: 'hidden' }}
                            >
                              <div
                                style={{
                                  width: `${barInfo.percent}%`,
                                  height: '100%',
                                  borderRadius: 999,
                                  background: barFillColor(barInfo.percent),
                                }}
                              />
                            </div>
                            <span style={{ fontSize: 10.5, color: 'var(--qc-muted)' }}>{barInfo.percentText}</span>
                          </div>
                        )}
                      </div>
                      <div className="qc-exp-right" style={{ flexDirection: 'column', alignItems: 'flex-end', gap: 3 }}>
                        <div style={{ fontSize: 11.5 }}>
                          剩余 <strong data-testid="qc-metric-value" style={{ fontSize: 14, color: metric.value === null ? 'var(--qc-dim)' : 'var(--qc-ink)' }}>{formatMetricAmount(metric.value, metric.unit)}</strong>
                        </div>
                        {renderTags(metric)}
                      </div>
                    </div>
                  )
                })}
                {isPop && filteredExpiry.length > visibleExpiry.length && (
                  <div style={{ padding: '8px 13px', fontSize: 10.5, color: 'var(--qc-muted)', textAlign: 'center' }}>
                    仅显示前 {visibleExpiry.length} 项，共 {filteredExpiry.length} 项 · 完整列表请打开额度中心大窗口
                  </div>
                )}
              </div>
            )}

            {/* 3B. Channel / group detail tree using original .qc-ch-list / .qc-ch / .qc-pkg-list */}
            {viewMode === 'channels' && (
              <div className="qc-ch-list" data-testid="qc-channel-tree">
                {filteredGroups.length === 0 ? (
                  <div className="qc-hero" style={{ fontSize: 11.5, color: 'var(--qc-muted)' }}>无匹配渠道分组</div>
                ) : filteredGroups.map((group, index) => {
                  const key = groupKey(group)
                  const isOpen = isGroupExpanded(group, index)
                  const cg = channelGlyph(group.providerId ?? group.id, group.title)
                  const gCredits = summarizeUnitMetrics(group.metrics, 'credits')
                  const gTokens = summarizeUnitMetrics(group.metrics, 'tokens')
                  const gRequests = summarizeUnitMetrics(group.metrics, 'requests')
                  return (
                    <div
                      key={key}
                      className="qc-ch"
                      data-testid="qc-bridge-group"
                      data-group-id={group.id}
                      data-status={group.status}
                    >
                      <div
                        className="qc-ch-head"
                        role="button"
                        tabIndex={0}
                        aria-expanded={isOpen}
                        data-testid="qc-bridge-group-head"
                        onClick={() => { toggleChannel(key) }}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') toggleChannel(key) }}
                      >
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span style={{ color: 'var(--qc-dim)', fontSize: 11 }}>{isOpen ? '▾' : '▸'}</span>
                          <span className="qc-glyph" style={{ background: cg.tone }}>{cg.glyph}</span>
                          <strong style={{ fontSize: 13 }}>{group.title}</strong>
                          {group.status !== 'ok' && (
                            <span className="qc-exp-tag" data-urgency={group.status === 'error' ? 'today' : 'soon'} style={badgeStyle(group.status === 'error' ? 'bad' : 'warn')}>
                              {groupStatusText(group.status)}
                            </span>
                          )}
                          {group.accounts.length > 0 && (
                            <span style={{ fontSize: 11, color: 'var(--qc-muted)' }}>{group.accounts.length} 账号</span>
                          )}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--qc-muted)', display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                          {gCredits.count > 0 && <span>积分 剩 {formatMetricAmount(gCredits.remaining, 'credits')}</span>}
                          {gTokens.count > 0 && <span>Token 剩 {formatMetricAmount(gTokens.remaining, 'tokens')}</span>}
                          {gRequests.count > 0 && <span>次数 剩 {formatMetricAmount(gRequests.remaining, 'requests')}</span>}
                        </div>
                      </div>

                      {isOpen && (
                        <div className="qc-ch-body">
                          {/* Account-level summary (unit-separated account totals, no repeated per-account global checkin buttons) */}
                          {(gCredits.knownCount > 0 || gTokens.knownCount > 0) && (
                            <div style={{ padding: '7px 14px 0', fontSize: 11, color: 'var(--qc-muted)' }}>
                              {gCredits.knownCount > 0 && <span style={{ marginRight: 12 }}>账号总积分（已知合计）：{fmtNum(gCredits.remaining)}</span>}
                              {gTokens.knownCount > 0 && <span>账号总 Token（已知合计）：{formatMetricAmount(gTokens.remaining, 'tokens')}</span>}
                            </div>
                          )}

                          {/* Group UPSTREAM_PARTIAL detail shown once inside the group (errorCode visible) */}
                          {(group.errorCode !== null || group.detail !== null) && (
                            <div
                              style={{
                                margin: '8px 14px 0',
                                padding: '6px 9px',
                                borderRadius: 7,
                                fontSize: 11,
                                color: group.errorCode === 'UPSTREAM_PARTIAL' || group.status === 'warn' ? 'var(--qc-warn)' : 'var(--qc-muted)',
                                background: 'var(--qc-s2)',
                              }}
                              data-testid="qc-group-detail"
                              data-error-code={group.errorCode}
                            >
                              {group.errorCode !== null && group.errorCode !== 'UPSTREAM_PARTIAL' && <strong>{group.errorCode} · </strong>}
                              {group.detail ?? (group.errorCode === 'UPSTREAM_PARTIAL' ? '部分上游数据读取失败，缺失指标已标为未知' : groupStatusText(group.status))}
                            </div>
                          )}

                          {/* Metrics inside group (no metric-value bar duplication, bar only when limit valid) */}
                          <div className="qc-pkg-list" style={{ marginTop: 8 }}>
                            {group.metrics.length === 0 ? (
                              <div style={{ fontSize: 11, color: 'var(--qc-dim)', padding: '4px 0' }}>该分组暂无可展示指标</div>
                            ) : group.metrics.map((metric) => {
                              const limit = metric.bar?.limit ?? null
                              const hasLimit = limit !== null && Number.isFinite(limit) && limit > 0
                              const barInfo = metricBarPercent(metric)
                              return (
                                <div
                                  key={metric.id}
                                  className="qc-pkg-row"
                                  data-testid="qc-metric-row"
                                  data-metric-id={metric.id}
                                  data-group-id={group.id}
                                  data-unit={metric.unit}
                                >
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
                                    <span>{metric.label}</span>
                                    <span className="qc-unit-tag" data-unit={metric.unit}>{metricUnitLabel(metric)}</span>
                                  </div>
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                                    <span>
                                      剩余 <strong data-testid="qc-metric-value" style={{ color: metric.value === null ? 'var(--qc-dim)' : 'var(--qc-ink)' }}>{formatMetricAmount(metric.value, metric.unit)}</strong>
                                      {hasLimit && ` / 上限 ${formatMetricAmount(limit, metric.unit)}`}
                                    </span>
                                    {metric.expiresAt !== undefined && metric.expiresAt !== null && metric.expiresAt !== '' && (
                                      <span style={{ fontSize: 10.5, color: 'var(--qc-dim)' }}>到期 {fmtIsoShort(metric.expiresAt)}</span>
                                    )}
                                  </div>
                                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end' }}>
                                    {renderTags(metric)}
                                  </div>
                                  {barInfo !== null && (
                                    <div style={{ gridColumn: '1 / -1' }} data-testid="qc-metric-bar">
                                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                        <div
                                          role="progressbar"
                                          aria-label={`${metric.label} 剩余比例`}
                                          aria-valuemin={0}
                                          aria-valuemax={100}
                                          aria-valuenow={Math.round(barInfo.percent)}
                                          style={{ flex: 1, height: 5, borderRadius: 999, background: 'var(--qc-s1)', overflow: 'hidden' }}
                                        >
                                          <div
                                            style={{
                                              width: `${barInfo.percent}%`,
                                              height: '100%',
                                              borderRadius: 999,
                                              background: barFillColor(barInfo.percent),
                                            }}
                                          />
                                        </div>
                                        <span style={{ fontSize: 10.5, color: 'var(--qc-muted)' }}>{barInfo.percentText}</span>
                                      </div>
                                    </div>
                                  )}
                                </div>
                              )
                            })}
                          </div>

                          {/* Accounts: privacy-masked label + checkinState tri-state */}
                          {group.accounts.length > 0 && (
                            <div data-testid="qc-group-accounts" style={{ padding: '4px 0 6px' }}>
                              {group.accounts.map((acc) => (
                                <div
                                  key={acc.id}
                                  className="qc-acct-head"
                                  data-testid="qc-bridge-account"
                                  data-checkin-state={acc.checkinState}
                                >
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{displaySensitive(acc.label, privacyRevealed)}</span>
                                  </div>
                                  <span
                                    className="qc-unit-tag"
                                    data-checkin-state={acc.checkinState}
                                    style={{ color: checkinStateColor(acc.checkinState) }}
                                  >
                                    {checkinStateText(acc.checkinState)}
                                  </span>
                                </div>
                              ))}
                            </div>
                          )}

                          {/* Group actions (disabledReason / cooldownUntil / checkinState) */}
                          {group.actions.length > 0 && (
                            <div style={{ padding: '6px 14px 10px 34px' }}>
                              {renderActionRow(group.actions)}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}

            {/* Expiry view companion strip: check-in tri-state accounts & non-refresh actions (compact, not big cards) */}
            {viewMode === 'expiry' && actionSummaryGroups.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }} data-testid="qc-action-summary-section">
                {actionSummaryGroups.map((group) => {
                  const checkinActions = group.actions.filter((a) => a.id !== 'refresh')
                  const hasAccounts = group.accounts.length > 0
                  if (checkinActions.length === 0 && !hasAccounts) return null
                  return (
                    <div key={group.id} className="qc-hero" style={{ padding: '9px 12px', gap: 6 }} data-testid="qc-group-checkin-block" data-group-id={group.id}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 11.5, fontWeight: 600 }}>{group.title} · 签到与分组状态</span>
                        {group.detail !== null && group.errorCode === 'UPSTREAM_PARTIAL' && (
                          <span data-testid="qc-group-inline-partial" style={{ fontSize: 10.5, color: 'var(--qc-warn)' }}>
                            {group.errorCode}：{group.detail}
                          </span>
                        )}
                      </div>
                      {group.accounts.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 14px', fontSize: 11.5 }} data-testid="qc-group-accounts-inline">
                          {group.accounts.map((acc) => (
                            <span key={acc.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }} data-testid="qc-bridge-account" data-checkin-state={acc.checkinState}>
                              <span style={{ color: 'var(--qc-muted)' }}>{displaySensitive(acc.label, privacyRevealed)}</span>
                              <span className="qc-unit-tag" data-checkin-state={acc.checkinState} style={{ color: checkinStateColor(acc.checkinState) }}>
                                {checkinStateText(acc.checkinState)}
                              </span>
                            </span>
                          ))}
                        </div>
                      )}
                      {checkinActions.length > 0 && renderActionRow(checkinActions)}
                    </div>
                  )
                })}
              </div>
            )}

            </div>
          )}
        </div>
        )}

        {/* Global check-in cooldown / result line (outside dimmed `qc-quota-area`, never greyed out on stale/offline) */}
        {(bState.checkinCooldownUntil !== null || bState.checkinNotice !== null || bState.lastCheckinResult !== null) && (
          <div style={{ fontSize: 11, color: 'var(--qc-muted)', display: 'flex', flexDirection: 'column', gap: 2 }} data-testid="bridge-checkin-footer">
            {bState.checkinCooldownUntil !== null && (
              <div style={{ color: 'var(--qc-warn)' }} data-testid="bridge-checkin-cooldown">
                下次可签到时间（cooldownUntil）：{bState.checkinCooldownUntil}
              </div>
            )}
            {bState.checkinNotice !== null && <div>{bState.checkinNotice}</div>}
            {bState.lastCheckinResult !== null && (
              <div
                data-testid="bridge-checkin-result"
                data-ok={String(bState.lastCheckinResult.ok)}
                style={{ color: bState.lastCheckinResult.ok ? 'var(--qc-ok)' : 'var(--qc-bad)' }}
              >
                {bState.lastCheckinResult.text}
              </div>
            )}
          </div>
        )}

      {/* 3. Unified Magpie Usage Statistics Center (original block kept verbatim) */}
      {showUsage && (
        <div className="qc-usage-box" data-testid="qc-usage-center">
          <div className="qc-section-head">
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <span className="qc-section-title">Magpie 用量统计</span>
              {center.loadingUsage && <span style={{ fontSize: 10.5, color: 'var(--qc-dim)' }}>同步中…</span>}
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <div className="qc-seg" role="tablist" aria-label="用量周期">
                {(['today', '7d', '30d'] as const satisfies readonly QuotaUsagePeriod[]).map((p) => (
                  <button
                    key={p}
                    type="button"
                    className="qc-seg-btn"
                    data-active={center.usagePeriod === p ? 'true' : 'false'}
                    onClick={() => { center.setUsagePeriod(p) }}
                  >
                    {p === 'today' ? '今天' : p === '7d' ? '近 7 天' : '近 30 天'}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="qc-btn"
                aria-expanded={usageExpanded}
                onClick={() => { setUsageExpanded((v) => !v) }}
              >
                {usageExpanded ? '收起明细' : '展开明细'}
              </button>
            </div>
          </div>

          <div className="qc-kpi-grid">
            <div className="qc-kpi">
              <span className="qc-kpi-k">今天 Token</span>
              <span className="qc-kpi-v">{todayTokens !== null ? fmtTokens(todayTokens) : '—'}</span>
              <span className="qc-kpi-sub">{center.todayUsage ? `${center.todayUsage.calls} 次调用` : '等待同步'}</span>
            </div>
            <div className="qc-kpi">
              <span className="qc-kpi-k">近 7 天 Token</span>
              <span className="qc-kpi-v">{weekTokens !== null ? fmtTokens(weekTokens) : '—'}</span>
              <span className="qc-kpi-sub">{center.weekUsage ? `${center.weekUsage.calls} 次调用` : '等待同步'}</span>
            </div>
            <div className="qc-kpi">
              <span className="qc-kpi-k">预估费用 ({center.usagePeriod})</span>
              <span className="qc-kpi-v">{activeUsage ? `$${activeUsage.cost.toFixed(2)}` : '—'}</span>
              <span className="qc-kpi-sub">{activeUsage ? `${activeUsage.calls} 次 · 失败 ${activeUsage.errors}` : '估算值'}</span>
            </div>
            <div className="qc-kpi">
              <span className="qc-kpi-k">缓存命中率</span>
              <span className="qc-kpi-v">{metrics?.cacheHitRate != null ? `${metrics.cacheHitRate.toFixed(1)}%` : '不可用'}</span>
              <span className="qc-kpi-sub">{activeUsage ? `读 ${fmtTokens(activeUsage.cacheRead)}` : '—'}</span>
            </div>
            <div className="qc-kpi">
              <span className="qc-kpi-k">平均生成速度</span>
              <span className="qc-kpi-v">{metrics?.avgDecodeTokPerSec != null ? `${metrics.avgDecodeTokPerSec.toFixed(1)} tok/s` : '不可用'}</span>
              <span className="qc-kpi-sub">
                {metrics?.avgTtftMs != null ? `首字 ${(metrics.avgTtftMs / 1000).toFixed(2)}s` : 'Magpie 解码口径'}
              </span>
            </div>
            <div className="qc-kpi">
              <span className="qc-kpi-k">输入 / 输出</span>
              <span className="qc-kpi-v">{activeUsage ? `${fmtTokens(activeUsage.input)} / ${fmtTokens(activeUsage.output)}` : '—'}</span>
              <span className="qc-kpi-sub">{activeUsage ? `写缓存 ${fmtTokens(activeUsage.cacheWrite)}` : '—'}</span>
            </div>
          </div>

          <div style={{ fontSize: 10.5, color: 'var(--qc-dim)' }}>
            当前会话 / 近 24 小时独立窗口：不可用（Magpie 0.1.5685 仅提供 today / 7d / 30d 真实统计，不从本地账本伪造）
          </div>

          {usageExpanded && activeUsage !== undefined && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingTop: 4 }} data-testid="qc-usage-details">
              {/* 1. Daily / Hourly Token Trend */}
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4, fontSize: 11.5 }}>
                  <strong>{activeUsage.bucket === 'hour' ? '今日分时 Token 消耗' : '每日 Token 消耗'}</strong>
                  <span style={{ fontSize: 10.5, color: 'var(--qc-dim)' }}>输入 · 输出 · 缓存读 · 缓存写</span>
                </div>
                {series.length === 0 ? (
                  <div style={{ fontSize: 11, color: 'var(--qc-dim)' }}>暂无趋势分桶数据（需 Bridge 加载新版 protocol.mjs）。</div>
                ) : (
                  <div className="qc-chart">
                    {series.map((pt, idx) => {
                      const total = pt.input + pt.output + pt.cacheRead + pt.cacheWrite
                      const hPct = Math.max(3, Math.round((total / maxSeriesTotal) * 100))
                      const denom = Math.max(1, total)
                      return (
                        <div
                          key={`${pt.label}-${idx}`}
                          className="qc-bar-col"
                          title={`${pt.label}: 总 ${fmtTokens(total)}（输入 ${fmtTokens(pt.input)} / 输出 ${fmtTokens(pt.output)} / 缓存读 ${fmtTokens(pt.cacheRead)} / 缓存写 ${fmtTokens(pt.cacheWrite)}）· ${pt.calls} 次 · $${pt.cost.toFixed(2)}`}
                        >
                          <div className="qc-bar-stack" style={{ height: `${total > 0 ? hPct : 2}%` }}>
                            {pt.input > 0 && <div className="qc-bar-in" style={{ height: `${(pt.input / denom) * 100}%` }} />}
                            {pt.output > 0 && <div className="qc-bar-out" style={{ height: `${(pt.output / denom) * 100}%` }} />}
                            {pt.cacheRead > 0 && <div className="qc-bar-cr" style={{ height: `${(pt.cacheRead / denom) * 100}%` }} />}
                            {pt.cacheWrite > 0 && <div className="qc-bar-cw" style={{ height: `${(pt.cacheWrite / denom) * 100}%` }} />}
                          </div>
                          <span className="qc-bar-lbl">{pt.label}</span>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              {/* 2. Model Usage & Provider Usage Rankings */}
              <div className="qc-rank-grid">
                <div className="qc-rank-card">
                  <strong style={{ fontSize: 11.5 }}>模型用量排行（按总 Token）</strong>
                  {sortedModels.length === 0 ? (
                    <span style={{ fontSize: 11, color: 'var(--qc-dim)' }}>当前周期暂无模型用量明细</span>
                  ) : (
                    sortedModels.slice(0, isPop ? 6 : 12).map((m) => {
                      const tot = m.input + m.output + m.cacheRead + m.cacheWrite
                      return (
                        <div key={m.id} className="qc-rank-row">
                          <span className="qc-rank-name mono" title={m.id}>{m.model || m.id}</span>
                          <span className="qc-rank-nums">
                            {fmtTokens(tot)} · {m.calls}次 · ${m.cost.toFixed(2)}
                          </span>
                        </div>
                      )
                    })
                  )}
                </div>

                <div className="qc-rank-card">
                  <strong style={{ fontSize: 11.5 }}>供应商用量分布</strong>
                  {sortedProviders.length === 0 ? (
                    <span style={{ fontSize: 11, color: 'var(--qc-dim)' }}>当前周期暂无供应商用量明细</span>
                  ) : (
                    sortedProviders.slice(0, isPop ? 6 : 12).map((p) => {
                      const tot = p.input + p.output + p.cacheRead + p.cacheWrite
                      return (
                        <div key={p.id} className="qc-rank-row">
                          <span className="qc-rank-name" title={p.id}>{p.name || p.id}</span>
                          <span className="qc-rank-nums">
                            {fmtTokens(tot)} · {p.calls}次 · ${p.cost.toFixed(2)}
                          </span>
                        </div>
                      )
                    })
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </>
  )

  if (!isPop) {
    return (
      <div className="qc-root qc-fullscreen" data-testid="qc-fullscreen">
        {bodyContent}
      </div>
    )
  }

  return (
    <div className="qc-root qc-popover" data-testid="qc-popover">
      <div className="qc-pop-head">
        <div className="qc-pop-title">
          <span>XDPool × Magpie mode</span>
        </div>
        <div className="qc-pop-tools">
          <button
            type="button"
            className="qc-btn"
            disabled={switchingMode}
            title="退出 Magpie 模式并切回 Local 模式（不关闭 Magpie 程序，保留配对与本地配置）"
            onClick={() => { setConfirmLocal(true) }}
          >
            切至 Local
          </button>
          {onTogglePrivacy !== undefined && (
            <button
              type="button"
              className="qc-btn"
              title="切换账号标识脱敏显示"
              onClick={onTogglePrivacy}
            >
              {privacyRevealed ? '已显明文' : '已脱敏'}
            </button>
          )}
          <button
            type="button"
            className="qc-btn qc-btn-icon"
            title="实时刷新"
            aria-label="实时刷新"
            disabled={center.loadingQuotas || bState.fixture !== null}
            onClick={() => { void center.refreshAll(true) }}
          >
            ↻
          </button>
          {onClose !== undefined && (
            <button
              type="button"
              className="qc-btn qc-btn-icon"
              aria-label="关闭"
              onClick={onClose}
            >
              ×
            </button>
          )}
        </div>
      </div>

      <div className="qc-pop-body">
        {bodyContent}
      </div>

      <div className="qc-pop-foot">
        <span>更新于 {fmtClock(center.lastUpdatedAt)}</span>
        {footerBridgeUrl !== undefined ? (
          <a
            className="dsm-xdpool-dotpanel-link"
            href={footerBridgeUrl}
            target="_blank"
            rel="noopener noreferrer"
            title={`打开本机 XDPool Bridge (${footerBridgeUrl})`}
          >
            XDPool Bridge ↗
          </a>
        ) : (
          <span>Bridge 未就绪</span>
        )}
      </div>
    </div>
  )
}
