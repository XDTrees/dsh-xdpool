/**
 * CodeArts UA override, 403 non-auth classification, auth-failure account rotation, and error detail — on TS sources.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CodeArtsAdapter, isAuthError } from '../vendor/channel-pack/src/llm-adapter.ts'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

const pack = readFileSync(new URL('../vendor/channel-pack/src/llm-adapter.ts', import.meta.url), 'utf8')
const srcDir = join(import.meta.dirname, '..', 'vendor', 'channel-pack', 'src')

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

describe('CodeArts client user-agent override', () => {
  it('pins CodeArts-Agent UA on every chat request (not just models)', () => {
    const at = pack.indexOf('const headers = new Headers(attributionHeaders())')
    expect(at).toBeGreaterThan(-1)
    expect(pack.slice(at, at + 300)).toContain("headers.set('user-agent', 'CodeArts-Agent/1.0")
    expect(pack).toContain('[xdpool-migrated: codearts-ua-override]')
  })

  it('wire: chat stream sends CodeArts IDE user-agent', async () => {
    const r = await runCodeArtsWire()
    expect(r.error).toBeUndefined()
    expect(r.headers['user-agent']).toBe('CodeArts-Agent/1.0 (Windows NT 10.0; Win64; x64)')
  })
})

describe('403 is not auth for CodeArts', () => {
  it('only 401 and token-specific 403 count as auth failure', () => {
    const fnStart = pack.indexOf('export function isAuthError(')
    expect(fnStart).toBeGreaterThan(-1)
    const fnEnd = pack.indexOf('\n}\n', fnStart)
    expect(fnEnd).toBeGreaterThan(fnStart)
    const body = pack.slice(fnStart, fnEnd)
    expect(body).toContain('if (status === 401) return true')
    expect(body).toContain('if (status === 403) {')
    expect(body).toContain('APIG.0602')
    expect(body).not.toContain('status === 401 || status === 403')
    expect(pack).toContain('[xdpool-migrated: codearts-403-not-auth]')

    expect(isAuthError(401, '')).toBe(true)
    expect(isAuthError(403, 'APIG.0602 invalid token')).toBe(true)
    expect(isAuthError(403, 'token expired')).toBe(true)
    expect(isAuthError(403, 'TM.00000001 access denied')).toBe(false)
    expect(isAuthError(403, 'WAF rejected request')).toBe(false)
  })

  it('other adapters are not collateral damage of the CodeArts rule', () => {
    const others = readdirSync(srcDir).filter(name => name.endsWith('.ts') && name !== 'llm-adapter.ts')
      .map(name => readFileSync(join(srcDir, name), 'utf8')).join('\n')
    expect(others).toContain('status === 401 || status === 403')
  })
})

describe('CodeArts auth failure rotation and error detail', () => {
  it('auth failure rotates the account and retries refresh before giving up', () => {
    const start = pack.indexOf('// [xdpool-migrated: codearts-auth-rotate]')
    expect(start).toBeGreaterThan(-1)
    const window = pack.slice(start, start + 1500)
    expect(window).toContain('getAvailableAccount')
    expect(window).toContain('rateLimitTried.has(next.entry.id)')
    expect(window).toContain('rateLimitTried.add(next.entry.id)')
    expect(window).toContain('await this.options.refresh()')
    expect(window).toContain('resolveCredential()')
  })

  it('attaches upstream error detail to the HTTP failure message', () => {
    const at = pack.indexOf('const failureDetail = errorDetail(errorText)')
    expect(at).toBeGreaterThan(-1)
    const throwSite = pack.slice(at, at + 400)
    expect(throwSite).toContain('const failureDetail = errorDetail(errorText)')
    expect(throwSite).toContain('.slice(0, 200)')
    expect(throwSite).toContain('{ status: response.status }')
    expect(pack).toContain('[xdpool-migrated: codearts-error-detail-41]')
  })
})
