/**
 * R1c（F01）：两个独立 Node 进程交错写同一份 aggregate.json，字段不得互相覆盖。
 *
 * 契约（refactoring-roadmap.md R1c）：
 *   - A 读到基线快照后停在换档前（持锁）；此时 B 发起另一字段的保存，必须被
 *     跨进程互斥挡住，直到 A 换档完成；
 *   - A、B 都成功退出后，磁盘上 groups 与 combos 两项俱全，文件可独立解析；
 *   - 无争用时单进程保存照常完成（对照）。
 *
 * 隔离与清理：每轮在仓库 .tmp\ 下新建唯一数据根，子进程的 DSH_HOME 指向它；
 * 产物一律保留，不做永久删除（需要清理时由人工移入回收站）。
 */
import { describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { pathToFileURL } from 'node:url'

const repoRoot = resolvePath(__dirname, '..')
const childScript = join(repoRoot, 'tests', 'fixtures', 'r1c-child.mts')
const storeModule = pathToFileURL(join(repoRoot, 'src', 'store.ts')).href
const nodeBin = process.execPath

function waitMarker(path: string, timeoutMs: number, diagnostic: () => string): void {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`等待 ${path} 超时。${diagnostic()}`)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  }
}

function waitExit(child: ChildProcess, timeoutMs: number): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stderr = ''
    child.stderr?.on('data', chunk => { stderr += String(chunk) })
    const timer = setTimeout(() => reject(new Error(`子进程 ${child.pid} 未在 ${timeoutMs}ms 内退出。${stderr}`)), timeoutMs)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', code => { clearTimeout(timer); resolve({ code, stderr }) })
  })
}

function isolatedRoot(): string {
  const tmp = join(repoRoot, '.tmp')
  mkdirSync(tmp, { recursive: true })
  const root = mkdtempSync(join(tmp, 'r1c-'))
  mkdirSync(join(root, '.xdpool'), { recursive: true })
  writeFileSync(join(root, '.xdpool', 'aggregate.json'), `${JSON.stringify({ version: 1, groups: [], combos: [] }, null, 2)}\n`, 'utf8')
  return root
}

function launch(root: string, role: 'A' | 'B'): ChildProcess {
  return spawn(nodeBin, [childScript], {
    env: { ...process.env, DSH_HOME: root, MARKER_FILE: join(root, 'gate'), CHILD_STORE_URL: storeModule, CHILD_ROLE: role },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
}

describe('F01 跨进程交错写入（R1c）', () => {
  it('A 持锁停驻时 B 的保存被挡住；放行后两进程都成功且两字段俱全', async () => {
    const root = isolatedRoot()
    const gate = join(root, 'gate')
    const file = join(root, '.xdpool', 'aggregate.json')
    const markerFile = (name: string): string => join(root, `gate.${name}`)
    const exitA = waitExit(launch(root, 'A'), 30_000)
    waitMarker(markerFile('a-ready'), 25_000, () => `A 未进入临界区；数据根 ${root}`)

    const b = launch(root, 'B')
    const exitB = waitExit(b, 30_000)
    waitMarker(markerFile('b-attempt'), 25_000, () => `B 未发起保存；数据根 ${root}`)

    // A 仍在临界区内：B 不得完成。旧实现下 B 约 100ms 内就会写完并退出。
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500)
    expect(existsSync(markerFile('b-ok'))).toBe(false)
    expect(existsSync(markerFile('b-err'))).toBe(false)

    writeFileSync(markerFile('open'), '')
    const [a, bb] = await Promise.all([exitA, exitB])
    expect(a.code, a.stderr).toBe(0)
    expect(bb.code, bb.stderr).toBe(0)

    // 独立解析磁盘文件（不经产品读取函数）
    const disk = JSON.parse(readFileSync(file, 'utf8')) as { groups?: Array<{ id?: string }>; combos?: Array<{ name?: string }> }
    expect(disk.groups?.map(group => group.id)).toEqual(['gA-proc'])
    expect(disk.combos?.map(combo => combo.name)).toEqual(['cB-proc'])
  })

  it('对照：无争用时单进程保存照常完成', async () => {
    const root = isolatedRoot()
    const b = launch(root, 'B')
    const result = await waitExit(b, 30_000)
    expect(result.code, result.stderr).toBe(0)
    const disk = JSON.parse(readFileSync(join(root, '.xdpool', 'aggregate.json'), 'utf8')) as { combos?: Array<{ name?: string }> }
    expect(disk.combos?.map(combo => combo.name)).toEqual(['cB-proc'])
  })
})
