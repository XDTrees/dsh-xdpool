import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { singlePreferredId } from '../src/client/pool-health.ts'
import { summarizePoolCredits } from '../src/client/pool-health.ts'

/**
 * D：额度摘要弹窗里「本渠道账号」的「切换」。
 *
 * 与 C 是同一个业务误用、同一条根因：非 WorkBuddy 渠道也把 pack 账号 id 发去
 * `/dsh-xdpool/accounts/preferred`，被白名单拒掉。区别只在反馈：这里只有一句
 * 通用的「固定失败，请重试」，看不到原因，也看不出账号其实没变。
 *
 * 修复后：pack 渠道走 `account.reorder`；WorkBuddy 仍然走自己的会话 pin / pool
 * pin；失败把上游原因写在列表头上，成功后才把该号画成当前项。
 */

const dot = readFileSync(new URL('../src/client/CreditDot.tsx', import.meta.url), 'utf8')

/** The switch handler, from its declaration to the free-recovery helper below it. */
function switchBody(): string {
  const start = dot.indexOf('const switchChannelAccount = useCallback')
  expect(start).toBeGreaterThan(-1)
  const end = dot.indexOf('const switchToFreeAccount', start)
  expect(end).toBeGreaterThan(start)
  return dot.slice(start, end)
}

describe('D/1 pack 渠道的「切换」是重排，不是 pin', () => {
  it('非 WorkBuddy 分支调用 account.reorder，且覆盖全部账号 id', () => {
    expect(switchBody()).toContain("callPack('account.reorder', { provider: laneId, orderedIds })")
    expect(switchBody()).toContain('const orderedIds = [accountId, ...lane.accountItems.map(item => item.id).filter(id => id !== accountId)]')
  })

  it('WorkBuddy 仍然先用会话 pin，无会话时用 pool pin', () => {
    const body = switchBody()
    expect(body).toContain('await changePin(nextPin)')
    expect(body).toContain('fetch(POOL_ACCOUNT_PREFER_PATH')
  })

  it('被拒绝时抛出上游原因，而不是只 set 一个布尔', () => {
    expect(switchBody()).toContain("throw new Error(envelope.error?.message ?? '渠道拒绝调整账号顺序')")
    expect(switchBody()).toContain('setSwitchError(cause instanceof Error ? cause.message : String(cause))')
  })
})

describe('D/2 弹窗里的状态与反馈', () => {
  it('失败原因显示在列表头，不是假装切换成功', () => {
    expect(dot).toContain('const [switchError, setSwitchError] = useState<string | undefined>(undefined)')
    expect(dot).toContain('切换失败：${switchError}')
    expect(dot).toContain('role="alert"')
  })

  it('成功后把切过去的号画成当前项（写在持久化成功之后）', () => {
    const body = switchBody()
    // setSwitchedAccountId runs only after the reorder/pin resolved ok.
    expect(body).toContain('setSwitchedAccountId(accountId)')
    expect(dot).toContain('const isAcctPreferred = !isWorkBuddy && preferredId !== undefined && acct.id === preferredId')
    expect(dot).toContain('const isActive = isAcctPinned || isAcctServing || isAcctPreferred')
  })

  it('快照缺 preferred 标记时按顺序补：第一个启用账号就是首选', () => {
    expect(dot).toContain('const preferredId = singlePreferredId(rawAccounts)')
  })
})

/**
 * 二轮回归：详情页设首选后，弹窗里两张卡同时高亮「首选」。
 *
 * 数据里可能同时存在两个信号——快照残留的 preferred 标记，和数组顺序兜底——
 * 两边各标一次就是两张卡都写「首选」。渲染侧还可能叠加上一次「切换」的
 * switchedAccountId。两个口径都必须收敛到同一个 id。
 */
describe('D/3 同一渠道有且只有一个首选', () => {
  it('两个输入都带 preferred 时只保留一个（显式标记优先）', () => {
    expect(singlePreferredId([
      { id: 'trae-130', preferred: true },
      { id: 'trae-191', preferred: true },
    ])).toBe('trae-130')
  })

  it('没有显式标记时按顺序补第一个启用账号', () => {
    expect(singlePreferredId([{ id: 'trae-off', enabled: false }, { id: 'trae-130' }, { id: 'trae-191' }]))
      .toBe('trae-130')
  })

  it('一条都没有时不会凭空标一个', () => {
    expect(singlePreferredId([{ id: 'trae-off', enabled: false }])).toBeUndefined()
  })
})

