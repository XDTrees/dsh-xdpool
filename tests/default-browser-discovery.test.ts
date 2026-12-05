import { describe, expect, it } from 'vitest'
import { homedir } from 'node:os'
import { join, posix } from 'node:path'
import {
  chromiumCandidates,
  defaultBrowser,
  preferredLoginBrowser,
  type DiscoveryHost,
} from '../src/default-browser.ts'

/**
 * Browser discovery on all three platforms.
 *
 * The real probe asks the OS; these tests inject {@link DiscoveryHost} instead, so the Windows,
 * macOS and Linux branches are all exercised from one machine. The bug being guarded against is
 * the old Windows-only answer: on a Mac or Linux host `defaultBrowser()` returned undefined and
 * the candidate list was empty, so a sign-in fell through to whatever a lane had hard-coded.
 *
 * Windows paths are matched case-insensitively here because NTFS is; POSIX paths keep their case
 * in production and the fixtures use the real spelling.
 */

/** A host made of an explicit file set and scripted program output. */
function fakeHost(input: {
  platform: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  files?: readonly string[]
  run?: (file: string, args: readonly string[]) => string
}): DiscoveryHost {
  const files = new Set((input.files ?? []).map(file => file.toLowerCase()))
  return {
    platform: input.platform,
    env: input.env ?? {},
    exists: path => files.has(path.toLowerCase()),
    run: input.run ?? (() => ''),
  }
}

/** The registry answer a Windows machine with Edge as the default returns. */
function edgeRegistry(file: string, args: readonly string[]): string {
  if (args[1]?.includes('UserChoice') === true) {
    return '\nHKEY_CURRENT_USER\\...\\UserChoice\n    ProgId    REG_SZ    MSEdgeHTM\n'
  }
  if (args[1]?.includes('MSEdgeHTM') === true) {
    return '\n    (Default)    REG_SZ    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe" --single-argument %1\n'
  }
  return ''
}

describe('Windows discovery', () => {
  it('reports the default browser named by UrlAssociations', () => {
    /* The registry answer is the authority; only the executable it names has to exist. */
    const host: DiscoveryHost = {
      platform: 'win32',
      env: {},
      exists: path => path.toLowerCase().endsWith('msedge.exe'),
      run: edgeRegistry,
    }
    const found = defaultBrowser(host)
    expect(found?.name).toBe('Edge')
    expect(found?.path.toLowerCase()).toContain('msedge.exe')
  })

  it('answers nothing when the default is Firefox, so the caller falls back', () => {
    const host = fakeHost({
      platform: 'win32',
      run: (_file, args) => args[1]?.includes('UserChoice') === true
        ? '    ProgId    REG_SZ    FirefoxURL\n'
        : '',
    })
    expect(defaultBrowser(host)).toBeUndefined()
  })

  it('finds an installed Chrome from LOCALAPPDATA', () => {
    const local = 'C:\\Users\\me\\AppData\\Local'
    const chrome = join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')
    const candidates = chromiumCandidates(fakeHost({
      platform: 'win32',
      env: { LOCALAPPDATA: local },
      files: [chrome],
    }))
    expect(candidates.map(row => row.path)).toContain(chrome)
  })
})

describe('macOS discovery', () => {
  it('lists the browser bundles in /Applications', () => {
    const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    const edge = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    const candidates = chromiumCandidates(fakeHost({ platform: 'darwin', files: [chrome, edge] }))
    const paths = candidates.map(row => row.path)
    expect(paths).toContain(chrome)
    expect(paths).toContain(edge)
  })

  it('reads the default from the LaunchServices plist', () => {
    const plist = posix.join(homedir(), 'Library', 'Preferences', 'com.apple.LaunchServices', 'com.apple.launchservices.secure.plist')
    const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    const host = fakeHost({
      platform: 'darwin',
      files: [plist, chrome],
      run: (file, args) => {
        if (file !== 'plutil' || !args.includes(plist)) return ''
        return JSON.stringify({
          LSHandlers: [
            { LSHandlerURLScheme: 'mailto', LSHandlerRoleAll: 'com.apple.mail' },
            { LSHandlerURLScheme: 'https', LSHandlerRoleAll: 'com.google.chrome' },
          ],
        })
      },
    })
    const found = defaultBrowser(host)
    expect(found?.name).toBe('Chrome')
    expect(found?.path).toBe(chrome)
  })

  it('answers nothing for a non-Chromium default', () => {
    const plist = posix.join(homedir(), 'Library', 'Preferences', 'com.apple.LaunchServices', 'com.apple.launchservices.secure.plist')
    const host = fakeHost({
      platform: 'darwin',
      files: [plist],
      run: () => JSON.stringify({
        LSHandlers: [{ LSHandlerURLScheme: 'https', LSHandlerRoleAll: 'org.mozilla.firefox' }],
      }),
    })
    expect(defaultBrowser(host)).toBeUndefined()
  })
})

describe('Linux discovery', () => {
  it('lists the common install locations', () => {
    const candidates = chromiumCandidates(fakeHost({
      platform: 'linux',
      files: ['/usr/bin/google-chrome', '/snap/bin/chromium'],
    }))
    const paths = candidates.map(row => row.path)
    expect(paths).toContain('/usr/bin/google-chrome')
    expect(paths).toContain('/snap/bin/chromium')
  })

  it('reads the default desktop entry from xdg-settings', () => {
    const host = fakeHost({
      platform: 'linux',
      files: ['/usr/bin/google-chrome'],
      run: (file, args) => file === 'xdg-settings' && args[0] === 'get' ? 'google-chrome.desktop\n' : '',
    })
    const found = defaultBrowser(host)
    expect(found?.path).toBe('/usr/bin/google-chrome')
  })

  it('honours $BROWSER before the desktop entry', () => {
    const host = fakeHost({
      platform: 'linux',
      env: { BROWSER: '/usr/bin/chromium-browser' },
      files: ['/usr/bin/chromium-browser'],
      run: () => 'google-chrome.desktop\n',
    })
    expect(defaultBrowser(host)?.path).toBe('/usr/bin/chromium-browser')
  })

  it('finds a browser that is only on PATH', () => {
    const host = fakeHost({
      platform: 'linux',
      env: { PATH: '/usr/local/bin:/opt/tools/bin' },
      files: ['/opt/tools/bin/chromium'],
    })
    expect(chromiumCandidates(host).map(row => row.path)).toContain('/opt/tools/bin/chromium')
  })
})

describe('the fallback order', () => {
  it('prefers the default over the fixed list', () => {
    const local = 'C:\\Users\\me\\AppData\\Local'
    const chrome = join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')
    const edge = 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    const host = fakeHost({
      platform: 'win32',
      env: { LOCALAPPDATA: local },
      files: [chrome, edge],
      run: edgeRegistry,
    })
    expect(preferredLoginBrowser(host)?.name).toBe('Edge')
  })

  it('falls back to the first installed candidate when there is no default', () => {
    const pf = 'C:\\Program Files'
    const chrome = join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe')
    const host = fakeHost({
      platform: 'win32',
      env: { PROGRAMFILES: pf },
      files: [chrome],
      run: () => '',
    })
    const found = preferredLoginBrowser(host)
    expect(found?.name).toBe('Chrome')
    expect(found?.path).toBe(chrome)
  })

  it('does not throw on a platform it does not know', () => {
    const host = fakeHost({ platform: 'freebsd', files: ['/usr/bin/google-chrome'] })
    expect(chromiumCandidates(host)).toEqual([])
    expect(defaultBrowser(host)).toBeUndefined()
    expect(preferredLoginBrowser(host)).toBeUndefined()
  })
})
