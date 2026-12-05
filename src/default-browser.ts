/**
 * Which browser to drive for a sign-in.
 *
 * WHY THIS EXISTS
 *
 * The other channels in this plugin hand a URL to `window.open`, so the sign-in always appears in
 * whatever browser the user actually uses. The lanes that drive a browser themselves — Doubao and
 * Marvis — started one from a hard-coded list with Chrome first, which meant a machine whose
 * default is Edge got a Chrome window instead. Two channels, two different browsers, for no
 * reason the user could see.
 *
 * So this reads the default browser and puts it first. The fixed list stays as the fallback:
 * a machine can have no default set, and a default can name a browser that cannot be driven
 * (Firefox has no DevTools protocol of this shape).
 *
 * BOTH PLATFORMS, ONE LIST
 *
 * The discovery used to be Windows-only: `reg query` and `%PROGRAMFILES%` paths. On macOS and
 * Linux it answered nothing at all, so the launch fell through to whatever the individual lane
 * had hard-coded. The list is now built per platform, and the default is read from the place that
 * platform keeps it (`UrlAssociations` on Windows, the LaunchServices plist on macOS,
 * `xdg-settings` on Linux), with PATH as a last resort for all three.
 *
 * @module dsh-xdpool/default-browser
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, posix } from 'node:path'

/** What the user's own browser is, when it can be determined. */
export interface DefaultBrowser {
  /** Display name, e.g. `Edge`. */
  name: string
  /** Absolute path to the executable. */
  path: string
}

/**
 * Everything platform discovery needs, injected so every branch is testable on one machine.
 *
 * The real probe is {@link systemHost}; tests pass a fake one and exercise Windows, macOS and
 * Linux candidates from the same process instead of only the host OS.
 */
export interface DiscoveryHost {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  /** Whether a candidate path really exists. */
  exists: (path: string) => boolean
  /** Run a program and return stdout; empty string on any failure. */
  run: (file: string, args: readonly string[]) => string
}

/**
 * The separator the target platform uses.
 *
 * `node:path` joins with the host's separator, which is right in production but wrong when a test
 * on Windows exercises the macOS branch. The POSIX branches therefore join explicitly.
 */
function joinFor(host: DiscoveryHost): (...parts: string[]) => string {
  return host.platform === 'win32' ? join : posix.join
}

/** Run a program for discovery, swallowing every failure into an empty answer. */
function runQuietly(file: string, args: readonly string[]): string {
  try {
    return execFileSync(file, [...args], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000,
    })
  } catch {
    return ''
  }
}

/** The real platform, environment and filesystem. */
export function systemHost(): DiscoveryHost {
  return {
    platform: process.platform,
    env: process.env,
    exists: path => path !== '' && existsSync(path),
    run: runQuietly,
  }
}

/** Run `reg query` and return its output, or an empty string. */
function regQuery(host: DiscoveryHost, key: string): string {
  if (host.platform !== 'win32') return ''
  return host.run('reg', ['query', key])
}

/**
 * The executable behind a Windows ProgId.
 *
 * `MSEdgeHTM` maps to a command line like
 * `"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --single-argument %1`;
 * only the quoted path is used, because the rest is the shell's own argument.
 */
function exeFromProgId(host: DiscoveryHost, progId: string): string | undefined {
  for (const root of ['HKCR', 'HKCU\\SOFTWARE\\Classes', 'HKLM\\SOFTWARE\\Classes']) {
    const output = regQuery(host, `${root}\\${progId}\\shell\\open\\command`)
    if (output === '') continue
    const line = output.split('\n').find(entry => /REG_SZ/iu.test(entry)) ?? ''
    const quoted = /"([^"]+\.exe)"/iu.exec(line)
    const bare = quoted?.[1]
    if (bare !== undefined && host.exists(bare)) return bare
    const loose = /([A-Za-z]:\\[^\s"]+\.exe)/iu.exec(line)
    if (loose?.[1] !== undefined && host.exists(loose[1])) return loose[1]
  }
  return undefined
}

