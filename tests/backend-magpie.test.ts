import { describe, expect, it } from 'vitest'
import http from 'node:http'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MagpieControlClient } from '../src/backend/magpie-client.ts'
import { ProtocolError } from '../src/backend/protocol.ts'
import { applyMigration, planMigration, rollbackMigration, type CommandRunner } from '../src/backend/migration.ts'
import { BackendRegistry, LocalBackend, MagpieBackend } from '../src/backend/backend.ts'
import { applyMagpieMode, findExistingMagpieProvider } from '../src/backend/magpie-mode.ts'
import { createModeController } from '../src/backend/mode-controller.ts'
import { readPairing, writePairing } from '../src/backend/pairing-store.ts'
import { fromLegacyBridge } from '../src/shared/quota-contract/index.ts'

const sampleSnapshot = () => fromLegacyBridge({
  quotas: [{
    provider: 'workbuddy', name: 'WorkBuddy', kind: 'subscription',
    windows: [{ name: 'Total', used: 1, limit: 10, unit: 'credits', display: '1 / 10' }],
  } as never],
  accounts: [{ provider: 'workbuddy', id: 'a1', label: '个人', user: '个人' } as never],
})

function listen(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as { port: number }).port }))
  })
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

async function fakeMagpie(version = '0.1.5685') {
  return await listen((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/api/hello') return json(res, 200, { name: 'magpie', version })
    if (url.pathname === '/v1/models') return json(res, 200, { data: [
      { id: 'group/smart-split', display_name: 'Smart Split', owned_by: 'workbuddy', kind: 'chat', context_window: 1000000, max_output_tokens: 128000, modalities: { input: ['text', 'image'], output: ['text'] }, reasoning: true, reasoning_levels: ['low', 'high'] },
    ] })
    if (url.pathname === '/v1/magpie/accounts') return json(res, 200, { data: [{ provider: 'workbuddy', id: 'a1', label: '个人', kind: 'account', on: true }] })
    if (url.pathname === '/v1/magpie/quotas') return json(res, 200, { data: [{ provider: 'workbuddy', name: 'WorkBuddy', kind: 'subscription', windows: [{ name: 'Total', used: 1, limit: 10, unit: 'credits', display: '1 / 10' }] }] })
    if (url.pathname === '/v1/magpie/usage') return json(res, 200, { period: '30d', calls: 2, errors: 0, input: 10, output: 4, cache_read: 0, cache_write: 0, cost: 0 })
    return json(res, 404, { error: { message: 'not found' } })
  })
}

/**
 * The XDPool Bridge is a separate Magpie plugin and is deliberately not part of
 * this repository. These tests need a control plane, so this helper implements
 * only the protocol surface the DSH side consumes (no Magpie internals).
 */
