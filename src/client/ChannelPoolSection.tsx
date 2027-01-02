/**
 * Account-pool page, scan-channel section.
 *
 * The pool page's two region cards only ever showed the WorkBuddy lanes — the
 * thirteen scan-login channels lived in a parallel world on the login page.
 * This section closes that gap: every scan channel that holds at least one
 * account gets a card here, laid out like the reference build's channel card —
 * identity on top, a one-line note about what the vendor actually gives away,
 * a numbers row (accounts, models, credits), then two collapsible lists.
 *
 * Three decisions worth stating, because each of them is a way this could have
 * looked wrong:
 *
 * 1. The enable state IS the pack's model blacklist — `model.setDisabled` with
 *    `disabled: false` unhides a model, `disabled: true` hides it again — and
 *    each row saves on its own. A channel can publish thirty models; a Save
 *    button at the bottom of a list the user has to scroll back down to turns
 *    "pick the two you want" into bookkeeping.
 * 2. Credits come from the pack and are shown in the vendor's own unit, never
 *    normalised: Cline pays dollars, ZCode pays tokens, Gemini publishes
 *    percentage windows. A single "credits" column would be wrong for a third
 *    of the roster.
 * 3. Model descriptions are the ONE thing the pack cannot answer. Its
 *    `model.list` keeps only `id`, `name` and two flags, so descriptions come
 *    from the host's catalogue — the same one the model picker reads.
 *
 * @module dsh-xdpool/client/ChannelPoolSection
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
} from 'react'
import { BrandTile } from './brand-tile.tsx'
import { channelIcon, channelInitials } from './channel-icons.ts'
import { ModelFactsRow } from './model-facts-row.tsx'
import { ModelArea } from './ModelArea.tsx'
import { recommendUse } from './recommend-use.ts'
import { REGION_CHANNEL_BY_REGION } from './region-card.tsx'
import { ChannelsPage } from './ChannelsPage.tsx'
import {
  accountsFrom,
  autoCheckinFrom,
  balancesFrom,
  balanceAmount,
  balancePackages,
  callPack,
  claimOutcomeFrom,
  claimResultFrom,
  createdFrom,
  creditStatusesFrom,
  fetchChannelModels,
  fetchChannels,
  modelsFrom,
  pollFrom,
  providerStatusesFrom,
  setChannelModelContextBudget,
  setChannelModelImage,
  sortChannelModels,
  type ChannelBalance,
  type ChannelClaimOutcome,
  type ChannelCreditPackage,
  type ChannelCreditStatus,
  type ChannelModel,
  type ChannelProviderStatus,
} from './channel-rpc.ts'
import type { ChannelAccount, ChannelRpcEnvelope } from '../shared/channel-rpc-types.ts'
import { claimTargetsOf, summarizeClaimRun, type ClaimOutcome, type ClaimTarget } from './claim-all.ts'
import {
  accountCreditGauge,
  accountCreditDisplay,
  accountUsable,
  channelHealth,
  checkinStateOf,
  claimState,
  firstChoiceAccountId,
  localDateKey,
  mergeCreditStatuses,
  pruneCheckinFailures,
  relativeAge,
  supportsCreditStatus,
  summarizePoolCredits,
} from './pool-health.ts'
import { ARMED_DELETE_TIMEOUT_MS, toggleArmedDelete } from './armed-delete.ts'
import { withRouteNotMountedHintFromText } from './http-hint.ts'
import { formatResetDuration } from './quota-indicator.ts'
import { laneRegionOf, readLaneAccounts, readLaneModels, readLaneStatus, saveLaneModels, skippedFileReasonKey, POOL_LANE_NONE_ID, type LaneReadOptions } from './lane-helpers.ts'
import {
  IgnoredAccountsPanel,
  ignoredRowsForRegion,
  purgeIgnoredAccountRequest,
  restoreIgnoredAccount,
} from './ignored-accounts.tsx'
import {
  POOL_ASTUDIO_WALLET_PATH,
  POOL_ACCIO_QUOTA_PATH,
  POOL_MONKEYCODE_CN_WALLET_PATH,
  POOL_MONKEYCODE_INTL_WALLET_PATH,
  POOL_BAIZHI_WALLET_PATH,
  POOL_AUTOCLAW_INTL_WALLET_PATH,
  POOL_AUTOCLAW_CN_WALLET_PATH,
  POOL_ASTUDIO_SESSION_PATH,
  POOL_ACCIO_SESSION_PATH,
  POOL_MONKEYCODE_CN_SESSION_PATH,
  POOL_BAIZHI_SESSION_PATH,
  POOL_AUTOCLAW_CN_SESSION_PATH,
  POOL_AUTOCLAW_INTL_SESSION_PATH,
  POOL_ASTUDIO_CHECKIN_PATH,
  POOL_BAIZHI_CHECKIN_PATH,
  POOL_CHECKIN_PATH,
  POOL_MAGICREW_CN_CHECKIN_PATH,
  POOL_MAGICREW_INTL_CHECKIN_PATH,
  POOL_MAGICREW_CN_WALLET_PATH,
  POOL_MAGICREW_INTL_WALLET_PATH,
  POOL_ACCOUNT_PREFER_PATH,
  POOL_ACCOUNT_IGNORE_PATH,
  POOL_ACCOUNT_DISABLE_PATH,
  POOL_ACCOUNT_REFRESH_PATH,
  POOL_CHANNEL_USAGE_PATH,
  type PoolWebIgnoredAccount,
  type PoolWebSkippedFile,
} from '../status-paths.ts'

import {
  POOL_AUTOMATION_RUN_PATH,
  POOL_AUTOMATION_SET_PATH,
  POOL_CATALOG_REFRESH_PATH,
  POOL_DOUBAO_AUTOMATION_PATH,
  POOL_DOUBAO_CLAIM_PATH,
  POOL_DOUBAO_MODELS_PATH,
  POOL_DOUBAO_QUOTA_PATH,
  POOL_DOUBAO_SESSION_PATH,
  POOL_MARVIS_SESSION_PATH,
  POOL_MARVIS_OPTIONS_PATH,
  POOL_MARVIS_NATIVE_PATH,
  POOL_MARVIS_REFRESH_PATH,
  POOL_MARVIS_WALLET_PATH,
} from '../status-paths.ts'
// The DATA module, not `doubao-llm.ts`: the latter reaches `node:fs`/`node:child_process`
// through the auth module, and a client bundle containing those does not load at all.
import { doubaoListing } from '../doubao-models.ts'
import { REGISTERED_CHANNELS } from '../channel-roster.ts'
import { DoubaoAutomationPane } from './DoubaoAutomationPane.tsx'
import { POOL_AUTOMATION_JOB_KINDS } from '../status-paths.ts'
import type {
  PoolDistribution,
  PoolWebAutomation,
  PoolWebAutomationJob,
  PoolWebAutomationJobKind,
  PoolWebChannel,
  PoolWebChannelModel,
  PoolWebMarvisServedModel,
} from '../status-paths.ts'
import type { XdPoolSettingsKey } from './locales.ts'

export type Translate = (key: XdPoolSettingsKey, params?: Record<string, unknown>) => string

/** The hours configured for one job, as the status document spells them. */
export function automationHoursOf(automation: PoolWebAutomation, kind: PoolWebAutomationJobKind): readonly number[] {
  switch (kind) {
    case 'checkin': return automation.checkinHours
    case 'report': return automation.reportHours
    case 'tasks': return automation.taskHours
    case 'streak': return automation.streakHours
    case 'travel': return automation.travelHours
    case 'compensation': return automation.compensationHours
  }
}

function toggleAutomationDisabled(
  list: readonly PoolWebAutomationJobKind[],
  kind: PoolWebAutomationJobKind,
): PoolWebAutomationJobKind[] {
  return list.includes(kind) ? list.filter(item => item !== kind) : [...list, kind]
}

/** `09:00 / 21:00`, or the "not scheduled" wording when the list is empty. */
export function automationScheduleText(t: Translate | undefined, hours: readonly number[]): string {
  if (hours.length === 0) return t?.('row.autoHourNone') ?? 'skipped today'
  return hours
    .map(hour => `${String(hour).padStart(2, '0')}:00`)
    .join(' / ')
}

/** `HH:mm` of the last run, or the never-ran wording. */
export function automationLastRunText(t: Translate | undefined, state: PoolWebAutomationJob): string {
  if (state.lastRunAtMs === undefined) return t?.('row.autoNever') ?? 'not run yet'
  return new Date(state.lastRunAtMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
}

/**
 * One row's today-chip: failures win, then a completed run, then "not run yet".
 *
 * A run that finished with failures is NOT painted green — the card must not
 * turn an error into a success.
 */
export function automationJobChip(
  t: Translate | undefined,
  state: PoolWebAutomationJob,
): { text: string, tone: 'ok' | 'err' | undefined } {
  if (state.failed > 0) {
    return { text: `${String(state.failed)} ${t?.('row.autoItem.failed') ?? 'failed'}`, tone: 'err' }
  }
  if (state.lastRunAtMs === undefined) {
    return { text: t?.('row.autoNever') ?? 'not run yet', tone: undefined }
  }
  return { text: `${String(state.ok)} ${t?.('row.autoJobOk') ?? 'ok'}`, tone: 'ok' }
}

/**
 * The last good answer, kept OUTSIDE the component.
 *
 * Switching tabs unmounts this section — the page body is a three-way ternary —
 * so component state cannot survive a tab change and every return re-ran the
 * whole chain, showing blank cards for the 2-4 seconds it took (#102). A
 * module-level store is the only place a value can live across mounts, which is
 * what lets the first frame after a remount render the previous cards and
 * revalidate behind them.
 *
 * Written BEFORE the `mountedRef` checks, deliberately: a request that lands
 * after this component unmounted still carries a correct answer, and it belongs
 * in the store whether or not anybody is looking at it. Ordering it the other
 * way is what made the previous code throw away results it had already paid
 * for — "the answer arrived while the reader was away".
 */
interface ChannelPoolSnapshot {
  entries: readonly ChannelEntry[]
  /** The failure the last attempt reported, or undefined when it succeeded. */
  error?: string | undefined
}
let poolSnapshot: ChannelPoolSnapshot | undefined

/**
 * The last answered counts, kept on disk so a RESTART does not start from zero.
 *
 * The in-memory snapshot above survives a tab switch; it does not survive the process, so
 * every launch of DSH re-walked thirteen account pools before the cards could show a number —
 * which is the "why is it loading again" a reader feels on each start.
 *
 * Only the counts and the balances are stored, never credentials: the card draws a number
 * whose worst case is being stale, and a stale number is what the reader already expects on
 * the first frame. The first successful read replaces it.
 *
 * Versioned, because the shape will change and a stale blob must not be fed to new code.
 */
const COUNTS_STORE_KEY = 'dsh-xdpool.channel-counts.v1'

/** Where Doubao's own model selection lives. Versioned for the same reason as the counts. */
const DOUBAO_SKIP_KEY = 'dsh-xdpool.doubao-skipped-models.v1'

/**
 * Whether the user pressed 「全关」 on the Doubao card.
 *
 * Kept beside the skip list because the skip list cannot express it: pressing
 * 全关 before the roster has loaded writes `[]`, which reads back as "nothing
 * switched off" and left the picker showing every model. This flag says exactly
 * what was pressed, and survives a card reopen.
 */
const DOUBAO_HIDE_ALL_KEY = 'dsh-xdpool.doubao-hide-all.v1'

/** Read the 「全关」 flag; false when it was never set. */
function readDoubaoHideAll(): boolean {
  try {
    return globalThis.localStorage?.getItem(DOUBAO_HIDE_ALL_KEY) === 'true'
  } catch {
    return false
  }
}

/** Record the 「全关」 flag. */
function saveDoubaoHideAll(hidden: boolean): void {
  try {
    if (hidden) globalThis.localStorage?.setItem(DOUBAO_HIDE_ALL_KEY, 'true')
    else globalThis.localStorage?.removeItem(DOUBAO_HIDE_ALL_KEY)
  } catch {
    // A blocked storage leaves the flag unset; the id list still carries the rest.
  }
}

/**
 * The Doubao models the user switched off.
 *
 * `undefined` means "never configured", which is different from "none switched off": the first
 * shows everything, the second shows nothing. Collapsing them would make a fresh account look
 * as though the user had already made choices.
 */
function readDoubaoSkipped(): ReadonlySet<string> | undefined {
  try {
    const raw = globalThis.localStorage?.getItem(DOUBAO_SKIP_KEY)
    if (raw === null || raw === undefined) return undefined
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return undefined
    return new Set(parsed.filter((id): id is string => typeof id === 'string'))
  } catch {
    return undefined
  }
}

/** Record one model as switched off, or back on. */
async function saveDoubaoSkipped(modelId: string, disabled: boolean): Promise<void> {
  const current = readDoubaoSkipped() ?? new Set<string>()
  const next = new Set(current)
  if (disabled) next.add(modelId)
  else next.delete(modelId)
  globalThis.localStorage?.setItem(DOUBAO_SKIP_KEY, JSON.stringify([...next]))
}

/**
 * The disable-list last pushed to the host (this browser session), for dedupe.
 *
 * The card re-reads itself after every action, and every read mirrors — without
 * the fingerprint a single toggle would POST three times.
 */
let lastMirroredDoubaoDisabled: string | undefined

/**
 * Push this browser's Doubao ticks into the host — issue #196.
 *
 * The picker is built in the host process, which cannot read this card's
 * localStorage; without the mirror it published the whole live roster however
 * few models the card showed as enabled ("4/16" on the card, 16 in the picker).
 *
 * An UNSAVED list is not pushed: `readDoubaoSkipped() === undefined` is "the
 * user never touched a tick", and leaving the host at its default (`[]`, meaning
 * "nothing switched off, show everything") is the honest reading. Pushing `[]`
 * there would be the same value but a different claim — and it also means a
 * cleared browser can never wipe a list the host is still honouring.
 *
 * A refused write is not recorded as mirrored, so the next card read retries it.
 */
async function mirrorDoubaoDisabled(): Promise<void> {
  const skipped = readDoubaoSkipped()
  const hideAll = readDoubaoHideAll()
  if (skipped === undefined && !hideAll) return
  const ids = [...(skipped ?? [])]
  // The flag is part of the fingerprint: 全关 then 全开 sends the same (empty)
  // list twice, and the second one has to reach the host or the picker stays
  // empty.
  const fingerprint = JSON.stringify([[...ids].sort(), hideAll])
  if (fingerprint === lastMirroredDoubaoDisabled) return
  try {
    const response = await fetch(POOL_DOUBAO_MODELS_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      // A Set serialises to `{}`, so the array is spelled out here.
      body: JSON.stringify({ disabledModelIds: ids, hideAll }),
    })
    // fetch does not reject on 4xx/5xx: a refused write stays unrecorded and is
    // retried on the next card read or toggle, not silently marked mirrored.
    if (!response.ok) return
    lastMirroredDoubaoDisabled = fingerprint
  } catch {
    // Host unreachable or the route is not mounted: the local tick still holds.
  }
}

/** What is stored per channel: counts, not accounts. */
interface StoredCounts {
  /** Epoch ms of the read that produced these numbers. */
  at: number
  channels: Record<string, { accounts: number; models: number; balance?: number; unit?: string }>
}

/** Read the stored counts, or undefined when there is nothing usable. */
function readStoredCounts(): StoredCounts | undefined {
  try {
    const raw = globalThis.localStorage?.getItem(COUNTS_STORE_KEY)
    if (raw === null || raw === undefined) return undefined
    const parsed = JSON.parse(raw) as Partial<StoredCounts>
    if (typeof parsed.at !== 'number' || typeof parsed.channels !== 'object' || parsed.channels === null) {
      return undefined
    }
    return parsed as StoredCounts
  } catch {
    return undefined
  }
}

/** Store the counts as they are now. Failure is ignored: a full quota must not break a card. */
function writeStoredCounts(entries: readonly ChannelEntry[]): void {
  try {
    const channels: StoredCounts['channels'] = {}
    for (const entry of entries) {
      const enabled = entry.accounts.filter(account => account.enabled !== false).length
      const total = entryCreditTotal(entry)
      channels[entry.channel.id] = {
        accounts: entry.accounts.length === 0 ? enabled : entry.accounts.length,
        models: entry.models.length,
        ...(total === undefined ? {} : { balance: total }),
      }
    }
    globalThis.localStorage?.setItem(COUNTS_STORE_KEY, JSON.stringify({ at: Date.now(), channels }))
  } catch {
    // Private mode, a full quota, or no DOM: the counts simply are not remembered.
  }
}
/**
 * `provider.status` answered recently, kept across unmounts.
 *
 * One request counts EVERY named provider's accounts, so its cost is the sum of
 * thirteen pool walks. Re-running that on the next visit, for numbers that cannot
 * have moved, is what made this section feel slow on every open while the login page
 * (static metadata, no counting) appeared instantly.
 *
 * Module-level rather than component state on purpose: switching settings tabs
 * unmounts the section, and the whole point is that coming back is cheap.
 */
let providerStatusCache: { at: number; key: string; answer: ChannelRpcEnvelope } | undefined
const PROVIDER_STATUS_TTL_MS = 30_000

/**
 * 丢掉账号数缓存。
 *
 * 30 秒的缓存让「回到账号池」很便宜，但登录完一个账号后它就是错的：
 * 登录通道（不走缓存）显示 3，账号池（走缓存）还显示 1，要等半分钟才对上。
 * 任何会改变账号数量的动作之后都调一次。
 */
export function invalidateProviderStatusCache(): void {
  providerStatusCache = undefined
}

/**
 * Channels whose rewards are collected through `onboarding.claim`, not a daily
 * check-in.
 *
 * Kept as a literal rather than derived from `channel.credits`, because the two
 * rewards are different in kind: `credits.claim` is repeatable tomorrow and pays
 * daily points, while these pay once per account and are then gone. The pack exposes
 * them on separate endpoints for exactly that reason, and a channel can have either,
 * both, or neither:
 *
 *   - `raccoon` — the daily points arrive on their own (the server credits them),
 *     so its `credits` field is EMPTY on purpose. Only the desktop-login bonus is
 *     claimable, and it lives here.
 *   - `loomy` — onboarding tasks, topped up to a maximum rather than granted per
 *     task.
 *
 * Both are implemented in the pack; before this the card simply never called the
 * endpoint, so a signed-in Raccoon account had no way to collect the bonus its own
 * note told the reader to look for.
 */
const ONBOARDING_CHANNELS: ReadonlySet<string> = new Set(['raccoon', 'loomy'])

/**
 * Drop the snapshot after anything that changes the data behind it.
 *
 * Logins, deletions, toggles and manual balance refreshes all make the snapshot
 * stale in a way a silent revalidation cannot hide: showing yesterday's account
 * list for a card the user just added an account to is worse than showing the
 * "reading" line for a moment.
 *
 * The provider-status cache is dropped with it, or a rescan that just found an
 * account would be invisible behind a 30-second-old count.
 */
export function invalidatePoolSnapshot(): void {
  poolSnapshot = undefined
  providerStatusCache = undefined
}

/** Which of the two lists a card has open. At most one, like the reference. */
type Fold = 'accounts' | 'models'

/** How many automatic retries a cold-start mount gets before giving up. */
const LOAD_RETRIES = 5
/** Gap between those retries, in milliseconds. */
const RETRY_INTERVAL_MS = 2_000

/**
 * Channels whose accounts are shown by the two region cards instead.
 *
 * `buddy` (CodeBuddy CN) and `workbuddy` (WorkBuddy international) are the
 * two lanes the pool itself serves. A scan login for either writes into the
 * same place the desktop app's credentials land, so listing them again as
 * channel cards would show every account twice — once with credits and
 * cooldowns, once bare. They are filtered out here rather than special-cased
 * in the renderer, so an account added on the login page shows up in exactly
 * one place no matter which path created it.
 */
/** 设计稿 policies 分段按钮的顺序：优先 · 轮换 · 均衡 · 粘住 · 按到期。 */
const MODE_ORDER: readonly PoolDistribution[] = ['priority', 'round-robin', 'balanced', 'sticky', 'expiry']
/** 五种策略的中文名。 */
const MODE_LABEL: Record<PoolDistribution, (tr?: Translate) => string> = {
  priority: tr => tr?.('channelpool.modePrefer') ?? '优先',
  'round-robin': tr => tr?.('channelpool.modeRoundRobin') ?? '轮换',
  balanced: tr => tr?.('channelpool.modeBalanced') ?? '均衡',
  sticky: tr => tr?.('channelpool.modeSticky') ?? '粘住',
  expiry: tr => tr?.('channelpool.modeExpiry') ?? '按到期',
}
function modeHint(tr: Translate | undefined, mode: PoolDistribution): string {
  if (mode === 'round-robin') return tr?.('channelpool.modeRoundRobinHint') ?? '轮换：每次请求依次用下一个账号。'
  if (mode === 'balanced') return tr?.('channelpool.modeBalancedHint') ?? '均衡：在还有额度的账号里随机挑。'
  if (mode === 'sticky') return tr?.('channelpool.modeStickyHint') ?? '粘住：一直用同一个，直到它不行了。'
  if (mode === 'expiry') return tr?.('channelpool.modeExpiryHint') ?? '按到期：先用即将到期的账号。'
  return tr?.('channelpool.modePreferHint') ?? '优先：总用排在前面的账号，它限流了才换下一个。'
}
/** channels/usage 路由的回答。 */
interface ChannelUsageState {
  pool?: string
  channels?: Record<string, string>
}

/**
 * 由区域卡管理的渠道。
 *
 * 曾经这个集合把 buddy / workbuddy 排除在外，因为它们的两张汇总卡
 * （WorkBuddy 国内版 / 国际版）由 PoolCard 单独渲染。
 *
 * 那两张卡已经不渲染了 —— 它们和渠道详情各占一格，把三列挤成一坨。
 * 所以这两家必须回到中栏，否则读者根本看不到自己能登什么。
 */
const REGION_OWNED_CHANNELS: ReadonlySet<string> = new Set()

interface ChannelEntry {
  channel: PoolWebChannel
  accounts: readonly ChannelAccount[]
  models: readonly ChannelModel[]
  /**
   * 账号池的「已移出」清单，只有两条 WorkBuddy lane 会报。
   *
   * 可选：pack 渠道没有这份清单，旧快照里也没有。渲染处按 `?? []` 兜底，
   * 于是没被移出过账号的渠道不会多出一块空区块。
   */
  ignored?: readonly PoolWebIgnoredAccount[] | undefined
  /**
   * 凭据文件读不出来的原因，只有两条 WorkBuddy lane 会报。
   *
   * 账号数变少而没有任何解释，是 #178 里最难排查的一半：用户看到的是
   * 「我的账号不见了」。渲染成一行说明，文件多时只列前几个。
   */
  skippedFiles?: readonly PoolWebSkippedFile[] | undefined
  /** Host-catalogue facts, keyed by model id. Empty when the host refused. */
  facts: ReadonlyMap<string, PoolWebChannelModel>
  /** One balance row per account, in the pack's order. */
  balances: readonly ChannelBalance[]
  /** Today's check-in state, when the pack reports one. */
  statuses: readonly ChannelCreditStatus[]
  /** True while the first balance read is in flight. */
  balancePending: boolean
  /** Why the balance read failed, in the pack's words. */
  balanceError?: string | undefined
  /**
   * Why `model.list` could not answer, when it refused. Surfaced instead of
   * being folded into "no models published": the pack's `model.list` needs the
   * host's `llm` service, and when that service is missing it answers an error
   * for a channel that in fact publishes a full catalogue.
   */
  modelError?: string | undefined
  missingSelectedIds?: readonly string[] | undefined
  /**
   * 这个渠道逐模型的图像开关答案（`on` 手动开 / `off` 手动关）。
   *
   * 与 `facts` 一起从 `/dsh-xdpool/channel-models` 回来，因为它来自插件设置，
   * 而 `facts` 来自宿主目录 —— 一个是「用户说了什么」，另一个是「最终能力位」。
   * 两者都要画：能力位决定是否真的能发图，答案决定徽标写「手动」还是「跟随」。
   */
  modelImages?: { on: readonly string[], off: readonly string[] } | undefined
  /** The counts the pack reports, for the numbers row. */
  status?: ChannelProviderStatus | undefined
}

/**
 * Collapse repeated sign-ins of the same person into one row.
 *
 * The pack's `account.create` appends unconditionally — it has no idea an
 * account with the same nickname already exists — so clicking "add account"
 * twice leaves two entries. The pack prunes them on disk, but the prune only
 * runs at mount and on the next login, so a card can still render the
 * pre-prune list. Same provider plus same nickname is the same person (the
 * pack rewrites the nickname from a random id to the real display name the
 * moment a login lands), so the newest entry wins: it is the one whose
 * credential was written last.
 */
/**
 * Doubao's account, described in the pack's account shape.
 *
 * The lane is the plugin's own, so this reads its session route and translates the answer
 * into the row the rest of this page already knows how to draw. `undefined` means "no
 * session", which is the ordinary state before a sign-in.
 */
async function readDoubaoAccount(): Promise<ChannelAccount | undefined> {
  try {
    const response = await fetch(POOL_DOUBAO_SESSION_PATH, { credentials: 'same-origin' })
    const body = await response.json().catch(() => undefined) as
      | { signedIn?: boolean; accounts?: { id?: string; name?: string; active?: boolean }[] }
      | undefined
    if (body?.signedIn !== true) return undefined
    // 会话路由给的是 accounts 列表，不是扁平的 name —— 旧写法读 body.name 永远是 undefined。
    const first = Array.isArray(body.accounts) ? body.accounts.find(a => a.active !== false) ?? body.accounts[0] : undefined
    return {
      id: 'doubao:session',
      provider: 'doubao',
      // The vendor's own name for the user, so two Doubao accounts are distinguishable.
      nickname: typeof first?.name === 'string' && first.name !== '' ? first.name : '豆包账号',
      enabled: true,
    }
  } catch {
    return undefined
  }
}

/**
 * Doubao's quota, in the pack's balance row shape.
 *
 * The card prints one number per account, so it is the NARROWEST window: that is the one
 * that stops the next request, and reporting the widest would overstate what is left.
 */
/**
 * The models Doubao's account may use, from the plugin's own route.
 *
 * The card used to build this list from the static catalogue while the picker read the
 * account's live roster, so the two could disagree — six on the card, twelve in the picker.
 */
async function readDoubaoModels(): Promise<readonly { id: string; name: string; description?: string }[]> {
  try {
    const response = await fetch(POOL_DOUBAO_MODELS_PATH, { credentials: 'same-origin' })
    const body = await response.json().catch(() => undefined) as
      | { models?: { id?: string; name?: string; badge?: string; rate?: string; contextWindow?: number }[] }
      | undefined
    const models = Array.isArray(body?.models) ? body.models : []
    const rows = models
      .filter(model => typeof model.id === 'string' && typeof model.name === 'string')
      .map(model => ({
        id: model.id as string,
        /**
         * The multiplier is joined onto the name because that is the shape the card already
         * understands — every other channel writes it there (`DeepSeek-V4.1-Flash · x0.11`), and
         * `multiplierOf` splits it back out into its own badge. Doing it here keeps ONE rule for
         * every vendor instead of a Doubao-shaped exception in the renderer.
         */
        name: typeof model.rate === 'string' && model.rate !== ''
          ? `${model.name as string} · ${model.rate}`
          : model.name as string,
        ...(typeof model.badge === 'string' && model.badge !== '' ? { description: model.badge } : {}),
        ...(typeof model.contextWindow === 'number' ? { contextWindow: model.contextWindow } : {}),
      }))
    /**
     * Close the restart gap — issue #196.
     *
     * A tick made before this fix, or in an earlier browser session, would leave
     * the host's list stale until the user happened to toggle something. Every
     * card read re-pushes the stored list, so opening the Doubao card once is
     * enough to make the picker agree with it.
     */
    await mirrorDoubaoDisabled()
    return rows
  } catch {
    return doubaoListing()
  }
}

async function readDoubaoBalance(): Promise<readonly ChannelBalance[]> {
  try {
    const response = await fetch(POOL_DOUBAO_QUOTA_PATH, { credentials: 'same-origin' })
    const body = await response.json().catch(() => undefined) as
      | {
        signedIn?: boolean
        error?: string
        windows?: {
          type?: string
          label?: string
          usedPercent?: number
          remainingPercent?: number
          usedAmount?: number
          totalAmount?: number
        }[]
      }
      | undefined
    if (body?.signedIn !== true) return []
    const windows = Array.isArray(body.windows) ? body.windows : []
    if (windows.length === 0) {
      // 额度窗口还没建立时余额就是 0，不是「未上报」；留在卡上应显示 0。
      return [{
        accountId: 'doubao:session',
        nickname: '豆包账号',
        balance: { total: 0 },
        ...(typeof body.error === 'string' && body.error !== '' ? { error: body.error } : {}),
      }]
    }
    /**
     * One package per quota window, so the card's own expander lists them the way it lists a
     * WorkBuddy account's several credit buckets.
     *
     * The headline figure is the points actually left, summed across windows — that is what a
     * user reads as "my credits". Each package also carries its own remaining percentage and
     * total for the expanded view.
     */
    const packages = windows.map(window => {
      const remainingPercent = typeof window.remainingPercent === 'number'
        ? window.remainingPercent
        : Math.max(0, 100 - (typeof window.usedPercent === 'number' ? window.usedPercent : 0))
      const total = typeof window.totalAmount === 'number' ? window.totalAmount : undefined
      const used = typeof window.usedAmount === 'number' ? window.usedAmount : undefined
      const points = total !== undefined && used !== undefined ? Math.max(0, total - used) : undefined
      return {
        name: typeof window.label === 'string' && window.label !== '' ? window.label : '额度',
        unit: '点',
        /* 绝对值也单独给一份：明细按 `amount` 打，不再反算百分比。 */
        ...(points === undefined ? {} : { amount: points }),
        remaining: remainingPercent,
        ...(total === undefined ? {} : { total }),
        ...(points === undefined ? {} : { points }),
      }
    })
    const pointsLeft = packages.reduce((sum, entry) => sum + (typeof entry.points === 'number' ? entry.points : 0), 0)
    const lowestPercent = packages.reduce((low, entry) => Math.min(low, entry.remaining), 100)
    return [{
      accountId: 'doubao:session',
      nickname: '豆包账号',
      balance: { total: pointsLeft > 0 ? pointsLeft : Math.round(lowestPercent) },
      extra: { unit: pointsLeft > 0 ? '点' : '%', windows: windows.length },
      packages,
    }]
  } catch {
    return []
  }
}
/* ---------------------------------------------------------------
   腾讯 Marvis：按 token 计的渠道（设计稿 marvis.html）。

   pack 没有 Marvis 适配器，account.list / model.list / credits.balances 都会答
   "unknown provider"，所以和豆包一样走插件自己的路由：
     - POOL_MARVIS_SESSION_PATH：存下的账号（openid / nickname / loginType）和模型
     - POOL_MARVIS_WALLET_PATH：每个账号自己的 token 钱包（accounts 数组，一号一行）
   每个账号每天有自己的 1000 万计费 token，卡片上画的是「已用 / 总量 + 重置时间」，
   不是渠道级别的汇总。
   --------------------------------------------------------------- */

/** 一个 Marvis 账号今天的 token 用量。 */
interface MarvisQuota {
  openid: string
  nickname?: string | undefined
  used: number
  total: number
  available: number
  /** 今日额度重置的时刻（epoch ms）；后端没给就是 undefined。 */
  resetAt?: number | undefined
  /** 读不到时的原因（已转成中文）。 */
  error?: string | undefined
}

/** 上一次读到的用量，放在组件外面：切页回来第一帧就有数，不闪「…」。 */
let marvisQuotaSnapshot: readonly MarvisQuota[] | undefined

/* ---------------------------------------------------------------
   整份账号池快照，存在本机（localStorage）。

   为什么：每次打开 DSH，账号池都要等 provider.status 把二十多家的账号池走一遍、
   再逐家 account.list / model.list，冷启动要好几秒，读者看到的是一排「—」。
   而上一次读到的账号和模型，99% 的情况下和这一次一样。

   所以：第一帧直接画上一次的真实数据（账号名、模型、余额），后台照常重读，
   读完再无声替换。读者感觉是「瞬时」的，数据也不会因此变旧 —— 旧的只多活几秒。

   存什么：只存显示用的字段。账号只留 id / 昵称 / 开关 / 到期时间 / 首选，
   不含任何 token 或 cookie（accountsFrom 本来就不带凭据，这里再白名单一遍）。
   版本号 v2：结构变了就换 key，旧 blob 不会喂给新代码。
   --------------------------------------------------------------- */
const POOL_STORE_KEY = 'dsh-xdpool.pool-snapshot.v2'
/** 太旧的快照不用：一周没打开过，账号很可能已经变了，宁可显示占位。 */
const POOL_STORE_MAX_AGE_MS = 7 * 24 * 3_600_000

interface StoredPool {
  /*
   * v3: package snapshots written by v2 stored the pack's absolute `remaining` in a field the
   * card reads as a percentage, so a stale snapshot would keep showing the inflated figure until
   * the next live read. Bumping the version drops those snapshots instead of reinterpreting them.
   */
  v: 3
  at: number
  entries: readonly ChannelEntry[]
  marvis?: readonly MarvisQuota[] | undefined
}

let storedPoolCache: StoredPool | null | undefined
/** 读一次就记住：初始化 entries 和 Marvis 用量都要它，不读两遍 localStorage。 */
function storedPoolOnce(): StoredPool | undefined {
  if (storedPoolCache !== undefined) return storedPoolCache ?? undefined
  storedPoolCache = readStoredPool() ?? null
  return storedPoolCache ?? undefined
}

