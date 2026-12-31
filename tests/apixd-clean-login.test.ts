/**
 * APIXD 三段式登录（干净窗口过盾 + 温和关闭 + 无网离线读 Cookie）的离线单测。
 *
 * 全部使用 `tmpdir()` + 假子进程 / 假 CDP WebSocket：绝不启动真实浏览器、绝不联网访问 APIXD、
 * 绝不读取或覆盖任何真实账号凭据。重点钉死：
 *  - 阶段 1 启动参数不含任何调试/自动化旗标；
 *  - 阶段 3 只开 `about:blank`、使用 `--headless=new --remote-debugging-port=0`、
 *    CDP 只发 `Browser.getVersion` 与 `Storage.getCookies`（绝不发 `Runtime.enable`）、按域名筛 Cookie；
 *  - 取消 / 超时 / 读取失败绝不损毁既有凭据；
 *  - verbose 日志只含 Cookie 名称与计数，零 Cookie 值泄漏。
 */
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApixdBootstrap } from '../src/apixd.ts'
import { readApixdSettingsSync, saveApixdSession } from '../src/apixd-store.ts'
import {
  cancelApixdLogin,
  readApixdLoginStatus,
  resetApixdLoginForTests,
  sanitizeLoginStatusMessage,
  startApixdLogin,
  type ApixdLoginDeps,
} from '../src/apixd-login.ts'
import {
  cleanWindowArgs,
  closeCleanApixdWindow,
  launchCleanApixdWindow,
  offlineHeadlessArgs,
  readOfflineApixdCookies,
  type CleanLoginWindow,
  type MinimalCdpSocket,
} from '../src/apixd-clean-browser.ts'

const verboseMock = vi.hoisted(() => ({ events: [] as Record<string, unknown>[] }))

vi.mock('../src/verbose-log.ts', () => ({
  verboseEvent: (input: Record<string, unknown>) => { verboseMock.events.push(input) },
}))

class FakeChild extends EventEmitter {
  pid = 4242
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  killed = false
  unrefCalled = false
  killSignals: (string | number | undefined)[] = []

  unref(): void { this.unrefCalled = true }

  kill(signal?: string | number): boolean {
    this.killed = true
    this.killSignals.push(signal)
    if (this.exitCode === null) {
      this.exitCode = 0
      queueMicrotask(() => this.emit('exit', 0, null))
    }
    return true
  }

  simulateExit(code = 0): void {
    this.exitCode = code
    this.emit('exit', code, null)
  }
}

interface FakeSpawnCall {
  exe: string
  args: string[]
  options: Record<string, unknown>
  child: FakeChild
}

function makeWindowIn(root: string, name = `apixd-unit-${Date.now()}-${Math.random().toString(16).slice(2, 7)}`):
  { win: CleanLoginWindow; child: FakeChild } {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  const child = new FakeChild()
  let exited = false
  child.on('exit', () => { exited = true })
  return {
    child,
    win: {
      exe: 'C:\\fake\\chrome.exe',
      dir,
      child: child as never,
      isExited: () => exited || child.exitCode !== null,
    },
  }
}

let tempRoots: string[] = []
let savedDshHome: string | undefined

function newTempRoot(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), tag))
  tempRoots.push(dir)
  return dir
}

beforeEach(() => {
  resetApixdLoginForTests()
  verboseMock.events.length = 0
  savedDshHome = process.env['DSH_HOME']
  process.env['DSH_HOME'] = newTempRoot('apixd-home-')
})

afterEach(async () => {
  resetApixdLoginForTests()
  if (savedDshHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = savedDshHome
  for (const dir of tempRoots) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }) } catch { /* ignore */ }
  }
  tempRoots = []
})

