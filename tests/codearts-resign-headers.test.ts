/**
 * CodeArts optional re-sign headers for billion-context (x-bili-resign / x-bili-resign-credential).
 * Tests TS source window in llm-adapter.ts plus real wire headers via CodeArtsAdapter.stream.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { CodeArtsAdapter } from '../vendor/channel-pack/src/llm-adapter.ts'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

const pack = readFileSync(new URL('../vendor/channel-pack/src/llm-adapter.ts', import.meta.url), 'utf8')

function codeArtsChatWindow(): string {
  const started = pack.indexOf('const extraSignedHeaders')
  expect(started).toBeGreaterThan(-1)
  const fetched = pack.indexOf('response = await this.fetchImpl(url, {', started)
  expect(fetched).toBeGreaterThan(started)
  return pack.slice(started, fetched)
}

const CA_WIRE_CRED = {
  access_key_id: 'AK_TEST',
  secret_access_key: 'SK_TEST',
  security_token: 'ST_TEST',
  expires_at: new Date(Date.now() + 3600_000).toISOString(),
}

async function runCodeArtsWire(opts: {
  model?: string
  maxTokens?: number
  extraOptions?: Record<string, unknown>
} = {}): Promise<{ headers: Record<string, string>; body: Record<string, unknown>; error: unknown }> {
  let capturedHeaders: Record<string, string> = {}
  let capturedBody: Record<string, unknown> = {}
  const sse = 'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"glm-5.2","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n' +
    'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"glm-5.2","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
    'data: [DONE]\n\n'
  const fetchImpl = async (_url: string | URL, init?: RequestInit): Promise<Response> => {
    const h = new Headers(init?.headers)
    capturedHeaders = Object.fromEntries(Array.from(h.entries()).map(([k, v]) => [k.toLowerCase(), v]))
    capturedBody = JSON.parse(String(init?.body ?? '{}'))
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  const adapter = new CodeArtsAdapter({
    credentialRef: 'CODEARTS_TEST',
    resolveCredential: async () => CA_WIRE_CRED,
    refresh: async () => {},
    fetchImpl,
    ...(opts.extraOptions ?? {}),
  } as never)
  ;(adapter as unknown as { remoteModels: unknown[] }).remoteModels = []
  let error: unknown
  try {
    const gen = adapter.stream({
      model: opts.model ?? 'glm-5.2',
      messages: [{ role: 'user', content: 'hi' }],
      ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
    } as unknown as GenerateOptions)
    for await (const _chunk of gen) { void _chunk }
  } catch (err) {
    error = err
  }
  return { headers: capturedHeaders, body: capturedBody, error }
}

describe('the vendored TS source can hand billion-context a re-sign credential', () => {
  it('sets both resign headers by name', () => {
    const window = codeArtsChatWindow()
    expect(window).toContain("headers.set('x-bili-resign', 'sdk-hmac-sha256')")
    expect(window).toContain('headers.set(')
    expect(window).toContain("'x-bili-resign-credential'")
  })

  it('sends the three fields decodeApigCredential reads', () => {
    const window = codeArtsChatWindow()
    expect(window).toContain('ak: credential.access_key_id')
    expect(window).toContain('sk: credential.secret_access_key')
    expect(window).toContain('token: credential.security_token')
    expect(window).toContain("'base64'")
  })

  it('sets them after the signature is computed, not before', () => {
    const window = codeArtsChatWindow()
    const signed = window.indexOf('const signed = await signRequestHuawei(')
    const stamped = window.indexOf("headers.set('x-bili-resign'")
    expect(signed).toBeGreaterThan(-1)
    expect(stamped).toBeGreaterThan(signed)
  })

  it('stays off unless explicitly enabled (and keeps source tag)', () => {
    expect(codeArtsChatWindow()).toContain('if (this.options.codeartsResignHeaders === true)')
    expect(pack).toContain('[xdpool-migrated: codearts-resign-headers]')
  })

  it('wire: default off sends no bili/benefit headers, explicit true sends correct ak/sk/token payload', async () => {
    for (const opts of [{}, { codeartsResignHeaders: false }]) {
      const off = await runCodeArtsWire({ extraOptions: opts })
      expect(off.error).toBeUndefined()
      expect(off.headers['user-agent']).toBe('CodeArts-Agent/1.0 (Windows NT 10.0; Win64; x64)')
      expect(off.headers['x-bili-resign']).toBeUndefined()
      expect(off.headers['x-bili-resign-credential']).toBeUndefined()
      expect(off.headers['maas_type']).toBeUndefined()
      expect(Object.keys(off.headers).some(k => /benefit/iu.test(k))).toBe(false)
    }

    const on = await runCodeArtsWire({ extraOptions: { codeartsResignHeaders: true } })
    expect(on.error).toBeUndefined()
    expect(on.headers['user-agent']).toBe('CodeArts-Agent/1.0 (Windows NT 10.0; Win64; x64)')
    expect(on.headers['x-bili-resign']).toBe('sdk-hmac-sha256')
    const payload = JSON.parse(Buffer.from(on.headers['x-bili-resign-credential']!, 'base64').toString('utf8'))
    expect(payload).toEqual({ ak: 'AK_TEST', sk: 'SK_TEST', token: 'ST_TEST' })
    expect(on.headers['maas_type']).toBeUndefined()
    expect(Object.keys(on.headers).some(k => /benefit/iu.test(k))).toBe(false)
  })
})
