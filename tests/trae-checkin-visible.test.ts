import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { claimOutcomeFrom } from '../src/client/channel-rpc.ts'
import { creditStatusesFrom } from '../src/client/channel-rpc.ts'
import {
  checkinStateOf,
  claimState,
  localDateKey,
  mergeCreditStatuses,
  supportsCreditStatus,
} from '../src/client/pool-health.ts'

/**
 * A：签到状态必须来自真实数据，并且每个账号都要有一个能点的签到入口。
 *
 * 这条链有两个断点，缺一个用户都只会看到「今日未签」却无从下手：
 *
 *   1. pack 的 `credits.status` 对 TRAE 直接把 `status` 写成 `null`，于是渠道页
 *      永远显示「今日未签」——即使当天真的签到了，也没有任何一行能证明；
 *   2. 渠道页只有「一键全部领取」，账号行上的「今日未签」是一个 span，多号渠道里
 *      既没有可点的入口，失败也归不到具体那一行。
 *
 * 修复口径：状态用 claim 预检里已经存在的 `fetchTraeCheckinStatus` 真值；
 * 单号签到带 `accountId`，结果（成功点数 / 失败原因）落回这一行。
 */

const rpcTs = readFileSync(new URL('../vendor/channel-pack/src/channel-pack-rpc.ts', import.meta.url), 'utf8')
const section = readFileSync(new URL('../src/client/ChannelPoolSection.tsx', import.meta.url), 'utf8')
const locales = readFileSync(new URL('../src/client/locales.ts', import.meta.url), 'utf8')
const roster = readFileSync(new URL('../src/channel-roster.ts', import.meta.url), 'utf8')

/** The TRAE branch of `credits.status`, from its `if` to the branch's closing brace. */
function traeStatusBranch(): string {
  const start = rpcTs.indexOf('if (req.provider === TRAE.id) {')
  expect(start).toBeGreaterThan(-1)
  const end = rpcTs.indexOf('if (req.provider === CLINE.id) {', start)
  expect(end).toBeGreaterThan(start)
  return rpcTs.slice(start, end)
}

describe('A/1 签到状态来自上游真值', () => {
  it('TRAE 的 credits.status 不再写死 status: null', () => {
    const branch = traeStatusBranch()
    expect(branch).not.toContain('status: null')
    // Reuses the exact function the claim precheck already trusts.
    expect(branch).toContain('fetchTraeCheckinStatus(credential, TRAE, fetch)')
    expect(branch).toContain('// [xdpool-migrated: trae-checkin-status-in-credits]')
  })

  it('claimAll 支持只领一个账号（单号按钮的入口）', () => {
    expect(rpcTs).toContain('// [xdpool-migrated: codearts-claim-one-account]')
    expect(rpcTs).toContain("const singleId = typeof req.accountId === 'string'")
    expect(rpcTs).toContain('allAccounts.filter((entry) => entry.id === singleId)')
    // An id that is not in the provider is a refusal, not an empty success.
    expect(rpcTs).toContain('账号不存在')
  })
})

describe('A/2 每个账号都有自己的签到入口与结果', () => {
  it('账号行发的是带 accountId 的 claimAll，而不是整渠道领取', () => {
    expect(section).toContain("callPack('credits.claimAll', { provider, accountId })")
    expect(section).toContain('const claimOne = async (provider: string, accountId: string)')
  })

  it('失败留在这一行，未签与失败不是同一个状态', () => {
    expect(section).toContain('const [checkinFailed, setCheckinFailed]')
    expect(section).toContain('签到失败：${message}')
    expect(section).toContain('今日未签')
    expect(section).toContain("data-tone=\"err\"")
  })

  it('成功后重新读一次 status，徽标与 N/M 不靠猜', () => {
    const start = section.indexOf('const claimOne = async')
    expect(start).toBeGreaterThan(-1)
    const end = section.indexOf('Claim the ONE-OFF rewards', start)
    expect(end).toBeGreaterThan(start)
    const body = section.slice(start, end)
    expect(body).toContain('await runCheckinRefreshChain({')
    expect(body).toContain('refreshCreditStatuses,')
    // Success is only reported from the pack's own outcome kinds.
    expect(body).toContain("outcome.kind === 'claimed'")
    expect(body).toContain("outcome.kind === 'failed'")
  })

  it('locale 里两种语言都能说出「失败」', () => {
    // The row strings are inline Chinese by design; the shared account card keeps
    // its localised sentence, so make sure neither table lost it.
    expect(locales).toContain("'row.checkinError': 'Check-in failed: {message}'")
    expect(locales).toContain("'row.checkinError': '签到失败：{message}'")
  })
})

