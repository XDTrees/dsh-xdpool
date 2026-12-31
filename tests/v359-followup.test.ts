/**
 * v3.5.9 收口：三处只读侦查已实锤的问题。
 *
 * 1. `deferred`（另一个进程持有续期租约）过去被讲成「登录失效、请重新登录」；
 * 2. 被判死的账号仍会被定时/手动签到拿去打一次必 401 的请求；
 * 3. 客户端「刷新余额 / 测试」读的是服务端 90 秒缓存，点了等于没点。
 *
 * 这些用例只驱动真实代码路径：路由用假 webServer，上游是计数桩，租约用真实
 * 锁文件（DSH_HOME 指向临时目录）。不触网、不读用户数据。
 */
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyAccountPool } from '../src/accounts.ts'
import type { WorkBuddyCredential } from '../src/accounts.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { WorkBuddyScheduler } from '../src/scheduler.ts'
import { buildStatus } from '../src/status.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import { accountStorePath, withRefreshLease } from '../src/account-store.ts'
import { POOL_CHECKIN_PATH, registerPoolStatusRoute } from '../src/web-status.ts'
import { readLaneStatus } from '../src/client/lane-helpers.ts'

const savedEnv = {
  home: process.env['DSH_HOME'],
  wait: process.env['DSH_XDPOOL_REFRESH_LEASE_WAIT_MS'],
}

afterEach(() => {
  for (const [key, value] of [
    ['DSH_HOME', savedEnv.home],
    ['DSH_XDPOOL_REFRESH_LEASE_WAIT_MS', savedEnv.wait],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  vi.restoreAllMocks()
})

/** 一个假的 auth 目录；`expiresInMs` 为负表示已过期。 */
async function fakeAuthDir(count: number, expiresInMs = 3_600_000): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'xd-v359-fix-'))
  const auth = join(dir, 'auth')
  await mkdir(auth, { recursive: true })
  for (let index = 0; index < count; index += 1) {
    const document = {
      auth: {
        accessToken: `token-${index}`,
        refreshToken: `refresh-${index}`,
        expiresAt: Date.now() + expiresInMs,
        // 远未到期的 refresh：`credentialDeadReasonOf` 不会因此判 expired。
        refreshExpiresAt: Date.now() + 30 * 24 * 3_600_000,
        domain: '',
      },
      account: { uid: `uid-${index}-${'0'.repeat(24)}`, uin: `30000000000${index}`, nickname: `Account${index}` },
    }
    await writeFile(
      join(auth, index === 0
        ? 'workbuddy-desktop.info'
        : `workbuddy-desktop.2026-09-0${String(index)}T00-00-00-000Z.${String(index)}.uuid.info`),
      JSON.stringify(document),
      'utf8',
    )
  }
  return auth
}

/** 路由驱动用的最小 cordis Context。 */
function fakeContext(routes: Map<string, (req: unknown, res: unknown) => Promise<void> | void>): unknown {
  return {
    effect(fn: () => unknown) { fn(); return () => {} },
    webServer: {
      register(entry: { path: string; handler: (req: unknown, res: unknown) => Promise<void> | void }) {
        routes.set(entry.path, entry.handler)
        return () => {}
      },
    },
  }
}

function fakeResponse(): { status: number; body: Record<string, unknown> | undefined; writeHead(status: number): void; end(payload: string): void } {
  return {
    status: 0,
    body: undefined,
    writeHead(status: number) { this.status = status },
    end(payload: string) {
      try { this.body = JSON.parse(payload) as Record<string, unknown> } catch { this.body = undefined }
    },
  }
}

function fakeRequest(body: unknown): unknown {
  const text = JSON.stringify(body)
  const listeners: Record<string, ((arg?: unknown) => void)[]> = {}
  const req = {
    method: 'POST',
    url: '/',
    headers: { origin: 'http://localhost:3000', 'content-type': 'application/json' },
    on(event: string, listener: (arg?: unknown) => void) { (listeners[event] ??= []).push(listener); return req },
    destroy() {},
  }
  setTimeout(() => {
    for (const fn of listeners['data'] ?? []) fn(Buffer.from(text, 'utf8'))
    for (const fn of listeners['end'] ?? []) fn()
  }, 0)
  return req
}

