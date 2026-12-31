/**
 * PR #354 第三轮复审定点修复：渠道包（`channel-pack:*`）外部续期账号的
 * 过期等待与恢复。
 *
 * 根因：`credentialOutcome()` 对渠道包来源账号无条件返回现有凭据。访问令牌
 * 过期后，`/status` 拿旧 token 探测 → 上游 401 → `penalizeCredentialDead()`
 * 写入死标记。而渠道包的续期所有权不在 XDPool —— 渠道包随后 `buddy.refreshAll`
 * 刷新成功、scan 导入新 token，旧死标记却可能仍阻止账号恢复。
 *
 * 修复：新增 `externally-managed` 等待语义。过期/临期的渠道包凭据不再被拿去
 * 探测，也不写死标记；`/status`、手动签到、定时签到三个入口统一跳过，等待渠道
 * 包续期后由 scan 导入新凭据恢复。普通账号的续期与判死语义保持不变。
 *
 * 这些用例只驱动真实代码路径：路由用假 webServer，上游是计数/可注入桩，租约与
 * 存储用真实锁文件（DSH_HOME 指向临时目录）。不触网、不读用户数据。
 */
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyAccountPool, workbuddyAccountId, type WorkBuddyCredential } from '../src/accounts.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { WorkBuddyScheduler } from '../src/scheduler.ts'
import { WorkBuddyUpstreamClient, GATEWAY_REJECTION_MESSAGE } from '../src/upstream.ts'
import { accountStorePath } from '../src/account-store.ts'
import { POOL_CHECKIN_PATH, poolWebStatus, registerPoolStatusRoute, type PoolStatusRouteOptions } from '../src/web-status.ts'

const savedEnv = {
  home: process.env['DSH_HOME'],
}

afterEach(() => {
  if (savedEnv.home === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = savedEnv.home
  vi.restoreAllMocks()
})

/** 一个渠道包来源的凭据；`expiresInMs` 为负表示访问令牌已过期。 */
function packCredential(overrides: Partial<WorkBuddyCredential> = {}, expiresInMs = 3_600_000): WorkBuddyCredential {
  const base: WorkBuddyCredential = {
    accessToken: 'pack-access-R1',
    refreshToken: 'pack-refresh-R1',
    expiresAtMs: Date.now() + expiresInMs,
    refreshExpiresAtMs: Date.now() + 30 * 24 * 3_600_000,
    nickname: 'PackUser',
    uid: 'uid-pack-00000000000000000000',
    domain: 'www.workbuddy.cn',
    sourcePath: 'channel-pack:buddy:BUDDY_ACCOUNT_ABCD1234',
  }
  return { ...base, ...overrides }
}

/** 一个普通（非渠道包）账号的 auth 目录；`expiresInMs` 为负表示已过期。 */
async function fakeAuthDir(expiresInMs = 3_600_000): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'xd-ext-renewal-'))
  const auth = join(dir, 'auth')
  await mkdir(auth, { recursive: true })
  await writeFile(join(auth, 'workbuddy-desktop.info'), JSON.stringify({
    auth: {
      accessToken: 'desktop-access',
      refreshToken: 'desktop-refresh',
      expiresAt: Date.now() + expiresInMs,
      refreshExpiresAt: Date.now() + 30 * 24 * 3_600_000,
      domain: '',
    },
    account: { uid: `uid-desk-${'0'.repeat(20)}`, uin: '50000000001', nickname: 'DesktopUser' },
  }), 'utf8')
  return auth
}

/** 记录调用与实际收到的凭据，供断言「用的是新 token 还是旧 token」。 */
function recordingClient(overrides: Partial<Record<string, unknown>> = {}) {
  const calls: string[] = []
  const seen: WorkBuddyCredential[] = []
  const client = {
    async fetchCredits(credential: WorkBuddyCredential) {
      calls.push('fetchCredits')
      seen.push(credential)
      return { total: 7, packages: [] }
    },
    async fetchCheckinStatus(credential: WorkBuddyCredential) {
      calls.push('fetchCheckinStatus')
      seen.push(credential)
      return { active: true, todayCheckedIn: false, streakDays: 1, dailyCredit: 10, todayCredit: 0, isStreakDay: false, nextStreakDay: 0, streakBonusCredit: 0 }
    },
    async claimDailyCheckin(_credential: WorkBuddyCredential) { calls.push('claimDailyCheckin'); return { credit: 10 } },
    async listTasks() { calls.push('listTasks'); return [] },
    async refreshToken() { calls.push('refreshToken'); return { accessToken: 'a-new', expiresInSec: 3600 } },
    ...overrides,
  }
  return { client: client as unknown as WorkBuddyUpstreamClient, calls, seen }
}

