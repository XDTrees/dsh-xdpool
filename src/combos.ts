/**
 * Route combos: one picker row that stands for an ordered chain of models.
 *
 * WHY A THIRD LANE SHAPE
 *
 * The pool owns WorkBuddy ids, the aggregate lane owns `providerId/modelId`
 * ids, and a user with both wants a row that says "try these in order" without
 * having to remember which upstream is currently rate-limited. A combo is that
 * row — and it is NOT a provider, which is why its id carries a prefix the
 * registry cannot produce:
 *
 *   - `combo:<slug>` contains no slash before its colon, so
 *     `parseProviderModelId` rejects it. A combo row therefore can never be
 *     mistaken for an aggregate row, and the two lanes keep deciding purely on
 *     the id's own shape, with no extra header for a caller to forge.
 *   - `buildAggregateCatalog` only emits ids built by `providerModelId`, so no
 *     registry entry can collide with a combo id either.
 *
 * CAPACITY IS AN INTERSECTION, NOT A UNION
 *
 * A chain's advertised context window is the SMALLEST window among its members.
 * Advertising the largest one is how a combo silently truncates a conversation:
 * the host picks the model, sizes its compaction against the advertised window,
 * and the member that actually answers rejects the prompt as too long. Same
 * reasoning for `maxOutputTokens`, and in reverse for vision — a chain whose
 * members disagree about images is treated as text-only, because a fallback that
 * cannot read the image is worse than an honest "no".
 *
 * MEMBERS THAT DISAPPEARED ARE DROPPED, NOT KEPT
 *
 * A member id that the current catalogs no longer serve is removed from the
 * chain. Keeping it would make the chain report "tried 3 candidates" while only
 * one was ever reachable, which reads on screen as a bug in the plugin.
 *
 * @module dsh-xdpool/combos
 */
import type { AggregateModelRow } from './aggregate.ts'
import type { WorkBuddyModelInfo } from './catalog.ts'
import { isProviderId, parseProviderModelId } from './providers.ts'
/** Id prefix every combo row advertises under. */
export const COMBO_PREFIX = 'combo:'
/** The lane name a combo row belongs to, for display grouping. */
export const COMBO_CHANNEL = 'combo'
/** Chain strategies. Anything else on disk falls back to `fallback`. */
export const COMBO_STRATEGIES = ['fallback', 'round-robin'] as const
export type ComboStrategy = (typeof COMBO_STRATEGIES)[number]
/** The owner id the pool lane uses in a platform group. */
export const POOL_OWNER = 'workbuddy'
/**
 * One platform's contribution to a chain: which lane, and which of its models.
 *
 * Chains are edited as a TWO-LEVEL list — platform order, then model order inside
 * each platform — because that is the order the router actually walks and the
 * order a reader thinks in ("try the bytes one, then Qoder; if both fail, go to
 * CodeBuddy"). A flat member list expresses the same sequence but cannot show the
 * grouping, so re-ordering "all of WorkBuddy's models together" meant moving them
 * one at a time and hoping none was missed.
 *
 * `owner` is `workbuddy` for a pool model, or an aggregate provider id. Model ids
 * are BARE here (no `provider/` prefix): the prefix is derived from the owner when
 * the chain is flattened, so storing it twice would let the two disagree.
 */
