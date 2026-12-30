/**
 * P4 · One-way `local -> Magpie` account handoff state machine.
 *
 * Design invariants (SIX IRON RULES):
 *  1. NEVER revokes or logs out upstream sessions — ports do not even define a
 *     revoke/logout method. The upstream token is never invalidated by handoff.
 *  2. NEVER writes or deletes external/shared credential files (such as
 *     `workbuddy-desktop.info`). Path guards only allow:
 *       - private local snapshot deletion matching `^[a-f0-9]{8}\.info$` in `dataDir`,
 *       - `ignored.json` inside `dataDir` (tombstones with `purgedAt`),
 *       - private backup/journal JSON inside `dataDir/handoff-backup/`.
 *  3. Partial failure is isolated: ONLY receipts with outcome `'imported'` or
 *     `'merged_existing'` freeze their matching `sourceAccountId`. `'failed'`,
 *     missing receipts (upstream omitted an account), or unrecognised outcomes
 *     stay completely untouched. After 72h, only the frozen successful subset
 *     can be purged (and only if Magpie hosting is re-confirmed healthy).
 *  4. Local cleanup NEVER runs before 72h grace elapses OR when Magpie handshake /
 *     hosting health is not confirmed at sweep time (injectable clock + port).
 *  5. Triggering requires `runMode === 'local'` AND a strict loopback
 *     `controlUrl` (`http://127.0.0.1` / `localhost` / `[::1]`, no userinfo).
 *     Remote/non-loopback control URLs are rejected before any Bridge port call.
 *  6. Private backups use `0o700` directories and `0o600` files. On Win32 (where
 *     POSIX mode bits are not enforced), protection relies on inheriting the
 *     current user's private `.xdpool` directory ACL (current user SID only);
 *     this module never shells out to `icacls` or external commands.
 *
 * Does NOT modify legacy `src/backend/migration.ts` and never calls `client.auth.set`.
 */
import { readFileSync } from 'node:fs'
import { chmod, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { POOL_MAGPIE_MIGRATION_HANDOFF_PATH } from '../status-paths.ts'
import { ProtocolError, assertControlBase, isLoopbackUrl } from './protocol.ts'
import { MagpieControlError, type ImportReceipt, type MagpieControlClient } from './magpie-client.ts'
import { freezeHandoffAccountId, isHandoffFrozenAccount } from './handoff-freeze.ts'
export {
  handoffFrozenAccountSnapshot,
  isHandoffFrozenAccount,
  resetHandoffFrozenRegistryForTests,
} from './handoff-freeze.ts'

export const HANDOFF_GRACE_PERIOD_MS = 72 * 60 * 60 * 1000 // 72 hours
export const HANDOFF_BACKUP_DIR_NAME = 'handoff-backup'
export const HANDOFF_JOURNAL_FILE_NAME = 'migration-handoff-journal.json'
export const HANDOFF_IGNORED_FILE_NAME = 'ignored.json'
export const LOCAL_SNAPSHOT_FILE_RE = /^[a-f0-9]{8}\.info$/u

export const HANDOFF_PERMISSION_POLICY = Object.freeze({
  dirMode: 0o700,
  fileMode: 0o600,
  posix: '目录 0o700 / 文件 0o600（仅属主可读、目录可进入），写入后在 POSIX 上显式 chmod 覆盖旧文件宽松权限',
  win32: 'Win32 不支持 POSIX mode：依赖限制当前 Windows 用户（SID）访问的私有 .xdpool 目录 ACL 继承保护私有备份，不执行外部 icacls 命令',
})

export interface HandoffCandidateAccount {
  id: string
  provider?: string
  label?: string
  region?: 'cn' | 'global'
  externalId?: string
  /** Candidate local snapshot filename; ONLY `^[a-f0-9]{8}\.info$` is ever accepted for local purge. */
  snapshotFileName?: string
}

export interface HandoffBridgePort {
  openImportSession(): Promise<{ importToken: string; expiresAt: string; ttlMs: number }>
  importAccounts(importToken: string, accounts: readonly Record<string, unknown>[]): Promise<ImportReceipt[]>
  /** Re-confirm at purge time that Bridge handshake is healthy and Magpie still hosts the account. */
  confirmManagedHealthy(entry: FrozenHandoffRecord): Promise<boolean>
}

export interface HandoffLocalStatePort {
  /** Freeze local refresh, check-in and routing for this account. Must NOT log out upstream. */
  freeze(sourceAccountId: string): void | Promise<void>
  isFrozen(sourceAccountId: string): boolean
  /** Remove the account from local pool storage (called ONLY at post-grace local cleanup). */
  removeFromPool(sourceAccountId: string): void | Promise<void>
}

export interface HandoffFsPort {
  ensureDir(dir: string, mode: number): Promise<void>
  readFile(file: string): Promise<string | null>
  writeFile(file: string, content: string, mode: number): Promise<void>
  unlinkFile(file: string): Promise<void>
}

export type HandoffEntryState = 'frozen' | 'purged'

export interface FrozenHandoffRecord {
  sourceAccountId: string
  state: HandoffEntryState
  outcome: 'imported' | 'merged_existing'
  magpieAccountId?: string
  label: string
  provider?: string
  region?: 'cn' | 'global'
  snapshotFileName?: string
  frozenAt: string
  purgeAfter: string
  purgedAt?: string
  lastBlockReason?: string
}

export interface HandoffJournal {
  version: 1
  entries: FrozenHandoffRecord[]
}

export interface HandoffStartReport {
  ok: true
  mode: 'local'
  controlUrl: string
  gracePeriodMs: number
  counts: { requested: number; succeeded: number; failed: number; noReceipt: number; frozenNow: number }
  frozenIds: string[]
  failedIds: string[]
  noReceiptIds: string[]
  entries: FrozenHandoffRecord[]
  permissionPolicy: typeof HANDOFF_PERMISSION_POLICY
}

export interface HandoffPurgeReport {
  ok: true
  purgedIds: string[]
  skipped: Array<{ sourceAccountId: string; reason: string }>
}

export interface HandoffStatusReport {
  mode: string
  gracePeriodMs: number
  frozenCount: number
  purgedCount: number
  entries: FrozenHandoffRecord[]
  permissionPolicy: typeof HANDOFF_PERMISSION_POLICY
}

export class MigrationHandoffError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus = 400,
  ) {
    super(message)
    this.name = 'MigrationHandoffError'
  }
}

