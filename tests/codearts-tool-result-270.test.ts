// Extracted from tests/channel-pack-b4a-ts.test.ts (B4a) — tests the migrated vendored TS sources directly.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { CodeArtsAdapter } from '../vendor/channel-pack/src/llm-adapter.ts'
import { dropBlankWireMessages } from '../vendor/channel-pack/src/wire-sanitize.ts'

const root = join(import.meta.dirname, '..')

const srcDir = join(root, 'vendor', 'channel-pack', 'src')

const readSrc = (name: string): string => readFileSync(join(srcDir, name), 'utf8')

function stripCommentLines(code: string): string {
  return code
    .split('\n')
    .filter(line => !line.trim().startsWith('//') && !line.trim().startsWith('*') && !line.trim().startsWith('/*'))
    .join('\n')
}

const CA_CRED = {
  access_key_id: 'AK_TEST',
  secret_access_key: 'SK_TEST',
  security_token: 'ST_TEST',
  expires_at: new Date(Date.now() + 3600_000).toISOString(),
}

function imageBlock(id: string) {
  return { type: 'image', attachment: { id } }
}

function imageBridges() {
  const seen: string[] = []
  return {
    seen,
    readImage: async (ref: unknown) => {
      seen.push((ref as { id: string }).id)
      return { mediaType: 'image/png', data: Buffer.from([1, 2, 3]) }
    },
  }
}

/** 跑一次真实 CodeArtsAdapter.stream，返回请求体中的 messages 数组。 */

async function codeArtsWire(
  messages: Array<{ role: string; content: unknown; [k: string]: unknown }>,
  readImage?: (ref: unknown) => Promise<{ mediaType: string; data: Buffer }>,
): Promise<Array<Record<string, unknown>>> {
  const captured: Array<Record<string, unknown>> = []
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { messages: Array<Record<string, unknown>> }
    captured.push(...body.messages)
    return new Response(
      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"glm-5.2","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n' +
      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"glm-5.2","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )
  }) as unknown as typeof fetch

  const adapter = new CodeArtsAdapter({
    credentialRef: 'CODEARTS_TEST',
    resolveCredential: async () => CA_CRED,
    refresh: async () => {},
    fetchImpl,
    ...(readImage === undefined ? {} : { readImage }),
  } as never)

  for await (const _chunk of adapter.stream({ model: 'glm-5.2', messages } as unknown as GenerateOptions)) {
    // drain
  }
  return captured
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('#270 / B4-11 干净 TS llm-adapter 全链路 serializeMessages（直测 CodeArtsAdapter.stream）', () => {
  it('1. 配对 assistant tool-call 与 tool-result 产出规范 tool 消息', async () => {
    const wire = await codeArtsWire([
      { role: 'user', content: 'list the files' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'reading' },
          { type: 'tool-call', id: 'call-1', name: 'read_file', arguments: '{"path":"a.txt"}' },
        ],
      },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call-1', content: [{ type: 'text', text: 'file body' }] }] },
    ])
    expect(wire).toEqual([
      { role: 'user', content: 'list the files' },
      {
        role: 'assistant',
        content: 'reading',
        reasoning_content: '',
        tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }],
      },
      { role: 'tool', tool_call_id: 'call-1', content: 'file body' },
    ])
  })

  it('2. role:"tool" + source.callId 新格式经真实归一化序列化', async () => {
    const wire = await codeArtsWire([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call-9', name: 'run', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'call-9', source: { callId: 'call-9' }, content: 'ok' },
    ])
    expect(wire[2]).toEqual({ role: 'tool', tool_call_id: 'call-9', content: 'ok' })
  })

  it('3. 图片 user 轮与后续 tool result 共存，不走 id→URL 分支', async () => {
    const bridge = imageBridges()
    const wire = await codeArtsWire([
      { role: 'user', content: [{ type: 'text', text: 'identify' }, imageBlock('shot-1')] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call-2', name: 'describe', arguments: '{}' }] },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call-2', content: [{ type: 'text', text: 'a red square' }] }] },
    ], bridge.readImage)
    expect(bridge.seen).toEqual(['shot-1'])
    expect(wire).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'identify' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
        ],
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: '',
        tool_calls: [{ id: 'call-2', type: 'function', function: { name: 'describe', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call-2', content: 'a red square' },
    ])
  })

  it('4. 无图片映射的 tool result 回退纯文本字符串', async () => {
    const wire = await codeArtsWire([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call-3', name: 'exec', arguments: '{}' }] },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call-3', content: 'done' }] },
    ])
    expect(wire[2]).toEqual({ role: 'tool', tool_call_id: 'call-3', content: 'done' })
  })

  it('5. 空 tool result 替换为 "(no output)"', async () => {
    const wire = await codeArtsWire([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call-4', name: 'exec', arguments: '{}' }] },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call-4', content: [] }] },
    ])
    expect(wire[2]).toEqual({ role: 'tool', tool_call_id: 'call-4', content: '(no output)' })
  })

  it('6. 孤儿 tool result 被丢弃，不产孤儿 tool 消息也不产占位 user 消息', async () => {
    const wire = await codeArtsWire([
      { role: 'user', content: 'go' },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call-orphan', content: 'stale' }] },
    ])
    expect(wire).toEqual([{ role: 'user', content: 'go' }])
  })

  it('7. 无 readImage 时纯文本历史原样序列化', async () => {
    const wire = await codeArtsWire([
      { role: 'system', content: 'you are codearts' },
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: [{ type: 'text', text: 'an answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'follow ' }, { type: 'text', text: 'up' }] },
    ])
    expect(wire).toEqual([
      { role: 'system', content: 'you are codearts' },
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'an answer', reasoning_content: '' },
      { role: 'user', content: 'follow up' },
    ])
  })

  it('8. 多图附件内联为 data:image URL（#215 图片桥真实接线）', async () => {
    const bridge = imageBridges()
    const wire = await codeArtsWire([
      { role: 'user', content: [{ type: 'text', text: 'see' }, imageBlock('pic-a'), imageBlock('pic-b')] },
    ], bridge.readImage)
    expect(bridge.seen).toEqual(['pic-a', 'pic-b'])
    expect(JSON.parse(JSON.stringify(wire))).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'see' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
        ],
      },
    ])
  })

  it('9. 源码层钉死：工具结果循环不含 imageUrls / codeArtsContentParts', () => {
    const tsSource = readSrc('llm-adapter.ts')
    const source = stripCommentLines(tsSource)
    const start = source.indexOf('for (const result of toolResults)')
    const end = source.indexOf('return wire', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const toolLoop = source.slice(start, end)
    expect(toolLoop).toContain('role: \'tool\'')
    expect(toolLoop).not.toMatch(/\bimageUrls\b/u)
    expect(toolLoop).not.toMatch(/\bcodeArtsContentParts\b/u)
    expect(source).not.toMatch(/\bcodeArtsContentParts\b/u)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// 2. #73 dropBlankWireMessages 与 openai-compat 调用
// ────────────────────────────────────────────────────────────────────────────
