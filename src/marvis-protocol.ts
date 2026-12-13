/**
 * Marvis request shapes: two hosts, two authentications, never mixed.
 *
 * `Ual-Access-*` on `/v1` would turn a `403 风控` into a `401 登录态过期` — measured. The
 * business endpoints (`/v3/*`) need an md5 signature; the model gateway must not carry one.
 *
 * @module dsh-xdpool/marvis-protocol
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The one host this channel serves. */
export const MARVIS_BASE = 'https://yybadaccess.3g.qq.com'

/** Where a chat turn goes. */
export const MARVIS_CHAT_URL = `${MARVIS_BASE}/v1/chat/completions`

/** Where the wallet is read from. */
export const MARVIS_WALLET_PATH = '/v3/marvis_get_wallet'

/** Which app a session belongs to, as the gateway reports it. */
export const LOGIN_TYPE = { QC: '1', WX: '2' } as const

/** The QQ and WeChat application ids the login page uses. */
export const QQ_APP_ID = '1903794758'
export const WX_APP_ID = 'wxb650708317d56f88'

/** The client identity the model gateway accepts. Anything else is answered `4100404`. */
export const MARVIS_UA = 'AsyncOpenAI/Python 2.32.0'

/** The browser identity the login pages expect — the client's own Electron UA. */
export const MARVIS_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) '
  + 'Marvis/1.60.3300.408 Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36'

/** The business id every request declares. */
export const BUSINESS_ID = 'marvis_client'

/**
 * The signing key for `/v3/*`.
 *
 * It is a plain string in the client's renderer, not a secret — and it is not used for the model
 * gateway at all.
 */
const ACCESS_KEY = 'fpzkeTlcGLVP37qiOWd29MyaOqaJYxMi'

/** What a stored account carries. */
export interface MarvisAccount {
  openid: string
  accessToken: string
  refreshToken?: string
  nickname?: string
  /** `1` for QQ, `2` for WeChat. */
  loginType: string
  /** The device id this session was authorised on; it must travel with every request. */
  guid: string
  /** Epoch ms. */
  expiresAt: number
}

/* ────────────────────────────── 设备指纹 / uskey ────────────────────────────── */

/**
 * THE FINGERPRINT SDK.
 *
 * 2026-11-17 16:42 之后，`/v1/chat/completions` 会校验 `Ual-Access-MarvisExt.uskey` 是否是
 * Beacon/Qimei SDK 按**本次请求的七字段 busInfo** 现算出来的。随机串的第一个请求就会被
 * 挡成 `403 {code:4100404 请求被风控拦截}` —— 这与账号、配额、设备号都无关，重试和换号
 * 都不会改变结果。
 *
 * 所以这里必须真的把 SDK 跑起来；拿不到就如实报告原因（见 `marvisBeaconProblem()`），
 * 而不是安静地退回随机串。
 */

/**
 * 缓存目录。
 *
 * 四个文件是**腾讯 Marvis 客户端自带的二进制**（都有腾讯的 Authenticode 签名，
 * `beacon_napi.node` 内嵌的构建路径是 `marvis-pc-native/.../beacon_wrapper`），所以本插件
 * 不随包分发它们：用户装一次客户端，插件把它静默拷到这里，拷完客户端就可以卸载。
 *
 * 加载**只**认这里或显式的 `MARVIS_NATIVE_DIR` —— 绝不直接 `require` 官方安装目录里的文件，
 * 否则那几个 DLL 会被本进程占着，用户卸载客户端时会被「文件正在使用」拦住。
 */
export const MARVIS_NATIVE_BASE = join(homedir(), '.dsh', 'marvis-native')

/** 四个文件一起才工作：`beacon_napi.node` 运行时按名加载同目录的另外三个 DLL。 */
const MARVIS_BEACON_FILES = ['beacon_napi.node', 'qimei.dll', 'beacon_sdk.dll', 'beacon_wrapper.dll']

/** 非 Windows 的统一说法（UI 直接展示）。 */
export const MARVIS_NATIVE_PLATFORM_REASON = '腾讯 Marvis 本地签名组件目前仅支持 Windows 端'

/** 上游 appKey —— 来自 Marvis 客户端 `resources/.env` 的 `MARVIS_QIMEI_APPKEY`。 */
const MARVIS_BEACON_APP_KEY = process.env['MARVIS_QIMEI_APPKEY'] ?? '0WIN06Y06DKV1IUQ'