export interface ComboPlatform {
  owner: string
  models: readonly string[]
}
/** A chain as the user configured it, before the catalogs are consulted. */
export interface ComboSetting {
  /** `combo:<slug>`; derived from the name when absent or malformed. */
  id?: string
  name: string
  /**
   * Member model ids in the order the user put them — the FLATTENED, authoritative
   * sequence the router walks.
   *
   * Kept as the single source of truth so every resolver, the picker row and the
   * shim keep reading one field. A chain saved with `platforms` also carries this,
   * derived from them, so an older build and an older config file both keep working.
   */
  models: readonly string[]
  /**
   * The same chain as platform groups, when it was edited that way.
   *
   * Absent for a chain written before this existed, or saved flat. The editor
   * groups such a chain by owner on the fly, so it opens correctly either way.
   */
  platforms?: readonly ComboPlatform[]
  /** How the chain advances; `fallback` restarts from the top each turn. */
  strategy?: ComboStrategy
  /** Consecutive turns one member serves before `round-robin` advances. */
  stickyLimit?: number
  /** Absent is treated as on; an explicit false hides the row. */
  enabled?: boolean
}
/**
 * Flatten platform groups into the member ids the router walks.
 *
 * Platform order first, then model order inside each platform — the documented
 * semantics ("same platform: try the next model; platform exhausted: the next
 * platform"). A pool model is its bare id; anything else carries its owner as the
 * `provider/` prefix, the same composite id the aggregate catalog and the picker
 * use.
 *
 * Duplicates are dropped: the same pair twice would spend two attempts on one
 * endpoint and report a fallback that never happened.
 */
export function flattenPlatforms(platforms: readonly ComboPlatform[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const platform of platforms) {
    const owner = text(platform.owner)
    if (owner === '') continue
    for (const raw of platform.models) {
      const model = text(raw)
      if (model === '' || isComboId(model)) continue
      // Derived here rather than stored, so a platform's models never carry a
      // prefix that could disagree with its owner.
      const id = owner === POOL_OWNER || model.startsWith(`${owner}:`) ? model : `${owner}/${model}`
      if (seen.has(id)) continue
      seen.add(id)
      out.push(id)
    }
  }
  return out
}
/**
 * Group a flat member list back into platforms.
 *
 * For a chain saved flat, so the two-level editor can still open it: each id's
 * owner is read from its shape (`workbuddy` for a bare id, the prefix otherwise)
 * and groups come out in first-seen order — which is the order the members were
 * in, so re-flattening reproduces exactly what was stored.
 *
 * ## A channel member's id is NOT `owner/model` (#141)
 *
 * A scan-login channel publishes members as `<channel>:<model>`, and the model id
 * may itself contain slashes (`cline:deepseek/deepseek-v4.1-flash-1017:batch`).
 * Splitting on the first `/` turns that into provider `cline` and model
 * `cline:deepseek/…`, so the editor showed a doubled prefix and the round-trip
 * write added one more (`trae/trae:deepseek-v4.1-flash`), at which point the
 * runtime could no longer match any member and the chain reported every one of
 * them missing.
 *
 * The colon is the discriminator: `<channel>:<model>` names a channel member as a
 * single token, while `<owner>/<model>` is how a third-party provider row is
 * written. Checked BEFORE the slash split so a channel id is never cut.
 */
export function splitPlatforms(models: readonly string[]): ComboPlatform[] {
  const groups = new Map<string, string[]>()
  const order: string[] = []
  for (const raw of models) {
    const id = text(raw)
    if (id === '') continue
    /**
     * `channel:model` — keep the whole thing as the model and file it under the
     * channel. `indexOf('/') === -1` is not required: the model half may contain
     * slashes, and the colon is what marks the shape.
     */
    const channelMember = channelMemberOf(id)
    const parsed = channelMember === undefined ? parseProviderModelId(id) : null
    const owner = channelMember === undefined
      ? (parsed === null ? POOL_OWNER : parsed.providerId)
      : channelMember.channel
    const model = channelMember === undefined
      ? (parsed === null ? id : parsed.modelId)
      : id
    let bucket = groups.get(owner)
    if (bucket === undefined) {
      bucket = []
      groups.set(owner, bucket)
      order.push(owner)
    }
    if (!bucket.includes(model)) bucket.push(model)
  }
  return order.map(owner => ({ owner, models: groups.get(owner) ?? [] }))
}

/**
 * Read `<channel>:<model>` where the channel is a bare identifier.
 *
 * Returns undefined for anything else, so a provider-row id (`openai/gpt-4`) and a
 * bare pool id (`hy3`) both keep whatever handling they had. The channel half is
 * required to look like an identifier rather than a URL scheme: `https://…` has a
 * colon too, and treating that as a channel would file the row under `https`.
 */
