/**
 * #307：合成的 cred-* 孤儿账号被 add/update/remove 写回 state.json，导致重复累积。
 * 从 pack.js 切出真实 sanitizeAccounts 与 AccountPool 的持久化方法执行。
 */
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'

const pack = readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')

function sliceBetween(startMarker: string, endMarker: string): string {
  const start = pack.indexOf(startMarker)
  if (start < 0) throw new Error(`missing start ${startMarker}`)
  const end = pack.indexOf(endMarker, start + startMarker.length)
  if (end < 0) throw new Error(`missing end ${endMarker}`)
  return pack.slice(start, end)
}

const sanitizeAccounts = new Function(
  `${sliceBetween('function sanitizeAccounts(raw) {', 'var SettingsStore = class {')}
   return sanitizeAccounts;`,
)() as (raw: unknown) => Array<Record<string, unknown>>

function method(name: string): string {
  const start = pack.indexOf(`  async ${name}(`)
  if (start < 0) throw new Error(`missing method ${name}`)
  const end = pack.indexOf('\n  /**', start)
  if (end < 0) throw new Error(`missing end ${name}`)
  return pack.slice(start, end)
}

interface Row { id: string; provider: string; credentialRef: string; nickname?: string; createdAt?: number; enabled?: boolean; modelRateLimits?: Record<string, number>; [key: string]: unknown }

const FakePool = new Function(
  'credentialRef',
  `return class {
    constructor(rows, orphans) {
      this.cache = rows;
      this.orphanCache = orphans;
      this.orphanSeed = JSON.parse(JSON.stringify(orphans));
      this.loaded = true;
      this.store = { kind: 'file' };
      this.saved = [];
      this.ctx = {
        logger: { warn() {}, info() {} },
        credentials: { unset: async (ref) => { this.unsetRefs.push(ref); } },
      };
      this.unsetRefs = [];
    }
    ensureLoaded() { this.loaded = true; }
    ensureOrphansLoaded() {
      this.ensureLoaded();
      if (this.orphanCache === void 0) this.orphanCache = this.collectOrphanAccounts();
      return this.orphanCache;
    }
    collectOrphanAccounts() {
      const persistedIds = new Set(this.cache.map((entry) => entry.id));
      const persistedRefs = new Set(this.cache.map((entry) => entry.credentialRef));
      return this.orphanSeed
        .filter((entry) => !persistedIds.has(entry.id) && !persistedRefs.has(entry.credentialRef))
        .map((entry) => JSON.parse(JSON.stringify(entry)));
    }
    async queueStoreSave() { this.saved = JSON.parse(JSON.stringify(this.cache)); }
    ${method('writeAccounts')}
    ${method('addAccount')}
    ${method('updateAccount')}
    ${method('removeAccount')}
  };`,
)((name: string) => `ref:${name}`) as new (rows: Row[], orphans: Row[]) => {
  cache: Row[]
  orphanCache: Row[]
  saved: Row[]
  unsetRefs: string[]
  writeAccounts(accounts: Row[], options?: { allowEmpty?: boolean }): Promise<void>
  addAccount(entry: Row): Promise<void>
  updateAccount(id: string, patch: Partial<Row>): Promise<void>
  removeAccount(id: string): Promise<void>
}

const real = (id: string, extra: Partial<Row> = {}): Row => ({ id, provider: 'trae', credentialRef: `TRAE_ACCOUNT_${id}`, createdAt: 100, ...extra })
const orphan = (id: string, extra: Partial<Row> = {}): Row => ({ id: `cred-${id}`, provider: 'trae', credentialRef: `TRAE_ACCOUNT_${id}`, createdAt: 0, ...extra })

describe('#307 加载时按 credentialRef 去重', () => {
  it('同一 credentialRef 只保留 createdAt 最新的一条', () => {
    const rows = sanitizeAccounts([
      real('a', { createdAt: 100, nickname: 'old' }),
      real('b', { createdAt: 50 }),
      real('a', { createdAt: 200, nickname: 'new' }),
      { id: 'cred-x', provider: 'trae', credentialRef: 'TRAE_ACCOUNT_a', createdAt: 300, nickname: 'newest' },
    ])
    expect(rows).toHaveLength(2)
    const a = rows.find(row => row.credentialRef === 'TRAE_ACCOUNT_a')
    expect(a?.nickname).toBe('newest')
    expect(a?.createdAt).toBe(300)
  })

  it('不同 credentialRef 的账号全部保留，非法条目继续丢弃', () => {
    const rows = sanitizeAccounts([real('a'), real('b'), { id: '', provider: 'trae', credentialRef: 'X' }, { id: 'z', provider: 'trae' }])
    expect(rows.map(row => row.id).sort()).toEqual(['a', 'b'])
  })
})

