/**
 * Single shared Bridge Snapshot Store (P3).
 *
 * Replaces the independent 30s / 15s polling loops previously held by
 * `MagpieAwareCard`, `MagpieAwareCreditDot` and `useQuotaCenter`:
 *   - default fetch happens once on first subscriber (open page) and on explicit user action;
 *   - hidden tabs never auto-fetch (`document.hidden` / `visibilityState === 'hidden'`);
 *   - optional keepalive is OFF by default and, if enabled, clamped to >= 5 minutes;
 *   - check-in NEVER triggers a full live quotas refresh afterwards;
 *   - network/HTTP failures keep the last snapshot numbers intact and mark them stale/dimmed;
 *   - fixture replay (all 6 Package A golden fixtures or imported JSON) drives state locally
 *     and surfaces `SCHEMA_MISMATCH` explicitly without throwing/blank-screening.
 *
 * Pure TypeScript core (React binding lives in `useBridgeSnapshotStore` at the bottom).
 */

import { useSyncExternalStore } from 'react'
import {
  exportDiagnosticSnapshot,
  loadFixtureSnapshot,
  markSnapshotStale,
  toQuotaCenterVM,
  validateBridgeQuotaSnapshot,
  type BridgeErrorCode,
  type BridgeQuotaSnapshot,
  type DiagnosticSnapshotExport,
  type QuotaCenterVM,
} from '../shared/quota-contract/index.ts'
import {
  POOL_MAGPIE_CHECKIN_PATH,
  POOL_MAGPIE_DIAGNOSTIC_PATH,
  POOL_MAGPIE_HANDSHAKE_RESET_PATH,
  POOL_MAGPIE_PAIR_START_PATH,
  POOL_MAGPIE_PAIR_STATUS_PATH,
  POOL_MAGPIE_SNAPSHOT_PATH,
  POOL_MAGPIE_SNAPSHOT_REFRESH_PATH,
  POOL_MAGPIE_STATUS_PATH,
} from '../status-paths.ts'
import { XDPOOL_MODE_CHANGED_EVENT } from './mode-switch.ts'
import fixture01 from '../shared/quota-contract/fixtures/01-healthy-mixed.json'
import fixture02 from '../shared/quota-contract/fixtures/02-permanent-and-expiring.json'
import fixture03 from '../shared/quota-contract/fixtures/03-partial-failure-unknown.json'
import fixture04 from '../shared/quota-contract/fixtures/04-stale-disconnected.json'
import fixture05 from '../shared/quota-contract/fixtures/05-checkin-states-cooldown.json'
import fixture06 from '../shared/quota-contract/fixtures/06-invalid-schema-v2.json'

export const DEFAULT_BRIDGE_LOOPBACK_WARNING =
  '仅限本地回环连接（127.0.0.1 / ::1）：额度查看与配对独立于模型 lane 切换；签到为 WorkBuddy 全局操作，不会在签到后自动拉取实时额度。'

export const MIN_KEEPALIVE_INTERVAL_MS = 300_000 // 5 minutes floor

export interface GoldenFixtureOption {
  key: string
  label: string
  fileName: string
  raw: unknown
}

export const GOLDEN_FIXTURE_OPTIONS: ReadonlyArray<GoldenFixtureOption> = [
  { key: '01', label: '01 健康混合（单位隔离）', fileName: '01-healthy-mixed.json', raw: fixture01 },
  { key: '02', label: '02 永久 + 临期 + 未知到期', fileName: '02-permanent-and-expiring.json', raw: fixture02 },
  { key: '03', label: '03 部分失败（缺值为未知）', fileName: '03-partial-failure-unknown.json', raw: fixture03 },
  { key: '04', label: '04 断线灰化（保留旧值）', fileName: '04-stale-disconnected.json', raw: fixture04 },
  { key: '05', label: '05 签到三态 + 冷却', fileName: '05-checkin-states-cooldown.json', raw: fixture05 },
  { key: '06', label: '06 非法 schema（v2 报错）', fileName: '06-invalid-schema-v2.json', raw: fixture06 },
]

export interface BridgeStatusInfo {
  ok?: boolean
  mode?: string
  controlUrl?: string
  manageUrl?: string
  paired?: boolean
  bridgeOnline?: boolean
  warning?: string
  code?: string
  pending?: { requestId: string; code?: string; expiresAt: string; handshakeState?: string } | null
  magpieMode?: {
    mode?: string
    controlUrl?: string
    manageUrl?: string
    paired?: boolean
    handshakeState?: string
    health?: { gateway?: { online?: boolean; baseUrl?: string; version?: string | null } }
  }
  [key: string]: unknown
}

