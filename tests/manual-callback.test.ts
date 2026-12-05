/**
 * 手动回调地址校验 + 一次性闸门（阶段 A2-2）。
 */
import { describe, expect, it } from 'vitest'
import {
  CallbackClaim, callbackReasonText, checkManualCallback,
} from '../src/manual-callback.ts'

const GOOD = 'http://127.0.0.1:54545/oauth/callback?code=abc123&state=xyz'

describe('checkManualCallback', () => {
  it('接受一条正确的回环回调地址', () => {
    expect(checkManualCallback(GOOD, { path: '/oauth/callback', port: '54545', state: 'xyz' }))
      .toEqual({ ok: true, code: 'abc123' })
  })

  it('接受 localhost 与 IPv6 loopback', () => {
    expect(checkManualCallback('http://localhost:54545/cb?code=a', {})).toEqual({ ok: true, code: 'a' })
    expect(checkManualCallback('http://[::1]:54545/cb?code=b', {})).toEqual({ ok: true, code: 'b' })
  })

  it('拒绝非本机地址、错 path、错 port、错 state、缺 code', () => {
    expect(checkManualCallback('https://evil.example/cb?code=a')?.reason).toBe('not-loopback')
    expect(checkManualCallback('', {})?.reason).toBe('empty')
    expect(checkManualCallback('not a url', {})?.reason).toBe('not-a-url')
    expect(checkManualCallback(GOOD, { path: '/other' })?.reason).toBe('wrong-path')
    expect(checkManualCallback(GOOD, { port: '9999' })?.reason).toBe('wrong-port')
    expect(checkManualCallback(GOOD, { state: 'wrong' })?.reason).toBe('wrong-state')
    expect(checkManualCallback('http://127.0.0.1:54545/cb', {})?.reason).toBe('no-code')
  })

  it('每种失败原因都有可操作文案', () => {
    for (const reason of ['empty', 'not-a-url', 'not-loopback', 'wrong-path', 'wrong-port', 'wrong-state', 'no-code', 'expired', 'already-claimed'] as const) {
      expect(callbackReasonText(reason).length).toBeGreaterThan(8)
    }
  })
})

describe('CallbackClaim', () => {
  it('只放行第一次，迟到的一份被拒绝', () => {
    const claim = new CallbackClaim()
    expect(claim.claim()).toBe(true)
    expect(claim.isSettled).toBe(true)
    expect(claim.claim()).toBe(false)
    expect(claim.claim()).toBe(false)
  })
})
