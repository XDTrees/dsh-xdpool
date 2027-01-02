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
export const POOL_STATUS_PATH = '/dsh-xdpool/status'
/** Runtime run-mode query and atomic live-switch endpoint (`magpie` <-> `local`). */
export const POOL_MODE_PATH = '/dsh-xdpool/mode'
/** Magpie-mode control plane routes (Magpie is the only backend in this mode). */
export const POOL_MAGPIE_STATUS_PATH = '/dsh-xdpool/magpie/status'
export const POOL_MAGPIE_PAIR_START_PATH = '/dsh-xdpool/magpie/pair/start'
export const POOL_MAGPIE_PAIR_STATUS_PATH = '/dsh-xdpool/magpie/pair/status'
export const POOL_MAGPIE_UNPAIR_PATH = '/dsh-xdpool/magpie/unpair'
export const POOL_MAGPIE_USAGE_PATH = '/dsh-xdpool/magpie/usage'
export const POOL_MAGPIE_QUOTAS_PATH = '/dsh-xdpool/magpie/quotas'
export const POOL_MAGPIE_ACCOUNTS_PATH = '/dsh-xdpool/magpie/accounts'
export const POOL_MAGPIE_CATALOG_PATH = '/dsh-xdpool/magpie/catalog'
export const POOL_MAGPIE_PROVIDERS_PATH = '/dsh-xdpool/magpie/providers'
export const POOL_MAGPIE_PROVIDER_MODELS_PATH = '/dsh-xdpool/magpie/provider/models'
export const POOL_MAGPIE_GROUPS_PATH = '/dsh-xdpool/magpie/groups'
export const POOL_MAGPIE_PLUGINS_PATH = '/dsh-xdpool/magpie/plugins'
export const POOL_MAGPIE_GATEWAY_KEYS_PATH = '/dsh-xdpool/magpie/gateway-keys'
export const POOL_MAGPIE_ACTION_PATH = '/dsh-xdpool/magpie/action'
export const POOL_MAGPIE_MIGRATION_PLAN_PATH = '/dsh-xdpool/magpie/migration/plan'
/**
 * Bridge v0.3 snapshot/quota thin routes — ALWAYS mounted (both Local and Magpie model lanes).
 * Connection/pairing/read-only quota viewing is decoupled from switching model lanes.
 */
export const POOL_MAGPIE_SNAPSHOT_PATH = '/dsh-xdpool/magpie/snapshot'
export const POOL_MAGPIE_SNAPSHOT_REFRESH_PATH = '/dsh-xdpool/magpie/snapshot/refresh'
export const POOL_MAGPIE_CHECKIN_PATH = '/dsh-xdpool/magpie/checkin'
export const POOL_MAGPIE_DIAGNOSTIC_PATH = '/dsh-xdpool/magpie/diagnostic'
export const POOL_MAGPIE_HANDSHAKE_RESET_PATH = '/dsh-xdpool/magpie/pair/reset'
/** One-way local → Magpie migration handoff state machine (P4). */
export const POOL_MAGPIE_MIGRATION_HANDOFF_PATH = '/dsh-xdpool/magpie/migration/handoff'
/** Explicit status code when a sibling plugin already owns `/api/channel-pack`. */
export const CHANNEL_PACK_OWNED_ELSEWHERE_CODE = 'CHANNEL_PACK_OWNED_ELSEWHERE'
/** Local Magpie Fusion bridge routes (coexists with magpieMode under a separate prefix). */
export const POOL_MAGPIE_FUSION_STATUS_PATH = '/dsh-xdpool/magpie-fusion/status'
export const POOL_MAGPIE_FUSION_ACTION_PATH = '/dsh-xdpool/magpie-fusion/action'
export const POOL_MAGPIE_FUSION_CONFIG_PATH = '/dsh-xdpool/magpie-fusion/config'
export const POOL_MAGPIE_FUSION_MARKET_PATH = '/dsh-xdpool/magpie-fusion/market'
export const POOL_MAGPIE_FUSION_PLUGIN_ACTION_PATH = '/dsh-xdpool/magpie-fusion/plugin-action'
export const POOL_MAGPIE_FUSION_ICON_PATH = '/dsh-xdpool/magpie-fusion/icon'
/** Plugin-owned local account rescan endpoint (re-read desktop snapshots). */
export const POOL_RESCAN_PATH = '/dsh-xdpool/accounts/rescan'
/**
 * Re-fetch the upstream model catalog for both regions.
 *
 * Separate from {@link POOL_RESCAN_PATH} because they answer different
 * questions, and conflating them misled users: "detect accounts again" only
 * re-read the desktop snapshots, so it could NOT recover a model list that had
 * fallen back to the static table after a failed startup fetch. The only way
 * out was restarting DSH.
 */
export const POOL_CATALOG_REFRESH_PATH = '/dsh-xdpool/models/refresh'
/** Plugin-owned cooldown reset endpoint (clear all 429 cooldowns). */
export const POOL_RESET_COOLDOWN_PATH = '/dsh-xdpool/cooldowns/reset'
/** Plugin-owned daily check-in action endpoint (claim today's reward). */
export const POOL_CHECKIN_PATH = '/dsh-xdpool/checkin'
/** Plugin-owned model-selection save endpoint (writes the settings section). */
export const POOL_MODELS_SAVE_PATH = '/dsh-xdpool/models/save'
/** Switch one account in or out of the pool (card toggle). */
export const POOL_ACCOUNT_DISABLE_PATH = '/dsh-xdpool/accounts/disabled'
/** Force-renew one account's sign-in (card refresh). */
export const POOL_ACCOUNT_REFRESH_PATH = '/dsh-xdpool/accounts/refresh'
/**
 * Throw one account out of the pool for good, or take it back.
 *
 * Separate from the disable route because the semantics differ: disabling is a
 * rotation preference the account survives, ignoring survives the account.
 */
export const POOL_ACCOUNT_IGNORE_PATH = '/dsh-xdpool/accounts/ignored'
/**
 * 彻底删除一个已移出的账号：清掉本地凭据并留下墓碑。
 *
 * 与 ignore 分开是因为它不可逆：ignore 只是读侧过滤，凭据还在；purge 会把
 * `accounts.json` 里那一行和插件自己的快照副本一起清掉，同时在忽略清单里留一条
 * `purgedAt` 墓碑 —— 没有墓碑，下一次扫描就会把账号从桌面端的 `.info` 重新读回来。
 */
export const POOL_ACCOUNT_PURGE_PATH = '/dsh-xdpool/accounts/purge'
/**
 * 显式重新登录/添加成功后，把这个账号从「已移出 / 墓碑」里放回来。
 *
 * 只由**用户主动发起**的登录链路调用（渠道页扫码成功、`import` 导入）：墓碑挡的是
 * 被动回扫，不该顺手挡住用户自己重新授权的那一次。路由要求带上渠道与 pack 侧
 * 的登录 id，由后端据此解析出池子里的账号身份，不接受"把清单整个清空"这种请求。
 */
export const POOL_ACCOUNT_ADOPT_PATH = '/dsh-xdpool/accounts/adopt'
/** Run one automation job immediately, so the card can verify it on demand. */
export const POOL_AUTOMATION_RUN_PATH = '/dsh-xdpool/automation/run'
/**
 * Turn the daily-points automation on or off, and APPLY it.
 *
 * The settings form already carries the same field, but a form write only
 * persists the document: the running scheduler is re-applied by a host event
 * that some builds never emit, so the switch could save "on" and still read
 * "off" forever. This route writes and applies in one step, then answers the
 * scheduler's own status — the card reads what actually happened.
 */
export const POOL_AUTOMATION_SET_PATH = '/dsh-xdpool/automation/set'

/** Is there a newer build of this plugin? */
export const POOL_UPDATE_CHECK_PATH = '/dsh-xdpool/update'

/** Opt-in, redacted verbose upstream log switch (`.xdpool/verbose.log`). */
export const POOL_VERBOSE_LOG_PATH = '/dsh-xdpool/verbose-log'

/** Marvis (腾讯应用宝 AI): the stored accounts, and how to forget them. */
export const POOL_MARVIS_SESSION_PATH = '/dsh-xdpool/marvis/session'

/** Open a browser and drive a QQ / WeChat sign-in there. */
export const POOL_MARVIS_LOGIN_PATH = '/dsh-xdpool/marvis/login'

/** Swap a pasted callback URL for a session. */
export const POOL_MARVIS_PASTE_PATH = '/dsh-xdpool/marvis/paste'

/** The daily token wallet. */
export const POOL_MARVIS_WALLET_PATH = '/dsh-xdpool/marvis/wallet'
/** Manually renew one or all Marvis accounts' login tokens. */
export const POOL_MARVIS_REFRESH_PATH = '/dsh-xdpool/marvis/refresh'
/** Marvis 的 system 首行改写设置：GET 读当前值，POST 改写。 */
export const POOL_MARVIS_OPTIONS_PATH = '/dsh-xdpool/marvis/options'
/** Marvis 的本地签名组件状态：GET 读，POST 强制重新检测并静默拷贝。 */
export const POOL_MARVIS_NATIVE_PATH = '/dsh-xdpool/marvis/native'