export interface PairingUiState {
  pending: boolean
  requestId?: string
  code?: string
  expiresAt?: string
  message?: string
  checking: boolean
}

export interface FixtureErrorState {
  code: string
  message: string
  issues: Array<{ path: string; message: string }>
}

export interface CheckinResultState {
  ok: boolean
  text: string
  at: string
  code: string | null
}

export interface BridgeSnapshotStoreState {
  status: BridgeStatusInfo | null
  statusLoaded: boolean
  bridgeActive: boolean
  snapshot: BridgeQuotaSnapshot | null
  etag: string | null
  loading: boolean
  refreshing: boolean
  checkingIn: boolean
  resetting: boolean
  pairingBusy: boolean
  errorCode: string | null
  errorMessage: string | null
  errorStatus: number | null
  warningCode: string | null
  staleFromClient: boolean
  lastAttemptAt: string | null
  cooledDown: boolean
  cooldownUntil: string | null
  checkinCooldownUntil: string | null
  checkinNotice: string | null
  lastCheckinResult: CheckinResultState | null
  fixture: { active: true; label: string; key: string | null } | null
  fixtureError: FixtureErrorState | null
  pairing: PairingUiState
  notice: string | null
}

export type KeepaliveScheduler = (tick: () => void, intervalMs: number) => () => void

export interface BridgeSnapshotStoreOptions {
  fetchImpl?: typeof fetch
  now?: () => number
  isHidden?: () => boolean
  keepaliveMs?: number
  scheduler?: KeepaliveScheduler
  autoLoadOnFirstSubscriber?: boolean
}

export interface RefreshOptions {
  live?: boolean
  origin?: 'user' | 'auto'
  force?: boolean
}

export type DiagnosticExportResult =
  | { ok: true; payload: Record<string, unknown>; filename: string }
  | { ok: false; code: string; message: string }

/** Actions exposed to QuotaCenter (all delegate to the single BridgeSnapshotStore). */
export interface BridgePanelActions {
  refresh: (live?: boolean) => Promise<void>
  checkin: () => Promise<unknown>
  resetHandshake: () => Promise<void>
  startPairing: (controlUrl?: string) => Promise<void>
  pollPairing: (requestId?: string) => Promise<void>
  loadGoldenFixture: (key: string) => boolean
  loadFixtureText: (text: string, label?: string) => boolean
  clearFixture: () => Promise<void>
  exportDiagnostic: () => Promise<DiagnosticExportResult>
}

/** Bridge slice of QuotaCenterModel (consumed inside QuotaCenter.tsx's own layout). */
export interface BridgePanelModel {
  state: BridgeSnapshotStoreState
  vm: QuotaCenterVM | null
  dimmed: boolean
  actions: BridgePanelActions
}

interface FetchJsonResult {
  ok: boolean
  status: number
  body: Record<string, unknown>
  etagHeader: string | null
  networkError?: string
}

const INITIAL_PAIRING: PairingUiState = { pending: false, checking: false }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function defaultIsHidden(): boolean {
  if (typeof document === 'undefined') return false
  return document.hidden === true || document.visibilityState === 'hidden'
}

const defaultScheduler: KeepaliveScheduler = (tick, intervalMs) => {
  const id = setInterval(tick, intervalMs)
  return () => { clearInterval(id) }
}

function extractErrorCode(body: Record<string, unknown>, status: number, networkError?: string): string {
  if (typeof body.code === 'string' && body.code.trim() !== '') return body.code
  if (typeof body.bridgeCode === 'string' && body.bridgeCode.trim() !== '') return body.bridgeCode
  if (isRecord(body.error) && typeof body.error.code === 'string' && body.error.code.trim() !== '') {
    const inner = body.error.code
    if (inner === 'bridge_http_error' || inner === 'http_error') {
      if (networkError !== undefined) return networkError === 'fetch failed' ? 'UNREACHABLE' : networkError
      return status === 401 ? 'AUTH_INVALID' : status === 410 ? 'PAIRING_EXPIRED' : status === 429 ? 'RATE_LIMITED' : status >= 500 ? 'UNREACHABLE' : `HTTP_${status}`
    }
    return inner
  }
  if (networkError !== undefined) return 'UNREACHABLE'
  if (status === 401) return 'AUTH_INVALID'
  if (status === 410) return 'PAIRING_EXPIRED'
  if (status === 429) return 'RATE_LIMITED'
  if (status === 403) return 'PAIRING_DENIED'
  if (status >= 500 || status === 0) return 'UNREACHABLE'
  return status > 0 ? `HTTP_${status}` : 'UNKNOWN_ERROR'
}

