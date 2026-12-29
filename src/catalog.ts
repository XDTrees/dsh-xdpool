/**
 * Model catalog with per-model credit multipliers.
 *
 * A static fallback keeps the provider usable before the first successful
 * upstream call; when the live catalog arrives it replaces the fallback and
 * the adapter rebuilds the provider's model list.
 *
 * @module dsh-xdpool/catalog
 */

import { BADGE_TAG_PREFIX, sortFreeFirst } from './badges.ts'
import { resolveImageCapability } from './model-visibility.ts'
import { familyIdsOf } from './siblings.ts'
import type { WorkBuddyUpstreamModel } from './upstream.ts'
import type { PoolWebCatalogSource } from './status-paths.ts'

/** One model the provider exposes. */
export interface WorkBuddyModelInfo {
  id: string
  /** Display name; the multiplier is appended for the picker. */
  name: string
  contextWindow: number
  maxOutputTokens: number
  /** Relative credit cost, e.g. 0.79 for `x0.79`. */
  multiplier?: number
  /** Upstream-declared thinking levels. */
  supportedEfforts?: readonly string[]
  supportsImages: boolean
  /** Upstream tags: free / limited-free / night-discount. */
  tags?: readonly string[]
}

/**
 * Static fallback used before the first live catalog fetch, and whenever the
 * upstream cannot be reached.
 *
 * This table is the DOMESTIC (CN) roster, and it is kept in step with what
 * `copilot.tencent.com` actually advertises. It matters more than a "just in
 * case" list usually would: a failed startup fetch falls back to it, and the
 * user sees that as "half my models were deleted" — `deepseek-v4.1-flash`
 * and friends simply vanishing from the picker, with no visible explanation.
 *
 * Every row below was captured from the live endpoint, INCLUDING the window
 * sizes: the previous version carried a 32K window for `hy3` when the gateway
 * says 192K, and listed `kimi-k3` under an id the gateway no longer uses
 * (`kimi-k3-1`). A stale fallback is worse than a short one — it looks
 * authoritative while being wrong.
 *
 * NO PRICES AND NO PROMO BADGES HERE. This table is what the picker shows when
 * the startup fetch fails, and a multiplier captured months ago is a price the
 * user will budget against while it is quietly wrong. Two specific harms:
 *
 *   - `multiplier: 0` renders the "free" badge, so a model that was free at
 *     capture time keeps claiming to be free after the promotion ends;
 *   - a non-zero multiplier renders next to the model, so a stale figure reads
 *     as the current rate.
 *
 * `undefined` is the honest state: the card prints no rate and no badge, which
 * is exactly true — this build does not know the price. The live fetch fills
 * both in within a second of a working startup, and `catalogSource` already
 * tells the card to say the list is the built-in one.
 *
 * Windows, output ceilings and the `craft` capability tag stay: those are
 * properties of the model, not of a campaign, and they are what makes the list
 * usable offline at all.
 */
