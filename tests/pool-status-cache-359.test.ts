/**
 * `/status` 是三条轮询线的共同上游（CreditDot 45s、PoolCard 30s、BalancePanel 60s），
 * 而它过去每次调用都为每个账号打三次上游（余额、签到、任务板）。这组用例钉住缓存契约：
 *
 * - 命中：纯读，不探测、不写冷却；
 * - 过期：重新探测并照常执行状态变更；
 * - `force`：绕缓存，且**不**搭正在跑的普通请求顺风车；
 * - 失败：保留最后一次成功的数据并标 `stale`，不得把它当作本次成功；
 * - 两区不串数据；失效后立即重探。
 *
 * 用假凭据目录 + 计数型 client，不触真实网络、不读用户数据。
 */
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyAccountPool } from '../src/accounts.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { GATEWAY_REJECTION_MESSAGE, type WorkBuddyUpstreamClient } from '../src/upstream.ts'
import {
  POOL_STATUS_TTL_MS,
  invalidatePoolStatus,
  poolWebStatus,
  type PoolStatusRouteOptions,
} from '../src/web-status.ts'

const homes: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  invalidatePoolStatus()
  homes.length = 0
})

/** 一个假的 auth 目录；`domain` 决定它落在哪个 region。 */
async function fakeAuthDir(count: number, domain: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'xd-status-cache-'))
  homes.push(dir)
  const auth = join(dir, 'auth')
  await mkdir(auth, { recursive: true })
  for (let index = 0; index < count; index += 1) {
    const suffix = domain === '' ? 'cn' : 'global'
    const document = {
      auth: {
        accessToken: `token-${suffix}-${index}`,
        refreshToken: `refresh-${suffix}-${index}`,
        expiresAt: Date.now() + 3_600_000,
        refreshExpiresAt: Date.now() + 30 * 24 * 3_600_000,
        domain,
      },
      account: { uid: `uid-${suffix}-${index}-${'0'.repeat(20)}`, uin: `2000000000${suffix.length}${index}`, nickname: `${suffix}${index}` },
    }
    await writeFile(join(auth, `${suffix}-${index}.info`), JSON.stringify(document), 'utf8')
  }
  return auth
}

const CHECKIN = {
  active: true,
  todayCheckedIn: false,
  streakDays: 1,
  dailyCredit: 10,
  todayCredit: 0,
  isStreakDay: false,
  nextStreakDay: 0,
  streakBonusCredit: 0,
}

const CREDITS = { total: 3487, packages: [] }

interface Fixture {
  deps: PoolStatusRouteOptions
  pool: WorkBuddyAccountPool
  calls: () => number
  setCredits: (impl: () => Promise<unknown>) => void
}

async function fixture(options: { cn?: number; global?: number } = {}): Promise<Fixture> {
  const dirs: string[] = []
  if (options.cn !== undefined) dirs.push(await fakeAuthDir(options.cn, ''))
  if (options.global !== undefined) dirs.push(await fakeAuthDir(options.global, 'www.workbuddy.ai'))
  const pool = new WorkBuddyAccountPool({ authDirs: dirs, logger: { warn() {} } })
  await pool.scan()

  let creditsImpl: () => Promise<unknown> = async () => CREDITS
  let calls = 0
  const client = {
    async fetchCredits() { calls += 1; return await creditsImpl() },
    async fetchCheckinStatus() { calls += 1; return CHECKIN },
    async listTasks() { calls += 1; return [] },
  }
  return {
    pool,
    calls: () => calls,
    setCredits: impl => { creditsImpl = impl },
    deps: {
      pool,
      catalogs: { cn: new WorkBuddyCatalog(), global: new WorkBuddyCatalog() },
      client: client as unknown as WorkBuddyUpstreamClient,
    },
  }
}

/** 断言两条请求之间至少推进过一个事件循环。 */
async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
}

describe('缓存命中就是纯读', () => {
  it('TTL 内第二次调用不再探测，也不再写冷却', async () => {
    const { deps, pool, calls } = await fixture({ cn: 2 })
    const cleared = vi.spyOn(pool, 'clearCredentialDead')
    const penalized = vi.spyOn(pool, 'penalizeCredentialDead')

    const first = await poolWebStatus(deps, 'cn')
    const probed = calls()
    expect(probed).toBeGreaterThan(0)
    const clearedAfterProbe = cleared.mock.calls.length
    expect(clearedAfterProbe).toBeGreaterThan(0)

    const second = await poolWebStatus(deps, 'cn')
    expect(calls()).toBe(probed)
    /* 命中是纯读：成功路径的 clearCredentialDead 一次都不许多跑。 */
    expect(cleared.mock.calls.length).toBe(clearedAfterProbe)
    expect(penalized).not.toHaveBeenCalled()
    expect(second.accounts).toHaveLength(first.accounts.length)
    expect(typeof second.cachedAt).toBe('string')
    expect(second.stale).toBeUndefined()
  })

  it('TTL 过后重新探测', async () => {
    const { deps, calls } = await fixture({ cn: 1 })
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    await poolWebStatus(deps, 'cn')
    const probed = calls()
    clock.mockReturnValue(now + POOL_STATUS_TTL_MS + 1)
    await poolWebStatus(deps, 'cn')
    expect(calls()).toBeGreaterThan(probed)
  })

  it('两区各存一份，不串数据', async () => {
    const { deps, pool, calls } = await fixture({ cn: 1, global: 1 })
    const cn = await poolWebStatus(deps, 'cn')
    const global = await poolWebStatus(deps, 'global')
    expect(calls()).toBeGreaterThan(0)
    expect(cn.region).toBe('cn')
    expect(global.region).toBe('global')
    expect(cn.accounts.every(row => row.domain === '')).toBe(true)
    expect(global.accounts.every(row => row.domain === 'www.workbuddy.ai')).toBe(true)
    expect(pool.list('cn')).toHaveLength(1)
  })
})

