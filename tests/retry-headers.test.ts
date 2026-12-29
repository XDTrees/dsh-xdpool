/**
 * 错误响应上的「别再自动重试」头。
 *
 * 池子对外的 429 已经内部换过号了：能换的早换完，再重试只是把同一批账号再打一遍。
 * 5xx 同理。所以错误响应要明确挂 `x-should-retry: false`。
 */

import { describe, expect, it } from 'vitest'
import { noRetryHeadersFor } from '../src/retry-headers.ts'

describe('noRetryHeadersFor', () => {
  it('429 明确禁止重试，并留一秒给手点重试', () => {
    expect(noRetryHeadersFor(429)).toEqual({ 'x-should-retry': 'false', 'retry-after': '1' })
  })

  it('5xx 全部禁止自动重试，retry-after 给 0', () => {
    for (const status of [500, 502, 503, 504, 508, 599]) {
      expect(noRetryHeadersFor(status)).toEqual({ 'x-should-retry': 'false', 'retry-after': '0' })
    }
  })

  it('4xx（除 429）与 2xx 不加头：那些错误重试也没用，由调用方自己决定', () => {
    for (const status of [200, 400, 401, 403, 404, 413, 422]) {
      expect(noRetryHeadersFor(status)).toEqual({})
    }
  })
})
