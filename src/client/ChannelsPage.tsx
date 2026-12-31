/**
 * 登录通道页 —— 对照设计稿 xdpool-design/login.html（列表）与 login-start.html（登录中引导）。
 *
 * 结构（两列页面，PoolShell 的 children 只有这一个 main）：
 *
 *   main.main
 *     header.mhead   标题「登录通道」· N 家厂商 · 右侧搜索框
 *     div.mbody      p.note → div.groups（已登录 / 未登录 两组 .cards，每张 .card-ch）
 *
 * 点卡片上的「登录 / 再登一个」后，整个 main 换成登录中引导（login-start.html）：
 *
 *   header.mhead   渠道名 · 厂商 · pill「登录中」 · 取消
 *   div.mbody      .banner（转圈）→ .steps 三步 → .row（我已完成登录 / 取消）
 *
 * 这一页自己管轮询：一次登录可能要一分钟浏览器操作，所以页面离开时立刻停掉。
 *
 * 登录方式按渠道分三种，都走已有的后端路由：
 *   - pack 渠道：account.create 拿登录页 → 新标签页打开 → login.poll 轮询；
 *   - 插件自己开窗口的渠道（豆包 / Marvis / AStudio / MonkeyCode / 百智云）：POST 一次，
 *     后端开独立浏览器窗口，登录完成或超时才返回；
 *     Marvis 在 Android / DSH-Go（无桌面 Chromium）改用系统浏览器 + 粘贴回调地址，
 *     其它渠道仍走原来的开窗流程；
 *   - 只能粘贴凭据的渠道（Accio / AutoClaw）：粘贴框提交到各自的会话路由。
 *
 * @module dsh-xdpool/client/ChannelsPage
 */
import {
  POOL_ASTUDIO_LOGIN_PATH,
  POOL_MAGICREW_CN_LOGIN_PATH,
  POOL_MAGICREW_INTL_LOGIN_PATH,
  POOL_MAGICREW_CN_SESSION_PATH,
  POOL_MAGICREW_INTL_SESSION_PATH,
  POOL_ASTUDIO_SESSION_PATH,
  POOL_ASTUDIO_BROWSER_LOGIN_PATH,
  POOL_ACCIO_SESSION_PATH,
  POOL_MONKEYCODE_CN_SESSION_PATH,
  POOL_MONKEYCODE_INTL_SESSION_PATH,
  POOL_MONKEYCODE_CN_BROWSER_LOGIN_PATH,
  POOL_MONKEYCODE_INTL_BROWSER_LOGIN_PATH,
  POOL_BAIZHI_SESSION_PATH,
  POOL_BAIZHI_BROWSER_LOGIN_PATH,
  POOL_AUTOCLAW_INTL_SESSION_PATH,
  POOL_AUTOCLAW_CN_SESSION_PATH,
  POOL_MARVIS_LOGIN_PATH,
  POOL_MARVIS_PASTE_PATH,
  POOL_MARVIS_SESSION_PATH,
  POOL_MAGPIE_FUSION_ACTION_PATH,
  POOL_MAGPIE_FUSION_STATUS_PATH,
  POOL_RESCAN_PATH,
  POOL_ACCOUNT_ADOPT_PATH,
} from '../status-paths.ts'
import type { FusionStatusDoc } from './MagpieFusionPage.tsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  POOL_CHANNELS_PATH,
  POOL_DOUBAO_SESSION_PATH,
  POOL_LOGIN_PREFERENCES_PATH,
  ROUTE_OWNED_ELSEWHERE,
  CHANNEL_PACK_OWNED_ELSEWHERE_CODE,
  type PoolWebChannel,
  type PoolWebChannelsStatus,
} from '../status-paths.ts'
import type { ChannelAccount, ChannelRpcEnvelope } from '../shared/channel-rpc-types.ts'
import { accountsFrom, callPack, createdFrom, fetchChannels, pollFrom, providerStatusesFrom } from './channel-rpc.ts'
import { channelRecency, orderChannelsByRecency, readChannelAddedAt, rememberChannelAddedAt } from './channel-order.ts'
import { laneRegionOf } from './lane-helpers.ts'
/* 登录路由表抽到共享模块了 —— 账号池那边也要用它直接发起登录 */
import { PASTE_ROUTES, WINDOW_LOGIN_ROUTES } from './login-routes.ts'
import { copyText } from './clipboard.ts'
/* magpie 式回调粘贴引导：纯前端校验 + 可操作文案（阶段 A3） */
import { callbackReasonText, checkManualCallback } from '../manual-callback.ts'
import type { XdPoolSettingsKey } from './locales.ts'
import { channelIcon, channelInitials } from './channel-icons.ts'
import { withRouteNotMountedHint } from './http-hint.ts'

type Translate = (key: XdPoolSettingsKey, params?: Record<string, unknown>) => string
export interface ChannelsPageProps {
  t?: Translate | undefined
  /**
   * 内嵌单渠道登录（一级「登录通道」Tab 已移除）。
   *
   * 传了这个 channel，页面跳过列表、直接启动这一家的登录流程，并把
   * 登录中/失败/取消/完成回调交给宿主（账号池详情区）。状态机、轮询、
   * 打开登录页与粘贴凭据的代码都是本页原有那一份，没有复制。
   */
  embeddedChannel?: PoolWebChannel | undefined
  /** 取消 / 完成 / 失败后点「返回」：宿主收回内嵌面板。 */
  onExit?: (() => void) | undefined
  /** 登录成功并自动接入账号池之后：宿主刷新账号数据（含作废账号数缓存）。 */
  onSignedIn?: ((channelId: string) => void) | undefined
}
/** How often a login in flight is checked, in milliseconds. */
const POLL_INTERVAL_MS = 2_000
/**
 * How long to keep checking before giving up.
 *
 * A scan-and-confirm login is normally seconds; ten minutes covers a phone
 * delay, a wrong first account and a re-read of the terms. Beyond that the user
 * has almost certainly walked away, and polling forever would hold a pending
 * account open for a session nobody is watching.
 */
const POLL_TIMEOUT_MS = 10 * 60_000
/** Per-channel UI phase. `signing-in` carries the pending login while it waits. */
type ChannelPhase = 'idle' | 'choose-method' | 'signing-in' | 'paste-credential' | 'done' | 'failed'
interface ChannelUiState {
  phase: ChannelPhase
  /** The pack's account id while a login is in flight. */
  accountId?: string | undefined
  /** Where to send the user, once the pack has minted a login page. */
  loginUrl?: string | undefined
  /** 自动打开登录页的开关关着 —— 引导页改说「手动打开」，不再说「已打开」。 */
  manualOpen?: boolean | undefined
  /** 引导页 / 卡片上要显示的一行中文。 */
  message?: string | undefined
  /** 粘贴框里正在输入的内容（只在内存里，不落盘）。 */
  paste?: string | undefined
  /** 这次登录走哪条路：pack 登录页 / 插件自己开的窗口 / 粘贴凭据。 */
  via?: 'pack' | 'window' | 'paste' | undefined
  /** 开始登录时这家已有几个账号 —— 「我已完成登录」靠它判断有没有多出来。 */
  startCount?: number | undefined
  /** 腾讯 Marvis 用哪条登录路：QQ 还是微信。 */
  loginType?: 'QC' | 'WX' | undefined
  /** 腾讯 Marvis 系统浏览器登录的会话 id（粘贴回调时带回）。 */
  loginId?: string | undefined
}
const IDLE: ChannelUiState = { phase: 'idle' }

/** 含中文才原样显示；后端的英文提示一律换成中文兜底。 */
const CJK = /[\u4e00-\u9fff]/u
function zh(message: string | undefined, fallback: string): string {
  return message !== undefined && CJK.test(message) ? message : fallback
}

/**
 * 登录 / 扫码 / 授权成功之后，让插件池重扫一遍凭据目录。
 *
 * 两条 lane（WorkBuddy 国内版 / 国际版）的账号是从本机凭据文件扫出来的，插件池
 * 的内存列表只在自己 `scan()` 时更新 —— 刚登录写进去的账号，在重扫之前读到的
 * 仍是旧文档，于是「登录通道」页写着 0 个、账号池页也没有这张卡，看起来像没登上。
 *
 * 路由是 `POST /dsh-xdpool/accounts/rescan`（{@link POOL_RESCAN_PATH}）：只接受
 * POST、校验 loopback Origin，成功答 `{ accounts: number }`。
 *
 * 失败一律返回 false、绝不抛出：重扫是附加动作，页面自己的账号数刷新不能被它
 * 卡住；超时用 abort 兜住，避免一次挂住的请求把登录收尾一起挂住。
 */
