import { expect, it } from 'vitest'
import { REQUEST_IMAGE_BUDGETS, requestImageMaxBytes } from '../src/adapter.ts'

/**
 * The pi-ai 0.2.x host computes the per-image cap as
 *
 *   floor(maxRequestImageBytes / requestImageBudgetCount / 4) * 3
 *
 * and hands the result to the attachment store, which rejects anything that is
 * not a positive integer with `INVALID_ATTACHMENT_REF: Image request
 * maxImageBytes must be a positive integer.` An absent count makes the whole
 * expression NaN, so every image fails after the capability gate has passed —
 * exactly what the real profile showed once the model was correctly advertised
 * as image-capable.
 */
it('derives a positive integer per-image cap on the 0.2 formula', () => {
  const bytes = requestImageMaxBytes()
  expect(Number.isSafeInteger(bytes)).toBe(true)
  expect(bytes).toBeGreaterThan(0)
  /* And the cap is still the host's 1 MiB ceiling, not the whole 20 MiB request. */
  expect(bytes).toBe(1_048_576)
})

it('keeps the request budget split across a positive whole number of images', () => {
  expect(Number.isSafeInteger(REQUEST_IMAGE_BUDGETS.requestImageBudgetCount)).toBe(true)
  expect(REQUEST_IMAGE_BUDGETS.requestImageBudgetCount).toBeGreaterThan(0)
  /* The split allowance must still be able to encode something at all. */
  const allocated = Math.floor(
    REQUEST_IMAGE_BUDGETS.maxRequestImageBytes / REQUEST_IMAGE_BUDGETS.requestImageBudgetCount / 4,
  ) * 3
  expect(allocated).toBeGreaterThan(0)
  expect(REQUEST_IMAGE_BUDGETS.maxImageBytes).toBeGreaterThan(0)
})

it('would have caught the regression: without the count the host sees NaN', () => {
  const withoutCount = Math.floor(20_971_520 / (undefined as unknown as number) / 4) * 3
  expect(Number.isSafeInteger(withoutCount)).toBe(false)
})
