import { afterEach, describe, expect, it, vi } from 'vitest'
import { RACCOON } from '../vendor/channel-pack/src/raccoon-product.ts'
import {
  buildQrImageUrl,
  createRaccoonQrTicket,
  pollRaccoonQrLogin,
} from '../vendor/channel-pack/src/raccoon-oauth.ts'
import {
  RACCOON_IAM_ISSUER,
  buildRaccoonAuthorizeUrl,
} from '../vendor/channel-pack/src/raccoon-authorize.ts'
import {
  ensureRaccoonSessionConfirmed,
  resetRaccoonIamConfirmCacheForTest,
} from '../vendor/channel-pack/src/raccoon-iam-confirm.ts'
import { fetchRaccoonCreditBalance } from '../vendor/channel-pack/src/raccoon-credits.ts'
import { startRaccoonLoginFlow } from '../vendor/channel-pack/src/raccoon-login-page.ts'
import { shouldRefreshRaccoon } from '../vendor/channel-pack/src/raccoon.ts'

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

function makeJwt(claims: Record<string, unknown>): string {
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims)}.sig`
}

const NOW_SEC = Math.floor(Date.now() / 1000)
const IAM_TOKEN = makeJwt({
  iss: RACCOON_IAM_ISSUER,
  sub: 'u-test',
  iat: NOW_SEC,
  exp: NOW_SEC + 3600,
})
const LEGACY_TOKEN = makeJwt({
  iss: 'https://legacy.example.invalid',
  sub: 'u-test',
  iat: NOW_SEC,
  exp: NOW_SEC + 3600,
})
const credential = (token: string) => ({ access_token: token, refresh_token: 'r1' })

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

afterEach(() => {
  resetRaccoonIamConfirmCacheForTest()
  vi.restoreAllMocks()
})

describe('Raccoon IAM 扫码登录', () => {
  it('createRaccoonQrTicket 走 IAM 签发端点并解析服务端票据字段', async () => {
    const fetcher = vi.fn(async () => jsonResponse({
      code: 'OK',
      message: 'success',
      request_id: 'req-test',
      data: {
        qrcode_code: 'qr-test-123',
        scan_path: '/login/mp',
        expires_in: 300,
        poll_interval: 2,
        status: 'pending',
      },
    }))
    const ticket = await createRaccoonQrTicket(RACCOON, fetcher as unknown as typeof fetch)

    expect(ticket).toEqual({
      code: 'qr-test-123',
      scanPath: '/login/mp',
      expiresInMs: 300_000,
      pollIntervalMs: 2_000,
    })
    expect(fetcher.mock.calls[0]![0]).toBe(`${RACCOON.apiBase}/api/iam/v1/auth/mp/qrcode`)
    expect(fetcher.mock.calls[0]![1]).toMatchObject({ method: 'POST' })

    const url = new URL(buildQrImageUrl(RACCOON, ticket))
    expect(url.origin).toBe('https://xiaohuanxiong.com')
    expect(url.pathname).toBe('/login/mp')
    expect(url.searchParams.get('code')).toBe('qr-test-123')
    expect(url.searchParams.get('appname')).toBe('商汤小浣熊官网')
    expect(url.searchParams.get('source')).toBe('platform')
    expect(url.href).not.toContain('undefined')
  })

  it('拒绝协议相对 scan_path，避免二维码指向外域', async () => {
    const fetcher = vi.fn(async () => jsonResponse({
      code: 'OK',
      data: { qrcode_code: 'qr-1', scan_path: '//evil.example/steal' },
    }))
    await expect(createRaccoonQrTicket(RACCOON, fetcher as unknown as typeof fetch))
      .rejects.toThrow(/scan_path/)
  })

  it('轮询 IAM 端点：pending / logging / canceled / success 与过期终态', async () => {
    const poll = (body: unknown, status = 200) => pollRaccoonQrLogin(
      RACCOON,
      'qr-test-123',
      vi.fn(async () => jsonResponse(body, status)) as unknown as typeof fetch,
    )

    const pending = await poll({ code: 'OK', data: { status: 'pending' } })
    expect(pending.status, JSON.stringify(pending)).toBe('pending')

    const logging = await poll({
      code: 'OK',
      data: { status: 'logging', expired_at: '2030-01-01T00:00:00Z' },
    })
    expect(logging).toMatchObject({ status: 'logging', expiredAt: '2030-01-01T00:00:00Z' })

    expect((await poll({ code: 'OK', data: { status: 'canceled' } })).status).toBe('canceled')

    const success = await poll({
      code: 'OK',
      data: { status: 'success', access_token: IAM_TOKEN, refresh_token: 'r1' },
    })
    expect(success).toMatchObject({ status: 'success', accessToken: IAM_TOKEN, refreshToken: 'r1' })

    expect((await poll({
      code: 'AUTH_QRCODE_INVALID',
      message: 'mini-program QR code invalid',
    }, 401)).status).toBe('expired')

    expect((await poll({
      code: 'AUTH_QRCODE_EXPIRED',
      message: 'mini-program QR code expired',
    }, 410)).status).toBe('expired')
  })

  it('网络异常 / 5xx / 未知状态不再静默吞成 pending，而是返回可读 error', async () => {
    const network = await pollRaccoonQrLogin(
      RACCOON,
      'qr-test-123',
      vi.fn(async () => { throw new Error('network down') }) as unknown as typeof fetch,
    )
    expect(network.status).toBe('error')
    expect(network.message).toContain('network down')

    const serverError = await pollRaccoonQrLogin(
      RACCOON,
      'qr-test-123',
      vi.fn(async () => jsonResponse({ code: 'INTERNAL', message: 'boom' }, 500)) as unknown as typeof fetch,
    )
    expect(serverError.status).toBe('error')
    expect(serverError.message).toContain('boom')

    const unknown = await pollRaccoonQrLogin(
      RACCOON,
      'qr-test-123',
      vi.fn(async () => jsonResponse({ code: 'OK', data: { status: 'weird' } })) as unknown as typeof fetch,
    )
    expect(unknown.status).toBe('error')
    expect(unknown.message).toContain('weird')

    const missingToken = await pollRaccoonQrLogin(
      RACCOON,
      'qr-test-123',
      vi.fn(async () => jsonResponse({ code: 'OK', data: { status: 'success' } })) as unknown as typeof fetch,
    )
    expect(missingToken.status).toBe('error')
    expect(missingToken.message).toContain('access_token')
  })
})

describe('Raccoon 浏览器授权登录页', () => {
  it('默认浏览器 Tab，走 /authorize + 回环回调 + 换码并落定凭据', async () => {
    const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/iam/v1/auth/mp/qrcode')) {
        return jsonResponse({
          code: 'OK',
          message: 'success',
          data: {
            qrcode_code: 'qr-test-123',
            scan_path: '/login/mp',
            expires_in: 300,
            poll_interval: 2,
          },
        })
      }
      if (url.includes('/login_with_authorization_code')) {
        return jsonResponse({ code: 0, data: { access_token: IAM_TOKEN, refresh_token: 'r1' } })
      }
      throw new Error(`unexpected upstream fetch: ${url}`)
    }) as unknown as typeof fetch

    const opened: string[] = []
    const flow = await startRaccoonLoginFlow({
      fetcher: fakeFetch,
      openAuthorizePage: (url) => { opened.push(url) },
      autoOpenBrowser: () => true,
      timeoutMs: 10_000,
    })
    try {
      const page = await fetch(flow.loginUrl)
      const html = await page.text()
      expect(page.status).toBe(200)
      expect(html).toContain('id="tabBrowser" data-active="1"')
      expect(html).toContain('id="doAuthorize"')
      expect(html).toContain('改用上方「浏览器登录」或下方「短信登录」')

      const startRes = await fetch(new URL('/raccoon/authorize/start', flow.loginUrl))
      const started = await startRes.json() as {
        ok: boolean
        url: string
        opened: boolean
        autoOpen: boolean
        status: string
      }
      expect(started.ok).toBe(true)
      expect(started.opened).toBe(true)
      expect(started.autoOpen).toBe(true)
      expect(started.status).toBe('waiting')
      expect(opened).toEqual([started.url])

      const authorizeUrl = new URL(started.url)
      expect(authorizeUrl.pathname).toBe('/authorize')
      expect(authorizeUrl.searchParams.get('login_source')).toBe('desktop')
      expect(authorizeUrl.searchParams.get('desktop_callback')).toBe('loopback')
      const state = authorizeUrl.searchParams.get('state')
      const redirect = authorizeUrl.searchParams.get('redirect')
      expect(state).toMatch(/^[a-f0-9]{64}$/u)
      expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/u)

      const callback = new URL(redirect!)
      callback.searchParams.set('code', 'auth-code-1')
      callback.searchParams.set('state', state!)
      const callbackRes = await fetch(callback)
      expect(callbackRes.status).toBe(200)

      const credential = await flow.result
      expect(credential.access_token).toBe(IAM_TOKEN)
      expect(credential.refresh_token).toBe('r1')
    } finally {
      flow.result.catch(() => {})
      await flow.close()
    }
  })

  it('buildRaccoonAuthorizeUrl 只生成官方白名单参数', () => {
    const url = new URL(buildRaccoonAuthorizeUrl({ port: 4321, state: 'a'.repeat(64) }))
    expect(url.pathname).toBe('/authorize')
    expect([...url.searchParams.keys()].sort()).toEqual([
      'appname',
      'desktop_callback',
      'login_source',
      'redirect',
      'state',
    ])
  })
})

describe('Raccoon IAM 会话确认与续期判据', () => {
  it('IAM 令牌先打 iam/confirm，旧式令牌不发确认请求', async () => {
    const seen: string[] = []
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      seen.push(String(input))
      return jsonResponse({ code: 0 })
    }) as unknown as typeof fetch

    expect(await ensureRaccoonSessionConfirmed(RACCOON, credential(IAM_TOKEN), fetcher)).toBe(true)
    expect(seen).toEqual([`${RACCOON.apiBase}${RACCOON.authApiPrefix}/iam/confirm`])
    expect(await ensureRaccoonSessionConfirmed(RACCOON, credential(LEGACY_TOKEN), fetcher)).toBe(true)
    expect(seen).toHaveLength(1)
  })

  it('积分入口先确认 IAM 会话，再请求余额', async () => {
    const seen: string[] = []
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      seen.push(url)
      if (url.includes('/iam/confirm')) return jsonResponse({ code: 0 })
      return jsonResponse({ code: 0, data: { available_points: 6894 } })
    }) as unknown as typeof fetch

    const balance = await fetchRaccoonCreditBalance(RACCOON, credential(IAM_TOKEN), fetcher)
    expect(balance?.total).toBe(6894)
    expect(seen[0]).toContain('/iam/confirm')
    expect(seen.findIndex(url => url.includes('/points/'))).toBeGreaterThan(0)
  })

  it('按剩余寿命比例提前续期（30 天寿命提前约 6 天）', () => {
    const now = Date.now()
    const lifetime = 30 * 24 * 60 * 60_000
    const tokenWithRemaining = (remainingMs: number) => makeJwt({
      iat: Math.floor((now - (lifetime - remainingMs)) / 1000),
      exp: Math.floor((now + remainingMs) / 1000),
    })
    expect(shouldRefreshRaccoon({ access_token: tokenWithRemaining(5 * 24 * 60 * 60_000), refresh_token: 'r' }, now)).toBe(true)
    expect(shouldRefreshRaccoon({ access_token: tokenWithRemaining(10 * 24 * 60 * 60_000), refresh_token: 'r' }, now)).toBe(false)
  })
})
