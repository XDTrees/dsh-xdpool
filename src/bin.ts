/**
 * Command-line diagnostics and account management.
 *
 *   dsh plugin --profile desktop exec dsh-xdpool <command>
 *
 * The CLI is packaged as a separate entry (`lib/bin.js`) and must stay free of
 * host-injected optional-peer imports: it runs standalone, before any argument
 * is parsed, so a single side-effect import of `@earendil-works/pi-ai` made
 * every command die with ERR_MODULE_NOT_FOUND.
 *
 * @module dsh-xdpool/bin
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { homedir, platform } from 'node:os'
import { join, resolve } from 'node:path'
import {
  defaultDesktopAuthDirs,
  parseWorkBuddyAuth,
  WORKBUDDY_LIVE_FILENAME,
  workbuddyAccountId,
} from './accounts.ts'
import { WORKBUDDY_APP_EXECUTABLE_ENV, workbuddyAppExecutableCandidates } from './at-rest.ts'
import { createCore } from './index.ts'
import { ACCOUNTS_FILE_NAME } from './account-store.ts'
import { adoptSignedInAccount, ignoreAccount, readIgnoredAccounts, unignoreAccount, unpurgeAccount } from './ignored.ts'
import { noteWorkBuddyReloginWindow } from './workbuddy-auth-policy.ts'
import { purgeAccountLocally } from './account-purge.ts'
import { readPreferredId, writePreferredId } from './preferred.ts'
import { formatRates, formatStatus } from './status.ts'
import { POOL_VERSION } from './version.ts'
import { regionOf } from './upstream.ts'
import { MagpieControlClient } from './backend/magpie-client.ts'
import { readPairing, writePairing } from './backend/pairing-store.ts'
import { applyMigration, exportMagpieSnapshot, planMigration, readAggregateFile, type CommandRunner } from './backend/migration.ts'

/** Directory holding imported account snapshots. */
const ACCOUNT_DIR_NAME = '.xdpool'

/**
 * Assemble the runtime for a CLI command, with the ignore list applied.
 *
 * Every command goes through here rather than calling `createCore()` directly,
 * so a command can never accidentally act on an account the user has thrown out
 * — `checkin all` collecting a reward for a discarded account would be exactly
 * the kind of silent surprise the ignore feature exists to prevent.
 */
async function cliCore() {
  const core = createCore()
  const ignored = await readIgnoredAccounts()
  // 与桌面端同一份语义：墓碑（`purgedAt`）必须原样交给池子，否则 CLI 这条链
  // 会把「已彻底删除」当成普通忽略，下一次落盘就把旧凭据行写回去。
  core.pool.applyIgnored(ignored)
  return core
}

/** Snapshot files are named by the md5 prefix of their key, so any key is safe. */
function snapshotPath(key: string, dir: string): string {
  return join(dir, `${createHash('md5').update(key).digest('hex').slice(0, 8)}.info`)
}

function dshHome(): string {
  const fromEnv = process.env['DSH_HOME']
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return join(homedir(), '.dsh')
}

function accountDir(): string {
  return join(dshHome(), ACCOUNT_DIR_NAME)
}

function usage(): string {
  return [
    'dsh-xdpool — multi-account WorkBuddy provider for DeepSeek Harness',
    '',
    'Usage: dsh-xdpool <command> [options]',
    '',
    'Commands:',
    '  status              Account pool, credits, and shim state (add --credits, --json, --rates)',
    '  doctor              Diagnose discovery, cooldowns, and upstream reachability',
    '  accounts            List discovered accounts (add --json)',
    '  unlock              Remove a leftover account-store lock after reporting its owner',
    '  import <key>        Snapshot the current desktop login as <key> (add --force)',
    '  remove <key>        Delete one imported snapshot',
    '  ignore <acct>       Drop an account from the pool for good (id or label)',
    '  unignore <acct>     Put an ignored account back into the pool',
    '  purge <acct>        Delete an ignored account LOCAL credentials + leave a tombstone',
    '  unpurge <acct>      Clear that tombstone (the account stays removed until `unignore`)',
    '  ignored             List the accounts dropped from the pool (add --json)',
    '  prefer <acct>       Try one account first (id or label); `none` clears it',
    '  preferred           Show which account is preferred, if any',
    '  login               Guide for adding another account (desktop app is single-sign-in)',
    '  checkin [all|<acct>] Daily check-in: report status, or collect with `all` / a label',
    '  reset               Clear all rate-limit cooldowns immediately',
    '  magpie-status       Show the XDPool Bridge connection (add --json)',
    '  magpie-pair         Pair this DSH with Magpie; prints the 6-digit code (add --url)',
    '  magpie-migrate      Plan XDPool API-key providers -> Magpie (add --apply to import)',
    '  magpie-export       Export a read-only Magpie accounts/quotas snapshot',
    '',
    'Options:',
    '  --json              Machine-readable output',
    '  --credits           Query remaining credits (read-only; does not consume)',
    '  --rates             Show per-model credit multipliers',
    '  --force             Overwrite an existing snapshot',
  ].join('\n')
}