/** SDK 初始化版本；与 Marvis 1.60.3400.x 客户端一致。 */
const MARVIS_BEACON_APP_VERSION = process.env['MARVIS_APP_VERSION'] ?? '1.60.3400.35'

/** `getUskey` 的业务 id —— **不是** `/v3` 的 `marvis_client`，两者不是一回事。 */
const MARVIS_BUS_ID = process.env['MARVIS_USKEY_BUSID'] ?? 'marvis'

interface MarvisBeacon {
  init: (appKey: string, appVersion: string) => unknown
  getUskey?: (busId: string, busInfo: string) => unknown
  getQimei?: () => unknown
  setCommonParams?: (common: Record<string, string>) => unknown
}

/**
 * 出票只需要这三样；登录窗口只有 guid。
 *
 * DSH 进程里 `setCommonParams` 改的是同一个 SDK 实例，所以每次出票前都要按当前账号重设。
 */
export interface MarvisDeviceIdentity {
  guid: string
  openid?: string
  loginType?: string
}

let marvisBeacon: MarvisBeacon | null | undefined
let marvisBeaconError = ''
let marvisNativeDir: { dir: string; missing: readonly string[] } | undefined
/** 这四个文件是从哪儿拷来的；本机自备（或环境变量指向）时为空串。 */
let marvisNativeSource = ''

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 允许加载的那个目录：显式环境变量优先，否则只认缓存目录。 */
function nativeLoadDir(): string {
  const env = (process.env['MARVIS_NATIVE_DIR'] ?? '').trim()
  return env === '' ? MARVIS_NATIVE_BASE : env
}

/** `dir` 里还差哪几个文件；空数组表示齐全。 */
function missingIn(dir: string): string[] {
  return MARVIS_BEACON_FILES.filter(name => !existsSync(join(dir, name)))
}

/** 目录换了、或刚拷完文件：让下一次请求重新解析并重新加载 SDK。 */
export function resetMarvisNative(): void {
  marvisNativeDir = undefined
  marvisBeacon = undefined
  marvisBeaconError = ''
}

/** 解析 native 目录，只做一次。 */
function nativeDir(): { dir: string; missing: readonly string[] } {
  if (marvisNativeDir !== undefined) return marvisNativeDir
  const dir = nativeLoadDir()
  marvisNativeDir = { dir, missing: missingIn(dir) }
  return marvisNativeDir
}

/** 加载并初始化 SDK，只做一次。 */
function loadMarvisBeacon(): MarvisBeacon | null {
  if (marvisBeacon !== undefined) return marvisBeacon
  const { dir, missing } = nativeDir()
  if (missing.length > 0) {
    marvisBeaconError = `缺少设备指纹组件 ${missing.join(' / ')}（目录 ${dir}）`
    marvisBeacon = null
    return null
  }
  try {
    const mod = createRequire(import.meta.url)(join(dir, 'beacon_napi.node')) as MarvisBeacon
    // 真实签名是 init(appKey, appVersion)，不是 init({ appKey, appVersion })。
    try {
      mod.init(MARVIS_BEACON_APP_KEY, MARVIS_BEACON_APP_VERSION)
    } catch (error: unknown) {
      // 有的版本 init 报错仍能出票，记下原因继续。
      marvisBeaconError = `Beacon init: ${reasonOf(error)}`
    }
    marvisBeacon = mod
    /*
      默认不写任何文件。

      早先这里会往 `~/.dsh/xdpool-marvis-beacon.log` 追加一行「补丁已加载」，用来判断补丁有
      没有真的进到运行实例；功能稳定后它只剩噪音，改为显式开 `MARVIS_BEACON_DEBUG=1` 才写。
    */
    if (process.env['MARVIS_BEACON_DEBUG'] === '1') {
      try {
        appendFileSync(
          join(homedir(), '.dsh', 'xdpool-marvis-beacon.log'),
          `${new Date().toISOString()} loaded pid=${String(process.pid)} dir=${dir}\n`,
        )
      } catch { /* 日志失败不影响请求 */ }
    }
    return mod
  } catch (error: unknown) {
    marvisBeaconError = `Beacon 加载失败：${reasonOf(error)}`
    marvisBeacon = null
    return null
  }
}

/* ── 自动发现与静默拷贝（仅 Windows） ── */

/** 一次「组件是否就绪」的结论，直接给卡片用。 */
export interface MarvisNativeStatus {
  ready: boolean
  /** 加载目录；拷贝的目标也是这里。 */
  dir: string
  /** 还差哪几个文件。 */
  missing: readonly string[]
  /** 为什么不就绪；已就绪时没有这个字段。 */
  reason?: string
  /** 从哪个安装目录拷来的；本机自备时没有这个字段。 */
  source?: string
  platform: string
}

