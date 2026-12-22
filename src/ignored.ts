/**
 * The permanent ignore list: accounts the user has thrown out of the pool.
 *
 * Distinct from `disabledAccountIds`, which is a ROTATION preference. A disabled
 * account stays on the card, can be switched back on, and its credential keeps
 * being read on every scan. Ignoring is a statement about the ACCOUNT — "this
 * one is not mine any more" — so an ignored account is skipped BEFORE its
 * credential is decrypted, never appears among the pool's accounts, and does not
 * come back when the desktop app writes a fresh `.info` file for it.
 *
 * It lives in a plugin-owned file rather than in the settings document for one
 * practical reason: the CLI has no settings service. `dsh-xdpool
 * ignore <id>` runs without a host, so a settings-only list could be written by
 * the card and never by the CLI. One file, read by both halves, keeps the two
 * views of "which accounts are ignored" identical by construction.
 *
 * @module dsh-xdpool/ignored
 */

import { randomBytes } from 'node:crypto'
import { readFile, rename, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { ensureSecretDir, writeSecretFile } from './file-perms.ts'
import type { PoolWebIgnoredAccount } from './status-paths.ts'

/** Directory holding this plugin's own state (imported snapshots, ignore list). */
export const PLUGIN_DATA_DIR_NAME = '.xdpool'

/** File holding the permanent ignore list, inside {@link pluginDataDir}. */
export const IGNORED_FILE_NAME = 'ignored.json'

/** One ignored account, as stored on disk and shown on the card. */
export type IgnoredAccount = PoolWebIgnoredAccount

/**
 * The DSH home directory, honouring the same override the host uses.
 *
 * Shared by the CLI and the host so both halves resolve the same file: an
 * `ignore` written from the terminal has to be visible to the running plugin,
 * which is only true if they agree on where "home" is.
 */
export function dshHome(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env['DSH_HOME']
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return join(homedir(), '.dsh')
}

/** This plugin's own state directory. */
export function pluginDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return dataRoots(env, homedir()).pool
}

/**
 * R5e（F16）：查找、写回、备份三张路径表的唯一来源。
 *
 * 两个根的历史分叉保持原样，不合并、不搬迁：
 *   - `pool`：账号池、忽略清单等所在，`<DSH home>/.xdpool`，未设置时是 `~/.dsh/.xdpool`；
 *   - `aggregate`：聚合配置所在，`DSH_HOME` 显式指定时与 `pool` 相同，未设置时是 `~/.xdpool`。
 * `DSH_HOME` 为空串或纯空白一律视为未设置 —— 之前聚合路径会变成“无路径”，
 * 备份也会漏掉它，而账号池早已按未设置处理。
 */
export interface DataRoots {
  pool: string
  aggregate: string
}

export function dataRoots(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): DataRoots {
  const fromEnv = env['DSH_HOME']
  const explicit = typeof fromEnv === 'string' && fromEnv.trim() !== '' ? fromEnv.trim() : undefined
  return {
    pool: join(explicit ?? join(home, '.dsh'), '.xdpool'),
    aggregate: join(explicit ?? home, '.xdpool'),
  }
}

/** Absolute path of the ignore list. */
export function ignoredIdsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(pluginDataDir(env), IGNORED_FILE_NAME)
}

/**
 * Normalize whatever the file holds into a clean list.
 *
 * Tolerant on purpose: this file is hand-editable and a malformed entry must not
 * take the pool down. An entry without a usable id is dropped; a missing label
 * falls back to the id so the card always has something to print.
 */
function normalize(raw: unknown): IgnoredAccount[] {
  if (typeof raw !== 'object' || raw === null) return []
  const entries = (raw as { accounts?: unknown }).accounts
  if (!Array.isArray(entries)) return []
  const out: IgnoredAccount[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Record<string, unknown>
    const id = typeof record['id'] === 'string' ? record['id'].trim() : ''
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    const label = typeof record['label'] === 'string' && record['label'].trim() !== ''
      ? record['label']
      : id
    const ignoredAt = typeof record['ignoredAt'] === 'string' ? record['ignoredAt'] : ''
    // 区域是后加的：老文件里没有，保持缺省，读取方按「两条 lane 都显示」兜底。
    const region = record['region'] === 'cn' || record['region'] === 'global'
      ? record['region']
      : undefined
    out.push({ id, label, ignoredAt, ...region === undefined ? {} : { region } })
  }
  return out
}

