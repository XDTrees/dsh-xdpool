/**
 * The SSE 4011 branch must recognise both JSON shapes of the upstream code (S-05).
 *
 * The vendor's business code arrives from JSON, where `4011` may be a number or
 * the string `"4011"` depending on the endpoint. The old `=== 4011` test only
 * matched the number, so a string-form rejection silently skipped the Agent V3
 * fallback and the account went into a 4011 cooldown while `create_agent_task`
 * would still have answered. The comparison is now `String(...) === "4011"`.
 *
 * The expression is lifted out of the shipped bundle and evaluated, so this
 * guards the real code rather than a copy of the rule.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const pack = readFileSync(join(import.meta.dirname, '..', 'vendor', 'channel-pack', 'pack.js'), 'utf8')
const MARKER = 'String(error.upstreamCode) === "4011"'

describe('the SSE 4011 branch', () => {
  it('accepts the numeric and the string form, and nothing else', () => {
    // Exactly the `if (...)` condition up to the eligibility check.
    const line = pack.split('\n').find(candidate => candidate.includes(MARKER))
    expect(line, 'the SSE 4011 branch is missing from pack.js').toBeDefined()

    const start = line!.indexOf('if (') + 'if ('.length
    const end = line!.indexOf('&& this.agentV3Eligible')
    expect(start).toBeGreaterThan('if ('.length)
    expect(end).toBeGreaterThan(start)

    const expression = line!.slice(start, end)
    const matches = new Function('error', `return (${expression})`) as (error: unknown) => boolean

    expect(matches({ upstreamCode: 4011 })).toBe(true)
    expect(matches({ upstreamCode: '4011' })).toBe(true)
    expect(matches({ upstreamCode: 4012 })).toBe(false)
    expect(matches({ upstreamCode: '40110' })).toBe(false)
    expect(matches({ upstreamCode: null })).toBe(false)
    expect(matches({ upstreamCode: undefined })).toBe(false)
    expect(matches({})).toBe(false)
  })

  it('no longer uses the strict numeric comparison', () => {
    expect(pack).not.toContain('error.upstreamCode === 4011')
  })

  it('keeps the Agent V3 eligibility guard on the same branch', () => {
    expect(pack).toContain('&& this.agentV3Eligible(credential, options)) {')
  })
})
