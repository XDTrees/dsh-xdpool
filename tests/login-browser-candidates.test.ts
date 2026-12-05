/**
 * The Chromium candidate list used to be Windows-only: on macOS
 * `chromiumCandidates()` walked the Windows registry-style list, found nothing
 * (the env vars are empty there), and the sign-in lane fell back to whatever
 * the host shell happened to launch — or nothing at all (issue #242).
 *
 * The darwin branch is unreachable from a Windows CI run, and the existing
 * default-browser suite only exercises the live Windows registry, so this reads
 * the source for the branch's shape: the five `.app` bundle executables, and the
 * branch coming BEFORE the Windows list (a machine matching both would take
 * the Windows path first and never see the macOS one).
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const source = readFileSync(new URL('../src/default-browser.ts', import.meta.url), 'utf8')

describe('macOS browser candidates', () => {
  it('lists the .app bundle executables on darwin', () => {
    const darwin = source.slice(
      source.indexOf("if (process.platform === 'darwin')"),
      source.indexOf('return found', source.indexOf("if (process.platform === 'darwin')")),
    )
    expect(darwin).toContain("'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'")
    expect(darwin).toContain("'/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'")
    expect(darwin).toContain("'/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'")
    expect(darwin).toContain("'/Applications/Vivaldi.app/Contents/MacOS/Vivaldi'")
    expect(darwin).toContain("'/Applications/Chromium.app/Contents/MacOS/Chromium'")
  })

  it('takes the darwin branch before the Windows list', () => {
    expect(source.indexOf("if (process.platform === 'darwin')")).toBeLessThan(
      source.indexOf("'chrome.exe', '360ChromeX.exe'"),
    )
  })
})
