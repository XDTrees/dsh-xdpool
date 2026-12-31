/**
 * Always-mounted Bridge v0.3 connection/pairing/read-only-snapshot controller.
 *
 * Mounted ONCE on the root plugin context (not inside either model lane), so Local mode
 * can pair, poll handshake, view cached/read-only Magpie quota snapshots, check in with
 * server cooldown, export diagnostic and reset handshake without touching model lanes.
 *
 * Security:
 * - `controlUrl` goes through `assertControlBase` (strict 127.0.0.1 / localhost / ::1).
 * - `pollSecret` and `token` stay on the DSH host; HTTP responses to the browser never carry them.
 * - Pending `requestId` + `pollSecret` and token are persisted in DSH's own `.xdpool` private files.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  clearPairing, clearPendingPairing, readPairing, readPendingPairing, writePairing, writePendingPairing,
  type PendingBridgePairing,
} from './pairing-store.ts'
import { MagpieControlClient, MagpieControlError, bridgeErrorHttpStatus } from './magpie-client.ts'
import { MAGPIE_CONTROL_DEFAULT, ProtocolError, assertControlBase, isLoopbackUrl } from './protocol.ts'
import {
  markSnapshotStale, validateBridgeQuotaSnapshot,
  type BridgeErrorCode, type BridgeQuotaSnapshot,
} from '../shared/quota-contract/index.ts'
import {
  POOL_MAGPIE_CHECKIN_PATH, POOL_MAGPIE_DIAGNOSTIC_PATH, POOL_MAGPIE_HANDSHAKE_RESET_PATH,
  POOL_MAGPIE_PAIR_START_PATH, POOL_MAGPIE_PAIR_STATUS_PATH, POOL_MAGPIE_SNAPSHOT_PATH,
  POOL_MAGPIE_SNAPSHOT_REFRESH_PATH, POOL_MAGPIE_STATUS_PATH, POOL_MAGPIE_UNPAIR_PATH,
} from '../status-paths.ts'

export const BRIDGE_LOOPBACK_WARNING = 'Magpie Bridge 仅允许本机回环连接（127.0.0.1 / ::1）。额度查看、配对与模型 lane 切换相互独立；签到为 WorkBuddy 全局操作。'

export interface ModelLaneStatusInfo {
  ready: boolean
  code?: string
  status?: number
  message?: string
}

export interface BridgeCoreOptions {
  controlUrl?: string
  getControlUrl?: () => string | undefined
  fetchImpl?: typeof fetch
  pairingFile?: string
  pendingFile?: string
  now?: () => number
  getRunMode?: () => string
  logger?: { info?: (message: string) => void; warn?: (message: string) => void }
  onPairingChanged?: () => void
}

interface CachedSnapshot {
  snapshot: BridgeQuotaSnapshot
  etag: string
  updatedAtMs: number
}

interface RouteResult {
  status: number
  body: Record<string, unknown>
  headers?: Record<string, string>
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && v !== undefined && !Array.isArray(v)
}

export function createBridgeCoreController(options: BridgeCoreOptions = {}) {
  const now = options.now ?? (() => Date.now())
  const pairingFile = options.pairingFile ?? undefined
  const pendingFile = options.pendingFile ?? undefined
  const readStoredPairing = () => pairingFile !== undefined ? readPairing(pairingFile) : readPairing()
  const readStoredPending = () => pendingFile !== undefined ? readPendingPairing(pendingFile) : readPendingPairing()
  const writeStoredPairing = (value: Parameters<typeof writePairing>[0]) => pairingFile !== undefined ? writePairing(value, pairingFile) : writePairing(value)
  const clearStoredPairing = () => pairingFile !== undefined ? clearPairing(pairingFile) : clearPairing()
  const writeStoredPending = (value: PendingBridgePairing) => pendingFile !== undefined ? writePendingPairing(value, pendingFile) : writePendingPairing(value)
  const clearStoredPending = () => pendingFile !== undefined ? clearPendingPairing(pendingFile) : clearPendingPairing()

  const initialStored = readStoredPairing()
  const resolveConfiguredUrl = (override?: string): string => {
    const candidate = override ?? options.getControlUrl?.() ?? initialStored?.controlUrl ?? MAGPIE_CONTROL_DEFAULT
    try { return assertControlBase(candidate) } catch { return MAGPIE_CONTROL_DEFAULT }
  }

  let activeControlUrl = resolveConfiguredUrl(options.controlUrl)
  let token: string | undefined = initialStored !== undefined && initialStored.controlUrl === activeControlUrl
    ? initialStored.token
    : undefined
  let pending: PendingBridgePairing | undefined = readStoredPending()
  if (pending !== undefined) {
    try {
      if (Date.parse(pending.expiresAt) <= now()) throw new Error('expired')
      assertControlBase(pending.controlUrl)
    } catch {
      pending = undefined
      clearStoredPending()
    }
  }

  let cache: CachedSnapshot | undefined
  let healthCache: { value: Awaited<ReturnType<MagpieControlClient['health']>>; atMs: number } | undefined
  let lastHealthError: { code: string; status?: number; message: string } | undefined
  let modelLane: ModelLaneStatusInfo | undefined
  let pairingFlight: Promise<RouteResult> | undefined

  function makeClient(base: string = activeControlUrl, bearer: string | undefined = token): MagpieControlClient {
    return new MagpieControlClient({
      baseUrl: assertControlBase(base),
      ...(bearer !== undefined ? { token: bearer } : {}),
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    })
  }

  function clearPendingState(): void {
    pending = undefined
    clearStoredPending()
  }

  function errorPayload(error: unknown): { status: number; code: string; body: Record<string, unknown> } {
    let code = 'UNREACHABLE'
    let status = 502
    let message = '读取 XDPool Bridge 失败'
    let bridgeCode: string | undefined = 'UNREACHABLE'
    let legacyCode: string | undefined

    if (error instanceof MagpieControlError) {
      code = error.code // Verbatim passthrough (410 PAIRING_EXPIRED / 403 PAIRING_DENIED / 429 RATE_LIMITED etc.)
      message = error.message
      bridgeCode = code === 'magpie_offline' ? 'UNREACHABLE' : code
      if (code === 'magpie_offline') {
        legacyCode = 'magpie_offline'
        status = 502
      } else {
        status = bridgeErrorHttpStatus(error)
        if (status === 502 && code === 'AUTH_INVALID') status = 401
        legacyCode = error.legacyCode ?? (code === 'UNREACHABLE' ? 'magpie_offline' : undefined)
      }
    } else if (error instanceof ProtocolError) {
      code = error.code
      message = error.message
      status = 400
      bridgeCode = code === 'protocol_mismatch' ? 'SCHEMA_MISMATCH' : undefined
    } else {
      message = error instanceof Error ? error.message : String(error)
      legacyCode = 'magpie_offline'
    }

    const body: Record<string, unknown> = {
      ok: false,
      code,
      ...(bridgeCode !== undefined ? { bridgeCode } : {}),
      ...(legacyCode !== undefined ? { legacyCode } : {}),
      message,
      error: { code, message },
    }
    return { status, code, body }
  }

  function snapshotMeta() {
    if (!cache) return null
    return {
      snapshotId: cache.snapshot.snapshotId,
      etag: cache.etag,
      stale: cache.snapshot.source.stale,
      staleReason: cache.snapshot.source.staleReason ?? null,
      generatedAt: cache.snapshot.generatedAt,
      lastGoodAt: cache.snapshot.source.lastGoodAt,
      updatedAt: new Date(cache.updatedAtMs).toISOString(),
    }
  }

  function snapshotSuccess(snapshot: BridgeQuotaSnapshot, etag: string, extra: Record<string, unknown> = {}): RouteResult {
    const stale = snapshot.source.stale
    const partial = snapshot.groups.some((g) => g.status === 'warn' || g.errorCode === 'UPSTREAM_PARTIAL')
    return {
      status: 200,
      body: {
        ok: true,
        snapshot,
        etag,
        stale,
        staleReason: snapshot.source.staleReason ?? null,
        ...(stale ? { warningCode: 'SNAPSHOT_STALE' as BridgeErrorCode } : partial ? { warningCode: 'UPSTREAM_PARTIAL' as BridgeErrorCode } : {}),
        ...extra,
      },
      ...(etag ? { headers: { etag } } : {}),
    }
  }

  function snapshotFailure(error: unknown): RouteResult {
    const err = errorPayload(error)
    return {
      status: err.status,
      body: {
        ...err.body,
        stale: cache !== undefined || isRecord(err.body.snapshot),
        snapshot: cache?.snapshot ?? (isRecord(err.body.snapshot) ? err.body.snapshot : null),
        etag: cache?.etag ?? null,
        lastGoodAt: cache?.snapshot.source.lastGoodAt ?? null,
      },
      ...(cache?.etag ? { headers: { etag: cache.etag } } : {}),
    }
  }

  function requireTokenOrError(): RouteResult | undefined {
    if (token !== undefined && token !== '') return undefined
    const body: Record<string, unknown> = {
      ok: false,
      code: 'AUTH_INVALID',
      bridgeCode: 'AUTH_INVALID',
      message: '尚未配对到本机 XDPool Bridge，请先发起配对',
      error: { code: 'AUTH_INVALID', message: '尚未配对到本机 XDPool Bridge' },
      stale: cache !== undefined,
      snapshot: cache?.snapshot ?? null,
      lastGoodAt: cache?.snapshot.source.lastGoodAt ?? null,
    }
    return { status: 401, body, ...(cache?.etag ? { headers: { etag: cache.etag } } : {}) }
  }

  async function status(refreshHealth = false): Promise<RouteResult> {
    const shouldProbe = refreshHealth || healthCache === undefined || now() - healthCache.atMs > 15_000 || lastHealthError !== undefined
    if (shouldProbe) {
      try {
        const next = await makeClient().health()
        healthCache = { value: next, atMs: now() }
        lastHealthError = undefined
      } catch (error) {
        lastHealthError = error instanceof MagpieControlError
          ? { code: error.code, ...(error.status !== undefined ? { status: error.status } : {}), message: error.message }
          : { code: 'magpie_offline', message: error instanceof Error ? error.message : String(error) }
      }
    }
    const controlUrl = activeControlUrl
    const bridgeOnline = healthCache !== undefined && lastHealthError === undefined
    const paired = token !== undefined && (healthCache?.value.paired ?? true)
    const healthBody = healthCache !== undefined ? { service: healthCache.value.service, gateway: { ...healthCache.value.gateway, online: bridgeOnline } } : undefined
    const runMode = options.getRunMode?.() ?? 'local'
    const magpieMode = {
      mode: runMode,
      controlUrl,
      manageUrl: controlUrl,
      paired,
      handshakeState: pending !== undefined ? 'pending' : paired ? 'paired' : 'unpaired',
      ...(healthBody !== undefined ? { health: healthBody } : {}),
      ...(lastHealthError !== undefined ? { lastError: lastHealthError } : {}),
      ...(modelLane !== undefined ? { modelLane } : {}),
    }
    return {
      status: 200,
      body: {
        ok: true,
        mode: runMode,
        magpieMode,
        controlUrl,
        manageUrl: controlUrl,
        paired,
        bridgeOnline,
        modeLabel: 'loopback-bridge',
        warning: BRIDGE_LOOPBACK_WARNING,
        pending: pending !== undefined
          ? { requestId: pending.requestId, ...(pending.code !== undefined ? { code: pending.code } : {}), expiresAt: pending.expiresAt, handshakeState: 'pending' }
          : null,
        ...(lastHealthError !== undefined ? { error: lastHealthError, code: lastHealthError.code } : {}),
        ...(modelLane !== undefined && !modelLane.ready && modelLane.code ? { modelLaneError: modelLane } : {}),
        snapshot: snapshotMeta(),
      },
    }
  }

  async function startPairing(input: { controlUrl?: unknown } = {}): Promise<RouteResult> {
    const requested = typeof input.controlUrl === 'string' && input.controlUrl.trim() !== '' ? input.controlUrl : activeControlUrl
    let nextUrl: string
    try {
      nextUrl = assertControlBase(requested)
    } catch (error) {
      const err = errorPayload(error)
      return { status: 400, body: { ...err.body, code: 'NON_LOOPBACK_CONTROL_URL', error: { code: 'NON_LOOPBACK_CONTROL_URL', message: err.body.message } } }
    }
    try {
      const nextClient = makeClient(nextUrl, undefined)
      const challenge = await nextClient.startPairing('DSH XDPool', '3.9.0')
      if (!challenge.pollSecret) throw new MagpieControlError('SCHEMA_MISMATCH', 'Bridge 未返回 pollSecret（需要加固版 Bridge v0.3+）', 502)
      const nextPending: PendingBridgePairing = {
        version: 1,
        controlUrl: nextUrl,
        requestId: challenge.requestId,
        pollSecret: challenge.pollSecret,
        ...(challenge.code ? { code: challenge.code } : {}),
        expiresAt: challenge.expiresAt,
      }
      writeStoredPending(nextPending)
      pending = nextPending
      activeControlUrl = nextUrl
      healthCache = undefined
      return {
        status: 200,
        body: {
          ok: true,
          controlUrl: nextUrl,
          requestId: challenge.requestId,
          code: challenge.code,
          expiresAt: challenge.expiresAt,
          handshakeState: 'pending',
        },
      }
    } catch (error) {
      return snapshotFailure(error)
    }
  }

  async function pollPairing(requestIdArg?: string): Promise<RouteResult> {
    if (pairingFlight) return await pairingFlight
    pairingFlight = (async (): Promise<RouteResult> => {
      const p = pending ?? readStoredPending()
      if (!p) return { status: 400, body: { ok: false, code: 'BAD_REQUEST', error: { code: 'BAD_REQUEST', message: '缺少进行中的配对请求，请先发起配对' } } }
      if (requestIdArg !== undefined && requestIdArg !== '' && requestIdArg !== p.requestId) {
        return { status: 400, body: { ok: false, code: 'BAD_REQUEST', error: { code: 'BAD_REQUEST', message: 'requestId 与当前握手不匹配' } } }
      }
      if (Date.parse(p.expiresAt) <= now()) {
        clearPendingState()
        return { status: 410, body: { ok: false, code: 'PAIRING_EXPIRED', error: { code: 'PAIRING_EXPIRED', message: '配对请求已过期，请重新发起配对' } } }
      }
      try {
        const pairClient = makeClient(p.controlUrl, undefined)
        const result = await pairClient.pairStatus(p.requestId, p.pollSecret)
        if (result.status === 'approved' && result.token) {
          writeStoredPairing({
            version: 1,
            controlUrl: p.controlUrl,
            token: result.token,
            ...(result.clientId !== undefined ? { clientId: result.clientId } : {}),
            savedAt: new Date(now()).toISOString(),
          })
          // Bounded ACK retry: Bridge only drops pending state after ACK. Never log raw error
          // messages or pollSecret; token is already persisted locally so pairing still works.
          let acked = false
          let lastAckError: unknown
          for (let attempt = 1; attempt <= 3; attempt += 1) {
            try {
              await pairClient.ackPairing(p.requestId, p.pollSecret)
              acked = true
              break
            } catch (error) {
              lastAckError = error
              if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 50 * attempt))
            }
          }
          if (!acked) {
            const code = lastAckError instanceof MagpieControlError
              ? lastAckError.code.replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'UNKNOWN_ERROR'
              : 'TRANSPORT_ERROR'
            const status = lastAckError instanceof MagpieControlError && lastAckError.status !== undefined
              ? ` (http=${lastAckError.status})`
              : ''
            options.logger?.warn?.(`dsh-xdpool: Bridge 配对 ACK 在 3 次尝试后仍未确认（code=${code}${status}）；token 已本地保存，后续状态轮询仍可完成握手`)
          }
          token = result.token
          activeControlUrl = p.controlUrl
          healthCache = undefined
          clearPendingState()
          options.onPairingChanged?.()
          return { status: 200, body: { ok: true, status: 'approved', paired: true, acked } }
        }
        if (result.status === 'pending') {
          return { status: 200, body: { ok: true, status: 'pending', paired: token !== undefined, expiresAt: p.expiresAt } }
        }
        if (result.status === 'denied') {
          clearPendingState()
          return { status: 403, body: { ok: false, code: 'PAIRING_DENIED', error: { code: 'PAIRING_DENIED', message: '配对请求已被拒绝' } } }
        }
        if (result.status === 'expired') {
          clearPendingState()
          return { status: 410, body: { ok: false, code: 'PAIRING_EXPIRED', error: { code: 'PAIRING_EXPIRED', message: '配对请求已过期' } } }
        }
        // status === 'approved' with acked=true and no token (e.g. reloaded after ack).
        if (token !== undefined && readStoredPairing()?.controlUrl === p.controlUrl) {
          clearPendingState()
          return { status: 200, body: { ok: true, status: 'approved', paired: true, acked: true } }
        }
        clearPendingState()
        return { status: 410, body: { ok: false, code: 'PAIRING_EXPIRED', error: { code: 'PAIRING_EXPIRED', message: 'token 已投递且无法再次获取，请重置握手后重试' } } }
      } catch (error) {
        const err = errorPayload(error)
        if (err.status === 410 || err.code === 'PAIRING_EXPIRED' || (err.status === 403 && err.code === 'PAIRING_DENIED')) {
          clearPendingState()
        }
        return { status: err.status, body: err.body }
      }
    })().finally(() => { pairingFlight = undefined })
    return await pairingFlight
  }

  async function getSnapshot(input: { ifNoneMatch?: string; bypassCache?: boolean } = {}): Promise<RouteResult> {
    const unauthorized = requireTokenOrError()
    if (unauthorized) return unauthorized
    const ifNoneMatch = input.bypassCache
      ? undefined
      : input.ifNoneMatch !== undefined && input.ifNoneMatch !== ''
        ? input.ifNoneMatch
        : cache?.etag
    try {
      let result = await makeClient().snapshot(ifNoneMatch !== undefined ? { ifNoneMatch } : {})
      if (result.notModified) {
        // 304: reuse ONLY a locally cached snapshot that still passes Package A validation.
        const validCache = cache !== undefined && validateBridgeQuotaSnapshot(cache.snapshot).ok
        if (!validCache) {
          result = await makeClient().snapshot({})
        } else {
          return snapshotSuccess(cache!.snapshot, cache!.etag, { cached: true, notModified: true })
        }
      }
      const snap = result.snapshot
      if (!snap) throw new MagpieControlError('SCHEMA_MISMATCH', 'Bridge 快照响应为空', 502)
      cache = { snapshot: snap, etag: result.etag, updatedAtMs: now() }
      return snapshotSuccess(snap, result.etag, { cached: false, notModified: false })
    } catch (error) {
      return snapshotFailure(error)
    }
  }

  async function refreshSnapshot(): Promise<RouteResult> {
    const unauthorized = requireTokenOrError()
    if (unauthorized) return unauthorized
    try {
      const result = await makeClient().refreshSnapshot()
      const snap = result.snapshot
      if (!snap) throw new MagpieControlError('SCHEMA_MISMATCH', 'Bridge refresh 快照为空', 502)
      cache = { snapshot: snap, etag: result.etag, updatedAtMs: now() }
      return snapshotSuccess(snap, result.etag, {
        cooledDown: result.cooledDown === true,
        cooldownUntil: result.cooldownUntil ?? null,
      })
    } catch (error) {
      return snapshotFailure(error)
    }
  }

  async function checkin(): Promise<RouteResult> {
    const unauthorized = requireTokenOrError()
    if (unauthorized) return unauthorized
    try {
      const receipt = await makeClient().checkin()
      // Bridge v0.3 may return updated cooldown metadata in `snapshot`; accept ONLY if valid.
      if (isRecord(receipt.snapshot)) {
        const check = validateBridgeQuotaSnapshot(receipt.snapshot)
        if (check.ok) {
          cache = { snapshot: check.value, etag: '', updatedAtMs: now() }
        }
      }
      return { status: 200, body: { ...receipt, ok: receipt.ok !== false } }
    } catch (error) {
      const err = errorPayload(error)
      return { status: err.status, body: err.body }
    }
  }

  async function diagnostic(): Promise<RouteResult> {
    const unauthorized = requireTokenOrError()
    if (unauthorized) return unauthorized
    try {
      const body = await makeClient().diagnostic()
      return { status: 200, body }
    } catch (error) {
      return snapshotFailure(error)
    }
  }

  async function resetHandshake(): Promise<RouteResult> {
    if (token !== undefined) {
      try { await makeClient().unpair() } catch { /* local reset still succeeds if Bridge offline */ }
    }
    token = undefined
    clearStoredPairing()
    clearPendingState()
    healthCache = undefined
    lastHealthError = undefined
    if (cache !== undefined) {
      // Keep old numbers for continuity, explicitly marked stale with AUTH_INVALID.
      cache = { ...cache, snapshot: markSnapshotStale(cache.snapshot, 'AUTH_INVALID'), etag: '' }
    }
    options.onPairingChanged?.()
    return { status: 200, body: { ok: true, paired: false, reset: true, scope: 'loopback-bridge' } }
  }

  return {
    get controlUrl(): string { return activeControlUrl },
    get paired(): boolean { return token !== undefined },
    get hasPending(): boolean { return pending !== undefined },
    setModelLaneState(info: ModelLaneStatusInfo): void { modelLane = info },
    client(): MagpieControlClient { return makeClient() },
    status, startPairing, pollPairing, getSnapshot, refreshSnapshot, checkin, diagnostic, resetHandshake,
  }
}