/** Live auth files, in probe order. */
function liveCandidates(): string[] {
  const fromEnv = process.env['WORKBUDDY_AUTH_FILE']
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return [resolve(fromEnv.trim())]
  return defaultDesktopAuthDirs().map(dir => join(dir, WORKBUDDY_LIVE_FILENAME))
}

async function readJsonFile(path: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown
  } catch {
    return undefined
  }
}

async function commandStatus(args: string[]): Promise<number> {
  const asJson = args.includes('--json')
  const withCredits = args.includes('--credits')
  const withRates = args.includes('--rates')
  const core = await cliCore()
  const accounts = await core.pool.scan()

  const status = {
    ok: accounts.length > 0,
    accounts: accounts.map(account => {
      const now = Date.now()
      const modelCooling = Object.entries(account.modelCooldowns)
        .filter(([, until]) => until > now)
        .map(([modelId, until]) => ({ modelId, until: new Date(until).toISOString() }))
      return {
        id: account.id,
        label: account.label,
        domain: account.credential.domain,
        ...account.credential.expiresAtMs === 0
          ? {}
          : { expiresAt: new Date(account.credential.expiresAtMs).toISOString() },
        cooling: account.cooldownUntilMs > now,
        ...modelCooling.length === 0 ? {} : { modelCooldowns: modelCooling },
        rateLimitHits: account.rateLimitHits,
        sourcePath: account.credential.sourcePath,
      }
    }),
    cooling: accounts.filter(account => account.cooldownUntilMs > Date.now()).length,
    models: core.catalogs.cn.current().map(model => ({ id: model.id, name: model.name, multiplier: model.multiplier })),
    shim: { running: false },
  }

  if (asJson) {
    console.log(JSON.stringify(status, null, 2))
  } else {
    console.log(
      `WorkBuddy XD Pool: ${status.accounts.length} account(s), ${status.cooling} cooling\n` +
        status.accounts
          .map(account => {
            const flag = account.cooling ? '⏸ ' : '▶ '
            const hits = account.rateLimitHits > 0 ? ` (hits ${account.rateLimitHits})` : ''
            const modelCooling = (account.modelCooldowns ?? [])
              .map(mc => `\n    model-cool: ${mc.modelId} until ${mc.until}`)
              .join('')
            return `${flag}${account.label}  [${account.domain || 'cn'}]${hits}\n    ${account.sourcePath}${modelCooling}`
          })
          .join('\n'),
    )
  }

  if (withRates) console.log(`\n${formatRates(status as never)}`)
  if (withCredits) {
    const first = accounts.find(account => account.cooldownUntilMs <= Date.now())
    if (first === undefined) {
      console.log('\nCredits: skipped (every account is cooling down)')
    } else {
      try {
        const credits = await core.client.fetchCredits(first.credential)
        console.log(`\nCredits for ${first.label}: ` + JSON.stringify(credits))
      } catch (error: unknown) {
        console.log(`\nCredits for ${first.label}: query failed — ${String(error).slice(0, 200)}`)
      }
    }
  }
  return status.ok ? 0 : 1
}

/**
 * Daily check-in from the terminal.
 *
 * `checkin` with no argument reports every account's status; `checkin all`
 * collects wherever a reward is still available, and `checkin <label>` targets
 * one account. A collection is never attempted twice for the same account on
 * the same day — the status is re-read first and an already-collected account
 * is reported as such.
 */
async function commandCheckin(args: string[]): Promise<number> {
  const asJson = args.includes('--json')
  const target = args.find(arg => !arg.startsWith('--'))
  const core = await cliCore()
  const accounts = await core.pool.scan()
  if (accounts.length === 0) {
    console.error('No WorkBuddy account discovered. Sign in with the WorkBuddy desktop app first.')
    return 1
  }

  const wanted = target === undefined || target === 'all'
    ? core.pool.list()
    : core.pool.list().filter(account => account.label === target || account.id === target || account.id.startsWith(target))
  if (wanted.length === 0) {
    console.error(`No account matches "${target}". Run \`accounts\` to list labels.`)
    return 1
  }

  const rows: {
    label: string
    active: boolean
    alreadyCheckedIn: boolean
    streakDays: number
    claimed?: number
    error?: string
  }[] = []

  for (const account of wanted) {
    const row = { label: account.label, active: false, alreadyCheckedIn: false, streakDays: 0 } as typeof rows[number]
    try {
      const status = await core.client.fetchCheckinStatus(account.credential)
      row.active = status.active
      row.alreadyCheckedIn = status.todayCheckedIn
      row.streakDays = status.streakDays
      const shouldClaim = target !== undefined && status.active && !status.todayCheckedIn
      if (shouldClaim) {
        const claim = await core.client.claimDailyCheckin(account.credential)
        row.claimed = claim.credit
        row.streakDays = claim.streakDays
        row.alreadyCheckedIn = true
      }
    } catch (error: unknown) {
      row.error = String(error).slice(0, 200)
    }
    rows.push(row)
  }

  if (asJson) {
    console.log(JSON.stringify(rows, null, 2))
    return rows.every(row => row.error === undefined) ? 0 : 1
  }

  console.log('Daily check-in:')
  for (const row of rows) {
    if (row.error !== undefined) {
      console.log(`  ! ${row.label}: query failed — ${row.error}`)
      continue
    }
    if (!row.active) {
      console.log(`  – ${row.label}: no check-in activity`)
      continue
    }
    if (row.claimed !== undefined) {
      console.log(`  + ${row.label}: collected ${row.claimed} credit(s) (streak ${row.streakDays})`)
      continue
    }
    console.log(row.alreadyCheckedIn
      ? `  ✓ ${row.label}: already checked in today (streak ${row.streakDays})`
      : `  · ${row.label}: not checked in today — run \`checkin all\` to collect`)
  }
  if (target === undefined) console.log('\nAdd `all` (or an account label) to collect.')
  return rows.every(row => row.error === undefined) ? 0 : 1
}

