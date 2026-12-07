/**
 * XDPool -> Magpie migration planner/executor. It never writes Magpie's
 * internal files; the only writer is Magpie's own CLI, behind an explicit
 * confirmation and with a local backup of the XDPool source files.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MagpieAccount, MagpieQuota } from './protocol.ts'

export interface LocalAggregateProvider {
  apiKey?: string
  apiKeys?: string[]
  baseUrl?: string
  models?: string[]
  enabled?: boolean
  distribution?: string
}

export interface LocalAggregateFile {
  providers?: Record<string, LocalAggregateProvider>
}

export type MigrationDecision = 'import' | 'skip' | 'conflict' | 'unsupported'
export type MigrationKind = 'api-key' | 'account' | 'unsupported'

export interface MigrationItem {
  id: string
  source: 'aggregate'
  providerId: string
  targetProviderId: string
  kind: MigrationKind
  decision: MigrationDecision
  reason: string
}

export interface MigrationPlan {
  createdAt: string
  sourcePath: string
  items: MigrationItem[]
  counts: Record<MigrationDecision, number>
}

export interface MigrationBackup {
  dir: string
  files: string[]
  createdAt: string
}

export interface MigrationResult {
  ok: boolean
  dryRun: boolean
  backup: MigrationBackup | undefined
  imported: string[]
  skipped: string[]
  warnings: string[]
  failed: Array<{ providerId: string; error: string }>
}

export interface CommandRunner {
  run(args: string[], options?: { stdin?: string }): Promise<{ ok: boolean; stdout: string; stderr: string }>
}

export function readAggregateFile(path: string): LocalAggregateFile {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as LocalAggregateFile
  } catch {
    return {}
  }
}

function hasKey(provider: LocalAggregateProvider): boolean {
  if (typeof provider.apiKey === 'string' && provider.apiKey.trim() !== '') return true
  return Array.isArray(provider.apiKeys) && provider.apiKeys.some((key) => typeof key === 'string' && key.trim() !== '')
}

function keysOf(provider: LocalAggregateProvider): string[] {
  const out: string[] = []
  if (typeof provider.apiKey === 'string' && provider.apiKey.trim() !== '') out.push(provider.apiKey.trim())
  for (const key of provider.apiKeys ?? []) {
    if (typeof key === 'string' && key.trim() !== '' && !out.includes(key.trim())) out.push(key.trim())
  }
  return out
}

export function planMigration(options: {
  aggregate: LocalAggregateFile
  aggregatePath: string
  magpieAccounts: readonly MagpieAccount[]
  now?: () => Date
}): MigrationPlan {
  const providers = options.aggregate.providers ?? {}
  const existing = new Set(options.magpieAccounts.map((account) => account.provider))
  const items: MigrationItem[] = []
  for (const [providerId, provider] of Object.entries(providers)) {
    if (provider === null || typeof provider !== 'object') continue
    if (!hasKey(provider)) {
      items.push({
        id: `aggregate:${providerId}`,
        source: 'aggregate',
        providerId,
        targetProviderId: providerId,
        kind: 'unsupported',
        decision: 'unsupported',
        reason: '没有可导入的 API Key（OAuth/账号型渠道请使用 Magpie 原生登录）',
      })
      continue
    }
    if (existing.has(providerId)) {
      items.push({
        id: `aggregate:${providerId}`,
        source: 'aggregate',
        providerId,
        targetProviderId: providerId,
        kind: 'api-key',
        decision: 'skip',
        reason: 'Magpie 已有该 provider 的账号或 Key，按“已有优先”跳过',
      })
      continue
    }
    items.push({
      id: `aggregate:${providerId}`,
      source: 'aggregate',
      providerId,
      targetProviderId: providerId,
      kind: 'api-key',
      decision: 'import',
      reason: '可导入：API Key 型聚合渠道',
    })
  }
  const counts: Record<MigrationDecision, number> = { import: 0, skip: 0, conflict: 0, unsupported: 0 }
  for (const item of items) counts[item.decision] += 1
  const now = options.now?.() ?? new Date()
  return {
    createdAt: now.toISOString(),
    sourcePath: options.aggregatePath,
    items,
    counts,
  }
}

export function makeBackup(options: {
  dshDataDir: string
  files: readonly string[]
  now?: () => Date
}): MigrationBackup {
  const stamp = (options.now?.() ?? new Date()).toISOString().replace(/[:.]/gu, '-')
  const dir = join(options.dshDataDir, 'migration-backup', stamp)
  mkdirSync(dir, { recursive: true })
  const copied: string[] = []
  for (const file of options.files) {
    if (!existsSync(file)) continue
    const name = file.split(/[\\/]/u).pop() ?? 'file'
    copyFileSync(file, join(dir, name))
    copied.push(name)
  }
  writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify({ createdAt: stamp, files: copied }, null, 2)}\n`, 'utf8')
  return { dir, files: copied, createdAt: stamp }
}

export async function applyMigration(options: {
  plan: MigrationPlan
  aggregate: LocalAggregateFile
  aggregatePath: string
  dshDataDir: string
  runner: CommandRunner
  confirm: boolean
}): Promise<MigrationResult> {
  if (!options.confirm) {
    return {
      ok: true,
      dryRun: true,
      backup: undefined,
      imported: [],
      skipped: options.plan.items.filter((item) => item.decision !== 'import').map((item) => item.providerId),
      warnings: [],
      failed: [],
    }
  }
  const backup = makeBackup({
    dshDataDir: options.dshDataDir,
    files: [options.aggregatePath, join(options.dshDataDir, 'accounts.json')],
  })
  const imported: string[] = []
  const failed: Array<{ providerId: string; error: string }> = []
  const warnings: string[] = []
  const skipped = options.plan.items.filter((item) => item.decision !== 'import').map((item) => item.providerId)
  for (const item of options.plan.items) {
    if (item.decision !== 'import') continue
    const provider = options.aggregate.providers?.[item.providerId]
    if (provider === undefined) {
      failed.push({ providerId: item.providerId, error: '本地 aggregate 中找不到该 provider' })
      continue
    }
    const keys = keysOf(provider)
    if (keys.length === 0) {
      failed.push({ providerId: item.providerId, error: '没有可导入的 API Key' })
      continue
    }
    const firstKey = keys[0]
    if (firstKey === undefined) {
      failed.push({ providerId: item.providerId, error: '没有可导入的 API Key' })
      continue
    }
    if (keys.length > 1) {
      warnings.push(`${item.providerId}: 只自动导入第一个 Key；其余 ${String(keys.length - 1)} 个请在 Magpie 中手动添加`)
    }
    try {
      /*
       * Official syntax is `provider add <preset> -` with the key on stdin.
       * `provider key` is not a current Magpie command; the old attempt left
       * providers without keys. Only the first key can be added this way.
       */
      const added = await options.runner.run(['provider', 'add', item.targetProviderId, '-'], { stdin: firstKey })
      if (!added.ok) {
        failed.push({ providerId: item.providerId, error: added.stderr.trim() || added.stdout.trim() || 'magpie provider add 失败' })
        continue
      }
      imported.push(item.targetProviderId)
    } catch (error) {
      failed.push({ providerId: item.providerId, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return {
    ok: failed.length === 0,
    dryRun: false,
    backup,
    imported,
    skipped,
    warnings,
    failed,
  }
}

export async function rollbackMigration(options: {
  result: MigrationResult
  runner: CommandRunner
  confirm: boolean
}): Promise<{ ok: boolean; removed: string[]; failed: Array<{ providerId: string; error: string }> }> {
  if (!options.confirm) return { ok: true, removed: [], failed: [] }
  const removed: string[] = []
  const failed: Array<{ providerId: string; error: string }> = []
  for (const providerId of options.result.imported) {
    try {
      const result = await options.runner.run(['provider', 'rm', providerId])
      if (result.ok) removed.push(providerId)
      else failed.push({ providerId, error: result.stderr.trim() || 'magpie provider rm 失败' })
    } catch (error) {
      failed.push({ providerId, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return { ok: failed.length === 0, removed, failed }
}

export function exportMagpieSnapshot(options: {
  accounts: readonly MagpieAccount[]
  quotas: readonly MagpieQuota[]
  outputDir: string
  now?: () => Date
}): string {
  mkdirSync(options.outputDir, { recursive: true })
  const stamp = (options.now?.() ?? new Date()).toISOString().replace(/[:.]/gu, '-')
  const path = join(options.outputDir, `magpie-snapshot-${stamp}.json`)
  writeFileSync(path, `${JSON.stringify({
    format: 'xdpool-magpie-snapshot/1',
    exportedAt: (options.now?.() ?? new Date()).toISOString(),
    accounts: options.accounts,
    quotas: options.quotas,
  }, null, 2)}\n`, 'utf8')
  return path
}
