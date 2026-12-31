/**
 * Self-update installer with channel switching (`stable` ↔ `dev`) and safe staging.
 *
 * WHAT CHANGED FROM THE BROKEN FLOW
 *
 * The old updater only checked npm `latest` by semver. `main` and `dev` both carry
 * version `3.9.0` while `origin/dev` is many commits ahead, so semver said "current"
 * forever, `updateToLatest` returned ok without doing anything, and `installVersion`
 * overwrote GitHub-source specs with an npm version number. Its pnpm call had no
 * timeout, missed pnpm 11 flags, only checked 2 gzip magic bytes, and rolled back
 * `package.json` without rolling back `pnpm-lock.yaml` — leaving a half-synced profile.
 *
 * Now:
 * - `stable` resolves the official npm `latest` release (`spec = version`), and
 *   `dev` resolves the GitHub `dev` branch HEAD SHA via Atom feed and downloads the
 *   immutable codeload tarball of that exact commit. The profile spec is pinned to
 *   `github:XDTrees/dsh-xdpool#<full-sha>` so pnpm cannot reuse a stale `#dev` lockfile
 *   resolution. Both tarballs ship prebuilt `lib/` committed to git — no `pnpm build`.
 * - Tarballs are verified by full gzip decompression (CRC check) AND ustar/PAX tar
 *   structure walk: `package.json` must be `dsh-xdpool` with matching version and
 *   `lib/index.js` + `lib/client.js` must exist and be non-empty. Path traversal is
 *   rejected and unpack size is bounded.
 * - Download/verify/unpack happen in a unique `mkdtemp` staging directory. After
 *   backup we atomically update profile `package.json`, run hardened `pnpm install`
 *   (180s timeout + Windows process-tree kill + bounded output + pnpm 11 flags), then
 *   verify `<profile>/node_modules/dsh-xdpool` actually contains the new version and
 *   `lib/`. On any failure BOTH `package.json` and `pnpm-lock.yaml` are restored.
 * - Never runs `git reset --hard`, never touches `.xdpool` credentials/data except
 *   its own pre-update backups and `update-*.json` state files, and refuses to
 *   overwrite local `link:` / `file:` development specs.
 *
 * @module dsh-xdpool/update-install
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import {
  checkForUpdate,
  getResolvedTarget,
  type ChannelTarget,
  type UpdateChannel,
  type UpdateStatus,
} from './update-check.ts'
import { backupBeforeUpdate, DEPENDENCY_BLOCKS, preUpdateRoot, pruneOldBackups } from './pre-update-backup.ts'
import { getUpdateChannel, readUpdateState, writeUpdateState } from './update-store.ts'
import { POOL_VERSION } from './version.ts'

/** The package this plugin publishes under. */
const PACKAGE = 'dsh-xdpool'
const MAX_DOWNLOAD_BYTES = 120 * 1024 * 1024
const MAX_UNPACKED_BYTES = 400 * 1024 * 1024
const MAX_ENTRY_BYTES = 100 * 1024 * 1024
const MAX_TAR_ENTRIES = 30_000
const DEFAULT_SYNC_TIMEOUT_MS = 180_000

/** The profile directory whose `package.json` names this plugin. */
function profileDirFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const candidates = [
    env['DSH_PROFILE_DIR'],
    env['DSH_HOME'] === undefined ? undefined : join(env['DSH_HOME'], 'profiles', 'desktop'),
    join(homedir(), '.dsh', 'profiles', 'desktop'),
  ]
  for (const candidate of candidates) {
    if (candidate === undefined || candidate.trim() === '') continue
    if (existsSync(join(candidate, 'package.json'))) return candidate
  }
  return undefined
}

export function profileDir(): string | undefined {
  return profileDirFromEnv(process.env)
}

type SyncImplementation = (profile: string, timeoutMs?: number) => Promise<{ ok: boolean; detail: string }>
let syncImplementation: SyncImplementation = syncWithPnpm

/** Test seam retained for backwards compatibility; options.syncImpl is preferred per call. */
export function setSyncImplementationForTest(fn: SyncImplementation): void {
  syncImplementation = fn
}

function scrubUrlCredentials(text: string): string {
  return text.replace(/https?:\/\/[^\s/:@]+:[^\s@]+@/gu, 'https://[redacted]@')
}

