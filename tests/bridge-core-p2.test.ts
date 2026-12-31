/**
 * P2 验收：薄适配层 / 回环强制 / pollSecret 持久化 / ETag 304 本地校验 /
 * 410·403·429 原码透传 / 危险路由清零 / 冷启动半挂载修复。
 * 全部使用 127.0.0.1 临时端口与临时目录，不触碰任何真实凭据或上游。
 */
import { afterEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import { mkdtempSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createBridgeCoreController, registerBridgeCoreRoutes,
} from '../src/backend/bridge-core-controller.ts'
import { MagpieControlClient, MagpieControlError } from '../src/backend/magpie-client.ts'
import { assertControlBase, normalizeControlBase } from '../src/backend/protocol.ts'
import { createModeController, createModeRouteHandler } from '../src/backend/mode-controller.ts'
import { writePairing } from '../src/backend/pairing-store.ts'
import { applyMagpieMode } from '../src/backend/magpie-mode.ts'
import { fromLegacyBridge, type BridgeQuotaSnapshot } from '../src/shared/quota-contract/index.ts'
import {
  POOL_MAGPIE_ACTION_PATH, POOL_MAGPIE_CHECKIN_PATH, POOL_MAGPIE_DIAGNOSTIC_PATH,
  POOL_MAGPIE_GATEWAY_KEYS_PATH, POOL_MAGPIE_GROUPS_PATH, POOL_MAGPIE_PAIR_START_PATH,
  POOL_MAGPIE_PAIR_STATUS_PATH, POOL_MAGPIE_PLUGINS_PATH, POOL_MAGPIE_PROVIDERS_PATH,
  POOL_MAGPIE_SNAPSHOT_PATH, POOL_MAGPIE_SNAPSHOT_REFRESH_PATH, POOL_MAGPIE_STATUS_PATH,
  POOL_MAGPIE_UNPAIR_PATH, POOL_MODE_PATH,
} from '../src/status-paths.ts'

const POLL_SECRET = 'poll-secret-abcdef1234567890'
const TOKEN = 'bridge-bearer-token-abcdef1234567890'
const CREDITS = 234.5

function sampleSnapshot(credits = CREDITS): BridgeQuotaSnapshot {
  return fromLegacyBridge({
    quotas: [{
      provider: 'workbuddy', name: 'WorkBuddy', kind: 'subscription',
      windows: [{ name: 'Credits', used: 100 - credits, remaining: credits, limit: 100, unit: 'credits' }],
    } as never],
    accounts: [{ provider: 'workbuddy', id: 'acc-1', label: 'worker', checkinState: 'unknown' } as never],
  })
}

interface RecordedCall {
  method: string
  path: string
  rawUrl: string
  headers: http.IncomingHttpHeaders
  body: Record<string, unknown>
}

interface FakeBridgeState {
  baseUrl: string
  calls: RecordedCall[]
  approved: boolean
  acked: boolean
  snapshotError: { status: number; code: string } | null
  pairError: { status: number; code: string } | null
  healthStatus: number
  healthCode: string
  snapshotCount: number
  refreshCount: number
  checkinCount: number
  ackCount: number
  close(): Promise<void>
}

async function startFakeBridge(): Promise<FakeBridgeState> {
  const baseSnap = sampleSnapshot(CREDITS)
  const etag = `W/"${baseSnap.snapshotId}-live-ok"`
  const state: FakeBridgeState = {
    baseUrl: '', calls: [], approved: false, acked: false,
    snapshotError: null, pairError: null,
    healthStatus: 200, healthCode: 'OK',
    snapshotCount: 0, refreshCount: 0, checkinCount: 0, ackCount: 0,
    close: async () => {},
  }
  const server = http.createServer((req, res) => {
    void (async () => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : {}
      state.calls.push({ method: req.method ?? 'GET', path: u.pathname, rawUrl: req.url ?? '', headers: req.headers, body })
      const send = (status: number, payload: unknown, headers: Record<string, string> = {}): void => {
        const text = payload === null ? '' : JSON.stringify(payload)
        res.writeHead(status, { 'content-type': 'application/json', ...(text ? { 'content-length': Buffer.byteLength(text) } : {}), ...headers })
        res.end(text)
      }
      const authed = req.headers.authorization === `Bearer ${TOKEN}`
      const ct = req.headers['content-type']
      const customHeader = req.headers['x-xdpool-bridge']
      if ((req.method ?? 'GET') !== 'GET' && (ct !== 'application/json' || customHeader !== '1')) {
        return send(415, { ok: false, code: 'UNSUPPORTED_MEDIA_TYPE', error: { code: 'UNSUPPORTED_MEDIA_TYPE' } })
      }
      if (u.pathname === '/xdpool/v1/health') {
        if (state.healthStatus !== 200) return send(state.healthStatus, { ok: false, code: state.healthCode, error: { code: state.healthCode, message: 'health failure' } })
        return send(200, { ok: true, bridgeVersion: '0.3.0', service: { name: 'magpie-xdpool', version: '0.3.0', protocol: '1.0' }, mode: 'loopback', paired: authed })
      }
      if (u.pathname === '/xdpool/v1/pair/request') {
        return send(200, { ok: true, requestId: 'req-p2-1', pollSecret: POLL_SECRET, code: 'XY2345', expiresAt: new Date(Date.now() + 120_000).toISOString() })
      }
      if (u.pathname === '/xdpool/v1/pair/status') {
        if (state.pairError) return send(state.pairError.status, { ok: false, code: state.pairError.code, error: { code: state.pairError.code, message: 'pair error' } })
        if (body.pollSecret !== POLL_SECRET || body.requestId !== 'req-p2-1') {
          return send(403, { ok: false, code: 'AUTH_INVALID', error: { code: 'AUTH_INVALID', message: 'bad pollSecret' } })
        }
        if (!state.approved) return send(200, { ok: true, status: 'pending', expiresAt: new Date(Date.now() + 60_000).toISOString() })
        if (state.acked) return send(200, { ok: true, status: 'approved', acked: true, clientId: 'c-1' })
        return send(200, { ok: true, status: 'approved', token: TOKEN, clientId: 'c-1' })
      }
      if (u.pathname === '/xdpool/v1/pair/ack') {
        if (body.pollSecret !== POLL_SECRET) return send(403, { ok: false, code: 'AUTH_INVALID' })
        state.acked = true
        state.ackCount += 1
        return send(200, { ok: true, status: 'acked' })
      }
      if (u.pathname === '/xdpool/v1/pair/reset') {
        if (!authed) return send(401, { ok: false, code: 'AUTH_INVALID' })
        return send(200, { ok: true, scope: 'self', revoked: 1 })
      }
      if (u.pathname === '/xdpool/v1/snapshot') {
        state.snapshotCount += 1
        if (state.snapshotError) return send(state.snapshotError.status, { ok: false, code: state.snapshotError.code, error: { code: state.snapshotError.code, message: state.snapshotError.code } })
        if (!authed) return send(401, { ok: false, code: 'AUTH_INVALID', error: { code: 'AUTH_INVALID' } })
        if (req.headers['if-none-match'] === etag) return send(304, null, { etag })
        return send(200, { ...baseSnap, ok: true, stale: false, source: { ...baseSnap.source, mode: 'live', stale: false } }, { etag })
      }
      if (u.pathname === '/xdpool/v1/snapshot/refresh') {
        state.refreshCount += 1
        if (!authed) return send(401, { ok: false, code: 'AUTH_INVALID' })
        if (state.snapshotError) return send(state.snapshotError.status, { ok: false, code: state.snapshotError.code, error: { code: state.snapshotError.code } })
        return send(200, { ...baseSnap, ok: true, cooledDown: state.refreshCount > 1, cooldownUntil: new Date(Date.now() + 60_000).toISOString() }, { etag })
      }
      if (u.pathname === '/xdpool/v1/actions/checkin') {
        state.checkinCount += 1
        if (!authed) return send(401, { ok: false, code: 'AUTH_INVALID' })
        return send(200, { ok: true, scope: 'global', cooledDown: false, cooldownUntil: new Date(Date.now() + 300_000).toISOString(), reason: 'workbuddy-global' })
      }
      if (u.pathname === '/xdpool/v1/diagnostic') {
        if (!authed) return send(401, { ok: false, code: 'AUTH_INVALID' })
        return send(200, { format: 'xdpool-bridge-diagnostic/1', exportedAt: new Date().toISOString(), meta: { bridgeVersion: '0.3.0' }, snapshot: { ...baseSnap, groups: [] } })
      }
      return send(404, { ok: false, code: 'NOT_FOUND', error: { code: 'NOT_FOUND' } })
    })().catch((e: unknown) => {
      res.writeHead(500); res.end(String(e))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  state.baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  state.close = () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) })
  return state
}

async function mountDshRoutes(core: ReturnType<typeof createBridgeCoreController>) {
  const routes = new Map<string, (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>>()
  const effects: Array<() => void> = []
  const ctx = {
    inject(_names: string[], cb: (webCtx: unknown) => void) {
      cb({
        webServer: {
          register(route: { path: string; handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> }) {
            routes.set(route.path, route.handler)
            return () => { routes.delete(route.path) }
          },
        },
        effect(fn: () => unknown) { const d = fn(); if (typeof d === 'function') effects.push(d as () => void) },
      })
    },
  }
  registerBridgeCoreRoutes(ctx as never, core)
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const handler = routes.get(pathname)
    if (!handler) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: { code: 'not_found' } }))
      return
    }
    void handler(req, res)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return {
    baseUrl,
    routes,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      for (const d of effects.splice(0)) d()
    },
  }
}

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'xdpool-c-p2-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

