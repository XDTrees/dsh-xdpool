/**
 * Magpie-only DSH mode. When enabled, the plugin deliberately skips the whole
 * local Node lane: no account pool, no shim, no local provider, no local
 * scheduler. Magpie is the only business backend.
 */
import { existsSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { MagpieControlClient, MagpieControlError } from './magpie-client.ts'
import { createMagpieAdapter } from './magpie-adapter.ts'
import {
  isMagpieProviderRouteId, LEGACY_MAGPIE_PROVIDER_ID, MAGPIE_PROVIDER_PREFIX, MAGPIE_ROUTE_GROUPS_PROVIDER_ID,
} from './magpie-model-name.ts'
import { readPairing, writePairing, clearPairing } from './pairing-store.ts'
import { planMigration, readAggregateFile } from './migration.ts'
import { aggregateSettingsPath } from '../store.ts'
import {
  POOL_MAGPIE_ACCOUNTS_PATH, POOL_MAGPIE_ACTION_PATH, POOL_MAGPIE_CATALOG_PATH,
  POOL_MAGPIE_GATEWAY_KEYS_PATH, POOL_MAGPIE_GROUPS_PATH, POOL_MAGPIE_MIGRATION_PLAN_PATH,
  POOL_MAGPIE_PAIR_START_PATH, POOL_MAGPIE_PAIR_STATUS_PATH, POOL_MAGPIE_PLUGINS_PATH,
  POOL_MAGPIE_PROVIDER_MODELS_PATH, POOL_MAGPIE_PROVIDERS_PATH, POOL_MAGPIE_QUOTAS_PATH,
  POOL_MAGPIE_STATUS_PATH,
  POOL_MAGPIE_UNPAIR_PATH, POOL_MAGPIE_USAGE_PATH,
} from '../status-paths.ts'
import {
  MAGPIE_CONTROL_DEFAULT, ProtocolError, isLoopbackUrl, normalizeControlBase,
  type MagpieCatalog, type MagpieHealth,
} from './protocol.ts'

export interface MagpieModeConfig {
  magpieMode?: boolean
  magpieControlUrl?: string
  /**
   * How to handle a Magpie provider that another DSH plugin already registered
   * (for example the profile's `llm-pi-ai` provider id `magpie`):
   *
   * - `auto`: reuse an existing `magpie` provider instead of registering
   *   duplicate `xdpool-magpie-*` groups; register ours only when none exists.
   * - `own`: always register our `xdpool-magpie-*` groups; the caller is responsible for
   *   disabling the other provider to avoid duplicate model ids.
   * - `reuse`: never register a provider; fail visibly if no `magpie` exists.
   */
  magpieProviderMode?: 'auto' | 'own' | 'reuse'
}

/** Find a Magpie provider owned by another plugin (typically llm-pi-ai). */
export function findExistingMagpieProvider(
  providers: readonly { id: string; name: string }[],
): string | undefined {
  const exact = providers.find((provider) => provider.id === 'magpie')
  if (exact !== undefined) return exact.id
  return providers.find((provider) => provider.name === 'Magpie' && !isMagpieProviderRouteId(provider.id))?.id
}

interface PendingPair {
  controlUrl: string
  requestId: string
}

function localRequest(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin === '') return true
  return isLoopbackUrl(origin)
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      try {
        const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {})
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })
}

/**
 * 挂载 Magpie 模式。返回是否就绪：目录加载并注册（或复用）提供者完成即为就绪；
 * 加载失败或实例在加载完成前已卸载为未就绪。R3e 起模式控制器据此决定切换回执。
 */
