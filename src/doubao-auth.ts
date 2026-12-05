/**
 * Doubao sign-in, done the way the reference implementation does it.
 *
 * WHAT WAS WRONG BEFORE
 *
 * An earlier attempt called Doubao's `chat/completion` with a hand-built body and the user's
 * own browser cookies, and was answered `710020202 common invalid param` for every shape it
 * tried. That failure looked like a payload problem and was actually three missing REQUEST
 * DETAILS, each of which silently turns a working session into a refusal:
 *
 *   1. `User-Agent` must end with `SamanthaDoubao/<version>` — the desktop client identifies
 *      itself that way, and the upstream checks it.
 *   2. `Referer` must be `chrome://doubao-chat/`, NOT an https URL. A web referer marks the
 *      caller as a browser rather than the app.
 *   3. `sec-ch-ua` must carry the client's real brand string.
 *
 * Get any of them wrong and the answer is `710022004 rate limited`, which reads as throttling
 * and is not — the request was never accepted in the first place.
 *
 * No `a_bogus` signature is needed. Measured against the live service: a request whose
 * signature is deliberately corrupted still answers 200, because only the cookie matters for
 * the endpoints used here.
 *
 * HOW THE SESSION IS OBTAINED
 *
 * Doubao's own QR entrance is closed (`2035 非法请求`), so there is no scan endpoint to call.
 * What works is a real Chromium window driven over the DevTools protocol: the user scans or
 * enters a phone code at their own pace, and `Storage.getCookies` — which is BROWSER-scoped,
 * so one call returns every cookie without attaching to a page that may still be redirecting
 * — harvests the jar. The dedicated profile persists, so the second visit usually needs no
 * scan at all.
 *
 * @module dsh-xdpool/doubao-auth
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chromiumCandidates, defaultBrowser } from './default-browser.ts'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The cookies a usable session needs. `sid_guard` is preferred but not required. */
const REQUIRED = ['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt'] as const

/** Domains whose cookies belong to Doubao; the passport jar spans several. */
const DOUBAO_DOMAIN = /(^|\.)(doubao|bytedance|zijieapi)\.com$/iu

/** The page that mints the jar. */
export const DOUBAO_LOGIN_URL = 'https://www.doubao.com/chat/'

/**
 * The passport document that answers "is this session still alive".
 *
 * The same endpoint the card already calls to label the account, so a `live` verdict costs no
 * new server contract — and the card's own label and this check can never disagree about which
 * jar they are talking about.
 */
const PASSPORT_ACCOUNT_URL = 'https://www.doubao.com/passport/account/info/v2/'

/**
 * Where a sign-in slot keeps its Chromium profile.
 *
 * Slot 0 is the directory this plugin has always used, deliberately: an installation that is
 * already signed in holds a live jar in it, and moving the path would present as "signed out"
 * to every existing user. Later slots get their own directory, which is the whole point —
 * two accounts in one profile cannot both stay signed in.
 */
export function browserProfileDir(slot = 0): string {
  const root = join(homedir(), '.dsh', 'doubao-browser-profile')
  return slot <= 0 ? root : `${root}-${String(slot)}`
}

/**
 * The port a sign-in slot listens on.
 *
 * Unusual enough to avoid a real session, and spaced one number apart so two sign-ins can be
 * open at once: a single fixed port made the second window fail to start, which read as
 * "port occupied" rather than "you already have a sign-in open".
 */
const DEBUG_PORT_BASE = 9333

/** The DevTools port belonging to one slot. */
export function debugPortOf(slot: number): number {
  return DEBUG_PORT_BASE + Math.max(0, Math.trunc(slot))
}

/** The slot whose window this process started, per slot, so a read knows what to harvest. */
const started = new Map<number, ChildProcess>()

/**
 * Browsers this can drive, and where they actually live.
 *
 * EVERY Chromium-based browser speaks the same DevTools protocol, so this is not "Chrome
 * only". Edge ships with Windows, and users install Chrome, Brave, Vivaldi and Chromium into
 * their own profile directory rather than into `Program Files` — a user who has one of those
 * but not a machine-wide Chrome was told "no browser found", which reads as a broken feature.
 *
 * The per-user entries matter most: a machine-wide install needs administrator rights, so the
 * browser a normal user actually has is often under `%LOCALAPPDATA%`.
 */
