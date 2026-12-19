/**
 * Where AutoClaw accounts live, several per site.
 *
 * ONE SITE, MORE THAN ONE ACCOUNT
 *
 * The store used to be keyed by site alone: `save` replaced the row for that site, `read` took
 * the first match and `remove` dropped every row for the site. Signing in with a second account
 * therefore made the first one disappear with no message, and a token rotation looked like a new
 * account. Accounts are now kept with a stable id, and the site is only the provider they belong
 * to.
 *
 * The id is derived from something the vendor owns — the site's own `userId`, a JWT subject, or
 * the refresh token — so a repeated sign-in replaces its row instead of appending a duplicate.
 * Records written before ids existed are still read: their id is derived on read and written on
 * the next save.
 *
 * @module dsh-xdpool/autoclaw-store
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pluginDataDir } from './ignored.ts'
import { withStoreLock } from './store-lock.ts'
import { protectJsonFileBeforeWrite } from './data-guard.ts'
import type { AutoclawCredential } from './autoclaw-protocol.ts'

/** The file the credentials live in. */
const FILE = 'autoclaw-accounts.json'

/** Absolute path of the credential file. */
export function autoclawAccountsPath(): string {
  return join(pluginDataDir(), FILE)
}

/** Read one JWT claim from a token, when the token is a JWT at all. */
function jwtClaim(token: string, names: readonly string[]): string | undefined {
  try {
    const parts = token.split('.')
    if (parts.length < 2) return undefined
    const payload = JSON.parse(Buffer.from(parts[1] ?? '', 'base64').toString('utf8')) as Record<string, unknown>
    for (const name of names) {
      const value = payload[name]
      if (typeof value === 'string' && value !== '') return value
      if (typeof value === 'number') return String(value)
    }
  } catch {
    // Not a JWT, or not base64 JSON; the caller falls through to the next seed.
  }
  return undefined
}

/**
 * The seed that identifies an account across token rotations.
 *
 * Preference order: the vendor's own user id, the JWT subject, the refresh token, the access
 * token. The first two survive rotation; the refresh token survives an access-token rotation;
 * the access token is the last resort and at least keeps two different accounts apart.
 */
function identitySeed(credential: Pick<AutoclawCredential, 'accessToken' | 'refreshToken' | 'accountId'>): string {
  if (credential.accountId !== undefined && credential.accountId !== '') return `u:${credential.accountId}`
  const subject = jwtClaim(credential.accessToken, ['sub', 'userId', 'user_id', 'uid'])
  if (subject !== undefined) return `j:${subject}`
  if (credential.refreshToken !== undefined && credential.refreshToken !== '') return `r:${credential.refreshToken}`
  return `t:${credential.accessToken}`
}

/** The stable id of one account, scoped to the site it belongs to. */
export function autoclawAccountId(
  credential: Pick<AutoclawCredential, 'site' | 'accessToken' | 'refreshToken' | 'accountId'>,
): string {
  const digest = createHash('sha256').update(identitySeed(credential)).digest('hex').slice(0, 12)
  return `${credential.site}:${digest}`
}

/** Whether a value is a usable stored credential. */
function asCredential(value: unknown): AutoclawCredential | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Partial<AutoclawCredential>
  if (typeof record.site !== 'string' || record.site === '') return undefined
  if (typeof record.accessToken !== 'string' || record.accessToken === '') return undefined
  const credential: AutoclawCredential = {
    site: record.site,
    accessToken: record.accessToken,
    ...(typeof record.refreshToken === 'string' && record.refreshToken !== ''
      ? { refreshToken: record.refreshToken }
      : {}),
    ...(typeof record.nickname === 'string' && record.nickname !== '' ? { nickname: record.nickname } : {}),
    ...(typeof record.accountId === 'string' && record.accountId !== '' ? { accountId: record.accountId } : {}),
    ...(typeof record.expiresAt === 'number' ? { expiresAt: record.expiresAt } : {}),
  }
  /* Records written before ids existed get theirs on read, without a rewrite. */
  return { ...credential, id: typeof record.id === 'string' && record.id !== '' ? record.id : autoclawAccountId(credential) }
}

/** Every stored credential. */
export async function readAutoclawCredentials(): Promise<readonly AutoclawCredential[]> {
  try {
    const parsed = JSON.parse(await readFile(autoclawAccountsPath(), 'utf8')) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.map(asCredential).filter((entry): entry is AutoclawCredential => entry !== undefined)
  } catch {
    return []
  }
}

/** Write the whole list atomically, readable only by its owner. */
async function writeCredentials(credentials: readonly AutoclawCredential[]): Promise<void> {
  const target = autoclawAccountsPath()
  protectJsonFileBeforeWrite(target, 'AutoClaw 账号文件')
  await mkdir(dirname(target), { recursive: true })
  const temporary = `${target}.tmp`
  await writeFile(temporary, JSON.stringify(credentials, null, 2), { encoding: 'utf8', mode: 0o600 })
  await rename(temporary, target)
}

