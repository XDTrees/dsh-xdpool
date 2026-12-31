/**
 * Host-side plugin entry. Registers the `xdpool` provider into the
 * Harness LLM seam once the loopback shim holds its port, plus the HTTP status
 * routes consumed by the CLI.
 *
 * @module dsh-xdpool/index
 */
import { creditReservesWith } from './credit-reserve.ts'
import { installSafeFetch, safeFetch } from './safe-fetch.ts'
import { registerMagpieFusionRoutes } from './magpie-fusion.ts'
import { createDoubaoLlm, DOUBAO_CHANNEL as DOUBAO_LANE_CHANNEL } from './doubao-llm.ts'
import { registerDoubaoRoutes } from './doubao-routes.ts'
import { registerChannelUsageRoute } from './channel-usage-route.ts'
import { registerSessionRoute } from './session-route-handler.ts'
import { createDoubaoAutomation } from './doubao-automation.ts'
import { isUsageStrategy, publishChannelUsage, readChannelUsage, writeChannelUsage } from './channel-usage.ts'
import { DoubaoHostAdapter, DOUBAO_PROVIDER_ID } from './doubao-host-adapter.ts'
import { MarvisHostAdapter, MARVIS_PROVIDER_ID } from './marvis-host-adapter.ts'
import { registerMarvisRoutes } from './marvis-routes.ts'
import { AstudioHostAdapter, ASTUDIO_PROVIDER_ID } from './astudio-host-adapter.ts'
import { registerAstudioRoutes } from './astudio-routes.ts'
import { defaultAstudioAccount } from './astudio-store.ts'
import { AccioHostAdapter, ACCIO_PROVIDER_ID } from './accio-host-adapter.ts'
import { registerAccioRoutes } from './accio-routes.ts'
import { defaultAccioCredential } from './accio-store.ts'
import { MonkeycodeHostAdapter } from './monkeycode-host-adapter.ts'
import { registerMonkeycodeRoutes } from './monkeycode-routes.ts'
import { monkeycodeCredentialFor } from './monkeycode-store.ts'
import { MONKEYCODE_CN, MONKEYCODE_INTL } from './monkeycode-protocol.ts'
import { BaizhiHostAdapter, BAIZHI_PROVIDER_ID } from './baizhi-host-adapter.ts'
import { registerBaizhiRoutes } from './baizhi-routes.ts'
import { defaultBaizhiCredential } from './baizhi-store.ts'
import { AutoclawHostAdapter } from './autoclaw-host-adapter.ts'
import { registerAutoclawRoutes } from './autoclaw-routes.ts'
import { registerMagicrewRoutes } from './magicrew-routes.ts'
import { autoclawUsableCredentialFor } from './autoclaw-store.ts'
import { AUTOCLAW_CN, AUTOCLAW_INTL } from './autoclaw-protocol.ts'
import { defaultMarvisAccount, readMarvisAccounts } from './marvis-store.ts'
import { DOUBAO_MODELS } from './doubao-catalog.ts'
import { readStoredSession, removeStoredSession, writeStoredSession } from './doubao-store.ts'
import { setDoubaoSession } from './doubao-upstream.ts'
import type { DoubaoSession } from './doubao-auth.ts'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { LlmAdapter } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import { WorkBuddyAccountPool, workbuddyAccountId } from './accounts.ts'
import { purgeAccountLocally } from './account-purge.ts'
import { WorkBuddyCatalog, legacyModelSelection, mergeModelSelection, normalizeModelSelection } from './catalog.ts'
import { seedCatalogsWithFailover } from './wb-seed.ts'
import {
  mountChannelPack,
  POOL_OWNED_CHANNELS,
  REGISTERED_CHANNELS,
  type MountedChannelPack,
} from './channels.ts'
import {
  POOL_NAME_BY_REGION,
  POOL_PROVIDER_BY_REGION,
  XDPOOL_APIXD_PROVIDER,
  XDPOOL_AGGREGATE_PROVIDER,
  XDPOOL_FREE_PROVIDER,
  XDPOOL_GLOBAL_PROVIDER,
  XDPOOL_PROVIDER,
  EXTRA_LANE_NAMES,
  createWorkBuddyAdapter,
  type AdapterHandle,
  type WorkBuddyAdapter,
} from './adapter.ts'
import { createCoalescedAdapterRefresher, registerOptionalAdapter, releaseAdapterHandles } from './adapter-registration.ts'
import { AggregateCatalog, probeAggregateProvider, type AggregateModelRow } from './aggregate.ts'
import { adoptChannelPackAccounts, readPackCredentialFor, readPackAccountPool } from './pack-accounts.ts'
import { FreeCatalog } from './free-catalog.ts'
import { createFreeLaneSource } from './free-lane.ts'
import { getProvider } from './providers.ts'
import type { ModelSelection, WorkBuddyModelInfo } from './catalog.ts'
import {
  comboStatusRows,
  COMBO_DEFAULT_CONTEXT_WINDOW,
  siblingRoutes,
  type HostModelRow,
} from './combos.ts'
import {
  clearProviderSetting,
  combosOf,
  configuredProviderIds,
  providerAuthUsable,
  providerSettingOf,
  readAggregateSettings,
  readAggregateSettingsSync,
  saveCombos as writeCombos,
  saveGroups as writeGroups,
  groupsOf,
  setAggregateEnabled,
  updateProviderSetting,
  updateRelaySetting as writeRelaySetting,
  type AggregateStore,
  type RelaySetting,
} from './store.ts'
import { aggregateStatusOf, mergeAutomationSwitch, registerPoolStatusRoute, type AutomationHourKey } from './web-status.ts'
import { registerApixdRoutes } from './apixd-routes.ts'
import { reconcileApixdLanes } from './apixd-lanes.ts'
import { apixdModelsStale, onApixdBindingChanged, syncApixdModels } from './apixd-portal.ts'
import { APIXD_PROVIDER_ID } from './apixd.ts'
import type {
  PoolWebAggregatePatch,
  PoolWebAggregateProbe,
  PoolWebModelProbeResult,
  PoolWebAggregateStatus,
  PoolWebChannelsStatus,
  PoolWebChannelModel,
  PoolWebCombo,
  PoolWebComboCandidate,
  PoolWebCombosStatus,
  PoolWebRelayPatch,
  PoolWebRelayStatus,
} from './status-paths.ts'
import { normalizeDisabledTasks, type PoolWebAutomationJobKind } from './status-paths.ts'
import { describeError, recordStartupNote } from './diagnostics.ts'
import { applyLaneSelection, laneSelectionFrom } from './model-switch-bridge.ts'
import {
  bareModelId,
  withImageOverride,
  type ImageOverride,
} from './model-visibility.ts'
import { probeModelConnectivity } from './model-probe.ts'
import { applyMagpieMode } from './backend/magpie-mode.ts'
import { createBridgeCoreController, registerBridgeCoreRoutes } from './backend/bridge-core-controller.ts'
import {
  createBridgeHandoffPort, createMigrationHandoff, createNodeHandoffFs,
  createRegistryLocalStatePort, isHandoffFrozenAccount,
  registerMigrationHandoffRoute, restoreHandoffFrozenRegistrySync,
} from './backend/migration-handoff.ts'
import { createModeController, registerModeRoute } from './backend/mode-controller.ts'
/**
 * One aggregate catalog row as the card renders it.
 *
 * A local mapping rather than a cast: the row is the plugin's own type and the
 * document's is the card's, and a cast would let one gain a field the other
 * lacks without anything saying so.
 */
function toWebAggregateModel(row: AggregateModelRow) {
  return {
    id: row.id,
    name: row.name,
    providerId: row.providerId,
    modelId: row.modelId,
    contextWindow: row.contextWindow,
    maxOutputTokens: row.maxOutputTokens,
    supportsImages: row.supportsImages,
    source: row.source,
  }
}
/**
 * The relay's settings, with defaults filled in.
 *
 * A partially-written section reads as the safest interpretation of itself: off,
 * loopback-only, no key. `enabled` in particular is never inferred from the
 * presence of a key or a host — an absent `enabled` means the user never turned
 * this on, and guessing otherwise would expose their account pool to the network
 * because a file happened to have a port in it.
 */
function relaySettingsOf(store: AggregateStore): RelaySettings {
  const saved = store.relay ?? {}
  const host = RELAY_HOSTS.includes(saved.host ?? '') ? saved.host ?? RELAY_HOSTS[0] ?? '127.0.0.1' : RELAY_HOSTS[0] ?? '127.0.0.1'
  return {
    enabled: saved.enabled === true,
    host,
    port: saved.port ?? RELAY_DEFAULT_PORT,
    key: saved.key ?? '',
  }
}
/**
 * The routing document the chain editor draws from.
 *
 * `missing` is reported rather than silently dropped: the user's chain named a
 * model that is gone, and the only honest thing is to show them WHICH one. OFM
 * makes the same choice, for the same reason — a chain that quietly rewrites
 * itself looks like it obeyed, and the user is the only one who can tell that a
 * member they paid for is now a fallback to something free.
 */
function combosStatusOf(
  store: AggregateStore,
  catalog: AggregateCatalog,
  poolRows: readonly WorkBuddyModelInfo[],
  /**
   * Models served by the 扫码登录 channels, from the host's own registry.
   *
   * Passed in rather than fetched here because this function is synchronous and the
   * host's listing is not. Omitted or empty simply means "no channel member is
   * offered", which is the behaviour before this parameter existed.
   */
  hostRows: readonly HostModelRow[] = [],
): PoolWebCombosStatus {
  const chains = combosOf(store)
  const providerRows = catalog.providerRows()
  const settings = new Map(
    configuredProviderIds(store).map(providerId => [providerId, providerSettingOf(store, providerId)]),
  )
  const candidates: PoolWebComboCandidate[] = [
    ...poolRows.map(row => ({
      id: row.id,
      name: row.name,
      owner: 'workbuddy',
      usable: true,
      contextWindow: row.contextWindow,
      supportsImages: row.supportsImages,
      // A pool model has no sibling routes: the other lanes are other vendors,
      // and the pool's own two lanes (`buddy`/`workbuddy`) are a region split of
      // one account pool rather than an alternate supplier.
      siblings: [] as readonly string[],
    })),
    ...providerRows.map(row => {
      const setting = settings.get(row.providerId)
      const provider = getProvider(row.providerId)
      return {
        id: row.id,
        name: row.name,
        owner: row.providerId,
        usable: provider === null || setting === undefined
          ? false
          : providerAuthUsable(provider, setting),
        contextWindow: row.contextWindow,
        supportsImages: row.supportsImages,
        // Every OTHER lane serving the same model, this row's provider kept
        // primary. This is what makes "one model, several routes" a chain the card
        // can build without the user hunting for the same name under each vendor.
        siblings: siblingRoutes(row.id, { pool: poolRows, aggregate: providerRows }, row.providerId)
          .filter(candidate => candidate !== row.id),
      }
    }),
    /**
     * The 扫码登录 channels.
     *
     * This is the block whose ABSENCE made the routing page offer exactly one
     * platform while the login page showed thirteen. Their ids are
     * `<channel>:<model>`, which the shim already resolves to its fifth lane, so a
     * chain naming one runs through the host's own adapter registry — the same
     * credential and endpoint the model picker uses.
     *
     * `usable: true` because a row only appears in this list once the host has
     * already listed it for that channel, i.e. the account exists. The window and
     * image flag come from the row when the host could describe the model, and
     * stay at the documented defaults when it could not — the same contract
     * `resolveComboMember` honours, so the candidate card and the chain it builds
     * cannot disagree about a member's capacity.
     */
    ...hostRows.map(row => ({
      id: row.id,
      name: row.name,
      owner: row.channel,
      usable: true,
      contextWindow: row.contextWindow ?? COMBO_DEFAULT_CONTEXT_WINDOW,
      supportsImages: row.inputModalities?.includes('image') ?? false,
      siblings: [] as readonly string[],
    })),
  ]
  const known = new Set(candidates.map(candidate => candidate.id))
  return {
    // The EDITOR's view of each chain, not the resolver's (#216): the page writes
    // this list back as the whole table, so a chain hidden here is a chain
    // deleted on the next save. `comboStatusRows` carries both — stored members
    // for the editor, `live` for what the router would actually try.
    combos: comboStatusRows(chains, { pool: poolRows, aggregate: providerRows, host: hostRows }, known),
    candidates,
  }
}
import {
  isAutomationJobKind,
  WorkBuddyScheduler,
  type AutomationJobKind,
  type AutomationLedger,
  type AutomationOptions,
} from './scheduler.ts'
import { channelListableAsRows, createWorkBuddyShim, type WorkBuddyShim } from './shim.ts'
import { createChannelLane, type ChannelLaneLlm } from './channel-lane.ts'
import { backfillUsageFromLedger, readCreditSpend } from './credit-report.ts'
import { readCreditsToday } from './credit-today.ts'
import { ratesFor, type CreditRates } from './credits.ts'
import { createPoolRelay, newRelayKey, relayDocumentOf, RELAY_DEFAULT_PORT, RELAY_HOSTS, type RelaySettings } from './relay.ts'
import { UsageRecorder } from './stats.ts'
import { SessionRouteBook } from './session-route.ts'
import { buildStatus } from './status.ts'
export {
  AUTOMATION_JOB_KINDS, AUTOMATION_TICK_MS, EVENT_SCORE_WAIT_MS, WorkBuddyScheduler, dayKey,
  isAutomationJobKind, isFireHour,
  type AutomationLedger, type AutomationRunSummary, type AutomationStatus, type SchedulerLogger,
} from './scheduler.ts'
import { regionOf, WorkBuddyUpstreamClient, type WorkBuddyRegion, type WorkBuddyResourceRow } from './upstream.ts'
import { createMeterGate, readSpendReport, SPEND_MAX_DAYS, spendDayKey, type SpendReport } from './spend-report.ts'
import {
  keepFromFor,
  loadSpendCache,
  mergeAccount,
  pruneCache,
  saveSpendCache,
  type CachedAccount,
  type CachedDay,
} from './spend-cache.ts'
import {
  adoptSignedInAccount as adoptIgnoredSignedIn,
  dshHome,
  ignoreAccount,
  ignoredIdsPath,
  pluginDataDir,
  purgeIgnoredAccount,
  readIgnoredAccountsSync,
  unignoreAccount,
} from './ignored.ts'
import { adoptLegacyDataDir, describeProviderIdRename } from './migrate.ts'
import { runCompatMigrations } from './compat-migrate.ts'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
/**
 * This plugin's install root, the tree its own provider is assembled from.
 *
 * Two directories up from `lib/` — the built bundle sits in `lib/`, so the
 * package root is its parent. Used as one side of the pi-ai generation check.
 */
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
/**
 * The host's own module directory, the tree its `PiAiAdapter` resolves from.
 *
 * Reached from the host package this plugin is loaded by: walking up from a
 * `@deepseek-ai/dsh-llm-pi-ai` import lands in the host's `node_modules`, which
 * is where the HOST generation actually lives. The plugin's own tree is the
 * other side; comparing one tree with itself would always agree.
 */
const HOST_MODULE_ROOT = ((): string => {
  /**
   * issue #208：原来用 `../../node_modules/@deepseek-ai/dsh-llm-pi-ai/`：
   * `import.meta.url` 是 `<profile>/node_modules/dsh-xdpool/lib/index.js`，`../../`
   * 已经落到 `<profile>/node_modules/`，再拼 `node_modules/...` 就成了
   * `<profile>/node_modules/node_modules/...` —— 多一层，永远解析不到，守卫因此
   * 长期返回 unknown、日志里一个字都不写，而真正的 0.82 / 1.5 代际错配照样崩。
   *
   * 现在优先用 createRequire 从插件自身解析宿主包（pnpm / hoisted / 全局安装都
   * 能覆盖），再退回少一层的相对路径。createRequire 在 ESM bundle 里也可用。
   */
  try {
    const require_ = createRequire(import.meta.url)
    return dirname(require_.resolve('@deepseek-ai/dsh-llm-pi-ai/package.json'))
  } catch {
    try {
      return fileURLToPath(new URL('../node_modules/@deepseek-ai/dsh-llm-pi-ai/', import.meta.url))
    } catch {
      return ''
    }
  }
})()
export { XDPOOL_PROVIDER, createWorkBuddyAdapter, type WorkBuddyAdapter } from './adapter.ts'
export { createWorkBuddyShim, type WorkBuddyShim } from './shim.ts'
export {
  WorkBuddyAccountPool,
  candidateAuthDirs,
  defaultDesktopAuthDirs,
  parseWorkBuddyAuth,
  workbuddyAccountId,
  WORKBUDDY_AUTH_FILE_ENV,
  WORKBUDDY_LIVE_FILENAME,
  type WorkBuddyAccount,
  type WorkBuddyCredential,
} from './accounts.ts'
export { WorkBuddyCatalog, FALLBACK_WORKBUDDY_MODELS, type WorkBuddyModelInfo } from './catalog.ts'
import { checkPiAiGeneration, piAiMismatchMessage } from '../pi-ai-generation.ts'
export { WorkBuddyUpstreamClient, buddyAppEvents, classifyUpstreamError, desktopAutomationCreatedEvent, desktopCanvasEvents, desktopChatEvents, parseRateLimitReset, type UpstreamErrorKind } from './upstream.ts'
export {
  APPEARANCE_THEME_KEY, BUDDY_APP_ID, BUDDY_APP_NAME, LIBRARY_DOC_URL, LIGHTHOUSE_EXPERT_ID,
  PLAYBOOK_CASE_ID, PLAYBOOK_CASE_NAME, SKILL_ID, SKILL_NAME, TEMPLATE_PRESETS,
  appearanceChain, automationChain, buddyAppChain, canvasChain, chatChain, expertActualUseEvent,
  expertChatEvents, expertSummonEvents, libraryReadChain, playbookChain, skillChain, templateChain,
  templateChains,
  type ExpertUseMode, type MarketExpert, type TaskEventChain, type TaskEventTransport,
} from './task-events.ts'
export { buildStatus, formatStatus, formatRates, type WorkBuddyStatus, type AccountStatus } from './status.ts'
// The shared automation schedule. Exported so a probe (and any future
// consumer) can assert the host and the card agree on what an empty hour list
// means, rather than hard-coding the numbers a second time.
export { DEFAULT_AUTOMATION_HOURS } from './status-paths.ts'
export {
  POOL_ACCOUNT_IGNORE_PATH,
  POOL_AUTOMATION_RUN_PATH,
  POOL_CREDIT_RESERVE_PATH,
  POOL_CHECKIN_PATH,
  POOL_MODELS_SAVE_PATH,
  POOL_RESET_COOLDOWN_PATH,
  POOL_RESCAN_PATH,
  POOL_STATUS_PATH,
  type PoolWebAccountIgnore,
  type PoolWebCheckin,
  type PoolWebCheckinClaim,
  type PoolWebIgnoredAccount,
  type PoolWebModel,
  type PoolWebModelSelection,
  type PoolWebStatus,
} from './status-paths.ts'
export {
  IGNORED_FILE_NAME,
  PLUGIN_DATA_DIR_NAME,
  dshHome,
  ignoreAccount,
  ignoredIdsPath,
  pluginDataDir,
  readIgnoredAccounts,
  readIgnoredAccountsSync,
  unignoreAccount,
  writeIgnoredAccounts,
  type IgnoredAccount,
} from './ignored.ts'
import {
  preferredIdPath,
  readPreferredId,
  readPreferredIdSync,
  writePreferredId,
} from './preferred.ts'
export { preferredIdPath, readPreferredId, readPreferredIdSync, writePreferredId } from './preferred.ts'
export type { ModelSelection } from './catalog.ts'
// The card half talks to these routes over HTTP; exporting the registrar and
// its option shape lets a probe mount the real table instead of trusting that
// a registration landed outside the teardown closure.
export { poolWebStatus, registerPoolStatusRoute, type PoolStatusRouteOptions } from './web-status.ts'
/** Stable Cordis plugin name. */
export const name = 'llm-xdpool'
/** The model registry required before the provider can register. */
export const inject = ['llm', 'settings']
/**
 * Settings namespace for the XD Pool card. Registering a section here
 * is what makes the provider appear on the Models settings page and causes the
 * Host to mount the plugin's client card under Plugin configuration — exactly
 * the mechanism the single-account connector uses.
 */
export const XDPOOL_SETTINGS_NS = 'xdpool' as SettingsNamespace

/**
 * Where the own-channel adapter refresher is published.
 *
 * The route registrations happen before the adapters exist, so a module-level slot is the only
 * place both halves can agree on. It is reset each `apply`, so two mounts in one process cannot
 * call a disposed handle.
 */
const ownAdapterRefresherSlot: { current: (() => void) | undefined } = { current: undefined }
/** Late-bound local-pool removal for post-grace handoff sweep (Local lane owns core.pool). */
const handoffLocalRemovalSlot: { current: ((sourceAccountId: string) => Promise<void>) | undefined } = { current: undefined }
/** Plugin configuration. */
export interface Config {
  /** Explicit WorkBuddy desktop auth-file path override. */
  authFile?: string
  /** Rate-limit cooldown per account, milliseconds. */
  cooldownMs?: number
  /**
   * How the pool spreads requests across accounts.
   *
   * - `priority` (default) drains one account before moving to the next, which
   *   is what a pool of your own accounts is for.
   * - `round-robin` walks the pool in order, so the spend splits evenly.
   * - `balanced` draws at random, weighting whichever account has been idle
   *   longest. Spend still spreads, but without a fixed order, so one unhealthy
   *   account cannot pin the pool to itself.
   * - `sticky` gives each conversation one account and moves the next new
   *   conversation to the next account in order. Rotating accounts inside a
   *   conversation throws away the upstream prompt cache (it is per tenant), so
   *   this keeps the cache warm while still spreading spend across
   *   conversations.
   * - `expiry` picks the account whose one-off credit packs expire soonest, so
   *   use-it-or-lose-it credits are spent before they die. Accounts with no
   *   known expiry sort last, so an unprobed pool degrades to `priority`.
   *
   * Absent reads as `priority`.
   */
  distribution?: 'priority' | 'round-robin' | 'balanced' | 'sticky' | 'expiry'
  /**
   * Per-channel usage order, overriding `distribution` for that channel alone.
   *
   * A channel with no entry follows `distribution`, so an install that never opened the channel
   * page behaves exactly as before.
   */
  channelDistribution?: Readonly<Record<string, 'priority' | 'round-robin' | 'balanced' | 'sticky' | 'expiry'>>
  /**
   * Account ids switched off on the card. A disabled account is never picked
   * to serve a request, but it stays in the pool and on the card so it can be
   * switched back on. Ids are the pool's stable per-credential keys, which
   * survive re-scans (see WorkBuddyAccountPool.disabledIds).
   */
  disabledAccountIds?: string[]
  /**
   * Per-account credit floor, keyed by account id. The pool stops picking an
   * account once its last known balance reaches this value, so the reserved
   * credits survive. Absent or 0 spends the account down as before.
   */
  creditReserves?: Record<string, number>
  /**
   * Model ids enabled in the picker. Absent means "every model the catalog
   * advertises" — an unconfigured install should never present an empty model
   * list just because the key is missing.
   */
  enabledModelIds?: string[]
  /**
   * Model ids that additionally accept image input. Absent means "follow the
   * upstream capability flag"; an explicit list is authoritative for the models
   * it mentions and leaves the rest to the catalog.
   */
  imageModelIds?: string[]
  /**
   * Model ids whose image input the user switched OFF.
   *
   * The only input that may override an upstream `supportsImages: true`; the ON
   * list above is additive, so a model added upstream after that list was saved
   * keeps its vendor capability (issue #355).
   */
  imageOffModelIds?: string[]
  /**
   * Per-model context-window override, keyed by model id. The upstream can
   * advertise more than DSH wants to hand a single turn, so the card lets the
   * user cap a model without touching the catalog.
   */
  contextBudgets?: Record<string, number>
  /**
   * Per-region model selection. The two gateways advertise different rosters, so
   * one shared list would let a save on one tab silently rewrite the other tab's
   * picker. Each region owns its own copy; a region with no entry falls back to
   * the legacy flat keys above, so an upgrade keeps the list already in use.
   */
  modelSelectionCn?: ModelSelectionConfig
  modelSelectionGlobal?: ModelSelectionConfig
  /**
   * Daily-points automation. Absent means off: the scheduler makes upstream
   * calls on the user behalf, so it stays opt-in rather than surprising a
   * fresh install with background traffic.
   */
  automation?: AutomationConfig
  /**
   * The automation's daily earnings ledger, written by the scheduler itself.
   *
   * It lives in settings rather than only in memory so a host restart mid-day
   * does not wipe what the automation already earned.
   */
  automationEarnings?: AutomationLedger
  /**
   * Whether the shared 免密 free lane contributes models.
   *
   * Absent reads as OFF. It is the only lane that defaults off: it is a shared
   * third-party endpoint with no credential of the user's own, so leaving it on
   * dropped a group into the model picker that nothing in the UI could remove
   * (the aggregate switch does not govern it — it is not an aggregate provider).
   */
  freeLane?: boolean
  /**
   * Doubao model ids the user switched OFF on the card — issue #196.
   *
   * A DISABLE list, not an allow list, and the direction is the fix. The card
   * keeps its ticks in the browser's localStorage, which this process cannot
   * read, so `DoubaoHostAdapter.listModels` published the whole live roster
   * while the card showed "4/16". The card mirrors the result here.
   *
   * An empty list means "nothing switched off" — which is also what every
   * install starts as, because a settings array nobody has written yet reads as
   * `[]`. Storing the complement instead would make a fresh install publish an
   * empty group until the card was opened once: exactly the trap #122 documented
   * for `enabledModelIds`, and it is avoided by keeping the polarity.
   */
  doubaoDisabledModels?: string[]
  /**
   * The card's 「全关」 — issue: 「豆包模型全关了但选择器还在」.
   *
   * The disable-list alone cannot carry this: an all-off that stored `[]` (the
   * card's roster had not loaded yet) reads back as "nothing disabled", and an
   * all-off that stored every id stops working the moment a NEW model appears
   * upstream. One explicit flag says exactly what the user pressed.
   */
  doubaoHideAllModels?: boolean
  /**
   * Marvis 的 system 首行改写策略。
   *
   * `off`（默认）不改写首行也不兜底重发；`always` 每个请求改写首行；`blocked` 仅作旧配置的
   * 兼容枚举值保留，运行时等同 `off`。`4100406` 是上游网关对请求形状的拒绝，不做首行重发。
   */
  marvisFirstLineMode?: 'off' | 'blocked' | 'always'
  /**
   * 要写进去的第一行；空串 = 内置兜底句（`You are Marvis, Tencent's AI assistant.`）。
   *
   * 与 magpie-marvis 的「提示词首行替换」同义：上游的黑名单一直在长，所以这一句交给用户，
   * 插件不替他猜。
   */
  marvisFirstLineText?: string
  /**
   * Marvis uskey 生成模式。
   *
   * `auto`（默认）只用 Windows 原生组件；不可用时在发请求前中止并给出诊断。
   * `native` 同义（只强调原生）。旧配置里的 `local`（随机占位）已移除，仍可读取但按
   * `auto` 处理并失败闭合。旧配置没有这个键时同样按 `auto` 处理。
   */
  marvisUskeyMode?: 'auto' | 'native' | 'local'
  /**
   * Optional per-account Marvis daily token soft cap before rotating to the next account.
   * `0` (default) disables soft-cap switching; e.g. `4000000` switches after 4M tokens per account.
   */
  marvisSoftCapTokens?: number
  /**
   * Marvis 模型黑名单（与 `doubaoDisabledModels` 同义）。
   *
   * `listModels()` 过滤、`stream()` 拒绝；卡片上的「编辑模型」写的就是这一份。
   */
  marvisDisabledModels?: string[]
  /**
   * 逐模型的图像开关（`provider` → 裸模型 id）。
   *
   * `on` 是「用户明确开了」，`off` 是「用户明确关了」，两者都不含的模型
   * 跟随渠道自己的能力位。与 `ModelSelectionConfig` 里那两个同义字段的分工见
   * `Config.channelImageOn` 的注释。
   */
  channelImageOn?: Record<string, string[]>
  channelImageOff?: Record<string, string[]>
  /**
   * Magpie-enhanced mode. When true the plugin deliberately skips the local
   * Node lane (account pool, shims, local providers, local scheduler) and
   * serves models only through Magpie's Gateway. The token is not stored in
   * DSH settings; it lives in `<DSH_HOME>/.xdpool/magpie-pairing.json`.
   */
  magpieMode?: boolean
  /**
   * 侧栏是否列出 Magpie 页（只影响入口，不影响后端运行模式）。
   *
   * 原来「Local 模式 / Magpie 模式」是侧栏顶部常驻的二选一分段控件 —— 要先选一套
   * 模式才看得到内容，而 Magpie 模式会把整套外壳（Tab 列表、页头）换掉，于是
   * 「看一眼 Magpie 融合页」读起来像「离开其它所有页」。现在它是一个普通 Tab，
   * 由这一个开关决定列不列出来。默认关闭：Magpie 是给另一个桌面端程序的可选面板。
   */
  magpieEntry?: boolean
  /** The XDPool Bridge control URL; defaults to http://127.0.0.1:3477. */
  magpieControlUrl?: string
  /** Reuse an existing `magpie` provider instead of registering a duplicate. */
  magpieProviderMode?: 'auto' | 'own' | 'reuse'
}
/** One region's saved model selection. */
export interface ModelSelectionConfig {
  enabledModelIds?: string[]
  imageModelIds?: string[]
  /** Models switched OFF for image input; an absent list means "none off". */
  imageOffModelIds?: string[]
  contextBudgets?: Record<string, number>
}
/**
 * Daily-points automation.
 *
 * Absent means off: the scheduler makes upstream calls on the user behalf, so
 * it stays opt-in rather than surprising a fresh install with background
 * traffic. Each job carries its own hour list so the passes can be spread out
 * (or pushed off-peak) without disabling any of them.
 *
 * Ordering note: the report job must run before the task job. A report is what
 * lights the growth streak and unlocks the `first_buddy` family, so a task pass
 * that ran first would read counters before they could have moved.
 */
