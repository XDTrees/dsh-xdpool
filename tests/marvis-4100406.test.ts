import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MarvisError,
  breakMarvisFilterText,
  marvisChat,
  sanitizeMarvisLastUserFilter,
} from '../src/marvis-upstream.ts'
import {
  marvisLlmFailure,
  MarvisHostAdapter,
  resetMarvisSchedulingStateForTest,
} from '../src/marvis-host-adapter.ts'
import { setMarvisBeaconLoaderForTesting, type MarvisAccount } from '../src/marvis-protocol.ts'
import { marvisDeviceCooldownRemaining, resetMarvisDeviceCooldownsForTest } from '../src/marvis-cooldown.ts'

/**
 * 对齐 magpie-marvis `572ae59`：system/developer → user、最后一个 user 的 ply/lsf 打断、
 * 以及 HTTP 403 与 SSE 内嵌 4100406 统一映射为不可重试 400（不重试 / 不切号 / 不熔断 / 不轮换 qimei36）。
 */

const account = {
  openid: 'o'.repeat(32),
  accessToken: 't',
  loginType: '1',
  guid: 'c'.repeat(32),
  expiresAt: Date.now() + 3_600_000,
}

const SSE_OK = 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'

beforeEach(() => {
  setMarvisBeaconLoaderForTesting(() => ({
    init: () => 0,
    setCommonParams: () => {},
    setLoginIdentity: () => {},
    getUskey: () => 'TEST-TICKET',
    getQimei: () => '',
  }))
})

afterEach(() => {
  setMarvisBeaconLoaderForTesting(null)
  resetMarvisDeviceCooldownsForTest()
  resetMarvisSchedulingStateForTest()
  vi.unstubAllGlobals()
})

function captureFetch(responses: Response[]) {
  const bodies: Record<string, unknown>[] = []
  const headers: Record<string, string>[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
    headers.push(init.headers as Record<string, string>)
    const next = responses.shift()
    if (next === undefined) throw new Error('unexpected extra fetch')
    return next
  })
  return { bodies, headers }
}

describe('system / developer → user conversion', () => {
  it('converts system param and multiple system/developer messages in order, preserving user/assistant/tool boundaries', async () => {
    const f = captureFetch([new Response(SSE_OK, { status: 200 })])
    await marvisChat({
      account,
      model: 'main-auto',
      system: 'sys-top',
      messages: [
        { role: 'system', content: 'sys-1' },
        { role: 'user', content: 'u1' },
        { role: 'developer', content: 'dev-1' },
        { role: 'assistant', content: 'a1' },
        { role: 'system', content: 'sys-2' },
      ],
      signal: new AbortController().signal,
    })
    const sent = f.bodies[0]?.['messages'] as Record<string, unknown>[]
    expect(sent.map((m) => m['role'])).toEqual(['user', 'user', 'user', 'user', 'assistant', 'user'])
    expect(sent.map((m) => m['content'])).toEqual(['sys-top', 'sys-1', 'u1', 'dev-1', 'a1', 'sys-2'])
  })

  it('does not break user/tool/assistant adjacency or touch tool messages', async () => {
    const f = captureFetch([new Response(SSE_OK, { status: 200 })])
    await marvisChat({
      account,
      model: 'main-auto',
      messages: [
        { role: 'developer', content: 'rules' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'result' },
      ],
      signal: new AbortController().signal,
    })
    const sent = f.bodies[0]?.['messages'] as Record<string, unknown>[]
    expect(sent.map((m) => m['role'])).toEqual(['user', 'assistant', 'tool'])
    expect(sent[2]).toMatchObject({ role: 'tool', tool_call_id: 'call_1', content: 'result' })
  })
})