/** 计数型上游：记录每个方法被调用了几次。 */
function countingClient(overrides: Partial<Record<string, unknown>> = {}) {
  const calls: string[] = []
  const client = {
    async fetchCredits(_credential: WorkBuddyCredential) { calls.push('fetchCredits'); return { total: 1, packages: [] } },
    async fetchCheckinStatus(_credential: WorkBuddyCredential) {
      calls.push('fetchCheckinStatus')
      return { active: true, todayCheckedIn: false, streakDays: 1, dailyCredit: 10, todayCredit: 0, isStreakDay: false, nextStreakDay: 0, streakBonusCredit: 0 }
    },
    async claimDailyCheckin(_credential: WorkBuddyCredential) { calls.push('claimDailyCheckin'); return { credit: 10 } },
    async listTasks() { calls.push('listTasks'); return [] },
    async refreshToken() { calls.push('refreshToken'); return { accessToken: 'a-new', expiresInSec: 3600 } },
    ...overrides,
  }
  return { client: client as unknown as WorkBuddyUpstreamClient, calls }
}

async function checkinRoute(deps: Parameters<typeof registerPoolStatusRoute>[1]) {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void> | void>()
  registerPoolStatusRoute(fakeContext(routes) as never, deps)
  const handler = routes.get(POOL_CHECKIN_PATH)
  if (handler === undefined) throw new Error('check-in route not registered')
  return { handler, res: fakeResponse() }
}

describe('deferred（另一个进程正在续期）不再被讲成「请重新登录」', () => {
  it('credentialOutcome 明确返回 deferred，freshCredential 仍返回 undefined', async () => {
    const home = await mkdtemp(join(tmpdir(), 'xd-v359-home-'))
    process.env['DSH_HOME'] = home
    process.env['DSH_XDPOOL_REFRESH_LEASE_WAIT_MS'] = '60'

    const auth = await fakeAuthDir(1, -1_000)
    const { client, calls } = countingClient()
    const pool = new WorkBuddyAccountPool({ authDirs: [auth], persistent: true, client })
    await pool.scan()
    const id = pool.list()[0]!.id
    pool.list()[0]!.credential.owner = 'plugin'

    /* 另一「进程」把租约拿走：本进程只等 60ms，然后必须得到 deferred 而不是失效。 */
    const outcome = await withRefreshLease(accountStorePath(), async () => {
      const deferred = await pool.credentialOutcome(id)
      const legacy = await pool.freshCredential(id)
      return { deferred, legacy }
    })

    expect(outcome.deferred.kind).toBe('deferred')
    expect(outcome.legacy).toBeUndefined()
    /* 一个 token 都没花：没有发出刷新请求。 */
    expect(calls).not.toContain('refreshToken')
  })

  it('手动签到：deferred 回 409 refresh-deferred，且不调用任何上游接口', async () => {
    const home = await mkdtemp(join(tmpdir(), 'xd-v359-home-'))
    process.env['DSH_HOME'] = home
    process.env['DSH_XDPOOL_REFRESH_LEASE_WAIT_MS'] = '60'

    const auth = await fakeAuthDir(1, -1_000)
    const { client, calls } = countingClient()
    const pool = new WorkBuddyAccountPool({ authDirs: [auth], persistent: true, client })
    await pool.scan()
    const id = pool.list()[0]!.id
    pool.list()[0]!.credential.owner = 'plugin'
    const deps = { pool, catalogs: { cn: new WorkBuddyCatalog(), global: new WorkBuddyCatalog() }, client }
    const { handler, res } = await checkinRoute(deps)

    await withRefreshLease(accountStorePath(), async () => {
      await handler(fakeRequest({ accountId: id }), res)
    })

    expect(res.status).toBe(409)
    expect(res.body?.['code']).toBe('refresh-deferred')
    expect(String(res.body?.['error'])).toContain('正在由另一个进程续期')
    expect(String(res.body?.['error'])).not.toContain('重新登录')
    expect(calls.filter(call => call === 'fetchCheckinStatus' || call === 'claimDailyCheckin')).toEqual([])
  })
})

