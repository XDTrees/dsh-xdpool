/**
 * #318 R2：直接测 `vendor/channel-pack/src/account-pool.ts` 的真实 `AccountPool` 原型方法，
 * 使用临时 DSH_HOME 下的合成 `.credentials.yaml` 与内存 stub 存储验证：
 * - 冷启动/缓存失效后，updateAccount/removeAccount 能看见合成孤儿；
 * - synthetic 只存在于内存视图，不写 state；真实账号正常落盘；
 * - 真号以同 ref 不同 id、或同 id 接管 synthetic 时不丢真号、不留过时孤儿、不误删真号凭据；
 * - 空表保护仍拒绝整表清空，显式 allowEmpty 才允许。
 * - R2 续修：持久写重建 synthetic 视图时，仍合法且凭据源未变的孤儿保留内存元数据；
 *   接管、删除、凭据真实变更与并发交错时不继承过时状态，且元数据从不落盘。
 *
 * B2 口径说明：所有被测方法（`ensureLoaded` / `ensureOrphansLoaded` / `readAccounts` /
 * `collectOrphanAccounts` / `writeAccounts` / `addAccount` / `updateAccount` / `removeAccount` /
 * `updateModelRateLimit`）**均为 `AccountPool.prototype` 上的真实 TS 实现**，通过
 * `Object.create(AccountPool.prototype)` 实例化，只以实例自有属性遮蔽 `loadLocks` 与 `queueStoreSave`
 * 以隔离持久层副作用并统计 `saved` / `saveCount`。`unsetRefs` 记录真实 `credentialRef(ref)` 返回值
 * （运行时即原 ref 字符串，不带旧切片 mock 人为加的 `'ref:'` 前缀）。
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { AccountPool } from '../vendor/channel-pack/src/account-pool.ts'

interface AccountRow {
  id: string
  provider: string
  credentialRef: string
  nickname?: string
  enabled?: boolean
  refreshable?: boolean
  createdAt?: number
  modelRateLimits?: Record<string, number>
  [key: string]: unknown
}

interface PoolOptions {
  onUnset?: (ref: string) => void | Promise<void>
}

interface TestPool {
  loaded: boolean
  orphanCache: AccountRow[] | undefined
  cache: AccountRow[]
  saved: AccountRow[] | null
  saveCount: number
  unsetRefs: string[]
  warned: string[]
  readAccounts(): AccountRow[]
  ensureOrphansLoaded(): AccountRow[]
  writeAccounts(accounts: AccountRow[], options?: { allowEmpty?: boolean }): Promise<void>
  addAccount(entry: AccountRow): Promise<void>
  updateAccount(id: string, patch: Partial<AccountRow>): Promise<void>
  removeAccount(id: string): Promise<void>
  updateModelRateLimit(accountId: string, modelId: string, resetAtMs: number): Promise<void>
}

function makePool(rows: AccountRow[], options: PoolOptions = {}): TestPool {
  const pool = Object.create(AccountPool.prototype) as TestPool & Record<string, unknown>
  pool['cache'] = []
  pool['modelCache'] = {}
  pool['gatewayEnabledCache'] = true
  pool['providerOrderCache'] = []
  pool['permanentLockCache'] = {}
  pool['loaded'] = false
  pool['orphanCache'] = undefined
  pool['orphanFingerprints'] = undefined
  pool['saveCount'] = 0
  pool['saved'] = null
  pool['unsetRefs'] = []
  pool['warned'] = []
  pool['store'] = {
    kind: 'file',
    load: () => ({
      accounts: JSON.parse(JSON.stringify(rows)),
      disabledModels: {},
      gatewayEnabled: true,
      providerOrder: [],
    }),
    save: async () => {},
  }
  pool['lockStore'] = { load: () => ({ exists: true, locks: {} }) }
  pool['ctx'] = {
    logger: {
      warn: (...args: unknown[]) => { (pool['warned'] as string[]).push(args.map(String).join(' ')) },
      info: () => {},
    },
    credentials: {
      unset: async (ref: unknown) => {
        const name = String(ref)
        ;(pool['unsetRefs'] as string[]).push(name)
        if (options.onUnset) await options.onUnset(name)
      },
    },
  }
  pool['loadLocks'] = function (this: Record<string, unknown>) { this['permanentLockCache'] = {} }
  pool['queueStoreSave'] = async function (this: Record<string, unknown>) {
    pool['saveCount'] = (pool['saveCount'] as number) + 1
    pool['saved'] = JSON.parse(JSON.stringify(pool['cache']))
  }
  return pool
}

const previousHome = process.env['DSH_HOME']
let home = ''
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'xdpool-r2-318-'))
  process.env['DSH_HOME'] = home
})
afterAll(() => {
  if (previousHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = previousHome
})

function writeCredentials(docs: Record<string, Record<string, unknown>>): void {
  const lines = Object.entries(docs).map(([ref, doc]) => `  ${ref}: '${JSON.stringify(doc)}'`)
  writeFileSync(join(home, '.credentials.yaml'), `${lines.join('\n')}\n`, 'utf8')
}

const realRow = (id: string, extra: Partial<AccountRow> = {}): AccountRow => ({
  id,
  provider: 'trae',
  credentialRef: `TRAE_ACCOUNT_${id.toUpperCase()}`,
  nickname: id,
  enabled: true,
  refreshable: true,
  createdAt: 100,
  ...extra,
})

const docA = { access_token: 'synthetic-a', refresh_token: 'synthetic-ra', nickname: 'A', phone: '100****0001' }
const docDead = { access_token: 'synthetic-dead', refresh_token: 'synthetic-rdead', nickname: 'dead', phone: '188****0000' }

describe('#318 R2 冷启动与缓存失效后的真实孤儿操作（直测 TS）', () => {
  it('冷启动直接 updateAccount(孤儿) 能找到并只改内存，不写 state', async () => {
    writeCredentials({ TRAE_ACCOUNT_A: docA, TRAE_ACCOUNT_DEAD: docDead })
    const pool = makePool([realRow('a')])
    expect(pool.loaded).toBe(false)
    expect(pool.orphanCache).toBeUndefined()
    await pool.updateAccount('cred-dead', { refreshable: false, nickname: 'in-memory only' })
    expect(pool.loaded).toBe(true)
    expect(pool.readAccounts().find(row => row.id === 'cred-dead')).toMatchObject({
      refreshable: false,
      nickname: 'in-memory only',
    })
    expect(pool.saveCount).toBe(0)
    expect(pool.cache.map(row => row.id)).toEqual(['a'])
  })

  it('冷启动直接 removeAccount(孤儿) 清理其凭据与内存视图，不写 state', async () => {
    const docs: Record<string, Record<string, unknown>> = {
      TRAE_ACCOUNT_A: docA,
      TRAE_ACCOUNT_DEAD: docDead,
    }
    writeCredentials(docs)
    const pool = makePool([realRow('a')], {
      onUnset: (ref) => {
        delete docs[ref]
        writeCredentials(docs)
        expect('TRAE_ACCOUNT_DEAD' in docs).toBe(false)
      },
    })
    await pool.removeAccount('cred-dead')
    expect(pool.unsetRefs).toEqual(['TRAE_ACCOUNT_DEAD'])
    expect(pool.saveCount).toBe(0)
    expect(pool.readAccounts().map(row => row.id)).toEqual(['a'])
  })

  it('ensureLoaded 重载与 orphanCache 失效都会重新填充合成视图', async () => {
    writeCredentials({ TRAE_ACCOUNT_A: docA, TRAE_ACCOUNT_DEAD: docDead })
    const pool = makePool([realRow('a')])
    expect(pool.readAccounts().map(row => row.id)).toEqual(['a', 'cred-dead'])

    writeCredentials({ TRAE_ACCOUNT_A: docA, TRAE_ACCOUNT_NEW: { ...docDead, nickname: 'new' } })
    pool.loaded = false
    expect(pool.readAccounts().map(row => row.id)).toEqual(['a', 'cred-new'])
    expect(pool.orphanCache?.map(row => row.id)).toEqual(['cred-new'])

    pool.orphanCache = undefined
    await pool.updateAccount('cred-new', { refreshable: false })
    expect(pool.readAccounts().find(row => row.id === 'cred-new')?.refreshable).toBe(false)
    expect(pool.saveCount).toBe(0)
  })
})

describe('#318 R2 真号接管 synthetic 与防误删', () => {
  it('真号同 credentialRef、不同 id 接管后只留真号，删除旧 synthetic id 不会 unset 真号凭据', async () => {
    writeCredentials({ TRAE_ACCOUNT_A: docA, TRAE_ACCOUNT_DEAD: docDead })
    const pool = makePool([realRow('a')])
    expect(pool.readAccounts().some(row => row.id === 'cred-dead')).toBe(true)
    const takeover = realRow('trae-takeover', { credentialRef: 'TRAE_ACCOUNT_DEAD', createdAt: 555, nickname: 'real login' })
    await pool.addAccount(takeover)
    expect(pool.saved?.map(row => row.id)).toEqual(['a', 'trae-takeover'])
    const rows = pool.readAccounts()
    expect(rows.filter(row => row.credentialRef === 'TRAE_ACCOUNT_DEAD').map(row => row.id)).toEqual(['trae-takeover'])
    expect(pool.orphanCache?.some(row => row.id === 'cred-dead')).toBe(false)

    const savesBefore = pool.saveCount
    await pool.removeAccount('cred-dead')
    expect(pool.unsetRefs).toEqual([])
    expect(pool.saveCount).toBe(savesBefore)
    expect(pool.readAccounts().find(row => row.id === 'trae-takeover')).toMatchObject({ nickname: 'real login' })
  })

  it('真号复用 synthetic 的同一 cred-* id 时提升为持久行，不被当成孤儿过滤', async () => {
    writeCredentials({ TRAE_ACCOUNT_A: docA, TRAE_ACCOUNT_DEAD: docDead })
    const pool = makePool([realRow('a')])
    expect(pool.readAccounts().some(row => row.id === 'cred-dead')).toBe(true)
    const takeover = realRow('cred-dead', { credentialRef: 'TRAE_ACCOUNT_DEAD', createdAt: 777, nickname: 'real login' })
    await pool.addAccount(takeover)
    expect(pool.saved?.map(row => row.id)).toEqual(['a', 'cred-dead'])
    expect(pool.saved?.find(row => row.id === 'cred-dead')).toMatchObject({ createdAt: 777, nickname: 'real login' })
    const rows = pool.readAccounts().filter(row => row.id === 'cred-dead')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ createdAt: 777, nickname: 'real login' })
    expect(pool.orphanCache?.some(row => row.id === 'cred-dead')).toBe(false)
  })

  it('即使仍存在过时的 synthetic 缓存，删除它也绝不共享 unset 真号凭据', async () => {
    writeCredentials({ TRAE_ACCOUNT_A: docA, TRAE_ACCOUNT_DEAD: docDead })
    const pool = makePool([realRow('a')])
    expect(pool.readAccounts().some(row => row.id === 'cred-dead')).toBe(true)
    // 人为构造“真号已在持久 cache，但合成缓存尚未清掉”的旧状态。
    pool.cache.push(realRow('trae-takeover', { credentialRef: 'TRAE_ACCOUNT_DEAD', createdAt: 555 }))
    await pool.removeAccount('cred-dead')
    expect(pool.unsetRefs).toEqual([])
    expect(pool.orphanCache).toEqual([])
    expect(pool.readAccounts().find(row => row.id === 'trae-takeover')?.credentialRef).toBe('TRAE_ACCOUNT_DEAD')
    expect(pool.saveCount).toBe(0)
  })
})

describe('#318 R2 续修：synthetic 内存元数据跨持久写/变更/并发', () => {
  const model = 'glm-5.4'
  const resetAt = 1_900_000_000_000

  it('更新孤儿限流与内存字段后，再更新/添加无关持久账号仍保留元数据且不落盘', async () => {
    writeCredentials({ TRAE_ACCOUNT_A: docA, TRAE_ACCOUNT_DEAD: docDead })
    const pool = makePool([realRow('a')])
    await pool.updateModelRateLimit('cred-dead', model, resetAt)
    await pool.updateAccount('cred-dead', { refreshable: false, enabled: false })
    expect(pool.readAccounts().find(row => row.id === 'cred-dead')).toMatchObject({
      modelRateLimits: { [model]: resetAt },
      refreshable: false,
      enabled: false,
    })

    await pool.updateAccount('a', { nickname: 'A renamed' })
    expect(pool.readAccounts().find(row => row.id === 'cred-dead')).toMatchObject({
      modelRateLimits: { [model]: resetAt },
      refreshable: false,
      enabled: false,
    })

    await pool.addAccount(realRow('b'))
    expect(pool.readAccounts().find(row => row.id === 'cred-dead')).toMatchObject({
      modelRateLimits: { [model]: resetAt },
      refreshable: false,
      enabled: false,
    })
    expect(pool.saved?.map(row => row.id)).toEqual(['a', 'b'])
    expect(pool.saved?.some(row => row.id === 'cred-dead')).toBe(false)
    expect(JSON.stringify(pool.saved)).not.toContain(model)
  })

  it('真号以同 ref 不同 id 或同 id 接管时，不继承 synthetic 的旧内存元数据', async () => {
    writeCredentials({ TRAE_ACCOUNT_A: docA, TRAE_ACCOUNT_DEAD: docDead })
    const byRef = makePool([realRow('a')])
    await byRef.updateModelRateLimit('cred-dead', model, resetAt)
    await byRef.updateAccount('cred-dead', { refreshable: false, enabled: false, nickname: 'stale synthetic' })
    await byRef.addAccount(realRow('trae-takeover', {
      credentialRef: 'TRAE_ACCOUNT_DEAD',
      createdAt: 555,
      nickname: 'real login',
    }))
    const realByRef = byRef.readAccounts().find(row => row.id === 'trae-takeover')
    expect(realByRef).toMatchObject({ enabled: true, refreshable: true, nickname: 'real login', createdAt: 555 })
    expect(realByRef?.modelRateLimits).toBeUndefined()
    expect(byRef.readAccounts().some(row => row.id === 'cred-dead')).toBe(false)

    const byId = makePool([realRow('a')])
    await byId.updateModelRateLimit('cred-dead', model, resetAt)
    await byId.updateAccount('cred-dead', { refreshable: false, enabled: false, nickname: 'stale synthetic' })
    await byId.addAccount(realRow('cred-dead', {
      credentialRef: 'TRAE_ACCOUNT_DEAD',
      createdAt: 777,
      nickname: 'real same id',
    }))
    const rows = byId.readAccounts().filter(row => row.id === 'cred-dead')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ enabled: true, refreshable: true, nickname: 'real same id', createdAt: 777 })
    expect(rows[0]?.modelRateLimits).toBeUndefined()
  })

  it('孤儿被删除后同 credentialRef 再出现时，只按凭据重建，不继承旧内存元数据', async () => {
    const docs: Record<string, Record<string, unknown>> = {
      TRAE_ACCOUNT_A: docA,
      TRAE_ACCOUNT_DEAD: docDead,
    }
    writeCredentials(docs)
    const pool = makePool([realRow('a')], {
      onUnset: async (ref) => {
        delete docs[ref]
        writeCredentials(docs)
      },
    })
    await pool.readAccounts()
    await pool.updateModelRateLimit('cred-dead', model, resetAt)
    await pool.updateAccount('cred-dead', { refreshable: false, enabled: false })
    await pool.removeAccount('cred-dead')
    expect(pool.readAccounts().some(row => row.id === 'cred-dead')).toBe(false)

    writeCredentials({ TRAE_ACCOUNT_A: docA, TRAE_ACCOUNT_DEAD: docDead })
    await pool.updateAccount('a', { nickname: 'A after delete' })
    const reappeared = pool.readAccounts().find(row => row.id === 'cred-dead')
    expect(reappeared).toMatchObject({ enabled: true, refreshable: true, nickname: '188****0000' })
    expect(reappeared?.modelRateLimits).toBeUndefined()
  })

  it('凭据源真实变化时（仅 access_token 轮换、显示字段相同）不继承旧内存元数据', async () => {
    writeCredentials({ TRAE_ACCOUNT_A: docA, TRAE_ACCOUNT_DEAD: docDead })
    const pool = makePool([realRow('a')])
    await pool.readAccounts()
    await pool.updateModelRateLimit('cred-dead', model, resetAt)
    await pool.updateAccount('cred-dead', { refreshable: false, enabled: false })
    expect(pool.readAccounts().find(row => row.id === 'cred-dead')?.modelRateLimits).toEqual({ [model]: resetAt })

    writeCredentials({
      TRAE_ACCOUNT_A: docA,
      TRAE_ACCOUNT_DEAD: { ...docDead, access_token: `${docDead.access_token}-rotated` },
    })
    await pool.updateAccount('a', { nickname: 'A after credential change' })
    const refreshed = pool.readAccounts().find(row => row.id === 'cred-dead')
    expect(refreshed).toMatchObject({ enabled: true, refreshable: true, nickname: '188****0000' })
    expect(refreshed?.modelRateLimits).toBeUndefined()
  })

  it('凭据真实变化后，迟到的旧 synthetic mutation 也不能贴到 fresh 行上', async () => {
    writeCredentials({ TRAE_ACCOUNT_A: docA, TRAE_ACCOUNT_DEAD: docDead })
    const pool = makePool([realRow('a')])
    const stale = pool.readAccounts().find(row => row.id === 'cred-dead')
    expect(stale).toBeDefined()
    writeCredentials({
      TRAE_ACCOUNT_A: docA,
      TRAE_ACCOUNT_DEAD: { ...docDead, access_token: `${docDead.access_token}-rotated` },
    })
    await pool.writeAccounts([
      ...pool.cache,
      {
        ...stale!,
        refreshable: false,
        enabled: false,
        nickname: 'stale mutation',
        modelRateLimits: { [model]: resetAt },
      },
    ])
    const fresh = pool.readAccounts().find(row => row.id === 'cred-dead')
    expect(fresh).toMatchObject({ enabled: true, refreshable: true, nickname: '188****0000' })
    expect(fresh?.modelRateLimits).toBeUndefined()
    expect(pool.saved?.some(row => row.id === 'cred-dead')).toBe(false)
  })

  it('ensureLoaded 真实重载即使凭据源未变，也丢弃仅驻内存的旧 synthetic 元数据', async () => {
    writeCredentials({ TRAE_ACCOUNT_A: docA, TRAE_ACCOUNT_DEAD: docDead })
    const pool = makePool([realRow('a')])
    await pool.updateModelRateLimit('cred-dead', model, resetAt)
    await pool.updateAccount('cred-dead', { refreshable: false, enabled: false })
    expect(pool.readAccounts().find(row => row.id === 'cred-dead')?.modelRateLimits).toEqual({ [model]: resetAt })

    pool.loaded = false
    const reloaded = pool.readAccounts().find(row => row.id === 'cred-dead')
    expect(reloaded).toMatchObject({ enabled: true, refreshable: true, nickname: '188****0000' })
    expect(reloaded?.modelRateLimits).toBeUndefined()
  })

  it('并发孤儿限流写入与无关持久更新交错时，仍合并保留各自的内存元数据', async () => {
    writeCredentials({ TRAE_ACCOUNT_A: docA, TRAE_ACCOUNT_DEAD: docDead })
    const pool = makePool([realRow('a')])
    const secondResetAt = resetAt + 60_000
    await Promise.all([
      pool.updateModelRateLimit('cred-dead', model, resetAt),
      pool.updateModelRateLimit('cred-dead', 'glm-5.3', secondResetAt),
    ])
    expect(pool.readAccounts().find(row => row.id === 'cred-dead')?.modelRateLimits).toEqual({
      [model]: resetAt,
      'glm-5.3': secondResetAt,
    })
    await pool.updateAccount('a', { nickname: 'A concurrent' })
    expect(pool.readAccounts().find(row => row.id === 'cred-dead')?.modelRateLimits).toEqual({
      [model]: resetAt,
      'glm-5.3': secondResetAt,
    })
    expect(pool.saved?.map(row => row.id)).toEqual(['a'])
  })

  it('removeAccount 等待异步凭据清理期间的持久写仍保留元数据；删除完成后不复活孤儿', async () => {
    const docs: Record<string, Record<string, unknown>> = {
      TRAE_ACCOUNT_A: docA,
      TRAE_ACCOUNT_DEAD: docDead,
    }
    writeCredentials(docs)
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const pool = makePool([realRow('a')], {
      onUnset: async (ref) => {
        await gate
        delete docs[ref]
        writeCredentials(docs)
      },
    })
    await pool.readAccounts()
    await pool.updateModelRateLimit('cred-dead', model, resetAt)
    const removing = pool.removeAccount('cred-dead')
    await Promise.resolve()
    await pool.updateAccount('a', { nickname: 'A while unset pending' })
    expect(pool.readAccounts().find(row => row.id === 'cred-dead')?.modelRateLimits).toEqual({ [model]: resetAt })

    release()
    await removing
    expect(pool.readAccounts().some(row => row.id === 'cred-dead')).toBe(false)
    await pool.addAccount(realRow('b'))
    const rows = pool.readAccounts()
    expect(rows.some(row => row.id === 'cred-dead')).toBe(false)
    expect(rows.find(row => row.id === 'a')).toMatchObject({ nickname: 'A while unset pending' })
    expect(pool.saved?.map(row => row.id)).toEqual(['a', 'b'])
    expect(pool.saved?.some(row => row.id === 'cred-dead')).toBe(false)
  })
})

describe('#318 R2 原有安全契约', () => {
  it('真实账号更新正常落盘且不夹带 synthetic 孤儿', async () => {
    writeCredentials({ TRAE_ACCOUNT_A: docA, TRAE_ACCOUNT_DEAD: docDead })
    const pool = makePool([realRow('a')])
    await pool.updateAccount('a', { nickname: 'A renamed' })
    expect(pool.saveCount).toBe(1)
    expect(pool.saved).toEqual([expect.objectContaining({ id: 'a', nickname: 'A renamed' })])
    expect(pool.readAccounts().map(row => row.id)).toEqual(['a', 'cred-dead'])
  })

  it('空表保护仍拒绝覆盖非空持久表，allowEmpty 才可逐个删除路径清空', async () => {
    writeCredentials({ TRAE_ACCOUNT_A: docA })
    const pool = makePool([realRow('a')])
    expect(pool.readAccounts().map(row => row.id)).toEqual(['a'])
    await pool.writeAccounts([], {})
    expect(pool.saveCount).toBe(0)
    expect(pool.cache.map(row => row.id)).toEqual(['a'])
    expect(pool.warned.join(' ')).toContain('拒绝用空账号表覆盖')

    await pool.writeAccounts([], { allowEmpty: true })
    expect(pool.saveCount).toBe(1)
    expect(pool.saved).toEqual([])
    expect(pool.cache).toEqual([])
  })
})
