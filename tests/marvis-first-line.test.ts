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
 * 首行改写。
 *
 * 上游按「身份词」过滤 system 首行，被拦时答 `4100406 非法请求`；换首行重发才能过。
 * 这里守三件事：改哪一行、改完之后长什么样、以及什么时候**不**该重发。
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

describe('recovering from 4100406', () => {
  it('rewrites and resends ONCE, with a freshly signed identity', async () => {
    const calls = recordFetch([
      new Response(INVALID, { status: 403 }),
      new Response(SSE_OK, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    ])

    const result = await marvisChat({
      account,
      model: 'main-auto',
      messages: [{ role: 'user', content: 'hi' }],
      system: 'You are an AI agent powered by DeepSeek Harness.\nbe brief',
      firstLine: { mode: 'blocked', text: "You are Marvis, Tencent's AI assistant." },
      signal: new AbortController().signal,
    })

    expect(result.text).toBe('ok')
    expect(calls).toHaveLength(2)

    const first = JSON.parse(calls[0]!.body) as { messages: { content: string }[] }
    const second = JSON.parse(calls[1]!.body) as { messages: { content: string }[] }
    expect(first.messages[0]?.content).toContain('DeepSeek Harness')
    // 重发那次的首行已经换成兜底句，第二行原样保留。
    expect(second.messages[0]?.content).toBe("You are Marvis, Tencent's AI assistant.\nbe brief")

    // 换了首行就是换了请求：context 重建，uskey 与 requestid 都必须是新的。
    expect(calls[1]!.headers['Marvis-Response-ID']).not.toBe(calls[0]!.headers['Marvis-Response-ID'])
    expect(calls[1]!.headers['Ual-Access-MarvisExt']).not.toBe(calls[0]!.headers['Ual-Access-MarvisExt'])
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

  it('rewrites the first request in always mode, and does not resend the same text', async () => {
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
    // 第一次就已经是替换后的文本；再发一次同一句属于白打一次请求，所以只发一次。
    expect(calls).toHaveLength(1)
    const first = JSON.parse(calls[0]!.body) as { messages: { content: string }[] }
    expect(first.messages[0]?.content).toBe('You are Marvis, Tencent assistant.\nbe brief')
  })
})
