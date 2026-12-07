/**
 * Shared state & actions hook for the unified XDPool Quota Center.
 *
 * Used identically by BOTH the bottom-dock small window (`MagpieAwareCreditDot`)
 * and the main-panel large screen (`MagpieAwareCard`) so both views always
 * render the exact same data, expiry sorting, check-in status, and Magpie usage
 * breakdowns.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  buildChannelHierarchy,
  buildExpiringQueues,
  DEFAULT_EXPIRING_DAYS,
  pickDockChannel,
  type RawAccountEntry,
  type RawQuotaEntry,
} from './quota-aggregate.ts'
import type { MagpieUsage } from '../backend/protocol.ts'
import {
  POOL_MAGPIE_ACCOUNTS_PATH,
  POOL_MAGPIE_ACTION_PATH,
  POOL_MAGPIE_GROUPS_PATH,
  POOL_MAGPIE_QUOTAS_PATH,
  POOL_MAGPIE_USAGE_PATH,
} from '../status-paths.ts'

export type QuotaUsagePeriod = 'today' | '7d' | '30d'

export interface CheckinStatus {
  state: 'idle' | 'running' | 'done' | 'error'
  at?: number
  message?: string
}

export interface QuotaGroupSummary {
  id: string
  fullId: string
  name: string
  strategy: string
  usedBy: string
  members: Array<{ id: string; served: boolean; reason?: string }>
}

export interface UseQuotaCenterOptions {
  enabled: boolean
  pollIntervalMs?: number
  loadGroups?: boolean
}

export function useQuotaCenter({
  enabled,
  pollIntervalMs = 30_000,
  loadGroups = false,
}: UseQuotaCenterOptions) {
  const [quotas, setQuotas] = useState<RawQuotaEntry[] | undefined>(undefined)
  const [accounts, setAccounts] = useState<RawAccountEntry[] | undefined>(undefined)
  const [groups, setGroups] = useState<QuotaGroupSummary[] | undefined>(undefined)
  const [usagePeriod, setUsagePeriod] = useState<QuotaUsagePeriod>('today')
  const [usageMap, setUsageMap] = useState<Partial<Record<QuotaUsagePeriod, MagpieUsage>>>({})
  const [loadingQuotas, setLoadingQuotas] = useState(false)
  const [loadingUsage, setLoadingUsage] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | undefined>(undefined)
  const [checkinByProvider, setCheckinByProvider] = useState<Record<string, CheckinStatus>>({})

  const fetchQuotasAndAccounts = useCallback(async (live = false) => {
    if (!enabled) return
    setLoadingQuotas(true)
    setError(undefined)
    try {
      const [accRes, qRes] = await Promise.all([
        fetch(POOL_MAGPIE_ACCOUNTS_PATH, { cache: 'no-store' }),
        fetch(live ? POOL_MAGPIE_QUOTAS_PATH : `${POOL_MAGPIE_QUOTAS_PATH}?kept=1`, { cache: 'no-store' }),
      ])
      if (accRes.ok) {
        const body = await accRes.json() as { ok?: boolean; accounts?: RawAccountEntry[] }
        if (body.ok && Array.isArray(body.accounts)) setAccounts(body.accounts)
      }
      if (qRes.ok) {
        const body = await qRes.json() as { ok?: boolean; quotas?: RawQuotaEntry[] }
        if (body.ok && Array.isArray(body.quotas)) {
          setQuotas(body.quotas)
          setLastUpdatedAt(Date.now())
        }
      } else {
        const err = await qRes.json().catch(() => ({})) as { error?: { message?: string } }
        setError(err.error?.message ?? `读取额度失败 (HTTP ${qRes.status})`)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoadingQuotas(false)
    }
  }, [enabled])

  const fetchUsage = useCallback(async (period: QuotaUsagePeriod) => {
    if (!enabled) return
    setLoadingUsage(true)
    try {
      const res = await fetch(`${POOL_MAGPIE_USAGE_PATH}?period=${encodeURIComponent(period)}`, { cache: 'no-store' })
      if (!res.ok) return
      const body = await res.json() as { ok?: boolean; usage?: MagpieUsage }
      if (body.ok && body.usage !== undefined) {
        setUsageMap((prev) => ({ ...prev, [period]: body.usage }))
      }
    } catch {
      // Keep last known usage snapshot
    } finally {
      setLoadingUsage(false)
    }
  }, [enabled])

  const fetchGroups = useCallback(async () => {
    if (!enabled || !loadGroups) return
    try {
      const res = await fetch(POOL_MAGPIE_GROUPS_PATH, { cache: 'no-store' })
      if (!res.ok) return
      const body = await res.json() as { ok?: boolean; groups?: QuotaGroupSummary[] }
      if (body.ok && Array.isArray(body.groups)) setGroups(body.groups)
    } catch {}
  }, [enabled, loadGroups])

  const refreshAll = useCallback(async (liveQuotas = false) => {
    if (!enabled) return
    await Promise.all([
      fetchQuotasAndAccounts(liveQuotas),
      fetchUsage('today'),
      fetchUsage('7d'),
      ...(usagePeriod === '30d' ? [fetchUsage('30d')] : []),
      ...(loadGroups ? [fetchGroups()] : []),
    ])
  }, [enabled, fetchQuotasAndAccounts, fetchUsage, usagePeriod, loadGroups, fetchGroups])

  useEffect(() => {
    if (!enabled) return
    void fetchQuotasAndAccounts(false)
    void fetchUsage('today')
    void fetchUsage('7d')
    if (loadGroups) void fetchGroups()
    if (pollIntervalMs <= 0) return
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      void fetchQuotasAndAccounts(false)
      void fetchUsage(usagePeriod)
    }, pollIntervalMs)
    return () => { window.clearInterval(timer) }
  }, [enabled, pollIntervalMs, fetchQuotasAndAccounts, fetchUsage, fetchGroups, loadGroups, usagePeriod])

  useEffect(() => {
    if (!enabled) return
    if (usageMap[usagePeriod] === undefined) {
      void fetchUsage(usagePeriod)
    }
  }, [enabled, usagePeriod, usageMap, fetchUsage])

  const runCheckin = useCallback(async (provider: string) => {
    const key = provider.trim().toLowerCase()
    if (checkinByProvider[key]?.state === 'running') return
    setCheckinByProvider((prev) => ({ ...prev, [key]: { state: 'running' } }))
    try {
      const res = await fetch(POOL_MAGPIE_ACTION_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'accounts.checkin' }),
      })
      const body = await res.json().catch(() => ({})) as {
        ok?: boolean
        result?: { output?: string }
        error?: { message?: string }
      }
      if (!res.ok || body.ok !== true) {
        throw new Error(body.error?.message ?? `签到失败 (HTTP ${res.status})`)
      }
      setCheckinByProvider((prev) => ({
        ...prev,
        [key]: { state: 'done', at: Date.now(), message: body.result?.output || '签到完成' },
      }))
      await fetchQuotasAndAccounts(true)
    } catch (err) {
      setCheckinByProvider((prev) => ({
        ...prev,
        [key]: { state: 'error', at: Date.now(), message: err instanceof Error ? err.message : String(err) },
      }))
    }
  }, [checkinByProvider, fetchQuotasAndAccounts])

  const channels = useMemo(() => buildChannelHierarchy({
    quotas: quotas ?? [],
    accounts: accounts ?? [],
    expiringDays: DEFAULT_EXPIRING_DAYS,
  }), [quotas, accounts])

  // One queue per unit dimension: credits never sort against tokens, requests or
  // vendor custom units. `expiringQueue` stays the credits queue for back-compat.
  const expiringQueues = useMemo(() => buildExpiringQueues(channels), [channels])
  const dockSelection = useMemo(() => pickDockChannel(channels), [channels])

  return {
    quotas,
    accounts,
    channels,
    expiringQueues,
    expiringQueue: expiringQueues.credits,
    dockChannel: dockSelection.channel,
    dockBasis: dockSelection.basis,
    groups,
    usagePeriod,
    setUsagePeriod,
    usageMap,
    activeUsage: usageMap[usagePeriod],
    todayUsage: usageMap.today,
    weekUsage: usageMap['7d'],
    loadingQuotas,
    loadingUsage,
    error,
    lastUpdatedAt,
    checkinByProvider,
    refreshAll,
    fetchQuotasAndAccounts,
    fetchUsage,
    runCheckin,
  }
}
