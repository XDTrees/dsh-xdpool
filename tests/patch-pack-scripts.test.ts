/**
 * The two vendored-pack patch scripts must be safe to re-run.
 *
 * Each one rewrites `vendor/channel-pack/pack.js` by a text anchor. A script
 * that appends on every run, or that patches the wrong occurrence, would corrupt
 * the bundle silently — and PROVENANCE.md's summary would be the only thing
 * noticing, long after the fact. So: same input twice gives the same bytes, and
 * `--check` reports without writing.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const PACK = join(root, 'vendor', 'channel-pack', 'pack.js')
const BUDDY = join(root, 'tools', 'patch-pack-buddy-refresh.mjs')
const STORE = join(root, 'tools', 'patch-pack-store-selection.mjs')
const BUDDY_MARKER = '// [xdpool-local] WorkBuddy 定时 refreshAll 已暂停'
const STORE_MARKER = '// [xdpool-local] #336：settings 兼容层误判 → 单一权威后端选择。'

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** A throwaway tree shaped as the script expects: `<dir>/vendor/channel-pack/pack.js`. */
function tree(packText: string): { dir: string; target: string } {
  const dir = mkdtempSync(join(tmpdir(), 'xdpool-patch-'))
  mkdirSync(join(dir, 'vendor', 'channel-pack'), { recursive: true })
  const target = join(dir, 'vendor', 'channel-pack', 'pack.js')
  writeFileSync(target, packText)
  return { dir, target }
}

function run(script: string, dir: string, ...args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8' })
}

/**
 * The current probe, lifted from the real bundle.
 *
 * The `--check` upgrade case needs a fixture that passes the probe check and
 * fails only on the decide order, so the probe half must be the shipped text
 * rather than a hand-written approximation of it.
 */
function currentProbeBlock(): string {
  const text = readFileSync(PACK, 'utf8').replaceAll('\r\n', '\n')
  const start = text.indexOf('function probeChannelPackStateFile(path2) {')
  if (start < 0) throw new Error('probeChannelPackStateFile is missing from pack.js')
  const end = text.indexOf('\n}', start)
  if (end < 0) throw new Error('probeChannelPackStateFile is not closed')
  return text.slice(start, end + 2)
}

const UNPATCHED_STORE_FUNCTION = [
  'function createChannelPackStore(ctx) {',
  '  return new FileStore(home, join(home, "channel-pack", "state.json"), ctx.logger);',
  '}',
  '',
].join('\n')

const UNPATCHED_BUDDY_TARGETS = [
  'const refreshTargets = [',
  '    ["codearts", (p) => service.refreshAll(p)],',
  '    ["workbuddy", (p) => workbuddy.refreshAll(p)],',
  '    ["buddy", (p) => buddy.refreshAll(p)]',
  '];',
  '',
].join('\n')

describe('patch-pack-buddy-refresh', () => {
  it('applies once and then stops, byte for byte', () => {
    const { dir, target } = tree(UNPATCHED_BUDDY_TARGETS)
    const first = run(BUDDY, dir)
    expect(first.status, first.stderr).toBe(0)
    const afterFirst = readFileSync(target, 'utf8')
    expect(afterFirst).toContain(BUDDY_MARKER)
    expect(afterFirst).toContain('// ["workbuddy", (p) => workbuddy.refreshAll(p)],')

    const second = run(BUDDY, dir)
    expect(second.status).toBe(0)
    expect(second.stdout).toContain('already patched')
    expect(readFileSync(target, 'utf8')).toBe(afterFirst)
  })

  it('--check fails before the patch and passes after, without writing', () => {
    const { dir, target } = tree(UNPATCHED_BUDDY_TARGETS)
    const before = sha(readFileSync(target, 'utf8'))
    const missing = run(BUDDY, dir, '--check')
    expect(missing.status).toBe(1)
    expect(sha(readFileSync(target, 'utf8'))).toBe(before)

    expect(run(BUDDY, dir).status).toBe(0)
    const present = run(BUDDY, dir, '--check')
    expect(present.status).toBe(0)
  })

  it('refuses a bundle with no anchor instead of guessing', () => {
    const { dir } = tree('const refreshTargets = [];\n')
    const result = run(BUDDY, dir)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('expected 1 anchor')
  })

  it('leaves every other provider in the sweep', () => {
    const patched = readFileSync(PACK, 'utf8')
    expect(patched).toContain(BUDDY_MARKER)
    // The live array, not the commented-out line.
    const start = patched.indexOf('const refreshTargets = [')
    const end = patched.indexOf('];', start)
    const live = patched
      .slice(start, end)
      .split('\n')
      .filter(line => !line.trim().startsWith('//'))
      .join('\n')
    expect(live).not.toContain('workbuddy')
    for (const provider of [
      'codearts', 'buddy', 'lobsterai', 'qoder', 'qodercn',
      'trae', 'cline', 'loomy', 'raccoon', 'minimax', 'zcode', 'gemini',
    ]) {
      expect(live).toContain(`["${provider}",`)
    }
  })

  it('keeps the manual refresh path that login uses', () => {
    // The timer entry is the only place `refreshAll` was reached for WB; login
    // and the manual refresh go through `refresh()` / `refreshCredential()`.
    expect(readFileSync(PACK, 'utf8')).toContain('async refreshCredential(credential) {')
  })
})

