/**
 * TRAE SSE 4011 error code normalization and outer agentV3Eligible branch gating (#358 / #4011).
 * Uses real parseTraeSSELine from trae.ts and the real branch predicate from trae-adapter.ts.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseTraeSSELine } from '../vendor/channel-pack/src/trae.ts'

const traeTs = readFileSync(new URL('../vendor/channel-pack/src/trae.ts', import.meta.url), 'utf8')
const adapterTs = readFileSync(new URL('../vendor/channel-pack/src/trae-adapter.ts', import.meta.url), 'utf8')

function load4011BranchPredicate(): { match: (error: unknown) => boolean; gated: boolean } {
  const marker = "String((error as { upstreamCode?: unknown }).upstreamCode ?? '')"
  const at = adapterTs.indexOf(marker)
  expect(at).toBeGreaterThan(-1)
  const gated = adapterTs.indexOf('&& this.agentV3Eligible(credential, options)', at)
  expect(gated).toBeGreaterThan(at)
  const rawExpr = adapterTs.slice(at, gated).trim()
  // Strip TS type assertion for plain JS evaluation
  const jsExpr = rawExpr.replace(/\s+as\s+\{[^}]*\}/u, '')
  const match = new Function('error', 'return (' + jsExpr + ')') as (error: unknown) => boolean
  return { match, gated: gated > at }
}

describe('SSE error 帧 code 归一化（直测 TS parseTraeSSELine）', () => {
  it.each([4011, '4011'])('数字与数字字符串 %s 都归一为 errorCode = 4011', (code) => {
    const ev = parseTraeSSELine('error', JSON.stringify({ code, message: 'rate limited' }))
    expect(ev?.errorCode).toBe(4011)
  })

  it('其他 code、null、缺省、非数字字符串都不会变成 4011', () => {
    for (const code of [4012, '40110', null, undefined, 'abc', '', {}]) {
      const payload = code === undefined ? { message: 'm' } : { code, message: 'm' }
      const ev = parseTraeSSELine('error', JSON.stringify(payload))
      expect(ev?.errorCode, JSON.stringify(code)).not.toBe(4011)
      expect(ev?.errorCode === undefined || typeof ev.errorCode === 'number').toBe(true)
    }
  })
})

describe('外层 4011 分支谓词与资格门控（取 TS trae-adapter.ts 原表达式求值）', () => {
  const { match, gated } = load4011BranchPredicate()

  it('4011 数字/字符串都命中，4012/40110/null/undefined/{} 都不命中', () => {
    expect(match({ upstreamCode: 4011 })).toBe(true)
    expect(match({ upstreamCode: '4011' })).toBe(true)
    expect(match({ upstreamCode: 4012 })).toBe(false)
    expect(match({ upstreamCode: '40110' })).toBe(false)
    expect(match({ upstreamCode: null })).toBe(false)
    expect(match({ upstreamCode: undefined })).toBe(false)
    expect(match({})).toBe(false)
  })

  it('parseTraeSSELine 解析出的 errorCode 喂入外层谓词行为一致', () => {
    expect(match({ upstreamCode: parseTraeSSELine('error', '{"code":4011}')?.errorCode })).toBe(true)
    expect(match({ upstreamCode: parseTraeSSELine('error', '{"code":"4011"}')?.errorCode })).toBe(true)
    expect(match({ upstreamCode: parseTraeSSELine('error', '{"code":"40110"}')?.errorCode })).toBe(false)
    expect(match({ upstreamCode: parseTraeSSELine('error', '{"code":4012}')?.errorCode })).toBe(false)
  })

  it('分支仍受 agentV3Eligible 门控，且错误码来自 ev.errorCode 赋值', () => {
    expect(gated).toBe(true)
    expect(adapterTs).toContain('rotatableError.upstreamCode = ev.errorCode')
    expect(adapterTs).not.toContain('upstreamCode === 4011')
    expect(traeTs).toContain('trae-4011-sse-code')
    expect(adapterTs).toContain('trae-4011-sse-code')
  })
})
