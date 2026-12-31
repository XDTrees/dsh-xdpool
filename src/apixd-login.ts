/**
 * One-click apixd.top sign-in: clean window to pass CF + sign in, close, then read cookies offline.
 *
 * 三段式流程（替代旧版「带调试端口开窗 + 每 1.8s CDP 轮询 Cookie」）
 *  1. 干净窗口过盾：`launchCleanApixdWindow` 用系统 Chromium + 专用临时 `--user-data-dir`
 *     打开登录页，无 `--remote-debugging-port` / `--remote-debugging-pipe` / `--enable-automation`
 *     与 headless，全程不挂 CDP、不注入脚本。用户像普通浏览器一样完成 Cloudflare 校验与登录。
 *  2. 温和关闭并确认落盘：提示用户「完成登录后关闭该浏览器窗口」并等主进程退出；
 *     取消 / 超时 / 关闭晚到的孤儿窗口走 `closeCleanApixdWindow`（Windows 先发不带 `/F` 的
 *     WM_CLOSE 温和关闭，宽限超时才兜底强杀），并等 profile 锁释放。取消/超时绝不写凭据。
 *  3. 无网离线读票：进程退出后 `readOfflineApixdCookies` 用同一二进制与同一 profile 以
 *     `--headless=new --remote-debugging-port=0` 只开 `about:blank`，仅通过浏览器级 CDP 调
 *     `Storage.getCookies` 与 `Browser.getVersion` 读取并筛选 `apixd.top` Cookie，不请求 APIXD；
 *     读完后才由 Host 用既有 `readBootstrap` 校验会员与单账号归属，确认无误再写 `apixd.json`。
 *
 * WHAT IS NEVER DONE HERE
 *  - Cookie / `cf_clearance` / token 的值绝不写进日志、状态消息或报错（`verboseEvent` 只记阶段、
 *    Cookie 名称白名单与数量）。
 *  - 任何失败（取消、超时、无浏览器、离线读票失败、校验失败、绑定他人账号）都不覆盖已有会话。
 *  - 手动粘贴 Cookie 兜底入口始终在账号卡「无法自动获取？手动粘贴 Cookie」折叠区可用。
 *
 * @module dsh-xdpool/apixd-login
 */
import { APIXD_SITE, type ApixdBootstrap, type ApixdLoginState, type ApixdLoginStatus } from './apixd.ts'
import { readBootstrap, reconcileKeyOwnership } from './apixd-portal.ts'
import { readApixdSettingsSync, saveApixdSession } from './apixd-store.ts'
import {
  closeCleanApixdWindow,
  launchCleanApixdWindow,
  readOfflineApixdCookies,
  type CleanLoginWindow,
  type OfflineCookieRead,
} from './apixd-clean-browser.ts'
import { verboseEvent } from './verbose-log.ts'

/** Land on the key console after signing in: that is the next thing the card needs. */
const LOGIN_URL = `${APIXD_SITE}/sign-in?next=${encodeURIComponent('/console/keys')}`

/** Give up after five minutes: long enough for CF + an SMS code, short enough to not leak a window. */
const DEADLINE_MS = 5 * 60_000

/** How often the background run checks whether the user closed the window / cancelled. */
const TICK_MS = 150

/** Give the OS a moment after process exit before opening headless on the same profile. */
const EXIT_SETTLE_MS = 400

/** Dependency seams for offline tests; production callers use `startApixdLogin()` with no args. */
export interface ApixdLoginDeps {
  launch: (url: string) => CleanLoginWindow | Promise<CleanLoginWindow>
  close: (win: CleanLoginWindow, options: { cleanupProfile: boolean }) => Promise<unknown>
  readOffline: (win: CleanLoginWindow) => Promise<OfflineCookieRead>
  bootstrap: (session?: string) => Promise<ApixdBootstrap>
  saveSession: (cookie: string, memberId: number) => Promise<void>
  reconcile: () => Promise<unknown>
  readSettings: () => { memberId: number }
  deadlineMs: number
  tickMs: number
  settleMs: number
  sleep: (ms: number) => Promise<void>
  verbose: (stage: string, detail?: string) => void
}

interface LoginRun {
  status: ApixdLoginStatus
  window: CleanLoginWindow | undefined
  closedClean: boolean
  offlineInFlight: boolean
  cancelled: boolean
  abort: AbortController
  deps: ApixdLoginDeps
}

let run: LoginRun | undefined

function defaultVerbose(stage: string, detail?: string): void {
  verboseEvent({
    event: `apixd_login_${stage}`.slice(0, 48),
    channel: 'apixd',
    reason: stage.slice(0, 60),
    ...(detail === undefined ? {} : { detail: detail.slice(0, 160) }),
  })
}