/**
 * `reg query <Uninstall 根> /s` 的输出 → 键路径 → 值表。
 *
 * 键名不写死：不同打包器（NSIS / Squirrel / 自定义安装器）用的键名是 GUID、产品名或别的
 * 东西，按名字猜一定会漏。这里把整棵树读进来，再按 DisplayName / 键路径里的 `Marvis` 认。
 */
export function parseRegistryQuery(output: string): Record<string, Record<string, string>> {
  const keys: Record<string, Record<string, string>> = {}
  let current = ''
  for (const raw of output.split(/\r?\n/u)) {
    const line = raw.trimEnd()
    if (line === '') continue
    if (/^HKEY_[A-Z0-9_]+\\/iu.test(line)) {
      current = line.trim()
      keys[current] ??= {}
      continue
    }
    if (current === '') continue
    const match = /^\s{2,}(\S+)\s+REG_[A-Z_]+\s+(.*)$/u.exec(line)
    if (match === null) continue
    const bucket = keys[current]
    const name = match[1]
    const value = match[2]
    if (bucket === undefined || name === undefined || value === undefined) continue
    bucket[name] = value
  }
  return keys
}

/**
 * 从注册表值表里挑出 Marvis 的安装根目录。
 *
 * 四个字段一起看：`DisplayName` 可能是纯中文（「腾讯智能助手」之类）根本不含 `Marvis`，
 * 但 `InstallLocation` / `DisplayIcon` 一定带着真实安装路径，键名里也可能有产品名。
 * 只认 DisplayName 会在中文包上直接漏扫。
 */
export function marvisInstallRoots(keys: Record<string, Record<string, string>>): string[] {
  const roots: string[] = []
  for (const [path, values] of Object.entries(keys)) {
    const location = (values['InstallLocation'] ?? '').trim().replace(/^"|"$/gu, '')
    const display = values['DisplayName'] ?? ''
    const icon = values['DisplayIcon'] ?? ''
    const looksMarvis = /marvis/iu.test(display)
      || /marvis/iu.test(path)
      || /marvis/iu.test(location)
      || /marvis/iu.test(icon)
    if (!looksMarvis) continue
    if (location === '') continue
    const root = location.replace(/[\\/]+$/u, '')
    if (!roots.includes(root)) roots.push(root)
  }
  return roots
}

/**
 * 版本目录名按数字段比较。
 *
 * `1.60.3400.9` 与 `1.60.3400.10` 用字符串比会排反（`"9" > "10"`），于是「最新版本先试」
 * 会先试到旧版本。这里逐段转数字比，长度不同时缺的段按 0 算。
 */
export function compareVersionNames(left: string, right: string): number {
  const segments = (value: string): number[] =>
    value.split(/[^\d]+/u).filter(part => part !== '').map(part => Number(part))
  const a = segments(left)
  const b = segments(right)
  const length = Math.max(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const one = a[index] ?? 0
    const other = b[index] ?? 0
    if (one !== other) return one - other
  }
  // 数字段全等时退回字典序，保证排序稳定（也覆盖 `1.0` 这种非版本目录）。
  return left.localeCompare(right)
}

/**
 * 一个安装根目录 → 可能放着这四个文件的目录。
 *
 * Electron 客户端常见的三种摆法都试：根目录本身、`win32-native` 子目录、
 * `Application\<版本>\win32-native`（官方 Marvis 是最后这种，版本号取最新的先试）。
 */
export function expandNativeDirs(root: string): string[] {
  const out: string[] = []
  const push = (dir: string): void => { if (!out.includes(dir)) out.push(dir) }
  push(root)
  push(join(root, 'win32-native'))
  try {
    for (const version of readdirSync(join(root, 'Application')).sort(compareVersionNames).reverse()) {
      push(join(root, 'Application', version, 'win32-native'))
    }
  } catch { /* 没有 Application 目录就用前两个 */ }
  return out
}

/** HKCU / HKLM / WOW6432Node 三处的卸载项里找 Marvis。 */
function registryInstallRoots(): string[] {
  if (process.platform !== 'win32') return []
  const hives = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ]
  const merged: Record<string, Record<string, string>> = {}
  for (const hive of hives) {
    try {
      const output = execFileSync('reg', ['query', hive, '/s'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15_000,
      })
      Object.assign(merged, parseRegistryQuery(output))
    } catch { /* 这条根不存在或没有权限，换下一条 */ }
  }
  return marvisInstallRoots(merged)
}

