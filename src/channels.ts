import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ROUTE_OWNED_ELSEWHERE, CHANNEL_PACK_OWNED_ELSEWHERE_CODE } from './status-paths.ts'
import { REGISTERED_CHANNELS as ROSTER } from './channel-roster.ts'
import { publishChannelUsage } from './channel-usage.ts'
/**
 * Mount the vendored free-channel pack.
 *
 * Thirteen login channels — CodeArts, WorkBuddy 国内版/国际版, LobsterAI, Qoder ×2,
 * TRAE, Cline, Loomy, Raccoon, MiniMax Code, ZCode and Gemini — arrive as one
 * MIT-licensed bundle we carry rather than re-implement. Each is a real protocol
 * adapter with its own login handshake; rewriting twelve of them here would only
 * produce a slower, drift-prone copy of work that upstream already validates.
 *
 * Provenance and rebuild notes live in `vendor/channel-pack/NOTICE.md`.
 */
/** Directory of this module, used to locate the sibling `vendor/` tree. */
const HERE = dirname(fileURLToPath(import.meta.url))
/**
 * Where the pack lives relative to the built entry.
 *
 * `src/index.ts` compiles to `lib/index.js`, so from there `vendor/` is one level
 * up. Kept as a computed path rather than `import.meta.resolve` because the
 * installed layout is a flat `node_modules/dsh-xdpool/{lib,vendor}`,
 * which is not resolvable as a bare specifier.
 */
const PACK_ENTRY = join(HERE, '..', 'vendor', 'channel-pack', 'pack.js')
/**
 * `PACK_ENTRY` as a URL, which is the only spelling `import()` accepts.
 *
 * On POSIX the two are interchangeable enough that the bug hid for a while; on
 * Windows a bare `D:\...` path is not a specifier at all, and the loader answers
 * `Only URLs with a scheme in: file, data, node, and electron are supported`
 * before it ever looks at the disk. `pathToFileURL` also handles the drive
 * letter and the backslashes, so this is the portable spelling rather than a
 * Windows special case.
 */
const PACK_ENTRY_URL = pathToFileURL(PACK_ENTRY).href
/** The minimal shape we consume. The pack exports more; we need only these. */
interface ChannelPackModule {
  name?: string
  inject?: readonly string[]
  apply?: (ctx: unknown, config?: unknown) => unknown
}
/** What the card shows when the pack could not be mounted. */
export type ChannelPackState =
  | { state: 'pending' }
  | { state: 'ready'; providers: number }
  | { state: 'unavailable'; reason: string; code?: string; ownedBySibling?: boolean }
export interface MountedChannelPack {
  /** Current mount state, read by the card on every poll. */
  state(): ChannelPackState
  /** Idempotent lifecycle cleanup: cancels pending pack.apply and restores env vars. */
  dispose?(): void
}
export interface MountChannelPackLifecycleOptions {
  /** Outer lane disposal flag (e.g. Local lane `stopped`); checked BEFORE `pack.apply`. */
  isDisposed?: () => boolean
  /** Injectable module loader for deterministic offline tests (defaults to dynamic import). */
  loadPack?: () => Promise<ChannelPackModule>
}
/** The ids the pack registers. Spelled out rather than derived from the table. */
export type ChannelProviderId =
  | 'codearts'
  | 'buddy'
  | 'workbuddy'
  | 'qoder'
  | 'qodercn'
  | 'lobsterai'
  | 'trae'
  | 'cline'
  | 'loomy'
  | 'raccoon'
  | 'minimax'
  | 'zcode'
  | 'gemini'
  | 'doubao'