/**
 * Hardened pnpm sync: pnpm 11 release-age/purge flags, finite timeout, bounded
 * output tail, settle-once guard and Windows process-tree termination on timeout.
 */
async function syncWithPnpm(profile: string, timeoutMs: number = DEFAULT_SYNC_TIMEOUT_MS): Promise<{ ok: boolean; detail: string }> {
  return await new Promise<{ ok: boolean; detail: string }>((resolve) => {
    const command = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
    let child: ChildProcess
    try {
      child = spawn(command, [
        'install',
        '--config.auto-install-peers=false',
        '--ignore-scripts',
        '--config.minimumReleaseAge=0',
        '--config.confirmModulesPurge=false',
        '--no-frozen-lockfile',
      ], {
        cwd: profile,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: process.platform === 'win32',
        windowsHide: true,
      })
    } catch (error: unknown) {
      resolve({ ok: false, detail: `启动 pnpm 异常：${error instanceof Error ? error.message : String(error)}` })
      return
    }
    let settled = false
    let output = ''
    const finish = (result: { ok: boolean; detail: string }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const killTree = (): void => {
      try {
        if (process.platform === 'win32' && child.pid !== undefined) {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
        } else {
          child.kill('SIGKILL')
        }
      } catch { /* best effort kill */ }
    }
    const timer = setTimeout(() => {
      killTree()
      finish({ ok: false, detail: `pnpm install 超时（超过 ${String(Math.round(timeoutMs / 1000))}s 未完成，已终止安装进程）` })
    }, timeoutMs)
    const append = (chunk: Buffer): void => {
      output = (output + chunk.toString('utf8')).slice(-32_000)
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.on('error', (error: Error) => {
      finish({ ok: false, detail: `无法运行 pnpm（请确认 pnpm 已安装并在 PATH 中）：${error.message}` })
    })
    child.on('close', (code: number | null) => {
      const tail = scrubUrlCredentials(output).slice(-400).trim()
      if (code === 0) finish({ ok: true, detail: 'pnpm install ok（lockfile 与 node_modules 已同步）' })
      else finish({ ok: false, detail: `pnpm 退出码 ${String(code)}${tail === '' ? '' : `：${tail}`}` })
    })
  })
}

/** 一步的执行结果；id 和前端 UpdatePanel 的步骤一一对应。 */
export interface InstallStep {
  id: 'download' | 'verify' | 'backup' | 'write' | 'sync'
  ok: boolean
  detail?: string
}

/** What an install attempt produced. */
export interface InstallResult {
  ok: boolean
  version?: string
  path?: string
  restartRequired: boolean
  error?: string
  backupPath?: string
  previousVersion?: string
  steps?: InstallStep[]
  channel?: UpdateChannel
  sha?: string
  /** True when already on the target build and nothing was changed. */
  alreadyUpToDate?: boolean
}

/** 把下载 / 读写文件时的错误翻成一句中文（前端直接展示）。 */
export function chineseFailure(prefix: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const name = error instanceof Error ? error.name : ''
  const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined
  const code = (error as { code?: unknown } | null)?.code ?? (cause as { code?: unknown } | null | undefined)?.code
  const codeText = typeof code === 'string' ? code : ''
  if (name === 'TimeoutError' || name === 'AbortError' || /timeout|timed out|aborted/iu.test(message)) {
    return `${prefix}：连接超时，请检查网络后重试`
  }
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|fetch failed|network/iu.test(`${codeText} ${message}`)) {
    return `${prefix}：连不上更新服务器（离线或代理未放行 npm / GitHub）`
  }
  if (codeText === 'EPERM' || codeText === 'EACCES' || codeText === 'EBUSY') {
    return `${prefix}：没有权限或文件被占用（可能被杀毒软件或运行中的宿主锁定，错误码 ${codeText}）`
  }
  if (codeText === 'ENOSPC') return `${prefix}：磁盘空间不足`
  if (error instanceof SyntaxError) return `${prefix}：文件不是合法的 JSON`
  if (/[一-鿿]/u.test(message)) return `${prefix}：${message}`
  return `${prefix}（${message}）`
}

/** 只读地读 profile 的 package.json；读不了时返回中文原因。 */
function readProfilePackage(pkgPath: string): { pkg: Record<string, unknown> } | { error: string } {
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: `${pkgPath} 不是一个 JSON 对象，已取消更新` }
    }
    return { pkg: parsed as Record<string, unknown> }
  } catch (error: unknown) {
    return { error: chineseFailure('读取 profile 的 package.json 失败，已取消更新', error) }
  }
}

