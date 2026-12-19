/**
 * R4g（F10，用户裁决）：空列表在各边界的含义保持现状，本文件是转换对照表的回归守护。
 *
 * | 边界 | 缺省（未设置） | 空数组 [] | 非空 | 全关哨兵 |
 * |---|---|---|---|---|
 * | 主池目录 catalog.applySelection({enabledModelIds}) | 全部可见 | 全部可见（兼容旧配置） | 只显示所列 | — |
 * | 图像勾选 imageModelIds | 跟随上游 | 跟随上游（规范化为未设置） | 只启用所列 | 列表非空但不含某模型 = 显式关闭 |
 * | 宿主选择器桥接 laneSelectionFrom | 不限制 | 全部禁用（选择器为空） | 只允许所列 | — |
 * | 渠道包禁用集 laneAllowedIds | 不禁用 | 全部禁用 | 禁用未列出的 | — |
 * | 局域网共享 relay.models | 共享全部 | 不共享任何模型 | 只共享所列 | — |
 *
 * 渠道包内的 `laneAllowedIds` 极性由 pack-lane-allowed-polarity.test.ts 守护；
 * 豆包的禁用集与 `__none__` 由 doubao-picker-selection / pack-lane-allowed-polarity 守护。
 * 禁止把任一边界统一改成“空即全关”。
 */
import { describe, expect, it } from 'vitest'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { normalizeModelSelection, type ModelSelection } from '../src/catalog.ts'
import { laneSelectionFrom, laneForRegion } from '../src/model-switch-bridge.ts'
import { normalizeStore } from '../src/store.ts'

describe('空列表的边界转换对照表（R4g / F10）', () => {
  const rows = [
    { id: 'hy3', name: 'HY3', contextWindow: 192_000, maxOutputTokens: 8_192, supportsImages: true },
    { id: 'hy4', name: 'HY4', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true },
  ]

  it('主池目录：缺省与空数组都显示全部；非空只显示所列', () => {
    const catalog = new WorkBuddyCatalog()
    catalog.updateFromUpstream(rows, 'cn')
    expect(catalog.visible().map(model => model.id)).toEqual(['hy3', 'hy4'])
    catalog.applySelection({ enabledModelIds: [] })
    expect(catalog.visible().map(model => model.id)).toEqual(['hy3', 'hy4'])
    catalog.applySelection({ enabledModelIds: ['hy4'] })
    expect(catalog.visible().map(model => model.id)).toEqual(['hy4'])
  })

  it('图像勾选：空数组规范为跟随上游，其余字段不变', () => {
    const selection: ModelSelection = { enabledModelIds: ['hy3'], imageModelIds: [] }
    expect(normalizeModelSelection(selection)).toEqual({ enabledModelIds: ['hy3'] })
  })

  it('宿主选择器桥接：缺省为不限制，空数组为全部禁用，不能混同', () => {
    const lanes = laneSelectionFrom(undefined, [])
    expect(lanes[laneForRegion('cn')]).toBeUndefined()
    expect(lanes[laneForRegion('global')]).toEqual([])
  })

  it('局域网共享：缺省共享全部，空数组不共享任何模型', () => {
    expect(normalizeStore({ version: 1 }).relay).toBeUndefined()
    expect(normalizeStore({ version: 1, relay: { models: [] } }).relay?.models).toEqual([])
  })

  it('往返：保存非空选择后重新读取，目录与桥接得到同一集合', () => {
    const saved = { enabledModelIdsCn: ['hy4'] }
    const catalog = new WorkBuddyCatalog()
    catalog.updateFromUpstream(rows, 'cn')
    catalog.applySelection({ enabledModelIds: saved.enabledModelIdsCn })
    const lanes = laneSelectionFrom(saved.enabledModelIdsCn, undefined)
    expect(catalog.visible().map(model => model.id)).toEqual(['hy4'])
    expect(lanes[laneForRegion('cn')]).toEqual(['hy4'])
  })
})