export interface AutomationConfig {
  /** Master switch for every automation job. Absent reads as false. */
  enabled?: boolean
  /** Hours (local, 0-23) at which the daily check-in runs. */
  checkinHours?: number[]
  /** Hours at which the activity report runs. Keep ahead of `taskHours`. */
  reportHours?: number[]
  /** Hours at which tasks are enrolled in and claimed. */
  taskHours?: number[]
  /** Hours at which streak redemption runs. */
  streakHours?: number[]
  /** Hours at which the buddy travel loop runs. */
  travelHours?: number[]
  /** Hours at which the outage-compensation claim runs. */
  compensationHours?: number[]
  /** How long an account rests after its credits run out, in milliseconds. */
  exhaustCooldownMs?: number
  /** Jobs explicitly disabled by the user; absent/empty keeps all six enabled. */
  disabledTasks?: string[]
  /** Skip the benched-cooldown probe at job start; absent reads as false. */
  skipReviveBenched?: boolean
}
/** Upper bound the card offers as the "default" context window, in tokens. */
export const DEFAULT_CONTEXT_BUDGET = 200_000
/**
 * Fold a saved automation block into scheduler options.
 *
 * Absent means off, stated once here so every caller agrees: the card writes
 * `enabled` as a real boolean, and a config that never touched the section must
 * not accidentally arm background upstream traffic.
 */
export function automationOptions(automation: AutomationConfig | undefined): AutomationOptions {
  return {
    enabled: automation?.enabled === true,
    ...automation?.checkinHours === undefined ? {} : { checkinHours: automation.checkinHours },
    ...automation?.reportHours === undefined ? {} : { reportHours: automation.reportHours },
    ...automation?.taskHours === undefined ? {} : { taskHours: automation.taskHours },
    ...automation?.streakHours === undefined ? {} : { streakHours: automation.streakHours },
    ...automation?.travelHours === undefined ? {} : { travelHours: automation.travelHours },
    ...automation?.compensationHours === undefined ? {} : { compensationHours: automation.compensationHours },
    ...automation?.disabledTasks === undefined ? {} : { disabledTasks: normalizeDisabledTasks(automation.disabledTasks) },
    ...automation?.skipReviveBenched === undefined ? {} : { skipReviveBenched: automation.skipReviveBenched === true },
  }
}
/**
 * One region's model-selection schema.
 *
 * Every field is optional on purpose: an absent field keeps its documented
 * meaning ("all enabled" / "follow the upstream image flag" / "no cap"), and a
 * region that has never been saved stays absent so `applyConfigFromSource` can
 * fall back to the legacy flat keys.
 */
function asVolatile<S>(schema: S): S {
  const candidate = schema as unknown as { volatile?: () => S }
  return typeof candidate.volatile === 'function' ? candidate.volatile() : schema
}
/**
 * Peel one live volatile reference.
 *
 * On 0.1.7 a volatile field is handed back as `{ get(): T }` rather than a
 * plain value, so a running instance observes a settings edit without being
 * remounted. Every read of a marked field therefore has to unwrap: passing the
 * reference onward compares an object against a string and reports the field as
 * unset. On 0.1.5 the field is already a plain value, so this is a no-op.
 *
 * The test is duck-typed on purpose — importing `isVolatile` would add a
 * dependency the 0.1.5 line does not carry.
 */
function unwrapVolatile<T>(value: T): T {
  if (value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function') {
    return (value as unknown as { get(): T }).get()
  }
  return value
}
/**
 * Deep copy of a config value with every live `{get(): T}` reference replaced
 * by the value it resolves to.
 *
 * {@link unwrapVolatile} peels only the one level an ordinary read needs. A
 * settings service is different: it validates and `structuredClone`s the WHOLE
 * object, so a reference surviving anywhere inside it fails schema validation
 * with a message that names the field but not the cause —
 * `$.authFile expected string but got [object Object]`. That is what makes the
 * namespace fail to register and the card silently disappear, which is why the
 * object handed to `installSection` goes through this first.
 */
function unwrapVolatileDeep<T>(value: T): T {
  const peeled = unwrapVolatile(value)
  if (Array.isArray(peeled)) return peeled.map(entry => unwrapVolatileDeep(entry)) as T
  if (peeled !== null && typeof peeled === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(peeled)) out[key] = unwrapVolatileDeep(entry)
    return out as T
  }
  return peeled
}
/**
 * One region's model-selection schema.
 *
 * Every field is optional on purpose: an absent field keeps its documented
 * meaning ("all enabled" / "follow the upstream image flag" / "no cap"), and a
 * region that has never been saved stays absent so `applyConfigFromSource` can
 * fall back to the legacy flat keys.
 */
const modelSelectionSchema = z.object({
  enabledModelIds: z.array(z.string()).description('Model ids enabled in this region\'s picker (absent = all)'),
  imageModelIds: z.array(z.string()).description('Model ids switched ON for image input in this region (absent = follow upstream)'),
  imageOffModelIds: z.array(z.string()).description('Model ids switched OFF for image input in this region (absent = nothing switched off)'),
  contextBudgets: z.dict(z.number().step(1).min(1)).description('Per-model context-window override for this region'),
})
/**
 * Automation schema.
 *
 * `enabled` carries a real default (false) because the scheduler reads it on
 * every tick and a missing field must mean "off" rather than "undefined".
 * The hour lists fall back in the scheduler itself, so they stay optional here
 * and an absent list keeps the documented schedule.
 *
 * `exhaustCooldownMs` is mirrored from the pool options: the card offers it as
 * part of the automation block, since how long a spent account rests only
 * matters to the automation that has to work around it.
 */
const automationSchema = z.object({
  enabled: z.boolean().default(false).description('Run the daily points automation'),
  checkinHours: z.array(z.number().step(1).min(0).max(23)).description('Local hours for the daily check-in'),
  reportHours: z.array(z.number().step(1).min(0).max(23)).description('Local hours for the activity report (runs before tasks)'),
  taskHours: z.array(z.number().step(1).min(0).max(23)).description('Local hours for task enrolment and claiming'),
  streakHours: z.array(z.number().step(1).min(0).max(23)).description('Local hours for streak redemption'),
  travelHours: z.array(z.number().step(1).min(0).max(23)).description('Local hours for the buddy travel loop'),
  compensationHours: z.array(z.number().step(1).min(0).max(23)).description('Local hours for the outage-compensation claim'),
  disabledTasks: z.array(z.string()).description('Automation jobs individually disabled by the user'),
  skipReviveBenched: z.boolean().description('Skip the fetchCredits probe on benched cooldown accounts before a job'),
  exhaustCooldownMs: z.number().step(1).min(1000).description('How long a spent account rests, in milliseconds'),
})
/** Settings key holding one region's saved selection. */
export const modelSelectionKeyFor = (region: 'cn' | 'global'): string =>
  region === 'cn' ? 'modelSelectionCn' : 'modelSelectionGlobal'
/**
 * Plugin configuration schema.
 *
 * Mirrors the shape the settings section stores. Every field carries a default
 * so a config that never touched the card still folds cleanly: a field whose
 * schema declares no default is read as absent by the settings fold. That is
 * also why `contextBudgets` is a real dictionary (`z.dict`) - an open object
 * schema reads as "an object with no fields" and the fold then throws while
 * the provider row is rendered.
 *
 * Every field is wrapped in {@link asVolatile}: on the 0.1.7 line the settings
 * write gate refuses an entry whose schema declares no volatile field at all
 * ("Plugin entry ... has no volatile fields") and `describe()` skips such an
 * entry — so an unmarked schema means the card can neither render nor save. On
 * the 0.1.5 line the wrapper degrades to an identity no-op (see its JSDoc), and
 * the value the running instance reads is a plain value either way once
 * unwrapped.
 */
export const Config: z<Config> = z.object({
  authFile: asVolatile(z.string().description('WorkBuddy desktop auth file (defaults to the app own location)')),
  cooldownMs: asVolatile(z.number().step(1).min(1000).default(60000).description('Rate-limit cooldown per account, in milliseconds')),
  distribution: asVolatile(z.union(['priority', 'round-robin', 'balanced', 'sticky', 'expiry']).default('priority').description('How requests are spread: priority (drain one), round-robin (in order), balanced (idle-weighted random), sticky (one account per conversation, new conversations rotate), or expiry (spend the account whose credit packs expire soonest)')),
  /**
   * Per-channel usage order, overriding `distribution` for that channel alone.
   *
   * The pool-wide setting is right for the two WorkBuddy lanes, where the accounts are one
   * vendor's and one strategy suits them all. It is wrong for a channel with two or three
   * accounts of its own: draining one CodeArts account first is a different decision from
   * draining one WorkBuddy account first, and until now there was no way to say so.
   *
   * A channel with no entry uses `distribution`, so nothing changes for anyone who does not set
   * one — the same shape `creditReserves` uses for per-account overrides.
   */
  channelDistribution: asVolatile(z.dict(z.union(['priority', 'round-robin', 'balanced', 'sticky', 'expiry'])).default({}).description('Per-channel usage order; a channel with no entry follows the pool-wide setting')),
  disabledAccountIds: asVolatile(z.array(z.string()).default([]).description('Account ids excluded from the pool (empty = every discovered account participates)')),
  creditReserves: asVolatile(z.dict(z.number().step(1).min(0)).default({}).description('Per-account credit floor: stop using an account once its balance reaches this value')),
  enabledModelIds: asVolatile(z.array(z.string()).default([]).description('Legacy shared model-id list; used by a region that has no per-region selection yet')),
  imageModelIds: asVolatile(z.array(z.string()).description('Legacy shared image-id list; used by a region that has no per-region selection yet')),
  imageOffModelIds: asVolatile(z.array(z.string()).description('Legacy shared image-off list; used by a region that has no per-region selection yet')),
  contextBudgets: asVolatile(z.dict(z.number().step(1).min(1)).default({}).description('Legacy shared context budgets; used by a region with no per-region selection yet')),
  modelSelectionCn: asVolatile(modelSelectionSchema.description('Model selection for the domestic gateway')),
  modelSelectionGlobal: asVolatile(modelSelectionSchema.description('Model selection for the international gateway')),
  automation: asVolatile(automationSchema.description('Daily points automation (activity report, task claiming, check-in)')),
  automationEarnings: asVolatile(z.any().description('Automation earnings ledger (written by the scheduler)')),
  // Issue #70. Read by the client bundle (which owns the sidebar registration)
  // as well as stored here, so it must be a plain schema field rather than a
  // scheduler-shaped blob: the settings mirror is the only channel both sides
  // share, and an undeclared key would be stripped on the way in.
  sidebarRow: asVolatile(z.boolean().default(true).description('Show the XD Pool entry in the left sidebar (the Settings page keeps working either way)')),
  /** Show the native quota indicator and tooltip near the model selector. */
  quotaIndicator: asVolatile(z.boolean().default(true).description('Show quota status and tooltip near the model selector')),
  /**
   * The 免密 free lane (`free:` models).
   *
   * OFF unless set, and it is the only lane that works that way. It is a shared
   * third-party endpoint with no credential of its own, so there is nothing for
   * a user to "configure" — it simply appears in the picker or does not. On by
   * default it added a group nobody asked for that the aggregate switch does not
   * govern (it is not an aggregate provider), leaving no way to remove it
   * without editing a file. Reported as "关不掉，应该默认是关闭的".
   */
  freeLane: asVolatile(
    z.boolean().default(false)
      .description('Offer the shared 免密 free models (the "XD Pool · 免费模型" group). Off by default: it is a third-party endpoint with no key of your own.'),
  ),
  /**
   * Doubao's disable-list, mirrored from the card (see the Config doc above).
   *
   * Empty = nothing switched off = the whole roster. `asVolatile` is what the
   * card needs (client writes, host reads without a restart); it is also why the
   * polarity matters — the default `[]` has to be the harmless answer.
   */
  doubaoDisabledModels: asVolatile(
    z.array(z.string()).default([])
      .description('Doubao model ids switched off in the picker (mirrored from the Doubao card; empty shows the whole roster)'),
  ),
  /** The card's 「全关」, mirrored so the picker can empty the group (see the Config doc). */
  doubaoHideAllModels: asVolatile(
    z.boolean().default(false)
      .description('Hide every Doubao model in the picker (the card\'s 全关 switch)'),
  ),
  /**
   * Marvis 首行改写 —— 两个键，与 magpie-marvis 的两个开关一一对应。
   *
   * `asVolatile`：卡片改完立刻生效，宿主每次请求现读，不用重启。
   */
  marvisFirstLineMode: asVolatile(
    z.union(['off', 'blocked', 'always']).default('off')
      .description('Marvis system-prompt first line: off (default; "blocked" is a legacy alias of off and never resends on 4100406) or always (rewrite every request)'),
  ),
  marvisFirstLineText: asVolatile(
    z.string().default('')
      .description('Marvis first-line replacement; empty uses the built-in "You are Marvis, Tencent AI assistant."'),
  ),
  /**
   * Marvis uskey 生成方式：auto / native；旧 local 读取后按 auto 处理。
   *
   * `asVolatile`：卡片改完立刻生效，宿主每次请求现读，不用重启。缺省 auto，旧设置自动兼容。
   */
  marvisUskeyMode: asVolatile(
    z.union(['auto', 'native', 'local']).default('auto')
      .description('Marvis uskey generation: auto (pure-JS local signing first, requires qimei36; falls back to the Windows native SDK; stop with a diagnosis when neither is available) or native (native SDK only). Legacy "local" is still accepted for old settings but maps to auto and never generates random tickets.'),
  ),
  marvisSoftCapTokens: asVolatile(
    z.number().min(0).default(0)
      .description('Marvis per-account daily token soft cap before rotating to the next account (0 disables soft-cap switching; e.g. 4000000 rotates every 4M tokens).'),
  ),
  /**
   * Marvis 模型黑名单，与 `doubaoDisabledModels` 同义。
   *
   * 卡片上取消勾选的模型 id 落在这里，适配器每次 `listModels()` 现读 —— 所以改完
   * 不必重启宿主，选择器立刻少一行；`stream()` 也按它拒绝，避免旧对话里残留的
   * 选择绕过卡片直接打到上游。
   */
  marvisDisabledModels: asVolatile(
    z.array(z.string()).default([])
      .description('Marvis model ids switched off in the picker (mirrored from the Marvis card; empty shows the whole roster)'),
  ),
  /**
   * 逐模型的图像开关 —— 全渠道共用的一份。
   *
   * 两个字典（开 / 关）而不是一个三态映射：没被点过的渠道就不在字典里，
   * 「跟随上游」于是不需要任何默认值来占位。值里的 id 存的是**裸模型 id**
   * （不带 `provider/` 前缀、小写），比较统一走 `model-visibility.ts`。
   *
   * 两条 WorkBuddy lane 的图像开关仍在 `modelSelectionCn/Global` 里
   * （`imageModelIds` / `imageOffModelIds`，见 #355）—— 那是按区域存的，
   * 页面照旧走 `/dsh-xdpool/models/save`；这里补的是其余渠道：Trae 这类由
   * channel-pack 提供模型的渠道，以及 Doubao / Marvis 这两条插件自己的 lane。
   */
  channelImageOn: asVolatile(
    z.dict(z.array(z.string())).default({})
      .description('Per-channel model ids switched ON for image input (`provider` -> ids)'),
  ),
  channelImageOff: asVolatile(
    z.dict(z.array(z.string())).default({})
      .description('Per-channel model ids switched OFF for image input (`provider` -> ids)'),
  ),
  /**
   * Magpie-enhanced mode. Stored here so the host can select it before the
   * local pool is built; the pairing token itself is never stored in settings.
   */
  magpieMode: asVolatile(
    z.boolean().default(false)
      .description('Use Magpie as the only model backend (no local Node lane, no silent fallback)'),
  ),
  /**
   * 侧栏 Magpie 入口（设置页的单个开关）。与 `magpieMode` 是两件事：这个只决定
   * 列不列出 Magpie 页，`magpieMode` 才决定后端用谁做模型后端。
   *
   * 默认 `false`，并且是客户端 `readMagpieEntry()` 的唯一判据 —— 设置镜像里没有这个
   * 键就等于「没开」。`asVolatile` 让卡片改完立刻生效，不用重启宿主。
   */
  magpieEntry: asVolatile(
    z.boolean().default(false)
      .description('List the Magpie pages in the shell (off by default; this only shows or hides entries and never changes the Magpie backend mode)'),
  ),
  magpieControlUrl: asVolatile(
    z.string().default('http://127.0.0.1:3477')
      .description('XDPool Bridge control URL for Magpie mode'),
  ),
  magpieProviderMode: asVolatile(
    z.union(['auto', 'own', 'reuse']).default('auto')
      .description('Reuse an existing Magpie provider (auto), always register our xdpool-magpie-* groups (own), or require an existing one (reuse)'),
  ),
})
/** Everything the CLI needs from a live plugin instance. */
export interface WorkBuddyPoolApi {
  pool: WorkBuddyAccountPool
  /** One catalog per region, matching the two registered providers. */
  catalogs: Readonly<Record<WorkBuddyRegion, WorkBuddyCatalog>>
  client: WorkBuddyUpstreamClient
  shim: WorkBuddyShim
  adapter: WorkBuddyAdapter | undefined
  rescan(): Promise<number>
  status(includeCredits?: boolean): Promise<Awaited<ReturnType<typeof buildStatus>>>
  resetCooldowns(): void
  /** Daily-points automation; assembled with the core, inert until started. */
  scheduler: WorkBuddyScheduler
}
/** Live API, published for the CLI. */
let api: WorkBuddyPoolApi | undefined
/** The live API, or undefined when the plugin has not applied yet. */
export function currentApi(): WorkBuddyPoolApi | undefined {
  return api
}
/** Test seam: install an API instance without booting cordis. */
export function setApi(next: WorkBuddyPoolApi | undefined): void {
  api = next
}
/** Assemble the runtime objects without registering anything. */
/**
 * Assemble the runtime objects without registering anything.
 *
 * One catalog per region, mirroring the two shims: the CN and global gateways
 * do not advertise the same roster, and a shared catalog meant the picker showed
 * whichever list happened to be fetched first (always the CN one, since the
 * seeding step read `accounts[0]`).
 */
export function createCore(logger?: { warn(...args: unknown[]): void; info?(...args: unknown[]): void }) {
  const client = new WorkBuddyUpstreamClient()
  // `persistent: true` is the production behaviour: without it the pool's
  // account list is pure memory, and because the desktop app keeps only the
  // CURRENT sign-in's credential file on disk, every account gathered by
  // switching sign-ins evaporated on restart. The store seeds `scan()` from
  // `~/.dsh/.xdpool/accounts.json` and writes the merged list back.
  // The sticky bindings are written beside the plugin's other state so
  // "one account per conversation" survives a restart instead of being a promise
  // that ends at the process boundary.
  const pool = new WorkBuddyAccountPool({
    ...logger === undefined ? {} : { logger },
    client,
    persistent: true,
    affinityPath: join(pluginDataDir(), 'sticky-affinity.json'),
    // Mirror the last known balances so the credit-reserve floor survives a
    // restart. Without it every start begins with an empty `creditBalances`,
    // and `available()` deliberately lets an account with no reading through —
    // so the first request after a restart can spend past a floor the user set
    // (observed 2026-10-30: a 20,000 floor account with 2,869 left was drained).
    creditBalancePath: join(pluginDataDir(), 'credit-balances.json'),
  })
  const catalogs = {
    cn: new WorkBuddyCatalog('cn'),
    global: new WorkBuddyCatalog('global'),
  } as const
  // The scheduler is assembled here but stays inert until `start()`: the CLI and
  // the tests both build a core without wanting background traffic.
  const scheduler = new WorkBuddyScheduler(pool, client, { ...logger === undefined ? {} : { logger } })
  return { pool, catalogs, client, scheduler }
}
/**
 * Log a warning when the plugin and the host resolve different pi-ai
 * generations.
 *
 * Never throws and never blocks startup: the check is a filesystem lookup, and
 * a plugin that refused to load because of a version guess would be worse than
 * one that merely warns. The two directories are THIS plugin's install root and
 * the host's own module directory, so the two resolutions walk different trees —
 * resolving from one place only would compare a copy with itself and always
 * agree.
 */