describe('A/3 per-account outcome 解析', () => {
  const envelope = (outcome: Record<string, unknown>) => ({
    ok: true,
    value: { results: [{ accountId: 'trae-1', nickname: 'n', outcome }] },
  })

  it('claimed 带点数，already-claimed 是一种成功但不是新增', () => {
    expect(claimOutcomeFrom(envelope({ kind: 'claimed', credit: 100 }))).toEqual({
      accountId: 'trae-1',
      kind: 'claimed',
      credit: 100,
    })
    expect(claimOutcomeFrom(envelope({ kind: 'already-claimed', message: '今天已签到' }))?.kind)
      .toBe('already-claimed')
  })

  it('failed 保留上游给的原因', () => {
    expect(claimOutcomeFrom(envelope({ kind: 'failed', code: 9074, message: '签到人数过多' }))).toEqual({
      accountId: 'trae-1',
      kind: 'failed',
      message: '签到人数过多',
    })
  })

  it('被拒绝的回答没有 outcome，调用方据此报错而不是当成功', () => {
    expect(claimOutcomeFrom({ ok: false, error: { message: 'nope' } })).toBeUndefined()
    expect(claimOutcomeFrom({ ok: true, value: { results: [] } })).toBeUndefined()
  })

  it('只返回被点名的那一个账号', () => {
    const two = {
      ok: true,
      value: {
        results: [
          { accountId: 'trae-1', outcome: { kind: 'claimed' } },
          { accountId: 'trae-2', outcome: { kind: 'failed', message: 'x' } },
        ],
      },
    }
    expect(claimOutcomeFrom(two, 'trae-2')?.accountId).toBe('trae-2')
    expect(claimOutcomeFrom(two, 'trae-3')).toBeUndefined()
  })
})

/**
 * 二轮回归：上游签到成功、页面却死锁在「今日未签 / 今日签到 0/N」。
 *
 * 第一轮修好了 pack 的状态读取，但渠道页只在渠道名册声明了
 * `credits.status === true` 时才去问，TRAE 的名册只写了 `claim`，于是前端
 * 从不请求、刷新后也不恢复。另一个死锁是「今天已经签过了」只弹提示就结束：
 * status 回读失败的瞬间，卡片仍停在未签。
 */
describe('A/4 TRAE 的签到态必须真的被读取与同步', () => {
  it('名册声明 status，前端才会去读 credits.status', () => {
    const trae = roster.slice(roster.indexOf("id: 'trae'"), roster.indexOf("id: 'cline'"))
    expect(trae).toContain("credits: {'claim':true,'status':true}")
  })

  it('claimed / already-claimed 都落入已签确认，不靠 status 回读先兜住', () => {
    const body = section.slice(section.indexOf('const claimOne = async'), section.indexOf('Claim the ONE-OFF rewards'))
    expect(body).toContain("outcome.kind === 'claimed' || outcome.kind === 'already-claimed'")
    expect(body).toContain('setCheckinConfirmed')
  })

  it('账号行与顶部 N/M 都吃这一份确认', () => {
    // 顶部统计与行徽标都从同一份三态推导取数（含「未知」）。
    expect(section).toContain('const checkinStates = enabledAccounts.map(account => checkinStateOf({')
    expect(section).toContain("const claimedToday = checkinStates.filter(state => state === 'checked-in').length")
    expect(section).toContain('const checkinState = checkinStateOf({')
    expect(section).toContain("const checkedIn = checkinState === 'checked-in'")
  })

  it('成功后仍会重新读 status（刷新页面后靠它保持一致）', () => {
    const body = section.slice(section.indexOf('const claimOne = async'), section.indexOf('Claim the ONE-OFF rewards'))
    expect(body).toContain('await runCheckinRefreshChain({')
    expect(body).toContain('refreshCreditStatuses,')
  })
})