function statusDeps(pool: WorkBuddyAccountPool, client: WorkBuddyUpstreamClient): PoolStatusRouteOptions {
  return { pool, catalogs: { cn: new WorkBuddyCatalog(), global: new WorkBuddyCatalog() }, client }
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

async function checkinRoute(deps: PoolStatusRouteOptions) {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void> | void>()
  registerPoolStatusRoute(fakeContext(routes) as never, deps)
  const handler = routes.get(POOL_CHECKIN_PATH)
  if (handler === undefined) throw new Error('check-in route not registered')
  return { handler, res: fakeResponse() }
}

describe('渠道包外部续期：有效凭据正常探测，不发起 XDPool 续期', () => {
  it('1. 有效 channel-pack 账号正常探测，refresh 调用次数为 0', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xd-ext-ok-'))
    process.env['DSH_HOME'] = dir
    const { client, calls, seen } = recordingClient()
    const pool = new WorkBuddyAccountPool({ client })
    pool.applyExternalSource(async () => [packCredential()])
    await pool.scan()
    const account = pool.list('cn')[0]!
    expect(account.credential.sourcePath).toContain('channel-pack:')

    const outcome = await pool.credentialOutcome(account.id)
    expect(outcome.kind).toBe('ok')
    if (outcome.kind === 'ok') expect(outcome.credential.accessToken).toBe('pack-access-R1')
    expect(calls).not.toContain('refreshToken')

    const doc = await poolWebStatus(statusDeps(pool, client), 'cn')
    expect(doc.accounts[0]?.credits?.total).toBe(7)
    expect(calls).not.toContain('refreshToken')
    expect(seen.every(credential => credential.accessToken === 'pack-access-R1')).toBe(true)
  })
})

describe('渠道包外部续期：过期凭据等待外部续期，不判死、不探测', () => {
  it('2. 已过期 channel-pack 账号不调用 XDPool refresh', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xd-ext-expired-'))
    process.env['DSH_HOME'] = dir
    const { client, calls } = recordingClient()
    const pool = new WorkBuddyAccountPool({ client })
    pool.applyExternalSource(async () => [packCredential({}, -60_000)])
    await pool.scan()
    const account = pool.list('cn')[0]!

    const outcome = await pool.credentialOutcome(account.id)
    expect(outcome.kind).toBe('externally-managed')
    expect(calls).not.toContain('refreshToken')
  })

  it('3. 已过期账号等待外部续期时不产生永久死标记', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xd-ext-nodead-'))
    process.env['DSH_HOME'] = dir
    const { client, calls } = recordingClient()
    const pool = new WorkBuddyAccountPool({ client, persistent: true })
    pool.applyExternalSource(async () => [packCredential({}, -60_000)])
    await pool.scan()
    const account = pool.list('cn')[0]!

    const doc = await poolWebStatus(statusDeps(pool, client), 'cn')
    expect(doc.accounts[0]?.credentialDead).toBeFalsy()
    expect(doc.accounts[0]?.credentialDeadReason).toBeUndefined()
    expect(doc.accounts[0]?.externallyManaged).toBe(true)
    /* 等待期间不写死标记：内存与持久化都不该有 credentialDeadUntilMs。 */
    expect((pool.list('cn')[0]!.credentialDeadUntilMs ?? 0)).toBe(0)
    expect(calls).not.toContain('fetchCredits')
  })

  it('6. 过期账号在等待期间不会触发不必要的上游余额请求', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xd-ext-noprobe-'))
    process.env['DSH_HOME'] = dir
    const { client, calls } = recordingClient()
    const pool = new WorkBuddyAccountPool({ client })
    pool.applyExternalSource(async () => [packCredential({}, -60_000)])
    await pool.scan()

    const doc = await poolWebStatus(statusDeps(pool, client), 'cn')
    expect(doc.accounts[0]?.externallyManaged).toBe(true)
    expect(doc.accounts[0]?.credits).toBeUndefined()
    /* 没有 fetchCredits / fetchCheckinStatus / listTasks 等任何上游调用。 */
    expect(calls).toEqual([])
  })
})

