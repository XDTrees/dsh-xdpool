/**
 * Loopback OpenAI-compatible endpoint with multi-account failover.
 *
 * The pi-ai provider points here. Each chat request acquires an account from
 * the pool; when the upstream answers with a rate limit, the shim cools that
 * account down, takes the next one, and retries in the same request — so a
 * `429 soft_rate` never reaches the user as a turn failure.
 *
 * Security model (Host/Origin loopback checks, constant-time bearer compare,
 * random port, in-process secret, body cap, error→status mapping) follows
 * corrinehu/dsh-workbuddy-connect (MIT, Copyright (c) 2026 Corrine Hu), which
 * designed and validated it.
 *
 * @module dsh-xdpool/shim
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Readable, Transform } from 'node:stream'
import type { WorkBuddyAccount, WorkBuddyAccountPool } from './accounts.ts'
import type { WorkBuddyCatalog } from './catalog.ts'
import { parseRateLimitReset, WorkBuddyUpstreamClient, type ChatStreamResult, type UpstreamErrorKind, type WorkBuddyRegion } from './upstream.ts'
import {
  channelRescueForceNeutralHead,
  channelRescueForceSystemHead,
  channelRescuePerturbFingerprints,
} from './wb-channel-rescue.ts'
import {
  isRiskChatSessionRefusal,
  isWorkBuddyPoolBreakerOpen,
  recordWorkBuddyPoolRevocation,
  tripWorkBuddyRiskCircuit,
  workBuddyPoolBreakerRemainingMs,
  WORKBUDDY_RISK_CIRCUIT_WINDOW_MS,
} from './workbuddy-risk-circuit.ts'
import {
  hasPositiveRevocationWording,
  isBareWorkBuddy401,
  isDeterministic12153,
} from './workbuddy-auth-policy.ts'
import { compactWithSummary, estimateMessagesTokens, hardTruncate, type ChatMessage } from './context-budget.ts'
import { AggregateError, forwardAggregateStreamed, resolveAggregateProvider, type AggregateCatalog, type SseEvent } from './aggregate.ts'
import { parseProviderModelId } from './providers.ts'
import {
  COMBO_CHANNEL,
  comboChain,
  isComboId,
  isComboRow,
  resolveComboMember,
  type ComboMember,
  type ComboModelRow,
  type HostModelRow,
} from './combos.ts'
import type { AggregateStore } from './store.ts'
import { recordDecision, type RouteStep } from './routing-trace.ts'
import { paidAlternativeFor } from './siblings.ts'
import { inspectSseFrame, StreamTracker, type UsageRecorder } from './stats.ts'
import {
  bufferedFramesToCompletion,
  createTurnAccumulator,
  drainSsePayloads,
  foldPayload,
  sseFrameSpan,
  turnToCompletion,
  wantsNonStreaming,
} from './non-streaming.ts'
import { FREE_CHANNEL, FREE_MODEL_PREFIX } from './free-catalog.ts'
import { ChannelRequestError, type ChannelLane } from './channel-lane.ts'
import { sessionIdFromHeaders, type SessionRouteBook } from './session-route.ts'
import { verboseEvent } from './verbose-log.ts'
export interface ShimLogger {
  info?(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}
export interface WorkBuddyShim {
  ready: Promise<void>
  baseUrl(): string
  token(): string
  /**
   * Everything the gateway could serve, with display names.
   *
   * The card's model picker reads this; `/v1/models` maps the same entries down
   * to ids. One source so the card cannot offer a model the gateway then refuses.
   */
  roster(): Promise<readonly GatewayModelEntry[]>
  close(): Promise<void>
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
export interface GatewayModelEntry {
  id: string
  name: string
  source: string
}
/**
 * The namespace the gateway lists POOL rows under.
 *
 * The listing already speaks three prefixes — `combo:<slug>` for a chain,
 * `free:<model>` for the keyless lane, and a composite `providerId/modelId` for
 * every aggregate row — and only the pool's own models were listed bare. A
 * client reading `/v1/models` therefore could tell three lanes apart and could
 * not tell the fourth from anything else, which is the opposite of what a
 * listing is for.
 *
 * A prefix rather than a slash, because the slash IS the aggregate
 * discriminator: `parseProviderModelId` splits on the first `/`, so a prefixed
 * id spelled with a slash would be read as an aggregate row and sent to the
 * wrong lane.
 *
 * `buddy:` because that is what this lane is. `REGISTERED_CHANNELS` in
 * `channels.ts` gives `buddy` to WorkBuddy 国内版 (`copilot.tencent.com`) and
 * `workbuddy` to 国际版, and the relay is wired to `shims.cn` — the domestic
 * pool. Naming the lane after the vendor rather than after the mechanism keeps it
 * consistent with every channel row the gateway lists, and it leaves `workbuddy:`
 * free for the international pool whenever `shims.global` is exposed too.
 *
 * Bare pool ids keep being accepted. Clients configured before this existed are
 * not broken by it; they are just no longer the only way to say it.
 */
export const POOL_MODEL_PREFIX = 'buddy:'
/**
 * The lane this shim's pool rows belong to, spelled the way the channel registry
 * spells it. Exported so the card and the channel listing can agree on which
 * channel ids the pool already covers instead of each keeping its own list.
 */
export const POOL_LANE_CHANNEL_ID = 'buddy'
/**
 * Prefixes reserved for lane routing. A channel must not be listed under one of
 * these, because its rows would then be indistinguishable from the lane that
 * owns the prefix.
 */
export const RESERVED_MODEL_PREFIXES: readonly string[] = [
  POOL_MODEL_PREFIX,
  FREE_MODEL_PREFIX,
  `${COMBO_CHANNEL}:`,
]
/**
 * Whether one channel id is already spoken for by a lane.
 *
 * The pool-owned ids are the interesting case rather than an accident: `buddy`
 * and `workbuddy` ARE account pools this plugin serves itself, so listing them
 * again as channels would offer the same models twice under two routes.
 */
export function channelListableAsRows(
  channelId: string,
  poolOwned: ReadonlySet<string> = new Set([POOL_LANE_CHANNEL_ID]),
): boolean {
  if (poolOwned.has(channelId)) return false
  return !RESERVED_MODEL_PREFIXES.includes(`${channelId}:`)
}
/**
 * Everything the aggregate lane needs to answer one request.
 *
 * Optional on {@link WorkBuddyShimOptions} because most shims are pool-only: the
 * CLI and the tests never build an aggregate catalog, and making them supply one
 * would mean threading an argument nobody reads.
 */
export interface AggregateLaneOptions {
  /** The rows currently offered, keyed by composite `providerId/modelId`. */
  catalog: AggregateCatalog
  /** Where the stored settings come from, re-read per request. */
  readStore: () => AggregateStore
  /**
   * Key tails this shim may use — `xd apixd`'s one shim per selling group.
   *
   * A reader rather than a value: a lane can be rebound (a key replaced, a group
   * deleted) while the shim keeps running, and the check must see the current
   * binding. Absent means "no scope", which is every other lane.
   */
  onlyKeyTails?: () => readonly string[] | undefined
}
export interface ExtraLaneOptions {
  /**
   * The免密 free lane: which rows exist right now, and where to send a turn.
   *
   * The row reader is consulted per request, exactly like the pool's catalog —
   * a roster that refreshed after startup must be servable without a restart.
   */
  free: ExtraLaneSource
}
export interface ExtraLaneSource {
  /**
   * The rows this lane offers.
   *
   * `name` is the human-facing display name the free catalog already keeps (a
   * raw upstream id is deliberately never shown to a picker); it is optional
   * here because the lane's own contract only ever needed the ids, and the
   * gateway's model picker is the first consumer that wants the label too.
   */
  current: () => readonly { modelId: string; id: string; name?: string }[]
  /**
   * Run one turn, handing back the frames to write.
   *
   * The source owns the whole upstream conversation — the session identity, the
   * wire conversion, the tool bookkeeping — and returns chat-wire SSE payloads,
   * because that is the only wire this shim's caller speaks.
   */
  run: (options: {
    modelId: string
    body: string
    signal: AbortSignal
    onFrame: (payload: string) => void
  }) => Promise<unknown>
}
export interface WorkBuddyShimOptions {
  pool: WorkBuddyAccountPool
  client: WorkBuddyUpstreamClient
  catalog: WorkBuddyCatalog
  logger?: ShimLogger
  /**
   * Restrict this shim to one gateway. Two shims run side by side — one
   * per region — and each must only ever draw accounts that belong to its
   * own gateway. Absent means "every account" (a single-region deployment).
   */
  region?: WorkBuddyRegion
  /** Max accounts to try per request before giving up. */
  maxAttempts?: number
  /**
   * Where per-call usage goes.
   *
   * Optional so the CLI and the tests can run a shim with no dashboard: they
   * assemble a pool without a panel, and forcing a recorder on them would mean
   * threading an argument nobody reads.
   */
  usageRecorder?: UsageRecorder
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
  hostRows?: () => Promise<readonly HostModelRow[]>
  /**
   * The second lane: providers the user holds a key for.
   *
   * Attached to the CN shim only. The aggregate lane is gateway-independent — it
   * has no region to filter by — so running it on both shims would expose the
   * same models twice under two provider ids, and a user who picked one would
   * have no way to tell which they were using.
   */
  aggregate?: AggregateLaneOptions
  /**
   * The third and fourth lanes: the pooled免密 gateway and the sealed co-paid
   * relay.
   *
   * Also CN-shim-only, for the aggregate lane's reason plus one of their own: a
   * second copy under the global provider id would list every model twice and
   * give the user two names for one lane.
   */
  extra?: ExtraLaneOptions
  /**
   * The fifth lane: the 扫码登录 channels, reached through the host's own LLM
   * seam rather than a socket this plugin owns.
   *
   * CN-shim-only for the aggregate lane's reason — a second copy under the
   * global provider id would list every channel twice — and the relay is wired to
   * this shim, so this is also the only shim the LAN gateway can see.
   */
  channels?: ChannelLane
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
  lanModels?: () => readonly string[] | undefined
  /**
   * Where one conversation's serving route is remembered.
   *
   * Optional like `usageRecorder`, and for the same reason: the CLI and the
   * tests run a shim with no panel, and threading an argument nobody reads would
   * only be noise. When absent, nothing about a request's behaviour changes —
   * only the readout the composer chip draws is missing.
   */
  sessionRoutes?: SessionRouteBook
}
const REQUEST_BODY_LIMIT = 64 * 1024 * 1024
/**
 * Marked by the LAN relay on every request it forwards.
 *
 * Defined here rather than in `relay.ts` because the shim has to READ it, and
 * `relay.ts` already depends on this module — importing back would be a cycle.
 *
 * It is also the only safe way to scope the gateway allowlist. This one process
 * serves two very different callers: the host's own adapter (so every model
 * DSH's picker offers, and every turn the user has in chat) and, through the
 * relay, whatever device on the LAN holds the key. Gating the shim outright
 * would gate the user's own chat with it; gating on this header restricts the
 * LAN surface and leaves the host untouched.
 */
export const RELAY_HOP_HEADER = 'x-xdpool-relay-hop'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])
/**
 * How long one chain member may hold the request before it is given up on.
 *
 * The caller's own signal covers "the user cancelled", not "this provider decided
 * to keep the socket open". Without a per-member deadline a single non-answering
 * upstream blocks the request forever, and the chain's whole purpose — try the
 * next member — never runs.
 *
 * 180s is the value the reference router settled on: long enough for a slow
 * reasoning model to emit its first token, short enough to give up inside one
 * turn rather than leaving the user staring at a spinner.
 */
const MEMBER_TIMEOUT_MS = 180_000

/**
 * When a rate-limited account should be tried again.
 *
 * The reset the upstream NAMES wins, because that is the window it is enforcing
 * (the international build's token allowance resets a day after it opens, and
 * only the refusal ever says so). `Retry-After` is the fallback for a gateway
 * that answers a bare 429, and no answer at all leaves the pool's short cooldown
 * in charge.
 */
function rateLimitResetAt(result: { message: string; retryAfterMs?: number }): number | undefined {
  const named = parseRateLimitReset(result.message)
  if (named !== undefined) return named
  return result.retryAfterMs === undefined ? undefined : Date.now() + result.retryAfterMs
}

/**
 * A wait, short and human: `~35s`, `~42m`, `~3h`.
 *
 * Rounded DOWN on purpose — "~42m" must never promise more than what is left —
 * and capped at hours because a day-scale wait is better said in hours than in
 * a four-digit minute count.
 */
function formatRetryIn(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return `~${String(Math.max(1, Math.floor(ms / 1000)))}s`
  if (minutes < 60) return `~${String(minutes)}m`
  return `~${String(Math.floor(minutes / 60))}h`
}

/** HTTP status each upstream failure class surfaces as. */
const KIND_STATUS: Readonly<Record<UpstreamErrorKind, number>> = {
  hard_credit: 402,
  soft_rate: 429,
  session_dead: 401,
  // The upstream's own status: the account is flagged, and a client must not read this as
  // "your key is wrong" and retry with the same credential forever.
  risk_blocked: 403,
  not_found: 502,
  server: 502,
  channel_reject: 400,
  client: 400,
}
/**
 * HTTP status for each "no account available" reason.
 *
 * The reason is already a complete diagnosis — `unavailableReason` separates
 * cooling from a drained reserve from a switched-off account from an empty pool
 * — and each of those needs a different user action. Flattening them into one
 * status throws that away: 401 universally reads as "invalid API key", so a
 * reserve or a disabled account sent the reader to re-authenticate over a
 * setting they had chosen themselves (#115).
 *
 * A reason this table does not know falls back to 503 at the call site rather
 * than 401: "this lane cannot serve you right now" is a true statement about an
 * unfamiliar state, while "bad key" is a specific and probably false one.
 */
const REASON_STATUS: Readonly<Record<string, number>> = {
  cooling: 429,
  session_dead: 401,
  reserve: 402,
  disabled: 403,
  empty: 503,
  // No blocking cause in the pool, so the failure is elsewhere — the upstream
  // answered nothing usable. 502 rather than 503 so the six stay distinct.
  none: 502,
}
function hostnameOfHost(host: string): string {
  let hostname = host.trim().toLowerCase()
  if (hostname.startsWith('[')) {
    const end = hostname.indexOf(']')
    return end === -1 ? hostname : hostname.slice(0, end + 1)
  }
  const colon = hostname.lastIndexOf(':')
  if (colon !== -1 && /^\d+$/.test(hostname.slice(colon + 1))) hostname = hostname.slice(0, colon)
  return hostname
}
/** Host must name loopback; drops DNS-rebinding attempts before routing. */
function hostIsLoopback(host: string | undefined): boolean {
  if (host === undefined || host.trim() === '') return false
  return LOOPBACK_HOSTS.has(hostnameOfHost(host))
}
/** A present Origin must be loopback; non-browser clients send none and pass. */
function originIsLoopback(origin: string | undefined): boolean {
  if (origin === undefined || origin.trim() === '') return true
  try {
    const { hostname } = new URL(origin)
    return LOOPBACK_HOSTS.has(hostname) || hostname === '::1'
  } catch {
    return false
  }
}
/** Chat POSTs must carry a JSON body type (blocks simple-request CSRF). */
function isJsonContentType(req: IncomingMessage): boolean {
  const type = req.headers['content-type']
  return typeof type === 'string' && type.trim().toLowerCase().startsWith('application/json')
}
function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
  res.end(payload)
}
function writeOpenAIError(res: ServerResponse, status: number, kind: string, message: string): void {
  writeJson(res, status, { error: { message, type: kind, code: kind } })
}
/** True when an upstream failure body means the request overran the model's
 *  context window (OpenAI `context_length_exceeded`, WorkBuddy code 11115 /
 *  "input length too long"). The shim answers it by compacting the conversation
 *  in place and retrying once; see `recoverFromContextOverrun`. */