describe('阶段 1：干净窗口启动参数无任何调试/自动化旗标', () => {
  it('cleanWindowArgs 不含远程调试端口/pipe/enable-automation/headless', () => {
    const args = cleanWindowArgs('D:\\tmp\\apixd-profile-1', 'https://apixd.top/sign-in?next=x')
    expect(args).toContain('--user-data-dir=D:\\tmp\\apixd-profile-1')
    expect(args).toContain('https://apixd.top/sign-in?next=x')
    expect(args.some(arg => arg.startsWith('--remote-debugging-port'))).toBe(false)
    expect(args.some(arg => arg.startsWith('--remote-debugging-pipe'))).toBe(false)
    expect(args.some(arg => arg.startsWith('--enable-automation'))).toBe(false)
    expect(args.some(arg => arg.startsWith('--headless'))).toBe(false)
  })

  it('launchCleanApixdWindow 用独立临时 profile 与 detached 启动，退出前不连任何 CDP', () => {
    const root = newTempRoot('apixd-profiles-root-')
    const calls: FakeSpawnCall[] = []
    const fakeSpawn = ((exe: string, args: string[], options: Record<string, unknown>) => {
      const child = new FakeChild()
      calls.push({ exe, args: [...args], options, child })
      return child
    }) as never

    const win = launchCleanApixdWindow('https://apixd.top/sign-in', {
      exe: 'C:\\fake\\msedge.exe',
      profileRoot: root,
      spawnImpl: fakeSpawn,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.exe).toBe('C:\\fake\\msedge.exe')
    expect(calls[0]!.options['detached']).toBe(true)
    expect(calls[0]!.options['windowsHide']).toBe(false)
    expect(calls[0]!.child.unrefCalled).toBe(true)
    expect(basename(win.dir)).toMatch(/^apixd-/)
    expect(existsSync(win.dir)).toBe(true)
    // 窗口打开期间全程不访问 9222/DevToolsActivePort（未生成该文件）
    expect(existsSync(join(win.dir, 'DevToolsActivePort'))).toBe(false)
  })

  it('startApixdLogin 找不到可用浏览器时明确报错且不覆盖既有凭据', async () => {
    await saveApixdSession('old_session=keep-existing-value-123456', 283)
    await startApixdLogin({
      launch: () => { throw new Error('这台机器上没找到 Chrome / Edge / Brave / Chromium 浏览器；可重试，或在下方手动粘贴 Cookie') },
      readOffline: async () => { throw new Error('should not read offline') },
    })
    await vi.waitFor(() => { expect(readApixdLoginStatus().state).toBe('error') })
    expect(readApixdLoginStatus().message).toContain('手动粘贴 Cookie')
    expect(readApixdSettingsSync().session).toBe('old_session=keep-existing-value-123456')
    expect(readApixdSettingsSync().memberId).toBe(283)
  })
})

describe('阶段 2：Windows 温和关闭（先发 WM_CLOSE，宽限后才强杀）', () => {
  it('温和关闭即可退出时绝不发送 /F', async () => {
    const root = newTempRoot('apixd-close-gentle-')
    const { win, child } = makeWindowIn(root, 'apixd-close-gentle')
    const calls: string[][] = []
    const execFileImpl = (_f: string, args: readonly string[]) => {
      calls.push([...args])
      if (!args.includes('/F')) queueMicrotask(() => child.simulateExit(0))
      return {}
    }

    const ok = await closeCleanApixdWindow(win, {
      platform: 'win32',
      timeoutMs: 200,
      pollMs: 5,
      lockWaitMs: 0,
      execFileImpl: execFileImpl as never,
    })
    expect(ok).toBe(true)
    expect(calls.length).toBe(1)
    expect(calls[0]).toEqual(['/PID', String(child.pid), '/T'])
    expect(calls[0]).not.toContain('/F')
    expect(existsSync(win.dir)).toBe(false) // 临时 profile 已清理
  })

  it('忽略温和关闭时才在宽限期后兜底 /F 强杀', async () => {
    const root = newTempRoot('apixd-close-hard-')
    const { win, child } = makeWindowIn(root, 'apixd-close-hard')
    const calls: string[][] = []
    const execFileImpl = (_f: string, args: readonly string[]) => {
      calls.push([...args])
      if (args.includes('/F')) queueMicrotask(() => child.simulateExit(1))
      return {}
    }

    const ok = await closeCleanApixdWindow(win, {
      platform: 'win32',
      timeoutMs: 40,
      pollMs: 5,
      lockWaitMs: 0,
      execFileImpl: execFileImpl as never,
    })
    expect(ok).toBe(true)
    expect(calls.length).toBe(2)
    expect(calls[0]).not.toContain('/F')
    expect(calls[1]).toContain('/F')
  })
})

describe('阶段 3：无头 about:blank 离线读票（只调白名单 CDP、按域名筛 Cookie）', () => {
  it('offlineHeadlessArgs 使用 headless=new + 端口 0 + about:blank，不含 APIXD URL', () => {
    const args = offlineHeadlessArgs('D:\\tmp\\apixd-p')
    expect(args).toContain('--headless=new')
    expect(args).toContain('--remote-debugging-port=0')
    expect(args.at(-1)).toBe('about:blank')
    expect(args.some(a => a.startsWith('http'))).toBe(false)
    expect(args.some(a => a.startsWith('--enable-automation'))).toBe(false)
  })

  it('主进程未退出时拒绝并发读取同一 profile，且绝不 spawn 无头进程', async () => {
    const root = newTempRoot('apixd-locked-profile-')
    const { win } = makeWindowIn(root, 'apixd-locked-1')
    let spawned = 0
    const fakeSpawn = (() => { spawned += 1; return new FakeChild() }) as never
    await expect(readOfflineApixdCookies(win, { spawnImpl: fakeSpawn })).rejects.toThrow('尚未退出')
    expect(spawned).toBe(0)
  })

  it('用同一 profile 开 about:blank，只发 Browser.getVersion + Storage.getCookies（无 Runtime.enable），按 apixd 域名过滤并清理通信文件', async () => {
    const root = newTempRoot('apixd-offline-read-')
    const { win, child: guiChild } = makeWindowIn(root, 'apixd-offline-profile-1')
    // 阶段 2 用户已关窗（GUI 主进程退出）
    guiChild.simulateExit(0)
    expect(win.isExited()).toBe(true)
    writeFileSync(join(win.dir, 'DevToolsActivePort'), '59999\n/devtools/browser/stale-old-run\n', 'utf8')

    const headlessCalls: FakeSpawnCall[] = []
    const fakeSpawn = ((exe: string, args: string[], options: Record<string, unknown>) => {
      const child = new FakeChild()
      headlessCalls.push({ exe, args: [...args], options, child })
      const dir = args.find(a => a.startsWith('--user-data-dir='))!.slice('--user-data-dir='.length)
      // 模拟无头浏览器启动后写出新的 DevToolsActivePort（端口 51234）
      writeFileSync(join(dir, 'DevToolsActivePort'), '51234\n/devtools/browser/browser-ws-offline-1\n', 'utf8')
      return child
    }) as never

    const sent: { id: number; method: string; params?: unknown }[] = []
    const wsUrls: string[] = []
    const cookies = [
      { name: 'apixd_session', value: 'sess-value-super-secret-111', domain: '.apixd.top' },
      { name: 'cf_clearance', value: 'cf-value-super-secret-222', domain: 'apixd.top' },
      { name: 'other_cf', value: 'other-value-333', domain: '.cloudflare.com' },
      { name: 'lookalike', value: 'evil-value-444', domain: 'notapixd.top' },
      { name: 'empty_cookie', value: '', domain: 'apixd.top' },
    ]

    class FakeSocket implements MinimalCdpSocket {
      listeners: Record<string, ((e: { data?: unknown }) => void)[]> = {}
      constructor(url: string) {
        wsUrls.push(url)
        queueMicrotask(() => this.emitLocal('open', {}))
      }
      addEventListener(type: string, listener: (e: { data?: unknown }) => void): void {
        (this.listeners[type] ??= []).push(listener)
      }
      emitLocal(type: string, event: { data?: unknown }): void {
        for (const fn of this.listeners[type] ?? []) fn(event)
      }
      send(data: string): void {
        const msg = JSON.parse(data) as { id: number; method: string; params?: unknown }
        sent.push(msg)
        const result = msg.method === 'Browser.getVersion'
          ? { product: 'Chrome/131.0.0.0', userAgent: 'Mozilla/5.0 Chrome/131.0.0.0' }
          : { cookies }
        queueMicrotask(() => this.emitLocal('message', { data: JSON.stringify({ id: msg.id, result }) }))
      }
      close(): void { /* noop */ }
    }

    const result = await readOfflineApixdCookies(win, {
      spawnImpl: fakeSpawn,
      webSocketFactory: url => new FakeSocket(url),
    })

    expect(headlessCalls).toHaveLength(1)
    const hArgs = headlessCalls[0]!.args
    expect(headlessCalls[0]!.exe).toBe(win.exe) // 同一浏览器二进制
    expect(hArgs).toContain(`--user-data-dir=${win.dir}`) // 同一专用 profile
    expect(hArgs).toContain('--headless=new')
    expect(hArgs).toContain('--remote-debugging-port=0')
    expect(hArgs.at(-1)).toBe('about:blank') // 只开 about:blank
    expect(hArgs.some(a => a.includes('apixd.top'))).toBe(false) // 绝不导航 APIXD
    expect(hArgs.some(a => a.startsWith('--enable-automation'))).toBe(false)
    expect(headlessCalls[0]!.options['windowsHide']).toBe(true)

    // 连的是浏览器级 WS（来自新的 DevToolsActivePort 第二行），不是页面 target
    expect(wsUrls).toEqual(['ws://127.0.0.1:51234/devtools/browser/browser-ws-offline-1'])
    expect(sent.map(m => m.method)).toEqual(['Browser.getVersion', 'Storage.getCookies'])
    expect(sent.some(m => m.method.startsWith('Runtime'))).toBe(false)
    expect(sent.some(m => m.method.startsWith('Page'))).toBe(false)
    expect(sent.some(m => m.method.startsWith('Network'))).toBe(false)

    expect(result.cookies.map(c => c.name)).toEqual(['apixd_session', 'cf_clearance'])
    expect(result.cookieHeader).toBe('apixd_session=sess-value-super-secret-111; cf_clearance=cf-value-super-secret-222')
    expect(result.userAgent).toContain('Chrome/131')
    // 无头进程已关闭，临时通信文件已清理
    expect(headlessCalls[0]!.child.killed).toBe(true)
    expect(existsSync(join(win.dir, 'DevToolsActivePort'))).toBe(false)
  })

  it('无头端口超时/被拦截时报出明确原因（含手动粘贴提示）并关闭无头子进程', async () => {
    const root = newTempRoot('apixd-offline-timeout-')
    const { win, child: guiChild } = makeWindowIn(root, 'apixd-offline-port-timeout')
    guiChild.simulateExit(0)

    let headlessChild: FakeChild | undefined
    const fakeSpawn = (() => {
      headlessChild = new FakeChild() // 从不写 DevToolsActivePort
      return headlessChild
    }) as never

    await expect(readOfflineApixdCookies(win, {
      spawnImpl: fakeSpawn,
      portTimeoutMs: 80,
      cdpTimeoutMs: 100,
    })).rejects.toThrow(/调试端口未就绪.*手动粘贴 Cookie/u)
    expect(headlessChild?.killed).toBe(true)
  })
})

describe('三段式编排：取消/超时/读票失败绝不损毁既有账号配置', () => {
  it('等待关窗期间取消：温和关闭窗口，不读票、不验证、不改原有会话', async () => {
    await saveApixdSession('session=keep-me-111111', 283)
    let exited = false
    const win: CleanLoginWindow = {
      exe: 'C:\\fake\\chrome.exe',
      dir: 'C:\\fake\\apixd-x',
      child: new FakeChild() as never,
      isExited: () => exited,
    }
    let closeCalls = 0
    let offlineCalls = 0
    let bootstrapCalls = 0
    const closedProfiles: boolean[] = []
    await startApixdLogin({
      launch: async () => win,
      close: async (_w, opts) => {
        closeCalls += 1
        closedProfiles.push(opts.cleanupProfile)
        exited = true
      },
      readOffline: async () => { offlineCalls += 1; return { cookies: [], cookieHeader: '' } },
      bootstrap: async () => { bootstrapCalls += 1; return { memberId: 283 } as unknown as ApixdBootstrap },
      tickMs: 10,
    })
    await vi.waitFor(() => { expect(readApixdLoginStatus().state).toBe('waiting') })
    const status = await cancelApixdLogin()
    expect(status.state).toBe('closed')
    expect(status.message).toBe('已取消登录')
    expect(closeCalls).toBe(1)
    expect(closedProfiles).toEqual([true])
    expect(offlineCalls).toBe(0)
    expect(bootstrapCalls).toBe(0)
    expect(readApixdSettingsSync().session).toBe('session=keep-me-111111')
  })

  it('超时未关窗：温和关闭并进入 timeout，不写会话', async () => {
    await saveApixdSession('session=keep-me-222222', 283)
    let exited = false
    const win: CleanLoginWindow = {
      exe: 'C:\\fake\\chrome.exe',
      dir: 'C:\\fake\\apixd-y',
      child: new FakeChild() as never,
      isExited: () => exited,
    }
    let offlineCalled = false
    const closedOptions: boolean[] = []
    await startApixdLogin({
      launch: async () => win,
      close: async (_w, opts) => { closedOptions.push(opts.cleanupProfile); exited = true },
      readOffline: async () => { offlineCalled = true; return { cookies: [], cookieHeader: '' } },
      deadlineMs: 40,
      tickMs: 5,
    })
    await vi.waitFor(() => { expect(readApixdLoginStatus().state).toBe('timeout') })
    expect(offlineCalled).toBe(false)
    expect(closedOptions).toEqual([true])
    expect(readApixdLoginStatus().message).toContain('手动粘贴 Cookie')
    expect(readApixdSettingsSync().session).toBe('session=keep-me-222222')
  })

  it('取消落在阶段 3 离线读取中时：不提前删 profile、保存绝不被触发、读完后清理临时目录', async () => {
    await saveApixdSession('session=keep-me-333333', 283)
    const win: CleanLoginWindow = {
      exe: 'C:\\fake\\chrome.exe',
      dir: 'C:\\fake\\apixd-z',
      child: new FakeChild() as never,
      isExited: () => true, // 用户已经关了窗
    }
    let resolveOffline!: (v: { cookies: { name: string; value: string }[]; cookieHeader: string }) => void
    let markStarted!: () => void
    const startedSignal = new Promise<void>(resolve => { markStarted = resolve })
    const closeCalls: boolean[] = []
    let saveCalls = 0
    let bootstrapCalls = 0

    await startApixdLogin({
      launch: async () => win,
      close: async (_w, opts) => { closeCalls.push(opts.cleanupProfile) },
      readOffline: () => {
        markStarted()
        return new Promise(resolve => { resolveOffline = resolve })
      },
      bootstrap: async () => { bootstrapCalls += 1; return { memberId: 283 } as unknown as ApixdBootstrap },
      saveSession: async () => { saveCalls += 1 },
      settleMs: 0,
      tickMs: 5,
    })
    await startedSignal
    // 阶段 2 确认锁释放调用了一次 cleanupProfile=false；此刻离线读取还在进行
    const beforeCancel = [...closeCalls]
    await cancelApixdLogin()
    expect(closeCalls).toEqual(beforeCancel) // 取消时未在 headless 读取中途清理 profile
    expect(readApixdLoginStatus().state).toBe('closed')

    resolveOffline({ cookies: [{ name: 's', value: 'v' }], cookieHeader: 's=v' })
    await vi.waitFor(() => { expect(closeCalls.at(-1)).toBe(true) })
    expect(bootstrapCalls).toBe(0)
    expect(saveCalls).toBe(0)
    expect(readApixdLoginStatus().state).toBe('closed')
    expect(readApixdSettingsSync().session).toBe('session=keep-me-333333')
  })

  it('离线读票失败（如 v20/profile 锁问题）明确报错、脱敏且保留原有凭据', async () => {
    await saveApixdSession('session=keep-me-444444', 283)
    const win: CleanLoginWindow = {
      exe: 'C:\\fake\\chrome.exe', dir: 'C:\\fake\\apixd-r', child: new FakeChild() as never, isExited: () => true,
    }
    let bootstrapCalled = false
    await startApixdLogin({
      launch: async () => win,
      close: async () => {},
      readOffline: async () => {
        throw new Error('无头离线读取 Cookie 失败：profile locked; session=top-secret-cookie-99999，可在下方手动粘贴 Cookie')
      },
      bootstrap: async () => { bootstrapCalled = true; return { memberId: 283 } as unknown as ApixdBootstrap },
      settleMs: 0,
      tickMs: 5,
    })
    await vi.waitFor(() => { expect(readApixdLoginStatus().state).toBe('error') })
    const message = readApixdLoginStatus().message
    expect(message).toContain('手动粘贴 Cookie')
    expect(message).not.toContain('top-secret-cookie-99999') // Cookie 值绝不进状态消息
    expect(bootstrapCalled).toBe(false)
    expect(readApixdSettingsSync().session).toBe('session=keep-me-444444')
  })
})

describe('完整三段式成功链路与日志脱敏', () => {
  it('用户关窗后才离线读 Cookie（阶段 3 零 APIXD 请求），后端校验通过后保存且日志只含名称/数量', async () => {
    await saveApixdSession('session=old-session-value-55555', 283)
    const root = newTempRoot('apixd-happy-')
    const { win } = makeWindowIn(root, 'apixd-happy-profile')
    let exited = false
    ;(win as { isExited: () => boolean }).isExited = () => exited

    const order: string[] = []
    let readOfflineArgs: CleanLoginWindow | undefined
    const closeOptions: boolean[] = []

    await startApixdLogin({
      launch: async () => { order.push('launch'); return win },
      close: async (_w, opts) => { closeOptions.push(opts.cleanupProfile); order.push(`close:${opts.cleanupProfile}`) },
      readOffline: async (w) => {
        order.push('offline')
        expect(w.isExited()).toBe(true) // 必须等主进程退出后才读
        expect(exited).toBe(true)
        // 阶段 3 离线读取结束时，Host 的 bootstrap 请求必须还没发出
        expect(order).not.toContain('bootstrap')
        readOfflineArgs = w
        return {
          cookies: [
            { name: 'apixd_session', value: 'apixd-sess-secret-abc123456789', domain: '.apixd.top' },
            { name: 'cf_clearance', value: 'cf-clear-secret-def456789012', domain: '.apixd.top' },
          ],
          cookieHeader: 'apixd_session=apixd-sess-secret-abc123456789; cf_clearance=cf-clear-secret-def456789012',
        }
      },
      bootstrap: async (session) => {
        order.push('bootstrap')
        expect(session).toBe('apixd_session=apixd-sess-secret-abc123456789; cf_clearance=cf-clear-secret-def456789012')
        return { memberId: 283 } as unknown as ApixdBootstrap
      },
      reconcile: async () => {},
      settleMs: 0,
      tickMs: 5,
    })

    await vi.waitFor(() => { expect(readApixdLoginStatus().state).toBe('waiting') })
    expect(readApixdLoginStatus().message).toContain('关闭该浏览器窗口')
    expect(order).toEqual(['launch']) // 用户未关窗时既未读票也未发 bootstrap
    expect(existsSync(win.dir)).toBe(true)

    exited = true // 用户完成登录并关闭窗口
    await vi.waitFor(() => { expect(readApixdLoginStatus().state).toBe('ok') })

    expect(readOfflineArgs).toBe(win)
    expect(order).toEqual(['launch', 'close:false', 'offline', 'close:true', 'bootstrap'])
    expect(closeOptions).toEqual([false, true]) // 读取完 Cookie 后才允许清理临时 profile
    const stored = readApixdSettingsSync()
    expect(stored.memberId).toBe(283)
    expect(stored.session).toBe('apixd_session=apixd-sess-secret-abc123456789; cf_clearance=cf-clear-secret-def456789012')

    // verbose 日志只含 Cookie 名称与数量，绝无 Cookie 原文
    const logDump = JSON.stringify(verboseMock.events)
    expect(verboseMock.events.length).toBeGreaterThan(0)
    expect(logDump).not.toContain('apixd-sess-secret')
    expect(logDump).not.toContain('cf-clear-secret')
    expect(logDump).not.toContain('old-session-value')
    expect(logDump).toContain('apixd_session')
    expect(logDump).toContain('cf_clearance')
    expect(logDump).toContain('cookieCount=2')
  })

  it('sanitizeLoginStatusMessage 会把误带的 name=value 掩掉', () => {
    expect(sanitizeLoginStatusMessage('failed cf_clearance=abcdef1234567890 ok'))
      .not.toContain('abcdef1234567890')
  })
})