/**
 * 三轮回归：签到成功、切走/重载后又变回未签。
 *
 * 两个原因叠加：
 *   1. 前端只在渠道声明 `credits.status` 时才查询；宿主返回的渠道文档可能比
 *      名册旧（TRAE 只声明 claim），于是状态从来没被读过；
 *   2. 重新读取时，上游某行 `status: null`（读失败）被当成「未签到」覆盖了
 *      已知的已签状态。
 */
describe('A/5 重新读取状态不得把已签打回未签', () => {
  it('claim 也算“有签到状态可读”', () => {
    expect(supportsCreditStatus({ credits: { claim: true } })).toBe(true)
    expect(supportsCreditStatus({ credits: { status: true } })).toBe(true)
    expect(supportsCreditStatus({ credits: {} })).toBe(false)
    expect(supportsCreditStatus(undefined)).toBe(false)
  })

  it('null 行标记为 unknown，与“上游回答未签到”区分开', () => {
    const nullRow = creditStatusesFrom({
      ok: true,
      value: { accounts: [{ accountId: 'trae-1', nickname: 'n', status: null }] },
    })
    expect(nullRow[0]?.unknown).toBe(true)
    const falseRow = creditStatusesFrom({
      ok: true,
      value: { accounts: [{ accountId: 'trae-1', status: { todayCheckedIn: false } }] },
    })
    expect(falseRow[0]?.unknown).toBeUndefined()
    expect(falseRow[0]?.todayCheckedIn).toBeUndefined()
    // 明确未签同样带本地日期：跨天后才能被判定为过期。
    expect(falseRow[0]?.observedOn).toBe(localDateKey())
  })

  it('读不到时保留上一轮已签，读得到 false 时才覆盖', () => {
    const today = localDateKey()
    const prev = [{ accountId: 'trae-1', todayCheckedIn: true as const, observedOn: today }]
    expect(mergeCreditStatuses(prev, [{ accountId: 'trae-1', unknown: true }])[0]?.todayCheckedIn).toBe(true)
    expect(mergeCreditStatuses(prev, [{ accountId: 'trae-1' }])[0]?.todayCheckedIn).toBeUndefined()
    // 整轮被拒绝（空结果）保留当天可担保的那份。
    expect(mergeCreditStatuses(prev, [])).toEqual(prev)
  })

  it('前端两处判据都走 supportsCreditStatus，并合并结果', () => {
    expect(section).toContain('const wantStatus = supportsCreditStatus(')
    expect(section).toContain('const supports = supportsCreditStatus(')
    expect(section).toContain('const merged = mergeCreditStatuses(entry.statuses, next)')
    // Wave 1 must merge too, or a reload keeps the stale array and drops the read.
    expect(section).toContain('statuses: mergeCreditStatuses(previous?.statuses ?? [], fresh.statuses)')
  })
})

/**
 * Review 要求的真实行为测试：状态推导必须区分「未知」与「未签」，
 * 本地确认必须按自然日失效。
 */