/** One Marvis slot's servedModel observation summary, keyed by slot id. */
export interface PoolWebMarvisServedModel {
  /** The real model name the upstream last reported in the response `model` field. */
  last: string
  /** When that observation was recorded (epoch ms). */
  lastAt: number
  /** Last N observations aggregated by model name (N = 20, counts sum to at most 20). */
  recent: readonly { model: string; count: number }[]
}

/** Read-only servedModel summary for every observed Marvis slot. */
export type PoolWebMarvisServedModels = Readonly<Record<string, PoolWebMarvisServedModel>>

/** AStudio (科大讯飞 Astron Studio): the stored accounts. */
export const POOL_ASTUDIO_SESSION_PATH = '/dsh-xdpool/astudio/session'
/** AStudio: browser sign-in on the web console (phone + SMS code). */
export const POOL_ASTUDIO_BROWSER_LOGIN_PATH = '/dsh-xdpool/astudio/browser-login'
/** Take a pasted credential. */
export const POOL_ASTUDIO_LOGIN_PATH = '/dsh-xdpool/astudio/login'
/** Points balance and membership. */
export const POOL_ASTUDIO_WALLET_PATH = '/dsh-xdpool/astudio/wallet'
/** The daily login reward. */
export const POOL_ASTUDIO_CHECKIN_PATH = '/dsh-xdpool/astudio/checkin'

/** MagiCrew 国内: session, points, check-in. */
/** MagiCrew: phone + password sign-in (the JWT paste stays as the fallback). */
export const POOL_MAGICREW_CN_LOGIN_PATH = '/dsh-xdpool/magicrew/login'
export const POOL_MAGICREW_INTL_LOGIN_PATH = '/dsh-xdpool/magicrew-intl/login'
export const POOL_MAGICREW_CN_SESSION_PATH = '/dsh-xdpool/magicrew/session'
export const POOL_MAGICREW_CN_WALLET_PATH = '/dsh-xdpool/magicrew/wallet'
export const POOL_MAGICREW_CN_CHECKIN_PATH = '/dsh-xdpool/magicrew/checkin'
/** MagiCrew 国际: its own account, its own balance. */
export const POOL_MAGICREW_INTL_SESSION_PATH = '/dsh-xdpool/magicrew-intl/session'
export const POOL_MAGICREW_INTL_WALLET_PATH = '/dsh-xdpool/magicrew-intl/wallet'
export const POOL_MAGICREW_INTL_CHECKIN_PATH = '/dsh-xdpool/magicrew-intl/checkin'
/**
 * 账号列表 / 开关 / 删单个账号。
 *
 * 和 session 分开：session 管「登录/退出」这条线，accounts 管「池子里这几个号」。
 * 一个渠道多个账号时，退出整站和删掉某一个号是两件事。
 */
export const POOL_MAGICREW_CN_ACCOUNTS_PATH = '/dsh-xdpool/magicrew/accounts'
export const POOL_MAGICREW_INTL_ACCOUNTS_PATH = '/dsh-xdpool/magicrew-intl/accounts'

/** Accio (阿里): the stored account, and the quota buckets. */
export const POOL_ACCIO_SESSION_PATH = '/dsh-xdpool/accio/session'
/** Accio: OAuth 2.0 + PKCE, on a loopback of our own. */
export const POOL_ACCIO_OAUTH_LOGIN_PATH = '/dsh-xdpool/accio/oauth-login'
export const POOL_ACCIO_QUOTA_PATH = '/dsh-xdpool/accio/quota'


/** MonkeyCode 国内: session and wallet. */
export const POOL_MONKEYCODE_CN_SESSION_PATH = '/dsh-xdpool/monkeycode/session'
/** MonkeyCode: browser sign-in (the session cookie is HttpOnly). */
export const POOL_MONKEYCODE_CN_BROWSER_LOGIN_PATH = '/dsh-xdpool/monkeycode/browser-login'
export const POOL_MONKEYCODE_INTL_BROWSER_LOGIN_PATH = '/dsh-xdpool/monkeycode-intl/browser-login'
export const POOL_MONKEYCODE_CN_WALLET_PATH = '/dsh-xdpool/monkeycode/wallet'
/** MonkeyCode 国际: its own account. */
export const POOL_MONKEYCODE_INTL_SESSION_PATH = '/dsh-xdpool/monkeycode-intl/session'
export const POOL_MONKEYCODE_INTL_WALLET_PATH = '/dsh-xdpool/monkeycode-intl/wallet'

/** 百智云: the stored key and session, the wallet, and the daily credit. */
export const POOL_BAIZHI_SESSION_PATH = '/dsh-xdpool/baizhi/session'
/** 百智云: browser sign-in, which also fetches the API key. */
export const POOL_BAIZHI_BROWSER_LOGIN_PATH = '/dsh-xdpool/baizhi/browser-login'
export const POOL_BAIZHI_WALLET_PATH = '/dsh-xdpool/baizhi/wallet'
export const POOL_BAIZHI_CHECKIN_PATH = '/dsh-xdpool/baizhi/checkin'

/** AutoClaw 国际: session and the five-bucket wallet. */
export const POOL_AUTOCLAW_INTL_SESSION_PATH = '/dsh-xdpool/autoclaw/session'
/** AutoClaw: SMS sign-in (send a code, then exchange it). */
export const POOL_AUTOCLAW_INTL_SEND_CODE_PATH = '/dsh-xdpool/autoclaw/send-code'
export const POOL_AUTOCLAW_INTL_CODE_LOGIN_PATH = '/dsh-xdpool/autoclaw/code-login'
export const POOL_AUTOCLAW_CN_SEND_CODE_PATH = '/dsh-xdpool/autoclaw-cn/send-code'
export const POOL_AUTOCLAW_CN_CODE_LOGIN_PATH = '/dsh-xdpool/autoclaw-cn/code-login'
export const POOL_AUTOCLAW_INTL_WALLET_PATH = '/dsh-xdpool/autoclaw/wallet'
/** AutoClaw 国内: its own account on a different host. */
export const POOL_AUTOCLAW_CN_SESSION_PATH = '/dsh-xdpool/autoclaw-cn/session'
export const POOL_AUTOCLAW_CN_WALLET_PATH = '/dsh-xdpool/autoclaw-cn/wallet'

/** Install the newest build. The host applies it on the next start. */
export const POOL_UPDATE_INSTALL_PATH = '/dsh-xdpool/update/install'

/** Read or switch the update channel (`stable` default | `dev`). */
export const POOL_UPDATE_CHANNEL_PATH = '/dsh-xdpool/update/channel'
/** Set or clear one account's reserved-credit floor. */
export const POOL_CREDIT_RESERVE_PATH = '/dsh-xdpool/accounts/credit-reserve'
/**
 * Estimated credit spend, per channel and per model.
 *
 * Derived from the pack's own token ledger, never from a credit counter — the pack
 * records tokens, and the vendor's balance is only visible when it is read again. The
 * arithmetic (tokens ÷ 1e6 × the model's published multiplier) and the honesty about
 * its error live in `credits.ts`.
 *
 * `?days=N` limits the window; the ledger keeps 90 days.
 */
export const POOL_CREDITS_SPEND_PATH = '/dsh-xdpool/credits/spend'
/**
 * Credits actually spent TODAY, measured rather than priced.
 *
 * A different question from {@link POOL_CREDITS_SPEND_PATH}, and the difference is
 * the reason this route exists: the spend document is built from the pack's token
 * ledger, and a pack that has stopped writing it returns an empty window — which
 * reads, on screen, as "you used nothing". This route instead asks cost-meter what it
 * OBSERVED: that plugin samples every pooled account's balance and books each drop
 * under the local day, so its total survives a DSH restart and covers work done by
 * anything else using the same accounts.
 *
 * GET only, no parameters. `available: false` means nothing has been recorded for the
 * day, which is not the same answer as `total: 0`.
 */
export const POOL_CREDITS_TODAY_PATH = '/dsh-xdpool/credits/today'
/**
 * The dashboard's own document: real credit spend and grants per account and day.
 *
 * A ROUTE OF ITS OWN, not a field on the status document, and not a reuse of
 * {@link POOL_CREDITS_SPEND_PATH}. Three reasons, all of them measured:
 *
 *   - it costs the upstream meter ~30 requests per account (the window has to be
 *     walked a day at a time; the meter rate-limits a burst with a bare 429), so
 *     it must never ride the 30-second status poll;
 *   - it is the only figure in the plugin taken from what the vendor actually
 *     CHARGED rather than from tokens × a coefficient, and folding it into the
 *     token ledger's route would let the two be confused;
 *   - the payload is a month of per-day, per-account rows, which is orders of
 *     magnitude larger than any other document the card reads.
 *
 * The host caches the assembled document for a few minutes; `?refresh=1` forces a
 * re-read, which is what the panel's own "refresh" button sends.
 */
export const POOL_SPEND_REPORT_PATH = '/dsh-xdpool/spend/report'
/**
 * Name the account to try first, or hand the choice back to the strategy.
 *
 * A route rather than a settings write for the reason the ignore list is a file:
 * the CLI has no settings service, so a card-only settings key could be written
 * by the card and never by `dsh-xdpool prefer`. The route owns the
 * write, pushes it into the pool immediately so the very next request sees it,
 * and is the one path both halves share.
 */
