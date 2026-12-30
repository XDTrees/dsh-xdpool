/**
 * BridgeQuotaSnapshot v1 — shared declarative quota contract.
 *
 * IMPORTANT: `BridgeQuotaSnapshot.groups` are **UI quota groups** (a channel or
 * logical account grouping shown in a quota panel). They are NOT Magpie/Bridge
 * model routing groups (`/xdpool/groups`), despite sharing the field name.
 *
 * Pure types + pure runtime validator; no zod and no host/runtime imports.
 */

export const BRIDGE_SCHEMA_VERSION = 1 as const

export const BRIDGE_ERROR_CODES = [
  'UNREACHABLE',
  'AUTH_INVALID',
  'SCHEMA_MISMATCH',
  'SNAPSHOT_STALE',
  'RATE_LIMITED',
  'PAIRING_EXPIRED',
  'PAIRING_DENIED',
  'UPSTREAM_PARTIAL',
  'UNKNOWN_ERROR',
] as const

export type BridgeErrorCode = (typeof BRIDGE_ERROR_CODES)[number]
export type CheckinState = 'signed' | 'unsigned' | 'unknown'
export type QuotaStatus = 'ok' | 'warn' | 'error' | 'unknown'
export type QuotaUnit = 'credits' | 'tokens' | 'requests' | 'currency' | 'other'
export type ExpiryKind = 'permanent' | 'expiring' | 'unknown'

export interface BridgeQuotaSnapshot {
  schemaVersion: 1
  bridgeVersion: string
  generatedAt: string
  /** Content fingerprint (ETag / dedup). Computed with generatedAt + snapshotId omitted. */
  snapshotId: string
  source: {
    mode: 'live' | 'cache' | 'fixture'
    fetchedAt: string | null
    lastGoodAt: string | null
    stale: boolean
    staleReason?: BridgeErrorCode
  }
  capabilities: {
    supportsCheckin: boolean
    supportsPerAccountCheckin: boolean
    supportsRefresh: boolean
  }
  /** UI quota groups — never Magpie model routing groups. */
  groups: QuotaGroup[]
}

export interface QuotaGroup {
  id: string
  title: string
  providerId?: string
  status: QuotaStatus
  errorCode?: BridgeErrorCode
  detail?: string
  metrics: QuotaMetric[]
  actions: QuotaAction[]
  accounts?: QuotaAccountSummary[]
}

export interface QuotaAccountSummary {
  id: string
  label: string
  checkinState?: CheckinState
}

export interface QuotaMetric {
  id: string
  label: string
  /** Unknown MUST be null, never a fabricated 0. */
  value: number | null
  unit: QuotaUnit
  unitLabel?: string
  expiryKind?: ExpiryKind
  expiresAt?: string | null
  bar?: {
    used: number | null
    limit: number | null
    remaining: number | null
    percent: number | null
  }
  badge?: {
    label: string
    tone: 'default' | 'good' | 'warn' | 'bad'
  }
  estimated?: boolean
}

export interface QuotaAction {
  id: 'refresh' | 'checkin' | (string & {})
  label: string
  scope: 'global' | 'group' | 'account'
  disabled?: boolean
  disabledReason?: string
  cooldownUntil?: string | null
  checkinState?: CheckinState
}

export interface ValidationIssue {
  path: string
  message: string
}

export type SnapshotValidationResult =
  | { ok: true; value: BridgeQuotaSnapshot }
  | { ok: false; code: BridgeErrorCode; issues: ValidationIssue[] }

const ERROR_CODE_SET: ReadonlySet<string> = new Set<string>(BRIDGE_ERROR_CODES)
const QUOTA_STATUS_SET = new Set<string>(['ok', 'warn', 'error', 'unknown'])
const UNIT_SET = new Set<string>(['credits', 'tokens', 'requests', 'currency', 'other'])
const EXPIRY_SET = new Set<string>(['permanent', 'expiring', 'unknown'])
const CHECKIN_SET = new Set<string>(['signed', 'unsigned', 'unknown'])
const SCOPE_SET = new Set<string>(['global', 'group', 'account'])
const TONE_SET = new Set<string>(['default', 'good', 'warn', 'bad'])
const MODE_SET = new Set<string>(['live', 'cache', 'fixture'])

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== ''
}

function isIsoDate(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '' && Number.isFinite(Date.parse(v))
}

function isNullableIsoDate(v: unknown): boolean {
  return v === null || isIsoDate(v)
}

function isNullableFinite(v: unknown): v is number | null {
  return v === null || (typeof v === 'number' && Number.isFinite(v))
}

