/**
 * LEGACY — Magpie Fusion 本地 8787 桥（旧 2.x/3.0 并行融合入口，非 Magpie Bridge v0.3 契约）。
 *
 * 边界说明（P2 标记，逻辑与既有测试保持不变）：
 * - 本模块服务 `/dsh-xdpool/magpie-fusion/*` 旧融合路由，与新版「只读额度快照 + 一次性配对 +
 *   单向迁出」契约（Bridge v0.3 + 包 A `BridgeQuotaSnapshot` v1）完全独立。
 * - 新代码不得通过本模块调用 `provider.model.test`、`accounts refresh`、`gateway-key` 或旧融合市场动作。
 * - 包的 C 新额度中心与配对不依赖本模块；保留仅供既有 Fusion 页面与旧回归测试兼容。
 *
 * Local Magpie Fusion Bridge.
 *
 * Bridges a locally installed Magpie CLI / Gateway into XD Pool's Local mode under
 * the dedicated `/dsh-xdpool/magpie-fusion/*` namespace so it coexists cleanly with
 * upstream `magpieMode` (`/dsh-xdpool/magpie/*`) without route collisions.
 *
 * Capabilities:
 * - Detect system or plugin-managed Magpie CLI binary and probe local Gateway health.
 * - Read subscription agents, installed plugin catalog, and deduplicate unified accounts
 *   against XD Pool's local WorkBuddy / Marvis / Doubao accounts.
 * - Drive interactive Magpie login sessions (OAuth URL + loopback callback paste,
 *   select/text interactive prompts, terminal fallback, and cancel).
 * - Manage plugin-owned Fusion config, gateway start/sync, plugin enable/disable/install,
 *   and safe local icon serving.
 *
 * @module dsh-xdpool/magpie-fusion
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { pluginDataDir } from './ignored.ts'
import { originTrusted, type TrustedHosts } from './origin-trust.ts'
import { nativeHttpRequest } from './safe-fetch.ts'
import {
  POOL_MAGPIE_FUSION_ACTION_PATH,
  POOL_MAGPIE_FUSION_CONFIG_PATH,
  POOL_MAGPIE_FUSION_ICON_PATH,
  POOL_MAGPIE_FUSION_MARKET_PATH,
  POOL_MAGPIE_FUSION_PLUGIN_ACTION_PATH,
  POOL_MAGPIE_FUSION_STATUS_PATH,
} from './status-paths.ts'

export const MAGPIE_FUSION_DEFAULT_GATEWAY = 'http://127.0.0.1:8787'
export const MAGPIE_FUSION_CONFIG_FILE = 'magpie-fusion.json'

export interface MagpieFusionConfig {
  enabled: boolean
  gatewayUrl: string
  autoStartGateway: boolean
  hiddenAccounts: string[]
}

export interface MagpieFusionLoginMethod {
  index: number
  type: 'oauth' | 'api'
  label: string
}

export interface MagpieFusionPluginEntry {
  id: string
  name: string
  nameZh?: string
  enabled: boolean
  version?: string
  icon?: string
  modelsCount: number
  methods: MagpieFusionLoginMethod[]
}

export interface MagpieFusionSubscriptionAgent {
  id: string
  name: string
  nameZh: string
  icon?: string
}

export interface MagpieFusionUnifiedAccount {
  id: string
  source: 'xdpool' | 'magpie'
  channel: string
  label: string
  status: 'active' | 'disabled' | 'expired' | 'hidden'
  dedupKey: string
  duplicatedInBoth: boolean
}

export interface MagpieFusionInteractivePrompt {
  kind: 'select' | 'input'
  title: string
  optional?: boolean
  options?: readonly { value: string; label: string; hint?: string }[]
}

export interface MagpieFusionActiveLogin {
  id: string
  kind: 'subscription' | 'plugin'
  provider: string
  label: string
  status: 'waiting' | 'done' | 'failed' | 'cancelled'
  startedAt: number
  authUrl?: string
  callbackPort?: number
  prompt?: MagpieFusionInteractivePrompt
  message?: string
}

export interface MagpieFusionStatusDocument {
  ok: true
  installed: boolean
  exePath?: string
  config: MagpieFusionConfig
  gateway: {
    url: string
    online: boolean
    latencyMs?: number
    modelsCount: number
    error?: string
  }
  subscriptionAgents: readonly MagpieFusionSubscriptionAgent[]
  pluginCatalog: readonly MagpieFusionPluginEntry[]
  unifiedAccounts: readonly MagpieFusionUnifiedAccount[]
  activeLogin?: MagpieFusionActiveLogin
  stats: {
    magpieAccounts: number
    xdpoolAccounts: number
    dedupedTotal: number
    overlapCount: number
  }
}

export interface MagpieFusionRouteOptions {
  /** Optional XD Pool local account summary for cross-pool deduplication. */
  xdpoolAccounts?: () => Promise<readonly { id: string; channel: string; label: string; enabled?: boolean }[]>
  /** Called after login/sync mutations so catalog/UI caches can invalidate. */
  onChanged?: () => void
  trustedHosts?: () => TrustedHosts
}