describe('渠道包外部续期：续期成功、scan 导入新 token 后恢复探测', () => {
  it('4 + 5. scan 导入 R2 后死标记清除，恢复探测实际使用新 token', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xd-ext-recover-'))
    process.env['DSH_HOME'] = dir
    const { client, calls, seen } = recordingClient()
    const pool = new WorkBuddyAccountPool({ client, persistent: true })

    /* 旧凭据 R1（已过期），并模拟修复前已写入的死标记。 */
    const r1 = packCredential({ accessToken: 'pack-access-R1', refreshToken: 'pack-refresh-R1' }, -60_000)
    pool.applyExternalSource(async () => [r1])
    await pool.scan()
    const account = pool.list('cn')[0]!
    pool.penalizeCredentialDead(account.id)
    expect((pool.list('cn')[0]!.credentialDeadUntilMs ?? 0)).toBeGreaterThan(Date.now())

    /* 渠道包完成续期：R2 写入渠道包存储，XDPool 下一次 scan 导入。 */
    const r2 = packCredential({ accessToken: 'pack-access-R2', refreshToken: 'pack-refresh-R2' }, 3_600_000)
    pool.applyExternalSource(async () => [r2])
    await pool.scan()

    /* 旧死标记不再阻止探测：credentialOutcome 恢复 ok，且拿到的是 R2。 */
    const recovered = pool.list('cn')[0]!
    expect((recovered.credentialDeadUntilMs ?? 0)).toBe(0)
    const outcome = await pool.credentialOutcome(recovered.id)
    expect(outcome.kind).toBe('ok')
    if (outcome.kind === 'ok') expect(outcome.credential.accessToken).toBe('pack-access-R2')

    /* 恢复探测实际使用 R2，而非旧的 R1。 */
    const doc = await poolWebStatus(statusDeps(pool, client), 'cn')
    expect(doc.accounts[0]?.credentialDead).toBeFalsy()
    expect(doc.accounts[0]?.externallyManaged).toBeFalsy()
    expect(doc.accounts[0]?.credits?.total).toBe(7)
    expect(calls).toContain('fetchCredits')
    expect(seen.some(credential => credential.accessToken === 'pack-access-R2')).toBe(true)
    expect(seen.some(credential => credential.accessToken === 'pack-access-R1')).toBe(false)
  })
})

describe('渠道包外部续期：手动签到不绕过保护', () => {
  it('7. 手动签到对过期渠道包账号返回 externally-managed，不发上游请求', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xd-ext-manual-'))
    process.env['DSH_HOME'] = dir
    const { client, calls } = recordingClient()
    const pool = new WorkBuddyAccountPool({ client, persistent: true })
    pool.applyExternalSource(async () => [packCredential({}, -60_000)])
    await pool.scan()
    const id = pool.list('cn')[0]!.id

    const { handler, res } = await checkinRoute(statusDeps(pool, client))
    await handler(fakeRequest({ accountId: id }), res)

    expect(res.status).toBe(409)
    expect(res.body?.['code']).toBe('externally-managed')
    expect(String(res.body?.['error'])).toContain('渠道包')
    expect(calls).toEqual([])
    /* 手动签到也不写死标记。 */
    expect((pool.list('cn')[0]!.credentialDeadUntilMs ?? 0)).toBe(0)
  })
})

