import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  MARVIS_USKEY_MODES,
  marvisBusInfo,
  marvisContext,
  marvisExt,
  marvisUskeyStatus,
  marvisUskeyTicket,
  normalizeMarvisUskeyMode,
  setMarvisBeaconLoaderForTesting,
  type MarvisUskeyTicket,
} from '../src/marvis-protocol.ts'
import { MarvisError, marvisChat } from '../src/marvis-upstream.ts'
import { marvisLlmFailure } from '../src/marvis-host-adapter.ts'

/**
 * uskey 三模式（auto / native / local）与失败归因。
 *
 * 这里守的边界：
 *   1. auto 只用原生组件；不可用时在 fetch 前中止，**不会**自动启用实验性的 local。
 *   2. native 不可用时同样中止，绝不发随机票。
 *   3. local 是显式选择的实验性路径，不加载原生组件；即使本机原生可用。
 *   4. 4100404 风控 / 4100403 登录过期 / 配额限制各归各类；风控绝不自动换一种
 *      生成方式重发。普通 HTTP 403 只有正文明确写风控才算 risk。
 */

const QQ = { openid: 'a'.repeat(32), accessToken: 't', loginType: '1', guid: 'g'.repeat(32), expiresAt: 0 }

const SSE_OK = 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
const okStream = (): Response => new Response(SSE_OK, {
  status: 200,
  headers: { 'content-type': 'text/event-stream' },
})
const jsonError = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
})

function fakeBeacon(ticket = 'NATIVE-TICKET', signed?: string[]) {
  return {
    init: () => 0,
    setCommonParams: () => {},
    getUskey: (_busId: string, busInfo: string) => {
      signed?.push(busInfo)
      return ticket
    },
    getQimei: () => '',
  }
}

/** 记录每次 fetch 的请求，并按顺序返回给定响应。 */
function recordFetch(responses: Response[]): { url: string; headers: Record<string, string>; body: string }[] {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({
      url,
      headers: init.headers as Record<string, string>,
      body: typeof init.body === 'string' ? init.body : '',
    })
    const next = responses.shift()
    if (next === undefined) throw new Error('unexpected extra fetch')
    return next
  })
  return calls
}

function chat(extra: Record<string, unknown> = {}) {
  return marvisChat({
    account: QQ,
    model: 'main-auto',
    messages: [{ role: 'user', content: 'hi' }],
    signal: new AbortController().signal,
    ...extra,
  })
}

function extOf(headers: Record<string, string>): Record<string, unknown> {
  return JSON.parse(headers['Ual-Access-MarvisExt'] ?? '{}') as Record<string, unknown>
}

afterEach(() => {
  setMarvisBeaconLoaderForTesting(null)
  vi.unstubAllGlobals()
})

