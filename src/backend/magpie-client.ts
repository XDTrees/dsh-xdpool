/**
 * HTTP client for the hardened XDPool Bridge v0.3 control plane (`/xdpool/v1/`).
 *
 * - Control URL strictly loopback (`assertControlBase` also inside `normalizeControlBase`).
 * - Every POST/DELETE sends `Content-Type: application/json` and `X-XDPool-Bridge: 1`.
 * - Never calls `kept=0`, `/accounts/refresh`, `provider.model.test`, `gateway-key` or `/groups`.
 * - Bridge uppercase error codes (`PAIRING_EXPIRED`, `PAIRING_DENIED`, `RATE_LIMITED`, …) are
 *   passed through verbatim with their HTTP status; never swallowed into `magpie_offline`.
 * - `pollSecret` is sent only in POST bodies to Bridge, never placed in URLs/logs.
 */
import {
  ProtocolError, assertControlBase, parseCatalog, parsePairChallenge, parsePairStatus,
  MAGPIE_GATEWAY_DEFAULT,
  type MagpieCatalog, type MagpieHealth, type MagpieAccount, type MagpieQuota, type MagpieUsage,
  type PairChallenge, type PairStatus,
} from './protocol.ts'
import {
  validateBridgeQuotaSnapshot,
  type BridgeQuotaSnapshot,
} from '../shared/quota-contract/index.ts'

export class MagpieControlError extends Error {
  readonly code: string
  readonly status: number | undefined
  readonly legacyCode: string | undefined

  constructor(code: string, message: string, status?: number, legacyCode?: string) {
    super(message)
    this.name = 'MagpieControlError'
    this.code = code
    this.status = status
    this.legacyCode = legacyCode ?? (code === 'UNREACHABLE' ? 'magpie_offline' : undefined)
  }
}

export interface MagpieControlClientOptions {
  baseUrl: string
  token?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export interface SnapshotFetchResult {
  notModified: boolean
  etag: string
  snapshot?: BridgeQuotaSnapshot
  stale?: boolean
  cooledDown?: boolean
  cooldownUntil?: string | null
}

export interface ImportReceipt {
  sourceAccountId: string
  magpieAccountId?: string
  outcome: 'imported' | 'merged_existing' | 'failed'
  reasonCode?: string
}

interface RequestInitLite {
  method?: string
  body?: unknown
  auth?: boolean
  timeoutMs?: number
  headers?: Record<string, string>
  /** Code used only for local network/transport failure (not HTTP responses from Bridge). */
  transportErrorCode?: 'magpie_offline' | 'UNREACHABLE'
}

interface Envelope {
  status: number
  etag: string | null
  body: Record<string, unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function bridgeErrorHttpStatus(error: unknown): number {
  if (error instanceof MagpieControlError && typeof error.status === 'number') {
    if ([401, 403, 410, 429].includes(error.status)) return error.status
  }
  if (error instanceof ProtocolError) return error.code === 'protocol_mismatch' ? 400 : 400
  return 502
}

export class MagpieControlClient {
  readonly baseUrl: string
  private token: string | undefined
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(options: MagpieControlClientOptions) {
    this.baseUrl = assertControlBase(options.baseUrl)
    this.token = options.token
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? 6000
  }

  setToken(token: string | undefined): void {
    this.token = token
  }

