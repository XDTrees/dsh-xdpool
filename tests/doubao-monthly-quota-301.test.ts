/**
 * 豆包月度套餐额度（issue #301）。
 *
 * 线上证据：同一账号 `window_limit_section` 里 `window_type: 4`（套餐 2,142），
 * `incentive_quota_section` 里 `window_type: 3`（赠送 400），App 总额 2,542；
 * 旧映射只认 1/2/3，type=4 被静默丢弃，卡片只剩 400。
 *
 * 这里用纯函数 fixture 覆盖：月度 + 赠送合计、仅赠送对照、未知类型兜底、
 * 过期边界（含恰好到期的一毫秒）。
 */
import { describe, expect, it } from 'vitest'
import {
  collectQuotaWindows,
  findWindow,
  isExpiredWindow,
  millisUntilReset,
  normalizeWindow,
  type DoubaoQuota,
  type QuotaWindow,
  type RawQuotaData,
} from '../src/doubao-quota.ts'

const NOW = 1_800_000_000_000
const FUTURE = NOW + 86_400_000

/** 与卡片 `readDoubaoBalance` 相同的口径：每窗剩余 = total_amount - used_amount。 */
function remainingOf(window: QuotaWindow): number {
  const total = window.totalAmount ?? 0
  const used = window.usedAmount ?? 0
  return Math.max(0, total - used)
}

function quotaWith(windows: QuotaWindow[]): DoubaoQuota {
  return { exhausted: false, windows, fetchedAt: NOW }
}

/** 工单里的脱敏响应形态：套餐 2,142（type=4）+ 赠送 400（type=3）。 */
function monthlyPlusGift(): RawQuotaData {
  return {
    window_limit_section: {
      usage_exhausted: false,
      window_limit_groups: [
        {
          feature_group_name: '套餐',
          window_limits: [
            {
              window_type: 4,
              item_type: 1,
              total_amount: '2,142',
              used_amount: '0',
              used_percent: 0,
              start_time: 0,
              end_time: FUTURE,
            },
          ],
        },
      ],
    },
    incentive_quota_section: {
      usage_exhausted: false,
      window_limit_groups: [
        {
          feature_group_name: '活动赠送额度',
          window_limits: [
            {
              window_type: 3,
              item_type: 0,
              total_amount: '400',
              used_amount: '0',
              used_percent: 0,
              start_time: 0,
              end_time: FUTURE + 8_880,
            },
          ],
        },
      ],
    },
  }
}

describe('#301 window_type=4 月度套餐', () => {
  it('映射为 monthly，保留原始 windowType、标签与金额', () => {
    const window = normalizeWindow(
      { window_type: 4, total_amount: '2,142', used_amount: '0', used_percent: 0, start_time: 0, end_time: FUTURE },
      '套餐',
    )
    expect(window.type).toBe('monthly')
    expect(window.windowType).toBe(4)
    expect(window.label).toBe('套餐')
    expect(window.totalAmount).toBe(2142)
    expect(window.usedAmount).toBe(0)
    expect(window.remainingPercent).toBe(100)
    expect(window.resetsAt).toBe(FUTURE)
    expect(window.startsOnUse).toBe(true)
  })

  it('套餐 2,142 + 赠送 400 = 2,542，两条窗口都在', () => {
    const windows = collectQuotaWindows(monthlyPlusGift(), NOW)
    expect(windows).toHaveLength(2)
    expect(windows.map(window => window.type)).toEqual(['monthly', 'incentive'])
    expect(windows.reduce((sum, window) => sum + remainingOf(window), 0)).toBe(2542)
    const quota = quotaWith(windows)
    expect(findWindow(quota, 'monthly')?.totalAmount).toBe(2142)
    expect(findWindow(quota, 'incentive')?.totalAmount).toBe(400)
  })

  it('已使用部分计入剩余：套餐用了 142 → 剩余 2,000 + 400 = 2,400', () => {
    const data = monthlyPlusGift()
    data.window_limit_section!.window_limit_groups![0]!.window_limits![0]!.used_amount = '142'
    data.window_limit_section!.window_limit_groups![0]!.window_limits![0]!.used_percent = 6.63
    const windows = collectQuotaWindows(data, NOW)
    expect(windows.reduce((sum, window) => sum + remainingOf(window), 0)).toBe(2400)
  })

  it('仅有 type=3 的 1,000 赠送额度：对照不变，仍为一条 1,000', () => {
    const data: RawQuotaData = {
      window_limit_section: { usage_exhausted: false, window_limit_groups: [] },
      incentive_quota_section: {
        usage_exhausted: false,
        window_limit_groups: [
          {
            feature_group_name: '活动赠送额度',
            window_limits: [
              { window_type: 3, total_amount: '1,000', used_amount: '0', used_percent: 0, start_time: 0, end_time: FUTURE },
            ],
          },
        ],
      },
    }
    const windows = collectQuotaWindows(data, NOW)
    expect(windows).toHaveLength(1)
    expect(windows[0]?.type).toBe('incentive')
    expect(remainingOf(windows[0]!)).toBe(1000)
  })

  it('type 1 / 2 的既有映射不变', () => {
    expect(normalizeWindow({ window_type: 1 }).type).toBe('five_hour')
    expect(normalizeWindow({ window_type: 2 }).type).toBe('weekly')
  })
})