async function pairFully(dshBase: string): Promise<void> {
  const start = await fetch(`${dshBase}${POOL_MAGPIE_PAIR_START_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
  })
  expect(start.status).toBe(200)
  const body = await start.json() as Record<string, unknown>
  expect(JSON.stringify(body)).not.toContain(POLL_SECRET)
  const status = await fetch(`${dshBase}${POOL_MAGPIE_PAIR_STATUS_PATH}?requestId=${encodeURIComponent(String(body.requestId))}`)
  expect(status.status).toBe(200)
  const stBody = await status.json() as Record<string, unknown>
  expect(JSON.stringify(stBody)).not.toContain(POLL_SECRET)
  expect(JSON.stringify(stBody)).not.toContain(TOKEN)
}

describe('P2 回环强制', () => {
  it('normalizeControlBase / assertControlBase / client / startPairing 全拒绝非回环', async () => {
    for (const bad of ['http://192.168.1.5:3477', 'http://evil.example.com', 'http://user:pw@127.0.0.1:3477', 'http://127.0.0.1.evil.com', 'https://localhost:3477']) {
      expect(() => normalizeControlBase(bad)).toThrow()
      expect(() => assertControlBase(bad)).toThrow()
      expect(() => new MagpieControlClient({ baseUrl: bad })).toThrow()
    }
    expect(normalizeControlBase('http://127.0.0.1:3477/')).toBe('http://127.0.0.1:3477')
    expect(normalizeControlBase('localhost:3477')).toBe('http://localhost:3477')
    expect(assertControlBase('http://[::1]:3477')).toBe('http://[::1]:3477')

    const bridge = await startFakeBridge()
    try {
      const core = createBridgeCoreController({ pairingFile: join(makeTempDir(), 'p.json'), pendingFile: join(makeTempDir(), 'pend.json') })
      const res = await core.startPairing({ controlUrl: 'http://192.168.9.9:3477' })
      expect(res.status).toBe(400)
      expect(res.body.code).toBe('NON_LOOPBACK_CONTROL_URL')
      expect(bridge.calls).toHaveLength(0)
    } finally { await bridge.close() }
  })
})

describe('P2 桥核心路由常驻、pollSecret 宿主保存与快照/签到纪律', () => {
  it('Local/Magpie lane 切换不影响常驻桥路由；不提供危险薄路由', async () => {
    const bridge = await startFakeBridge()
    const dir = makeTempDir()
    const core = createBridgeCoreController({ pairingFile: join(dir, 'magpie-pairing.json'), pendingFile: join(dir, 'pending.json'), controlUrl: bridge.baseUrl })
    const host = await mountDshRoutes(core)
    try {
      const mustExist = [
        POOL_MAGPIE_STATUS_PATH, POOL_MAGPIE_PAIR_START_PATH, POOL_MAGPIE_PAIR_STATUS_PATH,
        POOL_MAGPIE_SNAPSHOT_PATH, POOL_MAGPIE_SNAPSHOT_REFRESH_PATH, POOL_MAGPIE_CHECKIN_PATH,
        POOL_MAGPIE_DIAGNOSTIC_PATH, POOL_MAGPIE_UNPAIR_PATH,
      ]
      for (const path of mustExist) expect(host.routes.has(path)).toBe(true)
      for (const danger of [POOL_MAGPIE_GATEWAY_KEYS_PATH, POOL_MAGPIE_GROUPS_PATH, POOL_MAGPIE_ACTION_PATH, POOL_MAGPIE_PLUGINS_PATH, POOL_MAGPIE_PROVIDERS_PATH]) {
        expect(host.routes.has(danger)).toBe(false)
      }

      // Simulate model lane unmounts/remounts (Bridge v0.3 has no legacy /xdpool/catalog -> model lane unready, returns false).
      const laneEffects: Array<() => void> = []
      const ctxStub = {
        logger: { info() {}, warn() {} },
        effect(fn: () => (() => void) | void) { const d = fn(); if (typeof d === 'function') laneEffects.push(d) },
        llm: { listProviders: () => [] },
      }
      try {
        await applyMagpieMode(ctxStub as never, { magpieMode: true, magpieControlUrl: bridge.baseUrl })
      } finally {
        for (const d of laneEffects.reverse()) d()
      }
      expect(host.routes.has(POOL_MAGPIE_STATUS_PATH)).toBe(true)
      expect(host.routes.has(POOL_MAGPIE_SNAPSHOT_PATH)).toBe(true)

      const statusRes = await fetch(`${host.baseUrl}${POOL_MAGPIE_STATUS_PATH}?refresh=1`)
      expect(statusRes.status).toBe(200)
      const st = await statusRes.json() as Record<string, unknown>
      expect(st.paired).toBe(false)
      expect(st.bridgeOnline).toBe(true)
      expect(st.warning).toContain('回环')
      // Never requested any kept=... URLs.
      expect(bridge.calls.every(c => !c.rawUrl.includes('kept='))).toBe(true)
    } finally {
      await host.close()
      await bridge.close()
    }
  })

  it('pending 的 requestId+pollSecret 落盘私有文件、跨实例恢复完成轮询并 ack；pollSecret 不回浏览器', async () => {
    const bridge = await startFakeBridge()
    const dir = makeTempDir()
    const pairingFile = join(dir, 'magpie-pairing.json')
    const pendingFile = join(dir, 'magpie-pairing-pending.json')
    const coreA = createBridgeCoreController({ pairingFile, pendingFile, controlUrl: bridge.baseUrl })
    const hostA = await mountDshRoutes(coreA)
    try {
      const start = await fetch(`${hostA.baseUrl}${POOL_MAGPIE_PAIR_START_PATH}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ controlUrl: bridge.baseUrl }),
      })
      expect(start.status).toBe(200)
      const startText = await start.text()
      expect(startText).not.toContain(POLL_SECRET)
      const startBody = JSON.parse(startText) as { requestId: string }

      expect(statSync(pendingFile).size).toBeGreaterThan(0)
      if (process.platform !== 'win32') expect(statSync(pendingFile).mode & 0o777).toBe(0o600)
      const savedPending = JSON.parse(readFileSync(pendingFile, 'utf8')) as { requestId: string; pollSecret: string }
      expect(savedPending.requestId).toBe(startBody.requestId)
      expect(savedPending.pollSecret).toBe(POLL_SECRET)

      // Pending poll via fresh instance B simulating host reload (in-memory pending lost).
      bridge.approved = true
      const coreB = createBridgeCoreController({ pairingFile, pendingFile })
      const res = await coreB.pollPairing(startBody.requestId)
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ ok: true, status: 'approved', paired: true, acked: true })
      expect(JSON.stringify(res.body)).not.toContain(POLL_SECRET)
      expect(JSON.stringify(res.body)).not.toContain(TOKEN)
      expect(bridge.ackCount).toBe(1)
      const stored = JSON.parse(readFileSync(pairingFile, 'utf8')) as { token: string }
      expect(stored.token).toBe(TOKEN)
      expect(existsSync(pendingFile)).toBe(false) // cleared (unlinked)
      // Pair/status request to Bridge was POST with JSON + custom header.
      const pairStatusCall = bridge.calls.find(c => c.path === '/xdpool/v1/pair/status')!
      expect(pairStatusCall.method).toBe('POST')
      expect(pairStatusCall.headers['x-xdpool-bridge']).toBe('1')
      expect(pairStatusCall.headers['content-type']).toBe('application/json')
    } finally {
      await hostA.close()
      await bridge.close()
    }
  })

  it('ETag 304 复用本地缓存且重跑校验；缓存损坏遇 304 自动全量重拉；签到后不拉快照', async () => {
    const bridge = await startFakeBridge()
    const dir = makeTempDir()
    const pairingFile = join(dir, 'magpie-pairing.json')
    const core0 = createBridgeCoreController({ pairingFile, pendingFile: join(dir, 'pend.json'), controlUrl: bridge.baseUrl })
    await pairFullyWithBridge(bridge, core0)
    const core = createBridgeCoreController({ pairingFile, pendingFile: join(dir, 'pend2.json'), controlUrl: bridge.baseUrl })
    const host = await mountDshRoutes(core)
    try {
      const r1 = await fetch(`${host.baseUrl}${POOL_MAGPIE_SNAPSHOT_PATH}`)
      expect(r1.status).toBe(200)
      expect(r1.headers.get('etag')).toBeTruthy()
      const b1 = await r1.json() as { ok: boolean; snapshot: BridgeQuotaSnapshot; cached: boolean; notModified: boolean }
      expect(b1.ok).toBe(true)
      expect(b1.cached).toBe(false)
      expect(b1.snapshot.groups[0]?.metrics[0]?.value).toBe(CREDITS)

      // Browser sends If-None-Match; Bridge returns 304; DSH reuses its own cached & validated snapshot.
      const r2 = await fetch(`${host.baseUrl}${POOL_MAGPIE_SNAPSHOT_PATH}`, { headers: { 'if-none-match': r1.headers.get('etag')! } })
      expect(r2.status).toBe(200)
      const b2 = await r2.json() as { cached: boolean; notModified: boolean; snapshot: BridgeQuotaSnapshot }
      expect(b2.cached).toBe(true)
      expect(b2.notModified).toBe(true)
      expect(b2.snapshot.groups[0]?.metrics[0]?.value).toBe(CREDITS)

      // Fresh controller with EMPTY in-memory cache receives old browser ETag -> Bridge 304 -> MUST full refetch once.
      const core2 = createBridgeCoreController({ pairingFile, pendingFile: join(dir, 'pend-fresh.json'), controlUrl: bridge.baseUrl })
      const before = bridge.snapshotCount
      const r3 = await core2.getSnapshot({ ifNoneMatch: r1.headers.get('etag')! })
      expect(r3.status).toBe(200)
      const b3 = r3.body as { snapshot: BridgeQuotaSnapshot; cached: boolean }
      expect(b3.cached).toBe(false)
      expect(b3.snapshot.groups[0]?.metrics[0]?.value).toBe(CREDITS)
      expect(bridge.snapshotCount).toBe(before + 2) // one 304 (no cache) + one full refetch

      // Manual refresh twice -> second cooledDown true; no kept query ever sent.
      const ref1 = await (await fetch(`${host.baseUrl}${POOL_MAGPIE_SNAPSHOT_REFRESH_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json() as { ok: boolean; cooledDown: boolean }
      const ref2 = await (await fetch(`${host.baseUrl}${POOL_MAGPIE_SNAPSHOT_REFRESH_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json() as { ok: boolean; cooledDown: boolean }
      expect(ref1.cooledDown).toBe(false)
      expect(ref2.cooledDown).toBe(true)

      // Checkin: uses actions/checkin, returns cooldown info, never triggers an extra snapshot GET.
      const beforeSnapshotGets = bridge.calls.filter(c => c.path === '/xdpool/v1/snapshot' && c.method === 'GET').length
      const ciRes = await fetch(`${host.baseUrl}${POOL_MAGPIE_CHECKIN_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      expect(ciRes.status).toBe(200)
      const ci = await ciRes.json() as { ok: boolean; scope: string; cooldownUntil: string }
      expect(ci.scope).toBe('global')
      expect(ci.cooldownUntil).toBeTruthy()
      const afterSnapshotGets = bridge.calls.filter(c => c.path === '/xdpool/v1/snapshot' && c.method === 'GET').length
      expect(afterSnapshotGets).toBe(beforeSnapshotGets)
      expect(bridge.calls.some(c => c.rawUrl.includes('kept='))).toBe(false)

      // Diagnostic route returns diagnostic JSON.
      const diagRes = await fetch(`${host.baseUrl}${POOL_MAGPIE_DIAGNOSTIC_PATH}`)
      expect(diagRes.status).toBe(200)
      expect((await diagRes.json() as { format: string }).format).toBe('xdpool-bridge-diagnostic/1')
    } finally {
      await host.close()
      await bridge.close()
    }
  })

  it('410/403/429 与 Bridge 大写码原样透传（非 502），失败时保留旧快照数值；本地网络失败标 magpie_offline', async () => {
    const bridge = await startFakeBridge()
    const dir = makeTempDir()
    const pairingFile = join(dir, 'magpie-pairing.json')
    writeFileSync(pairingFile, JSON.stringify({ version: 1, controlUrl: bridge.baseUrl, token: TOKEN, savedAt: new Date().toISOString() }), 'utf8')
    const core = createBridgeCoreController({ pairingFile, pendingFile: join(dir, 'pend.json'), controlUrl: bridge.baseUrl })
    const host = await mountDshRoutes(core)
    try {
      const warm = await (await fetch(`${host.baseUrl}${POOL_MAGPIE_SNAPSHOT_PATH}`)).json() as { snapshot: BridgeQuotaSnapshot }
      expect(warm.snapshot.groups[0]?.metrics[0]?.value).toBe(CREDITS)

      for (const [status, code] of [[410, 'PAIRING_EXPIRED'], [403, 'PAIRING_DENIED'], [429, 'RATE_LIMITED']] as const) {
        bridge.snapshotError = { status, code }
        const r = await fetch(`${host.baseUrl}${POOL_MAGPIE_SNAPSHOT_PATH}?refresh=1`)
        expect(r.status).toBe(status)
        const body = await r.json() as { code: string; error: { code: string }; snapshot: BridgeQuotaSnapshot }
        expect(body.code).toBe(code)
        expect(body.error.code).toBe(code)
        expect(body.snapshot.groups[0]?.metrics[0]?.value).toBe(CREDITS) // never wiped
        bridge.snapshotError = null

        await core.startPairing({ controlUrl: bridge.baseUrl })
        bridge.pairError = { status, code }
        const p = await core.pollPairing()
        expect(p.status).toBe(status)
        expect(p.body.code).toBe(code)
        bridge.pairError = null
      }
      bridge.snapshotError = null

      // Transport offline (close bridge) -> status bridgeOnline false with magpie_offline; snapshot fails 502 keeping cache values.
      await bridge.close()
      const st = await (await fetch(`${host.baseUrl}${POOL_MAGPIE_STATUS_PATH}?refresh=1`)).json() as { bridgeOnline: boolean; error?: { code: string }; code?: string }
      expect(st.bridgeOnline).toBe(false)
      expect(['magpie_offline', 'UNREACHABLE']).toContain(st.error?.code ?? st.code)
      const offSnap = await fetch(`${host.baseUrl}${POOL_MAGPIE_SNAPSHOT_PATH}`)
      expect(offSnap.status).toBe(502)
      const offBody = await offSnap.json() as { code: string; legacyCode?: string; snapshot: BridgeQuotaSnapshot }
      expect(offBody.code).toBe('UNREACHABLE')
      expect(offBody.legacyCode).toBe('magpie_offline')
      expect(offBody.snapshot.groups[0]?.metrics[0]?.value).toBe(CREDITS)

      // Reset handshake clears token/pairing and keeps stale values (AUTH_INVALID).
      const reset = await fetch(`${host.baseUrl}${POOL_MAGPIE_UNPAIR_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      expect(reset.status).toBe(200)
      const afterReset = await fetch(`${host.baseUrl}${POOL_MAGPIE_SNAPSHOT_PATH}`)
      expect(afterReset.status).toBe(401)
      const afterBody = await afterReset.json() as { code: string; snapshot: BridgeQuotaSnapshot }
      expect(afterBody.code).toBe('AUTH_INVALID')
      expect(afterBody.snapshot.groups[0]?.metrics[0]?.value).toBe(CREDITS)
    } finally {
      await host.close()
      await bridge.close()
    }
  })

  it('模型 lane 在 Bridge 返回 410/429 时通过 onModelLaneState 原样透出错误码与 HTTP 状态', async () => {
    const bridge = await startFakeBridge()
    const oldHome = process.env.DSH_HOME
    process.env.DSH_HOME = makeTempDir()
    writePairing({ version: 1, controlUrl: bridge.baseUrl, token: TOKEN, savedAt: new Date().toISOString() })
    try {
      bridge.healthStatus = 410
      bridge.healthCode = 'PAIRING_EXPIRED'
      const infos: Array<{ ready: boolean; code?: string; status?: number }> = []
      const laneEffects: Array<() => void> = []
      const ctx = {
        logger: { info() {}, warn() {} },
        effect(fn: () => (() => void) | void) { const d = fn(); if (typeof d === 'function') laneEffects.push(d) },
        llm: { listProviders: () => [] },
      }
      try {
        const ok = await applyMagpieMode(ctx as never, { magpieMode: true, magpieControlUrl: bridge.baseUrl, onModelLaneState: i => infos.push(i) })
        expect(ok).toBe(false)
        expect(infos.at(-1)).toMatchObject({ ready: false, code: 'PAIRING_EXPIRED', status: 410 })
      } finally {
        for (const d of laneEffects.reverse()) d()
      }
    } finally {
      if (oldHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = oldHome
      await bridge.close()
    }
  })
})

async function pairFullyWithBridge(bridge: FakeBridgeState, core: ReturnType<typeof createBridgeCoreController>): Promise<void> {
  const s = await core.startPairing({ controlUrl: bridge.baseUrl })
  expect(s.status).toBe(200)
  bridge.approved = true
  const p = await core.pollPairing()
  expect(p.status).toBe(200)
}

describe('P2 mode-controller 冷启动半挂载修复与 retry', () => {
  it('冷启动 magpie ready=false 自动 dispose 未就绪实例并回退挂载 local，状态明确且可 retry', async () => {
    const events: string[] = []
    let magpieShouldFail = true
    const controller = createModeController({
      initialMode: 'magpie',
      getControlUrl: () => 'http://127.0.0.1:3477',
      probeMagpie: async () => ({ online: true, paired: true }),
      mountLane: (mode) => {
        events.push(`mount:${mode}`)
        if (mode === 'magpie') {
          const fail = magpieShouldFail
          return {
            dispose: () => { events.push('dispose:magpie') },
            ready: Promise.resolve(!fail),
          }
        }
        return { dispose: () => { events.push('dispose:local') } }
      },
    })
    try {
      controller.start()
      expect(events).toEqual(['mount:magpie'])
      await controller.whenReady()
      expect(controller.mode).toBe('local')
      expect(controller.desiredMode).toBe('magpie')
      expect(controller.lifecycleState).toBe('degraded-local')
      expect(events).toEqual(['mount:magpie', 'dispose:magpie', 'mount:local'])
      const st = controller.status()
      expect(st.degraded).toBe(true)
      expect(st.error?.code).toBe('magpie_degraded')
      expect(st.canRetry).toBe(true)

      // Retry via controller.retry and via HTTP route {action:'retry'}.
      magpieShouldFail = false
      const retried = await controller.retry()
      expect(retried.ok).toBe(true)
      expect(controller.mode).toBe('magpie')
      expect(controller.lifecycleState).toBe('ready')
      expect(events.at(-1)).toBe('mount:magpie')
    } finally { controller.dispose() }
  })

  it('Local 回退也失败时 status=failed 且可后续恢复；dispose 后冷启动回调不再挂载', async () => {
    let failLocal = true
    let mounts = 0
    const c = createModeController({
      initialMode: 'magpie',
      getControlUrl: () => 'http://127.0.0.1:3477',
      mountLane: (mode) => {
        mounts += 1
        if (mode === 'local' && failLocal) throw new Error('local mount unavailable')
        return mode === 'magpie' ? { dispose() {}, ready: Promise.resolve(false) } : { dispose() {} }
      },
    })
    c.start()
    await c.whenReady()
    expect(c.mode).toBe('local')
    expect(c.lifecycleState).toBe('failed')
    expect(c.status().ok).toBe(false)
    failLocal = false
    const recovered = await c.retry('local')
    expect(recovered.ok).toBe(true)
    expect(c.lifecycleState).toBe('ready')
    c.dispose()

    let resolveMagpie!: (v: boolean) => void
    const slow = createModeController({
      initialMode: 'magpie',
      getControlUrl: () => 'http://127.0.0.1:3477',
      mountLane: (mode) => {
        if (mode !== 'magpie') { mounts += 1; return { dispose() {} } }
        return { dispose() {}, ready: new Promise<boolean>(r => { resolveMagpie = r }) }
      },
    })
    slow.start()
    const mountsBeforeDispose = mounts
    slow.dispose()
    resolveMagpie(false)
    await slow.whenReady()
    expect(mounts).toBe(mountsBeforeDispose)
  })

  it('路由 POST {action:"retry"} 触发重试返回 200；非回环 POST Origin 拒绝', async () => {
    const c = createModeController({
      initialMode: 'local',
      getControlUrl: () => 'http://127.0.0.1:3477',
      probeMagpie: async () => ({ online: true, paired: true }),
      mountLane: () => ({ dispose() {} }),
    })
    c.start()
    const handler = createModeRouteHandler(c)
    const server = http.createServer((req, res) => void handler(req, res))
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    try {
      const r1 = await fetch(`${base}${POOL_MODE_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'retry', mode: 'local' }) })
      expect(r1.status).toBe(200)
      const r2 = await fetch(`${base}${POOL_MODE_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.com' }, body: '{}' })
      expect(r2.status).toBe(403)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(r => server.close(() => r()))
      c.dispose()
    }
  })
})