export interface ChannelDescriptor {
  id: ChannelProviderId
  name: string
  org: string
  /**
   * The vendor's own API host, when the pack publishes one.
   *
   * Only two of the thirteen carry it: the pack's `buddy` adapter names
   * `apiDomain: "copilot.tencent.com"` and its `workbuddy` adapter names
   * `apiDomain: "www.workbuddy.ai"`. The other eleven have no such field —
   * they carry a `portalBase` / `apiBase` constant instead, which is where the
   * user finishes a sign-in rather than where requests go.
   *
   * This is a real value from the pack, not a guess, and that is the whole
   * reason it is optional. A card whose subtitle printed a domain we inferred
   * would be the one line on the card a user could not verify, and they would
   * have no way to tell our inference from the vendor's.
   */
  domain?: string
  accent: string
  note: string
  /**
   * How the card offers to sign in.
   *
   * Only `browser` exists any more. A second kind (`browser+sms`) used to be
   * here for Loomy, because the reference build's roster marked it
   * `login: 'browser+sms'` — its note read "微信扫码，或短信验证码备用". Copying
   * that flag made the card print "登录（短信）" on a channel whose card sat
   * next to twelve buttons reading "登录", and the user asked, fairly, "这个怎么
   * 还有个短信". The pack drives the actual flow: `account.create` returns a
   * `loginUrl` and the user finishes there, so the phone-code fallback is
   * something the vendor's own page offers, not something this card chooses.
   * Carrying it here claimed a choice we do not make.
   */
  login: 'browser'
  /**
   * Whether the vendor offers a phone-code path on its own login page.
   *
   * Raccoon's local page (`/raccoon/login` in the pack) puts a QR code and an
   * SMS form on the same screen, and its QR is the one that goes stale while
   * the user reads the message: the poll never reports "expired", so the page
   * just sits there until the five-minute timeout. The card says so next to the
   * button rather than leaving the user to rediscover it — the alternative
   * (nothing) cost the user a login attempt per channel.
   */
  smsHint?: boolean
  /**
   * A sentence shown beside the sign-in button, for a channel whose login needs explaining.
   *
   * Doubao has no QR endpoint to poll (the vendor closed it), so the button opens a browser
   * window instead — and a user who is not told that will read the empty panel as a failure.
   */
  loginHint?: 'doubao'
  /**
   * What the pack can tell us about this vendor's credits.
   *
   * Presence of the field is itself the answer: it means `credits.balances`
   * has a branch for this provider, so a balance can be shown at all. The
   * shape of that balance is not ours to invent — codearts returns a bare
   * number, cline returns US dollars, zcode returns token buckets and gemini
   * returns quota percentages — so `unit` says which of those the user is
   * looking at rather than assuming one currency for thirteen vendors.
   *
   * `claim` is `credits.claimAll` (daily check-in), `status` is
   * `credits.status` (today's claim badge). Both are absent for vendors whose
   * backend has no such endpoint; the pack answers "unsupported provider"
   * there, and a button that always fails is worse than no button.
   */
  credits?: {
    claim?: boolean
    status?: boolean
    unit?: 'tokens' | 'dollars'
    /** Percentages per quota bucket rather than a credit total. */
    quota?: boolean
  }
}
/**
 * The thirteen channels the pack registers, with the copy the card shows.
 *
 * `org`, `accent` and the login flow are lifted from the pack's own table
 * (`CHANNEL_PROVIDERS` in its client bundle) so the card and the pack cannot
 * disagree about what a channel is. Nothing here decides behaviour — the pack
 * still owns the protocol — so a channel that changes its login flow upstream
 * needs a data edit here, not a code change.
 *
 * `note` is the exception: it is ours, not the pack's, and it is Chinese on
 * purpose. The user asked for each card to state in Chinese how much of that
 * vendor's model usage is actually free, because the roster they were reading
 * said "每日免费额度" eleven times over — a phrase that names the existence of a
 * free allowance without ever saying what it is. Each line below names the
 * models on the free line and, where the vendor publishes a figure, the figure
 * itself. Where no figure is published, the line says so rather than inventing
 * a number: a quota we guessed would be the one number on the card a user would
 * plan their day around.
 */
/**
 * The roster lives in `channel-roster.ts`, which has no imports.
 *
 * It moved because the card needs the same names before the host answers, and the card runs in
 * the browser: importing them from here — a module that reads the filesystem to find the pack —
 * put `node:fs` in the client bundle, which does not load at all.
 */
/**
 * Whether this plugin's own account pool has anything in it.
 *
 * Read from the store rather than from a service, because this runs while the pack is being
 * mounted — before the rest of the plugin graph is necessarily up — and the answer decides
 * whether the pack's `buddy` / `workbuddy` lanes list themselves. An empty pool means they must:
 * they are then the only lanes that can serve anything.
 */
function poolHoldsAccounts(): boolean {
  try {
    const store = join(process.env['DSH_HOME'] ?? join(homedir(), '.dsh'), '.xdpool', 'accounts.json')
    if (!existsSync(store)) return false
    const parsed = JSON.parse(readFileSync(store, 'utf8')) as unknown
    const rows = Array.isArray(parsed)
      ? parsed
      : (parsed as { accounts?: unknown } | null)?.accounts
    return Array.isArray(rows) && rows.length > 0
  } catch {
    return false
  }
}