function channelMemberOf(id: string): { channel: string; model: string } | undefined {
  const colon = id.indexOf(':')
  if (colon <= 0) return undefined
  const channel = id.slice(0, colon)
  const model = id.slice(colon + 1)
  if (model === '') return undefined
  // An identifier: letters, digits, `_` and `-`. A scheme with `//` behind it, or any
  // slash in the head, is not a channel.
  if (!/^[A-Za-z0-9_-]+$/u.test(channel)) return undefined
  return { channel, model }
}
/** One picker row standing for a chain. */
export interface ComboModelRow {
  /** Always `combo:<slug>`. */
  id: string
  name: string
  /** Members that exist RIGHT NOW, in order. Never empty — see below. */
  models: readonly string[]
  strategy: ComboStrategy
  stickyLimit: number
  /** Smallest window across members; 0 when no member declares one. */
  contextWindow: number
  maxOutputTokens: number
  supportsImages: boolean
  /**
   * Discriminator. Aggregate rows carry `providerId`, pool rows carry neither,
   * and only this shape is `true`.
   */
  combo: true
}
/** What a member id turned out to name, once every catalog was consulted. */
export interface ComboMember {
  /** The id to send downstream, verbatim. */
  modelId: string
  /** True when it is an aggregate `providerId/modelId` row. */
  aggregate: boolean
  /**
   * True when it is a 扫码登录 channel row (`<channel>:<model>`).
   *
   * A THIRD lane, not a flavour of `aggregate`: an aggregate member is served by
   * this plugin's own endpoint with a key from the aggregate store, while a channel
   * member is served by the HOST's adapter registry through `ctx.llm`. Different
   * credentials, different error vocabularies, different code path in the shim — so
   * a boolean that conflated them would send channel members down a lane that would
   * 401 on a key that does not exist.
   */
  host?: boolean
  /** Set only for aggregate members. */
  providerId?: string
  /** Set only for channel members: which channel serves it. */
  channel?: string
  /** Display name for the chain editor. */
  name: string
  contextWindow: number
  maxOutputTokens: number
  supportsImages: boolean
}
/** Windows assumed when nothing on the chain declares one. */
export const COMBO_DEFAULT_CONTEXT_WINDOW = 131_072
/** Output ceiling assumed when nothing on the chain declares one. */
export const COMBO_DEFAULT_MAX_OUTPUT = 32_768
/** A trimmed non-empty string, or ''. */
function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}
/** A de-duplicated list of non-empty trimmed strings from an untrusted array. */
function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of value) {
    const id = text(raw)
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}
/**
 * The combo id a name slugifies to, or '' when the name cannot form one.
 *
 * Unicode-aware on purpose. This used to be `/[^a-z0-9]+/g`, which meant any
 * name that was not ASCII — every Chinese chain name — slugged to the empty
 * string, and `normalizeCombos` then dropped the entry with a bare `continue`.
 * The card reported "saved", the store held nothing, and the chain vanished on
 * the next read: the "new route cannot be saved" report. A name is user data and
 * may be written in any script, so the id has to survive one.
 *
 * Latin names keep the old shape (`writing-fallback`), because ids already
 * stored that way must keep resolving; only characters that used to be stripped
 * to nothing are now kept.
 */
export function comboId(name: string): string {
  const slug = text(name)
    .toLowerCase()
    // `\p{L}`/`\p{N}` keep letters and digits of every script; everything else
    // (spaces, punctuation, emoji) becomes the hyphen that separates words.
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 48)
    .replace(/-+$/u, '')
  return slug === '' ? '' : `${COMBO_PREFIX}${slug}`
}
/** True when the id names a combo row. */
export function isComboId(id: string): boolean {
  if (typeof id !== 'string') return false
  // 路由组虚拟模型（group:<id>）与链共用 combo 的执行机制，
  // 所以这里也认 group: 前缀，让 shim 的分流无需改动就接住它（阶段 B4）。
  if (id.startsWith('group:') && id.length > 'group:'.length) return true
  return id.startsWith(COMBO_PREFIX) && id.length > COMBO_PREFIX.length
}
/**
 * Narrow one catalog row to the chain kind.
 *
 * A predicate rather than an `id` check at each call site: a chain row and a
 * provider row share only `id`, so callers that reach for `providerId` on the
 * union would otherwise compile only because the id happened to start with
 * `combo:`. Here the compiler enforces that a chain has no vendor field at all.
 */