export function isBridgeErrorCode(v: unknown): v is BridgeErrorCode {
  return typeof v === 'string' && ERROR_CODE_SET.has(v)
}

function validateMetric(input: unknown, path: string, issues: ValidationIssue[]): void {
  if (!isRecord(input)) {
    issues.push({ path, message: 'metric 必须是对象' })
    return
  }
  if (!isNonEmptyString(input.id)) issues.push({ path: `${path}.id`, message: '必须是非空字符串' })
  if (!isNonEmptyString(input.label)) issues.push({ path: `${path}.label`, message: '必须是非空字符串' })
  if (!isNullableFinite(input.value)) issues.push({ path: `${path}.value`, message: '必须是有限数字或 null（未知严禁为 0 伪造）' })
  if (typeof input.unit !== 'string' || !UNIT_SET.has(input.unit)) issues.push({ path: `${path}.unit`, message: '未知额度单位' })
  if (input.unitLabel !== undefined && typeof input.unitLabel !== 'string') issues.push({ path: `${path}.unitLabel`, message: '必须是字符串' })
  if (input.expiryKind !== undefined && (typeof input.expiryKind !== 'string' || !EXPIRY_SET.has(input.expiryKind))) {
    issues.push({ path: `${path}.expiryKind`, message: '必须是 permanent/expiring/unknown' })
  }
  if (input.expiresAt !== undefined && !isNullableIsoDate(input.expiresAt)) issues.push({ path: `${path}.expiresAt`, message: '必须是 ISO 时间字符串或 null' })
  if (input.estimated !== undefined && typeof input.estimated !== 'boolean') issues.push({ path: `${path}.estimated`, message: '必须是布尔值' })
  if (input.bar !== undefined) {
    if (!isRecord(input.bar)) {
      issues.push({ path: `${path}.bar`, message: '必须是对象' })
    } else {
      for (const key of ['used', 'limit', 'remaining', 'percent'] as const) {
        if (!isNullableFinite(input.bar[key])) issues.push({ path: `${path}.bar.${key}`, message: '必须是有限数字或 null' })
      }
    }
  }
  if (input.badge !== undefined) {
    if (!isRecord(input.badge) || !isNonEmptyString(input.badge.label) || typeof input.badge.tone !== 'string' || !TONE_SET.has(input.badge.tone)) {
      issues.push({ path: `${path}.badge`, message: 'badge 需要 label 与合法 tone' })
    }
  }
}

function validateAction(input: unknown, path: string, issues: ValidationIssue[]): void {
  if (!isRecord(input)) {
    issues.push({ path, message: 'action 必须是对象' })
    return
  }
  if (!isNonEmptyString(input.id)) issues.push({ path: `${path}.id`, message: '必须是非空字符串' })
  if (!isNonEmptyString(input.label)) issues.push({ path: `${path}.label`, message: '必须是非空字符串' })
  if (typeof input.scope !== 'string' || !SCOPE_SET.has(input.scope)) issues.push({ path: `${path}.scope`, message: '必须是 global/group/account' })
  if (input.disabled !== undefined && typeof input.disabled !== 'boolean') issues.push({ path: `${path}.disabled`, message: '必须是布尔值' })
  if (input.disabledReason !== undefined && typeof input.disabledReason !== 'string') issues.push({ path: `${path}.disabledReason`, message: '必须是字符串' })
  if (input.cooldownUntil !== undefined && !isNullableIsoDate(input.cooldownUntil)) issues.push({ path: `${path}.cooldownUntil`, message: '必须是 ISO 时间或 null' })
  if (input.checkinState !== undefined && (typeof input.checkinState !== 'string' || !CHECKIN_SET.has(input.checkinState))) {
    issues.push({ path: `${path}.checkinState`, message: '必须是 signed/unsigned/unknown' })
  }
}