export const POOL_ACCOUNT_PREFER_PATH = '/dsh-xdpool/accounts/preferred'
/**
 * Read the aggregate lane's state: every registry provider, its saved setting
 * (never its key), and whether it can serve anything right now.
 *
 * Separate from {@link POOL_STATUS_PATH} because it answers a different
 * question — "what can I configure" rather than "what is my pool doing" — and
 * because its payload is the WHOLE roster. Folding 76 provider records into the
 * status document would make every 30-second poll of the pool card carry a
 * directory nobody reads most of the time.
 */
export const POOL_AGGREGATE_PATH = '/dsh-xdpool/aggregate'
/**
 * Save one aggregate provider's setting: its key, its on/off switch, its base-URL
 * override, or the model ids a listing round discovered.
 *
 * POST only, and one provider per request — read-modify-write on the host side,
 * so two tabs editing two providers cannot clobber each other.
 */
export const POOL_AGGREGATE_SAVE_PATH = '/dsh-xdpool/aggregate/save'
/**
 * Verify one provider's key with a cheap non-generating call, and report what
 * its listing answered.
 *
 * Its own route because it is the only aggregate action that talks to the
 * network: a probe must never run as a side effect of saving a setting, or
 * "save" would silently spend the user's rate limit.
 */
export const POOL_AGGREGATE_TEST_PATH = '/dsh-xdpool/aggregate/test'
/**
 * Send one real streaming call to one model and report how it answered.
 *
 * Its own route, and POST-only, for the same reason the provider probe is: this
 * is the one action in the plugin that spends the user's credits, so it must
 * never be reachable by a prefetch, a GET, or any side effect of opening a
 * settings page. A GET here would let a browser — or anything else that can
 * reach a loopback port — fire unlimited billed calls by walking URLs.
 *
 * `provider` and `model` are resolved through the host's own adapter registry
 * rather than through this plugin's lanes, because that registry is the only
 * place that knows which credential and endpoint a given provider id serves.
 */
export const POOL_MODEL_PROBE_PATH = '/dsh-xdpool/model/test'
/**
 * POST-only: set one model's image answer for one channel.
 *
 * The card's model menu offers three answers (switched on / switched off /
 * follow the channel), and all three have to land somewhere the attachment gate
 * reads. Two of the thirteen channels keep theirs in the region selection
 * (`imageModelIds` / `imageOffModelIds`); the rest use the plugin's own
 * per-channel dictionaries. The card does not know that split — it names a
 * channel, a model and one of the three answers, and this route decides.
 *
 * POST rather than a settings-form field for the same reason as the probe: the
 * write has to take effect without a restart, and the settings service's write
 * notification is not guaranteed on every host line.
 */
export const POOL_MODEL_IMAGE_PATH = '/dsh-xdpool/model/image'
/** The three answers a model's image switch accepts. */
export type PoolWebImageOverride = 'on' | 'off' | 'default'
/**
 * POST-only: ask what models several login channels contribute right now.
 *
 * A route rather than more fields on {@link POOL_CHANNELS_PATH} because the
 * answer changes as accounts come and go while the roster does not, and the
 * login page polls only its own logins — folding live per-provider catalogues
 * into the roster document would either go stale the moment someone signed in,
 * or make every page refresh spend a round trip on thirteen providers.
 *
 * Read from the host rather than from the pack's own `model.list`, because the
 * pack keeps only `id`, `name` and two flags and throws away exactly the fields
 * this is for. The host's catalogue is the same one the model picker reads, so
 * the two agree by construction instead of by luck.
 */
export const POOL_CHANNEL_MODELS_PATH = '/dsh-xdpool/channels/models'
/** The body of {@link POOL_CHANNEL_MODELS_PATH}. */
export interface PoolWebChannelModelsRequest {
  providers: readonly string[]
  /**
   * Model ids the caller already knows, per provider.
   *
   * The listing (`llm.listModels`) is the natural place to read a channel's ids
   * from, but it sits behind the pack's credential gate: a provider the host
   * considers invisible answers `[]`, and the card then had nothing to attach
   * facts to — which is why every channel row printed no window and "text
   * only". The ids are not in question here (the caller just rendered them from
   * `model.list`), so when they are supplied the host resolves facts for them
   * directly and only falls back to the listing for providers it was not told
   * about.
   */
  ids?: Readonly<Record<string, readonly string[]>>
}
/**
 * One model's facts, exactly as the host's catalogue spells them.
 *
 * Every optional field is absent when the host does not know it, which is the
 * common case: modalities are only reported by adapters that publish them, and a
 * missing window is missing rather than a default.
 */
export interface PoolWebChannelModel {
  id: string
  name: string
  contextWindow?: number
  maxTokens?: number
  inputModalities?: readonly string[]
  description?: string
}
/**
 * The answer, keyed by the provider ids that were asked about.
 *
 * A provider missing from the map was not answered for at all — not signed in,
 * or no adapter under that id. An empty array is a provider that was asked and
 * genuinely publishes nothing; the two are different and the page shows them
 * differently.
 */
export interface PoolWebChannelModels {
  models: Readonly<Record<string, readonly PoolWebChannelModel[]>>
}
/**
 * Fetch one provider's live model list and write it back as its discovered set.
 *
 * Separate from the probe on purpose. The probe ANSWERS; this one COMMITS — it
 * changes what the provider contributes to the picker — so it is its own route
 * with its own confirmation, and a failed round keeps the previous roster.
 */
export const POOL_AGGREGATE_DISCOVER_PATH = '/dsh-xdpool/aggregate/discover'
/**
 * The thirteen login channels the vendored pack provides.
 *
 * Separate from the aggregate document for the same reason: the two lanes answer
 * different questions. The aggregate roster is "what can I point a key at", the
 * channel list is "what can I scan a QR code into", and mixing them in one poll
 * would put a third-party directory on the critical path of the pool card.
 */
export const POOL_CHANNELS_PATH = '/dsh-xdpool/channels'

/**
 * Per-channel usage order.
 *
 * `GET` answers every channel's effective strategy (its own override, or the pool-wide default);
 * `POST { channel, strategy }` writes one. The channel page has no settings scope of its own, so
 * this route is how it reads and writes — the alternative is a page that cannot change a control
 * it displays.
 */
export const POOL_CHANNEL_USAGE_PATH = '/dsh-xdpool/channels/usage'

/**
 * The Doubao lane's session.
 *
 * POST starts an interactive browser sign-in and answers once it lands;
 * GET reports whether a session is stored; DELETE forgets it.
 */
export const POOL_DOUBAO_SESSION_PATH = '/dsh-xdpool/doubao/session'

/** The Doubao quota: the windows the account has, with their reset countdowns. */
export const POOL_DOUBAO_QUOTA_PATH = '/dsh-xdpool/doubao/quota'

/** The models the account may use, as the vendor publishes them. */
export const POOL_DOUBAO_MODELS_PATH = '/dsh-xdpool/doubao/models'

/** The account's credit tasks: what is waiting, and what has been collected. */
export const POOL_DOUBAO_CAMPAIGN_PATH = '/dsh-xdpool/doubao/campaign'

/** Collect every claimable task. */
export const POOL_DOUBAO_CLAIM_PATH = '/dsh-xdpool/doubao/claim'

/**
 * Doubao's credit automation: read the switch, or turn it on and off.
 *
 * Doubao's points come from campaign tasks rather than a daily button, so automation here means
 * "collect whatever is claimable, on a schedule" — the same promise WorkBuddy's automation
 * makes, over a different mechanism.
 */
export const POOL_DOUBAO_AUTOMATION_PATH = '/dsh-xdpool/doubao/automation'

/**
 * 自动打开登录页面的偏好（阶段 A4）：读当前值 / 写入开关。
 * 默认开，只有显式 `false` 才关 —— 语义见 login-preferences.ts。
 */
export const POOL_LOGIN_PREFERENCES_PATH = '/dsh-xdpool/login-preferences'

/** 实时路由决策轨迹（CreditDot 弹窗轮询）。 */
export const POOL_ROUTE_TRACE_PATH = '/dsh-xdpool/route-trace'
/**
 * The `reason` the channel document carries when the login-channel route is
 * already owned by another plugin.
 *
 * The pack we vendor is byte-identical to the one the sibling login-channel
 * build mounts, and both claim the same fetch route; the host has no query for
 * what is already registered, so the loser of that race can only tell it lost.
 * Both halves need the same string — the host to say it, the card to choose
 * between "this host cannot run the channels" and "another plugin already runs
 * them", which are opposite sentences — so it is declared with the other wire
 * constants rather than in `channels.ts`, which the browser bundle may not
 * import for value.
 */
export const ROUTE_OWNED_ELSEWHERE = 'already-mounted-elsewhere'
/**
 * The routing chains, and the whole model roster a member may name.
 *
 * One route for both because the editor cannot be drawn without the roster: a
 * member is chosen from a list, and a list of ids with no names, windows or
 * vendors is a list nobody can pick from. Reading two documents on one panel
 * open would also mean the roster could be a second older than the chains.
 */
