/**
 * Targeted SSE framing / forwarding regression tests.
 *
 * Four classes of bug live here:
 *  1. `readSseHead` emitting an unfinished tail from chunk #1 as a complete
 *     payload and then emitting the finished frame a second time.
 *  2. `extractSsePayloads` / `drainSsePayloads` splitting multi-line `data:`
 *     fields by newline instead of joining them with `\n` on the blank-line
 *     event boundary, and losing `event: error` on the forwarding chain.
 *  3. `serveSuccessfulStream` flushing an unterminated half `data:` line when
 *     upstream breaks and then appending `data: [DONE]\n\n` onto the bad frame.
 */
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkBuddyAccountPool } from '../src/accounts.ts'
import { WorkBuddyCatalog, type WorkBuddyModelInfo } from '../src/catalog.ts'
import {
  AggregateCatalog,
  extractSseEvents,
  extractSsePayloads,
  forwardAggregateStreamed,
  readSseHead,
  resolveAggregateProvider,
} from '../src/aggregate.ts'
import { drainSsePayloads } from '../src/non-streaming.ts'
import { createWorkBuddyShim } from '../src/shim.ts'
import { UsageRecorder } from '../src/stats.ts'
import type { AggregateStore } from '../src/store.ts'
import { WorkBuddyUpstreamClient, type WorkBuddyRegion } from '../src/upstream.ts'

const closers: { close(): Promise<void> }[] = []
const servers: Server[] = []

afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.close()
  while (servers.length > 0) {
    const server = servers.pop()
    if (server !== undefined) await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
}

/** A ReadableStream whose `pull` steps run one by one, guaranteeing order before error/close. */
function steppedStream(steps: ((controller: ReadableStreamDefaultController<Uint8Array>) => void)[]): ReadableStream<Uint8Array> {
  let index = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const step = steps[index]
      index += 1
      if (step === undefined) {
        controller.close()
        return
      }
      step(controller)
    },
  })
}

async function listen(handler: (body: string, res: import('node:http').ServerResponse) => void): Promise<number> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk as Buffer))
    req.on('end', () => handler(Buffer.concat(chunks).toString('utf8'), res))
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('server not listening')
  return address.port
}

describe('Bug 1: readSseHead never emits an unterminated half data: line from chunk #1', () => {
  it('keeps a first chunk cut inside JSON in pending until the blank-line boundary, with no duplicate', async () => {
    const c1 = 'data: {"choices":[{"delta":{"content":"hel'
    // First chunk alone must yield ZERO complete events — it has no event boundary.
    expect(extractSsePayloads(c1)).toEqual([])

    const head = await readSseHead(
      streamOf(
        c1,
        'lo"}}]}\r\n',
        // Boundary blank line arrives in the NEXT chunk: still not emitted early.
        '\r\ndata: {"choices":[{"delta":{"content":"wor',
        'ld"}}]}\n\ndata: [DONE]\n\n',
      ),
      new AbortController().signal,
      5_000,
    )
    expect(head.shape).toBe('sse')
    if (head.shape !== 'sse') return
    expect(head.payloads).toHaveLength(2)
    expect(head.payloads.map(p => (JSON.parse(p) as { choices: { delta: { content: string } }[] }).choices[0]?.delta.content))
      .toEqual(['hello', 'world'])
    expect(head.sawDone).toBe(true)
    // Nothing was left half-parsed in the dispatch buffer after `[DONE]`.
    expect(head.pendingTail).toBe('')
  })

  it('handles a CRLF split across chunks without turning one boundary into two', async () => {
    const head = await readSseHead(
      streamOf(
        'data: {"n":1}\r',
        '\n\r',
        '\ndata: {"n":2}\r\rdata: [DONE]\r\r',
      ),
      new AbortController().signal,
      5_000,
    )
    expect(head.shape).toBe('sse')
    if (!('payloads' in head)) return
    expect(head.payloads).toEqual(['{"n":1}', '{"n":2}'])
    expect(head.sawDone).toBe(true)
  })
})

