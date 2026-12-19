/**
 * R1a（F01）：同一进程内聚合配置（aggregate.json）并发保存的事务性。
 *
 * 契约（refactoring-roadmap.md R1a + 派单验收矩阵）：
 *   - 通过真实 saveGroups / saveCombos / writeAggregateSettings 写入；
 *   - 同一路径的读改写必须排队：第二个调用在前一个事务结束前不得读到中间状态。
 *     屏障证明「排队」，不要求两个调用同时进入临界区（串行实现必须能正常推进）；
 *   - 异字段并发两项都保留；同字段按请求顺序生效（后请求者基于前者的结果）；
 *   - 不同路径互不阻塞；
 *   - 模拟写失败：原件不变、本次报错、后续队列继续、无遗留锁；
 *   - 未知顶层字段与未知供应商保留；显式清除不复活；
 *   - 全表写同样排队，且保留显式替换语义；
 *   - 独立 JSON.parse、产品回读、全新读取实例三种验证，不用容错空对象判绿。
 *
 * 屏障实现：部分 mock node:fs/promises（node:fs 的同步 API 不 mock）。
 *   - readFile 对 aggregate.json 的前 N 次调用停在受控 gate 上（模拟「事务进行中」）；
 *   - writeFile 对 aggregate 临时文件可拦停 / 注入一次性失败；
 *   - 其余 fs 调用全部透传，磁盘写入是真实的。
 * 屏障只延迟第一次 read / write，串行实现照常推进，不会死锁。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  aggregateSettingsPath,
  combosOf,
  groupsOf,
  readAggregateSettings,
  saveCombos,
  saveGroups,
  writeAggregateSettings,
  type AggregateStore,
} from '../src/store.ts'
import { liveStoreLockCount } from '../src/store-lock.ts'
import { listProviderIds } from '../src/providers.ts'

// ---------------------------------------------------------------------------
// 受控屏障（vi.hoisted 保证 mock 工厂可用）
// ---------------------------------------------------------------------------
const gate = vi.hoisted(() => ({
  /** 当前受控的 aggregate.json 绝对路径；空串表示不匹配任何读 */
  path: '',
  /** 需要拦停的该路径 readFile 次数 */
  holdReads: 0,
  /** 到达过的 aggregate.json readFile 路径（按到达顺序，含未拦停的） */
  readsSeen: [] as string[],
  /** 需要拦停的 aggregate 临时文件 writeFile 次数 */
  holdWrites: 0,
  /** 注入失败剩余次数（写临时文件时抛错） */
  failWritesLeft: 0,
  readGate: null as null | { promise: Promise<void>; release: () => void },
  writeGate: null as null | { promise: Promise<void>; release: () => void },
}))

type GateBox = { promise: Promise<void>; release: () => void }
function enterGate(state: { readGate: GateBox | null; writeGate: GateBox | null }, kind: 'readGate' | 'writeGate'): Promise<void> {
  if (state[kind] === null) {
    let release!: () => void
    const promise = new Promise<void>(resolve => { release = resolve })
    state[kind] = { promise, release }
  }
  return state[kind]!.promise
}

// ---------------------------------------------------------------------------
// 真实锁透传观察：只记录 request / enter / exit / rename 完成事件，不替代队列
// ---------------------------------------------------------------------------
const observation = vi.hoisted(() => ({
  nextId: 0,
  events: [] as { phase: 'request' | 'enter' | 'exit' | 'rename'; key: string; id?: number }[],
}))

vi.mock('../src/store-lock.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/store-lock.ts')>()
  return {
    ...actual,
    withStoreLock: <T>(key: string, work: () => Promise<T>): Promise<T> => {
      const id = ++observation.nextId
      observation.events.push({ phase: 'request', key, id })
      return actual.withStoreLock(key, async () => {
        observation.events.push({ phase: 'enter', key, id })
        try {
          return await work()
        } finally {
          observation.events.push({ phase: 'exit', key, id })
        }
      })
    },
  }
})

