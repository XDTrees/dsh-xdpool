import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkBuddyAccountPool } from '../src/accounts.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { GATEWAY_REJECTION_MESSAGE, type WorkBuddyUpstreamClient } from '../src/upstream.ts'
import { poolWebStatus } from '../src/web-status.ts'
import { shortFailureText, upstreamFailureKind } from '../src/credential-errors.ts'
import { accountCreditDisplay } from '../src/client/pool-health.ts'
import { readLaneAccounts } from '../src/client/lane-helpers.ts'

/**
 * 「登录已被网关拒绝」必须和「余额真的是 0」分开显示。
 *
 * 现场症状：6 个 WorkBuddy 账号里有 5 个卡片是绿色「正常」+ `0 积分`，而本地
 * 积分镜像里这 5 个账号的余额都不是 0；对上游单次只读查询返回的是
 * `401 text/html`（APISIX 拒绝页）。两处断点：
 *
 *   1. `readLaneAccounts()` 没有把 status 文档里的 `credentialDead` 带到账号行上
 *      → 徽标只能按「启用中」画成绿色；
 *   2. 卡片写的是 `amount(value ?? 0)` → 读不到余额时画出一个真实的 0。
 *
 * 这里把三件事钉住：失败分类、标记透传、以及「未知不许画成 0」。
 */

const homes: string[] = []
const oldHome = process.env['DSH_HOME']

afterEach(async () => {
  if (oldHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = oldHome
  await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true })))
})

/** 一个假的 auth 目录，放 `count` 个 CN 账号（内容与真实凭据无关）。 */
async function fakeAuthDir(count: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'xd-dead-ui-'))
  homes.push(dir)
  const auth = join(dir, 'auth')
  await mkdir(auth, { recursive: true })
  for (let index = 0; index < count; index += 1) {
    const document = {
      auth: {
        accessToken: `token-${index}`,
        refreshToken: `refresh-${index}`,
        expiresAt: Date.now() + 3_600_000,
        refreshExpiresAt: Date.now() + 30 * 24 * 3_600_000,
        domain: '',
      },
      account: { uid: `uid-${index}-${'0'.repeat(24)}`, uin: `1000000000${index}`, nickname: `Account${index}` },
    }
    const name = index === 0 ? 'workbuddy-desktop.info' : `workbuddy-desktop.x.${index}.uuid.info`
    await writeFile(join(auth, name), JSON.stringify(document), 'utf8')
  }
  return auth
}

/** 卡片上「余额」这一栏的三态。 */
describe('accountCreditDisplay', () => {
  it('读不到且不在读取中时是 unknown —— 不是 0', () => {
    expect(accountCreditDisplay(undefined, false)).toBe('unknown')
  })

  it('还在读取时是 pending', () => {
    expect(accountCreditDisplay(undefined, true)).toBe('pending')
  })

  it('上游真的给了 0 时仍然是 0', () => {
    expect(accountCreditDisplay(0, false)).toBe('known')
  })

  it('有数字就是 known', () => {
    expect(accountCreditDisplay(3487, false)).toBe('known')
  })
})

describe('upstreamFailureKind', () => {
  it('认出网关 401 的 HTML 拒绝', () => {
    const error = Object.assign(new Error(`${GATEWAY_REJECTION_MESSAGE} …`), {
      httpStatus: 401,
      contentType: 'text/html',
      failureKind: 'gateway_401_html',
    })
    expect(upstreamFailureKind(error)).toBe('gateway_401_html')
    expect(shortFailureText(error)).toContain('401')
    expect(shortFailureText(error)).toContain('重新登录')
  })

  it('只有状态码的 401 归到 http_401，不与网关页混为一谈', () => {
    const error = Object.assign(new Error('workbuddy upstream unauthorized (http 401): x'), { httpStatus: 401 })
    expect(upstreamFailureKind(error)).toBe('http_401')
  })

  it('429 单独一类，提示稍后重试而不是重新登录', () => {
    const error = Object.assign(new Error('too many'), { httpStatus: 429 })
    expect(upstreamFailureKind(error)).toBe('http_429')
    expect(shortFailureText(error)).toContain('429')
  })

  it('没有结构化字段时退回消息判断', () => {
    expect(upstreamFailureKind(new Error(`${GATEWAY_REJECTION_MESSAGE} old shape`))).toBe('gateway_html')
    expect(upstreamFailureKind(new Error('fetch failed'))).toBe('network')
    expect(upstreamFailureKind(new Error('something else'))).toBe('other')
  })
})

describe('readLaneAccounts 把登录失效标记带到账号行上', () => {
  it('credentialDead 与 creditsErrorKind 原样透传，读不到余额时不臆造 credits', async () => {
    const status = {
      accounts: [
        {
          id: 'account-dead',
          nickname: 'Dead',
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          disabled: false,
          credentialDead: true,
          credentialDeadUntil: new Date(Date.now() + 600_000).toISOString(),
          creditsErrorKind: 'gateway_401_html',
          /* 故意不给 credits：网关 401 时后端也拿不到余额。 */
        },
        { id: 'account-ok', nickname: 'Ok', disabled: false, credits: { total: 3487 } },
      ],
      models: [],
      ignored: [],
      skippedFiles: [],
    }
    const fakeFetch = async (): Promise<Response> =>
      new Response(JSON.stringify(status), { status: 200, headers: { 'content-type': 'application/json' } })

    const reading = await readLaneAccounts('cn', fakeFetch as unknown as typeof fetch)
    expect(reading.ok).toBe(true)
    if (!reading.ok) return

    const [dead, ok] = reading.value.accounts
    expect(dead?.credentialDead).toBe(true)
    expect(dead?.creditsErrorKind).toBe('gateway_401_html')
    /* 关键：读不到就是 undefined，界面据此显示「未读取」而不是 0。 */
    expect(dead?.credits).toBeUndefined()
    expect(ok?.credentialDead).toBeUndefined()
    expect(ok?.credits?.total).toBe(3487)
  })
})