/**
 * The browser to drive: the user's own default first, then the shared candidate list.
 *
 * Both lists used to be local to this file, which meant a browser added for the Marvis channel
 * was invisible here. See default-browser.ts.
 */
function findBrowser(): string | undefined {
  const preferred = defaultBrowser()
  if (preferred !== undefined) return preferred.path
  return chromiumCandidates()[0]?.path
}

export interface DoubaoSession {
  /** `name → value`, ready to be joined into a Cookie header. */
  cookies: Record<string, string>
  /** The UA the client identifies itself with, ending in `SamanthaDoubao/<version>`. */
  userAgent: string
  /** When this was captured. */
  savedAt: string
}

/** Whether a stored session has the cookie that matters. */
export function sessionUsable(session: DoubaoSession | undefined): session is DoubaoSession {
  if (session === undefined) return false
  const sessionId = session.cookies['sessionid']
  return typeof sessionId === 'string' && sessionId !== ''
}

/** The `Cookie:` header value for a session. */
export function cookieHeader(session: DoubaoSession): string {
  return Object.entries(session.cookies).map(([name, value]) => `${name}=${value}`).join('; ')
}

/**
 * The cookie stores Chromium keeps inside a profile.
 *
 * Two layouts because Chromium moved the jar into `Default/Network/` in the mid-90s versions
 * and older installs still have `Default/Cookies`. Both are listed so the wipe lands on
 * whichever one this browser wrote; a missing file is skipped silently.
 */
export function profileCookieFiles(): string[] {
  const root = browserProfileDir()
  return [
    join(root, 'Default', 'Network', 'Cookies'),
    join(root, 'Default', 'Network', 'Cookies-journal'),
    join(root, 'Default', 'Cookies'),
    join(root, 'Default', 'Cookies-journal'),
  ]
}

/**
 * Delete the sign-in profile's cookie store.
 *
 * Only meaningful while no browser holds that profile: Chromium writes the jar back on exit,
 * so a delete under a live window is undone. The callers respect that — sign-out runs when no
 * window is open, and the in-window path clears cookies over the DevTools protocol instead.
 */
export function wipeProfileCookies(): number {
  let removed = 0
  for (const file of profileCookieFiles()) {
    try {
      if (!existsSync(file)) continue
      rmSync(file, { force: true })
      removed += 1
    } catch {
      // A locked or already-gone file is not a reason to fail the sign-in.
    }
  }
  return removed
}

/**
 * What the passport says about a jar: `live`, `dead`, or `unknown`.
 *
 * THREE STATES ON PURPOSE, and the middle one is the fix.
 *
 *   - `live` — the passport named the account. The sign-in really is finished.
 *   - `dead` — the passport answered and refused. A session signed in somewhere else leaves
 *     exactly this jar behind: complete, cookie-shaped, and useless.
 *   - `unknown` — no answer (offline, timeout, 5xx). The caller must keep waiting: closing the
 *     window on `unknown` is the old bug, and storing the jar on `unknown` hands the pool a
 *     session nobody verified.
 */
export type PassportVerdict = 'live' | 'dead' | 'unknown'

/** The account document the passport returns, narrowed to what decides the verdict. */
interface PassportAccount {
  data?: {
    error_code?: unknown
    user_id?: unknown
    user_id_string?: unknown
    name?: unknown
  }
}

/**
 * Ask Doubao's passport whether it still accepts `cookies`.
 *
 * `fetch` is read from the global at call time so a test can stub it, and so a host that
 * patches `fetch` (an upload gate, a proxy) is respected rather than bypassed.
 */
