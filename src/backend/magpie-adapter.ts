/**
 * Pi-ai adapter for Magpie. Its models are exactly what Magpie's official
 * Gateway exposes, grouped for the picker into one provider route per vendor
 * plus one route for routing groups; every request goes to Magpie's Gateway,
 * never to a local XDPool shim.
 */
import { createProvider } from '@earendil-works/pi-ai'
import type { Api, AuthContext, CredentialStore, Model, Provider } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { resolveImageAttachmentAccess, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import type { Context } from '@deepseek-ai/cordis'
import { REQUEST_IMAGE_BUDGETS, WORKBUDDY_STREAM_IDLE_TIMEOUT_MS } from '../adapter.ts'
import {
  formatMagpieModelName, isMagpieRouteGroupId, magpieVendorDisplayName, magpieVendorRouteId,
  MAGPIE_NAME_SEPARATOR, MAGPIE_PROVIDER_NAME, MAGPIE_ROUTE_GROUP_LABEL, MAGPIE_ROUTE_GROUPS_PROVIDER_ID,
} from './magpie-model-name.ts'
import type { MagpieCatalog, MagpieModel } from './protocol.ts'
import type { MagpieControlClient } from './magpie-client.ts'

/** Loopback gateway keys are only names on this machine; this one names DSH. */
export const MAGPIE_CALLER_KEY = 'magpie-dsh-xdpool'

const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const
const LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

const INERT_AUTH: { credentials: CredentialStore; authContext: AuthContext } = {
  credentials: {
    async read() { return undefined },
    async list() { return [] },
    async modify() {
      throw new Error('dsh-xdpool: Magpie route has no pi-ai credential lifecycle')
    },
    async delete() {},
  },
  authContext: {
    async env() { return undefined },
    async fileExists() { return false },
  },
}

function thinkingMap(model: MagpieModel): Record<string, string | null> | undefined {
  if (!model.reasoning || model.reasoningLevels.length === 0) return undefined
  const supported = new Set(model.reasoningLevels)
  const map: Record<string, string | null> = {}
  let matched = false
  for (const level of LEVELS) {
    const hit = supported.has(level)
    if (hit) matched = true
    map[level] = hit ? level : null
  }
  map.off = null
  // No level the host understands (Magpie also reports `none`, `ultra`,
  // `persistent`…): reporting a map here yields zero efforts and makes the
  // host reject the whole catalog group, so declare it non-reasoning instead.
  return matched ? map : undefined
}

/**
 * One picker group: a vendor's models, or every routing group together.
 *
 * The picker groups models by provider route, so a group is a provider route.
 * Model ids stay exactly what Magpie published (`provider/model`, `group/<id>`);
 * only the route they sit under changes, and a request still sends the id.
 */
export interface MagpieProviderGroup {
  routeId: string
  displayName: string
  models: MagpieModel[]
}

/** Split a catalog into picker groups, routing groups first, then vendors in catalog order. */
export function groupMagpieCatalog(models: readonly MagpieModel[]): MagpieProviderGroup[] {
  const groups = new Map<string, MagpieProviderGroup>()
  const add = (routeId: string, displayName: string, model: MagpieModel): void => {
    const group = groups.get(routeId)
    if (group === undefined) groups.set(routeId, { routeId, displayName, models: [model] })
    else group.models.push(model)
  }
  for (const model of models) {
    if (isMagpieRouteGroupId(model.id)) {
      add(MAGPIE_ROUTE_GROUPS_PROVIDER_ID, `${MAGPIE_PROVIDER_NAME}${MAGPIE_NAME_SEPARATOR}${MAGPIE_ROUTE_GROUP_LABEL}`, model)
    } else {
      const routeId = magpieVendorRouteId(model.provider)
      add(routeId, magpieVendorDisplayName(routeId), model)
    }
  }
  return [...groups.values()]
}

function toModel(model: MagpieModel, baseUrl: string, routeId: string): Model<Api> {
  const map = thinkingMap(model)
  return {
    id: model.id,
    // The picker shows this and nothing else; the bare displayName repeats
    // across groups when a row is shown away from its group header, so the name
    // carries the provider (or the fact that the row is a routing group). The
    // id above is what a request sends and stays exactly what Magpie's catalog
    // published.
    name: formatMagpieModelName(model),
    api: 'openai-completions',
    provider: routeId,
    baseUrl,
    input: model.inputModalities.includes('image') ? ['text', 'image'] : ['text'],
    cost: NO_COST,
    contextWindow: model.contextWindow ?? 128_000,
    maxTokens: model.maxOutputTokens ?? 8_192,
    reasoning: map !== undefined,
    ...map === undefined ? {} : { thinkingLevelMap: map },
    compat: { supportsReasoningEffort: map !== undefined },
  } as unknown as Model<Api>
}

export interface MagpieAdapter {
  adapter: PiAiAdapter
  catalog: MagpieCatalog
  /** Provider routes in picker order: routing groups, then vendors. */
  routes: () => string[]
  /** The picker groups behind those routes. */
  groups: () => MagpieProviderGroup[]
  invalidate: () => void
  /** Every model under one route, or under all routes when no route is given. */
  buildModels: (routeId?: string) => Model<Api>[]
  refresh: () => Promise<{ changed: boolean; revision: string; routes: string[] }>
}

export async function createMagpieAdapter(options: {
  ctx: Context
  client: MagpieControlClient
  gatewayBase: string
  catalog: MagpieCatalog
}): Promise<MagpieAdapter> {
  const baseUrl = `${options.gatewayBase.replace(/\/+$/u, '')}/v1`
  let catalog = options.catalog

  const groups = (): MagpieProviderGroup[] => groupMagpieCatalog(catalog.models)
  const routes = (): string[] => groups().map((group) => group.routeId)
  const buildModels = (routeId?: string): Model<Api>[] =>
    groups()
      .filter((group) => routeId === undefined || group.routeId === routeId)
      .flatMap((group) => group.models.map((model) => toModel(model, baseUrl, group.routeId)))

  const makeProvider = (group: MagpieProviderGroup): Provider => {
    const base = createProvider({
      id: group.routeId,
      name: group.displayName,
      auth: {
        apiKey: {
          name: 'Magpie Gateway caller key',
          async resolve() {
            return { auth: { apiKey: MAGPIE_CALLER_KEY }, source: 'Magpie' }
          },
        },
      },
      models: buildModels(group.routeId),
      api: openAICompletionsApi(),
    })
    return { ...base, getModels: () => buildModels(group.routeId) }
  }

  const makeProfile = (group: MagpieProviderGroup): ResolvedPiAiProviderProfile => ({
    provider: group.routeId,
    displayName: group.displayName,
    streamIdleTimeoutMs: WORKBUDDY_STREAM_IDLE_TIMEOUT_MS,
    retryPolicy: resolveRetryPolicy(undefined, 'dsh-xdpool Magpie retryPolicy'),
    configuredMaxTokens: new Map(),
    modelErrors: new Map(),
    ...REQUEST_IMAGE_BUDGETS,
    piProvider: makeProvider(group),
  })

  let profiles = new Map<string, ResolvedPiAiProviderProfile>(groups().map((group) => [group.routeId, makeProfile(group)]))
  const adapter = new PiAiAdapter({
    profiles: () => profiles,
    auth: INERT_AUTH,
    resolveApiKey: async () => MAGPIE_CALLER_KEY,
    resolveAttachments: () => options.ctx.get('attachments'),
    resolveImageAccess: (attachments, ref) =>
      resolveImageAttachmentAccess(attachments, hostPath => options.ctx.get('fs')?.processPathFromHostPath(hostPath), ref),
  })

  const invalidate = (): void => {
    profiles = new Map<string, ResolvedPiAiProviderProfile>(groups().map((group) => [group.routeId, makeProfile(group)]))
  }

  const refresh = async (): Promise<{ changed: boolean; revision: string; routes: string[] }> => {
    const next = await options.client.catalog()
    const changed = next.revision !== catalog.revision
    if (changed) {
      catalog = next
      invalidate()
    }
    return { changed, revision: next.revision, routes: routes() }
  }

  return {
    adapter,
    catalog,
    routes,
    refresh,
    invalidate,
    buildModels,
    groups,
  }
}