function extractErrorMessage(body: Record<string, unknown>, fallback: string): string {
  if (isRecord(body.error) && typeof body.error.message === 'string' && body.error.message !== '') return body.error.message
  if (typeof body.message === 'string' && body.message !== '') return body.message
  return fallback
}

/** Map client/HTTP failure codes onto Package A BridgeErrorCode without collapsing 410/403/429. */
export function toBridgeErrorCode(code: string | null | undefined): BridgeErrorCode {
  switch (code) {
    case 'UNREACHABLE':
    case 'magpie_offline':
      return 'UNREACHABLE'
    case 'AUTH_INVALID':
      return 'AUTH_INVALID'
    case 'RATE_LIMITED':
      return 'RATE_LIMITED'
    case 'PAIRING_EXPIRED':
      return 'PAIRING_EXPIRED'
    case 'PAIRING_DENIED':
      return 'PAIRING_DENIED'
    case 'SCHEMA_MISMATCH':
      return 'SCHEMA_MISMATCH'
    case 'UPSTREAM_PARTIAL':
      return 'UPSTREAM_PARTIAL'
    case 'SNAPSHOT_STALE':
      return 'SNAPSHOT_STALE'
    default:
      return 'SNAPSHOT_STALE'
  }
}

/** Pure selector: last valid snapshot, marked stale locally ONLY when the last live read failed. */
export function selectEffectiveSnapshot(state: BridgeSnapshotStoreState): BridgeQuotaSnapshot | null {
  if (state.snapshot === null) return null
  if (state.fixture !== null) return state.snapshot
  if (state.staleFromClient) {
    return markSnapshotStale(state.snapshot, toBridgeErrorCode(state.errorCode))
  }
  return state.snapshot
}

/** 状态响应里只有两端都未明确否定时才算已配对，防止顶层与 magpieMode 自相矛盾。 */
export function bridgeStatusFlagsPaired(status: BridgeStatusInfo | null | undefined): boolean {
  if (status == null) return false
  if (status.paired === false || status.magpieMode?.paired === false) return false
  return status.paired === true || status.magpieMode?.paired === true
}

/** Bridge 或本机薄路由返回的「凭据无效 / 需要重新配对」口径（大小写与蛇形命名都认）。 */
export function isBridgePairingRejected(code: string | null | undefined, httpStatus?: number | null): boolean {
  if (httpStatus === 401) return true
  if (code == null) return false
  const normalized = code.trim().toUpperCase()
  return normalized === 'PAIRING_REQUIRED'
    || normalized === 'NOT_PAIRED'
    || normalized === 'AUTH_INVALID'
    || normalized === 'PAIRING_EXPIRED'
}

export interface BridgePairingView {
  /** 是否可亮绿标 / 直接拉快照的有效配对态（认证被拒或 pairing_required 时恒为 false）。 */
  paired: boolean
  needsRepair: boolean
  label: '本地回放中' | 'Bridge 未连接' | '未配对' | '需重新配对' | '等待批准' | '已配对'
  tone: 'ok' | 'warn' | 'muted'
}

/**
 * 顶部伴随卡与 QuotaCenter 折叠条共用的唯一配对展示口径：
 * 绝不在未配对 / pairing_required 时输出绿标「已配对」。
 */
export function selectBridgePairingView(state: Pick<
  BridgeSnapshotStoreState,
  'fixture' | 'status' | 'bridgeActive' | 'errorCode' | 'errorStatus' | 'snapshot' | 'pairing'
>): BridgePairingView {
  const flagsPaired = bridgeStatusFlagsPaired(state.status)
  const rejected = isBridgePairingRejected(state.errorCode, state.errorStatus)
  const normalizedCode = state.errorCode?.trim().toUpperCase() ?? ''
  const needsRepair = !state.pairing.pending && rejected && (
    normalizedCode === 'PAIRING_REQUIRED'
    || normalizedCode === 'PAIRING_EXPIRED'
    || state.snapshot !== null
    || flagsPaired
  )
  const paired = flagsPaired && !rejected

  if (state.fixture !== null) return { paired, needsRepair, label: '本地回放中', tone: 'warn' }
  if (state.pairing.pending && !rejected) return { paired, needsRepair: false, label: '等待批准', tone: 'warn' }
  if (rejected || !flagsPaired) {
    if (needsRepair) return { paired: false, needsRepair: true, label: '需重新配对', tone: 'warn' }
    if (!state.bridgeActive && state.status === null) return { paired: false, needsRepair: false, label: 'Bridge 未连接', tone: 'muted' }
    return { paired: false, needsRepair: false, label: '未配对', tone: 'muted' }
  }
  return { paired: true, needsRepair: false, label: '已配对', tone: 'ok' }
}

