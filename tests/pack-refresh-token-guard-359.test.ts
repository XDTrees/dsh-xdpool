/**
 * 一次不含 `refreshToken` 的续期响应，不能把可用凭据换成空的（B4-14 / #359-buddy-guard）。
 *
 * B4b 测试口径：旧补丁脚本已退役，不再读取 shipped 产物；行为断言直测 TS
 * `vendor/channel-pack/src/buddy-auth.ts` 的真实 `BuddyAuth.prototype.refreshCredential`
 * （仅 mock 外部 `buddy-oauth.ts` 网络函数），源码与迁移门禁断言核对 TS tag 与注册表。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { MIGRATED_MARKERS } from '../scripts/lib/channel-pack-gate.mjs'
import type { BuddyCredential } from '../vendor/channel-pack/src/buddy.ts'
import { BuddyAuth } from '../vendor/channel-pack/src/buddy-auth.ts'

const mockState = vi.hoisted(() => ({
  refreshTokenImpl: async (..._args: unknown[]): Promise<Record<string, unknown>> => {
    throw new Error('mock refreshToken not configured')
  },
}))

vi.mock('../vendor/channel-pack/src/buddy-oauth.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../vendor/channel-pack/src/buddy-oauth.ts')>()
  return {
    ...actual,
    refreshToken: (...args: unknown[]) => mockState.refreshTokenImpl(...args),
  }
})

const root = join(import.meta.dirname, '..')
const BUDDY_AUTH_TS = join(root, 'vendor', 'channel-pack', 'src', 'buddy-auth.ts')

const CREDENTIAL = {
  access_token: 'access-old',
  refresh_token: 'refresh-old',
  expires_at: '1700000000000',
  refresh_expires_at: '1900000000000',
  token_type: 'Bearer',
  scope: 'x',
  domain: 'copilot.tencent.com',
}

type RefreshCredentialFn = (this: unknown, credential: BuddyCredential) => Promise<Record<string, unknown>>
const tsRefreshCredential = (BuddyAuth.prototype as unknown as { refreshCredential: RefreshCredentialFn }).refreshCredential

/** 直测 TS `BuddyAuth.prototype.refreshCredential`，只 mock 外部 `refreshToken()` 网络函数。 */
function refresher(answer: Record<string, unknown>) {
  /* `parseTokenData()` always hands back strings (and a `domain`), so the stub
     mirrors that shape — a missing field arrives as `""`, which is the case
     that matters here. */
  const parsed = {
    accessToken: '',
    refreshToken: '',
    expiresAt: '',
    refreshExpiresAt: '',
    tokenType: 'Bearer',
    scope: '',
    domain: '',
    ...answer,
  }
  mockState.refreshTokenImpl = async () => parsed as Record<string, unknown>
  return async () => await tsRefreshCredential.call({ fetchImpl: undefined, product: undefined }, { ...CREDENTIAL } as BuddyCredential)
}

describe('BuddyAuth.refreshCredential 不再把空值写回（直测 TS 源码）', () => {
  it('响应缺 refreshToken 字段时保留旧值', async () => {
    const next = await refresher({ accessToken: 'access-new', expiresAt: '1800000000000' })()
    expect(next['access_token']).toBe('access-new')
    expect(next['refresh_token']).toBe('refresh-old')
  })

  it('refreshToken 为空串或纯空白时保留旧值', async () => {
    for (const value of ['', '   ', '\t\n']) {
      const next = await refresher({
        accessToken: 'access-new',
        refreshToken: value,
        expiresAt: '1800000000000',
      })()
      expect(next['refresh_token'], JSON.stringify(value)).toBe('refresh-old')
    }
  })

  it('refreshToken 有效时才覆盖', async () => {
    const next = await refresher({
      accessToken: 'access-new',
      refreshToken: 'refresh-new',
      expiresAt: '1800000000000',
      refreshExpiresAt: '1950000000000',
    })()
    expect(next['refresh_token']).toBe('refresh-new')
    expect(next['refresh_expires_at']).toBe('1950000000000')
  })

  it('过期字段为空或不可解析时保留旧值', async () => {
    for (const value of ['', '  ', 'not-a-date']) {
      const next = await refresher({
        accessToken: 'access-new',
        refreshToken: 'refresh-new',
        expiresAt: value,
        refreshExpiresAt: value,
      })()
      expect(next['expires_at'], JSON.stringify(value)).toBe('1700000000000')
      expect(next['refresh_expires_at'], JSON.stringify(value)).toBe('1900000000000')
    }
  })

  it('access_token 为空时抛错，不写回半条凭据', async () => {
    for (const value of ['', '   ', undefined]) {
      const call = refresher({ accessToken: value, refreshToken: 'refresh-new' })
      await expect(call()).rejects.toThrow(/access_token/)
    }
  })

  it('正常响应仍然整条更新（不误伤）', async () => {
    const next = await refresher({
      accessToken: 'access-new',
      refreshToken: 'refresh-new',
      expiresAt: '1760000000000',
      refreshExpiresAt: '1960000000000',
    })()
    expect(next).toMatchObject({
      access_token: 'access-new',
      refresh_token: 'refresh-new',
      expires_at: '1760000000000',
      refresh_expires_at: '1960000000000',
      domain: 'copilot.tencent.com',
    })
  })
})

describe('BuddyAuth 续期保护的 TS 源码标记与迁移门禁注册', () => {
  it('MIGRATED_MARKERS 注册了 buddy-refresh-guard-359 且要求源码 tag', () => {
    const entry = MIGRATED_MARKERS.find(e => e.id === 'buddy-refresh-guard-359')
    expect(entry).toBeDefined()
    expect(entry!.minCount).toBeGreaterThanOrEqual(1)
    expect(entry!.minSourceTags).toBeGreaterThanOrEqual(1)
  })

  it('buddy-auth.ts 含迁移 tag 与空值不写回守卫源码', () => {
    const ts = readFileSync(BUDDY_AUTH_TS, 'utf8')
    expect(ts).toContain('// [xdpool-migrated: buddy-refresh-guard-359]')
    expect(ts).toContain('刷新 token 响应缺少 access_token，凭据未更新')
    expect(ts).toContain('token.accessToken.trim().length === 0')
    expect(ts).toContain('token.refreshToken.trim().length > 0')
  })
})
