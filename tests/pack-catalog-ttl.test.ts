/**
 * The vendored channel pack's model catalogue, and how long it stays trusted.
 *
 * Each adapter used to fetch its catalogue once per process and never again
 * (`if (this.remoteModels !== void 0) return;`), so a vendor renaming a model or
 * changing its multiplier only reached the card after a DSH restart. The
 * multiplier is part of the display name (`Qwen3.8-Max · x0.5→x0.2`), which makes
 * that a price a user reads off a screen that can be hours stale — exactly the
 * report that prompted this: qoder's `deepseek-v4.1-flash` had been renamed to
 * `DeepSeek-Flash` and made free, and the card still showed the old row.
 *
 * `pack.js` is a vendor build artifact, so these are source assertions: they
 * cannot drive the adapter, but they fail loudly when a vendor refresh drops the
 * patch — the failure mode that matters, since a silent revert would restore
 * restart-only catalogs with no symptom until the next rename.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const pack = readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')

const ttlStart = pack.indexOf('// [xdpool-local] How long a successfully fetched model catalog is trusted.')
const ttlEnd = pack.indexOf('var RemoteCatalogGate = class', ttlStart)
if (ttlStart < 0 || ttlEnd < 0) throw new Error('missing vendored catalog TTL block')
const ttlBlock = pack.slice(ttlStart, ttlEnd)

interface TtlHarness {
  remoteModelsStale(owner: { remoteModels?: unknown }): boolean
  REMOTE_CATALOG_TTL_MS: number
}

/** Execute the real vendored TTL function with a controlled clock and env. */
function ttlHarness(configured: string | undefined, now: () => number): TtlHarness {
  const env: Record<string, string | undefined> = {}
  if (configured !== undefined) env['DSH_XDPOOL_CATALOG_TTL_MS'] = configured
  return new Function('process', 'Date', `${ttlBlock}\nreturn { remoteModelsStale, REMOTE_CATALOG_TTL_MS };`)(
    { env },
    { now },
  ) as TtlHarness
}

describe('the vendored catalogue cache expires', () => {
  it('defines the TTL and the stale check', () => {
    expect(pack).toContain('var REMOTE_CATALOG_TTL_MS = ')
    expect(pack).toContain('function remoteModelsStale(owner)')
    // Ten minutes by default, overridable so a test host can prove a refetch
    // without waiting one out.
    expect(pack).toContain('process.env.DSH_XDPOOL_CATALOG_TTL_MS')
  })

  it('routes every lazy loader through it', () => {
    // Nine adapters: four fetch-guard adapters, one short-guard adapter and four
    // getter-style loaders. A count, because the failure this guards against is a
    // vendor refresh reverting ONE of them and the others still looking fine.
    expect((pack.match(/!remoteModelsStale\(this\)/gu) ?? []).length).toBe(9)
    expect(pack).not.toContain('if (this.remoteModels !== void 0 || fetchRemote === void 0) return;')
  })

  it('keeps the post-fetch recheck that returns whatever it has', () => {
    // Four of the eight `return this.remoteModels` sites were entry guards and are
    // now stale checks; the four after the fetch must stay untouched, or a failed
    // refresh would loop instead of serving the last good catalogue.
    expect((pack.match(/if \(this\.remoteModels !== void 0\) return this\.remoteModels;/gu) ?? []).length).toBe(4)
    // And each of those still follows a stale-guarded entry in the same loader.
    expect((pack.match(/!remoteModelsStale\(this\)\) return this\.remoteModels;/gu) ?? []).length).toBe(4)
  })

  it('does not clear the cache on expiry', () => {
    // Last known good, not "fall back to bare ids": a failed refresh must leave
    // the previous catalogue in place.
    const at = pack.indexOf('function remoteModelsStale(owner)')
    const body = pack.slice(at, at + 900)
    expect(body).not.toContain('owner.remoteModels = void 0')
  })
})

describe('#281-A real remoteModelsStale TTL behavior', () => {
  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['spaces', '   '],
    ['tabs/newlines', '\t\n'],
  ])('uses the 600000ms default when the env override is %s', (_label, configured) => {
    let now = 0
    const ttl = ttlHarness(configured, () => now)
    const owner = { remoteModels: [] }
    expect(ttl.REMOTE_CATALOG_TTL_MS).toBe(600_000)
    expect(ttl.remoteModelsStale(owner)).toBe(false)
    now = 599_999
    expect(ttl.remoteModelsStale(owner)).toBe(false)
    now = 600_000
    expect(ttl.remoteModelsStale(owner)).toBe(true)
    now = 1_199_999
    expect(ttl.remoteModelsStale(owner)).toBe(false)
    now = 1_200_000
    expect(ttl.remoteModelsStale(owner)).toBe(true)
  })

  it('keeps an explicit zero as immediate expiry, including surrounding whitespace', () => {
    for (const configured of ['0', ' 0 ']) {
      let now = 1_000
      const ttl = ttlHarness(configured, () => now)
      const owner = { remoteModels: [] }
      expect(ttl.remoteModelsStale(owner)).toBe(false)
      expect(ttl.remoteModelsStale(owner)).toBe(true)
      now += 1
      expect(ttl.remoteModelsStale(owner)).toBe(true)
    }
  })

  it('honors a positive override and falls back for invalid values', () => {
    let now = 0
    const short = ttlHarness('1', () => now)
    const owner = { remoteModels: [] }
    expect(short.remoteModelsStale(owner)).toBe(false)
    now = 1
    expect(short.remoteModelsStale(owner)).toBe(true)
    for (const invalid of ['-1', 'not-a-number', 'Infinity']) {
      let at = 0
      const ttl = ttlHarness(invalid, () => at)
      const fresh = { remoteModels: [] }
      expect(ttl.remoteModelsStale(fresh)).toBe(false)
      at = 599_999
      expect(ttl.remoteModelsStale(fresh)).toBe(false)
      at = 600_000
      expect(ttl.remoteModelsStale(fresh)).toBe(true)
    }
  })
})
