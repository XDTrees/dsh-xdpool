/**
 * `/status` 是三条轮询线的共同上游（CreditDot 45s、PoolCard 30s、BalancePanel 60s），
 * 而它过去每次调用都为每个账号打三次上游（余额、签到、任务板）。这组用例钉住缓存契约：
 *
 * - 命中：纯读，不探测、不写冷却；
 * - 过期：重新探测并照常执行状态变更；
 * - `force`：绕缓存；普通轮询会等它，但两条探测的结果按代次仲裁；
 * - 失败：缓存本次失败状态并标 `stale`（状态永远最新，不复用旧文档）；
 * - 自动化/选择等非探测字段每次现取；两区不串数据；失效后立即重探。
 *
 * 用假凭据目录 + 计数型 client，不触真实网络、不读用户数据。
 */
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyAccountPool, credentialDeadReasonOf } from '../src/accounts.ts'
import { accountStorePath, withRefreshLease } from '../src/account-store.ts'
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
  refreshed: () => readonly string[]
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
  const refreshed: string[] = []
  const client = {
    async fetchCredits() { calls += 1; return await creditsImpl() },
    async fetchCheckinStatus() { calls += 1; return CHECKIN },
    async listTasks() { calls += 1; return [] },
    async refreshToken() {
      refreshed.push('refresh')
      return { accessToken: `token-refreshed-${String(refreshed.length)}`, refreshToken: 'refresh-rotated', expiresInSec: 3600 }
    },
  }
  return {
    pool,
    calls: () => calls,
    refreshed: () => refreshed,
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

describe('探测失败：状态永远最新，标 stale，不清冷却', () => {
  it('失败后缓存保留本次失败状态，不再用旧文档顶替', async () => {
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

    /*
     * 命中缓存：给的必须是**本次失败**的状态（带 `creditsErrorKind`、无 `credits`），
     * 只额外标 stale 与上次成功时间。网关 401 HTML 不再写 `credentialDead` 持久标死
     *（对齐 bare 401 保护），但本次探测失败状态仍须如实缓存，不能被旧文档顶替。
     */
    const cached = await poolWebStatus(deps, 'cn')
    expect(cached.stale).toBe(true)
    expect(cached.accounts[0]?.credits).toBeUndefined()
    expect(cached.accounts[0]?.creditsErrorKind).toBe('gateway_401_html')
    expect(cached.accounts[0]?.credentialDead).toBe(false)
    expect(typeof cached.lastSuccessAt).toBe('string')
    /* 命中不重新跑探测 → 成功路径的 clearCredentialDead 不会再被调用。 */
    expect(cleared.mock.calls.length).toBe(clearedAfterSuccess)
  })

  it('首次探测就失败时不伪造 lastSuccessAt', async () => {
    const { deps, setCredits } = await fixture({ cn: 1 })
    setCredits(async () => { throw new Error('boom') })
    const first = await poolWebStatus(deps, 'cn')
    expect(first.stale).toBe(true)
    expect(first.lastSuccessAt).toBeUndefined()
    const cached = await poolWebStatus(deps, 'cn')
    expect(cached.stale).toBe(true)
    expect(cached.lastSuccessAt).toBeUndefined()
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

/**
 * 复审（P1-1 / P2-3）：先发的请求晚返回时，不许覆盖更新的结果。
 *
 * 场景：普通轮询先发出（被闸住），用户点「立即刷新」，force 先拿到 11；
 * 随后旧轮询带着 22 返回。缓存和 pool 的余额镜像都必须停留在 11 ——
 * 保留额 15 时，22 会让账号重新变成「可花」，11 才是真实值。
 */
describe('乱序完成：旧请求不得覆盖强制刷新', () => {
  it('旧轮询晚返回时不写缓存、不写 noteCredits', async () => {
    const { deps, pool, setCredits } = await fixture({ cn: 1 })
    const note = vi.spyOn(pool, 'noteCredits')

    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let index = 0
    setCredits(async () => {
      index += 1
      if (index === 1) {
        await gate
        return { total: 22, packages: [] }
      }
      return { total: 11, packages: [] }
    })

    const normal = poolWebStatus(deps, 'cn')
    await settle()
    const forced = await poolWebStatus(deps, 'cn', { force: true })
    expect(forced.accounts[0]?.credits?.total).toBe(11)

    release()
    await normal

    /* 命中缓存必须是 force 的 11；旧轮询的 22 不许落进共享状态。 */
    const cached = await poolWebStatus(deps, 'cn')
    expect(cached.accounts[0]?.credits?.total).toBe(11)
    const noted = note.mock.calls.map(call => call[1])
    expect(noted).toContain(11)
    expect(noted).not.toContain(22)
  })

  it('失效会作废在飞请求：它不写缓存，下一次立即重探', async () => {
    const { deps, calls, setCredits } = await fixture({ cn: 1 })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let value = 10
    let first = true
    setCredits(async () => {
      const answer = value
      if (first) { first = false; await gate }
      return { total: answer, packages: [] }
    })

    const inflight = poolWebStatus(deps, 'cn')
    await settle()
    invalidatePoolStatus('cn')
    value = 20
    const probedBefore = calls()
    release()
    await inflight

    const after = await poolWebStatus(deps, 'cn')
    expect(calls()).toBeGreaterThan(probedBefore)
    expect(after.accounts[0]?.credits?.total).toBe(20)
  })
})

/**
 * 复审（P2-5）：调度器状态与自动化统计不进缓存，完成后立刻看得到。
 */
describe('缓存只覆盖上游探测，自动化状态每次现取', () => {
  it('任务完成后命中缓存也能看到 runInProgress=false 与新统计', async () => {
    const { deps } = await fixture({ cn: 1 })
    const schedulerState = {
      enabled: true,
      running: false,
      checkinHours: [],
      reportHours: [],
      taskHours: [],
      streakHours: [],
      travelHours: [],
      compensationHours: [],
      jobs: {},
      claimableSeen: 0,
      earningsToday: {},
      runInProgress: true,
    }
    deps.scheduler = () => schedulerState as never

    const first = await poolWebStatus(deps, 'cn')
    expect(first.automation.runInProgress).toBe(true)

    schedulerState.runInProgress = false
    schedulerState.earningsToday = { [first.accounts[0]!.id]: { checkinCredit: 7 } }

    const second = await poolWebStatus(deps, 'cn')
    expect(second.cachedAt).toBeDefined()
    expect(second.automation.runInProgress).toBe(false)
    expect(second.accounts[0]?.automationToday).toEqual({ checkinCredit: 7 })
  })
})

/**
 * 复审（P1-2）：续期凭据存在但没有到期时间，是「未知」，不是「已过期」。
 */
describe('续期到期时间未知时允许正常续期', () => {
  it('access 过期、refreshExpiresAt 缺失 → 不判 expired，续期仍可执行', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xd-status-cache-'))
    homes.push(dir)
    const auth = join(dir, 'auth')
    await mkdir(auth, { recursive: true })
    await writeFile(join(auth, 'workbuddy-desktop.info'), JSON.stringify({
      auth: {
        accessToken: 'token-old',
        refreshToken: 'refresh-old',
        expiresAt: Date.now() - 60_000,
        /* 故意没有 refreshExpiresAt：渠道包允许这种账号。 */
        domain: '',
      },
      account: { uid: `uid-unknown-${'0'.repeat(20)}`, uin: '40000000001', nickname: 'UnknownExpiry' },
    }), 'utf8')

    const refreshed: string[] = []
    const client = {
      async refreshToken() { refreshed.push('refresh'); return { accessToken: 'token-new', refreshToken: 'refresh-new', expiresInSec: 3600 } },
      async fetchCredits() { return { total: 1, packages: [] } },
      async fetchCheckinStatus() { return CHECKIN },
      async listTasks() { return [] },
    } as unknown as WorkBuddyUpstreamClient

    const pool = new WorkBuddyAccountPool({ authDirs: [auth], client })
    await pool.scan()
    const account = pool.list()[0]!
    account.credential.owner = 'plugin' // 本用例测池自有凭据的续期路径
    expect(credentialDeadReasonOf(account)).toBeUndefined()

    const outcome = await pool.credentialOutcome(account.id)
    expect(outcome.kind).toBe('ok')
    expect(refreshed).toEqual(['refresh'])
  })
})

/**
 * 复审二（P1-1）：先读 `/status` 再签到，不能把「可续期」的账号打成死号。
 *
 * `/status` 以前直接拿过期 access token 查余额，网关回 HTML 401 就把账号标记
 * 失效；随后签到与调度器都跳过它，而它的 refresh token 明明还能换新。
 */
describe('读取状态前先续期过期凭据', () => {
  it('access 过期、续期到期未知：先续期再探测，不写死标记', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xd-status-cache-'))
    homes.push(dir)
    const auth = join(dir, 'auth')
    await mkdir(auth, { recursive: true })
    await writeFile(join(auth, 'workbuddy-desktop.info'), JSON.stringify({
      auth: {
        accessToken: 'token-expired',
        refreshToken: 'refresh-live',
        expiresAt: Date.now() - 60_000,
        /* 续期到期时间未知：渠道包允许这种账号。 */
        domain: '',
      },
      account: { uid: `uid-renew-${'0'.repeat(20)}`, uin: '50000000001', nickname: 'Renewable' },
    }), 'utf8')

    const calls: string[] = []
    const client = {
      async refreshToken() { calls.push('refresh'); return { accessToken: 'token-new', refreshToken: 'refresh-new', expiresInSec: 3600 } },
      async fetchCredits() { calls.push('credits'); return { total: 777, packages: [] } },
      async fetchCheckinStatus() { calls.push('checkin'); return CHECKIN },
      async listTasks() { calls.push('tasks'); return [] },
    } as unknown as WorkBuddyUpstreamClient

    const pool = new WorkBuddyAccountPool({ authDirs: [auth], client })
    await pool.scan()
    pool.list('cn')[0]!.credential.owner = 'plugin'
    const penalized = vi.spyOn(pool, 'penalizeCredentialDead')
    const deps: PoolStatusRouteOptions = {
      pool,
      catalogs: { cn: new WorkBuddyCatalog(), global: new WorkBuddyCatalog() },
      client,
    }

    const doc = await poolWebStatus(deps, 'cn')
    /* 续期发生在余额探测之前，网关拿到的不是过期 token。 */
    expect(calls.indexOf('refresh')).toBeGreaterThan(-1)
    expect(calls.indexOf('refresh')).toBeLessThan(calls.indexOf('credits'))
    expect(penalized).not.toHaveBeenCalled()
    expect(doc.accounts[0]?.credits?.total).toBe(777)
    expect(doc.accounts[0]?.credentialDead).toBe(false)
    expect((pool.list('cn')[0]!.credentialDeadUntilMs ?? 0)).toBe(0)

    /* 续期之后的签到路径不再需要刷新，直接可用。 */
    const outcome = await pool.credentialOutcome(pool.list('cn')[0]!.id)
    expect(outcome.kind).toBe('ok')
  })
})

/**
 * 复审二（P2-1）：失效不只作废代次，也要解除在飞 Promise 的复用。
 */
describe('失效解除在飞 Promise 的复用', () => {
  it('普通请求在飞时失效：新请求重新探测而不是等旧结果', async () => {
    const { deps, setCredits } = await fixture({ cn: 1 })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let value = 10
    let first = true
    setCredits(async () => {
      const answer = value
      if (first) { first = false; await gate }
      return { total: answer, packages: [] }
    })

    const inflight = poolWebStatus(deps, 'cn')
    await settle()
    invalidatePoolStatus('cn')
    value = 20

    /* 旧请求还没结束：新请求必须自己探测并拿到 20。 */
    const fresh = await poolWebStatus(deps, 'cn')
    expect(fresh.accounts[0]?.credits?.total).toBe(20)

    release()
    await inflight
  })

  it('强制刷新在飞且有旧缓存：普通请求等强制结果，不返回缓存', async () => {
    const { deps, setCredits } = await fixture({ cn: 1 })
    await poolWebStatus(deps, 'cn') // 建立 10 的缓存

    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    setCredits(async () => { await gate; return { total: 20, packages: [] } })

    const forced = poolWebStatus(deps, 'cn', { force: true })
    await settle()
    const normal = poolWebStatus(deps, 'cn')
    release()

    expect((await normal).accounts[0]?.credits?.total).toBe(20)
    await forced
  })
})

/**
 * 复审二（P2-3）：一轮里没有任何成功探测时，不许更新 `lastSuccessAt`。
 */
describe('没有成功探测的轮次不产生成功时间', () => {
  it('首次 401，之后死账号被跳过：命中仍是 stale 且无 lastSuccessAt', async () => {
    const { deps, setCredits } = await fixture({ cn: 1 })
    setCredits(async () => {
      throw Object.assign(new Error(`${GATEWAY_REJECTION_MESSAGE} sign in again`), {
        httpStatus: 401,
        failureKind: 'gateway_401_html',
      })
    })

    const first = await poolWebStatus(deps, 'cn')
    expect(first.stale).toBe(true)
    expect(first.lastSuccessAt).toBeUndefined()

    /* 这一轮账号已判死、被跳过：probed=0，同样不是成功。 */
    const second = await poolWebStatus(deps, 'cn', { force: true })
    expect(second.stale).toBe(true)
    expect(second.lastSuccessAt).toBeUndefined()

    const cached = await poolWebStatus(deps, 'cn')
    expect(cached.stale).toBe(true)
    expect(cached.lastSuccessAt).toBeUndefined()
  })
})

/**
 * 复审三（P2-3 边界）：空账号池不是失败，但也没有发生任何探测 —— 不许写成功时间。
 */
describe('空账号池不伪造 lastSuccessAt', () => {
  it('没有账号时不标 stale，也不产生 lastSuccessAt', async () => {
    const { deps } = await fixture({})
    const first = await poolWebStatus(deps, 'cn')
    expect(first.stale).toBeUndefined()
    expect(first.lastSuccessAt).toBeUndefined()

    const cached = await poolWebStatus(deps, 'cn')
    expect(cached.cachedAt).toBeDefined()
    expect(cached.stale).toBeUndefined()
    expect(cached.lastSuccessAt).toBeUndefined()
  })
})

/**
 * 复审三（P2-3 补测）：`credentialOutcome` 返回 deferred 时跳过本轮，
 * 既不判失败也不伪造成功时间。
 */
describe('deferred 跳过探测不产生成功时间', () => {
  it('租约被占时：无上游请求、无死标记、stale 且无 lastSuccessAt', async () => {
    const home = await mkdtemp(join(tmpdir(), 'xd-status-cache-home-'))
    homes.push(home)
    const savedHome = process.env['DSH_HOME']
    const savedWait = process.env['DSH_XDPOOL_REFRESH_LEASE_WAIT_MS']
    process.env['DSH_HOME'] = home
    process.env['DSH_XDPOOL_REFRESH_LEASE_WAIT_MS'] = '60'
    try {
      const dir = await mkdtemp(join(tmpdir(), 'xd-status-cache-'))
      homes.push(dir)
      const auth = join(dir, 'auth')
      await mkdir(auth, { recursive: true })
      await writeFile(join(auth, 'workbuddy-desktop.info'), JSON.stringify({
        auth: {
          accessToken: 'token-expired',
          refreshToken: 'refresh-live',
          expiresAt: Date.now() - 60_000,
          refreshExpiresAt: Date.now() + 30 * 24 * 3_600_000,
          domain: '',
        },
        account: { uid: `uid-deferred-${'0'.repeat(20)}`, uin: '60000000001', nickname: 'Deferred' },
      }), 'utf8')

      const calls: string[] = []
      const client = {
        async refreshToken() { calls.push('refresh'); return { accessToken: 'x', expiresInSec: 3600 } },
        async fetchCredits() { calls.push('credits'); return { total: 1, packages: [] } },
        async fetchCheckinStatus() { calls.push('checkin'); return CHECKIN },
        async listTasks() { calls.push('tasks'); return [] },
      } as unknown as WorkBuddyUpstreamClient

      const pool = new WorkBuddyAccountPool({ authDirs: [auth], persistent: true, client })
      await pool.scan()
      const penalized = vi.spyOn(pool, 'penalizeCredentialDead')
      const deps: PoolStatusRouteOptions = {
        pool,
        catalogs: { cn: new WorkBuddyCatalog(), global: new WorkBuddyCatalog() },
        client,
      }

      const doc = await withRefreshLease(accountStorePath(), async () => await poolWebStatus(deps, 'cn'))
      expect(calls.filter(call => call === 'credits' || call === 'checkin' || call === 'tasks')).toEqual([])
      expect(penalized).not.toHaveBeenCalled()
      expect(doc.accounts[0]?.credentialDead).toBe(false)
      expect(doc.stale).toBe(true)
      expect(doc.lastSuccessAt).toBeUndefined()

      const cached = await poolWebStatus(deps, 'cn')
      expect(cached.stale).toBe(true)
      expect(cached.lastSuccessAt).toBeUndefined()
    } finally {
      if (savedHome === undefined) delete process.env['DSH_HOME']
      else process.env['DSH_HOME'] = savedHome
      if (savedWait === undefined) delete process.env['DSH_XDPOOL_REFRESH_LEASE_WAIT_MS']
      else process.env['DSH_XDPOOL_REFRESH_LEASE_WAIT_MS'] = savedWait
    }
  })
})

/**
 * 复审三（P2-1 并发边界）：旧请求先完成时，它只能清掉自己的引用；
 * 第三个请求必须加入仍在飞的新请求，而不是再起一次探测。
 */
describe('旧请求完成不误清新请求的在飞引用', () => {
  it('旧请求先完成，第三个请求复用新请求', async () => {
    const { deps, setCredits } = await fixture({ cn: 1 })
    /* 让 scan() 的到期预热先跑完，计数只算本用例的探测。 */
    await new Promise(resolve => setTimeout(resolve, 20))
    const gates: Array<() => void> = []
    let index = 0
    setCredits(async () => {
      index += 1
      const mine = index
      if (mine <= 2) {
        await new Promise<void>(resolve => { gates[mine] = resolve })
      }
      return { total: mine === 1 ? 10 : 20, packages: [] }
    })

    const first = poolWebStatus(deps, 'cn')
    await settle()
    invalidatePoolStatus('cn')
    const second = poolWebStatus(deps, 'cn')
    await settle()

    /* 旧请求先完成（它的 finally 不能删掉新请求的引用）。 */
    gates[1]!()
    await first

    const third = poolWebStatus(deps, 'cn')
    await settle()

    gates[2]!()
    const [secondDoc, thirdDoc] = await Promise.all([second, third])

    /* 只有两次探测：旧请求一次、新请求一次；第三个请求复用了新请求。 */
    expect(secondDoc.accounts[0]?.credits?.total).toBe(20)
    expect(thirdDoc.accounts[0]?.credits?.total).toBe(20)
    expect(index).toBe(2)
  })
})

/**
 * 复审三（P1 阻断项）：渠道包账号的续期归渠道包，XDPool 不碰它的 refresh token。
 */
describe('渠道包来源账号不交给 XDPool 续期', () => {
  it('sourcePath=channel-pack:* 时 credentialOutcome 不发起续期，/status 用现有凭据探测', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xd-status-cache-'))
    homes.push(dir)
    const auth = join(dir, 'auth')
    await mkdir(auth, { recursive: true })
    await writeFile(join(auth, 'workbuddy-desktop.info'), JSON.stringify({
      auth: {
        accessToken: 'pack-token',
        refreshToken: 'pack-refresh',
        expiresAt: Date.now() + 3_600_000,
        refreshExpiresAt: Date.now() + 30 * 24 * 3_600_000,
        domain: '',
      },
      account: { uid: `uid-pack-${'0'.repeat(20)}`, uin: '70000000001', nickname: 'PackSourced' },
    }), 'utf8')

    const calls: string[] = []
    const client = {
      async refreshToken() { calls.push('refresh'); return { accessToken: 'should-not-happen', expiresInSec: 3600 } },
      async fetchCredits() { calls.push('credits'); return { total: 55, packages: [] } },
      async fetchCheckinStatus() { calls.push('checkin'); return CHECKIN },
      async listTasks() { calls.push('tasks'); return [] },
    } as unknown as WorkBuddyUpstreamClient

    const pool = new WorkBuddyAccountPool({ authDirs: [auth], client })
    await pool.scan()
    const account = pool.list('cn')[0]!
    /* 模拟从渠道包合并进来的账号：来源标记是 channel-pack:*。 */
    account.credential.sourcePath = 'channel-pack:buddy:BUDDY_ACCOUNT_X'

    const outcome = await pool.credentialOutcome(account.id)
    expect(outcome.kind).toBe('ok')
    if (outcome.kind === 'ok') expect(outcome.credential.accessToken).toBe(account.credential.accessToken)
    expect(calls).not.toContain('refresh')

    const deps: PoolStatusRouteOptions = {
      pool,
      catalogs: { cn: new WorkBuddyCatalog(), global: new WorkBuddyCatalog() },
      client,
    }
    const doc = await poolWebStatus(deps, 'cn')
    expect(doc.accounts[0]?.credits?.total).toBe(55)
    /* 探测用的是渠道包给的现有凭据，没有第二次续期所有权。 */
    expect(calls).not.toContain('refresh')
    expect(calls.filter(call => call === 'credits')).toHaveLength(1)
  })
})