async function commandDoctor(): Promise<number> {
  const lines: string[] = []
  let healthy = true

  lines.push(`dsh-xdpool doctor`)
  lines.push(`  platform : ${platform()}`)
  lines.push(`  dsh home : ${dshHome()}`)
  lines.push('')

  lines.push('Credential discovery:')
  for (const candidate of liveCandidates()) {
    const raw = await readJsonFile(candidate)
    // readJsonFile already parses; re-serialize so the parser sees text.
    const credential =
      raw === undefined ? undefined : parseWorkBuddyAuth(JSON.stringify(raw), candidate)
    lines.push(`  ${credential === undefined ? '✗' : '✓'} ${candidate}`)
  }

  const dirs = defaultDesktopAuthDirs()
  for (const dir of dirs) {
    const { readdir } = await import('node:fs/promises')
    let names: string[] = []
    try {
      names = await readdir(dir)
    } catch {
      // A platform alternate that this machine does not use is not a fault.
      lines.push(`  - ${dir} (absent)`)
      continue
    }
    const snapshots = names.filter(name => name.startsWith('workbuddy-desktop.') && name.endsWith('.info'))
    lines.push(`  ✓ ${dir} → ${snapshots.length} snapshot(s)`)
  }

  lines.push('')
  const core = await cliCore()
  const accounts = await core.pool.scan()
  lines.push(`Accounts discovered: ${accounts.length}`)
  if (accounts.length === 0) {
    healthy = false
    lines.push('  ✗ none — sign in on the WorkBuddy desktop app, then run `import <key>`')
  }
  for (const account of accounts) {
    const state = account.cooldownUntilMs > Date.now() ? 'cooling' : 'ready'
    lines.push(`  ✓ ${account.label} (${state}, hits ${account.rateLimitHits})`)
  }

  lines.push('')
  lines.push(`Imported snapshots: ${accountDir()}`)
  const { readdir: readdir2 } = await import('node:fs/promises')
  let imported: string[] = []
  try {
    imported = (await readdir2(accountDir())).filter(name => name.endsWith('.json'))
  } catch {
    /* directory may not exist yet */
  }
  lines.push(imported.length === 0 ? '  (none)' : imported.map(name => `  ✓ ${name}`).join('\n'))

  // Desktop-app discovery. Printed verbatim, and that is the point: this is the
  // diagnostic for "the app is installed but the plugin cannot find it", and
  // the failure mode is usually a path that looks WRONG in a specific way — a
  // mojibake path from a non-UTF-8 console, a truncated one, or one pointing at
  // a directory that no longer exists. Showing the resolved strings (rather
  // than a count) is what makes those visible at a glance.
  lines.push('')
  lines.push('WorkBuddy desktop app:')
  const override = process.env[WORKBUDDY_APP_EXECUTABLE_ENV]?.trim()
  if (override !== undefined && override !== '') {
    lines.push(`  env ${WORKBUDDY_APP_EXECUTABLE_ENV} = ${override}`)
  }
  let candidates: string[] = []
  try {
    candidates = workbuddyAppExecutableCandidates()
  } catch (error: unknown) {
    lines.push(`  ✗ candidate probe threw: ${error instanceof Error ? error.message : String(error)}`)
  }
  let firstExisting: string | undefined
  for (const candidate of candidates) {
    const exists = existsSync(candidate)
    if (exists && firstExisting === undefined) firstExisting = candidate
    lines.push(`  ${exists ? '✓' : '·'} ${candidate}`)
  }
  lines.push(`  probed ${candidates.length} candidate path(s)`)
  if (firstExisting === undefined) {
    healthy = false
    lines.push(
      '  ✗ no WorkBuddy desktop executable found at any probed path.',
    )
    lines.push(
      '    If the app IS installed, set WORKBUDDY_APP_EXECUTABLE to its full .exe path',
    )
    lines.push(
      '    (or put that line in $DSH_HOME/.env) and restart DSH. A path shown above that',
    )
    lines.push(
      '    looks like mojibake (e.g. "???" for a Chinese folder) indicates the registry',
    )
    lines.push(
      '    value could not be decoded on this machine — please report it with the line.',
    )
  } else {
    lines.push(`  ✓ using ${firstExisting}`)
  }

  console.log(lines.join('\n'))
  return healthy ? 0 : 1
}

