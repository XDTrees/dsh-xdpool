/**
 * Same-origin routes backing the XD Pool settings card.
 *
 * These answer loopback browser requests only and never carry token material
 * (no access/refresh tokens, no uin). Read-only by default — the status route
 * is a GET; the card's rescan and cooldown-reset actions are explicit POSTs.
 * The one mutating route is the daily check-in claim, which is guarded by an
 * explicit per-account `accountId` and a pre-claim status re-check.
 *
 * Mounted on the Host's `webServer` (same-origin as the DSH settings UI) via
 * `ctx.inject(['webServer'], ...)` in `apply`. Because `webServer` is an
 * optional service, a headless profile without it simply never mounts these
 * routes and the card degrades to an offline banner — the provider keeps
 * serving models regardless.
 *
 * @module dsh-xdpool/web-status
 */
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatPoolDisplayVersion, POOL_VERSION, readGitDisplayInfo } from './version.ts'
import type { Context } from '@deepseek-ai/cordis'
import { originTrusted, type TrustedHosts } from './origin-trust.ts'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { WorkBuddyAccount, WorkBuddyAccountPool } from './accounts.ts'
import { credentialDeadReasonOf, type CredentialDeadReason } from './accounts.ts'
import type { WorkBuddyCatalog } from './catalog.ts'
import { regionOf, type WorkBuddyUpstreamClient } from './upstream.ts'
import { upstreamFailureKind } from './credential-errors.ts'
import { enrichCatalogModelAt, type WorkBuddyPromo } from './wb-promo.ts'
import { PACK_REGION_CHANNELS } from './pack-accounts.ts'
import type { WorkBuddyShim } from './shim.ts'
import type { UsageSummary } from './stats.ts'
import {
  EVENT_CHAIN_BUILDERS, isAutomationJobKind,
  type AutomationRunSummary, type AutomationStatus,
} from './scheduler.ts'
import { hasModelsListing, isProviderId } from './providers.ts'
import { PROVIDER_NOTES_ZH } from './provider-notes-zh.ts'
import { listProviderStates, providerApiKeys, providerEnabled, type AggregateStore } from './store.ts'
import { modelChoicesFor } from './aggregate.ts'
import { isFreeLane } from './free-catalog.ts'
import { isHandoffFrozenAccount } from './backend/handoff-freeze.ts'
import {
  isDistributionStrategy,
  POOL_ACCOUNT_ADOPT_PATH,
  POOL_ACCOUNT_DISABLE_PATH,
  POOL_ACCOUNT_IGNORE_PATH,
  POOL_ACCOUNT_PURGE_PATH,
  POOL_ACCOUNT_PREFER_PATH,
  POOL_ACCOUNT_REFRESH_PATH,
  POOL_AGGREGATE_DISCOVER_PATH,
  POOL_AGGREGATE_PATH,
  POOL_AGGREGATE_SAVE_PATH,
  POOL_AGGREGATE_TEST_PATH,
  POOL_AUTOMATION_RUN_PATH,
  POOL_AUTOMATION_SET_PATH,
  POOL_CATALOG_REFRESH_PATH,
  POOL_CREDIT_RESERVE_PATH,
  POOL_CHANNELS_PATH,
  POOL_CHANNEL_MODELS_PATH,
  POOL_CHECKIN_PATH,
  POOL_COMBOS_PATH,
  POOL_COMBOS_SAVE_PATH,
  POOL_CREDITS_SPEND_PATH,
  POOL_CREDITS_TODAY_PATH,
  POOL_SPEND_REPORT_PATH,
  POOL_RELAY_PATH,
  POOL_MODELS_SAVE_PATH,
  POOL_MODEL_PROBE_PATH,
  POOL_MODEL_IMAGE_PATH,
  POOL_RESET_COOLDOWN_PATH,
  POOL_RESCAN_PATH,
  POOL_STATUS_PATH,
  POOL_USAGE_PATH,
  type PoolWebAccount,
  type PoolWebAccountToggle,
  type PoolWebAccountIgnore,
  type PoolWebAccountAdopt,
  type PoolWebAccountPrefer,
  type PoolWebAutomationJob,
  type PoolWebCreditReserve,
  type PoolWebAutomationRun,
  type PoolWebCheckin,
  type PoolWebModel,
  type PoolWebModelSelection,
  type PoolWebStatus,
  type PoolWebTask,
  type PoolWebTaskState,
  type PoolWebTaskBoard,
  type PoolWebIgnoredAccount,
  type PoolWebCatalogSource,
  type PoolRegion,
  type PoolWebAggregatePatch,
  type PoolWebAggregateProbe,
  type PoolWebAggregateProvider,
  type PoolWebAggregateStatus,
  type PoolWebChannelModel,
  type PoolWebChannelsStatus,
  type PoolWebCombo,
  type PoolWebComboCandidate,
  type PoolWebCombosStatus,
  type PoolWebModelProbe,
  type PoolWebModelProbeResult,
  type PoolWebImageOverride,
  type PoolWebRelayPatch,
  type PoolWebRelayStatus,
} from './status-paths.ts'
import { POOL_AUTOMATION_JOB_KINDS, normalizeDisabledTasks, type PoolWebAutomationJobKind } from './status-paths.ts'
import { POOL_UPDATE_CHECK_PATH, POOL_UPDATE_INSTALL_PATH, POOL_UPDATE_CHANNEL_PATH, POOL_VERBOSE_LOG_PATH, POOL_LOGIN_PREFERENCES_PATH, POOL_GROUPS_PATH, POOL_GROUPS_SAVE_PATH, POOL_ROUTE_TRACE_PATH } from './status-paths.ts'
import { checkLocalUpdate, updateToLatest } from './update-install.ts'
import { resetUpdateCache, parseUpdateChannel } from './update-check.ts'
import { getUpdateChannel, setUpdateChannel } from './update-store.ts'
import { isVerboseLoggingEnabled, setVerboseLogging, VERBOSE_MAX_BYTES, verboseLogPath } from './verbose-log.ts'
import { autoOpenBrowser, setAutoOpenBrowser } from './login-preferences.ts'
import { sortFreeFirst } from './badges.ts'
import { latestDecisionSeq, recentDecisions } from './routing-trace.ts'
import { validateGroupSubmission } from './group-routing.ts'
import { validateComboSubmission } from './combos.ts'
/**
 * One aggregate model row as the card renders it.
 *
 * A local alias rather than an inline type so `aggregateStatusOf` and the host
 * half that builds the same document cannot drift: both spell the row once, and
 * a new field added to the aggregate row has to appear in one place.
 */
type PoolWebAggregateModelRow = PoolWebAggregateStatus['models'][number]
export { POOL_ACCOUNT_DISABLE_PATH, POOL_ACCOUNT_REFRESH_PATH, POOL_CHECKIN_PATH, POOL_MODEL_IMAGE_PATH, POOL_MODELS_SAVE_PATH, POOL_RESET_COOLDOWN_PATH, POOL_RESCAN_PATH, POOL_STATUS_PATH }
export type { PoolWebStatus }
/** Constructor dependencies — a narrow slice of the pool runtime. */
export interface PoolStatusRouteOptions {
  pool: WorkBuddyAccountPool
  /**
   * The authorities this deployment serves, read per request.
   *
   * Passed through from `connection.trustedHosts` so the plugin's gate agrees with the host's
   * own `/api` bridge. They disagreed once, and the symptom was a card that displayed its data
   * and refused every button — see `origin-trust.ts`.
   */
  trustedHosts?: () => TrustedHosts
  /** One catalog per region; the card reads the one for its active tab. */
  catalogs: Readonly<Record<PoolRegion, WorkBuddyCatalog>>
  client: WorkBuddyUpstreamClient
  /** Lazily resolve the running loopback shim, when it has bound a port. */
  shim?: () => { running: boolean; baseUrl?: string }
  /**
   * The daily-points automation, when the host half has one.
   *
   * Optional so these routes still mount on a profile that assembled a pool
   * without a scheduler (the CLI and the tests do exactly that); the card then
   * reports the automation as off instead of showing a broken panel.
   */
  scheduler?: () => AutomationStatus
  /**
   * Start a manual pass, for the card's "run now" button.
   *
   * Returns whether a run STARTED, not its result: a pass takes tens of
   * seconds, so it runs in the background and the card polls the scheduler
   * status for progress and earnings.
   */
  runAutomation?: (job: string, force: boolean) => boolean
  /**
   * Persist one account's reserved-credit floor. Same settings document as every
   * other card write, so it survives a restart and is re-applied after a scan.
   * Absent without a settings service: the route then answers 503.
   */
  setCreditReserve?: (accountId: string, reserve: number) => Promise<void> | void
  /**
   * Persist the user's model selection. Provided by the host half, which owns
   * the settings section; absent when the plugin runs without a settings
   * service (the save route then reports 503 rather than pretending to work).
   */
  /**
   * Persist one region's selection. The region travels with the payload: the two
   * gateways advertise different rosters, so the domestic tab and the
   * international tab each own their list and must never overwrite each other.
   */
  saveSelection?: (region: PoolRegion, selection: PoolWebModelSelection) => Promise<void> | void
  /**
   * Persist one account switch. Same settings document as every other card
   * write, so it survives a restart and is re-applied after each re-scan.
   * Absent without a settings service: the route then answers 503.
   */
  setAccountDisabled?: (accountId: string, disabled: boolean) => Promise<void> | void
  /**
   * Throw one account out of the pool for good, or take it back.
   *
   * Backed by the plugin's own ignore file rather than the settings document,
   * because the CLI writes the same list and has no settings service. Absent
   * when the host did not wire it: the route then answers 503.
   */
  setAccountIgnored?: (
    accountId: string,
    ignored: boolean,
  ) => Promise<{ restored?: boolean } | void> | { restored?: boolean } | void
  /**
   * 彻底删除一个已移出的账号：清本地凭据并留下墓碑。
   *
   * 与 {@link setAccountIgnored} 分开，因为它不可逆：ignore 只是读侧过滤，purge 会
   * 把 `accounts.json`（含 `.bak` / `.corrupt-*` 世代）与插件自己的快照副本里属于这个
   * 账号的内容抹掉，并在忽略清单里写一条 `purgedAt` 墓碑阻断回扫。
   *
   * Absent when the host did not wire it: the route then answers 503 rather than
   * claiming a deletion that did not happen.
   */
  purgeAccount?: (accountId: string) => Promise<{
    removed: boolean
    /** 被重写或删掉的本地文件，供界面如实报告。 */
    rewritten?: readonly string[]
    /** 被删掉的插件自有快照副本。 */
    deleted?: readonly string[]
    /** 没能确认归属、因此没有动过的文件。 */
    unresolved?: readonly string[]
  }> | {
    removed: boolean
    rewritten?: readonly string[]
    deleted?: readonly string[]
    unresolved?: readonly string[]
  }
  /**
   * 显式重新登录/添加成功后，解除该账号的「已移出」与墓碑（#366）。
   *
   * `provider` 是渠道 id（`buddy` / `workbuddy`），`accountId` 是 pack 侧那次
   * 登录返回的账号 id —— 后端据此解析出池子里的账号身份，所以界面无法用它去解除
   * 一个自己随便写的 id，也不能借此清空整份忽略清单。
   *
   * 返回 `undefined`/`adopted:false` 表示这次登录还解析不出账号（凭据尚未落盘、
   * 或不是这两条 lane）；那不是失败，重扫之后账号自然会入池。
   */
  adoptSignedInAccount?: (
    provider: string,
    accountId: string,
  ) => Promise<PoolWebAccountAdopt> | PoolWebAccountAdopt
  /**
   * Name the account to try first, or clear the pin with a null id.
   *
   * Backed by the plugin's own preferred-account file rather than the settings
   * document, for the same reason as {@link setAccountIgnored}: the CLI's
   * `prefer` command writes the same file and has no settings service, so a
   * settings-backed pin would only ever be writable from the card.
   *
   * Called by the handler and required to have taken effect in the pool before
   * it resolves: the card re-polls straight after, and a pin that is persisted
   * but not yet visible in the pool would make the next request ignore the
   * choice the user just made. Absent when the host did not wire it: the route
   * then answers 503.
   */
  setPreferredAccount?: (accountId: string | null) => Promise<void> | void
  /**
   * Persist the daily-points master switch AND re-apply it to the scheduler.
   *
   * Required to answer the scheduler's fresh status: writing the settings
   * document alone is not proof the running automation changed — on hosts that
   * never emit the settings volatile event, the document says "on" while the
   * scheduler still says "off", which is exactly the switch that snapped back.
   *
   * Absent when the host did not wire it: the route then answers 503 instead of
   * pretending the toggle landed.
   */
  setAutomationEnabled?: (
    enabled: boolean,
    hours?: Partial<Record<AutomationHourKey, readonly number[]>>,
    extra?: { disabledTasks?: readonly PoolWebAutomationJobKind[]; skipReviveBenched?: boolean },
  ) => Promise<AutomationStatus> | AutomationStatus
  /**
   * The accounts currently ignored, for the card's "ignored" list.
   *
   * A thunk rather than a snapshot so the document always reflects the file on
   * disk, including edits made by the CLI while the card is open.
   */
  ignoredAccounts?: () => readonly PoolWebIgnoredAccount[]
  /**
   * Re-fetch the model catalog for BOTH regions and report what landed.
   *
   * Absent when the host did not wire it: the route then answers 503 rather
   * than pretending the refresh happened.
   */
  refreshCatalog?: () => Promise<{
    regions: Readonly<Record<PoolRegion, { source: PoolWebCatalogSource; models: number; error?: string }>>
  }>
  /**
   * The usage panel's aggregate, produced by whatever served the calls.
   *
   * A thunk rather than a snapshot so the panel always sees the newest calls,
   * and optional because a profile assembled without a recorder still serves
   * chat normally - it simply has no usage to show, and the route reports that
   * instead of pretending the panel is broken.
   */
  usage?: () => UsageSummary
  /**
   * The aggregate lane's stored settings, for the read route.
   *
   * A thunk rather than a snapshot so the document always reflects the file on
   * disk, including a CLI edit made while the card is open — the same contract
   * `ignoredAccounts` documents for the ignore list.
   */
  aggregateStore?: () => AggregateStore
  /**
   * The whole aggregate document, built host-side.
   *
   * One dep instead of `aggregateStore` plus a model count because the two must
   * be read together: the store says which providers are configured, and the
   * running catalog says which rows that actually produces. Two separate reads
   * could straddle a save and show a provider as configured with no rows.
   */
  aggregateDocument?: () => Promise<PoolWebAggregateStatus> | PoolWebAggregateStatus
  /**
   * Save one aggregate patch and return the document the card should re-read.
   *
   * The HOST half owns the write because it is the only side that also knows how
   * to refresh the running catalog: a key saved on the card has to change the
   * model picker without a DSH restart, which is the whole point of the card.
   */
  saveAggregate?: (patch: PoolWebAggregatePatch) => Promise<PoolWebAggregateStatus>
  /**
   * Verify one provider's key. Never throws: the answer is what the card shows.
   */
  probeAggregate?: (providerId: string) => Promise<PoolWebAggregateProbe>
  /**
   * Send one real streaming call and report whether the model answered.
   *
   * Never throws: the measurement is the answer, and a probe that rejected
   * would leave the button spinning forever instead of telling the user what
   * went wrong.
   *
   * The HOST half owns this because only the host can reach `ctx.llm.stream`,
   * which is the one surface that resolves a provider/model pair through the
   * real adapter registry — the plugin's own lanes do not know which credential
   * a given provider id ends up using.
   */
  probeModel?: (provider: string, model: string, signal?: AbortSignal) => Promise<PoolWebModelProbeResult>
  /**
   * Set one model's image answer for one channel (`on` / `off` / `default`).
   *
   * The host half owns the routing: two channels keep theirs in the region
   * selection and the rest in the plugin's per-channel dictionaries, and the
   * card names only a channel and a model.
   */
  setModelImageOverride?: (provider: string, modelId: string, state: PoolWebImageOverride) => Promise<void>
  /**
   * Every channel's two image lists, for the card's tri-state menu.
   *
   * Optional for the same reason as the writers above: a build without the
   * settings service cannot answer, and the menu then falls back to showing the
   * resolved capability alone.
   */
  modelImages?: () => Readonly<Record<string, { on: readonly string[]; off: readonly string[] }>>
  /**
   * What models each login channel contributes, as the host's catalogue spells it.
   *
   * Optional because a build without a login-channel pack genuinely cannot answer
   * — the route reports that rather than pretending every channel is empty.
   * Providers the host cannot answer for are omitted from the returned record;
   * see {@link PoolWebChannelModels} for why that distinction is load-bearing.
   */
  channelModels?: (
    providers: readonly string[],
    ids?: Readonly<Record<string, readonly string[]>>,
  ) => Promise<Readonly<Record<string, readonly PoolWebChannelModel[]>>>
  /**
   * Fetch one provider's live model list, write it back as its discovered set,
   * and refresh the catalog.
   */
  discoverAggregate?: (providerId: string) => Promise<PoolWebAggregateProbe>
  /**
   * The login-channel list, built host-side.
   *
   * `state` is the load-bearing part: a card that silently rendered an empty
   * channel list would look exactly like "this host has no channels", which is
   * the one conclusion the user cannot verify for themselves.
   */
  channelsDocument?: () => PoolWebChannelsStatus
  /**
   * How each channel picks its account, and the pool-wide default.
   *
   * Read from the plugin's own file rather than the host's settings document: the host's write
   * path for a plugin section accepts only its own toggle, so the per-channel overrides live where
   * this plugin already keeps state.
   */
  channelUsage?: () => { pool: string; channels: Record<string, string> }
  /** R5d：返回是否写入成功，调用方据此判断设置是否生效。 */
  setChannelUsage?: (channel: string, strategy: string | undefined) => Promise<boolean>
  /**
   * The chains plus the roster their members are drawn from, built host-side.
   *
   * One dep because the two halves are the same question asked twice — "what can
   * a chain name, and does what it names still exist" — and answering them from
   * two snapshots could show a member that the chains no longer resolve.
   */
  /**
   * The routing document.
   *
   * May return a PROMISE: login-channel rows come from the host's
   * `llm.listModels`, which is asynchronous, and a chain that cannot name TRAE or
   * Qoder is precisely the defect this document had. A synchronous build keeps
   * returning the object directly, so both shapes are accepted rather than forcing
   * every caller to become async.
   */
  combosDocument?: () => PoolWebCombosStatus | Promise<PoolWebCombosStatus>
  /**
   * Replace the chain table and refresh the running catalog, then re-answer the
   * document. The catalog refresh is what makes a new chain pickable at once.
   */
  saveCombos?: (raw: unknown) => Promise<PoolWebCombosStatus>
  /** 路由组文档与保存（阶段 B4-4）：与 combos 同构，写后由 catalog.refresh 立刻生效。 */
  groupsDocument?: () => { groups: readonly unknown[] } | Promise<{ groups: readonly unknown[] }>
  saveGroups?: (raw: unknown) => Promise<{ groups: readonly unknown[] }>
  /**
   * Estimated credit spend per channel and model, for the composer strip.
   *
   * Its own endpoint rather than a field of the status document: the pool card polls
   * status every 30 seconds, and the ledger roll-up would be recomputed on every one
   * of those polls for a number that changes once per request. The strip asks on its
   * own cadence.
   */
  creditsSpend?: (days: number | undefined) => Promise<unknown>
  /** Credits actually spent today, measured by the cost meter. */
  creditsToday?: () => Promise<unknown>
  /** Cached credit history for the dashboard; `refresh=1` bypasses the cache. */
  spendReport?: (days: number | undefined, refresh: boolean) => Promise<unknown>
  /**
   * The relay's current state, or undefined when this build has no relay.
   *
   * Reading the key back out of here is deliberate — the card has to show it so
   * the user can paste it into another device — but it is the RELAY key, which
   * the plugin minted for LAN clients. The shim's own per-process secret is never
   * exposed by any route.
   */
  relayDocument?: () => Promise<PoolWebRelayStatus>
  /** Apply a relay patch, re-evaluate the listener, and answer with the new state. */
  saveRelay?: (patch: PoolWebRelayPatch) => Promise<PoolWebRelayStatus>
}
/** Redact token-like content before it crosses to the browser. */
/**
 * A zeroed-out automation job record.
 *
 * Used when no scheduler is wired: the card renders the same shape either way,
 * so an unwired profile shows zeroes rather than a missing panel.
 */
