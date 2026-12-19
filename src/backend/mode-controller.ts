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
import { MagpieControlClient } from './magpie-client.ts'
import { readPairing } from './pairing-store.ts'
import { isLoopbackUrl, MAGPIE_CONTROL_DEFAULT, normalizeControlBase } from './protocol.ts'
import { POOL_MODE_PATH } from '../status-paths.ts'

export type RunMode = 'magpie' | 'local'

/** 就绪回执的最长等待；Magpie 控制面每个请求自带超时，这里只是兜底。 */
export const READY_TIMEOUT_MS = 30_000

export interface ModeSwitchResult {
  ok: boolean
  mode: RunMode
  prevMode?: RunMode
  unchanged?: boolean
  error?: { code: string; message: string }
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
  }>
}

async function defaultProbeMagpie(
  controlUrl: string,
  token: string | undefined,
): Promise<{ online: boolean; paired: boolean; reason?: string }> {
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
    return {
      online: false,
      paired: false,
      reason: `无法连接到 XDPool Bridge（${controlUrl}）：${detail}`,
    }
  }
}

export function createModeController(options: ModeControllerOptions) {
  let activeMode: RunMode = options.initialMode
  let activeLane: LaneHandle | undefined
  let switching = false

  function resolveControlUrl(): { controlUrl: string; token: string | undefined } {
    const stored = readPairing()
    let controlUrl = options.getControlUrl() ?? stored?.controlUrl ?? MAGPIE_CONTROL_DEFAULT
    try {
      controlUrl = normalizeControlBase(controlUrl)
    } catch {
      controlUrl = MAGPIE_CONTROL_DEFAULT
    }
    const token = stored?.controlUrl === controlUrl ? stored.token : undefined
    return { controlUrl, token }
  }

  function start(): void {
    activeLane = options.mountLane(activeMode)
  }

  function dispose(): void {
    try { activeLane?.dispose() } catch {}
    activeLane = undefined
  }

  function status() {
    const { controlUrl, token } = resolveControlUrl()
    return {
      ok: true,
      mode: activeMode,
      controlUrl,
      paired: token !== undefined,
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

  async function switchTo(target: RunMode): Promise<ModeSwitchResult> {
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
    if (target === activeMode && activeLane !== undefined) {
      return { ok: true, mode: activeMode, unchanged: true }
    }
    switching = true
    const prevMode = activeMode
    try {
      if (target === activeMode) {
        // R3d（F06）：只有实存实例才算 unchanged。上一次切换若连原模式都没能
        // 恢复，实例已经不在了，再选同一模式必须尝试重挂，而不是回答“没变化”。
        // 该恢复在切换锁内执行，因此不会与另一轮切换交错。
        try {
          activeLane = options.mountLane(target)
          if (!await laneReady(activeLane)) throw new Error(`${label(target)} 目录未就绪`)
          return { ok: true, mode: activeMode }
        } catch (mountError) {
          // 未就绪的实例必须释放，否则它会一直占着路由，且下一次同模式请求被短路成假成功。
          try { activeLane?.dispose() } catch {}
          activeLane = undefined
          return {
            ok: false,
            mode: activeMode,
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
          return {
            ok: false,
            mode: activeMode,
            error: {
              code: 'magpie_offline',
              message: probe.reason ?? 'Magpie Gateway 或 XDPool Bridge 当前离线，已保留 Local 模式。',
            },
          }
        }
        if (!probe.paired) {
          return {
            ok: false,
            mode: activeMode,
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
        options.onModeChanged?.(target)
        return { ok: true, mode: activeMode, prevMode }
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
        return {
          ok: false,
          mode: activeMode,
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
    start,
    dispose,
    status,
    switchTo,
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
