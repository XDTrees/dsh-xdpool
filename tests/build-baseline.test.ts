/**
 * R6a：源码与构建产物比对报告。
 *   - 当前仓库的版本标记全部等于 package.json（权威版本取自清单，不锁死具体号）；
 *   - 版本不一致的仓库能被报告为不一致；
 *   - 重建比对能识别出被改动的产物（不真正构建，用注入的运行函数与手写产物模拟）。
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { BUILT_FILES, checkVersions, rebuildAndCompare } from '../tools/check-build-baseline.mjs'

const repoRoot = resolvePath(__dirname, '..')

/**
 * 在仓库 `.tmp` 下建一个临时根。
 *
 * 必须自己创建 `.tmp` 目录：它被 .gitignore 忽略，干净检出（CI 或全新 clone）
 * 里并不存在，而测试顺序不保证别的用例先建好它。
 */
function tempRoot(prefix: string): string {
  const parent = join(repoRoot, '.tmp')
  mkdirSync(parent, { recursive: true })
  return mkdtempSync(join(parent, prefix))
}

describe('构建基线比对（R6a）', () => {
  it('当前仓库的版本标记全部等于 package.json', () => {
    const report = checkVersions(repoRoot)
    expect(report.ok, JSON.stringify(report.rows, null, 1)).toBe(true)
    // 权威版本是 package.json 本身，不在这里锁死某个具体号：本分支基于 3.4.2，
    // 合并到已发布 3.4.3 的主线后 CI 检出的是合并结果的 package.json，测试不该因此失败。
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { version?: unknown }
    expect(typeof pkg.version).toBe('string')
    expect(report.expected).toBe(pkg.version)
    for (const row of report.rows) expect(row.version, `${row.path} 与 package.json 不一致`).toBe(pkg.version)
  })

  it('产物中的版本落后于源码时报告不一致', () => {
    const root = tempRoot('r6a-')
    mkdirSync(join(root, 'src'), { recursive: true })
    mkdirSync(join(root, 'lib'), { recursive: true })
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '3.4.2' }), 'utf8')
    writeFileSync(join(root, 'src', 'version.ts'), "export const POOL_VERSION = '3.4.1'", 'utf8')
    writeFileSync(join(root, '.release-please-manifest.json'), JSON.stringify({ '.': '3.4.2' }), 'utf8')
    for (const file of BUILT_FILES.filter(name => name.endsWith('.js'))) writeFileSync(join(root, file), 'const POOL_VERSION = "3.4.2"', 'utf8')
    const report = checkVersions(root)
    expect(report.ok).toBe(false)
    expect(report.rows.find(row => row.path === 'src/version.ts')?.version).toBe('3.4.1')
  })

  it('注释里的版本常量不算数（防撞词）', () => {
    const root = tempRoot('r6a-comment-')
    mkdirSync(join(root, 'src'), { recursive: true })
    mkdirSync(join(root, 'lib'), { recursive: true })
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '3.4.3' }), 'utf8')
    writeFileSync(join(root, 'src', 'version.ts'), [
      '// 迁移说明：旧版这里是 export const POOL_VERSION = \'9.9.9\'',
      "export const POOL_VERSION = '3.4.3'",
    ].join('\n'), 'utf8')
    writeFileSync(join(root, '.release-please-manifest.json'), JSON.stringify({ '.': '3.4.3' }), 'utf8')
    for (const file of BUILT_FILES.filter(name => name.endsWith('.js'))) {
      writeFileSync(join(root, file), [
        '/* 历史：const POOL_VERSION = "8.8.8" */',
        'const POOL_VERSION = "3.4.3";',
      ].join('\n'), 'utf8')
    }
    const report = checkVersions(root)
    expect(report.rows.find(row => row.path === 'src/version.ts')?.version).toBe('3.4.3')
    expect(report.rows.find(row => row.path === 'lib/index.js')?.version).toBe('3.4.3')
    expect(report.ok).toBe(true)
  })

  it('重建比对：仅换行不同（CRLF vs LF）不算内容不一致', () => {
    const root = tempRoot('r6a-eol-')
    mkdirSync(join(root, 'lib'), { recursive: true })
    // 提交的产物是 CRLF（autocrlf 检出），重建出来是 LF —— 内容等价
    for (const file of BUILT_FILES) writeFileSync(join(root, file), `line one\nline two ${file}`, { encoding: 'utf8' })
    for (const file of BUILT_FILES) {
      const text = readFileSync(join(root, file), 'utf8').replace(/\n/gu, '\r\n')
      writeFileSync(join(root, file), text, 'utf8')
    }
    const run = (_node: string, _args: unknown[], options: { cwd: string }) => {
      const work = options.cwd
      mkdirSync(join(work, 'lib'), { recursive: true })
      for (const file of BUILT_FILES) writeFileSync(join(work, file), `line one\nline two ${file}`, 'utf8')
      return { status: 0 }
    }
    const report = rebuildAndCompare(root, { run })
    expect(report.ok, JSON.stringify(report.rows, null, 1)).toBe(true)
  })

  it('重建比对：产物与重建结果不同即报告不同', () => {
    const root = tempRoot('r6a-build-')
    mkdirSync(join(root, 'lib'), { recursive: true })
    for (const file of BUILT_FILES) writeFileSync(join(root, file), `committed ${file}`, 'utf8')
    // 注入的“构建”：在临时副本里写出与仓库不同的 index.js，其余相同
    const run = (_node: string, _args: unknown[], options: { cwd: string }) => {
      const work = options.cwd
      mkdirSync(join(work, 'lib'), { recursive: true })
      for (const file of BUILT_FILES) writeFileSync(join(work, file), file === 'lib/index.js' ? 'rebuilt differently' : `committed ${file}`, 'utf8')
      return { status: 0 }
    }
    const report = rebuildAndCompare(root, { run })
    expect(report.ok).toBe(false)
    expect(report.rows.find(row => row.path === 'lib/index.js')?.same).toBe(false)
    expect(report.rows.find(row => row.path === 'lib/client.js')?.same).toBe(true)
  })
})
