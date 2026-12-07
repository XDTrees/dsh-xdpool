import { describe, expect, it } from 'vitest'
import {
  buildChannelHierarchy,
  buildExpiringQueue,
  buildExpiringQueues,
  classifyExpiry,
  classifyResourceUnit,
  earliestChannelExpiry,
  summarizeChannels,
  type RawQuotaEntry,
  type RawQuotaWindow,
} from '../src/client/quota-aggregate.ts'

/**
 * Regression cover for the XDPool × Magpie quota center unit bug.
 *
 * Real production data (Magpie data/quotas.json, 2026-12-07) has four WorkBuddy
 * accounts. Each carries a `deepseek-v4.1-flash tokens (est.)` pack of
 * 200,000,000 tokens with NO `unit` field at all. The expiry-first list used to
 * present that pack's account totals as an "账号总额度" next to the credits, which
 * is where the reported 2.00亿 / 1.83亿 / 今日到期 (5h) row came from.
 */

const NOW_MS = Date.parse('2026-12-07T13:00:16+08:00')

interface WorkbuddyTotals {
  user: string
  total: number
  amount: number
  runsOutAt: string
  runsOut: number
  outlasts: number
  extraLimit: number
  tokenAmount?: number
  tokenResetsAt?: string
  tokenUnit?: string
}

/** The exact window shape Magpie returned for one WorkBuddy account. */
function workbuddyAccount(input: WorkbuddyTotals): RawQuotaEntry {
  const token: RawQuotaWindow = {
    name: 'deepseek-v4.1-flash tokens (est.)',
    used: input.tokenAmount === undefined ? 0 : 8.321021,
    display: input.tokenAmount === undefined ? '0 / ~200M' : '16.6M / ~200M',
    limit: 200_000_000,
    ...(input.tokenAmount === undefined ? {} : { amount: input.tokenAmount }),
    ...(input.tokenResetsAt === undefined ? {} : { resetsAt: input.tokenResetsAt }),
    // Magpie sends no unit for this pack; the test above pins that real shape.
    ...(input.tokenUnit === undefined ? {} : { unit: input.tokenUnit }),
  }
  return {
    provider: 'workbuddy',
    name: 'WorkBuddy',
    kind: 'subscription',
    plan: 'Free plan',
    user: input.user,
    readAt: '2026-12-07T13:00:16+08:00',
    windows: [
      {
        name: 'Credits',
        used: 0,
        resetsAt: '2026-12-31T15:59:59Z',
        display: '0 / 500',
        limit: 500,
        unit: 'credits',
        aside: true,
      },
      {
        name: 'Extra credits',
        used: 2.7329268221951217,
        display: '112.05 / 4100',
        amount: 112.04999971,
        limit: input.extraLimit,
        unit: 'credits',
        runsOutAt: input.runsOutAt,
        runsOut: input.runsOut,
        aside: true,
      },
      {
        name: 'Total credits',
        used: 2.4358695589130432,
        resetsAt: '2026-12-31T15:59:59Z',
        display: '112.05 / 4600',
        amount: input.amount,
        limit: input.total,
        unit: 'credits',
        runsOutAt: input.runsOutAt,
        runsOut: input.runsOut,
        outlasts: input.outlasts,
      },
      token,
    ],
  }
}

/** The four real accounts, values copied from the live quarantine snapshot. */
function realWorkbuddyAccounts(): RawQuotaEntry[] {
  return [
    workbuddyAccount({
      user: 'account-1',
      total: 4600,
      amount: 112.04999971,
      runsOutAt: '2026-12-09T01:00:49Z',
      runsOut: 98.95000029,
      outlasts: 1067,
      extraLimit: 4100,
    }),
    workbuddyAccount({
      user: 'account-2',
      total: 4799,
      amount: 728.26999881,
      runsOutAt: '2026-12-13T05:27:04Z',
      runsOut: 29.73000119,
      outlasts: 700,
      extraLimit: 4299,
    }),
    workbuddyAccount({
      user: 'account-3',
      total: 4598,
      amount: 57.73,
      runsOutAt: '2026-12-19T13:13:21Z',
      runsOut: 1442.27,
      outlasts: 700,
      extraLimit: 4098,
      tokenAmount: 16_642_042,
      tokenResetsAt: '2026-12-07T09:30:18.541Z',
    }),
    workbuddyAccount({
      user: 'account-4',
      total: 3605,
      amount: 424.52999974,
      runsOutAt: '2026-12-27T16:15:40Z',
      runsOut: 1075.47000026,
      outlasts: 700,
      extraLimit: 3105,
    }),
  ]
}

