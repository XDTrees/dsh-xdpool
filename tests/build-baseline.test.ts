/**
 * R6a：源码与构建产物比对报告。
 *   - 当前仓库的版本标记一致（源码 3.4.2 为唯一权威基线）；
 *   - 版本不一致的仓库能被报告为不一致；
 *   - 重建比对能识别出被改动的产物（不真正构建，用注入的运行函数与手写产物模拟）。
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { BUILT_FILES, checkVersions, rebuildAndCompare } from '../tools/check-build-baseline.mjs'

const repoRoot = resolvePath(__dirname, '..')

describe('构建基线比对（R6a）', () => {
  it('当前仓库的版本标记全部等于 package.json', () => {
    const report = checkVersions(repoRoot)
    expect(report.ok, JSON.stringify(report.rows, null, 1)).toBe(true)
    expect(report.expected).toBe('3.4.2')
  })

  it('产物中的版本落后于源码时报告不一致', () => {
    const root = mkdtempSync(join(repoRoot, '.tmp', 'r6a-'))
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

  it('重建比对：产物与重建结果不同即报告不同', () => {
    const root = mkdtempSync(join(repoRoot, '.tmp', 'r6a-build-'))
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
