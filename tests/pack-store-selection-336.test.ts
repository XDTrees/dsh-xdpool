/**
 * Which account-store backend the vendored pack picks (issue #336 / #344).
 *
 * `createChannelPackStore` used to trust `typeof settings.register` as a host
 * generation test. DSH 0.3 still exposes `register`, so the pack registered a
 * namespace that never persists and read `accounts: []` forever — while the real
 * index sat in `state.json`. These cases pin the replacement contract: exactly
 * one authoritative backend, no migration, no double-write, and a corrupt file
 * is reported rather than overwritten.
 *
 * The block is extracted from the bundle and executed with stubbed stores, so
 * the assertions run the shipped logic rather than a copy of it.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const PACK = join(import.meta.dirname, '..', 'vendor', 'channel-pack', 'pack.js')
const pack = readFileSync(PACK, 'utf8')

const START = '// [xdpool-local] #336：settings 兼容层误判 → 单一权威后端选择。'
const END = '// vendor/channel-pack/src/permanent-lock-store.ts'
const start = pack.indexOf(START)
const end = pack.indexOf(END, start)
if (start < 0 || end < 0) throw new Error('the store-selection patch block is missing from pack.js')
const block = pack.slice(start, end)

interface Decision {
  backend: 'file' | 'settings' | 'memory'
  warnings: string[]
}

interface ProbeFile {
  kind: 'missing' | 'ok' | 'invalid' | 'unknown'
  accounts: number
  reason?: string
}

type CreateStore = (ctx: unknown) => { kind: string }

interface StoreHarness {
  createChannelPackStore: CreateStore
  decideChannelPackBackend: (input: unknown) => Decision
  probeChannelPackStateFile: (path: string | undefined) => ProbeFile
}

interface Options {
  /** `settingsOf(ctx)` result; `undefined` models a native new host. */
  settings?: { register: (namespace: string, schema: unknown) => unknown }
  /** Account count `SettingsStore.load()` reports. */
  settingsAccounts?: number
  /** path → file content, or `null` for a missing file / `Error` for unreadable. */
  files?: Record<string, string | null | Error>
  env?: Record<string, string | undefined>
  home?: string | undefined
}

interface Observation {
  store: { kind: string }
  built: string[]
  writes: number
  log: string[]
}

