import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  autoclawAccountId,
  autoclawAccountsPath,
  autoclawCredentialFor,
  autoclawCredentialsFor,
  autoclawUsableCredentialFor,
  readAutoclawCredentials,
  removeAutoclawCredential,
  saveAutoclawCredential,
} from '../src/autoclaw-store.ts'

/**
 * AutoClaw accounts, more than one per site.
 *
 * The store used to be keyed by site: saving a second account replaced the first, `find(site)`
 * always answered the first record, and signing out deleted every account of the site. These
 * cases pin the replacement semantics — a rotation or a repeated sign-in of the same person is
 * one account, a different person is another — and the removal semantics that go with it.
 */

const homes: string[] = []
const oldHome = process.env['DSH_HOME']

afterEach(async () => {
  if (oldHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = oldHome
  await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true })))
})

/** A fresh empty home, so each case starts from no accounts. */
async function freshHome(): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'xd-autoclaw-'))
  homes.push(home)
  process.env['DSH_HOME'] = home
}

const SITE = 'autoclaw-cn'

describe('two accounts on the same site', () => {
  it('keeps both instead of evicting the first', async () => {
    await freshHome()
    const first = await saveAutoclawCredential({
      site: SITE, accessToken: 'a1', refreshToken: 'r1', accountId: 'user-1',
    })
    const second = await saveAutoclawCredential({
      site: SITE, accessToken: 'b1', refreshToken: 'r2', accountId: 'user-2',
    })
    expect(first.id).not.toBe(second.id)
    const stored = await autoclawCredentialsFor(SITE)
    expect(stored.map(entry => entry.accessToken)).toEqual(['a1', 'b1'])
  })

  it('reads the first account when no id is asked for, preserving old callers', async () => {
    await freshHome()
    await saveAutoclawCredential({ site: SITE, accessToken: 'a1', accountId: 'user-1' })
    await saveAutoclawCredential({ site: SITE, accessToken: 'b1', accountId: 'user-2' })
    expect((await autoclawCredentialFor(SITE))?.accessToken).toBe('a1')
  })

  it('reads the account an id names', async () => {
    await freshHome()
    await saveAutoclawCredential({ site: SITE, accessToken: 'a1', accountId: 'user-1' })
    const second = await saveAutoclawCredential({ site: SITE, accessToken: 'b1', accountId: 'user-2' })
    expect((await autoclawCredentialFor(SITE, second.id))?.accessToken).toBe('b1')
  })

  it('does not mix the two sites', async () => {
    await freshHome()
    await saveAutoclawCredential({ site: 'autoclaw', accessToken: 'intl', accountId: 'same-person' })
    await saveAutoclawCredential({ site: SITE, accessToken: 'cn', accountId: 'same-person' })
    expect(await autoclawCredentialsFor('autoclaw')).toHaveLength(1)
    expect(await autoclawCredentialsFor(SITE)).toHaveLength(1)
  })
})

describe('one account seen twice', () => {
  it('replaces the row when the vendor account id is the same', async () => {
    await freshHome()
    const first = await saveAutoclawCredential({ site: SITE, accessToken: 'old', accountId: 'user-1' })
    const rotated = await saveAutoclawCredential({
      site: SITE, accessToken: 'new', refreshToken: 'r-new', accountId: 'user-1',
    })
    expect(rotated.id).toBe(first.id)
    const stored = await autoclawCredentialsFor(SITE)
    expect(stored).toHaveLength(1)
    expect(stored[0]?.accessToken).toBe('new')
  })

  it('treats a rotated access token with the same refresh token as the same account', async () => {
    await freshHome()
    const first = await saveAutoclawCredential({ site: SITE, accessToken: 'a1', refreshToken: 'r1' })
    const rotated = await saveAutoclawCredential({ site: SITE, accessToken: 'a2', refreshToken: 'r1' })
    expect(rotated.id).toBe(first.id)
    expect(await autoclawCredentialsFor(SITE)).toHaveLength(1)
  })

  it('does not append a row per unfinished sign-in attempt', async () => {
    await freshHome()
    await saveAutoclawCredential({ site: SITE, accessToken: '' })
    await saveAutoclawCredential({ site: SITE, accessToken: '' })
    /*
     * A row without a token is not a usable credential, so reads drop it; the file must still
     * hold only one such row instead of one per retry.
     */
    expect(await autoclawCredentialsFor(SITE)).toHaveLength(0)
    const raw = JSON.parse(await readFile(autoclawAccountsPath(), 'utf8')) as unknown[]
    expect(raw).toHaveLength(1)
  })

  it('derives the same id for an unchanged credential', async () => {
    await freshHome()
    const credential = { site: SITE, accessToken: 'a1', refreshToken: 'r1' } as const
    expect(autoclawAccountId(credential)).toBe(autoclawAccountId(credential))
    expect(autoclawAccountId(credential)).not.toBe(autoclawAccountId({ ...credential, site: 'autoclaw' }))
  })
})

