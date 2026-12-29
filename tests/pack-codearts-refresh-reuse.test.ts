/**
 * CodeArts refresh-token reuse / STS expiry mapping in oauth.ts:
 * source structure checks + direct requestToken behavioral matrix (pure local DPoP keys, mocked fetcher).
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  RefreshTokenExpiredError,
  exchangeRefreshToken,
  generateDpopKeyPair,
  requestToken,
} from '../vendor/channel-pack/src/oauth.ts'

const pack = readFileSync(new URL('../vendor/channel-pack/src/oauth.ts', import.meta.url), 'utf8')

function requestTokenBody(): string {
  const start = pack.lastIndexOf('async function requestToken(', pack.indexOf("errorCode.includes('STS5.1806')"))
  const end = pack.indexOf('async function exchangeAuthorizationCode(', start)
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  return pack.slice(start, end)
}

async function fakeTokenFetch(status: number, payload: Record<string, unknown>): Promise<typeof fetch> {
  void status
  const f = (async () => new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })) as typeof fetch
  return f
}

describe('codearts refresh failure keeps terminal STS5.1806 separate from transient DPoP failures', () => {
  it('keeps STS5.1806 source tag, literal code check, and RefreshTokenExpiredError throw adjacent', () => {
    expect(pack).toContain('[xdpool-migrated: codearts-sts-expired-oauth]')
    expect(pack).toContain("errorCode.includes('STS5.1806')")
    const at = pack.indexOf("errorCode.includes('STS5.1806')")
    expect(pack.slice(at, at + 500)).toContain('throw new RefreshTokenExpiredError(message)')
  })

  it('scopes STS5.1806 matching inside requestToken (token endpoint), not only exchangeRefreshToken', () => {
    const body = requestTokenBody()
    expect(body).toContain("errorCode.includes('STS5.1806')")
    expect(body).toContain('CodeArts token request failed')
    expect(body).toContain('keyPair')
  })

  it('recognizes invalid_grant and ExpiredRefreshToken for reused/expired refresh tokens', () => {
    expect(pack).toContain("data?.error === 'invalid_grant'")
    expect(pack).toContain("errorCode.includes('ExpiredRefreshToken')")
    expect(pack).toContain('refresh token has been used')
  })

  it('still supports normal exchangeRefreshToken export for account refresh flow', () => {
    expect(typeof exchangeRefreshToken).toBe('function')
  })
})

describe('requestToken real behavior with injected fetcher (no network)', () => {
  it.each([
    ['pure STS5.1806 code without invalid_grant', { error_code: 'STS5.1806', error_msg: 'The refresh token is invalid' }],
    ['error_msg containing refresh token has been used', { error_code: 'Custom.Code', error_msg: "invalid refresh token: 'the refresh token has been used'" }],
    ['error invalid_grant', { error: 'invalid_grant', error_description: 'bad refresh token' }],
    ['ExpiredRefreshToken error_code', { error_code: 'ExpiredRefreshToken', error_msg: 'expired' }],
  ])('throws RefreshTokenExpiredError for %s', async (_label, payload) => {
    const keyPair = await generateDpopKeyPair()
    const fetcher = await fakeTokenFetch(400, payload)
    await expect(requestToken({ grant_type: 'refresh_token', refresh_token: 'rt-old' }, keyPair, fetcher))
      .rejects.toBeInstanceOf(RefreshTokenExpiredError)
  })

  it.each([
    ['InvalidDPoPHeader', { error_code: 'InvalidDPoPHeader', error_msg: 'bad dpop proof' }],
    ['unrelated invalid_client', { error: 'invalid_client', error_description: 'client auth failed' }],
  ])('does NOT mark %s as RefreshTokenExpiredError', async (_label, payload) => {
    const keyPair = await generateDpopKeyPair()
    const fetcher = await fakeTokenFetch(400, payload)
    let caught: unknown
    try {
      await requestToken({ grant_type: 'refresh_token', refresh_token: 'rt-old' }, keyPair, fetcher)
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(Error)
    expect(caught).not.toBeInstanceOf(RefreshTokenExpiredError)
  })
})