async function fakeControl(gatewayBase: string) {
  const token = 'pairing-token-0123456789'
  const pollSecret = 'poll-secret-0123456789abcdef'
  const requestId = 'req-1'
  const code = 'ABC234'
  let approved = false
  let acked = false
  const snapshot = sampleSnapshot()
  return await listen((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const authed = req.headers.authorization === `Bearer ${token}`
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : {}
      if (url.pathname === '/xdpool/v1/health') {
        return json(res, 200, {
          ok: true,
          bridgeVersion: '0.3.0',
          service: { name: 'magpie-xdpool', version: '0.3.0', protocol: '1.0' },
          mode: 'loopback',
          paired: authed,
        })
      }
      if (url.pathname === '/xdpool/v1/pair/request') {
        return json(res, 200, {
          ok: true,
          requestId,
          pollSecret,
          code,
          expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        })
      }
      if (url.pathname === '/xdpool/v1/pair/approve') {
        approved = true
        return json(res, 200, { ok: true, status: 'approved' })
      }
      if (url.pathname === '/xdpool/v1/pair/status') {
        if (body.pollSecret !== pollSecret) return json(res, 403, { ok: false, code: 'AUTH_INVALID', error: { code: 'AUTH_INVALID' } })
        return json(res, 200, approved ? (acked ? { ok: true, status: 'approved', clientId: 'c1', acked: true } : { ok: true, status: 'approved', token, clientId: 'c1' }) : { ok: true, status: 'pending' })
      }
      if (url.pathname === '/xdpool/v1/pair/ack') {
        acked = true
        return json(res, 200, { ok: true, status: 'acked' })
      }
      if (!authed) {
        return json(res, 401, { ok: false, code: 'AUTH_INVALID', error: { code: 'AUTH_INVALID', message: 'pair first' } })
      }
      if (url.pathname === '/xdpool/v1/snapshot' || url.pathname === '/xdpool/v1/snapshot/refresh') {
        return json(res, 200, { ...snapshot, ok: true, stale: false })
      }
      if (url.pathname === '/xdpool/catalog') {
        return json(res, 200, {
          data: {
            revision: '0123456789abcdef',
            fetchedAt: new Date().toISOString(),
            models: [{
              id: 'group/smart-split',
              displayName: 'Smart Split',
              provider: 'workbuddy',
              kind: 'chat',
              contextWindow: 1_000_000,
              maxOutputTokens: 128_000,
              inputModalities: ['text', 'image'],
              outputModalities: ['text'],
              reasoning: true,
              reasoningLevels: ['low', 'high'],
            }],
          },
        })
      }
      return json(res, 404, { ok: false, code: 'NOT_FOUND', error: { code: 'NOT_FOUND', message: 'not found' } })
    })().catch((error) => json(res, 500, { error: String(error) }))
  })
}

async function request(base: string, path: string, init: { method?: string; body?: unknown; token?: string } = {}) {
  const response = await fetch(`${base}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(init.token === undefined ? {} : { authorization: `Bearer ${init.token}` }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
  return { status: response.status, body: await response.json() }
}

describe('Magpie control client + bridge', () => {
  it('pairs and reads normalized data through the control protocol', async () => {
    const magpie = await fakeMagpie()
    const control = await fakeControl(`http://127.0.0.1:${magpie.port}`)
    const base = `http://127.0.0.1:${control.port}`
    try {
      const client = new MagpieControlClient({ baseUrl: base })
      const health = await client.health()
      expect(health.gateway.online).toBe(true)
      expect(health.service.protocol).toBe('1.0')

      const challenge = await client.startPairing('DSH XDPool', 'test')
      expect(challenge.code).toMatch(/^[A-Z2-9]{6}$/)
      expect(challenge.pollSecret).toBeTruthy()
      const pending = await client.pairStatus(challenge.requestId, challenge.pollSecret)
      expect(pending.status).toBe('pending')

      const approved = await request(base, '/xdpool/v1/pair/approve', { method: 'POST', body: { requestId: challenge.requestId, code: challenge.code } })
      expect(approved.status).toBe(200)

      const status = await client.pairStatus(challenge.requestId, challenge.pollSecret)
      expect(status.status).toBe('approved')
      expect(status.token).toBeTruthy()
      const authed = new MagpieControlClient({ baseUrl: base, token: status.token })
      const authedHealth = await authed.health()
      expect(authedHealth.paired).toBe(true)
      const catalog = await authed.catalog()
      expect(catalog.models).toHaveLength(1)
      expect(catalog.models[0]?.id).toBe('group/smart-split')
      expect(catalog.revision).toHaveLength(16)
      const snapshot = await authed.snapshot()
      expect(snapshot.snapshot?.schemaVersion).toBe(1)
      const accounts = await authed.accounts()
      expect(accounts.some(a => a.id === 'a1')).toBe(true)
      const quotas = await authed.quotas(false)
      expect(quotas.length).toBeGreaterThan(0)
      expect(quotas[0]?.windows.length).toBeGreaterThan(0)
    } finally {
      control.server.close()
      magpie.server.close()
    }
  })

  it('rejects a control plane with a 2.x protocol', async () => {
    const server = await listen((_req, res) => json(res, 200, {
      ok: true,
      service: { name: 'magpie-xdpool', version: '9', protocol: '2.0' },
      gateway: { baseUrl: 'http://127.0.0.1:3425', online: true, latencyMs: 1 },
      paired: false,
    }))
    const client = new MagpieControlClient({ baseUrl: `http://127.0.0.1:${server.port}` })
    await expect(client.health()).rejects.toBeInstanceOf(ProtocolError)
    server.server.close()
  })
})