const SUBSCRIPTION_AGENTS: readonly MagpieFusionSubscriptionAgent[] = [
  { id: 'claude', name: 'Claude', nameZh: 'Claude 官方订阅' },
  { id: 'codex', name: 'Codex', nameZh: 'OpenAI Codex 订阅' },
  { id: 'gemini', name: 'Gemini', nameZh: 'Google Gemini CLI' },
  { id: 'copilot', name: 'GitHub Copilot', nameZh: 'GitHub Copilot' },
  { id: 'cursor', name: 'Cursor', nameZh: 'Cursor 订阅' },
]

const ICON_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
}

interface RunningLoginSession {
  state: MagpieFusionActiveLogin
  child?: ChildProcess
}

let currentLogin: RunningLoginSession | undefined

/** Absolute path of the Magpie Fusion settings file inside the XD Pool data dir. */
export function magpieFusionConfigPath(): string {
  return join(pluginDataDir(), MAGPIE_FUSION_CONFIG_FILE)
}

/** Normalize a raw Fusion config object into safe defaults. */
export function normalizeMagpieFusionConfig(raw: unknown): MagpieFusionConfig {
  const rec = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const rawUrl = typeof rec['gatewayUrl'] === 'string' ? rec['gatewayUrl'].trim() : ''
  const gatewayUrl = /^https?:\/\//iu.test(rawUrl) ? rawUrl.replace(/\/+$/u, '') : MAGPIE_FUSION_DEFAULT_GATEWAY
  const hidden = Array.isArray(rec['hiddenAccounts'])
    ? [...new Set(rec['hiddenAccounts'].filter((x): x is string => typeof x === 'string' && x.trim() !== '').map(x => x.trim()))]
    : []
  return {
    enabled: rec['enabled'] !== false,
    gatewayUrl,
    autoStartGateway: rec['autoStartGateway'] === true,
    hiddenAccounts: hidden,
  }
}

/** Read Magpie Fusion config from disk (falling back cleanly to defaults). */
export function readMagpieFusionConfig(): MagpieFusionConfig {
  try {
    const text = readFileSync(magpieFusionConfigPath(), 'utf8')
    return normalizeMagpieFusionConfig(JSON.parse(text))
  } catch {
    return normalizeMagpieFusionConfig({})
  }
}

/** Persist Magpie Fusion config to disk. */
export function writeMagpieFusionConfig(patch: Partial<MagpieFusionConfig>): MagpieFusionConfig {
  const next = normalizeMagpieFusionConfig({ ...readMagpieFusionConfig(), ...patch })
  const target = magpieFusionConfigPath()
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  return next
}

