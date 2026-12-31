/**
 * Persisted update channel (`stable` default | `dev`) and last successful install state.
 *
 * Stored under the plugin's own data dir (`<DSH_HOME>/.xdpool/update-*.json`),
 * never inside the profile's `package.json` or lockfile, and never touching
 * credentials or account configuration.
 *
 * @module dsh-xdpool/update-store
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pluginDataDir } from './ignored.ts'
import { parseUpdateChannel, type UpdateChannel } from './update-check.ts'

export interface UpdateInstallState {
  channel: UpdateChannel
  version: string
  sha?: string
  spec: string
  updatedAt: string
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, path)
}

export function updatePreferencesPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(pluginDataDir(env), 'update-preferences.json')
}

export function updateStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(pluginDataDir(env), 'update-state.json')
}

/** Current channel preference; defaults to `stable` when absent or unreadable. */
export function getUpdateChannel(env: NodeJS.ProcessEnv = process.env): UpdateChannel {
  try {
    const parsed = JSON.parse(readFileSync(updatePreferencesPath(env), 'utf8')) as unknown
    if (parsed !== null && typeof parsed === 'object') {
      return parseUpdateChannel((parsed as Record<string, unknown>)['channel'])
    }
  } catch {
    // default stable
  }
  return 'stable'
}

export function setUpdateChannel(channel: UpdateChannel, env: NodeJS.ProcessEnv = process.env): void {
  writeJsonAtomic(updatePreferencesPath(env), {
    channel: parseUpdateChannel(channel),
    updatedAt: new Date().toISOString(),
  })
}

export function readUpdateState(env: NodeJS.ProcessEnv = process.env): UpdateInstallState | undefined {
  try {
    const parsed = JSON.parse(readFileSync(updateStatePath(env), 'utf8')) as unknown
    if (parsed === null || typeof parsed !== 'object') return undefined
    const record = parsed as Record<string, unknown>
    if (typeof record['version'] !== 'string' || typeof record['spec'] !== 'string') return undefined
    return {
      channel: parseUpdateChannel(record['channel']),
      version: record['version'],
      ...(typeof record['sha'] === 'string' && /^[0-9a-f]{7,40}$/iu.test(record['sha']) ? { sha: record['sha'] } : {}),
      spec: record['spec'],
      updatedAt: typeof record['updatedAt'] === 'string' ? record['updatedAt'] : '',
    }
  } catch {
    return undefined
  }
}

export function writeUpdateState(state: UpdateInstallState, env: NodeJS.ProcessEnv = process.env): void {
  writeJsonAtomic(updateStatePath(env), state)
}
