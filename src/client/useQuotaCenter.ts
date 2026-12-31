/**
 * Shared state & actions hook for the unified XDPool Quota Center (P3).
 *
 * All Bridge reads/actions now delegate to the single process-wide
 * `BridgeSnapshotStore` (`useBridgeSnapshotStore`):
 *   - NO per-component `setInterval` polling (no 30s quota / 15s status timers);
 *   - default load once on open + explicit user refresh; hidden tabs never auto-fetch;
 *   - check-in calls Bridge global check-in and NEVER pulls live quotas afterwards;
 *   - transport/auth failures keep the previous snapshot numbers (marked stale).
 *
 * Legacy fields (`channels`, `expiringQueues`, `dockChannel`, ...) remain derived
 * with strict per-unit separation so dock hover previews and non-bridge fallback
 * keep working without duplicating fetches.
 */

import { useCallback, useMemo, useState } from 'react'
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
  selectDimmed,
  selectEffectiveSnapshot,
  useBridgeSnapshotStore,
  type BridgePanelModel,
  type BridgeSnapshotStore,
  type BridgeSnapshotStoreState,
} from './bridge-snapshot-store.ts'
import { toQuotaCenterVM, type BridgeQuotaSnapshot, type QuotaCenterVM } from '../shared/quota-contract/index.ts'

export type { BridgePanelActions, BridgePanelModel } from './bridge-snapshot-store.ts'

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
  enabled?: boolean
  /** Legacy option retained for call-site compatibility; ignored so polling cannot reappear per component. */
  pollIntervalMs?: number
  loadGroups?: boolean
  /** Optional isolated store (defaults to shared singleton; used by offline unit tests). */
  store?: BridgeSnapshotStore
}

/**
 * Project a v1 snapshot into legacy `RawQuotaEntry[]` ONLY for unit-separated hover totals.
 * Never mixes units: each metric window keeps its own `unit` (`credits`/`tokens`/`requests`).
 */
export function projectSnapshotToLegacyQuotas(snapshot: BridgeQuotaSnapshot | null): RawQuotaEntry[] {
  if (snapshot === null) return []
  const readAt = snapshot.source.fetchedAt ?? snapshot.generatedAt
  return snapshot.groups.map((group) => ({
    provider: group.providerId ?? group.id,
    name: group.title,
    kind: 'bridge-v1',
    readAt,
    windows: group.metrics.map((m) => {
      const limit = m.bar?.limit ?? null
      const remaining = m.value
      const hasLimit = limit !== null && Number.isFinite(limit) && limit > 0
      const absoluteRemainingOnly = !hasLimit && typeof remaining === 'number' && Number.isFinite(remaining) && remaining >= 0
      return {
        name: m.label,
        used: null,
        // `resolveAmounts` interprets `amount` as absolute used within `limit`;
        // without a limit, `remaining` carries the absolute remaining amount directly.
        ...(hasLimit && remaining !== null ? { amount: Math.max(0, limit - remaining) } : {}),
        remaining: absoluteRemainingOnly ? remaining : null,
        limit,
        unit: m.unit,
        resetsAt: m.expiresAt ?? null,
        display: m.value === null ? '未知' : String(m.value),
        ...(m.estimated !== undefined ? { estimated: m.estimated } : {}),
      }
    }),
  }))
}

function projectCheckinByProvider(state: BridgeSnapshotStoreState): Record<string, CheckinStatus> {
  if (state.checkingIn) return { '*global': { state: 'running' } }
  if (state.lastCheckinResult === null) return {}
  return {
    '*global': {
      state: state.lastCheckinResult.ok ? 'done' : 'error',
      at: Date.parse(state.lastCheckinResult.at),
      message: state.lastCheckinResult.text,
    },
  }
}