describe('migration planner', () => {
  it('imports only missing API-key providers and backs up before applying', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'xdpool-migration-test-'))
    const aggregatePath = join(dir, 'aggregate.json')
    writeFileSync(aggregatePath, JSON.stringify({
      providers: {
        deepseek: { apiKey: 'sk-a' },
        openrouter: { apiKeys: ['sk-b', 'sk-c'] },
        workbuddy: { baseUrl: 'https://example.invalid' },
      },
    }), 'utf8')
    const plan = planMigration({
      aggregate: JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(aggregatePath, 'utf8'))),
      aggregatePath,
      magpieAccounts: [{ provider: 'openrouter', id: 'x', label: 'x', kind: 'key', enabled: true }],
    })
    expect(plan.counts.import).toBe(1)
    expect(plan.counts.skip).toBe(1)
    expect(plan.counts.unsupported).toBe(1)

    const calls: string[][] = []
    const runner: CommandRunner = {
      async run(args) { calls.push(args); return { ok: true, stdout: '', stderr: '' } },
    }
    const result = await applyMigration({
      plan,
      aggregate: JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(aggregatePath, 'utf8'))),
      aggregatePath,
      dshDataDir: dir,
      runner,
      confirm: true,
    })
    expect(result.ok).toBe(true)
    expect(result.imported).toEqual(['deepseek'])
    expect(result.backup?.dir).toBeTruthy()
    expect(existsSync(result.backup!.dir)).toBe(true)
    expect(calls.some((args) => args.join(' ') === 'provider add deepseek -')).toBe(true)

    const rollback = await rollbackMigration({ result, runner, confirm: true })
    expect(rollback.removed).toEqual(['deepseek'])
  })
})

describe('backend registry', () => {
  it('keeps local mode independent and never falls back from a missing Magpie backend', async () => {
    const local = new LocalBackend()
    expect((await local.health()).mode).toBe('local')
    expect(await local.catalog()).toBeNull()

    const registry = new BackendRegistry({ mode: 'local', local })
    expect(registry.current().mode).toBe('local')
    expect((await registry.health()).online).toBe(true)

    const magpieOnly = new BackendRegistry({ mode: 'magpie', local })
    expect(() => magpieOnly.current()).toThrow(/不会回退/)
  })

  it('maps an offline Magpie control plane to offline, not to local', async () => {
    const server = await listen((_req, res) => json(res, 503, { ok: false, error: { code: 'magpie_offline', message: 'down' } }))
    const backend = new MagpieBackend(new MagpieControlClient({ baseUrl: `http://127.0.0.1:${server.port}` }))
    const health = await backend.health()
    expect(health.mode).toBe('magpie')
    expect(health.online).toBe(false)
    server.server.close()
  })
})