export function isComboRow(
  row: ComboModelRow | AggregateModelRow,
): row is ComboModelRow {
  return isComboId(row.id)
}
/**
 * Shape whatever the settings file held into a usable chain list.
 *
 * A chain with no members is DROPPED rather than kept as an empty row: a model
 * that cannot answer anything is not a model, and showing one in the picker
 * only produces a request that fails with nothing to fix. The card warns about
 * that case before the save (`route.noMembers`), which is why dropping here is
 * not a silent loss.
 */
export function normalizeCombos(raw: unknown): ComboSetting[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: ComboSetting[] = []
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const value = entry as Record<string, unknown>
    const name = text(value.name) || text(value.id)
    if (name === '') continue
    const id = text(value.id)
    // TWO SHAPES: `platforms` (the two-level editor) and `models` (the flat list
    // every earlier version wrote, and what the resolvers read).
    //
    // When `platforms` is present it WINS and `models` is derived from it, so the
    // two can never disagree: the editor sends groups, and the stored flat list is
    // whatever those groups flatten to. An empty or entirely malformed `platforms`
    // therefore yields no chain rather than silently falling back to a stale
    // `models` field the user just replaced.
    const platforms = Array.isArray(value.platforms) ? normalizePlatforms(value.platforms) : undefined
    const models = platforms === undefined
      ? stringList(value.models).filter(model => model !== id && !isComboId(model))
      : flattenPlatforms(platforms)
    if (models.length === 0) continue
    const chainId = isComboId(id) ? id : comboId(name)
    if (chainId === '' || seen.has(chainId)) continue
    seen.add(chainId)
    const strategy: ComboStrategy = COMBO_STRATEGIES.includes(value.strategy as ComboStrategy)
      ? (value.strategy as ComboStrategy)
      : 'fallback'
    const limit = typeof value.stickyLimit === 'number' && Number.isFinite(value.stickyLimit)
      ? Math.floor(value.stickyLimit)
      : 1
    out.push({
      id: chainId,
      name,
      models,
      ...platforms === undefined ? {} : { platforms },
      strategy,
      stickyLimit: limit > 0 ? limit : 1,
      enabled: value.enabled !== false,
    })
  }
  return out
}
/**
 * Why a whole-table submission may not be written, or undefined when it may (#216).
 *
 * `normalizeCombos` drops two kinds of entry: one with no members, and one whose
 * id is already taken. Both rules are right for the STORE — a chain that cannot
 * answer is not a model — but doing that inside the write hides the loss: the
 * card is answered 200, prints "链已保存", and the chain it just added is simply
 * not there. The user could not tell a refused save from a display bug because
 * nothing said anything.
 *
 * The route asks here BEFORE replacing the table, the same way the routing-group
 * route validates its submission. The READING path is untouched: an older config
 * still loads, and a chain a previous build saved with no members is still
 * dropped exactly as before.
 */
export function validateComboSubmission(raw: readonly unknown[]): string | undefined {
  const seen = new Set<string>()
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return '链的格式不对：每一项都必须是一个对象。'
    }
    const value = entry as Record<string, unknown>
    const name = text(value.name) || text(value.id)
    if (name === '') return '每条链都要有名字。'
    const id = text(value.id)
    // The SAME two shapes `normalizeCombos` reads, in the same precedence:
    // `platforms` wins when present, so a chain whose groups are all empty is a
    // member-less chain — exactly the submission that used to vanish silently.
    const platforms = Array.isArray(value.platforms) ? normalizePlatforms(value.platforms) : undefined
    const models = platforms === undefined
      ? stringList(value.models).filter(model => model !== id && !isComboId(model))
      : flattenPlatforms(platforms)
    if (models.length === 0) return `链「${name}」一个成员都没有，保存后它会消失：先给它加一个模型。`
    const chainId = isComboId(id) ? id : comboId(name)
    if (chainId === '') return `链「${name}」的名字做不出 id，换一个名字再保存。`
    if (seen.has(chainId)) return `已经有一条叫「${name}」的链了：换一个名字，或者先删掉旧的那条。`
    seen.add(chainId)
  }
  return undefined
}
/**
 * Normalise the `platforms` array from an untrusted document.
 *
 * Drops a group with no owner or no models rather than keeping it: an empty group
 * renders as a platform card the user cannot act on, and it contributes no members,
 * so keeping it would make the editor disagree with the router about what the chain
 * contains.
 */
