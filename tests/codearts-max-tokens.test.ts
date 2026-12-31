/**
 * CodeArts tops out at 65536 output tokens, and it enforces that with an
 * HTTP-200 SSE error frame rather than a 4xx.
 *
 * Tests both the migrated TS source in llm-adapter.ts and real wire requests
 * driven through CodeArtsAdapter.stream with an injected local fetchImpl.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { CODEARTS_MAX_OUTPUT_TOKENS, CodeArtsAdapter } from '../vendor/channel-pack/src/llm-adapter.ts'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

const pack = readFileSync(new URL('../vendor/channel-pack/src/llm-adapter.ts', import.meta.url), 'utf8')

const ADAPTER_DECL = 'export class CodeArtsAdapter extends LlmAdapter'

function codeArtsAdapterWindow(): string {
  const started = pack.indexOf(ADAPTER_DECL)
  expect(started).toBeGreaterThan(-1)
  const end = pack.indexOf('function registerCodeArtsLlm(', started)
  expect(end).toBeGreaterThan(started)
  return pack.slice(started, end)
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

describe('the CodeArts adapter keeps its output ceiling at 65536', () => {
  it('declares the ceiling once, as a named constant', () => {
    expect(CODEARTS_MAX_OUTPUT_TOKENS).toBe(65536)
    const decl = 'CODEARTS_MAX_OUTPUT_TOKENS = 65536'
    expect(pack.split(decl).length - 1).toBe(1)
  })

  it('advertises the ceiling on every model it lists', () => {
    const adapter = codeArtsAdapterWindow()
    expect(adapter.includes('maxTokens: Math.min(m.maxTokens ?? CODEARTS_MAX_OUTPUT_TOKENS, CODEARTS_MAX_OUTPUT_TOKENS),')).toBe(true)
  })

  it('reports the ceiling through resolveModel, where the host reads facts', () => {
    const adapter = codeArtsAdapterWindow()
    expect(adapter.includes('defaultMaxTokens: Math.min(remoteModel?.maxTokens ?? CODEARTS_MAX_OUTPUT_TOKENS, CODEARTS_MAX_OUTPUT_TOKENS)')).toBe(true)
  })

  it('clamps the final wire request instead of trusting the caller', () => {
    const adapter = codeArtsAdapterWindow()
    expect(adapter.includes('max_tokens: Math.min(options.maxTokens ?? CODEARTS_MAX_OUTPUT_TOKENS, CODEARTS_MAX_OUTPUT_TOKENS, this.remoteModels?.find((m) => m.id === options.model)?.maxTokens ?? CODEARTS_MAX_OUTPUT_TOKENS),')).toBe(true)
    expect(adapter).not.toContain('max_tokens: options.maxTokens ?? 65536,')
  })

  it('still honours a caller that asks for less than the ceiling', () => {
    const adapter = codeArtsAdapterWindow()
    const wire = adapter.indexOf('max_tokens: Math.min(')
    expect(wire).toBeGreaterThan(-1)
    expect(adapter.slice(wire, wire + 140)).toContain('options.maxTokens ?? CODEARTS_MAX_OUTPUT_TOKENS')
  })

  it('sends clamped max_tokens on real wire requests (384000 -> 65536, 1024 -> 1024, default -> 65536)', async () => {
    const big = await runCodeArtsWire({ maxTokens: 384000 })
    expect(big.error).toBeUndefined()
    expect(big.body['max_tokens']).toBe(65536)

    const small = await runCodeArtsWire({ maxTokens: 1024 })
    expect(small.error).toBeUndefined()
    expect(small.body['max_tokens']).toBe(1024)

    const omitted = await runCodeArtsWire({})
    expect(omitted.error).toBeUndefined()
    expect(omitted.body['max_tokens']).toBe(65536)
  })
})