function isContextTooLong(body: string): boolean {
  if (body.includes('context_length_exceeded')) return true
  if (body.includes('input length too long')) return true
  if (body.includes('"code":11115')) return true
  if (/exceeds?\s+(the\s+)?(model\s+)?context\s+(window|limit)/iu.test(body)) return true
  return false
}
/**
 * A content-free description of a request, for the log when the upstream
 * rejects it.
 *
 * `model_param_invalid` arrives with an EMPTY `param` field, so the error alone
 * says nothing about which parameter was rejected — the user is left with "the
 * request parameters do not meet the current model requirements" and no way to
 * act. Recording the shape (top-level keys, message count by role, tool count,
 * approximate prompt size) makes such a rejection diagnosable from the log.
 *
 * Deliberately SHAPE ONLY: no message content, no tool schemas, no tokens. It
 * ends up in a log file, and the conversation it describes is the user's.
 */
function requestShape(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const keys = Object.keys(parsed).sort()
    const messages = Array.isArray(parsed['messages']) ? parsed['messages'] as unknown[] : []
    const byRole = new Map<string, number>()
    let chars = 0
    for (const entry of messages) {
      if (typeof entry !== 'object' || entry === null) continue
      const message = entry as Record<string, unknown>
      const role = typeof message['role'] === 'string' ? message['role'] : '?'
      byRole.set(role, (byRole.get(role) ?? 0) + 1)
      // Approximate only; the point is the ORDER of magnitude.
      chars += JSON.stringify(message['content'] ?? '').length
    }
    const roles = [...byRole.entries()].map(([role, n]) => `${role}:${n}`).join(' ')
    const tools = Array.isArray(parsed['tools']) ? parsed['tools'].length : 0
    return `keys=[${keys.join(' ')}] messages=${messages.length}${roles === '' ? '' : ` (${roles})`} `
      + `tools=${tools} contentChars=${chars}`
  } catch {
    return 'body was not parseable JSON'
  }
}
/**
 * Stable identity of the conversation a request belongs to, for `sticky`.
 *
 * The FIRST user message is the key: it is the one part of the body that does
 * not change as the history grows, so every turn of a conversation hashes the
 * same way while a new chat (with a different opening message) hashes
 * differently. Hashing rather than storing the text keeps conversation content
 * out of the pool's memory.
 *
 * Two conversations that open with the exact same message share an account —
 * rare, and harmless: it only means they share one account's prompt cache.
 */
function conversationKeyOf(raw: string): string | undefined {
  try {
    const parsed = JSON.parse(raw) as { messages?: unknown }
    if (!Array.isArray(parsed.messages)) return undefined
    for (const entry of parsed.messages) {
      if (typeof entry !== 'object' || entry === null) continue
      const message = entry as Record<string, unknown>
      if (message['role'] !== 'user') continue
      const content = typeof message['content'] === 'string'
        ? message['content']
        : JSON.stringify(message['content'] ?? '')
      return createHash('sha256').update(content).digest('hex').slice(0, 32)
    }
    return undefined
  } catch {
    return undefined
  }
}
function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > REQUEST_BODY_LIMIT) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}
export function createWorkBuddyShim(options: WorkBuddyShimOptions): WorkBuddyShim {
  const { pool, client, catalog, usageRecorder } = options
  const region = options.region
  const logger = options.logger
  const aggregate = options.aggregate
  const extra = options.extra
  const channels = options.channels
  const lanModels = options.lanModels
  const sessionRoutes = options.sessionRoutes
  const maxAttempts = options.maxAttempts ?? 8
  // Per-process secret. The adapter resolves this as the OpenAI apiKey; the
  // shim never forwards it, because the real token comes from the pool.
  const SHARED_SECRET = randomBytes(32).toString('base64url')
  function bearerOk(req: IncomingMessage): boolean {
    const header = req.headers.authorization
    if (typeof header !== 'string') return false
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (match === null) return false
    const a = Buffer.from(match[1] as string)
    const b = Buffer.from(SHARED_SECRET)
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
  }
  const server: Server = createServer((req, res) => {
    void handle(req, res)
  })
  /**
   * The conversation this request belongs to, from the session-affinity header.
   *
   * Read ONCE per request and carried down, rather than re-read at each record
   * site: the header is on the incoming request, and several record sites run
   * after the response has begun, where `req` is no longer a natural argument.
   *
   * `undefined` is the honest answer for a caller that sends no session header —
   * a LAN client, a direct `curl` against the shim, or a host generation that
   * predates the affinity flag. Nothing downstream may treat that as an error.
   */
  function sessionOf(req: IncomingMessage): string | undefined {
    return sessionIdFromHeaders(req.headers as Readonly<Record<string, string | string[] | undefined>>)
  }
  /**
   * Remember which channel and account served one conversation.
   *
   * Called at the point a call is CONFIRMED served, never at selection time: a
   * gateway that 429s the account the pool just picked has not served anything,
   * and writing it here would make the chip report an account the user never
   * actually ran on. No-op without a book or a session id, so both optional
   * inputs stay genuinely optional.
   */
  function noteSessionRoute(
    sessionId: string | undefined,
    served: { channel: string; region?: string | undefined; model: string; account?: string | undefined },
  ): void {
    if (sessionRoutes === undefined || sessionId === undefined) return
    sessionRoutes.record({
      sessionId,
      channel: served.channel,
      region: served.region ?? '',
      model: served.model,
      account: served.account ?? '',
      at: Date.now(),
    })
  }
  /**
   * 为这一轮请求拿一个账号。
   *
   * `sessionId` 来自请求的亲和头。会话被强制指定过账号且那个账号当前可用时，
   * 直接用它 —— 用户要的是「指定」而不是「建议」。判定可用的门与
   * `pool.acquire` 一致：没被关掉、凭据没死、没在账号级冷却、没在这个模型上
   * 冷却、没停在积分保留额之下（无余额读数照旧可用）；地区也必须对得上
   * （这个 shim 只服务自己那一边）。停在保留额之下的固定账号，用它自己的
   * 凭据当次确认零价才放行。
   *
   * 任一门不过就**回退普通选号**（fail-open），pin 本身留在账本里：
   * 一个过期或暂不可用的 pin 不该把会话卡死。
   * 回退后实际用的号照旧由 `noteSessionRoute` 记账，面板看到的是真值。
   *
   * `conversationKey` 只传给普通选号路径；指定账号优先于粘住会话。
   */
  async function acquireForRequest(
    modelId: string | undefined,
    sessionId: string | undefined,
    conversationKey: string | undefined,
    signal: AbortSignal,
    excludeAccountIds?: ReadonlySet<string>,
  ) {
    const pinnedId = sessionId === undefined ? undefined : sessionRoutes?.pinned(sessionId)
    /** 已为固定账号查过价的 id：后续批次不再重复查它，也不替它改判。 */
    let pricedPinnedId: string | undefined
    if (pinnedId !== undefined && !excludeAccountIds?.has(pinnedId)) {
      const now = Date.now()
      const pinned = pool.list(region).find(account => account.id === pinnedId)
      if (pinned !== undefined
        && !pool.isDisabled(pinned.id)
        && (pinned.credentialDeadUntilMs ?? 0) <= now
        && pinned.cooldownUntilMs <= now
        && (modelId === undefined || (pinned.modelCooldowns[modelId] ?? 0) <= now)) {
        // A pin orders the accounts that can serve this request; it is not a
        // licence to spend one parked under the credit reserve the user set.
        // The same rule as `available()`: no balance reading stays in play.
        if (!pool.isReserved(pinned.id)) {
          return { account: pinned, reserveExempt: new Set<string>() }
        }
        // Held back only by its reserve: confirm the live zero price on THIS
        // account's own credential, never on a sibling's. Not zero (paid,
        // unknown, missing, failed read) keeps its reserve, and the request
        // falls through to ordinary selection below.
        if (modelId !== undefined) {
          const pricingSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)])
          if (await zeroPricedHere(pinned, modelId, pricingSignal)) {
            return { account: pinned, reserveExempt: new Set<string>([pinned.id]) }
          }
          pricedPinnedId = pinned.id
        }
      }
    }
    // Try ordinary eligible accounts first: a reserve on another account must
    // never put a catalog request on the healthy account's critical path.
    const ordinary = await pool.acquire(modelId, region, conversationKey, undefined, excludeAccountIds)
    const reserveExempt = new Set<string>()
    if (ordinary !== undefined || modelId === undefined || signal.aborted) {
      return { account: ordinary, reserveExempt }
    }
    // Pricing is credential-specific (including enterprise identity). Confirm
    // each eligible held account separately, never granting a pool-wide bypass.
    const now = Date.now()
    const held = pool.list(region).filter(account => pool.isReserved(account.id)
      && account.id !== pricedPinnedId
      && !excludeAccountIds?.has(account.id)
      && !pool.isDisabled(account.id) && (account.credentialDeadUntilMs ?? 0) <= now
      && account.cooldownUntilMs <= now && (account.modelCooldowns[modelId] ?? 0) <= now)
    const pricingSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)])
    await Promise.all(held.map(async account => {
      if (await zeroPricedHere(account, modelId, pricingSignal)) reserveExempt.add(account.id)
    }))
    if (signal.aborted) return { account: undefined, reserveExempt }
    return { account: await pool.acquire(modelId, region, conversationKey, reserveExempt, excludeAccountIds), reserveExempt }
  }
  /**
   * Whether `account`'s OWN credentials report the requested model at zero
   * credits right now. Only explicit zero on this model is sufficient; static
   * fallbacks, stale catalogs, promotional badges and unknown prices are not.
   * A failed read keeps THIS account's reserve; others can still work.
   */
  async function zeroPricedHere(account: WorkBuddyAccount, modelId: string, pricingSignal: AbortSignal): Promise<boolean> {
    try {
      const models = await client.fetchModels(account.credential, pricingSignal)
      const price = models.find(model => model.id === modelId)?.creditMultiplier
      logger?.info?.(`dsh-xdpool: reserve pricing model=${modelId} region=${region ?? 'any'} price=${price ?? 'unknown'} exempt=${!pricingSignal.aborted && price === 0}`)
      return !pricingSignal.aborted && price === 0
    } catch {
      logger?.info?.(`dsh-xdpool: reserve pricing unavailable model=${modelId} region=${region ?? 'any'} aborted=${pricingSignal.aborted}`)
      return false
    }
  }
  /**
   * "The same model has a paid row" sentence for a 429 body, or undefined.
   *
   * Reads the catalog the shim was built with, so the hint names a row this
   * gateway ACTUALLY serves — a CN-only id in a global 429 would be worse than
   * no hint at all. Absent when the cooling model is itself paid, or when the
   * family has no priced twin.
   */
  function paidTwinHint(modelId: string): string | undefined {
    const models = catalog.current()
    const model = models.find(candidate => candidate.id === modelId)
    if (model === undefined) return undefined
    const twin = paidAlternativeFor(model, models)
    if (twin === undefined) return undefined
    return `${twin.id} is the same model on a paid row (x${twin.multiplier.toFixed(2)} credits) `
      + 'and is rate-limited separately; switch to it to keep going'
  }
  /**
 * Replace a request's model id with the provider's own, leaving the rest of the
 * body byte-identical.
 *
 * A textual replacement rather than a re-serialise: the aggregate lane's caller
 * is pi-ai, and re-encoding its body would drop undefined-valued keys and reorder
 * nothing but risk changing numbers pi-ai deliberately rounded. Only the `model`
 * field changes, and only when it actually names the composite id.
 */