export const REGISTERED_CHANNELS: readonly ChannelDescriptor[] = ROSTER as readonly ChannelDescriptor[]
/**
 * The two channels this plugin already serves from its own account pool.
 *
 * Mounting the pack alongside them means both register an adapter for the same
 * id. The pack's `registerAdapterIdempotent` swallows duplicate registrations and
 * keeps the incumbent, and our own registration happens first, so the account
 * pool wins and the pack's duplicate is skipped. This set is what the card uses
 * to say "already handled above" instead of offering a login for a channel the
 * user manages elsewhere.
 */
export const POOL_OWNED_CHANNELS: ReadonlySet<string> = new Set(['buddy', 'workbuddy'])
/** Whether `value` names a channel this build knows about. */
export function isChannelProviderId(value: string): value is ChannelProviderId {
  return REGISTERED_CHANNELS.some((channel) => channel.id === value)
}
export function channelPackEntryPath(): string {
  return PACK_ENTRY
}
/** Whether the pack and its WASM sibling are both present on disk. */
export function channelPackFilesPresent(): boolean {
  return existsSync(PACK_ENTRY) && existsSync(join(dirname(PACK_ENTRY), 'qoder-auth-wasm.wasm'))
}
/**
 * Mount the pack on `ctx`.
 *
 * Failure-tolerant on purpose: the pack is a bonus lane, so a host composition
 * that lacks `credentials`, `commands` or `llm` must still load the account
 * pool. The caller is expected to have gated the call on the pack's own declared
 * `inject` (all three services); this function then only has to survive a load
 * or mount failure, which it reports rather than throwing.
 *
 * THE `/api/channel-pack` ROUTE IS NOT OURS TO REGISTER
 *
 * This bundle is byte-identical to the one the sibling login-channel build
 * (`dsh-our-free-model`) already mounts, and both register the exact same fetch
 * route. The host's connection service throws on a duplicate — `connection:
 * exact Fetch route "/api/channel-pack" is already registered` — and it exposes
 * only `register`, with no query for what is already claimed, so nothing here
 * can ask "is that mine?" before reaching for it. Whichever plugin mounts first
 * owns the route, and the other's card talks to the owner's pack, which serves
 * the same thirteen channels either way.
 *
 * THE SAME COLLISION ARRIVES EARLIER, AS A CORDIS SERVICE
 *
 * A second copy of the pack does not reach the fetch route at all. Its
 * `apply` builds `new CodeArtsAuth(ctx)` (:67588) long before it registers the
 * RPC endpoints, and the cordis `Service` base class registers itself in its
 * constructor (`@deepseek-ai/cordis`, `Service.constructor` →
 * `ctx.reflect.provide`), which throws `service "codeartsAuth" has been
 * registered at <our-free-model>` on the first duplicate. That is why the page
 * used to print "the login channel could not start" while scanning worked
 * perfectly: the winner had the route, the loser never got as far as asking
 * for it. Both throws describe one event — a second mount of an identical pack
 * — so both are reported as the same cosmetic outcome.
 *
 * Losing that race is therefore a cosmetic failure, not a functional one, and it
 * is reported as such: the page says the channels are already served elsewhere
 * and offers the sibling's own page, instead of printing a raw host error at the
 * user. The distinction is kept in the state because "someone else owns it" and
 * "this host cannot run it" call for different wording.
 *
 * The dynamic import is deliberate even though the file is vendored: pulling a
 * 68k-line bundle into the module graph would add its own top-level cost to
 * every startup of a plugin that is really an account pool, and the pack is only
 * needed when the user opens the channel page.
 *
 * Returns a handle whose `state()` reports what happened. A silently absent
 * channel list is the one failure mode a user cannot diagnose for themselves.
 */
