/**
 * Which account-store backend the vendored pack picks (issue #336 / #344).
 *
 * B2 测试口径（直测真实 TS 源码）：
 * - `createChannelPackStore` / `decideChannelPackBackend` / `probeChannelPackStateFile`
 *   全部直接 import 自 `vendor/channel-pack/src/channel-pack-store.ts`，不再 `new Function` 切包；
 * - 每个用例使用独立 `mkdtempSync` 真实临时目录与 `vi.stubEnv` 注入 `DSH_CHANNEL_PACK_STATE_DIR`，
 *   真实跑 `probeChannelPackStateFile` 读盘、`SettingsStore.load()` 读取 fake scope 的 `get()`；
 * - 「单一后端构造、不迁移、不双写」由外部可观察事实验证：返回实例 `store.kind` 与类型特征字段
 *   （`FileStore` 的 `path` vs `SettingsStore` 的 `scope`）、`settings.register` 调用次数、
 *   `replace`/`save` 写入次数恒为 0、磁盘 `state.json` 前后字节不变（含损坏文件原样保留）。
 *   原 harness 靠 FakeStore 构造函数往 `built` 推字符串；真实 TS 类构造纯无副作用且不导出类本身，
 *   故改为上述真实可观察量断言（断言语义等价且更严格）。
 * - 原 `probeChannelPackStateFile` 的虚拟 fs 用例通过 `node:fs` mock 代理表注入 ENOENT/EACCES/EPERM，
 *   正常执行真实 TS `probeChannelPackStateFile`（不用替身函数）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createChannelPackStore,
  decideChannelPackBackend,
  probeChannelPackStateFile,
  type ChannelPackBackendDecision,
  type ChannelPackFileProbe,
} from '../vendor/channel-pack/src/channel-pack-store.ts'

const fsProxy = vi.hoisted(() => ({
  files: null as Record<string, string | NodeJS.ErrnoException> | null,
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    readFileSync: ((path: unknown, ...args: unknown[]) => {
      if (fsProxy.files !== null) {
        const key = String(path)
        const value = fsProxy.files[key]
        if (value === undefined) {
          const error = new Error('ENOENT') as NodeJS.ErrnoException
          error.code = 'ENOENT'
          throw error
        }
        if (typeof value !== 'string') throw value
        return value
      }
      return (actual.readFileSync as (...a: unknown[]) => unknown)(path, ...args)
    }) as typeof actual.readFileSync,
  }
})

afterEach(() => {
  fsProxy.files = null
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

interface Decision {
  backend: 'file' | 'settings' | 'memory'
  warnings: string[]
}

interface ProbeFile {
  kind: 'missing' | 'ok' | 'invalid' | 'unknown'
  accounts: number
  reason?: string
}

interface Options {
  /** `settingsOf(ctx)` 结果；`undefined` 表示原生新宿主（无 settings.register）。 */
  settings?: { register: (namespace: string, schema: unknown) => unknown }
  /** `SettingsStore.load()` 报告的账号数。 */
  settingsAccounts?: number
  /** 相对 home 的 `channel-pack/state.json` 内容；`Error` 表示写入权限/不可读场景或自定义内容。 */
  stateFile?: string | Error
  /** 直接指定 `DSH_CHANNEL_PACK_STATE_DIR` 的取值。 */
  stateDirEnv?: string
}

interface Observation {
  store: { kind: string }
  settingsRegisterCalls: number
  writes: number
  log: string[]
  stateFileBefore: string | undefined
  stateFileAfter: string | undefined
  stateDir: string
  tempHome: string
}

function accountRow(index: number) {
  return {
    id: `s${index}`,
    provider: 'trae',
    credentialRef: `TRAE_ACCOUNT_S${index}`,
    nickname: `s${index}`,
    enabled: true,
    refreshable: true,
    createdAt: index + 1,
  }
}

