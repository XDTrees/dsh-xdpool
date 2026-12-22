/**
 * A rotation that the store refuses must not be reported as a success (B-01).
 *
 * `persistAccountRow` used to return `WorkBuddyCredential | undefined`, where
 * `undefined` meant "nothing to write", "another process won" AND "the write
 * failed". `spendRefresh` read all three as success, so a full disk left the
 * pool serving a token the store never recorded — the next process would then
 * replay the token the upstream had already retired and get the whole chain
 * revoked. The three outcomes are now explicit and a failed write rolls memory
 * back to the credential the store still holds.
 *
 * The write is failed by mocking `saveStoredAccounts` only: reads and the lock
 * stay real, so this exercises the production transaction and merge path.
 */
import { mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkBuddyCredential } from '../src/accounts.ts'

const store = vi.hoisted(() => ({ failWrites: false, attempts: 0 }))

vi.mock('../src/account-store.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/account-store.ts')>()
  return {
    ...actual,
    saveStoredAccounts: async (path: string, accounts: readonly unknown[]) => {
      store.attempts += 1
      if (store.failWrites) throw new Error('mock: no space left on device')
      return await actual.saveStoredAccounts(path, accounts as never)
    },
  }
})

const { WorkBuddyAccountPool } = await import('../src/accounts.ts')
const { accountStorePath } = await import('../src/account-store.ts')

type Pool = InstanceType<typeof WorkBuddyAccountPool>

const homes: string[] = []

beforeEach(async () => {
  store.failWrites = false
  store.attempts = 0
  calls.upstream = 0
  const home = await mkdtemp(join(tmpdir(), 'xdpool-persist-358-'))
  homes.push(home)
  vi.stubEnv('DSH_HOME', home)
  await mkdir(join(home, '.xdpool'), { recursive: true })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

function credential(): WorkBuddyCredential {
  return {
    accessToken: 'access-old',
    refreshToken: 'refresh-old',
    expiresAtMs: Date.now() - 1,
    domain: 'www.workbuddy.cn',
    sourcePath: 'channel-pack:buddy:one',
    uid: 'uid-one',
    nickname: 'one',
  }
}

const calls = { upstream: 0 }

function pool(): Pool {
  const instance = new WorkBuddyAccountPool({
    persistent: true,
    authDirs: [],
    logger: { warn() {}, info() {}, error() {} },
    client: {
      async refreshToken() {
        calls.upstream += 1
        return { accessToken: 'access-new', refreshToken: 'refresh-new', expiresInSec: 3600 }
      },
    },
  })
  instance.applyExternalSource(async () => [credential()])
  return instance
}

async function storedAccessToken(id: string): Promise<string | undefined> {
  const document = JSON.parse(await readFile(accountStorePath(), 'utf8')) as {
    accounts: { id: string; credential: { accessToken: string } }[]
  }
  return document.accounts.find(entry => entry.id === id)?.credential.accessToken
}

describe('a refresh whose write failed', () => {
  it('reports failure instead of success and attempts the write', async () => {
    const instance = pool()
    await instance.scan()
    const id = instance.list()[0]!.id

    store.failWrites = true
    expect(await instance.refreshAccount(id, { force: true })).toBe(false)
    // A write was actually attempted: this is `failed`, not a deferred lease.
    expect(store.attempts).toBeGreaterThan(0)
    expect(calls.upstream).toBe(1)
  })

  it('keeps the rotated credential in memory rather than the retired one', async () => {
    const instance = pool()
    await instance.scan()
    const id = instance.list()[0]!.id

    store.failWrites = true
    await instance.refreshAccount(id, { force: true })

    const account = instance.list().find(entry => entry.id === id)!
    // The upstream has already retired "access-old": holding it would fail the
    // next request and burn the token that was just minted.
    expect(account.credential.accessToken).toBe('access-new')
    expect(account.credential.refreshToken).toBe('refresh-new')
  })

  it('leaves the stored row untouched', async () => {
    const instance = pool()
    await instance.scan()
    const id = instance.list()[0]!.id
    const before = await storedAccessToken(id)

    store.failWrites = true
    await instance.refreshAccount(id, { force: true })

    expect(await storedAccessToken(id)).toBe(before)
    expect(before).toBe('access-old')
  })

  it('still reports success when the write lands', async () => {
    const instance = pool()
    await instance.scan()
    const id = instance.list()[0]!.id

    expect(await instance.refreshAccount(id, { force: true })).toBe(true)
    expect(await storedAccessToken(id)).toBe('access-new')
    expect(store.attempts).toBeGreaterThan(0)
    expect(calls.upstream).toBe(1)
  })
})

describe('a rotation still waiting for its write', () => {
  it('retries the write on the next call without spending another token', async () => {
    const instance = pool()
    await instance.scan()
    const id = instance.list()[0]!.id

    store.failWrites = true
    expect(await instance.refreshAccount(id, { force: true })).toBe(false)
    expect(calls.upstream).toBe(1)

    // Second entry: the only outstanding work is the write. No second refresh.
    expect(await instance.refreshAccount(id, { force: true })).toBe(false)
    expect(calls.upstream).toBe(1)
    expect(store.attempts).toBeGreaterThan(1)
    expect(await storedAccessToken(id)).toBe('access-old')
    expect(instance.list().find(entry => entry.id === id)!.credential.accessToken).toBe('access-new')
  })

  it('clears the pending state once the store accepts the write', async () => {
    const instance = pool()
    await instance.scan()
    const id = instance.list()[0]!.id

    store.failWrites = true
    expect(await instance.refreshAccount(id, { force: true })).toBe(false)
    store.failWrites = false

    expect(await instance.refreshAccount(id, { force: true })).toBe(true)
    // The token was rotated once; recovery only replayed the write.
    expect(calls.upstream).toBe(1)
    expect(await storedAccessToken(id)).toBe('access-new')

    // And the account is back to the normal path: no pending entry left behind.
    expect(await instance.refreshAccount(id, { force: true })).toBe(true)
  })
})
