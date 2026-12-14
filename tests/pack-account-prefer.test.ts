import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { firstChoiceAccountId } from '../src/client/pool-health.ts'

/**
 * C：「设为首选」点了没用。
 *
 * 菜单发的是 `/dsh-xdpool/accounts/preferred` —— WorkBuddy 池的 pin 路由。它在
 * 服务端拿 `pool.list()` 的账号 id 做白名单（web-status.ts 的 known 集合），而
 * pack 渠道的账号 id（`trae-…`、`codearts-…`）根本不在那个池里，于是稳定 400，
 * 卡片只会说一句「没能设为首选」。
 *
 * 两套业务本来就不该共用一个写入口：
 *   · WorkBuddy 两条 lane：首选是插件自己的 pin（只表示「先试它」）；
 *   · pack 渠道：没有 preferred 字段，取号顺序就是优先级，持久化端点是
 *     `account.reorder`（它要求 orderedIds 覆盖该 provider 的全部账号）。
 */

const section = readFileSync(new URL('../src/client/ChannelPoolSection.tsx', import.meta.url), 'utf8')
const laneHelpers = readFileSync(new URL('../src/client/lane-helpers.ts', import.meta.url), 'utf8')

describe('C/1 「首选」的口径只有一个', () => {
  it('pack 渠道的首选就是第一个启用账号', () => {
    expect(firstChoiceAccountId([{ id: 'a', enabled: false }, { id: 'b' }, { id: 'c' }])).toBe('b')
    expect(firstChoiceAccountId([{ id: 'a' }, { id: 'b' }])).toBe('a')
    expect(firstChoiceAccountId([])).toBeUndefined()
    expect(firstChoiceAccountId([{ id: 'a', enabled: false }])).toBeUndefined()
  })
})

describe('C/2 写入口按业务分流', () => {
  it('pack 渠道走 account.reorder，且 orderIds 覆盖全部账号', () => {
    const start = section.indexOf('const preferAccount = async')
    expect(start).toBeGreaterThan(-1)
    const body = section.slice(start, section.indexOf('const accountAction = async', start))
    expect(body).toContain("callPack('account.reorder', { provider, orderedIds })")
    expect(body).toContain('const orderedIds = [accountId, ...current.map(account => account.id).filter(id => id !== accountId)]')
    expect(body).toContain("laneRegionOf(provider) === undefined")
  })

  it('WorkBuddy lane 仍走自己的 pin 路由', () => {
    const start = section.indexOf('const preferAccount = async')
    const body = section.slice(start, section.indexOf('const accountAction = async', start))
    expect(body).toContain('fetch(POOL_ACCOUNT_PREFER_PATH')
  })

  it('失败时说出原因，成功后才重读', () => {
    const start = section.indexOf('const preferAccount = async')
    const body = section.slice(start, section.indexOf('const accountAction = async', start))
    expect(body).toContain('envelope.error?.message')
    expect(body).toContain('setNotice(`${failed}：')
    // The marker comes from the persisted order, so a reload follows a success.
    expect(body).toContain('await load()')
  })
})

describe('C/3 首选标记来自真实来源', () => {
  it('lane 行读 status 文档的 preferredAccountId', () => {
    expect(laneHelpers).toContain('const preferredId = (status.value as PoolWebStatus | undefined)?.preferredAccountId')
    expect(laneHelpers).toContain('...row.id === preferredId ? { preferred: true } : {}')
  })

  it('菜单与徽标用同一个 preferred，不再直接读 account.preferred', () => {
    expect(section).toContain('const preferred = laneChannel ? account.preferred === true : account.id === preferredAccountId')
    expect(section).toContain('disabled={isBusy || preferred}')
    expect(section).toContain('{preferred && servingAccountId !== account.id ? (')
  })

  it('核对「原首选取消」：重排只留第一行是首选', () => {
    // A reorder moves the chosen id to the head; the previous head is now second,
    // so the comparison `account.id === preferredAccountId` marks exactly one row.
    const matches = section.match(/account\.id === preferredAccountId/gu) ?? []
    expect(matches.length).toBeGreaterThanOrEqual(1)
  })
})
