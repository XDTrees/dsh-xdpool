/**
 * R6d：渠道包来源清单的摘要守护。
 * 渠道包任何变动都必须同步更新 vendor/channel-pack/PROVENANCE.md，并经人工验收。
 */
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'

const dir = new URL('../vendor/channel-pack/', import.meta.url)

function sha256(name: string): string {
  return createHash('sha256').update(readFileSync(new URL(name, dir))).digest('hex')
}

function documented(name: string): string | undefined {
  const text = readFileSync(new URL('PROVENANCE.md', dir), 'utf8')
  const row = text.split('\n').find(line => line.startsWith('| `' + name + '` |'))
  return row === undefined ? undefined : /`([0-9a-f]{64})`/u.exec(row)?.[1]
}

describe('渠道包来源清单（R6d）', () => {
  it.each(['pack.js', 'qoder-auth-wasm.wasm', 'NOTICE.md', 'LICENSE'])('%s 的摘要与清单一致', name => {
    const recorded = documented(name)
    expect(recorded, `${name} 未登记在 PROVENANCE.md`).toBeDefined()
    expect(sha256(name)).toBe(recorded)
  })
})