/**
 * Remove a leftover account-store lock.
 *
 * The transaction writes its owner (pid, host) into the lock file and reclaims
 * a provably dead owner on its own. This command covers what that rule cannot:
 * a lock whose owner record never made it to disk (an older build, or a crash
 * between create and record), or a lock whose owner belongs to another host.
 *
 * It never removes a lock owned by the running process, and it prints what it
 * found first, so a user pasting the output gives enough to reconstruct what
 * happened.
 */
async function commandUnlock(args: string[]): Promise<number> {
  const asJson = args.includes('--json')
  const lockPath = join(accountDir(), `${ACCOUNTS_FILE_NAME}.lock`)
  let raw: string
  try {
    raw = await readFile(lockPath, 'utf8')
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      console.log(asJson
        ? JSON.stringify({ lock: lockPath, present: false })
        : `No account-store lock at ${lockPath}.`)
      return 0
    }
    throw error
  }
  let owner: { pid?: number; host?: string; startedAt?: string } | undefined
  try {
    owner = JSON.parse(raw) as typeof owner
  } catch {
    owner = undefined
  }
  if (owner?.pid === process.pid) {
    console.error(`Refusing to remove ${lockPath}: it is owned by this process (pid ${process.pid}).`)
    return 1
  }
  await unlink(lockPath)
  const described = owner?.pid === undefined
    ? 'no owner record'
    : `pid ${owner.pid} on ${owner.host} since ${owner.startedAt}`
  console.log(asJson
    ? JSON.stringify({ lock: lockPath, removed: true, owner, described })
    : `Removed account-store lock ${lockPath} (${described}).`)
  return 0
}

async function commandImport(args: string[]): Promise<number> {
  const positional = args.filter(arg => !arg.startsWith('--'))
  const key = positional[0]
  if (key === undefined) {
    console.error('usage: dsh-xdpool import <key> [--force]')
    return 2
  }
  const force = args.includes('--force')

  let source: string | undefined
  for (const candidate of liveCandidates()) {
    const raw = await readJsonFile(candidate)
    if (raw === undefined) continue
    if (parseWorkBuddyAuth(JSON.stringify(raw), candidate) !== undefined) {
      source = candidate
      break
    }
  }
  if (source === undefined) {
    console.error(
      'No signed-in WorkBuddy desktop session found. Sign in on the desktop app first\n' +
        `(looked in: ${liveCandidates().join(', ')})`,
    )
    return 1
  }

  const dir = accountDir()
  await mkdir(dir, { recursive: true })
  const target = snapshotPath(key, dir)

  const { access } = await import('node:fs/promises')
  let exists = false
  try {
    await access(target)
    exists = true
  } catch {
    /* not present */
  }
  if (exists && !force) {
    console.error(`Snapshot "${key}" already exists. Re-run with --force to overwrite.`)
    return 1
  }

  await copyFile(source, target)
  const text = await readFile(target, 'utf8')
  const credential = parseWorkBuddyAuth(text, target)
  /*
    `import` 是三条「显式添加」路径里唯一由本进程亲手写凭据的一条：既然用户主动把
    这个账号导回来了，忽略清单与墓碑都该让路 —— 否则 purge 之后这台机器上再也没有
    任何加号的办法（卡片按设计不展示墓碑行）。被动扫描不走这里，语义不变。
  */
  if (credential !== undefined) {
    const adopted = await adoptSignedInAccount(workbuddyAccountId(credential))
    // CLI 独立进程内的 30 分钟滑动窗口重登告警（后端计数 + 终端提示，不改 UI）。
    const relogin = noteWorkBuddyReloginWindow(workbuddyAccountId(credential))
    if (relogin.warning !== undefined) console.error(`Warning: ${relogin.warning}`)
    if (adopted.readmitted) {
      console.log(adopted.hadTombstone
        ? '  Cleared the 「彻底删除」 tombstone for this account; it can rejoin the pool.'
        : '  Cleared its 「已移出」 entry; it can rejoin the pool.')
    }
  }
  const label =
    credential === undefined ? 'unknown' : (credential.nickname ?? 'WorkBuddy') + `#${workbuddyAccountId(credential).slice(0, 8)}`
  console.log(`Imported "${key}" → ${label}\n  saved: ${target}`)
  return 0
}

