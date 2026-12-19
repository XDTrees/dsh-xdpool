/**
 * Marvis sign-in: QQ / WeChat OAuth, driven in a browser this process starts.
 *
 * WHY A BROWSER AND NOT A LOCAL CALLBACK SERVER
 *
 * `redirect_uri` is fixed inside Tencent's service
 * (`yybadaccess.3g.qq.com/marvis_client_login/marvis_oauth`) and pre-registered with QQ/WeChat,
 * so nothing the plugin hosts can receive the code. The reference implementation solves this by
 * intercepting the callback **before the request leaves the browser** over CDP — which also keeps
 * the code unconsumed, so this side exchanges it exactly once with the device guid attached.
 *
 * THE TWO THINGS THAT MAKE OR BREAK IT
 *
 *   1. `Ual-Access-MarvisExt` must be injected into EVERY request the login window makes.
 *      Without it the upstream answers 「请使用 Marvis 客户端」 — this, not the OAuth dance, is
 *      why a plain browser login never worked.
 *   2. The browser UA must be the client's own Electron UA. A plain Chrome UA is answered
 *      `-109 RC_PARAMS_INVALID`, which reads like a bad parameter and is actually a rejected
 *      caller.
 *
 * WHEN NO DESKTOP CHROMIUM EXISTS (Android / DSH-Go, a bare host)
 *
 * Driving CDP is impossible. The client opens the same authorization page in the system
 * browser (DSH-Go turns a cross-origin main-frame navigation into `launchUrl`), then pastes
 * the callback address back. This module keeps that attempt's `state` and `guid` in memory,
 * accepts exactly one callback for it, and exposes the result as a `manual` login descriptor.
 *
 * @module dsh-xdpool/marvis-login
 */
import { createServer } from 'node:net'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { MARVIS_UA, marvisExt, QQ_APP_ID, WX_APP_ID, MARVIS_BASE } from './marvis-protocol.ts'
import { deviceGuid } from './marvis-device.ts'
import { chromiumCandidates, defaultBrowser } from './default-browser.ts'

/** The fixed callback the service registered. Its query decides which app the code belongs to. */
const REDIRECT = `${MARVIS_BASE}/marvis_client_login/marvis_oauth`

/** The path fragment that marks a callback, used when the url pattern is not enough. */
const CALLBACK_PATH = 'marvis_client_login/marvis_oauth'

/** What the login window shows once the code is captured. */
const COMPLETE_PAGE = `<!doctype html><meta charset="utf-8">
<title>授权完成</title>
<body style="font:16px/1.6 system-ui;display:grid;place-items:center;height:100vh;margin:0;background:#0f1115;color:#e8eaf0">
<div style="text-align:center"><div style="font-size:44px">✓</div>
<h1 style="font-size:20px;margin:12px 0 8px">授权完成</h1>
<p style="margin:0;color:#8a90a0;font-size:13px">已拿到授权码，正在换取登录态…<br>这个窗口会自动关闭。</p></div>`

/** A browser that exists on this machine. */
interface Browser {
  name: string
  path: string
}

/** What one sign-in produced. */
export interface MarvisLoginResult {
  ok: boolean
  reason?: string
  /** The OAuth code, already stripped from the callback URL. */
  code?: string
  /** The `state` the service will compare against. Kept as the original string. */
  state?: string
  /** Whether the callback was stopped before the browser sent it. */
  intercepted?: boolean
  /**
   * 无桌面 Chromium 时改走系统浏览器：调用方把 `loginUrl` 交给系统浏览器，
   * 完成后用 `loginId` 把回调地址提交回 `/marvis/paste`。
   */
  manual?: boolean
  /** 本轮手动登录的 id；回调提交时带回。 */
  loginId?: string
  /** 系统浏览器要打开的授权页。 */
  loginUrl?: string
  /** 本轮手动登录的过期时刻（epoch ms）。 */
  expiresAt?: number
}

/** The shared candidate list — see default-browser.ts for why it is not local. */
function candidates(): readonly Browser[] {
  return chromiumCandidates()
}

/**
 * The browser to drive: the user's own default first, then the fixed list.
 *
 * Every other channel in this plugin hands a URL to `window.open` and appears in whatever browser
 * the user actually uses. A lane that drives one itself must do the same, or the same user gets
 * Edge for thirteen channels and Chrome for the two this plugin owns — for no reason they can see.
 */
