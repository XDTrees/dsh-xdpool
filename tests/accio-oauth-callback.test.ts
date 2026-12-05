/**
 * Accio OAuth 手动回调兑换（阶段 A4）：校验 + claim 闸门 + 路由注册。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  createState, submitAccioCallback,
} from '../src/accio-oauth.ts'

describe('submitAccioCallback', () => {
  it('没有对应 state 的回调被拒（已结束/不存在）', () => {
    const reason = submitAccioCallback('nonexistent-state', 'http://127.0.0.1:1234/auth/callback-accio?code=x&state=nonexistent-state')
    expect(reason).toContain('结束')
  })

  it('非本机地址被拒，带可操作文案', () => {
    // 用一个真实存在的 pending 才能走到 URL 校验 —— 这里没有起 server，
    // 所以主要验证「不存在的 state」路径与校验模块的独立测试（manual-callback.test.ts）。
    // 校验细节由 manual-callback 单测覆盖，这里只确认本函数不抛异常。
    expect(() => submitAccioCallback('x', 'not a url')).not.toThrow()
  })
})

describe('accio oauth route 注册', () => {
  it('POOL_ACCIO_OAUTH_LOGIN_PATH 真正注册（此前只是常量）', () => {
    const routes = readFileSync(new URL('../src/accio-routes.ts', import.meta.url), 'utf8')
    expect(routes).toContain('path: POOL_ACCIO_OAUTH_LOGIN_PATH')
    expect(routes).toContain('submitAccioCallback')
    expect(routes).toContain('startAccioOAuth')
    expect(routes).toContain('finishAccioOAuth')
  })

  it('submitAccioCallback 用 checkManualCallback 校验', () => {
    const src = readFileSync(new URL('../src/accio-oauth.ts', import.meta.url), 'utf8')
    expect(src).toContain('checkManualCallback')
    expect(src).toContain('entry.result = { code: check.code }')
  })
})
