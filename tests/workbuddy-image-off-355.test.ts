/**
 * #355: a stale non-empty `imageModelIds` must not turn a NEW upstream model
 * into a text-only one.
 *
 * The list is a snapshot taken when the card saved. The roster keeps growing, so
 * "absent from the list" is not the same statement as "the user switched it off".
 * Only `imageOffModelIds` may force `supportsImages: false`; everything else
 * follows the vendor row.
 */
import { describe, expect, it } from 'vitest'
import {
  FALLBACK_WORKBUDDY_MODELS,
  fallbackModelsFor,
  normalizeModelSelection,
  toModelInfo,
  WorkBuddyCatalog,
} from '../src/catalog.ts'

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