export function mountChannelPack(
  ctx: unknown,
  logger?: ChannelPackLogger,
  pool: () => string = () => 'priority',
  lifecycle: MountChannelPackLifecycleOptions = {},
): MountedChannelPack {
  let state: ChannelPackState = { state: 'pending' }
  const envKey = 'DSH_XDPOOL_OWNS_POOL_LANES'
  // Capture BEFORE mount mutates process.env so dispose/failure never leaks process state.
  const prevOwnsLanesEnv = process.env[envKey]
  let disposed = false
  let ownsEnvModified = false

  const restoreOwnsLanesEnv = (): void => {
    if (!ownsEnvModified) return
    ownsEnvModified = false
    if (prevOwnsLanesEnv === undefined) delete process.env[envKey]
    else process.env[envKey] = prevOwnsLanesEnv
  }

  const isCancelled = (): boolean => disposed || (lifecycle.isDisposed?.() ?? false)

  const dispose = (): void => {
    disposed = true
    restoreOwnsLanesEnv()
    if (state.state === 'pending') state = { state: 'unavailable', reason: 'channel-pack-disposed-before-mount' }
  }

  if (!lifecycle.loadPack && !channelPackFilesPresent()) {
    state = {
      state: 'unavailable',
      reason: 'vendor/channel-pack is missing from the installed package',
    }
    logger?.warn?.(`[xdpool] ${state.reason}; the login channels are disabled`)
    return { state: () => state, dispose }
  }
  const loader = lifecycle.loadPack ?? (() => import(PACK_ENTRY_URL) as Promise<ChannelPackModule>)
  void loader()
    .then((loaded) => {
      // CRITICAL: disposal check AFTER async import and BEFORE `pack.apply`.
      if (isCancelled()) {
        restoreOwnsLanesEnv()
        if (state.state === 'pending') state = { state: 'unavailable', reason: 'channel-pack-disposed-before-mount' }
        return
      }
      const pack = ((loaded as { default?: ChannelPackModule }).default ?? loaded) as ChannelPackModule
      if (typeof pack.apply !== 'function') {
        state = { state: 'unavailable', reason: 'the channel pack exposes no apply()' }
        logger?.warn?.(`[xdpool] ${state.reason}; the login channels are disabled`)
        return
      }
      ownsEnvModified = true
      if (poolHoldsAccounts()) process.env[envKey] = 'buddy,workbuddy'
      else delete process.env[envKey]
      publishChannelUsage(pool())
      // Re-check immediately before the actual side-effectful apply call.
      if (isCancelled()) {
        restoreOwnsLanesEnv()
        state = { state: 'unavailable', reason: 'channel-pack-disposed-before-mount' }
        return
      }
      try {
        pack.apply(ctx, { disableOpencode: true })
      } catch (error) {
        restoreOwnsLanesEnv()
        throw error
      }
      if (isCancelled()) restoreOwnsLanesEnv()
      state = { state: 'ready', providers: REGISTERED_CHANNELS.length }
      logger?.info?.(`[xdpool] free-channel pack mounted (${REGISTERED_CHANNELS.length} login channels)`)
    })
    .catch((error: unknown) => {
      restoreOwnsLanesEnv()
      if (isCancelled()) return
      if (isDuplicateMountError(error)) {
        state = {
          state: 'unavailable',
          reason: ROUTE_OWNED_ELSEWHERE,
          code: CHANNEL_PACK_OWNED_ELSEWHERE_CODE,
          ownedBySibling: true,
        }
        logger?.info?.(
          `[xdpool] the login channels are already served by another plugin (code=${CHANNEL_PACK_OWNED_ELSEWHERE_CODE}, reason=${ROUTE_OWNED_ELSEWHERE}); the account pool is unaffected`,
        )
        return
      }
      state = { state: 'unavailable', reason: errorMessage(error) }
      logger?.warn?.(`[xdpool] free-channel pack unavailable (${state.reason}); the account pool is unaffected`)
    })
  return { state: () => state, dispose }
}
/**
 * Why a duplicate mount is not a failure worth an error line.
 *
 * Re-exported from the wire module so both halves cannot drift: the host writes
 * it into the document's `reason`, and the card compares against it to choose
 * between "this host cannot run the channels" and "another plugin already runs
 * them". The value lives in `status-paths.ts` because that module is what the
 * browser bundle is allowed to import by value — `channels.ts` reaches `node:fs`.
 */
export { ROUTE_OWNED_ELSEWHERE, CHANNEL_PACK_OWNED_ELSEWHERE_CODE }
/**
 * Whether this throw means another copy of the pack is already mounted.
 *
 * Both hosts spellings are matched, each on both halves of its sentence, because
 * the API offers no error type and no code — the message is the only signal.
 *
 * - `connection: exact Fetch route "/api/channel-pack" is already registered`
 *   from `@deepseek-ai/dsh-client-connection`: the pack reached its own
 *   `connection.fetch.register` and the sibling owns that route. Half-matched on
 *   purpose: a message that merely mentions a route is not proof of a collision,
 *   and treating one as the other would hide a real mount failure behind "someone
 *   else has it".
 * - `service "codeartsAuth" has been registered at <our-free-model>` from
 *   `@deepseek-ai/cordis`: the sibling already constructed the same service
 *   class, so this copy dies before it reaches the route. Half-matched again —
 *   `service "…"` is generic enough that an unrelated provider clash would
 *   otherwise be misreported as a takeover.
 *
 * The `<our-free-model>` in the message is the winning fiber's name, not a
 * contract, so no name is matched: this build must keep working when the sibling
 * is absent.
 */
