/**
 * P4 tests for one-way `local -> Magpie` account handoff state machine & thin route.
 * Every test runs against in-memory spy ports and/or a loopback-only (127.0.0.1) fake HTTP server.
 * ZERO real credentials, ZERO real DSH/Magpie processes, ZERO upstream revoke/logout calls.
 */
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  HANDOFF_GRACE_PERIOD_MS,
  HANDOFF_PERMISSION_POLICY,
  LOCAL_SNAPSHOT_FILE_RE,
  MigrationHandoffError,
  createMigrationHandoff,
  createMigrationHandoffRouteHandler,
  isHandoffFrozenAccount,
  resetHandoffFrozenRegistryForTests,
  createRegistryLocalStatePort,
  type FrozenHandoffRecord,
  type HandoffCandidateAccount,
  type HandoffFsPort,
} from '../src/backend/migration-handoff.ts'
import { MagpieControlError, type ImportReceipt } from '../src/backend/magpie-client.ts'
import { POOL_MAGPIE_MIGRATION_HANDOFF_PATH } from '../src/status-paths.ts'

const T0 = Date.parse('2026-12-30T00:00:00.000Z')

function candidate(id: string, extra: Partial<HandoffCandidateAccount> = {}): HandoffCandidateAccount {
  return {
    id,
    provider: 'workbuddy',
    label: `Account ${id}`,
    snapshotFileName: `${id.padEnd(8, '0').replace(/[^a-f0-9]/gu, 'a').slice(0, 8)}.info`,
    ...extra,
  }
}

interface HarnessOptions {
  runMode?: () => string
  controlUrl?: () => string
  receipts?: (items: readonly Record<string, unknown>[]) => ImportReceipt[]
  confirmHealthy?: (entry: FrozenHandoffRecord) => Promise<boolean> | boolean
  openSessionImpl?: () => Promise<{ importToken: string; expiresAt: string; ttlMs: number }>
  importImpl?: (token: string, items: readonly Record<string, unknown>[]) => Promise<ImportReceipt[]>
  initialFiles?: Record<string, string>
  fsFailOnWrite?: (file: string) => boolean
  extraBridgeProps?: Record<string, unknown>
  extraLocalProps?: Record<string, unknown>
}