export interface LocalUpdateContext {
  channel: UpdateChannel
  currentSpec?: string
  installedSha?: string
  previousChannel?: UpdateChannel
}

/** Gather local profile spec + last-installed state for channel-aware update checks. */
export function buildLocalUpdateContext(env: NodeJS.ProcessEnv = process.env, profileOverride?: string): LocalUpdateContext {
  const channel = getUpdateChannel(env)
  const state = readUpdateState(env)
  const profile = profileOverride ?? profileDirFromEnv(env)
  let currentSpec: string | undefined
  if (profile !== undefined) {
    const read = readProfilePackage(join(profile, 'package.json'))
    if ('pkg' in read) {
      for (const block of DEPENDENCY_BLOCKS) {
        const deps = read.pkg[block]
        if (deps !== null && typeof deps === 'object' && !Array.isArray(deps)) {
          const spec = (deps as Record<string, unknown>)[PACKAGE]
          if (typeof spec === 'string') currentSpec = spec
        }
      }
    }
  }
  return {
    channel,
    ...(currentSpec === undefined ? {} : { currentSpec }),
    ...(state?.sha === undefined ? {} : { installedSha: state.sha }),
    ...(state === undefined ? {} : { previousChannel: state.channel }),
  }
}

/** Local-context-aware check used by the HTTP route. */
export async function checkLocalUpdate(options: {
  force?: boolean
  fetchImpl?: typeof fetch
  env?: NodeJS.ProcessEnv
  profileDir?: string
  timeoutMs?: number
} = {}): Promise<UpdateStatus> {
  const env = options.env ?? process.env
  const ctx = buildLocalUpdateContext(env, options.profileDir)
  return await checkForUpdate({
    force: options.force === true,
    channel: ctx.channel,
    ...(ctx.currentSpec === undefined ? {} : { currentSpec: ctx.currentSpec }),
    ...(ctx.installedSha === undefined ? {} : { installedSha: ctx.installedSha }),
    ...(ctx.previousChannel === undefined ? {} : { previousChannel: ctx.previousChannel }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  })
}

function isLocalDevSpec(spec: string): boolean {
  const s = spec.trim().toLowerCase()
  return s.startsWith('link:') || s.startsWith('file:') || s.startsWith('portal:')
}

function parseOctalSize(header: Buffer): number {
  const text = header.subarray(124, 136).toString('ascii').replace(/[\0\s]/gu, '')
  const n = Number.parseInt(text === '' ? '0' : text, 8)
  return Number.isFinite(n) && n >= 0 ? n : -1
}

function headerString(header: Buffer, start: number, end: number): string {
  const buf = header.subarray(start, end)
  const nul = buf.indexOf(0)
  return (nul === -1 ? buf : buf.subarray(0, nul)).toString('utf8').trim()
}

function parsePaxPath(data: Buffer): string | undefined {
  const text = data.toString('utf8')
  let i = 0
  let found: string | undefined
  while (i < text.length) {
    const space = text.indexOf(' ', i)
    if (space <= i) break
    const len = Number.parseInt(text.slice(i, space), 10)
    if (!Number.isFinite(len) || len <= 0 || i + len > text.length + 1) break
    const record = text.slice(space + 1, i + len)
    if (record.startsWith('path=')) found = record.slice(5).replace(/\n$/u, '')
    i += len
  }
  return found
}

function shouldExtract(rel: string): boolean {
  if (rel === 'package.json' || rel === 'cordis.patch.yml') return true
  if (rel.startsWith('lib/') && !rel.endsWith('.map') && rel.length > 4) return true
  if (rel.startsWith('vendor/channel-pack/') && !rel.includes('/src/')) return true
  return false
}

function safeRelativeInsidePackage(rawName: string): string | undefined {
  const normalized = rawName.replace(/\\/gu, '/')
  const slash = normalized.indexOf('/')
  if (slash <= 0) return undefined
  const rel = normalized.slice(slash + 1)
  if (rel === '' || rel.startsWith('/') || rel.includes('\0')) return undefined
  const parts = rel.split('/')
  if (parts.some(part => part === '..' || part === '')) return undefined
  if (/^[A-Za-z]:/u.test(rel)) return undefined
  return rel
}

/**
 * Full gzip + tar verification and bounded extraction of runtime files into a
 * fresh staging dir. Proves the archive carries committed prebuilt `lib/` output
 * so the terminal user never needs to run `pnpm build`.
 */
function verifyAndExtractTarball(tarballPath: string, unpackedDir: string, target: ChannelTarget): void {
  const compressed = readFileSync(tarballPath)
  let raw: Buffer
  try {
    raw = gunzipSync(compressed, { maxOutputLength: MAX_UNPACKED_BYTES })
  } catch {
    throw new Error('压缩包损坏或解压超限（gzip 校验未通过）')
  }

  let offset = 0
  let entries = 0
  let extractedBytes = 0
  let pendingName: string | undefined
  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const size = parseOctalSize(header)
    if (size < 0 || size > MAX_ENTRY_BYTES) throw new Error('压缩包内存在非法或超大的文件条目')
    const type = String.fromCharCode(header[156] === 0 ? 48 : header[156]!)
    const dataStart = offset + 512
    const dataEnd = dataStart + size
    if (dataEnd > raw.length) throw new Error('压缩包条目超出文件末尾（归档被截断）')
    entries += 1
    if (entries > MAX_TAR_ENTRIES) throw new Error('压缩包内文件条目过多')

    if (type === 'L') {
      pendingName = raw.subarray(dataStart, dataEnd).toString('utf8').replace(/\0+$/u, '')
    } else if (type === 'x') {
      pendingName = parsePaxPath(raw.subarray(dataStart, dataEnd)) ?? pendingName
    } else if (type === 'g') {
      // Global PAX header: metadata only, does not consume pending local name.
    } else if (type === '0' || type === '\0' || type === '') {
      const fullName = pendingName ?? `${headerString(header, 345, 500)}${headerString(header, 345, 500) !== '' ? '/' : ''}${headerString(header, 0, 100)}`
      pendingName = undefined
      const rel = safeRelativeInsidePackage(fullName)
      if (rel !== undefined && shouldExtract(rel)) {
        extractedBytes += size
        if (extractedBytes > MAX_UNPACKED_BYTES) throw new Error('解压后的运行时文件超出大小上限')
        const dest = join(unpackedDir, ...rel.split('/'))
        mkdirSync(dirname(dest), { recursive: true })
        writeFileSync(dest, raw.subarray(dataStart, dataEnd), { mode: 0o600 })
      }
    } else {
      pendingName = undefined
    }
    offset = dataStart + Math.ceil(size / 512) * 512
  }

  const pkgFile = join(unpackedDir, 'package.json')
  if (!existsSync(pkgFile)) throw new Error('压缩包内没有 dsh-xdpool 的 package.json（归档内容不完整）')
  let manifest: Record<string, unknown>
  try {
    manifest = JSON.parse(readFileSync(pkgFile, 'utf8')) as Record<string, unknown>
  } catch {
    throw new Error('压缩包内的 package.json 不是合法 JSON')
  }
  if (manifest['name'] !== PACKAGE) throw new Error('压缩包内没有 dsh-xdpool 包（package.json name 不匹配）')
  if (manifest['version'] !== target.version) {
    throw new Error(`压缩包内 package.json 版本（${String(manifest['version'])}）与目标版本（${target.version}）不一致`)
  }
  for (const rel of ['lib/index.js', 'lib/client.js']) {
    const file = join(unpackedDir, ...rel.split('/'))
    if (!existsSync(file) || statSync(file).size === 0) {
      throw new Error(`压缩包缺少已构建好的 ${rel}（为避免装入未构建源码已拒绝安装）`)
    }
  }
}

