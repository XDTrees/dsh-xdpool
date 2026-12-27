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
 *
 * WHY REAL `semver` AND NOT A HAND-WRITTEN EVALUATOR
 *
 * The first version of this file shipped its own parser/comparator, on the
 * theory that a test-only dependency was not worth a lockfile change. That
 * evaluator was a second implementation of the one rule that decides whether a
 * host loads this bundle at all, and a review found it had drifted: it read as
 * "faithful" in the prose while nothing verified that against the library the
 * DSH host actually gates on. `semver` is now a devDependency and every
 * expectation below is produced by `semver.satisfies()` itself — semver@7.8.6,
 * the copy the host uses for `engines.dsh`.
 *
 * NO `includePrerelease`. npm's default is what decides; see the last test in
 * the engines block for the rule that keeps `0.3.1-rc.1` out.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { satisfies } from 'semver'
import { describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  engines?: Record<string, string>
  peerDependencies?: Record<string, string>
  version?: string
}
const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')

/**
 * The four host packages whose version follows the DSH host's own version.
 *
 * `@deepseek-ai/cordis`, `schemastery` and `pi-ai` are packages with their own
 * lines and are deliberately not in this list.
 */
const DSH_PEERS = [
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-llm-pi-ai',
  '@deepseek-ai/dsh-credentials',
  '@deepseek-ai/dsh-settings',
] as const

describe('engines.dsh admits the hosts the plugin is known to run on', () => {
  const range = (): string => pkg.engines?.['dsh'] ?? ''

  it('declares something at all', () => {
    expect(range()).not.toBe('')
    expect(range()).not.toMatch(/^>=\s*0\.1\.5-rc\.1$/u)
  })

  it('allows the 0.2.x line', () => {
    // The original regression: `<0.2.0` excluded a host the plugin runs on fine.
    expect(satisfies('0.2.0', range())).toBe(true)
    expect(satisfies('0.2.9', range())).toBe(true)
  })

  it('admits the three builds verified in the field', () => {
    // 0.3.0-rc.4 and 0.4.0-rc.1 are the hosts this was tested on; 0.4.0 is the
    // release that line became. `<0.4.0` used to refuse all three — `0.4.0-rc.1`
    // sorts BELOW `0.4.0`, but npm still refuses it because no comparator names
    // the 0.4.0 tuple, and 0.4.0 itself is excluded outright.
    expect(satisfies('0.3.0-rc.4', range())).toBe(true)
    expect(satisfies('0.4.0-rc.1', range())).toBe(true)
    expect(satisfies('0.4.0', range())).toBe(true)
  })

  it('stops at the 0.5 line, prereleases included', () => {
    // The upper bound the caret arm expands to is `<0.5.0-0`, which is what
    // keeps the NEXT line's prereleases out; a plain `<0.5.0` would admit them.
    expect(satisfies('0.5.0-rc.1', range())).toBe(false)
    expect(satisfies('0.5.0', range())).toBe(false)
    expect(satisfies('1.0.0', range())).toBe(false)
  })

  it('keeps the floor, and tolerates a patch of a line that works', () => {
    expect(satisfies('0.1.5-rc.1', range())).toBe(true)
    expect(satisfies('0.1.5', range())).toBe(true)
    expect(satisfies('0.1.4', range())).toBe(false)
    expect(satisfies('0.4.1', range())).toBe(true)
    // .4.0-0 is the caret arm's own upper-bound sentinel for the 0.3 line and
    // sorts below .4.0-rc.1, so it is out — verified against semver@7.8.6.
    expect(satisfies('0.4.0-0', range())).toBe(false)
  })

  it('still refuses untested lines and unrelated prereleases', () => {
    for (const version of ['0.5.0', '0.5.0-rc.1', '1.0.0', '0.3.1-rc.1', '0.4.1-rc.1', '0.4.0-beta.1']) {
      expect(satisfies(version, range()), `${version} must stay out of range`).toBe(false)
    }
  })

  it('relies on the DEFAULT prerelease rule, not `includePrerelease`', () => {
    // npm admits a prerelease only when a comparator in the SAME set names its
    // exact major.minor.patch and itself carries a prerelease. `0.3.1-rc.1` is
    // numerically inside the caret arm's bounds but nothing names the 0.3.1
    // tuple, so it is out — and this is the rule the hand-rolled evaluator kept
    // getting wrong in reviews. The `includePrerelease` escape would admit it,
    // which is exactly why the assertions above must never pass that option.
    expect(satisfies('0.3.1-rc.1', range())).toBe(false)
    expect(satisfies('0.3.1-rc.1', range(), { includePrerelease: true })).toBe(true)
  })
})

describe('the host peer ranges agree with engines.dsh', () => {
  it('bounds all four DSH host packages the same way', () => {
    const engines = pkg.engines?.['dsh'] ?? ''
    for (const name of DSH_PEERS) {
      const range = pkg.peerDependencies?.[name] ?? ''
      expect(range, `${name} must declare a range`).not.toBe('')
      // Same upper lines as `engines.dsh`; only the 0.1.x floor differs, because
      // these packages shipped at 0.1.1 while the host itself started at 0.1.5.
      for (const version of ['0.1.1', '0.2.0', '0.3.0', '0.3.0-rc.4', '0.4.0-rc.1', '0.4.0', '0.4.1']) {
        expect(satisfies(version, range), `${name} must admit ${version}`).toBe(true)
      }
      for (const version of ['0.1.0', '0.5.0', '0.5.0-rc.1', '1.0.0', '0.3.1-rc.1', '0.4.0-beta.2']) {
        expect(satisfies(version, range), `${name} must refuse ${version}`).toBe(false)
      }
      // The one thing these must never do is drift from the engine declaration:
      // both answer the same for every version the engine range was verified on.
      for (const version of ['0.2.0', '0.3.0-rc.4', '0.4.0-rc.1', '0.4.0', '0.5.0']) {
        expect(satisfies(version, range), `${name} disagrees with engines.dsh on ${version}`)
          .toBe(satisfies(version, engines))
      }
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
    expect(readme).toMatch(/Ctrl\+Alt\+[,]/u)
  })

  it('does not still claim adaptation to the 0.1.2 host alone', () => {
    expect(readme).not.toContain('已针对 DSH Desktop host `0.1.2` 适配')
    expect(readme).toContain('0.2.0')
  })
})