function withBareModelId(raw: string, modelId: string): string {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    parsed.model = modelId
    return JSON.stringify(parsed)
  } catch {
    // An unparseable body is the forwarder's problem to report, and it will
    // report it better than this helper can invent one here.
    return raw
  }
}
/**
 * The aggregate row a composite model id names, or undefined.
   *
   * Answering `undefined` for an id that merely LOOKS composite is the point: a
   * slash is legal in a WorkBuddy model id too, and a request naming one must
   * fall through to the pool rather than to a lane that cannot serve it.
   */
  function aggregateRowFor(modelId: string | undefined): { providerId: string; modelId: string } | undefined {
    if (aggregate === undefined || modelId === undefined) return undefined
    const parsed = parseProviderModelId(modelId)
    if (parsed === null) return undefined
    // Only a row the catalog currently offers is served. A stale picker entry —
    // a provider switched off, or a key cleared since the snapshot — must not
    // reach an upstream with a credential this shim no longer holds.
    const row = aggregate.catalog.find(modelId)
    if (row === undefined || row.providerId !== parsed.providerId || row.modelId !== parsed.modelId) return undefined
    return parsed
  }
  /**
   * The extra lane a prefixed model id names, or undefined.
   *
   * A prefixed id cannot collide with anything else: `free:` is the plugin's own
   * convention and no gateway publishes a model whose id begins with it. That is
   * why this lane can be routed on the id's PREFIX while the aggregate lane is
   * routed on a slash — no header, no extra field, and no chance of a caller
   * spoofing its way into a lane by guessing.
   *
   * A prefixed id the lane does not currently offer is reported as
   * unavailable, never routed to the pool: the pool would answer "sign in to
   * WorkBuddy" for a model it has never heard of, and the user would go looking
   * for a login that is not the problem.
   */
  function extraLaneFor(modelId: string | undefined): { source: ExtraLaneSource; modelId: string; lane: string } | undefined {
    if (modelId === undefined || extra === undefined) return undefined
    if (!modelId.startsWith(FREE_MODEL_PREFIX)) return undefined
    const source = extra.free
    if (source === undefined) return undefined
    const bare = modelId.slice(FREE_MODEL_PREFIX.length)
    // Only a row the roster currently holds is served, so a stale picker entry
    // cannot reach an upstream this shim no longer has a route for.
    if (!source.current().some(row => row.modelId === modelId || row.id === bare)) return undefined
    return { source, modelId: bare, lane: 'free' }
  }
  /** The lane that a prefixed id names even when its roster is empty. */
  function extraLaneNamed(modelId: string | undefined): string | undefined {
    if (modelId === undefined || extra === undefined) return undefined
    return modelId.startsWith(FREE_MODEL_PREFIX) ? 'free' : undefined
  }
  /**
   * Serve one extra-lane turn.
   *
   * The lane arrives here as chat completions, which is the point of the
   * translation layer: the caller never learns which of the three upstream wires
   * the row actually speaks. The source owns the whole turn — session identity,
   * body re-spelling, tool-name restoration, event folding — and hands back chat
   * payloads, so this function only frames them.
   */
  async function serveExtraCompletion(
    res: ServerResponse,
    raw: string,
    modelId: string,
    target: { source: ExtraLaneSource; modelId: string; lane: string },
    signal: AbortSignal,
    sessionId: string | undefined,
  ): Promise<void> {
    const frames: string[] = []
    try {
      await target.source.run({
        modelId: target.modelId,
        body: raw,
        signal,
        onFrame: payload => frames.push(payload),
      })
    } catch (error: unknown) {
      if (res.headersSent) {
        res.end()
        return
      }
      const kind = error instanceof AggregateError ? error.kind : 'server'
      const message = error instanceof AggregateError ? error.message : error instanceof Error ? error.message : String(error)
      writeOpenAIError(res, KIND_STATUS[kind], `${target.lane}_${kind}`, message)
      return
    }
    // Recorded only after the lane returned normally: the free lane owns a pooled
    // gateway credential rather than an account this plugin picked, so there is no
    // account label to name — `''` is the honest value and the chip prints the
    // channel alone.
    noteSessionRoute(sessionId, { channel: target.lane, model: modelId })
    if (wantsNonStreaming(raw)) {
      writeJson(res, 200, bufferedFramesToCompletion(frames, modelId))
      return
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    // Always one terminating frame, even when the upstream sent nothing: a
    // decoder that sees no `[DONE]` reads a finished turn as a stream the
    // gateway cut, which the host answers with a retry.
    for (const payload of frames) res.write(ssePayloadBlock(payload))
    res.write('data: [DONE]\n\n')
    res.end()
  }
  /**
   * Serve one login-channel turn.
   *
   * The lane yields already-translated events; this function owns the wire. It
   * writes each delta as it arrives rather than collecting first, because
   * time-to-first-token is the entire reason a client points at a gateway, and
   * buffering would make a channel feel slower than using it through the picker.
   *
   * `stream: false` is honoured here — one `chat.completion`, no SSE. The pool
   * lane forces streaming (`prepareChatBody`), so the two lanes differ on
   * purpose; making the channel lane copy that deviation would mean a client's
   * parse strategy depended on which lane a model happened to sit in.
   */
  async function serveChannelCompletion(
    res: ServerResponse,
    raw: string,
    modelId: string,
    target: { channel: string; modelId: string },
    signal: AbortSignal,
    sessionId: string | undefined,
  ): Promise<void> {
    if (channels === undefined) return
    let body: Record<string, unknown>
    try {
      body = JSON.parse(raw) as Record<string, unknown>
    } catch {
      body = {}
    }
    const nonStreaming = body.stream === false
    const created = Math.floor(Date.now() / 1000)
    const completionId = `chatcmpl-xdpool-${randomBytes(6).toString('base64url')}`
    let text = ''
    let reasoning = ''
    let toolCalls: Record<string, unknown>[] = []
    let usage: Record<string, number> | undefined
    let finish = 'stop'
    let started = false
    /** Open the SSE body on the first delta, so an early failure is a status. */
    const begin = (): void => {
      if (started || nonStreaming) return
      started = true
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
    }
    const writeFrame = (payload: Record<string, unknown>): void => {
      begin()
      if (started) res.write(`data: ${JSON.stringify(payload)}\n\n`)
    }
    const chunk = (delta: Record<string, unknown>, reason: string): Record<string, unknown> => ({
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      // The bare model id, not the composite the client sent: an echo of
      // `qoder:Foo` here would make a client that keys off `model` treat every
      // turn as a different model.
      model: target.modelId,
      choices: [{ index: 0, delta, finish_reason: reason }],
      usage: null,
    })
    try {
      for await (const event of channels.turn({
        channel: target.channel,
        modelId: target.modelId,
        body,
        signal,
        sessionId,
      })) {
        if (event.kind === 'usage') {
          usage = event.usage
          continue
        }
        if (event.kind === 'done') {
          finish = event.finishReason
          continue
        }
        /**
         * The channel reported a failure — issue #195.
         *
         * This is the difference between "the model said nothing" and "the
         * upstream refused". Answering `finish_reason:"stop"` with empty content
         * made the host classify a real failure as `EMPTY_RESPONSE`, which is in
         * `DEFAULT_RETRYABLE_CODES`: it retried until backoff ran out and the
         * user never learned why. The status the host reported travels through
         * when it has one; 502 is the honest default for "a channel in this
         * deployment failed".
         */
        if (event.kind === 'failed') {
          const status = event.status !== undefined && event.status >= 400 && event.status < 600
            ? event.status
            : 502
          const message = `channel ${target.channel}: ${event.message}`
          if (started) {
            // The 200 and the first deltas are already on the wire; the only
            // truthful thing left is an error frame followed by the terminator,
            // so the client closes instead of reading this as a short answer.
            res.write(`data: ${JSON.stringify({ error: { message, type: 'channel_upstream_error' } })}\n\n`)
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }
          writeOpenAIError(res, status, 'channel_upstream_error', message)
          return
        }
        const delta = event.delta
        if (typeof delta.content === 'string') text += delta.content
        if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
        if (Array.isArray(delta.tool_calls)) {
          for (const call of delta.tool_calls as Record<string, unknown>[]) {
            const index = Number(call.index ?? toolCalls.length)
            toolCalls[index] = mergeToolCallFragment(toolCalls[index] ?? {}, call)
          }
        }
        if (!nonStreaming) writeFrame(chunk(delta, ''))
      }
    } catch (error: unknown) {
      if (started) {
        // Mid-stream there is no status left to send; terminate so the client's
        // decoder closes instead of hanging on a stream that will never finish.
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof ChannelRequestError) {
        // The client's request cannot be served as written — an image the lane
        // will not carry, for instance. Saying 400 here matters because the
        // alternative is a 502 that reads like an upstream outage while the
        // picture the user sent is what was actually refused.
        writeOpenAIError(res, 400, 'invalid_request', message)
        return
      }
      writeOpenAIError(res, 502, 'channel_upstream_error', `channel ${target.channel}: ${message}`)
      return
    }
    // Past this point the channel genuinely answered, so this conversation's
    // route is a fact rather than a guess. The account is left empty on purpose:
    // a sign-in channel picks its own account inside the host's adapter, which
    // does not report it back, and naming one here would put an unverified label
    // on screen.
    noteSessionRoute(sessionId, { channel: target.channel, model: target.modelId })
    if (nonStreaming) {
      writeJson(res, 200, {
        id: completionId,
        object: 'chat.completion',
        created,
        model: target.modelId,
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: text === '' && toolCalls.length > 0 ? null : text,
            ...(reasoning === '' ? {} : { reasoning_content: reasoning }),
            ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
          },
          finish_reason: finish,
        }],
        ...(usage === undefined ? {} : { usage }),
      })
      return
    }
    begin()
    res.write(`data: ${JSON.stringify(chunk({}, finish))}\n\n`)
    if (usage !== undefined) {
      res.write(`data: ${JSON.stringify({ ...chunk({}, finish), usage })}\n\n`)
    }
    // Always terminated, even when the channel sent nothing: a decoder with no
    // `[DONE]` reads a finished turn as a stream the gateway cut, and the host
    // answers that with a retry.
    res.write('data: [DONE]\n\n')
    res.end()
  }
  /**
   * Fold one tool-call fragment into its slot.
   *
   * The host streams a call as an opening fragment carrying `name` then argument
   * deltas that do not, so the name must survive the merge while the argument
   * strings concatenate in arrival order.
   */
  function mergeToolCallFragment(
    existing: Record<string, unknown>,
    fragment: Record<string, unknown>,
  ): Record<string, unknown> {
    const before = (existing.function ?? {}) as Record<string, unknown>
    const next = (fragment.function ?? {}) as Record<string, unknown>
    const merged: Record<string, unknown> = {
      ...existing,
      ...fragment,
      function: {
        ...before,
        ...next,
        arguments: `${String(before.arguments ?? '')}${String(next.arguments ?? '')}`,
      },
    }
    if (typeof fragment.id === 'string' && fragment.id !== '') merged.id = fragment.id
    else if (typeof existing.id === 'string') merged.id = existing.id
    return merged
  }
  /**
   * Serve one aggregate turn: forward to the provider, stream back verbatim.
   *
   * No account rotation and no compaction retry. The first is honest — the key
   * belongs to the user and the lane has no other credential to fall back to. The
   * second is out of scope here: compaction is the pool's response to ONE
   * gateway's window, and a third-party window differs per provider, so silently
   * halving a conversation to satisfy one would corrupt the others' turns.
   */
  async function serveAggregateCompletion(
    res: ServerResponse,
    raw: string,
    modelId: string,
    parsed: { providerId: string; modelId: string },
    signal: AbortSignal,
    sessionId: string | undefined,
  ): Promise<void> {
    const store = aggregate?.readStore()
    if (store === undefined) {
      writeOpenAIError(res, 503, 'aggregate_off', 'the aggregate lane is not available on this profile')
      return
    }
    let resolved: ReturnType<typeof resolveAggregateProvider>
    try {
      // Read once: a group lane's binding can change between two calls, and the
      // answer must be one consistent set of tails.
      const scopedTails = aggregate?.onlyKeyTails?.()
      resolved = resolveAggregateProvider(
        store,
        parsed.providerId,
        scopedTails === undefined ? {} : { onlyKeyTails: scopedTails },
      )
    } catch (error: unknown) {
      // A provider that is switched off, missing a key, or carrying a placeholder
      // base URL is a SETTINGS state, not a transport fault. `client` maps to 400,
      // which is the honest status: retrying cannot help.
      const message = error instanceof Error ? error.message : String(error)
      writeOpenAIError(res, error instanceof AggregateError ? KIND_STATUS[error.kind] : 400, 'aggregate_config', message)
      return
    }
    // The bare model id travels to the provider, never the composite one: no
    // registry publishes a model called `openai/gpt-4.1`.
    const body = withBareModelId(raw, parsed.modelId)
    const frames: SseEvent[] = []
    /**
     * One id per user request, so a retry across keys counts as ONE turn.
     *
     * The key-rotation loop inside the forwarder files each physical attempt, and
     * they must share this id or the panel would report "3 turns" for one question
     * that happened to trip a rate limit. Same spelling the pool lane uses.
     */
    const aggregateTurnId = randomBytes(8).toString('hex')
    try {
      await forwardAggregateStreamed(resolved, parsed.modelId, body, {
        signal,
        onData: (payload, eventName) => frames.push({ data: payload, event: eventName ?? 'message' }),
        // Filed by the forwarder, which is the only place that knows how each
        // physical attempt ended.
        ...usageRecorder === undefined
          ? {}
          : { usage: { recorder: usageRecorder, turnId: aggregateTurnId } },
      })
    } catch (error: unknown) {
      if (res.headersSent) {
        res.end()
        return
      }
      if (error instanceof AggregateError) {
        writeOpenAIError(res, KIND_STATUS[error.kind], `aggregate_${error.kind}`, error.message)
        return
      }
      writeOpenAIError(res, 500, 'aggregate_internal', error instanceof Error ? error.message : String(error))
      return
    }
    // The provider answered, so this conversation's route is a fact. The
    // aggregate lane's "account" is the user's own key, which
    // `resolveAggregateProvider` already resolved — repeating the vendor id in
    // the account slot would print the same string twice on the chip.
    noteSessionRoute(sessionId, { channel: parsed.providerId, model: parsed.modelId })
    if (wantsNonStreaming(raw)) {
      writeJson(res, 200, bufferedFramesToCompletion(frames.map(frame => frame.data), modelId))
      return
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    for (const frame of frames) res.write(ssePayloadBlock(frame.data, frame.event))
    res.write('data: [DONE]\n\n')
    res.end()
  }
  const ready = new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve())
    server.once('error', reject)
  })
  server.listen(0, '127.0.0.1')
  const baseUrl = (): string => {
    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('workbuddy shim has no listening address')
    }
    return `http://127.0.0.1:${address.port}`
  }
  /**
   * Last balance refresh per account, so a busy account is not probed on
   * every request. Ten minutes is well inside the window where ordinary use
   * could cross a reserve.
   */
  const lastBalanceAt = new Map<string, number>()
  const BALANCE_REFRESH_MS = 10 * 60 * 1000
  /**
   * Refresh one account known credit balance, best effort.
   *
   * Runs in the background after a successful request. Failures are swallowed
   * on purpose: a reserve is a safety feature, and a flaky balance lookup must
   * never become a failed user request or a noisy log.
   */
  async function refreshBalance(account: WorkBuddyAccount): Promise<void> {
    const now = Date.now()
    const last = lastBalanceAt.get(account.id) ?? 0
    if (now - last < BALANCE_REFRESH_MS) return
    lastBalanceAt.set(account.id, now)
    try {
      const credits = await client.fetchCredits(account.credential)
      // The expiry travels with the balance: `expiry` mode sorts on it, and a
      // balance read is the only place we ever learn it.
      pool.noteCredits(account.id, credits.total, credits.nearestExpiryMs)
    } catch {
      // Keep the previous reading; the next request tries again.
    }
  }
  /**
   * Whether this request came in through the LAN relay.
   *
   * The relay stamps the header on what it forwards and strips any client-supplied
   * copy, so this is a fact about the path the request took rather than something
   * a caller can claim.
   */
  const fromLan = (req: IncomingMessage): boolean => req.headers[RELAY_HOP_HEADER] !== undefined
  /**
   * The allowlist LAN clients are held to, or undefined when there is none.
   *
   * `undefined` covers both "the build has no allowlist wired" and "the user has
   * never chosen one", and both mean serve everything — a gateway that answered
   * 403 to every model before the user had seen the picker would look like the
   * feature is broken rather than unset. A throwing reader is treated the same
   * way: refusing a whole gateway over an unreadable file is worse than serving
   * it, because the user cannot fix what they cannot reach.
   */
  const lanAllowlist = (): ReadonlySet<string> | undefined => {
    if (lanModels === undefined) return undefined
    try {
      const list = lanModels()
      return list === undefined ? undefined : new Set(list)
    } catch {
      return undefined
    }
  }
  /**
   * Everything this shim could serve, with the name a human would recognise.
   *
   * One function for two consumers on purpose. `/v1/models` needs the ids, and
   * the card's Gateway picker needs the ids AND the display name — a channel
   * model is `qfmodel` on the wire but reads `Qwen3.8-Flash · 免费` everywhere the
   * user has seen it so far. If the picker assembled its own list, the two would
   * drift, and the failure would be invisible: the card offers a model the
   * gateway then refuses, or hides one it serves.
   *
   * `source` is the value `/v1/models` reports as `owned_by`, and also what the
   * picker groups rows under.
   */
  async function roster(): Promise<readonly GatewayModelEntry[]> {
    const entries: GatewayModelEntry[] = []
    // `visible()`, not `current()`: the model selection is the user's answer to
    // "which of these may I use", and the host's own picker reads it through
    // `registerModelDiscovery` → `visible()`. Listing the full catalog made the
    // OpenAI endpoint advertise models the user had switched OFF, so the two
    // faces of one plugin disagreed.
    for (const model of catalog.visible()) {
      entries.push({
        id: `${POOL_MODEL_PREFIX}${model.id}`,
        name: model.name ?? model.id,
        source: 'workbuddy',
      })
    }
    if (aggregate !== undefined) {
      for (const row of aggregate.catalog.current()) {
        // A chain has no vendor of its own; naming it after its first member would
        // claim a provider the chain is not bound to, and `combo:` says plainly
        // that this is a route over other rows.
        entries.push({
          id: row.id,
          name: row.name ?? row.id,
          source: isComboRow(row) ? COMBO_CHANNEL : row.providerId,
        })
      }
    }
    // The extra lanes list under their OWN channel tag, never under the shim's
    // owner: a `free:` row served here is not WorkBuddy traffic, and `owned_by`
    // is what a client reads to tell them apart.
    if (extra !== undefined) {
      for (const row of extra.free.current()) {
        entries.push({
          id: row.modelId,
          name: row.name ?? row.modelId,
          source: FREE_CHANNEL,
        })
      }
    }
    if (channels !== undefined) {
      // `listModels` is a round trip per channel, and each one already swallows
      // its own failure inside the lane. Wrapped again so a lane that throws
      // outright cannot blank the pool rows too — an empty gateway is a worse
      // answer than a partial one.
      try {
        for (const row of await channels.rows()) {
          entries.push({ id: row.id, name: row.name, source: row.channel })
        }
      } catch (error: unknown) {
        logger?.warn?.(`dsh-xdpool: channel listing failed: ${String(error)}`)
      }
    }
    return entries
  }
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!hostIsLoopback(req.headers.host)) {
        writeOpenAIError(res, 403, 'host_not_allowed', 'Host header must name the loopback interface')
        return
      }
      if (!originIsLoopback(req.headers.origin)) {
        writeOpenAIError(res, 403, 'origin_not_allowed', 'Origin must be a loopback origin')
        return
      }
      if (!bearerOk(req)) {
        writeOpenAIError(res, 401, 'unauthorized', 'missing or invalid Authorization bearer')
        return
      }
      const url = req.url ?? '/'
      if (req.method === 'GET' && (url === '/healthz' || url === '/healthz/')) {
        writeJson(res, 200, { ok: true, pool: pool.status() })
        return
      }
      if (req.method === 'GET' && (url === '/v1/models' || url === '/v1/models/')) {
        // Both lanes answer here. A composite id can only come from the aggregate
        // lane, so listing one is the honest answer to "what does this provider
        // serve" — and the pool lane keeps listing its own rows.
        const rows = (await roster()).map(entry => ({
          id: entry.id,
          object: 'model',
          created: 0,
          owned_by: entry.source,
        }))
        // The allowlist narrows what a LAN client is TOLD about; the same list is
        // enforced on the completion below, so a hidden model is also an
        // unreachable one rather than merely absent from a listing a client can
        // ignore. Only relay-originated requests are filtered — the host reads
        // this same route for its own picker.
        const allowed = fromLan(req) ? lanAllowlist() : undefined
        writeJson(res, 200, {
          object: 'list',
          data: allowed === undefined ? rows : rows.filter(row => allowed.has(row.id)),
        })
        return
      }
      if (req.method === 'POST' && (url === '/v1/chat/completions' || url === '/v1/chat/completions/')) {
        await chatCompletions(req, res)
        return
      }
      writeOpenAIError(res, 404, 'not_found', `no such route: ${req.method} ${url}`)
    } catch (error: unknown) {
      if (!res.headersSent) writeOpenAIError(res, 500, 'internal', String(error))
      else res.end()
    }
  }
  /**
   * Serve one turn through a combo chain, trying its members in order.
   *
   * The point of a chain is that the members are NOT interchangeable: one is
   * rate-limited, another is out of credit, a third has no key. So every member
   * gets its own lane, and a member that fails is recorded as a member failure —
   * never as "the chain failed", which would leave the user with no way to tell a
   * broken member from an exhausted one.
   *
   * Mixed chains are the interesting case. A chain may name a pool model AND a
   * composite third-party model, and those two speak different wires: the pool
   * needs `prepareChatBody` plus account rotation, the aggregate lane needs the
   * bare provider model id and no rotation. Both are prepared from the caller's
   * ORIGINAL body rather than from each other's output, so nothing one member
   * needs (`developer` role, `tool_choice`) reaches a third-party provider, and
   * nothing a third-party provider returns can be mistaken for the pool's shape.
   */
  async function serveComboCompletion(
    res: ServerResponse,
    raw: string,
    row: ComboModelRow,
    signal: AbortSignal,
    sessionId: string | undefined,
  ): Promise<void> {
    const store = aggregate?.readStore()
    const sources = {
      pool: catalog.current(),
      aggregate: aggregate === undefined ? [] : aggregate.catalog.providerRows(),
      /**
       * Resolved per call, not cached here: the lane already caches its rows for 60 seconds,
       * and a second cache would make a just-signed-in channel invisible for a minute.
       */
      host: await (options.hostRows?.() ?? Promise.resolve([])),
    }
    const members = comboChain(row)
      .map(modelId => resolveComboMember(modelId, sources))
      .filter((member): member is ComboMember => member !== undefined)
    if (members.length === 0) {
      // Reachable only if a chain row survived a refresh whose members have all
      // since gone away. Answering "no member" names the real problem; the
      // alternative — falling through to the pool — would send `combo:x` to a
      // gateway that has never heard of it.
      writeOpenAIError(res, 503, 'combo_empty', `chain ${row.id} has no member model available right now`)
      return
    }
    const attempts: string[] = []
    let last: { kind: string; status: number; message: string } | undefined
    /**
     * Why the chain moved on from each member, in order.
     *
     * A chain hides its own machinery: the user sees one answer from an
     * unspecified member, and when the answer is worse/different/slower than
     * expected there is nothing on screen to explain it. The whole point of
     * reading a fallback trace is answering "why did it switch, and where did it
     * land" — so every skip records the member, the failure class and the wire
     * status, and the finished turn logs the sequence once.
     *
     * Logged, not returned: the caller asked for a completion, and a response
     * shape invented for diagnostics would break every client that parses it.
     */
    const switches: string[] = []
    /** 结构化轨迹（实时路由视图用），与 switches 文案同源。 */
    const traceSteps: RouteStep[] = []
    const noteSwitch = (member: string, kind: string, status: number): void => {
      switches.push(`${member} → ${kind} (${String(status)})`)
      traceSteps.push({ member, outcome: 'skipped', kind, status })
      logger?.warn?.(`dsh-xdpool: chain ${row.id} skipped ${member}: ${kind} (${String(status)}); trying next`)
    }
    // The chain path had no conversation identity at all, which meant a combo
    // turn reached the gateway with no session headers and was refused with
    // 11128 in exactly the same way the single-model path was. Derived from the
    // same body, so every member of the chain files under one conversation.
    const conversationKey = conversationKeyOf(raw)
    for (const member of members) {
      if (signal.aborted) return
      attempts.push(member.modelId)
      // A per-member deadline, so one hung upstream cannot hold the whole chain.
      //
      // The caller's signal covers "the user cancelled", not "this provider
      // decided to hold the socket open". Without a deadline of its own, a single
      // non-answering member blocks the request forever and the chain's whole
      // purpose — try the next one — never happens. The reference router settled
      // on 180s: long enough for a slow reasoning model to emit its first token,
      // short enough to give up inside one turn.
      //
      // The member controller is DERIVED from the caller's, so a real
      // cancellation still propagates immediately; this only adds a way to stop.
      const memberController = new AbortController()
      const memberSignal = memberController.signal
      const relayAbort = (): void => { memberController.abort() }
      if (signal.aborted) relayAbort()
      else signal.addEventListener('abort', relayAbort, { once: true })
      const memberTimer = setTimeout(() => { memberController.abort() }, MEMBER_TIMEOUT_MS)
      // A finished request must not hold the process open for the remainder of a
      // deadline nothing is waiting on any more.
      memberTimer.unref?.()
      /** Release this member's timer and listener. Every exit path calls it. */
      const releaseMember = (): void => {
        clearTimeout(memberTimer)
        signal.removeEventListener('abort', relayAbort)
      }
      // A member with no key is a settings problem the user can fix, and
      // `resolveAggregateProvider` below names it as such — so it is not
      // pre-judged here, where the only available answer would be a guess.
      try {
      /**
       * A 扫码登录 channel member, served by the HOST's adapter registry.
       *
       * This is the branch that makes a chain able to name TRAE / Qoder /
       * CodeBuddy at all. It goes through `channels.turn`, the same seam the
       * single-model path uses, so the credential, endpoint and wire dialect are
       * the host's problem rather than ours — and the model a chain reaches is
       * literally the one the picker shows.
       *
       * Frames are BUFFERED like every other member (`frames.push`, written only on
       * success): "retry only before any visible content" is what the chain
       * promises, and streaming straight to the socket here would leave two models'
       * text spliced together on screen when a later member answered.
       */
      if (member.host === true) {
        if (channels === undefined) {
          last = { kind: 'combo_config', status: 503, message: `member ${member.modelId} needs the login-channel lane, which this build does not mount` }
          noteSwitch(member.modelId, 'combo_config', 503)
          continue
        }
        const channelTarget = channels.resolve(member.modelId)
        if (channelTarget === undefined) {
          last = { kind: 'combo_config', status: 400, message: `member ${member.modelId} is not a resolvable channel model id` }
          noteSwitch(member.modelId, 'combo_config', 400)
          continue
        }
        // One id and one timestamp per member attempt, so the frames of a member
        // that answered describe ONE completion. Reusing a chain-wide id would make
        // a client that groups by id merge two attempts.
        const memberCreated = Math.floor(Date.now() / 1000)
        const memberCompletionId = `chatcmpl-xdpool-${randomBytes(6).toString('base64url')}`
        const hostFrames: string[] = []
        const frameOf = (delta: Record<string, unknown>, reason: string | null): string => JSON.stringify({
          id: memberCompletionId,
          object: 'chat.completion.chunk',
          created: memberCreated,
          // The BARE model id, as the single-model channel path does: echoing
          // `qoder:Foo` would make a client that keys off `model` treat every turn
          // as a different model.
          model: channelTarget.modelId,
          choices: [{ index: 0, delta, finish_reason: reason }],
          usage: null,
        })
        try {
          let finishReason = 'stop'
          let sawVisible = false
          for await (const event of channels.turn({
            channel: channelTarget.channel,
            modelId: channelTarget.modelId,
            // The caller's body with the id rewritten to the bare model: the
            // channel adapter's own `model` field must not carry our composite id.
            body: JSON.parse(withBareModelId(raw, channelTarget.modelId)) as Record<string, unknown>,
            signal: memberSignal,
          })) {
            // `continue` is deliberately NOT used inside this event loop: the
            // chain's diagnostic test counts every `continue` in this function as
            // "a member was skipped and must be recorded", and a loop-local skip
            // would make that count wrong. if/else keeps the two meanings apart.
            if (event.kind === 'usage') {
              // Usage is reported by the lane but the chain's wire contract carries
              // no per-member usage block, so it is dropped rather than invented.
            } else if (event.kind === 'done') {
              if (typeof event.finishReason === 'string' && event.finishReason !== '') finishReason = event.finishReason
            } else if (event.kind === 'failed') {
              /**
               * A member that failed is not a member that answered — issue #195.
               *
               * Throwing here is what routes it into the `catch` below, which
               * records the member as failed and lets the chain try the next one.
               * Treating it as an empty-but-successful answer (the old behaviour,
               * via `finish_reason:"stop"`) stopped the chain on the member that
               * could not answer and reported success.
               */
              throw new Error(event.message)
            } else {
              // `channels.turn` yields a structured delta (OpenAI-shaped already),
              // so it is passed through untouched rather than re-mapped.
              const delta = event.delta
              if (delta['content'] !== undefined || delta['reasoning_content'] !== undefined
                || Array.isArray(delta['tool_calls'])) {
                sawVisible = true
              }
              hostFrames.push(frameOf(delta, null))
            }
          }
          /**
           * An empty answer is still an ANSWER.
           *
           * The reference router settled this and it is right: a model that replied
           * with nothing visible has responded, so falling through to the next
           * member would silently substitute a different model over a legitimate
           * (if unhelpful) result. The terminal frame is therefore always emitted,
           * whether or not anything preceded it.
           */
          hostFrames.push(frameOf({}, finishReason))
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error)
          const kind = error instanceof ChannelRequestError ? 'client' : 'server'
          last = {
            kind,
            status: kind === 'client' ? 400 : 502,
            message: `channel ${channelTarget.channel}: ${message}`,
          }
          noteSwitch(member.modelId, kind, last.status)
          continue
        }
        // Buffered payloads become the response, exactly as the aggregate branch
        // does below.
        // A sign-in channel member answered. The account stays empty: its adapter
        // picked one from the vendor account pool and does not report which.
        noteSessionRoute(sessionId, {
          channel: channelTarget.channel,
          region: '',
          model: member.modelId,
          account: '',
        })
        if (wantsNonStreaming(raw)) {
          writeJson(res, 200, bufferedFramesToCompletion(hostFrames, member.modelId))
          return
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        for (const payload of hostFrames) res.write(ssePayloadBlock(payload))
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      if (!member.aggregate) {
        // Pool member: one account, one attempt. Account rotation inside a chain
        // member would double the attempts and could consume the whole budget on
        // one member, which defeats the chain's reason to exist.
        const { account, reserveExempt } = await acquireForRequest(member.modelId, sessionId, conversationKey, memberSignal)
        if (account === undefined) {
          const why = pool.unavailableReason(member.modelId, region, reserveExempt)
          last = {
            kind: why.reason,
            // One status per reason, not "cooling ? 429 : 401".
            //
            // The old pair collapsed FOUR different answers into 401, whose
            // universal reading is "your API key is invalid, sign in again" — so
            // a member parked under the user's own credit floor, one they had
            // switched off, and an empty pool all told them to re-authenticate.
            // They would do it, and it would not help, because none of those is
            // an auth problem (#115).
            status: REASON_STATUS[why.reason] ?? 503,
            message: `member ${member.modelId} has no usable WorkBuddy account (${why.reason})`,
          }
          noteSwitch(member.modelId, why.reason, last.status)
          continue
        }
        // Region-aware normalisation: a chain member belongs to this shim's
        // region, so the two region-only rules (leading system on global, the
        // `off` effort everywhere) can be applied here.
        const memberRaw = JSON.stringify({ ...(JSON.parse(raw) as Record<string, unknown>), model: member.modelId })
        const prepared = client.prepareChatBodyFor(memberRaw, region ?? 'cn')
        const result = await client.chatStream(account.credential, prepared, memberSignal, conversationKey)
        if (result.ok) {
          const turnId = randomBytes(8).toString('hex')
          const memberUsage = usageRecorder === undefined
            ? undefined
            : { recorder: usageRecorder, region: region ?? 'cn', model: member.modelId, turnId }
          // A pool member answered on this account, so the chain resolved to a
          // real account the reader can go find on the pool card.
          noteSessionRoute(sessionId, {
            channel: 'workbuddy',
            region: region ?? 'cn',
            model: member.modelId,
            account: account.label,
          })
          if (wantsNonStreaming(raw)) {
            await serveSuccessfulJson(
              res,
              account,
              result,
              logger,
              refreshBalance,
              pool,
              memberUsage,
              member.modelId,
            )
            return
          }
          await serveSuccessfulStream(res, account, result, logger, refreshBalance, pool, memberUsage)
          return
        }
        last = { kind: result.kind, status: result.status, message: result.message }
        if (result.kind === 'soft_rate') pool.penalize(account.id, rateLimitResetAt(result), member.modelId)
        else if (result.kind === 'session_dead' && !isBare401Failure(result)) pool.penalizeCredentialDead(account.id)
        // A flagged account is not a dead one: isolate for 12h (no RT refresh, no login-expiry verdict).
        else if (result.kind === 'risk_blocked') {
          if (typeof pool.penalizeRiskBlocked === 'function') pool.penalizeRiskBlocked(account.id)
          else pool.penalize(account.id, Date.now() + 12 * 3_600_000)
        }
        else if (result.kind === 'hard_credit') pool.penalizeExhausted(account.id)
        noteSwitch(member.modelId, result.kind, result.status)
        continue
      }
      if (store === undefined || aggregate === undefined) {
        last = { kind: 'combo_config', status: 503, message: 'the aggregate lane is not available on this profile' }
        noteSwitch(member.modelId, 'combo_config', 503)
        continue
      }
      const parsed = parseProviderModelId(member.modelId)
      if (parsed === null) {
        last = { kind: 'combo_config', status: 400, message: `member ${member.modelId} is not a valid provider model id` }
        noteSwitch(member.modelId, 'combo_config', 400)
        continue
      }
      let resolved: ReturnType<typeof resolveAggregateProvider>
      try {
        const scopedTails = aggregate?.onlyKeyTails?.()
        resolved = resolveAggregateProvider(
          store,
          parsed.providerId,
          scopedTails === undefined ? {} : { onlyKeyTails: scopedTails },
        )
      } catch (error: unknown) {
        last = {
          kind: 'combo_config',
          status: 400,
          message: error instanceof Error ? error.message : String(error),
        }
        noteSwitch(member.modelId, 'combo_config', 400)
        continue
      }
      const frames: SseEvent[] = []
      try {
        await forwardAggregateStreamed(resolved, parsed.modelId, withBareModelId(raw, parsed.modelId), {
          signal: memberSignal,
          onData: (payload, eventName) => frames.push({ data: payload, event: eventName ?? 'message' }),
          // A chain member on the aggregate side is still a physical call to a
          // third-party vendor, so it belongs in the ledger under that vendor's
          // name. Without this, a chain that answered through OpenCode would leave
          // no trace at all — the same blindness that made the whole table read
          // `国内版`.
          ...usageRecorder === undefined
            ? {}
            : { usage: { recorder: usageRecorder, turnId: conversationKey ?? randomBytes(8).toString('hex') } },
        })
      } catch (error: unknown) {
        const kind = error instanceof AggregateError ? error.kind : 'server'
        last = {
          kind,
          status: error instanceof AggregateError ? KIND_STATUS[error.kind] : 502,
          message: error instanceof Error ? error.message : String(error),
        }
        noteSwitch(member.modelId, kind, last.status)
        continue
      }
      // A member answered. Say which one when the chain had to skip anything:
      // the caller only sees the content, so without this line nobody can tell
      // that the answer came from the third choice rather than the first.
      if (switches.length > 0) {
        logger?.info?.(
          `dsh-xdpool: chain ${row.id} served by ${member.modelId} after skipping `
            + `${String(switches.length)}/${String(members.length)}: ${switches.join('; ')}`,
        )
      }
      /*
        哪个成员答的，就记哪个。
        链条的卖点正是「坏的那家被跳过了」，把整条会话记成 `combo:<id>` 会让读者
        以为世界上有一个叫这个名字的厂商。

        这里只可能是聚合成员：扫码渠道成员和池成员各自有自己的成功分支，都在上面
        提前 return 了，所以到达这一行的必然是第三方厂商。region 留空是对的 ——
        地区是 WorkBuddy 那一层的事实，对聚合车道没有意义。
      */
      noteSessionRoute(sessionId, {
        channel: member.providerId ?? member.modelId,
        region: '',
        model: member.modelId,
        account: '',
      })

      // 实时路由视图：记录这次决策（谁被跳过、谁最终命中）。
      recordDecision({
        model: row.id,
        servedBy: member.modelId,
        steps: [...traceSteps, { member: member.modelId, outcome: 'served' }],
      })
      if (wantsNonStreaming(raw)) {
        writeJson(res, 200, bufferedFramesToCompletion(frames.map(frame => frame.data), member.modelId))
        return
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      for (const frame of frames) res.write(ssePayloadBlock(frame.data, frame.event))
      res.write('data: [DONE]\n\n')
      res.end()
      return
      } finally {
        releaseMember()
      }
    }
    // Every member declined. The honest report is the LAST member's class plus
    // the whole attempt list: a chain of one rate-limited member must not read
    // as "no credential", and a chain of three silently-empty ones must not read
    // as one model's 401.
    const kind = last?.kind ?? 'combo_empty'
    const status = last?.status ?? 503
    // The trace goes in the message, not only the log: this is the one response
    // where "which member failed with what" IS the answer the user needs, and
    // sending them to a log file to find it is a worse trade than a long line.
    const trace = switches.length === 0 ? '' : ` [${switches.join('; ')}]`
    // 实时路由视图：记录这次全员失败的决策。
    recordDecision({ model: row.id, steps: traceSteps })
    writeOpenAIError(
      res,
      status,
      `combo_${kind}`,
      `chain ${row.id}: no member answered after ${attempts.length} [${attempts.join(' → ')}]`
        + `: ${(last?.message ?? 'no member was reachable').slice(0, 300)}${trace}`,
    )
  }
  /**
   * Serve one chat completion, rotating accounts on rate limits.
   *
   * A rate-limited account is cooled for exactly the window the upstream
   * reports (when parseable) and the next account is tried immediately, so a
   * pool with any healthy member never surfaces a 429 to the caller.
   */
  async function chatCompletions(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isJsonContentType(req)) {
      writeOpenAIError(res, 415, 'unsupported_media_type', 'Content-Type must be application/json')
      return
    }
    const raw = (await readBody(req)).toString('utf8')
    const sessionId = sessionOf(req)
    const controller = new AbortController()
    req.on('close', () => controller.abort())
    // The request's target model. Read BEFORE any WorkBuddy preparation: the
    // aggregate lane speaks a different wire and must see the caller's body
    // untouched, and `prepareChatBody` rewrites it for the WorkBuddy gateway.
    let modelId: string | undefined
    try {
      const parsed = JSON.parse(raw) as { model?: unknown }
      modelId = typeof parsed.model === 'string' && parsed.model !== '' ? parsed.model : undefined
    } catch {
      modelId = undefined
    }
    // The gateway allowlist, enforced on the id the caller actually sent — so it
    // is checked before any lane strips a prefix or rewrites the body, and a
    // client cannot reach a model by guessing the spelling a lane happens to
    // accept. This is what makes the card's checkboxes real: the listing hides an
    // unchecked model, and this refuses it.
    if (fromLan(req)) {
      const allowed = lanAllowlist()
      if (allowed !== undefined && (modelId === undefined || !allowed.has(modelId))) {
        writeOpenAIError(
          res,
          403,
          'model_not_shared',
          modelId === undefined
            ? 'no model was named, and this gateway only serves the models shared on its XD Pool card'
            : `${modelId} is not shared on this gateway; enable it in XD Pool → Gateway`,
        )
        return
      }
    }
    // Two lanes, decided by the model id's own shape: the aggregate lane
    // advertises composite `providerId/modelId` ids and nothing else does, so the
    // split needs no extra header and cannot be spoofed by a caller that guessed
    // a slash. A chain id (`combo:<slug>`) is checked FIRST and can never be
    // mistaken for either: it has no slash, so the composite parse rejects it.
    const comboRow = aggregate === undefined || modelId === undefined
      ? undefined
      : aggregate.catalog.findCombo(modelId)
    if (comboRow !== undefined) {
      await serveComboCompletion(res, raw, comboRow, controller.signal, sessionId)
      return
    }
    // A `combo:` id that no longer resolves — the chain was disabled, or every
    // member left the roster — must NOT fall through to the pool. It has no
    // slash, so the pool would report "not signed in" for a lane that never had
    // a credential problem, and the user would go looking at their login.
    if (modelId !== undefined && isComboId(modelId)) {
      writeOpenAIError(
        res,
        503,
        'combo_missing',
        `chain ${modelId} is not available right now; edit or re-enable it in XD Pool → Routing`,
      )
      return
    }
    const aggregateRow = aggregateRowFor(modelId)
    if (aggregateRow !== undefined) {
      await serveAggregateCompletion(res, raw, modelId as string, aggregateRow, controller.signal, sessionId)
      return
    }
    // The pooled免密 and sealed co-paid lanes are decided by the id PREFIX. They
    // are checked after the aggregate lane on purpose: neither id shape contains
    // a slash the composite parse would accept, so the order is a readability
    // choice, not a correctness one — but a prefix check placed first would have
    // to run on every pool request.
    const extraTarget = extraLaneFor(modelId)
    if (extraTarget !== undefined) {
      await serveExtraCompletion(res, raw, modelId as string, extraTarget, controller.signal, sessionId)
      return
    }
    const lane = extraLaneNamed(modelId)
    if (lane !== undefined) {
      // A prefixed id whose roster is empty — the listing failed, the model was
      // withdrawn, or the co-paid lane has no sealed credential on this build —
      // must NOT fall through to the pool. The pool would report "not signed in"
      // for a lane that never had a WorkBuddy problem, and the user would go
      // looking for a login that is not the reason.
      writeOpenAIError(
        res,
        503,
        `${lane}_unavailable`,
        lane === 'free'
          ? `${modelId as string} is not available right now; the free lane's model listing is refreshed on the XD Pool card`
          : `${modelId as string} is not available right now; sign in to the co-paid lane on the XD Pool card`,
      )
      return
    }
    // The login channels are routed last of the prefixed lanes: their ids are
    // `<channel>:<model>`, and every channel above (`combo:`, `free:`) is checked
    // first so a chain or a keyless row can never be re-read as a channel.
    // An id whose prefix is not a configured channel falls through to the pool
    // unchanged, which is how every unknown id already behaves here.
    if (channels !== undefined && modelId !== undefined) {
      const target = channels.resolve(modelId)
      if (target !== undefined) {
        await serveChannelCompletion(res, raw, modelId, target, controller.signal, sessionId)
        return
      }
    }
    // A `buddy:` id names this lane, and the pooled upstream wants the BARE
    // model id: `prepareChatBody` passes `model` through untouched, so the prefix
    // has to come off the body as well as off the id used as the cooldown key.
    // Doing only the latter would route correctly and then send an upstream a
    // model it has never heard of.
    //
    // Stripped here — after the chain, aggregate and extra lanes have each had
    // their chance — so the prefix cannot be used to reach a lane the caller
    // would not otherwise have named. A remainder that itself spells another lane
    // is refused rather than silently re-routed.
    let poolRaw = raw
    if (modelId !== undefined && modelId.startsWith(POOL_MODEL_PREFIX)) {
      const bare = modelId.slice(POOL_MODEL_PREFIX.length)
      if (bare === '' || bare.startsWith(FREE_MODEL_PREFIX) || isComboId(bare) || bare.includes('/')) {
        writeOpenAIError(res, 404, 'model_not_found', `${modelId} is not a pool model`)
        return
      }
      modelId = bare
      poolRaw = JSON.stringify({ ...(JSON.parse(raw) as Record<string, unknown>), model: bare })
    }
    const prepared = client.prepareChatBodyFor(poolRaw, region ?? 'cn')
    // `sticky` binds each conversation to one account; the pool ignores this
    // under every other distribution.
    const conversationKey = conversationKeyOf(poolRaw)
    // `modelId` is already read above, before the lane split. It doubles as the
    // cooldown key because the upstream rate limit is per-model ("可切换其他模型
    // 继续使用"): a 429 on `hy4-preview` only cools that model on the account,
    // never the whole one.
    const tried: string[] = []
    /** 主池账号级路由轨迹（实时视图）：每次换号的摘要。 */
    const poolSteps: RouteStep[] = []
    let last: { kind: UpstreamErrorKind; status: number; message: string } | undefined
    // An account gets ONE token refresh per user request (issue #68).
    //
    // Refreshing proves the authorisation server still honours the refresh
    // token; it proves nothing about the business-side account state that
    // answers 403. There is a whole class of accounts where the refresh keeps
    // succeeding — a brand new access token every round — while every chat call
    // comes back 403. Reading "the refresh worked" as "the account is usable"
    // therefore never cools such an account, `available()` keeps returning it,
    // `priority` order keeps handing back `pool[0]`, and all `maxAttempts`
    // land on the same dead account. The user sees `after 8 account(s) [A → A →
    // A …]` and an "invalid API key" prompt that points at the wrong remedy.
    //
    // So the second dead-session hit inside one request is conclusive, whatever
    // the refresh says: one retry to rule out a genuinely stale token, then cool
    // it so the budget reaches the healthy accounts.
    const refreshedThisRequest = new Set<string>()
    /** Accounts skipped in THIS request because refresh was deferred by backoff/uncertainty (never dead-marked). */
    const refreshDeferredSkip = new Set<string>()
    // One identity per user request, minted once, so every account the pool
    // rotates through - and the compaction retry below - file under the SAME
    // turn. Counting those separately would overstate how much the user asked
    // for, which is the one number a usage panel must never inflate.
    const turnId = randomBytes(8).toString('hex')
    const usageContext: UsageContext | undefined = usageRecorder === undefined
      ? undefined
      : { recorder: usageRecorder, region: region ?? 'cn', model: modelId ?? '(none)', turnId }
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (controller.signal.aborted) return
      const { account, reserveExempt } = await acquireForRequest(modelId, sessionId, conversationKey, controller.signal, refreshDeferredSkip)
      if (account === undefined) {
        if ((region ?? 'cn') !== 'global' && isWorkBuddyPoolBreakerOpen('cn')) {
          const seconds = Math.max(1, Math.ceil(workBuddyPoolBreakerRemainingMs('cn') / 1000))
          writeOpenAIError(
            res,
            429,
            'soft_rate',
            `WorkBuddy CN pool risk breaker paused pool dispatch after ≥2 previously healthy accounts hit `
              + `12153/revocation within 60s; retry in ~${String(seconds)}s (other channels and manual card management are unaffected).`,
          )
          return
        }
        // Ask the POOL why, instead of inferring it from this request alone.
        //
        // The old check used a flag set earlier IN THIS LOOP, which cannot see a
        // cooldown that was established by an earlier request. After a 429, the
        // next request found no account on its first attempt, the flag was still
        // false, and the shim answered 401 "no credential found; sign in" — so
        // DSH showed an "API key invalid" panel for a model that was merely
        // cooling, sending the user to re-authenticate over a temporary limit.
        const why = pool.unavailableReason(modelId, region, reserveExempt)
        if (why.reason === 'cooling') {
          // A rate limit is TEMPORARY: the caller should wait, not re-authenticate.
          const subject = modelId === undefined
            ? 'every WorkBuddy account is rate-limited'
            : `every account is rate-limited for model ${modelId}`
          /**
           * The upstream's own words are deliberately NOT echoed here.
           *
           * `last.message` is a raw response body excerpt: it can carry request
           * ids, a `Bearer …` fragment or a `refresh_token=…` pair, and this
           * string is rendered in the user's chat and copied into bug reports.
           * The classification, the model, the counts and the wait are what a
           * reader can act on; anything verbatim belongs in the log, not here.
           */
          const upstream = last === undefined ? '' : ` — ${last.kind}${last.status > 0 ? ` (http ${String(last.status)})` : ''}`
          // The gateway limits each ROW of a product line separately, so a
          // cooling free row usually has a working paid twin. Without this the
          // user's only move is to wait; naming the twin gives them a way out
          // that costs a little rather than nothing.
          const twin = modelId === undefined ? undefined : paidTwinHint(modelId)
          /**
           * How long the wait actually is.
           *
           * "cooling" alone left the reader unable to tell twenty seconds from
           * the rest of the day, and the honest answer is already known: the
           * soonest account's remaining cooldown. Quoted only when something IS
           * cooling, so the sentence never promises a wait nobody scheduled.
           */
          const recovery = pool.soonestRecoveryMs(modelId, region)
          const wait = recovery === undefined ? '' : `, retry in ${formatRetryIn(recovery)}`
          writeOpenAIError(
            res,
            429,
            'soft_rate',
            `${subject} (${why.cooling}/${why.total} cooling, tried ${tried.length}${wait})`
              + `${tried.length === 0 ? '' : `: ${tried.join(' → ')}`}${upstream}`
              + (twin === undefined ? '' : ` — ${twin}`),
          )
          return
        }
        if (why.reason === 'disabled') {
          writeOpenAIError(
            res,
            403,
            'no_enabled_account',
            `all ${why.total} WorkBuddy account(s) for this gateway are switched off or ignored; `
              + 're-enable one on the pool card',
          )
          return
        }
        if (why.reason === 'reserve') {
          // Reached only when EVERY account that survived the other filters is
          // parked under its reserve — `unavailableReason` reports dead /
          // cooling / disabled first, because those are not fixed by editing a
          // number. So the advice here is true: lowering a reserve really is
          // the next move.
          writeOpenAIError(
            res,
            402,
            'reserve_floor',
            `no WorkBuddy account is available; every account not excluded by a cooldown or a revoked sign-in `
              + `is at or below its credit reserve (${why.total} account(s) total); `
              + 'lower the reserve on the pool card or top up credits',
          )
          return
        }
        if (why.reason === 'session_dead') {
          // Distinct from "never signed in": these accounts HAVE credentials, the
          // upstream just refuses them now. Waiting does not help, and saying
          // "no credential found" would send the user looking for a missing file.
          writeOpenAIError(
            res,
            401,
            'session_dead',
            `${why.dead}/${why.total} WorkBuddy account(s) for this gateway were rejected by the upstream `
              + '(their sign-in was revoked); sign in again in the WorkBuddy desktop app to restore them',
          )
          return
        }
        writeOpenAIError(
          res,
          401,
          'not_signed_in',
          why.total === 0
            ? 'no WorkBuddy credential found for this gateway; sign in on the desktop app (or set WORKBUDDY_AUTH_FILE)'
            : `no usable WorkBuddy credential among ${why.total} account(s) for this gateway; sign in again on the desktop app`,
        )
        return
      }
      tried.push(account.label)
      let result = await runChatWithChannelRescue(client, account.credential, prepared, controller.signal, conversationKey)
      // bare 401（含 APISIX/OpenResty HTML 401）：绝不花 RT、不落 credentialDead/吊销标记、不跨号连坐重试。
      if (!result.ok && isBare401Failure(result)) {
        logger?.warn(
          `dsh-xdpool: ${account.label} chat was answered 401 without invalid_token; `
            + 'sign-in is kept and no refresh token was spent (credentialDead untouched, no cross-account retry)',
        )
        verboseEvent({ event: 'bare_401_kept', channel: region ?? 'cn', status: 401, reason: '401 without invalid_token', uid: account.credential.uid })
        // 仅重读本地持久化存储：若已有外部进程写入更鲜的新 token，则换值在同一账号上重试一次。
        const adopted = typeof pool.adoptNewerStoredCredential === 'function'
          ? await pool.adoptNewerStoredCredential(account.id)
          : false
        if (adopted) {
          logger?.warn(`dsh-xdpool: ${account.label} adopted a newer locally stored access token after 401 without invalid_token; retrying once on the same account`)
          result = await client.chatStream(account.credential, prepared, controller.signal, conversationKey)
        }
        if (!result.ok && (isBare401Failure(result) || (adopted && result.status === 401))) {
          usageRecorder?.record({
            channel: 'workbuddy',
            region: region ?? 'cn',
            model: modelId ?? '(none)',
            account: account.label,
            turnId,
            at: Date.now(),
            ok: false,
          })
          writeOpenAIError(
            res,
            401,
            'workbuddy_401_without_invalid_token',
            'workbuddy chat was answered 401 without invalid_token; sign-in was kept and no refresh token was spent '
              + '(no cross-account retry on this 401). Retry later or inspect accounts manually on the pool card.',
          )
          return
        }
      }
      if (result.ok) {
        /**
         * The pool answered on THIS account, so that is what this conversation
         * is running on.
         *
         * Recorded here rather than in the stream forwarder because this is the
         * one frame that sees both facts together: `account` is the one the
         * upstream accepted, and `sessionId` is this request's own. A failed
         * attempt above deliberately records nothing — a 429 on the account the
         * pool picked first is not "this session is on that account".
         */
        noteSessionRoute(sessionId, {
          channel: 'workbuddy',
          region: region ?? 'cn',
          model: modelId ?? '(none)',
          account: account.label,
        })

        // 实时路由：记录主池账号切换（当前渠道 + 谁被跳过 + 谁命中）。
        recordDecision({
          model: `WorkBuddy ${region === 'global' ? '国际版' : '国内版'}`,
          servedBy: account.label,
          steps: [...poolSteps, { member: account.label, outcome: 'served' }],
        })
        // Success is filed by the stream forwarder, the only place that knows
        // when the stream really ended and what it cost.
        if (wantsNonStreaming(raw)) {
          await serveSuccessfulJson(res, account, result, logger, refreshBalance, pool, usageContext, modelId)
          return
        }
        await serveSuccessfulStream(res, account, result, logger, refreshBalance, pool, usageContext)
        return
      }
      // A refusal is filed here because there is no stream to time: the call
      // left the machine and came back refused. Note the early return above,
      // where `pool.acquire` found nothing, records NOTHING - under-reporting
      // one turn beats claiming a request that was never sent.
      usageRecorder?.record({
        channel: 'workbuddy',
        region: region ?? 'cn',
        model: modelId ?? '(none)',
        account: account.label,
        turnId,
        at: Date.now(),
        ok: false,
      })
      last = { kind: result.kind, status: result.status, message: result.message }
      poolSteps.push({ member: account.label, outcome: 'skipped', kind: result.kind, status: result.status })
      // 池级短窗熔断打点：CN 确定性 12153 / 肯定式吊销且原本健康的号（bare 401 与 11140 不计入）。
      notePoolBreakerCandidate(pool, account, region, result, logger)
      // A dead session is only recoverable when the refresh token still works.
      // `refreshAccount` asks the upstream and reports back: `true` means the
      // token was renewed (retry the request), `false` means the upstream
      // confirmed the credential is revoked. In that case the account is cooled
      // so the next attempt rotates instead of landing on it again — without
      // this, every one of `maxAttempts` hit the same dead account while healthy
      // accounts were never tried.
      if (result.kind === 'session_dead') {
        // CN 5.13.2 401 / 12153: distinguish a recoverable expired access token
        // (one forced refresh yields a NEW token) from a risk/revocation refusal.
        // Once refresh fails to recover, do NOT cascade this refusal to other
        // accounts (Discussion #54 escalation risk) or spend more RTs; open the
        // short background-chat circuit instead. Global, non-risk session_dead
        // and soft_rate rotation keep their existing paths.
        const riskRefusal = region !== 'global' && isRiskChatSessionRefusal({
          status: result.status,
          kind: result.kind,
          message: result.message,
        })
        if (refreshedThisRequest.has(account.id)) {
          if (riskRefusal) {
            tripWorkBuddyRiskCircuit('cn')
            verboseEvent({ event: 'risk_circuit_trip', channel: 'cn', status: result.status, reason: '401_12153_after_token_refresh', uid: account.credential.uid })
            logger?.warn(
              `dsh-xdpool: ${account.label} still refused after one token refresh on CN 401/12153; `
                + `halting cross-account rotation and pausing background auto-chats for ${String(WORKBUDDY_RISK_CIRCUIT_WINDOW_MS / 1000)}s`,
            )
            writeOpenAIError(
              res,
              401,
              'session_dead',
              'workbuddy CN chat refused the refreshed session (http '
                + `${String(result.status)}); cross-account rotation was halted and background auto-chats `
                + `paused for ~2m. If the pool card still marks accounts rejected, sign in again from the pool card.`,
            )
            return
          }
          // Second refusal from the same account inside one request: a fresh
          // token did not help, so this is an account-state problem, not a stale
          // token. Cool it and spend the rest of the budget elsewhere.
          pool.penalizeCredentialDead(account.id)
          logger?.warn(
            `dsh-xdpool: ${account.label} still refused after a token refresh `
              + `(attempt ${attempt + 1}/${maxAttempts}); rotating`,
          )
          continue
        }
        refreshedThisRequest.add(account.id)
        logger?.warn(`dsh-xdpool: ${account.label} session dead; refreshing token and retrying`)
        // `reason` 如实记录触发本次刷新的上游拒绝分类（刷新前预判，尚未知刷新结果）。
        verboseEvent({ event: 'token_refresh_start', channel: region, status: result.status, reason: riskRefusal ? 'chat_401_12153_pre_refresh' : 'chat_session_dead_pre_refresh', uid: account.credential.uid })
        // 若刚由本池续完 AT 又立刻 401：推进 1/2/4/8/16 分钟退避链（刷新会被退避门拦截，不重复花 RT）。
        if (typeof pool.notePostRenewalRefusal === 'function') pool.notePostRenewalRefusal(account.id)
        const before = account.credential.accessToken
        const recovered = await pool.refreshAccount(account.id, { force: true })
        /**
         * `undefined` means another process holds the refresh lease: nothing was
         * spent and nothing is known, so this account is neither revived nor
         * condemned. Rotating to the next one is the only honest move.
         */
        if (recovered === undefined) {
          verboseEvent({ event: 'token_refresh_skip', channel: region, reason: 'lease_busy_rotate', uid: account.credential.uid })
          continue
        }
        verboseEvent({
          event: recovered && account.credential.accessToken !== before ? 'token_refresh_ok' : 'token_refresh_failed',
          channel: region,
          reason: riskRefusal ? 'chat_401_12153_refusal' : 'chat_session_dead_refusal',
          uid: account.credential.uid,
        })
        // A 401 on a token the upstream still hands out refresh credentials for
        // is only "maybe stale". Once the refresh comes back with the SAME token
        // (or fails outright) there is nothing left to try: treat it as dead so
        // the retry budget goes to the other accounts instead of this one.
        if (!recovered || account.credential.accessToken === before) {
          // refreshAccount 在 refreshBackoff / uncertainRefreshDigest 暂缓时返回 true，
          // 但 AT 根本没换：这不是「刷新后仍被拒」，不能据此打 credentialDead 死标。
          // CN 401/12153 的 riskRefusal 不进入此豁免，照旧打标 + 熔断 + 停轮换。
          if (
            !riskRefusal
            && recovered === true
            && pool.isRefreshBackoffOrUncertain?.(account.id) === true
          ) {
            verboseEvent({ event: 'token_refresh_skip', channel: region, reason: 'refresh_backoff_or_uncertain', uid: account.credential.uid })
            logger?.warn(
              `dsh-xdpool: ${account.label} token refresh deferred by backoff/uncertain outcome (refresh token kept); rotating without a dead mark`,
            )
            refreshDeferredSkip.add(account.id)
            continue
          }
          pool.penalizeCredentialDead(account.id)
          if (riskRefusal) {
            tripWorkBuddyRiskCircuit('cn')
            verboseEvent({ event: 'risk_circuit_trip', channel: 'cn', status: result.status, reason: 'refresh_did_not_recover_401_12153', uid: account.credential.uid })
            logger?.warn(
              `dsh-xdpool: ${account.label} token refresh did not recover CN 401/12153; `
                + `halting cross-account rotation and pausing background auto-chats for ${String(WORKBUDDY_RISK_CIRCUIT_WINDOW_MS / 1000)}s`,
            )
            writeOpenAIError(
              res,
              401,
              'session_dead',
              'workbuddy CN chat refused the session and token refresh did not recover it '
                + `(http ${String(result.status)}); cross-account rotation was halted and background `
                + 'auto-chats paused for ~2m. If the pool card marks the account rejected, sign in again from the pool card.',
            )
            return
          }
          logger?.warn(
            `dsh-xdpool: ${account.label} sign-in is no longer valid `
              + `(attempt ${attempt + 1}/${maxAttempts}); rotating`,
          )
        }
        continue
      }
      // Credit exhaustion is an ACCOUNT condition, not a model one: every model on
      // that account is dead until its quota resets, so cool the whole account and
      // rotate. Failing the request here would waste the other healthy accounts.
      if (result.kind === 'hard_credit') {
        pool.penalizeExhausted(account.id)
        logger?.warn(
          `dsh-xdpool: ${account.label} has no credits left `
            + `(attempt ${attempt + 1}/${maxAttempts}); rotating`,
        )
        continue
      }
      // A `client` failure (HTTP 400) names no parameter when the upstream
      // leaves `extError.param` empty, which is the usual case — the user then
      // gets "the request parameters do not meet the current model requirements"
      // and nothing else. Log the SHAPE of what we sent (keys and counts only,
      // never message content) so the next occurrence is diagnosable from the
      // log instead of requiring a reproduction.
      if (result.kind === 'client') {
        logger?.warn(
          `dsh-xdpool: ${account.label} rejected the request as invalid `
          + `(model ${modelId ?? '(none)'}) — ${requestShape(raw)}; upstream: ${result.message.slice(0, 300)}`,
        )
      }
      // Other failures are terminal for this request, except 403/11140 risk-blocked: isolate 12h and rotate.
      if (result.kind === 'risk_blocked') {
        if (typeof pool.penalizeRiskBlocked === 'function') pool.penalizeRiskBlocked(account.id)
        else pool.penalize(account.id, Date.now() + 12 * 3_600_000)
        logger?.warn(
          `dsh-xdpool: ${account.label} is risk-blocked (403/11140); cooling for 12h without spending a refresh token `
            + `(attempt ${attempt + 1}/${maxAttempts})`,
        )
        continue
      }
      if (result.kind !== 'soft_rate') break
      // Cool only this model on this account; the account's other models stay
      // usable (the upstream explicitly allows switching to another model).
      pool.penalize(account.id, parseRateLimitReset(result.message), modelId)
      verboseEvent({ event: 'rotate_account', channel: region, status: result.status, reason: 'soft_rate', uid: account.credential.uid })
      logger?.warn(
        `dsh-xdpool: ${account.label} rate-limited on ${modelId ?? '(no model)'} ` +
          `(attempt ${attempt + 1}/${maxAttempts}); rotating`,
      )
    }
    if (last === undefined) {
      recordDecision({ model: `WorkBuddy ${region === 'global' ? '国际版' : '国内版'}`, steps: poolSteps })
      writeOpenAIError(res, 500, 'internal', 'chat request exhausted without a result')
      return
    }
    // A context-window overrun has two layers of defence, and this is the inner
    // one. The Harness runs its own `compaction-basic` BEFORE dispatch, driven by
    // the context window each model advertises — but that window is a guess for
    // an upstream routed through a shim, so a prompt can still arrive too large.
    // When it does, compact in place here and retry once; if even that cannot fit,
    // emit the message the Harness classifies as an overflow (see
    // `contextOverflowMessage`) so its OUTER recovery path gets a chance to
    // shrink the history and retry at the agent level.
    //
    // The two layers are complementary, not redundant: this one keeps a single
    // turn alive without the Harness ever seeing a failure, and the outer one
    // survives the case where a shim-side compaction still will not fit.
    if (isContextTooLong(last.message)) {
      const recovered = await recoverFromContextOverrun({
        raw: poolRaw,
        modelId,
        controller,
        region,
        logger,
        client,
        pool,
        maxAttempts,
        acquireAccount: async () => (await acquireForRequest(modelId, sessionId, conversationKey, controller.signal)).account,
        // Both optional fields are spread only when known — see the note above:
        // `usage` and `contextWindow` are `?:`, so an explicit `undefined` is a
        // different thing from an absent key.
        ...usageContext === undefined ? {} : { usage: usageContext },
        // Spread when known: `contextWindow` is an OPTIONAL field, and under
        // `exactOptionalPropertyTypes` passing an explicit `undefined` is not the
        // same as leaving it out. A missing window means "not published", which is
        // exactly what omitting the field says.
        ...(() => {
          const window = modelId === undefined
            ? undefined
            : catalog.current().find(m => m.id === modelId)?.contextWindow
          return window === undefined ? {} : { contextWindow: window }
        })(),
      })
      if (recovered.ok) {
        /**
         * The compaction retry is another physical call for the SAME user
         * request, and it may land on a different account than the first try
         * did. That makes this record the later, truer one: "what is this
         * conversation running on right now" is answered by the account that
         * actually produced the answer the user reads.
         */
        noteSessionRoute(sessionId, {
          channel: 'workbuddy',
          region: region ?? 'cn',
          model: modelId ?? '(none)',
          account: recovered.account.label,
        })
        if (wantsNonStreaming(raw)) {
          await serveSuccessfulJson(
            res,
            recovered.account,
            recovered.result,
            logger,
            refreshBalance,
            pool,
            usageContext,
            modelId,
          )
          return
        }
        await serveSuccessfulStream(res, recovered.account, recovered.result, logger, refreshBalance, pool, usageContext)
        return
      }
      // The wording is a contract with the Harness; see `contextOverflowMessage`.
      writeOpenAIError(res, 400, 'context_length_exceeded', contextOverflowMessage(modelId, recovered.detail))
      return
    }
    writeOpenAIError(
      res,
      KIND_STATUS[last.kind],
      last.kind,
      `workbuddy upstream ${last.kind} (http ${last.status}) after ${tried.length} account(s) [${tried.join(' → ')}]: ${last.message.slice(0, 400)}`,
    )
  }
  return {
    ready,
    baseUrl,
    roster,
    token: () => SHARED_SECRET,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close(() => resolve())
        server.closeAllConnections()
        server.once('error', reject)
      }),
  }
}
/**
 * Build the overflow message the Harness must recognize.
 *
 * This is deliberately NOT free-form prose. `dsh-compaction-basic` decides
 * whether to compact-and-retry by running the text that reaches it through
 * `isContextWindowExceededError()` (`@deepseek-ai/dsh-llm`), whose matcher
 * accepts only specific phrasings:
 *
 *   - `context_length_exceeded` / `context window exceeded`
 *   - `maximum context length`
 *   - `<input|prompt|request|messages> too large|long for ... context`
 *   - `<input|prompt|request> exceeds the ... context window`
 *
 * The obvious friendly sentence ("the conversation exceeds this model's
 * context window") matches NONE of them, and neither does the WorkBuddy
 * upstream's own "input length too long" / code 11115. Emitting either meant
 * the Harness saw an unclassifiable 400, skipped its recovery path, and
 * surfaced a dead turn — the bug this function exists to prevent.
 *
 * The leading clause carries the machine-matched wording; the trailing clause
 * is what a human reads. Keep both in sync with
 * `tests/context-overflow-contract.test.ts`.
 */
