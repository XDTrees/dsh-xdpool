import { describe, expect, it } from 'vitest'
import { Config } from '../src/index.ts'
import { normalizeMarvisUskeyMode } from '../src/marvis-protocol.ts'

/**
 * Backwards compatibility for the removed `local` uskey mode.
 *
 * Old profiles may still carry `marvisUskeyMode: "local"`. Dropping the mode must not make the
 * whole settings object fail to parse, and the runtime must not keep generating random tickets:
 * it maps the legacy value to `auto` (native signing when available, otherwise fail closed).
 */

describe('Marvis uskey mode config compatibility', () => {
  it('still parses the legacy local value', () => {
    const parsed = Config({ marvisUskeyMode: 'local' })
    expect(parsed.marvisUskeyMode).toBe('local')
    expect(normalizeMarvisUskeyMode(parsed.marvisUskeyMode)).toBe('auto')
  })

  it('keeps the missing value defaulting to auto', () => {
    const parsed = Config({})
    expect(parsed.marvisUskeyMode).toBe('auto')
  })

  it('accepts both current modes unchanged', () => {
    expect(normalizeMarvisUskeyMode(Config({ marvisUskeyMode: 'auto' }).marvisUskeyMode)).toBe('auto')
    expect(normalizeMarvisUskeyMode(Config({ marvisUskeyMode: 'native' }).marvisUskeyMode)).toBe('native')
  })
})