export async function passportSessionState(
  cookies: Record<string, string>,
  userAgent: string,
): Promise<PassportVerdict> {
  const session: DoubaoSession = { cookies, userAgent, savedAt: new Date(0).toISOString() }
  let response: Response
  try {
    response = await fetch(PASSPORT_ACCOUNT_URL, {
      headers: buildHeaders(session),
      signal: AbortSignal.timeout(8_000),
    })
  } catch {
    return 'unknown'
  }
  if (!response.ok) return 'unknown'
  let body: PassportAccount
  try {
    body = await response.json() as PassportAccount
  } catch {
    return 'unknown'
  }
  const data = body.data
  // A 200 with no `data` is the passport saying "no account behind this jar".
  if (data === undefined || data === null || typeof data !== 'object') return 'dead'
  if (typeof data.error_code === 'number' && data.error_code !== 0) return 'dead'
  if (typeof data.user_id === 'number') return data.user_id > 0 ? 'live' : 'dead'
  if (typeof data.user_id_string === 'string' && data.user_id_string !== '') return 'live'
  if (typeof data.name === 'string' && data.name !== '') return 'live'
  return 'dead'
}

/** Send a batch of DevTools commands over one socket and resolve once every answer is in. */
async function runCdp(wsUrl: string, commands: readonly object[], timeoutMs = 8_000): Promise<boolean> {
  const Ctor = (globalThis as { WebSocket?: new (url: string) => SocketLike }).WebSocket
  if (Ctor === undefined) return false
  const socket = new Ctor(wsUrl)
  return await new Promise<boolean>((resolve) => {
    const pending = new Set<number>()
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      try { socket.close() } catch { /* already closing */ }
      resolve(value)
    }
    timer = setTimeout(() => { finish(false) }, timeoutMs)
    socket.addEventListener('error', () => { finish(false) })
    socket.addEventListener('open', () => {
      commands.forEach((command, index) => {
        const id = index + 1
        pending.add(id)
        try {
          socket.send(JSON.stringify({ id, ...command }))
        } catch {
          finish(false)
        }
      })
    })
    socket.addEventListener('message', (event: unknown) => {
      const data = (event as { data?: unknown }).data
      if (typeof data !== 'string') return
      let message: { id?: unknown }
      try {
        message = JSON.parse(data) as { id?: unknown }
      } catch {
        return
      }
      if (typeof message.id !== 'number') return
      pending.delete(message.id)
      if (pending.size === 0) finish(true)
    })
  })
}

/**
 * The first page target's WebSocket URL, for commands that must run inside a page.
 *
 * Browser-level calls (`Storage.getCookies`) need no page, but a click does: the
 * button lives in a document, not in the browser. This file's own page ws is used
 * directly — the same arrangement `clearSignInCookiesInWindow` already relied on.
 */
