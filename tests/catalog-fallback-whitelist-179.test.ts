import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyCatalog, fallbackModelsFor } from '../src/catalog.ts'
import { POOL_LANE_NONE_ID, readLaneModels, saveLaneModels } from '../src/client/lane-helpers.ts'

afterEach(() => vi.unstubAllGlobals())

describe.each(['cn', 'global'] as const)('#179 %s 目录降级', region => {
  const id = fallbackModelsFor(region)[0]!.id
  const extra = 'live-only-model'
  it.each([
    { name: '部分命中仍按选择过滤', saved: [id, extra], visible: [id] },
    { name: '全部未命中不开放未选模型', saved: [extra], visible: [] },
    { name: '全部关闭', saved: [POOL_LANE_NONE_ID], visible: [] },
    { name: '仅选目录内已有项', saved: [id], visible: [id] },
  ])('$name', ({ saved, visible }) => {
    const catalog = new WorkBuddyCatalog(region)
    catalog.applySelection({ enabledModelIds: saved })
    expect(catalog.visible().map(row => row.id)).toEqual(visible)
  })

  it('空数组仍按未配置处理', () => {
    const catalog = new WorkBuddyCatalog(region)
    const all = catalog.visible()
    catalog.applySelection({ enabledModelIds: [] })
    expect(catalog.visible()).toEqual(all)
  })

  it('线上恢复后继续使用保存的选择', () => {
    const catalog = new WorkBuddyCatalog(region)
    const live = [{ id: extra, name: extra, credits: 'x0.5 credits', maxInputTokens: 200000, maxOutputTokens: 64000, supportsImages: true }]
    catalog.applySelection({ enabledModelIds: [extra] })
    catalog.updateFromUpstream(live as never)
    catalog.reset()
    expect(catalog.visible()).toEqual([])
    catalog.updateFromUpstream(live as never)
    expect(catalog.visible().map(row => row.id)).toEqual([extra])
  })

  it.each([
    { enabled: [id, extra, extra], count: 1 },
    { enabled: [extra], count: 1 },
    { enabled: [POOL_LANE_NONE_ID], count: 0 },
    { enabled: [id], count: 0 },
    { enabled: [], count: 0 },
  ])('提示只计入缺失的已选模型 $enabled', async ({ enabled, count }) => {
    vi.stubGlobal('fetch', async () => Response.json({
      catalogSource: 'fallback', models: [{ id }], selection: { enabledModelIds: enabled },
    }))
    const answer = await readLaneModels(region)
    expect(answer.ok && (answer.value.missingSelectedIds ?? []).length).toBe(count)
  })

  it('单项切换保留缺失项，显式全关仍可覆盖', async () => {
    const writes: string[][] = []
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      if (init.method === 'POST') {
        writes.push(JSON.parse(String(init.body)).enabledModelIds)
        return Response.json({ ok: true })
      }
      return Response.json({ catalogSource: 'fallback', models: [{ id }], selection: { enabledModelIds: [extra] } })
    })
    const answer = await readLaneModels(region)
    if (!answer.ok) throw new Error('missing status')
    await saveLaneModels(region, [id], answer.value.missingSelectedIds)
    await saveLaneModels(region, [POOL_LANE_NONE_ID])
    expect(writes).toEqual([[id, extra], [POOL_LANE_NONE_ID]])
  })
})
