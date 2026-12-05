/**
 * The cookie-path exchange: what the service actually returns on success
 * (302 + Set-Cookie), and the two disciplines that keep the account alive.
 *
 * 1. A session without a refresh token can never auto-renew — hub-ref rejects
 *    the login loudly instead of accepting a silently-dying account.
 * 2. The fallback expiry is login-type honest: QQ 30 days, WeChat 2 hours. A
 *    flat 30-day guess overstates a WeChat account by 28 days.
 *
 * @module dsh-xdpool/tests/marvis-exchange
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { exchangeCode } from '../src/marvis-session.ts'

function respondWithCookies(cookies: readonly string[]): typeof fetch {
  return vi.fn(async () => {
    const headers = new Headers()
    for (const cookie of cookies) headers.append('set-cookie', cookie)
    return new Response(null, { status: 302, headers })
  }) as unknown as typeof fetch
}

afterEach(() => { vi.unstubAllGlobals() })

const GUID = 'a'.repeat(32)

describe('exchangeCode on the cookie path', () => {
  it('keeps the refresh token it was handed', async () => {
    vi.stubGlobal('fetch', respondWithCookies([
      'openid=o-1; Path=/',
      'accesstoken=t-1; Path=/',
      'refreshtoken=r-1; Path=/',
    ]))
    const account = await exchangeCode({ code: 'c', loginType: 'QC', guid: GUID })
    expect(account.refreshToken).toBe('r-1')
    expect(account.openid).toBe('o-1')
    expect(account.accessToken).toBe('t-1')
  })

  it('rejects a session without a refresh token instead of accepting it', async () => {
    // Without it the account looks logged in and dies at expiry with no way back.
    vi.stubGlobal('fetch', respondWithCookies([
      'openid=o-1; Path=/',
      'accesstoken=t-1; Path=/',
    ]))
    await expect(exchangeCode({ code: 'c', loginType: 'QC', guid: GUID }))
      .rejects.toThrow(/refresh_token/)
  })

  it('reads the expiry cookie as seconds, not milliseconds', async () => {
    vi.stubGlobal('fetch', respondWithCookies([
      'openid=o-1; Path=/',
      'accesstoken=t-1; Path=/',
      'refreshtoken=r-1; Path=/',
      'access_token_expire_time=1800000000; Path=/',
    ]))
    const account = await exchangeCode({ code: 'c', loginType: 'QC', guid: GUID })
    expect(account.expiresAt).toBe(1800000000 * 1000)
  })

  it('falls back to 30 days for QQ, 2 hours for WeChat', async () => {
    for (const [loginType, deltaMs] of [['QC', 30 * 24 * 3600_000], ['WX', 2 * 3600_000]] as const) {
      vi.stubGlobal('fetch', respondWithCookies([
        'openid=o-1; Path=/',
        'accesstoken=t-1; Path=/',
        'refreshtoken=r-1; Path=/',
      ]))
      const before = Date.now()
      const account = await exchangeCode({ code: 'c', loginType, guid: GUID })
      expect(account.expiresAt).toBeGreaterThanOrEqual(before + deltaMs - 1000)
      expect(account.expiresAt).toBeLessThanOrEqual(before + deltaMs + 1000)
      vi.unstubAllGlobals()
    }
  })

  it('carries the login type code the gateway checks', async () => {
    for (const [loginType, expected] of [['WX', '2'], ['QC', '1']] as const) {
      vi.stubGlobal('fetch', respondWithCookies([
        'openid=o-1; Path=/',
        'accesstoken=t-1; Path=/',
        'refreshtoken=r-1; Path=/',
      ]))
      expect((await exchangeCode({ code: 'c', loginType, guid: GUID })).loginType).toBe(expected)
      vi.unstubAllGlobals()
    }
  })
})