export const FALLBACK_WORKBUDDY_MODELS: readonly WorkBuddyModelInfo[] = [
  { id: 'auto', name: 'Auto', contextWindow: 256_000, maxOutputTokens: 32_000, supportsImages: true, tags: ['craft'] },
  /**
   * Hy4 and Hy4 flash, read off the live catalog.
   *
   * `hy4std` is the flagship (0.29x) and `hy4flash` its cheap sibling (0.03x); `hy4flash-free`
   * costs nothing and is what the `hy3` / `hy3-x` ids alias to — the same relationship the live
   * payload reports in its `aliases` field. The previous table carried only `hy4-preview`, an id
   * the gateway no longer lists, so a refresh dropped the whole family.
   */
  { id: 'hy4std', name: 'Hy4', contextWindow: 960_000, maxOutputTokens: 64_000, supportsImages: true, tags: ['craft'] },
  { id: 'hy4flash', name: 'Hy4 flash', contextWindow: 960_000, maxOutputTokens: 64_000, supportsImages: true, supportedEfforts: ['high'] },
  { id: 'hy4flash-free', name: 'Hy4 flash', contextWindow: 960_000, maxOutputTokens: 64_000, supportsImages: true, supportedEfforts: ['high'] },
  { id: 'hy4-preview', name: 'Hy4 preview', contextWindow: 960_000, maxOutputTokens: 64_000, supportsImages: true, tags: ['craft'] },
  { id: 'hy3', name: 'Hy3', contextWindow: 192_000, maxOutputTokens: 64_000, supportsImages: true, tags: ['craft'] },
  { id: 'hy3-x', name: 'Hy3', contextWindow: 192_000, maxOutputTokens: 64_000, supportsImages: true },
  { id: 'space-bunny', name: 'Space-Bunny', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true, supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash', contextWindow: 1_000_000, maxOutputTokens: 128_000, supportsImages: true, supportedEfforts: ['low', 'high', 'max'] },
  { id: 'deepseek-v4-pro', name: 'Deepseek-V4-Pro', contextWindow: 1_000_000, maxOutputTokens: 128_000, supportsImages: true },
  { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash', contextWindow: 1_000_000, maxOutputTokens: 128_000, supportsImages: true },
  { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true, supportedEfforts: ['low', 'high', 'max'] },
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', contextWindow: 1_000_000, maxOutputTokens: 131_072, supportsImages: true, supportedEfforts: ['low', 'high', 'max'] },
  { id: 'glm-5.2', name: 'GLM-5.2', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true, tags: ['craft'] },
  { id: 'glm-5.1', name: 'GLM-5.1', contextWindow: 200_000, maxOutputTokens: 48_000, supportsImages: false },
  { id: 'glm-5v-turbo', name: 'GLM-5v-Turbo', contextWindow: 200_000, maxOutputTokens: 64_000, supportsImages: true },
  { id: 'kimi-k3-1', name: 'Kimi-K3', contextWindow: 1_000_000, maxOutputTokens: 32_000, supportsImages: true, supportedEfforts: ['low', 'high', 'max'] },
  { id: 'kimi-k3.2-flash', name: 'Kimi-K3.2-Flash', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true },
  { id: 'kimi-k2.8-preview', name: 'Kimi-K2.8-Preview', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true },
  { id: 'kimi-k2.7', name: 'Kimi-K2.7-Code', contextWindow: 256_000, maxOutputTokens: 32_000, supportsImages: true },
  { id: 'kimi-k2.6', name: 'Kimi-K2.6', contextWindow: 256_000, maxOutputTokens: 32_000, supportsImages: true },
  { id: 'minimax-m3', name: 'MiniMax-M3', contextWindow: 512_000, maxOutputTokens: 64_000, supportsImages: true },
]

/** Which gateway a catalog describes. Mirrors `WorkBuddyRegion` in `upstream.ts`. */
export type CatalogRegion = 'cn' | 'global'

/**
 * The static table to fall back to when the international gateway is unreachable.
 *
 * Derived from {@link FALLBACK_WORKBUDDY_MODELS} by stripping the domestic
 * `badge:*` tags rather than hand-written, and that is a CORRECTION rather than
 * a new feature: both regions have always shared one table, but the CN-only
 * campaign wording (`限时免费` / `夜间免费` / `夜间折扣`) rode along into the
 * international picker, advertising a promotion that gateway does not run.
 *
 * Now that those badges are parsed and actually SHOWN, the leak would be
 * visible on every global row instead of sitting inert in a tag array — which
 * is exactly the "invented a discount nobody gets" failure this plugin must not
 * have. The rest of each row is left untouched, preserving the pre-existing
 * behaviour that a global user without a reachable gateway sees the shared
 * roster rather than an empty picker.
 *
 * Deliberately NOT a separate global roster of its own: only the multiplier and
 * context window were captured from `www.workbuddy.ai`, so inventing
 * `maxOutputTokens` / `supportsImages` for 25 rows would put fabricated fields in
 * front of the user — strictly worse than the shared list it replaces.
 */
/**
 * The models only the international gateway serves.
 *
 * Read off the live `/v3/config` payload. The table used to be the CN one with the promo badges
 * stripped, which meant a failed refresh offered none of these — and half of them are the reason
 * a user picks the international lane at all (GPT-6, Grok, Gemini 4).
 */
const GLOBAL_ONLY_MODELS: readonly WorkBuddyModelInfo[] = [
  { id: 'default-model', name: 'Auto', contextWindow: 176_000, maxOutputTokens: 64_000, supportsImages: true },
  { id: 'max-model', name: 'Max', contextWindow: 272_000, maxOutputTokens: 64_000, supportsImages: true },
  { id: 'deepseek-v4.1-flash-sg', name: 'Deepseek-V4.1-Flash', contextWindow: 1_000_000, maxOutputTokens: 128_000, supportsImages: true },
  { id: 'gpt-6-astra', name: 'GPT-6-Astra', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true },
  { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true },
  { id: 'gpt-6-sol', name: 'GPT-6-Sol', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true },
  { id: 'gpt-6-luna', name: 'GPT-6-Luna', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true },
  { id: 'gpt-5.6-sol', name: 'GPT-5.6-Sol', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true },
  { id: 'gpt-5.6-terra', name: 'GPT-5.6-Terra', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true },
  { id: 'gpt-5.6-luna', name: 'GPT-5.6-Luna', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true },
  { id: 'grok-4.7', name: 'Grok-4.7', contextWindow: 500_000, maxOutputTokens: 64_000, supportsImages: true },
  { id: 'gemini-3.8-flash', name: 'Gemini-3.8-Flash', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true },
  { id: 'gemini-4-carbon', name: 'Gemini-4-Carbon', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true },
  { id: 'gemini-4-argon', name: 'Gemini-4-Argon', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true },
  { id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true, supportedEfforts: ['low', 'high', 'max'] },
  { id: 'kimi-k3.1-pro-highspeed', name: 'Kimi-K3.1-Pro-Highspeed', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true },
  { id: 'kimi-k3', name: 'Kimi-K3', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true },
  { id: 'minimax-m3.1-flash', name: 'MiniMax-M3.1-Flash', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true, supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
]

const FALLBACK_WORKBUDDY_MODELS_GLOBAL: readonly WorkBuddyModelInfo[] = [
  ...FALLBACK_WORKBUDDY_MODELS.map(model => {
    const tags = (model.tags ?? []).filter(tag => !tag.startsWith(BADGE_TAG_PREFIX))
    if (tags.length === (model.tags?.length ?? 0)) return model
    return { ...model, ...(tags.length === 0 ? {} : { tags }) }
  }),
  ...GLOBAL_ONLY_MODELS,
]

/** The static fallback table for one region. Defaults to `cn`. */
export function fallbackModelsFor(region: CatalogRegion = 'cn'): readonly WorkBuddyModelInfo[] {
  return region === 'global' ? FALLBACK_WORKBUDDY_MODELS_GLOBAL : FALLBACK_WORKBUDDY_MODELS
}

/**
 * Turn the saved ON list into the set `visible()` filters by, widening it in the
 * two ways the gateway's price families make necessary.
 *
 * 1. SIBLING ROWS SHARE ONE DISPLAY NAME. `deepseek-v4.1-flash` (x0.00) and
 *    `deepseek-v4.1-flash-sg` (x0.03) are both named "Deepseek-V4.1-Flash"; CN
 *    `hy3` (x0.00) and `hy3-x` (x0.05) are both "Hy3". Ticking one and having the
 *    other disappear from the picker reads as "my model vanished", and the user
 *    cannot tell which tick caused it — the two rows are the same model at two
 *    prices, so one tick keeps the family.
 * 2. A SAVED ID CAN STOP EXISTING between refreshes, because the gateway renames
 *    a row or drops one spelling of it. Publishing ZERO models in that case looks
 *    like a broken install and cannot be undone from the picker, so a selection
 *    that matches nothing at all is read as "nothing chosen yet" — the same
 *    recoverable default an empty list already gets.
 *
 * Unknown ids are not remembered here: `visible()` only ever compares against ids
 * the current catalogue publishes, so carrying a stale id forward would change
 * nothing.
 */
export function resolveAllowSet(
  enabled: readonly string[] | undefined,
  models: readonly { id: string; name: string }[],
): ReadonlySet<string> | undefined {
  if (enabled === undefined || enabled.length === 0) return undefined
  const byId = new Map<string, { id: string; name: string }>()
  for (const model of models) byId.set(model.id, model)
  const allow = new Set<string>()
  for (const id of enabled) {
    const model = byId.get(id)
    if (model === undefined) continue
    for (const familyId of familyIdsOf(model, models)) allow.add(familyId)
  }
  return allow.size === 0 ? undefined : allow
}

/** Live catalog with a static fallback behind it. */
export class WorkBuddyCatalog {
  /**
   * Which gateway this catalog serves, and therefore which static table it falls
   * back to.
   *
   * Optional in the constructor so every existing `new WorkBuddyCatalog()`
   * (tests, and the plugin's own default wiring) keeps compiling; it defaults to
   * `cn` because that is the table this plugin has always shipped.
   */
  private readonly region: CatalogRegion

  private models: readonly WorkBuddyModelInfo[]

  constructor(region: CatalogRegion = 'cn') {
    this.region = region
    this.models = fallbackModelsFor(region)
  }
  private listeners = new Set<() => void>()
  /** User's model selection. Empty object = follow the catalog unfiltered. */
  private selection: ModelSelection = {}
  /**
   * Whether `models` came from the gateway or from the static table.
   *
   * Tracked so the card can SAY which it is showing. A failed fetch used to be
   * invisible on screen: the picker simply held fewer models than before, which
   * the user reasonably read as "the plugin deleted my models" rather than "the
   * network hiccuped at startup".
   */
  private source: PoolWebCatalogSource = 'fallback'
  /** When the live list last landed. */
  private lastUpdatedAt: string | undefined
  /** Why the last fetch failed, for display. */
  private lastError: string | undefined

  current(): readonly WorkBuddyModelInfo[] {
    return this.models
  }

  /**
   * The models DSH should actually offer, after applying the user's selection:
   * disabled models are dropped, the image lists decide image support and a
   * per-model budget caps the advertised window.
   *
   * An absent `enabledModelIds` means "everything" — a fresh install with no
   * saved selection must not present an empty picker.
   *
   * IMAGE SUPPORT IS NOT A PLAIN OR EITHER. Two earlier readings were both
   * wrong, in opposite directions:
   *
   *   - `supportsImages || imageSet.has(id)` could only ever turn the flag ON,
   *     so un-ticking the box did nothing and the adapter kept advertising
   *     `['text','image']` — a checkbox that exists and does not work;
   *   - `imageSet.has(id)` alone made the saved list authoritative in BOTH
   *     directions, so a model that appeared upstream after that list was saved
   *     was absent from it and therefore silently published as text-only
   *     (kimi-k3.2-flash, issue #355) — with no per-model image switch on the
   *     card, the user had no way back short of editing YAML.
   *
   * Hence the split below: the saved list is an ON list, `imageOffModelIds` is
   * the OFF list, and anything in neither follows the vendor's own flag.
   */
  visible(): readonly WorkBuddyModelInfo[] {
    const enabled = this.selection.enabledModelIds
    /**
     * An EMPTY list means "nothing has been chosen yet", not "serve nothing".
     *
     * `undefined` was already treated as "all enabled", but `[]` fell through to an empty
     * allow-set and filtered out every model. A host that writes the legacy key with a
     * default `[]` — DSH 0.2.2-rc.1 does exactly that before the picker has ever been
     * used — therefore made this catalog publish ZERO models, and the picker and every
     * "test" call reported `has no configured model "<id>"` for models that were plainly
     * listed on the card (issue #122).
     *
     * The two states cannot be distinguished by intent afterwards, so the safe reading is
     * chosen: an empty selection is indistinguishable from no selection, and "everything"
     * is recoverable in one click whereas "nothing" looks like a broken install.
     */
    const allow = resolveAllowSet(enabled, this.models)
    /**
     * Image support is decided by THREE inputs, in this order:
     *
     *   1. `imageModelIds` — the models the user ticked on. It can only turn
     *      image input ON, because a missing id is ambiguous (below).
     *   2. `imageOffModelIds` — the models the user explicitly ticked OFF.
     *   3. the upstream `supportsImages` flag — the default for everything else.
     *
     * Why a missing id can no longer mean "off": `imageModelIds` is a SNAPSHOT
     * taken when the card saved, and the roster keeps growing. A model added
     * upstream afterwards (kimi-k3.2-flash was the reported one, issue #355) is
     * absent from that snapshot through no choice of the user's, so reading
     * "absent" as "text-only" silently downgraded a vision model — the card had
     * no per-model image switch at all, so there was no way to opt back in
     * short of hand-editing YAML. Only an explicit OFF entry may force
     * `supportsImages: false` now; everything else follows the vendor.
     */
    const images = this.selection.imageModelIds
    const offList = this.selection.imageOffModelIds
    const budgets = this.selection.contextBudgets
    return sortFreeFirst(this.models
      .filter(model => allow === undefined || allow.has(model.id))
      .map(model => {
        const next = { ...model }
        /*
         * 三档判定（显式开 → 显式关 → 上游能力位）收口到 `model-visibility.ts`：
         * 这张表是五个渠道共用的那一份，自己再写一遍顺序迟早又会分叉。
         * 这里不带环境变量与默认覆盖表 —— 那两档属于各渠道自己的上游层。
         */
        next.supportsImages = resolveImageCapability({
          modelId: model.id,
          on: images,
          off: offList,
          upstream: model.supportsImages,
        })
        const budget = budgets?.[model.id]
        if (budget !== undefined && budget > 0 && budget < next.contextWindow) next.contextWindow = budget
        return next
      }))
  }

  /** Replace the catalog and notify the adapter to rebuild its model list. */
  update(models: readonly WorkBuddyModelInfo[]): void {
    if (models.length === 0) return
    this.models = models
    this.notify()
  }

  /** Restore the static fallback, e.g. when the upstream stops answering. */
  reset(): void {
    this.models = fallbackModelsFor(this.region)
    this.source = 'fallback'
    this.notify()
  }

  /** Replace the user's selection; the adapter rebuilds from `visible()`. */
  applySelection(selection: ModelSelection): void {
    this.selection = selection
    this.notify()
  }

  /** The selection currently in force, for the card's save round-trip. */
  currentSelection(): ModelSelection {
    return this.selection
  }

  /**
   * Whether this catalog is serving live data or the built-in table.
   *
   * `fallback` is not an error state, but it IS a degraded one: the user is
   * looking at a shorter roster than the gateway offers, so the card says so
   * and offers a retry instead of letting them wonder where the models went.
   */
  currentSource(): PoolWebCatalogSource {
    return this.source
  }

  /**
   * When the live list last landed, if it ever did.
   *
   * Named `catalogUpdatedAt()` rather than `updatedAt()` because the class
   * already had an `updatedAt` member; two members of the same name is a
   * compile error, and the awkwardness is a useful signal that the concept is
   * "when THIS catalog was refreshed", not a generic timestamp.
   */
  catalogUpdatedAt(): string | undefined {
    return this.lastUpdatedAt
  }

  /** Why the last fetch failed, if it did. */
  lastFetchError(): string | undefined {
    return this.lastError
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  find(id: string): WorkBuddyModelInfo | undefined {
    return this.models.find(model => model.id === id)
  }

  /** Replace the catalog from the live upstream list; keeps the fallback if empty. */
  updateFromUpstream(models: readonly WorkBuddyUpstreamModel[]): void {
    this.update(catalogFromUpstream(models, this.region))
    this.source = 'live'
    this.lastUpdatedAt = new Date().toISOString()
    this.lastError = undefined
  }

  /**
   * Record that a fetch attempt failed, leaving the current list in place.
   *
   * The list is deliberately NOT reset here: a refresh that fails should keep
   * whatever working catalog is already loaded, rather than demoting a healthy
   * session to the static table because one retry ran out.
   */
  noteFetchFailure(message: string): void {
    this.lastError = message
    // Only report `fallback` when that is actually what we are showing: a live
    // list that merely failed to REFRESH is still live.
    this.notify()
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
  }
}

/** The user's model selection, as stored in the settings section. */
export interface ModelSelection {
  /** Absent = every model in the catalog is offered. */
  enabledModelIds?: readonly string[]
  /**
   * Models whose images the user switched ON. Additive: an id that is absent
   * here follows the upstream flag, it is NOT implied to be text-only (a model
   * added upstream after this list was saved would otherwise be downgraded —
   * issue #355). Use `imageOffModelIds` to switch one off.
   */
  imageModelIds?: readonly string[]
  /**
   * Models whose images the user explicitly switched OFF.
   *
   * This is the only input that may override an upstream `true`. Absent means
   * "the user never switched any model off", which is a different statement from
   * "every model is off" — an empty array is normalised away for exactly that
   * reason, the same way an empty `imageModelIds` is.
   */
  imageOffModelIds?: readonly string[]
  /** Per-model context-window cap, keyed by model id. */
  contextBudgets?: Readonly<Record<string, number | undefined>>
}

/** Legacy host defaults wrote []; regional selections retain [] as an explicit off switch.
 * Source-PR: https://github.com/XDTrees/dsh-xdpool/pull/235
 * Source-Commit: d3b764815f5ea80480c3413a887d78135c6de9ee (adapted to preserve explicit regional off).
 */
export function legacyModelSelection(selection: ModelSelection): ModelSelection {
  const { imageModelIds, imageOffModelIds, ...rest } = selection
  return {
    ...rest,
    ...imageModelIds === undefined || imageModelIds.length === 0 ? {} : { imageModelIds },
    ...imageOffModelIds === undefined || imageOffModelIds.length === 0 ? {} : { imageOffModelIds },
  }
}

/**
 * A saved selection whose image list is empty means "no opinion".
 *
 * The card builds `imageModelIds` from its per-model ticks and writes the array
 * unconditionally, so "the user never touched the image switches" and "the user
 * turned every model's images off" both arrive as `[]`. Reading that as an
 * explicit all-off made one routine save (toggling a text model, renaming
 * something) disable image input for the whole region — which is exactly how a
 * pool model that the upstream marks `supportsImages: true` started being
 * refused with `MODEL_DOES_NOT_SUPPORT_IMAGES`.
 *
 * Empty therefore degrades to "follow the upstream flag". An explicit disable is
 * expressed by a NON-EMPTY list that omits the model, which the per-model tick
 * boxes can always produce. This is the same reading the legacy migration
 * already applied to the flat key (#122, #235); it now applies to a region's own
 * key too, because the card cannot tell the two intents apart.
 */
export function normalizeModelSelection(selection: ModelSelection): ModelSelection {
  const { imageModelIds, imageOffModelIds, ...rest } = selection
  return {
    ...rest,
    ...imageModelIds === undefined || imageModelIds.length === 0 ? {} : { imageModelIds },
    ...imageOffModelIds === undefined || imageOffModelIds.length === 0 ? {} : { imageOffModelIds },
  }
}

/** A region selection with both image lists pinned down, as the save route writes it. */
export interface ResolvedModelSelection {
  enabledModelIds: string[]
  imageModelIds: string[]
  imageOffModelIds: string[]
  contextBudgets: Record<string, number | undefined>
}

/**
 * Merge a (possibly partial) save against the selection in force.
 *
 * The card sends the whole region selection, but the route also accepts a
 * one-sided update — and the two image lists can then contradict each other:
 *
 *   - only `imageModelIds` sent: an id the user just ticked ON may still sit in
 *     the RETAINED off list, so it has to leave it;
 *   - only `imageOffModelIds` sent: an id the user just ticked OFF may still sit
 *     in the retained ON list, so the newest explicit statement wins and it has
 *     to leave that one instead;
 *   - BOTH lists naming the same id: ON wins, because that is the order
 *     `visible()` reads (ON → OFF → upstream flag).
 *
 * Nothing here invents a value: a field the request did not name is inherited
 * verbatim, so a partial save cannot silently drop the user's other choices.
 */
export function mergeModelSelection(held: ModelSelection, next: ModelSelection): ResolvedModelSelection {
  const submittedOn = new Set(next.imageModelIds ?? [])
  const submittedOff = new Set(next.imageOffModelIds ?? [])
  const on = [...next.imageModelIds ?? held.imageModelIds ?? []]
  const off = [...next.imageOffModelIds ?? held.imageOffModelIds ?? []]
  // A newly explicit ON leaves the inherited OFF list…
  const keptOff = off.filter(id => !submittedOn.has(id))
  // …and a newly explicit OFF leaves the inherited ON list — unless this same
  // request also ticked that id ON, in which case ON wins (see above).
  const keptOn = next.imageOffModelIds === undefined
    ? on
    : on.filter(id => !submittedOff.has(id) || submittedOn.has(id))
  const imageModelIds = [...new Set(keptOn)]
  const onSet = new Set(imageModelIds)
  // Final guard for lists that arrived already contradictory: ON wins, exactly
  // like `visible()`, so a reload paints the same tick the catalogue honours.
  const imageOffModelIds = [...new Set(keptOff)].filter(id => !onSet.has(id))
  return {
    enabledModelIds: [...next.enabledModelIds ?? held.enabledModelIds ?? []],
    imageModelIds,
    imageOffModelIds,
    contextBudgets: { ...held.contextBudgets ?? {}, ...next.contextBudgets ?? {} },
  }
}

/**
 * Models whose vendor documents image input even when this gateway's row does
 * not say so.
 *
 * Kimi-K3.2-Flash takes images natively (Moonshot's own documentation), but the
 * WorkBuddy roster is generated upstream and has lagged behind the vendor
 * before. Issue #355 measured it arriving as text-only, and the user-visible
 * result was that attaching an image to it was refused. A capability the vendor
 * documents is the honest value; a stale `false` is not — and the cost of being
 * wrong in this direction (a text turn with an image part the model can read)
 * is smaller than silently dropping the attachment.
 */
const KNOWN_VISION_MODEL_IDS: ReadonlySet<string> = new Set(['kimi-k3.2-flash'])

/** Convert one upstream catalog entry into the plugin's model-info shape. */
export function toModelInfo(model: WorkBuddyUpstreamModel): WorkBuddyModelInfo {
  return {
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxTokens,
    supportsImages: KNOWN_VISION_MODEL_IDS.has(model.id) ? true : model.supportsImages ?? false,
    ...model.creditMultiplier === undefined ? {} : { multiplier: model.creditMultiplier },
    ...model.reasoning?.supportedEfforts === undefined ? {} : { supportedEfforts: model.reasoning.supportedEfforts },
    // `tags` used to be dropped here as well, so even a gateway that DID send
    // `free` would have had it stripped before the card ever saw it.
    ...model.tags === undefined || model.tags.length === 0 ? {} : { tags: model.tags },
  }
}

/**
 * Map the live upstream list, falling back to the static list when empty.
 *
 * `region` only chooses WHICH static table an empty list falls back to. A
 * non-empty list is the gateway's own answer for whichever gateway was asked,
 * so there is nothing region-specific left to apply to it.
 */
export function catalogFromUpstream(
  models: readonly WorkBuddyUpstreamModel[],
  region: CatalogRegion = 'cn',
): readonly WorkBuddyModelInfo[] {
  if (models.length === 0) return fallbackModelsFor(region)
  const rows = models.map(toModelInfo)
  /**
   * Disambiguate display names the gateway repeats.
   *
   * `hy4flash` and `hy4flash-free` are both published as 「Hy4 flash」, so a picker showed two
   * identical rows and a reader had no way to tell the paid one from the free one. The ids are
   * distinct, which is what a request uses; only the LABEL needs the suffix.
   */
  const seen = new Map<string, number>()
  for (const row of rows) seen.set(row.name, (seen.get(row.name) ?? 0) + 1)
  const used = new Map<string, number>()
  return rows.map(row => {
    if ((seen.get(row.name) ?? 0) <= 1) return row
    const at = (used.get(row.name) ?? 0) + 1
    used.set(row.name, at)
    // The -free id is the one that costs nothing; say so on the row that carries it.
    /**
 * Only the collision counter, not a free marker.
 *
 * The 「（免费）」 suffix used to be written into the NAME, so the one fact a reader scans for was
 * grey text inside the title while the same fact was a green badge on every other card. The free
 * state is already carried by the tag system (`freeBadgeKind`); the name only needs to
 * disambiguate two rows that share a display name.
 */
    const suffix = row.id.endsWith('-free') ? '' : `（${String(at)}）`
    return { ...row, name: `${row.name}${suffix}` }
  })
}