export function contextOverflowMessage(modelId: string | undefined, detail = ''): string {
  const subject = modelId === undefined ? 'the model' : `model ${modelId}`
  const note = detail === '' ? '' : ` (${detail})`
  return `This model's maximum context length was exceeded: the prompt is too large for `
    + `${subject}, and the conversation could not be compacted in place${note}. `
    + `Compact the conversation, or start a new chat.`
}
/**
 * Where one SSE frame ends inside a buffer.
 *
 * Both offsets come back because a frame's CONTENT ends before its SEPARATOR
 * does: the stripper inspects the content to decide whether the frame is the
 * gateway's usage trailer, while the host still needs the separator to keep
 * the stream well-formed.
 */
function frameSpan(buf: Buffer): { contentEnd: number; frameEnd: number } | undefined {
  return sseFrameSpan(buf)
}
/**
 * Serialize one complete SSE event from an already-joined `data:` payload.
 *
 * Multi-line payloads are written back out as multiple `data:` lines so a line
 * of data never goes onto the wire without its `data:` field name, and an
 * upstream `event: error` keeps its event name instead of being flattened into
 * an ordinary `message` chunk the host cannot tell apart from content.
 */
function ssePayloadBlock(data: string, eventName?: string): string {
  const head = eventName !== undefined && eventName !== '' && eventName !== 'message'
    ? `event: ${eventName}\n`
    : ''
  const body = data.split('\n').map(line => `data: ${line}`).join('\n')
  return `${head}${body}\n\n`
}

