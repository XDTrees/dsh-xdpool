/**
 * Guard the declarations a user reads BEFORE they trust the plugin.
 *
 * A false compatibility declaration is expensive in a specific way: it makes
 * everyone diagnose in the wrong direction. `engines.dsh` said `<0.2.0` while
 * the card demonstrably worked on 0.2.0, so the first thing anyone did was
 * assume the plugin was out of range — and a bug report was filed and later
 * withdrawn on that assumption.
 *
 * These tests keep the stated range and the documented entry point honest, since
 * both are cheap to let rot.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  engines?: Record<string, string>
  peerDependencies?: Record<string, string>
  version?: string
}
const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')

type ParsedVersion = { core: [number, number, number]; pre: Array<string | number> }

function parseVersion(value: string): ParsedVersion {
  const [core = '0.0.0', prerelease] = value.split('-', 2) as [string, string | undefined]
  const [major = 0, minor = 0, patch = 0] = core.split('.').map(part => Number(part))
  const pre = prerelease === undefined ? [] : prerelease.split('.').map(id => (/^\d+$/u.test(id) ? Number(id) : id))
  return { core: [major, minor, patch], pre }
}

/** SemVer 2.0.0 precedence: a prerelease sorts below the release it qualifies. */
function compareVersions(left: string, right: string): number {
  const a = parseVersion(left)
  const b = parseVersion(right)
  for (let index = 0; index < a.core.length; index += 1) {
    const difference = a.core[index]! - b.core[index]!
    if (difference !== 0) return difference
  }
  if (a.pre.length === 0 || b.pre.length === 0) return (a.pre.length === 0 ? 1 : 0) - (b.pre.length === 0 ? 1 : 0)
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index += 1) {
    const x = a.pre[index]
    const y = b.pre[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    if (typeof x === 'number' && typeof y === 'number') return x - y
    if (typeof x === 'number') return -1
    if (typeof y === 'number') return 1
    return x < y ? -1 : 1
  }
  return 0
}

/**
 * Evaluate the `>= lower < upper` shape every declaration in this file uses.
 * A string comparison would answer the wrong question: `0.4.0-rc.1` is a
 * prerelease of `0.4.0`, so it sorts BELOW the upper bound, which is exactly
 * why the range can admit it while still refusing the untested `0.4.0` release.
 */
function admits(range: string, version: string): boolean {
  const found = /^>=\s*(\S+)\s+<\s*(\S+)$/u.exec(range.trim())
  if (found === null) throw new Error(`unsupported range shape: ${range}`)
  return compareVersions(version, found[1]!) >= 0 && compareVersions(version, found[2]!) < 0
}

describe('engines.dsh admits the generation that actually works', () => {
  it('allows 0.2.x', () => {
    const range = pkg.engines?.['dsh'] ?? ''
    expect(range).not.toBe('')
    // The concrete regression: `<0.2.0` excluded a host the plugin runs on
    // fine, so the declaration contradicted reality.
    expect(range).toContain('<0.4.0')
    expect(admits(range, '0.2.0')).toBe(true)
  })

  it('still refuses a major version it has never been tested against', () => {
    // Widening is not "accept anything": an untested major should still be
    // flagged by the range rather than silently claimed as supported.
    const range = pkg.engines?.['dsh'] ?? ''
    expect(range).not.toMatch(/^>=0\.1\.5-rc\.1$/)
    expect(range).toContain('<0.4.0')
    expect(admits(range, '0.4.0')).toBe(false)
  })

  it('admits the 0.4.0 release candidate the plugin was verified against', () => {
    // Verified on 0.4.0-rc.1: the only thing that stopped the bundle from
    // loading was this declaration (the Host skips an incompatible bundle and
    // lists it in `skippedBundles`), while every API this plugin imports is
    // unchanged from 0.3.0-rc.4.
    const range = pkg.engines?.['dsh'] ?? ''
    expect(admits(range, '0.4.0-rc.1')).toBe(true)
    // The host that already works must keep working.
    expect(admits(range, '0.3.0-rc.4')).toBe(true)
  })

  it('keeps the host peer ranges in step with engines.dsh', () => {
    // These bound the SAME host packages; letting them disagree is how the
    // original inconsistency appeared.
    for (const name of ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-llm-pi-ai', '@deepseek-ai/dsh-settings']) {
      const range = pkg.peerDependencies?.[name] ?? ''
      expect(range, `${name} must admit the 0.2.x line too`).toContain('<0.4.0')
      expect(admits(range, '0.4.0-rc.1'), `${name} must admit 0.4.0-rc.1 too`).toBe(true)
    }
  })
})

describe('the README points at the entry point that exists', () => {
  it('does not INSTRUCT the reader to use the removed 0.1.x path', () => {
    // "设置 → 插件 → DSH WorkBuddy XD Pool" was right for 0.1.x and is wrong
    // from 0.2.0 on, where the card is a PEER tab of 通用设置/模型/内置插件.
    //
    // A historical mention is fine and deliberately kept — it is what tells an
    // upgrading user why their old habit stopped working. What must not appear
    // is that path as an INSTRUCTION, so the assertions target the imperative
    // forms (the image caption and the "装完以后" line) rather than the string
    // appearing anywhere at all.
    expect(readme).not.toMatch(/插件配置卡片（设置 → 插件/u)
    expect(readme).not.toMatch(/装完以后：[^。]*设置 → 插件/u)
    // And the explanatory mention must be framed as history, not as guidance.
    const mention = /（0\.1\.x 时代它叫「设置 → 插件 → DSH WorkBuddy XD Pool」[^）]*）/u.exec(readme)
    expect(mention, 'the old path may only appear as a historical note').not.toBeNull()
    expect(mention?.[0]).toContain('找不到')
  })

  it('names the tab the user will actually see', () => {
    expect(readme).toContain('XD Pool')
  })

  it('says how to OPEN the settings panel', () => {
    // The entry point is only actionable with the way in: the gear in the
    // sidebar, or the shortcut.
    expect(readme).toMatch(/Ctrl\+Alt\+,/)
  })

  it('does not still claim adaptation to the 0.1.2 host alone', () => {
    expect(readme).not.toContain('已针对 DSH Desktop host `0.1.2` 适配')
    expect(readme).toContain('0.2.0')
  })
})
