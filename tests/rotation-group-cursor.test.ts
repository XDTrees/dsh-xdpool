/**
 * R4c（F07）：路由组的轮转游标只在组失效时清理，无变化刷新不能重置它。
 *
 * 契约（refactoring-roadmap.md R4c + architecture-audit.md F07 / E04）：
 *   - 轮转两次之间插入一次无变化刷新，下一位不重置；
 *   - 组被删除后游标清理，不残留；普通组合的游标清理行为不变；
 *   - 预览（peek）不推进游标。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { AggregateCatalog } from '../src/aggregate.ts'
import { comboChain, pruneRotation, resetComboRotation } from '../src/combos.ts'
import type { WorkBuddyModelInfo } from '../src/catalog.ts'
import type { AggregateStore } from '../src/store.ts'

const small: WorkBuddyModelInfo = { id: 'hy3', name: 'HY3', contextWindow: 192_000, maxOutputTokens: 8_192, supportsImages: false }
const large: WorkBuddyModelInfo = { id: 'hy4', name: 'HY4', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true }

function storeWithGroup(): AggregateStore {
  return {
    version: 1,
    enabled: true,
    providers: {},
    groups: [{ id: 'g', name: '组', members: ['hy3', 'hy4'], strategy: 'round-robin', enabled: true }],
  }
}

describe('路由组的轮转游标（R4c / F07）', () => {
  beforeEach(() => resetComboRotation())

  it('无变化刷新不重置游标；预览不推进游标', async () => {
    const store = storeWithGroup()
    const catalog = new AggregateCatalog(() => store, () => [small, large])
    await catalog.refresh()
    const row = catalog.findCombo('group:g')!
    expect(comboChain(row, { peek: true })).toEqual(['hy3', 'hy4'])
    expect(comboChain(row)).toEqual(['hy3', 'hy4'])
    await catalog.refresh()
    expect(comboChain(row)).toEqual(['hy4', 'hy3'])
  })

  it('组删除后游标被清理；普通组合的清理行为不变', () => {
    const comboRow = { id: 'combo:chain', name: 'chain', models: ['hy3', 'hy4'], strategy: 'round-robin' as const, stickyLimit: 1, contextWindow: 192_000, maxOutputTokens: 8_192, supportsImages: false }
    const groupRow = { ...comboRow, id: 'group:g', name: '组' }
    comboChain(comboRow)
    comboChain(groupRow)
    pruneRotation([comboRow], ['g'])
    expect(comboChain(comboRow)).toEqual(['hy4', 'hy3'])
    // 组仍存在：游标保留，继续轮转
    expect(comboChain(groupRow)).toEqual(['hy4', 'hy3'])
    // 组已删除：游标清理，重新从首位开始
    pruneRotation([comboRow], [])
    expect(comboChain(comboRow)).toEqual(['hy3', 'hy4'])
    expect(comboChain(groupRow)).toEqual(['hy3', 'hy4'])
  })
})