export interface MigrationHandoffOptions {
  dataDir: string
  getRunMode: () => string
  getControlUrl: () => string
  bridge: HandoffBridgePort
  local: HandoffLocalStatePort
  fs: HandoffFsPort
  now?: () => number
  gracePeriodMs?: number
}

// ---------------------------------------------------------------------------
// Pure path helpers & allowlist guards (OS-separator agnostic)
// ---------------------------------------------------------------------------

function normalizeSlashes(p: string): string {
  return p.replace(/\\/gu, '/')
}

function trimTrailingSlashes(p: string): string {
  return p.replace(/\/+$/u, '')
}

function baseName(p: string): string {
  const n = normalizeSlashes(p)
  const idx = n.lastIndexOf('/')
  return idx >= 0 ? n.slice(idx + 1) : n
}

function parentDir(p: string): string {
  const n = normalizeSlashes(p)
  const idx = n.lastIndexOf('/')
  return idx >= 0 ? n.slice(0, idx) : ''
}

function safeChild(base: string, child: string): string {
  if (child === '' || child === '.' || child === '..' || child.includes('..') || child.includes('/') || child.includes('\\') || child.includes('\0')) {
    throw new MigrationHandoffError('UNSAFE_HANDOFF_PATH', `拒绝不安全的子路径片段：${child}`, 500)
  }
  return `${trimTrailingSlashes(normalizeSlashes(base))}/${child}`
}

function sanitizeBackupFileStem(id: string): string {
  const clean = id.replace(/[^a-zA-Z0-9._-]/gu, '_')
  if (clean === '' || clean === '.' || clean === '..' || clean.startsWith('.')) return `id-${Buffer.from(id, 'utf8').toString('hex').slice(0, 16)}`
  return clean.slice(0, 96)
}

// ---------------------------------------------------------------------------
// State machine
// ---------------------------------------------------------------------------