function emptyAutomationJob(): PoolWebAutomationJob {
  return { ok: 0, failed: 0, credit: 0, energy: 0, claimed: 0 }
}
function safeMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu, '[redacted token]')
    .replace(/(\b(?:code|token|refresh_token|access_token)=)[^&\s]+/giu, '$1[redacted]')
    .slice(0, 500)
}
/**
 * One sentence per bench reason. The action is always the same pool card —
 * signing in again in the desktop app does not put the account back in this
 * pool, so it is never the instruction.
 */
function credentialDeadNotice(reason: CredentialDeadReason): string {
  const action = '请在账号池卡片点「重新登录」或「添加账号」重新授权'
  if (reason === 'revoked') return `这个账号的登录已被上游吊销，只能重新授权恢复：${action}`
  if (reason === 'expired') return `这个账号的凭据已过期：${action}`
  return `这个账号的登录已被上游拒绝：${action}`
}
function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
  res.end(payload)
}
/** Smallest possible POST body reader, capped so a hung or oversized body
 *  cannot pin memory on the Host. Returns `{}` for an empty body. */
function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const LIMIT = 64 * 1024
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > LIMIT) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        resolve({})
        return
      }
      try {
        const parsed: unknown = JSON.parse(text)
        resolve(typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
          ? parsed as Record<string, unknown>
          : {})
      } catch {
        reject(new Error('invalid JSON body'))
      }
    })
    req.on('error', reject)
  })
}
/**
 * Validate an untrusted selection payload.
 *
 * Returns undefined for anything malformed so the route answers 400 instead of
 * writing a partial selection into the settings file. An empty array is
 * meaningful (`enabledModelIds: []` disables every model, and the card blocks
 * saving that state) so it is preserved rather than treated as absent.
 */
function parseSelection(body: Record<string, unknown>): PoolWebModelSelection | undefined {
  const out: {
    enabledModelIds?: string[]
    imageModelIds?: string[]
    imageOffModelIds?: string[]
    contextBudgets?: Record<string, number>
  } = {}
  for (const key of ['enabledModelIds', 'imageModelIds', 'imageOffModelIds'] as const) {
    const value = body[key]
    if (value === undefined) continue
    if (!Array.isArray(value)) return undefined
    const ids: string[] = []
    for (const entry of value) {
      if (typeof entry !== 'string' || entry === '') return undefined
      ids.push(entry)
    }
    out[key] = ids
  }
  const budgets = body['contextBudgets']
  if (budgets !== undefined) {
    if (typeof budgets !== 'object' || budgets === null || Array.isArray(budgets)) return undefined
    const map: Record<string, number> = {}
    for (const [id, raw] of Object.entries(budgets as Record<string, unknown>)) {
      if (id === '') return undefined
      if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1000) return undefined
      map[id] = raw
    }
    out.contextBudgets = map
  }
  return out
}
/**
 * Validate the account-toggle body. Returns undefined for anything malformed so
 * the route answers 400 instead of writing a half-applied switch.
 *
 * The id must name a currently known account: accepting an arbitrary string
 * would let a stale tab (or a renamed credential) leave orphan ids in the
 * settings file that no card can ever switch back off.
 */
function parseAccountToggle(
  body: Record<string, unknown>,
  known: (id: string) => boolean,
): PoolWebAccountToggle | undefined {
  const accountId = typeof body['accountId'] === 'string' ? body['accountId'].trim() : ''
  const disabled = body['disabled']
  if (accountId === '' || typeof disabled !== 'boolean') return undefined
  if (!known(accountId)) return undefined
  return { accountId, disabled }
}
/**
 * Validate an ignore/unignore request.
 *
 * Two different notions of "known" apply, which is why the caller passes both:
 *
 * - ignoring requires the account to be IN THE POOL, because the card can only
 *   name an account it was just shown;
 * - un-ignoring requires the account to be ON THE IGNORE LIST instead — by
 *   definition it is not in the pool any more, so checking the pool would make
 *   the undo button impossible to use.
 */
function parseAccountIgnore(
  body: Record<string, unknown>,
  knownInPool: (id: string) => boolean,
  knownIgnored: (id: string) => boolean,
): PoolWebAccountIgnore | undefined {
  const accountId = typeof body['accountId'] === 'string' ? body['accountId'].trim() : ''
  const ignored = body['ignored']
  if (accountId === '' || typeof ignored !== 'boolean') return undefined
  if (ignored ? !knownInPool(accountId) : !knownIgnored(accountId)) return undefined
  return { accountId, ignored }
}
/**
 * Validate a pin/clear request.
 *
 * Pinning requires the account to be in the pool, for the same reason the
 * disable route checks: an id nothing can show must not end up in the file,
 * where it would silently outlive the account it named and quietly override
 * nothing. Clearing is deliberately NOT checked against anything — there is no
 * state that could make "stop preferring" wrong, and requiring one would leave a
 * user with a stale pin (an account they ignored) unable to clear it from the
 * card, which is the one failure mode a pin must never have.
 *
 * `accountId: null` is the clear request; an empty or whitespace-only string is
 * rejected rather than normalised, because a client that sends `""` almost
 * certainly built the id wrong, and quietly reading it as "clear" would hide
 * that bug behind a button that appears to work.
 */
function parseAccountPrefer(
  body: Record<string, unknown>,
  knownInPool: (id: string) => boolean,
): PoolWebAccountPrefer | undefined {
  const raw = body['accountId']
  if (raw === null) return { accountId: null }
  if (typeof raw !== 'string') return undefined
  const accountId = raw.trim()
  if (accountId === '' || !knownInPool(accountId)) return undefined
  return { accountId }
}

/** The six schedule lists the automation block holds. */
const AUTOMATION_HOUR_KEYS = [
  'checkinHours',
  'reportHours',
  'taskHours',
  'streakHours',
  'travelHours',
  'compensationHours',
] as const

export type AutomationHourKey = typeof AUTOMATION_HOUR_KEYS[number]

export interface AutomationSwitchRequest {
  enabled: boolean
  /** The card's schedule block, carried along so a save cannot drop the hours it shows. */
  hours?: Partial<Record<AutomationHourKey, readonly number[]>>
  /** Sanitized, de-duplicated job kinds to disable; absent keeps the stored list. */
  disabledTasks?: PoolWebAutomationJobKind[]
  /** Skip the benched-cooldown probe; absent keeps the stored value. */
  skipReviveBenched?: boolean
}

/**
 * Read the automation switch request.
 *
 * The boolean is required; the hour lists are optional but, when sent, every
 * entry must be a real local hour. `disabledTasks` and `skipReviveBenched` are
 * optional and omitted from the returned patch when absent so old clients cannot
 * erase them by omission.
 */
export function parseAutomationSwitch(body: Record<string, unknown>): AutomationSwitchRequest | undefined {
  const enabled = body['enabled']
  if (typeof enabled !== 'boolean') return undefined
  const out: AutomationSwitchRequest = { enabled }
  const rawHours = body['hours']
  if (rawHours !== undefined) {
    if (rawHours === null || typeof rawHours !== 'object') return undefined
    const hours: Partial<Record<AutomationHourKey, readonly number[]>> = {}
    for (const key of AUTOMATION_HOUR_KEYS) {
      const raw = (rawHours as Record<string, unknown>)[key]
      if (raw === undefined) continue
      if (!Array.isArray(raw) || raw.length > 24) return undefined
      const list: number[] = []
      for (const value of raw) {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 23) return undefined
        list.push(value)
      }
      hours[key] = list
    }
    out.hours = hours
  }
  if (body['disabledTasks'] !== undefined) {
    const raw = body['disabledTasks']
    if (!Array.isArray(raw)) return undefined
    out.disabledTasks = normalizeDisabledTasks(raw)
  }
  if (body['skipReviveBenched'] !== undefined) {
    const raw = body['skipReviveBenched']
    if (typeof raw !== 'boolean') return undefined
    out.skipReviveBenched = raw
  }
  return out
}

/** Merge a switch patch into the held settings block without dropping omitted fields. */
export function mergeAutomationSwitch(
  held: Record<string, unknown> | undefined,
  patch: AutomationSwitchRequest,
): Record<string, unknown> {
  return {
    ...(held ?? {}),
    ...(patch.hours ?? {}),
    enabled: patch.enabled,
    ...patch.disabledTasks === undefined ? {} : { disabledTasks: normalizeDisabledTasks(patch.disabledTasks) },
    ...patch.skipReviveBenched === undefined ? {} : { skipReviveBenched: patch.skipReviveBenched },
  }
}

/** Clear Chinese reason when a manual run targets a disabled task (or an all-disabled pass). */
export function automationRunBlockReason(
  job: PoolWebAutomationRun['job'],
  disabledTasks: readonly PoolWebAutomationJobKind[],
): string | undefined {
  if (job === 'all') {
    return POOL_AUTOMATION_JOB_KINDS.every(kind => disabledTasks.includes(kind))
      ? '全部自动化任务已单独禁用，请先在自动化设置中开启'
      : undefined
  }
  return isAutomationJobKind(job) && disabledTasks.includes(job)
    ? '该任务已单独禁用，请先在自动化设置中开启'
    : undefined
}
/**
 * Validate a model-probe request.
 *
 * Both ids are checked for emptiness and trimmed, but NOT against a roster.
 * That is a deliberate difference from the account routes above: a probe's
 * whole job is to answer "does this exact pair work", and the pair may well be
 * one the picker has not published yet — a model the user is about to enable,
 * or one a lane fetched after this page loaded. Refusing to test ids we have
 * never heard of would make the button useless exactly when it is most needed,
 * and there is nothing to protect here that a bad id could damage: the call
 * either answers or fails, and it costs what the user chose to spend by
 * clicking.
 */
