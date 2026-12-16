#!/usr/bin/env node
/**
 * R6a（用户裁决）：以源码 `package.json` 的版本为唯一权威基线，核对源码各处与
 * 构建产物中的版本是否一致，并给出报告。
 *
 *   node scripts/check-build-baseline.mjs            # 只核对版本标记（快，CI 可用）
 *   node scripts/check-build-baseline.mjs --rebuild  # 另在临时副本重建并逐文件比对产物
 *
 * `--rebuild` 只在临时目录里构建，不改动仓库内的 lib/；它证明的是“当前源码重建
 * 出来的产物”与“仓库里提交的产物”是否逐字节一致。本脚本不提交、不覆盖任何产物。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))

/** 源码里承载版本号的各处（相对仓库根）。 */
export const VERSION_SOURCES = [
  { path: 'package.json', pick: text => JSON.parse(text).version },
  { path: 'src/version.ts', pick: text => /POOL_VERSION\s*=\s*['"]([^'"]+)['"]/u.exec(text)?.[1] },
  { path: '.release-please-manifest.json', pick: text => JSON.parse(text)['.'] },
]

/** 构建产物中嵌入的版本常量。 */
export const VERSION_IN_BUNDLES = ['lib/index.js', 'lib/bin.js', 'lib/client.js']

function read(root, path) {
  try {
    return readFileSync(join(root, path), 'utf8')
  } catch {
    return undefined
  }
}

/** 核对版本标记。返回 { ok, rows: [{ path, version, expected }] }。 */
export function checkVersions(root) {
  const expected = JSON.parse(read(root, 'package.json')).version
  const rows = VERSION_SOURCES.map(source => ({ path: source.path, version: source.pick(read(root, source.path) ?? ''), expected }))
  for (const bundle of VERSION_IN_BUNDLES) {
    rows.push({ path: bundle, version: /const POOL_VERSION = "([^"]+)"/u.exec(read(root, bundle) ?? '')?.[1], expected })
  }
  return { ok: rows.every(row => row.version === expected), expected, rows }
}

/** 需要参与重建的输入。 */
const BUILD_INPUTS = ['src', 'vendor', 'assets', 'scripts', 'package.json', 'tsdown.config.ts', 'tsconfig.json', 'tsconfig.client.json', 'pi-ai-generation.ts', 'cordis.patch.yml', 'screenshots.json']
/** 重建后需要比对的产物。 */
export const BUILT_FILES = ['lib/index.js', 'lib/bin.js', 'lib/client.js', 'lib/index.d.ts']

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * 在临时副本重建并比对产物。返回 { ok, rows: [{ path, same, committed, rebuilt }] }。
 * 失败（构建报错、无法链接依赖）时抛错，由调用方决定如何报告。
 */
export function rebuildAndCompare(root, { run = spawnSync } = {}) {
  const work = join(tmpdir(), `xdpool-baseline-${Date.now()}`)
  mkdirSync(work, { recursive: true })
  try {
    for (const input of BUILD_INPUTS) {
      if (!existsSync(join(root, input))) continue
      cpSync(join(root, input), join(work, input), { recursive: true })
    }
    const modules = join(work, 'node_modules')
    try {
      symlinkSync(join(root, 'node_modules'), modules, process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      // 已存在或无法创建：让构建自己报错
    }
    const built = run(process.execPath, [join('node_modules', 'tsdown', 'dist', 'run.mjs')], { cwd: work, encoding: 'utf8' })
    if (built.status !== 0) throw new Error(`rebuild failed:\n${built.stdout ?? ''}\n${built.stderr ?? ''}`)
    const rows = BUILT_FILES.map(path => ({
      path,
      same: existsSync(join(root, path)) && sha256(join(root, path)) === sha256(join(work, path)),
      committed: existsSync(join(root, path)) ? sha256(join(root, path)) : undefined,
      rebuilt: sha256(join(work, path)),
    }))
    return { ok: rows.every(row => row.same), rows }
  } finally {
    // 临时副本由本脚本创建；按仓库规则不做永久删除，留给系统临时目录清理或人工回收。
    void work
  }
}

function main() {
  const root = resolvePath(here, '..')
  const report = { baseline: 'source', versions: checkVersions(root) }
  if (process.argv.includes('--rebuild')) report.rebuild = rebuildAndCompare(root)
  const ok = report.versions.ok && (report.rebuild === undefined || report.rebuild.ok)
  const lines = [
    `baseline: source ${report.versions.expected}`,
    ...report.versions.rows.map(row => `  ${row.version === row.expected ? 'OK ' : 'BAD'} ${row.path}: ${row.version ?? '(missing)'}`),
  ]
  if (report.rebuild !== undefined) {
    lines.push(...report.rebuild.rows.map(row => `  ${row.same ? 'SAME' : 'DIFF'} ${row.path}${row.same ? '' : ` (committed ${row.committed?.slice(0, 12)} vs rebuilt ${row.rebuilt.slice(0, 12)})`}`))
  }
  lines.push(ok ? 'RESULT: consistent' : 'RESULT: INCONSISTENT')
  console.log(lines.join('\n'))
  if (process.argv.includes('--json')) writeFileSync(join(root, '.tmp', 'build-baseline-report.json'), JSON.stringify(report, null, 2))
  process.exitCode = ok ? 0 : 1
}

if (process.argv[1] !== undefined && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url)) main()
