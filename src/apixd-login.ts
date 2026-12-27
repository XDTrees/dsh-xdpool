/**
 * One-click apixd.top sign-in: open a window, read the session out, close it.
 *
 * WHY THE CARD NO LONGER ASKS FOR A COOKIE
 *
 * `apixd` keeps its session in an HttpOnly cookie, so a user told to "copy the
 * Cookie" is being asked to open devtools and read something the page hides on
 * purpose. The rest of the pool already solved this: {@link ./browser-login.ts}
 * starts a throwaway browser window, waits, and reads the jar over the DevTools
 * protocol. This module is only the apixd-specific policy on top of it —
 * which URL to open, when a session counts as real, and how long to wait.
 *
 * WHAT IS NEVER DONE HERE
 *
 *  - No cookie is logged, echoed, or put in an error message. The only thing
 *    that leaves this module is a state token plus a fixed sentence.
 *  - No storage boundary changes: the value goes to `apixd.json` through
 *    `saveApixdSession()`, exactly like a pasted one did.
 *  - The vendor's sign-in page is the user's own page in the user's own
 *    throwaway profile. Nothing is typed on their behalf.
 *
 * @module dsh-xdpool/apixd-login
 */
import { APIXD_SITE, type ApixdLoginState, type ApixdLoginStatus } from './apixd.ts'
import { readBootstrap, reconcileKeyOwnership } from './apixd-portal.ts'
import { readApixdSettingsSync, saveApixdSession } from './apixd-store.ts'
import { closeLoginBrowser, launchLoginBrowser, readBrowserCookies, type BrowserSession } from './browser-login.ts'

/** Land on the key console after signing in: that is the next thing the card needs. */
const LOGIN_URL = `${APIXD_SITE}/sign-in?next=${encodeURIComponent('/console/keys')}`

/** How often the browser's jar is read. The user is mid-login; under 2s feels instant. */
const POLL_MS = 1_800

/** Give up after five minutes: long enough for an SMS code, short enough to not leak a window. */
const DEADLINE_MS = 5 * 60_000

/** Re-ask `/bootstrap` about an UNCHANGED jar at most this often. */
const RECHECK_MS = 10_000

interface LoginRun {
  status: ApixdLoginStatus
  session?: BrowserSession | undefined
  cancelled: boolean
  closed: boolean
}

let run: LoginRun | undefined

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function shortMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.slice(0, 160)
}

/** Close a window without letting a failure here mask why the run ended. */
async function closeQuietly(session: BrowserSession): Promise<void> {
  try {
    await closeLoginBrowser(session)
  } catch {
    // The profile sweep collects whatever this could not remove.
  }
}

/**
 * The only way a run ends: publish the state, then make sure the window is gone.
 *
 * A CANCELLED or SUPERSEDED run publishes nothing. `cancelApixdLogin()` has
 * already written `closed`, and a newer run owns `run.status`; letting a late
 * `finish()` write here is how a cancelled login reported success one second
 * later, or how an orphaned drive() repainted a run nobody was polling.
 */
function finish(current: LoginRun, state: ApixdLoginState, message: string): void {
  const session = current.session
  current.session = undefined
  if (session !== undefined) void closeQuietly(session)
  if (run !== current || current.cancelled) return
  current.status = { state, message, startedAt: current.status.startedAt }
}

/** The status the card polls. `idle` when no window has been opened this run. */
export function readApixdLoginStatus(): ApixdLoginStatus {
  return run?.status ?? { state: 'idle', message: '', startedAt: 0 }
}

/**
 * Open the window and drive the capture in the background.
 *
 * Returns as soon as the window is requested, because the browser takes a
 * second to appear and the card wants to start polling immediately. Calling it
 * twice does not open a second window: an in-flight run is returned as-is.
 */
export async function startApixdLogin(): Promise<ApixdLoginStatus> {
  if (run !== undefined && (run.status.state === 'launching' || run.status.state === 'waiting')) return run.status
  const current: LoginRun = {
    status: { state: 'launching', message: '正在打开登录窗口…', startedAt: Date.now() },
    cancelled: false,
    closed: false,
  }
  run = current
  void drive(current)
  return current.status
}

