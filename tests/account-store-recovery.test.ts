import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { loadStoredAccounts, saveStoredAccounts, type StoredAccount } from '../src/account-store.ts'
import type { WorkBuddyAccount } from '../src/accounts.ts'

/**
 * Recovering a damaged account store.
 *
 * The protective half — never overwrite an invalid primary, keep the last good generation in
 * `.bak` — is covered by `account-store-safety.test.ts`. This file pins the other half: a damaged
 * primary must still be repairable. Refusing forever left the list unwritable, so every new
 * sign-in was lost on restart even though a perfectly good backup was sitting next to it.
 *
 * The damaged bytes are moved aside, never deleted: a user who wants to see what happened can
 * open the quarantined file, and its name deliberately does not end in `.json` so the snapshot
 * scanner does not try to read it as a credential.
 */

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function storePath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'xd-recover-'))
  dirs.push(dir)
  return join(dir, 'accounts.json')
}

function stored(overrides: Partial<StoredAccount> = {}): StoredAccount {
  return {
    id: 'uid-1',
    label: 'Account 1',
    credential: {
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      sourcePath: '/tmp/auth.info',
      domain: '',
      expiresAtMs: Date.now() + 3_600_000,
    },
    savedAtMs: Date.now(),
    ...overrides,
  }
}

function account(entry: StoredAccount): WorkBuddyAccount {
  return {
    id: entry.id,
    label: entry.label,
    credential: entry.credential,
  } as unknown as WorkBuddyAccount
}

function document(entries: readonly StoredAccount[]): string {
  return `${JSON.stringify({ version: 1, accounts: entries }, null, 2)}\n`
}

describe('a damaged primary with a usable backup', () => {
  it('is quarantined, rebuilt, and never deleted', async () => {
    const path = await storePath()
    const damaged = '{ "version": 1, "accounts": [ { "id": "uid-broken" '
    await writeFile(path, damaged, 'utf8')
    await writeFile(`${path}.bak`, document([stored()]), 'utf8')

    const rebuilt = stored({ id: 'uid-2', label: 'Account 2' })
    await saveStoredAccounts(path, [account(rebuilt)])

    /* The store is writable again and holds what this save meant to persist. */
    const [fromDisk] = await loadStoredAccounts(path, () => undefined)
    expect(fromDisk?.id).toBe('uid-2')

    /* The damaged generation is preserved byte for byte, under a diagnostic name. */
    const names = await readdir(dirname(path))
    const quarantined = names.filter(name => name.startsWith('accounts.json.corrupt-'))
    expect(quarantined).toHaveLength(1)
    expect(await readFile(join(dirname(path), quarantined[0]!), 'utf8')).toBe(damaged)

    /* It must not look like a credential snapshot to the scanner. */
    expect(quarantined[0]?.endsWith('.json')).toBe(false)

    /* The good backup was NOT replaced by the damaged text. */
    const backup = JSON.parse(await readFile(`${path}.bak`, 'utf8')) as { accounts: StoredAccount[] }
    expect(backup.accounts[0]?.id).toBe('uid-1')
  })

  it('keeps accepting ordinary saves after the repair', async () => {
    const path = await storePath()
    await writeFile(path, 'not json at all', 'utf8')
    await writeFile(`${path}.bak`, document([stored()]), 'utf8')
    await saveStoredAccounts(path, [account(stored())])

    const next = stored({ id: 'uid-3', label: 'Account 3' })
    await saveStoredAccounts(path, [account(next)])
    expect(await loadStoredAccounts(path, () => undefined)).toHaveLength(1)

    /* And the rotating backup is live again: it now holds the previous good generation. */
    const backup = JSON.parse(await readFile(`${path}.bak`, 'utf8')) as { accounts: StoredAccount[] }
    expect(backup.accounts[0]?.id).toBe('uid-1')
  })
})

describe('a damaged primary with no usable backup', () => {
  it('still refuses and leaves the damaged file in place', async () => {
    const path = await storePath()
    const damaged = '{ "version": 2, "accounts": [] }'
    await writeFile(path, damaged, 'utf8')

    await expect(saveStoredAccounts(path, [account(stored())])).rejects.toThrow(/invalid account store/u)
    expect(await readFile(path, 'utf8')).toBe(damaged)
    const names = await readdir(dirname(path))
    expect(names.some(name => name.startsWith('accounts.json.corrupt-'))).toBe(false)
  })

  it('refuses when the backup is itself invalid', async () => {
    const path = await storePath()
    await writeFile(path, 'garbage', 'utf8')
    await writeFile(`${path}.bak`, 'also garbage', 'utf8')

    await expect(saveStoredAccounts(path, [account(stored())])).rejects.toThrow(/invalid account store/u)
    expect(await readFile(path, 'utf8')).toBe('garbage')
  })
})

describe('a healthy store', () => {
  it('rotates the backup before replacing the primary', async () => {
    const path = await storePath()
    await writeFile(path, document([stored()]), 'utf8')
    const next = stored({ id: 'uid-9', label: 'Account 9' })
    await saveStoredAccounts(path, [account(next)])

    const backup = JSON.parse(await readFile(`${path}.bak`, 'utf8')) as { accounts: StoredAccount[] }
    expect(backup.accounts[0]?.id).toBe('uid-1')
    const [current] = await loadStoredAccounts(path, () => undefined)
    expect(current?.id).toBe('uid-9')
  })
})
