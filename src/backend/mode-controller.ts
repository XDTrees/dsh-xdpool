/**
 * Atomic runtime run-mode controller (`magpie` <-> `local`).
 *
 * - Single source of truth: reads/tracks the real `magpieMode` lane mounted
 *   inside `apply()`.
 * - Local -> Magpie: pre-checks XDPool Bridge + Magpie Gateway reachability
 *   and pairing validity BEFORE touching the active Local lane. Refuses with
 *   a clear reason if unavailable; never switches silently.
 * - Magpie -> Local: disposes only the Magpie lane scope and mounts Local
 *   without deleting `magpie-pairing.json` or any local pool/channel config,
 *   and without terminating Magpie, Bridge, or DSH-Tauri.
 * - Rollback guarantee: if mounting the target lane throws, immediately
 *   re-mounts the previous lane so UI and request routing never diverge.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { MagpieControlClient, MagpieControlError } from './magpie-client.ts'
import { readPairing } from './pairing-store.ts'
import { isLoopbackUrl, MAGPIE_CONTROL_DEFAULT, assertControlBase } from './protocol.ts'
import { POOL_MODE_PATH } from '../status-paths.ts'

export type RunMode = 'magpie' | 'local'

/** 就绪回执的最长等待；Magpie 控制面每个请求自带超时，这里只是兜底。 */
export const READY_TIMEOUT_MS = 30_000

export type ModeLifecycleState = 'ready' | 'starting' | 'degraded-local' | 'failed'

export interface ModeSwitchResult {
  ok: boolean
  mode: RunMode
  prevMode?: RunMode
  unchanged?: boolean
  lifecycleState?: ModeLifecycleState
  error?: { code: string; message: string; status?: number }
}

export interface LaneHandle {
  dispose(): void
  /**
   * R3e：异步通道的就绪回执。省略表示挂载即就绪（本地通道）；给出时，控制器在它
   * 变为 true 之前不报告切换成功，变为 false 则按挂载失败回滚。
   */
  ready?: Promise<boolean>
}

export interface ModeControllerOptions {
  initialMode: RunMode
  getControlUrl: () => string | undefined
  mountLane: (mode: RunMode) => LaneHandle
  onModeChanged?: (mode: RunMode) => void
  probeMagpie?: (controlUrl: string, token: string | undefined) => Promise<{
    online: boolean
    paired: boolean
    reason?: string
    code?: string
    status?: number
  }>
}

async function defaultProbeMagpie(
  controlUrl: string,
  token: string | undefined,
): Promise<{ online: boolean; paired: boolean; reason?: string; code?: string; status?: number }> {
  try {
    const client = new MagpieControlClient({
      baseUrl: controlUrl,
      ...(token === undefined ? {} : { token }),
    })
    const health = await client.health()
    if (!health.gateway.online) {
      return {
        online: false,
        paired: health.paired,
        reason: 'Magpie Gateway 当前离线，请先确认 Magpie 正在运行后再切换。',
      }
    }
    if (token === undefined || !health.paired) {
      return {
        online: true,
        paired: false,
        reason: '尚未完成与 XDPool Bridge 的配对，请先在 XDPool Bridge 完成配对后再切换。',
      }
    }
    return { online: true, paired: true }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    if (error instanceof MagpieControlError) {
      return {
        online: false,
        paired: false,
        code: error.code,
        ...(error.status !== undefined ? { status: error.status } : {}),
        reason: `XDPool Bridge 返回 ${error.code}${error.status !== undefined ? ` (HTTP ${error.status})` : ''}：${error.message}`,
      }
    }
    return {
      online: false,
      paired: false,
      code: 'magpie_offline',
      reason: `无法连接到 XDPool Bridge（${controlUrl}）：${detail}`,
    }
  }
}