function normalizePlatforms(raw: readonly unknown[]): ComboPlatform[] {
  const out: ComboPlatform[] = []
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const value = entry as Record<string, unknown>
    const owner = text(value.owner)
    if (owner === '') continue
    const models = stringList(value.models).filter(model => !isComboId(model))
    if (models.length === 0) continue
    out.push({ owner, models })
  }
  return out
}
/**
 * One model served by a 扫码登录 channel, as the route editor sees it.
 *
 * These are the channels the vendored pack registers with the HOST (`trae`,
 * `qoder`, `codebuddy`…). They are in neither catalog above: the pool catalog
 * describes the WorkBuddy account lanes, and the aggregate catalog describes the
 * vendors in this plugin's own registry. A chain could not name them at all, which
 * is why the routing page offered exactly ONE platform — the pool — while the login
 * page happily showed thirteen.
 */
export interface HostModelRow {
  /** `<channel>:<modelId>` — the id the shim already resolves to its fifth lane. */
  id: string
  channel: string
  modelId: string
  name: string
  /**
   * What the host's own model picker would enforce for this row.
   *
   * The host's LISTING publishes neither the window nor the modalities (its
   * mapper keeps four fields), but `resolveModelInfo(channel, model)` answers
   * both, and that is where the picker and the compaction planner read them
   * from. Optional on purpose: a channel whose catalogue is a bare id list
   * cannot describe a row, and the chain then has to fall back to the
   * documented defaults rather than invent a capacity.
   */
  contextWindow?: number
  maxOutputTokens?: number
  /** Modalities in the host's own vocabulary, e.g. `['text', 'image']`. */
  inputModalities?: readonly string[]
}
/** The catalogs a combo chain is resolved against. */
export interface ComboSources {
  /** Pool rows, by id. */
  pool: readonly WorkBuddyModelInfo[]
  /** Aggregate rows, by composite id. */
  aggregate: readonly AggregateModelRow[]
  /**
   * Login-channel rows, by `<channel>:<model>`.
   *
   * Optional so every existing caller keeps compiling: an absent list means "no
   * channel member can be resolved", which is exactly the behaviour before this
   * existed.
   */
  host?: readonly HostModelRow[]
}
/**
 * Classify one member id against both catalogs.
 *
 * `combo:` ids are rejected outright: a chain pointing at another chain would
 * make the router depend on its own output, and the round-robin cursor would
 * then advance twice per turn.
 */