describe('DSH Magpie mode', () => {
  it('reuses a Magpie provider registered by another DSH plugin', () => {
    expect(findExistingMagpieProvider([{ id: 'magpie', name: 'Magpie' }])).toBe('magpie')
    expect(findExistingMagpieProvider([{ id: 'xdpool-magpie-groups', name: 'Magpie · 路由组' }])).toBeUndefined()
    expect(findExistingMagpieProvider([{ id: 'xdpool-magpie-workbuddy', name: 'Magpie' }])).toBeUndefined()
    expect(findExistingMagpieProvider([{ id: 'other', name: 'Other' }])).toBeUndefined()
  })

  it('registers only the Magpie provider and tears down cleanly', async () => {
    const magpie = await fakeMagpie()
    const control = await fakeControl(`http://127.0.0.1:${magpie.port}`)
    const dataDir = mkdtempSync(join(tmpdir(), 'xdpool-magpie-mode-'))
    const base = `http://127.0.0.1:${control.port}`
    const challenge = await request(base, '/xdpool/v1/pair/request', { method: 'POST', body: { clientName: 'DSH', protocol: '1.0' } })
    await request(base, '/xdpool/v1/pair/approve', { method: 'POST', body: { requestId: challenge.body.requestId, code: challenge.body.code } })
    const status = await request(base, '/xdpool/v1/pair/status', { method: 'POST', body: { requestId: challenge.body.requestId, pollSecret: challenge.body.pollSecret } })

    const oldHome = process.env.DSH_HOME
    process.env.DSH_HOME = dataDir
    writePairing({ version: 1, controlUrl: base, token: status.body.token, savedAt: new Date().toISOString() })

    const effects: Array<() => void> = []
    const registrations: string[][] = []
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      effect: (fn: () => (() => void) | void) => { const dispose = fn(); if (typeof dispose === 'function') effects.push(dispose) },
      inject: (_names: string[], cb: (webCtx: unknown) => void) => cb({ webServer: { register: () => () => {} } }),
      get: () => undefined,
      llm: {
        listProviders: () => [],
        registerAdapter: (routes: string[]) => {
          registrations.push(routes)
          return Object.assign(() => {}, { replace: () => {} })
        },
      },
    } as never
    try {
      await applyMagpieMode(ctx, { magpieMode: true })
      // The fixture catalog holds one routing group and no plain model: one group.
      expect(registrations).toEqual([['xdpool-magpie-groups']])
    } finally {
      for (const dispose of effects.reverse()) {
        try { dispose() } catch {}
      }
      control.server.close()
      magpie.server.close()
      if (oldHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = oldHome
    }
  })

  it('R3e：卸载后才完成的目录加载不注册适配器（切换中卸载不残留）', async () => {
    const magpie = await fakeMagpie()
    const control = await fakeControl(`http://127.0.0.1:${magpie.port}`)
    // 代理：/xdpool/catalog 的响应被闸门拦住，其余原样转发
    let openGate!: () => void
    const gate = new Promise<void>(resolve => { openGate = resolve })
    let catalogRequested!: () => void
    const requested = new Promise<void>(resolve => { catalogRequested = resolve })
    const proxy = await listen((req, res) => {
      const delay = new URL(req.url ?? '/', 'http://127.0.0.1').pathname === '/xdpool/catalog'
      const forward = (): void => {
        const upstream = http.request({ host: '127.0.0.1', port: control.port, path: req.url, method: req.method, headers: req.headers }, (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers)
          up.pipe(res)
        })
        req.pipe(upstream)
      }
      if (!delay) return forward()
      catalogRequested()
      void gate.then(forward)
    })
    const base = `http://127.0.0.1:${proxy.port}`
    const challenge = await request(base, '/xdpool/v1/pair/request', { method: 'POST', body: { clientName: 'DSH', protocol: '1.0' } })
    await request(base, '/xdpool/v1/pair/approve', { method: 'POST', body: { requestId: challenge.body.requestId, code: challenge.body.code } })
    const status = await request(base, '/xdpool/v1/pair/status', { method: 'POST', body: { requestId: challenge.body.requestId, pollSecret: challenge.body.pollSecret } })

    const oldHome = process.env.DSH_HOME
    process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'xdpool-magpie-late-'))
    writePairing({ version: 1, controlUrl: base, token: status.body.token, savedAt: new Date().toISOString() })

    const effects: Array<() => void> = []
    const registrations: string[][] = []
    let releases = 0
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      effect: (fn: () => (() => void) | void) => { const dispose = fn(); if (typeof dispose === 'function') effects.push(dispose) },
      inject: (_names: string[], cb: (webCtx: unknown) => void) => cb({ webServer: { register: () => () => {} } }),
      get: () => undefined,
      llm: {
        listProviders: () => [],
        registerAdapter: (routes: string[]) => {
          registrations.push(routes)
          return Object.assign(() => { releases += 1 }, { replace: () => {} })
        },
      },
    } as never
    try {
      const applying = applyMagpieMode(ctx, { magpieMode: true })
      await requested
      // 目录还没回来时卸载本实例
      for (const dispose of effects.splice(0).reverse()) {
        try { dispose() } catch {}
      }
      openGate()
      await applying
      // 迟到的加载不得留下一个没有人回收的适配器
      expect(registrations.length).toBe(releases)
    } finally {
      for (const dispose of effects.reverse()) {
        try { dispose() } catch {}
      }
      proxy.server.close()
      control.server.close()
      magpie.server.close()
      if (oldHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = oldHome
    }
  })

  it('switches Magpie <-> Local atomically, pre-checks Magpie availability, preserves pairing, and rolls back on failure', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'xdpool-mode-switch-'))
    const oldHome = process.env.DSH_HOME
    process.env.DSH_HOME = dataDir
    writePairing({ version: 1, controlUrl: 'http://127.0.0.1:3477', token: 'test-pairing-token-0001', savedAt: new Date().toISOString() })

    const events: string[] = []
    let probeState = { online: false, paired: false, reason: 'Gateway offline' }
    let failNextMount = false

    const controller = createModeController({
      initialMode: 'magpie',
      getControlUrl: () => 'http://127.0.0.1:3477',
      probeMagpie: async () => probeState,
      mountLane: (mode) => {
        if (failNextMount) {
          failNextMount = false
          throw new Error('simulated mount error')
        }
        events.push(`mount:${mode}`)
        return { dispose: () => { events.push(`dispose:${mode}`) } }
      },
    })

    try {
      controller.start()
      expect(controller.mode).toBe('magpie')
      expect(events).toEqual(['mount:magpie'])

      // 1. Magpie -> Local succeeds and preserves pairing file
      const toLocal = await controller.switchTo('local')
      expect(toLocal.ok).toBe(true)
      expect(toLocal.mode).toBe('local')
      expect(controller.mode).toBe('local')
      expect(readPairing()?.token).toBe('test-pairing-token-0001')
      expect(events).toEqual(['mount:magpie', 'dispose:magpie', 'mount:local'])

      // 2. Local -> Magpie blocked when offline (Local lane stays untouched)
      const offlineRes = await controller.switchTo('magpie')
      expect(offlineRes.ok).toBe(false)
      expect(offlineRes.mode).toBe('local')
      expect(offlineRes.error?.code).toBe('magpie_offline')
      expect(controller.mode).toBe('local')
      expect(events).toEqual(['mount:magpie', 'dispose:magpie', 'mount:local'])

      // 3. Local -> Magpie blocked when online but unpaired
      probeState = { online: true, paired: false, reason: 'Not paired' }
      const unpairedRes = await controller.switchTo('magpie')
      expect(unpairedRes.ok).toBe(false)
      expect(unpairedRes.mode).toBe('local')
      expect(unpairedRes.error?.code).toBe('not_paired')

      // 4. Mount failure rolls back cleanly to previous mode
      probeState = { online: true, paired: true, reason: '' }
      failNextMount = true
      const failRes = await controller.switchTo('magpie')
      expect(failRes.ok).toBe(false)
      expect(failRes.mode).toBe('local')
      expect(failRes.error?.code).toBe('switch_failed')
      expect(controller.mode).toBe('local')

      // 5. Local -> Magpie succeeds when online & paired
      const toMagpie = await controller.switchTo('magpie')
      expect(toMagpie.ok).toBe(true)
      expect(toMagpie.mode).toBe('magpie')
      expect(controller.mode).toBe('magpie')
    } finally {
      controller.dispose()
      if (oldHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = oldHome
    }
  })
})