export async function requestPoolRescan(fetchImpl?: typeof fetch, timeoutMs = 8_000): Promise<boolean> {
  const send = fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeoutMs)
  try {
    const response = await send(POOL_RESCAN_PATH, {
      method: 'POST',
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
      signal: controller.signal,
    })
    if (!response.ok) return false
    const body = await response.json().catch(() => undefined) as { accounts?: unknown } | undefined
    return typeof body?.accounts === 'number'
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 显式扫码/授权成功之后，先把这个账号从「已移出」里解封（#366）。
 *
 * 「彻底删除」留下的墓碑在忽略清单里，扫描读到同一身份就跳过 —— 它挡的是
 * **被动回扫**（桌面端后台重写凭据、一次普通扫描）。但用户自己重新扫码登录了
 * 同一个账号，再挡着就变成「删了以后永远加不回来」：卡片按设计不展示墓碑行，
 * 界面上没有任何解除入口。
 *
 * 所以这个调用只挂在**用户主动发起**的登录成功回调上，并且必须发生在重扫之前
 * （顺序反了的话那一轮扫描仍会被墓碑挡住）。非 lane 渠道直接返回 false，不发请求：
 * 它们的账号不在这个池子里，也没什么可解封的。
 *
 * 失败一律 false、绝不抛出：登录本身已经成功了，解封没做到只是这一轮要多等一次
 * 手动恢复，不该把登录收尾一起搞坏。
 */
export async function adoptSignedInPoolAccount(
  provider: string,
  accountId: string,
  fetchImpl?: typeof fetch,
  timeoutMs = 8_000,
): Promise<boolean> {
  if (laneRegionOf(provider) === undefined) return false
  if (typeof accountId !== 'string' || accountId.trim() === '') return false
  const send = fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeoutMs)
  try {
    const response = await send(POOL_ACCOUNT_ADOPT_PATH, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ provider, accountId }),
      signal: controller.signal,
    })
    if (!response.ok) return false
    const body = await response.json().catch(() => undefined) as { adopted?: unknown } | undefined
    return body?.adopted === true
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/** 一次「登录成功后重扫」的调用方收尾。 */
export interface SignInRescanCaller {
  /** 本轮扫描结束后刷新页面自己的数据（loadConnected / loadOwn）。 */
  refresh: () => void
  /** 本调用自己的收尾：通知宿主刷新账号数据、关掉内嵌面板。 */
  finish: () => void
}

export interface RescanScheduler {
  /** 挂上一个登录的收尾：必要时排队；返回后保证这次调用会被收尾恰好一次。 */
  schedule(caller: SignInRescanCaller): void
  /** 是否有一轮扫描在飞（诊断与测试用）。 */
  busy(): boolean
  /** 还在等下一轮的调用数（诊断与测试用）。 */
  pending(): number
}

/**
 * 登录成功后的重扫调度器。
 *
 * 登录可能几乎同时完成两次，而磁盘扫描既慢又没必要并行。四条不变量：
 *
 * 1. 任意时刻最多只有一个 `run()` 在执行；
 * 2. 一轮进行中到达的调用**不会**当场返回、也不会当场 finish —— 它等的是「本
 *    调用到达之后才启动」的那一轮；那一轮启动前到达的多个调用合并共用它；
 * 3. 一轮结束（成功 / false / 抛错 / 超时）之后，才依次执行每个调用自己的
 *    `refresh()` 与 `finish()`，某个调用抛错不拖死队列；
 * 4. 队列排空、或某轮异常结束之后，新的登录仍能再启动一轮，不会卡死。
 *
 * 不用「先 `if (!running)` 再 `running = true`」那种有间隙的写法：两个调用落在
 * 两次检查之间时，第二个会看到空闲并抢先开跑，正是要防的并发重叠。
 */
export function createRescanScheduler(run: () => Promise<unknown>): RescanScheduler {
  let running = false
  const waiting: SignInRescanCaller[] = []
  const settle = (caller: SignInRescanCaller): void => {
    /*
     * 每个调用自己的 refresh / finish 分开 try：一个调用的刷新失败不能连累同批
     * 其它登录 —— 它们已经为这轮扫描等过一次了。
     */
    try { caller.refresh() } catch { /* 刷新失败不影响收尾 */ }
    try { caller.finish() } catch { /* 收尾失败不影响其它调用 */ }
  }
  const start = (batch: readonly SignInRescanCaller[]): void => {
    /*
     * 防御：`start` 只应在空闲时被调用。真被重入调用时，这批调用原样退回队首
     * （保持到达顺序），由真正结束的那一轮在 `finally` 里启动，绝不并行两轮。
     */
    if (running) {
      waiting.unshift(...batch)
      return
    }
    running = true
    void (async (): Promise<void> => {
      try {
        await run()
      } catch {
        /* 失败 / 超时 abort 都只是「这一轮结束了」，不能让队列卡住。 */
      } finally {
        running = false
        for (const caller of batch) settle(caller)
        /*
         * 本轮进行中到达的调用必须等「本轮之后才启动」的扫描：这里才启动它，
         * 所以每个等待者都至少经历一次在自己到达之后开始的扫描。
         *
         * `!running` 不可省：settle 里的 refresh()/finish() 可能同步重入
         * schedule() 并当场开起下一轮 —— 此时不能再从这一轮里抢着启动等待队列，
         * 否则就有两轮扫描同时在飞。等待者留在队列里，由那一轮结束时接手。
         */
        if (!running && waiting.length > 0) start(waiting.splice(0))
      }
    })()
  }
  return {
    schedule(caller) {
      if (!running && waiting.length === 0) {
        start([caller])
        return
      }
      waiting.push(caller)
    },
    busy: () => running,
    pending: () => waiting.length,
  }
}

/**
 * 一次「登录 / 扫码 / 授权成功」之后的重扫入口。
 *
 * 只有 lane 渠道需要重扫：其它渠道的账号在 pack 里，重扫读的是 WorkBuddy 的
 * 凭据目录，帮不上忙，也不该在普通登录（何况普通刷新）时多扫一次磁盘。
 *
 * 每次调用恰好收尾一次：非 lane 渠道同步 `finish()`（保持原来的即时行为），
 * lane 渠道交给调度器排队；重扫失败只是没拿到新账号，`refresh()` 与 `finish()`
 * 照常执行，所以调用方不会被一次扫描故障卡住。
 */
export function rescanAfterSignIn(
  channelId: string,
  hooks: {
    scheduler: RescanScheduler
    laneOf: (provider: string) => string | undefined
    refresh: () => void
    finish: () => void
  },
): boolean {
  if (hooks.laneOf(channelId) === undefined) {
    hooks.finish()
    return false
  }
  hooks.scheduler.schedule({ refresh: hooks.refresh, finish: hooks.finish })
  return true
}

/**
 * 是否在 DSH-Go 的 Android WebView 里。
 *
 * `wv` 是 Android WebView 的 UA 标记。DSH-Go 的 WebView 会把跨源主框架导航交给系统
 * 浏览器（`app/lib/ui/web/web_navigation.dart` 在 `onNavigationRequest` 里 `launchUrl`），
 * 所以这里用 `location.assign` 触发系统浏览器，页面本身留在登录引导上。
 */
function inAndroidWebView(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent
  return /\bAndroid\b/iu.test(ua) && /;\s*wv[;)]/iu.test(ua)
}

/**
 * 是否在 DSH-Go 的 WebView 里（`dsh_web_phone.js` 注入的 `window.__dshApp`）。
 *
 * 这个标记比 UA 稳：DSH-Go 每次页面加载后都会注入，而 UA 可能被定制。
 */
function inDshGoWebView(): boolean {
  if (typeof window === 'undefined') return false
  const host = window as unknown as { __dshApp?: unknown }
  return host.__dshApp !== undefined || inAndroidWebView()
}

/** 打开系统浏览器：DSH-Go 走主框架导航；普通桌面/手机浏览器开新标签页。 */
function openLoginInBrowser(url: string): void {
  if (inDshGoWebView()) {
    window.location.assign(url)
    return
  }
  window.open(url, '_blank', 'noopener')
}

/**
 * 只能粘贴凭据进来的渠道，各自的提交路由。
 *
 * AStudio 走 LOGIN 而不是 SESSION：它是唯一一个必须先解析「你给的是什么」才能入库的。
 * 渠道 id 与 channel-roster.ts 一致：`autoclaw` 是国际站，`autoclaw-cn` 是国内站。
 */

/**
 * 插件自己开独立浏览器窗口登录的渠道。
 *
 * POST 一次，后端开 Chromium 窗口等用户登录，登录完成（或窗口关掉、超时）才返回。
 * 这几家不在 pack 里，走 account.create 只会得到「unknown provider」。
 */

/**
 * 插件自己的渠道，账号数从各自的会话路由读。
 *
 * pack 的 provider.status 对这几家答 unsupported —— 不单独读的话，
 * 它们永远落在「未登录」组里，即使账号已经存好了。
 */
const OWN_SESSION_ROUTES: Readonly<Record<string, string>> = {
  'astudio': POOL_ASTUDIO_SESSION_PATH,
  'accio': POOL_ACCIO_SESSION_PATH,
  'monkeycode': POOL_MONKEYCODE_CN_SESSION_PATH,
  'monkeycode-intl': POOL_MONKEYCODE_INTL_SESSION_PATH,
  'baizhi': POOL_BAIZHI_SESSION_PATH,
  'autoclaw': POOL_AUTOCLAW_INTL_SESSION_PATH,
  'autoclaw-cn': POOL_AUTOCLAW_CN_SESSION_PATH,
  'doubao': POOL_DOUBAO_SESSION_PATH,
  'marvis': POOL_MARVIS_SESSION_PATH,
}