describe('poolWebStatus 把网关拒绝写成可读的失效状态', () => {
  async function statusDeps(count: number, fail: () => Promise<never>): Promise<{
    deps: Parameters<typeof poolWebStatus>[0]
    calls: () => number
    pool: WorkBuddyAccountPool
  }> {
    const pool = new WorkBuddyAccountPool({
      authDirs: [await fakeAuthDir(count)],
      logger: { warn() {} },
    })
    await pool.scan()
    let calls = 0
    const client = {
      async fetchCredits() { calls += 1; return await fail() },
      async fetchCheckinStatus() {
        calls += 1
        throw new Error('should not be probed after the sign-in was rejected')
      },
    }
    return {
      pool,
      calls: () => calls,
      deps: {
        pool,
        catalogs: { cn: new WorkBuddyCatalog(), global: new WorkBuddyCatalog() },
        client: client as unknown as WorkBuddyUpstreamClient,
      },
    }
  }

  it('网关 401 HTML：当轮记下分类与时间戳且不写 credits，但不落 credentialDead 持久标死', async () => {
    const rejection = Object.assign(new Error(`${GATEWAY_REJECTION_MESSAGE} sign in again`), {
      httpStatus: 401,
      contentType: 'text/html',
      failureKind: 'gateway_401_html',
    })
    const { deps, pool } = await statusDeps(1, async () => { throw rejection })
    const penalized = vi.spyOn(pool, 'penalizeCredentialDead')
    const document = await poolWebStatus(deps, 'cn')
    const row = document.accounts[0]
    expect(row?.credentialDead).toBe(false)
    expect(row?.credits).toBeUndefined()
    expect(row?.creditsErrorKind).toBe('gateway_401_html')
    expect(typeof row?.creditsErrorAt).toBe('string')
    expect(Number.isNaN(Date.parse(String(row?.creditsErrorAt)))).toBe(false)
    expect(penalized).not.toHaveBeenCalled()
    expect(pool.list('cn')[0]?.credentialDeadUntilMs ?? 0).toBe(0)
  })

  it('失效后的下一次刷新不再空撞上游', async () => {
    const rejection = Object.assign(new Error(`${GATEWAY_REJECTION_MESSAGE} sign in again`), {
      httpStatus: 401,
      failureKind: 'gateway_401_html',
    })
    const { deps, calls } = await statusDeps(1, async () => { throw rejection })
    await poolWebStatus(deps, 'cn')
    const afterFirst = calls()
    await poolWebStatus(deps, 'cn')
    expect(calls()).toBe(afterFirst)
  })

  it('业务成功但余额确为 0 时，仍然如实给 0', async () => {
    const { deps } = await statusDeps(1, async () => ({ total: 0, packages: [] }) as never)
    const document = await poolWebStatus(deps, 'cn')
    const row = document.accounts[0]
    expect(row?.credits?.total).toBe(0)
    expect(row?.credentialDead).toBe(false)
    expect(row?.creditsError).toBeUndefined()
  })
})

/** 界面接线（与仓库既有 lane-* 测试同一套静态断言风格）。 */
describe('账号池卡片接线', () => {
  const section = readFileSync(new URL('../src/client/ChannelPoolSection.tsx', import.meta.url), 'utf8')
  const laneHelpers = readFileSync(new URL('../src/client/lane-helpers.ts', import.meta.url), 'utf8')

  it('读不到余额时不再画 0', () => {
    expect(section).not.toContain('amount(value ?? 0)')
    expect(section).toContain('accountCreditDisplay(value, pending)')
    expect(section).toContain("creditDisplay === 'known'")
    expect(section).toContain("creditDisplay === 'unknown'")
    expect(section).toContain('未读取')
  })

  it('失效账号的徽标与状态点不再表示「正常」', () => {
    expect(section).toContain("data-tone={expired || dead ? 'err'")
    expect(section).toContain('var(--danger)')
    expect(laneHelpers).toContain('row.credentialDead === true ? { credentialDead: true }')
    expect(laneHelpers).toContain('row.creditsErrorKind')
  })

  /*
   业务 401 / 非 JSON / 网络失败都不会置 `credentialDead`，但同样没有余额。
   两种都要离开「正常」这一档，否则用户看到的就是今天的现场：绿点 + 正常 + 没数字。
  */
  it('读不到余额（哪怕没被判死）也不再显示「正常」', () => {
    /*
     只依赖卡片自己拿到的结果：没数字就是没数字，不管后端有没有给 reason。
     这样「冷却期跳过探测」这类没有 error 字段的情况也覆盖到了。
    */
    expect(section).toContain("const creditFailed = creditDisplay === 'unknown'")
    expect(section).toContain('creditFailed ? ' + "'off'")
    expect(section).toContain('查询失败')
    expect(section).toContain('var(--warn)')
  })
})