export function resolveComboMember(modelId: string, sources: ComboSources): ComboMember | undefined {
  const id = text(modelId)
  if (id === '' || isComboId(id)) return undefined
  const aggregateRow = sources.aggregate.find(row => row.id === id)
  if (aggregateRow !== undefined) {
    const parsed = parseProviderModelId(id)
    return {
      modelId: id,
      aggregate: true,
      providerId: parsed === null ? aggregateRow.providerId : parsed.providerId,
      name: aggregateRow.name,
      contextWindow: aggregateRow.contextWindow,
      maxOutputTokens: aggregateRow.maxOutputTokens,
      supportsImages: aggregateRow.supportsImages,
    }
  }
  /**
   * A 扫码登录 channel row, checked BEFORE the pool.
   *
   * Channel ids are `<channel>:<model>`, and the channel set is closed (it comes
   * from the pack's own registered list), so a match here is unambiguous. Order
   * still matters: a pool model id is bare and can never contain `:`, so trying the
   * channel first cannot shadow one — and doing it first keeps a channel named after
   * a pool id from being swallowed.
   *
   * The window and image flag come from the row when the host could describe it,
   * and fall back to the documented defaults when it could not. The distinction
   * matters both ways: an unresolvable row must not be treated as a large one
   * (the host would size a compaction against a limit nobody promised), and a
   * row the host CAN describe must not be reported at the default, because on a
   * chain that is the number the caller reads as the chain's own budget.
   */
  const hostRow = sources.host?.find(row => row.id === id)
  if (hostRow !== undefined) {
    return {
      modelId: id,
      aggregate: false,
      host: true,
      channel: hostRow.channel,
      name: hostRow.name,
      contextWindow: hostRow.contextWindow ?? COMBO_DEFAULT_CONTEXT_WINDOW,
      maxOutputTokens: hostRow.maxOutputTokens ?? COMBO_DEFAULT_MAX_OUTPUT,
      supportsImages: hostRow.inputModalities?.includes('image') ?? false,
    }
  }
  const poolRow = sources.pool.find(row => row.id === id)
  if (poolRow === undefined) return undefined
  return {
    modelId: id,
    aggregate: false,
    name: poolRow.name,
    contextWindow: poolRow.contextWindow,
    maxOutputTokens: poolRow.maxOutputTokens,
    supportsImages: poolRow.supportsImages,
  }
}
/**
 * The same model served by more than one lane, in the order to try them.
 *
 * This is the "same model, different route" tier: when a lane rate-limits, the
 * answer is usually to reach the SAME model through another provider, not to
 * fall back to a different model. Switching models changes context window, tool
 * calling, structured-output shape and writing style — a cross-model fallback is
 * a last resort, not a first one.
 *
 * The registry carries 86 model ids under two or more providers (kimi-k2.5 sits
 * under eight), so the tier is real and not theoretical. What was missing is
 * that a user had to spell it out: three separate chain members naming the same
 * model three times, in the right order, and re-edit the chain whenever a
 * provider was added.
 *
 * Derivation, not configuration: for one model id, every aggregate row sharing
 * `modelName` (or the bare id when the registry names no shared display name) is
 * a route to it. Pool rows are excluded — `buddy:`/`workbuddy:` are the pool's
 * own lanes and naming them here would silently spend the user's WorkBuddy
 * credits as a "fallback".
 *
 * The requested provider, when given, comes FIRST: the user chose that lane, so
 * it stays the primary and the others are the alternates.
 */
export function siblingRoutes(
  modelId: string,
  sources: ComboSources,
  preferredProvider?: string,
): string[] {
  const id = text(modelId)
  if (id === '') return []
  const target = sources.aggregate.find(row => row.id === id)
  if (target === undefined) return [id]
  // A shared display name is what identifies "the same model" across vendors;
  // the registry does not always publish one, so fall back to the bare id.
  const name = text(target.name)
  const bare = bareModelIdOf(target)
  const out: string[] = [id]
  for (const row of sources.aggregate) {
    if (row.id === id) continue
    if (row.providerId === target.providerId) continue
    const sameName = name !== '' && text(row.name) === name
    const sameBare = bare !== '' && bareModelIdOf(row) === bare
    if (!sameName && !sameBare) continue
    // Different vendors, same model. Context window and capabilities are not
    // compared here on purpose: a vendor that publishes a narrower window is
    // still a valid alternate route, and refusing it would drop the very
    // provider the user is trying to fall back TO.
    if (!out.includes(row.id)) out.push(row.id)
  }
  if (preferredProvider === undefined || out.length <= 1) return out
  // Stable move-to-front: the user's chosen lane stays primary.
  const primary = out.filter(candidate => candidate.startsWith(`${preferredProvider}/`))
  return [...primary, ...out.filter(candidate => !candidate.startsWith(`${preferredProvider}/`))]
}