function makeHarness(opts: HarnessOptions = {}) {
  let clock = T0
  const files = new Map<string, string>(Object.entries(opts.initialFiles ?? {}))
  const log = {
    ensureDir: [] as Array<{ dir: string; mode: number }>,
    writeFile: [] as Array<{ file: string; content: string; mode: number }>,
    unlink: [] as string[],
    freeze: [] as string[],
    removeFromPool: [] as string[],
    openSession: 0,
    importAccounts: [] as Array<{ token: string; items: Record<string, unknown>[] }>,
    confirmHealthy: [] as string[],
  }

  // In-memory spy FS: never touches real disk.
  const fsPort: HandoffFsPort & { revoke?: unknown } = {
    async ensureDir(dir, mode) { log.ensureDir.push({ dir, mode }) },
    async readFile(file) { return files.has(file) ? files.get(file)! : null },
    async writeFile(file, content, mode) {
      log.writeFile.push({ file, content, mode })
      if (opts.fsFailOnWrite?.(file)) throw new Error(`injected write failure for ${file}`)
      files.set(file, content)
    },
    async unlinkFile(file) {
      log.unlink.push(file)
      files.delete(file)
    },
  }

  const bridgePort = {
    async openImportSession() {
      log.openSession += 1
      if (opts.openSessionImpl) return await opts.openSessionImpl()
      return { importToken: 'mock-one-time-import-token-123', expiresAt: new Date(clock + 90_000).toISOString(), ttlMs: 90_000 }
    },
    async importAccounts(token: string, items: readonly Record<string, unknown>[]) {
      log.importAccounts.push({ token, items: items.map((i) => ({ ...i })) })
      if (opts.importImpl) return await opts.importImpl(token, items)
      if (opts.receipts) return opts.receipts(items)
      return items.map((i) => ({ sourceAccountId: String(i.sourceAccountId), magpieAccountId: `m-${String(i.sourceAccountId)}`, outcome: 'imported' as const }))
    },
    async confirmManagedHealthy(entry: FrozenHandoffRecord) {
      log.confirmHealthy.push(entry.sourceAccountId)
      if (opts.confirmHealthy) return await opts.confirmHealthy(entry)
      return true
    },
    ...(opts.extraBridgeProps ?? {}),
  }

  const localPort = {
    async freeze(id: string) { log.freeze.push(id) },
    isFrozen(id: string) { return log.freeze.includes(id) },
    async removeFromPool(id: string) { log.removeFromPool.push(id) },
    ...(opts.extraLocalProps ?? {}),
  }

  const machine = createMigrationHandoff({
    dataDir: 'C:\\FakeDSH\\.xdpool',
    getRunMode: opts.runMode ?? (() => 'local'),
    getControlUrl: opts.controlUrl ?? (() => 'http://127.0.0.1:3477'),
    bridge: bridgePort,
    local: localPort,
    fs: fsPort,
    now: () => clock,
  })

  const expectedIgnoredPath = 'C:/FakeDSH/.xdpool/ignored.json'

  function assertStrictFsAllowlist() {
    // No `.info` file was EVER written; no non-allowlisted file written.
    for (const w of log.writeFile) {
      const norm = w.file.replace(/\\/g, '/')
      expect(norm.startsWith('C:/FakeDSH/.xdpool/')).toBe(true)
      expect(norm.endsWith('.info')).toBe(false)
      const okBackup = norm.startsWith('C:/FakeDSH/.xdpool/handoff-backup/') && norm.endsWith('.json')
      const okIgnored = norm === expectedIgnoredPath
      expect(okBackup || okIgnored, `unexpected write path ${w.file}`).toBe(true)
      expect(w.mode).toBe(0o600)
    }
    for (const u of log.unlink) {
      const norm = u.replace(/\\/g, '/')
      expect(norm.startsWith('C:/FakeDSH/.xdpool/')).toBe(true)
      const base = norm.slice(norm.lastIndexOf('/') + 1)
      expect(LOCAL_SNAPSHOT_FILE_RE.test(base), `unexpected unlink target ${base}`).toBe(true)
      expect(norm.slice(0, norm.lastIndexOf('/'))).toBe('C:/FakeDSH/.xdpool')
    }
    for (const d of log.ensureDir) {
      expect(d.mode).toBe(0o700)
      expect(d.dir.replace(/\\/g, '/').startsWith('C:/FakeDSH/.xdpool')).toBe(true)
    }
  }

  return {
    machine, log, files, fsPort,
    advanceMs(ms: number) { clock += ms },
    expectedIgnoredPath,
    assertStrictFsAllowlist,
  }
}

afterEach(() => {
  resetHandoffFrozenRegistryForTests()
})