function resolveDeps(partial?: Partial<ApixdLoginDeps>): ApixdLoginDeps {
  return {
    launch: url => launchCleanApixdWindow(url),
    close: (win, options) => closeCleanApixdWindow(win, options),
    readOffline: win => readOfflineApixdCookies(win),
    bootstrap: session => readBootstrap(session),
    saveSession: (cookie, memberId) => saveApixdSession(cookie, memberId),
    reconcile: () => reconcileKeyOwnership(),
    readSettings: () => readApixdSettingsSync(),
    deadlineMs: DEADLINE_MS,
    tickMs: TICK_MS,
    settleMs: EXIT_SETTLE_MS,
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    verbose: defaultVerbose,
    ...partial,
  }
}

/** Strip anything shaped like `name=value` and control characters before putting text in status. */
export function sanitizeLoginStatusMessage(text: string): string {
  return text
    .slice(0, 160)
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .replace(/[^\s=;\p{Script=Han}，。！？、]{2,64}=[^\s=;\p{Script=Han}，。！？、]{4,}/gu, '[redacted-cookie]')
    .replace(/\s+/gu, ' ')
    .trim()
}

/** Cookie 名称白名单摘要：只取合法 cookie 名字符集，绝不带值。 */
function cookieSummary(cookies: readonly { name: string }[]): string {
  const names = [...new Set(cookies.map(cookie => cookie.name).filter(name => /^[A-Za-z0-9_.-]{1,40}$/.test(name)))]
  const shown = names.slice(0, 8).join(',')
  return `cookieCount=${String(cookies.length)}${shown === '' ? '' : ` names=${shown}`}${names.length > 8 ? '...' : ''}`
}

/**
 * Close at most once per window (idempotent). `cleanupProfile=true` removes the throwaway
 * profile dir AFTER the browser exits — never while a browser is using it, and never the user's profile.
 */
async function closeWindowOnce(current: LoginRun, cleanupProfile: boolean): Promise<void> {
  const win = current.window
  if (win === undefined || current.closedClean) return
  current.closedClean = true
  try {
    await current.deps.close(win, { cleanupProfile })
  } catch {
    // Cleanup failure never masks the outcome and never touches saved credentials.
  }
}

function publish(current: LoginRun, state: ApixdLoginState, message: string): void {
  if (run !== current || current.cancelled) return
  current.status = { state, message, startedAt: current.status.startedAt }
}

async function finish(current: LoginRun, state: ApixdLoginState, message: string): Promise<void> {
  if (run !== current || current.cancelled) return
  await closeWindowOnce(current, true)
  publish(current, state, message)
}

/** The status the card polls. `idle` when no window has been opened this run. */
export function readApixdLoginStatus(): ApixdLoginStatus {
  return run?.status ?? { state: 'idle', message: '', startedAt: 0 }
}

/**
 * Open the clean window and drive the three-stage capture in the background.
 * Calling it twice while a run is active does not open a second window.
 */
export async function startApixdLogin(overrides?: Partial<ApixdLoginDeps>): Promise<ApixdLoginStatus> {
  if (run !== undefined && (run.status.state === 'launching' || run.status.state === 'waiting')) return run.status
  const current: LoginRun = {
    status: { state: 'launching', message: '正在打开干净的普通登录窗口…', startedAt: Date.now() },
    window: undefined,
    cancelled: false,
    closedClean: false,
    offlineInFlight: false,
    abort: new AbortController(),
    deps: resolveDeps(overrides),
  }
  run = current
  void drive(current)
  return current.status
}