/** The model id without its provider prefix, for cross-vendor comparison. */
function bareModelIdOf(row: AggregateModelRow): string {
  const parsed = parseProviderModelId(row.id)
  return parsed === null ? text(row.modelId) : parsed.modelId
}

/**
 * Every combo row that can currently answer, given the catalogs.
 *
 * Disabled chains are skipped, as are chains whose members have all gone away:
 * a row that cannot answer is worse than no row, because the picker would show
 * it as a broken model rather than as nothing configured.
 */
export function buildComboCatalog(
  chains: readonly ComboSetting[],
  sources: ComboSources,
): ComboModelRow[] {
  const rows: ComboModelRow[] = []
  for (const chain of chains) {
    if (chain.enabled === false) continue
    const id = isComboId(chain.id ?? '') ? (chain.id as string) : comboId(chain.name)
    if (id === '') continue
    const members: ComboMember[] = []
    for (const memberId of chain.models) {
      const member = resolveComboMember(memberId, sources)
      // Dropped, not kept: a member the catalogs no longer serve would make the
      // chain claim candidates it cannot reach.
      if (member !== undefined) members.push(member)
    }
    if (members.length === 0) continue
    rows.push({
      id,
      name: chain.name,
      models: members.map(member => member.modelId),
      strategy: COMBO_STRATEGIES.includes(chain.strategy as ComboStrategy)
        ? (chain.strategy as ComboStrategy)
        : 'fallback',
      stickyLimit: typeof chain.stickyLimit === 'number' && chain.stickyLimit > 0
        ? Math.floor(chain.stickyLimit)
        : 1,
      // INTERSECTION: the smallest window any member declares, so the host never
      // sizes a compaction against a member that cannot take it.
      contextWindow: Math.min(...members.map(member => member.contextWindow || COMBO_DEFAULT_CONTEXT_WINDOW)),
      maxOutputTokens: Math.min(...members.map(member => member.maxOutputTokens || COMBO_DEFAULT_MAX_OUTPUT)),
      // INTERSECTION: every member must accept images, or the chain does not
      // advertise them — a fallback that cannot read the image is a failed turn.
      supportsImages: members.every(member => member.supportsImages),
      combo: true,
    })
  }
  return rows
}
/** One chain as the routing EDITOR must see it. See {@link comboStatusRows}. */
export interface ComboStatusRow {
  id: string
  name: string
  models: readonly string[]
  platforms: readonly ComboPlatform[]
  /**
   * True when `platforms` came from the STORED document; false when it was
   * synthesized from a legacy flat `models` list.
   *
   * The editor must know the difference: writing synthesized groups back makes
   * `normalizeCombos` flatten them, which silently reorders an interleaved
   * chain (`hy3 → openai/gpt-4 → hy4` becomes `hy3 → hy4 → openai/gpt-4`) even
   * when the user only toggled a DIFFERENT chain (#216).
   */
  grouped: boolean
  live: readonly string[]
  missing: readonly string[]
  strategy: ComboStrategy
  stickyLimit: number
  enabled: boolean
  contextWindow: number
  supportsImages: boolean
}
/**
 * One row per stored chain, for the routing page (#216).
 *
 * `models` and `platforms` are the chain AS STORED, because the page edits what
 * it is handed and writes the whole table back. Serving the RESOLVED list here
 * (what `PoolWebCombosStatus` used to carry) meant a chain the router could not
 * serve at that instant — switched off, or holding a member the roster had
 * lost — came back as `models: []` / `platforms: []`, was drawn as "至少加一个
 * 成员", and the next save (of this chain, or of any other) flattened that empty
 * view back into the store, where `normalizeCombos` drops a member-less chain
 * for good. The rule was deleted by being looked at.
 *
 * `live` keeps the resolved list beside it, so the document still answers "what
 * would actually run"; it is just no longer the thing the editor round-trips.
 */
