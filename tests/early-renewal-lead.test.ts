/**
 * 提前续期的提前量（移植自 dsh-workbuddy-account 的「自动延期」）。
 *
 * 原来的口径是「固定提前五分钟续」。问题是池子按需取号：一个不常被抽到的账号
 * 可以几小时不发请求，等它被抽到时 token 早就过期了，请求先撞一次 401 — 而
 * 401 在账单侧会被读成「登录态被拒」，把账号标死 30 分钟。
 *
 * 新口径：剩余寿命的 1/4，封顶五天，下限仍是原来的固定提前量。
 */

import { describe, expect, it } from 'vitest'
import { RENEWAL_LEAD_CAP_MS, renewalLeadMs } from '../src/accounts.ts'

const MIN = 60 * 1000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const FLOOR = 5 * MIN
const NOW = 1_800_000_000_000

describe('renewalLeadMs', () => {
  it('到期时间未知时退回固定提前量（调用方仍会探测一次）', () => {
    expect(renewalLeadMs({ expiresAtMs: 0, lastRefreshAtMs: NOW - HOUR }, NOW, FLOOR)).toBe(FLOOR)
    expect(renewalLeadMs({ expiresAtMs: -1 }, NOW, FLOOR)).toBe(FLOOR)
  })

  it('没写下发时刻时按剩余时间推算，且不会低于下限', () => {
    // 剩 10 分钟：1/4 = 2.5 分钟 < 5 分钟下限
    expect(renewalLeadMs({ expiresAtMs: NOW + 10 * MIN }, NOW, FLOOR)).toBe(FLOOR)
    // 剩 1 小时：1/4 = 15 分钟
    expect(renewalLeadMs({ expiresAtMs: NOW + HOUR }, NOW, FLOOR)).toBe(15 * MIN)
  })

  it('有下发时刻时按真实寿命的四分之一算', () => {
    // 寿命 30 天，剩 20 天：1/4 寿命 = 7.5 天 → 封顶 5 天
    const thirtyDays = { expiresAtMs: NOW + 20 * DAY, lastRefreshAtMs: NOW + 20 * DAY - 30 * DAY }
    expect(renewalLeadMs(thirtyDays, NOW, FLOOR)).toBe(RENEWAL_LEAD_CAP_MS)
    expect(RENEWAL_LEAD_CAP_MS).toBe(5 * DAY)

    // 寿命 8 小时：1/4 = 2 小时
    expect(renewalLeadMs({ expiresAtMs: NOW + 6 * HOUR, lastRefreshAtMs: NOW - 2 * HOUR }, NOW, FLOOR))
      .toBe(2 * HOUR)

    // 寿命 12 分钟：1/4 = 3 分钟 → 下限 5 分钟
    expect(renewalLeadMs({ expiresAtMs: NOW + 6 * MIN, lastRefreshAtMs: NOW - 6 * MIN }, NOW, FLOOR))
      .toBe(FLOOR)
  })

  it('寿命已经算不出来（下发时刻晚于到期）时退回下限', () => {
    expect(renewalLeadMs({ expiresAtMs: NOW + MIN, lastRefreshAtMs: NOW + 2 * MIN }, NOW, FLOOR)).toBe(FLOOR)
  })

  it('五天封顶覆盖超长寿命', () => {
    // 寿命 200 天：1/4 = 50 天 → 5 天
    expect(renewalLeadMs({ expiresAtMs: NOW + 100 * DAY, lastRefreshAtMs: NOW - 100 * DAY }, NOW, FLOOR))
      .toBe(RENEWAL_LEAD_CAP_MS)
  })
})
