/**
 * R1c 实测用子进程：在跨进程锁内对同一 JSON 计数器做一次读-改-写。
 *
 * 没有跨进程互斥时，多个进程会读到同一个旧值，最终计数小于进程数；
 * 有互斥时全部串行，最终计数等于进程数。
 *
 * 环境变量：
 *   LOCK_TARGET  锁键（计数器的规范路径）
 *   COUNTER_FILE 计数器文件
 *   WORK_MS      读到旧值后故意停留的毫秒数，放大竞态窗口
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { withProcessLock } from '../../src/store-process-lock.ts'

const target = process.env['LOCK_TARGET'] ?? ''
const counterFile = process.env['COUNTER_FILE'] ?? ''
const workMs = Number(process.env['WORK_MS'] ?? '20')
if (target === '' || counterFile === '') {
  console.error('LOCK_TARGET / COUNTER_FILE are required')
  process.exit(2)
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

await withProcessLock(target, async () => {
  const current = JSON.parse(readFileSync(counterFile, 'utf8')) as { n: number }
  await sleep(Number.isFinite(workMs) && workMs > 0 ? workMs : 20)
  writeFileSync(counterFile, JSON.stringify({ n: current.n + 1 }), 'utf8')
})