describe('Bug 2: multi-line data: merging, CR/LF/CRLF & comments, and event: error semantics', () => {
  it('extractSsePayloads and drainSsePayloads merge multi-line data: with \\n on blank line and skip comments', () => {
    const raw =
      ': heartbeat comment\r\n\r\n'
      + 'data: first\r\ndata: second\r\ndata: third\r\n\r\n'
      + ': interleaved\rdata: alpha\ndata: beta\r\r'
      + 'data: [DONE]\r\n\r\n'

    // Aggregate helper returns data payloads only, without [DONE].
    expect(extractSsePayloads(raw)).toEqual([
      'first\nsecond\nthird',
      'alpha\nbeta',
    ])
    // Incomplete frame without blank line is never emitted by extractSsePayloads.
    expect(extractSsePayloads('data: {"a":\ndata: 1}')).toEqual([])
    expect(extractSsePayloads('data: {"a":\ndata: 1}\n\n')).toEqual(['{"a":\n1}'])

    // Non-streaming Buffer drain across chunk cuts keeps `rest` until complete frame.
    const encoder = new TextEncoder()
    let buf = Buffer.alloc(0)
    const seen: string[] = []
    for (let i = 0; i < raw.length; i += 3) {
      buf = Buffer.concat([buf, Buffer.from(encoder.encode(raw.slice(i, i + 3)))])
      const drained = drainSsePayloads(buf)
      buf = drained.rest
      seen.push(...drained.payloads)
    }
    const last = drainSsePayloads(Buffer.concat([buf, Buffer.from('')]))
    expect(last.rest.length).toBe(0)
    expect(seen).toEqual(['first\nsecond\nthird', 'alpha\nbeta', '[DONE]'])
  })

  it('readSseHead merges multi-line data: across chunk cuts and carries event: names', async () => {
    const raw = 'data: {"part":\n' + 'data: "ok"}\n\n' + 'event: update\ndata: a\ndata: b\n\n' + 'data: [DONE]\n\n'
    const cuts: string[] = []
    for (let i = 0; i < raw.length; i += 5) cuts.push(raw.slice(i, i + 5))
    const head = await readSseHead(streamOf(...cuts), new AbortController().signal, 5_000)
    expect(head.shape).toBe('sse')
    if (head.shape !== 'sse') return
    expect(head.events).toEqual([
      { event: 'message', data: '{"part":\n"ok"}' },
      { event: 'update', data: 'a\nb' },
    ])
    expect(head.payloads).toEqual(['{"part":\n"ok"}', 'a\nb'])
  })

  it('preserves event: error through forwardAggregateStreamed onData', async () => {
    const errData = JSON.stringify({ type: 'error', error: { message: 'upstream overloaded' } })
    const port = await listen((_body, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(`data: {"choices":[{"delta":{"content":"before"}}]}\n\nevent: error\ndata: ${errData}\n\n`)
    })
    const store: AggregateStore = {
      version: 1,
      enabled: true,
      providers: { agnes: { apiKey: 'sk-test-key', baseUrl: `http://127.0.0.1:${port}/v1`, enabled: true } },
    }
    const resolved = resolveAggregateProvider(store, 'agnes')
    const seen: { data: string; eventName: string | undefined }[] = []
    await forwardAggregateStreamed(resolved, 'agnes-2.0-flash', { messages: [{ role: 'user', content: 'hi' }] }, {
      onData: (payload, eventName) => seen.push({ data: payload, eventName }),
    })
    expect(seen).toEqual([
      { data: '{"choices":[{"delta":{"content":"before"}}]}', eventName: undefined },
      { data: errData, eventName: 'error' },
    ])
  })

  it('writes event: error (with event name intact) and valid multi-line data: through the shim aggregate lane', async () => {
    const errData = JSON.stringify({ type: 'error', error: { message: 'quota exhausted' } })
    const port = await listen((_body, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: line-one\ndata: line-two\n\n')
      res.end(`event: error\ndata: ${errData}\n\ndata: [DONE]\n\n`)
    })
    const store: AggregateStore = {
      version: 1,
      enabled: true,
      providers: { agnes: { apiKey: 'sk-test-key', baseUrl: `http://127.0.0.1:${port}/v1`, enabled: true } },
    }
    const catalog = new AggregateCatalog(() => store)
    await catalog.refresh()

    const ONE_MODEL: WorkBuddyModelInfo = {
      id: 'hy3',
      name: 'HY3',
      contextWindow: 192_000,
      maxOutputTokens: 8_192,
      supportsImages: false,
    }
    const poolCatalog = {
      visible: () => [ONE_MODEL],
      current: () => [ONE_MODEL],
      find: (id: string) => (id === ONE_MODEL.id ? ONE_MODEL : undefined),
      onChange: () => () => {},
    } as unknown as WorkBuddyCatalog
    const pool = {
      list: () => [],
      acquire: async () => undefined,
      unavailableReason: () => ({ total: 0, cooling: 0, disabled: 0, reason: 'empty' }),
      noteServed: () => {},
    } as unknown as WorkBuddyAccountPool
    const shim = createWorkBuddyShim({
      pool,
      client: { prepareChatBody: (raw: string) => raw, prepareChatBodyFor: (raw: string) => raw } as unknown as WorkBuddyUpstreamClient,
      catalog: poolCatalog,
      region: 'cn' as WorkBuddyRegion,
      aggregate: { catalog, readStore: () => store },
    })
    closers.push(shim)
    await shim.ready

    const response = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shim.token()}` },
      body: JSON.stringify({ model: 'agnes/agnes-2.0-flash', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(response.status).toBe(200)
    const text = await response.text()

    // `event: error` arrives WITH its event name — not flattened to a plain `data:` chunk.
    expect(text).toMatch(/event: error\r?\ndata: /)
    const decoded = extractSseEvents(text)
    expect(decoded).toContainEqual({ event: 'error', data: errData })
    // Multi-line data survived the re-serialization as ONE event's data (`line-one\nline-two`),
    // with no stray bare `line-two` line missing its `data:` prefix.
    expect(decoded.some(ev => ev.data === 'line-one\nline-two')).toBe(true)
    expect(text).not.toContain('\nline-two\n\n')
    expect(text).toContain('data: [DONE]\n\n')
  })
})

describe('Bug 3: serveSuccessfulStream never flushes a half line + data: [DONE] on broken upstream', () => {
  const FIRST_FRAME =
    'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"hy3","choices":[{"index":0,"delta":{"content":"first"},"finish_reason":null}]}\n\n'

  async function poolShimWithStream(bodyStream: ReadableStream<Uint8Array>): Promise<{ baseUrl(): string; token(): string; usageRecorder: UsageRecorder }> {
    const dir = await mkdtemp(join(tmpdir(), 'wbsse-'))
    const auth = join(dir, 'auth')
    await mkdir(auth, { recursive: true })
    await writeFile(join(auth, 'workbuddy-desktop.0.info'), JSON.stringify({
      auth: {
        accessToken: 'token-0',
        refreshToken: 'refresh-0',
        expiresAt: Date.now() + 3_600_000,
        refreshExpiresAt: Date.now() + 30 * 24 * 3_600_000,
        domain: '',
      },
      account: { uid: `uid-0-${'0'.repeat(24)}`, uin: '100000000000', nickname: 'Account0' },
    }), 'utf8')
    const pool = new WorkBuddyAccountPool({ authDirs: [auth] })
    await pool.scan()
    const fetchImpl = async (): Promise<Response> => new Response(bodyStream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })
    const usageRecorder = new UsageRecorder()
    const shim = createWorkBuddyShim({
      pool,
      client: new WorkBuddyUpstreamClient({ fetchImpl: fetchImpl as never }),
      catalog: new WorkBuddyCatalog(),
      region: 'cn',
      usageRecorder,
    })
    closers.push(shim)
    await shim.ready
    return Object.assign(shim, { usageRecorder })
  }

  async function readPoolStream(shim: { baseUrl(): string; token(): string }): Promise<string> {
    const response = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shim.token()}` },
      body: JSON.stringify({ model: 'hy4-preview', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    })
    expect(response.status).toBe(200)
    return response.text()
  }

  it('does not append data: [DONE] after a half line when upstream errors mid-line', async () => {
    const encoder = new TextEncoder()
    const half = 'data: {"id":"c1","choices":[{"delta":{"content":"SECOND_HALF'
    const shim = await poolShimWithStream(steppedStream([
      c => c.enqueue(encoder.encode(FIRST_FRAME)),
      c => c.enqueue(encoder.encode(half)),
      c => c.error(new Error('simulated upstream connection reset')),
    ]))
    const text = await readPoolStream(shim)
    expect(text).toBe(FIRST_FRAME)
    expect(text).not.toContain('SECOND_HALF')
    expect(text).not.toContain('[DONE]')
  })

  it('does not flush an unterminated trailing half line on clean EOF without [DONE]', async () => {
    const encoder = new TextEncoder()
    const half = 'data: {"partial":"no-closing-line-or-blank'
    const shim = await poolShimWithStream(steppedStream([
      c => c.enqueue(encoder.encode(FIRST_FRAME)),
      c => c.enqueue(encoder.encode(half)),
      c => c.close(),
    ]))
    const text = await readPoolStream(shim)
    expect(text).toBe(FIRST_FRAME)
    expect(text).not.toContain('no-closing-line-or-blank')
    expect(text).not.toContain('[DONE]')
  })

  it('still forwards complete [DONE] normally when upstream finishes cleanly', async () => {
    const shim = await poolShimWithStream(streamOf(FIRST_FRAME, 'data: [DONE]\n\n'))
    const text = await readPoolStream(shim)
    expect(text).toBe(`${FIRST_FRAME}data: [DONE]\n\n`)
  })

  it('P0 #3 records ok:true on clean EOF without [DONE] when a non-null finish_reason terminal frame arrived', async () => {
    const terminal =
      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"hy3","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
    const shim = await poolShimWithStream(streamOf(FIRST_FRAME, terminal))
    const text = await readPoolStream(shim)
    expect(text).toBe(`${FIRST_FRAME}${terminal}`)
    expect(text).not.toContain('[DONE]')
    const entries = shim.usageRecorder.summary().entries
    expect(entries).toHaveLength(1)
    expect(entries[0]!.ok).toBe(true)
  })

  it('P0 #3 records ok:true on clean EOF with message_stop and NEVER appends OpenAI [DONE]', async () => {
    const content = 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n'
    const messageStop = 'event: message_stop\ndata: {"type":"message_stop"}\n\n'
    const shim = await poolShimWithStream(streamOf(content, messageStop))
    const text = await readPoolStream(shim)
    expect(text).toBe(`${content}${messageStop}`)
    expect(text).not.toContain('[DONE]')
    const entries = shim.usageRecorder.summary().entries
    expect(entries).toHaveLength(1)
    expect(entries[0]!.ok).toBe(true)
  })

  it('P0 #3 records ok:false on unterminated half-line EOF without appending data: or [DONE]', async () => {
    const half = 'data: {"id":"c1","choices":[{"delta":{"content":"CUT_MID_JSON'
    const shim = await poolShimWithStream(streamOf(FIRST_FRAME, half))
    const text = await readPoolStream(shim)
    expect(text).toBe(FIRST_FRAME)
    expect(text).not.toContain('CUT_MID_JSON')
    expect(text).not.toContain('[DONE]')
    const entries = shim.usageRecorder.summary().entries
    expect(entries).toHaveLength(1)
    expect(entries[0]!.ok).toBe(false)
  })

  it('P0 #3 records ok:false on clean EOF when neither [DONE] nor any terminal frame arrived', async () => {
    const shim = await poolShimWithStream(streamOf(FIRST_FRAME))
    const text = await readPoolStream(shim)
    expect(text).toBe(FIRST_FRAME)
    expect(text).not.toContain('[DONE]')
    const entries = shim.usageRecorder.summary().entries
    expect(entries).toHaveLength(1)
    expect(entries[0]!.ok).toBe(false)
  })
})