describe('A/6 三态推导与跨天失效（纯函数行为）', () => {
  const today = '2026-12-14'
  const account = { id: 'trae-1' }

  it('status: null 且没有旧记录 → 未知，而不是未签', () => {
    expect(checkinStateOf({
      account,
      status: { accountId: 'trae-1', unknown: true },
      today,
    })).toBe('unknown')
  })

  it('上游明确回答未签到（非 unknown）才算未签', () => {
    expect(checkinStateOf({
      account,
      status: { accountId: 'trae-1', observedOn: today },
      today,
    })).toBe('not-checked-in')
    expect(checkinStateOf({
      account,
      status: { accountId: 'trae-1', todayCheckedIn: true, observedOn: today },
      today,
    }))
      .toBe('checked-in')
  })

  it('昨天的本地确认不跨天：上游未返回已签就不再算今日已签', () => {
    expect(checkinStateOf({
      account,
      status: { accountId: 'trae-1', observedOn: today },
      confirmedDate: '2026-12-13',
      today,
    })).toBe('not-checked-in')
    // 同一天的确认仍然有效。
    expect(checkinStateOf({
      account,
      status: { accountId: 'trae-1', observedOn: today },
      confirmedDate: today,
      today,
    })).toBe('checked-in')
  })

  it('未知状态不被算成待签，也不被算成已签', () => {
    const unknown = claimState({ claimed: 0, enabled: 2, canClaim: true, unknown: 2 })
    expect(unknown).toMatchObject({ tone: 'unknown', claimed: 0, total: 2, left: 0, unknown: 2 })
    const mixed = claimState({ claimed: 1, enabled: 3, canClaim: true, unknown: 1 })
    expect(mixed).toMatchObject({ tone: 'todo', claimed: 1, total: 3, left: 1, unknown: 1 })
  })

  it('localDateKey 使用本地日历（跨午夜按本地日切换）', () => {
    expect(localDateKey(new Date(2026, 11, 13, 23, 59, 59))).toBe('2026-12-13')
    expect(localDateKey(new Date(2026, 11, 14, 0, 0, 1))).toBe('2026-12-14')
  })
})

/**
 * 二轮 review 的边界：缓存里的「昨天已签」不能跨自然日存活，
 * 完全没记录 / 首次读取失败必须是「未知」，而不是「未签」。
 */
describe('A/7 跨天缓存失效与缺失状态（纯函数行为）', () => {
  const account = { id: 'trae-1' }
  const yesterday = '2026-12-13'
  const today = '2026-12-14'

  it('昨天记录的已签遇到今天的 unknown 回读：状态推导为未知，不是已签', () => {
    const merged = mergeCreditStatuses(
      [{ accountId: 'trae-1', todayCheckedIn: true, observedOn: yesterday }],
      [{ accountId: 'trae-1', unknown: true }],
      today,
    )
    expect(merged[0]?.unknown).toBe(true)
    expect(merged[0]?.todayCheckedIn).toBeUndefined()
    expect(checkinStateOf({ account, status: merged[0], today })).toBe('unknown')
    // 直接拿过期行推导也一样，不依赖合并路径。
    expect(checkinStateOf({
      account,
      status: { accountId: 'trae-1', todayCheckedIn: true, observedOn: yesterday },
      today,
    })).toBe('unknown')
  })

  it('完全没有状态记录 / 首次读取失败且无历史：推导为未知，不是未签', () => {
    expect(checkinStateOf({ account, today })).toBe('unknown')
    expect(checkinStateOf({
      account,
      status: { accountId: 'trae-1', nickname: 'n', unknown: true },
      today,
    })).toBe('unknown')
    // 只有「今天观测到的」明确回答（行存在且没有 unknown）才是未签。
    expect(checkinStateOf({
      account,
      status: { accountId: 'trae-1', observedOn: today },
      today,
    })).toBe('not-checked-in')
    // 刷新失败时前端会补一条 unknown 行；结构接线保持。
    expect(section).toContain('const unknownRows = (): readonly ChannelCreditStatus[]')
  })

  it('昨天明确未签遇到今天的 unknown 回读：合并与推导都是未知，不是未签', () => {
    const merged = mergeCreditStatuses(
      [{ accountId: 'trae-1', observedOn: yesterday }],
      [{ accountId: 'trae-1', unknown: true }],
      today,
    )
    expect(merged[0]?.unknown).toBe(true)
    expect(checkinStateOf({ account, status: merged[0], today })).toBe('unknown')
    // 直接拿昨天的明确未签行推导也一样，不依赖合并路径。
    expect(checkinStateOf({
      account,
      status: { accountId: 'trae-1', observedOn: yesterday },
      today,
    })).toBe('unknown')
  })
})
