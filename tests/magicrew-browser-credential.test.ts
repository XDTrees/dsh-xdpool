/**
 * The credential read expression, against a fake localStorage.
 *
 * The letsmagic frontend writes its login state under `MAGIC:user:`-prefixed
 * keys (real-machine取证 2026-11-04: 31 of 31 records in the leveldb were
 * prefixed). Reading only the bare keys made every browser login time out —
 * the CDP leg never saw a credential. Pinned here: both key sets must be read,
 * and a bare jwt must never be paired with a prefixed org (upstream answers
 * HTTP 200 + code:403 for the mismatch).
 *
 * @module dsh-xdpool/tests/magicrew-browser-credential
 */
import { describe, expect, it } from 'vitest'
import { READ_CREDENTIAL } from '../src/magicrew-browser.ts'


type Jar = Map<string, string>

/**
 * Evaluate the page-side expression the way CDP would.
 *
 * An empty-string result is the expression's "not logged in yet" answer —
 * `waitForCredential` keeps polling on it, so it is not an error here.
 */
function read(jar: Jar): Record<string, unknown> {
  const localStorage = {
    getItem: (key: string) => jar.get(key) ?? null,
  }
  // The expression is an IIFE; as a function body its return value is
  // discarded, so it is wrapped in `return` (CDP evaluates it as an expression).
  const raw = new Function('localStorage', `return (${READ_CREDENTIAL})`).call(undefined, localStorage)
  return raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>)
}

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.sig'
const ORG = 'no9a3cd3k09h'

describe('READ_CREDENTIAL', () => {
  it('reads the MAGIC:user: prefixed keys the current frontend writes', () => {
    const parsed = read(new Map([
      ['MAGIC:user:authorization', JWT],
      ['MAGIC:user:organizationCode', ORG],
    ]))
    expect(parsed.jwt).toBe(JWT)
    expect(parsed.org).toBe(ORG)
  })

  it('reads the bare keys the older frontend wrote', () => {
    const parsed = read(new Map([
      ['authorization', JWT],
      ['organizationCode', ORG],
    ]))
    expect(parsed.jwt).toBe(JWT)
    expect(parsed.org).toBe(ORG)
  })

  it('falls back to teamshareOrganizationCode when organizationCode is absent', () => {
    const parsed = read(new Map([
      ['MAGIC:user:authorization', JWT],
      ['MAGIC:user:organizationCode', ''],
      ['MAGIC:user:teamshareOrganizationCode', 'team-org'],
    ]))
    expect(parsed.org).toBe('team-org')
  })

  it('never pairs a bare jwt with a prefixed org', () => {
    // The mismatch is answered HTTP 200 + code:403 by the upstream — the
    // credential looks valid and every later call fails.
    const parsed = read(new Map([
      ['authorization', JWT],
      ['MAGIC:user:organizationCode', ORG],
    ]))
    expect(parsed.jwt).toBeUndefined()
    expect(parsed.org).toBeUndefined()
  })

  it('returns nothing while no JWT is present (user still logging in)', () => {
    expect(read(new Map([['MAGIC:user:organizationCode', ORG]])).jwt).toBeUndefined()
    expect(read(new Map()).jwt).toBeUndefined()
  })

  it('rejects a non-JWT shaped value', () => {
    const parsed = read(new Map([
      ['authorization', 'not-a-jwt'],
      ['organizationCode', ORG],
    ]))
    expect(parsed.jwt).toBeUndefined()
  })
})