describe('P4 单向 local→Magpie 迁出状态机：完整生命周期与权限策略', () => {
  it('全流程：仅 imported / merged_existing 立即冻结并写私有备份；72h 前绝不清除；72h 且健康确认后才本地清理并写 purgedAt 墓碑', async () => {
    const initialIgnored = JSON.stringify({
      accounts: [
        { id: 'legacy-purged', label: 'Old Purged', ignoredAt: '2026-01-01T00:00:00.000Z', purgedAt: '2026-01-02T00:00:00.000Z' },
        { id: 'legacy-ignored', label: 'Old Ignored', ignoredAt: '2026-02-01T00:00:00.000Z', region: 'cn' },
      ],
    }, null, 2)
    // Pre-seed ignored.json in normalized path (`normalizeSlashes` turns `\` into `/`).
    const h = makeHarness({
      initialFiles: { 'C:/FakeDSH/.xdpool/ignored.json': initialIgnored },
      confirmHealthy: () => healthySwitch.value,
    })
    const healthySwitch = { value: false }
    const accounts = [
      candidate('aaaabbbb', { label: 'Alpha', region: 'cn' }),
      candidate('ccccdddd', { label: 'Beta' }),
      candidate('eeee1111', { label: 'Gamma', snapshotFileName: 'workbuddy-desktop.info' }), // hostile/external name must never be deleted
    ]

    const report = await h.machine.startHandoff({ accounts })
    expect(report.ok).toBe(true)
    expect(report.counts).toEqual({ requested: 3, succeeded: 3, failed: 0, noReceipt: 0, frozenNow: 3 })
    expect(report.frozenIds).toEqual(['aaaabbbb', 'ccccdddd', 'eeee1111'])
    expect(h.log.openSession).toBe(1)
    expect(h.log.importAccounts).toHaveLength(1)
    expect(h.log.importAccounts[0]!.token).toBe('mock-one-time-import-token-123')
    expect(h.log.freeze).toEqual(['aaaabbbb', 'ccccdddd', 'eeee1111'])
    expect(h.machine.isFrozen('aaaabbbb')).toBe(true)

    // Private backup files exist for all three frozen accounts.
    const backupsBefore = [...h.files.keys()].filter((p) => p.startsWith('C:/FakeDSH/.xdpool/handoff-backup/') && !p.endsWith('journal.json'))
    expect(backupsBefore).toHaveLength(3)
    h.assertStrictFsAllowlist()

    // 1) 72h - 1ms: sweep must purge NOTHING, not even call confirmHealthy, not touch ignored.json or unlink.
    h.advanceMs(HANDOFF_GRACE_PERIOD_MS - 1)
    const beforeWrites = h.log.writeFile.filter((w) => w.file === h.expectedIgnoredPath).length
    const beforeUnlink = h.log.unlink.length
    const earlySweep = await h.machine.purgeExpired()
    expect(earlySweep.purgedIds).toEqual([])
    expect(h.log.confirmHealthy).toHaveLength(0)
    expect(h.log.unlink.length).toBe(beforeUnlink)
    expect(h.log.removeFromPool).toEqual([])
    expect(h.log.writeFile.filter((w) => w.file === h.expectedIgnoredPath).length).toBe(beforeWrites)
    expect(h.machine.status().purgedCount).toBe(0)

    // 2) At >=72h but Magpie health NOT confirmed -> still zero cleanup.
    h.advanceMs(2)
    const blockedSweep = await h.machine.purgeExpired()
    expect(blockedSweep.purgedIds).toEqual([])
    expect(blockedSweep.skipped.map((s) => s.reason)).toEqual(['MAGPIE_HOSTING_NOT_CONFIRMED', 'MAGPIE_HOSTING_NOT_CONFIRMED', 'MAGPIE_HOSTING_NOT_CONFIRMED'])
    expect(h.log.unlink).toHaveLength(0)
    expect(h.log.removeFromPool).toEqual([])

    // 3) At >=72h AND Magpie healthy/hosting -> pure local cleanup ONLY.
    healthySwitch.value = true
    const doneSweep = await h.machine.purgeExpired()
    expect(doneSweep.purgedIds).toEqual(['aaaabbbb', 'ccccdddd', 'eeee1111'])
    expect(doneSweep.skipped).toEqual([])
    expect(h.log.removeFromPool).toEqual(['aaaabbbb', 'ccccdddd', 'eeee1111'])
    // Only 8-hex snapshot files of aaaabbbb / ccccdddd were unlinked; eeee1111's external name was dropped at intake:
    expect(h.log.unlink.sort()).toEqual([
      'C:/FakeDSH/.xdpool/aaaabbbb.info',
      'C:/FakeDSH/.xdpool/ccccdddd.info',
    ].sort())
    expect(h.log.unlink.some((p) => p.includes('workbuddy-desktop.info'))).toBe(false)

    // Tombstones written with purgedAt; pre-existing ignored.json rows and purgedAt preserved verbatim.
    const ignoredWritten = [...h.files.entries()].find(([k]) => k.endsWith('/ignored.json'))
    expect(ignoredWritten).toBeDefined()
    const parsed = JSON.parse(ignoredWritten![1]) as { accounts: Array<Record<string, unknown>> }
    const byId = new Map(parsed.accounts.map((r) => [String(r.id), r]))
    expect(byId.get('legacy-purged')).toMatchObject({ purgedAt: '2026-01-02T00:00:00.000Z' })
    expect(byId.get('legacy-ignored')!.purgedAt).toBeUndefined()
    for (const id of ['aaaabbbb', 'ccccdddd', 'eeee1111']) {
      expect(typeof byId.get(id)?.purgedAt).toBe('string')
    }

    // Permission policy metadata is explicit:
    expect(report.permissionPolicy.dirMode).toBe(0o700)
    expect(report.permissionPolicy.fileMode).toBe(0o600)
    expect(HANDOFF_PERMISSION_POLICY.win32).toMatch(/ACL|当前 Windows 用户|SID/u)
    expect(HANDOFF_PERMISSION_POLICY.posix).toContain('0o700')
    expect(HANDOFF_PERMISSION_POLICY.posix).toContain('0o600')
    h.assertStrictFsAllowlist()
  })

  it('重复 start 与重复 sweep 幂等：已 tracked 账号不会重复导入或重复写墓碑，已写 purgedAt 不被改写', async () => {
    const h = makeHarness()
    await h.machine.startHandoff({ accounts: [candidate('aaaaaaaa'), candidate('bbbbbbbb')] })
    const again = await h.machine.startHandoff({ accounts: [candidate('aaaaaaaa'), candidate('bbbbbbbb'), candidate('cccccccc')] })
    // cccccccc was not previously tracked so it IS imported; the other two are skipped without a second freeze for them.
    expect(h.log.freeze).toEqual(['aaaaaaaa', 'bbbbbbbb', 'cccccccc'])
    void again

    h.advanceMs(HANDOFF_GRACE_PERIOD_MS + 1000)
    await h.machine.purgeExpired()
    const firstIgnored = JSON.parse(h.files.get(h.expectedIgnoredPath)!) as { accounts: Array<{ id: string; purgedAt: string }> }
    const firstStamp = firstIgnored.accounts.find((r) => r.id === 'aaaaaaaa')!.purgedAt
    h.advanceMs(60_000)
    const secondSweep = await h.machine.purgeExpired()
    expect(secondSweep.purgedIds).toEqual([])
    const secondIgnored = JSON.parse(h.files.get(h.expectedIgnoredPath)!) as { accounts: Array<{ id: string; purgedAt: string }> }
    expect(secondIgnored.accounts.find((r) => r.id === 'aaaaaaaa')!.purgedAt).toBe(firstStamp)
    h.assertStrictFsAllowlist()
  })
})

