/**
 * Chooses the visible card for the current run mode.
 *
 * Local mode: render the existing PoolCard untouched.
 * Magpie mode: render the streamlined 6-tab desktop console inside `PoolShell`
 * (wide two-column layout):
 *   1. 总览与连接
 *   2. 账号与额度 (3-level tree: Channel -> Account -> Resource Package)
 *   3. 渠道与供应商 (expandable provider -> model list -> confirmed exact model test)
 *   4. 模型与路由组 (visual routing flow + strategy change + honest dry-run boundary)
 *   5. 用量看板
 *   6. 数据与迁移 (local preservation + read-only dry-run + Bridge handoff)
 *
 * Gateway keys and plugin management have moved to XDPool Bridge (`127.0.0.1:3477`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PoolCard, type PoolCardProps } from './PoolCard.tsx'
import { PoolShell, RailIcon } from './shell.tsx'
import { POOL_CARD_AVATAR } from './avatar.ts'
import { POOL_VERSION } from '../version.ts'
import { SIDEBAR_ROW_FIELD, readSidebarRow } from './sidebar-row.ts'
import { QUOTA_INDICATOR_FIELD, readQuotaIndicator } from './quota-indicator.ts'
import { copyText } from './clipboard.ts'
import { switchRunMode, XDPOOL_MODE_CHANGED_EVENT } from './mode-switch.ts'
import { displayAuthSummary } from './privacy-mask.ts'
import { useQuotaCenter } from './useQuotaCenter.ts'
import { QuotaCenter } from './QuotaCenter.tsx'
import {
  POOL_MAGPIE_ACTION_PATH,
  POOL_MAGPIE_CATALOG_PATH,
  POOL_MAGPIE_GROUPS_PATH,
  POOL_MAGPIE_MIGRATION_PLAN_PATH,
  POOL_MAGPIE_PAIR_START_PATH,
  POOL_MAGPIE_PAIR_STATUS_PATH,
  POOL_MAGPIE_PROVIDER_MODELS_PATH,
  POOL_MAGPIE_PROVIDERS_PATH,
  POOL_MAGPIE_STATUS_PATH,
  POOL_MAGPIE_UNPAIR_PATH,
} from '../status-paths.ts'

interface MagpieModeStatus {
  controlUrl?: string
  manageUrl?: string
  paired?: boolean
  providerMode?: string
  provider?: string
  health?: {
    gateway?: { baseUrl?: string; online?: boolean; version?: string | null; latencyMs?: number | null }
    service?: { name?: string; version?: string; protocol?: string }
  }
  catalog?: { revision?: string; models?: number; fetchedAt?: string }
}

interface PairStart {
  requestId: string
  code: string
  expiresAt: string
}

interface MagpieProviderItem {
  id: string
  name: string
  custom: boolean
  host: string
  enabled: boolean
  authSummary: string
  modelsSummary: string
  activeModels: number | null
  totalModels: number | null
}

interface ProviderModelItem {
  providerId: string
  modelId: string
  fullId: string
  displayName: string
}

interface ModelTestReading {
  ok: boolean
  providerId: string
  modelId: string
  latencyMs?: number
  output?: string
  error?: string
  testedAt: string
}

interface MagpieGroupMember {
  id: string
  served: boolean
  reason?: string
}

interface MagpieGroupItem {
  id: string
  fullId: string
  name: string
  strategy: string
  rulesCount: number
  rules?: string[]
  usedBy: string
  members: MagpieGroupMember[]
}

interface MagpieCatalogModel {
  id: string
  displayName: string
  provider: string
  kind: string
  contextWindow: number | null
  maxOutputTokens: number | null
  reasoning: boolean
  reasoningLevels: string[]
}

interface MigrationPlanDoc {
  localPresent: boolean
  plan: {
    createdAt: string
    sourcePath: string
    counts: Record<string, number>
    items: Array<{
      id: string
      providerId: string
      decision: string
      reason: string
    }>
  }
}

type MagpieTabId = 'gateway' | 'pool' | 'aggregate' | 'routing' | 'ledger' | 'backup'
type SimScenario = 'default' | 'simple' | 'complex' | 'compact'

const MAGPIE_TABS: ReadonlyArray<{ id: MagpieTabId; label: string }> = [
  { id: 'pool', label: '额度中心' },
  { id: 'gateway', label: '总览与连接' },
  { id: 'aggregate', label: '渠道与供应商' },
  { id: 'routing', label: '模型与路由组' },
  { id: 'ledger', label: '用量统计' },
  { id: 'backup', label: '数据与迁移' },
]

const ROUTING_STRATEGIES = ['pace', 'smart', 'order', 'usage', 'rotate', 'weight', 'manual'] as const
const SIM_SCENARIOS: ReadonlyArray<{ id: SimScenario; label: string }> = [
  { id: 'default', label: '常规请求' },
  { id: 'simple', label: '简单任务' },
  { id: 'complex', label: '复杂任务' },
  { id: 'compact', label: '上下文压缩' },
]
const MAGPIE_POLL_INTERVAL_MS = 15_000
const MAX_VISIBLE_PROVIDER_MODELS = 40

/** Validate a loopback URL returned by the plugin backend before rendering a link. */
export function resolveMagpieManageUrl(status: Pick<MagpieModeStatus, 'manageUrl' | 'controlUrl'>): string | undefined {
  const raw = status.manageUrl ?? status.controlUrl
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    const host = parsed.hostname.replace(/^\[|\]$/gu, '')
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return undefined
    return parsed.toString().replace(/\/+$/u, '')
  } catch {
    return undefined
  }
}

function fmtTokens(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(Math.trunc(n))
}

