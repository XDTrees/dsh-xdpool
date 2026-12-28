/**
 * #355: a stale non-empty `imageModelIds` must not turn a NEW upstream model
 * into a text-only one.
 *
 * The list is a snapshot taken when the card saved. The roster keeps growing, so
 * "absent from the list" is not the same statement as "the user switched it off".
 * Only `imageOffModelIds` may force `supportsImages: false`; everything else
 * follows the vendor row.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  FALLBACK_WORKBUDDY_MODELS,
  fallbackModelsFor,
  mergeModelSelection,
  normalizeModelSelection,
  toModelInfo,
  WorkBuddyCatalog,
} from '../src/catalog.ts'
import { draftFromStatus, draftIsDirty } from '../src/client/PoolCard.tsx'
import type { PoolWebModelSelection, PoolWebStatus } from '../src/status-paths.ts'

/* 卡片现在经 PoolCard → ApixdPage → ModelArea 用到 portal（`react-dom` 由宿主提供）。 */
vi.mock('react-dom', () => ({ createPortal: (node: unknown) => node }))

/**
 * The stale list from the issue report, restricted to ids this roster knows
 * (`kimi-k3.1-pro` belongs to the aggregate catalogue, not the CN fallback).
 */
const STALE_LIST = ['hy4std', 'hy4flash-free', 'deepseek-v4.1-flash', 'glm-5.3', 'glm-5.3-flash', 'kimi-k3-1']

describe('#355 a stale image whitelist no longer downgrades new models', () => {
  it('keeps the vendor flag for a model the old list does not mention', () => {
    const catalog = new WorkBuddyCatalog()
    catalog.applySelection(normalizeModelSelection({ imageModelIds: STALE_LIST }))
    const visible = catalog.visible()
    // The reported model: absent from the list, vision-capable upstream.
    expect(visible.find(model => model.id === 'kimi-k3.2-flash')?.supportsImages).toBe(true)
    // Listed ids are still on.
    for (const id of STALE_LIST) expect(visible.find(model => model.id === id)?.supportsImages).toBe(true)
  })

  it('treats an empty list as "no opinion", not "everything off"', () => {
    const catalog = new WorkBuddyCatalog()
    catalog.applySelection(normalizeModelSelection({ imageModelIds: [] }))
    expect(catalog.visible().find(model => model.id === 'kimi-k3.2-flash')?.supportsImages).toBe(true)
    expect(catalog.visible().find(model => model.id === 'glm-5.1')?.supportsImages).toBe(false)
  })

  it('still honours an explicit off even when the vendor says the model can see', () => {
    const catalog = new WorkBuddyCatalog()
    catalog.applySelection(normalizeModelSelection({ imageOffModelIds: ['kimi-k3.2-flash'] }))
    expect(catalog.visible().find(model => model.id === 'kimi-k3.2-flash')?.supportsImages).toBe(false)
    // And switching it back on wins over nothing, because OFF is the only negative.
    catalog.applySelection(normalizeModelSelection({ imageModelIds: ['kimi-k3.2-flash'] }))
    expect(catalog.visible().find(model => model.id === 'kimi-k3.2-flash')?.supportsImages).toBe(true)
  })
})

describe('#355 the roster knows the model even when the live fetch fails', () => {
  it('ships kimi-k3.2-flash in the built-in fallback with image support', () => {
    const row = FALLBACK_WORKBUDDY_MODELS.find(model => model.id === 'kimi-k3.2-flash')
    expect(row).toBeDefined()
    expect(row?.supportsImages).toBe(true)
    expect(fallbackModelsFor('cn').some(model => model.id === 'kimi-k3.2-flash')).toBe(true)
  })

  it('overrides a stale upstream row that omits or denies the capability', () => {
    /*
     * The gateway's row is generated upstream and has lagged behind the vendor
     * before; a stale `false` here is what makes the host refuse an attachment.
     */
    for (const upstream of [undefined, false]) {
      const info = toModelInfo({
        id: 'kimi-k3.2-flash',
        name: 'Kimi-K3.2-Flash',
        contextWindow: 1_000_000,
        maxTokens: 64_000,
        ...upstream === undefined ? {} : { supportsImages: upstream },
      })
      expect(info.supportsImages).toBe(true)
    }
    // A model that is not on the known-vision list keeps whatever the gateway said.
    expect(toModelInfo({
      id: 'some-text-model', name: 'Text', contextWindow: 1000, maxTokens: 100, supportsImages: false,
    }).supportsImages).toBe(false)
  })
})

/**
 * 卡片草稿只读 `selection` + `models`，所以这里给一个最小文档即可：整份
 * `PoolWebStatus` 的其余字段与图像勾选无关。
 */
function statusOf(
  selection: PoolWebModelSelection,
  models: readonly { id: string; supportsImages: boolean }[],
): PoolWebStatus {
  return { selection, models } as unknown as PoolWebStatus
}