export const POOL_COMBOS_PATH = '/dsh-xdpool/combos'
/**
 * Replace the whole chain list in one write.
 *
 * A single table replace rather than a per-chain patch: the editor's unit of
 * intent is "this is my routing table", and deleting one member is
 * indistinguishable from deleting that member's chain once ids are equal — so a
 * merge rule would have to guess, and a wrong guess silently resurrects a row the
 * user deleted.
 */
export const POOL_COMBOS_SAVE_PATH = '/dsh-xdpool/combos/save'

/** 路由组的读写（阶段 B4-4）：与 combos 同构的文档 + 保存端点。 */
export const POOL_GROUPS_PATH = '/dsh-xdpool/groups'
export const POOL_GROUPS_SAVE_PATH = '/dsh-xdpool/groups/save'
/**
 * The LAN relay's own state, and the only way to change it.
 *
 * One GET and one POST rather than a separate settings surface, because the relay
 * is a switch you have to be able to kill from the same card that turns it on —
 * a relay left listening on a network interface is the one failure here that
 * keeps mattering after the plugin is closed.
 */
export const POOL_RELAY_PATH = '/dsh-xdpool/relay'
/**
 * The pack's own management route, which the card posts to directly.
 *
 * Not a re-export of anything: the vendored bundle registers this path itself
 * and speaks its own RPC envelope (`{type, rpcId, method, payload}` →
 * `{type, rpcId, result}`). Proxying it through a second route would mean
 * translating that envelope in one direction and back in the other, for no gain
 * — the pack is on the same loopback origin as this card either way.
 *
 * Only three methods are ever sent: `account.create` to begin a login, `login.poll`
 * to watch it finish, and `account.list` to show what is connected. `provider.status`
 * was added so the account pool could mirror the login page's per-channel counts,
 * and it left again with that section: the user removed the mirror ("在扫码登录页
 * 登录过什么，这里就同步显示什么，这个不需要"), so nothing asks for counts now.
 * The method still exists in the pack for anyone who wants it; it is simply not on
 * this card's origin.
 */
export const CHANNEL_PACK_RPC_PATH = '/api/channel-pack'
/**
 * Every pack method our UI sends.
 *
 * The pack answers far more (credits.claim, opencode.*, and so on); this is the
 * list of what we actually ask for, split by what it is for:
 *
 * - Login: `account.create` to begin, `login.poll` to watch it finish,
 *   `account.list` to show what is connected.
 * - Pool page, per channel: `provider.status` to learn which channels hold
 *   accounts, `model.list` for the catalogue, `model.setDisabled` for a single
 *   toggle, `model.setAllDisabled` for the two bulk buttons.
 * - Per account: `account.test`, `account.refresh`, `account.update` to pause a
 *   sign-in, `account.delete` to remove it.
 * - Credits: `credits.balances` for the balance, `credits.status` for today's
 *   check-in badge, `credits.claimAll` for the claim button, and
 *   `usage.autoCheckin` for the one global automatic-claim switch.
 *
 * Note this is documentation, not enforcement: the vendored pack registers
 * `/api/channel-pack` itself and accepts anything it implements, so nothing at
 * runtime rejects a method outside this set. A test asserts that every
 * `callPack` call site in src/client is named here, which is what keeps the
 * list honest — widen it deliberately, never silently. Note the test only sees
 * literal `callPack('…')` sites, so the four account methods dispatched through
 * a computed `method` variable in ChannelPoolSection's `accountAction` are
 * listed here by hand and would not fail a test if a caller dropped them.
 */
export const CHANNEL_PACK_METHODS: ReadonlySet<string> = new Set([
  'account.create',
  'account.delete',
  'account.list',
  'account.refresh',
  /**
   * The pack has no preferred-account field: it walks the account array in order, so priority
   * IS a reorder. Added when the channel cards gained the 「优先使用」 button.
   */
  'account.reorder',
  'account.test',
  'account.update',
  'credits.balances',
  'credits.claimAll',
  'credits.status',
  'login.poll',
  'model.list',
  'model.setAllDisabled',
  'model.setContextBudget',
  'model.setDisabled',
  /**
   * One-off rewards: Raccoon's desktop-login bonus, Loomy's onboarding tasks.
   *
   * A SEPARATE endpoint from `credits.claimAll` on purpose — the pack splits them
   * because the semantics differ in the way that matters. A daily claim may be
   * repeated tomorrow; these pay once per ACCOUNT and are then gone, which is also
   * why this call takes an `accountId` while the daily one takes only a `provider`.
   *
   * Present because a channel can have one, the other, or neither: Raccoon's daily
   * points are credited by the server, so its `credits` field carries no `claim` and
   * this is the ONLY thing it has to collect.
   */
  'onboarding.claim',
  /**
   * Whole-pool credential backup.
   *
   * `backup.export` returns the payload with every account's credential value, so the
   * card encrypts it in the browser and never writes the plaintext anywhere; the pack's
   * side of that contract is documented at its `backup.export` handler. `backup.import`
   * REPLACES the set rather than merging, and `backup.status` exists so the card can
   * say how many accounts an overwrite would destroy.
   */
  'backup.export',
  'backup.import',
  'backup.status',
  'provider.status',
  'usage.autoCheckin',
])
/**
 * Where a registry provider's key goes: `apiKey`, `baseUrl`, or `enabled`.
 */
export type PoolWebAggregatePatch =
  | {
      kind: 'provider'
      providerId: string
      enabled?: boolean
      apiKey?: string
      /**
       * Every key, preferred first — replaces whatever was stored.
       *
       * A REPLACEMENT rather than a delta, for the same reason `models` is: the
       * card sends the whole list it is showing, and a delta would let two open
       * tabs interleave into a set neither of them chose. An empty array clears
       * every key.
       */
      apiKeys?: readonly string[]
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
      appendApiKey?: string
      /**
       * How requests spread across those keys.
       *
       * Same vocabulary as the pool lane (`priority`, `round-robin`, `balanced`,
       * `sticky`, `expiry`); unknown values are rejected rather than stored.
       */
      distribution?: string
      baseUrl?: string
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
      models?: readonly string[]
    }
  /** Flip the lane's own master switch; `false` contributes no models at all. */
  | { kind: 'lane'; enabled: boolean }
  /** Forget one provider's stored setting entirely, key included. */
  | { kind: 'clear'; providerId: string }
/** One provider as the card renders it. Never carries the key itself. */
export interface PoolWebAggregateProvider {
  id: string
  name: string
  category: string
  authKind: string
  format: string
  /** Where the user obtains a key, for the "get one" link. */
  authUrl?: string
  website?: string
  /** True when this lane can serve the provider with a pasted key. */
  supported: boolean
  /** True when a key is present (or none is needed). */
  configured: boolean
  /**
   * True when this vendor contributes models right now.
   *
   * Not simply "the user did not switch it off": with no explicit flag the
   * answer follows the credential, so an unconfigured vendor reads as off. The
   * roster is a directory to choose from, and a page that drew every one of the
   * seventy-six with its switch already on could not show what was configured.
   */
  enabled: boolean
  /**
   * The vendor's own one-line description, from the registry.
   *
   * This is the row's small print. The registry carries no per-model blurb —
   * `models[]` entries are id/name/contextWindow/vision/reasoning only — so the
   * description belongs to the vendor, and the card must not imply otherwise.
   */
  notes?: string
  /** A base-URL override the user typed, if any. */
  baseUrl?: string
  /** True when the provider declares a model listing this lane can read. */
  hasListing: boolean
  /** Model ids currently exposed: the chosen set, or the whole roster. */
  models: readonly string[]
  /**
   * Every id this provider could offer, which is the roster after a fetch.
   *
   * Equal to `models` until the user narrows the choice. It exists so the card
   * can offer a checkbox per id — without it, choosing could only ever remove
   * rows and never put one back.
   */
  availableModels: readonly string[]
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
  manualModels: boolean
  /** True when the exposed set came from a live listing rather than the registry. */
  discovered: boolean
  /** When the provider was first configured. */
  addedAt?: string
  /**
   * How many keys this vendor holds.
   *
   * `0` for a keyless vendor, `1` for the ordinary case, more when the user
   * pasted alternates. The card needs the COUNT rather than the keys themselves —
   * keys never leave the host — because "account usage" only means anything when
   * there is something to distribute over: with one key it would be a switch with
   * a single option and no effect, so the card hides it.
   */
  keyCount: number
  /**
   * The usage strategy in force, when the user has chosen one.
   *
   * Absent means the documented default (priority). Shares the pool lane's
   * vocabulary so both kinds of card present one idea one way.
   */
  distribution?: string
  /**
   * 注册表里写明的模型信息（显示名 / 识图 / 推理），按模型 id 索引。
   *
   * 只含注册表声明过的模型；「发现模型」拉回来的 id 不在这里，卡片对它们只显示 id。
   * 聚合页的模型行和「选择模型」浮层用它显示模型名和标签。
   */
  modelMeta?: Readonly<Record<string, PoolWebAggregateModelMeta>>
}
/** 一个注册表模型的显示信息。字段缺省表示注册表没写。 */
export interface PoolWebAggregateModelMeta {
  name: string
  vision?: boolean
  reasoning?: boolean
}
/** The document {@link POOL_AGGREGATE_PATH} answers with. */
export interface PoolWebAggregateStatus {
  /** The lane's own master switch. */
  enabled: boolean
  /** How many providers hold a setting at all. */
  configured: number
  /** How many model rows the lane currently offers. */
  modelCount: number
  /** The rows, in provider-then-model order. */
  models: readonly {
    id: string
    name: string
    providerId: string
    modelId: string
    contextWindow: number
    maxOutputTokens: number
    supportsImages: boolean
    source: 'static' | 'discovered'
  }[]
  /** The whole registry, in registry order. */
  providers: readonly PoolWebAggregateProvider[]
}
/**
 * One login channel as the card renders it.
 *
 * `loginKind` is presentation only: `browser` means "open a link and sign in
 * there". The card never learns which protocol a channel speaks — that stays
 * inside the pack, which hands back a `loginUrl` per sign-in attempt.
 */