async function drive(current: LoginRun): Promise<void> {
  const { deps } = current
  let win: CleanLoginWindow
  try {
    win = await deps.launch(LOGIN_URL)
  } catch (error: unknown) {
    if (current.cancelled || run !== current) return
    deps.verbose('launch_failed')
    await finish(current, 'error', `${sanitizeLoginStatusMessage(error instanceof Error ? error.message : String(error)) || '浏览器启动失败'}（可在下方手动粘贴 Cookie）`)
    return
  }
  current.window = win
  /**
   * THE ORPHAN WINDOW (kept from the B3 fix): a cancel or supersede that landed
   * while the browser was starting wins; the late window is gently closed and
   * never read from or allowed to overwrite saved credentials.
   */
  if (current.cancelled || run !== current || current.abort.signal.aborted) {
    await closeWindowOnce(current, true)
    return
  }
  current.status = {
    state: 'waiting',
    message: '登录窗口已打开（无调试参数的普通浏览器）。完成 Cloudflare 校验与登录后，请直接关闭该浏览器窗口；关闭后会自动离线读取 Cookie 并写入本机。',
    startedAt: current.status.startedAt,
  }
  deps.verbose('clean_launch', 'stage1 clean browser launched without debug flags')

  // 阶段 2：等用户自己关窗（主进程退出）；取消与超时走温和关闭。
  const deadline = Date.now() + deps.deadlineMs
  while (!win.isExited()) {
    if (current.cancelled || run !== current || current.abort.signal.aborted) {
      await closeWindowOnce(current, true)
      return
    }
    if (Date.now() >= deadline) {
      deps.verbose('timeout', 'stage2 window deadline elapsed before close')
      await finish(current, 'timeout', '等待超时，已温和关闭登录窗口，原有凭据未改动。可重试，或在下方手动粘贴 Cookie')
      return
    }
    await deps.sleep(Math.min(deps.tickMs, Math.max(20, deadline - Date.now())))
  }

  deps.verbose('window_exit', 'stage2 main browser process exited; waiting for profile flush/locks')
  // 通过 closeClean 在「不动临时 profile 文件」的前提下确认退出与文件锁释放。
  if (!current.closedClean) {
    try {
      await deps.close(win, { cleanupProfile: false })
    } catch {
      // Lock release is best-effort; stage 3 also checks profile locks with a timeout.
    }
  }
  if (deps.settleMs > 0) await deps.sleep(deps.settleMs)
  if (current.cancelled || run !== current || current.abort.signal.aborted) {
    await closeWindowOnce(current, true)
    return
  }

  // 阶段 3：无头 `about:blank` 离线读 Cookie —— 此阶段本身绝不请求 APIXD。
  current.status = {
    state: 'waiting',
    message: '窗口已关闭，正在用同一 profile 以无头模式离线读取本地 Cookie（不访问 apixd 页面）…',
    startedAt: current.status.startedAt,
  }
  deps.verbose('offline_read_start', 'stage3 headless about:blank offline cookie read starting')

  let offline: OfflineCookieRead
  current.offlineInFlight = true
  try {
    offline = await deps.readOffline(win)
  } catch (error: unknown) {
    deps.verbose('offline_read_failed')
    await closeWindowOnce(current, true)
    if (current.cancelled || run !== current) return
    const detail = sanitizeLoginStatusMessage(error instanceof Error ? error.message : String(error))
    const reason = detail !== '' ? detail : '离线读取本地 Cookie 失败'
    await finish(current, 'error', reason.includes('手动粘贴') ? reason : `${reason}；原有凭据未改动，可在下方手动粘贴 Cookie`)
    return
  } finally {
    current.offlineInFlight = false
  }
  await closeWindowOnce(current, true) // Cookie 已在内存，立即清理磁盘上的临时 profile
  deps.verbose('offline_read_ok', cookieSummary(offline.cookies))
  if (current.cancelled || run !== current) return

  if (offline.cookieHeader.trim() === '' || offline.cookies.length === 0) {
    await finish(current, 'closed', '窗口已关闭，本地未读取到 apixd.top 会话 Cookie，原有凭据未改动。可重试，或在下方手动粘贴 Cookie')
    return
  }

  // Host 侧一次性验证会员与单账号归属（与手动粘贴 Cookie 的门槛一致），通过前绝不覆盖旧会话。
  const header = offline.cookieHeader
  let bootstrap: ApixdBootstrap
  try {
    bootstrap = await deps.bootstrap(header)
  } catch {
    deps.verbose('validate_failed', 'bootstrap request failed after offline read')
    await finish(current, 'error', `已离线读取到 ${String(offline.cookies.length)} 个 apixd.top Cookie，但后端会话校验请求失败（网络异常或网关风控），原有凭据未改动。可重试，或在下方手动粘贴 Cookie`)
    return
  }
  if (current.cancelled || run !== current) return
  if (bootstrap.memberId <= 0) {
    await finish(current, 'error', '已离线读取到 Cookie，但 apixd 未返回有效会员信息（会话可能未生效），原有凭据未改动。可重试，或在下方手动粘贴 Cookie')
    return
  }

  const bound = deps.readSettings().memberId
  if (bound > 0 && bound !== bootstrap.memberId) {
    await finish(current, 'error', '这个窗口登录的是另一个 apixd 账号。本插件只支持单账号：请先在账号卡里「退出本地会话」，再重新登录并绑定。')
    return
  }

  try {
    await deps.saveSession(header, bootstrap.memberId)
  } catch {
    await finish(current, 'error', '会话保存到本地文件失败，原有凭据未改动。可重试，或在下方手动粘贴 Cookie')
    return
  }
  try { await deps.reconcile() } catch { /* keys cache reconcile never un-saves a stored session */ }
  deps.verbose('saved', `member saved; ${cookieSummary(offline.cookies)}`)
  await finish(current, 'ok', '已通过干净窗口登录并离线读取 apixd Cookie，自动写入本机')
}

/** Close the window early (gently, never discarding existing stored credentials). Idempotent. */
export async function cancelApixdLogin(): Promise<ApixdLoginStatus> {
  if (run === undefined) return readApixdLoginStatus()
  const current = run
  current.cancelled = true
  current.abort.abort()
  current.status = { state: 'closed', message: '已取消登录', startedAt: current.status.startedAt }
  if (current.window !== undefined && !current.offlineInFlight) await closeWindowOnce(current, true)
  return current.status
}

/** Test-only reset so module-level run state never leaks between test cases. */
export function resetApixdLoginForTests(): void {
  if (run !== undefined) {
    run.cancelled = true
    run.abort.abort()
  }
  run = undefined
}
