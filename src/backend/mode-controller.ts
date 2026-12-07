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

export type RunMode = 'magpie' | 'local'

export interface ModeSwitchResult {
  ok: boolean
  mode: RunMode
  prevMode?: RunMode
  unchanged?: boolean
  error?: { code: string; message: string }
}

export interface LaneHandle {
  dispose(): void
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

  async function switchTo(target: RunMode): Promise<ModeSwitchResult> {
    if (target === activeMode) {
      return { ok: true, mode: activeMode, unchanged: true }
    }
    if (switching) {
      return {
        ok: false,
        mode: activeMode,
        error: { code: 'busy', message: '正在切换运行模式，请稍候。' },
      }
    }
    switching = true
    const prevMode = activeMode
    try {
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
        activeMode = target
        options.onModeChanged?.(target)
        return { ok: true, mode: activeMode, prevMode }
      } catch (mountError) {
        const message = mountError instanceof Error ? mountError.message : String(mountError)
        try {
          activeLane = options.mountLane(prevMode)
          activeMode = prevMode
        } catch {}
        return {
          ok: false,
          mode: activeMode,
          error: {
            code: 'switch_failed',
            message: `切换到 ${target === 'magpie' ? 'Magpie' : 'Local'} 模式失败，已回滚至原模式：${message}`,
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
