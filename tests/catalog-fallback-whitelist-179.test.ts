/**
 * #179：live 目录保存的白名单在回退内置表后被静默丢弃。
 * 仅当 fallback 且白名单含当前表不存在的 id 时，跳过白名单裁剪；其它行为不变。
 */
import { describe, expect, it } from 'vitest'
import { WorkBuddyCatalog, fallbackModelsFor } from '../src/catalog.ts'

function upstreamModel(id: string) {
  return { id, name: id, credits: 'x0.5 credits', maxInputTokens: 200_000, maxOutputTokens: 64_000, supportsImages: true }
}

const fallbackIds = (region: 'cn' | 'global' = 'cn') => fallbackModelsFor(region).map(model => model.id)
const defaultVisibleIds = (region: 'cn' | 'global' = 'cn') => new WorkBuddyCatalog(region).visible().map(model => model.id)

describe('#179 fallback 遇到 live 白名单不静默丢模型', () => {
  it('白名单引用 fallback 不存在的 live 模型 id → 展示完整 fallback 表', () => {
    const catalog = new WorkBuddyCatalog('cn')
    expect(catalog.currentSource()).toBe('fallback')
    const all = fallbackIds('cn')
    catalog.applySelection({ enabledModelIds: ['live-only-free-model', all[0] as string] })
    expect(catalog.visible().map(model => model.id)).toEqual(defaultVisibleIds('cn'))
  })

  it('仅有未知 live id 的白名单同样不裁成空列表', () => {
    const catalog = new WorkBuddyCatalog('cn')
    catalog.applySelection({ enabledModelIds: ['live-only-a', 'live-only-b'] })
    expect(catalog.visible().map(model => model.id)).toEqual(defaultVisibleIds('cn'))
  })

  it('从 live 重置回 fallback 后，旧 live 白名单不再让列表缩水', () => {
    const catalog = new WorkBuddyCatalog('cn')
    catalog.updateFromUpstream([upstreamModel('live-only-x'), upstreamModel('live-only-y')] as never)
    catalog.applySelection({ enabledModelIds: ['live-only-x'] })
    expect(catalog.currentSource()).toBe('live')
    expect(catalog.visible().map(model => model.id)).toEqual(['live-only-x'])
    catalog.reset()
    expect(catalog.currentSource()).toBe('fallback')
    expect(catalog.visible().map(model => model.id)).toEqual(defaultVisibleIds('cn'))
  })

  it('国际版 fallback 同样适用', () => {
    const catalog = new WorkBuddyCatalog('global')
    catalog.applySelection({ enabledModelIds: ['global-live-only', fallbackIds('global')[0] as string] })
    expect(catalog.visible().map(model => model.id)).toEqual(defaultVisibleIds('global'))
  })
})

describe('#179 既有契约保持不变', () => {
  it('全新 fallback 目录仅勾选表内已知模型时仍严格过滤', () => {
    const catalog = new WorkBuddyCatalog('cn')
    const all = fallbackIds('cn')
    catalog.applySelection({ enabledModelIds: [all[0] as string] })
    expect(catalog.visible().map(model => model.id)).toEqual([all[0]])
  })

  it('live 来源仍按 enabledModelIds 过滤（不会因为白名单缺项而放开）', () => {
    const catalog = new WorkBuddyCatalog('cn')
    catalog.updateFromUpstream([upstreamModel('live-a'), upstreamModel('live-b')] as never)
    catalog.applySelection({ enabledModelIds: ['live-a'] })
    expect(catalog.currentSource()).toBe('live')
    expect(catalog.visible().map(model => model.id)).toEqual(['live-a'])
  })

  it('空数组/未设置仍表示全部可用', () => {
    const catalog = new WorkBuddyCatalog('cn')
    catalog.applySelection({ enabledModelIds: [] })
    expect(catalog.visible().map(model => model.id)).toEqual(defaultVisibleIds('cn'))
    catalog.applySelection({})
    expect(catalog.visible().map(model => model.id)).toEqual(defaultVisibleIds('cn'))
  })
})