async function commandRemove(args: string[]): Promise<number> {
  const key = args.filter(arg => !arg.startsWith('--'))[0]
  if (key === undefined) {
    console.error('usage: dsh-xdpool remove <key>')
    return 2
  }
  const target = snapshotPath(key, accountDir())
  const { unlink } = await import('node:fs/promises')
  try {
    await unlink(target)
    console.log(`Removed snapshot "${key}"`)
    return 0
  } catch {
    console.error(`No snapshot named "${key}"`)
    return 1
  }
}

/**
 * Throw one account out of the pool for good, or take it back.
 *
 * The target may be a full account id (as `accounts --json` prints it) or any
 * unambiguous fragment of the label, so the user does not have to copy a hash.
 * The id is what gets stored — a label can change when the account is renamed,
 * and an ignore list keyed by a mutable label would silently stop matching.
 */
async function commandIgnore(args: string[], ignored: boolean): Promise<number> {
  const verb = ignored ? 'ignore' : 'unignore'
  const target = args.filter(arg => !arg.startsWith('--'))[0]
  if (target === undefined) {
    console.error(`usage: dsh-xdpool ${verb} <account-id|label>`)
    return 2
  }

  const core = await cliCore()
  const accounts = await core.pool.scan()
  const current = await readIgnoredAccounts()

  if (!ignored) {
    // Restoring works off the IGNORE LIST, not the pool: an ignored account is
    // absent from `scan()` by definition, so looking it up there could never
    // find the one account the user wants back.
    const match = current.find(entry => entry.id === target)
      ?? current.find(entry => entry.label === target)
      ?? current.find(entry => entry.id.startsWith(target))
    if (match === undefined) {
      console.error(`No ignored account matches "${target}". Run \`ignored\` to list them.`)
      return 1
    }
    await unignoreAccount(match.id)
    console.log(`Restored ${match.label} (${match.id}). It rejoins the pool on the next scan.`)
    return 0
  }

  const matches = accounts.filter(account =>
    account.id === target
    || account.label === target
    || account.id.startsWith(target)
    || account.label.includes(target))
  if (matches.length === 0) {
    console.error(`No account matches "${target}". Run \`accounts\` to list them.`)
    return 1
  }
  if (matches.length > 1) {
    console.error(`"${target}" matches ${matches.length} accounts; use the full id:\n`
      + matches.map(account => `  ${account.id}  ${account.label}`).join('\n'))
    return 1
  }
  const account = matches[0]!
  await ignoreAccount({ id: account.id, label: account.label, region: regionOf(account.credential.domain) })
  console.log(
    `Ignored ${account.label} (${account.id}).\n`
    + '  Its credential is no longer read and it will not rejoin the pool, even if the\n'
    + '  desktop app signs it in again. Undo with: '
    + `dsh-xdpool unignore ${account.id}`,
  )
  return 0
}

/**
 * 彻底删除一个「已移出」账号的本地凭据。
 *
 * 与 `ignore` 的分界线是**可逆性**：ignore 只是读侧过滤，凭据仍在 `accounts.json`
 * （明文 token）、上一代 `.bak` 和插件的快照副本里；purge 把这三处一起清掉。
 *
 * 它默认只作用于已经 ignore 过的账号 —— purge 是"移出"的第二段，不是绕过它的捷径。
 * 一条也没匹配到时如实报错，不猜。
 */
async function commandPurge(args: string[]): Promise<number> {
  const target = args.filter(arg => !arg.startsWith('--'))[0]
  if (target === undefined) {
    console.error('usage: dsh-xdpool purge <account-id|label>')
    return 2
  }
  const core = await cliCore()
  const accounts = await core.pool.scan()
  const ignoredList = await readIgnoredAccounts()
  const matches = [
    ...ignoredList.filter(entry => entry.id === target
      || entry.label === target
      || entry.id.startsWith(target)),
    ...accounts.filter(account => account.id === target
      || account.label === target
      || account.id.startsWith(target)),
  ]
  const match = matches[0]
  if (match === undefined) {
    console.error(`No account matches "${target}". Run \`accounts\` / \`ignored\` to list them.`)
    return 1
  }
  if (matches.length > 1 && matches.some(entry => entry.id !== match.id)) {
    console.error(`"${target}" matches ${String(matches.length)} accounts; use the full id:\n`
      + matches.map(entry => `  ${entry.id}  ${entry.label}`).join('\n'))
    return 1
  }
  const result = await purgeAccountLocally(core.pool, match.id, { label: match.label })
  const lines = [
    `Purged ${match.label} (${match.id}).`,
    `  store generations rewritten: ${result.rewritten.length === 0 ? 'none (nothing left to scrub)' : result.rewritten.join(', ')}`,
    `  snapshot copies deleted:     ${result.deleted.length === 0 ? 'none' : result.deleted.join(', ')}`,
  ]
  if (result.unresolved.length > 0) {
    lines.push(`  NOT touched (could not identify as this account): ${result.unresolved.join(', ')}`)
  }
  lines.push(
    '  A tombstone stays in ignored.json so the next scan cannot read it back.',
    `  Undo: \`unpurge ${match.id}\`, then \`unignore ${match.id}\` — the credential is gone, so sign in again.`,
    '  The server-side sign-in was NOT revoked. Sign out in the official WorkBuddy client if you need that.',
  )
  console.log(lines.join('\n'))
  return 0
}

