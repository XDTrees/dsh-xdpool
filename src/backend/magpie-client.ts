/** HTTP client for the XDPool Bridge control plane. */
import {
  ProtocolError, assertControlBase, parseCatalog, parseHealth, parseAccounts, parseQuotas, parseUsage,
  parsePairChallenge, parsePairStatus, type MagpieCatalog, type MagpieHealth, type MagpieAccount,
  type MagpieQuota, type MagpieUsage, type PairChallenge, type PairStatus,
} from './protocol.ts'

export class MagpieControlError extends Error {
  readonly code: string
  readonly status: number | undefined

  constructor(code: string, message: string, status?: number) {
    super(message)
    this.name = 'MagpieControlError'
    this.code = code
    this.status = status
  }
}

export interface MagpieControlClientOptions {
  baseUrl: string
  token?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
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

  private async request(path: string, init: { method?: string; body?: unknown; auth?: boolean; timeoutMs?: number } = {}): Promise<unknown> {
    const headers: Record<string, string> = { accept: 'application/json' }
    const auth = init.auth !== false
    if (auth && this.token !== undefined && this.token !== '') headers.authorization = `Bearer ${this.token}`
    if (init.body !== undefined) headers['content-type'] = 'application/json'
    let response: Response
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: init.method ?? 'GET',
        headers,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(init.timeoutMs ?? this.timeoutMs),
      })
    } catch (error) {
      throw new MagpieControlError('magpie_offline', error instanceof Error ? error.message : String(error))
    }
    const text = await response.text()
    let body: unknown
    try {
      body = text === '' ? undefined : JSON.parse(text)
    } catch {
      body = undefined
    }
    if (!response.ok) {
      const record = body !== null && typeof body === 'object' ? body as Record<string, unknown> : {}
      const detail = record.error !== null && typeof record.error === 'object' ? record.error as Record<string, unknown> : {}
      throw new MagpieControlError(
        typeof detail.code === 'string' ? detail.code : 'magpie_error',
        typeof detail.message === 'string' ? detail.message : `HTTP ${response.status}`,
        response.status,
      )
    }
    return body
  }

  private data<T>(value: unknown): T {
    if (value !== null && typeof value === 'object' && 'data' in value) {
      return (value as { data: T }).data
    }
    throw new ProtocolError('protocol_mismatch', '控制面响应缺少 data')
  }

  async health(): Promise<MagpieHealth> {
    return parseHealth(await this.request('/xdpool/health', { auth: this.token !== undefined && this.token !== '' }))
  }

  async catalog(): Promise<MagpieCatalog> {
    return parseCatalog(this.data<unknown>(await this.request('/xdpool/catalog')))
  }

  async accounts(): Promise<MagpieAccount[]> {
    return parseAccounts(this.data<unknown>(await this.request('/xdpool/accounts')))
  }

  async quotas(kept = false): Promise<MagpieQuota[]> {
    const path = kept ? '/xdpool/quotas?kept=1' : '/xdpool/quotas'
    return parseQuotas(this.data<unknown>(await this.request(path, { timeoutMs: kept ? 6000 : 18_000 })))
  }

  async providers(): Promise<unknown[]> {
    const data = this.data<unknown>(await this.request('/xdpool/providers', { timeoutMs: 22_000 }))
    return Array.isArray(data) ? data : []
  }

  async providerModels(providerId: string): Promise<{ models: unknown[]; truncatedCount: number }> {
    const data = this.data<Record<string, unknown>>(
      await this.request(`/xdpool/provider/models?providerId=${encodeURIComponent(providerId)}`, { timeoutMs: 22_000 }),
    )
    return {
      models: Array.isArray(data.models) ? data.models : [],
      truncatedCount: typeof data.truncatedCount === 'number' ? data.truncatedCount : 0,
    }
  }

  async groups(): Promise<unknown[]> {
    const data = this.data<unknown>(await this.request('/xdpool/groups', { timeoutMs: 45_000 }))
    return Array.isArray(data) ? data : []
  }

  async plugins(): Promise<unknown[]> {
    const data = this.data<unknown>(await this.request('/xdpool/plugins', { timeoutMs: 22_000 }))
    return Array.isArray(data) ? data : []
  }

  async gatewayKeys(): Promise<unknown[]> {
    const data = this.data<unknown>(await this.request('/xdpool/gateway-keys', { timeoutMs: 14_000 }))
    return Array.isArray(data) ? data : []
  }

  async action(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const data = this.data<unknown>(await this.request('/xdpool/action', {
      method: 'POST',
      body: payload,
      timeoutMs: 32_000,
    }))
    return data !== null && typeof data === 'object' ? data as Record<string, unknown> : {}
  }

  async usage(period = '30d'): Promise<MagpieUsage> {
    const safe = /^[a-z0-9_-]{1,20}$/iu.test(period) ? period : '30d'
    return parseUsage(this.data<unknown>(await this.request(`/xdpool/usage?period=${encodeURIComponent(safe)}`)), safe)
  }

  async refresh(): Promise<{ health: MagpieHealth; catalog: MagpieCatalog }> {
    const data = this.data<Record<string, unknown>>(await this.request('/xdpool/refresh', { method: 'POST' }))
    return { health: parseHealth(data.health), catalog: parseCatalog(data.catalog) }
  }

  async startPairing(clientName: string, clientVersion: string): Promise<PairChallenge> {
    return parsePairChallenge(await this.request('/xdpool/pair/request', {
      method: 'POST',
      auth: false,
      body: { clientName, clientVersion, protocol: '1.0' },
    }))
  }

  async pairStatus(requestId: string): Promise<PairStatus> {
    return parsePairStatus(await this.request(`/xdpool/pair/status?requestId=${encodeURIComponent(requestId)}`, { auth: false }))
  }

  async unpair(clientId?: string): Promise<void> {
    await this.request('/xdpool/pair/client', {
      method: 'DELETE',
      body: clientId === undefined ? {} : { clientId },
    })
  }
}