export function createMigrationHandoff(options: MigrationHandoffOptions) {
  const now = options.now ?? (() => Date.now())
  const gracePeriodMs = options.gracePeriodMs ?? HANDOFF_GRACE_PERIOD_MS
  const dataDir = trimTrailingSlashes(normalizeSlashes(options.dataDir))
  const backupDir = safeChild(dataDir, HANDOFF_BACKUP_DIR_NAME)
  const journalPath = safeChild(backupDir, HANDOFF_JOURNAL_FILE_NAME)
  const ignoredPath = safeChild(dataDir, HANDOFF_IGNORED_FILE_NAME)
  let journalCache: HandoffJournal | null = null
  let startFlight: Promise<HandoffStartReport> | null = null

  function assertWritePathAllowed(file: string): void {
    const parent = parentDir(file)
    const base = baseName(file)
    // Rule 2 guard: never write any `.info` file (neither workbuddy-desktop.info nor snapshots).
    if (base.endsWith('.info')) {
      throw new MigrationHandoffError('UNSAFE_HANDOFF_PATH', `禁止写入外部/快照 .info 文件：${base}`, 500)
    }
    const isIgnored = file === ignoredPath && parent === dataDir && base === HANDOFF_IGNORED_FILE_NAME
    const isBackupFile = parent === backupDir && /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.json$/u.test(base) && !base.startsWith('.')
    if (!isIgnored && !isBackupFile) {
      throw new MigrationHandoffError('UNSAFE_HANDOFF_PATH', `路径不在私有备份白名单内：${file}`, 500)
    }
  }

  function assertUnlinkPathAllowed(file: string): void {
    const parent = parentDir(file)
    const base = baseName(file)
    if (parent !== dataDir || !LOCAL_SNAPSHOT_FILE_RE.test(base)) {
      throw new MigrationHandoffError('UNSAFE_HANDOFF_PATH', `只允许删除本地私有 8 位十六进制快照文件，拒绝：${file}`, 500)
    }
  }

  async function writeGuarded(file: string, content: string): Promise<void> {
    assertWritePathAllowed(file)
    const dir = parentDir(file)
    await options.fs.ensureDir(dir, HANDOFF_PERMISSION_POLICY.dirMode)
    await options.fs.writeFile(file, content, HANDOFF_PERMISSION_POLICY.fileMode)
  }

  async function loadJournal(): Promise<HandoffJournal> {
    if (journalCache !== null) return journalCache
    let parsed: unknown = null
    try {
      const raw = await options.fs.readFile(journalPath)
      if (raw !== null && raw !== '') parsed = JSON.parse(raw)
    } catch {
      parsed = null
    }
    const entries: FrozenHandoffRecord[] = []
    const seen = new Set<string>()
    if (parsed !== null && typeof parsed === 'object' && Array.isArray((parsed as { entries?: unknown }).entries)) {
      for (const row of (parsed as { entries: unknown[] }).entries) {
        if (row === null || typeof row !== 'object') continue
        const r = row as Record<string, unknown>
        const id = typeof r.sourceAccountId === 'string' ? r.sourceAccountId : ''
        if (id === '' || seen.has(id)) continue
        if (r.state !== 'frozen' && r.state !== 'purged') continue
        if (typeof r.frozenAt !== 'string' || typeof r.purgeAfter !== 'string') continue
        seen.add(id)
        entries.push({
          sourceAccountId: id,
          state: r.state,
          outcome: r.outcome === 'imported' ? 'imported' : 'merged_existing',
          ...(typeof r.magpieAccountId === 'string' ? { magpieAccountId: r.magpieAccountId } : {}),
          label: typeof r.label === 'string' && r.label !== '' ? r.label : id,
          ...(typeof r.provider === 'string' ? { provider: r.provider } : {}),
          ...(r.region === 'cn' || r.region === 'global' ? { region: r.region } : {}),
          ...(typeof r.snapshotFileName === 'string' && LOCAL_SNAPSHOT_FILE_RE.test(r.snapshotFileName) ? { snapshotFileName: r.snapshotFileName } : {}),
          frozenAt: r.frozenAt,
          purgeAfter: r.purgeAfter,
          ...(typeof r.purgedAt === 'string' ? { purgedAt: r.purgedAt } : {}),
          ...(typeof r.lastBlockReason === 'string' ? { lastBlockReason: r.lastBlockReason } : {}),
        })
      }
    }
    journalCache = { version: 1, entries }
    for (const entry of entries) freezeHandoffAccountId(entry.sourceAccountId)
    return journalCache
  }

  async function saveJournal(journal: HandoffJournal): Promise<void> {
    await writeGuarded(journalPath, `${JSON.stringify(journal, null, 2)}\n`)
  }

  function assertLocalLoopbackStart(): string {
    if (options.getRunMode() !== 'local') {
      throw new MigrationHandoffError('MIGRATION_REQUIRES_LOCAL_MODE', `迁出仅允许在 local 模式触发（当前模式：${options.getRunMode()}）`, 403)
    }
    return assertLoopbackControlOrThrow()
  }

  function assertLoopbackControlOrThrow(): string {
    try {
      return assertControlBase(options.getControlUrl())
    } catch (error) {
      if (error instanceof ProtocolError) {
        throw new MigrationHandoffError('NON_LOOPBACK_CONTROL_URL', '拒绝在非回环控制面地址上执行账号迁出（仅限 http://127.0.0.1 / localhost / [::1]）', 400)
      }
      throw error
    }
  }

  async function readIgnoredRows(): Promise<Array<Record<string, unknown>>> {
    try {
      const raw = await options.fs.readFile(ignoredPath)
      if (raw === null || raw.trim() === '') return []
      const parsed = JSON.parse(raw) as { accounts?: unknown }
      if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.accounts)) return []
      return parsed.accounts.filter((row): row is Record<string, unknown> => row !== null && typeof row === 'object')
    } catch {
      return []
    }
  }

  async function writePurgedTombstone(record: FrozenHandoffRecord, purgedAtIso: string): Promise<void> {
    const rows = await readIgnoredRows()
    const existingIndex = rows.findIndex((row) => row.id === record.sourceAccountId)
    if (existingIndex >= 0) {
      const prev = rows[existingIndex]!
      rows[existingIndex] = {
        ...prev,
        id: record.sourceAccountId,
        label: typeof prev.label === 'string' && prev.label !== '' ? prev.label : record.label,
        ignoredAt: typeof prev.ignoredAt === 'string' && prev.ignoredAt !== '' ? prev.ignoredAt : record.frozenAt,
        purgedAt: typeof prev.purgedAt === 'string' && prev.purgedAt !== '' ? prev.purgedAt : purgedAtIso,
        ...(prev.region !== undefined ? {} : record.region !== undefined ? { region: record.region } : {}),
      }
    } else {
      rows.push({
        id: record.sourceAccountId,
        label: record.label,
        ignoredAt: record.frozenAt,
        purgedAt: purgedAtIso,
        ...(record.region !== undefined ? { region: record.region } : {}),
      })
    }
    // Write `ignored.json` via guard (0o600). Existing rows for unrelated accounts are preserved verbatim.
    await writeGuarded(ignoredPath, `${JSON.stringify({ accounts: rows }, null, 2)}\n`)
  }

  async function runStart(input: { accounts: readonly HandoffCandidateAccount[]; sourceAccountIds?: readonly string[] }): Promise<HandoffStartReport> {
    const controlUrl = assertLocalLoopbackStart()
    if (!Array.isArray(input.accounts) || input.accounts.length === 0) {
      throw new MigrationHandoffError('EMPTY_HANDOFF_SELECTION', '未指定要迁出的本地账号', 400)
    }
    const allowIds = input.sourceAccountIds !== undefined ? new Set(input.sourceAccountIds) : null
    const candidates: HandoffCandidateAccount[] = []
    const seenCandidate = new Set<string>()
    for (const item of input.accounts) {
      if (item === null || typeof item !== 'object' || typeof item.id !== 'string' || item.id.trim() === '') continue
      if (allowIds !== null && !allowIds.has(item.id)) continue
      if (seenCandidate.has(item.id)) continue
      seenCandidate.add(item.id)
      candidates.push(item)
    }
    if (candidates.length === 0) {
      throw new MigrationHandoffError('EMPTY_HANDOFF_SELECTION', '筛选后没有可迁出的本地账号', 400)
    }

    const journal = await loadJournal()
    const alreadyTracked = new Set(journal.entries.map((entry) => entry.sourceAccountId))
    const effectiveCandidates = candidates.filter((c) => !alreadyTracked.has(c.id))
    if (effectiveCandidates.length === 0) {
      const frozenIds = journal.entries.filter((e) => e.state === 'frozen').map((e) => e.sourceAccountId)
      return {
        ok: true,
        mode: 'local',
        controlUrl,
        gracePeriodMs,
        counts: { requested: candidates.length, succeeded: 0, failed: 0, noReceipt: 0, frozenNow: 0 },
        frozenIds: [],
        failedIds: [],
        noReceiptIds: [],
        entries: journal.entries.filter((e) => frozenIds.includes(e.sourceAccountId)),
        permissionPolicy: HANDOFF_PERMISSION_POLICY,
      }
    }

    // Open ONE short-lived (90s) one-shot session and submit ONE batch (consumes token once).
    const session = await options.bridge.openImportSession()
    if (typeof session?.importToken !== 'string' || session.importToken === '') {
      throw new MigrationHandoffError('IMPORT_SESSION_INVALID', 'Bridge import/session 未返回有效 importToken', 502)
    }
    const importItems = effectiveCandidates.map((c) => ({
      sourceAccountId: c.id,
      provider: typeof c.provider === 'string' && c.provider !== '' ? c.provider : 'workbuddy',
      ...(typeof c.label === 'string' && c.label !== '' ? { label: c.label } : {}),
      ...(typeof c.externalId === 'string' && c.externalId !== '' ? { externalId: c.externalId } : {}),
    }))

    // If Bridge throws (network/410/403/429), nothing below runs: ZERO local freeze / ZERO file mutation.
    const rawReceipts = await options.bridge.importAccounts(session.importToken, importItems)

    const candidateIds = new Set(effectiveCandidates.map((c) => c.id))
    const receiptById = new Map<string, ImportReceipt>()
    for (const r of Array.isArray(rawReceipts) ? rawReceipts : []) {
      if (r === null || typeof r !== 'object' || typeof r.sourceAccountId !== 'string') continue
      if (!candidateIds.has(r.sourceAccountId) || receiptById.has(r.sourceAccountId)) continue
      receiptById.set(r.sourceAccountId, r)
    }

    const frozenNowRecords: FrozenHandoffRecord[] = []
    const failedIds: string[] = []
    const noReceiptIds: string[] = []
    let importedCount = 0
    let mergedCount = 0

    for (const candidate of effectiveCandidates) {
      const receipt = receiptById.get(candidate.id)
      const okOutcome = receipt?.outcome === 'imported' || receipt?.outcome === 'merged_existing'
      if (receipt === undefined) {
        // Upstream returned no receipt for this account -> treat as untouched, NEVER freeze.
        noReceiptIds.push(candidate.id)
        continue
      }
      if (!okOutcome) {
        failedIds.push(candidate.id)
        continue
      }
      const nowMs = now()
      const nowIso = new Date(nowMs).toISOString()
      const purgeAfterIso = new Date(nowMs + gracePeriodMs).toISOString()
      const label = (typeof candidate.label === 'string' && candidate.label !== '' ? candidate.label : undefined)
        ?? (receipt.magpieAccountId !== undefined && receipt.magpieAccountId !== '' ? receipt.magpieAccountId : undefined)
        ?? candidate.id

      const record: FrozenHandoffRecord = {
        sourceAccountId: candidate.id,
        state: 'frozen',
        outcome: receipt.outcome === 'imported' ? 'imported' : 'merged_existing',
        ...(receipt.magpieAccountId !== undefined && receipt.magpieAccountId !== '' ? { magpieAccountId: receipt.magpieAccountId } : {}),
        label,
        ...(candidate.provider !== undefined ? { provider: candidate.provider } : {}),
        ...(candidate.region !== undefined ? { region: candidate.region } : {}),
        ...(candidate.snapshotFileName !== undefined && LOCAL_SNAPSHOT_FILE_RE.test(candidate.snapshotFileName)
          ? { snapshotFileName: candidate.snapshotFileName }
          : {}),
        frozenAt: nowIso,
        purgeAfter: purgeAfterIso,
      }

      // 1) Persist private backup BEFORE (and together with) local freeze so rollback evidence exists first.
      const backupFile = safeChild(backupDir, `${sanitizeBackupFileStem(candidate.id)}.json`)
      await writeGuarded(backupFile, `${JSON.stringify({
        version: 1,
        record,
        backedUpAt: nowIso,
        permissionPolicy: HANDOFF_PERMISSION_POLICY,
      }, null, 2)}\n`)

      // 2) Freeze ONLY local refresh / check-in / routing. Never revoke or log out upstream.
      await options.local.freeze(candidate.id)
      journal.entries.push(record)
      frozenNowRecords.push(record)
      if (receipt.outcome === 'imported') importedCount += 1
      else mergedCount += 1
    }

    await saveJournal(journal)

    const succeeded = importedCount + mergedCount
    return {
      ok: true,
      mode: 'local',
      controlUrl,
      gracePeriodMs,
      counts: {
        requested: effectiveCandidates.length,
        succeeded,
        failed: failedIds.length,
        noReceipt: noReceiptIds.length,
        frozenNow: frozenNowRecords.length,
      },
      frozenIds: frozenNowRecords.map((r) => r.sourceAccountId),
      failedIds,
      noReceiptIds,
      entries: journal.entries.map((r) => ({ ...r })),
      permissionPolicy: HANDOFF_PERMISSION_POLICY,
    }
  }

  return {
    isFrozen(sourceAccountId: string): boolean {
      if (journalCache === null) return false
      return journalCache.entries.some((entry) => entry.sourceAccountId === sourceAccountId && entry.state === 'frozen')
    },

    status(): HandoffStatusReport {
      const entries = journalCache?.entries.map((entry) => ({ ...entry })) ?? []
      return {
        mode: options.getRunMode(),
        gracePeriodMs,
        frozenCount: entries.filter((e) => e.state === 'frozen').length,
        purgedCount: entries.filter((e) => e.state === 'purged').length,
        entries,
        permissionPolicy: HANDOFF_PERMISSION_POLICY,
      }
    },

    async loadStatus(): Promise<HandoffStatusReport> {
      const journal = await loadJournal()
      return {
        mode: options.getRunMode(),
        gracePeriodMs,
        frozenCount: journal.entries.filter((e) => e.state === 'frozen').length,
        purgedCount: journal.entries.filter((e) => e.state === 'purged').length,
        entries: journal.entries.map((e) => ({ ...e })),
        permissionPolicy: HANDOFF_PERMISSION_POLICY,
      }
    },

    async startHandoff(input: { accounts: readonly HandoffCandidateAccount[]; sourceAccountIds?: readonly string[] }): Promise<HandoffStartReport> {
      if (startFlight !== null) {
        throw new MigrationHandoffError('MIGRATION_IN_PROGRESS', '已有迁出批次正在执行，请等待完成后再操作', 409)
      }
      startFlight = runStart(input).finally(() => { startFlight = null })
      return startFlight
    },

    /**
     * Sweep frozen entries: ONLY when >= 72h have elapsed AND Bridge/Magpie hosting
     * is confirmed healthy right now, clean local private files and write `purgedAt`
     * tombstones into `ignored.json`. Never touches failed/unreceipted accounts.
     */
    async purgeExpired(): Promise<HandoffPurgeReport> {
      assertLoopbackControlOrThrow()
      const journal = await loadJournal()
      const nowMs = now()
      const purgedIds: string[] = []
      const skipped: Array<{ sourceAccountId: string; reason: string }> = []
      let journalDirty = false

      for (const entry of journal.entries) {
        if (entry.state !== 'frozen') continue
        const purgeAfterMs = Date.parse(entry.purgeAfter)
        if (!Number.isFinite(purgeAfterMs) || nowMs < purgeAfterMs) {
          skipped.push({ sourceAccountId: entry.sourceAccountId, reason: 'GRACE_PERIOD_NOT_ELAPSED' })
          continue
        }
        let hostingConfirmed = false
        try {
          hostingConfirmed = (await options.bridge.confirmManagedHealthy(entry)) === true
        } catch {
          hostingConfirmed = false
        }
        if (!hostingConfirmed) {
          entry.lastBlockReason = 'MAGPIE_HOSTING_NOT_CONFIRMED'
          journalDirty = true
          skipped.push({ sourceAccountId: entry.sourceAccountId, reason: 'MAGPIE_HOSTING_NOT_CONFIRMED' })
          continue
        }

        // Purely LOCAL cleanup — never calls any remote revoke/logout endpoint.
        // 1) Remove private local snapshot copy ONLY if filename matches `^[a-f0-9]{8}\.info$`.
        if (entry.snapshotFileName !== undefined && LOCAL_SNAPSHOT_FILE_RE.test(entry.snapshotFileName)) {
          const target = safeChild(dataDir, entry.snapshotFileName)
          assertUnlinkPathAllowed(target)
          try { await options.fs.unlinkFile(target) } catch { /* ENOENT or already absent is fine */ }
        }
        // 2) Remove from local pool store via injected local-state port.
        await options.local.removeFromPool(entry.sourceAccountId)
        // 3) Persist `purgedAt` tombstone in `ignored.json` (preserving other rows & existing purgedAt).
        const purgedAtIso = new Date(nowMs).toISOString()
        await writePurgedTombstone(entry, purgedAtIso)

        entry.state = 'purged'
        entry.purgedAt = purgedAtIso
        delete entry.lastBlockReason
        journalDirty = true
        purgedIds.push(entry.sourceAccountId)
      }

      if (journalDirty) await saveJournal(journal)
      return { ok: true, purgedIds, skipped }
    },
  }
}

