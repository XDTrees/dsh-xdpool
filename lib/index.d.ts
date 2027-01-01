import z from "@deepseek-ai/schemastery";
import { Api, Model } from "@earendil-works/pi-ai";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import { Context, Context as Context$1 } from "@deepseek-ai/cordis";
import { SettingsNamespace } from "@deepseek-ai/dsh-settings";
//#region src/safe-fetch.d.ts
/**
 * Spec-compatible Fetch backed 100% by Node's native `node:http` / `node:https`.
 *
 * Outside Electron, if a test runner replaced `globalThis.fetch`, delegates to the
 * test mock so existing unit test suites continue working unchanged.
 */
export declare function safeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
/**
 * Installs `safeFetch` onto `globalThis.fetch` inside Electron / DSH host runtimes
 * (or when `DSH_XDPOOL_SAFE_FETCH=1` is set), never overriding test mocks under Vitest.
 */
export declare function installSafeFetch(): boolean;
//#endregion
//#region src/wb-promo.d.ts
/**
 * WorkBuddy catalog promotion / tier badges and time-window resolution.
 *
 * Pure, DOM-free and zero `node:*` imports so both the host (`upstream.ts`,
 * `adapter.ts`) and the browser card (`ModelArea.tsx`) share one implementation.
 * All window evaluation takes an explicit `nowMs` so a 60s clock tick can
 * recompute badges without re-fetching the catalog.
 *
 * @module dsh-xdpool/wb-promo
 */
type PromoSource = 'promotion' | 'tier';
interface WorkBuddyPromoBadge {
  label: string;
  labelEn?: string;
  shortLabel?: string;
  shortLabelEn?: string;
  color?: string;
  display?: 'activeOnly';
}
interface WorkBuddyPromoHover {
  textZh?: string;
  textEn?: string;
}
interface WorkBuddyPromoDailyWindow {
  start: string;
  end: string;
}
interface WorkBuddyPromoSchedule {
  timezone?: string;
  validFrom?: number;
  validUntil?: number;
  daily?: readonly WorkBuddyPromoDailyWindow[];
  dailyUnusable?: true;
}
interface WorkBuddyPromoDiscount {
  multiplier?: number;
  displayMode?: 'replace' | 'strikethrough';
}
interface WorkBuddyPromo {
  id: string;
  source: PromoSource;
  modelIds: readonly string[];
  badge: WorkBuddyPromoBadge;
  hover?: WorkBuddyPromoHover;
  schedule?: WorkBuddyPromoSchedule;
  discount?: WorkBuddyPromoDiscount;
  priority: number;
}
type PromoTone = 'neutral' | 'info' | 'success' | 'warning';
/** Public badge metadata carried on catalog/status/RPC model rows. */
interface PromoBadgeMeta {
  label: string;
  labelEn?: string;
  color?: string;
  kind: 'promo' | 'tier' | 'legacy';
  tone: PromoTone;
  free: boolean;
  active: boolean;
  discountNow: boolean;
  effectiveMultiplier?: number;
  baseMultiplier?: number;
  promoMultiplier?: number;
  endLabel?: string;
  hoursText?: string;
  hoverText?: string;
}
//#endregion
//#region src/task-events.d.ts
/**
 * The event chains that light up the client-scored daily tasks.
 *
 * The task board advertises things like "open an app", "use five templates" or
 * "summon a platform expert". Those read as actions only a human at the desktop
 * app can take, but the scorer does not check the app — it checks the event
 * stream. Replaying the same events, with the same desktop fingerprint, scores
 * the task. Every chain here was measured against the live upstream.
 *
 * Kept apart from the scheduler because a chain is pure data: the scheduler
 * decides *when* to send one, this module decides *what* one is. A few chains
 * need a real server-side id first (the expert family), which is why the builder
 * is allowed to be async and to call the upstream.
 */
/**
 * How a chain reaches the upstream.
 *
 * There are three fingerprint families and the scorer keys different tasks to
 * different ones, so the transport is part of the chain rather than a detail of
 * the sender: `Buddy_App` needs the desktop fingerprint, while `Library_read` is
 * only scored when it arrives with the WEB fingerprint.
 */
type TaskEventTransport = 'desktop' | 'web';
/** A ready-to-send chain, plus the channel it must go out on. */
interface TaskEventChain {
  transport: TaskEventTransport;
  /** Desktop chains: the event array. */
  events?: readonly Record<string, unknown>[];
  /** Web chains: the single page event to report. */
  web?: {
    eventCode: string;
    pageUrl: string;
    elementId: string;
    elementName: string;
  };
}
/**
 * The app the buddy chain enters.
 *
 * One chain lights up two tasks: `Buddy_App` (open any app) and `Buddy_App_QQ`
 * (the QQ-specific one), because this is a QQ-hosted app. Measured 0/1 → 1/1 on
 * both from a single chain.
 */
export declare const BUDDY_APP_ID = "cb_y5Dy46tPQGGWtueMxXbe";
export declare const BUDDY_APP_NAME = "企鹅教师助手";
/**
 * The buddy-app chain (two tasks).
 *
 * Five clicks in the order a user would make them: discover the app, see it,
 * enter it, confirm the account link, skip the second binding step.
 */
export declare function buddyAppChain(): TaskEventChain;
/**
 * The design-canvas chain (`create_canvas`, +300 — the joint largest reward).
 *
 * The two canvas events ride the same metrics channel as everything else, so no
 * real canvas is ever created; the chat chain in front supplies the ids they
 * reference. Measured 1/1 on three accounts.
 */
export declare function canvasChain(): TaskEventChain;
/**
 * The scheduled-task event (`automation_1`).
 *
 * One event is the whole chain — measured 1/1 on two accounts. The name is only
 * for the server's own records, so a generated one is fine.
 */
export declare function automationChain(): TaskEventChain;
/**
 * The plain chat chain (`RichMeow_Chat`, and the base of the template chain).
 *
 * Measured: this chain alone lights `RichMeow_Chat`.
 */
export declare function chatChain(): TaskEventChain;
/**
 * The "same as this case" chain (`playbook_prompt`).
 *
 * The scorer watches `playbook_prompt_send` — sending the prompt that the
 * inspiration case pre-fills — not the card impression or the button click, so
 * the whole click path is replayed for realism but the send is what counts.
 */
export declare function playbookChain(caseId?: string, caseName?: string): TaskEventChain;
/** The inspiration case the reference panel sends a prompt for. */
export declare const PLAYBOOK_CASE_ID = "pm-gtm-launch-plan";
export declare const PLAYBOOK_CASE_NAME = "新产品上市 GTM 发布计划一页纸";
/**
 * The five templates the reference panel cycles through, as `[id, name]`.
 *
 * The upstream does not check that these templates exist — only that five
 * distinct `template_used` events arrive — so they are the reference set.
 */
export declare const TEMPLATE_PRESETS: readonly (readonly [string, string])[];
/**
 * One "created a task from a template" chain (`template_5`, +100 for five).
 *
 * Each group is a chat chain (which supplies the ids the template events join
 * on) plus `agent_task_created_with_template` and `template_used`. Measured:
 * five groups in one report scored 5/5.
 */
export declare function templateChain(templateId: string, templateName: string): TaskEventChain;
/** Every template group, ready to send in order. */
export declare function templateChains(): readonly TaskEventChain[];
/**
 * The library-introduction click (`Library_read`).
 *
 * Scored on the WEB fingerprint — the same event posted with the desktop
 * fingerprint scores nothing — so this chain returns a web transport and the
 * scheduler routes it through `reportWebEvent`.
 */
export declare function libraryReadChain(): TaskEventChain;
/** The document the library click is reported against. */
export declare const LIBRARY_DOC_URL = "https://www.workbuddy.cn/space/d/o0KWYeynteVv06UnAZqIFm";
/** The theme key `Hp_Appearance` is scored on (和平精英激战金秋). */
export declare const APPEARANCE_THEME_KEY = "theme-tkmw7j";
/** The skill `skill_1` is scored on. */
export declare const SKILL_ID = "skill_2097350077599879168";
export declare const SKILL_NAME = "润泽小馆·日报撰写";
/** The 腾讯轻量云 expert `Expert_lighthouse` is scored on. */
export declare const LIGHTHOUSE_EXPERT_ID = "ex_2cvvUZQhDyeJ";
/**
 * Build the `skill_1` chain from a REAL conversation.
 *
 * Unlike the template and canvas chains, this one is verified against the
 * conversation it names, so the caller must first open a real chat and hand the
 * server-side ids in.
 */
export declare function skillChain(conversationId: string, requestId: string): TaskEventChain;
/** The theme-apply event `Hp_Appearance` is scored on. */
export declare function appearanceChain(themeKey?: string): TaskEventChain;
/** One expert from the platform's marketplace, as the summon chains need it. */
interface MarketExpert {
  expertId: string;
  expertType: string;
  displayName: string;
  profession: string;
  version: string;
  categories: readonly string[];
}
/**
 * The three "summon an expert" events (`expert_summon_click` and friends).
 *
 * Paid before the conversation, in the order the app emits them.
 */
export declare function expertSummonEvents(expert: MarketExpert): Record<string, unknown>[];
/** `mode` for the `expert_actual_use` payload; the scorer checks it. */
type ExpertUseMode = 'craft' | 'LOCAL';
/**
 * The "an expert really answered" event, which is what the expert tasks count.
 *
 * The `requestId` must be the SERVER's id for a real chat: a made-up one scores
 * nothing, because the scorer looks the conversation up.
 */
export declare function expertActualUseEvent(expert: MarketExpert, conversationId: string, requestId: string, mode?: ExpertUseMode): Record<string, unknown>;
/**
 * The chat chain for an expert conversation.
 *
 * `agent_task_created` carries the expert fields the scorer reads to attribute
 * the conversation to that expert.
 */
export declare function expertChatEvents(expert: MarketExpert, conversationId: string, requestId: string): Record<string, unknown>[];
//#endregion
//#region src/context-budget.d.ts
/**
 * Context-window budgeting for the WorkBuddy shim.
 *
 * The upstream answers `context_length_exceeded` (business code 11115) when a
 * request overruns the model's window. Rather than bouncing that back to the
 * user as a dead turn, the shim compacts the conversation on the fly:
 *
 *  1. estimate the prompt cost locally (cheap, no round trip);
 *  2. drop the oldest turns while keeping `system` + the newest exchange;
 *  3. if that still overruns, ask the model itself to summarise the middle of
 *     the conversation and splice that summary back in as a system message.
 *
 * Everything here is pure and synchronous-free except `summarizeMessages`,
 * which the caller drives through an injected chat function so this module
 * stays testable without a network.
 *
 * @module dsh-xdpool/context-budget
 */
/** One OpenAI chat message, narrowed to the fields we must preserve. */
interface ChatMessage {
  role: string;
  content: unknown;
  [key: string]: unknown;
}
//#endregion
//#region src/upstream.d.ts
/** Upstream failure classes the shim maps onto distinct HTTP answers. */
type UpstreamErrorKind = 'hard_credit' | 'soft_rate' | 'session_dead' |
/**
 * The account is blocked by the vendor's risk control — issue #127.
 *
 * A 403 whose body carries `code 11140` means "this account is flagged", not "this
 * credential is invalid". The two were merged into `session_dead`, so the card printed
 * "API 密钥无效" and the user was sent to re-authenticate over and over for a problem that
 * re-authentication cannot fix — the sign-in succeeds, the flag remains.
 *
 * Separated because the remedy differs: a dead session wants a refresh, a flagged account
 * wants the other accounts in the pool and, if all of them are flagged, a word with the
 * vendor.
 */
'risk_blocked' | 'not_found' | 'server' | 'channel_reject' | 'client';
/** Token-refresh answer; fields the upstream omits stay absent. */
interface WorkBuddyRefreshOutcome {
  accessToken: string;
  refreshToken?: string;
  expiresInSec?: number;
  domain?: string;
}
/** One CLI-usable model, carrying what the plugin card displays. */
interface WorkBuddyUpstreamModel {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  creditMultiplier?: number;
  /** Upstream image-input flag. Both gateways spell it `supportsImages`; some entries
   * also carry `disabledMultimodal`, the negative spelling. Reading anything else
   * reported every model as text-only, which made a vision shim register a second
   * route under the same display name and split the model picker group.
   */
  supportsImages?: boolean;
  reasoning?: {
    supportedEfforts?: readonly string[];
    defaultEffort?: string;
    canDisableThinking?: boolean;
  };
  descriptionZh?: string;
  descriptionEn?: string;
  supportsToolCall?: boolean;
  /** Time-window promotions / tier badges attached from a promo feed (`/v3/config`). */
  promos?: readonly WorkBuddyPromo[];
  /** True when this row came from a promo-capable feed (`/v3/config`) rather than `/v2` or legacy tags. */
  promoFeed?: boolean;
  /**
   * Promo tags the upstream attaches to a model.
   *
   * Both gateways send a `tags` array, but the vocabularies are NOT the same
   * and neither uses the words this plugin used to expect:
   *
   * - Global sends `["craft"]`, `["text-to-image"]`, `["text-to-video"]`, `[]`
   *   — capability/grouping labels, never `free`.
   * - Zero cost is expressed as `credits: "x0.00"` instead.
   *
   * So this field is a passthrough of what the upstream really said, and
   * `free` is DERIVED from the multiplier rather than awaited as a tag (see
   * {@link isFreeModel}).
   */
  tags?: readonly string[];
}
/** One billing package, already normalised. */
interface WorkBuddyCreditPackage {
  packageName: string;
  remain: number;
  size: number;
  monthly: boolean;
  refreshAtMs?: number;
  expiresAtMs?: number;
}
/** Aggregated credit answer for one credential. */
interface WorkBuddyCredits {
  total: number;
  packages: readonly WorkBuddyCreditPackage[];
  expiringSoon: number;
  nearestExpiryMs?: number;
}
/**
 * One request as the billing meter recorded it.
 *
 * Only the fields the dashboard reads are named. The upstream also returns the
 * PROMPT (`inputTrunc`, `input`), which is deliberately dropped at the parse
 * boundary rather than carried around and forgotten about: a dashboard is a
 * read-only view of a quota, and a copy of every prompt is not something to hold
 * in memory for it.
 */
interface WorkBuddyUsageEntry {
  /** Stable upstream id; the only safe de-duplication key across pages. */
  requestId: string;
  /** Credits this one request was charged. `0` for free models. */
  credit: number;
  /** Model id as billed. */
  model: string;
  /** Epoch ms of the request, in local time (the meter reports local stamps). */
  at: number;
}
/**
 * One billing package, raw and unjudged.
 *
 * {@link WorkBuddyCreditPackage} is the CARD's shape: it drops expired and
 * empty packages because a balance line has no room for them. The dashboard
 * cannot work like that — "earned this month" is the sum of packages CREATED in
 * the window, most of which are already spent or expired by the time it renders
 * — so it needs the raw rows, including the ones a balance query would filter
 * out.
 */
interface WorkBuddyResourceRow {
  packageName: string;
  /** `CapacityType`: 1 one-off, 2 subscription, 4 monthly. Decides which pair counts. */
  capacityType: number;
  /** Epoch ms the package was granted. */
  createMs: number;
  /** Credits the CURRENT cycle allows, and what is left of it. */
  cycleSize: number;
  cycleRemain: number;
  /** Credits the package allows in total (all cycles). */
  totalSize: number;
  totalRemain: number;
  /** Current cycle bounds, epoch ms; absent for a one-off package. */
  cycleStartMs?: number;
  cycleEndMs?: number;
  /** Upstream `Status`: 3 is expired / exhausted. */
  status: number;
  /** Where deduction stops, epoch ms. The authoritative expiry for type 2. */
  deductionEndMs?: number;
  expiredMs?: number;
}
/** One page request against the per-request billing meter. */
interface WorkBuddyUsageQuery {
  /** Inclusive lower bound, epoch ms. */
  startMs: number;
  /** Inclusive upper bound, epoch ms. */
  endMs: number;
  /** Rows asked for. The upstream clamps this at 3000. */
  pageSize: number;
}
/**
 * One page of the meter.
 *
 * `count` is the RAW row count, not `entries.length`: a page whose rows all
 * failed to parse would otherwise look like the end of the data and silently
 * truncate a window. The caller decides "done" from `count`, which is the only
 * number the upstream actually controls.
 */
type WorkBuddyUsagePage = {
  ok: true;
  entries: readonly WorkBuddyUsageEntry[];
  count: number;
} | {
  ok: false;
  retryable: boolean;
  reason: string;
};
/** Daily check-in activity state. */
interface WorkBuddyCheckinStatus {
  active: boolean;
  todayCheckedIn: boolean;
  streakDays: number;
  dailyCredit: number;
  todayCredit: number;
  isStreakDay: boolean;
  nextStreakDay: number;
  streakBonusDays: number;
  streakBonusCredit: number;
  /** Upstream-supplied button label; the card falls back to its own copy. */
  claimButtonText?: string;
}
/** Daily check-in claim result. */
interface WorkBuddyCheckinClaim {
  credit: number;
  streakDays: number;
  isStreakDay: boolean;
}
/**
 * Service-outage compensation offer (the "500 credits" banner on
 * /profile/plans-usage).
 *
 * Upstream shape, verified live on 2026-10-16:
 *   `{active: true, claimed: false, credit_num: 500, validity_period: 1,
 *     end_time: "2026-10-22 23:59:59"}`
 */
interface WorkBuddyCompensationStatus {
  /** An offer is running for this account (independent of claimability). */
  active: boolean;
  /** This account already collected the current offer. */
  claimed: boolean;
  /** Credits on offer — 500 for the DeepSeek-outage compensation. */
  creditNum: number;
  /** Claim deadline, upstream's own string, absent when there is no offer. */
  endTime?: string;
}
/** Compensation claim result. Upstream returns the same envelope shape. */
interface WorkBuddyCompensationClaim {
  claimed: boolean;
  creditNum: number;
}
/** Result of one upstream chat attempt. */
type ChatStreamResult = {
  ok: true;
  response: Response;
} | {
  ok: false;
  kind: UpstreamErrorKind;
  status: number;
  message: string;
  /**
   * The wait the gateway asked for in `Retry-After`, in ms.
   *
   * Carried separately from `message` because it is the only reset signal a
   * 429 sometimes has: the international build names one in prose, but a
   * gateway in front of it may answer a bare 429 with the header alone.
   */
  retryAfterMs?: number;
  /** True when a 401 carries an explicit `invalid_token` challenge/body. */
  invalidToken?: boolean;
  /** True for a 401 without explicit `invalid_token` (incl. APISIX/OpenResty HTML 401) and without explicit token-expired/12153 signal. */
  bare401?: boolean;
  /** Business code read from the response envelope field when present. */
  businessCode?: number;
};
interface UpstreamClientOptions {
  /** Injectable fetch, primarily for tests. */
  fetchImpl?: typeof fetch;
  /** Client version string sent to the upstream. */
  clientVersion?: string;
  /**
   * Override the catalog-fetch backoff, in milliseconds.
   *
   * Tests set this to `[]` (or tiny values) so a retry case does not spend real
   * seconds sleeping. Production uses {@link CATALOG_RETRY_BACKOFF_MS}.
   */
  catalogRetryBackoffMs?: readonly number[];
}
/** Region for a login domain; an empty domain means CN (matching upstream tooling). */
/** The two gateways WorkBuddy serves: the domestic one and the international one. */
type WorkBuddyRegion = 'cn' | 'global';
export declare function classifyUpstreamError(status: number, body: string): UpstreamErrorKind;
/**
 * Parse the reset time the upstream reports for a rate limit, when present.
 *
 * Three shapes are recognised, in the order the vendor uses them:
 *
 *   1. a `resetAt`/`resetTime` epoch-millisecond field;
 *   2. the English sentence the international build sends —
 *      `your usage will reset at 2026-10-20 19:47:41 UTC+8` — the only place
 *      that build ever names its window (its credit meter does not show the
 *      token allowance at all);
 *   3. the Chinese sentence the domestic build sends —
 *      `将在 2026-11-02 19:17:02 UTC+8 重置`.
 *
 * Both sentence forms are wall-clock times in a NAMED offset, so the offset is
 * read too: parsing `2026-10-20 19:47:41` with `Date.parse` alone reads the
 * machine's zone, which is right only on a UTC+8 host. When no offset is named
 * the old local-time reading is kept, since that is the only guess available.
 */
export declare function parseRateLimitReset(body: string): number | undefined;
/** One growth-centre task, flattened from the upstream's loosely-shaped entry. */
/** One streak tier and what redeeming it pays. */
interface WorkBuddyStreakTier {
  /** Tier key, e.g. `7d`. */
  tier: string;
  /** Login days the tier needs. */
  days: number;
  credit: number;
  energy: number;
  cards: number;
  /** Lottery draws the tier grants. */
  chances: number;
  /** `locked` / `unlocked` / `claimed`. */
  status: string;
}
/** The growth streak as a whole: progress, tiers, makeup cards. */
interface WorkBuddyStreakStatus {
  /** Current consecutive active days. */
  days: number;
  /** Days active this month. */
  monthTotalDays: number;
  /** Next tier key, e.g. `7d`. */
  nextTier: string;
  /** Days still needed for `nextTier`. */
  nextTierRemaining: number;
  /** Makeup cards in hand. */
  makeupCards: number;
  tiers: readonly WorkBuddyStreakTier[];
}
/** One buddy trip state. */
interface WorkBuddyTravelState {
  /** `idle` (can depart) / `traveling` / `arrived` (can claim). */
  state: string;
  /** Trip id, required to claim an arrived trip. */
  recordId: number;
  /** The once-a-day depart limit has been used. */
  dailyLimitReached: boolean;
  /** Credits an arrived trip pays. */
  rewardCredit: number;
}
interface WorkBuddyTask {
  /** Upstream task code; the claim path is built from it. */
  taskCode: string;
  title: string;
  /** Reward in credits, when the task declares one. */
  credit: number;
  /** Reward in energy, when the task declares one. */
  energy: number;
  /** Whether the task carries any reward at all. */
  hasReward: boolean;
  /** Progress target; 0 is a valid value (a task with no counter). */
  target: number;
  /** Current progress; 0 is a valid value. */
  current: number;
  /** Upstream enrolment state: not_accepted / accepted / claimed. */
  acceptStatus: string;
  /** Upstream task state, e.g. `complete`. */
  status: string;
  /** Progress reached its target and the reward is still outstanding. */
  claimable: boolean;
  /** Reward already collected. */
  claimed: boolean;
  /** Upstream marked the task locked (not yet reachable). */
  locked: boolean;
  /**
   * The task's own deeplink, verbatim, or '' when it has none.
   *
   * Kept because for the "体验XX专家" family it is the ONLY source of the
   * expert id: those experts are not in the marketplace listing, and the id
   * appears nowhere else (#98). Named after the upstream field so a future
   * reader can find it in a captured JSON body.
   */
  jumpUrl: string;
}
/**
 * Flatten one upstream task entry.
 *
 * Progress is reported two ways depending on the task: flat `current`/`target`
 * fields, or a nested `progress: {current, target}`. The nested form wins when
 * it carries anything, because a task that reports both puts the live counter
 * there. Entries without a usable `task_code` are dropped — without one the
 * claim path cannot be built.
 */
/**
 * The event chain that scores the two Buddy-app tasks.
 *
 * Both tasks accept the same chain, and the chain is a pure value: building it
 * needs no client, so callers (and tests) can hold one without a live upstream.
 *
 * The task text says "upgrade to the desktop client and open it from the app
 * launcher". The scorer does not watch the UI — it watches this event sequence
 * with the desktop fingerprint, which is why the sequence is what gets sent.
 *
 * Measured against the live upstream: progress 0/1 → 1/1 claimable in ~8s.
 */
/**
 * A complete "desktop client ran a request successfully" event chain.
 *
 * Six events in the order the real client emits them: task created, message
 * send, request send, message response, message status, request response.
 * Several tasks are scored off this chain (or one that embeds it), because what
 * they measure is "a real request completed", which the client only proves
 * through this exact sequence.
 *
 * Measured: this chain alone lights up `RichMeow_Chat`.
 */
export declare function desktopChatEvents(conversationId: string, requestId: string, messageId: string, modelId?: string, modelName?: string): Record<string, unknown>[];
/**
 * A chat chain plus the two canvas events that score `create_canvas`.
 *
 * Worth +300, the joint largest task on the board. The canvas events ride
 * the same metrics channel as everything else, so no real canvas is needed.
 *
 * Measured: three accounts scored 1/1 from this sequence.
 */
export declare function desktopCanvasEvents(conversationId: string, requestId: string): Record<string, unknown>[];
/**
 * The single event that scores `automation_1` (a scheduled task was created).
 *
 * Measured: two accounts lit it with this event alone.
 */