describe('死账号在冷却期内不再撞 401', () => {
  it('手动签到：死账号直接 409 credential-dead，不发任何上游请求', async () => {
    const auth = await fakeAuthDir(1)
    const { client, calls } = countingClient()
    const pool = new WorkBuddyAccountPool({ authDirs: [auth] })
    await pool.scan()
    const id = pool.list()[0]!.id
    pool.penalizeCredentialDead(id)

    const deps = { pool, catalogs: { cn: new WorkBuddyCatalog(), global: new WorkBuddyCatalog() }, client }
    const { handler, res } = await checkinRoute(deps)
    await handler(fakeRequest({ accountId: id }), res)

    expect(res.status).toBe(409)
    expect(res.body?.['code']).toBe('credential-dead')
    expect(String(res.body?.['error'])).toContain('重新登录')
    expect(calls).toEqual([])
  })

  it('定时签到：死账号不进入签到循环（eligible 过滤），只剩一次复活探测', async () => {
    const auth = await fakeAuthDir(1)
    const calls: string[] = []
    /* 死账号连复活探测都不通过（上游仍拒），这正是冷却期内真实的样子。 */
    const client = {
      async fetchCredits() { calls.push('fetchCredits'); throw new Error('rejected') },
      async fetchCheckinStatus() { calls.push('fetchCheckinStatus'); return { active: true, todayCheckedIn: false } },
      async claimDailyCheckin() { calls.push('claimDailyCheckin'); return { credit: 10 } },
      async listTasks() { calls.push('listTasks'); return [] },
    } as unknown as WorkBuddyUpstreamClient

    const pool = new WorkBuddyAccountPool({ authDirs: [auth] })
    await pool.scan()
    pool.penalizeCredentialDead(pool.list()[0]!.id)

    const scheduler = new WorkBuddyScheduler(pool, client, {
      accountDelayMs: 0,
      eventScoreWaitMs: 0,
      expertGapMs: 0,
      logger: { warn() {}, info() {} },
    })
    await scheduler.runNow('checkin', true)

    expect(calls).not.toContain('fetchCheckinStatus')
    expect(calls).not.toContain('claimDailyCheckin')
    /* `reviveBenched` 是唯一允许碰死账号的地方：每次运行一次便宜的读。 */
    expect(calls.filter(call => call === 'fetchCredits')).toHaveLength(1)
    /* 探测失败不延长冷却，也不把账号放回队列。 */
    expect((pool.list()[0]!.credentialDeadUntilMs ?? 0)).toBeGreaterThan(Date.now())
  })

  it('CLI buildStatus：死账号不再读积分', async () => {
    const auth = await fakeAuthDir(1)
    const { client, calls } = countingClient()
    const pool = new WorkBuddyAccountPool({ authDirs: [auth] })
    await pool.scan()
    pool.penalizeCredentialDead(pool.list()[0]!.id)

    const status = await buildStatus({
      pool,
      catalog: new WorkBuddyCatalog(),
      client,
      includeCredits: true,
    })
    expect(status.accounts).toHaveLength(1)
    expect(status.accounts[0]?.credits).toBeUndefined()
    expect(calls).not.toContain('fetchCredits')
  })
})

describe('客户端手动刷新穿透 90 秒缓存', () => {
  it('readLaneStatus 默认不带 refresh，传 fresh 才带', async () => {
    const urls: string[] = []
    const laneFetch = (async (url: unknown) => {
      urls.push(String(url))
      return new Response(JSON.stringify({ accounts: [], models: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch

    await readLaneStatus('cn', laneFetch)
    await readLaneStatus('cn', laneFetch, { fresh: true })
    expect(urls[0]).toBe('/dsh-xdpool/status?region=cn')
    expect(urls[1]).toBe('/dsh-xdpool/status?region=cn&refresh=1')
  })

  it('接线：recheck 与测试动作都要求 fresh', () => {
    const section = readFileSync(new URL('../src/client/ChannelPoolSection.tsx', import.meta.url), 'utf8')
    const helpers = readFileSync(new URL('../src/client/lane-helpers.ts', import.meta.url), 'utf8')
    /* 「刷新余额」对 lane 显式走一次 fresh 读，再去收尾 pending。 */
    expect(section).toContain('await refreshCreditStatuses(provider, undefined, true)')
    /* 「测试」动作穿透缓存。 */
    expect(section).toContain("readLaneStatus(laneRegion, undefined, { fresh: true })")
    /* fresh 一路传到 URL。 */
    expect(section).toContain('requestLaneStatusRefresh(provider, fetch, { fresh })')
    expect(helpers).toContain("options?.fresh === true ? '&refresh=1' : ''")
    /* 默认轮询不受影响：没有 fresh 时不加参数。 */
    expect(helpers).toContain('readLaneStatus(region, fetchImpl, options)')
  })
})