function readStoredPool(): StoredPool | undefined {
  try {
    const raw = globalThis.localStorage?.getItem(POOL_STORE_KEY)
    if (raw === null || raw === undefined) return undefined
    const parsed = JSON.parse(raw) as Partial<StoredPool> | null
    if (parsed === null || parsed.v !== 3 || typeof parsed.at !== 'number') return undefined
    if (Date.now() - parsed.at > POOL_STORE_MAX_AGE_MS) return undefined
    if (!Array.isArray(parsed.entries)) return undefined
    const entries: ChannelEntry[] = []
    for (const row of parsed.entries as unknown[]) {
      if (row === null || typeof row !== 'object') continue
      const entry = row as Partial<ChannelEntry>
      if (typeof entry.channel?.id !== 'string') continue
      entries.push({
        channel: entry.channel,
        accounts: Array.isArray(entry.accounts) ? entry.accounts : [],
        models: Array.isArray(entry.models) ? entry.models : [],
        facts: new Map(),
        balances: Array.isArray(entry.balances) ? entry.balances : [],
        statuses: Array.isArray(entry.statuses) ? entry.statuses : [],
        // 存下来的余额就是答案，不再画「…」；后台重读到了会替换
        balancePending: false,
        balanceError: undefined,
        modelError: undefined,
        status: entry.status,
      })
    }
    if (entries.length === 0) return undefined
    return {
      v: 3,
      at: parsed.at,
      entries,
      ...(Array.isArray(parsed.marvis) ? { marvis: parsed.marvis } : {}),
    }
  } catch {
    return undefined
  }
}

/** 写快照。配额满了、隐私模式都静默失败：缓存写不进去不能让卡片坏掉。 */
function writeStoredPool(entries: readonly ChannelEntry[], marvis: readonly MarvisQuota[] | undefined): void {
  try {
    const slim = entries.map(entry => {
      /*
        pack 渠道没有 preferred 字段：它的首选就是数组里第一个启用的账号。
        快照是额度摘要弹窗唯一的数据源，这里不标，弹窗就永远画不出「首选」。
      */
      const firstChoice = laneRegionOf(entry.channel.id) === undefined
        ? firstChoiceAccountId(entry.accounts)
        : undefined
      return {
        channel: entry.channel,
        accounts: entry.accounts.map(account => ({
          id: account.id,
          provider: account.provider,
          ...(account.nickname === undefined ? {} : { nickname: account.nickname }),
          ...(account.enabled === undefined ? {} : { enabled: account.enabled }),
          ...(account.expiresAt === undefined ? {} : { expiresAt: account.expiresAt }),
          ...(account.refreshable === true ? { refreshable: true } : {}),
          ...(account.preferred === true || account.id === firstChoice ? { preferred: true } : {}),
        })),
        // 介绍太长的截一下，整份快照控制在几百 KB 以内
        models: entry.models.map(model => (model.description !== undefined && model.description.length > 160
          ? { ...model, description: model.description.slice(0, 160) }
          : model)),
        balances: entry.balances,
        statuses: entry.statuses,
        ...(entry.status === undefined ? {} : { status: entry.status }),
      }
    })
    const blob: StoredPool = { v: 3, at: Date.now(), entries: slim as unknown as ChannelEntry[], ...(marvis === undefined ? {} : { marvis }) }
    globalThis.localStorage?.setItem(POOL_STORE_KEY, JSON.stringify(blob))
  } catch {
    // 写不进去就算了，下次照常从后端读
  }
}

/**
 * Marvis 本地签名组件的状态。
 *
 * 这四个文件是腾讯客户端自带的二进制，插件不随包分发：用户装一次客户端，插件静默拷到
 * `~/.dsh/marvis-native/`，拷完就能卸载。非 Windows 端目前只回一句平台说明。
 */
interface MarvisNativeState {
  ready: boolean
  dir: string
  missing: readonly string[]
  reason?: string
  /** 从哪个安装目录拷来的；本机自备时没有。 */
  source?: string
  platform: string
}

function marvisNativeOf(body: Record<string, unknown>): MarvisNativeState {
  const missing = Array.isArray(body['missing'])
    ? body['missing'].filter((entry): entry is string => typeof entry === 'string')
    : []
  return {
    ready: body['ready'] === true,
    dir: typeof body['dir'] === 'string' ? body['dir'] : '',
    missing,
    ...(typeof body['reason'] === 'string' && body['reason'] !== '' ? { reason: body['reason'] } : {}),
    ...(typeof body['source'] === 'string' && body['source'] !== '' ? { source: body['source'] } : {}),
    platform: typeof body['platform'] === 'string' ? body['platform'] : '',
  }
}

/** GET = 只看现状；force = POST 强制重新检测并静默拷贝。 */
async function readMarvisNative(force = false): Promise<MarvisNativeState | undefined> {
  try {
    const response = await fetch(POOL_MARVIS_NATIVE_PATH, {
      method: force ? 'POST' : 'GET',
      credentials: 'same-origin',
    })
    if (!response.ok) return undefined
    return marvisNativeOf(await response.json() as Record<string, unknown>)
  } catch {
    return undefined
  }
}

/**
 * Marvis 的 system 首行改写设置 —— 卡片上的首行控件。
 *
 * `off`（默认）不改写首行；`always` 每个请求都换首行；`blocked` 为旧配置兼容枚举值，运行时等同 `off`。
 * 4100406 属于上游网关拒收请求形状，三种模式都不做首行兜底重发。
 */
type MarvisUskeyModeValue = 'auto' | 'native'

/** 后端算好的 uskey 出票状态（只用于展示诊断，不参与出票）。 */
interface MarvisUskeyState {
  mode: MarvisUskeyModeValue
  /** 当前模式下这次请求会用哪个来源；native 不可用时为 null。 */
  active: 'native' | null
  reason: string
  nativeReady: boolean
  nativeDir: string
  nativeMissing: readonly string[]
  platform: string
}

interface MarvisFirstLineSettings {
  mode: 'off' | 'blocked' | 'always'
  /** 用户填的原文；空串表示用内置兜底句。 */
  text: string
  /** 真正会写进请求的那一行（后端算好的；留空时就是内置句）。 */
  effective: string
  /** uskey 生成方式；旧后端没有这个字段时按 auto。 */
  uskeyMode: MarvisUskeyModeValue
  /** 出票状态；旧后端没有这个字段时不画。 */
  uskey?: MarvisUskeyState
  /** 单号软上限切换阈值（0 = 关闭；如 4000000 表示用满 400 万切下个号）。 */
  softCapTokens: number
  /**
   * 卡片上关掉的模型 id。
   *
   * 存在宿主设置里（`marvisDisabledModels`），不是 localStorage：选择器由宿主进程
   * 按这份清单收窄，`stream()` 也按它拒绝，所以它必须是唯一真相 —— 浏览器里另存
   * 一份就会出现「卡片显示关、选择器还有」那种两套账。
   */
  disabledModels: readonly string[]
}

function marvisUskeyModeOf(raw: unknown): MarvisUskeyModeValue {
  // 旧设置里的 local 已移除；按 auto 显示，后端也会按 auto 失败闭合。
  return raw === 'native' ? 'native' : 'auto'
}

function marvisUskeyStateOf(body: Record<string, unknown>): MarvisUskeyState | undefined {
  const raw = body['uskey']
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const active = record['active'] === 'native' ? 'native' : null
  return {
    mode: marvisUskeyModeOf(record['mode']),
    active,
    reason: typeof record['reason'] === 'string' ? record['reason'] : '',
    nativeReady: record['nativeReady'] === true,
    nativeDir: typeof record['nativeDir'] === 'string' ? record['nativeDir'] : '',
    nativeMissing: Array.isArray(record['nativeMissing'])
      ? record['nativeMissing'].filter((entry): entry is string => typeof entry === 'string')
      : [],
    platform: typeof record['platform'] === 'string' ? record['platform'] : '',
  }
}

/** 把一个未校验的响应体收成设置；形状不认识就当不存在。 */
function marvisFirstLineOf(body: Record<string, unknown>): MarvisFirstLineSettings {
  const mode = body['mode']
  const uskey = marvisUskeyStateOf(body)
  const rawCap = Number(body['softCapTokens'] ?? 0)
  const softCapTokens = Number.isFinite(rawCap) && rawCap > 0 ? Math.min(10_000_000, Math.floor(rawCap)) : 0
  const disabledModels = Array.isArray(body['disabledModels'])
    ? (body['disabledModels'] as unknown[]).filter((id): id is string => typeof id === 'string' && id !== '')
    : []
  return {
    mode: mode === 'always' || mode === 'off' || mode === 'blocked' ? mode : 'blocked',
    text: typeof body['text'] === 'string' ? body['text'] : '',
    effective: typeof body['effective'] === 'string' ? body['effective'] : '',
    uskeyMode: marvisUskeyModeOf(body['uskeyMode']),
    softCapTokens,
    disabledModels,
    ...(uskey === undefined ? {} : { uskey }),
  }
}

/** 读一次首行改写设置；读不到就答 undefined，卡片据此不画控件。 */
async function readMarvisFirstLine(): Promise<MarvisFirstLineSettings | undefined> {
  try {
    const response = await fetch(POOL_MARVIS_OPTIONS_PATH, { credentials: 'same-origin' })
    if (!response.ok) return undefined
    return marvisFirstLineOf(await response.json() as Record<string, unknown>)
  } catch {
    return undefined
  }
}

/** 写回一次；答后端算好的新值，失败答 undefined（卡片保留旧值）。 */
async function saveMarvisFirstLine(
  patch: {
    mode?: MarvisFirstLineSettings['mode']
    text?: string
    uskeyMode?: MarvisUskeyModeValue
    softCapTokens?: number
    disabledModelIds?: readonly string[]
  },
): Promise<MarvisFirstLineSettings | undefined> {
  try {
    const response = await fetch(POOL_MARVIS_OPTIONS_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(patch),
    })
    if (!response.ok) return undefined
    return marvisFirstLineOf(await response.json() as Record<string, unknown>)
  } catch {
    return undefined
  }
}

/** Narrow the session route's read-only servedModel summary to safe, bounded rows. */
function parseMarvisServedModels(raw: unknown): Readonly<Record<string, PoolWebMarvisServedModel>> {
  const out: Record<string, PoolWebMarvisServedModel> = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [slot, value] of Object.entries(raw as Record<string, unknown>)) {
    const slotId = slot.trim()
    if (slotId === '' || value === null || typeof value !== 'object' || Array.isArray(value)) continue
    const record = value as { last?: unknown; lastAt?: unknown; recent?: unknown }
    const last = typeof record.last === 'string' ? record.last.trim() : ''
    if (last === '') continue
    const lastAt = typeof record.lastAt === 'number' && Number.isFinite(record.lastAt)
      ? Math.max(0, Math.round(record.lastAt))
      : 0
    const recent: { model: string; count: number }[] = []
    if (Array.isArray(record.recent)) {
      for (const item of record.recent) {
        if (item === null || typeof item !== 'object') continue
        const row = item as { model?: unknown; count?: unknown }
        const model = typeof row.model === 'string' ? row.model.trim() : ''
        const count = typeof row.count === 'number' && Number.isFinite(row.count) && row.count > 0
          ? Math.floor(row.count)
          : 0
        if (model === '' || count <= 0) continue
        recent.push({ model, count })
        if (recent.length >= 20) break
      }
    }
    recent.sort((a, b) => b.count - a.count || a.model.localeCompare(b.model))
    out[slotId] = { last, lastAt, recent }
  }
  return out
}

/** Marvis 的账号与模型。没登录 / 读不到都答 undefined。 */
async function readMarvisSession(): Promise<
  {
    accounts: readonly ChannelAccount[]
    models: readonly { id: string; name: string }[]
    servedModel: Readonly<Record<string, PoolWebMarvisServedModel>>
  } | undefined
> {
  try {
    const response = await fetch(POOL_MARVIS_SESSION_PATH, { credentials: 'same-origin' })
    const body = await response.json().catch(() => undefined) as
      | {
        signedIn?: boolean
        accounts?: readonly { openid?: unknown; nickname?: unknown; loginType?: unknown }[]
        models?: readonly { id?: unknown; name?: unknown }[]
        servedModel?: unknown
      }
      | undefined
    if (body?.signedIn !== true || !Array.isArray(body.accounts)) return undefined
    const accounts: ChannelAccount[] = []
    for (const row of body.accounts) {
      if (typeof row.openid !== 'string' || row.openid === '') continue
      accounts.push({
        id: row.openid,
        provider: 'marvis',
        ...(typeof row.nickname === 'string' && row.nickname !== '' ? { nickname: row.nickname } : {}),
        enabled: true,
      })
    }
    const models = (Array.isArray(body.models) ? body.models : [])
      .filter((model): model is { id: string; name: string } =>
        typeof model.id === 'string' && model.id !== '' && typeof model.name === 'string')
    return { accounts, models, servedModel: parseMarvisServedModels(body.servedModel) }
  } catch {
    return undefined
  }
}

/** 后端给的英文错误换成中文；认不出来的就说一句通用的，不把英文原样摆出来。 */
function marvisErrorText(raw: string): string {
  const status = /HTTP\s+(\d{3})/u.exec(raw)?.[1]
  if (status === '401') return '登录已失效，请重新登录这个账号'
  if (status === '403') return '今日额度已用完或账号受限'
  if (status !== undefined) return `用量读取失败（${status}）`
  if (/timeout|aborted|timed out/iu.test(raw)) return '用量读取超时'
  if (/[\u4e00-\u9fff]/u.test(raw)) return raw
  return '用量读取失败'
}

/** 每个账号自己的 token 用量。整个请求失败答空数组，卡片上显示「—」。 */
async function readMarvisQuotas(): Promise<readonly MarvisQuota[]> {
  try {
    const response = await fetch(POOL_MARVIS_WALLET_PATH, { credentials: 'same-origin' })
    const body = await response.json().catch(() => undefined) as
      | {
        signedIn?: boolean
        accounts?: readonly {
          openid?: unknown
          nickname?: unknown
          used?: unknown
          total?: unknown
          available?: unknown
          resetAt?: unknown
          error?: unknown
        }[]
      }
      | undefined
    if (body?.signedIn !== true || !Array.isArray(body.accounts)) return []
    const num = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? value : 0
    const rows: MarvisQuota[] = []
    for (const row of body.accounts) {
      if (typeof row.openid !== 'string' || row.openid === '') continue
      const used = num(row.used)
      const total = num(row.total)
      rows.push({
        openid: row.openid,
        nickname: typeof row.nickname === 'string' && row.nickname !== '' ? row.nickname : undefined,
        used,
        total,
        available: typeof row.available === 'number' ? num(row.available) : Math.max(0, total - used),
        resetAt: typeof row.resetAt === 'number' && Number.isFinite(row.resetAt) ? row.resetAt : undefined,
        error: typeof row.error === 'string' && row.error !== '' ? marvisErrorText(row.error) : undefined,
      })
    }
    return rows
  } catch {
    return []
  }
}

/**
 * 「今天 24:00 重置」「8 小时后重置」「3 天后重置」。
 *
 * 不到一小时说分钟，不到一天说小时；今天之内并且整点落在午夜的，直接说「今天 24:00」。
 */
function marvisResetText(resetAt: number | undefined, now: number = Date.now()): string {
  if (resetAt === undefined) return '每天重置'
  const left = resetAt - now
  if (left <= 0) return '即将重置'
  const minutes = Math.ceil(left / 60_000)
  if (minutes < 60) return `${String(minutes)} 分钟后重置`
  const hours = Math.round(left / 3_600_000)
  if (hours < 24) return `${String(hours)} 小时后重置`
  const days = Math.round(left / 86_400_000)
  return `${String(days)} 天后重置`
}

/** 鼠标悬停时给出的绝对时间：「今天 24:00 重置」「11月25日 00:00 重置」。 */
function marvisResetTitle(resetAt: number | undefined, now: number = Date.now()): string | undefined {
  if (resetAt === undefined) return undefined
  const at = new Date(resetAt)
  const today = new Date(now)
  const pad = (n: number): string => String(n).padStart(2, '0')
  const sameDay = (a: Date, b: Date): boolean =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
  const tomorrow = new Date(now + 86_400_000)
  /* 落在明天 0 点的，就是「今天 24:00」 */
  if (sameDay(at, tomorrow) && at.getHours() === 0 && at.getMinutes() === 0) return '今天 24:00 重置'
  const clock = `${pad(at.getHours())}:${pad(at.getMinutes())}`
  if (sameDay(at, today)) return `今天 ${clock} 重置`
  return `${String(at.getMonth() + 1)}月${String(at.getDate())}日 ${clock} 重置`
}

/** 1234567 → 「1,234,567」。 */
function groupDigits(value: number): string {
  return Math.round(value).toLocaleString('en-US')
}

/** 2000_0000 → 「2,000」（单位万）。 */
function wanDigits(value: number): string {
  return (value / 10_000).toLocaleString('en-US', { maximumFractionDigits: 1 })
}

/**
 * The catalogue as cards, with no counts.
 *
 * Built from the same constant the host serves, so the placeholder is never a different list
 * from the real one — only a list without measurements. Every action is absent, which is what
 * makes it safe: a button on a card whose data has not arrived would act on nothing.
 */
function placeholderEntries(): readonly ChannelEntry[] {
  /**
   * Counts from the last run are fed in as SYNTHETIC rows.
   *
   * A card needs an account row to print a number, and inventing four of them would put four
   * sign-ins on screen that do not exist. Instead each stored count becomes ONE row standing
   * for the group, which the card renders as "4" — and the first real answer replaces the whole
   * entry, so the placeholder never outlives a successful read.
   */
  const stored = readStoredCounts()
  return REGISTERED_CHANNELS
    .filter(channel => !REGION_OWNED_CHANNELS.has(channel.id))
    .map(channel => {
      const known = stored?.channels[channel.id]
      const accountRows = known === undefined || known.accounts <= 0
        ? []
        : Array.from({ length: known.accounts }, (unused, index) => ({
          id: `cached-${channel.id}-${String(index)}`,
          provider: channel.id,
          // A placeholder row is numbered, not named: naming it would claim an identity the
          // cache does not hold.
          nickname: `—`,
          enabled: true,
        })) as ChannelAccount[]
      return {
        // The roster row IS the card's catalogue half: same name, note, accent and icon.
        channel: { ...channel, loginKind: channel.login, ownedByPool: channel.ownedByPool === true } as PoolWebChannel,
        accounts: accountRows,
        models: known === undefined || known.models <= 0
          ? []
          : Array.from({ length: known.models }, (unused, index) => ({
            id: `cached-${channel.id}-m${String(index)}`,
            name: '',
          })) as PoolWebChannelModel[],
        facts: new Map(),
        balances: known?.balance === undefined
          ? []
          : [{ accountId: `cached-${channel.id}-0`, balance: known.balance }] as ChannelBalance[],
        statuses: [],
        status: undefined,
        balancePending: known?.balance === undefined,
      }
    })
}

/**
 * Collapse duplicate rows, keyed by account id — never by the display name.
 *
 * The nickname is a PRESENTATION field and is not unique: TRAE returns an
 * already-masked phone (`186******72`), so two genuinely different accounts are
 * guaranteed to collide whenever the first three and last two digits match
 * (issue #331). Keying on it dropped the earlier row from the card — the account
 * still existed in `state.json` and still served turns through rotation, but it
 * could no longer be refreshed, deleted or pinned from the page because nothing
 * rendered it. The count next to the list used the same array, so it shrank too.
 *
 * `account.id` is the pack's own unique id (it also carries `credentialRef`), so
 * it is the only safe key here. Rows that repeat an id still collapse to one
 * entry, and the LATER row still wins — a refresh that re-lists an account with
 * new fields must update the card rather than keep the stale copy.
 */
export function dedupeAccounts(accounts: readonly ChannelAccount[]): readonly ChannelAccount[] {
  const byId = new Map<string, ChannelAccount>()
  const order: string[] = []
  for (const account of accounts) {
    const key = `id:${account.id}`
    const kept = byId.get(key)
    if (kept === undefined) {
      byId.set(key, account)
      order.push(key)
      continue
    }
    byId.set(key, account)
  }
  return order.map(key => byId.get(key)).filter((account): account is ChannelAccount => account !== undefined)
}

/** A refusal shaped like the pack's own envelope, so one catch covers both. */
function refused(message: string): ChannelRpcEnvelope {
  return { ok: false, error: { message } }
}

/**
 * "3 days left" / "expired" / "no expiry", from a millisecond stamp.
 *
 * `never` is the honest answer for the channels whose credentials carry no
 * expiry at all (ZCode among them), and printing "expired" or a date for those
 * would be a number the user cannot check.
 */
function expiryText(
  expiresAt: number | undefined,
  t: Translate | undefined,
): string | undefined {
  if (expiresAt === undefined || !Number.isFinite(expiresAt) || expiresAt <= 0) {
    return t?.('channelpool.expiryNever') ?? 'no expiry'
  }
  // Two defects fixed here, both of which made the label actively misleading:
  //
  // 1. An EXPIRED credential used to return the "no expiry" string. `days <= 0`
  //    covered both a negative value (already past) and zero (due today), and it
  //    shared the placeholder meant for channels that carry no expiry at all
  //    (ZCode among them). A CodeArts row whose STS token had lapsed read
  //    "长期有效" while the balance cell beside it said
  //    `APIG.0602: the security token has expired` — one row contradicting
  //    itself, each half pointing at a different, wrong fix (#114).
  //
  // 2. `Math.ceil(days)` collapsed every sub-day remainder into "1d", so the
  //    rows with the MOST urgent clocks (CodeArts STS tokens live about two
  //    hours) were exactly the ones that could never show one.
  //
  // So: a past stamp is its own state, and the unit steps down to hours and then
  // minutes as the deadline approaches. "no expiry" now means only what it says.
  const remainingMs = expiresAt - Date.now()
  if (remainingMs <= 0) return t?.('channelpool.expiryExpired') ?? 'expired'
  const minutes = Math.floor(remainingMs / 60_000)
  if (minutes < 60) return minutes <= 1 ? '不到 1 分钟后过期' : `${String(minutes)} 分钟后过期`
  const hours = Math.floor(remainingMs / 3_600_000)
  if (hours < 24) return `${String(hours)} 小时后过期`
  const days = Math.floor(remainingMs / 86_400_000)
  return `${String(days)} 天后过期`
}

/** The vendor's currency, spelled the way that vendor spells it. */
function creditUnitLabel(channel: PoolWebChannel, t: Translate | undefined): string {
  const unit = channel.credits?.unit
  if (unit === 'dollars') return t?.('channelpool.creditsDollar') ?? 'USD'
  if (unit === 'tokens') return t?.('channelpool.creditsToken') ?? 'tokens'
  if (channel.credits?.quota === true) return t?.('channelpool.creditsQuota') ?? 'quota'
  return t?.('channelpool.creditsUnit') ?? 'credits'
}

/** `01/02` — local calendar, matching the expiry-card wording. */
function creditMonthDay(at: number): string {
  const day = new Date(at)
  return `${String(day.getMonth() + 1).padStart(2, '0')}/${String(day.getDate()).padStart(2, '0')}`
}

/** `01/02 · 4,656`; no dated credits is a plain dash. */
function creditNearestText(nearest: { at: number; amount: number } | null): string {
  return nearest === null ? '—' : `${creditMonthDay(nearest.at)} · ${amount(nearest.amount)}`
}

/** Amber within a week, red within three days; otherwise no emphasis. */
function creditExpiryTone(daysLeft: number | undefined): 'warn' | 'err' | undefined {
  if (daysLeft === undefined) return undefined
  if (daysLeft <= 3) return 'err'
  if (daysLeft <= 7) return 'warn'
  return undefined
}

/**
 * One account's spendable credit total — the exact expression the `.acct`
 * card prints, and therefore the only total the asset summary may use.
 *
 * Pack channels have a `credits.balances` row; WorkBuddy lanes do not and
 * report the same number as `account.credits.total` instead. Keeping this in
 * one function is what prevents the card and the asset summary from splitting.
 */
function accountCreditTotal(
  account: ChannelAccount,
  balance: ChannelBalance | undefined,
): number | undefined {
  return balance === undefined ? account.credits?.total : balanceAmount(balance.balance)
}

/**
 * A channel's total with the same fallback the account cards use.
 *
 * Apply {@link accountCreditTotal} per account and add it up. That is exactly
 * what the `.acct` cards and the asset table show — including the WorkBuddy
 * fallback to `credits.total` when `credits.balances` has no row.
 */
function entryCreditTotal(entry: ChannelEntry): number | undefined {
  let sum = 0
  let any = false
  for (const account of entry.accounts) {
    const balance = entry.balances.find(row => row.accountId === account.id)
    const total = accountCreditTotal(account, balance)
    if (total === undefined) continue
    sum += total
    any = true
  }
  return any ? sum : undefined
}

/** Trim a decimal to something a card can print without lying about it. */

/**
 * 账号显示名。
 *
 * `nickname` 声明是字符串，但后端可以给对象/数字/null —— React 直接渲染
 * 对象会抛「Objects are not valid as a React child」，整张账号卡消失。
 * 宁可显示 id 或一个占位，也不让卡片不见。
 */
function accountLabel(account: { id?: unknown; nickname?: unknown; label?: unknown }): string {
  if (typeof account.nickname === 'string' && account.nickname !== '') return account.nickname
  // 国内版第二个账号只有 label（y#e7f7b1cd），没有 nickname —— 它才是能区分账号的名字。
  if (typeof account.label === 'string' && account.label !== '') return account.label
  if (typeof account.id === 'string' && account.id !== '') return account.id
  if (typeof account.id === 'number') return String(account.id)
  return '（未命名账号）'
}

/**
 * 名字是不是一串机器 id（openid / uuid / 随机串），而不是人能认的名字。
 *
 * Marvis 的 openid（83F37C07…952B）、pack 登录前占位的随机 id、uuid 都会被当成昵称存下来，
 * 卡片上于是是一长串十六进制。邮箱、手机号（含打码）、带中文或空格的名字都算「人名」。
 */
function looksLikeMachineId(text: string): boolean {
  const value = text.trim()
  if (value === '') return true
  /*
    pack 的占位名：某个 provider 的凭据文件里有引用、但找不到对应账号记录时，
    它写 `nickname: provider + " account"`（`buddy account`）。
    七个账号全叫这个名字 —— 那不是名字。
  */
  if (/^[a-z0-9][a-z0-9-]* account$/iu.test(value)) return true
  /*
    pack 生成的默认 id：`codearts-f882ad03` / `minimax-e8524f6e`。
    这家上游没有昵称接口（见下方 accountDisplay 的说明），pack 只能发一个唯一 id，
    而它同时把 id 当成了 nickname。
  */
  if (/^[a-z][a-z0-9-]*-[a-f0-9]{8}$/u.test(value)) return true
  if (/[\u4e00-\u9fff\s@]/u.test(value)) return false
  if (/^\+?[\d*]{7,15}$/u.test(value)) return false            // 手机号 / 打码手机号
  if (/^[0-9a-f-]{16,}$/iu.test(value)) return true              // hex / uuid
  if (value.length >= 20 && !/[aeiou]{2}/iu.test(value) && /\d/u.test(value)) return true
  if (/^[A-Za-z0-9_-]{22,}$/u.test(value) && /[A-Z]/u.test(value) && /[a-z]/u.test(value) && /\d/u.test(value)) return true
  return false
}

/**
 * 卡片上显示的账号名。
 *
 *   - 有像样的昵称 / 邮箱 / 手机号 → 原样；
 *   - 只有机器 id → 「腾讯 Marvis 账号 1」，id 的末四位放在副标题里方便区分；
 *   - 鼠标悬停（title）永远给完整的原始 id。
 */
function accountDisplay(
  account: { id?: unknown; nickname?: unknown; label?: unknown },
  channelName: string,
  index: number,
): { name: string; tail?: string; full: string } {
  const raw = accountLabel(account)
  const id = typeof account.id === 'string' ? account.id : raw
  const full = raw === id ? raw : `${raw}（${id}）`
  /*
    昵称只是渠道名（含「CodeArts 代码」「腾讯 Marvis 账号 1」这类变体）时，
    它不区分任何账号 —— 三个 CodeArts 账号会长得一模一样。
    这种情况按「没有昵称」处理，改用 id 末四位区分。

    判据：昵称里去掉渠道名和常见后缀字之后，剩下的不是有意义的词。
  */
  if (sameAsChannel(raw, channelName)) {
    const tail = id.replace(/[^A-Za-z0-9]/gu, '').slice(-4)
    return { name: `${channelName} ${String(index + 1)}`, ...(tail === '' ? {} : { tail }), full }
  }
  if (!looksLikeMachineId(raw)) return { name: raw, full }
  const tail = id.replace(/[^A-Za-z0-9]/gu, '').slice(-4)
  return { name: `${channelName} 账号 ${String(index + 1)}`, ...(tail === '' ? {} : { tail }), full }
}

/**
 * 昵称是不是「就是渠道名」，或者只比渠道名多几个没有信息量的词。
 *
 * pack 的默认昵称是 `CodeArts 代码`、`腾讯 Marvis 账号 1` 这种：
 * 同一家的每个账号都叫这个，等于没有名字。
 */
function sameAsChannel(nickname: string, channelName: string): boolean {
  const strip = (text: string): string => text
    .toLowerCase()
    .replace(/\s+/gu, '')
    /* 去掉这些没有区分度的中文词：它们只是把渠道名拉长，不指向任何具体账号 */
    .replace(/代码|账号|账户|默认|用户|腾讯|国际版|国内版|国际|国内|的|号/gu, '')
  const a = strip(nickname)
  const b = strip(channelName)
  if (a === '' || b === '') return false
  /* 昵称去掉外壳后落在渠道名里，或渠道名落在昵称里 —— 都不是真名字 */
  return a.includes(b) || b.includes(a)
}

/**
 * 余额 / 配额读取失败的原因，换成中文且一句话说清该怎么办。
 *
 * 上游原文常是「配额查询被拒（HTTP 403）（VALIDATION_REQUIRED）：Verify your account to continue.」
 * 这种中英混排的长串，卡片放不下也看不懂。认得出的给出处理办法，认不出的保留中文部分、去掉英文。
 */
function balanceErrorText(raw: string): string {
  if (/VALIDATION_REQUIRED|verify your account/iu.test(raw)) return '需要先在浏览器里验证这个 Google 账号，验证后点「重新检测账号」'
  if (/HTTP\s*401|unauthori[sz]ed|token.*(expired|invalid)|expired/iu.test(raw)) return '登录已失效，请重新登录这个账号'
  if (/HTTP\s*429|rate.?limit|too many/iu.test(raw)) return '请求太频繁，稍后再试'
  if (/HTTP\s*403|forbidden/iu.test(raw)) return '查询被拒（403），可能需要重新登录'
  if (/timeout|timed out|aborted/iu.test(raw)) return '查询超时'
  if (/HTTP\s*5\d\d/iu.test(raw)) return '厂商服务暂时不可用'
  const chinese = raw.replace(/[（(][^）)]*[A-Za-z][^）)]*[）)]/gu, '').split(/[：:]/u)[0]?.trim() ?? ''
  return /[\u4e00-\u9fff]/u.test(chinese) ? chinese : '余额读取失败'
}

/** Marvis 每个账号每天的计费 token 额度（设计稿 marvis.html 写明 1,000 万）。后端答了总量就用后端的。 */
const MARVIS_DAILY_TOKENS = 10_000_000

function amount(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2)
}

/**
 * 这一包的 `remaining` 是百分比还是绝对值。
 *
 * `ChannelCreditPackage.remaining` 的注释写「百分比」，但那只在**配额类渠道**成立：
 * Gemini 的窗口是 `remaining: 62, total: 100, unit: "%"`；qoder / codearts / trae 这些积分渠道
 * 给的是 `remaining: 1748, total: 1900`，`remaining` 就是剩余积分。
 */
function packageIsPercent(entry: ChannelCreditPackage | undefined): boolean {
  if (entry === undefined) return false
  return entry.unit === "%" || entry.unit === "percent" || entry.unit === "quota"
}

/** 进度条用的百分比：绝对值按 remaining / total 折算，百分比原样。 */
function packagePercent(entry: ChannelCreditPackage | undefined): number | undefined {
  if (entry === undefined) return undefined
  if (packageIsPercent(entry)) {
    return typeof entry.remaining === "number" ? Math.max(0, Math.min(100, Math.round(entry.remaining))) : undefined
  }
  if (typeof entry.total === "number" && entry.total > 0 && typeof entry.remaining === "number") {
    return Math.max(0, Math.min(100, Math.round((entry.remaining / entry.total) * 100)))
  }
  return undefined
}

/**
 * 一个积分包的展示：`剩余 / 总量`。
 *
 * 旧实现两种量纲都按 `total * remaining / 100` 算，于是 qoder 的 `1748 / 1900` 显示成
 * `33212 / 1900`（1900 * 1748 / 100）。这个系数只对百分比包成立。
 */
function packageDetailText(entry: ChannelCreditPackage): string {
  const percent = packageIsPercent(entry)
  if (typeof entry.total === "number" && typeof entry.remaining === "number") {
    const left = percent ? Math.round((entry.total * entry.remaining) / 100) : entry.remaining
    return `${amount(left)} / ${amount(entry.total)}`
  }
  if (typeof entry.total === "number" && typeof entry.amount === "number") return `${amount(entry.amount)} / ${amount(entry.total)}`
  if (typeof entry.remaining === "number") return percent ? `剩余 ${String(Math.round(entry.remaining))}%` : amount(entry.remaining)
  if (typeof entry.amount === "number") return amount(entry.amount)
  return "—"
}
async function cachedProviderStatus(providers: readonly string[]): Promise<ChannelRpcEnvelope> {
  // The key is the provider SET, not just a timestamp: a channel list that changed
  // (a new pack row, a removed channel) must not be answered from a cache built for
  // the old one.
  const key = [...providers].sort().join('\u0000')
  const hit = providerStatusCache
  if (hit !== undefined && hit.key === key && Date.now() - hit.at < PROVIDER_STATUS_TTL_MS) {
    return hit.answer
  }
  const answer = await callPack('provider.status', { providers: [...providers] })
  providerStatusCache = { at: Date.now(), key, answer }
  return answer
}


/**
 * 走自己钱包路由的渠道。
 *
 * 这五家的余额不在 pack 的 `credits.balances` 里 —— 那是给二十二家通用厂商用的，
 * 对它们只会答 "unsupported"。每家有自己的 route、自己的返回字段，
 * 所以用一张表列出来，比在读取处写五个 if 更容易核对。
 *
 * 缺了这张表的表现是「卡片上有账号、没有金额」，而且不报错 —— 用户以为它们没余额。
 */