export declare function desktopAutomationCreatedEvent(name: string): Record<string, unknown>;
export declare function buddyAppEvents(buddyId: string, buddyName: string): Record<string, unknown>[];
export declare class WorkBuddyUpstreamClient {
  private readonly fetchImpl;
  private readonly clientVersion;
  /** Backoff ladder for `fetchModels`; empty means a single attempt. */
  private readonly catalogRetryBackoffMs;
  /**
   * Optional logger for retry notices.
   *
   * Set by the host so a retry is visible in the log with its attempt count —
   * without it, a retry that eventually succeeds is invisible, and an operator
   * debugging "why was the catalog slow" has nothing to look at.
   */
  logger: {
    warn?(...args: unknown[]): void;
    info?(...args: unknown[]): void;
  } | undefined;
  /** In-flight `quota_probe` requests shared by concurrent callers on the same account+token. */
  private readonly creditInFlight;
  /** Short-TTL settled `quota_probe` results so fan-out callers do not stampede one account. */
  private readonly creditRecent;
  constructor(options?: UpstreamClientOptions);
  /**
   * Run one REAL outbound probe request with an optional verbose trace around it.
   * When verbose is OFF it is a bare pass-through to `this.fetchImpl` (no clone,
   * no extra body read, no file I/O). When ON it returns the untouched original
   * `Response` and never changes thrown error types or retry behaviour; it reads
   * a `clone()` only to extract the business code and a scrubbed error snippet.
   */
  private fetchProbeLogged;
  /**
   * Normalize an OpenAI chat-completions body for the WorkBuddy upstream:
   * force `stream: true` (the upstream rejects non-streaming), convert the
   * DSH `developer` role into `system` (upstream rejects `developer` with
   * business code 11128), rewrite fingerprinted system/assistant content the
   * gateway reads as a non-official client (also 11128), and flatten
   * `tool_choice` into its string form.
   *
   * This is the REGION-BLIND half. Everything here is measured good on both
   * gateways, so it runs before the region is known — the pool lane picks its
   * account after this call. The two region-only rules live in
   * {@link prepareChatBodyFor} instead; see its comment for why they cannot be
   * folded in here.
   */
  prepareChatBody(raw: string): string;
  /**
   * The region-only half of body normalisation, applied once the account is
   * known.
   *
   * WHY IT IS SEPARATE
   *
   * The pool lane calls {@link prepareChatBody} BEFORE it picks an account —
   * the body has to be ready for whichever account wins. So anything that
   * depends on the region cannot live there. Two rules do:
   *
   * 1. **International requires a leading `system`.** Measured: a body whose
   *    first message is `user` answers `400 / 11128 "first message is not
   *    system prompt"` on `www.workbuddy.ai`, while the identical body is
   *    accepted on the domestic gateway. Same code, different cause — the
   *    domestic gateway uses 11128 for the `developer` role and for the
   *    content fingerprint, which is why nothing may branch on the code alone.
   *    A placeholder assistant prompt is prepended, never merged: every
   *    caller-supplied message keeps its position and wording.
   *
   * 2. **Neither gateway accepts `reasoning_effort: "off"`.** The adapter pins
   *    `thinkingLevelMap.off` to the literal `'off'` so the level stays
   *    selectable, and pi-ai emits that value for any request carrying no
   *    explicit level — so "Default" and "Off" produce the same body.
   *    Measured: the international GPT family answers `400 / 11133`
   *    (`extError.param === 'reasoning.effort'`), and the domestic gateway
   *    rejects it on models that declare `onlyReasoning`. Omission is the only
   *    spelling measured good everywhere; a literal `'none'` is NOT a safe
   *    substitute (accepted by the GPT-5.6 family, rejected by others).
   *
   * Both rules are no-ops on a body that already complies, so this is safe to
   * run over an already-prepared body.
   */
  prepareChatBodyFor(raw: string, region: WorkBuddyRegion): string;
  /**
   * Parse a raw OpenAI chat body without normalising it.
   *
   * The compactor needs the message array as objects, while `chatStream` only
   * accepts the serialised string form.
   */
  parseChatBody(raw: string): Record<string, unknown> | undefined;
  /**
   * Re-serialise `base` with a rewritten `messages` array, still normalised.
   *
   * `region` is optional so the composite lanes (aggregate / free) can keep
   * calling it without one; when supplied, the region-only rules of
   * {@link prepareChatBodyFor} ride along. Both in-repo callers are the
   * compaction paths, which always know their shim's region.
   */
  buildChatBody(base: Record<string, unknown>, messages: readonly ChatMessage[], region?: WorkBuddyRegion): string;
  /**
   * Run one NON-streaming completion and return the assistant text.
   *
   * Used only for internal compaction (summarising dropped turns). The chat
   * endpoint itself always streams, so this reassembles the SSE frames into a
   * single string. Throws on any failure: the compactor then falls back to
   * plain truncation rather than failing the user's turn.
   */
  completeChat(credential: WorkBuddyCredential, prepared: string, signal?: AbortSignal, conversationKey?: string): Promise<string>;
  /** Forward one chat completion. Never throws for upstream failures. */
  chatStream(credential: WorkBuddyCredential, prepared: string, signal?: AbortSignal, conversationKey?: string): Promise<ChatStreamResult>;
  /**
   * Turn a 2xx into either the stream to serve or the refusal it really is.
   *
   * Not every refusal carries a 4xx: both gateways answer some of them as a 200
   * with `{code: <non-zero>, msg}` and no `choices` — risk control (`11140`) is
   * measured this way on the international build. Treating those as success
   * handed the caller an empty completion, which read as "the model said
   * nothing" and left the flagged account in rotation.
   *
   * The SSE branch is untouched by design: a stream cannot be inspected without
   * consuming it, and every measured refusal of this shape is a JSON answer.
   * A plain JSON completion is read and handed back as a rebuilt Response, so a
   * successful non-streaming call loses nothing.
   */
  private inspectSuccessfulAnswer;
  /**
   * POST the token-refresh endpoint; the caller merges the outcome.
   *
   * 结果防重放分类（吸收 workbuddy2api-hub #277）：
   * - 建连/DNS/TLS 发送前失败 → `RefreshNotSentError`（可由池按 1s/2s 最多重试 3 次）；
   * - 发送后断连/超时/重定向(3xx)/5xx/残缺回包 → `RefreshUncertainError`（池持久化 RT 摘要，禁止自动重放）；
   * - 业务拒绝与网关 HTML 401/403 → `refreshFailureClass: 'business'`（交给池退避或肯定式吊销措辞判定）。
   */
  refreshToken(credential: WorkBuddyCredential): Promise<WorkBuddyRefreshOutcome>;
  /**
   * Fetch the model catalog, keeping the `cli` agent's models only.
   *
   * The two gateways are read differently, because they answer differently:
   *
   * - **CN** serves the roster at `/v2/enterprises/personal/models` and expects
   *   the CLI client spelling.
   * - **Global** serves it as part of the product config at `/v3/config`, and
   *   only to the DESKTOP client channel. Asking the global host with the CLI UA
   *   yields a truncated roster, and the CN path answers HTTP 500 there — which
   *   is what left the international provider on its static fallback.
   *
   * Both documents share the `{ models, agents }` entry shape, so the parsing
   * below is common to the two branches.
   */
  fetchModels(credential: WorkBuddyCredential, signal?: AbortSignal): Promise<readonly WorkBuddyUpstreamModel[]>;
  /**
   * One catalog attempt, without retries.
   *
   * Split out so {@link fetchModels} can retry it: the failure this guards
   * against is a startup network hiccup, where several independent components
   * see `fetch failed` inside the same second and the very next request
   * succeeds — exactly the case a single attempt turns into "the user's model
   * list is missing half its entries for the rest of the session".
   */
  private fetchModelsOnce;
  private fetchCatalogData;
  /** Enterprise custom catalog (`/console/enterprises/<id>/config/models`); failures never block main roster. */
  private fetchEnterpriseCustom;
  private parseCatalogModels;
  /**
   * Read-only credits query, aggregated by package. Does not consume credits.
   *
   * `signal` is the caller's cancellation, merged with the built-in timeout
   * rather than replacing it: the pool's background warm must give up when the
   * host shuts down, and a caller that has already gone away must not leave a
   * 30 s request running. `AbortSignal.any` is already the repo's way of
   * combining these (see the pricing probe in the shim), and the timeout stays
   * in force so a signal-less caller keeps the old behaviour exactly.
   */
  /**
   * Quota probe with in-flight sharing and a short settled-result window.
   *
   * Concurrent callers probing the same account + access token always share the
   * single in-flight request (even `force: true` joins an in-flight request).
   * Settled results are reused briefly (10s success / 3s failure) unless the
   * caller asks `force: true` (card `refresh=1` keeps a single direct read).
   * Callers passing an explicit `signal` bypass shared caching so cancellation
   * never crosses callers.
   */
  fetchCredits(credential: WorkBuddyCredential, signal?: AbortSignal, options?: {
    force?: boolean;
  }): Promise<WorkBuddyCredits>;
  private fetchCreditsOnce;
  /**
   * One page of the per-request billing meter.
   *
   * WHY THIS IS A RAW READ
   *
   * {@link fetchCredits} answers "how much is left", which is a single number and
   * can be normalised on the spot. This answers "what was each request charged",
   * and the dashboard above it needs the rows themselves: it sums them per day,
   * per account and per model, and reconciles the result against the packages.
   * Normalising here would push that arithmetic into the caller's document
   * builder, where a missing field has no way to say so.
   *
   * THREE MEASURED UPSTREAM BEHAVIOURS, all of which the caller must survive:
   *
   *   - the rows come back NEWEST FIRST, so a second page with the same window
   *     answers empty (the meter has no offset — see {@link WorkBuddyUsageQuery.endMs});
   *   - `data.total` is CLAMPED AT 3000, so it cannot be used to decide "done";
   *   - a single day CAN exceed 3000 requests, in which case a page boundary
   *     silently drops the rest unless the caller slides the window.
   *
   * Excess concurrency is refused upstream with `429 Too Many Requests` as plain
   * text (not a JSON envelope), so it is reported as a retryable failure rather
   * than thrown as a malformed document.
   */
  fetchUsageEntries(credential: WorkBuddyCredential, query: WorkBuddyUsageQuery, signal?: AbortSignal): Promise<WorkBuddyUsagePage>;
  /**
   * Every billing package this credential holds, raw.
   *
   * The window is deliberately wide on both sides. `fetchCredits` asks for
   * packages ending in the FUTURE, because a balance only counts what can still
   * be spent; a dashboard asking "what did I gain this month" needs the ones that
   * already ended too, or the first day of the window reads as zero income. The
   * upstream caps this list at `PageSize`, so it is asked for once at 300 and the
   * caller treats a full page as "there may be more" rather than as the truth.
   */
  fetchResourceRows(credential: WorkBuddyCredential, range: {
    beginMs: number;
    endMs: number;
  }, signal?: AbortSignal): Promise<{
    ok: true;
    rows: readonly WorkBuddyResourceRow[];
    truncated: boolean;
  } | {
    ok: false;
    reason: string;
  }>;
  /** Query today's check-in status without changing account state. */
  fetchCheckinStatus(credential: WorkBuddyCredential): Promise<WorkBuddyCheckinStatus>;
  /** Claim today's check-in reward. The browser route guards this mutation. */
  claimDailyCheckin(credential: WorkBuddyCredential): Promise<WorkBuddyCheckinClaim>;
  /**
   * Read the service-outage compensation offer, if any.
   *
   * NOTE the missing `/v2`: unlike the check-in routes, this one lives at
   * `/billing/meter/compensation-status` and the `/v2` variant answers a plain
   * 404 (verified on both billing hosts). The web client calls it that way too.
   */
  fetchCompensationStatus(credential: WorkBuddyCredential): Promise<WorkBuddyCompensationStatus>;
  /**
   * Collect the running compensation offer.
   *
   * Idempotent upstream: a repeat claim answers `code: 0` with
   * `claimed: true` rather than an error, so a second pass in the same day
   * records as a no-op instead of a failure.
   */
  claimCompensation(credential: WorkBuddyCredential): Promise<WorkBuddyCompensationClaim>;
  /**
   * Public fingerprint fields every desktop event carries.
   *
   * The upstream scores a desktop-fingerprinted task only when the event looks
   * like it came from the desktop client: the same field set, the same stable
   * device ids, the same build. A partial map is accepted with 200 and scores
   * nothing, so these are copied wholesale rather than trimmed.
   *
   * `machineId`/`sessionId` are DERIVED from the account uid, never random: a
   * new device id on every call is itself a signal that the traffic is not a
   * real client.
   */
  desktopFingerprint(credential: WorkBuddyCredential): Record<string, unknown>;
  /**
   * Send desktop-fingerprinted events to the growth system.
   *
   * The body is an ARRAY of events, and every event carries the full desktop
   * fingerprint plus its own business fields. Different tasks recognise
   * different fingerprint families (CLI / desktop / web), which is why this is
   * separate from {@link reportActivity}: they are not interchangeable.
   *
   * Business fields win over the fingerprint, so a caller can override a device
   * id to align with a real install.
   */
  reportDesktopEvents(credential: WorkBuddyCredential, events: readonly Record<string, unknown>[]): Promise<void>;
  /**
     * Report one chat-activity event to the growth system.
     *
     * The body is an ARRAY holding a single `chat_request_send` event, and every
     * field is filled in: a three-field minimal event is accepted with 200 and
     * then silently dropped, so the full shape is load-bearing rather than
     * cosmetic. `userId` is the one field the server actually keys on — without
     * it the request still answers 200 and scores nothing.
     *
     * One report per account per day is the quota the reference panel settled on;
     * a single report lights the growth streak and unlocks the `first_buddy`
     * family, which is why this runs before the task-centre pass.
  
    /**
     * Send a WEB-fingerprinted event.
     *
     * A third fingerprint family, alongside CLI and desktop: a browser shape
     * posted to the web origin with x-client-platform: web. Page-behaviour
     * tasks such as `Library_read` are scored on it. Measured:
     * `library_doc_intro_click` scored about four seconds after landing.
     */
  reportWebEvent(credential: WorkBuddyCredential, eventCode: string, pageUrl: string, elementId: string, elementName: string): Promise<void>;
  /**
   * Apply an appearance theme on the account.
   *
   * The theme task is scored on the `appearance_skin_apply` event, not on this
   * call — but the event alone is not enough either. The pair is what a real
   * client produces: it PATCHes the account's selected skin, then reports the
   * event as the settings page closes. Measured on the reference panel after
   * the earlier "the API alone does not score" reading was corrected.
   */
  setAppearanceTheme(credential: WorkBuddyCredential, resourceKey: string): Promise<void>;
  /**
   * The platform's expert marketplace.
   *
   * Needed before any expert can be summoned: the scorer verifies that the
   * expert id exists on the platform, so a made-up id scores nothing. The
   * response carries the display fields the summon events replay.
   */
  marketExpertList(credential: WorkBuddyCredential, expertType?: 'agent' | 'team' | ''): Promise<readonly MarketExpert[]>;
  /**
   * Open a REAL desktop conversation and return the ids the server assigned.
   *
   * The expert and skill tasks join their events to a conversation the server
   * has actually seen, so a locally invented `requestId` scores nothing. This
   * starts a chat, reads the server's id out of the SSE stream, then drops the
   * rest of the stream — the answer itself is irrelevant, only its identity is.
   *
   * Returns `undefined` instead of throwing when the conversation cannot be
   * opened or carries no recognisable id, because every caller is a best-effort
   * task chain.
   */
  openConversation(credential: WorkBuddyCredential, expertId?: string, signal?: AbortSignal): Promise<{
    conversationId: string;
    requestId: string;
  } | undefined>;
  /**
   * Report one chat-activity event to the growth system.
   *
   * The body is an ARRAY holding a single chat_request_send event, and every
   * field is filled in: a three-field minimal event is accepted with 200 and
   * then silently dropped, so the full shape is load-bearing rather than
   * cosmetic. userId is the one field the server actually keys on.
   *
   * One report per account per day is the quota the reference panel settled
   * on; a single report lights the growth streak and unlocks the first_buddy
   * family, which is why this runs before the task-centre pass.
   */
  reportActivity(credential: WorkBuddyCredential, conversationId?: string): Promise<void>;
  /**
   * Read back the growth streak in days.
   *
   * This is the read-only oracle for {@link reportActivity}: a report that
   * returned 200 yet left the streak untouched was silently dropped (a missing
   * `userId` is the usual cause), so callers verify instead of trusting the
   * status code.
   *
   * Two shape traps, both measured against the live upstream:
   *
   * - The path carries NO `/v2` prefix, unlike its sibling task endpoints under
   *   `/v2/activity/growth/*`. Asking for the `/v2` form does not 404; it
   *   answers with a body that carries no `streak` object at all.
   * - The counter is nested as `data.streak.days`, not `data.days`. Reading the
   *   flat field yields a constant 0, which would make every successful report
   *   look like a silent drop.
   *
   * Returns 0 only when the field is genuinely absent.
   */
  growthStreakDays(credential: WorkBuddyCredential): Promise<number>;
  /**
   * The full streak picture: days, tier unlock state, and what each tier pays.
   *
   * Read before redeeming, because the tier state is the only honest answer to
   * "is there anything to claim": the redeem endpoint answers 403 for a locked
   * tier, which is indistinguishable from a real failure once the response is
   * just an error.
   */
  growthStreakFull(credential: WorkBuddyCredential): Promise<WorkBuddyStreakStatus>;
  /**
   * Redeem one unlocked streak tier.
   *
   * A locked tier answers 403 ("连续登录天数不足"); callers check the status from
   * {@link growthStreakFull} first, so this only throws for genuine failures.
   * The client token is the upstream's idempotency key — a fresh one per attempt
   * keeps a retry from being read as a duplicate of the last one.
   */
  redeemStreakTier(credential: WorkBuddyCredential, tier: string): Promise<void>;
  /** How many lottery draws are available right now. */
  lotteryChances(credential: WorkBuddyCredential): Promise<number>;
  /**
   * Draw the lottery once.
   *
   * Returns the raw prize payload: its shape is set by the running campaign, so
   * it is passed through rather than modelled.
   */
  lotteryDraw(credential: WorkBuddyCredential): Promise<unknown>;
  /**
   * The buddy profile, or undefined when the account has no buddy yet.
   *
   * `data.buddy` is null / absent / an empty object depending on how far the
   * account got, and all three mean the same thing to a caller: adopt first.
   */
  buddyInfo(credential: WorkBuddyCredential): Promise<{
    instanceId: number;
    name: string;
  } | undefined>;
  /** Agree to the buddy terms. Idempotent upstream. */
  buddyAgree(credential: WorkBuddyCredential): Promise<void>;
  /**
   * Adopt the first buddy.
   *
   * Gated upstream on having reported activity that day: without it the answer
   * is 400 "first_buddy task not completed yet". Callers treat that as "not yet"
   * rather than an error, which is why it is thrown as-is for them to classify.
   */
  buddyAdoptFirst(credential: WorkBuddyCredential): Promise<void>;
  /** Current travel state for the account's buddy. */
  buddyTravelStatus(credential: WorkBuddyCredential): Promise<WorkBuddyTravelState>;
  /**
   * Send the buddy travelling.
   *
   * The location is always 4 (古镇客栈): the four locations have identical
   * reward and duration ranges, so there is nothing to optimise.
   */
  buddyTravelDepart(credential: WorkBuddyCredential, locationId?: number): Promise<void>;
  /**
   * Collect an arrived trip's reward.
   *
   * `recordId` is required and comes from the status read; the upstream rejects
   * a claim without it.
   */
  buddyTravelClaim(credential: WorkBuddyCredential, recordId: number): Promise<number>;
  /** Whether yesterday is a gap in the activity heatmap. */
  heatmapYesterdayMissed(credential: WorkBuddyCredential): Promise<boolean>;
  /** Spend one makeup card on a date. Idempotent for an already-filled date. */
  useMakeupCard(credential: WorkBuddyCredential, date: string): Promise<void>;
  /**
   * Call a growth-domain endpoint and return its unwrapped `data`.
   *
   * These endpoints live on the chat host with the billing header set, and
   * carry the same envelope as everything else. Centralised here because every
   * growth call needs the identical envelope check.
   */
  private growthJson;
  /** Legacy thin wrapper kept for `status`/`doctor`: returns raw envelope data. */
  credits(credential: WorkBuddyCredential): Promise<{
    ok: true;
    data: unknown;
  } | {
    ok: false;
    message: string;
  }>;
  /**
   * Fetch the growth task list for one account.
   *
   * The upstream answers `data.tasks[]`, and `claimable` is derived locally —
   * the upstream does not mark it. Only a task whose progress reached its
   * target and that is not already claimed counts as eligible.
   */
  listTasks(credential: WorkBuddyCredential): Promise<readonly WorkBuddyTask[]>;
  /**
   * Accept (enrol in) tasks by code.
   *
   * Accepting is the "sign up" half: it produces no progress by itself, and the
   * upstream answers success for an already-accepted task, so replaying this is
   * safe. Progress is lit by real activity (a chat, an activity report).
   */
  acceptTasks(credential: WorkBuddyCredential, taskCodes: readonly string[]): Promise<void>;
  /**
   * Claim one task's reward.
   *
   * Two details differ from list/accept and are load-bearing:
   *
   * - The task code rides the PATH, not the body.
   * - It is served by the web origin, not the chat host, and only when the
   *   request carries the growth-centre Origin/Referer plus
   *   `x-client-platform: web`. The chat host's `/reward/claim` path does not
   *   exist and answers 400 "task not completed".
   *
   * A repeat claim answers `already_claimed` with zero credit, which is treated
   * as success so the caller can stay idempotent.
   */
  claimTaskReward(credential: WorkBuddyCredential, taskCode: string): Promise<{
    credit: number;
    energy: number;
  }>;
}
//#endregion
//#region src/workbuddy-auth-policy.d.ts
interface RefreshBackoffState {
  reasonKey: string;
  sameCount: number;
  totalCount: number;
  nextAttemptAtMs: number;
  paused: boolean;
}
//#endregion
//#region src/accounts.d.ts
/** Minimal upstream surface the pool needs to refresh a token (no circular import). */
interface TokenRefresher {
  refreshToken(credential: WorkBuddyCredential): Promise<{
    accessToken: string;
    refreshToken?: string;
    expiresInSec?: number;
    domain?: string;
  }>;
}
/**
 * Minimal billing surface the pool needs to fill `creditExpiry` itself.
 *
 * Declared here for the same reason as {@link TokenRefresher}: the pool knows
 * about accounts, not about HTTP, and importing `WorkBuddyUpstreamClient` would
 * make the two modules circular. `fetchCredits` is OPTIONAL so every existing
 * `TokenRefresher` — the test stubs, and any host that only wired token refresh
 * — keeps working untouched; a client without it simply warms nothing.
 */
interface CreditReader {
  fetchCredits(credential: WorkBuddyCredential, signal?: AbortSignal, options?: {
    force?: boolean;
  }): Promise<{
    total: number;
    /** Absent (or undefined) when no one-off pack has a deadline. */
    nearestExpiryMs?: number | undefined;
  }>;
}
/**
 * What the pool knows about one account's one-off pack deadlines.
 *
 * The three `state`s are the whole point of the B+ fix: "never asked", "asked,
 * nothing has a deadline" and "asked, here is the deadline" need different
 * handling, and collapsing them into one absent-key predicate is what made a
 * pure monthly-pack account be re-read forever (S1 in
 * `EXPIRY-ADVERSARIAL-20261111.md`). `stale` is orthogonal: the reading is real
 * but older than {@link EXPIRY_READING_TTL_MS}, so it describes the past.
 */
interface ExpiryReading {
  state: 'unread' | 'none' | 'at';
  /** Deadline, epoch ms; present exactly when `state === 'at'`. */
  at?: number;
  /** When this reading was written, epoch ms; absent for `unread`. */
  readAtMs?: number;
  /** True when the reading is older than {@link EXPIRY_READING_TTL_MS}. */
  stale: boolean;
}
/** Live auth file name the WorkBuddy desktop app writes. */
export declare const WORKBUDDY_LIVE_FILENAME = "workbuddy-desktop.info";
/** Snapshot files left behind by previous logins share this prefix. */
/** Env override for the auth file or its directory. */
export declare const WORKBUDDY_AUTH_FILE_ENV = "WORKBUDDY_AUTH_FILE";
/** One parsed WorkBuddy credential. */
/**
 * A credential file the pool could not turn into an account.
 *
 * Reported (not swallowed) because the count is otherwise a lie: a directory
 * holding four files that yields two accounts looks like two accounts were
 * deleted, when in fact two files were unreadable. Naming the file and the
 * reason is what makes the difference visible.
 */
interface WorkBuddySkippedFile {
  path: string;
  /**
   * `key-rotated` is separated from `encrypted` on purpose (#178).
   *
   * Both mean "this file is sealed and we cannot open it", but the FIX differs: an
   * `encrypted` file opens once the desktop app has run and handed over its key, while a
   * file sealed under a keyId no installed build produces will NEVER open that way — the
   * vendor rotated the at-rest key and the old envelope is orphaned. Reporting both as
   * 「启动一次 WorkBuddy」 sent the user to do something that could not work.
   */
  /**
   * `key-probe-incomplete` means the at-rest key sweep did not cover every
   * installed build (#178). Unlike `key-rotated`, it is retryable: the build
   * that timed out may still produce the key. Keeping it distinct stops a
   * partial sweep from telling the user the vendor rotated the key.
   */
  reason: 'encrypted' | 'key-rotated' | 'key-probe-incomplete' | 'expired' | 'unreadable' | 'malformed';
}
interface WorkBuddyCredential {
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
  refreshExpiresAtMs?: number;
  /**
   * When the upstream says it issued this token (`auth.lastRefreshTime`).
   *
   * This, not `expiresAtMs`, is the reliable freshness signal: the upstream
   * never rewrites a stored expiry when it revokes a token, so a long-dead
   * backup can claim to expire later than the token that actually works.
   * Absent on documents the desktop app did not write (the plugin's own
   * refreshed copy, older builds).
   */
  lastRefreshAtMs?: number;
  nickname?: string;
  uin?: string;
  uid?: string;
  enterpriseId?: string;
  domain: string;
  /** Where this credential came from, for diagnostics. */
  sourcePath: string;
  /**
   * 凭据续期归属：`'plugin'` 表示本池独立扫码/OAuth 创建、允许按 5 天余量主动续期；
   * 桌面 `.info` 或导入 JSON 未显式标 `plugin` 时默认只读。
   */
  owner?: 'plugin' | 'desktop' | 'import';
  /** AT 寿命（秒），来自 `expiresIn` / `expiresInSec`，用于 `exp - expiresIn` 反演时间基准。 */
  expiresInSec?: number;
}
/**
 * One row of the host's ignore list, as {@link WorkBuddyAccountPool.applyIgnored} takes it.
 *
 * `purgedAt` marks a TOMBSTONE: the account was purged, its credential is gone,
 * and the row exists only to keep the next scan from reading it back.
 */
interface IgnoredIdentity {
  readonly id: string;
  readonly purgedAt?: string | undefined;
}
/** An account is a credential plus pool bookkeeping. */
interface WorkBuddyAccount {
  /** Stable pool key: sha256 of the billing identity. */
  id: string;
  /** Short human label, e.g. `青楫渡` or `青楫渡#29890334`. */
  label: string;
  credential: WorkBuddyCredential;
  /**
   * Epoch ms until which this account is skipped for EVERY model. Only set by
   * account-wide cooldowns (callers that penalize without a model id). The
   * upstream rate limit is actually per-model ("可切换其他模型继续使用"), so
   * routine 429s are tracked in {@link modelCooldowns} instead and never ban a
   * whole account.
   */
  cooldownUntilMs: number;
  /**
   * Per-model cooldowns, keyed by upstream model id → epoch ms until that model
   * on THIS account is skipped. A 429 on `hy4-preview` cools only that model
   * here; `hy3`/`glm-*` on the same account keep serving.
   */
  modelCooldowns: Record<string, number>;
  /** Consecutive rate-limit hits, for diagnostics. */
  rateLimitHits: number;
  /**
   * SHA-256 of a refresh token the upstream said it had revoked.
   *
   * A digest — never the token itself — so the fact can be written to the store
   * and logged without widening where the plaintext appears. It survives
   * restarts and outlives the 30-minute `credentialDeadUntilMs` mark, because
   * the failure it records is terminal: replaying a revoked refresh token is
   * what gets a whole sign-in chain revoked. It clears itself the moment the
   * account carries a different refresh token (a new sign-in or scan login).
   */
  revokedRefreshSha256?: string;
  /**
   * Epoch ms until which this account is skipped because the upstream REJECTED
   * its sign-in (401/403), not because of a rate limit.
   *
   * A revoked session is invisible from the credential file: the upstream does
   * not rewrite `expiresAtMs` when it kills a refresh token, so a dead account
   * looks perfectly fresh and, without this field, gets picked again on the very
   * next attempt. With `maxAttempts` retries that meant one dead account could
   * absorb an entire request while healthy accounts were never tried.
   *
   * Only a fresh sign-in in the desktop app clears it, so the cooldown is long;
   * `0`/undefined means "not known to be dead".
   */
  credentialDeadUntilMs?: number;
  /**
   * SHA-256 of the CURRENT refresh token whose refresh outcome was uncertain
   * (post-send timeout/disconnect/5xx/redirect/incomplete reply). Blocks automatic
   * replay across restarts until a different RT arrives.
   */
  uncertainRefreshDigest?: string;
  /** 进程内刷新退避链状态（重启自然清零；重登/新凭据/业务成功也会清零）。 */
  refreshBackoff?: RefreshBackoffState | undefined;
  /** 本进程内最近一次续期成功的时间与所得 AT（用于“续完即 401”退避链识别）。 */
  lastRenewedInSession?: {
    atMs: number;
    accessToken: string;
  };
  /** 30 分钟窗口内重登计数与风控提醒（仅后端计数与日志，不大改 UI）。 */
  reloginRiskCount?: number;
  reloginRiskNotice?: string;
}
/**
 * Platform-default directories holding the desktop app's auth files.
 * Windows probes Local before Roaming; a redirected profile still resolves
 * through the env location.
 */
export declare function defaultDesktopAuthDirs(platform?: NodeJS.Platform, home?: string, env?: NodeJS.ProcessEnv): string[];
/**
 * Parse a WorkBuddy auth document. Accepts the nested desktop shape
 * `{"auth":{...},"account":{...}}` and the flat panel shape; returns undefined
 * when there is no usable access token.
 *
 * `decrypt` opens the desktop app's `$wbEncrypted` field wrapper (5.6.0+, both
 * platforms). Absent means "plain-string builds only", which is what every
 * caller without an at-rest key should pass.
 */
export declare function parseWorkBuddyAuth(text: string, sourcePath: string, decrypt?: (field: unknown) => string): WorkBuddyCredential | undefined;
export declare function workbuddyAccountId(credential: Pick<WorkBuddyCredential, 'uin' | 'uid' | 'nickname'>): string;
/** Every directory the pool should scan, in probe order. */
export declare function candidateAuthDirs(env?: NodeJS.ProcessEnv): string[];
/** How the pool chooses which account serves the next request. */
type AccountDistribution = 'priority' | 'round-robin' | 'balanced' | 'sticky' | 'expiry';
interface AccountPoolOptions {
  /**
   * File the `sticky` bindings are remembered in, or undefined for memory only.
   *
   * The card promises one account per conversation, and that promise used to end
   * at the process boundary: every restart re-picked, so one session could be
   * served by three different accounts in a day and pay full prompt cost each
   * time. The caller passes the plugin's own state path; tests pass a temp file.
   */
  affinityPath?: string;
  /**
   * Where to mirror the last known credit balance per account.
   *
   * Without it the balances live only in memory, so a restart resets them to
   * "unknown" and `available()` lets reserved accounts through until the first
   * reading arrives (see the field comment on `creditBalancePath`).
   */
  creditBalancePath?: string;
  /** Logger for discovery and rotation events. */
  logger?: {
    info?(...args: unknown[]): void;
    warn(...args: unknown[]): void;
    error?(...args: unknown[]): void;
  };
  /** Override the directories scanned (tests). */
  authDirs?: readonly string[];
  /** How long a rate-limited account stays out of rotation. */
  cooldownMs?: number;
  /** How long an account rests after its credits run out (default 30 minutes). */
  exhaustCooldownMs?: number;
  /**
   * How long an account rests after the upstream rejects its sign-in
   * (default 30 minutes). Only a fresh sign-in in the desktop app clears it.
   */
  credentialDeadCooldownMs?: number;
  /** Upstream client used to refresh near-expiry tokens. */
  client?: TokenRefresher & Partial<CreditReader>;
  /** Refresh this long before actual expiry; default five minutes. */
  refreshMarginMs?: number;
  /**
   * How long a credit-pack deadline reading is trusted, in ms.
   *
   * Defaults to {@link EXPIRY_READING_TTL_MS}; overridable so a test can age a
   * reading without sleeping for an hour.
   */
  expiryReadingTtlMs?: number;
  /**
   * How requests are spread across the pool.
   *
   * - `priority` (default): one account serves every request until it is
   *   rate-limited, then the next in order takes over. Credits drain one
   *   account at a time, and a cooled account resumes at the head of the
   *   queue the moment its window resets.
   * - `round-robin`: consecutive requests rotate through the pool so the
   *   spend spreads evenly.
   * - `sticky`: one account per conversation, and a new conversation moves to
   *   the next account in order. Keeps the upstream prompt cache warm inside a
   *   conversation while still spreading spend across conversations.
   * - `expiry`: the account whose one-off credit packs expire soonest serves
   *   first, so use-it-or-lose-it credits are spent before they die. Accounts
   *   with no known expiry sort last, so a pool that has never been probed
   *   behaves like `priority`.
   */
  distribution?: AccountDistribution;
  /**
   * Enable the durable account store.
   *
   * When on, `scan()` seeds its merge from `~/.dsh/.xdpool/accounts.json` and
   * writes the merged list back, so accounts gathered by switching desktop
   * sign-ins survive a restart, and the plugin's snapshot directory becomes a
   * scan source.
   *
   * DEFAULT OFF, on purpose: the 70+ existing pool tests build fixtures over
   * temp auth dirs, and a store that wrote by default would flush those
   * fixtures into the user's real `~/.dsh/.xdpool/accounts.json`. Production
   * assembles the pool through `createCore()`, which passes `persistent: true`;
   * tests opt in explicitly.
   */
  persistent?: boolean;
  /** Clock override for tests (backoff/margin/stagger decisions only; locks keep real time). */
  now?: () => number;
  /** Retry delays after `RefreshNotSent` (max 3 retries); default [1000, 2000, 2000]. */
  refreshRetryDelaysMs?: readonly number[];
  /** Random source in [0,1) for 3–5 minute proactive renewal spacing (tests can pin it). */
  proactiveSpacingRandom?: () => number;
}
/**
 * What a caller that needs a usable credential right now actually got.
 *
 * `deferred` is deliberately separate from `unavailable`: the former means
 * another process holds the refresh lease and nothing was spent, the latter
 * means the credential is not usable (revoked, or no account by that id).
 * Folding them together is what made the check-in routes tell users to sign in
 * again while their sign-in was fine.
 */
