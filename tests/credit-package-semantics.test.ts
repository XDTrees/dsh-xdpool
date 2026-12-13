import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  balancePackages,
  balancesFrom,
  packageFigures,
  type ChannelRpcEnvelope,
} from '../src/client/channel-rpc.ts'

/**
 * What a package's `remaining` actually means.
 *
 * Two producers feed the card and they disagree about the unit:
 *
 *   · the vendored channel pack reports an ABSOLUTE amount (all twelve of its `remaining` writers
 *     are `CycleCapacityRemain`, `creditsLimit - used`, `balance.total`, …);
 *   · the Doubao windows report a PERCENTAGE, which the client derives from `remainingPercent`.
 *
 * The card used to read both as a percentage and print `total * remaining / 100`, so a vendor
 * saying "1748 of 1900" appeared as "33212 / 1900". These cases pin the split: pack data lands in
 * `amount`, percentages stay in `remaining`, and the display helper prefers the absolute figure.
 */

function envelope(value: unknown): ChannelRpcEnvelope {
  return { ok: true, value } as ChannelRpcEnvelope
}

describe('pack packages are absolute', () => {
  it('files the pack remaining under amount instead of remaining', () => {
    const packages = balancePackages({
      packages: [{ name: '套餐', remaining: 1748, total: 1900, unit: 'credits' }],
    })
    expect(packages).toHaveLength(1)
    expect(packages[0]?.amount).toBe(1748)
    expect(packages[0]?.total).toBe(1900)
    /* The regression: an absolute figure must never be read back as a percentage. */
    expect(packages[0]?.remaining).toBeUndefined()
    expect(packageFigures(packages[0]!)).toEqual({ amount: 1748, total: 1900 })
  })

  it('prefers an explicit amount when the vendor sends both', () => {
    const [pkg] = balancePackages({ packages: [{ name: '包', amount: 300, remaining: 999, total: 1000 }] })
    expect(pkg?.amount).toBe(300)
    expect(pkg?.remaining).toBeUndefined()
  })

  it('keeps a numeric expiry and drops anything that is not a number', () => {
    const packages = balancePackages({
      packages: [
        { name: '有到期', remaining: 5, expiresAt: 1_800_000_000_000 },
        { name: '字符串到期', remaining: 5, expiresAt: '2026-12-31' },
      ],
    })
    expect(packages[0]?.expiresAt).toBe(1_800_000_000_000)
    expect(packages[1]?.expiresAt).toBeUndefined()
  })

  it('keeps a named package but never invents a figure it cannot read', () => {
    const packages = balancePackages({
      packages: [
        { name: 'NaN', remaining: Number.NaN, total: 10 },
        { name: '字符串', remaining: '12' },
        { name: '', remaining: 1 },
        { name: '正常', remaining: 1, total: 2 },
      ],
    })
    /* A name alone is still worth a row; the card prints "—" for the missing figure. */
    expect(packages.map(pkg => pkg.name)).toEqual(['NaN', '字符串', '正常'])
    expect(packages[0]?.amount).toBeUndefined()
    expect(packages[0]?.total).toBe(10)
    expect(packages[1]?.amount).toBeUndefined()
    expect(packageFigures(packages[0]!)).toEqual({ total: 10 })
  })

  it('carries the normalised packages through the public envelope parser', () => {
    const rows = balancesFrom(envelope({
      accounts: [{ accountId: 'a1', nickname: '账号一', balance: { packages: [{ name: '包', remaining: 7, total: 10 }] } }],
    }))
    expect(rows[0]?.packages?.[0]?.amount).toBe(7)
    expect(rows[0]?.packages?.[0]?.remaining).toBeUndefined()
  })
})

describe('percentage packages stay percentages', () => {
  it('reads a doubled percent figure as a percent, not an amount', () => {
    const figures = packageFigures({ name: '窗口', remaining: 37.5, total: 1000 })
    expect(figures.percent).toBe(37.5)
    expect(figures.amount).toBeUndefined()
    /* The card's percentage arithmetic is only applied on this branch. */
    expect(Math.round((figures.total ?? 0) * (figures.percent ?? 0) / 100)).toBe(375)
  })

  it('answers a percent with no total without inventing one', () => {
    expect(packageFigures({ name: '窗口', remaining: 0 })).toEqual({ percent: 0 })
  })

  it('answers a total-only package without inventing a figure', () => {
    expect(packageFigures({ name: '包', total: 500 })).toEqual({ total: 500 })
    expect(packageFigures({ name: '包' })).toEqual({})
  })

  it('keeps zero as a real amount rather than treating it as missing', () => {
    const figures = packageFigures({ name: '包', amount: 0, total: 0 })
    expect(figures).toEqual({ amount: 0, total: 0 })
  })
})

describe('the card gauge no longer multiplies an absolute figure', () => {
  it('does not contain the percentage arithmetic over a pack figure', () => {
    const source = readFileSync(new URL('../src/client/ChannelPoolSection.tsx', import.meta.url), 'utf8')
    /* The exact expression that turned 1748 / 1900 into 33212 / 1900. */
    expect(source).not.toContain('b.total * b.remaining / 100')
    // 旧的「积分明细」行已移除；液位卡直接读 amount/total 的绝对值。
    expect(source).not.toContain('packageFigures(b)')
    expect(source).toContain('accountCreditGauge')
    expect(source).toContain('gauge.permanentPct')
    expect(source).toContain('gauge.expiringPct')
  })
})