/** Locate the Magpie CLI executable from env, managed runtime dir, or PATH. */
export function findMagpieCli(): string | undefined {
  const fromEnv = (process.env['MAGPIE_CLI_PATH'] ?? '').trim()
  if (fromEnv !== '' && existsSync(fromEnv)) return fromEnv

  const home = homedir()
  const isWin = process.platform === 'win32'
  const binNames = isWin ? ['magpie.exe', 'magpie.cmd', 'magpie'] : ['magpie']
  const candidateDirs = [
    join(pluginDataDir(), 'magpie-runtime'),
    join(home, '.magpie', 'bin'),
    join(home, '.local', 'bin'),
    ...(isWin
      ? [
          join(process.env['LOCALAPPDATA'] ?? join(home, 'AppData', 'Local'), 'Magpie'),
          join(process.env['LOCALAPPDATA'] ?? join(home, 'AppData', 'Local'), 'Programs', 'Magpie'),
          join(process.env['APPDATA'] ?? join(home, 'AppData', 'Roaming'), 'npm'),
        ]
      : ['/usr/local/bin', '/opt/homebrew/bin']),
  ]
  for (const dir of candidateDirs) {
    for (const name of binNames) {
      const full = join(dir, name)
      if (existsSync(full)) return full
    }
  }
  const pathEnv = process.env['PATH'] ?? ''
  const sep = isWin ? ';' : ':'
  for (const dir of pathEnv.split(sep)) {
    const trimmed = dir.trim()
    if (trimmed === '') continue
    for (const name of binNames) {
      const full = join(trimmed, name)
      if (existsSync(full)) return full
    }
  }
  return undefined
}

function execMagpie(exe: string, args: readonly string[], timeoutMs = 15_000): Promise<{ ok: boolean; stdout: string; stderr: string; code: number }> {
  return new Promise(resolvePromise => {
    const child = execFile(exe, [...args], { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err && typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : (err ? 1 : 0)
      resolvePromise({
        ok: err === null,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        code,
      })
    })
    child.on('error', () => {})
  })
}