/** True only when a complete SSE frame's `data:` field carries `[DONE]`. */
function frameHasDone(frame: string): boolean {
  for (const line of frame.split(/\r\n|\r|\n/u)) {
    if (line.startsWith('data:') && line.slice(5).trim() === '[DONE]') return true
  }
  return false
}

/**
 * True when a complete SSE frame is a protocol terminal frame even without `[DONE]`:
 * OpenAI `finish_reason` (non-null, non-empty), Anthropic `message_stop`, or
 * Responses `response.completed` (matched by payload `type` or `event:` field).
 */
function frameHasTerminalFrame(frame: string): boolean {
  const dataLines: string[] = []
  let eventName = ''
  for (const line of frame.split(/\r\n|\r|\n/u)) {
    if (line.startsWith('event:')) eventName = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /u, ''))
  }
  if (eventName === 'message_stop' || eventName === 'response.completed') return true
  if (dataLines.length === 0) return false
  try {
    const parsed: unknown = JSON.parse(dataLines.join('\n'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    const rec = parsed as Record<string, unknown>
    if (rec.type === 'message_stop' || rec.type === 'response.completed') return true
    if (Array.isArray(rec.choices)) {
      for (const choice of rec.choices) {
        if (choice === null || typeof choice !== 'object') continue
        const fr = (choice as { finish_reason?: unknown }).finish_reason
        if (typeof fr === 'string' && fr !== '') return true
      }
    }
  } catch {
    return false
  }
  return false
}
/**
 * The identity one logical turn is filed under, plus where its calls land.
 *
 * Shared by the first try and by the context-overrun retry on purpose: compacting
 * and sending again is another PHYSICAL call for the SAME user request, and
 * billing it as a second turn would overstate how much the user asked for.
 */
interface UsageContext {
  recorder: UsageRecorder
  /** `cn` or `global`; the panel groups by gateway. */
  region: string
  /** The model id the request asked for. */
  model: string
  /** Identifies the user request, shared across retries. */
  turnId: string
}
/**
 * Serve one already-successful upstream stream as an SSE response.
 *
 * Extracted so the context-overrun recovery path reuses the exact same
 * bookkeeping (noteServed + background balance refresh) as a first-try hit.
 *
 * The usage trailer is stripped here rather than never requested: the panel is
 * built from those numbers, so asking for them and then dropping the frames the
 * host did not ask for costs one filter and keeps the forwarded stream
 * byte-identical to what the host would have received without it.
 */
async function serveSuccessfulStream(
  res: ServerResponse,
  account: WorkBuddyAccount,
  result: Extract<ChatStreamResult, { ok: true }>,
  logger: ShimLogger | undefined,
  refreshBalance: (account: WorkBuddyAccount) => Promise<void>,
  pool: WorkBuddyAccountPool,
  usage: UsageContext | undefined,
): Promise<void> {
  logger?.info?.(`dsh-xdpool: served by ${account.label}`)
  // Only now is this account the one actually serving the user: a request
  // that failed over to another account must not mark the tried one as used.
  pool.noteServed(account.id)
  // Refresh the balance in the background so the reserved-credit floor has a
  // fresh reading. Deliberately NOT awaited: the response is already ready and
  // a balance lookup must never delay the user's stream.
  void refreshBalance(account)
  // Same treatment for the deadline `expiry` mode sorts on, which ages out even
  // while the pool is busy. The pool owns every guard (no client, dead sign-in,
  // already reading, nothing to learn), so this is only the request-path nudge
  // that makes the TTL recoverable without a timer of its own. It writes the
  // deadline only, never the balance, so it cannot move an account across its
  // reserve floor (S7).
  if (pool.expiryReadingOf(account.id).stale) pool.warmExpiryReadingFor(account.id)
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  const tracker = new StreamTracker(Date.now())
  let recorded = false
  /**
   * File this call exactly once.
   *
   * Reached from the filter's flush AND from the upstream error handler, and an
   * upstream stream that dies mid-flight can reach both, so the flag is what
   * keeps one physical call from being counted twice. A stream that broke is
   * recorded as failed: the host got a 200 and then an answer that stops
   * halfway, which is a failed turn from the user's side of the wire.
   */
  const finish = (ok: boolean): void => {
    if (recorded) return
    recorded = true
    if (usage?.recorder === undefined) return
    usage.recorder.record({
      channel: 'workbuddy',
      region: usage.region,
      model: usage.model,
      account: account.label,
      turnId: usage.turnId,
      at: Date.now(),
      ok,
      ...(tracker.ttftMs === undefined ? {} : { ttftMs: tracker.ttftMs }),
      ...(tracker.decodeMs === undefined ? {} : { decodeMs: tracker.decodeMs }),
      ...(tracker.usage === undefined ? {} : { usage: tracker.usage }),
    })
  }
  let sawDone = false
  let sawTerminalFrame = false
  // Forwarded complete SSE frames only: a frame is sliced by event boundary and
  // the original buffer slice is pushed, never decoded and re-encoded, so a
  // split UTF-8 codepoint never turns into U+FFFD. Bytes after the last complete
  // event boundary stay in `pending` and are NEVER flushed raw onto the wire.
  let pending: Buffer = Buffer.alloc(0)
  const strip = new Transform({
    transform(this: Transform, chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
      // Idempotent: the tracker keeps the earliest byte, so calling it per chunk
      // costs nothing beyond one Date.now() and cannot skew the measurement.
      tracker.markFirstByte(Date.now())
      pending = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk])
      const keep: Buffer[] = []
      for (;;) {
        const span = frameSpan(pending)
        if (span === undefined) break
        const rawFrame = pending.subarray(0, span.frameEnd)
        const frame = pending.subarray(0, span.contentEnd).toString('utf8')
        if (frameHasDone(frame)) sawDone = true
        if (frameHasTerminalFrame(frame)) sawTerminalFrame = true
        const seen = inspectSseFrame(frame)
        if (seen === undefined) {
          keep.push(rawFrame)
        } else {
          // Feed usage from EVERY frame that carries it, not only from the
          // trailer: a gateway that reports usage on its last content chunk
          // instead of a separate trailer frame would otherwise look like it
          // reported nothing at all. Observing never decides deletion - only
          // `usageOnly` does, and a content frame is never dropped.
          tracker.observe(seen.parsed)
          if (!seen.usageOnly) keep.push(rawFrame)
        }
        pending = pending.subarray(span.frameEnd)
      }
      if (keep.length === 0) return done()
      this.push(keep.length === 1 ? keep[0] : Buffer.concat(keep))
      done()
    },
    flush(done: (error?: Error | null) => void): void {
      // Only complete frames belong on the wire. Anything still in `pending`
      // never reached a blank-line event boundary (an unfinished `data:` line or
      // half JSON); dropping it keeps the last frame intact. A clean EOF with
      // `[DONE]` OR a protocol terminal frame (finish_reason / message_stop /
      // response.completed) is a successful turn; otherwise file it as failed.
      // We NEVER synthesize `data: [DONE]` here — in particular Anthropic
      // `message_stop` must never be followed by an OpenAI `[DONE]` sentinel.
      const incompleteTail = pending.toString('utf8').trim() !== ''
      tracker.finish(Date.now())
      finish(!incompleteTail && (sawDone || sawTerminalFrame))
      done()
    },
  })
  const body = Readable.fromWeb(result.response.body as Parameters<typeof Readable.fromWeb>[0])
  let closed = false
  const abortStream = (error: unknown): void => {
    if (closed) return
    closed = true
    logger?.warn('dsh-xdpool: upstream stream failed mid-flight', error)
    finish(false)
    // Detach and destroy `strip` WITHOUT calling its flush (`destroy()` skips
    // `_flush`), so any half line still in `pending` can never be pushed after
    // complete frames. Close the HTTP body cleanly at the last complete frame
    // boundary WITHOUT appending `data: [DONE]`.
    body.unpipe(strip)
    strip.unpipe(res)
    strip.destroy()
    if (res.writable && !res.writableEnded) res.end()
  }
  body.on('error', abortStream)
  strip.on('error', abortStream)
  res.on('close', () => {
    if (!res.writableEnded) body.destroy()
  })
  body.pipe(strip).pipe(res)
}
/**
 * Answer one already-successful upstream stream as a single JSON document.
 *
 * The pool lane asks for SSE (`prepareChatBody` forces it), so the only way to
 * honour `stream: false` is to consume the whole body here and reassemble it.
 * Nothing is written until the body completes, which is also why a mid-flight
 * failure can still become a proper HTTP error instead of a 200 that ends in a
 * truncated answer.
 *
 * The bookkeeping deliberately mirrors `serveSuccessfulStream`: same
 * `noteServed`, same background balance refresh, same once-only usage filing —
 * a turn must not cost differently depending on how the caller asked to read it.
 */
