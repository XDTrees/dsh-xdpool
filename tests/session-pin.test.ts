/**
 * 会话级强制指定账号：针对于「这个会话就用这个号」，不是建议。
 *
 * 分两半钉：
 *   - 账本这一半：pin / unpin / LRU / 只存 id 不存凭据；
 *   - 选号这一半：pin 的号可用时优先用它，不可用时回退普通选号（fail-open），
 *     并且账本里记的是实际用的那个号 —— 面板不能把被跳过的号当服务者。
 *   - API 这一半：只信本机 origin、body 大小限制、id 校验、null 取消。
 *
 * 选号那半用真实的 shim + 真实的池（假 auth 目录），因为「账号可用」的四道门
 * 和地区匹配都在池里；只测 SessionRouteBook 的用例抓不到接线断开的情况。
 */

import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkBuddyAccountPool } from '../src/accounts.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { createWorkBuddyShim } from '../src/shim.ts'
import { POOL_SESSION_PIN_PATH } from '../src/status-paths.ts'
import { registerSessionRoute } from '../src/session-route-handler.ts'
import { SESSION_ROUTE_LIMIT, SessionRouteBook } from '../src/session-route.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'

const shims: { close(): Promise<void> }[] = []

afterEach(async () => {
  while (shims.length > 0) await shims.pop()?.close()
})

/** An auth directory holding `count` distinct live accounts. */
async function fakeAuthDir(count: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wdpin-'))
  const auth = join(dir, 'auth')
  await mkdir(auth, { recursive: true })
  for (let i = 0; i < count; i += 1) {
    const document = {
      auth: {
        accessToken: `token-${i}`,
        refreshToken: `refresh-${i}`,
        expiresAt: Date.now() + 3_600_000,
        refreshExpiresAt: Date.now() + 30 * 24 * 3_600_000,
        domain: '',
      },
      account: { uid: `uid-${i}-${'0'.repeat(24)}`, uin: `10000000000${i}`, nickname: `Account${i}` },
    }
    await writeFile(join(auth, `workbuddy-desktop.${i}.info`), JSON.stringify(document), 'utf8')
  }
  return auth
}

/** Three SSE frames: an answer, a usage trailer, and the sentinel. */
function usageStream(): string {
  return 'data: {"choices":[{"delta":{"content":"早"}}]}\n\n'
    + 'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n'
    + 'data: [DONE]\n\n'
}

/** A pooled shim wired to `book`, with `count` accounts and a fixed upstream. */
async function shimWith(
  book: SessionRouteBook,
  count: number,
  fetchImpl: (url: unknown, init: RequestInit) => Promise<Response>,
): Promise<{ shim: { baseUrl(): string; token(): string }; pool: WorkBuddyAccountPool }> {
  const pool = new WorkBuddyAccountPool({ authDirs: [await fakeAuthDir(count)] })
  await pool.scan()
  const shim = createWorkBuddyShim({
    pool,
    client: new WorkBuddyUpstreamClient({ fetchImpl: fetchImpl as never }),
    catalog: new WorkBuddyCatalog(),
    region: 'cn',
    sessionRoutes: book,
  })
  shims.push(shim)
  await shim.ready
  return { shim, pool }
}