function parseModelProbe(body: Record<string, unknown>): PoolWebModelProbe | undefined {
  const provider = typeof body['provider'] === 'string' ? body['provider'].trim() : ''
  const model = typeof body['model'] === 'string' ? body['model'].trim() : ''
  if (provider === '' || model === '') return undefined
  return { provider, model }
}
/**
 * Validate one model-image request.
 *
 * `images` must be one of the three answers the menu offers. `default` is a
 * real answer, not an absence: it is how a user takes back an opinion, and
 * leaving it out would make the tri-state a two-state with a reload.
 */
function parseModelImage(
  body: Record<string, unknown>,
): { provider: string; modelId: string; images: PoolWebImageOverride } | undefined {
  const provider = typeof body['provider'] === 'string' ? body['provider'].trim() : ''
  const modelId = typeof body['modelId'] === 'string' ? body['modelId'].trim() : ''
  const images = body['images']
  if (provider === '' || modelId === '') return undefined
  if (images !== 'on' && images !== 'off' && images !== 'default') return undefined
  return { provider, modelId, images }
}
/**
 * Read the provider list out of a channel-models request.
 *
 * Capped at a length a login page can plausibly ask for — thirteen rows — so a
 * loopback caller cannot turn a status read into a thousand-iteration walk of
 * the host's adapter registry. Empty is valid: a page with nothing signed in has
 * no rows to ask about.
 */
/**
 * How many providers one channel-models request may ask about.
 *
 * The roster is thirteen rows; a page that wants more than a dozen is not this
 * page, and the route walks the host's adapter registry once per id.
 */
const MAX_CHANNEL_MODEL_PROVIDERS = 32
/**
 * How many ids one provider may hint at.
 *
 * Cline publishes 492 and is the widest roster here, so this is a ceiling on a
 * runaway body rather than a limit anyone will meet. Over the cap the tail is
 * dropped, not the request: the first N rows still get their figures.
 */
const MAX_CHANNEL_MODEL_IDS = 2_000
function parseProviderList(body: Record<string, unknown>): readonly string[] | undefined {
  const raw = body['providers']
  if (!Array.isArray(raw)) return undefined
  if (raw.length > MAX_CHANNEL_MODEL_PROVIDERS) return undefined
  const out: string[] = []
  for (const entry of raw) {
    // A non-string entry rejects the whole request rather than being skipped.
    // Silently dropping it would answer "these channels have no models" for a
    // body that was never a valid roster, and the page would draw that as
    // "nothing is signed in" -- a state the user cannot get out of.
    if (typeof entry !== 'string') return undefined
    const trimmed = entry.trim()
    // Duplicates are dropped rather than rejected: asking twice about the same
    // provider is harmless, and refusing it would make a caller that merges two
    // lists fail for a reason the user cannot see.
    if (trimmed !== '' && !out.includes(trimmed)) out.push(trimmed)
  }
  return out
}
/**
 * Parse the optional per-provider id hint.
 *
 * Deliberately lenient, unlike {@link parseProviderList}: this field is an
 * optimisation, not the question being asked. A malformed hint has to degrade
 * to "resolve facts the slow way" rather than fail the request, because the
 * caller already has the ids on screen and losing them would take the card's
 * numbers away for a reason that has nothing to do with the numbers.
 */
