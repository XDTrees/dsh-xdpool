import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  chooseMarvisUskeyBackend,
  signWithExternalUskey,
} from '../src/marvis-uskkey-backends.ts'
import {
  MARVIS_USKEY_MODES,
  marvisExt,
  marvisContext,
  marvisUskeyStatus,
  setMarvisBeaconLoaderForTesting,
} from '../src/marvis-protocol.ts'
import { marvisChat } from '../src/marvis-upstream.ts'
import { MarvisSignatureError } from '../src/marvis-protocol.ts'
import {
  deviceGuid,
  resetDeviceCache,
} from '../src/marvis-device.ts'
import {
  isAndroidRuntime,
  marvisExternalSignerConfigured,
  marvisPlatformSummary,
} from '../src/marvis-platform.ts'
import { isAndroidRuntime as loginIsAndroidRuntime } from '../src/marvis-login.ts'

/**
 * Cross-platform auth backend boundary.
 *
 * The point of these tests is the *contract*: auto is native → external → fail closed; an
 * external signer is one POST per busInfo; no backend ever falls back to a random ticket after
 * a failure. Whether a real upstream accepts the ticket is intentionally out of scope here.
 */

const QQ = {
  openid: 'a'.repeat(32),
  accessToken: 't',
  loginType: '1',
  guid: 'g'.repeat(32),
  expiresAt: 0,
}

const SSE_OK = 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
const okStream = (): Response => new Response(SSE_OK, {
  status: 200,
  headers: { 'content-type': 'text/event-stream' },
})

function fakeBeacon(ticket = 'NATIVE-TICKET') {
  return {
    init: () => 0,
    setCommonParams: () => {},
    getUskey: () => ticket,
    getQimei: () => '',
  }
}

function recordFetch(responses: Response[]): { url: string; headers: Record<string, string>; body: string }[] {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({
      url,
      headers: init.headers as Record<string, string>,
      body: typeof init.body === 'string' ? init.body : '',
    })
    const next = responses.shift()
    if (next === undefined) throw new Error(`unexpected extra fetch: ${url}`)
    return next
  })
  return calls
}

function chat(uskeyMode: 'auto' | 'native' | 'external' | 'local') {
  return marvisChat({
    account: QQ,
    model: 'main-auto',
    messages: [{ role: 'user', content: 'hi' }],
    uskeyMode,
    signal: new AbortController().signal,
  })
}

afterEach(() => {
  setMarvisBeaconLoaderForTesting(null)
  vi.unstubAllGlobals()
  delete process.env['MARVIS_USKEY_URL']
  delete process.env['MARVIS_DEVICE_GUID']
  resetDeviceCache()
})

describe('backend selection (pure, no network)', () => {
  it('auto prefers native, then external, then fails closed', () => {
    expect(chooseMarvisUskeyBackend({
      mode: 'auto', nativeAvailable: true, nativeReason: '', externalUrl: 'http://signer',
    }).source).toBe('native')
    expect(chooseMarvisUskeyBackend({
      mode: 'auto', nativeAvailable: false, nativeReason: 'no sdk', externalUrl: 'http://signer',
    }).source).toBe('external')
    expect(chooseMarvisUskeyBackend({
      mode: 'auto', nativeAvailable: false, nativeReason: 'no sdk', externalUrl: '',
    }).source).toBeNull()
  })

  it('native / external are strict and local never touches either', () => {
    expect(chooseMarvisUskeyBackend({
      mode: 'native', nativeAvailable: false, nativeReason: 'no sdk', externalUrl: 'http://signer',
    }).source).toBeNull()
    expect(chooseMarvisUskeyBackend({
      mode: 'external', nativeAvailable: true, nativeReason: '', externalUrl: '',
    }).source).toBeNull()
    expect(chooseMarvisUskeyBackend({
      mode: 'local', nativeAvailable: true, nativeReason: '', externalUrl: 'http://signer',
    }).source).toBe('local')
  })

  it('exposes four modes and reports whether an external signer is configured', () => {
    expect(MARVIS_USKEY_MODES).toEqual(['auto', 'native', 'local', 'external'])
    expect(marvisExternalSignerConfigured({})).toBe(false)
    expect(marvisExternalSignerConfigured({ MARVIS_USKEY_URL: 'http://signer' })).toBe(true)
  })
})

