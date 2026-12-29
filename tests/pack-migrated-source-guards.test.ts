/**
 * TS source guards replacing the retired standalone bundle-patch scripts:
 * - workbuddy auto-refresh suppression (src/refresh.ts + src/index.ts)
 * - #336 single authoritative channel-pack store backend selection (src/channel-pack-store.ts)
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MIGRATED_MARKERS } from '../scripts/lib/channel-pack-gate.mjs'
import {
  AUTO_REFRESH_SUPPRESSED_PROVIDERS,
  filterAutoRefreshTargets,
  runScheduledRefreshRound,
} from '../vendor/channel-pack/src/refresh.ts'
import {
  decideChannelPackBackend,
  probeChannelPackStateFile,
} from '../vendor/channel-pack/src/channel-pack-store.ts'

const indexTs = readFileSync(new URL('../vendor/channel-pack/src/index.ts', import.meta.url), 'utf8')
const refreshTs = readFileSync(new URL('../vendor/channel-pack/src/refresh.ts', import.meta.url), 'utf8')
const storeTs = readFileSync(new URL('../vendor/channel-pack/src/channel-pack-store.ts', import.meta.url), 'utf8')

afterEach(() => {
  vi.restoreAllMocks()
})

describe('workbuddy 自动刷新抑制（替代原 bundle 刷新脚本守卫）', () => {
  it('AUTO_REFRESH_SUPPRESSED_PROVIDERS 只包含 workbuddy', () => {
    expect(AUTO_REFRESH_SUPPRESSED_PROVIDERS.has('workbuddy')).toBe(true)
    expect(AUTO_REFRESH_SUPPRESSED_PROVIDERS.size).toBe(1)
  })

  it('filterAutoRefreshTargets 剔除 workbuddy，其余 12 个 provider 元组原引用原顺序保留', () => {
    const names = ['codearts', 'workbuddy', 'buddy', 'lobsterai', 'qoder', 'qodercn', 'trae', 'cline', 'loomy', 'raccoon', 'minimax', 'zcode', 'gemini']
    const targets = names.map(n => [n, async () => {}] as const)
    const filtered = filterAutoRefreshTargets(targets)
    expect(filtered).toHaveLength(12)
    expect(filtered.some(([tag]) => tag === 'workbuddy')).toBe(false)
    expect(filtered.map(([tag]) => tag)).toEqual(names.filter(n => n !== 'workbuddy'))
    for (const item of filtered) expect(targets).toContain(item)
  })

  it('runScheduledRefreshRound 跑其余 12 个 provider 各一次且绝不调用 workbuddy.refreshAll', async () => {
    const names = ['codearts', 'workbuddy', 'buddy', 'lobsterai', 'qoder', 'qodercn', 'trae', 'cline', 'loomy', 'raccoon', 'minimax', 'zcode', 'gemini']
    const spies = Object.fromEntries(names.map(n => [n, vi.fn(async () => {})])) as Record<string, ReturnType<typeof vi.fn>>
    const targets = filterAutoRefreshTargets(names.map(n => [n, spies[n]!] as const))
    const fakePool = { marker: 'fake-pool' }
    const warn = vi.fn()
    await runScheduledRefreshRound(targets, fakePool, warn)

    expect(spies['workbuddy']).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    for (const n of names.filter(x => x !== 'workbuddy')) {
      expect(spies[n]).toHaveBeenCalledTimes(1)
      expect(spies[n]).toHaveBeenCalledWith(fakePool)
    }
  })

  it('某个 provider 抛错只记 warn，不中断后续 provider 轮次；workbuddy 被过滤不执行', async () => {
    const a = vi.fn(async () => {})
    const b = vi.fn(async () => { throw new Error('boom') })
    const c = vi.fn(async () => {})
    const wb = vi.fn(async () => {})
    const warn = vi.fn()
    const targets = filterAutoRefreshTargets([
      ['buddy', a] as const,
      ['workbuddy', wb] as const,
      ['qoder', b] as const,
      ['trae', c] as const,
    ])
    await runScheduledRefreshRound(targets, {}, warn)
    expect(wb).not.toHaveBeenCalled()
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenCalledTimes(1)
    expect(c).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]![0])).toContain('boom')
  })

  it('index.ts 定时入口经 filterAutoRefreshTargets 过滤并用 runScheduledRefreshRound 执行，注册进 MIGRATED_MARKERS', () => {
    expect(indexTs).toContain('// [xdpool-migrated: wb-refresh-suppress]')
    expect(indexTs).toContain('filterAutoRefreshTargets<AccountPool>([')
    expect(indexTs).toContain('runScheduledRefreshRound(')
    expect(refreshTs).toContain('// [xdpool-migrated: wb-refresh-suppress]')
    expect(MIGRATED_MARKERS.some(e => e.id === 'wb-refresh-suppress')).toBe(true)
  })
})

describe('#336 单一权威 store 后端选择（替代原 bundle store 脚本守卫）', () => {
  it('decideChannelPackBackend 覆盖全部 6 条优先级分支与告警', () => {
    expect(decideChannelPackBackend({ explicit: true, hasRegister: false, file: { kind: 'ok', accounts: 2 } }))
      .toEqual({ backend: 'file', warnings: [] })
    const explicitCorrupt = decideChannelPackBackend({ explicit: true, hasRegister: true, settingsAccounts: 5, file: { kind: 'invalid', accounts: 0 } })
    expect(explicitCorrupt.backend).toBe('memory')
    expect(explicitCorrupt.warnings.length).toBe(1)

    const corrupted = decideChannelPackBackend({ explicit: false, hasRegister: true, settingsAccounts: 3, file: { kind: 'invalid', accounts: 0 } })
    expect(corrupted.backend).toBe('memory')
    expect(corrupted.warnings[0]).toContain('损坏')

    expect(decideChannelPackBackend({ explicit: false, hasRegister: false, settingsAccounts: 0, file: { kind: 'missing', accounts: 0 } }))
      .toEqual({ backend: 'file', warnings: [] })

    const bothNonEmpty = decideChannelPackBackend({ explicit: false, hasRegister: true, settingsAccounts: 3, file: { kind: 'ok', accounts: 2 } })
    expect(bothNonEmpty.backend).toBe('settings')
    expect(bothNonEmpty.warnings.join('\n')).toContain('settings')
    expect(decideChannelPackBackend({ explicit: false, hasRegister: true, settingsAccounts: 3, file: { kind: 'ok', accounts: 0 } }))
      .toEqual({ backend: 'settings', warnings: [] })

    const fallback = decideChannelPackBackend({ explicit: false, hasRegister: true, settingsAccounts: 0, file: { kind: 'ok', accounts: 2 } })
    expect(fallback.backend).toBe('file')
    expect(fallback.warnings.join('\n')).toContain('FileStore')

    expect(decideChannelPackBackend({ explicit: false, hasRegister: true, settingsAccounts: 0, file: { kind: 'missing', accounts: 0 } }))
      .toEqual({ backend: 'settings', warnings: [] })
    expect(decideChannelPackBackend({ explicit: false, hasRegister: true, settingsAccounts: 0, file: { kind: 'ok', accounts: 0 } }))
      .toEqual({ backend: 'settings', warnings: [] })
  })

  it('probeChannelPackStateFile 区分 unknown / missing / invalid / ok 且绝不写文件', () => {
    expect(probeChannelPackStateFile(undefined)).toEqual({ kind: 'unknown', accounts: 0 })
    const dir = mkdtempSync(join(tmpdir(), 'xdpool-store-probe-'))
    try {
      expect(probeChannelPackStateFile(join(dir, 'nope.json')).kind).toBe('missing')

      const badJson = join(dir, 'bad.json')
      writeFileSync(badJson, '{not json', 'utf8')
      expect(probeChannelPackStateFile(badJson).kind).toBe('invalid')

      const wrongShape = join(dir, 'shape.json')
      writeFileSync(wrongShape, JSON.stringify({ accounts: 'nope' }), 'utf8')
      expect(probeChannelPackStateFile(wrongShape).kind).toBe('invalid')

      const nullRoot = join(dir, 'null.json')
      writeFileSync(nullRoot, 'null', 'utf8')
      expect(probeChannelPackStateFile(nullRoot).kind).toBe('invalid')

      const okPath = join(dir, 'ok.json')
      writeFileSync(okPath, JSON.stringify({ accounts: [{ id: 'a' }, { id: 'b' }] }), 'utf8')
      expect(probeChannelPackStateFile(okPath)).toEqual({ kind: 'ok', accounts: 2 })

      const at = storeTs.indexOf('export function probeChannelPackStateFile(')
      const body = storeTs.slice(at, storeTs.indexOf('\n}\n', at))
      expect(body).toContain('readFileSync(path')
      expect(body).not.toContain('writeFileSync')
      expect(body).not.toContain('existsSync(')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('createChannelPackStore 调 decideChannelPackBackend 选定单一后端且不触发 .save(，注册进 MIGRATED_MARKERS', () => {
    expect(storeTs).toContain('// [xdpool-migrated: store-backend-336]')
    const at = storeTs.indexOf('export function createChannelPackStore(')
    expect(at).toBeGreaterThan(-1)
    const body = storeTs.slice(at, storeTs.indexOf('\n}\n', at))
    expect(body).toContain('probeChannelPackStateFile(')
    expect(body).toContain('decideChannelPackBackend(')
    expect(body).not.toContain('.save(')
    expect(MIGRATED_MARKERS.some(e => e.id === 'store-backend-336')).toBe(true)
  })
})
