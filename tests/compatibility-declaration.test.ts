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

/* -------------------------------------------------------------------------- *
 * A faithful `semver.satisfies()` for the range shapes this package declares.
 *
 * WHY NOT JUST `import { satisfies } from 'semver'`
 *
 * `semver` is not a dependency of this package — not direct, not dev, and not
 * reachable transitively (`node_modules/.pnpm` holds no copy of it at all).
 * Adding it would rewrite `pnpm-lock.yaml` for a test-only import.
 *
 * WHY THE PREVIOUS HAND-ROLLED VERSION WAS WORSE THAN NO TEST
 *
 * It evaluated `>= lower < upper` with plain SemVer precedence, which is NOT
 * what npm does. npm adds a second rule: a version carrying a prerelease only
 * satisfies a comparator SET if some comparator in that same set names the
 * identical `major.minor.patch` AND itself carries a prerelease. Under the old
 * evaluator `>=0.1.5-rc.1 <0.4.0` "admitted" `0.4.0-rc.1`; under npm's real
 * rules it does NOT — which is exactly why the host skipped this bundle on the
 * build it had been verified against, while the test agreed with the wrong
 * answer.
 *
 * So both npm rules are implemented explicitly below (comparator maths, then
 * the prerelease admission rule; `^` expands the 0.x way), and EVERY expectation
 * in the tables was produced by real `semver@7.8.6` — the copy the DSH host
 * itself uses to gate `engines.dsh`.
 * -------------------------------------------------------------------------- */

type ParsedVersion = { core: [number, number, number]; pre: Array<string | number> }

const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u

function parseVersion(value: string): ParsedVersion | undefined {
  const match = VERSION_PATTERN.exec(value.trim())
  if (match === null) return undefined
  const prerelease = match[4]
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: prerelease === undefined
      ? []
      : prerelease.split('.').map(id => (/^\d+$/u.test(id) ? Number(id) : id)),
  }
}

/** SemVer 2.0.0 precedence: a prerelease sorts below the release it qualifies. */
function compareVersions(left: string, right: string): number {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === undefined || b === undefined) throw new Error(`not a version: ${left} / ${right}`)
  for (let index = 0; index < 3; index += 1) {
    const difference = a.core[index]! - b.core[index]!
    if (difference !== 0) return difference
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index += 1) {
    const x = a.pre[index]
    const y = b.pre[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const xNumeric = typeof x === 'number'
    const yNumeric = typeof y === 'number'
    if (xNumeric && yNumeric) return x - y
    // A numeric identifier always has lower precedence than an alphanumeric one.
    if (xNumeric) return -1
    if (yNumeric) return 1
    return x < y ? -1 : 1
  }
  return 0
}

interface Comparator {
  op: '>=' | '<' | '>' | '<=' | '='
  version: string
}

/**
 * Expand one arm of a range into comparators, the way npm does.
 *
 * The `^` rule is the 0.x one: the MINOR is the compatibility unit, so
 * `^0.4.0-rc.1` becomes `>=0.4.0-rc.1 <0.5.0-0`. The `-0` upper bound is what
 * stops the range short of the next line's prereleases — `0.5.0-rc.1` sorts
 * below `0.5.0`, so a plain `<0.5.0` would have admitted it.
 */
function comparatorsOf(arm: string): Comparator[] {
  return arm.trim().split(/\s+/u).flatMap((token): Comparator[] => {
    if (token.startsWith('^')) {
      const base = parseVersion(token.slice(1))
      if (base === undefined) throw new Error(`unsupported caret range: ${token}`)
      const [major, minor, patch] = base.core
      const upper = major > 0
        ? `${String(major + 1)}.0.0-0`
        : minor > 0
          ? `0.${String(minor + 1)}.0-0`
          : `0.0.${String(patch + 1)}-0`
      return [{ op: '>=', version: token.slice(1) }, { op: '<', version: upper }]
    }
    const prefixed = /^(>=|<=|>|<|=)(.+)$/u.exec(token)
    if (prefixed !== null) return [{ op: prefixed[1] as Comparator['op'], version: prefixed[2]! }]
    return [{ op: '=', version: token }]
  })
}

function testComparator(comparator: Comparator, version: string): boolean {
  const difference = compareVersions(version, comparator.version)
  switch (comparator.op) {
    case '>=': return difference >= 0
    case '<': return difference < 0
    case '>': return difference > 0
    case '<=': return difference <= 0
    default: return difference === 0
  }
}

/** `semver.satisfies(version, range)`, without the `includePrerelease` escape. */
function satisfies(version: string, range: string): boolean {
  const target = parseVersion(version)
  if (target === undefined) throw new Error(`not a version: ${version}`)
  return range.split('||').some((arm) => {
    const comparators = comparatorsOf(arm)
    if (!comparators.every(comparator => testComparator(comparator, version))) return false
    if (target.pre.length === 0) return true
    // npm's prerelease admission rule, verbatim: only a comparator that names
    // this exact tuple AND carries a prerelease may admit a prerelease version.
    return comparators.some((comparator) => {
      const bound = parseVersion(comparator.version)
      return bound !== undefined
        && bound.pre.length > 0
        && bound.core[0] === target.core[0]
        && bound.core[1] === target.core[1]
        && bound.core[2] === target.core[2]
    })
  })
}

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

  it('keeps the floor, and tolerates a patch of a line that works', () => {
    expect(satisfies('0.1.5-rc.1', range())).toBe(true)
    expect(satisfies('0.1.5', range())).toBe(true)
    expect(satisfies('0.1.4', range())).toBe(false)
    expect(satisfies('0.4.1', range())).toBe(true)
  })

  it('still refuses untested lines and unrelated prereleases', () => {
    for (const version of ['0.5.0', '0.5.0-rc.1', '1.0.0', '0.3.1-rc.1', '0.4.1-rc.1', '0.4.0-beta.1']) {
      expect(satisfies(version, range()), `${version} must stay out of range`).toBe(false)
    }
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