describe('A. credit aggregation stays on the real WorkBuddy ledger', () => {
  it('sums 17,602 total / 16,279.5 remaining / 2,646.5 expiring / 3,167 permanent', () => {
    const channels = buildChannelHierarchy({ quotas: realWorkbuddyAccounts(), nowMs: NOW_MS })
    expect(channels).toHaveLength(1)
    const channel = channels[0]!
    expect(channel.credits).not.toBeNull()
    expect(channel.credits!.total).toBe(17_602)
    expect(channel.credits!.used).toBeCloseTo(1_322.58, 2)
    expect(channel.credits!.remaining).toBeCloseTo(16_279.42, 2)
    expect(channel.credits!.expiringSoon).toBeCloseTo(2_646.42, 2)
    expect(channel.credits!.permanent).toBe(3_167)
    expect(channel.credits!.unknownExpiry).toBe(0)
    // Channel total always matches the sum of its own accounts.
    const accountSum = channel.accounts.reduce((sum, acc) => sum + (acc.credits?.total ?? 0), 0)
    expect(accountSum).toBe(channel.credits!.total)
  })

  it('keeps 2亿 estimate tokens out of credits while still exposing them as tokens', () => {
    const channels = buildChannelHierarchy({ quotas: realWorkbuddyAccounts(), nowMs: NOW_MS })
    const channel = channels[0]!

    // Credits are untouched by the four 200M token packs.
    expect(channel.credits!.total).toBe(17_602)
    expect(channel.credits!.remaining).toBeCloseTo(16_279.42, 2)

    // Tokens are their own dimension: 4 accounts × 200M.
    expect(channel.tokens).not.toBeNull()
    expect(channel.tokens!.total).toBe(800_000_000)
    expect(channel.tokens!.used).toBe(16_642_042)
    expect(channel.tokens!.remaining).toBe(783_357_958)
    expect(channel.tokens!.includesEstimate).toBe(true)

    const tokenAccount = channel.accounts.find((acc) => acc.label === 'account-3')!
    expect(tokenAccount.credits!.total).toBe(4598)
    expect(tokenAccount.tokens!.total).toBe(200_000_000)
    expect(tokenAccount.tokens!.remaining).toBe(183_357_958)
  })

  it('never lets an estimated token window impersonate credits, even under a generic credits unit', () => {
    const quotas: RawQuotaEntry[] = [
      {
        provider: 'workbuddy',
        name: 'WorkBuddy',
        kind: 'subscription',
        user: 'masked',
        windows: [
          { name: 'Total credits', used: 0, amount: 0, limit: 4600, unit: 'credits', resetsAt: '2026-12-20T00:00:00Z', display: '0 / 4600' },
          // Mirror of the real pack with a vendor-side `credits` unit misfiled.
          { name: 'deepseek-v4.1-flash tokens (est.)', used: 0, limit: 200_000_000, unit: 'credits', display: '0 / ~200M' },
        ],
      },
    ]
    const channels = buildChannelHierarchy({ quotas, nowMs: NOW_MS })
    expect(channels[0]!.credits!.total).toBe(4600)
    expect(channels[0]!.tokens!.total).toBe(200_000_000)
    expect(channels[0]!.tokens!.includesEstimate).toBe(true)
  })
})

