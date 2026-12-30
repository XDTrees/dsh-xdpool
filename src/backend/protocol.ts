/** Protocol 1.0 types and runtime guards for the Magpie control plane. */

export const MAGPIE_PROTOCOL_VERSION = '1.0'
export const MAGPIE_CONTROL_DEFAULT = 'http://127.0.0.1:3477'
export const MAGPIE_GATEWAY_DEFAULT = 'http://127.0.0.1:3425'

export type ModelKind = 'chat' | 'image' | 'video' | 'embedding' | 'rerank' | 'audio' | 'unknown'

export interface MagpieModel {
  id: string
  displayName: string
  provider: string
  kind: ModelKind
  contextWindow: number | null
  maxOutputTokens: number | null
  inputModalities: string[]
  outputModalities: string[]
  reasoning: boolean
  reasoningLevels: string[]
  source: 'magpie'
}

export interface MagpieCatalog {
  revision: string
  fetchedAt: string
  models: MagpieModel[]
}

export interface MagpieAccount {
  provider: string
  id: string
  label: string
  kind: string
  enabled: boolean
  plan?: string
  user?: string
}

export interface MagpieQuotaWindow {
  name: string
  used: number | null
  remaining: number | null
  amount?: number | null
  limit: number | null
  unit: string
  resetsAt: string | null
  runsOutAt?: string | null
  runsOut?: number | null
  outlasts?: number | null
  aside?: boolean
  unlimited?: boolean
  display: string
  /** Structured unit metadata forwarded by the Bridge; names are only a fallback. */
  kind?: string
  resourceType?: string
  estimated?: boolean
}

export interface MagpieQuota {
  provider: string
  name: string
  kind: string
  plan?: string
  user?: string
  alias?: string
  balance?: string
  error?: string
  windows: MagpieQuotaWindow[]
  readAt?: string
  lastServedAt?: string
  last?: boolean
}

export interface MagpieUsageBucket {
  label: string
  time: string | null
  calls: number
  errors: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  cost: number
}

export interface MagpieUsageModelRow {
  id: string
  model: string
  provider: string
  calls: number
  errors: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  cost: number
}

export interface MagpieUsageProviderRow {
  id: string
  name: string
  calls: number
  errors: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  cost: number
}

export interface MagpieUsage {
  period: string
  since: string | null
  bucket?: string | null
  calls: number
  errors: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning?: number
  cost: number
  unpriced?: number
  currency: string
  timed?: number
  ttftMs?: number
  decodeMs?: number
  decodeOut?: number
  decodeN?: number
  series?: MagpieUsageBucket[]
  models?: MagpieUsageModelRow[]
  providers?: MagpieUsageProviderRow[]
}

export interface MagpieHealth {
  ok: true
  service: { name: string; version: string; protocol: string }
  gateway: { baseUrl: string; version?: string; online: boolean; latencyMs: number | null }
  paired: boolean
}

export interface PairChallenge {
  requestId: string
  code: string
  expiresAt: string
  /** High-entropy requester secret (Bridge v0.3+); held on DSH host only, never sent to browser. */
  pollSecret?: string
  service: { name: string; version: string; protocol: string }
  gateway: { baseUrl: string }
}

export interface PairStatus {
  status: 'pending' | 'approved' | 'denied' | 'expired' | 'acked'
  clientId?: string
  token?: string
  acked?: boolean
}

export class ProtocolError extends Error {
  readonly code: string
  readonly status: number | undefined

  constructor(code: string, message: string, status?: number) {
    super(message)
    this.name = 'ProtocolError'
    this.code = code
    this.status = status
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function requireRecord(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new ProtocolError('protocol_mismatch', `${what} 不是对象`)
  return value
}

export function isLoopbackUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    return url.protocol === 'http:'
      && (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1' || url.hostname === '[::1]')
  } catch {
    return false
  }
}

export function normalizeControlBase(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '' || /@/u.test(trimmed)) {
    throw new ProtocolError('bad_request', '控制面地址不合法或含用户信息：仅允许本机回环地址')
  }
  const withScheme = /^[a-z]+:\/\//iu.test(trimmed) ? trimmed : `http://${trimmed}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    throw new ProtocolError('bad_request', `控制面地址不合法：${raw}`)
  }
  if (url.protocol !== 'http:' || url.username !== '' || url.password !== '' || !isLoopbackUrl(url.toString())) {
    throw new ProtocolError('protocol_mismatch', 'XDPool Bridge 控制面强制仅允许本机回环地址（127.0.0.1 / localhost / ::1）')
  }
  url.pathname = ''
  url.search = ''
  url.hash = ''
  return url.toString().replace(/\/$/u, '')
}

export function assertControlBase(raw: string): string {
  return normalizeControlBase(raw)
}

