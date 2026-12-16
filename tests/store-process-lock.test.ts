/**
 * R1c：跨进程互斥的补充用例。
 *
 *   - 不同数据根（不同锁端点）互不阻塞：一条路径被持有时，另一条路径立即取得；
 *   - work 抛错时锁被释放，下一次可以立即取得；
 *   - 多个真实进程并发读-改-写同一计数器：全部串行、无丢失更新；
 *   - 持有者被强制终止后的行为**按平台区分**：
 *       Windows：具名管道由系统回收，下一次获取锁直接成功，不需要任何清理；
 *       Unix：域套接字文件会残留，按既有保护策略安全报错（含端点路径），
 *             人工清理残留后可重新获取。两个分支各自断言自己平台的预期。
 */
import { describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { withProcessLock, processLockEndpoint } from '../src/store-process-lock.ts'

const repoRoot = resolvePath(__dirname, '..')
const holderScript = join(repoRoot, 'tests', 'fixtures', 'process-lock-holder.mts')
const workerScript = join(repoRoot, 'tests', 'fixtures', 'process-lock-worker.mts')

function isolatedRoot(): string {
  const tmp = join(repoRoot, '.tmp')
  mkdirSync(tmp, { recursive: true })
  return mkdtempSync(join(tmp, 'r1c-lock-'))
}

/** 启动持有者并等它真正拿到锁。 */
function startHolder(target: string, marker: string): ChildProcess {
  const holder = spawn(process.execPath, [holderScript], {
    env: { ...process.env, LOCK_TARGET: target, LOCK_MARKER: marker },
    stdio: 'ignore',
  })
  const deadline = Date.now() + 20_000
  while (!existsSync(marker)) {
    if (Date.now() > deadline) {
      holder.kill()
      throw new Error('持有者未在期限内取得锁')
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  }
  return holder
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

  /**
   * 真实多进程竞争：每个子进程都在锁内读同一个计数器、故意停留 20ms、写回 +1。
   * 没有跨进程互斥时它们会读到同一个旧值，最终计数小于进程数；有互斥时全部串行。
   */
  it('多进程并发读-改-写同一计数器：全部串行，无丢失更新', async () => {
    const root = isolatedRoot()
    const counter = join(root, 'counter.json')
    writeFileSync(counter, JSON.stringify({ n: 0 }), 'utf8')
    const workers = 6
    const exits: Promise<{ code: number | null; stderr: string }>[] = []
    for (let i = 0; i < workers; i += 1) {
      const child = spawn(process.execPath, [workerScript], {
        env: { ...process.env, LOCK_TARGET: counter, COUNTER_FILE: counter, WORK_MS: '20' },
        stdio: ['ignore', 'ignore', 'pipe'],
      })
      exits.push(waitExit(child))
    }
    const results = await Promise.all(exits)
    for (const result of results) expect(result.code, result.stderr).toBe(0)
    expect(JSON.parse(readFileSync(counter, 'utf8'))).toEqual({ n: workers })
  }, 60_000)
})

/**
 * Windows：具名管道不是文件系统对象，持有者被强制终止后由系统回收。
 * 下一次获取锁必须直接成功，且进程侧不需要任何清理动作。
 */
describe.skipIf(process.platform !== 'win32')('强制终止持有者（Windows）', () => {
  it('系统释放具名管道，下一次获取锁直接成功', async () => {
    const root = isolatedRoot()
    const target = join(root, 'shared.json')
    const marker = join(root, 'holder-ready')
    const endpoint = processLockEndpoint(target)
    // 前置：Windows 上是具名管道，不是磁盘上的套接字文件
    expect(endpoint.startsWith('\\\\.\\pipe\\')).toBe(true)
    expect(existsSync(endpoint)).toBe(false)

    const holder = startHolder(target, marker)
    try {
      // 持有者存活时拿不到锁（用很短的等待上限，避免长等）
      await expect(withProcessLock(target, async () => 'x', 300)).rejects.toThrow('无法取得')
      holder.kill()
      await waitExit(holder)

      // 系统已回收管道：没有残留文件，也不报「锁残留」
      expect(existsSync(endpoint)).toBe(false)
      const started = Date.now()
      expect(await withProcessLock(target, async () => 'after-kill', 5000)).toBe('after-kill')
      expect(Date.now() - started).toBeLessThan(5000)
    } finally {
      holder.kill()
    }
  })
})

/**
 * Unix：持有者被强制终止后域套接字文件残留。既有保护策略是「识别残留、安全报错、
 * 不自动删除也不抢锁」，所以这里断言报错文案带端点路径，再人工清理后重新获取。
 *
 * 该分支在 Windows 上跳过；CI 的 Linux 任务会执行它。清理用 unlink 删除本次测试
 * 自己创建的套接字（POSIX socket 不是可回收的普通文件，且位于测试隔离目录内）。
 */
describe.skipIf(process.platform === 'win32')('强制终止持有者（Unix）', () => {
  it('识别残留并安全报错；清理残留后可重新获取', async () => {
    const root = isolatedRoot()
    const target = join(root, 'shared.json')
    const marker = join(root, 'holder-ready')
    const endpoint = processLockEndpoint(target)
    expect(endpoint.endsWith('.sock')).toBe(true)

    const holder = startHolder(target, marker)
    try {
      await expect(withProcessLock(target, async () => 'x', 300)).rejects.toThrow('无法取得')
      holder.kill('SIGKILL')
      await waitExit(holder)

      // 残留的 socket 文件仍在，且获取锁按保护策略安全报错
      expect(existsSync(endpoint)).toBe(true)
      const failure = withProcessLock(target, async () => 'never', 3000)
      await expect(failure).rejects.toThrow('跨进程锁残留')
      await expect(failure).rejects.toThrow(endpoint)

      // 人工清理残留后可以重新获取
      unlinkSync(endpoint)
      expect(existsSync(endpoint)).toBe(false)
      expect(await withProcessLock(target, async () => 'after-cleanup', 5000)).toBe('after-cleanup')
    } finally {
      holder.kill()
      if (existsSync(endpoint)) { try { unlinkSync(endpoint) } catch { /* ignore */ } }
    }
  })
})

/** 等待子进程退出，并把 stderr 带进失败信息。 */
function waitExit(child: ChildProcess): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null) { resolve({ code: child.exitCode, stderr: '' }); return }
    let stderr = ''
    child.stderr?.on('data', chunk => { stderr += String(chunk) })
    child.once('error', reject)
    child.once('exit', code => resolve({ code, stderr }))
  })
}
