import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess, spawn } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  decodeSubprocessBytes,
  resolvePnpmInvocation,
  syncWithPnpm,
} from '../src/update-install.ts'
import {
  reasonCodeForLog,
  resetVerboseLogForTests,
  verboseEvent,
  verboseLogPath,
} from '../src/verbose-log.ts'

const tmpDirs: string[] = []

function makeTmpDir(tag: string): string {
  const d = mkdtempSync(join(tmpdir(), tag))
  tmpDirs.push(d)
  return d
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  resetVerboseLogForTests()
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function touchFiles(paths: readonly string[], targets: string[]): (p: string) => boolean {
  for (const p of targets) paths.push(p)
  return (p: string) => paths.includes(p)
}

describe('resolvePnpmInvocation on Windows with stripped desktop PATH', () => {
  it('finds pnpm.cmd under APPDATA\\npm when PATH lacks pnpm', () => {
    const root = win32.join('C:', 'fake-user')
    const appData = win32.join(root, 'AppData', 'Roaming')
    const expected = win32.join(appData, 'npm', 'pnpm.cmd')
    const present: string[] = []
    const existsSyncFn = touchFiles(present, [expected])
    const env: NodeJS.ProcessEnv = {
      Path: 'C:\\Windows\\System32',
      APPDATA: appData,
      LOCALAPPDATA: win32.join(root, 'AppData', 'Local'),
    }
    const found = resolvePnpmInvocation({
      env,
      platform: 'win32',
      homedir: root,
      execPath: win32.join('C:', 'fake-node', 'node.exe'),
      existsSyncFn,
      readdirSyncFn: () => [],
    })
    expect(found).toBeDefined()
    expect(found?.file).toBe(expected)
    expect(found?.kind).toBe('cmd')
    expect(found?.shell).toBe(true)
    expect(found?.argsPrefix).toEqual([])
  })

  it('prioritises explicit DSH_XDPOOL_PNPM_PATH and falls back to corepack when pnpm is absent', () => {
    const custom = win32.join('D:', 'tools', 'pnpm.exe')
    const present = touchFiles([], [custom])
    const direct = resolvePnpmInvocation({
      env: { Path: '', DSH_XDPOOL_PNPM_PATH: custom, APPDATA: '', LOCALAPPDATA: '' },
      platform: 'win32',
      homedir: 'C:\\nobody',
      execPath: 'C:\\node-only\\node.exe',
      existsSyncFn: present,
      readdirSyncFn: () => [],
    })
    expect(direct?.file).toBe(custom)
    expect(direct?.kind).toBe('exe')
    expect(direct?.shell).toBe(false)

    const corepack = win32.join('C:', 'node-only', 'corepack.cmd')
    const viaCorepack = resolvePnpmInvocation({
      env: { Path: '', APPDATA: '', LOCALAPPDATA: '' },
      platform: 'win32',
      homedir: 'C:\\nobody',
      execPath: 'C:\\node-only\\node.exe',
      existsSyncFn: touchFiles([], [corepack]),
      readdirSyncFn: () => [],
    })
    expect(viaCorepack?.kind).toBe('corepack')
    expect(viaCorepack?.argsPrefix).toEqual(['pnpm'])
  })

  it('syncWithPnpm does NOT spawn when all candidates are missing and returns actionable Chinese guidance', async () => {
    const emptyRoot = makeTmpDir('xdpool-empty-env-')
    const env = {
      PATH: join(emptyRoot, 'bin'),
      APPDATA: join(emptyRoot, 'appdata'),
      LOCALAPPDATA: join(emptyRoot, 'local'),
      PNPM_HOME: join(emptyRoot, 'pnpm-home'),
      SCOOP: join(emptyRoot, 'scoop'),
      VOLTA_HOME: join(emptyRoot, 'volta'),
      USERPROFILE: join(emptyRoot, 'profile'),
      HOME: join(emptyRoot, 'profile'),
    }
    let spawnCalls = 0
    const fakeSpawn = vi.fn(() => {
      spawnCalls += 1
      throw new Error('must not spawn')
    }) as unknown as typeof spawn
    const res = await syncWithPnpm(join(emptyRoot, 'profile'), 5000, {
      env,
      platform: 'win32',
      execPath: join(emptyRoot, 'node-not-real', 'node.exe'),
      homedir: join(emptyRoot, 'profile'),
      existsSyncFn: () => false,
      readdirSyncFn: () => [],
      spawnImpl: fakeSpawn,
    })
    expect(res.ok).toBe(false)
    expect(spawnCalls).toBe(0)
    expect(res.detail).toContain('未找到 pnpm 可执行文件')
    expect(res.detail).toContain('插件管理')
    expect(res.detail).not.toContain('退出码')
    expect(res.detail).not.toContain('�')
  })
})

const CP936_HEX = 'ca a7 b0 dc d4 ad d2 f2 a3 ba b2 bb ca c7 c4 da b2 bf bb f2 cd e2 b2 bf c3 fc c1 ee a3 ac d2 b2 b2 bb ca c7 bf c9 d4 cb d0 d0 b5 c4 b3 cc d0 f2 bb f2 c5 fa b4 a6 c0 ed ce c4 bc fe a1 a3'
const EXPECTED_ZH = '失败原因：不是内部或外部命令，也不是可运行的程序或批处理文件。'

describe('decodeSubprocessBytes CP936/GBK fallback with chunked multibyte boundaries', () => {
  const cp936Buf = Buffer.from(CP936_HEX.replace(/\s+/gu, ''), 'hex')

  it('strict UTF-8 rejects CP936 bytes and gb18030 fallback restores exact Chinese without U+FFFD', () => {
    expect(new TextDecoder('gb18030').decode(cp936Buf)).toBe(EXPECTED_ZH)
    const text = decodeSubprocessBytes([cp936Buf.subarray(0, 21), cp936Buf.subarray(21)])
    expect(text).toBe(EXPECTED_ZH)
    expect(text).not.toContain('�')
    const utf8Sample = JSON.stringify({ ok: true, msg: '中文 UTF-8' })
    expect(decodeSubprocessBytes([Buffer.from(utf8Sample, 'utf8')])).toBe(utf8Sample)
  })

  it('syncWithPnpm collects split GBK stderr chunks from a mocked child and returns clean Chinese detail', async () => {
    const fakePnpmDir = makeTmpDir('xdpool-fake-pnpm-')
    const pnpmCmd = join(fakePnpmDir, 'pnpm.cmd')
    mkdirSync(fakePnpmDir, { recursive: true })
    writeFileSync(pnpmCmd, '@echo off', 'utf8')
    const profileDir = makeTmpDir('xdpool-fake-profile-')
    const cp936 = Buffer.from(CP936_HEX.replace(/\s+/gu, ''), 'hex')

    const fakeSpawnImpl = ((_file: unknown, _args: unknown, _opts: unknown) => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough
        stderr: PassThrough
        pid: number
        kill: () => boolean
      }
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.pid = 424242
      child.kill = () => true
      queueMicrotask(() => {
        child.stderr.write(cp936.subarray(0, 25))
        child.stderr.write(cp936.subarray(25))
        child.stderr.end()
        child.stdout.end()
        child.emit('close', 1, null)
      })
      return child as unknown as ChildProcess
    }) as unknown as typeof spawn

    const res = await syncWithPnpm(profileDir, 5000, {
      env: { Path: '', APPDATA: '', LOCALAPPDATA: '', PNPM_HOME: fakePnpmDir },
      platform: 'win32',
      execPath: join(fakePnpmDir, 'node.exe'),
      homedir: fakePnpmDir,
      existsSyncFn: p => p.replace(/\\/gu, '/') === pnpmCmd.replace(/\\/gu, '/'),
      readdirSyncFn: () => [],
      spawnImpl: fakeSpawnImpl,
    })
    expect(res.ok).toBe(false)
    expect(res.detail).toContain(EXPECTED_ZH)
    expect(res.detail).not.toContain('�')
    expect(res.detail).not.toContain("'pnpm.cmd'")
  })
})

