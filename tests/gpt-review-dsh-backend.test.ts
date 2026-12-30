/**
 * Targeted DSH-side regression tests for GPT review items:
 *  - P0 #2: strict `confirmManagedHealthy`, journal freeze recovery on restart,
 *    and Local pool/refresh/check-in skip of handoff-frozen accounts.
 *  - P1 #6: `importAccounts` sends Bearer auth, `ackPairing` bounded retry with
 *    redacted warn logs, and `redact` masks identity names + any-length `id`.
 *  - P1 #9: `jsonAnswerEvents` reuses SSE parsing for multi-line `data:` and
 *    preserves `event: error`.
 */
import { describe, expect, it, afterEach } from 'vitest'
import http from 'node:http'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createBridgeHandoffPort,
  createMigrationHandoff,
  createNodeHandoffFs,
  createRegistryLocalStatePort,
  isHandoffFrozenAccount,
  resetHandoffFrozenRegistryForTests,
  restoreHandoffFrozenRegistrySync,
  type FrozenHandoffRecord,
  type HandoffBridgePort,
} from '../src/backend/migration-handoff.ts'
import type { MagpieControlClient } from '../src/backend/magpie-client.ts'
import { createBridgeCoreController } from '../src/backend/bridge-core-controller.ts'
import { MagpieControlClient as RealMagpieControlClient } from '../src/backend/magpie-client.ts'
import { WorkBuddyAccountPool } from '../src/accounts.ts'
import { registerPoolStatusRoute } from '../src/web-status.ts'
import {
  POOL_ACCOUNT_REFRESH_PATH,
  POOL_CHECKIN_PATH,
} from '../src/status-paths.ts'
import { fromLegacyBridge } from '../src/shared/quota-contract/index.ts'
import {
  exportDiagnosticSnapshot,
  redactSnapshot,
} from '../src/shared/quota-contract/redact.ts'
import type { BridgeQuotaSnapshot } from '../src/shared/quota-contract/schema.ts'
import { jsonAnswerEvents } from '../src/free-upstream.ts'

