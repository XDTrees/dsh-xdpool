/**
 * AutoClaw 续期（issue #223）：过期刷新 + 写回 + 同站多账号选择。
 */
import { describe, expect, it, vi } from 'vitest'
import { AutoclawHostAdapter } from '../src/autoclaw-host-adapter.ts'
import { AUTOCLAW_INTL, type AutoclawCredential } from '../src/autoclaw-protocol.ts'
import { refreshAutoclawToken } from '../src/autoclaw-upstream.ts'

const NOW = Date.now()

function credential(overrides: Partial<AutoclawCredential> = {}): AutoclawCredential {
  return { site: AUTOCLAW_INTL.id, accessToken: 'old-token', refreshToken: 'refresh-1', expiresAt: NOW - 1000, ...overrides }
}

describe('refreshAutoclawToken', () => {
  it('依次尝试两个端点，成功后返回新凭据（保留 refresh token）', async () => {
    const seen: string[] = []
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url)
      seen.push(u)
      if (u.includes('/agent-refresh')) throw new Error('should not reach fallback')
      return new Response(JSON.stringify({
        code: 0,
        data: { access_token: 'new-token', refresh_token: 'refresh-2', expires_in: 3600 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    const next = await refreshAutoclawToken(AUTOCLAW_INTL, 'Bearer refresh-1', { fetchImpl })
    expect(next.accessToken).toBe('new-token')
    expect(next.refreshToken).toBe('refresh-2')
    expect(next.expiresAt).toBeGreaterThan(NOW)
    expect(seen[0]).toContain('/userapi/v1/refresh')
  })

  it('refresh token 为空直接抛', async () => {
    await expect(refreshAutoclawToken(AUTOCLAW_INTL, '   ', {
      fetchImpl: (() => Promise.reject(new Error('should not fetch'))) as unknown as typeof fetch,
    })).rejects.toThrow('refresh token')
  })
})

describe('AutoclawHostAdapter.fresh（通过 listModels 间接验证）', () => {
  it('过期凭据刷新后写回，再用于目录请求', async () => {
    const refreshToken = vi.fn(async () => credential({
      accessToken: 'fresh-token', refreshToken: 'refresh-2', expiresAt: NOW + 3_600_000,
    }))
    const writeCredential = vi.fn(async () => undefined)
    const catalogFetch = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBeTruthy()
      return new Response(JSON.stringify({ data: { models: [] } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', catalogFetch)
    const adapter = new AutoclawHostAdapter({
      site: AUTOCLAW_INTL,
      credential: async () => credential(),
      refreshToken,
      writeCredential,
    })
    await adapter.listModels('xdpool')
    expect(refreshToken).toHaveBeenCalledTimes(1)
    expect(writeCredential).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })

  it('未过期凭据不刷新', async () => {
    const refreshToken = vi.fn(async () => credential())
    const adapter = new AutoclawHostAdapter({
      site: AUTOCLAW_INTL,
      credential: async () => credential({ expiresAt: NOW + 3_600_000 }),
      refreshToken,
      writeCredential: vi.fn(async () => undefined),
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch)
    await adapter.listModels('xdpool')
    expect(refreshToken).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('过期且无 refresh token 抛 auth 错误', async () => {
    const adapter = new AutoclawHostAdapter({
      site: AUTOCLAW_INTL,
      credential: async () => credential({ refreshToken: undefined }),
    })
    await expect(adapter.listModels('xdpool')).rejects.toThrow(/refresh token|续期失败/u)
  })
})
