import { describe, expect, it } from 'vitest'
import { claimTargetsOf, summarizeClaimRun } from '../src/client/claim-all.ts'

const OWN = { astudio: '/astudio/checkin' }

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
    expect(claimTargetsOf([entry('codearts', true, 0)], OWN)).toEqual([])
  })

  it('claims pack channels that declare a daily claim', () => {
    expect(claimTargetsOf([entry('codearts', true)], OWN)).toEqual([
      { provider: 'codearts', name: 'CODEARTS', kind: 'pack' },
    ])
  })

  it('leaves status-only channels alone (WorkBuddy international has no check-in)', () => {
    expect(claimTargetsOf([entry('workbuddy', false)], OWN)).toEqual([])
  })

  it('sends an own-route channel to its own route, never to the pack', () => {
    expect(claimTargetsOf([entry('astudio', true)], OWN)).toEqual([
      { provider: 'astudio', name: 'ASTUDIO', kind: 'own' },
    ])
  })

  it('includes Doubao even though its roster entry has no claim flag', () => {
    expect(claimTargetsOf([entry('doubao', false)], OWN)).toEqual([
      { provider: 'doubao', name: 'DOUBAO', kind: 'doubao' },
    ])
  })

  it('includes ZCode, which the pack excludes from its scheduled pass', () => {
    expect(claimTargetsOf([entry('zcode', true)], OWN)).toEqual([
      { provider: 'zcode', name: 'ZCODE', kind: 'pack' },
    ])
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