/**
 * Read the ignore list, tolerating every "no list yet" shape.
 *
 * A missing file, unreadable file, or invalid JSON all mean the same thing to
 * the caller — nothing is ignored — so none of them throws. The pool must be
 * able to start on a machine that has never ignored anything.
 */
export async function readIgnoredAccounts(path: string = ignoredIdsPath()): Promise<IgnoredAccount[]> {
  try {
    return normalize(JSON.parse(await readFile(path, 'utf8')) as unknown)
  } catch {
    return []
  }
}

/**
 * Synchronous read, for startup.
 *
 * The host applies the ignore list from inside `apply()`, which is synchronous,
 * and doing it there removes a startup race: an async load could resolve AFTER
 * the first account scan, which would let an ignored account slip into the pool
 * once per boot. The file is a few hundred bytes, so a blocking read at startup
 * costs nothing measurable.
 */
export function readIgnoredAccountsSync(path: string = ignoredIdsPath()): IgnoredAccount[] {
  try {
    return normalize(JSON.parse(readFileSync(path, 'utf8')) as unknown)
  } catch {
    return []
  }
}

/**
 * Replace the ignore list, atomically.
 *
 * Written to a sibling temp file and renamed over the target so a crash (or a
 * concurrent reader) can never observe a half-written document — the ignore
 * list is the only thing standing between a dead account and the rotation, and
 * a truncated file reads as "nothing is ignored", which would quietly put every
 * discarded account back in the pool.
 */
export async function writeIgnoredAccounts(
  accounts: readonly IgnoredAccount[],
  path: string = ignoredIdsPath(),
): Promise<void> {
  const payload = JSON.stringify({ version: 1, accounts }, null, 2)
  // Create the directory the TARGET lives in, not the default one: tests (and
  // any future caller) pass an explicit path, and creating the wrong directory
  // would leave the write to fail with ENOENT.
  //
  // Owner-only, same as the account store: this list records which accounts the
  // user removed, i.e. it is a map of their identities. Nothing here is a token,
  // but it is still not something another local user should read.
  await ensureSecretDir(dirname(path))
  // A fixed `<path>.tmp` was shared by every writer: the card and the CLI (or two
  // cards in two windows) could write the same temp file and then race the
  // rename, so one of them failed with ENOENT after the other had already moved
  // the file, or published a payload the other was still writing. A per-writer
  // name — pid plus 64 random bits — removes the shared resource entirely.
  const temp = `${path}.${String(process.pid)}.${randomBytes(8).toString('hex')}.tmp`
  await writeSecretFile(temp, `${payload}\n`)
  try {
    await rename(temp, path)
  } catch (error) {
    // A rename can still lose (locked target, directory replaced). Remove this
    // writer's temp file before rethrowing: the earlier failure mode left an
    // orphan next to the list, and every retry added another one.
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Add one account to the ignore list, preserving the rest.
 *
 * A read-modify-write rather than a wholesale replace: the card and the CLI can
 * both be open, and each request names exactly one account, so re-writing the
 * whole list from a stale view would drop the other side's edits.
 */
export async function ignoreAccount(
  account: { id: string; label?: string; region?: 'cn' | 'global' },
  path: string = ignoredIdsPath(),
): Promise<IgnoredAccount[]> {
  const current = await readIgnoredAccounts(path)
  if (current.some(entry => entry.id === account.id)) return current
  const next = [
    ...current,
    {
      id: account.id,
      label: account.label ?? account.id,
      ignoredAt: new Date().toISOString(),
      ...account.region === undefined ? {} : { region: account.region },
    },
  ]
  await writeIgnoredAccounts(next, path)
  return next
}

/** Drop one account from the ignore list. Returns the resulting list. */
export async function unignoreAccount(
  accountId: string,
  path: string = ignoredIdsPath(),
): Promise<IgnoredAccount[]> {
  const current = await readIgnoredAccounts(path)
  const next = current.filter(entry => entry.id !== accountId)
  if (next.length !== current.length) await writeIgnoredAccounts(next, path)
  return next
}
