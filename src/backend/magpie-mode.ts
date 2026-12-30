/**
 * Magpie MODEL lane (opt-in model takeover via mode === 'magpie').
 *
 * P2 separation of concerns:
 * - Connection / pairing / read-only quota snapshot / checkin / diagnostic / handshake reset
 *   are served by `bridge-core-controller.ts` on the root plugin context in BOTH Local and
 *   Magpie model lanes (no 404 in Local mode, no teardown when switching model lanes).
 * - This file registers NO browser `/dsh-xdpool/magpie/*` routes, so dangerous routes
 *   (`gateway-keys`, `groups`, `action`, `provider.toggle`, `provider.model.test`, …) are gone.
 * - 5-minute catalog timers are module-tracked: every new interval clears ALL previous
 *   catalog intervals first, and disposal always clears its own interval.
 * - Bridge error codes (`PAIRING_EXPIRED`, `PAIRING_DENIED`, `RATE_LIMITED`, …) and HTTP
 *   status are passed through via `onModelLaneState` without collapsing to `magpie_offline`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { MagpieControlClient, MagpieControlError } from './magpie-client.ts'
import { createMagpieAdapter } from './magpie-adapter.ts'
import {
  isMagpieProviderRouteId, MAGPIE_PROVIDER_PREFIX,
} from './magpie-model-name.ts'
import { readPairing } from './pairing-store.ts'
import {
  MAGPIE_CONTROL_DEFAULT, assertControlBase,
  type MagpieCatalog, type MagpieHealth,
} from './protocol.ts'

export { MAGPIE_PROVIDER_PREFIX }

/** Module-wide set of live 5-minute catalog timers so rebuilds never stack timers. */
const catalogIntervals = new Set<ReturnType<typeof setInterval>>()

export function clearMagpieCatalogIntervals(): void {
  for (const timer of catalogIntervals) {
    clearInterval(timer)
    catalogIntervals.delete(timer)
  }
}

export function magpieCatalogIntervalCount(): number {
  return catalogIntervals.size
}

export interface MagpieModeConfig {
  magpieMode?: boolean
  magpieControlUrl?: string
  magpieProviderMode?: 'auto' | 'own' | 'reuse'
  onModelLaneState?: (info: { ready: boolean; code?: string; status?: number; message?: string }) => void
}

/** Find a Magpie provider owned by another plugin (typically llm-pi-ai). */
export function findExistingMagpieProvider(
  providers: readonly { id: string; name: string }[],
): string | undefined {
  const exact = providers.find((provider) => provider.id === 'magpie')
  if (exact !== undefined) return exact.id
  return providers.find((provider) => provider.name === 'Magpie' && !isMagpieProviderRouteId(provider.id))?.id
}