describe('reasonCodeForLog enum whitelist and risk_circuit_trip logging', () => {
  it('preserves long snake_case reason codes while still redacting secrets and random tokens', () => {
    expect(reasonCodeForLog('401_12153_after_token_refresh')).toBe('401_12153_after_token_refresh')
    expect(reasonCodeForLog('refresh_did_not_recover_401_12153')).toBe('refresh_did_not_recover_401_12153')
    expect(reasonCodeForLog('x'.repeat(40))).not.toBe('x'.repeat(40))
    expect(reasonCodeForLog('Bearer abcdefghijklmnop')).not.toContain('abcdefghijklmnop')
    expect(reasonCodeForLog('Bearer abcdefghijklmnop')).toContain('redacted')
    expect(reasonCodeForLog('sk-live-abcdefghijklmnop1234567890')).not.toContain('abcdefghijklmnop')
  })

  it('verboseEvent risk_circuit_trip writes the reason verbatim into tmpdir verbose.log', () => {
    const home = makeTmpDir('xdpool-verbose-home-')
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('DSH_XDPOOL_VERBOSE', '1')
    resetVerboseLogForTests()
    verboseEvent({ event: 'risk_circuit_trip', reason: '401_12153_after_token_refresh' })
    verboseEvent({ event: 'risk_circuit_trip', reason: 'refresh_did_not_recover_401_12153' })
    const raw = readFileSync(verboseLogPath(), 'utf8')
    const reasons = raw
      .trim()
      .split('\n')
      .map(line => JSON.parse(line.slice(line.indexOf(' ') + 1)) as Record<string, unknown>)
      .map(entry => entry['reason'])
    expect(reasons).toEqual(['401_12153_after_token_refresh', 'refresh_did_not_recover_401_12153'])
    expect(reasons).not.toContain('[redacted-long]')
  })

  it('src/shim.ts token_refresh_start no longer prelabels reason as risk_401_12153', () => {
    const shimSrc = readFileSync(join(process.cwd(), 'src', 'shim.ts'), 'utf8')
    expect(shimSrc).not.toContain('risk_401_12153')
    expect(shimSrc).toContain('token_refresh_start')
    expect(shimSrc).toContain('pre_refresh')
  })
})

