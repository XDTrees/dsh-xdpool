import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setMarvisBeaconLoaderForTesting } from '../src/marvis-protocol.ts'
import {
  MARVIS_FALLBACK_FIRST_LINE,
  normalizeFirstLineMode,
  normalizeFirstLineText,
  rewriteFirstLineInMessages,
} from '../src/marvis-upstream.ts'
import { marvisChat } from '../src/marvis-upstream.ts'

/**
 * 首行改写与 4100406 行为边界。
 *
 * 4100406 是上游网关对请求形状的拒绝（与首句是否含「身份词」无关），不做首行兜底重发。
 * 这里守三件事：显式 `always` 时改哪一行、改完之后长什么样、以及 `off`/`blocked` 不改写不重发。
 */

const account = {
  openid: 'o'.repeat(32),
  accessToken: 't',
  loginType: '1',
  guid: 'c'.repeat(32),
  expiresAt: 0,
}

const INVALID = JSON.stringify({ code: 4100406, msg: '非法请求' })
const RISK = JSON.stringify({ code: 4100404, msg: '请求被风控拦截' })
const SSE_OK = 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'

/**
 * 这些用例走的是真实聊天入口，头部里要带 uskey。注入假 SDK，让它们在 Linux CI 上也能跑
 * ——否则签名入口会因为「没有 Windows 组件」而先抛错，测不到首行改写本身。
 */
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
  vi.unstubAllGlobals()
})

/** 把每次 fetch 的请求记下来，用来断言重发次数与每次的内容。 */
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

