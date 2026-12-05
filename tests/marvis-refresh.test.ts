/**
 * Marvis 续期（用户反馈「Marvis 用不了」）：协议与终态处理。
 */
import { describe, expect, it, vi } from 'vitest'
import { MARVIS_BASE, type MarvisAccount } from '../src/marvis-protocol.ts'
import { MarvisRefreshExpiredError, refreshMarvisAccount } from '../src/marvis-refresh.ts'

const account: MarvisAccount = {
  openid: 'open-1', accessToken: 'old-access', refreshToken: 'refresh-1',
  loginType: '1', guid: 'guid-1', expiresAt: Date.now() - 1000,
}

function stubFetch(body: unknown, status = 200): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json' },
  })) as unknown as typeof fetch)
}

describe('refreshMarvisAccount', () => {
  it('loginType 恒为 Marvis，保留空串 refresh_token 的旧值', async () => {
    let sent = ''
    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      sent = String(init?.body ?? '')
      return new Response(JSON.stringify({
        code: 0,
        user_info: { access_token: 'same-access', refresh_token: '', expires_in: '7200' },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch)
    const next = await refreshMarvisAccount({ ...account, openid: 'open-a' })
    expect(JSON.parse(sent).userInfo.loginType).toBe('Marvis')
    expect(next.refreshToken).toBe('refresh-1')
    expect(next.expiresAt).toBeGreaterThan(Date.now())
  })

  it('-107 是终态，抛 MarvisRefreshExpiredError（提示重登）', async () => {
    stubFetch({ code: -107, msg: 'RC_NO_AUTH_ERR' })
    await expect(refreshMarvisAccount({ ...account, openid: 'open-b' })).rejects.toBeInstanceOf(MarvisRefreshExpiredError)
  })

  it('无 refresh_token 直接终态', async () => {
    await expect(refreshMarvisAccount({ ...account, refreshToken: undefined, openid: 'open-c' }))
      .rejects.toBeInstanceOf(MarvisRefreshExpiredError)
  })
})
