/**
 * #335: a cooldown write is an overlay, not a snapshot replacement.
 *
 * `persistCooldowns()` must re-read the latest account store inside the same
 * transaction before writing. Writing the in-memory pool back wholesale makes a
 * cooldown in one instance silently erase accounts added or token rotations
 * made by another instance.
 *
 * These tests share one isolated `DSH_HOME` across two pool instances and read
 * the same real store. No user account or snapshot is touched.
 */
import { mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkBuddyAccountPool, workbuddyAccountId, type WorkBuddyCredential } from '../src/accounts.ts'
import { accountStorePath, snapshotDirPath, type StoredAccount } from '../src/account-store.ts'
import { liveStoreLockCount, withStoreLock } from '../src/store-lock.ts'

const storeWarnings: string[] = []
beforeEach(async () => {
  const home = await mkdtemp(join(tmpdir(), 'xdpool-cooldown-335-'))
  vi.stubEnv('DSH_HOME', home)
  expect(snapshotDirPath()).toBe(join(home, '.xdpool'))
  await mkdir(snapshotDirPath())
  storeWarnings.length = 0
})

afterEach(async () => {
  try {
    await waitForStoreDrain()
    expect(liveStoreLockCount()).toBe(0)
    expect(storeWarnings).toEqual([])
  } finally {
    vi.unstubAllEnvs()
  }
})

function credential(token: string, refreshToken = `refresh-${token}`): WorkBuddyCredential {
  return {
    accessToken: token,
    refreshToken,
    expiresAtMs: Date.now() + 3_600_000,
    domain: 'www.workbuddy.cn',
    sourcePath: `channel-pack:buddy:${token}`,
    uin: `uin-${token}`,
    uid: `uid-${token}`,
    nickname: token,
  }
}

function instanceWith(credentials: readonly WorkBuddyCredential[]): WorkBuddyAccountPool {
  const pool = new WorkBuddyAccountPool({
    persistent: true, authDirs: [],
    logger: { warn(message) { if (typeof message === 'string' && /\bstore\b|persist/i.test(message)) storeWarnings.push(message) } },
  })
  pool.applyExternalSource(async () => credentials)
  return pool
}

async function storedAccounts(suffix = ''): Promise<StoredAccount[]> {
  const raw = await readFile(accountStorePath() + suffix, 'utf8')
  const document = JSON.parse(raw) as { accounts: StoredAccount[] }
  return document.accounts
}

async function waitForStoreDrain(): Promise<void> {
  // Queue behind fire-and-forget writes to this exact store, without a timing guess.
  await withStoreLock(accountStorePath(), async () => {})
}

function expectCleared(row: StoredAccount | undefined): void {
  expect(row).toBeDefined()
  expect(row).not.toHaveProperty('cooldownUntilMs')
  expect(row).not.toHaveProperty('modelCooldowns')
  expect(row).not.toHaveProperty('credentialDeadUntilMs')
}

it.each(['account', 'model', 'all'])('durably clears %s cooldowns before a restart', async mode => {
  const a = credential('a')
  const id = workbuddyAccountId(a)
  const pool = instanceWith([a])
  await pool.scan()
  const until = Date.now() + 120_000
  if (mode === 'all') pool.penalizeCredentialDead(id)
  if (mode !== 'model') pool.penalize(id, until)
  if (mode !== 'account') pool.penalize(id, until, 'model-X')
  await waitForStoreDrain()
  const [before] = await storedAccounts()
  if (mode !== 'model') expect(before?.cooldownUntilMs).toBe(until)
  if (mode !== 'account') expect(before?.modelCooldowns).toEqual({ 'model-X': until })
  if (mode === 'all') expect(before?.credentialDeadUntilMs).toBeGreaterThan(Date.now())
  expect(pool.anyAvailable('model-X')).toBe(false)

  for (let i = 0; i < 2; i++) {
    pool.resetCooldowns()
    await waitForStoreDrain()
    expectCleared((await storedAccounts())[0])
  }
  expectCleared((await storedAccounts('.bak'))[0])
  const restarted = instanceWith([])
  expect((await restarted.scan()).map(row => row.id)).toEqual([id])
  expect(restarted.anyAvailable('model-X')).toBe(true)
})

