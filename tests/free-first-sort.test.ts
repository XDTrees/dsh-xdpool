/**
 * 免费模型置顶（用户反馈）：列表里免费模型排前面，组内稳定保序。
 */
import { describe, expect, it } from 'vitest'
import { sortFreeFirst } from '../src/badges.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'

describe('sortFreeFirst', () => {
  it('免费（mul=0 / tag / -free id）在前，组内保原序', () => {
    const rows = [
      { id: 'paid-a', multiplier: 0.79 },
      { id: 'free-a', multiplier: 0 },
      { id: 'paid-b', multiplier: 1 },
      { id: 'tagged', multiplier: 0.5, tags: ['free'] },
      { id: 'hy4flash-free', multiplier: 0.29 },
      { id: 'free-b', multiplier: 0 },
    ]
    expect(sortFreeFirst(rows).map(r => r.id)).toEqual([
      'free-a', 'tagged', 'hy4flash-free', 'free-b', 'paid-a', 'paid-b',
    ])
  })

  it('不改变入参数组', () => {
    const rows = [{ id: 'a' }, { id: 'b-free' }]
    const sorted = sortFreeFirst(rows)
    expect(rows.map(r => r.id)).toEqual(['a', 'b-free'])
    expect(sorted.map(r => r.id)).toEqual(['b-free', 'a'])
  })
})

describe('catalog.visible 免费置顶', () => {
  it('混排模型里免费的先出；选中付费模型后仍只有它', () => {
    const catalog = new WorkBuddyCatalog()
    catalog.update([
      { id: 'paid', name: 'Paid', contextWindow: 100, maxOutputTokens: 10, multiplier: 1, supportsImages: false },
      { id: 'free', name: 'Free', contextWindow: 100, maxOutputTokens: 10, multiplier: 0, supportsImages: false },
    ] as never)
    expect(catalog.visible().map(m => m.id)).toEqual(['free', 'paid'])
    catalog.applySelection({ enabledModelIds: ['paid'] })
    expect(catalog.visible().map(m => m.id)).toEqual(['paid'])
  })
})