function harness(options: Options): Observation {
  const home = 'home' in options ? options.home : '/dsh'
  const statePath = home === undefined ? undefined : join(home, 'channel-pack', 'state.json')
  const rawFiles = options.files ?? {}
  // Tests key the state file by its bare name; `join` differs per platform.
  const files: Record<string, string | null | Error> = { ...rawFiles }
  if (statePath !== undefined && rawFiles['state.json'] !== undefined) {
    files[statePath] = rawFiles['state.json'] as string | null | Error
  }
  const built: string[] = []
  const log: string[] = []
  let writes = 0

  const existsSync = (path: string): boolean => {
    const value = files[path]
    // An unreadable file exists; only an absent key is "missing".
    return value !== undefined && value !== null
  }
  const readFileSync = (path: string): string => {
    const value = files[path]
    if (value === undefined || value === null) {
      const error = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException
      error.code = 'ENOENT'
      throw error
    }
    if (value instanceof Error) throw value
    return value
  }

  class FakeSettingsStore {
    kind = 'settings'
    constructor(public scope: unknown) {
      built.push('settings')
    }
    load() {
      return {
        accounts: Array.from({ length: options.settingsAccounts ?? 0 }, (_, index) => ({ index })),
      }
    }
    async save() {
      writes += 1
    }
  }
  class FakeFileStore {
    kind = 'file'
    constructor(public root: string, public path: string, public logger: unknown) {
      built.push('file')
    }
    load() {
      return undefined
    }
    async save() {
      writes += 1
    }
  }
  class FakeMemoryStore {
    kind = 'memory'
    constructor() {
      built.push('memory')
    }
    load() {
      return undefined
    }
    async save() {
      writes += 1
    }
  }

  const settings = options.settings
  const factory = new Function(
    'existsSync',
    'readFileSync',
    'join',
    'SettingsStore',
    'FileStore',
    'MemoryStore',
    'settingsOf',
    'hasLegacyNamespaceRegistration',
    'resolveChannelPackHome',
    'CHANNEL_PACK_NS',
    'channelPackSchema',
    'process',
    `${block}\nreturn { createChannelPackStore, decideChannelPackBackend, probeChannelPackStateFile };`,
  ) as (
    exists: typeof existsSync,
    read: typeof readFileSync,
    joinPath: typeof join,
    settingsStore: typeof FakeSettingsStore,
    fileStore: typeof FakeFileStore,
    memoryStore: typeof FakeMemoryStore,
    settingsOf: () => unknown,
    hasLegacy: (value: unknown) => boolean,
    resolveHome: () => string | undefined,
    namespace: string,
    schema: unknown,
    process: unknown,
  ) => StoreHarness

  const loaded = factory(
    existsSync,
    readFileSync,
    join,
    FakeSettingsStore,
    FakeFileStore,
    FakeMemoryStore,
    () => settings,
    (value: unknown) =>
      typeof (value as { register?: unknown } | undefined)?.register === 'function',
    () => home,
    'channel-pack',
    {},
    { env: options.env ?? {} },
  )

  const logger = {
    info: (message: string) => log.push(`info: ${message}`),
    warn: (message: string) => log.push(`warn: ${message}`),
  }
  const store = loaded.createChannelPackStore({ logger, get: (key: string) => (key === 'settings' ? settings : undefined) })
  return { store, built, writes, log }
}

const registerShim = { register: (_namespace: string, _schema: unknown) => ({}) }