describe('渠道包外部续期：定时签到不绕过保护', () => {
  it('8. 定时签到对过期渠道包账号跳过，不发上游请求、不写死标记', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xd-ext-sched-'))
    process.env['DSH_HOME'] = dir
    const { client, calls } = recordingClient()
    const pool = new WorkBuddyAccountPool({ client, persistent: true })
    pool.applyExternalSource(async () => [packCredential({}, -60_000)])
    await pool.scan()

    const scheduler = new WorkBuddyScheduler(pool, client, {
      accountDelayMs: 0,
      eventScoreWaitMs: 0,
      expertGapMs: 0,
      logger: { warn() {}, info() {} },
    })
    await scheduler.runNow('checkin', true)

    expect(calls).not.toContain('fetchCheckinStatus')
    expect(calls).not.toContain('claimDailyCheckin')
    expect(calls).not.toContain('fetchCredits')
    expect((pool.list('cn')[0]!.credentialDeadUntilMs ?? 0)).toBe(0)
  })
})

describe('普通账号：认证失败与死标记行为不回归', () => {
  it('9a. 普通账号过期时仍由 XDPool 续期（非 externally-managed）', async () => {
    const auth = await fakeAuthDir(-60_000)
    const { client, calls } = recordingClient()
    const pool = new WorkBuddyAccountPool({ authDirs: [auth], client })
    await pool.scan()
    const account = pool.list('cn')[0]!
    expect(account.credential.sourcePath).not.toContain('channel-pack:')
    account.credential.owner = 'plugin' // 测试目标为池自有续期语义（桌面/导入默认只读另测）

    const outcome = await pool.credentialOutcome(account.id)
    /* 普通账号走刷新路径，不返回 externally-managed。 */
    expect(outcome.kind).not.toBe('externally-managed')
    expect(calls).toContain('refreshToken')
  })

  it('9b. 普通账号 quota_probe 网关 401 HTML 不再写死标记、不花 RT（对齐 bare 401 保护）', async () => {
    const auth = await fakeAuthDir()
    const calls: string[] = []
    const client = {
      async fetchCredits() { calls.push('fetchCredits'); throw new Error(GATEWAY_REJECTION_MESSAGE) },
      async fetchCheckinStatus() { calls.push('fetchCheckinStatus'); return { active: true, todayCheckedIn: false } },
      async claimDailyCheckin() { calls.push('claimDailyCheckin'); return { credit: 10 } },
      async listTasks() { calls.push('listTasks'); return [] },
      async refreshToken() { calls.push('refreshToken'); return { accessToken: 'a-new', expiresInSec: 3600 } },
    } as unknown as WorkBuddyUpstreamClient
    const pool = new WorkBuddyAccountPool({ authDirs: [auth], client })
    await pool.scan()
    const penalized = vi.spyOn(pool, 'penalizeCredentialDead')

    const doc = await poolWebStatus(statusDeps(pool, client), 'cn')
    expect(doc.accounts[0]?.credentialDead).toBe(false)
    expect(doc.accounts[0]?.credits).toBeUndefined()
    expect(typeof doc.accounts[0]?.creditsError).toBe('string')
    expect(penalized).not.toHaveBeenCalled()
    expect(pool.list('cn')[0]?.credentialDeadUntilMs ?? 0).toBe(0)
    expect(calls).not.toContain('refreshToken')
  })

  it('9c. 普通账号 deferred 语义保持：持租约时返回 deferred 而非 externally-managed', async () => {
    const home = await mkdtemp(join(tmpdir(), 'xd-ext-defer-'))
    process.env['DSH_HOME'] = home
    process.env['DSH_XDPOOL_REFRESH_LEASE_WAIT_MS'] = '60'
    const auth = await fakeAuthDir(-1_000)
    const { client, calls } = recordingClient()
    const pool = new WorkBuddyAccountPool({ authDirs: [auth], persistent: true, client })
    await pool.scan()
    const id = pool.list()[0]!.id
    pool.list()[0]!.credential.owner = 'plugin'

    /* 另一「进程」持有续期租约：本进程应得到 deferred，而不是 externally-managed。 */
    const { withRefreshLease } = await import('../src/account-store.ts')
    const outcome = await withRefreshLease(accountStorePath(), async () => pool.credentialOutcome(id))
    expect(outcome.kind).toBe('deferred')
    expect(calls).not.toContain('refreshToken')
    delete process.env['DSH_XDPOOL_REFRESH_LEASE_WAIT_MS']
  })
})