/** Ask the shim one pooled chat turn carrying a session header. */
async function ask(
  shim: { baseUrl(): string; token(): string },
  sessionId: string,
  model = 'hy4-preview',
): Promise<{ status: number }> {
  const response = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${shim.token()}`,
      'x-session-affinity': sessionId,
    },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  })
  await response.text()
  return { status: response.status }
}

describe('SessionRouteBook.pin / unpin / pinned', () => {
  it('pin 之后能读出来，unpin 之后回到 undefined', () => {
    const book = new SessionRouteBook()
    expect(book.pinned('s-1')).toBeUndefined()
    book.pin('s-1', 'acct-A')
    expect(book.pinned('s-1')).toBe('acct-A')
    book.unpin('s-1')
    expect(book.pinned('s-1')).toBeUndefined()
  })

  it('只存账号 id，不存凭据', () => {
    const book = new SessionRouteBook()
    book.pin('s-1', 'acct-A')
    // 存的是一个字符串，不是账号对象（更不可能是 token）。
    expect(typeof book.pinned('s-1')).toBe('string')
    expect([...book.list()]).toEqual([])
  })

  it('重复 pin 是覆盖并刷新 LRU 位置', () => {
    const book = new SessionRouteBook(2)
    book.pin('a', 'acct-A')
    book.pin('b', 'acct-B')
    book.pin('a', 'acct-C')
    book.pin('c', 'acct-D')
    // b 是最久没碰的，被挤掉；a 还留着且已改成新号。
    expect(book.pinned('b')).toBeUndefined()
    expect(book.pinned('a')).toBe('acct-C')
    expect(book.pinned('c')).toBe('acct-D')
  })

  it('pin 也遵守 SESSION_ROUTE_LIMIT', () => {
    const book = new SessionRouteBook()
    for (let i = 0; i <= SESSION_ROUTE_LIMIT; i += 1) book.pin(`s-${i}`, `acct-${i}`)
    // 数量只能在账本这一半体现（pinned 没有 list），用最老 / 最新两条判断。
    expect(book.pinned('s-0')).toBeUndefined()
    expect(book.pinned(`s-${SESSION_ROUTE_LIMIT}`)).toBe(`acct-${SESSION_ROUTE_LIMIT}`)
  })

  it('会话 id 与账号 id 都按 id 校验，坏值不进表', () => {
    const book = new SessionRouteBook()
    book.pin('  ', 'acct-A')
    book.pin('two words', 'acct-A')
    book.pin('s-1', 'two words')
    book.pin('s-2', '   ')
    expect(book.pinned('s-1')).toBeUndefined()
    expect(book.pinned('s-2')).toBeUndefined()
    // 两端空白照旧被去掉（和 normalizeSessionId 一致）。
    book.pin('  s-3  ', '  acct-C  ')
    expect(book.pinned('s-3')).toBe('acct-C')
  })

  it('unpin 未知会话、clear 清掉所有 pin 都不报错', () => {
    const book = new SessionRouteBook()
    book.pin('s-1', 'acct-A')
    book.unpin('never-seen')
    book.unpin('bad id')
    expect(book.pinned('s-1')).toBe('acct-A')
    book.clear()
    expect(book.pinned('s-1')).toBeUndefined()
  })
})

describe('选号优先与回退', () => {
  it('pin 的号可用时，所有轮次都用它', async () => {
    const book = new SessionRouteBook()
    const { shim, pool } = await shimWith(book, 3, async () => new Response(usageStream(), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }))
    const preferred = pool.list()[1] as { id: string; label: string }
    book.pin('forced', preferred.id)

    await ask(shim, 'forced')
    await ask(shim, 'forced')

    const route = book.of('forced')
    expect(route?.account).toBe(preferred.label)
  })

  it('没 pin 的会话不受影响（pin 只作用于指定会话）', async () => {
    const book = new SessionRouteBook()
    const { shim, pool } = await shimWith(book, 3, async () => new Response(usageStream(), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }))
    const preferred = pool.list()[1] as { id: string; label: string }
    book.pin('forced', preferred.id)

    await ask(shim, 'forced')
    await ask(shim, 'other')

    expect(book.of('other')?.account).not.toBe(preferred.label)
  })

  it('pin 的号被关掉时回退普通选号，不卡死', async () => {
    const book = new SessionRouteBook()
    const { shim, pool } = await shimWith(book, 2, async () => new Response(usageStream(), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }))
    const disabled = pool.list()[0] as { id: string; label: string }
    pool.applyConfig({ disabledAccountIds: [disabled.id] })
    book.pin('fallback', disabled.id)

    const { status } = await ask(shim, 'fallback')
    expect(status).toBe(200)
    // 记录的是真正答话的那个号，不是被跳过的 pin。
    expect(book.of('fallback')?.account).not.toBe(disabled.label)
  })

  it('pin 的号不存在时回退普通选号', async () => {
    const book = new SessionRouteBook()
    const { shim } = await shimWith(book, 2, async () => new Response(usageStream(), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }))
    book.pin('gone', 'acct-not-in-pool')

    const { status } = await ask(shim, 'gone')
    expect(status).toBe(200)
    expect(book.of('gone')?.account).not.toBe('')
  })

  it('pin 的号在这个模型上冷却时回退普通选号', async () => {
    const book = new SessionRouteBook()
    const { shim, pool } = await shimWith(book, 2, async () => new Response(usageStream(), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }))
    const cooling = pool.list()[0] as { id: string; label: string }
    pool.penalize(cooling.id, Date.now() + 10 * 60_000, 'hy4-preview')
    book.pin('cooling', cooling.id)

    const { status } = await ask(shim, 'cooling')
    expect(status).toBe(200)
    expect(book.of('cooling')?.account).not.toBe(cooling.label)
  })

  it('没有 sessionId 的请求照旧工作', async () => {
    const book = new SessionRouteBook()
    book.pin('someone', 'acct-A')
    const { shim } = await shimWith(book, 2, async () => new Response(usageStream(), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }))
    const response = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shim.token()}` },
      body: JSON.stringify({ model: 'hy4-preview', messages: [{ role: 'user', content: 'hi' }] }),
    })
    await response.text()
    expect(response.status).toBe(200)
    expect(book.size()).toBe(0)
  })
})