describe('P4 六条铁律逐项专测', () => {
  it('铁律 1：上游 revoke / logout 调用次数恒为 0（端口契约无该方法，且探测属性从未被调用）', async () => {
    const revokeSpy = vi.fn()
    const logoutSpy = vi.fn()
    const h = makeHarness({
      extraBridgeProps: { revoke: revokeSpy, logout: logoutSpy, authRevoke: revokeSpy },
      extraLocalProps: { revoke: revokeSpy, logout: logoutSpy },
      receipts: (items) => items.map((it, i) => ({
        sourceAccountId: String(it.sourceAccountId),
        outcome: i % 2 === 0 ? 'imported' : 'merged_existing',
      })),
    })
    await h.machine.startHandoff({ accounts: [candidate('a0000001'), candidate('a0000002'), candidate('a0000003')] })
    h.advanceMs(HANDOFF_GRACE_PERIOD_MS + 10_000)
    await h.machine.purgeExpired()
    expect(revokeSpy.mock.calls.length).toBe(0)
    expect(logoutSpy.mock.calls.length).toBe(0)
  })

  it('铁律 2：外部共享文件（workbuddy-desktop.info / 非 8hex.info / 目录外路径）写与删操作次数恒为 0', async () => {
    const h = makeHarness({
      receipts: (items) => items.map((i) => ({ sourceAccountId: String(i.sourceAccountId), outcome: 'imported' })),
    })
    const hostileNames = ['workbuddy-desktop.info', 'ABCDEF12.info', 'abc.info', '../outside-deadbeef.info', 'C:\\Windows\\evil.info']
    const accounts = [
      candidate('11111111', { snapshotFileName: hostileNames[0] }),
      candidate('22222222', { snapshotFileName: hostileNames[1] }),
      candidate('33333333', { snapshotFileName: hostileNames[2] }),
      candidate('44444444', { snapshotFileName: hostileNames[3] }),
      candidate('55555555', { snapshotFileName: hostileNames[4] }),
      candidate('66666666', { snapshotFileName: 'abcdef12.info' }), // only legitimate one
    ]
    await h.machine.startHandoff({ accounts })
    h.advanceMs(HANDOFF_GRACE_PERIOD_MS)
    await h.machine.purgeExpired()

    h.assertStrictFsAllowlist()
    // Explicit direct counts for external shared filenames:
    const externalWrites = h.log.writeFile.filter((w) => !w.file.includes('/handoff-backup/') && !w.file.endsWith('/ignored.json'))
    const externalUnlinks = h.log.unlink.filter((u) => !LOCAL_SNAPSHOT_FILE_RE.test(u.split('/').pop()!))
    expect(externalWrites).toHaveLength(0)
    expect(externalUnlinks).toHaveLength(0)
    expect(h.log.unlink).toEqual(['C:/FakeDSH/.xdpool/abcdef12.info'])
    expect(h.log.writeFile.some((w) => w.file.toLowerCase().includes('workbuddy-desktop.info'))).toBe(false)
  })

  it('铁律 3：半失败场景「5 个成功 3 个失败 2 个未回执」只冻结并清理成功子集，失败/未决账号分毫不动', async () => {
    const accounts = Array.from({ length: 10 }, (_, i) => candidate(`b${i.toString(16)}000000`.slice(0, 8), { snapshotFileName: `b${i}0000000`.slice(0, 8).replace(/[^0-9a-f]/g, 'a') + '.info' }))
    // Use explicit clean 8-hex snapshot names so test expectations are crystal clear:
    for (let i = 0; i < 10; i++) accounts[i]!.snapshotFileName = `${(0x10000000 + i).toString(16)}.info`

    const outcomes = [
      'imported', 'imported', 'imported', 'imported', 'merged_existing', // 5 succeeded
      'failed', 'failed', 'failed', // 3 failed (indices 5,6,7)
      // indices 8, 9 omitted entirely from Bridge receipts -> 2 unreported
    ] as const

    const h = makeHarness({
      receipts: (items) => items.slice(0, 8).map((it, idx) => ({
        sourceAccountId: String(it.sourceAccountId),
        outcome: outcomes[idx]!,
        ...(outcomes[idx] === 'failed' ? { reasonCode: 'MOCK_UPSTREAM_REJECT' } : { magpieAccountId: `mg-${String(it.sourceAccountId)}` }),
      })),
    })

    const report = await h.machine.startHandoff({ accounts })
    expect(report.counts).toEqual({ requested: 10, succeeded: 5, failed: 3, noReceipt: 2, frozenNow: 5 })
    const successIds = accounts.slice(0, 5).map((a) => a.id)
    const untouchedIds = accounts.slice(5).map((a) => a.id)
    expect(report.frozenIds).toEqual(successIds)
    expect(report.failedIds).toEqual(accounts.slice(5, 8).map((a) => a.id))
    expect(report.noReceiptIds).toEqual(accounts.slice(8).map((a) => a.id))
    expect(h.log.freeze.sort()).toEqual([...successIds].sort())
    for (const id of untouchedIds) expect(h.machine.isFrozen(id)).toBe(false)

    // Advance past 72h and healthy=true -> ONLY success subset gets purged:
    h.advanceMs(HANDOFF_GRACE_PERIOD_MS + 3_600_000)
    const sweep = await h.machine.purgeExpired()
    expect(sweep.purgedIds.sort()).toEqual([...successIds].sort())
    expect(sweep.skipped).toEqual([])
    expect(h.log.removeFromPool.sort()).toEqual([...successIds].sort())

    const unlinkedNames = h.log.unlink.map((p) => p.split('/').pop()).sort()
    expect(unlinkedNames).toEqual(accounts.slice(0, 5).map((a) => a.snapshotFileName).sort())
    const ignoredRaw = h.files.get(h.expectedIgnoredPath)!
    const ignored = JSON.parse(ignoredRaw) as { accounts: Array<{ id: string }> }
    const ignoredIds = ignored.accounts.map((a) => a.id).sort()
    expect(ignoredIds).toEqual([...successIds].sort())
    for (const id of untouchedIds) expect(ignoredRaw.includes(`"${id}"`)).toBe(false)
    h.assertStrictFsAllowlist()
  })

  it('铁律 4：未到 72h 或 Magpie 未确认健康时绝不执行到期物理清除（时钟精确边界与状态切换）', async () => {
    const h = makeHarness({ confirmHealthy: () => false })
    await h.machine.startHandoff({ accounts: [candidate('abcdabcd', { snapshotFileName: 'abcdabcd.info' })] })
    // 71h59m59.999s:
    h.advanceMs(HANDOFF_GRACE_PERIOD_MS - 1)
    await h.machine.purgeExpired()
    expect(h.log.unlink).toHaveLength(0)
    expect(h.log.removeFromPool).toHaveLength(0)

    // Exact 72h boundary but unhealthy:
    h.advanceMs(1)
    await h.machine.purgeExpired()
    expect(h.log.unlink).toHaveLength(0)
    expect(h.log.confirmHealthy).toEqual(['abcdabcd'])

    // Also test confirmManagedHealthy throwing -> treated as unconfirmed, zero deletion:
    const hThrow = makeHarness({ confirmHealthy: () => { throw new Error('network down') } })
    await hThrow.machine.startHandoff({ accounts: [candidate('abcdabcd', { snapshotFileName: 'abcdabcd.info' })] })
    hThrow.advanceMs(HANDOFF_GRACE_PERIOD_MS)
    await hThrow.machine.purgeExpired()
    expect(hThrow.log.unlink).toHaveLength(0)
    expect(hThrow.log.removeFromPool).toHaveLength(0)
  })

  it('铁律 5a：非 local 模式直接拒绝触发，且不调用任何 import/freeze/fs 写端口', async () => {
    for (const badMode of ['magpie', 'degraded-magpie', 'magpie-mode']) {
      const h = makeHarness({ runMode: () => badMode })
      await expect(h.machine.startHandoff({ accounts: [candidate('aaaaaaaa')] })).rejects.toMatchObject({
        name: 'MigrationHandoffError',
        code: 'MIGRATION_REQUIRES_LOCAL_MODE',
        httpStatus: 403,
      })
      expect(h.log.openSession).toBe(0)
      expect(h.log.importAccounts).toHaveLength(0)
      expect(h.log.freeze).toHaveLength(0)
      expect(h.log.writeFile).toHaveLength(0)
      expect(h.log.unlink).toHaveLength(0)
    }
  })

  it('铁律 5b：远端 / 非回环 controlUrl（含 https 回环、userinfo、局域网 IP）一律拒绝且不触碰 Bridge import 端口', async () => {
    const badUrls = [
      'http://192.168.1.50:3477',
      'http://10.0.0.8:3477',
      'https://bridge.example.com',
      'https://127.0.0.1:3477',
      'http://user:pass@127.0.0.1:3477',
      'file:///C:/bridge',
    ]
    for (const url of badUrls) {
      const h = makeHarness({ controlUrl: () => url })
      await expect(h.machine.startHandoff({ accounts: [candidate('aaaaaaaa')] })).rejects.toMatchObject({
        code: 'NON_LOOPBACK_CONTROL_URL',
        httpStatus: 400,
      })
      expect(h.log.openSession).toBe(0)
      expect(h.log.importAccounts).toHaveLength(0)
      expect(h.log.freeze).toHaveLength(0)
      expect(h.log.writeFile).toHaveLength(0)
    }

    for (const okUrl of ['http://localhost:3477', 'http://127.0.0.1:3477', 'http://[::1]:3477']) {
      const h = makeHarness({ controlUrl: () => okUrl })
      const res = await h.machine.startHandoff({ accounts: [candidate('aaaaaaaa')] })
      expect(res.ok).toBe(true)
      expect(h.log.freeze).toEqual(['aaaaaaaa'])
    }
  })

  it('铁律 5c：Bridge import 整批抛错或并发重复触发时，绝不产生半吊子本地冻结或文件清除', async () => {
    const h = makeHarness({
      importImpl: async () => { throw new MagpieControlError('UPSTREAM_PARTIAL', 'upstream failed mid-batch', 502) },
    })
    await expect(h.machine.startHandoff({ accounts: [candidate('aaaaaaaa'), candidate('bbbbbbbb')] })).rejects.toBeInstanceOf(MagpieControlError)
    expect(h.log.freeze).toHaveLength(0)
    expect(h.log.unlink).toHaveLength(0)
    expect(h.log.writeFile).toHaveLength(0)

    // Concurrent single-flight guard on start:
    let releaseImport!: (receipts: ImportReceipt[]) => void
    const gate = new Promise<ImportReceipt[]>((resolve) => { releaseImport = resolve })
    const h2 = makeHarness({ importImpl: () => gate })
    const first = h2.machine.startHandoff({ accounts: [candidate('aaaaaaaa')] })
    await expect(h2.machine.startHandoff({ accounts: [candidate('bbbbbbbb')] })).rejects.toMatchObject({ code: 'MIGRATION_IN_PROGRESS' })
    releaseImport([{ sourceAccountId: 'aaaaaaaa', outcome: 'imported' }])
    await first
    expect(h2.log.freeze).toEqual(['aaaaaaaa'])
  })

  it('铁律 6：私有备份写入显式传入目录 0o700 / 文件 0o600，且端口 spy 验证权限参数全部符合策略', async () => {
    const ensureSpy = vi.fn(async (_dir: string, _mode: number) => {})
    const writeSpy = vi.fn(async (_file: string, _content: string, _mode: number) => {})
    const base = makeHarness({ fsFailOnWrite: () => false })
    const customFs: HandoffFsPort = {
      ensureDir: ensureSpy,
      readFile: (f) => base.fsPort.readFile(f),
      writeFile: writeSpy,
      unlinkFile: base.fsPort.unlinkFile,
    }
    const machine = createMigrationHandoff({
      dataDir: '/tmp/dsh-xdpool-private',
      getRunMode: () => 'local',
      getControlUrl: () => 'http://127.0.0.1:3477',
      bridge: {
        openImportSession: async () => ({ importToken: 'tok', expiresAt: new Date(T0 + 90_000).toISOString(), ttlMs: 90_000 }),
        importAccounts: async (_t, items) => items.map((i) => ({ sourceAccountId: String(i.sourceAccountId), outcome: 'imported' as const })),
        confirmManagedHealthy: async () => true,
      },
      local: { freeze: () => {}, isFrozen: () => true, removeFromPool: () => {} },
      fs: customFs,
      now: () => T0,
    })
    await machine.startHandoff({ accounts: [candidate('deadbeef')] })
    expect(ensureSpy.mock.calls.length).toBeGreaterThan(0)
    expect(writeSpy.mock.calls.length).toBeGreaterThanOrEqual(2) // per-account backup + journal
    for (const call of ensureSpy.mock.calls) expect(call[1]).toBe(0o700)
    for (const call of writeSpy.mock.calls) expect(call[2]).toBe(0o600)
    expect(writeSpy.mock.calls.every((c) => typeof c[0] === 'string' && !String(c[0]).endsWith('.info'))).toBe(true)
  })

  it('模块级冻结注册表端口：freeze 后 `isHandoffFrozenAccount` 立即为 true，清理后仍保持冻结永不回池', async () => {
    const port = createRegistryLocalStatePort()
    await port.freeze('acct-1')
    expect(port.isFrozen('acct-1')).toBe(true)
    expect(isHandoffFrozenAccount('acct-1')).toBe(true)
    await port.removeFromPool('acct-1')
    expect(isHandoffFrozenAccount('acct-1')).toBe(true)
    expect(isHandoffFrozenAccount('acct-2')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Thin route integration over real loopback HTTP (127.0.0.1 only)
// ---------------------------------------------------------------------------

function requestRaw(url: string, options: { method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; body: Record<string, any> }> {
  const u = new URL(url)
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method: options.method ?? 'GET',
      headers: options.headers ?? {},
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let body: Record<string, any> = {}
        try { body = JSON.parse(text) } catch { body = { raw: text } }
        resolve({ status: res.statusCode ?? 0, body })
      })
    })
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

describe('P4 薄路由：仅 local 模式 + 仅回环 Host/Origin 可触发', () => {
  let server: Server | undefined

  afterEach(async () => {
    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        server!.close(() => resolve())
        server!.closeAllConnections()
      })
      server = undefined
    }
  })

  async function startRouteServer(h: ReturnType<typeof makeHarness>, modeRef: { mode: string }): Promise<string> {
    const handler = createMigrationHandoffRouteHandler({ machine: h.machine, getRunMode: () => modeRef.mode })
    server = createServer((req, res) => { void handler(req, res) })
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject)
      server!.listen(0, '127.0.0.1', () => resolve())
    })
    const port = (server.address() as AddressInfo).port
    return `http://127.0.0.1:${port}${POOL_MAGPIE_MIGRATION_HANDOFF_PATH}`
  }

  it('路由前缀常量正确；非 local 模式返回 403；伪造非回环 Host/Origin 返回 403；local 回环可 start/sweep 且响应不含 importToken', async () => {
    expect(POOL_MAGPIE_MIGRATION_HANDOFF_PATH).toBe('/dsh-xdpool/magpie/migration/handoff')
    const h = makeHarness({ receipts: (items) => items.map((it) => ({ sourceAccountId: String(it.sourceAccountId), outcome: 'imported' })) })
    const modeRef = { mode: 'magpie' }
    const url = await startRouteServer(h, modeRef)

    // Non-local mode POST -> 403 MIGRATION_REQUIRES_LOCAL_MODE
    const deniedMode = await requestRaw(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'start', accounts: [candidate('aaaaaaaa')] }),
    })
    expect(deniedMode.status).toBe(403)
    expect(deniedMode.body.code).toBe('MIGRATION_REQUIRES_LOCAL_MODE')
    expect(h.log.openSession).toBe(0)

    modeRef.mode = 'local'
    // Spoofed non-loopback Host header -> 403 (node:http.request sends exact Host)
    const spoofHost = await requestRaw(url, {
      method: 'POST',
      headers: { host: 'evil.example.com', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'start', accounts: [candidate('aaaaaaaa')] }),
    })
    expect(spoofHost.status).toBe(403)
    expect(spoofHost.body.code).toBe('FORBIDDEN_LOOPBACK_ONLY')
    expect(h.log.openSession).toBe(0)

    // Non-loopback Origin header -> 403
    const spoofOrigin = await requestRaw(url, {
      method: 'POST',
      headers: { origin: 'https://evil.example.com', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'start', accounts: [candidate('aaaaaaaa')] }),
    })
    expect(spoofOrigin.status).toBe(403)

    // Legit local request:
    const started = await requestRaw(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:8080' },
      body: JSON.stringify({ action: 'start', accounts: [candidate('aaaaaaaa'), candidate('bbbbbbbb')] }),
    })
    expect(started.status).toBe(200)
    expect(started.body.ok).toBe(true)
    expect(started.body.frozenIds).toEqual(['aaaaaaaa', 'bbbbbbbb'])
    expect(JSON.stringify(started.body)).not.toContain('mock-one-time-import-token-123')

    h.advanceMs(HANDOFF_GRACE_PERIOD_MS + 1000)
    const swept = await requestRaw(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'sweep' }),
    })
    expect(swept.status).toBe(200)
    expect(swept.body.purgedIds).toEqual(['aaaaaaaa', 'bbbbbbbb'])

    const getStatus = await requestRaw(url)
    expect(getStatus.status).toBe(200)
    expect(getStatus.body.status.purgedCount).toBe(2)
  })

  it('非回环 controlUrl 触发路由时返回 400 NON_LOOPBACK_CONTROL_URL，绝不触碰 import 端口', async () => {
    const h = makeHarness({ controlUrl: () => 'http://203.0.113.10:3477' })
    const modeRef = { mode: 'local' }
    const url = await startRouteServer(h, modeRef)
    const res = await requestRaw(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'start', accounts: [candidate('aaaaaaaa')] }),
    })
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('NON_LOOPBACK_CONTROL_URL')
    expect(h.log.openSession).toBe(0)
    expect(h.log.freeze).toHaveLength(0)
  })

  it('MigrationHandoffError 具备正确名称与状态码字段', () => {
    const e = new MigrationHandoffError('X', 'msg', 409)
    expect(e).toBeInstanceOf(Error)
    expect(e.name).toBe('MigrationHandoffError')
    expect(e.httpStatus).toBe(409)
  })
})
