import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ROUTE_OWNED_ELSEWHERE } from './status-paths.ts'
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
  | { state: 'unavailable'; reason: string }
export interface MountedChannelPack {
  /** Current mount state, read by the card on every poll. */
  state(): ChannelPackState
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
export function mountChannelPack(ctx: unknown, logger?: ChannelPackLogger): MountedChannelPack {
  let state: ChannelPackState = { state: 'pending' }
  if (!channelPackFilesPresent()) {
    state = {
      state: 'unavailable',
      reason: 'vendor/channel-pack is missing from the installed package',
    }
    logger?.warn?.(`[xdpool] ${state.reason}; the login channels are disabled`)
    return { state: () => state }
  }
  void import(PACK_ENTRY_URL)
    .then((loaded) => {
      const pack = loaded as ChannelPackModule
      if (typeof pack.apply !== 'function') {
        state = { state: 'unavailable', reason: 'the channel pack exposes no apply()' }
        logger?.warn?.(`[xdpool] ${state.reason}; the login channels are disabled`)
        return
      }
      // `disableOpencode` because OpenCode is not an IDE this host runs. The pack
      // would otherwise register an OpenCode account lane with no way to reach
      // it, and its `account.create` for that provider would fail at the point
      // where a user is waiting on a login.
      /**
       * Tell the pack which lanes this plugin serves (2.7.7).
       *
       * Both register adapters for the same two account pools: this plugin under `xdpool` /
       * `xdpool-global` (its own pool, which is where a desktop-discovered account lives) and
       * the pack under `buddy` / `workbuddy` (its own pool, empty in that case). Listing both is
       * what produced four picker groups; dropping this plugin's two is what made those
       * accounts' models disappear entirely.
       *
       * So the plugin keeps its registrations and the pack's lanes stand aside — decided HERE,
       * at mount, because only this side knows whether it holds accounts.
       *
       * The decision is read from the pool rather than assumed: a machine where nobody signed
       * into either lane must still get the pack's own listing, since that is the only one that
       * can work there.
       *
       * ⚠️ This variable is PROCESS-WIDE, and that is the trap.
       *
       * `dsh-our-free-model` vendors the byte-identical pack and mounts it in the same process.
       * Its `registerAdapterIdempotent` reads this same variable, so an unconditional write here
       * makes the sibling's pack skip `buddy`/`workbuddy` registration too — two lanes lose
       * every model and every account there. And when this mount is the loser of the route race
       * (see the catch below), the write has no benefit for us at all: our own pack never got
       * far enough to read it.
       *
       * So the write is now opt-in. Losing the picker de-duplication that motivated 2.7.7 is a
       * cosmetic cost; silently emptying a sibling plugin's lanes is not.
       */
      if (process.env['DSH_XDPOOL_ALLOW_LANE_YIELD'] === '1' && poolHoldsAccounts()) {
        process.env['DSH_XDPOOL_OWNS_POOL_LANES'] = 'buddy,workbuddy'
      } else {
        delete process.env['DSH_XDPOOL_OWNS_POOL_LANES']
      }
      /**
       * The per-channel usage strategies, handed to the pack.
       *
       * The channel page's 「账号使用方式」 writes these; the pack's `getAvailableAccount` reads
       * them when it picks an account. Passing them through the environment is what lets the
       * pane work on the accounts the pack holds — which, for a scan login, is all of them.
       */
      publishChannelUsage()
      pack.apply(ctx, { disableOpencode: true })
      state = { state: 'ready', providers: REGISTERED_CHANNELS.length }
      logger?.info?.(`[xdpool] free-channel pack mounted (${REGISTERED_CHANNELS.length} login channels)`)
    })
    .catch((error: unknown) => {
      // Losing the mount race to the sibling build is one event with two
      // spellings: the fetch route if the pack got that far, the cordis service
      // if it did not. Both mean "the other copy already owns this", so both get
      // the sibling's own words rather than the host's internal wording.
      if (isDuplicateMountError(error)) {
        state = { state: 'unavailable', reason: ROUTE_OWNED_ELSEWHERE }
        logger?.info?.(
          `[xdpool] the login channels are already served by another plugin (${ROUTE_OWNED_ELSEWHERE}); the account pool is unaffected`,
        )
        return
      }
      state = { state: 'unavailable', reason: errorMessage(error) }
      logger?.warn?.(`[xdpool] free-channel pack unavailable (${state.reason}); the account pool is unaffected`)
    })
  return { state: () => state }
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
export { ROUTE_OWNED_ELSEWHERE }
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