/**
 * R4a（F07）：路由组变化必须发布，比较与发布用同一份完整行集合。
 *
 * 契约（refactoring-roadmap.md R4a + architecture-audit.md F07 / E04）：
 *   - 仅新增、修改、删除路由组时目录立即更新并只通知一次；
 *   - 同数量成员替换也要发布；
 *   - 未变化时不通知；
 *   - 普通组合的既有发布行为不变。
 *
 * 修复前：refresh 比较的是普通组合 chains，缓存里保存的却是含路由组的 allChains，
 * 所以只有组变化时漏发，已有组时每次刷新都重复发。
 */
import { describe, expect, it, vi } from 'vitest'
import { AggregateCatalog } from '../src/aggregate.ts'
import type { WorkBuddyModelInfo } from '../src/catalog.ts'
import type { AggregateStore } from '../src/store.ts'

const small: WorkBuddyModelInfo = { id: 'hy3', name: 'HY3', contextWindow: 192_000, maxOutputTokens: 8_192, supportsImages: false }
const large: WorkBuddyModelInfo = { id: 'hy4', name: 'HY4', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true }

function storeWithGroup(members: readonly string[]): AggregateStore {
  return {
    version: 1,
    enabled: true,
    providers: {},
    groups: [{ id: 'g', name: '组', members: [...members], strategy: 'round-robin', enabled: true }],
  }
}

describe('路由组变化的发布（R4a / F07）', () => {
  it('仅新增路由组：发布一次并立即可查；再刷新未变化不重复通知', async () => {
    let store: AggregateStore = { version: 1, enabled: true, providers: {} }
    const catalog = new AggregateCatalog(() => store, () => [small, large])
    await catalog.refresh()
    const listener = vi.fn()
    catalog.onChange(listener)
    store = storeWithGroup(['hy3'])
    await catalog.refresh()
    expect(catalog.findCombo('group:g')?.contextWindow).toBe(192_000)
    expect(listener).toHaveBeenCalledTimes(1)
    await catalog.refresh()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('同数量成员替换：发布一次并更新能力', async () => {
    let store = storeWithGroup(['hy3', 'hy3'])
    const catalog = new AggregateCatalog(() => store, () => [small, large])
    await catalog.refresh()
    const listener = vi.fn()
    catalog.onChange(listener)
    store = storeWithGroup(['hy4', 'hy4'])
    await catalog.refresh()
    expect(catalog.findCombo('group:g')?.contextWindow).toBe(1_000_000)
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('删除路由组：发布一次并移除该行', async () => {
    let store = storeWithGroup(['hy3'])
    const catalog = new AggregateCatalog(() => store, () => [small, large])
    await catalog.refresh()
    const listener = vi.fn()
    catalog.onChange(listener)
    store = { version: 1, enabled: true, providers: {} }
    await catalog.refresh()
    expect(catalog.findCombo('group:g')).toBeUndefined()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('已有路由组时普通组合的发布行为不变', async () => {
    let store = storeWithGroup(['hy3'])
    const catalog = new AggregateCatalog(() => store, () => [small, large])
    await catalog.refresh()
    const listener = vi.fn()
    catalog.onChange(listener)
    store = { ...storeWithGroup(['hy3']), combos: [{ name: 'chain', models: ['hy4'], strategy: 'fallback', enabled: true }] }
    await catalog.refresh()
    expect(catalog.findCombo('combo:chain')?.contextWindow).toBe(1_000_000)
    expect(listener).toHaveBeenCalledTimes(1)
  })
})