describe('B. expiry-first queue is per unit, not one mixed list', () => {
  it('sorts credits and tokens separately and carries each item’s own account total', () => {
    const channels = buildChannelHierarchy({ quotas: realWorkbuddyAccounts(), nowMs: NOW_MS })
    const queues = buildExpiringQueues(channels, NOW_MS)

    // Credits queue: 2 packages per account, no token row, no summary double count.
    expect(queues.credits).toHaveLength(8)
    expect(queues.credits.every((item) => item.unitKind === 'credits')).toBe(true)
    expect(queues.credits.some((item) => item.packageName.includes('tokens (est.)'))).toBe(false)
    expect(queues.credits[0]!.expiry.urgency).toBe('soon')

    // Token queue: one per account, estimated, expiry still ordered by time.
    expect(queues.tokens).toHaveLength(4)
    expect(queues.tokens.every((item) => item.unitKind === 'tokens' && item.estimated)).toBe(true)
    const soonest = queues.tokens[0]!
    expect(soonest.channelName).toBe('WorkBuddy')
    expect(soonest.packageName).toBe('deepseek-v4.1-flash tokens (est.)')
    expect(soonest.expiry.urgency).toBe('today')
    expect(soonest.remainingAmount).toBe(183_357_958)
    expect(soonest.accountUnitTotal).toBe(200_000_000)
    expect(soonest.accountTotalCredits).toBe(4598)

    // Credits badge and token badge are computed from their own dimension only.
    const channel = channels[0]!
    const creditBadge = earliestChannelExpiry(channel, NOW_MS, 'credits')
    const tokenBadge = earliestChannelExpiry(channel, NOW_MS, 'tokens')
    expect(creditBadge.urgency).toBe('soon')
    expect(creditBadge.label).toBe('明日到期')
    expect(tokenBadge.urgency).toBe('today')
    expect(tokenBadge.label).toContain('今日到期')
  })

  it('never counts an estimate-token account total as the account credit total', () => {
    const channels = buildChannelHierarchy({ quotas: realWorkbuddyAccounts(), nowMs: NOW_MS })
    const queues = buildExpiringQueues(channels, NOW_MS)
    const tokenRow = queues.tokens.find((item) => item.accountLabel === 'account-3')!
    expect(tokenRow.accountUnitTotal).toBe(200_000_000)
    expect(tokenRow.accountTotalCredits).toBe(4598)
    const creditRow = queues.credits.find((item) => item.accountLabel === 'account-3')!
    expect(creditRow.accountUnitTotal).toBe(4598)
    expect(creditRow.estimated).toBe(false)
  })

  it('summarizes credits and tokens independently across channels', () => {
    const channels = buildChannelHierarchy({ quotas: realWorkbuddyAccounts(), nowMs: NOW_MS })
    const summary = summarizeChannels(channels)
    expect(summary.credits!.total).toBe(17_602)
    expect(summary.tokens!.total).toBe(800_000_000)
    expect(summary.tokens!.includesEstimate).toBe(true)
    expect(summary.requests).toBeNull()
    expect(summary.others).toEqual([])
  })
})

describe('C. requests and vendor custom units never enter credits', () => {
  const quotas: RawQuotaEntry[] = [
    {
      provider: 'vendor',
      name: 'Vendor',
      kind: 'subscription',
      user: 'v1',
      windows: [
        { name: 'Total credits', used: 0, amount: 100, limit: 1000, unit: 'credits', resetsAt: '2026-12-20T00:00:00Z', display: '100 / 1000' },
        { name: 'Requests', used: 0, amount: 100, limit: 500, unit: 'requests', resetsAt: '2026-12-10T00:00:00Z', display: '100 / 500' },
        { name: 'Request count', used: 0, amount: 20_000, limit: 100_000, unit: 'calls', resetsAt: null, display: '20000 / 100000' },
        { name: 'Images', used: 0, amount: 120, limit: 300, unit: 'images', resetsAt: null, display: '120 / 300' },
        { name: 'GPU hours', used: 0, amount: 2, limit: 10, unit: 'hours', resetsAt: null, display: '2 / 10' },
      ],
    },
  ]

  it('keeps credits at 1,000 and reports requests / each custom unit separately', () => {
    const channels = buildChannelHierarchy({ quotas, nowMs: NOW_MS })
    const channel = channels[0]!
    expect(channel.credits!.total).toBe(1000)
    expect(channel.requests).not.toBeNull()
    expect(channel.requests!.total).toBe(100_500)
    expect(channel.requests!.remaining).toBe(80_400)
    // A custom unit is labelled by the unit string, not by one window's display name.
    expect(channel.others.map((entry) => entry.unit.label)).toEqual(['hours', 'images'])
    expect(channel.others.map((entry) => entry.total)).toEqual([10, 300])
    // No cross-unit total was invented.
    expect(channel.others.every((entry) => entry.total === 10 || entry.total === 300)).toBe(true)
  })

  it('separates queue entries by unit and never lists requests/custom units as credits', () => {
    const channels = buildChannelHierarchy({ quotas, nowMs: NOW_MS })
    const queues = buildExpiringQueues(channels, NOW_MS)
    expect(queues.credits.map((item) => item.packageName)).toEqual(['Total credits'])
    expect(queues.requests.map((item) => item.packageName).sort()).toEqual(['Request count', 'Requests'])
    expect(queues.others.map((item) => item.packageName).sort()).toEqual(['GPU hours', 'Images'])
    expect(queues.credits[0]!.accountUnitTotal).toBe(1000)
    expect(queues.requests[0]!.accountUnitTotal).toBe(100_500)
    const images = queues.others.find((item) => item.packageName === 'Images')!
    expect(images.unitLabel).toBe('images')
    expect(images.accountUnitTotal).toBe(300)
  })
})