async function serveSuccessfulJson(
  res: ServerResponse,
  account: WorkBuddyAccount,
  result: Extract<ChatStreamResult, { ok: true }>,
  logger: ShimLogger | undefined,
  refreshBalance: (account: WorkBuddyAccount) => Promise<void>,
  pool: WorkBuddyAccountPool,
  usage: UsageContext | undefined,
  modelId: string | undefined,
): Promise<void> {
  logger?.info?.(`dsh-xdpool: served by ${account.label} (non-streaming)`)
  pool.noteServed(account.id)
  void refreshBalance(account)
  const tracker = new StreamTracker(Date.now())
  const turn = createTurnAccumulator(modelId)
  let recorded = false
  const finish = (ok: boolean): void => {
    if (recorded) return
    recorded = true
    if (usage?.recorder === undefined) return
    usage.recorder.record({
      channel: 'workbuddy',
      region: usage.region,
      model: usage.model,
      account: account.label,
      turnId: usage.turnId,
      at: Date.now(),
      ok,
      ...(tracker.ttftMs === undefined ? {} : { ttftMs: tracker.ttftMs }),
      ...(tracker.decodeMs === undefined ? {} : { decodeMs: tracker.decodeMs }),
      ...(tracker.usage === undefined ? {} : { usage: tracker.usage }),
    })
  }
  /**
   * Explicitly `Buffer<ArrayBufferLike>`: `Buffer.alloc(0)` infers
   * `Buffer<ArrayBuffer>`, and `Buffer.concat` widens to `ArrayBufferLike`, so the
   * assignment back into `buffer` fails under strict lib types. Annotating the accumulator
   * once is clearer than casting at each of the two assignments.
   */
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  let failure: unknown
  try {
    for await (const chunk of Readable.fromWeb(result.response.body as Parameters<typeof Readable.fromWeb>[0])) {
      tracker.markFirstByte(Date.now())
      buffer = buffer.length === 0 ? Buffer.from(chunk as Buffer) : Buffer.concat([buffer, chunk as Buffer])
      const drained = drainSsePayloads(buffer)
      buffer = drained.rest
      for (const payload of drained.payloads) foldPayload(turn, payload)
    }
    // A trailing fragment without a blank line is still the last words of the
    // answer; dropping it would truncate every reply that ends without one.
    if (buffer.length > 0) {
      for (const line of buffer.toString('utf8').split(/\r?\n/u)) {
        const trimmed = line.trim()
        if (trimmed.startsWith('data:')) foldPayload(turn, trimmed.slice(5).trim())
      }
    }
    tracker.finish(Date.now())
    if (turn.usage !== undefined) tracker.usage = turn.usage
  } catch (error: unknown) {
    failure = error
    logger?.warn('dsh-xdpool: non-streaming reassembly failed mid-flight', error)
  }
  if (failure !== undefined) {
    finish(false)
    if (!res.headersSent) {
      writeOpenAIError(
        res,
        502,
        'upstream_stream_error',
        `the upstream stream broke before the answer completed: `
          + `${failure instanceof Error ? failure.message : String(failure)}`,
      )
    } else if (res.writable) res.end()
    return
  }
  finish(true)
  if (!res.headersSent) writeJson(res, 200, turnToCompletion(turn))
  else if (res.writable) res.end()
}
export interface RecoverOptions {
  raw: string
  modelId: string | undefined
  controller: AbortController
  region: WorkBuddyRegion | undefined
  logger: ShimLogger | undefined
  client: WorkBuddyUpstreamClient
  pool: WorkBuddyAccountPool
  maxAttempts: number
  /** Re-check live pricing before each compaction call; absent keeps the reserve. */
  acquireAccount?: () => Promise<WorkBuddyAccount | undefined>
  /** True context window for the model, so the budget fits the real limit. */
  contextWindow?: number
  /**
   * Where this retry's calls are filed.
   *
   * Carried in rather than minted here so the compaction retry shares the
   * original turn's identity: compacting and sending again is another PHYSICAL
   * call for the SAME user request.
   */
  usage?: UsageContext
}
export type RecoverResult =
  | { ok: true; account: WorkBuddyAccount; result: Extract<ChatStreamResult, { ok: true }> }
  | { ok: false; detail: string }
