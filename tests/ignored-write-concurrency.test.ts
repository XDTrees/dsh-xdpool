/**
 * `ignored.json` 的并发写（#287 移出/恢复的落盘路径）。
 *
 * 旧实现把所有写入者都指向同一个 `${path}.tmp`：卡片与 CLI（或两个窗口）同时
 * 保存时，两个写者会争用同一个临时文件，后一个 rename 可能拿到 ENOENT，重试时
 * 还会把前一次留下的残骸继续堆在清单旁边。
 *
 * 修复后的约定：
 *   1. 临时文件名包含 `process.pid` 与随机后缀，每次写入都独占一个名字；
 *   2. rename 失败时清掉本次的临时文件，再把错误抛给调用方。
 *
 * 这里拦截 `node:fs/promises` 的 `rename` 只做两件事：记录真实的临时文件名，
 * 并用屏障把两次并发写入都停在 rename 之前（确定性复现竞争），其余行为透传。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmod, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const gate = vi.hoisted(() => ({
  /** 只拦停写向这个清单的 rename。 */
  target: '',
  /** 每次 rename 看到的临时文件名。 */
  temps: [] as string[],
  /** 还需要停在屏障上的 rename 次数。 */
  holdRenames: 0,
  /** 被屏障拦下的 rename：测试逐个放行，避免把“同目标并发 rename”的 Windows 锁竞争混进来。 */
  pendingRenames: [] as (() => void)[],
  /** 期望停下的 rename 数量，以及“已经全部到位”的信号。 */
  expected: 0,
  parked: null as null | { promise: Promise<void>; resolve: () => void },
  /** 测试内把真实 rename 串行化：Windows 对同一目标同时 rename 会 EPERM，
   *  那是另一个问题，不应该混进“临时文件是否共享”的证据里。 */
  renameTail: Promise.resolve(),
  /** 下一次 rename 直接失败，用于验证临时文件清理。 */
  failNextRename: false,
  /** 下一次针对本次写者临时文件的 rm 失败，用于验证原始异常不被清理错误覆盖。 */
  failRmOnce: false,
}))

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: async (oldPath: unknown, newPath: unknown) => {
      if (String(newPath) === gate.target) {
        gate.temps.push(String(oldPath))
        if (gate.holdRenames > 0) {
          gate.holdRenames -= 1
          await new Promise<void>(resolve => {
            gate.pendingRenames.push(resolve)
            if (gate.pendingRenames.length === gate.expected) gate.parked?.resolve()
          })
        }
        if (gate.failNextRename) {
          gate.failNextRename = false
          throw Object.assign(new Error('EPERM: simulated rename failure'), { code: 'EPERM' })
        }
      }
      const run = gate.renameTail
        .catch(() => undefined)
        .then(() => actual.rename(
          oldPath as Parameters<typeof actual.rename>[0],
          newPath as Parameters<typeof actual.rename>[1],
        ))
      gate.renameTail = run.then(() => undefined, () => undefined)
      await run
    },
    rm: async (path: unknown, options?: unknown) => {
      const name = String(path)
      if (gate.failRmOnce && name.startsWith(`${gate.target}.`) && name.endsWith('.tmp')) {
        gate.failRmOnce = false
        throw Object.assign(new Error('EPERM: simulated cleanup failure'), { code: 'EPERM' })
      }
      return actual.rm(
        path as Parameters<typeof actual.rm>[0],
        options as Parameters<typeof actual.rm>[1],
      )
    },
  }
})

import { readIgnoredAccounts, writeIgnoredAccounts } from '../src/ignored.ts'

function parkRenames(count: number): void {
  gate.temps = []
  gate.pendingRenames = []
  gate.expected = count
  gate.renameTail = Promise.resolve()
  let resolveParked!: () => void
  const promise = new Promise<void>(resolve => { resolveParked = resolve })
  gate.parked = { promise, resolve: resolveParked }
  gate.holdRenames = count
}

function tempPattern(path: string): RegExp {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  // pid + 64 位随机数的十六进制后缀（randomBytes(8) → 16 个 hex 字符）。
  return new RegExp(`^${escaped}\\.${String(process.pid)}\\.[0-9a-f]{16}\\.tmp$`, 'u')
}

afterEach(() => {
  gate.target = ''
  gate.temps = []
  gate.holdRenames = 0
  gate.pendingRenames = []
  gate.expected = 0
  gate.parked = null
  gate.renameTail = Promise.resolve()
  gate.failNextRename = false
  gate.failRmOnce = false
})

