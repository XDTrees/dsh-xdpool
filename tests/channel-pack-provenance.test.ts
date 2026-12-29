/**
 * R6d / B4b：渠道包来源清单 PROVENANCE.md 的摘要、来源字段与发布清单守护。
 * 渠道包任何变动都必须同步更新 vendor/channel-pack/PROVENANCE.md，并经人工验收。
 */
import { readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'

const dir = new URL('../vendor/channel-pack/', import.meta.url)
const provenanceText = readFileSync(new URL('PROVENANCE.md', dir), 'utf8')
const rootPkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { files: string[] }

function sha256(name: string): string {
  return createHash('sha256').update(readFileSync(new URL(name, dir))).digest('hex')
}

function row(name: string): string | undefined {
  return provenanceText.split('\n').find(line => line.startsWith('| `' + name + '` |'))
}

function documentedSha256(name: string): string | undefined {
  return row(name)?.match(/`([0-9a-f]{64})`/u)?.[1]
}

function documentedBytes(name: string): number | undefined {
  const m = row(name)?.match(/^\|\s*`[^`]+`\s*\|\s*(\d+)\s*\|/u)
  return m ? Number(m[1]) : undefined
}

describe('渠道包来源清单（R6d）', () => {
  it.each(['pack.js', 'qoder-auth-wasm.wasm', 'NOTICE.md', 'LICENSE'])('%s 的摘要与清单一致', name => {
    const recorded = documentedSha256(name)
    expect(recorded, `${name} 未登记在 PROVENANCE.md`).toBeDefined()
    expect(sha256(name)).toBe(recorded)
  })

  it.each(['pack.js', 'qoder-auth-wasm.wasm', 'NOTICE.md', 'LICENSE'])('%s 的字节数与清单一致', name => {
    expect(documentedBytes(name)).toBe(statSync(new URL(name, dir)).size)
  })

  it('pack.js 为 TS 全量源码化产物（不含旧补丁标记）', () => {
    const packText = readFileSync(new URL('pack.js', dir), 'utf8')
    expect(packText.split('[xdpool-local]').length - 1).toBe(0)
    expect(provenanceText).toContain('[xdpool-local]` 计数为 0')
  })

  it('登记 TS 源码基座、采纳的 hub/ofm commit、esbuild 参数与本地 TS 迁移说明', () => {
    for (const needle of [
      'ofm@8d6db2f',
      '8d6db2f8724f59b8d1915f5cfcc49ad8dedbc219',
      'hub@345f0a07b22713c0ae189ca7d8b97ec4f64626c6',
      'hub@38387b4',
      'hub@6defdf0',
      'ofm@cf0d658f',
      'ofm@884ff843',
      'ofm@6786b235',
      'hub@be1ac74',
      '本地 TS 迁入说明',
      'MIGRATED_MARKERS',
      '101',
      '187',
      'step3-b4a-reconciled',
      'step3-b4-snapshot',
      'esbuild@0.24.2',
      'jose@6.2.9',
      'undici@8.11.2',
      'bundle: true',
      "format: 'esm'",
      "target: ['node22']",
      "external: ['@deepseek-ai/*', 'node:*']",
    ]) {
      expect(provenanceText, needle).toContain(needle)
    }
  })

  it('包含 qoder-auth-wasm.wasm 分发依据未决注记', () => {
    expect(provenanceText).toContain('qoder-auth-wasm.wasm` 分发依据未决注记')
    expect(provenanceText).toContain('未决项')
  })

  it('NOTICE.md 内嵌 Magpie MIT 许可全文未被移除', () => {
    const notice = readFileSync(new URL('NOTICE.md', dir), 'utf8')
    expect(notice).toContain('## Magpie community channel adaptations')
    expect(notice).toContain('zcode-magpie-license.txt')
    expect(notice).toContain('loomy-magpie-license.txt')
    expect(notice).toContain('Permission is hereby granted, free of charge, to any person obtaining a copy')
  })

  it('package.json files 排除 tsconfig.json 且保留 pack.js 与 wasm 发布范围', () => {
    expect(rootPkg.files).toContain('vendor')
    expect(rootPkg.files).toContain('!vendor/channel-pack/src')
    expect(rootPkg.files).toContain('!vendor/channel-pack/tsconfig.json')
    expect(rootPkg.files).not.toContain('!vendor/channel-pack/pack.js')
    expect(rootPkg.files).not.toContain('!vendor/channel-pack/qoder-auth-wasm.wasm')
    expect(rootPkg.files).not.toContain('!vendor/**')
  })
})
