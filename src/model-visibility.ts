/**
 * Who decides whether a model accepts image input.
 *
 * One rule, five tiers, in this order:
 *
 *   1. a **environment variable** naming the model (`DSH_TRAE_VISION_MODELS`,
 *      `DSH_TRAE_TEXT_ONLY`) — the last resort an operator has when the UI is
 *      wrong about a vendor;
 *   2. the user switched image input **ON** for that model in the card;
 *   3. the user switched image input **OFF** for that model in the card;
 *   4. the **channel's own default table** (Trae's `deepseek-v4.1-flash*` rows,
 *      which advertise `multimodal: true` upstream and reject every image with
 *      `403 / code=4011`);
 *   5. whatever the vendor's catalogue says (`upstream`), which is the only
 *      tier that knows about a model released after the user last saved.
 *
 * Two earlier readings existed in this repo and both were wrong in the same
 * direction — they collapsed tiers. `supportsImages || on.has(id)` could only
 * turn the flag on, so unticking did nothing; `on.has(id)` alone made a saved
 * snapshot authoritative, so a model that appeared upstream afterwards was
 * silently published as text-only (issue #355). The split ON / OFF pair with
 * the vendor flag as the fallback is the only arrangement where every tier can
 * be observed by the tier above it and "absent" never means "off".
 *
 * The Trae half of this rule is mirrored inside `vendor/channel-pack/pack.js`
 * (`traeModalityOverride`), because that bundle decides the host's attachment
 * gate itself and cannot import this module. `tests/model-visibility.test.ts`
 * pins the order here; the pack patch script pins the same order there.
 *
 * @module dsh-xdpool/model-visibility
 */

/** The two card-owned lists for one channel. */
export interface ImageOverride {
  on?: readonly string[]
  off?: readonly string[]
}

/**
 * Both lists for every channel, straight out of the settings document.
 *
 * `on` and `off` are separate dictionaries rather than one map of tri-states so
 * a channel that has never been touched is simply absent — which reads as
 * "follow the vendor" without a default having to be written for it.
 */
export interface ChannelImageLists {
  on?: Readonly<Record<string, readonly string[] | undefined>> | undefined
  off?: Readonly<Record<string, readonly string[] | undefined>> | undefined
}

/**
 * A model id without its provider prefix, lower-cased.
 *
 * The card lists one id, the picker asks about `channel/id`, and a vendor may
 * capitalise either — all three name the same model, so every comparison goes
 * through this.
 */
export function bareModelId(value: string): string {
  const trimmed = value.trim().toLowerCase()
  const slash = trimmed.lastIndexOf('/')
  return slash === -1 ? trimmed : trimmed.slice(slash + 1)
}

/** Is `modelId` named by `list`? Prefixes and case do not participate. */
export function modelIdListed(modelId: string, list: readonly string[] | undefined): boolean {
  if (list === undefined || list.length === 0) return false
  const bare = bareModelId(modelId)
  if (bare === '') return false
  return list.some(entry => bareModelId(entry) === bare)
}

/** Everything {@link resolveImageCapability} needs to answer one model. */
export interface ImageCapabilityInput {
  /** The model being asked about, with or without a provider prefix. */
  modelId: string
  /** Tier 1 — operator override, switch-on half. */
  envOn?: readonly string[] | undefined
  /** Tier 1 — operator override, switch-off half. */
  envOff?: readonly string[] | undefined
  /** Tier 2 — the card's explicit ON list. */
  on?: readonly string[] | undefined
  /** Tier 3 — the card's explicit OFF list. */
  off?: readonly string[] | undefined
  /** Tier 4 — the channel's own text-only table. */
  defaults?: readonly string[] | undefined
  /** Tier 5 — the vendor's `supportsImages` / `multimodal` flag. */
  upstream?: boolean | undefined
}

/**
 * The effective answer for one model.
 *
 * An operator who names a model in BOTH environment variables is taken at the
 * switch-on half: whoever set it wanted images on, and the OFF variable is the
 * blunt form that a narrower ON entry should be able to beat.
 */
export function resolveImageCapability(input: ImageCapabilityInput): boolean {
  const { modelId } = input
  if (modelIdListed(modelId, input.envOn)) return true
  if (modelIdListed(modelId, input.envOff)) return false
  if (modelIdListed(modelId, input.on)) return true
  if (modelIdListed(modelId, input.off)) return false
  if (modelIdListed(modelId, input.defaults)) return false
  return input.upstream === true
}

/** One channel's two lists, normalised to arrays so callers need no checks. */
export function imageOverrideFor(lists: ChannelImageLists | undefined, providerId: string): Required<ImageOverride> {
  const on = lists?.on?.[providerId]
  const off = lists?.off?.[providerId]
  return {
    on: Array.isArray(on) ? [...on] : [],
    off: Array.isArray(off) ? [...off] : [],
  }
}

/** What the card may ask for. `default` means "forget my opinion". */
export type ImageOverrideState = 'on' | 'off' | 'default'

/**
 * Put one model into the state the user picked, returning fresh lists.
 *
 * Pure on purpose: the settings write is the caller's business, and the three
 * transitions (on / off / default) are exactly the thing worth pinning in a
 * test — a model may never sit in both lists, which is what makes the resolved
 * answer independent of which list a reader checks first.
 */
export function withImageOverride(
  lists: ChannelImageLists | undefined,
  providerId: string,
  modelId: string,
  state: ImageOverrideState,
): { on: Record<string, string[]>; off: Record<string, string[]> } {
  const bare = bareModelId(modelId)
  const on: Record<string, string[]> = {}
  const off: Record<string, string[]> = {}
  for (const [provider, ids] of Object.entries(lists?.on ?? {})) {
    if (Array.isArray(ids)) on[provider] = [...ids]
  }
  for (const [provider, ids] of Object.entries(lists?.off ?? {})) {
    if (Array.isArray(ids)) off[provider] = [...ids]
  }
  const without = (ids: string[] | undefined): string[] =>
    (ids ?? []).filter(entry => bareModelId(entry) !== bare)
  on[providerId] = without(on[providerId])
  off[providerId] = without(off[providerId])
  if (state === 'on') on[providerId] = [...new Set([...on[providerId] ?? [], bare])]
  if (state === 'off') off[providerId] = [...new Set([...off[providerId] ?? [], bare])]
  /*
   * Empty arrays are dropped rather than stored: the schema default for either
   * dictionary is `{}`, and an explicit `provider: []` would be a second way to
   * spell "nothing here" that every reader then has to tolerate.
   */
  for (const dict of [on, off]) {
    for (const [provider, ids] of Object.entries(dict)) {
      if (ids.length === 0) delete dict[provider]
    }
  }
  return { on, off }
}
