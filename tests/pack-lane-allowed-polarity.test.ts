// Extracted from tests/channel-pack-b4a-ts.test.ts (B4a) — tests the migrated vendored TS sources directly.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { laneAllowedIds, LANE_DISPLAY_NAME } from '../vendor/channel-pack/src/account-pool.ts'

const root = join(import.meta.dirname, '..')

const srcDir = join(root, 'vendor', 'channel-pack', 'src')

const readSrc = (name: string): string => readFileSync(join(srcDir, name), 'utf8')

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete process.env.DSH_XDPOOL_CATALOG_TTL_MS
  delete process.env.DSH_TRAE_MAX_ROTATE
  delete globalThis.__xdpoolLaneSelection
})

describe('B4-02 laneAllowedIds 黑名单极性与 10 个 adapter 调用点（直测 TS）', () => {
  const roster = [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }, { id: 'm4' }]

  it('宿主未发布该 lane 白名单时原样返回 disabled（含 undefined）', () => {
    globalThis.__xdpoolLaneSelection = {}
    const disabled = new Set(['m2'])
    expect(laneAllowedIds(disabled, 'buddy', roster)).toBe(disabled)
    expect(laneAllowedIds(undefined, 'buddy', roster)).toBeUndefined()
  })

  it('返回补集黑名单而非白名单（勾 m1/m3 禁掉 m2 与未勾的 m4）', () => {
    globalThis.__xdpoolLaneSelection = { buddy: ['m1', 'm3'] }
    const out = laneAllowedIds(new Set(['m2']), 'buddy', roster)
    expect(out).toEqual(new Set(['m2', 'm4']))
    expect(out?.has('m1')).toBe(false)
    expect(out?.has('m3')).toBe(false)
  })

  it('allow 为空数组表示全关（返回目录全部条目的黑名单）', () => {
    globalThis.__xdpoolLaneSelection = { buddy: [] }
    expect(laneAllowedIds(undefined, 'buddy', roster)).toEqual(new Set(['m1', 'm2', 'm3', 'm4']))
  })

  it('catalogue 支持 thunk，抛错/TDZ/空数组时回退 disabled', () => {
    globalThis.__xdpoolLaneSelection = { buddy: ['m1'] }
    const disabled = new Set(['m4'])
    expect(laneAllowedIds(disabled, 'buddy', () => { throw new ReferenceError('Cannot access source before initialization') })).toBe(disabled)
    expect(laneAllowedIds(disabled, 'buddy', () => undefined)).toBe(disabled)
    expect(laneAllowedIds(disabled, 'buddy', () => [])).toBe(disabled)
  })

  it('补集为空时返回原 disabled（保持 size===0 短路语义）', () => {
    globalThis.__xdpoolLaneSelection = { buddy: ['m1', 'm2'] }
    const disabled = new Set<string>()
    expect(laneAllowedIds(disabled, 'buddy', [{ id: 'm1' }, { id: 'm2' }])).toBe(disabled)
  })

  it('源码层：10 个 adapter 传 thunk（5 source + 5 all）、无裸两参、下一行不是 const source（无 TDZ）', () => {
    const tsFiles = readdirSync(srcDir).filter(f => f.endsWith('.ts'))
    let sourceCount = 0
    let allCount = 0
    let bare = 0
    let lateDecl = 0
    for (const f of tsFiles) {
      const text = readSrc(f)
      sourceCount += (text.match(/this\.product\.id, \(\) => source\)/g) ?? []).length
      allCount += (text.match(/this\.product\.id, \(\) => all\)/g) ?? []).length
      bare += (text.match(/laneAllowedIds\(this\.options\.accountPool\?\.disabledModelsFor\(this\.product\.id\), this\.product\.id\)/g) ?? []).length
      const lines = text.split('\n')
      lines.forEach((l, i) => {
        if (l.includes('laneAllowedIds(this.options') && /^\s+const source\s*=/u.test(lines[i + 1] ?? '')) lateDecl += 1
      })
    }
    expect(sourceCount).toBe(5)
    expect(allCount).toBe(5)
    expect(sourceCount + allCount).toBe(10)
    expect(bare).toBe(0)
    expect(lateDecl).toBe(0)
    expect(LANE_DISPLAY_NAME.buddy).toBeDefined()
    expect(LANE_DISPLAY_NAME.workbuddy).toBeDefined()
  })
})


describe('laneAllowedIds 源码极性细节与目录参数守卫', () => {
  it('helper 计算补集 disabled ∪ 不允许项，并保持原 disabled 空集短路', () => {
    const src = readSrc('account-pool.ts')
    const at = src.indexOf('export function laneAllowedIds(')
    expect(at).toBeGreaterThan(-1)
    const body = src.slice(at, src.indexOf('\n}\n', at))
    expect(src).toContain('lane-allowed-ids')
    expect(body).toContain('const allowed = new Set(allow)')
    expect(body).toContain('if (!allowed.has(id) || blocked.has(id)) out.add(id)')
    expect(body).not.toContain('new Set([...allowed]')
    expect(body).toContain("typeof catalogue === 'function' ? catalogue() : catalogue")
    expect(body).toContain('} catch {')
    expect(body).toContain('if (allow === undefined) return disabled')
    expect(body).toContain('if (!Array.isArray(rows) || rows.length === 0) return disabled')
    expect(body).toContain('return out.size === 0 ? disabled : out')
  })

  it('10 个 adapter 调用点全部传完整二元组 (pool.disabledModelsFor(product.id), product.id, () => source|all)', () => {
    let fullCalls = 0
    const re = /laneAllowedIds\(this\.options\.accountPool\?\.disabledModelsFor\(this\.product\.id\), this\.product\.id, \(\) => (?:source|all)\)/gu
    for (const f of readdirSync(srcDir).filter(n => n.endsWith('.ts'))) {
      fullCalls += (readSrc(f).match(re) || []).length
    }
    expect(fullCalls).toBe(10)
  })
})