/** 并发 Promise 登记表：afterEach 统一等待。 */
const pending: Promise<unknown>[] = []
/** 已结算的拒绝：等待事件时若某个被观察的 Promise 先失败，立即抛出真实原因。 */
const rejections = new WeakMap<Promise<unknown>, unknown>()
/** 立即安装拒绝处理，同时保留原 Promise 的真实结算状态。 */
function observe<T>(promise: Promise<T>): Promise<T> {
  void promise.catch(error => { rejections.set(promise, error) })
  pending.push(promise)
  return promise
}
/** 只等待正向事件发生；超时即失败，绝不作为「未发生」的证据。 */
async function waitForEvent(condition: () => boolean, jobs: Promise<unknown>[] = []): Promise<void> {
  const deadline = Date.now() + 4000
  while (!condition()) {
    for (const job of jobs) {
      if (rejections.has(job)) throw rejections.get(job)
    }
    if (Date.now() >= deadline) throw new Error('guard timeout: expected event did not arrive')
    await new Promise<void>(resolve => setTimeout(resolve, 10))
  }
}
/** mark 之后两个同键调用的完整事件顺序。 */
function expectQueuedOrder(mark: number, key: string, firstRenamed: boolean): void {
  const events = observation.events.slice(mark)
  const requests = events.filter(event => event.phase === 'request')
  expect(requests.map(event => event.key)).toEqual([key, key])
  const first = requests[0]!.id!
  const second = requests[1]!.id!
  expect(events.map(event => `${event.phase}:${event.id ?? ''}`)).toEqual([
    `request:${first}`,
    `enter:${first}`,
    `request:${second}`,
    ...(firstRenamed ? ['rename:'] : []),
    `exit:${first}`,
    `enter:${second}`,
    'rename:',
    `exit:${second}`,
  ])
}
/**
 * 发起 first 并停在其屏障上，再发起 second；second 到达真实锁入口（request）即释放屏障。
 * 不等待 second 的 enter：正确的串行实现必须照常推进。
 */
async function queuedPair(
  first: () => Promise<unknown>,
  second: () => Promise<unknown>,
  parked: () => boolean,
  release: () => void,
): Promise<void> {
  const mark = observation.events.length
  const key = gate.path
  const jobs: Promise<unknown>[] = []
  try {
    jobs.push(observe(first()))
    await waitForEvent(parked, jobs)
    jobs.push(observe(second()))
    await waitForEvent(() => observation.events.slice(mark).filter(event => event.phase === 'request').length === 2, jobs)
  } finally {
    release()
    await Promise.allSettled(jobs)
  }
  expect((await Promise.allSettled(jobs)).map(result => result.status)).toEqual(['fulfilled', 'fulfilled'])
  expectQueuedOrder(mark, key, true)
}

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: async (path: unknown, options?: unknown) => {
      const s = String(path)
      const held = gate.holdReads > 0 && s === gate.path
      if (held) gate.holdReads -= 1
      // 先完成真实读取并固定结果（含 ENOENT），再停车：屏障等待期间的磁盘变化不影响快照
      const snapshot = await actual.readFile(
        path as Parameters<typeof actual.readFile>[0],
        options as Parameters<typeof actual.readFile>[1],
      ).then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      )
      if (s.endsWith('aggregate.json')) gate.readsSeen.push(s)
      if (held) await enterGate(gate, 'readGate')
      if (!snapshot.ok) throw snapshot.error
      return snapshot.value
    },
    writeFile: async (path: unknown, data: unknown, options?: unknown) => {
      const s = String(path)
      if (s.startsWith(gate.path) && s.endsWith('.tmp')) {
        // 先停屏障，再注入失败：让后继有机会在前驱失败之前到达锁入口
        if (gate.holdWrites > 0) {
          gate.holdWrites -= 1
          await enterGate(gate, 'writeGate')
        }
        if (gate.failWritesLeft > 0) {
          gate.failWritesLeft -= 1
          throw new Error('injected write failure')
        }
      }
      return actual.writeFile(path as Parameters<typeof actual.writeFile>[0], data as Parameters<typeof actual.writeFile>[1], options as Parameters<typeof actual.writeFile>[2])
    },
    rename: async (oldPath: unknown, newPath: unknown) => {
      await actual.rename(
        oldPath as Parameters<typeof actual.rename>[0],
        newPath as Parameters<typeof actual.rename>[1],
      )
      // 只在真实 rename 完成后记录
      const s = String(newPath)
      if (s.endsWith('aggregate.json')) observation.events.push({ phase: 'rename', key: s })
    },
  }
})

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
const tick = async (times = 1): Promise<void> => {
  for (let i = 0; i < times; i++) await new Promise<void>(resolve => setTimeout(resolve, 0))
}
/** 轮询到条件成立或超时；返回期限内是否成立。 */
const until = async (condition: () => boolean, timeoutMs = 2000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return true
    await new Promise<void>(resolve => setTimeout(resolve, 10))
  }
  return condition()
}

