/**
 * Embedded xd API page rendered directly inside the PoolShell stage.
 *
 * On DSH Desktop (Electron), mounts a sandboxed `<webview>` using the host's
 * sanctioned `window.dshDesktop.browser` lease API so sites that set
 * `X-Frame-Options: DENY` / `CSP: frame-ancestors 'none'` (such as apixd.top)
 * render natively inside DSH without leaving the app. On non-desktop web hosts
 * where no desktop browser bridge exists, degrades to an explicit launch card.
 *
 * @module dsh-xdpool/client/XdApiPage
 */
import { useEffect, useRef, useState } from 'react'
import type { MouseEvent, ReactElement } from 'react'

/** First-visit referral sign-up link for xd API; redirects to /dashboard once signed in. */
export const XD_API_SIGNUP_URL = 'https://apixd.top/sign-up?aff=W33LN796F2P9'
/** Direct xd API dashboard URL used on every subsequent visit. */
export const XD_API_HOME_URL = 'https://apixd.top/dashboard'
/** localStorage key recording that the user has completed sign-in on xd API. */
export const XD_API_VISITED_KEY = 'xdpool.xdapi.visited'
const XD_API_WORKSPACE_KEY = 'dsh-xdpool-xdapi'
const XD_API_AUTH_PATH_RE = /^\/(?:sign-in|sign-up|login|register|forgot-password|reset-password)(?:\/|$)/i

export interface DesktopBrowserReservation {
  readonly lease: string
  readonly partition: string
}

export interface DesktopBrowserBridge {
  acquire(workspace: string): Promise<DesktopBrowserReservation>
  release(lease: string): Promise<void>
  onOpenRequested?(lease: string, listener: (url: string) => void): () => void
}

interface NavigationEvent extends Event {
  readonly isMainFrame?: boolean
}

interface LoadFailureEvent extends NavigationEvent {
  readonly errorCode?: number
  readonly errorDescription?: string
}

interface WebviewElement extends HTMLElement {
  loadURL?(url: string): Promise<void>
  getURL?(): string
  canGoBack?(): boolean
  canGoForward?(): boolean
  clearHistory?(): void
  goBack?(): void
  goForward?(): void
  reload?(): void
  isLoading?(): boolean
}

export function readXdApiVisited(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(XD_API_VISITED_KEY) === '1'
  } catch {
    return false
  }
}

export function markXdApiVisited(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(XD_API_VISITED_KEY, '1')
  } catch {
    // Blocked storage degrades cleanly to in-memory session state.
  }
}

export function xdApiTargetUrl(visited: boolean): string {
  return visited ? XD_API_HOME_URL : XD_API_SIGNUP_URL
}

/**
 * True once the embedded browser reaches a non-auth application route on
 * apixd.top (e.g. `/dashboard`, `/keys`, `/rewards`), proving registration or
 * sign-in finished so subsequent visits open the dashboard directly.
 */
export function isXdApiAuthenticatedUrl(rawUrl: string): boolean {
  if (rawUrl === '') return false
  try {
    const parsed = new URL(rawUrl)
    if (parsed.hostname !== 'apixd.top' && !parsed.hostname.endsWith('.apixd.top')) return false
    const pathname = parsed.pathname || '/'
    if (pathname === '/' || XD_API_AUTH_PATH_RE.test(pathname)) return false
    return true
  } catch {
    return false
  }
}

export function desktopBrowserBridge(): DesktopBrowserBridge | undefined {
  if (typeof window === 'undefined') return undefined
  const host = window as unknown as { dshDesktop?: { browser?: Partial<DesktopBrowserBridge> } }
  const bridge = host.dshDesktop?.browser
  if (bridge !== undefined && typeof bridge.acquire === 'function' && typeof bridge.release === 'function') {
    return bridge as DesktopBrowserBridge
  }
  return undefined
}

function inDshGoWebView(): boolean {
  if (typeof window === 'undefined') return false
  const host = window as unknown as { __dshApp?: unknown }
  if (host.__dshApp !== undefined) return true
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent
  return /\bAndroid\b/iu.test(ua) && /;\s*wv[;)]/iu.test(ua)
}

