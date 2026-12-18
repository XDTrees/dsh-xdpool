import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  MANUAL_LOGIN_TTL_MS,
  authorizeUrl,
  claimManualLogin,
  findManualLogin,
  finishManualLogin,
  isAndroidRuntime,
  manualCallbackOf,
  prepareManualLogin,
  resetManualLoginsForTesting,
  stateOf,
} from '../src/marvis-login.ts'

/**
 * 系统浏览器 + 手动回调登录（DSH-Go Android / 无桌面 Chromium）。
 *
 * 这里守的边界：
 *   1. 没有可驱动浏览器时不再报「没找到 Chromium」，而是给出一条系统浏览器授权页；
 *   2. 回调必须带回本轮 state，且一轮只允许兑换一次；
 *   3. Android 运行时直接走手动路，不去探测 / 启动桌面浏览器；
 *   4. 客户端确实提供了打开系统浏览器、复制链接和粘贴回调的入口。
 */

vi.mock('../src/default-browser.ts', () => ({
  defaultBrowser: () => undefined,
  chromiumCandidates: () => [],
}))

const CALLBACK = 'https://yybadaccess.3g.qq.com/marvis_client_login/marvis_oauth'

function callbackFor(state: string, code = 'AUTH-CODE-123'): string {
  const params = new URLSearchParams({ login_type: 'QC', code, state })
  return `${CALLBACK}?${params.toString()}`
}

afterEach(() => {
  resetManualLoginsForTesting()
  delete process.env['ANDROID_ROOT']
  delete process.env['ANDROID_DATA']
  vi.unstubAllGlobals()
})

describe('Android / DSH-Go detection', () => {
  it('uses the runtime markers DSH-Go sets for the proot process', () => {
    expect(isAndroidRuntime({}, 'linux')).toBe(false)
    expect(isAndroidRuntime({}, 'win32')).toBe(false)
    expect(isAndroidRuntime({}, 'android')).toBe(true)
    expect(isAndroidRuntime({ ANDROID_ROOT: '/system' }, 'linux')).toBe(true)
    expect(isAndroidRuntime({ ANDROID_DATA: '/data' }, 'linux')).toBe(true)
  })

  it('does not probe or start a desktop browser on Android', async () => {
    process.env['ANDROID_ROOT'] = '/system'
    // Imported lazily so the env marker is present for the call; the module itself has no
    // module-level Android state.
    const { browserLogin } = await import('../src/marvis-login.ts')
    const result = await browserLogin({ loginType: 'WX' })
    expect(result.manual).toBe(true)
    expect(result.loginId).toBeTruthy()
    expect(result.loginUrl).toContain('open.weixin.qq.com')
    expect(result.reason).toContain('Android')
  })
})