describe('D/4 渲染只凭一个 preferredId 高亮', () => {
  it('先合成唯一 id，再只比较一次，不再两路 OR', () => {
    expect(dot).toContain('const preferredId = singlePreferredId(rawAccounts)')
    expect(dot).toContain('const preferredId = switchedIsFresh ? switchedAccountId : lanePreferredId')
    expect(dot).toContain('const isAcctPreferred = !isWorkBuddy && preferredId !== undefined && acct.id === preferredId')
    // The old two-source OR must be gone, or two rows can match at once.
    expect(dot).not.toContain('(acct.preferred === true || switchedAccountId === acct.id)')
  })

  it('外部改了首选就清掉本地 switched 残留', () => {
    expect(dot).toContain('switchedBasePreferredIdRef.current')
    expect(dot).toContain('if (nowPreferred !== undefined && nowPreferred !== switchedBasePreferredIdRef.current)')
    expect(dot).toContain('setSwitchedAccountId(undefined)')
  })
})

/**
 * 三轮回归：详情页显示「临期 4701.97 / 永久 0」，弹窗却显示「临期 — / 永久 4702」。
 *
 * 详情页的 `summarizePoolCredits` 有一条兜底：账号没有带日期的积分包时，把整笔
 * 余额挂到账号自己的到期时间上。弹窗的 `accountItemsFromPack` 只认 packages，
 * 而且快照里的 `expiresAt` 在读回来时就被丢掉了，于是同一笔钱在弹窗全变永久。
 */
describe('D/5 临期/永久口径与详情页一致', () => {
  const expiresAt = Date.UTC(2026, 11, 20, 0, 0, 0)
  // Fix the clock inside this block instead of letting the fixture age out.
  // The expiry itself stays immutable; only "now" is pinned before it.
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(expiresAt - 60_000)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('没有带日期的包时按账号到期时间归为临期（与详情页同一条规则）', () => {
    const summary = summarizePoolCredits([{
      id: 'trae-1',
      name: 'n',
      total: 4701.97,
      packages: [],
      expiresAt,
    }])
    expect(summary.accounts[0]?.expiring).toBe(4701.97)
    expect(summary.accounts[0]?.permanent).toBe(0)
    expect(summary.accounts[0]?.nearestExpiry?.at).toBe(expiresAt)
  })

  it('有带日期的包时按包日期归类，不被账号到期时间重复计入', () => {
    const summary = summarizePoolCredits([{
      id: 'trae-1',
      name: 'n',
      total: 100,
      packages: [{ amount: 100, expiresAt }],
      expiresAt,
    }])
    expect(summary.accounts[0]?.expiring).toBe(100)
    expect(summary.accounts[0]?.permanent).toBe(0)
  })

  it('到期边界及之后不再计入临期，过期语义不变', () => {
    vi.setSystemTime(expiresAt)
    const atBoundary = summarizePoolCredits([{
      id: 'trae-1',
      name: 'n',
      total: 100,
      packages: [{ amount: 100, expiresAt }],
      expiresAt,
    }])
    expect(atBoundary.accounts[0]?.expiring).toBe(0)
    expect(atBoundary.accounts[0]?.nearestExpiry).toBeNull()

    vi.setSystemTime(expiresAt + 60_000)
    const afterExpiry = summarizePoolCredits([{
      id: 'trae-1',
      name: 'n',
      total: 100,
      packages: [{ amount: 100, expiresAt }],
      expiresAt,
    }])
    expect(afterExpiry.accounts[0]?.expiring).toBe(0)
    expect(afterExpiry.accounts[0]?.nearestExpiry).toBeNull()
  })

  it('弹窗用同一函数、并保留账号 expiresAt 穿过快照与实时重读', () => {
    expect(dot).toContain('summarizePoolCredits([{')
    expect(dot).toContain('expiresAt: acc?.expiresAt,')
    expect(dot).toContain('expiresAt?: unknown')
    expect(dot).toContain("typeof row.expiresAt === 'number' && Number.isFinite(row.expiresAt)")
    expect(dot).toContain('expiresAt: item.expiresAt,')
  })
})