describe('D. historical compatibility (no crash, no silent cross-unit sum)', () => {
  it('sums plain credit packs when no summary window exists', () => {
    const channels = buildChannelHierarchy({
      quotas: [{
        provider: 'legacy',
        name: 'Legacy',
        kind: 'subscription',
        windows: [
          { name: 'Monthly pack', used: 0, amount: 10, limit: 100, unit: 'credits', resetsAt: null, display: '10 / 100' },
          { name: 'Bonus pack', used: 0, amount: 5, limit: 50, unit: 'credits', resetsAt: null, display: '5 / 50' },
        ],
      }],
      nowMs: NOW_MS,
    })
    expect(channels[0]!.credits!.total).toBe(150)
    expect(channels[0]!.tokens).toBeNull()
  })

  it('survives empty windows, empty accounts, unknown units and missing metadata', () => {
    const channels = buildChannelHierarchy({
      quotas: [
        { provider: 'empty', name: 'Empty', kind: 'subscription', windows: [] },
        {
          provider: 'weird',
          name: 'Weird',
          kind: 'subscription',
          windows: [
            { name: 'Mystery allowance', used: 0, limit: 100, display: '0 / 100' },
            { name: 'allowance', used: 0, remaining: null, limit: 60, unit: 'unknown-unit', resetsAt: 'not-a-date', display: '0 / 60' },
            { name: 'Credits', used: null, remaining: null, limit: null, unit: 'credits', resetsAt: 'not-a-date', display: '' },
          ],
        },
      ],
      accounts: [{ provider: 'weird', id: 'api-key', label: 'API Key', kind: 'api_key', enabled: true }],
      nowMs: NOW_MS,
    })
    const weird = channels.find((channel) => channel.provider === 'weird')!
    expect(weird.credits).toBeNull()
    expect(weird.tokens).toBeNull()
    expect(weird.requests).toBeNull()
    expect(weird.others.map((entry) => entry.unit.label).sort()).toEqual(['Mystery allowance', 'unknown-unit'])
    expect(weird.accounts.some((acc) => acc.kind === 'api_key')).toBe(true)
    const empty = channels.find((channel) => channel.provider === 'empty')!
    expect(empty.credits).toBeNull()
    expect(empty.accounts).toHaveLength(1)
    expect(empty.accounts[0]!.credits).toBeNull()
    expect(classifyExpiry('not-a-date', 0, 0, NOW_MS).urgency).toBe('unknown')
  })

  it('handles multi-account channels and percentage-only windows without mixing units', () => {
    const channels = buildChannelHierarchy({
      quotas: [
        {
          provider: 'multi',
          name: 'Multi',
          kind: 'subscription',
          user: 'a',
          windows: [
            { name: 'Credits', used: 40, remaining: 60, limit: 1000, unit: 'credits', resetsAt: '2026-12-20T00:00:00Z', display: '40%' },
            { name: 'token quota', used: 10, remaining: 90, limit: 2_000_000, unit: 'tokens', resetsAt: null, display: '10%' },
          ],
        },
        {
          provider: 'multi',
          name: 'Multi',
          kind: 'subscription',
          user: 'b',
          windows: [
            { name: 'Credits', used: 10, remaining: 90, limit: 500, unit: 'credits', resetsAt: '2026-12-20T00:00:00Z', display: '10%' },
          ],
        },
      ],
      nowMs: NOW_MS,
    })
    const channel = channels[0]!
    expect(channel.accountCount).toBe(2)
    expect(channel.credits!.total).toBe(1500)
    expect(channel.credits!.remaining).toBe(1050)
    expect(channel.tokens!.total).toBe(2_000_000)
    expect(channel.tokens!.remaining).toBe(1_800_000)
    expect(channel.tokens!.includesEstimate).toBe(false)
  })

  it('classifies units from structured metadata first and names only as fallback', () => {
    expect(classifyResourceUnit({ name: 'Credits', unit: 'credits', display: '' }).kind).toBe('credits')
    expect(classifyResourceUnit({ name: '令牌用量', unit: 'tokens', display: '' }).kind).toBe('tokens')
    expect(classifyResourceUnit({ name: 'Mystery', unit: 'api_calls', display: '' }).kind).toBe('other')
    expect(classifyResourceUnit({ name: 'Calls', unit: '', kind: 'requests', display: '' }).kind).toBe('requests')
    expect(classifyResourceUnit({ name: 'Calls', unit: '', kind: 'requests', display: '' }).evidence).toBe('metadata')
    expect(classifyResourceUnit({ name: '请求次数', unit: '', display: '' }).kind).toBe('requests')
    const est = classifyResourceUnit({ name: 'deepseek-v4.1-flash tokens (est.)', unit: '', display: '0 / ~200M' })
    expect(est).toMatchObject({ kind: 'tokens', estimated: true })
    expect(est.label).toBe('Token')
  })
})
