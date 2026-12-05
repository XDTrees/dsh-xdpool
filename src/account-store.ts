/**
 * Durable copy of the discovered accounts, inside the plugin's data directory.
 *
 * The pool's account list is otherwise pure memory: the desktop app keeps only
 * the CURRENT sign-in on disk (each login overwrites the one auth file), so
 * accounts gathered by switching sign-ins evaporated on every restart. This
 * store is the fix — `scan()` seeds from it and writes the merged list back, so
 * the pool now survives restarts.
 *
 * JSON only, atomic rename on write: a crash mid-write leaves the previous
 * generation intact, and the pool never reads a half-written account again.
 *
 * @module dsh-xdpool/account-store
 */

import { open, readFile, rename, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { WorkBuddyAccount, WorkBuddyCredential } from './accounts.ts'
import { ensureSecretDir, writeSecretFile } from './file-perms.ts'
import { PLUGIN_DATA_DIR_NAME, dshHome } from './ignored.ts'
import { withStoreLock } from './store-lock.ts'

/** File name of the durable account list, inside the plugin data directory. */
export const ACCOUNTS_FILE_NAME = 'accounts.json'

/**
 * State files that live in the same directory but are NOT account snapshots.
 *
 * The snapshot importer (`dsh-xdpool import <key>`) writes `<md5prefix>.json`
 * into this directory, and the pool scans it — so every other `.json` file here
 * is treated as an imported snapshot. These three are the plugin's own
 * bookkeeping and must never be parsed as credentials.
 */
export const NON_SNAPSHOT_FILES = [ACCOUNTS_FILE_NAME, 'ignored.json', 'preferred.json'] as const

/** One durably stored account: identity plus the credential that worked. */
export interface StoredAccount {
  id: string
  label: string
  credential: WorkBuddyCredential
  savedAtMs: number
}

/** Absolute path of the durable account list. */
export function accountStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dshHome(env), PLUGIN_DATA_DIR_NAME, ACCOUNTS_FILE_NAME)
}

/** The directory the pool scans for imported `<md5prefix>.json` snapshots. */
export function snapshotDirPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dshHome(env), PLUGIN_DATA_DIR_NAME)
}

/**
 * True when a file name in the snapshot directory is plugin bookkeeping rather
 * than an imported snapshot.
 */
export function isStateFile(name: string): boolean {
  return (NON_SNAPSHOT_FILES as readonly string[]).includes(name)
}

/** True when a value has the shape of a stored account. */
function isStoredAccount(value: unknown): value is StoredAccount {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  const credential = record['credential']
  return typeof record['id'] === 'string'
    && typeof record['label'] === 'string'
    && typeof credential === 'object' && credential !== null
    && typeof (credential as Record<string, unknown>)['accessToken'] === 'string'
    && typeof (credential as Record<string, unknown>)['refreshToken'] === 'string'
    && typeof (credential as Record<string, unknown>)['sourcePath'] === 'string'
    && typeof (credential as Record<string, unknown>)['domain'] === 'string'
    && Number.isFinite((credential as Record<string, unknown>)['expiresAtMs'])
}

async function inspectStore(path: string): Promise<{ text?: string; accounts: StoredAccount[]; safe: boolean }> {
  let text: string
  try { text = await readFile(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { accounts: [], safe: true }
    throw error // Unreadable is not the same thing as absent.
  }
  try {
    const document = JSON.parse(text) as { version?: unknown; accounts?: unknown }
    if (document?.version !== 1 || !Array.isArray(document.accounts)) return { text, accounts: [], safe: false }
    const accounts: StoredAccount[] = []
    const seen = new Set<string>()
    let safe = true
    for (const entry of document.accounts) {
      if (!isStoredAccount(entry) || seen.has(entry.id)) { safe = false; continue }
      seen.add(entry.id)
      accounts.push(entry)
    }
    return { text, accounts, safe }
  } catch { return { text, accounts: [], safe: false } }
}

/** Keep the old primary present until replacement; every temporary has a unique name. */
async function replaceSecret(path: string, text: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeSecretFile(temporary, text)
    await rename(temporary, path)
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
  }
}