function findBrowser(): Browser | undefined {
  const preferred = defaultBrowser()
  if (preferred !== undefined) return preferred
  return candidates()[0]
}

/** An unused local port, so two sign-ins do not fight over one. */
async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => { resolve(port) })
    })
  })
}

/** Whether a URL is the login callback. */
export function isCallbackUrl(url: string): boolean {
  if (!url.includes(CALLBACK_PATH)) return false
  try {
    const params = new URL(url).searchParams
    return params.has('code') || params.has('error') || params.has('error_description')
  } catch {
    return false
  }
}

/**
 * The authorization page for one login type.
 *
 * `state` is supplied by the manual-login flow so the callback can be checked against the
 * exact attempt it belongs to. Omitted, it keeps the historical values (WeChat: the guid,
 * QQ: a random decimal) for the browser-driven flow.
 */
export function authorizeUrl(loginType: 'QC' | 'WX', guid: string, state?: string): string {
  if (loginType === 'WX') {
    const params = new URLSearchParams({
      appid: WX_APP_ID,
      // The query decides which app the service exchanges the code for; without it the answer
      // is `-109`.
      redirect_uri: `${REDIRECT}?login_type=${loginType}`,
      response_type: 'code',
      scope: 'snsapi_login',
      state: state ?? guid,
    })
    return `https://open.weixin.qq.com/connect/qrconnect?${params.toString()}`
  }
  const params = new URLSearchParams({
    which: 'Login',
    display: 'pc',
    response_type: 'code',
    client_id: QQ_APP_ID,
    redirect_uri: `${REDIRECT}?login_type=${loginType}`,
    /**
     * A DECIMAL, and it must stay one.
     *
     * The client sends `Math.random()*100` (e.g. `31.1177412`) and the service compares it
     * verbatim. Rounding it to an integer is answered as an invalid parameter.
     */
    state: state ?? String(Math.random() * 100),
  })
  return `https://graph.qq.com/oauth2.0/authorize?${params.toString()}`
}

/** The `code` inside a callback URL. */
export function codeOf(url: string): string | undefined {
  try {
    const code = new URL(url).searchParams.get('code')
    return code !== null && code !== '' ? code : undefined
  } catch {
    return undefined
  }
}

