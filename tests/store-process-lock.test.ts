/**
 * R1c：跨进程互斥的补充用例。
 *
 *   - 不同数据根（不同锁端点）互不阻塞：一条路径被持有时，另一条路径立即取得；
 *   - 持有者被强制结束后锁随之释放：Windows 上具名管道由系统回收，不需要任何
 *     清理或抢锁；等待方在持有者消失后取得锁并完成；
 *   - work 抛错时锁被释放，下一次可以立即取得。
 */
import { describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { pathToFileURL } from 'node:url'
import { withProcessLock } from '../src/store-process-lock.ts'

const repoRoot = resolvePath(__dirname, '..')
const holderScript = join(repoRoot, 'tests', 'fixtures', 'process-lock-holder.mts')

function isolatedRoot(): string {
  const tmp = join(repoRoot, '.tmp')
  mkdirSync(tmp, { recursive: true })
  return mkdtempSync(join(tmp, 'r1c-lock-'))
}

describe('跨进程互斥（R1c）', () => {
  it('不同路径互不阻塞', async () => {
    const root = isolatedRoot()
    let release!: () => void
    const holding = new Promise<void>(resolve => { release = resolve })
    const held = withProcessLock(join(root, 'a.json'), async () => { await holding; return 'a' })
    await new Promise(resolve => setTimeout(resolve, 100))
    const started = Date.now()
    expect(await withProcessLock(join(root, 'b.json'), async () => 'b')).toBe('b')
    expect(Date.now() - started).toBeLessThan(1000)
    release()
    expect(await held).toBe('a')
  })

  it('work 抛错后锁被释放', async () => {
    const root = isolatedRoot()
    await expect(withProcessLock(join(root, 'c.json'), async () => { throw new Error('boom') })).rejects.toThrow('boom')
    expect(await withProcessLock(join(root, 'c.json'), async () => 'again', 1000)).toBe('again')
  })

  it('持有者被强制结束后，等待方取得锁并完成', async () => {
    const root = isolatedRoot()
    const target = join(root, 'shared.json')
    const marker = join(root, 'holder-ready')
    const holder = spawn(process.execPath, [holderScript], {
      env: { ...process.env, LOCK_TARGET: target, LOCK_MARKER: marker },
      stdio: 'ignore',
    })
    try {
      const deadline = Date.now() + 20_000
      while (!existsSync(marker)) {
        if (Date.now() > deadline) throw new Error('持有者未在期限内取得锁')
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
      }
      // 持有者存活时拿不到锁：用很短的等待上限验证“被挡住”
      await expect(withProcessLock(target, async () => 'x', 300)).rejects.toThrow('无法取得')
      holder.kill()
      const started = Date.now()
      expect(await withProcessLock(target, async () => 'after-kill', 5000)).toBe('after-kill')
      expect(Date.now() - started).toBeLessThan(5000)
    } finally {
      holder.kill()
    }
  })
})