export function useQuotaCenter({
  enabled: _enabled = true,
  pollIntervalMs: _pollIntervalMs,
  loadGroups: _loadGroups = false,
  store,
}: UseQuotaCenterOptions = {}) {
  const { state, store: targetStore } = useBridgeSnapshotStore(store)
  const [usagePeriod, setUsagePeriod] = useState<QuotaUsagePeriod>('today')
  const [usageMap] = useState<Partial<Record<QuotaUsagePeriod, MagpieUsage>>>({})

  const effectiveSnapshot = useMemo(() => selectEffectiveSnapshot(state), [state])
  const vm: QuotaCenterVM | null = useMemo(
    () => (effectiveSnapshot !== null ? toQuotaCenterVM(effectiveSnapshot) : null),
    [effectiveSnapshot],
  )
  const dimmed = selectDimmed(state, vm)

  const bridgeActions = useMemo(() => ({
    refresh: (live = false) => targetStore.refresh({ live, origin: 'user' }),
    checkin: () => targetStore.checkin(),
    resetHandshake: () => targetStore.resetHandshake(),
    startPairing: (controlUrl?: string) => targetStore.startPairing(controlUrl),
    pollPairing: (requestId?: string) => targetStore.pollPairing(requestId),
    loadGoldenFixture: (key: string) => targetStore.loadGoldenFixture(key),
    loadFixtureText: (text: string, label?: string) => targetStore.loadFixture(text, label),
    clearFixture: () => targetStore.clearFixture(),
    exportDiagnostic: () => targetStore.exportDiagnostic(),
  }), [targetStore])

  const bridge: BridgePanelModel = useMemo(() => ({
    state,
    vm,
    dimmed,
    actions: bridgeActions,
  }), [state, vm, dimmed, bridgeActions])

  // Legacy projections for dock hover / back-compat consumers (derived, zero extra network calls).
  const quotas = useMemo(() => projectSnapshotToLegacyQuotas(effectiveSnapshot), [effectiveSnapshot])
  const accounts = useMemo<RawAccountEntry[]>(() => {
    if (effectiveSnapshot === null) return []
    return effectiveSnapshot.groups.flatMap((group) => (group.accounts ?? []).map((acc) => ({
      provider: group.providerId ?? group.id,
      id: acc.id,
      label: acc.label,
      kind: 'bridge-v1',
      enabled: true,
    })))
  }, [effectiveSnapshot])

  const channels = useMemo(() => buildChannelHierarchy({
    quotas,
    accounts,
    expiringDays: DEFAULT_EXPIRING_DAYS,
  }), [quotas, accounts])
  const expiringQueues = useMemo(() => buildExpiringQueues(channels), [channels])
  const dockSelection = useMemo(() => pickDockChannel(channels), [channels])
  const checkinByProvider = useMemo(() => projectCheckinByProvider(state), [state])

  const refreshAll = useCallback(async (liveQuotas = false) => {
    await bridgeActions.refresh(liveQuotas)
  }, [bridgeActions])

  const fetchQuotasAndAccounts = useCallback(async (live = false) => {
    await bridgeActions.refresh(live)
  }, [bridgeActions])

  const fetchUsage = useCallback(async (_period: QuotaUsagePeriod) => {
    // Bridge v0.3 does not expose a multi-period usage route; keep last-known usage untouched.
  }, [])

  const runCheckin = useCallback(async (_provider: string) => {
    // Global WorkBuddy check-in on Bridge; store never triggers follow-up live quotas fetch.
    await bridgeActions.checkin()
  }, [bridgeActions])

  const loadingQuotas = state.loading || state.refreshing
  const error = state.errorMessage ?? undefined
  const lastUpdatedAt = state.lastAttemptAt !== null ? Date.parse(state.lastAttemptAt) : undefined
  const activeUsage = usageMap[usagePeriod]
  const todayUsage = usageMap.today
  const weekUsage = usageMap['7d']
  const expiringQueue = expiringQueues.credits

  // P0 #1: stable object identity across unrelated re-renders so consumers' effects
  // depending on `center` (or `center.refreshAll`) never self-trigger a request storm.
  return useMemo(() => ({
    quotas,
    accounts,
    channels,
    expiringQueues,
    expiringQueue,
    dockChannel: dockSelection.channel,
    dockBasis: dockSelection.basis,
    groups: undefined as QuotaGroupSummary[] | undefined,
    usagePeriod,
    setUsagePeriod,
    usageMap,
    activeUsage,
    todayUsage,
    weekUsage,
    loadingQuotas,
    loadingUsage: false,
    error,
    lastUpdatedAt,
    checkinByProvider,
    refreshAll,
    fetchQuotasAndAccounts,
    fetchUsage,
    runCheckin,
    /** Effective Bridge v1 snapshot (fixture override -> client-stale marked live snapshot). */
    snapshot: effectiveSnapshot,
    /** Bridge v1 model (state, vm, dimmed, actions) rendered inside QuotaCenter's own layout. */
    bridge,
    snapshotStore: targetStore,
  }), [
    quotas, accounts, channels, expiringQueues, expiringQueue,
    dockSelection.channel, dockSelection.basis,
    usagePeriod, setUsagePeriod, usageMap, activeUsage, todayUsage, weekUsage,
    loadingQuotas, error, lastUpdatedAt, checkinByProvider,
    refreshAll, fetchQuotasAndAccounts, fetchUsage, runCheckin,
    effectiveSnapshot, bridge, targetStore,
  ])
}