/** The `state` inside a callback URL, kept as the original string. */
export function stateOf(url: string): string | undefined {
  try {
    const state = new URL(url).searchParams.get('state')
    return state !== null && state !== '' ? state : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether this process is the DSH-Go Android runtime.
 *
 * DSH-Go starts the DSH web process under proot and sets `ANDROID_ROOT` /
 * `ANDROID_DATA` (`DshProcess.kt`), while Node reports the guest platform as Linux.
 * Those markers are the reliable signal that no desktop Chromium can be driven.
 */
export function isAndroidRuntime(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'android') return true
  const root = (env['ANDROID_ROOT'] ?? '').trim()
  const data = (env['ANDROID_DATA'] ?? '').trim()
  return root !== '' || data !== ''
}

/** How long a system-browser attempt stays valid. */
export const MANUAL_LOGIN_TTL_MS = 30 * 60_000

/** At most this many attempts are kept; older ones are dropped first. */
const MANUAL_LOGIN_LIMIT = 20

/**
 * One system-browser login attempt.
 *
 * This is deliberately in memory only: it holds the expected OAuth `state` and the device
 * `guid` the code must be exchanged with. A host restart invalidates the attempt, which is
 * the safe direction — the user simply starts again.
 */
export interface MarvisManualLogin {
  /** Unguessable id returned to the same-origin client. */
  id: string
  loginType: 'QC' | 'WX'
  guid: string
  /** The exact `state` the authorization page was opened with. */
  state: string
  /** The authorization page for the system browser. */
  url: string
  /** Epoch ms. */
  expiresAt: number
  /** A callback has been accepted for exchange; a second one is refused. */
  claimed: boolean
}

const manualLogins = new Map<string, MarvisManualLogin>()

/** Drop expired attempts, then the oldest if over the cap. */
function pruneManualLogins(now: number): void {
  for (const [id, entry] of manualLogins) {
    if (entry.expiresAt <= now) manualLogins.delete(id)
  }
  while (manualLogins.size >= MANUAL_LOGIN_LIMIT) {
    const oldest = manualLogins.keys().next().value
    if (oldest === undefined) break
    manualLogins.delete(oldest)
  }
}

/**
 * Prepare one system-browser login without starting any process.
 *
 * `now` is injectable so expiry can be tested without waiting.
 */
export function prepareManualLogin(loginType: 'QC' | 'WX', now = Date.now()): MarvisManualLogin {
  pruneManualLogins(now)
  const guid = deviceGuid()
  // 微信的 state 用 guid（参考实现与官方渲染层一致）；QQ 用 0–100 的随机小数。
  const state = loginType === 'WX' ? guid : String(Math.random() * 100)
  const entry: MarvisManualLogin = {
    id: randomBytes(24).toString('base64url'),
    loginType,
    guid,
    state,
    url: authorizeUrl(loginType, guid, state),
    expiresAt: now + MANUAL_LOGIN_TTL_MS,
    claimed: false,
  }
  manualLogins.set(entry.id, entry)
  return entry
}

/** Look one attempt up; expired attempts are treated as absent. */
export function findManualLogin(id: string, now = Date.now()): MarvisManualLogin | undefined {
  pruneManualLogins(now)
  return manualLogins.get(id)
}

/**
 * Claim an attempt for one callback exchange.
 *
 * The claim is what makes the pasted flow single-use: a second submit with the same
 * `loginId` cannot exchange another code, whether the first one succeeded or failed.
 */
export function claimManualLogin(id: string, now = Date.now()): MarvisManualLogin | undefined {
  const entry = findManualLogin(id, now)
  if (entry === undefined || entry.claimed) return undefined
  entry.claimed = true
  return entry
}

/** Forget an attempt after it has been exchanged (or its exchange failed). */
export function finishManualLogin(id: string): void {
  manualLogins.delete(id)
}

/** Test seam: forget every pending attempt. */
export function resetManualLoginsForTesting(): void {
  manualLogins.clear()
}

/** What a pasted callback means for one attempt. */
export type ManualCallback =
  | { ok: true; code: string; state: string }
  | { ok: false; reason: string }

/**
 * Validate a pasted callback against the attempt it claims to belong to.
 *
 * A full URL is required here: the code alone carries no `state`, and accepting it would
 * let a code from another attempt through. The exchange itself is left to the caller.
 */
export function manualCallbackOf(entry: MarvisManualLogin, raw: string): ManualCallback {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return { ok: false, reason: '这不是一条完整地址。请复制浏览器地址栏里以 http:// 或 https:// 开头的整条链接。' }
  }
  const expected = new URL(REDIRECT)
  if (parsed.protocol !== 'https:' || parsed.hostname !== expected.hostname || parsed.pathname !== expected.pathname) {
    return { ok: false, reason: '这不是腾讯 Marvis 的登录回调地址，已拒绝。请复制浏览器最后跳转的那条地址。' }
  }
  const state = stateOf(raw)
  if (state === undefined) {
    return {
      ok: false,
      reason: '这条地址里没有 state。请把浏览器最后跳转的整条地址复制回来，不要只复制 code。',
    }
  }
  if (state !== entry.state) {
    return {
      ok: false,
      reason: '这条回调地址的 state 与本次登录不一致，已拒绝。请重新发起登录后再试。',
    }
  }
  const code = codeOf(raw)
  if (code === undefined) {
    return {
      ok: false,
      reason: '这条地址里找不到授权码。请复制地址栏里 …/marvis_oauth?code=… 的整条链接。',
    }
  }
  return { ok: true, code, state }
}

/** A result the client can act on: no process started, callback expected from a paste. */
export function manualLoginResult(loginType: 'QC' | 'WX', reason?: string): MarvisLoginResult {
  const entry = prepareManualLogin(loginType)
  return {
    ok: false,
    manual: true,
    loginId: entry.id,
    loginUrl: entry.url,
    expiresAt: entry.expiresAt,
    ...(reason === undefined ? {} : { reason }),
  }
}

/** Minimal shape of the DevTools socket this needs. */
type SocketLike = {
  addEventListener: (type: string, listener: (event: unknown) => void) => void
  removeEventListener: (type: string, listener: (event: unknown) => void) => void
  send: (data: string) => void
  close: () => void
}

/** Read JSON from the browser's DevTools endpoint. */
async function getJson(url: string, timeoutMs: number): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
  return await response.json()
}