export type BridgeCoreController = ReturnType<typeof createBridgeCoreController>

function localRequest(req: IncomingMessage): boolean {
  const host = req.headers.host
  if (typeof host === 'string' && host !== '') {
    try {
      const u = new URL(`http://${host}`)
      if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname.toLowerCase())) return false
    } catch { return false }
  }
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin === '') return true
  return isLoopbackUrl(origin)
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(text)
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size <= 1024 * 1024) chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(isRecord(parsed) ? parsed : {})
      } catch { resolve({}) }
    })
    req.on('error', () => resolve({}))
  })
}

export interface WebRouteContext {
  webServer: {
    register(route: {
      kind: 'exact'
      path: string
      handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
    }): () => void
  }
  effect(fn: () => unknown): unknown
}

/**
 * Mount minimal bridge routes on the ROOT ctx — survives Local↔Magpie lane switches.
 * Does NOT register gateway-keys, groups, plugins, provider.toggle/test or model test routes.
 */
export function registerBridgeCoreRoutes(
  ctx: { inject(names: string[], callback: (webCtx: WebRouteContext) => void): void },
  core: BridgeCoreController,
): void {
  ctx.inject(['webServer'], (webCtx) => {
    const disposers: Array<() => void> = []
    const add = (path: string, run: (req: IncomingMessage, body: Record<string, unknown>, url: URL) => Promise<RouteResult>): void => {
      disposers.push(webCtx.webServer.register({
        kind: 'exact',
        path,
        handler: async (req, res) => {
          try {
            if (!localRequest(req)) {
              sendJson(res, 403, { ok: false, code: 'FORBIDDEN', error: { code: 'forbidden', message: 'origin-not-trusted' } })
              return
            }
            const url = new URL(req.url ?? '/', 'http://127.0.0.1')
            const method = req.method ?? 'GET'
            const needsBody = method !== 'GET'
            if (needsBody && method !== 'POST' && method !== 'DELETE') {
              sendJson(res, 405, { ok: false, error: { code: 'bad_request', message: 'method not allowed' } })
              return
            }
            const body = needsBody ? await readBody(req) : {}
            const result = await run(req, body, url)
            sendJson(res, result.status, result.body, result.headers)
          } catch (error) {
            sendJson(res, 502, { ok: false, code: 'UNKNOWN_ERROR', error: { code: 'internal', message: error instanceof Error ? error.message : String(error) } })
          }
        },
      }))
    }

    add(POOL_MAGPIE_STATUS_PATH, async (req, _body, url) => {
      if (req.method !== 'GET' && req.method !== undefined) return { status: 405, body: { ok: false, error: { code: 'bad_request', message: 'GET only' } } }
      return await core.status(url.searchParams.get('refresh') === '1')
    })
    add(POOL_MAGPIE_PAIR_START_PATH, async (req, body) => {
      if (req.method !== 'POST') return { status: 405, body: { ok: false, error: { code: 'bad_request', message: 'POST only' } } }
      return await core.startPairing({ controlUrl: body.controlUrl })
    })
    add(POOL_MAGPIE_PAIR_STATUS_PATH, async (req, body, url) => {
      const method = req.method ?? 'GET'
      if (method !== 'GET' && method !== 'POST') return { status: 405, body: { ok: false, error: { code: 'bad_request', message: 'GET or POST' } } }
      const requestId = method === 'GET' ? url.searchParams.get('requestId') ?? undefined : typeof body.requestId === 'string' ? body.requestId : undefined
      return await core.pollPairing(requestId)
    })
    const unpairHandler = async (req: IncomingMessage): Promise<RouteResult> => {
      if (req.method !== 'POST') return { status: 405, body: { ok: false, error: { code: 'bad_request', message: 'POST only' } } }
      return await core.resetHandshake()
    }
    add(POOL_MAGPIE_UNPAIR_PATH, (req) => unpairHandler(req))
    add(POOL_MAGPIE_HANDSHAKE_RESET_PATH, (req) => unpairHandler(req))

    add(POOL_MAGPIE_SNAPSHOT_PATH, async (req, _body, url) => {
      if (req.method !== 'GET' && req.method !== undefined) return { status: 405, body: { ok: false, error: { code: 'bad_request', message: 'GET only' } } }
      const inm = req.headers['if-none-match']
      const explicitRefresh = url.searchParams.get('refresh') === '1'
      return await core.getSnapshot({
        ...(!explicitRefresh && typeof inm === 'string' ? { ifNoneMatch: inm } : {}),
        bypassCache: explicitRefresh,
      })
    })
    add(POOL_MAGPIE_SNAPSHOT_REFRESH_PATH, async (req) => {
      if (req.method !== 'POST') return { status: 405, body: { ok: false, error: { code: 'bad_request', message: 'POST only' } } }
      return await core.refreshSnapshot()
    })
    add(POOL_MAGPIE_CHECKIN_PATH, async (req) => {
      if (req.method !== 'POST') return { status: 405, body: { ok: false, error: { code: 'bad_request', message: 'POST only' } } }
      return await core.checkin()
    })
    add(POOL_MAGPIE_DIAGNOSTIC_PATH, async (req) => {
      if (req.method !== 'GET' && req.method !== undefined) return { status: 405, body: { ok: false, error: { code: 'bad_request', message: 'GET only' } } }
      return await core.diagnostic()
    })

    webCtx.effect(() => () => {
      for (const dispose of disposers.splice(0)) {
        try { dispose() } catch {}
      }
    })
  })
}
