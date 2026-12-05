import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAGICREW_CN, MAGICREW_INTL } from '../src/magicrew-protocol.ts'
import {
  magicrewBalance,
  magicrewCatalog,
  magicrewCheckin,
  magicrewRefreshKey,
} from '../src/magicrew-upstream.ts'

/**
 * The organization code travels on every credential-bearing call.
 *
 * Measured constraint from the protocol notes: an international account answers
 * `{"code":2182,"message":"用户所在组织不存在"}` when a request carries the key but not the org
 * it was issued for. The code used to travel only in the gateway-key refresh body, so balance,
 * catalogue and check-in were refused on an account that had signed in fine.
 */

interface SeenCall {
  url: string
  headers: Record<string, string>
  body?: string
}

/** Replace `fetch` with a recorder that answers one JSON body. */
function captureFetch(body: unknown, status = 200): SeenCall[] {
  const seen: SeenCall[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: unknown, init: RequestInit = {}) => {
    seen.push({
      url: String(url),
      headers: (init.headers ?? {}) as Record<string, string>,
      ...(typeof init.body === 'string' ? { body: init.body } : {}),
    })
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }))
  return seen
}

afterEach(() => {
  vi.unstubAllGlobals()
})

const INTL_CREDENTIAL = { site: 'intl', jwt: 'jwt-intl', organizationCode: 'org-42' } as const
const CN_CREDENTIAL = { site: 'cn', jwt: 'jwt-cn' } as const

describe('the organization-code header', () => {
  it('rides on the balance call', async () => {
    const seen = captureFetch({ code: 0, data: { total: 10 } })
    await magicrewBalance(INTL_CREDENTIAL, MAGICREW_INTL)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.headers['organization-code']).toBe('org-42')
  })

  it('rides on the catalogue call', async () => {
    const seen = captureFetch({ code: 0, data: { models: [] } })
    await magicrewCatalog(INTL_CREDENTIAL, MAGICREW_INTL)
    expect(seen[0]?.headers['organization-code']).toBe('org-42')
  })

  it('rides on the check-in call', async () => {
    const seen = captureFetch({ code: 0, data: { points: 5 } })
    await magicrewCheckin(INTL_CREDENTIAL, MAGICREW_INTL)
    expect(seen[0]?.headers['organization-code']).toBe('org-42')
  })

  it('rides on the gateway-key refresh, next to the body field', async () => {
    const seen = captureFetch({ code: 0, data: { apiKey: 'mgw_new', expiresIn: 7200 } })
    await magicrewRefreshKey({ ...INTL_CREDENTIAL, refreshToken: 'rt-1' }, MAGICREW_INTL)
    expect(seen[0]?.headers['organization-code']).toBe('org-42')
    expect(seen[0]?.body).toContain('"organizationCode":"org-42"')
  })

  it('is sent for a domestic account that carries one, since pairing is per credential', async () => {
    /* The domestic site does not require it, but a credential that has one must not silently drop it. */
    const seen = captureFetch({ code: 0, data: { total: 1 } })
    await magicrewBalance({ ...CN_CREDENTIAL, organizationCode: 'org-cn' }, MAGICREW_CN)
    expect(seen[0]?.headers['organization-code']).toBe('org-cn')
  })

  it('is absent when the credential has none, instead of an empty header', async () => {
    const seen = captureFetch({ code: 0, data: { total: 1 } })
    await magicrewBalance(CN_CREDENTIAL, MAGICREW_CN)
    expect(seen[0]?.headers['organization-code']).toBeUndefined()
  })
})

describe('the 2182 answer', () => {
  it('names the organization code instead of blaming the international site', async () => {
    captureFetch({ code: 2182, message: '用户所在组织不存在' })
    const answer = await magicrewBalance(INTL_CREDENTIAL, MAGICREW_INTL)
    expect(answer.ok).toBe(false)
    if (!answer.ok) {
      expect(answer.error).toContain('2182')
      expect(answer.error).toContain('组织码')
      /* The old text claimed the code was international-only, which is what users reported back. */
      expect(answer.error).not.toContain('国际站必需')
    }
  })
})
