/**
 * Migrated fixes in the vendored TS sources (#154, #155, #150):
 * verified both by direct imports/behavior and by source markers.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { shrinkQoderPayload, QODER_PAYLOAD_BYTE_BUDGET } from '../vendor/channel-pack/src/qoder-wasm.ts'
import { CodeArtsAdapter } from '../vendor/channel-pack/src/llm-adapter.ts'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

const readTs = (name: string): string =>
  readFileSync(new URL(`../vendor/channel-pack/src/${name}`, import.meta.url), 'utf8')

describe('the migrated channel-pack TS sources', () => {
  it('falls back to any pool account when listing TRAE models (issue #154)', () => {
    // getAvailableAccount skips cooling/disabled accounts; #154 then falls back to listAccountsByProvider
    // + resolveCredentialForAccount(entry.id) BEFORE trying the legacy static credentialRef.
    const traeAuth = readTs('trae-auth.ts')
    expect(traeAuth).toContain('listAccountsByProvider(this.product.id)')
    expect(traeAuth).toContain('#154：getAvailableAccount')
    expect(traeAuth).toContain('[xdpool-migrated: trae-pool-fallback-154]')
    expect(traeAuth).toContain('resolveCredentialForAccount(entry.id).catch(() => undefined)')

    const tagAt = traeAuth.indexOf('trae-pool-fallback-154')
    const win = traeAuth.slice(tagAt, tagAt + 700)
    expect(win.indexOf('listAccountsByProvider(this.product.id)')).toBeLessThan(win.indexOf('this.ctx.credentials.resolve'))
  })

  it('shrinks a Qoder payload before it reaches the WASM (issue #155)', () => {
    const qoderWasm = readTs('qoder-wasm.ts')
    expect(qoderWasm).toContain('shrinkQoderPayload(payload)')
    expect(qoderWasm).toContain('QODER_PAYLOAD_BYTE_BUDGET')
    expect(qoderWasm).toContain('[xdpool-migrated: qoder-payload-slim-155]')
    expect(QODER_PAYLOAD_BYTE_BUDGET).toBe(700 * 1024)

    const small = { messages: [{ role: 'user', content: 'hi' }] }
    expect(shrinkQoderPayload(small)).toBe(small)
  })

  it('cuts OLDEST turns first and never the last message (pure behavior)', () => {
    const qoderWasm = readTs('qoder-wasm.ts')
    const at = qoderWasm.indexOf('export function shrinkQoderPayload(')
    const fnBody = qoderWasm.slice(at, qoderWasm.indexOf('\n}\n', at))
    expect(fnBody).toContain('messages.length > 2')
    expect(fnBody).toContain('messages.shift()')

    const orig = Array.from({ length: 30 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: 'turn-' + i + '-' + 'x'.repeat(30_000),
    }))
    const payload = { messages: orig, tools: [{ type: 'function', function: { name: 'f', description: 'short' } }] }
    const out = shrinkQoderPayload(payload)
    const outMsgs = out['messages'] as typeof orig

    expect(outMsgs.length).toBeGreaterThanOrEqual(2)
    expect(outMsgs.length).toBeLessThan(orig.length)
    // Oldest turns removed in order: prefix indices dropped, suffix contiguous ending at original last element
    const last = outMsgs[outMsgs.length - 1]
    expect(last).toBe(orig[orig.length - 1])
    const dropped = orig.length - outMsgs.length
    expect(outMsgs[0]).toBe(orig[dropped])
    // Pure function: input array untouched
    expect(orig).toHaveLength(30)
  })

  it('keeps lone tool result / last message valid even when a 2-message payload exceeds budget', () => {
    const first = { role: 'assistant', content: 'ok' }
    const last = { role: 'tool', tool_call_id: 'call-1', content: 'y'.repeat(800_000) }
    const out = shrinkQoderPayload({ messages: [first, last] })
    const outMsgs = out['messages'] as Array<typeof last>
    expect(outMsgs.length).toBeGreaterThanOrEqual(1)
    expect(outMsgs[outMsgs.length - 1]).toBe(last)
  })

  it('clears oversized tool descriptions while keeping name/parameters intact', () => {
    const bigDesc = 'd'.repeat(800_000)
    const out = shrinkQoderPayload({
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'user', content: 'there' },
      ],
      tools: [{ type: 'function', function: { name: 'search', description: bigDesc, parameters: { type: 'object' } } }],
    })
    expect(out['messages']).toHaveLength(2)
    const tools = out['tools'] as Array<{ function: Record<string, unknown> }>
    expect(tools[0]!.function['description']).toBe('')
    expect(tools[0]!.function['name']).toBe('search')
    expect(tools[0]!.function['parameters']).toEqual({ type: 'object' })
  })

  it('never sends the retired benefit header (issue #150)', async () => {
    const la = readTs('llm-adapter.ts')
    expect(la).toContain('const extraSignedHeaders: Record<string, string> | undefined = undefined')
    expect(la).not.toContain('{ maas_type: "benefit" }')
    expect(la).toContain('codearts-benefit-header-150')

    // Real wire check through CodeArtsAdapter.stream: no maas_type / benefit header is sent
    let capturedHeaders: Record<string, string> = {}
    const sse = 'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"glm-5.2","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
    const adapter = new CodeArtsAdapter({
      credentialRef: 'CODEARTS_TEST',
      resolveCredential: async () => ({
        access_key_id: 'AK_TEST',
        secret_access_key: 'SK_TEST',
        security_token: 'ST_TEST',
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
      }),
      refresh: async () => {},
      fetchImpl: async (_url: string | URL, init?: RequestInit) => {
        const h = new Headers(init?.headers)
        capturedHeaders = Object.fromEntries(Array.from(h.entries()).map(([k, v]) => [k.toLowerCase(), v]))
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
    } as never)
    ;(adapter as unknown as { remoteModels: unknown[] }).remoteModels = []

    for await (const _c of adapter.stream({ model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }] } as unknown as GenerateOptions)) {
      void _c
    }
    expect(capturedHeaders['maas_type']).toBeUndefined()
    expect(Object.keys(capturedHeaders).some(k => /benefit/iu.test(k))).toBe(false)
  })
})