export function createModeController(options: ModeControllerOptions) {
  let activeMode: RunMode = options.initialMode
  let desiredMode: RunMode = options.initialMode
  let activeLane: LaneHandle | undefined
  let switching = false
  let disposed = false
  let lifecycleState: ModeLifecycleState = 'ready'
  let lastLifecycleError: { code: string; message: string } | undefined
  let bootEpoch = 0
  let bootSettled: Promise<void> = Promise.resolve()

  function resolveControlUrl(): { controlUrl: string; token: string | undefined } {
    const stored = readPairing()
    let controlUrl = options.getControlUrl() ?? stored?.controlUrl ?? MAGPIE_CONTROL_DEFAULT
    try {
      controlUrl = assertControlBase(controlUrl)
    } catch {
      controlUrl = MAGPIE_CONTROL_DEFAULT
    }
    const token = stored?.controlUrl === controlUrl ? stored.token : undefined
    return { controlUrl, token }
  }

  async function fallBackLocalFromBoot(epoch: number, code: string, reason: string): Promise<void> {
    if (disposed || epoch !== bootEpoch || activeMode !== 'magpie') return
    const failedLane = activeLane
    activeLane = undefined
    try { failedLane?.dispose() } catch {}
    activeMode = 'local'
    lifecycleState = 'degraded-local'
    lastLifecycleError = {
      code: 'magpie_degraded',
      message: `Magpie 冷启动未就绪（${code}：${reason}），已自动回退挂载 Local 模型路由（拆死结保底）。连接/配对/只读额度仍可用，可随时重试切回 Magpie。`,
    }
    try {
      const localLane = options.mountLane('local')
      activeLane = localLane
      if (!await laneReady(localLane)) {
        try { localLane.dispose() } catch {}
        if (activeLane === localLane) activeLane = undefined
        lifecycleState = 'failed'
        lastLifecycleError = { code: 'recover_failed', message: `${lastLifecycleError.message} 且 Local 回退模型也未就绪。` }
        return
      }
      // Note: intentional runtime-only fallback; do NOT overwrite persisted user preference
      // (`onModeChanged` writes config), so `desiredMode` stays 'magpie' and retry is possible.
    } catch (error) {
      if (disposed || epoch !== bootEpoch) return
      activeLane = undefined
      lifecycleState = 'failed'
      lastLifecycleError = { code: 'recover_failed', message: `${lastLifecycleError.message} Local 回退挂载异常：${describe(error)}` }
    }
  }

  function start(): void {
    if (disposed || activeLane !== undefined) return
    activeLane = options.mountLane(activeMode)
    // Existing synchronous mount behaviour is unchanged for lanes without a `ready` promise.
    if (activeMode === 'magpie' && activeLane.ready !== undefined) {
      lifecycleState = 'starting'
      const epoch = ++bootEpoch
      const initialLane = activeLane
      bootSettled = laneReady(initialLane).then(async (ready) => {
        if (disposed || epoch !== bootEpoch) return
        if (ready) {
          if (activeLane === initialLane) lifecycleState = 'ready'
          return
        }
        await fallBackLocalFromBoot(epoch, 'MAGPIE_NOT_READY', 'Magpie 目录/Bridge 未就绪（离线、未配对或 410/403/429）')
      }).catch(async (error: unknown) => {
        if (disposed || epoch !== bootEpoch) return
        await fallBackLocalFromBoot(epoch, 'MAGPIE_NOT_READY', describe(error))
      })
    }
  }

  function dispose(): void {
    disposed = true
    bootEpoch += 1
    try { activeLane?.dispose() } catch {}
    activeLane = undefined
  }

  function status() {
    const { controlUrl, token } = resolveControlUrl()
    return {
      ok: lifecycleState !== 'failed',
      mode: activeMode,
      desiredMode,
      lifecycleState,
      degraded: lifecycleState === 'degraded-local',
      canRetry: true,
      retryAction: { method: 'POST', path: POOL_MODE_PATH, body: { action: 'retry' } },
      fallbackAction: { method: 'POST', path: POOL_MODE_PATH, body: { mode: 'local' } },
      controlUrl,
      paired: token !== undefined,
      ...(lastLifecycleError !== undefined ? { error: lastLifecycleError } : {}),
    }
  }

  const label = (mode: RunMode): string => (mode === 'magpie' ? 'Magpie' : 'Local')
  const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error))
  /**
   * 等待通道就绪；没有就绪回执的通道视为立即就绪。超过 READY_TIMEOUT_MS 仍未 settle
   * 按未就绪处理，避免一次永不回应的加载让切换永久挂起、后续请求全部 busy。
   */
  const laneReady = async (lane: LaneHandle | undefined): Promise<boolean> => {
    if (lane === undefined || lane.ready === undefined) return lane !== undefined
    return await Promise.race([
      lane.ready,
      new Promise<false>(resolve => { setTimeout(() => resolve(false), READY_TIMEOUT_MS).unref?.() }),
    ])
  }

  async function switchTo(target: RunMode, opts?: { force?: boolean }): Promise<ModeSwitchResult> {
    /**
     * 并发准入必须在任何挂载动作之前。同模式恢复也会挂载通道，若它在另一轮
     * 切换进行中执行，就会与对方的「拆卸旧通道 → 挂载新通道」交错，出现
     * 双实例、路由冲突或模式与实例不符。
     */
    if (switching) {
      return {
        ok: false,
        mode: activeMode,
        error: { code: 'busy', message: '正在切换运行模式，请稍候。' },
      }
    }
    // 同模式且实例还在：没有要做的事，直接回答未变化（不占用切换锁）。
    if (target === activeMode && activeLane !== undefined && !opts?.force) {
      return { ok: true, mode: activeMode, unchanged: true }
    }
    switching = true
    bootEpoch += 1 // Cancels any pending cold-start fallback watch.
    const prevMode = activeMode
    try {
      if (target === activeMode) {
        const samePrevLane = activeLane
        activeLane = undefined
        try { samePrevLane?.dispose() } catch {}
        try {
          activeLane = options.mountLane(target)
          if (!await laneReady(activeLane)) throw new Error(`${label(target)} 目录未就绪`)
          lifecycleState = 'ready'
          lastLifecycleError = undefined
          if (desiredMode !== target) desiredMode = target
          return { ok: true, mode: activeMode, lifecycleState }
        } catch (mountError) {
          try { activeLane?.dispose() } catch {}
          activeLane = undefined
          lifecycleState = 'failed'
          lastLifecycleError = { code: 'recover_failed', message: `恢复 ${label(activeMode)} 模式失败：${describe(mountError)}` }
          return {
            ok: false,
            mode: activeMode,
            lifecycleState,
            error: {
              code: 'recover_failed',
              message: `恢复 ${label(activeMode)} 模式失败，当前没有运行中的模式实例：${describe(mountError)}`,
            },
          }
        }
      }
      if (target === 'magpie') {
        const { controlUrl, token } = resolveControlUrl()
        const probe = await (options.probeMagpie ?? defaultProbeMagpie)(controlUrl, token)
        if (!probe.online) {
          const exactCode = probe.code !== undefined && probe.code !== '' ? probe.code : 'magpie_offline'
          return {
            ok: false,
            mode: activeMode,
            lifecycleState,
            error: {
              code: exactCode,
              ...(probe.status !== undefined ? { status: probe.status } : {}),
              message: probe.reason ?? 'Magpie Gateway 或 XDPool Bridge 当前离线，已保留 Local 模式。',
            },
          }
        }
        if (!probe.paired) {
          return {
            ok: false,
            mode: activeMode,
            lifecycleState,
            error: {
              code: 'not_paired',
              message: probe.reason ?? '尚未完成配对，已保留 Local 模式。',
            },
          }
        }
      }

      // Tear down old lane and mount target lane atomically; roll back on error.
      const prevLane = activeLane
      activeLane = undefined
      try { prevLane?.dispose() } catch {}

      try {
        activeLane = options.mountLane(target)
        // R3e（裁决）：目录就绪之前不报告成功；未就绪按挂载失败处理并回滚。
        if (!await laneReady(activeLane)) throw new Error(`${label(target)} 目录未就绪`)
        activeMode = target
        desiredMode = target
        lifecycleState = 'ready'
        lastLifecycleError = undefined
        options.onModeChanged?.(target)
        return { ok: true, mode: activeMode, prevMode, lifecycleState }
      } catch (mountError) {
        const message = describe(mountError)
        try { activeLane?.dispose() } catch {}
        activeLane = undefined
        let restored = false
        try {
          activeLane = options.mountLane(prevMode)
          if (!await laneReady(activeLane)) throw new Error(`${label(prevMode)} 目录未就绪`)
          restored = activeLane !== undefined
        } catch {
          try { activeLane?.dispose() } catch {}
          activeLane = undefined
        }
        if (!restored) activeLane = undefined
        activeMode = prevMode
        lifecycleState = restored ? 'ready' : 'failed'
        if (!restored) lastLifecycleError = { code: 'recover_failed', message: `切换到 ${label(target)} 失败且 Local 回退也未就绪：${message}` }
        return {
          ok: false,
          mode: activeMode,
          lifecycleState,
          error: {
            code: 'switch_failed',
            // 回执必须与实例一致：恢复成功才说“已回滚”，否则说明当前没有实例。
            message: restored
              ? `切换到 ${label(target)} 模式失败，已回滚至原模式：${message}`
              : `切换到 ${label(target)} 模式失败，且恢复原模式 ${label(prevMode)} 也失败：${message}；当前没有运行中的模式实例，请重试`,
          },
        }
      }
    } finally {
      switching = false
    }
  }

  return {
    get mode(): RunMode { return activeMode },
    get desiredMode(): RunMode { return desiredMode },
    get lifecycleState(): ModeLifecycleState { return lifecycleState },
    get controlUrl(): string | undefined { return resolveControlUrl().controlUrl },
    start,
    dispose,
    status,
    switchTo,
    async retry(target?: RunMode): Promise<ModeSwitchResult> {
      return await switchTo(target ?? desiredMode, { force: true })
    },
    async whenReady(): Promise<void> { await bootSettled },
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
          ? parsed as Record<string, unknown>
          : {})
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })
}

