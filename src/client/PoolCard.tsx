/**
 * XD Pool card contributed to DSH Plugin configuration.
 *
 * The card body mirrors the LaoDing plugin family used by dingminhua's
 * `dsh-connect-workbuddy`: a small status row (dot + count + Rescan / Clear
 * cooldowns buttons), then a per-account panel showing label / status tag /
 * token expiry / cooldown info / credit packages, then the model directory
 * with per-model free/limited/night/image badges and context size.
 *
 * Rendered as a full settings page (see `client/index.tsx`): the shell gives it
 * a left-nav row and a scrollable content column, so everything is visible at
 * once — a fold inside the page only hid the pool behind a click.
 *
 * @module dsh-xdpool/client/PoolCard
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { createElement as h } from 'react'
import { SIDEBAR_ROW_FIELD, readSidebarRow } from './sidebar-row.ts'
import { QUOTA_INDICATOR_FIELD, readQuotaIndicator } from './quota-indicator.ts'
import { MAGPIE_ENTRY_FIELD, readMagpieEntry } from './magpie-entry.ts'
import { DIST_OPTIONS, distHint, distLabel } from './distribution.ts'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-settings-plugins/client'
import {
  POOL_ACCOUNT_DISABLE_PATH,
  POOL_ACCOUNT_IGNORE_PATH,
  POOL_ACCOUNT_PREFER_PATH,
  POOL_AUTOMATION_RUN_PATH,
  POOL_AUTOMATION_SET_PATH,
  POOL_CATALOG_REFRESH_PATH,
  POOL_CREDIT_RESERVE_PATH,
  POOL_CHECKIN_PATH,
  POOL_MODELS_SAVE_PATH,
  POOL_MODEL_PROBE_PATH,
  POOL_RESET_COOLDOWN_PATH,
  POOL_RESCAN_PATH,
  POOL_STATUS_PATH,
  POOL_USAGE_PATH,
  type PoolWebAccount,
  type PoolWebAutomationJob,
  type PoolWebChannel,
  type PoolWebModel,
  type PoolWebModelProbeResult,
  type PoolWebStatus,
  type PoolRegion,
  type PoolWebCreditPackage,
  type PoolDistribution,
} from '../status-paths.ts'
import { DEFAULT_AUTOMATION_HOURS } from '../status-paths.ts'
import { POOL_AUTOMATION_JOB_KINDS } from '../status-paths.ts'
import { POOL_CARD_AVATAR } from './avatar.ts'
import { PoolShell, PageHero, initialShellTab, rememberedShellTab, rememberShellTab } from './shell.tsx'
import { LedgerPage } from './LedgerPage.tsx'
import { AggregatePage } from './AggregatePage.tsx'
import { MagpieFusionPage } from './MagpieFusionPage.tsx'
import { LocalBridgeAccessPanel } from './LocalBridgeAccessPanel.tsx'
import { ApixdPage } from './ApixdPage.tsx'
import { RoutingPage } from './RoutingPage.tsx'
import { GatewayPage } from './GatewayPage.tsx'
import { REGION_CHANNEL_BY_REGION, REGION_CARD_ORDER, RegionCardPane, RegionCardTile, RegionCardTrigger, regionCardStyle } from './region-card.tsx'
import type { RegionCardState } from './region-card.tsx'
import { POOL_CHANNELS_PATH } from '../status-paths.ts'
import { isFreeNow, promoStatusFor } from '../promo.ts'
import { badgeLabels, freeBadgeKind } from '../badges.ts'
import { paidAlternativeFor } from '../siblings.ts'
import type { PaidSibling } from '../siblings.ts'
import { ModelFactsRow } from './model-facts-row.tsx'
import type { ModelProbeReading } from './model-facts.ts'
import type { UsageSummary } from '../stats.ts'
import { ChannelRail, ChannelRailHead, type RailEntry } from './AccountPoolShell.tsx'
import { ChannelPoolSection } from './ChannelPoolSection.tsx'
import { BackupPanel } from './BackupPanel.tsx'
import { POOL_VERSION } from '../version.ts'
import { usePoolTheme } from './theme.ts'
import type { XdPoolSettingsKey } from './locales.ts'
import { withRouteNotMountedHintFromText } from './http-hint.ts'
/** Localized copy injected by the browser-plugin registration. */
export interface PoolCardInjected {
  t: (key: XdPoolSettingsKey, params?: Record<string, unknown>) => string
  /**
   * The plugin settings section the card reads and writes. Model selection
   * lives here, which is what makes it apply to the whole pool rather than to
   * whichever account is currently serving.
   */
  settingsScope: PoolCardSettingsScope
}
/** The settings scope the slot hands the card, narrowed to what it uses. */
export interface PoolCardSettingsScope {
  getSnapshot(): { writable?: boolean; value?: unknown }
  subscribe?(listener: () => void): () => void
  /**
   * Write one field of the plugin settings section.
   *
   * The host answers `false` when it refused the write (a revision conflict —
   * it has already re-read the document for us, so it does not throw), and an
   * older host answers nothing at all. Both have to be representable, otherwise
   * a refusal is indistinguishable from a success (issue #75).
   */
  set?(field: string, value: unknown): Promise<boolean | void> | boolean | void
}
/** Props delivered by the Plugin configuration item slot. */
/**
 * Props delivered by the Plugin configuration item slot.
 *
 * `settingsScope` is supplied at runtime by the settings-plugins slot for
 * cards that declare a settings section. `PropsRuntime` does not type it, so
 * it is declared here as optional — every use site guards for its absence and
 * falls back to a read-only card.
 */
export type PoolCardProps = PropsRuntime<'settings.plugin.item'>
  & Partial<PoolCardInjected>
  & { settingsScope?: PoolCardSettingsScope }
/**
 * Default context window the card offers as the "capped" choice, in tokens.
 * Mirrors the host-side DEFAULT_CONTEXT_BUDGET; declared here rather than
 * imported, because the browser bundle must not pull in the host entry.
 */