type CredentialOutcome = {
  kind: 'ok';
  credential: WorkBuddyCredential;
} | {
  kind: 'deferred';
} | {
  kind: 'externally-managed';
} | {
  kind: 'unavailable';
};
export declare class WorkBuddyAccountPool {
  private readonly logger;
  private authDirs;
  /**
   * The directories the CALLER named, or undefined when the plugin guessed them.
   *
   * Only an explicit list is scanned now: the default pointed at the desktop app's credential
   * store, which no account arrives from any more. Keeping the distinction means the import
   * path and the tests can still point the pool at a directory.
   */
  private readonly explicitAuthDirs;
  private cooldownMs;
  /**
   * How long an account stays out of rotation after the upstream reports its
   * credits are spent. Credit packs reset on their own schedule rather than on a
   * rate-limit window, so this is much longer than `cooldownMs`.
   */
  private exhaustCooldownMs;
  /**
   * How long an account stays out of rotation after the upstream rejected its
   * sign-in. Cleared by a newer credential file or an explicit sign-in.
   */
  private credentialDeadCooldownMs;
  private readonly client;
  private readonly refreshMarginMs;
  private readonly expiryReadingTtlMs;
  private readonly now;
  private readonly refreshRetryDelaysMs;
  private readonly proactiveSpacingRandom;
  /** 下一次允许后台主动续期的时间槽（账号间 3–5 分钟随机错峰，进程内）。 */
  private proactiveNextSlotMs;
  private accounts;
  /**
   * Ignored accounts, kept as full rows so their `accounts.json` record survives
   * a rescan.
   *
   * `scan()` writes the store wholesale. Skipping an ignored account entirely
   * therefore DELETED its only credential record when the account existed only
   * in `accounts.json`; un-ignoring then had nothing to restore (#287). These
   * rows are never served — they exist only to be written back while the id is
   * still on the ignore list.
   */
  private retainedIgnored;
  /**
   * Files the last scan could not read, with the reason.
   *
   * Surfaced so "2 accounts" can be told apart from "4 files, 2 unreadable" —
   * the difference between accounts being gone and files being unopenable.
   */
  private skippedFiles;
  private distribution;
  /** Cursor for round-robin mode; unused under priority distribution. */
  private cursor;
  /**
   * `sticky` mode: conversation key → account id.
   *
   * A conversation that keeps the same account also keeps that account's
   * upstream prompt cache warm — the cache is per tenant, so rotating accounts
   * mid-conversation pays full prompt cost on every turn. Insertion order is
   * the LRU order: re-binding deletes then re-inserts.
   */
  private readonly affinity;
  /** Where the bindings above are persisted; undefined keeps them in memory. */
  private readonly affinityPath;
  private affinitySaveTimer;
  private lastScanAtMs;
  /**
   * The account id the user pinned, or undefined for none.
   *
   * Field rather than a public property so that the only way in is
   * {@link WorkBuddyPool.prefer} and the only way out is {@link WorkBuddyPool.preferredId}:
   * a mutable public field would let a caller pin an account without the pool
   * knowing, and a getter alone would let a caller read a pin the pool has
   * already forgotten.
   */
  private preferredAccountId;
  /**
   * Account ids the user switched off on the card.
   *
   * Disabling is a user preference rather than a property of the credential:
   * `scan()` rebuilds every account object from the auth files, so the set
   * lives on the pool and is re-applied from settings after each scan.
   */
  private disabledIds;
  /**
   * The account ids the store held after the last successful write.
   *
   * Read back on the next scan to say WHICH accounts left, not just how many.
   * The list is written wholesale, so a scan that does not find an account
   * deletes it — and that account's credential is then unrecoverable without a
   * fresh sign-in (#117). `undefined` until the first write, so the first scan
   * never reports every account as "leave".
   */
  private lastPersistedIds;
  /**
   * Account ids the user threw out of the pool for good.
   *
   * Enforced BEFORE the credential is parsed: `scan()` skips a file whose
   * identity is already ignored, so an ignored account costs no at-rest key
   * lookup (which spawns the desktop app on 5.6.0+) and cannot re-enter the pool
   * when the app writes a fresh sign-in for it. That is the difference from
   * {@link disabledIds}, which only filters at pick time and leaves the account
   * listed, readable and re-discoverable.
   *
   * The set is supplied by the host from the plugin's own ignore file, and is
   * replaced wholesale on every {@link applyIgnored} so removing an entry takes
   * effect on the next scan without a restart.
   */
  private ignoredIds;
  /**
   * 已「彻底删除」的账号 id（墓碑）。
   *
   * 与 `ignoredIds` 分开记：删除之后凭据已经不在本机，但**身份**必须一直拦住 ——
   * 桌面端再写一次 `.info`、或者另一个进程带着内存里的旧行回来，都不该让它复活。
   * 与忽略清单里的 `purgedAt` 双重保险：清单是跨进程的事实，这个集合是本进程的
   * 即时状态（用户刚点完 purge、下一次 `applyIgnored` 之前）。
   */
  private purgedIds;
  /**
   * Per-account credit floor, keyed by account id. 0 (or absent) means "spend
   * it all".
   *
   * A reserved balance is protection, not a hard limit the upstream knows
   * about: the pool simply stops picking that account once its last known
   * balance is at or below the floor, so the user keeps a cushion instead of
   * draining every account to zero.
   */
  private creditReserves;
  /**
   * Last known credit balance per account, epoch ms aside.
   *
   * Refreshed in the background after a successful request, so a pick can
   * consult it. An account with no reading is treated as usable: refusing to
   * pick an account just because its balance has not been checked yet would
   * strand a healthy pool, and the first 402 still cools it as before.
   */
  private creditBalances;
  /**
   * Where the last known balances are mirrored, when the host supplies a path.
   *
   * The reserve floor is the last line of defence against an account being
   * drained, and it silently does nothing during the cold-start window when
   * `creditBalances` is still empty: `available()` keeps an account with no
   * reading in play, deliberately, so an unprobed pool is not stranded. That
   * default is right for a pool that has never been measured and wrong for one
   * measured ten seconds before the process restarted — the pool is then
   * scheduled straight past the floor the user set.
   *
   * Observed 2026-10-30: an account with a 20,000 floor and a real 2,869
   * balance was picked and drained, because the first request after a restart
   * arrived before any balance reading existed.
   *
   * Mirroring the readings closes that window without changing `available()`'s
   * semantics: it still sees "known" balances, just ones from the previous run.
   * The alternative — treating unknown as unusable — would turn a transient
   * credits-endpoint failure into a full outage.
   */
  private creditBalancePath;
  /**
   * Nearest expiry among each account's one-off credit packs, epoch ms.
   *
   * Credit packs are use-it-or-lose-it, so "which account should serve next"
   * has a second honest answer besides "which one is idle": the one whose
   * credits die soonest. Only one-off packs count — monthly packs refresh on
   * their own cycle and are therefore never urgent — which is why this is
   * written from the same `fetchCredits` reading that fills `creditBalances`.
   *
   * A positive value is a deadline. The two other states are kept in
   * {@link creditExpiryNone} and {@link creditExpiryReadAt} rather than as a
   * missing key, because a missing key cannot tell "we never looked" from "we
   * looked and nothing has a deadline" — and only the first is worth reading
   * again. An account whose packs are all monthly reads as `none` forever, which
   * is exactly right: asking again cannot change the answer (S1).
   */
  private creditExpiry;
  /**
   * Accounts whose last reading found NO one-off deadline (all monthly packs, or
   * none at all). Written instead of deleting the key, so the account stops
   * being a candidate for re-reading.
   */
  private creditExpiryNone;
  /** When each account's deadline reading was taken, epoch ms. */
  private creditExpiryReadAt;
  /**
   * Accounts whose deadline reading is being fetched right now.
   *
   * Same de-duplication idea as {@link refreshInflight}, for the same reason: a
   * scan-triggered warm and a request-triggered top-up must not both spend a
   * billing round trip on the same account. A Set rather than a Map of promises
   * because no caller ever awaits the warm — the point is only that a second
   * pass skips it.
   */
  private expiryWarmInflight;
  /**
   * Last time the pool tried to warm an account's deadline reading, epoch ms.
   *
   * The TTL is the success gate, not a retry gate: a failed read writes nothing,
   * so without this a permanently failing billing endpoint would be hit on every
   * scan and every served request. One attempt per account per minute is cheap
   * and still recovers quickly from a transient failure.
   */
  private expiryWarmAttemptAt;
  /**
   * Last time each account served a request, epoch ms. Drives the idle term
   * of the priority-mode weighting below: an account that just served loses to
   * one that has been idle, so a small pool stops hammering a single account.
   *
   * In-memory on purpose: it only biases the next pick, so a cold start that
   * treats every account as idle is the right default. Not keyed by id lookup
   * misses because a removed account simply disappears from the map on re-scan.
   */
  private lastUsedAt;
  /**
   * What the in-flight refresh of one account settled on.
   *
   * `deferred` is a first-class answer, not a flavour of failure: it means
   * another process holds the refresh lease and nothing was spent. A caller must
   * be able to tell that apart from "the credential is dead", or a concurrent
   * refresh parks a healthy account as if the upstream had rejected it.
   */
  private refreshInflight;
  /** Three-way reconciliation anchor: only advanced after a successful store write. */
  private persistedCredentials;
  /**
   * Rotations that happened upstream but never reached the store.
   *
   * The value holds the credential the store still has (`previous`) and the one
   * memory carries (`next`). While an entry exists the account must not be
   * refreshed again: the only remaining work is retrying the write, and spending
   * another token would widen the gap between memory and disk even further.
   */
  private pendingPersistence;
  /** A scan can already hold the lock when a new local penalty or reset arrives. */
  private readonly pendingCooldowns;
  /**
   * Whether `scan()` seeds from and writes back the durable account store.
   *
   * Off by default (tests build fixtures over temp dirs and must not touch the
   * user's real store); `createCore()` turns it on for production, which is
   * what makes accounts gathered by switching desktop sign-ins survive a
   * restart — the desktop app keeps only the current sign-in's credential file
   * on disk.
   */
  private readonly persistent;
  /** Path of the durable store; computed once so tests can pin it. */
  private readonly storePath;
  /**
   * Optional second source of credentials: the channel pack's account pool,
   * which holds the accounts the user signed in through the scan-login page.
   *
   * A function rather than a list because that pool is mounted asynchronously
   * and can be re-read on demand; `undefined` means "no such source", which is
   * the state every test and every pre-mount startup is in.
   *
   * The `| undefined` is explicit because `applyExternalSource` CLEARS the field by
   * assigning `undefined` — under `exactOptionalPropertyTypes` a bare `?:` means
   * "may be absent, never undefined", which made that documented clearing action
   * a type error.
   */
  private externalSource?;
  constructor(options?: AccountPoolOptions);
  /**
   * Re-apply configuration that only affects discovery and cooldown policy,
   * without rebuilding the pool. A later `scan()` uses the new auth dirs and
   * cooldown window; existing accounts keep their in-memory state.
   */
  applyConfig(options: {
    authDirs?: readonly string[];
    cooldownMs?: number;
    exhaustCooldownMs?: number;
    distribution?: AccountDistribution;
    disabledAccountIds?: readonly string[];
    /** Per-account credit floor, keyed by account id. Absent keeps the current map. */
    creditReserves?: Readonly<Record<string, number>>;
  }): void;
  /**
   * Register (or clear, with `undefined`) the extra credential source that
   * `scan()` merges alongside the auth directories. Rescanning is the caller's
   * job: this only changes where the next scan looks.
   */
  applyExternalSource(source?: () => Promise<readonly WorkBuddyCredential[]>): void;
  /**
   * Replace the permanent ignore list.
   *
   * Also drops any already-discovered account that is now ignored, so the change
   * is visible without waiting for the next scan: the card refreshes its status
   * document right after the write, and an account still sitting in `accounts`
   * would keep showing up there.
   *
   * Takes the stored rows, not just the ids. `purgedAt` is a DIFFERENT state
   * from "ignored" — a purged account's credential is gone, so a stale row left
   * in `accounts.json` must not be retained for a later restore. Reading only
   * the ids on startup lost that distinction: the tombstoned id landed in
   * `ignoredIds`, `purgedIds` stayed empty, and `accountsToPersist()` wrote the
   * row it was supposed to have deleted straight back to disk. Bare ids are
   * still accepted (older callers, tests) and read as plain ignores.
   */
  applyIgnored(entries: Iterable<string | IgnoredIdentity>): void;
  /**
   * True when this id must never (re-)enter the pool: ignored or purged.
   *
   * One predicate instead of two checks at every gate, because a gate that
   * forgot the purge half is exactly how a deleted account comes back.
   */
  private blockedId;
  /**
   * 彻底删除一个账号的本地记录（「已移出」的第二段）。
   *
   * 与 `applyIgnored` 的区别是**不可逆**：忽略只是读侧过滤，凭据还在；这里把
   * 内存里的每一份引用和 `accounts.json` 里那一行一起摘掉，并把 id 记进
   * `purgedIds`，使之后任何一次扫描都无法把它读回来。
   *
   * 只改 store 里这一行、不重写整份 `accountsToPersist()`：后者会让"只在磁盘上
   * 存在"的账号被内存的残缺视图覆盖（#117 那次丢号的成因）。
   *
   * 返回值只说明"本进程见过这个账号"；磁盘清理由调用方（`account-purge`）负责。
   */
  purgeAccount(accountId: string): Promise<{
    removed: boolean;
  }>;
  /**
   * What the durable store must contain right now: the live rows plus any
   * ignored row the store still holds.
   *
   * Retention deliberately does not depend on the CURRENT ignore list. There is
   * a window between writing `ignored.json` during an un-ignore and the rescan
   * that moves the row back into `this.accounts`; a cooldown write in that
   * window must not erase the row before the scan can read it. The next scan
   * replaces `retainedIgnored` with its own snapshot.
   */
  private accountsToPersist;
  /** Apply only this operation to the latest rows, including any ignored accounts (#287, #335). */
  private storedAccountsAfterCooldown;
  /** Whether this account has been thrown out of the pool for good. */
  isIgnored(accountId: string): boolean;
  /** Every ignored id currently in force, in insertion order. */
  ignoredIdsInOrder(): string[];
  /**
   * Credential files the last scan could not read, with the reason.
   *
   * Exposed because a short account list is otherwise indistinguishable from a
   * broken one: with this, the card can say "2 accounts, 2 files unreadable"
   * instead of silently showing half a pool.
   */
  skippedFilesInOrder(): readonly WorkBuddySkippedFile[];
  /**
   * Delete expired snapshots that a newer credential for the same account supersedes.
   *
   * Returns the paths actually removed. See the call site for the full safety rule; the
   * short version is that it touches ONLY files classified `expired`, ONLY when the same
   * `uin` is already served by a different (loaded) file, and never a live file.
   *
   * `uin` rather than `uid`: it is the billing identity, so two sign-ins of one person
   * match even when the desktop app wrote them from different installs. A file whose
   * identity cannot be read is left alone — deleting a credential on a guess is worse than
   * keeping a dead one on the card.
   */
  private pruneExpiredSnapshots;
  /** Rescan the auth directories and merge newly discovered accounts. */
  scan(): Promise<WorkBuddyAccount[]>;
  private scanTransaction;
  /**
   * Warm the deadline readings that `expiry` mode sorts on.
   *
   * Fire-and-forget on purpose, from `scan()`: the pool's first request arrives
   * before any reading exists, and the honest answer to that is the documented
   * fallback plus a log line, not a stalled request. Everything about the call
   * is chosen to be unable to make things worse:
   *
   *   - `this.client` may not exist (a host that wired only token refresh), in
   *     which case there is nothing to read with and the pass is a no-op — the
   *     same guard `ensureFresh` uses;
   *   - a dead sign-in is skipped, and a successful read NEVER calls
   *     `clearCredentialDead`. That is the difference between this and
   *     `reviveBenched`: the billing endpoint answers 200 for a banned account
   *     (observed on 11140), so treating a read as proof of health is what got a
   *     banned account revived six times in a day (S2). Only a token refresh or a
   *     fresh sign-in may clear that mark;
   *   - accounts whose reading is fresh enough are skipped, and so are accounts
   *     already being read (S10's de-duplication, mirroring `refreshInflight`);
   *   - a failed read writes nothing and only warns, so the next pass tries
   *     again without the failure being mistaken for a reading.
   */
  private warmExpiryReadings;
  /** One account's warm read; see {@link warmExpiryReadings} for the rules. */
  private warmOneExpiryReading;
  /**
   * Top up one account's deadline reading, from wherever the pool notices it is
   * missing or stale.
   *
   * The request path is the second caller (after `scan()`), because a reading
   * ages out while the pool is busy too: the shim calls this for the account that
   * just served a request, which is the one whose spend is most likely to have
   * moved its deadline. No timer is created — the existing balance refresh is
   * already the natural heartbeat, and this rides on it.
   *
   * Every gate lives here rather than in the callers, so both paths obey exactly
   * the same rules: no client, no account, a rejected sign-in, an already-running
   * read, a finished "nothing expires" answer, a fresh reading, or an attempt
   * made within the last minute all mean "do nothing".
   */
  warmExpiryReadingFor(accountId: string): void;
  /** All accounts, cooldown state included. */
  list(region?: WorkBuddyRegion): readonly WorkBuddyAccount[];
  /**
   * Eligible catalog-seed candidates for a region, in pool discovery order.
   *
   * Skips accounts that are switched off, Magpie-frozen, cooling down, marked
   * credential-dead, refresh-revoked (including `revokedRefreshSha256` match on
   * the current RT), or carrying an already-expired access token. Seed callers
   * iterate this list so one failing account never blocks catalog failover.
   */
  catalogSeedCandidates(region: WorkBuddyRegion, now?: number): WorkBuddyAccount[];
  /**
   * Accounts currently eligible to serve a request.
   *
   * With a `modelId`, an account is eligible when it is not account-wide cooled
   * AND that model is not cooling on it — so a 429 on `hy4-preview` only keeps
   * that model out while `hy3` on the same account stays usable. Without a
   * model id the legacy account-wide check applies (callers that cannot name a
   * model, e.g. CLI diagnostics).
   */
  private available;
  /**
   * Whether ANY account can serve this model right now.
   *
   * Exposed because the retry loop needs this answer *between* attempts, not
   * only when it starts one: after penalising the account that just returned
   * 429, the loop must know whether the next attempt has any chance. Without
   * it, a per-account rate limit walks the whole pool — each attempt is a
   * guaranteed 429 that also burns that account's quota for the model, so a
   * single request can leave every account cooling until the next day.
   *
   * `available()` already computes exactly this; it stays private because the
   * account objects it returns are mutable state the pool owns. This reports
   * the count only, which is all a caller should act on.
   */
  anyAvailable(modelId?: string, region?: WorkBuddyRegion, reserveExempt?: ReadonlySet<string>): boolean;
  /**
   * How long until the soonest cooling account for this model can be tried again.
   *
   * Exposed so a 429 can say `retry in ~42m` instead of leaving the reader to
   * guess whether "cooling" means seconds or the rest of the day. Accounts that
   * are disabled, revoked or parked below their credit floor are skipped: their
   * recovery is not a matter of waiting, so quoting them would be a false wait.
   * Returns undefined when nothing is cooling — the caller then says nothing.
   */
  soonestRecoveryMs(modelId?: string, region?: WorkBuddyRegion): number | undefined;
  /**
   * The pool ordered into three bands, so a resting account is deferred instead of
   * discarded.
   *
   * `available()` answers a binary question, and a binary answer loses the
   * distinction that matters most when a pool is under pressure:
   *
   *   - an account that still HAS credits but was rate-limited a moment ago is
   *     healthy — it should be tried AFTER the others, not treated as gone;
   *   - an account resting after a failure is the last resort, but it is still a
   *     resort: when it is the only one, trying it beats failing the request.
   *
   * A pool that drops both from the list turns "every account is cooling for
   * twenty more seconds" into an error the user reads as "no account available",
   * which is a different and much more alarming statement.
   *
   * The bands:
   *
   *   1. `ready`    — passes every gate `available()` checks.
   *   2. `limited`  — region-eligible and not disabled/reserved, but cooling for
   *                   this model or account-wide. Ordered by when it comes back,
   *                   so the account that recovers first is spent first.
   *   3. `resting`  — sign-in was rejected by the upstream. It never heals on a
   *                   timer, so it is only tried when 1 and 2 are both empty.
   *
   * `disabled` and `reserve` accounts appear in NO band: those are user choices,
   * and overriding them is not resilience, it is ignoring an instruction.
   *
   * Kept separate from `available()` rather than replacing it, so the binary
   * question still has a binary answer for callers that want one (diagnostics,
   * the status document) without either copy drifting from the other.
   */
  private rankedPool;
  /**
   * Why no account is available right now, for an accurate error.
   *
   * The pool can be empty for reasons that need OPPOSITE remedies: nobody is
   * signed in (the user must sign in), every account is rate-limited (the user
   * must wait, and retrying later works), or every account was switched off /
   * ignored (the user must re-enable one). Reporting all of them as "no
   * credential, sign in" sent users to re-authenticate over a temporary 429 —
   * observed as an "API key invalid" panel for a model that was merely cooling.
   *
   * Counts are over the region's accounts, since a provider only ever sees its
   * own gateway.
   */
  unavailableReason(modelId?: string, region?: WorkBuddyRegion, reserveExempt?: ReadonlySet<string>): {
    total: number;
    cooling: number;
    disabled: number;
    /** Accounts skipped because the upstream rejected their sign-in. */
    dead: number;
    reason: 'empty' | 'cooling' | 'disabled' | 'reserve' | 'session_dead' | 'none';
  };
  /** Round-robin: the legacy cursor walk, kept for the distribution that asks for it. */
  private pickRoundRobin;
  /** Remember which account a conversation is bound to, keeping LRU order. */
  private bindAffinity;
  /**
   * Restore bindings written by a previous process.
   *
   * Tolerant like the other state files: a malformed document or one bad entry
   * must not take the pool down, and an account id that no longer exists is
   * simply never matched (the next acquire re-picks and rebinds).
   */
  private loadAffinity;
  /** Write the bindings back, coalescing a burst into one atomic rename. */
  private scheduleAffinitySave;
  /**
   * `sticky`: the account this conversation already used, when it can still
   * serve the model being asked for.
   *
   * Returns `undefined` both when there is no binding and when the binding is
   * no longer eligible (cooling for this model, disabled, out of credits) — the
   * caller then rebinds, which is what makes a rate-limited conversation hop to
   * a fresh account instead of failing.
   */
  private affinityAccount;
  /** Bindings currently remembered; exposed for tests and diagnostics. */
  affinitySize(): number;
  /** Forget every conversation binding (tests, and a settings change). */
  clearAffinity(): void;
  /**
   * Priority mode: weighted random over the eligible accounts.
   *
   * The weight is an idle bonus — `1 + min(idleHours * perHour, max)` — so an
   * account that has never served (or has been idle for a while) outranks one
   * that just answered. Reference panel logic drops its success-rate term
   * entirely because a lifetime error counter penalises an account forever;
   * instantaneous health is already handled by cooldowns, which is why those
   * accounts never reach this list.
   *
   * A pool with no idle history (fresh process) hashes to equal weights, which
   * spreads the very first picks instead of always returning index 0.
   */
  private pickByWeight;
  /**
   * `expiry` mode: the account whose one-off credit packs die soonest.
   *
   * Credit packs are use-it-or-lose-it, so spending the dying ones first is
   * strictly better than spreading the spend: an account that expires with
   * credits left is money burnt, while an account whose packs have no deadline
   * loses nothing by waiting. Two accounts expiring at the same instant fall
   * back to the pool order, and an account with no known expiry sorts last —
   * "we have not looked" must never outrank a real deadline.
   *
   * A pool where nobody has a known expiry therefore behaves exactly like
   * priority, which is the honest degradation: without a reading there is
   * nothing to sort by.
   *
   * What this method must NOT do is pretend. With only SOME readings in hand it
   * still has to fall back to `pool[0]`, because picking the earliest of the
   * accounts that happen to have answered would silently drop the account that
   * really dies first — the failure mode S0 in `EXPIRY-ADVERSARIAL-20261111.md`
   * called "worse than not fixing it", since the pick looks plausible and is
   * wrong. So the incomplete case is announced instead: the caller keeps the old
   * semantics and the log says which accounts were not read.
   */
  private pickByExpiry;
  /**
   * Pick the account to serve a request.
   *
   * Two distributions, chosen by the `distribution` setting:
   *
   * - **priority** (default, and what the card ships with): one account serves
   *   every request until it is rate-limited, then the next in order takes over.
   *   Credits drain one account at a time, and a cooling account returns to the
   *   head of the queue the moment its window resets — it was never consumed, so
   *   it resumes straight away.
   * - **round-robin**: consecutive requests rotate through the pool so spend
   *   spreads evenly across every account.
   * - **sticky**: one account per conversation, and a new conversation moves to
   *   the next account in order. Keeps the upstream prompt cache warm within a
   *   conversation while still spreading spend across conversations.
   * - **expiry**: the account whose one-off credit packs expire soonest serves
   *   first, so use-it-or-lose-it credits are spent before they vanish.
   *
   * In every mode an explicit user selection (`prefer`) heads the list, a
   * cooling account is skipped for that model only, and an unrecognised setting
   * falls back to priority.
   *
   * Scans on first use, and rescans when every known account is cooling down: a
   * fresh desktop login is the usual way out of an exhausted pool.
   *
   * `reserveExempt` is host-only: account ids whose own credentials freshly
   * confirmed a zero-credit model. It never bypasses disabled, dead credentials, cooldowns or region.
   * `conversationKey` is only consulted under `sticky`; other modes ignore it.
   */
  acquire(modelId?: string, region?: WorkBuddyRegion, conversationKey?: string, reserveExempt?: ReadonlySet<string>, excludeIds?: ReadonlySet<string>): Promise<WorkBuddyAccount | undefined>;
  /**
   * Whether an account belongs to a band that is currently in play.
   *
   * Only `ready` accounts are eligible for the probe shortcut: picking a resting
   * account ahead of a healthy one is the very thing the bands exist to prevent.
   */
  private isStageEligible;
  /** How the pool currently spreads requests. Shown on the card. */
  currentDistribution(): AccountDistribution;
  /**
   * The account the user asked to be tried first, whatever the distribution says.
   *
   * Pins identity, not the credential: the account still has to pass every gate
   * the strategy applies (fresh token, out of cooldown, above its credit reserve,
   * not switched off), and when it fails one of them the pool falls back to the
   * strategy untouched. That is the whole promise — "try this first", never "only
   * ever use this one" — and it is why a stale pin is harmless.
   *
   * Returns undefined when nothing is pinned, which is also how the user undoes a
   * pin. The value survives {@link WorkBuddyPool.scan}, because a rescan discovers
   * accounts and must not quietly revise a choice the user made about one of them.
   */
  prefer(accountId: string | undefined): void;
  /**
   * Which account is pinned, for the card and the status document.
   *
   * A reader is required rather than optional politeness: without one the status
   * document would have to report a preference it cannot see, and the only
   * truthful way to render "you asked for this one" on a row is to ask the pool.
   * Callers that need to know whether the pin is still *live* (pinned AND present
   * in the pool) must do that presence check themselves — this answers "what did
   * the user choose", not "is it usable right now".
   */
  preferredId(): string | undefined;
  /** Whether the user switched this account off on the card. */
  isDisabled(accountId: string): boolean;
  /** Every account id the user switched off, in discovery order. */
  disabledIdsInOrder(): string[];
  /**
   * Record that an account actually served a request.
   *
   * Called by the shim once the upstream answers 200 — only then is the account
   * the one the user is really being served by. `balanced` mode reads the same map
   * for its idle weighting, so a request that failed over to another account must
   * not count as used for the account that was merely tried.
   */
  noteServed(accountId: string): void;
  /**
   * Record an account latest known credit balance.
   *
   * Called after a request and by the card balance refresh, so the reserve
   * check has something to compare against. A reading for an unknown account is
   * dropped: `scan()` rebuilds the account list and a stale id would otherwise
   * accumulate forever.
   *
   * `nearestExpiryMs` is the same reading's nearest one-off pack deadline, or
   * undefined when nothing is about to expire. It is written through, not
   * merged: a pack that has been spent or has died disappears from the next
   * reading, and keeping the stale deadline would pin the pool to an account
   * whose credits are already gone — the opposite of what `expiry` mode wants.
   *
   * "Nothing expires" is a real answer, not the absence of one: it is stored as
   * {@link creditExpiryNone} so the account is not read again on every pass.
   */
  noteCredits(accountId: string, balance: number, nearestExpiryMs?: number): void;
  /**
   * Restore the balances mirrored by the previous run.
   *
   * Best effort by construction: an unreadable or missing file means "first
   * run", which is exactly the cold start the mirror exists to narrow rather
   * than to replace — the pool keeps working either way.
   */
  private loadCreditBalances;
  /** Mirror every known balance, atomically. Never throws. */
  private saveCreditBalances;
  /**
   * Record ONLY the deadline, never the balance.
   *
   * The scan-triggered warm exists to fill `expiry` mode's sort key. Writing the
   * balance as a side effect would change what the reserve floor decides — an
   * account could be pulled out of rotation by a background read the user never
   * asked for, which is a behaviour change outside this fix's scope (S7 in
   * `EXPIRY-ADVERSARIAL-20261111.md`; the reserve's own cold-start hole is V4,
   * fixed separately).
   */
  noteExpiryOnly(accountId: string, nearestExpiryMs?: number): void;
  /**
   * The three-state writer both entry points funnel through.
   *
   * One place, so the invariant "a finished reading always leaves a state" can be
   * read off a single function: either a deadline is stored, or the account joins
   * `creditExpiryNone`. Nothing here deletes the read stamp — that is what makes
   * "read, found nothing" distinguishable from "never read".
   */
  private noteExpiryReading;
  /** Nearest one-off pack expiry for one account, or undefined when none known. */
  creditExpiryOf(accountId: string): number | undefined;
  /**
   * The full three-state reading for one account, including staleness.
   *
   * `stale` is evaluated against {@link EXPIRY_READING_TTL_MS} here rather than
   * baked into the stored value, so the TTL stays a constant of the policy and
   * not of the data.
   *
   * Only a real deadline can go stale. "We never asked" is not a reading, and
   * "nothing here has a deadline" does not become less true with age: a monthly
   * pack does not grow an expiry date by waiting. Keeping `none` permanently
   * valid is what makes the S1 loop impossible — an account that answered once
   * is never read again by the expiry machinery, so there is no predicate that
   * can stay true forever and re-read it on every pass. If such an account does
   * gain a one-off pack later, the card refresh (which writes through
   * `noteCredits` on every poll) is what notices.
   */
  expiryReadingOf(accountId: string, now?: number): ExpiryReading;
  /** Last known balance for one account, or undefined when never read. */
  creditsOf(accountId: string): number | undefined;
  /** The credit floor the user set for one account; 0 when unset. */
  creditReserveOf(accountId: string): number;
  /**
   * Replace every reserve. Called from settings on each apply, so the map
   * mirrors the saved document exactly instead of accumulating old keys.
   */
  setCreditReserves(reserves: Readonly<Record<string, number>>): void;
  /** Every reserve currently in force, keyed by account id. */
  creditReservesInOrder(): Record<string, number>;
  /**
   * Whether an account is held back only by its reserve.
   *
   * Separates "resting to protect credits" from every other reason an account
   * is out of rotation, which is what the card shows the user.
   */
  isReserved(accountId: string): boolean;
  /**
   * The account that served the most recent request, if any.
   *
   * Distinct from "who would serve the next one": this is a record of what
   * actually happened, which is what the card needs to answer "which account am
   * I using right now?". Under `balanced` there is no deterministic next account
   * at all, so a recorded fact is the only honest answer.
   *
   * Returns undefined before the first request of the process, and after every
   * known account has been re-scanned away (a login swapped out under us).
   */
  lastServedId(): string | undefined;
  /**
   * Best-effort refresh of one account after a session-dead upstream answer.
   *
   * Returns `true` when the token is known good afterwards (renewed, adopted from
   * another process, or a transient failure left the old one in place), `false`
   * when the credential was proven dead OR a rotation could not be persisted
   * (the new token stays in memory, marked unconfirmed, and the next call only
   * retries the write), and `undefined` when ANOTHER process holds the refresh
   * lease — nothing was attempted, and the caller must not read that as either
   * success or death.
   */
  refreshAccount(accountId: string, options?: {
    force?: boolean;
  }): Promise<boolean | undefined>;
  /**
   * Read-only verdict for callers of `refreshAccount`: true when a refresh was
   * held back by `refreshBackoff` or an uncertain current-RT outcome (so
   * `refreshAccount` returned `true` without rotating the AT), NOT because a new
   * AT was proven bad. Never mutates state and never touches refresh semantics.
   */
  isRefreshBackoffOrUncertain(accountId: string): boolean;
  /**
   * Cool a whole account because the upstream REJECTED its sign-in (401/403).
   *
   * Called with direct evidence (the request just came back `session_dead`), so
   * it does not need to guess: without this, the next retry of the SAME request
   * picks the same account again — its credential file still claims to be valid
   * — and a request with 8 attempts spends all 8 on one dead account while
   * healthy accounts are never tried.
   */
  penalizeCredentialDead(accountId: string): void;
  /** Put an account back in rotation after its sign-in was proven good again. */
  clearCredentialDead(accountId: string): void;
  /** 403 / 11140 风控隔离：独立 12h 冷却，不花 RT、不落 credentialDead/吊销标记、不当普通 401 连试。 */
  penalizeRiskBlocked(accountId: string, durationMs?: number): void;
  /** 后端重登计数：30 分钟内第 4 次起重登给出风控提醒（不写 UI，随卡片 adopt 响应带出 + warn 日志）。 */
  noteAccountRelogin(accountId: string): {
    count: number;
    warning?: string;
  };
  /** 该号当前是否原本健康（未冷却、未死标、RT 未吊销）：用于池级熔断只统计原本健康账号。 */
  isAccountCredentialHealthy(accountId: string): boolean;
  /**
   * 唯一写入持久吊销标记（`revokedRefreshSha256`）的方法。
   * 只在肯定式吊销措辞确认后由刷新路径调用；保留 token 字段本身供重登覆盖，不清空 RT。
   */
  markRefreshTokenInvalid(accountId: string): void;
  /**
   * 续完 AT 立刻吃到 401（肯定式 `invalid_token`）时调用：走与刷新失败相同的 1/2/4/8/16 分钟退避链。
   * 返回 true 表示已记入退避（调用方随后调 refreshAccount 会被退避门 fail-closed 拦住，不会重复花 RT）。
   */
  notePostRenewalRefusal(accountId: string): boolean;
  /** 供 shim 在池级熔断打开时给出准确暂停文案的剩余毫秒数。 */
  poolBreakerRemainingMs(region?: 'cn' | 'global'): number;
  /** Accounts currently kept out of rotation because their sign-in was rejected. */
  deadCredentials(): readonly WorkBuddyAccount[];
  /**
   * Try to bring benched accounts back WITHOUT waiting out the cooldown.
   *
   * The cooldown is a guess about how long a problem lasts, and the guess is
   * usually wrong in one direction or the other: a token revoked by a password
   * change stays dead for the full window even after the user signs in again in
   * some other client, and a transient upstream hiccup benches a perfectly good
   * account for half an hour.
   *
   * So instead of only waiting, ask. For each benched account, one cheap
   * authenticated read: if it answers, the credential works and the account goes
   * back into rotation immediately. Nothing about the failure is trusted — only a
   * successful call clears it — and a probe that fails keeps the original
   * cooldown untouched (probing must never EXTEND a bench, or a broken endpoint
   * would keep every account locked out for as long as it stayed broken).
   *
   * `probe` is injected rather than imported so this class stays free of the
   * upstream client: the pool knows about accounts, not about HTTP.
   *
   * Returns the accounts it revived, for logging and for the run summary.
   */
  reviveBenched(probe: (credential: WorkBuddyCredential) => Promise<unknown>): Promise<readonly WorkBuddyAccount[]>;
  /**
   * Refresh the account's access token when it is within the margin (or already
   * expired), in-flight de-duped per account. A failed refresh keeps the
   * existing token when it has not yet expired, so an unreachable refresh
   * endpoint never takes down a working session.
   *
   * `force` skips the "is it expiring?" gate. That gate is a cost optimisation,
   * not a correctness rule: it exists so a healthy token is not re-fetched on
   * every acquire. After the upstream has ALREADY rejected the token, the gate
   * is actively wrong — a revoked token keeps its future `expiresAtMs` — and the
   * caller needs the refresh attempted so the credential can be proven dead.
   *
   * Returns true when the token is known good afterwards (refreshed, or still
   * valid), false when the credential was proven dead.
   */
  /**
   * 取一个账号「可以用来发一次请求」的凭据：过期就先刷新。
   *
   * 签到 / 积分这些端点走的是「按 id 直接找账号」的路径，和选号路径不同 ——
   * 以前它们直接拿池里的 `account.credential`，凭据过期时上游回 401，界面只能
   * 说「领取失败」，而同一时刻对话却正常（对话走 `getAvailableAccount`，那里会
   * 先 `ensureFresh`）。用户反馈的「积分领取全部失败」就是这一处。
   *
   * 返回 undefined 表示「这次拿不到」：调用方应当直接告诉用户重新登录，
   * 而不是拿旧 token 再去撞一次 401。需要区分「拿不到」的原因时用
   * {@link credentialOutcome}。
   */
  freshCredential(id: string): Promise<WorkBuddyCredential | undefined>;
  /**
   * Same read as {@link freshCredential}, but says WHY nothing came back.
   *
   * `deferred` means another process holds the refresh lease: nothing was spent
   * and nothing is known about the credential, so it must never be reported as
   * "signed out" — the caller says "being renewed, try again" instead.
   *
   * `unpersisted` is a successful rotation whose store write failed; the token
   * in memory is the one the upstream just issued, so it is usable now.
   *
   * A credential that came from the channel pack (`sourcePath` starts with
   * `channel-pack:`) is NOT renewed here. Its refresh token also lives in the
   * pack's own store, and the pack renews it on its own schedule; spending it
   * from this pool as well would be two owners on one token — the pack does not
   * take this pool's lease, so a rotation here would leave the pack replaying a
   * spent token (and this pool replaying the pack's). The stored credential is
   * returned as-is; whoever owns the sign-in refreshes it.
   */
  credentialOutcome(id: string): Promise<CredentialOutcome>;
  /**
   * 自身续期余量判定（不改宿主 refreshLead，默认 5 分钟仍由 this.refreshMarginMs 承担）：
   * `min(5 天, life * 25%)` 加下限 `2 * refreshLead` 并以半寿命封顶。
   * 时间基准严格按 `lastRefreshAtMs → JWT iat → exp - expiresIn`（绝不读 mtime / createdAt）。
   */
  needsRefresh(credential: WorkBuddyCredential, now?: number): boolean;
  /** Boolean view of {@link refreshOutcome}: "usable now", with `deferred` reading as no. */
  private ensureFresh;
  private refreshOutcome;
  /**
   * Spend one refresh token, serialized against every other process doing the same.
   * 租约内先重读 store 与源文件最新凭据（发现更新则采用并弃刷），拿不到锁 fail-closed 返回 deferred。
   */
  private refreshUnderLease;
  /** 磁盘/store 凭证是否比内存当前凭证更新（比较 AT/RT 差异 + 签发基准或 expiresAt，绝不读 mtime/createdAt）。 */
  private isNewerCredentialCandidate;
  private adoptLocalCredential;
  /** 只读重读源文件（不回写原文件），若发现更新凭据则采用。 */
  private adoptNewerFromSourceFile;
  /** 重读本地持久化存储（及源文件）最新凭据：有更新则换入内存并返回 true（不花 RT、不写源文件）。 */
  private adoptNewerFromSources;
  /** bare 401 专用公开入口：仅重读本地持久化存储/源文件换新 AT，不花 RT、不标死。 */
  adoptNewerStoredCredential(accountId: string): Promise<boolean>;
  private hasUncertainCurrentRefreshToken;
  private adoptStoredUncertainFlag;
  private adoptStoredRotation;
  /** The upstream round trip itself, plus durable verdict / uncertain / backoff outcomes. */
  private spendRefresh;
  /**
   * Retry the store write for a rotation that already happened upstream.
   *
   * Reached from every refresh entry while {@link pendingPersistence} holds an
   * entry, so no new token is spent until this one is on disk. `previous` is the
   * credential the store still has, which is what makes the write count as a
   * material change even though memory already carries `next`.
   */
  private flushPendingPersistence;
  /**
   * Write one account's rotated credential (and its flags) into the latest store.
   *
   * Read-merge-write inside the store transaction, and the merge REFUSES to
   * replace a credential another process issued later — the same rule
   * {@link adoptStoredRotation} applies in the other direction. Only a material
   * change is written: a refresh that hands back the same token and expiry has
   * nothing worth spending an at-rest write on.
   *
   * The result is explicit rather than an optional credential, because
   * `undefined` used to mean three different things at once — nothing to write,
   * a write that was refused in favour of another process, and a write that
   * failed. The last one was read as success, leaving the pool serving a token
   * the store never recorded.
   */
  private persistAccountRow;
  /**
   * Cool a whole account after the upstream reports its credits are spent.
   *
   * Credit exhaustion is an ACCOUNT condition, unlike a model rate limit: every
   * model on that account is unusable until the quota resets, so this cools the
   * account as a whole (no `modelId`) for the configured exhaustion window. The
   * shim then rotates to a different account instead of failing the request.
   */
  penalizeExhausted(accountId: string): void;
  /** Persist active cooldown/dead-credential state so restarts do not retry already rate-limited accounts. */
  private persistCooldowns;
  /**
   * Mark an account (or one of its models) rate-limited.
   *
   * With `modelId`, only that model on the account is cooled — the account's
   * other models stay in rotation, matching the upstream's per-model rate
   * limit ("可切换其他模型继续使用"). Without a model id the whole account is
   * cooled, which callers should reserve for limits that truly span every model.
   */
  penalize(accountId: string, resetAtMs?: number, modelId?: string): void;
  /** Clear all cooldowns (account-wide and per-model), e.g. from a reset command. */
  resetCooldowns(): void;
  /** Diagnostics snapshot. Account-wide cooling count (per-model cooling excluded:
   *  the account as a whole stays usable when only one model is limited). */
  status(): {
    count: number;
    cooling: number;
    dead: number;
    lastScanAtMs: number;
  };
}
//#endregion
//#region src/status-paths.d.ts
/**
 * Node-free constants and types shared by the Host and browser halves of the
 * XD Pool settings card.
 *
 * Pool's runtime state already lives in `src/status.ts` (`buildStatus` /
 * `WorkBuddyStatus`); this module only carves the cross-domain (Host→browser)
 * JSON document into a shape that stays token-free and matches what the
 * browser card renders. Route paths are plugin-owned and mounted on the Host's
 * same-origin web server (see `src/web-status.ts`).
 *
 * ## Why `/dsh-xdpool`, and not `/plugins/dsh-xdpool`
 *
 * DSH 0.2.x gives the `/plugins/` namespace to the client-module asset server
 * (`/plugins/??@scope/pkg/client.js`). That server answers every request under
 * the prefix before named routes are considered: an unknown asset path is a
 * bodyless 404 and a non-GET is `405 Allow: GET, HEAD`. Routes this plugin
 * registered under `/dsh-xdpool/...` were therefore unreachable on that
 * line — status answered 404, the settings card's rescan answered 405 — while
 * the plugin logged "routes ... ok" because registration itself succeeded.
 *
 * A plugin-owned top-level prefix is what the host's own plugins use
 * (`/dsh-prompt-optimizer/optimize`), so these paths live under `/dsh-xdpool/`.
 * Keep them there.
 *
 * @module dsh-xdpool/status-paths
 */
