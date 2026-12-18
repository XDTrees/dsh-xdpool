/**
 * Marvis request shapes: two hosts, two authentications, never mixed.
 *
 * `Ual-Access-*` on `/v1` would turn a `403 风控` into a `401 登录态过期` — measured. The
 * business endpoints (`/v3/*`) need an md5 signature; the model gateway must not carry one.
 *
 * @module dsh-xdpool/marvis-protocol
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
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
import { join, win32 } from 'node:path'
import {
  MARVIS_NATIVE_PLATFORM_REASON,
  isWindowsPlatform,
  marvisExternalSignerUrl,
} from './marvis-platform.ts'
import {
  chooseMarvisUskeyBackend,
  signWithExternalUskey,
  type MarvisUskeyMode,
  type MarvisUskeySource,
} from './marvis-uskkey-backends.ts'

export { MARVIS_NATIVE_PLATFORM_REASON } from './marvis-platform.ts'
export type { MarvisUskeyMode, MarvisUskeySource } from './marvis-uskkey-backends.ts'

/**
 * File-based fallback for the external signer URL.
 *
 * Android/DSH-Go cannot always inject environment variables into an already-running engine;
 * a small file under the plugin's data root is the least invasive way to configure the
 * authorized signer there. The environment variable still wins when present.
 */
const MARVIS_USKEY_URL_FILE = join(homedir(), '.dsh', '.xdpool', 'marvis-uskey-url.txt')

function resolvedExternalSignerUrl(): string {
  const fromEnv = marvisExternalSignerUrl()
  if (fromEnv !== '') return fromEnv
  try {
    return readFileSync(MARVIS_USKEY_URL_FILE, 'utf8').trim()
  } catch {
    return ''
  }
}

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

/** 上游 appKey —— 来自 Marvis 客户端 `resources/.env` 的 `MARVIS_QIMEI_APPKEY`。 */
const MARVIS_BEACON_APP_KEY = process.env['MARVIS_QIMEI_APPKEY'] ?? '0WIN06Y06DKV1IUQ'

/** SDK 初始化版本；与当前 Marvis 1.60.3800.x 客户端一致。旧客户端可用 MARVIS_APP_VERSION 覆盖。 */
const MARVIS_BEACON_APP_VERSION = process.env['MARVIS_APP_VERSION'] ?? '1.60.3800.92'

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

/**
 * uskey 生成模式。
 *
 *   - `auto`（默认）：优先原生组件；原生不可用时，若配置了 `MARVIS_USKEY_URL` 则使用
 *     外部签名服务；两者都没有时在发请求前给出明确诊断并中止。**不会**自动启用
 *     未经上游验证的 `local`。
 *   - `native`：只用原生组件；不可用时在发请求前抛错，绝不退回随机票。
 *   - `external`：只用 `MARVIS_USKEY_URL` 指向的外部签名服务（跨平台路径）。
 *   - `local`：显式选择时才使用的实验性本地生成；不加载原生组件。
 *
 * 模式只决定**请求怎么出票**；上游回 4100404 风控时绝不因为模式不同而换一种方式重试。
 */
/** 合法的模式值。 */
export const MARVIS_USKEY_MODES: readonly MarvisUskeyMode[] = ['auto', 'native', 'local', 'external']

/** 任意来源（旧配置 / 请求体 / 环境）→ 四选一；认不出来的一律 `auto`。 */
export function normalizeMarvisUskeyMode(raw: unknown): MarvisUskeyMode {
  return raw === 'native' || raw === 'local' || raw === 'external' || raw === 'auto' ? raw : 'auto'
}

/** 一次出票的结果与来源说明（诊断、日志、错误文案共用）。 */
export interface MarvisUskeyTicket {
  uskey: string
  source: MarvisUskeySource
  /** 原生组件实际加载目录；本地生成时没有。 */
  dir?: string
  /** 为什么用这个来源；本地生成时写明原生为什么不可用。 */
  reason: string
  /** 外部签名服务返回的设备 qimei36（可选）；ext 用它补上 qimei。 */
  qimei36?: string
}