export function comboStatusRows(
  chains: readonly ComboSetting[],
  sources: ComboSources,
  known: ReadonlySet<string>,
): ComboStatusRow[] {
  return chains.map(chain => {
    const resolved = buildComboCatalog([chain], sources)[0]
    const stated = chain.id ?? ''
    return {
      // The chain's OWN id, never the resolver's: a row with nothing live must
      // keep the id the user is editing, or the save mints a second chain.
      id: isComboId(stated) ? stated : comboId(chain.name),
      name: chain.name,
      models: chain.models,
      grouped: chain.platforms !== undefined,
      platforms: chain.platforms === undefined
        ? splitPlatforms(chain.models)
        : chain.platforms.map(group => ({ owner: group.owner, models: [...group.models] })),
      live: resolved?.models ?? [],
      missing: chain.models.filter(modelId => !known.has(modelId)),
      strategy: resolved?.strategy ?? chain.strategy ?? 'fallback',
      stickyLimit: resolved?.stickyLimit ?? chain.stickyLimit ?? 1,
      enabled: chain.enabled !== false,
      contextWindow: resolved?.contextWindow ?? COMBO_DEFAULT_CONTEXT_WINDOW,
      supportsImages: resolved?.supportsImages ?? false,
    }
  })
}
/**
 * Per-chain rotation cursors, in memory.
 *
 * Not persisted on purpose: a cursor is a scheduling detail, and restoring a
 * stale one after a restart would silently continue a rotation the user can no
 * longer see. Losing it costs at most one extra turn on the wrong member.
 */
const rotation = new Map<string, { index: number; used: number }>()
/**
 * Forget the cursors of chains that no longer exist.
 *
 * R4c（F07）：路由组虚拟模型（`group:<id>`）与组合共用同一张游标表，所以清理时
 * 也要保留仍然存在的组；否则每次无变化刷新都会把组的轮转位置重置到首位。
 */
export function pruneRotation(combos: readonly ComboSetting[], groupIds: readonly string[] = []): void {
  const keep = new Set<string>(combos.map(chain => chain.id).filter((id): id is string => typeof id === 'string'))
  for (const id of groupIds) keep.add(`group:${id}`)
  for (const id of [...rotation.keys()]) if (!keep.has(id)) rotation.delete(id)
}
/** Drop every cursor. Exists for the tests, not for callers. */
export function resetComboRotation(): void {
  rotation.clear()
}
/** What {@link comboChain} was asked to do. */
export interface ComboChainOptions {
  /** Compute the chain without consuming a rotation step. */
  peek?: boolean
}
/**
 * The members to try for one turn, in order.
 *
 * `fallback` always restarts from the head, which is what makes it predictable:
 * the first member is the one the user put first, and a failure there is a
 * reason to try the second rather than to keep hammering the first.
 *
 * `round-robin` starts from the cursor instead. It is the mode that spreads
 * load across several equivalent upstreams, and `stickyLimit` is how many
 * consecutive turns one member keeps before the cursor moves — one keeps a
 * conversation pinned, five lets a burst soak one lane before it rotates.
 */
export function comboChain(
  row: ComboModelRow,
  options: ComboChainOptions = {},
): readonly string[] {
  const members = row.models
  if (members.length <= 1) return members
  if (row.strategy !== 'round-robin') return members
  const cursor = rotation.get(row.id) ?? { index: 0, used: 0 }
  const start = ((cursor.index % members.length) + members.length) % members.length
  const ordered = [...members.slice(start), ...members.slice(0, start)]
  if (options.peek === true) return ordered
  const used = cursor.used + 1
  const limit = row.stickyLimit > 0 ? row.stickyLimit : 1
  rotation.set(row.id, used >= limit ? { index: (start + 1) % members.length, used: 0 } : { index: start, used })
  return ordered
}
/**
 * Whether a model id names a provider the registry knows.
 *
 * Kept next to the combo helpers because the combo editor's member picker needs
 * the same predicate the aggregate lane resolves with, and two answers to "is
 * this an upstream we can name" would eventually disagree.
 */
export function isAggregateMemberId(modelId: string): boolean {
  const parsed = parseProviderModelId(modelId)
  return parsed !== null && isProviderId(parsed.providerId)
}