/**
 * 解除墓碑：仍算「已移出」，但允许再被 `unignore` 放回池子。
 *
 * 这一步与 `unignore` 分开，是为了不让人在"恢复"时顺手把一次不可逆删除也撤销掉。
 */
async function commandUnpurge(args: string[]): Promise<number> {
  const target = args.filter(arg => !arg.startsWith('--'))[0]
  if (target === undefined) {
    console.error('usage: dsh-xdpool unpurge <account-id|label>')
    return 2
  }
  const ignoredList = await readIgnoredAccounts()
  const match = ignoredList.find(entry => entry.id === target
    || entry.label === target
    || entry.id.startsWith(target))
  if (match === undefined) {
    console.error(`No ignored account matches "${target}". Run \`ignored\` to list them.`)
    return 1
  }
  if (match.purgedAt === undefined) {
    console.log(`${match.label} (${match.id}) is not purged; nothing to clear.`)
    return 0
  }
  await unpurgeAccount(match.id)
  console.log(
    `Cleared the purge tombstone for ${match.label} (${match.id}).\n`
    + '  It is still ignored, and its credential is gone: sign in again, then '
    + `\`unignore ${match.id}\` to put it back in the pool.`,
  )
  return 0
}

/** List the accounts currently thrown out of the pool. */
async function commandIgnored(args: string[]): Promise<number> {
  const asJson = args.includes('--json')
  const ignored = await readIgnoredAccounts()
  if (asJson) {
    console.log(JSON.stringify(ignored, null, 2))
    return 0
  }
  if (ignored.length === 0) {
    console.log('No accounts are ignored. Use `ignore <account-id|label>` to drop one.')
    return 0
  }
  console.log(ignored.map(entry => entry.purgedAt === undefined
    ? `⛔ ${entry.label}  (${entry.id})`
    : `🗑  ${entry.label}  (${entry.id})  purged ${entry.purgedAt}`).join('\n'))
  return 0
}

/**
 * Name the account to try first, or hand the choice back to the strategy.
 *
 * The target may be a full account id (as `accounts --json` prints it) or any
 * unambiguous fragment of the label, so the user does not have to copy a hash.
 * The id is what gets stored — a label can change when the account is renamed,
 * and a pin keyed by a mutable label would silently stop matching.
 *
 * `none` clears the pin. It is checked BEFORE the lookup because there is no
 * state that could make clearing wrong: a user whose pinned account has since
 * been ignored has no other way to reach "stop preferring it" from a terminal,
 * so requiring the account to still exist would strand the command exactly when
 * it is needed most.
 */
async function commandPrefer(args: string[]): Promise<number> {
  const target = args.filter(arg => !arg.startsWith('--'))[0]
  if (target === undefined) {
    console.error('usage: dsh-xdpool prefer <account-id|label>|none')
    return 2
  }
  if (target === 'none') {
    await writePreferredId(undefined)
    console.log('Cleared the preferred account. The distribution strategy decides again.')
    return 0
  }

  const core = await cliCore()
  const accounts = await core.pool.scan()
  const matches = accounts.filter(account =>
    account.id === target
    || account.label === target
    || account.id.startsWith(target)
    || account.label.includes(target))
  if (matches.length === 0) {
    console.error(`No account matches "${target}". Run \`accounts\` to list them.`)
    return 1
  }
  if (matches.length > 1) {
    console.error(`"${target}" matches ${matches.length} accounts; use the full id:\n`
      + matches.map(account => `  ${account.id}  ${account.label}`).join('\n'))
    return 1
  }
  const account = matches[0]!
  await writePreferredId(account.id)
  console.log(
    `Preferred ${account.label} (${account.id}).\n`
    + '  It is tried first while it stays healthy; when it goes into cooldown, runs out\n'
    + '  of credits, or is signed out, the pool falls back to your distribution setting.\n'
    + '  This survives restarts. Undo with: dsh-xdpool prefer none',
  )
  return 0
}

/** Print which account is pinned, if any. */
async function commandPreferred(): Promise<number> {
  const pinned = await readPreferredId()
  if (pinned === undefined) {
    console.log('No account is preferred; the distribution strategy decides. '
      + 'Set one with: dsh-xdpool prefer <account-id|label>')
    return 0
  }
  const core = await cliCore()
  const known = core.pool.list().find(account => account.id === pinned)
  console.log(known === undefined
    ? `Preferred account ${pinned} is not in the pool right now (ignored, signed out, or not scanned in). `
      + 'It is inert until it returns. Clear it with: dsh-xdpool prefer none'
    : `Preferred ${known.label} (${known.id}). Clear it with: dsh-xdpool prefer none`)
  return 0
}