describe('#307 写回不再把合成孤儿持久化', () => {
  it('addAccount 只写持久账号 + 新账号，不写 orphanCache', async () => {
    const pool = new FakePool([real('a')], [orphan('dead')])
    await pool.addAccount(real('b', { credentialRef: 'TRAE_ACCOUNT_b' }))
    expect(pool.saved.map(row => row.id)).toEqual(['a', 'b'])
    expect(pool.cache.some(row => row.id === 'cred-dead')).toBe(false)
    expect(pool.orphanCache.map(row => row.id)).toEqual(['cred-dead'])
  })

  it('addAccount 同 credentialRef 重新登录按合并替换，不追加重复行', async () => {
    const pool = new FakePool([real('a', { nickname: 'old' })], [orphan('dead')])
    await pool.addAccount(real('a', { credentialRef: 'TRAE_ACCOUNT_a', nickname: 'new', createdAt: 999 }))
    await pool.addAccount(real('a', { credentialRef: 'TRAE_ACCOUNT_a', nickname: 'newest', createdAt: 1000 }))
    expect(pool.saved).toHaveLength(1)
    expect(pool.saved[0]?.id).toBe('a')
    expect(pool.saved[0]?.nickname).toBe('newest')
    expect(pool.saved.some(row => row.id?.startsWith('cred-'))).toBe(false)
  })

  it('updateAccount 真实账号正常持久化，且不夹带孤儿', async () => {
    const pool = new FakePool([real('a')], [orphan('dead')])
    await pool.updateAccount('a', { refreshable: false })
    expect(pool.saved).toEqual([expect.objectContaining({ id: 'a', refreshable: false })])
  })

  it('updateAccount 对孤儿只更新内存副本，不写 state.json', async () => {
    const pool = new FakePool([real('a')], [orphan('dead')])
    await pool.updateAccount('cred-dead', { refreshable: false })
    expect(pool.saved).toEqual([])
    expect(pool.cache.map(row => row.id)).toEqual(['a'])
    expect(pool.orphanCache[0]?.refreshable).toBe(false)
  })

  it('writeAccounts 收到合并数组时过滤合成孤儿，但把其限流更新反映到内存孤儿', async () => {
    const pool = new FakePool([real('a')], [orphan('dead')])
    await pool.writeAccounts([...pool.cache, ...pool.orphanCache, { ...pool.orphanCache[0]!, modelRateLimits: { 'glm-5.4': 123 } }])
    expect(pool.saved.map(row => row.id)).toEqual(['a'])
    expect(pool.orphanCache[0]?.modelRateLimits).toEqual({ 'glm-5.4': 123 })
  })

  it('removeAccount 删除真实账号会持久化并清理凭据，不写回孤儿', async () => {
    const pool = new FakePool([real('a'), real('b')], [orphan('dead')])
    await pool.removeAccount('a')
    expect(pool.saved.map(row => row.id)).toEqual(['b'])
    expect(pool.unsetRefs).toEqual(['ref:TRAE_ACCOUNT_a'])
    expect(pool.orphanCache.map(row => row.id)).toEqual(['cred-dead'])
  })

  it('removeAccount 删除孤儿只清凭据与内存缓存，不改变 state.json', async () => {
    const pool = new FakePool([real('a')], [orphan('dead')])
    await pool.removeAccount('cred-dead')
    expect(pool.unsetRefs).toEqual(['ref:TRAE_ACCOUNT_dead'])
    expect(pool.orphanCache).toEqual([])
    expect(pool.saved).toEqual([])
    expect(pool.cache.map(row => row.id)).toEqual(['a'])
  })

  it('源码守护：持久化方法与 readAccounts 的合并语义保持隔离', () => {
    expect(pack).toContain('[xdpool-local] issue #307')
    expect(pack).toContain('this.orphanCache[oi] = row')
    expect(pack).toContain('const accounts = this.cache.slice()')
  })
})