/** Extract an HTTP/HTTPS OAuth authorization URL from Magpie CLI output. */
export function extractMagpieAuthUrl(output: string): { authUrl?: string; callbackPort?: number } {
  const urls = output.match(/https?:\/\/[^\s"'<>]+/gu) ?? []
  const authUrl = urls.find(u => !/^https?:\/\/(127\.0\.0\.1|localhost)/iu.test(u))
  const cbMatch = /https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)/iu.exec(output)
  const port = cbMatch?.[1] !== undefined ? Number(cbMatch[1]) : undefined
  return {
    ...(authUrl === undefined ? {} : { authUrl }),
    ...(port !== undefined && Number.isFinite(port) && port > 0 ? { callbackPort: port } : {}),
  }
}

/** Probe a local Magpie Gateway `/v1/models` endpoint safely. */
async function probeMagpieGateway(gatewayUrl: string): Promise<MagpieFusionStatusDocument['gateway']> {
  const started = Date.now()
  try {
    const res = await nativeHttpRequest(`${gatewayUrl}/v1/models`, { timeoutMs: 3_000 })
    const latencyMs = Math.max(1, Date.now() - started)
    if (!res.ok) {
      return { url: gatewayUrl, online: false, latencyMs, modelsCount: 0, error: `HTTP ${String(res.status)}` }
    }
    let modelsCount = 0
    try {
      const parsed = JSON.parse(res.text) as { data?: unknown }
      if (Array.isArray(parsed.data)) modelsCount = parsed.data.length
    } catch {
      // Gateway reachable even if response shape differs.
    }
    return { url: gatewayUrl, online: true, latencyMs, modelsCount }
  } catch (error: unknown) {
    return {
      url: gatewayUrl,
      online: false,
      modelsCount: 0,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function readMagpieLocalPlugins(): MagpieFusionPluginEntry[] {
  const pluginsDir = join(homedir(), '.magpie', 'plugins')
  if (!existsSync(pluginsDir)) return []
  const out: MagpieFusionPluginEntry[] = []
  try {
    for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const pkgPath = join(pluginsDir, entry.name, 'package.json')
      if (!existsSync(pkgPath)) continue
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>
        const id = typeof pkg['name'] === 'string' && pkg['name'].trim() !== '' ? pkg['name'].trim() : entry.name
        const displayName = typeof pkg['displayName'] === 'string' && pkg['displayName'].trim() !== ''
          ? pkg['displayName'].trim()
          : id.replace(/^magpie-plugin-/iu, '')
        const version = typeof pkg['version'] === 'string' ? pkg['version'] : undefined
        out.push({
          id,
          name: displayName,
          nameZh: displayName,
          enabled: true,
          ...(version === undefined ? {} : { version }),
          modelsCount: 0,
          methods: [{ index: 0, type: 'oauth', label: '浏览器授权登录' }],
        })
      } catch {
        // Ignore malformed plugin manifest.
      }
    }
  } catch {
    // Ignore unreadable plugins directory.
  }
  return out
}

/** Build a stable deduplication key across XD Pool and Magpie accounts. */
export function magpieDedupKey(channel: string, label: string): string {
  const c = channel.trim().toLowerCase().replace(/^magpie-/u, '')
  const l = label.trim().toLowerCase().replace(/\s+/gu, '')
  return `${c}:${l}`
}

/** Merge XD Pool and Magpie accounts with cross-source duplicate detection. */
export function buildUnifiedAccounts(
  xdpool: readonly { id: string; channel: string; label: string; enabled?: boolean }[],
  magpie: readonly { id: string; channel: string; label: string; enabled?: boolean }[],
  hiddenAccounts: readonly string[],
): {
  unifiedAccounts: MagpieFusionUnifiedAccount[]
  stats: MagpieFusionStatusDocument['stats']
} {
  const hiddenSet = new Set(hiddenAccounts)
  const xdKeys = new Set(xdpool.map(a => magpieDedupKey(a.channel, a.label)))
  const mpKeys = new Set(magpie.map(a => magpieDedupKey(a.channel, a.label)))
  const unified: MagpieFusionUnifiedAccount[] = []
  const seenKeys = new Set<string>()
  let overlapCount = 0

  for (const a of xdpool) {
    const key = magpieDedupKey(a.channel, a.label)
    const dup = mpKeys.has(key)
    if (dup) overlapCount += 1
    seenKeys.add(key)
    unified.push({
      id: a.id,
      source: 'xdpool',
      channel: a.channel,
      label: a.label,
      status: hiddenSet.has(a.id) ? 'hidden' : a.enabled === false ? 'disabled' : 'active',
      dedupKey: key,
      duplicatedInBoth: dup,
    })
  }
  for (const a of magpie) {
    const key = magpieDedupKey(a.channel, a.label)
    const dup = xdKeys.has(key)
    seenKeys.add(key)
    unified.push({
      id: a.id,
      source: 'magpie',
      channel: a.channel,
      label: a.label,
      status: hiddenSet.has(a.id) ? 'hidden' : a.enabled === false ? 'disabled' : 'active',
      dedupKey: key,
      duplicatedInBoth: dup,
    })
  }
  return {
    unifiedAccounts: unified,
    stats: {
      magpieAccounts: magpie.length,
      xdpoolAccounts: xdpool.length,
      dedupedTotal: seenKeys.size,
      overlapCount,
    },
  }
}

function cancelActiveLogin(): void {
  if (currentLogin === undefined) return
  try {
    currentLogin.child?.kill()
  } catch {}
  currentLogin.state = { ...currentLogin.state, status: 'cancelled', message: '已取消登录' }
  currentLogin = undefined
}

function startInteractiveLogin(
  exe: string,
  kind: 'subscription' | 'plugin',
  provider: string,
  label: string,
  methodIndex?: number,
  onChanged?: () => void,
): MagpieFusionActiveLogin {
  cancelActiveLogin()
  const args = kind === 'subscription'
    ? ['login', provider]
    : ['plugin', 'login', provider, ...(typeof methodIndex === 'number' && methodIndex >= 0 ? ['--method', String(methodIndex)] : [])]
  const id = `mp-login-${Date.now().toString(36)}`
  const state: MagpieFusionActiveLogin = {
    id,
    kind,
    provider,
    label,
    status: 'waiting',
    startedAt: Date.now(),
  }
  const child = spawn(exe, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const session: RunningLoginSession = { state, child }
  currentLogin = session

  let output = ''
  const ingest = (chunk: Buffer | string): void => {
    output += String(chunk)
    const { authUrl, callbackPort } = extractMagpieAuthUrl(output)
    if (authUrl !== undefined && session.state.authUrl === undefined) {
      session.state = {
        ...session.state,
        authUrl,
        ...(callbackPort === undefined ? {} : { callbackPort }),
      }
    } else if (callbackPort !== undefined && session.state.callbackPort === undefined) {
      session.state = { ...session.state, callbackPort }
    }
  }
  child.stdout?.on('data', ingest)
  child.stderr?.on('data', ingest)
  child.on('error', err => {
    if (currentLogin === session) {
      session.state = { ...session.state, status: 'failed', message: err.message }
    }
  })
  child.on('exit', code => {
    if (currentLogin === session && session.state.status === 'waiting') {
      if (code === 0) {
        session.state = { ...session.state, status: 'done', message: `${label} 登录完成` }
        onChanged?.()
      } else {
        session.state = { ...session.state, status: 'failed', message: `Magpie 登录退出（code=${String(code ?? -1)}）` }
      }
    }
  })
  return session.state
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  if (chunks.length === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Mount the local Magpie Fusion routes under `/dsh-xdpool/magpie-fusion/*`. */
export function registerMagpieFusionRoutes(ctx: Context, deps: MagpieFusionRouteOptions = {}): void {
  ctx.effect(() => {
    const trust = (req: IncomingMessage): boolean => originTrusted(req, deps.trustedHosts?.() ?? [])

    const buildStatus = async (): Promise<MagpieFusionStatusDocument> => {
      const config = readMagpieFusionConfig()
      const exe = findMagpieCli()
      const [gateway, xdpoolList] = await Promise.all([
        probeMagpieGateway(config.gatewayUrl),
        deps.xdpoolAccounts?.().catch(() => []) ?? Promise.resolve([]),
      ])
      const pluginCatalog = readMagpieLocalPlugins()
      const { unifiedAccounts, stats } = buildUnifiedAccounts(xdpoolList, [], config.hiddenAccounts)
      return {
        ok: true,
        installed: exe !== undefined,
        ...(exe === undefined ? {} : { exePath: exe }),
        config,
        gateway,
        subscriptionAgents: SUBSCRIPTION_AGENTS,
        pluginCatalog,
        unifiedAccounts,
        ...(currentLogin !== undefined && currentLogin.state.status === 'waiting'
          ? { activeLogin: currentLogin.state }
          : {}),
        stats,
      }
    }

    const disposeStatus = ctx.webServer.register({
      kind: 'exact',
      path: POOL_MAGPIE_FUSION_STATUS_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
        if (!trust(req)) return json(res, 403, { error: 'origin-not-trusted' })
        try {
          return json(res, 200, await buildStatus())
        } catch (error: unknown) {
          return json(res, 500, { ok: false, error: messageOf(error) })
        }
      },
    })

    const disposeConfig = ctx.webServer.register({
      kind: 'exact',
      path: POOL_MAGPIE_FUSION_CONFIG_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!trust(req)) return json(res, 403, { error: 'origin-not-trusted' })
        try {
          if (req.method === 'GET') {
            return json(res, 200, { ok: true, config: readMagpieFusionConfig() })
          }
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          const body = await readBody(req)
          const patch: Partial<MagpieFusionConfig> = {}
          if (typeof body['enabled'] === 'boolean') patch.enabled = body['enabled']
          if (typeof body['gatewayUrl'] === 'string') patch.gatewayUrl = body['gatewayUrl']
          if (typeof body['autoStartGateway'] === 'boolean') patch.autoStartGateway = body['autoStartGateway']
          if (Array.isArray(body['hiddenAccounts'])) {
            patch.hiddenAccounts = body['hiddenAccounts'].filter((x): x is string => typeof x === 'string')
          }
          const next = writeMagpieFusionConfig(patch)
          return json(res, 200, { ok: true, config: next })
        } catch (error: unknown) {
          return json(res, 500, { ok: false, error: messageOf(error) })
        }
      },
    })

    const disposeAction = ctx.webServer.register({
      kind: 'exact',
      path: POOL_MAGPIE_FUSION_ACTION_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!trust(req)) return json(res, 403, { error: 'origin-not-trusted' })
        try {
          const body = await readBody(req)
          const action = typeof body['action'] === 'string' ? body['action'] : ''
          const config = readMagpieFusionConfig()

          if (action === 'refresh' || action === 'reconcile' || action === 'sync') {
            deps.onChanged?.()
            return json(res, 200, { ok: true, message: '已同步 Magpie 融合状态', status: await buildStatus() })
          }
          if (action === 'hide-account' || action === 'restore-account') {
            const accountId = typeof body['accountId'] === 'string' ? body['accountId'].trim() : ''
            if (accountId === '') return json(res, 400, { ok: false, error: 'missing accountId' })
            const set = new Set(config.hiddenAccounts)
            if (action === 'hide-account') set.add(accountId)
            else set.delete(accountId)
            writeMagpieFusionConfig({ hiddenAccounts: [...set] })
            deps.onChanged?.()
            return json(res, 200, { ok: true, status: await buildStatus() })
          }
          if (action === 'cancel-login') {
            cancelActiveLogin()
            return json(res, 200, { ok: true, message: '已取消当前 Magpie 登录', status: await buildStatus() })
          }
          if (action === 'submit-login-callback') {
            const callbackUrl = typeof body['callbackUrl'] === 'string' ? body['callbackUrl'].trim() : ''
            if (!/^https?:\/\/(127\.0\.0\.1|localhost):\d+\//iu.test(callbackUrl)) {
              return json(res, 400, { ok: false, error: '回调链接必须是本地 127.0.0.1 / localhost OAuth 地址' })
            }
            const r = await nativeHttpRequest(callbackUrl, { timeoutMs: 10_000 })
            deps.onChanged?.()
            return json(res, 200, {
              ok: r.ok,
              message: r.ok ? '回调已提交，正在完成接入' : `回调返回 HTTP ${String(r.status)}`,
              status: await buildStatus(),
            })
          }
          if (action === 'submit-login-input') {
            const input = typeof body['value'] === 'string' ? body['value'] : ''
            if (currentLogin?.child?.stdin?.writable) {
              currentLogin.child.stdin.write(`${input}\n`)
              return json(res, 200, { ok: true, message: '已提交输入', status: await buildStatus() })
            }
            return json(res, 200, { ok: false, error: '当前没有等待输入的 Magpie 登录会话' })
          }

          const exe = findMagpieCli()
          if (exe === undefined) {
            return json(res, 200, {
              ok: false,
              error: '本机未检测到 Magpie CLI，请先安装 Magpie 或设置环境变量 MAGPIE_CLI_PATH。',
              status: await buildStatus(),
            })
          }

          if (action === 'start-gateway') {
            const child = spawn(exe, ['gateway', 'start'], { detached: true, stdio: 'ignore', windowsHide: true })
            child.on('error', () => {})
            child.unref()
            await new Promise(r => setTimeout(r, 800))
            return json(res, 200, { ok: true, message: '已请求启动 Magpie 网关', status: await buildStatus() })
          }
          if (action === 'login-subscription' || action === 'login-plugin') {
            const provider = typeof body['provider'] === 'string' ? body['provider'].trim() : ''
            if (provider === '') return json(res, 400, { ok: false, error: 'missing provider' })
            const label = typeof body['label'] === 'string' && body['label'].trim() !== '' ? body['label'].trim() : provider
            const methodIndex = typeof body['methodIndex'] === 'number' ? body['methodIndex'] : undefined
            const session = startInteractiveLogin(
              exe,
              action === 'login-subscription' ? 'subscription' : 'plugin',
              provider,
              label,
              methodIndex,
              deps.onChanged,
            )
            return json(res, 200, { ok: true, session, status: await buildStatus() })
          }

          return json(res, 400, { ok: false, error: `unsupported action: ${action}` })
        } catch (error: unknown) {
          return json(res, 500, { ok: false, error: messageOf(error) })
        }
      },
    })

    const disposeMarket = ctx.webServer.register({
      kind: 'exact',
      path: POOL_MAGPIE_FUSION_MARKET_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
        if (!trust(req)) return json(res, 403, { error: 'origin-not-trusted' })
        return json(res, 200, { ok: true, installed: readMagpieLocalPlugins() })
      },
    })

    const disposePluginAction = ctx.webServer.register({
      kind: 'exact',
      path: POOL_MAGPIE_FUSION_PLUGIN_ACTION_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!trust(req)) return json(res, 403, { error: 'origin-not-trusted' })
        try {
          const exe = findMagpieCli()
          if (exe === undefined) return json(res, 200, { ok: false, error: '本机未检测到 Magpie CLI' })
          const body = await readBody(req)
          const action = typeof body['action'] === 'string' ? body['action'] : ''
          const target = typeof body['target'] === 'string' ? body['target'].trim() : ''
          if (!['install', 'remove', 'enable', 'disable'].includes(action) || target === '') {
            return json(res, 400, { ok: false, error: 'invalid plugin action or target' })
          }
          const result = await execMagpie(exe, ['plugin', action, target], action === 'install' ? 120_000 : 45_000)
          if (result.ok) deps.onChanged?.()
          return json(res, 200, {
            ok: result.ok,
            message: result.ok ? `已执行 ${action} ${target}` : (result.stderr.trim() || result.stdout.trim() || `exit ${String(result.code)}`),
            status: await buildStatus(),
          })
        } catch (error: unknown) {
          return json(res, 500, { ok: false, error: messageOf(error) })
        }
      },
    })

    const disposeIcon = ctx.webServer.register({
      kind: 'exact',
      path: POOL_MAGPIE_FUSION_ICON_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
        if (!trust(req)) return json(res, 403, { error: 'origin-not-trusted' })
        try {
          const parsed = new URL(req.url ?? '', 'http://127.0.0.1')
          const fileParam = basename(parsed.searchParams.get('file') ?? '')
          if (fileParam === '' || fileParam.includes('..')) return json(res, 400, { error: 'invalid icon name' })
          const iconDir = resolve(join(pluginDataDir(), 'magpie-icons'))
          const target = resolve(join(iconDir, fileParam))
          if (!target.startsWith(iconDir) || !existsSync(target) || !statSync(target).isFile()) {
            return json(res, 404, { error: 'icon not found' })
          }
          const mime = ICON_MIME[extname(target).toLowerCase()] ?? 'application/octet-stream'
          res.writeHead(200, { 'content-type': mime, 'cache-control': 'private, max-age=3600' })
          res.end(readFileSync(target))
        } catch (error: unknown) {
          return json(res, 500, { error: messageOf(error) })
        }
      },
    })

    return () => {
      cancelActiveLogin()
      disposeIcon()
      disposePluginAction()
      disposeMarket()
      disposeAction()
      disposeConfig()
      disposeStatus()
    }
  })
}
