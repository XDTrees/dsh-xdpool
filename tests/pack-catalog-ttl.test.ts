// Extracted from tests/channel-pack-b4a-ts.test.ts (B4a) — tests the migrated vendored TS sources directly.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { REMOTE_CATALOG_TTL_MS, remoteModelsStale } from '../vendor/channel-pack/src/remote-catalog-gate.ts'

const root = join(import.meta.dirname, '..')

const srcDir = join(root, 'vendor', 'channel-pack', 'src')

const readSrc = (name: string): string => readFileSync(join(srcDir, name), 'utf8')

function stripCommentLines(code: string): string {
  return code
    .split('\n')
    .filter(line => !line.trim().startsWith('//') && !line.trim().startsWith('*') && !line.trim().startsWith('/*'))
    .join('\n')
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete process.env.DSH_XDPOOL_CATALOG_TTL_MS
  delete process.env.DSH_TRAE_MAX_ROTATE
  delete globalThis.__xdpoolLaneSelection
})

const rcgTs = readSrc('remote-catalog-gate.ts')

describe('#76 / #281-A remoteModelsStale TTL（直测 TS remoteModelsStale）', () => {
  function runTtl(configured: string | undefined) {
    let now = 0
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    if (configured === undefined) delete process.env.DSH_XDPOOL_CATALOG_TTL_MS
    else process.env.DSH_XDPOOL_CATALOG_TTL_MS = configured
    const setNow = (v: number) => { now = v }
    return { setNow, check: (owner: object) => remoteModelsStale(owner) }
  }

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['spaces', '   '],
    ['tabs/newlines', '\t\n'],
  ])('uses 600000ms default when DSH_XDPOOL_CATALOG_TTL_MS is %s', (_label, configured) => {
    const t = runTtl(configured)
    const rosterRef: unknown[] = []
    const owner = { remoteModels: rosterRef }
    expect(REMOTE_CATALOG_TTL_MS).toBe(600_000)
    expect(t.check(owner)).toBe(false)
    t.setNow(599_999)
    expect(t.check(owner)).toBe(false)
    t.setNow(600_000)
    expect(t.check(owner)).toBe(true)
    // 过期不清空缓存（last known good）
    expect(owner.remoteModels).toBe(rosterRef)
    t.setNow(1_199_999)
    expect(t.check(owner)).toBe(false)
    t.setNow(1_200_000)
    expect(t.check(owner)).toBe(true)
  })

  it('keeps an explicit zero as immediate expiry, including surrounding whitespace', () => {
    for (const configured of ['0', ' 0 ']) {
      const t = runTtl(configured)
      const owner = { remoteModels: [] }
      expect(t.check(owner)).toBe(false)
      expect(t.check(owner)).toBe(true)
    }
  })

  it('honors a positive override and falls back for invalid values', () => {
    const one = runTtl('1')
    const owner = { remoteModels: [] }
    expect(one.check(owner)).toBe(false)
    one.setNow(1)
    expect(one.check(owner)).toBe(true)

    for (const invalid of ['-1', 'not-a-number', 'Infinity']) {
      const t = runTtl(invalid)
      const fresh = { remoteModels: [] }
      expect(t.check(fresh)).toBe(false)
      t.setNow(599_999)
      expect(t.check(fresh)).toBe(false)
      t.setNow(600_000)
      expect(t.check(fresh)).toBe(true)
    }
  })

  it('returns true when remoteModels itself is undefined', () => {
    const t = runTtl(undefined)
    expect(t.check({})).toBe(true)
  })

  it('TS 源码层 9 个懒加载器都走 stale 检查且保留 4 处 fetch 后复检', () => {
    const tsFiles = readdirSync(srcDir).filter(f => f.endsWith('.ts'))
    let staleCalls = 0
    let postFetch = 0
    let stalePostFetch = 0
    for (const f of tsFiles) {
      const t = stripCommentLines(readSrc(f))
      staleCalls += (t.match(/!remoteModelsStale\(this\)/g) ?? []).length
      postFetch += (t.match(/if \(this\.remoteModels !== undefined\) return this\.remoteModels/g) ?? []).length
      stalePostFetch += (t.match(/!remoteModelsStale\(this\)\) return this\.remoteModels/g) ?? []).length
    }
    expect(staleCalls).toBe(9)
    expect(postFetch).toBe(4)
    expect(stalePostFetch).toBe(4)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// 5. B4-09 Raccoon #280 + 200109 + 884ff843（全部直测 TS）
// ────────────────────────────────────────────────────────────────────────────


describe('remote-catalog-gate.ts 源码常量与无副作用守卫', () => {
  it('默认 TTL 常量为 600_000ms 且解析环境变量 DSH_XDPOOL_CATALOG_TTL_MS', () => {
    expect(REMOTE_CATALOG_TTL_MS).toBe(600_000)
    expect(rcgTs).toContain('export function remoteModelsStale(')
    expect(rcgTs).toContain('process.env.DSH_XDPOOL_CATALOG_TTL_MS')
  })

  it('remoteModelsStale 只读判定，不原地清空 owner.remoteModels', () => {
    const at = rcgTs.indexOf('export function remoteModelsStale(')
    const body = rcgTs.slice(at, rcgTs.indexOf('\n}\n', at))
    expect(body).not.toContain('remoteModels = undefined')
    expect(body).not.toContain('delete ')
  })
})
