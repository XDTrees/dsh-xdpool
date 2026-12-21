/**
 * #326: both single-account check-in buttons in ChannelPoolSection must send
 * the exact lane/pool identity to the plugin route, never the pack's
 * `credits.claimAll` (whose blank id means "claim every account").
 *
 * Everything here is simulated: fake fetch responses, synthetic accounts and
 * a fake host route. No real account, credential or scheduling path is used.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-dom', () => ({ createPortal: () => null }))

import {
  requestLaneCheckin,
  resolveLaneCheckinTarget,
  runSingleAccountCheckin,
  type LaneCheckinTarget,
} from '../src/client/ChannelPoolSection.tsx'
import { POOL_CHECKIN_PATH, registerPoolStatusRoute } from '../src/web-status.ts'

const section = readFileSync(new URL('../src/client/ChannelPoolSection.tsx', import.meta.url), 'utf8')

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('#326 lane check-in identity resolution', () => {
  it('maps the exact pool id to the owning lane and region', () => {
    const rows = [{ id: 'pool-cn-1' }, { id: 'pool-cn-2' }]
    expect(resolveLaneCheckinTarget('buddy', 'pool-cn-1', rows)).toEqual({
      ok: true,
      target: { provider: 'buddy', region: 'cn', accountId: 'pool-cn-1' },
    })
    expect(resolveLaneCheckinTarget('workbuddy', 'pool-cn-2', rows)).toEqual({
      ok: true,
      target: { provider: 'workbuddy', region: 'global', accountId: 'pool-cn-2' },
    })
  })

  it('refuses blank, missing, duplicate or non-lane identities', () => {
    const rows = [{ id: 'pool-1' }, { id: 'pool-2' }]
    for (const accountId of ['', '   ', undefined, null]) {
      expect(resolveLaneCheckinTarget('buddy', accountId, rows).ok).toBe(false)
    }
    expect(resolveLaneCheckinTarget('buddy', 'pool-other', rows).ok).toBe(false)
    expect(resolveLaneCheckinTarget('buddy', 'pool-1', undefined).ok).toBe(false)
    expect(resolveLaneCheckinTarget('buddy', 'pool-1', []).ok).toBe(false)
    expect(resolveLaneCheckinTarget('buddy', 'pool-1', [
      { id: 'pool-1' },
      { id: 'pool-1' },
    ]).ok).toBe(false)
    expect(resolveLaneCheckinTarget('trae', 'trae-1', [{ id: 'trae-1' }]).ok).toBe(false)
    expect(resolveLaneCheckinTarget('', 'pool-1', rows).ok).toBe(false)
  })
})

describe('#326 requestLaneCheckin maps only the named account response', () => {
  const target: LaneCheckinTarget = { provider: 'buddy', region: 'cn', accountId: 'pool-cn-1' }

  it('POSTs accountId + provider + region to the plugin check-in route', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      return jsonResponse({ ok: true, alreadyCheckedIn: false, claim: { credit: 88, streakDays: 3 } })
    }) as unknown as typeof fetch
    const result = await requestLaneCheckin(target, fetchImpl)
    expect(result).toEqual({
      ok: true,
      outcome: { accountId: 'pool-cn-1', kind: 'claimed', credit: 88 },
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(POOL_CHECKIN_PATH)
    expect(calls[0]!.init?.method).toBe('POST')
    expect(calls[0]!.init?.credentials).toBe('same-origin')
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      accountId: 'pool-cn-1',
      provider: 'buddy',
      region: 'cn',
    })
  })

  it('maps already-checked-in, inactive, unknown and refused replies', async () => {
    const attempt = (body: unknown, status = 200) => requestLaneCheckin(
      target,
      (async () => jsonResponse(body, status)) as unknown as typeof fetch,
    )
    await expect(attempt({ ok: true, alreadyCheckedIn: true })).resolves.toEqual({
      ok: true,
      outcome: { accountId: 'pool-cn-1', kind: 'already-claimed' },
    })
    await expect(attempt({ error: 'check-in activity is not active' }, 409)).resolves.toEqual({
      ok: true,
      outcome: { accountId: 'pool-cn-1', kind: 'inactive' },
    })
    await expect(attempt({ ok: true })).resolves.toEqual({
      ok: true,
      outcome: { accountId: 'pool-cn-1', kind: 'unknown' },
    })
    await expect(attempt({ error: 'unknown account' }, 404)).resolves.toEqual({
      ok: false,
      message: 'unknown account',
    })
    await expect(attempt({ error: 'boom' }, 500)).resolves.toEqual({ ok: false, message: 'boom' })
    await expect(attempt({}, 503)).resolves.toEqual({ ok: false, message: 'HTTP 503' })
  })

  it('does not fetch for an inconsistent target or swallow transport failures', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    await expect(requestLaneCheckin({ ...target, region: 'global' }, fetchImpl)).resolves.toEqual({
      ok: false,
      message: 'lane 账号身份不一致，已拒绝签到',
    })
    await expect(requestLaneCheckin({ ...target, accountId: '   ' }, fetchImpl)).resolves.toMatchObject({ ok: false })
    expect(fetchImpl).not.toHaveBeenCalled()
    const failing = (async () => { throw new Error('network down') }) as unknown as typeof fetch
    await expect(requestLaneCheckin(target, failing)).resolves.toEqual({ ok: false, message: 'network down' })
  })
})

describe('#326 shared single-account execution never falls back to the pack for lanes', () => {
  it('routes a uniquely matched lane row to the plugin route only', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      ok: true,
      alreadyCheckedIn: false,
      claim: { credit: 100 },
    })) as unknown as typeof fetch
    const pack = vi.fn()
    const result = await runSingleAccountCheckin('buddy', 'pool-cn-1', {
      accounts: [{ id: 'pool-cn-1' }, { id: 'pool-cn-2' }],
      fetchImpl,
      callPackImpl: pack as never,
    })
    expect(result).toEqual({
      ok: true,
      outcome: { accountId: 'pool-cn-1', kind: 'claimed', credit: 100 },
    })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(pack).not.toHaveBeenCalled()
  })

  it('refuses a lane row that cannot be matched uniquely before any transport', async () => {
    for (const accounts of [
      undefined,
      [],
      [{ id: 'someone-else' }],
      [{ id: 'pool-cn-1' }, { id: 'pool-cn-1' }],
    ]) {
      const fetchImpl = vi.fn() as unknown as typeof fetch
      const pack = vi.fn()
      const result = await runSingleAccountCheckin('buddy', 'pool-cn-1', {
        accounts,
        fetchImpl,
        callPackImpl: pack as never,
      })
      expect(result.ok).toBe(false)
      expect(fetchImpl).not.toHaveBeenCalled()
      expect(pack).not.toHaveBeenCalled()
    }
  })

  it('keeps non-lane pack channels on the existing per-account path and refuses a blank id', async () => {
    const pack = vi.fn(async () => ({
      ok: true,
      value: { results: [{ accountId: 'trae-1', outcome: { kind: 'claimed', credit: 5 } }] },
    }))
    const fetchImpl = vi.fn() as unknown as typeof fetch
    await expect(runSingleAccountCheckin('trae', 'trae-1', {
      fetchImpl,
      callPackImpl: pack as never,
    })).resolves.toEqual({
      ok: true,
      outcome: { accountId: 'trae-1', kind: 'claimed', credit: 5 },
    })
    expect(pack).toHaveBeenCalledWith('credits.claimAll', { provider: 'trae', accountId: 'trae-1' })
    expect(fetchImpl).not.toHaveBeenCalled()
    pack.mockClear()
    for (const accountId of ['', '   ']) {
      const result = await runSingleAccountCheckin('trae', accountId, { callPackImpl: pack as never })
      expect(result.ok).toBe(false)
    }
    expect(pack).not.toHaveBeenCalled()
  })

  it('both row entry points call the same claimOne with channel.id + account.id', () => {
    const calls = section.match(/void claimOne\(channel\.id, account\.id\)/gu) ?? []
    expect(calls).toHaveLength(2)
    const body = section.slice(section.indexOf('const claimOne = async'), section.indexOf('Claim the ONE-OFF rewards'))
    expect(body).toContain('runSingleAccountCheckin(provider, accountId')
    expect(body).not.toContain("callPack('credits.claimAll'")
    expect(section).toContain('export async function runSingleAccountCheckin')
    expect(section).toContain('POOL_CHECKIN_PATH')
  })
})

interface FakeAccount {
  id: string
  credential: { token: string }
}

function fakeContext(routes: Map<string, (req: unknown, res: unknown) => Promise<void> | void>): unknown {
  return {
    effect(fn: () => unknown) {
      fn()
      return () => {}
    },
    webServer: {
      register(entry: { path: string; handler: (req: unknown, res: unknown) => Promise<void> | void }) {
        routes.set(entry.path, entry.handler)
        return () => {}
      },
    },
  }
}

function fakeRequest(body: unknown): unknown {
  const text = JSON.stringify(body)
  const listeners: Record<string, ((arg?: unknown) => void)[]> = {}
  const req = {
    method: 'POST',
    headers: { origin: 'http://localhost:3000', 'content-type': 'application/json' },
    on(event: string, listener: (arg?: unknown) => void) {
      ;(listeners[event] ??= []).push(listener)
      return req
    },
    destroy() {},
  }
  setTimeout(() => {
    for (const fn of listeners['data'] ?? []) fn(Buffer.from(text, 'utf8'))
    for (const fn of listeners['end'] ?? []) fn()
  }, 0)
  return req
}

function fakeResponse(): { status: number; body: unknown; writeHead(status: number): void; end(payload: string): void } {
  return {
    status: 0,
    body: undefined,
    writeHead(status: number) { this.status = status },
    end(payload: string) { this.body = JSON.parse(payload) as unknown },
  }
}

function mountCheckinRoute(rows: { cn: FakeAccount[]; global: FakeAccount[] }): {
  handler: (req: unknown, res: unknown) => Promise<void> | void
  calls: { kind: string; token: string }[]
} {
  const calls: { kind: string; token: string }[] = []
  const pool = {
    list(region?: 'cn' | 'global'): FakeAccount[] {
      if (region === 'cn') return rows.cn
      if (region === 'global') return rows.global
      return [...rows.cn, ...rows.global]
    },
  }
  const client = {
    async fetchCheckinStatus(credential: { token: string }) {
      calls.push({ kind: 'status', token: credential.token })
      return {
        active: true,
        todayCheckedIn: false,
        streakDays: 2,
        dailyCredit: 10,
        todayCredit: 0,
        isStreakDay: false,
        nextStreakDay: 3,
        streakBonusDays: 7,
        streakBonusCredit: 50,
      }
    },
    async claimDailyCheckin(credential: { token: string }) {
      calls.push({ kind: 'claim', token: credential.token })
      return { credit: 10, streakDays: 2, isStreakDay: false }
    },
  }
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void> | void>()
  registerPoolStatusRoute(fakeContext(routes) as never, {
    pool: pool as never,
    catalogs: {} as never,
    client: client as never,
  })
  return { handler: routes.get(POOL_CHECKIN_PATH)!, calls }
}

describe('#326 check-in route refuses ambiguous identities', () => {
  it('uses provider/region to claim only the selected lane when the id exists in both regions', async () => {
    const { handler, calls } = mountCheckinRoute({
      cn: [{ id: 'shared', credential: { token: 'cn-credential' } }],
      global: [{ id: 'shared', credential: { token: 'global-credential' } }],
    })
    const cn = fakeResponse()
    await handler(fakeRequest({ accountId: 'shared', provider: 'buddy', region: 'cn' }), cn)
    expect(cn.status).toBe(200)
    expect((cn.body as { claim?: { credit?: number } }).claim?.credit).toBe(10)
    expect(calls).toEqual([
      { kind: 'status', token: 'cn-credential' },
      { kind: 'claim', token: 'cn-credential' },
    ])
    calls.length = 0
    const global = fakeResponse()
    await handler(fakeRequest({ accountId: 'shared', provider: 'workbuddy', region: 'global' }), global)
    expect(global.status).toBe(200)
    expect(calls).toEqual([
      { kind: 'status', token: 'global-credential' },
      { kind: 'claim', token: 'global-credential' },
    ])
  })

  it('refuses an unscoped duplicate id instead of choosing the first match or all accounts', async () => {
    const { handler, calls } = mountCheckinRoute({
      cn: [{ id: 'shared', credential: { token: 'cn-credential' } }],
      global: [{ id: 'shared', credential: { token: 'global-credential' } }],
    })
    const res = fakeResponse()
    await handler(fakeRequest({ accountId: 'shared' }), res)
    expect(res.status).toBe(409)
    expect((res.body as { error?: string }).error).toContain('ambiguous account')
    expect(calls).toEqual([])
  })

  it('refuses duplicate ids inside one lane and provider/region mismatches', async () => {
    const duplicate = mountCheckinRoute({
      cn: [
        { id: 'dup', credential: { token: 'cn-a' } },
        { id: 'dup', credential: { token: 'cn-b' } },
      ],
      global: [],
    })
    const ambiguous = fakeResponse()
    await duplicate.handler(fakeRequest({ accountId: 'dup', provider: 'buddy', region: 'cn' }), ambiguous)
    expect(ambiguous.status).toBe(409)
    expect(duplicate.calls).toEqual([])

    const mismatch = fakeResponse()
    await duplicate.handler(fakeRequest({ accountId: 'dup', provider: 'buddy', region: 'global' }), mismatch)
    expect(mismatch.status).toBe(400)
    expect(duplicate.calls).toEqual([])

    const invalid = fakeResponse()
    await duplicate.handler(fakeRequest({ accountId: 'dup', provider: 'other', region: 'cn' }), invalid)
    expect(invalid.status).toBe(400)
    expect(duplicate.calls).toEqual([])
  })
})