export async function applyMagpieMode(ctx: Context, config: MagpieModeConfig): Promise<boolean> {
  const stored = readPairing()
  let controlUrl = config.magpieControlUrl ?? stored?.controlUrl ?? MAGPIE_CONTROL_DEFAULT
  try {
    controlUrl = assertControlBase(controlUrl)
  } catch {
    controlUrl = MAGPIE_CONTROL_DEFAULT
  }
  const token = stored?.controlUrl === controlUrl ? stored.token : undefined
  const client = new MagpieControlClient({ baseUrl: controlUrl, ...(token === undefined ? {} : { token }) })
  let release: (() => void) | undefined
  let released = false
  let disposed = false
  let health: MagpieHealth | undefined
  let catalog: MagpieCatalog | undefined
  let revision = ''
  let reusedProvider: string | undefined
  let registeredRoutes: string[] = []

  const notify = (info: { ready: boolean; code?: string; status?: number; message?: string }): void => {
    if (disposed) return
    try { config.onModelLaneState?.(info) } catch {}
  }

  const errorFields = (error: unknown): { code: string; status?: number; message: string } => {
    if (error instanceof MagpieControlError) {
      return {
        code: error.code,
        ...(error.status !== undefined ? { status: error.status } : {}),
        message: error.message,
      }
    }
    return { code: 'magpie_offline', message: error instanceof Error ? error.message : String(error) }
  }

  function dropAdapter(): void {
    if (released) return
    released = true
    try { release?.() } catch {}
    release = undefined
  }

  async function loadAndRegister(): Promise<boolean> {
    if (token === undefined) {
      notify({ ready: false, code: 'AUTH_INVALID', status: 401, message: '尚未配对到 XDPool Bridge；模型 lane 未挂载' })
      return false
    }
    try {
      health = await client.health()
    } catch (error) {
      notify({ ready: false, ...errorFields(error) })
      return false
    }
    if (!health.gateway.online || !health.paired) {
      ctx.logger.warn('dsh-xdpool: Magpie 模式已启用，但 Bridge/Gateway 不可达或配对无效；不注册模型，不回退到本地 Node')
      notify({ ready: false, code: 'UNREACHABLE', message: 'Magpie Bridge/Gateway 不可达或配对无效' })
      return false
    }
    try {
      catalog = await client.catalog()
    } catch (error) {
      // Bridge v0.3 intentionally does not serve legacy model catalog groups; surface exact code/status.
      notify({ ready: false, ...errorFields(error) })
      ctx.logger.warn(`dsh-xdpool: Magpie 模型目录不可用：${error instanceof Error ? error.message : String(error)}`)
      return false
    }
    revision = catalog.revision
    const providerMode = config.magpieProviderMode ?? 'auto'
    let existing: string | undefined
    if (providerMode !== 'own') {
      try { existing = findExistingMagpieProvider(ctx.llm.listProviders()) } catch { existing = undefined }
    }
    if (existing !== undefined) {
      dropAdapter()
      reusedProvider = existing
      notify({ ready: true, message: `复用已有 Magpie provider ${existing}` })
      return true
    }
    if (providerMode === 'reuse') {
      dropAdapter()
      reusedProvider = undefined
      notify({ ready: false, code: 'REUSE_PROVIDER_MISSING', message: 'magpieProviderMode=reuse 但未找到已有 Magpie provider' })
      return false
    }
    reusedProvider = undefined
    const built = await createMagpieAdapter({ ctx, client, gatewayBase: health.gateway.baseUrl, catalog })
    if (disposed) return false
    dropAdapter()
    released = false
    registeredRoutes = built.routes()
    if (registeredRoutes.length === 0) {
      notify({ ready: false, code: 'EMPTY_CATALOG', message: 'Magpie 目录为空，不注册模型分组' })
      return false
    }
    release = ctx.llm.registerAdapter(registeredRoutes, built.adapter)
    if (disposed) {
      dropAdapter()
      return false
    }

    // Rebuild 5-minute catalog interval: ALWAYS clear previous intervals first.
    clearMagpieCatalogIntervals()
    const timer = setInterval(() => {
      if (disposed) { clearInterval(timer); catalogIntervals.delete(timer); return }
      void built.refresh().then((result) => {
        if (disposed || !result.changed) return
        revision = result.revision
        try {
          const handle = release as unknown as { replace?: (routes: string[]) => void } | undefined
          if (result.routes.length > 0) {
            handle?.replace?.(result.routes)
            registeredRoutes = result.routes
          } else {
            ;(release as (() => void) | undefined)?.()
            release = undefined
            registeredRoutes = []
          }
        } catch {}
        ctx.logger.info(`dsh-xdpool: Magpie 目录更新 ${result.revision}（${registeredRoutes.length} 个分组）`)
      }).catch((error: unknown) => {
        if (disposed) return
        notify({ ready: false, ...errorFields(error) })
        ctx.logger.warn(`dsh-xdpool: Magpie 目录刷新失败：${error instanceof Error ? error.message : String(error)}`)
      })
    }, 5 * 60_000)
    timer.unref?.()
    catalogIntervals.add(timer)
    ctx.effect(() => () => {
      clearInterval(timer)
      catalogIntervals.delete(timer)
    })
    notify({ ready: true, message: `Magpie 模型 lane 就绪（${registeredRoutes.length} 个分组）` })
    ctx.logger.info(`dsh-xdpool: Magpie 模式就绪，目录 ${catalog.models.length} 个模型，${registeredRoutes.length} 个分组 (${revision})`)
    return true
  }

  ctx.effect(() => () => {
    disposed = true
    dropAdapter()
  })

  const heartbeat = setInterval(() => {
    if (disposed) return
    void (async () => {
      if (token === undefined) return
      try {
        const next = await client.health()
        if (disposed) return
        health = next
        if (!next.gateway.online || !next.paired) {
          if (release !== undefined) {
            dropAdapter()
            catalog = undefined
            notify({ ready: false, code: 'AUTH_INVALID', status: 401, message: 'Magpie 断开或配对失效，已撤下模型 lane' })
          }
          return
        }
        if (release === undefined && reusedProvider === undefined) await loadAndRegister()
      } catch (error) {
        if (disposed) return
        notify({ ready: false, ...errorFields(error) })
        if (release !== undefined) {
          dropAdapter()
          catalog = undefined
        }
      }
    })()
  }, 60_000)
  heartbeat.unref?.()
  ctx.effect(() => () => clearInterval(heartbeat))

  try {
    if (token !== undefined) {
      if (!await loadAndRegister()) return false
    } else {
      notify({ ready: false, code: 'AUTH_INVALID', status: 401, message: 'Magpie 模式已启用但未配对；连接/配对/看额度请使用常驻桥路由' })
      ctx.logger.info('dsh-xdpool: Magpie 模型 lane 未配对，未挂载模型；桥配对与只读额度仍可用')
      return false
    }
  } catch (error) {
    if (disposed) return false
    notify({ ready: false, ...errorFields(error) })
    ctx.logger.warn(`dsh-xdpool: Magpie 模型 lane 启动失败：${error instanceof Error ? error.message : String(error)}`)
    return false
  }
  return !disposed
}