/**
 * How many distinct people a channel holds.
 *
 * `account.create` in the pack appends unconditionally — it never checks whether
 * an account with the same nickname is already there — so a user who clicks
 * "add account" twice on a channel that reuses one identity ends up with two
 * rows that are the same account. The pack prunes the duplicate on disk at its
 * next mount, but this badge is a live read, so it has to do the collapsing
 * itself or the number is simply wrong.
 */
function distinctAccounts(accounts: readonly ChannelAccount[]): readonly ChannelAccount[] {
  const byKey = new Map<string, ChannelAccount>()
  const order: string[] = []
  for (const account of accounts) {
    const nickname = (account.nickname ?? '').trim()
    // [xdpool-patch] 已登录数量按账号 id 去重：同一账号的
    // pack 行与池行（昵称相同）是同一条登录，不能合并成一条再计数。
    const key = `id:${account.id}`
    if (!byKey.has(key)) order.push(key)
    byKey.set(key, account)
  }
  return order.map(key => byKey.get(key)).filter((account): account is ChannelAccount => account !== undefined)
}

/** 一家渠道现有的账号数：pack 的账号（去重）与插件自己会话路由的账号，取大的那个。 */
function countOf(
  channelId: string,
  accounts: readonly ChannelAccount[],
  own: Readonly<Record<string, number>>,
): number {
  const pack = distinctAccounts(
    accounts.filter(account => account.provider === channelId && account.enabled !== false),
  ).length
  return Math.max(pack, own[channelId] ?? 0)
}

/**
 * 这个渠道有没有粘贴凭据这条路。
 *
 * 逐个写出来，不从表里查：这是「本页能处理的」白名单，PASTE_ROUTES 是「路由在哪」的映射，
 * 两件事分开写，将来有人给表里加一条路由，不会让一个本该走扫码的渠道突然多出粘贴框。
 */
function canPaste(channel: { id: string }): boolean {
  if (channel.id === 'astudio') return true
  if (channel.id === 'accio') return true
  if (channel.id === 'monkeycode') return true
  if (channel.id === 'monkeycode-intl') return true
  if (channel.id === 'baizhi') return true
  if (channel.id === 'autoclaw') return true
  if (channel.id === 'autoclaw-cn') return true
  return false
}

/** 引导页第二步下面那行说明：每家登录页的特殊之处。 */
function signInHint(channel: PoolWebChannel): string {
  if (channel.id === 'doubao') return '扫码或填手机号都行；豆包已关闭第三方扫码接口，只能这样登。'
  if (channel.id === 'marvis') return '用 QQ 扫码或账号授权，不需要 API Key。'
  if (channel.smsHint === true) return '该页二维码很快就会失效，建议用同屏的短信验证码登录。'
  return '用手机号或已有的登录方式都行。'
}