interface Captured {
  kind?: string
  path: string
  handler: (req: unknown, res: unknown) => Promise<void> | void
}

/** A fake cordis context that captures every registered route by path. */
function fakeCtx(): {
  ctx: never
  routes: Map<string, Captured>
  effects: number
} {
  const routes = new Map<string, Captured>()
  let effects = 0
  const ctx = {
    effect(fn: () => unknown) { effects += 1; return fn() },
    webServer: {
      register(route: Captured) { routes.set(route.path, route); return () => {} },
    },
  }
  return {
    ctx: ctx as never,
    routes,
    get effects() { return effects },
  } as unknown as { ctx: never; routes: Map<string, Captured>; effects: number }
}

/** One HTTP exchange against the pin route. */
async function callPin(
  captured: Captured,
  options: {
    method?: string
    sessionId?: string
    origin?: string
    body?: string
    headers?: Record<string, string>
  } = {},
): Promise<{ status: number; body: Record<string, unknown>; cacheControl: string }> {
  const query = options.sessionId === undefined ? '' : `?sessionId=${encodeURIComponent(options.sessionId)}`
  const req = {
    method: options.method ?? 'POST',
    url: `${POOL_SESSION_PIN_PATH}${query}`,
    headers: {
      ...options.origin === undefined ? {} : { origin: options.origin },
      ...options.headers ?? {},
      host: '127.0.0.1:3080',
    },
    async *[Symbol.asyncIterator]() {
      if (options.body !== undefined) yield Buffer.from(options.body)
    },
  }
  let status = 0
  let text = ''
  let cacheControl = ''
  const res = {
    writeHead(code: number, headers?: Record<string, string>) {
      status = code
      cacheControl = headers?.['Cache-Control'] ?? ''
      return this
    },
    end(chunk?: string) { if (typeof chunk === 'string') text = chunk },
  }
  await captured.handler(req, res)
  let body: Record<string, unknown> = {}
  try {
    body = JSON.parse(text) as Record<string, unknown>
  } catch {
    body = {}
  }
  return { status, body, cacheControl }
}