/**
 * Compact an over-long conversation and retry it once.
 *
 * Strategy, in order:
 *  1. drop the oldest turns, keeping system messages and the newest exchange;
 *  2. ask the model to summarise the dropped turns and splice that summary in;
 *  3. hard-truncate as a last resort.
 *
 * Returns `ok: false` only when even a truncated prompt still overran — the
 * caller then surfaces the original actionable 400.
 */
async function recoverFromContextOverrun(options: RecoverOptions): Promise<RecoverResult> {
  const { raw, modelId, controller, region, logger, client, pool, maxAttempts, usage } = options
  const parsed = client.parseChatBody(raw)
  if (parsed === undefined) return { ok: false, detail: 'request body was not parseable JSON' }
  const rawMessages = parsed['messages']
  if (!Array.isArray(rawMessages)) return { ok: false, detail: 'request carried no messages array' }
  const messages = rawMessages.filter(
    (value): value is ChatMessage => typeof value === 'object' && value !== null && !Array.isArray(value),
  )
  if (messages.length === 0) return { ok: false, detail: 'request carried no usable messages' }
  // The upstream reports the overrun but not the window size, so the budget has
  // to be derived from evidence rather than from the catalog alone.
  const overrunTokens = estimateMessagesTokens(messages)
  // Use the model's REAL context window when known (from the catalog); only
  // fall back to half the prompt when it is unknown.
  //
  // …but NEVER trust it as an upper bound, which is the bug this fixes: the
  // catalog advertises `deepseek-v4.1-flash` at 1M, so the budget computed to
  // 0.8 * 1M - 2048 = 797952 while the rejected prompt was already 791793
  // tokens. Compacting "to" a target LARGER than the prompt changed nothing, the
  // retry overran again, and the log line looked like the recovery had run.
  //
  // The prompt in hand just overran, so it is a hard, EVIDENCE-BASED ceiling:
  // whatever the catalog claims, the budget must sit meaningfully below it.
  const realWindow = options.contextWindow
  const fromWindow = realWindow !== undefined && realWindow > 0
    ? Math.max(512, Math.floor(realWindow * 0.8) - 2048)
    : Number.POSITIVE_INFINITY
  // Half the failing prompt: its size is known to be too big, so halving it both
  // guarantees real shrinkage and leaves headroom for the answer.
  const fromOverrun = Math.max(512, Math.floor(overrunTokens / 2))
  const budget = Math.min(fromWindow, fromOverrun)
  logger?.warn(
    `dsh-xdpool: context overrun on ${modelId ?? '(no model)'} `
      + `(~${overrunTokens} tokens, catalog window ${realWindow ?? 'unknown'}); `
      + `compacting to ~${budget} and retrying once`,
  )
  let summary: string | undefined
  let compacted: ChatMessage[] = messages
  let compactionDetail = ''
  try {
    const summariser = await (options.acquireAccount?.() ?? pool.acquire(modelId, region))
    if (summariser === undefined) {
      compactionDetail = 'no account available to summarise with'
    } else {
      const outcome = await compactWithSummary(
        messages,
        { budget, keepRecent: 6 },
        {
          complete: async (request, signal) => {
            const body = client.buildChatBody(
              { ...parsed, stream: true, max_tokens: Math.max(256, Math.floor(budget / 2)) },
              request,
              region ?? 'cn',
            )
            return await client.completeChat(
              summariser.credential,
              body,
              signal ?? controller.signal,
              conversationKeyOf(raw),
            )
          },
        },
        controller.signal,
      )
      compacted = outcome.messages
      summary = outcome.summary
      if (outcome.skipped !== undefined) compactionDetail = outcome.skipped
    }
  } catch (error: unknown) {
    // Summarisation is best-effort; fall through to truncation.
    compactionDetail = `summarisation failed: ${String(error)}`
  }
  // Whatever the summariser managed, make sure the prompt now fits.
  if (estimateMessagesTokens(compacted) > budget) {
    compacted = hardTruncate(compacted, budget).messages
  }
  if (summary === undefined && estimateMessagesTokens(compacted) >= overrunTokens) {
    return { ok: false, detail: compactionDetail === '' ? 'compaction could not reduce the prompt' : compactionDetail }
  }
  const retryBody = client.buildChatBody(parsed, compacted, region ?? 'cn')
  const tried: string[] = []
  // Same one-refresh-per-request rule as the main loop (issue #68).
  const refreshedThisRequest = new Set<string>()
  const refreshDeferredSkip = new Set<string>()
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (controller.signal.aborted) return { ok: false, detail: 'client disconnected' }
    const account = await (options.acquireAccount?.() ?? pool.acquire(modelId, region, undefined, undefined, refreshDeferredSkip))
    if (account === undefined) return { ok: false, detail: 'no account available after compaction' }
    tried.push(account.label)
    const result = await client.chatStream(
      account.credential,
      retryBody,
      controller.signal,
      conversationKeyOf(raw),
    )
    if (!result.ok) {
      // A refusal is filed like any other failed physical call. The success
      // below deliberately is NOT: that one is filed by the forwarder when the
      // stream ends, so filing it here too would count the same call twice.
      usage?.recorder.record({
        channel: 'workbuddy',
        region: usage.region,
        model: usage.model,
        account: account.label,
        turnId: usage.turnId,
        at: Date.now(),
        ok: false,
      })
    }
    if (result.ok) {
      logger?.info?.(
        `dsh-xdpool: recovered from context overrun on ${modelId ?? '(no model)'} `
          + `(summarised: ${summary === undefined ? 'no' : 'yes'})`,
      )
      return { ok: true, account, result }
    }
    if (isContextTooLong(result.message)) {
      // Still too long even after compaction: give up rather than loop.
      return { ok: false, detail: 'prompt still exceeded the window after compaction' }
    }
    if (result.kind === 'session_dead') {
      if (isBare401Failure(result)) {
        logger?.warn(
          `dsh-xdpool: ${account.label} compaction chat answered 401 without invalid_token; no refresh token spent, account kept`,
        )
        return { ok: false, detail: 'compaction chat answered 401 without invalid_token; refresh skipped and sign-in kept' }
      }
      notePoolBreakerCandidate(pool, account, region, result, logger)
      const riskRefusal = region !== 'global' && isRiskChatSessionRefusal({
        status: result.status,
        kind: result.kind,
        message: result.message,
      })
      // Same rule as the main loop (issue #68): one refresh per request, and a
      // second refusal is an account-state verdict rather than a stale token.
      // On CN 401/12153 stop cross-account compaction fan-out once refresh fails.
      if (refreshedThisRequest.has(account.id)) {
        if (riskRefusal) {
          tripWorkBuddyRiskCircuit('cn')
          return { ok: false, detail: 'CN chat 401/12153 persisted after refresh; cross-account compaction retry halted' }
        }
        pool.penalizeCredentialDead(account.id)
        continue
      }
      refreshedThisRequest.add(account.id)
      if (typeof pool.notePostRenewalRefusal === 'function') pool.notePostRenewalRefusal(account.id)
      const before = account.credential.accessToken
      const recovered = await pool.refreshAccount(account.id, { force: true })
      // Another process is renewing this token; nothing here is evidence of death.
      if (recovered === undefined) continue
      if (!recovered || account.credential.accessToken === before) {
        // Same as the main loop: refreshBackoff / uncertain deferral is not proof of death.
        if (!riskRefusal && recovered === true && pool.isRefreshBackoffOrUncertain?.(account.id) === true) {
          logger?.warn(
            `dsh-xdpool: ${account.label} compaction refresh deferred by backoff/uncertain outcome; rotating without a dead mark`,
          )
          refreshDeferredSkip.add(account.id)
          continue
        }
        pool.penalizeCredentialDead(account.id)
        if (riskRefusal) {
          tripWorkBuddyRiskCircuit('cn')
          return { ok: false, detail: 'CN chat 401/12153 refresh did not recover session; cross-account compaction retry halted' }
        }
      }
      continue
    }
    if (result.kind === 'hard_credit') {
      pool.penalizeExhausted(account.id)
      continue
    }
    if (result.kind === 'risk_blocked') {
      if (typeof pool.penalizeRiskBlocked === 'function') pool.penalizeRiskBlocked(account.id)
      else pool.penalize(account.id, Date.now() + 12 * 3_600_000)
      continue
    }
    if (result.kind === 'soft_rate') {
      pool.penalize(account.id, rateLimitResetAt(result), modelId)
      continue
    }
    return { ok: false, detail: `upstream ${result.kind} after compaction` }
  }
  return { ok: false, detail: `no account served the compacted request (tried ${tried.length})` }
}