describe('强制刷新与普通请求互不搭车', () => {
  it('普通请求在飞时，force 另起一次探测', async () => {
    const { deps, calls, setCredits } = await fixture({ cn: 1 })
    const waiters: Array<() => void> = []
    setCredits(async () => {
      await new Promise<void>(resolve => waiters.push(resolve))
      return CREDITS
    })

    const normal = poolWebStatus(deps, 'cn')
    await settle()
    const forced = poolWebStatus(deps, 'cn', { force: true })
    await settle()

    /* 两次探测都真的发出去了：force 没有复用 normal 的 promise。 */
    expect(waiters).toHaveLength(2)
    for (const release of waiters.splice(0)) release()
    const [a, b] = await Promise.all([normal, forced])
    expect(a.region).toBe('cn')
    expect(b.region).toBe('cn')
    expect(calls()).toBeGreaterThan(1)
  })

  it('force 的结果进入缓存', async () => {
    const { deps, calls } = await fixture({ cn: 1 })
    await poolWebStatus(deps, 'cn')
    const afterFirst = calls()
    await poolWebStatus(deps, 'cn', { force: true })
    const afterForce = calls()
    expect(afterForce).toBeGreaterThan(afterFirst)

    /* 紧接着的普通请求应当命中刚写的缓存。 */
    await poolWebStatus(deps, 'cn')
    expect(calls()).toBe(afterForce)
  })
})

describe('探测失败：保留上次成功数据，标 stale，不清冷却', () => {
  it('失败后缓存仍是上次成功的那份，并明确标注', async () => {
    const { deps, pool, setCredits } = await fixture({ cn: 1 })
    const cleared = vi.spyOn(pool, 'clearCredentialDead')
    const good = await poolWebStatus(deps, 'cn')
    expect(good.stale).toBeUndefined()
    expect(good.accounts[0]?.credits?.total).toBe(3487)
    const clearedAfterSuccess = cleared.mock.calls.length

    setCredits(async () => {
      throw Object.assign(new Error(`${GATEWAY_REJECTION_MESSAGE} sign in again`), {
        httpStatus: 401,
        failureKind: 'gateway_401_html',
      })
    })
    const failed = await poolWebStatus(deps, 'cn', { force: true })
    expect(failed.stale).toBe(true)
    expect(failed.accounts[0]?.credits).toBeUndefined()
    expect(failed.accounts[0]?.creditsErrorKind).toBe('gateway_401_html')
    expect(typeof failed.lastSuccessAt).toBe('string')

    /* 命中缓存：给的是上一次成功的数据，但必须仍然标明 stale。 */
    const cached = await poolWebStatus(deps, 'cn')
    expect(cached.stale).toBe(true)
    expect(cached.accounts[0]?.credits?.total).toBe(3487)
    expect(typeof cached.lastSuccessAt).toBe('string')
    /* 命中不重新跑探测 → 成功路径的 clearCredentialDead 不会再被调用。 */
    expect(cleared.mock.calls.length).toBe(clearedAfterSuccess)
  })

  it('失败不清除冷却：标记仍留在池里', async () => {
    const { deps, pool, setCredits } = await fixture({ cn: 1 })
    const account = pool.list('cn')[0]!
    pool.penalizeCredentialDead(account.id)
    const until = pool.list('cn')[0]!.credentialDeadUntilMs ?? 0
    expect(until).toBeGreaterThan(Date.now())

    setCredits(async () => { throw new Error('boom') })
    const doc = await poolWebStatus(deps, 'cn', { force: true })
    expect(doc.accounts[0]?.credentialDead).toBe(true)
    expect((pool.list('cn')[0]!.credentialDeadUntilMs ?? 0)).toBeGreaterThanOrEqual(until)
  })
})

describe('失效入口让下一次请求立即重探', () => {
  it('invalidatePoolStatus() 清掉两个区', async () => {
    const { deps, calls } = await fixture({ cn: 1, global: 1 })
    await poolWebStatus(deps, 'cn')
    await poolWebStatus(deps, 'global')
    const probed = calls()

    invalidatePoolStatus()
    await poolWebStatus(deps, 'cn')
    expect(calls()).toBeGreaterThan(probed)
  })

  it('只清一个区时另一个仍命中', async () => {
    const { deps, calls } = await fixture({ cn: 1, global: 1 })
    await poolWebStatus(deps, 'cn')
    await poolWebStatus(deps, 'global')
    const probed = calls()

    invalidatePoolStatus('cn')
    await poolWebStatus(deps, 'cn')
    const afterCn = calls()
    expect(afterCn).toBeGreaterThan(probed)
    await poolWebStatus(deps, 'global')
    expect(calls()).toBe(afterCn)
  })
})