/**
 * 同一个 id 同时留在两张清单里时，前后端必须给同一个答案。
 *
 * 这不是假想状态：`imageModelIds` 是旧版保存下来的，`imageOffModelIds` 是后来才有的，
 * 一次只带一侧的部分更新就可能把同一个 id 留在两边。后端 `visible()` 先看 ON，卡片
 * 也必须先看 ON，否则勾选框画的是「关」、目录按「开」发请求。
 */
describe('#355 an id in BOTH image lists resolves the same way everywhere', () => {
  it('backend reads it as ON (ON → OFF → upstream)', () => {
    const both = ['kimi-k3.2-flash']
    const catalog = new WorkBuddyCatalog()
    catalog.applySelection(normalizeModelSelection({ imageModelIds: both, imageOffModelIds: both }))
    expect(catalog.visible().find(model => model.id === 'kimi-k3.2-flash')?.supportsImages).toBe(true)
  })

  it('card paints it as ticked and does NOT call a fresh draft dirty', () => {
    const both = ['kimi-k3.2-flash']
    // 上游说 false：显式开必须压过它，否则这个用例在「上游恰好为 true」时没有意义。
    const status = statusOf(
      { enabledModelIds: both, imageModelIds: both, imageOffModelIds: both },
      [{ id: 'kimi-k3.2-flash', supportsImages: false }],
    )
    const draft = draftFromStatus(status)
    expect(draft['kimi-k3.2-flash']?.images).toBe(true)
    expect(draftIsDirty(status, draft)).toBe(false)
  })
})

/**
 * 部分更新的合并与去冲突：只提交一侧时，另一侧是「保留」而不是「清空」，
 * 并且新提交的那一侧要赢。
 */
describe('#355 merging a one-sided save cannot leave an id in both lists', () => {
  it('a newly explicit ON leaves the retained OFF list', () => {
    const merged = mergeModelSelection(
      { imageModelIds: ['glm-5.3'], imageOffModelIds: ['kimi-k3.2-flash'] },
      { imageModelIds: ['glm-5.3', 'kimi-k3.2-flash'] },
    )
    expect(merged.imageModelIds).toEqual(['glm-5.3', 'kimi-k3.2-flash'])
    expect(merged.imageOffModelIds).toEqual([])
    // 落盘之后目录读到的就是「开」，与自己刚点的勾一致。
    const catalog = new WorkBuddyCatalog()
    catalog.applySelection(normalizeModelSelection(merged))
    expect(catalog.visible().find(model => model.id === 'kimi-k3.2-flash')?.supportsImages).toBe(true)
  })

  it('a newly explicit OFF leaves the retained ON list', () => {
    const merged = mergeModelSelection(
      { imageModelIds: ['glm-5.3', 'kimi-k3.2-flash'] },
      { imageOffModelIds: ['kimi-k3.2-flash'] },
    )
    expect(merged.imageModelIds).toEqual(['glm-5.3'])
    expect(merged.imageOffModelIds).toEqual(['kimi-k3.2-flash'])
    const catalog = new WorkBuddyCatalog()
    catalog.applySelection(normalizeModelSelection(merged))
    expect(catalog.visible().find(model => model.id === 'kimi-k3.2-flash')?.supportsImages).toBe(false)
  })

  it('names only one list: the other side, plus the enable list and budgets, are inherited', () => {
    const merged = mergeModelSelection(
      {
        enabledModelIds: ['glm-5.3'],
        imageModelIds: ['glm-5.3'],
        imageOffModelIds: ['kimi-k3.2-flash'],
        contextBudgets: { 'glm-5.3': 200_000 },
      },
      { imageOffModelIds: ['kimi-k3.2-flash', 'hy4std'] },
    )
    expect(merged.enabledModelIds).toEqual(['glm-5.3'])
    expect(merged.imageModelIds).toEqual(['glm-5.3'])
    expect(merged.imageOffModelIds).toEqual(['kimi-k3.2-flash', 'hy4std'])
    expect(merged.contextBudgets).toEqual({ 'glm-5.3': 200_000 })
  })

  it('one request naming the same id on both sides stores it ON only', () => {
    const merged = mergeModelSelection({}, {
      imageModelIds: ['glm-5.3', 'kimi-k3.2-flash'],
      imageOffModelIds: ['kimi-k3.2-flash'],
    })
    expect(merged.imageModelIds).toEqual(['glm-5.3', 'kimi-k3.2-flash'])
    expect(merged.imageOffModelIds).toEqual([])
  })

  it('heals a stored pair that already contradicts itself (ON wins)', () => {
    const merged = mergeModelSelection(
      { imageModelIds: ['kimi-k3.2-flash'], imageOffModelIds: ['kimi-k3.2-flash'] },
      {},
    )
    expect(merged.imageModelIds).toEqual(['kimi-k3.2-flash'])
    expect(merged.imageOffModelIds).toEqual([])
  })
})
