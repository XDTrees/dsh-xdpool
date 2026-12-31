/**
 * #277：DSH_XDPOOL_CHANNEL_USAGE 必须有真实消费者（B4-12）。
 *
 * B2 测试口径：9 个策略用例直接 import `vendor/channel-pack/src/account-pool.ts` 导出的
 * 真实排序/策略函数；`getAvailableAccount` 接入测试用真实 TS `AccountPool.prototype.getAvailableAccount`
 * 做行为验证（round-robin 轮换、排除跳过、sticky 粘住与记录）+ 源码环境变量键核对。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ProviderAccountEntry } from '../vendor/channel-pack/src/types.ts'
import {
  AccountPool,
  orderXdpoolCandidates,
  noteXdpoolChannelUsagePick,
  resetXdpoolChannelUsageState,
  xdpoolCandidateExpiry,
  xdpoolChannelUsageStrategy,
} from '../vendor/channel-pack/src/account-pool.ts'

const root = join(import.meta.dirname, '..')
const helpers = {
  xdpoolChannelUsageStrategy,
  xdpoolCandidateExpiry,
  orderXdpoolCandidates: <T extends { id: string; expiresAt?: unknown; expires_at?: unknown }>(provider: string, candidates: T[]) =>
    orderXdpoolCandidates(provider, candidates),
  noteXdpoolChannelUsagePick,
  resetXdpoolChannelUsageState,
}

const A = { id: 'a' }
const B = { id: 'b' }
const C = { id: 'c' }
const ids = (rows: Array<{ id: string }>) => rows.map(row => row.id).join(',')

afterEach(() => {
  delete process.env.DSH_XDPOOL_CHANNEL_USAGE
  delete process.env.DSH_XDPOOL_CHANNEL_USAGE_POOL
  helpers.resetXdpoolChannelUsageState()
  vi.restoreAllMocks()
})

describe('#277 五种策略的真实消费逻辑（直测 TS）', () => {
  it('未设置/priority：保持池存储顺序', () => {
    expect(helpers.xdpoolChannelUsageStrategy('trae')).toBe('priority')
    expect(ids(helpers.orderXdpoolCandidates('trae', [A, B, C]))).toBe('a,b,c')
    process.env.DSH_XDPOOL_CHANNEL_USAGE = JSON.stringify({ trae: 'priority' })
    expect(ids(helpers.orderXdpoolCandidates('trae', [A, B, C]))).toBe('a,b,c')
  })

  it('缺失 override 时继承 DSH_XDPOOL_CHANNEL_USAGE_POOL；有 override 则覆盖它', () => {
    process.env.DSH_XDPOOL_CHANNEL_USAGE_POOL = 'round-robin'
    expect(helpers.xdpoolChannelUsageStrategy('trae')).toBe('round-robin')
    expect(ids(helpers.orderXdpoolCandidates('trae', [A, B, C]))).toBe('a,b,c')
    expect(ids(helpers.orderXdpoolCandidates('trae', [A, B, C]))).toBe('b,c,a')
    process.env.DSH_XDPOOL_CHANNEL_USAGE = JSON.stringify({ trae: 'priority' })
    expect(helpers.xdpoolChannelUsageStrategy('trae')).toBe('priority')
    // 未配置 override 的其他渠道仍继承池默认
    expect(helpers.xdpoolChannelUsageStrategy('codearts')).toBe('round-robin')
  })

  it('round-robin：同一渠道连续请求依次轮换起点 a→b→c→a', () => {
    process.env.DSH_XDPOOL_CHANNEL_USAGE = JSON.stringify({ trae: 'round-robin' })
    expect(ids(helpers.orderXdpoolCandidates('trae', [A, B, C]))).toBe('a,b,c')
    expect(ids(helpers.orderXdpoolCandidates('trae', [A, B, C]))).toBe('b,c,a')
    expect(ids(helpers.orderXdpoolCandidates('trae', [A, B, C]))).toBe('c,a,b')
    expect(ids(helpers.orderXdpoolCandidates('trae', [A, B, C]))).toBe('a,b,c')
  })

  it('每渠道独立：trae 轮换不影响未配置的 codearts', () => {
    process.env.DSH_XDPOOL_CHANNEL_USAGE = JSON.stringify({ trae: 'round-robin' })
    expect(ids(helpers.orderXdpoolCandidates('trae', [A, B, C]))).toBe('a,b,c')
    expect(ids(helpers.orderXdpoolCandidates('trae', [A, B, C]))).toBe('b,c,a')
    expect(ids(helpers.orderXdpoolCandidates('codearts', [A, B, C]))).toBe('a,b,c')
    expect(ids(helpers.orderXdpoolCandidates('codearts', [A, B, C]))).toBe('a,b,c')
  })

  it('balanced：Fisher-Yates 随机洗牌，结果是原集合的排列而非固定顺序', () => {
    process.env.DSH_XDPOOL_CHANNEL_USAGE = JSON.stringify({ loomy: 'balanced' })
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const first = helpers.orderXdpoolCandidates('loomy', [A, B, C])
    expect(first.map(row => row.id).sort().join(',')).toBe('a,b,c')
    expect(ids(first)).toBe('b,c,a')
    expect([A, B, C].map(row => row.id).join(',')).toBe('a,b,c')
  })

  it('sticky：同一账号持续优先；失败被排除后粘到替代账号并保持', () => {
    process.env.DSH_XDPOOL_CHANNEL_USAGE = JSON.stringify({ trae: 'sticky' })
    expect(ids(helpers.orderXdpoolCandidates('trae', [A, B, C]))).toBe('a,b,c')
    helpers.noteXdpoolChannelUsagePick('trae', 'a')
    expect(ids(helpers.orderXdpoolCandidates('trae', [A, B, C]))).toBe('a,b,c')
    // a 失败被排除：只剩 b,c，选中 b 并粘住。
    expect(ids(helpers.orderXdpoolCandidates('trae', [B, C]))).toBe('b,c')
    helpers.noteXdpoolChannelUsagePick('trae', 'b')
    // a 恢复后不抢回；sticky 继续 b 开头。
    expect(ids(helpers.orderXdpoolCandidates('trae', [A, B, C]))).toBe('b,c,a')
  })

  it('expiry：读取 pack 真实毫秒 entry.expiresAt，最快到期优先，未知排最后保持相对顺序', () => {
    process.env.DSH_XDPOOL_CHANNEL_USAGE = JSON.stringify({ codearts: 'expiry' })
    const base = 1_800_000_000_000
    const rows = [
      { id: 'unknown-1' },
      { id: 'late', expiresAt: base + 2_000_000 },
      { id: 'soon-string', expires_at: String(base + 1_000_000) },
      { id: 'unknown-2', expiresAt: 0 },
      { id: 'soonest', expiresAt: base + 500_000 },
    ]
    expect(ids(helpers.orderXdpoolCandidates('codearts', rows))).toBe('soonest,soon-string,late,unknown-1,unknown-2')
    expect(helpers.xdpoolCandidateExpiry({ expiresAt: 'abc' })).toBe(Infinity)
    expect(helpers.xdpoolCandidateExpiry({ expiresAt: base + 500_000 })).toBe(base + 500_000)
    expect(helpers.xdpoolCandidateExpiry({ expiresAt: 0 })).toBe(Infinity)
  })

  it('非法环境变量/未知策略/非对象 JSON 安全回退 priority', () => {
    for (const raw of ['not-json', '[]', 'null', '"x"', JSON.stringify({ trae: 'nonsense' }), JSON.stringify({ trae: 42 })]) {
      process.env.DSH_XDPOOL_CHANNEL_USAGE = raw
      expect(helpers.xdpoolChannelUsageStrategy('trae'), raw).toBe('priority')
      expect(ids(helpers.orderXdpoolCandidates('trae', [A, B, C])), raw).toBe('a,b,c')
    }
  })

  it('单账号/空列表不受策略影响', () => {
    process.env.DSH_XDPOOL_CHANNEL_USAGE = JSON.stringify({ trae: 'round-robin' })
    expect(ids(helpers.orderXdpoolCandidates('trae', [A]))).toBe('a')
    expect(helpers.orderXdpoolCandidates('trae', [])).toEqual([])
  })
})

describe('#277 getAvailableAccount 已接入策略消费（真实 TS 方法行为 + 键名核对）', () => {
  function makePoolForGetAvailable() {
    const rows = ['a', 'b', 'c'].map(id => ({
      id,
      provider: 'trae',
      nickname: id,
      enabled: true,
      credentialRef: `TRAE_ACCOUNT_${id.toUpperCase()}`,
      createdAt: 1,
      refreshable: true,
    })) as ProviderAccountEntry[]
    const creds = new Map(rows.map(r => [r.credentialRef, JSON.stringify({ access_token: `tok-${r.id}`, uid: `uid-${r.id}` })]))
    const pool = Object.assign(Object.create(AccountPool.prototype), {
      cache: rows,
      loaded: true,
      orphanCache: [],
      ctx: {
        credentials: {
          async resolve(ref: unknown) {
            const value = creds.get(String(ref))
            return value === undefined ? undefined : { value }
          },
        },
        logger: { warn() {} },
      },
    }) as AccountPool
    return {
      pick: async (exclude?: ReadonlySet<string>) => {
        const r = await pool.getAvailableAccount('trae', '', exclude)
        return r?.entry.id ?? null
      },
    }
  }

  it('候选排序在 getAvailableAccount 中真实生效：round-robin 轮换、排除跳过并推进游标', async () => {
    process.env.DSH_XDPOOL_CHANNEL_USAGE = JSON.stringify({ trae: 'round-robin' })
    const harness = makePoolForGetAvailable()
    expect(await harness.pick()).toBe('a')
    expect(await harness.pick(new Set(['a']))).toBe('b')
    expect(await harness.pick()).toBe('c')
    resetXdpoolChannelUsageState()
    expect(await harness.pick()).toBe('a')
    expect(await harness.pick(new Set(['b']))).toBe('c')
  })

  it('sticky 在 getAvailableAccount 成功选号时被记录：a 失败后切到 b 并持续粘住 b', async () => {
    process.env.DSH_XDPOOL_CHANNEL_USAGE = JSON.stringify({ trae: 'sticky' })
    const harness = makePoolForGetAvailable()
    expect(await harness.pick()).toBe('a')
    expect(await harness.pick(new Set(['a']))).toBe('b')
    // a 恢复（不再 exclude）也不抢回，因为上一次成功选号 b 已被记录为 sticky
    expect(await harness.pick()).toBe('b')
  })

  it('TS 源码带 [xdpool-migrated: channel-usage-277] 且读取 DSH_XDPOOL_CHANNEL_USAGE / _POOL，五种策略与 host 一致', () => {
    const host = readFileSync(join(root, 'src', 'channel-usage.ts'), 'utf8')
    const tsSource = readFileSync(join(root, 'vendor', 'channel-pack', 'src', 'account-pool.ts'), 'utf8')
    expect(tsSource).toContain('// [xdpool-migrated: channel-usage-277]')
    expect(tsSource).toContain('process.env.DSH_XDPOOL_CHANNEL_USAGE')
    expect(tsSource).toContain('process.env.DSH_XDPOOL_CHANNEL_USAGE_POOL')
    for (const name of ['priority', 'round-robin', 'balanced', 'sticky', 'expiry']) {
      expect(host).toContain(`'${name}'`)
      expect(tsSource).toContain(`'${name}'`)
    }
  })
})
