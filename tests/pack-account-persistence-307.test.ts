/**
 * #307：合成的 cred-* 孤儿账号被 add/update/remove 写回 state.json，导致重复累积（B2 直测 TS 源码）。
 *
 * 测试口径（直测 TS）：
 * - `sanitizeAccounts` 直接 import 自 `vendor/channel-pack/src/channel-pack-store.ts`；
 * - `AccountPool` 的 `writeAccounts` / `addAccount` / `updateAccount` / `removeAccount` / `readAccounts` /
 *   `ensureLoaded` / `ensureOrphansLoaded` / `collectOrphanAccounts` 全部使用 `AccountPool.prototype` 上的
 *   **真实 TS 方法**（通过 `Object.create(AccountPool.prototype)` 实例化，只替换 `store.load` 与 `queueStoreSave`
 *   为内存计数与快照，隔离真实磁盘 state.json 写入）；
 * - 合成孤儿由真实 `collectOrphanAccounts` 从临时 `DSH_HOME/.credentials.yaml` 扫描合成（每个用例的 `orphans`
 *   参数会被写成对应 `.credentials.yaml` 行），不再用 `new Function` 切包或假类；
 * - `credentials.unset` 收到的 ref 使用真实 `@deepseek-ai/dsh-credentials` `credentialRef()` 的返回值
 *   （运行时即原 ref 字符串，如 `'TRAE_ACCOUNT_dead'`），因此 `unsetRefs` 断言对应为原 ref 字符串
 *   （旧切片 harness 人为注入 `'ref:' + name` 前缀，仅为 mock 约定，不影响业务断言）。
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sanitizeAccounts } from '../vendor/channel-pack/src/channel-pack-store.ts'
import { AccountPool } from '../vendor/channel-pack/src/account-pool.ts'

const root = join(import.meta.dirname, '..')
const tsPoolSource = readFileSync(join(root, 'vendor', 'channel-pack', 'src', 'account-pool.ts'), 'utf8')
const tsStoreSource = readFileSync(join(root, 'vendor', 'channel-pack', 'src', 'channel-pack-store.ts'), 'utf8')

interface Row { id: string; provider: string; credentialRef: string; nickname?: string; createdAt?: number; enabled?: boolean; refreshable?: boolean; modelRateLimits?: Record<string, number>; [key: string]: unknown }

interface TestPool {
  loaded: boolean
  orphanCache: Row[]
  cache: Row[]
  saved: Row[]
  unsetRefs: string[]
  writeAccounts(accounts: Row[], options?: { allowEmpty?: boolean }): Promise<void>
  addAccount(entry: Row): Promise<void>
  updateAccount(id: string, patch: Partial<Row>): Promise<void>
  removeAccount(id: string): Promise<void>
  readAccounts(): Row[]
}

const previousHome = process.env['DSH_HOME']
let home = ''
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'xdpool-307-'))
  process.env['DSH_HOME'] = home
})
afterAll(() => {
  if (previousHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = previousHome
})

function makePool(rows: Row[], orphans: Row[]): TestPool {
  // 把测试给定的孤儿条目写成真实 YAML 凭据行，由真实 `collectOrphanAccounts` 合成 `cred-*` 视图
  const credLines = orphans.map(o => {
    const ref = o.credentialRef
    const doc = JSON.stringify({ access_token: `tok-${o.id}`, refresh_token: `rt-${o.id}`, nickname: o.nickname ?? o.id })
    return `  ${ref}: '${doc}'`
  })
  writeFileSync(join(home, '.credentials.yaml'), `${credLines.join('\n')}\n`, 'utf8')

  const pool = Object.create(AccountPool.prototype) as TestPool & Record<string, unknown>
  pool['cache'] = []
  pool['modelCache'] = {}
  pool['gatewayEnabledCache'] = true
  pool['providerOrderCache'] = []
  pool['permanentLockCache'] = {}
  pool['loaded'] = false
  pool['orphanCache'] = undefined
  pool['orphanFingerprints'] = undefined
  pool['saved'] = []
  pool['unsetRefs'] = []
  pool['store'] = {
    kind: 'file',
    load: () => ({
      accounts: JSON.parse(JSON.stringify(rows)) as Row[],
      disabledModels: {},
      gatewayEnabled: true,
      providerOrder: [],
    }),
    save: async () => {},
  }
  pool['lockStore'] = { load: () => ({ exists: true, locks: {} }) }
  pool['ctx'] = {
    logger: { warn() {}, info() {} },
    credentials: {
      unset: async (ref: unknown) => {
        (pool['unsetRefs'] as string[]).push(String(ref))
      },
    },
  }
  pool['loadLocks'] = function (this: Record<string, unknown>) { this['permanentLockCache'] = {} }
  pool['queueStoreSave'] = async function (this: Record<string, unknown>) {
    pool['saved'] = JSON.parse(JSON.stringify(pool['cache']))
  }
  return pool
}

const real = (id: string, extra: Partial<Row> = {}): Row => ({ id, provider: 'trae', credentialRef: `TRAE_ACCOUNT_${id}`, createdAt: 100, ...extra })
const orphan = (id: string, extra: Partial<Row> = {}): Row => ({ id: `cred-${id}`, provider: 'trae', credentialRef: `TRAE_ACCOUNT_${id.toUpperCase()}`, createdAt: 0, ...extra })

describe('#307 加载时按 credentialRef 去重（直测 TS sanitizeAccounts）', () => {
  it('同一 credentialRef 只保留 createdAt 最新的一条', () => {
    const rows = sanitizeAccounts([
      real('a', { createdAt: 100, nickname: 'old' }),
      real('b', { createdAt: 50 }),
      real('a', { createdAt: 200, nickname: 'new' }),
      { id: 'cred-x', provider: 'trae', credentialRef: 'TRAE_ACCOUNT_a', createdAt: 300, nickname: 'newest' },
    ]) as Row[]
    expect(rows).toHaveLength(2)
    const a = rows.find(row => row.credentialRef === 'TRAE_ACCOUNT_a')
    expect(a?.nickname).toBe('newest')
    expect(a?.createdAt).toBe(300)
  })

  it('不同 credentialRef 的账号全部保留，非法条目继续丢弃', () => {
    const rows = sanitizeAccounts([real('a'), real('b'), { id: '', provider: 'trae', credentialRef: 'X' }, { id: 'z', provider: 'trae' }]) as Row[]
    expect(rows.map(row => row.id).sort()).toEqual(['a', 'b'])
  })
})

describe('#307 写回不再把合成孤儿持久化（直测 TS AccountPool 方法）', () => {
  it('addAccount 只写持久账号 + 新账号，不写 orphanCache', async () => {
    const pool = makePool([real('a')], [orphan('dead')])
    // 先触发一次 readAccounts 建立合成孤儿视图（模拟冷启动后调用方已读列表）
    expect(pool.readAccounts().map(r => r.id)).toEqual(['a', 'cred-dead'])
    await pool.addAccount(real('b', { credentialRef: 'TRAE_ACCOUNT_b' }))
    expect(pool.saved.map(row => row.id)).toEqual(['a', 'b'])
    expect(pool.cache.some(row => row.id === 'cred-dead')).toBe(false)
    expect(pool.orphanCache.map(row => row.id)).toEqual(['cred-dead'])
  })

  it('addAccount 同 credentialRef 重新登录按合并替换，不追加重复行', async () => {
    const pool = makePool([real('a', { nickname: 'old' })], [orphan('dead')])
    await pool.addAccount(real('a', { credentialRef: 'TRAE_ACCOUNT_a', nickname: 'new', createdAt: 999 }))
    await pool.addAccount(real('a', { credentialRef: 'TRAE_ACCOUNT_a', nickname: 'newest', createdAt: 1000 }))
    expect(pool.saved).toHaveLength(1)
    expect(pool.saved[0]?.id).toBe('a')
    expect(pool.saved[0]?.nickname).toBe('newest')
    expect(pool.saved.some(row => row.id?.startsWith('cred-'))).toBe(false)
  })

  it('updateAccount 真实账号正常持久化，且不夹带孤儿', async () => {
    const pool = makePool([real('a')], [orphan('dead')])
    await pool.updateAccount('a', { refreshable: false })
    expect(pool.saved).toEqual([expect.objectContaining({ id: 'a', refreshable: false })])
  })

  it('updateAccount 对孤儿只更新内存副本，不写 state.json', async () => {
    const pool = makePool([real('a')], [orphan('dead')])
    await pool.updateAccount('cred-dead', { refreshable: false })
    expect(pool.saved).toEqual([])
    expect(pool.cache.map(row => row.id)).toEqual(['a'])
    expect(pool.orphanCache[0]?.refreshable).toBe(false)
  })

  it('writeAccounts 收到合并数组时过滤合成孤儿，但把其限流更新反映到内存孤儿', async () => {
    const pool = makePool([real('a')], [orphan('dead')])
    pool.readAccounts()
    await pool.writeAccounts([...pool.cache, ...pool.orphanCache, { ...pool.orphanCache[0]!, modelRateLimits: { 'glm-5.4': 123 } }])
    expect(pool.saved.map(row => row.id)).toEqual(['a'])
    expect(pool.orphanCache[0]?.modelRateLimits).toEqual({ 'glm-5.4': 123 })
  })

  it('removeAccount 删除真实账号会持久化并清理凭据，不写回孤儿', async () => {
    const pool = makePool([real('a'), real('b')], [orphan('dead')])
    await pool.removeAccount('a')
    expect(pool.saved.map(row => row.id)).toEqual(['b'])
    expect(pool.unsetRefs).toEqual(['TRAE_ACCOUNT_a'])
    expect(pool.orphanCache.map(row => row.id)).toEqual(['cred-dead'])
  })

  it('removeAccount 删除孤儿只清凭据与内存缓存，不改变 state.json', async () => {
    const pool = makePool([real('a')], [orphan('dead')])
    await pool.removeAccount('cred-dead')
    expect(pool.unsetRefs).toEqual(['TRAE_ACCOUNT_DEAD'])
    expect(pool.orphanCache).toEqual([])
    expect(pool.saved).toEqual([])
    expect(pool.cache.map(row => row.id)).toEqual(['a'])
  })

  it('源码守护：TS 持久化方法与合并语义的迁移标记及孤儿隔离逻辑存在', () => {
    expect(tsStoreSource).toContain('// [xdpool-migrated: pool-persist-307]')
    expect(tsPoolSource).toContain('// [xdpool-migrated: pool-persist-307]')
    expect(tsPoolSource).toContain('this.orphanCache[oi] = row')
    expect(tsPoolSource).toContain('const accounts = this.cache.slice()')
  })
})