let marvisBeacon: MarvisBeacon | null | undefined
let marvisBeaconError = ''
let marvisNativeDir: { dir: string; missing: readonly string[] } | undefined
/** 这四个文件是从哪儿拷来的；本机自备（或环境变量指向）时为空串。 */
let marvisNativeSource = ''
/** 最近一次自动发现失败的原因（例如验签没过），用于告诉用户为什么没就绪。 */
let marvisNativeProblem = ''
/** 单元测试用：替换 SDK 加载器，避免依赖真实 Windows DLL。 */
let marvisBeaconLoader: (() => MarvisBeacon | null) | undefined

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * `node:child_process` is only needed by the Windows native discovery (registry, signature
 * check). Requiring it lazily keeps the Android/DSH-Go process from loading a desktop-only
 * module at import time — the general protocol code stays platform-neutral.
 */
function childProcessSync(): typeof import('node:child_process') {
  return createRequire(import.meta.url)('node:child_process') as typeof import('node:child_process')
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
  if (marvisBeaconLoader !== undefined) return marvisBeaconLoader()
  /**
   * 平台闸门放在最前面，连缓存判断都在它之后。
   *
   * 这四个文件是 Windows PE 二进制（`.node` + 三个 DLL），非 Windows 平台上既不存在也没有
   * 意义：这里**不**去 existsSync 缓存目录、不 require 原生模块、更不调 init —— 一次都不碰。
   * 这样 Linux / macOS 上失败的原因会直接是「平台不支持」，而不是含糊的「缺少组件」。
   */
  if (!isWindowsPlatform()) {
    marvisBeaconError = MARVIS_NATIVE_PLATFORM_REASON
    marvisBeacon = null
    return null
  }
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

/**
 * 单元测试钩子：注入一个假的 SDK 加载器。
 *
 * 传 `null` 恢复真实实现。真实加载要走 Windows DLL，CI 上不可能有，所以聊天签名、多账号
 * `setCommonParams` 这些分支只能靠它来测。
 */
export function setMarvisBeaconLoaderForTesting(loader: (() => MarvisBeacon | null) | null): void {
  marvisBeaconLoader = loader ?? undefined
  resetMarvisNative()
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
 * `DisplayIcon` → 安装根目录（Windows 路径语义，不依赖当前平台）。
 *
 * 参考实现发现：有的安装项只写 `DisplayIcon` 不写 `InstallLocation`。官方包的图标指向
 * `<安装根>\Application\Uninstall.exe`（取 Application 的上一级）；也有图标直接放在
 * `<安装根>\Marvis.exe` 或 `<安装根>\Application\<版本>\...exe` 的摆法。值可能带引号与
 * `,0` 后缀（`"C:\...\Marvis.exe",0`），先清掉再判断。
 */
export function marvisRootFromIcon(raw: string): string {
  const icon = raw.trim().replace(/,\s*\d+$/u, '').trim().replace(/^"+|"+$/gu, '')
  if (icon === '') return ''
  const dir = win32.dirname(icon)
  if (dir === '.' || dir === '') return ''
  const parent = win32.basename(dir).toLowerCase()
  if (parent === 'application') return win32.dirname(dir)
  if (/^\d+\./u.test(parent) && win32.basename(win32.dirname(dir)).toLowerCase() === 'application') {
    return win32.dirname(win32.dirname(dir))
  }
  return dir
}

/**
 * 从注册表值表里挑出 Marvis 的安装根目录。
 *
 * 四个字段一起看：`DisplayName` 可能是纯中文（「腾讯智能助手」之类）根本不含 `Marvis`，
 * 但 `InstallLocation` / `DisplayIcon` 一定带着真实安装路径，键名里也可能有产品名。
 * 只认 DisplayName 会在中文包上直接漏扫；只认 InstallLocation 会漏掉只写 DisplayIcon 的安装项。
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
    // InstallLocation 优先；没有时退回从 DisplayIcon 反推（见 marvisRootFromIcon）。
    const root = (location !== '' ? location : marvisRootFromIcon(icon)).replace(/[\\/]+$/u, '')
    if (root === '') continue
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
      const output = childProcessSync().execFileSync('reg', ['query', hive, '/s'], {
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
  const roaming = process.env['APPDATA']
  if (roaming !== undefined && roaming !== '') {
    roots.push(join(roaming, 'Tencent', 'Marvis'))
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

/* ── 验签 ── */

/**
 * 签名主体是不是腾讯。
 *
 * 实测这四份二进制的主体是 `CN=Tencent Technology (Shenzhen) Company Limited`；另外接受
 * 中文主体（部分构建用 `CN=深圳市腾讯计算机系统有限公司`）。比较前先把空白压成一个空格，
 * 避免证书串里多一个空格就被判成「不是腾讯」而误拒官方文件。
 */
export function isTencentSigner(subject: string): boolean {
  const normalized = subject
    .replace(/\s+/gu, ' ')
    // `Technology(Shenzhen)` 与 `Technology (Shenzhen)` 都见过，统一成一个空格再比。
    .replace(/(\w)\(/gu, '$1 (')
    .trim()
    .toLowerCase()
  return normalized.includes('cn=tencent technology (shenzhen) company limited')
    || normalized.includes('o=tencent technology (shenzhen) company limited')
    || normalized.includes('cn=深圳市腾讯计算机系统有限公司')
}

/** 一份文件的验签结果。 */
export interface SignatureReport {
  status: string
  subject: string
}

/**
 * 解析 `Get-AuthenticodeSignature` 的 JSON 输出。
 *
 * 纯函数：Linux CI 直接把字符串喂进来断言，不需要真证书。
 */
export function parseSignatureReport(raw: string): Record<string, SignatureReport> {
  const out: Record<string, SignatureReport> = {}
  if (typeof raw !== 'string' || raw.trim() === '') return out
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.trim())
  } catch {
    return out
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue
    const record = row as Record<string, unknown>
    const file = typeof record['file'] === 'string' ? record['file'] : ''
    if (file === '') continue
    out[file] = {
      status: typeof record['status'] === 'string' ? record['status'] : '',
      subject: typeof record['subject'] === 'string' ? record['subject'] : '',
    }
  }
  return out
}

/**
 * 验签结论：四个文件必须全部 `Valid`，且签名主体命中腾讯。
 *
 * 纯函数，与平台无关 —— 单测直接喂字符串。
 */
export function signatureVerdict(
  files: readonly string[],
  report: Record<string, SignatureReport>,
): { ok: boolean; reason: string } {
  for (const file of files) {
    const row = report[file]
    if (row === undefined) return { ok: false, reason: `${file} 没有验签结果` }
    if (row.status !== 'Valid') {
      return { ok: false, reason: `${file} 签名状态为 ${row.status === '' ? '空' : row.status}` }
    }
    if (!isTencentSigner(row.subject)) {
      return { ok: false, reason: `${file} 的签名主体不是腾讯：${row.subject === '' ? '（空）' : row.subject}` }
    }
  }
  return { ok: true, reason: '' }
}

/**
 * 给 Windows PowerShell 5.1 一份干净的模块搜索路径。
 *
 * DSH 常跑在 pwsh 7 下，而验签显式启动的是 `powershell.exe`（5.1）。它会继承调用方的
 * `PSModulePath`，把 pwsh 7 的 `Microsoft.PowerShell.Security` 放到最前面；5.1 加载那份
 * 模块会报「module could not be loaded / TypeData 冲突」，`Get-AuthenticodeSignature`
 * 直接不可用 —— 四个官方文件签名明明有效也会被判成 `Unavailable`，原生组件永远探不到。
 *
 * 删掉该变量即可让 5.1 用回自己的默认模块路径。保留 PATH 等其他变量（powershell.exe 本身
 * 要靠它定位）。
 */
export function windowsPowerShellEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env }
  delete copy['PSModulePath']
  return copy
}

