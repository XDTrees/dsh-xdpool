/**
 * "Images can't be uploaded on the xdpool provider" — one empty default, two layers.
 *
 * The pool reports a model as text-only when its catalogue says `supportsImages: false`, and
 * the host refuses the attachment on that basis. The upstream gateway had the model right the
 * whole time (`deepseek-v4.1-flash` and friends come back with `supportsImages: true`), so the
 * capability was being lost INSIDE the plugin, twice over:
 *
 *  - `visible()` read `imageModelIds: []` as "the user chose no image-capable models" and
 *    overrode every upstream `true`. `undefined` was already the documented "follow the
 *    upstream flag"; the empty array is the same statement, because neither one was chosen.
 *  - `applyConfigFromSource()` turned that empty array into a real legacy selection, so
 *    `fallbackSelection` never reached the "keep what is in force" path — the very fallback the
 *    `enabledModelIds` half of the same chain was fixed for (issue #122).
 *
 * Both are pinned here. The catalogue half runs standalone; the host half reads the entry
 * source, since importing it would pull in the whole host runtime.
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { WorkBuddyCatalog, type WorkBuddyModelInfo } from '../src/catalog.ts'

const hostSource = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')

const MODELS: readonly WorkBuddyModelInfo[] = [
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek 4.1 Flash', contextWindow: 128_000, maxOutputTokens: 16_000, supportsImages: true },
  { id: 'legacy-text-only', name: 'Legacy', contextWindow: 64_000, maxOutputTokens: 8_000, supportsImages: false },
]

/** A catalogue already holding the live list, as it is after a successful refresh. */
function liveCatalog(): WorkBuddyCatalog {
  const catalog = new WorkBuddyCatalog('cn')
  catalog.update(MODELS)
  return catalog
}

/** `supportsImages` per model id, in the order `visible()` returns them. */
function imageFlags(catalog: WorkBuddyCatalog): Record<string, boolean | undefined> {
  return Object.fromEntries(catalog.visible().map(model => [model.id, model.supportsImages]))
}

describe('image input follows the upstream flag when nothing was chosen', () => {
  it('an empty imageModelIds is "no opinion", not "no model takes images"', () => {
    const catalog = liveCatalog()
    // Exactly what the schema used to write into a document nobody had edited.
    catalog.applySelection({ imageModelIds: [] })
    expect(imageFlags(catalog)).toEqual({
      'deepseek-v4.1-flash': true,
      'legacy-text-only': false,
    })
  })

  it('an absent imageModelIds keeps the upstream flag too', () => {
    // The documented meaning, asserted together with the empty case so the two cannot drift.
    const catalog = liveCatalog()
    catalog.applySelection({})
    expect(imageFlags(catalog)['deepseek-v4.1-flash']).toBe(true)
  })

  it('a real selection still decides, in both directions', () => {
    // The escape hatch from the card: the user's set wins, including turning a model off.
    const catalog = liveCatalog()
    catalog.applySelection({ imageModelIds: ['legacy-text-only'] })
    expect(imageFlags(catalog)).toEqual({
      'deepseek-v4.1-flash': false,
      'legacy-text-only': true,
    })
  })
})

describe('the host entry does not turn an empty legacy key into a selection', () => {
  it('legacy keys are dropped when they are empty', () => {
    // Structural: `legacySelection` must not carry `[]` / `{}` into `fallbackSelection`, or the
    // "keep what is in force" path is skipped and the empty image list reaches `visible()`.
    expect(hostSource).toContain('enabledModelIds === undefined || enabledModelIds.length === 0')
    expect(hostSource).toContain('imageModelIds === undefined || imageModelIds.length === 0')
    expect(hostSource).toContain('contextBudgets === undefined || Object.keys(contextBudgets).length === 0')
  })

  it('the legacy image list has no default, so "never chose" stays absent', () => {
    const declaration = hostSource
      .split(/\r?\n/)
      .find(line => line.includes('imageModelIds: asVolatile('))
    expect(declaration, 'the legacy imageModelIds declaration moved or was removed').toBeDefined()
    // A `default([])` here is the root of the bug: it makes the untouched document
    // indistinguishable from "the user unticked every model".
    expect(declaration).not.toContain('default(')
    expect(declaration).not.toContain('.optional()')
  })

  it('the fallback only treats an absent key as "nothing chosen"', () => {
    // The filter above already normalised the empties, so re-checking lengths here would hide
    // a regression in the filter instead of catching it.
    expect(hostSource).toContain('const legacyEmpty = legacySelection.enabledModelIds === undefined')
  })
})