/** Serialize the entire scan/read/merge/write, including across cooperating processes.
 * An orphaned lock fails closed; never steal a lock based on age or a reused PID.
 */
export async function withAccountStoreTransaction<T>(path: string, work: () => Promise<T>): Promise<T> {
  return withStoreLock(path, async () => {
    await ensureSecretDir(join(path, '..'))
    const lockPath = `${path}.lock`
    const deadline = Date.now() + 5000
    let handle
    while (handle === undefined) {
      try { handle = await open(lockPath, 'wx', 0o600) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        if (Date.now() >= deadline) throw new Error('Account store is locked; preserve it and inspect the lock owner before recovery')
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
    try { return await work() } finally { await handle.close(); await unlink(lockPath) }
  })
}

/**
 * Read valid records with diagnostics. A damaged primary is never rewritten;
 * a validated previous generation can supply missing records in memory.
 */
export async function loadStoredAccounts(path: string, warn: (message: string) => void = message => process.emitWarning(message)): Promise<StoredAccount[]> {
  const primary = await inspectStore(path)
  if (primary.safe) return primary.accounts
  warn('Account store has invalid entries or structure; preserving the original and blocking replacement')
  const backup = await inspectStore(`${path}.bak`)
  if (!backup.safe) throw new Error('Account store and backup are invalid; manual recovery required')
  const merged = new Map(primary.accounts.map(account => [account.id, account]))
  for (const account of backup.accounts) if (!merged.has(account.id)) merged.set(account.id, account)
  return [...merged.values()]
}

/**
 * Back up the validated primary before replacing it with a unique temporary.
 * The caller must hold the transaction over its entire read/merge/write cycle.
 */
export async function saveStoredAccounts(path: string, accounts: readonly WorkBuddyAccount[]): Promise<void> {
  // Caller holds withAccountStoreTransaction over the read/merge/write cycle.
  const previous = await inspectStore(path)
  /**
   * An invalid primary is quarantined rather than written over.
   *
   * Refusing outright left the store permanently unwritable: the pool kept
   * serving from the backup-derived list in memory, but every new sign-in was
   * lost on the next restart and nothing ever repaired the file. Moving the bad
   * generation aside keeps it for diagnosis (it is never deleted) while letting
   * a validated backup become the new baseline.
   *
   * The damaged text deliberately does NOT become the new `.bak`: that slot is
   * the last known-good generation, and overwriting it with garbage would turn
   * one corrupt file into two. When even the backup is unusable, nothing is
   * touched and the caller keeps the manual-recovery error.
   */
  let quarantined: string | undefined
  if (!previous.safe) {
    const backup = await inspectStore(`${path}.bak`)
    /**
     * Rebuilding needs a backup that actually holds something.
     *
     * An absent or empty backup would turn "repair" into "replace the user's list with whatever
     * is in memory", and a damaged file may still be hand-recoverable. Those cases keep refusing.
     */
    if (backup.text === undefined || !backup.safe || backup.accounts.length === 0) {
      throw new Error('Refusing to overwrite an invalid account store; original preserved for recovery')
    }
    quarantined = `${path}.corrupt-${new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')}`
    await rename(path, quarantined)
  }
  const stored: StoredAccount[] = accounts.map(account => ({
    id: account.id,
    label: account.label,
    credential: account.credential,
    savedAtMs: Date.now(),
  }))
  const document = JSON.stringify({ version: 1, accounts: stored }, null, 2) + '\n'
  // Owner-only: this file carries `accessToken` / `refreshToken` verbatim, and a
  // plain writeFile leaves it at the process umask (typically 0644, readable by
  // every other user on the host). The mode is applied when the TEMP file is
  // created, so the rename carries it to the destination — no window where the
  // real path exists with the old permissions.
  await ensureSecretDir(join(path, '..'))
  if (quarantined === undefined && previous.text !== undefined) await replaceSecret(`${path}.bak`, previous.text)
  await replaceSecret(path, document)
  if (quarantined !== undefined) {
    process.emitWarning(
      `dsh-xdpool: account store was invalid and has been preserved at ${quarantined}; `
      + 'the list was rebuilt from the last good backup',
    )
  }
}
