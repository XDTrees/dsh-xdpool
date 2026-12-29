/**
 * B4b 严格 check:pack 与 TS 构建口径守卫。
 *
 * 验证 `pnpm check:pack`（严格复现模式）在已全量源码化的仓库上：
 * - 从 src/ 重建产物与 committed vendor/channel-pack/pack.js 字节完全一致；
 * - MIGRATED_MARKERS、PROVENANCE 四哈希与封网 smoke-import 全过；
 * - 全程只读：仓库 pack.js 哈希不变，且不残留 staging 临时文件。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ESBUILD_OPTIONS, buildPack } from '../scripts/build-channel-pack.mjs'

const root = join(import.meta.dirname, '..')
const packDir = join(root, 'vendor', 'channel-pack')
const packFile = join(packDir, 'pack.js')
const buildScriptPath = join(root, 'scripts', 'build-channel-pack.mjs')

function packSha256(): string {
  return createHash('sha256').update(readFileSync(packFile)).digest('hex')
}

describe('B4b 严格复现 check:pack 与构建口径', () => {
  it('buildPack({ check: true }) 严格复现通过且不改写 pack.js', async () => {
    const beforeSha = packSha256()
    const res = await buildPack({ check: true, quiet: true })
    expect(res.ok, JSON.stringify(res.strictCheck?.failures ?? res.gate?.failures)).toBe(true)
    expect(res.mode).toBe('check')
    expect(res.byteIdentical).toBe(true)
    expect(res.reproducible).toBe(true)
    expect(res.written).toBe(false)
    expect(res.shippedUntouched).toBe(true)
    expect(res.builtSha256).toBe(beforeSha)
    expect(res.sha256).toBe(beforeSha)
    expect(res.bytes).toBe(statSync(packFile).size)
    expect(res.builtLocalMarkerCount ?? res.strictCheck?.builtLocalMarkerCount).toBe(0)
    expect(res.smokeImport?.ok).toBe(true)
    expect(res.smokeImport?.providerIds).toHaveLength(13)
    expect(res.smokeImport?.fetchAttempts).toBe(0)
    expect(res.smokeImport?.timerSchedules).toBe(0)
    expect(res.strictCheck?.provenanceOk).toBe(true)
    expect(res.strictCheck?.migratedMarkersOk).toBe(true)
    expect(res.gate.checks.migratedMarkerCount).toBe(101)
    expect(res.gate.checks.migratedMarkers.every(m => m.ok)).toBe(true)
    expect(res.gate.checks.provenance.every(p => p.ok)).toBe(true)
    expect(packSha256()).toBe(beforeSha)
  }, 180_000)

  it('CLI --check --json 输出合法 JSON 且 exit 0、不残留 staging 文件', () => {
    const beforeSha = packSha256()
    const run = spawnSync(process.execPath, [buildScriptPath, '--check', '--json'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 180_000,
    })
    expect(run.status, run.stderr).toBe(0)
    const parsed = JSON.parse(run.stdout) as { ok: boolean, byteIdentical: boolean, smokeImport?: { ok: boolean } }
    expect(parsed.ok).toBe(true)
    expect(parsed.byteIdentical).toBe(true)
    expect(parsed.smokeImport?.ok).toBe(true)
    expect(packSha256()).toBe(beforeSha)
    const leftovers = readdirSync(packDir).filter(name => /\.build-\d+\.tmp\.js$/u.test(name))
    expect(leftovers).toEqual([])
  }, 180_000)

  it('ESBUILD_OPTIONS 与覆盖护栏源码口径保持（jose/undici 内联、external 仅宿主与 node:*）', () => {
    expect(ESBUILD_OPTIONS.external).toEqual(['@deepseek-ai/*', 'node:*'])
    expect(ESBUILD_OPTIONS.sourcemap).toBe(false)
    expect(ESBUILD_OPTIONS.splitting).toBe(false)
    expect(ESBUILD_OPTIONS.format).toBe('esm')

    const scriptText = readFileSync(buildScriptPath, 'utf8')
    expect(scriptText).toContain('isShippedTarget && !check && shippedLocalMarkerCount > 0 && !forceOverwriteShipped')
    expect(scriptText).toContain('Buffer.compare(builtBuf, committedBuf) === 0')
  })
})
