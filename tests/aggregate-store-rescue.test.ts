/**
 * R1b（F02）：聚合配置写入前的坏档救援与保护。
 *
 * 契约（refactoring-roadmap.md R1b + architecture-audit.md F02）：
 *   - 写前区分文件状态：不存在（正常新建）、可读、空白、损坏、读失败——不得把读失败当「不存在」；
 *   - 需要救援时：唯一副本、复制成功、逐字节一致、不覆盖既有救援文件（同名冲突换名）；
 *   - 救援失败：本次写入失败、调用方收到错误、原件逐字节不变、无新文件；
 *   - 正常新建与既有成功救援行为保留；doubao-store 等外部调用方的尽力而为契约不变。
 *
 * 失败注入全部确定性：
 *   - node:fs copyFileSync 注入抛错一次（救援复制失败）；
 *   - node:fs readFileSync 注入 EACCES 一次（读拒绝）；
 *   - node:fs/promises readFile 注入 EACCES 一次（事务内异步读拒绝）；
 *   - node:fs/promises writeFile 注入抛错一次（换档前写失败）；
 *   - node:fs/promises rename 注入抛错一次（换档断点）；
 *   - Date.now 固定（同名冲突）。
 * 定时器只防挂，顺序与成败判定全部基于磁盘字节与 promise 结算状态。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  aggregateSettingsPath,
  groupsOf,
  readAggregateSettings,
  writeAggregateSettings,
  type AggregateStore,
} from '../src/store.ts'
import { liveStoreLockCount } from '../src/store-lock.ts'
import { listProviderIds } from '../src/providers.ts'

const gate = vi.hoisted(() => ({
  /** inject copyFileSync 抛错剩余次数（data-guard 救援复制） */
  failCopyLeft: 0,
  /** inject readFileSync 抛错剩余次数（读拒绝） */
  failReadLeft: 0,
  /** readFileSync 注入的 errno code */
  failReadCode: 'EACCES',
  /** inject fs/promises writeFile 抛错剩余次数（临时文件写） */
  failWriteLeft: 0,
  /** inject fs/promises rename 抛错剩余次数（换档断点） */
  failRenameLeft: 0,
  /** 注入匹配的路径前缀（aggregate.json） */
  path: '' as string,
  /** inject fs/promises readFile 抛错剩余次数（事务内异步读取被拒绝） */
  failAsyncReadLeft: 0,
  failAsyncReadCode: 'EACCES',
}))

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    copyFileSync: (src: unknown, dest: unknown) => {
      if (gate.failCopyLeft > 0 && String(dest).includes('.unreadable-')) {
        gate.failCopyLeft -= 1
        throw new Error('injected copy failure')
      }
      return actual.copyFileSync(src as Parameters<typeof actual.copyFileSync>[0], dest as Parameters<typeof actual.copyFileSync>[1])
    },
    readFileSync: (path: unknown, options?: unknown) => {
      if (gate.failReadLeft > 0 && String(path) === gate.path) {
        gate.failReadLeft -= 1
        const e = new Error('injected read denial') as NodeJS.ErrnoException
        e.code = gate.failReadCode
        throw e
      }
      return actual.readFileSync(path as Parameters<typeof actual.readFileSync>[0], options as Parameters<typeof actual.readFileSync>[1])
    },
  }
})

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: async (path: unknown, options?: unknown) => {
      if (gate.failAsyncReadLeft > 0 && String(path) === gate.path) {
        gate.failAsyncReadLeft -= 1
        const e = new Error('injected async read denial') as NodeJS.ErrnoException
        e.code = gate.failAsyncReadCode
        throw e
      }
      return actual.readFile(path as Parameters<typeof actual.readFile>[0], options as Parameters<typeof actual.readFile>[1])
    },
    writeFile: async (path: unknown, data: unknown, options?: unknown) => {
      const s = String(path)
      if (gate.failWriteLeft > 0 && s.startsWith(gate.path) && s.endsWith('.tmp')) {
        gate.failWriteLeft -= 1
        throw new Error('injected write failure')
      }
      return actual.writeFile(path as Parameters<typeof actual.writeFile>[0], data as Parameters<typeof actual.writeFile>[1], options as Parameters<typeof actual.writeFile>[2])
    },
    rename: async (oldPath: unknown, newPath: unknown) => {
      if (gate.failRenameLeft > 0 && String(newPath) === gate.path) {
        gate.failRenameLeft -= 1
        throw new Error('injected rename failure (simulated breakpoint)')
      }
      return actual.rename(oldPath as Parameters<typeof actual.rename>[0], newPath as Parameters<typeof actual.rename>[1])
    },
  }
})

import { saveGroups } from '../src/store.ts'

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'xdpool-r1b-'))
  process.env['DSH_HOME'] = home
  gate.path = join(home, '.xdpool', 'aggregate.json')
  gate.failCopyLeft = 0
  gate.failReadLeft = 0
  gate.failWriteLeft = 0
  gate.failRenameLeft = 0
  gate.failAsyncReadLeft = 0
})