export function ChannelsPage({ t, embeddedChannel, onExit, onSignedIn }: ChannelsPageProps) {
  const [status, setStatus] = useState<PoolWebChannelsStatus | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [ui, setUi] = useState<Record<string, ChannelUiState>>({})
  /** 渠道搜索：只过滤显示，不改数据。 */
  const [query, setQuery] = useState('')
  const [sourceFilter, setSourceFilter] = useState<'all' | 'native' | 'magpie'>('all')
  const [magpieDoc, setMagpieDoc] = useState<FusionStatusDoc | undefined>(undefined)
  const [magpieBusy, setMagpieBusy] = useState(false)
  const [magpieNotice, setMagpieNotice] = useState<string | undefined>(undefined)
  const [magpieError, setMagpieError] = useState<string | undefined>(undefined)
  const [connected, setConnected] = useState<readonly ChannelAccount[]>([])
  /**
   * Channels this browser has added an account to, and when.
   *
   * The pack's own `createdAt` answers this for every channel it owns, and it is the
   * source the ordering prefers — but it only arrives with the next `account.list`,
   * which this page runs once a login lands. This map closes that gap, and it is also
   * the ONLY source for Doubao: that channel has no pack account row at all, so
   * nothing on disk could ever order it.
   */
  const [addedAt, setAddedAt] = useState<Readonly<Record<string, number>>>(() => readChannelAddedAt())
  /** 插件自己渠道的账号数，按渠道 id。 */
  const [ownCounts, setOwnCounts] = useState<Readonly<Record<string, number>>>({})
  /** 正在看登录引导的渠道；undefined 时显示渠道列表。 */
  const [active, setActive] = useState<string | undefined>(embeddedChannel?.id)
  const mounted = useRef(true)
  /** Timers for in-flight logins, keyed by channel id. */
  const timers = useRef(new Map<string, number>())
  /**
   * 登录成功后的重扫调度器。
   *
   * 只建一次：登录可能几乎同时完成两次，而每轮磁盘扫描都要串起来排队 ——
   * 一轮进行中到达的登录等「它到达之后才启动」的下一轮，绝不提前 finish。
   */
  const rescanScheduler = useMemo(() => createRescanScheduler(() => requestPoolRescan()), [])
  /**
   * 每家渠道的登录「第几次」。
   *
   * 窗口登录的请求要等用户登完才返回；用户中途点了取消、又重新点登录，
   * 旧请求晚到的答案不能覆盖新一次的状态。
   */
  const attempts = useRef(new Map<string, number>())
  useEffect(() => {
    // Set on MOUNT, not only cleared on unmount: a ref keeps its value across a re-mount of
    // the same component in React's StrictMode, so a flag that is only cleared stays false
    // forever after the first unmount.
    mounted.current = true
    return () => {
      mounted.current = false
      for (const handle of timers.current.values()) window.clearInterval(handle)
      timers.current.clear()
    }
  }, [])
  const bump = useCallback((channelId: string): number => {
    const next = (attempts.current.get(channelId) ?? 0) + 1
    attempts.current.set(channelId, next)
    return next
  }, [])
  const load = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const response = await fetch(POOL_CHANNELS_PATH, {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
        ...signal === undefined ? {} : { signal },
      })
      const value: unknown = await response.json().catch(() => undefined)
      if (!response.ok) {
        const detail = value as { error?: string } | undefined
        if (mounted.current) {
          setError(withRouteNotMountedHint(
            zh(detail?.error, `读取登录通道失败（HTTP ${String(response.status)}）`),
            response.status,
            t,
          ))
        }
        return
      }
      if (mounted.current && signal?.aborted !== true) {
        setStatus(value as PoolWebChannelsStatus)
        setError(undefined)
      }
    } catch (cause: unknown) {
      if (signal?.aborted === true) return
      if (mounted.current) setError(zh(cause instanceof Error ? cause.message : undefined, '读取登录通道失败'))
    }
  }, [t])
  /**
   * Re-read which pack channels are connected.
   *
   * `account.list` filters by provider on its very first line, so an empty payload matches
   * no account at all. `provider.status` counts every channel in one answer; the accounts
   * themselves only need fetching for the channels it reports as connected.
   */
  /**
   * 插件主池里的 WorkBuddy 账号 —— issue #205。
   *
   * 「登录通道」页只问 pack 的 `account.list`，而桌面客户端读到的账号活在插件
   * 自己的池里（`~/.dsh/.xdpool/accounts.json`），manifest 里根本没有它们。于是
   * 主池有 5 个账号、这一页写着「1 个」。两套池子谁也看不见谁，所以这里把插件
   * 池的那部分并进来：编号用插件自己的 account id，昵称沿用卡片上的显示名。
   */
  const loadPoolAccounts = useCallback(async (): Promise<readonly ChannelAccount[]> => {
    const routes: readonly (readonly [string, string])[] = [
      ['buddy', '/dsh-xdpool/status?region=cn'],
      ['workbuddy', '/dsh-xdpool/status?region=global'],
    ]
    const pairs = await Promise.all(routes.map(async ([provider, route]): Promise<ChannelAccount[]> => {
      try {
        const response = await fetch(route, { credentials: 'same-origin', headers: { accept: 'application/json' } })
        if (!response.ok) return []
        const body = await response.json().catch(() => undefined) as
          | { accounts?: { id?: unknown; nickname?: unknown; label?: unknown }[] }
          | undefined
        const rows = Array.isArray(body?.accounts) ? body.accounts : []
        return rows
          .filter(row => typeof row.id === 'string' && row.id !== '')
          .map(row => ({
            id: row.id as string,
            provider,
            nickname: typeof row.nickname === 'string' && row.nickname !== ''
              ? row.nickname
              : typeof row.label === 'string' && row.label !== '' ? row.label : (row.id as string),
            enabled: true,
          }))
      } catch {
        return []
      }
    }))
    return pairs.flat()
  }, [])

  const loadConnected = useCallback(async (): Promise<readonly ChannelAccount[]> => {
    const roster = await fetchChannels()
    const statuses = providerStatusesFrom(await callPack('provider.status', {
      providers: roster.map(channel => channel.id),
    }))
    // [xdpool-patch] WorkBuddy 国内/国际版是池自有车道：账户以插件池 status 为准。
    // pack 的 account.list 会把同一登录再报一次（还含未登录完成的幽灵凭据），
    // 导致「已登录」数量与账号列表对不上；这里跳过它们，只保留池行。
    const connectedIds = roster
      .map(channel => channel.id)
      .filter(id => laneRegionOf(id) === undefined && (statuses.get(id)?.accountsTotal ?? 0) > 0)
    const perChannel = await Promise.all(connectedIds.map(id => callPack('account.list', { provider: id })))
    const accounts = [...perChannel.flatMap(accountsFrom), ...await loadPoolAccounts()]
    if (mounted.current) setConnected(accounts)
    return accounts
  }, [])
  /** 读插件自己渠道的账号数。读不到的一家算 0，不影响其它家。 */
  const loadOwn = useCallback(async (): Promise<Record<string, number>> => {
    const pairs = await Promise.all(Object.entries(OWN_SESSION_ROUTES).map(async ([id, route]): Promise<[string, number]> => {
      try {
        const response = await fetch(route, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
        if (!response.ok) return [id, 0]
        const body = await response.json().catch(() => undefined) as { signedIn?: boolean; accounts?: unknown } | undefined
        const accounts = body?.accounts
        if (Array.isArray(accounts)) return [id, accounts.length]
        return [id, body?.signedIn === true ? 1 : 0]
      } catch {
        return [id, 0]
      }
    }))
    const counts: Record<string, number> = Object.fromEntries(pairs)
    if (mounted.current) setOwnCounts(counts)
    return counts
  }, [])
  const refresh = useCallback((): void => {
    void loadConnected().catch(() => {})
    void loadOwn()
  }, [loadConnected, loadOwn])
  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    void loadConnected().catch(() => {})
    void loadOwn()
    return () => { controller.abort() }
  }, [load, loadConnected, loadOwn])
  const countFor = useCallback(
    (channel: PoolWebChannel): number => countOf(channel.id, connected, ownCounts),
    [connected, ownCounts],
  )
  const stopPolling = useCallback((channelId: string): void => {
    const handle = timers.current.get(channelId)
    if (handle !== undefined) window.clearInterval(handle)
    timers.current.delete(channelId)
  }, [])
  /** 登录成功：回到列表，卡片上写一句「已添加」。 */
  const finishDone = useCallback((channelId: string, message?: string): void => {
    /**
     * Stamp the channel NOW rather than waiting for `account.list` to report the new
     * account: the sort is what the user is looking at, and it should move on the same
     * paint as the "已添加" badge, not a second later.
     */
    setAddedAt(prev => rememberChannelAddedAt(prev, channelId, Date.now()))
    setUi(prev => ({ ...prev, [channelId]: { phase: 'done', message } }))
    setActive(prev => (prev === channelId ? undefined : prev))
    const finish = (): void => {
      // 登录成功：宿主要刷新账号数据（账号池那 30 秒的计数缓存也必须作废）。
      onSignedIn?.(channelId)
      // 内嵌面板用完即收；列表模式下 onExit 为空，不影响原行为。
      onExit?.()
    }
    /*
     * lane 渠道（buddy / workbuddy）的账号刚写进凭据目录，插件池的内存列表要
     * 重扫一次才看得见。重扫交给调度器排队：先重扫、再 refresh、最后才 finish，
     * 顺序反了的话宿主读到的还是重扫前的旧文档（「登上了但池子没同步」）。
     *
     * 重扫失败只是没拿到新账号（`requestPoolRescan` 从不抛），refresh / finish
     * 照常执行；一轮进行中到达的登录**不会**被当场 finish，它等的是自己到达之后
     * 才启动的下一轮，否则内嵌面板会比扫描先关，宿主读到的仍是旧文档。
     */
    rescanAfterSignIn(channelId, {
      scheduler: rescanScheduler,
      laneOf: laneRegionOf,
      refresh: () => { if (mounted.current) refresh() },
      finish,
    })
  }, [onExit, onSignedIn, refresh, rescanScheduler])
  const fail = useCallback((channelId: string, message: string, via?: ChannelUiState['via']): void => {
    // 保留上一步的 loginType / loginId 等：失败页的「改用系统浏览器登录」要用它们。
    setUi(prev => ({ ...prev, [channelId]: { ...(prev[channelId] ?? IDLE), phase: 'failed', message, via } }))
  }, [])
  /**
   * Watch one pack login until it lands, gives up, or times out.
   *
   * The interval is scheduled inside a single function, so one slow response can never
   * produce two collectors for the same account.
   */
  const watch = useCallback(
    (channel: PoolWebChannel, accountId: string, startedAt: number): void => {
      stopPolling(channel.id)
      const tick = async (): Promise<void> => {
        if (!mounted.current) return stopPolling(channel.id)
        if (Date.now() - startedAt > POLL_TIMEOUT_MS) {
          stopPolling(channel.id)
          fail(channel.id, '等了 10 分钟还没登录完成，已取消。可以再试一次。', 'pack')
          return
        }
        let envelope: ChannelRpcEnvelope
        try {
          envelope = await callPack('login.poll', { provider: channel.id, accountId })
        } catch (cause: unknown) {
          // A single unreachable poll is not a failed login: keep watching.
          void cause
          return
        }
        if (!mounted.current) return
        if (!envelope.ok) return
        const answer = pollFrom(envelope)
        if (!answer.done) return
        stopPolling(channel.id)
        if (answer.success === false) {
          fail(channel.id, zh(answer.error, '登录失败，可以再试一次。'), 'pack')
          return
        }
        /*
          用户显式扫完码了：先解封再重扫。顺序不能反 —— `finishDone` 会把重扫排进
          调度器，墓碑还在的话那一轮扫描仍会把账号挡回去。
        */
        await adoptSignedInPoolAccount(channel.id, accountId)
        finishDone(channel.id)
        /*
          账号数缓存作废 —— 登录通道刚刚多了一个账号，
          账号池那边若还拿着 30 秒前的计数，会显示旧的数字，
          看起来就像「登上了但池子没同步」。
        */
        refresh()
      }
      timers.current.set(channel.id, window.setInterval(() => { void tick() }, POLL_INTERVAL_MS))
    },
    [fail, finishDone, refresh, stopPolling],
  )
  const signIn = useCallback(
    async (
      channel: PoolWebChannel,
      startCount: number,
      loginType?: 'QC' | 'WX',
      manual = false,
    ): Promise<void> => {
      setActive(channel.id)
      const token = bump(channel.id)
      const windowRoute = WINDOW_LOGIN_ROUTES[channel.id]
      if (windowRoute !== undefined) {
        /*
          插件自己开窗口：请求要等用户登完才返回（可能几分钟），
          所以先把引导页放出来，告诉用户去弹出的窗口里登录。
        */
        setUi(prev => ({
          ...prev,
          [channel.id]: {
            phase: 'signing-in',
            via: 'window',
            startCount,
            ...(loginType === undefined ? {} : { loginType }),
          },
        }))
        try {
          const response = await fetch(windowRoute, {
            method: 'POST',
            credentials: 'same-origin',
            ...channel.id === 'marvis'
              ? {
                  headers: { 'content-type': 'application/json' },
                  /* 用用户选的那条路；没选过就按 QQ —— 它与微信都能登，QQ 是国内默认 */
                  body: JSON.stringify({
                    loginType: loginType ?? 'QC',
                    ...(manual || inAndroidWebView() ? { mode: 'manual' } : {}),
                  }),
                }
              : {},
          })
          const body = await response.json().catch(() => undefined) as
            | {
              ok?: boolean
              signedIn?: boolean
              reason?: string
              message?: string
              warning?: string
              manual?: boolean
              loginId?: string
              loginUrl?: string
            }
            | undefined
          if (!mounted.current) return
          // 不管这一次还算不算数，账号可能已经存进去了：数字先刷新。
          refresh()
          if (attempts.current.get(channel.id) !== token) return
          /*
            无桌面 Chromium / Android DSH-Go：服务端已经准备好授权页，没有启动任何进程。
            切到粘贴态，由用户用系统浏览器完成授权，再把回调地址交回来。
          */
          if (
            body?.manual === true
            && typeof body.loginUrl === 'string'
            && typeof body.loginId === 'string'
          ) {
            setUi(prev => ({
              ...prev,
              [channel.id]: {
                phase: 'paste-credential',
                via: 'paste',
                loginType: loginType ?? 'QC',
                loginUrl: body.loginUrl,
                loginId: body.loginId,
                paste: '',
                ...(typeof body.reason === 'string' && body.reason !== '' ? { message: body.reason } : {}),
              },
            }))
            return
          }
          if (body?.signedIn === true || body?.ok === true) {
            const warning = body?.warning
            finishDone(channel.id, warning !== undefined && CJK.test(warning) ? warning : undefined)
            /*
              插件自己开窗口的那条登录路（Marvis / CodeArts / 各类扫码）在这里成功。
              原来只调了 load() 刷新登录通道自己的数据 —— 账号池那份 30 秒的
              账号数缓存没作废，切过去还是旧数字，看起来像「登上了但池子没同步」。
            */
            void load()
            return
          }
          fail(channel.id, zh(body?.reason ?? body?.message, '没有等到登录完成，可以再试一次。'), 'window')
        } catch (cause: unknown) {
          if (!mounted.current || attempts.current.get(channel.id) !== token) return
          fail(channel.id, zh(cause instanceof Error ? cause.message : undefined, '登录请求没有发出去，可以再试一次。'), 'window')
        }
        return
      }
      setUi(prev => ({ ...prev, [channel.id]: { phase: 'signing-in', via: 'pack', startCount } }))
      let envelope: ChannelRpcEnvelope
      try {
        envelope = await callPack('account.create', { provider: channel.id })
      } catch (cause: unknown) {
        if (!mounted.current || attempts.current.get(channel.id) !== token) return
        fail(channel.id, zh(cause instanceof Error ? cause.message : undefined, '登录失败，可以再试一次。'), 'pack')
        return
      }
      if (!mounted.current || attempts.current.get(channel.id) !== token) return
      if (!envelope.ok) {
        fail(channel.id, zh(envelope.error?.message, '登录失败，可以再试一次。'), 'pack')
        return
      }
      const created = createdFrom(envelope)
      if (created === undefined) {
        fail(channel.id, '没有拿到登录页，可以再试一次。', 'pack')
        return
      }
      /**
       * magpie 式「自动打开」开关（阶段 A4）：关掉时不替用户开窗，引导页会显示
       * loginUrl 让用户手动打开（下面 setUi 已有这一项，UI 结构不变）。
       * 读偏好失败一律按「开」处理，和后端 login-preferences 的默认一致。
       */
      let autoOpen = true
      try {
        const res = await fetch(POOL_LOGIN_PREFERENCES_PATH, { credentials: 'same-origin' })
        const pref = await res.json().catch(() => undefined) as { autoOpen?: unknown } | undefined
        if (typeof pref?.autoOpen === 'boolean') autoOpen = pref.autoOpen
      } catch { autoOpen = true }
      if (autoOpen) {
        // Open the login page in a new tab rather than this one: the pack's flow
        // ends back on the host origin, and navigating the settings panel away
        // mid-login would leave the user with no way back to the poll.
        window.open(created.loginUrl, '_blank', 'noopener')
      }
      setUi(prev => ({
        ...prev,
        [channel.id]: {
          phase: 'signing-in',
          via: 'pack',
          accountId: created.accountId,
          loginUrl: created.loginUrl,
          manualOpen: !autoOpen,
          startCount,
        },
      }))
      watch(channel, created.accountId, Date.now())
    },
    [bump, fail, finishDone, load, refresh, watch],
  )
  /** 打开粘贴凭据的引导。 */
  const startPaste = useCallback((channel: PoolWebChannel): void => {
    stopPolling(channel.id)
    bump(channel.id)
    setActive(channel.id)
    setUi(prev => ({ ...prev, [channel.id]: { phase: 'paste-credential', paste: '' } }))
  }, [bump, stopPolling])
  /** 卡片上的「登录 / 再登一个」。 */
  const start = useCallback((channel: PoolWebChannel): void => {
    /*
      腾讯 Marvis 有两条登录路：QQ 和微信。
      原来这里直接进登录、把 loginType 写死成 'QC'，微信那条路在界面上根本不存在。
      现在先问一句用哪个，再走。
    */
    if (channel.id === 'marvis') {
      setUi(prev => ({ ...prev, [channel.id]: { phase: 'choose-method' } }))
      setActive(channel.id)
      return
    }
    if (WINDOW_LOGIN_ROUTES[channel.id] === undefined && canPaste(channel)) {
      startPaste(channel)
      return
    }
    void signIn(channel, countFor(channel))
  }, [countFor, signIn, startPaste])
  /**
   * 内嵌模式：宿主打开这块面板就等于点了这一家的「登录」。
   *
   * 只启动一次。`start` 的依赖里有 countFor，账号数一刷新它就会换身份；
   * 没有这道 guard，登录中会被重启、div 里的轮询也会跟着重来。
   */
  const embeddedStarted = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (embeddedChannel === undefined) {
      embeddedStarted.current = undefined
      return
    }
    if (embeddedStarted.current === embeddedChannel.id) return
    embeddedStarted.current = embeddedChannel.id
    start(embeddedChannel)
  }, [embeddedChannel, start])
  const cancel = useCallback((channelId: string): void => {
    stopPolling(channelId)
    bump(channelId)
    setUi(prev => ({ ...prev, [channelId]: IDLE }))
    setActive(undefined)
    onExit?.()
  }, [bump, onExit, stopPolling])
  /**
   * 「我已完成登录」：立刻查一次，不等下一轮。
   *
   * pack 登录直接问 login.poll；插件窗口登录重新数一次账号，比开始时多了就算成功。
   */
  const checkNow = useCallback(async (channel: PoolWebChannel): Promise<void> => {
    const current = ui[channel.id] ?? IDLE
    if (current.via === 'pack' && current.accountId !== undefined) {
      try {
        const envelope = await callPack('login.poll', { provider: channel.id, accountId: current.accountId })
        if (!mounted.current) return
        if (envelope.ok) {
          const answer = pollFrom(envelope)
          if (answer.done && answer.success !== false) {
            stopPolling(channel.id)
            // 同上：显式登录成功 → 先解封，再让 `finishDone` 排重扫。
            await adoptSignedInPoolAccount(channel.id, current.accountId)
            finishDone(channel.id)
            refresh()
            return
          }
          if (answer.done) {
            stopPolling(channel.id)
            fail(channel.id, zh(answer.error, '登录失败，可以再试一次。'), 'pack')
            return
          }
        }
      } catch {
        // 查不到就当还没完成，下面给提示。
      }
      if (!mounted.current) return
    } else {
      const [accounts, own] = await Promise.all([
        loadConnected().catch((): readonly ChannelAccount[] => connected),
        loadOwn(),
      ])
      if (!mounted.current) return
      if (countOf(channel.id, accounts, own) > (current.startCount ?? 0)) {
        bump(channel.id)
        finishDone(channel.id)
        /* 自家适配器的登录（astudio / accio / magicrew）也走这条，同样要作废账号数缓存 */
        return
      }
    }
    setUi(prev => ({
      ...prev,
      [channel.id]: { ...(prev[channel.id] ?? IDLE), message: '还没检测到登录完成。在窗口里登录好之后再点一次。' },
    }))
  }, [bump, connected, fail, finishDone, loadConnected, loadOwn, refresh, stopPolling, ui])
  /**
   * 提交一次粘贴的凭据。
   *
   * 成功后刷新账号数并回到列表；失败把原因写在引导页里 —— 不弹窗：
   * 弹窗会盖住刚粘贴的内容，而用户正想改它。
   */
  const submitPaste = useCallback(async (channelId: string): Promise<void> => {
    const route = PASTE_ROUTES[channelId]
    if (route === undefined) return
    const value = (ui[channelId]?.paste ?? '').trim()
    if (value === '') return
    /*
      腾讯 Marvis：粘贴的是 OAuth 回调地址，不是凭据。服务端用本轮 loginId 校验
      state 后一次性兑换；不能走下面「回调地址没好」的通用拒绝分支。
    */
    if (channelId === 'marvis') {
      const current = ui[channelId] ?? IDLE
      if (current.loginId === undefined) {
        fail(channelId, '这次系统浏览器登录已过期，请重新发起登录。', 'paste')
        return
      }
      const token = bump(channelId)
      setUi(prev => ({
        ...prev,
        [channelId]: { ...(prev[channelId] ?? IDLE), phase: 'signing-in', via: 'paste' },
      }))
      try {
        const response = await fetch(POOL_MARVIS_PASTE_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({
            callback: value,
            loginId: current.loginId,
            loginType: current.loginType ?? 'QC',
          }),
        })
        const body = await response.json().catch(() => undefined) as
          | { ok?: boolean; signedIn?: boolean; reason?: string; error?: string }
          | undefined
        if (!mounted.current || attempts.current.get(channelId) !== token) return
        if (body?.ok === false || (body?.signedIn !== true && body?.ok !== true) || !response.ok) {
          fail(
            channelId,
            zh(body?.reason ?? body?.error, '回调地址没被接受，请重新复制浏览器最后跳转的那条地址。'),
            'paste',
          )
          return
        }
        finishDone(channelId)
        refresh()
        void load()
      } catch (cause: unknown) {
        if (!mounted.current || attempts.current.get(channelId) !== token) return
        fail(channelId, zh(cause instanceof Error ? cause.message : undefined, '提交失败，可以再试一次。'), 'paste')
      }
      return
    }
    /**
     * magpie 式引导（阶段 A3）：用户可能粘的是「回调地址」而不是凭据。
     * 这类地址交给凭据接口只会被当成无效 token，报一句看不懂的错。先在前端
     * 认出来，用设计稿 login-callback.html 里那套可操作文案提示；真正的
     * 一次性兑换闸门在后端 manual-callback.ts（A4 逐渠道接）。
     * 只改提示文本，不动任何 DOM 结构或 phase。
     */
    if (/^https?:\/\//iu.test(value)) {
      const check = checkManualCallback(value)
      if (!check.ok) {
        fail(channelId, callbackReasonText(check.reason ?? 'not-a-url'), 'paste')
        return
      }
      // 是合法的回调地址但本渠道还没接兑换端点：明确告诉他，而不是拿去当凭据。
      fail(channelId, '这是一条登录回调地址。本渠道请粘贴凭据（token / cookie），回调地址会在后续版本支持。', 'paste')
      return
    }
    const token = bump(channelId)
    setUi(prev => ({ ...prev, [channelId]: { phase: 'signing-in', via: 'paste' } }))
    try {
      const response = await fetch(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ credential: value }),
      })
      const body = await response.json().catch(() => undefined) as { ok?: boolean; error?: string; reason?: string } | undefined
      if (!mounted.current || attempts.current.get(channelId) !== token) return
      if (body?.ok === false || !response.ok) {
        fail(channelId, zh(body?.error ?? body?.reason, '凭据没被接受，检查一下是否复制完整。'), 'paste')
        return
      }
      finishDone(channelId)
      refresh()
      void load()
    } catch (cause: unknown) {
      if (!mounted.current || attempts.current.get(channelId) !== token) return
      fail(channelId, zh(cause instanceof Error ? cause.message : undefined, '提交失败，可以再试一次。'), 'paste')
    }
  }, [bump, fail, finishDone, load, refresh, ui])

  const state = status?.state ?? 'pending'
  // `?? []` 挡不住「后端把数组写成对象」，那时 .filter 会抛错、整页空白；
  // 数组里也可能塞了 null —— 读它的 .id 会抛错，整页白掉。
  const channels = useMemo(
    (): readonly PoolWebChannel[] => {
      const list: readonly PoolWebChannel[] = Array.isArray(status?.channels) ? status.channels : []
      const filtered = list.filter(c => c !== null && typeof c === 'object')
      /**
       * The roster, re-ordered so the row the user just added an account to is at the top.
       *
       * The roster file is a catalogue in alphabetical order, and the page drew it
       * verbatim — so adding an account to the ninth channel left the user scrolling
       * past eight rows they had not touched to check that the click worked. Recency
       * comes from two places: the pack's `createdAt` on each account (survives
       * restarts, covers every channel the pack owns) and the stamps this browser
       * remembers (covers the seconds before `account.list` catches up, and covers
       * Doubao, which has no pack row). Channels with neither keep their roster order
       * underneath — on a fresh install there is nothing to sort by.
       */
      return orderChannelsByRecency(filtered, channelRecency(connected, addedAt))
    },
    [status, connected, addedAt],
  )
  /* 已经登上了的厂家数 —— 副标题里和总数并列，一眼看出还剩几家没接 */
  const connectedCount = useMemo(
    (): number => channels.filter(channel => countFor(channel) > 0).length,
    [channels, countFor],
  )
  /* 搜索过滤：名字、厂商、备注任一命中 */
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (needle === '') return channels
    return channels.filter(c => {
      const name = typeof c.name === 'string' ? c.name.toLowerCase() : ''
      const org = typeof c.org === 'string' ? c.org.toLowerCase() : ''
      const note = typeof c.note === 'string' ? c.note.toLowerCase() : ''
      return name.includes(needle) || org.includes(needle) || note.includes(needle)
    })
  }, [channels, query])

  const loadMagpie = useCallback(async (): Promise<void> => {
    if (embeddedChannel !== undefined) return
    try {
      const res = await fetch(POOL_MAGPIE_FUSION_STATUS_PATH, {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      const body = await res.json().catch(() => undefined) as FusionStatusDoc | undefined
      if (mounted.current && body?.ok === true) setMagpieDoc(body)
    } catch {
      // Non-fatal: native channels remain usable even if Magpie Fusion route is unavailable.
    }
  }, [embeddedChannel])

  useEffect(() => {
    if (embeddedChannel !== undefined) return
    void loadMagpie()
  }, [embeddedChannel, loadMagpie])

  const startMagpieLogin = useCallback(async (kind: 'subscription' | 'plugin', provider: string, label: string): Promise<void> => {
    setMagpieBusy(true)
    setMagpieError(undefined)
    try {
      const res = await fetch(POOL_MAGPIE_FUSION_ACTION_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          action: kind === 'subscription' ? 'login-subscription' : 'login-plugin',
          provider,
          label,
        }),
      })
      const body = await res.json().catch(() => undefined) as { ok?: boolean; error?: string; message?: string; status?: FusionStatusDoc } | undefined
      if (!mounted.current) return
      if (body?.status?.ok === true) setMagpieDoc(body.status)
      if (body?.ok === true) {
        setMagpieNotice(`已发起 ${label} 的 Magpie 登录流程，请在浏览器完成授权或前往「Magpie 融合」页查看进度。`)
      } else {
        setMagpieError(body?.error ?? body?.message ?? '启动 Magpie 登录失败')
      }
    } catch (cause: unknown) {
      if (!mounted.current) return
      setMagpieError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mounted.current) setMagpieBusy(false)
    }
  }, [])

  /* 严格置于所有提前 return 之前，避免点击原生渠道登录时触发 React Hooks 数量不匹配（Error #310）。 */
  const magpieChannels = useMemo(() => {
    const out: { kind: 'subscription' | 'plugin'; id: string; name: string; org: string }[] = []
    const seen = new Set<string>()
    for (const ag of magpieDoc?.subscriptionAgents ?? []) {
      const key = ag.id.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ kind: 'subscription', id: ag.id, name: ag.nameZh || ag.name, org: 'Magpie 官方订阅' })
    }
    for (const p of magpieDoc?.pluginCatalog ?? []) {
      const key = p.id.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ kind: 'plugin', id: p.id, name: p.nameZh ?? p.name, org: 'Magpie 插件' })
    }
    return out
  }, [magpieDoc])

  const filteredMagpie = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (needle === '') return magpieChannels
    return magpieChannels.filter(c =>
      c.name.toLowerCase().includes(needle)
      || c.id.toLowerCase().includes(needle)
      || c.org.toLowerCase().includes(needle),
    )
  }, [magpieChannels, query])

  const ownedElsewhere = status?.reason === ROUTE_OWNED_ELSEWHERE || status?.code === CHANNEL_PACK_OWNED_ELSEWHERE_CODE
  const activeChannel = embeddedChannel ?? (active === undefined ? undefined : channels.find(c => c.id === active))
  const activeUi = activeChannel === undefined ? IDLE : (ui[activeChannel.id] ?? IDLE)

  /* ---------- 登录中引导（login-start.html） ---------- */
  if (activeChannel !== undefined && activeUi.phase !== 'idle' && activeUi.phase !== 'done') {
    const channel = activeChannel
    const phase = activeUi.phase
    const pasteValue = activeUi.paste ?? ''
    const pillTone = phase === 'failed' ? 'err' : 'warn'
    const pillText = phase === 'failed' ? '未完成'
      : phase === 'paste-credential' ? '待粘贴凭据'
        : activeUi.via === 'paste' ? '验证中' : '登录中'
    return (
      <main className="main">
        <header className="mhead">
          <div className="mhead-title">
            <span className="mhead-name">{channel.name}</span>
            <span className="mhead-org">{channel.org}</span>
            <span className="pill" data-tone={pillTone}>{pillText}</span>
          </div>
          <div className="mhead-actions">
            <button type="button" className="btn" onClick={() => { cancel(channel.id) }}>取消</button>
          </div>
        </header>
        <div className="mbody">
          {/*
            腾讯 Marvis 的登录方式选择。

            它有两条 OAuth 路：QQ（graph.qq.com）和微信（open.weixin.qq.com）。
            原来这里直接进登录、把 loginType 写死成 'QC'，微信那条路在界面上不存在 ——
            用户只能拿 QQ 登，微信账号进不来。
          */}
          {phase === 'choose-method' && (
            <>
              <div className="banner">
                <span className="banner-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                    <circle cx="12" cy="12" r="9" />
                    <path d="M12 8v4l3 2" />
                  </svg>
                </span>
                <span className="banner-body">
                  <span className="banner-t">选一种登录方式</span>
                  <span className="banner-d">
                    两条路走的是同一个腾讯账号体系，登进来之后用法一样。
                  </span>
                </span>
              </div>
              <div className="row">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    setUi(prev => ({ ...prev, [channel.id]: { ...prev[channel.id], phase: 'signing-in', via: 'window', startCount: countFor(channel), loginType: 'QC' } }))
                    void signIn(channel, countFor(channel), 'QC')
                  }}
                >
                  QQ 登录
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    setUi(prev => ({ ...prev, [channel.id]: { ...prev[channel.id], phase: 'signing-in', via: 'window', startCount: countFor(channel), loginType: 'WX' } }))
                    void signIn(channel, countFor(channel), 'WX')
                  }}
                >
                  微信登录
                </button>
              </div>
            </>
          )}
          {phase === 'signing-in' && activeUi.via !== 'paste' && (
            <>
              <div className="banner">
                <span className="banner-icon"><span className="spinner" /></span>
                <span className="banner-body">
                  <span className="banner-t">
                    {activeUi.via === 'pack'
                      ? (activeUi.manualOpen ? '请手动打开登录页并完成登录' : '已打开登录页，请在里面完成登录')
                      : '已打开登录窗口，请在里面完成登录'}
                  </span>
                  <span className="banner-d">
                    {activeUi.via === 'pack'
                      ? (activeUi.manualOpen
                          ? '按设置没有自动打开登录页，点下面的「打开登录页」。10 分钟没完成就会取消。'
                          : '登录页在新标签页里，10 分钟没完成就会取消。凭据只留在这台机器上。')
                      : '窗口关掉或长时间没完成就会取消。凭据只留在这台机器上。'}
                  </span>
                </span>
              </div>
              <div className="steps">
                <div className="step">
                  <span className="step-n" data-done="true">✓</span>
                  <span className="step-b">
                    <span className="step-t">{activeUi.via === 'pack' ? '打开登录页' : '打开浏览器窗口'}</span>
                    <span className="step-d">
                      {activeUi.via === 'pack'
                        ? '已在新标签页打开；没弹出来就点下面的「重新打开登录页」。'
                        : '用的是独立配置目录，不会动你自己的浏览器。'}
                    </span>
                  </span>
                </div>
                <div className="step">
                  <span className="step-n" data-wait="true">2</span>
                  <span className="step-b">
                    <span className="step-t" data-wait="true">{`在窗口里登录${channel.name}`}</span>
                    <span className="step-d">{signInHint(channel)}</span>
                  </span>
                </div>
                <div className="step">
                  <span className="step-n" data-wait="true">3</span>
                  <span className="step-b">
                    <span className="step-t" data-wait="true">自动读取凭据并接入账号池</span>
                    <span className="step-d">读到后这里会自动回到账号池，新账号直接出现在这个渠道下面。</span>
                  </span>
                </div>
              </div>
              <div className="row">
                <button type="button" className="btn" onClick={() => { void checkNow(channel) }}>我已完成登录</button>
                {activeUi.loginUrl !== undefined && (
                  <a className="btn" href={activeUi.loginUrl} target="_blank" rel="noopener noreferrer">{activeUi.manualOpen ? '打开登录页' : '重新打开登录页'}</a>
                )}
              </div>
              {activeUi.message !== undefined && <p className="hint">{activeUi.message}</p>}
            </>
          )}
          {phase === 'signing-in' && activeUi.via === 'paste' && (
            <>
              <div className="banner">
                <span className="banner-icon"><span className="spinner" /></span>
                <span className="banner-body">
                  <span className="banner-t">正在验证凭据…</span>
                  <span className="banner-d">验证通过后会自动接入账号池。凭据只留在这台机器上。</span>
                </span>
              </div>
            </>
          )}
          {phase === 'paste-credential' && (
            <>
              <div className="banner">
                <span className="banner-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                    <rect x="8" y="3" width="12" height="14" rx="2" />
                    <path d="M16 17v2a2 2 0 01-2 2H6a2 2 0 01-2-2V9a2 2 0 012-2h2" />
                  </svg>
                </span>
                <span className="banner-body">
                  <span className="banner-t">
                    {channel.id === 'marvis' ? '用系统浏览器完成 Marvis 登录' : '这个渠道要粘贴凭据'}
                  </span>
                  <span className="banner-d">
                    {channel.id === 'marvis'
                      ? '先在系统浏览器里完成 QQ / 微信授权，再把浏览器最后跳转的整条地址粘贴回来。授权码只在本机换取登录态，不会上传。'
                      : '它的登录要过验证码或桌面流程，本页接不住。凭据只留在这台机器上，不会上传。'}
                  </span>
                </span>
              </div>
              <div className="steps">
                <div className="step">
                  <span className="step-n">1</span>
                  <span className="step-b">
                    <span className="step-t">
                      {channel.id === 'marvis' ? '在系统浏览器里登录' : `打开${channel.name}官方控制台并登录`}
                    </span>
                    {channel.id === 'marvis' ? (
                      <span className="step-d">点下面的按钮打开授权页；页面报错也先不要关，地址栏里的 code 仍然可用。</span>
                    ) : null}
                  </span>
                </div>
                <div className="step">
                  <span className="step-n">2</span>
                  <span className="step-b">
                    <span className="step-t">{channel.id === 'marvis' ? '复制回调地址' : '复制凭据'}</span>
                    <span className="step-d">
                      {channel.id === 'marvis'
                        ? '复制以 …/marvis_oauth?code=…&state=… 结尾的整条地址；页面跳走了就按返回键回到带 code 的那一页。'
                        : 'bearer、cookie 串、整份文档都可以，后端会自己解析。'}
                    </span>
                  </span>
                </div>
                <div className="step">
                  <span className="step-n">3</span>
                  <span className="step-b">
                    <span className="step-t">粘贴到下面并提交</span>
                  </span>
                </div>
              </div>
              {channel.id === 'marvis' && activeUi.loginUrl !== undefined && (
                <div className="row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => { openLoginInBrowser(activeUi.loginUrl as string) }}
                  >
                    打开系统浏览器登录
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      void copyText(activeUi.loginUrl as string).then((ok) => {
                        if (!mounted.current) return
                        setUi(prev => ({
                          ...prev,
                          [channel.id]: {
                            ...(prev[channel.id] ?? IDLE),
                            message: ok
                              ? '登录链接已复制，可以粘贴到系统浏览器打开。'
                              : '复制失败，请点「打开系统浏览器登录」重试。',
                          },
                        }))
                      })
                    }}
                  >
                    复制登录链接
                  </button>
                </div>
              )}
              {/*
                系统浏览器登录会复用**浏览器自己**的 QQ / 微信登录态。

                Android / DSH-Go 上没有可驱动的独立窗口（`marvis-login.ts` 的
                `manualLoginResult` 只准备授权页），于是每次点「登录」都拿到同一个
                账号 —— 用户看到的是「只能登录一个账号」。这句提示给的是唯一可行的
                动作：先在浏览器里退出那个账号。
              */}
              {channel.id === 'marvis' && activeUi.via === 'paste' && (
                <p className="hint" role="note">
                  若每次都登录成同一个账号：系统浏览器复用的是它自己的 QQ / 微信登录态，请先在浏览器里退出那个账号，再打开上面的授权页。
                </p>
              )}
              <input
                className="search"
                type={channel.id === 'marvis' ? 'text' : 'password'}
                style={{ width: '100%' }}
                placeholder={channel.id === 'marvis'
                  ? '粘贴浏览器最后跳转的完整地址（含 code=…）'
                  : '粘贴凭据（bearer / cookie / 整份文档）'}
                aria-label={channel.id === 'marvis' ? '粘贴授权回调地址' : '粘贴凭据'}
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                value={pasteValue}
                onChange={(event) => {
                  const value = event.currentTarget.value
                  setUi(prev => ({
                    ...prev,
                    [channel.id]: { ...(prev[channel.id] ?? IDLE), phase: 'paste-credential', paste: value },
                  }))
                }}
                onKeyDown={(event) => { if (event.key === 'Enter') void submitPaste(channel.id) }}
              />
              <div className="row">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={pasteValue.trim() === ''}
                  onClick={() => { void submitPaste(channel.id) }}
                >
                  提交
                </button>
              </div>
              {channel.id === 'marvis' ? (
                <p className="hint">
                  页面报错没关系：只要地址栏里还有 code=… 和 state=…，整条复制回来即可。
                  登录链接 30 分钟内有效；过期或重复提交后请重新发起。
                </p>
              ) : null}
              {activeUi.message !== undefined ? <p className="hint">{activeUi.message}</p> : null}
            </>
          )}
          {phase === 'failed' && (
            <>
              <div className="banner">
                <span className="banner-icon" aria-hidden="true">!</span>
                <span className="banner-body">
                  <span className="banner-t">登录没有完成</span>
                  <span className="banner-d">{activeUi.message ?? '登录失败，可以再试一次。'}</span>
                </span>
              </div>
              <div className="row">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    if (activeUi.via === 'paste') {
                      // Marvis 的粘贴态属于一轮系统浏览器登录；重试要重新拿 loginId。
                      if (channel.id === 'marvis') void signIn(channel, countFor(channel), activeUi.loginType, true)
                      else startPaste(channel)
                    } else {
                      start(channel)
                    }
                  }}
                >
                  重试
                </button>
                {channel.id === 'marvis' && activeUi.via !== 'paste' && (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => { void signIn(channel, countFor(channel), activeUi.loginType, true) }}
                  >
                    改用系统浏览器登录
                  </button>
                )}
                {activeUi.via !== 'paste' && canPaste(channel) && PASTE_ROUTES[channel.id] !== undefined && (
                  <button type="button" className="btn" onClick={() => { startPaste(channel) }}>改为粘贴凭据</button>
                )}
                <button type="button" className="btn" onClick={() => { cancel(channel.id) }}>返回</button>
              </div>
            </>
          )}
        </div>
      </main>
    )
  }

  /*
    内嵌模式：自动启动前 / 刚完成时不要闪一下整张渠道列表。
    给一个同款头部 + 取消，布局和登录页一致，父组件随后会卸载它。
  */
  if (embeddedChannel !== undefined && (activeUi.phase === 'idle' || activeUi.phase === 'done')) {
    return (
      <main className="main">
        <header className="mhead">
          <div className="mhead-title">
            <span className="mhead-name">{embeddedChannel.name}</span>
            <span className="mhead-org">{embeddedChannel.org}</span>
            <span className="pill" data-tone="warn">登录中</span>
          </div>
          <div className="mhead-actions">
            <button type="button" className="btn" onClick={() => { cancel(embeddedChannel.id) }}>取消</button>
          </div>
        </header>
        <div className="mbody"><p className="hint">正在准备登录…</p></div>
      </main>
    )
  }

  /* ---------- 渠道列表（login.html） ---------- */
  const bound = filtered.filter(c => countFor(c) > 0)
  const unbound = filtered.filter(c => countFor(c) === 0)
  const reason = status?.reason
  const card = (channel: PoolWebChannel) => (
    <ChannelCard
      key={channel.id}
      channel={channel}
      count={countFor(channel)}
      ui={ui[channel.id] ?? IDLE}
      /*
        pack 被另一个插件挂着时，本页登不了 pack 的渠道（account.create 由那个插件答）。
        插件自己的渠道不受影响，照常给按钮。
      */
      ownedElsewhere={ownedElsewhere && OWN_SESSION_ROUTES[channel.id] === undefined}
      onStart={() => { start(channel) }}
    />
  )
  return (
    <main className="main">
      <header className="mhead">
        <div className="mhead-title">
          <span className="mhead-name">登录通道</span>
          <span className="mhead-org">
            {channels.length === 0
              ? '正在读取渠道…'
              : `${String(channels.length)} 家厂商 · 已连接 ${String(connectedCount)}`}
          </span>
        </div>
        <div className="mhead-actions">
          {magpieChannels.length > 0 && (
            <>
              <button
                type="button"
                className={sourceFilter === 'all' ? 'tiny tiny-primary' : 'tiny'}
                onClick={() => { setSourceFilter('all') }}
              >
                全部
              </button>
              <button
                type="button"
                className={sourceFilter === 'native' ? 'tiny tiny-primary' : 'tiny'}
                onClick={() => { setSourceFilter('native') }}
              >
                {`原生 (${String(channels.length)})`}
              </button>
              <button
                type="button"
                className={sourceFilter === 'magpie' ? 'tiny tiny-primary' : 'tiny'}
                onClick={() => { setSourceFilter('magpie') }}
              >
                {`Magpie 融合 (${String(magpieChannels.length)})`}
              </button>
            </>
          )}
          <input
            className="search"
            type="search"
            placeholder="搜索渠道"
            aria-label="搜索渠道"
            value={query}
            onChange={(event) => { setQuery(event.target.value) }}
          />
        </div>
      </header>
      <div className="mbody">
        <p className="note">每个渠道点「登录」都会打开一个浏览器窗口，登录完成后自动接上。凭据只存在本机，不会上传。</p>
        {magpieNotice !== undefined && <p className="hint" role="status"><b>Magpie 融合</b><span>{magpieNotice}</span></p>}
        {magpieError !== undefined && <p className="hint" role="alert"><b>Magpie 提示</b><span>{magpieError}</span></p>}
        {error !== undefined && <p className="hint">{error}</p>}
        {state === 'pending' && channels.length === 0 && error === undefined && (
          <p className="hint">正在读取登录通道…</p>
        )}
        {state === 'unavailable' && ownedElsewhere && (
          <p className="hint">pack 渠道已由另一个插件接管，这些渠道请在它自己的页面上登录；豆包、Marvis 等本插件自己的渠道照常可用。</p>
        )}
        {state === 'unavailable' && !ownedElsewhere && (
          <p className="hint">
            {reason !== undefined && CJK.test(reason) ? `本机上登录通道没能启动：${reason}` : '本机上登录通道没能启动。'}
          </p>
        )}
        {state === 'ready' && channels.length === 0 && <p className="hint">还没有可用的登录通道。</p>}
        {query.trim() !== '' && channels.length > 0 && filtered.length === 0 && filteredMagpie.length === 0 && (
          <p className="hint">{`没有匹配「${query.trim()}」的渠道。`}</p>
        )}
        <div className="groups">
          {(sourceFilter === 'all' || sourceFilter === 'native') && bound.length > 0 && (
            <section>
              <div className="group-head">
                <span className="group-dot" aria-hidden="true" />
                <span className="group-title">已登录</span>
                <span className="group-n num">{String(bound.length)}</span>
                <span className="group-hint">账号池里能直接用的渠道</span>
              </div>
              <div className="cards">{bound.map(card)}</div>
            </section>
          )}
          {(sourceFilter === 'all' || sourceFilter === 'native') && unbound.length > 0 && (
            <section>
              <div className="group-head">
                <span className="group-dot" data-empty="true" aria-hidden="true" />
                <span className="group-title">未登录</span>
                <span className="group-n num">{String(unbound.length)}</span>
                <span className="group-hint">点「登录」会打开浏览器窗口</span>
              </div>
              <div className="cards">{unbound.map(card)}</div>
            </section>
          )}
          {(sourceFilter === 'all' || sourceFilter === 'magpie') && filteredMagpie.length > 0 && (
            <section>
              <div className="group-head">
                <span className="group-dot" data-empty={magpieDoc?.installed ? undefined : 'true'} aria-hidden="true" />
                <span className="group-title">Magpie 融合渠道</span>
                <span className="group-n num">{String(filteredMagpie.length)}</span>
                <span className="group-hint">
                  {magpieDoc?.installed ? '直接发起本地 Magpie 授权登录并自动去重' : '安装 Magpie CLI 后可直接在此登录'}
                </span>
              </div>
              <div className="cards">
                {filteredMagpie.map(item => (
                  <article key={`mp-${item.kind}-${item.id}`} className="card-ch">
                    <div className="ch-head">
                      <span className="ch-titles">
                        <span className="ch-title">{item.name}</span>
                        <span className="ch-org">{item.org}</span>
                      </span>
                      <span className="ch-state">{item.kind === 'subscription' ? '订阅' : '插件'}</span>
                    </div>
                    <div className="ch-foot">
                      <button
                        type="button"
                        className="tiny tiny-primary"
                        disabled={magpieBusy || magpieDoc?.installed !== true}
                        onClick={() => { void startMagpieLogin(item.kind, item.id, item.name) }}
                      >
                        登录
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            </section>
          )}
        </div>
      </div>
    </main>
  )
}

interface ChannelCardProps {
  channel: PoolWebChannel
  /** 这家现有的账号数（去重后）。 */
  count: number
  ui: ChannelUiState
  /** pack 由另一个插件挂着、本页登不了这一家时为 true：不画按钮，只说去哪儿登。 */
  ownedElsewhere: boolean
  onStart: () => void
}

/** 一张渠道卡 —— 设计稿 article.card-ch。 */
function ChannelCard({ channel, count, ui, ownedElsewhere, onStart }: ChannelCardProps) {
  const bound = count > 0
  const icon = channelIcon(channel.id)
  const done = ui.phase === 'done'
  const countText = ownedElsewhere
    ? '在「我们的免费模型」里登录'
    : done
      ? (bound ? `已添加 · ${String(count)} 个账号` : '已添加账号')
      : (bound ? `${String(count)} 个账号` : '')
  return (
    <article className="card-ch" data-bound={bound ? undefined : 'false'}>
      <div className="ch-head">
        {icon === undefined
          /* 没有任何图标的厂商：用名字的两个字母 */
          ? (
              <span
                className="ch-logo"
                aria-hidden="true"
                style={{ display: 'grid', placeItems: 'center', fontSize: 'var(--fs-xs)', fontWeight: 700, color: 'var(--muted)' }}
              >
                {channelInitials(channel.name)}
              </span>
            )
          /* css:--icon-xxx 是「用设计稿的 CSS 变量」，不能包进 url() */
          : (
              <span
                className="ch-logo"
                aria-hidden="true"
                style={{ backgroundImage: icon.startsWith('css:') ? `var(${icon.slice(4)})` : `url("${icon}")` }}
              />
            )}
        <span className="ch-titles">
          <span className="ch-title">{channel.name}</span>
          <span className="ch-org">{channel.org}</span>
        </span>
        <span className="ch-state" data-bound={bound ? 'true' : undefined}>{bound ? '已登录' : '未登录'}</span>
      </div>
      <p className="ch-note">{done && ui.message !== undefined ? ui.message : channel.note}</p>
      <div className="ch-foot">
        <span className="ch-count">{countText}</span>
        {ownedElsewhere ? null : (
          <button type="button" className="tiny tiny-primary" onClick={onStart}>
            {bound ? '再登一个' : '登录'}
          </button>
        )}
      </div>
    </article>
  )
}
