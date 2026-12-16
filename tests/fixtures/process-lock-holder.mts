/**
 * R1c：持有跨进程锁的子进程。取得锁后写 marker，然后一直驻留直到被父进程结束。
 * 由 tests/store-process-lock.test.ts 启动；不写任何业务数据。
 */
import { writeFileSync } from 'node:fs'
import { withProcessLock } from '../../src/store-process-lock.ts'

const target = process.env['LOCK_TARGET'] ?? ''
const marker = process.env['LOCK_MARKER'] ?? ''
if (target === '' || marker === '') {
  console.error('LOCK_TARGET / LOCK_MARKER are required')
  process.exit(2)
}

void withProcessLock(target, async () => {
  writeFileSync(marker, '')
  await new Promise<void>(() => { setInterval(() => {}, 1000) })
})
