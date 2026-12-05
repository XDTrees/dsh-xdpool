/**
 * 路由组目录与网关接线（阶段 B4-2/B4-3）：group 作为虚拟模型发布，
 * 共用 combo 的 findCombo / serveComboCompletion 执行。
 */
import { describe, expect, it } from 'vitest'
import { isComboId, type ComboSources } from '../src/combos.ts'
import { buildGroupCatalog, isGroupId } from '../src/group-catalog.ts'

const sources: ComboSources = {
  pool: [
    { id: 'm1', name: '模型一', contextWindow: 100, maxOutputTokens: 10, supportsImages: false },
    { id: 'm2', name: '模型二', contextWindow: 200, maxOutputTokens: 20, supportsImages: true },
  ],
  aggregate: [],
}

describe('group id 识别', () => {
  it('isGroupId 认 group:，isComboId 也认（shim 分流接住）', () => {
    expect(isGroupId('group:fast')).toBe(true)
    expect(isGroupId('group:')).toBe(false)
    expect(isComboId('group:fast')).toBe(true)
    expect(isComboId('combo:x')).toBe(true)
  })
})

describe('buildGroupCatalog', () => {
  it('把 group 发布成 group:<id> 虚拟模型行', () => {
    const rows = buildGroupCatalog(
      [{ id: 'fast', name: '快模型', members: ['m1', 'm2'] }],
      sources,
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: 'group:fast',
      name: '快模型',
      models: ['m1', 'm2'],
      combo: true,
      strategy: 'fallback',
    })
  })

  it('关掉的成员被排除，全关的组不发布', () => {
    const rows = buildGroupCatalog(
      [{ id: 'g', name: 'g', members: ['m1', 'm2'], off: ['m1'] }],
      sources,
    )
    expect(rows[0]?.models).toEqual(['m2'])
    expect(buildGroupCatalog(
      [{ id: 'g', name: 'g', members: ['m1', 'm2'], off: ['m1', 'm2'] }],
      sources,
    )).toEqual([])
  })

  it('整组关闭/隐藏不发布；目录里不存在的成员被过滤', () => {
    expect(buildGroupCatalog([{ id: 'g', name: 'g', members: ['m1'], enabled: false }], sources)).toEqual([])
    expect(buildGroupCatalog([{ id: 'g', name: 'g', members: ['m1'], hidden: true }], sources)).toEqual([])
    const rows = buildGroupCatalog([{ id: 'g', name: 'g', members: ['m1', 'ghost'] }], sources)
    expect(rows[0]?.models).toEqual(['m1'])
  })

  it('嵌套组展开为一层成员', () => {
    const rows = buildGroupCatalog([
      { id: 'outer', name: 'outer', members: ['group:inner'] },
      { id: 'inner', name: 'inner', members: ['m1'] },
    ], sources)
    expect(rows.find(r => r.id === 'group:outer')?.models).toEqual(['m1'])
  })

  it('能力取成员交集', () => {
    const rows = buildGroupCatalog([{ id: 'g', name: 'g', members: ['m1', 'm2'] }], sources)
    expect(rows[0]?.contextWindow).toBe(100)
    expect(rows[0]?.supportsImages).toBe(false)
  })

  it('round-robin 组映射为 combo 的 round-robin 策略', () => {
    const rows = buildGroupCatalog(
      [{ id: 'g', name: 'g', members: ['m1', 'm2'], strategy: 'round-robin' }],
      sources,
    )
    expect(rows[0]?.strategy).toBe('round-robin')
  })
})
