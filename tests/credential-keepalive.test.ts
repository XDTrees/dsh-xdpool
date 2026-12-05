/**
 * 凭据保活（阶段 A2-4）：提前量、错峰、指数退避。
 */
import { describe, expect, it } from 'vitest'
import {
  backoffMs, CredentialKeepalive, DEFAULT_MAX_BACKOFF_MS, isDue, planRenewals,
} from '../src/credential-keepalive.ts'

const NOW = 1_700_000_000_000

describe('isDue', () => {
  it('到期前 5 分钟内才续，未知到期时间视为该续', () => {
    expect(isDue({ id: 'a', expiresAtMs: NOW + 10 * 60_000 }, NOW)).toBe(false)
    expect(isDue({ id: 'b', expiresAtMs: NOW + 2 * 60_000 }, NOW)).toBe(true)
    expect(isDue({ id: 'c' }, NOW)).toBe(true)
  })
})

describe('backoffMs', () => {
  it('1→2→4 分钟，封顶 30 分钟', () => {
    expect(backoffMs(0)).toBe(0)
    expect(backoffMs(1)).toBe(60_000)
    expect(backoffMs(2)).toBe(120_000)
    expect(backoffMs(3)).toBe(240_000)
    expect(backoffMs(20)).toBe(DEFAULT_MAX_BACKOFF_MS)
  })
})

describe('planRenewals', () => {
  it('最早到期的先续，并受每小时额度限制', () => {
    const entries = [
      { id: 'late', expiresAtMs: NOW + 60_000 },
      { id: 'soon', expiresAtMs: NOW + 10_000 },
      { id: 'fresh', expiresAtMs: NOW + 3600_000 },
    ]
    const plan = planRenewals(entries, NOW, new Map(), new Map(), { maxPerHour: 2 })
    expect(plan.map(e => e.id)).toEqual(['soon', 'late'])
  })

  it('退避期内的条目本轮跳过', () => {
    const entries = [{ id: 'a', expiresAtMs: 0 }]
    const retryAt = new Map([['a', NOW + 5 * 60_000]])
    expect(planRenewals(entries, NOW, new Map(), retryAt)).toEqual([])
  })
})

describe('CredentialKeepalive.tick', () => {
  it('失败进入退避，退避期内不再重试', async () => {
    let calls = 0
    const svc = new CredentialKeepalive({
      entries: () => [{ id: 'acc', expiresAtMs: NOW }],
      renew: async () => { calls += 1; throw new Error('upstream 401') },
      now: () => NOW,
    })
    expect((await svc.tick()).failed).toEqual(['acc'])
    expect(calls).toBe(1)
    // 立刻再 tick，仍在退避期内，不再调用 renew
    expect((await svc.tick()).renewed).toEqual([])
    expect(calls).toBe(1)
  })

  it('成功后不再重试（到期时间由调用方更新）', async () => {
    let calls = 0
    const svc = new CredentialKeepalive({
      entries: () => [{ id: 'acc', expiresAtMs: 0 }], // 未知到期时间，永远该续
      renew: async () => { calls += 1; return NOW + 3600_000 },
      now: () => NOW,
    })
    expect((await svc.tick()).renewed).toEqual(['acc'])
    expect(calls).toBe(1)
  })
})