async function pageTargetWs(port: number): Promise<string | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${String(port)}/json/list`, {
      signal: AbortSignal.timeout(2500),
    })
    if (!response.ok) return undefined
    const list = await response.json() as unknown
    if (!Array.isArray(list)) return undefined
    for (const entry of list as { type?: unknown; webSocketDebuggerUrl?: unknown }[]) {
      if (entry?.type !== 'page') continue
      if (typeof entry.webSocketDebuggerUrl !== 'string') continue
      return entry.webSocketDebuggerUrl
    }
  } catch {
    // Not listening or mid-navigation; the caller treats this as "no click this round".
  }
  return undefined
}

/**
 * Throw away a dead jar inside the ALREADY-OPEN window and put the page back on the sign-in
 * screen.
 *
 * This is what turns the old dead end into a working sign-in: without it, the only way out of
 * "the profile holds a session the server retired" was to close the window and hope, and the
 * next attempt reopened the same jar.
 */
async function clearSignInCookiesInWindow(port: number): Promise<boolean> {
  const pageWs = await pageTargetWs(port)
  if (pageWs === undefined) return false
  return await runCdp(pageWs, [
    { method: 'Network.clearBrowserCookies', params: {} },
    { method: 'Page.navigate', params: { url: DOUBAO_LOGIN_URL } },
  ])
}

/**
 * 点击结果 —— **三态**：单测靠它区分「走了真鼠标事件」「退化成合成事件」「按钮压根
 * 没找到」，只断言「没抛错」的话，把整段换成 `loginEl.click()` 也照样绿。
 */
export type DoubaoLoginClickOutcome = 'trusted' | 'synthetic' | 'not-found'

/** 找「登录」按钮并取可点中心点（`Input.dispatchMouseEvent` 的口径就是 CSS 像素）。 */
const LOCATE_LOGIN = `(() => {
  const btns = Array.from(document.querySelectorAll('button, a, [role="button"]'))
  const loginEl = btns.find((b) => b.textContent && b.textContent.trim() === '登录')
  if (!loginEl) return 'not-found'
  const r = loginEl.getBoundingClientRect()
  if (!(r.width > 0) || !(r.height > 0)) return 'no-box'
  const cx = r.left + r.width / 2
  const cy = r.top + r.height / 2
  // 遮挡判据：受信任点击打在**坐标**上，被浮层盖住（或滚出视口）时会落到浮层
  // 而按钮自己收不到任何事件 —— 那种情况下报 'trusted' 就是假成功。合成事件
  // 用 dispatchEvent 直接派给元素本身，能绕过遮挡 ⇒ 退回它反而对。
  const hit = document.elementFromPoint(cx, cy)
  if (!hit || !(hit === loginEl || loginEl.contains(hit))) return 'covered'
  return { x: cx, y: cy }
})()`

/** 盒子拿不到时，按豆包处理器监听的顺序合成一整串事件。 */
const DISPATCH_LOGIN = `(() => {
  const btns = Array.from(document.querySelectorAll('button, a, [role="button"]'))
  const loginEl = btns.find((b) => b.textContent && b.textContent.trim() === '登录')
  if (!loginEl) return false
  const r = loginEl.getBoundingClientRect()
  const base = {
    bubbles: true, cancelable: true, composed: true, button: 0,
    clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
  }
  loginEl.dispatchEvent(new PointerEvent('pointerdown', { ...base, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true }))
  loginEl.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1 }))
  loginEl.dispatchEvent(new PointerEvent('pointerup', { ...base, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }))
  loginEl.dispatchEvent(new MouseEvent('mouseup', base))
  loginEl.dispatchEvent(new MouseEvent('click', base))
  return true
})()`

/**
 * 点页面上的「登录」按钮（弹出二维码）。
 *
 * ## ⚠️ 为什么不能只 `loginEl.click()`
 *
 * 豆包登录按钮的处理器挂在 `pointerdown` / `mousedown` 上（报障人实测），而
 * `HTMLElement.click()` **只派发 `click`**，pointerdown / mousedown / pointerup /
 * mouseup 一个都不发 ⇒ 处理器不触发、二维码不弹，自动点击形同虚设。
 *
 * ⇒ 两级策略：
 * 1. **真鼠标事件（首选）**：取按钮中心点，`Input.dispatchMouseEvent` 发
 *    mousePressed + mouseReleased —— 这是**浏览器进程**派发的受信任事件
 *    （isTrusted === true），Chromium 按标准顺序自行派生完整事件链，与用户
 *    真点一下等价；
 * 2. **合成事件（兜底）**：按钮存在但拿不到盒子（0×0、被浮层裁掉、祖先
 *    display:none）时，按同一顺序 dispatchEvent 一整套。这些事件
 *    isTrusted === false，但对「只监听事件、不校验 isTrusted」的页面足够。
 */
export async function clickDoubaoLoginButton(
  pageWs: string,
  log: (msg: string) => void = () => {},
): Promise<DoubaoLoginClickOutcome> {
  const located = await evaluateOnPage(pageWs, LOCATE_LOGIN)
  if (located === 'not-found') {
    log('页面上没找到「登录」按钮（可能需要手动点）')
    return 'not-found'
  }
  if (located === 'covered') log('登录按钮被浮层遮挡或在视口外，改用合成事件序列')
  const point = located as { x?: unknown; y?: unknown } | null | undefined
  /**
   * 必须是**有限数**：`typeof NaN === 'number'`、`typeof Infinity === 'number'`，
   * 只判 typeof 会让它们一路走到 `Input.dispatchMouseEvent` —— CDP 收到非法坐标的
   * 行为是实现细节（静默落空 / 报错），两者都不是我们要的。
   */
  const x = typeof point?.x === 'number' && Number.isFinite(point.x) ? point.x : undefined
  const y = typeof point?.y === 'number' && Number.isFinite(point.y) ? point.y : undefined
  if (x !== undefined && y !== undefined) {
    for (const type of ['mousePressed', 'mouseReleased'] as const) {
      const answer = await callCdp(pageWs, {
        method: 'Input.dispatchMouseEvent',
        params: { type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 },
      })
      if (!answer.ok) return 'not-found'
    }
    log(`已用受信任鼠标事件点击「登录」(${String(x)},${String(y)})`)
    return 'trusted'
  }
  // 按钮在、但盒子是 0×0 或被裁 ⇒ 拿不到可点的坐标，退回合成事件序列。
  const dispatched = await evaluateOnPage(pageWs, DISPATCH_LOGIN)
  /**
   * **必须看这次求值的返回值**：两次求值之间页面可能已经变了（二维码自动刷新
   * 会把按钮换掉），此时合成事件一个都派不出去 —— 还 log「已点击」就是假成功。
   */
  if (dispatched !== true) {
    log('派发合成事件时「登录」按钮已消失，本次未点击')
    return 'not-found'
  }
  log('已用合成事件序列点击「登录」（按钮无可点盒子）')
  return 'synthetic'
}

/**
 * One CDP round-trip that keeps the answer (`runCdp` is boolean-only, built for
 * cookie batches; the click needs the result or the error).
 */
async function callCdp(
  wsUrl: string,
  command: { method: string; params: object },
  timeoutMs = 8_000,
): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
  const Ctor = (globalThis as { WebSocket?: new (url: string) => SocketLike }).WebSocket
  if (Ctor === undefined) return { ok: false, error: 'this Node build has no global WebSocket' }
  const socket = new Ctor(wsUrl)
  return await new Promise<{ ok: true; result: unknown } | { ok: false; error: string }>((resolve) => {
    const timer = setTimeout(() => {
      try { socket.close() } catch { /* already closing */ }
      resolve({ ok: false, error: 'CDP timeout' })
    }, timeoutMs)
    socket.addEventListener('error', () => {
      clearTimeout(timer)
      resolve({ ok: false, error: 'CDP socket error' })
    })
    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({ id: 1, ...command }))
    })
    socket.addEventListener('message', (event: unknown) => {
      const data = (event as { data?: unknown }).data
      if (typeof data !== 'string') return
      let message: { id?: unknown; result?: unknown; error?: { message?: unknown } }
      try {
        message = JSON.parse(data) as typeof message
      } catch {
        return
      }
      if (message.id !== 1) return
      clearTimeout(timer)
      try { socket.close() } catch { /* already closed */ }
      if (message.error !== undefined) {
        resolve({ ok: false, error: String(message.error.message ?? 'CDP error') })
        return
      }
      resolve({ ok: true, result: message.result })
    })
  })
}

/** One `Runtime.evaluate` on a page target, returning the expression's value. */
async function evaluateOnPage(pageWs: string, expression: string): Promise<unknown> {
  const answer = await callCdp(pageWs, {
    method: 'Runtime.evaluate',
    params: { expression, awaitPromise: true, returnByValue: true },
  })
  if (!answer.ok) throw new Error(answer.error)
  const result = answer.result
  return result !== null && typeof result === 'object' && 'value' in result ? result.value : undefined
}

/** One Chrome DevTools Protocol cookie, narrowed to the fields read here. */
interface CdpCookie {
  name?: unknown
  value?: unknown
  domain?: unknown
}

/** The global WebSocket, typed structurally so this file needs no DOM lib. */
type SocketLike = {
  addEventListener: (type: string, listener: (event: unknown) => void) => void
  send: (data: string) => void
  close: () => void
}

/** The client version the reference implementation was measured against. */
export const DOUBAO_VERSION = '2.31.4'

/**
 * The headers that make an external request indistinguishable from the app's.
 *
 * `extra` is applied last so a caller can override the cookie header for a specific turn.
 */
export function buildHeaders(session: DoubaoSession, extra: Record<string, string> = {}): Record<string, string> {
  return {
    'User-Agent': session.userAgent,
    // `chrome://`, NOT https. A web referer marks the caller as a browser.
    Referer: 'chrome://doubao-chat/',
    accept: '*/*',
    'accept-language': 'zh-CN,zh;q=0.9',
    'sec-ch-ua': '"Chromium";v="147", "Not.A/Brand";v="8"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'agw-js-conv': 'str',
    cookie: cookieHeader(session),
    ...extra,
  }
}