function verifyInstalledInProfile(profile: string, expectedVersion: string): { ok: boolean; detail: string } {
  const pkgDir = join(profile, 'node_modules', PACKAGE)
  try {
    const manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as Record<string, unknown>
    if (manifest['version'] !== expectedVersion) {
      return { ok: false, detail: `node_modules 中实际落地版本为 ${String(manifest['version'])}，与目标 ${expectedVersion} 不一致` }
    }
    for (const rel of ['lib/index.js', 'lib/client.js']) {
      const file = join(pkgDir, ...rel.split('/'))
      if (!existsSync(file) || statSync(file).size === 0) {
        return { ok: false, detail: `node_modules 中缺少构建产物 ${rel}` }
      }
    }
    return { ok: true, detail: '已核对 node_modules 实际版本与 lib/ 构建产物' }
  } catch (error: unknown) {
    const code = (error as { code?: string })?.code
    return { ok: false, detail: `无法核对 node_modules 中的新包（${code ?? '读取失败'}，可能 pnpm 未真正安装）` }
  }
}

function restoreManifestAndLock(pkgPath: string, originalManifest: string, lockPath: string, lockBefore: string | undefined): string | undefined {
  try {
    writeFileSync(`${pkgPath}.rollback-tmp`, originalManifest, 'utf8')
    renameSync(`${pkgPath}.rollback-tmp`, pkgPath)
    if (lockBefore === undefined) {
      rmSync(lockPath, { force: true })
    } else {
      writeFileSync(`${lockPath}.rollback-tmp`, lockBefore, 'utf8')
      renameSync(`${lockPath}.rollback-tmp`, lockPath)
    }
    return undefined
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error)
  }
}