describe('patch-pack-store-selection', () => {
  it('applies once and then stops, byte for byte', () => {
    const { dir, target } = tree(UNPATCHED_STORE_FUNCTION)
    const first = run(STORE, dir)
    expect(first.status, first.stderr).toBe(0)
    const afterFirst = readFileSync(target, 'utf8')
    expect(afterFirst).toContain(STORE_MARKER)
    expect(afterFirst).toContain('function decideChannelPackBackend(input) {')
    expect(afterFirst).toContain('function createChannelPackStore(ctx) {')

    const second = run(STORE, dir)
    expect(second.status).toBe(0)
    expect(second.stdout).toContain('already patched')
    expect(readFileSync(target, 'utf8')).toBe(afterFirst)
  })

  it('--check fails before the patch and passes after, without writing', () => {
    const { dir, target } = tree(UNPATCHED_STORE_FUNCTION)
    const before = sha(readFileSync(target, 'utf8'))
    const missing = run(STORE, dir, '--check')
    expect(missing.status).toBe(1)
    expect(sha(readFileSync(target, 'utf8'))).toBe(before)

    expect(run(STORE, dir).status).toBe(0)
    expect(run(STORE, dir, '--check').status).toBe(0)
  })

  it('refuses a bundle whose function shape changed', () => {
    const { dir } = tree('function createChannelPackStore(ctx) {\n  return new MemoryStore();\n}\n')
    const result = run(STORE, dir)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('expected 1 function tail')
  })

  it('--check rejects a marker that still carries the legacy decide order', () => {
    // Probe half is current; only the decide head is stale. The marker alone
    // would have passed this bundle before, so the check must inspect both.
    const { dir } = tree([
      STORE_MARKER,
      currentProbeBlock(),
      '',
      'function decideChannelPackBackend(input) {',
      '  const corrupted = input.file?.kind === "invalid";',
      '  const corruptWarning = "corrupt";',
      '  if (input.explicit) return { backend: corrupted ? "memory" : "file", warnings: corrupted ? [corruptWarning] : [] };',
      '  if (!input.hasRegister) return { backend: corrupted ? "memory" : "file", warnings: corrupted ? [corruptWarning] : [] };',
      '  return { backend: "settings", warnings: [] };',
      '}',
      '',
    ].join('\n'))
    const result = run(STORE, dir, '--check')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('legacy decide')
  })

  it('--check rejects a marker that still carries the legacy existsSync probe', () => {
    // The marker alone used to be enough; a half-upgraded bundle then reported
    // success. The check now requires the current probe and the current decide
    // head, and rejects the legacy guard outright.
    const { dir } = tree([
      STORE_MARKER,
      'function probeChannelPackStateFile(path2) {',
      '  if (path2 === void 0) return { kind: "unknown", accounts: 0 };',
      '  try {',
      '    if (!existsSync(path2)) return { kind: "missing", accounts: 0 };',
      '    const parsed = JSON.parse(readFileSync(path2, "utf-8"));',
      '    return { kind: "ok", accounts: Array.isArray(parsed.accounts) ? parsed.accounts.length : 0 };',
      '  } catch (error) {',
      '    return { kind: "invalid", accounts: 0, reason: String(error) };',
      '  }',
      '}',
      '',
    ].join('\n'))
    const result = run(STORE, dir, '--check')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('legacy existsSync')
  })

  it('is present in the committed bundle', () => {
    const patched = readFileSync(PACK, 'utf8')
    expect(patched).toContain(STORE_MARKER)
    expect(patched).toContain('function probeChannelPackStateFile(path2) {')
  })
})