function fmtClock(ts: number | undefined): string {
  if (ts === undefined) return '—'
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function fmtIsoShort(iso: string | null | undefined): string {
  if (!iso) return '未知'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  return new Date(ms).toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

export function MagpieAwareCard(props: PoolCardProps) {
  const [status, setStatus] = useState<MagpieModeStatus | null | undefined>(undefined)
  const [probing, setProbing] = useState(false)
  const [lastSyncedAt, setLastSyncedAt] = useState<number | undefined>(undefined)
  const [localSwitchBusy, setLocalSwitchBusy] = useState(false)
  const [localSwitchError, setLocalSwitchError] = useState<string | undefined>(undefined)
  const mounted = useRef(true)

  const probe = useCallback(async (forceRefresh = false) => {
    setProbing(true)
    try {
      const url = forceRefresh ? `${POOL_MAGPIE_STATUS_PATH}?refresh=1` : POOL_MAGPIE_STATUS_PATH
      const response = await fetch(url, { cache: 'no-store' })
      if (!mounted.current) return
      if (!response.ok) {
        setStatus(null)
        return
      }
      const body = await response.json() as { ok?: boolean; magpieMode?: MagpieModeStatus }
      if (!mounted.current) return
      setStatus(body.ok && body.magpieMode !== undefined ? body.magpieMode : null)
      setLastSyncedAt(Date.now())
    } catch {
      if (!mounted.current) return
      setStatus((prev) => (prev === undefined || prev === null ? null : {
        ...prev,
        health: {
          ...prev.health,
          gateway: {
            baseUrl: prev.health?.gateway?.baseUrl ?? 'http://127.0.0.1:3425',
            online: false,
            version: prev.health?.gateway?.version ?? null,
            latencyMs: null,
          },
        },
      }))
    } finally {
      if (mounted.current) setProbing(false)
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    void probe(false)
    const onModeChanged = () => {
      setLocalSwitchError(undefined)
      void probe(true)
    }
    window.addEventListener(XDPOOL_MODE_CHANGED_EVENT, onModeChanged)
    return () => {
      mounted.current = false
      window.removeEventListener(XDPOOL_MODE_CHANGED_EVENT, onModeChanged)
    }
  }, [probe])

  useEffect(() => {
    if (status === undefined || status === null) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return
      void probe(true)
    }, MAGPIE_POLL_INTERVAL_MS)
    return () => { window.clearInterval(timer) }
  }, [probe, status === undefined || status === null])

  const handleSwitchToMagpie = useCallback(async () => {
    if (localSwitchBusy) return
    setLocalSwitchBusy(true)
    setLocalSwitchError(undefined)
    try {
      const result = await switchRunMode('magpie', props.settingsScope)
      if (!mounted.current) return
      if (!result.ok) {
        setLocalSwitchError(result.error ?? '无法切换到 Magpie 模式，已保留 Local 模式。')
        return
      }
      await probe(true)
    } finally {
      if (mounted.current) setLocalSwitchBusy(false)
    }
  }, [localSwitchBusy, props.settingsScope, probe])

  if (status === undefined) {
    return (
      <PoolShell
        t={props.t}
        version={POOL_VERSION}
        avatar={POOL_CARD_AVATAR}
        wide
        tabs={[{ id: 'gateway', label: '总览与连接' }]}
        active="gateway"
        onSelect={() => {}}
      >
        <main className="main">
          <header className="mhead">
            <div className="mhead-title">
              <h2 className="mhead-name">XD Pool</h2>
              <span className="mhead-org">正在检测运行模式…</span>
            </div>
          </header>
          <div className="mbody">
            <p className="note">正在读取当前运行模式与连接状态…</p>
          </div>
        </main>
      </PoolShell>
    )
  }
  if (status === null) {
    const localModeControl = (
      <div className="mp-rail-mode" data-testid="xdpool-run-mode-switcher">
        <div className="mp-rail-mode-label">
          <span>XDPool × Local mode</span>
        </div>
        <div className="mp-mode-seg" role="group" aria-label="运行模式切换">
          <button
            type="button"
            className="mp-mode-btn"
            data-mode="local"
            data-active="true"
            aria-pressed={true}
            disabled={localSwitchBusy}
          >
            <span className="mp-mode-dot" aria-hidden="true" />
            Local 模式
          </button>
          <button
            type="button"
            className="mp-mode-btn"
            data-mode="magpie"
            data-active="false"
            aria-pressed={false}
            disabled={localSwitchBusy}
            title="先校验 Magpie 网关与配对状态，可用后切换至 Magpie 模式"
            onClick={() => { void handleSwitchToMagpie() }}
          >
            {localSwitchBusy ? '检测中…' : 'Magpie 模式'}
          </button>
        </div>
        {localSwitchError !== undefined && (
          <div className="mp-rail-mode-err" role="alert">
            <span>{localSwitchError}</span>
            <button
              type="button"
              className="btn"
              style={{ alignSelf: 'flex-end', padding: '1px 6px', fontSize: 10 }}
              onClick={() => { setLocalSwitchError(undefined) }}
            >
              知道了
            </button>
          </div>
        )}
      </div>
    )
    return <PoolCard {...props} modeControl={localModeControl} />
  }
  return (
    <MagpieModePanel
      props={props}
      status={status}
      probing={probing}
      lastSyncedAt={lastSyncedAt}
      onRefresh={() => probe(true)}
    />
  )
}

function MagpieModePanel({
  props,
  status,
  probing,
  lastSyncedAt,
  onRefresh,
}: {
  props: PoolCardProps
  status: MagpieModeStatus
  probing: boolean
  lastSyncedAt: number | undefined
  onRefresh: () => Promise<void>
}) {
  const { t, settingsScope } = props
  const [activeTab, setActiveTab] = useState<MagpieTabId>('pool')
  const activeTabRef = useRef<MagpieTabId>('pool')
  activeTabRef.current = activeTab

  // Unified privacy toggle: default masked (false = masked, true = temporarily revealed non-secret labels)
  const [privacyRevealed, setPrivacyRevealed] = useState(false)
  const [confirmSwitchLocal, setConfirmSwitchLocal] = useState(false)
  const [modeSwitching, setModeSwitching] = useState(false)

  const [pending, setPending] = useState<PairStart | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [busyKey, setBusyKey] = useState<string | undefined>(undefined)
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | undefined>(undefined)
  const [copiedUrl, setCopiedUrl] = useState(false)
  const [sidebarRow, setSidebarRowState] = useState(() => readSidebarRow(settingsScope))
  const [quotaIndicator, setQuotaIndicatorState] = useState(() => readQuotaIndicator(settingsScope))
  const [toggleBusy, setToggleBusy] = useState(false)
  const settingsWritable = settingsScope?.set !== undefined

  // Providers & model-level test state
  const [providerQuery, setProviderQuery] = useState('')
  const [providerStateFilter, setProviderStateFilter] = useState<'all' | 'on' | 'off'>('all')
  const [expandedProviders, setExpandedProviders] = useState<Set<string>>(() => new Set())
  const [providerModelsMap, setProviderModelsMap] = useState<Record<string, { loading: boolean; models: ProviderModelItem[]; truncatedCount: number; error?: string }>>({})
  const [providerModelFilter, setProviderModelFilter] = useState<Record<string, string>>({})
  const [pendingModelTest, setPendingModelTest] = useState<{ providerId: string; modelId: string } | undefined>(undefined)
  const [modelTestResults, setModelTestResults] = useState<Record<string, ModelTestReading>>({})

  // Routing visualization state
  const [simScenario, setSimScenario] = useState<SimScenario>('default')
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set())
  const groupsInitRef = useRef(false)
  const [lastStrategyChange, setLastStrategyChange] = useState<{ groupId: string; groupName: string; prev: string; next: string; at: number } | undefined>(undefined)

  // Data states (providers / groups / catalog / migration; quotas & usage live in shared useQuotaCenter)
  const [providers, setProviders] = useState<MagpieProviderItem[] | undefined>(undefined)
  const [groups, setGroups] = useState<MagpieGroupItem[] | undefined>(undefined)
  const [catalogModels, setCatalogModels] = useState<MagpieCatalogModel[] | undefined>(undefined)
  const [migrationDoc, setMigrationDoc] = useState<MigrationPlanDoc | undefined>(undefined)
  const [tabLoading, setTabLoading] = useState(false)
  const [groupsLoading, setGroupsLoading] = useState(false)

  useEffect(() => {
    const unsubscribe = settingsScope?.subscribe?.(() => {
      setSidebarRowState(readSidebarRow(settingsScope))
      setQuotaIndicatorState(readQuotaIndicator(settingsScope))
    })
    return () => { unsubscribe?.() }
  }, [settingsScope])

  const writeToggle = async (field: string, next: boolean, update: (v: boolean) => void) => {
    const write = settingsScope?.set
    if (write === undefined) return
    setToggleBusy(true)
    try {
      const accepted = await write.call(settingsScope, field, next)
      if (accepted !== false) update(next)
    } catch (error) {
      setFeedback({ tone: 'err', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setToggleBusy(false)
    }
  }

  const gateway = status.health?.gateway
  const online = gateway?.online === true
  const paired = status.paired === true
  const bridgeUrl = resolveMagpieManageUrl(status)

  // Shared unified Quota Center hook (identical data, sorting, check-in & usage as dock small window)
  const quotaCenter = useQuotaCenter({
    enabled: paired && online,
    pollIntervalMs: 30_000,
    loadGroups: false,
  })

  const loadProviders = useCallback(async () => {
    if (!paired || !online) return
    setTabLoading(true)
    try {
      const res = await fetch(POOL_MAGPIE_PROVIDERS_PATH, { cache: 'no-store' })
      const body = await res.json().catch(() => ({})) as { ok?: boolean; providers?: MagpieProviderItem[]; error?: { message?: string } }
      if (!res.ok || !body.ok) throw new Error(body.error?.message ?? `读取供应商失败 (HTTP ${res.status})`)
      setProviders(Array.isArray(body.providers) ? body.providers : [])
    } catch (error) {
      setFeedback({ tone: 'err', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setTabLoading(false)
    }
  }, [paired, online])

  const loadProviderModels = useCallback(async (providerId: string) => {
    setProviderModelsMap((prev) => ({
      ...prev,
      [providerId]: { loading: true, models: prev[providerId]?.models ?? [], truncatedCount: prev[providerId]?.truncatedCount ?? 0 },
    }))
    try {
      const res = await fetch(`${POOL_MAGPIE_PROVIDER_MODELS_PATH}?providerId=${encodeURIComponent(providerId)}`, { cache: 'no-store' })
      const body = await res.json().catch(() => ({})) as { ok?: boolean; models?: ProviderModelItem[]; truncatedCount?: number; error?: { message?: string } }
      if (!res.ok || !body.ok) throw new Error(body.error?.message ?? `读取模型列表失败 (HTTP ${res.status})`)
      setProviderModelsMap((prev) => ({
        ...prev,
        [providerId]: {
          loading: false,
          models: Array.isArray(body.models) ? body.models : [],
          truncatedCount: typeof body.truncatedCount === 'number' ? body.truncatedCount : 0,
        },
      }))
    } catch (error) {
      setProviderModelsMap((prev) => ({
        ...prev,
        [providerId]: {
          loading: false,
          models: prev[providerId]?.models ?? [],
          truncatedCount: 0,
          error: error instanceof Error ? error.message : String(error),
        },
      }))
    }
  }, [])

  const loadRoutingAndCatalog = useCallback(async (forceCatalog = false) => {
    if (!paired || !online) return
    setTabLoading(true)
    setGroupsLoading(true)
    const catalogPromise = fetch(forceCatalog ? `${POOL_MAGPIE_CATALOG_PATH}?refresh=1` : POOL_MAGPIE_CATALOG_PATH, { cache: 'no-store' })
      .then(async (cRes) => {
        if (!cRes.ok) return
        const cBody = await cRes.json() as { ok?: boolean; catalog?: { models?: MagpieCatalogModel[] } }
        if (cBody.ok && Array.isArray(cBody.catalog?.models)) setCatalogModels(cBody.catalog.models)
      })
      .catch(() => {})
    const groupsPromise = fetch(POOL_MAGPIE_GROUPS_PATH, { cache: 'no-store' })
      .then(async (gRes) => {
        const gBody = await gRes.json().catch(() => ({})) as { ok?: boolean; groups?: MagpieGroupItem[]; error?: { message?: string } }
        if (!gRes.ok || !gBody.ok) {
          if (activeTabRef.current === 'routing') {
            setFeedback({ tone: 'err', text: gBody.error?.message ?? `读取路由组失败 (HTTP ${gRes.status})` })
          }
          return
        }
        if (Array.isArray(gBody.groups)) {
          setGroups(gBody.groups)
          if (!groupsInitRef.current && gBody.groups.length > 0) {
            groupsInitRef.current = true
            setExpandedGroups(new Set([gBody.groups[0]!.id]))
          }
        }
      })
      .catch((error: unknown) => {
        if (activeTabRef.current === 'routing') {
          setFeedback({ tone: 'err', text: error instanceof Error ? error.message : String(error) })
        }
      })
      .finally(() => { setGroupsLoading(false) })
    try {
      await Promise.all([catalogPromise, groupsPromise])
    } finally {
      setTabLoading(false)
    }
  }, [paired, online])

  const loadMigrationPlan = useCallback(async () => {
    setTabLoading(true)
    try {
      const res = await fetch(POOL_MAGPIE_MIGRATION_PLAN_PATH, { cache: 'no-store' })
      const body = await res.json().catch(() => ({})) as MigrationPlanDoc & { ok?: boolean; error?: { message?: string } }
      if (!res.ok || !body.ok) throw new Error(body.error?.message ?? `预检失败 (HTTP ${res.status})`)
      setMigrationDoc({ localPresent: body.localPresent, plan: body.plan })
    } catch (error) {
      setFeedback({ tone: 'err', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setTabLoading(false)
    }
  }, [])

  useEffect(() => {
    if (activeTab === 'aggregate' && paired && online) void loadProviders()
    else if (activeTab === 'routing' && paired && online) void loadRoutingAndCatalog(false)
    else if (activeTab === 'backup') void loadMigrationPlan()
  }, [
    activeTab, paired, online,
    loadProviders, loadRoutingAndCatalog, loadMigrationPlan,
  ])

  const runAction = async (
    key: string,
    payload: Record<string, unknown>,
    after?: () => Promise<void>,
  ) => {
    if (busyKey !== undefined) return
    setBusyKey(key)
    setFeedback(undefined)
    try {
      const response = await fetch(POOL_MAGPIE_ACTION_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = await response.json().catch(() => ({})) as {
        ok?: boolean
        result?: { output?: string }
        error?: { message?: string }
      }
      if (!response.ok || !body.ok) {
        throw new Error(body.error?.message ?? `操作失败 (HTTP ${response.status})`)
      }
      await onRefresh()
      if (after !== undefined) await after()
      setFeedback({ tone: 'ok', text: body.result?.output || '操作已执行完成并同步最新状态。' })
    } catch (error) {
      setFeedback({ tone: 'err', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusyKey(undefined)
    }
  }

  const runExactModelTest = async (providerId: string, modelId: string) => {
    const key = `mtest:${providerId}/${modelId}`
    if (busyKey !== undefined) return
    setBusyKey(key)
    setPendingModelTest(undefined)
    try {
      const response = await fetch(POOL_MAGPIE_ACTION_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'provider.model.test', providerId, modelId, confirmed: true }),
      })
      const body = await response.json().catch(() => ({})) as {
        ok?: boolean
        result?: { latencyMs?: number; output?: string; testedAt?: string }
        error?: { message?: string; latencyMs?: number }
      }
      if (!response.ok || !body.ok) {
        setModelTestResults((prev) => ({
          ...prev,
          [`${providerId}/${modelId}`]: {
            ok: false,
            providerId,
            modelId,
            ...(typeof body.error?.latencyMs === 'number' ? { latencyMs: body.error.latencyMs } : {}),
            error: body.error?.message ?? `HTTP ${response.status}`,
            testedAt: new Date().toISOString(),
          },
        }))
        return
      }
      setModelTestResults((prev) => ({
        ...prev,
        [`${providerId}/${modelId}`]: {
          ok: true,
          providerId,
          modelId,
          ...(typeof body.result?.latencyMs === 'number' ? { latencyMs: body.result.latencyMs } : {}),
          output: body.result?.output ?? '连通成功',
          testedAt: body.result?.testedAt ?? new Date().toISOString(),
        },
      }))
    } catch (error) {
      setModelTestResults((prev) => ({
        ...prev,
        [`${providerId}/${modelId}`]: {
          ok: false,
          providerId,
          modelId,
          error: error instanceof Error ? error.message : String(error),
          testedAt: new Date().toISOString(),
        },
      }))
    } finally {
      setBusyKey(undefined)
    }
  }

  const startPairing = async () => {
    setBusy(true)
    setFeedback(undefined)
    try {
      const response = await fetch(POOL_MAGPIE_PAIR_START_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      const body = await response.json() as { ok?: boolean; requestId?: string; code?: string; expiresAt?: string; error?: { message?: string } }
      if (!body.ok || body.requestId === undefined || body.code === undefined) throw new Error(body.error?.message ?? '无法发起配对')
      setPending({ requestId: body.requestId, code: body.code, expiresAt: body.expiresAt ?? '' })
      setFeedback({ tone: 'ok', text: '请在 XDPool Bridge 页面输入 6 位配对码并批准。' })
    } catch (error) {
      setFeedback({ tone: 'err', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(false)
    }
  }

  const checkPairing = async () => {
    if (pending === undefined) return
    setBusy(true)
    setFeedback(undefined)
    try {
      const response = await fetch(`${POOL_MAGPIE_PAIR_STATUS_PATH}?requestId=${encodeURIComponent(pending.requestId)}`, { cache: 'no-store' })
      const body = await response.json() as { ok?: boolean; status?: string; paired?: boolean; error?: { message?: string } }
      if (!body.ok) throw new Error(body.error?.message ?? '配对状态读取失败')
      if (body.paired === true) {
        setPending(undefined)
        await onRefresh()
        setFeedback({ tone: 'ok', text: '配对成功，已同步 Magpie 模型目录。' })
      } else {
        setFeedback({ tone: 'ok', text: `当前配对状态：${body.status ?? 'pending'}` })
      }
    } catch (error) {
      setFeedback({ tone: 'err', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(false)
    }
  }

  const unpair = async () => {
    setBusy(true)
    setFeedback(undefined)
    try {
      await fetch(POOL_MAGPIE_UNPAIR_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      await onRefresh()
      setFeedback({ tone: 'ok', text: '已解除配对。' })
    } finally {
      setBusy(false)
    }
  }

  const handleCopyBridgeUrl = async () => {
    if (bridgeUrl === undefined) return
    const ok = await copyText(bridgeUrl)
    if (ok) {
      setCopiedUrl(true)
      window.setTimeout(() => { setCopiedUrl(false) }, 2000)
    }
  }

  const filteredProviders = useMemo(() => {
    const qLower = providerQuery.trim().toLowerCase()
    return (providers ?? []).filter((p) => {
      if (providerStateFilter === 'on' && !p.enabled) return false
      if (providerStateFilter === 'off' && p.enabled) return false
      if (qLower === '') return true
      return `${p.name} ${p.id} ${p.host} ${p.authSummary}`.toLowerCase().includes(qLower)
    })
  }, [providers, providerQuery, providerStateFilter])

  const toggleProviderExpand = (providerId: string) => {
    const willOpen = !expandedProviders.has(providerId)
    setExpandedProviders((prev) => {
      const next = new Set(prev)
      if (willOpen) next.add(providerId)
      else next.delete(providerId)
      return next
    })
    if (willOpen && providerModelsMap[providerId] === undefined) {
      void loadProviderModels(providerId)
    }
  }

  return (
    <PoolShell
      t={t}
      version={POOL_VERSION}
      avatar={POOL_CARD_AVATAR}
      wide
      tabs={MAGPIE_TABS}
      active={activeTab}
      onSelect={(id) => {
        setFeedback(undefined)
        // Reset privacy reveal to safe default masked state on tab switch
        setPrivacyRevealed(false)
        setActiveTab(id as MagpieTabId)
      }}
      links={
        <>
          <button
            type="button"
            className="rail-item"
            role="switch"
            aria-checked={sidebarRow}
            disabled={!settingsWritable || toggleBusy}
            title={sidebarRow
              ? (t?.('row.sidebarRowOn') ?? '左侧栏会给 XD Pool 留一行入口。')
              : (t?.('row.sidebarRowOff') ?? '侧栏入口已隐藏；仍可从「设置 → XD Pool」进入。')}
            onClick={() => { void writeToggle(SIDEBAR_ROW_FIELD, !sidebarRow, setSidebarRowState) }}
          >
            <RailIcon name="sidebar" />
            <span>{t?.('row.sidebarRowTitle') ?? '侧栏入口'}</span>
            <span className="sw" role="presentation" aria-checked={sidebarRow}
              style={{ marginLeft: 'auto', pointerEvents: 'none' }} />
          </button>
          <button
            type="button"
            className="rail-item"
            role="switch"
            data-testid="xdpool-quota-indicator-toggle"
            aria-checked={quotaIndicator}
            disabled={!settingsWritable || toggleBusy}
            title={quotaIndicator
              ? (t?.('row.quotaIndicatorOn') ?? '在模型选择器附近显示额度状态和悬浮信息。')
              : (t?.('row.quotaIndicatorOff') ?? '额度指示器已隐藏。')}
            onClick={() => { void writeToggle(QUOTA_INDICATOR_FIELD, !quotaIndicator, setQuotaIndicatorState) }}
          >
            <RailIcon name="quota" />
            <span>{t?.('row.quotaIndicatorTitle') ?? '显示额度指示器'}</span>
            <span className="sw" role="presentation" aria-checked={quotaIndicator}
              style={{ marginLeft: 'auto', pointerEvents: 'none' }} />
          </button>
        </>
      }
    >
      <main className="main">
        <header className="mhead">
          <div className="mhead-title">
            <h2 className="mhead-name">XDPool × Magpie mode</h2>
            <div className="mp-mode-seg" role="group" aria-label="运行模式切换" data-testid="xdpool-run-mode-switcher">
              <button
                type="button"
                className="mp-mode-btn"
                data-mode="magpie"
                data-active="true"
                aria-pressed={true}
                disabled={modeSwitching}
              >
                <span className="mp-mode-dot" aria-hidden="true" />
                Magpie 模式
              </button>
              <button
                type="button"
                className="mp-mode-btn"
                data-mode="local"
                data-active="false"
                aria-pressed={false}
                disabled={modeSwitching}
                title="关闭 Magpie 模式并切回本地 XDPool（不会关闭 Magpie 程序，保留配对与本地配置）"
                onClick={() => { setConfirmSwitchLocal(true) }}
              >
                Local 模式
              </button>
            </div>
            <span className="mhead-org">
              更新于 {fmtClock(lastSyncedAt)}
            </span>
          </div>
          <div className="mhead-actions" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button
              type="button"
              className="btn mp-privacy-btn"
              data-testid="xdpool-privacy-toggle"
              data-revealed={privacyRevealed ? 'true' : 'false'}
              title="切换非密钥账号标识的隐私打码状态（API Key 与 Token 始终保持打码）"
              onClick={() => { setPrivacyRevealed((v) => !v) }}
            >
              {privacyRevealed ? '隐私：临时显示' : '隐私：已打码'}
            </button>
            {bridgeUrl !== undefined ? (
              <a
                className="btn btn-primary"
                href={bridgeUrl}
                target="_blank"
                rel="noopener noreferrer"
                title={`打开本机 XDPool Bridge（配对、网关 Key、插件与数据迁移）(${bridgeUrl})`}
                style={{ color: 'var(--bg, #07130d)', textDecoration: 'none' }}
              >
                打开 XDPool Bridge
              </a>
            ) : (
              <button className="btn" type="button" disabled title="未检测到可用的 XDPool Bridge 地址">
                打开 XDPool Bridge
              </button>
            )}
          </div>
        </header>

        <div className="mbody">
          {confirmSwitchLocal && (
            <div className="mp-callout" data-tone="warn" data-testid="xdpool-confirm-local-switch">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <div>
                  <strong>确认切换到 Local 模式？</strong>
                  <div style={{ marginTop: 3 }}>
                    切换后模型请求将恢复走本地 XDPool；Magpie 配对信息、账号池、渠道与自动化配置均完整保留，不会关闭 Magpie 程序。
                  </div>
                </div>
                <div className="act" style={{ marginTop: 0 }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ color: 'var(--bg, #07130d)' }}
                    disabled={modeSwitching}
                    onClick={() => {
                      void (async () => {
                        setModeSwitching(true)
                        setFeedback(undefined)
                        try {
                          const res = await switchRunMode('local', settingsScope)
                          if (!res.ok) {
                            setConfirmSwitchLocal(false)
                            setFeedback({ tone: 'err', text: res.error ?? '切换到 Local 模式失败，已保留 Magpie 模式。' })
                            return
                          }
                          setConfirmSwitchLocal(false)
                          await onRefresh()
                        } finally {
                          setModeSwitching(false)
                        }
                      })()
                    }}
                  >
                    {modeSwitching ? '切换中…' : '确认切回 Local'}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={modeSwitching}
                    onClick={() => { setConfirmSwitchLocal(false) }}
                  >
                    取消
                  </button>
                </div>
              </div>
            </div>
          )}

          {!online && (
            <div className="mp-callout" data-tone="danger">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                <strong>Magpie 当前离线</strong>
                <span className="mp-badge" data-tone="danger">未连接</span>
              </div>
              <div>
                无法连接到 Magpie 控制面或 Gateway。DSH 不会静默回退到本地 Node；请确认 Magpie 正在运行，恢复后此面板会自动刷新。
              </div>
            </div>
          )}

          {feedback !== undefined && (
            <div className="mp-callout mp-toast" data-tone={feedback.tone === 'err' ? 'danger' : 'ok'}>
              <span>{feedback.text}</span>
              <button
                type="button"
                className="btn"
                style={{ padding: '2px 8px', fontSize: 11, flexShrink: 0 }}
                onClick={() => { setFeedback(undefined) }}
              >
                关闭
              </button>
            </div>
          )}

          {activeTab === 'gateway' && (
            <>
              <div className="mp-kpi-grid" style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}>
                <div className="mp-kpi-card">
                  <div className="mp-kpi-label">
                    <span>Magpie 网关</span>
                    <span className="mp-badge" data-tone={online ? 'ok' : 'danger'}>{online ? '运行中' : '离线'}</span>
                  </div>
                  <div className="mp-kpi-val" data-tone={online ? 'ok' : 'danger'}>
                    {online ? `在线 (${typeof gateway?.latencyMs === 'number' ? `${gateway.latencyMs}ms` : '—'})` : '离线'}
                  </div>
                  <div className="mp-kpi-sub">{gateway?.version ? `v${gateway.version}` : '本机回环网关'}</div>
                </div>
                <div className="mp-kpi-card">
                  <div className="mp-kpi-label">
                    <span>配对状态</span>
                    <span className="mp-badge" data-tone={paired ? 'ok' : 'warn'}>{paired ? '已授权' : '待配对'}</span>
                  </div>
                  <div className="mp-kpi-val">{paired ? '已配对' : '未配对'}</div>
                  <div className="mp-kpi-sub">协议 {status.health?.service?.protocol ?? '1.0'} · 策略 {status.providerMode ?? 'auto'}</div>
                </div>
                <div className="mp-kpi-card">
                  <div className="mp-kpi-label"><span>活跃模型目录</span></div>
                  <div className="mp-kpi-val">{status.catalog?.models ?? '—'}</div>
                  <div className="mp-kpi-sub">目录版本 {status.catalog?.revision ?? '—'}</div>
                </div>
                <div className="mp-kpi-card">
                  <div className="mp-kpi-label"><span>模型提供方</span></div>
                  <div className="mp-kpi-val">{status.provider ?? '—'}</div>
                  <div className="mp-kpi-sub">{gateway?.baseUrl ?? '—'}</div>
                </div>
              </div>

              <section className="sec">
                <div className="sec-head">
                  <div className="sec-title">连接与配对</div>
                  <span className="mp-badge">策略：{status.providerMode ?? 'auto'}</span>
                </div>
                <div className="mp-card">
                  <dl className="kv" style={{ marginTop: 0 }}>
                    <dt className="kv-k">Bridge 控制面</dt>
                    <dd className="kv-v mono">{status.controlUrl ?? '—'}</dd>
                    <dt className="kv-k">Magpie Gateway</dt>
                    <dd className="kv-v mono">{gateway?.baseUrl ?? '—'}</dd>
                    <dt className="kv-k">Magpie 版本</dt>
                    <dd className="kv-v mono">{gateway?.version ?? '—'}</dd>
                    <dt className="kv-k">协议 / 目录版本</dt>
                    <dd className="kv-v mono">{status.health?.service?.protocol ?? '1.0'} · {status.catalog?.revision ?? '—'}</dd>
                  </dl>
                  <div className="act" style={{ marginTop: 12 }}>
                    <button className="btn" type="button" disabled={busy || probing} onClick={() => { void onRefresh() }}>
                      {probing ? '刷新中…' : '刷新状态'}
                    </button>
                    {!paired ? (
                      <button className="btn btn-primary" type="button" disabled={busy || !online} onClick={() => { void startPairing() }}>
                        发起配对
                      </button>
                    ) : (
                      <button className="btn" type="button" disabled={busy} onClick={() => { void unpair() }}>
                        解除配对
                      </button>
                    )}
                    {bridgeUrl !== undefined && (
                      <button className="btn" type="button" onClick={() => { void handleCopyBridgeUrl() }}>
                        {copiedUrl ? '已复制 Bridge 地址' : '复制 Bridge 地址'}
                      </button>
                    )}
                  </div>
                  {pending !== undefined && (
                    <div className="mp-callout" data-tone="accent" style={{ marginTop: 12, marginBottom: 0 }}>
                      <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4 }}>配对码：<span className="mono">{pending.code}</span></div>
                      <div style={{ marginBottom: 8 }}>
                        请打开 XDPool Bridge（{bridgeUrl ?? status.controlUrl}），输入上方 6 位配对码并批准，再点击「检查配对结果」。
                      </div>
                      <button className="btn btn-primary" type="button" disabled={busy} onClick={() => { void checkPairing() }}>
                        检查配对结果
                      </button>
                    </div>
                  )}
                </div>
              </section>

              {paired && online && (
                <section className="sec">
                  <div className="sec-head">
                    <div className="sec-title">快捷操作</div>
                    <span className="mp-badge">直连 Magpie 正式接口</span>
                  </div>
                  <div className="mp-card">
                    <div className="act" style={{ marginTop: 0 }}>
                      <button
                        className="btn"
                        type="button"
                        disabled={busyKey !== undefined}
                        onClick={() => { void runAction('refresh', { id: 'refresh' }) }}
                      >
                        {busyKey === 'refresh' ? '刷新中…' : '刷新模型目录'}
                      </button>
                      <button
                        className="btn"
                        type="button"
                        disabled={busyKey !== undefined}
                        onClick={() => { void runAction('accounts.checkin', { id: 'accounts.checkin' }) }}
                      >
                        {busyKey === 'accounts.checkin' ? '签到中…' : 'WorkBuddy 立即签到'}
                      </button>
                      <button
                        className="btn"
                        type="button"
                        disabled={busyKey !== undefined}
                        onClick={() => { void runAction('accounts.refresh', { id: 'accounts.refresh' }) }}
                      >
                        {busyKey === 'accounts.refresh' ? '续期中…' : '续期订阅登录态'}
                      </button>
                    </div>
                  </div>
                </section>
              )}

              <section className="sec">
                <div className="sec-head">
                  <div className="sec-title">管理边界与入口</div>
                </div>
                <div className="mp-grid-2">
                  <div className="mp-subcard">
                    <div className="mp-subcard-title">
                      <span>XDPool Bridge</span>
                      <span className="mp-badge" data-tone="accent">网关与插件</span>
                    </div>
                    <div className="note" style={{ fontSize: 12 }}>
                      地址：<span className="mono">{bridgeUrl ?? '未就绪'}</span>。承载连接配对、Gateway Keys、Magpie 插件状态与跨端数据迁移边界。
                    </div>
                  </div>
                  <div className="mp-subcard">
                    <div className="mp-subcard-title">
                      <span>Magpie 原生桌面应用</span>
                      <span className="mp-badge">业务权威</span>
                    </div>
                    <div className="note" style={{ fontSize: 12 }}>
                      OAuth 登录、凭据配置、单账号管理与复杂路由规则编辑请在 Magpie 桌面应用或官方 <code>magpie</code> CLI 操作。
                    </div>
                  </div>
                </div>
              </section>
            </>
          )}

          {activeTab === 'pool' && (
            <section className="sec">
              {!paired || !online ? (
                <p className="note">请先确保 Magpie 在线且已完成配对。</p>
              ) : (
                <QuotaCenter
                  variant="fullscreen"
                  center={quotaCenter}
                  privacyRevealed={privacyRevealed}
                  bridgeUrl={bridgeUrl}
                  settingsScope={settingsScope}
                  section="all"
                />
              )}
            </section>
          )}

          {activeTab === 'aggregate' && (
            <section className="sec">
              <div className="sec-head">
                <div className="sec-title">
                  渠道与供应商管理 {providers !== undefined ? <span className="mp-badge" style={{ marginLeft: 6 }}>{providers.length} 个</span> : null}
                </div>
                <button
                  className="btn"
                  type="button"
                  disabled={!paired || !online || tabLoading}
                  onClick={() => { void loadProviders() }}
                >
                  {tabLoading ? '刷新中…' : '刷新列表'}
                </button>
              </div>
              <div className="mp-callout">
                <strong>精确模型测试说明：</strong>展开供应商可查看其下属模型并执行<strong>精确模型级连通测试</strong>（直连 <code>magpie provider test &lt;provider&gt; &lt;model&gt;</code>，禁止路由回退，执行前需二次确认，可能消耗少量额度）。API Key 与凭据始终保持打码。
              </div>

              {pendingModelTest !== undefined && (
                <div className="mp-callout" data-tone="warn">
                  <strong>确认发起模型级连通测试？</strong>
                  <div style={{ marginTop: 4 }}>
                    目标供应商：<code>{pendingModelTest.providerId}</code> · 目标模型：<code>{pendingModelTest.modelId}</code>。此操作会发送最小化真实模型请求，可能消耗少量额度，不会通过路由组回退到其他供应商。
                  </div>
                  <div className="act" style={{ marginTop: 10 }}>
                    <button
                      type="button"
                      className="btn btn-primary"
                      style={{ color: 'var(--bg, #07130d)' }}
                      disabled={busyKey !== undefined}
                      onClick={() => { void runExactModelTest(pendingModelTest.providerId, pendingModelTest.modelId) }}
                    >
                      确认测试
                    </button>
                    <button type="button" className="btn" onClick={() => { setPendingModelTest(undefined) }}>
                      取消
                    </button>
                  </div>
                </div>
              )}

              {!paired || !online ? (
                <p className="note">请先确保 Magpie 在线且已完成配对。</p>
              ) : (
                <>
                  <div className="mp-toolbar">
                    <input
                      type="search"
                      className="mp-input"
                      aria-label="搜索供应商"
                      placeholder="搜索供应商名称、ID 或主机…"
                      value={providerQuery}
                      onChange={(e) => { setProviderQuery(e.target.value) }}
                    />
                    <select
                      className="mp-select"
                      aria-label="按启用状态筛选"
                      value={providerStateFilter}
                      onChange={(e) => { setProviderStateFilter(e.target.value as 'all' | 'on' | 'off') }}
                    >
                      <option value="all">全部状态</option>
                      <option value="on">仅已启用</option>
                      <option value="off">仅已停用</option>
                    </select>
                  </div>

                  {providers === undefined ? (
                    <p className="note">正在读取 Magpie 供应商列表…</p>
                  ) : filteredProviders.length === 0 ? (
                    <p className="note">当前筛选条件下没有匹配的供应商。</p>
                  ) : (
                    <div className="mp-prov-list">
                      {filteredProviders.map((p) => {
                        const toggleKey = `toggle:${p.id}`
                        const modelsKey = `models:${p.id}`
                        const isOpen = expandedProviders.has(p.id)
                        const mState = providerModelsMap[p.id]
                        const mQuery = (providerModelFilter[p.id] ?? '').trim().toLowerCase()
                        const visibleModels = (mState?.models ?? []).filter((m) =>
                          mQuery === '' || `${m.modelId} ${m.displayName}`.toLowerCase().includes(mQuery),
                        )
                        return (
                          <div key={p.id} className="mp-prov-card">
                            <div className="mp-prov-head">
                              <div style={{ minWidth: 220, flex: '1 1 260px' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                                  <button
                                    type="button"
                                    className="btn"
                                    style={{ padding: '2px 7px', fontSize: 11 }}
                                    onClick={() => { toggleProviderExpand(p.id) }}
                                    title="展开或收起该供应商下属模型"
                                  >
                                    {isOpen ? '▾ 模型' : '▸ 模型'}
                                  </button>
                                  <strong style={{ fontSize: 13.5 }}>{p.name}</strong>
                                  <span className="mono note" style={{ fontSize: 11 }}>{p.id}</span>
                                  {p.custom && <span className="mp-badge">custom</span>}
                                  <span className="mp-badge" data-tone={p.enabled ? 'ok' : 'danger'}>
                                    <span className="mp-dot" aria-hidden="true" />
                                    {p.enabled ? '已启用' : '已停用'}
                                  </span>
                                </div>
                                <div className="mp-prov-meta">
                                  <span>{displayAuthSummary(p.authSummary, privacyRevealed)}</span>
                                  {p.activeModels !== null && p.totalModels !== null ? (
                                    <span className="mp-badge">已暴露 {p.activeModels} / 上游共 {p.totalModels}</span>
                                  ) : (p.modelsSummary ? <span className="mp-badge">{p.modelsSummary}</span> : null)}
                                </div>
                              </div>
                              <div className="act" style={{ marginTop: 0 }}>
                                <button
                                  className="btn"
                                  type="button"
                                  disabled={busyKey !== undefined}
                                  onClick={() => {
                                    void runAction(
                                      toggleKey,
                                      { id: 'provider.toggle', providerId: p.id, enabled: !p.enabled },
                                      loadProviders,
                                    )
                                  }}
                                >
                                  {busyKey === toggleKey ? '切换中…' : (p.enabled ? '停用' : '启用')}
                                </button>
                                <button
                                  className="btn"
                                  type="button"
                                  disabled={busyKey !== undefined || !p.enabled}
                                  onClick={() => {
                                    void runAction(modelsKey, { id: 'provider.models', providerId: p.id }, async () => {
                                      await loadProviders()
                                      if (isOpen) await loadProviderModels(p.id)
                                    })
                                  }}
                                >
                                  {busyKey === modelsKey ? '拉取中…' : '刷新模型'}
                                </button>
                              </div>
                            </div>

                            {isOpen && (
                              <div className="mp-model-drawer">
                                {mState?.loading ? (
                                  <div className="note" style={{ fontSize: 12 }}>正在读取 {p.id} 的模型列表…</div>
                                ) : mState?.error ? (
                                  <div className="err" style={{ fontSize: 12 }}>{mState.error}</div>
                                ) : (mState?.models.length ?? 0) === 0 ? (
                                  <div className="note" style={{ fontSize: 12 }}>当前未列出暴露模型。</div>
                                ) : (
                                  <>
                                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6, flexWrap: 'wrap' }}>
                                      <input
                                        type="search"
                                        className="mp-input"
                                        aria-label={`搜索 ${p.name} 模型`}
                                        placeholder={`筛选 ${p.name} 下属模型…`}
                                        value={providerModelFilter[p.id] ?? ''}
                                        onChange={(e) => {
                                          const val = e.target.value
                                          setProviderModelFilter((prev) => ({ ...prev, [p.id]: val }))
                                        }}
                                        style={{ padding: '4px 9px' }}
                                      />
                                      <span className="note" style={{ fontSize: 11 }}>
                                        CLI 返回 {mState?.models.length ?? 0} 个{(mState?.truncatedCount ?? 0) > 0 ? `（另有 ${mState?.truncatedCount} 个未展开）` : ''} · 显示 {Math.min(visibleModels.length, MAX_VISIBLE_PROVIDER_MODELS)} / {visibleModels.length}
                                      </span>
                                    </div>
                                    <div className="mp-model-list">
                                      {visibleModels.slice(0, MAX_VISIBLE_PROVIDER_MODELS).map((m) => {
                                        const rKey = `${p.id}/${m.modelId}`
                                        const reading = modelTestResults[rKey]
                                        const testingThis = busyKey === `mtest:${rKey}`
                                        return (
                                          <div key={m.fullId} className="mp-model-row">
                                            <div>
                                              <span className="mono">{m.modelId}</span>
                                              {m.displayName !== m.modelId && <span className="note" style={{ marginLeft: 7, fontSize: 11 }}>{m.displayName}</span>}
                                            </div>
                                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                              {reading !== undefined && (
                                                <span
                                                  className="mp-badge"
                                                  data-tone={reading.ok ? 'ok' : 'danger'}
                                                  title={`${reading.providerId}/${reading.modelId} · ${fmtIsoShort(reading.testedAt)} · ${reading.ok ? (reading.output ?? '') : (reading.error ?? '')}`}
                                                >
                                                  {reading.ok
                                                    ? `通过${typeof reading.latencyMs === 'number' ? ` · ${reading.latencyMs}ms` : ''} · ${fmtIsoShort(reading.testedAt)}`
                                                    : `失败 · ${(reading.error ?? '').slice(0, 32)} · ${fmtIsoShort(reading.testedAt)}`}
                                                </span>
                                              )}
                                              <button
                                                type="button"
                                                className="btn"
                                                style={{ padding: '2px 9px', fontSize: 11 }}
                                                disabled={!p.enabled || busyKey !== undefined}
                                                onClick={() => { setPendingModelTest({ providerId: p.id, modelId: m.modelId }) }}
                                              >
                                                {testingThis ? '测试中…' : '测试模型'}
                                              </button>
                                            </div>
                                          </div>
                                        )
                                      })}
                                    </div>
                                  </>
                                )}
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </>
              )}
            </section>
          )}

          {activeTab === 'routing' && (
            <>
              <section className="sec">
                <div className="sec-head">
                  <div className="sec-title">
                    路由可视化与策略控制 {groupsLoading ? <span className="note" style={{ fontWeight: 400, marginLeft: 6 }}>同步中…</span> : null}
                  </div>
                  <div className="act" style={{ marginTop: 0 }}>
                    <label style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <span className="note">模拟场景</span>
                      <select
                        className="mp-select"
                        aria-label="路由预测模拟场景"
                        value={simScenario}
                        onChange={(e) => { setSimScenario(e.target.value as SimScenario) }}
                        style={{ minWidth: 104, padding: '4px 8px' }}
                      >
                        {SIM_SCENARIOS.map((sc) => (
                          <option key={sc.id} value={sc.id}>{sc.label}</option>
                        ))}
                      </select>
                    </label>
                    <button
                      className="btn"
                      type="button"
                      disabled={groups === undefined || groups.length === 0}
                      onClick={() => { setExpandedGroups(new Set((groups ?? []).map((g) => g.id))) }}
                    >
                      展开全部
                    </button>
                    <button
                      className="btn"
                      type="button"
                      disabled={expandedGroups.size === 0}
                      onClick={() => { setExpandedGroups(new Set()) }}
                    >
                      全部折叠
                    </button>
                    <button
                      className="btn"
                      type="button"
                      disabled={!paired || !online || tabLoading}
                      onClick={() => { void loadRoutingAndCatalog(true) }}
                    >
                      {tabLoading ? '刷新中…' : '刷新路由组与目录'}
                    </button>
                  </div>
                </div>

                <div className="mp-callout">
                  <strong>路由预测边界（Dry-Run）：</strong>当前 Magpie 0.1.5685 尚未开放无计费路由 Dry-Run 解析接口。为严格遵守安全边界，DSH <strong>不会发出真实模型请求冒充预测</strong>，也不伪造账号级预测目标；已预留模拟场景与 Dry-Run 预测适配位，待下一版本 Magpie 内部管理插件提供真实 Dry-Run 接口后直接接入。
                </div>

                {lastStrategyChange !== undefined && (
                  <div className="mp-callout" data-tone="accent">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <strong>策略变更已确认：{lastStrategyChange.groupName}（{lastStrategyChange.groupId}）</strong>
                      <span className="note">{fmtClock(lastStrategyChange.at)}</span>
                    </div>
                    <div style={{ marginTop: 4 }}>
                      原策略：<code>{lastStrategyChange.prev}</code> → 新策略：<code>{lastStrategyChange.next}</code> · 场景：{SIM_SCENARIOS.find((s) => s.id === simScenario)?.label} · 真实 Dry-Run 账号级预测需下一版本 Magpie 管理插件支持。
                    </div>
                  </div>
                )}

                {!paired || !online ? (
                  <p className="note">请先确保 Magpie 在线且已完成配对。</p>
                ) : groups === undefined ? (
                  <p className="note">正在读取路由组…</p>
                ) : groups.length === 0 ? (
                  <p className="note">当前没有已配置的路由组。</p>
                ) : (
                  <div className="mp-group-list">
                    {groups.map((g) => {
                      const rk = `routing:${g.id}`
                      const isGroupOpen = expandedGroups.has(g.id)
                      const servedMembers = g.members.filter((m) => m.served)
                      const blockedMembers = g.members.filter((m) => !m.served)
                      const isOrderedStrategy = g.strategy === 'order'
                      return (
                        <div key={g.id} className="mp-group-card">
                          <div className="mp-group-head">
                            <div
                              role="button"
                              tabIndex={0}
                              onClick={() => {
                                setExpandedGroups((prev) => {
                                  const next = new Set(prev)
                                  if (next.has(g.id)) next.delete(g.id)
                                  else next.add(g.id)
                                  return next
                                })
                              }}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault()
                                  setExpandedGroups((prev) => {
                                    const next = new Set(prev)
                                    if (next.has(g.id)) next.delete(g.id)
                                    else next.add(g.id)
                                    return next
                                  })
                                }
                              }}
                              style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', flexWrap: 'wrap' }}
                            >
                              <span className="mp-chev" aria-hidden="true">{isGroupOpen ? '▾' : '▸'}</span>
                              <strong style={{ fontSize: 13.5 }}>{g.name}</strong>
                              <span className="mono note" style={{ fontSize: 11 }}>{g.fullId}</span>
                              <span className="mp-badge" data-tone={servedMembers.length > 0 ? 'ok' : 'danger'}>
                                可用 {servedMembers.length}/{g.members.length}
                              </span>
                              {g.rulesCount > 0 && <span className="mp-badge" data-tone="accent">{g.rulesCount} 条规则</span>}
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              {g.usedBy && <span className="mp-badge" data-tone="ok">{g.usedBy}</span>}
                              <label style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                                <span className="note">调度策略</span>
                                <select
                                  className="mp-select"
                                  aria-label={`${g.name} 路由策略`}
                                  value={ROUTING_STRATEGIES.includes(g.strategy as typeof ROUTING_STRATEGIES[number]) ? g.strategy : 'pace'}
                                  disabled={busyKey !== undefined}
                                  style={{ minWidth: 88, padding: '3px 7px' }}
                                  onChange={(e) => {
                                    const nextStrategy = e.target.value
                                    const prevStrategy = g.strategy
                                    void runAction(
                                      rk,
                                      { id: 'group.routing', groupId: g.id, routing: nextStrategy },
                                      async () => {
                                        await loadRoutingAndCatalog(false)
                                        setLastStrategyChange({
                                          groupId: g.fullId,
                                          groupName: g.name,
                                          prev: prevStrategy,
                                          next: nextStrategy,
                                          at: Date.now(),
                                        })
                                      },
                                    )
                                  }}
                                >
                                  {ROUTING_STRATEGIES.map((s) => (
                                    <option key={s} value={s}>{s}</option>
                                  ))}
                                </select>
                              </label>
                            </div>
                          </div>

                          {/* Visual Flow Pipeline (vertical node rail) */}
                          {isGroupOpen && (
                            <div className="mp-flow">
                              <div className="mp-flow-node" data-accent="true">
                                <span className="mp-flow-step" aria-hidden="true">01</span>
                                <div className="mp-flow-title">
                                  <span>请求进入</span>
                                  <span className="mp-badge">{g.fullId}</span>
                                  <span className="mp-badge" data-tone="accent">场景：{SIM_SCENARIOS.find((s) => s.id === simScenario)?.label}</span>
                                </div>
                              </div>

                              <div className="mp-flow-node">
                                <span className="mp-flow-step" aria-hidden="true">02</span>
                                <div className="mp-flow-title">
                                  <span>条件分支与规则匹配</span>
                                  <span className="mp-badge">{g.rulesCount} 条规则</span>
                                </div>
                                {Array.isArray(g.rules) && g.rules.length > 0 ? (
                                  <div className="mp-branch-list">
                                    {g.rules.map((rule, rIdx) => (
                                      <div key={rIdx} className="mp-branch-item mono">
                                        分支 {rIdx + 1} · {rule}
                                      </div>
                                    ))}
                                  </div>
                                ) : g.rulesCount > 0 ? (
                                  <div className="mp-flow-desc">已配置 {g.rulesCount} 条规则（规则明细暂未拉取，可点击刷新重试）</div>
                                ) : (
                                  <div className="mp-flow-desc">无条件分支，直接进入策略调度</div>
                                )}
                              </div>

                              <div className="mp-flow-node" data-accent="true">
                                <span className="mp-flow-step" aria-hidden="true">03</span>
                                <div className="mp-flow-title">
                                  <span>调度策略</span>
                                  <span className="mp-badge" data-tone="accent">{g.strategy || 'pace'}</span>
                                </div>
                                <div className="mp-flow-desc">
                                  {isOrderedStrategy
                                    ? `顺序回退链（可用 ${servedMembers.length} / 总计 ${g.members.length}）`
                                    : `候选成员（可用 ${servedMembers.length} / 总计 ${g.members.length} · 运行时动态调度，列表顺序不代表固定回退序）`}
                                </div>
                                <div className="mp-cand-pool">
                                  {servedMembers.slice(0, 10).map((m, idx) => (
                                    <span key={`${m.id}-${idx}`} className="mp-cand mono" data-primary={isOrderedStrategy && idx === 0 ? 'true' : undefined}>
                                      {isOrderedStrategy ? `#${idx + 1} ` : ''}{m.id}
                                    </span>
                                  ))}
                                  {servedMembers.length > 10 && <span className="mp-cand">+{servedMembers.length - 10} 个候选</span>}
                                  {blockedMembers.map((m, idx) => (
                                    <span key={`blk-${m.id}-${idx}`} className="mp-cand mono" data-blocked="true" title={m.reason ?? '不可用'}>
                                      ✕ {m.id} ({m.reason ?? '不可用'})
                                    </span>
                                  ))}
                                </div>
                              </div>

                              <div className="mp-flow-node">
                                <span className="mp-flow-step" aria-hidden="true">04</span>
                                <div className="mp-flow-title">
                                  <span>账号选择与模型响应</span>
                                  <span className="mp-badge">运行时动态选号</span>
                                </div>
                                <div className="mp-flow-desc">
                                  由 Magpie 按实时额度与可用性动态选号（Dry-Run 账号级预测待下一版本管理插件接入）
                                </div>
                              </div>
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </section>

              <section className="sec">
                <div className="sec-head">
                  <div className="sec-title">当前活跃模型目录</div>
                  <span className="mp-badge">{catalogModels?.length ?? 0} 个</span>
                </div>
                {catalogModels !== undefined && catalogModels.length > 0 ? (
                  <div className="mp-cat-list">
                    {catalogModels.map((m) => (
                      <div key={m.id} className="mp-cat-row">
                        <div>
                          <strong style={{ fontSize: 13 }}>{m.displayName}</strong>{' '}
                          <span className="mono note" style={{ fontSize: 11 }}>{m.id}</span>
                        </div>
                        <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                          <span className="mp-badge">{m.provider}</span>
                          {m.contextWindow !== null && <span className="mp-badge">{fmtTokens(m.contextWindow)} ctx</span>}
                          {m.reasoning && <span className="mp-badge" data-tone="accent">推理{m.reasoningLevels.length > 0 ? ` (${m.reasoningLevels.join('/')})` : ''}</span>}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="note">暂无活跃模型目录。</p>
                )}
              </section>
            </>
          )}

          {activeTab === 'ledger' && (
            <section className="sec">
              {!paired || !online ? (
                <p className="note">请先确保 Magpie 在线且已完成配对。</p>
              ) : (
                <QuotaCenter
                  variant="fullscreen"
                  center={quotaCenter}
                  privacyRevealed={privacyRevealed}
                  bridgeUrl={bridgeUrl}
                  settingsScope={settingsScope}
                  section="usage"
                />
              )}
            </section>
          )}

          {activeTab === 'backup' && (
            <section className="sec">
              <div className="sec-head">
                <div className="sec-title">本地数据保留与只读迁移预检（Dry-Run）</div>
                <div className="act" style={{ marginTop: 0 }}>
                  <button
                    className="btn"
                    type="button"
                    disabled={tabLoading}
                    onClick={() => { void loadMigrationPlan() }}
                  >
                    {tabLoading ? '扫描中…' : '重新扫描'}
                  </button>
                  {bridgeUrl !== undefined && (
                    <a
                      className="btn"
                      href={bridgeUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ textDecoration: 'none' }}
                    >
                      前往 XDPool Bridge ↗
                    </a>
                  )}
                </div>
              </div>
              <div className="mp-callout">
                <strong>安全边界：</strong>本页仅提供<strong>只读 Dry-Run 迁移预检</strong>，绝不默认导出明文凭据，不修改或删除本地 XDPool 数据。在插件配置中关闭 <code>magpieMode</code> 即可无损恢复 Local 模式的完整本地备份与导出功能。
              </div>
              {migrationDoc !== undefined ? (
                <>
                  <div className="mp-status-list">
                    <div className="mp-status-row">
                      <span className="mp-status-k">本次扫描范围</span>
                      <span className="mp-status-v">
                        <span className="mono">{migrationDoc.plan.sourcePath}</span>
                        <span className="mp-badge">仅 API Key 聚合配置</span>
                      </span>
                    </div>
                    <div className="mp-status-row">
                      <span className="mp-status-k">未纳入预检项</span>
                      <span className="mp-status-v">
                        <span>OAuth 账号会话、本地缓存与历史加密备份</span>
                        <span className="mp-badge" data-tone="warn">未扫描（不计为 0）</span>
                      </span>
                    </div>
                    <div className="mp-status-row">
                      <span className="mp-status-k">聚合文件状态</span>
                      <span className="mp-status-v">
                        <span>
                          {migrationDoc.localPresent
                            ? '已完整保留（只读未改动）'
                            : '未发现 aggregate.json（不代表 .xdpool 目录无其他本地数据）'}
                        </span>
                        <span className="mp-badge" data-tone={migrationDoc.localPresent ? 'ok' : undefined}>
                          {migrationDoc.localPresent ? '已保留' : '未发现'}
                        </span>
                      </span>
                    </div>
                    {migrationDoc.localPresent && (
                      <div className="mp-status-row">
                        <span className="mp-status-k">预检分类汇总</span>
                        <span className="mp-status-v">
                          <span className="mp-badge" data-tone="ok">可导入 {migrationDoc.plan.counts.import ?? 0}</span>
                          <span className="mp-badge">已有跳过 {migrationDoc.plan.counts.skip ?? 0}</span>
                          <span className="mp-badge" data-tone="warn">需人工原生登录 {migrationDoc.plan.counts.unsupported ?? 0}</span>
                        </span>
                      </div>
                    )}
                  </div>
                  {migrationDoc.plan.items.length > 0 && (
                    <div className="mp-cat-list" style={{ marginTop: 10 }}>
                      {migrationDoc.plan.items.map((item) => (
                        <div key={item.id} className="mp-cat-row">
                          <div>
                            <strong className="mono" style={{ fontSize: 12.5 }}>{item.providerId}</strong>
                            <div className="note" style={{ marginTop: 2, fontSize: 11.5 }}>{item.reason}</div>
                          </div>
                          <span
                            className="mp-badge"
                            data-tone={item.decision === 'import' ? 'ok' : item.decision === 'unsupported' ? 'warn' : undefined}
                          >
                            {item.decision}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <p className="note">正在扫描本地配置保留状态…</p>
              )}
            </section>
          )}
        </div>
      </main>
    </PoolShell>
  )
}