function parseChannelModelIds(body: Record<string, unknown>): Readonly<Record<string, readonly string[]>> | undefined {
  const raw = body['ids']
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, readonly string[]> = {}
  for (const [provider, listed] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(listed)) continue
    const ids = listed
      .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
      .map((id) => id.trim())
      .slice(0, MAX_CHANNEL_MODEL_IDS)
    if (ids.length > 0) out[provider] = ids
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/**
 * Parse a manual-run request.
 *
 * The job name is checked against the real job list rather than passed through:
 * an unknown name would otherwise reach the scheduler and silently do nothing,
 * which reads to the user as a broken button.
 */
/**
 * Parse a reserved-credit update.
 *
 * The account must already be known, for the same reason the disable route
 * checks: an unknown id would sit in the settings file forever, attached to
 * nothing the card can act on. A negative or non-finite floor is rejected
 * rather than coerced.
 */
function parseCreditReserve(
  body: Record<string, unknown>,
  known: (id: string) => boolean,
): PoolWebCreditReserve | undefined {
  const accountId = typeof body['accountId'] === 'string' ? body['accountId'].trim() : ''
  const raw = body['reserve']
  if (accountId === '' || typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return undefined
  if (!known(accountId)) return undefined
  return { accountId, reserve: Math.floor(raw) }
}
function parseAutomationRun(body: Record<string, unknown>): PoolWebAutomationRun | undefined {
  const job = typeof body['job'] === 'string' ? body['job'].trim() : ''
  // 'all' runs the whole ordered pass, which is what the single button means.
  if (job !== 'all' && !isAutomationJobKind(job)) return undefined
  const force = body['force']
  if (force !== undefined && typeof force !== 'boolean') return undefined
  return { job, ...force === undefined ? {} : { force } }
}
/**
 * One aggregate save payload, or null when the body says nothing this lane
 * understands.
 *
 * Deliberately narrow: an id the registry does not know, a patch carrying no
 * field at all, and a lane switch without a boolean are all rejected rather than
 * coerced. A card that cannot name a provider must not be able to create one.
 */
function parseAggregatePatch(body: Record<string, unknown>): PoolWebAggregatePatch | undefined {
  const kind = trimmed(body['kind'])
  if (kind === 'lane') {
    if (typeof body['enabled'] !== 'boolean') return undefined
    return { kind: 'lane', enabled: body['enabled'] }
  }
  if (kind === 'clear') {
    const providerId = trimmed(body['providerId'])
    return isProviderId(providerId) ? { kind: 'clear', providerId } : undefined
  }
  if (kind !== 'provider') return undefined
  const providerId = trimmed(body['providerId'])
  if (!isProviderId(providerId)) return undefined
  const patch: { kind: 'provider'; providerId: string; enabled?: boolean; apiKey?: string; apiKeys?: readonly string[]; appendApiKey?: string; distribution?: string; baseUrl?: string; models?: readonly string[] } = {
    kind: 'provider',
    providerId,
  }
  if (typeof body['enabled'] === 'boolean') patch.enabled = body['enabled']
  // An empty key is a CLEARING action, not an empty value — see
  // `updateProviderSetting`, which drops the field rather than storing `''`.
  if (typeof body['apiKey'] === 'string') patch.apiKey = body['apiKey']
  // The multi-key form. Normalised with the same rule as `models`: trimmed,
  // de-duplicated, blanks dropped. An EMPTY array is a real instruction — it
  // clears every key — so it must survive as an empty array rather than being
  // treated as "field absent". The ordering is preserved because the first key is
  // the preferred one and the rest are the alternates in turn.
  if (Array.isArray(body['apiKeys'])) {
    const seen = new Set<string>()
    const apiKeys: string[] = []
    for (const raw of body['apiKeys']) {
      if (typeof raw !== 'string') continue
      const key = raw.trim()
      if (key === '' || seen.has(key)) continue
      seen.add(key)
      apiKeys.push(key)
    }
    patch.apiKeys = apiKeys
  }
  // Which strategy spreads requests over those keys. Validated against the same
  // vocabulary the pool lane uses, so an unknown value is a 400 rather than a
  // stored string nothing reads.
  if (typeof body['distribution'] === 'string') {
    const strategy = body['distribution'].trim()
    if (!isDistributionStrategy(strategy)) return undefined
    patch.distribution = strategy
  }
  // Append-only key addition. The card cannot see stored keys — the read route
  // reports only `keyCount` — so it can ask for one more but can never send a
  // whole list without overwriting keys it does not know.
  if (typeof body['appendApiKey'] === 'string') patch.appendApiKey = body['appendApiKey']
  if (typeof body['baseUrl'] === 'string') patch.baseUrl = body['baseUrl']
  // The chosen model set. It is accepted as an array of strings and normalised
  // here — trimmed, de-duplicated, empties dropped — because this body arrives
  // from the browser and a stored roster with blank entries would later be
  // rendered as a row that cannot be selected. An empty array survives as an
  // empty array: it means "fall back to the discovered listing", which is a real
  // choice the card offers, so it must not be confused with "field absent".
  if (Array.isArray(body['models'])) {
    const seen = new Set<string>()
    const models: string[] = []
    for (const raw of body['models']) {
      if (typeof raw !== 'string') continue
      const id = raw.trim()
      if (id === '' || seen.has(id)) continue
      seen.add(id)
      models.push(id)
    }
    patch.models = models
  }
  // A patch that changes nothing would still write a timestamp, which is how a
  // provider ends up listed as "configured" with no key. Require one real field.
  if (patch.enabled === undefined && patch.apiKey === undefined && patch.baseUrl === undefined && patch.models === undefined) return undefined
  return patch
}
/** A trimmed non-empty string, or ''. */
function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}
/** One provider id from a probe or discover body, or undefined. */
function parseProviderId(body: Record<string, unknown>): string | undefined {
  const providerId = trimmed(body['providerId'])
  return isProviderId(providerId) ? providerId : undefined
}
/**
 * 注册表模型的显示信息（名字 / 识图 / 推理），按 id 索引。
 *
 * 聚合页只拿得到模型 id 列表；没有这一份，未接入厂商的卡片只能把
 * claude-opus-4-7 这种 id 当名字显示。只收注册表写明的字段，null 一律不传。
 */
function aggregateModelMetaOf(
  models: readonly { id: string; name: string; vision: boolean | null; reasoning: boolean | null }[],
): Record<string, { name: string; vision?: boolean; reasoning?: boolean }> | undefined {
  if (!Array.isArray(models) || models.length === 0) return undefined
  const meta: Record<string, { name: string; vision?: boolean; reasoning?: boolean }> = {}
  for (const model of models) {
    if (model === null || typeof model !== 'object' || typeof model.id !== 'string') continue
    meta[model.id] = {
      name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
      ...model.vision === true ? { vision: true } : {},
      ...model.reasoning === true ? { reasoning: true } : {},
    }
  }
  return meta
}
/**
 * Build the document the aggregate card renders from one store read.
 *
 * The provider rows NEVER carry the key — only whether one is present. That is
 * what lets the whole registry travel to the browser without turning the status
 * route into a credential endpoint, and it is why this function reads the store
 * rather than serialising it.
 *
 * Host-side rather than shared with the card, because building it needs the
 * running catalog's rows, which the browser half has no way to see.
 */
export function aggregateStatusOf(
  store: AggregateStore,
  models: readonly PoolWebAggregateModelRow[],
): PoolWebAggregateStatus {
  const providers: PoolWebAggregateProvider[] = []
  let configured = 0
  for (const { provider, setting, usable } of listProviderStates(store)) {
    const universe = modelChoicesFor(provider, setting)
    // The keyless free vendors — OpenCode's free pool and the plugin's own免密
    // lane — advertise far more than they serve for free, so a brand-new
    // connection must NOT default to the entire universe ticked. They start
    // unselected; the user ticks the free models they actually want, which is the
    // same default the account pool already uses.
    const freeByDefault = isFreeLane(provider.id) || provider.id === 'opencode'
    const exposed = (setting.models ?? (freeByDefault ? [] : universe)).filter(id => universe.includes(id))
    if (Object.keys(setting).length > 0) configured += 1
    providers.push({
      id: provider.id,
      name: provider.name,
      category: provider.category,
      authKind: provider.auth.kind,
      format: provider.format,
      ...provider.auth.url === null ? {} : { authUrl: provider.auth.url },
      ...provider.website === undefined ? {} : { website: provider.website },
      // `usable` is the registry's own verdict, not the switch: a provider whose
      // credential flow this lane cannot drive is listed and explained rather
      // than hidden, because "why is my provider missing" is the question the
      // card has to answer.
      supported: provider.auth.kind !== 'oauth' && provider.auth.kind !== 'adc',
      configured: usable,
      // The same predicate the catalog uses to decide whether this vendor
      // contributes rows, so the switch the card draws cannot disagree with the
      // picker. It is NOT `setting.enabled !== false`: an absent flag means off
      // for every vendor the user has not configured, which is the whole point
      // of the roster reading as a directory.
      enabled: providerEnabled(provider, setting),
      // The vendor's own one-line description, straight from the registry. It is
      // the only prose in the whole document — there is no per-model blurb to
      // travel with, so the row's small print is the vendor's, not a model's.
      ...provider.notes === undefined ? {} : { notes: PROVIDER_NOTES_ZH[provider.id] ?? provider.notes },
      ...trimmed(setting.baseUrl) === '' ? {} : { baseUrl: trimmed(setting.baseUrl) },
      hasListing: hasModelsListing(provider),
      // A record that declares no models (`custom`, Azure, the local servers)
      // cannot offer a chooser: the card draws one over `availableModels`, and
      // that list is empty until the user names an id. This is the flag that
      // says the ids are the user's.
      manualModels: provider.models.length === 0,
      models: exposed,
      // The whole roster, so the card can offer a checkbox for every id the
      // provider offers rather than only the exposed ones. Without this the
      // chooser could only ever narrow the selection, never widen it back.
      availableModels: universe,
      // True when the exposed set came from a live listing rather than the
      // registry — i.e. the user narrowed a fetched roster, or never narrowed at
      // all and is simply serving what the fetch returned.
      discovered: (setting.discovered?.length ?? 0) > 0,
      ...setting.addedAt === undefined ? {} : { addedAt: setting.addedAt },
      // The COUNT only — the keys themselves never leave the host. The card uses
      // it to decide whether "account usage" is even meaningful: with one key
      // there is nothing to distribute over, so that row stays hidden rather than
      // showing a switch that cannot do anything.
      keyCount: providerApiKeys(setting).length,
      ...setting.distribution === undefined ? {} : { distribution: setting.distribution },
      ...(() => {
        const modelMeta = aggregateModelMetaOf(provider.models)
        return modelMeta === undefined ? {} : { modelMeta }
      })(),
    })
  }
  return {
    enabled: store.enabled !== false,
    configured,
    // The lane-wide model count is read from the running catalog's rows, not
    // from the provider rows summed here: the catalog is what the picker
    // actually serves, and a provider whose credential is missing contributes
    // nothing even though its row is on screen.
    modelCount: models.length,
    models,
    providers,
  }
}
function toWebAccount(account: WorkBuddyAccount, disabled: boolean, preferred: boolean, reserve: number, reserved: boolean): PoolWebAccount {
  const now = Date.now()
  const cooling = account.cooldownUntilMs > now
  const deadUntil = account.credentialDeadUntilMs ?? 0
  /**
   * 凭据本身已经过期、且 refresh 也过期 —— 这种情况不必等用户点一次失败才知道。
   *
   * 实测：一个 access 过期 9 天、refresh 过期 7 天的账号，点领取只会得到上游 401，
   * 而卡片上什么标记都没有，用户唯一的线索是「领取失败」。现在这种账号直接标成
   * 「登录失效」，卡片上就能看到，点它也会得到一句能照做的中文提示。
   */
  /**
   * The reason, not just the flag: the card's copy differs between "the token
   * was revoked upstream" (a new sign-in is the only fix), "it simply expired
   * beyond repair" and "the gateway rejected the request as it stands". All
   * three keep the account out of rotation, so the flag stays derived from the
   * same classifier — one place decides, the card only renders.
   */
  const deadReason = credentialDeadReasonOf(account, now)
  const credentialDead = deadReason !== undefined
  const modelCooldowns = Object.entries(account.modelCooldowns)
    .filter(([, until]) => until > now)
    .sort((a, b) => a[1] - b[1])
    .map(([modelId, until]) => ({ modelId, until: new Date(until).toISOString() }))
  return {
    id: account.id,
    label: account.label,
    ...account.credential.nickname === undefined ? {} : { nickname: account.credential.nickname },
    domain: account.credential.domain,
    ...account.credential.expiresAtMs === 0
      ? {}
      : { expiresAt: new Date(account.credential.expiresAtMs).toISOString() },
    cooling,
    ...cooling ? { cooldownUntil: new Date(account.cooldownUntilMs).toISOString() } : {},
    credentialDead,
    /* Only a live bench has an end time; an expired sign-in has none, and
       formatting `0` produced a 1970 timestamp the card would print. */
    ...deadUntil > now ? { credentialDeadUntil: new Date(deadUntil).toISOString() } : {},
    ...deadReason === undefined ? {} : { credentialDeadReason: deadReason },
    ...modelCooldowns.length === 0 ? {} : { modelCooldowns },
    disabled,
    preferred,
    creditReserve: reserve,
    reserved,
    rateLimitHits: account.rateLimitHits,
  }
}
function toWebModel(
  model: {
    id: string
    name: string
    contextWindow: number
    maxOutputTokens: number
    nativeContextWindow: number
    multiplier?: number
    supportsImages: boolean
    tags?: readonly string[]
    supportedEfforts?: readonly string[]
    promos?: readonly WorkBuddyPromo[]
    promoFeed?: boolean
  },
  selection: PoolWebModelSelection,
): PoolWebModel {
  const enabled = selection.enabledModelIds
  const budget = selection.contextBudgets?.[model.id]
  const capped = budget !== undefined && budget > 0 && budget < model.nativeContextWindow
  const enriched = enrichCatalogModelAt({
    id: model.id,
    ...(model.multiplier === undefined ? {} : { multiplier: model.multiplier }),
    ...(model.tags === undefined ? {} : { tags: model.tags }),
    ...(model.promos === undefined ? {} : { promos: model.promos }),
    ...(model.promoFeed === undefined ? {} : { promoFeed: model.promoFeed }),
  })
  return {
    id: model.id,
    name: model.name,
    ...model.multiplier === undefined ? {} : { multiplier: model.multiplier },
    ...enriched.tags === undefined ? {} : { tags: enriched.tags },
    ...model.promos === undefined ? {} : { promos: model.promos },
    ...model.promoFeed === undefined ? {} : { promoFeed: model.promoFeed },
    ...enriched.promoBadge === undefined ? {} : { promoBadge: enriched.promoBadge },
    ...enriched.promoBadges === undefined ? {} : { promoBadges: enriched.promoBadges },
    ...enriched.effectiveMultiplier === undefined ? {} : { effectiveMultiplier: enriched.effectiveMultiplier },
    ...model.supportedEfforts === undefined || model.supportedEfforts.length === 0
      ? {}
      : { supportedEfforts: model.supportedEfforts },
    supportsImages: model.supportsImages,
    contextWindow: capped ? budget : model.nativeContextWindow,
    nativeContextWindow: model.nativeContextWindow,
    maxOutputTokens: model.maxOutputTokens,
    enabled: enabled === undefined || enabled.includes(model.id),
  }
}
/**
 * Assemble the card's status document. Per-account credits and check-in state
 * are queried live; a failing query degrades to `creditsError` / `checkinError`
 * rather than failing the whole document. Never throws.
 */
/**
 * Tasks the automation finishes WITHOUT owning a chain builder.
 *
 * Kept next to {@link taskBoardOf} because it exists only to keep the card's
 * auto/manual verdict truthful — see the note at the use site for why each entry
 * is here. Anything absent from both this set and `EVENT_CHAIN_BUILDERS` needs a
 * human, and the card says so.
 */
const AUTOMATABLE_BY_OTHER_JOB: ReadonlySet<string> = new Set<string>([
  // Unlocked by the report job (one activity report per day), then collected by
  // the task pass. Observed live as `claimed` on a pool where only the
  // automation had touched it.
  'first_buddy',
  // Scored by the same desktop chat chain that lights `RichMeow_Chat`.
  'chat_5',
])

export const ACCOUNT_PROBE_CONCURRENCY = 10

/**
 * Run `work` over `items` with at most `limit` in flight, preserving order.
 *
 * Results land at their input index, so callers that build an ordered document
 * do not have to re-sort: the card's account list must not reshuffle because
 * one account answered first.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  const width = Math.max(1, Math.min(Math.trunc(limit) || 1, items.length))
  let cursor = 0
  const workers = Array.from({ length: width }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await work(items[index] as T, index)
    }
  })
  await Promise.all(workers)
  return results
}

async function taskBoardOf(
  deps: PoolStatusRouteOptions,
  account: WorkBuddyAccount,
): Promise<PoolWebTaskBoard> {
  const tasks = await deps.client.listTasks(account.credential)
  const rows: PoolWebTask[] = []
  let claimed = 0
  let claimable = 0
  let todo = 0
  let locked = 0
  let claimableCredit = 0
  let claimedCredit = 0
  for (const task of tasks) {
    const isClaimed = task.claimed || task.acceptStatus === 'claimed'
    const isLocked = task.locked
    const isClaimable = !isClaimed && !isLocked && task.claimable
    const state: PoolWebTaskState = isClaimed
      ? 'claimed'
      : isLocked
        ? 'locked'
        : isClaimable
          ? 'claimable'
          : 'todo'
    if (state === 'claimed') {
      claimed += 1
      claimedCredit += task.credit
    } else if (state === 'claimable') {
      claimable += 1
      claimableCredit += task.credit
    } else if (state === 'locked') {
      locked += 1
    } else {
      todo += 1
    }
    rows.push({
      code: task.taskCode,
      title: task.title,
      credit: task.credit,
      current: task.current,
      target: task.target,
      state,
      // Whether the automation can move this task ALONG, which is not the same
      // as "it has its own chain builder".
      //
      // Two tasks are scored without ever appearing in `EVENT_CHAIN_BUILDERS`,
      // and calling them manual would be wrong in a way a user would notice:
      //
      // - `first_buddy` is unlocked by the REPORT job (one activity report per
      //   day), then collected by the task pass. Measured live: it sits in the
      //   board as `claimed` precisely because report did its job.
      // - `chat_5` is counted by the same desktop chat chain that lights
      //   `RichMeow_Chat`, so a pass that scores one scores both.
      //
      // So the verdict comes from a small allow-list of "reachable by some other
      // job" first, and the builder map second. Everything outside both really
      // does need a human — `wb_wechat_oa_subscribe_task` asks the account owner
      // to follow an official WeChat account, which no token can do.
      automatable: AUTOMATABLE_BY_OTHER_JOB.has(task.taskCode)
        || task.taskCode in EVENT_CHAIN_BUILDERS,
    })
  }
  return {
    claimed,
    claimable,
    todo,
    locked,
    total: rows.length,
    claimableCredit,
    claimedCredit,
    rows,
  }
}

/**
 * How long one region's probed document is served before probing again.
 *
 * Every `/status` call costs three upstream round trips PER account (credits,
 * check-in, task board), and three components poll it on their own timers
 * (CreditDot 45 s, PoolCard 30 s, BalancePanel 60 s) for both regions. Nothing
 * upstream changes meaningfully inside 90 s, so the second and third reader can
 * share the first one's answer.
 */
export const POOL_STATUS_TTL_MS = 90_000

/**
 * The expensive half of one account's row: the live upstream answers.
 *
 * Only these are cached. Everything that comes from the pool itself — dead
 * marks, cooldown, enable/prefer flags, the automation run state, the model
 * selection — is recomputed on every request. Caching those was what made a
 * finished automation run look `runInProgress` for another 90 seconds and what
 * let a failed probe keep a stale `credentialDead=false` row alive.
 *
 * A failed probe is stored too: the latest error kind is the honest answer, and
 * the document flags itself `stale` instead of pretending the previous success
 * is current.
 */
type AccountProbes = Pick<
  PoolWebAccount,
  | 'credits' | 'creditsError' | 'creditsErrorKind' | 'creditsErrorAt'
  | 'checkin' | 'checkinError' | 'tasks' | 'tasksError'
  | 'externallyManaged'
>

interface PoolStatusCacheEntry {
  /** When the probes behind this entry were taken. */
  at: number
  /** Account/preference fingerprint; a change means the probes no longer apply. */
  signature: string
  probes: ReadonlyMap<string, AccountProbes>
  /**
   * Last time a probe completed with no failures.
   *
   * Only ever set from a successful probe — deriving it from the entry's `at`
   * made a first-probe failure produce a success timestamp on the second read.
   */
  lastSuccessAt?: number
  /** The most recent probe attempt had at least one failure. */
  failed: boolean
}

const statusCache = new Map<PoolRegion, PoolStatusCacheEntry>()
/**
 * Normal and forced probes never share a promise.
 *
 * A forced read exists because the user asked for "now"; folding it into an
 * in-flight normal read would hand back the very answer they distrusted. The
 * other direction is fine: a normal poll that arrives while a forced probe runs
 * waits for it, because that answer is fresher than anything it could start.
 */
const normalFlight = new Map<PoolRegion, Promise<PoolWebStatus>>()
const forceFlight = new Map<PoolRegion, Promise<PoolWebStatus>>()

/**
 * Monotonic per-region probe generation.
 *
 * A probe owns its generation; everything it writes — the cache, `noteCredits`,
 * a dead mark — is applied only while it is still the newest. Without this, an
 * older normal poll finishing after a forced refresh would restore the balance
 * that refresh had just corrected. That is enough to lift a credit-reserve
 * floor and let the pool spend credits the user asked it to keep.
 */
const statusGeneration = new Map<PoolRegion, number>()

/**
 * Start a probe and return "am I still the newest?".
 *
 * Called before the first network round trip so an invalidation that lands while
 * this probe is in flight moves the generation ahead of it: the invalidation
 * then discards both its cache write and its pool side effects.
 */
function beginProbe(region: PoolRegion): () => boolean {
  const generation = (statusGeneration.get(region) ?? 0) + 1
  statusGeneration.set(region, generation)
  return () => statusGeneration.get(region) === generation
}

/**
 * Drop the cached answer and cancel any probe still running for it.
 *
 * Called from every mutating route (account add/remove/ignore/enable/prefer,
 * manual refresh, check-in, automation, reserve, model selection, rescan). With
 * no argument both regions are dropped: an ignored account and the skipped-file
 * list are reported on every region's document.
 */
export function invalidatePoolStatus(region?: PoolRegion): void {
  for (const item of region === undefined ? (['cn', 'global'] as const) : ([region] as const)) {
    statusGeneration.set(item, (statusGeneration.get(item) ?? 0) + 1)
  }
  if (region === undefined) {
    statusCache.clear()
    /* A probe started before the invalidation answers a question that no longer
       applies; a request arriving after it must not be handed that promise. */
    normalFlight.clear()
    forceFlight.clear()
  } else {
    statusCache.delete(region)
    normalFlight.delete(region)
    forceFlight.delete(region)
  }
}

/**
 * Stable id per dependency object, so a replaced client/catalog/pool invalidates
 * the answer instead of serving one produced by the previous one.
 *
 * Production wires these once, so the id never changes there; tests and any
 * in-process caller that swaps a collaborator get a fresh probe, which is what
 * they asked for by swapping it.
 */
const dependencyIds = new WeakMap<object, number>()
let nextDependencyId = 0
function dependencyId(value: object): number {
  const existing = dependencyIds.get(value)
  if (existing !== undefined) return existing
  const id = (nextDependencyId += 1)
  dependencyIds.set(value, id)
  return id
}

/** What makes one region's probes stale beyond the TTL: its rows, the pin, and the last scan. */
function poolStatusSignature(deps: PoolStatusRouteOptions, region: PoolRegion): string {
  const accounts = deps.pool.list(region)
  const row = accounts.map(account => `${account.id}:${deps.pool.isDisabled(account.id) ? '0' : '1'}`)
  /* `lastScanAtMs` covers sign-ins the pack merges in on its own (QR login), which
     never pass through a mutating route and so cannot call the invalidator. */
  const depIds = `${dependencyId(deps.pool)}:${dependencyId(deps.client)}:${dependencyId(deps.catalogs[region])}`
  return `${depIds}|${deps.pool.preferredId() ?? ''}|${deps.pool.status().lastScanAtMs}|${row.join(',')}`
}

/**
 * Probe every account of one region.
 *
 * `isCurrent` gates the only three things a probe writes: the credits mirror,
 * the dead-mark clear and the dead-mark penalty. A superseded probe still
 * returns its own rows to its own caller, but it must not touch shared state.
 *
 * Accounts whose access token has expired are renewed through the pool's normal
 * refresh path BEFORE the gateway is asked for a balance. Skipping that step was
 * a regression of its own: `/status` sent the stale token, got the gateway's
 * HTML 401, benched the account, and the check-in and scheduler gates then
 * refused to renew the very account that would have recovered by itself.
 *
 * The result separates "probed" from "skipped": a deferred lease or a benched
 * account is skipped, and a round with no successful probe must not advance
 * `lastSuccessAt`.
 */
async function probeAccountRows(
  deps: PoolStatusRouteOptions,
  region: PoolRegion,
  isCurrent: () => boolean,
  force = false,
): Promise<{ probes: Map<string, AccountProbes>; probed: number; failed: boolean }> {
  const accounts = deps.pool.list(region)
  const probes = new Map<string, AccountProbes>()
  let probed = 0
  let failed = false

  const probe = async (account: (typeof accounts)[number]): Promise<void> => {
    const row = toWebAccount(
      account,
      deps.pool.isDisabled(account.id),
      deps.pool.preferredId() === account.id,
      deps.pool.creditReserveOf(account.id),
      deps.pool.isReserved(account.id),
    )
    // Dead sign-ins are skipped outright: the upstream already said no, so
    // re-probing them on every card refresh only adds two guaranteed 401s per
    // account (and a wall of red text the user cannot act on beyond signing in).
    if (row.cooling || row.credentialDead === true) return

    /*
     * Renew first, probe second.
     *
     * `credentialOutcome` is the same gate the check-in route uses: it refreshes
     * an expiring token, answers `deferred` while another process holds the
     * lease, and answers `unavailable` for a credential that cannot be renewed.
     * None of those three may be turned into a gateway 401 here.
     */
    const outcome = typeof deps.pool.credentialOutcome === 'function'
      ? await deps.pool.credentialOutcome(account.id)
      : { kind: 'ok' as const, credential: account.credential }
    /*
     * A channel-pack credential whose access token is expired (or expiring
     * inside the safety lead) is NOT probed. The pack owns its renewal; sending
     * the stale token only earns a guaranteed gateway 401, which would be read
     * as a rejected sign-in and written as a dead mark on an account this pool
     * cannot revive. Mark the row as waiting for the external renewal instead,
     * spend no upstream call, and write no dead mark.
     */
    if (outcome.kind === 'externally-managed') {
      const waiting: AccountProbes = { externallyManaged: true }
      probes.set(account.id, waiting)
      return
    }
    if (outcome.kind !== 'ok') return
    const credential = outcome.credential
    probed += 1

    const result: AccountProbes = {}
    try {
      const credits = await deps.client.fetchCredits(credential, undefined, { force })
      // Feed the pool too: the reserve check reads the last known balance, and
      // the card refresh is the most frequent place we learn it. A superseded
      // probe must not write this — see `beginProbe`.
      if (isCurrent()) {
        deps.pool.noteCredits(account.id, credits.total, credits.nearestExpiryMs)
        // A live read is proof the sign-in works, so undo any earlier dead mark
        // the same way a successful token refresh does.
        deps.pool.clearCredentialDead(account.id)
      }
      Object.assign(result, { credits: {
        total: credits.total,
        packages: credits.packages,
        ...credits.expiringSoon === undefined ? {} : { expiringSoon: credits.expiringSoon },
        ...credits.nearestExpiryMs === undefined ? {} : { nearestExpiryMs: credits.nearestExpiryMs },
      } })
    } catch (error: unknown) {
      /*
       * Gateway HTML 401/403 (`gateway_401_html` / `apisix_html_401`) is a gateway
       * auth interception, NOT proof of a dead sign-in (same rule as the chat
       * lane's `isBare401Failure` protection). Keep it on this round's status
       * (`creditsError` + `creditsErrorKind`) so the UI can show the query failure,
       * but NEVER call `penalizeCredentialDead`, never mark the account dead,
       * and never write `revokedRefreshSha256`.
       */
      Object.assign(result, {
        creditsError: safeMessage(error),
        creditsErrorKind: upstreamFailureKind(error),
        creditsErrorAt: new Date().toISOString(),
      })
      failed = true
    }
    // A superseded probe stops here as well: its answer would be discarded.
    // Gateway 401 HTML on `quota_probe` no longer skips check-in (`deadNow` removed):
    // each probe is deduped at the client layer and non-punitive on failure.
    if (isCurrent()) {
      try {
        const checkin = await deps.client.fetchCheckinStatus(credential)
        Object.assign(result, { checkin: {
          active: checkin.active,
          todayCheckedIn: checkin.todayCheckedIn,
          streakDays: checkin.streakDays,
          dailyCredit: checkin.dailyCredit,
          todayCredit: checkin.todayCredit,
          isStreakDay: checkin.isStreakDay,
          nextStreakDay: checkin.nextStreakDay,
          streakBonusCredit: checkin.streakBonusCredit,
        } satisfies PoolWebCheckin })
      } catch (error: unknown) {
        Object.assign(result, { checkinError: safeMessage(error) })
        failed = true
      }
      // The task board, for the same reason as the check-in probe: it answers
      // "which rewards are still unclaimed" for THIS account, which neither
      // the credit total nor the automation ledger can. Read-only.
      try {
        Object.assign(result, { tasks: await taskBoardOf(deps, account) })
      } catch (error: unknown) {
        Object.assign(result, { tasksError: safeMessage(error) })
        failed = true
      }
    }
    probes.set(account.id, result)
  }

  await mapWithConcurrency(accounts, ACCOUNT_PROBE_CONCURRENCY, probe)
  return { probes, probed, failed }
}

/**
 * One region's status document, cached for {@link POOL_STATUS_TTL_MS}.
 *
 * The cache holds probe results, never the assembled document: the document
 * mixes in pool state and scheduler state that can change without an upstream
 * trip (a claim finishing, an account being disabled), and freezing those for
 * 90 seconds is a bug, not a saving.
 *
 * `force` bypasses the cached answer and starts its own flight; a normal poll
 * that arrives while a forced probe runs simply waits for it. A cache hit is a
 * pure read: no probe, no cooldown write, no state change.
 */
export async function poolWebStatus(
  deps: PoolStatusRouteOptions,
  region: PoolRegion = 'cn',
  options: { force?: boolean } = {},
): Promise<PoolWebStatus> {
  const signature = poolStatusSignature(deps, region)
  /*
   * A forced probe that is already running is the freshest answer available, so
   * a normal poll waits for it BEFORE looking at the cache — the cached entry
   * may predate the mutation that forced the probe.
   */
  if (options.force !== true) {
    const forced = forceFlight.get(region)
    if (forced !== undefined) return await forced
  }
  const cached = statusCache.get(region)
  if (options.force !== true
    && cached !== undefined
    && cached.signature === signature
    && Date.now() - cached.at < POOL_STATUS_TTL_MS) {
    return assemblePoolWebStatus(deps, region, cached.probes, {
      cachedAt: new Date(cached.at).toISOString(),
      ...(cached.failed ? { stale: true } : {}),
      ...(cached.lastSuccessAt === undefined ? {} : { lastSuccessAt: new Date(cached.lastSuccessAt).toISOString() }),
    })
  }
  const flights = options.force === true ? forceFlight : normalFlight
  const existing = flights.get(region)
  if (existing !== undefined) return await existing
  const run = runProbe(deps, region, signature, options.force === true)
  flights.set(region, run)
  try {
    return await run
  } finally {
    /*
     * Only clear OUR promise. `invalidatePoolStatus()` deletes the entry and a
     * newer request may already have stored its own; deleting by region alone
     * would drop that one and let the next request start a third probe.
     */
    if (flights.get(region) === run) flights.delete(region)
  }
}

async function runProbe(
  deps: PoolStatusRouteOptions,
  region: PoolRegion,
  signature: string,
  force = false,
): Promise<PoolWebStatus> {
  const started = Date.now()
  const isCurrent = beginProbe(region)
  const { probes, probed, failed: probeFailed } = await probeAccountRows(deps, region, isCurrent, force)
  /*
   * "Nothing was probed" is not a success either.
   *
   * Every account can be skipped (benched, or a deferred lease) and each of
   * those rounds previously kept `failed=false`, so the next cache hit invented
   * a fresh `lastSuccessAt` for a round in which no upstream call succeeded.
   */
  const total = deps.pool.list(region).length
  const failed = probeFailed || (probed === 0 && total > 0)
  const previous = statusCache.get(region)
  if (isCurrent()) {
    /*
     * `lastSuccessAt` moves only when something was actually probed and nothing
     * failed. An empty pool is not a failure, but it is not a success either —
     * stamping `started` there would claim a probe that never happened.
     */
    const lastSuccessAt = failed || probed === 0 ? previous?.lastSuccessAt : started
    statusCache.set(region, {
      at: started,
      signature,
      probes,
      failed,
      ...(lastSuccessAt === undefined ? {} : { lastSuccessAt }),
    })
  }
  return assemblePoolWebStatus(deps, region, probes, {
    cachedAt: new Date(started).toISOString(),
    ...(failed ? { stale: true } : {}),
    ...(failed && previous?.lastSuccessAt !== undefined
      ? { lastSuccessAt: new Date(previous.lastSuccessAt).toISOString() }
      : {}),
  })
}

/**
 * Build the document served to the card.
 *
 * Everything here is cheap and current: rows are rebuilt from the pool, so a
 * dead mark, a finished claim or a newly disabled account shows up immediately
 * instead of waiting for the cache. Only the probe answers are merged in.
 */
function assemblePoolWebStatus(
  deps: PoolStatusRouteOptions,
  region: PoolRegion,
  probes: ReadonlyMap<string, AccountProbes>,
  meta: { cachedAt?: string; stale?: boolean; lastSuccessAt?: string } = {},
): PoolWebStatus {
  // Only this region's accounts: the two gateways are separate providers, and
  // a card tab must never show the other region's credits or accounts.
  const accounts = deps.pool.list(region)
  // The tab strip always offers both gateways, matching how the plugin
  // registers its two providers: an empty region reads as "no accounts signed
  // in here yet", which is information the user wants, rather than a tab that
  // only appears after they have already done the work.
  const regions: readonly PoolRegion[] = ['cn', 'global']
  // The pin, reported at document level and only when it is still live. A pin
  // naming an account that is not in THIS region (the two gateways never share
  // an account) or that has been ignored entirely is omitted rather than
  // reported with an empty list, so the card cannot offer "stop preferring it"
  // for an account it cannot show.
  const pinnedId = deps.pool.preferredId()
  const preferredAccountId = pinnedId === undefined
    || !accounts.some(account => account.id === pinnedId)
    ? undefined
    : pinnedId
  // The selection the card diffs its draft against. Sourced from the
  // catalog, which is where the settings section pushes it.
  const selection: PoolWebModelSelection = deps.catalogs[region].currentSelection()
  const now = Date.now()
  const rows: PoolWebAccount[] = accounts.map(account => {
    const row = toWebAccount(
      account,
      deps.pool.isDisabled(account.id),
      deps.pool.preferredId() === account.id,
      deps.pool.creditReserveOf(account.id),
      deps.pool.isReserved(account.id),
    )
    const probe = probes.get(account.id)
    if (probe !== undefined) Object.assign(row, probe)
    // Today's automation take for this account, when the host wired a scheduler.
    // Absent means "earned nothing today", which the card renders as silence.
    const earned = deps.scheduler?.().earningsToday[account.id]
    if (earned !== undefined) Object.assign(row, { automationToday: earned })
    return row
  })
  const cooling = rows.filter(row => row.cooling).length
  // "In use now" is what actually served last, not what would serve next:
  // under `balanced` the next pick is a weighted draw, so there is no fixed
  // "next account" to report. Falls back to the head of the usable list before
  // the first request of the process, when nothing has served yet.
  const lastServed = deps.pool.lastServedId()
  const lastServedHere = lastServed === undefined
    ? undefined
    : accounts.find(account => account.id === lastServed)
  const firstUsable = lastServedHere ?? accounts.find(account => account.cooldownUntilMs <= now)
  let shim: { running: boolean; baseUrl?: string }
  if (deps.shim === undefined) {
    shim = { running: false }
  } else {
    try {
      shim = deps.shim()
    } catch {
      shim = { running: false }
    }
  }
  // The automation panel reads the scheduler when one is wired, and reports the
  // feature as off otherwise: a card showing an invented schedule would be worse
  // than one that says it is not running.
  const automation: AutomationStatus = deps.scheduler?.() ?? {
    enabled: false,
    running: false,
    checkinHours: [],
    reportHours: [],
    taskHours: [],
    streakHours: [],
    travelHours: [],
    compensationHours: [],
    jobs: {
      checkin: emptyAutomationJob(),
      report: emptyAutomationJob(),
      tasks: emptyAutomationJob(),
      streak: emptyAutomationJob(),
      travel: emptyAutomationJob(),
      compensation: emptyAutomationJob(),
    },
    claimableSeen: 0,
    earningsToday: {},
    runInProgress: false,
  }
  return {
    ok: accounts.length > 0 && cooling < accounts.length,
    accounts: rows,
    ...firstUsable === undefined ? {} : { activeAccountId: firstUsable.id },
    ...preferredAccountId === undefined ? {} : { preferredAccountId },
    cooling,
    // The card edits the *user-visible* list, so it gets the selection-applied
    // view: disabled models arrive flagged rather than dropped, which is what
    // lets the row render a checkbox in its real state.
    models: sortFreeFirst(deps.catalogs[region].current()).map(model => toWebModel({
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
      maxOutputTokens: model.maxOutputTokens,
      nativeContextWindow: model.contextWindow,
      ...model.multiplier === undefined ? {} : { multiplier: model.multiplier },
      ...model.tags === undefined ? {} : { tags: model.tags },
      ...model.supportedEfforts === undefined ? {} : { supportedEfforts: model.supportedEfforts },
      ...model.promos === undefined ? {} : { promos: model.promos },
      ...model.promoFeed === undefined ? {} : { promoFeed: model.promoFeed },
      supportsImages: model.supportsImages,
    }, selection)),
    selection,
    /* 逐模型的图像开关：设置页改完立刻反映到菜单的三态上。 */
    modelImages: deps.modelImages?.() ?? {},
    region,
    distribution: deps.pool.currentDistribution(),
    regions,
    shim,
    automation,
    creditReserves: deps.pool.creditReservesInOrder(),
    // The accounts thrown out of the pool. Reported on every region's document
    // (not just the one they came from) because the list is a property of the
    // machine, and the user has to be able to find an ignored account no matter
    // which tab they happen to be looking at.
    ignored: deps.ignoredAccounts?.() ?? [],
    // Where this region's list came from. The card shows a "built-in list
    // (offline)" note plus a retry when it is the static table, so a failed
    // startup fetch stops looking like the plugin deleted the user's models.
    catalogSource: deps.catalogs[region].currentSource(),
    // Each read ONCE: the double-call form used here (`…() === undefined ? {} :
    // { … : …() }`) parsed twice, and TypeScript narrows the first call but not
    // the second — so the spread carried `string | undefined` into a field
    // declared `?: string`.
    ...(() => {
      const updatedAt = deps.catalogs[region].catalogUpdatedAt()
      return updatedAt === undefined ? {} : { catalogUpdatedAt: updatedAt }
    })(),
    ...deps.catalogs[region].lastFetchError() === undefined
      ? {}
      : { catalogError: safeMessage(deps.catalogs[region].lastFetchError()) },
    // Files that were on disk but did not become accounts. Reported on every
    // region's document for the same reason as the ignore list is: it is a property
    // of the machine, and a short account list must be explainable from any tab.
    ...deps.pool.skippedFilesInOrder().length === 0
      ? {}
      : {
          skippedFiles: deps.pool.skippedFilesInOrder().map(entry => ({
            file: basename(entry.path),
            reason: entry.reason,
          })),
        },
    ...meta,
  }
}

/**
 * Mount the read-only routes on a context where `webServer` is available. The
 * caller uses `ctx.inject(['webServer'], ...)` so Desktop startup order cannot
 * make this registration disappear.
 */
export function registerPoolStatusRoute(ctx: Context, deps: PoolStatusRouteOptions): void {
  ctx.effect(() => {
    /**
     * R3a（复审）：32 条路由逐个注册，任何一条中途抛错都会让前面已注册的路由失去
     * 归属——cordis 不会为抛错的 effect 登记 disposer，于是它们一直占着路径并返回
     * 404/旧 handler。这里自己记账，失败时逆序释放已注册的部分再抛出。
     */
    const registered: (() => void)[] = []
    const register = (entry: Parameters<typeof ctx.webServer.register>[0]): (() => void) => {
      const dispose = ctx.webServer.register(entry)
      registered.push(dispose)
      return dispose
    }
    const disposeRegistered = (): void => {
      for (const dispose of registered.splice(0).reverse()) {
        try { dispose() } catch { /* 单条释放失败不阻断其余 */ }
      }
    }
    try {
    const disposeChannels = register({
      kind: 'exact',
      path: POOL_CHANNELS_PATH,
      handler: (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.channelsDocument === undefined) {
          return json(res, 503, { error: 'the login channels are not available in this build' })
        }
        try {
          json(res, 200, deps.channelsDocument())
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    const disposeStatus = register({
      kind: 'exact',
      path: POOL_STATUS_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        try {
          // The card asks for one region at a time; an unknown value falls back
          // to cn rather than 400-ing, because the tab strip is not the source
          // of truth and a typo should not blank the card.
          const params = new URL(req.url ?? '/', 'http://localhost').searchParams
          const region: PoolRegion = params.get('region') === 'global' ? 'global' : 'cn'
          // `refresh=1` is the user asking for a probe right now; anything else
          // (including the poll's `cache=1`) may be served from the 90 s answer.
          const force = params.get('refresh') === '1' || params.get('refresh') === 'true'
          json(res, 200, await poolWebStatus(deps, region, { force }))
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * Read the usage panel's aggregate.
     *
     * GET only and loopback origin only. It never carries a prompt: the
     * recorder holds counts and timings only, so this document is safe to hand
     * the browser by construction rather than by scrubbing something out of it.
     */
    const disposeUsage = register({
      kind: 'exact',
      path: POOL_USAGE_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.usage === undefined) {
          return json(res, 503, { error: 'usage accounting is not available in this build' })
        }
        try {
          json(res, 200, deps.usage())
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * Credits measured as spent TODAY.
     *
     * GET, no parameters. Read-only: one small JSON file that another plugin keeps
     * updated, so the strip can refresh it on its normal cadence. The answer is
     * `available: false` when nothing recorded the day — an observer that has not run
     * must not be reported as a measured zero.
     */
    const disposeCreditsToday = register({
      kind: 'exact',
      path: POOL_CREDITS_TODAY_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.creditsToday === undefined) {
          return json(res, 503, { error: 'measured credit accounting is not available in this build' })
        }
        try {
          json(res, 200, await deps.creditsToday())
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * The dashboard's credit history.
     *
     * GET only, `?days=N` and `?refresh=1` optional. This is the one route in the
     * plugin that talks to the billing meter on every cache miss, and the meter
     * rate-limits a burst with a bare 429 — so the host caches, and this handler
     * only forwards the two knobs that decide whether to use that cache.
     */
    const disposeSpendReport = register({
      kind: 'exact',
      path: POOL_SPEND_REPORT_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.spendReport === undefined) {
          return json(res, 503, { error: 'the credit dashboard is not available in this build' })
        }
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const rawDays = url.searchParams.get('days')
          const parsedDays = rawDays === null ? undefined : Number(rawDays)
          const days = parsedDays === undefined || !Number.isFinite(parsedDays) ? undefined : Math.trunc(parsedDays)
          json(res, 200, await deps.spendReport(days, url.searchParams.get('refresh') === '1'))
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * Re-fetch the upstream model catalog.
     *
     * Its own route, distinct from the account rescan, because that is the
     * distinction users were missing: a model list that had fallen back to the
     * static table could not be recovered from the card AT ALL — "detect
     * accounts again" only re-read the desktop snapshots, so the only way back
     * to the full roster was restarting DSH.
     *
     * POST only, loopback origin only. Returns the resulting roster size per
     * region so the card can confirm the refresh actually changed something.
     */
    const disposeCatalogRefresh = register({
      kind: 'exact',
      path: POOL_CATALOG_REFRESH_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.refreshCatalog === undefined) {
          return json(res, 503, { error: 'catalog refresh is not available in this build' })
        }
        try {
          const result = await deps.refreshCatalog()
          invalidatePoolStatus()
          json(res, 200, { ok: true, ...result })
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    const disposeRescan = register({
      kind: 'exact',
      path: POOL_RESCAN_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        try {
          const accounts = await deps.pool.scan()
          invalidatePoolStatus()
          json(res, 200, { accounts: accounts.length })
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    const disposeReset = register({
      kind: 'exact',
      path: POOL_RESET_COOLDOWN_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        deps.pool.resetCooldowns()
        invalidatePoolStatus()
        json(res, 200, { ok: true })
      },
    })
    // The only mutating route: it collects a daily reward, so it is guarded on
    // three axes — POST only, loopback origin only, and an explicit `accountId`
    // body field. The optional `provider`/`region` pair scopes the lookup to
    // one lane; without it a duplicate id across the pool is refused as
    // ambiguous. An ambiguous request can never claim on the wrong account
    // (and never on every account at once).
    const disposeCheckin = register({
      kind: 'exact',
      path: POOL_CHECKIN_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        try {
          const body = await readJsonBody(req)
          const accountId = typeof body['accountId'] === 'string' ? body['accountId'] : ''
          if (accountId === '') return json(res, 400, { error: 'accountId is required' })
          const requestedProvider = body['provider']
          if (requestedProvider !== undefined && requestedProvider !== 'buddy' && requestedProvider !== 'workbuddy') {
            return json(res, 400, { error: 'invalid provider' })
          }
          const requestedRegion = body['region']
          if (requestedRegion !== undefined && requestedRegion !== 'cn' && requestedRegion !== 'global') {
            return json(res, 400, { error: 'invalid region' })
          }
          const providerRegion: PoolRegion | undefined = requestedProvider === 'buddy'
            ? 'cn'
            : requestedProvider === 'workbuddy' ? 'global' : undefined
          if (providerRegion !== undefined && requestedRegion !== undefined && providerRegion !== requestedRegion) {
            return json(res, 400, { error: 'provider and region do not match' })
          }
          const region = providerRegion ?? requestedRegion
          const candidates = region === undefined ? deps.pool.list() : deps.pool.list(region)
          const matches = candidates.filter(item => item.id === accountId)
          if (matches.length === 0) return json(res, 404, { error: 'unknown account' })
          if (matches.length > 1) return json(res, 409, { error: 'ambiguous account: more than one lane account matches this id' })
          if (isHandoffFrozenAccount(accountId)) {
            return json(res, 409, { code: 'handoff-frozen', error: '该账号已迁往 Magpie 托管并冻结，本地签到已停用（未登出上游会话）' })
          }
          const account = matches[0]!
          /**
           * A benched sign-in must not be probed again by a button press.
           *
           * The upstream already answered 401/403 for it, and `poolWebStatus`
           * skips it for exactly that reason. Sending the same dead token from
           * here only earns another guaranteed 401 and prints "领取失败" over a
           * problem no retry can fix.
           */
          const deadReason = credentialDeadReasonOf(account)
          if (deadReason !== undefined) return json(res, 409, { code: 'credential-dead', error: credentialDeadNotice(deadReason) })
          /**
           * 先拿一份「能用」的凭据再发请求。
           *
           * 以前这里直接用 `account.credential`：凭据过期时上游回 401，用户看到
           * 的只有「领取失败」，而同一时刻对话正常（对话路径会先 ensureFresh）。
           *
           * `deferred` 必须与「失效」分开：另一个进程正持有续期租约、这次一个
           * token 都没花，把它讲成「登录已失效，请重新登录」是在让用户去修一个
           * 没有坏的东西。
           */
          const outcome = deps.pool.credentialOutcome === undefined
            ? { kind: 'ok' as const, credential: account.credential }
            : await deps.pool.credentialOutcome(accountId)
          if (outcome.kind === 'deferred') {
            return json(res, 409, {
              code: 'refresh-deferred',
              error: '这个账号的凭据正在由另一个进程续期，本次没有发起领取；请稍后重试',
            })
          }
          /**
           * 渠道包账号的访问令牌已过期（或临期）：续期归渠道包，本池不拥有
           * 续期权，也不该拿旧 token 去撞一次必 401 的请求。返回「等待外部
           * 续期」，既不发请求，也不写死标记 —— 账号并未失效，只是暂时不可用。
           */
          if (outcome.kind === 'externally-managed') {
            return json(res, 409, {
              code: 'externally-managed',
              error: '这个账号的续期归外部来源负责（渠道包/桌面端/导入来源，本池不主动花 refresh token），当前访问令牌已过期或临期；请等待外部续期或重新登录/导入后重试',
            })
          }
          if (outcome.kind !== 'ok') {
            // `CredentialOutcome` 只剩 'unavailable' 走到这里（deferred / externally-managed
            // 已在上方分流）。'unavailable' 也可能是只读凭据过期、无 refresh token 或账号消失，
            // 只有池内当前凭据确实带吊销摘要（deadReason === 'revoked'）才讲「已被上游吊销」。
            const freshAccount = deps.pool.list().find(item => item.id === accountId)
            const currentDeadReason = freshAccount === undefined ? undefined : credentialDeadReasonOf(freshAccount)
            if (currentDeadReason === 'revoked') {
              return json(res, 409, { code: 'credential-dead', error: credentialDeadNotice('revoked') })
            }
            if (currentDeadReason !== undefined) {
              return json(res, 409, { code: 'credential-dead', error: credentialDeadNotice(currentDeadReason) })
            }
            return json(res, 409, {
              code: 'credential-unavailable',
              error: '这个账号的凭据当前不可用（访问令牌过期、缺少可用 refresh token 或续期未完成），未确认被上游吊销；本次没有发起领取，请稍后重试或确认续期来源后再试',
            })
          }
          const credential = outcome.credential
          const before = await deps.client.fetchCheckinStatus(credential)
          // Second guard: never re-claim a reward the status already reports as
          // collected. Protects against a double-click or a stale card.
          if (!before.active) return json(res, 409, { error: 'check-in activity is not active' })
          if (before.todayCheckedIn) {
            invalidatePoolStatus()
            return json(res, 200, { ok: true, alreadyCheckedIn: true, claim: { credit: 0, streakDays: before.streakDays, isStreakDay: before.isStreakDay } })
          }
          const claim = await deps.client.claimDailyCheckin(credential)
          invalidatePoolStatus()
          json(res, 200, { ok: true, claim })
        } catch (error: unknown) {
          const message = safeMessage(error)
          /**
           * 401 说清楚该做什么。
           *
           * 「领取失败」没有信息量：它可能是活动没有、可能今天已经领过、也可能是
           * 登录态彻底过期（refresh token 也过了）。实测这一类占失败的大多数，
           * 而用户能做的动作只有一个 —— 在账号池卡片点「重新登录」或「添加账号」。
           * 官方桌面端重登不会回到本池，所以不往那里指路。
           */
          if (/401|rejected this credential/i.test(message)) {
            return json(res, 409, {
              error: '这个账号的登录已失效（上游返回 401），refresh token 也过期了。请在账号池卡片点「重新登录」或「添加账号」重新授权，然后在卡片上重新检测账号后再领取。',
            })
          }
          json(res, 500, { error: message })
        }
      },
    })
    // Model selection is the second mutating route. It only ever writes the
    // plugin's own settings namespace, and it validates the shape here rather
    // than trusting the browser: ids must be strings and budgets must be
    // positive integers, so a malformed body cannot poison the settings file.
    const disposeModelsSave = register({
      kind: 'exact',
      path: POOL_MODELS_SAVE_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.saveSelection === undefined) {
          return json(res, 503, { error: 'settings service unavailable; model selection cannot be saved' })
        }
        try {
          const body = await readJsonBody(req)
          const selection = parseSelection(body)
          if (selection === undefined) return json(res, 400, { error: 'invalid selection payload' })
          // The region travels with the payload: one tab's save must not
          // touch the other tab's list. An unknown value falls back to cn.
          const region: PoolRegion = body['region'] === 'global' ? 'global' : 'cn'
          await deps.saveSelection(region, selection)
          invalidatePoolStatus(region)
          json(res, 200, { ok: true, region, selection })
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * Set one model's image answer for one channel.
     *
     * Same guards as the selection route next door — POST only, loopback origin
     * only, shape validated here rather than trusted — because this write moves
     * the host's attachment gate: publishing `image` for a model that cannot read
     * images sends the user's pictures to a vendor that will reject the turn.
     */
    const disposeModelImage = register({
      kind: 'exact',
      path: POOL_MODEL_IMAGE_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.setModelImageOverride === undefined) {
          return json(res, 503, { error: 'settings service unavailable; the image switch cannot be saved' })
        }
        try {
          const body = await readJsonBody(req)
          const patch = parseModelImage(body)
          if (patch === undefined) return json(res, 400, { error: 'invalid model image payload' })
          await deps.setModelImageOverride(patch.provider, patch.modelId, patch.images)
          invalidatePoolStatus()
          json(res, 200, { ok: true, ...patch })
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    // Flip one account in or out of rotation. POST only, loopback origin only,
    // and the id must already be a known account — the card cannot invent one.
    const disposeAccountDisable = register({
      kind: 'exact',
      path: POOL_ACCOUNT_DISABLE_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.setAccountDisabled === undefined) {
          return json(res, 503, { error: 'settings service unavailable; the account switch cannot be saved' })
        }
        try {
          const body = await readJsonBody(req)
          const known = new Set(deps.pool.list().map(account => account.id))
          const toggle = parseAccountToggle(body, id => known.has(id))
          if (toggle === undefined) return json(res, 400, { error: 'invalid account toggle payload' })
          await deps.setAccountDisabled(toggle.accountId, toggle.disabled)
          invalidatePoolStatus()
          json(res, 200, { ok: true, ...toggle })
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * Throw one account out of the pool for good, or take it back.
     *
     * Same three guards as the disable route — POST only, loopback origin only,
     * and an explicit `accountId` — plus the semantic split in
     * {@link parseAccountIgnore}: ignoring checks the pool, un-ignoring checks
     * the ignore list.
     *
     * The credential FILE is deliberately left alone. Deleting it would sign the
     * desktop app out (the live file IS the app's current session) and would not
     * even stick, since the app rewrites it on the next sign-in. Ignoring is
     * enforced on the read side instead, which is both reversible and durable.
     */
    const disposeAccountIgnore = register({
      kind: 'exact',
      path: POOL_ACCOUNT_IGNORE_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.setAccountIgnored === undefined) {
          return json(res, 503, { error: 'settings service unavailable; the ignore list cannot be saved' })
        }
        try {
          const body = await readJsonBody(req)
          const knownInPool = new Set(deps.pool.list().map(account => account.id))
          const knownIgnored = new Set((deps.ignoredAccounts?.() ?? []).map(entry => entry.id))
          const parsed = parseAccountIgnore(
            body,
            id => knownInPool.has(id),
            id => knownIgnored.has(id),
          )
          if (parsed === undefined) return json(res, 400, { error: 'invalid account ignore payload' })
          const outcome = await deps.setAccountIgnored(parsed.accountId, parsed.ignored)
          /*
           * Un-ignoring only removes an entry from the list. It does NOT prove
           * the credential still exists, so a 200 here must carry the result of
           * the rescan (#287). Without this the card said "已恢复账号" while both
           * the pool and the ignore list were empty.
           */
          if (!parsed.ignored && outcome !== undefined && outcome.restored === false) {
            return json(res, 409, {
              ok: false,
              ...parsed,
              restored: false,
              error: '账号已从忽略清单移除，但扫描后仍未回到账号池；凭据可能已不存在，请重新登录或重新导入。',
            })
          }
          const restored = outcome !== undefined && outcome.restored === true
          invalidatePoolStatus()
          json(res, 200, { ok: true, ...parsed, ...restored ? { restored: true } : {} })
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * 彻底删除一个「已移出」的账号。
     *
     * 为什么还需要一条路由：ignore 已经把账号挡在读侧之外，但它的凭据仍然躺在
     * `accounts.json`（明文 token）、上一代 `.bak` 和插件的快照副本里。想要"这台机器
     * 上真的没有它了"，必须把这三处一并清掉 —— 同时又不能删掉桌面端的 live 凭据文件
     * （那是别的应用正在用的会话，删了等于把它登出，而且它下次登录又会写回来）。
     *
     * 因此这里只做两件事：清本地记录、留一条 `purgedAt` 墓碑。墓碑必须留着 ——
     * 没有它，下一次扫描会从桌面端的 `.info` 把账号原样读回来。
     *
     * 上游的登录态**不碰**：仓库里没有经过验证的 `/logout` 接口，猜一个端点的代价
     * 是拿用户的会话去撞。界面会明确告诉用户去官方客户端退出登录。
     */
    const disposeAccountPurge = register({
      kind: 'exact',
      path: POOL_ACCOUNT_PURGE_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.purgeAccount === undefined) {
          return json(res, 503, { error: 'settings service unavailable; the purge cannot be saved' })
        }
        try {
          const body = await readJsonBody(req)
          const accountId = typeof body['accountId'] === 'string' ? body['accountId'].trim() : ''
          if (accountId === '') return json(res, 400, { error: 'accountId is required' })
          /*
            只接受"已经是已移出"的账号：purge 是"移出"的第二段，不是一条绕过它的捷径。
            已经不在池里、也不在忽略清单里的 id 说明它本来就不存在，答 404 比假装删掉好。
          */
          const knownIgnored = (deps.ignoredAccounts?.() ?? []).find(entry => entry.id === accountId)
          const knownInPool = deps.pool.list().some(account => account.id === accountId)
          if (knownIgnored === undefined && !knownInPool) {
            return json(res, 404, { error: 'unknown account', accountId })
          }
          const outcome = await deps.purgeAccount(accountId)
          invalidatePoolStatus()
          const rewritten = [...outcome.rewritten ?? []]
          const deleted = [...outcome.deleted ?? []]
          const unresolved = [...outcome.unresolved ?? []]
          json(res, 200, {
            ok: true,
            accountId,
            purged: true,
            removed: outcome.removed,
            ...rewritten.length === 0 ? {} : { rewritten },
            ...deleted.length === 0 ? {} : { deleted },
            ...unresolved.length === 0 ? {} : { unresolved },
            note: unresolved.length === 0
              ? '已从本地彻底移除；如需撤销服务端登录态，请在官方 WorkBuddy 客户端退出登录。'
              : '本地记录已清理，但这些文件没能确认归属，未做改动；如需撤销服务端登录态，请在官方 WorkBuddy 客户端退出登录。',
          })
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * 显式重新登录/添加成功：把这个账号从「已移出」里放回来（#366）。
     *
     * 与 `/accounts/ignored` 的区别在触发条件，不在效果：那边是用户在清单里按
     * 「恢复」，这边是用户**重新登录/添加**了同一个账号。墓碑挡的是被动回扫 ——
     * 桌面端后台重写一次凭据、一次普通扫描 —— 但用户自己扫码重新授权之后还挡着，
     * 「彻底删除」就变成一条永远回不去的单行道。
     *
     * 只接受这两条 lane 的渠道 id，且必须带上 pack 侧那次登录的 `accountId`：
     * 后端据此解析出池内账号身份，所以这里没有「清空整份清单」这种用法。
     */
    const disposeAccountAdopt = register({
      kind: 'exact',
      path: POOL_ACCOUNT_ADOPT_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.adoptSignedInAccount === undefined) {
          return json(res, 503, { error: 'settings service unavailable; the ignore list cannot be saved' })
        }
        try {
          const body = await readJsonBody(req)
          const provider = typeof body['provider'] === 'string' ? body['provider'].trim() : ''
          const accountId = typeof body['accountId'] === 'string' ? body['accountId'].trim() : ''
          if (!PACK_REGION_CHANNELS.includes(provider)) {
            return json(res, 400, { error: 'provider must be buddy or workbuddy' })
          }
          if (accountId === '') return json(res, 400, { error: 'accountId is required' })
          const outcome = await deps.adoptSignedInAccount(provider, accountId)
          if (outcome.adopted) invalidatePoolStatus()
          json(res, 200, { ok: true, provider, signInId: accountId, ...outcome })
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    // 强制刷新单个账号的登录态。凭据来自桌面端实时文件，刷新可能失败，
    // 返回 refreshed 让卡片知道是真刷新还是只重载了视图。
    const disposeAccountRefresh = register({
      kind: 'exact',
      path: POOL_ACCOUNT_REFRESH_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        try {
          const body = await readJsonBody(req)
          const accountId = typeof body['accountId'] === 'string' ? body['accountId'] : ''
          if (accountId === '') return json(res, 400, { error: 'accountId is required' })
          if (!deps.pool.list().some(account => account.id === accountId)) {
            return json(res, 404, { error: 'unknown account' })
          }
          if (isHandoffFrozenAccount(accountId)) {
            return json(res, 409, { code: 'handoff-frozen', error: '该账号已迁往 Magpie 托管并冻结，本地刷新已停用' })
          }
          const refreshed = await deps.pool.refreshAccount(accountId, { force: true })
          // `undefined` is "another process is renewing it right now" — neither a
          // success nor a failure, so the card must not say either.
          invalidatePoolStatus()
          json(res, 200, refreshed === undefined
            ? { ok: true, refreshed: false, deferred: true, accountId }
            : { ok: true, refreshed, accountId })
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    const disposeAccountPrefer = register({
      kind: 'exact',
      path: POOL_ACCOUNT_PREFER_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.setPreferredAccount === undefined) {
          return json(res, 503, { error: 'the preferred account cannot be saved in this build' })
        }
        try {
          const body = await readJsonBody(req)
          // Known across BOTH regions, not this one: the pin is a property of the
          // whole pool, so a card tab for the other gateway must be able to move
          // it. A pin that only the other region's document reports would leave
          // the user unable to see what they chose.
          const known = new Set(deps.pool.list().map(account => account.id))
          const parsed = parseAccountPrefer(body, id => known.has(id))
          if (parsed === undefined) return json(res, 400, { error: 'invalid account prefer payload' })
          await deps.setPreferredAccount(parsed.accountId)
          invalidatePoolStatus()
          json(res, 200, { ok: true, ...parsed })
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * 积分自动化总开关：写设置 + 立刻应用 + 回读调度器状态。
     *
     * 卡片以前直接写 settingsScope（配置表单）。表单写入只落到文档，运行中的
     * 调度器要等宿主重新发布配置才会重读 —— 有宿主线上根本不发那个事件（代码
     * 里为模型选择专门留了 10 秒兜底，自动化没有），于是开关「保存成功」却永远
     * 显示为关，且没有任何错误。这条路由把写入与应用合成一步，回答的是调度器
     * 本身的真实状态；两者不一致就明确报错，而不是回一个成功。
     */
    const disposeAutomationSet = register({
      kind: 'exact',
      path: POOL_AUTOMATION_SET_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.setAutomationEnabled === undefined) {
          return json(res, 503, { error: 'automation cannot be saved in this build' })
        }
        try {
          const body = await readJsonBody(req)
          const parsed = parseAutomationSwitch(body)
          if (parsed === undefined) return json(res, 400, { error: 'invalid automation switch payload' })
          const automation = await deps.setAutomationEnabled(parsed.enabled, parsed.hours, parsed)
          if (automation.enabled !== parsed.enabled) {
            // A persisted setting the scheduler did not adopt is NOT a success.
            return json(res, 500, {
              error: `自动化没有生效（期望 ${String(parsed.enabled)}，实际 ${String(automation.enabled)}）`,
              automation,
            })
          }
          invalidatePoolStatus()
          json(res, 200, { ok: true, enabled: parsed.enabled, automation })
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * Run one automation job on demand.
     *
     * POST only, loopback origin only, and the job name must be one of the four
     * real jobs, so the card cannot name an arbitrary job. This exists so the
     * automation is verifiable without waiting for its scheduled hour.
     */
    const disposeAutomationRun = register({
      kind: 'exact',
      path: POOL_AUTOMATION_RUN_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.runAutomation === undefined) {
          return json(res, 503, { error: 'automation is not available in this build' })
        }
        try {
          const body = await readJsonBody(req)
          const run = parseAutomationRun(body)
          if (run === undefined) return json(res, 400, { error: 'invalid automation run payload' })
          const disabledTasks = deps.scheduler?.().disabledTasks ?? []
          const blockReason = automationRunBlockReason(run.job, disabledTasks)
          if (blockReason !== undefined) {
            invalidatePoolStatus()
            return json(res, 200, { ok: false, job: run.job, started: false, disabled: true, reason: blockReason })
          }
          // Start, do not await: the pass runs for tens of seconds and the card
          // polls the status document for progress and earnings. Holding this
          // request open would time out and read as a hung button.
          const started = deps.runAutomation(run.job, run.force === true)
          /**
           * issue #222：started=false 以前仍回 ok:true，前端把它静默吞掉，
           * 用户点「立即执行」像没反应。现在明确回 ok:false + reason，
           * 卡片可以据此显示「已在运行中」，且不改任何布局。
           */
          invalidatePoolStatus()
          json(res, 200, {
            ok: started,
            job: run.job,
            started,
            ...(started ? {} : { reason: 'automation is already running' }),
          })
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * Set or clear one account's reserved-credit floor.
     *
     * POST only, loopback origin only, and the id must already be a known
     * account: the card cannot invent an id, and a stale tab must not leave
     * orphan keys in the settings file.
     */
    const disposeCreditReserve = register({
      kind: 'exact',
      path: POOL_CREDIT_RESERVE_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.setCreditReserve === undefined) {
          return json(res, 503, { error: 'settings service unavailable; the reserve cannot be saved' })
        }
        try {
          const body = await readJsonBody(req)
          const known = new Set(deps.pool.list().map(account => account.id))
          const parsed = parseCreditReserve(body, id => known.has(id))
          if (parsed === undefined) return json(res, 400, { error: 'invalid credit reserve payload' })
          await deps.setCreditReserve(parsed.accountId, parsed.reserve)
          invalidatePoolStatus()
          json(res, 200, { ok: true, ...parsed })
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * Read the aggregate lane: the whole registry, each provider's state, and the
     * model rows the lane currently offers.
     *
     * GET only, loopback origin only, and token-free by CONSTRUCTION rather than
     * by scrubbing: `aggregateStatusOf` builds each provider row field by field
     * and never copies the key, so there is nothing to redact and a future field
     * cannot accidentally leak one.
     *
     * Not folded into the status document: that one is polled every 30 seconds,
     * and carrying 76 provider records on every poll would make the pool card's
     * refresh cost proportional to a directory nobody is looking at.
     */
    const disposeAggregate = register({
      kind: 'exact',
      path: POOL_AGGREGATE_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.aggregateDocument === undefined) {
          return json(res, 503, { error: 'the aggregate lane is not available in this build' })
        }
        try {
          json(res, 200, await deps.aggregateDocument())
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * Save one aggregate provider's setting, or flip the lane's own switch.
     *
     * POST only, loopback origin only, and one provider per request — the host
     * side does read-modify-write, so two tabs editing two providers cannot
     * clobber each other.
     *
     * The answer is the WHOLE document rather than `{ok:true}`: the card has to
     * re-read the roster anyway (a new key changes which models the picker
     * offers), and returning it here is what makes a save visible without a
     * second round trip.
     */
    const disposeAggregateSave = register({
      kind: 'exact',
      path: POOL_AGGREGATE_SAVE_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.saveAggregate === undefined) {
          return json(res, 503, { error: 'the aggregate lane is not available in this build' })
        }
        try {
          const body = await readJsonBody(req)
          const patch = parseAggregatePatch(body)
          if (patch === undefined) return json(res, 400, { error: 'invalid aggregate patch payload' })
          json(res, 200, { ok: true, ...(await deps.saveAggregate(patch)) })
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * Verify one provider's key with a cheap non-generating call.
     *
     * Its own route, not a side effect of saving, because this is the ONLY
     * aggregate action that talks to the network. Folding it into "save" would
     * mean every keystroke-confirm spends the provider's rate limit behind the
     * user's back — and a probe that fails would be indistinguishable from a
     * save that failed.
     *
     * The answer never carries the key: `probeAggregateProvider` redacts it out
     * of the provider's own message, because a 401 body routinely echoes the
     * rejected key back.
     */
    const disposeAggregateTest = register({
      kind: 'exact',
      path: POOL_AGGREGATE_TEST_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.probeAggregate === undefined) {
          return json(res, 503, { error: 'the aggregate lane is not available in this build' })
        }
        try {
          const body = await readJsonBody(req)
          const providerId = parseProviderId(body)
          if (providerId === undefined) return json(res, 400, { error: 'invalid aggregate provider payload' })
          json(res, 200, await deps.probeAggregate(providerId))
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * Send one real streaming call to one model.
     *
     * This is the plugin's only route that spends the user's credits, which is
     * why it is POST-only and loopback-only and why it exists as its own route
     * rather than as a flag on the status document: a status read happens every
     * time the settings card opens, and a probe hidden inside it would bill the
     * user for looking at their own configuration.
     *
     * The abort signal is threaded from the request so that closing the settings
     * card stops a probe mid-flight instead of leaving it streaming against a
     * model the user has already stopped looking at.
     */
    const disposeModelProbe = register({
      kind: 'exact',
      path: POOL_MODEL_PROBE_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.probeModel === undefined) {
          return json(res, 503, { error: 'the connectivity probe is not available in this build' })
        }
        const controller = new AbortController()
        req.on('aborted', () => { controller.abort() })
        try {
          const body = await readJsonBody(req)
          const probe = parseModelProbe(body)
          if (probe === undefined) return json(res, 400, { error: 'invalid model probe payload' })
          json(res, 200, await deps.probeModel(probe.provider, probe.model, controller.signal))
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        } finally {
          controller.abort()
        }
      },
    })
    /**
     * Fetch one provider's live model list and write it back as its discovered
     * set.
     *
     * Separate from the probe because it COMMITS: it changes what the provider
     * contributes to the model picker. A failed round keeps the previous roster
     * — the asymmetry is deliberate, because a flaky listing that emptied the
     * roster would delete models the user configured on purpose.
     *
     * An authoritative EMPTY listing is a real answer and does commit: the
     * provider serves nothing under this key, and reporting `committed: 0`
     * rather than an error is what tells the user which of the two happened.
     */
    /**
     * Read what models several login channels contribute right now.
     *
     * Cheap and side-effect free, unlike the probe above: this only asks the
     * host's registry what it already knows, so it can be a plain POST without
     * the billing argument. POST rather than GET because the provider list is
     * genuinely a body — a GET would mean either a long query string or a
     * hard-coded roster, and the roster changes when the plugin does.
     *
     * A provider the host cannot answer for is omitted from the map rather than
     * reported empty, because "no adapter" and "publishes nothing" are different
     * things to say to a user staring at a channel card.
     */
    const disposeChannelModels = register({
      kind: 'exact',
      path: POOL_CHANNEL_MODELS_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.channelModels === undefined) {
          return json(res, 503, { error: 'the login channels are not available in this build' })
        }
        try {
          const body = await readJsonBody(req)
          const providers = parseProviderList(body)
          if (providers === undefined) return json(res, 400, { error: 'invalid channel models payload' })
          /*
           * `imageOverrides` rides along with the facts because the card draws
           * both on the same model row and this is already one round trip per
           * page load. It is the answer the user GAVE (on / off), not the
           * capability that came out of it — the capability is in `models`.
           */
          json(res, 200, {
            models: await deps.channelModels(providers, parseChannelModelIds(body)),
            imageOverrides: deps.modelImages?.() ?? {},
          })
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    const disposeAggregateDiscover = register({
      kind: 'exact',
      path: POOL_AGGREGATE_DISCOVER_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.discoverAggregate === undefined) {
          return json(res, 503, { error: 'the aggregate lane is not available in this build' })
        }
        try {
          const body = await readJsonBody(req)
          const providerId = parseProviderId(body)
          if (providerId === undefined) return json(res, 400, { error: 'invalid aggregate provider payload' })
          json(res, 200, await deps.discoverAggregate(providerId))
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    // The login-channel list. GET only, and answered even when the pack failed
    // to mount: an `unavailable` state plus its reason is far more actionable than
    // a 503, because the card can then say what went wrong instead of guessing.
    /**
     * The chain list plus the roster its members are drawn from.
     *
     * GET only. Deliberately not part of the pool status document: chains change
     * only when the user edits them, while the pool card polls every 30 seconds,
     * and rebuilding the chain catalog on every one of those polls would resolve
     * members nobody is looking at.
     */
    const disposeCombos = register({
      kind: 'exact',
      path: POOL_COMBOS_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.combosDocument === undefined) {
          return json(res, 503, { error: 'the routing chains are not available in this build' })
        }
        try {
          // `await` is safe for both shapes: awaiting a non-promise yields it.
          json(res, 200, await deps.combosDocument())
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * 路由组：GET 读文档，POST {groups:[…]} 整体替换并刷新 catalog（阶段 B4-4）。
     * 与 combos 同构；空数组是合法「清空全部组」，但 body 里必须真的带了 groups 键，
     * 防止一次格式错误的请求把整张表抹掉。
     */
    const disposeGroups = register({
      kind: 'exact',
      path: POOL_GROUPS_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.groupsDocument === undefined) {
          return json(res, 503, { error: 'the routing groups are not available in this build' })
        }
        try {
          json(res, 200, await deps.groupsDocument())
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    const disposeGroupsSave = register({
      kind: 'exact',
      path: POOL_GROUPS_SAVE_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.saveGroups === undefined) {
          return json(res, 503, { error: 'the routing groups are not available in this build' })
        }
        try {
          const body = await readJsonBody(req)
          // R4d（裁决）：只接受 {groups: [...]} 对象格式，不接受裸数组；提示与实际一致。
          const raw = body['groups']
          if (!Array.isArray(raw)) {
            return json(res, 400, { error: 'expected {groups: [...]}' })
          }
          // R4d/R4e：保存前整表校验，非法提交不覆盖原表。
          const checked = validateGroupSubmission(raw)
          if (checked.error !== undefined) return json(res, 400, { error: checked.error })
          json(res, 200, await deps.saveGroups(raw))
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * 实时路由决策轨迹（CreditDot 弹窗）：GET 读最近若干次请求怎么路由的。
     * 只含模型 id / 失败类型 / 状态码，不含任何凭据；进程内环形缓冲。
     */
    const disposeRouteTrace = register({
      kind: 'exact',
      path: POOL_ROUTE_TRACE_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const raw = url.searchParams.get('limit')
        const parsed = raw === null ? 8 : Number(raw)
        const limit = Number.isFinite(parsed) ? Math.trunc(parsed) : 8
        return json(res, 200, {
          seq: latestDecisionSeq(),
          routes: recentDecisions(limit),
        })
      },
    })
    /**
     * Estimated credit spend, per channel.
     *
     * GET, `?days=N` optional. Read-only and cheap: the ledger roll-up is arithmetic
     * over a file the pack already keeps, so the strip can refresh on every turn
     * without touching an upstream.
     */
    const disposeCreditsSpend = register({
      kind: 'exact',
      path: POOL_CREDITS_SPEND_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.creditsSpend === undefined) {
          return json(res, 503, { error: 'credit accounting is not available in this build' })
        }
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const raw = url.searchParams.get('days')
          const parsed = raw === null ? undefined : Number(raw)
          json(res, 200, await deps.creditsSpend(
            parsed === undefined || !Number.isFinite(parsed) ? undefined : Math.trunc(parsed),
          ))
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * Replace the whole chain table.
     *
     * POST only, one table per request (see `POOL_COMBOS_SAVE_PATH`). The write
     * refreshes the running catalog before answering, so a chain saved here is
     * pickable in the same breath — the same reason the aggregate save does it.
     */
    const disposeCombosSave = register({
      kind: 'exact',
      path: POOL_COMBOS_SAVE_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.saveCombos === undefined) {
          return json(res, 503, { error: 'the routing chains are not available in this build' })
        }
        try {
          const body = await readJsonBody(req)
          // Two shapes, because one of them shipped. The card now posts
          // `{ combos: […] }`; the build that predates that fix posted a BARE
          // ARRAY. Reading only `body['combos']` made the bare-array body
          // `undefined`, which fell into a `?? []` fallback and saved an EMPTY
          // table — answering 200, so the panel said "Saved" while every chain
          // was gone. That is the "保存了没法用" report.
          //
          // Both shapes are accepted so an already-installed card cannot wipe a
          // table. What is NOT accepted is a body that names no table at all:
          // that is a caller bug, and answering 200 with an empty replacement is
          // the one response that destroys data without saying so.
          const raw = Array.isArray(body) ? body : body['combos']
          if (!Array.isArray(raw)) {
            return json(res, 400, {
              error: 'expected {combos: [...]} (or a bare array from older clients); '
                + 'refusing to replace the chain table with an empty one',
            })
          }
          /*
           * #216：`normalizeCombos` 会把「没有成员」和「id 撞车」的链静默丢掉。
           * 那两条规则本身是对的，但放在写盘里做，用户看到的是 200 +「链已保存」，
           * 表格里一条也没多。与路由组同一做法：保存前整表校验，非法提交不覆盖
           * 原表，并把是哪一条说清楚。
           */
          const refused = validateComboSubmission(raw)
          if (refused !== undefined) return json(res, 400, { error: refused })
          json(res, 200, await deps.saveCombos(raw))
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * The relay's state, and the only way to change it.
     *
     * Deliberately one route for both verbs rather than a relay setting added to
     * the settings schema: the relay is a network listener, and the one action
     * that must always be reachable is turning it off. A switch buried in a
     * settings form the host renders is a worse place to look for "stop exposing
     * my account pool to the office Wi-Fi".
     */
    const disposeRelay = register({
      kind: 'exact',
      path: POOL_RELAY_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET' && req.method !== 'POST') {
          return json(res, 405, { error: 'method not allowed' })
        }
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) return json(res, 403, { error: 'origin-not-trusted' })
        if (deps.relayDocument === undefined || deps.saveRelay === undefined) {
          return json(res, 503, { error: 'the LAN relay is not available in this build' })
        }
        try {
          if (req.method === 'GET') {
            json(res, 200, await deps.relayDocument())
            return
          }
          const body = await readJsonBody(req)
          json(res, 200, await deps.saveRelay(body))
        } catch (error: unknown) {
          json(res, 500, { error: safeMessage(error) })
        }
      },
    })
    /**
     * Is there a newer build?
     *
     * `POST` forces a fresh read — that is the panel's button, and a button that silently
     * returns a cached answer is indistinguishable from one that did nothing.
     */
    let cachedDisplayVersion: string | undefined
    const poolDisplayVersion = (): string => {
      if (cachedDisplayVersion !== undefined) return cachedDisplayVersion
      const rootDir = fileURLToPath(new URL('..', import.meta.url))
      cachedDisplayVersion = formatPoolDisplayVersion(POOL_VERSION, readGitDisplayInfo(rel => {
        try {
          return readFileSync(isAbsolute(rel) ? rel : join(rootDir, rel), 'utf8')
        } catch { return null }
      }))
      return cachedDisplayVersion
    }
    const disposeUpdate = register({
      kind: 'exact',
      path: POOL_UPDATE_CHECK_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET' && req.method !== 'POST') {
          return json(res, 405, { error: 'method not allowed' })
        }
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) {
          return json(res, 403, { error: 'origin-not-trusted' })
        }
        try {
          const status = await checkLocalUpdate({ force: req.method === 'POST' })
          return json(res, 200, { ...status, displayVersion: poolDisplayVersion() })
        } catch (error: unknown) {
          return json(res, 200, {
            current: 'unknown',
            newer: false,
            error: safeMessage(error),
            checkedAt: new Date().toISOString(),
          })
        }
      },
    })

    /**
     * Install the newest build.
     *
     * `POST` only, and the BODY is ignored: the version comes from the same check the panel
     * shows, never from the caller. An endpoint that writes `package.json` must not take a
     * version string on trust.
     */
    const disposeInstall = register({
      kind: 'exact',
      path: POOL_UPDATE_INSTALL_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) {
          return json(res, 403, { error: 'origin-not-trusted' })
        }
        try {
          const body = await readJsonBody(req).catch((): Record<string, unknown> => ({}))
          return json(res, 200, await updateToLatest({ forceReinstall: body['reinstall'] === true }))
        } catch (error: unknown) {
          // updateToLatest 自己的失败都已经是中文；这里只兜底它没预料到的异常，同样给中文，
          // 并说明数据没动 —— 抛出发生在改 package.json 之前（它是最后一步）。
          return json(res, 200, { ok: false, restartRequired: false, error: `更新失败（${safeMessage(error)}），插件和数据都没有改动` })
        }
      },
    })

    const disposeUpdateChannel = register({
      kind: 'exact',
      path: POOL_UPDATE_CHANNEL_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET' && req.method !== 'POST') {
          return json(res, 405, { error: 'method not allowed' })
        }
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) {
          return json(res, 403, { error: 'origin-not-trusted' })
        }
        try {
          if (req.method === 'POST') {
            const body = await readJsonBody(req)
            if (body['channel'] !== 'stable' && body['channel'] !== 'dev') {
              return json(res, 400, { error: "channel must be 'stable' or 'dev'" })
            }
            setUpdateChannel(parseUpdateChannel(body['channel']))
            resetUpdateCache()
          }
          return json(res, 200, { channel: getUpdateChannel() })
        } catch (error: unknown) {
          return json(res, 500, { error: safeMessage(error) })
        }
      },
    })

    /**
     * 登录引导偏好（阶段 A4）：GET 读「是否自动打开登录页」，POST 写开关。
     *
     * 关掉时 client 不再自动开窗，而是把登录链接显示在引导页让用户自己打开 ——
     * 对应 magpie 的 login-preferences 行为。来源校验沿用同源规则。
     */
    const disposeLoginPreferences = register({
      kind: 'exact',
      path: POOL_LOGIN_PREFERENCES_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET' && req.method !== 'POST') {
          return json(res, 405, { error: 'method not allowed' })
        }
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) {
          return json(res, 403, { error: 'origin-not-trusted' })
        }
        try {
          if (req.method === 'POST') {
            const body = await readJsonBody(req) as { autoOpen?: unknown }
            if (typeof body['autoOpen'] !== 'boolean') {
              return json(res, 400, { error: 'autoOpen must be a boolean' })
            }
            setAutoOpenBrowser(body['autoOpen'])
          }
          return json(res, 200, { autoOpen: autoOpenBrowser() })
        } catch (error: unknown) {
          return json(res, 500, { error: safeMessage(error) })
        }
      },
    })

    const disposeVerboseLog = register({
      kind: 'exact',
      path: POOL_VERBOSE_LOG_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET' && req.method !== 'POST') {
          return json(res, 405, { error: 'method not allowed' })
        }
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) {
          return json(res, 403, { error: 'origin-not-trusted' })
        }
        try {
          if (req.method === 'POST') {
            const body = await readJsonBody(req)
            if (typeof body['enabled'] !== 'boolean') {
              return json(res, 400, { error: 'enabled must be a boolean' })
            }
            setVerboseLogging(body['enabled'])
          }
          return json(res, 200, {
            enabled: isVerboseLoggingEnabled(),
            path: verboseLogPath(),
            maxBytes: VERBOSE_MAX_BYTES,
          })
        } catch (error: unknown) {
          return json(res, 500, { error: safeMessage(error) })
        }
      },
    })

    return () => {
      disposeRouteTrace()
      disposeGroupsSave()
      disposeGroups()
      disposeVerboseLog()
      disposeUpdateChannel()
      disposeLoginPreferences()
      disposeInstall()
      disposeUpdate()
      disposeRelay()
      disposeCombosSave()
      disposeCombos()
      disposeCreditsSpend()
      disposeChannels()
      disposeAggregate()
      disposeAggregateDiscover()
      disposeAggregateSave()
      disposeAggregateTest()
      disposeModelProbe()
      disposeChannelModels()
      disposeAutomationRun()
      disposeAutomationSet()
      disposeCreditReserve()
      disposeAccountIgnore()
      disposeAccountPurge()
      disposeAccountAdopt()
      disposeAccountRefresh()
      disposeAccountPrefer()
      disposeCatalogRefresh()
      disposeCheckin()
      disposeAccountDisable()
      disposeModelsSave()
      disposeModelImage()
      disposeReset()
      disposeRescan()
      disposeStatus()
      disposeUsage()
      // R3a（F05）：这两条注册后曾遗漏在清理表之外，卸载后仍占着路径，
      // 模式重挂时再次注册会被真实注册器以重复路由拒绝。
      disposeCreditsToday()
      disposeSpendReport()
      // 正常卸载时上面已逐条释放；这里只兜底清空记账。
      disposeRegistered()
    }
    } catch (error) {
      // 注册中途失败：把已经挂上的路由全部撤掉，再把错误交给宿主。
      disposeRegistered()
      throw error
    }
  }, 'dsh-xdpool: Web status route')
}
