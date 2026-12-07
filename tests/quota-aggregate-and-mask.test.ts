import { describe, expect, it } from 'vitest'
import {
  buildChannelHierarchy,
  buildExpiringQueue,
  classifyExpiry,
  computeUsageMetrics,
  pickDockChannel,
  supportsMagpieCheckin,
  type RawQuotaEntry,
} from '../src/client/quota-aggregate.ts'
import { displayAuthSummary, displaySensitive, maskEmail, maskSecret } from '../src/client/privacy-mask.ts'

const NOW_MS = Date.parse('2026-12-07T00:00:00Z')

describe('quota-aggregate 3-level hierarchy & anti-double-counting', () => {
  it('does not double-count Total credits together with aside sub-packages and separates tokens', () => {
    const quotas: RawQuotaEntry[] = [
      {
        provider: 'workbuddy',
        name: 'WorkBuddy',
        kind: 'subscription',
        plan: 'Free plan',
        user: 'account-1',
        alias: '个人1',
        readAt: '2026-12-07T00:00:00Z',
        windows: [
          { name: 'Credits', used: 0, remaining: 100, limit: 500, unit: 'credits', resetsAt: '2026-12-31T15:59:59Z', aside: true, display: '0 / 500' },
          { name: 'Extra credits', used: 5.27, remaining: 94.73, amount: 222.05, limit: 4210, unit: 'credits', resetsAt: null, runsOutAt: '2026-12-09T01:00:49Z', runsOut: 98.95, aside: true, display: '222.05 / 4210' },
          { name: 'Total credits', used: 4.71, remaining: 95.29, amount: 222.05, limit: 4710, unit: 'credits', resetsAt: '2026-12-31T15:59:59Z', runsOutAt: '2026-12-09T01:00:49Z', runsOut: 98.95, outlasts: 1067, display: '222.05 / 4710' },
          { name: 'deepseek-v4.1-flash tokens (est.)', used: 0, remaining: 100, limit: 200_000_000, unit: '', resetsAt: null, display: '0 / ~200M' },
        ],
      },
    ]

    const channels = buildChannelHierarchy({ quotas, nowMs: NOW_MS })
    expect(channels).toHaveLength(1)
    const wb = channels[0]!
    expect(wb.credits).not.toBeNull()
    // Strictly 4710 (NOT 500 + 4210 + 4710 = 9420)
    expect(wb.credits!.total).toBe(4710)
    expect(wb.credits!.used).toBeCloseTo(222.05, 2)
    expect(wb.credits!.remaining).toBeCloseTo(4487.95, 2)
    expect(wb.credits!.expiringSoon).toBeCloseTo(98.95, 2)
    expect(wb.credits!.permanent).toBe(1067)
    // Tokens kept strictly separate
    expect(wb.tokens).not.toBeNull()
    expect(wb.tokens!.total).toBe(200_000_000)
  })

  it('computes channel percentage from summed totals rather than averaging account percentages', () => {
    const quotas: RawQuotaEntry[] = [
      {
        provider: 'demo',
        name: 'Demo',
        kind: 'subscription',
        user: 'acct-a',
        windows: [{ name: 'Credits', used: 100, remaining: 0, amount: 100, limit: 100, unit: 'credits', resetsAt: '2026-12-20T00:00:00Z', display: '100 / 100' }],
      },
      {
        provider: 'demo',
        name: 'Demo',
        kind: 'subscription',
        user: 'acct-b',
        windows: [{ name: 'Credits', used: 0, remaining: 100, amount: 0, limit: 900, unit: 'credits', resetsAt: '2026-12-20T00:00:00Z', display: '0 / 900' }],
      },
    ]

    const channels = buildChannelHierarchy({ quotas, nowMs: NOW_MS })
    expect(channels[0]!.credits!.total).toBe(1000)
    expect(channels[0]!.credits!.remaining).toBe(900)
    // 900 / 1000 = 90%, NOT (0% + 100%) / 2 = 50%
    expect(channels[0]!.credits!.remainingPercent).toBeCloseTo(90, 2)
  })

  it('classifies credits without expiry timestamp and without permanent marker into unknownExpiry (never permanent)', () => {
    const quotas: RawQuotaEntry[] = [
      {
        provider: 'mystery',
        name: 'Mystery',
        kind: 'subscription',
        user: 'u1',
        windows: [{ name: 'Credits', used: 20, remaining: 80, amount: 20, limit: 100, unit: 'credits', resetsAt: null, display: '20 / 100' }],
      },
    ]

    const channels = buildChannelHierarchy({ quotas, nowMs: NOW_MS })
    expect(channels[0]!.credits!.permanent).toBe(0)
    expect(channels[0]!.credits!.expiringSoon).toBe(0)
    expect(channels[0]!.credits!.unknownExpiry).toBe(80)
  })
})