/**
 * Whether two records are the same account.
 *
 * A rotation arrives as a new access token, so identity cannot be the token. The vendor account
 * id and the refresh token are both stable across that; a repeated sign-in of the same person
 * keeps the original row and its id.
 */
function sameAccount(entry: AutoclawCredential, incoming: AutoclawCredential): boolean {
  if (entry.site !== incoming.site) return false
  if (incoming.id !== undefined && entry.id === incoming.id) return true
  if (incoming.accessToken === '') return entry.accessToken === ''
  if (incoming.accountId !== undefined && entry.accountId === incoming.accountId) return true
  if (incoming.refreshToken !== undefined && entry.refreshToken === incoming.refreshToken) return true
  return entry.accessToken === incoming.accessToken
}

/**
 * Add or replace one account.
 *
 * Returns the stored record, so the caller can report an id the card can delete later. An
 * unfinished sign-in (empty token) is matched by site, so retrying does not leave a row per
 * attempt.
 */
export async function saveAutoclawCredential(credential: AutoclawCredential): Promise<AutoclawCredential> {
  return await withStoreLock(autoclawAccountsPath(), async () => {
    const existing = await readAutoclawCredentials()
    const matched = existing.find(entry => sameAccount(entry, credential))
    const stored: AutoclawCredential = {
      ...credential,
      /* A rotation keeps the id it was already known by. */
      id: credential.id ?? matched?.id ?? autoclawAccountId(credential),
    }
    const next = existing.filter(entry => entry !== matched)
    next.push(stored)
    await writeCredentials(next)
    return stored
  })
}

/** Every account of one site, in the order they were added. */
export async function autoclawCredentialsFor(site: string): Promise<readonly AutoclawCredential[]> {
  return (await readAutoclawCredentials()).filter(entry => entry.site === site)
}

/**
 * One account of a site.
 *
 * With an `id` this is that exact account; without one it is the first, which is what every
 * caller that predates multiple accounts expects.
 */
export async function autoclawCredentialFor(site: string, id?: string): Promise<AutoclawCredential | undefined> {
  const all = await autoclawCredentialsFor(site)
  if (id === undefined) return all[0]
  return all.find(entry => entry.id === id)
}

/** Whether the vendor's own expiry says this credential is still good. */
function usable(credential: AutoclawCredential, now: number): boolean {
  return credential.expiresAt === undefined || credential.expiresAt > now
}

/**
 * The account a lane should use: a live one if the site has one, otherwise the first.
 *
 * With two accounts on a site, the first may be the expired one. Falling through to a live
 * sibling is the difference between a working lane and an auth error that looks like the whole
 * site is broken.
 */
export async function autoclawUsableCredentialFor(
  site: string,
  now: number = Date.now(),
): Promise<AutoclawCredential | undefined> {
  const all = await autoclawCredentialsFor(site)
  return all.find(entry => usable(entry, now)) ?? all[0]
}

/**
 * Forget one account, or every account of a site.
 *
 * Without an `id` this keeps the old meaning — signing out of the card removes the site — so a
 * client that has not been told about ids cannot leave a stale row behind. With an `id` only that
 * account goes, and its sibling stays signed in.
 */
export async function removeAutoclawCredential(site: string, id?: string): Promise<void> {
  await withStoreLock(autoclawAccountsPath(), async () => {
    const existing = await readAutoclawCredentials()
    const next = id === undefined
      ? existing.filter(entry => entry.site !== site)
      : existing.filter(entry => !(entry.site === site && entry.id === id))
    if (next.length === existing.length) return
    await writeCredentials(next)
  })
}

/**
 * Replace one credential identified by site + old access token.
 * Kept from main 3.0.8: the host adapter refreshes through this writer.
 */
export async function updateAutoclawCredential(
  site: string,
  oldAccessToken: string,
  next: AutoclawCredential,
): Promise<void> {
  await withStoreLock(autoclawAccountsPath(), async () => {
    const existing = [...await readAutoclawCredentials()]
    const idx = existing.findIndex(entry => entry.site === site && entry.accessToken === oldAccessToken)
    if (idx < 0) return
    existing[idx] = { ...next, site }
    await writeCredentials(existing)
  })
}

/** Forget everything. */
export async function removeAllAutoclawCredentials(): Promise<void> {
  await withStoreLock(autoclawAccountsPath(), async () => {
    try {
      await unlink(autoclawAccountsPath())
    } catch {
      // Nothing to remove is the state the caller wanted.
    }
  })
}
