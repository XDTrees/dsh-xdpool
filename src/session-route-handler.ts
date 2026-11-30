/**
 * `GET /plugins/dsh-xdpool/session?sessionId=<id>` —— 一个会话当前的归属。
 *
 * WHY IT IS ITS OWN ROUTE
 *
 * `POOL_USAGE_PATH` already reports per-channel and per-account totals, but it
 * cannot answer "what is THIS conversation running on": its records are filed
 * under a per-request `turnId`, and its window is a bounded ring that a busy
 * session flushes out long before the user asks. The composer chip needs the
 * opposite shape — one conversation, right now, cheap enough to poll whenever
 * the model changes.
 *
 * WHAT IT MAY NOT DO
 *
 * It never carries prompt text or message content, by construction rather than
 * by scrubbing: the book it reads only ever holds an id, a vendor, a model id
 * and an account label. GET only, trusted-origin only, like every other read on
 * this plugin's surface.
 *
 * @module dsh-xdpool/session-route-route
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { originTrusted, type TrustedHosts } from './origin-trust.ts'
import { POOL_SESSION_PIN_PATH, POOL_SESSION_ROUTE_PATH, type PoolWebSessionRoute } from './status-paths.ts'
import { normalizeSessionId, type SessionRouteBook } from './session-route.ts'

/** What the handler needs from the plugin. */
export interface SessionRouteOptions {
  /** The live book both shims write to. */
  book: () => SessionRouteBook | undefined
  /** The authorities this deployment serves, so a proxied UI can read — see `origin-trust.ts`. */
  trustedHosts?: (() => TrustedHosts) | undefined
}

/** Write one JSON answer. */
function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    // A poll that hits a cache answers the previous conversation's route, which
    // is worse than answering nothing: the chip would name an account the chat
    // on screen never used.
    'Cache-Control': 'no-store',
  })
  res.end(text)
}

/**
 * 一个 pin body 最大能有多大。
 *
 * `{accountId}` 是一个 id，几百字节封顶；这个限制比「读个 JSON」更重要的原因是
 * 这是一个会改变选号行为的写接口，不能让本机上的任意页面用几十 MB 的 body
 * 把路由线程耗在解析上。超限直接 413，不读完整条。
 */
const PIN_BODY_LIMIT = 1024

/**
 * 读 pin 的 JSON body，超长 / 非法一律返回 undefined。
 *
 * 与 channel-usage 那种宽容的 `readJson` 不同：这里必须能区分「没给 accountId」
 * 和「给了一个不认识的字段」，所以坏 body 不是空对象，而是明确的失败。
 */
async function readPinBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const declared = req.headers['content-length']
  if (typeof declared === 'string' && Number(declared) > PIN_BODY_LIMIT) return undefined
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    size += buffer.length
    if (size > PIN_BODY_LIMIT) return undefined
    chunks.push(buffer)
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

/** Register `GET /plugins/dsh-xdpool/session` and `POST /session/pin`. */
export function registerSessionRoute(ctx: Context, deps: SessionRouteOptions): void {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: POOL_SESSION_ROUTE_PATH,
    handler: (req: IncomingMessage, res: ServerResponse) => {
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
      if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })

      const requested = new URL(req.url ?? '/', 'http://localhost').searchParams.get('sessionId')
      const sessionId = normalizeSessionId(requested)
      if (sessionId === undefined) {
        return json(res, 400, { error: 'sessionId must be a non-empty id' })
      }
      /*
        书不存在（这个部署没装面板）与「会话还没发过请求」是两回事，但对外都只能是
        `known: false`：前者没有记录可读，后者读到的就是空。把区别写进响应会让浏览器
        那一半分支出一个它无法处理的分支 —— 两种情况角标都该显示「还没有调用」。
      */
      const book = deps.book()
      const route = book?.of(sessionId)
      // pin 是独立于「有没有被服务过」的用户选择：会话还没说过话（known:false）
      // 也可能已经固定了账号，所以两种回答都带上它，角标才能显示「已固定」。
      const pinnedAccountId = book?.pinned(sessionId)
      if (route === undefined) return json(res, 200, {
        sessionId,
        known: false,
        ...pinnedAccountId === undefined ? {} : { pinnedAccountId },
      } satisfies PoolWebSessionRoute)
      return json(res, 200, {
        sessionId,
        known: true,
        channel: route.channel,
        region: route.region,
        model: route.model,
        account: route.account,
        at: route.at,
        ...pinnedAccountId === undefined ? {} : { pinnedAccountId },
      } satisfies PoolWebSessionRoute)
    },
  }))
  // 指定账号是写操作，和上面的只读路由挂在不同的路径上：同一条 exact 路由里
  // 按方法分流会让 405 的语义和「不允许的方法」混在一起，分开挂也让「这条会
  // 改选号」在路由表上一眼可见。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: POOL_SESSION_PIN_PATH,
    handler: async (req: IncomingMessage, res: ServerResponse) => {
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
      if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { ok: false, error: 'origin-not-trusted' })

      const requested = new URL(req.url ?? '/', 'http://localhost').searchParams.get('sessionId')
      const sessionId = normalizeSessionId(requested)
      if (sessionId === undefined) {
        return json(res, 400, { ok: false, error: 'sessionId must be a non-empty id' })
      }
      const book = deps.book()
      if (book === undefined) {
        // 装了插件但没装面板的部署：pin 无处可存，明说失败，不要假装成功。
        return json(res, 503, { ok: false, sessionId, error: 'session route book unavailable' })
      }
      const body = await readPinBody(req)
      if (body === undefined) return json(res, 400, { ok: false, sessionId, error: 'invalid JSON body' })
      const raw = body['accountId']
      if (raw === null) {
        book.unpin(sessionId)
        return json(res, 200, { ok: true, sessionId, accountId: null })
      }
      const accountId = normalizeSessionId(raw)
      if (accountId === undefined) {
        return json(res, 400, { ok: false, sessionId, error: 'accountId must be a non-empty id or null' })
      }
      book.pin(sessionId, accountId)
      return json(res, 200, { ok: true, sessionId, accountId })
    },
  }))
}
