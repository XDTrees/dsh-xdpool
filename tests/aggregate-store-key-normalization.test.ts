/**
 * R1a 修复第 1 轮（Codex W20 两个阻断）新增回归。
 *
 * 阻断 1 —— 锁键未规范化：同一磁盘文件被两个不同的锁键各持一条队列。
 *   反例：先以「绝对 DSH_HOME」发起 saveGroups 并令其停在受控屏障上；
 *   再以「相对 DSH_HOME」（同目录，基于 cwd 解析）发起 saveCombos。
 *   修复前：两把锁互不相干，saveCombos 不排队、直接在 saveGroups 的事务中间落盘；
 *   修复后：事务入口一次解析出规范路径，锁键与读写共用同一身份，saveCombos 必须排队，
 *   释放屏障后两项都保留。断言同时记录两个 DSH_HOME 解析出的路径指向同一磁盘文件。
 *
 * 阻断 2 —— 测试确定性：排队/顺序证据不再用定时磁盘轮询，改为「受控入口 + 换档事件」：
 *   - rename mock 记录每次换档（旧→新）的完成顺序，屏障在 finally 中无条件释放；
 *   - 每个并发 Promise 启动时立即用 handler 接管拒绝，结束后统一汇总；
 *   - 定时器只作防挂超时（从未用作「操作未发生」的证据）。
 * 本文件只含本轮新增用例；原 R1a 矩阵在 aggregate-store-transaction.test.ts 中继续运行。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'

const gate = vi.hoisted(() => ({
  /** 受控的规范 aggregate.json 路径（绝对形式） */
  path: '',
  /** 需要拦停的该路径 readFile 次数 */
  holdReads: 0,
  readsSeen: [] as string[],
  /** 需要拦停的该路径 rename 次数 */
  holdRenames: 0,
  readGate: null as null | { promise: Promise<void>; release: () => void },
  renameGate: null as null | { promise: Promise<void>; release: () => void },
}))

type GateBox = { promise: Promise<void>; release: () => void }
function enterGate(state: { readGate: GateBox | null; renameGate: GateBox | null }, kind: 'readGate' | 'renameGate'): Promise<void> {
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
function expectQueuedOrder(mark: number, key: string): void {
  const events = observation.events.slice(mark)
  const requests = events.filter(event => event.phase === 'request')
  expect(requests.map(event => event.key)).toEqual([key, key])
  const first = requests[0]!.id!
  const second = requests[1]!.id!
  expect(events.map(event => `${event.phase}:${event.id ?? ''}`)).toEqual([
    `request:${first}`,
    `enter:${first}`,
    `request:${second}`,
    'rename:',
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
  expectQueuedOrder(mark, key)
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
    rename: async (oldPath: unknown, newPath: unknown) => {
      const s = String(newPath)
      if (gate.holdRenames > 0 && s === gate.path) {
        gate.holdRenames -= 1
        await enterGate(gate, 'renameGate')
      }
      await actual.rename(
        oldPath as Parameters<typeof actual.rename>[0],
        newPath as Parameters<typeof actual.rename>[1],
      )
      // 只在真实 rename 完成后记录
      if (s.endsWith('aggregate.json')) {
        observation.events.push({ phase: 'rename', key: s })
      }
    },
  }
})

import {
  aggregateSettingsPath,
  writeAggregateSettings,
  combosOf,
  groupsOf,
  readAggregateSettings,
  saveCombos,
  saveGroups,
  type AggregateStore,
} from '../src/store.ts'
import { liveStoreLockCount } from '../src/store-lock.ts'
import { listProviderIds } from '../src/providers.ts'

const asStore = (parsed: unknown): AggregateStore => parsed as unknown as AggregateStore

let home: string
const madeHomes: string[] = []

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'xdpool-r1a-fix-'))
  madeHomes.push(home)
  process.env['DSH_HOME'] = home
  gate.path = ''
  gate.holdReads = 0
  gate.holdRenames = 0
  gate.readsSeen = []
  gate.readGate = null
  gate.renameGate = null
  observation.nextId = 0
  observation.events = []
  pending.length = 0
})