function commandLogin(): number {
  console.log(
    [
      'Adding another WorkBuddy account',
      '',
      'The WorkBuddy desktop app holds one signed-in account at a time, so each',
      'additional account is captured as a snapshot after you switch login:',
      '',
      '  1. Open the WorkBuddy desktop app and sign in (scan the QR code).',
      '  2. Run:  dsh plugin --profile desktop exec dsh-xdpool import <key>',
      '  3. Sign in with the next account in the desktop app.',
      '  4. Run the import command again with a different <key>.',
      '  5. Restart DSH Desktop; every imported account joins the rotation pool.',
      '',
      'Snapshots live in ' + accountDir() + ' and store the desktop app\'s tokens',
      'verbatim — protect that directory like a password.',
    ].join('\n'),
  )
  return 0
}

async function commandReset(): Promise<number> {
  const core = await cliCore()
  await core.pool.scan()
  core.pool.resetCooldowns()
  console.log('Cleared all rate-limit cooldowns.')
  return 0
}

async function commandAccounts(args: string[]): Promise<number> {
  const asJson = args.includes('--json')
  const core = await cliCore()
  const accounts = await core.pool.scan()
  // Read the ignore list too. An ignored account is absent from `scan()` by
  // design, so without this line it would simply vanish from the output and the
  // user would have no way to tell "removed on purpose" from "not discovered".
  const ignored = await readIgnoredAccounts()
  if (asJson) {
    console.log(
      JSON.stringify(
        [
          ...accounts.map(account => ({
            id: account.id,
            label: account.label,
            cooling: account.cooldownUntilMs > Date.now(),
            rateLimitHits: account.rateLimitHits,
          })),
          ...ignored.map(entry => ({
            id: entry.id,
            label: entry.label,
            ignored: true,
            ignoredAt: entry.ignoredAt,
          })),
        ],
        null,
        2,
      ),
    )
  } else if (accounts.length === 0 && ignored.length === 0) {
    console.log('No imported accounts. Run `import <key>` after signing in on the desktop app.')
  } else {
    const lines = accounts.map(account => `${account.cooldownUntilMs > Date.now() ? '⏸' : '▶'} ${account.label}`)
    if (ignored.length > 0) {
      lines.push(...ignored.map(entry => `⛔ ${entry.label}  (removed; \`unignore ${entry.id}\` to restore)`))
    }
    console.log(lines.join('\n'))
  }
  return 0
}

function argValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

interface PairingFile {
  version: 1
  controlUrl: string
  token: string
  clientId?: string
  savedAt: string
}

async function commandMagpieStatus(args: string[]): Promise<number> {
  const pairing = readPairing()
  if (pairing === undefined) {
    console.error('未配对。先运行 `magpie-pair`，在 Magpie 的 XDPool Bridge 页面输入配对码。')
    return 1
  }
  const client = new MagpieControlClient({ baseUrl: pairing.controlUrl, token: pairing.token })
  const health = await client.health()
  if (args.includes('--json')) {
    console.log(JSON.stringify({ controlUrl: pairing.controlUrl, paired: true, health }, null, 2))
    return 0
  }
  console.log(`XDPool Bridge: ${pairing.controlUrl}`)
  console.log(`协议: ${health.service.protocol}  Magpie Gateway: ${health.gateway.baseUrl}`)
  console.log(`Gateway ${health.gateway.online ? '在线' : '离线'}${health.gateway.version === undefined ? '' : `  v${health.gateway.version}`}`)
  return health.gateway.online ? 0 : 1
}

async function commandMagpiePair(args: string[]): Promise<number> {
  const url = argValue(args, '--url') ?? readPairing()?.controlUrl ?? 'http://127.0.0.1:3477'
  const client = new MagpieControlClient({ baseUrl: url })
  const challenge = await client.startPairing('DSH XDPool', POOL_VERSION)
  console.log(`配对已发起：${url}`)
  console.log(`在 Magpie 的 XDPool Bridge 页面输入配对码：${challenge.code}`)
  console.log(`请求 ${challenge.requestId}，过期时间 ${challenge.expiresAt}`)
  const deadline = Date.now() + 5 * 60_000
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2000))
    const status = await client.pairStatus(challenge.requestId)
    if (status.status === 'approved' && status.token !== undefined) {
      const pairing: PairingFile = {
        version: 1,
        controlUrl: client.baseUrl,
        token: status.token,
        ...(status.clientId === undefined ? {} : { clientId: status.clientId }),
        savedAt: new Date().toISOString(),
      }
      writePairing(pairing)
      console.log('配对成功，token 已保存到 DSH 自己的 .xdpool/magpie-pairing.json。')
      return 0
    }
    if (status.status === 'denied' || status.status === 'expired') {
      console.error(`配对${status.status === 'denied' ? '被拒绝' : '已过期'}，请重新运行 magpie-pair。`)
      return 1
    }
  }
  console.error('配对超时（5 分钟）。')
  return 1
}