export interface PoolWebChannel {
  id: string
  name: string
  /** Who runs it. */
  org: string
  /**
   * The vendor's published API host, when it publishes one.
   *
   * Absent for eleven of the thirteen: the pack names `apiDomain` only for the
   * two WorkBuddy lanes, and everything else would be a host we guessed. The
   * card falls back to `org` when this is missing, so the subtitle is never
   * blank and never invented.
   */
  domain?: string
  /** Accent colour, for the channel's chip. */
  accent: string
  /** One Chinese line on what the free allowance actually is. */
  note: string
  loginKind: 'browser'
  /** True when this plugin's own account pool already serves this channel. */
  ownedByPool: boolean
  /**
   * True when the vendor's own login page offers a phone-code path.
   *
   * Not a capability this plugin provides — the pack drives the page, and all
   * this says is that the page behind the button holds a second door. Raccoon's
   * does (QR and SMS on one screen), and its QR is the one that goes stale while
   * the user reads the message.
   */
  smsHint?: boolean
  /** A sentence shown beside the button, for a login that needs explaining. */
  loginHint?: 'doubao' | 'marvis' | 'astudio' | 'magicrew' | 'accio' | 'qiniu' | 'monkeycode' | 'baizhi' | 'autoclaw'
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
    claim?: boolean
    status?: boolean
    unit?: 'tokens' | 'dollars'
    /** Percentages per quota bucket rather than a credit total. */
    quota?: boolean
  }
}
/** The document {@link POOL_CHANNELS_PATH} answers with. */
export interface PoolWebChannelsStatus {
  /** Whether the vendored pack mounted, and if not, why. */
  state: 'pending' | 'ready' | 'unavailable'
  /** Human text for a non-ready state; absent when ready. */
  reason?: string
  /** Machine-readable status code (e.g. `CHANNEL_PACK_OWNED_ELSEWHERE`). */
  code?: string
  ownedBySibling?: boolean
  channels: readonly PoolWebChannel[]
}
/** One model a chain member may name, from either lane. */
export interface PoolWebComboCandidate {
  id: string
  name: string
  /** `workbuddy` for a pool model, the provider id for a third-party one. */
  owner: string
  /** True when a third-party model already has a usable key. */
  usable: boolean
  contextWindow: number
  supportsImages: boolean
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
  siblings: readonly string[]
}
/** One chain, resolved against the live roster. */
export interface PoolWebCombo {
  /** `combo:<slug>`, always. */
  id: string
  name: string
  /**
   * Members AS STORED, in walk order — what the routing page round-trips.
   *
   * Deliberately not the resolved list: the page writes this back as the whole
   * table, so a member hidden here is a member deleted on the next save (#216).
   * {@link live} is the field that says what the router can serve.
   */
  models: readonly string[]
  /**
   * True when the stored chain actually carries `platforms`; false for a legacy
   * flat chain whose `platforms` above were synthesized for the editor.
   *
   * The routing page must not send synthesized groups back when saving ANY
   * chain: the server prefers `platforms`, and regrouping an interleaved chain
   * changes its walk order (#216).
   */
  grouped: boolean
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
  platforms: readonly { owner: string; models: readonly string[] }[]
  /**
   * Members the router can serve RIGHT NOW, in walk order.
   *
   * Empty for a switched-off chain, for one whose every member has gone away, and
   * for one whose members the roster cannot name at this instant — which is
   * exactly why it must not double as `models`.
   */
  live: readonly string[]
  /** Members the user configured but which the roster no longer serves. */
  missing: readonly string[]
  strategy: 'fallback' | 'round-robin'
  stickyLimit: number
  enabled: boolean
  contextWindow: number
  supportsImages: boolean
}
/**
 * The document {@link POOL_COMBOS_PATH} answers with.
 *
 * `candidates` is the whole roster rather than only what is chainable, because
 * a chain that cannot add a new model is not an editor.
 */
export interface PoolWebCombosStatus {
  combos: readonly PoolWebCombo[]
  candidates: readonly PoolWebComboCandidate[]
}
/**
 * What a relay patch can change.
 *
 * `key: ''` rotates rather than clears: the card sends an empty string when the
 * user asks for a new key, and "no key" is not a state the relay can serve — a
 * keyless relay would have to accept everyone.
 */