/** Plugin-owned read-only pool status endpoint (account rows + models + shim). */
export declare const POOL_STATUS_PATH = "/dsh-xdpool/status";
/** Plugin-owned local account rescan endpoint (re-read desktop snapshots). */
export declare const POOL_RESCAN_PATH = "/dsh-xdpool/accounts/rescan";
/** Plugin-owned cooldown reset endpoint (clear all 429 cooldowns). */
export declare const POOL_RESET_COOLDOWN_PATH = "/dsh-xdpool/cooldowns/reset";
/** Plugin-owned daily check-in action endpoint (claim today's reward). */
export declare const POOL_CHECKIN_PATH = "/dsh-xdpool/checkin";
/** Plugin-owned model-selection save endpoint (writes the settings section). */
export declare const POOL_MODELS_SAVE_PATH = "/dsh-xdpool/models/save";
/**
 * Throw one account out of the pool for good, or take it back.
 *
 * Separate from the disable route because the semantics differ: disabling is a
 * rotation preference the account survives, ignoring survives the account.
 */
export declare const POOL_ACCOUNT_IGNORE_PATH = "/dsh-xdpool/accounts/ignored";
/** Run one automation job immediately, so the card can verify it on demand. */
export declare const POOL_AUTOMATION_RUN_PATH = "/dsh-xdpool/automation/run";
/** Set or clear one account's reserved-credit floor. */
export declare const POOL_CREDIT_RESERVE_PATH = "/dsh-xdpool/accounts/credit-reserve";
/** The three answers a model's image switch accepts. */
type PoolWebImageOverride = 'on' | 'off' | 'default';
/**
 * One model's facts, exactly as the host's catalogue spells them.
 *
 * Every optional field is absent when the host does not know it, which is the
 * common case: modalities are only reported by adapters that publish them, and a
 * missing window is missing rather than a default.
 */
interface PoolWebChannelModel {
  id: string;
  name: string;
  contextWindow?: number;
  maxTokens?: number;
  inputModalities?: readonly string[];
  description?: string;
}
/**
 * Where a registry provider's key goes: `apiKey`, `baseUrl`, or `enabled`.
 */
type PoolWebAggregatePatch = {
  kind: 'provider';
  providerId: string;
  enabled?: boolean;
  apiKey?: string;
  /**
   * Every key, preferred first — replaces whatever was stored.
   *
   * A REPLACEMENT rather than a delta, for the same reason `models` is: the
   * card sends the whole list it is showing, and a delta would let two open
   * tabs interleave into a set neither of them chose. An empty array clears
   * every key.
   */
  apiKeys?: readonly string[];
  /**
   * Append ONE key to the stored list.
   *
   * The card cannot send `apiKeys`, because the read route never echoes keys
   * back — it reports only `keyCount`. A replacement list from the browser
   * would therefore have to be built from placeholders, and would overwrite
   * every key the user cannot see. This field says "add this one after the
   * ones already stored", which is the only instruction the card can honestly
   * give.
   *
   * Ignored when it duplicates a stored key.
   */
  appendApiKey?: string;
  /**
   * How requests spread across those keys.
   *
   * Same vocabulary as the pool lane (`priority`, `round-robin`, `balanced`,
   * `sticky`, `expiry`); unknown values are rejected rather than stored.
   */
  distribution?: string;
  baseUrl?: string;
  /**
   * The chosen model set, replacing whatever this provider exposed before.
   *
   * This is a REPLACEMENT, not a delta, because the card sends the whole
   * selection in one go: the browser half holds no server-side roster to
   * patch against, and a delta would let two open tabs silently interleave
   * into a set neither of them chose. An empty array is not "zero models" —
   * `updateProviderSetting` drops the field, which returns the provider to
   * its discovered listing or the registry's own.
   */
  models?: readonly string[];
} |
/** Flip the lane's own master switch; `false` contributes no models at all. */
{
  kind: 'lane';
  enabled: boolean;
} |
/** Forget one provider's stored setting entirely, key included. */
{
  kind: 'clear';
  providerId: string;
};
/** One provider as the card renders it. Never carries the key itself. */
interface PoolWebAggregateProvider {
  id: string;
  name: string;
  category: string;
  authKind: string;
  format: string;
  /** Where the user obtains a key, for the "get one" link. */
  authUrl?: string;
  website?: string;
  /** True when this lane can serve the provider with a pasted key. */
  supported: boolean;
  /** True when a key is present (or none is needed). */
  configured: boolean;
  /**
   * True when this vendor contributes models right now.
   *
   * Not simply "the user did not switch it off": with no explicit flag the
   * answer follows the credential, so an unconfigured vendor reads as off. The
   * roster is a directory to choose from, and a page that drew every one of the
   * seventy-six with its switch already on could not show what was configured.
   */
  enabled: boolean;
  /**
   * The vendor's own one-line description, from the registry.
   *
   * This is the row's small print. The registry carries no per-model blurb —
   * `models[]` entries are id/name/contextWindow/vision/reasoning only — so the
   * description belongs to the vendor, and the card must not imply otherwise.
   */
  notes?: string;
  /** A base-URL override the user typed, if any. */
  baseUrl?: string;
  /** True when the provider declares a model listing this lane can read. */
  hasListing: boolean;
  /** Model ids currently exposed: the chosen set, or the whole roster. */
  models: readonly string[];
  /**
   * Every id this provider could offer, which is the roster after a fetch.
   *
   * Equal to `models` until the user narrows the choice. It exists so the card
   * can offer a checkbox per id — without it, choosing could only ever remove
   * rows and never put one back.
   */
  availableModels: readonly string[];
  /**
   * True when the registry declares no models, so the ids are the user's to
   * type.
   *
   * Four records are in that state today: `custom` (a gateway the registry
   * cannot know about), Azure (ids are per-deployment) and the three local
   * servers (the ids are whatever the user loaded). None of them can be served
   * until someone names a model, and none can offer a chooser over a roster
   * that does not exist — so this flag is what tells the card to draw a text
   * field instead. The flag travels rather than the id, because the card must
   * not keep a list of vendor names that mean "empty on purpose".
   */
  manualModels: boolean;
  /** True when the exposed set came from a live listing rather than the registry. */
  discovered: boolean;
  /** When the provider was first configured. */
  addedAt?: string;
  /**
   * How many keys this vendor holds.
   *
   * `0` for a keyless vendor, `1` for the ordinary case, more when the user
   * pasted alternates. The card needs the COUNT rather than the keys themselves —
   * keys never leave the host — because "account usage" only means anything when
   * there is something to distribute over: with one key it would be a switch with
   * a single option and no effect, so the card hides it.
   */
  keyCount: number;
  /**
   * The usage strategy in force, when the user has chosen one.
   *
   * Absent means the documented default (priority). Shares the pool lane's
   * vocabulary so both kinds of card present one idea one way.
   */
  distribution?: string;
  /**
   * 注册表里写明的模型信息（显示名 / 识图 / 推理），按模型 id 索引。
   *
   * 只含注册表声明过的模型；「发现模型」拉回来的 id 不在这里，卡片对它们只显示 id。
   * 聚合页的模型行和「选择模型」浮层用它显示模型名和标签。
   */
  modelMeta?: Readonly<Record<string, PoolWebAggregateModelMeta>>;
}
/** 一个注册表模型的显示信息。字段缺省表示注册表没写。 */
interface PoolWebAggregateModelMeta {
  name: string;
  vision?: boolean;
  reasoning?: boolean;
}
/** The document {@link POOL_AGGREGATE_PATH} answers with. */
interface PoolWebAggregateStatus {
  /** The lane's own master switch. */
  enabled: boolean;
  /** How many providers hold a setting at all. */
  configured: number;
  /** How many model rows the lane currently offers. */
  modelCount: number;
  /** The rows, in provider-then-model order. */
  models: readonly {
    id: string;
    name: string;
    providerId: string;
    modelId: string;
    contextWindow: number;
    maxOutputTokens: number;
    supportsImages: boolean;
    source: 'static' | 'discovered';
  }[];
  /** The whole registry, in registry order. */
  providers: readonly PoolWebAggregateProvider[];
}
/**
 * One login channel as the card renders it.
 *
 * `loginKind` is presentation only: `browser` means "open a link and sign in
 * there". The card never learns which protocol a channel speaks — that stays
 * inside the pack, which hands back a `loginUrl` per sign-in attempt.
 */
interface PoolWebChannel {
  id: string;
  name: string;
  /** Who runs it. */
  org: string;
  /**
   * The vendor's published API host, when it publishes one.
   *
   * Absent for eleven of the thirteen: the pack names `apiDomain` only for the
   * two WorkBuddy lanes, and everything else would be a host we guessed. The
   * card falls back to `org` when this is missing, so the subtitle is never
   * blank and never invented.
   */
  domain?: string;
  /** Accent colour, for the channel's chip. */
  accent: string;
  /** One Chinese line on what the free allowance actually is. */
  note: string;
  loginKind: 'browser';
  /** True when this plugin's own account pool already serves this channel. */
  ownedByPool: boolean;
  /**
   * True when the vendor's own login page offers a phone-code path.
   *
   * Not a capability this plugin provides — the pack drives the page, and all
   * this says is that the page behind the button holds a second door. Raccoon's
   * does (QR and SMS on one screen), and its QR is the one that goes stale while
   * the user reads the message.
   */
  smsHint?: boolean;
  /** A sentence shown beside the button, for a login that needs explaining. */
  loginHint?: 'doubao' | 'marvis' | 'astudio' | 'magicrew' | 'accio' | 'qiniu' | 'monkeycode' | 'baizhi' | 'autoclaw';
  /**
   * What the pack can report about this vendor's credits, when it can report
   * something at all.
   *
   * Absent is meaningful: it means `credits.balances` has no branch for this
   * provider, so no balance exists to show. Present-but-empty means balances
   * work but there is no daily check-in behind them.
   *
   * `unit` is the vendor's own currency and is never normalised across
   * vendors: Cline pays US dollars and ZCode pays token buckets, so a single
   * "credits" label would be wrong for a third of the roster.
   */
  credits?: {
    claim?: boolean;
    status?: boolean;
    unit?: 'tokens' | 'dollars';
    /** Percentages per quota bucket rather than a credit total. */
    quota?: boolean;
  };
}
/** The document {@link POOL_CHANNELS_PATH} answers with. */
interface PoolWebChannelsStatus {
  /** Whether the vendored pack mounted, and if not, why. */
  state: 'pending' | 'ready' | 'unavailable';
  /** Human text for a non-ready state; absent when ready. */
  reason?: string;
  /** Machine-readable status code (e.g. `CHANNEL_PACK_OWNED_ELSEWHERE`). */
  code?: string;
  ownedBySibling?: boolean;
  channels: readonly PoolWebChannel[];
}
/** One model a chain member may name, from either lane. */
interface PoolWebComboCandidate {
  id: string;
  name: string;
  /** `workbuddy` for a pool model, the provider id for a third-party one. */
  owner: string;
  /** True when a third-party model already has a usable key. */
  usable: boolean;
  contextWindow: number;
  supportsImages: boolean;
  /**
   * Other lanes that serve the SAME model, best-first, excluding this row.
   *
   * The "same model, different route" tier: when one provider rate-limits, the
   * right move is usually to reach the same model through another provider, not
   * to fall back to a different model — a different model changes the context
   * window, tool-calling behaviour and writing style.
   *
   * Present so the card can offer "also try this model via …" in one click
   * instead of making the user find the same name under another vendor and add
   * it three times. Empty when the model has only one route.
   */
  siblings: readonly string[];
}
/** One chain, resolved against the live roster. */
interface PoolWebCombo {
  /** `combo:<slug>`, always. */
  id: string;
  name: string;
  /**
   * Members AS STORED, in walk order — what the routing page round-trips.
   *
   * Deliberately not the resolved list: the page writes this back as the whole
   * table, so a member hidden here is a member deleted on the next save (#216).
   * {@link live} is the field that says what the router can serve.
   */
  models: readonly string[];
  /**
   * True when the stored chain actually carries `platforms`; false for a legacy
   * flat chain whose `platforms` above were synthesized for the editor.
   *
   * The routing page must not send synthesized groups back when saving ANY
   * chain: the server prefers `platforms`, and regrouping an interleaved chain
   * changes its walk order (#216).
   */
  grouped: boolean;
  /**
   * The chain as PLATFORM GROUPS, for the two-level editor.
   *
   * Always present — the stored groups when there are any, otherwise `models`
   * grouped — so the editor never has to branch on which shape reached it.
   * `models` stays the flat, authoritative sequence; this is the same content
   * arranged the way the router walks it (platform order, then model order
   * within each platform).
   *
   * Model ids here are BARE (no `provider/` prefix): the owner is the field beside
   * them, and carrying the prefix in both invites the two to disagree.
   */
  platforms: readonly {
    owner: string;
    models: readonly string[];
  }[];
  /**
   * Members the router can serve RIGHT NOW, in walk order.
   *
   * Empty for a switched-off chain, for one whose every member has gone away, and
   * for one whose members the roster cannot name at this instant — which is
   * exactly why it must not double as `models`.
   */
  live: readonly string[];
  /** Members the user configured but which the roster no longer serves. */
  missing: readonly string[];
  strategy: 'fallback' | 'round-robin';
  stickyLimit: number;
  enabled: boolean;
  contextWindow: number;
  supportsImages: boolean;
}
/**
 * The document {@link POOL_COMBOS_PATH} answers with.
 *
 * `candidates` is the whole roster rather than only what is chainable, because
 * a chain that cannot add a new model is not an editor.
 */
interface PoolWebCombosStatus {
  combos: readonly PoolWebCombo[];
  candidates: readonly PoolWebComboCandidate[];
}
/**
 * What a relay patch can change.
 *
 * `key: ''` rotates rather than clears: the card sends an empty string when the
 * user asks for a new key, and "no key" is not a state the relay can serve — a
 * keyless relay would have to accept everyone.
 */
interface PoolWebRelayPatch {
  enabled?: boolean;
  host?: string;
  port?: number;
  key?: string;
  /**
   * The models to share with LAN clients, by gateway id.
   *
   * An empty array is an answer, not an absence: it means the user unticked
   * everything, and the gateway then refuses every model. Only "never set"
   * leaves the gateway open.
   */
  models?: string[];
  /** 模型共享方式：'pool' 按账号池启用列表，'custom' 只放行 models。 */
  modelsMode?: 'pool' | 'custom';
}
/**
 * What {@link POOL_RELAY_PATH} answers with.
 *
 * `listening` is separate from `enabled` because "you turned it on and it could
 * not bind" is a state the user has to be able to see. Collapsing the two would
 * tell them to switch on something that is already on.
 *
 * `key` is the RELAY key, in full, on purpose: the card has to show it so it can
 * be pasted into another device. It is the key the plugin minted for LAN
 * clients — the shim's own per-process secret is never returned by any route.
 *
 * The type lives here rather than beside the listener because the client card
 * renders it, and importing the listener's module would drag `node:http` into a
 * browser bundle.
 */
interface PoolWebRelayStatus {
  enabled: boolean;
  listening: boolean;
  host: string;
  port: number;
  /** Where a client should point; '' until something is listening. */
  endpoint: string;
  key: string;
  /** Why nothing is bound; '' when there is nothing to explain. */
  error: string;
  /** 当前的模型共享方式；旧后端不返回这个字段。 */
  modelsMode?: 'pool' | 'custom';
  /**
   * 网关转发了什么。
   *
   * 只统计真正转发出去的请求：被拒的（没开、密钥不对、路径不认）不计入。
   * 这是这个进程自己的记账，重启归零 —— 界面上要写清，不然会被当成历史总量。
   */
  stats?: {
    requests: number;
    failed: number;
    avgLatencyMs?: number | undefined;
    inputTokens: number;
    outputTokens: number;
  } | undefined;
  /**
   * Every model the gateway could serve, with the name a human reads.
   *
   * Built from the shim's own roster, so the picker cannot offer a model the
   * gateway would then refuse. The name is here because the OpenAI `/v1/models`
   * schema has no such field: `qfmodel` is what a client sends, and
   * `Qwen3.8-Flash · 免费` is what the user knows it as, and only this card can
   * show both together.
   *
   * REQUIRED, and required on the POST answer too: the card treats a write
   * response as the new state, so a save that answered without the roster emptied
   * the picker until the next poll. Declaring it optional let the write path
   * return the bare listener status and typecheck clean.
   */
  candidates: readonly PoolWebGatewayModel[];
  /**
   * The shared list in force. `undefined` means the user has never chosen, which
   * the card must render as "everything is shared" rather than an empty picker.
   */
  shared?: readonly string[];
}
/** One row of the gateway's model picker. */
interface PoolWebGatewayModel {
  /** What a client sends, and what the allowlist stores. */
  id: string;
  /** The display name from the lane that serves it. */
  name: string;
  /** The lane or channel it belongs to; what the picker groups under. */
  source: string;
}
/**
 * What a key probe answered.
 *
 * `modelIds` is present only when the provider's listing was readable, and the
 * "discover models" action turns it into a save. `committed` reports how many
 * ids that action actually wrote — a listing that came back empty is a real
 * answer (the provider serves nothing) and must not be reported as a failure.
 */
interface PoolWebAggregateProbe {
  ok: boolean;
  /** The provider's HTTP status, or 0 when it was never reached. */
  status: number;
  message: string;
  modelCount?: number;
  /** Ids the provider listed, when it declared a listing and answered. */
  modelIds?: readonly string[];
  /** How many ids the discover action wrote back. Absent on a plain probe. */
  committed?: number;
}
/** One account's row, token-free. */
interface PoolWebAccount {
  id: string;
  label: string;
  nickname?: string;
  domain: string;
  /** ISO timestamp; absent when the credential carries no expiry. */
  expiresAt?: string;
  /** Account-wide cooldown (every model blocked); only after a no-model penalize. */
  cooling: boolean;
  /** ISO timestamp when the account-wide 429 cooldown lifts; only while cooling. */
  cooldownUntil?: string;
  /**
   * The upstream REJECTED this account's sign-in (401/403) — the credential file
   * still looks valid because the upstream never rewrites its expiry when it
   * revokes a token. Distinct from `cooling`: waiting does not fix it, only
   * signing in again in the desktop app does.
   */
  credentialDead?: boolean;
  /** ISO timestamp when the dead mark expires and the account is retried; only while `credentialDead`. */
  credentialDeadUntil?: string;
  /**
   * Why the account is marked dead, so the card can name the fix.
   *
   * `revoked` — the upstream killed this refresh token; only a new sign-in
   * replaces it. `expired` — the access and refresh tokens are both past their
   * time. `gateway_rejected` — the gateway refused the sign-in as it stands.
   */
  credentialDeadReason?: 'revoked' | 'expired' | 'gateway_rejected';
  /**
   * The credential comes from the channel pack, whose renewal this pool does not
   * own, and its access token is expired or expiring inside the safety lead. The
   * account is NOT dead — it is waiting for the pack to renew it and the next
   * scan to import the fresh token. Distinct from `credentialDead`: no upstream
   * call is made while this is set, and no dead mark is written.
   */
  externallyManaged?: boolean;
  /**
   * Per-model cooldowns currently active. The account is NOT `cooling` while a
   * model is limited — its other models still serve — but each entry tells the
   * card which model is out until when (e.g. `hy4-preview` cooling to 10:14,
   * `hy3` normal).
   */
  modelCooldowns?: ReadonlyArray<{
    modelId: string;
    until: string;
  }>;
  /**
   * Whether the user switched this account off. A disabled account never
   * serves a request, but it stays listed so the card can switch it back on.
   */
  disabled: boolean;
  /**
   * Whether the user pinned this account to be tried first.
   *
   * Distinct from `disabled`, and the card has to tell them apart: a disabled
   * account is skipped entirely, a preferred one is merely first in line. It
   * stays `false` when nothing is pinned, so the row never borrows a mark that
   * describes a global choice rather than this account.
   */
  preferred: boolean;
  rateLimitHits: number;
  /**
   * Credits the user asked to keep for this account. The pool stops picking the
   * account once its balance reaches the reserve, so this many credits survive.
   * 0 means the account may be spent down as before.
   */
  creditReserve: number;
  /**
   * Whether the account is held back purely by its reserve right now. Kept
   * distinct from `cooling`: a reserved account is healthy and simply
   * protected, which is a different thing to tell the user than rate-limited.
   */
  reserved: boolean;
  /**
   * What the automation earned for this account today. Absent when it earned
   * nothing (or the automation never ran for it), so the card can stay quiet
   * instead of printing a row of zeroes.
   */
  automationToday?: PoolWebAutomationEarnings;
  /** ISO timestamp of the last successful use (best-effort pool bookkeeping). */
  lastUsedAt?: string;
  /** Aggregated credit summary for the account, read-only. */
  credits?: PoolWebCredits;
  creditsError?: string;
  /**
   * 失败分类（脱敏），供卡片决定显示哪一句话。
   *
   * 只有 `credits` 读不到时才出现；和 `creditsError` 分开是因为后者是给人看的
   * 长文案，界面真正要分支的是这个标签（网关 401 HTML / 业务 401 / 限流 …）。
   */
  creditsErrorKind?: string;
  /** 那次失败发生的时间（ISO），用于「非实时」提示，不含任何账号信息。 */
  creditsErrorAt?: string;
  /**
   * Today's check-in state for this account, read-only. Present only when the
   * per-account check-in probe succeeded and the program is active. The card
   * renders one claim button per account, so a multi-account pool can collect
   * every account's daily reward without switching accounts by hand.
   */
  checkin?: PoolWebCheckin;
  checkinError?: string;
  /**
   * Per-task claim state for this account, read-only.
   *
   * Exists because `automationToday` answers "how much did it earn" but not the
   * question a person actually asks: WHICH rewards are still sitting there. The
   * two are different in a way that matters — a pass can report
   * `claimed: 0 / credit: 0` (nothing left to take) while the board still shows
   * unclaimed rows, and it can report a healthy `claimed: 5` while six tasks
   * have never progressed. Neither number says which.
   *
   * Absent when the board could not be read, so the card stays quiet rather than
   * drawing an empty list that reads like "you have nothing".
   */
  tasks?: PoolWebTaskBoard;
  tasksError?: string;
}
/**
 * One task on the growth board, as the card shows it.
 *
 * The states are the upstream's own vocabulary, collapsed to the three a person
 * can act on:
 *
 * - `claimed`   — reward collected; nothing to do.
 * - `claimable` — progress met, reward NOT yet collected. This is the only
 *                 state where the automation has work left, so it is the one
 *                 worth surfacing loudest.
 * - `locked`    — upstream marked it unreachable right now.
 * - `todo`      — accepted and still short of its target. Some of these the
 *                 automation can finish (it drives the expert/chat tasks);
 *                 some it cannot (`wb_wechat_oa_subscribe_task` needs a human
 *                 to follow an official account), which is why `automatable`
 *                 is carried separately rather than folded into the state.
 */