const tempDirs: string[] = []
const tempServers: http.Server[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  resetHandoffFrozenRegistryForTests()
  while (tempServers.length > 0) {
    const server = tempServers.pop()!
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// P0 #2 — confirmManagedHealthy + freeze recovery + local skip
// ---------------------------------------------------------------------------

function frozenEntry(overrides: Partial<FrozenHandoffRecord> = {}): FrozenHandoffRecord {
  return {
    sourceAccountId: 'src-account-1',
    state: 'frozen',
    outcome: 'imported',
    magpieAccountId: 'mag-acct-100',
    label: 'worker-a',
    provider: 'workbuddy',
    frozenAt: '2026-01-01T00:00:00.000Z',
    purgeAfter: '2026-01-04T00:00:00.000Z',
    ...overrides,
  }
}

interface GroupShape {
  id: string
  providerId: string
  status: 'ok' | 'warn' | 'error' | 'unknown'
  errorCode?: string | null
  accounts: Array<{ id: string; label: string; checkinState?: string }>
}

function groupWith(overrides: Partial<GroupShape> = {}): GroupShape {
  return {
    id: 'workbuddy',
    providerId: 'workbuddy',
    status: 'ok',
    accounts: [{ id: 'mag-acct-100', label: 'worker-a', checkinState: 'done' }],
    ...overrides,
  }
}

function bridgePortFor(overrides: {
  handshakePaired?: boolean
  health?: Record<string, unknown>
  snapshot?: Record<string, unknown>
  snapshotError?: Error
  groups?: GroupShape[]
  notModified?: boolean
  fetchedStale?: boolean
} = {}): ReturnType<typeof createBridgeHandoffPort> {
  const groups = overrides.groups ?? [groupWith()]
  const snapshot = overrides.snapshot ?? {
    source: { stale: false, mode: 'live' },
    groups,
  }
  const client: Partial<MagpieControlClient> = {
    health: async () => (overrides.health ?? { ok: true, paired: true }) as Awaited<ReturnType<MagpieControlClient['health']>>,
    snapshot: async () => {
      if (overrides.snapshotError) throw overrides.snapshotError
      return {
        notModified: overrides.notModified === true,
        etag: 'v1',
        ...(overrides.fetchedStale === true ? { stale: true } : {}),
        snapshot: overrides.notModified === true ? null : (snapshot as unknown as BridgeQuotaSnapshot),
      } as Awaited<ReturnType<MagpieControlClient['snapshot']>>
    },
    openImportSession: async () => ({ importToken: 'tok', expiresAt: 'x', ttlMs: 1000 }),
    importAccounts: async () => [],
  }
  return createBridgeHandoffPort(
    client as Parameters<typeof createBridgeHandoffPort>[0],
    () => overrides.handshakePaired !== false,
  )
}

describe('P0 #2 confirmManagedHealthy only trusts verified live healthy hosting', () => {
  it('returns true when the target magpieAccountId exists in an ok group without errorCode', async () => {
    const port = bridgePortFor()
    await expect(port.confirmManagedHealthy(frozenEntry())).resolves.toBe(true)
  })

  it('falls back to provider + label when magpieAccountId is absent and returns true on healthy match', async () => {
    const port = bridgePortFor()
    const entry = frozenEntry({ magpieAccountId: undefined })
    await expect(port.confirmManagedHealthy(entry)).resolves.toBe(true)
  })

  it('returns false when the target account is missing from the snapshot', async () => {
    const port = bridgePortFor({ groups: [groupWith({ accounts: [{ id: 'other-acct-999', label: 'other' }] })] })
    await expect(port.confirmManagedHealthy(frozenEntry())).resolves.toBe(false)
  })

  it('returns false on error/warn status or errorCode, never deleting local account on bad state', async () => {
    for (const group of [
      groupWith({ status: 'error' }),
      groupWith({ status: 'warn' }),
      groupWith({ status: 'unknown' }),
      groupWith({ status: 'ok', errorCode: 'UPSTREAM_QUOTA_EXHAUSTED' }),
    ]) {
      const port = bridgePortFor({ groups: [group] })
      await expect(port.confirmManagedHealthy(frozenEntry())).resolves.toBe(false)
    }
  })

  it('returns false on stale snapshots, unpaired handshake/health, missing snapshot port or fetch failure', async () => {
    await expect(bridgePortFor({ snapshot: { source: { stale: true }, groups: [groupWith()] } }).confirmManagedHealthy(frozenEntry())).resolves.toBe(false)
    await expect(bridgePortFor({ fetchedStale: true }).confirmManagedHealthy(frozenEntry())).resolves.toBe(false)
    await expect(bridgePortFor({ notModified: true }).confirmManagedHealthy(frozenEntry())).resolves.toBe(false)
    await expect(bridgePortFor({ health: { ok: true, paired: false } }).confirmManagedHealthy(frozenEntry())).resolves.toBe(false)
    await expect(bridgePortFor({ health: { ok: false, paired: true } }).confirmManagedHealthy(frozenEntry())).resolves.toBe(false)
    await expect(bridgePortFor({ handshakePaired: false }).confirmManagedHealthy(frozenEntry())).resolves.toBe(false)
    await expect(bridgePortFor({ snapshotError: new Error('network down') }).confirmManagedHealthy(frozenEntry())).resolves.toBe(false)
    const noSnapPort = createBridgeHandoffPort(
      {
        health: async () => ({ ok: true, paired: true }),
        openImportSession: async () => ({ importToken: 't', expiresAt: 'x', ttlMs: 1 }),
        importAccounts: async () => [],
      } as unknown as Parameters<typeof createBridgeHandoffPort>[0],
      () => true,
    )
    await expect(noSnapPort.confirmManagedHealthy(frozenEntry())).resolves.toBe(false)
  })
})

describe('P0 #2 handoff freeze registry recovery and local pool/route skip', () => {
  function writeJournal(dataDir: string): void {
    mkdirSync(join(dataDir, 'handoff-backup'), { recursive: true })
    writeFileSync(join(dataDir, 'handoff-backup', 'migration-handoff-journal.json'), JSON.stringify({
      version: 1,
      entries: [
        { ...frozenEntry({ sourceAccountId: 'acc-frozen-1' }) },
        { ...frozenEntry({ sourceAccountId: 'acc-purged-2', state: 'purged', purgedAt: '2026-01-05T00:00:00.000Z' }) },
        { ...frozenEntry({ sourceAccountId: 'acc-still-active', state: 'running' }) },
      ],
    }), 'utf8')
  }

  it('restores frozen table synchronously from journal and via loadStatus()', async () => {
    const dataDir = makeTempDir('handoff-restore-')
    writeJournal(dataDir)
    resetHandoffFrozenRegistryForTests()

    const count = restoreHandoffFrozenRegistrySync(dataDir)
    expect(count).toBe(2)
    expect(isHandoffFrozenAccount('acc-frozen-1')).toBe(true)
    expect(isHandoffFrozenAccount('acc-purged-2')).toBe(true)
    expect(isHandoffFrozenAccount('acc-still-active')).toBe(false)

    // Simulate async startup path (`loadStatus()`) after registry was cleared.
    resetHandoffFrozenRegistryForTests()
    expect(isHandoffFrozenAccount('acc-frozen-1')).toBe(false)
    const bridgeStub: HandoffBridgePort = {
      openImportSession: async () => ({ importToken: 't', expiresAt: 'x', ttlMs: 1 }),
      importAccounts: async () => [],
      confirmManagedHealthy: async () => false,
    }
    const machine = createMigrationHandoff({
      dataDir,
      getRunMode: () => 'local',
      getControlUrl: () => 'http://127.0.0.1:3477',
      bridge: bridgeStub,
      local: createRegistryLocalStatePort(),
      fs: createNodeHandoffFs(),
    })
    await machine.loadStatus()
    expect(isHandoffFrozenAccount('acc-frozen-1')).toBe(true)
    expect(isHandoffFrozenAccount('acc-purged-2')).toBe(true)
  })

  it('excludes frozen accounts from pool availability/acquire routing and defers refreshOutcome without refresh', async () => {
    const dir = makeTempDir('pool-freeze-')
    const authDir = join(dir, 'auth')
    mkdirSync(authDir, { recursive: true })
    for (const idx of [0, 1]) {
      writeFileSync(join(authDir, `workbuddy-desktop.good${idx}.info`), JSON.stringify({
        auth: {
          accessToken: `token-freeze-${idx}`,
          refreshToken: `refresh-freeze-${idx}`,
          expiresAt: Date.now() + 3_600_000,
          refreshExpiresAt: Date.now() + 86_400_000,
          domain: 'www.workbuddy.cn',
        },
        account: { uid: `uid-freeze-${idx}`, uin: `uin-freeze-${idx}`, nickname: `Account${idx}` },
      }), 'utf8')
    }
    const pool = new WorkBuddyAccountPool({ authDirs: [authDir], logger: { warn() {} } })
    await pool.scan()
    const accounts = pool.list()
    expect(accounts.length).toBe(2)
    const first = accounts[0]!
    const second = accounts[1]!

    expect(pool.anyAvailable()).toBe(true)
    const local = createRegistryLocalStatePort()
    await local.freeze(first.id)

    expect(isHandoffFrozenAccount(first.id)).toBe(true)
    expect(isHandoffFrozenAccount(second.id)).toBe(false)
    // Routing skip: repeated acquires only ever hand out the non-frozen account.
    for (let i = 0; i < 5; i += 1) {
      const picked = await pool.acquire()
      expect(picked?.id).toBe(second.id)
    }
    // Refresh skip: refreshAccount maps internal 'deferred' outcome to undefined (never refreshes upstream).
    await expect(pool.refreshAccount(first.id, { force: true })).resolves.toBeUndefined()

    await local.freeze(second.id)
    expect(pool.anyAvailable()).toBe(false)
    await expect(pool.acquire()).resolves.toBeUndefined()
  })

  it('web-status check-in and account refresh routes return 409 handoff-frozen without calling refresh', async () => {
    const frozenId = 'acct-frozen-web-1'
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void>>()
    const disposers: Array<() => void> = []
    const ctx = {
      webServer: {
        register(entry: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) {
          routes.set(entry.path, entry.handler)
          return () => { routes.delete(entry.path) }
        },
      },
      effect(fn: () => unknown) {
        const d = fn()
        if (typeof d === 'function') disposers.push(d as () => void)
      },
    }
    const refreshAccount = async () => ({ refreshed: true })
    const fakePool = {
      list: () => [{ id: frozenId, region: 'global', credential: { domain: '' } }],
      refreshAccount,
    }
    registerPoolStatusRoute(ctx as never, { pool: fakePool, trustedHosts: () => [] } as never)
    const local = createRegistryLocalStatePort()
    await local.freeze(frozenId)

    async function callRoute(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ accountId: frozenId }))]), {
        method: 'POST',
        headers: {},
        socket: { remoteAddress: '127.0.0.1' },
      })
      let status = 0
      let raw = ''
      const res = {
        writeHead(code: number) { status = code; return this },
        end(text?: string) { if (text !== undefined) raw = text },
      }
      await routes.get(path)!(req as unknown as IncomingMessage, res as unknown as ServerResponse)
      return { status, body: JSON.parse(raw) as Record<string, unknown> }
    }

    try {
      const checkin = await callRoute(POOL_CHECKIN_PATH)
      expect(checkin.status).toBe(409)
      expect(checkin.body.code).toBe('handoff-frozen')

      const refresh = await callRoute(POOL_ACCOUNT_REFRESH_PATH)
      expect(refresh.status).toBe(409)
      expect(refresh.body.code).toBe('handoff-frozen')
    } finally {
      for (const d of disposers.splice(0).reverse()) d()
    }
  })
})

