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
    expect(section).toContain('credits?.status === true')
  })

  it('parses the answer instead of leaving creditStatusesFrom unused', () => {
    expect(section).toMatch(/creditStatusesFrom\(await callPack\('credits\.status'/u)
    expect(section).toContain('creditStatusesFrom(answer)')
  })

  it('derives the counter from the parsed statuses', () => {
    expect(section).toContain('statusOf(account.id)?.todayCheckedIn === true')
    expect(section).toContain('const claimedToday')
  })

  it('wires the parsed pack statuses into the channel entry (#264)', () => {
    // The parsed answer used to be computed and discarded: only the lane list
    // was assigned, so `claimedToday` for pack channels could never count.
    expect(section).toContain('statuses: laneRegionOf(provider) !== undefined ? laneCheckin : statuses')
  })

  it('lets a fresh non-empty list replace the stale placeholder list (#264)', () => {
    // `previous?.statuses ?? fresh.statuses` kept the placeholder's empty array
    // forever, which is why 「今日签到」 stayed 未领 while the account card said 已签到.
    expect(section).toContain('fresh.statuses.length > 0 ? fresh.statuses : previous?.statuses')
  })

  it('refreshes the badge on claim and on a balance refresh', () => {
    expect(section).toContain('await refreshCreditStatuses(provider)')
    expect(section).toContain('void refreshCreditStatuses(provider)')
  })

  it('explains the number in both locales', () => {
    const keys = locales.match(/'channelpool\.claimedTodayHint'/gu) ?? []
    expect(keys.length).toBe(2)
  })
})