export async function applyMagpieMode(ctx: Context, config: MagpieModeConfig): Promise<boolean> {
  const stored = readPairing()
  let controlUrl = config.magpieControlUrl ?? stored?.controlUrl ?? MAGPIE_CONTROL_DEFAULT
  try {
    controlUrl = normalizeControlBase(controlUrl)
  } catch {
    controlUrl = MAGPIE_CONTROL_DEFAULT
  }
  let token = stored?.controlUrl === controlUrl ? stored.token : undefined
  let client = new MagpieControlClient({ baseUrl: controlUrl, ...(token === undefined ? {} : { token }) })
  let pending: PendingPair | undefined
  let release: (() => void) | undefined
  let released = false
  /**
   * R3e（F06）：本实例是否已卸载。目录加载是异步的，可能在卸载之后才完成；
   * 那时不得再注册适配器（清理已经跑过，没有人会回收它），已注册的立即释放。
   */
  let disposed = false
  let health: MagpieHealth | undefined
  let catalog: MagpieCatalog | undefined
  let revision = ''
  let reusedProvider: string | undefined
  let registeredRoutes: string[] = []

  /*
   * `provider` keeps its old meaning for readers of the status route: the one
   * provider in use. Magpie now registers one route per picker group, so that
   * is the first of them; `providers` lists them all.
   */
  const state = () => ({
    ok: true,
    mode: 'magpie' as const,
    controlUrl,
    manageUrl: controlUrl,
    paired: token !== undefined,
    providerMode: config.magpieProviderMode ?? 'auto',
    provider: reusedProvider ?? (release === undefined ? undefined : registeredRoutes[0]),
    providers: reusedProvider === undefined ? (release === undefined ? [] : [...registeredRoutes]) : [reusedProvider],
    /**
     * 旧版单一分组 id。本版按供应商拆分后，宿主里针对旧 id 保存的勾选不会自动迁移；
     * 界面/排查可以据此提示用户重新确认，而不是把「选择被重置」误读成「模型丢了」。
     */
    legacyProviderId: LEGACY_MAGPIE_PROVIDER_ID,
    providerSplit: { routeGroups: MAGPIE_ROUTE_GROUPS_PROVIDER_ID, vendors: `${MAGPIE_PROVIDER_PREFIX}-<provider>` },
    health: health === undefined ? undefined : {
      gateway: health.gateway,
      service: health.service,
      protocol: health.service.protocol,
    },
    catalog: catalog === undefined ? undefined : { revision: catalog.revision, models: catalog.models.length, fetchedAt: catalog.fetchedAt },
  })

  function dropAdapter(): void {
    if (released) return
    released = true
    try { release?.() } catch {}
    release = undefined
  }

  /**
   * 加载目录并接入提供者。返回**是否真的就绪**。
   *
   * R3e（复审）：此前所有提前 return 都是 void，外层永远报「就绪」——未配对、网关离线、
   * reuse 却找不到 provider、目录为空、加载期间被卸载，都会被模式控制器当成切换成功。
   * 现在只有「实际注册了分组」或「复用了已有 provider」才算就绪。
   */
  async function loadAndRegister(): Promise<boolean> {
    if (token === undefined) return false
    health = await client.health()
    if (!health.gateway.online || !health.paired) {
      ctx.logger.warn('dsh-xdpool: Magpie 模式已启用，但 Magpie Gateway 离线或配对无效；不注册模型，不回退到本地 Node')
      return false
    }
    catalog = await client.catalog()
    revision = catalog.revision
    /*
     * The current profile may already have a Magpie provider from
     * `@deepseek-ai/dsh-llm-pi-ai` (provider id `magpie`, same Gateway and
     * same group ids). Registering ours beside it would duplicate
     * every model in the picker. `auto` reuses that provider; `own` is the
     * explicit opt-in for replacing it.
     */
    const providerMode = config.magpieProviderMode ?? 'auto'
    /*
     * 旧版把全部 Magpie 模型放在一个分组 `xdpool-magpie` 下；本版拆成
     * `xdpool-magpie-groups` 与 `xdpool-magpie-<vendor>`。宿主按 provider id
     * 保存模型选择，所以升级后旧分组下的勾选会被重置为「全部可见」，而不是
     * 静默沿用。这里明确记录一次，状态接口也会带 providerSplit 供排查。
     */
    ctx.logger.info(
      `dsh-xdpool: Magpie 模型选择器按供应商拆分（路由组 ${MAGPIE_ROUTE_GROUPS_PROVIDER_ID}，供应商 ${MAGPIE_PROVIDER_PREFIX}-<provider>）；`
      + `旧分组 ${LEGACY_MAGPIE_PROVIDER_ID} 的勾选不会自动迁移，请重新确认`,
    )
    let existing: string | undefined
    if (providerMode !== 'own') {
      try {
        existing = findExistingMagpieProvider(ctx.llm.listProviders())
      } catch {
        existing = undefined
      }
    }
    if (existing !== undefined) {
      dropAdapter()
      reusedProvider = existing
      ctx.logger.info(`dsh-xdpool: 检测到已有 Magpie provider "${existing}"，复用而不注册 ${MAGPIE_PROVIDER_PREFIX}-* 分组，避免重复模型`)
      return true
    }
    if (providerMode === 'reuse') {
      dropAdapter()
      reusedProvider = undefined
      ctx.logger.warn('dsh-xdpool: magpieProviderMode=reuse，但没有找到已有的 Magpie provider；不注册模型')
      return false
    }
    reusedProvider = undefined
    const built = await createMagpieAdapter({ ctx, client, gatewayBase: health.gateway.baseUrl, catalog })
    if (disposed) return false
    dropAdapter()
    released = false
    registeredRoutes = built.routes()
    if (registeredRoutes.length === 0) {
      // An empty route set cannot be registered; an empty catalog has nothing to pick anyway.
      ctx.logger.warn('dsh-xdpool: Magpie 目录为空，不注册模型分组')
      return false
    }
    release = ctx.llm.registerAdapter(registeredRoutes, built.adapter)
    if (disposed) {
      dropAdapter()
      return false
    }
    /*
     * Plugin row order normally puts llm-pi-ai before llm-xdpool, but a profile
     * can layer them differently. Check once after the current apply turn so a
     * late `magpie` registration still wins and our duplicate is withdrawn.
     */
    if (providerMode === 'auto') {
      const check = setTimeout(() => {
        if (reusedProvider !== undefined) return
        try {
          const existing = findExistingMagpieProvider(ctx.llm.listProviders())
          if (existing !== undefined && !isMagpieProviderRouteId(existing)) {
            dropAdapter()
            reusedProvider = existing
            ctx.logger.info(`dsh-xdpool: 检测到后注册的 Magpie provider "${existing}"，撤回 ${MAGPIE_PROVIDER_PREFIX}-* 分组`)
          }
        } catch {}
      }, 0)
      check.unref?.()
    }
    const timer = setInterval(() => {
      void built.refresh().then((result) => {
        if (!result.changed) return
        revision = result.revision
        try {
          /*
           * A catalog refresh can bring a vendor or remove the last of one,
           * so the route set itself is replaced, not just re-announced. The
           * adapter has already rebuilt its profiles for the new catalog.
           */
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
        ctx.logger.warn(`dsh-xdpool: Magpie 目录刷新失败：${error instanceof Error ? error.message : String(error)}`)
      })
    }, 5 * 60_000)
    timer.unref?.()
    ctx.effect(() => () => { clearInterval(timer) })
    ctx.logger.info(`dsh-xdpool: Magpie 模式就绪，目录 ${catalog.models.length} 个模型，${registeredRoutes.length} 个分组 (${catalog.revision})`)
    return true
  }

  /**
   * A disconnect must remove the models, not leave a stale picker behind.
   * A recovery may re-register them without asking the user to reselect:
   * model ids are unchanged, so the host's saved selection still resolves.
   */
  const heartbeat = setInterval(() => {
    void (async () => {
      if (token === undefined) return
      try {
        const next = await client.health()
        health = next
        if (!next.gateway.online || !next.paired) {
          if (release !== undefined) {
            dropAdapter()
            catalog = undefined
            ctx.logger.warn('dsh-xdpool: Magpie 断开，已撤下 Magpie 模型；不会回退到本地 Node')
          }
          return
        }
        if (release === undefined && reusedProvider === undefined) await loadAndRegister()
      } catch (error) {
        if (release !== undefined) {
          dropAdapter()
          catalog = undefined
          ctx.logger.warn(`dsh-xdpool: Magpie 健康检查失败，已撤下模型：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    })()
  }, 60_000)
  heartbeat.unref?.()
  ctx.effect(() => () => { clearInterval(heartbeat) })

  ctx.inject(['webServer'], (webCtx) => {
    const routes: (() => void)[] = []
    const register = (path: string, handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void): void => {
      routes.push(webCtx.webServer.register({
        kind: 'exact',
        path,
        handler: async (req, res) => {
          try {
            if (!localRequest(req)) {
              json(res, 403, { ok: false, error: { code: 'forbidden', message: 'origin-not-trusted' } })
              return
            }
            await handler(req, res)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            json(res, 500, { ok: false, error: { code: error instanceof ProtocolError ? error.code : 'internal', message } })
          }
        },
      }))
    }

    register(POOL_MAGPIE_STATUS_PATH, async (req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      const forceRefresh = reqUrl.searchParams.get('refresh') === '1'
      if (forceRefresh || health === undefined || health.gateway.online !== true) {
        try {
          const next = await client.health()
          health = next
          if (!next.gateway.online || (token !== undefined && !next.paired)) {
            if (release !== undefined) {
              dropAdapter()
              catalog = undefined
            }
          } else if (token !== undefined && (catalog === undefined || (release === undefined && reusedProvider === undefined))) {
            await loadAndRegister()
          }
        } catch (error) {
          health = {
            ok: true,
            service: health?.service ?? { name: 'magpie-xdpool', version: '0.1.0', protocol: '1.0' },
            gateway: { baseUrl: health?.gateway.baseUrl ?? 'http://127.0.0.1:3425', version: health?.gateway.version ?? '', online: false, latencyMs: null },
            paired: false,
          }
          if (release !== undefined) {
            dropAdapter()
            catalog = undefined
          }
          ctx.logger.warn(`dsh-xdpool: Magpie 状态读取失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      json(res, 200, { ok: true, magpieMode: state() })
    })

    register(POOL_MAGPIE_PAIR_START_PATH, async (req, res) => {
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: { code: 'bad_request', message: 'POST only' } })
      const body = await readBody(req)
      const requested = typeof body.controlUrl === 'string' && body.controlUrl !== '' ? body.controlUrl : controlUrl
      try {
        const next = new MagpieControlClient({ baseUrl: normalizeControlBase(requested) })
        const challenge = await next.startPairing('DSH XDPool', process.env.DSH_VERSION ?? 'unknown')
        pending = { controlUrl: next.baseUrl, requestId: challenge.requestId }
        json(res, 200, {
          ok: true,
          controlUrl: next.baseUrl,
          requestId: challenge.requestId,
          code: challenge.code,
          expiresAt: challenge.expiresAt,
        })
      } catch (error) {
        json(res, 502, {
          ok: false,
          error: {
            code: error instanceof MagpieControlError ? error.code : 'magpie_offline',
            message: error instanceof Error ? error.message : String(error),
          },
        })
      }
    })

    register(POOL_MAGPIE_PAIR_STATUS_PATH, async (req, res) => {
      if (req.method !== 'GET') return json(res, 405, { ok: false, error: { code: 'bad_request', message: 'GET only' } })
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const requestId = url.searchParams.get('requestId') ?? pending?.requestId ?? ''
      if (requestId === '' || pending === undefined) {
        return json(res, 400, { ok: false, error: { code: 'bad_request', message: '缺少 requestId，请先发起配对' } })
      }
      try {
        const pair = new MagpieControlClient({ baseUrl: pending.controlUrl })
        const status = await pair.pairStatus(requestId)
        if (status.status === 'approved' && status.token !== undefined) {
          controlUrl = pending.controlUrl
          token = status.token
          client = new MagpieControlClient({ baseUrl: controlUrl, token })
          writePairing({
            version: 1,
            controlUrl,
            token,
            ...(status.clientId === undefined ? {} : { clientId: status.clientId }),
            savedAt: new Date().toISOString(),
          })
          try {
            await loadAndRegister()
          } catch (error) {
            ctx.logger.warn(`dsh-xdpool: 配对成功但 Magpie 目录加载失败：${error instanceof Error ? error.message : String(error)}`)
          }
        }
        json(res, 200, { ok: true, status: status.status, paired: token !== undefined })
      } catch (error) {
        json(res, 502, { ok: false, error: { code: 'magpie_offline', message: error instanceof Error ? error.message : String(error) } })
      }
    })

    register(POOL_MAGPIE_UNPAIR_PATH, async (req, res) => {
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: { code: 'bad_request', message: 'POST only' } })
      try { await client.unpair() } catch {}
      clearPairing()
      token = undefined
      health = undefined
      catalog = undefined
      dropAdapter()
      json(res, 200, { ok: true, paired: false })
    })

    register(POOL_MAGPIE_USAGE_PATH, async (req, res) => {
      if (token === undefined) return json(res, 401, { ok: false, error: { code: 'not_paired', message: '尚未配对' } })
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const period = url.searchParams.get('period') ?? '30d'
      const usage = await client.usage(period)
      json(res, 200, { ok: true, usage })
    })

    register(POOL_MAGPIE_QUOTAS_PATH, async (req, res) => {
      if (token === undefined) return json(res, 401, { ok: false, error: { code: 'not_paired', message: '尚未配对' } })
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const kept = url.searchParams.get('kept') === '1'
      const quotas = await client.quotas(kept)
      json(res, 200, { ok: true, quotas })
    })

    register(POOL_MAGPIE_ACCOUNTS_PATH, async (_req, res) => {
      if (token === undefined) return json(res, 401, { ok: false, error: { code: 'not_paired', message: '尚未配对' } })
      const accounts = await client.accounts()
      json(res, 200, { ok: true, accounts })
    })

    register(POOL_MAGPIE_CATALOG_PATH, async (req, res) => {
      if (token === undefined) return json(res, 401, { ok: false, error: { code: 'not_paired', message: '尚未配对' } })
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.searchParams.get('refresh') === '1' || catalog === undefined) {
        const refreshed = url.searchParams.get('refresh') === '1' ? await client.refresh() : undefined
        if (refreshed !== undefined) {
          health = refreshed.health
          catalog = refreshed.catalog
          revision = refreshed.catalog.revision
        } else {
          catalog = await client.catalog()
          revision = catalog.revision
        }
      }
      json(res, 200, { ok: true, catalog })
    })

    register(POOL_MAGPIE_PROVIDERS_PATH, async (_req, res) => {
      if (token === undefined) return json(res, 401, { ok: false, error: { code: 'not_paired', message: '尚未配对' } })
      try {
        const providers = await client.providers()
        json(res, 200, { ok: true, providers })
      } catch (error) {
        const status = error instanceof MagpieControlError && error.status !== undefined ? error.status : 502
        json(res, status, { ok: false, error: { code: error instanceof MagpieControlError ? error.code : 'magpie_error', message: error instanceof Error ? error.message : String(error) } })
      }
    })

    register(POOL_MAGPIE_PROVIDER_MODELS_PATH, async (req, res) => {
      if (token === undefined) return json(res, 401, { ok: false, error: { code: 'not_paired', message: '尚未配对' } })
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      const providerId = (reqUrl.searchParams.get('providerId') ?? '').trim()
      if (providerId === '') return json(res, 400, { ok: false, error: { code: 'bad_request', message: '缺少 providerId' } })
      try {
        const data = await client.providerModels(providerId)
        json(res, 200, { ok: true, providerId, ...data })
      } catch (error) {
        const status = error instanceof MagpieControlError && error.status !== undefined ? error.status : 502
        json(res, status, { ok: false, error: { code: error instanceof MagpieControlError ? error.code : 'magpie_error', message: error instanceof Error ? error.message : String(error) } })
      }
    })

    register(POOL_MAGPIE_GROUPS_PATH, async (_req, res) => {
      if (token === undefined) return json(res, 401, { ok: false, error: { code: 'not_paired', message: '尚未配对' } })
      try {
        const groups = await client.groups()
        json(res, 200, { ok: true, groups })
      } catch (error) {
        const status = error instanceof MagpieControlError && error.status !== undefined ? error.status : 502
        json(res, status, { ok: false, error: { code: error instanceof MagpieControlError ? error.code : 'magpie_error', message: error instanceof Error ? error.message : String(error) } })
      }
    })

    register(POOL_MAGPIE_PLUGINS_PATH, async (_req, res) => {
      if (token === undefined) return json(res, 401, { ok: false, error: { code: 'not_paired', message: '尚未配对' } })
      try {
        const plugins = await client.plugins()
        json(res, 200, { ok: true, plugins })
      } catch (error) {
        const status = error instanceof MagpieControlError && error.status !== undefined ? error.status : 502
        json(res, status, { ok: false, error: { code: error instanceof MagpieControlError ? error.code : 'magpie_error', message: error instanceof Error ? error.message : String(error) } })
      }
    })

    register(POOL_MAGPIE_GATEWAY_KEYS_PATH, async (_req, res) => {
      if (token === undefined) return json(res, 401, { ok: false, error: { code: 'not_paired', message: '尚未配对' } })
      try {
        const keys = await client.gatewayKeys()
        json(res, 200, { ok: true, keys })
      } catch (error) {
        const status = error instanceof MagpieControlError && error.status !== undefined ? error.status : 502
        json(res, status, { ok: false, error: { code: error instanceof MagpieControlError ? error.code : 'magpie_error', message: error instanceof Error ? error.message : String(error) } })
      }
    })

    register(POOL_MAGPIE_ACTION_PATH, async (req, res) => {
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: { code: 'bad_request', message: 'POST only' } })
      if (token === undefined) return json(res, 401, { ok: false, error: { code: 'not_paired', message: '尚未配对' } })
      const body = await readBody(req)
      try {
        const result = await client.action(body)
        if (body.id === 'refresh' || body.id === 'provider.toggle' || body.id === 'provider.models' || body.id === 'group.routing') {
          try {
            const refreshed = await client.refresh()
            health = refreshed.health
            catalog = refreshed.catalog
            revision = refreshed.catalog.revision
          } catch {}
        }
        json(res, 200, { ok: true, result, magpieMode: state() })
      } catch (error) {
        const status = error instanceof MagpieControlError && error.status !== undefined ? error.status : 502
        json(res, status, { ok: false, error: { code: error instanceof MagpieControlError ? error.code : 'magpie_error', message: error instanceof Error ? error.message : String(error) } })
      }
    })

    register(POOL_MAGPIE_MIGRATION_PLAN_PATH, async (_req, res) => {
      const aggregatePath = aggregateSettingsPath()
      const localPresent = aggregatePath !== undefined && existsSync(aggregatePath)
      const aggregate = localPresent && aggregatePath !== undefined ? readAggregateFile(aggregatePath) : {}
      let magpieAccounts: Awaited<ReturnType<MagpieControlClient['accounts']>> = []
      if (token !== undefined) {
        try {
          magpieAccounts = await client.accounts()
        } catch {}
      }
      const plan = planMigration({
        aggregate,
        aggregatePath: aggregatePath ?? '(未定位本地数据目录)',
        magpieAccounts,
      })
      json(res, 200, {
        ok: true,
        localPresent,
        plan,
      })
    })

    ctx.effect(() => () => {
      disposed = true
      for (const dispose of routes.splice(0)) {
        try { dispose() } catch {}
      }
      dropAdapter()
    })
  })

  try {
    if (token !== undefined) {
      if (!await loadAndRegister()) return false
    } else {
      // 未配对：没有目录可加载，按未就绪返回，让切换回执如实说明。
      ctx.logger.info('dsh-xdpool: Magpie 模式已启用，但尚未配对；请通过 /dsh-xdpool/magpie/pair/start 配对')
      return false
    }
  } catch (error) {
    // R3e：实例已卸载时的迟到失败不是“启动失败”，不再记为警告。
    if (disposed) return false
    ctx.logger.warn(`dsh-xdpool: Magpie 模式启动失败：${error instanceof Error ? error.message : String(error)}`)
    return false
  }
  return !disposed
}