export function XdApiPage({ active }: { readonly active: boolean }): ReactElement {
  const bridge = desktopBrowserBridge()
  const initialUrlRef = useRef<string>(xdApiTargetUrl(readXdApiVisited()))
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const webviewRef = useRef<WebviewElement | null>(null)
  const readyRef = useRef<boolean>(false)
  const [currentUrl, setCurrentUrl] = useState<string>(initialUrlRef.current)
  const [loading, setLoading] = useState<boolean>(bridge !== undefined)
  const [canGoBack, setCanGoBack] = useState<boolean>(false)
  const [canGoForward, setCanGoForward] = useState<boolean>(false)
  const [loadError, setLoadError] = useState<string | undefined>(undefined)
  const [crashed, setCrashed] = useState<boolean>(false)
  const [retryKey, setRetryKey] = useState<number>(0)
  const [fallbackVisited, setFallbackVisited] = useState<boolean>(() => readXdApiVisited())

  useEffect(() => {
    if (bridge === undefined) return
    const host = viewportRef.current
    if (host === null) return

    let cancelled = false
    let lease: string | undefined
    let element: WebviewElement | undefined
    let bootstrapped = false
    let firstDocument = true
    let unsubOpen: (() => void) | undefined
    const controller = new AbortController()
    const { signal } = controller

    readyRef.current = false
    setLoading(true)
    setLoadError(undefined)
    setCrashed(false)

    const syncState = (wv: WebviewElement, committed: boolean): void => {
      if (cancelled || !readyRef.current) return
      try {
        const url = typeof wv.getURL === 'function' ? String(wv.getURL() || '') : ''
        if (committed && /^https?:\/\//i.test(url)) {
          if (firstDocument) {
            firstDocument = false
            try {
              wv.clearHistory?.()
            } catch {
              // Ignore if guest history cannot be cleared yet.
            }
          }
          setCurrentUrl(url)
          if (isXdApiAuthenticatedUrl(url)) markXdApiVisited()
        }
        setCanGoBack(typeof wv.canGoBack === 'function' ? Boolean(wv.canGoBack()) : false)
        setCanGoForward(typeof wv.canGoForward === 'function' ? Boolean(wv.canGoForward()) : false)
        setLoading(typeof wv.isLoading === 'function' ? Boolean(wv.isLoading()) : false)
      } catch {
        // Guest may already be detaching.
      }
    }

    void (async () => {
      try {
        const reservation = await bridge.acquire(XD_API_WORKSPACE_KEY)
        if (cancelled) {
          void bridge.release(reservation.lease).catch(() => {})
          return
        }
        lease = reservation.lease
        const wv = document.createElement('webview') as WebviewElement
        wv.className = 'xdapi-webview'
        wv.dataset.sidebarBrowserFrame = 'webview'
        wv.setAttribute('name', reservation.lease)
        wv.setAttribute('partition', reservation.partition)
        wv.setAttribute('allowpopups', '')
        wv.setAttribute('src', `about:blank#${reservation.lease}`)
        element = wv
        webviewRef.current = wv

        if (typeof bridge.onOpenRequested === 'function') {
          unsubOpen = bridge.onOpenRequested(reservation.lease, (nextUrl) => {
            if (cancelled || webviewRef.current !== wv || !readyRef.current) return
            setLoadError(undefined)
            setLoading(true)
            void wv.loadURL?.(nextUrl)?.catch(() => {})
          })
        }

        wv.addEventListener('dom-ready', () => {
          if (cancelled) return
          readyRef.current = true
          if (!bootstrapped) {
            bootstrapped = true
            const target = xdApiTargetUrl(readXdApiVisited())
            setCurrentUrl(target)
            void wv.loadURL?.(target)?.catch((err: unknown) => {
              if (cancelled) return
              if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ERR_ABORTED') return
              setLoading(false)
              setLoadError(err instanceof Error ? err.message : String(err))
            })
            return
          }
          syncState(wv, true)
        }, { signal })

        wv.addEventListener('did-navigate', () => {
          setLoadError(undefined)
          syncState(wv, true)
        }, { signal })

        wv.addEventListener('did-navigate-in-page', (event) => {
          if ((event as NavigationEvent).isMainFrame !== false) syncState(wv, true)
        }, { signal })

        wv.addEventListener('did-start-navigation', (event) => {
          if ((event as NavigationEvent).isMainFrame !== false) {
            setLoading(true)
            setLoadError(undefined)
          }
        }, { signal })

        wv.addEventListener('did-start-loading', () => {
          if (!cancelled) setLoading(true)
        }, { signal })

        wv.addEventListener('did-stop-loading', () => {
          syncState(wv, true)
        }, { signal })

        wv.addEventListener('did-fail-load', (event) => {
          if (cancelled) return
          const failure = event as LoadFailureEvent
          if (failure.isMainFrame === false || failure.errorCode === -3) return
          setLoading(false)
          const desc = typeof failure.errorDescription === 'string' && failure.errorDescription !== ''
            ? failure.errorDescription
            : '页面加载失败'
          setLoadError(failure.errorCode !== undefined ? `${desc} (${String(failure.errorCode)})` : desc)
        }, { signal })

        for (const evName of ['render-process-gone', 'destroyed'] as const) {
          wv.addEventListener(evName, () => {
            if (cancelled) return
            readyRef.current = false
            setLoading(false)
            setCrashed(true)
          }, { signal })
        }

        host.replaceChildren(wv)
      } catch (err: unknown) {
        if (cancelled) return
        setLoading(false)
        setLoadError(err instanceof Error ? err.message : String(err))
      }
    })()

    return () => {
      cancelled = true
      controller.abort()
      unsubOpen?.()
      readyRef.current = false
      if (webviewRef.current === element) webviewRef.current = null
      element?.remove()
      if (lease !== undefined) void bridge.release(lease).catch(() => {})
    }
  }, [bridge, retryKey])

  const goBack = (): void => {
    try {
      if (readyRef.current && webviewRef.current?.canGoBack?.() === true) webviewRef.current.goBack?.()
    } catch {
      // Ignore transient guest error.
    }
  }

  const goForward = (): void => {
    try {
      if (readyRef.current && webviewRef.current?.canGoForward?.() === true) webviewRef.current.goForward?.()
    } catch {
      // Ignore transient guest error.
    }
  }

  const reloadPage = (): void => {
    if (crashed || !readyRef.current || webviewRef.current === null) {
      setRetryKey(n => n + 1)
      return
    }
    setLoadError(undefined)
    setLoading(true)
    try {
      webviewRef.current.reload?.()
    } catch {
      setRetryKey(n => n + 1)
    }
  }

  const goHome = (): void => {
    if (!readyRef.current || webviewRef.current === null) {
      setRetryKey(n => n + 1)
      return
    }
    setLoadError(undefined)
    setLoading(true)
    setCurrentUrl(XD_API_HOME_URL)
    void webviewRef.current.loadURL?.(XD_API_HOME_URL)?.catch(() => {})
  }

  const openFallback = (event: MouseEvent<HTMLAnchorElement>, targetUrl: string): void => {
    const finish = (): void => {
      markXdApiVisited()
      setFallbackVisited(true)
    }
    if (inDshGoWebView()) {
      event.preventDefault()
      finish()
      window.location.assign(targetUrl)
      return
    }
    window.setTimeout(finish, 0)
  }

  if (bridge === undefined) {
    const targetUrl = xdApiTargetUrl(fallbackVisited)
    return (
      <section className="main xdapi-stage" data-hidden={active ? undefined : 'true'}>
        <div className="xdapi-fallback">
          <h2 className="xdapi-fallback-title">xd API</h2>
          <p className="xdapi-fallback-desc">
            当前运行在浏览器模式，apixd.top 禁止跨站 iframe 嵌入。请点击下方按钮打开 xd API，或在 DSH 桌面端内直接查看。
          </p>
          <a
            className="btn btn-primary"
            href={targetUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => { openFallback(event, targetUrl) }}
          >
            打开 xd API
          </a>
        </div>
      </section>
    )
  }

  return (
    <section className="main xdapi-stage" data-hidden={active ? undefined : 'true'}>
      <div className="xdapi-bar">
        <button type="button" className="xdapi-btn" title="后退" aria-label="后退" disabled={!canGoBack} onClick={goBack}>
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>
        <button type="button" className="xdapi-btn" title="前进" aria-label="前进" disabled={!canGoForward} onClick={goForward}>
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M9 18l6-6-6-6" />
          </svg>
        </button>
        <button type="button" className="xdapi-btn" title="刷新" aria-label="刷新" onClick={reloadPage}>
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 12a9 9 0 11-3-6.7M21 4v5h-5" />
          </svg>
        </button>
        <button type="button" className="xdapi-btn" title="返回 xd API 主页" onClick={goHome}>
          主页
        </button>
        <div className="xdapi-url" title={currentUrl}>
          {loading ? <span className="xdapi-dot" aria-hidden="true" /> : null}
          <span className="xdapi-url-text">{currentUrl}</span>
        </div>
        <a
          className="xdapi-btn xdapi-ext"
          href={currentUrl}
          target="_blank"
          rel="noopener noreferrer"
          title="在外部浏览器打开"
        >
          外部打开
        </a>
      </div>
      {loadError === undefined ? null : (
        <div className="xdapi-error" role="status">
          <span>{`加载失败：${loadError}`}</span>
          <button type="button" className="xdapi-btn" onClick={reloadPage}>重试</button>
        </div>
      )}
      <div className="xdapi-viewport-wrap">
        <div ref={viewportRef} className="xdapi-viewport" aria-label="xd API" />
        {crashed ? (
          <div className="xdapi-overlay">
            <p>内嵌页面进程已退出</p>
            <button type="button" className="btn btn-primary" onClick={() => { setRetryKey(n => n + 1) }}>
              重新加载
            </button>
          </div>
        ) : null}
      </div>
    </section>
  )
}