/** Sleep for a moment without pulling in a helper. */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Wait until the browser's DevTools endpoint answers, and return its WebSocket URL. */
async function waitForDevtools(port: number, deadline: number): Promise<string | undefined> {
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${String(port)}/json/version`, {
        signal: AbortSignal.timeout(2000),
      })
      if (response.ok) {
        const body = await response.json() as { webSocketDebuggerUrl?: unknown }
        if (typeof body.webSocketDebuggerUrl === 'string') return body.webSocketDebuggerUrl
      }
    } catch {
      // Not listening yet; keep waiting until the deadline.
    }
    await sleep(400)
  }
  return undefined
}

/**
 * One `Storage.getCookies` round-trip.
 *
 * Browser-scoped on purpose: the page target may still be navigating, and attaching to it
 * would race the sign-in redirect chain.
 */
async function readCookies(wsUrl: string, timeoutMs = 15_000): Promise<CdpCookie[]> {
  const Ctor = (globalThis as { WebSocket?: new (url: string) => SocketLike }).WebSocket
  if (Ctor === undefined) throw new Error('this Node build has no global WebSocket')
  const socket = new Ctor(wsUrl)
  return await new Promise<CdpCookie[]>((resolve, reject) => {
    const timer = setTimeout(() => {
      try { socket.close() } catch { /* already closing */ }
      reject(new Error('CDP timeout while reading cookies'))
    }, timeoutMs)

    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({ id: 1, method: 'Storage.getCookies', params: {} }))
    })
    socket.addEventListener('error', () => {
      clearTimeout(timer)
      reject(new Error('CDP socket error'))
    })
    socket.addEventListener('message', (event: unknown) => {
      const data = (event as { data?: unknown }).data
      if (typeof data !== 'string') return
      let message: { id?: unknown; result?: { cookies?: unknown }; error?: { message?: unknown } }
      try {
        message = JSON.parse(data) as typeof message
      } catch {
        return
      }
      if (message.id !== 1) return
      clearTimeout(timer)
      try { socket.close() } catch { /* already closed */ }
      if (message.error !== undefined) {
        reject(new Error(String(message.error.message ?? 'CDP error')))
        return
      }
      const cookies = message.result?.cookies
      resolve(Array.isArray(cookies) ? cookies as CdpCookie[] : [])
    })
  })
}

/**
 * Pick the Doubao cookies into `name → value`.
 *
 * First writer wins: CDP lists the more specific host first in practice, and a later
 * `.doubao.com` duplicate must not shadow it.
 */
function pickPairs(cookies: readonly CdpCookie[]): Record<string, string> {
  const pairs: Record<string, string> = {}
  for (const cookie of cookies) {
    const name = cookie.name
    const value = cookie.value
    const domain = cookie.domain
    if (typeof name !== 'string' || typeof value !== 'string' || value === '') continue
    if (typeof domain !== 'string' || !DOUBAO_DOMAIN.test(domain.replace(/^\./u, ''))) continue
    if (pairs[name] === undefined) pairs[name] = value
  }
  return pairs
}

/** Kill a spawned browser including its renderer children. */
function terminate(child: ChildProcess): void {
  if (child.pid === undefined) return
  try {
    // Windows: `child.kill()` leaves the renderer/gpu children behind, which keeps the
    // user-data-dir locked and makes the NEXT login fail to start.
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } catch {
    try { child.kill() } catch { /* gone already */ }
  }
}

/** What one interactive sign-in produced. */
export interface BrowserLoginResult {
  ok: boolean
  /** Actionable failure text, or undefined on success. Never a secret. */
  reason?: string
  session?: DoubaoSession
  /** The slot the window ran in, so the caller can file the jar against its own profile. */
  slot?: number
}

/** Whether a DevTools endpoint is already listening on this slot's port. */
async function devtoolsAlive(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${String(port)}/json/version`, {
      signal: AbortSignal.timeout(1200),
    })
    return response.ok
  } catch {
    return false
  }
}

