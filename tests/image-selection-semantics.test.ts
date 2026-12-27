import { expect, it } from 'vitest'
import { WorkBuddyCatalog, legacyModelSelection, normalizeModelSelection } from '../src/catalog.ts'

it('inherits upstream images for legacy default arrays and for ids the user never switched', () => {
  const catalog = new WorkBuddyCatalog()
  catalog.applySelection(legacyModelSelection({ imageModelIds: [] }))
  expect(catalog.visible().find(m => m.id === 'hy4std')?.supportsImages).toBe(true)
  /*
   * An ON list no longer implies "everything else is text-only": ids it does not
   * mention are "no opinion" and follow the vendor (issue #355 — a model added
   * upstream after the list was saved used to be silently downgraded).
   */
  catalog.applySelection({ imageModelIds: ['hy4std'] })
  expect(catalog.visible().find(m => m.id === 'hy4std')?.supportsImages).toBe(true)
  expect(catalog.visible().find(m => m.id === 'glm-5.3')?.supportsImages).toBe(true)
  // A model the vendor itself marks text-only stays text-only.
  expect(catalog.visible().find(m => m.id === 'glm-5.1')?.supportsImages).toBe(false)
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
  /* An explicit OFF entry is what decides the negative direction. */
  catalog.applySelection(normalizeModelSelection({ imageModelIds: ['hy4std'], imageOffModelIds: ['glm-5.3'] }))
  expect(catalog.visible().find(m => m.id === 'hy4std')?.supportsImages).toBe(true)
  expect(catalog.visible().find(m => m.id === 'glm-5.3')?.supportsImages).toBe(false)
  // An empty off list is "nothing is off", not "everything is off".
  expect(normalizeModelSelection({ imageOffModelIds: [] })).toEqual({})
})

it('keeps the rest of an empty-image selection untouched', () => {
  const normalized = normalizeModelSelection({ imageModelIds: [], enabledModelIds: ['hy4std'], contextBudgets: { hy4std: 100000 } })
  expect(normalized).toEqual({ enabledModelIds: ['hy4std'], contextBudgets: { hy4std: 100000 } })
  expect(normalized.imageModelIds).toBeUndefined()
})

it('keeps the explicit-off list alongside an empty on list', () => {
  /* Switching one model off before ever switching one on must survive saving. */
  expect(normalizeModelSelection({ imageOffModelIds: ['glm-5.3'] })).toEqual({ imageOffModelIds: ['glm-5.3'] })
  expect(legacyModelSelection({ imageOffModelIds: [] })).toEqual({})
  expect(legacyModelSelection({ imageOffModelIds: ['glm-5.3'] })).toEqual({ imageOffModelIds: ['glm-5.3'] })
})