describe('createChannelPackStore picks one backend', () => {
  it('explicit DSH_CHANNEL_PACK_STATE_DIR wins with FileStore, without touching settings', () => {
    const result = harness({
      settings: registerShim,
      settingsAccounts: 3,
      files: { 'state.json': JSON.stringify({ accounts: [{}, {}] }) },
      env: { DSH_CHANNEL_PACK_STATE_DIR: '/other' },
    })
    expect(result.store.kind).toBe('file')
    expect(result.built).toEqual(['file'])
  })

  it('no register (native new host) reads state.json', () => {
    const result = harness({
      files: { 'state.json': JSON.stringify({ accounts: [{}] }) },
    })
    expect(result.store.kind).toBe('file')
  })

  it('no register and no file still uses FileStore (which bootstraps from credentials)', () => {
    const result = harness({ files: {} })
    expect(result.store.kind).toBe('file')
    expect(result.log.join('\n')).toContain('后端: file')
  })

  it('register present but empty namespace, non-empty state.json → FileStore with a warning', () => {
    const result = harness({
      settings: registerShim,
      settingsAccounts: 0,
      files: { 'state.json': JSON.stringify({ accounts: [{}, {}] }) },
    })
    expect(result.store.kind).toBe('file')
    expect(result.log.join('\n')).toContain('回退 FileStore')
  })

  it('non-empty SettingsStore is kept, and a duplicate state.json only warns', () => {
    const result = harness({
      settings: registerShim,
      settingsAccounts: 2,
      files: { 'state.json': JSON.stringify({ accounts: [{}, {}, {}] }) },
    })
    expect(result.store.kind).toBe('settings')
    const output = result.log.join('\n')
    expect(output).toContain('唯一权威')
    expect(output).toContain('后端: settings')
    expect(output).toContain('账号 2')
  })

  it('non-empty SettingsStore with no state.json stays on settings', () => {
    const result = harness({ settings: registerShim, settingsAccounts: 1, files: {} })
    expect(result.store.kind).toBe('settings')
  })

  it('both empty keeps SettingsStore for a genuinely old host', () => {
    const result = harness({ settings: registerShim, settingsAccounts: 0, files: {} })
    expect(result.store.kind).toBe('settings')
  })

  it('a corrupt state.json is reported and never overwritten', () => {
    const result = harness({
      settings: registerShim,
      settingsAccounts: 0,
      files: { 'state.json': '{"accounts": [' },
    })
    expect(result.store.kind).toBe('memory')
    expect(result.log.join('\n')).toContain('损坏')
    expect(result.writes).toBe(0)
  })

  it('a structurally invalid state.json never falls back to SettingsStore', () => {
    const result = harness({
      settings: registerShim,
      settingsAccounts: 3,
      files: { 'state.json': JSON.stringify({ accounts: 'unexpected' }) },
    })
    expect(result.store.kind).toBe('memory')
    expect(result.log.join('\n')).toContain('损坏')
    expect(result.writes).toBe(0)
  })

  it('an unreadable file is isolated to memory even with a populated SettingsStore', () => {
    const denied = new Error('EACCES') as NodeJS.ErrnoException
    denied.code = 'EACCES'
    const result = harness({
      settings: registerShim,
      settingsAccounts: 2,
      files: { 'state.json': denied },
    })
    expect(result.store.kind).toBe('memory')
    expect(result.log.join('\n')).toContain('损坏')
  })

  it('a corrupt file is refused even without register', () => {
    const result = harness({ files: { 'state.json': 'not json' } })
    expect(result.store.kind).toBe('memory')
  })

  it('an unreadable file (permissions) is treated as corrupt', () => {
    const result = harness({
      files: { 'state.json': new Error('EACCES') },
    })
    expect(result.store.kind).toBe('memory')
    expect(result.log.join('\n')).toContain('损坏')
  })

  it('never persists identifiers or tokens in diagnostics', () => {
    const result = harness({
      settings: registerShim,
      settingsAccounts: 2,
      files: { 'state.json': JSON.stringify({ accounts: [{}, {}] }) },
    })
    const output = result.log.join('\n')
    expect(output).not.toMatch(/token|secret|cookie|@/iu)
    expect(output).toMatch(/后端/iu)
  })

  it('constructs only the backend it returns', () => {
    const file = harness({
      settings: registerShim,
      settingsAccounts: 0,
      files: { 'state.json': JSON.stringify({ accounts: [{}] }) },
    })
    expect(file.store.kind).toBe('file')
    expect(file.built.filter(kind => kind === 'file')).toHaveLength(1)
    expect(file.built).not.toContain('memory')

    const settings = harness({ settings: registerShim, settingsAccounts: 1, files: {} })
    expect(settings.store.kind).toBe('settings')
    expect(settings.built).not.toContain('file')
    expect(settings.built).not.toContain('memory')
  })
})

describe('decideChannelPackBackend matrix', () => {
  const factory = new Function(
    `${block.slice(
      block.indexOf('function decideChannelPackBackend(input) {'),
      block.indexOf('function createChannelPackStore(ctx) {'),
    )}\nreturn decideChannelPackBackend;`,
  ) as () => (input: unknown) => Decision
  const decide = factory()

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

describe('probeChannelPackStateFile', () => {
  const probeFactory = new Function(
    'readFileSync',
    `${block}\nreturn probeChannelPackStateFile;`,
  ) as (read: (path: string) => string) => (path: string | undefined) => ProbeFile

  function fsError(code: string): NodeJS.ErrnoException {
    const error = new Error(code) as NodeJS.ErrnoException
    error.code = code
    return error
  }

  function probeWith(files: Record<string, string | NodeJS.ErrnoException>): (path: string | undefined) => ProbeFile {
    return probeFactory((path: string) => {
      const value = files[path]
      if (value === undefined) throw fsError('ENOENT')
      if (typeof value !== 'string') throw value
      return value
    })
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