function harness(options: Options): Observation {
  fsProxy.files = null
  const tempHome = mkdtempSync(join(tmpdir(), 'xdpool-336-'))
  const home = options.stateDirEnv ?? tempHome
  const stateDir = join(home, 'channel-pack')
  const statePath = join(stateDir, 'state.json')

  if (options.stateDirEnv !== undefined) {
    vi.stubEnv('DSH_CHANNEL_PACK_STATE_DIR', options.stateDirEnv)
  } else {
    vi.stubEnv('DSH_CHANNEL_PACK_STATE_DIR', '')
  }
  vi.stubEnv('DSH_HOME', tempHome)

  let stateFileBefore: string | undefined
  if (typeof options.stateFile === 'string') {
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(statePath, options.stateFile, 'utf8')
    stateFileBefore = options.stateFile
  }

  const log: string[] = []
  let settingsRegisterCalls = 0
  let writes = 0

  const rawSettings = options.settings
  // 若测试传入的 settings 是带 register 的 shim，包装它的 register 以返回符合 SettingsStore.load 读取形状的 scope
  const settings = rawSettings === undefined
    ? undefined
    : {
        register: (namespace: string, schema: unknown) => {
          settingsRegisterCalls += 1
          void rawSettings.register(namespace, schema)
          return {
            get: () => ({
              accounts: Array.from({ length: options.settingsAccounts ?? 0 }, (_, i) => accountRow(i)),
              disabledModels: {},
              gatewayEnabled: true,
              providerOrder: [],
            }),
            replace: async () => {
              writes += 1
            },
          }
        },
      }

  const ctx = {
    logger: {
      info: (message: string) => log.push(`info: ${message}`),
      warn: (message: string) => log.push(`warn: ${message}`),
    },
    get: (key: string) => {
      if (key === 'settings') return settings
      if (key === 'profileContext') return { home: tempHome }
      return undefined
    },
  }

  const store = createChannelPackStore(ctx as never)
  const stateFileAfter = existsSync(statePath) ? readFileSync(statePath, 'utf8') : undefined

  return {
    store: store as unknown as { kind: string },
    settingsRegisterCalls,
    writes,
    log,
    stateFileBefore,
    stateFileAfter,
    stateDir,
    tempHome,
  }
}

const registerShim = { register: (_namespace: string, _schema: unknown) => ({}) }

