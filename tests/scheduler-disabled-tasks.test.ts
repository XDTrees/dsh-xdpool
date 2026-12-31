import { describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  process.env['XDPOOL_SCHEDULE_JITTER_MIN'] = '0'
  process.env['XDPOOL_ACCOUNT_DELAY_MS'] = '0'
  process.env['XDPOOL_ACCOUNT_DELAY_JITTER'] = '0'
})

import type { WorkBuddyAccountPool } from '../src/accounts.ts'
import type { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import { WorkBuddyScheduler, type AutomationOptions } from '../src/scheduler.ts'
import { normalizeDisabledTasks } from '../src/status-paths.ts'
import {
  automationRunBlockReason,
  mergeAutomationSwitch,
  parseAutomationSwitch,
} from '../src/web-status.ts'

function build(options: AutomationOptions = {}) {
  const now = new Date(Date.UTC(2026, 8, 7, 14 - 8, 5))
  const account = {
    id: 'acc-disabled-test',
    label: 'acc-disabled-test',
    cooldownUntilMs: 0,
    credentialDeadUntilMs: 0,
    credential: {
      accessToken: 'tok',
      refreshToken: 'rt',
      domain: '',
      expiresAtMs: Date.now() + 3_600_000,
      refreshExpiresAtMs: Date.now() + 30 * 86_400_000,
    },
  }
  const client = {
    reportActivity: vi.fn(async () => ({})),
    growthStreakDays: vi.fn(async () => 1),
    claimDailyCheckin: vi.fn(async () => ({ credit: 100, streakDays: 1, isStreakDay: false })),
    fetchCheckinStatus: vi.fn(async () => ({
      active: true, todayCheckedIn: false, streakDays: 1, dailyCredit: 100,
      todayCredit: 0, isStreakDay: false, nextStreakDay: 7, streakBonusCredit: 0,
    })),
    listTasks: vi.fn(async () => []),
    growthStreakFull: vi.fn(async () => ({
      days: 1, monthTotalDays: 1, nextTier: '7d', nextTierRemaining: 6, makeupCards: 0, tiers: [],
    })),
    lotteryChances: vi.fn(async () => 0),
    buddyInfo: vi.fn(async () => ({ instanceId: 1, name: 'TestCat' })),
    buddyTravelStatus: vi.fn(async () => ({ state: 'idle', recordId: 0, dailyLimitReached: false, rewardCredit: 0 })),
    buddyTravelDepart: vi.fn(async () => undefined),
    fetchCompensationStatus: vi.fn(async () => ({ active: false, claimed: false, creditNum: 0 })),
    claimCompensation: vi.fn(async () => ({ credit: 0 })),
    reportDesktopEvents: vi.fn(async () => undefined),
    reportWebEvent: vi.fn(async () => undefined),
    openConversation: vi.fn(async () => undefined),
    marketExpertList: vi.fn(async () => []),
    setAppearanceTheme: vi.fn(async () => undefined),
  }
  const pool = {
    list: () => [account],
    isDisabled: () => false,
    reviveBenched: vi.fn(async () => []),
    credentialOutcome: vi.fn(async () => 'ok'),
  }
  const scheduler = new WorkBuddyScheduler(
    pool as unknown as WorkBuddyAccountPool,
    client as unknown as WorkBuddyUpstreamClient,
    { enabled: true, accountDelayMs: 0, expertGapMs: 0, eventScoreWaitMs: 0, now: () => now, ...options },
  )
  const tick = (): Promise<void> => (scheduler as unknown as { tick(): Promise<void> }).tick()
  return { scheduler, pool, client, tick }
}

describe('automation disabledTasks / skipReviveBenched config and merge', () => {
  it('normalizes with whitelist + dedupe, and keeps absent defaults on all six jobs', () => {
    expect(normalizeDisabledTasks(['tasks', 'tasks', ' bad ', 42, null, 'checkin'])).toEqual(['tasks', 'checkin'])
    expect(normalizeDisabledTasks(undefined)).toEqual([])
    expect(build({}).scheduler.status().disabledTasks).toEqual([])
    expect(build({ disabledTasks: ['tasks', 'tasks', 'nope'] }).scheduler.status().disabledTasks).toEqual(['tasks'])
  })

  it('parseAutomationSwitch preserves omissions and validates explicit fields', () => {
    expect(parseAutomationSwitch({ enabled: true })).toEqual({ enabled: true })
    expect(parseAutomationSwitch({ enabled: true, disabledTasks: ['tasks', 'tasks', 'bogus'], skipReviveBenched: true }))
      .toEqual({ enabled: true, disabledTasks: ['tasks'], skipReviveBenched: true })
    expect(parseAutomationSwitch({ enabled: true, disabledTasks: 'tasks' })).toBeUndefined()
    expect(parseAutomationSwitch({ enabled: true, skipReviveBenched: 'yes' })).toBeUndefined()
  })

  it('mergeAutomationSwitch keeps old values on omission and clears on explicit [] / false', () => {
    const held = { enabled: true, taskHours: [11], disabledTasks: ['tasks'], skipReviveBenched: true }
    expect(mergeAutomationSwitch(held, parseAutomationSwitch({ enabled: false })!)).toEqual({
      enabled: false, taskHours: [11], disabledTasks: ['tasks'], skipReviveBenched: true,
    })
    expect(mergeAutomationSwitch(held, parseAutomationSwitch({
      enabled: true, disabledTasks: [], skipReviveBenched: false,
    })!)).toEqual({ enabled: true, taskHours: [11], disabledTasks: [], skipReviveBenched: false })

    const { scheduler } = build({ disabledTasks: ['tasks'], skipReviveBenched: true })
    scheduler.applyConfig({ enabled: true })
    expect(scheduler.status().disabledTasks).toEqual(['tasks'])
    expect(scheduler.status().skipReviveBenched).toBe(true)
    scheduler.applyConfig({ disabledTasks: [], skipReviveBenched: false })
    expect(scheduler.status().disabledTasks).toEqual([])
    expect(scheduler.status().skipReviveBenched).toBe(false)
  })
})

describe('scheduler honours disabledTasks and skipReviveBenched without upstream traffic', () => {
  it('skips disabled tasks/report/checkin on tick and runAll without failed counts or RT/call side effects', async () => {
    const baseline = build()
    await baseline.scheduler.runNow('report', true)
    expect(baseline.client.reportActivity).toHaveBeenCalledTimes(1)

    const env = build({ disabledTasks: ['tasks', 'report', 'checkin'] })
    await env.tick()
    const summary = await env.scheduler.runAll()

    expect(env.client.openConversation).not.toHaveBeenCalled()
    expect(env.client.setAppearanceTheme).not.toHaveBeenCalled()
    expect(env.client.listTasks).not.toHaveBeenCalled()
    expect(env.client.reportActivity).not.toHaveBeenCalled()
    expect(env.client.fetchCheckinStatus).not.toHaveBeenCalled()
    expect(env.client.claimDailyCheckin).not.toHaveBeenCalled()
    expect(env.pool.credentialOutcome).not.toHaveBeenCalled()
    for (const kind of ['tasks', 'report', 'checkin'] as const) {
      expect(env.scheduler.status().jobs[kind].failed).toBe(0)
    }
    expect(summary.failed).toBe(0)
    expect(summary.jobsRun).toBe(3)
  })

  it('skipReviveBenched=true and all-6-disabled runs never call pool.reviveBenched', async () => {
    const skip = build({ skipReviveBenched: true })
    await skip.scheduler.runNow('report', true)
    expect(skip.pool.reviveBenched).not.toHaveBeenCalled()
    skip.scheduler.applyConfig({ skipReviveBenched: false })
    await skip.scheduler.runNow('report', true)
    expect(skip.pool.reviveBenched).toHaveBeenCalledTimes(1)

    const allOff = build({
      disabledTasks: ['checkin', 'report', 'tasks', 'streak', 'travel', 'compensation'],
      skipReviveBenched: false,
    })
    await allOff.scheduler.runAll()
    await allOff.tick()
    expect(allOff.pool.reviveBenched).not.toHaveBeenCalled()
    expect(automationRunBlockReason('all', ['checkin', 'report', 'tasks', 'streak', 'travel', 'compensation']))
      .toBe('全部自动化任务已单独禁用，请先在自动化设置中开启')
  })

  it('blocks manual runs of a single disabled job and explains the reason', async () => {
    const env = build({ disabledTasks: ['tasks', 'checkin'] })
    expect(env.scheduler.startRun('tasks', true)).toBe(false)
    expect(env.scheduler.startRunNow('tasks', true)).toBe(false)
    const state = await env.scheduler.runNow('tasks', true)
    expect(state.failed).toBe(0)
    expect(state.lastRunAtMs).toBeUndefined()
    expect(env.client.openConversation).not.toHaveBeenCalled()
    expect(env.client.listTasks).not.toHaveBeenCalled()
    expect(env.client.reportDesktopEvents).not.toHaveBeenCalled()
    expect(env.scheduler.status().jobs.tasks.lastFiredHour).toBeUndefined()
    expect(automationRunBlockReason('checkin', env.scheduler.status().disabledTasks ?? []))
      .toBe('该任务已单独禁用，请先在自动化设置中开启')
    expect(automationRunBlockReason('report', env.scheduler.status().disabledTasks ?? [])).toBeUndefined()
  })
})
