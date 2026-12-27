/**
 * Where the apixd portal session and its cached catalog live.
 *
 * WHY A SEPARATE FILE FROM `aggregate.json`
 *
 * `aggregate.json` is a settings document: the Host echoes it to the browser so
 * the provider form can render what is configured. A portal session is a
 * CREDENTIAL, and the plugin's own rule is that credentials never take that
 * path. It lives here instead, written through the same secret-file helper the
 * rest of the pool uses for tokens, and it is never returned to the browser —
 * only a boolean "configured" leaves this process.
 *
 * The catalog cache shares the file because it is derived from the same
 * session: deleting one file is how a user resets this channel completely.
 *
 * @module dsh-xdpool/apixd-store
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { dataRoots } from './ignored.ts'
import { ensureSecretDir, writeSecretFile } from './file-perms.ts'
import type { ApixdCatalogGroup } from './apixd.ts'

const SETTINGS_FILE = 'apixd.json'
const SETTINGS_VERSION = 1

/** The document as it lives on disk. */
export interface ApixdSettings {
  version: number
  /**
   * The raw `Cookie` value the user pasted, or '' when signed out.
   *
   * Deliberately the whole header rather than one cookie name: the vendor's
   * session cookie name has already changed once, and a `name=value` blob keeps
   * working across that.
   */
  session: string
  updatedAt: string
  catalog?: {
    /** Epoch milliseconds of the read that produced `groups`. */
    at: number
    groups: ApixdCatalogGroup[]
  }
}

/** Absolute path of the settings file, or undefined when no home resolves. */
export function apixdSettingsPath(): string | undefined {
  const dir = dataRoots(process.env, homedir()).pool
  return dir === '' ? undefined : join(dir, SETTINGS_FILE)
}

function emptySettings(): ApixdSettings {
  return { version: SETTINGS_VERSION, session: '', updatedAt: '' }
}

/**
 * Read the store.
 *
 * Never throws: a missing file is "never configured", and a corrupt one is a
 * recoverable mistake that must not take the settings page down with it.
 */
export function readApixdSettingsSync(): ApixdSettings {
  const path = apixdSettingsPath()
  if (path === undefined) return emptySettings()
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch {
    return emptySettings()
  }
  if (typeof parsed !== 'object' || parsed === null) return emptySettings()
  const record = parsed as Record<string, unknown>
  const session = typeof record['session'] === 'string' ? record['session'] : ''
  const updatedAt = typeof record['updatedAt'] === 'string' ? record['updatedAt'] : ''
  const settings: ApixdSettings = { version: SETTINGS_VERSION, session, updatedAt }
  const catalog = record['catalog']
  if (typeof catalog === 'object' && catalog !== null) {
    const cache = catalog as Record<string, unknown>
    const at = cache['at']
    const groups = cache['groups']
    if (typeof at === 'number' && Array.isArray(groups)) {
      settings.catalog = { at, groups: groups as ApixdCatalogGroup[] }
    }
  }
  return settings
}

/** Persist the document with owner-only permissions. */
export async function writeApixdSettings(settings: ApixdSettings): Promise<void> {
  const path = apixdSettingsPath()
  if (path === undefined) return
  await ensureSecretDir(join(path, '..'))
  await writeSecretFile(path, `${JSON.stringify(settings, null, 2)}\n`)
}

/**
 * Store a session credential.
 *
 * The value is never logged and never echoed: callers only get the resulting
 * `configured` boolean back.
 */
export async function saveApixdSession(cookie: string): Promise<void> {
  const settings = readApixdSettingsSync()
  await writeApixdSettings({
    ...settings,
    version: SETTINGS_VERSION,
    session: cookie.trim(),
    updatedAt: new Date().toISOString(),
  })
}

/** Drop the session, and the catalog cache that was derived from it. */
export async function clearApixdSession(): Promise<void> {
  await writeApixdSettings({
    version: SETTINGS_VERSION,
    session: '',
    updatedAt: new Date().toISOString(),
  })
}

/** Persist a fresh catalog read. */
export async function cacheApixdCatalog(groups: ApixdCatalogGroup[], at: number): Promise<void> {
  const settings = readApixdSettingsSync()
  await writeApixdSettings({ ...settings, version: SETTINGS_VERSION, catalog: { at, groups } })
}