/**
 * Open a browser, stop the redirect before it is sent, and return the code.
 *
 * The window is isolated — a throwaway profile, no extensions, no history — because the
 * authorization pages treat a fresh window more kindly and because the user's own cookies must
 * not be touched.
 */
export async function browserLogin(options: {
  loginType: 'QC' | 'WX'
  timeoutMs?: number
  onProgress?: (message: string) => void
}): Promise<MarvisLoginResult> {
  const say = options.onProgress ?? (() => {})
  if (isAndroidRuntime()) {
    // Android/DSH-Go has no desktop Chromium to drive; don't probe PATH or spawn.
    return manualLoginResult(
      options.loginType,
      'Android / DSH-Go 没有可驱动的桌面 Chromium；已准备系统浏览器授权，完成后粘贴回调地址。',
    )
  }
  const browser = findBrowser()
  if (browser === undefined) {
    // 桌面端没有 Chromium 时同样可用：交给系统浏览器授权，回来粘贴回调地址。
    return manualLoginResult(
      options.loginType,
      '没找到可驱动的 Chromium 内核浏览器；已切换为系统浏览器授权 + 粘贴回调地址。',
    )
  }
  const guid = deviceGuid()
  const state = options.loginType === 'WX' ? guid : String(Math.random() * 100)
  const url = authorizeUrl(options.loginType, guid, state)
  const timeoutMs = options.timeoutMs ?? 5 * 60_000
  const profile = mkdtempSync(join(tmpdir(), 'xdpool-marvis-login-'))
  const port = await freePort()

  const child = spawn(browser.path, [
    `--remote-debugging-port=${String(port)}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--exclude-switches=enable-automation',
    `--user-agent=${MARVIS_UA}`,
    '--lang=zh-CN',
    // about:blank first: every hook below must be installed BEFORE the navigation, or the
    // first request slips through and the interception never fires.
    'about:blank',
  ], { stdio: 'ignore', windowsHide: false })

  const cleanup = (): void => {
    try {
      // Windows leaves renderer children behind, which keeps the profile locked.
      spawnSync('taskkill', ['/PID', String(child.pid ?? 0), '/T', '/F'], { stdio: 'ignore' })
    } catch {
      try { child.kill() } catch { /* already gone */ }
    }
    try {
      rmSync(profile, { recursive: true, force: true })
    } catch {
      // A locked temp directory must not fail the sign-in.
    }
  }

  const deadline = Date.now() + timeoutMs
  const sleep = async (ms: number): Promise<void> => await new Promise(resolve => setTimeout(resolve, ms))
  try {
    say(`已打开 ${browser.name}，请在弹出的窗口里用 ${options.loginType === 'WX' ? '微信' : 'QQ'} 登录…`)

    let pageWs = ''
    while (Date.now() < deadline) {
      try {
        const pages = await getJson(`http://127.0.0.1:${String(port)}/json/list`, 1000) as
          { type?: string; webSocketDebuggerUrl?: string }[]
        pageWs = pages.find(page => page.type === 'page' && page.webSocketDebuggerUrl !== undefined)
          ?.webSocketDebuggerUrl ?? ''
        if (pageWs !== '') break
      } catch {
        // The browser is still starting.
      }
      await sleep(300)
    }
    if (pageWs === '') {
      return {
        ok: false,
        reason: '浏览器没有打开调试端口（可能被安全软件拦了）。换个浏览器，或改用「粘贴回调地址」。',
      }
    }

    const Ctor = (globalThis as { WebSocket?: new (url: string) => SocketLike }).WebSocket
    if (Ctor === undefined) return { ok: false, reason: '这个 Node 版本没有全局 WebSocket' }
    const socket = new Ctor(pageWs)
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => { resolve() })
      socket.addEventListener('error', () => { reject(new Error('CDP 连不上')) })
    })

    let nextId = 0
    const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
    const send = async (method: string, params: Record<string, unknown> = {}, timeout = 10_000): Promise<unknown> =>
      await new Promise((resolve, reject) => {
        const id = ++nextId
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP ${method} 超时`))
        }, timeout)
        pending.set(id, { resolve, reject, timer })
        try {
          socket.send(JSON.stringify({ id, method, params }))
        } catch (error: unknown) {
          clearTimeout(timer)
          pending.delete(id)
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      })

    let hit: string | undefined
    let fetchArmed = false
    const fulfill = (requestId: string): void => {
      // `body` must be base64 — that is the only shape `Fetch.fulfillRequest` accepts.
      void send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        responsePhrase: 'OK',
        responseHeaders: [
          { name: 'Content-Type', value: 'text/html; charset=utf-8' },
          { name: 'Cache-Control', value: 'no-store' },
        ],
        body: Buffer.from(COMPLETE_PAGE, 'utf8').toString('base64'),
      }).catch(() => {})
    }

    const onMessage = (event: unknown): void => {
      const data = (event as { data?: unknown }).data
      if (typeof data !== 'string') return
      let message: { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } }
      try {
        message = JSON.parse(data) as typeof message
      } catch {
        return
      }
      if (message.id !== undefined) {
        const waiting = pending.get(message.id)
        if (waiting === undefined) return
        pending.delete(message.id)
        clearTimeout(waiting.timer)
        if (message.error !== undefined) waiting.reject(new Error(message.error.message ?? 'CDP error'))
        else waiting.resolve(message.result)
        return
      }
      if (message.method !== 'Fetch.requestPaused') return
      const params = message.params ?? {}
      const requestId = String(params['requestId'] ?? '')
      const request = params['request'] as { url?: unknown } | undefined
      const target = typeof request?.url === 'string' ? request.url : ''
      if (requestId === '') return
      if (!isCallbackUrl(target)) {
        void send('Fetch.continueRequest', { requestId }).catch(() => {})
        return
      }
      /**
       * NEVER continue a callback.
       *
       * Sending it lets the service consume the code, and the exchange from here would then be
       * answered `-107` — the code is single-use and this is the only chance to use it.
       */
      fulfill(requestId)
      hit ??= target
    }

    const failPending = (): void => {
      for (const [id, waiting] of pending) {
        clearTimeout(waiting.timer)
        waiting.reject(new Error('CDP 连接已关闭'))
        pending.delete(id)
      }
    }
    socket.addEventListener('message', onMessage)

    try {
      // Every hook BEFORE the navigation — see the about:blank note above.
      await send('Network.enable').catch(() => {})
      await send('Network.setUserAgentOverride', {
        userAgent: MARVIS_UA,
        acceptLanguage: 'zh-CN,zh;q=0.9',
        platform: 'Win32',
      }).catch(() => {})
      /**
       * The fingerprint header, on every request.
       *
       * The service validates `Ual-Access-MarvisExt` on EVERY call to the login host, and
       * answers 「请使用 Marvis 客户端」 without it. This is the reason a plain browser login
       * never worked, and it is the one header this window must always carry.
       */
      await send('Network.setExtraHTTPHeaders', {
        headers: { 'Ual-Access-MarvisExt': marvisExt({ guid }) },
      }).catch(() => {})
      await send('Page.addScriptToEvaluateOnNewDocument', {
        source: "Object.defineProperty(navigator,'webdriver',{get:()=>undefined})",
      }).catch(() => {})
      fetchArmed = await send('Fetch.enable', {
        patterns: [{ urlPattern: '*marvis_oauth*', requestStage: 'Request' }],
      }).then(() => true).catch(() => false)
      await send('Page.navigate', { url }).catch(() => {})

      while (Date.now() < deadline) {
        if (hit !== undefined) {
          // Let the completion page paint before the window closes.
          await sleep(700)
          const code = codeOf(hit)
          const returnedState = stateOf(hit)
          if (returnedState !== undefined && returnedState !== state) {
            return {
              ok: false,
              reason: '授权回调的 state 与本次登录不一致，已中止。请重新发起登录。',
            }
          }
          return {
            ok: true,
            ...(code === undefined ? {} : { code }),
            state: returnedState ?? state,
            intercepted: true,
          }
        }
        await sleep(120)
      }
      return {
        ok: false,
        reason: `等了 ${String(Math.round(timeoutMs / 60_000))} 分钟还没完成授权`.replace('0 分钟', '几秒')
          + (fetchArmed ? '' : '（这个浏览器不接受 CDP 请求拦截，换一个再试）'),
      }
    } finally {
      socket.removeEventListener('message', onMessage)
      failPending()
      try { socket.close() } catch { /* already closed */ }
    }
  } finally {
    cleanup()
  }
}