export function createModeRouteHandler(
  controller: ReturnType<typeof createModeController>,
) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const origin = req.headers.origin
    if (typeof origin === 'string' && origin !== '' && !isLoopbackUrl(origin)) {
      sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'origin-not-trusted' } })
      return
    }
    if (req.method === 'GET' || req.method === undefined) {
      sendJson(res, 200, controller.status())
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: { code: 'bad_request', message: 'GET or POST only' } })
      return
    }
    const body = await readJsonBody(req)
    if (body.action === 'retry' || body.retry === true) {
      const preferred = body.mode === 'local' || body.mode === 'magpie' ? body.mode : undefined
      const result = await controller.retry(preferred)
      sendJson(res, result.ok ? 200 : 400, result)
      return
    }
    const target = body.mode
    if (target !== 'magpie' && target !== 'local') {
      sendJson(res, 400, {
        ok: false,
        mode: controller.mode,
        error: { code: 'bad_request', message: 'mode must be "magpie" or "local"' },
      })
      return
    }
    const result = await controller.switchTo(target)
    sendJson(res, result.ok ? 200 : 400, result)
  }
}

/** The controller as `createModeController` returns it. */
export type ModeController = ReturnType<typeof createModeController>

/**
 * 把模式切换路由挂到宿主的 Web 服务上（R7a：从装配入口提取的第一个资源组）。
 *
 * 行为与原来在 `index.ts` 里内联的写法完全一致：等待 `webServer` 服务可用后注册
 * `POOL_MODE_PATH`，并把释放函数交给同一作用域的 effect。本函数不改变注册顺序、
 * 路径、方法与响应形状；`index.ts` 仍负责创建、启动与最终释放控制器。
 */
export function registerModeRoute(
  ctx: { inject(names: string[], callback: (webCtx: ModeWebCtx) => void): void },
  controller: ModeController,
): void {
  ctx.inject(['webServer'], (webCtx) => {
    const disposeRoute = webCtx.webServer.register({
      kind: 'exact',
      path: POOL_MODE_PATH,
      handler: createModeRouteHandler(controller),
    })
    webCtx.effect(() => disposeRoute)
  })
}

interface ModeWebCtx {
  webServer: { register(route: { kind: 'exact'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }): () => void }
  effect(fn: () => unknown): unknown
}
