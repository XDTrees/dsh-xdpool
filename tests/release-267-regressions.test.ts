/**
 * Three fixes from the 2026-11-12 field reports — tested on vendored TS sources (plus root src/adapter.ts for #143).
 *
 * #140 — the pack's outbound fetch was read from the global at every call, so another
 *        plugin's patch became the channel's transport.
 * #143 — a model the card did not tick could not be resolved even when named explicitly.
 * #132 — a zcode risk-control refusal with no business code and a 405 status reached the
 *        user as a bare "HTTP 405".
 */
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createChannelFetch } from '../vendor/channel-pack/src/channel-fetch.ts'
import { isZcodeBlockedWithoutCode } from '../vendor/channel-pack/src/zcode-diagnostics.ts'

const cfTs = readFileSync(new URL('../vendor/channel-pack/src/channel-fetch.ts', import.meta.url), 'utf8')
const zdTs = readFileSync(new URL('../vendor/channel-pack/src/zcode-diagnostics.ts', import.meta.url), 'utf8')
const zaTs = readFileSync(new URL('../vendor/channel-pack/src/zcode-adapter.ts', import.meta.url), 'utf8')
const adapter = readFileSync(new URL('../src/adapter.ts', import.meta.url), 'utf8')

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('outbound fetch is bound once (#140)', () => {
  it('captures the implementation at creation, not per call', () => {
    expect(cfTs).toContain('const boundFetch = options.fetchImpl ??')
    expect(cfTs).not.toContain('const fetchImpl = (input, init) => (options.fetchImpl ?? globalThis.fetch)(input, init)')
    expect(cfTs).toContain('channel-fetch-bind-140')
  })

  it('keeps an explicit override winning', () => {
    expect(cfTs).toContain('options.fetchImpl ?? (typeof globalThis.fetch')
  })

  it('says so when no implementation exists at all', () => {
    expect(cfTs).toContain('boundFetch === undefined')
    expect(cfTs).toMatch(/if \(boundFetch === undefined\) throw new Error/u)
  })

  it('behavior: binds globalThis.fetch once at creation and never switches to later global patches', async () => {
    const firstFetch = vi.fn(async () => new Response('first', { status: 200 }))
    const laterPatchFetch = vi.fn(async () => new Response('later-patch', { status: 200 }))

    vi.stubGlobal('fetch', firstFetch)
    const bound = createChannelFetch({ environment: {} as NodeJS.ProcessEnv })
    // Another plugin patches globalThis.fetch AFTER channel-fetch was created
    vi.stubGlobal('fetch', laterPatchFetch)

    const explicitFetch = vi.fn(async () => new Response('explicit', { status: 200 }))
    const withExplicit = createChannelFetch({
      fetchImpl: explicitFetch as unknown as typeof fetch,
      environment: {} as NodeJS.ProcessEnv,
    })

    try {
      const res1 = await bound.fetch('http://127.0.0.1:59123/probe')
      expect(await res1.text()).toBe('first')
      expect(firstFetch).toHaveBeenCalledTimes(1)
      expect(laterPatchFetch).not.toHaveBeenCalled()

      const res2 = await withExplicit.fetch('http://127.0.0.1:59123/probe')
      expect(await res2.text()).toBe('explicit')
      expect(explicitFetch).toHaveBeenCalledTimes(1)
      expect(firstFetch).toHaveBeenCalledTimes(1)
      expect(laterPatchFetch).not.toHaveBeenCalled()
    } finally {
      await bound.close()
      await withExplicit.close()
    }
  })
})

describe('the picker lists the ticked models, and only those (#143, corrected)', () => {
  it('builds the list from the selection alone', () => {
    expect(adapter).toContain('catalog.visible().map')
  })

  it('does not append the unticked rows back in', () => {
    expect(adapter).not.toMatch(/return \[\.\.\.shown, \.\.\.rest\]/u)
  })
})

describe('a code-less risk-control refusal is classified as risk control (#132)', () => {
  it('recognises the 405 that carries no business code', () => {
    expect(zdTs).toContain('isZcodeBlockedWithoutCode')
    expect(zdTs).toContain('if (status !== 405 && status !== 403) return false')

    expect(isZcodeBlockedWithoutCode(405, 'request has been blocked due to unusual activity')).toBe(true)
    expect(isZcodeBlockedWithoutCode(403, 'forbidden by gateway risk control')).toBe(true)
  })

  it('does not treat a real 405 as risk control', () => {
    expect(zdTs).toMatch(/blocked\|unusual activity\|forbidden/u)
    expect(isZcodeBlockedWithoutCode(405, 'HTTP 405 Method Not Allowed')).toBe(false)
    expect(isZcodeBlockedWithoutCode(405, '')).toBe(false)
    expect(isZcodeBlockedWithoutCode(401, 'blocked')).toBe(false)
    expect(isZcodeBlockedWithoutCode(400, 'unusual activity')).toBe(false)
  })

  it('routes it to the cooldown warning / PERMISSION code instead of a raw status', () => {
    const hits = [...zaTs.matchAll(/isZcodeBlockedWithoutCode\(status, trimmed\)/gu)]
    expect(hits.length).toBe(2)
    expect(zaTs).toContain('formatZcodeUnusualActivityMessage')
    expect(zaTs).toContain("return 'PERMISSION'")
  })
})