it('keeps an ignored account and a concurrent addition in both generations through two resets', async () => {
  const a = credential('a')
  const c = credential('c')
  const idA = workbuddyAccountId(a)
  const idC = workbuddyAccountId(c)
  const stale = instanceWith([a])
  expect((await stale.scan()).map(row => row.id)).toEqual([idA])
  stale.applyIgnored([idA])
  expect(await stale.scan()).toEqual([])
  const concurrent = instanceWith([c])
  expect((await concurrent.scan()).map(row => row.id).sort()).toEqual([idA, idC].sort())

  for (let i = 0; i < 2; i++) {
    stale.resetCooldowns()
    await waitForStoreDrain()
    for (const suffix of ['', '.bak']) {
      const stored = await storedAccounts(suffix)
      expect(stored.map(row => row.id).sort()).toEqual([idA, idC].sort())
      expect(stored.find(row => row.id === idA)?.credential).toEqual(a)
      expect(stored.find(row => row.id === idC)?.credential).toEqual(c)
    }
  }
  expect(stale.isIgnored(idA)).toBe(true)
  const restarted = instanceWith([])
  restarted.applyIgnored([idA])
  expect((await restarted.scan()).map(row => row.id)).toEqual([idC])
  restarted.applyIgnored([])
  expect((await restarted.scan()).map(row => row.id).sort()).toEqual([idA, idC].sort())
  expect(restarted.isIgnored(idA)).toBe(false)
})

function rotate(original: WorkBuddyCredential): WorkBuddyCredential {
  return { ...original, accessToken: 'rotated', refreshToken: 'rotated', expiresAtMs: Date.now() + 7_200_000 }
}

it('clears only the original live accounts and preserves a newer login and a new account cooldown', async () => {
  const a = credential('a')
  const c = credential('c')
  const idA = workbuddyAccountId(a)
  const idC = workbuddyAccountId(c)
  const stale = instanceWith([a])
  await stale.scan()
  const until = Date.now() + 120_000
  stale.penalize(idA, until)
  await waitForStoreDrain()
  expect((await storedAccounts())[0]?.cooldownUntilMs).toBe(until)
  const newer = rotate(a)
  const concurrent = instanceWith([newer, c])
  await concurrent.scan()
  concurrent.penalize(idC, until, 'model-Y')
  await waitForStoreDrain()

  for (let i = 0; i < 2; i++) {
    stale.resetCooldowns()
    await waitForStoreDrain()
  }
  for (const suffix of ['', '.bak']) {
    const stored = await storedAccounts(suffix)
    const rowA = stored.find(row => row.id === idA)
    expectCleared(rowA)
    expect(rowA?.credential).toEqual(newer)
    expect(stored.find(row => row.id === idC)).toMatchObject({ credential: c, modelCooldowns: { 'model-Y': until } })
  }
  const restarted = instanceWith([])
  const reloaded = await restarted.scan()
  expect(reloaded.map(row => row.id).sort()).toEqual([idA, idC].sort())
  expect(reloaded.find(row => row.id === idA)?.cooldownUntilMs).toBe(0)
})

it('preserves a concurrently updated credential while persisting another account cooldown', async () => {
  const a = credential('a')
  const b = credential('b')
  const idA = workbuddyAccountId(a)
  const idB = workbuddyAccountId(b)
  const first = instanceWith([a, b])
  expect((await first.scan()).map(row => row.id).sort()).toEqual([idA, idB].sort())
  const newer = rotate(b)
  await instanceWith([a, newer]).scan()
  const until = Date.now() + 120_000
  first.penalize(idA, until)
  await waitForStoreDrain()
  const stored = await storedAccounts()
  expect(stored.map(row => row.id).sort()).toEqual([idA, idB].sort())
  expect(stored.find(row => row.id === idA)?.cooldownUntilMs).toBe(until)
  expect(stored.find(row => row.id === idB)?.credential).toEqual(newer)
  const reloaded = await instanceWith([]).scan()
  expect(reloaded.find(row => row.id === idA)?.cooldownUntilMs).toBe(until)
  expect(reloaded.find(row => row.id === idB)?.credential).toEqual(newer)
})

it('merges only the penalty that changed, keeping longer and unrelated concurrent limits', async () => {
  const a = credential('a')
  const id = workbuddyAccountId(a)
  const first = instanceWith([a])
  await first.scan()
  const second = instanceWith([])
  await second.scan()
  const later = Date.now() + 240_000
  const sooner = later - 120_000
  second.penalize(id, later)
  second.penalize(id, later, 'model-X')
  second.penalize(id, later, 'model-Y')
  await waitForStoreDrain()
  first.penalize(id, sooner, 'model-X')
  first.penalize(id, sooner)
  first.penalize(id, sooner, 'model-Z')
  await waitForStoreDrain()
  const [row] = await storedAccounts()
  expect(row?.cooldownUntilMs).toBe(later)
  expect(row?.modelCooldowns).toEqual({ 'model-X': later, 'model-Y': later, 'model-Z': sooner })
})