describe('ignored.json 并发写使用唯一临时文件', () => {
  it('两个并发写者各自持有 pid + 随机后缀的临时文件，且都成功落盘', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xdpool-ignored-concurrent-'))
    const path = join(dir, 'ignored.json')
    gate.target = path
    parkRenames(2)

    const payloads = [
      [{ id: 'acct-a', label: '账号 A', ignoredAt: '2026-12-22T00:00:00.000Z' }],
      [{ id: 'acct-b', label: '账号 B', ignoredAt: '2026-12-22T00:00:01.000Z' }],
    ] as const
    const writes = payloads.map(accounts => writeIgnoredAccounts(accounts, path))
    /*
     * 两个写者都完成临时文件写入、停在 rename 之前。逐个放行而不是同时放行：
     * 本用例要证明的是“旧代码共用一个临时文件，第二次 rename 会 ENOENT”，
     * 不是 Windows 对同一目标同时 rename 的 EPERM（那是另一个问题）。
     */
    await gate.parked!.promise
    for (const release of gate.pendingRenames) release()
    await Promise.all(writes)

    // 旧实现这里只有一个名字：两次写入都指向 `${path}.tmp`。
    expect(gate.temps).toHaveLength(2)
    expect(new Set(gate.temps).size).toBe(2)
    for (const temp of gate.temps) expect(temp).toMatch(tempPattern(path))

    // 后完成的写者留下完整 JSON；并发期间没有撕裂或半截文件。
    const stored = JSON.parse(await readFile(path, 'utf8')) as {
      accounts: { id: string }[]
    }
    expect(stored.accounts).toHaveLength(1)
    expect(['acct-a', 'acct-b']).toContain(stored.accounts[0]?.id)
    expect(await readIgnoredAccounts(path)).toEqual(stored.accounts)

    // 成功 rename 不留下临时文件。
    const leftovers = (await readdir(dir)).filter(name => name.endsWith('.tmp'))
    expect(leftovers).toEqual([])
  })

  it('rename 失败时清掉本次临时文件，再把错误抛给调用方', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xdpool-ignored-cleanup-'))
    const path = join(dir, 'ignored.json')
    const unrelated = join(dir, 'unrelated.tmp')
    await writeFile(unrelated, 'keep-me', 'utf8')
    gate.target = path
    gate.holdRenames = 0
    gate.failNextRename = true

    await expect(writeIgnoredAccounts([
      { id: 'acct-c', label: '账号 C', ignoredAt: '2026-12-22T00:00:02.000Z' },
    ], path)).rejects.toThrow('simulated rename failure')

    const leftovers = (await readdir(dir)).filter(name => name.endsWith('.tmp'))
    // 只清本次的临时文件；同目录里别人的 .tmp 不能被误删。
    expect(leftovers).toEqual(['unrelated.tmp'])
    expect(await readFile(unrelated, 'utf8')).toBe('keep-me')
  })

  it('清理临时文件失败时仍抛出原始 rename 异常，且旁路 .tmp 不受影响', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xdpool-ignored-cleanup-fail-'))
    const path = join(dir, 'ignored.json')
    const unrelated = join(dir, 'unrelated.tmp')
    await writeFile(unrelated, 'keep-me', 'utf8')
    // 让旁路文件在 POSIX 上以 owner-only 模式存在，清理逻辑不应改动它。
    if (process.platform !== 'win32') await chmod(unrelated, 0o600)
    gate.target = path
    gate.holdRenames = 0
    gate.failNextRename = true
    gate.failRmOnce = true

    // rm 抛 EPERM 被吞掉，调用方看到的仍是 rename 的原始错误。
    await expect(writeIgnoredAccounts([
      { id: 'acct-d', label: '账号 D', ignoredAt: '2026-12-22T00:00:03.000Z' },
    ], path)).rejects.toThrow('simulated rename failure')

    expect(await readFile(unrelated, 'utf8')).toBe('keep-me')
    const temps = (await readdir(dir))
      .filter(name => name.endsWith('.tmp') && name !== 'unrelated.tmp')
    // 清理失败，本次临时文件会留下；关键是它没有污染旁路文件，且错误类型正确。
    expect(temps).toHaveLength(1)
    expect(join(dir, temps[0]!)).toMatch(tempPattern(path))
    if (process.platform !== 'win32') {
      const stats = await stat(join(dir, temps[0]!))
      expect(stats.mode & 0o777).toBe(0o600)
    }
  })
})
