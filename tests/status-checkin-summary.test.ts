/**
 * The document-level check-in list (#264).
 *
 * Symptom: on 3.1.10 the channel page's 「今日签到」 read 未领 forever while the
 * account card said 今日已签到, and the automation card counted 「今日已领 0/2」.
 * The card rows carried `row.checkin`; the document never carried the flattened
 * `checkin` list the channel page reads, and the client's stale-merge rule kept
 * an empty placeholder list over the real answer.
 *
 * These tests pin the two halves of the repair:
 *   - `checkinStatusesOf` derives the list from the same probes the rows carry,
 *     omits accounts whose probe failed, and never fabricates a credit value;
 *   - `poolWebStatus` publishes it, so two signed-in accounts report 2/2.
 */
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyAccountPool } from '../src/accounts.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import { checkinStatusesOf, poolWebStatus } from '../src/web-status.ts'
import { readLaneAccounts } from '../src/client/lane-helpers.ts'
import type { PoolWebAccount, PoolWebStatus } from '../src/status-paths.ts'

/** One account row's check-in block, shaped like the probe result. */
function checkinOf(todayCheckedIn: boolean, todayCredit: number): NonNullable<PoolWebAccount['checkin']> {
  return {
    active: true,
    todayCheckedIn,
    streakDays: 37,
    dailyCredit: 100,
    todayCredit,
    isStreakDay: false,
    nextStreakDay: 40,
    streakBonusCredit: 500,
  }
}

/** A row with just the fields the flattening reads; the rest is irrelevant here. */
function rowOf(id: string, nickname: string | undefined, checkin: PoolWebAccount['checkin']): PoolWebAccount {
  return { id, nickname, checkin } as unknown as PoolWebAccount
}

/** Write a fake auth directory holding `count` distinct accounts. */
async function fakeAuthDir(count: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wbp-264-'))
  const auth = join(dir, 'auth')
  await mkdir(auth, { recursive: true })
  for (let i = 0; i < count; i += 1) {
    const document = {
      auth: {
        accessToken: `token-${i}`,
        refreshToken: `refresh-${i}`,
        expiresAt: Date.now() + 3_600_000,
        refreshExpiresAt: Date.now() + 30 * 24 * 3_600_000,
        domain: '',
      },
      account: { uid: `uid-${i}-${'0'.repeat(24)}`, uin: `10000000000${i}`, nickname: `Account${i}` },
    }
    const name = i === 0 ? 'workbuddy-desktop.info' : `workbuddy-desktop.2026-09-05T00-00-00-000Z.${i}.uuid.info`
    await writeFile(join(auth, name), JSON.stringify(document), 'utf8')
  }
  return auth
}

/** Upstream check-in state shared by the fakes. */
function checkinPayload(todayCheckedIn: boolean): string {
  return JSON.stringify({
    code: 0,
    data: {
      active: true,
      today_checked_in: todayCheckedIn,
      streak_days: 37,
      daily_credit: 100,
      today_credit: todayCheckedIn ? 100 : 0,
      is_streak_day: false,
      next_streak_day: 40,
      streak_bonus_days: 7,
      streak_bonus_credit: 500,
      claim_button_text: '立即签到',
    },
  })
}

/** Minimal Response stand-in, since the client only reads status + JSON body. */
function jsonResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'application/json' } })
}

afterEach(() => { vi.unstubAllGlobals() })