/** Pure selector: whether metric area should be dimmed (stale / disconnected / AUTH_INVALID). */
export function selectDimmed(state: BridgeSnapshotStoreState, vm: QuotaCenterVM | null): boolean {
  if (state.fixture !== null) return vm?.dimmed ?? false
  if (vm?.dimmed) return true
  if (state.snapshot !== null && state.staleFromClient) return true
  if (state.snapshot !== null && (state.errorCode === 'AUTH_INVALID' || state.errorCode === 'UNREACHABLE')) return true
  return false
}

export function isTerminalPairingCode(code: string | null): boolean {
  return code === 'PAIRING_EXPIRED' || code === 'PAIRING_DENIED'
}

export class BridgeSnapshotStore {
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly isHidden: () => boolean
  private readonly keepaliveMs: number
  private readonly scheduler: KeepaliveScheduler
  private readonly autoLoadOnFirstSubscriber: boolean

  private listeners = new Set<() => void>()
  private state: BridgeSnapshotStoreState
  private inflightRefresh: Promise<void> | null = null
  private inflightCheckin: Promise<CheckinResultState> | null = null
  private inflightPairPoll: Promise<void> | null = null
  private hasAutoLoaded = false
  private keepaliveCleanup: (() => void) | null = null
  private visibilityCleanup: (() => void) | null = null
  private modeCleanup: (() => void) | null = null

  constructor(options: BridgeSnapshotStoreOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.now = options.now ?? (() => Date.now())
    this.isHidden = options.isHidden ?? defaultIsHidden
    this.keepaliveMs = options.keepaliveMs !== undefined && options.keepaliveMs > 0
      ? Math.max(MIN_KEEPALIVE_INTERVAL_MS, options.keepaliveMs)
      : 0
    this.scheduler = options.scheduler ?? defaultScheduler
    this.autoLoadOnFirstSubscriber = options.autoLoadOnFirstSubscriber !== false
    this.state = {
      status: null,
      statusLoaded: false,
      bridgeActive: false,
      snapshot: null,
      etag: null,
      loading: false,
      refreshing: false,
      checkingIn: false,
      resetting: false,
      pairingBusy: false,
      errorCode: null,
      errorMessage: null,
      errorStatus: null,
      warningCode: null,
      staleFromClient: false,
      lastAttemptAt: null,
      cooledDown: false,
      cooldownUntil: null,
      checkinCooldownUntil: null,
      checkinNotice: null,
      lastCheckinResult: null,
      fixture: null,
      fixtureError: null,
      pairing: { ...INITIAL_PAIRING },
      notice: null,
    }
  }

  getState = (): BridgeSnapshotStoreState => this.state