  private async requestEnvelope(path: string, init: RequestInitLite = {}): Promise<Envelope> {
    const method = init.method ?? 'GET'
    const headers: Record<string, string> = { accept: 'application/json', ...(init.headers ?? {}) }
    const auth = init.auth !== false
    if (auth && this.token !== undefined && this.token !== '') headers.authorization = `Bearer ${this.token}`
    if (method !== 'GET') {
      headers['x-xdpool-bridge'] = '1'
      headers['content-type'] = 'application/json'
    }
    let response: Response
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(init.timeoutMs ?? this.timeoutMs),
      })
    } catch (error) {
      const code = init.transportErrorCode ?? 'UNREACHABLE'
      const msg = error instanceof Error ? error.message : String(error)
      throw new MagpieControlError(code, `无法连接本机 XDPool Bridge（${msg}）`, undefined, code === 'UNREACHABLE' ? 'magpie_offline' : undefined)
    }
    const etag = response.headers.get('etag')
    if (response.status === 304) return { status: 304, etag, body: {} }
    const text = await response.text()
    let parsed: unknown
    try { parsed = text === '' ? undefined : JSON.parse(text) } catch { parsed = undefined }
    const record = isRecord(parsed) ? parsed : {}
    if (!response.ok) {
      const detail = isRecord(record.error) ? record.error : {}
      // Bridge v0.3 puts the uppercase code in both body.code and error.code. Preserve it verbatim.
      const code = str(record.code) || str(detail.code) || (response.status === 401 ? 'AUTH_INVALID' : response.status === 429 ? 'RATE_LIMITED' : 'magpie_error')
      const message = str(detail.message) || str(record.message) || `Bridge HTTP ${response.status}`
      throw new MagpieControlError(code, message, response.status)
    }
    return { status: response.status, etag, body: record }
  }

  private async request(path: string, init: RequestInitLite = {}): Promise<Record<string, unknown>> {
    return (await this.requestEnvelope(path, init)).body
  }

  private data<T>(value: Record<string, unknown>): T {
    if ('data' in value) return value.data as T
    throw new ProtocolError('protocol_mismatch', '响应缺少 data')
  }

  async health(): Promise<MagpieHealth> {
    const root = await this.request('/xdpool/v1/health', {
      auth: this.token !== undefined && this.token !== '',
      transportErrorCode: 'magpie_offline',
    })
    // Compatibility with test doubles that return the legacy service+gateway envelope.
    if (isRecord(root.gateway) && isRecord(root.service) && root.schemaVersion === undefined) {
      if (root.ok !== true || str((root.service as Record<string, unknown>).protocol).startsWith('2.')) {
        throw new ProtocolError('protocol_mismatch', 'Bridge 健康检查协议不兼容')
      }
      const service = root.service as Record<string, unknown>
      const gw = root.gateway as Record<string, unknown>
      return {
        ok: true,
        service: { name: str(service.name) || 'magpie-xdpool', version: str(service.version), protocol: str(service.protocol) || '1.0' },
        gateway: { baseUrl: str(gw.baseUrl) || MAGPIE_GATEWAY_DEFAULT, online: gw.online === true, latencyMs: typeof gw.latencyMs === 'number' ? gw.latencyMs : null },
        paired: root.paired === true,
      }
    }
    if (root.ok !== true || (root.mode !== undefined && root.mode !== 'loopback')) {
      throw new ProtocolError('protocol_mismatch', 'Bridge 健康检查失败或非回环模式')
    }
    const service = isRecord(root.service) ? root.service : {}
    const protocol = str(service.protocol) || '1.0'
    if (!protocol.startsWith('1.')) throw new ProtocolError('protocol_mismatch', `控制面协议 ${protocol} 不兼容 1.x`)
    return {
      ok: true,
      service: { name: str(service.name) || 'magpie-xdpool', version: str(root.bridgeVersion) || str(service.version), protocol },
      gateway: { baseUrl: MAGPIE_GATEWAY_DEFAULT, online: true, latencyMs: null },
      paired: root.paired === true,
    }
  }

  private extractSnapshot(body: Record<string, unknown>, etag: string | null, status = 200): SnapshotFetchResult {
    if (status === 304) return { notModified: true, etag: etag ?? '' }
    const candidate = isRecord(body.snapshot) ? body.snapshot : body
    const check = validateBridgeQuotaSnapshot(candidate)
    if (!check.ok) {
      throw new MagpieControlError('SCHEMA_MISMATCH', 'Bridge 快照未通过 BridgeQuotaSnapshot v1 校验', 502)
    }
    return {
      notModified: false,
      etag: etag ?? '',
      snapshot: check.value,
      stale: check.value.source.stale,
      cooledDown: body.cooledDown === true,
      cooldownUntil: typeof body.cooldownUntil === 'string' ? body.cooldownUntil : null,
    }
  }

  async snapshot(options: { ifNoneMatch?: string } = {}): Promise<SnapshotFetchResult> {
    const env = await this.requestEnvelope('/xdpool/v1/snapshot', {
      ...(options.ifNoneMatch !== undefined && options.ifNoneMatch !== '' ? { headers: { 'if-none-match': options.ifNoneMatch } } : {}),
      timeoutMs: 20_000,
    })
    return this.extractSnapshot(env.body, env.etag, env.status)
  }

  async refreshSnapshot(): Promise<SnapshotFetchResult> {
    const env = await this.requestEnvelope('/xdpool/v1/snapshot/refresh', { method: 'POST', body: {}, timeoutMs: 20_000 })
    return this.extractSnapshot(env.body, env.etag, env.status)
  }

  async checkin(): Promise<Record<string, unknown>> {
    return await this.request('/xdpool/v1/actions/checkin', { method: 'POST', body: {}, timeoutMs: 150_000 })
  }

  async diagnostic(): Promise<Record<string, unknown>> {
    return await this.request('/xdpool/v1/diagnostic', { timeoutMs: 20_000 })
  }

  async openImportSession(): Promise<{ importToken: string; expiresAt: string; ttlMs: number }> {
    const body = await this.request('/xdpool/v1/import/session', { method: 'POST', body: {}, timeoutMs: 15_000 })
    const importToken = str(body.importToken)
    if (importToken === '') throw new ProtocolError('protocol_mismatch', 'Bridge import/session 未返回 importToken')
    return { importToken, expiresAt: str(body.expiresAt), ttlMs: typeof body.ttlMs === 'number' ? body.ttlMs : 90_000 }
  }

  async importAccounts(importToken: string, accounts: readonly Record<string, unknown>[]): Promise<ImportReceipt[]> {
    const body = await this.request('/xdpool/v1/import/accounts', {
      method: 'POST',
      // Hardened Bridge requires BOTH the paired Bearer token and the one-shot importToken.
      body: { importToken, accounts },
      timeoutMs: 150_000,
    })
    const raw = Array.isArray(body.outcomes) ? body.outcomes : Array.isArray(body.receipts) ? body.receipts : null
    if (raw === null) throw new ProtocolError('protocol_mismatch', 'Bridge import/accounts 缺少 outcomes 数组')
    return raw.filter(isRecord).map((row): ImportReceipt => {
      const outcome = row.outcome === 'imported' || row.outcome === 'merged_existing' ? row.outcome : 'failed'
      return {
        sourceAccountId: str(row.sourceAccountId),
        ...(str(row.magpieAccountId) !== '' ? { magpieAccountId: str(row.magpieAccountId) } : {}),
        outcome,
        ...(str(row.reasonCode) !== '' ? { reasonCode: str(row.reasonCode) } : {}),
      }
    })
  }

  async startPairing(clientName: string, clientVersion: string): Promise<PairChallenge> {
    return parsePairChallenge(await this.request('/xdpool/v1/pair/request', {
      method: 'POST',
      auth: false,
      body: { clientName, clientVersion, protocol: '1.0' },
      transportErrorCode: 'magpie_offline',
    }))
  }

  async pairStatus(requestId: string, pollSecret?: string): Promise<PairStatus> {
    return parsePairStatus(await this.request('/xdpool/v1/pair/status', {
      method: 'POST',
      auth: false,
      body: { requestId, ...(pollSecret !== undefined && pollSecret !== '' ? { pollSecret } : {}) },
      transportErrorCode: 'magpie_offline',
    }))
  }

  async ackPairing(requestId: string, pollSecret: string): Promise<void> {
    await this.request('/xdpool/v1/pair/ack', {
      method: 'POST',
      auth: false,
      body: { requestId, pollSecret },
      transportErrorCode: 'magpie_offline',
    })
  }

  async unpair(): Promise<void> {
    await this.request('/xdpool/v1/pair/reset', { method: 'POST', body: { scope: 'self' }, timeoutMs: 5000 })
  }

  /**
   * Internal model-lane catalog fetch. Bridge v0.3 is a snapshot bridge and returns 404 here;
   * the Magpie model lane treats that as unready and the mode controller rolls back to Local.
   * Never exposed as a DSH browser route and never part of read-only snapshot/pairing flow.
   */
  async catalog(): Promise<MagpieCatalog> {
    return parseCatalog(this.data<unknown>(await this.request('/xdpool/catalog', { transportErrorCode: 'magpie_offline' })))
  }

  /** Legacy projection derived from the v1 snapshot (never calls `/quotas?kept=0`). */
  async quotas(_kept = true): Promise<MagpieQuota[]> {
    const fetched = await this.snapshot()
    const snap = fetched.snapshot
    if (!snap) return []
    return snap.groups.map((g) => ({
      provider: g.providerId ?? g.id,
      name: g.title,
      kind: 'subscription',
      ...(g.detail ? { error: g.detail } : {}),
      windows: g.metrics.map((m) => ({
        name: m.label,
        used: m.bar?.used ?? null,
        remaining: m.bar?.remaining ?? m.value,
        limit: m.bar?.limit ?? null,
        unit: m.unit,
        resetsAt: m.expiresAt ?? null,
        ...(m.expiryKind === 'permanent' ? { unlimited: true } : {}),
        ...(m.estimated ? { estimated: true } : {}),
        display: m.value === null ? '未知' : String(m.value),
      })),
      readAt: snap.source.fetchedAt ?? snap.generatedAt,
      ...(snap.source.stale && snap.source.lastGoodAt !== null ? { lastServedAt: snap.source.lastGoodAt } : {}),
    }))
  }

  async accounts(): Promise<MagpieAccount[]> {
    const fetched = await this.snapshot()
    const snap = fetched.snapshot
    if (!snap) return []
    const out: MagpieAccount[] = []
    for (const g of snap.groups) {
      for (const a of g.accounts ?? []) {
        out.push({ provider: g.providerId ?? g.id, id: a.id, label: a.label, kind: 'account', enabled: true })
      }
    }
    return out
  }

  async usage(_period = '30d'): Promise<MagpieUsage> {
    throw new MagpieControlError('NOT_SUPPORTED', 'Bridge v0.3 不提供旧 usage 聚合接口；请使用 v1 快照指标', 404)
  }
}