describe('records written before ids existed', () => {
  it('gives them an id on read and keeps it on the next save', async () => {
    await freshHome()
    const path = autoclawAccountsPath()
    await mkdir(dirname(path), { recursive: true })
    /* Exactly the shape the previous release wrote: no id, one row per site. */
    await writeFile(path, JSON.stringify([
      { site: SITE, accessToken: 'legacy-access', refreshToken: 'legacy-r' },
    ]), 'utf8')

    const [legacy] = await readAutoclawCredentials()
    expect(legacy?.id).toBeDefined()

    /* A rotation keeps the derived id, so the old row is replaced rather than duplicated. */
    const rotated = await saveAutoclawCredential({
      site: SITE, accessToken: 'rotated-access', refreshToken: 'legacy-r', id: legacy?.id,
    })
    expect(rotated.id).toBe(legacy?.id)
    expect(await autoclawCredentialsFor(SITE)).toHaveLength(1)
  })
})

describe('removal', () => {
  it('removes only the account an id names', async () => {
    await freshHome()
    await saveAutoclawCredential({ site: SITE, accessToken: 'a1', accountId: 'user-1' })
    const second = await saveAutoclawCredential({ site: SITE, accessToken: 'b1', accountId: 'user-2' })
    await removeAutoclawCredential(SITE, second.id)
    const stored = await autoclawCredentialsFor(SITE)
    expect(stored.map(entry => entry.accessToken)).toEqual(['a1'])
  })

  it('removes every account of the site when no id is given, as the old card expects', async () => {
    await freshHome()
    await saveAutoclawCredential({ site: SITE, accessToken: 'a1', accountId: 'user-1' })
    await saveAutoclawCredential({ site: SITE, accessToken: 'b1', accountId: 'user-2' })
    await removeAutoclawCredential(SITE)
    expect(await autoclawCredentialsFor(SITE)).toHaveLength(0)
  })

  it('leaves the other site alone', async () => {
    await freshHome()
    await saveAutoclawCredential({ site: 'autoclaw', accessToken: 'intl', accountId: 'user-1' })
    await saveAutoclawCredential({ site: SITE, accessToken: 'cn', accountId: 'user-1' })
    await removeAutoclawCredential(SITE)
    expect(await autoclawCredentialsFor('autoclaw')).toHaveLength(1)
  })
})

describe('which account a lane uses', () => {
  it('skips an expired sibling and answers the live one', async () => {
    await freshHome()
    await saveAutoclawCredential({
      site: SITE, accessToken: 'dead', accountId: 'user-dead', expiresAt: Date.now() - 60_000,
    })
    await saveAutoclawCredential({
      site: SITE, accessToken: 'live', accountId: 'user-live', expiresAt: Date.now() + 3_600_000,
    })
    expect((await autoclawUsableCredentialFor(SITE))?.accessToken).toBe('live')
  })

  it('answers the first account when every credential is expired, rather than nothing', async () => {
    await freshHome()
    await saveAutoclawCredential({ site: SITE, accessToken: 'dead', expiresAt: Date.now() - 1_000 })
    expect((await autoclawUsableCredentialFor(SITE))?.accessToken).toBe('dead')
  })

  it('treats an unknown expiry as usable', async () => {
    await freshHome()
    await saveAutoclawCredential({ site: SITE, accessToken: 'unknown' })
    expect((await autoclawUsableCredentialFor(SITE))?.accessToken).toBe('unknown')
  })

  it('answers nothing for a site with no accounts', async () => {
    await freshHome()
    expect(await autoclawUsableCredentialFor(SITE)).toBeUndefined()
  })
})