describe('POST /session/pin', () => {
  function setup(): { handle: ReturnType<typeof fakeCtx>; book: SessionRouteBook } {
    const handle = fakeCtx()
    const book = new SessionRouteBook()
    registerSessionRoute(handle.ctx, { book: () => book })
    return { handle, book }
  }

  it('挂在 context effect 上，和只读路由一起注册在各自路径', () => {
    const handle = fakeCtx()
    registerSessionRoute(handle.ctx, { book: () => new SessionRouteBook() })
    expect(handle.effects).toBe(2)
    expect(handle.routes.has('/plugins/dsh-xdpool/session')).toBe(true)
    expect(handle.routes.has(POOL_SESSION_PIN_PATH)).toBe(true)
  })

  it('指定账号返回 ok:true 并回显 id', async () => {
    const { handle, book } = setup()
    const answer = await callPin(handle.routes.get(POOL_SESSION_PIN_PATH) as Captured, {
      sessionId: 's-1',
      body: JSON.stringify({ accountId: 'acct-A' }),
    })
    expect(answer.status).toBe(200)
    expect(answer.body).toEqual({ ok: true, sessionId: 's-1', accountId: 'acct-A' })
    expect(book.pinned('s-1')).toBe('acct-A')
    expect(answer.cacheControl).toBe('no-store')
  })

  it('accountId 为 null 是取消', async () => {
    const { handle, book } = setup()
    const pin = handle.routes.get(POOL_SESSION_PIN_PATH) as Captured
    book.pin('s-1', 'acct-A')
    const answer = await callPin(pin, { sessionId: 's-1', body: JSON.stringify({ accountId: null }) })
    expect(answer.status).toBe(200)
    expect(answer.body).toEqual({ ok: true, sessionId: 's-1', accountId: null })
    expect(book.pinned('s-1')).toBeUndefined()
  })

  it('缺 sessionId 或不像 id 的都 400', async () => {
    const { handle } = setup()
    const pin = handle.routes.get(POOL_SESSION_PIN_PATH) as Captured
    for (const sessionId of [undefined, '', 'two words', 'x'.repeat(201)]) {
      const answer = await callPin(pin, { sessionId, body: JSON.stringify({ accountId: 'acct-A' }) })
      expect(answer.status).toBe(400)
      expect(answer.body['ok']).toBe(false)
    }
  })

  it('accountId 必须是 id 或 null，别的类型 400', async () => {
    const { handle } = setup()
    const pin = handle.routes.get(POOL_SESSION_PIN_PATH) as Captured
    for (const body of [
      JSON.stringify({ accountId: 42 }),
      JSON.stringify({ accountId: 'two words' }),
      JSON.stringify({}),
      'not json',
    ]) {
      const answer = await callPin(pin, { sessionId: 's-1', body })
      expect(answer.status).toBe(400)
      expect(answer.body['ok']).toBe(false)
    }
  })

  it('body 超过上限 400，不读完', async () => {
    const { handle } = setup()
    const pin = handle.routes.get(POOL_SESSION_PIN_PATH) as Captured
    const answer = await callPin(pin, {
      sessionId: 's-1',
      body: JSON.stringify({ accountId: 'a'.repeat(2000) }),
    })
    expect(answer.status).toBe(400)
    expect(answer.body['ok']).toBe(false)
  })

  it('外站 origin 拒绝，本机 origin 放行', async () => {
    const { handle, book } = setup()
    const pin = handle.routes.get(POOL_SESSION_PIN_PATH) as Captured
    const bad = await callPin(pin, {
      sessionId: 's-1',
      origin: 'https://evil.example',
      body: JSON.stringify({ accountId: 'acct-A' }),
    })
    expect(bad.status).toBe(403)
    expect(book.pinned('s-1')).toBeUndefined()
    const good = await callPin(pin, {
      sessionId: 's-1',
      origin: 'http://127.0.0.1:3080',
      body: JSON.stringify({ accountId: 'acct-A' }),
    })
    expect(good.status).toBe(200)
    expect(book.pinned('s-1')).toBe('acct-A')
  })

  it('只有 POST：GET 一律 405', async () => {
    const { handle } = setup()
    const pin = handle.routes.get(POOL_SESSION_PIN_PATH) as Captured
    const answer = await callPin(pin, { method: 'GET', sessionId: 's-1' })
    expect(answer.status).toBe(405)
    expect(answer.body['ok']).toBe(false)
  })

  it('书还没建好时 503，不假装成功', async () => {
    const handle = fakeCtx()
    registerSessionRoute(handle.ctx, { book: () => undefined })
    const answer = await callPin(handle.routes.get(POOL_SESSION_PIN_PATH) as Captured, {
      sessionId: 's-1',
      body: JSON.stringify({ accountId: 'acct-A' }),
    })
    expect(answer.status).toBe(503)
    expect(answer.body['ok']).toBe(false)
  })
})
