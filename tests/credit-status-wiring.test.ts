import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * 「今日已领 N/M」 must be fed by the pack's `credits.status`.
 *
 * It was not: `creditStatusesFrom` was imported but never called, and every
 * branch of the loader hard-coded `statuses: []`. The provider status map
 * (`provider.status`) only counts accounts, so the badge rendered 0/M forever
 * — even for a lane whose upstream already reported `todayCheckedIn: true`
 * (measured on the real profile, 2026-12-05).
 */

const section = readFileSync(new URL('../src/client/ChannelPoolSection.tsx', import.meta.url), 'utf8')
const locales = readFileSync(new URL('../src/client/locales.ts', import.meta.url), 'utf8')

describe('check-in badge wiring', () => {
  it('asks the pack for every provider that declares credits.status', () => {
    const calls = section.match(/callPack\('credits\.status', \{ provider \}\)/gu) ?? []
    expect(calls.length).toBeGreaterThanOrEqual(2)
    // The decision moved into one shared predicate: `status` OR `claim` means a
    // check-in state exists to read (an older host document may only say claim).
    expect(section).toContain('supportsCreditStatus(')
  })

  it('parses the answer instead of leaving creditStatusesFrom unused', () => {
    expect(section).toMatch(/creditStatusesFrom\(await callPack\('credits\.status'/u)
    expect(section).toContain('creditStatusesFrom(answer)')
  })

  it('derives the counter from the parsed statuses', () => {
    // pack credits.status 与 WorkBuddy lane 的合并只在 checkinStateOf 一处，
    // 并保留「未知」这一态供 KPI 与行徽标使用。
    expect(section).toContain('checkinStateOf({')
    expect(section).toContain('unknown: unknownToday')
    expect(section).toContain('const claimedToday')
  })

  it('refreshes the badge on claim and on a balance refresh', () => {
    expect(section).toContain('await runCheckinRefreshChain({')
    expect(section).toContain('refreshCreditStatuses,')
    // The balance path hands its refresh generation down, so a late badge
    // answer is dropped with the balance it belongs to (#326).
    expect(section).toContain('void refreshCreditStatuses(provider, currentToken)')
  })

  it('explains the number in both locales', () => {
    const keys = locales.match(/'channelpool\.claimedTodayHint'/gu) ?? []
    expect(keys.length).toBe(2)
  })
})