describe('checkinStatusesOf', () => {
  it('flattens two checked-in accounts with their credits and nicknames', () => {
    const rows = [
      rowOf('a1', 'n1', checkinOf(true, 100)),
      rowOf('a2', 'n2', checkinOf(true, 100)),
    ]
    expect(checkinStatusesOf(rows)).toEqual([
      { accountId: 'a1', nickname: 'n1', todayCheckedIn: true, todayCredit: 100 },
      { accountId: 'a2', nickname: 'n2', todayCheckedIn: true, todayCredit: 100 },
    ])
  })

  it('omits an account whose probe failed instead of reporting it as not checked in', () => {
    const rows = [
      rowOf('a1', 'n1', checkinOf(true, 100)),
      rowOf('a2', 'n2', undefined),
    ]
    const statuses = checkinStatusesOf(rows)
    expect(statuses).toHaveLength(1)
    expect(statuses[0]?.accountId).toBe('a1')
    expect(statuses.some(row => row.accountId === 'a2')).toBe(false)
  })

  it('does not fabricate todayCredit when the upstream reported none', () => {
    const checkin = checkinOf(true, 0) as unknown as Record<string, unknown>
    delete checkin['todayCredit']
    const statuses = checkinStatusesOf([rowOf('a1', undefined, checkin as unknown as PoolWebAccount['checkin'])])
    expect(statuses).toHaveLength(1)
    expect('todayCredit' in statuses[0]!).toBe(false)
    expect(statuses[0]?.todayCheckedIn).toBe(true)
  })
})

describe('poolWebStatus publishes the document-level checkin list', () => {
  it('reports both signed-in accounts as checked in', async () => {
    const pool = new WorkBuddyAccountPool({ authDirs: [await fakeAuthDir(2)] })
    await pool.scan()
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async () => jsonResponse(checkinPayload(true))) as never,
    })
    const status = await poolWebStatus({
      pool,
      catalogs: { cn: new WorkBuddyCatalog(), global: new WorkBuddyCatalog() },
      client,
    })
    expect(status.accounts).toHaveLength(2)
    expect(status.checkin).toHaveLength(2)
    for (const row of status.checkin ?? []) {
      expect(row.todayCheckedIn).toBe(true)
      expect(row.todayCredit).toBe(100)
      expect(typeof row.accountId).toBe('string')
    }
  })

  it('leaves the list empty when the check-in probe fails — no fabricated rows', async () => {
    const pool = new WorkBuddyAccountPool({ authDirs: [await fakeAuthDir(2)] })
    await pool.scan()
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async () => jsonResponse('nope', 500)) as never,
    })
    const status = await poolWebStatus({
      pool,
      catalogs: { cn: new WorkBuddyCatalog(), global: new WorkBuddyCatalog() },
      client,
    })
    expect(status.checkin).toEqual([])
  })
})

describe('readLaneAccounts consumes the document-level list (#264)', () => {
  it('prefers the flattened document list over folding the rows again', async () => {
    const document = {
      ok: true,
      accounts: [
        { id: 'a1', label: 'A1', nickname: 'n1' },
        { id: 'a2', label: 'A2', nickname: 'n2' },
      ],
      checkin: [
        { accountId: 'a1', nickname: 'n1', todayCheckedIn: true, todayCredit: 100 },
        { accountId: 'a2', nickname: 'n2', todayCheckedIn: true, todayCredit: 100 },
      ],
      models: [],
      selection: {},
    } satisfies PoolWebStatus
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(JSON.stringify(document))))
    const answer = await readLaneAccounts('cn')
    expect(answer.ok).toBe(true)
    if (answer.ok !== true) return
    expect(answer.value.accounts).toHaveLength(2)
    expect(answer.value.checkin.map(row => row.accountId)).toEqual(['a1', 'a2'])
  })

  it('folds the account rows when an older document has no top-level list', async () => {
    const document = {
      ok: true,
      accounts: [
        { id: 'a1', label: 'A1', nickname: 'n1', checkin: { active: true, todayCheckedIn: true, todayCredit: 100 } },
      ],
      models: [],
      selection: {},
    } satisfies PoolWebStatus
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(JSON.stringify(document))))
    const answer = await readLaneAccounts('cn')
    expect(answer.ok).toBe(true)
    if (answer.ok !== true) return
    expect(answer.value.checkin).toEqual([{ accountId: 'a1', nickname: 'n1', todayCheckedIn: true, todayCredit: 100 }])
  })
})