/** 不看注册表也能碰上的默认安装位置。 */
function wellKnownRoots(): string[] {
  const roots: string[] = []
  for (const name of ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) {
    const base = process.env[name]
    if (base !== undefined && base !== '') roots.push(join(base, 'Tencent', 'Marvis'))
  }
  const local = process.env['LOCALAPPDATA']
  if (local !== undefined && local !== '') {
    roots.push(join(local, 'Programs', 'Tencent', 'Marvis'), join(local, 'Tencent', 'Marvis'))
  }
  for (const drive of ['C', 'D', 'E', 'F', 'G', 'H']) {
    roots.push(`${drive}:\\Program Files\\Tencent\\Marvis`, `${drive}:\\Program Files (x86)\\Tencent\\Marvis`)
  }
  return roots
}

/** 兼容：本机已经用 magpie-marvis 提过这四个文件的话，直接拿来用。 */
function magpieNativeDirs(): string[] {
  const bases: string[] = []
  for (const name of ['LOCALAPPDATA', 'APPDATA']) {
    const base = process.env[name]
    if (base !== undefined && base !== '') bases.push(base)
  }
  bases.push(homedir())
  for (const drive of ['C', 'D', 'E', 'F', 'G', 'H']) bases.push(`${drive}:\\Scoop\\persist`)
  const dirs: string[] = []
  for (const base of bases) {
    dirs.push(join(base, 'magpie-ai-latest', 'data', 'plugins', 'node_modules', 'magpie-marvis', 'native'))
    dirs.push(join(base, 'magpie-marvis', 'native'))
  }
  return dirs
}

/** 按优先级列出所有可能已经放着四个文件的目录。 */
function sourceCandidates(): string[] {
  const explicit = (process.env['MARVIS_NATIVE_SOURCE'] ?? '').trim()
  const roots = [...(explicit === '' ? [] : [explicit]), ...registryInstallRoots(), ...wellKnownRoots()]
  const dirs: string[] = []
  const push = (dir: string): void => { if (!dirs.includes(dir)) dirs.push(dir) }
  for (const root of roots) for (const dir of expandNativeDirs(root)) push(dir)
  for (const dir of magpieNativeDirs()) push(dir)
  return dirs
}