describe('rewriting the first line', () => {
  it('replaces the first line of the FIRST system message and keeps the rest', () => {
    const messages = [
      { role: 'user', content: 'hi' },
      { role: 'system', content: 'You are an AI agent powered by DeepSeek Harness.\nSecond line stays.' },
      { role: 'system', content: 'another system message' },
    ]
    const { messages: next, changed } = rewriteFirstLineInMessages(messages, "You are Marvis, Tencent's AI assistant.")
    expect(changed).toBe(true)
    expect(next[1]?.content).toBe("You are Marvis, Tencent's AI assistant.\nSecond line stays.")
    // 只有第一条 system 动，后面的原样。
    expect(next[2]?.content).toBe('another system message')
    // 别的角色一个字节都没动。
    expect(next[0]?.content).toBe('hi')
  })

  it('handles a multimodal content array and leaves the image block where it was', () => {
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
    const messages = [{
      role: 'system',
      content: [
        { type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.\nkeep the tail' },
        image,
      ],
    }]
    const { messages: next, changed } = rewriteFirstLineInMessages(messages, 'You are Marvis.')
    expect(changed).toBe(true)
    const blocks = next[0]?.content as Record<string, unknown>[]
    expect((blocks[0] as { text: string }).text).toBe('You are Marvis.\nkeep the tail')
    // 顺序和内容都不动：图片块还排在第二位，引用也没换。
    expect(blocks[1]).toBe(image)
  })

  it('rewrites a developer message too, and reports "nothing changed" without one', () => {
    const developer = [{ role: 'developer', content: 'DeepSeek Harness rules.\ntail' }]
    expect(rewriteFirstLineInMessages(developer, 'X').messages[0]?.content).toBe('X\ntail')
    const none = [{ role: 'user', content: 'no system here' }]
    expect(rewriteFirstLineInMessages(none, 'X').changed).toBe(false)
  })

  it('falls back to the built-in line and folds newlines into one line', () => {
    expect(normalizeFirstLineText(undefined)).toBe(MARVIS_FALLBACK_FIRST_LINE)
    expect(normalizeFirstLineText('   ')).toBe(MARVIS_FALLBACK_FIRST_LINE)
    expect(normalizeFirstLineText('  hello\n  world  ')).toBe('hello world')
    // 不认识的模式一律当 off —— 绝不因为配置写坏而改别人的 prompt。
    expect(normalizeFirstLineMode('nonsense')).toBe('off')
    expect(normalizeFirstLineMode(undefined)).toBe('off')
    expect(normalizeFirstLineMode('always')).toBe('always')
  })
})

describe('4100406 no longer triggers first-line rewrite resend', () => {
  it('converts system to user on the wire and never resends on 4100406 even in blocked mode', async () => {
    const calls = recordFetch([
      new Response(INVALID, { status: 403 }),
      new Response(SSE_OK, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    ])

    const error = await marvisChat({
      account,
      model: 'main-auto',
      messages: [{ role: 'user', content: 'hi' }],
      system: 'You are an AI agent powered by DeepSeek Harness.\nbe brief',
      firstLine: { mode: 'blocked', text: "You are Marvis, Tencent's AI assistant." },
      signal: new AbortController().signal,
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    expect((error as { status?: number }).status).toBe(400)
    expect((error as { kind?: string }).kind).toBe('invalid_request')
    expect((error as Error).message).not.toContain('更普通的开场白')
    expect(calls).toHaveLength(1)
    const first = JSON.parse(calls[0]!.body) as { messages: { role: string; content: string }[] }
    expect(first.messages[0]).toEqual({
      role: 'user',
      content: 'You are an AI agent powered by DeepSeek Harness.\nbe brief',
    })
  })

  it('never retries 4100404 — a different first line cannot fix a rejected uskey', async () => {
    const calls = recordFetch([new Response(RISK, { status: 403 })])
    await expect(marvisChat({
      account,
      model: 'main-auto',
      messages: [{ role: 'user', content: 'hi' }],
      system: 'You are an AI agent powered by DeepSeek Harness.',
      firstLine: { mode: 'blocked', text: 'You are Marvis.' },
      signal: new AbortController().signal,
    })).rejects.toThrow(/4100404/u)
    expect(calls).toHaveLength(1)
  })

  it('sends no retry when the mode is off', async () => {
    const calls = recordFetch([new Response(INVALID, { status: 403 })])
    await expect(marvisChat({
      account,
      model: 'main-auto',
      messages: [{ role: 'user', content: 'hi' }],
      system: 'You are an AI agent powered by DeepSeek Harness.',
      firstLine: { mode: 'off', text: 'You are Marvis.' },
      signal: new AbortController().signal,
    })).rejects.toThrow(/4100406/u)
    expect(calls).toHaveLength(1)
  })

  it('still honors explicit legacy always rewrite on the first request, without resending', async () => {
    const calls = recordFetch([
      new Response(INVALID, { status: 403 }),
    ])
    await expect(marvisChat({
      account,
      model: 'main-auto',
      messages: [{ role: 'user', content: 'hi' }],
      system: 'You are an AI agent powered by DeepSeek Harness.\nbe brief',
      firstLine: { mode: 'always', text: 'You are Marvis, Tencent assistant.' },
      signal: new AbortController().signal,
    })).rejects.toThrow(/4100406/u)
    expect(calls).toHaveLength(1)
    const first = JSON.parse(calls[0]!.body) as { messages: { role: string; content: string }[] }
    expect(first.messages[0]?.role).toBe('user')
    expect(first.messages[0]?.content).toBe('You are Marvis, Tencent assistant.\nbe brief')
  })

  it('reports the unified 4100406 diagnostic without "change the sentence" advice in always mode', async () => {
    const calls = recordFetch([new Response(INVALID, { status: 403 })])
    const error = await marvisChat({
      account,
      model: 'main-auto',
      messages: [{ role: 'user', content: 'hi' }],
      system: 'You are an AI agent powered by DeepSeek Harness.\nbe brief',
      firstLine: { mode: 'always', text: "You are Marvis, Tencent's AI assistant." },
      signal: new AbortController().signal,
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    expect((error as { status?: number }).status).toBe(400)
    expect((error as { code?: string }).code).toBe('4100406')
    expect((error as { kind?: string }).kind).toBe('invalid_request')
    const message = (error as Error).message
    expect(message).toContain('4100406')
    expect(message).toContain('诊断：')
    expect(message).toContain('未自动重发')
    expect(message).toContain('未触发风控冷却')
    expect(message).not.toContain('换一句')
    expect(message).not.toContain('身份词')
    expect(message).not.toContain('不含任何 agent')
    expect(calls).toHaveLength(1)
  })
})
