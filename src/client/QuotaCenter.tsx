/**
 * Unified XDPool Quota Center component.
 *
 * Renders the EXACT same data, expiry-first sorting, manual check-in actions,
 * and Magpie Usage Statistics Center in two responsive layouts:
 *   - `variant="popover"`: compact scrollable small window from the bottom dock
 *   - `variant="fullscreen"`: spacious multi-column large screen in the main panel
 */
import { useMemo, useState, type ReactElement } from 'react'
import {
  channelGlyph,
  classifyExpiry,
  computeUsageMetrics,
  sortPackagesByExpiry,
  summarizeChannels,
  supportsMagpieCheckin,
  type ChannelQuotaSummary,
  type ResourceUnitKind,
} from './quota-aggregate.ts'
import { displaySensitive } from './privacy-mask.ts'
import { switchRunMode, type ModeSettingsScope } from './mode-switch.ts'
import type { CheckinStatus, QuotaUsagePeriod, useQuotaCenter } from './useQuotaCenter.ts'
import { BridgeQuotaPanel } from './BridgeQuotaPanel.tsx'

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

export function QuotaCenter({
  variant,
  center,
  privacyRevealed,
  onTogglePrivacy,
  bridgeUrl,
  settingsScope,
  onModeSwitched,
  onClose,
  section = 'all',
}: QuotaCenterProps): ReactElement {
  const isPop = variant === 'popover'
  const [viewMode, setViewMode] = useState<'expiry' | 'channels'>('expiry')
  const [unitView, setUnitView] = useState<ResourceUnitKind>('credits')
  const [query, setQuery] = useState('')
  const [providerFilter, setProviderFilter] = useState('all')
  const [expandedChannels, setExpandedChannels] = useState<Set<string>>(() =>
    new Set(center.dockChannel ? [center.dockChannel.provider] : []),
  )
  const [expandedAccounts, setExpandedAccounts] = useState<Set<string>>(() => new Set())
  const [usageExpanded, setUsageExpanded] = useState(!isPop)
  const [confirmLocal, setConfirmLocal] = useState(false)
  const [switchingMode, setSwitchingMode] = useState(false)
  const [modeErr, setModeErr] = useState<string | undefined>(undefined)

  const filteredChannels = useMemo(() => {
    const q = query.trim().toLowerCase()
    return center.channels.filter((ch) => {
      if (providerFilter !== 'all' && ch.provider !== providerFilter) return false
      if (q === '') return true
      if (`${ch.name} ${ch.provider}`.toLowerCase().includes(q)) return true
      return ch.accounts.some((acc) =>
        `${acc.label} ${acc.user ?? ''} ${acc.plan ?? ''}`.toLowerCase().includes(q)
        || acc.packages.some((p) => p.name.toLowerCase().includes(q)),
      )
    })
  }, [center.channels, query, providerFilter])

  const queues = center.expiringQueues

  // Which unit dimensions actually exist in this pool's data. Token resources are
  // always offered as their own tab when present, even if none is expiring soon.
  const unitPresence = useMemo(() => {
    const present: Record<ResourceUnitKind, boolean> = { credits: false, tokens: false, requests: false, other: false }
    for (const ch of center.channels) {
      if (ch.credits !== null) present.credits = true
      if (ch.tokens !== null) present.tokens = true
      if (ch.requests !== null) present.requests = true
      if (ch.others.length > 0) present.other = true
    }
    return present
  }, [center.channels])

  const unitTabs = useMemo(() => ([
    { kind: 'credits' as const, label: '积分', count: queues.credits.length },
    { kind: 'tokens' as const, label: 'Token', count: queues.tokens.length },
    { kind: 'requests' as const, label: '请求次数', count: queues.requests.length },
    { kind: 'other' as const, label: '其他单位', count: queues.others.length },
  ]).filter((tab) => tab.kind === 'credits' || unitPresence[tab.kind]), [queues, unitPresence])
  const selectedUnitLabel = unitTabs.find((tab) => tab.kind === unitView)?.label ?? '额度'
  const channelsWithSelectedUnit = useMemo(() => center.channels.filter((ch) => {
    switch (unitView) {
      case 'credits': return ch.credits !== null
      case 'tokens': return ch.tokens !== null
      case 'requests': return ch.requests !== null
      case 'other': return ch.others.length > 0
    }
  }).length, [center.channels, unitView])

  const queuesByUnit: Record<ResourceUnitKind, typeof queues.credits> = {
    credits: queues.credits,
    tokens: queues.tokens,
    requests: queues.requests,
    other: queues.others,
  }
  const activeExpiryItems = queuesByUnit[unitView]

  const filteredUnitSummary = useMemo(() => summarizeChannels(filteredChannels), [filteredChannels])

  const filteredExpiry = useMemo(() => {
    const q = query.trim().toLowerCase()
    return activeExpiryItems.filter((item) => {
      if (providerFilter !== 'all' && item.provider !== providerFilter) return false
      if (q === '') return true
      return `${item.channelName} ${item.provider} ${item.accountLabel} ${item.packageName}`.toLowerCase().includes(q)
    })
  }, [activeExpiryItems, query, providerFilter])

  const toggleChannel = (provider: string) => {
    setExpandedChannels((prev) => {
      const next = new Set(prev)
      if (next.has(provider)) next.delete(provider)
      else next.add(provider)
      return next
    })
  }

  const toggleAccount = (key: string) => {
    setExpandedAccounts((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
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
      // R3f：运行时已切换；偏好没存上时沿用同一消息区提示。
      if (res.warning !== undefined) setModeErr(res.warning)
      setConfirmLocal(false)
      onModeSwitched?.()
    } finally {
      setSwitchingMode(false)
    }
  }

  const heroChannel: ChannelQuotaSummary | undefined = center.dockChannel ?? center.channels[0]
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
    // Keep non-empty trailing range tidy in compact popover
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

  const renderCheckinControl = (provider: string): ReactElement => {
    if (!supportsMagpieCheckin(provider)) {
      return <span style={{ fontSize: 10.5, color: 'var(--qc-dim)' }}>不支持签到</span>
    }
    const status: CheckinStatus | undefined = center.checkinByProvider[provider.trim().toLowerCase()]
    if (status?.state === 'running') {
      return <span style={{ fontSize: 11, color: 'var(--qc-accent)' }}>签到执行中…</span>
    }
    if (status?.state === 'done') {
      return (
        <span style={{ fontSize: 11, color: 'var(--qc-ok)' }} title={status.message}>
          已签到 {fmtClock(status.at)}
        </span>
      )
    }
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
        {status?.state === 'error' && (
          <span style={{ fontSize: 10.5, color: 'var(--qc-bad)' }} title={status.message}>
            失败
          </span>
        )}
        <button
          type="button"
          className="qc-btn"
          style={{ padding: '2px 7px', fontSize: 10.5 }}
          onClick={(e) => {
            e.stopPropagation()
            void center.runCheckin(provider)
          }}
        >
          手动签到
        </button>
      </span>
    )
  }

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

      {center.error !== undefined && (
        <div className="qc-hero" style={{ borderColor: 'var(--qc-bad)', fontSize: 11.5, color: 'var(--qc-bad)' }}>
          {center.error}
        </div>
      )}

      {/* 1. Hero Channel Overview */}
      {showQuotas && heroChannel !== undefined && (
        <div className="qc-hero" data-testid="qc-hero-channel">
          <div className="qc-hero-top">
            <div className="qc-hero-name">
              {(() => {
                const g = channelGlyph(heroChannel.provider, heroChannel.name)
                return <span className="qc-glyph" style={{ background: g.tone }}>{g.glyph}</span>
              })()}
              <span>{heroChannel.name}</span>
              <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--qc-dim)' }}>
                {center.dockBasis === 'recent' && heroChannel.provider === center.dockChannel?.provider
                  ? '最近使用渠道'
                  : '渠道概览'} · {heroChannel.accountCount} 个账号
              </span>
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              {renderCheckinControl(heroChannel.provider)}
              <button
                type="button"
                className="qc-btn"
                disabled={center.loadingQuotas}
                onClick={() => { void center.refreshAll(true) }}
              >
                {center.loadingQuotas ? '刷新中…' : '刷新额度'}
              </button>
            </div>
          </div>

          {heroChannel.credits !== null ? (
            <>
              <div className="qc-hero-figure">
                <span className="qc-hero-rem">{fmtNum(heroChannel.credits.remaining)}</span>
                <span className="qc-hero-tot">/ {fmtNum(heroChannel.credits.total)} 积分</span>
                {heroChannel.credits.remainingPercent !== null && (
                  <span className="qc-hero-pct" data-tone={pctTone(heroChannel.credits.remainingPercent)}>
                    剩余 {Math.round(heroChannel.credits.remainingPercent)}%
                  </span>
                )}
              </div>
              <div className="qc-hero-meta">
                <span className={heroChannel.credits.expiringSoon > 0 ? 'is-warn' : undefined}>
                  临期积分：{fmtNum(heroChannel.credits.expiringSoon)}
                </span>
                <span>永久积分：{fmtNum(heroChannel.credits.permanent)}</span>
                {heroChannel.credits.unknownExpiry > 0 && (
                  <span>到期未知：{fmtNum(heroChannel.credits.unknownExpiry)}</span>
                )}
                <span>刷新于 {fmtIsoShort(heroChannel.latestReadAt)}</span>
              </div>
              {heroChannel.tokens !== null && (
                <div className="qc-hero-unit" data-testid="qc-hero-tokens">
                  Token 资源：剩余 <strong>{fmtTokens(heroChannel.tokens.remaining)}</strong>
                  {' / 共 '}{fmtTokens(heroChannel.tokens.total)}
                  {heroChannel.tokens.includesEstimate ? ' · 含估算' : ''}
                  {' · 独立计量，不参与积分汇总'}
                </div>
              )}
              {heroChannel.requests !== null && (
                <div className="qc-hero-unit">
                  请求次数：剩余 <strong>{fmtNum(heroChannel.requests.remaining)}</strong>
                  {' / 共 '}{fmtNum(heroChannel.requests.total)}
                  {' · 独立计量，不参与积分汇总'}
                </div>
              )}
              {heroChannel.others.map((entry) => (
                <div key={entry.unit.id} className="qc-hero-unit">
                  {entry.unit.label}：剩余 <strong>{fmtNum(entry.remaining)}</strong>
                  {' / 共 '}{fmtNum(entry.total)}
                  {' · 独立计量，不参与积分汇总'}
                </div>
              ))}
            </>
          ) : heroChannel.tokens !== null ? (
            <>
              <div className="qc-hero-figure">
                <span className="qc-hero-rem">{fmtTokens(heroChannel.tokens.remaining)}</span>
                <span className="qc-hero-tot">/ {fmtTokens(heroChannel.tokens.total)} tok</span>
                {heroChannel.tokens.remainingPercent !== null && (
                  <span className="qc-hero-pct" data-tone={pctTone(heroChannel.tokens.remainingPercent)}>
                    剩余 {Math.round(heroChannel.tokens.remainingPercent)}%
                  </span>
                )}
              </div>
              <div className="qc-hero-meta">
                {heroChannel.tokens.includesEstimate && <span>含估算 Token 资源，独立计量</span>}
                <span>刷新于 {fmtIsoShort(heroChannel.latestReadAt)}</span>
              </div>
            </>
          ) : (
            <div className="qc-hero-meta">暂无可量化额度读数</div>
          )}
        </div>
      )}

      {/* 2. Quotas View Switcher & Filters */}
      {showQuotas && (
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
                渠道明细 ({filteredChannels.length})
              </button>
            </div>

            {!isPop && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <input
                  type="search"
                  className="mp-input"
                  aria-label="搜索渠道、账号或资源包"
                  placeholder="搜索渠道、账号或资源包…"
                  value={query}
                  onChange={(e) => { setQuery(e.target.value) }}
                  style={{ minWidth: 180, padding: '4px 9px' }}
                />
                <select
                  className="mp-select"
                  aria-label="按渠道筛选"
                  value={providerFilter}
                  onChange={(e) => { setProviderFilter(e.target.value) }}
                  style={{ padding: '4px 8px' }}
                >
                  <option value="all">全部渠道 ({center.channels.length})</option>
                  {center.channels.map((ch) => (
                    <option key={ch.provider} value={ch.provider}>{ch.name} ({ch.accountCount})</option>
                  ))}
                </select>
                {viewMode === 'channels' && (
                  <>
                    <button
                      type="button"
                      className="qc-btn"
                      onClick={() => { setExpandedChannels(new Set(filteredChannels.map((c) => c.provider))) }}
                    >
                      展开全部
                    </button>
                    <button
                      type="button"
                      className="qc-btn"
                      onClick={() => { setExpandedChannels(new Set()); setExpandedAccounts(new Set()) }}
                    >
                      全部折叠
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          {viewMode === 'expiry' && (
            <div className="qc-unit-bar" data-testid="qc-unit-bar">
              <div className="qc-seg qc-unit-tabs" role="tablist" aria-label="额度单位">
                {unitTabs.map((tab) => (
                  <button
                    key={tab.kind}
                    type="button"
                    className="qc-seg-btn"
                    data-active={unitView === tab.kind ? 'true' : 'false'}
                    onClick={() => { setUnitView(tab.kind) }}
                    data-testid={`qc-unit-tab-${tab.kind}`}
                  >
                    {tab.label} ({tab.count})
                  </button>
                ))}
              </div>
              <div className="qc-unit-summary" data-testid="qc-unit-summary">
                {providerFilter === 'all' ? (
                  <>
                    按渠道分别统计，不跨渠道相加
                    {' · '}{channelsWithSelectedUnit} 个渠道含「{selectedUnitLabel}」额度
                    {channelsWithSelectedUnit > 0 && ' · 主界面按渠道筛选可查看单个渠道合计'}
                  </>
                ) : unitView === 'credits' ? (
                  filteredUnitSummary.credits !== null ? (
                    <>
                      积分：剩余 <strong>{fmtNum(filteredUnitSummary.credits.remaining)}</strong>
                      {' / 共 '}{fmtNum(filteredUnitSummary.credits.total)}
                       {' · 临期 '}{fmtNum(filteredUnitSummary.credits.expiringSoon)}
                       {' · 永久 '}{fmtNum(filteredUnitSummary.credits.permanent)}
                      {' · 仅积分，Token/次数等不计入'}
                    </>
                  ) : (
                    <>积分：当前筛选渠道暂无可量化积分读数</>
                  )
                ) : unitView === 'tokens' ? (
                  filteredUnitSummary.tokens !== null ? (
                    <>
                      Token：剩余 <strong>{fmtTokens(filteredUnitSummary.tokens.remaining)}</strong>
                      {' / 共 '}{fmtTokens(filteredUnitSummary.tokens.total)}
                      {' · '}{filteredUnitSummary.tokens.includesEstimate ? '含估算' : '非估算'}
                      {' · 独立计量，不参与积分汇总'}
                    </>
                  ) : (
                    <>Token：当前筛选渠道暂无 Token 资源</>
                  )
                ) : unitView === 'requests' ? (
                  filteredUnitSummary.requests !== null ? (
                    <>
                      请求次数：剩余 <strong>{fmtNum(filteredUnitSummary.requests.remaining)}</strong>
                      {' / 共 '}{fmtNum(filteredUnitSummary.requests.total)}
                      {' · 独立计量，不参与积分汇总'}
                    </>
                  ) : (
                    <>请求次数：当前筛选渠道暂无请求次数额度</>
                  )
                ) : filteredUnitSummary.others.length > 0 ? (
                  <>
                    {filteredUnitSummary.others.map((entry, index) => (
                      <span key={entry.unit.id}>
                        {index > 0 ? ' · ' : ''}
                        {entry.unit.label}：剩余 {fmtNum(entry.remaining)} / 共 {fmtNum(entry.total)}
                      </span>
                    ))}
                    <span>{' · 各单位独立计量，不跨单位汇总'}</span>
                  </>
                ) : (
                  <>其他单位：当前筛选渠道暂无自定义额度</>
                )}
              </div>
            </div>
          )}

          {center.quotas === undefined && center.loadingQuotas ? (
            <div style={{ fontSize: 12, color: 'var(--qc-muted)' }}>正在读取渠道与账号额度…</div>
          ) : viewMode === 'expiry' ? (
            filteredExpiry.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--qc-muted)' }}>暂无{selectedUnitLabel}临期条目。</div>
            ) : (
              <div className="qc-exp-list" data-testid="qc-expiry-list">
                {(isPop ? filteredExpiry.slice(0, 12) : filteredExpiry).map((item) => {
                  const g = channelGlyph(item.provider, item.channelName)
                  const safeAcct = displaySensitive(item.accountLabel, privacyRevealed)
                  const unitName = item.unitLabel
                  const unitSuffix = item.unitKind === 'tokens' ? ' Token' : ` ${unitName}`
                  const fmtAmount = (n: number): string => item.unitKind === 'tokens' ? fmtTokens(n) : fmtNum(n)
                  const accountTotalLabel = item.unitKind === 'credits'
                    ? '账号总积分'
                    : item.unitKind === 'tokens'
                      ? '账号总 Token'
                      : item.unitKind === 'requests'
                        ? '账号总请求次数'
                        : `账号 ${unitName} 额度`
                  return (
                    <div key={item.id} className="qc-exp-row">
                      <div className="qc-exp-left">
                        <div className="qc-exp-ch">
                          <span className="qc-glyph qc-glyph-sm" style={{ background: g.tone }}>{g.glyph}</span>
                          <strong>{item.channelName}</strong>
                        </div>
                        <div className="qc-exp-main">
                          <span>{safeAcct} · {item.packageName}</span>
                          <span className="qc-unit-tag" data-unit={item.unitKind}>{unitName}</span>
                          {item.estimated && (
                            <span className="qc-unit-tag" data-estimated="true" title="估算额度，不参与积分汇总">估算</span>
                          )}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--qc-dim)' }}>
                          {item.accountUnitTotal !== null
                            ? `${accountTotalLabel}：${fmtAmount(item.accountUnitTotal)}${item.unitKind === 'tokens' && item.estimated ? '（估算）' : ''}`
                            : `单位：${unitName}`}
                        </div>
                      </div>
                      <div className="qc-exp-right">
                        <span style={{ fontSize: 12.5 }}>
                          剩余 <strong>
                            {item.remainingAmount !== null
                              ? <>{fmtAmount(item.remainingAmount)}{unitSuffix}</>
                              : '未知'}
                          </strong>
                          {item.totalAmount !== null
                            ? <> / 共 {fmtAmount(item.totalAmount)}{unitSuffix}</>
                            : ''}
                        </span>
                        <span className="qc-exp-tag" data-urgency={item.expiry.urgency}>
                          {item.expiry.label}
                        </span>
                      </div>
                    </div>
                  )
                })}
                {isPop && filteredExpiry.length > 12 && (
                  <div style={{ padding: '7px 13px', fontSize: 11, color: 'var(--qc-dim)', textAlign: 'center' }}>
                    已显示最临期 12 / {filteredExpiry.length} 项 · 切换「渠道明细」或打开主界面查看全部
                  </div>
                )}
              </div>
            )
          ) : (
            filteredChannels.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--qc-muted)' }}>当前筛选条件下没有匹配的渠道。</div>
            ) : (
              <div className="qc-ch-list" data-testid="qc-channel-tree">
                {filteredChannels.map((ch) => {
                  const open = expandedChannels.has(ch.provider)
                  const g = channelGlyph(ch.provider, ch.name)
                  const c = ch.credits
                  const tk = ch.tokens
                  const pct = c?.remainingPercent ?? tk?.remainingPercent ?? null
                  return (
                    <div key={ch.provider} className="qc-ch">
                      <div
                        className="qc-ch-head"
                        role="button"
                        tabIndex={0}
                        onClick={() => { toggleChannel(ch.provider) }}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleChannel(ch.provider) } }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <span style={{ opacity: 0.65, width: 12 }}>{open ? '▾' : '▸'}</span>
                          <span className="qc-glyph qc-glyph-sm" style={{ background: g.tone }}>{g.glyph}</span>
                          <strong style={{ fontSize: 13 }}>{ch.name}</strong>
                          <span style={{ fontSize: 11, color: 'var(--qc-dim)' }}>{ch.accountCount} 账号</span>
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2, fontSize: 12, minWidth: 0 }}>
                          {c !== null && (
                            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                              <span>
                                积分 剩 <strong>{fmtNum(c.remaining)}</strong> / {fmtNum(c.total)}
                              </span>
                              {pct !== null && (
                                <span style={{ fontWeight: 600, color: pctTone(pct) === 'ok' ? 'var(--qc-ok)' : pctTone(pct) === 'warn' ? 'var(--qc-warn)' : 'var(--qc-bad)' }}>
                                  {Math.round(pct)}%
                                </span>
                              )}
                              {c.expiringSoon > 0 && (
                                <span style={{ fontSize: 11, color: 'var(--qc-warn)' }}>临期 {fmtNum(c.expiringSoon)}</span>
                              )}
                            </div>
                          )}
                          {tk !== null && (
                            <div style={{ fontSize: 11.5, color: 'var(--qc-muted)' }}>
                              Token 剩 <strong style={{ color: 'var(--qc-ink)' }}>{fmtTokens(tk.remaining)}</strong> / {fmtTokens(tk.total)}
                              {tk.includesEstimate ? '（含估算）' : ''}
                              {' · 独立'}
                            </div>
                          )}
                          {ch.requests !== null && (
                            <div style={{ fontSize: 11.5, color: 'var(--qc-muted)' }}>
                              请求次数 剩 <strong style={{ color: 'var(--qc-ink)' }}>{fmtNum(ch.requests.remaining)}</strong> / {fmtNum(ch.requests.total)}
                            </div>
                          )}
                          {ch.others.map((entry) => (
                            <div key={entry.unit.id} style={{ fontSize: 11.5, color: 'var(--qc-muted)' }}>
                              {entry.unit.label} 剩 <strong style={{ color: 'var(--qc-ink)' }}>{fmtNum(entry.remaining)}</strong> / {fmtNum(entry.total)}
                            </div>
                          ))}
                          {c === null && tk === null && ch.requests === null && ch.others.length === 0 && (
                            <span style={{ color: 'var(--qc-dim)' }}>无额度读数</span>
                          )}
                        </div>
                      </div>

                      {open && (
                        <div className="qc-ch-body">
                          {ch.accounts.map((acc) => {
                            const accOpen = expandedAccounts.has(acc.key)
                            const sortedPkgs = sortPackagesByExpiry(acc.packages)
                            const safeLabel = displaySensitive(acc.label, privacyRevealed)
                            const ac = acc.credits
                            const at = acc.tokens
                            return (
                              <div key={acc.key} className="qc-acct">
                                <div
                                  className="qc-acct-head"
                                  role="button"
                                  tabIndex={0}
                                  onClick={() => { toggleAccount(acc.key) }}
                                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleAccount(acc.key) } }}
                                >
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap', fontSize: 12 }}>
                                    <span style={{ opacity: 0.6, width: 10 }}>{sortedPkgs.length > 0 ? (accOpen ? '▾' : '▸') : '·'}</span>
                                    <span
                                      style={{
                                        width: 6,
                                        height: 6,
                                        borderRadius: '50%',
                                        background: acc.enabled ? 'var(--qc-ok)' : 'var(--qc-bad)',
                                        flex: 'none',
                                      }}
                                      title={acc.enabled ? '已启用' : '已停用'}
                                    />
                                    <strong>{safeLabel}</strong>
                                    {acc.plan && <span style={{ fontSize: 10.5, color: 'var(--qc-muted)' }}>{acc.plan}</span>}
                                    {renderCheckinControl(ch.provider)}
                                  </div>
                                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, fontSize: 11.5, flexWrap: 'wrap' }}>
                                    {ac !== null && (
                                      <span>
                                        积分 剩 <strong>{fmtNum(ac.remaining)}</strong> / {fmtNum(ac.total)}
                                        {ac.remainingPercent !== null ? ` (${Math.round(ac.remainingPercent)}%)` : ''}
                                      </span>
                                    )}
                                    {ac !== null && ac.expiringSoon > 0 && <span style={{ color: 'var(--qc-warn)' }}>临期 {fmtNum(ac.expiringSoon)}</span>}
                                    {ac !== null && ac.permanent > 0 && <span style={{ color: 'var(--qc-dim)' }}>永久 {fmtNum(ac.permanent)}</span>}
                                    {at !== null && (
                                      <span>
                                        Token 剩 <strong>{fmtTokens(at.remaining)}</strong> / {fmtTokens(at.total)}
                                        {at.includesEstimate ? '（估算）' : ''}
                                      </span>
                                    )}
                                    {acc.requests !== null && (
                                      <span>次数 剩 <strong>{fmtNum(acc.requests.remaining)}</strong> / {fmtNum(acc.requests.total)}</span>
                                    )}
                                    {acc.others.map((entry) => (
                                      <span key={entry.unit.id}>
                                        {entry.unit.label} 剩 <strong>{fmtNum(entry.remaining)}</strong> / {fmtNum(entry.total)}
                                      </span>
                                    ))}
                                    {ac === null && at === null && acc.requests === null && acc.others.length === 0 && acc.balance && (
                                      <span>{acc.balance}</span>
                                    )}
                                    {acc.readAt && <span style={{ fontSize: 10.5, color: 'var(--qc-dim)' }}>{fmtIsoShort(acc.readAt)}</span>}
                                  </div>
                                </div>

                                {acc.error && (
                                  <div style={{ padding: '0 14px 6px 36px', fontSize: 11, color: 'var(--qc-bad)' }}>
                                    异常：{acc.error}
                                  </div>
                                )}

                                {accOpen && sortedPkgs.length > 0 && (
                                  <div className="qc-pkg-list">
                                    {sortedPkgs.map((pkg, idx) => {
                                      const exp = classifyExpiry(pkg.expiresAt, pkg.permanentAmount, pkg.unknownExpiryAmount)
                                      const isTok = pkg.unitKind === 'tokens'
                                      const pkgUnitSuffix = isTok ? '' : ` ${pkg.unitLabel}`
                                      return (
                                        <div key={`${pkg.name}-${idx}`} className="qc-pkg-row">
                                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={pkg.name}>
                                            {pkg.name}
                                            {pkg.unitKind !== 'credits' && (
                                              <span className="qc-unit-tag" data-unit={pkg.unitKind}>{pkg.unitLabel}</span>
                                            )}
                                            {pkg.estimated && (
                                              <span className="qc-unit-tag" data-estimated="true">估算</span>
                                            )}
                                          </span>
                                          <span style={{ color: 'var(--qc-muted)', whiteSpace: 'nowrap' }}>
                                            {pkg.totalAmount !== null && pkg.remainingAmount !== null
                                              ? (isTok
                                                ? <>已用 {fmtTokens(pkg.usedAmount)} · 剩 <strong style={{ color: 'var(--qc-ink)' }}>{fmtTokens(pkg.remainingAmount)}</strong> Token</>
                                                : <>已用 {fmtNum(pkg.usedAmount)}{pkgUnitSuffix} · 剩 <strong style={{ color: 'var(--qc-ink)' }}>{fmtNum(pkg.remainingAmount)}</strong>{pkgUnitSuffix}</>)
                                              : pkg.display}
                                          </span>
                                          <span className="qc-exp-tag" data-urgency={exp.urgency}>
                                            {exp.label}
                                          </span>
                                        </div>
                                      )
                                    })}
                                  </div>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )
          )}
        </div>
      )}

      {/* 3. Unified Magpie Usage Statistics Center */}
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

  const bridgePanel = center.bridge !== undefined
    ? <BridgeQuotaPanel bridge={center.bridge} privacyRevealed={privacyRevealed} bridgeUrl={bridgeUrl} />
    : null

  if (!isPop) {
    return (
      <div className="qc-root qc-fullscreen" data-testid="qc-fullscreen">
        {bridgePanel ?? bodyContent}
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
            disabled={center.loadingQuotas}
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
        {bridgePanel ?? bodyContent}
      </div>

      <div className="qc-pop-foot">
        <span>更新于 {fmtClock(center.lastUpdatedAt)}</span>
        {bridgeUrl !== undefined ? (
          <a
            className="dsm-xdpool-dotpanel-link"
            href={bridgeUrl}
            target="_blank"
            rel="noopener noreferrer"
            title={`打开本机 XDPool Bridge (${bridgeUrl})`}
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