  /** Kept separate for `useSyncExternalStore` SSR (`renderToStaticMarkup`). */
  getServerSnapshot = (): BridgeSnapshotStoreState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    if (this.listeners.size === 1) this.activate()
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) this.deactivate()
    }
  }

  /** Introspection helper for tests: returns true while a keepalive timer is registered. */
  hasKeepaliveTimer(): boolean {
    return this.keepaliveCleanup !== null
  }

  private activate(): void {
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      // Visibility changes never start a poll loop; they only unblock future explicit/keepalive ticks.
      const onVis = (): void => {}
      document.addEventListener('visibilitychange', onVis)
      this.visibilityCleanup = () => { document.removeEventListener('visibilitychange', onVis) }
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const onMode = (): void => { void this.refresh({ live: false, origin: 'auto' }) }
      window.addEventListener(XDPOOL_MODE_CHANGED_EVENT, onMode)
      this.modeCleanup = () => { window.removeEventListener(XDPOOL_MODE_CHANGED_EVENT, onMode) }
    }
    if (this.keepaliveMs > 0) {
      this.keepaliveCleanup = this.scheduler(() => {
        if (this.isHidden() || this.state.fixture !== null) return
        void this.refresh({ live: false, origin: 'auto' })
      }, this.keepaliveMs)
    }
    if (this.autoLoadOnFirstSubscriber && !this.hasAutoLoaded) {
      this.hasAutoLoaded = true
      void this.refresh({ live: false, origin: 'auto' })
    }
  }

  private deactivate(): void {
    if (this.keepaliveCleanup !== null) { this.keepaliveCleanup(); this.keepaliveCleanup = null }
    if (this.visibilityCleanup !== null) { this.visibilityCleanup(); this.visibilityCleanup = null }
    if (this.modeCleanup !== null) { this.modeCleanup(); this.modeCleanup = null }
  }

  dispose(): void {
    this.deactivate()
    this.listeners.clear()
  }

  private patch(partial: Partial<BridgeSnapshotStoreState>): void {
    this.state = { ...this.state, ...partial }
    for (const fn of [...this.listeners]) fn()
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString()
  }

  private async requestJson(path: string, init: RequestInit = {}): Promise<FetchJsonResult> {
    try {
      const headers: Record<string, string> = { accept: 'application/json' }
      if (init.headers !== undefined) {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) headers[k] = v
      }
      const res = await this.fetchImpl(path, { ...init, headers, cache: 'no-store' })
      const etagHeader = res.headers.get('etag')
      let body: Record<string, unknown> = {}
      try {
        const parsed: unknown = await res.json()
        if (isRecord(parsed)) body = parsed
      } catch {
        body = {}
      }
      return { ok: res.ok, status: res.status, body, etagHeader }
    } catch (error) {
      return {
        ok: false,
        status: 0,
        body: {},
        etagHeader: null,
        networkError: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** Explicit refresh: `origin: 'user'` (default) works on click; `'auto'` is skipped while hidden. */
  refresh(options: RefreshOptions = {}): Promise<void> {
    if (this.state.fixture !== null && options.force !== true) return Promise.resolve()
    if (options.origin === 'auto' && this.isHidden()) return Promise.resolve()
    if (this.inflightRefresh !== null) return this.inflightRefresh
    this.inflightRefresh = this.runRefresh(options.live === true, options.force === true)
      .finally(() => { this.inflightRefresh = null })
    return this.inflightRefresh
  }

  private async runRefresh(live: boolean, force = false): Promise<void> {
    this.patch({ loading: this.state.snapshot === null, refreshing: true, lastAttemptAt: this.nowIso() })
    try {
      const statusRes = await this.requestJson(`${POOL_MAGPIE_STATUS_PATH}${live ? '?refresh=1' : ''}`, { method: 'GET' })
      let bridgeActive = this.state.bridgeActive
      let status = this.state.status
      if (statusRes.ok && statusRes.body.ok === true) {
        bridgeActive = true
        status = statusRes.body as BridgeStatusInfo
      } else if (statusRes.status === 404) {
        bridgeActive = false
        status = null
      }

      const paired = bridgeStatusFlagsPaired(status)
      let pairing: PairingUiState = { ...this.state.pairing, checking: false }
      if (status !== null) {
        if (isRecord(status.pending) && typeof status.pending.requestId === 'string') {
          const p = status.pending
          pairing = {
            pending: true,
            checking: false,
            requestId: p.requestId,
            ...(typeof p.code === 'string' ? { code: p.code } : {}),
            ...(typeof p.expiresAt === 'string' ? { expiresAt: p.expiresAt } : {}),
            ...(pairing.message !== undefined ? { message: pairing.message } : {}),
          }
        } else if (!pairing.checking && (pairing.pending === false || paired)) {
          pairing = { pending: false, checking: false }
        }
      }

      this.patch({ status, statusLoaded: true, bridgeActive, pairing })

      if (!bridgeActive) {
        this.patch({ loading: false, refreshing: false })
        return
      }
      if (!paired && this.state.snapshot === null && !live && !force) {
        // Not paired yet: pairing card is primary, avoid noisy 401 banner before user acts.
        // 显式 force（如配对刚批准后）不被可能滞后的 status.paired=false 挡住。
        this.patch({ loading: false, refreshing: false })
        return
      }

      const reqInit: RequestInit = live
        ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }
        : { method: 'GET', ...(this.state.etag !== null && this.state.etag !== '' ? { headers: { 'if-none-match': this.state.etag } } : {}) }
      const path = live ? POOL_MAGPIE_SNAPSHOT_REFRESH_PATH : POOL_MAGPIE_SNAPSHOT_PATH
      const res = await this.requestJson(path, reqInit)
      this.applySnapshotResponse(res)
    } finally {
      this.patch({ loading: false, refreshing: false, lastAttemptAt: this.nowIso() })
    }
  }

  private applySnapshotResponse(res: FetchJsonResult): void {
    let incoming: BridgeQuotaSnapshot | null = null
    if (isRecord(res.body.snapshot)) {
      const checked = loadFixtureSnapshot(res.body.snapshot)
      if (checked.ok) incoming = checked.value
    }
    if (res.ok && res.body.ok !== false && incoming !== null) {
      const bodyEtag = typeof res.body.etag === 'string' && res.body.etag !== '' ? res.body.etag : res.etagHeader
      const nextEtag = bodyEtag
        ?? (this.state.snapshot?.snapshotId === incoming.snapshotId ? this.state.etag : null)
      this.patch({
        snapshot: incoming,
        etag: nextEtag,
        staleFromClient: false,
        errorCode: null,
        errorMessage: null,
        errorStatus: null,
        warningCode: typeof res.body.warningCode === 'string' ? res.body.warningCode : (incoming.source.stale ? 'SNAPSHOT_STALE' : null),
        cooledDown: res.body.cooledDown === true,
        cooldownUntil: typeof res.body.cooldownUntil === 'string' ? res.body.cooldownUntil : null,
        ...(this.state.fixture !== null ? { fixture: null } : {}),
      })
      return
    }

    const code = extractErrorCode(res.body, res.status, res.networkError)
    const message = extractErrorMessage(res.body, res.networkError ?? `读取 Bridge 快照失败（${code}）`)
    // Adopt server-provided last-known snapshot if caller has none; never drop existing numbers.
    const baseSnapshot = this.state.snapshot ?? incoming
    // Bridge 可能用 pairing_required / not_paired 或 HTTP 401 拒绝旧本地 token：
    // 顶层与嵌套 magpieMode.paired 必须同步撤销，否则两处标签一红一绿。
    const isPairingRejected = isBridgePairingRejected(code, res.status)
    const status = this.state.status !== null && isPairingRejected
      ? {
          ...this.state.status,
          paired: false,
          ...(this.state.status.magpieMode !== undefined
            ? { magpieMode: { ...this.state.status.magpieMode, paired: false, handshakeState: 'unpaired' } }
            : {}),
        }
      : this.state.status
    this.patch({
      status,
      snapshot: baseSnapshot,
      etag: baseSnapshot === incoming ? (typeof res.body.etag === 'string' ? res.body.etag : res.etagHeader) : this.state.etag,
      staleFromClient: baseSnapshot !== null,
      errorCode: code,
      errorMessage: message,
      errorStatus: res.status,
      pairing: isPairingRejected ? { pending: false, checking: false } : this.state.pairing,
    })
  }

  getEffectiveSnapshot(): BridgeQuotaSnapshot | null {
    return selectEffectiveSnapshot(this.state)
  }

  getViewModel(nowMs?: number): QuotaCenterVM | null {
    const effective = this.getEffectiveSnapshot()
    if (effective === null) return null
    return toQuotaCenterVM(effective, nowMs === undefined ? {} : { nowMs })
  }

  isDimmed(vm: QuotaCenterVM | null): boolean {
    return selectDimmed(this.state, vm)
  }

  /** Global WorkBuddy check-in via DSH thin route. NEVER triggers a follow-up live quotas refresh. */
  checkin(): Promise<CheckinResultState> {
    if (this.inflightCheckin !== null) return this.inflightCheckin
    this.inflightCheckin = this.runCheckin().finally(() => { this.inflightCheckin = null })
    return this.inflightCheckin
  }

  private async runCheckin(): Promise<CheckinResultState> {
    this.patch({ checkingIn: true })
    try {
      const res = await this.requestJson(POOL_MAGPIE_CHECKIN_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      const ok = res.ok && res.body.ok !== false
      const cooldownUntil = typeof res.body.cooldownUntil === 'string' ? res.body.cooldownUntil : null
      const reason = typeof res.body.reason === 'string' ? res.body.reason : null
      const code = ok ? null : extractErrorCode(res.body, res.status, res.networkError)
      const fallbackText = res.body.cooledDown === true
        ? '签到冷却中，本次未重复执行'
        : reason ?? (ok ? '签到请求已完成' : `签到失败（${code ?? 'UNKNOWN_ERROR'}）`)
      const result: CheckinResultState = {
        ok,
        text: typeof res.body.output === 'string' && res.body.output.trim() !== '' ? res.body.output : fallbackText,
        at: this.nowIso(),
        code,
      }
      if (isRecord(res.body.snapshot)) {
        const checked = validateBridgeQuotaSnapshot(res.body.snapshot)
        if (checked.ok) {
          this.patch({ snapshot: checked.value })
        }
      }
      this.patch({
        checkinCooldownUntil: cooldownUntil ?? this.state.checkinCooldownUntil,
        checkinNotice: reason,
        lastCheckinResult: result,
        ...(!ok && code !== null ? { errorCode: code, errorMessage: result.text, staleFromClient: this.state.snapshot !== null } : {}),
      })
      return result
    } finally {
      this.patch({ checkingIn: false })
    }
  }

  /** Reset local handshake via `/dsh-xdpool/magpie/pair/reset`; keeps old metrics marked stale. */
  async resetHandshake(): Promise<void> {
    this.patch({ resetting: true })
    try {
      const res = await this.requestJson(POOL_MAGPIE_HANDSHAKE_RESET_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      if (!res.ok || res.body.ok === false) {
        const code = extractErrorCode(res.body, res.status, res.networkError)
        this.patch({ errorCode: code, errorMessage: extractErrorMessage(res.body, '重置握手失败'), notice: null })
        return
      }
      const snapshot = this.state.snapshot !== null ? markSnapshotStale(this.state.snapshot, 'AUTH_INVALID') : null
      const status = this.state.status !== null
        ? {
            ...this.state.status,
            paired: false,
            ...(this.state.status.magpieMode !== undefined
              ? { magpieMode: { ...this.state.status.magpieMode, paired: false, handshakeState: 'unpaired' } }
              : {}),
          }
        : null
      this.patch({
        status,
        snapshot,
        etag: null,
        errorCode: null,
        errorMessage: null,
        staleFromClient: false,
        pairing: { pending: false, checking: false },
        notice: '已重置本机握手：仅撤销当前 DSH 客户端凭据，上一份额度读数保留为非实时参考。',
      })
    } finally {
      this.patch({ resetting: false })
    }
  }

  async startPairing(controlUrl?: string): Promise<void> {
    this.patch({ pairingBusy: true })
    try {
      const res = await this.requestJson(POOL_MAGPIE_PAIR_START_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(controlUrl !== undefined && controlUrl.trim() !== '' ? { controlUrl: controlUrl.trim() } : {}),
      })
      if (res.ok && res.body.ok === true) {
        const requestId = typeof res.body.requestId === 'string' ? res.body.requestId : ''
        const code = typeof res.body.code === 'string' ? res.body.code : undefined
        const expiresAt = typeof res.body.expiresAt === 'string' ? res.body.expiresAt : undefined
        this.patch({
          pairing: {
            pending: true,
            checking: false,
            ...(requestId !== '' ? { requestId } : {}),
            ...(code !== undefined ? { code } : {}),
            ...(expiresAt !== undefined ? { expiresAt } : {}),
            message: '请在 Bridge 本机管理页核对验证码并点击批准。',
          },
          errorCode: null,
          errorMessage: null,
        })
      } else {
        const errCode = extractErrorCode(res.body, res.status, res.networkError)
        this.patch({
          errorCode: errCode,
          errorMessage: extractErrorMessage(res.body, `发起配对失败（${errCode}）`),
          pairing: { pending: false, checking: false },
        })
      }
    } finally {
      this.patch({ pairingBusy: false })
    }
  }

  pollPairing(requestId?: string): Promise<void> {
    if (this.inflightPairPoll !== null) return this.inflightPairPoll
    this.inflightPairPoll = this.runPollPairing(requestId).finally(() => { this.inflightPairPoll = null })
    return this.inflightPairPoll
  }

  private async runPollPairing(requestId?: string): Promise<void> {
    this.patch({ pairing: { ...this.state.pairing, checking: true } })
    try {
      const targetId = requestId ?? this.state.pairing.requestId
      const res = await this.requestJson(POOL_MAGPIE_PAIR_STATUS_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(targetId !== undefined && targetId !== '' ? { requestId: targetId } : {}),
      })
      const ok = res.ok && res.body.ok !== false
      const code = ok ? null : extractErrorCode(res.body, res.status, res.networkError)
      if (ok && (res.body.status === 'approved' || res.body.paired === true)) {
        this.patch({
          pairing: { pending: false, checking: false, message: '配对已批准并完成令牌确认（ack）。' },
          errorCode: null,
          errorMessage: null,
          notice: '握手成功，正在读取本机 Bridge 额度快照…',
        })
        // Force fresh snapshot read after pairing completes (ETag cache must not return stale pre-pair 401).
        this.patch({ etag: null })
        await this.refresh({ live: false, force: true })
        return
      }
      if (code !== null && isTerminalPairingCode(code)) {
        this.patch({
          pairing: { pending: false, checking: false, message: extractErrorMessage(res.body, code) },
          errorCode: code,
          errorMessage: extractErrorMessage(res.body, `配对失败（${code}）`),
        })
        return
      }
      if (ok && res.body.status === 'pending') {
        this.patch({
          pairing: {
            ...this.state.pairing,
            pending: true,
            checking: false,
            message: '等待在 Bridge 本机管理页批准…',
          },
          errorCode: null,
          errorMessage: null,
        })
        return
      }
      this.patch({
        pairing: { ...this.state.pairing, pending: false, checking: false, message: extractErrorMessage(res.body, code ?? '配对查询失败') },
        ...(code !== null ? { errorCode: code, errorMessage: extractErrorMessage(res.body, '配对状态查询失败') } : {}),
      })
    } finally {
      this.patch({ pairing: { ...this.state.pairing, checking: false } })
    }
  }

  /** Replay a fixture (JSON string or object). Validates FIRST; never throws on bad input. */
  loadFixture(raw: string | unknown, label = '离线夹具', key: string | null = null): boolean {
    const loaded = loadFixtureSnapshot(raw)
    if (!loaded.ok) {
      this.patch({
        fixtureError: {
          code: loaded.code,
          message: `回放数据未通过 Bridge v1 契约校验（${loaded.code}）`,
          issues: loaded.issues.map((i) => ({ path: i.path, message: i.message })),
        },
      })
      return false
    }
    this.patch({
      snapshot: loaded.value,
      etag: null,
      fixture: { active: true, label, key },
      fixtureError: null,
      staleFromClient: false,
      errorCode: null,
      errorMessage: null,
      warningCode: null,
      lastAttemptAt: this.nowIso(),
    })
    return true
  }

  /** Load one of the 6 bundled Package A golden fixtures by key ('01'..'06'). */
  loadGoldenFixture(key: string): boolean {
    const found = GOLDEN_FIXTURE_OPTIONS.find((item) => item.key === key)
    if (found === undefined) {
      this.patch({
        fixtureError: { code: 'SCHEMA_MISMATCH', message: `未知夹具编号：${key}`, issues: [{ path: '$', message: '夹具编号不存在' }] },
      })
      return false
    }
    return this.loadFixture(found.raw, found.label, found.key)
  }

  async clearFixture(): Promise<void> {
    // Explicit user action leaving replay mode: drop fixture copy then re-read live snapshot once.
    this.patch({ fixture: null, fixtureError: null })
    await this.refresh({ live: false, force: true })
  }

  /** Export redacted diagnostic JSON (Package A `exportDiagnosticSnapshot` always applied to local snapshot). */
  async exportDiagnostic(extraMeta: Record<string, unknown> = {}): Promise<DiagnosticExportResult> {
    const effective = this.getEffectiveSnapshot()
    if (effective !== null) {
      const payload = exportDiagnosticSnapshot(effective, {
        exportedBy: 'dsh-xdpool-quota-center',
        exportedAt: this.nowIso(),
        runMode: this.state.status?.mode ?? null,
        bridgeOnline: this.state.status?.bridgeOnline ?? null,
        paired: this.state.status?.paired ?? false,
        handshakeState: this.state.status?.magpieMode?.handshakeState ?? (this.state.status?.paired === true ? 'paired' : 'unpaired'),
        bridgeVersion: effective.bridgeVersion,
        stale: effective.source.stale,
        staleReason: effective.source.staleReason ?? null,
        errorCode: this.state.errorCode,
        warningCode: this.state.warningCode,
        fixture: this.state.fixture ? { active: true, label: this.state.fixture.label, key: this.state.fixture.key } : null,
        ...extraMeta,
      })
      const day = this.nowIso().slice(0, 10)
      return { ok: true, payload: payload as unknown as Record<string, unknown>, filename: `xdpool-bridge-diagnostic-${day}.json` }
    }

    // No local snapshot yet: try the root thin diagnostic route (Bridge also runs exportDiagnosticSnapshot).
    const res = await this.requestJson(POOL_MAGPIE_DIAGNOSTIC_PATH, { method: 'GET' })
    if (res.ok && res.body.ok !== false && isRecord(res.body.snapshot)) {
      return {
        ok: true,
        payload: res.body,
        filename: `xdpool-bridge-diagnostic-${this.nowIso().slice(0, 10)}.json`,
      }
    }
    const code = extractErrorCode(res.body, res.status, res.networkError)
    return { ok: false, code, message: extractErrorMessage(res.body, `暂无可导出的快照（${code}）`) }
  }
}

let sharedStore: BridgeSnapshotStore | null = null

/** Process-wide singleton used by card, dock dot and QuotaCenter so only ONE store exists. */
export function getSharedBridgeSnapshotStore(): BridgeSnapshotStore {
  if (sharedStore === null) sharedStore = new BridgeSnapshotStore()
  return sharedStore
}

/** Test-only helper: reset module singleton between isolated React renders. */
export function resetSharedBridgeSnapshotStoreForTests(next: BridgeSnapshotStore | null = null): void {
  if (sharedStore !== null && sharedStore !== next) sharedStore.dispose()
  sharedStore = next
}

export function useBridgeSnapshotStore(store?: BridgeSnapshotStore): {
  state: BridgeSnapshotStoreState
  store: BridgeSnapshotStore
} {
  const target = store ?? getSharedBridgeSnapshotStore()
  const state = useSyncExternalStore(target.subscribe, target.getState, target.getServerSnapshot)
  return { state, store: target }
}