type FailedChat = Extract<ChatStreamResult, { ok: false }>

/**
 * Same-account `11128` channel-reject rescue ladder.
 *
 * Only runs when the first answer is `channel_reject` on THIS account. Each rung
 * is skipped when it produces no new body (never resends an unmodified body just
 * to fill a step), and at most 4 extra requests are sent — never spends a refresh
 * token, never marks the credential dead and never rotates to another account.
 */
async function runChatWithChannelRescue(
  client: Pick<WorkBuddyUpstreamClient, 'chatStream'>,
  credential: Parameters<WorkBuddyUpstreamClient['chatStream']>[0],
  prepared: string,
  signal?: AbortSignal,
  conversationKey?: string,
): Promise<ChatStreamResult> {
  const first = await client.chatStream(credential, prepared, signal, conversationKey)
  if (first.ok || first.kind !== 'channel_reject' || signal?.aborted) return first
  const rungs: readonly (() => string | undefined)[] = [
    () => channelRescueForceSystemHead(prepared),
    () => channelRescuePerturbFingerprints(prepared, false),
    () => channelRescuePerturbFingerprints(prepared, true),
    () => channelRescueForceNeutralHead(prepared),
  ]
  let last: ChatStreamResult = first
  for (const rung of rungs) {
    if (signal?.aborted) return last
    const body = rung()
    if (body === undefined || body === prepared) continue
    const attempt = await client.chatStream(credential, body, signal, conversationKey)
    if (attempt.ok || attempt.kind !== 'channel_reject') return attempt
    last = attempt
  }
  return last
}

function isBare401Failure(result: FailedChat): boolean {
  if (result.status !== 401) return false
  return result.bare401 ?? isBareWorkBuddy401({ status: result.status, body: result.message })
}

function notePoolBreakerCandidate(
  pool: WorkBuddyAccountPool,
  account: WorkBuddyAccount,
  region: WorkBuddyRegion | undefined,
  result: FailedChat,
  logger?: { warn(...args: unknown[]): void },
): void {
  if (region === 'global' || isBare401Failure(result)) return
  const deterministic = result.businessCode === 12153
    || isDeterministic12153({
      ...(result.businessCode !== undefined ? { businessCode: result.businessCode } : {}),
      message: result.message,
    })
    || hasPositiveRevocationWording(result.message, {
      ...(result.businessCode !== undefined ? { businessCode: result.businessCode } : {}),
      httpStatus: result.status,
    })
  if (!deterministic) return
  // 只统计命中前原本健康的号（已冷却/死标/吊销不算）。
  if (typeof pool.isAccountCredentialHealthy === 'function' && !pool.isAccountCredentialHealthy(account.id)) return
  recordWorkBuddyPoolRevocation({
    region: 'cn',
    accountKey: account.id,
    warn: message => { logger?.warn(message) },
  })
}