function isDuplicateMountError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const message = error.message
  const route = /exact Fetch route/u.test(message) && /already registered/u.test(message)
  const service = /service "/u.test(message) && /has been registered at </u.test(message)
  return route || service
}
/**
 * The shapes the card reads back from the pack's own RPC route.
 *
 * Declared here rather than imported: the bundle is untyped and publishes no
 * types, so a cast at the call site would hide the real contract — and this
 * contract is the one thing on the card that is not ours to change.
 */
export interface ChannelRpcEnvelope {
  ok: boolean
  value?: unknown
  error?: { code?: string; message?: string }
}
/** `account.create` → the account being created and where to sign in. */
export interface ChannelAccountCreated {
  accountId: string
  loginUrl: string
}
/** `login.poll` → whether the login finished. */
export interface ChannelLoginPoll {
  done: boolean
  success?: boolean
  error?: string
}
/** `account.list` → one connected account. */
export interface ChannelAccount {
  id: string
  provider: string
  nickname?: string
  label?: string
  enabled?: boolean
  /**
   * When the credential runs out, in epoch milliseconds; absent when the
   * vendor does not publish an expiry or the login never finished.
   *
   * The two are not the same and are not merged here: a placeholder row
   * (nickname still the generated id) and a completed login can both exist in
   * the pack's list, and only the difference in this field tells them apart.
   */
  expiresAt?: number
  /** Whether the pack can renew this credential without a new login. */
  refreshable?: boolean
  /**
   * When the pack wrote this row, in epoch milliseconds.
   *
   * The one field that can answer "which channel did I add most recently" without
   * guessing: the pack stamps it at `account.create` and keeps it through the
   * rename that a completed login performs. Absent for a row the pack synthesised
   * from a credential it found on disk with no pool entry (that path writes
   * `createdAt: 0`), which is why the readers treat a missing or zero stamp as
   * "unknown" rather than as "very old".
   */
  createdAt?: number
  /**
   * Remaining credits as the status bridge reports them, when present.
   *
   * Shape matches the status route { total, used, remaining, unit }; duck-typed
   * here (see where it is consumed) because a channel pack does not publish
   * credits at all and the card must still render those accounts.
   */
  credits?: { total?: number; used?: number; remaining?: number; unit?: string }
  /**
   * 这个账号的登录态已被上游拒绝（`credentialDead`）。
   *
   * 池文档里一直有这个字段，但 lane 的账号行以前没把它带过来，于是卡片只能看
   * 到「启用中」——徽标是绿的「正常」，积分却是 0，用户无从判断该重登。
   * 现在由 `readLaneAccounts` 原样透传；缺省表示「没有这个标记」，不是「正常」。
   */
  credentialDead?: boolean
  /**
   * 为什么被判失效（`revoked` / `expired` / `gateway_rejected`），见 status 文档。
   *
   * 卡片据此区分「需重新授权」和「已过期」；缺省表示后端没给原因，按「登录失效」讲。
   */
  credentialDeadReason?: 'revoked' | 'expired' | 'gateway_rejected'
  /**
   * 上一次读余额失败时的脱敏分类（见 `credential-errors.ts`）。
   *
   * 界面用它决定是「登录失效」还是「查询失败，稍后重试」，不读长文案。
   */
  creditsErrorKind?: string
  /**
   * 这个账号是不是账号池的首选。
   *
   * 首选是**整个池**的属性（下一次请求优先用它），不是某个渠道的 ——
   * 后端把它放在 `/dsh-xdpool/accounts/preferred` 上。
   * `account.list` 回来时会带上这个标记。
   */
  preferred?: boolean
}
/** What `apply` and `inject` look like on the bundle. */
export interface ChannelPackLogger {
  info?: (message: string) => void
  warn?: (message: string) => void
}
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 300)
  return String(error).slice(0, 300)
}