// ---------------------------------------------------------------------------
// P1 #6 — importAccounts Bearer, ackPairing retry + redacted warn, redact.ts
// ---------------------------------------------------------------------------

describe('P1 #6 pairing ack retry, import Bearer and contract redaction', () => {
  it('importAccounts sends Authorization: Bearer <token> alongside importToken', async () => {
    const seen: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = []
    const fetchImpl = (async (input: unknown, init?: { headers?: Record<string, string>; body?: string }) => {
      seen.push({
        url: String(input),
        headers: init?.headers ?? {},
        body: JSON.parse(init?.body ?? '{}') as Record<string, unknown>,
      })
      return new Response(JSON.stringify({ ok: true, outcomes: [{ sourceAccountId: 's1', outcome: 'imported' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    const client = new RealMagpieControlClient({
      baseUrl: 'http://127.0.0.1:3477',
      token: 'synthetic-bearer',
      fetchImpl,
    })
    const receipts = await client.importAccounts('one-shot-import-token', [{ sourceAccountId: 's1' }])
    expect(receipts).toEqual([{ sourceAccountId: 's1', outcome: 'imported' }])
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe('http://127.0.0.1:3477/xdpool/v1/import/accounts')
    expect(seen[0]!.headers.authorization).toBe('Bearer synthetic-bearer')
    expect(seen[0]!.body.importToken).toBe('one-shot-import-token')
  })

  async function startPairingFakeBridge(opts: { ackFailTimes: number }): Promise<{
    baseUrl: string
    ackAttempts(): number
    close(): Promise<void>
  }> {
    const POLL_SECRET = 'pollSecret-test-only-abcdef1234567890'
    let ackAttempts = 0
    const server = http.createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk))
        const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : {}
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const send = (status: number, payload: unknown): void => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(payload))
        }
        if (url.pathname === '/xdpool/v1/pair/request') {
          return send(200, {
            ok: true,
            requestId: 'req-ack-test-1',
            pollSecret: POLL_SECRET,
            code: 'XY2345',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          })
        }
        if (url.pathname === '/xdpool/v1/pair/status') {
          if (body.pollSecret !== POLL_SECRET) return send(403, { ok: false, code: 'AUTH_INVALID' })
          return send(200, { ok: true, status: 'approved', token: 'pair-token-synthetic', clientId: 'client-1' })
        }
        if (url.pathname === '/xdpool/v1/pair/ack') {
          ackAttempts += 1
          if (ackAttempts <= opts.ackFailTimes) {
            return send(503, { ok: false, code: 'BRIDGE_BUSY', error: { code: 'BRIDGE_BUSY', message: `temporary boom with ${POLL_SECRET}` } })
          }
          return send(200, { ok: true, status: 'acked' })
        }
        if (url.pathname === '/xdpool/v1/health') {
          return send(200, { ok: true, bridgeVersion: '0.3.0', service: { name: 'magpie-xdpool', version: '0.3.0', protocol: '1.0' }, mode: 'loopback', paired: true })
        }
        return send(404, { ok: false, code: 'NOT_FOUND' })
      })().catch((error: unknown) => {
        res.writeHead(500)
        res.end(String(error))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    tempServers.push(server)
    return {
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      ackAttempts: () => ackAttempts,
      close: async () => {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      },
    }
  }

  it('ackPairing retries transient failures and reports acked:true once acknowledged', async () => {
    const bridge = await startPairingFakeBridge({ ackFailTimes: 2 })
    const warnings: string[] = []
    const dir = makeTempDir('ack-retry-ok-')
    const core = createBridgeCoreController({
      pairingFile: join(dir, 'magpie-pairing.json'),
      pendingFile: join(dir, 'magpie-pairing-pending.json'),
      controlUrl: bridge.baseUrl,
      logger: { warn: (msg: string) => warnings.push(msg) },
    })
    const start = await core.startPairing({ controlUrl: bridge.baseUrl })
    expect(start.status).toBe(200)
    const requestId = (start.body as { requestId: string }).requestId
    const polled = await core.pollPairing(requestId)
    expect(polled.status).toBe(200)
    expect(polled.body).toMatchObject({ ok: true, status: 'approved', paired: true, acked: true })
    expect(bridge.ackAttempts()).toBe(3)
    expect(warnings).toEqual([])
    expect(JSON.stringify(polled.body)).not.toContain('pollSecret-test-only-abcdef1234567890')
  })

  it('ackPairing caps retries at 3, emits a redacted warn and never swallows failure silently nor leaks pollSecret', async () => {
    const bridge = await startPairingFakeBridge({ ackFailTimes: 99 })
    const warnings: string[] = []
    const dir = makeTempDir('ack-retry-fail-')
    const core = createBridgeCoreController({
      pairingFile: join(dir, 'magpie-pairing.json'),
      pendingFile: join(dir, 'magpie-pairing-pending.json'),
      controlUrl: bridge.baseUrl,
      logger: { warn: (msg: string) => warnings.push(msg) },
    })
    const start = await core.startPairing({ controlUrl: bridge.baseUrl })
    const requestId = (start.body as { requestId: string }).requestId
    const polled = await core.pollPairing(requestId)
    expect(polled.status).toBe(200)
    expect(polled.body).toMatchObject({ ok: true, status: 'approved', paired: true, acked: false })
    expect(bridge.ackAttempts()).toBe(3)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('code=BRIDGE_BUSY')
    expect(warnings[0]).not.toContain('pollSecret-test-only-abcdef1234567890')
    expect(warnings[0]).not.toContain('temporary boom')
  })

  it('redact.ts masks "Alice <a@b.com>" identity label and 7–15 char id while keeping snapshotId intact', async () => {
    const baseSnap = fromLegacyBridge({
      quotas: [{ provider: 'workbuddy', name: 'WorkBuddy', kind: 'subscription', windows: [{ name: 'Credits', remaining: 80, limit: 100, unit: 'credits' }] }] as never,
      accounts: [{ provider: 'workbuddy', id: 'internal', label: 'Alice <a@b.com>', checkinState: 'unknown' }] as never,
    })

    const withIdentity = {
      ...baseSnap,
      groups: baseSnap.groups.map((group, idx) => idx === 0
        ? {
            ...group,
            accounts: [{
              ...(group.accounts[0] ?? { label: 'Alice <a@b.com>', checkinState: 'unknown' }),
              id: '123456789012345',
              label: 'Alice <a@b.com>',
              snapshotId: 'sha256-fingerprint-keep-me',
            }],
          }
        : group),
    } as BridgeQuotaSnapshot

    const redacted = redactSnapshot(withIdentity)
    const row = redacted.groups[0]!.accounts[0]! as unknown as { label: string; id: string; snapshotId: string }
    expect(row.label).not.toContain('Alice')
    expect(row.label).not.toContain('a@b.com')
    expect(row.label).toBe('Al***m>')
    expect(row.id).not.toBe('123456789012345')
    expect(row.id).toBe('12***45')
    expect(row.snapshotId).toBe('sha256-fingerprint-keep-me')

    // Explicit 7-char and 15-char `id` key contexts via diagnostic meta.
    const meta = exportDiagnosticSnapshot(withIdentity, {
      shortObj: { id: '1234567' },
      midObj: { id: '1234567890' },
      longObj: { id: '123456789012345' },
      userObj: { user: 'Alice <a@b.com>' },
    }).meta as unknown as Record<string, unknown> & {
      shortObj: { id: string }
      midObj: { id: string }
      longObj: { id: string }
      userObj: { user: string }
    }
    expect(meta.shortObj.id).toBe('12***67')
    expect(meta.shortObj.id).not.toContain('1234567')
    expect(meta.midObj.id).toBe('12***90')
    expect(meta.longObj.id).toBe('12***45')
    expect(meta.userObj.user).not.toContain('Alice')
  })
})

// ---------------------------------------------------------------------------
// P1 #9 — jsonAnswerEvents preserves multi-line data and event: error
// ---------------------------------------------------------------------------

describe('P1 #9 jsonAnswerEvents handles SSE multi-line data and event: error', () => {
  it('joins multi-line data with newline and preserves event: error for LF SSE', () => {
    const raw =
      ': heartbeat ping\n\n' +
      'data: {"part":1,\ndata: "more":true}\n\n' +
      'event: error\ndata: {"type":"error",\ndata: "message":"quota exceeded"}\n\n' +
      'data: [DONE]\n\n' +
      'data: {"incomplete":'
    const events = jsonAnswerEvents(raw)
    expect(events).toHaveLength(2)
    expect(events[0]!.event).toBe('message')
    expect(events[0]!.data).toBe('{"part":1,\n"more":true}')
    expect(JSON.parse(events[0]!.data)).toEqual({ part: 1, more: true })
    expect(events[1]!.event).toBe('error')
    expect(events[1]!.data).toBe('{"type":"error",\n"message":"quota exceeded"}')
    expect(JSON.parse(events[1]!.data)).toEqual({ type: 'error', message: 'quota exceeded' })
  })

  it('handles CRLF event boundaries and multi-line data for event: error', () => {
    const events = jsonAnswerEvents('event: error\r\ndata: {"a":\r\ndata: 1}\r\n\r\n')
    expect(events).toHaveLength(1)
    expect(events[0]!.event).toBe('error')
    expect(events[0]!.data).toBe('{"a":\n1}')
    expect(JSON.parse(events[0]!.data)).toEqual({ a: 1 })
  })
})
