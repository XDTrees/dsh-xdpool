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

import { open, readFile, readdir, rename, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { basename, dirname, join } from 'node:path'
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

/** One durably stored account: identity plus the credential that worked, plus optional unexpired cooldowns. */
export interface StoredAccount {
  id: string
  label: string
  credential: WorkBuddyCredential
  savedAtMs: number
  /** Unexpired per-model rate-limit timestamps (ms) persisted across restarts. */
  modelCooldowns?: Record<string, number>
  /** Unexpired account-wide cooldown timestamp (ms). */
  cooldownUntilMs?: number
  /** Unexpired dead-credential cooldown timestamp (ms). */
  credentialDeadUntilMs?: number
  /**
   * SHA-256 of a refresh token the upstream has REVOKED.
   *
   * The digest never expires on a timer: the only thing that clears it is a
   * credential carrying a different refresh token (a new sign-in). See
   * `refreshRevoked()` in accounts.ts for why replaying a revoked token is worse
   * than leaving the account parked.
   */
  revokedRefreshSha256?: string
  /**
   * SHA-256 of a refresh token whose refresh outcome was UNCERTAIN (post-send
   * timeout/disconnect/5xx/redirect/incomplete reply). Unlike a positive
   * revocation verdict, an uncertain RT is never replayed automatically either
   * — across restarts — until a different (external or fresh sign-in) RT replaces it.
   */
  uncertainRefreshDigest?: string | undefined
}

/**
 * The durable-account fields `saveStoredAccounts()` reads: both the in-memory
 * account shape (`WorkBuddyAccount`) and the stored row shape
 * (`StoredAccount`, which a cooldown overlay writes back) satisfy it.
 */
interface PersistableAccount {
  id: string
  label: string
  credential: WorkBuddyCredential
  modelCooldowns?: Record<string, number>
  cooldownUntilMs?: number
  credentialDeadUntilMs?: number
  revokedRefreshSha256?: string
  uncertainRefreshDigest?: string | undefined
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

/**
 * The owner recorded inside a lock file.
 *
 * Written immediately after the exclusive create, so a lock left behind by a
 * dead process can be told apart from one a live process still holds. It is
 * deliberately NOT used as a "steal after N seconds" rule: a long write is a
 * legitimate holder, and age alone cannot distinguish the two.
 */
interface StoreLockOwner {
  pid: number
  host: string
  startedAt: string
}

/**
 * How long one transaction waits for a live holder before giving up.
 *
 * Read per call rather than at import time so a test can shorten the wait; the
 * default is the production 5 s.
 */
function storeLockWaitMs(): number {
  const raw = Number(process.env['DSH_XDPOOL_STORE_LOCK_WAIT_MS'] ?? '')
  return Number.isSafeInteger(raw) && raw >= 50 ? raw : 5000
}

/** Read the owner record, or undefined when the file cannot prove one. */
async function readStoreLockOwner(lockPath: string): Promise<StoreLockOwner | undefined> {
  try {
    const parsed = JSON.parse(await readFile(lockPath, 'utf8')) as Partial<StoreLockOwner>
    if (typeof parsed.pid !== 'number' || !Number.isSafeInteger(parsed.pid) || parsed.pid <= 0) return undefined
    return {
      pid: parsed.pid,
      host: typeof parsed.host === 'string' ? parsed.host : '',
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
    }
  } catch {
    return undefined
  }
}

/**
 * Whether the recorded owner is provably gone.
 *
 * Only a PID from THIS host can be judged; another machine's lock stays
 * untouchable because its PID numbers mean nothing here. A PID that still
 * exists counts as alive even when its holder is unrelated (EPERM), and a
 * reused PID can therefore only ever make us MORE conservative.
 */
function storeLockOwnerIsDead(owner: StoreLockOwner): boolean {
  if (owner.host !== hostname()) return false
  try {
    process.kill(owner.pid, 0)
    return false
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/**
 * Serialize the entire scan/read/merge/write, including across cooperating processes.
 *
 * A lock whose recorded owner is provably dead is reclaimed once; anything else
 * fails closed, because a live holder must never have its write interleaved.
 *
 * This used to fail closed for EVERY orphan as well, which bricked the store:
 * a crash between create and release left an empty lock that the plugin then
 * refused to pass forever — no write, no repair, and no way out short of
 * deleting the file by hand (found on the real profile, 2026-12-05).
 */
export async function withAccountStoreTransaction<T>(path: string, work: () => Promise<T>): Promise<T> {
  return withStoreLock(path, async () => {
    await ensureSecretDir(join(path, '..'))
    const lockPath = `${path}.lock`
    const deadline = Date.now() + storeLockWaitMs()
    let handle
    let reclaimed = false
    while (handle === undefined) {
      try {
        handle = await open(lockPath, 'wx', 0o600)
        const owner: StoreLockOwner = { pid: process.pid, host: hostname(), startedAt: new Date().toISOString() }
        await handle.write(JSON.stringify(owner))
      } catch (error) {
        if (handle !== undefined) {
          // The create succeeded but the owner record did not; never leave a
          // half-initialised lock behind.
          await handle.close().catch(() => undefined)
          await unlink(lockPath).catch(() => undefined)
          handle = undefined
        }
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        if (Date.now() >= deadline) {
          if (!reclaimed) {
            const owner = await readStoreLockOwner(lockPath)
            if (owner !== undefined && storeLockOwnerIsDead(owner)) {
              await unlink(lockPath).catch(() => undefined)
              reclaimed = true
              continue
            }
            throw new Error(
              `Account store is locked by ${owner === undefined
                ? 'an unidentifiable owner (no readable owner record)'
                : `pid ${owner.pid} on ${owner.host} since ${owner.startedAt}`}`
              + `; lock file: ${lockPath}. If that process is gone, remove the file or run the plugin's "unlock" command.`,
            )
          }
          throw new Error(`Account store stayed locked after reclaiming a dead owner; lock file: ${lockPath}`)
        }
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
    try { return await work() } finally { await handle.close(); await unlink(lockPath) }
  })
}

/**
 * How long one refresh waits for another process's refresh before giving up.
 *
 * Longer than the refresh request's own timeout (30 s) on purpose: the point of
 * waiting is to adopt the rotation the other holder is about to save, and a
 * waiter that gives up first would spend the same refresh token a second time.
 */
function refreshLeaseWaitMs(): number {
  const raw = Number(process.env['DSH_XDPOOL_REFRESH_LEASE_WAIT_MS'] ?? '')
  return Number.isSafeInteger(raw) && raw >= 50 ? raw : 45_000
}

/**
 * Serialize ONE account's token refresh across processes — a lease, not the store lock.
 *
 * Rotating a refresh token is destructive: the upstream treats the old one as
 * spent, and a second consumer of it is answered `invalid_grant`/`12153` and may
 * have the whole sign-in revoked (the plugin this file's refresh path is modelled
 * on records five accounts revoked at once, plugins#2156). Every refresher that
 * persists into `accounts.json` — this plugin's instances, in this process and
 * any other — takes this lease before spending a token.
 *
 * What it does NOT cover: `vendor/channel-pack/pack.js`. That bundle has its own
 * credential store (`.credentials.yaml`) and never opens this file; the earlier
 * version of this comment claimed its 30-minute `refreshAll` was serialized
 * here, and that was never true. The pack's timer is paused for the
 * international lane (`workbuddy`) and still active for the domestic one
 * (`buddy`), so neither lane can be assumed coordinated until the pack either
 * takes this same lease or stops refreshing on its own.
 *
 * It is a SEPARATE lock file from `accounts.json.lock` because a refresh holds
 * it across a network round trip: sharing the store's lock would make every scan
 * and every cooldown write wait on the network, and fail after `storeLockWaitMs`.
 * The holder re-reads the store once it has the lease, so a rotation another
 * process already saved is adopted instead of being spent again.
 *
 * Reclamation mirrors the store lock: only an owner this host can prove dead is
 * ever taken over, and anything else fails closed.
 */
export async function withRefreshLease<T>(path: string, work: () => Promise<T>): Promise<T> {
  const lockPath = `${path}.refresh.lock`
  await ensureSecretDir(join(path, '..'))
  const deadline = Date.now() + refreshLeaseWaitMs()
  let handle
  let reclaimed = false
  while (handle === undefined) {
    try {
      handle = await open(lockPath, 'wx', 0o600)
      const owner: StoreLockOwner = { pid: process.pid, host: hostname(), startedAt: new Date().toISOString() }
      await handle.write(JSON.stringify(owner))
    } catch (error) {
      if (handle !== undefined) {
        await handle.close().catch(() => undefined)
        await unlink(lockPath).catch(() => undefined)
        handle = undefined
      }
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (Date.now() >= deadline) {
        if (!reclaimed) {
          const owner = await readStoreLockOwner(lockPath)
          if (owner !== undefined && storeLockOwnerIsDead(owner)) {
            await unlink(lockPath).catch(() => undefined)
            reclaimed = true
            continue
          }
          throw new Error(
            `Another process is refreshing this account's token (${owner === undefined
              ? 'unidentifiable owner'
              : `pid ${owner.pid} on ${owner.host} since ${owner.startedAt}`}); lock file: ${lockPath}`,
          )
        }
        throw new Error(`Token refresh lease stayed locked after reclaiming a dead owner; lock file: ${lockPath}`)
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  try { return await work() } finally { await handle.close(); await unlink(lockPath) }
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
export async function saveStoredAccounts(path: string, accounts: readonly PersistableAccount[]): Promise<void> {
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
  const now = Date.now()
  const stored: StoredAccount[] = accounts.map(account => {
    const activeModels: Record<string, number> = {}
    for (const [modelId, until] of Object.entries(account.modelCooldowns ?? {})) {
      if (typeof until === 'number' && Number.isFinite(until) && until > now) {
        activeModels[modelId] = until
      }
    }
    const cooldownUntilMs = typeof account.cooldownUntilMs === 'number' && account.cooldownUntilMs > now
      ? account.cooldownUntilMs
      : undefined
    const credentialDeadUntilMs = typeof account.credentialDeadUntilMs === 'number' && account.credentialDeadUntilMs > now
      ? account.credentialDeadUntilMs
      : undefined
    const revokedRefreshSha256 = typeof account.revokedRefreshSha256 === 'string'
      && account.revokedRefreshSha256 !== ''
      ? account.revokedRefreshSha256
      : undefined
    const uncertainRefreshDigest = typeof account.uncertainRefreshDigest === 'string'
      && account.uncertainRefreshDigest !== ''
      ? account.uncertainRefreshDigest
      : undefined
    return {
      id: account.id,
      label: account.label,
      credential: account.credential,
      savedAtMs: now,
      ...(Object.keys(activeModels).length === 0 ? {} : { modelCooldowns: activeModels }),
      ...(cooldownUntilMs === undefined ? {} : { cooldownUntilMs }),
      ...(credentialDeadUntilMs === undefined ? {} : { credentialDeadUntilMs }),
      ...(revokedRefreshSha256 === undefined ? {} : { revokedRefreshSha256 }),
      ...(uncertainRefreshDigest === undefined ? {} : { uncertainRefreshDigest }),
    }
  })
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

/**
 * 抹掉一个账号在**每一个**存储世代里的记录（彻底删除的第二半）。
 *
 * 只删一行是不够的：`saveStoredAccounts` 每次都会把上一代整份写进 `.bak`，而
 * 隔离过的坏世代留在 `.corrupt-*`。凭据是明文 `accessToken` / `refreshToken`，
 * 所以"从池子里删掉"和"从磁盘上不存在"是两件事 —— 后者要求把这些副本一起重写。
 *
 * 就地重写而不是删除文件：`.bak` 是最后一代可救援的数据，删掉它等于让下一次损坏
 * 无处可退；这里只把它变成"不含这个账号"的一代。
 *
 * 读不懂的世代**不动**、只如实报告（`unresolved`）：宁可告诉用户"这个文件我没能
 * 清理"，也不要把一份可能还带着凭据的文件当成已处理。
 */
export async function scrubStoredAccount(
  path: string,
  accountId: string,
): Promise<{ rewritten: string[]; unresolved: string[] }> {
  const rewritten: string[] = []
  const unresolved: string[] = []
  if (accountId === '') return { rewritten, unresolved }
  const dir = dirname(path)
  const file = basename(path)
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error: unknown) {
    // 目录还不存在 = 这份存储从来没写过，也就没有凭据可清。
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { rewritten, unresolved }
    /*
      其余错误（EACCES / EPERM / ENOTDIR / 占用）一律是「读不出来」，不是「没有」。
      把它当空目录会让「彻底删除」报告凭据已清干净，而正本可能还在里面 —— 所以
      如实记进 `unresolved`，交给调用方告诉用户哪些没动。
    */
    unresolved.push(dir)
    return { rewritten, unresolved }
  }
  /*
    只认这个 store 自己的三个世代：正本、`.bak`、`.corrupt-*`。
    前缀必须带分隔点，避免把 `accounts.json.corrupt` 之外的邻居（例如
    `accounts-other.json`）误当成自己的。
  */
  const targets = names.filter(name =>
    name === file || name === `${file}.bak` || name.startsWith(`${file}.corrupt-`))
  for (const name of targets) {
    const target = join(dir, name)
    let text: string
    try {
      text = await readFile(target, 'utf8')
    } catch {
      unresolved.push(target)
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      unresolved.push(target)
      continue
    }
    const accounts = (parsed as { accounts?: unknown }).accounts
    if (!Array.isArray(accounts)) {
      unresolved.push(target)
      continue
    }
    const kept = accounts.filter(entry => (entry as { id?: unknown }).id !== accountId)
    if (kept.length === accounts.length) continue
    try {
      // Same shape `saveStoredAccounts` writes, so a later read cannot tell the
      // difference between a scrubbed generation and an original one.
      await replaceSecret(target, `${JSON.stringify({ ...(parsed as Record<string, unknown>), accounts: kept }, null, 2)}\n`)
      rewritten.push(target)
    } catch {
      unresolved.push(target)
    }
  }
  return { rewritten, unresolved }
}
