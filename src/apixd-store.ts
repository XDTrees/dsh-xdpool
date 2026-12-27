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
  /**
   * The member id this session belongs to, or 0 while it is not known yet.
   *
   * Set from `/bootstrap` at the moment the session is adopted (one-click
   * login, pasted cookie) and never guessed. It is what makes the single-account
   * rule enforceable later: a key stamped with another account's id, or a login
   * captured while a DIFFERENT account is still bound, can be refused instead of
   * silently merged. Not a credential — a public number in the portal's own
   * pages — but it lives here anyway so the session and its owner cannot drift
   * apart.
   */
  memberId: number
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
  return { version: SETTINGS_VERSION, session: '', memberId: 0, updatedAt: '' }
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
  const memberRaw = record['memberId']
  const memberId = typeof memberRaw === 'number' && Number.isSafeInteger(memberRaw) && memberRaw > 0 ? memberRaw : 0
  const updatedAt = typeof record['updatedAt'] === 'string' ? record['updatedAt'] : ''
  const settings: ApixdSettings = { version: SETTINGS_VERSION, session, memberId, updatedAt }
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
export async function saveApixdSession(cookie: string, memberId = 0): Promise<void> {
  const settings = readApixdSettingsSync()
  await writeApixdSettings({
    ...settings,
    version: SETTINGS_VERSION,
    session: cookie.trim(),
    // A caller that does not know the id CLEARS it rather than keeping the
    // previous one: the previous one belongs to whoever was signed in before,
    // and carrying it over is how a stale owner would authorise the wrong keys.
    memberId: Number.isSafeInteger(memberId) && memberId > 0 ? memberId : 0,
    updatedAt: new Date().toISOString(),
  })
}

/**
 * Record which account the CURRENT session belongs to, without touching it.
 *
 * Used when a `/bootstrap` read is the first place the id shows up (the reader
 * already had a cookie but nothing had resolved its owner yet).
 */
export async function rememberApixdMember(memberId: number): Promise<void> {
  if (!Number.isSafeInteger(memberId) || memberId <= 0) return
  const settings = readApixdSettingsSync()
  if (settings.memberId === memberId) return
  await writeApixdSettings({ ...settings, version: SETTINGS_VERSION, memberId })
}

/** Drop the session, and the catalog cache that was derived from it. */
export async function clearApixdSession(): Promise<void> {
  await writeApixdSettings({
    version: SETTINGS_VERSION,
    session: '',
    memberId: 0,
    updatedAt: new Date().toISOString(),
  })
}

/** Persist a fresh catalog read. */
export async function cacheApixdCatalog(groups: ApixdCatalogGroup[], at: number): Promise<void> {
  const settings = readApixdSettingsSync()
  await writeApixdSettings({ ...settings, version: SETTINGS_VERSION, catalog: { at, groups } })
}
