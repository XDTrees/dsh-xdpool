import { expect, it } from 'vitest'
import { WorkBuddyCatalog, legacyModelSelection, normalizeModelSelection } from '../src/catalog.ts'

it('inherits upstream images for legacy default arrays but preserves regional explicit disable', () => {
  const catalog = new WorkBuddyCatalog()
  catalog.applySelection(legacyModelSelection({ imageModelIds: [] }))
  expect(catalog.visible().find(m => m.id === 'hy4std')?.supportsImages).toBe(true)
  catalog.applySelection({ imageModelIds: [] })
  expect(catalog.visible().every(m => !m.supportsImages)).toBe(true)
  catalog.applySelection({ imageModelIds: ['hy4std'] })
  expect(catalog.visible().find(m => m.id === 'hy4std')?.supportsImages).toBe(true)
  expect(catalog.visible().find(m => m.id !== 'hy4std')?.supportsImages).toBe(false)
})

/**
 * A SAVED selection with an empty image list follows the upstream flag.
 *
 * The card writes `imageModelIds` unconditionally, so `[]` arrives both when the
 * user never touched the image switches and when they turned every one off. The
 * settings path normalises it to "no opinion" before the catalogue sees it; the
 * catalogue itself keeps the ability to express an explicit all-off for callers
 * that really mean it (the previous test pins that).
 *
 * Regression this guards: one ordinary save from the card stored `[]`, every
 * pool model then resolved as text-only, and the host refused images with
 * MODEL_DOES_NOT_SUPPORT_IMAGES for models the upstream marks supportsImages.
 */
it('normalises an empty saved image list to "follow upstream"', () => {
  expect(normalizeModelSelection({})).toEqual({})
  expect(normalizeModelSelection({ imageModelIds: [] })).toEqual({})

  const catalog = new WorkBuddyCatalog()
  catalog.applySelection(normalizeModelSelection({ imageModelIds: [] }))
  expect(catalog.visible().find(m => m.id === 'hy4std')?.supportsImages).toBe(true)
  /* And a non-empty list still decides both directions. */
  catalog.applySelection(normalizeModelSelection({ imageModelIds: ['hy4std'] }))
  expect(catalog.visible().find(m => m.id === 'hy4std')?.supportsImages).toBe(true)
  expect(catalog.visible().find(m => m.id !== 'hy4std')?.supportsImages).toBe(false)
})

it('keeps the rest of an empty-image selection untouched', () => {
  const normalized = normalizeModelSelection({ imageModelIds: [], enabledModelIds: ['hy4std'], contextBudgets: { hy4std: 100000 } })
  expect(normalized).toEqual({ enabledModelIds: ['hy4std'], contextBudgets: { hy4std: 100000 } })
  expect(normalized.imageModelIds).toBeUndefined()
})