/** A readable name for an executable path. */
function nameOf(path: string): string {
  const base = path.replaceAll('/', '\\').split('\\').pop()?.toLowerCase() ?? ''
  if (base.includes('msedge')) return 'Edge'
  if (base.includes('chrome')) return 'Chrome'
  if (base.includes('chromium')) return 'Chromium'
  if (base.includes('brave')) return 'Brave'
  if (base.includes('vivaldi')) return 'Vivaldi'
  if (base.includes('arc')) return 'Arc'
  if (base.includes('opera')) return 'Opera'
  if (base.includes('qqbrowser')) return 'QQ浏览器'
  if (base.includes('360chrome')) return '360极速'
  if (base.includes('360se')) return '360安全'
  if (base.includes('quark')) return '夸克'
  if (base.includes('sogou')) return '搜狗'
  return base.replace(/\.exe$/iu, '')
}

/**
 * The bundle identifiers macOS uses, mapped to the app that owns them.
 *
 * `open` accepts a bundle id, but the launcher needs an executable path, and the LaunchServices
 * plist only stores the id. These are the identifiers the Chromium browsers ship with.
 */
const MAC_BUNDLE_PATHS: Readonly<Record<string, readonly string[]>> = {
  'com.google.chrome': ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
  'com.google.chrome.canary': ['/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary'],
  'com.microsoft.edgemac': ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
  'com.brave.browser': ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'],
  'com.vivaldi.vivaldi': ['/Applications/Vivaldi.app/Contents/MacOS/Vivaldi'],
  'company.thebrowser.browser': ['/Applications/Arc.app/Contents/MacOS/Arc'],
  'com.operasoftware.opera': ['/Applications/Opera.app/Contents/MacOS/Opera'],
  'org.chromium.chromium': ['/Applications/Chromium.app/Contents/MacOS/Chromium'],
}

/**
 * The default handler on macOS.
 *
 * LaunchServices keeps the answer in `com.apple.launchservices.secure.plist`, a plist rather than
 * a text file. `plutil` converts it to JSON without writing anything; the `https` handler's role
 * is the bundle id, which {@link MAC_BUNDLE_PATHS} turns back into an executable.
 */
function macDefault(host: DiscoveryHost): DefaultBrowser | undefined {
  /* POSIX joins on every platform: these are macOS paths, and the tests run elsewhere. */
  const plist = posix.join(homedir(), 'Library', 'Preferences', 'com.apple.LaunchServices', 'com.apple.launchservices.secure.plist')
  if (!host.exists(plist)) return undefined
  const json = host.run('plutil', ['-convert', 'json', '-o', '-', plist])
  if (json === '') return undefined
  let handlers: unknown
  try {
    handlers = (JSON.parse(json) as { LSHandlers?: unknown }).LSHandlers
  } catch {
    return undefined
  }
  if (!Array.isArray(handlers)) return undefined
  for (const entry of handlers) {
    if (entry === null || typeof entry !== 'object') continue
    const row = entry as Record<string, unknown>
    if (row['LSHandlerURLScheme'] !== 'https') continue
    const bundle = row['LSHandlerRoleAll'] ?? row['LSHandlerRoleViewer']
    if (typeof bundle !== 'string' || bundle === '') continue
    /* A non-Chromium default is not drivable, so it is reported as "no answer" like on Windows. */
    if (/firefox|mozilla|safari/iu.test(bundle)) return undefined
    const paths = MAC_BUNDLE_PATHS[bundle.toLowerCase()]
    if (paths === undefined) continue
    for (const candidate of [...paths, posix.join(homedir(), 'Applications', ...paths[0]!.split('/').slice(2))]) {
      if (host.exists(candidate)) return { name: nameOf(candidate), path: candidate }
    }
  }
  return undefined
}

/** Normalize a desktop id or executable name so `google-chrome` matches `google-chrome-stable`. */
function normalizeId(value: string): string {
  return value.toLowerCase().replace(/\.desktop$/u, '').replace(/[^a-z0-9]/gu, '')
}

/**
 * The default handler on Linux.
 *
 * `xdg-settings` speaks the desktop-entry id (`google-chrome.desktop`), not a path, so the answer
 * is matched against the candidates that already exist. `$BROWSER` is honoured first because it
 * is what the user set explicitly.
 */