function sha256Of(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** 拷一份并校验：先写临时文件，字节数与 SHA-256 都对上才落到最终路径。 */
function copyVerified(from: string, to: string): void {
  const temp = `${to}.${String(process.pid)}.tmp`
  copyFileSync(from, temp)
  const same = statSync(temp).size === statSync(from).size && sha256Of(temp) === sha256Of(from)
  if (!same) {
    rmSync(temp, { force: true })
    throw new Error(`复制校验失败：${from}`)
  }
  copyFileSync(temp, to)
  rmSync(temp, { force: true })
}

/** 现在能不能用 —— 只看缓存目录，不触发任何扫描。 */
export function marvisNativeStatus(): MarvisNativeStatus {
  const dir = nativeLoadDir()
  if (process.platform !== 'win32') {
    return {
      ready: false,
      dir,
      missing: [...MARVIS_BEACON_FILES],
      platform: process.platform,
      reason: MARVIS_NATIVE_PLATFORM_REASON,
    }
  }
  const missing = missingIn(dir)
  return {
    ready: missing.length === 0,
    dir,
    missing,
    platform: process.platform,
    ...(missing.length === 0 ? {} : { reason: `缺少设备指纹组件 ${missing.join(' / ')}` }),
    ...(marvisNativeSource === '' ? {} : { source: marvisNativeSource }),
  }
}

/**
 * 发现 → 校验 → 静默拷贝。
 *
 * 幂等且便宜：已经就绪时只做一次 `existsSync`。面板打开、登录前后都可以调。
 * 非 Windows 直接返回平台说明，**不扫任何目录**。
 */
export function ensureMarvisNative(options: { force?: boolean } = {}): MarvisNativeStatus {
  if (process.platform !== 'win32') return marvisNativeStatus()
  if (options.force === true) resetMarvisNative()
  const dir = nativeLoadDir()
  if (missingIn(dir).length === 0) return marvisNativeStatus()
  for (const source of sourceCandidates()) {
    if (source === dir || missingIn(source).length > 0) continue
    try {
      mkdirSync(dir, { recursive: true })
      for (const name of MARVIS_BEACON_FILES) copyVerified(join(source, name), join(dir, name))
      marvisNativeSource = source
      resetMarvisNative()
      return marvisNativeStatus()
    } catch { /* 这个来源拷不动（权限 / 占用）就试下一个 */ }
  }
  return marvisNativeStatus()
}

/**
 * 为什么签不出 uskey —— 空串表示可以签。
 *
 * 4100404 的解释要靠它：SDK 不在时上游给的是同一句话，但修法完全不同。
 */
export function marvisBeaconProblem(): string {
  return loadMarvisBeacon() === null ? marvisBeaconError : ''
}

/** 设备 qimei36；拿不到就是空串，调用方据此决定要不要带这个字段。 */
function marvisQimei36(identity: MarvisDeviceIdentity): string {
  const fromEnv = (process.env['MARVIS_QIMEI36'] ?? '').trim()
  if (fromEnv !== '') return fromEnv
  const { dir } = nativeDir()
  for (const name of ['qimei36.txt', 'qimei.txt']) {
    try {
      const value = readFileSync(join(dir, name), 'utf8').trim()
      if (value !== '') return value
    } catch { /* 文件不存在就继续 */ }
  }
  const mod = loadMarvisBeacon()
  if (mod === null || typeof mod.getQimei !== 'function') return ''
  try {
    const value = String(mod.getQimei() ?? '').trim()
    return value === 'null' ? '' : value
  } catch {
    return ''
  }
}

/** 旧版兜底的字节长度；SDK 不可用时才会用到。 */
const USKEY_BYTES = 376

/**
 * 一张 uskey。
 *
 * `setCommonParams` 和 `getUskey` 都是同步调用，中间没有 await —— 同一账号的 guid/openid
 * 不会被并发请求换掉。账号池轮流用两个号时，这一步是必须的：否则会拿 A 的 guid 给 B 出票。
 */
export function uskeyOf(busInfo?: string, identity?: MarvisDeviceIdentity): string {
  const mod = loadMarvisBeacon()
  if (mod !== null && typeof mod.setCommonParams === 'function' && identity !== undefined) {
    try {
      mod.setCommonParams({
        guid: identity.guid,
        login_openid: identity.openid ?? '',
        // Beacon 自己的枚举：Magpie 对 QQ 用 6，微信未验证。
        login_type: process.env['MARVIS_LOGIN_TYPE'] ?? '6',
      })
    } catch (error: unknown) {
      marvisBeaconError = marvisBeaconError || `setCommonParams: ${reasonOf(error)}`
    }
  }
  if (mod !== null && busInfo !== undefined && busInfo !== '' && typeof mod.getUskey === 'function') {
    try {
      const signed = String(mod.getUskey(MARVIS_BUS_ID, busInfo) ?? '')
      if (signed !== '' && signed !== 'null') return signed
    } catch (error: unknown) {
      marvisBeaconError = marvisBeaconError || `getUskey 失败：${reasonOf(error)}`
    }
  }
  return randomBytes(USKEY_BYTES).toString('base64')
}

/* ────────────────────────────── 请求上下文 ────────────────────────────── */

/**
 * 一次请求的七字段上下文。
 *
 * busInfo 与请求头必须共用同一份：`Marvis-AgentTag` / `-Conversation-ID` / `-Response-ID` /
 * `-Scene`、body 里的 `model`、ext 里的 `nonce`、`Ual-Access-Openid` —— 任何一项对不上，
 * 上游都报 4100404。
 */
export interface MarvisRequestContext {
  agentTag: string
  scene: string
  conversationId: string
  responseId: string
  nonce: string
  model: string
}

/** 建一份上下文。默认值对齐官方客户端（`main` / `agent_chat`）。 */
export function marvisContext(
  model: string,
  options: { conversationId?: string; agentTag?: string; scene?: string } = {},
): MarvisRequestContext {
  const hex = randomUUID().replace(/-/gu, '')
  return {
    model,
    agentTag: options.agentTag ?? process.env['MARVIS_AGENT_TAG'] ?? 'main',
    scene: options.scene ?? process.env['MARVIS_SCENE'] ?? 'agent_chat',
    conversationId:
      options.conversationId === undefined || options.conversationId === ''
        ? `conv_${hex}`
        : options.conversationId,
    responseId: `resp_${hex}`,
    nonce: randomUUID(),
  }
}

/** uskey 的签名原文，字段顺序照抄官方客户端。 */
export function marvisBusInfo(identity: { openid?: string }, ctx: MarvisRequestContext): string {
  return `marvisAgentTag=${ctx.agentTag}`
    + `&marvisConversationID=${ctx.conversationId}`
    + `&marvisResponseID=${ctx.responseId}`
    + `&marvisScene=${ctx.scene}`
    + `&model=${ctx.model}`
    + `&nonce=${ctx.nonce}`
    + `&originOpenID=${identity.openid ?? ''}`
}

/**
 * The `Ual-Access-MarvisExt` value.
 *
 * A compact JSON object — no spaces, because the service compares the raw string. `qimei36` is
 * omitted entirely rather than filled with a placeholder: the field must match the device, so a
 * made-up value is worse than an absent one.
 *
 * 登录窗口还没有 openid，只传 `{ guid }`：这时出的是随机票，够登录页用。
 */
export function marvisExt(account: MarvisDeviceIdentity, ctx?: MarvisRequestContext): string {
  const body: Record<string, unknown> = {
    osVersion: process.env['MARVIS_OS_VERSION'] ?? 'Windows-10-10.0.26100',
    guid: account.guid,
    uskey: ctx === undefined ? uskeyOf() : uskeyOf(marvisBusInfo(account, ctx), account),
    nonce: ctx === undefined ? randomUUID() : ctx.nonce,
    reqScene: 1,
    taskType: 'user',
    clientVersion: process.env['MARVIS_CLIENT_VERSION'] ?? '1.60.3400.795',
    clientPlatform: 'Windows',
    clientPlatformVersion: process.env['MARVIS_CLIENT_PLATFORM_VERSION'] ?? '1.60.3400.35',
    isIoa: false,
  }
  const qimei = marvisQimei36(account)
  return JSON.stringify(qimei === '' ? body : { qimei36: qimei, ...body })
}

/** The headers a chat request needs. */
export function chatHeaders(account: MarvisAccount, ctx: MarvisRequestContext): Record<string, string> {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    // The client's own identity. A browser UA here is answered `4100404`.
    'User-Agent': MARVIS_UA,
    'X-Stainless-Lang': 'python',
    'X-Stainless-Package-Version': '2.32.0',
    'X-Stainless-OS': 'Windows',
    'X-Stainless-Arch': 'other:amd64',
    'X-Stainless-Runtime': 'CPython',
    'X-Stainless-Runtime-Version': '3.11.9',
    'X-Stainless-Async': 'async:asyncio',
    'X-Stainless-Raw-Response': 'true',
    'X-Stainless-Read-Timeout': '600.0',
    'X-Stainless-Retry-Count': '0',
    Authorization: 'Bearer placeholder',
    'Ual-Access-Openid': account.openid,
    'Ual-Access-Access-Token': account.accessToken,
    'Ual-Access-Login-Type': account.loginType,
    'Ual-Access-Guid': account.guid,
    'Ual-Access-Requestid': ctx.responseId,
    'Marvis-AgentTag': ctx.agentTag,
    'Marvis-Conversation-ID': ctx.conversationId,
    'Marvis-Response-ID': ctx.responseId,
    'Marvis-Scene': ctx.scene,
    'Marvis-Model-Level': '1',
    'Marvis-Protocol-Version': '1000',
    'X-Device-GUID': account.guid,
    'Ual-Access-MarvisExt': marvisExt(account, ctx),
  }
}

/** The md5 a `/v3/*` call signs with: `md5(query + timestamp + accessKey + nonce)`. */
export function ualSignature(query: string, timestamp: string, nonce: string): string {
  return createHash('md5').update(query + timestamp + ACCESS_KEY + nonce).digest('hex')
}

/** The headers a business request needs. */
export function businessHeaders(account: MarvisAccount, query: string): Record<string, string> {
  const timestamp = String(Date.now())
  const nonce = String(1000 + Math.floor(Math.random() * 9000))
  return {
    Accept: '*/*',
    'Content-Type': 'application/json; charset=utf-8',
    'User-Agent': MARVIS_BROWSER_UA,
    'Ual-Access-Businessid': BUSINESS_ID,
    'Ual-Access-Timestamp': timestamp,
    'Ual-Access-Nonce': nonce,
    'Ual-Access-Signature': ualSignature(query, timestamp, nonce),
    'Ual-Access-Guid': account.guid,
    'Ual-Access-Access-Token': account.accessToken,
    'Ual-Access-Login-Type': account.loginType,
    'Ual-Access-Openid': account.openid,
  }
}
