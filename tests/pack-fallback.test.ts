/**
 * The peer-pack fallback 鈥?what `channelModels` reads when this process does not
 * own `/api/channel-pack`.
 *
 * ## The defect these lock down
 *
 * `dsh-our-free-model` vendors the byte-identical pack and may mount it first. The
 * duplicate route throws, this plugin records `already-mounted-elsewhere` and
 * stands aside 鈥?which leaves NO adapter registered under any channel id here. So
 * `llm.listModels(<channel>)` throws for all of them, `channelModels`' own `catch`
 * flattens that to `[]`, and the card draws twenty-four channels with no models
 * while the sibling holds every account. Measured on a live host: only `doubao`
 * (its own host adapter) had models; the other 23 were empty.
 *
 * ## What is asserted
 *
 *   1. port discovery across every shape `ctx.webServer` has been seen to take;
 *   2. no port 鈫?`null`, so every consumer keeps its pre-fix behaviour;
 *   3. the host walk reaches a LAN-bound server after loopback refuses 鈥?a desktop
 *      host serving `192.168.x.x:50688` has nobody listening on `127.0.0.1`;
 *   4. every failure path answers empty rather than throwing;
 *   5. a dead host warns once, not once per candidate per call.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPackRpcFallback, resolvePackRpcPort } from '../src/pack-fallback.ts'

const ENV_PORT = 'DSH_XDPOOL_PACK_RPC_PORT'

/** A `fetch` that answers the pack's envelope for the hosts in `live`. */
function packFetch(live: Readonly<Record<string, { models?: readonly string[], accounts?: readonly { id: string, nickname?: string }[], status?: number }>>) {
  return vi.fn(async (url: string) => {
    const host = new URL(url).hostname
    const row = live[host]
    if (row === undefined) throw Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' })
    const status = row.status ?? 200
    if (status !== 200) return new Response('unauthorized', { status })
    // The envelope is the pack's own client-request/server-response pair.
    return Response.json({
      type: 'server-response',
      rpcId: 'test',
      result: { ok: true, value: { models: (row.models ?? []).map(id => ({ id, name: id })), accounts: row.accounts ?? [] } },
    })
  })
}

beforeEach(() => {
  delete process.env[ENV_PORT]
})

afterEach(() => {
  delete process.env[ENV_PORT]
  vi.unstubAllGlobals()
})

describe('resolvePackRpcPort', () => {
  it('prefers the pinned environment port', () => {
    process.env[ENV_PORT] = '50688'
    // Even a host that reports a different port defers to the operator's pin.
    expect(resolvePackRpcPort({ webServer: { port: () => 1234 } })).toBe(50688)
  })

  it('reads every webServer shape the desktop and web hosts produce', () => {
    expect(resolvePackRpcPort({ webServer: { port: () => 50688 } })).toBe(50688)
    expect(resolvePackRpcPort({ webServer: { address: () => ({ port: 50688 }) } })).toBe(50688)
    expect(resolvePackRpcPort({ webServer: { server: () => ({ address: () => ({ port: 50688 }) }) } })).toBe(50688)
    expect(resolvePackRpcPort({ get: () => ({ port: () => 50688 }) })).toBe(50688)
  })

  it('answers undefined when no shape yields a usable port', () => {
    expect(resolvePackRpcPort({})).toBeUndefined()
    expect(resolvePackRpcPort({ webServer: { port: () => 0 } })).toBeUndefined()
    expect(resolvePackRpcPort({ webServer: { port: () => 'nope' } })).toBeUndefined()
    // A shape that throws is simply not this host's shape.
    expect(resolvePackRpcPort({ webServer: { port: () => { throw new Error('no') } } })).toBeUndefined()
  })
})

