/**
 * APIXD 三段式登录的浏览器侧实现：干净窗口过盾 + 无网离线读 Cookie。
 *
 * 为什么不复用 `browser-login.ts`
 *  - `browser-login.ts` 一启动就带 `--remote-debugging-port=0`，会被 Cloudflare
 *    当作自动化调试浏览器弹回；APIXD 只需要 Cookie（HttpOnly 会话 Cookie 与
 *    `cf_clearance`），不需要 `localStorage` 或页内 `Runtime.evaluate`。
 *  - `browser-login.ts` 还被 astudio / autoclaw / baizhi / magicrew / monkeycode
 *    依赖（其中有的必须读 localStorage），因此保持它原样，APIXD 单独走这里。
 *
 * 安全边界
 *  - 阶段 1（用户过盾 + 登录）：系统 Chromium 二进制 + 专用临时 `--user-data-dir`，
 *    绝不传调试端口、`--remote-debugging-pipe`、`--enable-automation`、headless，
 *    全程不挂载 CDP、不注入任何脚本。
 *  - 阶段 2（温和关闭 + 确认退出）：用户自己关窗；取消/超时时在 Windows 上先用
 *    不带 `/F` 的 `taskkill /T` 发 WM_CLOSE 温和关闭（给 Cookie SQLite 留 flush 机会），
 *    超时后才兜底强杀，并等待主进程退出、锁文件释放。
 *  - 阶段 3（离线读票）：主进程退出后，同一二进制 + 同一 `--user-data-dir` 以
 *    `--headless=new --remote-debugging-port=0` 打开 `about:blank`（绝不导航 APIXD），
 *    连浏览器级 WS 只调 `Browser.getVersion` 与 `Storage.getCookies`，严禁
 *    `Runtime.enable` / `Runtime.evaluate` / `Page.*` / `Network.*`。读完即关并清理临时目录。
 *  - 任何错误消息都不拼接 Cookie 原文；本模块只返回结构化的 Cookie 字段，不落日志。
 *
 * @module dsh-xdpool/apixd-clean-browser
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { basename, join } from 'node:path'
import { chromiumCandidates, preferredLoginBrowser } from './default-browser.ts'
import { pluginDataDir } from './ignored.ts'

export const APIXD_LOGIN_SITE = 'https://apixd.top'
const APIXD_DOMAIN = 'apixd.top'

/** 等待无头浏览器写出调试端口的上限。 */
const DEFAULT_PORT_TIMEOUT_MS = 15_000
/** 单次 CDP 命令超时。 */
const DEFAULT_CDP_TIMEOUT_MS = 10_000
/** 温和关闭（WM_CLOSE / SIGTERM）的默认宽限时间，超时才强杀。 */
const DEFAULT_CLOSE_GRACE_MS = 8_000
/** 主进程退出后等 profile 文件锁释放的尽力而为上限。 */
const DEFAULT_LOCK_WAIT_MS = 3_000

export interface CleanLoginWindow {
  exe: string
  dir: string
  child: ChildProcess
  isExited: () => boolean
}

export interface OfflineCookieItem {
  name: string
  value: string
  domain: string
}

export interface OfflineCookieRead {
  cookies: OfflineCookieItem[]
  cookieHeader: string
  /** 来自 `Browser.getVersion`；仅内存返回，调用方未持久化也不写日志。 */
  userAgent?: string
}

/** 最小 WebSocket 结构接口，便于离线测试注入纯内存假实现。 */
export interface MinimalCdpSocket {
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void
  send(data: string): void
  close(): void
}

export type WebSocketFactory = (url: string) => MinimalCdpSocket

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { windowsHide: boolean },
  callback: (error: unknown) => void,
) => unknown