async function drive(current: LoginRun): Promise<void> {
  let session: BrowserSession
  try {
    session = await launchLoginBrowser(LOGIN_URL, 'apixd')
  } catch (error: unknown) {
    // A cancel that landed while the browser was starting wins over the launch
    // failure: publishing "error" here would contradict the "已取消登录" the
    // card is already showing.
    if (current.cancelled || run !== current) return
    finish(current, 'error', shortMessage(error))
    return
  }
  /**
   * THE ORPHAN WINDOW
   *
   * `launchLoginBrowser()` is not instant — it spawns a browser and waits for
   * its DevTools port, which takes a second or more. A cancel during that wait
   * finds `current.session` still undefined, so `cancelApixdLogin()` has nothing
   * to close; the old code then stored the session, hit `if (current.cancelled)
   * return` on the first loop pass, and left a visible browser window behind
   * with nobody watching it. A run superseded by a second "start" leaked the
   * same way. Both are closed here before anything else happens.
   */
  if (current.cancelled || run !== current) {
    await closeQuietly(session)
    return
  }
  // The user closing the window is a normal ending, not an error: the child is
  // detached, so its exit event is the only signal we get.
  session.child.on('exit', () => { current.closed = true })
  current.session = session
  current.status = {
    state: 'waiting',
    message: '窗口已打开。在窗口里登录 apixd.top，成功后会自动写入本机并关窗。',
    startedAt: current.status.startedAt,
  }

  const deadline = Date.now() + DEADLINE_MS
  let triedHeader = ''
  let triedAt = 0
  while (Date.now() < deadline) {
    if (current.cancelled) {
      // The cancel already closed the window; this loop only has to stop.
      current.session = undefined
      return
    }
    if (current.closed) {
      finish(current, 'closed', '登录窗口已关闭，未检测到 apixd 会话')
      return
    }
    try {
      const cookies = await readBrowserCookies(session, APIXD_SITE)
      const header = cookies
        .filter(cookie => cookie.name !== '' && cookie.value !== '')
        .map(cookie => `${cookie.name}=${cookie.value}`)
        .join('; ')
      // The jar changes the instant the sign-in completes, so a new header is
      // validated immediately; an unchanged one is only re-checked every 10s.
      // That keeps a five-minute wait to ~60 upstream reads instead of ~170.
      if (header !== '' && (header !== triedHeader || Date.now() - triedAt > RECHECK_MS)) {
        triedHeader = header
        triedAt = Date.now()
        const bootstrap = await readBootstrap(header)
        if (bootstrap.memberId > 0) {
          /*
           * SINGLE ACCOUNT, ENFORCED AT THE DOOR.
           *
           * A window can be used to sign in as somebody else. Capturing that
           * session on top of an existing binding would silently turn this lane
           * into the multi-account pool it deliberately is not — and the two
           * accounts' keys would then compete for the same local slot. So the
           * capture is refused with the one action that makes it legal, and the
           * window is closed like any other ending.
           */
          const bound = readApixdSettingsSync().memberId
          if (bound > 0 && bound !== bootstrap.memberId) {
            finish(current, 'error', '这个窗口登录的是另一个 apixd 账号。本插件只支持单账号：请先在账号卡里「退出本地会话」，再重新登录并绑定。')
            return
          }
          await saveApixdSession(header, bootstrap.memberId)
          // Keys left over from a previous account are dropped now, before any
          // request can reach the vendor with them.
          await reconcileKeyOwnership()
          finish(current, 'ok', '已自动获取 apixd 会话并写入本机')
          return
        }
      }
    } catch {
      // Between navigations, or the vendor's page was briefly unreachable.
      // Neither means "wrong password", so the loop simply tries again.
    }
    await sleep(POLL_MS)
  }
  finish(current, 'timeout', '等待超时。可以重试，或在下方手动粘贴 Cookie')
}

/** Close the window early. Idempotent, and safe when nothing is running. */
export async function cancelApixdLogin(): Promise<ApixdLoginStatus> {
  if (run === undefined) return readApixdLoginStatus()
  run.cancelled = true
  const session = run.session
  run.session = undefined
  if (session !== undefined) await closeQuietly(session)
  run.status = { state: 'closed', message: '已取消登录', startedAt: run.status.startedAt }
  return run.status
}