describe('system-browser authorization', () => {
  it('builds a URL whose state is the one the callback must return', () => {
    const qq = new URL(authorizeUrl('QC', 'g'.repeat(32), '31.1177412'))
    expect(qq.searchParams.get('state')).toBe('31.1177412')
    expect(qq.searchParams.get('redirect_uri')).toContain('login_type=QC')

    const wx = new URL(authorizeUrl('WX', 'g'.repeat(32), 'wx-state'))
    expect(wx.searchParams.get('state')).toBe('wx-state')
    expect(wx.searchParams.get('redirect_uri')).toContain('login_type=WX')
  })

  it('prepares an attempt with a unique id, the exact state, and a TTL', () => {
    const one = prepareManualLogin('QC', 1000)
    const two = prepareManualLogin('QC', 1000)
    expect(one.id).not.toBe(two.id)
    expect(one.url).toContain(`state=${encodeURIComponent(one.state)}`)
    expect(one.expiresAt).toBe(1000 + MANUAL_LOGIN_TTL_MS)
    expect(findManualLogin(one.id, 1000)?.loginType).toBe('QC')
    // 过期即不可见。
    expect(findManualLogin(one.id, one.expiresAt)).toBeUndefined()
  })

  it('prepares a WeChat system-browser attempt with the client appid and guid state', () => {
    const entry = prepareManualLogin('WX')
    expect(entry.loginType).toBe('WX')
    // 微信的 state 就是设备 guid；回调必须一字不差地带回来。
    expect(entry.state).toMatch(/^[0-9a-f]{32}$/u)
    const url = new URL(entry.url)
    expect(url.hostname).toBe('open.weixin.qq.com')
    expect(url.searchParams.get('appid')).toBe('wxb650708317d56f88')
    expect(url.searchParams.get('scope')).toBe('snsapi_login')
    expect(url.searchParams.get('state')).toBe(entry.state)
    expect(url.searchParams.get('redirect_uri')).toContain('login_type=WX')

    const callback = `${CALLBACK}?login_type=WX&code=AUTH-CODE-WX&state=${encodeURIComponent(entry.state)}`
    expect(manualCallbackOf(entry, callback)).toEqual({ ok: true, code: 'AUTH-CODE-WX', state: entry.state })
    expect(claimManualLogin(entry.id)?.loginType).toBe('WX')
    expect(claimManualLogin(entry.id)).toBeUndefined()
  })

  it('requires a full callback URL whose state matches the attempt', () => {
    const entry = prepareManualLogin('QC')
    const good = manualCallbackOf(entry, callbackFor(entry.state))
    expect(good).toEqual({ ok: true, code: 'AUTH-CODE-123', state: entry.state })

    const wrong = manualCallbackOf(entry, callbackFor('not-this-state'))
    expect(wrong.ok).toBe(false)
    if (!wrong.ok) expect(wrong.reason).toContain('state')

    const otherHost = manualCallbackOf(
      entry,
      `https://evil.example/marvis_client_login/marvis_oauth?code=AUTH-CODE-123&state=${encodeURIComponent(entry.state)}`,
    )
    expect(otherHost.ok).toBe(false)
    if (!otherHost.ok) expect(otherHost.reason).toContain('回调地址')

    const bareCode = manualCallbackOf(entry, 'AUTH-CODE-123')
    expect(bareCode.ok).toBe(false)
    if (!bareCode.ok) expect(bareCode.reason).toContain('完整地址')

    const noCode = manualCallbackOf(entry, `${CALLBACK}?state=${encodeURIComponent(entry.state)}`)
    expect(noCode.ok).toBe(false)
    if (!noCode.ok) expect(noCode.reason).toContain('授权码')
  })

  it('allows exactly one exchange per attempt', () => {
    const entry = prepareManualLogin('QC')
    expect(findManualLogin(entry.id)).toBeDefined()
    expect(claimManualLogin(entry.id)).toBeDefined()
    // 第二次提交不能再用同一个 loginId 兑换。
    expect(claimManualLogin(entry.id)).toBeUndefined()
    finishManualLogin(entry.id)
    expect(findManualLogin(entry.id)).toBeUndefined()
  })

  it('reports no browser as a manual fallback instead of the old hard error', async () => {
    const { browserLogin } = await import('../src/marvis-login.ts')
    const result = await browserLogin({ loginType: 'QC' })
    expect(result.manual).toBe(true)
    expect(result.loginId).toBeTruthy()
    expect(result.loginUrl).toContain('graph.qq.com')
    expect(result.reason).toContain('系统浏览器')
    expect(result.reason).not.toContain('没找到可用的 Chromium')
  })

  it('keeps the historical state strings when no override is given', () => {
    const qq = new URL(authorizeUrl('QC', 'g'.repeat(32)))
    expect(qq.searchParams.get('state')).toMatch(/^\d+(?:\.\d+)?$/u)
    const wx = new URL(authorizeUrl('WX', 'g'.repeat(32)))
    expect(wx.searchParams.get('state')).toBe('g'.repeat(32))
    expect(stateOf(wx.toString())).toBe('g'.repeat(32))
  })
})

describe('client wiring', () => {
  const channels = readFileSync(new URL('../src/client/ChannelsPage.tsx', import.meta.url), 'utf8')
  const routes = readFileSync(new URL('../src/marvis-routes.ts', import.meta.url), 'utf8')
  const loginRoutes = readFileSync(new URL('../src/client/login-routes.ts', import.meta.url), 'utf8')

  it('offers system-browser login and callback paste on Android', () => {
    for (const marker of [
      'inAndroidWebView',
      'inDshGoWebView',
      "mode: 'manual'",
      'POOL_MARVIS_PASTE_PATH',
      'loginId',
      'location.assign',
      '打开系统浏览器登录',
      '复制登录链接',
      '粘贴浏览器最后跳转的完整地址',
    ]) {
      expect(channels, marker).toContain(marker)
    }
  })

  it('validates and claims the callback on the server', () => {
    for (const marker of [
      "body['mode'] === 'manual'",
      'manualLoginResult',
      'manualCallbackOf',
      'claimManualLogin',
      'finishManualLogin',
    ]) {
      expect(routes, marker).toContain(marker)
    }
  })

  it('keeps the desktop browser path available', () => {
    expect(routes).toContain('browserLogin({ loginType })')
    expect(channels).toContain('WINDOW_LOGIN_ROUTES')
    expect(loginRoutes).toContain("'marvis': POOL_MARVIS_PASTE_PATH")
  })
})