export type MigrationHandoffMachine = ReturnType<typeof createMigrationHandoff>

// ---------------------------------------------------------------------------
// Module-level freeze registry (queried by Local lane refresh/checkin/routing)
// ---------------------------------------------------------------------------

/**
 * Synchronously restore the module-level freeze registry from the persisted handoff journal.
 * Used at DSH startup before async loadStatus() settles; read-only and never throws.
 */
export function restoreHandoffFrozenRegistrySync(dataDir: string): number {
  try {
    const dir = trimTrailingSlashes(normalizeSlashes(dataDir))
    const journalPath = safeChild(safeChild(dir, HANDOFF_BACKUP_DIR_NAME), HANDOFF_JOURNAL_FILE_NAME)
    const parsed = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries?: unknown }
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) return 0
    let restored = 0
    for (const row of parsed.entries) {
      if (row === null || typeof row !== 'object') continue
      const r = row as { sourceAccountId?: unknown; state?: unknown }
      if (typeof r.sourceAccountId !== 'string' || r.sourceAccountId === '') continue
      if (r.state !== 'frozen' && r.state !== 'purged') continue
      freezeHandoffAccountId(r.sourceAccountId)
      restored += 1
    }
    return restored
  } catch {
    return 0
  }
}

/** Default local-state port: disables local refresh/checkin/routing via the shared freeze registry. */
export function createRegistryLocalStatePort(hooks?: {
  onFreeze?: (sourceAccountId: string) => void | Promise<void>
  onRemoveFromPool?: (sourceAccountId: string) => void | Promise<void>
}): HandoffLocalStatePort {
  return {
    async freeze(sourceAccountId) {
      freezeHandoffAccountId(sourceAccountId)
      await hooks?.onFreeze?.(sourceAccountId)
    },
    isFrozen: isHandoffFrozenAccount,
    async removeFromPool(sourceAccountId) {
      // Purged accounts remain frozen permanently (never unfrozen back into rotation).
      freezeHandoffAccountId(sourceAccountId)
      await hooks?.onRemoveFromPool?.(sourceAccountId)
    },
  }
}