function warnOnPiAiGenerationMismatch(ctx: Context): void {
  try {
    const check = checkPiAiGeneration(PLUGIN_ROOT, HOST_MODULE_ROOT)
    const message = piAiMismatchMessage(check)
    if (message !== undefined) ctx.logger.warn(message)
    /**
     * issue #208：`unknown` 曾经和「对齐」在日志上完全一样，用户撞上代际错配时
     * 没有任何线索。现在至少留一行，说明是「读不到某一侧」还是「两侧对齐」。
     * 这一行不是警告 —— 单侧可见（比如宿主把 pi-ai 打进 bundle）是合法安装。
     */
    if (check.kind === 'unknown') {
      recordStartupNote('pi-ai generation: unknown (one or both resolutions unavailable)')
    } else if (check.kind === 'aligned') {
      recordStartupNote(`pi-ai generation: aligned at ${check.generation}`)
    }
  } catch (error: unknown) {
    // A generation check that breaks startup would be a worse bug than the
    // mismatch it looks for — but leave a note so silence is not mistaken for health.
    recordStartupNote(`pi-ai generation check skipped: ${describeError(error)}`)
  }
}
/**
 * Late-bound switch for the 免密 lane, set once the catalog exists.
 *
 * `applyConfigFromSource` is defined before the catalog is built and can be
 * called at any point after, so it cannot close over the object directly without
 * a declaration-order dance. A one-line indirection states the ordering instead
 * of leaving it to be inferred: before the catalog exists this is a no-op, and
 * the catalog applies the current value itself the moment it is built.
 */
let freeLaneSwitch: (enabled: boolean) => void = () => {}
/**
 * Start the loopback endpoint, register the `xdpool` provider, and
 * discover accounts. The provider registers only after `shim.ready` resolves,
 * because its models read the shim origin at construction time.
 */
export function apply(ctx: Context, config: Config = {}): void {
  installSafeFetch()
  /*
   * Volatile settings fields arrive as `{ get(): T }` on newer hosts. The
   * branch below runs before `current()` exists, so peel the references here;
   * otherwise a saved `magpieMode: true` would read as an object and silently
   * boot the Local lane instead.
   */
  const earlyConfig = unwrapVolatileDeep(config)
  const rootFiber = ctx.fiber
  // Root-level bridge core: survives Local↔Magpie lane switches and is mounted in BOTH lanes.
  const bridgeCore = createBridgeCoreController({
    getControlUrl: () => unwrapVolatileDeep(config).magpieControlUrl,
    logger: ctx.logger,
  })
  const controller = createModeController({
    initialMode: earlyConfig.magpieMode === true ? 'magpie' : 'local',
    getControlUrl: () => unwrapVolatileDeep(config).magpieControlUrl,
    mountLane: (mode) => {
      if (mode === 'magpie') {
        // R3e：目录就绪前不把切换报告为成功；失败或异常都算未就绪。
        let resolveReady: (ready: boolean) => void = () => {}
        const ready = new Promise<boolean>(resolve => { resolveReady = resolve })
        const handle = ctx.plugin((childCtx) => {
          void applyMagpieMode(childCtx, {
            ...unwrapVolatileDeep(config),
            magpieMode: true,
            onModelLaneState: (info) => bridgeCore.setModelLaneState(info),
          }).then(
            resolveReady,
            (error: unknown) => {
              childCtx.logger.warn(`dsh-xdpool: Magpie 模式异常退出：${error instanceof Error ? error.message : String(error)}`)
              resolveReady(false)
            },
          )
        })
        return { dispose: () => { handle.dispose() }, ready }
      }
      return ctx.plugin((childCtx) => {
        applyLocalLane(childCtx, config, rootFiber)
      })
    },
    onModeChanged: (mode) => {
      ctx.logger.info(`dsh-xdpool: 运行模式已切换为 ${mode === 'magpie' ? 'Magpie 模式' : 'Local 模式'}`)
    },
  })
  controller.start()
  ctx.effect(() => () => { controller.dispose() })
  // R7a：模式路由的注册与释放由 mode-controller 模块自己负责，这里只接线。
  registerModeRoute(ctx, controller)
  // Bridge connection/pairing/read-only snapshot routes live on ROOT ctx, independent of model lanes.
  registerBridgeCoreRoutes(ctx, bridgeCore)
  // P4 one-way `local -> Magpie` handoff: root-scoped thin route, only active while runMode === 'local'.
  // Restore persisted freeze table synchronously at boot so routing/refresh skip frozen accounts
  // immediately even before the async machine loadStatus() journal cache settles.
  restoreHandoffFrozenRegistrySync(pluginDataDir())
  const handoffMachine = createMigrationHandoff({
    dataDir: pluginDataDir(),
    getRunMode: () => controller.status().mode,
    getControlUrl: () => bridgeCore.controlUrl,
    bridge: createBridgeHandoffPort({
      openImportSession: () => bridgeCore.client().openImportSession(),
      importAccounts: (importToken, accounts) => bridgeCore.client().importAccounts(importToken, accounts),
      health: () => bridgeCore.client().health(),
      snapshot: () => bridgeCore.client().snapshot(),
    }, () => bridgeCore.paired),
    local: createRegistryLocalStatePort({
      onRemoveFromPool: async (sourceAccountId) => {
        if (!isHandoffFrozenAccount(sourceAccountId)) return
        await handoffLocalRemovalSlot.current?.(sourceAccountId)
      },
    }),
    fs: createNodeHandoffFs(),
  })
  registerMigrationHandoffRoute(ctx, { machine: handoffMachine, getRunMode: () => controller.status().mode })
  void handoffMachine.loadStatus().catch((error: unknown) => {
    ctx.logger.warn(`dsh-xdpool: 恢复迁出冻结 journal 失败：${error instanceof Error ? error.message : String(error)}`)
  })
}