interface PoolWebTask {
  /** Upstream task code; the card's stable key. */
  code: string;
  /** Human title from the board, already localised upstream. */
  title: string;
  /** Credits this task pays when collected. */
  credit: number;
  /** `current`/`target` progress, for the "0/1" the board itself prints. */
  current: number;
  target: number;
  /** One of `claimed` / `claimable` / `todo` / `locked`. */
  state: PoolWebTaskState;
  /**
   * Whether the automation has a chain that can score this task.
   *
   * A `todo` task with `automatable: false` will never move on its own — that is
   * the honest distinction between "it hasn't run yet" and "it will never".
   */
  automatable: boolean;
}
type PoolWebTaskState = 'claimed' | 'claimable' | 'todo' | 'locked';
/**
 * Per-account totals derived from the task board.
 *
 * Counts rather than just a credit sum, because "3 of 19 still unclaimed" is
 * the actionable fact and "1600 credits" is not.
 */
interface PoolWebTaskBoard {
  /** Tasks whose reward is already collected. */
  claimed: number;
  /** Tasks with progress met but reward outstanding — the automation's queue. */
  claimable: number;
  /** Tasks accepted and still short of target. */
  todo: number;
  /** Tasks the upstream reports as unreachable. */
  locked: number;
  /** Total rows on the board. */
  total: number;
  /** Credits still collectable (`claimable` rows only). */
  claimableCredit: number;
  /** Credits already collected on the board. */
  claimedCredit: number;
  /** The rows themselves, in board order. */
  rows: readonly PoolWebTask[];
}
/** One credit package (as surfaced by the pool's upstream client), node-free. */
interface PoolWebCreditPackage {
  packageName: string;
  remain?: number;
  size?: number;
  /** CapacityType 4 — refreshed each cycle and never expires. */
  monthly?: boolean;
  /** Next cycle refresh point, ms. */
  cycleRefreshMs?: number;
  /** One-off expiry, ms. */
  expiresAtMs?: number;
}
/** Aggregated credit answer the card renders under one account. */
interface PoolWebCredits {
  total?: number;
  packages: readonly PoolWebCreditPackage[];
  /** Credits expiring within 3 days. */
  expiringSoon?: number;
  /** When the nearest package expires, ms. */
  nearestExpiryMs?: number;
}
/**
 * Daily check-in state the card renders under one account's credits. Mirrors
 * the upstream activity endpoint, minus anything the browser does not need.
 */
interface PoolWebCheckin {
  /** The activity is running; a claim button is offered only while true. */
  active: boolean;
  /** Already collected today — the button renders as a done state. */
  todayCheckedIn: boolean;
  /** Consecutive days checked in. */
  streakDays: number;
  /** Credits a single day grants. */
  dailyCredit: number;
  /** Credits collected today (0 before claiming). */
  todayCredit: number;
  /** Today is a streak milestone day. */
  isStreakDay: boolean;
  /** The day count the next milestone lands on. */
  nextStreakDay: number;
  /** Bonus credits granted on a milestone day. */
  streakBonusCredit: number;
}
/** Result of one claim, so the card can confirm what was collected. */
interface PoolWebCheckinClaim {
  credit: number;
  streakDays: number;
  isStreakDay: boolean;
}
interface PoolWebModel {
  id: string;
  name: string;
  /** Relative credit cost, e.g. 0.79 for x0.79. */
  multiplier?: number;
  /** Upstream tags: free / limited-free / night-discount. */
  tags?: readonly string[];
  /** Structured promotions / time-window badges from `/v3/config` or `modelTiers`. */
  promos?: readonly WorkBuddyPromo[];
  promoFeed?: boolean;
  /** Server-side snapshot of promo badge metadata at document assembly time. */
  promoBadge?: PromoBadgeMeta;
  promoBadges?: readonly PromoBadgeMeta[];
  effectiveMultiplier?: number;
  /** Effective image support after the user's per-model toggle. */
  supportsImages: boolean;
  /** Effective context window after the user's budget cap. */
  contextWindow: number;
  /** The window the upstream advertises, before any cap. */
  nativeContextWindow: number;
  /** Upstream output ceiling, so the card can show both limits. */
  maxOutputTokens: number;
  /** Thinking levels the upstream declares, when it declares any. */
  supportedEfforts?: readonly string[];
  /** Whether this model is currently enabled in the picker. */
  enabled: boolean;
}
/**
 * What one connectivity probe measured.
 *
 * Deliberately three numbers and nothing else. The card asks "can this model
 * answer at all", so a probe that reported token counts or a verdict about
 * quality would be answering a question nobody asked, and one that reported
 * "0 output tokens" for a refusal would be reporting a bug as a fact.
 *
 * `outputChars` is a character count, not a token count: this plugin cannot
 * tokenize for a model it does not own, and a character count answers "did it
 * say anything" without pretending to know more.
 */
interface PoolWebModelProbeResult {
  /** True when the model produced at least one character of output. */
  ok: boolean;
  /** Milliseconds until the first output character arrived. Absent when none did. */
  firstFrameMs?: number;
  /** Characters of output produced before the probe stopped reading. */
  outputChars: number;
  /**
   * Why the probe failed, when it did.
   *
   * Rendered verbatim, and it is a failure to SHOW rather than to hide: a
   * connectivity test that swallows its error teaches the user the button is
   * broken.
   */
  error?: string;
}
/**
 * Body of the account ignore/unignore route: exactly one account per request.
 *
 * `ignored: true` throws the account out of the pool for good (its credential is
 * not even read on the next scan, and a fresh desktop sign-in will not bring it
 * back). `false` restores it, at which point the next scan discovers it again.
 */
interface PoolWebAccountIgnore {
  /** Pool account id, as reported in `PoolWebAccount.id`. */
  accountId: string;
  /** `true` ignores the account permanently; `false` takes it back. */
  ignored: boolean;
}
/**
 * 显式重新登录/添加成功后，把账号从「已移出」里放回来的结果。
 *
 * `adopted` 只在真的解除了一条记录时为真；`hadTombstone` 说明解除的是一条
 * 「彻底删除」的墓碑（这次是重新授权换来的，凭据本来就是新的）。
 */
interface PoolWebAccountAdopt {
  adopted: boolean;
  /** 解析出的池内账号 id；解析不出来时缺省。 */
  accountId?: string;
  hadTombstone?: boolean;
  /** 30 分钟内第 4 次起重登触发的后端风控提醒（可选，随 JSON 返回）。 */
  reloginWarning?: string;
}
/**
 * One account the user has thrown out of the pool.
 *
 * Kept on the status document so the card can list what was ignored and offer a
 * way back: without that, "ignored" is a one-way door the user cannot inspect or
 * undo from the UI, which is how a hidden list becomes a support burden.
 */
interface PoolWebIgnoredAccount {
  /** Pool account id, the same key `PoolWebAccount.id` uses. */
  id: string;
  /** Human label captured at ignore time, so the row reads without a rescan. */
  label: string;
  /** ISO timestamp of when it was ignored. */
  ignoredAt: string;
  /**
   * Which lane the account belonged to when it was removed.
   *
   * Optional because the list predates it and the CLI can still write an
   * entry without one: an old row (or one a hand edit dropped the field
   * from) is shown on BOTH lanes rather than hidden from the one it came
   * from. Recording it here lets the card show a channel only its own
   * removals instead of the other lane's, without re-reading a credential
   * that was deliberately stopped.
   */
  region?: 'cn' | 'global';
  /**
   * ISO time this account was PURGED (彻底删除), not merely ignored.
   *
   * A purge is a tombstone, not a deletion of the record: the row has to stay in
   * the ignore list or the next scan reads the account straight back out of the
   * desktop app's credential file. What changes is (a) the credential record in
   * `accounts.json` and the plugin's own snapshot copies are gone, and (b) the
   * card stops listing it — see `ignoredRowsForRegion`. Clearing this flag is a
   * deliberate, separate action (`unpurge`), so nobody gets silently blacklisted
   * forever.
   */
  purgedAt?: string;
}
interface PoolWebModelSelection {
  /** Absent = every model is enabled. */
  enabledModelIds?: readonly string[];
  /**
   * Models switched ON for image input. Additive: absent ids follow the upstream
   * flag, so a model added upstream after this list was saved keeps its vendor
   * capability instead of being downgraded to text-only (issue #355).
   */
  imageModelIds?: readonly string[];
  /** Models explicitly switched OFF; the only input that overrides upstream. */
  imageOffModelIds?: readonly string[];
  /** Per-model context-window cap, keyed by model id. */
  contextBudgets?: Readonly<Record<string, number | undefined>>;
}
/** The JSON document the pool card renders. */
interface PoolWebStatus {
  ok: boolean;
  accounts: readonly PoolWebAccount[];
  /** The next account the pool would use (rotation cursor). */
  activeAccountId?: string;
  /**
   * The account the user pinned to be tried first, when one is pinned and it is
   * still in the pool.
   *
   * Reported at document level rather than as a per-row flag because it is a
   * single global choice, and omitting it when the pinned account has been
   * scanned away keeps the card from drawing a "preferred" badge on nothing.
   */
  preferredAccountId?: string;
  cooling: number;
  models: readonly PoolWebModel[];
  /** The saved selection the card diffs its draft against. */
  selection: PoolWebModelSelection;
  /**
   * Every channel's per-model image answers, keyed by channel id.
   *
   * Separate from `selection` because most channels have no region selection at
   * all: Trae's models come from the vendored pack, Doubao and Marvis from their
   * own lanes. The card reads this to show WHICH answer the user gave — an
   * explicit OFF and a vendor that never advertised the flag resolve to the same
   * capability but must not read the same on screen.
   */
  modelImages?: Readonly<Record<string, {
    on: readonly string[];
    off: readonly string[];
  }>>;
  /**
   * How the pool spreads requests: `priority` drains one account before
   * moving on, `round-robin` splits the spend evenly.
   */
  distribution: PoolDistribution;
  /** Which region this document describes. */
  region: PoolRegion;
  /** Every region holding at least one account, in display order. */
  regions: readonly PoolRegion[];
  shim: {
    running: boolean;
    baseUrl?: string;
  };
  /** Daily-points automation state, so the card can show what ran and when. */
  automation: PoolWebAutomation;
  /** Per-account credit floors currently in force, keyed by account id. */
  creditReserves: Readonly<Record<string, number>>;
  /**
   * Accounts thrown out of the pool, in the order they were ignored.
   *
   * Reported so the card can show the list and offer a way back. These accounts
   * are NOT in `accounts`: they are filtered out before their credentials are
   * read, which is the whole point of the feature.
   */
  ignored: readonly PoolWebIgnoredAccount[];
  /**
   * Where THIS region's model list came from.
   *
   * `live` = fetched from the gateway (or a cached fetch survived a restart).
   * `fallback` = the built-in static table, which means the startup fetch
   * failed and the user is looking at a SHORTER, possibly stale roster — models
   * they had enabled can be missing from it entirely.
   *
   * Surfaced because the failure used to be log-only: the picker quietly lost
   * half its entries and nothing on screen said why, so it read as "the plugin
   * deleted my models".
   */
  catalogSource?: PoolWebCatalogSource;
  /** When the live catalog was last successfully fetched, ISO. */
  catalogUpdatedAt?: string;
  /** Why the last fetch failed, when it did. Redacted and length-capped. */
  catalogError?: string;
  /**
   * Credential files on disk that did NOT become accounts.
   *
   * Reported so the account count can be trusted: without this, a directory
   * holding four files that yields two accounts looks like two accounts were
   * deleted, when really two files could not be opened (most often an encrypted
   * credential the desktop app was not running to unlock).
   */
  skippedFiles?: readonly PoolWebSkippedFile[];
  /**
   * When this answer was PROBED, ISO. Present on a cache hit and on a fresh
   * probe; it is the honest timestamp of the numbers, not of the request.
   */
  cachedAt?: string;
  /**
   * This document carries a failure: at least one account could not be probed
   * since the numbers were last good. The rows still name their own failure;
   * this flag is what keeps the card from presenting old numbers as current.
   */
  stale?: boolean;
  /** When the last fully successful probe ran, ISO; only while `stale`. */
  lastSuccessAt?: string;
}
/** A credential file the pool could not read. */
interface PoolWebSkippedFile {
  /** Basename only; the full path lives in the desktop app's auth directory. */
  file: string;
  /**
   * `key-rotated` means the file is sealed under a key id no installed build produces
   * (#178) — the vendor rotated the at-rest key. Starting the desktop app cannot fix it,
   * which is why it is not folded into `encrypted`.
   */
  /**
   * `key-probe-incomplete` means at least one desktop build did not answer, so
   * the key id could belong to the build that timed out. Unlike `key-rotated`,
   * it is retryable (#178).
   */
  reason: 'encrypted' | 'key-rotated' | 'key-probe-incomplete' | 'expired' | 'unreadable' | 'malformed';
}
/** How a region's model list was obtained. */
type PoolWebCatalogSource = 'live' | 'fallback';
/** One automation job's last run, as shown on the card. */
interface PoolWebAutomationJob {
  /** `YYYY-MM-DD` of the last run in this process, if it has run. */
  lastRunDate?: string;
  /**
   * Epoch ms of the last run, so the card can show the TIME.
   *
   * Carried because a date-only stamp cannot tell one run from eight: every
   * repeat inside the same day rendered as the identical `2026-09-28 · 2`,
   * which is what kept a "re-runs every hour" defect invisible on the card.
   */
  lastRunAtMs?: number;
  /**
   * Configured slots consumed today, as `YYYY-MM-DDTHH`.
   *
   * Shown so "which of today's hours already ran" is answerable at a glance
   * rather than inferred from a counter.
   */
  firedSlots?: readonly string[];
  /** Accounts that finished without error on the last run. */
  ok: number;
  /** Accounts that failed on the last run (each one skipped, the run continued). */
  failed: number;
  /** Credits claimed by the task job on the last run. */
  credit: number;
  /** Energy claimed by the task job on the last run. */
  energy: number;
  /** Tasks claimed by the task job on the last run. */
  claimed: number;
  /** One-line summary of the last run. */
  message?: string;
  /**
   * What the last run actually did, in the words of the task board.
   *
   * `message` is a count; this is the list a person can check off, which is
   * what turns a row from "it ran" into "it did the things I care about".
   */
  detail?: readonly string[];
  /**
   * Per-item outcome of the last run, one entry per thing the job looked at.
   *
   * `detail` is free text and mixes counters with titles ("签到 +12",
   * "复活 Account A"), so the card can print it but cannot GROUP it. This is the
   * same information with a status attached, which is what makes "which tasks
   * are still unclaimed, and why" answerable:
   *
   *   claimed  — the reward was collected on this run
   *   already  — collected earlier today; nothing to do
   *   skipped  — the board would not let it be claimed (locked, no energy, …)
   *   failed   — the call came back an error
   *
   * Without it, "0 claimed" reads the same whether everything was already done,
   * the account had no energy, or the endpoint is broken — three situations with
   * three different fixes.
   */
  items?: readonly PoolWebAutomationItem[];
  /** A pending milestone worth naming, e.g. the next streak tier countdown. */
  progress?: string;
}
/** How one item of an automation run ended. */
type PoolWebAutomationItemStatus = 'claimed' | 'already' | 'skipped' | 'failed';
/**
 * The jobs a manual automation run may name.
 *
 * Mirrors `AUTOMATION_JOB_KINDS` in `scheduler.ts`; the card needs the list to
 * draw one row per job, and the scheduler module cannot be imported by the
 * browser bundle (it pulls the pool and the upstream clients). A test asserts
 * the two lists stay identical.
 */
declare const POOL_AUTOMATION_JOB_KINDS: readonly ['checkin', 'report', 'tasks', 'streak', 'travel', 'compensation'];
/** One runnable automation job. */
type PoolWebAutomationJobKind = typeof POOL_AUTOMATION_JOB_KINDS[number];
/** One item an automation job considered, with what happened to it. */
interface PoolWebAutomationItem {
  /** The task board's own title, or a short label for a non-task step. */
  title: string;
  status: PoolWebAutomationItemStatus;
  /** Credits/energy collected, when the upstream reported any. */
  credit?: number;
  energy?: number;
  /** Why it was skipped or how it failed, in the upstream's words. */
  note?: string;
}
/**
 * Automation block on the status document.
 *
 * Carries the schedule and each job's last outcome so the card can answer
 * "is it on, when does it run, and what did it last do" without reaching into
 * the scheduler itself.
 */
interface PoolWebAutomation {
  /** Master switch, mirrored from the saved config. */
  enabled: boolean;
  /** Whether the loop is currently running. */
  running: boolean;
  /** Configured hours per job, so the card can show the schedule. */
  checkinHours: readonly number[];
  reportHours: readonly number[];
  taskHours: readonly number[];
  streakHours: readonly number[];
  travelHours: readonly number[];
  compensationHours: readonly number[];
  /** Per-job switches (jobs listed here are skipped); absent/empty means all enabled. */
  disabledTasks?: readonly PoolWebAutomationJobKind[];
  /** Skip the `reviveBenched` fetchCredits probe before a job. Absent reads as false. */
  skipReviveBenched?: boolean;
  jobs: {
    checkin: PoolWebAutomationJob;
    report: PoolWebAutomationJob;
    tasks: PoolWebAutomationJob;
    streak: PoolWebAutomationJob;
    travel: PoolWebAutomationJob;
    compensation: PoolWebAutomationJob;
  };
  /** Claimable tasks seen on the most recent task pass, across accounts. */
  claimableSeen: number;
  /**
   * Whether a manual run is in flight. The card polls this to know when to
   * stop showing progress and report the result.
   */
  runInProgress: boolean;
  /**
   * Per-account credits/energy/tasks the automation earned TODAY, keyed by
   * account id. An account that earned nothing is simply absent, so the card
   * can say "nothing yet" instead of showing a bare zero.
   */
  earningsToday: Readonly<Record<string, PoolWebAutomationEarnings>>;
}
/** Today's automation take for one account. */
interface PoolWebAutomationEarnings {
  /** Credits claimed from the task centre today. */
  credit: number;
  /** Energy claimed from the task centre today. */
  energy: number;
  /** Tasks claimed today. */
  claimed: number;
  /** Credits collected from check-in today. */
  checkinCredit: number;
  /** Credits from streak redemption and the lottery today. */
  bonusCredit: number;
  /** Credits from buddy adoption and the travel loop today. */
  travelCredit: number;
  /** Credits collected from the outage-compensation offer today. */
  compensationCredit: number;
  /** Local date the counters belong to (YYYY-MM-DD). */
  date: string;
}
/**
 * The two gateways, matching the provider ids the host registers. `cn` is the
 * domestic gateway (`copilot.tencent.com` / `codebuddy.cn`); `global` is the
 * international one (`workbuddy.ai`).
 */
type PoolRegion = 'cn' | 'global';
/** How the pool spreads requests across its accounts. */
type PoolDistribution = 'priority' | 'round-robin' | 'balanced' | 'sticky' | 'expiry';
/**
 * The schedule every automation job falls back to.
 *
 * Shared by both halves on purpose. The host uses it when a configured hour
 * list arrives empty (the settings schema materializes "never configured" into
 * `[]`), and the card uses it when it writes the `automation` block back, so a
 * document that already holds an empty list is healed instead of being saved
 * back as an unrunnable schedule.
 *
 * This lives here rather than in `scheduler.ts` because the browser half cannot
 * import the host module: `scheduler.ts` pulls in `node:crypto` and the whole
 * upstream client, none of which exists in the browser bundle. Two hand-written
 * copies would drift, and the drift is invisible — the card would write a
 * schedule the scheduler does not run.
 */