/**
 * Run one interactive sign-in and return the harvested session.
 *
 * The window stays open for the whole budget so the user can finish a scan or a phone code
 * at their own pace; it is closed on the way out either way.
 */
export async function browserLogin(options: {
  timeoutMs?: number
  onProgress?: (message: string) => void
  /** Which (profile, port) pair to open. Defaults to slot 0. */
  slot?: number
  /** The session the plugin currently holds, so a retired one can be spotted before opening. */
  current?: () => DoubaoSession | undefined
  /** Called when {@link current} turned out to be a jar the passport has already retired. */
  onStaleSession?: () => void
} = {}): Promise<BrowserLoginResult> {
  const say = options.onProgress ?? (() => {})
  const slot = Math.max(0, Math.trunc(options.slot ?? 0))
  const port = debugPortOf(slot)
  const profile = browserProfileDir(slot)

  /**
   * A SIGN-IN WINDOW OF OUR OWN, and that is the arrangement the reference implementation
   * uses for the same reason.
   *
   * The other channels in this plugin return a `loginUrl` and let the page call
   * `window.open`, so their buttons always produce a window — the browser is the user's own
   * default. Doubao cannot use that door: a window opened that way has no debugging port, so
   * the cookies it collects cannot be read, and the session is lost the moment the tab
   * closes.
   *
   * So the window is started here, with a dedicated profile the user's own browser never
   * touches, and the debugging port is what makes the result readable. Nothing is asked of
   * the user beyond signing in once.
   */

  const timeoutMs = options.timeoutMs ?? 300_000
  const deadline = Date.now() + timeoutMs

  /**
   * THE JAR THE PROFILE IS ABOUT TO HAND BACK, CHECKED BEFORE THE WINDOW OPENS.
   *
   * This is the whole fix in one block. A persistent profile carries the last sign-in, so the
   * loop below would find a complete jar in about two seconds, call it success, and the
   * `finally` would close the window before the user could scan. When the passport still
   * accepts that jar the shortcut is correct — the lane really is signed in. When it does not,
   * the jar is what a session retired elsewhere leaves behind, and the ONLY way forward is to
   * throw it away, both on disk and in the plugin's own store, so the window that opens next is a
   * real sign-in page.
   */
  const current = options.current?.()
  if (current !== undefined && sessionUsable(current)) {
    const verdict = await passportSessionState(current.cookies, current.userAgent)
    if (verdict === 'dead') {
      wipeProfileCookies()
      options.onStaleSession?.()
      say('profile 里的登录态已被服务端作废（会话过期），已清除，请在弹出的窗口里重新扫码或短信登录。')
    }
  }

  /**
   * A window from an earlier attempt is REUSED rather than raced.
   *
   * Spawning a second Chromium on the same `--user-data-dir` is silently refused (the profile
   * lock is held), and the old code then reported "port occupied" while a perfectly good
   * sign-in window sat on screen. If the endpoint already answers, that window is the one to
   * watch.
   */
  let child: ChildProcess | undefined
  if (!(await devtoolsAlive(port))) {
    const exe = findBrowser()
    if (exe === undefined) {
      return { ok: false, reason: '没找到 Chrome 或 Edge。浏览器扫码登录需要一个 Chromium 内核的浏览器。' }
    }
    mkdirSync(profile, { recursive: true })
    child = spawn(exe, [
      `--remote-debugging-port=${String(port)}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate',
      DOUBAO_LOGIN_URL,
    ], { stdio: 'ignore', detached: false })
    started.set(slot, child)
  }

  try {
    say(slot === 0
      ? '已打开浏览器，请在弹出的窗口里扫码或短信登录…'
      : `已打开第 ${String(slot + 1)} 个登录窗口，请在这个窗口里登录另一个豆包账号…`)
    const wsUrl = await waitForDevtools(port, Math.min(deadline, Date.now() + 20_000))
    if (wsUrl === undefined) {
      return { ok: false, reason: `浏览器调试端口 ${String(port)} 没起来（可能被占用）。` }
    }

    /**
     * 页面加载后自动点「登录」弹二维码。参考实现实测：豆包首页的登录按钮不点
     * 就不会出二维码，用户得自己找。失败不抛 —— 用户可手动点。
     */
    try {
      const pageWs = await pageTargetWs(port)
      if (pageWs !== undefined) {
        await clickDoubaoLoginButton(pageWs, say)
      }
    } catch (error: unknown) {
      say(`自动点击「登录」未成功（可手动点）：${error instanceof Error ? error.message : String(error)}`)
    }

    let lastNote = 0
    let staleNote = 0
    while (Date.now() < deadline) {
      let cookies: CdpCookie[] = []
      try {
        cookies = await readCookies(wsUrl)
      } catch (error: unknown) {
        // The page may be mid-navigation; retry until the deadline.
        say(`读取登录态失败，重试中：${error instanceof Error ? error.message : String(error)}`)
        await sleep(1500)
        continue
      }
      const pairs = pickPairs(cookies)
      if (pairs['sessionid'] !== undefined) {
        const missing = REQUIRED.filter(name => pairs[name] === undefined)
        if (missing.length > 0) {
          // A `sessionid` without the others is a half-written jar: the sign-in writes its
          // cookies in stages, and sealing it now would store a session the server rejects
          // as expired.
          say(`登录已开始，等待 cookie 补齐（缺 ${missing.join(', ')}）…`)
          await sleep(1500)
          continue
        }
        const userAgent = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/${DOUBAO_VERSION}`
        /**
         * A COMPLETE COOKIE SET IS NOT A SESSION — ask the passport before calling this a
         * success. `unknown` keeps the window open and the loop running; only `live` may
         * return, and only `dead` is worth throwing the jar away for.
         */
        const verdict = await passportSessionState(pairs, userAgent)
        if (verdict !== 'live') {
          if (Date.now() - staleNote > 10_000) {
            staleNote = Date.now()
            say(verdict === 'dead'
              ? '窗口里的登录态已被服务端判为过期，正在清除并回到登录页…'
              : '已读到 cookie，但暂时无法向豆包确认登录态，继续等待…')
          }
          if (verdict === 'dead') await clearSignInCookiesInWindow(port)
          await sleep(2000)
          continue
        }
        say(`已取到登录态（${String(Object.keys(pairs).length)} 条 cookie）`)
        return {
          ok: true,
          slot,
          session: { cookies: pairs, userAgent, savedAt: new Date().toISOString() },
        }
      }
      if (Date.now() - lastNote > 10_000) {
        lastNote = Date.now()
        say(`… 等待扫码（已看到 ${String(cookies.length)} 条浏览器 cookie）`)
      }
      await sleep(2000)
    }
    return { ok: false, reason: '等待登录超时。扫码完成后请重试。' }
  } finally {
    // Only a window THIS call started is closed: a reused one belongs to the user's earlier
    // attempt, and closing it would take away the tab they are still working in.
    if (child !== undefined) {
      terminate(child)
      started.delete(slot)
    }
  }
}