function linuxDefault(host: DiscoveryHost, candidates: readonly DefaultBrowser[]): DefaultBrowser | undefined {
  const declared = (host.env['BROWSER'] ?? '').trim()
  if (declared !== '') {
    if (/firefox|mozilla/iu.test(declared)) return undefined
    const asPath = declared.split(':')[0] ?? ''
    if (asPath.includes('/') && host.exists(asPath)) return { name: nameOf(asPath), path: asPath }
    const wanted = normalizeId(basename(asPath))
    const match = candidates.find(browser => normalizeId(basename(browser.path)).includes(wanted))
    if (match !== undefined) return match
  }
  const desktopId = host.run('xdg-settings', ['get', 'default-web-browser']).trim()
  if (desktopId === '') return undefined
  if (/firefox|mozilla/iu.test(desktopId)) return undefined
  const wanted = normalizeId(desktopId)
  const match = candidates.find(browser => {
    const have = normalizeId(basename(browser.path))
    return have === wanted || have.includes(wanted) || wanted.includes(have)
  })
  if (match !== undefined) return match
  /* The desktop id is usually the executable name too; accept a plain install as the answer. */
  for (const dir of ['/usr/bin', '/usr/local/bin', '/snap/bin']) {
    const path = posix.join(dir, desktopId.replace(/\.desktop$/u, ''))
    if (host.exists(path)) return { name: nameOf(path), path }
  }
  return undefined
}

/**
 * The browser the user opens links with, when it is one this can drive.
 *
 * Returns undefined when there is no default, when the default is not a Chromium browser (Firefox
 * cannot be driven this way), or when the answer cannot be read — the caller then falls back to
 * its own list.
 */
export function defaultBrowser(host: DiscoveryHost = systemHost()): DefaultBrowser | undefined {
  if (host.platform === 'win32') return windowsDefault(host)
  if (host.platform === 'darwin') return macDefault(host)
  if (host.platform === 'linux') return linuxDefault(host, chromiumCandidates(host))
  return undefined
}

/** The default handler on Windows, from `UrlAssociations`. */
function windowsDefault(host: DiscoveryHost): DefaultBrowser | undefined {
  const choice = regQuery(
    host,
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice',
  )
  const progId = /ProgId\s+REG_SZ\s+(\S+)/iu.exec(choice)?.[1]
  if (progId === undefined || progId === '') return undefined
  /**
   * A non-Chromium default is reported as "no answer" on purpose.
   *
   * `MozillaURL` / `FirefoxURL` would open a window this cannot attach to, and a sign-in that
   * silently cannot be captured is worse than falling back to a browser that can.
   */
  if (/firefox|mozilla/iu.test(progId)) return undefined
  const path = exeFromProgId(host, progId)
  if (path === undefined) return undefined
  return { name: nameOf(path), path }
}

/** Every directory on PATH, split the way the platform splits it. */
function pathDirs(host: DiscoveryHost): readonly string[] {
  const raw = host.env['PATH'] ?? host.env['Path'] ?? ''
  return raw.split(host.platform === 'win32' ? ';' : ':').map(dir => dir.trim()).filter(dir => dir !== '')
}

/**
 * Every Chromium browser worth trying, most likely first.
 *
 * This lives here so the two lanes that drive a browser (Doubao and Marvis) cannot drift apart:
 * each used to carry its own list — one with ten hard-coded paths, one with twenty-seven — and a
 * browser added to only one of them was invisible to the other channel.
 */