const defaultExecFile: ExecFileLike = (file, args, options, callback) => {
  execFile(file, [...args], options, (error) => callback(error))
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isChildExited(child: ChildProcess, flag: boolean): boolean {
  return flag || child.exitCode !== null || child.signalCode !== null
}

function trackChildExit(child: ChildProcess): { isExited: () => boolean } {
  let exited = child.exitCode !== null || child.signalCode !== null
  // 监听 error 防止异步 spawn ENOENT 触发未捕获异常；错误由后续退出/端口超时判定呈现。
  child.on('error', () => { exited = exited || child.exitCode !== null })
  child.on('exit', () => { exited = true })
  child.on('close', () => { exited = true })
  return { isExited: () => isChildExited(child, exited) }
}

/** 判断一个可执行文件是否属于 Chromium 系（排除默认浏览器是 Firefox/Safari 的情况）。 */
export function isChromiumBrowserExecutable(exePath: string): boolean {
  const base = basename(exePath).toLowerCase()
  return /chrome|chromium|msedge|edge|brave|vivaldi|360se|360chrome|qqbrowser|quark/.test(base)
}

/** 沿用仓库既有浏览器发现逻辑，但确保拿到的是 Chromium 系二进制。 */
export function defaultApixdBrowserExe(): string | undefined {
  const preferred = preferredLoginBrowser()?.path
  if (preferred !== undefined && isChromiumBrowserExecutable(preferred)) return preferred
  const chromium = chromiumCandidates()[0]?.path
  if (chromium !== undefined) return chromium
  return preferred
}

function defaultProfilesRoot(): string {
  return join(pluginDataDir(), 'login-profiles')
}

/** 清理超过 2 小时的遗留登录 profile（只动 `login-profiles` 下以 `apixd-` 开头的子目录）。 */
export function sweepApixdLoginProfiles(profileRoot: string = defaultProfilesRoot(), maxAgeMs = 2 * 3_600_000): void {
  try {
    for (const name of readdirSync(profileRoot)) {
      if (!name.startsWith('apixd-')) continue
      const path = join(profileRoot, name)
      try {
        if (!statSync(path).isDirectory()) continue
        if (Date.now() - statSync(path).mtimeMs < maxAgeMs) continue
        rmSync(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
      } catch {
        // 仍被占用的目录留给下一次清理。
      }
    }
  } catch {
    // 根目录不存在属正常情况。
  }
}

/**
 * 删除本次专用的临时 profile 目录。
 * 双重保护：只删路径 basename 以 `apixd-` 开头的目录，绝不可能误删用户日常主浏览器 profile。
 */
export function cleanupApixdProfileDir(dir: string): void {
  if (!basename(dir).startsWith('apixd-')) return
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
  } catch {
    // Windows 下若文件锁稍晚释放，由下一次 sweep 回收。
  }
}

/** 阶段 1 干净窗口启动参数：无任何调试/自动化旗标。 */
export function cleanWindowArgs(dir: string, url: string): string[] {
  return [
    `--user-data-dir=${dir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    '--disable-sync',
    '--disable-extensions',
    url,
  ]
}

/** 阶段 3 无头离线读取参数：headless=new + 随机调试端口 + 只打开 about:blank。 */
export function offlineHeadlessArgs(dir: string): string[] {
  return [
    `--user-data-dir=${dir}`,
    '--headless=new',
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    '--disable-sync',
    '--disable-extensions',
    'about:blank',
  ]
}

/**
 * 阶段 1：启动普通干净浏览器窗口（用户专用临时 profile），不连 CDP。
 */
export function launchCleanApixdWindow(
  url: string,
  options: {
    exe?: string | undefined
    profileRoot?: string | undefined
    spawnImpl?: typeof spawn | undefined
  } = {},
): CleanLoginWindow {
  const exe = options.exe ?? defaultApixdBrowserExe()
  if (exe === undefined) {
    throw new Error('这台机器上没找到 Chrome / Edge / Brave / Chromium 浏览器；可重试，或在下方手动粘贴 Cookie')
  }
  const root = options.profileRoot ?? defaultProfilesRoot()
  if (options.profileRoot === undefined) sweepApixdLoginProfiles(root)
  mkdirSync(root, { recursive: true })
  const dir = join(root, `apixd-${String(Date.now())}-${Math.random().toString(16).slice(2, 8)}`)
  mkdirSync(dir, { recursive: true })
  for (const stale of ['DevToolsActivePort', 'SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try { unlinkSync(join(dir, stale)) } catch { /* fresh dir: absent */ }
  }

  const spawnImpl = options.spawnImpl ?? spawn
  let child: ChildProcess
  try {
    child = spawnImpl(exe, cleanWindowArgs(dir, url), {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    })
    child.unref()
  } catch (error: unknown) {
    cleanupApixdProfileDir(dir)
    throw new Error(`浏览器启动失败：${error instanceof Error ? error.message : String(error)}`)
  }
  const tracker = trackChildExit(child)
  return { exe, dir, child, isExited: tracker.isExited }
}

/** 判断 profile 下常见的进程锁文件是否仍在。 */
function profileLockPresent(dir: string): boolean {
  for (const name of ['SingletonLock', 'SingletonSocket', 'lockfile']) {
    if (existsSync(join(dir, name))) return true
  }
  return false
}

/**
 * 阶段 2（或取消/超时）：温和关闭浏览器并等主进程退出，然后（可选）清理临时 profile。
 *
 * 返回 true 表示进程已退出；`cleanupProfile=false` 用于「用户关窗后还要读 profile 里的 Cookie」
 * 的场景，临时目录留到阶段 3 读完后再删。
 */
export async function closeCleanApixdWindow(
  win: CleanLoginWindow,
  options: {
    timeoutMs?: number
    pollMs?: number
    platform?: NodeJS.Platform
    execFileImpl?: ExecFileLike
    cleanupProfile?: boolean
    lockWaitMs?: number
  } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLOSE_GRACE_MS
  const pollMs = options.pollMs ?? 100
  const platform = options.platform ?? process.platform
  const execImpl = options.execFileImpl ?? defaultExecFile
  const pid = win.child.pid

  if (!win.isExited()) {
    // 第一信号：温和关闭（Windows 不带 /F 发 WM_CLOSE，给 SQLite Cookie 落盘机会）。
    if (platform === 'win32' && pid !== undefined) {
      try { execImpl('taskkill', ['/PID', String(pid), '/T'], { windowsHide: true }, () => { /* 已退出时忽略 */ }) } catch { /* ignore */ }
    } else {
      try { win.child.kill('SIGTERM') } catch { /* already gone */ }
    }
    const deadline = Date.now() + timeoutMs
    while (!win.isExited() && Date.now() < deadline) await sleep(pollMs)

    // 第二兜底：宽限期满仍未退出才强杀，避免留孤儿窗口。
    if (!win.isExited()) {
      if (platform === 'win32' && pid !== undefined) {
        try { execImpl('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => { /* ignore */ }) } catch { /* ignore */ }
      }
      try { win.child.kill() } catch { /* ignore */ }
      const hardDeadline = Date.now() + 2_000
      while (!win.isExited() && Date.now() < hardDeadline) await sleep(pollMs)
    }
  }

  // 确认主进程退出后，再给文件锁释放留一点有界时间（尽力而为，超时不硬拦）。
  if (win.isExited()) {
    const lockDeadline = Date.now() + (options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS)
    while (profileLockPresent(win.dir) && Date.now() < lockDeadline) await sleep(pollMs)
  }

  if (options.cleanupProfile !== false && win.isExited()) cleanupApixdProfileDir(win.dir)
  return win.isExited()
}

/** 等待 `DevToolsActivePort` 写出，返回端口与浏览器级 WS 路径。 */
async function waitForDevToolsPort(
  dir: string,
  timeoutMs: number,
  isExited: () => boolean,
): Promise<{ port: number; browserPath: string }> {
  const file = join(dir, 'DevToolsActivePort')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const lines = readFileSync(file, 'utf8').split('\n').map(line => line.trim())
      const port = Number(lines[0] ?? '')
      const wsPath = lines[1] ?? ''
      if (Number.isInteger(port) && port > 0 && port < 65_536 && wsPath.startsWith('/devtools/browser/')) {
        return { port, browserPath: wsPath }
      }
    } catch {
      // 还没写出。
    }
    if (isExited()) break
    await sleep(100)
  }
  throw new Error(
    '无头离线读取 Cookie 失败：调试端口未就绪（可能被安全软件拦截或 profile 锁未释放）。'
      + '请重试一键登录，或在下方手动粘贴 Cookie',
  )
}

function openBrowserSocket(factory: WebSocketFactory, url: string, timeoutMs: number): Promise<MinimalCdpSocket> {
  return new Promise((resolve, reject) => {
    const socket = factory(url)
    const timer = setTimeout(() => { reject(new Error('离线读取 CDP 连接超时')) }, timeoutMs)
    socket.addEventListener('open', () => {
      clearTimeout(timer)
      resolve(socket)
    })
    socket.addEventListener('error', () => {
      clearTimeout(timer)
      reject(new Error('离线读取 CDP 连接失败'))
    })
  })
}

/** 在已打开的浏览器级 WS 上发一条 CDP 命令；只由本模块内部调用白名单命令。 */
function callBrowserCdp(
  socket: MinimalCdpSocket,
  id: number,
  method: 'Browser.getVersion' | 'Storage.getCookies',
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`离线读取 CDP ${method} 超时`)), timeoutMs)
    socket.addEventListener('message', (event) => {
      let message: { id?: number; error?: { message?: string }; result?: Record<string, unknown> }
      try {
        message = JSON.parse(String(event.data ?? '')) as typeof message
      } catch {
        return
      }
      if (message.id !== id) return
      clearTimeout(timer)
      if (message.error !== undefined) {
        // CDP 协议错误文本不含 Cookie；仍做长度截断与键值对脱敏兜底。
        const safe = (message.error.message ?? 'CDP error').replace(/[^\s=;]{1,48}=[^\s;]{4,}/gu, '[redacted]').slice(0, 60)
        reject(new Error(`${method} 被拒绝（${safe}）`))
      } else {
        resolve(message.result ?? {})
      }
    })
    try {
      socket.send(JSON.stringify(method === 'Storage.getCookies' ? { id, method, params: {} } : { id, method }))
    } catch {
      clearTimeout(timer)
      reject(new Error(`离线读取发送 ${method} 失败`))
    }
  })
}

/** 按 APIXD 域名筛选 Cookie，剔除空值与会破坏 Cookie 头的分隔/换行字符。 */
export function filterApixdCookies(raw: readonly unknown[]): OfflineCookieItem[] {
  const out: OfflineCookieItem[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const name = typeof record['name'] === 'string' ? record['name'] : ''
    const value = typeof record['value'] === 'string' ? record['value'] : ''
    const domain = typeof record['domain'] === 'string' ? record['domain'].trim().toLowerCase() : ''
    if (name === '' || value === '') continue
    const bareDomain = domain.replace(/^\./, '')
    if (bareDomain !== APIXD_DOMAIN && !bareDomain.endsWith(`.${APIXD_DOMAIN}`)) continue
    if (/[\s;=\u0000-\u001f]/u.test(name)) continue
    if (/[;\u0000-\u001f]/u.test(value)) continue
    out.push({ name, value, domain })
  }
  return out
}

/**
 * 阶段 3：无网离线读取 Cookie（绝不导航 APIXD，绝不发 Runtime.enable）。
 *
 * 调用前提：阶段 1 主浏览器进程已退出（本函数也会硬校验，未退出直接拒绝以免争用 profile 锁）。
 */
export async function readOfflineApixdCookies(
  win: CleanLoginWindow,
  options: {
    spawnImpl?: typeof spawn
    webSocketFactory?: WebSocketFactory
    portTimeoutMs?: number
    cdpTimeoutMs?: number
    lockWaitMs?: number
  } = {},
): Promise<OfflineCookieRead> {
  if (!win.isExited()) {
    throw new Error('登录浏览器尚未退出，拒绝并发读取同一 profile（请先关闭登录窗口）')
  }
  // 清掉上一轮可能残留的通信文件，保证读到的是本次无头进程写出的端口。
  try { unlinkSync(join(win.dir, 'DevToolsActivePort')) } catch { /* absent */ }
  // 等待上一进程遗留的 profile 锁文件释放（有界，超时不硬拦，由端口就绪结果给出明确报错）。
  const lockDeadline = Date.now() + (options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS)
  while (profileLockPresent(win.dir) && Date.now() < lockDeadline) await sleep(100)

  const spawnImpl = options.spawnImpl ?? spawn
  const wsFactory: WebSocketFactory = options.webSocketFactory ?? ((url) => new WebSocket(url) as unknown as MinimalCdpSocket)
  const portTimeoutMs = options.portTimeoutMs ?? DEFAULT_PORT_TIMEOUT_MS
  const cdpTimeoutMs = options.cdpTimeoutMs ?? DEFAULT_CDP_TIMEOUT_MS

  let headless: ChildProcess
  try {
    headless = spawnImpl(win.exe, offlineHeadlessArgs(win.dir), {
      stdio: 'ignore',
      windowsHide: true,
      detached: false,
    })
  } catch (error: unknown) {
    throw new Error(`无头离线浏览器启动失败：${error instanceof Error ? error.message.slice(0, 80) : 'spawn error'}，可改用下方手动粘贴 Cookie`)
  }
  const tracker = trackChildExit(headless)
  let socket: MinimalCdpSocket | undefined
  try {
    const { port, browserPath } = await waitForDevToolsPort(win.dir, portTimeoutMs, tracker.isExited)
    socket = await openBrowserSocket(wsFactory, `ws://127.0.0.1:${String(port)}${browserPath}`, cdpTimeoutMs)
    // 严格白名单：只调 Browser.getVersion 与 Storage.getCookies，连的是浏览器级 target（非页面）。
    const version = await callBrowserCdp(socket, 1, 'Browser.getVersion', cdpTimeoutMs)
    const cookieReply = await callBrowserCdp(socket, 2, 'Storage.getCookies', cdpTimeoutMs)
    const rawCookies = Array.isArray(cookieReply['cookies']) ? cookieReply['cookies'] as unknown[] : []
    const cookies = filterApixdCookies(rawCookies)
    const cookieHeader = cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ')
    const userAgent = typeof version['userAgent'] === 'string' ? version['userAgent'] : undefined
    return { cookies, cookieHeader, ...(userAgent === undefined ? {} : { userAgent }) }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes('手动粘贴 Cookie')) throw error
    throw new Error(`离线读取本地 Cookie 失败（${message.slice(0, 100)}）；原有凭据未改动，可重试或在下方手动粘贴 Cookie`)
  } finally {
    if (socket !== undefined) {
      try { socket.close() } catch { /* ignore */ }
    }
    if (!tracker.isExited()) {
      try { headless.kill() } catch { /* already exited */ }
      const killDeadline = Date.now() + 2_000
      while (!tracker.isExited() && Date.now() < killDeadline) await sleep(50)
    }
    // 清理临时调试通信文件（调用方负责后续清理整个临时 profile 目录）。
    try { unlinkSync(join(win.dir, 'DevToolsActivePort')) } catch { /* already gone */ }
  }
}