export interface InstallTargetOptions {
  profileDir?: string
  fetchImpl?: typeof fetch
  env?: NodeJS.ProcessEnv
  syncImpl?: SyncImplementation
  syncTimeoutMs?: number
}

/**
 * Download, verify, back up, write spec, sync dependencies and verify landed
 * `node_modules` for a fully resolved immutable `ChannelTarget`.
 */
export async function installTarget(target: ChannelTarget, options: InstallTargetOptions = {}): Promise<InstallResult> {
  const env = options.env ?? process.env
  const previousVersion = POOL_VERSION
  const steps: InstallStep[] = []
  const failed = (error: string, extra: { backupPath?: string } = {}): InstallResult => ({
    ok: false,
    restartRequired: false,
    previousVersion,
    channel: target.channel,
    ...(target.sha === undefined ? {} : { sha: target.sha }),
    steps,
    error,
    ...extra,
  })
  const profile = options.profileDir ?? profileDirFromEnv(env)
  if (profile === undefined) {
    return failed('找不到插件所在的 profile 目录，无法自动更新；请在 DSH 的插件设置里更新')
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  let staging = ''
  try {
    staging = mkdtempSync(join(tmpdir(), 'dsh-xdpool-update-'))
    const partial = join(staging, 'package.tgz.part')
    const tarball = join(staging, 'package.tgz')

    // 1. 下载（唯一临时目录 + .part + 字节上限 + 完整读入后一次性落盘，避免流错误未监听）
    try {
      let response: Response
      try {
        response = await fetchImpl(target.tarballUrl, { signal: AbortSignal.timeout(120_000) })
      } catch (error: unknown) {
        steps.push({ id: 'download', ok: false, detail: error instanceof Error ? error.message : String(error) })
        return failed(chineseFailure('下载失败', error))
      }
      if (!response.ok) {
        steps.push({ id: 'download', ok: false, detail: `HTTP ${String(response.status)}` })
        return failed(`下载失败：服务器返回 HTTP ${String(response.status)}`)
      }
      const chunks: Uint8Array[] = []
      let total = 0
      const bodyAsync = response.body as unknown as AsyncIterable<Uint8Array> | null
      if (bodyAsync !== null && bodyAsync !== undefined && typeof bodyAsync[Symbol.asyncIterator] === 'function') {
        for await (const chunk of bodyAsync) {
          total += chunk.byteLength
          if (total > MAX_DOWNLOAD_BYTES) throw new Error('下载的安装包超过大小上限（可能被异常代理拦截）')
          chunks.push(chunk)
        }
      } else {
        const buf = new Uint8Array(await response.arrayBuffer())
        if (buf.byteLength > MAX_DOWNLOAD_BYTES) throw new Error('下载的安装包超过大小上限')
        chunks.push(buf)
        total = buf.byteLength
      }
      writeFileSync(partial, Buffer.concat(chunks.map(c => Buffer.from(c)), total))
      renameSync(partial, tarball)
      steps.push({ id: 'download', ok: true })
    } catch (error: unknown) {
      try { rmSync(partial, { force: true }) } catch { /* best effort */ }
      steps.push({ id: 'download', ok: false, detail: error instanceof Error ? error.message : String(error) })
      return failed(chineseFailure('下载失败', error))
    }

    // 2. 校验（gzip 魔数 + 完整解压 CRC + tar 结构 + package.json + 已构建 lib/）
    try {
      const head = readFileSync(tarball).subarray(0, 2)
      if (head[0] !== 0x1f || head[1] !== 0x8b) {
        steps.push({ id: 'verify', ok: false, detail: '不是 gzip 压缩包' })
        return failed('下载到的不是压缩包（可能被代理拦截）')
      }
      verifyAndExtractTarball(tarball, join(staging, 'unpacked'), target)
      steps.push({ id: 'verify', ok: true, detail: '已验证 package.json 与预构建 lib/ 产物完整' })
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      steps.push({ id: 'verify', ok: false, detail: msg })
      return failed(`安装包完整性校验未通过，未做任何改动：${msg}`)
    }

    const newSpec = target.spec

    // 前置只读检查 profile spec（在备份与写盘之前完成，失败不碰任何文件）
    const pkgPath = join(profile, 'package.json')
    const originalManifest = readFileSync(pkgPath, 'utf8')
    const lockPath = join(profile, 'pnpm-lock.yaml')
    const lockBefore = existsSync(lockPath) ? readFileSync(lockPath, 'utf8') : undefined
    const read = readProfilePackage(pkgPath)
    if ('error' in read) {
      steps.push({ id: 'backup', ok: false, detail: read.error })
      return failed(read.error)
    }
    const pkg = read.pkg
    const previousSpecs: Record<string, string> = {}
    for (const block of DEPENDENCY_BLOCKS) {
      const record = pkg[block]
      if (record === null || typeof record !== 'object' || Array.isArray(record)) continue
      const deps = record as Record<string, unknown>
      if (!Object.hasOwn(deps, PACKAGE)) continue
      const spec = deps[PACKAGE]
      previousSpecs[block] = typeof spec === 'string' ? spec : JSON.stringify(spec)
    }
    if (Object.keys(previousSpecs).length === 0) {
      steps.push({ id: 'write', ok: false, detail: `package.json 里没有 ${PACKAGE}` })
      return failed(`profile 的 package.json 里没有 ${PACKAGE}，无法自动更新`)
    }
    for (const spec of Object.values(previousSpecs)) {
      if (isLocalDevSpec(spec)) {
        const reason = `当前 ${PACKAGE} 是本地开发链接（${spec.slice(0, 24)}），自动更新会覆盖本地链接，已拒绝执行；如需使用正式版请通过插件市场重新安装`
        steps.push({ id: 'write', ok: false, detail: reason })
        return failed(reason)
      }
    }

    // 3. 备份
    const backup = backupBeforeUpdate({
      profileDir: profile,
      previousVersion,
      targetVersion: target.version,
      previousSpecs,
      newSpec,
    })
    if (!backup.ok || backup.path === undefined) {
      const reason = backup.error ?? '更新前备份失败，已取消更新，插件和数据都没有改动'
      steps.push({ id: 'backup', ok: false, detail: reason })
      return failed(reason)
    }
    const backupPath = backup.path
    steps.push({ id: 'backup', ok: true, detail: `${String(backup.manifest?.files ?? 0)} 个文件已备份到 ${backupPath}` })
    pruneOldBackups(preUpdateRoot(), undefined, backupPath)

    // 4. 原子写入 package.json（不删 lockfile、不执行 git reset）
    try {
      for (const block of Object.keys(previousSpecs)) {
        const deps = pkg[block] as Record<string, unknown>
        deps[PACKAGE] = newSpec
      }
      writeFileSync(`${pkgPath}.tmp`, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
      renameSync(`${pkgPath}.tmp`, pkgPath)
      steps.push({ id: 'write', ok: true })
    } catch (error: unknown) {
      steps.push({ id: 'write', ok: false, detail: error instanceof Error ? error.message : String(error) })
      return failed(chineseFailure('写入 profile 的 package.json 失败，未同步依赖', error), { backupPath })
    }

    // 5. 同步 lockfile/node_modules + 装后真实落地校验；失败回滚 manifest 与 lockfile 两者
    const syncImpl = options.syncImpl ?? syncImplementation
    const synced = await syncImpl(profile, options.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS)
    const landed = synced.ok ? verifyInstalledInProfile(profile, target.version) : { ok: false, detail: synced.detail }
    if (!landed.ok) {
      const rollbackError = restoreManifestAndLock(pkgPath, originalManifest, lockPath, lockBefore)
      const detail = `pnpm/落地校验失败，已回滚 package.json 与 pnpm-lock.yaml：${landed.detail}`
      steps.push({ id: 'sync', ok: false, detail })
      const rollbackSuffix = rollbackError === undefined
        ? ''
        : `（警告：回滚写入也失败：${rollbackError}；可用备份目录 ${backupPath} 恢复）`
      return failed(`安装失败，已回滚插件配置，用户数据未改动：${landed.detail}${rollbackSuffix}`, { backupPath })
    }
    steps.push({ id: 'sync', ok: true, detail: synced.detail })

    // 记录已成功安装的版本与 SHA，供下次比对同版本号不同提交
    try {
      writeUpdateState({
        channel: target.channel,
        version: target.version,
        ...(target.sha === undefined ? {} : { sha: target.sha }),
        spec: newSpec,
        updatedAt: new Date().toISOString(),
      }, env)
    } catch {
      // State metadata write failure must not roll back an already-synced package;
      // UI still reports restartRequired accurately.
    }

    return {
      ok: true,
      version: target.version,
      ...(target.sha === undefined ? {} : { sha: target.sha }),
      channel: target.channel,
      restartRequired: true,
      backupPath,
      previousVersion,
      steps,
    }
  } catch (error: unknown) {
    return failed(chineseFailure('更新过程异常中止', error))
  } finally {
    if (staging !== '') {
      try { rmSync(staging, { recursive: true, force: true }) } catch { /* temp cleanup best effort */ }
    }
  }
}

/**
 * Legacy entry point kept compatible: install a specific npm version by number
 * (`spec = version`). Channel-aware callers should use `updateToLatest`.
 */
export async function installVersion(version: string): Promise<InstallResult> {
  const tarballUrl = `https://registry.npmjs.org/${PACKAGE}/-/${PACKAGE}-${encodeURIComponent(version)}.tgz`
  return await installTarget({
    channel: 'stable',
    source: 'npm',
    version,
    tarballUrl,
    spec: version,
  })
}

export interface UpdateToLatestOptions {
  forceReinstall?: boolean
  fetchImpl?: typeof fetch
  env?: NodeJS.ProcessEnv
  profileDir?: string
  syncImpl?: SyncImplementation
}

/**
 * Check the persisted channel, then install its resolved immutable target.
 * Unlike the old updater, equal semver `version` does NOT block branch commits or
 * `dev → stable` switching/reinstalls (`updateAvailable` decides), and callers can
 * explicitly request a reinstall/repair via `forceReinstall`.
 */
export async function updateToLatest(options: UpdateToLatestOptions = {}): Promise<InstallResult> {
  const env = options.env ?? process.env
  const channel = getUpdateChannel(env)
  const ctx = buildLocalUpdateContext(env, options.profileDir)
  const status = await checkForUpdate({
    force: true,
    channel: ctx.channel,
    ...(ctx.currentSpec === undefined ? {} : { currentSpec: ctx.currentSpec }),
    ...(ctx.installedSha === undefined ? {} : { installedSha: ctx.installedSha }),
    ...(ctx.previousChannel === undefined ? {} : { previousChannel: ctx.previousChannel }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  })
  if (status.error !== undefined) {
    return { ok: false, channel, restartRequired: false, previousVersion: POOL_VERSION, error: chineseFailure('检查更新失败', new Error(status.error)) }
  }
  const target = getResolvedTarget(channel)
  if (target === undefined) {
    return { ok: false, channel, restartRequired: false, previousVersion: POOL_VERSION, error: '检查更新失败：没有解析到可安装的目标版本' }
  }
  if (!options.forceReinstall && status.updateAvailable !== true) {
    return { ok: true, version: target.version, channel, restartRequired: false, alreadyUpToDate: true }
  }
  return await installTarget(target, {
    env,
    ...(options.profileDir === undefined ? {} : { profileDir: options.profileDir }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.syncImpl === undefined ? {} : { syncImpl: options.syncImpl }),
  })
}