export function chromiumCandidates(host: DiscoveryHost = systemHost()): readonly DefaultBrowser[] {
  const found: DefaultBrowser[] = []
  const add = (name: string, path: string): void => {
    if (host.exists(path)) found.push({ name, path })
  }
  const addPath = (name: string): void => {
    for (const dir of pathDirs(host)) add(name, joinFor(host)(dir, name))
  }
  if (host.platform === 'win32') windowsCandidates(host, add, addPath)
  else if (host.platform === 'darwin') macCandidates(host, add, addPath)
  else if (host.platform === 'linux') linuxCandidates(host, add, addPath)
  const seen = new Set<string>()
  return found.filter(browser => {
    const key = browser.path.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Windows: registry ProgIds first, then the installer's usual directories. */
function windowsCandidates(
  host: DiscoveryHost,
  add: (name: string, path: string) => void,
  addPath: (name: string) => void,
): void {
  const local = host.env['LOCALAPPDATA'] ?? ''
  const pf = host.env['PROGRAMFILES'] ?? ''
  const pf86 = host.env['PROGRAMFILES(X86)'] ?? host.env['ProgramFiles(x86)'] ?? ''
  for (const exe of [
    'chrome.exe', '360ChromeX.exe', '360chrome.exe', '360se.exe', 'QQBrowser.exe',
    'Brave.exe', 'vivaldi.exe', 'opera.exe', 'SogouExplorer.exe', 'Quark.exe', 'msedge.exe',
  ]) {
    const path = exeFromProgId(host, exe)
    if (path !== undefined) add(nameOf(path), path)
    addPath(exe)
  }
  add('Chrome', join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'))
  add('Chrome', join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'))
  add('Chrome', join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'))
  add('Chromium', join(local, 'Chromium', 'Application', 'chrome.exe'))
  add('QQ浏览器', join(local, 'Tencent', 'QQBrowser', 'Application', 'QQBrowser.exe'))
  add('360极速', join(local, '360ChromeX', 'Chrome', 'Application', '360ChromeX.exe'))
  add('Brave', join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'))
  add('Vivaldi', join(local, 'Vivaldi', 'Application', 'vivaldi.exe'))
  add('搜狗', join(local, 'SogouExplorer', 'SogouExplorer.exe'))
  add('夸克', join(local, 'Quark', 'Quark.exe'))
  // Edge last: it has the most organisational policy and is the most likely to be disabled.
  add('Edge', join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  add('Edge', join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
}

/** macOS: `/Applications`, the per-user Applications folder, then PATH. */
function macCandidates(
  host: DiscoveryHost,
  add: (name: string, path: string) => void,
  addPath: (name: string) => void,
): void {
  const roots = ['/Applications', posix.join(homedir(), 'Applications')]
  const apps: readonly (readonly [string, string])[] = [
    ['Google Chrome', 'Google Chrome'],
    ['Microsoft Edge', 'Microsoft Edge'],
    ['Brave Browser', 'Brave Browser'],
    ['Vivaldi', 'Vivaldi'],
    ['Arc', 'Arc'],
    ['Opera', 'Opera'],
    ['Chromium', 'Chromium'],
    ['Google Chrome Canary', 'Google Chrome Canary'],
  ]
  for (const root of roots) {
    for (const [app, binary] of apps) add(app, posix.join(root, `${app}.app`, 'Contents', 'MacOS', binary))
  }
  // A Homebrew/cask install exposes a symlink on PATH; so does a user's own wrapper.
  for (const name of ['google-chrome', 'chromium', 'microsoft-edge', 'brave-browser', 'vivaldi', 'opera']) addPath(name)
}

/** Linux: the usual distro, snap and /opt locations, then PATH. */
function linuxCandidates(
  host: DiscoveryHost,
  add: (name: string, path: string) => void,
  addPath: (name: string) => void,
): void {
  for (const [name, path] of [
    ['Chrome', '/opt/google/chrome/chrome'],
    ['Chrome', '/usr/bin/google-chrome'],
    ['Chrome', '/usr/bin/google-chrome-stable'],
    ['Chromium', '/usr/bin/chromium'],
    ['Chromium', '/usr/bin/chromium-browser'],
    ['Chromium', '/snap/bin/chromium'],
    ['Chromium', '/usr/lib/chromium/chromium'],
    ['Edge', '/usr/bin/microsoft-edge'],
    ['Edge', '/usr/bin/microsoft-edge-stable'],
    ['Edge', '/opt/microsoft/msedge/msedge'],
    ['Brave', '/usr/bin/brave-browser'],
    ['Brave', '/opt/brave.com/brave/brave-browser'],
    ['Vivaldi', '/usr/bin/vivaldi'],
    ['Vivaldi', '/usr/bin/vivaldi-stable'],
    ['Opera', '/usr/bin/opera'],
    ['Opera', '/usr/lib/x86_64-linux-gnu/opera/opera'],
  ] as const) {
    add(name, path)
  }
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser', 'vivaldi', 'opera']) {
    addPath(name)
  }
}

/**
 * The browser to use for a sign-in window, preferring the one the user actually uses.
 *
 * MEASURED as a complaint: the new channels opened Chrome while the older ones opened Edge,
 * because the launcher took the first entry of `chromiumCandidates()` — which is a fixed list,
 * not the user's choice. A sign-in window that appears in a different browser from the one the
 * user browses in loses their passwords, their extensions and their session, so it looks like
 * being signed out everywhere at once.
 *
 * Order: the system default when it can be driven over CDP, then the known Chromium installs.
 */
export function preferredLoginBrowser(host: DiscoveryHost = systemHost()): DefaultBrowser | undefined {
  const systemDefault = defaultBrowser(host)
  if (systemDefault !== undefined) return systemDefault
  return chromiumCandidates(host)[0]
}