function magpieCliRunner(): CommandRunner {
  return {
    run(args, options) {
      return new Promise((resolve) => {
        const child = spawn('magpie', args, { windowsHide: true })
        let stdout = ''
        let stderr = ''
        child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
        child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
        child.on('error', (error) => resolve({ ok: false, stdout, stderr: `${stderr}${error.message}` }))
        child.on('close', (code) => resolve({ ok: code === 0, stdout, stderr }))
        if (options?.stdin !== undefined) child.stdin?.end(options.stdin)
        else child.stdin?.end()
      })
    },
  }
}

async function commandMagpieMigrate(args: string[]): Promise<number> {
  const pairing = readPairing()
  if (pairing === undefined) {
    console.error('未配对，无法读取 Magpie 现有账号。先运行 `magpie-pair`。')
    return 1
  }
  const aggregatePath = argValue(args, '--aggregate') ?? join(accountDir(), 'aggregate.json')
  const aggregate = readAggregateFile(aggregatePath)
  const client = new MagpieControlClient({ baseUrl: pairing.controlUrl, token: pairing.token })
  const magpieAccounts = await client.accounts()
  const plan = planMigration({ aggregate, aggregatePath, magpieAccounts })
  console.log(`迁移计划：import=${plan.counts.import} skip=${plan.counts.skip} conflict=${plan.counts.conflict} unsupported=${plan.counts.unsupported}`)
  for (const item of plan.items) {
    console.log(`  [${item.decision}] ${item.providerId}: ${item.reason}`)
  }
  if (!args.includes('--apply')) {
    console.log('这是 dry-run。确认后加 --apply；导入前会备份 aggregate.json，使用 Magpie 官方 CLI 写入。')
    return 0
  }
  const result = await applyMigration({
    plan,
    aggregate,
    aggregatePath,
    dshDataDir: accountDir(),
    runner: magpieCliRunner(),
    confirm: true,
  })
  console.log(`已导入: ${result.imported.join(', ') || '(none)'}`)
  console.log(`跳过: ${result.skipped.join(', ') || '(none)'}`)
  for (const warning of result.warnings) console.warn(`提示: ${warning}`)
  if (result.failed.length > 0) {
    for (const failure of result.failed) console.error(`失败 ${failure.providerId}: ${failure.error}`)
  }
  console.log(`备份目录: ${result.backup?.dir ?? '(none)'}`)
  return result.ok ? 0 : 1
}

async function commandMagpieExport(args: string[]): Promise<number> {
  const pairing = readPairing()
  if (pairing === undefined) {
    console.error('未配对，无法导出 Magpie 数据。先运行 `magpie-pair`。')
    return 1
  }
  const client = new MagpieControlClient({ baseUrl: pairing.controlUrl, token: pairing.token })
  const [accounts, quotas] = await Promise.all([client.accounts(), client.quotas()])
  const path = exportMagpieSnapshot({ accounts, quotas, outputDir: accountDir() })
  console.log(`已导出 ${accounts.length} 个账号、${quotas.length} 条额度记录（不含凭据）：${path}`)
  return 0
}

/** Entry point; returns the process exit code. */
export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv
  switch (command) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      console.log(usage())
      return 0
    case 'status':
      return commandStatus(rest)
    case 'doctor':
      return commandDoctor()
    case 'accounts':
      return commandAccounts(rest)
    case 'unlock':
      return commandUnlock(rest)
    case 'import':
      return commandImport(rest)
    case 'remove':
      return commandRemove(rest)
    case 'ignore':
      return commandIgnore(rest, true)
    case 'unignore':
      return commandIgnore(rest, false)
    case 'purge':
      return commandPurge(rest)
    case 'unpurge':
      return commandUnpurge(rest)
    case 'ignored':
      return commandIgnored(rest)
    case 'prefer':
      return commandPrefer(rest)
    case 'preferred':
      return commandPreferred()
    case 'login':
      return commandLogin()
    case 'logout':
      return commandRemove(['default', ...rest])
    case 'reset':
      return commandReset()
    case 'checkin':
      return commandCheckin(rest)
    case 'magpie-status':
      return commandMagpieStatus(rest)
    case 'magpie-pair':
      return commandMagpiePair(rest)
    case 'magpie-migrate':
      return commandMagpieMigrate(rest)
    case 'magpie-export':
      return commandMagpieExport(rest)
    default:
      console.error(`unknown command: ${command}\n\n${usage()}`)
      return 2
  }
}

main(process.argv.slice(2)).then(
  code => process.exit(code),
  (error: unknown) => {
    console.error(error)
    process.exit(1)
  },
)

export { writeFile }
