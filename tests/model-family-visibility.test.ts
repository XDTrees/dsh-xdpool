/**
 * Ticking one row of a price family must not hide its siblings.
 *
 * Background, captured from the live gateways: a product line is published as
 * SEVERAL rows that share one display name and differ only in price —
 * `deepseek-v4.1-flash` x0.00 / `deepseek-v4.1-flash-sg` x0.03 on global, and
 * `hy3` x0.00 / `hy3-x` x0.05 on CN. `visible()` filters by an id allow-set, so
 * a selection that names one row used to drop the other, and the picker showed a
 * product line with half of its rows missing. The user reads that as "the plugin
 * deleted my model", and nothing on the card explains which tick did it.
 *
 * The second half of the contract is the stale selection: ids are saved, the
 * gateway renames rows between refreshes, and a saved list that matches nothing
 * must not publish zero models.
 */
import { describe, expect, it } from 'vitest'
import { resolveAllowSet, WorkBuddyCatalog } from '../src/catalog.ts'
import { familyIdsOf } from '../src/siblings.ts'
import type { WorkBuddyModelInfo } from '../src/catalog.ts'

const CN_FAMILY = [
  { id: 'hy3', name: 'Hy3' },
  { id: 'hy3-x', name: 'Hy3' },
  { id: 'glm-5.3', name: 'GLM-5.3' },
]

describe('familyIdsOf', () => {
  it('groups rows by display name, not by an id prefix', () => {
    expect(familyIdsOf(CN_FAMILY[0] as { id: string; name: string }, CN_FAMILY)).toEqual(['hy3', 'hy3-x'])
  })

  it('returns just the id when the name is unique', () => {
    expect(familyIdsOf(CN_FAMILY[2] as { id: string; name: string }, CN_FAMILY)).toEqual(['glm-5.3'])
  })
})

describe('resolveAllowSet', () => {
  it('treats an absent or empty selection as "everything"', () => {
    expect(resolveAllowSet(undefined, CN_FAMILY)).toBeUndefined()
    expect(resolveAllowSet([], CN_FAMILY)).toBeUndefined()
  })

  it('widens one ticked row to its whole price family', () => {
    expect([...resolveAllowSet(['hy3'], CN_FAMILY)!].sort()).toEqual(['hy3', 'hy3-x'])
    expect([...resolveAllowSet(['hy3-x'], CN_FAMILY)!].sort()).toEqual(['hy3', 'hy3-x'])
  })

  it('leaves an unrelated model filtered out', () => {
    expect([...resolveAllowSet(['hy3'], CN_FAMILY)!]).not.toContain('glm-5.3')
  })

  it('falls back to "everything" when no saved id exists any more', () => {
    expect(resolveAllowSet(['hy3-renamed-away'], CN_FAMILY)).toBeUndefined()
  })

  it('keeps the known part of a partly stale selection', () => {
    expect([...resolveAllowSet(['gone', 'glm-5.3'], CN_FAMILY)!]).toEqual(['glm-5.3'])
  })
})

/** Minimal catalogue rows; only the fields `visible()` reads matter here. */
function rows(): WorkBuddyModelInfo[] {
  return [
    { id: 'hy3', name: 'Hy3', contextWindow: 192_000, maxOutputTokens: 8_192, multiplier: 0, supportsImages: false },
    { id: 'hy3-x', name: 'Hy3', contextWindow: 192_000, maxOutputTokens: 8_192, multiplier: 0.05, supportsImages: false },
    { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 128_000, maxOutputTokens: 8_192, multiplier: 0.79, supportsImages: false },
  ]
}

describe('visible() with a family selection', () => {
  it('shows both rows of the ticked family and hides the rest', () => {
    const catalog = new WorkBuddyCatalog('cn')
    catalog.update(rows())
    catalog.applySelection({ enabledModelIds: ['hy3'] })
    expect(catalog.visible().map(model => model.id)).toEqual(['hy3', 'hy3-x'])
  })

  it('publishes the whole catalogue when the saved ids are all stale', () => {
    const catalog = new WorkBuddyCatalog('cn')
    catalog.update(rows())
    catalog.applySelection({ enabledModelIds: ['hy3-free-2025'] })
    expect(catalog.visible().map(model => model.id)).toEqual(['hy3', 'hy3-x', 'glm-5.3'])
  })
})