/**
 * Read the session out of the sign-in browser WITHOUT opening it.
 *
 * Used by the background poll: the window is already open (the user started a sign-in), and
 * the card asks every couple of seconds whether the jar is complete yet. Returns undefined
 * when there is nothing usable — which is the ordinary answer while the user is still typing.
 */
export async function readExistingSession(slot = 0): Promise<DoubaoSession | undefined> {
  const port = debugPortOf(slot)
  let wsUrl: string | undefined
  try {
    const response = await fetch(`http://127.0.0.1:${String(port)}/json/version`, {
      signal: AbortSignal.timeout(1500),
    })
    if (!response.ok) return undefined
    const body = await response.json() as { webSocketDebuggerUrl?: unknown }
    if (typeof body.webSocketDebuggerUrl === 'string') wsUrl = body.webSocketDebuggerUrl
  } catch {
    return undefined
  }
  if (wsUrl === undefined) return undefined
  try {
    const pairs = pickPairs(await readCookies(wsUrl, 4000))
    if (pairs['sessionid'] === undefined) return undefined
    const userAgent = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/${DOUBAO_VERSION}`
    // The passport gets the same question as in `browserLogin`: a retired jar sitting in
    // the profile must not be promoted to "signed in" here, because the caller stores
    // whatever this returns. Without the check, "add account" could silently overwrite a
    // healthy session with one the server had already killed — and the next window would
    // close on itself.
    if (await passportSessionState(pairs, userAgent) !== 'live') return undefined
    return { cookies: pairs, userAgent, savedAt: new Date().toISOString() }
  } catch {
    return undefined
  }
}