describe('mode normalization and backwards compatibility', () => {
  it('accepts only auto/native/local and treats missing or unknown values as auto', () => {
    expect(MARVIS_USKEY_MODES).toEqual(['auto', 'native', 'local', 'external'])
    expect(normalizeMarvisUskeyMode('auto')).toBe('auto')
    expect(normalizeMarvisUskeyMode('native')).toBe('native')
    expect(normalizeMarvisUskeyMode('local')).toBe('local')
    // 旧配置没有 marvisUskeyMode 这个键，读出来是 undefined → auto（只用原生，不自动降级）。
    expect(normalizeMarvisUskeyMode(undefined)).toBe('auto')
    expect(normalizeMarvisUskeyMode(null)).toBe('auto')
    expect(normalizeMarvisUskeyMode('random')).toBe('auto')
    expect(normalizeMarvisUskeyMode(6)).toBe('auto')
  })

  it('keeps the reference busInfo shape and encodes originOpenID', () => {
    const ctx = marvisContext('main-auto')
    expect(marvisBusInfo({ openid: 'a+b=c' }, ctx)).toContain('originOpenID=a%2Bb%3Dc')
    // 常见 openid 是纯 hex，编码后与不编码逐字节一致。
    expect(marvisBusInfo({ openid: 'a'.repeat(32) }, ctx)).toContain(`originOpenID=${'a'.repeat(32)}`)
    const fields = marvisBusInfo({ openid: 'x' }, ctx).split('&').map(pair => pair.split('=')[0])
    expect(fields).toEqual([
      'marvisAgentTag',
      'marvisConversationID',
      'marvisResponseID',
      'marvisScene',
      'model',
      'nonce',
      'originOpenID',
    ])
  })

  it('keeps the setting optional in Config with an auto default', () => {
    // 旧配置里没有这个键；Config 必须保持可选并默认 auto（只用原生，不自动降级）。
    const source = readFileSync('src/index.ts', 'utf8')
    expect(source).toContain("marvisUskeyMode?: 'auto' | 'native' | 'local' | 'external'")
    expect(source).toMatch(/marvisUskeyMode: asVolatile\(\s*z\.union\(\['auto', 'native', 'local', 'external'\]\)\.default\('auto'\)/u)
  })
})

describe('auto mode', () => {
  it('prefers the native SDK when it is available', () => {
    const signed: string[] = []
    setMarvisBeaconLoaderForTesting(() => fakeBeacon('NATIVE-TICKET', signed))
    let ticket: MarvisUskeyTicket | undefined
    const ext = marvisExt(QQ, marvisContext('main-auto'), {
      uskeyMode: 'auto',
      onTicket: (value) => { ticket = value },
    })
    expect(ticket?.source).toBe('native')
    expect(ticket?.uskey).toBe('NATIVE-TICKET')
    expect(ticket?.dir).toBeTruthy()
    expect(ticket?.reason).toContain('原生组件可用')
    expect(extOf({ 'Ual-Access-MarvisExt': ext })['uskey']).toBe('NATIVE-TICKET')
    // busInfo 与请求上下文同源，并作为 getUskey 的第二参传入。
    expect(signed).toHaveLength(1)
    expect(signed[0]).toContain('marvisAgentTag=main')
    expect(signed[0]).toContain(`originOpenID=${QQ.openid}`)
  })

  it('stops with a diagnosis instead of silently using the experimental local mode', () => {
    setMarvisBeaconLoaderForTesting(() => null)
    expect(() => marvisUskeyTicket('bus', QQ, 'auto')).toThrow(/不会自动改用未经验证的 local/u)
    expect(() => marvisUskeyTicket('bus', QQ, 'auto')).toThrow(/实验性/u)
    // 默认不传模式 = auto，同样不降级。
    expect(() => marvisUskeyTicket('bus', QQ)).toThrow(/不会自动改用未经验证的 local/u)
  })

  it('aborts a chat request before fetch when the native SDK is unavailable', async () => {
    const calls = recordFetch([])
    setMarvisBeaconLoaderForTesting(() => null)
    await expect(chat()).rejects.toThrow(/不会自动改用未经验证的 local/u)
    expect(calls).toHaveLength(0)
  })

  it('does not silently switch to a local ticket when the loaded SDK fails to sign', async () => {
    const calls = recordFetch([])
    setMarvisBeaconLoaderForTesting(() => ({
      init: () => 0,
      setCommonParams: () => {},
      getUskey: () => { throw new Error('boom') },
      getQimei: () => '',
    }))
    await expect(chat({ uskeyMode: 'auto' })).rejects.toThrow(/getUskey 抛错/u)
    expect(calls).toHaveLength(0)
  })

  it('does not silently switch to a local ticket when the SDK returns an empty ticket', async () => {
    const calls = recordFetch([])
    setMarvisBeaconLoaderForTesting(() => fakeBeacon(''))
    await expect(chat({ uskeyMode: 'auto' })).rejects.toThrow(/空票/u)
    expect(calls).toHaveLength(0)
  })
})

describe('native mode', () => {
  it('signs with the native SDK when available', async () => {
    setMarvisBeaconLoaderForTesting(() => fakeBeacon('NATIVE-TICKET'))
    const calls = recordFetch([okStream()])
    const result = await chat({ uskeyMode: 'native' })
    expect(result.text).toBe('ok')
    expect(extOf(calls[0]!.headers)['uskey']).toBe('NATIVE-TICKET')
  })

  it('aborts before fetch when the native SDK is unavailable', async () => {
    setMarvisBeaconLoaderForTesting(() => null)
    const calls = recordFetch([])
    await expect(chat({ uskeyMode: 'native' })).rejects.toThrow(/不会用随机票/u)
    expect(calls).toHaveLength(0)
  })

  it('aborts before fetch when the SDK is missing getUskey', async () => {
    setMarvisBeaconLoaderForTesting(() => ({ init: () => 0 }))
    const calls = recordFetch([])
    await expect(chat({ uskeyMode: 'native' })).rejects.toThrow(/未导出 getUskey/u)
    expect(calls).toHaveLength(0)
  })
})

describe('local mode (experimental)', () => {
  it('never loads or calls the native SDK even when it is available', async () => {
    const loader = vi.fn(() => fakeBeacon('NATIVE-TICKET'))
    setMarvisBeaconLoaderForTesting(loader)
    const ticket = marvisUskeyTicket('bus', QQ, 'local')
    expect(ticket.source).toBe('local')
    expect(ticket.uskey).not.toBe('NATIVE-TICKET')
    expect(ticket.uskey).toHaveLength(504)
    expect(ticket.reason).toContain('实验性')
    expect(loader).not.toHaveBeenCalled()

    const calls = recordFetch([okStream()])
    const result = await chat({ uskeyMode: 'local' })
    expect(result.text).toBe('ok')
    expect(extOf(calls[0]!.headers)['uskey']).not.toBe('NATIVE-TICKET')
    expect(extOf(calls[0]!.headers)['uskey']).toHaveLength(504)
    expect(loader).not.toHaveBeenCalled()
  })

  it('still generates a random placeholder for the login window', () => {
    // 登录窗口没有 busInfo；这条旧路径与聊天模式无关，保持原样。
    const a = JSON.parse(marvisExt({ guid: 'g'.repeat(32) })) as Record<string, unknown>
    const b = JSON.parse(marvisExt({ guid: 'g'.repeat(32) })) as Record<string, unknown>
    expect(a['uskey']).toHaveLength(504)
    expect(a['uskey']).not.toBe(b['uskey'])
  })
})

describe('diagnostics', () => {
  it('reports which backend each mode selects and why', () => {
    setMarvisBeaconLoaderForTesting(() => null)
    expect(marvisUskeyStatus('auto').active).toBeNull()
    expect(marvisUskeyStatus('auto').reason).toContain('auto')
    expect(marvisUskeyStatus('auto').reason).toContain('MARVIS_USKEY_URL')
    expect(marvisUskeyStatus('native').active).toBeNull()
    expect(marvisUskeyStatus('native').reason).toBeTruthy()
    expect(marvisUskeyStatus('local').active).toBe('local')
    expect(marvisUskeyStatus('local').reason).toContain('实验性')
    // 未知值按 auto 处理。
    expect(marvisUskeyStatus('bogus' as never).mode).toBe('auto')

    setMarvisBeaconLoaderForTesting(() => fakeBeacon())
    expect(marvisUskeyStatus('auto').active).toBe('native')
    expect(marvisUskeyStatus('native').active).toBe('native')
    expect(marvisUskeyStatus('local').active).toBe('local')
    expect(marvisUskeyStatus('auto').localTicketLength).toBe(504)
  })
})

describe('error attribution', () => {
  it('classifies 4100403 as auth and never retries', async () => {
    setMarvisBeaconLoaderForTesting(() => fakeBeacon())
    const calls = recordFetch([jsonError(401, { code: 4100403, msg: '登录态过期/未登录' })])
    const error = await chat().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MarvisError)
    expect((error as MarvisError).kind).toBe('auth')
    expect((error as MarvisError).status).toBe(401)
    expect((error as Error).message).toContain('登录态已过期')
    expect(calls).toHaveLength(1)
  })

  it('classifies 4100404 as risk, names the native source, and never retries or switches', async () => {
    const signed: string[] = []
    setMarvisBeaconLoaderForTesting(() => fakeBeacon('NATIVE-TICKET', signed))
    const calls = recordFetch([jsonError(403, { code: 4100404, msg: '客户端通用错误:请求被风控拦截' })])
    const error = await chat({ uskeyMode: 'auto' }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MarvisError)
    expect((error as MarvisError).kind).toBe('risk')
    expect((error as MarvisError).status).toBe(403)
    expect((error as Error).message).toContain('4100404')
    expect((error as Error).message).toContain('原生组件现签')
    expect((error as Error).message).toContain('不会自动切换')
    // 没有因为风控改用本地生成重发，也没有二次签名。
    expect(calls).toHaveLength(1)
    expect(signed).toHaveLength(1)
  })

  it('classifies 4100404 under local mode as risk, names the experimental source, and never switches to native', async () => {
    const loader = vi.fn(() => fakeBeacon('NATIVE-TICKET'))
    setMarvisBeaconLoaderForTesting(loader)
    const calls = recordFetch([jsonError(403, { code: 4100404, msg: '请求被风控拦截' })])
    const error = await chat({ uskeyMode: 'local' }).catch((caught: unknown) => caught)
    expect((error as MarvisError).kind).toBe('risk')
    expect((error as Error).message).toContain('实验性')
    expect((error as Error).message).toContain('本地生成')
    expect((error as Error).message).toContain('不会自动切换')
    expect(calls).toHaveLength(1)
    expect(loader).not.toHaveBeenCalled()
  })

  it('does not classify a plain HTTP 403 as risk', async () => {
    setMarvisBeaconLoaderForTesting(() => fakeBeacon())
    recordFetch([jsonError(403, { message: 'forbidden' })])
    const error = await chat().catch((caught: unknown) => caught)
    expect((error as MarvisError).kind).toBe('forbidden')
    expect((error as Error).message).toContain('403')
    expect((error as Error).message).toContain('不一定是风控')
    // 不能套 uskey / 风控重试的文案。
    expect((error as Error).message).not.toContain('uskey 生成方式')
  })

  it('classifies a 403 whose body names risk control as risk', async () => {
    setMarvisBeaconLoaderForTesting(() => fakeBeacon())
    recordFetch([jsonError(403, { message: '请求被风控拦截' })])
    const error = await chat().catch((caught: unknown) => caught)
    expect((error as MarvisError).kind).toBe('risk')
    expect((error as Error).message).toContain('风控拦截')
    expect((error as Error).message).toContain('不会自动切换')
  })

  it('classifies quota exhaustion as quota even when the upstream uses HTTP 403', async () => {
    setMarvisBeaconLoaderForTesting(() => fakeBeacon())
    const calls = recordFetch([jsonError(403, { code: 4100405, msg: '今日额度已用完' })])
    const error = await chat().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MarvisError)
    expect((error as MarvisError).kind).toBe('quota')
    expect((error as Error).message).toContain('配额/额度已用完')
    expect((error as Error).message).toContain('今日额度已用完')
    expect((error as Error).message).not.toContain('风控拦截（4100404）')
    expect(calls).toHaveLength(1)
  })

  it('classifies HTTP 402 and English quota wording as quota', async () => {
    setMarvisBeaconLoaderForTesting(() => fakeBeacon())
    recordFetch([jsonError(402, { message: 'payment required' })])
    const paid = await chat().catch((caught: unknown) => caught)
    expect((paid as MarvisError).kind).toBe('quota')

    recordFetch([jsonError(403, { message: 'insufficient quota for this account' })])
    const english = await chat().catch((caught: unknown) => caught)
    expect((english as MarvisError).kind).toBe('quota')
  })

  it('classifies 429 as rate limit, not quota or risk', async () => {
    setMarvisBeaconLoaderForTesting(() => fakeBeacon())
    recordFetch([jsonError(429, { message: 'too many requests' })])
    const error = await chat().catch((caught: unknown) => caught)
    expect((error as MarvisError).kind).toBe('rate_limit')
    expect((error as Error).message).toContain('限流')
  })

  it('classifies 4130001 as model unavailable', async () => {
    setMarvisBeaconLoaderForTesting(() => fakeBeacon())
    recordFetch([jsonError(400, { code: 4130001, msg: '无效模型id' })])
    const error = await chat().catch((caught: unknown) => caught)
    expect((error as MarvisError).kind).toBe('model_unavailable')
  })

  it('keeps context-window overflow out of the quota bucket', async () => {
    setMarvisBeaconLoaderForTesting(() => fakeBeacon())
    recordFetch([jsonError(400, { message: 'This model maximum context length is 128000 tokens' })])
    const error = await chat().catch((caught: unknown) => caught)
    expect((error as MarvisError).kind).toBe('context_window')
  })

  it('maps the error kinds to the host LlmError codes the UI understands', () => {
    const codeOf = (error: Error): string | undefined =>
      (marvisLlmFailure(error) as { code?: string }).code
    expect(codeOf(new MarvisError('auth', 401, '4100403', 'auth'))).toBe('AUTH')
    expect(codeOf(new MarvisError('quota', 403, undefined, 'quota'))).toBe('QUOTA')
    expect(codeOf(new MarvisError('risk', 403, '4100404', 'risk'))).toBe('PERMISSION')
    expect(codeOf(new MarvisError('forbidden', 403, undefined, 'forbidden'))).toBe('PERMISSION')
    expect(codeOf(new MarvisError('content', 403, '4100406', 'content'))).toBe('PERMISSION')
    expect(codeOf(new MarvisError('limit', 429, undefined, 'rate_limit'))).toBe('RATE_LIMIT')
    expect(codeOf(new MarvisError('ctx', 400, undefined, 'context_window'))).toBe('CONTEXT_WINDOW_EXCEEDED')
    expect(codeOf(new MarvisError('model', 400, '4130001', 'model_unavailable'))).toBe('INVALID_REQUEST')
    expect(codeOf(new MarvisError('server', 500, undefined, 'server'))).toBe('SERVER')
  })
})