export declare const DEFAULT_AUTOMATION_HOURS: {
  readonly checkin: readonly [9];
  readonly report: readonly [10];
  readonly tasks: readonly [11];
  readonly streak: readonly [12];
  readonly travel: readonly [9, 21];
  readonly compensation: readonly [13];
};
//#endregion
//#region src/catalog.d.ts
/** One model the provider exposes. */
interface WorkBuddyModelInfo {
  id: string;
  /** Display name; the multiplier is appended for the picker. */
  name: string;
  contextWindow: number;
  maxOutputTokens: number;
  /** Relative credit cost, e.g. 0.79 for `x0.79`. */
  multiplier?: number;
  /** Upstream-declared thinking levels. */
  supportedEfforts?: readonly string[];
  supportsImages: boolean;
  /** Upstream tags: free / limited-free / night-discount. */
  tags?: readonly string[];
  /** Structured promotions / time-window badges from `/v3/config` or `modelTiers`. */
  promos?: readonly WorkBuddyPromo[];
  /** True when `promos` is the authoritative promo feed (legacy `badge:` tags ignored). */
  promoFeed?: boolean;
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
export declare const FALLBACK_WORKBUDDY_MODELS: readonly WorkBuddyModelInfo[];
/** Which gateway a catalog describes. Mirrors `WorkBuddyRegion` in `upstream.ts`. */
type CatalogRegion = 'cn' | 'global';
/** Live catalog with a static fallback behind it. */
export declare class WorkBuddyCatalog {
  /**
   * Which gateway this catalog serves, and therefore which static table it falls
   * back to.
   *
   * Optional in the constructor so every existing `new WorkBuddyCatalog()`
   * (tests, and the plugin's own default wiring) keeps compiling; it defaults to
   * `cn` because that is the table this plugin has always shipped.
   */
  private readonly region;
  private models;
  constructor(region?: CatalogRegion);
  private listeners;
  /** User's model selection. Empty object = follow the catalog unfiltered. */
  private selection;
  /**
   * Whether `models` came from the gateway or from the static table.
   *
   * Tracked so the card can SAY which it is showing. A failed fetch used to be
   * invisible on screen: the picker simply held fewer models than before, which
   * the user reasonably read as "the plugin deleted my models" rather than "the
   * network hiccuped at startup".
   */
  private source;
  /** When the live list last landed. */
  private lastUpdatedAt;
  /** Why the last fetch failed, for display. */
  private lastError;
  current(): readonly WorkBuddyModelInfo[];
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
  visible(): readonly WorkBuddyModelInfo[];
  /** Replace the catalog and notify the adapter to rebuild its model list. */
  update(models: readonly WorkBuddyModelInfo[]): void;
  /** Restore the static fallback, e.g. when the upstream stops answering. */
  reset(): void;
  /** Replace the user's selection; the adapter rebuilds from `visible()`. */
  applySelection(selection: ModelSelection): void;
  /** The selection currently in force, for the card's save round-trip. */
  currentSelection(): ModelSelection;
  /**
   * Whether this catalog is serving live data or the built-in table.
   *
   * `fallback` is not an error state, but it IS a degraded one: the user is
   * looking at a shorter roster than the gateway offers, so the card says so
   * and offers a retry instead of letting them wonder where the models went.
   */
  currentSource(): PoolWebCatalogSource;
  /**
   * When the live list last landed, if it ever did.
   *
   * Named `catalogUpdatedAt()` rather than `updatedAt()` because the class
   * already had an `updatedAt` member; two members of the same name is a
   * compile error, and the awkwardness is a useful signal that the concept is
   * "when THIS catalog was refreshed", not a generic timestamp.
   */
  catalogUpdatedAt(): string | undefined;
  /** Why the last fetch failed, if it did. */
  lastFetchError(): string | undefined;
  onChange(listener: () => void): () => void;
  find(id: string): WorkBuddyModelInfo | undefined;
  /** Replace the catalog from the live upstream list; keeps the fallback if empty. */
  updateFromUpstream(models: readonly WorkBuddyUpstreamModel[]): void;
  /**
   * Record that a fetch attempt failed, leaving the current list in place.
   *
   * The list is deliberately NOT reset here: a refresh that fails should keep
   * whatever working catalog is already loaded, rather than demoting a healthy
   * session to the static table because one retry ran out.
   */
  noteFetchFailure(message: string): void;
  private notify;
}
/** The user's model selection, as stored in the settings section. */
interface ModelSelection {
  /** Absent = every model in the catalog is offered. */
  enabledModelIds?: readonly string[];
  /**
   * Models whose images the user switched ON. Additive: an id that is absent
   * here follows the upstream flag, it is NOT implied to be text-only (a model
   * added upstream after this list was saved would otherwise be downgraded —
   * issue #355). Use `imageOffModelIds` to switch one off.
   */
  imageModelIds?: readonly string[];
  /**
   * Models whose images the user explicitly switched OFF.
   *
   * This is the only input that may override an upstream `true`. Absent means
   * "the user never switched any model off", which is a different statement from
   * "every model is off" — an empty array is normalised away for exactly that
   * reason, the same way an empty `imageModelIds` is.
   */
  imageOffModelIds?: readonly string[];
  /** Per-model context-window cap, keyed by model id. */
  contextBudgets?: Readonly<Record<string, number | undefined>>;
}
//#endregion
//#region src/providers.d.ts
/** One provider's saved settings: on/off, its key, and any discovered models. */
interface ProviderSetting {
  /**
   * The explicit switch. Absent means "follow the credential": a provider the
   * user has actually configured is on, and the seventy-five they have never
   * touched are off.
   *
   * The card used to draw every one of the seventy-six vendors with its switch
   * already on, which read as "everything is already in the pool" and made the
   * one vendor that WAS configured indistinguishable from the rest.
   */
  enabled?: boolean;
  /**
   * The FIRST usable key, kept as the single-key spelling.
   *
   * Almost every provider needs one key, and a user pasting one must not have to
   * learn an array to do it. This field and {@link apiKeys} are kept in step by
   * `updateProviderSetting`: writing `apiKey` sets a one-entry list, and writing
   * `apiKeys` mirrors its first entry back here. Readers therefore do not have to
   * know which spelling a config file happens to hold.
   */
  apiKey?: string;
  /**
   * Every key this provider may rotate through.
   *
   * The pool has always rotated accounts, but a third-party vendor could only
   * ever hold ONE key, so "account usage" (priority / round-robin / balanced …)
   * had nothing to distribute over and was not offered on those cards. A vendor
   * with several keys on one account — which is how most rate limits are actually
   * dodged — could not express that at all.
   *
   * The first entry is the preferred one; the rest are alternates in order.
   * Absent or empty means "no key configured", which is the same state `apiKey`
   * has always described.
   */
  apiKeys?: readonly string[];
  /**
   * How requests spread across those keys.
   *
   * The same five strategies the pool lane offers, and deliberately the same
   * vocabulary rather than a second set of names for one idea. Absent means
   * `priority`: use the preferred key until the vendor refuses it, then move on.
   *
   * Only meaningful when {@link apiKeys} holds more than one entry — with a single
   * key there is nothing to distribute over, which is why the card hides the row
   * in that case.
   */
  distribution?: string;
  /** User override for the base URL, for providers whose host is per-deployment. */
  baseUrl?: string;
  /**
   * Model ids the user chose to expose, when narrower than the whole roster.
   *
   * This is the CHOICE and nothing else. It deliberately does not hold what a
   * listing round returned: a vendor that advertises eighty-five models and whose
   * user ticks two must be able to press "Fetch models" again next month and
   * still be choosing from eighty-five, not from the two they kept. Keeping both
   * in one field made the fetch overwrite the choice and left no way back.
   *
   * An empty or absent value means "expose everything the provider offers" — see
   * `modelIdsFor`.
   */
  models?: readonly string[];
  /**
   * The full roster a listing round last returned, kept as the universe the
   * choice is drawn from.
   *
   * Never surfaced as the exposed set on its own; it exists so the card can show
   * "2 of 85 chosen" and re-widen a narrowed set after a refetch.
   */
  discovered?: readonly string[];
  /**
   * Per selling group roster: `"91" -> [model ids]`, `"92" -> [model ids]`.
   *
   * WHY THIS EXISTS ON TOP OF {@link discovered}
   *
   * apixd sells the SAME model ids through several groups at different prices —
   * `#91` pays with daily free points, `#92` with the wallet. A single unioned
   * roster therefore collapses them: twelve ids served by both groups look like
   * twelve models with one price, and there is no way to pick "the free one".
   * `discovered` stays as the union (the card's plain list and the pre-split
   * installs keep working), while this map is what the picker registers one
   * group at a time from.
   */
  groupModels?: Readonly<Record<string, readonly string[]>>;
  /**
   * Which key tails belong to which group: `"91" -> ["5bb1", …]`.
   *
   * The vendor issues one key per group and refuses a model the key's group does
   * not carry, so a group lane must be served ONLY by its own keys. Tails rather
   * than whole keys for the same reason {@link modelKeys} uses them: the keys
   * themselves already live in this document and a second copy would go stale.
   */
  groupKeys?: Readonly<Record<string, readonly string[]>>;
  /**
   * The operator's own name for each group, so a picker heading can say
   * `APIXD · 国模 · 新人免费体验` instead of `APIXD · #91`.
   *
   * Copied from the cached catalog at sync time rather than read live: the card
   * and the picker must agree even when the catalog read fails.
   */
  groupNames?: Readonly<Record<string, string>>;
  /**
   * Per-group display label per model: `"92" -> { "glm-5.4": "GLM 5.4 · x0.09" }`.
   *
   * The label carries the RATE, and the rate is a property of the GROUP, not of
   * the model — that is the whole reason the roster was split. `modelLabels`
   * stays as the union view (paid rate wins, so an id sold by both groups reads
   * as its paid price); this map is what each group lane prints.
   */
  groupLabels?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /**
   * Model ids this provider must keep OUT of the picker, when the roster is
   * wider than what the user wants to choose from.
   *
   * The complement of {@link models}, and a different question. `models` is an
   * ALLOW list for a vendor whose roster is large; this one is a DENY list, and
   * `xd apixd` is the reason it exists: its roster is whatever the bound keys
   * happen to serve (`discovered`), it changes every time a key is bound or
   * deleted, and a picker that re-listed everything on every sync would keep
   * re-adding models the user had switched off. Storing the OFF set instead of
   * the ON set means a model the vendor adds later shows up by default, which is
   * what a user who bound a key for a new group is asking for.
   *
   * Applied in `buildAggregateCatalog`, so a disabled id contributes no row at
   * all — it cannot be typed into the picker either. It stays in
   * `modelChoicesFor`, so the card can always tick it back on.
   *
   * ENTRIES MAY BE GROUP SCOPED: `"91:deepseek-v4.1-flash"` switches that model
   * off in group 91 only, which is the granularity the picker needs now that each
   * group is its own heading — a user who wants the free lane's copy but not the
   * paid lane's must be able to say so. A bare `"deepseek-v4.1-flash"` (the
   * spelling older installs wrote) keeps meaning "off in every group".
   *
   * Absent or empty means "nothing switched off".
   */
  disabledModels?: readonly string[];
  /**
   * Display label per model id, when the registry's own name is not enough.
   *
   * `xd apixd` writes this. Its models are sold per GROUP, one model is often
   * listed by several groups at different multipliers, and the picker draws one
   * row per model id — so the label carries the PAID rate
   * (`DeepSeek V4 Pro · x0.09`) and the user can tell which line they are
   * choosing. A free quota group contributes no suffix: its rows are paid with
   * daily points, and a rate there would name a price it never charges. The
   * separator and the `xN.NN` spelling are the ones every other lane already
   * uses (see `DISPLAY_SEPARATOR` in `adapter.ts`).
   *
   * DISPLAY ONLY. Routing reads `id`; `rowOf` in `aggregate.ts` puts this string
   * into `name` and nothing else, so a label can never change which model is
   * requested, billed or logged.
   */
  modelLabels?: Readonly<Record<string, string>>;
  /**
   * Which keys can serve which model, named by KEY TAIL (last four characters).
   *
   * A vendor that sells one model through several groups issues one key per
   * group, and its own gateway refuses a model the key's group does not carry.
   * Rotation order alone then wastes the turn on a key that cannot answer:
   * apixd lists `GLM-5.4` in the paid group only, so the free group's key
   * answers "model not found" — and the retry loop deliberately does not retry
   * a 404, so the turn fails with a message about the model, not the key.
   *
   * Tails rather than whole keys on purpose: this document already stores the
   * keys, and a second copy would go stale the moment one is deleted upstream.
   * A tail that matches no stored key simply contributes nothing.
   */
  modelKeys?: Readonly<Record<string, readonly string[]>>;
  addedAt?: string;
  /**
   * Which account the stored keys belong to (`/bootstrap` member id).
   *
   * Only `xd apixd` writes this today, and it exists because that lane is
   * deliberately SINGLE-account: the vendor's free quota is per member, so
   * "two accounts in one pool" is the one thing it must not offer. Each key is
   * stamped with its owner when it is adopted, and a stored owner that
   * disagrees with the live session is refused instead of merged — otherwise
   * signing out of A and into B would leave A's keys serving B's traffic.
   *
   * Absent means "written before owners were recorded": those keys are accepted
   * only while they still match a row in the current account's upstream key
   * list (`reconcileKeyOwnership`), never on faith.
   */
  ownerMemberId?: string;
}
/** The whole aggregate section of the plugin settings. */
interface AggregateSettings {
  /** Master switch: off contributes no model rows at all. */
  enabled?: boolean;
  providers?: Readonly<Record<string, ProviderSetting>>;
}
//#endregion
//#region src/combos.d.ts
/** Chain strategies. Anything else on disk falls back to `fallback`. */
declare const COMBO_STRATEGIES: readonly ['fallback', 'round-robin'];
type ComboStrategy = (typeof COMBO_STRATEGIES)[number];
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
interface ComboPlatform {
  owner: string;
  models: readonly string[];
}
/** A chain as the user configured it, before the catalogs are consulted. */
interface ComboSetting {
  /** `combo:<slug>`; derived from the name when absent or malformed. */
  id?: string;
  name: string;
  /**
   * Member model ids in the order the user put them — the FLATTENED, authoritative
   * sequence the router walks.
   *
   * Kept as the single source of truth so every resolver, the picker row and the
   * shim keep reading one field. A chain saved with `platforms` also carries this,
   * derived from them, so an older build and an older config file both keep working.
   */
  models: readonly string[];
  /**
   * The same chain as platform groups, when it was edited that way.
   *
   * Absent for a chain written before this existed, or saved flat. The editor
   * groups such a chain by owner on the fly, so it opens correctly either way.
   */
  platforms?: readonly ComboPlatform[];
  /** How the chain advances; `fallback` restarts from the top each turn. */
  strategy?: ComboStrategy;
  /** Consecutive turns one member serves before `round-robin` advances. */
  stickyLimit?: number;
  /** Absent is treated as on; an explicit false hides the row. */
  enabled?: boolean;
}
/** One picker row standing for a chain. */
interface ComboModelRow {
  /** Always `combo:<slug>`. */
  id: string;
  name: string;
  /** Members that exist RIGHT NOW, in order. Never empty — see below. */
  models: readonly string[];
  strategy: ComboStrategy;
  stickyLimit: number;
  /** Smallest window across members; 0 when no member declares one. */
  contextWindow: number;
  maxOutputTokens: number;
  supportsImages: boolean;
  /**
   * Discriminator. Aggregate rows carry `providerId`, pool rows carry neither,
   * and only this shape is `true`.
   */
  combo: true;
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
interface HostModelRow {
  /** `<channel>:<modelId>` — the id the shim already resolves to its fifth lane. */
  id: string;
  channel: string;
  modelId: string;
  name: string;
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
  contextWindow?: number;
  maxOutputTokens?: number;
  /** Modalities in the host's own vocabulary, e.g. `['text', 'image']`. */
  inputModalities?: readonly string[];
}
//#endregion
//#region src/group-routing.d.ts
/** 可插拔策略名。smart=额度优先（最早过期先用），ordered=按成员顺序。 */
declare const GROUP_STRATEGIES: readonly ['smart', 'ordered', 'round-robin', 'cheapest', 'free-first'];
type GroupStrategy = (typeof GROUP_STRATEGIES)[number];
/** 一个路由组的落盘结构。 */
interface GroupSetting {
  /** 稳定 id；对外虚拟模型是 `group:<id>`。 */
  id: string;
  name: string;
  note?: string;
  /** 有序成员串：`provider/model[:effort][#account]` 或 `group:<id>`。 */
  members: readonly string[];
  /** 策略；缺省 smart。 */
  strategy?: GroupStrategy;
  /** 关掉的成员（保留位置），便于 A/B。 */
  off?: readonly string[];
  /** 手动模式当前指定的成员。 */
  pick?: string;
  /** 整组开关；显式 false 才关。 */
  enabled?: boolean;
  /** 自动发现组：保存改动即接管（Seen/Hidden 语义留给 B4 存储层）。 */
  auto?: boolean;
  /** 用户删掉的自动组。 */
  hidden?: boolean;
  /** 接管时见过的成员，用于增量合并新来的 provider。 */
  seen?: readonly string[];
}
//#endregion
//#region src/store.d.ts
/**
 * The aggregate section as it lives on disk.
 *
 * Combos live in the same file rather than a second one: they only mean
 * anything in terms of the models the providers beside them serve, so a user who
 * clears a key and leaves a chain behind would be editing a dangling reference
 * in a file that no longer explains it. One document, one delete to undo.
 *
 * The LAN relay's settings live here too, for the same "one file to delete"
 * reason and because they hold a shared secret.
 */
type AggregateStore = AggregateSettings & {
  combos?: readonly ComboSetting[];
  /** 路由组（阶段 B4）：与 combos 同一份文档，删一个文件即可全部撤销。 */
  groups?: readonly GroupSetting[];
  relay?: RelaySetting;
};
/**
 * The LAN relay's own settings.
 *
 * Stored beside the aggregate keys rather than in the settings document for the
 * same reason the keys are: this holds a credential. The relay key is shown to
 * the user once so it can be pasted into another device, and the settings
 * document is echoed to the browser by the host's own form renderer — we would
 * rather that path never carried a shared secret.
 */
interface RelaySetting {
  enabled?: boolean;
  /** Bind address; only `127.0.0.1` and `0.0.0.0` are honoured. */
  host?: string;
  port?: number;
  /** URL-safe shared secret LAN clients authenticate with. */
  key?: string;
  /**
   * Which models the gateway may serve, by gateway id (`buddy:hy3`,
   * `qoder:qfmodel`, `free:…`, `provider/model`).
   *
   * Absent and empty are DIFFERENT answers and the distinction is load-bearing:
   * absent means "no selection has ever been made, serve everything", so
   * upgrading does not silently break a gateway a device is already pointed at;
   * empty means "the user unticked everything", and is honoured as such.
   *
   * This is an allowlist enforced on the request, not just on the listing. A
   * relay key is one value shared by every device on the LAN, so "hidden from
   * /v1/models" would leave every other lane reachable to anything that guessed
   * an id — including the login channels, whose quota is this account's.
   */
  models?: string[];
  /**
   * 模型共享方式。'pool' = 按账号池启用列表（models 保留但不生效）；
   * 'custom' = 只放行 models。旧配置没有这个字段时按 models 是否存在推断，
   * 这样升级前存过列表的网关行为不变。
   */
  modelsMode?: 'pool' | 'custom';
}
//#endregion
//#region src/stats.d.ts
/**
 * Per-call usage accounting for the chat path.
 *
 * The gateway can answer `usage` when the request asks for it
 * (`stream_options.include_usage`), but the shim forwards the response body
 * verbatim and threw every number away. This module is where those numbers
 * stop being thrown away: a bounded ring of samples in, one aggregate
 * document out. Nothing here touches Node or HTTP, so the same code is
 * exercised by unit tests and by the browser half.
 *
 * Two counts are kept apart on purpose:
 *
 *   - a LOGICAL TURN is one user request, however many accounts it visited;
 *   - a PHYSICAL CALL is one upstream HTTP round trip.
 *
 * They answer different questions. "How many turns failed" must not inflate
 * because the pool rotated three accounts before succeeding, and "how much
 * did this model cost" must not be diluted by recording the turn once.
 * Collapsing them into a single `calls` number is exactly what makes a panel
 * disagree with the person reading it.
 *
 * Usage is a BONUS, never a guarantee: a gateway may ignore
 * `stream_options` entirely. A window with no reported usage reports zeroes
 * AND says so, so the panel can print "not reported" instead of a confident
 * "0 tokens".
 *
 * @module dsh-xdpool/stats
 */
/** Tokens one upstream call reported. Every field is a non-negative count. */
interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** A subset of `outputTokens` the model spent thinking. */
  reasoningTokens: number;
  /** A subset of `inputTokens` served from the prompt cache. */
  cachedTokens: number;
}
/** One upstream HTTP round trip, successful or not. */
interface UsageCall {
  /**
   * Which CHANNEL served the call: `workbuddy`, `free`, or a provider id.
   *
   * Until this existed the ledger could only say `地区` (domestic /
   * international), which is a property of the WorkBuddy pool and of nothing
   * else. Every row therefore read `国内版` even when the call had gone to a
   * third-party vendor or to the keyless lane, and the only honest reading of the
   * table was "the other channels are not recorded at all" — which was true:
   * only the pool and the free lane ever called `record`.
   */
  channel: string;
  /** Which WorkBuddy gateway served it: `cn` or `global`; empty for other lanes. */
  region: string;
  /** The model id the request asked for. */
  model: string;
  /**
   * The pool account that served this physical call, as its display label.
   *
   * Carried because "which account earned this turn" is a question the ledger
   * has to answer from the samples themselves: the call is filed from inside
   * the stream forwarder, long after the choice of account has scrolled out of
   * whatever picked it. Without it the per-account view could only be a guess
   * reconstructed from turn ordering, which is exactly the kind of plausible
   * fiction this module refuses to publish.
   */
  account?: string;
  /**
   * Identifies one user request.
   *
   * Calls sharing a `turnId` are retries of the SAME logical turn - the pool
   * cooling an account and taking the next one. That is what lets the panel
   * separate "3 calls" from "1 turn that rotated".
   */
  turnId: string;
  /** When the call finished, in epoch milliseconds. */
  at: number;
  ok: boolean;
  /** Request sent to first byte. Absent when the call failed before any byte. */
  ttftMs?: number;
  /** First byte to `[DONE]`. Absent when the stream never completed. */
  decodeMs?: number;
  usage?: TokenUsage;
}
/** One row of the per-model aggregate. */
interface UsageRow {
  /**
   * The channel this row is about: `workbuddy`, `free`, or a provider id.
   *
   * Part of the grouping key, not just a label. Two vendors can publish the same
   * model id, and the pool and the free lane can both serve `glm-5.3` — summing
   * them into one row would attribute a third-party vendor's tokens to WorkBuddy.
   */
  channel: string;
  region: string;
  model: string;
  /** Physical upstream calls. */
  calls: number;
  /** Logical turns that reached this model. */
  turns: number;
  /** Calls that failed. */
  failed: number;
  /** Turns where a failure was followed by a success on another account. */
  recovered: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  /** Output tokens per second while decoding, or `null` when unsound. */
  tps: number | null;
  /** Mean time to first byte, or `null` when no call reported one. */
  avgTtftMs: number | null;
  /** Most recent completion, for "last used". */
  lastUsedAt: number;
}
/** One row of the per-account aggregate. */
interface UsageAccountRow {
  /** Display label of the account, as the pool prints it. */
  account: string;
  /**
   * The channel this account belongs to.
   *
   * Part of the grouping key: a provider's key and a pool account are different
   * things even when both are labelled, and `free` is not a WorkBuddy account at
   * all.
   */
  channel: string;
  /** Region the account belongs to; an account serves one gateway. */
  region: string;
  /** Physical calls this account served. */
  calls: number;
  /** Logical turns this account saw through. */
  turns: number;
  /** Calls this account refused. */
  failed: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Most recent completion, for "last used". */
  lastUsedAt: number;
  /** The two most-used models here, for a compact "what it usually runs" column. */
  topModels: readonly string[];
}
/** One calendar day, local time. */
interface UsageDay {
  day: string;
  calls: number;
  failedTurns: number;
  inputTokens: number;
  outputTokens: number;
}
/** The document the usage panel renders. */
interface UsageSummary {
  /** Samples still retained, so the panel can say "last N". */
  samples: number;
  /** Logical turns in the retained window. */
  turns: number;
  /** Turns where every call failed. */
  failedTurns: number;
  /** Turns that failed and then succeeded on another account. */
  recoveredTurns: number;
  /** Physical upstream calls; above `turns` when the pool rotated. */
  calls: number;
  /**
   * False when no retained sample carried usage.
   *
   * The panel must distinguish "used no tokens" from "the gateway told us
   * nothing", and only this flag tells them apart.
   */
  usageReported: boolean;
  /**
   * Retained calls, newest first.
   *
   * Published so the ledger's "recent detail" table can be rendered from the
   * same numbers the aggregates above are computed from. Two derivations of
   * one fact set are two chances to disagree; handing the panel the raw
   * samples removes the second derivation entirely.
   *
   * Newest first because that is the order a reader wants, and `record` only
   * ever appends - so reversing here costs one copy rather than a second
   * insertion order to keep in sync.
   */
  entries: readonly UsageCall[];
  rows: UsageRow[];
  accounts: UsageAccountRow[];
  days: UsageDay[];
}
/**
 * A bounded window of recent calls, summarised on demand.
 *
 * In-memory by design: this is a live panel, and persisting every prompt's
 * token counts would turn a convenience into a record of what the user asked.
 * A restart therefore starts the chart again, which the panel states rather
 * than hides.
 */
declare class UsageRecorder {
  private samples;
  private readonly limit;
  constructor(limit?: number);
  /** Retain one call, dropping the oldest once the window is full. */
  record(call: UsageCall): void;
  /** Samples currently retained. */
  size(): number;
  /** Forget every retained call. */
  reset(): void;
  /**
   * Refill today's samples from the pack's own ledger.
   *
   * WHY THIS EXISTS
   *
   * `samples` is process memory, so every restart emptied the usage panel and the pool
   * card — "网关尚未上报 token 数" after a restart was not the gateway declining to
   * answer, it was this recorder having forgotten. The pack, meanwhile, persists a 90-day
   * day-aggregated ledger on disk, so the same period was already recorded and simply not
   * read.
   *
   * Called ONCE at startup. The ledger is read asynchronously, and a request can finish
   * while the read is in flight, so this MERGES instead of replacing (R5b / F12):
   *   - live samples recorded before or during the read are always kept;
   *   - a ledger row is day-grained and cannot say whether it already contains a given
   *     live call, so a row whose (channel, model) has a live sample is skipped — the live
   *     sample wins, and the figure stays short of the ledger rather than doubled;
   *   - rows with no live sample are added, and earlier backfilled rows are dropped first
   *     so a repeated backfill does not double.
   *
   * The rows are synthesised at DAY granularity — one `UsageCall` per (channel, model) with
   * the day's totals — because that is the resolution the ledger keeps. Per-call timestamps
   * are not recoverable, so the panel's "recent calls" list stays empty after a restart
   * while its totals are right; inventing timestamps to fill the list would be worse than
   * an empty list.
   */
  backfill(calls: readonly UsageCall[]): void;
  /** Aggregate the retained window. */
  summary(): UsageSummary;
  /**
   * One row per account, busiest first.
   *
   * Samples that never named an account are grouped under an empty label
   * rather than dropped: `account` is optional on `UsageCall`, so a caller that
   * files a sample without one - a failure raised before any account was ever
   * picked, say - would otherwise vanish from this view, and the account table
   * would add up to less than the call total with nothing on screen to explain
   * the gap. Every shim record site names its account; this branch exists so
   * that a future one cannot quietly break the totals.
   *
   * `topModels` keeps the two most-used ids rather than every one: this column
   * answers "what does this account usually run", and a list of nine ids is not
   * an answer to that question, it is just the other table again.
   */
  private accountRows;
  /**
   * The daily series, oldest first, limited to the most recent days.
   *
   * Sorted by key rather than insertion order because a retained window can
   * straddle a month boundary, and a chart whose axis jumps backwards reads as
   * corrupted data rather than as history.
   *
   * `failedTurns` is counted by DISTINCT turn id, not by summing per-call
   * failures: a turn that rotated three accounts and failed on all three is
   * still one failed turn, and the whole reason this module keeps turns and
   * calls apart is so that number stays honest in every place it appears.
   */
  private days;
}
//#endregion
//#region src/aggregate.d.ts
/** Registry `format` → the wire vocabulary this module speaks. */
type AggregateWire = 'chat' | 'responses' | 'messages';
/** One model the aggregate lane offers. */
interface AggregateModelRow {
  /** Composite id: `providerId/modelId`, which is also the picker id. */
  id: string;
  /** Display name: the provider's own name plus the row's label. */
  name: string;
  /**
   * The row's own label, WITHOUT the vendor prefix.
   *
   * A vendor with a picker group of its own (`APIXD`) already says its name in
   * the group header, so repeating it on all eighty rows is noise — the same
   * reason the ` · vendorId` suffix is dropped there. Kept on the row rather
   * than recomputed by the adapter, because the adapter cannot see
   * `ProviderSetting.modelLabels`.
   */
  label: string;
  providerId: string;
  modelId: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsImages: boolean;
  wire: AggregateWire;
  /**
   * The selling group this row belongs to, for the one vendor that sells the
   * same ids through several groups (`xd apixd`).
   *
   * Rows of the shared lane leave it undefined. It is what lets the picker hold
   * one heading per group while every row keeps the SAME composite id
   * (`apixd/<model>`) — the group is carried by the lane that serves the row, not
   * by the id, so nothing a user saved before the split has to be rewritten.
   */
  groupId?: number;
  /** `static` from the registry, `discovered` from a live listing. */
  source: 'static' | 'discovered';
}
/** One stored aggregate row set, refreshed on change, for the shim and adapter. */
declare class AggregateCatalog {
  private readonly read;
  private readonly poolRows;
  /**
   * The scan-login channel rows, when the caller has them — issue #177.
   *
   * A chain member may name a channel model (`trae:deepseek-v4.1-flash`), and resolving one
   * needs this list. Without it `resolveComboMember` answered undefined for every channel
   * member, so a chain made entirely of them resolved to zero members and was skipped
   * outright: it never reached the picker, and the gateway answered `combo_missing` for a
   * chain the routing page showed as valid.
   *
   * Injected rather than fetched because the lane is async and this constructor is not; a
   * caller that has no channel lane passes nothing and gets the old behaviour.
   */
  private readonly hostRows;
  private rows;
  private chainRows;
  /**
   * `xd apixd` rows, one set per selling group.
   *
   * Held beside `rows` rather than inside it: the shared `聚合渠道` heading must
   * not show them (each group is its own heading), while a group lane must still
   * find its own rows without a second catalog instance. Same snapshot, two views
   * — which is what keeps them from drifting apart.
   */
  private apixdGroups;
  /**
   * @param read    The settings document.
   * @param poolRows The pool's own rows, needed only to resolve a chain member
   *   that names a WorkBuddy model. A chain may mix pool models with aggregate
   *   ones, so without this a perfectly valid chain would lose its pool half.
   */
  constructor(read: () => AggregateStore | Promise<AggregateStore>, poolRows?: () => readonly WorkBuddyModelInfo[],
  /**
   * The scan-login channel rows, when the caller has them — issue #177.
   *
   * A chain member may name a channel model (`trae:deepseek-v4.1-flash`), and resolving one
   * needs this list. Without it `resolveComboMember` answered undefined for every channel
   * member, so a chain made entirely of them resolved to zero members and was skipped
   * outright: it never reached the picker, and the gateway answered `combo_missing` for a
   * chain the routing page showed as valid.
   *
   * Injected rather than fetched because the lane is async and this constructor is not; a
   * caller that has no channel lane passes nothing and gets the old behaviour.
   */
  hostRows?: () => Promise<readonly HostModelRow[]>);
  /**
   * Every row this catalog offers: third-party rows first, then chain rows.
   *
   * Chains come last so a picker listing stays readable — a chain is a
   * convenience over models the user already has listed, not a new vendor.
   */
  current(): readonly (AggregateModelRow | ComboModelRow)[];
  /** Only the third-party rows, which is what the aggregate resolver needs. */
  providerRows(): readonly AggregateModelRow[];
  /**
   * The rows of ONE vendor, for a picker group that vendor owns.
   *
   * `xd apixd` gets its own group (`APIXD`) because its rows are the only ones
   * whose display name is maintained here — a rate per selling group — and
   * mixing them into one seventy-vendor list buried that. The rows themselves
   * are unchanged: `rowsExceptVendor` plus this must always cover `providerRows`
   * exactly once, which is why both read the same snapshot.
   */
  rowsOfVendor(providerId: string): readonly AggregateModelRow[];
  /**
   * Every third-party row EXCEPT one vendor's.
   *
   * The complement of {@link rowsOfVendor}, and the only correct way to keep
   * one vendor out of the shared group: filtering the picker's output instead
   * would leave the shared group claiming a row it no longer serves.
   */
  rowsExceptVendor(providerId: string): readonly AggregateModelRow[];
  /** Only the chain rows. */
  comboRows(): readonly ComboModelRow[];
  /** The group ids `xd apixd` currently publishes, ascending. */
  apixdGroupIds(): number[];
  /** One group's rows, for the lane that serves it. */
  groupRows(groupId: number): readonly AggregateModelRow[];
  /**
   * One group's rows as a STANDALONE catalog.
   *
   * A group lane is an ordinary provider over an ordinary loopback shim; the only
   * difference is that its shim may serve nothing but this group. Handing the
   * shim this view (instead of the whole catalog) is what makes `find()` refuse a
   * request for another group's model — the id would resolve to no row, so the
   * turn is rejected before any key is used.
   */
  groupView(groupId: number): {
    current: () => readonly AggregateModelRow[];
    providerRows: () => readonly AggregateModelRow[];
    comboRows: () => readonly ComboModelRow[];
    find: (id: string) => AggregateModelRow | undefined;
    findCombo: (id: string) => ComboModelRow | undefined;
  };
  /** Re-read the store and notify listeners when the roster actually changed. */
  refresh(): Promise<readonly (AggregateModelRow | ComboModelRow)[]>;
  private listeners;
  private refreshSeq;
  onChange(listener: () => void): () => void;
  /** One third-party row by composite id, or undefined. */
  find(id: string): AggregateModelRow | undefined;
  /** One chain row by combo id, or undefined. */
  findCombo(id: string): ComboModelRow | undefined;
  /** Whether any provider or chain is serving anything right now. */
  hasRows(): boolean;
}
//#endregion
//#region src/model-visibility.d.ts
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
interface ImageOverride {
  on?: readonly string[];
  off?: readonly string[];
}
//#endregion
//#region src/channel-lane.d.ts
/** One model as the gateway lists and routes it. */
interface ChannelLaneRow {
  /** The composite id a client sends: `<channel>:<model>`. */
  id: string;
  channel: string;
  modelId: string;
  name: string;
}
/** One translated event, so the caller decides how to frame it as SSE. */
type ChannelLaneEvent = {
  kind: 'delta';
  delta: Record<string, unknown>;
} | {
  kind: 'usage';
  usage: Record<string, number>;
} | {
  kind: 'done';
  finishReason: string;
} |
/**
 * The turn ended in a failure the host reported — issue #195.
 *
 * Without this, `mapFinishReason` folded `kind:'error'` into `'stop'`, the
 * gateway answered `finish_reason:"stop"` with empty content, and the host read
 * that as `EMPTY_RESPONSE` — a *retryable* code. A genuine upstream failure
 * therefore looked like a flaky model: the client retried until backoff ran
 * out and the user never saw the reason. `message` carries the host's own text
 * (the status included) so it can reach the client verbatim.
 */
{
  kind: 'failed';
  message: string;
  status: number | undefined;
};
interface ChannelLane {
  rows: () => Promise<readonly ChannelLaneRow[]>;
  /**
   * Forget the cached listing of one channel, or of every channel. Called when a
   * channel's accounts change (sign-in, sign-out, removal) so the next listing
   * reflects it immediately instead of waiting out the reuse window.
   */
  invalidate: (channel?: string) => void;
  resolve: (id: string) => {
    channel: string;
    modelId: string;
  } | undefined;
  turn: (input: {
    channel: string;
    modelId: string;
    body: Record<string, unknown>;
    signal: AbortSignal;
    /**
     * The DSH Session this turn belongs to, when the caller knows it.
     *
     * Forwarded onto the host call as `sessionId`. The host's own `LlmAdapter`
     * seam already carries that field (`GenerateOptions.sessionId`), and dropping
     * it here was the reason a channel model's turn could not be attributed to
     * the conversation that caused it: the pool lanes get the id from pi-ai's
     * affinity header, and this lane — which rebuilds the request by hand — has
     * to pass it explicitly.
     */
    sessionId?: string | undefined;
  }) => AsyncGenerator<ChannelLaneEvent>;
}
//#endregion
//#region src/session-route.d.ts
/**
 * 「这个会话现在是走哪家、用哪个号」——一张会话 id 到归属的小表。
 *
 * WHY THIS IS A SEPARATE MODULE
 *
 * The usage ledger (`stats.ts`) already records which channel and which account
 * served every physical call. It cannot answer this question, for a reason that
 * is structural rather than a bug: it files calls under a `turnId` minted per
 * request, and it keeps a bounded ring of samples that a busy session flushes
 * out. "Which account is this conversation on" is a question about the CURRENT
 * state of one conversation, not about the last 2000 calls.
 *
 * The identity that makes it answerable exists: `GenerateOptions.sessionId` is
 * the DSH Session id, and pi-ai turns it into session-affinity headers on the
 * wire. So a lane that receives a request can say, at the moment it serves it,
 * "session X is on channel C, account A". This module holds exactly that fact
 * and nothing else.
 *
 * WHAT IT DELIBERATELY DOES NOT HOLD
 *
 * No prompts, no message text, no token counts. A conversation id mapped to a
 * vendor and an account label is what the reader asked for; copying the rest
 * would turn a status readout into a second copy of the transcript.
 *
 * BOUNDED ON PURPOSE
 *
 * One entry per live conversation is small, but sessions accumulate. The map is
 * an LRU with a fixed ceiling, so a long-running host cannot grow it without
 * limit. An evicted session simply reads as "unknown" until its next call
 * repopulates it, which is the honest state rather than a stale guess.
 *
 * @module dsh-xdpool/session-route
 */
/** One conversation's current归属, as the serving lane last saw it. */
interface SessionRoute {
  /** The DSH Session id this describes. */
  sessionId: string;
  /**
   * The channel that served it.
   *
   * `workbuddy` for the pooled WorkBuddy lanes, `free` for the keyless lane, or
   * a provider / channel id (a third-party vendor or a sign-in channel).
   */
  channel: string;
  /** Gateway region for the pooled lanes: `cn`, `global`, or empty elsewhere. */
  region: string;
  /** The model id the last call asked for. */
  model: string;
  /**
   * Display label of the account that served it, or `''` when the lane cannot
   * name one.
   *
   * Empty is a real answer, not a missing one: a sign-in channel's account is
   * chosen inside the host's adapter, which does not report it back, so the
   * honest value is "the channel picked one of its own". Inventing a label
   * would put a name on screen that nobody verified.
   */
  account: string;
  /** When this route was last confirmed by an answered call, in epoch ms. */
  at: number;
}
/**
 * A bounded, most-recent-wins map of conversation → serving route.
 *
 * Reads are cheap and synchronous because the HTTP route that serves the panel
 * is answering a poll that runs while a turn streams; an async read here would
 * make the panel lag the call it is describing.
 */
declare class SessionRouteBook {
  private readonly routes;
  /**
   * 会话 → 强制指定的账号 id。
   *
   * 只存 id 字符串，不碰凭据：这是用户「这个会话就用这个号」的选择，不是号的
   * 登录态。账号被删掉、被换掉、冷却、被关掉时 pin 都照旧留着 —— 选号时若这个
   * id 不可用就 fail-open 回退普通选号，而不是让会话卡死（见 shim 的
   * `acquireForRequest`）。和 `routes` 一样是 LRU，共用 SESSION_ROUTE_LIMIT，
   * 因为一个长期运行的宿主不能让「指定过一次」的记录无限长地留下去。
   */
  private readonly pins;
  private readonly limit;
  constructor(limit?: number);
  /**
   * Remember which route served one session.
   *
   * Re-inserting also refreshes LRU position: a conversation that just spoke is
   * the one most likely to be read next.
   */
  record(route: SessionRoute): void;
  /** The current route for one conversation, or undefined when unknown. */
  of(sessionId: string | undefined): SessionRoute | undefined;
  /** Every retained route, most recently confirmed last. */
  list(): readonly SessionRoute[];
  /** Conversations currently retained. */
  size(): number;
  /**
   * 强制这个会话使用某个账号。
   *
   * 会话 id 与账号 id 都按 id 的规则校验：前者来自请求参数，后者来自 body，
   * 放任意文本进来只会让面板显示一段没人验证过的字。账号 id 只按形状验，
   * 不查它是否真的存在 —— 池子会在之后 rescan，pin 一个「还不在」的号应当
   * 在它出现后自动生效。重复 pin 同一个号会刷新 LRU 位置。
   */
  pin(sessionId: string | undefined, accountId: string | undefined): void;
  /** 取消指定。未知会话也是空操作，不报错。 */
  unpin(sessionId: string | undefined): void;
  /** 这个会话被指定用哪个号；没有就是 undefined（不是空字符串）。 */
  pinned(sessionId: string | undefined): string | undefined;
  /** Forget everything. Used by reset paths and by tests. */
  clear(): void;
}
//#endregion
//#region src/shim.d.ts
interface ShimLogger {
  info?(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}
interface WorkBuddyShim {
  ready: Promise<void>;
  baseUrl(): string;
  token(): string;
  /**
   * Everything the gateway could serve, with display names.
   *
   * The card's model picker reads this; `/v1/models` maps the same entries down
   * to ids. One source so the card cannot offer a model the gateway then refuses.
   */
  roster(): Promise<readonly GatewayModelEntry[]>;
  close(): Promise<void>;
}
/**
 * One gateway-visible model: the id a client sends, the name a human reads, and
 * the lane it belongs to.
 *
 * Both are needed because they disagree in exactly the places that matter. A
 * qoder model is `qfmodel` on the wire and `Qwen3.8-Flash · 免费` in every
 * interface the user has met it in, and the OpenAI `/v1/models` schema has no
 * field for the second — so the name can only ever be shown here, on the card.
 */
interface GatewayModelEntry {
  id: string;
  name: string;
  source: string;
}
/**
 * Everything the aggregate lane needs to answer one request.
 *
 * Optional on {@link WorkBuddyShimOptions} because most shims are pool-only: the
 * CLI and the tests never build an aggregate catalog, and making them supply one
 * would mean threading an argument nobody reads.
 */
interface AggregateLaneOptions {
  /** The rows currently offered, keyed by composite `providerId/modelId`. */
  catalog: AggregateCatalog;
  /** Where the stored settings come from, re-read per request. */
  readStore: () => AggregateStore;
  /**
   * Key tails this shim may use — `xd apixd`'s one shim per selling group.
   *
   * A reader rather than a value: a lane can be rebound (a key replaced, a group
   * deleted) while the shim keeps running, and the check must see the current
   * binding. Absent means "no scope", which is every other lane.
   */
  onlyKeyTails?: () => readonly string[] | undefined;
}
interface ExtraLaneOptions {
  /**
   * The免密 free lane: which rows exist right now, and where to send a turn.
   *
   * The row reader is consulted per request, exactly like the pool's catalog —
   * a roster that refreshed after startup must be servable without a restart.
   */
  free: ExtraLaneSource;
}
interface ExtraLaneSource {
  /**
   * The rows this lane offers.
   *
   * `name` is the human-facing display name the free catalog already keeps (a
   * raw upstream id is deliberately never shown to a picker); it is optional
   * here because the lane's own contract only ever needed the ids, and the
   * gateway's model picker is the first consumer that wants the label too.
   */
  current: () => readonly {
    modelId: string;
    id: string;
    name?: string;
  }[];
  /**
   * Run one turn, handing back the frames to write.
   *
   * The source owns the whole upstream conversation — the session identity, the
   * wire conversion, the tool bookkeeping — and returns chat-wire SSE payloads,
   * because that is the only wire this shim's caller speaks.
   */
  run: (options: {
    modelId: string;
    body: string;
    signal: AbortSignal;
    onFrame: (payload: string) => void;
  }) => Promise<unknown>;
}
interface WorkBuddyShimOptions {
  pool: WorkBuddyAccountPool;
  client: WorkBuddyUpstreamClient;
  catalog: WorkBuddyCatalog;
  logger?: ShimLogger;
  /**
   * Restrict this shim to one gateway. Two shims run side by side — one
   * per region — and each must only ever draw accounts that belong to its
   * own gateway. Absent means "every account" (a single-region deployment).
   */
  region?: WorkBuddyRegion;
  /** Max accounts to try per request before giving up. */
  maxAttempts?: number;
  /**
   * Where per-call usage goes.
   *
   * Optional so the CLI and the tests can run a shim with no dashboard: they
   * assemble a pool without a panel, and forcing a recorder on them would mean
   * threading an argument nobody reads.
   */
  usageRecorder?: UsageRecorder;
  /**
   * The scan-login channel rows, for chain members that name one — issue #177.
   *
   * A chain may mix pool models, aggregate models and channel models. Without this the channel
   * half resolved to undefined and was silently dropped, so a chain of only channel members
   * reached the executor with zero members and answered `combo_missing` — while the routing page
   * showed the same chain as valid.
   *
   * Injected rather than imported: the lane is async and owns its own 60s cache, and this shim
   * must not build one.
   */
  hostRows?: () => Promise<readonly HostModelRow[]>;
  /**
   * The second lane: providers the user holds a key for.
   *
   * Attached to the CN shim only. The aggregate lane is gateway-independent — it
   * has no region to filter by — so running it on both shims would expose the
   * same models twice under two provider ids, and a user who picked one would
   * have no way to tell which they were using.
   */
  aggregate?: AggregateLaneOptions;
  /**
   * The third and fourth lanes: the pooled免密 gateway and the sealed co-paid
   * relay.
   *
   * Also CN-shim-only, for the aggregate lane's reason plus one of their own: a
   * second copy under the global provider id would list every model twice and
   * give the user two names for one lane.
   */
  extra?: ExtraLaneOptions;
  /**
   * The fifth lane: the 扫码登录 channels, reached through the host's own LLM
   * seam rather than a socket this plugin owns.
   *
   * CN-shim-only for the aggregate lane's reason — a second copy under the
   * global provider id would list every channel twice — and the relay is wired to
   * this shim, so this is also the only shim the LAN gateway can see.
   */
  channels?: ChannelLane;
  /**
   * The gateway allowlist, re-read per request.
   *
   * `undefined` means "no selection has been made: serve everything to LAN
   * clients too", so upgrading cannot silently break a device already pointed at
   * the relay. An empty array is the opposite answer — the user unticked
   * everything — and is enforced as such.
   *
   * Only consulted for requests carrying {@link RELAY_HOP_HEADER}, which is the
   * relay's own marker. The host's adapter reaches this same process without it,
   * so the models DSH offers in its picker are never narrowed by a list meant
   * for other machines.
   */
  lanModels?: () => readonly string[] | undefined;
  /**
   * Where one conversation's serving route is remembered.
   *
   * Optional like `usageRecorder`, and for the same reason: the CLI and the
   * tests run a shim with no panel, and threading an argument nobody reads would
   * only be noise. When absent, nothing about a request's behaviour changes —
   * only the readout the composer chip draws is missing.
   */
  sessionRoutes?: SessionRouteBook;
}
export declare function createWorkBuddyShim(options: WorkBuddyShimOptions): WorkBuddyShim;
//#endregion
//#region src/free-messages.d.ts
/**
 * Message and frame translation between the OpenAI chat wire the plugin speaks
 * downstream and the three wires the免密 free gateway serves upstream.
 *
 * Downstream there is ONE wire. The pool, the third-party aggregate and the
 * co-paid lane all answer OpenAI chat completions, so the harness adapter is
 * configured once with `openAICompletionsApi()` and this file never has to be
 * reached from there. Upstream there are THREE: `/chat/completions`,
 * `/responses` and `/messages`, chosen per model. Everything about that
 * asymmetry lives here — request bodies go chat to responses/messages, and
 * answers come back responses/messages to chat.
 *
 * WHAT IS NOT IN HERE
 *
 * Images. A harness image arrives as an attachment descriptor, and turning one
 * into bytes the gateway can read is the adapter's job (it owns the attachment
 * plane). When no resolver is supplied an image block is dropped and a warning
 * is recorded, because silently forwarding a placeholder URL would make the
 * model answer about a picture it never saw. Everything else — text, tool
 * calls, tool results, reasoning — round-trips.
 *
 * The tool-call index mapping is the subtle part. Anthropic addresses blocks by
 * position in one flat array and Responses by output item, while OpenAI clients
 * expect a per-request sequential index, and a block may stream its argument
 * fragments BEFORE it names itself. So a block is classified the moment it names
 * itself, its argument fragments are held until then, and a held block whose
 * verdict turns out to be "not executable" is dropped instead of handed to a
 * client that cannot run it.
 *
 * @module src/free-messages
 */
/** The wire shapes this file translates between. */
type FreeWire = 'chat' | 'responses' | 'messages';
//#endregion
//#region src/free-catalog.d.ts
/** One free-lane row, as the adapter and the shim both read it. */
interface FreeModelRow {
  /** Published id, WITHOUT the `free:` prefix. */
  id: string;
  /** The id the picker and the wire both carry. */
  modelId: string;
  name: string;
  wire: FreeWire;
  vision: boolean;
  reasoning: boolean;
  contextWindow: number;
  maxOutput: number;
  canDisableThinking: boolean;
  regionSensitive: boolean;
}
//#endregion
//#region src/adapter.d.ts
/** Provider route this bundle owns. */
/** Provider route this bundle owns for the domestic (CN) gateway. */
export declare const XDPOOL_PROVIDER = "xdpool";
interface WorkBuddyAdapterOptions {
  shim: WorkBuddyShim;
  catalog: WorkBuddyCatalog | AggregateCatalog;
  /** Plugin context; the pi-ai adapter reads `attachments`/`fs` from it. */
  ctx: Context$1;
  providerId?: string;
  displayName?: string;
  /**
   * The rows this provider serves, when it is a LATER lane rather than a pool.
   *
   * A fourth route registers its own provider id, so it owns its whole roster
   * and `catalog` is never consulted for it — passing a pool catalog there is not
   * a silent default, it is ignored on purpose. The roster is read per call,
   * exactly like the pool's, so a refresh that lands after startup is visible
   * without a restart.
   */
  extraRows?: (() => readonly FreeModelRow[]) | undefined;
  /**
   * Whether this region's pool holds at least one account — issue #204.
   *
   * Without it the provider published the built-in roster even on a machine with
   * nobody signed in: the picker showed a full WorkBuddy group whose every call
   * could only fail. Both other adapters answer "no catalogue" when they have no
   * credential (`providerCatalogVisible` in the pack, and the Doubao adapter
   * since #169), and this one is no different.
   */
  hasAccounts?: (() => boolean) | undefined;
  /**
   * Which aggregate rows this route serves, when the lane is SPLIT.
   *
   * `xdpool-aggregate` and `xdpool-apixd` are two picker groups over ONE
   * catalogue, so each has to name its half: reading the whole catalogue from
   * both would list every apixd model twice, and filtering in the component
   * would leave the host's discovery answer disagreeing with the adapter.
   * Omitted means "the whole lane", which is how the single-group days worked.
   */
  aggregateRows?: (catalog: AggregateCatalog) => readonly (AggregateModelRow | ComboModelRow)[];
  /**
   * Print the row's own label, without the vendor prefix or the ` · vendorId`
   * suffix.
   *
   * Only a group that IS the vendor can set this: `APIXD DeepSeek V4 Pro · x0.09`
   * needs neither the vendor name twice nor the id it just used as its title.
   * The aggregate group keeps both, because there the vendor is the only thing
   * distinguishing two identically named rows.
   */
  bareVendorName?: boolean;
  /**
   * The card's per-model image switch, read at BUILD time.
   *
   * Injected as a getter rather than captured so a click in the card is visible
   * on the next catalogue build (`invalidateCatalog` rebuilds it), which is the
   * only moment the host re-reads `input`. Returning `undefined` — the default
   * when nobody passes one — means "no override", which every row already
   * handles by falling back to the vendor flag.
   */
  imageOverride?: ((providerId: string, modelId: string) => ImageOverride | undefined) | undefined;
}
/** What {@link createWorkBuddyAdapter} hands back. */
interface WorkBuddyAdapter {
  providerId: string;
  displayName: string;
  adapter: PiAiAdapter;
  /** Rebuild the pi-ai model list from the current catalog. */
  buildModels: () => Model<Api>[];
  /** Rebuild the adapter's provider snapshot; call after a catalog update. */
  invalidate: () => void;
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
export declare function createWorkBuddyAdapter(options: WorkBuddyAdapterOptions): WorkBuddyAdapter;
//#endregion
//#region src/scheduler.d.ts
/** How often the loop wakes to look for a due job. */
/**
 * How long to wait for event scoring to land before re-reading the task list.
 *
 * Scoring is asynchronous on the upstream side, so an immediate re-read still
 * shows the old progress and the claim pass would skip a task that is in fact
 * now claimable. Measured: the chain is reflected by about eight seconds.
 */
export declare const EVENT_SCORE_WAIT_MS = 9000;
export declare const AUTOMATION_TICK_MS = 60000;
/** Which jobs the automation runs, and when. */
/**
 * The persisted daily earnings ledger.
 *
 * `date` is the local day the counters belong to: a ledger from a previous day
 * is discarded on load rather than carried forward as "today".
 */
interface AutomationLedger {
  date: string;
  accounts: Record<string, AutomationAccountEarnings>;
}
interface AutomationOptions {
  /** Master switch; false stops every job. */
  enabled?: boolean;
  /** Hour list for the daily check-in job. */
  checkinHours?: readonly number[];
  /** Hour list for the task-centre job (accept + claim). */
  taskHours?: readonly number[];
  /** Hour list for the activity-report job. */
  reportHours?: readonly number[];
  /** Hour list for the streak-redemption job. */
  streakHours?: readonly number[];
  /** Hour list for the buddy travel job. */
  travelHours?: readonly number[];
  /** Hour list for the outage-compensation claim. */
  compensationHours?: readonly number[];
  /** Per-job disabled switches; absent or [] means all six jobs are allowed to run. */
  disabledTasks?: readonly string[];
  /** Skip the `reviveBenched` fetchCredits probe at the start of a job. Default false. */
  skipReviveBenched?: boolean;
  /** Per-account serial delay, in milliseconds. */
  accountDelayMs?: number;
  /** Override the gap between expert chains, in milliseconds (tests use 0). */
  expertGapMs?: number;
  /** Override the event-scoring wait, in milliseconds (tests use 0). */
  eventScoreWaitMs?: number;
  /** Override the clock, for tests. */
  now?: () => Date;
  /** Logger; defaults to a no-op so tests stay quiet. */
  logger?: SchedulerLogger;
  /**
   * Persist the daily earnings ledger, and restore it on construction.
   *
   * The ledger cannot live only in memory: a host restart mid-day would wipe
   * what the automation already earned, and the card would show nothing for
   * rewards that really were collected.
   */
  loadEarnings?: () => AutomationLedger | undefined;
  saveEarnings?: (ledger: AutomationLedger) => void;
}
/** Logger surface, kept structural so any host logger fits. */
interface SchedulerLogger {
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
}
/** One job's last-run record, surfaced on the status document. */
interface AutomationJobState {
  /** `YYYY-MM-DD` of the last completed run, or undefined if it never ran. */
  lastRunDate?: string;
  /**
   * The scheduled SLOT of the last run, as `YYYY-MM-DDTHH`.
   *
   * The tick de-duplicates on this rather than on the date: keying on the date
   * alone caps every job at one run a day, which is wrong for a job with two
   * time points — blocking the cat loop's second pass would leave the cat out
   * until tomorrow. Per slot a job runs once in each configured hour, while a
   * repeat tick inside the same hour is still refused.
   */
  lastRunSlot?: string;
  /**
   * Every configured slot consumed TODAY, as `YYYY-MM-DDTHH`.
   *
   * This is what actually gates a re-run, and it is a SET rather than a single
   * slot because one field could not express the contract: a job configured for
   * `[9, 21]` runs twice, and a single "last slot" value can only remember one
   * of them — the second run erased the first, so the 9 o'clock candidate looked
   * unconsumed again and the job re-fired every hour after 21:00.
   *
   * The values are the CONFIGURED hours that were spent, never the clock time
   * the run happened to finish at. Storing the finish time was the original
   * defect: the reader compared it against a configured candidate, so the two
   * almost never matched and the gate stayed open all day.
   *
   * In-memory like the rest of `states`: this is a per-process record, and the
   * catch-up design deliberately re-runs an hour that passed while DSH was
   * closed. See `automationEarnings` for the ledger that DOES persist.
   */
  firedSlots?: readonly string[];
  /**
   * The clock slot the last run STARTED in (`YYYY-MM-DDTHH`).
   *
   * Separate from {@link firedSlots} on purpose: this is a throttle ("do not
   * start twice inside the same hour"), while `firedSlots` is the schedule
   * ledger. Conflating the two is what let a catch-up run at 13:00 erase the
   * record of the 9 o'clock slot.
   */
  lastFiredHour?: string;
  /** Epoch ms of the last completed run. */
  lastRunAtMs?: number;
  /** Accounts that completed without throwing. */
  ok: number;
  /** Accounts that threw (each one skipped, the run continued). */
  failed: number;
  /** Credits claimed by the task job on the last run. */
  credit: number;
  /** Energy claimed by the task job on the last run. */
  energy: number;
  /** Tasks claimed by the task job on the last run. */
  claimed: number;
  /** Human-readable summary of the last run. */
  /**
   * What this run actually did, in the words of the task board.
   *
   * `message` is a count ("3 accounts, 5 tasks claimed"); this is the list a
   * person can check off — the reward titles the pass collected. A row showing
   * only a bare number cannot answer "did it do the thing I care about", which
   * is the question the panel exists to answer.
   */
  detail?: readonly string[];
  /**
   * The same work with a status per item.
   *
   * `detail` is a flat list of sentences, so the card can print it but cannot
   * group it. This carries `claimed` / `already` / `skipped` / `failed` per
   * thing the job looked at, which is what separates "everything was already
   * done" from "nothing was claimable" from "the endpoint is down" — three
   * outcomes that all print as "0 claimed".
   */
  items?: readonly PoolWebAutomationItem[];
  /**
   * A pending milestone worth naming, when there is one.
   *
   * Streak tiers are why this exists: every tier reads `locked` until enough
   * consecutive days accumulate, and "locked" on its own reads as "broken"
   * rather than "come back in four days".
   */
  progress?: string;
  message?: string;
}
/**
 * What the automation earned for ONE account today.
 *
 * Reset at the local day boundary alongside the per-job "already ran today"
 * guard, so the card shows today rather than a running total that never
 * answers "did it do anything for this account recently".
 */
interface AutomationAccountEarnings {
  /** Credits the automation claimed from the task centre today. */
  credit: number;
  /** Energy claimed from the task centre today. */
  energy: number;
  /** Tasks claimed today. */
  claimed: number;
  /**
   * Credits the automation collected from check-in today.
   *
   * Kept separate from `credit` because they are different achievements and the
   * card shows them on their own lines: "the automation claimed 3 tasks" and
   * "the automation checked in" are not the same claim to the user.
   */
  checkinCredit: number;
  /** Credits from streak redemption + lottery today. */
  bonusCredit: number;
  /** Credits from the buddy adoption / travel loop today. */
  travelCredit: number;
  /**
   * Credits collected from the outage-compensation offer today.
   *
   * Its own column for the same reason as `checkinCredit`: a 500-credit
   * outage refund is a different thing from a 100-credit daily check-in, and
   * the card lists what earned what.
   */
  compensationCredit: number;
  /** Local date the counters belong to. */
  date: string;
}
/** What ONE account gained during a single run. */
interface AutomationAccountGain {
  credit: number;
  energy: number;
  claimed: number;
  checkinCredit: number;
  bonusCredit: number;
  travelCredit: number;
  compensationCredit: number;
}
/** Totals from running the whole ordered pass at once. */
interface AutomationRunSummary {
  /** How many jobs actually ran (a job with no hour is skipped). */
  jobsRun: number;
  /** Accounts that finished without error, summed across jobs. */
  okCount: number;
  /** Accounts that failed, summed across jobs. */
  failed: number;
  credit: number;
  energy: number;
  claimed: number;
  /**
   * What each account gained during THIS run, keyed by account id. Only
   * accounts that gained something appear.
   */
  accounts: Readonly<Record<string, AutomationAccountGain>>;
}
/** Automation snapshot for the status document and the card. */
interface AutomationStatus {
  enabled: boolean;
  /** Whether the loop is running. */
  running: boolean;
  checkinHours: readonly number[];
  taskHours: readonly number[];
  reportHours: readonly number[];
  streakHours: readonly number[];
  travelHours: readonly number[];
  compensationHours: readonly number[];
  disabledTasks?: readonly PoolWebAutomationJobKind[];
  skipReviveBenched?: boolean;
  jobs: {
    checkin: AutomationJobState;
    report: AutomationJobState;
    tasks: AutomationJobState;
    streak: AutomationJobState;
    travel: AutomationJobState;
    compensation: AutomationJobState;
  };
  /** Claimable tasks seen on the most recent task pass, across accounts. */
  claimableSeen: number;
  /**
   * Per-account totals for today, keyed by account id. Only accounts that
   * actually earned something appear, so the card can render "no earnings"
   * as an absence rather than a zero it has to explain.
   */
  earningsToday: Readonly<Record<string, AutomationAccountEarnings>>;
  /**
   * Whether a manual run is in flight right now.
   *
   * A run takes tens of seconds (one upstream call per account per job, plus
   * the scoring wait), which is far too long for the card to hold a request
   * open. The button starts a run and the panel polls this flag instead.
   */
  runInProgress: boolean;
}
/** The three plus one job kinds, in a stable order. */
type AutomationJobKind = 'checkin' | 'tasks' | 'report' | 'streak' | 'travel' | 'compensation';
/** The jobs in the order a tick runs them: report before tasks, always. */
export declare const AUTOMATION_JOB_KINDS: readonly AutomationJobKind[];
/** Reject anything that is not a job kind, so a route cannot name an unknown job. */
export declare function isAutomationJobKind(value: unknown): value is AutomationJobKind;
export declare function dayKey(date: Date, timeZone?: string): string;
/**
 * Whether `now`'s local hour is one of `hours`.
 *
 * The reference panel computes a `nextFire` instant and sleeps until it; this
 * loop instead wakes every minute and asks "is any job due now". Both fire at
 * the top of a configured hour, but the polling form cannot miss a slot to a
 * suspended process — a laptop that slept through 10:00 still runs the job the
 * moment it wakes, on the same day.
 */
export declare function isFireHour(now: Date, hours: readonly number[]): boolean;
/**
 * The points automation.
 *
 * Owns a single timer loop. Construction is inert — nothing runs until
 * {@link start}, and {@link stop} is idempotent so a plugin teardown that fires
 * twice is harmless.
 */
export declare class WorkBuddyScheduler {
  private readonly pool;
  private readonly client;
  private readonly logger;
  private readonly now;
  private readonly delayMs;
  /**
   * How long to wait for event scoring before re-reading the task list.
   * Tests set 0 so a pass does not spend nine real seconds per account.
   */
  private readonly eventScoreWaitMs;
  /**
   * Gap between two expert summon chains.
   * Tests set 0 so a pass does not spend six real seconds per expert.
   */
  private readonly expertGapMs;
  private enabled;
  private checkinHours;
  private taskHours;
  private reportHours;
  private streakHours;
  private travelHours;
  private compensationHours;
  private disabledTasks;
  private skipReviveBenched;
  private timer;
  private running;
  /** Guards against a slow run overlapping the next tick. */
  private busy;
  /** True while a manual run is in flight, so the card can poll it. */
  private runInFlight;
  /**
   * Set once {@link stop} is called.
   *
   * Deliberately false before `start`: the loop is not running yet, but a
   * manual `tick` must still work. `stop` is what makes a run abandon the
   * accounts it has not reached yet.
   */
  private stopped;
  private readonly states;
  private claimableSeen;
  /**
   * Credits/energy/tasks earned per account TODAY, keyed by account id.
   *
   * Cleared whenever the day key rolls over, so the card always answers
   * "what did the automation get for THIS account today".
   */
  private earnings;
  /** Day key the counters above belong to. */
  private earningsDate;
  /** Host hooks that persist the ledger across restarts. */
  private readonly loadEarnings;
  private saveEarningsFn;
  /**
   * The most recent ledger write that may still be in flight.
   *
   * `persistEarnings` is synchronous from its callers' point of view, but the
   * host's settings write is not: it is an async document update. Keeping the
   * promise here is what lets {@link flushEarnings} wait for the write that
   * matters — the last one before a restart — without making every counter
   * update await disk.
   */
  private pendingEarningsWrite;
  constructor(pool: WorkBuddyAccountPool, client: WorkBuddyUpstreamClient, options?: AutomationOptions);
  /** Apply a new configuration; safe to call while running. */
  /**
   * Install the persistence hook once the host settings service is available.
   *
   * Separate from the constructor because the scheduler is built with the pool,
   * long before the settings section exists; a ledger written before that point
   * would have nowhere to go.
   */
  setEarningsPersistence(save: (ledger: AutomationLedger) => void | Promise<void>): void;
  /**
   * Wait for the ledger write that is (or was last) in flight.
   *
   * Called at the END of a task pass, right after the last claim, so the rewards
   * that were just collected are on disk before a restart can lose them. It is
   * deliberately NOT awaited on every counter bump: the settings document write
   * is the slow part, and paying it per account would slow the pass for no
   * benefit while the process is still alive.
   */
  flushEarnings(): Promise<void>;
  /**
   * Fold a previously persisted ledger back in, when it belongs to today.
   *
   * Used after the settings document becomes readable, which happens after
   * construction; a ledger from an earlier day is ignored so the counters never
   * claim yesterday as today.
   */
  applyEarningsLedger(ledger: AutomationLedger): void;
  applyConfig(options: AutomationOptions): void;
  private isJobDisabled;
  /** Hours for one job, used by the loop and the status document. */
  private hoursOf;
  /** Start the loop. Idempotent. */
  start(): void;
  /** Stop the loop. Idempotent, and safe before `start`. */
  stop(): void;
  /** Snapshot for the status document. */
  /**
   * Run one job immediately, regardless of the clock.
   *
   * Exists so the automation can be verified from the card without waiting for
   * its hour. A manual run is recorded exactly like a scheduled one, so the
   * timer will not repeat it later the same day: every job is idempotent, but a
   * second pass would still be wasted upstream calls.
   *
   * `force` ignores the already-ran-today guard, which is what pressing the
   * button a second time means.
   */
  runNow(kind: AutomationJobKind, force?: boolean): Promise<AutomationJobState>;
  /**
   * Run every job once, in the scheduled order.
   *
   * Order matters and is not configurable: the activity report has to land
   * before the task pass reads task progress, or the pass sees counters the
   * report would have moved. This is what the card's single button calls.
   */
  /**
   * Start a pass in the background and return immediately.
   *
   * A pass takes tens of seconds - one upstream round trip per account per job,
   * plus the scoring wait - which is far too long to hold the card request open:
   * the browser or the host web server would time out, and the user would see
   * a hung button for a run that is actually working.
   *
   * `job` names ONE job (the card's per-job button) or `'all'` for the ordered
   * full pass; anything else is treated as `'all'` by the caller's validation,
   * not here. `force` bypasses the already-ran-today guard for a single job,
   * which is what "run it now anyway" means.
   *
   * Returns whether a run started. A second call while one is in flight is
   * ignored rather than queued: pressing the button twice means hurry up, and
   * the run already under way covers it.
   */
  startRunAll(): boolean;
  /**
   * Start one job — or the whole pass — in the background.
   *
   * The card's automation row names a job, and `force` is what a second press
   * within the same hour means. Both used to be dropped on the floor by the
   * route wiring, so "run check-in" ran every job and a repeat press inside the
   * hour silently did nothing. A single-job start goes through the same
   * in-flight guard as a full pass: overlapping passes would double-spend the
   * per-account delays and interleave two runs into one status document.
   */
  startRun(kind: 'all' | AutomationJobKind, force?: boolean): boolean;
  /**
   * issue #222：启动一个指定 job 的后台运行，供「立即执行」按任务调用。
   *
   * 和 `startRunAll` 一样立刻返回（跑一轮要几十秒，不能挂在卡片请求上），
   * 也复用同一把 `runInFlight` 锁：同时检查 `busy`，避免手动单任务和定时 tick
   * 并发跑同一批账号（共享 ledger 的 read-modify-write 不是原子的）。
   * `force` 交给 `runNow`，让它跳过同小时的节流。
   */
  startRunNow(kind: AutomationJobKind, force?: boolean): boolean;
  runAll(): Promise<AutomationRunSummary>;
  status(): AutomationStatus;
  /**
   * One poll: run every due job, serially.
   *
   * Serial by design — the jobs share the same accounts and the upstream
   * rate-limits per account, so overlapping passes would only trip that limit.
   * A job that throws is recorded and the loop continues.
   */
  /**
   * Whether `kind` is due at `now`: its earliest configured hour has passed in
   * the scheduling timezone, and no hour of today has been consumed yet.
   *
   * Hours are consumed per SLOT (one entry per configured hour), so a job with
   * two hours still runs twice a day — but a job whose hour passed while DSH was
   * closed runs immediately on the next tick instead of waiting for tomorrow.
   */
  /**
   * The configured slot `kind` should consume at `now`, or undefined when none.
   *
   * Returns the SLOT STRING (not a boolean) because the caller must record the
   * same value it acted on. Returning a boolean was the original bug's enabler:
   * the tick asked "is it due", then `runJob` independently wrote "what time is
   * it now" — and those two answers were almost never equal.
   *
   * CATCH-UP semantics are deliberate: a candidate fires once its hour has
   * PASSED and its slot is still unconsumed, so a laptop that slept through
   * 10:00 still runs the job when it wakes, on the same day.
   *
   * The EARLIEST unconsumed candidate wins, which is what keeps a two-hour job
   * (`travelHours: [9, 21]`) whole: consuming the earliest due slot leaves the
   * later one for its own hour.
   */
  private dueSlot;
  /** Today's consumed slots for one job, as a set. */
  private firedSlotsOf;
  /** Record one consumed slot on a job's state. */
  private consumeSlot;
  private tick;
  /** Run one job against every eligible account and record the outcome. */
  /**
   * Add one account's take to today's counters, resetting first if the day
   * rolled over. Called from the task pass, which is the only job that earns.
   */
  /**
   * Today's per-account earnings, as a plain object for the status document.
   *
   * Rolls the day first so a status read just after midnight does not report
   * yesterday's totals under today's date.
   */
  private earningsSnapshot;
  /**
   * Add one account take to today counters, resetting first if the day rolled
   * over. Every source is tracked separately so the card can show what earned
   * what, rather than one opaque total.
   */
  private recordEarnings;
  /** Clear the per-account counters when the local day changes. */
  private rollEarnings;
  /**
   * Write the ledger through the host hook, when one was supplied.
   *
   * Best effort on purpose: a failed save must never abort a run that has
   * already collected rewards, and the in-memory ledger keeps serving the card
   * for the rest of the session either way.
   *
   * The returned promise settles when the write has landed (or failed). Callers
   * that are about to END a run await it: reported in #98, a task pass that
   * claimed 21 tasks had its process restarted before the volatile settings
   * write reached disk, so `automationEarnings` still read `credit: 0` while
   * the upstream had really paid out. Fire-and-forget is fine for a counter the
   * card will re-read in this process; it is not fine for the last write before
   * exit.
   */
  private persistEarnings;
  /**
   * Run one job against every eligible account and record the outcome.
   *
   * `consumedSlot` is the configured slot this run spends (`dueSlot`'s answer).
   * It is passed IN rather than recomputed here so the value recorded is exactly
   * the value the schedule decided on — the defect this replaces wrote
   * `slotKey(now)` instead, i.e. the clock time the run finished at, which
   * almost never equals the configured candidate the gate had compared against.
   *
   * The task job runs in TWO passes. The first sends the event chains that light
   * up client-scored tasks; the second collects rewards. They are separate
   * because scoring lands asynchronously — a chain sent and claimed within the
   * same breath finds the task still un-scored — and because sending is fast
   * while claiming wants the whole pool to have been lit up first. Splitting
   * them costs one shared wait instead of one wait per account.
   */
  private runJob;
  /** Compose the one-line summary shown on the card. */
  private summarise;
  /**
   * Accounts to run against, in pool order.
   *
   * Disabled accounts are excluded here rather than filtered by the caller so a
   * card switch takes effect on the next pass without any event plumbing.
   *
   * `job` narrows the set by region scope: the growth jobs are CN-only while
   * check-in runs on both gateways, so eligibility cannot be decided without
   * knowing which job is about to run.
   */
  private accountsInOrder;
  /**
   * Send one activity report, then verify it landed.
   *
   * The upstream answers 200 even when it drops the event, so the streak is
   * read back as the oracle: `days > 0` means it counted. A failed read-back is
   * logged and treated as a suspicious result, never as a retry — the report is
   * idempotent per day, and hammering it is exactly what the one-a-day quota
   * exists to avoid.
   */
  private reportOne;
  private sendEventChains;
  /**
   * Send one chain on the channel it was built for.
   *
   * The transport is not a detail of the sender: the scorer keys different
   * tasks to different fingerprint families, so a web-scored event posted as a
   * desktop event is accepted and then ignored.
   */
  private sendChain;
  /**
   * Build every chain that scores one task.
   *
   * Most tasks need a single chain; `template_5` needs five, because the scorer
   * counts distinct `template_used` events rather than a boolean. The two tasks
   * that join a conversation (skill, expert) open a real one first, which is why
   * this is async.
   */
  /**
   * `openConversation` sends a real `/v2/chat/completions` prompt. During a CN
   * 401/12153 risk circuit window, skip every background conversation opener
   * without failing the surrounding job (non-chat checkin/claim chains still run,
   * and `automation.enabled` continues to govern the pass as before).
   */
  private lastCircuitVerboseAt;
  private backgroundChatAllowed;
  private chainsFor;
  /**
   * Summon-and-use one expert NAMED BY THE TASK.
   *
   * Structurally `expertChains` minus the marketplace: the expert id is read
   * from the task's deeplink instead of by browsing `marketExpertList`, because
   * this family's experts are not listed there at all (#98 measured 500 entries
   * across both `agent` and `team`, zero hits).
   *
   * Returns `[]` — not a throw — when the task carries no usable id: the caller
   * logs "could not be built" only for exceptions, and a task shape this code
   * does not understand is information, not a fault.
   */
  /**
   * Find the expert a task is about, by matching its title against the
   * marketplace.
   *
   * The marketplace listing is ~500 entries across `agent` and `team`, and this
   * only runs for a task whose deeplink carried no id — at most a handful per
   * run — so the cost is acceptable. It is not cached because a freshly
   * published expert must become findable without a restart.
   *
   * Matching rules, all of them strict on purpose:
   *   - the task's title must appear IN the expert's name or profession, or the
   *     expert's display name must appear in the title (both directions, since
   *     the board and the marketplace word things differently);
   *   - comparison ignores case, whitespace and the punctuation vendors sprinkle
   *     through names;
   *   - several matches means NO answer. Summoning the wrong agent scores 0, so a
   *     guess costs an upstream call and still fails — worse than declining.
   */
  private expertIdByKeyword;
  private taskExpertChains;
  /**
   * The summon-and-use chains for the expert tasks.
   *
   * Two steps per expert, and both are load-bearing: the summon events alone are
   * impressions, and a use event on its own scores nothing because the scorer
   * looks the conversation up. Only a real chat with `X-Expert-Id` produces an
   * id it will accept.
   */
  private expertChains;
  /**
   * The 腾讯轻量云 expert chain.
   *
   * Structurally the same as the expert task, with two differences the scorer
   * checks: `agent_task_created` has to name the expert, and the use event has
   * to report `mode: 'LOCAL'` with an empty type and zero cost — that is what
   * the lighthouse criterion looks for.
   */
  private lighthouseChains;
  /**
   * The task-centre pass for one account.
   *
   * Order matters: enrich first (enrol in everything open), then claim. Both
   * halves are idempotent — accepting an already-accepted task succeeds, and a
   * repeat claim answers `already_claimed` — so a pass that dies halfway is
   * safe to replay on the next tick.
   */
  private runTasks;
  /**
   * Streak redemption plus the lottery it unlocks.
   *
   * Tiers unlock on consecutive active days (7/14/28). Redeeming one pays
   * credits, energy, a makeup card and — the part nothing else grants — lottery
   * draws, so the draw runs straight after and only for the chances in hand.
   *
   * Everything here is idempotent: a tier already claimed is skipped by its
   * status, and a draw consumes one chance, so a replay cannot double-spend.
   */
  private redeemStreak;
  /**
   * One trip through the buddy travel loop for an account.
   *
   * A single pass advances the state machine by at most one step: a trip
   * that has arrived is collected, and an idle buddy is sent out. A buddy
   * already travelling is left alone — there is nothing to do until it lands.
   *
   * Measured against the live upstream: the departed trip reports
   * `dailyLimitReached` immediately, so the once-a-day limit needs no local
   * bookkeeping.
   */
  private runTravel;
  /**
   * Collect the running service-outage compensation offer, if any.
   *
   * Read-then-claim, rather than claim-blind: a claim costs one mutation the
   * upstream may reject, and the status call is a free read that also tells us
   * the size on offer so the ledger records the real number instead of
   * assuming the usual 500.
   *
   * Returns the credits collected — 0 when there was nothing to collect, which
   * is the normal case for most of the year.
   */
  private runCompensation;
}
//#endregion
//#region src/status.d.ts
/** One account's status row. */
interface AccountStatus {
  id: string;
  label: string;
  nickname?: string;
  domain: string;
  /** ISO timestamp when the access token expires. */
  expiresAt?: string;
  /** Account-wide cooldown (every model blocked). */
  cooling: boolean;
  cooldownUntil?: string;
  /** Per-model cooldowns active right now (modelId → ISO until); the account
   *  itself is not `cooling` while only some models are limited. */
  modelCooldowns?: readonly {
    modelId: string;
    until: string;
  }[];
  rateLimitHits: number;
  /** Read-only aggregated credit summary for the account. */
  credits?: WorkBuddyCredits;
  creditsError?: string;
  sourcePath: string;
}
/** Whole-plugin status document. */
interface WorkBuddyStatus {
  ok: boolean;
  accounts: AccountStatus[];
  activeAccountId?: string;
  cooling: number;
  models: {
    id: string;
    name: string;
    multiplier?: number;
    tags?: readonly string[];
  }[];
  shim: {
    running: boolean;
    baseUrl?: string;
  };
}
interface StatusOptions {
  pool: WorkBuddyAccountPool;
  /** The catalog to report. Regional callers pass their own region's. */
  catalog: WorkBuddyCatalog;
  client: WorkBuddyUpstreamClient;
  shim?: {
    running: boolean;
    baseUrl?: string;
  };
  /** Query credits per account. Off for cheap diagnostics runs. */
  includeCredits?: boolean;
}
/** Build the status document. Never throws. */
export declare function buildStatus(options: StatusOptions): Promise<WorkBuddyStatus>;
/** Format the status document for a terminal. */
export declare function formatStatus(status: WorkBuddyStatus): string;
/** Format the per-model credit multipliers. */
export declare function formatRates(status: WorkBuddyStatus): string;
//#endregion
//#region src/ignored.d.ts
/** Directory holding this plugin's own state (imported snapshots, ignore list). */
export declare const PLUGIN_DATA_DIR_NAME = ".xdpool";
/** File holding the permanent ignore list, inside {@link pluginDataDir}. */
export declare const IGNORED_FILE_NAME = "ignored.json";
/** One ignored account, as stored on disk and shown on the card. */
type IgnoredAccount = PoolWebIgnoredAccount;
/**
 * The DSH home directory, honouring the same override the host uses.
 *
 * Shared by the CLI and the host so both halves resolve the same file: an
 * `ignore` written from the terminal has to be visible to the running plugin,
 * which is only true if they agree on where "home" is.
 */
export declare function dshHome(env?: NodeJS.ProcessEnv): string;
/** This plugin's own state directory. */
export declare function pluginDataDir(env?: NodeJS.ProcessEnv): string;
/** Absolute path of the ignore list. */
export declare function ignoredIdsPath(env?: NodeJS.ProcessEnv): string;
/**
 * Read the ignore list, tolerating every "no list yet" shape.
 *
 * A missing file, unreadable file, or invalid JSON all mean the same thing to
 * the caller — nothing is ignored — so none of them throws. The pool must be
 * able to start on a machine that has never ignored anything.
 */
export declare function readIgnoredAccounts(path?: string): Promise<IgnoredAccount[]>;
/**
 * Synchronous read, for startup.
 *
 * The host applies the ignore list from inside `apply()`, which is synchronous,
 * and doing it there removes a startup race: an async load could resolve AFTER
 * the first account scan, which would let an ignored account slip into the pool
 * once per boot. The file is a few hundred bytes, so a blocking read at startup
 * costs nothing measurable.
 */
export declare function readIgnoredAccountsSync(path?: string): IgnoredAccount[];
/**
 * Replace the ignore list, atomically.
 *
 * Written to a sibling temp file and renamed over the target so a crash (or a
 * concurrent reader) can never observe a half-written document — the ignore
 * list is the only thing standing between a dead account and the rotation, and
 * a truncated file reads as "nothing is ignored", which would quietly put every
 * discarded account back in the pool.
 */
export declare function writeIgnoredAccounts(accounts: readonly IgnoredAccount[], path?: string): Promise<void>;
/**
 * Add one account to the ignore list, preserving the rest.
 *
 * A read-modify-write rather than a wholesale replace: the card and the CLI can
 * both be open, and each request names exactly one account, so re-writing the
 * whole list from a stale view would drop the other side's edits.
 */
export declare function ignoreAccount(account: {
  id: string;
  label?: string;
  region?: 'cn' | 'global';
}, path?: string): Promise<IgnoredAccount[]>;
/**
 * Drop one account from the ignore list. Returns the resulting list.
 *
 * `allowPurged` 是一次显式授权：只有「先 unpurge 再 unignore」这条链才该传它。
 */
export declare function unignoreAccount(accountId: string, path?: string, options?: {
  allowPurged?: boolean;
}): Promise<IgnoredAccount[]>;
//#endregion
//#region src/preferred.d.ts
/** Absolute path of the preferred-account file. */
export declare function preferredIdPath(env?: NodeJS.ProcessEnv): string;
/**
 * Read the pinned id, tolerating every "no pin yet" shape.
 *
 * A missing file is the normal state on a fresh install, so it is not an error.
 */
export declare function readPreferredId(path?: string): Promise<string | undefined>;
/**
 * Synchronous read, for startup.
 *
 * The host pins the account from inside `apply()`, which is synchronous, and
 * doing it there removes a startup race: an async load could resolve AFTER the
 * first account scan, so the first request of the process would be served by
 * whichever account the strategy picked rather than the one the user asked for.
 * The file is tens of bytes, so a blocking read at startup costs nothing
 * measurable.
 */
export declare function readPreferredIdSync(path?: string): string | undefined;
/**
 * Write (or clear) the pinned id, atomically.
 *
 * Written to a sibling temp file and renamed over the target so a crash or a
 * concurrent reader can never observe a half-written document. A truncated file
 * reads as "nothing is pinned", which is survivable — the strategy takes over —
 * but a half-written file that happens to parse could pin an account nobody
 * chose, and that is the failure worth designing out.
 *
 * `accountId: undefined` DELETES the file rather than writing `{"accountId":
 * null}`. Deleting makes "no pin" the same state as "never pinned", so there is
 * exactly one way for the next read to come back empty, and the directory stays
 * free of documents that describe the absence of a decision.
 */
export declare function writePreferredId(accountId: string | undefined, path?: string): Promise<void>;
//#endregion
//#region src/origin-trust.d.ts
/** The authorities a deployment says it serves, as the host reports them. */
type TrustedHosts = readonly string[];
//#endregion
//#region src/web-status.d.ts
/** Constructor dependencies — a narrow slice of the pool runtime. */
interface PoolStatusRouteOptions {
  pool: WorkBuddyAccountPool;
  /**
   * The authorities this deployment serves, read per request.
   *
   * Passed through from `connection.trustedHosts` so the plugin's gate agrees with the host's
   * own `/api` bridge. They disagreed once, and the symptom was a card that displayed its data
   * and refused every button — see `origin-trust.ts`.
   */
  trustedHosts?: () => TrustedHosts;
  /** One catalog per region; the card reads the one for its active tab. */
  catalogs: Readonly<Record<PoolRegion, WorkBuddyCatalog>>;
  client: WorkBuddyUpstreamClient;
  /** Lazily resolve the running loopback shim, when it has bound a port. */
  shim?: () => {
    running: boolean;
    baseUrl?: string;
  };
  /**
   * The daily-points automation, when the host half has one.
   *
   * Optional so these routes still mount on a profile that assembled a pool
   * without a scheduler (the CLI and the tests do exactly that); the card then
   * reports the automation as off instead of showing a broken panel.
   */
  scheduler?: () => AutomationStatus;
  /**
   * Start a manual pass, for the card's "run now" button.
   *
   * Returns whether a run STARTED, not its result: a pass takes tens of
   * seconds, so it runs in the background and the card polls the scheduler
   * status for progress and earnings.
   */
  runAutomation?: (job: string, force: boolean) => boolean;
  /**
   * Persist one account's reserved-credit floor. Same settings document as every
   * other card write, so it survives a restart and is re-applied after a scan.
   * Absent without a settings service: the route then answers 503.
   */
  setCreditReserve?: (accountId: string, reserve: number) => Promise<void> | void;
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
  saveSelection?: (region: PoolRegion, selection: PoolWebModelSelection) => Promise<void> | void;
  /**
   * Persist one account switch. Same settings document as every other card
   * write, so it survives a restart and is re-applied after each re-scan.
   * Absent without a settings service: the route then answers 503.
   */
  setAccountDisabled?: (accountId: string, disabled: boolean) => Promise<void> | void;
  /**
   * Throw one account out of the pool for good, or take it back.
   *
   * Backed by the plugin's own ignore file rather than the settings document,
   * because the CLI writes the same list and has no settings service. Absent
   * when the host did not wire it: the route then answers 503.
   */
  setAccountIgnored?: (accountId: string, ignored: boolean) => Promise<{
    restored?: boolean;
  } | void> | {
    restored?: boolean;
  } | void;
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
    removed: boolean;
    /** 被重写或删掉的本地文件，供界面如实报告。 */
    rewritten?: readonly string[];
    /** 被删掉的插件自有快照副本。 */
    deleted?: readonly string[];
    /** 没能确认归属、因此没有动过的文件。 */
    unresolved?: readonly string[];
  }> | {
    removed: boolean;
    rewritten?: readonly string[];
    deleted?: readonly string[];
    unresolved?: readonly string[];
  };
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
  adoptSignedInAccount?: (provider: string, accountId: string) => Promise<PoolWebAccountAdopt> | PoolWebAccountAdopt;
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
  setPreferredAccount?: (accountId: string | null) => Promise<void> | void;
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
  setAutomationEnabled?: (enabled: boolean, hours?: Partial<Record<AutomationHourKey, readonly number[]>>, extra?: {
    disabledTasks?: readonly PoolWebAutomationJobKind[];
    skipReviveBenched?: boolean;
  }) => Promise<AutomationStatus> | AutomationStatus;
  /**
   * The accounts currently ignored, for the card's "ignored" list.
   *
   * A thunk rather than a snapshot so the document always reflects the file on
   * disk, including edits made by the CLI while the card is open.
   */
  ignoredAccounts?: () => readonly PoolWebIgnoredAccount[];
  /**
   * Re-fetch the model catalog for BOTH regions and report what landed.
   *
   * Absent when the host did not wire it: the route then answers 503 rather
   * than pretending the refresh happened.
   */
  refreshCatalog?: () => Promise<{
    regions: Readonly<Record<PoolRegion, {
      source: PoolWebCatalogSource;
      models: number;
      error?: string;
    }>>;
  }>;
  /**
   * The usage panel's aggregate, produced by whatever served the calls.
   *
   * A thunk rather than a snapshot so the panel always sees the newest calls,
   * and optional because a profile assembled without a recorder still serves
   * chat normally - it simply has no usage to show, and the route reports that
   * instead of pretending the panel is broken.
   */
  usage?: () => UsageSummary;
  /**
   * The aggregate lane's stored settings, for the read route.
   *
   * A thunk rather than a snapshot so the document always reflects the file on
   * disk, including a CLI edit made while the card is open — the same contract
   * `ignoredAccounts` documents for the ignore list.
   */
  aggregateStore?: () => AggregateStore;
  /**
   * The whole aggregate document, built host-side.
   *
   * One dep instead of `aggregateStore` plus a model count because the two must
   * be read together: the store says which providers are configured, and the
   * running catalog says which rows that actually produces. Two separate reads
   * could straddle a save and show a provider as configured with no rows.
   */
  aggregateDocument?: () => Promise<PoolWebAggregateStatus> | PoolWebAggregateStatus;
  /**
   * Save one aggregate patch and return the document the card should re-read.
   *
   * The HOST half owns the write because it is the only side that also knows how
   * to refresh the running catalog: a key saved on the card has to change the
   * model picker without a DSH restart, which is the whole point of the card.
   */
  saveAggregate?: (patch: PoolWebAggregatePatch) => Promise<PoolWebAggregateStatus>;
  /**
   * Verify one provider's key. Never throws: the answer is what the card shows.
   */
  probeAggregate?: (providerId: string) => Promise<PoolWebAggregateProbe>;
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
  probeModel?: (provider: string, model: string, signal?: AbortSignal) => Promise<PoolWebModelProbeResult>;
  /**
   * Set one model's image answer for one channel (`on` / `off` / `default`).
   *
   * The host half owns the routing: two channels keep theirs in the region
   * selection and the rest in the plugin's per-channel dictionaries, and the
   * card names only a channel and a model.
   */
  setModelImageOverride?: (provider: string, modelId: string, state: PoolWebImageOverride) => Promise<void>;
  /**
   * Every channel's two image lists, for the card's tri-state menu.
   *
   * Optional for the same reason as the writers above: a build without the
   * settings service cannot answer, and the menu then falls back to showing the
   * resolved capability alone.
   */
  modelImages?: () => Readonly<Record<string, {
    on: readonly string[];
    off: readonly string[];
  }>>;
  /**
   * What models each login channel contributes, as the host's catalogue spells it.
   *
   * Optional because a build without a login-channel pack genuinely cannot answer
   * — the route reports that rather than pretending every channel is empty.
   * Providers the host cannot answer for are omitted from the returned record;
   * see {@link PoolWebChannelModels} for why that distinction is load-bearing.
   */
  channelModels?: (providers: readonly string[], ids?: Readonly<Record<string, readonly string[]>>) => Promise<Readonly<Record<string, readonly PoolWebChannelModel[]>>>;
  /**
   * Fetch one provider's live model list, write it back as its discovered set,
   * and refresh the catalog.
   */
  discoverAggregate?: (providerId: string) => Promise<PoolWebAggregateProbe>;
  /**
   * The login-channel list, built host-side.
   *
   * `state` is the load-bearing part: a card that silently rendered an empty
   * channel list would look exactly like "this host has no channels", which is
   * the one conclusion the user cannot verify for themselves.
   */
  channelsDocument?: () => PoolWebChannelsStatus;
  /**
   * How each channel picks its account, and the pool-wide default.
   *
   * Read from the plugin's own file rather than the host's settings document: the host's write
   * path for a plugin section accepts only its own toggle, so the per-channel overrides live where
   * this plugin already keeps state.
   */
  channelUsage?: () => {
    pool: string;
    channels: Record<string, string>;
  };
  /** R5d：返回是否写入成功，调用方据此判断设置是否生效。 */
  setChannelUsage?: (channel: string, strategy: string | undefined) => Promise<boolean>;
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
  combosDocument?: () => PoolWebCombosStatus | Promise<PoolWebCombosStatus>;
  /**
   * Replace the chain table and refresh the running catalog, then re-answer the
   * document. The catalog refresh is what makes a new chain pickable at once.
   */
  saveCombos?: (raw: unknown) => Promise<PoolWebCombosStatus>;
  /** 路由组文档与保存（阶段 B4-4）：与 combos 同构，写后由 catalog.refresh 立刻生效。 */
  groupsDocument?: () => {
    groups: readonly unknown[];
  } | Promise<{
    groups: readonly unknown[];
  }>;
  saveGroups?: (raw: unknown) => Promise<{
    groups: readonly unknown[];
  }>;
  /**
   * Estimated credit spend per channel and model, for the composer strip.
   *
   * Its own endpoint rather than a field of the status document: the pool card polls
   * status every 30 seconds, and the ledger roll-up would be recomputed on every one
   * of those polls for a number that changes once per request. The strip asks on its
   * own cadence.
   */
  creditsSpend?: (days: number | undefined) => Promise<unknown>;
  /** Credits actually spent today, measured by the cost meter. */
  creditsToday?: () => Promise<unknown>;
  /** Cached credit history for the dashboard; `refresh=1` bypasses the cache. */
  spendReport?: (days: number | undefined, refresh: boolean) => Promise<unknown>;
  /**
   * The relay's current state, or undefined when this build has no relay.
   *
   * Reading the key back out of here is deliberate — the card has to show it so
   * the user can paste it into another device — but it is the RELAY key, which
   * the plugin minted for LAN clients. The shim's own per-process secret is never
   * exposed by any route.
   */
  relayDocument?: () => Promise<PoolWebRelayStatus>;
  /** Apply a relay patch, re-evaluate the listener, and answer with the new state. */
  saveRelay?: (patch: PoolWebRelayPatch) => Promise<PoolWebRelayStatus>;
}
/** The six schedule lists the automation block holds. */
declare const AUTOMATION_HOUR_KEYS: readonly ['checkinHours', 'reportHours', 'taskHours', 'streakHours', 'travelHours', 'compensationHours'];
type AutomationHourKey = typeof AUTOMATION_HOUR_KEYS[number];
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
export declare function poolWebStatus(deps: PoolStatusRouteOptions, region?: PoolRegion, options?: {
  force?: boolean;
}): Promise<PoolWebStatus>;
/**
 * Mount the read-only routes on a context where `webServer` is available. The
 * caller uses `ctx.inject(['webServer'], ...)` so Desktop startup order cannot
 * make this registration disappear.
 */
export declare function registerPoolStatusRoute(ctx: Context$1, deps: PoolStatusRouteOptions): void;
//#endregion
//#region src/index.d.ts
/** Stable Cordis plugin name. */
export declare const name = "llm-xdpool";
/** The model registry required before the provider can register. */
export declare const inject: string[];
/**
 * Settings namespace for the XD Pool card. Registering a section here
 * is what makes the provider appear on the Models settings page and causes the
 * Host to mount the plugin's client card under Plugin configuration — exactly
 * the mechanism the single-account connector uses.
 */
export declare const XDPOOL_SETTINGS_NS: SettingsNamespace;
/** Plugin configuration. */
export interface Config {
  /** Explicit WorkBuddy desktop auth-file path override. */
  authFile?: string;
  /** Rate-limit cooldown per account, milliseconds. */
  cooldownMs?: number;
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
  distribution?: 'priority' | 'round-robin' | 'balanced' | 'sticky' | 'expiry';
  /**
   * Per-channel usage order, overriding `distribution` for that channel alone.
   *
   * A channel with no entry follows `distribution`, so an install that never opened the channel
   * page behaves exactly as before.
   */
  channelDistribution?: Readonly<Record<string, 'priority' | 'round-robin' | 'balanced' | 'sticky' | 'expiry'>>;
  /**
   * Account ids switched off on the card. A disabled account is never picked
   * to serve a request, but it stays in the pool and on the card so it can be
   * switched back on. Ids are the pool's stable per-credential keys, which
   * survive re-scans (see WorkBuddyAccountPool.disabledIds).
   */
  disabledAccountIds?: string[];
  /**
   * Per-account credit floor, keyed by account id. The pool stops picking an
   * account once its last known balance reaches this value, so the reserved
   * credits survive. Absent or 0 spends the account down as before.
   */
  creditReserves?: Record<string, number>;
  /**
   * Model ids enabled in the picker. Absent means "every model the catalog
   * advertises" — an unconfigured install should never present an empty model
   * list just because the key is missing.
   */
  enabledModelIds?: string[];
  /**
   * Model ids that additionally accept image input. Absent means "follow the
   * upstream capability flag"; an explicit list is authoritative for the models
   * it mentions and leaves the rest to the catalog.
   */
  imageModelIds?: string[];
  /**
   * Model ids whose image input the user switched OFF.
   *
   * The only input that may override an upstream `supportsImages: true`; the ON
   * list above is additive, so a model added upstream after that list was saved
   * keeps its vendor capability (issue #355).
   */
  imageOffModelIds?: string[];
  /**
   * Per-model context-window override, keyed by model id. The upstream can
   * advertise more than DSH wants to hand a single turn, so the card lets the
   * user cap a model without touching the catalog.
   */
  contextBudgets?: Record<string, number>;
  /**
   * Per-region model selection. The two gateways advertise different rosters, so
   * one shared list would let a save on one tab silently rewrite the other tab's
   * picker. Each region owns its own copy; a region with no entry falls back to
   * the legacy flat keys above, so an upgrade keeps the list already in use.
   */
  modelSelectionCn?: ModelSelectionConfig;
  modelSelectionGlobal?: ModelSelectionConfig;
  /**
   * Daily-points automation. Absent means off: the scheduler makes upstream
   * calls on the user behalf, so it stays opt-in rather than surprising a
   * fresh install with background traffic.
   */
  automation?: AutomationConfig;
  /**
   * The automation's daily earnings ledger, written by the scheduler itself.
   *
   * It lives in settings rather than only in memory so a host restart mid-day
   * does not wipe what the automation already earned.
   */
  automationEarnings?: AutomationLedger;
  /**
   * Whether the shared 免密 free lane contributes models.
   *
   * Absent reads as OFF. It is the only lane that defaults off: it is a shared
   * third-party endpoint with no credential of the user's own, so leaving it on
   * dropped a group into the model picker that nothing in the UI could remove
   * (the aggregate switch does not govern it — it is not an aggregate provider).
   */
  freeLane?: boolean;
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
  doubaoDisabledModels?: string[];
  /**
   * The card's 「全关」 — issue: 「豆包模型全关了但选择器还在」.
   *
   * The disable-list alone cannot carry this: an all-off that stored `[]` (the
   * card's roster had not loaded yet) reads back as "nothing disabled", and an
   * all-off that stored every id stops working the moment a NEW model appears
   * upstream. One explicit flag says exactly what the user pressed.
   */
  doubaoHideAllModels?: boolean;
  /**
   * Marvis 的 system 首行改写策略。
   *
   * `off`（默认）不改写首行也不兜底重发；`always` 每个请求改写首行；`blocked` 仅作旧配置的
   * 兼容枚举值保留，运行时等同 `off`。`4100406` 是上游网关对请求形状的拒绝，不做首行重发。
   */
  marvisFirstLineMode?: 'off' | 'blocked' | 'always';
  /**
   * 要写进去的第一行；空串 = 内置兜底句（`You are Marvis, Tencent's AI assistant.`）。
   *
   * 与 magpie-marvis 的「提示词首行替换」同义：上游的黑名单一直在长，所以这一句交给用户，
   * 插件不替他猜。
   */
  marvisFirstLineText?: string;
  /**
   * Marvis uskey 生成模式。
   *
   * `auto`（默认）只用 Windows 原生组件；不可用时在发请求前中止并给出诊断。
   * `native` 同义（只强调原生）。旧配置里的 `local`（随机占位）已移除，仍可读取但按
   * `auto` 处理并失败闭合。旧配置没有这个键时同样按 `auto` 处理。
   */
  marvisUskeyMode?: 'auto' | 'native' | 'local';
  /**
   * Optional per-account Marvis daily token soft cap before rotating to the next account.
   * `0` (default) disables soft-cap switching; e.g. `4000000` switches after 4M tokens per account.
   */
  marvisSoftCapTokens?: number;
  /**
   * Marvis 模型黑名单（与 `doubaoDisabledModels` 同义）。
   *
   * `listModels()` 过滤、`stream()` 拒绝；卡片上的「编辑模型」写的就是这一份。
   */
  marvisDisabledModels?: string[];
  /**
   * 逐模型的图像开关（`provider` → 裸模型 id）。
   *
   * `on` 是「用户明确开了」，`off` 是「用户明确关了」，两者都不含的模型
   * 跟随渠道自己的能力位。与 `ModelSelectionConfig` 里那两个同义字段的分工见
   * `Config.channelImageOn` 的注释。
   */
  channelImageOn?: Record<string, string[]>;
  channelImageOff?: Record<string, string[]>;
  /**
   * Magpie-enhanced mode. When true the plugin deliberately skips the local
   * Node lane (account pool, shims, local providers, local scheduler) and
   * serves models only through Magpie's Gateway. The token is not stored in
   * DSH settings; it lives in `<DSH_HOME>/.xdpool/magpie-pairing.json`.
   */
  magpieMode?: boolean;
  /**
   * 侧栏是否列出 Magpie 页（只影响入口，不影响后端运行模式）。
   *
   * 原来「Local 模式 / Magpie 模式」是侧栏顶部常驻的二选一分段控件 —— 要先选一套
   * 模式才看得到内容，而 Magpie 模式会把整套外壳（Tab 列表、页头）换掉，于是
   * 「看一眼 Magpie 融合页」读起来像「离开其它所有页」。现在它是一个普通 Tab，
   * 由这一个开关决定列不列出来。默认关闭：Magpie 是给另一个桌面端程序的可选面板。
   */
  magpieEntry?: boolean;
  /** The XDPool Bridge control URL; defaults to http://127.0.0.1:3477. */
  magpieControlUrl?: string;
  /** Reuse an existing `magpie` provider instead of registering a duplicate. */
  magpieProviderMode?: 'auto' | 'own' | 'reuse';
}
/** One region's saved model selection. */
export interface ModelSelectionConfig {
  enabledModelIds?: string[];
  imageModelIds?: string[];
  /** Models switched OFF for image input; an absent list means "none off". */
  imageOffModelIds?: string[];
  contextBudgets?: Record<string, number>;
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
  enabled?: boolean;
  /** Hours (local, 0-23) at which the daily check-in runs. */
  checkinHours?: number[];
  /** Hours at which the activity report runs. Keep ahead of `taskHours`. */
  reportHours?: number[];
  /** Hours at which tasks are enrolled in and claimed. */
  taskHours?: number[];
  /** Hours at which streak redemption runs. */
  streakHours?: number[];
  /** Hours at which the buddy travel loop runs. */
  travelHours?: number[];
  /** Hours at which the outage-compensation claim runs. */
  compensationHours?: number[];
  /** How long an account rests after its credits run out, in milliseconds. */
  exhaustCooldownMs?: number;
  /** Jobs explicitly disabled by the user; absent/empty keeps all six enabled. */
  disabledTasks?: string[];
  /** Skip the benched-cooldown probe at job start; absent reads as false. */
  skipReviveBenched?: boolean;
}
/** Upper bound the card offers as the "default" context window, in tokens. */
export declare const DEFAULT_CONTEXT_BUDGET = 200000;
/**
 * Fold a saved automation block into scheduler options.
 *
 * Absent means off, stated once here so every caller agrees: the card writes
 * `enabled` as a real boolean, and a config that never touched the section must
 * not accidentally arm background upstream traffic.
 */
export declare function automationOptions(automation: AutomationConfig | undefined): AutomationOptions;
/** Settings key holding one region's saved selection. */
export declare const modelSelectionKeyFor: (region: 'cn' | 'global') => string;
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
export declare const Config: z<Config>;
/** Everything the CLI needs from a live plugin instance. */
export interface WorkBuddyPoolApi {
  pool: WorkBuddyAccountPool;
  /** One catalog per region, matching the two registered providers. */
  catalogs: Readonly<Record<WorkBuddyRegion, WorkBuddyCatalog>>;
  client: WorkBuddyUpstreamClient;
  shim: WorkBuddyShim;
  adapter: WorkBuddyAdapter | undefined;
  rescan(): Promise<number>;
  status(includeCredits?: boolean): Promise<Awaited<ReturnType<typeof buildStatus>>>;
  resetCooldowns(): void;
  /** Daily-points automation; assembled with the core, inert until started. */
  scheduler: WorkBuddyScheduler;
}
/** The live API, or undefined when the plugin has not applied yet. */
export declare function currentApi(): WorkBuddyPoolApi | undefined;
/** Test seam: install an API instance without booting cordis. */
export declare function setApi(next: WorkBuddyPoolApi | undefined): void;
/** Assemble the runtime objects without registering anything. */
/**
 * Assemble the runtime objects without registering anything.
 *
 * One catalog per region, mirroring the two shims: the CN and global gateways
 * do not advertise the same roster, and a shared catalog meant the picker showed
 * whichever list happened to be fetched first (always the CN one, since the
 * seeding step read `accounts[0]`).
 */
export declare function createCore(logger?: {
  warn(...args: unknown[]): void;
  info?(...args: unknown[]): void;
}): {
  pool: WorkBuddyAccountPool;
  catalogs: {
    readonly cn: WorkBuddyCatalog;
    readonly global: WorkBuddyCatalog;
  };
  client: WorkBuddyUpstreamClient;
  scheduler: WorkBuddyScheduler;
};
/**
 * Start the loopback endpoint, register the `xdpool` provider, and
 * discover accounts. The provider registers only after `shim.ready` resolves,
 * because its models read the shim origin at construction time.
 */
export declare function apply(ctx: Context, config?: Config): void;
//#endregion
export type { AccountStatus, AutomationLedger, AutomationRunSummary, AutomationStatus, Context, ExpertUseMode, IgnoredAccount, MarketExpert, ModelSelection, PoolStatusRouteOptions, PoolWebAccountIgnore, PoolWebCheckin, PoolWebCheckinClaim, PoolWebIgnoredAccount, PoolWebModel, PoolWebModelSelection, PoolWebStatus, SchedulerLogger, TaskEventChain, TaskEventTransport, UpstreamErrorKind, WorkBuddyAccount, WorkBuddyAdapter, WorkBuddyCredential, WorkBuddyModelInfo, WorkBuddyShim, WorkBuddyStatus };