/**
 * 一次性对这四份**源文件**验签（单次 PowerShell 调用）。
 *
 * 只在 Windows、且真的要把文件拷进缓存时执行。任何一份状态不是 `Valid`、或主体不是腾讯，
 * 就整组拒绝 —— 这样即使有人在安装目录里放了同名 DLL，也不会被静默收下。
 *
 * 后路：`MARVIS_SKIP_SIGNATURE_CHECK=1` 跳过验签，仅供用户自证来源可信时使用（例如内网镜像），
 * 默认永远验签。
 */
function verifySourceSignatures(dir: string): { ok: boolean; reason: string } {
  if (!isWindowsPlatform()) return { ok: true, reason: '' }
  if (process.env['MARVIS_SKIP_SIGNATURE_CHECK'] === '1') return { ok: true, reason: '' }
  const env = windowsPowerShellEnv()
  const files = MARVIS_BEACON_FILES.map(name => join(dir, name))
  const quoted = files.map(file => `'${file.replace(/'/gu, "''")}'`).join(',')
  const script = [
    /*
      固定输出为 UTF-8：Windows PowerShell 5.1 默认按控制台代码页编码，中文系统上会把
      路径和主体串解成乱码，导致「文件都对得上但验签结论对不上」的假拒绝。
    */
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$ProgressPreference = "SilentlyContinue"',
    `$rows = foreach ($p in @(${quoted})) {`,
    '  $s = Get-AuthenticodeSignature -LiteralPath $p -ErrorAction SilentlyContinue',
    '  [pscustomobject]@{',
    '    file = $p',
    "    status = if ($s -ne $null) { [string]$s.Status } else { 'Unavailable' }",
    "    subject = if ($s -ne $null -and $s.SignerCertificate -ne $null) { [string]$s.SignerCertificate.Subject } else { '' }",
    '  }',
    '}',
    '$rows | ConvertTo-Json -Compress',
  ].join('\n')
  let raw = ''
  try {
    raw = childProcessSync().execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
    ], { encoding: 'utf8', windowsHide: true, timeout: 30_000, env })
  } catch (error: unknown) {
    return { ok: false, reason: `验签调用失败：${reasonOf(error)}` }
  }
  return signatureVerdict(files, parseSignatureReport(raw))
}