describe('ply / lsf filter break', () => {
  it('matches case-insensitively, across whitespace/zero-width and inside words, inserting U+2060 after first letter', () => {
    expect(breakMarvisFilterText('reply PLY Lsf').text).toBe('rep\u2060ly P\u2060LY L\u2060sf')
    expect(breakMarvisFilterText('p l y and p\u200Bl\u200Dy').text).toBe('p\u2060 l y and p\u2060\u200Bl\u200Dy')
    expect(breakMarvisFilterText('pixels from').text).toBe('pixel\u2060s from')
    expect(breakMarvisFilterText('hello world').text).toBe('hello world')
  })

  it('only alters the LAST user message (and only after user messages are counted before role conversion), leaving tools/assistant/schemas intact', async () => {
    const f = captureFetch([new Response(SSE_OK, { status: 200 })])
    const schema = { name: 'apply_patch', description: 'reply helper', parameters: { type: 'object', properties: { reply: { type: 'string' } } } }
    await marvisChat({
      account,
      model: 'main-auto',
      tools: [schema],
      messages: [
        { role: 'user', content: 'please reply early' },
        { role: 'assistant', content: 'reply from assistant' },
        { role: 'user', content: 'latest reply & pixels from image' },
        { role: 'system', content: 'trailing system with reply' },
      ],
      signal: new AbortController().signal,
    })
    const body = f.bodies[0]!
    const sent = body['messages'] as Record<string, unknown>[]
    expect(sent[0]?.['content']).toBe('please reply early')
    expect(sent[1]?.['content']).toBe('reply from assistant')
    // 最后一个真正的 user 被打断；尾部 system 转成 user 后仍保留原样（对齐上游先打断再转角色）。
    expect(sent[2]?.['content']).toBe('latest rep\u2060ly & pixel\u2060s from image')
    expect(sent[3]).toEqual({ role: 'user', content: 'trailing system with reply' })
    // tool schema 完全不动
    expect(JSON.stringify(body['tools'])).toContain('"reply"')
  })

  it('breaks text blocks in multimodal content and leaves non-text blocks alone', () => {
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
    const { messages: out } = sanitizeMarvisLastUserFilter([{
      role: 'user',
      content: [{ type: 'text', text: 'reply' }, image],
    }])
    const blocks = out[0]?.['content'] as Record<string, unknown>[]
    expect(blocks[0]?.['text']).toBe('rep\u2060ly')
    expect(blocks[1]).toBe(image)
  })
})

describe('4100406 non-retryable 400 mapping', () => {
  const cases: { name: string; response: () => Response; httpLabel: string }[] = [
    {
      name: 'HTTP 403 JSON body',
      response: () => new Response(JSON.stringify({ code: 4100406, msg: '非法请求' }), { status: 403 }),
      httpLabel: 'HTTP 403',
    },
    {
      name: 'HTTP 200 SSE top-level code frame',
      response: () => new Response('data: {"code":4100406,"msg":"非法请求"}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      httpLabel: 'HTTP 200',
    },
    {
      name: 'HTTP 200 SSE error object frame',
      response: () => new Response('data: {"error":{"code":4100406,"message":"非法请求"}}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      httpLabel: 'HTTP 200',
    },
  ]

  for (const c of cases) {
    it(`${c.name} → 400 INVALID_REQUEST, diagnostic fields, no retry/no switch/no cooldown`, async () => {
      const f = captureFetch([c.response()])
      const adapter = new MarvisHostAdapter({
        account: async () => account,
        accounts: async () => [account, { ...account, openid: 'p'.repeat(32) }],
        firstLine: () => ({ mode: 'blocked', text: 'fallback' }),
      })
      const err = await (async () => {
        try {
          for await (const _chunk of adapter.stream({
            model: 'main-auto',
            system: 'sys',
            messages: [{ role: 'user', content: 'hi' }],
          } as never)) { void _chunk }
        } catch (e) {
          return e
        }
        throw new Error('expected failure')
      })()

      const llm = err as { code?: string; failure?: { status?: number }; cause?: MarvisError; message: string }
      expect(llm.code).toBe('INVALID_REQUEST')
      expect(llm.failure?.status).toBe(400)
      expect(llm.cause?.status).toBe(400)
      expect(llm.message).toContain(c.httpLabel)
      expect(llm.message).toContain('4100406')
      expect(llm.message).toContain('角色转换 system/developer→user 1 条')
      expect(llm.message).toContain('未命中 ply/lsf 打断')
      expect(llm.message).toMatch(/qimei36 状态：.*（长度 \d+）/)
      expect(llm.message).not.toContain('更普通的开场白')
      expect(llm.message).not.toMatch(/[0-9a-f]{36}/i) // 不泄露 qimei36 原值

      expect(f.bodies).toHaveLength(1) // 不重试、不切到第二个账号
      expect(marvisDeviceCooldownRemaining(account.guid)).toBe(0) // 不熔断设备

      // 紧随其后的正常请求立即可发出（无冷却残留）
      const direct = await marvisChat({
        account,
        model: 'main-auto',
        messages: [{ role: 'user', content: 'hi' }],
        signal: new AbortController().signal,
      }).catch((e: unknown) => e)
      expect(direct).toBeInstanceOf(Error) // fetch stub 已无响应会抛 unexpected extra fetch，证明未被本地冷却拦截
      expect(String((direct as Error).message)).toContain('unexpected extra fetch')
      expect(marvisLlmFailure(new MarvisError('x', 400, '4100406', 'invalid_request'))).toMatchObject({ code: 'INVALID_REQUEST' })
    })
  }

  it('reports filter-break hit count when triggered', async () => {
    captureFetch([new Response(JSON.stringify({ code: 4100406, msg: '非法请求' }), { status: 403 })])
    const error = await marvisChat({
      account,
      model: 'main-auto',
      messages: [{ role: 'user', content: 'please reply' }],
      signal: new AbortController().signal,
    }).catch((e: unknown) => e)
    expect((error as Error).message).toContain('已命中 ply/lsf 打断（1 处）')
  })
})
