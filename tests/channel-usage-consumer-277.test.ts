/**
 * #277：DSH_XDPOOL_CHANNEL_USAGE 必须有真实消费者。
 * 从 pack.js 切出 [xdpool-local] issue #277 的纯函数真实执行，验证五种策略。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'

const pack = readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')

function sliceBetween(startMarker: string, endMarker: string): string {
  const start = pack.indexOf(startMarker)
  if (start < 0) throw new Error(`missing start ${startMarker}`)
  if (pack.indexOf(startMarker, start + startMarker.length) !== -1) throw new Error(`start not unique ${startMarker}`)
  const end = pack.indexOf(endMarker, start + startMarker.length)
  if (end < 0) throw new Error(`missing end ${endMarker}`)
  return pack.slice(start, end)
}

const helpers = new Function(
  `${sliceBetween('// [xdpool-local] issue #277:', 'var AccountPool = class')}
   return {
     xdpoolChannelUsageStrategy, xdpoolCandidateExpiry, orderXdpoolCandidates,
     noteXdpoolChannelUsagePick, resetXdpoolChannelUsageState,
   };`,
)() as {
  xdpoolChannelUsageStrategy: (provider: string) => string
  xdpoolCandidateExpiry: (entry: unknown) => number
  orderXdpoolCandidates: <T extends { id: string; expiresAt?: unknown; expires_at?: unknown }>(provider: string, candidates: T[]) => T[]
  noteXdpoolChannelUsagePick: (provider: string, accountId: string) => void
  resetXdpoolChannelUsageState: () => void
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

describe('#277 五种策略的真实消费逻辑', () => {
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

describe('#277 getAvailableAccount 已接入策略消费', () => {
  const method = pack.slice(pack.indexOf('  async getAvailableAccount(provider, modelId, excludeAccountIds) {'), pack.indexOf('  /**', pack.indexOf('  async getAvailableAccount(provider, modelId, excludeAccountIds) {') + 10))
  it('候选过滤后先排序，再按排序结果解析凭据并在成功时记录 sticky 选择', () => {
    expect(method).toContain('const xdpoolPoolOrder = this.readAccounts().filter((a) => a.provider === provider).map((a) => a.id)')
    expect(method).toContain('const orderedCandidates = orderXdpoolCandidates(provider, candidates, xdpoolPoolOrder)')
    expect(method).toContain('for (const entry of orderedCandidates)')
    expect(method).toContain('noteXdpoolChannelUsagePick(provider, entry.id)')
    expect(method.indexOf('orderXdpoolCandidates')).toBeLessThan(method.indexOf('for (const entry of orderedCandidates)'))
  })

  it('设置里的五种策略字符串与 src/channel-usage.ts 的发布值一致', () => {
    const host = readFileSync(new URL('../src/channel-usage.ts', import.meta.url), 'utf8')
    for (const name of ['priority', 'round-robin', 'balanced', 'sticky', 'expiry']) {
      expect(host).toContain(`'${name}'`)
      expect(pack).toContain(`"${name}"`)
    }
    expect(pack).toContain('process.env.DSH_XDPOOL_CHANNEL_USAGE')
    expect(pack).toContain('process.env.DSH_XDPOOL_CHANNEL_USAGE_POOL')
  })
})