function validateGroup(input: unknown, index: number, issues: ValidationIssue[]): void {
  const path = `groups[${index}]`
  if (!isRecord(input)) {
    issues.push({ path, message: 'group 必须是对象' })
    return
  }
  if (!isNonEmptyString(input.id)) issues.push({ path: `${path}.id`, message: '必须是非空字符串' })
  if (!isNonEmptyString(input.title)) issues.push({ path: `${path}.title`, message: '必须是非空字符串' })
  if (input.providerId !== undefined && typeof input.providerId !== 'string') issues.push({ path: `${path}.providerId`, message: '必须是字符串' })
  if (typeof input.status !== 'string' || !QUOTA_STATUS_SET.has(input.status)) issues.push({ path: `${path}.status`, message: '非法分组状态' })
  if (input.errorCode !== undefined && !isBridgeErrorCode(input.errorCode)) issues.push({ path: `${path}.errorCode`, message: '非法 BridgeErrorCode' })
  if (input.detail !== undefined && typeof input.detail !== 'string') issues.push({ path: `${path}.detail`, message: '必须是字符串' })

  if (!Array.isArray(input.metrics)) {
    issues.push({ path: `${path}.metrics`, message: '必须是数组' })
  } else {
    input.metrics.forEach((m, i) => validateMetric(m, `${path}.metrics[${i}]`, issues))
  }
  if (!Array.isArray(input.actions)) {
    issues.push({ path: `${path}.actions`, message: '必须是数组' })
  } else {
    input.actions.forEach((a, i) => validateAction(a, `${path}.actions[${i}]`, issues))
  }
  if (input.accounts !== undefined) {
    if (!Array.isArray(input.accounts)) {
      issues.push({ path: `${path}.accounts`, message: '必须是数组' })
    } else {
      input.accounts.forEach((acc, i) => {
        const p = `${path}.accounts[${i}]`
        if (!isRecord(acc) || !isNonEmptyString(acc.id) || !isNonEmptyString(acc.label)) {
          issues.push({ path: p, message: '账号摘要需要非空 id 与 label' })
          return
        }
        if (acc.checkinState !== undefined && (typeof acc.checkinState !== 'string' || !CHECKIN_SET.has(acc.checkinState))) {
          issues.push({ path: `${p}.checkinState`, message: '必须是 signed/unsigned/unknown' })
        }
      })
    }
  }
}

/**
 * Pure runtime validator. Any schemaVersion other than 1 (or invalid v1 shape)
 * returns `{ ok: false, code: 'SCHEMA_MISMATCH', issues: [...] }`.
 */
export function validateBridgeQuotaSnapshot(input: unknown): SnapshotValidationResult {
  const issues: ValidationIssue[] = []
  if (!isRecord(input)) {
    return { ok: false, code: 'SCHEMA_MISMATCH', issues: [{ path: '$', message: '快照必须是对象' }] }
  }
  if (input.schemaVersion !== BRIDGE_SCHEMA_VERSION) {
    issues.push({ path: 'schemaVersion', message: `仅支持 schemaVersion=1，收到 ${String(input.schemaVersion)}` })
    return { ok: false, code: 'SCHEMA_MISMATCH', issues }
  }

  if (!isNonEmptyString(input.bridgeVersion)) issues.push({ path: 'bridgeVersion', message: '必须是非空字符串' })
  if (!isIsoDate(input.generatedAt)) issues.push({ path: 'generatedAt', message: '必须是有效 ISO 时间字符串' })
  if (!isNonEmptyString(input.snapshotId)) issues.push({ path: 'snapshotId', message: '必须是非空字符串' })

  if (!isRecord(input.source)) {
    issues.push({ path: 'source', message: '必须是对象' })
  } else {
    const s = input.source
    if (typeof s.mode !== 'string' || !MODE_SET.has(s.mode)) issues.push({ path: 'source.mode', message: '必须是 live/cache/fixture' })
    if (!isNullableIsoDate(s.fetchedAt)) issues.push({ path: 'source.fetchedAt', message: '必须是 ISO 时间或 null' })
    if (!isNullableIsoDate(s.lastGoodAt)) issues.push({ path: 'source.lastGoodAt', message: '必须是 ISO 时间或 null' })
    if (typeof s.stale !== 'boolean') issues.push({ path: 'source.stale', message: '必须是布尔值' })
    if (s.staleReason !== undefined && !isBridgeErrorCode(s.staleReason)) issues.push({ path: 'source.staleReason', message: '非法 BridgeErrorCode' })
  }

  if (!isRecord(input.capabilities)) {
    issues.push({ path: 'capabilities', message: '必须是对象' })
  } else {
    for (const k of ['supportsCheckin', 'supportsPerAccountCheckin', 'supportsRefresh'] as const) {
      if (typeof input.capabilities[k] !== 'boolean') issues.push({ path: `capabilities.${k}`, message: '必须是布尔值' })
    }
  }

  if (!Array.isArray(input.groups)) {
    issues.push({ path: 'groups', message: '必须是数组（UI 额度分组）' })
  } else {
    input.groups.forEach((g, i) => validateGroup(g, i, issues))
  }

  if (issues.length > 0) return { ok: false, code: 'SCHEMA_MISMATCH', issues }
  return { ok: true, value: input as unknown as BridgeQuotaSnapshot }
}
