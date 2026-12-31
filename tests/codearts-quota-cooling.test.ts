/**
 * CodeArts 积分耗尽要按「额度耗尽」处理，而不是普通请求失败 —— issue #192。
 * 直接导入 TS isSseQuotaExhaustedErrorCode 行为测试，并核对后续冷却/换号链路与源码 tag。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { isSseQuotaExhaustedErrorCode } from '../vendor/channel-pack/src/llm-adapter.ts'

const PACK = readFileSync(new URL('../vendor/channel-pack/src/llm-adapter.ts', import.meta.url), 'utf8')

const QUOTA_BODY = 'codearts: model request failed with HTTP 400 (TM.00001050 您的积分已耗尽，请关注活动积分领取活动或者[升级套餐](https://example.invalid/upgrade))'

describe('TM.00001050 被认成额度耗尽', () => {
  const exhausted = isSseQuotaExhaustedErrorCode

  it('现场那条 400 命中', () => {
    expect(exhausted('TM.00001050', QUOTA_BODY)).toBe(true)
  })

  it('只有中文文案、没有错误码时也命中', () => {
    expect(exhausted('', '您的积分已耗尽，请关注活动积分领取活动')).toBe(true)
  })

  it('原来认的两种仍然认', () => {
    expect(exhausted('4291', 'quota exhausted')).toBe(true)
    expect(exhausted('', 'insufficient_quota')).toBe(true)
  })

  it('排队错误不会被误判成额度耗尽', () => {
    expect(exhausted('TM.00001041', 'peak usage, try again after 10s')).toBe(false)
  })

  it('普通 400 不被误判', () => {
    expect(exhausted('APIG.0301', 'signature fail')).toBe(false)
  })
})

describe('命中之后的冷却链路还在', () => {
  it('额度耗尽分支会把账号冷却到次日 UTC+8 并换号', () => {
    const at = PACK.indexOf('if (isSseQuotaExhaustedErrorCode(errorDetail(errorText), errorText))')
    expect(at).toBeGreaterThan(-1)
    const window = PACK.slice(at, at + 1400)
    expect(window).toContain('updateModelRateLimit')
    expect(window).toContain('nextUtc8DayStartMs()')
    expect(window).toContain('getAvailableAccount')
    expect(window).toContain('QUOTA_EXCEEDED_CODE')
  })

  it('流式响应里的同一个错误码也走这条判断', () => {
    expect(PACK).toContain('isSseQuotaExhaustedErrorCode(data.error_code, message)')
    expect(PACK).toContain('[xdpool-migrated: codearts-quota-codes-192]')
  })
})
