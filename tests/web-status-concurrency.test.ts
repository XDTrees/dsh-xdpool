import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkBuddyAccountPool } from '../src/accounts.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import type { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import {
  ACCOUNT_PROBE_CONCURRENCY,
  mapWithConcurrency,
  poolWebStatus,
} from '../src/web-status.ts'

/**
 * The card's status document, assembled for every account.
 *
 * Each account costs two sequential upstream round trips (credits, then check-in), so a serial
 * loop made the document take N×2 calls back to back — the reported symptom was a card that sat
 * there for several seconds with a dozen accounts. The probes now run a few accounts at a time,
 * keeping the per-account order and the account order in the document.
 */

const homes: string[] = []
const oldHome = process.env['DSH_HOME']

afterEach(async () => {
  if (oldHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = oldHome
  await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true })))
})

/** Write a fake auth directory holding `count` CN accounts. */
async function fakeAuthDir(count: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'xd-status-'))
  homes.push(dir)
  const auth = join(dir, 'auth')
  await mkdir(auth, { recursive: true })
  for (let index = 0; index < count; index += 1) {
    const document = {
      auth: {
        accessToken: `token-${index}`,
        refreshToken: `refresh-${index}`,
        expiresAt: Date.now() + 3_600_000,
        refreshExpiresAt: Date.now() + 30 * 24 * 3_600_000,
        domain: '',
      },
      account: { uid: `uid-${index}-${'0'.repeat(24)}`, uin: `1000000000${index}`, nickname: `Account${index}` },
    }
    const name = index === 0 ? 'workbuddy-desktop.info' : `workbuddy-desktop.x.${index}.uuid.info`
    await writeFile(join(auth, name), JSON.stringify(document), 'utf8')
  }
  return auth
}

/** A client whose two probes resolve after a short delay, recording how many overlap. */
function fakeClient(): { client: WorkBuddyUpstreamClient; peak: () => number; calls: () => number } {
  let active = 0
  let peak = 0
  let calls = 0
  const enter = (): void => {
    active += 1
    calls += 1
    if (active > peak) peak = active
  }
  const leave = (): void => { active -= 1 }
  const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 5))
  const client = {
    async fetchCredits() {
      enter()
      await settle()
      leave()
      return { total: 10, packages: [] }
    },
    async fetchCheckinStatus() {
      enter()
      await settle()
      leave()
      return {
        active: true,
        todayCheckedIn: false,
        streakDays: 1,
        dailyCredit: 1,
        todayCredit: 0,
        isStreakDay: false,
        nextStreakDay: 2,
        streakBonusCredit: 0,
      }
    },
  }
  return { client: client as unknown as WorkBuddyUpstreamClient, peak: () => peak, calls: () => calls }
}

async function statusDeps(count: number): Promise<{
  deps: Parameters<typeof poolWebStatus>[0]
  pool: WorkBuddyAccountPool
  peak: () => number
  calls: () => number
}> {
  const pool = new WorkBuddyAccountPool({
    authDirs: [await fakeAuthDir(count)],
    logger: { warn() {} },
  })
  await pool.scan()
  const fake = fakeClient()
  return {
    pool,
    peak: fake.peak,
    calls: fake.calls,
    deps: {
      pool,
      catalogs: { cn: new WorkBuddyCatalog(), global: new WorkBuddyCatalog() },
      client: fake.client,
    },
  }
}

describe('probing accounts for the status card', () => {
  it('runs several accounts at once instead of one after another', async () => {
    const { deps, peak, calls } = await statusDeps(8)
    const document = await poolWebStatus(deps, 'cn')
    expect(document.accounts).toHaveLength(8)
    /* Both probes ran for every account. */
    expect(calls()).toBe(16)
    /* Strictly serial would be 1; unbounded would be 8. */
    expect(peak()).toBeGreaterThan(1)
    expect(peak()).toBeLessThanOrEqual(ACCOUNT_PROBE_CONCURRENCY)
  })

  it('keeps the pool order in the document', async () => {
    const { deps, pool } = await statusDeps(6)
    const document = await poolWebStatus(deps, 'cn')
    expect(document.accounts.map(row => row.id)).toEqual(pool.list('cn').map(account => account.id))
  })
})

describe('mapWithConcurrency', () => {
  it('preserves input order while capping what runs at once', async () => {
    let active = 0
    let peak = 0
    const results = await mapWithConcurrency([5, 1, 3, 2, 4], 2, async (value, index) => {
      active += 1
      peak = Math.max(peak, active)
      /* Later items finish first, so ordering cannot come from completion time. */
      await new Promise(resolve => setTimeout(resolve, value))
      active -= 1
      return `${String(index)}:${String(value)}`
    })
    expect(results).toEqual(['0:5', '1:1', '2:3', '3:2', '4:4'])
    expect(peak).toBe(2)
  })

  it('narrows the pool when there are fewer items than slots', async () => {
    let peak = 0
    let active = 0
    await mapWithConcurrency([1], 4, async () => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise(resolve => setTimeout(resolve, 2))
      active -= 1
    })
    expect(peak).toBe(1)
  })

  it('treats a zero or negative limit as one worker instead of hanging', async () => {
    await expect(mapWithConcurrency([1, 2], 0, async value => value)).resolves.toEqual([1, 2])
  })
})