/** 现在能不能用 —— 只看缓存目录，不触发任何扫描。 */
export function marvisNativeStatus(): MarvisNativeStatus {
  const dir = nativeLoadDir()
  if (!isWindowsPlatform()) {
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
    ...(missing.length === 0
      ? {}
      : {
        reason: `缺少设备指纹组件 ${missing.join(' / ')}`
          + (marvisNativeProblem === '' ? '' : `；${marvisNativeProblem}`),
      }),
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
  if (options.force === true) {
    resetMarvisNative()
    marvisNativeProblem = ''
  }
  const dir = nativeLoadDir()
  if (missingIn(dir).length === 0) return marvisNativeStatus()
  let problem = ''
  for (const source of sourceCandidates()) {
    if (source === dir || missingIn(source).length > 0) continue
    /**
     * 先验签再拷贝，每组只做一次。安装目录里可能被别的程序放了同名 DLL，光看文件名和
     * 字节数不够 —— 只有腾讯签名的四件套才收。
     */
    const verdict = verifySourceSignatures(source)
    if (!verdict.ok) {
      problem = `跳过 ${source}：${verdict.reason}`
      continue
    }
    try {
      mkdirSync(dir, { recursive: true })
      for (const name of MARVIS_BEACON_FILES) copyVerified(join(source, name), join(dir, name))
      marvisNativeSource = source
      marvisNativeProblem = ''
      resetMarvisNative()
      return marvisNativeStatus()
    } catch (error: unknown) {
      // 这个来源拷不动（权限 / 占用）就试下一个，但把原因留给状态文案。
      problem = `拷贝 ${source} 失败：${reasonOf(error)}`
    }
  }
  marvisNativeProblem = problem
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

/** 随机占位票的字节长度。 */
const USKEY_BYTES = 376

/**
 * 设备 qimei36；拿不到就是空串，调用方据此决定要不要带这个字段。
 *
 * `local` 模式只用本地来源（环境变量 / 缓存目录里的文本），不加载 SDK；非 Windows 平台
 * 除了环境变量之外不探任何目录 —— 与原生组件的平台闸门保持一致。
 */
function marvisQimei36(identity: MarvisDeviceIdentity, mode: MarvisUskeyMode = 'auto'): string {
  const fromEnv = (process.env['MARVIS_QIMEI36'] ?? '').trim()
  if (fromEnv !== '') return fromEnv
  const normalized = normalizeMarvisUskeyMode(mode)
  // local / external never load the native SDK just to read qimei. External may return its
  // own qimei36 with the ticket, and local has no official signature to bind anyway.
  if (normalized === 'local' || normalized === 'external') return ''
  if (!isWindowsPlatform()) return ''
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

/** 聊天请求必须真签，签不出来时抛这个错 —— 调用方据此在 fetch 之前中止。 */
export class MarvisSignatureError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MarvisSignatureError'
  }
}

/**
 * 按当前账号重设 SDK 的 common 参数。
 *
 * `setCommonParams` 改的是进程级单例，所以**每次出票前**都要重设；它和 `getUskey` 都是同步
 * 调用、中间没有 await，账号池里 A/B 两个号轮换时不会拿 A 的 guid 给 B 出票。
 *
 * `login_type` 用的是 Beacon 自己的枚举（不是 Marvis 线上的 1/2）：magpie-marvis 对 **QQ 与
 * 微信都固定传 `6`**，没有按平台区分的实测映射 —— 所以这里维持同一个默认值，只留
 * `MARVIS_LOGIN_TYPE` 供需要时覆盖。微信的 Beacon 侧取值仍待实测，不做过度承诺。
 */
function applyCommonParams(mod: MarvisBeacon, identity: MarvisDeviceIdentity): void {
  if (typeof mod.setCommonParams !== 'function') return
  try {
    mod.setCommonParams({
      guid: identity.guid,
      login_openid: identity.openid ?? '',
      login_type: process.env['MARVIS_LOGIN_TYPE'] ?? '6',
    })
  } catch (error: unknown) {
    marvisBeaconError = marvisBeaconError || `setCommonParams: ${reasonOf(error)}`
  }
}

/**
 * 纯本地生成的 uskey：376 字节随机数的 base64（504 字符），与上游要求的形状一致。
 *
 * **实验性功能**：不依赖任何原生组件，也不含官方 Beacon/Qimei SDK 的签名。上游收紧校验后
 * 随机票会被 `4100404` 拒绝。只有用户显式选择 `local` 才会走到这里；`auto` / `native`
 * 永远不会自动退到本地生成。
 */
export function localUskey(): string {
  return randomBytes(USKEY_BYTES).toString('base64')
}

/**
 * 显式随机占位票。
 *
 * 只给**确实不需要真指纹**的旧路径用：登录窗口在拿到 openid 之前没有 busInfo，签名也无从谈起。
 * 聊天路径不会无条件调用它 —— 只有显式选择 `local`（实验性）时才用。
 */
export function randomUskeyPlaceholder(): string {
  return localUskey()
}

/**
 * 当前模式下这次出票会选哪个来源；不抛错、不出票，供诊断与错误归因。
 *
 * `local` 连 `loadMarvisBeacon()` 都不调用；非 Windows 上 `auto` / `native` 的探测只走平台闸门，
 * 不碰文件系统。
 */
export function selectMarvisUskeyBackend(mode: MarvisUskeyMode = 'auto'): {
  source: MarvisUskeySource | null
  reason: string
} {
  const normalized = normalizeMarvisUskeyMode(mode)
  const externalUrl = resolvedExternalSignerUrl()
  if (normalized === 'local' || normalized === 'external') {
    return chooseMarvisUskeyBackend({
      mode: normalized,
      nativeAvailable: false,
      nativeReason: '',
      externalUrl,
    })
  }
  const mod = loadMarvisBeacon()
  const nativeAvailable = mod !== null
  const why = nativeAvailable
    ? `原生组件可用（目录 ${nativeDir().dir}）`
    : (marvisBeaconError === '' ? '原生组件未能加载' : marvisBeaconError)
  const choice = chooseMarvisUskeyBackend({
    mode: normalized,
    nativeAvailable,
    nativeReason: why,
    externalUrl,
  })
  if (choice.source === 'native') {
    return { source: 'native', reason: `原生组件可用（目录 ${nativeDir().dir}）` }
  }
  return choice
}

/**
 * 出一张 uskey，并返回来源。
 *
 * 同步入口只覆盖原生与本地两条实现；外部签名服务是异步的，聊天路径用
 * `marvisUskeyTicketAsync`。`auto` / `native` 在原生不可用时直接抛
 * `MarvisSignatureError`；`auto` 不会自动启用实验性的 `local`。原生已经加载但
 * `getUskey` 抛错或返回空票时同样中止，不会悄悄换票。
 */
export function marvisUskeyTicket(
  busInfo: string,
  identity: MarvisDeviceIdentity,
  mode: MarvisUskeyMode = 'auto',
): MarvisUskeyTicket {
  const normalized = normalizeMarvisUskeyMode(mode)
  const choice = selectMarvisUskeyBackend(normalized)
  if (choice.source === 'local') {
    return { uskey: localUskey(), source: 'local', reason: choice.reason }
  }
  if (choice.source === 'external') {
    throw new MarvisSignatureError(
      'external 模式需要异步出票路径；聊天请求会使用 marvisUskeyTicketAsync，'
        + '同步调用不会伪造或复用票据。',
    )
  }
  if (choice.source === null) {
    /**
     * 平台闸门在 `loadMarvisBeacon()` 里：非 Windows 根本不会去探目录、require 或 init。
     * 这里的文案要区分两种「不可用」—— 平台本身不支持，和 Windows 上没装/没缓存组件。
     */
    const detail = !isWindowsPlatform()
      ? `${MARVIS_NATIVE_PLATFORM_REASON}：聊天请求需要 Windows 上安装的 Marvis 客户端提供签名组件，当前平台不会扫描或加载它。`
      : `聊天请求需要官方 Beacon SDK 现签 uskey，但组件不可用：${marvisBeaconError === '' ? '未能加载' : marvisBeaconError}。`
    const guidance = normalized === 'auto'
      ? 'auto 模式不会自动改用未经验证的 local（实验性）；请安装或修复 Marvis 客户端，'
        + '或配置 MARVIS_USKEY_URL 使用外部签名服务，或在账号卡里显式选择 local'
        + '（实验性，可能被上游以 4100404 拒绝）。'
      : normalized === 'external'
        ? '当前为 external 模式，但没有配置 MARVIS_USKEY_URL。'
        : '当前为 native 模式。'
    throw new MarvisSignatureError(`${detail}${guidance}已中止请求，不会用随机票去撞 4100404。`)
  }
  const mod = loadMarvisBeacon()
  if (mod === null || typeof mod.getUskey !== 'function') {
    throw new MarvisSignatureError('Beacon SDK 未导出 getUskey，无法现签 uskey；已中止请求。')
  }
  applyCommonParams(mod, identity)
  let signed = ''
  try {
    signed = String(mod.getUskey(MARVIS_BUS_ID, busInfo) ?? '').trim()
  } catch (error: unknown) {
    throw new MarvisSignatureError(`Beacon getUskey 抛错：${reasonOf(error)}；已中止请求，不会回退随机票。`)
  }
  if (signed === '' || signed === 'null') {
    throw new MarvisSignatureError('Beacon getUskey 返回空票；已中止请求，不会回退随机票。')
  }
  return { uskey: signed, source: 'native', dir: nativeDir().dir, reason: choice.reason }
}

/**
 * 异步出票入口：聊天路径用它，这样外部签名服务（HTTP）与原生/本地两条同步后端共用同一套
 * 选择逻辑与失败语义。
 */
export async function marvisUskeyTicketAsync(
  busInfo: string,
  identity: MarvisDeviceIdentity,
  mode: MarvisUskeyMode = 'auto',
): Promise<MarvisUskeyTicket> {
  const normalized = normalizeMarvisUskeyMode(mode)
  const choice = selectMarvisUskeyBackend(normalized)
  if (choice.source !== 'external') {
    return marvisUskeyTicket(busInfo, identity, normalized)
  }
  const url = resolvedExternalSignerUrl()
  if (url === '') {
    throw new MarvisSignatureError('external 模式没有配置 MARVIS_USKEY_URL；已中止请求。')
  }
  try {
    const ticket = await signWithExternalUskey({
      url,
      busInfo,
      identity: {
        guid: identity.guid,
        ...(identity.openid === undefined ? {} : { openid: identity.openid }),
        ...(identity.loginType === undefined ? {} : { loginType: identity.loginType }),
      },
    })
    return {
      uskey: ticket.uskey,
      source: 'external',
      reason: choice.reason,
      ...(ticket.qimei36 === undefined ? {} : { qimei36: ticket.qimei36 }),
    }
  } catch (error: unknown) {
    throw new MarvisSignatureError(
      `外部签名服务出票失败：${reasonOf(error)}；已中止请求，不会回退随机票。`,
    )
  }
}

/**
 * 聊天用的 uskey 字符串。模式语义见 `MarvisUskeyMode`；需要来源/原因时用
 * `marvisUskeyTicket`。
 */
export function uskeyForChat(
  busInfo: string,
  identity: MarvisDeviceIdentity,
  mode: MarvisUskeyMode = 'auto',
): string {
  return marvisUskeyTicket(busInfo, identity, mode).uskey
}

/** 出票状态：给卡片与诊断接口看，不产生 uskey、不改配置。 */
export interface MarvisUskeyStatus {
  mode: MarvisUskeyMode
  /** 按当前模式这次请求会用的来源；`native` 模式下组件不可用时为 null。 */
  active: MarvisUskeySource | null
  /** 选择依据 / 不可用原因。 */
  reason: string
  /** 原生组件四个文件是否齐全（只看缓存目录，不代表已成功加载）。 */
  nativeReady: boolean
  nativeDir: string
  nativeMissing: readonly string[]
  nativeSource?: string
  nativeProblem?: string
  platform: string
  /** 是否配置了 MARVIS_USKEY_URL（不暴露地址内容）。 */
  externalConfigured: boolean
  /** 本地生成票的字符长度（base64）。 */
  localTicketLength: number
}

/** 当前模式下的出票状态（诊断用）。 */
export function marvisUskeyStatus(mode: MarvisUskeyMode = 'auto'): MarvisUskeyStatus {
  const normalized = normalizeMarvisUskeyMode(mode)
  const choice = selectMarvisUskeyBackend(normalized)
  const native = marvisNativeStatus()
  return {
    mode: normalized,
    active: choice.source,
    reason: choice.reason,
    nativeReady: native.ready,
    nativeDir: native.dir,
    nativeMissing: native.missing,
    ...(native.source === undefined ? {} : { nativeSource: native.source }),
    ...(marvisNativeProblem === '' ? {} : { nativeProblem: marvisNativeProblem }),
    platform: native.platform,
    externalConfigured: resolvedExternalSignerUrl() !== '',
    localTicketLength: Math.ceil(USKEY_BYTES / 3) * 4,
  }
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
    // 参考实现 marvisBusInfo 对 openid 做 encodeURIComponent；openid 通常是纯 hex（结果不变），
    // 但带 `+` / `=` 等字符的账号若不编码，票里的值与 Ual-Access-Openid 头对不上。
    + `&originOpenID=${encodeURIComponent(identity.openid ?? '')}`
}

/** `marvisExt` / `chatHeaders` 的可选行为。 */
export interface MarvisExtOptions {
  /** uskey 生成模式；缺省 auto。登录窗口（不传 ctx）始终走显式随机占位票。 */
  uskeyMode?: MarvisUskeyMode
  /** 本次出票的来源/原因回调，用于日志与错误归因。 */
  onTicket?: (ticket: MarvisUskeyTicket) => void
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
function marvisExtValue(
  account: MarvisDeviceIdentity,
  ctx: MarvisRequestContext | undefined,
  uskey: string,
  qimei: string,
): string {
  const body: Record<string, unknown> = {
    osVersion: process.env['MARVIS_OS_VERSION'] ?? 'Windows-10-10.0.26200',
    guid: account.guid,
    uskey,
    nonce: ctx === undefined ? randomUUID() : ctx.nonce,
    reqScene: Number(process.env['MARVIS_REQ_SCENE'] ?? 0),
    taskType: 'user',
    clientVersion: process.env['MARVIS_CLIENT_VERSION'] ?? '1.60.3800.870',
    clientPlatform: process.env['MARVIS_CLIENT_PLATFORM'] ?? 'Windows',
    clientPlatformVersion:
      process.env['MARVIS_CLIENT_PLATFORM_VERSION'] ?? process.env['MARVIS_APP_VERSION'] ?? '1.60.3800.92',
    isIoa: false,
  }
  return JSON.stringify(qimei === '' ? body : { qimei36: qimei, ...body })
}

export function marvisExt(
  account: MarvisDeviceIdentity,
  ctx?: MarvisRequestContext,
  options: MarvisExtOptions = {},
): string {
  const mode = normalizeMarvisUskeyMode(options.uskeyMode)
  /*
    两条路彻底分开：带 ctx（聊天）按所选模式出票，native 签不出就抛错中止；不带 ctx
    （登录窗口）才用显式随机占位 —— 登录页在拿到 openid 之前根本没有 busInfo 可签。
  */
  let uskey: string
  if (ctx === undefined) {
    uskey = randomUskeyPlaceholder()
  } else {
    const ticket = marvisUskeyTicket(marvisBusInfo(account, ctx), account, mode)
    options.onTicket?.(ticket)
    uskey = ticket.uskey
  }
  return marvisExtValue(account, ctx, uskey, marvisQimei36(account, mode))
}

/** `marvisExt` 的异步版本：外部签名服务走这里。 */
export async function marvisExtAsync(
  account: MarvisDeviceIdentity,
  ctx?: MarvisRequestContext,
  options: MarvisExtOptions = {},
): Promise<string> {
  const mode = normalizeMarvisUskeyMode(options.uskeyMode)
  if (ctx === undefined) {
    return marvisExtValue(account, ctx, randomUskeyPlaceholder(), marvisQimei36(account, mode))
  }
  const ticket = await marvisUskeyTicketAsync(marvisBusInfo(account, ctx), account, mode)
  options.onTicket?.(ticket)
  return marvisExtValue(
    account,
    ctx,
    ticket.uskey,
    ticket.qimei36 ?? marvisQimei36(account, mode),
  )
}

/** The headers a chat request needs. */
export function chatHeaders(
  account: MarvisAccount,
  ctx: MarvisRequestContext,
  options: MarvisExtOptions = {},
): Record<string, string> {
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
    'Marvis-Protocol-Version': '1000',
    'X-Device-GUID': account.guid,
    'Ual-Access-MarvisExt': marvisExt(account, ctx, options),
  }
}

/** The headers a chat request needs when the ticket comes from an async backend. */
export async function chatHeadersAsync(
  account: MarvisAccount,
  ctx: MarvisRequestContext,
  options: MarvisExtOptions = {},
): Promise<Record<string, string>> {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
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
    'Marvis-Protocol-Version': '1000',
    'X-Device-GUID': account.guid,
    'Ual-Access-MarvisExt': await marvisExtAsync(account, ctx, options),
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