it('does not replay stale cooldowns after another instance cleared them, even on rescan', async () => {
  const a = credential('a')
  const id = workbuddyAccountId(a)
  const stale = instanceWith([a])
  await stale.scan()
  const until = Date.now() + 120_000
  stale.penalizeCredentialDead(id)
  stale.penalize(id, until)
  stale.penalize(id, until, 'model-X')
  await waitForStoreDrain()
  const second = instanceWith([])
  await second.scan()
  second.resetCooldowns()
  await waitForStoreDrain()
  expectCleared((await storedAccounts())[0])

  stale.penalize(id, until, 'model-Y')
  await waitForStoreDrain()
  for (const rescan of [false, true]) {
    if (rescan) await stale.scan()
    const [row] = await storedAccounts()
    expect(row).not.toHaveProperty('cooldownUntilMs')
    expect(row).not.toHaveProperty('credentialDeadUntilMs')
    expect(row?.modelCooldowns).toEqual({ 'model-Y': until })
  }
})

it('keeps a credential revival and a queued model limit without replaying the dead mark', async () => {
  const a = credential('a')
  const id = workbuddyAccountId(a)
  const pool = instanceWith([a])
  await pool.scan()
  pool.penalizeCredentialDead(id)
  await waitForStoreDrain()
  expect((await storedAccounts())[0]?.credentialDeadUntilMs).toBeGreaterThan(Date.now())
  pool.clearCredentialDead(id)
  const until = Date.now() + 120_000
  pool.penalize(id, until, 'model-X')
  await waitForStoreDrain()
  const [row] = await storedAccounts()
  expect(row).not.toHaveProperty('credentialDeadUntilMs')
  expect(row?.modelCooldowns).toEqual({ 'model-X': until })
})

it('never transfers an old credential rejection to a rotated sign-in', async () => {
  const a = credential('a')
  const id = workbuddyAccountId(a)
  const stale = instanceWith([a])
  await stale.scan()
  const newer = rotate(a)
  await instanceWith([newer]).scan()
  stale.penalizeCredentialDead(id)
  stale.penalize(id, Date.now() + 120_000, 'model-X')
  await waitForStoreDrain()
  const [row] = await storedAccounts()
  expect(row?.credential).toEqual(newer)
  expect(row).not.toHaveProperty('credentialDeadUntilMs')
})

it('preserves the order of a reset and a new limit while scan holds the store lock', async () => {
  const a = credential('a')
  const id = workbuddyAccountId(a)
  const pool = instanceWith([a])
  await pool.scan()
  const until = Date.now() + 120_000
  pool.penalize(id, until)
  await waitForStoreDrain()
  // The external source runs inside scan's transaction, before it reads the store.
  pool.applyExternalSource(async () => {
    pool.resetCooldowns()
    pool.penalize(id, until, 'model-Y')
    return []
  })
  await pool.scan()
  await waitForStoreDrain()
  expect(pool.anyAvailable('model-X')).toBe(true)
  expect(pool.anyAvailable('model-Y')).toBe(false)
  const [row] = await storedAccounts()
  expect(row).not.toHaveProperty('cooldownUntilMs')
  expect(row?.modelCooldowns).toEqual({ 'model-Y': until })
})

it('does not reapply a retained ignored cooldown after another instance resets it', async () => {
  const a = credential('a')
  const b = credential('b')
  const idA = workbuddyAccountId(a)
  const stale = instanceWith([a, b])
  await stale.scan()
  stale.penalize(idA, Date.now() + 120_000)
  await waitForStoreDrain()
  stale.applyIgnored([idA])
  const second = instanceWith([])
  await second.scan()
  second.resetCooldowns()
  await waitForStoreDrain()
  stale.penalize(workbuddyAccountId(b), Date.now() + 120_000)
  await waitForStoreDrain()
  expectCleared((await storedAccounts()).find(row => row.id === idA))
  stale.applyIgnored([])
  const restored = await stale.scan()
  expect(restored.find(row => row.id === idA)?.cooldownUntilMs).toBe(0)
})
