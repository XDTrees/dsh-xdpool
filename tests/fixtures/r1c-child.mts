/**
 * R1c（F01）跨进程子进程：用真实 Node 运行真实的 saveGroups / saveCombos。
 *
 * 由 tests/aggregate-store-cross-process.test.ts 启动。协议全部基于磁盘标记：
 *   - 角色 A 写 groups。它在本进程的第一次换档（rename）之前写 <marker>.a-ready，
 *     然后驻停等待 <marker>.open —— 模拟「A 已读完快照并停在临界区内」；
 *   - 角色 B 写 combos。调用保存之前写 <marker>.b-attempt，保存成功后由主程序
 *     看到 <marker>.b-ok。存在跨进程互斥时，B 必须等到 A 换档完成才能继续。
 *
 * 换档注入：修改 node:fs/promises 的默认导出对象，再调用 syncBuiltinESMExports()
 * 让 store.ts 顶层 import 的 rename 绑定同步更新；之后才导入被测模块。
 */
import { existsSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import fsp from 'node:fs/promises'

const role = process.env['CHILD_ROLE'] ?? ''
const marker = process.env['MARKER_FILE'] ?? ''
const storeUrl = process.env['CHILD_STORE_URL'] ?? ''
const WAIT_MS = 25_000

if (role === '' || marker === '' || storeUrl === '') {
  console.error('CHILD_ROLE / MARKER_FILE / CHILD_STORE_URL are required')
  process.exit(2)
}

async function waitFor(file: string, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`r1c child ${role}: timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

async function main(): Promise<void> {
  const actualRename = fsp.rename.bind(fsp)
  let paused = false
  fsp.rename = (async (oldPath: Parameters<typeof actualRename>[0], newPath: Parameters<typeof actualRename>[1]) => {
    if (role === 'A' && !paused && String(newPath).endsWith('aggregate.json')) {
      paused = true
      writeFileSync(`${marker}.a-ready`, '')
      await waitFor(`${marker}.open`, 'gate.open')
    }
    return actualRename(oldPath, newPath)
  }) as typeof fsp.rename
  syncBuiltinESMExports()

  const { saveGroups, saveCombos } = await import(storeUrl)
  if (role === 'A') {
    await saveGroups([{ id: 'gA-proc', name: '进程A组', members: ['m1'], strategy: 'ordered', enabled: true }])
  } else {
    writeFileSync(`${marker}.b-attempt`, '')
    await saveCombos([{ name: 'cB-proc', models: ['m1'], strategy: 'fallback', enabled: true }])
  }
  writeFileSync(`${marker}.${role.toLowerCase()}-ok`, '')
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    writeFileSync(`${marker}.${role.toLowerCase()}-err`, String(error instanceof Error ? error.message : error))
    process.exit(1)
  },
)