afterEach(async () => {
  // 屏障无条件释放（finally 语义），失败也不得留下未处理拒绝
  gate.readGate?.release()
  gate.renameGate?.release()
  gate.holdReads = 0
  gate.holdRenames = 0
  // 所有并发 Promise 结算后再清理（拒绝已在启动时接管）
  await Promise.allSettled(pending)
  delete process.env['DSH_HOME']
  for (const dir of madeHomes.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const GROUP = (id: string) => ({ id, name: `组-${id}`, members: ['m1'], strategy: 'ordered' as const, enabled: true })
const COMBO = (name: string) => ({ name, models: ['m1'], strategy: 'fallback' as const, enabled: true })

describe('R1a 修复第 1 轮：锁键规范化 + 顺序证据确定性', () => {
  it.skipIf(isAbsolute(relative(process.cwd(), tmpdir())))(
    '锁键反例：绝对与相对 DSH_HOME 指向同一文件时共享同一事务队列（临时根与 cwd 跨盘时跳过）',
    async () => {
    // 标准 path.relative：仅当临时根在 cwd 之下时才给出真正的相对路径；跨盘由 skipIf 明确跳过，
    // 不默默退化成绝对路径自测。
    const absoluteHome = resolve(home)
    const relativeHome = relativeTo(process.cwd(), absoluteHome)
    expect(isAbsolute(relativeHome)).toBe(false)
    expect(relativeHome).not.toBe(absoluteHome)
    expect(resolve(relativeHome)).toBe(absoluteHome)
    const fileViaAbsolute = join(absoluteHome, '.xdpool', 'aggregate.json')
    expect(resolve(join(relativeHome, '.xdpool', 'aggregate.json'))).toBe(fileViaAbsolute)

    gate.path = fileViaAbsolute
    gate.holdReads = 1
    // 两个 DSH_HOME 形式的锁键都必须是同一规范路径；排队顺序由真实锁事件证明
    await queuedPair(
      () => {
      process.env['DSH_HOME'] = absoluteHome
        expect(aggregateSettingsPath()).toBe(fileViaAbsolute)
        return saveGroups([GROUP('g-locked')])
      },
      () => {
      process.env['DSH_HOME'] = relativeHome
        expect(aggregateSettingsPath()).toBe(fileViaAbsolute)
        return saveCombos([COMBO('c-locked')])
      },
      () => gate.readGate !== null,
      () => gate.readGate?.release(),
    )
    // 同一文件，两项都保留
    const disk = JSON.parse(readFileSync(fileViaAbsolute, 'utf8')) as Record<string, unknown>
    expect(groupsOf(asStore(disk)).map(g => g.id)).toEqual(['g-locked'])
    expect(combosOf(asStore(disk)).map(c => c.name)).toEqual(['c-locked'])
    expect(liveStoreLockCount()).toBe(0)
    },
  )

  it('换档事件顺序：同字段并发按请求顺序生效（真实 rename 完成后才记录）', async () => {
    await saveGroups([GROUP('seed')])
    gate.path = aggregateSettingsPath()!
    gate.holdRenames = 1
    // pB 的 rename 被拦停（真实 rename 尚未发生，磁盘仍是 seed）；pC 到达锁入口即释放。
    await queuedPair(
      () => saveGroups([GROUP('gB')]),
      () => {
        const disk1 = JSON.parse(readFileSync(gate.path, 'utf8')) as Record<string, unknown>
        expect(groupsOf(asStore(disk1)).map(g => g.id)).toEqual(['seed'])
        return saveGroups([GROUP('gC')])
      },
      () => gate.renameGate !== null,
      () => gate.renameGate?.release(),
    )

    // 事件顺序：request1 → enter1 → request2 → rename(gB) → exit1 → enter2 → rename(gC) → exit2
    const disk = JSON.parse(readFileSync(gate.path, 'utf8')) as Record<string, unknown>
    expect(groupsOf(asStore(disk)).map(g => g.id)).toEqual(['gC'])
    expect(liveStoreLockCount()).toBe(0)
  })

  it('全表写先请求：后继字段保存基于替换后的文档', async () => {
    const pid = listProviderIds()[0]!
    await writeAggregateSettings({
      combos: [COMBO('seed-chain')],
      groups: [GROUP('seed-group')],
    })
    gate.path = aggregateSettingsPath()!
    gate.holdRenames = 1
    // 全表替换停在 rename 屏障上；saveGroups 到达锁入口即释放
    await queuedPair(
      () => writeAggregateSettings({ providers: { [pid]: { apiKey: 'sk-full' } } }),
      () => saveGroups([GROUP('g-after-full')]),
      () => gate.renameGate !== null,
      () => gate.renameGate?.release(),
    )

    // 显式替换语义：providers-only 全表写清掉 combos/groups；随后的 saveGroups 在其结果上追加 groups
    const disk = JSON.parse(readFileSync(gate.path, 'utf8')) as Record<string, unknown>
    const providers = disk['providers'] as Record<string, { apiKey?: string }> | undefined
    expect(providers?.[pid]?.apiKey).toBe('sk-full')
    expect(disk['combos']).toBeUndefined()
    expect(groupsOf(asStore(disk)).map(g => g.id)).toEqual(['g-after-full'])
    expect(liveStoreLockCount()).toBe(0)
  })

  it('字段保存先请求：旧快照已固定，后排队的全表替换最终清除旧字段', async () => {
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

    // 按请求顺序：全表替换最后生效，groups/combos 被显式清除
    const disk = JSON.parse(readFileSync(gate.path, 'utf8')) as Record<string, unknown>
    const providers = disk['providers'] as Record<string, { apiKey?: string }> | undefined
    expect(providers?.[pid]?.apiKey).toBe('sk-full')
    expect(disk['groups']).toBeUndefined()
    expect(disk['combos']).toBeUndefined()
    expect(liveStoreLockCount()).toBe(0)
  })
})

/** 标准 path.relative 的薄包装，仅用于让调用处语义更直白。 */
function relativeTo(from: string, to: string): string {
  return relative(from, to)
}