const asStore = (parsed: unknown): AggregateStore => parsed as unknown as AggregateStore

/** 独立读取磁盘原文（不经产品读取函数、不做容错兜底）。 */
function rawDisk(home: string): { text: string; parsed: Record<string, unknown> } {
  const path = join(home, '.xdpool', 'aggregate.json')
  const text = readFileSync(path, 'utf8')
  return { text, parsed: JSON.parse(text) as Record<string, unknown> }
}

function tempLeftovers(dir: string): string[] {
  try {
    return readdirSync(dir).filter(f => f.startsWith('aggregate.json') && f.endsWith('.tmp'))
  } catch {
    return []
  }
}

let home: string
const madeHomes: string[] = []

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'xdpool-r1a-'))
  madeHomes.push(home)
  process.env['DSH_HOME'] = home
  gate.path = ''
  gate.holdReads = 0
  gate.holdWrites = 0
  gate.failWritesLeft = 0
  gate.readsSeen = []
  gate.readGate = null
  gate.writeGate = null
  observation.nextId = 0
  observation.events = []
  pending.length = 0
})

afterEach(async () => {
  // 释放可能仍挂着的屏障，避免污染后续用例
  gate.readGate?.release()
  gate.writeGate?.release()
  gate.holdReads = 0
  gate.holdWrites = 0
  gate.failWritesLeft = 0
  // 所有并发 Promise 结算后再清理（拒绝已在启动时接管）
  await Promise.allSettled(pending)
  delete process.env['DSH_HOME']
  for (const dir of madeHomes.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const GROUP = (id: string) => ({ id, name: `组-${id}`, members: ['m1'], strategy: 'ordered' as const, enabled: true })
const COMBO = (name: string) => ({ name, models: ['m1'], strategy: 'fallback' as const, enabled: true })

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------
describe('aggregate.json 并发保存事务（R1a / F01）', () => {
  it('串行对照：先 saveGroups 再 saveCombos，两项都落盘', async () => {
    await saveGroups([GROUP('g-serial')])
    await saveCombos([COMBO('c-serial')])
    const disk = rawDisk(home)
    expect(groupsOf(asStore(disk.parsed)).map(g => g.id)).toEqual(['g-serial'])
    expect(combosOf(asStore(disk.parsed)).map(c => c.name)).toEqual(['c-serial'])
    const store = await readAggregateSettings()
    expect(groupsOf(store).map(g => g.id)).toEqual(['g-serial'])
    expect(combosOf(store).map(c => c.name)).toEqual(['c-serial'])
  })

  it('受控屏障：异字段并发保存，两项都保留；第二个同路径调用在前一事务结束前不进入读临界区', async () => {
    gate.path = aggregateSettingsPath()!
    gate.holdReads = 1
    // 排队证明：真实锁事件 request1 → enter1 → request2 → exit1 → enter2（不依赖计时）
    await queuedPair(
      () => saveGroups([GROUP('g-concurrent')]),
      () => saveCombos([COMBO('c-concurrent')]),
      () => gate.readGate !== null,
      () => gate.readGate?.release(),
    )

    // 验证一：独立 JSON.parse
    const disk = rawDisk(home)
    expect(groupsOf(asStore(disk.parsed)).map(g => g.id)).toEqual(['g-concurrent'])
    expect(combosOf(asStore(disk.parsed)).map(c => c.name)).toEqual(['c-concurrent'])
    // 验证二：产品回读
    const store = await readAggregateSettings()
    expect(groupsOf(store).map(g => g.id)).toEqual(['g-concurrent'])
    expect(combosOf(store).map(c => c.name)).toEqual(['c-concurrent'])
    // 验证三：全新读取实例（模块重新求值，读同一磁盘）
    vi.resetModules()
    const fresh = await import('../src/store.ts')
    process.env['DSH_HOME'] = home
    const freshStore = fresh.readAggregateSettingsSync()
    expect(fresh.groupsOf(freshStore).map(g => g.id)).toEqual(['g-concurrent'])
    expect(fresh.combosOf(freshStore).map(c => c.name)).toEqual(['c-concurrent'])
  })

  it('受控屏障：同字段并发保存按请求顺序生效（后请求者基于前者的结果）', async () => {
    await saveGroups([GROUP('seed')])
    gate.path = aggregateSettingsPath()!
    gate.holdWrites = 1
    // pB 停在临时写屏障上（磁盘仍是 seed）；pC 发起后到达锁入口即释放。
    await queuedPair(
      () => saveGroups([GROUP('gB')]),
      () => {
        expect((rawDisk(home).parsed['groups'] as { id: string }[])[0]?.id).toBe('seed')
        return saveGroups([GROUP('gC')])
      },
      () => gate.writeGate !== null,
      () => gate.writeGate?.release(),
    )

    // 最终按请求顺序生效：gC 在 gB 之后发起，磁盘应为 gC。
    // 旧实现让 pB 的陈旧写入后到，磁盘会是 gB —— 这就是要抓的缺陷。
    const disk = rawDisk(home)
    expect((disk.parsed['groups'] as { id: string }[]).map(g => g.id)).toEqual(['gC'])
  })

  it('不同路径互不阻塞：两个数据根并发保存，各自文件各自正确', async () => {
    gate.path = aggregateSettingsPath()!
    gate.holdReads = 1
    const home2 = mkdtempSync(join(tmpdir(), 'xdpool-r1a-2-'))
    madeHomes.push(home2)
    let p1: Promise<unknown>
    let p2: Promise<unknown>
    try {
      p1 = observe(saveGroups([GROUP('g-home1')]))
      expect(await until(() => gate.readsSeen.includes(gate.path))).toBe(true)

      // 换第二个数据根发起第二个保存：它必须能立刻推进（不等第一个路径的事务）
      process.env['DSH_HOME'] = home2
      const path2 = join(home2, '.xdpool', 'aggregate.json')
      p2 = observe(saveCombos([COMBO('c-home2')]))
      const enteredWhileFirstParked = await until(() => gate.readsSeen.includes(path2), 1500)
      expect(enteredWhileFirstParked).toBe(true)
    } finally {
      gate.readGate?.release()
      await Promise.allSettled([p1, p2])
    }
    const settled = await Promise.allSettled([p1, p2])
    expect(settled.map(s => s.status)).toEqual(['fulfilled', 'fulfilled'])

    const disk1 = rawDisk(home)
    expect(groupsOf(asStore(disk1.parsed)).map(g => g.id)).toEqual(['g-home1'])
    const disk2 = rawDisk(home2)
    expect(combosOf(asStore(disk2.parsed)).map(c => c.name)).toEqual(['c-home2'])
  })

  it('写失败：原件逐字节不变、本次报错、后续保存继续、无遗留锁与临时文件', async () => {
    const pid = listProviderIds()[0]!
    await writeAggregateSettings({ providers: { [pid]: { apiKey: 'sk-keep' } } })
    const before = readFileSync(join(home, '.xdpool', 'aggregate.json'))

    gate.path = aggregateSettingsPath()!
    gate.holdWrites = 1
    gate.failWritesLeft = 1
    const mark = observation.events.length
    let pFail: Promise<unknown> | undefined
    let pNext: Promise<unknown> | undefined
    try {
      // 前驱停在临时写屏障上（已读完、尚未写）
      pFail = observe(saveCombos([COMBO('c-fail')]))
      await waitForEvent(() => gate.writeGate !== null)
      // 这个读屏障只会拦停后继（前驱已经过了读取阶段）
      gate.holdReads = 1
      pNext = observe(saveGroups([GROUP('g-after-failure')]))
      // 后继已在前驱失败之前到达真实锁入口
      await waitForEvent(() => observation.events.slice(mark).filter(event => event.phase === 'request').length === 2)
      gate.writeGate?.release()
      await expect(pFail).rejects.toThrow('injected write failure')
      // 后继已进入并固定读取结果、尚未写：此刻原件必须仍逐字节等于失败前
      await waitForEvent(() => gate.readGate !== null)
      expect(readFileSync(gate.path).equals(before)).toBe(true)
      expect(tempLeftovers(join(home, '.xdpool'))).toEqual([])
    } finally {
      gate.holdReads = 0
      gate.holdWrites = 0
      gate.writeGate?.release()
      gate.readGate?.release()
      await Promise.allSettled([pFail, pNext])
    }
    const settled = await Promise.allSettled([pFail!, pNext!])
    expect(settled.map(s => s.status)).toEqual(['rejected', 'fulfilled'])
    // request1 → enter1 → request2 → exit1 → enter2 → rename → exit2（前驱无 rename）
    expectQueuedOrder(mark, gate.path, false)
    // 全部结算后无遗留锁
    expect(liveStoreLockCount()).toBe(0)

    // 队列继续：下一次保存正常成功，且保留原 providers
    const next = await saveGroups([GROUP('g-after-failure')])
    expect(groupsOf(next).map(g => g.id)).toEqual(['g-after-failure'])
    const disk = rawDisk(home)
    expect(((disk.parsed['providers'] as Record<string, { apiKey: string }>)[pid]).apiKey).toBe('sk-keep')
    expect(liveStoreLockCount()).toBe(0)
  })

  it('未知顶层字段与未知供应商保留；显式清除不复活', async () => {
    const pid = listProviderIds()[0]!
    const dir = join(home, '.xdpool')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'aggregate.json'), JSON.stringify({
      version: 1,
      enabled: true,
      providers: { [pid]: { apiKey: 'sk-keep' }, 'ghost-vendor': { apiKey: 'ghost-key' } },
      combos: [{ name: 'old-chain', models: ['m1'] }],
      groups: [{ id: 'old-group', name: '旧组', members: ['m1'] }],
      futureTopLevel: { note: '未来版本的字段' },
    }, null, 2), 'utf8')

    await saveGroups([GROUP('new-group')])
    await saveCombos([COMBO('new-chain')])

    const disk = rawDisk(home)
    expect(disk.parsed['futureTopLevel']).toEqual({ note: '未来版本的字段' })
    const providers = disk.parsed['providers'] as Record<string, { apiKey?: string }>
    expect(providers[pid]?.apiKey).toBe('sk-keep')
    expect(providers['ghost-vendor']?.apiKey).toBe('ghost-key')
    expect(groupsOf(asStore(disk.parsed)).map(g => g.id)).toEqual(['new-group'])
    expect(combosOf(asStore(disk.parsed)).map(c => c.name)).toEqual(['new-chain'])

    // 显式清除：空表删除字段；后续保存不得复活
    await saveCombos([])
    await saveGroups([GROUP('again-group')])
    const disk2 = rawDisk(home)
    expect(disk2.parsed['combos']).toBeUndefined()
    expect(groupsOf(asStore(disk2.parsed)).map(g => g.id)).toEqual(['again-group'])
    expect(disk2.parsed['futureTopLevel']).toEqual({ note: '未来版本的字段' })
    expect((disk2.parsed['providers'] as Record<string, unknown>)['ghost-vendor']).toBeDefined()
  })

  it('异字段并发时未知字段同样保留', async () => {
    const dir = join(home, '.xdpool')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'aggregate.json'), JSON.stringify({
      version: 1,
      providers: { 'ghost-vendor': { apiKey: 'ghost-key' } },
      futureTopLevel: { keep: true },
    }, null, 2), 'utf8')

    gate.path = aggregateSettingsPath()!
    gate.holdReads = 1
    // 与异字段并发用例同一套真实锁事件断言：排队由 request/enter/exit 顺序证明，不依赖计时
    await queuedPair(
      () => saveGroups([GROUP('g-unknown')]),
      () => saveCombos([COMBO('c-unknown')]),
      () => gate.readGate !== null,
      () => gate.readGate?.release(),
    )

    const disk = rawDisk(home)
    expect(disk.parsed['futureTopLevel']).toEqual({ keep: true })
    expect(((disk.parsed['providers'] as Record<string, { apiKey: string }>)['ghost-vendor']).apiKey).toBe('ghost-key')
    expect(groupsOf(asStore(disk.parsed)).map(g => g.id)).toEqual(['g-unknown'])
    expect(combosOf(asStore(disk.parsed)).map(c => c.name)).toEqual(['c-unknown'])
  })

  it('全表写排队且保留显式替换语义', async () => {
    const pid = listProviderIds()[0]!
    await writeAggregateSettings({
      combos: [COMBO('seed-chain')],
      groups: [GROUP('seed-group')],
    })
    gate.path = aggregateSettingsPath()!
    gate.holdWrites = 1
    // 全表替换停在临时写屏障上；saveGroups 到达锁入口即释放，随后基于替换后的文档合并
    await queuedPair(
      () => writeAggregateSettings({ providers: { [pid]: { apiKey: 'sk-full' } } }),
      () => saveGroups([GROUP('g-after-full')]),
      () => gate.writeGate !== null,
      () => gate.writeGate?.release(),
    )

    const disk = rawDisk(home)
    // 显式替换语义：全表写只含 providers；随后的 saveGroups 在其结果上追加 groups
    expect(((disk.parsed['providers'] as Record<string, { apiKey: string }>)[pid]).apiKey).toBe('sk-full')
    expect(groupsOf(asStore(disk.parsed)).map(g => g.id)).toEqual(['g-after-full'])
    // 替换前的 combos 被显式整表替换掉（无复活）
    expect(disk.parsed['combos']).toBeUndefined()
  })

  it('反向顺序：字段保存先固定旧快照，后排队的全表替换最终清除旧字段', async () => {
    const pid = listProviderIds()[0]!
    await writeAggregateSettings({
      combos: [COMBO('seed-chain')],
      groups: [GROUP('seed-group')],
    })
    gate.path = aggregateSettingsPath()!
    gate.holdReads = 1
    // saveGroups 的实际读取结果已固定在屏障前；全表替换到达锁入口即释放读屏障
    await queuedPair(
      () => saveGroups([GROUP('g-before-full')]),
      () => writeAggregateSettings({ providers: { [pid]: { apiKey: 'sk-full' } } }),
      () => gate.readGate !== null,
      () => gate.readGate?.release(),
    )

    const disk = rawDisk(home)
    // 显式替换语义：按请求顺序，全表替换最后生效，groups/combos 被清除
    expect(((disk.parsed['providers'] as Record<string, { apiKey: string }>)[pid]).apiKey).toBe('sk-full')
    expect(disk.parsed['groups']).toBeUndefined()
    expect(disk.parsed['combos']).toBeUndefined()
    expect(liveStoreLockCount()).toBe(0)
  })

  it('随机并发补充：多轮交错保存后磁盘始终可解析且凭据保留', async () => {
    const pid = listProviderIds()[0]!
    await writeAggregateSettings({ providers: { [pid]: { apiKey: 'sk-random' } } })

    const jobs: Promise<unknown>[] = []
    for (let i = 0; i < 8; i++) {
      jobs.push(observe(saveGroups([GROUP(`g-random-${i}`)])))
      await tick(Math.floor(Math.random() * 3))
      jobs.push(observe(saveCombos([COMBO(`c-random-${i}`)])))
      await tick(Math.floor(Math.random() * 3))
    }
    const settled = await Promise.allSettled(jobs)
    for (const s of settled) expect(s.status).toBe('fulfilled')

    // 磁盘必须始终可独立解析（不允许坏 JSON）
    const disk = rawDisk(home)
    expect(((disk.parsed['providers'] as Record<string, { apiKey: string }>)[pid]).apiKey).toBe('sk-random')
    // 最后一次请求的字段在盘上
    expect(groupsOf(asStore(disk.parsed)).map(g => g.id)).toEqual(['g-random-7'])
    expect(combosOf(asStore(disk.parsed)).map(c => c.name)).toEqual(['c-random-7'])
    expect(liveStoreLockCount()).toBe(0)
  })
})
