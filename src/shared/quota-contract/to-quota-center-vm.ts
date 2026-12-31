/**
 * BridgeQuotaSnapshot v1 -> flat, render-friendly ViewModel for QuotaCenter.
 *
 * Pure derivation only: stale/offline states dim and annotate, never zero out metrics.
 */

import type { BridgeErrorCode, BridgeQuotaSnapshot, CheckinState, QuotaGroup, QuotaMetric, QuotaAction } from './schema.ts'

export const UNKNOWN_TEXT = '未知'

export interface MetricVM {
  id: string
  label: string
  value: number | null
  valueText: string
  unit: QuotaMetric['unit']
  unitLabel?: string
  expiryKind?: QuotaMetric['expiryKind']
  expiresAt?: string | null
  estimated?: boolean
  bar: {
    used: number | null
    limit: number | null
    remaining: number | null
    percent: number | null
    percentText: string
  } | null
  badge: QuotaMetric['badge'] | null
}

export interface ActionVM {
  id: string
  label: string
  scope: QuotaAction['scope']
  disabled: boolean
  disabledReason: string | null
  cooldownUntil: string | null
  checkinState: CheckinState | null
}

export interface GroupVM {
  id: string
  title: string
  providerId?: string
  status: QuotaGroup['status']
  detail: string | null
  errorCode: BridgeErrorCode | null
  dimmed: boolean
  metrics: MetricVM[]
  actions: ActionVM[]
  accounts: Array<{ id: string; label: string; checkinState: CheckinState }>
}

export interface QuotaCenterBannerVM {
  tone: 'warn' | 'bad'
  kind: 'stale' | 'error'
  text: string
  lastGoodAt: string | null
}

export interface QuotaCenterVM {
  snapshotId: string
  generatedAt: string
  lastGoodAt: string | null
  stale: boolean
  dimmed: boolean
  banner: QuotaCenterBannerVM | null
  groups: GroupVM[]
  /** Convenience flattened metric list for single-list layouts. */
  metrics: Array<MetricVM & { groupId: string }>
}

export function formatQuotaNumber(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return UNKNOWN_TEXT
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10)
}

function findGroupError(snapshot: BridgeQuotaSnapshot): BridgeErrorCode | undefined {
  if (snapshot.source.staleReason !== undefined && (snapshot.source.staleReason === 'AUTH_INVALID' || snapshot.source.staleReason === 'UNREACHABLE')) {
    return snapshot.source.staleReason
  }
  for (const g of snapshot.groups) {
    if (g.errorCode === 'AUTH_INVALID' || g.errorCode === 'UNREACHABLE') return g.errorCode
  }
  return undefined
}

export function toQuotaCenterVM(snapshot: BridgeQuotaSnapshot, options: { nowMs?: number } = {}): QuotaCenterVM {
  const nowMs = options.nowMs ?? Date.now()
  const stale = snapshot.source.stale === true
  const hardError = findGroupError(snapshot)
  const dimmed = stale || hardError === 'AUTH_INVALID' || hardError === 'UNREACHABLE'
  const lastGoodAt = snapshot.source.lastGoodAt

  let banner: QuotaCenterBannerVM | null = null
  if (stale) {
    banner = {
      tone: 'warn',
      kind: 'stale',
      lastGoodAt,
      text: `数据非实时（连接中断），显示上次成功结果；上次更新于 ${lastGoodAt ?? '未知'}`,
    }
  } else if (hardError !== undefined) {
    banner = {
      tone: 'bad',
      kind: 'error',
      lastGoodAt,
      text: `${hardError === 'AUTH_INVALID' ? '鉴权失效，请重新配对' : 'Bridge 暂时不可达'}；上次更新于 ${lastGoodAt ?? '未知'}`,
    }
  }

  const groups: GroupVM[] = snapshot.groups.map((group) => {
    const groupDimmed = dimmed || group.errorCode === 'AUTH_INVALID' || group.errorCode === 'UNREACHABLE'
    return {
      id: group.id,
      title: group.title,
      ...(group.providerId !== undefined ? { providerId: group.providerId } : {}),
      status: group.status,
      detail: group.detail ?? null,
      errorCode: group.errorCode ?? null,
      dimmed: groupDimmed,
      metrics: group.metrics.map((m): MetricVM => {
        const base: MetricVM = {
          id: m.id,
          label: m.label,
          value: m.value,
          valueText: formatQuotaNumber(m.value),
          unit: m.unit,
          bar: m.bar === undefined ? null : {
            used: m.bar.used,
            limit: m.bar.limit,
            remaining: m.bar.remaining,
            percent: m.bar.percent,
            percentText: m.bar.percent === null || !Number.isFinite(m.bar.percent) ? UNKNOWN_TEXT : `${Math.round(m.bar.percent)}%`,
          },
          badge: m.badge ?? null,
        }
        if (m.unitLabel !== undefined) base.unitLabel = m.unitLabel
        if (m.expiryKind !== undefined) base.expiryKind = m.expiryKind
        if (m.expiresAt !== undefined) base.expiresAt = m.expiresAt
        if (m.estimated !== undefined) base.estimated = m.estimated
        return base
      }),
      actions: group.actions.map((a): ActionVM => {
        const cooling = a.cooldownUntil !== undefined && a.cooldownUntil !== null
          && Number.isFinite(Date.parse(a.cooldownUntil)) && Date.parse(a.cooldownUntil) > nowMs
        return {
          id: a.id,
          label: a.label,
          scope: a.scope,
          disabled: a.disabled === true || cooling,
          disabledReason: a.disabledReason ?? (cooling ? '操作冷却中' : null),
          cooldownUntil: a.cooldownUntil ?? null,
          checkinState: a.checkinState ?? null,
        }
      }),
      accounts: (group.accounts ?? []).map((a) => ({ id: a.id, label: a.label, checkinState: a.checkinState ?? 'unknown' })),
    }
  })

  return {
    snapshotId: snapshot.snapshotId,
    generatedAt: snapshot.generatedAt,
    lastGoodAt,
    stale,
    dimmed,
    banner,
    groups,
    metrics: groups.flatMap((g) => g.metrics.map((m) => ({ ...m, groupId: g.id }))),
  }
}
