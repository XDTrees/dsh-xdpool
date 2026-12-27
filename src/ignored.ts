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
    /**
     * 墓碑必须原样透传。
     *
     * `normalize()` 是每一次写入的必经之路（`writeIgnoredAccounts` 收的是
     * `IgnoredAccount[]`，而所有读改写都从这里过）。漏掉这个字段就等于：用户点一次
     * 「彻底删除」，下一次任何一端写清单（卡片、CLI、另一条 lane）都会把
     * `purgedAt` 洗掉 —— 墓碑消失，账号在下次扫描时原样回来。
     */
    const purgedAt = typeof record['purgedAt'] === 'string' && record['purgedAt'].trim() !== ''
      ? record['purgedAt']
      : undefined
    out.push({
      id,
      label,
      ignoredAt,
      ...region === undefined ? {} : { region },
      ...purgedAt === undefined ? {} : { purgedAt },
    })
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

/**
 * 已「彻底删除」的账号不能被普通 `unignore` 悄悄解禁。
 *
 * 墓碑的目的就是阻断回扫；如果 `unignore` 顺手把它清掉，那么一次误点「恢复」就会让
 * 账号带着旧凭据回来 —— 用户按的是「放回池子」，不是「撤销删除」。要真的撤销，必须
 * 显式走 `unpurgeAccount()`（CLI `unpurge`）。
 */
export class PurgedAccountError extends Error {
  /**
   * 显式字段，不写 `constructor(readonly accountId: string, …)`。
   *
   * Node 26 的 TypeScript "strip-only" 模式不支持参数属性（`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`），
   * 而这个模块会被 CLI 与测试里的子进程**直接**加载源码，不经打包器 —— 用了参数属性，
   * 那些进程会在 import 阶段就崩掉。
   */
  readonly accountId: string

  constructor(accountId: string, message: string) {
    super(message)
    this.name = 'PurgedAccountError'
    this.accountId = accountId
  }
}

/**
 * Drop one account from the ignore list. Returns the resulting list.
 *
 * `allowPurged` 是一次显式授权：只有「先 unpurge 再 unignore」这条链才该传它。
 */
export async function unignoreAccount(
  accountId: string,
  path: string = ignoredIdsPath(),
  options: { allowPurged?: boolean } = {},
): Promise<IgnoredAccount[]> {
  const current = await readIgnoredAccounts(path)
  const target = current.find(entry => entry.id === accountId)
  if (target?.purgedAt !== undefined && options.allowPurged !== true) {
    throw new PurgedAccountError(
      accountId,
      '这个账号已被彻底删除，凭据也已从本机清理；先执行「解除墓碑」（CLI: unpurge）再恢复。',
    )
  }
  const next = current.filter(entry => entry.id !== accountId)
  if (next.length !== current.length) await writeIgnoredAccounts(next, path)
  return next
}

/**
 * 把一条忽略记录升级成墓碑，并返回新的清单。
 *
 * 记录本身**故意保留**：它是唯一还在阻断「下次扫描把账号读回来」的东西。已经存在的
 * 行只补 `purgedAt`，不重置 `ignoredAt`（那会篡改"什么时候移出的"这个事实）。
 */
export async function purgeIgnoredAccount(
  account: { id: string; label?: string; region?: 'cn' | 'global' },
  path: string = ignoredIdsPath(),
): Promise<IgnoredAccount[]> {
  const current = await readIgnoredAccounts(path)
  const at = new Date().toISOString()
  const existing = current.find(entry => entry.id === account.id)
  if (existing === undefined) {
    const next = [
      ...current,
      {
        id: account.id,
        label: account.label ?? account.id,
        ignoredAt: at,
        ...account.region === undefined ? {} : { region: account.region },
        purgedAt: at,
      },
    ]
    await writeIgnoredAccounts(next, path)
    return next
  }
  const next = current.map(entry => entry.id === account.id
    ? { ...entry, purgedAt: entry.purgedAt ?? at }
    : entry)
  await writeIgnoredAccounts(next, path)
  return next
}

/**
 * 解除墓碑：只清 `purgedAt`，**不动**忽略状态。
 *
 * 结果是「仍被移出，但可以被恢复」。不顺手恢复账号，是因为恢复要重扫、还可能因为
 * 凭据已被清理而失败 —— 那是 `unignore` 那条路要如实报告的事。
 */
export async function unpurgeAccount(
  accountId: string,
  path: string = ignoredIdsPath(),
): Promise<IgnoredAccount[]> {
  const current = await readIgnoredAccounts(path)
  const target = current.find(entry => entry.id === accountId)
  if (target === undefined || target.purgedAt === undefined) return current
  const next = current.map(entry => {
    if (entry.id !== accountId) return entry
    const cleared = { ...entry }
    delete cleared.purgedAt
    return cleared
  })
  await writeIgnoredAccounts(next, path)
  return next
}

/** 显式重新登录之后的解除结果。 */
export interface AdoptSignedInResult {
  /** 清单里本来就有这条记录，因此已经解除。 */
  readmitted: boolean
  /** 解除的是一条墓碑（`purgedAt`）：凭据曾被清理，这次是重新授权换来的。 */
  hadTombstone: boolean
}

/**
 * 用户**显式重新登录/添加**了这个账号：解除它的「已移出」与墓碑。
 *
 * 为什么需要这条豁免：purge 之后卡片按设计不再展示这一行，用户唯一的「加回来」
 * 办法就是重新登录一次。但墓碑恰恰挡住的正是这条重登 —— 扫描读到同一身份就跳过，
 * 于是「重新登录了却还是加不上」。
 *
 * 边界必须说清楚：**只有显式发起的登录/导入**（扫码成功、OAuth 回调、`import`）
 * 才允许走这里。被动 `scan()`、桌面端自动重写凭据、普通「重新扫描」都**不能**
 * 调用它 —— 否则「彻底删除」就等于没有做，密钥轮换或后台刷新都会把账号带回来。
 *
 * 忽略与墓碑一次写掉：分两步删同一个 id 时，中间那次崩溃会留下「既不忽略也不
 * 墓碑」的半截清单，下一次扫描就把账号读回来 —— 那正是这个函数要防的事。
 */
export async function adoptSignedInAccount(
  accountId: string,
  path: string = ignoredIdsPath(),
): Promise<AdoptSignedInResult> {
  const id = accountId.trim()
  if (id === '') return { readmitted: false, hadTombstone: false }
  const current = await readIgnoredAccounts(path)
  const target = current.find(entry => entry.id === id)
  if (target === undefined) return { readmitted: false, hadTombstone: false }
  const next = current.filter(entry => entry.id !== id)
  await writeIgnoredAccounts(next, path)
  return { readmitted: true, hadTombstone: target.purgedAt !== undefined }
}