describe('#301 未知 window_type 不再静默丢弃', () => {
  it('未知类型保留为 unknown，原始 windowType 与金额不丢', () => {
    const data: RawQuotaData = {
      window_limit_section: {
        window_limit_groups: [
          {
            feature_group_name: '新额度类型',
            window_limits: [
              { window_type: 99, total_amount: '500', used_amount: '20', used_percent: 4, start_time: 0, end_time: FUTURE },
            ],
          },
        ],
      },
    }
    const windows = collectQuotaWindows(data, NOW)
    expect(windows).toHaveLength(1)
    expect(windows[0]?.type).toBe('unknown')
    expect(windows[0]?.windowType).toBe(99)
    expect(windows[0]?.totalAmount).toBe(500)
    expect(windows[0]?.usedAmount).toBe(20)
    expect(remainingOf(windows[0]!)).toBe(480)
  })

  it('缺少 window_type 的窗口同样保留（unknown / windowType 0）', () => {
    const window = normalizeWindow({ total_amount: '88', used_amount: '0' })
    expect(window.type).toBe('unknown')
    expect(window.windowType).toBe(0)
    expect(window.resetUnknown).toBe(true)
    expect(window.startsOnUse).toBe(true)
  })

  it('未知类型与已知类型混排时都保留，顺序按响应', () => {
    const data = monthlyPlusGift()
    data.window_limit_section!.window_limit_groups![0]!.window_limits!.push({
      window_type: 7,
      total_amount: '60',
      used_amount: '0',
      start_time: 0,
      end_time: FUTURE,
    })
    const windows = collectQuotaWindows(data, NOW)
    expect(windows.map(window => window.type)).toEqual(['monthly', 'unknown', 'incentive'])
    expect(windows.reduce((sum, window) => sum + remainingOf(window), 0)).toBe(2602)
  })
})

describe('#301 过期边界', () => {
  const gift = (endTime: number): RawQuotaData => ({
    incentive_quota_section: {
      window_limit_groups: [
        {
          feature_group_name: '活动赠送额度',
          window_limits: [{ window_type: 3, total_amount: '400', used_amount: '0', start_time: 0, end_time: endTime }],
        },
      ],
    },
  })

  it('end_time 恰等于 now：视为已过期，不计入余额', () => {
    expect(collectQuotaWindows(gift(NOW), NOW)).toHaveLength(0)
  })

  it('end_time = now - 1：已过期，不计入余额', () => {
    expect(collectQuotaWindows(gift(NOW - 1), NOW)).toHaveLength(0)
  })

  it('end_time = now + 1：仍在有效期内，保留且倒计时为 1ms', () => {
    const windows = collectQuotaWindows(gift(NOW + 1), NOW)
    expect(windows).toHaveLength(1)
    expect(windows[0]?.resetsAt).toBe(NOW + 1)
    expect(millisUntilReset(windows[0]!, NOW)).toBe(1)
    expect(millisUntilReset(windows[0]!, NOW + 1)).toBe(0)
  })

  it('end_time = 0 表示没有到期时刻（未开始 / 未知），不当作过期', () => {
    const windows = collectQuotaWindows(gift(0), NOW)
    expect(windows).toHaveLength(1)
    expect(windows[0]?.resetUnknown).toBe(true)
    expect(windows[0]?.resetsAt).toBe(0)
    expect(isExpiredWindow(windows[0]!, NOW)).toBe(false)
  })

  it('同一响应里过期窗口被剔除，只累计仍有效的额度', () => {
    const data = monthlyPlusGift()
    // 赠送 400 已过期，套餐 2,142 有效 → 只剩 2,142。
    data.incentive_quota_section!.window_limit_groups![0]!.window_limits![0]!.end_time = NOW
    const windows = collectQuotaWindows(data, NOW)
    expect(windows.map(window => window.type)).toEqual(['monthly'])
    expect(windows.reduce((sum, window) => sum + remainingOf(window), 0)).toBe(2142)
  })

  it('未知类型也遵守过期边界', () => {
    const data: RawQuotaData = {
      window_limit_section: {
        window_limit_groups: [
          {
            window_limits: [{ window_type: 99, total_amount: '500', used_amount: '0', end_time: NOW - 1 }],
          },
        ],
      },
    }
    expect(collectQuotaWindows(data, NOW)).toHaveLength(0)
  })
})