const OWN_WALLET_ROUTES: Readonly<Record<string, string>> = {
  astudio: POOL_ASTUDIO_WALLET_PATH,
  accio: POOL_ACCIO_QUOTA_PATH,
  'monkeycode': POOL_MONKEYCODE_CN_WALLET_PATH,
  'monkeycode-intl': POOL_MONKEYCODE_INTL_WALLET_PATH,
  baizhi: POOL_BAIZHI_WALLET_PATH,
  'autoclaw-intl': POOL_AUTOCLAW_INTL_WALLET_PATH,
  'autoclaw': POOL_AUTOCLAW_CN_WALLET_PATH,
  /* 超级麦吉两站各自的钱包路由（magicrew-routes.ts 实现） */
  'magicrew': POOL_MAGICREW_CN_WALLET_PATH,
  'magicrew-intl': POOL_MAGICREW_INTL_WALLET_PATH,
}

/** 从一家自己的钱包路由读余额；失败返回 undefined，卡片就不印数字。 */
async function fetchOwnWallet(channel: string): Promise<number | undefined> {
  const route = OWN_WALLET_ROUTES[channel]
  if (route === undefined) return undefined
  try {
    const response = await fetch(route, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
    if (!response.ok) return undefined
    const body = await response.json() as { ok?: boolean; total?: number; buckets?: readonly { amount?: number }[] }
    if (body.ok === false) return undefined
    if (typeof body.total === 'number') return body.total
    // accio 报的是 buckets，加总才是总数
    if (Array.isArray(body.buckets)) {
      const sum = body.buckets.reduce((n, b) => n + (typeof b.amount === 'number' ? b.amount : 0), 0)
      return sum > 0 ? sum : undefined
    }
    return undefined
  } catch {
    return undefined
  }
}


/**
 * 签到不走 `credits.claimAll` 的渠道。
 *
 * pack 的 claimAll 对它们答 "unsupported provider" —— 那三个路由是插件自己实现的，
 * 于是「全部领取」按下去像是坏的，而不是没这个功能。
 */
const OWN_CHECKIN_CHANNELS: Readonly<Record<string, string>> = {
  'astudio': POOL_ASTUDIO_CHECKIN_PATH,
  'baizhi': POOL_BAIZHI_CHECKIN_PATH,
  'magicrew': POOL_MAGICREW_CN_CHECKIN_PATH,
  'magicrew-intl': POOL_MAGICREW_INTL_CHECKIN_PATH,
  /* autoclaw 与 magicrew 共用同一套签到实现 */
  'autoclaw': POOL_MAGICREW_CN_CHECKIN_PATH,
  'autoclaw-intl': POOL_MAGICREW_INTL_CHECKIN_PATH,
}

/**
 * 渠道包渠道用 pack 的全局自动签到开关（usage.autoCheckin / auto-checkin.json）；
 * WorkBuddy lane、doubao、marvis 与插件自有签到路由的渠道不走这套。
 */
export function usesPackAutoCheckin(provider: string): boolean {
  return provider !== ''
    && laneRegionOf(provider) === undefined
    && provider !== 'doubao'
    && provider !== 'marvis'
    && OWN_CHECKIN_CHANNELS[provider] === undefined
}

export function autoClaimChipText(enabled: boolean | undefined): string {
  return `自动签：${enabled === undefined ? '…' : enabled ? '开' : '关'}`
}

/** One verified lane account to check in; the id is always the plugin pool id. */
export interface LaneCheckinTarget {
  provider: 'buddy' | 'workbuddy'
  region: 'cn' | 'global'
  accountId: string
}

export type LaneCheckinResolution =
  | { ok: true; target: LaneCheckinTarget }
  | { ok: false; message: string }

/**
 * Match the clicked row to exactly one account in its own lane.
 *
 * Never normalise or substitute an id: a missing/blank id, a row absent from
 * this lane, or duplicate ids all refuse the action instead of falling back to
 * another account or to the whole-channel claim path (#326).
 */
export function resolveLaneCheckinTarget(
  provider: string,
  accountId: unknown,
  accounts: readonly { id?: unknown }[] | undefined,
): LaneCheckinResolution {
  const region = laneRegionOf(provider)
  if (region === undefined) return { ok: false, message: '不是 lane 账号，已拒绝签到' }
  const targetProvider: LaneCheckinTarget['provider'] = region === 'cn' ? 'buddy' : 'workbuddy'
  if (targetProvider !== provider) return { ok: false, message: 'lane 渠道身份不一致，已拒绝签到' }
  if (typeof accountId !== 'string' || accountId.trim() === '') {
    return { ok: false, message: '账号身份缺失，已拒绝签到' }
  }
  const rows = Array.isArray(accounts) ? accounts : []
  const matches = rows.filter(row => row !== null && typeof row === 'object' && row.id === accountId)
  if (matches.length === 0) return { ok: false, message: '当前 lane 找不到这个账号，已拒绝签到' }
  if (matches.length > 1) return { ok: false, message: '当前 lane 存在多个同 id 账号，无法唯一定位，已拒绝签到' }
  return { ok: true, target: { provider: targetProvider, region, accountId } }
}

export type LaneCheckinAttempt =
  | { ok: true; outcome: ChannelClaimOutcome }
  | { ok: false; message: string }

/**
 * Send one already-verified lane account to the plugin's own check-in route.
 *
 * The provider and region travel with the pool id so the host can verify the
 * same lane identity against its live pool; the pack's `credits.claimAll` is
 * never involved.
 */
export async function requestLaneCheckin(
  target: LaneCheckinTarget,
  fetchImpl?: typeof fetch,
): Promise<LaneCheckinAttempt> {
  const expectedRegion = laneRegionOf(target.provider)
  if (expectedRegion === undefined || expectedRegion !== target.region
    || typeof target.accountId !== 'string' || target.accountId.trim() === '') {
    return { ok: false, message: 'lane 账号身份不一致，已拒绝签到' }
  }
  const send = fetchImpl ?? fetch
  try {
    const response = await send(POOL_CHECKIN_PATH, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({
        accountId: target.accountId,
        provider: target.provider,
        region: target.region,
      }),
    })
    const body = await response.json().catch(() => undefined) as {
      ok?: unknown
      alreadyCheckedIn?: unknown
      claim?: { credit?: unknown } | null
      error?: unknown
      message?: unknown
    } | undefined
    const reason = typeof body?.error === 'string'
      ? body.error
      : typeof body?.message === 'string' ? body.message : ''
    if (!response.ok || body?.ok === false) {
      if (/check-in activity is not active/iu.test(reason)) {
        return { ok: true, outcome: { accountId: target.accountId, kind: 'inactive' } }
      }
      return { ok: false, message: reason !== '' ? reason : `HTTP ${String(response.status)}` }
    }
    if (body?.alreadyCheckedIn === true) {
      return { ok: true, outcome: { accountId: target.accountId, kind: 'already-claimed' } }
    }
    if (body?.claim !== undefined && body.claim !== null && typeof body.claim === 'object') {
      const credit = typeof body.claim.credit === 'number' && Number.isFinite(body.claim.credit)
        ? body.claim.credit
        : undefined
      return {
        ok: true,
        outcome: {
          accountId: target.accountId,
          kind: 'claimed',
          ...(credit === undefined ? {} : { credit }),
        },
      }
    }
    return { ok: true, outcome: { accountId: target.accountId, kind: 'unknown' } }
  } catch (cause: unknown) {
    return { ok: false, message: cause instanceof Error ? cause.message : String(cause) }
  }
}

export type SingleAccountCheckinResult =
  | { ok: true; outcome: ChannelClaimOutcome }
  | { ok: false; message: string }

/**
 * Shared single-account check-in execution for both row buttons.
 *
 * Lane rows go through `/dsh-xdpool/checkin` with a uniquely matched pool id;
 * pack channels keep their existing per-account `credits.claimAll` path. A
 * blank id is refused before either transport so the pack can never interpret
 * it as "claim every account".
 */
export async function runSingleAccountCheckin(
  provider: string,
  accountId: string,
  options: {
    accounts?: readonly { id?: unknown }[] | undefined
    fetchImpl?: typeof fetch
    callPackImpl?: typeof callPack
  } = {},
): Promise<SingleAccountCheckinResult> {
  if (laneRegionOf(provider) !== undefined) {
    const resolved = resolveLaneCheckinTarget(provider, accountId, options.accounts)
    if (!resolved.ok) return resolved
    return requestLaneCheckin(resolved.target, options.fetchImpl)
  }
  if (typeof accountId !== 'string' || accountId.trim() === '') {
    return { ok: false, message: '账号身份缺失，已拒绝签到' }
  }
  try {
    const envelope = options.callPackImpl === undefined
      ? await callPack('credits.claimAll', { provider, accountId })
      : await options.callPackImpl('credits.claimAll', { provider, accountId })
    if (envelope.ok !== true) {
      return { ok: false, message: envelope.error?.message ?? '签到请求被拒绝' }
    }
    const outcome = claimOutcomeFrom(envelope, accountId)
    if (outcome === undefined) return { ok: false, message: '签到没有返回结果' }
    return { ok: true, outcome }
  } catch (cause: unknown) {
    return { ok: false, message: cause instanceof Error ? cause.message : String(cause) }
  }
}

/**
 * 一键全部领取里的 lane 分支：逐个账号走插件自己的签到入口。
 *
 * pack 的 `credits.claimAll` 对 buddy / workbuddy 答 "unsupported provider"，
 * 而且它按 pack 自己账号库里的 id 认人 —— 本池的 16 位 hex 账号在那里不存在。
 * 原来名册给 buddy 声明了 `credits.claim`，于是「全部领取」把整条 lane 发给了
 * pack，用户看到的是「领取失败」（#326 的残留）。这里改成与每行「签到」按钮
 * 同一条路：每个账号先核对它确实属于这条 lane（重复 id / 缺失 id 一律拒绝），
 * 再 POST `/dsh-xdpool/checkin`，绝不回退到「整条渠道」或别人的账号。
 */
export async function runLaneClaimAll(
  target: { provider: string; name: string },
  accounts: readonly { id?: unknown }[] | undefined,
  fetchImpl?: typeof fetch,
): Promise<ClaimOutcome> {
  const rows = Array.isArray(accounts) ? accounts : []
  const failed = (error: string): ClaimOutcome => ({
    name: target.name,
    claimed: 0,
    alreadyClaimed: 0,
    failed: 1,
    credit: 0,
    error,
  })
  if (laneRegionOf(target.provider) === undefined) return failed('不是 lane 渠道，已拒绝领取')
  if (rows.length === 0) return failed('这个渠道没有可签到的账号')
  let claimed = 0
  let alreadyClaimed = 0
  let skipped = 0
  let credit = 0
  const errors: string[] = []
  for (const row of rows) {
    /*
     * 行来自宿主的状态文档，可能混进 null / 非对象：取 id 之前先挡住，否则一处
     * 脏数据会让整条 lane 的领取抛错（其它账号明明可以签）。
     */
    const accountId = row !== null && typeof row === 'object'
      ? (row as { id?: unknown }).id
      : undefined
    const resolved = resolveLaneCheckinTarget(target.provider, accountId, rows)
    if (!resolved.ok) {
      errors.push(resolved.message)
      continue
    }
    const attempt = await requestLaneCheckin(resolved.target, fetchImpl)
    if (!attempt.ok) {
      errors.push(attempt.message)
      continue
    }
    if (attempt.outcome.kind === 'claimed') {
      claimed += 1
      credit += attempt.outcome.credit ?? 0
    } else if (attempt.outcome.kind === 'already-claimed') {
      alreadyClaimed += 1
    } else if (attempt.outcome.kind === 'inactive' || attempt.outcome.kind === 'unknown') {
      /*
       * 活动没开放 / 上游没给结论：都不是「今天已经签过」，单独算跳过。
       */
      skipped += 1
    } else {
      /*
       * `requestLaneCheckin` 只会产出上面四种 kind；`failed` 在这里是防御分支，
       * 真出现也要算失败并留住原因，不能静默吞掉。
       */
      errors.push(attempt.outcome.message ?? '上游拒绝签到')
    }
  }
  return {
    name: target.name,
    claimed,
    alreadyClaimed,
    failed: errors.length,
    credit,
    ...skipped > 0 ? { skipped } : {},
    ...errors.length > 0 ? { error: errors[0] } : {},
  }
}

/**
 * lane 整渠道签到之后给用户看的那句话。
 *
 * 三个数字都要能看见：这次新签的、今天本来就已签的、失败的。活动未开放或上游
 * 没给结论（`skipped`）单独说 —— 把它们算进「今日已签」会让一个从没有过活动的
 * 渠道显示成「今天已签 N 个」。全部已签时也不能退化成「今天没有可签到的账号」，
 * 那读起来像这个渠道不存在。
 */
export function laneClaimNotice(
  outcome: ClaimOutcome,
  formatCredit: (credit: number) => string = String,
): string {
  const parts: string[] = []
  if (outcome.claimed > 0) {
    parts.push(`已签 ${String(outcome.claimed)} 个账号${outcome.credit > 0 ? `，+${formatCredit(outcome.credit)}` : ''}`)
    if (outcome.alreadyClaimed > 0) parts.push(`${String(outcome.alreadyClaimed)} 个今天已签`)
  } else if (outcome.alreadyClaimed > 0) {
    parts.push(`今天已签 ${String(outcome.alreadyClaimed)} 个账号`)
  }
  if ((outcome.skipped ?? 0) > 0) parts.push(`${String(outcome.skipped)} 个当前没有签到活动`)
  if (outcome.failed > 0) {
    parts.push(`${String(outcome.failed)} 个失败${outcome.error === undefined ? '' : `（${outcome.error}）`}`)
  }
  return parts.length > 0 ? parts.join('；') : (outcome.error ?? '今天没有可签到的账号')
}

/**
 * 领一个渠道的签到积分。
 *
 * 一个分发器而不是四处复制：文案与随后的余额刷新必须一致，复制四份就会漂。
 * 返回一句给用户看的结果，失败也返回（而不是抛），调用处直接显示。
 */
export type LaneStatusRefresh =
  | { ok: true; accounts: readonly ChannelAccount[]; checkin: readonly ChannelCreditStatus[] }
  | { ok: false; message: string }

/**
 * 签到之后重读一条 lane 自己的状态文档（#326）。
 *
 * `readLaneAccounts` 走 `GET /dsh-xdpool/status?region=…`，和区域卡签到后的
 * 刷新是同一条路。buddy / workbuddy 不能调 pack 的 `credits.status`：pack 用
 * 自己账号库里的 `buddy-xxxx` 行作答，那两个 id 永远对不上本池的 16 位 hex，
 * 写进卡片只会把真正的签到行整组换掉。
 */
export async function requestLaneStatusRefresh(
  provider: string,
  fetchImpl: typeof fetch = fetch,
  options: LaneReadOptions = {},
): Promise<LaneStatusRefresh> {
  const region = laneRegionOf(provider)
  if (region === undefined) return { ok: false, message: '不是 lane 账号，无法按 lane 刷新' }
  const answer = await readLaneAccounts(region, fetchImpl, options)
  if (!answer.ok) return { ok: false, message: answer.error.message }
  return { ok: true, accounts: answer.value.accounts, checkin: answer.value.checkin }
}

/** 一条 lane 刷新能改动的字段：账号行、签到行、余额行与它们的状态位。 */
export interface LaneRefreshableState {
  accounts: readonly ChannelAccount[]
  statuses: readonly ChannelCreditStatus[]
}

/**
 * 把一次 lane 状态读数折进卡片条目。
 *
 * 纯函数、幂等：同一份读数应用两次结果不变。只写 lane 自己报出来的 id；
 * 这次没读到 `credits` 的账号保留上一次的总额，本次没有 `checkin` 的账号补一条
 * `unknown` 交给合并规则 —— 一次读不到不等于「今天没签到」。
 *
 * `balances` 归零是有意的：lane 的余额就在 `account.credits` 里，之前由 pack
 * 路径写进来的行按 pack id 命名，留着只会让卡片读到别人的数字。
 */
export function applyLaneStatusRefresh<T extends LaneRefreshableState>(
  entry: T,
  reading: { accounts: readonly ChannelAccount[]; checkin: readonly ChannelCreditStatus[] },
): T & {
  accounts: readonly ChannelAccount[]
  statuses: readonly ChannelCreditStatus[]
  balances: readonly ChannelBalance[]
  balancePending: false
  balanceError: undefined
} {
  const oldById = new Map(entry.accounts.map(account => [account.id, account]))
  // 意外空列表不能把已显示的账号清空；真正的删除由下一次全量加载处理。
  const accounts = reading.accounts.length === 0 && entry.accounts.length > 0
    ? entry.accounts
    : reading.accounts.map(fresh => {
      const old = oldById.get(fresh.id)
      /*
       * 旧余额只在「这一轮没读到，但也没报错」时才补回（例如冷却期被跳过）。
       * 一旦本轮带着 `creditsErrorKind` 失败，就**不许**拿上一次的数字顶上：
       * 那会把「查询失败」画成「绿点 + 正常 + 旧余额」，正是复审复现的那一格。
       * 数字可以缺，状态不能假。
       */
      return fresh.credits === undefined
        && old?.credits !== undefined
        && fresh.creditsErrorKind === undefined
        ? { ...fresh, credits: old.credits }
        : fresh
    })
  const seen = new Set(reading.checkin.map(row => row.accountId))
  const next: ChannelCreditStatus[] = [
    ...reading.checkin,
    ...accounts.filter(account => !seen.has(account.id)).map(account => ({
      accountId: account.id,
      ...(account.nickname === undefined ? {} : { nickname: account.nickname }),
      unknown: true as const,
    })),
  ]
  return {
    ...entry,
    accounts,
    statuses: mergeCreditStatuses(entry.statuses, next),
    balances: [] as readonly ChannelBalance[],
    balancePending: false as const,
    balanceError: undefined,
  }
}

/**
 * A monotonic generation per channel for out-of-order refresh answers (#326).
 *
 * Every refresh begins a generation. A response may only paint the card while
 * its generation is still current, so a slow older answer cannot roll credits
 * back or resurrect an account a newer action just removed. Generations are
 * keyed by provider, which keeps one channel's refresh from cancelling
 * another's.
 */
export interface RefreshSequencer {
  /** Start a refresh and return its generation. */
  begin(provider: string): number
  /** The current generation for one channel. */
  current(provider: string): number
  /** Whether a response from `token` may still be applied. */
  isCurrent(provider: string, token: number): boolean
  /** Advance the generation, invalidating every in-flight refresh for it. */
  invalidate(provider: string): number
  /**
   * Advance several channels at once (a full load, or an action that can touch
   * more than one provider). With no argument, every channel seen so far is
   * invalidated.
   */
  invalidateAll(providers?: Iterable<string>): void
}

export function createRefreshSequencer(): RefreshSequencer {
  const generations = new Map<string, number>()
  const advance = (provider: string): number => {
    const next = (generations.get(provider) ?? 0) + 1
    generations.set(provider, next)
    return next
  }
  return {
    begin: advance,
    current: provider => generations.get(provider) ?? 0,
    isCurrent: (provider, token) => (generations.get(provider) ?? 0) === token,
    invalidate: advance,
    invalidateAll(providers) {
      for (const provider of providers ?? generations.keys()) advance(provider)
    },
  }
}

/**
 * Whether a reloaded page actually contains an account of one channel.
 *
 * The restore button used to treat HTTP 200 as proof; this is the second,
 * load-backed check that keeps "the list entry is gone" from being reported as
 * "the account is back" (#287).
 */
export function accountListedIn(
  entries: readonly { channel: { id: string }; accounts: readonly { id: string }[] }[],
  provider: string,
  accountId: string,
): boolean {
  return entries
    .find(entry => entry.channel.id === provider)
    ?.accounts.some(account => account.id === accountId) === true
}

/**
 * Whether a restored account has been verified in any channel.
 *
 * A legacy ignore record has no region, so after an un-ignore the account may
 * belong to either lane. Checking only the lane the button was pressed in turns a
 * real cross-region restore into a false credential-loss report (#335).
 */
export function accountListedInAnyRegion(
  entries: readonly { channel: { id: string }; accounts: readonly { id: string }[] }[],
  accountId: string,
): boolean {
  return entries.some(entry => entry.accounts.some(account => account.id === accountId))
}

/**
 * Whether a balance refresh should follow a check-in status refresh.
 *
 * The status read owns the generation it began. If it was invalidated before
 * returning, its balance refresh must not be started: doing so advances the
 * generation again and discards the newer valid request (#335).
 */
export function shouldRefreshBalanceAfterCheckin(
  statusFresh: boolean,
  statusToken: number,
  currentToken: number,
): boolean {
  return statusFresh && statusToken === currentToken
}

/**
 * The refresh sequence used after a successful single-account check-in.
 *
 * One generation is shared by the badge read and the balance read, so an expired
 * status read ends the chain and does not advance the balance generation.
 */
export async function runCheckinRefreshChain(options: {
  provider: string
  sequencer: RefreshSequencer
  refreshCreditStatuses: (provider: string, token?: number) => Promise<boolean>
  refreshBalances: (
    provider: string,
    force: boolean,
    quiet?: boolean,
    seq?: number,
    token?: number,
  ) => Promise<void>
  token?: number
}): Promise<void> {
  const token = options.token ?? options.sequencer.begin(options.provider)
  const statusFresh = await options.refreshCreditStatuses(options.provider, token)
  if (!shouldRefreshBalanceAfterCheckin(statusFresh, token, options.sequencer.current(options.provider))) return
  await options.refreshBalances(options.provider, true, false, undefined, token)
}

/**
 * Record the refresh generations that a full load read for each channel.
 *
 * The values are read before the slow balance and fact sweeps, so a later
 * partial refresh can advance them while this load is still in flight.
 */
export function generationSnapshotOf(
  entries: readonly { channel: { id: string } }[],
  sequencer: RefreshSequencer,
): Record<string, number> {
  return Object.fromEntries(entries.map(entry => [entry.channel.id, sequencer.current(entry.channel.id)]))
}

/**
 * Whether a full-load answer is still allowed to overwrite one channel.
 *
 * A channel whose generation has advanced since the load started has a newer
 * partial answer in flight; its accounts and balances must be left alone while
 * channels that did not advance apply normally.
 */
export function isLoadGenerationCurrent(
  observedGenerations: Readonly<Record<string, number>> | undefined,
  provider: string,
  sequencer: RefreshSequencer,
): boolean {
  const observed = observedGenerations?.[provider]
  return observed === undefined || observed === sequencer.current(provider)
}

export interface OwnCheckinResult {
  ok: boolean
  /** Today's reward was already there; nothing new was granted. */
  already: boolean
  message: string
  credit?: number
}

async function ownCheckin(channel: string): Promise<OwnCheckinResult | undefined> {
  const route = OWN_CHECKIN_CHANNELS[channel]
  if (route === undefined) return undefined
  try {
    const response = await fetch(route, {
      method: 'POST',
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
    })
    /* 三家自有路由的字段不同：magicrew 给 gained，baizhi / astudio 给 credit + outcome。 */
    const body = await response.json() as {
      ok?: boolean
      outcome?: string
      credit?: number
      gained?: number
      message?: string
      reason?: string
      error?: string
    }
    const ok = body.ok !== false
    const credit = typeof body.credit === 'number' ? body.credit : body.gained
    const already = body.outcome === 'done' || body.outcome === 'inactive'
      || (ok && credit === undefined)
    return {
      ok,
      already,
      message: body.message ?? body.reason ?? body.error ?? (ok ? '已签到' : '签到失败'),
      ...typeof credit === 'number' ? { credit } : {},
    }
  } catch {
    return { ok: false, already: false, message: '签到失败' }
  }
}


/**
 * 走自己会话路由的渠道。
 *
 * 这五家的「登进来了没有」不走 pack 的 provider.status —— 那对它们答 unsupported，
 * 卡片于是永远显示「未登录」，即使账号已经存好了。
 *
 * 每家一个路由，字段却是同一套（signedIn / accounts / name / savedAt），
 * 所以一张表就够，不用写五份读取逻辑。
 */
const OWN_SESSION_ROUTES: Readonly<Record<string, string>> = {
  'astudio': POOL_ASTUDIO_SESSION_PATH,
  'accio': POOL_ACCIO_SESSION_PATH,
  'monkeycode': POOL_MONKEYCODE_CN_SESSION_PATH,
  'baizhi': POOL_BAIZHI_SESSION_PATH,
  'autoclaw': POOL_AUTOCLAW_CN_SESSION_PATH,
  'autoclaw-intl': POOL_AUTOCLAW_INTL_SESSION_PATH,
}

/**
 * 读一家自己渠道的会话。
 *
 * 返回 undefined 表示「这个渠道没有自己的会话路由」或者「读不到」——
 * 两种情况调用处都该退回 pack 的判断，而不是把卡片标成未登录。
 */
async function fetchOwnSession(channel: string): Promise<
  { signedIn: boolean; accounts?: readonly { id?: string; name?: string; dailyClaimed?: boolean }[] | undefined; name?: string | undefined } | undefined