describe('privacy-mask security invariants', () => {
  it('masks emails, phones, and user IDs by default and reveals non-secrets only when requested', () => {
    expect(maskEmail('user@example.com')).toBe('u***r@example.com')
    expect(displaySensitive('user@example.com (GitHub)', false)).toBe('u***r@example.com (GitHub)')
    expect(displaySensitive('user@example.com (GitHub)', true)).toBe('user@example.com (GitHub)')
    expect(displaySensitive('13000000000', false)).toBe('130****0000')
    expect(displayAuthSummary('signed in as user@example.com', false)).toBe('signed in as u***r@example.com')
  })

  it('always keeps API keys and tokens masked even when revealed=true', () => {
    expect(maskSecret('sk-test-0000000000')).toBe('sk-t…0000')
    expect(displaySensitive('sk-test-0000000000', true)).toBe('sk-t…0000')
    expect(displayAuthSummary('sk-test-0000000000', true)).toBe('sk-t…0000')
  })
})

describe('bottom dock channel selection semantics', () => {
  it('picks the most recently served channel and marks basis as recent, or waiting when none served', () => {
    const empty = buildChannelHierarchy({
      quotas: [
        { provider: 'kiro', name: 'Kiro', kind: 'subscription', windows: [] },
      ],
      nowMs: NOW_MS,
    })
    expect(pickDockChannel(empty)).toEqual({ channel: undefined, basis: 'waiting' })

    const withServed = buildChannelHierarchy({
      quotas: [
        { provider: 'workbuddy', name: 'WorkBuddy', kind: 'subscription', lastServedAt: '2026-12-06T10:00:00Z', windows: [] },
        { provider: 'trae-cn', name: 'Trae CN', kind: 'subscription', lastServedAt: '2026-12-06T15:00:00Z', windows: [] },
      ],
      nowMs: NOW_MS,
    })
    const picked = pickDockChannel(withServed)
    expect(picked.basis).toBe('recent')
    expect(picked.channel?.provider).toBe('trae-cn')
  })

  it('sorts quota items earliest-expiring-first without merging packages or mixing units', () => {
    const now = Date.parse('2026-12-07T10:00:00+08:00')
    const channels = buildChannelHierarchy({
      nowMs: now,
      quotas: [
        {
          provider: 'workbuddy',
          name: 'WorkBuddy',
          kind: 'subscription',
          alias: '账号A',
          windows: [
            { name: 'Permanent Pack', used: 0, remaining: 100, limit: 1000, unit: 'credits', resetsAt: null, outlasts: 1000, aside: true, display: '0 / 1000' },
            { name: 'Monthly Pack', used: 10, remaining: 90, limit: 500, unit: 'credits', resetsAt: '2026-12-20T00:00:00+08:00', aside: true, display: '50 / 500' },
            { name: 'Daily Pool', used: 50, remaining: 50, limit: 600, unit: 'credits', resetsAt: '2026-12-07T23:59:59+08:00', aside: true, display: '300 / 600' },
          ],
        },
        {
          provider: 'marvis',
          name: '腾讯 Marvis',
          kind: 'subscription',
          alias: '账号B',
          windows: [
            { name: '令牌用量', used: 3.2, remaining: 96.8, limit: 10_000_000, unit: 'tokens', resetsAt: '2026-12-07T18:00:00+08:00', display: '32万 / 1000万' },
          ],
        },
      ],
    })
    // Units have their own queues: a token reset never sorts against a credit pack.
    const creditQueue = buildExpiringQueue(channels, now, 'credits')
    const tokenQueue = buildExpiringQueue(channels, now, 'tokens')
    expect(creditQueue.map((x) => x.packageName)).toEqual(['Daily Pool', 'Monthly Pack', 'Permanent Pack'])
    expect(tokenQueue.map((x) => x.packageName)).toEqual(['令牌用量'])
    expect(tokenQueue[0]?.unitKind).toBe('tokens')
    expect(creditQueue[0]?.expiry.urgency).toBe('today')
    expect(creditQueue[0]?.unitKind).toBe('credits')
    expect(creditQueue[2]?.expiry.urgency).toBe('permanent')

    expect(classifyExpiry(null, 0, 100, now).label).toBe('到期未知')
    expect(supportsMagpieCheckin('workbuddy')).toBe(true)
    expect(supportsMagpieCheckin('marvis')).toBe(false)
  })

  it('computes honest cache hit rate and decode speed from Magpie usage payload', () => {
    const m = computeUsageMetrics({
      calls: 10,
      errors: 1,
      input: 1000,
      output: 500,
      cacheRead: 3000,
      cacheWrite: 0,
      timed: 10,
      ttftMs: 5000,
      decodeMs: 10_000,
      decodeOut: 400,
    })
    expect(m?.totalTokens).toBe(4500)
    expect(m?.cacheHitRate).toBeCloseTo(75, 1)
    expect(m?.avgDecodeTokPerSec).toBeCloseTo(40, 1)
    expect(m?.avgTtftMs).toBeCloseTo(500, 1)

    const empty = computeUsageMetrics({
      calls: 0, errors: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
    })
    expect(empty?.cacheHitRate).toBeNull()
    expect(empty?.avgDecodeTokPerSec).toBeNull()
  })
})