describe('createChannelPackStore picks one backend（真实 TS + 临时目录）', () => {
  it('explicit DSH_CHANNEL_PACK_STATE_DIR wins with FileStore, without touching settings', () => {
    const result = harness({
      settings: registerShim,
      settingsAccounts: 3,
      stateFile: JSON.stringify({ accounts: [{}, {}] }),
      stateDirEnv: mkdtempSync(join(tmpdir(), 'xdpool-336-explicit-')),
    })
    expect(result.store.kind).toBe('file')
    // 显式目录完全不触碰 settings 命名空间（不调用 register、不构造临时 SettingsStore）
    expect(result.settingsRegisterCalls).toBe(0)
    expect(result.writes).toBe(0)
    expect(result.log.join('\n')).toContain('后端: file')
  })

  it('no register (native new host) reads state.json', () => {
    const result = harness({ stateFile: JSON.stringify({ accounts: [{}] }) })
    expect(result.store.kind).toBe('file')
  })

  it('no register and no file still uses FileStore (which bootstraps from credentials)', () => {
    const result = harness({})
    expect(result.store.kind).toBe('file')
    expect(result.log.join('\n')).toContain('后端: file')
  })

  it('register present but empty namespace, non-empty state.json → FileStore with a warning', () => {
    const result = harness({
      settings: registerShim,
      settingsAccounts: 0,
      stateFile: JSON.stringify({ accounts: [{}, {}] }),
    })
    expect(result.store.kind).toBe('file')
    expect(result.log.join('\n')).toContain('回退 FileStore')
  })

  it('non-empty SettingsStore is kept, and a duplicate state.json only warns', () => {
    const result = harness({
      settings: registerShim,
      settingsAccounts: 2,
      stateFile: JSON.stringify({ accounts: [{}, {}, {}] }),
    })
    expect(result.store.kind).toBe('settings')
    const output = result.log.join('\n')
    expect(output).toContain('唯一权威')
    expect(output).toContain('后端: settings')
    expect(output).toContain('账号 2')
  })

  it('non-empty SettingsStore with no state.json stays on settings', () => {
    const result = harness({ settings: registerShim, settingsAccounts: 1 })
    expect(result.store.kind).toBe('settings')
  })

  it('both empty keeps SettingsStore for a genuinely old host', () => {
    const result = harness({ settings: registerShim, settingsAccounts: 0 })
    expect(result.store.kind).toBe('settings')
  })

  it('a corrupt state.json is reported and never overwritten', () => {
    const result = harness({
      settings: registerShim,
      settingsAccounts: 0,
      stateFile: '{"accounts": [',
    })
    expect(result.store.kind).toBe('memory')
    expect(result.log.join('\n')).toContain('损坏')
    expect(result.writes).toBe(0)
    expect(result.stateFileAfter).toBe('{"accounts": [')
  })

  it('a structurally invalid state.json never falls back to SettingsStore', () => {
    const result = harness({
      settings: registerShim,
      settingsAccounts: 3,
      stateFile: JSON.stringify({ accounts: 'unexpected' }),
    })
    expect(result.store.kind).toBe('memory')
    expect(result.log.join('\n')).toContain('损坏')
    expect(result.writes).toBe(0)
  })

  it('an unreadable file is isolated to memory even with a populated SettingsStore', () => {
    // 用 fs 代理模拟 EACCES（跨平台稳定，不受 Windows 管理员权限绕过 chmod 影响），跑真实 TS probe 与 createChannelPackStore
    const tempHome = mkdtempSync(join(tmpdir(), 'xdpool-336-eacces-'))
    const statePath = join(tempHome, 'channel-pack', 'state.json')
    mkdirSync(join(tempHome, 'channel-pack'), { recursive: true })
    writeFileSync(statePath, '{"accounts":[1,2]}', 'utf8')
    const eacces = new Error('EACCES') as NodeJS.ErrnoException
    eacces.code = 'EACCES'
    fsProxy.files = { [statePath]: eacces }
    vi.stubEnv('DSH_CHANNEL_PACK_STATE_DIR', '')
    vi.stubEnv('DSH_HOME', tempHome)

    const log: string[] = []
    let writes = 0
    const scope = {
      get: () => ({ accounts: [accountRow(0), accountRow(1)], disabledModels: {} }),
      replace: async () => { writes += 1 },
    }
    const settings = { register: () => scope }
    const ctx = {
      logger: { info: (m: string) => log.push(m), warn: (m: string) => log.push(m) },
      get: (k: string) => (k === 'settings' ? settings : k === 'profileContext' ? { home: tempHome } : undefined),
    }
    const store = createChannelPackStore(ctx as never)
    fsProxy.files = null
    expect(store.kind).toBe('memory')
    expect(log.join('\n')).toContain('损坏')
    expect(writes).toBe(0)
    expect(readFileSync(statePath, 'utf8')).toBe('{"accounts":[1,2]}')
  })

  it('a corrupt file is refused even without register', () => {
    const result = harness({ stateFile: 'not json' })
    expect(result.store.kind).toBe('memory')
  })

  it('an unreadable file (permissions) is treated as corrupt', () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'xdpool-336-eacces2-'))
    const statePath = join(tempHome, 'channel-pack', 'state.json')
    mkdirSync(join(tempHome, 'channel-pack'), { recursive: true })
    writeFileSync(statePath, '{"accounts":[]}', 'utf8')
    const eacces = new Error('EACCES') as NodeJS.ErrnoException
    eacces.code = 'EACCES'
    fsProxy.files = { [statePath]: eacces }
    vi.stubEnv('DSH_CHANNEL_PACK_STATE_DIR', '')
    vi.stubEnv('DSH_HOME', tempHome)
    const log: string[] = []
    const store = createChannelPackStore({
      logger: { info: (m: string) => log.push(m), warn: (m: string) => log.push(m) },
      get: (k: string) => (k === 'profileContext' ? { home: tempHome } : undefined),
    } as never)
    fsProxy.files = null
    expect(store.kind).toBe('memory')
    expect(log.join('\n')).toContain('损坏')
  })

  it('never persists identifiers or tokens in diagnostics', () => {
    const result = harness({
      settings: registerShim,
      settingsAccounts: 2,
      stateFile: JSON.stringify({ accounts: [{}, {}] }),
    })
    const output = result.log.join('\n')
    expect(output).not.toMatch(/token|secret|cookie|@/iu)
    expect(output).toMatch(/后端/iu)
  })

  it('constructs only the single authoritative backend and performs zero persistence writes', () => {
    const file = harness({
      settings: registerShim,
      settingsAccounts: 0,
      stateFile: JSON.stringify({ accounts: [{}] }),
    })
    expect(file.store.kind).toBe('file')
    // 返回 FileStore 实例（有内部 path 字段、无 SettingsStore 的 scope 字段），且原文件未被改动、零写入
    expect('path' in file.store).toBe(true)
    expect('scope' in file.store).toBe(false)
    expect(file.writes).toBe(0)
    expect(file.stateFileAfter).toBe(file.stateFileBefore)

    const settings = harness({ settings: registerShim, settingsAccounts: 1 })
    expect(settings.store.kind).toBe('settings')
    expect(settings.settingsRegisterCalls).toBe(1)
    expect('scope' in settings.store).toBe(true)
    expect('path' in settings.store).toBe(false)
    expect(settings.writes).toBe(0)
    expect(settings.stateFileAfter).toBeUndefined()
  })
})