export function parseHealth(value: unknown): MagpieHealth {
  const root = requireRecord(value, 'health')
  if (root.ok !== true) throw new ProtocolError('magpie_error', '控制面健康检查未通过')
  const service = requireRecord(root.service, 'health.service')
  const gateway = requireRecord(root.gateway, 'health.gateway')
  const protocol = str(service.protocol)
  if (!protocol.startsWith('1.')) {
    throw new ProtocolError('protocol_mismatch', `控制面协议 ${protocol || '未知'} 与 DSH 需要的 1.x 不兼容`)
  }
  return {
    ok: true,
    service: { name: str(service.name, 'magpie-xdpool'), version: str(service.version, '0.1.0'), protocol },
    gateway: {
      baseUrl: str(gateway.baseUrl),
      ...(str(gateway.version) ? { version: str(gateway.version) } : {}),
      online: gateway.online === true,
      latencyMs: num(gateway.latencyMs),
    },
    paired: root.paired === true,
  }
}

function parseModel(value: unknown): MagpieModel | null {
  if (!isRecord(value)) return null
  const id = str(value.id).trim()
  if (id === '') return null
  const kind = ['chat', 'image', 'video', 'embedding', 'rerank', 'audio'].includes(str(value.kind))
    ? str(value.kind) as ModelKind
    : 'unknown'
  const input = Array.isArray(value.inputModalities) ? value.inputModalities.filter((item): item is string => typeof item === 'string') : []
  const output = Array.isArray(value.outputModalities) ? value.outputModalities.filter((item): item is string => typeof item === 'string') : []
  const levels = Array.isArray(value.reasoningLevels) ? value.reasoningLevels.filter((item): item is string => typeof item === 'string') : []
  return {
    id,
    displayName: str(value.displayName).trim() || id,
    provider: str(value.provider).trim() || 'magpie',
    kind,
    contextWindow: num(value.contextWindow),
    maxOutputTokens: num(value.maxOutputTokens),
    inputModalities: input,
    outputModalities: output,
    reasoning: value.reasoning === true || levels.length > 0,
    reasoningLevels: levels,
    source: 'magpie',
  }
}

export function parseCatalog(value: unknown): MagpieCatalog {
  const root = requireRecord(value, 'catalog')
  const rows = Array.isArray(root.models) ? root.models : []
  return {
    revision: str(root.revision),
    fetchedAt: str(root.fetchedAt),
    models: rows.map(parseModel).filter((row): row is MagpieModel => row !== null),
  }
}

export function parseAccounts(value: unknown): MagpieAccount[] {
  const rows = Array.isArray(value) ? value : []
  return rows
    .filter(isRecord)
    .map((row) => {
      const provider = str(row.provider).trim()
      const id = str(row.id).trim()
      if (provider === '' || id === '') return null
      return {
        provider,
        id,
        label: str(row.label).trim() || id,
        kind: str(row.kind, 'account').trim() || 'account',
        enabled: row.enabled !== false,
        ...(str(row.plan).trim() ? { plan: str(row.plan).trim() } : {}),
        ...(str(row.user).trim() ? { user: str(row.user).trim() } : {}),
      }
    })
    .filter((row): row is MagpieAccount => row !== null)
}

function parseWindow(value: unknown): MagpieQuotaWindow | null {
  if (!isRecord(value)) return null
  return {
    name: str(value.name).trim() || 'allowance',
    used: num(value.used),
    remaining: num(value.remaining),
    amount: num(value.amount),
    limit: num(value.limit),
    unit: str(value.unit).trim(),
    resetsAt: typeof value.resetsAt === 'string' ? value.resetsAt : null,
    runsOutAt: typeof value.runsOutAt === 'string' ? value.runsOutAt : null,
    runsOut: num(value.runsOut),
    outlasts: num(value.outlasts),
    ...(str(value.kind).trim() ? { kind: str(value.kind).trim() } : {}),
    ...(str(value.resourceType).trim() ? { resourceType: str(value.resourceType).trim() } : {}),
    ...(value.estimated === true || value.estimate === true ? { estimated: true } : {}),
    ...(value.aside === true ? { aside: true } : {}),
    ...(value.unlimited === true ? { unlimited: true } : {}),
    display: str(value.display).trim(),
  }
}