export interface PoolWebRelayPatch {
  enabled?: boolean
  host?: string
  port?: number
  key?: string
  /**
   * The models to share with LAN clients, by gateway id.
   *
   * An empty array is an answer, not an absence: it means the user unticked
   * everything, and the gateway then refuses every model. Only "never set"
   * leaves the gateway open.
   */
  models?: string[]
  /** 模型共享方式：'pool' 按账号池启用列表，'custom' 只放行 models。 */
  modelsMode?: 'pool' | 'custom'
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
export interface PoolWebRelayStatus {
  enabled: boolean
  listening: boolean
  host: string
  port: number
  /** Where a client should point; '' until something is listening. */
  endpoint: string
  key: string
  /** Why nothing is bound; '' when there is nothing to explain. */
  error: string
  /** 当前的模型共享方式；旧后端不返回这个字段。 */
  modelsMode?: 'pool' | 'custom'
  /**
   * 网关转发了什么。
   *
   * 只统计真正转发出去的请求：被拒的（没开、密钥不对、路径不认）不计入。
   * 这是这个进程自己的记账，重启归零 —— 界面上要写清，不然会被当成历史总量。
   */
  stats?: {
    requests: number
    failed: number
    avgLatencyMs?: number | undefined
    inputTokens: number
    outputTokens: number
  } | undefined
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
  candidates: readonly PoolWebGatewayModel[]
  /**
   * The shared list in force. `undefined` means the user has never chosen, which
   * the card must render as "everything is shared" rather than an empty picker.
   */
  shared?: readonly string[]
}
/** One row of the gateway's model picker. */
export interface PoolWebGatewayModel {
  /** What a client sends, and what the allowlist stores. */
  id: string
  /** The display name from the lane that serves it. */
  name: string
  /** The lane or channel it belongs to; what the picker groups under. */
  source: string
}
/**
 * What a key probe answered.
 *
 * `modelIds` is present only when the provider's listing was readable, and the
 * "discover models" action turns it into a save. `committed` reports how many
 * ids that action actually wrote — a listing that came back empty is a real
 * answer (the provider serves nothing) and must not be reported as a failure.
 */
export interface PoolWebAggregateProbe {
  ok: boolean
  /** The provider's HTTP status, or 0 when it was never reached. */
  status: number
  message: string
  modelCount?: number
  /** Ids the provider listed, when it declared a listing and answered. */
  modelIds?: readonly string[]
  /** How many ids the discover action wrote back. Absent on a plain probe. */
  committed?: number
}
/**
 * Read the usage panel's aggregate.
 *
 * GET only, and token-free by construction: the recorder holds counts and
 * timings, never a prompt. The document type is `UsageSummary` from
 * `src/stats.ts` rather than a copy declared here, because that module stays
 * Node-free precisely so the browser half can import the SAME declaration
 * instead of a second one that could quietly drift.
 */
export const POOL_USAGE_PATH = '/dsh-xdpool/usage'
/**
 * Response of {@link POOL_CREDITS_TODAY_PATH}.
 *
 * `available` is the only field a caller must branch on: when it is false the day has
 * no record at all and `total` is absent, because a zero would claim the day was spent
 * and observed to be nothing. `source` names the observer so a future second observer
 * can be added without the client having to guess which one answered.
 */
export interface PoolWebCreditsToday {
  /** Local calendar day, `YYYY-MM-DD`. */
  day: string
  /**
   * The day's bounds, `[00:00:00.000, 24:00:00.000)` local, in epoch milliseconds.
   *
   * Spelled out rather than implied: "today" is a local calendar day, not a rolling 24h
   * window, and a caller must be able to CHECK the reset at 0:00 instead of trusting it.
   */
  window?: { from: number; to: number; zone: 'local' }
  /** Credits booked that day, summed over every observed account. */
  total?: number
  /** How many accounts carried a figure for that day. */
  accounts: number
  /**
   * Which observer produced the figure.
   *
   * `cost-meter` is the sampler's booked drops, `balance-baseline` adds back the drops no
   * sample witnessed, and the two ledger sources are PRICED from recorded token counts.
   */
  source: 'cost-meter' | 'balance-baseline' | 'cost-meter-ledger' | 'pack-ledger'
  /**
   * `total` was priced from recorded token counts, not observed as a balance drop.
   *
   * The strip draws a priced figure with a `≈` for the same reason this flag exists: an
   * estimate and a measurement are not interchangeable.
   */
  priced?: boolean
  /** Credits the day-start baseline recovered that no sample booked. */
  recovered?: number
  /** How many accounts that recovery came from. */
  recoveredAccounts?: number
  /** False when nothing recorded the day; `total` is then absent. */
  available: boolean
}
/**
 * 某个会话「现在走哪家、用哪个号」。
 *
 * GET only，`?sessionId=<id>`。它是 `POOL_USAGE_PATH` 回答不了的那一问：
 * 用量账本按「一次请求一个 turnId」记账，还不知道 DSH 的会话是谁；这一条按会话 id
 * 直接回答当前归属，所以聊天框旁边的角标可以只画一行字，不必把整张表拉下来。
 *
 * 路径与账本分开，而不是给账本再加一个查询参数，理由有两条：读取频次不同
 * （角标每次换模型/每轮结束都要读，账本是用户主动点开），以及形状不同
 * （这里只有一条记录，账本是一份多表文档）。
 */
export const POOL_SESSION_ROUTE_PATH = '/dsh-xdpool/session'
/**
 * 强制某个会话用指定账号：`POST /dsh-xdpool/session/pin?sessionId=<id>`，
 * body `{accountId: string | null}`，`null` 表示取消。
 *
 * 与只读的归属路由分开：这一条会改选号行为，所以只收 POST、只信本机 origin、
 * 只接一个很小的 JSON body。它只存账号 id 字符串，不碰凭据（见 session-route.ts）。
 */
export const POOL_SESSION_PIN_PATH = '/dsh-xdpool/session/pin'
/** The session-route answer, mirrored by the browser half. */
export interface PoolWebSessionRoute {
  /** Echoes the id that was asked for, so a late answer cannot be applied to the wrong chat. */
  sessionId: string
  /** Unknown id: nothing has served this conversation yet in this process. */
  known: boolean
  /**
   * The serving route, present only when `known`.
   *
   * Field-by-field rather than a nested object so the browser half can read it
   * without importing the server's type: the two halves share this declaration.
   */
  channel?: string
  region?: string
  model?: string
  account?: string
  /** Epoch milliseconds of the last answered call. */
  at?: number
  /**
   * 这个会话被强制指定的账号 id，没有指定时为 undefined。
   *
   * 和上面的 `account` 是两件事：`account` 是服务端记下的「实际服务者」，pin 是用户
   * 的「只允许/优先用这个号」。角标要靠它区分「用户固定到这个号」和「池子正好轮换
   * 到这个号」，并在刷新后仍能把下拉框放回固定项、显示「已固定」。
   */
  pinnedAccountId?: string
}
/** Body of the reserve route: exactly one account per request. */
export interface PoolWebCreditReserve {
  /** Pool account id, as reported in `PoolWebAccount.id`. */
  accountId: string
  /** Credits to keep. 0 clears the reserve. */
  reserve: number
}
/** Body of the "run now" endpoint: exactly one job per request. */
export interface PoolWebAutomationRun {
  /** Which job to run: checkin / report / tasks / streak. */
  job: string
  /**
   * Re-run even if the job already ran today. Every job is idempotent, so this
   * only costs upstream calls; it is what a second button press means.
   */
  force?: boolean
}
/** Result of a manual run, echoing the job's refreshed state. */
export interface PoolWebAutomationRunResult {
  ok: true
  job: string
  /** Accounts that finished without error. */
  okCount: number
  /** Accounts that failed (each one skipped, the run continued). */
  failed: number
  /** Credits claimed by a task run. */
  credit: number
  /** Energy claimed by a task run. */
  energy: number
  /** Tasks claimed by a task run. */
  claimed: number
  /** One-line summary of the run. */
  message?: string
}
/** One account's row, token-free. */
export interface PoolWebAccount {
  id: string
  label: string
  nickname?: string
  domain: string
  /** ISO timestamp; absent when the credential carries no expiry. */
  expiresAt?: string
  /** Account-wide cooldown (every model blocked); only after a no-model penalize. */
  cooling: boolean
  /** ISO timestamp when the account-wide 429 cooldown lifts; only while cooling. */
  cooldownUntil?: string
  /**
   * The upstream REJECTED this account's sign-in (401/403) — the credential file
   * still looks valid because the upstream never rewrites its expiry when it
   * revokes a token. Distinct from `cooling`: waiting does not fix it, only
   * signing in again in the desktop app does.
   */
  credentialDead?: boolean
  /** ISO timestamp when the dead mark expires and the account is retried; only while `credentialDead`. */
  credentialDeadUntil?: string
  /**
   * Why the account is marked dead, so the card can name the fix.
   *
   * `revoked` — the upstream killed this refresh token; only a new sign-in
   * replaces it. `expired` — the access and refresh tokens are both past their
   * time. `gateway_rejected` — the gateway refused the sign-in as it stands.
   */
  credentialDeadReason?: 'revoked' | 'expired' | 'gateway_rejected'
  /**
   * The credential comes from the channel pack, whose renewal this pool does not
   * own, and its access token is expired or expiring inside the safety lead. The
   * account is NOT dead — it is waiting for the pack to renew it and the next
   * scan to import the fresh token. Distinct from `credentialDead`: no upstream
   * call is made while this is set, and no dead mark is written.
   */
  externallyManaged?: boolean
  /**
   * Per-model cooldowns currently active. The account is NOT `cooling` while a
   * model is limited — its other models still serve — but each entry tells the
   * card which model is out until when (e.g. `hy4-preview` cooling to 10:14,
   * `hy3` normal).
   */
  modelCooldowns?: ReadonlyArray<{ modelId: string; until: string }>
  /**
   * Whether the user switched this account off. A disabled account never
   * serves a request, but it stays listed so the card can switch it back on.
   */
  disabled: boolean
  /**
   * Whether the user pinned this account to be tried first.
   *
   * Distinct from `disabled`, and the card has to tell them apart: a disabled
   * account is skipped entirely, a preferred one is merely first in line. It
   * stays `false` when nothing is pinned, so the row never borrows a mark that
   * describes a global choice rather than this account.
   */
  preferred: boolean
  rateLimitHits: number
  /**
   * Credits the user asked to keep for this account. The pool stops picking the
   * account once its balance reaches the reserve, so this many credits survive.
   * 0 means the account may be spent down as before.
   */
  creditReserve: number
  /**
   * Whether the account is held back purely by its reserve right now. Kept
   * distinct from `cooling`: a reserved account is healthy and simply
   * protected, which is a different thing to tell the user than rate-limited.
   */
  reserved: boolean
  /**
   * What the automation earned for this account today. Absent when it earned
   * nothing (or the automation never ran for it), so the card can stay quiet
   * instead of printing a row of zeroes.
   */
  automationToday?: PoolWebAutomationEarnings
  /** ISO timestamp of the last successful use (best-effort pool bookkeeping). */
  lastUsedAt?: string
  /** Aggregated credit summary for the account, read-only. */
  credits?: PoolWebCredits
  creditsError?: string
  /**
   * 失败分类（脱敏），供卡片决定显示哪一句话。
   *
   * 只有 `credits` 读不到时才出现；和 `creditsError` 分开是因为后者是给人看的
   * 长文案，界面真正要分支的是这个标签（网关 401 HTML / 业务 401 / 限流 …）。
   */
  creditsErrorKind?: string
  /** 那次失败发生的时间（ISO），用于「非实时」提示，不含任何账号信息。 */
  creditsErrorAt?: string
  /**
   * Today's check-in state for this account, read-only. Present only when the
   * per-account check-in probe succeeded and the program is active. The card
   * renders one claim button per account, so a multi-account pool can collect
   * every account's daily reward without switching accounts by hand.
   */
  checkin?: PoolWebCheckin
  checkinError?: string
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
  tasks?: PoolWebTaskBoard
  tasksError?: string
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
export interface PoolWebTask {
  /** Upstream task code; the card's stable key. */
  code: string
  /** Human title from the board, already localised upstream. */
  title: string
  /** Credits this task pays when collected. */
  credit: number
  /** `current`/`target` progress, for the "0/1" the board itself prints. */
  current: number
  target: number
  /** One of `claimed` / `claimable` / `todo` / `locked`. */
  state: PoolWebTaskState
  /**
   * Whether the automation has a chain that can score this task.
   *
   * A `todo` task with `automatable: false` will never move on its own — that is
   * the honest distinction between "it hasn't run yet" and "it will never".
   */
  automatable: boolean
}
export type PoolWebTaskState = 'claimed' | 'claimable' | 'todo' | 'locked'

/**
 * Per-account totals derived from the task board.
 *
 * Counts rather than just a credit sum, because "3 of 19 still unclaimed" is
 * the actionable fact and "1600 credits" is not.
 */
export interface PoolWebTaskBoard {
  /** Tasks whose reward is already collected. */
  claimed: number
  /** Tasks with progress met but reward outstanding — the automation's queue. */
  claimable: number
  /** Tasks accepted and still short of target. */
  todo: number
  /** Tasks the upstream reports as unreachable. */
  locked: number
  /** Total rows on the board. */
  total: number
  /** Credits still collectable (`claimable` rows only). */
  claimableCredit: number
  /** Credits already collected on the board. */
  claimedCredit: number
  /** The rows themselves, in board order. */
  rows: readonly PoolWebTask[]
}
/** One credit package (as surfaced by the pool's upstream client), node-free. */
export interface PoolWebCreditPackage {
  packageName: string
  remain?: number
  size?: number
  /** CapacityType 4 — refreshed each cycle and never expires. */
  monthly?: boolean
  /** Next cycle refresh point, ms. */
  cycleRefreshMs?: number
  /** One-off expiry, ms. */
  expiresAtMs?: number
}
/** Aggregated credit answer the card renders under one account. */
export interface PoolWebCredits {
  total?: number
  packages: readonly PoolWebCreditPackage[]
  /** Credits expiring within 3 days. */
  expiringSoon?: number
  /** When the nearest package expires, ms. */
  nearestExpiryMs?: number
}
/**
 * Daily check-in state the card renders under one account's credits. Mirrors
 * the upstream activity endpoint, minus anything the browser does not need.
 */
export interface PoolWebCheckin {
  /** The activity is running; a claim button is offered only while true. */
  active: boolean
  /** Already collected today — the button renders as a done state. */
  todayCheckedIn: boolean
  /** Consecutive days checked in. */
  streakDays: number
  /** Credits a single day grants. */
  dailyCredit: number
  /** Credits collected today (0 before claiming). */
  todayCredit: number
  /** Today is a streak milestone day. */
  isStreakDay: boolean
  /** The day count the next milestone lands on. */
  nextStreakDay: number
  /** Bonus credits granted on a milestone day. */
  streakBonusCredit: number
}
/** Result of one claim, so the card can confirm what was collected. */
export interface PoolWebCheckinClaim {
  credit: number
  streakDays: number
  isStreakDay: boolean
}
/** One model the pool exposes to DSH, with cost / free tags. */
import type { PromoBadgeMeta, WorkBuddyPromo } from './wb-promo.ts'

export interface PoolWebModel {
  id: string
  name: string
  /** Relative credit cost, e.g. 0.79 for x0.79. */
  multiplier?: number
  /** Upstream tags: free / limited-free / night-discount. */
  tags?: readonly string[]
  /** Structured promotions / time-window badges from `/v3/config` or `modelTiers`. */
  promos?: readonly WorkBuddyPromo[]
  promoFeed?: boolean
  /** Server-side snapshot of promo badge metadata at document assembly time. */
  promoBadge?: PromoBadgeMeta
  promoBadges?: readonly PromoBadgeMeta[]
  effectiveMultiplier?: number
  /** Effective image support after the user's per-model toggle. */
  supportsImages: boolean
  /** Effective context window after the user's budget cap. */
  contextWindow: number
  /** The window the upstream advertises, before any cap. */
  nativeContextWindow: number
  /** Upstream output ceiling, so the card can show both limits. */
  maxOutputTokens: number
  /** Thinking levels the upstream declares, when it declares any. */
  supportedEfforts?: readonly string[]
  /** Whether this model is currently enabled in the picker. */
  enabled: boolean
}
/**
 * Body of the model-probe route: one model to test.
 *
 * `provider` and `model` are both the ids the picker already shows, rather than
 * a row id this plugin invented, so a probe cannot drift from what the user
 * clicked. The host resolves the pair through its own adapter registry, which is
 * the only place that knows which lane a given provider id actually serves.
 */
export interface PoolWebModelProbe {
  /** Provider id, exactly as the row printed it. */
  provider: string
  /** Model id within that provider, exactly as the row printed it. */
  model: string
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
export interface PoolWebModelProbeResult {
  /** True when the model produced at least one character of output. */
  ok: boolean
  /** Milliseconds until the first output character arrived. Absent when none did. */
  firstFrameMs?: number
  /** Characters of output produced before the probe stopped reading. */
  outputChars: number
  /**
   * Why the probe failed, when it did.
   *
   * Rendered verbatim, and it is a failure to SHOW rather than to hide: a
   * connectivity test that swallows its error teaches the user the button is
   * broken.
   */
  error?: string
}
/** The user's saved model selection, echoed back so the card can diff a draft. */
/** Body of the account enable/disable route: exactly one account per request. */
export interface PoolWebAccountToggle {
  /** Pool account id, as reported in `PoolWebAccount.id`. */
  accountId: string
  /** `true` switches the account off; `false` puts it back in rotation. */
  disabled: boolean
}
/**
 * Body of the account ignore/unignore route: exactly one account per request.
 *
 * `ignored: true` throws the account out of the pool for good (its credential is
 * not even read on the next scan, and a fresh desktop sign-in will not bring it
 * back). `false` restores it, at which point the next scan discovers it again.
 */
export interface PoolWebAccountIgnore {
  /** Pool account id, as reported in `PoolWebAccount.id`. */
  accountId: string
  /** `true` ignores the account permanently; `false` takes it back. */
  ignored: boolean
}
/**
 * 显式重新登录/添加成功后，把账号从「已移出」里放回来的结果。
 *
 * `adopted` 只在真的解除了一条记录时为真；`hadTombstone` 说明解除的是一条
 * 「彻底删除」的墓碑（这次是重新授权换来的，凭据本来就是新的）。
 */
export interface PoolWebAccountAdopt {
  adopted: boolean
  /** 解析出的池内账号 id；解析不出来时缺省。 */
  accountId?: string
  hadTombstone?: boolean
  /** 30 分钟内第 4 次起重登触发的后端风控提醒（可选，随 JSON 返回）。 */
  reloginWarning?: string
}
/**
 * Body of the prefer route: one account id, or `null` to hand the choice back
 * to the distribution strategy.
 *
 * `null` rather than an empty string because "no preference" is a real state
 * the user must be able to return to, and it is the only value that means it.
 */
export interface PoolWebAccountPrefer {
  /** Pool account id, as reported in `PoolWebAccount.id`, or null to clear. */
  accountId: string | null
}
/**
 * One account the user has thrown out of the pool.
 *
 * Kept on the status document so the card can list what was ignored and offer a
 * way back: without that, "ignored" is a one-way door the user cannot inspect or
 * undo from the UI, which is how a hidden list becomes a support burden.
 */
export interface PoolWebIgnoredAccount {
  /** Pool account id, the same key `PoolWebAccount.id` uses. */
  id: string
  /** Human label captured at ignore time, so the row reads without a rescan. */
  label: string
  /** ISO timestamp of when it was ignored. */
  ignoredAt: string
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
  region?: 'cn' | 'global'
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
  purgedAt?: string
}
export interface PoolWebModelSelection {
  /** Absent = every model is enabled. */
  enabledModelIds?: readonly string[]
  /**
   * Models switched ON for image input. Additive: absent ids follow the upstream
   * flag, so a model added upstream after this list was saved keeps its vendor
   * capability instead of being downgraded to text-only (issue #355).
   */
  imageModelIds?: readonly string[]
  /** Models explicitly switched OFF; the only input that overrides upstream. */
  imageOffModelIds?: readonly string[]
  /** Per-model context-window cap, keyed by model id. */
  contextBudgets?: Readonly<Record<string, number | undefined>>
}
/** The JSON document the pool card renders. */
export interface PoolWebStatus {
  ok: boolean
  accounts: readonly PoolWebAccount[]
  /** The next account the pool would use (rotation cursor). */
  activeAccountId?: string
  /**
   * The account the user pinned to be tried first, when one is pinned and it is
   * still in the pool.
   *
   * Reported at document level rather than as a per-row flag because it is a
   * single global choice, and omitting it when the pinned account has been
   * scanned away keeps the card from drawing a "preferred" badge on nothing.
   */
  preferredAccountId?: string
  cooling: number
  models: readonly PoolWebModel[]
  /** The saved selection the card diffs its draft against. */
  selection: PoolWebModelSelection
  /**
   * Every channel's per-model image answers, keyed by channel id.
   *
   * Separate from `selection` because most channels have no region selection at
   * all: Trae's models come from the vendored pack, Doubao and Marvis from their
   * own lanes. The card reads this to show WHICH answer the user gave — an
   * explicit OFF and a vendor that never advertised the flag resolve to the same
   * capability but must not read the same on screen.
   */
  modelImages?: Readonly<Record<string, { on: readonly string[]; off: readonly string[] }>>
  /**
   * How the pool spreads requests: `priority` drains one account before
   * moving on, `round-robin` splits the spend evenly.
   */
  distribution: PoolDistribution
  /** Which region this document describes. */
  region: PoolRegion
  /** Every region holding at least one account, in display order. */
  regions: readonly PoolRegion[]
  shim: { running: boolean; baseUrl?: string }
  /** Daily-points automation state, so the card can show what ran and when. */
  automation: PoolWebAutomation
  /** Per-account credit floors currently in force, keyed by account id. */
  creditReserves: Readonly<Record<string, number>>
  /**
   * Accounts thrown out of the pool, in the order they were ignored.
   *
   * Reported so the card can show the list and offer a way back. These accounts
   * are NOT in `accounts`: they are filtered out before their credentials are
   * read, which is the whole point of the feature.
   */
  ignored: readonly PoolWebIgnoredAccount[]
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
  catalogSource?: PoolWebCatalogSource
  /** When the live catalog was last successfully fetched, ISO. */
  catalogUpdatedAt?: string
  /** Why the last fetch failed, when it did. Redacted and length-capped. */
  catalogError?: string
  /**
   * Credential files on disk that did NOT become accounts.
   *
   * Reported so the account count can be trusted: without this, a directory
   * holding four files that yields two accounts looks like two accounts were
   * deleted, when really two files could not be opened (most often an encrypted
   * credential the desktop app was not running to unlock).
   */
  skippedFiles?: readonly PoolWebSkippedFile[]
  /**
   * When this answer was PROBED, ISO. Present on a cache hit and on a fresh
   * probe; it is the honest timestamp of the numbers, not of the request.
   */
  cachedAt?: string
  /**
   * This document carries a failure: at least one account could not be probed
   * since the numbers were last good. The rows still name their own failure;
   * this flag is what keeps the card from presenting old numbers as current.
   */
  stale?: boolean
  /** When the last fully successful probe ran, ISO; only while `stale`. */
  lastSuccessAt?: string
}
/** A credential file the pool could not read. */
export interface PoolWebSkippedFile {
  /** Basename only; the full path lives in the desktop app's auth directory. */
  file: string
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
  reason: 'encrypted' | 'key-rotated' | 'key-probe-incomplete' | 'expired' | 'unreadable' | 'malformed'
}
/** How a region's model list was obtained. */
export type PoolWebCatalogSource = 'live' | 'fallback'
/** One automation job's last run, as shown on the card. */
export interface PoolWebAutomationJob {
  /** `YYYY-MM-DD` of the last run in this process, if it has run. */
  lastRunDate?: string
  /**
   * Epoch ms of the last run, so the card can show the TIME.
   *
   * Carried because a date-only stamp cannot tell one run from eight: every
   * repeat inside the same day rendered as the identical `2026-09-28 · 2`,
   * which is what kept a "re-runs every hour" defect invisible on the card.
   */
  lastRunAtMs?: number
  /**
   * Configured slots consumed today, as `YYYY-MM-DDTHH`.
   *
   * Shown so "which of today's hours already ran" is answerable at a glance
   * rather than inferred from a counter.
   */
  firedSlots?: readonly string[]
  /** Accounts that finished without error on the last run. */
  ok: number
  /** Accounts that failed on the last run (each one skipped, the run continued). */
  failed: number
  /** Credits claimed by the task job on the last run. */
  credit: number
  /** Energy claimed by the task job on the last run. */
  energy: number
  /** Tasks claimed by the task job on the last run. */
  claimed: number
  /** One-line summary of the last run. */
  message?: string
  /**
   * What the last run actually did, in the words of the task board.
   *
   * `message` is a count; this is the list a person can check off, which is
   * what turns a row from "it ran" into "it did the things I care about".
   */
  detail?: readonly string[]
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
  items?: readonly PoolWebAutomationItem[]
  /** A pending milestone worth naming, e.g. the next streak tier countdown. */
  progress?: string
}
/** How one item of an automation run ended. */
export type PoolWebAutomationItemStatus = 'claimed' | 'already' | 'skipped' | 'failed'

/**
 * The jobs a manual automation run may name.
 *
 * Mirrors `AUTOMATION_JOB_KINDS` in `scheduler.ts`; the card needs the list to
 * draw one row per job, and the scheduler module cannot be imported by the
 * browser bundle (it pulls the pool and the upstream clients). A test asserts
 * the two lists stay identical.
 */
export const POOL_AUTOMATION_JOB_KINDS = [
  'checkin',
  'report',
  'tasks',
  'streak',
  'travel',
  'compensation',
] as const
/** One runnable automation job. */
export type PoolWebAutomationJobKind = typeof POOL_AUTOMATION_JOB_KINDS[number]

/** Whitelist, deduplicate and trim a `disabledTasks` value; non-arrays yield an empty list. */
export function normalizeDisabledTasks(raw: unknown): PoolWebAutomationJobKind[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: PoolWebAutomationJobKind[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const kind = item.trim()
    if (!(POOL_AUTOMATION_JOB_KINDS as readonly string[]).includes(kind) || seen.has(kind)) continue
    seen.add(kind)
    out.push(kind as PoolWebAutomationJobKind)
  }
  return out
}
/** One item an automation job considered, with what happened to it. */
export interface PoolWebAutomationItem {
  /** The task board's own title, or a short label for a non-task step. */
  title: string
  status: PoolWebAutomationItemStatus
  /** Credits/energy collected, when the upstream reported any. */
  credit?: number
  energy?: number
  /** Why it was skipped or how it failed, in the upstream's words. */
  note?: string
}
/**
 * Automation block on the status document.
 *
 * Carries the schedule and each job's last outcome so the card can answer
 * "is it on, when does it run, and what did it last do" without reaching into
 * the scheduler itself.
 */
export interface PoolWebAutomation {
  /** Master switch, mirrored from the saved config. */
  enabled: boolean
  /** Whether the loop is currently running. */
  running: boolean
  /** Configured hours per job, so the card can show the schedule. */
  checkinHours: readonly number[]
  reportHours: readonly number[]
  taskHours: readonly number[]
  streakHours: readonly number[]
  travelHours: readonly number[]
  compensationHours: readonly number[]
  /** Per-job switches (jobs listed here are skipped); absent/empty means all enabled. */
  disabledTasks?: readonly PoolWebAutomationJobKind[]
  /** Skip the `reviveBenched` fetchCredits probe before a job. Absent reads as false. */
  skipReviveBenched?: boolean
  jobs: {
    checkin: PoolWebAutomationJob
    report: PoolWebAutomationJob
    tasks: PoolWebAutomationJob
    streak: PoolWebAutomationJob
    travel: PoolWebAutomationJob
    compensation: PoolWebAutomationJob
  }
  /** Claimable tasks seen on the most recent task pass, across accounts. */
  claimableSeen: number
  /**
   * Whether a manual run is in flight. The card polls this to know when to
   * stop showing progress and report the result.
   */
  runInProgress: boolean
  /**
   * Per-account credits/energy/tasks the automation earned TODAY, keyed by
   * account id. An account that earned nothing is simply absent, so the card
   * can say "nothing yet" instead of showing a bare zero.
   */
  earningsToday: Readonly<Record<string, PoolWebAutomationEarnings>>
}
/** Today's automation take for one account. */
export interface PoolWebAutomationEarnings {
  /** Credits claimed from the task centre today. */
  credit: number
  /** Energy claimed from the task centre today. */
  energy: number
  /** Tasks claimed today. */
  claimed: number
  /** Credits collected from check-in today. */
  checkinCredit: number
  /** Credits from streak redemption and the lottery today. */
  bonusCredit: number
  /** Credits from buddy adoption and the travel loop today. */
  travelCredit: number
  /** Credits collected from the outage-compensation offer today. */
  compensationCredit: number
  /** Local date the counters belong to (YYYY-MM-DD). */
  date: string
}
/**
 * The two gateways, matching the provider ids the host registers. `cn` is the
 * domestic gateway (`copilot.tencent.com` / `codebuddy.cn`); `global` is the
 * international one (`workbuddy.ai`).
 */
export type PoolRegion = 'cn' | 'global'
/** How the pool spreads requests across its accounts. */
export type PoolDistribution = 'priority' | 'round-robin' | 'balanced' | 'sticky' | 'expiry'
/** The five strategies, as a value, so a request body can be validated against it. */
export const POOL_DISTRIBUTIONS: readonly PoolDistribution[] = Object.freeze([
  'priority', 'round-robin', 'balanced', 'sticky', 'expiry',
])
/** True when `value` names one of the five documented strategies. */
export function isDistributionStrategy(value: string): value is PoolDistribution {
  return (POOL_DISTRIBUTIONS as readonly string[]).includes(value)
}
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
export const DEFAULT_AUTOMATION_HOURS = {
  checkin: [9],
  report: [10],
  tasks: [11],
  streak: [12],
  // Two passes: a trip loop needs a departure AND a collection, so a cat sent
  // out at a single pass of the day would sit there until tomorrow.
  travel: [9, 21],
  // Late morning: an outage offer is announced during the incident, so an early
  // slot finds nothing; mid-morning is early enough to leave room before the
  // deadline.
  compensation: [13],
} as const satisfies Record<string, readonly number[]>
/** One automation job kind, matching the scheduler's `AUTOMATION_JOB_KINDS`. */
export type PoolWebAutomationKind = keyof typeof DEFAULT_AUTOMATION_HOURS