describe('decideChannelPackBackend matrix（直测真实 TS 纯函数）', () => {
  const decide = decideChannelPackBackend as unknown as (input: unknown) => Decision

  const cases: Array<[string, unknown, Decision['backend'], string | null]> = [
    ['explicit env + accounts', { explicit: true, hasRegister: true, settingsAccounts: 0, file: { kind: 'ok', accounts: 2 } }, 'file', null],
    ['explicit env + corrupt', { explicit: true, hasRegister: false, settingsAccounts: undefined, file: { kind: 'invalid', accounts: 0 } }, 'memory', '损坏'],
    ['no register + accounts', { explicit: false, hasRegister: false, settingsAccounts: undefined, file: { kind: 'ok', accounts: 3 } }, 'file', null],
    ['no register + missing', { explicit: false, hasRegister: false, settingsAccounts: undefined, file: { kind: 'missing', accounts: 0 } }, 'file', null],
    ['no register + corrupt', { explicit: false, hasRegister: false, settingsAccounts: undefined, file: { kind: 'invalid', accounts: 0 } }, 'memory', '损坏'],
    ['register + settings accounts', { explicit: false, hasRegister: true, settingsAccounts: 2, file: { kind: 'missing', accounts: 0 } }, 'settings', null],
    ['register + settings accounts + file accounts', { explicit: false, hasRegister: true, settingsAccounts: 2, file: { kind: 'ok', accounts: 1 } }, 'settings', '未合并'],
    ['register + empty settings + file accounts', { explicit: false, hasRegister: true, settingsAccounts: 0, file: { kind: 'ok', accounts: 1 } }, 'file', '误判'],
    ['register + both empty', { explicit: false, hasRegister: true, settingsAccounts: 0, file: { kind: 'missing', accounts: 0 } }, 'settings', null],
    ['register + empty settings + corrupt', { explicit: false, hasRegister: true, settingsAccounts: 0, file: { kind: 'invalid', accounts: 0 } }, 'memory', '损坏'],
    ['register + populated settings + corrupt', { explicit: false, hasRegister: true, settingsAccounts: 2, file: { kind: 'invalid', accounts: 0 } }, 'memory', '损坏'],
  ]

  it.each(cases)('%s', (_name, input, backend, warning) => {
    const decision = decide(input)
    expect(decision.backend).toBe(backend)
    if (warning === null) expect(decision.warnings).toHaveLength(0)
    else expect(decision.warnings.join('\n')).toContain(warning)
  })
})

describe('probeChannelPackStateFile（真实 TS 函数，虚拟 fs 错误码注入）', () => {
  function fsError(code: string): NodeJS.ErrnoException {
    const error = new Error(code) as NodeJS.ErrnoException
    error.code = code
    return error
  }

  function probeWith(files: Record<string, string | NodeJS.ErrnoException>): (path: string | undefined) => ProbeFile {
    fsProxy.files = files
    return (path: string | undefined) => probeChannelPackStateFile(path) as ChannelPackFileProbe
  }

  it('ENOENT is missing, every other unreadable error is invalid', () => {
    const probe = probeWith({ '/denied': fsError('EACCES'), '/forbidden': fsError('EPERM') })
    expect(probe('/absent')).toEqual({ kind: 'missing', accounts: 0 })
    expect(probe('/denied').kind).toBe('invalid')
    expect(probe('/forbidden').kind).toBe('invalid')
  })

  it('a non-array accounts field is invalid, not an empty pool', () => {
    const probe = probeWith({ '/odd': JSON.stringify({ accounts: 'unexpected' }) })
    expect(probe('/odd')).toMatchObject({ kind: 'invalid', accounts: 0 })
  })

  it('unparseable JSON is invalid', () => {
    const probe = probeWith({ '/broken': '{"accounts": [' })
    expect(probe('/broken').kind).toBe('invalid')
  })

  it('a real array is ok, empty or not', () => {
    const probe = probeWith({
      '/empty': JSON.stringify({ accounts: [] }),
      '/two': JSON.stringify({ accounts: [{}, {}] }),
    })
    expect(probe('/empty')).toEqual({ kind: 'ok', accounts: 0 })
    expect(probe('/two')).toEqual({ kind: 'ok', accounts: 2 })
  })

  it('no path is unknown', () => {
    expect(probeWith({})(undefined)).toEqual({ kind: 'unknown', accounts: 0 })
  })
})

// 保留类型引用（证明 TS 导出决策类型签名兼容）
export type _DecisionTypeCompat = ChannelPackBackendDecision