> {
  const route = OWN_SESSION_ROUTES[channel]
  if (route === undefined) return undefined
  try {
    const response = await fetch(route, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
    if (!response.ok) return undefined
    const body = await response.json() as {
      signedIn?: boolean
      accounts?: readonly { id?: string; name?: string; dailyClaimed?: boolean }[]
      name?: string
      dailyClaimed?: boolean
    }
    return { signedIn: body.signedIn === true, accounts: body.accounts, name: body.name }
  } catch {
    return undefined
  }
}

/** 中栏行 / 选择器里的一行：20px 的品牌标（图标或首字母）。 */
function channelMark(entry: ChannelEntry): ReactElement {
  const icon = channelIcon(entry.channel.id)
  const initials = channelInitials(entry.channel.name)
  if (icon === undefined) {
    return <span className="ch-mark" data-letters={initials} aria-hidden="true">{initials}</span>
  }
  /* css:--icon-xxx 是「用设计稿的 CSS 变量」，不能包进 url() */
  return (
    <span
      className="ch-mark"
      aria-hidden="true"
      style={{ backgroundImage: icon.startsWith('css:') ? `var(${icon.slice(4)})` : `url("${icon}")` }}
    />
  )
}

/** 渠道行上的余额：五位以内原样，上万折成「X.X万」，保持一行放得下。 */
function compactAmount(value: number): string {
  if (!Number.isFinite(value)) return '—'
  if (Math.abs(value) >= 10_000) {
    const wan = value / 10_000
    return `${wan >= 100 ? String(Math.round(wan)) : wan.toFixed(1)}万`
  }
  return String(Math.round(value * 10) / 10)
}

/** 健康状态的中文标签。null 表示这家还没登录（而不是坏了）。 */
function healthLabel(health: ReturnType<typeof channelHealth>): string {
  if (health.tone === 'none') return '未登录'
  if (health.tone === 'err') return '已失效'
  if (health.tone === 'warn') return '部分异常'
  return '正常'
}

/** 把 `pill[data-tone]` 的三档映射到健康状态。 */
function healthToneAttr(health: ReturnType<typeof channelHealth>): 'ok' | 'warn' | 'err' | undefined {
  if (health.tone === 'none') return undefined
  return health.tone
}

/**
 * 渠道详情。
 *
 * 设计稿的右栏是「选中那一个渠道的详情」：一个标题、三格统计、它的账号、
 * 它的模型。中栏的 .ch 行负责选中。
 *
 * 之前这里把二十家渠道的卡片平铺成网格 —— 每张卡里各有一套折叠。那不是设计稿
 * 的形状：读者要连着看两家渠道，得在两张卡之间来回滚，而设计稿里切换只需点
 * 中栏一行。
 *
 * `active` 为空时（首次进入、或选中的渠道被移除）退回第一家，这样右栏
 * 永远不会是空的。
 */
export function ChannelPoolSection({ t, active, autoClaim, autoClaimBusy, onAutoClaim, autoClaimRunning, onAutoClaimRun, automation, automationJob, onRunAutomationJob, banner, laneInfo, regionCards }: {
  readonly t?: Translate | undefined
  /** 中栏选中的渠道 id；空则显示第一家。 */
  readonly active?: string | undefined
  /** 积分自动化（全局调度器）当前是否开着。 */
  readonly autoClaim?: boolean | undefined
  readonly autoClaimBusy?: boolean | undefined
  /** True while a 「立即执行」 run is in flight. */
  readonly autoClaimRunning?: boolean | undefined
  /** Run one automation pass now, instead of waiting for the scheduled hour. */
  readonly onAutoClaimRun?: (() => void) | undefined
  readonly onAutoClaim?: ((on: boolean) => void) | undefined
  /**
   * The scheduler's own status block, for the per-job rows.
   *
   * Only the WorkBuddy lanes have one; the argument is optional so the other
   * channels keep rendering the single "run everything" control they had.
   */
  readonly automation?: PoolWebAutomation | undefined
  /** The job currently starting, so exactly one row shows a spinner. */
  readonly automationJob?: { readonly job: string; readonly force: boolean } | undefined
  /**
   * Run ONE named job, or force a re-run of it.
   *
   * Separate from {@link onAutoClaimRun}: that one still means "run the whole
   * pass now" and must keep doing so.
   */
  readonly onRunAutomationJob?: ((job: PoolWebAutomationJobKind, force: boolean) => void) | undefined
  /** 外层的提示条，放进详情列 mbody 顶部（不能落在 .app 网格里）。 */
  readonly banner?: ReactNode | undefined
  /**
   * WorkBuddy 两条 lane 的实时信息：谁在用、每个账号今天签没签到。
   *
   * 这两样只存在于插件自己的 status 文档里（`accounts[].checkin.todayCheckedIn`）。
   * pack 对这两条 lane stand down，`credits.status` 没有对应行；专属管理卡读的是
   * 它，顶部「今日领取」也必须读同一份，否则会出现专属卡写「今日已签到」、
   * KPI 却写「待领 0/1」的打架。
   */
  readonly laneInfo?: ((channelId: string) => {
    readonly activeAccountId?: string | undefined
    readonly checkin: ReadonlyMap<string, boolean>
  } | undefined) | undefined
  /**
   * 外层的插件池账号卡，和 banner 一样进详情列 mbody。
   *
   * 这一页是 .app 的三列网格（rail | 渠道列表 | 详情），detail 列之外没有第四格。
   * 多出来的内容挂在 .app 层都会自己占一格，把 list 和 main 顶到第二行，
   * 而 .app 是 height:100vh + overflow:hidden —— 第二行直接被裁掉。
   */
  readonly regionCards?: ((channelId: string) => ReactNode) | undefined
}): ReactElement {
  /*
    选中哪一家。外部传了就用外部的（中栏在别的组件里时），
    没传就自己管 —— 这样这一栏可以独立渲染成「列表 + 详情」。
  */
  const [ownActive, setOwnActive] = useState<string>('')
  /*
    内嵌登录：非空时，详情列换成 `<ChannelsPage embeddedChannel=…>`。

    这一块复用登录通道页原有的那一整套状态机（浏览器登录页 / 3 步进度 /
    2 秒轮询 / 我已完成登录 / 粘贴凭据 / Marvis QQ·微信），账号池只负责
    在用户点「添加账号 / 暂未添加账号 / 重新登录」时把它挂出来。
  */
  const [loginChannelId, setLoginChannelId] = useState<string | undefined>(undefined)
  /*
    两段式删除确认：`armedDelete` 是当前上膛的 `<provider>:<accountId>`。

    原生 window.confirm 在 DSH Tauri 里会弹系统对话框并卡住整个窗口，这里
    改成同一颗按钮的第二次点击才真正删除；4 秒后、ESC、点外面、失焦、收起
    明细、切渠道都会复位。`deletingKey` 只用于「删除中…」，避免把别的刷新
    也画成删除中。
  */
  const [armedDelete, setArmedDelete] = useState<string | null>(null)
  const [deletingKey, setDeletingKey] = useState<string | null>(null)
  const armedDeleteTimer = useRef<number | undefined>(undefined)
  const clearArmedDelete = useCallback((): void => {
    if (armedDeleteTimer.current !== undefined) {
      window.clearTimeout(armedDeleteTimer.current)
      armedDeleteTimer.current = undefined
    }
    setArmedDelete(null)
  }, [])
  /*
    外部没传（或传了空串）时用自己那份。

    原来是 `active ?? ownActive` —— 但 `active` 的默认值是 `''`，
    而 `??` 只对 null/undefined 回退，空串算「有值」。于是点了中栏
    什么都不会变：chosen 永远是 `''`，右栏永远显示不了选中的那家。
  */
  // Seeded from the cross-mount snapshot: a remount paints the last good cards
  // on its very first frame, then revalidates. Only a genuinely cold start
  // begins empty — and that one says so, instead of rendering air.
  /**
   * The cards start from a STATIC roster and fill in.
   *
   * `fetchChannels()` waits on the pack, which waits on the host's plugin graph — so the
   * whole page used to show "reading scan channels…" even though the thirteen names are
   * compile-time constants. A reader who has six accounts saw an empty page and concluded the
   * plugin was broken.
   *
   * The placeholder carries the catalogue rows only: names, notes, accents and icons. Counts
   * and balances stay blank until the real answer arrives, because a number that appears and
   * then changes is worse than one that appears a moment late.
   */
  const [entries, renderEntries] = useState<readonly ChannelEntry[]>(() => {
    const snapshot = poolSnapshot?.entries
    if (snapshot !== undefined && snapshot.length > 0) return snapshot
    /* 进程里没有（刚启动 DSH）→ 用上一次存在本机的真实数据，第一帧就有账号和模型 */
    const stored = storedPoolOnce()
    if (stored !== undefined) return stored.entries
    return placeholderEntries()
  })
  const wanted = active === undefined || active === '' ? ownActive : active
  /*
    还没选过就默认第一家。
    右栏一进来就该是「某一家渠道的详情」，而不是一个标题加一片空白 ——
    读者看不出这个页面是干什么的。
  */
  /* 默认选中第一家「已登录」渠道；一家都没有时才退回名册第一家（空态仍会接管）。 */
  const firstBoundId = entries.find(entry => entry.accounts.length > 0)?.channel.id
  const chosen = wanted !== '' ? wanted : (firstBoundId ?? entries[0]?.channel.id ?? '')

  const [error, setError] = useState<string | undefined>(() => poolSnapshot?.error)
  /**
   * True until the first wave has answered once.
   *
   * The section used to render NOTHING while loading, so a cold start and a
   * broken RPC bridge looked identical: blank (#95). The bridge failing is a
   * real, common failure — `provider.status` answers `ok: false`, the map comes
   * back empty, `scanProviders` is empty and the old code returned `<></>` with
   * `error === undefined`. Silence was indistinguishable from "no accounts".
   */
  const [loading, setLoading] = useState<boolean>(() => poolSnapshot === undefined && storedPoolOnce() === undefined)
  /** 后台正在重读（第一帧画的是缓存）—— 中栏标题旁边转一个小圈，告诉读者数字马上会更新。 */
  const [refreshing, setRefreshing] = useState(false)
  /** 第一次真实读取完成后才开始写快照，避免把占位数据写回本机。 */
  const persistReady = useRef(false)
  /** pack 冷启动时自动重读的次数（见 load 里的合并规则）。 */
  const coldRetries = useRef(0)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [localAutoSwitch, setLocalAutoSwitch] = useState<{
    disabled: readonly PoolWebAutomationJobKind[]
    skipRevive: boolean
  } | undefined>(undefined)
  const [autoSwitchBusy, setAutoSwitchBusy] = useState(false)
  const serverAutoDisabledKey = (automation?.disabledTasks ?? []).join(',')
  useEffect(() => {
    setLocalAutoSwitch(undefined)
  }, [serverAutoDisabledKey, automation?.skipReviveBenched])
  const effectiveAutoDisabled: readonly PoolWebAutomationJobKind[] =
    localAutoSwitch?.disabled ?? (automation?.disabledTasks ?? [])
  const effectiveSkipRevive = localAutoSwitch?.skipRevive ?? (automation?.skipReviveBenched === true)
  /** `undefined` when idle; otherwise how far the global claim has got. */
  const [claimAllProgress, setClaimAllProgress] = useState<{ done: number; total: number } | undefined>(undefined)
  /** Guards against a second press landing before React disables the button. */
  const claimAllRunning = useRef(false)
  /** accountId → true while that account's own 签到 request is in flight. */
  const [checkinBusy, setCheckinBusy] = useState<ReadonlySet<string>>(new Set())
  /**
   * accountId → the reason its last 签到 failed.
   *
   * Kept per row on purpose: the page-wide notice disappears on the next
   * action, and "未签" alone cannot tell "还没有人点过" from "点了，上游拒绝".
   */
  const [checkinFailed, setCheckinFailed] = useState<ReadonlyMap<string, string>>(new Map())
  /**
   * 本次页面会话里，上游已经明确回答「签到成功 / 今天已签到」的账号。
   *
   * `credits.status` 才是刷新后的权威，但它是一次网络回读，可能失败或还没返回；
   * 在那之前整行会继续写「今日未签」，让刚点过签到的人以为没生效。这里的标记
   * 只由 pack 的 per-account outcome 写入（claimed / already-claimed），是上游
   * 的明确答复，所以它可以直接参与卡片与 N/M 的显示；status 回来后会覆盖同一事实。
   */
  const [checkinConfirmed, setCheckinConfirmed] = useState<ReadonlyMap<string, string>>(new Map())
  /** provider → the open list, or `undefined` for a card with both folded. */
  const [folds, setFolds] = useState<ReadonlyMap<string, Fold | undefined>>(new Map())
  /** provider → the set of model ids the user has ticked. */
  const [enabled, setEnabled] = useState<ReadonlyMap<string, ReadonlySet<string>>>(new Map())
  /** provider → true while one of its actions is in flight. */
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  /** Channels whose model catalogue is being re-read. */
  const [catalogBusy, setCatalogBusy] = useState<ReadonlySet<string>>(new Set())
  /**
   * 信息中心的前台/后台开关（Phase 2）。
   *
   * 前台只读：健康状态、余额、今日领取、已开模型、账号明细。管理项默认收起，
   * 分别挂在三颗入口后面：
   *   manageOpen    ⚙ 管理 —— 渠道介绍 / 账号使用方式 / 积分自动化
   *   actionsOpen   ⋯ 操作 —— 刷新余额 / 一键全部领取 / 添加账号
   *   addOpen       + 添加渠道 —— 未登录渠道的选择器
   *   模型区的筛选、菜单、设置弹窗在 `ModelArea` 自己手里（2026-12-29 起没有
   *   「编辑模型」二态）。
   */
  const [manageOpen, setManageOpen] = useState(false)
  /** 资产卡展开到账号级；切渠道时收起。 */
  const [creditsOpen, setCreditsOpen] = useState(false)
  const [actionsOpen, setActionsOpen] = useState(false)
  /**
   * 操作菜单的展开方向。
   *
   * 中窄档 `.mhead` 换行后，按钮会被挤到左半区；菜单固定 right:0 会向左
   * 越出 `.app` 左边界。打开时量一次按钮右边缘到 `.app` 左边缘的距离，
   * 小于 200px 就改成左对齐，其余保持右对齐。
   */
  const [actionsAlign, setActionsAlign] = useState<'left' | 'right'>('right')
  const actionsButtonRef = useRef<HTMLButtonElement | null>(null)
  /** 单号操作菜单：同一时间只开一张卡的菜单。 */
  const [accountMenuKey, setAccountMenuKey] = useState<string | null>(null)
  /**
   * 正在恢复的「已移出」账号 id。
   *
   * 只禁用它自己那一行：一池里可能同时想恢复两个，串行点击不该互相挡住。
   */
  const [restoringIgnoredId, setRestoringIgnoredId] = useState<string | undefined>(undefined)
  /** 同一时间只跑一条恢复；状态更新到下一帧前，连点也不能发第二个请求。 */
  const restoreRunning = useRef(false)
  /**
   * 「彻底删除」的两段式状态（与账号卡的删除同一套约定）。
   *
   * `armedPurgeId` 是当前上膛的那一条：第一下只上膛，第二下才真的删；4 秒后、
   * 或点了另一条，就复位。状态放在这里而不是 `IgnoredAccountsPanel` 里，是因为
   * 那个组件被当作纯函数调用（`tests/lane-ignored-restore-287`），不能持有 hook。
   */
  const [armedPurgeId, setArmedPurgeId] = useState<string | null>(null)
  const [purgingIgnoredId, setPurgingIgnoredId] = useState<string | undefined>(undefined)
  const armedPurgeTimer = useRef<number | undefined>(undefined)
  const purgeRunning = useRef(false)
  const [accountMenuAlign, setAccountMenuAlign] = useState<'left' | 'right'>('right')
  const [addOpen, setAddOpen] = useState(false)
  const [addQuery, setAddQuery] = useState('')
  /** provider → what the reader typed into that card's model search box. */
  const [queries, setQueries] = useState<ReadonlyMap<string, string>>(new Map())
  const entriesRef = useRef(entries)
  // A status read and a full load can finish in the same React batch. Keep a
  // single synchronous view for the next merge, the load caller and a remount.
  // Only advance a snapshot that still belongs to this view (#102, #335).
  const setEntries = useCallback((
    update: readonly ChannelEntry[] | ((previous: readonly ChannelEntry[]) => readonly ChannelEntry[]),
  ): void => {
    const previous = entriesRef.current
    const current = typeof update === 'function' ? update(previous) : update
    entriesRef.current = current
    if (poolSnapshot?.entries === previous) poolSnapshot = { ...poolSnapshot, entries: current }
    renderEntries(current)
  }, [])
  /**
   * 上一次渲染时每个账号的 `credentialDead` 快照。
   *
   * 签到失败红字（`checkinFailed`）只在两种正向证据下清除：账号今天已签，或
   * 它的凭据从「已失效」恢复为可用（`credentialDead` true → false）。快照就是
   * 用来发现这个边沿的 —— 不能直接按 `!credentialDead` 清，否则健康账号一次
   * 普通签到（真实 HTTP 500 / 网络报错）会在下一帧被抹掉。
   */
  const prevCredentialDeadRef = useRef<ReadonlyMap<string, boolean>>(new Map())
  useEffect(() => {
    const isDead = new Map<string, boolean>()
    for (const entry of entries) {
      for (const account of entry.accounts ?? []) {
        isDead.set(account.id, (account as { credentialDead?: boolean }).credentialDead === true)
      }
    }
    const today = localDateKey()
    const confirmedToday = new Set<string>()
    for (const [id, day] of checkinConfirmed) {
      if (day === today) confirmedToday.add(id)
    }
    const wasDead = prevCredentialDeadRef.current
    prevCredentialDeadRef.current = isDead
    setCheckinFailed(previous => pruneCheckinFailures({ failed: previous, wasDead, isDead, confirmedToday }))
  }, [entries, checkinConfirmed])
  const mountedRef = useRef(true)
  /**
   * Which load is current.
   *
   * Two things make a stale answer arrive late: the retry ladder re-runs the
   * whole chain, and a remount starts a new chain while the old request is
   * still in flight. Stamping each run is what keeps an older wave-2 result
   * from painting over a newer wave-1 one.
   */
  const loadSeq = useRef(0)
  /**
   * Per-channel generations for refresh answers (#326). `loadSeq` still guards
   * the whole page load; this separately guards every partial refresh, because
   * two refreshes of one channel can overlap without a load in flight.
   */
  const refreshSeq = useRef<RefreshSequencer>(createRefreshSequencer())
  /** Only an actual balance read can finish a pending indicator. Lanes use status alone. */
  const balanceReads = useRef(new Map<string, number>())
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  /**
   * 换渠道就回到「前台状态视图」：管理面板 / 操作菜单都收起。
   *
   * 这是信息中心的第一条纪律 —— 切到另一家时，读者首先要看的是它的状态，
   * 不是上一条渠道留下的半开抽屉。模型区的浮动菜单与弹窗由 `ModelArea`
   * 自己按渠道挂载，切渠道即随组件重建。
   */
  useEffect(() => {
    setManageOpen(false)
    setCreditsOpen(false)
    setActionsOpen(false)
    setAccountMenuKey(null)
    clearArmedDelete()
  }, [chosen, clearArmedDelete])
  /**
   * ⋯ 操作菜单与 + 添加渠道：ESC 关闭；点菜单外面关闭。
   *
   * 选择器的遮罩自己处理点击关闭，这里只管操作菜单。
   */
  useEffect(() => {
    if (!actionsOpen && !addOpen) return undefined
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      setActionsOpen(false)
      setAddOpen(false)
    }
    const onDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (target instanceof Element && target.closest('.ic-actions') !== null) return
      setActionsOpen(false)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onDown)
    }
  }, [actionsOpen, addOpen])
  /**
   * 打开 `[⋯ 操作]` 前量一次可用空间。
   *
   * 不是按窗口宽度猜：`.mhead` 在设置弹窗里可能只有 500px，且标题换行后
   * 按钮会落到左侧。以 `.app` 自身为容器量，才能与真实裁切边界一致。
   */
  const toggleActions = (): void => {
    if (actionsOpen) {
      setActionsOpen(false)
      return
    }
    const button = actionsButtonRef.current
    const app = button === null ? null : button.closest('.app')
    if (button !== null && app !== null) {
      const buttonBox = button.getBoundingClientRect()
      const appBox = app.getBoundingClientRect()
      setActionsAlign(buttonBox.right - appBox.left < 200 ? 'left' : 'right')
    }
    setActionsOpen(true)
  }
  /**
   * 单号菜单：点同一张卡关掉；点另一张卡先复位删除武装态再开新卡。
   * 菜单本身用 `data-align` 选左右展开，避免窄屏裁切。
   */
  const toggleAccountMenu = (event: ReactMouseEvent<HTMLButtonElement>, key: string): void => {
    if (accountMenuKey === key) {
      setAccountMenuKey(null)
      clearArmedDelete()
      return
    }
    const button = event.currentTarget
    const app = button.closest('.app')
    if (app !== null) {
      const buttonBox = button.getBoundingClientRect()
      const appBox = app.getBoundingClientRect()
      setAccountMenuAlign(buttonBox.right - appBox.left < 200 ? 'left' : 'right')
    }
    clearArmedDelete()
    setAccountMenuKey(key)
  }
  useEffect(() => {
    if (accountMenuKey === null) return undefined
    const close = (): void => {
      setAccountMenuKey(null)
      clearArmedDelete()
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close()
    }
    const onDown = (event: globalThis.MouseEvent): void => {
      const target = event.target as Element | null
      if (target?.closest('.ic-acct-menu-wrap') !== null && target !== null) return
      close()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('blur', close)
    }
  }, [accountMenuKey, clearArmedDelete])
  /** 换渠道就退出登录流程：登录面板只服务于「刚点的这一家」。 */
  useEffect(() => {
    if (loginChannelId !== undefined && loginChannelId !== chosen) setLoginChannelId(undefined)
  }, [chosen, loginChannelId])
  /** 内嵌登录也是详情列子视图：一开就退出管理态，两个子视图不叠加。 */
  useEffect(() => {
    if (loginChannelId !== undefined) setManageOpen(false)
  }, [loginChannelId])
  /** 卸载时别把定时器留下。 */
  useEffect(() => () => {
    if (armedDeleteTimer.current !== undefined) window.clearTimeout(armedDeleteTimer.current)
  }, [])
  /**
   * 待确认态的安全复位：4 秒由点击处安排；这里管 ESC、点按钮外、窗口失焦。
   * mousedown 用捕获阶段，且忽略「同一颗按钮」——否则第二次点击会被自己清掉。
   */
  useEffect(() => {
    if (armedDelete === null) return undefined
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') clearArmedDelete()
    }
    const onDown = (event: MouseEvent): void => {
      const target = event.target as Element | null
      const hit = target?.closest('[data-delete-key]')
      if (hit !== null && hit !== undefined && hit.getAttribute('data-delete-key') === armedDelete) return
      clearArmedDelete()
    }
    const onBlur = (): void => { clearArmedDelete() }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [armedDelete, clearArmedDelete])

  /**
   * 每个渠道自己的「账号使用方式」，读写 channels/usage 路由。
   *
   * 之前这里是一个只存在内存里的草稿（点了按钮会变色，但后端从来没收到），
   * 而且那个 useState 写在提前 return 之后 —— 违反 hook 顺序规则。
   * 现在挪到所有 return 之前，并真的写进后端。没单独设过的渠道跟随全局。
   */
  const [usage, setUsage] = useState<ChannelUsageState | undefined>(undefined)
  /** Marvis 每个账号自己的 token 用量（marvis.html 的 .quota）。 */
  const [marvisQuotas, setMarvisQuotas] = useState<readonly MarvisQuota[] | undefined>(
    () => marvisQuotaSnapshot ?? storedPoolOnce()?.marvis)
  /** Marvis 的首行改写设置；`undefined` = 还没读到，卡片不画控件。 */
  const [marvisFirstLine, setMarvisFirstLine] = useState<MarvisFirstLineSettings | undefined>(undefined)
  /** Marvis 本地签名组件的状态；`undefined` = 还没读到。 */
  const [marvisNative, setMarvisNative] = useState<MarvisNativeState | undefined>(undefined)
  const [marvisNativeChecking, setMarvisNativeChecking] = useState(false)
  /** Marvis 各槽位最近观察到的实际 servedModel（只读汇总，来自 session 路由）。 */
  const [marvisServedModels, setMarvisServedModels] = useState<Readonly<Record<string, PoolWebMarvisServedModel>> | undefined>(undefined)
  const [usageBusy, setUsageBusy] = useState(false)
  /** pack 的全局自动签到开关（读 usage.autoCheckin）；undefined = 尚未读到，绝不抢报「关」。 */
  const [packAutoClaimEnabled, setPackAutoClaimEnabled] = useState<boolean | undefined>(undefined)
  const [packAutoClaimBusy, setPackAutoClaimBusy] = useState(false)
  useEffect(() => {
    if (!usesPackAutoCheckin(chosen)) return undefined
    let live = true
    void callPack('usage.autoCheckin', {}).then(envelope => {
      if (!live) return
      const state = autoCheckinFrom(envelope)
      if (envelope.ok === true && state !== undefined) setPackAutoClaimEnabled(state.enabled)
    }).catch(() => undefined)
    return () => { live = false }
  }, [chosen])
  useEffect(() => {
    let live = true
    void (async () => {
      try {
        const response = await fetch(POOL_CHANNEL_USAGE_PATH, { credentials: 'same-origin' })
        const body = await response.json().catch(() => undefined) as ChannelUsageState | undefined
        if (live && body !== undefined) setUsage(body)
      } catch {
        // 读不到就按「优先」画；下一次写入会带回真实状态
      }
    })()
    return () => { live = false }
  }, [])
  const modeOf = (provider: string): PoolDistribution => {
    const picked = usage?.channels?.[provider] ?? usage?.pool ?? 'priority'
    return MODE_ORDER.find(option => option === picked) ?? 'priority'
  }
  const modeIsOwn = (provider: string): boolean => usage?.channels?.[provider] !== undefined
  const setChannelMode = async (provider: string, next: PoolDistribution): Promise<void> => {
    setUsageBusy(true)
    try {
      const response = await fetch(POOL_CHANNEL_USAGE_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel: provider, strategy: next }),
      })
      const body = await response.json().catch(() => undefined) as (ChannelUsageState & { error?: string }) | undefined
      if (!response.ok) throw new Error(body?.error ?? `HTTP ${String(response.status)}`)
      if (mountedRef.current && body !== undefined) setUsage(body)
    } catch (cause: unknown) {
      if (mountedRef.current) setNotice(`账号使用方式没保存上：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      if (mountedRef.current) setUsageBusy(false)
    }
  }

  const markBusy = (provider: string, on: boolean): void => {
    setBusy(previous => {
      const next = new Set(previous)
      if (on) next.add(provider)
      else next.delete(provider)
      return next
    })
  }

  /**
   * Re-read one channel's model catalogue.
   *
   * Each adapter caches its catalogue for the life of the process, so a vendor that renames a
   * model — or changes its multiplier, which is part of the NAME — only reached the card after
   * a restart. The host exposes a refresh for exactly that; this is its button.
   */
  const refreshChannelModels = async (provider: string): Promise<void> => {
    setCatalogBusy(previous => new Set(previous).add(provider))
    try {
      await fetch(POOL_CATALOG_REFRESH_PATH, {
        method: 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      invalidatePoolSnapshot()
      await load()
      setNotice(`${provider} 的模型列表已重新读取`)
    } catch (cause: unknown) {
      setNotice(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setCatalogBusy(previous => {
        const next = new Set(previous)
        next.delete(provider)
        return next
      })
    }
  }

  const load = async (): Promise<readonly ChannelEntry[] | undefined> => {
    loadSeq.current += 1
    const seq = loadSeq.current
    /*
     * A full load is the strongest invalidation: every partial refresh already
     * in flight belongs to the page we are about to replace (#326). Registered
     * channels are included even if they have not painted yet, so a refresh for
     * a provider that is absent from `entries` is invalidated too.
     */
    refreshSeq.current.invalidateAll(new Set([
      ...entriesRef.current.map(entry => entry.channel.id),
      ...REGISTERED_CHANNELS.map(channel => channel.id),
    ]))
    setRefreshing(true)
    /*
     * A full load is not one request: balances and facts arrive later. Record
     * every channel's refresh generation now, so a newer partial refresh during
     * the sweep can keep its own accounts and balances instead of being rolled
     * back by this load's older answer (#335).
     */
    const observedGenerations = generationSnapshotOf(entriesRef.current, refreshSeq.current)
    try {
      /*
        第一波四个请求并行发：渠道名册、各家账号数、豆包会话、Marvis 会话互不依赖。
        原来是一个等一个，冷启动时四段等待叠在一起。各家账号数用编译期名册的 id 去问
        （和后端名册是同一份常量），不用先等名册回来。
      */
      const rosterIds = REGISTERED_CHANNELS
        .filter(channel => !REGION_OWNED_CHANNELS.has(channel.id))
        .map(channel => channel.id)
      const [channelsRaw, firstStatus, doubaoAccount, marvisSession, marvisFirstLineOptions, marvisNativeState] = await Promise.all([
        fetchChannels(),
        cachedProviderStatus(rosterIds),
        readDoubaoAccount(),
        readMarvisSession(),
        readMarvisFirstLine(),
        readMarvisNative(),
      ])
      if (mountedRef.current) setMarvisFirstLine(marvisFirstLineOptions)
      if (mountedRef.current) setMarvisNative(marvisNativeState)
      if (mountedRef.current) setMarvisServedModels(marvisSession?.servedModel)
      const channels = channelsRaw.filter(channel => !REGION_OWNED_CHANNELS.has(channel.id))
      // `account.list` filters by provider on its very first line
      // (pool.listAccounts), so an empty payload matches nothing and answers
      // "no accounts" for a channel that has three. The cheap way to learn
      // *which* providers hold accounts is one `provider.status` round trip:
      // it counts every named provider in a single answer, so the pool pays
      // two extra calls only for channels that actually have an account.
      //
      // CACHED, because it is the single most expensive call on this page: the
      // pack walks every named provider's account pool to count them, so one
      // request is the sum of thirteen. Opening this section again a minute later
      // pays that cost again for numbers that cannot have moved — which is why it
      // "loads slowly every time" while the login page (static metadata, no
      // counting) appears instantly.
      /* 后端名册里多出编译期名册没有的渠道（新版后端 + 旧版前端缓存）时，再问一次全集 */
      const extra = channels.some(channel => !rosterIds.includes(channel.id))
      const statusAnswer = extra
        ? await cachedProviderStatus(channels.map(channel => channel.id))
        : firstStatus
      const statuses = providerStatusesFrom(statusAnswer)
      /**
       * Doubao is added to the scan list by hand.
       *
       * `provider.status` counts accounts by walking the PACK's pools, and Doubao has no pack
       * adapter — so its count is always zero, and a filter keyed on that count drops the
       * channel before anything can be drawn. A signed-in Doubao session would then exist,
       * work, and appear nowhere on this page.
       */
      /* doubaoAccount / marvisSession 已在上面并行读好。Marvis 同理：pack 不认识它，账号只在插件自己的 session 路由里 */
      /**
       * Which channels this pass reads accounts and models for.
       *
       * Pool-owned lanes are always included, no matter what the pack status says:
       * `buddy` / `workbuddy` are served by this plugin and stand the pack down at
       * mount, so the pack reports zero accounts for them. Their accounts and models
       * come from this plugin own routes instead.
       */
      const scanProviders = channels
        .map(channel => channel.id)
        .filter(id => (statuses.get(id)?.accountsTotal ?? 0) > 0
          || (id === 'doubao' && doubaoAccount !== undefined)
          || (id === 'marvis' && (marvisSession?.accounts.length ?? 0) > 0)
          || laneRegionOf(id) !== undefined)
      // Facts are fetched AFTER the model lists below, not before: the host's
      // own listing is gated per provider, and a gated channel answers "no
      // models" even while its card shows nine. The ids this page just rendered
      // are the authoritative set, so they are handed back to the host as a
      // hint — see `PoolWebChannelModelsRequest.ids`.
      const perProvider = await Promise.all(scanProviders.map(async provider => {
        const wantBalances = channels.find(channel => channel.id === provider)?.credits !== undefined
        // WAVE 1: only what the CARD itself needs, and all of it answered from
        // memory by the pack. `account.list` and `model.list` cost milliseconds;
        // `credits.balances` is the one call that goes to the network and it is
        // deliberately NOT awaited here. Joining all four behind a single
        // `Promise.all` — as the old code did — meant the channel name,
        // "connected", "1/1 accounts", "5/11 models" and every button waited on
        // the slowest余额 query, for facts that had been known for milliseconds
        // (#102). Wave 2 below fills the credits in.
        //
        // The calls are independent: a channel whose catalogue cannot be
        // listed still has accounts worth showing, so one failure must not
        // blank the other half of the card.
        /**
         * Doubao answers from THIS plugin's routes, not from the pack.
         *
         * `account.list` and `model.list` are pack RPCs, and the pack has no Doubao adapter —
         * both answer "unknown provider". Calling them anyway would draw a card reading
         * "0 accounts, 0 models" for a lane that has one session and six models, and the
         * empty numbers would look like a failed sign-in.
         */
        const accountsPromise = laneRegionOf(provider) !== undefined
          ? readLaneAccounts(laneRegionOf(provider)!)
          : provider === 'doubao'
            ? Promise.resolve({ ok: true, value: { accounts: doubaoAccount === undefined ? [] : [doubaoAccount] } } as ChannelRpcEnvelope)
            : provider === 'marvis'
              ? Promise.resolve({ ok: true, value: { accounts: marvisSession?.accounts ?? [] } } as ChannelRpcEnvelope)
              : callPack('account.list', { provider })
        const modelsPromise = provider === 'doubao'
          ? readDoubaoModels().then(models => ({ ok: true, value: { models } } as ChannelRpcEnvelope))
          : provider === 'marvis'
            ? Promise.resolve({ ok: true, value: { models: marvisSession?.models ?? [] } } as ChannelRpcEnvelope)
            : laneRegionOf(provider) === undefined
              ? callPack('model.list', { provider })
              : readLaneModels(laneRegionOf(provider)!)
        // `callPack` answers an `ok: false` envelope as a value rather than a
        // rejection, so the catch arms only cover the transport itself.
        const [accounts, models] = await Promise.all([
          accountsPromise.catch(() => refused('account.list failed')),
          modelsPromise.catch(() => refused('model.list failed')),
        ])
        /*
         * Today's check-in badge, which the "今日已领 N/M" line has always
         * rendered from a list nothing filled: `entry.statuses` was hard-coded
         * to `[]` in every branch, and `creditStatusesFrom` was imported but
         * never called. The number therefore read 0/M forever, even for a lane
         * that had just checked in (found 2026-12-05).
         *
         * `credits.status` is the pack method that answers it: one row per
         * account with the upstream's `todayCheckedIn` / `todayCredit`. It costs
         * an upstream round trip per account, so it is only asked of providers
         * whose catalogue declares `credits.status` (buddy/codearts do).
         */
        /*
         * `claim` 也算：宿主返回的渠道文档可能比名册旧（只声明了 claim），
         * 只认 status 会让 TRAE 的签到状态永远不被询问 —— 上游签到了，页面
         * 还停在“今日未签 0/N”。
         */
        const wantStatus = supportsCreditStatus(
          channels.find(channel => channel.id === provider)
          ?? REGISTERED_CHANNELS.find(channel => channel.id === provider),
        )
        // lane 的签到行由下面的 laneCheckin 从同一份 status 文档带出；不要为它们
        // 调 pack credits.status —— pack 按自己的账号 id 作答，对本池没有一行能用。
        const statuses = laneRegionOf(provider) !== undefined || provider === 'doubao' || provider === 'marvis' || !wantStatus
          ? []
          : creditStatusesFrom(await callPack('credits.status', { provider }).catch(() => refused('credits.status failed')))
        // `model.list` answers with a FLAT array for the one provider it was
        // asked about (`{models: [...]}`), not a provider→rows map, so it is
        // read with modelsFrom — reading it as a map found no key for this
        // provider and rendered an empty list under a plausible "no models
        // published" line.
        const modelRows = modelsFrom(models.ok === true ? models.value : undefined)
        const modelEmptyBecauseRefused = modelRows.length === 0 && models.ok !== true
        // 两条 WorkBuddy lane 的签到状态从 lane 自己的 status 文档来；pack 对它们 stand down，
        // credits.status 没有对应行，不接回去「今日已领」就永远是 0/N。
        const laneCheckin: readonly ChannelCreditStatus[] = laneRegionOf(provider) !== undefined && accounts.ok === true
          ? (accounts.value as { checkin?: readonly ChannelCreditStatus[] }).checkin ?? []
          : []
        // 同一份 status 文档里的「已移出」清单：lane 才有，pack 渠道没有。
        const laneIgnored: readonly PoolWebIgnoredAccount[] = laneRegionOf(provider) !== undefined && accounts.ok === true
          ? (accounts.value as { ignored?: readonly PoolWebIgnoredAccount[] }).ignored ?? []
          : []
        // 同一份文档里的「读不出来的凭据文件」：账号数少了一个时，这是唯一的解释。
        const laneSkipped: readonly PoolWebSkippedFile[] = laneRegionOf(provider) !== undefined && accounts.ok === true
          ? (accounts.value as { skippedFiles?: readonly PoolWebSkippedFile[] }).skippedFiles ?? []
          : []
        return [
          provider,
          {
            accounts: dedupeAccounts(accountsFrom(accounts)),
            ignored: laneIgnored,
            skippedFiles: laneSkipped,
            // Sorted at read time so the order survives every re-load: the pack
            // returns each vendor's own chronology, which is not the order a
            // reader answers "which one do I pick?" in.
            models: sortChannelModels(modelRows),
            missingSelectedIds: laneRegionOf(provider) !== undefined && models.ok === true
              ? (models.value as { missingSelectedIds?: readonly string[] } | undefined)?.missingSelectedIds
              : undefined,
            facts: new Map<string, PoolWebChannelModel>(),
            // Filled by wave 2. `balancePending` is what makes the renderer
            // print "…" instead of "—" while it waits — that branch already
            // existed in the render, but the writer hard-coded `false`, so it
            // was unreachable dead code and the wait was invisible.
            balances: [] as readonly ChannelBalance[],
            statuses: laneCheckin,
            balancePending: wantBalances,
            balanceError: undefined,
            modelError: modelEmptyBecauseRefused
              ? (models.error?.message ?? 'model.list refused')
              : undefined,
          },
        ] as const
      }))
      const byProvider = new Map(perProvider)
      /*
        全部渠道都保留，不只是「有账号」的那些。

        原来这里 filter 了 byProvider —— 只有拿到账号的渠道才进 next。
        结果：一个账号都没登录时 next = []，中栏被清空成一片空白，
        连「未登录」的二十家都不显示，而设计稿的中栏始终是完整名册
        分两组。读者第一次进来根本看不到自己能登什么。

        byProvider 缺的渠道仍然要出现，只是 accounts 为空 —— 渲染层
        会把它归到「未登录」组。
      */
      const EMPTY_ENTRY = {
        accounts: [] as readonly ChannelAccount[],
        models: [] as readonly PoolWebChannelModel[],
        ignored: [] as readonly PoolWebIgnoredAccount[],
        skippedFiles: [] as readonly PoolWebSkippedFile[],
        facts: new Map<string, PoolWebChannelModel>(),
        balances: [] as readonly ChannelBalance[],
        statuses: [] as readonly ChannelCreditStatus[],
        balancePending: false,
        balanceError: undefined as string | undefined,
        modelError: undefined as string | undefined,
        missingSelectedIds: undefined as readonly string[] | undefined,
      }
      /*
        名册是编译期常量，后端没答也照样列出来。

        `channels` 来自 /dsh-xdpool/channels —— 首装、或 pack 还没
        装上时它是空的。那时中栏就是一片空白：读者看不到自己能登什么，
        只看到一个 retry。而二十家的名字本来就是代码里的常量，
        没有理由等后端。

        后端答了就用它的（可能带新的备注/端点），没答就用名册。
      */
      const roster: readonly PoolWebChannel[] = channels.length > 0
        ? channels
        : REGISTERED_CHANNELS
            .filter(channel => !REGION_OWNED_CHANNELS.has(channel.id))
            .map(channel => ({
              ...channel,
              loginKind: channel.login,
              ownedByPool: channel.ownedByPool === true,
            }) as PoolWebChannel)
      /*
        和屏幕上已有的数据合并，而不是整份替换。

        第一帧画的是本机缓存（上一次的账号、模型、余额）。第一波读取里余额还没回来
        （第二波才读），冷启动时 pack 也常常还没装好：model.list 答「拒绝」、
        provider.status 把每家都数成 0。原来直接用这份答案整个替换，于是缓存里的
        余额、模型、甚至账号一进来就被抹成「—」，读者看到的还是一排杠在加载。

        规则：
          - 余额 / 签到状态：第一波一律沿用屏幕上的，第二波真读到了再换；
          - 模型：这次读失败（或 pack 冷启动）就沿用上一次的，读成功就用新的；
          - 账号：pack 冷启动（全部数成 0 但上一次明明有号）时沿用上一次，
            并在 2 秒后重读，最多 5 次；之后仍是 0 才算真没有。
          - 名册占位行（id 以 cached- 开头）不算数据，不沿用。
      */
      const previousById = new Map(entriesRef.current.map(entry => [entry.channel.id, entry]))
      const realAccounts = (entry: ChannelEntry | undefined): readonly ChannelAccount[] =>
        (entry?.accounts ?? []).filter(account => !account.id.startsWith('cached-'))
      const realModels = (entry: ChannelEntry | undefined): readonly ChannelModel[] =>
        (entry?.models ?? []).filter(model => !model.id.startsWith('cached-'))
      const packCounted = [...statuses.values()].reduce((sum, row) => sum + (row.accountsTotal ?? 0), 0)
      const hadPackAccounts = entriesRef.current.some(entry =>
        entry.channel.id !== 'doubao' && entry.channel.id !== 'marvis' && realAccounts(entry).length > 0)
      const packCold = hadPackAccounts && (!statusAnswer.ok || packCounted === 0)
      if (packCold) {
        // 冷启动那次的 0 被缓存 30 秒的话，重读也只会拿到同一个 0
        providerStatusCache = undefined
        if (coldRetries.current < 5) {
          coldRetries.current += 1
          window.setTimeout(() => { if (mountedRef.current) void load() }, 2_000)
        }
      } else {
        coldRetries.current = 0
      }
      const next = roster
        .map((channel): ChannelEntry => {
          const fresh = byProvider.get(channel.id)
          const previous = previousById.get(channel.id)
          const status = statuses.get(channel.id) ?? previous?.status
          if (fresh === undefined) {
            if (packCold && previous !== undefined && realAccounts(previous).length > 0) {
              return { ...previous, channel, balancePending: false, status }
            }
            return { channel, ...EMPTY_ENTRY, status } as ChannelEntry
          }
          const keepModels = fresh.models.length === 0
            && (fresh.modelError !== undefined || packCold)
            && realModels(previous).length > 0
          return {
            channel,
            ...fresh,
            models: keepModels ? realModels(previous) : fresh.models,
            modelError: keepModels ? undefined : fresh.modelError,
            missingSelectedIds: keepModels ? previous?.missingSelectedIds : fresh.missingSelectedIds,
            facts: previous !== undefined && previous.facts.size > 0 ? previous.facts : fresh.facts,
            balances: previous?.balances ?? fresh.balances,
            /*
             * 以前这里是 `previous?.statuses ?? fresh.statuses`：上一轮的数组哪怕
             * 是空数组（不是 null）也会赢，于是每次重载都把刚读到的签到状态丢掉，
             * 只剩后台那一轮去补。合并后：新读到的真值优先，读不到的行保留旧答案。
             */
            statuses: mergeCreditStatuses(previous?.statuses ?? [], fresh.statuses),
            status,
          }
        })
      // Wave 1 lands here. The store is written FIRST and unconditionally: this
      // answer is correct whether or not the component is still mounted, and a
      // result discarded because the reader happened to switch tabs mid-flight
      // is a result that has to be fetched again (#102).
      if (loadSeq.current !== seq) return undefined
      // Keep the entire credit reading together. A stale wave cannot restore
      // an old badge or leave a spinner for a balance read we are skipping.
      const generationGuarded = next.map(entry => {
        const provider = entry.channel.id
        const latest = previousById.get(provider)
        if (latest === undefined || isLoadGenerationCurrent(observedGenerations, provider, refreshSeq.current)) return entry
        return {
          ...entry,
          accounts: latest.accounts,
          balances: latest.balances,
          statuses: latest.statuses,
          balancePending: latest.balancePending && balanceReads.current.get(provider) === refreshSeq.current.current(provider),
          balanceError: latest.balanceError,
        }
      })
      poolSnapshot = { entries: generationGuarded, error: undefined }
      // Remember the counts so the NEXT LAUNCH paints them on its first frame. Only counts
      // travel — the accounts themselves are re-read, because a cached credential is worse
      // than a stale number.
      writeStoredCounts(generationGuarded)
      if (!mountedRef.current) return undefined

      // The fact sweep (`/channels/models`, which resolves every model against
      // the host's adapters) measured 16.5 seconds on a cold host, so the cards
      // land first and the facts merge in when they arrive.
      persistReady.current = true
      setEntries(generationGuarded)
      setError(undefined)
      setLoading(false)

      if (generationGuarded.length === 0) {
        // Nothing to enrich, and the empty page would otherwise be silent. A
        // statuses answer that named providers but counted zero accounts is a
        // real "no sign-ins"; an answer that came back refused is not, and must
        // say so or the reader cannot tell the two apart.
        if (!statusAnswer.ok) {
          const message = statusAnswer.error?.message ?? 'provider.status refused'
          poolSnapshot = { entries: generationGuarded, error: message }
          setError(message)
        }
        return generationGuarded
      }

      // WAVE 2, unawaited on purpose: the credits cells show "…" until it lands.
      // Each channel is filled in on its own, so a slow vendor cannot hold up a
      // fast one, and a failure puts the token back to "—" AND writes the
      // reason, instead of leaving the cell pending forever.
      for (const entry of generationGuarded) {
        if (entry.channel.credits === undefined) continue
        // A channel refreshed after this load began owns the answer now.
        if (!isLoadGenerationCurrent(observedGenerations, entry.channel.id, refreshSeq.current)) continue
        void refreshBalances(entry.channel.id, false, true, seq)
      }

      const idsByProvider: Record<string, readonly string[]> = {}
      for (const [provider, entry] of perProvider) {
        if (entry.models.length > 0) idsByProvider[provider] = entry.models.map(model => model.id)
      }
      const answer = await fetchChannelModels(generationGuarded.map(entry => entry.channel.id), idsByProvider)
        .catch(() => ({
          facts: new Map<string, readonly PoolWebChannelModel[]>(),
          images: {} as Record<string, { on: readonly string[], off: readonly string[] }>,
        }))
      const facts = answer.facts
      const images = answer.images
      if (!mountedRef.current || loadSeq.current !== seq) return
      // Start from the guarded cards, including any partial updates that
      // landed while the catalogue was in flight. Facts own only their field.
      if (facts.size > 0 || Object.keys(images).length > 0) {
        setEntries(previous => previous.map(entry => {
          const rows = facts.get(entry.channel.id)
          const image = images[entry.channel.id]
          if (rows === undefined && image === undefined) return entry
          return {
            ...entry,
            ...rows === undefined ? {} : { facts: new Map(rows.map(model => [model.id, model])) },
            ...image === undefined ? {} : { modelImages: image },
          }
        }))
      }
      const loaded = entriesRef.current
      // The first paint already saved counts. Only rewrite them when a newer
      // reading arrived during the facts sweep, not for a facts-only change.
      if (loaded.some((entry, index) => entry.accounts !== generationGuarded[index]?.accounts
        || entry.balances !== generationGuarded[index]?.balances)) writeStoredCounts(loaded)
      return loaded
    } catch (cause) {
      // A failure is a fact about the machine, so it belongs in the store too:
      // a remount must show the error rather than silently retrying into a
      // second blank page.
      const message = cause instanceof Error ? cause.message : String(cause)
      if (loadSeq.current === seq) poolSnapshot = { entries: entriesRef.current, error: message }
      if (!mountedRef.current || loadSeq.current !== seq) return undefined
      setError(message)
      setLoading(false)
      return undefined
    } finally {
      if (mountedRef.current && loadSeq.current === seq) setRefreshing(false)
    }
  }

  /**
   * Retry-on-mount race: the pack's `/api/channel-pack` route may not be up
   * yet when this section first renders (the login-page plugin mounts the
   * pack asynchronously, and a cold start can take a few seconds). Retry a
   * bounded number of times before showing the empty state, so a slow mount
   * is not misread as "no accounts".
   */
  const loadWithRetry = async (attempt = 0): Promise<void> => {
    await load()
    if (!mountedRef.current) return
    if (entriesRef.current.length > 0) return
    if (attempt >= LOAD_RETRIES) return
    window.setTimeout(() => { if (mountedRef.current) void loadWithRetry(attempt + 1) }, RETRY_INTERVAL_MS)
  }

  useEffect(() => { void loadWithRetry() }, [])

  const retryLoad = () => {
    setEnabled(new Map())
    return load()
  }

  /* 数据有变化就（防抖）写一次本机快照，下次打开 DSH 第一帧用它 */
  useEffect(() => {
    if (!persistReady.current) return undefined
    const timer = window.setTimeout(() => { writeStoredPool(entries, marvisQuotas) }, 500)
  return () => { window.clearTimeout(timer) }
  }, [entries, marvisQuotas])

  const foldFor = (provider: string): Fold | undefined => folds.get(provider)
  const toggleFold = (provider: string, fold: Fold): void => {
    setFolds(previous => {
      const next = new Map(previous)
      next.set(provider, previous.get(provider) === fold ? undefined : fold)
      return next
    })
  }

  const enabledFor = (provider: string, models: readonly ChannelModel[]): ReadonlySet<string> => {
    const live = enabled.get(provider)
    if (live !== undefined) return live
    /**
     * Doubao remembers its own selection.
     *
     * The pack keeps every other channel's disabled list; this lane has no entry there, so its
     * choice is stored beside the counts it already keeps. `undefined` means "never touched" and
     * the default (all enabled) applies — a channel the user has not configured must not look
     * half-configured.
     */
    if (provider === 'doubao') {
      const saved = readDoubaoSkipped()
      if (saved !== undefined) {
        return new Set(models.filter(model => !saved.has(model.id)).map(model => model.id))
      }
    }
    /**
     * Marvis remembers its own selection too — in the HOST, not here.
     *
     * 选择器（宿主进程）与 `stream()` 都按 `marvisDisabledModels` 收窄/拒绝，所以这份
     * 设置是唯一真相；卡片只负责显示它。之前 marvis 是硬编码只读，`enabledFor` 只会
     * 落在默认的「全部启用」上，于是卡片永远 `8/8`。
     *
     * 设置还没读回来（`marvisFirstLine === undefined`）时按「一个都没关」处理：一个
     * 尚未配置的渠道不该看起来像已经被关掉一半。
     */
    if (provider === 'marvis') {
      const disabled = new Set(marvisFirstLine?.disabledModels ?? [])
      return new Set(models.filter(model => !disabled.has(model.id)).map(model => model.id))
    }
    return new Set(models.filter(model => model.disabled !== true).map(model => model.id))
  }

  const queryFor = (provider: string): string => queries.get(provider) ?? ''

  const setQuery = (provider: string, query: string): void => {
    setQueries(previous => {
      const next = new Map(previous)
      if (query === '') next.delete(provider)
      else next.set(provider, query)
      return next
    })
  }

  /**
   * Flip one model and write it through immediately.
   *
   * `model.setDisabled` is the endpoint that also broadcasts
   * `llm/adapters-updated`; writing only to the blacklist would leave the picker
   * showing the old catalogue until something else happened to refresh it.
   */
  const toggleModel = async (provider: string, modelId: string, on: boolean): Promise<void> => {
    const entry = entries.find(item => item.channel.id === provider)
    if (entry === undefined) return
    const next = new Set(enabledFor(provider, entry.models))
    if (on) next.add(modelId)
    else next.delete(modelId)
    setEnabled(previous => new Map(previous).set(provider, next))
    markBusy(provider, true)
    try {
      const laneRegion = laneRegionOf(provider)
      if (laneRegion !== undefined) {
        const ids = entry.models.map(model => model.id).filter(id => next.has(id))
        const saved = await saveLaneModels(laneRegion, ids, entry.missingSelectedIds)
        if (!saved.ok) throw new Error(saved.error?.message ?? 'model selection refused')
      } else {
        /**
         * Doubao's selection is saved HERE, not through the pack.
         *
         * `model.setDisabled` is a pack RPC addressed to the pack own model record, and Doubao
         * has no entry there — so the call answered "unknown provider", the catch below rolled the
         * local state back, and the checkbox snapped to its old value the moment the panel was
         * reopened. Every other channel persists through the pack because the pack owns its
         * catalogue; this lane owns its own, so it persists its own.
         */
        if (provider === 'doubao') {
          await saveDoubaoSkipped(modelId, !on)
          // Ticking any one model means "not all off" any more.
          saveDoubaoHideAll(false)
          // The localStorage write is only half the save: the host needs the list
          // or the picker keeps publishing the whole roster (issue #196).
          await mirrorDoubaoDisabled()
        } else if (provider === 'marvis') {
          /**
           * Marvis 的选择写在插件设置里，不走 pack。
           *
           * `model.setDisabled` 是 pack 自己的模型记录上的 RPC，而 Marvis 的编目是
           * 插件里的常量（`marvis-models.ts`）—— 调用它只会答 "unknown provider"，
           * 然后被下面的 catch 回滚，重新打开面板又是全开。豆包当年就是这个坑
           * （#196）。这里把「关掉的那几个」写成 `marvisDisabledModels`，宿主的
           * `listModels()` 与 `stream()` 都读同一份。
           */
          const disabled = entry.models.map(model => model.id).filter(id => !next.has(id))
          const saved = await saveMarvisFirstLine({ disabledModelIds: disabled })
          if (saved === undefined) throw new Error('后端没有接受这次模型选择')
          if (mountedRef.current) {
            setMarvisFirstLine(saved)
            // 设置文档已经是权威来源了：撤掉乐观覆盖，避免两份账各自漂移。
            setEnabled(previous => {
              const cleared = new Map(previous)
              cleared.delete(provider)
              return cleared
            })
          }
        } else {
          const envelope = await callPack('model.setDisabled', { provider, modelId, disabled: !on })
          if (!envelope.ok) {
            throw new Error(envelope.error?.message ?? 'model.setDisabled refused')
          }
        }
      }
    } catch (cause) {
      setNotice(t?.('channelpool.saveError', {
        message: cause instanceof Error ? cause.message : String(cause),
      }) ?? `Could not save: ${cause instanceof Error ? cause.message : String(cause)}`)
      setEnabled(previous => {
        const restored = new Map(previous)
        restored.delete(provider)
        return restored
      })
    } finally {
      markBusy(provider, false)
      await load()
    }
  }

  /**
   * Cap one model's advertised window, or take the cap off.
   *
   * The optimistic update writes the number straight onto the row so the radio
   * moves immediately; `load()` re-reads the authoritative table afterwards and
   * corrects it if the pack disagreed.
   */
  const setContextBudget = async (
    provider: string,
    modelId: string,
    budget: number | undefined,
  ): Promise<void> => {
    markBusy(provider, true)
    setEntries(previous => previous.map(entry => entry.channel.id !== provider
      ? entry
      : {
        ...entry,
        models: entry.models.map(model => model.id !== modelId
          ? model
          : {
            ...model,
            /*
              Clearing the cap restores the native window as the ACTIVE one and
              keeps `nativeContextWindow` in place. Dropping the native figure
              too would make the row stop looking cappable mid-click, and the
              radio pair would disappear from under the pointer — the same
              "it cancels itself" symptom from the other side.
            */
            ...budget === undefined
              ? { contextBudget: undefined, contextWindow: model.nativeContextWindow ?? model.contextWindow }
              : { contextBudget: budget, contextWindow: budget, nativeContextWindow: model.nativeContextWindow ?? model.contextWindow },
          }),
      }))
    try {
      const envelope = await setChannelModelContextBudget(provider, modelId, budget)
      if (!envelope.ok) {
        throw new Error(envelope.error?.message ?? 'model.setContextBudget refused')
      }
    } catch (cause) {
      setNotice(t?.('channelpool.saveError', {
        message: cause instanceof Error ? cause.message : String(cause),
      }) ?? `Could not save: ${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      markBusy(provider, false)
      await load()
    }
  }

  /**
   * Set one model's image answer (`on` / `off` / `default`), then re-read.
   *
   * NO optimistic state on purpose. The visible consequence of this write is not
   * a local flag but the host's catalogue: `supportsImages` decides whether an
   * attachment is accepted at ingest, and that answer comes back through
   * `fetchChannelModels`. Painting a guess here would show "图像·开" for a model
   * the picker still refuses; `load()` is the only thing that knows.
   */
  const setModelImage = async (provider: string, modelId: string, answer: 'on' | 'off' | 'default'): Promise<void> => {
    markBusy(provider, true)
    try {
      const envelope = await setChannelModelImage(provider, modelId, answer)
      if (!envelope.ok) throw new Error(envelope.error?.message ?? 'model image refused')
      setNotice(answer === 'default'
        ? '已恢复为跟随渠道默认'
        : answer === 'on' ? '已手动开启图片输入' : '已手动关闭图片输入')
      /*
       * Trae's gate lives in the vendored pack and reads an environment variable
       * the host half keeps in sync. Writing the same disabled-state back makes
       * that bundle re-announce its adapter, so the picker re-reads the input
       * modalities instead of holding the old answer until the next restart.
       * Lanes and the two plugin-owned adapters answer for themselves.
       */
      if (laneRegionOf(provider) === undefined && provider !== 'doubao' && provider !== 'marvis') {
        const entry = entries.find(item => item.channel.id === provider)
        if (entry?.models.some(row => row.id === modelId) === true) {
          /* The SAME value it already holds: this is a re-announcement, not a write. */
          const on = enabledFor(provider, entry.models).has(modelId)
          void callPack('model.setDisabled', { provider, modelId, disabled: !on })
        }
      }
    } catch (cause) {
      setNotice(t?.('channelpool.saveError', {
        message: cause instanceof Error ? cause.message : String(cause),
      }) ?? `Could not save: ${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      markBusy(provider, false)
      await load()
    }
  }

  /** Enable every published model, or switch all of them off, in one write. */
  const setAllModels = async (provider: string, on: boolean): Promise<void> => {
    const entry = entries.find(item => item.channel.id === provider)
    if (entry === undefined || entry.models.length === 0) return
    setEnabled(previous => new Map(previous).set(
      provider,
      new Set(on ? entry.models.map(model => model.id) : []),
    ))
    markBusy(provider, true)
    try {
      const laneRegion = laneRegionOf(provider)
      if (laneRegion !== undefined) {
        const ids = on ? entry.models.map(model => model.id) : [POOL_LANE_NONE_ID]
        const saved = await saveLaneModels(laneRegion, ids, on ? entry.missingSelectedIds : [])
        if (!saved.ok) throw new Error(saved.error?.message ?? 'model selection refused')
      } else {
        /**
         * Doubao persists its own all-on / all-off.
         *
         * Same reason as the single toggle: `model.setAllDisabled` is a pack RPC and Doubao has no
         * entry in the pack model record. Calling it answered "unknown provider", the catch
         * rolled the state back — which is exactly the "I turned them all off, reopened the panel,
         * they were all on again" report.
         */
        if (provider === 'doubao') {
          const skipped = on ? [] : entry.models.map(model => model.id)
          globalThis.localStorage?.setItem(DOUBAO_SKIP_KEY, JSON.stringify(skipped))
          // 全关 also carries an explicit flag: the id list alone cannot say it
          // when the roster was still loading.
          saveDoubaoHideAll(!on)
          /**
           * Mirrored here as well, not left to the `finally { await load() }`.
           *
           * That re-read happens anyway, but it goes through `readDoubaoModels`,
           * which exits early when the listing fetch fails — and 「全关」 is exactly
           * the state a user reaches for when the upstream is misbehaving. Pushing
           * here means the picker stops offering the models even then.
           */
          await mirrorDoubaoDisabled()
        } else if (provider === 'marvis') {
          /*
            同单个开关：`model.setAllDisabled` 对 Marvis 也只会答「unknown provider」，
            因为 pack 里没有它的模型记录。全关 = 把当前编目整份写进禁用清单，
            全开 = 写空表（空表就是「一个都没关」，新槽位自动可见）。
          */
          const disabled = on ? [] : entry.models.map(model => model.id)
          const saved = await saveMarvisFirstLine({ disabledModelIds: disabled })
          if (saved === undefined) throw new Error('后端没有接受这次模型选择')
          if (mountedRef.current) {
            setMarvisFirstLine(saved)
            setEnabled(previous => {
              const cleared = new Map(previous)
              cleared.delete(provider)
              return cleared
            })
          }
        } else {
          await callPack('model.setAllDisabled', { provider, disabled: !on })
        }
      }
      setNotice(t?.('channelpool.modelsSaved') ?? 'Model selection saved.')
    } catch (cause) {
      setNotice(t?.('channelpool.saveError', {
        message: cause instanceof Error ? cause.message : String(cause),
      }) ?? `Could not save: ${cause instanceof Error ? cause.message : String(cause)}`)
      setEnabled(previous => {
        const restored = new Map(previous)
        restored.delete(provider)
        return restored
      })
    } finally {
      markBusy(provider, false)
      await load()
    }
  }

  /**
   * Read one channel's balances and merge them into its card.
   *
   * Wave 2 of the load calls this with `quiet` true: the card is already on
   * screen, so the provider must not be marked busy (that would disable the
   * claim button for a network read the reader did not ask for) and a failure
   * must land in `balanceError` rather than in the section-wide notice.
   *
   * `seq` is the load that asked for this read. A reply from an older load
   * cannot overwrite a newer card, which is what the previous version got wrong
   * when a remount overlapped an in-flight refresh.
   */
  /**
   * Re-read today's check-in state for one channel.
   *
   * Best effort: a refused call leaves the previous numbers in place instead of
   * blanking a badge the user may be looking at.
   */
  const refreshCreditStatuses = async (
    provider: string,
    /**
     * The generation this read belongs to. `refreshBalances` passes its own so
     * the badge and the balance land or drop together; a direct call begins a
     * fresh generation (#326).
     */
    token?: number,
    /**
     * `true` only for an explicit user action (「刷新余额」/「测试」): the lane
     * read then asks the server to probe instead of serving its 90 s document.
     */
    fresh = false,
  ): Promise<boolean> => {
    const seq = token ?? refreshSeq.current.begin(provider)
    /*
     * lane（buddy/workbuddy）的签到行与余额只在插件自己的 status 文档里。
     * pack 的 credits.status 用 pack 自己的账号库回答（id 形如 buddy-xxxxxxxx），
     * 与本池 16 位 hex id 对不上：写进 entry.statuses 会把 lane 的真值整组换掉，
     * statusOf(account.id) 随即什么都找不到。所以 lane 只读 GET /dsh-xdpool/status。
     */
    if (laneRegionOf(provider) !== undefined) {
      const reading = await requestLaneStatusRefresh(provider, fetch, { fresh })
      if (!mountedRef.current || !reading.ok) return refreshSeq.current.isCurrent(provider, seq)
      if (!refreshSeq.current.isCurrent(provider, seq)) return false
      setEntries(previous => previous.map(entry =>
        entry.channel.id === provider ? applyLaneStatusRefresh(entry, reading) : entry))
      return true
    }
    const supports = supportsCreditStatus(
      entries.find(entry => entry.channel.id === provider)?.channel
      ?? REGISTERED_CHANNELS.find(channel => channel.id === provider),
    )
    if (!supports) return true
    /*
     * 首次读取失败 / 被拒绝时，也要留下一条“读不到”的记录：没有记录等于
     * 未知，而不是未签；否则界面会先显示成「今日未签」，与真实原因不符。
     */
    const accounts = entries.find(entry => entry.channel.id === provider)?.accounts ?? []
    const unknownRows = (): readonly ChannelCreditStatus[] => accounts.map(account => ({
      accountId: account.id,
      ...(account.nickname === undefined ? {} : { nickname: account.nickname }),
      unknown: true as const,
    }))
    const answer = await callPack('credits.status', { provider }).catch(() => undefined)
    if (!mountedRef.current) return refreshSeq.current.isCurrent(provider, seq)
    if (!refreshSeq.current.isCurrent(provider, seq)) return false
    const rows = answer !== undefined && answer.ok ? creditStatusesFrom(answer) : []
    const next = rows.length > 0 ? rows : unknownRows()
    if (next.length === 0) return true
    /*
     * 合并而不是覆盖：上游这一轮读不到（status: null）不是“今天没签到”。
     * 直接覆盖会把刚显示的“已签”打回“未签”，正是切走/重读后回退的原因之一。
     */
    setEntries(previous => previous.map(entry => {
      if (entry.channel.id !== provider) return entry
      const merged = mergeCreditStatuses(entry.statuses, next)
      return merged === entry.statuses ? entry : { ...entry, statuses: merged }
    }))
    return true
  }

  const refreshBalances = async (
    provider: string,
    force: boolean,
    quiet = false,
    seq?: number,
    token?: number,
  ): Promise<void> => {
    /*
     * `seq` is the FULL-LOAD generation (the wave-2 caller passes it); `token`
     * is this channel's own refresh generation. Begin the generation only after
     * this call has established that it will actually read balances: a lane
     * clear-pending path or any other early return must not cancel a valid refresh
     * that is already in flight (#335).
     */
    if (!quiet) markBusy(provider, true)
    /*
     * lane 的余额就是 status 文档里的 `account.credits`，签到态是同一份文档的
     * `checkin`：已由 refreshCreditStatuses 的 lane 分支（或 load 的 wave 1）
     * 经 GET /dsh-xdpool/status 读回。这里再调 pack 的 credits.balances 只会拿回
     * pack id 命名的行或 unsupported 错误，把刚读到的余额标成失败；所以 lane
     * 在这里只收尾 pending，不再发第二个请求。
     */
    if (laneRegionOf(provider) !== undefined) {
      setEntries(previous => previous.map(entry =>
        entry.channel.id === provider && entry.balancePending
          ? { ...entry, balancePending: false }
          : entry))
      if (!quiet && mountedRef.current) markBusy(provider, false)
      return
    }
    const currentToken = token ?? refreshSeq.current.begin(provider)
    balanceReads.current.set(provider, currentToken)
    const current = (): boolean =>
      (seq === undefined || loadSeq.current === seq) && refreshSeq.current.isCurrent(provider, currentToken)
    /*
     * The check-in badge rides along with every balance refresh ("今日已领"
     * has always been computed from `credits.status`, which nothing fetched).
     * Fire-and-forget on purpose: a refused status must not stop the balance
     * number from landing, and the badge simply keeps its previous value.
     */
    void refreshCreditStatuses(provider, currentToken)
    setEntries(previous => previous.map(entry =>
      entry.channel.id === provider ? { ...entry, balancePending: true } : entry))
    try {
      /**
       * Doubao reports its own balance, from its quota route.
       *
       * `credits.balances` is a pack RPC with no Doubao adapter, so it answers "unsupported
       * provider" and the card printed "no balance reported" under a signed-in account.
       */
      /*
        Marvis：每个账号一行 token 钱包。余额行只留「可用」给汇总用，
        卡片画的是 marvisQuotas 里的「已用 / 总量 + 重置时间」。
      */
      if (provider === 'marvis') {
        const quotas = await readMarvisQuotas()
        if (!mountedRef.current || !current()) return
        marvisQuotaSnapshot = quotas
        setMarvisQuotas(quotas)
        setEntries(previous => previous.map(entry =>
          entry.channel.id === provider
            ? {
                ...entry,
                balancePending: false,
                balanceError: undefined,
                balances: quotas.map(row => ({
                  accountId: row.openid,
                  ...(row.error === undefined ? { balance: { total: row.available } } : { error: row.error }),
                })),
              }
            : entry))
        return
      }
      if (provider === 'doubao') {
        const rows = await readDoubaoBalance()
        if (!mountedRef.current || !current()) return
        setEntries(previous => previous.map(entry =>
          entry.channel.id === provider
            ? { ...entry, balancePending: false, balanceError: undefined, balances: rows }
            : entry))
        return
      }
      /*
        自己带钱包路由的五家（astudio / accio / monkeycode ×2 / baizhi / autoclaw ×2）。

        和 doubao 同一个理由：`credits.balances` 是给二十二家通用厂商的，
        对这些渠道只答 "unsupported"，卡片因此只有账号、没有金额。
      */
      if (OWN_WALLET_ROUTES[provider] !== undefined) {
        const total = await fetchOwnWallet(provider)
        if (mountedRef.current && current()) {
          setEntries(previous => previous.map(entry =>
            entry.channel.id === provider
              ? {
                  ...entry,
                  balancePending: false,
                  balanceError: undefined,
                  balances: total === undefined
                    ? []
                    : [{ accountId: provider, balance: { total } } as never],
                }
              : entry))
        }
        return
      }
      const envelope = await callPack('credits.balances', force ? { provider, force: true } : { provider })
      if (!current()) return
      if (!mountedRef.current) {
        // Still record the answer for the next mount: the read cost a network
        // round trip and the numbers are true regardless of who is watching.
        if (envelope.ok) {
          const rows = balancesFrom(envelope)
          poolSnapshot = {
            entries: (poolSnapshot?.entries ?? []).map(entry =>
              entry.channel.id === provider ? { ...entry, balancePending: false, balances: rows } : entry),
            error: poolSnapshot?.error,
          }
        }
        return
      }
      if (!envelope.ok) {
        setEntries(previous => previous.map(entry =>
          entry.channel.id === provider
            ? { ...entry, balancePending: false, balanceError: envelope.error?.message ?? 'credits.balances refused' }
            : entry))
        return
      }
      const rows = balancesFrom(envelope)
      setEntries(previous => previous.map(entry =>
        entry.channel.id === provider
          ? { ...entry, balancePending: false, balanceError: undefined, balances: rows }
          : entry))
    } finally {
      /*
       * Clearing `busy` is not conditional on the generation: this call set it,
       * and a newer action may not own that flag. Leaving it set after an
       * invalidated refresh would disable the card until a remount.
       */
      if (balanceReads.current.get(provider) === currentToken) balanceReads.current.delete(provider)
      if (mountedRef.current && !quiet) markBusy(provider, false)
    }
  }

  const claim = async (provider: string): Promise<void> => {
    // A claim changes today's credits; any answer already in flight for this
    // channel is now older than the action (#326).
    refreshSeq.current.invalidate(provider)
    markBusy(provider, true)
    try {
      /*
       * lane 渠道不能用 pack 的 `credits.claimAll`：pack 按自己账号库里的 id
       * 认人，对 buddy 答 "unsupported provider" —— 整渠道领取在这里就是
       * 「逐个账号走插件自己的签到路由」，和每行的签到按钮同一条路。
       */
      if (laneRegionOf(provider) !== undefined) {
        const laneEntry = entriesRef.current.find(item => item.channel.id === provider)
        const outcome = await runLaneClaimAll(
          { provider, name: laneEntry?.channel.name ?? provider },
          laneEntry?.accounts,
        )
        if (!mountedRef.current) return
        setNotice(laneClaimNotice(outcome, amount))
        await refreshCreditStatuses(provider)
        await refreshBalances(provider, true)
        return
      }
      const envelope = await callPack('credits.claimAll', { provider })
      if (!mountedRef.current) return
      const result = claimResultFrom(envelope)
      if (result === undefined) {
        setNotice(envelope.error?.message ?? t?.('channelpool.loadError', { message: 'credits.claimAll refused' }) ?? 'Claim refused.')
      } else if (result.claimed > 0) {
        setNotice(t?.('channelpool.claimResult', {
          claimed: result.claimed,
          total: result.claimed + result.alreadyClaimed + result.inactive + result.failed,
          credit: amount(result.totalCredit),
          unit: result.unit === 'token'
            ? (t?.('channelpool.creditsToken') ?? 'tokens')
            : (t?.('channelpool.creditsUnit') ?? 'credits'),
        }) ?? `Claimed ${result.claimed}: +${result.totalCredit}.`)
      } else {
        setNotice(t?.('channelpool.claimNone', {
          already: result.alreadyClaimed,
          inactive: result.inactive,
        }) ?? 'Nothing to claim today.')
      }
      if (result?.failed !== undefined && result.failed > 0) {
        setNotice(t?.('channelpool.claimFailed', { failed: result.failed }) ?? `${result.failed} failed.`)
      }
      await refreshBalances(provider, true)
      /* The badge is the thing this button is about: refresh it with the balance. */
      await refreshCreditStatuses(provider)
    } finally {
      if (mountedRef.current) markBusy(provider, false)
    }
  }

  /**
   * 签到一个账号 —— 渠道页每行自己的「签到」按钮。
   *
   * 与整渠道 `claim` 的区别是请求带上 `accountId`，结果因此能落到那一行。
   * lane（buddy/workbuddy）必须先在该 lane 中唯一匹配池内账号，再走插件自己的
   * `/dsh-xdpool/checkin`；匹配失败直接拒绝，绝不回退到 pack 的其他账号或全部。
   * 失败必须留在这行（`checkinFailed`）而不是只闪一条页面提示：读者要能分清
   * 「还没签」和「签了但上游拒绝」，这正是「今日未签」单独一个状态给不了的。
   * 成功也不自行假设：结果来自 pack/插件路由的单账号 outcome，签到徽标随后
   * 用 `credits.status` 或 lane status 的真值再读一次。
   */
  const claimOne = async (provider: string, accountId: string): Promise<void> => {
    if (checkinBusy.has(accountId)) return
    refreshSeq.current.invalidate(provider)
    setCheckinBusy(previous => new Set(previous).add(accountId))
    setCheckinFailed(previous => {
      if (!previous.has(accountId)) return previous
      const next = new Map(previous)
      next.delete(accountId)
      return next
    })
    const fail = (message: string): void => {
      if (!mountedRef.current) return
      setCheckinFailed(previous => new Map(previous).set(accountId, message))
      setNotice(`签到失败：${message}`)
    }
    try {
      const result = await runSingleAccountCheckin(provider, accountId, {
        accounts: entriesRef.current.find(item => item.channel.id === provider)?.accounts,
      })
      if (!mountedRef.current) return
      if (!result.ok) {
        fail(result.message)
        return
      }
      const outcome = result.outcome
      if (outcome.kind === 'failed') {
        fail(outcome.message ?? '上游拒绝签到')
        return
      }
      if (outcome.kind === 'inactive') {
        setNotice('这个账号当前没有签到活动')
      } else if (outcome.kind === 'claimed') {
        setNotice(outcome.credit === undefined || outcome.credit <= 0
          ? '签到成功'
          : `签到成功 +${amount(outcome.credit)}`)
      } else if (outcome.kind === 'already-claimed') {
        setNotice('这个账号今天已经签过了')
      } else {
        setNotice('签到已提交，但渠道没有说明结果')
      }
      /*
       * 「今天已经签过了」也是签到态的明确答复，必须和「刚签成功」一样落到卡片上：
       * 以前只弹一句提示就结束，徽标仍等 status 回读，而 status 读取若被渠道声明
       * 挡住或失败，页面就永远停在「今日未签」。
       */
      if (outcome.kind === 'claimed' || outcome.kind === 'already-claimed') {
        setCheckinConfirmed(previous => {
          /*
           * 本地确认按自然日记录：跨过本地午夜后自动失效，昨天签过的账号不会
           * 永远显示「今日已签」，上游今天返回未签时也不会被旧记录盖住。
           */
          const today = localDateKey()
          if (previous.get(accountId) === today) return previous
          return new Map(previous).set(accountId, today)
        })
      }
      /* 徽标与「今日签到 N/M」最终仍以 status 真值为准：成功之后再用真值读一次。 */
      await runCheckinRefreshChain({
        provider,
        sequencer: refreshSeq.current,
        refreshCreditStatuses,
        refreshBalances,
      })
    } catch (cause: unknown) {
      fail(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mountedRef.current) {
        setCheckinBusy(previous => {
          const next = new Set(previous)
          next.delete(accountId)
          return next
        })
      }
    }
  }

  /**
   * Claim the ONE-OFF rewards a channel hands out per account.
   *
   * Two channels have such a reward and neither is a daily check-in:
   *
   *   - Raccoon (商汤) pays a desktop-login bonus once per account. Its daily
   *     points are credited by the server on their own, which is why
   *     `credits.claimAll` answers "不支持每日签到" for it — that answer is
   *     correct and is not the whole story.
   *   - Loomy (讯飞) has onboarding tasks that pay once each, with the reward
   *     topped up to the maximum rather than granted per task.
   *
   * Both live behind `onboarding.claim`, a SEPARATE endpoint from
   * `credits.claimAll` because the semantics differ in the way that matters: a
   * daily claim may be repeated tomorrow, this one may not be repeated at all. The
   * pack has implemented it for both channels all along; the card simply never
   * called it, so a user with a signed-in Raccoon account saw no way to collect
   * the login bonus the pack's own note told them to look for.
   *
   * Per ACCOUNT, not per channel: the endpoint takes an `accountId`, because one
   * account having claimed does not mean the next one has.
   */
  const claimOnboarding = async (provider: string, accounts: readonly { id: string }[]): Promise<void> => {
    if (accounts.length === 0) {
      setNotice(t?.('channelpool.onboardingNoAccounts') ?? 'No account to claim for.')
      return
    }
    refreshSeq.current.invalidate(provider)
    markBusy(provider, true)
    let claimed = 0
    let earned = 0
    let skipped = 0
    let failed = 0
    let firstError = ''
    try {
      for (const account of accounts) {
        const envelope = await callPack('onboarding.claim', { provider, accountId: account.id })
        if (!mountedRef.current) return
        if (envelope.ok === false) {
          failed += 1
          if (firstError === '') firstError = envelope.error?.message ?? ''
          continue
        }
        const value = envelope.value as { claimed?: unknown; skipped?: unknown; earned?: unknown } | undefined
        const got = Array.isArray(value?.claimed) ? value.claimed.length : 0
        const total = typeof value?.earned === 'number' ? value.earned : 0
        claimed += got
        earned += total
        if (got === 0) skipped += 1
      }
      if (!mountedRef.current) return
      // A refusal is worth naming: for Raccoon the common one is "already
      // claimed", and a bare "failed" would send the user looking for a bug in a
      // reward they simply already have.
      if (failed > 0) {
        setNotice(firstError !== ''
          ? firstError
          : (t?.('channelpool.onboardingFailed', { failed }) ?? `${failed} account(s) could not claim.`))
      } else if (claimed === 0) {
        setNotice(t?.('channelpool.onboardingNone') ?? 'Nothing left to claim — already collected.')
      } else {
        setNotice(t?.('channelpool.onboardingResult', { claimed, credit: amount(earned), skipped })
          ?? `Claimed ${claimed} reward(s): +${amount(earned)}.`)
      }
      await refreshBalances(provider, true)
    } finally {
      if (mountedRef.current) markBusy(provider, false)
    }
  }

  /**
   * 把某个账号设为首选。
   *
   * 这里有两套业务，不能共用一个写入口：
   *
   *   · WorkBuddy 两条 lane：首选是插件自己的 pin（`/dsh-xdpool/accounts/preferred`），
   *     整个账号池共用一份，pin 只表示「先试它」。
   *   · pack 管的登录渠道（TRAE / CodeArts / …）：pack **没有** preferred 字段，
   *     它按账号数组顺序取号，所以「首选」就是把这号排到第一 —— 持久化端点是
   *     `account.reorder`。以前这里一律发 pin 路由，那条路由只认 WorkBuddy 池
   *     的账号 id，pack 账号一律 400，于是按钮永远只会说「没能设为首选」。
   *
   * 两条路都在成功后 `load()` 重读，标记因此来自真实存储而不是本地乐观状态。
   */
  const preferAccount = async (provider: string, accountId: string): Promise<void> => {
    const failed = t?.('channelpool.preferFailed') ?? '没能设为首选'
    // Reordering is an account mutation: a refresh from before it must not
    // repaint the old order (#326).
    refreshSeq.current.invalidate(provider)
    markBusy(provider, true)
    try {
      /*
       * 防守：禁用的 / 过期的 / 登录失效的账号连请求都不该发出 ——
       * `firstChoiceAccountId()` 本来就会跳过它们，放过去只会得到一句
       * “已设为首选”而徽标落在别的号上。两处共用 `accountUsable`。
       */
      const target = entriesRef.current
        .find(entry => entry.channel.id === provider)
        ?.accounts.find(account => account.id === accountId)
      if (target === undefined || !accountUsable(target)) {
        setNotice('该账号已停用 / 已过期或登录失效，无法设为首选')
        return
      }
      if (laneRegionOf(provider) === undefined) {
        const current = entriesRef.current.find(entry => entry.channel.id === provider)?.accounts ?? []
        /* orderedIds 必须是该 provider 的全部账号 id：集合不变，只改顺序。 */
        const orderedIds = [accountId, ...current.map(account => account.id).filter(id => id !== accountId)]
        const envelope = await callPack('account.reorder', { provider, orderedIds })
        if (envelope.ok !== true) {
          setNotice(`${failed}：${envelope.error?.message ?? '渠道拒绝调整账号顺序'}`)
          return
        }
        setNotice(t?.('channelpool.preferDone') ?? '已设为首选')
        await load()
        return
      }
      const res = await fetch(POOL_ACCOUNT_PREFER_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ accountId }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => undefined) as { error?: unknown } | undefined
        const reason = typeof body?.error === 'string' && body.error !== ''
          ? body.error
          : `HTTP ${String(res.status)}`
        setNotice(`${failed}：${reason}`)
        return
      }
      setNotice(t?.('channelpool.preferDone') ?? '已设为首选')
      /* 重新读一次，让首选标记跟着变 */
      await load()
    } catch (cause: unknown) {
      setNotice(`${failed}：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      markBusy(provider, false)
    }
  }

  /**
   * 把一个「已移出」的账号放回池子（#287）。
   *
   * 只走插件自己的 unignore 路由，成功后立即重读卡片：账号行是那次扫描的结果，
   * 本地先塞一行会让「凭据其实还在桌面端、只是没扫到」这种失败看起来像成功。
   * 失败原样回显路由给的原因（未知账号、忽略清单里没有它），不吞成一句「失败」。
   */
  const restoreIgnored = async (provider: string, accountId: string): Promise<void> => {
    if (restoreRunning.current) return
    restoreRunning.current = true
    setRestoringIgnoredId(accountId)
    try {
      // The restore is an account-list mutation for this channel; anything
      // already in flight belongs to the state before it (#326).
      refreshSeq.current.invalidate(provider)
      const result = await restoreIgnoredAccount(accountId)
      if (!mountedRef.current) return
      if (!result.ok) {
        setNotice(`没能恢复账号：${result.message}`)
        /*
         * A 409 means the ignore entry is already gone while the account did not
         * come back. Refresh now rather than leaving the stale row in place: the
         * next click would otherwise be rejected as an unknown ignore entry (#335).
         */
        invalidatePoolSnapshot()
        await load()
        return
      }
      invalidatePoolSnapshot()
      const loaded = await load()
      if (!mountedRef.current) return
      /*
       * HTTP 200 only says the ignore entry is gone. The account must also be
       * visible in a freshly loaded pool; a legacy row without a region may
       * have come back in either lane, so verify both rather than only the lane
       * that was clicked (#287, #335).
       */
      const visible = loaded !== undefined && accountListedInAnyRegion(loaded, accountId)
      if (!visible) {
        setNotice('没能恢复账号：它已从忽略列表移除，但重新扫描后仍未回到账号池。凭据可能已不在本机，请重新登录或重新导入。')
        return
      }
      setNotice('已恢复账号')
    } finally {
      restoreRunning.current = false
      if (mountedRef.current) setRestoringIgnoredId(undefined)
    }
  }

  /**
   * 彻底删除一条「已移出」记录。
   *
   * 这不再是"移出"：后端会把本机保存的凭据（`accounts.json`、`.bak`、导入副本）一起
   * 清掉，并留下墓碑阻断回扫。所以调用前必须过两段式确认（见 `handlePurgeClick`），
   * 而且不要把 `removed === false` 当成失败 —— 一个只剩忽略记录的账号同样会被清干净。
   *
   * 后端给的 `note` 原样展示：它已经写明"服务端登录态没被撤销、要退出请去官方客户端"，
   * 这里再改写一遍只会两处漂移。
   */
  const purgeIgnored = async (accountId: string): Promise<void> => {
    if (purgeRunning.current) return
    purgeRunning.current = true
    setPurgingIgnoredId(accountId)
    try {
      const result = await purgeIgnoredAccountRequest(accountId)
      if (!mountedRef.current) return
      if (!result.ok) {
        setNotice(`没能彻底删除：${result.message}`)
        invalidatePoolSnapshot()
        await load()
        return
      }
      invalidatePoolSnapshot()
      await load()
      if (!mountedRef.current) return
      setNotice(result.unresolved.length === 0
        ? result.note
        : `${result.note}（另有 ${String(result.unresolved.length)} 个文件没能确认归属，未做改动）`)
    } finally {
      purgeRunning.current = false
      if (mountedRef.current) setPurgingIgnoredId(undefined)
    }
  }

  /** 两段式「彻底删除」：第一下只上膛，第二下才发请求；4 秒后或点另一条就复位。 */
  const handlePurgeClick = (accountId: string): void => {
    if (purgingIgnoredId === accountId) return
    if (armedPurgeTimer.current !== undefined) {
      window.clearTimeout(armedPurgeTimer.current)
      armedPurgeTimer.current = undefined
    }
    if (armedPurgeId !== accountId) {
      setArmedPurgeId(accountId)
      armedPurgeTimer.current = window.setTimeout(() => {
        armedPurgeTimer.current = undefined
        setArmedPurgeId(null)
      }, ARMED_DELETE_TIMEOUT_MS)
      return
    }
    setArmedPurgeId(null)
    void purgeIgnored(accountId)
  }

  const accountAction = async (
    provider: string,
    accountId: string,
    // `claim` is Doubao's own: its credits come from campaign tasks, which the generic pack
    // actions know nothing about.
    action: 'refresh' | 'refreshToken' | 'test' | 'toggle' | 'delete' | 'claim',
  ): Promise<void> => {
    // Every action here can change or remove the row. Invalidate first so a
    // late balance/status answer cannot bring the old row back (#326).
    refreshSeq.current.invalidate(provider)
    markBusy(provider, true)
    try {
      /**
       * Doubao's account IS the session, so its actions are the session's.
       *
       * `account.delete` / `test` / `refresh` are pack RPCs addressed to the pack's credential
       * store, and Doubao has no entry there — every one of them answered "unsupported
       * provider", so the buttons did nothing and the row could not be removed.
       */
      if (provider === 'doubao') {
        if (action === 'delete') {
          await fetch(POOL_DOUBAO_SESSION_PATH, { method: 'DELETE', credentials: 'same-origin' })
        } else if (action === 'refresh') {
          await fetch(POOL_DOUBAO_QUOTA_PATH, { credentials: 'same-origin' })
        } else if (action === 'test') {
          await fetch(POOL_DOUBAO_SESSION_PATH, { credentials: 'same-origin' })
        } else if (action === 'claim') {
          /**
           * Collect the account's credit tasks.
           *
           * The claim endpoint takes one item at a time, so the route loops over everything
           * the campaign reports as claimable and answers how many landed. That is what makes
           * this a single button rather than a per-task checklist.
           */
          const response = await fetch(POOL_DOUBAO_CLAIM_PATH, { method: 'POST', credentials: 'same-origin' })
          const body = await response.json().catch(() => undefined) as
            | { claimed?: number; failed?: number; reason?: string }
            | undefined
          if (!mountedRef.current) return
          const claimedCount = typeof body?.claimed === 'number' ? body.claimed : 0
          setNotice(
            claimedCount > 0
              ? `已领取 ${String(claimedCount)} 项积分`
              : (body?.reason ?? '没有可领取的积分'),
          )
          invalidatePoolSnapshot()
          await load()
          return
        }
        if (!mountedRef.current) return
        invalidatePoolSnapshot()
        await load()
        setNotice(action === 'delete' ? '已删除豆包会话' : '已刷新')
        return
      }
      /*
        Marvis 的账号在插件自己的存储里：删除走 session 路由的 DELETE（带 openid，只删这一个），
        刷新就是重读这个渠道的 token 钱包。没有启用/停用开关 —— 存储里没有这个字段，画了也是假的。
      */
      if (provider === 'marvis') {
        if (action === 'delete') {
          const response = await fetch(POOL_MARVIS_SESSION_PATH, {
            method: 'DELETE',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ openid: accountId }),
          })
          if (!mountedRef.current) return
          if (!response.ok) { setNotice('没能删除这个账号'); return }
          invalidatePoolSnapshot()
          await load()
          setNotice('已删除这个 Marvis 账号')
          return
        }
        if (action === 'refreshToken') {
          const response = await fetch(POOL_MARVIS_REFRESH_PATH, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ openid: accountId }),
          })
          const body = await response.json().catch(() => undefined) as { ok?: boolean; reason?: string } | undefined
          if (!mountedRef.current) return
          if (body?.ok === true) {
            await refreshBalances(provider, true, true)
            if (mountedRef.current) setNotice('登录态续期成功')
            return
          }
          setNotice(body?.reason ?? '登录态续期失败，请重新登录该账号')
          return
        }
        await refreshBalances(provider, true, true)
        if (mountedRef.current) setNotice('已刷新 token 用量')
        return
      }
      const entry = entries.find(item => item.channel.id === provider)
      const enabledNow = entry?.accounts.find(account => account.id === accountId)?.enabled !== false
      // lane 账号用的是本插件账号池的 16 位 id，channel-pack 只认 buddy-xxxx，
      // 所以 test/delete 得走插件自己的 HTTP 路由，不能发给 pack。
      const laneRegion = laneRegionOf(provider)
      if (laneRegion !== undefined) {
        try {
          if (action === 'delete') {
            const response = await fetch(POOL_ACCOUNT_IGNORE_PATH, {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ accountId, ignored: true }),
            })
            if (!mountedRef.current) return
            if (!response.ok) {
              const body = await response.json().catch(() => undefined) as { error?: string } | undefined
              setNotice(`没能移除账号：${body?.error ?? `HTTP ${String(response.status)}`}`)
              return
            }
            setNotice('已移除账号，可在「已移出的账号」里恢复（桌面端重登不会自动回池）')
            invalidatePoolSnapshot()
            await load()
            return
          }
          if (action === 'toggle') {
            const response = await fetch(POOL_ACCOUNT_DISABLE_PATH, {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ accountId, disabled: enabledNow }),
            })
            if (!mountedRef.current) return
            if (!response.ok) {
              const body = await response.json().catch(() => undefined) as { error?: string } | undefined
              setNotice(`没能切换账号：${body?.error ?? `HTTP ${String(response.status)}`}`)
              return
            }
            setNotice(enabledNow ? '已停用账号' : '已启用账号')
            invalidatePoolSnapshot()
            await load()
            return
          }
          if (action === 'test') {
            /* 测试是用户此刻要一个答案：穿透 90 秒缓存，否则会拿旧标记下结论。 */
            const status = await readLaneStatus(laneRegion, undefined, { fresh: true })
            if (!mountedRef.current) return
            if (!status.ok) {
              setNotice(`测试失败：${status.error?.message ?? '无法读取账号状态'}`)
              return
            }
            const row = status.value?.accounts?.find(account => account.id === accountId)
            if (row === undefined) {
              setNotice('账号已不在账号池中')
              invalidatePoolSnapshot()
              await load()
              return
            }
            if (row.credentialDead === true) {
              setNotice('测试未通过：登录已失效，请在账号池卡片点「重新登录」或「添加账号」重新授权')
            } else if (row.cooling === true) {
              // 冷却账号不查积分，没有 credits/creditsError，单独识别避免误报可用。
              const until = row.cooldownUntil !== undefined ? Date.parse(row.cooldownUntil) : Number.NaN
              const suffix = !Number.isNaN(until) && until > Date.now()
                ? `，约 ${formatResetDuration(until - Date.now())} 后恢复`
                : ''
              setNotice(`账号冷却中${suffix}`)
            } else if (typeof row.creditsError === 'string' && row.creditsError !== '') {
              setNotice(`测试未通过：${row.creditsError}`)
            } else if (typeof row.credits?.total === 'number') {
              setNotice(`账号可用，剩余积分 ${String(row.credits.total)}`)
            } else {
              setNotice('账号可用（未返回积分信息）')
            }
            return
          }
          // refresh：强制刷新该账号凭据，再重载卡片。
          const response = await fetch(POOL_ACCOUNT_REFRESH_PATH, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ accountId }),
          })
          if (!mountedRef.current) return
          if (!response.ok) {
            const body = await response.json().catch(() => undefined) as { error?: string } | undefined
            setNotice(`刷新失败：${body?.error ?? `HTTP ${String(response.status)}`}`)
            return
          }
          const refreshBody = await response.json().catch(() => undefined) as { refreshed?: boolean } | undefined
          invalidatePoolSnapshot()
          await load()
          if (mountedRef.current) setNotice(refreshBody?.refreshed === true ? '已刷新登录状态' : '已刷新')
          return
        } catch (cause: unknown) {
          if (!mountedRef.current) return
          setNotice(`${action} 失败：${cause instanceof Error ? cause.message : String(cause)}`)
          return
        }
      }
      const method = action === 'refresh' ? 'account.refresh'
        : action === 'test' ? 'account.test'
        : action === 'delete' ? 'account.delete'
        : 'account.update'
      const payload = action === 'toggle'
        ? { accountId, patch: { enabled: !enabledNow } }
        : { accountId }
      const envelope = await callPack(method, payload)
      if (!mountedRef.current) return
      if (!envelope.ok) {
        setNotice(envelope.error?.message ?? `${action} refused`)
        return
      }
      if (action === 'test') setNotice(t?.('channelpool.testOk') ?? 'Reachable.')
      // The account list just changed on disk, so the cross-mount snapshot is
      // stale in a way silence would hide: the user is looking at this exact
      // card, and an unchanged one would read as "the action did nothing".
      invalidatePoolSnapshot()
      await load()
    } finally {
      if (mountedRef.current) markBusy(provider, false)
    }
  }

  /**
   * 两段式删除：第一次只上膛，第二次才走原 `accountAction(..., 'delete')`。
   *
   * 删除中禁用按钮并显示「删除中…」；4 秒 / ESC / 点外面 / 失焦 / 切渠道
   * 复位。第一次点击不触发任何 RPC，也没有原生对话框。
   */
  const handleDeleteClick = (provider: string, accountId: string): void => {
    const key = `${provider}:${accountId}`
    if (deletingKey === key) return
    const transition = toggleArmedDelete(armedDelete, key)
    if (transition.fire) {
      clearArmedDelete()
      setDeletingKey(key)
      void accountAction(provider, accountId, 'delete').finally(() => {
        if (mountedRef.current) setDeletingKey(null)
      })
      return
    }
    if (armedDeleteTimer.current !== undefined) window.clearTimeout(armedDeleteTimer.current)
    setArmedDelete(transition.armed)
    armedDeleteTimer.current = window.setTimeout(() => {
      armedDeleteTimer.current = undefined
      setArmedDelete(null)
    }, ARMED_DELETE_TIMEOUT_MS)
  }

  // An empty result is NOT worth a block of its own once it is known: the page
  // above already explains what this pool is, and an empty grid that says "add
  // an account on the login page" only repeats the nav row the reader just
  // clicked.
  //
  // But "nothing yet" and "not read yet" are different answers, and rendering
  // both as air is what made the failed-bridge case unfalsifiable (#95): the
  // RPC came back `ok: false`, `provider.status` produced an empty map, and the
  // section returned `<></>` with `error === undefined`, so the user saw a blank
  // half-page that looked exactly like "I have not signed in to these channels".
  //
  // So: while the first read is in flight, say so; when it failed, say why;
  // only a successful read that found nothing stays silent.
  if (entries.length === 0 && error === undefined) {
    /*
      一条渠道都没读到，但插件池账号卡（regionCards）不属于任何渠道：
      账号可能已经存好了、只是渠道还没扫出来，这种情况不能返回空。

      所以这里留一个出口，让「有卡且已读完」的情况落到下面
      chosenEntry === undefined 那条分支 —— 它本来就渲染 {list} + main > mbody，
      列表头显示 0 / 0 / —，读起来是「确实没有渠道」而不是一片空白，
      而不是另写一套 list + main。那条分支在 error 存在时本来就一直在走，是既有代码。
    */
    const keepForRegionCards = regionCards !== undefined && !loading
    if (!keepForRegionCards) {
      if (!loading) return <></>
      return (
        <main className="main dsm-xdpool-cpool" aria-label={t?.('channelpool.title') ?? 'Channels'}>
          <p className="note" role="status">
            {t?.('channelpool.loading') ?? 'Reading scan channels…'}
          </p>
        </main>
      )
    }
  }
  /*
    ---------------------------------------------------------------
    以下是渲染。结构逐块对照 xdpool-design/pool.html：

      nav.list   list-head（标题 + 三格汇总）→ list-scroll（已登录 / 未登录两组 .ch）
      main.main  mhead（名字 · 厂商 · 状态 pill · 添加账号）
                 mbody → note → kpis → policies → sec 账号（.accts > .acct）→ sec 模型（.models > .model）

    注意：这里已经在提前 return 之后，不能再调用任何 hook（useState / useEffect）——
    之前「分配策略」的 useState 写在这下面，条目从 0 变成非 0 时 React 会因为
    hook 数量变化直接报错，整页白掉。
    ---------------------------------------------------------------
  */
  const bound = entries.filter(entry => entry.accounts.length > 0)
  const unbound = entries.filter(entry => entry.accounts.length === 0)
  const chosenEntry = entries.find(entry => entry.channel.id === chosen) ?? bound[0]

  /* 中栏三格：账号总数 / 已连（启用中的账号）/ 积分（只加「积分」单位的渠道，美元、token、百分比不混进来） */
  const totalAccounts = entries.reduce((sum, entry) => sum + entry.accounts.length, 0)
  const liveAccounts = entries.reduce(
    (sum, entry) => sum + entry.accounts.filter(account => account.enabled !== false).length, 0)
  const totalCredits = entries.reduce((sum, entry) => {
    const credits = entry.channel.credits
    if (credits === undefined || credits.unit !== undefined || credits.quota === true) return sum
    const value = entryCreditTotal(entry)
    return value === undefined ? sum : sum + value
  }, 0)
  const anyCredits = entries.some(entry => entry.channel.credits !== undefined
    && entry.channel.credits.unit === undefined && entry.channel.credits.quota !== true
    && entryCreditTotal(entry) !== undefined)

  /**
   * 中栏只列已登录渠道，行上带状态点与余额。
   *
   * 未登录的二十来家不再挤在这里 —— 它们收进 `+ 添加渠道 (N)` 的选择器。
   * 一个渠道"有没有登录"在看行的颜色里已经说清楚了，再占一行只会把真正
   * 有东西的几家推下去。
   */
  const channelRow = (entry: ChannelEntry): ReactElement => {
    const isOn = chosenEntry !== undefined && entry.channel.id === chosenEntry.channel.id
    const health = channelHealth(entry.accounts)
    const total = entryCreditTotal(entry)
    return (
      <button
        key={entry.channel.id}
        type="button"
        className="ch ic-ch"
        title={entry.channel.name}
        data-tone={health.tone}
        aria-current={isOn ? 'true' : undefined}
        onClick={() => { setOwnActive(entry.channel.id) }}
      >
        {channelMark(entry)}
        <span className="ch-name">{entry.channel.name}</span>
        <span className="ic-ch-dot" data-tone={health.tone} aria-hidden="true" />
        {total !== undefined && health.tone !== 'none'
          ? <span className="ic-ch-balance num">{compactAmount(total)}</span>
          : <span className="ch-n num">{String(entry.accounts.length)}</span>}
      </button>
    )
  }

  const list = (
    <nav className="list ic-list" aria-label={t?.('channelpool.title') ?? 'Channels'}>
      <div className="list-head">
        <div className="list-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {t?.('shell.tabPool') ?? '账号池'}
          {refreshing ? (
            <span className="spinner" role="status" aria-label="正在刷新" title="正在刷新账号和模型"
              style={{ width: 10, height: 10, borderWidth: 1.5 }} />
          ) : null}
        </div>
        <div className="list-stats">
          <div className="ls">
            <span className="ls-v num">{String(totalAccounts)}</span>
            <span className="ls-k">账号总数</span>
          </div>
          <div className="ls">
            <span className="ls-v num">{String(liveAccounts)}</span>
            <span className="ls-k">已连</span>
          </div>
          <div className="ls">
            {anyCredits ? <WanNumber value={totalCredits} /> : <span className="ls-v num">—</span>}
            <span className="ls-k">积分</span>
          </div>
        </div>
      </div>
      <div className="list-scroll">
        {bound.length === 0
          ? <p className="ic-list-empty">还没有已登录的渠道。点下面的「添加渠道」开始。</p>
          : bound.map(entry => channelRow(entry))}
        <button
          type="button"
          className="ic-add-channel"
          title={`添加渠道（${String(unbound.length)} 家未登录）`}
          onClick={() => { setAddQuery(''); setAddOpen(true) }}
        >
          <span className="ic-add-plus" aria-hidden="true">+</span>
          <span className="ic-add-label">{`添加渠道 (${String(unbound.length)})`}</span>
        </button>
      </div>
    </nav>
  )

  /** 未登录渠道的选择器：搜索 + 一键进入该渠道的详情（再点「添加账号」）。 */
  const addCandidates = unbound.filter(entry => {
    const needle = addQuery.trim().toLowerCase()
    if (needle === '') return true
    return `${entry.channel.name} ${entry.channel.org} ${entry.channel.id}`.toLowerCase().includes(needle)
  })
  const picker = !addOpen ? null : (
    <div
      className="ic-picker-mask"
      onMouseDown={event => { if (event.target === event.currentTarget) setAddOpen(false) }}
    >
      <div className="ic-picker" role="dialog" aria-modal="true" aria-label="添加渠道">
        <div className="ic-picker-head">
          <span className="ic-picker-title">添加渠道</span>
          <button type="button" className="ic-icon-btn" aria-label="关闭" onClick={() => setAddOpen(false)}>×</button>
        </div>
        <div className="ic-picker-search-wrap">
          <input
            className="ic-picker-search"
            type="search"
            placeholder="搜索渠道"
            aria-label="搜索渠道"
            value={addQuery}
            onChange={event => setAddQuery(event.target.value)}
          />
        </div>
        <div className="ic-picker-list">
          {addCandidates.length === 0
            ? <p className="ic-picker-empty">{unbound.length === 0 ? '所有渠道都已登录。' : '没有匹配的渠道。'}</p>
            : addCandidates.map(entry => (
              <button
                key={entry.channel.id}
                type="button"
                className="ic-picker-item"
                onClick={() => { setOwnActive(entry.channel.id); setAddOpen(false) }}
              >
                {channelMark(entry)}
                <span className="ic-picker-name">{entry.channel.name}</span>
                <span className="ic-picker-org">{entry.channel.org}</span>
              </button>
            ))}
        </div>
      </div>
    </div>
  )

  /** 一家都没登录时：不留白，直接给引导 + 全部渠道的登录入口。 */
  const emptyMain = (
    <main className="main dsm-xdpool-cpool dsm-xdpool-regions ic-main" aria-label={t?.('channelpool.title') ?? 'Channels'}>
      <div className="mbody ic-body">
        {banner}
        {regionCards?.(chosen)}
        {error === undefined ? null : (
          <p className="hint">
            {withRouteNotMountedHintFromText(
              t?.('channelpool.loadError', { message: error }) ?? `Could not load channels: ${error}`,
              t,
            )}
            <button type="button" className="tiny" style={{ marginLeft: 'auto' }}
              onClick={retryLoad}>
              {t?.('channelpool.retry') ?? '重试'}
            </button>
          </p>
        )}
        {notice === undefined ? null : <p className="hint" role="status"><b>提示</b><span>{notice}</span></p>}
        <div className="ic-empty">
          <h2 className="ic-empty-title">还没有已登录的渠道</h2>
          <p className="ic-empty-hint">从下面挑一家登录，账号会出现在这个页面。扫码、开窗或粘贴凭据都可以，登录完成后自动回来。</p>
          <div className="ic-empty-grid">
            {entries.map(entry => (
              <button
                key={entry.channel.id}
                type="button"
                className="ic-empty-item"
                onClick={() => { setOwnActive(entry.channel.id) }}
              >
                {channelMark(entry)}
                <span className="ic-empty-name">{entry.channel.name}</span>
                <span className="ic-empty-org">{entry.channel.org}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </main>
  )

  /*
    内嵌登录：复用登录通道页原有的整套状态机（浏览器登录页 / 3 步进度 /
    2 秒轮询 / 我已完成登录 / 粘贴凭据 / Marvis 双登录路），详情列换成它。
    取消、失败后返回、登录成功都会走 onExit，退回这个渠道的详情。
  */
  const loginEntry = loginChannelId === undefined
    ? undefined
    : entries.find(entry => entry.channel.id === loginChannelId)
  if (loginEntry !== undefined) {
    return (
      <>
        {list}
        <ChannelsPage
          t={t}
          embeddedChannel={loginEntry.channel}
          onExit={() => { setLoginChannelId(undefined) }}
          onSignedIn={() => {
            invalidateProviderStatusCache()
            /*
              重新登录成功是「凭据恢复」的明确信号：这家渠道名下旧的签到失败红字
              已经过时。账号 id 在重登前后不变（`uin`/`uid` 经身份哈希），所以按
              当前这家渠道的账号 id 清掉，再回读把最新的账号态拉回来。
            */
            const signedChannelId = loginEntry.channel.id
            const signedIds = new Set(
              (entriesRef.current.find(entry => entry.channel.id === signedChannelId)?.accounts ?? [])
                .map(account => account.id),
            )
            if (signedIds.size > 0) {
              setCheckinFailed(previous => {
                if (![...previous.keys()].some(id => signedIds.has(id))) return previous
                const next = new Map(previous)
                for (const id of [...next.keys()]) if (signedIds.has(id)) next.delete(id)
                return next
              })
            }
            void load()
            setNotice(`${loginEntry.channel.name} 已接入`)
          }}
        />
        {picker}
      </>
    )
  }

  if (bound.length === 0 && wanted === '') {
    return <>{list}{emptyMain}{picker}</>
  }
  if (chosenEntry === undefined) {
    return <>{list}{emptyMain}{picker}</>
  }

  const { channel, accounts, models, facts, balances, statuses, status } = chosenEntry
  const enabledIds = enabledFor(channel.id, models)
  const isBusy = busy.has(channel.id)
  /*
    「首选」在两个体系里不是同一件事：
      · WorkBuddy 两条 lane 读插件自己 pin 在 status 文档里的行标记；
      · pack 渠道没有 preferred 字段，pick 顺序就是数组顺序，所以第一个启用
        的账号就是首选（`account.reorder` 持久化的也是这个顺序）。
    两边都从真实来源算，不在本地伪造一个标记。
  */
  const laneChannel = laneRegionOf(channel.id) !== undefined
  const preferredAccountId = laneChannel
    ? accounts.find(account => account.preferred === true)?.id
    : firstChoiceAccountId(accounts)
  const unit = creditUnitLabel(channel, t)
  const modelsEnabled = models.filter(model => enabledIds.has(model.id)).length
  const statusOf = (accountId: string): ChannelCreditStatus | undefined =>
    statuses.find(row => row.accountId === accountId)
  /*
    两条 WorkBuddy lane 的「今天签没签」只在插件自己的 status 文档里
    （`accounts[].checkin.todayCheckedIn`）。专属管理卡读的是它；KPI 也必须
    合并这一份，否则同一时刻会一边写「今日已签到」、一边写「待领 0/1」。
  */
  const lane = laneInfo?.(chosen)
  const servingAccountId = lane?.activeAccountId
  const balanceOf = (accountId: string): ChannelBalance | undefined =>
    balances.find(row => row.accountId === accountId)
  /*
    资产卡口径：账号总积分只认 `balanceAmount(balance.balance)`（与
    `balancesTotal` 同一条可用余额规则）；包只用来拆永久/临期。
    读不到余额的账号计入 0，不臆造数字。
  */
  const creditNow = Date.now()
  const creditEntries = accounts.map((account, index) => {
    const balance = balanceOf(account.id)
    return {
      id: account.id,
      name: accountDisplay(account, channel.name, index).name,
      /* 与下方 .acct 卡逐字同源：同一个 accountCreditTotal */
      total: accountCreditTotal(account, balance),
      packages: balance === undefined ? [] : balancePackages(balance.balance),
      expiresAt: account.expiresAt,
    }
  })
  const creditSummary = summarizePoolCredits(creditEntries, creditNow)
  /** 余额还在读、且一行都还没回来时才显示「…」；有一行就按已有数字画。 */
  const creditPending = chosenEntry.balancePending && balances.length === 0
  const enabledAccounts = accounts.filter(account => account.enabled !== false)
  /*
    两路来源合并：pack 的 credits.status（普通渠道）与插件 status 文档的
    accounts[].checkin（WorkBuddy 两条 lane）。少一路就会让专属卡与 KPI 打架。

    这里必须区分三态：已签 / 未签 / 未知（上游 `status: null`）。把未知算成
    「未签」正是「明明签到成功，计数还是 0/N」的来源。
  */
  const localToday = localDateKey()
  const checkinStates = enabledAccounts.map(account => checkinStateOf({
    account,
    status: statusOf(account.id),
    lane,
    confirmedDate: checkinConfirmed.get(account.id),
    today: localToday,
  }))
  const claimedToday = checkinStates.filter(state => state === 'checked-in').length
  const unknownToday = checkinStates.filter(state => state === 'unknown').length
  /* 有签到路径的渠道才画「全部领取」：pack 的 credits.claimAll，或插件自己的签到路由 */
  const canClaim = channel.credits?.claim === true || OWN_CHECKIN_CHANNELS[channel.id] !== undefined
  /* 健康 / 领取 / 刷新时间：信息中心首屏三件套，纯函数保证规则可测 */
  const health = channelHealth(accounts)
  const healthText = healthLabel(health)
  const healthTone = healthToneAttr(health)
  const claimInfo = claimState({
    claimed: claimedToday,
    enabled: enabledAccounts.length,
    canClaim,
    unknown: unknownToday,
  })
  const lastReadAt = providerStatusCache?.at ?? storedPoolOnce()?.at
  const updatedText = relativeAge(lastReadAt)
  const query = queryFor(channel.id)
  const mode = modeOf(channel.id)
  /*
    积分自动化：后台调度器（pack 的 autoCheckin）遍历**所有有账号的渠道**，
    对每一家调 `credits.claimAll` —— 不是只跑 WorkBuddy。

    所以「能签到的渠道」都该有这个开关；判据就是 canClaim
    （pack 声明了 claim，或插件自己有签到路由）。
    原来这里写死 `channel.id === 'buddy'`，是基于「只跑国内版」的旧认知。
  */
  const packChannelAuto = usesPackAutoCheckin(channel.id)
  const effectiveAutoClaim = packChannelAuto ? packAutoClaimEnabled : autoClaim
  const effectiveAutoClaimBusy = packChannelAuto ? packAutoClaimBusy : autoClaimBusy === true
  const showAutomation = canClaim && (packChannelAuto || onAutoClaim !== undefined)
  const toggleAutoClaim = async (next: boolean): Promise<void> => {
    if (!packChannelAuto) {
      onAutoClaim?.(next)
      return
    }
    if (packAutoClaimBusy) return
    setPackAutoClaimBusy(true)
    try {
      const envelope = await callPack('usage.autoCheckin', { enabled: next })
      const state = autoCheckinFrom(envelope)
      if (envelope.ok === true && state !== undefined) {
        if (mountedRef.current) setPackAutoClaimEnabled(state.enabled)
      } else if (mountedRef.current) {
        setNotice(envelope.error?.message ?? '渠道包自动签到开关保存失败')
      }
    } catch (cause: unknown) {
      if (mountedRef.current) setNotice(`渠道包自动签到开关保存失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      if (mountedRef.current) setPackAutoClaimBusy(false)
    }
  }

  /*
   * 只有 WorkBuddy 两条 lane 有「按任务运行」的调度器。
   *
   * 其它渠道（CodeArts 等）的积分来自 pack，任务体系不同；把 WorkBuddy 的
   * 任务行画到它们头上会变成「点 CodeArts 的签到跑了 WorkBuddy 的团建」。
   */
  const isRegionLane = chosen === REGION_CHANNEL_BY_REGION.cn || chosen === REGION_CHANNEL_BY_REGION.global
  const showAutomationJobs = isRegionLane && automation !== undefined && onRunAutomationJob !== undefined

  /*
    腾讯 Marvis：按 token 计，不是积分（设计稿 marvis.html）。
    banner 代替 note，kpis 换成「账号 / 今日用量 / 今日可用」，账号卡画每个账号自己的 .quota。
    没有 policies：Marvis 的请求由插件自己的适配器发，不走账号池的分配策略。
  */
  const isMarvis = channel.id === 'marvis'
  const quotaOf = (accountId: string): MarvisQuota | undefined =>
    marvisQuotas?.find(row => row.openid === accountId)
  const marvisRows = accounts
    .map(account => quotaOf(account.id))
    .filter((row): row is MarvisQuota => row !== undefined && row.error === undefined)
  const marvisUsed = marvisRows.reduce((sum, row) => sum + row.used, 0)
  const marvisAvailable = marvisRows.reduce((sum, row) => sum + row.available, 0)
  /** 今日总额度：读到的按后端，没读到的账号按每天 1,000 万算 */
  const marvisTotal = accounts.reduce((sum, account) => {
    const row = marvisQuotas?.find(quota => quota.openid === account.id)
    return sum + (row !== undefined && row.error === undefined && row.total > 0 ? row.total : MARVIS_DAILY_TOKENS)
  }, 0)
  const marvisUsedCount = marvisRows.filter(row => row.used > 0).length
  const marvisReset = marvisRows.reduce<number | undefined>((soonest, row) =>
    row.resetAt === undefined ? soonest : soonest === undefined ? row.resetAt : Math.min(soonest, row.resetAt), undefined)
  const marvisPending = marvisQuotas === undefined || (chosenEntry.balancePending && marvisRows.length === 0)
  /** 「全部刷新」：重读每个账号的 token 钱包。 */
  const refreshMarvis = async (): Promise<void> => {
    markBusy('marvis', true)
    try {
      await refreshBalances('marvis', true, true)
      if (mountedRef.current) setNotice('已刷新全部账号的 token 用量')
    } finally {
      if (mountedRef.current) markBusy('marvis', false)
    }
  }

  /*
    一键全部领取：所有有账号、且有领取路径的渠道跑一遍。

    顺序执行而不是并发：pack 的领取本身就在逐个账号之间留了间隔，十二家一起
    打过去只会更容易触发风控；按钮上显示进度，读者知道它没卡住。
  */
  const claimTargets = claimTargetsOf(entries, OWN_CHECKIN_CHANNELS, laneRegionOf)

  /** One channel's answer, without touching the page notice. */
  const claimQuietly = async (target: ClaimTarget, accountCount: number): Promise<ClaimOutcome> => {
    refreshSeq.current.invalidate(target.provider)
    if (target.kind === 'own') {
      const said = await ownCheckin(target.provider)
      if (said === undefined) {
        return { name: target.name, claimed: 0, alreadyClaimed: 0, failed: 1, credit: 0, error: '没有签到路由' }
      }
      return {
        name: target.name,
        claimed: said.ok && !said.already ? 1 : 0,
        alreadyClaimed: said.ok && said.already ? 1 : 0,
        failed: said.ok ? 0 : 1,
        credit: said.credit ?? 0,
        ...said.ok ? {} : { error: said.message },
      }
    }
    if (target.kind === 'doubao') {
      const response = await fetch(POOL_DOUBAO_AUTOMATION_PATH, {
        method: 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      const body = await response.json().catch(() => undefined) as
        | { ok?: boolean; lastClaimed?: number; lastNote?: string; error?: string }
        | undefined
      if (!response.ok || body?.ok === false) {
        return {
          name: target.name,
          claimed: 0,
          alreadyClaimed: 0,
          failed: 1,
          credit: 0,
          error: body?.error ?? `HTTP ${String(response.status)}`,
        }
      }
      const claimed = typeof body?.lastClaimed === 'number' ? body.lastClaimed : 0
      return { name: target.name, claimed, alreadyClaimed: 0, failed: 0, credit: claimed }
    }
    /*
     * lane 渠道逐个账号走插件自己的签到入口。这里不能落到下面的 pack 分支：
     * `credits.claimAll` 对 buddy 答 "unsupported provider"，而且它按 pack
     * 自己账号库里的 id 认人，本池的账号在那里一个都找不到 —— 整条 lane 会被
     * 当成「一次都没领到」或「全部失败」。
     */
    if (target.kind === 'lane') {
      const laneAccounts = entries.find(entry => entry.channel.id === target.provider)?.accounts
      return runLaneClaimAll(target, laneAccounts)
    }
    const envelope = await callPack('credits.claimAll', { provider: target.provider })
    const result = claimResultFrom(envelope)
    if (result === undefined) {
      return {
        name: target.name,
        claimed: 0,
        alreadyClaimed: 0,
        failed: Math.max(1, accountCount),
        credit: 0,
        error: envelope.error?.message ?? '领取失败',
      }
    }
    /* The pack reports one message per account; the first failure is what the
       reader needs (a ZCode captcha refusal, for example), not just a count. */
    const rows = (envelope.value as { results?: unknown } | undefined)?.results
    const firstError = Array.isArray(rows)
      ? rows
          .map(row => (row as { outcome?: { message?: unknown } } | null)?.outcome?.message)
          .find((message): message is string => typeof message === 'string' && message !== '')
      : undefined
    return {
      name: target.name,
      claimed: result.claimed,
      alreadyClaimed: result.alreadyClaimed,
      failed: result.failed,
      credit: result.totalCredit,
      ...result.failed > 0
        ? {
            error: firstError
              ?? t?.('channelpool.claimFailed', { failed: result.failed })
              ?? `${String(result.failed)} 个账号领取失败`,
          }
        : {},
    }
  }

  /**
   * Start the WorkBuddy desktop check-in in the background.
   *
   * Separate from the channel rows: those accounts live in this plugin's own
   * pool, not in the pack, and the scheduler is the only bulk path that has
   * the right pacing for them. The call only starts the pass — the page polls
   * the status document for its result.
   */
  const startBuddyCheckin = async (): Promise<string | undefined> => {
    if (effectiveAutoDisabled.includes('checkin')) {
      return '该任务已单独禁用，请先在自动化设置中开启'
    }
    try {
      const response = await fetch(POOL_AUTOMATION_RUN_PATH, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ job: 'checkin' }),
      })
      const body = await response.json().catch(() => undefined) as { started?: boolean; error?: string; reason?: string } | undefined
      if (!response.ok) return body?.error ?? `HTTP ${String(response.status)}`
      return body?.started === false ? (body.reason ?? '已在运行或本小时已跑过') : undefined
    } catch (cause: unknown) {
      return cause instanceof Error ? cause.message : String(cause)
    }
  }

  const saveAutomationSwitches = async (
    nextDisabled: readonly PoolWebAutomationJobKind[],
    nextSkipRevive: boolean,
  ): Promise<void> => {
    setAutoSwitchBusy(true)
    setLocalAutoSwitch({ disabled: [...nextDisabled], skipRevive: nextSkipRevive })
    try {
      const response = await fetch(POOL_AUTOMATION_SET_PATH, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          enabled: automation?.enabled === true,
          disabledTasks: nextDisabled,
          skipReviveBenched: nextSkipRevive,
        }),
      })
      const body = await response.json().catch(() => undefined) as { ok?: boolean; error?: string } | undefined
      if (!response.ok || body?.ok !== true) {
        throw new Error(body?.error ?? `HTTP ${String(response.status)}`)
      }
      setNotice('积分自动化任务开关已保存')
    } catch (cause: unknown) {
      setLocalAutoSwitch(undefined)
      setNotice(`保存自动化任务开关失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setAutoSwitchBusy(false)
    }
  }

  const claimEverything = async (): Promise<void> => {
    if (claimAllRunning.current) return
    if (claimTargets.length === 0) {
      setNotice(t?.('channelpool.claimAllNone') ?? '没有可领取的账号。')
      return
    }
    claimAllRunning.current = true
    setClaimAllProgress({ done: 0, total: claimTargets.length })
    const outcomes: ClaimOutcome[] = []
    try {
      /*
       * lane 渠道现在由 claimQuietly 自己逐个账号领取。同一轮里再启动一次桌面
       * 签到任务，两条路会同时领同一个账号（第二条撞「今天已签」，并发时甚至
       * 会和第一条撞上游）。所以只有本轮没有 lane 目标时才启动后台任务。
       */
      const laneHandled = claimTargets.some(target => target.kind === 'lane')
      const buddyNote = automation === undefined || laneHandled ? undefined : await startBuddyCheckin()
      for (const [index, target] of claimTargets.entries()) {
        const accountCount = entries.find(entry => entry.channel.id === target.provider)?.accounts.length ?? 1
        try {
          outcomes.push(await claimQuietly(target, accountCount))
        } catch (cause: unknown) {
          outcomes.push({
            name: target.name,
            claimed: 0,
            alreadyClaimed: 0,
            failed: 1,
            credit: 0,
            error: cause instanceof Error ? cause.message : String(cause),
          })
        }
        if (!mountedRef.current) return
        setClaimAllProgress({ done: index + 1, total: claimTargets.length })
      }
      if (!mountedRef.current) return
      const summary = summarizeClaimRun(outcomes)
      const parts: string[] = []
      if (summary.claimed + summary.alreadyClaimed > 0) {
        parts.push(t?.('channelpool.claimAllDone', {
          channels: summary.channels,
          claimed: summary.claimed,
          already: summary.alreadyClaimed,
        }) ?? `共 ${String(summary.channels)} 个渠道，新领 ${String(summary.claimed)} 个账号，今日已领 ${String(summary.alreadyClaimed)} 个。`)
      } else if (summary.skipped === 0) {
        parts.push(t?.('channelpool.claimAllNone') ?? '没有可领取的账号。')
      }
      /*
       * 活动未开放 / 上游没给结论的账号单独说。全部都是 skipped 时不能再落到
       * 「没有可领取的账号」—— 那句话读起来像渠道不存在，而这里其实是「今天
       * 没这个活动」；部分 skipped 也必须从提示里露出来，不能悄悄消失。
       */
      if (summary.skipped > 0) parts.push(`${String(summary.skipped)} 个当前没有签到活动`)
      if (summary.failures.length > 0) {
        const shown = summary.failures.slice(0, 4).map(row => `${row.name}（${row.error}）`)
        if (summary.failures.length > 4) shown.push(`等 ${String(summary.failures.length)} 个`)
        parts.push(t?.('channelpool.claimAllFailures', { list: shown.join('；') }) ?? `失败：${shown.join('；')}`)
      }
      if (buddyNote !== undefined) parts.push(`WorkBuddy 桌面签到：${buddyNote}`)
      setNotice(parts.join(' '))
      void load()
    } finally {
      claimAllRunning.current = false
      if (mountedRef.current) setClaimAllProgress(undefined)
    }
  }
  /** 「重新检测账号」：丢掉缓存，重读账号与余额。 */
  const recheck = async (provider: string): Promise<void> => {
    invalidatePoolSnapshot()
    await retryLoad()
    /*
     * 「刷新余额」是用户明确要求看现在。
     *
     * 对 lane 来说余额与签到都在 `/status` 文档里：`refreshBalances` 在 lane
     * 分支只是收尾 pending、不再发请求（见它自己的注释），所以这里必须显式
     * 走一次 `fresh` 读，否则按钮拿到的是 90 秒内的旧文档，看上去像没反应。
     */
    if (laneRegionOf(provider) !== undefined) await refreshCreditStatuses(provider, undefined, true)
    await refreshBalances(provider, true)
  }

  const managementView = (
<section className="ic-manage ic-manage-page">
          {channel.note === '' ? null : <p className="note ic-note">{channel.note}</p>}
          {/*
            WorkBuddy 两条 lane 的专属管理卡（重新检测账号 / 优先 / 停用 / 移出池子）
            收进 ⚙ 管理：前台只留通用的账号信息卡，避免同一账号出现两份。
          */}
          {regionCards?.(chosen)}
          {/* Marvis 的「资产」是 token，不是积分：口径写一行在管理页顶部，首屏靠标签行说明。 */}
          {isMarvis ? (
            <p className="note ic-note">
              {'这个渠道按 token 计，不是积分：每个账号每天 1,000 万 token，资产横幅与账号卡上的数字都是 token。'}
            </p>
          ) : null}
          {/*
            本地签名组件：四个文件是腾讯客户端自带的二进制，插件包里不带它们。
            没装过客户端就给出安装指引；缓存完成后明确告诉用户可以卸载。
          */}
          {isMarvis && marvisNative !== undefined ? (
            <div className="banner">
              <span className="banner-body">
                <span className="banner-t">
                  {marvisNative.ready
                    ? (marvisNative.source === undefined
                        ? '签名组件已就绪'
                        : (t?.('channelpool.marvisNativeReady')
                          ?? '签名组件已缓存到本地，现在可以卸载 Marvis 客户端。'))
                    : marvisNative.platform !== 'win32'
                      ? (marvisNative.reason ?? '腾讯 Marvis 本地签名组件目前仅支持 Windows 端')
                      : '本地签名组件未就绪'}
                </span>
                {marvisNative.ready ? null : (
                  <span className="banner-d">
                    {marvisNative.platform !== 'win32'
                      ? '非 Windows 端没有原生组件：auto / native 会在发出前中止并提示；不会使用随机票。'
                      : (t?.('channelpool.marvisNativeMissing')
                        ?? '请先安装一次腾讯 Marvis 客户端（无需打开）。本插件登录并缓存组件后，即可把它卸载。')}
                  </span>
                )}
                {marvisNative.ready || marvisNative.platform !== 'win32' ? null : (
                  <span
                    className="banner-d"
                    style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 4 }}
                  >
                    <span>
                      {marvisNative.missing.length === 0 ? '' : `缺少：${marvisNative.missing.join(' / ')}`}
                    </span>
                    <button
                      type="button"
                      className="tiny"
                      disabled={marvisNativeChecking}
                      onClick={() => {
                        setMarvisNativeChecking(true)
                        void readMarvisNative(true).then((next) => {
                          if (!mountedRef.current) return
                          setMarvisNative(next)
                          setMarvisNativeChecking(false)
                        })
                      }}
                    >
                      {marvisNativeChecking
                        ? (t?.('channelpool.marvisNativeChecking') ?? '检测中…')
                        : (t?.('channelpool.marvisNativeRecheck') ?? '重新检测')}
                    </button>
                  </span>
                )}
                {marvisNative.ready && marvisNative.dir !== '' ? (
                  <span className="banner-d">{`缓存目录：${marvisNative.dir}`}</span>
                ) : null}
              </span>
            </div>
          ) : null}

          {/*
            Marvis 首行改写：off（默认）不改写；always 每个请求改写；blocked 为兼容旧设置的别名（等同 off）。
            首行文本仅对「每个请求都改写」生效；4100406 不做首行兜底重发。
          */}
          {isMarvis && marvisFirstLine !== undefined ? (
            <div className="banner">
              <span className="banner-body">
                <span className="banner-t">
                  {t?.('channelpool.marvisFirstLine') ?? 'Marvis 系统提示首行'}
                </span>
                <span
                  className="banner-d"
                  style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 4 }}
                >
                  <select
                    className="tiny"
                    aria-label={t?.('channelpool.marvisFirstLine') ?? 'Marvis 系统提示首行'}
                    value={marvisFirstLine.mode}
                    disabled={isBusy}
                    onChange={(event) => {
                      const mode = event.target.value
                      if (mode !== 'off' && mode !== 'blocked' && mode !== 'always') return
                      setMarvisFirstLine({ ...marvisFirstLine, mode })
                      void saveMarvisFirstLine({ mode }).then((next) => {
                        if (next !== undefined && mountedRef.current) setMarvisFirstLine(next)
                      })
                    }}
                  >
                    <option value="off">{t?.('channelpool.marvisFirstLineOff') ?? '不改写'}</option>
                    <option value="blocked">
                      {t?.('channelpool.marvisFirstLineBlocked') ?? '兼容旧配置（等同不改写，不重发）'}
                    </option>
                    <option value="always">
                      {t?.('channelpool.marvisFirstLineAlways') ?? '每个请求都改写'}
                    </option>
                  </select>
                  <input
                    className="tiny"
                    type="text"
                    value={marvisFirstLine.text}
                    placeholder={marvisFirstLine.effective}
                    aria-label={t?.('channelpool.marvisFirstLine') ?? 'Marvis 系统提示首行'}
                    style={{ minWidth: 280, flex: '1 1 280px' }}
                    disabled={isBusy}
                    onChange={(event) => { setMarvisFirstLine({ ...marvisFirstLine, text: event.target.value }) }}
                    onBlur={(event) => {
                      const text = event.target.value
                      void saveMarvisFirstLine({ text }).then((next) => {
                        if (next !== undefined && mountedRef.current) setMarvisFirstLine(next)
                      })
                    }}
                  />
                </span>
                <span className="banner-d">
                  {t?.('channelpool.marvisFirstLineHint', { line: marvisFirstLine.effective })
                    ?? `首行文本（仅「每个请求都改写」生效；留空用内置默认句）：${marvisFirstLine.effective}`}
                </span>
                {/*
                  uskey 生成方式：auto / native；旧设置里的 local 按 auto 处理。
                  状态文字来自后端实际探测结果；本地生成会明确提示「上游通常会以 4100404 拒绝」，
                  不让用户误以为本地票等同于官方 SDK 现签。
                */}
                <span
                  className="banner-d"
                  style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 4 }}
                >
                  <span>{t?.('channelpool.marvisUskeyMode') ?? 'Marvis uskey 生成方式'}</span>
                  <select
                    className="tiny"
                    aria-label={t?.('channelpool.marvisUskeyMode') ?? 'Marvis uskey 生成方式'}
                    value={marvisFirstLine.uskeyMode}
                    disabled={isBusy}
                    onChange={(event) => {
                      const uskeyMode = event.target.value
                      if (uskeyMode !== 'auto' && uskeyMode !== 'native') return
                      setMarvisFirstLine({ ...marvisFirstLine, uskeyMode })
                      void saveMarvisFirstLine({ uskeyMode }).then((next) => {
                        if (next !== undefined && mountedRef.current) setMarvisFirstLine(next)
                      })
                    }}
                  >
                    <option value="auto">
                      {t?.('channelpool.marvisUskeyAuto') ?? '自动（仅原生组件；缺失时中止并诊断）'}
                    </option>
                    <option value="native">{t?.('channelpool.marvisUskeyNative') ?? '仅原生组件'}</option>
                  </select>
                  {marvisFirstLine.uskey === undefined ? null : marvisFirstLine.uskey.active === 'native' ? (
                    <span>
                      {t?.('channelpool.marvisUskeyActiveNative', { dir: marvisFirstLine.uskey.nativeDir })
                        ?? `当前：原生组件现签（${marvisFirstLine.uskey.nativeDir}）`}
                    </span>
                  ) : (
                    <span>
                      {t?.('channelpool.marvisUskeyUnavailable', { reason: marvisFirstLine.uskey.reason })
                        ?? `当前：无法使用原生出票（${marvisFirstLine.uskey.reason}），请求会在发出前中止`}
                    </span>
                  )}
                </span>
                <span
                  className="banner-d"
                  style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 4 }}
                >
                  <span>单号软上限轮换</span>
                  <select
                    className="tiny"
                    aria-label="Marvis 单号软上限轮换阈值"
                    value={String(marvisFirstLine.softCapTokens)}
                    disabled={isBusy}
                    onChange={(event) => {
                      const nextCap = Number(event.target.value)
                      if (!Number.isFinite(nextCap) || nextCap < 0) return
                      setMarvisFirstLine({ ...marvisFirstLine, softCapTokens: nextCap })
                      void saveMarvisFirstLine({ softCapTokens: nextCap }).then((next) => {
                        if (next !== undefined && mountedRef.current) setMarvisFirstLine(next)
                      })
                    }}
                  >
                    <option value="0">关闭（按顺序故障转移）</option>
                    <option value="2000000">200 万 token 后切换</option>
                    <option value="4000000">400 万 token 后切换</option>
                    <option value="6000000">600 万 token 后切换</option>
                    <option value="8000000">800 万 token 后切换</option>
                  </select>
                  <span>
                    {marvisFirstLine.softCapTokens > 0
                      ? `单号用满 ${wanDigits(marvisFirstLine.softCapTokens)} 万 token 自动切下一个，全员达标后轮询剩余额度`
                      : '未设置软上限，多账号按顺序使用并在限流/风控/满额时自动切换'}
                  </span>
                </span>
              </span>
            </div>
          ) : null}
          <div className="ic-policies">
          <div className="policy">
            <span className="policy-k">
              {t?.('channelpool.usageMode') ?? '账号使用方式'}
              {modeIsOwn(channel.id) ? '' : '（跟随全局）'}
            </span>
            <div className="seg ic-seg">
              {MODE_ORDER.map(option => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={mode === option}
                  disabled={usageBusy}
                  onClick={() => { void setChannelMode(channel.id, option) }}
                >
                  {MODE_LABEL[option](t)}
                </button>
              ))}
            </div>
            <span className="policy-hint">
              {accounts.length <= 1
                ? '这个渠道只有一个账号，使用方式不影响选号。'
                : modeHint(t, mode)}
            </span>
          </div>
          {!showAutomation ? null : (
            <div className="policy">
              <span className="policy-k">{t?.('channelpool.autoClaim') ?? '积分自动化'}</span>
              <div className="policy-v">
                <button
                  type="button"
                  role="switch"
                  className="sw"
                  aria-checked={effectiveAutoClaim === true}
                  aria-label={t?.('channelpool.autoClaim') ?? '积分自动化'}
                  disabled={effectiveAutoClaimBusy || (packChannelAuto && effectiveAutoClaim === undefined)}
                  onClick={() => { void toggleAutoClaim(effectiveAutoClaim !== true) }}
                />
              </div>
              <span className="policy-hint">
                {packChannelAuto
                  ? '渠道包全局自动签到（auto-checkin.json），对所有支持签到的渠道包渠道生效；与 WorkBuddy 调度器开关相互独立。'
                  : (t?.('channelpool.autoClaimHint') ?? '开着就会在后台领每天的积分，不用手动点。')}
              </span>
              {/*
                按任务运行（#222 的界面部分）。

                3.0 重做时这一整块连同 `runAutomationJob` 的调用一起丢了，卡片只剩
                「立即执行」整轮；后端其实一直支持 `{ job }` 与 `force`。这里按任务
                各给一行：名称、今日结果、计划时间、上次执行时间，以及两个动作按钮
                （运行 / 强制重跑）。Force 是每行独立的动作，不存在「全局开关忘了关
                导致别的任务被强制」的状态；普通运行从不携带 force。
              */}
              {!showAutomationJobs ? null : (
                <div className="facts">
                  {/*
                    标题与说明各自成行：`.tiny` 是 `white-space: nowrap` 的按钮样式，
                    用它装这段中文说明会把 194px 宽的详情列撑出横向滚动（700px 窗口
                    实测 row scrollWidth 332 > clientWidth 194）。`.policy-hint` 是
                    设计稿里本来就有的换行提示样式。
                  */}
                  <span className="policy-k">{t?.('row.autoJobsTitle') ?? '自动化任务'}</span>
                  <span className="policy-hint">
                    {t?.('row.autoJobsHint') ?? '每项独立运行；「强制重跑」会忽略本小时已执行的保护。'}
                  </span>
                  <span className="policy-hint">清空小时数组不会关闭任务，请使用上方单独开关。</span>
                  {POOL_AUTOMATION_JOB_KINDS.map(kind => {
                    const off = effectiveAutoDisabled.includes(kind)
                    const riskText = kind === 'tasks'
                      ? '高风险：含真实对话与改皮肤，风控期建议禁用'
                      : kind === 'report'
                        ? '中高风险：上报合成活跃事件'
                        : kind === 'checkin'
                          ? '中风险：AT 临期可能触发 RT 轮换'
                          : '低风险：非对话任务'
                    return (
                      <label className="row" key={`auto-sw-${kind}`}>
                        <input
                          type="checkbox"
                          checked={!off}
                          disabled={autoSwitchBusy}
                          onChange={() => {
                            void saveAutomationSwitches(toggleAutomationDisabled(effectiveAutoDisabled, kind), effectiveSkipRevive)
                          }}
                        />
                        <span>{`${t?.(`row.autoJob_${kind}`) ?? kind} · ${riskText}`}</span>
                        {off ? <span className="chip">已禁用</span> : null}
                      </label>
                    )
                  })}
                  <label className="row">
                    <input
                      type="checkbox"
                      checked={effectiveSkipRevive}
                      disabled={autoSwitchBusy}
                      onChange={() => { void saveAutomationSwitches(effectiveAutoDisabled, !effectiveSkipRevive) }}
                    />
                    <span>跳过冷却号积分探测（reviveBenched：勾选后任务前不再探测冷却号）</span>
                  </label>
                  {POOL_AUTOMATION_JOB_KINDS.map(kind => {
                    const state = automation.jobs[kind]
                    const chip = automationJobChip(t, state)
                    const off = effectiveAutoDisabled.includes(kind)
                    const busy = automation.runInProgress || automationJob !== undefined
                    const thisRow = automationJob?.job === kind
                    return (
                      <div className="row" key={kind}>
                        <span className="chip" data-tone={chip.tone}>{chip.text}</span>
                        <span>{t?.(`row.autoJob_${kind}`) ?? kind}</span>
                        {off ? <span className="chip">已禁用</span> : null}
                        {/* Plain span: a nowrap `.tiny` cannot wrap the schedule+time text. */}
                        <span>
                          {off
                            ? '已单独禁用'
                            : `${automationScheduleText(t, automationHoursOf(automation, kind))} · ${automationLastRunText(t, state)}`}
                        </span>
                        <span className="sec-actions">
                          {off ? (
                            <button
                              type="button"
                              className="tiny"
                              disabled
                              title="该任务已单独禁用，请先在自动化设置中开启"
                            >
                              已禁用
                            </button>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="tiny"
                                disabled={busy}
                                title={t?.('row.autoRunHint') ?? '只运行这一项；本小时已执行过时不会重复执行'}
                                onClick={() => { onRunAutomationJob(kind, false) }}
                              >
                                {thisRow && automationJob?.force !== true
                                  ? (t?.('row.autoRunning') ?? 'Running…')
                                  : (t?.('row.autoRun') ?? 'Run now')}
                              </button>
                              <button
                                type="button"
                                className="tiny"
                                disabled={busy}
                                title={t?.('row.autoForceHint') ?? '忽略本小时已执行的保护，强制再跑一次'}
                                onClick={() => { onRunAutomationJob(kind, true) }}
                              >
                                {thisRow && automationJob?.force === true
                                  ? (t?.('row.autoRunning') ?? 'Running…')
                                  : (t?.('row.autoForce') ?? 'Force run')}
                              </button>
                            </>
                          )}
                        </span>
                      </div>
                    )
                  })}
                </div>
              )}
              {/*
                整轮入口保留在底部：一个按钮跑完所有任务，语义与以前完全一致
                （脚本仍然提交 `{ job: 'all' }`，不带 force）。
              */}
              <div className="row">
                <span className="sec-actions">
                  <button
                    type="button"
                    className="tiny"
                    disabled={autoClaimRunning === true}
                    title={t?.('channelpool.autoClaimRunHint') ?? '立刻跑一轮领取，不用等到预定时间'}
                    onClick={() => { onAutoClaimRun?.() }}
                  >
                    {autoClaimRunning === true
                      ? (t?.('channelpool.autoClaimRunning') ?? '领取中…')
                      : (t?.('row.autoRunAll') ?? '立即执行全部任务')}
                  </button>
                </span>
              </div>
            </div>
          )}
          </div>
        </section>
  )
  /**
    管理子视图：详情列整体切换，不与资产卡/账号/模型同屏。

    Marvis 以前是唯一的例外（管理开关对它不生效）：签名组件、首行改写、uskey
    方式、软上限轮换这些极低频设置平铺在正文里，顶栏连 ⚙ 管理 都没有。结果是
    同一条「渠道详情」在 Marvis 上比 Trae 多出几块常驻大框、顶栏少一颗按钮。
    现在这些设置搬进管理页，入口与其它渠道一致。
  */
  if (manageOpen) {
    return (
      <>
        {list}
        <main className="main dsm-xdpool-cpool dsm-xdpool-regions" aria-label={t?.('channelpool.title') ?? 'Channels'}>
          <header className="mhead ic-mhead">
            <div className="mhead-title ic-mhead-title">
              <span className="mhead-name">{channel.name}</span>
              <span className="pill" data-tone="warn">渠道管理</span>
            </div>
            <div className="mhead-actions ic-mhead-actions">
              <button type="button" className="btn" onClick={() => { setManageOpen(false) }}>
                {'← 返回'}
              </button>
            </div>
          </header>
          <div className="mbody">{managementView}</div>
        </main>
      </>
    )
  }

  return (
    <>
    {list}
    <main className="main dsm-xdpool-cpool dsm-xdpool-regions" aria-label={t?.('channelpool.title') ?? 'Channels'}>
      {/*
        信息中心头部：只回答「这家还行不行」。健康状态按账号的真实过期/停用判定，
        不再用「有账号 = 绿色已连接」那种会把过期渠道画成健康的假前提。
        管理项收进 ⚙ / ⋯，首屏只留名字、归属、状态与一次轻量的更新时间。
      */}
      <header className="mhead ic-mhead">
        <div className="mhead-title ic-mhead-title">
          <span className="mhead-name">{channel.name}</span>
          <span className="mhead-org">
            {channel.domain === undefined || channel.domain === '' ? channel.org : `${channel.org} · ${channel.domain}`}
          </span>
          <span className="pill" data-tone={healthTone}>{healthText}</span>
          {updatedText === undefined ? null : (
            <span className="ic-updated" title="上次成功读取渠道状态的时间（本机）">{`更新于 ${updatedText}`}</span>
          )}
        </div>
        <div className="mhead-actions ic-mhead-actions">
          <button
            type="button"
            className="ic-btn"
            aria-expanded={manageOpen}
            onClick={() => {
              setActionsOpen(false)
              setManageOpen(open => !open)
            }}
          >
            <span aria-hidden="true">⚙</span>{manageOpen ? '收起管理' : '管理'}
          </button>
          <div className="ic-actions">
            <button
              ref={actionsButtonRef}
              type="button"
              className="ic-btn"
              aria-haspopup="menu"
              aria-expanded={actionsOpen}
              onClick={toggleActions}
            >
              <span aria-hidden="true">⋯</span>操作
            </button>
            {!actionsOpen ? null : (
              <div className="ic-menu" role="menu" data-align={actionsAlign}>
                {/* 这行保持 `onClick={() => { void recheck(channel.id) }}` 原样：
                    account-rescan-wiring 用这段源码确认「刷新余额」仍然接在本地重读上。 */}
                <button
                  type="button"
                  className="ic-menu-item"
                  role="menuitem"
                  onClick={() => { void recheck(channel.id) }}
                >
                  刷新余额
                </button>
                <button
                  type="button"
                  className="ic-menu-item"
                  role="menuitem"
                  disabled={claimTargets.length === 0 || claimAllProgress !== undefined}
                  onClick={() => { setActionsOpen(false); void claimEverything() }}
                >
                  {claimAllProgress === undefined
                    ? (t?.('channelpool.claimAllNow') ?? '一键全部领取')
                    : (t?.('channelpool.claimAllRunning', {
                        done: claimAllProgress.done,
                        total: claimAllProgress.total,
                      }) ?? `正在领取 ${String(claimAllProgress.done)}/${String(claimAllProgress.total)}…`)}
                </button>
                {isMarvis ? (
                  <button
                    type="button"
                    className="ic-menu-item"
                    role="menuitem"
                    disabled={isBusy}
                    onClick={() => { setActionsOpen(false); void refreshMarvis() }}
                  >
                    刷新用量
                  </button>
                ) : null}
                {ONBOARDING_CHANNELS.has(channel.id) ? (
                  <button
                    type="button"
                    className="ic-menu-item"
                    role="menuitem"
                    disabled={isBusy}
                    onClick={() => { setActionsOpen(false); void claimOnboarding(channel.id, enabledAccounts) }}
                  >
                    {t?.('channelpool.onboarding') ?? '领取一次性奖励'}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="ic-menu-item"
                  role="menuitem"
                  onClick={() => { setActionsOpen(false); setLoginChannelId(channel.id) }}
                >
                  {t?.('chan.login') ?? '添加账号'}
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      <div className="mbody">
        {banner}
        {error === undefined ? null : (
          <p className="hint">
            {withRouteNotMountedHintFromText(
              t?.('channelpool.loadError', { message: error }) ?? `Could not load channels: ${error}`,
              t,
            )}
            <button type="button" className="tiny" style={{ marginLeft: 'auto' }}
              onClick={retryLoad}>
              {t?.('channelpool.retry') ?? '重试'}
            </button>
          </p>
        )}
        {notice === undefined ? null : <p className="hint" role="status"><b>提示</b><span>{notice}</span></p>}

        {/*
          信息中心资产横幅：与其它渠道同一骨架（.ic-asset：一个主数字 + 三个指标）。

          Marvis 的「资产」是 token：今日可用是主数字，今日用量 / 每日总量 /
          重置倒计时是三个指标。不画逐账号展开表 —— 每个账号自己的用量条
          就在下面的账号卡上，重复一份只会让首屏变长。
        */}
        {isMarvis ? (
          <section className="ic-asset" data-static="true">
            <div className="ic-asset-head">
              <span className="ic-asset-main">
                <span className="ic-asset-k">今日可用</span>
                <span className="ic-asset-total num">
                  {marvisPending ? '…' : marvisRows.length === 0 ? '—' : wanDigits(marvisAvailable)}
                </span>
                <span className="ic-asset-unit">{`/ ${wanDigits(marvisTotal)} 万 token`}</span>
              </span>
              <span className="ic-asset-metrics">
                <span className="ic-asset-metric">
                  <span className="ic-asset-mk">今日用量</span>
                  <b className="ic-asset-mv num">
                    {marvisPending ? '…' : `${groupDigits(marvisUsed)} token`}
                  </b>
                </span>
                <span className="ic-asset-metric">
                  <span className="ic-asset-mk">已用账号</span>
                  <b className="ic-asset-mv num">
                    {marvisPending
                      ? '…'
                      : marvisRows.length === 0
                        ? '未读到'
                        : `${String(marvisUsedCount)}/${String(marvisRows.length)}`}
                  </b>
                </span>
                <span className="ic-asset-metric">
                  <span className="ic-asset-mk">重置</span>
                  <b className="ic-asset-mv" title={marvisResetTitle(marvisReset)}>
                    {marvisResetText(marvisReset)}
                  </b>
                </span>
              </span>
            </div>
          </section>
        ) : (
          /*
            唯一一张通栏资产卡。总积分是主数字；永久/临期/最近过期是
            纯数字指标。点整卡展开逐账号对账，不在这里放操作按钮。
          */
          <section className="ic-asset" data-open={creditsOpen ? 'true' : undefined}>
            <button type="button" className="ic-asset-head"
              aria-expanded={creditsOpen}
              disabled={accounts.length === 0}
              onClick={() => { if (accounts.length > 0) setCreditsOpen(open => !open) }}>
              <span className="ic-asset-main">
                <span className="ic-asset-k">渠道积分资产</span>
                <span className="ic-asset-total num">
                  {creditPending
                    ? (t?.('channelpool.balanceLoading') ?? '…')
                    : amount(creditSummary.total)}
                </span>
                <span className="ic-asset-unit">{unit}</span>
              </span>
              <span className="ic-asset-metrics">
                <span className="ic-asset-metric">
                  <span className="ic-asset-mk">永久</span>
                  <b className="ic-asset-mv num">
                    {creditPending ? '…' : amount(creditSummary.permanent)}
                  </b>
                </span>
                <span className="ic-asset-metric">
                  <span className="ic-asset-mk">临期</span>
                  <b className="ic-asset-mv num">
                    {creditPending ? '…' : amount(creditSummary.expiring)}
                  </b>
                </span>
                <span className="ic-asset-metric"
                  data-tone={creditExpiryTone(creditSummary.nearestExpiry?.daysLeft)}>
                  <span className="ic-asset-mk">最近过期</span>
                  <b className="ic-asset-mv num">
                    {creditPending ? '…' : creditNearestText(creditSummary.nearestExpiry)}
                  </b>
                </span>
              </span>
              {accounts.length === 0 ? null : (
                <span className="ic-asset-caret" aria-hidden="true">{creditsOpen ? '▴' : '▾'}</span>
              )}
            </button>
            {creditsOpen && accounts.length > 0 ? (
              <div className="ic-asset-table">
                <div className="ic-asset-row ic-asset-th">
                  <span>账号</span><span>总积分</span><span>永久</span><span>临期</span><span>最近过期</span>
                </div>
                {creditSummary.accounts.map(row => (
                  <div className="ic-asset-row" key={row.id}>
                    <span className="ic-asset-acct" title={row.name}>{row.name}</span>
                    <span className="num ic-asset-total-cell" data-label="总积分">{amount(row.total)}</span>
                    <span className="num ic-asset-perm" data-label="永久">{amount(row.permanent)}</span>
                    <span className="num ic-asset-exp" data-label="临期">{amount(row.expiring)}</span>
                    <span className="num ic-asset-near" data-label="最近过期"
                      data-tone={creditExpiryTone(row.nearestExpiry?.daysLeft)}>
                      {creditNearestText(row.nearestExpiry)}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
          </section>
        )}

        {/* 只读标签行：策略 / 自动签 / 今日已签；Marvis 换成口径与软上限说明 */}
        {isMarvis ? (
          <div className="ic-chips">
            <span className="ic-chip">按 token 计，不是积分</span>
            <span className="ic-chip">{`每账号 ${wanDigits(MARVIS_DAILY_TOKENS)} 万 token / 天`}</span>
            <span className="ic-chip"
              data-tone={marvisPending || marvisRows.length === 0 ? 'warn' : undefined}>
              {marvisRows.length === 0
                ? (marvisPending ? '正在读取各账号用量…' : '用量还没读到')
                : marvisUsedCount === 0
                  ? `${String(marvisRows.length)} 个账号都还没用`
                  : `${String(marvisUsedCount)}/${String(marvisRows.length)} 个账号今日已用`}
            </span>
            {(marvisFirstLine?.softCapTokens ?? 0) > 0 ? (
              <span className="ic-chip">
                {`软上限 ${wanDigits(marvisFirstLine?.softCapTokens ?? 0)} 万 / 号`}
              </span>
            ) : (
              <span className="ic-chip">未设软上限</span>
            )}
          </div>
        ) : (
          <div className="ic-chips">
            <span className="ic-chip">
              {`策略：${MODE_LABEL[mode](t)}${modeIsOwn(channel.id) ? '' : '（跟随全局）'}`}
            </span>
            {showAutomation ? (
              <span
                className="ic-chip"
                title={packChannelAuto
                  ? '渠道包全局自动签到开关（auto-checkin.json / usage.autoCheckin）'
                  : 'WorkBuddy 调度器自动签到开关（DSH automation）'}
              >
                {autoClaimChipText(effectiveAutoClaim)}
              </span>
            ) : null}
            {canClaim && enabledAccounts.length > 0 && claimInfo.tone !== 'none' ? (
              claimInfo.tone === 'done' ? (
                <span className="ic-chip" data-tone="ok" title="所有启用账号今日都已签到">
                  {`今日已签 ${String(claimInfo.claimed)}/${String(claimInfo.total)}`}
                </span>
              ) : claimInfo.tone === 'unknown' ? (
                /*
                 * 剩下的账号读不出状态：不是“没签”，所以既不能显示成已签，
                 * 也不能混进“今日未签 N 个”里 —— 单独标出来。
                 */
                <span className="ic-chip" data-tone="warn"
                  title={`${String(claimInfo.claimed)} 个已签到，${String(claimInfo.unknown)} 个状态未知（上游没有返回签到状态）`}
                >
                  {`今日签到 ${String(claimInfo.claimed)}/${String(claimInfo.total)} · ${String(claimInfo.unknown)} 未知`}
                </span>
              ) : (
                <span className="ic-chip" data-tone="warn"
                  title={claimInfo.unknown > 0
                    ? `还有 ${String(claimInfo.left)} 个账号今日未签到，${String(claimInfo.unknown)} 个状态未知`
                    : `还有 ${String(claimInfo.left)} 个账号今日未签到`}
                >
                  {`今日签到 ${String(claimInfo.claimed)}/${String(claimInfo.total)}${
                    claimInfo.unknown > 0 ? ` · ${String(claimInfo.unknown)} 未知` : ''}`}
                </span>
              )
            ) : null}
          </div>
        )}

        {/* ---------- 账号（Marvis：每个账号自己的 token 用量） ---------- */}
        {isMarvis ? (
          <section className="sec ic-sec" aria-label={t?.('channelpool.statAccounts') ?? '账号'}>
            <div className="sec-head">
              <span className="sec-title">账号</span>
              <span className="sec-n num">{String(accounts.length)}</span>
              {accounts.length === 0 ? null : (
                /* 常驻入口：添加账号不再只藏在「⋯ 操作」里。 */
                <span className="sec-actions">
                  <button type="button" className="ic-btn"
                    aria-label={t?.('chan.login') ?? '添加账号'}
                    onClick={() => { setLoginChannelId(channel.id) }}>
                    <span aria-hidden="true">+</span>{t?.('chan.login') ?? '添加账号'}
                  </button>
                </span>
              )}
            </div>
            {accounts.length === 0 ? (
              <button type="button" className="ic-models-empty"
                onClick={() => { setLoginChannelId(channel.id) }}>
                暂未添加账号 · 点击添加账号
              </button>
            ) : (
              <div className="accts ic-accts">
                {accounts.map((account, index) => {
                  const quota = quotaOf(account.id)
                  const shown = accountDisplay(account, channel.name, index)
                  const name = shown.name
                  const deleteKey = `${channel.id}:${account.id}`
                  /* 总量：后端读到就用后端的；没读到按每天 1,000 万，用量条照样画出刻度 */
                  const total = quota !== undefined && quota.error === undefined && quota.total > 0 ? quota.total : MARVIS_DAILY_TOKENS
                  const usedPct = total > 0 && quota !== undefined
                    ? Math.max(0, Math.min(100, Math.round(quota.used / total * 100)))
                    : 0
                  /* 剩不到一成就换警示色：今天快用完了 */
                  const low = quota !== undefined && quota.error === undefined && total > 0
                    && quota.available / total < 0.1
                  /* 软上限：单号用满这么多 token 就轮到下一个号 */
                  const softCap = marvisFirstLine?.softCapTokens ?? 0
                  const deleteArmed = armedDelete === deleteKey
                  const deleting = deletingKey === deleteKey
                  /*
                    三态：查询失败 / 今日已满（或已过软上限）/ 正常。
                    「读取中」只在确实还没读到用量时出现 —— 读不到余额的号
                    不许画成「正常」，那会让人以为它没事。
                  */
                  const stateTone = quota?.error !== undefined || quota === undefined
                    ? 'off'
                    : total > 0 && quota.used >= total ? 'err' : 'ok'
                  const stateText = quota?.error !== undefined
                    ? '查询失败'
                    : quota === undefined
                      ? (marvisPending ? '读取中' : '用量未读到')
                      : total > 0 && quota.used >= total
                        ? '今日已满'
                        : softCap > 0 && quota.used >= softCap ? `已满 ${wanDigits(softCap)} 万` : '正常'
                  return (
                    <article key={account.id} className="acct ic-acct"
                      data-menu={accountMenuKey === deleteKey ? 'true' : undefined}>
                      {/*
                        液位条与积分卡同一套骨架，但刻度是「今天已经用掉多少」：
                        Marvis 的额度每天重新发，用满就没了。剩不到一成换琥珀色。
                      */}
                      <span className="ic-acct-gauge" aria-hidden="true">
                        {usedPct > 0 ? (
                          <span className={low ? 'ic-acct-gauge-exp' : 'ic-acct-gauge-perm'}
                            style={{ width: `${String(Math.max(usedPct, 1))}%` }} />
                        ) : null}
                      </span>
                      <div className="ic-acct-body">
                        <div className="acct-head ic-acct-head">
                          <span className="acct-dot" aria-hidden="true"
                            style={quota?.error === undefined
                              ? (quota !== undefined && total > 0 && quota.used >= total
                                ? { background: 'var(--danger)' }
                                : undefined)
                              : { background: 'var(--warn)' }} />
                          <span className="acct-name" title={shown.full}>{name}</span>
                          {shown.tail === undefined ? null : (
                            <span className="num" style={{ fontSize: 'var(--fs-xs)', color: 'var(--faint)', flex: '0 0 auto' }}>
                              {`…${shown.tail}`}
                            </span>
                          )}
                          <span className="ic-acct-state" data-tone={stateTone}
                            title={quota?.error === undefined ? undefined : quota.error}>
                            {stateText}
                          </span>
                          {/* 没有启停开关：⋯ 自己靠右钉住（其它渠道由 .sw 的 margin-left:auto 顶开） */}
                          <div className="ic-acct-menu-wrap" style={{ marginLeft: 'auto' }}>
                            <button type="button" className="ic-acct-menu-btn"
                              aria-haspopup="menu"
                              aria-expanded={accountMenuKey === deleteKey}
                              aria-label={`${name} 的操作`}
                              title="账号操作"
                              onClick={event => { toggleAccountMenu(event, deleteKey) }}>
                              ⋯
                            </button>
                            {accountMenuKey !== deleteKey ? null : (
                              <div className="ic-acct-menu" role="menu" data-align={accountMenuAlign}>
                                {/* 单号刷新只重读这一个账号的 token 钱包，不动其它账号 */}
                                <button type="button" role="menuitem" className="ic-acct-menu-item"
                                  disabled={isBusy}
                                  onClick={() => {
                                    setAccountMenuKey(null)
                                    void accountAction(channel.id, account.id, 'refresh')
                                  }}>
                                  刷新用量
                                </button>
                                <button type="button" role="menuitem" className="ic-acct-menu-item"
                                  disabled={isBusy}
                                  onClick={() => {
                                    setAccountMenuKey(null)
                                    void accountAction(channel.id, account.id, 'refreshToken')
                                  }}>
                                  刷新登录态
                                </button>
                                <button type="button" role="menuitem"
                                  className="ic-acct-menu-item ic-acct-menu-danger"
                                  data-delete-key={deleteKey}
                                  data-armed={deleteArmed ? 'true' : undefined}
                                  disabled={isBusy || deleting}
                                  title="从账号池移出（需要时可以重新登录加回来）"
                                  onBlur={() => { if (deleteArmed) clearArmedDelete() }}
                                  onClick={() => {
                                    const confirming = deleteArmed
                                    handleDeleteClick(channel.id, account.id)
                                    if (confirming) setAccountMenuKey(null)
                                  }}>
                                  {deleting ? '删除中…' : deleteArmed ? '确认删除' : '删除'}
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                        {quota?.error !== undefined ? (
                          <div className="ic-acct-warn" title={quota.error}>{quota.error}</div>
                        ) : (
                          <div className="ic-acct-line2">
                            <span className="ic-acct-balance num">
                              {quota === undefined ? (marvisPending ? '…' : '—') : wanDigits(quota.used)}
                            </span>
                            <span className="ic-acct-unit">{`/ ${wanDigits(total)} 万 token`}</span>
                            <span className="ic-acct-sep" aria-hidden="true">·</span>
                            <span className="ic-acct-expiry" title={marvisResetTitle(quota?.resetAt)}>
                              {marvisResetText(quota?.resetAt)}
                            </span>
                            <span className="ic-acct-sep" aria-hidden="true">·</span>
                            <span className="ic-acct-expiry">Marvis 令牌</span>
                          </div>
                        )}
                      </div>
                    </article>
                  )
                })}
              </div>
            )}
          </section>
        ) : (
        <section className="sec ic-sec" aria-label={t?.('channelpool.statAccounts') ?? '账号'}>
          <div className="sec-head">
            <span className="sec-title">{t?.('channelpool.accountsTitle') ?? '账号'}</span>
            <span className="sec-n num">{String(accounts.length)}</span>
            {accounts.length === 0 ? null : (
              /* 常驻入口：与「⋯ 操作 → 添加账号」同一动作，同一个登录流程。 */
              <span className="sec-actions">
                <button type="button" className="ic-btn"
                  aria-label={t?.('chan.login') ?? '添加账号'}
                  onClick={() => { setLoginChannelId(channel.id) }}>
                  <span aria-hidden="true">+</span>{t?.('chan.login') ?? '添加账号'}
                </button>
              </span>
            )}
          </div>
          {/*
            #178：账号数比预期少时，先解释哪些凭据文件没读出来、为什么。
            `key-rotated`、`encrypted` 与 `key-probe-incomplete` 是三种不同
            处置（重新登录、启动桌面端、修复未能应答的桌面端后重试），混成
            一句「启动一次 WorkBuddy 才能取到密钥」正是这条 issue 报的误导。
          */}
          {chosenEntry.skippedFiles === undefined || chosenEntry.skippedFiles.length === 0 ? null : (
            <p className="hint" role="status">
              {t?.('row.skippedFiles', { count: chosenEntry.skippedFiles.length })
                ?? `有 ${String(chosenEntry.skippedFiles.length)} 个凭据文件读不出来`}
              {chosenEntry.skippedFiles.slice(0, 3).map(file => (
                <span key={file.file}>
                  {` · ${file.file}（${t?.(skippedFileReasonKey(file.reason)) ?? file.reason}）`}
                </span>
              ))}
              {chosenEntry.skippedFiles.length > 3 ? <span> · …</span> : null}
            </p>
          )}
          {chosenEntry.balanceError === undefined ? null : (
            <p className="hint" role="status">{chosenEntry.balanceError}</p>
          )}
          {accounts.length === 0 ? (
            <button type="button" className="ic-models-empty"
              onClick={() => { setLoginChannelId(channel.id) }}>
              暂未添加账号 · 点击添加账号
            </button>
          ) : (
            <div className="accts ic-accts">
                            {accounts.map((account, index) => {
                const shown = accountDisplay(account, channel.name, index)
                const balance = balanceOf(account.id)
                const value = accountCreditTotal(account, balance)
                const creditEntry = creditEntries[index] ?? { id: account.id, name: shown.name, packages: [] }
                const gauge = accountCreditGauge(creditEntry, creditNow)
                const checkin = statusOf(account.id)
                const checkinState = checkinStateOf({
                  account,
                  status: checkin,
                  lane,
                  confirmedDate: checkinConfirmed.get(account.id),
                  today: localToday,
                })
                const checkedIn = checkinState === 'checked-in'
                const checkinUnknown = checkinState === 'unknown'
                const disabled = account.enabled === false
                const expired = typeof account.expiresAt === 'number' && Number.isFinite(account.expiresAt)
                  && account.expiresAt <= creditNow
                const dead = (account as { credentialDead?: boolean }).credentialDead === true
                /* 失效原因决定文案：只有新登录能救的（revoked）与网关拒绝的区别要讲清。 */
                const deadReason = (account as {
                  credentialDeadReason?: 'revoked' | 'expired' | 'gateway_rejected'
                }).credentialDeadReason
                /* 与 firstChoiceAccountId() 同源：不可用的号不能被设为首选。 */
                const selectable = accountUsable(account, creditNow)
                const deleteKey = `${channel.id}:${account.id}`
                const soon = expiryText(account.expiresAt, t)
                const menuKey = deleteKey
                const deleteArmed = armedDelete === deleteKey
                const deleting = deletingKey === deleteKey
                const pending = chosenEntry.balancePending && value === undefined
                /* 三态：数字 / 还在读 / 读不到（后者不许画成 0）。 */
                const creditDisplay = accountCreditDisplay(value, pending)
                /*
                 读不到余额本身也是一种状态，不该被画成「正常」。

                 这里刻意**只依赖卡片自己拿到的结果**（`creditDisplay`），不依赖后端
                 是否给出 `credentialDead` / `creditsErrorKind`：网关整页拒绝会被判死，
                 但业务 401、非 JSON、网络异常、以及「冷却期直接跳过探测」都不会。
                 现实里这几种都表现为「没有余额数字」，而以前它们一律落在
                 「绿点 + 正常」上 —— 用户看到的是「这个号没事、只是 0 分」，两句都错。
                */
                const creditFailed = creditDisplay === 'unknown'
                /*
                  失效账号的动作固定在同一处：在账号池卡片点「重新登录」或「添加账号」。
                  官方桌面端重登不会回到本池（凭据只在切换登录时被扫描），所以不再指路过去。
                */
                const warning = expired
                  ? '凭据已过期：请在账号池卡片点「重新登录」或「添加账号」重新授权'
                  : dead
                    ? '登录已失效：请在账号池卡片点「重新登录」或「添加账号」重新授权'
                    : undefined
                /* 首选与上面同一口径：lane 读行标记，pack 渠道读数组第一个启用项。 */
                const preferred = laneChannel ? account.preferred === true : account.id === preferredAccountId
                const checkinFailure = checkinFailed.get(account.id)
                const signingIn = checkinBusy.has(account.id)
                return (
                  <article key={account.id} className="acct ic-acct" data-off={disabled}
                    data-expired={expired ? 'true' : undefined}
                    data-menu={accountMenuKey === menuKey ? 'true' : undefined}>
                    {/*
                      液位条画在卡片最底层：绿色永久 + 琥珀临期，已用部分留白。
                      前景整体 z-index:1，保证任何宿主主题下文字都压得住淡色。
                    */}
                    <span className="ic-acct-gauge" aria-hidden="true">
                      {gauge.permanentPct > 0 ? (
                        <span className="ic-acct-gauge-perm"
                          style={{ width: `${String(gauge.permanentPct)}%` }} />
                      ) : null}
                      {gauge.expiringPct > 0 ? (
                        <span className="ic-acct-gauge-exp"
                          style={{ width: `${String(gauge.expiringPct)}%` }} />
                      ) : null}
                    </span>
                    <div className="ic-acct-body">
                      <div className="acct-head ic-acct-head">
                        <span className="acct-dot" aria-hidden="true"
                          /*
                            绿点必须跟着真实状态走：登录已被上游拒绝时还是绿灯，
                            等于告诉用户「这个号没事」，而它恰恰是唯一需要动手的。
                          */
                          style={
                            disabled
                              ? { background: 'var(--line-3)' }
                              : expired || dead
                                ? { background: 'var(--danger)' }
                                : creditFailed
                                  ? { background: 'var(--warn)' }
                                  : undefined
                          } />
                        <span className="acct-name" title={shown.full}>{shown.name}</span>
                        {servingAccountId === account.id ? (
                          <span className="ic-acct-serving">当前使用</span>
                        ) : null}
                        {preferred && servingAccountId !== account.id ? (
                          <span className="ic-acct-serving" title="下一次请求优先用这个账号">首选</span>
                        ) : null}
                        <span className="ic-acct-state"
                          title={dead ? warning : undefined}
                          data-tone={expired || dead ? 'err' : creditFailed ? 'off' : disabled ? 'off' : 'ok'}>
                          {expired
                            ? '已过期'
                            : dead
                              ? deadReason === 'revoked' ? '需重新授权' : '登录失效'
                              : creditFailed
                                ? '查询失败'
                                : disabled ? '已停用' : '正常'}
                        </span>
                        <button
                          type="button"
                          role="switch"
                          className="sw"
                          aria-checked={!disabled}
                          aria-label={shown.name}
                          disabled={isBusy}
                          onClick={() => { void accountAction(channel.id, account.id, 'toggle') }}
                        />
                        <div className="ic-acct-menu-wrap">
                          <button type="button" className="ic-acct-menu-btn"
                            aria-haspopup="menu"
                            aria-expanded={accountMenuKey === menuKey}
                            aria-label={`${shown.name} 的操作`}
                            title="账号操作"
                            onClick={event => { toggleAccountMenu(event, menuKey) }}>
                            ⋯
                          </button>
                          {accountMenuKey !== menuKey ? null : (
                            <div className="ic-acct-menu" role="menu" data-align={accountMenuAlign}>
                              {channel.id === 'doubao' ? (
                                <button type="button" role="menuitem" className="ic-acct-menu-item"
                                  disabled={isBusy}
                                  onClick={() => {
                                    setAccountMenuKey(null)
                                    void accountAction(channel.id, account.id, 'claim')
                                  }}>
                                  {t?.('channelpool.claimCredits') ?? '领取积分'}
                                </button>
                              ) : null}
                              {/*
                                签到入口在行内也有一份，但余额读不出来时整行会换成错误提示，
                                那时 ⋯ 菜单是唯一还够得着的地方 —— 签到不该被余额读取挡住。
                              */}
                              {canClaim && !checkedIn ? (
                                <button type="button" role="menuitem" className="ic-acct-menu-item"
                                  disabled={isBusy || signingIn || disabled || expired || dead}
                                  onClick={() => {
                                    setAccountMenuKey(null)
                                    void claimOne(channel.id, account.id)
                                  }}>
                                  {signingIn ? '签到中…' : '签到这个账号'}
                                </button>
                              ) : null}
                              <button type="button" role="menuitem" className="ic-acct-menu-item"
                                disabled={isBusy}
                                onClick={() => {
                                  setAccountMenuKey(null)
                                  void accountAction(channel.id, account.id, 'test')
                                }}>
                                {t?.('channelpool.testAccount') ?? '测试'}
                              </button>
                              <button type="button" role="menuitem" className="ic-acct-menu-item"
                                disabled={isBusy || preferred || !selectable}
                                title={preferred
                                  ? '这个账号已经是首选'
                                  : !selectable
                                    ? '该账号已停用 / 已过期或登录失效，不能设为首选'
                                    : (t?.('channelpool.preferHint') ?? '优先用这个账号接下一次请求')}
                                onClick={() => {
                                  setAccountMenuKey(null)
                                  void preferAccount(channel.id, account.id)
                                }}>
                                {preferred
                                  ? (t?.('channelpool.preferred') ?? '首选')
                                  : (t?.('channelpool.prefer') ?? '设为首选')}
                              </button>
                              <button type="button" role="menuitem" className="ic-acct-menu-item"
                                disabled={isBusy}
                                onClick={() => {
                                  setAccountMenuKey(null)
                                  void accountAction(channel.id, account.id, 'refresh')
                                }}>
                                {t?.('channelpool.refreshAccount') ?? '刷新凭据'}
                              </button>
                              <button type="button" role="menuitem"
                                className="ic-acct-menu-item ic-acct-menu-danger"
                                data-delete-key={deleteKey}
                                data-armed={deleteArmed ? 'true' : undefined}
                                disabled={isBusy || deleting}
                                title={laneChannel
                                  ? '从这个渠道移出（凭据仍保留在桌面端；桌面端重登不会自动回池，可在「已移出的账号」里恢复）'
                                  : undefined}
                                onBlur={() => { if (deleteArmed) clearArmedDelete() }}
                                onClick={() => {
                                  const confirming = deleteArmed
                                  handleDeleteClick(channel.id, account.id)
                                  if (confirming) setAccountMenuKey(null)
                                }}>
                                {deleting
                                  ? '删除中…'
                                  : deleteArmed
                                    ? '确认删除'
                                    : (t?.('channelpool.deleteAccount') ?? '删除')}
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                      {balance?.error !== undefined ? (
                        <div className="ic-acct-warn" title={balance.error}>
                          {balanceErrorText(balance.error)}
                        </div>
                      ) : warning !== undefined ? (
                        <div className="ic-acct-alert">
                          <span>{warning}</span>
                          <button type="button" className="ic-acct-relogin"
                            onClick={() => { setLoginChannelId(channel.id) }}>
                            重新登录
                          </button>
                        </div>
                      ) : (
                        <div className="ic-acct-line2">
                          {/*
                            读不到余额时**不许**画 0（见 accountCreditDisplay）。
                            以前这里把「没读到」当 0 画：一次网关 401 就让卡片
                            显示「0 积分」，和真正没额度无法区分。
                          */}
                          <span className="ic-acct-balance num">
                            {creditDisplay === 'pending'
                              ? '…'
                              : creditDisplay === 'known'
                                ? amount(value as number)
                                : '—'}
                          </span>
                          <span className="ic-acct-unit">{unit}</span>
                          {creditDisplay === 'unknown' ? (
                            /* 复用已有的「状态未知」标记样式（与签到的未知态同一套），
                               不新造页面级类名 —— 见 AGENTS.md 的界面规则。 */
                            <span className="ic-acct-checkin" data-tone="unknown"
                              title={account.creditsErrorKind === undefined
                                ? '这次没有读到余额；上一次成功读到的数字会保留显示'
                                : `这次没有读到余额（${account.creditsErrorKind}）；上一次成功读到的数字会保留显示`}>
                              未读取
                            </span>
                          ) : null}
                          <span className="ic-acct-sep" aria-hidden="true">·</span>
                          <span className="ic-acct-expiry">{soon ?? '长期有效'}</span>
                          {canClaim ? (
                            <>
                              <span className="ic-acct-sep" aria-hidden="true">·</span>
                              {checkedIn ? (
                                <span className="ic-acct-checkin" data-tone="ok">今日已签</span>
                              ) : checkinFailure !== undefined ? (
                                <span className="ic-acct-checkin" data-tone="err" title={checkinFailure}>
                                  签到失败
                                </span>
                              ) : checkinUnknown ? (
                                /*
                                 * 上游这一行是 `status: null`（读取失败）：既不是已签，
                                 * 也不是确定的未签，单独展示成「状态未知」。
                                 */
                                <span className="ic-acct-checkin" data-tone="unknown"
                                  title="签到状态读取失败：上游没有返回这个账号的签到状态，可点「签到」重试">
                                  状态未知
                                </span>
                              ) : (
                                <span className="ic-acct-checkin" data-tone="warn">今日未签</span>
                              )}
                              {/*
                                逐账号签到入口：以前只有「一键全部领取」，多号渠道里
                                读者不知道点哪儿、失败也归不到哪一行。这里只动这一行，
                                结果（成功点数 / 失败原因）落回同一行。
                              */}
                              {checkedIn ? null : (
                                <button
                                  type="button"
                                  className="ic-acct-checkin"
                                  data-action="checkin"
                                  disabled={isBusy || signingIn || disabled || expired || dead}
                                  title={checkinFailure === undefined
                                    ? '现在签到这个账号（只动这一行）'
                                    : `重试签到；上次失败：${checkinFailure}`}
                                  onClick={() => { void claimOne(channel.id, account.id) }}>
                                  {signingIn ? '签到中…' : '签到'}
                                </button>
                              )}
                              {checkinFailure === undefined ? null : (
                                <span className="ic-acct-checkin-fail" title={checkinFailure}>
                                  {`签到失败：${checkinFailure}`}
                                </span>
                              )}
                            </>
                          ) : null}
                          {gauge.permanent > 0 && gauge.expiring > 0 ? (
                            <span className="ic-acct-split"
                              title={`永久 ${amount(gauge.permanent)} · 临期 ${amount(gauge.expiring)}`}>
                              {`永久 ${amount(gauge.permanent)} · 临期 ${amount(gauge.expiring)}`}
                            </span>
                          ) : null}
                        </div>
                      )}
                    </div>
                  </article>
                )
              })}

            </div>
          )}
        </section>
        )}

        {/*
          「已移出的账号」（#287）。

          移出是账号池里唯一会让人「东西不见了」的操作：账号卡一消失，页面上
          就没有它的位置。缺的正是这条回程票 —— 后端一直把清单放在 status
          文档的 `ignored` 字段里，只是页面没有读。整块由 IgnoredAccountsPanel
          负责，无记录时它自己返回 null，不占位。
        */}
        <IgnoredAccountsPanel
          rows={ignoredRowsForRegion(chosenEntry.ignored, laneRegionOf(channel.id))}
          busyId={restoringIgnoredId}
          armedId={armedPurgeId ?? undefined}
          purgingId={purgingIgnoredId}
          onRestore={(accountId) => { void restoreIgnored(channel.id, accountId) }}
          onPurge={handlePurgeClick}
          t={t}
        />

        {/*
          模型区（2026-12-29）：取消「编辑模型」二态，改成 Magpie 的扁平交互 ——
          工具条 + 可点击胶囊 + 右键菜单 + 逐模型设置弹窗。整块抽到
          ModelArea：这个函数已经 6000 行，菜单与弹窗状态再留在闭包里就没人能改了。
          写入仍然全部走这里的回调（pack RPC / lane 选择 / 图像三态路由）。
        */}
        <ModelArea
          t={t}
          providerId={channel.id}
          models={models}
          facts={facts}
          enabledIds={enabledIds}
          modelImages={chosenEntry.modelImages}
          busy={isBusy}
          catalogBusy={catalogBusy.has(channel.id)}
          query={query}
          onQuery={(value) => { setQuery(channel.id, value) }}
          onToggle={(modelId, on) => { void toggleModel(channel.id, modelId, on) }}
          onAll={(on) => { void setAllModels(channel.id, on) }}
          onRefresh={() => { void refreshChannelModels(channel.id) }}
          onBudget={(modelId, budget) => { void setContextBudget(channel.id, modelId, budget) }}
          onImage={(modelId, answer) => { void setModelImage(channel.id, modelId, answer) }}
          missingSelectedIds={chosenEntry.missingSelectedIds}
          modelError={chosenEntry.modelError}
          allClosed={status?.closed === true}
          modelsTotal={status?.modelsTotal}
          servedModels={channel.id === 'marvis' ? marvisServedModels : undefined}
        />
      </div>
    </main>
    {picker}
    </>
  )
}

/**
 * 「47.4万」这种写法：上万就按万显示，单位用小一号的字（设计稿的 .ls-u）。
 */
function WanNumber({ value }: { value: number }): ReactElement {
  if (Math.abs(value) >= 10_000) {
    const wan = value / 10_000
    return (
      <span className="ls-v num">
        {wan >= 100 ? String(Math.round(wan)) : wan.toFixed(1)}
        <span className="ls-u">万</span>
      </span>
    )
  }
  return <span className="ls-v num">{amount(Math.round(value))}</span>
}
