/**
 * R5a（F11）：手动入口与计划任务共用同一准入规则，重叠时最多一个工作函数。
 *
 * 契约（refactoring-roadmap.md R5a + architecture-audit.md F11 / E07）：
 *   - 定时任务进行中（busy），HTTP 接线用的 startRun 不得再启动手动任务；
 *   - 手动任务进行中，定时 tick 不得再进入；
 *   - 重叠结束后下一次合法执行可以启动；强制与同小时语义不变；
 *   - 回执必须与真实启动状态一致（返回 false 即没有启动）。
 *
 * 用可暂停的上游替身与固定时钟制造重叠，不访问真实服务。
 */
import { describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  process.env['XDPOOL_SCHEDULE_JITTER_MIN'] = '0'
  process.env['XDPOOL_ACCOUNT_DELAY_MS'] = '0'
  process.env['XDPOOL_ACCOUNT_DELAY_JITTER'] = '0'
})

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { WorkBuddyAccountPool } from '../src/accounts.ts'
import { WorkBuddyScheduler } from '../src/scheduler.ts'
import type { WorkBuddyUpstreamClient } from '../src/upstream.ts'

const repoRoot = resolvePath(__dirname, '..')
const at = new Date(Date.UTC(2026, 11, 16, 1, 0)) // 北京时间 09:00

function pooledAccount(): WorkBuddyAccountPool {
  const tmp = join(repoRoot, '.tmp')
  mkdirSync(tmp, { recursive: true })
  const dir = mkdtempSync(join(tmp, 'r5a-auth-'))
  const auth = join(dir, 'auth')
  mkdirSync(auth)
  writeFileSync(join(auth, 'workbuddy-desktop.0.info'), JSON.stringify({
    auth: { accessToken: 'token-0', refreshToken: 'refresh-0', expiresAt: Date.now() + 3_600_000, refreshExpiresAt: Date.now() + 86_400_000, domain: '' },
    account: { uid: `uid-0-${'0'.repeat(24)}`, uin: '100000000000', nickname: 'Account0' },
  }), 'utf8')
  return new WorkBuddyAccountPool({ authDirs: [auth], logger: { warn() {} } })
}

/** 第一次签到停在闸门上，用来制造“进行中”。 */
function pausableUpstream() {
  const calls: string[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const client = {
    async claimDailyCheckin() {
      calls.push('checkin')
      if (calls.length === 1) await gate
      return { credit: 100, streakDays: 1, isStreakDay: false }
    },
    async fetchCheckinStatus() {
      return { active: true, todayCheckedIn: false, streakDays: 1, dailyCredit: 100, todayCredit: 0, isStreakDay: false, nextStreakDay: 7, streakBonusCredit: 0 }
    },
    async reportDesktopEvents() { return undefined },
    async reportWebEvent() { return undefined },
  } as unknown as WorkBuddyUpstreamClient
  return { calls, client, release: () => release() }
}

function build(pool: WorkBuddyAccountPool, client: WorkBuddyUpstreamClient): WorkBuddyScheduler {
  return new WorkBuddyScheduler(pool, client, {
    enabled: true,
    checkinHours: [9],
    reportHours: [],
    taskHours: [],
    streakHours: [],
    travelHours: [],
    accountDelayMs: 0,
    eventScoreWaitMs: 0,
    expertGapMs: 0,
    now: () => at,
    logger: { info() {}, warn() {} },
  })
}

async function tick(scheduler: WorkBuddyScheduler): Promise<void> {
  await (scheduler as unknown as { tick(): Promise<void> }).tick()
}

/** 等到上游替身收到第 n 次调用；超过上限即失败，不靠固定等待猜时序。 */
async function untilCalls(calls: readonly string[], count: number): Promise<void> {
  const deadline = Date.now() + 5_000
  while (calls.length < count) {
    if (Date.now() > deadline) throw new Error(`上游未在期限内收到第 ${count} 次调用`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describe('手动与计划的准入（R5a / F11）', () => {
  it('定时任务进行中，startRun 与 startRunNow 都不得再启动；结束后可以启动', async () => {
    const pool = pooledAccount()
    await pool.scan()
    const upstream = pausableUpstream()
    const scheduler = build(pool, upstream.client)
    const ticking = tick(scheduler)
    await untilCalls(upstream.calls, 1)
    expect(upstream.calls).toEqual(['checkin'])
    expect(scheduler.startRun('checkin', true)).toBe(false)
    expect(scheduler.startRunNow('checkin', true)).toBe(false)
    expect(upstream.calls).toEqual(['checkin'])
    upstream.release()
    await ticking
    expect(scheduler.startRun('checkin', true)).toBe(true)
    await untilCalls(upstream.calls, 2)
    expect(upstream.calls).toEqual(['checkin', 'checkin'])
  })

  it('手动任务进行中，定时 tick 不得进入', async () => {
    const pool = pooledAccount()
    await pool.scan()
    const upstream = pausableUpstream()
    const scheduler = build(pool, upstream.client)
    expect(scheduler.startRun('checkin', true)).toBe(true)
    await untilCalls(upstream.calls, 1)
    await tick(scheduler)
    expect(upstream.calls).toEqual(['checkin'])
    upstream.release()
    await new Promise(resolve => setTimeout(resolve, 50))
  })
})