// ---------------------------------------------------------------------------
// Bridge client adapter & default Node fs port
// ---------------------------------------------------------------------------

/** Adapt P2 `MagpieControlClient` (plus handshake token presence) to `HandoffBridgePort`. */
export function createBridgeHandoffPort(
  client: Pick<MagpieControlClient, 'openImportSession' | 'importAccounts' | 'health'> & Partial<Pick<MagpieControlClient, 'snapshot'>>,
  isHandshakePaired: () => boolean,
): HandoffBridgePort {
  return {
    openImportSession: () => client.openImportSession(),
    importAccounts: (token, accounts) => client.importAccounts(token, accounts),
    async confirmManagedHealthy(entry: FrozenHandoffRecord) {
      if (!isHandshakePaired()) return false
      // Fail closed: without a snapshot port or fresh verified snapshot we never confirm
      // hosting (callers must NEVER delete a local account on a guess).
      if (typeof client.snapshot !== 'function') return false
      try {
        const health = await client.health()
        if (!(health.ok === true && health.paired === true)) return false
        const fetched = await client.snapshot()
        if (fetched.notModified || !fetched.snapshot || fetched.stale === true) return false
        const snapshot = fetched.snapshot
        if (snapshot.source.stale === true || !Array.isArray(snapshot.groups)) return false
        const magpieId = typeof entry.magpieAccountId === 'string' ? entry.magpieAccountId.trim() : ''
        const provider = typeof entry.provider === 'string' ? entry.provider.trim() : ''
        const label = typeof entry.label === 'string' ? entry.label.trim() : ''
        const matchingGroups = snapshot.groups.filter((group) => {
          const accounts = Array.isArray(group.accounts) ? group.accounts : []
          if (magpieId !== '') return accounts.some((a) => a.id === magpieId)
          if (provider !== '' && label !== '') {
            const sameProvider = group.providerId === provider || group.id === provider
            return sameProvider && accounts.some((a) => a.label === label)
          }
          return false
        })
        if (matchingGroups.length === 0) return false
        return matchingGroups.every((group) => group.status === 'ok' && !group.errorCode)
      } catch {
        return false
      }
    },
  }
}