describe('createPackRpcFallback', () => {
  it('is null without a port, so callers keep the pre-fix path', () => {
    expect(createPackRpcFallback({}, undefined, undefined)).toBeNull()
  })

  it('reads models and accounts through the pack envelope', async () => {
    vi.stubGlobal('fetch', packFetch({ '127.0.0.1': { models: ['glm-5.4', 'kimi-k3.1-pro'], accounts: [{ id: 'a1', nickname: 'signed in' }] } }))
    const reader = createPackRpcFallback({}, undefined, 50688)
    expect(reader).not.toBeNull()
    const models = await reader!.models('codearts')
    expect(models.map(model => model.id)).toEqual(['glm-5.4', 'kimi-k3.1-pro'])
    const accounts = await reader!.accounts('codearts')
    expect(accounts.map(account => account.id)).toEqual(['a1'])
    expect(reader!.snapshot()).toEqual({ port: 50688, accounts: 1 })
  })

  it('walks past loopback to a LAN-bound host', async () => {
    // The measured case: the desktop host binds 192.168.x.x only.
    const fetchMock = packFetch({ '192.168.5.41': { models: ['hy4std'], accounts: [] } })
    vi.stubGlobal('fetch', fetchMock)
    const reader = createPackRpcFallback({}, undefined, 50688)!
    const models = await reader.models('buddy')
    expect(models.map(model => model.id)).toEqual(['hy4std'])
    const tried = fetchMock.mock.calls.map(([url]) => new URL(String(url)).hostname)
    expect(tried).toContain('192.168.5.41')
    // Loopback is attempted first and loses, which is the point of the walk.
    expect(tried[0]).toBe('127.0.0.1')
  })

  it('pins the working host so later calls stop probing', async () => {
    const fetchMock = packFetch({ '192.168.5.41': { models: ['m1'], accounts: [] } })
    vi.stubGlobal('fetch', fetchMock)
    const reader = createPackRpcFallback({}, undefined, 50688)!
    await reader.models('buddy')
    const afterFirst = fetchMock.mock.calls.length
    await reader.models('workbuddy')
    // One more call, one more request: no re-walk of the whole candidate list.
    expect(fetchMock.mock.calls.length - afterFirst).toBe(1)
  })

  it('answers empty rather than throwing when nothing listens', async () => {
    vi.stubGlobal('fetch', packFetch({}))
    const reader = createPackRpcFallback({}, undefined, 50688)!
    await expect(reader.models('codearts')).resolves.toEqual([])
    await expect(reader.accounts('codearts')).resolves.toEqual([])
  })

  it('treats a refusal as an answer, not as a reachable peer', async () => {
    // 401 is what an out-of-process caller really gets: the route sits behind the
    // host's browser-session admission. It must not be mistaken for "no models".
    const fetchMock = packFetch({ '127.0.0.1': { status: 401 } })
    vi.stubGlobal('fetch', fetchMock)
    const reader = createPackRpcFallback({}, undefined, 50688)!
    await expect(reader.models('codearts')).resolves.toEqual([])
    // A reachable-but-refusing host is pinned: asking the others again is pointless.
    const afterFirst = fetchMock.mock.calls.length
    await reader.models('trae')
    expect(fetchMock.mock.calls.length - afterFirst).toBe(1)
  })

  it('warns about a dead candidate once, not once per call', async () => {
    vi.stubGlobal('fetch', packFetch({}))
    const warn = vi.fn()
    const reader = createPackRpcFallback({}, { warn }, 50688)!
    await reader.models('codearts')
    const afterFirst = warn.mock.calls.length
    expect(afterFirst).toBeGreaterThan(0)
    await reader.accounts('codearts')
    await reader.models('trae')
    expect(warn.mock.calls.length).toBe(afterFirst)
  })

  it('survives a body that is not the pack envelope', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ nope: true })))
    const reader = createPackRpcFallback({}, undefined, 50688)!
    await expect(reader.models('codearts')).resolves.toEqual([])
  })

  it('survives a non-JSON body', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>', { status: 200 })))
    const reader = createPackRpcFallback({}, undefined, 50688)!
    await expect(reader.accounts('codearts')).resolves.toEqual([])
  })

  it('reports the channel document shape without inventing counts', async () => {
    vi.stubGlobal('fetch', packFetch({ '127.0.0.1': { models: [], accounts: [] } }))
    const reader = createPackRpcFallback({}, undefined, 50688)!
    await reader.accounts('codearts')
    // Zero is a fact (`nobody signed in there`), not "unknown".
    expect(reader.snapshot().accounts).toBe(0)
  })
})
