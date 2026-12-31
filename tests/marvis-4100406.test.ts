import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MarvisError,
  breakMarvisFilterText,
  convertMarvisSystemMessagesToUser,
  marvisChat,
  normalizeMarvisTools,
  sanitizeMarvisUserFilter,
} from '../src/marvis-upstream.ts'
import {
  marvisLlmFailure,
  MarvisHostAdapter,
  resetMarvisSchedulingStateForTest,
} from '../src/marvis-host-adapter.ts'
import { setMarvisBeaconLoaderForTesting, type MarvisAccount } from '../src/marvis-protocol.ts'
import { marvisDeviceCooldownRemaining, resetMarvisDeviceCooldownsForTest } from '../src/marvis-cooldown.ts'

/**
 * system/developer → user、转换后对所有 user 消息的幂等 ply/lsf 打断、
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
  it('matches case-insensitively, inside words and across zero-width, inserting U+2060 after first letter', () => {
    expect(breakMarvisFilterText('reply PLY Lsf').text).toBe('rep\u2060ly P\u2060LY L\u2060sf')
    expect(breakMarvisFilterText('p\u200Bl\u200Dy').text).toBe('p\u2060\u200Bl\u200Dy')
    expect(breakMarvisFilterText('pixels from').text).toBe('pixels from')
    expect(breakMarvisFilterText('hello world').text).toBe('hello world')
  })

  it('does not treat cross-word whitespace as ply/lsf (calls for / tools from / p l y)', () => {
    for (const sample of ['edit calls for changes', 'tools from here', 'p l y', 'l s f']) {
      const result = breakMarvisFilterText(sample)
      expect(result.breaks).toBe(0)
      expect(result.text).toBe(sample)
    }
  })

  it('leaves fenced code blocks, inline code and SDK underscore identifiers untouched', () => {
    const fenced = 'before reply\n```ts\nconst x = "reply lsf apply_patch"\n```\nafter reply'
    const fencedOut = breakMarvisFilterText(fenced)
    expect(fencedOut.breaks).toBe(2)
    expect(fencedOut.text).toBe('before rep\u2060ly\n```ts\nconst x = "reply lsf apply_patch"\n```\nafter rep\u2060ly')

    const inline = 'use `reply lsf apply_patch` then reply'
    const inlineOut = breakMarvisFilterText(inline)
    expect(inlineOut.breaks).toBe(1)
    expect(inlineOut.text).toBe('use `reply lsf apply_patch` then rep\u2060ly')

    const identifier = breakMarvisFilterText('apply_patch and apply_patch_x then reply')
    expect(identifier.breaks).toBe(1)
    expect(identifier.text).toBe('apply_patch and apply_patch_x then rep\u2060ly')
  })

  it('breakMarvisFilterText and sanitizeMarvisUserFilter are idempotent on repeated runs', () => {
    const samples = [
      'reply PLY Lsf',
      'p l y and p\u200Bl\u200Dy',
      'pixels from apply_patch',
      'already broken rep\u2060ly and l\u2060sf',
      'plain hello world',
    ]
    for (const sample of samples) {
      const first = breakMarvisFilterText(sample)
      const second = breakMarvisFilterText(first.text)
      expect(second.text).toBe(first.text)
      expect(second.breaks).toBe(0)
      expect(breakMarvisFilterText(second.text).text).toBe(second.text)
    }

    const converted = convertMarvisSystemMessagesToUser([
      { role: 'system', content: 'system reply and lsf' },
      { role: 'user', content: [{ type: 'text', text: 'pixels from' }] },
      { role: 'user', content: 'trailing reply' },
    ]).messages
    const once = sanitizeMarvisUserFilter(converted)
    const twice = sanitizeMarvisUserFilter(once.messages)
    expect(once.breaks).toBe(3)
    expect(twice.messages).toEqual(once.messages)
    expect(twice.breaks).toBe(0)
  })

  it('breaks ply/lsf in user + assistant/tool content + tool descriptions while leaving tool_calls and schema structure intact', async () => {
    const f = captureFetch([new Response(SSE_OK, { status: 200 })])
    const schema = {
      name: 'apply_patch',
      description: 'reply helper lsf pixels',
      parameters: {
        type: 'object',
        properties: { reply: { type: 'string' }, path: { type: 'string' } },
        required: ['path'],
      },
    }
    await marvisChat({
      account,
      model: 'main-auto',
      tools: [schema],
      messages: [
        { role: 'system', content: 'first sys reply and apply_patch' },
        { role: 'user', content: 'please reply early' },
        {
          role: 'assistant',
          content: 'reply from assistant with apply_patch and lsf',
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search_reply', arguments: '{"q":"lsf"}' } }],
        },
        { role: 'developer', content: 'dev note apply_patch' },
        { role: 'tool', tool_call_id: 'call_1', content: 'tool output with lsf and reply' },
        { role: 'user', content: 'latest reply & pixels from image' },
        { role: 'system', content: 'trailing system with reply' },
      ],
      signal: new AbortController().signal,
    })
    const body = f.bodies[0]!
    const sent = body['messages'] as Record<string, unknown>[]
    expect(sent.map((m) => m['role'])).toEqual(['user', 'user', 'assistant', 'user', 'tool', 'user', 'user'])
    expect(sent[0]).toEqual({ role: 'user', content: 'first sys rep\u2060ly and apply_patch' })
    expect(sent[1]).toEqual({ role: 'user', content: 'please rep\u2060ly early' })
    expect(sent[2]?.['role']).toBe('assistant')
    expect(sent[2]?.['content']).toBe('rep\u2060ly from assistant with apply_patch and l\u2060sf')
    expect(sent[2]?.['tool_calls']).toEqual([
      // 仅 arguments JSON 的字符串叶子值 lsf 被打断；id / function.name 与键名 q 字节级不变。
      { id: 'call_1', type: 'function', function: { name: 'search_reply', arguments: '{"q":"l\u2060sf"}' } },
    ])
    expect(sent[3]).toEqual({ role: 'user', content: 'dev note apply_patch' })
    expect(sent[4]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'tool output with l\u2060sf and rep\u2060ly' })
    expect(sent[5]).toEqual({ role: 'user', content: 'latest rep\u2060ly & pixels from image' })
    expect(sent[6]).toEqual({ role: 'user', content: 'trailing system with rep\u2060ly' })
    // tools 仅 description 被打断；name / properties 键名 / type / required 与规范化结果完全一致
    const expectedTools = normalizeMarvisTools([schema])!
    const sentTools = body['tools'] as Array<Record<string, unknown>>
    expect(sentTools).toHaveLength(1)
    expect(sentTools[0]!['function']).toEqual({
      ...(expectedTools[0]!['function'] as Record<string, unknown>),
      description: 'rep\u2060ly helper l\u2060sf pixels',
    })
    expect((sentTools[0]!['function'] as Record<string, unknown>)['name']).toBe('apply_patch')
  })

  it('covers historical user + leading system converted to user + trailing "hi" and reports exact diag.filterBreaks on 4100406', async () => {
    const f = captureFetch([new Response(JSON.stringify({ code: 4100406, msg: '非法请求' }), { status: 403 })])
    const error = await marvisChat({
      account,
      model: 'main-auto',
      messages: [
        { role: 'user', content: 'early reply and lsf here' },
        { role: 'system', content: 'first sys reply and apply_patch' },
        { role: 'user', content: 'pixels from there, lsf again' },
        { role: 'assistant', content: 'assistant reply with lsf' },
        { role: 'user', content: 'hi' },
      ],
      signal: new AbortController().signal,
    }).catch((e: unknown) => e as MarvisError)

    const err = error as MarvisError
    expect(err.status).toBe(400)
    expect(err.code).toBe('4100406')
    expect(err.kind).toBe('invalid_request')
    // diag.filterBreaks = 2（历史 user）+ 1（首条 system 转 user，apply_patch 受保护）+ 1（后续 user，pixels from 不再跨词命中）+ 2（assistant 自然语言 reply + lsf）+ 0（末尾 hi）= 6
    expect(err.message).toContain('角色转换 system/developer→user 1 条')
    expect(err.message).toContain('已命中 ply/lsf 打断（6 处）')
    expect(f.bodies).toHaveLength(1)

    const sent = f.bodies[0]?.['messages'] as Record<string, unknown>[]
    expect(sent.map((m) => m['role'])).toEqual(['user', 'user', 'user', 'assistant', 'user'])
    expect(sent[0]?.['content']).toBe('early rep\u2060ly and l\u2060sf here')
    expect(sent[1]?.['content']).toBe('first sys rep\u2060ly and apply_patch')
    expect(sent[2]?.['content']).toBe('pixels from there, l\u2060sf again')
    expect(sent[3]).toEqual({ role: 'assistant', content: 'assistant rep\u2060ly with l\u2060sf' })
    expect(sent[4]).toEqual({ role: 'user', content: 'hi' })
  })

  it('breaks text blocks in multimodal content across ALL user messages and leaves non-text blocks alone', () => {
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
    const { messages: out, breaks } = sanitizeMarvisUserFilter([
      { role: 'user', content: [{ type: 'text', text: 'reply' }, image] },
      { role: 'assistant', content: 'assistant reply untouched' },
      { role: 'user', content: [{ type: 'text', text: 'pixels from' }, { type: 'text', text: 'lsf' }] },
    ])
    expect(breaks).toBe(2)
    const firstBlocks = out[0]?.['content'] as Record<string, unknown>[]
    expect(firstBlocks[0]?.['text']).toBe('rep\u2060ly')
    expect(firstBlocks[1]).toBe(image)
    expect(out[1]?.['content']).toBe('assistant reply untouched')
    const lastBlocks = out[2]?.['content'] as Record<string, unknown>[]
    expect(lastBlocks[0]?.['text']).toBe('pixels from')
    expect(lastBlocks[1]?.['text']).toBe('l\u2060sf')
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
      expect(llm.message).toContain('systemChars：3；toolsCount：0')
      expect(llm.message).toContain('若新会话仍报 4100406 且 ply/lsf 诊断无明显异常，可能是当前账号被上游限制了多工具调用（tools ≥ 3）')
      expect(llm.message).toContain('建议尝试切换或更换其他账号')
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

  it('reports systemChars/toolsCount and warns when system exceeds 64,000 chars without truncating', async () => {
    const f = captureFetch([new Response(JSON.stringify({ code: 4100406, msg: '非法请求' }), { status: 403 })])
    const bigSystem = 'x'.repeat(64_001)
    const tool = { name: 'run_code', description: 'run code', parameters: { type: 'object', properties: {} } }
    const error = await marvisChat({
      account,
      model: 'main-auto',
      system: bigSystem,
      tools: [tool],
      messages: [{ role: 'user', content: 'hi' }],
      signal: new AbortController().signal,
    }).catch((e: unknown) => e)
    const message = (error as Error).message
    expect(message).toContain('systemChars：64001；toolsCount：1')
    expect(message).toContain('system 超过 64,000 字符')
    const sent = f.bodies[0]?.['messages'] as Record<string, unknown>[]
    expect((sent[0]?.['content'] as string).length).toBe(64_001)
  })
})