const DEFAULT_CONTEXT_BUDGET = 200_000
const POLL_INTERVAL_MS = 30_000
function formatNumber(value: number | undefined): string {
  if (value === undefined) return '–'
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(value)
}
function formatTime(value: number): string {
  return new Intl.DateTimeFormat(undefined, {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).format(new Date(value))
}
function formatDateTime(value: string | undefined): string {
  if (value === undefined) return ''
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) return value
  return new Intl.DateTimeFormat(undefined, {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).format(new Date(ms))
}
/**
 * The automation jobs, in the order they run.
 *
 * The order is the contract: the report has to land before the task pass, or
 * the task pass reads progress the report would have lit. `hoursOf` reads the
 * matching hour list off the status document so the panel stays in step with
 * whatever schedule the scheduler is actually running on.
 */
/**
 * How long to watch a manual run before giving up on it.
 *
 * A pass runs one upstream call per account per job, so ~30s for a handful of
 * accounts. The bound exists so a wedged run cannot spin the button forever;
 * the run itself keeps going in the background either way.
 */
const AUTOMATION_POLL_MS = 2000
const AUTOMATION_POLL_ATTEMPTS = 90
// The card renders one row per kind, and the list must match the scheduler's
// `AUTOMATION_JOB_KINDS` exactly — they are two hand-written lists that have to
// agree, and a kind missing here is invisible (the job runs, nothing shows it).
//
// One list now: the shared constant lives in `status-paths.ts` (node-free, so
// the browser can carry it) and a test asserts it equals the scheduler's.
export const AUTOMATION_JOBS = POOL_AUTOMATION_JOB_KINDS
export type AutomationJobKind = typeof AUTOMATION_JOBS[number]
/**
 * The hour list to save for one job: what the card holds, or the default.
 *
 * Mirrors the host's own fallback (`hoursOrDefault` in `scheduler.ts`). An
 * empty list must resolve to the default on BOTH sides, or the card would save
 * a schedule the scheduler then refuses to run — the exact silent standstill
 * this pair of fixes exists to remove.
 */
function hoursOrDefault(configured: readonly number[] | undefined, fallback: readonly number[]): number[] {
  return configured !== undefined && configured.length > 0 ? [...configured] : [...fallback]
}
/** Read one job's configured hours off the status document. */
function automationHours(status: PoolWebStatus, kind: AutomationJobKind): readonly number[] {
  const automation = status.automation
  if (automation === undefined) return []
  switch (kind) {
    case 'report': return automation.reportHours
    case 'tasks': return automation.taskHours
    case 'checkin': return automation.checkinHours
    case 'streak': return automation.streakHours
    case 'travel': return automation.travelHours
    case 'compensation': return automation.compensationHours
  }
}
/** Read one job's last-run record off the status document. */
function automationJob(status: PoolWebStatus, kind: AutomationJobKind): PoolWebAutomationJob | undefined {
  return status.automation?.jobs[kind]
}
function dotColor(status: 'ok' | 'error' | 'idle'): string {
  return status === 'ok'
    ? 'var(--dsw-alias-state-success-primary, #22a06b)'
    : status === 'error'
      ? 'var(--dsw-alias-state-error-primary, #ef4444)'
      : 'var(--dsw-alias-label-dimmed, #9aa0a6)'
}
function formatCapacity(value: number | undefined): string {
  if (value === undefined) return ''
  if (value >= 1_000_000 && value % 1_000_000 === 0) return `${value / 1_000_000}M`
  if (value >= 1_000 && value % 1_000 === 0) return `${value / 1_000}K`
  return String(value)
}
/**
 * The five ways the pool can hand out accounts.
 *
 * Order is the reading order of the picker: the recommended mode first, then
 * the two cache-friendly extremes, then the two spreading modes. The row is
 * laid out one chip per mode, so this list length is also the column count.
 */
/**
 * The two supplier cards, in the order they are shown.
 *
 * Both are always rendered, so an empty side reads as "not signed in here
 * yet" rather than the card appearing only after the user has already signed
 * in. Keeping the list here (rather than a literal pair in the JSX) is what lets
 * the poll loop fetch every card without a second source of truth.
 */
const REGION_CARDS = REGION_CARD_ORDER
/** The settings key holding each region's model selection. */
const MODEL_SELECTION_KEY = { cn: 'modelSelectionCn', global: 'modelSelectionGlobal' } as const
/**
 * Everything one region card renders, derived from that region's own slice.
 *
 * Bundled into one object so a card cannot accidentally read a value belonging
 * to the other lane: every field here is computed from `statusOf(region)`, and
 * the card's markup only ever sees its own bundle.
 */
interface RegionCardModel {
  readonly region: PoolRegion
  readonly status: PoolWebStatus | undefined
  readonly accountCount: number
  readonly cooling: number
  readonly idle: boolean
  readonly hasHealthy: boolean
  readonly state: 'ok' | 'error' | 'idle'
  /** Human name of the lane, used in headings and empty-state copy. */
  readonly regionLabel: string
  /**
   * The vendor's own brand name and where it lives.
   *
   * This used to be the tab label — "CN" / "Global" — which is our word for the
   * lane, not the vendor's. The user compared this card with the login page's
   * card and asked for the same one, and on the login page the name is the
   * vendor's ("WorkBuddy 国内版") with the vendor's own host underneath
   * ("腾讯 · copilot.tencent.com"). Naming the region instead meant the same
   * supplier appeared under two different names on two pages of the same
   * settings dialog, which is the kind of thing that makes a user check whether
   * they signed in twice.
   */
  readonly brandName: string
  readonly brandSub: string
  /**
   * One line of prose about the vendor's free allowance, in Chinese.
   *
   * It replaced a sentence that printed the loopback port this plugin serves
   * the lane on. The port was never actionable for the user, and it crowded out
   * the one line on the card they could act on.
   */
  readonly brandNote: string
  /** The pill text. Distinct from `cardState`, which only carries the colour. */
  readonly stateLabel: string
  readonly models: readonly PoolWebModel[]
  readonly modelState: {
    readonly draft: Record<string, ModelDraftEntry>
    readonly editable: boolean
    readonly dirty: boolean
    readonly enabled: number
    /**
     * Ids the SAVED selection names that the current catalog no longer lists.
     *
     * Non-empty is normal after a roster refresh (the gateway's list changes),
     * and it is the one fact that explains "my selection reset to 1 of 14": the
     * saved list is intact, the roster shrank. Shown so the count stops looking
     * like data loss.
     */
    readonly missing: readonly string[]
  }
  readonly activeAccount: PoolWebAccount | undefined
  /**
   * CN only: the international gateway has no growth system at all, so the
   * automation pane there would be a switch that can never do anything. That is
   * also why the whole field is typed optional — "not applicable" is a real
   * answer here, not a missing value.
   */
  readonly automation?: PoolWebStatus['automation'] | undefined
  readonly automationTotals: AutomationTotals
  readonly cardState: RegionCardState
}
/** Today's automation take, summed across accounts. */
interface AutomationTotals {
  readonly credit: number
  readonly energy: number
  readonly claimed: number
  readonly checkinCredit: number
  readonly bonusCredit: number
  readonly travelCredit: number
  readonly compensationCredit: number
}
/**
 * Sum one region's daily automation earnings.
 *
 * Summed from the per-account counters rather than kept separately, so the
 * panel total and the per-account lines can never disagree. Takes the status
 * document as an argument rather than closing over one, because each card sums
 * its own accounts.
 */
function automationTotalsOf(status: PoolWebStatus | undefined): AutomationTotals {
  return Object.values(status?.automation?.earningsToday ?? {})
    .reduce((sum, entry) => ({
      credit: sum.credit + entry.credit,
      energy: sum.energy + entry.energy,
      claimed: sum.claimed + entry.claimed,
      checkinCredit: sum.checkinCredit + entry.checkinCredit,
      bonusCredit: sum.bonusCredit + entry.bonusCredit,
      travelCredit: sum.travelCredit + entry.travelCredit,
      compensationCredit: sum.compensationCredit + entry.compensationCredit,
    }), { credit: 0, energy: 0, claimed: 0, checkinCredit: 0, bonusCredit: 0, travelCredit: 0, compensationCredit: 0 })
}
/**
 * How much credit is left in this lane, already formatted.
 *
 * Three states, never collapsed into two:
 *  - `undefined` when nothing has reported a balance yet, rendered as an em
 *    dash. A zero here would be a claim nobody made.
 *  - `'0'` when the gateway answered and the answer was zero. That IS a fact.
 *  - a formatted number when a balance came back.
 *
 * The read is best-effort per account: one dead credential must not make the
 * whole lane read as "no credit", so accounts whose balance failed to load are
 * skipped and only the ones that actually answered are summed. When none
 * answered, the result is `undefined` rather than a confident zero.
 */
function creditLeftOf(status: PoolWebStatus | undefined): string | undefined {
  const reported = (status?.accounts ?? [])
    .map(account => account.credits?.total)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  return reported.length === 0 ? undefined : formatNumber(reported.reduce((sum, value) => sum + value, 0))
}
type DistTranslator = PoolCardInjected['t'] | undefined
/** Localized name of one distribution mode. */
/** One-line explanation of what a mode does to caching and spend. */
/** Pick the right promotion chip for a model. */
/** One model's draft state while the card holds unsaved edits. */
export interface ModelDraftEntry {
  enabled: boolean
  images: boolean
  /** Context budget, or undefined to follow the model's native window. */
  budget?: number
}
/**
 * Build the draft from the server's selection + catalog flags.
 *
 * Exported for the tests: the ON/OFF precedence has to be provable without
 * rendering the whole card (see `tests/workbuddy-image-off-355.test.ts`).
 */
export function draftFromStatus(status: PoolWebStatus): Record<string, ModelDraftEntry> {
  const selection = status.selection
  const enabled = selection.enabledModelIds
  /**
   * Image ticks are derived the same way the catalogue derives them: an
   * EXPLICIT on entry wins, then an explicit off entry, then the vendor flag.
   *
   * The old reading made a non-empty `imageModelIds` authoritative in both
   * directions, so a model the vendor added after that list was saved showed up
   * unticked and every later save kept it that way — the stale snapshot
   * re-created itself, which is how kimi-k3.2-flash stayed text-only (issue
   * #355). Ids that are in neither list are "no opinion", not "off".
   *
   * The ON-before-OFF order is not cosmetic: a legacy save could leave one id
   * in BOTH lists, and the two sides must resolve that the same way or the card
   * paints a tick the catalogue does not honour. `WorkBuddyCatalog.visible()`
   * checks the ON set first, so this does too.
   */
  const imageOn = new Set(selection.imageModelIds ?? [])
  const imageOff = new Set(selection.imageOffModelIds ?? [])
  const budgets = selection.contextBudgets
  const out: Record<string, ModelDraftEntry> = {}
  for (const model of status.models) {
    const entry: ModelDraftEntry = {
      enabled: enabled === undefined || enabled.includes(model.id),
      images: imageOn.has(model.id) ? true : imageOff.has(model.id) ? false : model.supportsImages,
    }
    const budget = budgets?.[model.id]
    if (budget !== undefined) entry.budget = budget
    out[model.id] = entry
  }
  return out
}
/** True when the draft differs from what the server last reported. */
export function draftIsDirty(status: PoolWebStatus, draft: Record<string, ModelDraftEntry>): boolean {
  const selection = status.selection
  const enabled = new Set(selection.enabledModelIds ?? status.models.filter(m => m.enabled).map(m => m.id))
  const imageOn = new Set(selection.imageModelIds ?? [])
  const imageOff = new Set(selection.imageOffModelIds ?? [])
  const budgets = selection.contextBudgets ?? {}
  for (const model of status.models) {
    const entry = draft[model.id]
    if (entry === undefined) continue
    if (entry.enabled !== enabled.has(model.id)) return true
    // Same precedence as `draftFromStatus`, or a fresh draft would look dirty.
    const savedImages = imageOn.has(model.id) ? true : imageOff.has(model.id) ? false : model.supportsImages
    if (entry.images !== savedImages) return true
    const saved = budgets[model.id] ?? model.nativeContextWindow
    const next = entry.budget ?? model.nativeContextWindow
    if (saved !== next) return true
  }
  return false
}
/** Absolute expiry with the time of day: the upstream grants one-off packages at
 *  arbitrary clock times, so "expires 09/19 15:36" is what the user needs — a
 *  date alone would read as if it lapsed at midnight. */
function formatExpiry(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return ''
  return new Intl.DateTimeFormat(undefined, {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(ms))
}
/** Whole days until `ms`, floored at 0; undefined when there is no deadline. */
function daysUntil(ms: number | undefined): number | undefined {
  if (ms === undefined || !Number.isFinite(ms)) return undefined
  return Math.max(0, Math.floor((ms - Date.now()) / 86_400_000))
}
/** True when a one-off package lapses inside the "expiring soon" window. */
function isExpiringSoon(pack: PoolWebCreditPackage): boolean {
  if (pack.monthly === true) return false
  const days = daysUntil(pack.expiresAtMs)
  return days !== undefined && days <= 3
}
/**
 * The promo badge for one model, or undefined when it has none.
 *
 * Two sources, because the gateway models one of them and not the other:
 *
 *  - `free` comes from the CREDIT MULTIPLIER. Neither gateway ever sends a
 *    literal `free` tag, but it does price its free models at `credits: "x0.00"`
 *    (CN `hy3`), so the multiplier is the honest signal.
 *  - the NIGHT window comes from {@link promoStatusFor}, because the gateway
 *    charges `x0.29` for `hy4-preview` around the clock and has no field for a
 *    time-of-day rule. See that module for why the 14-day newcomer allowance is
 *    deliberately not modelled.
 *
 * `region` is threaded through because the campaigns are REGIONAL: the
 * Hy3 / Hy4-preview extension is a domestic promotion, so a global roster must
 * not pick up a discount that gateway does not offer.
 */
function tagFor(
  model: PoolWebModel,
  now: Date,
  region: 'cn' | 'global',
): 'free' | 'limited' | 'night' | 'badge' | undefined {
  const tags = model.tags ?? []
  const promo = promoStatusFor(model, now, region)
  // A currently-active window outranks a bare multiplier: "free until 08:00" is
  // the more useful fact, and it is the one that expires.
  if (promo?.kind === 'night') return 'night'
  // Free-ness is decided in ONE place (`freeBadgeKind`) because the adapter
  // builds the same judgement for the model picker, and the two used to drift:
  // the picker read `hasFreeBadge` and collapsed the gateway's
  // `badge:限时免费` into a flat `row.free`, throwing away the half that expires.
  // Sorting is unaffected — `promoStatusFor` reads the same badge and reports it
  // as free-right-now.
  const freeKind = freeBadgeKind(model)
  if (freeKind === 'badge') return 'badge'
  if (freeKind === 'generic') return 'free'
  if (tags.includes('limited-free')) return 'limited'
  if (tags.includes('night-discount')) return 'night'
  // Any OTHER gateway badge: show ITS text, because it knows about promotions
  // this plugin has no rule for (`badge:夜间折扣` on `glm-5.2`). Deliberately
  // AFTER the free checks — a discount still costs credits, so it must not read
  // as free, yet the upstream already wrote the label a user should see.
  if (badgeLabels(tags).length > 0) return 'badge'
  return undefined
}
/** Render pool health, per-account credits/cooldown, and the model directory. */
export function PoolCard({ t, settingsScope }: PoolCardProps) {
  // The slot tells us whether the settings document is writable; a
  // read-only scope (locked profile) renders the model rows disabled.
  const settingsWritable = settingsScope?.getSnapshot().writable === true
  /**
   * Whether the plugin owns a row in the left sidebar (issue #70).
   *
   * Seeded from, and kept in step with, the settings mirror rather than from the
   * pool status: the row is registered by `apply()`, before any card exists, and
   * both sides must answer the same question the same way.
   */
  const [sidebarRow, setSidebarRowState] = useState(() => readSidebarRow(settingsScope))
  const [sidebarRowBusy, setSidebarRowBusy] = useState(false)
  const [quotaIndicator, setQuotaIndicatorState] = useState(() => readQuotaIndicator(settingsScope))
  const [quotaIndicatorBusy, setQuotaIndicatorBusy] = useState(false)
  /**
   * 侧栏是否列出 Magpie 页（替换原来的「Local 模式 / Magpie 模式」二选一控件）。
   *
   * 与 `sidebarRow` 同源：设置镜像里的 `magpieEntry` 是唯一判据，卡片只是它的
   * 读写窗口。默认关闭，所以首帧读到「没有这个键」时侧栏里就没有 Magpie 页 ——
   * 这正是「设置里那个开关没人动过」应有的样子。
   */
  const [magpieEntry, setMagpieEntryState] = useState(() => readMagpieEntry(settingsScope))
  const [magpieEntryBusy, setMagpieEntryBusy] = useState(false)
  const [theme, setTheme] = usePoolTheme()
  useEffect(() => {
    const unsubscribe = settingsScope?.subscribe?.(() => {
      setSidebarRowState(readSidebarRow(settingsScope))
      setQuotaIndicatorState(readQuotaIndicator(settingsScope))
      setMagpieEntryState(readMagpieEntry(settingsScope))
    })
    return () => { unsubscribe?.() }
  }, [settingsScope])
  /** Which region tab is showing. A CN-only install never leaves this. */
  const [activeRegion, setActiveRegion] = useState<'cn' | 'global'>('cn')
  /**
   * Last-known status per region. Kept per region (not a single slot) so
   * switching tabs shows the other side's last answer immediately instead of
   * a blank frame, and the tab dots stay meaningful while a tab is hidden.
   */
  const [statusByRegion, setStatusByRegion] = useState<
    Partial<Record<PoolRegion, PoolWebStatus>>
  >({})
  /**
   * Which disclosure panes are open, keyed by pane id.
   *
   * A map rather than one boolean per pane because there are four per lane and
   * they are independent: opening the domestic account list must not close the
   * international model list, and the ids are already unique per lane.
   *
   * All panes start closed. A card that arrives with a 200-row account list
   * already expanded is a wall of text where the user asked for a summary, and
   * the disclosure is one click away.
   */
  /**
   * Which disclosure pane is open, keyed by pane id.
   *
   * ACCORDION WITHIN A CARD: opening one pane closes the others of the SAME
   * card. The panes are tall — the account list is one row per account and the
   * model list is one card per model — so two open at once means the second one
   * is off-screen below the first, and the user who just clicked "Models"
   * sees nothing happen (reported as "点了咋没起作用，实际都续在后面").
   *
   * Cross-CARD independence is kept: the pane ids carry the region, so opening
   * the domestic model list must not close the international one. Collapsing is
   * scoped to the prefix before the last separator.
   *
   * All panes start closed: a card that arrives with a 200-row account list
   * already expanded is a wall of text where the user asked for a summary.
   */
  const [openedPanes, setOpenedPanes] = useState<Record<string, boolean>>({})
  const setPane = (paneId: string, open: boolean): void => {
    setOpenedPanes(prev => {
      // Closing: only this pane changes.
      if (open === false) {
        return prev[paneId] === false ? prev : { ...prev, [paneId]: false }
      }
      // Opening: this pane opens and its SIBLINGS on the same card close.
      //
      // The card a pane belongs to is everything up to the LAST "-": the ids are
      // `dsm-xdpool-${region}-${pane}`. Derived from the id rather than passed in
      // so a new pane cannot forget to declare its card and end up closing
      // nothing — or, worse, closing the other lane's.
      const cardPrefix = paneId.slice(0, paneId.lastIndexOf('-'))
      const next: Record<string, boolean> = {}
      for (const [id, value] of Object.entries(prev)) {
        if (id !== paneId && value === true && id.startsWith(`${cardPrefix}-`)) continue
        next[id] = value
      }
      next[paneId] = true
      return next
    })
  }
  const [error, setError] = useState<string | undefined>(undefined)
  /**
   * The scan-login roster, read only for the two lanes' own branding.
   *
   * Both pool lanes ARE two of the thirteen scan-login channels, so the pool
   * page asks the login page's roster who its vendors are instead of keeping a
   * second copy of their names. Nothing else is read from it: the user removed
   * the mirrored channel list ("在扫码登录页登录过什么，这里就同步显示什么，这个不需要"),
   * and a roster with no per-account state behind it could only ever have shown
   * thirteen rows of zero. What a channel actually has stays where it is
   * earned — on the login page, and in the counts the pack reports there.
   */
  const [channels, setChannels] = useState<PoolWebChannel[]>([])
  /**
   * Which page is showing.
   *
   * `pool` is the WorkBuddy account pool this page has always shown.
   * `aggregate` and `channels` are sibling views, not sections inside the pool
   * body: they read different documents and have their own fetch lifecycles, so
   * switching pages must not leave the pool's poll feeding a hidden view, and
   * neither may be re-mounted by a pool refresh.
   *
   * The initial value comes from `localStorage`. Reading it during the initial
   * render (rather than in an effect) means the card never paints the pool
   * page and then swaps to another one, which on a slow paint is a visible
   * flash of the wrong page's content.
   */
  /**
   * 侧栏页列表。
   *
   * Magpie 页是可选的一项，由设置里的 `magpieEntry` 决定在不在列表里 —— 侧栏、
   * 中窄顶栏、手机抽屉三处都从这一份列表渲染，所以隐藏只需在这里少一项，不必
   * 每个档位各写一次判断，也不会出现「宽屏没了、手机还有」。
   */
  const shellTabs: readonly { id: string; label: string }[] = [
    { id: 'pool', label: t?.('shell.tabPool') ?? 'Account pool' },
    // 产品名，不参与翻译：站长改域名时这里跟着常量走的是文案，不是词条。
    { id: 'apixd', label: 'XD apixd' },
    ...(magpieEntry ? [{ id: 'magpie', label: t?.('shell.tabMagpie') ?? 'Magpie Fusion' }] : []),
    { id: 'aggregate', label: t?.('shell.tabAggregate') ?? 'Providers' },
    { id: 'ledger', label: t?.('shell.tabLedger') ?? 'Dashboard' },
    { id: 'routing', label: t?.('shell.tabRouting') ?? 'Routing' },
    { id: 'gateway', label: t?.('shell.tabGateway') ?? 'Gateway' },
    { id: 'backup', label: t?.('shell.tabSettings') ?? 'Settings' },
  ]
  /** 中栏选中的渠道 id；空则由 ChannelPoolSection 退回第一家。 */
  const [selectedChannel, setSelectedChannel] = useState<string>('')
  const [page, setPage] = useState<string>(
    () => initialShellTab(rememberedShellTab(), shellTabs) ?? 'pool',
  )
  /**
   * 开关关掉时不能把用户留在已经不在列表里的页上。
   *
   * 两种情形会落到 `magpie`：一是旧版本留在 `localStorage` 里的
   * `xdpool.tab=magpie`（首帧已被上面的 `initialShellTab` 过滤，这里兜住开关在
   * 同一次会话里被关掉），二是用户正停在这一页时把开关关掉。后者必须主动回退，
   * 并且把记忆一起改掉 —— 否则下次打开设置又会按旧记忆回到这一页，白屏一次。
   */
  useEffect(() => {
    if (magpieEntry || page !== 'magpie') return
    setPage('pool')
    rememberShellTab('pool')
  }, [magpieEntry, page])
  /**
   * Which side an in-flight action belongs to.
   *
   * Both region cards are on screen at once now, so a single boolean would let
   * a click on the CN card paint "Detecting…" on the international card too.
   * The flag carries the region it belongs to: the pane that owns it shows the
   * progress wording, and BOTH panes stay disabled while it runs so a second
   * click cannot fire the same request twice.
   */
  const [busyRegion, setBusyRegion] = useState<PoolRegion | undefined>(undefined)
  /** Model-catalog refresh in flight (separate from the account rescan). */
  const [catalogBusyRegion, setCatalogBusyRegion] = useState<PoolRegion | undefined>(undefined)
  const [automationBusyRegion, setAutomationBusyRegion] = useState<PoolRegion | undefined>(undefined)
  /** The automation job currently running from the card, if any. */
  /**
   * The job currently starting, plus whether it was a forced re-run.
   *
   * The pair (not just the kind) is what lets the row that was pressed show its
   * own spinner and tell a normal press from a forced one.
   */
  const [automationJob, setAutomationJob] = useState<{ job: AutomationJobKind | 'all'; force: boolean } | undefined>(undefined)
  /** The region whose automation run was started, so only that card spins. */
  const [automationRunRegion, setAutomationRunRegion] = useState<PoolRegion | undefined>(undefined)
  /** Region whose model draft is being written, for the same reason. */
  const [savingModelsRegion, setSavingModelsRegion] = useState<PoolRegion | undefined>(undefined)
  /** Account id whose reserved-credit floor is being saved, if any. */
  const [reserveBusy, setReserveBusy] = useState<string | undefined>(undefined)
  const [flash, setFlash] = useState<string | undefined>(undefined)
  /** Account id whose daily claim is currently in flight. */
  const [checkinBusyId, setCheckinBusyId] = useState<string | undefined>(undefined)
  /** Account id whose enable/disable switch is in flight, if any. */
  const [accountBusyId, setAccountBusyId] = useState<string | undefined>(undefined)
  /**
   * The usage aggregate, or undefined until its first answer.
   *
   * Deliberately NOT filed per region, unlike `statusByRegion`: one recorder
   * backs both gateways and every row carries its own region, so filtering
   * here would hide half the calls and leave the panel total disagreeing with
   * the number the recorder actually reports.
   */
  const [usage, setUsage] = useState<UsageSummary | undefined>(undefined)
  /**
   * Draft model selection. `undefined` means "no local edits"; once a checkbox
   * is touched the draft takes over and is what the Save button posts. Discard
   * drops it back to the copy the server last reported.
   */
  const [draftByRegion, setDraftByRegion] = useState<Partial<Record<PoolRegion, Record<string, ModelDraftEntry>>>>({})
  /**
   * Whether a region's model pane is showing the WHOLE roster.
   *
   * Per region, and default off, because the pane opens on a card the user
   * scrolled to reach: thirteen full rows of mostly-disabled models pushed
   * everything else a screen and a half further down (the reported "无限往下
   * 续"). The enabled rows are what "my models" means; the rest are one click
   * away and the button says how many there are.
   */
  const [showAllModels, setShowAllModels] = useState<Partial<Record<PoolRegion, boolean>>>({})
  /**
   * The draft one region card is holding, if it holds any.
   *
   * Keyed by region rather than "whatever tab is in front": the two gateways
   * have different rosters, so edits made on the CN card must not leak into
   * the international list when the user works on both at once.
   */
  const setDraftFor = (region: PoolRegion, next: Record<string, ModelDraftEntry> | undefined): void => {
    setDraftByRegion(prev => ({ ...prev, [region]: next }))
  }
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  /**
   * Connectivity readings, keyed by the row's model id.
   *
   * Kept as a map rather than one slot because the user will click a second row
   * while the first answer is still arriving, and a single slot would make the
   * first row's result vanish behind the second row's.
   *
   * A reading is NEVER recomputed by the 5-second poll. That poll exists to keep
   * account state fresh; if it also refreshed probe results, a model that had
   * stopped answering would keep showing its last good answer forever, and the
   * button would read as broken. Measurements therefore live until the user
   * clicks again — which is also the only honest lifetime for a number that
   * describes a moment in time.
   */
  const [probes, setProbes] = useState<Readonly<Record<string, ModelProbeReading>>>({})
  /** The model whose probe is in flight, if any. */
  const [probingModel, setProbingModel] = useState<string | undefined>(undefined)
  /**
   * Send one real request to one model and record what came back.
   *
   * One probe at a time on purpose. Every call spends the user's credits, so a
   * user holding down a row must not be able to queue ten of them by accident;
   * and a single in-flight marker keeps the button disabled exactly where the
   * user is looking instead of greying out the whole list.
   */
  const testModel = useCallback(async (provider: string, model: string): Promise<void> => {
    if (probingModel !== undefined) return
    setProbingModel(model)
    try {
      const response = await fetch(POOL_MODEL_PROBE_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ provider, model }),
      })
      const body = await response.json() as PoolWebModelProbeResult | { error?: unknown }
      // A non-200 is reported as a failed probe carrying the route's own
      // message, not as a thrown error: the button's job is to say what is
      // wrong, and an exception would say "this build is broken" instead.
      const reading: ModelProbeReading = 'ok' in body
        ? {
            ok: body.ok,
            outputChars: typeof body.outputChars === 'number' ? body.outputChars : 0,
            ...typeof body.firstFrameMs === 'number' ? { firstFrameMs: body.firstFrameMs } : {},
            ...typeof body.error === 'string' ? { error: body.error } : {},
          }
        : {
            ok: false,
            outputChars: 0,
            error: typeof (body as { error?: unknown }).error === 'string'
              ? (body as { error: string }).error
              : `HTTP ${response.status}`,
          }
      setProbes(prev => ({ ...prev, [model]: reading }))
    } catch (error: unknown) {
      setProbes(prev => ({
        ...prev,
        [model]: {
          ok: false,
          outputChars: 0,
          error: error instanceof Error && error.message !== '' ? error.message : 'the probe could not be sent',
        },
      }))
    } finally {
      setProbingModel(undefined)
    }
  }, [probingModel])
  /**
   * Fetch one region's status. `region` is a parameter rather than a closure
   * read so the callback identity does not change with the tab: the polling
   * effect can key off it without restarting on every switch, and each region's
   * last answer stays in its own slot (see `statusByRegion`).
   *
   * `mode` decides whether the server may answer from its 90-second document
   * (`cache`, the poll and post-action reloads) or must probe upstream now
   * (`refresh`, a user pressing 刷新). Post-action reloads can stay on `cache`
   * because the action's own route already dropped the cached document.
   */
  const refresh = useCallback(async (
    region: PoolRegion,
    signal?: AbortSignal,
    mode: 'cache' | 'refresh' = 'cache',
  ): Promise<PoolWebStatus | undefined> => {
    try {
      const response = await fetch(`${POOL_STATUS_PATH}?region=${region}&${mode === 'refresh' ? 'refresh=1' : 'cache=1'}`, {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
        ...signal === undefined ? {} : { signal },
      })
      const value: unknown = await response.json().catch(() => undefined)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      if (mounted.current && signal?.aborted !== true) {
        setStatusByRegion(prev => ({ ...prev, [region]: value as PoolWebStatus }))
        setError(undefined)
      }
      // Returned so a caller that needs to poll a field (the automation run
      // state) can read the fresh value instead of a stale render.
      return value as PoolWebStatus
    } catch (cause: unknown) {
      if (mounted.current && signal?.aborted !== true) {
        setError(cause instanceof Error ? cause.message : String(cause))
      }
      return undefined
    }
  }, [])
  /**
   * Read the scan-login roster, for the two lanes' vendor names and nothing else.
   *
   * Called once on mount rather than on the poll timer: the roster this plugin
   * publishes is static for the life of the process, so a timer would only
   * re-read a document that cannot have changed. A failure is swallowed for the
   * same reason the usage panel's is — `brandOf` falls back to the tab label,
   * which is thin but true, and a lane that refuses to draw because a second
   * document did not arrive would be a worse answer than the one it has.
   */
  const refreshChannels = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const response = await fetch(POOL_CHANNELS_PATH, {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
        ...signal === undefined ? {} : { signal },
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const body: unknown = await response.json().catch(() => undefined)
      const roster = (body as { channels?: unknown } | undefined)?.channels
      if (mounted.current && signal?.aborted !== true && Array.isArray(roster)) {
        setChannels(roster as PoolWebChannel[])
      }
    } catch {
      // Kept quiet; see above.
    }
  }, [])
  /**
   * Poll every region card that is on screen.
   *
   * Both cards render at once now, so the old single-region tick would have
   * left the other card's numbers frozen while the user read them. The card
   * the user is looking at is fetched first so a slow second answer cannot
   * delay it.
   *
   * `activeRegion` stays in the dependency list on purpose: it is what orders
   * the fetch, so switching which card is in front re-issues immediately
   * instead of waiting for the next tick.
   */
  useEffect(() => {
    const controller = new AbortController()
    const poll = (): void => {
      /* Hidden tab: keep the last numbers rather than probing upstream for nobody. */
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      for (const region of [activeRegion, ...REGION_CARDS.filter(other => other !== activeRegion)]) {
        void refresh(region, controller.signal)
      }
    }
    poll()
    const timer = window.setInterval(poll, POLL_INTERVAL_MS)
    /* Coming back is a reader arriving: read once immediately, then resume the timer. */
    const onVisible = (): void => {
      if (document.visibilityState !== 'hidden') poll()
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearInterval(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
      controller.abort()
    }
  }, [refresh, activeRegion])
  /**
   * Read the scan-login roster once, and again whenever the user comes back to
   * this page.
   *
   * Re-reading on return is cheap and keeps the lane's vendor name honest. The
   * roster is a local document that cannot change while the process lives, so
   * this is about the user coming BACK to a card they had left on another page —
   * not about polling something that moves.
   */
  useEffect(() => {
    if (page !== 'pool') return
    const controller = new AbortController()
    void refreshChannels(controller.signal)
    return () => { controller.abort() }
  }, [page, refreshChannels])
  /**
   * Fetch the usage aggregate.
   *
   * A failure is swallowed on purpose. The panel failing to read its numbers
   * must not blank the card or raise the shared error banner: the pool still
   * serves conversations perfectly well, and the next poll tries again. Keeping
   * the previous answer is also the honest rendering of "I could not refresh
   * this", where clearing would claim "there has been no usage at all".
   */
  const refreshUsage = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const response = await fetch(POOL_USAGE_PATH, {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
        ...signal === undefined ? {} : { signal },
      })
      const value: unknown = await response.json().catch(() => undefined)
      // 503 means this build has no recorder; that is an absence of a panel,
      // not an error worth showing, so leave the state undefined and stop.
      if (!response.ok) return
      if (mounted.current && signal?.aborted !== true) setUsage(value as UsageSummary)
    } catch {
      // Kept quiet; see above.
    }
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    void refreshUsage(controller.signal)
    const timer = window.setInterval(() => { void refreshUsage(controller.signal) }, POLL_INTERVAL_MS)
    return () => {
      window.clearInterval(timer)
      controller.abort()
    }
  }, [refreshUsage])
  /**
   * Re-scan the credential folders for one region.
   *
   * Takes the region explicitly now that both cards are on screen: a click on
   * the CN card must re-read the CN folders, and the flash it reports belongs to
   * that card. The button beside it ("clear all cooldowns") stays available on
   * both sides, so the argument is what tells them apart.
   */
  const rescan = async (region: PoolRegion): Promise<void> => {
    setBusyRegion(region)
    setFlash(undefined)
    try {
      const response = await fetch(POOL_RESCAN_PATH, {
        method: 'POST', headers: { accept: 'application/json' }, credentials: 'same-origin',
      })
      const body = await response.json() as { accounts?: number; error?: string }
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
      await refresh(region)
      if (mounted.current) setFlash(t?.('row.accountsRescanned', { count: body.accounts ?? 0 }) ?? '')
    } catch (cause: unknown) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mounted.current) setBusyRegion(undefined)
    }
  }
  /**
   * Re-fetch the upstream model catalog for both regions.
   *
   * Its own action, and its own BUTTON, because the account rescan beside it
   * could not do this job: when the startup fetch failed, the picker held the
   * shorter built-in list and "detect accounts again" left it untouched, so the
   * only recovery was restarting DSH. Users reasonably assumed the button
   * covered both.
   *
   * The route itself still refreshes BOTH regions (that is the recovery being
   * offered), but the report and the flash are filed under the region whose
   * button was pressed, so the number quoted is the one that card is showing.
   */
  const refreshCatalog = async (region: PoolRegion): Promise<void> => {
    setCatalogBusyRegion(region)
    setFlash(undefined)
    try {
      const response = await fetch(POOL_CATALOG_REFRESH_PATH, {
        method: 'POST', headers: { accept: 'application/json' }, credentials: 'same-origin',
      })
      const body = await response.json() as {
        regions?: Record<string, { source?: string; models?: number }>
        error?: string
      }
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
      for (const other of REGION_CARDS) await refresh(other)
      const here = body.regions?.[region]
      if (mounted.current) {
        setFlash(here?.source === 'live'
          ? (t?.('row.catalogRefreshed', { count: here.models ?? 0 }) ?? '')
          : (t?.('row.catalogRefreshOffline') ?? ''))
      }
    } catch (cause: unknown) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mounted.current) setCatalogBusyRegion(undefined)
    }
  }

  /**
   * Claim one account's daily check-in. The account id travels in the body so
   * the Host can never guess: a click on account B's button can only ever
   * collect account B's reward. The status is re-read afterwards so the card
   * reflects the new streak / total without waiting for the next poll.
   */
  const claimCheckin = async (region: PoolRegion, accountId: string): Promise<void> => {
    setCheckinBusyId(accountId)
    setFlash(undefined)
    try {
      const response = await fetch(POOL_CHECKIN_PATH, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ accountId }),
      })
      const body = await response.json().catch(() => undefined) as
        | { claim?: { credit?: number }; error?: string }
        | undefined
      if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`)
      await refresh(region)
      const credit = body?.claim?.credit ?? 0
      if (mounted.current) {
        setFlash(t?.('row.checkinClaimedReward', { credit: formatNumber(credit) })
          ?? `Claimed +${formatNumber(credit)} credits`)
      }
    } catch (cause: unknown) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mounted.current) setCheckinBusyId(undefined)
    }
  }
  /**
   * Switch one account in or out of the pool.
   *
   * The id travels in the body and the host validates it against the accounts it
   * really knows, so a stale tab cannot write an orphan id. Disabling only stops
   * the account from being picked — it stays listed so it can be turned back on —
   * and the change is saved through the settings section, so it survives a
   * restart and is re-applied after every re-scan.
   */
  /**
   * The status of one region, or undefined until its first answer.
   *
   * Per region because both cards render at once: a click on the CN card must
   * read CN accounts, and a write derived from "the accounts this card shows"
   * has to come from the same slice or it would file a CN account id into the
   * international list.
   */
  const statusOf = (region: PoolRegion): PoolWebStatus | undefined => statusByRegion[region]
  const toggleAccountDisabled = async (region: PoolRegion, accountId: string, disabled: boolean): Promise<void> => {
    const write = settingsScope?.set
    if (write === undefined) {
      setError(t?.('row.modelsSaveError', { message: 'settings scope is read-only' })
        ?? 'settings scope is read-only')
      return
    }
    setAccountBusyId(accountId)
    setFlash(undefined)
    try {
      // Derived from the status THIS card holds, so the write is a
      // read-modify-write of the full list and two clicks cannot clobber.
      const current = (statusOf(region)?.accounts ?? [])
        .filter(account => account.disabled === true)
        .map(account => account.id)
      const next = disabled
        ? (current.includes(accountId) ? current : [...current, accountId])
        : current.filter(id => id !== accountId)
      await write.call(settingsScope, 'disabledAccountIds', next)
      await refresh(region)
    } catch (cause: unknown) {
      const message = cause instanceof Error ? cause.message : String(cause)
      if (mounted.current) {
        setError(t?.('row.accountToggleError', { message }) ?? 'Could not switch the account: ' + message)
      }
    } finally {
      if (mounted.current) setAccountBusyId(undefined)
    }
  }
  /**
   * Throw one account out of the pool for good, or take it back.
   *
   * The host owns the ignore file, so this is a plain route call: no settings
   * scope is involved, which is also why it keeps working on a profile whose
   * settings section is read-only.
   */
  const setAccountIgnored = async (region: PoolRegion, accountId: string, ignored: boolean): Promise<void> => {
    setAccountBusyId(accountId)
    setFlash(undefined)
    try {
      const response = await fetch(POOL_ACCOUNT_IGNORE_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId, ignored }),
      })
      if (!response.ok) {
        const detail = await response.json().catch(() => ({})) as { error?: string }
        throw new Error(detail.error ?? `HTTP ${response.status}`)
      }
      await refresh(region)
    } catch (cause: unknown) {
      const message = cause instanceof Error ? cause.message : String(cause)
      if (mounted.current) {
        setError(t?.('row.accountIgnoreError', { message }) ?? 'Could not change the ignore list: ' + message)
      }
    } finally {
      if (mounted.current) setAccountBusyId(undefined)
    }
  }
  /**
   * Pin one account to be tried first, or clear the pin.
   *
   * A plain route call, for the same reason as {@link setAccountIgnored}: the pin
   * lives in a plugin-owned file the CLI also writes, so there is no settings
   * section to write and the button keeps working on a read-only profile.
   *
   * `null` clears rather than naming a sentinel: "no preference" is a real state
   * the user has to be able to return to, and the host owns the decision about
   * whether a given id is still usable — the card cannot see accounts that a
   * scan has not returned yet.
   */
  const setPreferredAccount = async (region: PoolRegion, accountId: string | null): Promise<void> => {
    setAccountBusyId(accountId ?? 'none')
    setFlash(undefined)
    try {
      const response = await fetch(POOL_ACCOUNT_PREFER_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId }),
      })
      if (!response.ok) {
        const detail = await response.json().catch(() => ({})) as { error?: string }
        throw new Error(detail.error ?? `HTTP ${response.status}`)
      }
      // Both cards re-read: the pin is one global choice, so leaving the other
      // region's rows showing a stale "preferred" mark would be a lie.
      await Promise.all(REGION_CARDS.map(other => refresh(other)))
    } catch (cause: unknown) {
      const message = cause instanceof Error ? cause.message : String(cause)
      if (mounted.current) {
        setError(t?.('row.accountPreferError', { message }) ?? 'Could not set the preferred account: ' + message)
      }
    } finally {
      if (mounted.current) setAccountBusyId(undefined)
    }
  }
  /**
   * The model rows one region card shows, plus whether they can be edited.
   *
   * Derived per region instead of once for the focused tab: both cards list
   * models at the same time now, and their rosters differ, so a single
   * `modelDraft` would have made the CN card render the international model
   * list the moment the user clicked a checkbox on the other side.
   */
  const modelStateOf = (region: PoolRegion): {
    draft: Record<string, ModelDraftEntry>
    editable: boolean
    dirty: boolean
    enabled: number
    missing: readonly string[]
  } => {
    const here = statusOf(region)
    const local = draftByRegion[region]
    const rows = local ?? (here === undefined ? {} : draftFromStatus(here))
    // Count what the CATALOG can show, and separately note anything the saved
    // selection names that the catalog no longer lists.
    //
    // The two numbers disagreeing is what a user reads as "it reset to 1 of 14"
    // after a restart: the saved list still holds five ids, but the roster that
    // came back from the gateway that time held only one of them. Neither number
    // is wrong — the disagreement itself is the information, and it used to be
    // invisible. `missing` names those ids so the card can say "still saved but
    // not offered right now" instead of letting the count look like a reset.
    const listed = new Set(Object.keys(rows))
    const saved = here?.selection.enabledModelIds ?? []
    const missing = saved.filter(id => !listed.has(id))
    return {
      draft: rows,
      editable: settingsWritable,
      dirty: local !== undefined && here !== undefined && draftIsDirty(here, local),
      enabled: Object.values(rows).filter(entry => entry.enabled).length,
      missing,
    }
  }
  /**
   * One clock reading per render, shared by every card's sort and rows.
   *
   * Taken once so a list cannot disagree with itself: calling `new Date()`
   * per row would let a model be "free" for the badge and "not free" for the
   * sort if the window boundary happened to fall between two rows.
   *
   * A promotion boundary is not a re-render trigger — the card refreshes on its
   * own poll, which is frequent enough for a badge that changes twice a day.
   */
  const now = new Date()
  const toggleModel = (region: PoolRegion, id: string): void => {
    const here = statusOf(region)
    if (here === undefined) return
    const local = draftByRegion[region]
    const base = local ?? draftFromStatus(here)
    const entry = base[id]
    if (entry === undefined) return
    setDraftFor(region, { ...base, [id]: { ...entry, enabled: !entry.enabled } })
  }
  const toggleModelImage = (region: PoolRegion, id: string): void => {
    const here = statusOf(region)
    if (here === undefined) return
    const local = draftByRegion[region]
    const base = local ?? draftFromStatus(here)
    const entry = base[id]
    if (entry === undefined) return
    setDraftFor(region, { ...base, [id]: { ...entry, images: !entry.images } })
  }
  const setModelBudget = (region: PoolRegion, id: string, budget: number): void => {
    const here = statusOf(region)
    if (here === undefined) return
    const local = draftByRegion[region]
    const base = local ?? draftFromStatus(here)
    const entry = base[id]
    if (entry === undefined) return
    setDraftFor(region, { ...base, [id]: { ...entry, budget } })
  }
  /**
   * Throw one region's model edits away.
   *
   * Scoped to that card: discarding the international draft while looking at the
   * CN card would silently undo work the user did on the other side.
   */
  const discardModels = (region: PoolRegion): void => {
    setDraftFor(region, undefined)
    setFlash(undefined)
  }
  /**
   * Persist one region's model draft.
   *
   * The write goes through `settingsScope` rather than a bespoke route: that is
   * the same document the model picker reads, so one save covers every account
   * and survives account rotation — the selection is a property of the pool,
   * not of whichever account happens to be serving right now.
   *
   * One settings key per region (`MODEL_SELECTION_KEY`) because the two
   * gateways publish different rosters: saving the CN list must never rewrite
   * the international one. The card refuses an empty enable-list, because
   * saving one would leave the picker with nothing to offer and no obvious way
   * back.
   */
  const saveModels = async (region: PoolRegion): Promise<void> => {
    const local = draftByRegion[region]
    if (local === undefined || statusOf(region) === undefined) return
    if (Object.values(local).every(entry => !entry.enabled)) {
      setError(t?.('row.modelsEmpty') ?? 'No model enabled')
      return
    }
    const write = settingsScope?.set
    if (write === undefined) {
      setError(t?.('row.modelsSaveError', { message: 'settings scope is read-only' })
        ?? 'settings scope is read-only')
      return
    }
    setSavingModelsRegion(region)
    setFlash(undefined)
    try {
      // Every id the catalog knows about, so a model added upstream while the
      // card sat open is not silently dropped by an unrelated save.
      const enabledModelIds = Object.entries(local).filter(([, e]) => e.enabled).map(([id]) => id)
      const imageModelIds = Object.entries(local).filter(([, e]) => e.images).map(([id]) => id)
      /**
       * The other half of the image switches: every model the card SHOWED as
       * image-capable and the user left unticked.
       *
       * Without this list a save could only say "these are on", so the next read
       * had to guess what an absent id meant — and it guessed "off", which is
       * what turned each newly added upstream model text-only (issue #355).
       * Restricted to the vendor-capable rows: recording "off" for a text-only
       * model would be a claim about a switch that does not exist.
       */
      const vendorImages = new Set(statusOf(region)?.models.filter(model => model.supportsImages).map(model => model.id) ?? [])
      const imageOffModelIds = Object.entries(local)
        .filter(([id, e]) => !e.images && vendorImages.has(id))
        .map(([id]) => id)
      const contextBudgets: Record<string, number> = {}
      for (const [id, entry] of Object.entries(local)) {
        if (entry.budget !== undefined) contextBudgets[id] = entry.budget
      }
      // The host reports a revision conflict by RETURNING false, not by throwing
      // (it has already re-read the document). Discarding that value is how a
      // rejected write used to be announced as "saved" (issue #75).
      const accepted = await write.call(
        settingsScope,
        MODEL_SELECTION_KEY[region],
        { enabledModelIds, imageModelIds, imageOffModelIds, contextBudgets },
      )
      if (accepted === false) {
        // Keep the draft: the user's ticks are still the thing they meant to
        // save, and a rollback would invite them to re-save the stale list.
        if (mounted.current) {
          setError(t?.('row.modelsConflict') ?? 'The settings changed elsewhere; review and save again')
        }
        return
      }
      // Re-read BEFORE dropping the draft. `setDraftFor(region, undefined)` does
      // not mean "keep showing what I just wrote" — it means "fall back to the
      // last status the pool reported", which is refreshed by a 30s poll. Without
      // this read the card paints the PRE-save list for up to half a minute, and
      // a second click in that window saves the rolled-back selection.
      const reread = await refresh(region)
      if (reread === undefined) {
        // The write landed but we cannot prove what it landed on; keeping the
        // draft is the honest state, and the poll will settle it shortly.
        if (mounted.current) setFlash(t?.('row.modelsSaved') ?? 'Saved')
        return
      }
      setDraftFor(region, undefined)
      if (mounted.current) setFlash(t?.('row.modelsSaved') ?? 'Saved')
    } catch (cause: unknown) {
      if (mounted.current) {
        setError(t?.('row.modelsSaveError', { message: cause instanceof Error ? cause.message : String(cause) })
          ?? String(cause))
      }
    } finally {
      if (mounted.current) setSavingModelsRegion(undefined)
    }
  }
  /**
   * Choose how the pool spends its accounts.
   *
   * Not per region, and that is a host fact rather than a shortcut: the
   * settings schema holds ONE `distribution` key, `applyConfigFromSource` reads
   * it into the single pool instance, and both region providers draw accounts
   * from that one pool. A `distributionCn` / `distributionGlobal` pair would
   * have looked tidier and been silently dropped by the schema, so the mode
   * stays shared and the choice is written from the card that shows it.
   *
   * Both regions are refreshed afterwards so the mode is echoed in both cards
   * at once rather than one updating and the other going quietly stale.
   */
  const setDistribution = async (region: PoolRegion, next: PoolDistribution): Promise<void> => {
    const write = settingsScope?.set
    if (write === undefined) {
      setError(t?.('row.modelsSaveError', { message: 'settings scope is read-only' })
        ?? 'settings scope is read-only')
      return
    }
    setFlash(undefined)
    try {
      await write.call(settingsScope, 'distribution', next)
      for (const other of REGION_CARDS) await refresh(other)
    } catch (cause: unknown) {
      if (mounted.current) setError(String(cause))
    }
  }
  /**
   * Turn the sidebar row on or off (issue #70).
   *
   * Written through the same settings field `apply()` reads, so the two agree
   * without a new endpoint. The row itself is owned by the bundle registration,
   * so the mirror's change notification is what makes this take effect without a
   * restart on hosts that publish one; everywhere else it lands on next launch,
   * which the hint text says rather than implies.
   */
  const setSidebarRow = async (next: boolean): Promise<void> => {
    const write = settingsScope?.set
    if (write === undefined) {
      setError(t?.('row.modelsSaveError', { message: 'settings scope is read-only' })
        ?? 'settings scope is read-only')
      return
    }
    setSidebarRowBusy(true)
    setFlash(undefined)
    try {
      const accepted = await write.call(settingsScope, SIDEBAR_ROW_FIELD, next)
      if (accepted === false) {
        if (mounted.current) {
          setError(t?.('row.modelsConflict') ?? 'The settings changed elsewhere; review and save again')
        }
        return
      }
      if (mounted.current) setSidebarRowState(next)
    } catch (cause: unknown) {
      if (mounted.current) setError(String(cause))
    } finally {
      if (mounted.current) setSidebarRowBusy(false)
    }
  }
  /**
   * Show or hide the native quota indicator near the model selector.
   *
   * Persisted through the same host settings scope as `sidebarRow`; turning it off
   * unmounts the composer indicator and stops its indicator-only polling without
   * affecting shared quota data services or model routing.
   */
  const setQuotaIndicator = async (next: boolean): Promise<void> => {
    const write = settingsScope?.set
    if (write === undefined) {
      setError(t?.('row.modelsSaveError', { message: 'settings scope is read-only' })
        ?? 'settings scope is read-only')
      return
    }
    setQuotaIndicatorBusy(true)
    setFlash(undefined)
    try {
      const accepted = await write.call(settingsScope, QUOTA_INDICATOR_FIELD, next)
      if (accepted === false) {
        if (mounted.current) {
          setError(t?.('row.modelsConflict') ?? 'The settings changed elsewhere; review and save again')
        }
        return
      }
      if (mounted.current) setQuotaIndicatorState(next)
    } catch (cause: unknown) {
      if (mounted.current) setError(String(cause))
    } finally {
      if (mounted.current) setQuotaIndicatorBusy(false)
    }
  }
  /**
   * 列出 / 隐藏侧栏里的 Magpie 页。
   *
   * 与 `sidebarRow` 走同一个设置作用域、同一套冲突判定。只改入口显隐，
   * 不碰后端的 `magpieMode`：关掉这一项之后，插件仍然按原来的模式提供模型，
   * 只是侧栏里不再有那个页签。关掉时若正停在 Magpie 页，由上面的 effect 送回
   * 账号池 —— 写在这里会多一条隐形依赖，放在 effect 里才是「状态决定页面」。
   */
  const setMagpieEntry = async (next: boolean): Promise<void> => {
    const write = settingsScope?.set
    if (write === undefined) {
      setError(t?.('row.modelsSaveError', { message: 'settings scope is read-only' })
        ?? 'settings scope is read-only')
      return
    }
    setMagpieEntryBusy(true)
    setFlash(undefined)
    try {
      const accepted = await write.call(settingsScope, MAGPIE_ENTRY_FIELD, next)
      if (accepted === false) {
        if (mounted.current) {
          setError(t?.('row.modelsConflict') ?? 'The settings changed elsewhere; review and save again')
        }
        return
      }
      if (mounted.current) setMagpieEntryState(next)
    } catch (cause: unknown) {
      if (mounted.current) setError(String(cause))
    } finally {
      if (mounted.current) setMagpieEntryBusy(false)
    }
  }
  /**
   * Switch the daily-points automation on or off.
   *
   * This used to write `settingsScope.set('automation', …)` — the settings FORM
   * controller — which only persists the document. The running scheduler is
   * re-applied from a host event that some builds never emit (the code carries a
   * 10-second fallback for the model selection and none for automation), so the
   * write succeeded, the scheduler stayed off, and the switch snapped back with
   * no error at all.
   *
   * Now it posts to the plugin's own route, which writes the document, applies
   * it to the scheduler, and answers the scheduler's real status. A response
   * whose `automation.enabled` disagrees with the request is treated as a
   * failure — the card never paints a state the backend did not confirm.
   *
   * The schedule is CN-only (the international gateway has no growth system at
   * all), so this is written from the CN card and both keys are refreshed: the
   * scheduler is one shared process, and a stale CN number showing under the
   * international card would be a lie.
   */
  const setAutomationEnabled = async (region: PoolRegion, enabled: boolean): Promise<void> => {
    const existing = statusOf(region)?.automation
    setAutomationBusyRegion(region)
    setFlash(undefined)
    try {
      /*
       * Every schedule field is carried along, `travelHours` included: a save
       * that dropped one would leave the document it just showed unrepairable.
       * Each list falls back to the host's own defaults, so a document holding
       * `[]` (the shape the schema materializes for "never configured") is
       * healed by the next toggle instead of being written back unrunnable.
       */
      const response = await fetch(POOL_AUTOMATION_SET_PATH, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          enabled,
          hours: {
            checkinHours: hoursOrDefault(existing?.checkinHours, DEFAULT_AUTOMATION_HOURS.checkin),
            reportHours: hoursOrDefault(existing?.reportHours, DEFAULT_AUTOMATION_HOURS.report),
            taskHours: hoursOrDefault(existing?.taskHours, DEFAULT_AUTOMATION_HOURS.tasks),
            streakHours: hoursOrDefault(existing?.streakHours, DEFAULT_AUTOMATION_HOURS.streak),
            travelHours: hoursOrDefault(existing?.travelHours, DEFAULT_AUTOMATION_HOURS.travel),
            compensationHours: hoursOrDefault(existing?.compensationHours, DEFAULT_AUTOMATION_HOURS.compensation),
          },
        }),
      })
      const body = await response.json().catch(() => undefined) as
        | { error?: unknown; automation?: { enabled?: unknown } }
        | undefined
      if (!response.ok) {
        throw new Error(typeof body?.error === 'string' && body.error !== ''
          ? body.error
          : `HTTP ${String(response.status)}`)
      }
      if (body?.automation?.enabled !== enabled) {
        throw new Error(`自动化没有生效（期望 ${String(enabled)}）`)
      }
      for (const other of REGION_CARDS) await refresh(other)
      if (mounted.current) {
        setFlash(enabled
          ? (t?.('row.autoOnDone') ?? '积分自动化已开启')
          : (t?.('row.autoOffDone') ?? '积分自动化已关闭'))
      }
    } catch (cause: unknown) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mounted.current) setAutomationBusyRegion(undefined)
    }
  }
  /**
   * Run the whole automation pass now.
   *
   * The route only STARTS the pass: a full run takes tens of seconds, which is
   * far too long to hold a request open. This watches the scheduler status until
   * the run settles, so the panel can show "running" honestly and report the
   * result when it lands.
   */
  const runAutomationJob = async (
    region: PoolRegion,
    job: AutomationJobKind | 'all' = 'all',
    force = false,
  ): Promise<void> => {
    setAutomationJob({ job, force })
    setAutomationRunRegion(region)
    setFlash(undefined)
    try {
      const response = await fetch(POOL_AUTOMATION_RUN_PATH, {
        method: 'POST',
        headers: { 'accept': 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        /*
         * Force is only named when the caller asked for it: a normal run must
         * never carry `force: true` by accident, or one row's press would turn
         * every later normal press into a forced re-run.
         */
        body: JSON.stringify(force ? { job, force: true } : { job }),
      })
      const body = await response.json() as { error?: string; started?: boolean }
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
      /*
       * `started: false` means NOTHING was launched: either a run is already in
       * flight, or this job already ran inside the current hour (the host's
       * scheduler answers that without a run). It must never read as a success,
       * so the flag is remembered and the outcome flash below refuses to claim
       * a completion for it.
       */
      const started = body.started !== false
      if (!started && mounted.current) {
        setFlash(t?.('row.autoAlreadyRunning') ?? 'A run is already in progress')
      }
      // Poll until the scheduler reports the run finished. Bounded so a wedged
      // run cannot leave the button spinning forever. One scheduler serves both
      // regions, so its state is read from the CN slice — the only one that
      // carries an automation block at all.
      let settled = false
      for (let attempt = 0; attempt < AUTOMATION_POLL_ATTEMPTS; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, AUTOMATION_POLL_MS))
        if (!mounted.current) return
        const fresh = await refresh(region)
        if (fresh?.automation?.runInProgress === false) { settled = true; break }
      }
      const latest = await refresh(region)
      if (mounted.current) {
        if (!started) {
          /* Keep the "nothing was launched" message: there is no result to report. */
        } else if (!settled) {
          setFlash(t?.('row.autoRunTimeout') ?? 'Still running; check back in a moment')
        } else if (job === 'all') {
          setFlash(t?.('row.autoRunDone') ?? 'Automation pass finished')
        } else {
          /* One job: the row's own counters are the honest result. */
          const state = latest?.automation?.jobs[job]
          setFlash(t?.('row.autoRan', { count: state?.ok ?? 0, failed: state?.failed ?? 0 })
            ?? `Done: ${String(state?.ok ?? 0)} account(s) ok, ${String(state?.failed ?? 0)} failed`)
        }
      }
    } catch (cause: unknown) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mounted.current) {
        setAutomationJob(undefined)
        setAutomationRunRegion(undefined)
      }
    }
  }
  /**
   * Save one account reserved-credit floor.
   *
   * A reserve only protects credits if the pool knows the balance, so this
   * also refreshes the account list afterwards: the reserve badge appears
   * as soon as the reading crosses the floor.
   *
   * The key is NOT per region, and does not need to be: `creditReserves` is a
   * flat document keyed by account id, and account ids are unique across both
   * gateways, so the write cannot land in the wrong place. The region argument
   * only decides which card re-reads itself.
   *
   * Returns whether the host CONFIRMED the write. The card keys its inline
   * "saved / not saved" note off this, so a failure is shown where the user is
   * looking instead of only in the card-level notice line.
   */
  const saveCreditReserve = async (region: PoolRegion, accountId: string, reserve: number): Promise<boolean> => {
    setReserveBusy(accountId)
    setFlash(undefined)
    try {
      const response = await fetch(POOL_CREDIT_RESERVE_PATH, {
        method: 'POST',
        headers: { 'accept': 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ accountId, reserve }),
      })
      const body = await response.json() as { error?: string }
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
      await refresh(region)
      if (mounted.current) {
        setFlash(reserve > 0
          ? (t?.('row.reserveSaved', { credits: reserve }) ?? `Keeping ${reserve} credits`)
          : (t?.('row.reserveCleared') ?? 'Reserve cleared'))
      }
      return true
    } catch (cause: unknown) {
      // Reported to the caller (inline note) AND to the card-level error line:
      // the inline note says what failed, the line says why.
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause))
      return false
    } finally {
      if (mounted.current) setReserveBusy(undefined)
    }
  }
  const title = t?.('row.title') ?? 'XD Pool'
  const description = t?.('row.desc') ?? ''
  /**
   * The vendor behind one lane, as the login page describes it.
   *
   * Both pool lanes ARE two of the thirteen scan-login channels — the pack
   * registers adapters for `buddy` and `workbuddy` too, and this plugin wins
   * that registration. So the pool page does not need its own copy of the
   * vendor's name: it reads the same roster the login page reads and looks the
   * lane up by its channel id.
   *
   * Falling back to the tab label is honest rather than decorative. Before the
   * roster has loaded — or if the channels document could not be read — the lane
   * still has to be nameable, and "国内版" is true while it is thin.
   */
  const brandOf = (region: PoolRegion): {
    name: string
    sub: string
    note: string
  } => {
    const fallbackName = region === 'cn'
      ? (t?.('row.tabCn') ?? 'CN')
      : (t?.('row.tabGlobal') ?? 'Global')
    const found = channels.find(channel => channel.id === REGION_CHANNEL_BY_REGION[region])
    if (found === undefined) {
      return { name: fallbackName, sub: '', note: t?.('row.regionWaiting') ?? '' }
    }
    return {
      name: found.name,
      sub: found.domain === undefined ? found.org : `${found.org} · ${found.domain}`,
      note: found.note,
    }
  }
  /**
   * Per-card derived state, computed once per card from its own slice of the
   * status document.
   *
   * Every one of these used to be a single value read from the focused tab,
   * which was fine when only one card existed. With both cards on screen a
   * shared `accountCount` would have let the international card render the
   * domestic account total, so each of them is now computed from the card's own
   * region and the card reads only its own.
   */
  const cardOf = (region: PoolRegion): RegionCardModel => {
    const here = statusOf(region)
    const accountCount = here?.accounts.length ?? 0
    const cooling = here?.cooling ?? 0
    const idle = here === undefined && error === undefined
    const hasHealthy = accountCount > 0 && cooling < accountCount
    const state: 'ok' | 'error' | 'idle' = error !== undefined
      ? 'error'
      : (idle ? 'idle' : (hasHealthy ? 'ok' : 'idle'))
    const models = here?.models ?? []
    const modelState = modelStateOf(region)
    const brand = brandOf(region)
    const activeAccount = here?.activeAccountId === undefined
      ? undefined
      : (here.accounts.find(account => account.id === here.activeAccountId))
    return {
      region,
      status: here,
      accountCount,
      cooling,
      idle,
      hasHealthy,
      state,
      regionLabel: region === 'cn'
        ? (t?.('row.tabCn') ?? 'CN')
        : (t?.('row.tabGlobal') ?? 'Global'),
      brandName: brand.name,
      brandSub: brand.sub,
      brandNote: brand.note,
      stateLabel: error !== undefined
        ? (t?.('row.requestFailed') ?? 'Request failed')
        : accountCount === 0
          ? (t?.('row.regionEmpty') ?? t?.('row.poolEmpty') ?? 'No account yet')
          : state === 'ok'
            ? (t?.('row.ok') ?? 'Healthy')
            : (t?.('row.allCooling') ?? 'All cooling'),
      models,
      modelState,
      activeAccount,
      automation: region === 'cn' ? here?.automation : undefined,      automationTotals: automationTotalsOf(here),
      /** 'ok' also covers "no accounts yet": a lane with nothing to serve is
          healthy as a lane, it simply has no roster. Only an unreadable
          document is an error, so the pill never claims a fault that is really
          just an empty sign-in list. */
      cardState: error !== undefined
        ? 'error'
        : (accountCount > 0 && cooling < accountCount ? 'ok' : 'cooling'),
    }
  }
  /*
   * The pool page's own header. The pages that read a different document
   * (channels, providers) render theirs, because each has its own actions and
   * its own reason to be empty.
   *
   * The per-region actions moved DOWN into the region cards: a page-level
   * rescan button cannot say which lane it will scan, and with both cards on
   * screen "Detect accounts again" at the top of the page was a question with
   * no answer. Every action here targets exactly one lane, so the header is
   * left without buttons rather than given one that has to guess.
   */
  return (
    <PoolShell
      t={t}
      version={POOL_VERSION}
      avatar={POOL_CARD_AVATAR}
      tabs={shellTabs}
      active={page}
      onSelect={setPage}
      theme={theme}
      /* 账号池是三列（有中栏），其余六页是两列 */
      wide={page !== 'pool'}
      /* 设计稿里没有页面级 hero：标题在中栏的 list-head 里 */
    >
      {page === 'aggregate' ? <AggregatePage t={t} />
        : page === 'apixd' ? <ApixdPage />
        : page === 'magpie' && magpieEntry ? <MagpieFusionPage t={t} bridgePanel={<LocalBridgeAccessPanel />} />
        : page === 'ledger' ? <LedgerPage t={t} usage={usage} />
                  : page === 'routing' ? <RoutingPage t={t} />
                : page === 'gateway' ? <GatewayPage t={t} />
                  : page === 'backup' ? (
                    <BackupPanel
                      t={t}
                      version={POOL_VERSION}
                      theme={theme}
                      onTheme={setTheme}
                      sidebarRow={sidebarRow}
                      sidebarRowBusy={sidebarRowBusy}
                      settingsWritable={settingsWritable}
                      onSidebarRow={next => { void setSidebarRow(next) }}
                      quotaIndicator={quotaIndicator}
                      quotaIndicatorBusy={quotaIndicatorBusy}
                      onQuotaIndicator={next => { void setQuotaIndicator(next) }}
                      magpieEntry={magpieEntry}
                      magpieEntryBusy={magpieEntryBusy}
                      onMagpieEntry={next => { void setMagpieEntry(next) }}
                    />
                  )
                  : <>
              
              {/* Issue #70: a switch over the sidebar entry, and only over it.
                  The Settings page keeps the card either way (that is the
                  escape hatch — hiding the row must never leave the switch out
                  of reach), and the model pool is untouched: this is a question
                  about where the page is reachable from, not about what it
                  serves. */}


              {/* dsm-xdpool-regions 是几处测试的锚点，挂在这里标记「这一页是账号池」 */}
              <div className="dsm-xdpool-regions dsm-xdpool-region-grid" style={{ display: 'contents' }}>
              {/*
                两张 region-card（WorkBuddy 国内/国际）不再渲染。

                设计稿的右栏是「中栏选中那一个渠道的详情」，不是两张并列的汇总卡。
                这两张曾经和 ChannelPoolSection 一起挂在 .app 下，各自占一格 ——
                三列网格里塞进四五块内容，整页塌成一坨（用户就是这么说的）。

                它们的数据（账号数、模型数、积分）已经在中栏的渠道行和详情里，
                这里不需要第二份。
              */}
              <ChannelPoolSection
                t={t}
                /*
                  插件池账号卡 —— 202/203 的那个洞。

                  3.0 重做时这块渲染被整段砍掉，`AccountBlock` 组件却原样留着
                  （文件底部），于是两件事同时发生：桌面客户端读到的账号在界面上
                  消失了（用户以为「更新后账号丢了」），每日签到按钮也跟着没了
                  （它就在这张卡里）。组件本来还带着 `serving` —— 那正是「正在
                  使用这个账号」的徽章，挂回来就一起有了。

                  两个 region 各自渲染：数据来自 statusOf(region)、操作走这个组件
                  里已经写好的 handler，所以这里只补一层列表，不加新逻辑。

                  它们不能做 .app 网格的子项：这一页是「rail | 渠道列表 | 详情」
                  三列，多挂一块就多占一格，把渠道列表和详情顶到第二行，而 .app
                  是 height:100vh + overflow:hidden —— 第二行直接被裁掉。所以交给
                  ChannelPoolSection 渲染进详情列的 mbody，和 banner 同一条通路。
                */
                /*
                  只在「WorkBuddy 区域」显示插件池账号，或者一个渠道都没选的时候。
                  插件池账号就是 WorkBuddy 的；选中 CodeArts / TRAE 时把 WorkBuddy 的
                  账号卡堆在它的详情上面，用户看到的是两块互不相干的内容挤在一列。
                */
                                /*
                                  WorkBuddy 两条 lane 的「谁在用 / 今天签没签」：
                                  来源与专属管理卡完全相同（status 文档的
                                  accounts[].checkin.todayCheckedIn），顶部 KPI 与
                                  账号卡因此不会再一边「待领」一边「今日已签到」。
                                */
                                laneInfo={channelId => {
                                  const region = channelId === REGION_CHANNEL_BY_REGION.cn
                                    ? 'cn'
                                    : channelId === REGION_CHANNEL_BY_REGION.global ? 'global' : undefined
                                  if (region === undefined) return undefined
                                  const here = statusOf(region)
                                  if (here === undefined) return undefined
                                  return {
                                    ...(here.activeAccountId === undefined
                                      ? {}
                                      : { activeAccountId: here.activeAccountId }),
                                    checkin: new Map(here.accounts.map(account =>
                                      [account.id, account.checkin?.todayCheckedIn === true] as const)),
                                  }
                                }}
                                regionCards={channelId => {
                  const region = channelId === REGION_CHANNEL_BY_REGION.cn
                    ? 'cn'
                    : channelId === REGION_CHANNEL_BY_REGION.global ? 'global' : undefined
                  if (region === undefined) return null
                  const here = statusOf(region)
                  const rows = here?.accounts ?? []
                  if (rows.length === 0) return null
                  return (
                    <section key={region} className="sec">
                      <div className="sec-head">
                        <span className="sec-title">
                          {region === 'cn'
                            ? (t?.('row.tabCn') ?? 'CN')
                            : (t?.('row.tabGlobal') ?? 'Global')}
                          {` · ${String(rows.length)}`}
                        </span>
                        {/*
                          3.0 重做时这个按钮连同它的事件一起丢了：`rescan()` 还在，
                          却没有任何 JSX 调它。用户看到的是渠道页上那个「刷新余额」
                          （只重读本地列表），于是「重新检测账号」在界面上彻底消失。

                          它属于插件池账号这一块（region 明确），所以放回这里的
                          sec-actions：扫描对象是本机 WorkBuddy 客户端里已登录的
                          账号文件，写入独立于渠道的插件账号池。
                        */}
                        <span className="sec-actions">
                          <button
                            type="button"
                            className="btn"
                            disabled={busyRegion !== undefined}
                            title="重新扫描本机 WorkBuddy 客户端已登录的账号，并写入插件账号池"
                            onClick={() => { void rescan(region) }}
                          >
                            {busyRegion === region ? '检测中…' : '重新检测账号'}
                          </button>
                        </span>
                      </div>
                      {/*
                        账号的启用/停用、优先、签到、移出池子已经由主视图的
                        液位账号卡与 ⋯ 菜单覆盖；这里只保留 WorkBuddy 独有的
                        令牌到期/签到不可用信息，避免同一账号再画一张「4,556」卡。
                      */}
                      <div className="ic-region-tokens">
                        {rows.map(account => (
                          <span key={account.id} className="ic-region-token"
                            title={account.nickname ?? account.label}>
                            <b>{account.nickname ?? account.label}</b>
                            <span>
                              {account.expiresAt === undefined
                                ? '令牌有效期未知'
                                : `令牌到期 ${new Date(account.expiresAt).toLocaleString(undefined, {
                                    month: '2-digit', day: '2-digit',
                                    hour: '2-digit', minute: '2-digit', hour12: false,
                                  })}`}
                            </span>
                            {account.checkinError === undefined ? null : (
                              <span data-tone="warn" title={account.checkinError}>签到不可用</span>
                            )}
                          </span>
                        ))}
                      </div>
                    </section>
                  )
                }}
                active={selectedChannel}
                autoClaim={statusOf('cn')?.automation?.enabled === true}
                autoClaimBusy={automationBusyRegion !== undefined}
                onAutoClaim={on => { void setAutomationEnabled('cn', on) }}
                autoClaimRunning={automationJob !== undefined}
                onAutoClaimRun={() => { void runAutomationJob('cn', 'all') }}
                /*
                  Per-job rows: the scheduler's own block, which only the CN
                  slice carries (one scheduler serves both lanes), and the
                  callback that names exactly one job.
                */
                automation={statusOf('cn')?.automation ?? statusOf('global')?.automation}
                automationJob={automationJob}
                onRunAutomationJob={(job, force) => { void runAutomationJob('cn', job, force) }}
                /*
                  提示条放进详情列的 mbody 里。之前它们是 .app 网格的直接子元素，
                  一出现就占一个格子，把三列挤乱。
                */
                banner={flash === undefined && error === undefined ? undefined : (
                  <>
                    {flash === undefined ? null : (
                      <p className="note">{withRouteNotMountedHintFromText(flash, t)}</p>
                    )}
                    {error === undefined ? null
                      : <p className="hint">
                          {withRouteNotMountedHintFromText(
                            t?.('row.error', { message: error }) ?? `Pool status unavailable: ${error}`,
                            t,
                          )}
                        </p>}
                  </>
                )}
              />
              {/*
                侧栏入口开关：它是设置项，不属于渠道详情。
                放进第三列（详情列）的末尾 —— 挂在 .app 层会让它自己占一格，
                把三列挤成四块（用户说的「一坨」就是这个）。
              */}

              </div>
              {/* Backup moved to its own page. It operates on the whole credential set
                  rather than on one pool card, and sitting it under the accounts implied a
                  scope it does not have. */}
          </>
      }
    </PoolShell>
  )
}
/** One account block: label + status tag + meta + optional credit panels. */
function AccountBlock({
  account,
  models,
  t,
  checkinBusyId,
  onClaimCheckin,
  accountBusyId,
  onToggleDisabled,
  onIgnoreAccount,
  onPreferAccount,
  onSaveCreditReserve,
  reserveBusyId,
  serving,
}: {
  account: PoolWebAccount
  /**
   * The current catalog, so a per-model cooldown can name the paid row of the
   * cooling model. Same roster the model list above is drawn from — a hint
   * built from a different list could name an id this gateway does not serve.
   */
  models: readonly PoolWebModel[]
  t?: PoolCardProps['t']
  /** Account id whose claim is in flight, if any. */
  checkinBusyId?: string
  onClaimCheckin: (accountId: string) => void
  /** Account id whose switch is in flight, if any. */
  accountBusyId?: string
  onToggleDisabled: (accountId: string, disabled: boolean) => void
  /** Throw this account out of the pool for good. */
  onIgnoreAccount: (accountId: string) => void
  /**
   * Pin this account to be tried first, or clear the pin with `null`.
   *
   * Not "make this the only account": the pool falls back to the distribution
   * strategy whenever the pinned account fails a gate, which is what makes the
   * control safe to leave set.
   */
  onPreferAccount: (accountId: string | null) => void
  onSaveCreditReserve: (accountId: string, reserve: number) => Promise<boolean>
  /** Account id whose reserve is being saved, if any. */
  reserveBusyId?: string
  /**
   * Is this the account the pool served its last request with?
   *
   * Deliberately drawn ON this row instead of in a banner above the list. Which
   * account is "current" is a property of one row: under `balanced` the next
   * request may not even use it, and under `round-robin` the answer changes every
   * turn. A strip above the list claimed more than the pool knows.
   */
  serving?: boolean
}) {
  const isDisabled = account.disabled === true
  const isPreferred = account.preferred === true
  const isCooling = account.cooling === true
  const isDead = account.credentialDead === true
  const cooldownUntil = account.cooldownUntil !== undefined ? Date.parse(account.cooldownUntil) : undefined
  const modelCooldowns = account.modelCooldowns ?? []
  // Only a whole-account cooldown gets a tag. Per-model cooldowns do NOT mark
  // the account cooling (its other models still serve) — they render as
  // per-model chips below instead, e.g. "hy4-preview cooling to 10:14".
  //
  // There is deliberately no "Next up" tag: which account serves next is not
  // knowable from here. `balanced` draws at random, `round-robin` walks a
  // cursor, and the old flag only ever meant "highest-priority eligible" —
  // which is not the same thing, and did not account for disabled accounts.
  //
  // A rejected sign-in outranks "cooling": a cooldown lifts on its own, this
  // one needs the user to sign in again, so it is the more useful thing to say.
  const tag = isDead
    ? { text: t?.('row.credentialDeadTag') ?? 'Sign-in rejected', cls: 'pill' }
    : isCooling
      ? { text: t?.('row.cooling') ?? 'Cooling', cls: 'pill' }
      : null
  return (
    <div className={isDisabled ? 'is-off' : 'ch'}
         data-serving={serving === true ? 'true' : undefined}
    >
      <div className="ch-head">
        <span className="ch-title">{account.label}</span>
        {serving === true
          ? <span className="acct-head">
              <span className="acct-dot" />
              <span className="acct-name">
                {t?.('row.currentAccount') ?? 'In use now'}
              </span>
            </span>
          : null}
        {tag === null ? null : <span className={tag.cls}>{tag.text}</span>}
        {/* Pin this account to be tried first. A third control, not a fourth
            state of the switch above: "use this one first" and "only use this
            one" are different promises, and the pool only ever makes the first.
            Clicking it again clears the pin, which is why the pinned state is
            its own label rather than a pressed look — a user who cannot see
            how to undo a choice will simply pin a different account instead. */}
        <button
          type="button"
          className={isPreferred
            ? 'is-on'
            : 'tiny'}
          aria-pressed={isPreferred}
          title={isPreferred
            ? (t?.('row.accountPreferClearHint') ?? 'Stop preferring this account; the distribution strategy decides again')
            : (t?.('row.accountPreferHint') ?? 'Try this account first while it stays healthy')}
          disabled={accountBusyId === account.id || accountBusyId === 'none'}
          onClick={() => { onPreferAccount(isPreferred ? null : account.id) }}
        >
          <span className="tiny" aria-hidden="true">★</span>
          {isPreferred ? (t?.('row.accountPreferOn') ?? 'Preferred') : (t?.('row.accountPrefer') ?? 'Prefer')}
        </button>
        <button
          type="button"
          role="switch"
          aria-checked={!isDisabled}
          className={isDisabled
            ? 'sw'
            : 'is-on'}
          title={t?.('row.accountToggleHint') ?? 'Enable this account (uncheck to keep it out of the pool)'}
          disabled={accountBusyId === account.id}
          onClick={() => { onToggleDisabled(account.id, !isDisabled) }}
        >
          <span className="acct-dot" />
          {isDisabled ? (t?.('row.accountOff') ?? 'Disabled') : (t?.('row.accountInRotation') ?? 'Enabled')}
        </button>
        {/* Throwing the account away for good. Deliberately a separate, plainly
            labelled button rather than a third state of the switch above:
            "stop using this for now" and "this account is not mine any more"
            are different decisions, and merging them into one control is how a
            user permanently drops an account by accident. */}
        <button
          type="button"
          className="ch-count"
          title={t?.('row.accountIgnoreHint') ?? 'Remove this account from the pool for good'}
          disabled={accountBusyId === account.id}
          onClick={() => { onIgnoreAccount(account.id) }}
        >
          {t?.('row.accountIgnore') ?? 'Remove'}
        </button>
      </div>
      <div className="ch-titles">
        <div className="ch-titles">
          {account.expiresAt !== undefined
            ? <span className="ch-org">
                {t?.('row.tokenExpiry', { time: formatDateTime(account.expiresAt) })
                  ?? `token ${formatDateTime(account.expiresAt)}`}
              </span>
            : null}
          {isCooling && cooldownUntil !== undefined && !Number.isNaN(cooldownUntil)
            ? <span className="ch-org">
                {t?.('row.cooldownUntil', { time: formatTime(cooldownUntil) }) ?? `until ${formatTime(cooldownUntil)}`}
                {' · '}
                {t?.('row.cooldownHits', { hits: account.rateLimitHits ?? 0 })
                  ?? `${account.rateLimitHits ?? 0} hit(s)`}
              </span>
            : null}
          {isDead
            ? <span className="ch-org">
                {t?.('row.credentialDeadHint') ?? 'Sign in again in the WorkBuddy desktop app to restore it'}
              </span>
            : null}
          {modelCooldowns.length > 0
            ? <div className="ch-note">
                {modelCooldowns.map(mc => {
                  // Each row of a product line is rate-limited on its own, so a
                  // cooling free row usually has a paid twin that still serves.
                  // Saying so here turns "wait until 10:14" into a choice.
                  const coolingModel = models.find(model => model.id === mc.modelId)
                  const twin = coolingModel === undefined
                    ? undefined
                    : paidAlternativeFor(coolingModel, models)
                  return (
                    <span key={mc.modelId} className="badge">
                      {t?.('row.modelCooling', { model: mc.modelId, time: formatDateTime(mc.until) })
                        ?? `${mc.modelId} cooling to ${formatDateTime(mc.until)}`}
                      {twin === undefined ? null
                        : <span className="badge" title={t?.('row.paidTwinHint') ?? 'Same model, paid row'}>
                            {t?.('row.rateLimitedPaidTwin', { id: twin.id, rate: twin.multiplier.toFixed(2) })
                              ?? `→ ${twin.id} (${twin.multiplier.toFixed(2)}x) still works`}
                          </span>}
                    </span>
                  )
                })}
              </div>
            : null}
        </div>
        <AccountStats
          account={account}
          t={t}
          checkinBusy={checkinBusyId === account.id}
          onClaim={onClaimCheckin}
        />
        {/* Reserved credits: keep the last N credits of an account rather than
            spending it to zero. The pool stops picking the account once its
            balance reaches the floor. */}
        <CreditReserveRow
          account={account}
          t={t}
          busy={reserveBusyId === account.id}
          onSave={onSaveCreditReserve}
        />
        {/* What the automation got this account today, one line per source.
            Nothing is rendered when the automation earned nothing, rather than a
            row of zeroes that reads like a failure. */}
        {account.automationToday === undefined
          ? null
          : <div className="fact">
              <span className="td-name">
                {t?.('row.autoEarned') ?? 'Automation today'}
              </span>
              <span className="facts">
                {account.automationToday.credit > 0
                  ? <span className="fact">
                      {t?.('row.autoFromTasks', { credit: account.automationToday.credit, energy: account.automationToday.energy, count: account.automationToday.claimed })
                        ?? `Tasks +${account.automationToday.credit}`}
                    </span>
                  : null}
                {account.automationToday.checkinCredit > 0
                  ? <span className="fact">
                      {t?.('row.autoFromCheckin', { credit: account.automationToday.checkinCredit })
                        ?? `Check-in +${account.automationToday.checkinCredit}`}
                    </span>
                  : null}
                {account.automationToday.bonusCredit > 0
                  ? <span className="fact">
                      {t?.('row.autoFromBonus', { credit: account.automationToday.bonusCredit })
                        ?? `Streak +${account.automationToday.bonusCredit}`}
                    </span>
                  : null}
                {account.automationToday.travelCredit > 0
                  ? <span className="fact">
                      {t?.('row.autoFromTravel', { credit: account.automationToday.travelCredit })
                        ?? `Buddy +${account.automationToday.travelCredit}`}
                    </span>
                  : null}
                {account.automationToday.compensationCredit > 0
                  ? <span className="fact">
                      {t?.('row.autoFromCompensation', { credit: account.automationToday.compensationCredit })
                        ?? `Compensation +${account.automationToday.compensationCredit}`}
                    </span>
                  : null}
              </span>
            </div>}
      </div>
    </div>
  )
}
/**
 * Daily check-in block: streak summary plus one claim button for this account.
 * Every account in the pool gets its own button, so a multi-account user can
 * collect each reward without switching the pool's preferred account first.
 */
/**
 * Credit panels: package breakdown on the left, the big total on the right with
 * the daily check-in action docked beneath it. Mirrors the two-column credit
 * layout the LaoDing plugin family uses, so the numbers stay scannable and the
 * claim button sits where the eye already is.
 */
/**
 * Reserved-credit control for one account.
 *
 * The value is committed on blur or Enter rather than on every keystroke:
 * each save is a settings write plus a status refresh, and a per-character
 * save would hammer both.
 */
/**
 * The reserved-credit floor for one account.
 *
 * Saving is an EXPLICIT action, not a blur side effect. The old version
 * committed `onBlur`, which meant a value could be written without the user
 * asking for it — and when the write silently failed, the only trace was a
 * notice line at the top of the card that is easy to miss. That is how
 * "I typed a number, reopened, and it says 0 again" happened with no visible
 * error to explain it.
 *
 * Now: the field is a draft, Save is enabled only when the draft differs from
 * what the host last reported, and the outcome (saving / saved / failed) is
 * shown inline next to the button. Enter also saves, so keyboard flow is not
 * lost.
 */
function CreditReserveRow({
  account,
  t,
  busy,
  onSave,
}: {
  account: PoolWebAccount
  t?: PoolCardProps['t']
  busy: boolean
  /** Resolves true when the host confirmed the write, false otherwise. */
  onSave: (accountId: string, reserve: number) => Promise<boolean>
}) {
  const saved = account.creditReserve ?? 0
  const [draft, setDraft] = useState<string>(String(saved))
  // Track the last successful write so the field can settle on it without
  // waiting for the next poll: a save that worked must be visibly reflected.
  const [settled, setSettled] = useState<number>(saved)
  const [note, setNote] = useState<'saved' | 'failed' | undefined>(undefined)
  // Follow the host document when it changes underneath us (another tab, or a
  // refresh after this card saved). Never during an edit: that would overwrite
  // what the user is typing.
  useEffect(() => {
    setSettled(saved)
    setDraft(current => (current === String(saved) ? current : String(saved)))
  }, [saved])
  const parsed = Number.parseInt(draft, 10)
  const next = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0
  // "Dirty" compares against the settled value, not the possibly-stale prop, so
  // the button stays disabled right after a successful save.
  const dirty = next !== settled
  const commit = async (): Promise<void> => {
    if (busy || !dirty) return
    setNote(undefined)
    const ok = await onSave(account.id, next)
    if (ok) {
      setSettled(next)
      setDraft(String(next))
      setNote('saved')
    } else {
      setNote('failed')
    }
  }
  return (
    <div className="row">
      <span className="field">
        {t?.('row.reserveTitle') ?? 'Keep at least'}
      </span>
      <input
        type="number"
        min={0}
        step={1}
        value={draft}
        disabled={busy}
        className="input"
        aria-label={t?.('row.reserveTitle') ?? 'Keep at least'}
        onChange={(event) => {
          setDraft(event.target.value)
          setNote(undefined)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void commit()
        }}
      />
      <span className="kpi-u">
        {t?.('row.reserveUnit') ?? 'credits'}
      </span>
      <button
        type="button"
        className="tiny"
        disabled={busy || !dirty}
        onClick={() => { void commit() }}
      >
        {busy
          ? (t?.('row.reserveSaving') ?? 'Saving…')
          : (t?.('row.reserveSave') ?? 'Save')}
      </button>
      {note === 'saved'
        ? <span className="hint">
            {next > 0
              ? (t?.('row.reserveSaved', { credits: next }) ?? `Keeping ${next} credits`)
              : (t?.('row.reserveCleared') ?? 'Reserve cleared')}
          </span>
        : null}
      {note === 'failed'
        ? <span className="hint">
            {t?.('row.reserveFailed') ?? 'Not saved — try again'}
          </span>
        : null}
      {account.reserved === true
        ? <span className="pill">
            {t?.('row.reserveHolding') ?? 'Reserved: skipped'}
          </span>
        : null}
    </div>
  )
}
function AccountStats({
  account,
  t,
  checkinBusy,
  onClaim,
}: {
  account: PoolWebAccount
  t?: PoolCardProps['t']
  checkinBusy: boolean
  onClaim: (accountId: string) => void
}) {
  const credits = account.credits
  const checkin = account.checkin
  const hasCredits = credits !== undefined || account.creditsError !== undefined
  const hasCheckin = checkin !== undefined || account.checkinError !== undefined
  if (!hasCredits && !hasCheckin) return null
  const packages = (credits?.packages ?? [])
    .filter(p => (p.size ?? 0) > 0)
    .slice(0, 6)
  return (
    /*
     * One line of figures, in the order the eye should read them: what this
     * account is worth, then the one thing it can still be made to earn today,
     * then the breakdown behind the number.
     *
     * It used to be a two-column grid — packages on the left, a boxed total with
     * the check-in button underneath it on the right — inside a card that the
     * lane's own width already forces down to a single column. So the grid never
     * did its job: the "right" column dropped below the packages and each half
     * ended up a tall box holding one number. One wrapping line of figures keeps
     * the balance, the action and the breakdown in reading order at any width,
     * and stops a routine balance from being set in 28px type.
     */
    <div className="kpis">
      <span className="sec kpi-v">
        <span className="sec-title">
          {t?.('row.creditsTotal') ?? 'Total'}
        </span>
        <span className="kpi-v">
          {formatNumber(credits?.total)}
        </span>
      </span>
      {hasCheckin
        ? <div className="sec">
            {account.checkinError !== undefined
              /* Folded to a marker with the full text in the tooltip. A gateway
                 rejection is a whole paragraph; printed inline it buries the
                 figures it belongs to. */
              ? <span className="hint" title={account.checkinError}>
                  {t?.('row.checkinUnavailable') ?? 'check-in unavailable'}
                </span>
              : checkin === undefined
                ? null
                : <>
                    <div className="hint">
                      <span className="pill">
                        {t?.('row.checkinStreak', { days: checkin.streakDays })
                          ?? `${checkin.streakDays}-day streak`}
                      </span>
                      {checkin.dailyCredit > 0
                        ? <span className="fact">
                            {t?.('row.checkinDaily', { credit: formatNumber(checkin.dailyCredit) })
                              ?? `+${formatNumber(checkin.dailyCredit)}/day`}
                          </span>
                        : null}
                    </div>
                    {checkin.isStreakDay && checkin.streakBonusCredit > 0
                      ? <span className="fact">
                          {t?.('row.checkinStreakBonus', {
                            days: formatNumber(checkin.nextStreakDay),
                            credit: formatNumber(checkin.streakBonusCredit),
                          }) ?? `bonus +${formatNumber(checkin.streakBonusCredit)}`}
                        </span>
                      : null}
                    <button
                      type="button"
                      className="tiny"
                      disabled={!checkin.active || checkin.todayCheckedIn || checkinBusy}
                      onClick={() => { onClaim(account.id) }}
                    >
                      {!checkin.active
                        ? (t?.('row.checkinInactive') ?? 'Unavailable')
                        : checkin.todayCheckedIn
                          ? (t?.('row.checkinClaimed') ?? 'Checked in')
                          : checkinBusy
                            ? (t?.('row.checkinClaiming') ?? 'Checking in…')
                            : (t?.('row.checkinClaim') ?? 'Check in')}
                    </button>
                  </>}
          </div>
        : null}
      {hasCredits
        ? <ul className="facts sec">
            {account.creditsError !== undefined
              // The upstream error is a full English paragraph (it explains HOW
              // to recover). Printed inline it would blow the line up to several
              // lines, so it becomes a short marker with the text in the tooltip.
              ? <li>
                  <span
                    className={`hint${account.credentialDead === true ? ' is-bad' : ''}`}
                    title={account.creditsError}
                  >
                    {account.credentialDead === true
                      ? t?.('row.credentialDead') ?? 'Sign-in rejected'
                      : t?.('row.creditsError') ?? 'credits unavailable'}
                  </span>
                </li>
              : packages.length === 0
                ? <li className="hint">–</li>
                : packages.map((pack, index) => {
                  const expiry = formatExpiry(pack.expiresAtMs)
                  const refresh = formatExpiry(pack.cycleRefreshMs)
                  const soon = isExpiringSoon(pack)
                  // Monthly packs refresh on a cycle; one-off packs expire. Either
                  // way the deadline is what the user needs, and a pack that
                  // declares neither simply omits it.
                  const when = pack.monthly === true
                    ? (refresh === '' ? null : (t?.('row.creditsRefreshAt', { time: refresh }) ?? `Refreshes ${refresh}`))
                    : (expiry === '' ? null : (t?.('row.creditsExpiresAt', { time: expiry }) ?? `Expires ${expiry}`))
                  return (
                    <li key={`${pack.packageName}-${String(index)}`}>
                      <span className="td-name">{pack.packageName}</span>
                      <span className="td-num">
                        {t?.('row.creditsPackage', { remain: formatNumber(pack.remain), size: formatNumber(pack.size) })
                          ?? `${formatNumber(pack.remain)} / ${formatNumber(pack.size)}`}
                      </span>
                      {when === null ? null
                        : <span
                            className={`hint${soon ? ' hint' : ''}`}
                            title={t?.('row.creditsExpiresSoonTitle') ?? 'Expiring within 3 days'}
                          >
                            {when}
                          </span>}
                    </li>
                  )
                })}
            {credits?.expiringSoon !== undefined && credits.expiringSoon > 0
              ? <li className="hint">
                  {t?.('row.creditsSoon') ?? 'Expiring in 3 days'}
                  {' '}
                  {formatNumber(credits.expiringSoon)}
                </li>
              : null}
          </ul>
        : null}
    </div>
  )
}
/**
 * One model row.
 *
 * Read-only when the card has no writable settings scope: the checkbox and the
 * context radios stay disabled rather than pretending an edit took hold. The
 * draft lives in the parent, so this component only ever reports intent.
 */
/**
 * The provider id a probe must name for each region's pool lane.
 *
 * These strings are duplicated from `src/adapter.ts` rather than imported,
 * because that module pulls in the Node-only catalog and shim code the browser
 * bundle must never touch. The values are what the host resolves
 * `ctx.llm.stream` against, so a drift here would make the button probe a
 * provider that does not exist — which the host answers as an unknown-model
 * error rather than as a connectivity failure.
 */
const XDPOOL_REGION_PROVIDER = { cn: 'xdpool', global: 'xdpool-global' } as const

function ModelRow({
  model,
  region,
  paidTwin,
  t,
  draft,
  editable,
  onToggle,
  onToggleImage,
  onBudget,
  onTest,
  probe,
  probing,
}: {
  model: PoolWebModel
  /** Which gateway this row belongs to; the promo campaigns are regional. */
  region: 'cn' | 'global'
  /**
   * The cheapest priced row sharing this model's display name, when this row
   * itself is free. Undefined for paid rows and for lone models — see
   * {@link paidAlternativeFor} for why the guard matters.
   */
  paidTwin: PaidSibling | undefined
  t?: PoolCardProps['t']
  draft: ModelDraftEntry
  editable: boolean
  onToggle: (id: string) => void
  onToggleImage: (id: string) => void
  onBudget: (id: string, budget: number) => void
  /** Send one real request to this row's model and record the reading. */
  onTest?: () => void
  /** The last reading for this row, if the user has run one. */
  probe?: ModelProbeReading | undefined
  /** True while this row's probe is in flight. */
  probing?: boolean
}) {
  /**
   * A per-MOUNTED-ROW scope for the two budget radios.
   *
   * HTML groups radios by `name`, and React renders both region cards at once —
   * the collapsible panes stay in the DOM with `hidden`, they are not unmounted.
   * A `name` built from the model id alone is therefore the SAME name in the
   * cn card and the global card, so the two rows joined one radio group: the
   * browser keeps only the last checked member, and whichever card renders
   * later (global) silently un-checks the cn row's "1M". Adding the region
   * would not be enough either — the settings page and the sidebar pane can
   * both mount the same region — so the scope has to name the row instance,
   * which is what `useId` is for.
   */
  const radioScope = useId()
  const now = new Date()
  const tag = tagFor(model, now, region)
  const promo = promoStatusFor(model, now, region)
  const tagText = tag === 'free'
    ? (t?.('row.free') ?? 'free')
    : tag === 'limited'
      ? (t?.('row.limitedFree') ?? 'limited free')
      : tag === 'night'
        ? (t?.('row.nightFreeNow', { time: `${String(promo?.kind === 'night' ? promo.untilHour : 0).padStart(2, '0')}:00` })
            ?? 'free until 08:00')
        : tag === 'badge'
          // Upstream text, not a translated label: the gateway authored it, and
          // these badges are already written in the user's language.
          ? (badgeLabels(model.tags).join(' · ') || null)
          : null
  /**
   * The "cheaper later" hint: the model is on a promotion but the window is
   * closed. Deliberately NOT a "free" badge — it costs credits at this moment,
   * and telling the user otherwise would change what they spend.
   */
  const laterHint = promo?.kind === 'night-later'
    ? (t?.('row.nightFreeLater', { time: `${String(promo.nextHour).padStart(2, '0')}:00` })
        ?? `free from ${String(promo.nextHour).padStart(2, '0')}:00`)
    : null
  /**
   * How long the campaign itself runs, e.g. "活动至 10-31".
   *
   * Shown on both the free and the not-yet-free row, because the useful question
   * is not only "is it free now" but "until when is this offer good at all" —
   * an extension changes that date, and a user planning around the promotion
   * needs it visible rather than buried in a changelog.
   */
  const promoUntil = promo === undefined || promo.kind === 'free'
    ? null
    : (t?.('row.promoUntil', { date: promo.promoUntil.slice(5).replace('-', '-') })
        ?? `promo until ${promo.promoUntil}`)
  const native = model.nativeContextWindow
  const capped = native > DEFAULT_CONTEXT_BUDGET
  const currentBudget = draft.budget ?? native
  /**
   * The provider id a probe must name, per region.
   *
   * Read from the same table the adapter registers under, so a lane rename
   * cannot leave this button probing a provider the host does not know. Declared
   * here rather than imported from the adapter module because that module pulls
   * in Node-only catalog code the browser bundle must not touch.
   */
  const probeProvider = XDPOOL_REGION_PROVIDER[region]
  return (
    <div className={`model${draft.enabled ? '' : ' is-off'}`}>
      <div className="model-top">
        <label className="sw">
          <input
            type="checkbox"
            checked={draft.enabled}
            disabled={!editable}
            onChange={() => { onToggle(model.id) }}
          />
          <span className="model-main">
            <span className="model-name">
              <span>{model.name}</span>
              {/* A zero multiplier IS the upstream's way of saying "free"
                  (`credits: "x0.00"`), so printing "x0.00 积分" next to a
                  model that costs nothing is worse than printing nothing.
                  The badge below already carries the free/free-tier label. */}
              {model.multiplier === undefined || model.multiplier === 0 ? null
                : <span className="model-mult">
                    {t?.('row.rate', { rate: model.multiplier.toFixed(2) }) ?? `${model.multiplier.toFixed(2)}x`}
                  </span>}
            </span>
            <span className="mono">{model.id}</span>
          </span>
        </label>
        <div className="model-side">
          <label className="badge" title={t?.('row.modelImage') ?? 'Image input'}>
            <input
              type="checkbox"
              checked={draft.images}
              disabled={!editable}
              onChange={() => { onToggleImage(model.id) }}
            />
            <span>{t?.('row.modelImage') ?? 'Image'}</span>
          </label>
          {capped
            ? <fieldset className="badge" aria-label={t?.('row.modelContextBudget') ?? 'Context'}>
                <label>
                  <input
                    type="radio"
                    name={`budget-${radioScope}`}
                    checked={currentBudget === DEFAULT_CONTEXT_BUDGET}
                    disabled={!editable}
                    onChange={() => { onBudget(model.id, DEFAULT_CONTEXT_BUDGET) }}
                  />
                  <span>{formatCapacity(DEFAULT_CONTEXT_BUDGET)}</span>
                </label>
                <label>
                  <input
                    type="radio"
                    name={`budget-${radioScope}`}
                    checked={currentBudget === native}
                    disabled={!editable}
                    onChange={() => { onBudget(model.id, native) }}
                  />
                  <span>{formatCapacity(native)}</span>
                </label>
              </fieldset>
            : null}
        </div>
      </div>
      <div className="model-sub">
        {tagText === null ? null
          : <span className="badge">{tagText}</span>}
        {laterHint === null ? null
          : <span className="badge">{laterHint}</span>}
        {promoUntil === null ? null
          : <span className="badge">{promoUntil}</span>}
        {paidTwin === undefined ? null
          : <span className="badge" title={t?.('row.paidTwinHint') ?? 'Same model, paid row'}>
              {t?.('row.paidTwin', { id: paidTwin.id, rate: paidTwin.multiplier.toFixed(2) })
                ?? `paid twin ${paidTwin.id} (${paidTwin.multiplier.toFixed(2)}x)`}
            </span>}
        <span className="badge">
          {t?.('row.modelOutput', { size: formatCapacity(model.maxOutputTokens) })
            ?? `out ${formatCapacity(model.maxOutputTokens)}`}
        </span>
        {model.supportedEfforts === undefined || model.supportedEfforts.length === 0 ? null
          : <span className="badge">
              {t?.('row.modelReasoning', { efforts: model.supportedEfforts.join(' / ') })
                ?? model.supportedEfforts.join(' / ')}
            </span>}
      </div>
      {/* The per-model facts and the connectivity test, from the one
          component all three model pages share.

          The output ceiling and the thinking levels that already sit in
          -model-meta above are NOT repeated here: this component prints
          exactly the same two facts from exactly the same fields, and
          printing them twice is how the same model came to show a
          different window on two pages. */}
        <ModelFactsRow
          t={t}
          {...onTest === undefined ? {} : { onTest }}
          {...probe === undefined ? {} : { probe }}
          {...probing === undefined ? {} : { probing }}
          row={{
            contextWindow: model.contextWindow,
            maxOutputTokens: model.maxOutputTokens,
            supportsImages: model.supportsImages,
            supportedEfforts: model.supportedEfforts,
          }}
        />
    </div>
  )
}