// Keep `dirname` import used if path helpers adjust above.
void dirname

describe('corepack resolution with spaced paths under System32-only PATH', () => {
  const nodeDir = win32.join('C:', 'Program Files', 'nodejs')
  const execPath = win32.join(nodeDir, 'node.exe')
  const corepackCmd = win32.join(nodeDir, 'corepack.cmd')
  const corepackJs = win32.join(nodeDir, 'node_modules', 'corepack', 'dist', 'corepack.js')
  const baseOptions = {
    env: {
      Path: win32.join('C:', 'Windows', 'System32'),
      APPDATA: win32.join('C:', 'empty-roaming'),
      LOCALAPPDATA: win32.join('C:', 'empty-local'),
      PNPM_HOME: '',
      DSH_XDPOOL_PNPM_PATH: '',
    },
    platform: 'win32' as const,
    execPath,
    homedir: win32.join('C:', 'empty-home'),
    readdirSyncFn: () => [] as string[],
  }

  function fakeOkSpawn(calls: { file: string; args: string[]; shell?: boolean }[]) {
    return ((file: string, args: string[], opts: { shell?: boolean }) => {
      calls.push({ file, args, shell: opts.shell })
      const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; pid: number; kill: () => boolean }
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.pid = 434343
      child.kill = () => true
      queueMicrotask(() => { child.stdout.end(); child.stderr.end(); child.emit('close', 0, null) })
      return child as unknown as ChildProcess
    }) as unknown as typeof spawn
  }

  it('runs corepack.js directly via node.exe without cmd.exe when corepack.js is beside corepack.cmd', async () => {
    const calls: { file: string; args: string[]; shell?: boolean }[] = []
    const res = await syncWithPnpm(makeTmpDir('xdpool-cp-js-prof-'), 5000, {
      ...baseOptions,
      existsSyncFn: touchFiles([], [corepackCmd, corepackJs]),
      spawnImpl: fakeOkSpawn(calls),
    })
    expect(res.ok).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.shell).toBe(false)
    expect(calls[0]!.file).toBe(execPath)
    expect(calls[0]!.args[0]).toBe(corepackJs)
    expect(calls[0]!.args[1]).toBe('pnpm')
    expect(calls[0]!.args).toContain('install')
  })

  it('quotes a corepack.cmd fallback path containing spaces and keeps it as one shell command file token', async () => {
    const calls: { file: string; args: string[]; shell?: boolean }[] = []
    const res = await syncWithPnpm(makeTmpDir('xdpool-cp-cmd-prof-'), 5000, {
      ...baseOptions,
      existsSyncFn: touchFiles([], [corepackCmd]),
      spawnImpl: fakeOkSpawn(calls),
    })
    expect(res.ok).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.shell).toBe(true)
    expect(calls[0]!.file).toBe(`"${corepackCmd}"`)
    expect(calls[0]!.args[0]).toBe('pnpm')
  })
})