function applyLocalLane(ctx: Context, config: Config, rootFiber: Context['fiber']): void {
  // A fresh mount must not call the previous mount's disposed handles.
  ownAdapterRefresherSlot.current = undefined
  handoffLocalRemovalSlot.current = undefined
  const core = createCore(ctx.logger)
  // Cross-generation guard, checked ONCE at load.
  //
  // Two copies of @earendil-works/pi-ai on one call chain — the plugin's and the
  // host adapter's — throw a TypeError at the adapter seam, which the host
  // reports as a non-retryable PI_AI_ERROR: every turn fails with no content and
  // no useful error. A package.json range cannot prevent it (the old peer range
  // excluded the host generation entirely, making the mix a valid install), so
  // the resolved reality is compared here instead. Warn only: the plugin still
  // runs, because a mismatch may be benign and a hard failure on a guess would
  // be worse.
  warnOnPiAiGenerationMismatch(ctx)
  // Adopt state written under the plugin's pre-rename directory, BEFORE anything
  // reads it.
  //
  // This has to happen first, and synchronously: the ignore list, the preferred
  // account and the aggregate API keys are all read out of the data directory a
  // few lines below, so an adoption that ran later would leave this boot running
  // against an empty directory and the user would see their keys as "gone" until
  // the next restart. Copying (not moving) keeps the old directory intact for a
  // rollback or a side-by-side install; see `src/migrate.ts`.
  //
  // Best-effort by construction: `adoptLegacyDataDir` never throws, because a
  // failed adoption must not stop the plugin from starting.
  const migration = adoptLegacyDataDir()
  if (migration.adopted) {
    recordStartupNote(
      `adopted pre-rename state from ${migration.from ?? '(unknown)'} -> ${migration.to} `
      + `(${migration.files.length} file(s): ${migration.files.join(', ')})`,
    )
  } else if (migration.skipped === 'failed') {
    recordStartupNote(`could not adopt pre-rename state into ${migration.to}; continuing with current data`)
  }
  // 2.7.x 老数据的兼容迁移（src/compat-migrate.ts）：目前是把豆包的单会话文件落盘成多账号
  // 格式，旧文件原样保留。异步、尽力而为、永不抛错 —— 读豆包账号的一侧本来就会合并旧文件，
  // 所以这一步晚几毫秒完成也不会让任何账号「暂时消失」。
  void runCompatMigrations().then(
    notes => { for (const note of notes) recordStartupNote(note) },
    () => { /* runCompatMigrations never rejects; this is belt and braces */ },
  )
  // The permanent ignore list, read ONCE here (synchronously) and kept live.
  //
  // Loaded at apply time rather than on the first scan because `apply()` is
  // synchronous and a later async load could resolve after accounts were already
  // discovered — an ignored account would then sit in the pool until the next
  // scan. A few hundred bytes of blocking read at startup removes that window
  // entirely.
  const ignoredPath = ignoredIdsPath()
  let ignoredAccounts = readIgnoredAccountsSync(ignoredPath)
  // 传整行，不只传 id：`purgedAt` 是「凭据已清掉」的墓碑，落成普通忽略会让
  // `accountsToPersist()` 把该账号的旧行又写回 `accounts.json`（#366 / fec3faa）。
  core.pool.applyIgnored(ignoredAccounts)
  /** Re-read the ignore file and push it into the pool. */
  const refreshIgnored = (): void => {
    ignoredAccounts = readIgnoredAccountsSync(ignoredPath)
    core.pool.applyIgnored(ignoredAccounts)
  }
  // Post-grace handoff sweep removes ONLY frozen handed-off accounts from the local pool
  // (never a non-frozen id); writes purged tombstone + refreshes pool ignore view.
  const handoffRemoveLocal = async (sourceAccountId: string): Promise<void> => {
    if (!isHandoffFrozenAccount(sourceAccountId)) return
    const known = core.pool.list().find(account => account.id === sourceAccountId)
    await purgeAccountLocally(core.pool, sourceAccountId, {
      ignoredPath,
      ...(known === undefined ? {} : { label: known.label, region: regionOf(known.credential.domain) }),
    })
    refreshIgnored()
  }
  handoffLocalRemovalSlot.current = handoffRemoveLocal
  ctx.effect(() => () => {
    if (handoffLocalRemovalSlot.current === handoffRemoveLocal) handoffLocalRemovalSlot.current = undefined
  })
  // The pinned account, read the same way and for the same reason.
  //
  // A stale pin is harmless by construction — `acquire()` falls back to the
  // distribution strategy whenever the pinned account fails a gate — so this
  // cannot pin an account that no longer exists. It just must be read
  // synchronously, or the first request of the process would be served by
  // whichever account the strategy picked rather than the one the user chose.
  const preferredPath = preferredIdPath()
  const applyPreferred = (accountId: string | undefined): void => {
    core.pool.prefer(accountId)
  }
  applyPreferred(readPreferredIdSync(preferredPath))
  /**
   * Fetch and install the model catalog for both regions.
   *
   * Each region is isolated AND independently retried: they are separate
   * gateways on separate hosts, so one being unreachable must not degrade the
   * other. The failure this exists for is a startup network hiccup — several
   * components reporting `fetch failed` inside the same second, with the next
   * request succeeding 0.7s later — which used to cost the user their model
   * list for the whole session, with no way back short of a DSH restart.
   *
   * Returns what each region ended up with, so the card can confirm a manual
   * refresh actually changed something.
   */
  const seedCatalog = async (): Promise<{
    regions: Record<WorkBuddyRegion, { source: 'live' | 'fallback'; models: number; error?: string }>
  }> => {
    await core.pool.scan()
    return await seedCatalogsWithFailover({
      candidates: region => core.pool.catalogSeedCandidates(region),
      fetchModels: credential => core.client.fetchModels(credential),
      catalogs: core.catalogs,
      onInfo: message => ctx.logger.info?.(message),
      onWarn: (message, error) => ctx.logger.warn(message, error),
    })
  }
  /**
   * Invalidate the provider snapshot so the picker re-reads the catalog.
   *
   * Seeded with a no-op and reassigned once the adapters exist. The settings
   * section calls its `onChange` hook SYNCHRONOUSLY from `installSection`,
   * before registration has run, so a plain `let builtAdapter` declared later
   * would be read from its temporal dead zone ("Cannot access `builtAdapter`
   * before initialization") and abort the whole apply — which in turn leaves the
   * providers undeclared and the settings page unable to render them.
   */
  /** The domestic adapter, published for the CLI after registration. */
  let builtAdapter: WorkBuddyAdapter | undefined
  let invalidateCatalog = (): void => {}
  /**
   * 把逐模型的视觉开关送到 channel-pack 的判定层（见 `syncTraeVisionEnv`）。
   *
   * 与 `invalidateCatalog` 同一个理由：`applyConfigFromSource` 定义在它们之前，
   * 必须在真正装配好之后才可能调到，所以先放一个空实现占位，晚些再赋值。
   */
  let publishImageOverrides = (): void => {}
  // Effective config: the plugin config, then the settings-scope value once
  // the XD Pool settings section joins (so edits made on the card's
  // Models settings page stay authoritative). A dedicated section is also what
  // tells the Host to mount the plugin's client card under Plugin config.
  /**
   * The effective config with every live volatile reference peeled.
   *
   * On 0.1.7 a field marked volatile is handed to the plugin as `{get(): T}` so
   * a settings edit is observed without a remount, and the loader keeps the
   * reference live. Every read below therefore goes through this view: a raw
   * reference compared against a string reports the field as unset, which is
   * how a saved reserve would read back as "0" while the file holds the value.
   * On 0.1.5 there is nothing to peel and this is the identity.
   */
  let rawCurrent: () => Config = () => config
  const current = (): Config => unwrapVolatileDeep(rawCurrent())
  /**
   * The automation block the scheduler is RUNNING, as canonical JSON.
   *
   * Written by every `applyConfigFromSource` and compared against the saved
   * document by the reconciliation loop below: a settings write that never
   * announces itself would otherwise leave the scheduler running the old
   * schedule — and the card reading "off" for a switch the user just turned on.
   */
  let appliedAutomationJson = ''
  const sectionHooks = {
    setSource(source: () => Config) { rawCurrent = source },
    onChange() { applyConfigFromSource() },
  }
  const applyConfigFromSource = (): void => {    const { authFile, cooldownMs, distribution, disabledAccountIds, creditReserves, enabledModelIds, imageModelIds, imageOffModelIds, contextBudgets, modelSelectionCn, modelSelectionGlobal, automation, freeLane: freeLaneEnabled } = current()
    // The 免密 lane's switch, applied here with everything else so a save takes
    // effect without a restart. Absent reads as OFF: the lane is a shared
    // third-party endpoint with no key of the user's own, and it used to appear
    // in the picker before anyone asked for it (the "关不掉" report).
    //
    // Read through a module-scope holder rather than the local `freeCatalog`:
    // this closure is defined before that catalog exists (it is built with the
    // shims further down), and the holder makes the ordering explicit instead of
    // relying on the call never happening early.
    freeLaneSwitch(freeLaneEnabled === true)
    core.pool.applyConfig({
      ...authFile === undefined
        ? {}
        : { authDirs: [dirname(authFile)] },
      ...cooldownMs === undefined ? {} : { cooldownMs },
      // Absent reads as priority, so an install that never opened the card
      // drains one account at a time rather than splitting the spend.
      distribution: distribution ?? 'priority',
      ...disabledAccountIds === undefined ? {} : { disabledAccountIds },
      // Reserves travel with every other pool option, so a save on the card is
      // in force without a host restart.
      ...creditReserves === undefined ? {} : { creditReserves },
      // How long a spent account rests also shapes the automation: the task pass
      // skips a cooling account, so a short window means fewer accounts are
      // excluded when a job runs.
      ...automation?.exhaustCooldownMs === undefined ? {} : { exhaustCooldownMs: automation.exhaustCooldownMs },
    })
    // 渠道 pack 的「跟随全局」也必须随设置热更新；只写 WorkBuddy 池会让 pack 继续用旧默认值。
    publishChannelUsage(distribution ?? 'priority')
    // The model selection travels the same settings path as the pool options:
    // the card writes it through the settings section and each catalog filters
    // its own picker from it. Invalidating the adapter here is what makes a save
    // take effect without a host restart.
    //
    // Every region reads its OWN key. A region that has never been saved falls
    // back to the legacy flat keys, so an upgrade keeps the list the user was
    // already using instead of resetting one side to "everything".
    const legacySelection = legacyModelSelection({
      ...enabledModelIds === undefined ? {} : { enabledModelIds },
      ...imageModelIds === undefined ? {} : { imageModelIds },
      ...imageOffModelIds === undefined ? {} : { imageOffModelIds },
      ...contextBudgets === undefined ? {} : { contextBudgets },
    })
    // When NEITHER the region key NOR the legacy keys name anything, keep the
    // selection already in force instead of applying an empty one.
    //
    // An absent `enabledModelIds` means "all enabled", which is right for a
    // fresh install but catastrophic as a fallback: a region key that goes
    // missing (hand-edited config, a profile or entry id that changed, a
    // marketplace install) used to fall back to `{}` and thereby WIDEN the
    // user's curated few models to the entire catalog. Losing a selection must
    // degrade to "unchanged", never to "everything".
    const fallbackSelection = (region: 'cn' | 'global') => {
      /**
       * An empty legacy value counts as absent, and `legacySelection` above already dropped
       * them, so a key that is present here is one the user really set.
       *
       * The keys may also be present but empty in the stored document: a host that
       * initialises `enabledModelIds: []` before the picker is first used (DSH 0.2.2-rc.1
       * does) makes "the key exists" a very different statement from "the user chose models".
       * Reading `[]` as a real selection narrowed the catalog to zero models — the `has no
       * configured model "<id>"` report in issue #122 — and the same reading of an empty
       * `imageModelIds` silently published every model as text-only.
       */
      const legacyEmpty = legacySelection.enabledModelIds === undefined
        && legacySelection.imageModelIds === undefined
        && legacySelection.imageOffModelIds === undefined
        && legacySelection.contextBudgets === undefined
      return legacyEmpty ? core.catalogs[region].currentSelection() : legacySelection
    }
    /*
     * Normalised on the way in: an empty image list is "no opinion", not "turn
     * every model's images off". The card writes that array unconditionally, so
     * without this one ordinary save from a region whose switch was never
     * touched made the whole region text-only — see `normalizeModelSelection`.
     */
    core.catalogs.cn.applySelection(normalizeModelSelection(modelSelectionCn ?? fallbackSelection('cn')))
    core.catalogs.global.applySelection(normalizeModelSelection(modelSelectionGlobal ?? fallbackSelection('global')))
    // Publish the same allow-lists where the vendored pack can read them (#121).
    //
    // The card's selection and the pack's `disabledModels` were two switches that
    // never talked: the pool's own catalog honoured `modelSelectionCn`, while the
    // HOST's model picker rendered whatever `listModels()` returned — and for
    // `buddy`/`workbuddy` that was always everything, because those two lanes are
    // exempt from the startup silence pass that fills `disabledModels` for the
    // other eleven channels. A user who ticked one model and saved saw all sixteen
    // in the picker.
    //
    // The bridge lives here because this is the one place both documents are
    // already resolved: publishing after `applySelection` means the pack sees
    // exactly what the gateway serves.
    //
    // `undefined` is passed through on purpose — it means "no restriction", and
    // collapsing it to `[]` would blank the picker for anyone who never touched
    // the card.
    applyLaneSelection(laneSelectionFrom(
      core.catalogs.cn.currentSelection().enabledModelIds,
      core.catalogs.global.currentSelection().enabledModelIds,
    ))
    /*
     * 逐模型的视觉开关：两条 pool lane 由上面的 `applySelection` 已经生效
     * （`catalog.visible()` 现读），其余渠道要经过这里才到得了 pack。
     */
    publishImageOverrides()
    // The automation reads the same settings document, so a save on the card
    // re-arms it without a host restart. An absent block means off, which is why
    // this passes `enabled: false` explicitly rather than leaving it undefined.
    core.scheduler.applyConfig(automationOptions(automation))
    /*
     * 记住这一次「已经应用到调度器」的自动化配置。
     *
     * 有的宿主不会因为配置表单的写入而重新发布 volatile 视图，`onChange` /
     * `loader/volatile-update` 都不来；那样文档里已经是「开」，调度器却还停在
     * 「关」，卡片读状态就永远是关。下面那个 10 秒兜底循环拿这个快照和文档比对，
     * 不一致就再应用一次 —— 这正是模型选择早就有的兜底，自动化一直没有。
     */
    appliedAutomationJson = canonicalJson(automationOptions(automation))
    /**
     * And finally: tell the HOST that the model list just changed.
     *
     * `applySelection` above only swaps the selection inside OUR catalogue. The
     * host's picker renders whatever its own cached provider snapshot holds, and
     * that cache is keyed by the identity of the `profiles` map (see
     * `adapter.ts/ makeProvider`). Nothing in this function rebuilds it, so a
     * save that narrowed the list left the picker showing the old one — the
     * user unticks a model, presses save, the settings file is correct, and the
     * model is still in the picker until DSH restarts or they press "refetch
     * models". That is the report this line fixes.
     *
     * It is a no-op during the very first apply (the real implementation is
     * assigned further down, once the adapters exist), which is why it is safe
     * to call unconditionally here.
     */
    invalidateCatalog()
  }
  // ---------------------------------------------------------------------
  // Settings registration, on whichever host line is running.
  //
  // The two lines do not share a settings API:
  //
  //   0.1.5  SettingsProvider.installSection(owner, ns, schema, entry, hooks)
  //          registers a NAMESPACE the plugin picks, and pushes changes back
  //          through the `hooks.onChange` callback.
  //   0.1.7  SettingsForms.configure({auto}, owner) registers the plugin
  //          INSTANCE and lets the host derive the form from the entry id;
  //          there is no `installSection` at all, and edits are announced as
  //          `loader/volatile-update` on the fiber context.
  //
  // Calling the wrong one unconditionally is what took the whole plugin down:
  // `ctx.settings.installSection(...)` on 0.1.7 throws "is not a function" from
  // inside `apply`, which cordis reports as a failed entry rather than a
  // degraded card. So the branch below is capability-probed, never assumed.
  //
  // `settings` is declared in this plugin top-level `inject`, so the service is
  // available synchronously here. Declaring it is also what keeps the host from
  // rendering this namespace with no settings view and reading `undefined`
  // while it builds the provider list (the "Cannot read properties of
  // undefined (reading get)" failure).
  // ---------------------------------------------------------------------
  const settingsService = ctx.settings as unknown as {
    installSection?: (
      owner: Context,
      ns: SettingsNamespace,
      schema: typeof Config,
      entry: Config,
      hooks: typeof sectionHooks,
    ) => void
    /**
     * 0.1.7 presentation policy for this plugin instance. `auto: true` lets the
     * host derive the form from the entry schema; the returned disposer must be
     * registered with this plugin effects or the policy outlives disposal.
     */
    configure?: (presentation: { auto?: boolean }, owner?: unknown) => () => void
    /**
     * Write paths. This service exposes NAMESPACE-scoped writers, not a bare
     * `set(key, value)`:
     *
     *   update(ns, patch)   merge a plain-object patch into the user section
     *   replace(ns, sect)   replace the user section wholesale
     *   mutate(ns, ops)     path-addressed edits
     *
     * Calling a non-existent `set` is what produced
     * "settings service unavailable; creditReserves was not saved" for every
     * save, on a machine where the service was present the whole time.
     */
    update?: (ns: SettingsNamespace, patch: Record<string, unknown>, expectedRevision?: unknown) => Promise<void> | void
  }
  if (typeof settingsService.installSection === 'function') {
    // 0.1.5: hand over the namespace and let the provider own the document.
    //
    // The config goes through `unwrapVolatileDeep` first: a volatile field is a
    // live `{get(): T}` reference on the lines that support the marker, and the
    // provider validates and structuredClones the whole object — a surviving
    // reference fails validation with a message naming the field but not the
    // cause, the namespace never registers, and the card silently disappears.
    // (On 0.1.5 the marker is a no-op, so this is the identity there.)
    settingsService.installSection(
      ctx,
      XDPOOL_SETTINGS_NS,
      Config,
      unwrapVolatileDeep(config),
      sectionHooks,
    )
  }
  if (typeof settingsService.configure === 'function') {
    // 0.1.7: the host derives the form from this entry and persists edits to
    // the profile patch itself. Registering the policy through `ctx.effect`
    // keeps the disposer wired to this plugin lifetime.
    ctx.effect(() => settingsService.configure?.({ auto: true }, rootFiber) ?? (() => {}))
  }
  if (typeof settingsService.installSection !== 'function' && typeof settingsService.configure !== 'function') {
    ctx.logger.warn?.('dsh-xdpool: settings service exposes neither installSection nor configure; the card will not mount')
  }
  // On 0.1.7 a saved edit lands in the profile patch and is announced as
  // `loader/volatile-update`; the loader then hands the plugin a fresh live
  // reference. Re-applying here is what makes a save on the card take effect
  // without a host restart. The event does not exist on 0.1.5, which pushes
  // changes through `hooks.onChange` instead — so on that line this listener
  // simply never fires.
  ;(ctx as unknown as { on(name: string, listener: () => void): unknown })
    .on('loader/volatile-update', () => { applyConfigFromSource() })
  // Apply the SAVED configuration once at startup, not only when it changes.
  //
  // On 0.1.7 `configure({auto})` registers the presentation policy and nothing
  // else: it reads no value and applies no value, and edits are announced as
  // `loader/volatile-update` (a listener, so it does not fire at boot). The
  // 0.1.5 line pushed the initial document through `installSection` →
  // `hooks.onChange`, which is why this only ever broke on the newer line.
  //
  // Without this call the pool, BOTH catalogs and the scheduler stay at their
  // constructor defaults until the user touches the card, so every restart
  // silently reverts the distribution, the automation switch and the model
  // selection even though the settings file still holds them. The read path was
  // never broken — `current()` resolves the loader's config — which is exactly
  // why the symptom looked like "the values are saved but ignored".
  applyConfigFromSource()
  // Written before anything below can throw, so the trace distinguishes "the
  // plugin never got as far as registering" from "registration was reached and
  // rejected" — the two look identical from the outside (a card with no models).
  recordStartupNote(
    `apply entered host=${typeof ctx.llm?.registerAdapter} settings=${typeof settingsService.installSection}/${typeof settingsService.configure}`,
  )
  /**
   * Write one key of the plugin's own settings section. Only ever called with
   * the three model-selection keys, so the settings file cannot be steered from
   * the browser; the catalog re-reads through `onChange` either way.
   */
  /**
   * Persist one settings key, then VERIFY it landed.
   *
   * The settings service resolves `set()` even when the write did not stick, so a
   * fire-and-forget call reports success while the file keeps the old value — and
   * the card then shows a value that silently reverts on the next read. That is
   * exactly the "I typed a reserve, reopened, and it still says 0" report: the
   * write was reported as saved but never reached the document. Every write now
   * awaits the setter and re-reads the document; a mismatch throws so the caller
   * surfaces a real error instead of claiming success.
   *
   * `expected` is what the caller believes it just wrote. Comparison goes through
   * a JSON round-trip so key order cannot cause a false mismatch.
   */
/**
 * Deep equality that ignores key order, used to verify a settings write.
 *
 * `JSON.stringify` is key-order sensitive, so comparing two equal objects whose
 * keys were inserted in a different order would report a false "not persisted"
 * failure — and a false failure on a write that DID land is as harmful as a
 * false success: it sends the user chasing a bug that is not there.
 */
function stableJsonEqual(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right)
}
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value)
}
  /**
   * The namespace `settings.update` expects on the running line.
   *
   * 0.1.5 resolves writers by the NAMESPACE the plugin registered through
   * `installSection`, so the plugin picks it. 0.1.7 resolves them by the HOST
   * PLUGIN ENTRY ID instead (`configEditor.entries().find(row => row.options.id
   * === ns)`), and the profile patch chooses that id — the live Desktop host
   * mounts this plugin as `llm-xdpool`, but a marketplace install can
   * wrap it (`mkt-...`) or mount it through an `include` row. Asking the fiber
   * for its own entry id is therefore the only correct answer there; guessing
   * our own namespace makes every save throw `No configurable plugin entry`.
   */
  const settingsWriteNs: SettingsNamespace = typeof settingsService.installSection === 'function'
    ? XDPOOL_SETTINGS_NS
    : (() => {
        try {
          const entryId = (ctx.fiber as unknown as { entry?: { options?: { id?: string } } })?.entry?.options?.id
          return (entryId === undefined || entryId === '' ? XDPOOL_SETTINGS_NS : entryId) as SettingsNamespace
        } catch {
          // No fiber entry (a programmatic probe): fall back to the declared id.
          return XDPOOL_SETTINGS_NS
        }
      })()
  // [xdpool-patch] workbuddy lane model switches (host side) — see setSetting read-back and lanes
  const setSetting = async (key: string, value: unknown, expected?: unknown): Promise<void> => {
    if (value === undefined) return
    const update = settingsService?.update
    if (update === undefined) {
      throw new Error(`settings service has no update(); ${key} was not saved`)
    }
    // The service writes PER NAMESPACE (or per entry id on 0.1.7), so the key
    // becomes a one-field patch. Await it: a rejection must reach the caller
    // instead of only the log.
    await update.call(settingsService, settingsWriteNs, { [key]: value })
    // A resolved write is NOT proof the document changed — the provider can
    // accept and drop. Re-read and compare; mismatching is a real failure and
    // must surface, because a silently-reverting value is worse than an error.
    if (expected !== undefined) {
      /**
       * Read-back verification, bounded in TIME rather than in one shot.
       *
       * update() resolves when the write is ACCEPTED, not when the live view this
       * module reads through (sectionHooks.setSource -> rawCurrent) has been
       * republished. On 0.1.7 that republication is asynchronous, so a single
       * immediate read compared the OLD document against the NEW value and threw
       * "was not persisted" for writes that had in fact landed: the settings file
       * already held the new selection while the card reverted its switch and
       * showed an error, and the region model list looked unreachable.
       *
       * Polling keeps the check honest — a value that genuinely never lands still
       * throws once the window closes — while giving the settings service the few
       * ticks it needs. The window is short because the card awaits this call.
       */
      let landed = stableJsonEqual((current() as Record<string, unknown>)[key], expected)
      for (let attempt = 0; landed !== true && attempt < 20; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25))
        landed = stableJsonEqual((current() as Record<string, unknown>)[key], expected)
      }
      if (!landed) {
        throw new Error(`settings field "${key}" was not persisted`)
      }
    }
  }
  /**
   * `trae` 在 channel-pack 里的渠道 id。
   *
   * 写死一个字符串而不是从名册里查：这里要做的事情是「把插件设置里的视觉
   * 开关送到 pack 的判定函数里」，而那个函数只认模型 id，不认名册。
   */
  const TRAE_CHANNEL_ID = 'trae'
  /**
   * The card's per-model image switch, in the shape the adapters consume.
   *
   * `undefined` when this channel has no opinion at all, which is the common
   * case and must not be confused with "explicitly empty": every adapter reads
   * the missing answer as "follow the vendor", and returning `{on:[],off:[]}`
   * would be the same answer spelled more expensively.
   */
  const imageOverrideForProvider = (providerId: string): ImageOverride | undefined => {
    const config = current()
    const on = config.channelImageOn?.[providerId]
    const off = config.channelImageOff?.[providerId]
    if ((on === undefined || on.length === 0) && (off === undefined || off.length === 0)) return undefined
    return { on: on ?? [], off: off ?? [] }
  }
  /**
   * Publish Trae's image switch where the channel pack can read it.
   *
   * WHY AN ENVIRONMENT VARIABLE, OF ALL THINGS
   *
   * Trae's models are served by the vendored `channel-pack` bundle, and that
   * bundle decides the HOST'S ATTACHMENT GATE itself: `inputModalitiesFor()`
   * answers `['text']` and an image is then rejected at ingest, before any
   * request exists. The plugin cannot reach that object — a `LlmAdapter` is not
   * an extension point — so the only channels between the two are the ones the
   * pack already consults: `process.env`, which is one process and therefore
   * one shared value, and its own settings file, which it does not expose.
   *
   * `DSH_XDPOOL_TRAE_VISION_ON` / `_OFF` are the two names the `[xdpool-local]`
   * patch in `vendor/channel-pack/pack.js` reads. They are deliberately NOT the
   * operator's `DSH_TRAE_VISION_MODELS` / `DSH_TRAE_TEXT_ONLY`: those keep their
   * precedence over the card (see `tests/model-visibility.test.ts`), and writing
   * a UI value into them would silently overwrite whatever the operator set.
   *
   * Not Trae-specific by accident: the same function would carry any other pack
   * channel the day that bundle learns to read these two names.
   */
  const syncTraeVisionEnv = (): void => {
    const config = current()
    const publish = (name: string, ids: readonly string[] | undefined): void => {
      const list = (ids ?? []).map(id => id.trim()).filter(id => id !== '')
      if (list.length === 0) delete process.env[name]
      else process.env[name] = list.join(',')
    }
    publish('DSH_XDPOOL_TRAE_VISION_ON', config.channelImageOn?.[TRAE_CHANNEL_ID])
    publish('DSH_XDPOOL_TRAE_VISION_OFF', config.channelImageOff?.[TRAE_CHANNEL_ID])
  }
  publishImageOverrides = syncTraeVisionEnv
  // 首帧就要生效：设置在重启前可能已经存过了。
  syncTraeVisionEnv()
  // Persist the automation's daily earnings ledger through the same settings
  // path everything else uses. Without this the ledger lives only in memory, so
  // a host restart mid-day would show nothing for rewards the automation had
  // genuinely collected.
  //
  // The scheduler restores it in its own constructor, which runs before the
  // settings source is installed, so the read here re-primes it: a ledger saved
  // earlier today is folded back in as soon as the document is available.
  core.scheduler.setEarningsPersistence(async (ledger) => {
    await setSetting('automationEarnings', ledger, ledger)
  })
  const storedLedger = current().automationEarnings
  if (storedLedger !== undefined) core.scheduler.applyEarningsLedger(storedLedger)
  // One shim per region. Each carries its own ephemeral port and secret, and
  // each is scoped to its gateway's accounts, so the two providers are fully
  // independent: a failing region cannot take the other one down with it.
  // One recorder for BOTH regions on purpose. The panel answers "how much did
  // I call today", and two recorders would make that total a sum of two
  // unrelated half-tables - a number that looks authoritative and is wrong.
  const usageRecorder = new UsageRecorder()
  /**
   * 会话归属那一本账。
   *
   * 和 `usageRecorder` 一样只建一份、两个 region 的 shim 与渠道车道共用：一个会话
   * 在轮换中换过网关，读者要看到的是「现在是谁」，而不是按地区分成两半的两条记录。
   *
   * 与账本分开的理由见 `session-route.ts`：账本按请求记账且有窗口上限，回答不了
   * 「这个会话现在是谁」，而这个问题正是聊天框旁角标要的。
   */
  const sessionRoutes = new SessionRouteBook()
  // A chain may name a pool model as well as a third-party one, so the catalog
  // is handed the CN roster: without it a chain pointing at `hy3` would drop
  // that member and advertise only the aggregate half. The CN rows are the
  // ones the CN shim can actually serve, which is where chains are answered.
  /**
   * The channel lane, read lazily by the catalog below.
   *
   * The lane is created a few dozen lines further down and needs the catalog's siblings to be
   * built first, so the dependency runs the other way. A getter closes the loop without moving
   * either: the callback only runs when the catalog refreshes, which is after both exist.
   */
  let channelLaneForChains: { rows: () => Promise<readonly { id: string; channel: string; modelId: string; name: string }[]> } | undefined
  const aggregateCatalog = new AggregateCatalog(
    () => readAggregateSettingsSync(),
    () => core.catalogs.cn.current(),
    /**
     * The channel rows a chain member may name — issue #177.
     *
     * Empty until the lane exists, which is only during the first synchronous stretch of
     * `apply`. The first refresh happens after that, and the lane caches its own rows.
     */
    async () => (channelLaneForChains === undefined ? [] : await channelLaneForChains.rows()),
  )
  void aggregateCatalog.refresh()
  // The免密 free lane. It owns its own roster behind its own provider id, so it
  // shares neither the pool's cooldown table nor its usage panel.
  //
  // Constructed with its static fallback already in place: a lane whose first
  // listing has not landed must still answer the picker, because an empty group
  // is the one thing a user reads as "the plugin is broken".
  const freeCatalog = new FreeCatalog()
  // Bind the switch now that the catalog exists. `applyConfigFromSource` runs
  // before this line (the settings source is installed earlier), so the setter
  // is applied once here with whatever the config already said.
  freeLaneSwitch = (enabled: boolean): void => { freeCatalog.setEnabled(enabled) }
  freeLaneSwitch(current().freeLane === true)
  const freeLane = createFreeLaneSource(freeCatalog, ctx.logger, usageRecorder)
  /**
   * The login channels, for the LAN gateway.
   *
   * Reached through `ctx.llm` rather than a socket: the pack registers each
   * channel as a host adapter, so the host is the only thing that knows the
   * credential, the endpoint and the wire dialect.
   *
   * The two pool-owned ids are left out on purpose. `buddy` and `workbuddy` ARE
   * account pools this plugin already serves, so listing them again as channels
   * would offer the same models twice under two routes — and `buddy:` is already
   * the prefix the pool lane's own rows carry.
   */
  /**
   * The llm face the channel lane talks to, with Doubao served from here.
   *
   * `ctx.llm` owns every pack channel; Doubao has no pack adapter, so the two methods the
   * lane needs are answered by this plugin for `doubao` and handed straight through for
   * everything else. Composing rather than replacing keeps the host's registry authoritative
   * for the channels it owns, which is what lets a channel the pack adds later appear without
   * this file being touched.
   */
  /**
   * The Doubao session, held in memory for the requests that read it.
   *
   * A module-scope-like holder rather than a local, because the lane and the routes are
   * registered once and must see the CURRENT session — which changes the moment a sign-in
   * lands. Restoring it from disk is what makes a restart keep the lane working.
   */
  /**
   * The Doubao session.
   *
   * `undefined` until a sign-in lands or the stored one is restored. The lane reads it per
   * call, so a sign-in that happens after startup is visible on the next request without a
   * restart — and a rejection shows the "sign in again" sentence rather than an empty list.
   */
  let doubaoSession: DoubaoSession | undefined

  /** Point every reader at a session: the lane, and the upstream's own holder. */
  const adoptDoubaoSession = (session: DoubaoSession | undefined): void => {
    doubaoSession = session
    setDoubaoSession(session)
  }

  /**
   * Restore the session written by an earlier run.
   *
   * Deliberately at apply time and deliberately not awaited: the plugin must not block its
   * own start on a disk read, and a missing file is the ordinary "not signed in" state rather
   * than a failure. `adoptDoubaoSession` publishes it as soon as it arrives, which is before
   * any request can arrive.
   */
  void readStoredSession().then((stored) => {
    if (stored !== undefined) adoptDoubaoSession(stored)
  })

  const doubaoLlm = createDoubaoLlm({
    session: () => doubaoSession,
  })

  /**
   * Doubao's credit automation.
   *
   * Created beside the lane because both read the same session: a sign-in that lands while the
   * automation is armed must be picked up on the next pass without anything being re-wired.
   */
  const doubaoAutomation = createDoubaoAutomation({
    session: () => doubaoSession,
    logger: ctx.logger,
  })
  /** The ids Doubao's catalogue knows, so `stream` can tell its models from the host's. */
  const doubaoModelIds = new Set(DOUBAO_MODELS.map(model => model.id))
  const hostLlm = ctx.llm as unknown as ChannelLaneLlm
  const channelLlm: ChannelLaneLlm = {
    listModels: async (provider: string) =>
      provider === DOUBAO_LANE_CHANNEL ? doubaoLlm.listModels(provider) : hostLlm.listModels(provider),
    stream: (options: Record<string, unknown>) => (async function* (): AsyncIterable<Record<string, unknown>> {
      // The lane resolves `doubao:<model>` to the bare model id before calling `stream`, so
      // the id alone says which implementation answers: Doubao's catalogue is the only one
      // that knows these keys.
      const modelId = typeof options['model'] === 'string' ? options['model'] : ''
      const isDoubao = doubaoModelIds.has(modelId)
      if (isDoubao) {
        yield* doubaoLlm.stream(options) as AsyncIterable<Record<string, unknown>>
        return
      }
      yield* hostLlm.stream(options)
    })(),
  }
  const channelLane = createChannelLane({
    llm: channelLlm,
    providers: () => REGISTERED_CHANNELS
      .map(channel => channel.id)
      .filter(id => channelListableAsRows(id, POOL_OWNED_CHANNELS)),
    toId: (channel, modelId) => `${channel}:${modelId}`,
    // An OpenAI `image_url` cannot reach a channel model as a URL: the host's
    // typed `ImageBlock` names a durable attachment, so the bytes go to the
    // store first and the block carries the reference it hands back. Same service
    // the pool's own image path uses (`adapter.ts` `resolveAttachments`).
    attachments: () => ctx.get('attachments') as
      | { saveImage: (input: { data: Uint8Array; mediaType: string; name?: string }) => Promise<unknown> }
      | undefined,
    logger: ctx.logger,
  })
  channelLaneForChains = channelLane
  /**
   * The gateway allowlist, re-read per request.
   *
   * `undefined` and `[]` are deliberately NOT collapsed: the first means the
   * user has never opened the picker, and the second means they unticked
   * everything. Reading the stored field directly rather than through
   * `relaySettingsOf` is what preserves that, since the relay's own settings
   * object has no reason to carry a list it never consults.
   */
  /*
    「按账号池启用列表」时不限制（返回 undefined = 全放行账号池启用的模型），
    「自定义」时只放行存下的列表。旧配置没有 modelsMode，按原来的规则走 models。
  */
  const lanModelsOf = (): readonly string[] | undefined => {
    const saved = readAggregateSettingsSync().relay
    return saved?.modelsMode === 'pool' ? undefined : saved?.models
  }
  /**
   * The login channels' models, as the route editor needs them.
   *
   * `channelLane.rows()` already caches per channel (60s TTL) and de-duplicates
   * concurrent requests, so calling it per routing-document request is cheap — but
   * it is ASYNC, and the chain table is built synchronously. Hence this helper: the
   * callers that can await do, and a failed listing degrades to the previous answer
   * rather than emptying the platform list (a channel that cannot be listed right
   * now must not make its models disappear from every chain).
   *
   * The two pool-owned channels are excluded by `channelLane` itself, so the same
   * model cannot appear once as a pool row and again as a channel row.
   */
  let hostRosterCache: readonly HostModelRow[] = []
  /**
   * What the host's own model picker would enforce for one channel's models.
   *
   * The host's `listModels` answer carries id, name, description and input
   * modalities, and its mapper drops the context window on the way out. The
   * window lives one call deeper, on `resolveModelInfo(provider, model)` —
   * where the picker and the compaction planner read it from — so a row that
   * wants to report a capacity needs a second pass over it.
   *
   * Bounded and per-row isolated, the same shape the login card already uses:
   * an adapter answers from its own cache in the common case, a row that cannot
   * be described simply carries no facts, and one undescribable model never
   * holds up the rest.
   */
  const channelFactsOf = async (
    provider: string,
    ids: readonly string[],
  ): Promise<Map<string, { contextWindow?: number, maxTokens?: number, inputModalities?: readonly string[] }>> => {
    const facts = new Map<string, { contextWindow?: number, maxTokens?: number, inputModalities?: readonly string[] }>()
    // Six at a time rather than all at once: some adapters resolve a model by
    // asking their upstream, and a channel publishing thirty models would
    // otherwise open thirty sockets.
    const resolveConcurrency = 6
    let next = 0
    const workers = Array.from({ length: Math.min(resolveConcurrency, ids.length) }, async () => {
      while (next < ids.length) {
        const id = ids[next++]
        // Read the id out first: a shared cursor under
        // `noUncheckedIndexedAccess` is typed as possibly absent even though the bound check proves it.
        if (id === undefined) continue
        try {
          const info = await ctx.llm.resolveModelInfo(provider, id)
          facts.set(id, {
            ...info.context?.contextWindow === undefined ? {} : { contextWindow: info.context.contextWindow },
            ...info.defaultMaxTokens === undefined ? {} : { maxTokens: info.defaultMaxTokens },
            ...info.inputModalities === undefined ? {} : { inputModalities: info.inputModalities },
          })
        } catch (cause: unknown) {
          // An adapter that cannot describe one exact model is the norm for the
          // channels whose catalogue is a bare id list; the row stays usable
          // without the figures.
          void cause
        }
      }
    })
    await Promise.all(workers)
    return facts
  }
  const hostRoster = async (): Promise<readonly HostModelRow[]> => {
    try {
      const rows = await channelLane.rows()
      const previous = hostRosterCache
      // Facts, not just ids. A chain reports its window as the intersection over
      // its members (`buildComboCatalog`), so a channel member carrying no window
      // pins every chain it joins to the default — and that number is not
      // cosmetic: the host sizes a turn's budget against it. The rows are
      // resolved per channel so each adapter is asked about its own models once.
      const byChannel = new Map<string, string[]>()
      for (const row of rows) {
        const ids = byChannel.get(row.channel)
        if (ids === undefined) byChannel.set(row.channel, [row.modelId])
        else ids.push(row.modelId)
      }
      const facts = new Map<string, { contextWindow?: number, maxTokens?: number, inputModalities?: readonly string[] }>()
      for (const [channel, ids] of byChannel) {
        for (const [modelId, fact] of await channelFactsOf(channel, ids)) {
          facts.set(`${channel}:${modelId}`, fact)
        }
      }
      hostRosterCache = rows.map(row => {
        const fact = facts.get(row.id)
        return {
          id: row.id,
          channel: row.channel,
          modelId: row.modelId,
          name: row.name,
          ...fact?.contextWindow === undefined ? {} : { contextWindow: fact.contextWindow },
          ...fact?.maxTokens === undefined ? {} : { maxOutputTokens: fact.maxTokens },
          ...fact?.inputModalities === undefined ? {} : { inputModalities: fact.inputModalities },
        }
      })
      // The catalog's chain rows were built from this roster BEFORE it existed —
      // the catalog is constructed at plugin start and the roster only lands
      // once the host has listed the channels. Rebuilding here is what makes the
      // picker's chain rows agree with the routing page's. Guarded on an actual
      // change: this runs per routing-document request, and a rebuild that
      // republishes identical rows would wake every adapter listener for nothing.
      if (JSON.stringify(previous) !== JSON.stringify(hostRosterCache)) {
        void aggregateCatalog.refresh().catch((error: unknown) => {
          ctx.logger?.warn?.('dsh-xdpool: could not rebuild the routing catalog:', error)
        })
      }
    } catch (error: unknown) {
      // Keep whatever the last successful listing produced. An empty list here
      // would silently drop every channel member from every chain on screen.
      ctx.logger?.warn?.('dsh-xdpool: could not list login-channel models:', error)
    }
    return hostRosterCache
  }
  /**
   * issue #219：把目录构建侧的渠道源接上真正的 hostRoster。
   *
   * 以前 `channelLaneForChains` 只有声明没有赋值，AggregateCatalog 拿到的是一个
   * 永远返回空表的回调 —— 于是链的渠道成员在目录里被剪掉，点开链就 503
   * combo_missing（#177 只修了执行侧 serveComboCompletion，没修这一侧）。
   *
   * 这里复用执行侧同一个 `hostRoster()`（带缓存 + 失败时保留上次成功列表），
   * 保证「选择器看到的」和「真正能调用的」是同一份渠道模型。
   */
  channelLaneForChains = { rows: () => hostRoster() as Promise<readonly { id: string; channel: string; modelId: string; name: string }[]> }
  const shims = {
    cn: createWorkBuddyShim({
      pool: core.pool,
      client: core.client,
      catalog: core.catalogs.cn,
      logger: ctx.logger,
      region: 'cn',
      usageRecorder,
      // The composer chip's readout. Both regions share the one book, so a
      // conversation that rotated from the CN gateway to the international one
      // still reports a single current answer instead of leaving a stale row
      // under the region it used to run on.
      sessionRoutes,
      // The aggregate lane rides on the CN shim and nowhere else: it has no
      // gateway to be scoped to, so mounting it twice would list the same
      // third-party models under two providers the user cannot tell apart.
      aggregate: { catalog: aggregateCatalog, readStore: () => readAggregateSettingsSync() },
      // The free lane rides on the CN shim as well: its model ids carry the
      // lane's own prefix, which is what selects the upstream, so it needs no
      // gateway of its own and no second loopback listener.
      extra: { free: freeLane },
      // The login channels ride on the CN shim too, for the same reason the
      // aggregate and free lanes do: their ids carry their own channel prefix, so
      // the shim selects the upstream from the id and needs no listener of its
      // own. It is also the shim the LAN relay forwards to, which makes this the
      // one place those models become reachable over OpenAI wire.
      channels: channelLane,
      /**
       * The same rows, for chain resolution (#177).
       *
       * `channels` lets a request reach a channel model; `hostRows` lets a CHAIN MEMBER name
       * one. Without the second, a chain of only channel members resolved to zero members and
       * the executor answered `combo_missing` for a chain the routing page showed as valid.
       */
      hostRows: hostRoster,
      // The card's Gateway checkboxes. Enforced only on relay-originated
      // requests, so DSH's own picker is never narrowed by a list meant for
      // other machines.
      lanModels: lanModelsOf,
    }),
    global: createWorkBuddyShim({ pool: core.pool, client: core.client, catalog: core.catalogs.global, logger: ctx.logger, region: 'global', usageRecorder, sessionRoutes }),
  } as const
  const shim = shims.cn
  /** Resolve a region's loopback origin once it has bound a port. */
  const shimInfo = (which: 'cn' | 'global'): { running: boolean; baseUrl?: string } => {
    try {
      const baseUrl = shims[which].baseUrl()
      return { running: true, baseUrl }
    } catch {
      return { running: false }
    }
  }
  let stopped = false
  /**
   * pack 账号池的句柄，供「显式重新登录后解除墓碑」这条链现读。
   *
   * 必须是 getter 而不是快照：`accountPool` 由 pack 在它自己的 `apply` 里
   * `provide`，比路由注册晚（见 {@link adoptChannelPackAccounts} 里那段关于
   * `scoped` 的注释）。读的时候账号池通常已经在了，但注册那一刻未必。
   */
  let packPoolGetter: (() => ReturnType<typeof readPackAccountPool>) | undefined
  /**
   * The LAN relay, mounted on the CN shim only.
   *
   * It is not folded into the shim's own listener on purpose — see
   * `src/relay.ts`: the shim secret is per-process, and handing it to every
   * device on the network would break every client on the next DSH restart.
   * The relay holds that secret and authenticates clients with a key of its own.
   */
  const relay = createPoolRelay({
    shim: shims.cn,
    read: () => relaySettingsOf(readAggregateSettingsSync()),
    logger: ctx.logger,
  })
  /**
   * 模型开关兜底（issue: 开关后选择器没变化）：有些宿主线上 settings volatile
   * 事件不触发，卡片用 settingsScope.set 写完文件后 `applyConfigFromSource`
   * 永远不被调用 —— catalog/host provider 快照停在旧的选择上。
   *
   * 每 10 秒比对一次 settings 里的选择与 catalog 当前选择，不一致就重新应用。
   * 这是兜底而非主路径：HTTP /models/save 与 volatile 事件仍会即时生效。
   * 只在 apply 内建一个 interval，teardown 时清掉。
   */
  const selectionWatch = setInterval(() => {
    if (stopped) return
    try {
      const cfg = current()
      /*
       * 自动化也要兜底：配置表单或任何其它写入者只改文档时，调度器不会自己
       * 重读。快照不同就整体重新应用一次（包含模型选择），卡片读到的状态
       * 因此最多晚一个周期，而不是永远停在旧值。
       */
      if (canonicalJson(automationOptions(cfg.automation)) !== appliedAutomationJson) {
        ctx.logger?.info?.('dsh-xdpool: settings/automation changed outside the event path; applying')
        applyConfigFromSource()
        return
      }
      for (const region of ['cn', 'global'] as const) {
        const stored = region === 'cn' ? cfg.modelSelectionCn : cfg.modelSelectionGlobal
        const wanted = stored?.enabledModelIds
        const have = core.catalogs[region].currentSelection().enabledModelIds
        if (wanted === undefined && have === undefined) continue
        if (JSON.stringify(wanted ?? null) !== JSON.stringify(have ?? null)) {
          ctx.logger?.info?.('dsh-xdpool: settings/model selection changed outside the event path; applying')
          applyConfigFromSource()
          break
        }
      }
    } catch { /* 比对失败不能影响网关 */ }
  }, 10_000)
  selectionWatch.unref?.()

  // 6h catalog auto-refresh (failover across eligible seeds; never blocks startup).
  const catalogRefreshWatch = setInterval(() => {
    if (stopped) return
    void seedCatalog()
      .then(() => { if (!stopped) invalidateCatalog() })
      .catch((error: unknown) => { ctx.logger.warn('dsh-xdpool: scheduled 6h catalog refresh failed', error) })
  }, 6 * 60 * 60 * 1_000)
  catalogRefreshWatch.unref?.()

  let channelsPackHandle: MountedChannelPack = { state: () => ({ state: 'pending' }) }
  ctx.effect(() => () => {
    clearInterval(selectionWatch)
    clearInterval(catalogRefreshWatch)
    stopped = true
    try { channelsPackHandle.dispose?.() } catch {}
    // Before the shim it points at: a relay must not outlive the listener it
    // forwards to, or it keeps accepting requests it can only answer with 502.
    void relay.close()
    void shims.cn.close()
    void shims.global.close()
    // The scheduler holds a timer; stop it before the shims so a tick in flight
    // cannot reach an upstream client whose base has already gone.
    core.scheduler.stop()
    // Same reason: the Doubao automation holds a timer, and a pass filing a claim after the
    // plugin is gone would report into nothing.
    doubaoAutomation.stop()
  })
  void relay.ready.catch((error: unknown) => {
    ctx.logger.warn(`xdpool relay: startup failed — ${String(error)}`)
  })
  /**
   * The relay document the Gateway card reads.
   *
   * One loader for BOTH routes rather than a per-route assembly: the card takes
   * the write response as the new state, so a save that answered with only the
   * listener status dropped the picker's roster off the card until the next poll.
   */
  const relayDocument = () => relayDocumentOf({
    status: () => relay.status(),
    shared: () => readAggregateSettingsSync().relay?.models,
    roster: () => shim.roster(),
    mode: () => {
      const saved = readAggregateSettingsSync().relay
      return saved?.modelsMode ?? (saved?.models === undefined ? 'pool' : 'custom')
    },
    warn: error => ctx.logger.warn('dsh-xdpool: gateway roster failed', error),
  })
  /**
   * The dashboard document, held between reads.
   *
   * Declared out here rather than inside the route closure because the CLI and
   * any second mounting of the routes should share one cache: the expensive half
   * is the upstream meter walk, and it does not care which entry point asked.
   */
  let spendCache: { days: number; at: number; report: SpendReport } | undefined
  /**
   * How long a cached dashboard is served without asking the meter again.
   *
   * Not a TTL in the usual sense: the numbers only change when a request is
   * served, and the pool card's own poll already shows live credits. Five minutes
   * is short enough that a user who spends and comes back sees the charge, and
   * long enough that flicking between tabs costs nothing.
   */
  const SPEND_CACHE_MS = 5 * 60_000
  /**
   * A read already in progress, so two panels opening together share one walk.
   *
   * Without this, two mounts of the settings card would each start a full meter
   * walk, and the meter answers a burst with a bare 429 for both — the second
   * reader would turn the first one's success into a failure.
   */
  let spendInFlight: { days: number; promise: Promise<SpendReport> } | undefined
  /**
   * The dashboard's real credit history.
   *
   * CACHED, and the cache is the point rather than an optimisation. One read of
   * this document walks the billing meter page by page for every account: nine
   * accounts over 31 days is a couple of dozen upstream requests, each of which
   * the meter rate-limits if it is asked too often. A page that re-read it on
   * every mount — or on a tab switch, or a window reload — would spend the
   * user's own rate limit to draw a chart that had not changed.
   *
   * The cache is keyed by window and holds the last GOOD answer with the time
   * it was taken. It does not expire on a timer: what makes a stale dashboard
   * wrong is a new charge, and a charge only happens when a request is served,
   * so a few minutes of staleness is a few minutes in which the numbers are
   * still true. `refresh=1` bypasses it entirely — that is the panel's button.
   *
   * A FAILED read does not overwrite a good answer. An empty dashboard is worse
   * than an old one, and the failure is visible on its own via `failedAccounts`.
   */
  const spendReport = async (days: number | undefined, refresh: boolean): Promise<SpendReport> => {
    const requested = days === undefined ? SPEND_MAX_DAYS : Math.max(1, Math.min(days, SPEND_MAX_DAYS))
    const cached = spendCache
    if (!refresh && cached !== undefined && cached.days === requested
      && Date.now() - cached.at < SPEND_CACHE_MS) {
      return cached.report
    }
    // One reader at a time. Two panels opening together would otherwise double
    // the upstream walk and earn a 429 for both.
    if (spendInFlight !== undefined && spendInFlight.days === requested) {
      return await spendInFlight.promise
    }
    const accounts = core.pool.list().map(account => ({
      id: account.id,
      label: account.label,
      credential: account.credential,
    }))
    /**
     * Finished days already on disk.
     *
     * Read BEFORE the meter is touched, and the reason the window buttons are
     * cheap: switching 31 -> 7 -> 14 re-derives only the days not already there.
     * A read failure is not fatal — an empty cache just means the meter answers
     * everything, which is the behaviour this page had before the cache existed.
     */
    const file = await loadSpendCache(dshHome()).catch(() => undefined)
    const cachedDays: Record<string, Record<string, CachedDay>> = {}
    if (file !== undefined) {
      for (const account of accounts) {
        const slice = file.accounts[account.id]
        if (slice !== undefined) cachedDays[account.id] = { ...slice.days }
      }
    }
    /**
     * Days this read had to fetch, collected per account and written once.
     *
     * One write per read keeps the file's mtime meaningful and avoids nine rename
     * dances on a cold 31-day window.
     */
    const fresh: Record<string, { days: Record<string, CachedDay>; packages: readonly WorkBuddyResourceRow[]; packagesAt: number }> = {}
    const promise = readSpendReport({
      client: core.client,
      accounts,
      days: requested,
      logger: ctx.logger,
      cachedDays,
      // One gate per read: the meter limits the SUM of in-flight requests across
      // all accounts, so the gate has to span every account rather than be
      // created per account.
      gate: createMeterGate(),
      onFresh: (accountId, update) => { fresh[accountId] = { ...update, days: { ...update.days } } },
    }).then(async report => {
      // Only a report that actually read something is worth caching: caching an
      // all-failed document would keep showing it for minutes after the meter
      // recovered.
      if (report.failedAccounts < report.accounts.length || report.accounts.length === 0) {
        spendCache = { days: requested, at: Date.now(), report }
        /**
         * Persist what was fetched, best effort.
         *
         * Awaited rather than fired and forgotten: a second window request
         * arriving a moment later would otherwise race the write and re-fetch the
         * same days. The write is ~200 KB, noise next to the walk it saves.
         */
        const home = dshHome()
        const next = file ?? { version: 1, accounts: {} as Record<string, CachedAccount> }
        const todayKey = spendDayKey(Date.now())
        /**
         * The retention floor, from the window THIS read covered.
         *
         * `requested` rather than `SPEND_MAX_DAYS`: a 7-day read must still keep
         * a 40-day range, so the floor follows what was actually asked for.
         */
        const windowStartKey = spendDayKey(Date.now() - (requested - 1) * 86_400_000)
        const keepFrom = keepFromFor(windowStartKey, requested)
        for (const [accountId, update] of Object.entries(fresh)) {
          mergeAccount(next, accountId, {
            days: update.days,
            packages: update.packages,
            packagesAt: update.packagesAt,
            keepFrom,
          })
          // Today must never be stored; `daysToCache` already filters it, and
          // this is the belt to that pair of braces.
          const stored = next.accounts[accountId]
          if (stored !== undefined) {
            const mutable = stored.days as Record<string, CachedDay>
            delete mutable[todayKey]
          }
        }
        pruneCache(next, { accountIds: accounts.map(account => account.id), keepFrom })
        await saveSpendCache(home, next).catch(() => false)
      }
      return report
    }).finally(() => {
      if (spendInFlight?.promise === promise) spendInFlight = undefined
    })
    spendInFlight = { days: requested, promise }
    return await promise
  }
  /**
   * Estimated credit spend, read from the pack's own token ledger.
   *
   * TWO rate sources, because the pool and the login channels price models
   * differently and NEITHER publishes a rate through the ledger:
   *
   *   - a POOL model (`buddy`, `workbuddy`) carries `multiplier` on its catalog row,
   *     which is the gateway's own `creditMultiplier`. The built-in fallback table
   *     deliberately has none — a stale price is worse than no price — so this is
   *     populated only once the live catalog has loaded;
   *   - a LOGIN-CHANNEL model (`trae`, `zcode`, …) carries its rate in the DISPLAY NAME
   *     the pack builds (`Hy3 · x0.05`), because `model.list` has no rate field at all.
   *
   * Checking only the second was wrong: it left every pool row unpriced, which reads as
   * "the pool is free" — the opposite of the truth for the channel the user actually
   * uses most.
   */
  /**
   * Estimated credit spend, read from the pack's own token ledger.
   *
   * The coefficients come from the table in `credits.ts`, measured against the live
   * gateway — NOT from the `x0.11` figure the picker displays. That figure is a label;
   * billing is three separate per-model coefficients (fresh input / cache read / output),
   * and using the label as a flat rate understated a normal day by two orders of
   * magnitude because it ignored the cache tier entirely.
   *
   * The pool's own catalog carries a `multiplier`, and it is deliberately NOT used for
   * money: it is whatever the vendor chose to display, it moves with promotions, and the
   * three-coefficient table is the only thing that reconciles against real charges.
   */
  const creditSpend = async (days: number | undefined): Promise<unknown> => {
    /**
     * Channel model names, read from the pack's own listing — NOT from the gateway
     * roster.
     *
     * `hostRoster()` returns only what the gateway SHARES, and a user typically shares
     * one model. The ledger records every model the pool has ever served, so pricing off
     * the roster left almost every channel row unpriced.
     */
    let channelNames: readonly { channel: string; modelId: string; name: string }[] | undefined
    const rateOf = (channel: string, modelId: string): CreditRates | undefined => {
      // The table is keyed by model id alone, so the channel does not matter — a model
      // costs the same whichever lane reached it. A channel may decorate the id, which
      // `ratesFor` handles.
      const direct = ratesFor(modelId)
      if (direct !== undefined) return direct
      // Fall back to the ledger's own spelling via the listing, which sometimes carries a
      // vendor prefix the table does not.
      const row = channelNames?.find(candidate => candidate.channel === channel
        && candidate.modelId === modelId)
      return row === undefined ? undefined : ratesFor(row.name)
    }
    try {
      channelNames = (await channelLane.rows()).map(row => ({
        channel: row.channel,
        modelId: row.modelId,
        name: row.name,
      }))
    } catch (error: unknown) {
      ctx.logger?.warn?.('dsh-xdpool: channel model names unavailable for pricing:', error)
    }
    return await readCreditSpend({
      home: dshHome(),
      days,
      rateOf,
    })
  }
  // Same-origin routes backing the XD Pool settings card. `webServer`
  // is an optional service: on a headless profile without it, no card routes
  // mount and the card shows an offline banner — the provider still works.
  /**
   * The authorities this deployment serves, read per request.
   *
   * `connection.trustedHosts` is what the host's own `/api` bridge trusts — Tailscale serve, a
   * LAN hostname, a reverse proxy. The plugin's routes used to accept loopback only, so behind
   * any of those the card displayed its data and refused every button (#164). Reading it fresh
   * means a configuration change reaches the next request without a restart.
   *
   * A missing service is not an error: it simply means nothing beyond loopback is trusted, which
   * is the desktop default.
   */
  const trustedHosts = (): readonly string[] => {
    try {
      const connection = (ctx as { connection?: { config?: { trustedHosts?: unknown } } }).connection
      const list = connection?.config?.trustedHosts
      if (!Array.isArray(list)) return []
      return list.filter((entry): entry is string => typeof entry === 'string')
    } catch {
      return []
    }
  }

  ctx.inject(['webServer'], (webCtx) => {
    /**
     * Doubao's three routes.
     *
     * Its own lane, so its own endpoints: the sign-in harvests a cookie jar from a browser
     * this process starts, and the quota reads the windows the account holds. Neither is
     * something the pack can answer for a vendor it has no adapter for.
     */
    /**
     * Marvis's four routes: session, browser sign-in, paste, wallet.
     *
     * `adopted` re-reads the store so the adapter's next `listModels` sees a fresh sign-in — the
     * adapter reads the account per call, so nothing else has to be rebuilt.
     */
    /**
     * AStudio's four routes: session, paste, wallet, check-in.
     */
    /**
     * Set once the adapters are registered; every channel route calls it after a sign-in.
     *
     * A closure rather than a direct reference because the routes are mounted before the
     * adapters exist, and the value they need is only known afterwards.
     */
    registerAstudioRoutes(webCtx, { adopted: () => { channelLane.invalidate(); ownAdapterRefresherSlot.current?.() }, trustedHosts })
    registerAccioRoutes(webCtx, { adopted: () => { channelLane.invalidate(); ownAdapterRefresherSlot.current?.() }, trustedHosts })
    registerMonkeycodeRoutes(webCtx, { adopted: () => { channelLane.invalidate(); ownAdapterRefresherSlot.current?.() }, trustedHosts })
    registerBaizhiRoutes(webCtx, { adopted: () => { channelLane.invalidate(); ownAdapterRefresherSlot.current?.() }, trustedHosts })
    registerAutoclawRoutes(webCtx, { adopted: () => { channelLane.invalidate(); ownAdapterRefresherSlot.current?.() }, trustedHosts })
    registerMagicrewRoutes(webCtx, { adopted: () => { channelLane.invalidate(); ownAdapterRefresherSlot.current?.() }, trustedHosts })
    registerMarvisRoutes(webCtx, {
      accounts: async () => (await readMarvisAccounts()).map(account => ({
        openid: account.openid,
        ...(account.nickname === undefined ? {} : { nickname: account.nickname }),
        loginType: account.loginType,
      })),
      // 适配器本身每次现读账号，但宿主按 provider 缓存 listModels 且 Marvis 无账号时返回 []；
      // 删号/重登必须同时失效渠道目录缓存并触发 handle.replace 发布 llm/adapters-updated。
      adopted: () => { channelLane.invalidate(); ownAdapterRefresherSlot.current?.() },
      /**
       * 首行改写的读写：卡片改完立刻生效（`current()` 每次现读设置，宿主不用重启）。
       */
      options: async () => ({
        mode: current().marvisFirstLineMode ?? 'off',
        text: current().marvisFirstLineText ?? '',
        uskeyMode: current().marvisUskeyMode ?? 'auto',
        softCapTokens: current().marvisSoftCapTokens ?? 0,
        disabledModels: current().marvisDisabledModels ?? [],
      }),
      saveOptions: async (patch) => {
        if (patch.mode !== undefined) await setSetting('marvisFirstLineMode', patch.mode, patch.mode)
        if (patch.text !== undefined) await setSetting('marvisFirstLineText', patch.text, patch.text)
        if (patch.uskeyMode !== undefined) await setSetting('marvisUskeyMode', patch.uskeyMode, patch.uskeyMode)
        if (patch.softCapTokens !== undefined) await setSetting('marvisSoftCapTokens', patch.softCapTokens, patch.softCapTokens)
        if (patch.disabledModels !== undefined) {
          await setSetting('marvisDisabledModels', [...patch.disabledModels], [...patch.disabledModels])
        }
      },
      trustedHosts,
    })
    try {
      registerMagpieFusionRoutes(webCtx, {
        xdpoolAccounts: async () => {
          const list: { id: string; channel: string; label: string; enabled?: boolean }[] = []
          for (const account of core.pool.list()) {
            list.push({
              id: account.id,
              channel: regionOf(account.credential.domain ?? '') === 'global' ? 'workbuddy' : 'buddy',
              label: account.label,
              enabled: !core.pool.isDisabled(account.id),
            })
          }
          for (const m of await readMarvisAccounts()) {
            list.push({
              id: m.openid,
              channel: 'marvis',
              label: m.nickname ?? m.openid.slice(-6),
              enabled: true,
            })
          }
          return list
        },
        onChanged: () => { channelLane.invalidate() },
        trustedHosts,
      })
      recordStartupNote('routes: magpie-fusion ok')
    } catch (error: unknown) {
      recordStartupNote(`routes: magpie-fusion FAILED: ${describeError(error)}`)
    }
    /**
     * 探针：确认 webServer 这条注入真的进来了。
     *
     * 插件有两层注册 —— `ctx.inject(['webServer'])` 里的 HTTP 路由，和
     * `ctx.inject(['llm'])` 里的 provider。前者若整段没执行（服务没注入、或回调里
     * 某条注册抛错），界面就只剩 `HTTP 404`，而 provider 层照常工作、日志里也有
     * `providers registered`。所以这一条 note 是判断「路由层到底有没有起来」的分界线。
     */
    recordStartupNote('routes: webCtx callback entered')
    /**
     * 每一层路由各自兜住自己的失败。
     *
     * 以前这里是三段落顺序执行的裸调用：任何一段抛错（重复路由、依赖没就位），
     * 后面的注册就再也不执行 —— 界面上表现为「模型能用、点任何按钮都是 HTTP 404」，
     * 而且日志里只剩一条 `providers registered`，看不出断在哪。
     * 现在每段独立 try/catch，失败写进 startup.log，其余照常注册。
     */
    try {
      registerDoubaoRoutes(webCtx, {
      session: () => doubaoSession,
      trustedHosts,
      save: (session, slot) => {
        adoptDoubaoSession(session)
        // R4h：账号变化后让渠道目录缓存立即失效，否则注销/换号后仍会命中旧窗口。
        channelLane.invalidate('doubao')
        void writeStoredSession(session, slot)
      },
      clear: () => {
        adoptDoubaoSession(undefined)
        channelLane.invalidate('doubao')
        void removeStoredSession()
      },
      automation: () => doubaoAutomation,
      /**
       * Persist the card's disable-list — issue #196.
       *
       * `setSetting` re-reads and throws when the document did not change, so a
       * refused write reaches the card as a 500 instead of looking saved.
       */
      saveDoubaoSelection: async (ids, hideAll) => {
        const payload = [...ids]
        await setSetting('doubaoDisabledModels', payload, payload)
        await setSetting('doubaoHideAllModels', hideAll === true, hideAll === true)
      },
      })
      recordStartupNote('routes: doubao ok')
    } catch (error: unknown) {
      recordStartupNote(`routes: doubao FAILED: ${describeError(error)}`)
    }
    /**
     * The 「账号使用方式」 route — the one 3.0.0 forgot to register.
     *
     * The card and the channel pane both POST to this path; only the in-process
     * `api.channelUsage()` half existed, so every click fell through to the
     * host's catch-all and the user was told「账号使用方式没保存上：HTTP 405」.
     * Registering it here is the whole fix — the read, the atomic write and the
     * publish to the pack were already written and tested.
     */
    try {
      registerChannelUsageRoute(webCtx, {
        pool: () => current().distribution ?? 'priority',
        trustedHosts,
      })
      recordStartupNote('routes: channel-usage ok')
    } catch (error: unknown) {
      recordStartupNote(`routes: channel-usage FAILED: ${describeError(error)}`)
    }
    /**
     * 会话归属那条路由 —— 聊天框旁角标读的就是它。
     *
     * 它必须在 `sessionRoutes` 之后注册（下面 shims 已经建好），而 shims 在更上面，
     * 所以这里读到的是同一个 `SessionRouteBook` 实例：两个 region 的 shim 和渠道
     * 车道都往这一本账里写，读侧只有一条路径把它交出去。
     */
    try {
      registerSessionRoute(webCtx, {
        book: () => sessionRoutes,
        trustedHosts,
      })
      // `/session/pin` 由 registerSessionRoute 在同一处一并挂上，两个 region
      // 的 shim 读的是同一本账：针对于指定账号的选择会同时影响两边。
      recordStartupNote('routes: session ok')
    } catch (error: unknown) {
      recordStartupNote(`routes: session FAILED: ${describeError(error)}`)
    }
    // 路由注册是「静默失败」的典型：任何一条抛错，后面的都不再执行，而界面上只会
    // 说「HTTP 404」。这一条 note 让 startup.log 能回答「到底注册到哪一步」。
    recordStartupNote('routes: doubao + channel-usage registered; registering the rest')
    recordStartupNote('routes: status + checkin + models routes registering')
    /*
     * XD apixd（apixd.top）的 `/portal-api/*` 适配层。
     *
     * 独立 try：这套路由读的是外部站点的会话，失败的形态（未绑定会话、
     * 站长改了字段）与账号池无关，不能把它和池子的注册绑在一个 catch 里 ——
     * 那样一次外站 502 会让 startup.log 说「status 路由失败」，把排查方向带偏。
     */
    try {
      registerApixdRoutes(webCtx, { trustedHosts })
      recordStartupNote('routes: apixd portal ok')
    } catch (error: unknown) {
      recordStartupNote(`routes: apixd portal FAILED: ${describeError(error)}`)
    }
    try {
      // `registerPoolStatusRoute` 自己用 ctx.effect 管生命周期，返回 void。
      registerPoolStatusRoute(webCtx, {
    pool: core.pool,
    trustedHosts,
    /**
     * The usage order each channel actually uses.
     *
     * A channel with an override reports it; one without reports the pool-wide value, because
     * that IS what it uses — the card shows the effective decision, not just the stored one.
     */
    /**
     * The usage order each channel actually uses.
     *
     * The per-channel overrides live in the plugin's own state file rather than in the host's
     * settings document: the host's write path for a plugin's section accepts only its own
     * `{auto}` toggle, so a settings write from here would need a service this build may not
     * publish. A file the plugin already owns is the same mechanism `accounts.json` uses, and
     * the effective value is computed the same way either way.
     */
    channelUsage: () => ({
      pool: core.pool.currentDistribution(),
      channels: readChannelUsage(),
    }),
    setChannelUsage: async (channel: string, strategy: string | undefined) => {
      // Validated at the boundary: this is the one write path a caller controls, and an unknown
      // strategy would be stored and then silently fall back at request time.
      // R5d（F15）：写入结果如实返回，调用方据此判断是否生效。
      return writeChannelUsage(
        channel,
        isUsageStrategy(strategy) ? strategy : undefined,
        current().distribution ?? 'priority',
      )
    },
    catalogs: core.catalogs,
    client: core.client,
    // The usage panel reads the SAME recorder both shims write to, so its totals
    // cover every gateway rather than one half of them.
    usage: () => usageRecorder.summary(),
    shim: () => shimInfo('cn'),
    // The automation is pool-wide, not per region, so both routes read the same
    // scheduler snapshot.
    scheduler: () => core.scheduler.status(),
    // Starts the pass in the background and returns immediately: a full run takes
    // tens of seconds, and the card polls the status document for the result.
    // The job name and the force flag are the whole point of the row: "run
    // check-in" must not run every job, and a second press inside the same hour
    // must be honoured. 'all' (and anything unrecognised) keeps the full pass.
    runAutomation: (job: string, force: boolean) =>
      core.scheduler.startRun(job === 'all' || !isAutomationJobKind(job) ? 'all' : job, force),
    /**
     * 积分自动化总开关：写设置文档 + 立刻应用到调度器 + 回读调度器状态。
     *
     * 卡片原来直接写配置表单（settingsScope.set）：那只把值写进文件，运行中的
     * 调度器要等宿主重新发布配置才重读。有宿主线上不发那个事件 —— 代码里为
     * 模型选择专门留了 10 秒兜底，自动化没有 —— 于是「保存成功」之后开关仍是关，
     * 而且没有任何错误可看。
     *
     * 这里走 setSetting（写后会回读校验）再 applyConfigFromSource，回答的是
     * `core.scheduler.status()`，也就是真的生效了没有。客户端据此判断成败。
     */
    setAutomationEnabled: async (
      enabled: boolean,
      hours?: Partial<Record<AutomationHourKey, readonly number[]>>,
      extra?: { disabledTasks?: readonly PoolWebAutomationJobKind[]; skipReviveBenched?: boolean },
    ) => {
      const held = current().automation as Record<string, unknown> | undefined
      const next = mergeAutomationSwitch(held, {
        enabled,
        ...(hours === undefined ? {} : { hours }),
        ...(extra?.disabledTasks === undefined ? {} : { disabledTasks: [...extra.disabledTasks] }),
        ...(extra?.skipReviveBenched === undefined ? {} : { skipReviveBenched: extra.skipReviveBenched }),
      })
      await setSetting('automation', next, next)
      applyConfigFromSource()
      return core.scheduler.status()
    },
    // The settings section owns the model selection; this is the write half of
    // the card's save round-trip. It goes through `settingsScope.set` (below)
    // so the change lands in the same document the model picker reads.
    //
    // The region is written to its own key: saving the domestic tab must never
    // rewrite the international picker, because the two gateways advertise
    // different rosters and the user curates them separately.
    saveSelection: async (region, selection) => {
      /**
       * Write the WHOLE region selection, never just the fields the request named.
       *
       * Two independent reasons, both of which made every WorkBuddy lane toggle
       * fail with "was not persisted" while the file on disk was correct:
       *
       * 1. The schema fills each absent field with its default, so a document
       *    written from a partial payload reads back as {enabledModelIds,
       *    imageModelIds: [], contextBudgets: {}} while the value handed to
       *    setSetting read-back check was the partial object. canonicalJson
       *    cannot erase that difference, so the check failed by construction.
       * 2. A partial write would also silently DROP the user image opt-ins and
       *    per-model context caps, because the section is replaced wholesale.
       *
       * Merging against the selection in force fixes both: the payload IS the
       * complete region selection, so it round-trips exactly and nothing is lost.
       */
      const held = (current() as Record<string, unknown>)[modelSelectionKeyFor(region)] as ModelSelection | undefined ?? {}
      /**
       * 合并的同时把两张图像清单的冲突消掉。
       *
       * 两个数组同源，但一次保存可能只带其中一个（或两个都带且内容矛盾）。
       * 直接拼接会让同一个 id 同时留在「显式开」和「显式关」里 —— 之后谁赢取决于
       * 读取方，卡片和目录就可能画出两个不同的答案。归一化规则与目录一致：
       * 显式开 → 显式关 → 上游能力位。
       */
      const payload = mergeModelSelection(held, selection)
      await setSetting(modelSelectionKeyFor(region), payload, payload)
      /**
       * 写盘成功就立刻应用 + 失效宿主缓存，不依赖 settings volatile 事件。
       *
       * 有些宿主线上（0.1.7 configure(auto) 路径）不发 0.1.5 的 sectionHooks.onChange，
       * `loader/volatile-update` 也不是所有写路径都触发 —— 结果文件写对了、卡片下次
       * 轮询也读到新值，但宿主 pi-ai 的 provider 快照还是旧的：取消勾选后选择器
       * 仍显示旧模型。宿主只认 `handle.replace()`（invalidateCatalog 做的事），
       * 所以这里必须显式调一次。
       */
      // 应用的是**归一化后的完整**选择：只带一侧的部分更新如果原样下发，目录会
      // 把另一侧当成「未表态」而放宽，直到下一次配置事件才纠正。
      core.catalogs[region].applySelection(normalizeModelSelection(payload))
      invalidateCatalog()
    },
    /**
     * 逐模型的图像开关 —— 全渠道。
     *
     * 两条 WorkBuddy lane 的开关仍然存在区域选择里（`imageModelIds` /
     * `imageOffModelIds`，见 #355），所以这里按区域翻译一次；其余渠道写的是
     * `channelImageOn` / `channelImageOff` 两个字典。客户端不需要知道这个分叉：
     * 它只发「哪个渠道、哪个模型、开 / 关 / 跟随默认」。
     *
     * Trae 的那一半要额外送进 channel-pack（`publishImageOverrides`）：它的
     * 模型由那边提供，附件准入也在那边判定，插件设置传不进那个 bundle。
     */
    setModelImageOverride: async (provider, modelId, state) => {
      const bare = bareModelId(modelId)
      if (bare === '') throw new Error('modelId 必填')
      /*
       * 卡片上的渠道 id 与 lane 注册的 provider id 不是同一个词：
       * 卡片叫 `buddy` / `workbuddy`（扫码登录页的叫法），注册的是
       * `xdpool` / `xdpool-global`（宿主持久化选择用的 id）。旧映射只在这一处。
       */
      const region: 'cn' | 'global' | undefined =
        provider === 'buddy' ? 'cn' : provider === 'workbuddy' ? 'global' : undefined
      if (region !== undefined) {
        const held = (current() as Record<string, unknown>)[modelSelectionKeyFor(region)] as ModelSelection | undefined ?? {}
        const stepped = withImageOverride(
          {
            on: { [provider]: held.imageModelIds ?? [] },
            off: { [provider]: held.imageOffModelIds ?? [] },
          },
          provider, bare, state,
        )
        const payload = mergeModelSelection(held, {
          imageModelIds: stepped.on[provider] ?? [],
          imageOffModelIds: stepped.off[provider] ?? [],
        })
        await setSetting(modelSelectionKeyFor(region), payload, payload)
        core.catalogs[region].applySelection(normalizeModelSelection(payload))
      } else {
        const config = current()
        const next = withImageOverride(
          { on: config.channelImageOn, off: config.channelImageOff },
          provider, bare, state,
        )
        await setSetting('channelImageOn', next.on, next.on)
        await setSetting('channelImageOff', next.off, next.off)
        syncTraeVisionEnv()
      }
      invalidateCatalog()
    },
    /**
     * Every channel's two image lists, for the card's per-model tri-state.
     *
     * Read on the status document rather than derived from the resolved
     * capability, because the card has to show which of the three answers the
     * user GAVE, not only what came out of it.
     */
    modelImages: () => {
      const config = current()
      const out: Record<string, { on: string[], off: string[] }> = {}
      for (const [provider, ids] of Object.entries(config.channelImageOn ?? {})) {
        if (!out[provider]) out[provider] = { on: [], off: [] }
        out[provider].on = [...ids]
      }
      for (const [provider, ids] of Object.entries(config.channelImageOff ?? {})) {
        if (!out[provider]) out[provider] = { on: [], off: [] }
        out[provider].off = [...ids]
      }
      // 两条 pool lane 的开关存在区域选择里，这里补成同一形状。
      for (const [provider, lane] of [['buddy', 'cn'], ['workbuddy', 'global']] as const) {
        const selection = (current() as Record<string, unknown>)[modelSelectionKeyFor(lane)] as ModelSelection | undefined
        out[provider] = {
          on: [...selection?.imageModelIds ?? []],
          off: [...selection?.imageOffModelIds ?? []],
        }
      }
      return out
    },
    // Flip one account in or out of the pool. Read-modify-write rather than a
    // full overwrite: the card sends one account per request, so two tabs
    // toggling different accounts cannot clobber each other.
    setAccountDisabled: async (accountId, disabled) => {
      const currentIds = current().disabledAccountIds ?? []
      const next = disabled
        ? currentIds.includes(accountId) ? currentIds : [...currentIds, accountId]
        : currentIds.filter(id => id !== accountId)
      await setSetting('disabledAccountIds', next, next)
    },
      // Set one account's reserved-credit floor. Also a read-modify-write:
      // the card sends a single account, so two tabs editing different
      // accounts retain their values. Store an explicit zero: settings.update
      // recursively merges objects, so omitting a key cannot clear its value.
      setCreditReserve: async (accountId, reserve) => {
        const next = creditReservesWith(current().creditReserves, accountId, reserve)
        await setSetting('creditReserves', next, next)
      },
    // Throw one account out of the pool for good, or take it back.
    //
    // The ignore list is NOT a settings key: the CLI has no settings service, so
    // a settings-only list could be written by the card and never by the
    // terminal. Both halves read and write this one plugin-owned file instead,
    // which is what keeps `ignore` from the CLI and the card's button in step.
    //
    // The account's label is captured at ignore time so the card can list it
    // without re-reading a credential it has deliberately stopped reading.
    setAccountIgnored: async (accountId, ignored) => {
      if (ignored) {
        const known = core.pool.list().find(account => account.id === accountId)
        /*
         * 记下账号属于哪条 lane（区域由凭据域名决定）。
         *
         * 之前只存 id 和 label，卡片就无法分辨这条「已移出」属于国内版还是国际版：
         * 于是要么两条 lane 互相显示对方的移除记录，要么干脆不显示。区域是移除
         * 那一刻的已知事实，顺手记下来，恢复仍然只按 id 走。
         */
        await ignoreAccount({
          id: accountId,
          ...known === undefined
            ? {}
            : { label: known.label, region: regionOf(known.credential.domain) },
        }, ignoredPath)
      } else {
        await unignoreAccount(accountId, ignoredPath)
      }
      refreshIgnored()
      // A newly ignored account must leave the pool immediately, and a
      // restored one must come back without waiting for the next tick.
      if (ignored) return undefined
      await core.pool.scan()
      /*
       * Report whether the account actually came back (#287). Removing the ignore
       * entry is not the same fact as restoring the credential: a record that
       * was already lost (older build, hand-edited store) leaves the ignore list
       * empty and the pool empty too. The card must not call that a success.
       */
      return { restored: core.pool.list().some(account => account.id === accountId) }
    },
    /**
     * 「彻底删除」：清本地凭据 + 留墓碑。
     *
     * 与 `setAccountIgnored` 的分工是这条链的核心：ignore 只把账号挡在读侧之外，
     * 凭据仍在 `accounts.json`（明文 token）、上一代 `.bak` 和插件的快照副本里；purge
     * 把这三处一并抹掉，并在忽略清单里写 `purgedAt` —— 没有墓碑，下一次扫描会从桌面端
     * 的 `.info` 把账号原样读回来，删除就等于没做。
     *
     * 顺序：
     *   1. 先清**扫描源**（插件自己的 `*.info` 副本）与现有的每一个 store 世代；
     *   2. 再让池子摘掉内存引用并重写正本；
     *   3. 因为第 2 步会把上一代整份推进 `.bak`，所以再抹一次 —— 否则刚清掉的
     *      token 又活在 `.bak` 里；
     *   4. 最后写墓碑。前三步任何一步抛错都不会留下墓碑，用户还能重试。
     *
     * 上游登录态不碰：仓库里没有经过验证的登出端点，界面会明说去官方客户端退出。
     */
    purgeAccount: async (accountId) => {
      const ignoredRow = ignoredAccounts.find(entry => entry.id === accountId)
      const outcome = await purgeAccountLocally(core.pool, accountId, {
        ignoredPath,
        ...ignoredRow === undefined ? {} : { label: ignoredRow.label },
        ...ignoredRow?.region === undefined ? {} : { region: ignoredRow.region },
      })
      refreshIgnored()
      return outcome
    },
    /**
     * 显式重新登录/添加成功之后，把账号从「已移出 / 墓碑」里放回来（#366）。
     *
     * 触发条件与被动扫描严格分开：这条路只由**用户主动发起的登录**调用（渠道页
     * 扫码/授权成功、`import` 导入），参数是 pack 那次登录返回的 `accountId`。
     * 后端先用它读出 pack 刚写下的凭据，再换算成池内身份 —— 因此被动 `scan()`、
     * 桌面端后台重写凭据、普通「重新扫描」都不会走到这里，彻底删除的语义不变。
     *
     * 解析不出凭据就什么也不做：宁可让用户走 CLI 的 `unpurge`，也不能靠猜身份
     * 去解封一个他没碰过的账号。
     */
    adoptSignedInAccount: async (provider, signInId) => {
      const credential = await readPackCredentialFor(packPoolGetter?.(), provider, signInId)
      if (credential === undefined) return { adopted: false }
      const accountId = workbuddyAccountId(credential)
      // 每次显式扫码/授权/导入重登计数：30 分钟内第 4 次起给出风控告警（后端计数与提示，不改 UI）。
      const relogin = core.pool.noteAccountRelogin(accountId)
      const outcome = await adoptIgnoredSignedIn(accountId, ignoredPath)
      if (!outcome.readmitted) {
        return {
          adopted: false,
          accountId,
          ...(relogin.warning === undefined ? {} : { reloginWarning: relogin.warning }),
        }
      }
      /*
        清单解除之后必须立刻重扫：清单一解除，账号就在池子的扫描源里了，但池子内存
        列表只在自己 `scan()` 时更新。不重扫的话卡片下一次轮询看到的是「已移出里没了、
        账号池里也没有」——正是 #287 那次「恢复了但没回来」的形状。
      */
      refreshIgnored()
      await core.pool.scan()
      return {
        adopted: true,
        accountId,
        hadTombstone: outcome.hadTombstone,
        ...(relogin.warning === undefined ? {} : { reloginWarning: relogin.warning }),
      }
    },
    ignoredAccounts: () => ignoredAccounts,
    // Pin one account to be tried first, or clear the pin with null.
    //
    // Same file-backed reasoning as the ignore list: `dsh-xdpool prefer`
    // writes this file from a terminal with no host running, and a pin that only
    // the card could set would make the CLI command a lie.
    //
    // Order matters and is the whole point: the file is written FIRST, so a
    // failure leaves the pin unchanged rather than applied-but-unremembered (the
    // mirror image of the ignore list's own hazard), and the pool is updated
    // BEFORE the handler resolves, so the card's next poll and the very next
    // request both already agree with what the user just pressed.
    setPreferredAccount: async (accountId) => {
      await writePreferredId(accountId ?? undefined, preferredPath)
      applyPreferred(accountId ?? undefined)
    },
    // Re-fetch both regions' catalogs on demand. This is what the card's
    // "refresh models" button calls; before it existed, a startup fetch failure
    // left the static (shorter) roster in place until DSH was restarted.
    refreshCatalog: async () => {
      const result = await seedCatalog()
      invalidateCatalog()
      return result
    },
    // One read for the card's aggregate document: the store says which
    // providers are configured, and the RUNNING catalog says which rows that
    // actually produces. Reading them separately could straddle a save and show
    // a provider as configured while contributing nothing.
    aggregateDocument: (): PoolWebAggregateStatus => aggregateStatusOf(
      readAggregateSettingsSync(),
      // Provider rows only: this document is the aggregate lane's provider
      // table, and a chain is a route over models, not a vendor with a key.
      // Chain rows are answered by the `/combos` document instead.
      aggregateCatalog.providerRows().map(toWebAggregateModel),
    ),
    saveAggregate: async (patch: PoolWebAggregatePatch): Promise<PoolWebAggregateStatus> => {
      if (patch.kind === 'lane') await setAggregateEnabled(patch.enabled)
      else if (patch.kind === 'clear') await clearProviderSetting(patch.providerId)
      else {
        await updateProviderSetting(patch.providerId, {
          ...patch.enabled === undefined ? {} : { enabled: patch.enabled },
          ...patch.apiKey === undefined ? {} : { apiKey: patch.apiKey },
          ...patch.apiKeys === undefined ? {} : { apiKeys: patch.apiKeys },
          ...patch.appendApiKey === undefined ? {} : { appendApiKey: patch.appendApiKey },
          ...patch.distribution === undefined ? {} : { distribution: patch.distribution },
          ...patch.baseUrl === undefined ? {} : { baseUrl: patch.baseUrl },
          ...patch.models === undefined ? {} : { models: patch.models },
        })
      }
      // Refreshing here is what makes a new key appear in the model picker
      // without a DSH restart — the reason the whole panel exists.
      await aggregateCatalog.refresh()
      return aggregateStatusOf(readAggregateSettingsSync(), aggregateCatalog.providerRows().map(toWebAggregateModel))
    },
    // Probe and discover share one implementation; the route decides whether the
    // answer is displayed or written back, so the two cannot drift.
    probeAggregate: async (providerId: string): Promise<PoolWebAggregateProbe> => {
      const probe = await probeAggregateProvider(readAggregateSettingsSync(), providerId)
      return { ok: probe.ok, status: probe.status, message: probe.message, ...probe.modelCount === undefined ? {} : { modelCount: probe.modelCount }, ...probe.modelIds === undefined ? {} : { modelIds: probe.modelIds } }
    },
    /**
     * One real streaming call, for the card's per-model "test connection" button.
     *
     * Routed through `ctx.llm.stream` rather than through any of this plugin's
     * own lanes, and that is the whole point: `ctx.llm` is the host's adapter
     * registry, so it resolves the provider/model pair to whichever credential
     * and endpoint actually serve it — including lanes this plugin knows nothing
     * about. Asking our own shims instead would make the button report on the
     * plumbing rather than on the model the user clicked.
     *
     * Never throws (see {@link probeModelConnectivity}): the measurement is the
     * answer, and a rejection here would show as a bare route failure that reads
     * like a wrong key.
     */
    probeModel: async (provider: string, model: string, signal?: AbortSignal): Promise<PoolWebModelProbeResult> => {
      // The host types `ctx.llm` itself; the cast is to this module's minimal
      // structural slice rather than to `any`, so a change in the host's stream
      // signature that breaks the fields we actually read is still caught here.
      return probeModelConnectivity(
        ctx.llm as unknown as Parameters<typeof probeModelConnectivity>[0],
        provider,
        model,
        { signal },
      )
    },
    /**
     * What each login channel contributes, read from the host's own catalogue.
     *
     * Not from the pack, on purpose. The pack's `model.list` keeps the id, the
     * name and two flags and drops the rest, and the rest is exactly what the
     * login page is asked to show. The host's `listModels` is also the same
     * catalogue the model picker builds from, so a row's window here is the
     * window the picker will enforce.
     *
     * `listModels` is a LISTING, though: the host's own answer carries only the
     * id, the name, a description and the input modalities, and the host drops
     * the context window out of it on the way out (its listing mapper keeps
     * four fields). The window lives one call deeper, on
     * `resolveModelInfo(provider, model)` — which is where the model picker and
     * the compaction planner read it from — so a second pass over each row is
     * the only way to show a context size that matches what will actually be
     * enforced.
     *
     * That second pass is bounded and per-row isolated: adapters resolve a model
     * from their own cache in the common case, a row that cannot be resolved
     * simply prints no window, and a channel's answer is never held up by one
     * model it could not describe.
     *
     * A provider with no adapter registered under it is left out of the record
     * instead of being reported empty: "not signed in" and "signed in with
     * nothing to offer" would otherwise be drawn identically, and the user has
     * no way to tell which one they are looking at.
     */
    channelModels: async (
      providers: readonly string[],
      hints?: Readonly<Record<string, readonly string[]>>,
    ): Promise<Readonly<Record<string, readonly PoolWebChannelModel[]>>> => {
      const models: Record<string, readonly PoolWebChannelModel[]> = {}
      // Six at a time rather than all at once: some adapters resolve a model by
      // asking their upstream, and a channel publishing thirty models would
      // otherwise open thirty sockets to answer a card nobody is looking at yet.
      const resolveConcurrency = 6
      for (const provider of providers) {
        try {
          /*
            The id list comes from the caller when it has one.
            
            `llm.listModels` is the obvious source and it is the wrong one here:
            it sits behind the pack's credential gate, so a channel the host
            considers invisible answers `[]` even while its card is on screen
            showing nine models. That is exactly how every channel row ended up
            with no window and "text only" — the facts were resolvable, there was
            simply nothing to resolve them for. The caller has just rendered the
            ids from `model.list` (which does not pass that gate), so its list is
            authoritative about *which* models exist; this route only adds what
            each one is.
          */
          const hinted = hints?.[provider]
          const rows: readonly { id: string, name: string, description?: string, inputModalities?: readonly string[] }[] =
            hinted !== undefined && hinted.length > 0
              ? hinted.map(id => ({ id, name: id }))
              : await ctx.llm.listModels(provider)
          const resolved = new Map<string, PoolWebChannelModel>()
          let next = 0
          const workers = Array.from({ length: Math.min(resolveConcurrency, rows.length) }, async () => {
            while (next < rows.length) {
              const row = rows[next++]
              // Read the id out first: a shared cursor under
              // `noUncheckedIndexedAccess` is typed as possibly absent even
              // though the bound check above proves it, and every later use of
              // the row would carry that doubt.
              if (row === undefined) continue
              let extra: Partial<PoolWebChannelModel> = {}
              try {
                const info = await ctx.llm.resolveModelInfo(provider, row.id)
                extra = {
                  ...info.context?.contextWindow === undefined
                    ? {}
                    : { contextWindow: info.context.contextWindow },
                  ...info.defaultMaxTokens === undefined ? {} : { maxTokens: info.defaultMaxTokens },
                  ...info.inputModalities === undefined ? {} : { inputModalities: info.inputModalities },
                }
              } catch (cause: unknown) {
                // An adapter that cannot describe one exact model is the norm
                // for the channels whose catalogue is a bare id list, and the
                // row stays printable without it — the host's own model picker
                // renders the same row with no figures.
                void cause
              }
              resolved.set(row.id, {
                id: row.id,
                // A hinted row has no name of its own; the caller keeps the one
                // it rendered, and the id is the honest stand-in here.
                name: row.name,
                ...row.description === undefined ? {} : { description: row.description },
                ...row.inputModalities === undefined ? {} : { inputModalities: row.inputModalities },
                ...extra,
              })
            }
          })
          await Promise.all(workers)
          models[provider] = rows
            .map(row => resolved.get(row.id))
            .filter((row): row is PoolWebChannelModel => row !== undefined)
        } catch {
          // No adapter, or the adapter refused to list. Either way the answer is
          // "nothing to show for this one", and the page draws no model row for
          // it — which is what an unsignable channel looks like anyway.
        }
      }
      return models
    },
    discoverAggregate: async (providerId: string): Promise<PoolWebAggregateProbe> => {
      const store = readAggregateSettingsSync()
      const probe = await probeAggregateProvider(store, providerId)
      if (!probe.ok || probe.modelIds === undefined) {
        return { ok: probe.ok, status: probe.status, message: probe.message, ...probe.modelCount === undefined ? {} : { modelCount: probe.modelCount } }
      }
      // An authoritative EMPTY listing is a real answer and DOES commit: the
      // provider serves nothing under this key, and reporting `committed: 0`
      // rather than an error is what tells the user which of the two happened.
      // A failed round keeps the previous roster instead — an empty one would
      // delete models the user configured on purpose.
      //
      // The listing lands in `discovered` and NEVER in `models`: `models` is the
      // user's choice, and writing a fetch into it would silently re-enable
      // every model they had just unticked and leave them no way back. A vendor
      // whose roster shrinks therefore keeps exposing the ids it still offers
      // and drops the ones that went away, because `modelIdsFor` intersects the
      // choice with the roster rather than trusting the stored list.
      await updateProviderSetting(providerId, { discovered: probe.modelIds })
      await aggregateCatalog.refresh()
      return {
        ok: true,
        status: probe.status,
        message: probe.message,
        ...probe.modelCount === undefined ? {} : { modelCount: probe.modelCount },
        modelIds: probe.modelIds,
        committed: probe.modelIds.length,
      }
    },
    // The login-channel list is a pure read of what mounted. It answers
    // `pending` until the pack's dynamic import settles, which is the honest
    // answer — the card shows a loading line rather than an empty grid that
    // would read as "this host supports no channels at all".
    channelsDocument: (): PoolWebChannelsStatus => {
      const state = channels.state()
      return {
        state: state.state,
        // `reason` is omitted rather than set for a pending mount: "not ready yet"
        // is not a failure and must not be rendered as one.
        ...state.state === 'unavailable' ? { reason: state.reason } : {},
        ...state.state === 'unavailable' && state.code !== undefined ? { code: state.code } : {},
        ...state.state === 'unavailable' && state.ownedBySibling !== undefined ? { ownedBySibling: state.ownedBySibling } : {},
        channels: REGISTERED_CHANNELS.map((channel) => ({
          id: channel.id,
          name: channel.name,
          org: channel.org,
          // `...channel.domain === undefined ? {} : { domain: channel.domain }`
          // rather than `domain: channel.domain` because
          // `exactOptionalPropertyTypes` is on: assigning `undefined` to an
          // optional property is a type error, and the wire contract is
          // "absent means the vendor publishes no host".
          ...channel.domain === undefined ? {} : { domain: channel.domain },
          accent: channel.accent,
          note: channel.note,
          loginKind: channel.login,
          ownedByPool: POOL_OWNED_CHANNELS.has(channel.id),
          ...channel.smsHint === true ? { smsHint: true } : {},
          // Forwarded only when the pack actually has a branch for this
          // provider: an absent `credits` is what tells the card "there is
          // nothing to read here", and sending `{claim:false,status:false}`
          // for all thirteen would turn a missing feature into a broken one.
          ...channel.credits === undefined ? {} : { credits: channel.credits },
        })),
      }
    },
    // One read for the whole routing document. The pool roster is passed in
    // rather than read here because the catalog already holds a reference to it:
    // two sources for the same list could disagree, and a chain that resolved
    // against a different roster than the one displayed is exactly the kind of
    // self-contradiction this panel must not have.
    combosDocument: async (): Promise<PoolWebCombosStatus> =>
      combosStatusOf(
        readAggregateSettingsSync(),
        aggregateCatalog,
        core.catalogs.cn.current(),
        await hostRoster(),
      ),
    saveCombos: async (raw: unknown): Promise<PoolWebCombosStatus> => {
      await writeCombos(raw)
      // Refresh before answering, so a chain written here is pickable in the
      // same breath instead of after a restart. `writeCombos` normalises on the
      // way in, so what comes back out is what will actually be served.
      await aggregateCatalog.refresh()
      return combosStatusOf(
        readAggregateSettingsSync(),
        aggregateCatalog,
        core.catalogs.cn.current(),
        await hostRoster(),
      )
    },
    /**
     * 路由组文档与保存（阶段 B4-4）：写后刷新 catalog，让新建的组立刻出现在模型选择器。
     */
    groupsDocument: async () => ({ groups: groupsOf(readAggregateSettingsSync()) }),
    saveGroups: async (raw: unknown) => {
      await writeGroups(raw)
      await aggregateCatalog.refresh()
      return { groups: groupsOf(readAggregateSettingsSync()) }
    },
    /** Estimated credit spend per channel, for the composer strip. */
    creditsSpend: async (days: number | undefined) => await creditSpend(days),
    /**
     * Credits MEASURED as spent today, for the composer strip.
     *
     * cost-meter, not this plugin, owns the observation: it samples each pooled
     * account's balance and books the drop under the local day, so this figure
     * survives a restart and includes quota burned by anything else on the same
     * accounts. The strip prefers it over its own token-price estimate.
     */
    creditsToday: async () => await readCreditsToday(dshHome()),
    /**
     * The dashboard's credit history.
     *
     * `?days=N` and `?refresh=1` travel with the request; the caching lives here
     * rather than in the route, so the CLI and the card share one walk.
     */
    spendReport,
      /**
     * Relay state plus the gateway's model picker.
     *
     * The candidates come from the shim's own roster rather than a parallel
     * assembly here, so the card cannot offer a model the gateway would then
     * refuse — the exact drift the picker exists to prevent.
     */
    relayDocument,
    /**
     * Apply one patch from the card and answer with the fresh document.
     *
     * The write path mints a key when the card asks for a rotation and the user
     * has never had one: an enabled relay with no key would have to either refuse
     * everyone (so the switch silently does nothing) or accept everyone. Minting
     * one keeps "enabled" honest, and the card shows it so it can be pasted into
     * the other device.
     */
    saveRelay: async (patch: PoolWebRelayPatch): Promise<PoolWebRelayStatus> => {
      const current = readAggregateSettingsSync()
      const before = current.relay ?? {}
      // Rotation is `key: ''` — an empty key CLEARS in the store, so the new one
      // has to be minted here rather than passed through as an empty string.
      const key = patch.key === '' ? newRelayKey() : patch.key
      const wanted: Partial<RelaySetting> = {
        ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
        ...(patch.host === undefined ? {} : { host: patch.host }),
        ...(patch.port === undefined ? {} : { port: patch.port }),
        // Falling back to the stored key means a first-time enable does not
        // accidentally rotate and lock out a device the user already set up.
        key: key ?? before.key ?? newRelayKey(),
        // Passed through as written: an empty array is "share nothing", a
        // decision, not an absence. The store trims and de-duplicates on the way in.
        ...(patch.models === undefined ? {} : { models: patch.models }),
        ...(patch.modelsMode === undefined ? {} : { modelsMode: patch.modelsMode }),
      }
      await writeRelaySetting(wanted)
      // Re-evaluate the listener from what was actually persisted, not from the
      // patch: a port the store refused (out of range) must not leave the
      // relay listening where the user asked when the file says otherwise.
      await relay.sync()
      // The SAME document the GET answers with, not the bare listener status: the
      // card renders the write response as the new state, so an answer without the
      // roster blanked the model picker on every save — switch, address, key, or
      // the share list itself.
      return relayDocument()
    },
      })
      recordStartupNote('routes: status family ok')
    } catch (error: unknown) {
      recordStartupNote(`routes: status family FAILED: ${describeError(error)}`)
    }
  })
  api = {
    ...core,
    shim,
    get adapter() { return builtAdapter },
    async rescan() {
      const accounts = await core.pool.scan()
      ctx.logger.info?.(`dsh-xdpool: discovered ${accounts.length} account(s)`)
      // Also re-fetch the catalog. "Detect accounts again" is the button users
      // reach for when the model list looks wrong, and re-scanning accounts
      // alone could never fix a list that had fallen back to the static table —
      // so the obvious remedy silently did nothing.
      await seedCatalog()
      invalidateCatalog()
      return accounts.length
    },
    async status(includeCredits = false) {
      return buildStatus({
        pool: core.pool,
        catalog: core.catalogs.cn,
        client: core.client,
        shim: shimInfo('cn'),
        includeCredits,
      })
    },
    resetCooldowns() {
      core.pool.resetCooldowns()
    },
  }
  // Start the automation last, once every runtime object exists: a tick firing
  // immediately must not find a half-applied core. The scheduler no-ops while
  // `enabled` is false, so this is safe on an install that never opened the card.
  core.scheduler.start()
  // The vendored free-channel pack (thirteen login channels).
  //
  // Mounted on a fiber of its own, gated on the three services its exported
  // `inject` declares. Passing our ctx straight through would register the pack
  // eagerly on services we already hold but which the host may not have provided
  // by the time we run, and a throw here would take the account pool down with
  // it. Cordis resolves the gate, so the mount happens exactly when
  // `credentials`, `commands` and `llm` are all live, and a composition that
  // never provides `commands` simply loses the channels — the same trade every
  // optional service in this plugin already makes.
  //
  // `stopped` is captured rather than read: the pack's `apply` is synchronous and
  // installs its own effects on the scoped fiber, so mounting one after this
  // plugin has been torn down would leave it running with nothing to unhook it.
  let channels: MountedChannelPack = { state: () => ({ state: 'pending' }) }
  channelsPackHandle = channels
  ctx.inject(['credentials', 'commands'], (scoped) => {
    // The `llm` gate is the plugin's own, already resolved before `apply` was
    // called — so only the two the pack adds are requested here. A composition
    // that never provides `commands` simply never runs this fiber, and the
    // channels stay `pending` rather than reporting a failure the host cannot act
    // on.
    //
    // `stopped` gates the mount itself, not just the log: the pack's `apply` is
    // synchronous and installs its own effects on the fiber, so mounting after
    // teardown would leave thirteen adapters running with nothing to unhook them.
    const mount = async (): Promise<void> => {
      const mounted = await mountChannelPack(
        scoped,
        ctx.logger,
        () => current().distribution ?? 'priority',
        { isDisposed: () => stopped },
      )
      if (stopped) {
        mounted.dispose?.()
        return
      }
      channels = mounted
      channelsPackHandle = mounted
    }
    void mount()
      .catch((error: unknown) => {
        if (stopped) return
        ctx.logger.warn(`[xdpool] free-channel pack unavailable (${error instanceof Error ? error.message : String(error)})`)
        channels = {
          state: () => ({
            state: 'unavailable',
            reason: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
          }),
        }
      })
      .finally(() => {
        // Whether this copy won the mount race or lost it, the accounts the user
        // signed in through the scan-login page live in the SAME pool — the two
        // plugins vendor one identical pack, and whichever registered the cordis
        // service first owns it. So the wiring is attempted either way, and a
        // loss is not an error: it is just another reader of the same object.
        if (stopped) return
        // `scoped`, not `ctx`: the pack runs on this injected fiber and
        // `ctx.provide('accountPool', …)` publishes into THAT fiber's service
        // store. Cordis scopes the store per isolate, so reading it from the
        // outer apply ctx finds nothing — and the pool then silently keeps
        // serving only the desktop credentials, which is exactly how the scanned
        // accounts went missing while the channel cards still rendered.
        packPoolGetter = () => readPackAccountPool(scoped)
        void adoptChannelPackAccounts(scoped, core.pool, ctx.logger)
      })
  })
  // Register once BOTH loopback listeners hold a port: each adapter reads its
  // shim origin at construction time, so neither can be built any earlier.
  void Promise.all([shims.cn.ready, shims.global.ready])
    .then(async () => {
      if (stopped) return
      recordStartupNote(`both shims ready cn=${shims.cn.baseUrl()} global=${shims.global.baseUrl()}; entering registration`)
      /**
       * Optional channel adapters may collide with a dedicated connector that
       * already owns the same provider id (#288). Skip only the host's explicit
       * duplicate conflict, leaving the incumbent and every other registration
       * alone; any other failure still reaches the rollback path below.
       */
      const registerOptional = <A extends LlmAdapter>(
        ids: readonly string[],
        adapter: A,
      ): AdapterHandle | undefined =>
        registerOptionalAdapter(
          (providers, candidate) => ctx.llm.registerAdapter(providers, candidate),
          ids,
          adapter,
          () => {
            ctx.logger.warn(`dsh-xdpool: optional adapter skipped (incumbent kept): ${ids.join(', ')}`)
            recordStartupNote(`adapter skipped (incumbent kept): ${ids.join(',')}`)
          },
        )
      try {
        // One adapter per region. Each provider is bound to its own account
        // slice of the pool (see the `region` argument on `pool.acquire`), so a
        // CN request can never be served by a global account and vice versa —
        // the two gateways are not interchangeable.
        const adaptersByRegion = {
          cn: createWorkBuddyAdapter({
            ctx,
            shim: shims.cn,
            catalog: core.catalogs.cn,
            providerId: POOL_PROVIDER_BY_REGION.cn,
            displayName: POOL_NAME_BY_REGION.cn,
            /**
             * 池里没有这个区域的账号时，不发布任何模型 —— issue #204。
             *
             * 之前会照发内置目录，于是没登录的人也看到一整组 WorkBuddy 模型，
             * 点任何一个都只会失败。区域按账号自己的 domain 判定，和池子的
             * 选号逻辑用同一个函数。
             */
            hasAccounts: () => core.pool.list('cn').length > 0,
            /* 两条 pool lane 的图像开关走区域选择（见 `catalog.visible()`），
               这里传的是同一份 getter：字典为空时它返回 undefined，行为不变。 */
            imageOverride: imageOverrideForProvider,
          }),
          global: createWorkBuddyAdapter({
            ctx,
            shim: shims.global,
            catalog: core.catalogs.global,
            providerId: POOL_PROVIDER_BY_REGION.global,
            displayName: POOL_NAME_BY_REGION.global,
            /**
             * 池里没有这个区域的账号时，不发布任何模型 —— issue #204。
             *
             * 之前会照发内置目录，于是没登录的人也看到一整组 WorkBuddy 模型，
             * 点任何一个都只会失败。区域按账号自己的 domain 判定，和池子的
             * 选号逻辑用同一个函数。
             */
            hasAccounts: () => core.pool.list('global').length > 0,
            imageOverride: imageOverrideForProvider,
          }),
          // The third lane: providers the user holds a key for. It reuses the CN
          // shim's loopback (the composite model id in the request is what
          // selects an upstream) but keeps its OWN catalog and its own provider
          // id, so a third-party failure never touches the pool's cooldown table.
          aggregate: createWorkBuddyAdapter({
            ctx,
            shim: shims.cn,
            catalog: aggregateCatalog,
            providerId: XDPOOL_AGGREGATE_PROVIDER,
            displayName: '聚合渠道',
            // `XD apixd` has a group of its own (below), so this one names its
            // complement. Chains stay here: a chain is a route over several
            // vendors, and one of its members may well be apixd — filtering the
            // member list would silently break it.
            aggregateRows: catalog => [
              ...catalog.rowsExceptVendor(APIXD_PROVIDER_ID),
              ...catalog.comboRows(),
            ],
            imageOverride: imageOverrideForProvider,
          }),
          /**
           * `XD apixd`, as its own picker group.
           *
           * WHY A FOURTH REGISTRATION RATHER THAN A ROW IN THE AGGREGATE GROUP
           *
           * apixd is the one aggregate vendor whose rows are maintained here: a
           * per-selling-group rate (`· x0.09`) and a single-account rule. In a
           * seventy-vendor list that read as one more anonymous row with a
           * number nobody could attribute. As its own group the header says
           * `APIXD` once, and the rows can drop both the vendor prefix and the
           * ` · apixd` suffix they were carrying.
           *
           * Nothing about routing changes: the rows still publish
           * `apixd/<model>`, the shim still parses that prefix, and both groups
           * share `shims.cn` exactly as `free` already does.
           */
          apixd: createWorkBuddyAdapter({
            ctx,
            shim: shims.cn,
            catalog: aggregateCatalog,
            providerId: XDPOOL_APIXD_PROVIDER,
            displayName: 'APIXD',
            aggregateRows: catalog => catalog.rowsOfVendor(APIXD_PROVIDER_ID),
            bareVendorName: true,
            /**
             * No key, no group — the same rule the two pool lanes follow (#204).
             *
             * An empty `APIXD` heading in the picker would read as "this vendor
             * is configured and broken", which is exactly the state a machine
             * that never bound an apixd key is NOT in.
             */
            hasAccounts: () => aggregateCatalog.rowsOfVendor(APIXD_PROVIDER_ID).length > 0,
            imageOverride: imageOverrideForProvider,
          }),
          // The免密 lane: a pooled gateway credential with a per-session quota.
          // Its own provider id keeps that shared quota out of the pool's cooldown
          // table and its tokens out of the pool's usage panel.
          free: createWorkBuddyAdapter({
            ctx,
            shim: shims.cn,
            catalog: core.catalogs.cn,
            providerId: XDPOOL_FREE_PROVIDER,
            displayName: EXTRA_LANE_NAMES.free,
            extraRows: () => freeCatalog.current(),
            imageOverride: imageOverrideForProvider,
          }),
        } as const
        // The disposer the host hands back from `registerAdapter` also carries
        // `replace(routes)`. That is the ONLY way a plugin can make the host
        // publish `llm/adapters-updated`: the event is emitted from the host's
        // own `commitRoutes`, which no plugin can reach. Re-registering under
        // the same identities is the documented shape of "these routes are now
        // served by a rebuilt adapter".
        let releaseAdapterCn: AdapterHandle | undefined
        let releaseAdapterGlobal: AdapterHandle | undefined
        let releaseAdapterAggregate: AdapterHandle | undefined
        let releaseAdapterApixd: AdapterHandle | undefined
        let releaseAdapterFree: AdapterHandle | undefined
        let releaseAdapterDoubao: AdapterHandle | undefined
        let releaseAdapterMarvis: AdapterHandle | undefined
        /**
         * The channels this plugin serves itself.
         *
         * Declared in the SAME scope that registers them, so the disposers are reachable from
         * both the registration block and the sign-in refresh.
         */
        let releaseAdapterAstudio: AdapterHandle | undefined
        let releaseAdapterAccio: AdapterHandle | undefined
        let releaseAdapterMonkeycode: AdapterHandle | undefined
        let releaseAdapterMonkeycodeIntl: AdapterHandle | undefined
        let releaseAdapterBaizhi: AdapterHandle | undefined
        let releaseAdapterAutoclaw: AdapterHandle | undefined
        let releaseAdapterAutoclawCn: AdapterHandle | undefined
        let releaseDirectory: (() => void) | undefined
        // Adapters first, in a try of their own, and ONLY THEN the directory.
        //
        // `registerConfigurableProviders` is all-or-nothing: the host validates
        // the whole array inside one `commit` loop and throws on the first entry
        // that fails (`dsh-llm/lib/index.js`, `registerConfigurableProviders`),
        // so one rejected entry costs all five providers their picker entry.
        // Doing this in a single try made the release `finally` unwind the
        // adapters along with it — a rejected directory left the card mounted and
        // every model gone. Registering the adapters separately means a
        // directory rejection now costs the settings entry alone and the models
        // keep being served.
        try {
          /**
           * BOTH registrations stay — the de-duplication has to be done the other way (2.7.7).
           *
           * 2.7.2 dropped these two to remove the duplicate picker groups, on the theory that the
           * scan-login lanes (`buddy` / `workbuddy`) served the same accounts. They do not: those
           * lanes read the PACK's account pool, which is empty unless the user signed in through
           * the channel card. An account that arrived by reading the desktop client lives only in
           * this plugin's pool, so removing these registrations made its models vanish entirely
           * — the picker showed the pack's hard-coded fallback rows, or nothing at all.
           *
           * The duplicate-group problem is real, and it is fixed in `channelListableAsRows`: the
           * pack lanes are hidden from OUR model listings instead, so the picker groups come from
           * the registrations that actually hold the accounts.
           */
          releaseAdapterCn = ctx.llm.registerAdapter(
            [POOL_PROVIDER_BY_REGION.cn],
            adaptersByRegion.cn.adapter,
          )
          releaseAdapterGlobal = ctx.llm.registerAdapter(
            [POOL_PROVIDER_BY_REGION.global],
            adaptersByRegion.global.adapter,
          )
          releaseAdapterAggregate = ctx.llm.registerAdapter(
            [XDPOOL_AGGREGATE_PROVIDER],
            adaptersByRegion.aggregate.adapter,
          )
          releaseAdapterApixd = ctx.llm.registerAdapter(
            [XDPOOL_APIXD_PROVIDER],
            adaptersByRegion.apixd.adapter,
          )
          // The free lane registers in the SAME try as the three pool adapters,
          // deliberately. It is the same kind of thing — a pi-ai provider over
          // the same loopback shim — so if it cannot be created the plugin is no
          // longer in a state it should advertise at all, and letting three
          // through would only hide that.
          releaseAdapterFree = ctx.llm.registerAdapter(
            [XDPOOL_FREE_PROVIDER],
            adaptersByRegion.free.adapter,
          )
          /**
           * Doubao, registered the same way every other channel is.
           *
           * The lane over HTTP is not enough: the model PICKER reads the host's adapter
           * registry, so a signed-in Doubao account with ten models enabled appeared nowhere in
           * the list. This is the registration the pack performs for each of its own channels.
           */
          releaseAdapterDoubao = registerOptional(
            [DOUBAO_PROVIDER_ID],
            new DoubaoHostAdapter({
              session: () => doubaoSession,
              /**
               * Issue #196: the card's ticks reach the picker through this read.
               *
               * A native `LlmAdapter` is asked for its models on every catalogue
               * build (`LlmRuntime.listModels` → `adapter.listModels`), so a
               * settings change is visible without re-registering anything —
               * unlike the pi-ai lanes, which need `invalidateCatalog`.
               */
              disabled: () => current().doubaoDisabledModels,
              /** 「全关」 — an explicit state, not a long disable-list. */
              hideAll: () => current().doubaoHideAllModels === true,
              /** 逐模型的图像开关（与其它渠道同一份设置）。 */
              imageOverride: () => imageOverrideForProvider(DOUBAO_PROVIDER_ID),
            }),
          )
          /**
           * Marvis, the fifteenth channel.
           *
           * Its account is an OAuth session rather than a cookie jar, and the gateway wants a
           * device fingerprint on every request — neither fits the pack's generic flow, so it is
           * served here like Doubao is.
           */
          releaseAdapterMarvis = registerOptional(
            [MARVIS_PROVIDER_ID],
            new MarvisHostAdapter({
              account: () => defaultMarvisAccount(),
              accounts: () => readMarvisAccounts(),
              softCapTokens: () => current().marvisSoftCapTokens ?? 0,
              /** 每次请求现读：卡片上改完立刻生效，不必重启宿主。 */
              firstLine: () => ({
                mode: current().marvisFirstLineMode ?? 'off',
                text: current().marvisFirstLineText ?? '',
              }),
              /** 每次请求现读；改设置立刻生效。 */
              uskeyMode: () => current().marvisUskeyMode ?? 'auto',
              /**
               * 卡片上取消勾选的模型：`listModels()` 过滤、`stream()` 拒绝。
               * 以 getter 传入的理由同 `uskeyMode` —— 卡片改完不必重启宿主。
               */
              disabled: () => current().marvisDisabledModels ?? [],
              /** 逐模型的图像开关；`describe()` 是选择器与附件准入共用的那一处。 */
              imageOverride: () => imageOverrideForProvider(MARVIS_PROVIDER_ID),
              /** 原生签名失败的诊断日志。 */
              log: (message: string) => { ctx.logger.warn(`dsh-xdpool: ${message}`) },
              /**
               * Durable images are bytes in the host attachment store, not URLs. Marvis accepts
               * only `image_url` parts carrying a `data:image/…;base64` URL, so the normalized
               * bytes are read here and encoded once.
               *
               * Resolved per call rather than captured: the store is a host service and a
               * re-registration must not keep a stale reference.
               */
              readImage: async (ref) => {
                const id = ref.attachmentId
                if (typeof id !== 'string' || id === '') return undefined
                const store = ctx.get('attachments') as {
                  readImage?: (reference: never, signal?: AbortSignal) => Promise<{ data?: Uint8Array } | undefined>
                } | undefined
                if (store === undefined || typeof store.readImage !== 'function') return undefined
                try {
                  const image = await store.readImage(ref as never, AbortSignal.timeout(20_000))
                  const bytes = image?.data
                  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return undefined
                  const mediaType = typeof ref.mediaType === 'string' && ref.mediaType.startsWith('image/')
                    ? ref.mediaType
                    : 'image/png'
                  return `data:${mediaType};base64,${Buffer.from(bytes).toString('base64')}`
                } catch {
                  return undefined
                }
              },
            }),
          )
          /**
           * AStudio, the sixteenth channel.
           *
           * Its gateway address and api_key both travel with the credentials, which is why the
           * adapter resolves an endpoint per call instead of holding a base URL.
           */
          releaseAdapterAstudio = registerOptional(
            [ASTUDIO_PROVIDER_ID],
            new AstudioHostAdapter({ account: () => defaultAstudioAccount() }),
          )
          /**
           * Accio, the nineteenth channel.
           *
           * Its wire is Gemini-shaped with the token in the body, so it has its own adapter
           * rather than sharing the OpenAI-shaped one.
           */
          releaseAdapterAccio = registerOptional(
            [ACCIO_PROVIDER_ID],
            new AccioHostAdapter({ credential: () => defaultAccioCredential() }),
          )
          /** MonkeyCode, both sites: an Anthropic-shaped gateway behind a session cookie. */
          releaseAdapterMonkeycode = registerOptional(
            [MONKEYCODE_CN.id],
            new MonkeycodeHostAdapter({ site: MONKEYCODE_CN, credential: () => monkeycodeCredentialFor(MONKEYCODE_CN.id) }),
          )
          releaseAdapterMonkeycodeIntl = registerOptional(
            [MONKEYCODE_INTL.id],
            new MonkeycodeHostAdapter({ site: MONKEYCODE_INTL, credential: () => monkeycodeCredentialFor(MONKEYCODE_INTL.id) }),
          )
          /** 百智云, the twenty-third channel: Anthropic wire, daily credit behind a PoW. */
          releaseAdapterBaizhi = registerOptional(
            [BAIZHI_PROVIDER_ID],
            new BaizhiHostAdapter({ credential: () => defaultBaizhiCredential() }),
          )
          /** AutoClaw, both sites: a signed gateway with a five-bucket wallet. */
          releaseAdapterAutoclaw = registerOptional(
            [AUTOCLAW_INTL.id],
            new AutoclawHostAdapter({ site: AUTOCLAW_INTL, credential: () => autoclawUsableCredentialFor(AUTOCLAW_INTL.id) }),
          )
          releaseAdapterAutoclawCn = registerOptional(
            [AUTOCLAW_CN.id],
            new AutoclawHostAdapter({ site: AUTOCLAW_CN, credential: () => autoclawUsableCredentialFor(AUTOCLAW_CN.id) }),
          )
          /**
           * A sign-in must reach the picker without a restart.
           *
           * These adapters re-read their store on every `listModels`, but the HOST caches the
           * model list per provider and only rebuilds it when the route set is re-committed.
           * Calling `replace` with the unchanged id is the documented way to say "this route is
           * served by a rebuilt adapter" — it publishes `llm/adapters-updated`, which is what
           * refreshes every open view. Without it a freshly signed-in channel stays invisible
           * until DSH restarts, which is exactly the complaint that started this whole batch.
           */
          const refreshOwnAdapters = createCoalescedAdapterRefresher([
            { handle: () => releaseAdapterMarvis, providers: [MARVIS_PROVIDER_ID] },
            { handle: () => releaseAdapterAstudio, providers: [ASTUDIO_PROVIDER_ID] },
            { handle: () => releaseAdapterBaizhi, providers: [BAIZHI_PROVIDER_ID] },
            { handle: () => releaseAdapterAccio, providers: [ACCIO_PROVIDER_ID] },
            { handle: () => releaseAdapterMonkeycode, providers: [MONKEYCODE_CN.id] },
            { handle: () => releaseAdapterMonkeycodeIntl, providers: [MONKEYCODE_INTL.id] },
            { handle: () => releaseAdapterAutoclaw, providers: [AUTOCLAW_INTL.id] },
            { handle: () => releaseAdapterAutoclawCn, providers: [AUTOCLAW_CN.id] },
          ], { isCancelled: () => ownAdapterRefresherSlot.current !== refreshOwnAdapters })
          ownAdapterRefresherSlot.current = refreshOwnAdapters
        } catch (error: unknown) {
          // An adapter that cannot be created is not survivable — the picker
          // would advertise a provider with nothing behind it — so this is the
          // one path that still unwinds everything and gives up.
          ctx.logger.error('dsh-xdpool: adapter registration failed', error)
          recordStartupNote(`adapters REJECTED: ${describeError(error)}`)
          releaseAdapterHandles([
            releaseAdapterCn,
            releaseAdapterGlobal,
            releaseAdapterAggregate,
            releaseAdapterApixd,
            releaseAdapterFree,
            releaseAdapterDoubao,
            releaseAdapterMarvis,
            releaseAdapterAstudio,
            releaseAdapterAccio,
            releaseAdapterMonkeycode,
            releaseAdapterMonkeycodeIntl,
            releaseAdapterBaizhi,
            releaseAdapterAutoclaw,
            releaseAdapterAutoclawCn,
          ])
          return
        }
        try {
          // Both entries go in ONE call: the host mounts a single configuration
          // form for the pair, sharing the plugin settings section. Registering
          // them one at a time left the second call reading a registry entry the
          // first had not finished creating (the `reading 'get'` failure).
          releaseDirectory = ctx.llm.registerConfigurableProviders([
            {
              provider: POOL_PROVIDER_BY_REGION.cn,
              displayName: POOL_NAME_BY_REGION.cn,
              settingsNs: XDPOOL_SETTINGS_NS,
              settingsPath: [],
              declared: false,
            },
            {
              provider: POOL_PROVIDER_BY_REGION.global,
              displayName: POOL_NAME_BY_REGION.global,
              settingsNs: XDPOOL_SETTINGS_NS,
              settingsPath: [],
              declared: false,
            },
            {
              // No settings form: every aggregate provider's key lives in the
              // plugin's own store file, so the host has nothing to render and
              // mounting an empty form would only invite the user to look for it.
              provider: XDPOOL_AGGREGATE_PROVIDER,
              displayName: '聚合渠道',
              settingsNs: XDPOOL_SETTINGS_NS,
              settingsPath: [],
              declared: false,
            },
            {
              // Grouped so the picker shows the免密 lane beside the pool rather
              // than folding it in: the rows come from a different gateway and
              // spend a different quota, and a user who cannot tell them apart
              // cannot tell which one answered.
              provider: XDPOOL_FREE_PROVIDER,
              displayName: EXTRA_LANE_NAMES.free,
              settingsNs: XDPOOL_SETTINGS_NS,
              settingsPath: [],
              declared: false,
            },
          ])
        } catch (error: unknown) {
          // Recoverable on purpose. The adapters above are already live and the
          // catalog answer below is installed independently, so the plugin keeps
          // serving models with no settings form to mount — the user sees a
          // working provider in the picker and can fix the settings entry later,
          // instead of a mounted card with an empty picker.
          ctx.logger.error('dsh-xdpool: configurable-provider directory rejected; models will still be served', error)
          recordStartupNote(`directory REJECTED: ${describeError(error)}`)
        }
        // The rename note goes in the trace, not the log.
        //
        // The only thing a rename can break that the plugin cannot fix itself is
        // a default model pinned to a pre-rename provider id — that pin lives in
        // the host profile's own settings, which this plugin must not edit. The
        // picker would simply show the old id as unavailable, and nothing else
        // in the running system would say why. One line in the trace file turns
        // that into a named file and a named replacement.
        recordStartupNote(describeProviderIdRename())
        builtAdapter = adaptersByRegion.cn
        /**
         * `xd apixd`'s per-group lanes (one loopback shim + one adapter each).
         *
         * WHY THE MAP EXISTS BEFORE THE INVALIDATOR
         *
         * `invalidateCatalog` below has to move these lanes too — a group whose
         * roster changed must republish — so the store it reads is declared
         * first, and the lanes register/unregister through {@link syncApixdLanes}.
         *
         * Composite ids stay `apixd/<model>`; the group is carried by which
         * loopback endpoint the adapter points at, so nothing a user saved before
         * the split has to be rewritten.
         */
        const apixdGroupLanes = new Map<number, {
          routeId: string
          invalidate: () => void
          release: () => void
        }>()
        // From here on a settings change can rebuild the picker. Until this line
        // runs, `invalidateCatalog` is the no-op seeded at the top of apply.
        invalidateCatalog = () => {
          adaptersByRegion.cn.invalidate()
          adaptersByRegion.global.invalidate()
          adaptersByRegion.aggregate.invalidate()
          adaptersByRegion.apixd.invalidate()
          adaptersByRegion.free.invalidate()
          // `invalidate()` only swaps the adapter's own snapshot. The host keeps
          // a second snapshot keyed by the identity of our `profiles` map, and
          // it is the host's copy the picker reads — so rebuilding here without
          // re-committing the routes leaves the visible list untouched. Asking
          // the handle to replace its (unchanged) route set is what makes the
          // host drop that cache and publish `llm/adapters-updated`, which is
          // also what refreshes every open client view.
          for (const [handle, routes] of [
            [releaseAdapterCn, [POOL_PROVIDER_BY_REGION.cn]],
            [releaseAdapterGlobal, [POOL_PROVIDER_BY_REGION.global]],
            [releaseAdapterAggregate, [XDPOOL_AGGREGATE_PROVIDER]],
            [releaseAdapterApixd, [XDPOOL_APIXD_PROVIDER]],
            [releaseAdapterFree, [XDPOOL_FREE_PROVIDER]],
          ] as const) {
            if (handle === undefined) continue
            try {
              handle.replace([...routes])
            } catch (error: unknown) {
              // A released registration throws REGISTRATION_DISPOSED. Reload
              // during teardown is ordinary, so this must not take the settings
              // apply down with it.
              ctx.logger.warn('dsh-xdpool: could not re-announce adapter routes', error)
            }
          }
          // The per-group `APIXD · <group>` lanes: same two steps, one iteration
          // per group. A lane whose group is gone is not in the map any more, so
          // nothing here can resurrect a heading whose key was deleted.
          for (const entry of apixdGroupLanes.values()) {
            try {
              entry.invalidate()
            } catch (error: unknown) {
              ctx.logger.warn('dsh-xdpool: could not re-announce an APIXD group lane', error)
            }
          }
        }
        // A stored provider (key added, provider switched off, model list pinned)
        // rewrites the aggregate roster. Without this the picker's three-region
        // count would only move on restart — the one failure mode the whole
        // stored-file design was chosen to avoid.
        // R3c（F05）：解除函数交给本实例的 effect，而不是随手丢弃 —— 与下面两个
        // 网关目录的订阅同一做法，卸载后目录再变化也不会去碰已释放的注册。
        ctx.effect(() => aggregateCatalog.onChange(() => {
          /**
           * The per-group lanes follow the same snapshot.
           *
           * This is also what saves the COLD START: `aggregateCatalog.refresh()`
           * is fire-and-forget, so the group ids may still be empty when the
           * startup pass runs. The first published snapshot arrives here, and the
           * lanes are opened from it — no restart, no extra timer.
           */
          syncApixdLanes()
          invalidateCatalog()
        }))
        /**
         * …and the same for the one lane that writes `aggregate.json` OUTSIDE
         * the settings routes.
         *
         * `xd apixd` adopts a key inside the portal module (a created key, or a
         * `reconcileKeyOwnership` drop on an ordinary card read), so none of the
         * paths above ever runs for it: the roster stayed at whatever startup
         * built — typically nothing, because no key existed then. That is the
         * whole "I bound an apixd key and DSH still cannot see its models"
         * report, and it needs no new cache: `refresh()` reads the store, and
         * `onChange` above publishes the difference to the host.
         */
        ctx.effect(() => onApixdBindingChanged(() => {
          void aggregateCatalog.refresh().then(
            () => {
              // Refresh first, THEN reconcile the lanes: a new key for a new group
              // has to have its rows before its heading can be registered, and a
              // deleted key's heading must be retired after the roster moved.
              syncApixdLanes()
              invalidateCatalog()
            },
            (error: unknown) => {
              ctx.logger.warn('dsh-xdpool: aggregate roster refresh after a binding change failed', error)
            },
          )
        }))
        /**
         * One catch-up round for the installs this version inherits.
         *
         * A user who bound an apixd key before this ran will never create or
         * delete another one, so no adoption path would ever publish their
         * roster: they would keep seeing the registry's five seed models. The
         * read happens only while `discovered` is empty, so a normal start makes
         * no upstream call at all — and the subscription above is already in
         * place, so the rows land in the picker without a second restart.
         */
        if (apixdModelsStale()) {
          void syncApixdModels().catch((error: unknown) => {
            ctx.logger.warn('dsh-xdpool: apixd model roster sync at startup failed', error)
          })
        }
        /**
         * The two gateway catalogues get the same treatment, which they never had.
         *
         * `applyConfigFromSource` now invalidates on every settings apply (see the
         * note there), but a catalogue can also move WITHOUT a settings write: the
         * startup seed and every "refetch models" land through
         * `updateFromUpstream`, and an account swap re-seeds it. Those paths reach
         * the host through this subscription instead of through a settings event.
         *
         * Registered through `ctx.effect` so a plugin reload disposes them: the
         * aggregate and free subscriptions above hand their disposer away, which
         * leaks one listener per reload. New subscriptions do not repeat that.
         */
        for (const catalog of [core.catalogs.cn, core.catalogs.global]) {
          ctx.effect(() => catalog.onChange(() => {
            invalidateCatalog()
          }))
        }
        // The same for the free lane: its roster is read live, so a
        // listing that lands after startup has to be able to move the picker
        // without a restart. This is also what makes a failed refresh honest —
        // the rows are kept, so the picker keeps them.
        ctx.effect(() => freeCatalog.onChange(() => {
          invalidateCatalog()
        }))
        /**
         * Register, refresh or retire one `APIXD · <group>` lane per bound group.
         *
         * Each lane is a full provider: its own loopback shim (so the group is
         * carried by the ENDPOINT, never by the model id) and its own adapter (so
         * the picker draws a heading of its own). The shim is scoped with
         * `onlyKeyTails`, which is what makes a group's turns use that group's
         * keys and nothing else.
         *
         * IDEMPOTENT BY CONSTRUCTION. It is called on every binding change, on
         * every catalog refresh and once at startup, so it diffs against the map
         * instead of rebuilding: an unchanged group keeps its listener and its
         * handle (a rebuilt listener per settings apply would leak a port each
         * time), and a retired group closes BOTH.
         */
        function syncApixdLanes(): void {
          const settings = readAggregateSettingsSync()
          const apixd = settings.providers?.[APIXD_PROVIDER_ID]
          const openLane = (groupId: number): { routeId: string; invalidate: () => void; release: () => void } => {
            const groupKey = String(groupId)
            const declared = apixd?.groupNames?.[groupKey]?.trim() ?? ''
            const title = declared === '' ? `APIXD · #${groupKey}` : `APIXD · ${declared}`
            const routeId = `${XDPOOL_APIXD_PROVIDER}-g${groupKey}`
            // The view, not the whole catalog: a group's shim must refuse an id
            // that belongs to another group, so `find()` answers only its rows.
            const view = aggregateCatalog.groupView(groupId)
            const groupShim = createWorkBuddyShim({
              pool: core.pool,
              client: core.client,
              catalog: core.catalogs.cn,
              logger: ctx.logger,
              region: 'cn',
              usageRecorder,
              sessionRoutes,
              aggregate: {
                // Cast at the boundary: `groupView` implements the four methods
                // the shim actually calls, and nothing else claims to be a
                // catalog, so the narrower type is the honest one here.
                catalog: view as unknown as AggregateCatalog,
                readStore: () => readAggregateSettingsSync(),
                onlyKeyTails: () => readAggregateSettingsSync().providers?.[APIXD_PROVIDER_ID]?.groupKeys?.[groupKey],
              },
            })
            let lane: ReturnType<typeof createWorkBuddyAdapter> | undefined
            let handle: AdapterHandle | undefined
            let released = false
            /**
             * THE SHIM LISTENS ASYNCHRONOUSLY, and the adapter reads its address
             * while being built (`toAggregateModel` → `shim.baseUrl()`).
             *
             * Building the adapter in the same tick threw "workbuddy shim has no
             * listening address" for every group, which is exactly what the
             * picker reported as「暂无可用模型」— the lane never registered, so the
             * heading had no models behind it. The three static lanes have always
             * awaited `shim.ready` before their adapters; these did not. Hence:
             * create the shim now (a lane must be releasable the moment it is in
             * the map), publish the adapter once it is listening.
             */
            void groupShim.ready.then(() => {
              if (released) return
              try {
                lane = createWorkBuddyAdapter({
                  ctx,
                  shim: groupShim,
                  catalog: view as unknown as AggregateCatalog,
                  providerId: routeId,
                  displayName: title,
                  aggregateRows: () => view.providerRows(),
                  // The heading already says `APIXD · <group>`, so the row name is
                  // the label alone — no vendor prefix, no ` · apixd` suffix.
                  bareVendorName: true,
                  imageOverride: imageOverrideForProvider,
                  hasAccounts: () => aggregateCatalog.groupRows(groupId).length > 0,
                })
                handle = ctx.llm.registerAdapter([routeId], lane.adapter)
                recordStartupNote(`apixd group lane ready: ${title} route=${routeId}`)
              } catch (error: unknown) {
                // A lane that cannot be created must not take the other lanes —
                // or the whole plugin — down with it: the rest still serve.
                ctx.logger.warn(`dsh-xdpool: APIXD group lane "${title}" could not be registered`, error)
                recordStartupNote(`apixd group lane FAILED: ${title}: ${describeError(error)}`)
                void groupShim.close().catch(() => { /* nothing was published */ })
              }
            }).catch((error: unknown) => {
              ctx.logger.warn(`dsh-xdpool: APIXD group lane "${title}" never started listening`, error)
              recordStartupNote(`apixd group lane FAILED: ${title}: ${describeError(error)}`)
              void groupShim.close().catch(() => { /* nothing was published */ })
            })
            return {
              routeId,
              invalidate: () => {
                // Nothing to re-announce until the adapter exists; the first
                // `ready` pass builds it from the snapshot current at that moment.
                if (released || lane === undefined) return
                lane.invalidate()
                handle?.replace([routeId])
              },
              release: () => {
                released = true
                try {
                  handle?.()
                } catch {
                  // Already disposed by a plugin reload: ordinary.
                }
                void groupShim.close().catch((error: unknown) => {
                  ctx.logger.warn('dsh-xdpool: closing an APIXD group lane failed', error)
                })
              },
            }
          }
          const diff = reconcileApixdLanes(apixdGroupLanes, aggregateCatalog.apixdGroupIds(), openLane)
          for (const groupId of diff.removed) recordStartupNote(`apixd group lane retired: #${String(groupId)}`)
        }
        syncApixdLanes()
        /** Release everything the providers registered, once. */
        const releaseProviders = (): void => {
          ownAdapterRefresherSlot.current = undefined
          for (const entry of [...apixdGroupLanes.values()]) entry.release()
          apixdGroupLanes.clear()
          releaseAdapterHandles([
            releaseAdapterCn,
            releaseAdapterGlobal,
            releaseAdapterAggregate,
            releaseAdapterApixd,
            releaseAdapterFree,
            releaseAdapterDoubao,
            releaseAdapterMarvis,
            releaseAdapterAstudio,
            releaseAdapterAccio,
            releaseAdapterMonkeycode,
            releaseAdapterMonkeycodeIntl,
            releaseAdapterBaizhi,
            releaseAdapterAutoclaw,
            releaseAdapterAutoclawCn,
            releaseDirectory,
          ])
        }
        try {
          ctx.effect(() => releaseProviders)
        } catch {
          // The plugin was disposed while registering; release immediately.
          releaseProviders()
        }
        // The model picker asks the host for a provider's catalog; answering
        // here (rather than only from the adapter's static snapshot) is what
        // makes a saved selection visible without a restart. Each region answers
        // from its own catalog — the two gateways do not advertise the same
        // roster, so one shared list would serve the wrong models to one of them.
        ctx.llm.registerModelDiscovery(XDPOOL_SETTINGS_NS, async (request: { provider?: string }) => {
          // The free lane's mapper: the picker asks for a flat shape and the
          // roster already carries the fields it wants. Narrowed rather than cast
          // so a new field on the row has to be accounted for.
          if (request.provider === XDPOOL_FREE_PROVIDER) {
            return freeCatalog.current().map(row => ({
              id: row.modelId,
              name: row.name,
              contextWindow: row.contextWindow,
              maxTokens: row.maxOutput,
              inputModalities: row.vision ? ['text', 'image'] : ['text'],
            }))
          }
          if (request.provider === XDPOOL_AGGREGATE_PROVIDER) {
            // Both row kinds answer here: a chain is a route the user can pick
            // directly, so hiding it from the picker would make it reachable only
            // by typing its id. The shared fields are read off a union rather than
            // cast, so a new field on either kind has to be accounted for.
            //
            // The apixd rows are absent because this route no longer SERVES
            // them — see the `xdpool-apixd` branch below. Answering with the
            // whole lane here would list every apixd model in both groups.
            return [
              ...aggregateCatalog.rowsExceptVendor(APIXD_PROVIDER_ID),
              ...aggregateCatalog.comboRows(),
            ].map(row => ({
              id: row.id,
              name: row.name,
              contextWindow: row.contextWindow,
              maxTokens: row.maxOutputTokens,
              inputModalities: row.supportsImages ? ['text', 'image'] : ['text'],
            }))
          }
          if (request.provider === XDPOOL_APIXD_PROVIDER) {
            // Same rows as the adapter, and the same bare label: this route is
            // how the picker asks for a provider's catalogue, so answering with
            // the prefixed `XD apixd … · apixd` form here would undo the split
            // in the one place the user actually reads.
            return aggregateCatalog.rowsOfVendor(APIXD_PROVIDER_ID).map(row => ({
              id: row.id,
              name: row.label,
              contextWindow: row.contextWindow,
              maxTokens: row.maxOutputTokens,
              inputModalities: row.supportsImages ? ['text', 'image'] : ['text'],
            }))
          }
          /**
           * One `APIXD · <group>` lane. Its rows carry the same composite ids as
           * every other group, because the group lives in the route, not the id;
           * the label is the group's own (rate only where the group charges ¥).
           */
          if (request.provider !== undefined && request.provider.startsWith(`${XDPOOL_APIXD_PROVIDER}-g`)) {
            const groupId = Number.parseInt(request.provider.slice(`${XDPOOL_APIXD_PROVIDER}-g`.length), 10)
            return (Number.isSafeInteger(groupId) ? aggregateCatalog.groupRows(groupId) : []).map(row => ({
              id: row.id,
              name: row.label,
              contextWindow: row.contextWindow,
              maxTokens: row.maxOutputTokens,
              inputModalities: row.supportsImages ? ['text', 'image'] : ['text'],
            }))
          }
          if (request.provider !== XDPOOL_PROVIDER
            && request.provider !== XDPOOL_GLOBAL_PROVIDER) return []
          const region = request.provider === XDPOOL_GLOBAL_PROVIDER ? 'global' : 'cn'
          return core.catalogs[region].visible().map(model => ({
            id: model.id,
            name: model.name,
            contextWindow: model.contextWindow,
            maxTokens: model.maxOutputTokens,
            inputModalities: model.supportsImages ? ['text', 'image'] : ['text'],
          }))
        })
        ctx.logger.info?.(
          `dsh-xdpool: providers registered at cn=${shims.cn.baseUrl()} global=${shims.global.baseUrl()} aggregate=${aggregateCatalog.current().length} free=${freeCatalog.current().length} model(s)`,
        )
        recordStartupNote(
          `providers registered cn=${shims.cn.baseUrl()} global=${shims.global.baseUrl()} aggregate=${aggregateCatalog.current().length} free=${freeCatalog.current().length} model(s) directory=${releaseDirectory === undefined ? 'rejected' : 'mounted'}`,
        )
        // Refresh the live roster now that the picker can be rebuilt, so a listing
        // that lands replaces the static fallback without a restart.
        //
        // It needs its own rejection handler, for the reason the catalog seed
        // below documents: the host installs `installFailLoud`, which turns an
        // unhandled rejection into `exit(1)`. A free gateway that is simply
        // unreachable from this network must cost the免密 rows their freshness,
        // never the whole desktop.
        void freeCatalog.refresh().then(
          rows => {
            invalidateCatalog()
            ctx.logger.info?.(`dsh-xdpool: free lane serves ${rows.length} model(s)`)
            recordStartupNote(`free lane ready rows=${rows.length} live=${freeCatalog.updatedAt() !== undefined}`)
          },
          (error: unknown) => {
            ctx.logger.warn('dsh-xdpool: free lane listing failed', error)
            recordStartupNote(`free lane listing failed: ${describeError(error)}`)
          },
        )
      } catch (error: unknown) {
        ctx.logger.error('dsh-xdpool: provider registration failed', error)
        recordStartupNote(`registration FAILED: ${describeError(error)}`)
        return
      }
      /**
       * Refill today's usage from the pack's ledger before anything is served.
       *
       * `UsageRecorder` holds process memory, so a restart used to empty the usage panel
       * and the pool card — the card then printed "网关尚未上报 token 数", which was never
       * true: nothing had asked yet. The pack keeps a 90-day ledger on disk, so the same
       * day was already recorded and simply not read back.
       *
       * Best-effort and fire-and-forget: a ledger that cannot be read costs the panel its
       * pre-restart totals, never the plugin. It is deliberately not awaited — the first
       * request must not wait on a file read.
       */
      void backfillUsageFromLedger(dshHome(), usageRecorder, ctx.logger).catch((error: unknown) => {
        ctx.logger.warn?.('dsh-xdpool: usage backfill failed', error)
      })
      // Discover accounts; the fallback catalog already serves models meanwhile.
      if (stopped) return
      /**
       * What the host actually believes about one pool model's capabilities.
       *
       * The image gate, the token limits and the picker each read a different
       * snapshot; when they disagree the user sees "this model does not support
       * images" for a model the upstream serves with `supportsImages: true`.
       * Probing both the adapter's published list and the registry's resolve
       * path puts the three answers in one place instead of guessing which one
       * is stale.
       */
      const probeResolvedCapabilities = async (label: string): Promise<void> => {
        const modelId = 'deepseek-v4.1-flash'
        const rows = core.catalogs.cn.visible()
        const row = rows.find(model => model.id === modelId)
        const llm = ctx.llm as unknown as {
          listModels?: (provider: string) => Promise<readonly { id: string; inputModalities?: readonly string[] }[]>
          resolveModelInfo?: (provider: string, model: string) => Promise<{ inputModalities?: readonly string[] }>
        }
        let listed = 'n/a'
        try {
          const models = await llm.listModels?.(POOL_PROVIDER_BY_REGION.cn) ?? []
          listed = JSON.stringify(models.find(model => model.id === modelId)?.inputModalities ?? null)
        } catch (error: unknown) {
          listed = `error:${describeError(error)}`
        }
        let resolved = 'n/a'
        try {
          const info = await llm.resolveModelInfo?.(POOL_PROVIDER_BY_REGION.cn, modelId)
          resolved = JSON.stringify(info?.inputModalities ?? null)
        } catch (error: unknown) {
          resolved = `error:${describeError(error)}`
        }
        recordStartupNote(
          `capability probe [${label}] accounts=${core.pool.list('cn').length}`
          + ` catalogRows=${rows.length} catalogImages=${String(row?.supportsImages)}`
          + ` adapterList=${listed} resolved=${resolved}`,
        )
      }
      void core.pool.scan().then(
        accounts => {
          ctx.logger.info?.(`dsh-xdpool: ${accounts.length} WorkBuddy account(s) in rotation`)
          /**
           * Rebuild the model snapshots once the pool knows its accounts.
           *
           * Registration runs BEFORE this scan, so every `buildModels()` answered
           * `[]` (its `hasAccounts` gate: publishing models for a region with no
           * account would offer rows that cannot answer, #204). The picker still
           * listed models because it reads the live directory, but
           * `resolveModelInfo` — which the host's image gate and the token limits
           * use — answered from that empty snapshot as a text-only model. The
           * visible symptom: a pool model that upstream marks `supportsImages`
           * refused every image with `MODEL_DOES_NOT_SUPPORT_IMAGES`.
           *
           * Re-committing here makes the two snapshots agree as soon as accounts
           * land, instead of waiting for the next settings change or the model
           * catalog to be refreshed by something else.
           */
          invalidateCatalog()
          void probeResolvedCapabilities('after-scan')
        },
        (error: unknown) => {
          ctx.logger.warn('dsh-xdpool: account discovery failed', error)
        },
      )
      // Seed the live model catalog (with per-model credit multipliers and
      // reasoning levels) from the upstream; the static fallback covers an
      // offline upstream so the provider is never empty.
      //
      // The trailing `catch` is load-bearing, not tidiness: `scan()` rejects
      // whenever the WorkBuddy app cannot be located to open the credential
      // (`ENCRYPTED_CREDENTIAL`), and the `try` below covers only the per-region
      // loop. An unguarded rejection here is FATAL — the DSH host installs
      // `installFailLoud`, which turns any unhandled rejection into `exit(1)`,
      // so a missing app took the whole desktop down instead of degrading to
      // the static catalog. The sibling `void core.pool.scan().then(…)` above
      // already has a rejection handler; this one needs its own.
      void (async () => {
        // Seed each region from its OWN account and endpoint: the two gateways
        // advertise different rosters, so seeding both from accounts[0] gave the
        // global provider the CN model list (and vice versa). A region with no
        // signed-in account keeps its static fallback.
        await seedCatalog()
        invalidateCatalog()
        void probeResolvedCapabilities('after-seed')
      })().catch((error: unknown) => {
        ctx.logger.warn('dsh-xdpool: account catalog seed failed', error)
      })
    }, (error: unknown) => {
      ctx.logger.error('dsh-xdpool: shim failed to listen', error)
    })
}
void ({} as unknown as Context | undefined)
export type { Context }
export { installSafeFetch, safeFetch }
