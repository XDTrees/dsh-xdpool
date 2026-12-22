import { describe, expect, it } from 'vitest'
import { claimTargetsOf, summarizeClaimRun } from '../src/client/claim-all.ts'

const OWN = { astudio: '/astudio/checkin' }

/** 名册里没有任何一条 lane（旧的调用口径）。 */
const NO_LANE = (): undefined => undefined

/** 与 `laneRegionOf` 同口径的最小子集：只有两条 WorkBuddy lane。 */
const LANES = (provider: string): string | undefined =>
  provider === 'buddy' ? 'cn' : provider === 'workbuddy' ? 'global' : undefined

function entry(id: string, claim: boolean, accounts = 1): {
  channel: { id: string; name: string; credits: { claim: boolean } }
  accounts: readonly unknown[]
} {
  return {
    channel: { id, name: id.toUpperCase(), credits: { claim } },
    accounts: Array.from({ length: accounts }, (_, index) => ({ id: `${id}-${String(index)}` })),
  }
}

describe('claimTargetsOf', () => {
  it('skips channels with no account', () => {
    expect(claimTargetsOf([entry('codearts', true, 0)], OWN, NO_LANE)).toEqual([])
  })

  it('claims pack channels that declare a daily claim', () => {
    expect(claimTargetsOf([entry('codearts', true)], OWN, NO_LANE)).toEqual([
      { provider: 'codearts', name: 'CODEARTS', kind: 'pack' },
    ])
  })

  it('leaves status-only channels alone (WorkBuddy international has no check-in)', () => {
    expect(claimTargetsOf([entry('workbuddy', false)], OWN, LANES)).toEqual([])
  })

  it('sends an own-route channel to its own route, never to the pack', () => {
    expect(claimTargetsOf([entry('astudio', true)], OWN, NO_LANE)).toEqual([
      { provider: 'astudio', name: 'ASTUDIO', kind: 'own' },
    ])
  })

  it('includes Doubao even though its roster entry has no claim flag', () => {
    expect(claimTargetsOf([entry('doubao', false)], OWN, NO_LANE)).toEqual([
      { provider: 'doubao', name: 'DOUBAO', kind: 'doubao' },
    ])
  })

  it('includes ZCode, which the pack excludes from its scheduled pass', () => {
    expect(claimTargetsOf([entry('zcode', true)], OWN, NO_LANE)).toEqual([
      { provider: 'zcode', name: 'ZCODE', kind: 'pack' },
    ])
  })

  /*
   * #326 残留：buddy 的名册声明了 `credits.claim`，没有 lane 守卫时它被归成
   * `kind: 'pack'`，整条 lane 发给 pack 的 `credits.claimAll`（对 buddy 答
   * "unsupported provider"）。它必须改走插件自己的签到入口。
   */
  it('sends the buddy lane to the plugin check-in, never to the pack', () => {
    expect(claimTargetsOf([entry('buddy', true)], OWN, LANES)).toEqual([
      { provider: 'buddy', name: 'BUDDY', kind: 'lane' },
    ])
  })

  it('keeps the status-only lane out even when the predicate knows both lanes', () => {
    expect(claimTargetsOf([entry('buddy', true), entry('workbuddy', false)], OWN, LANES)).toEqual([
      { provider: 'buddy', name: 'BUDDY', kind: 'lane' },
    ])
  })

  it('does not treat a lane whose roster declares no claim as claimable', () => {
    expect(claimTargetsOf([entry('buddy', false)], OWN, LANES)).toEqual([])
  })
})

describe('summarizeClaimRun', () => {
  it('sums counts and keeps one failure per channel', () => {
    expect(summarizeClaimRun([
      { name: 'CodeArts', claimed: 2, alreadyClaimed: 1, failed: 0, credit: 200 },
      { name: 'ZCode', claimed: 0, alreadyClaimed: 0, failed: 1, credit: 0, error: '需要验证码' },
      { name: '豆包', claimed: 1, alreadyClaimed: 0, failed: 0, credit: 5 },
    ])).toEqual({
      channels: 3,
      claimed: 3,
      alreadyClaimed: 1,
      failed: 1,
      failures: [{ name: 'ZCode', error: '需要验证码' }],
    })
  })

  it('reports a failed count even when the channel gave no reason', () => {
    expect(summarizeClaimRun([
      { name: 'Trae', claimed: 0, alreadyClaimed: 0, failed: 2, credit: 0 },
    ]).failures).toEqual([{ name: 'Trae', error: '2' }])
  })
})