describe('external signer', () => {
  it('posts one fresh busInfo-bound request and returns its ticket', async () => {
    const ticket = 'E'.repeat(504)
    const calls = recordFetch([Response.json({ uskey: ticket, qimei36: '0'.repeat(36) })])
    const result = await signWithExternalUskey({
      url: 'http://127.0.0.1:4617/uskey',
      busInfo: 'marvisAgentTag=main&model=main-auto',
      identity: { guid: QQ.guid, openid: QQ.openid, loginType: '6' },
    })
    expect(result.uskey).toBe(ticket)
    expect(result.qimei36).toBe('0'.repeat(36))
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('http://127.0.0.1:4617/uskey')
    const body = JSON.parse(calls[0]!.body) as Record<string, unknown>
    expect(body['busid']).toBe('marvis')
    expect(body['businfo']).toBe('marvisAgentTag=main&model=main-auto')
    expect(body['common']).toEqual({
      guid: QQ.guid, login_openid: QQ.openid, login_type: '6',
    })
  })

  it('fails closed on HTTP errors, malformed bodies, and short tickets', async () => {
    await expect(signWithExternalUskey({
      url: 'http://signer', busInfo: 'b', identity: { guid: QQ.guid },
      fetchImpl: async () => new Response('boom', { status: 500 }),
    })).rejects.toThrow(/HTTP 500/u)
    await expect(signWithExternalUskey({
      url: 'http://signer', busInfo: 'b', identity: { guid: QQ.guid },
      fetchImpl: async () => Response.json({ uskey: 'short' }),
    })).rejects.toThrow(/长度异常/u)
    await expect(signWithExternalUskey({
      url: 'ftp://signer', busInfo: 'b', identity: { guid: QQ.guid },
    })).rejects.toThrow(/http\/https/u)
  })
})

describe('chat path', () => {
  it('uses the external signer when auto has no native SDK, and sends its qimei36', async () => {
    process.env['MARVIS_USKEY_URL'] = 'http://127.0.0.1:4617/uskey'
    setMarvisBeaconLoaderForTesting(() => null)
    const externalTicket = 'E'.repeat(504)
    const calls = recordFetch([
      Response.json({ uskey: externalTicket, qimei36: '1'.repeat(36) }),
      okStream(),
    ])
    const result = await chat('auto')
    expect(result.text).toBe('ok')
    expect(calls).toHaveLength(2)
    expect(calls[0]!.url).toBe('http://127.0.0.1:4617/uskey')
    const ext = JSON.parse(calls[1]!.headers['Ual-Access-MarvisExt']!) as Record<string, unknown>
    expect(ext['uskey']).toBe(externalTicket)
    expect(ext['qimei36']).toBe('1'.repeat(36))
  })

  it('never reaches the upstream when the external signer fails', async () => {
    process.env['MARVIS_USKEY_URL'] = 'http://127.0.0.1:4617/uskey'
    setMarvisBeaconLoaderForTesting(() => null)
    const calls = recordFetch([new Response('down', { status: 503 })])
    const error = await chat('auto').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MarvisSignatureError)
    expect((error as Error).message).toContain('外部签名服务')
    expect(calls).toHaveLength(1)
  })

  it('keeps native preferred in auto even when an external signer is configured', async () => {
    process.env['MARVIS_USKEY_URL'] = 'http://127.0.0.1:4617/uskey'
    setMarvisBeaconLoaderForTesting(() => fakeBeacon())
    const calls = recordFetch([okStream()])
    await chat('auto')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toContain('/v1/chat/completions')
  })

  it('local mode never calls the external signer', async () => {
    process.env['MARVIS_USKEY_URL'] = 'http://127.0.0.1:4617/uskey'
    const calls = recordFetch([okStream()])
    await chat('local')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toContain('/v1/chat/completions')
  })
})

describe('platform and device facts', () => {
  it('recognises DSH-Go Android markers and exposes them in the summary', () => {
    expect(isAndroidRuntime({ ANDROID_ROOT: '/system' }, 'linux')).toBe(true)
    expect(loginIsAndroidRuntime).toBe(isAndroidRuntime)
    const summary = marvisPlatformSummary({ ANDROID_ROOT: '/system', MARVIS_USKEY_URL: 'http://s' }, 'linux')
    expect(summary.android).toBe(true)
    expect(summary.windows).toBe(false)
    expect(summary.nativeSupported).toBe(false)
    expect(summary.externalSignerConfigured).toBe(true)
  })

  it('accepts an explicit device guid override without a registry', () => {
    process.env['MARVIS_DEVICE_GUID'] = 'A'.repeat(32)
    resetDeviceCache()
    expect(deviceGuid()).toBe('a'.repeat(32))
  })

  it('keeps the ext shape stable with explicit platform overrides', () => {
    const ext = JSON.parse(marvisExt({ guid: QQ.guid }, marvisContext('main-auto'), {
      uskeyMode: 'local',
    })) as Record<string, unknown>
    expect(ext['reqScene']).toBe(0)
    expect(ext['clientVersion']).toBe('1.60.3800.870')
    expect(ext['clientPlatformVersion']).toBe('1.60.3800.92')
    expect(ext).not.toHaveProperty('originOpenID')
    expect(marvisUskeyStatus('external').externalConfigured).toBe(false)
  })
})
