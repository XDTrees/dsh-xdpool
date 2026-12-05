/**
 * pi-ai divides `maxRequestImageBytes` by `requestImageBudgetCount` to size one
 * image's byte budget. Omitting the field made the divisor `undefined`, the
 * quotient `NaN`, and pi-ai rejected the profile with
 * "maxImageBytes must be a positive integer" — image requests failed before
 * ever reaching the route (issue #239).
 *
 * The budgets are spread onto the provider profile from a module-level literal,
 * so the check reads the source: it is the shape a future edit would silently
 * drop, and driving the profile needs a host the unit tests do not assemble.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const source = readFileSync(new URL('../src/adapter.ts', import.meta.url), 'utf8')

describe('pi-ai image request budgets', () => {
  it('declares every field the image budget resolver divides by', () => {
    const budgets = source.slice(
      source.indexOf('const REQUEST_IMAGE_BUDGETS'),
      source.indexOf('} as const', source.indexOf('const REQUEST_IMAGE_BUDGETS')),
    )
    expect(budgets).toContain('maxRequestImageBytes: 20_971_520')
    expect(budgets).toContain('requestImagePixelBudget: 4_194_304')
    expect(budgets).toContain('requestImageMaxBytes: 1_048_576')
    expect(budgets).toContain('requestImageBudgetCount: 20')
  })

  it('spreads the budgets onto the provider profile', () => {
    expect(source).toContain('...REQUEST_IMAGE_BUDGETS,')
  })
})