afterEach(() => {
  vi.restoreAllMocks()
  delete process.env['DSH_HOME']
  gate.failCopyLeft = 0
  gate.failReadLeft = 0
  gate.failWriteLeft = 0
  gate.failRenameLeft = 0
  gate.failAsyncReadLeft = 0
  rmSync(home, { recursive: true, force: true })
})

const GROUP = (id: string) => ({ id, name: `组-${id}`, members: ['m1'], strategy: 'ordered' as const, enabled: true })
const asStore = (parsed: unknown): AggregateStore => parsed as unknown as AggregateStore
const CORRUPT = '{"version":1,"groups":[{"id":"broken"'

/** 原件字节（救援判定基准） */
const originalBytes = (): Buffer => readFileSync(join(home, '.xdpool', 'aggregate.json'))
/** 读取救援文件字节 */
const rescueBytes = (name: string): Buffer => readFileSync(join(home, '.xdpool', name))
/** 列出 .xdpool 下的救援/临时文件 */
const auxFiles = (): string[] => {
  try { return readdirSync(join(home, '.xdpool')).filter(f => f !== 'aggregate.json') } catch { return [] }
}

describe('aggregate.json 坏档救援与写前保护（R1b / F02）', () => {
  it('串行对照：正常 JSON 保存成功，无救援文件', async () => {
    await saveGroups([GROUP('g-ok')])
    const disk = JSON.parse(readFileSync(join(home, '.xdpool', 'aggregate.json'), 'utf8')) as Record<string, unknown>
    expect(groupsOf(asStore(disk)).map(g => g.id)).toEqual(['g-ok'])
    expect(auxFiles()).toEqual([])
  })

  it('残损 JSON + 救援复制成功：原件副本逐字节一致、保存成功、副本内容可找回', async () => {
    const dir = join(home, '.xdpool')
    mkdirAndWrite(dir, 'aggregate.json', CORRUPT)
    const before = originalBytes()

    await saveGroups([GROUP('g-rescued')])

    // 原件副本存在且逐字节一致
    const aux = auxFiles().filter(f => f.startsWith('aggregate.json.unreadable-'))
    expect(aux.length).toBe(1)
    expect(rescueBytes(aux[0]!).equals(before)).toBe(true)
    // 新文档可读
    const disk = JSON.parse(readFileSync(join(dir, 'aggregate.json'), 'utf8')) as Record<string, unknown>
    expect(groupsOf(asStore(disk)).map(g => g.id)).toEqual(['g-rescued'])
    expect(liveStoreLockCount()).toBe(0)
  })

  it('空白文件：不救援、正常写入', async () => {
    mkdirAndWrite(join(home, '.xdpool'), 'aggregate.json', '   \n')
    await saveGroups([GROUP('g-blank')])
    const disk = JSON.parse(readFileSync(join(home, '.xdpool', 'aggregate.json'), 'utf8')) as Record<string, unknown>
    expect(groupsOf(asStore(disk)).map(g => g.id)).toEqual(['g-blank'])
    expect(auxFiles()).toEqual([])
  })

  it('同名冲突：固定时钟下不覆盖既有救援文件，原件字节另存为新副本', async () => {
    const dir = join(home, '.xdpool')
    mkdirAndWrite(dir, 'aggregate.json', CORRUPT)
    const before = originalBytes()
    // 预置同名救援文件（不同内容）并冻结时钟使目标名冲突
    const frozen = 1700000000000
    const existingName = `aggregate.json.unreadable-${frozen}`
    mkdirAndWrite(dir, existingName, '{"existing":"rescue-of-an-older-run"}')
    const existingBefore = rescueBytes(existingName)
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(frozen)
    try {
      await saveGroups([GROUP('g-conflict')])
    } finally { nowSpy.mockRestore() }

    // 既有救援文件逐字节不变
    expect(rescueBytes(existingName).equals(existingBefore)).toBe(true)
    // 原件字节保存在新的、不同名的副本里
    const aux = auxFiles().filter(f => f.startsWith('aggregate.json.unreadable-') && f !== existingName)
    expect(aux.length).toBe(1)
    expect(rescueBytes(aux[0]!).equals(before)).toBe(true)
    // 新文档可读
    const disk = JSON.parse(readFileSync(join(dir, 'aggregate.json'), 'utf8')) as Record<string, unknown>
    expect(groupsOf(asStore(disk)).map(g => g.id)).toEqual(['g-conflict'])
  })

  it('救援复制失败：写入失败、原件逐字节不变、无新文件、无遗留锁', async () => {
    const dir = join(home, '.xdpool')
    mkdirAndWrite(dir, 'aggregate.json', CORRUPT)
    const before = originalBytes()
    gate.failCopyLeft = 1

    await expect(saveGroups([GROUP('g-copyfail')])).rejects.toThrow(/救援失败|rescue copy failed/)

    expect(originalBytes().equals(before)).toBe(true)
    expect(auxFiles()).toEqual([])
    expect(liveStoreLockCount()).toBe(0)
  })

  it('读拒绝（EACCES）：不得当作文件不存在，写入失败、原件不变', async () => {
    const dir = join(home, '.xdpool')
    mkdirAndWrite(dir, 'aggregate.json', CORRUPT)
    const before = originalBytes()
    gate.failReadLeft = 1
    gate.failReadCode = 'EACCES'

    await expect(saveGroups([GROUP('g-denied')])).rejects.toThrow(/读取失败|拒绝写入/)

    expect(originalBytes().equals(before)).toBe(true)
    expect(auxFiles()).toEqual([])
    expect(liveStoreLockCount()).toBe(0)
  })

  it('救援成功后临时写失败：救援副本保留且逐字节一致、原件不变、无临时残留', async () => {
    const dir = join(home, '.xdpool')
    mkdirAndWrite(dir, 'aggregate.json', CORRUPT)
    const before = originalBytes()
    gate.failWriteLeft = 1

    await expect(saveGroups([GROUP('g-writefail')])).rejects.toThrow('injected write failure')

    // 救援副本已就位且与原件一致
    const aux = auxFiles().filter(f => f.startsWith('aggregate.json.unreadable-'))
    expect(aux.length).toBe(1)
    expect(rescueBytes(aux[0]!).equals(before)).toBe(true)
    // 原件不变，无临时残留
    expect(originalBytes().equals(before)).toBe(true)
    expect(auxFiles().filter(f => f.endsWith('.tmp'))).toEqual([])
    expect(liveStoreLockCount()).toBe(0)
  })

  it('换档断点（rename 失败）：救援副本保留、原件不变', async () => {
    const dir = join(home, '.xdpool')
    mkdirAndWrite(dir, 'aggregate.json', CORRUPT)
    const before = originalBytes()
    gate.failRenameLeft = 1

    await expect(saveGroups([GROUP('g-breakpoint')])).rejects.toThrow('simulated breakpoint')

    const aux = auxFiles().filter(f => f.startsWith('aggregate.json.unreadable-'))
    expect(aux.length).toBe(1)
    expect(rescueBytes(aux[0]!).equals(before)).toBe(true)
    expect(originalBytes().equals(before)).toBe(true)
    expect(auxFiles().filter(f => f.endsWith('.tmp'))).toEqual([])
    expect(liveStoreLockCount()).toBe(0)
  })

  it('事务内异步读取被拒绝（EACCES）时不得当作空文档覆盖', async () => {
    const dir = join(home, '.xdpool')
    const pid = listProviderIds()[0]!
    mkdirAndWrite(dir, 'aggregate.json', JSON.stringify({
      version: 1,
      providers: { [pid]: { apiKey: 'sk-keep' } },
      futureTopLevel: { keep: true },
    }, null, 2))
    const before = originalBytes()
    // 只让事务内的异步 readFile（fs/promises）失败一次；同步读前检查与 readRawJson 都正常
    gate.failAsyncReadLeft = 1
    gate.failAsyncReadCode = 'EACCES'
    let outcome: 'fulfilled' | 'rejected' = 'fulfilled'
    let message = ''
    try {
      await saveGroups([GROUP('g-async-denied')]).then(
        () => undefined,
        (error: Error) => { outcome = 'rejected'; message = String(error?.message) },
      )
    } finally {
      gate.failAsyncReadLeft = 0
    }

    // 读失败即拒绝写入，原件逐字节不变。若保存成功且 providers 丢失即为缺陷（red）
    expect(outcome).toBe('rejected')
    // 拒绝原因必须是读取失败的保护性拒绝，而不是别的错误
    expect(message).toMatch(/读取失败|拒绝写入/)
    expect(originalBytes().equals(before)).toBe(true)
    expect(auxFiles()).toEqual([])
    expect(liveStoreLockCount()).toBe(0)
  })

  it('readAggregateSettings 对可读文档的回读不受影响（正常兼容）', async () => {
    const pid = listProviderIds()[0]!
    await writeAggregateSettings({ providers: { [pid]: { apiKey: 'sk-keep' } } })
    const store = await readAggregateSettings()
    expect(store.providers?.[pid]?.apiKey).toBe('sk-keep')
    await saveGroups([GROUP('g-compat')])
    const after = await readAggregateSettings()
    expect(after.providers?.[pid]?.apiKey).toBe('sk-keep')
    expect(groupsOf(after).map(g => g.id)).toEqual(['g-compat'])
    expect(existsSync(join(home, '.xdpool', 'aggregate.json'))).toBe(true)
  })
})

// ---------------------------------------------------------------------------
function mkdirAndWrite(dir: string, name: string, content: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), content, 'utf8')
}
