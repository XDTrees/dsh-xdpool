/**
 * The `xdpool` pi-ai provider: one loopback-backed adapter registered
 * into the Harness LLM seam, assembled from public `dsh-llm-pi-ai` extension
 * points. Every model points at the shim; account rotation stays inside it.
 *
 * Assembly (createProvider + openAICompletionsApi + inert auth plane + the
 * shim's in-process secret as apiKey) follows corrinehu/dsh-workbuddy-connect
 * (MIT, Copyright (c) 2026 Corrine Hu) and dingminhua/dsh-connect-workbuddy
 * (MIT), both designed and validated against this host.
 *
 * @module dsh-xdpool/adapter
 */
import { createProvider } from '@earendil-works/pi-ai'
import type { Api, AuthContext, CredentialStore, Model, Provider } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { resolveImageAttachmentAccess, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import type { Context } from '@deepseek-ai/cordis'
import { badgeLabels, shouldSpellOutFree } from './badges.ts'
import { enrichCatalogModelAt, wbNativeBadgeFor } from './wb-promo.ts'
import type { WorkBuddyCatalog, WorkBuddyModelInfo } from './catalog.ts'
import { isAggregateCatalog, type AggregateCatalog, type AggregateModelRow } from './aggregate.ts'
import type { ComboModelRow } from './combos.ts'
import { isComboRow } from './combos.ts'
import { resolveImageCapability, type ImageOverride } from './model-visibility.ts'
import type { WorkBuddyShim } from './shim.ts'
import type { FreeModelRow } from './free-catalog.ts'
/** Provider route this bundle owns. */
/** Provider route this bundle owns for the domestic (CN) gateway. */
export const XDPOOL_PROVIDER = 'xdpool'
/** Provider route this bundle owns for the international gateway. */
export const XDPOOL_GLOBAL_PROVIDER = 'xdpool-global'
/**
 * Provider route this bundle owns for the aggregate lane.
 *
 * A THIRD id rather than a fourth row on an existing one: the two pool lanes
 * share the pool's rotation, its credits and its automation, and the aggregate
 * lane shares none of them — it holds the user's own key and has no account to
 * rotate. Folding its rows into a pool lane would put a third-party provider's
 * failures into the pool's cooldown table and its spend into the pool's usage
 * panel, both of which the user reads as WorkBuddy traffic.
 */
export const XDPOOL_AGGREGATE_PROVIDER = 'xdpool-aggregate'
/**
 * Provider route for `XD apixd` alone.
 *
 * Its OWN id, not a row inside `xdpool-aggregate`: the aggregate group is a
 * directory of seventy-odd vendors and apixd is the one member whose rows carry
 * a per-group rate and a single-account rule. Sharing a group meant a
 * seventy-row list where the rate column applied to one vendor, and a display
 * name that had to repeat a vendor name the group header never said.
 *
 * The model ids are NOT affected: every row still publishes `apixd/<model>`,
 * because that prefix is the provider id inside the composite id, which is what
 * the loopback shim parses. This constant names a DSH provider ROUTE, and the
 * two vocabularies never meet.
 */
export const XDPOOL_APIXD_PROVIDER = 'xdpool-apixd'
/**
 * Provider route for the免密 free lane.
 *
 * A distinct id for the same reason as the aggregate lane: this lane draws on a
 * POOLED gateway credential with its own per-session quota, so folding its rows
 * into a pool lane would put a shared-quota 429 into the pool's cooldown table
 * and its tokens into the pool's usage panel — both of which the user reads as
 * their own WorkBuddy traffic.
 */
export const XDPOOL_FREE_PROVIDER = 'xdpool-free'
/**
 * Display name the free lane registers under, so the picker can group it.
 *
 * It is the only extra lane: the co-paid (EAC) lane that used to sit beside it
 * was removed on the user's instruction, because its whole reason for existing
 * was a sealed shared-signing entry only the original build's host could open,
 * and a lane that answers 503 for everyone else is worse than no lane at all.
 */
export const EXTRA_LANE_NAMES = {
  free: 'XD Pool · 免费模型',
} as const
/** The provider id each region registers as. */
export const POOL_PROVIDER_BY_REGION = {
  cn: XDPOOL_PROVIDER,
  global: XDPOOL_GLOBAL_PROVIDER,
} as const
/**
 * The name each pool region shows in the model picker.
 *
 * It is the CHANNEL's name, not the plugin's.
 *
 * Every account in these two pools arrived through a scan sign-in on the channel card, so the
 * reader who picked a model here was working with "WorkBuddy 国内版" a moment earlier. Calling
 * the group "XD Pool" asked them to learn a second name for the same accounts — and, because
 * the vendored pack registers the same two pools under its own ids, it produced FOUR groups
 * where two belonged.
 *
 * The provider IDS are untouched: the host persists a selection by id, so renaming a group
 * must never move it. Only what the reader sees changes.
 */
/**
 * What the picker calls each lane, named after the VENDOR rather than after this plugin.
 *
 * `XD Pool（国内版）` described the implementation, not the product: a reader looking for
 * their WorkBuddy models had to know that "XD Pool" meant them. The other fourteen channels
 * are already listed under their own names, so these two read as the odd ones out.
 */
export const POOL_NAME_BY_REGION = {
  cn: 'WorkBuddy 国内版',
  global: 'WorkBuddy 国际版',
} as const
/** Provider idle ceiling while one stream read is outstanding. */
export const WORKBUDDY_STREAM_IDLE_TIMEOUT_MS = 300_000
/**
 * Image-request budgets for every route this factory builds.
 *
 * `requestImageBudgetCount` is load-bearing on the 0.2.x host, not decoration.
 * `dsh-llm-pi-ai` derives the per-image cap with
 *
 *   floor(maxRequestImageBytes / requestImageBudgetCount / 4) * 3
 *
 * so an absent count makes that NaN, and `dsh-attachment-local` then refuses the
 * request with `INVALID_ATTACHMENT_REF: Image request maxImageBytes must be a
 * positive integer.` — the image pass the capability gate, then fail at
 * serialization. The pinned 0.1.5 build this plugin was verified against never
 * read the field (#239 recorded it as absent from that line), which is why it
 * went missing precisely where a host upgrade made it mandatory.
 *
 * `maxImageBytes` is the same host's hard per-image cap; keeping it at the old
 * encoded-byte target preserves the behaviour this plugin had before the field
 * existed, instead of silently raising every image to the host default.
 */
export const REQUEST_IMAGE_BUDGETS = {
  maxRequestImageBytes: 20_971_520,
  requestImagePixelBudget: 4_194_304,
  /** 0.1.x pin: the encoded-byte target. Still spread for older hosts. */
  requestImageMaxBytes: 1_048_576,
  /** 0.2.x: how many images share `maxRequestImageBytes`. */
  requestImageBudgetCount: 8,
  /** 0.2.x: hard per-image byte cap. */
  maxImageBytes: 1_048_576,
} as const

/**
 * The per-image byte cap the 0.2.x host derives from these budgets.
 *
 * Mirrors the host's arithmetic so a missing/zero count produces NaN HERE, in a
 * unit test, rather than a rejected image in the user's chat.
 */
export function requestImageMaxBytes(): number {
  const allocated = Math.floor(
    REQUEST_IMAGE_BUDGETS.maxRequestImageBytes / REQUEST_IMAGE_BUDGETS.requestImageBudgetCount / 4,
  ) * 3
  return Math.min(allocated, REQUEST_IMAGE_BUDGETS.maxImageBytes)
}
/**
 * Inert pi-ai auth plane. The route authenticates only through the shim shared
 * secret resolved per request, so pi-ai's own credential lifecycle must never
 * manufacture a credential for it.
 */
const INERT_AUTH: { credentials: CredentialStore; authContext: AuthContext } = {
  credentials: {
    async read() { return undefined },
    async list() { return [] },
    async modify() {
      throw new Error('dsh-xdpool: this route has no pi-ai credential lifecycle')
    },
    async delete() {},
  },
  authContext: {
    async env() { return undefined },
    async fileExists() { return false },
  },
}
/** No per-token pricing is knowable for a subscription quota; report zero. */
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const
export interface WorkBuddyAdapterOptions {
  shim: WorkBuddyShim
  catalog: WorkBuddyCatalog | AggregateCatalog
  /** Plugin context; the pi-ai adapter reads `attachments`/`fs` from it. */
  ctx: Context
  providerId?: string
  displayName?: string
  /**
   * The rows this provider serves, when it is a LATER lane rather than a pool.
   *
   * A fourth route registers its own provider id, so it owns its whole roster
   * and `catalog` is never consulted for it — passing a pool catalog there is not
   * a silent default, it is ignored on purpose. The roster is read per call,
   * exactly like the pool's, so a refresh that lands after startup is visible
   * without a restart.
   */
  extraRows?: (() => readonly FreeModelRow[]) | undefined
  /**
   * Whether this region's pool holds at least one account — issue #204.
   *
   * Without it the provider published the built-in roster even on a machine with
   * nobody signed in: the picker showed a full WorkBuddy group whose every call
   * could only fail. Both other adapters answer "no catalogue" when they have no
   * credential (`providerCatalogVisible` in the pack, and the Doubao adapter
   * since #169), and this one is no different.
   */
  hasAccounts?: (() => boolean) | undefined
  /**
   * Which aggregate rows this route serves, when the lane is SPLIT.
   *
   * `xdpool-aggregate` and `xdpool-apixd` are two picker groups over ONE
   * catalogue, so each has to name its half: reading the whole catalogue from
   * both would list every apixd model twice, and filtering in the component
   * would leave the host's discovery answer disagreeing with the adapter.
   * Omitted means "the whole lane", which is how the single-group days worked.
   */
  aggregateRows?: (catalog: AggregateCatalog) => readonly (AggregateModelRow | ComboModelRow)[]
  /**
   * Print the row's own label, without the vendor prefix or the ` · vendorId`
   * suffix.
   *
   * Only a group that IS the vendor can set this: `APIXD DeepSeek V4 Pro · x0.09`
   * needs neither the vendor name twice nor the id it just used as its title.
   * The aggregate group keeps both, because there the vendor is the only thing
   * distinguishing two identically named rows.
   */
  bareVendorName?: boolean
  /**
   * The card's per-model image switch, read at BUILD time.
   *
   * Injected as a getter rather than captured so a click in the card is visible
   * on the next catalogue build (`invalidateCatalog` rebuilds it), which is the
   * only moment the host re-reads `input`. Returning `undefined` — the default
   * when nobody passes one — means "no override", which every row already
   * handles by falling back to the vendor flag.
   */
  imageOverride?: ((providerId: string, modelId: string) => ImageOverride | undefined) | undefined
}
/** What {@link createWorkBuddyAdapter} hands back. */
export interface WorkBuddyAdapter {
  providerId: string
  displayName: string
  adapter: PiAiAdapter
  /** Rebuild the pi-ai model list from the current catalog. */
  buildModels: () => Model<Api>[]
  /** Rebuild the adapter's provider snapshot; call after a catalog update. */
  invalidate: () => void
}
/**
 * What `ctx.llm.registerAdapter` hands back: a disposer that also carries
 * `replace(routes)`.
 *
 * `replace` is the only plugin-reachable way to make the host announce
 * `llm/adapters-updated`. The host emits it from its private `commitRoutes`, so
 * a plugin that rebuilds its adapter cannot tell the UI directly — it re-commits
 * the route set through this handle and the host does the announcing. Without
 * it a live catalog change stays invisible until the app restarts, which is
 * exactly the "model list is frozen" complaint.
 */
export type AdapterHandle = (() => void) & { replace: (providers: string[]) => void }/** pi-ai input modalities: images only when the catalog advertises them. */
function modelInput(supportsImages: boolean): ('text' | 'image')[] {
  return supportsImages ? ['text', 'image'] : ['text']
}
/** Map only levels the catalog advertises; undeclared DSH levels stay off. */
function thinkingLevelMap(info: WorkBuddyModelInfo): Record<string, string | null> | undefined {
  const efforts = info.supportedEfforts
  if (efforts === undefined || efforts.length === 0) return undefined
  const levels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  const map: Record<string, string | null> = {}
  for (const level of levels) map[level] = (efforts as readonly string[]).includes(level) ? level : null
  map['off'] = null
  return map
}
/** Middle-dot separator: unambiguous between the model's own hyphens and the
 *  rate/badge suffix. Matches the LaoDing family convention. */
const DISPLAY_SEPARATOR = ' · '
/** Map an upstream tag code to the localized promo label shown next to the
 *  credit rate in the model picker. Both `free` and `limited-free` collapse to
 *  the same short label so the dropdown row stays scannable. */
const TAG_LABEL: Readonly<Record<string, string>> = {
  'free': '限时免费',
  'limited-free': '限时免费',
  'night-discount': '夜间折扣',
}
/** Resolve the display suffix (`xN.NN`, promo badges) for one catalog row.
 *  Returns `undefined` when there's nothing to show — the name is left alone
 *  so we don't tack a trailing separator on a plain model. */
function displaySuffix(info: WorkBuddyModelInfo): string | undefined {
  const enriched = enrichCatalogModelAt(info, Date.now())
  const rate = enriched.effectiveMultiplier ?? info.multiplier
  const parts: string[] = []
  // `multiplier: 0` is the gateways' own spelling of "free" (`credits:
  // "x0.00"`), so it prints as the free badge instead of "x0.00" — which read
  // as a zero-cost rate and carried no promo label at all.
  //
  // `shouldSpellOutFree` suppresses that when the gateway ALSO badged the row:
  // `hy3` arrives as `multiplier: 0` AND `badge:限时免费`, and emitting both
  // rendered the one fact twice ("免费 · 限时免费"). The gateway's own wording is
  // the more informative of the two, so it wins — and the badge loop below
  // supplies it.
  if (shouldSpellOutFree(info) || (rate === 0 && enriched.promoBadges?.some(b => b.free && b.active) === true)) {
    parts.push('免费')
  } else if (
    // The `!== 0` guard is load-bearing, not redundant: a zero-priced row that
    // carries a badge falls through BOTH branches, and without the guard it
    // would print the bare rate "x0.00" that the badge exists to replace.
    rate !== 0
    && typeof rate === 'number'
    && Number.isFinite(rate)
    && enriched.promoBadges?.some(b => b.free && b.active) !== true
  ) {
    parts.push(`x${rate.toFixed(2)}`)
  }
  for (const tag of enriched.tags ?? info.tags ?? []) {
    const label = TAG_LABEL[tag]
    if (label !== undefined && !parts.includes(label)) parts.push(label)
  }
  // The gateway ALSO writes promotions into `tags` as `badge:<label>:#RRGGBB`,
  // which TAG_LABEL above never matched, so a model the gateway had explicitly
  // marked as promoted used to render like any paid one. Shown verbatim: the
  // label is already the string a user should read, and translating it here
  // would need a table that goes stale the first time a badge is reworded.
  for (const label of badgeLabels(info.tags)) {
    if (!parts.includes(label)) parts.push(label)
  }
  // Multi-badges from `/v3/config` `modelPromotions` + `modelTiers` (clock-aware):
  // active badges carry their live label; non-free models still print their rate
  // above (`· x0.xx`) alongside the promo label.
  for (const badge of enriched.promoBadges ?? []) {
    if (badge.active && !parts.includes(badge.label)) parts.push(badge.label)
  }
  return parts.length === 0 ? undefined : parts.join(DISPLAY_SEPARATOR)
}
/** Apply the catalog's rate + promo badges to one model's display name.
 *  Display-only: the wire request is built from `model.id`, so renaming here
 *  cannot affect routing, token, or upstream accounting. DSH 0.1.2's composer
 *  (`ModelSelect`) renders `model.name` only, which is why the rate and
 *  badges ride the name rather than a separate description column. */
function withCatalogDisplay(name: string, info: WorkBuddyModelInfo): string {
  const suffix = displaySuffix(info)
  return suffix === undefined ? name : `${name}${DISPLAY_SEPARATOR}${suffix}`
}
/**
 * The `compat` every row pointing at the loopback shim carries.
 *
 * `sendSessionAffinityHeaders` is the whole reason this exists. pi-ai offers
 * `GenerateOptions.sessionId` to an OpenAI-shaped API as session-affinity
 * headers, but it defaults the flag OFF for any endpoint it does not recognise
 * (`detectCompat` returns `sendSessionAffinityHeaders: false`). Our rows point
 * at `127.0.0.1`, so without this override the session id the agent loop puts on
 * every request is silently dropped, and the shim cannot tell which
 * conversation a turn belongs to — the ledger files each call under a
 * per-request id and the panel can only show "some account served something".
 *
 * Turning it on costs one header pair on a request that goes to our own loopback
 * listener. `openai` format is chosen deliberately over `openrouter`: the
 * shim reads `x-session-affinity`, and the `openrouter` format sends
 * `x-session-id` instead, which nothing on this path reads.
 *
 * Verified present in both pi-ai generations this plugin has shipped against
 * (0.85.1 pinned here, and the 1.x line the current host bundles), so this does
 * not pin the plugin to one host release.
 */
const LOOPBACK_COMPAT = {
  sendSessionAffinityHeaders: true,
  sessionAffinityFormat: 'openai',
} as const
/** Build one pi-ai model descriptor pointing at the loopback shim. */
function toPiModel(
  info: WorkBuddyModelInfo,
  baseUrl: string,
  providerId: string,
  supportsImages = info.supportsImages,
): Model<Api> {
  const map = thinkingLevelMap(info)
  return {
    id: info.id,
    name: withCatalogDisplay(info.name, info),
    api: 'openai-completions',
    provider: providerId,
    baseUrl,
    input: modelInput(supportsImages),
    cost: NO_COST,
    contextWindow: info.contextWindow,
    maxTokens: info.maxOutputTokens,
    reasoning: map !== undefined,
    ...map === undefined ? {} : { thinkingLevelMap: map },
    compat: { ...LOOPBACK_COMPAT, supportsReasoningEffort: map !== undefined },
  } as unknown as Model<Api>
}
/**
 * Build one pi-ai model descriptor for an aggregate row.
 *
 * Every row points at the same loopback shim, exactly like the pool lanes — the
 * composite id in `id` is what tells the shim which upstream to reach. Context
 * and output ceilings come from the provider's own listing, with the shared
 * defaults applied when it declined to say; guessing low would make pi-ai
 * compact a conversation early, guessing high would let it run into the
 * provider's real limit and get a 400 the user cannot explain.
 */
function toAggregateModel(
  row: AggregateModelRow,
  baseUrl: string,
  providerId: string,
  bare = false,
  supportsImages = row.supportsImages,
): Model<Api> {
  return {
    id: row.id,
    // The ` · vendorId` suffix tells a user WHICH of seventy vendors a row
    // belongs to. A group that is one vendor says it in its header, so the
    // suffix there is the same word twice (`APIXD … · apixd`).
    name: bare ? row.label : `${row.name}${DISPLAY_SEPARATOR}${row.providerId}`,
    api: 'openai-completions',
    provider: providerId,
    baseUrl,
    input: modelInput(supportsImages),
    cost: NO_COST,
    contextWindow: row.contextWindow,
    maxTokens: row.maxOutputTokens,
    // Third-party listings do not describe reasoning, so the honest answer is
    // "unknown" — which for pi-ai means "do not offer the thinking control"
    // rather than "offer it and send a parameter the provider may reject".
    reasoning: false,
    compat: { supportsReasoningEffort: false },
  } as unknown as Model<Api>
}
/**
 * Build one pi-ai model descriptor for a chain row.
 *
 * A chain is not a vendor, so there is no `providerId` to suffix onto the name —
 * the chain's own name already says what it is, and the member ids are what the
 * picker expands it into. Capacities are the intersection the chain builder
 * computed, so pi-ai compacts early enough for the weakest member instead of
 * letting the turn run past it.
 */
function toComboModel(
  row: ComboModelRow,
  baseUrl: string,
  providerId: string,
  supportsImages = row.supportsImages,
): Model<Api> {
  return {
    id: row.id,
    name: row.name,
    api: 'openai-completions',
    provider: providerId,
    baseUrl,
    input: modelInput(supportsImages),
    cost: NO_COST,
    contextWindow: row.contextWindow,
    maxTokens: row.maxOutputTokens,
    // A chain does not advertise reasoning: it cannot know whether the member
    // that answers understands the parameter, and pi-ai's thinking control maps
    // onto it one-to-one.
    reasoning: false,
    compat: { supportsReasoningEffort: false },
  } as unknown as Model<Api>
}
/**
 * Build one pi-ai model descriptor for a free lane row.
 *
 * The thinking control IS offered here, unlike the aggregate lane: this lane
 * publishes a measured `efforts` menu, so "unknown" would withhold a control the
 * user demonstrably has. The ceiling comes from the lane's own capability table
 * rather than a model card, because the table is what the lane was probed
 * against.
 */
function toExtraLaneModel(
  row: FreeModelRow,
  baseUrl: string,
  providerId: string,
  supportsImages = row.vision,
): Model<Api> {
  const efforts = 'efforts' in row && Array.isArray(row.efforts) && row.efforts.length > 0 ? row.efforts : undefined
  const map = efforts === undefined ? undefined : thinkingLevelMap({
    id: row.id,
    name: row.name,
    contextWindow: row.contextWindow,
    maxOutputTokens: row.maxOutput,
    supportsImages: row.vision,
    supportedEfforts: efforts,
  })
  return {
    id: row.modelId,
    name: row.name,
    api: 'openai-completions',
    provider: providerId,
    baseUrl,
    input: modelInput(supportsImages),
    cost: NO_COST,
    contextWindow: row.contextWindow,
    maxTokens: row.maxOutput,
    reasoning: row.reasoning,
    ...map === undefined ? {} : { thinkingLevelMap: map },
    compat: { ...LOOPBACK_COMPAT, supportsReasoningEffort: map !== undefined },
  } as unknown as Model<Api>
}
/**
 * Assemble the adapter. `getModels` re-reads the live catalog, and every
 * model's `baseUrl` is re-resolved per read so the shim's ephemeral port
 * applies from the first snapshot after startup. Call only after `shim.ready`.
 *
 * `catalog` accepts the aggregate catalog too; {@link isAggregateCatalog} tells
 * the two apart by shape rather than by a flag, because the aggregate rows are a
 * different kind of record, not a differently-populated pool row.
 */
export function createWorkBuddyAdapter(options: WorkBuddyAdapterOptions): WorkBuddyAdapter {
  const { shim, catalog } = options
  const providerId = options.providerId ?? XDPOOL_PROVIDER
  const displayName = options.displayName ?? 'XD Pool'
  const aggregateCatalog = isAggregateCatalog(catalog)
  const extraRows = options.extraRows
  /**
   * One row's effective image capability.
   *
   * The card's ON / OFF lists are read here, per build, because this array is
   * exactly what the host turns into the attachment gate: a model published
   * without `'image'` has its images rejected at ingest, long before anything
   * reaches a vendor. Rows whose vendor id is not in either list keep the
   * vendor's own answer, which is what stops a newly released model from being
   * downgraded to text-only the day it appears.
   */
  const imagesFor = (vendorId: string, modelId: string, upstream: boolean): boolean => {
    const override = options.imageOverride?.(vendorId, modelId)
    return resolveImageCapability({ modelId, on: override?.on, off: override?.off, upstream })
  }
  const buildModels = (): Model<Api>[] => {
    /**
     * No account, no catalogue — issue #204. Answered before anything else so a
     * machine that never signed in shows no group at all rather than a list of
     * models that cannot answer.
     */
    if (options.hasAccounts?.() === false) return []
    const baseUrl = `${shim.baseUrl()}/v1`
    if (extraRows !== undefined) {
      return (extraRows() ?? []).map(row => toExtraLaneModel(
        row, baseUrl, providerId,
        imagesFor(providerId, row.modelId, row.vision),
      ))
    }
    if (aggregateCatalog) {
      // Narrowed per set on purpose: a third-party row and a chain row are
      // different records with different fields, and pushing both through one
      // mapper is what would let a chain row claim a provider it has none of.
      //
      // The row SET comes from the route's own selector when the lane is split
      // (`xdpool-aggregate` / `xdpool-apixd`), and from the whole lane when it
      // is not. Both halves read the same snapshot, so a vendor cannot appear in
      // both groups or in neither.
      const rows = options.aggregateRows === undefined
        ? [...catalog.providerRows(), ...catalog.comboRows()]
        : options.aggregateRows(catalog)
      const bare = options.bareVendorName === true
      return rows.map(row => (isComboRow(row)
        /*
         * A chain belongs to no vendor, so it has no card row of its own and
         * therefore no override entry either: its capability is the intersection
         * the chain builder computed from its members, which already includes
         * whatever each member resolved to.
         */
        ? toComboModel(row, baseUrl, providerId, imagesFor('', row.id, row.supportsImages))
        : toAggregateModel(
            row, baseUrl, providerId, bare,
            imagesFor(row.providerId, row.modelId, row.supportsImages),
          )))
    }
    /**
     * The models this provider LISTS — the user's tick boxes, nothing else.
     *
     * This used to append every unticked model after the ticked ones, so a user who had
     * switched a model off still saw it in the picker. The reasoning behind that was issue
     * #143: a model switched off could not be reached by typing its id either, because
     * `dsh-llm-pi-ai` resolves an id against this very array.
     *
     * The fix keeps the resolution path alive without listing the model again: the selection
     * is read at RESOLVE time (`resolveModel` consults the full catalogue) instead of being
     * baked into the listing. A picker that shows what the user chose is the whole point of
     * the tick boxes; a model they cannot see but can still call by id is the correct
     * compromise, and it is what `catalog.current()` is kept for.
     */
    const withSelection = (): Model<Api>[] => catalog.visible().map(info => toPiModel(
      info, baseUrl, providerId,
      imagesFor(providerId, info.id, info.supportsImages),
    ))
    return withSelection()
  }
  /**
   * Build a fresh provider object whose `models` array is the catalog as it
   * stands right now.
   *
   * `createProvider` snapshots the array it is handed, and the host keeps its
   * own snapshot keyed by the IDENTITY of the `profiles` map
   * (`dsh-llm-pi-ai/lib/index.js` `PiAiAdapter.current()`: it rebuilds the
   * model collection only when `this.snapshot.profiles !== profiles`, then
   * calls `models.setProvider(profile.piProvider)`). Reusing one provider object
   * across `invalidate()` therefore could not work: the host would recognise the
   * unchanged profiles map, hand back its cached snapshot, and re-collect the
   * very same provider — so a model list that changed upstream (a new model
   * released, an account's entitlements changing) stayed frozen until restart.
   * That is what users saw on the international gateway. Returning a brand-new
   * provider from a brand-new profile is the only lever the adapter is given.
   */
  const makeProvider = (): Provider => {
    const base = createProvider({
      id: providerId,
      name: displayName,
      auth: {
        apiKey: {
          name: 'XD Pool loopback secret',
          async resolve({ credential }) {
            const apiKey = credential?.key
            return apiKey === undefined || apiKey.length === 0
              ? undefined
              : { auth: { apiKey }, source: 'XD Pool' }
          },
        },
      },
      models: buildModels(),
      api: openAICompletionsApi(),
    })
    // `getModels` is re-pointed at the live builder so a consumer that holds
    // this object and asks it directly (rather than going through the host
    // registry) still sees the current catalog.
    return { ...base, getModels: () => buildModels() }
  }
  const makeProfile = (piProvider: Provider): ResolvedPiAiProviderProfile => ({
    provider: providerId,
    displayName,
    streamIdleTimeoutMs: WORKBUDDY_STREAM_IDLE_TIMEOUT_MS,
    retryPolicy: resolveRetryPolicy(undefined, 'dsh-xdpool retryPolicy'),
    configuredMaxTokens: new Map(),
    // Required by dsh-llm-pi-ai >= 0.1.5-rc.2: the host adapter reads
    // profile.modelErrors.get(model) on every model resolution. The catalog
    // comes from the live upstream, so there are no pre-known failures — an
    // empty map means "no model is pre-rejected".
    modelErrors: new Map(),
    ...REQUEST_IMAGE_BUDGETS,
    piProvider,
  })
  const profile: ResolvedPiAiProviderProfile = makeProfile(makeProvider())
  // `modelErrors` is declared in the literal above: the pinned dsh-llm-pi-ai
  // (0.1.5-rc.2) publishes it as required, so the cast-based workaround the
  // older pin needed is gone.
  let profiles = new Map<string, ResolvedPiAiProviderProfile>([[providerId, profile]])
  const adapter = new PiAiAdapter({
    profiles: () => profiles,
    auth: INERT_AUTH,
    // The shim's per-process secret is the OpenAI apiKey; the shim validates it
    // and resolves the real WorkBuddy token itself, per request, from the pool.
    resolveApiKey: async () => shim.token(),
    // Image input is served from the host durable attachment store. The host
    // PiAiAdapter refuses any request that carries an image when this hook is
    // absent ("pi-ai image input requires the durable attachment service"), so a
    // route advertising image input must wire both hooks up.
    resolveAttachments: () => options.ctx.get('attachments'),
    resolveImageAccess: (attachments, ref) =>
      resolveImageAttachmentAccess(attachments, hostPath => options.ctx.get('fs')?.processPathFromHostPath(hostPath), ref),
  })
  // Host 0.2.2+ renders `LlmModelBadge` as a native colored `<Tag>` in the model
  // dropdown. `PiAiAdapter.listModels` itself only projects 4 fields, so attach
  // the clock-aware `badge` metadata in a thin wrapper around its result
  // (older hosts ignore unknown keys).
  const baseListModels = adapter.listModels.bind(adapter)
  adapter.listModels = async (provider: string) => {
    const rows = await baseListModels(provider)
    if (aggregateCatalog || extraRows !== undefined) return rows
    const byId = new Map(catalog.current().map(info => [info.id, info]))
    const nowMs = Date.now()
    return rows.map(row => {
      const info = byId.get(row.id)
      if (info === undefined) return row
      const badge = wbNativeBadgeFor(info, nowMs)
      return badge === undefined ? row : { ...row, badge } as unknown as (typeof rows)[number]
    })
  }
  return {
    providerId,
    displayName,
    adapter,
    buildModels,
    invalidate: () => {
      // New map, new profile, new provider — see `makeProvider`. Anything less
      // leaves the host's cached model collection in place and the picker
      // unchanged.
      profiles = new Map<string, ResolvedPiAiProviderProfile>([[providerId, makeProfile(makeProvider())]])
    },
  }
}