export function parseQuotas(value: unknown): MagpieQuota[] {
  const rows = Array.isArray(value) ? value : []
  return rows
    .filter(isRecord)
    .map((row) => {
      const provider = str(row.provider).trim()
      if (provider === '') return null
      return {
        provider,
        name: str(row.name).trim() || provider,
        kind: str(row.kind, 'subscription').trim() || 'subscription',
        ...(str(row.plan).trim() ? { plan: str(row.plan).trim() } : {}),
        ...(str(row.user).trim() ? { user: str(row.user).trim() } : {}),
        ...(str(row.alias).trim() ? { alias: str(row.alias).trim() } : {}),
        ...(str(row.balance).trim() ? { balance: str(row.balance).trim() } : {}),
        ...(str(row.error).trim() ? { error: str(row.error).trim() } : {}),
        windows: (Array.isArray(row.windows) ? row.windows : []).map(parseWindow).filter((w): w is MagpieQuotaWindow => w !== null),
        ...(typeof row.readAt === 'string' ? { readAt: row.readAt } : {}),
        ...(typeof row.lastServedAt === 'string' ? { lastServedAt: row.lastServedAt } : {}),
        ...(row.last === true ? { last: true } : {}),
      }
    })
    .filter((row): row is MagpieQuota => row !== null)
}

export function parseUsage(value: unknown, period = '30d'): MagpieUsage {
  const row = isRecord(value) ? value : {}
  const parseRowNums = (r: Record<string, unknown>) => ({
    calls: num(r.calls) ?? 0,
    errors: num(r.errors) ?? 0,
    input: num(r.input) ?? 0,
    output: num(r.output) ?? 0,
    cacheRead: num(r.cacheRead ?? r.cache_read) ?? 0,
    cacheWrite: num(r.cacheWrite ?? r.cache_write) ?? 0,
    reasoning: num(r.reasoning) ?? 0,
    cost: num(r.cost) ?? 0,
  })
  const series: MagpieUsageBucket[] = Array.isArray(row.series)
    ? row.series.filter(isRecord).map((pt) => ({
        label: str(pt.label),
        time: typeof pt.time === 'string' ? pt.time : null,
        ...parseRowNums(pt),
      }))
    : []
  const models: MagpieUsageModelRow[] = Array.isArray(row.models)
    ? row.models.filter(isRecord).map((m) => ({
        id: str(m.id ?? m.model),
        model: str(m.model ?? m.id),
        provider: str(m.provider),
        ...parseRowNums(m),
      })).filter((m) => m.id !== '')
    : []
  const providers: MagpieUsageProviderRow[] = Array.isArray(row.providers)
    ? row.providers.filter(isRecord).map((p) => ({
        id: str(p.id ?? p.provider),
        name: str(p.name ?? p.id ?? p.provider),
        ...parseRowNums(p),
      })).filter((p) => p.id !== '')
    : []
  return {
    period: str(row.period, period) || period,
    since: typeof row.since === 'string' ? row.since : null,
    bucket: typeof row.bucket === 'string' ? row.bucket : null,
    ...parseRowNums(row),
    unpriced: num(row.unpriced) ?? 0,
    currency: str(row.currency, 'USD') || 'USD',
    timed: num(row.timed) ?? 0,
    ttftMs: num(row.ttftMs ?? row.ttft_ms) ?? 0,
    decodeMs: num(row.decodeMs ?? row.decode_ms) ?? 0,
    decodeOut: num(row.decodeOut ?? row.decode_out) ?? 0,
    decodeN: num(row.decodeN ?? row.decode_n) ?? 0,
    series,
    models,
    providers,
  }
}

export function parsePairChallenge(value: unknown): PairChallenge {
  const root = requireRecord(value, 'pair challenge')
  const requestId = str(root.requestId).trim()
  if (requestId === '') throw new ProtocolError('protocol_mismatch', 'pair challenge 缺少 requestId')
  const service = isRecord(root.service) ? root.service : {}
  const gateway = isRecord(root.gateway) ? root.gateway : {}
  return {
    requestId,
    code: str(root.code),
    expiresAt: str(root.expiresAt),
    ...(str(root.pollSecret).trim() !== '' ? { pollSecret: str(root.pollSecret).trim() } : {}),
    service: {
      name: str(service.name, 'magpie-xdpool'),
      version: str(service.version, str(root.bridgeVersion, '0.3.0')),
      protocol: str(service.protocol, '1.0'),
    },
    gateway: { baseUrl: str(gateway.baseUrl) },
  }
}

export function parsePairStatus(value: unknown): PairStatus {
  const root = requireRecord(value, 'pair status')
  const status = str(root.status)
  if (status !== 'pending' && status !== 'approved' && status !== 'denied' && status !== 'expired' && status !== 'acked') {
    throw new ProtocolError('protocol_mismatch', `未知配对状态：${status}`)
  }
  return {
    status,
    ...(str(root.clientId) ? { clientId: str(root.clientId) } : {}),
    ...(str(root.token) ? { token: str(root.token) } : {}),
    ...(root.acked === true || status === 'acked' ? { acked: true } : {}),
  }
}