/**
 * Default Node fs port. Uses the exact modes passed by the state machine (`0o700` dirs,
 * `0o600` files) and re-applies chmod on POSIX so pre-existing permissive files are tightened.
 * Win32 note: POSIX mode bits are not enforced by NTFS; private backup files inherit the ACL
 * of the user's `.xdpool` directory (restricted to the current Windows user SID). Never calls `icacls`.
 */
export function createNodeHandoffFs(): HandoffFsPort {
  return {
    async ensureDir(dir, mode) {
      await mkdir(dir, { recursive: true, mode })
      if (process.platform !== 'win32') {
        try { await chmod(dir, mode) } catch { /* best effort */ }
      }
    },
    async readFile(file) {
      try {
        return await readFile(file, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
    },
    async writeFile(file, content, mode) {
      await writeFile(file, content, { encoding: 'utf8', mode })
      if (process.platform !== 'win32') {
        try { await chmod(file, mode) } catch { /* best effort */ }
      }
    },
    async unlinkFile(file) {
      try {
        await unlink(file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw error
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Thin DSH route (loopback + local lane only)
// ---------------------------------------------------------------------------

interface HandoffRouteResult {
  status: number
  body: Record<string, unknown>
}

interface HandoffWebRouteContext {
  webServer: {
    register(route: { kind: 'exact'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }): () => void
  }
  effect(fn: () => () => void): void
}

function localHostRequest(req: IncomingMessage): boolean {
  const host = req.headers.host
  if (typeof host === 'string' && host !== '') {
    try {
      const u = new URL(`http://${host}`)
      if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname.toLowerCase())) return false
    } catch {
      return false
    }
  }
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin === '') return true
  return isLoopbackUrl(origin)
}

function sendRouteJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  })
  res.end(text)
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size <= 1024 * 1024) chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        if (text.trim() === '') return resolve({})
        const parsed = JSON.parse(text) as unknown
        resolve(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {})
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })
}

