/**
 * Pi-ai adapter for Magpie. One DSH provider whose models are exactly what
 * Magpie's official Gateway exposes; every request goes to Magpie's Gateway,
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
import type { MagpieCatalog, MagpieModel } from './protocol.ts'
import type { MagpieControlClient } from './magpie-client.ts'

export const MAGPIE_PROVIDER_ID = 'xdpool-magpie'
export const MAGPIE_PROVIDER_NAME = 'Magpie'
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
  for (const level of LEVELS) map[level] = supported.has(level) ? level : null
  map.off = null
  return map
}

function toModel(model: MagpieModel, baseUrl: string): Model<Api> {
  const map = thinkingMap(model)
  return {
    id: model.id,
    name: model.displayName,
    api: 'openai-completions',
    provider: MAGPIE_PROVIDER_ID,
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
  providerId: string
  displayName: string
  adapter: PiAiAdapter
  catalog: MagpieCatalog
  refresh: () => Promise<{ changed: boolean; revision: string }>
  invalidate: () => void
  buildModels: () => Model<Api>[]
}

export async function createMagpieAdapter(options: {
  ctx: Context
  client: MagpieControlClient
  gatewayBase: string
  catalog: MagpieCatalog
}): Promise<MagpieAdapter> {
  const baseUrl = `${options.gatewayBase.replace(/\/+$/u, '')}/v1`
  let catalog = options.catalog

  const buildModels = (): Model<Api>[] => catalog.models.map((model) => toModel(model, baseUrl))

  const makeProvider = (): Provider => {
    const base = createProvider({
      id: MAGPIE_PROVIDER_ID,
      name: MAGPIE_PROVIDER_NAME,
      auth: {
        apiKey: {
          name: 'Magpie Gateway caller key',
          async resolve() {
            return { auth: { apiKey: MAGPIE_CALLER_KEY }, source: 'Magpie' }
          },
        },
      },
      models: buildModels(),
      api: openAICompletionsApi(),
    })
    return { ...base, getModels: () => buildModels() }
  }

  const makeProfile = (piProvider: Provider): ResolvedPiAiProviderProfile => ({
    provider: MAGPIE_PROVIDER_ID,
    displayName: MAGPIE_PROVIDER_NAME,
    streamIdleTimeoutMs: WORKBUDDY_STREAM_IDLE_TIMEOUT_MS,
    retryPolicy: resolveRetryPolicy(undefined, 'dsh-xdpool Magpie retryPolicy'),
    configuredMaxTokens: new Map(),
    modelErrors: new Map(),
    ...REQUEST_IMAGE_BUDGETS,
    piProvider,
  })

  let profiles = new Map<string, ResolvedPiAiProviderProfile>([[MAGPIE_PROVIDER_ID, makeProfile(makeProvider())]])
  const adapter = new PiAiAdapter({
    profiles: () => profiles,
    auth: INERT_AUTH,
    resolveApiKey: async () => MAGPIE_CALLER_KEY,
    resolveAttachments: () => options.ctx.get('attachments'),
    resolveImageAccess: (attachments, ref) =>
      resolveImageAttachmentAccess(attachments, hostPath => options.ctx.get('fs')?.processPathFromHostPath(hostPath), ref),
  })

  const invalidate = (): void => {
    profiles = new Map<string, ResolvedPiAiProviderProfile>([[MAGPIE_PROVIDER_ID, makeProfile(makeProvider())]])
  }

  const refresh = async (): Promise<{ changed: boolean; revision: string }> => {
    const next = await options.client.catalog()
    const changed = next.revision !== catalog.revision
    if (changed) {
      catalog = next
      invalidate()
    }
    return { changed, revision: next.revision }
  }

  return {
    providerId: MAGPIE_PROVIDER_ID,
    displayName: MAGPIE_PROVIDER_NAME,
    adapter,
    catalog,
    refresh,
    invalidate,
    buildModels,
  }
}