export interface RegisterMigrationHandoffRouteOptions {
  machine: MigrationHandoffMachine
  getRunMode: () => string
  /** Optional override path (defaults to `POOL_MAGPIE_MIGRATION_HANDOFF_PATH`); mainly for isolated tests. */
  path?: string
}

/** Pure route handler (independently testable over loopback HTTP or direct calls). */
export function createMigrationHandoffRouteHandler(options: RegisterMigrationHandoffRouteOptions) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      if (!localHostRequest(req)) {
        sendRouteJson(res, 403, { ok: false, code: 'FORBIDDEN_LOOPBACK_ONLY', error: { code: 'forbidden', message: 'origin-not-trusted' } })
        return
      }
      const method = req.method ?? 'GET'
      if (method !== 'GET' && method !== 'POST') {
        sendRouteJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED' })
        return
      }
      if (options.getRunMode() !== 'local') {
        sendRouteJson(res, 403, {
          ok: false,
          code: 'MIGRATION_REQUIRES_LOCAL_MODE',
          mode: options.getRunMode(),
          message: '单向账号迁出仅在 local 模式下允许操作',
        })
        return
      }
      if (method === 'GET') {
        const status = await options.machine.loadStatus()
        sendRouteJson(res, 200, { ok: true, status })
        return
      }
      const body = await readJsonBody(req)
      const action = typeof body.action === 'string' ? body.action : 'start'
      let result: HandoffRouteResult
      if (action === 'sweep') {
        result = { status: 200, body: (await options.machine.purgeExpired()) as unknown as Record<string, unknown> }
      } else if (action === 'status') {
        result = { status: 200, body: { ok: true, status: await options.machine.loadStatus() } }
      } else if (action === 'start') {
        const rawAccounts = Array.isArray(body.accounts) ? body.accounts : []
        const accounts = rawAccounts.map((row): HandoffCandidateAccount => {
          const r = row !== null && typeof row === 'object' ? row as Record<string, unknown> : {}
          return {
            id: typeof r.id === 'string' ? r.id : '',
            ...(typeof r.provider === 'string' ? { provider: r.provider } : {}),
            ...(typeof r.label === 'string' ? { label: r.label } : {}),
            ...(r.region === 'cn' || r.region === 'global' ? { region: r.region } : {}),
            ...(typeof r.externalId === 'string' ? { externalId: r.externalId } : {}),
            ...(typeof r.snapshotFileName === 'string' ? { snapshotFileName: r.snapshotFileName } : {}),
          }
        }).filter((a) => a.id !== '')
        const sourceAccountIds = Array.isArray(body.sourceAccountIds)
          ? body.sourceAccountIds.filter((id): id is string => typeof id === 'string')
          : undefined
        result = {
          status: 200,
          body: (await options.machine.startHandoff({
            accounts,
            ...(sourceAccountIds !== undefined ? { sourceAccountIds } : {}),
          })) as unknown as Record<string, unknown>,
        }
      } else {
        result = { status: 400, body: { ok: false, code: 'BAD_ACTION', message: `未知迁出动作：${action}` } }
        sendRouteJson(res, result.status, result.body)
        return
      }
      sendRouteJson(res, result.status, result.body)
    } catch (error) {
      if (error instanceof MigrationHandoffError) {
        sendRouteJson(res, error.httpStatus, { ok: false, code: error.code, message: error.message })
        return
      }
      if (error instanceof MagpieControlError) {
        sendRouteJson(res, error.status ?? 502, { ok: false, code: error.code, message: error.message })
        return
      }
      sendRouteJson(res, 502, { ok: false, code: 'UNKNOWN_ERROR', message: error instanceof Error ? error.message : String(error) })
    }
  }
}

export function registerMigrationHandoffRoute(
  ctx: { inject(names: string[], callback: (webCtx: HandoffWebRouteContext) => void): void },
  options: RegisterMigrationHandoffRouteOptions,
): void {
  ctx.inject(['webServer'], (webCtx) => {
    const dispose = webCtx.webServer.register({
      kind: 'exact',
      path: options.path ?? POOL_MAGPIE_MIGRATION_HANDOFF_PATH,
      handler: createMigrationHandoffRouteHandler(options),
    })
    webCtx.effect(() => () => { dispose() })
  })
}
