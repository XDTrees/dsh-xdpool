import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { deviceGuid, resetDeviceCache } from '../src/marvis-device.ts'
import { extractCode } from '../src/marvis-session.ts'
import { MARVIS_MODELS, MARVIS_DEFAULT_MODEL, findMarvisModel } from '../src/marvis-models.ts'
import {
  chatHeaders,
  marvisContext,
  marvisExt,
  loginPlaceholderUskey,
  setMarvisBeaconLoaderForTesting,
  ualSignature,
} from '../src/marvis-protocol.ts'

/**
 * The pieces of the Marvis channel that decide whether the upstream accepts a request.
 *
 * Every fact here came from the reference implementation, which measured each one against the
 * live service. Getting any of them wrong produces a failure that reads like something else —
 * a missing device answers `-109 RC_PARAMS_INVALID`, which sounds like a malformed request, and a
 * browser UA is answered `4100404`, which sounds like risk control.
 */
describe('the device id', () => {
  it('is 32 lowercase hex and stable across calls', () => {
    // Stability matters: a per-call id would make every request look like a new device.
    resetDeviceCache()
    const first = deviceGuid()
    expect(first).toMatch(/^[0-9a-f]{32}$/u)
    expect(deviceGuid()).toBe(first)
  })
})

describe('the fingerprint', () => {
  it('mints a fresh uskey each time', () => {
    // The upstream allows two requests per uskey and answers 403 from the third, so one is made
    // per request rather than cached.
    expect(loginPlaceholderUskey()).not.toBe(loginPlaceholderUskey())
  })

  it('is a compact JSON object with no spaces', () => {
    // The service compares the raw string.
    const ext = marvisExt({ guid: 'a'.repeat(32) })
    expect(ext).not.toContain(' ')
    const parsed = JSON.parse(ext) as Record<string, unknown>
    expect(parsed['guid']).toBe('a'.repeat(32))
    expect(parsed['taskType']).toBe('user')
    expect(typeof parsed['uskey']).toBe('string')
    expect(typeof parsed['nonce']).toBe('string')
  })

  it('omits qimei36 rather than inventing one', () => {
    /*
      字段必须与设备一致，编一个比缺席更糟。

      装了 Beacon SDK 时这里是设备真值；没有 SDK 时字段整个缺席。两种都对，不允许的是
      填一个占位串 —— 所以「有值」必须长得像真的 qimei36（36–40 位小写 hex）。
    */
    const parsed = JSON.parse(marvisExt({ guid: 'b'.repeat(32) })) as Record<string, unknown>
    const value = parsed['qimei36']
    if (value !== undefined) {
      expect(typeof value).toBe('string')
      expect(value as string).toMatch(/^[0-9a-f]{36,40}$/u)
    }
  })
})

describe('the chat headers', () => {
  const account = { openid: 'o', accessToken: 't', loginType: '1', guid: 'c'.repeat(32), expiresAt: 0 }
  /**
   * 请求上下文是 uskey 的签名原文，头部与它必须同源，所以 `chatHeaders` 收它而不是自己造。
   * 用固定 model 取值即可 —— 这里断言的是头部的存在性，不是上下文怎么生成。
   */
  const ctx = marvisContext('main-auto')
  /**
   * 头部里带 uskey，所以 `chatHeaders` 会真的走签名入口。这里注入一个假 SDK：
   * 这些用例断言的是头部内容，不该依赖本机是否装了 Windows 客户端（Linux CI 必然没有）。
   */
  beforeEach(() => {
    setMarvisBeaconLoaderForTesting(() => ({
      init: () => 0,
      setCommonParams: () => {},
      setLoginIdentity: () => {},
      getUskey: () => 'TEST-TICKET',
      getQimei: () => '',
    }))
  })
  afterAll(() => { setMarvisBeaconLoaderForTesting(null) })

  it('identifies as the client, not a browser', () => {
    // A browser UA here is answered 4100404 — risk control, not an auth problem.
    expect(chatHeaders(account, ctx)['User-Agent']).toBe('AsyncOpenAI/Python 2.32.0')
  })

  it('carries every Ual-Access header the gateway checks', () => {
    const headers = chatHeaders(account, ctx)
    for (const name of ['Ual-Access-Openid', 'Ual-Access-Access-Token', 'Ual-Access-Login-Type', 'Ual-Access-Guid', 'Ual-Access-MarvisExt']) {
      expect(headers[name], name).toBeTruthy()
    }
  })

  it('does not carry a business signature', () => {
    // `Ual-Access-Signature` belongs to `/v3/*`. Sending it to the gateway turns a 403 into a
    // 401 and sends the reader looking for an expired session.
    expect(chatHeaders(account, ctx)['Ual-Access-Signature']).toBeUndefined()
  })

  it('always declares the PC chat login type, not the account QQ/WeChat code', () => {
    /*
      官方客户端发 chat 时 `Ual-Access-Login-Type` 恒为 `6`（LOGIN_TYPE_PC_MARVIS）。
      账号自己的 1/2 只用于 SDK 的登录身份绑定；拿它发 chat 会让头与票对不上 → 4100404。
    */
    for (const loginType of ['1', '2']) {
      const headers = chatHeaders({ ...account, loginType }, ctx)
      expect(headers['Ual-Access-Login-Type'], loginType).toBe('6')
    }
  })

  it('does not send headers the official client never sends', () => {
    // 多一个特征头同样会被判风控；`Marvis-Model-Level` 是 0.2.61 明确删掉的那个。
    expect(chatHeaders(account, ctx)['Marvis-Model-Level']).toBeUndefined()
  })

  it('keeps the two stainless headers lowercase, like the official SDK', () => {
    const headers = chatHeaders(account, ctx)
    expect(headers['x-stainless-read-timeout']).toBe('600.0')
    expect(headers['x-stainless-retry-count']).toBe('0')
    expect(headers['X-Stainless-Read-Timeout']).toBeUndefined()
    expect(headers['X-Stainless-Retry-Count']).toBeUndefined()
  })

  it('builds the ext in the official field order, without originOpenID', () => {
    const parsed = JSON.parse(chatHeaders(account, ctx)['Ual-Access-MarvisExt'] ?? '{}') as Record<string, unknown>
    expect(Object.keys(parsed)).toEqual([
      'osVersion',
      'guid',
      'uskey',
      'nonce',
      'reqScene',
      'taskType',
      'clientVersion',
      'clientPlatform',
      'clientPlatformVersion',
      'isIoa',
    ])
    // 主 chat 的 reqScene 是 0；版本号是 1.60.3800.x 那一代。
    expect(parsed['reqScene']).toBe(0)
    expect(parsed['clientVersion']).toBe('1.60.3800.870')
    expect(parsed['clientPlatformVersion']).toBe('1.60.3800.92')
    expect(parsed['osVersion']).toBe('Windows-10-10.0.26200')
    expect(parsed['isIoa']).toBe(false)
    // originOpenID 只在 uskey 的 busInfo 里，ext 里没有这个字段（多了会被判风控）。
    expect(parsed['originOpenID']).toBeUndefined()
  })
})

describe('the business signature', () => {
  it('is md5 of query + timestamp + key + nonce', () => {
    // 32 hex characters, lowercase. The value itself is opaque; the shape is what the service
    // checks before it even looks at the query.
    const signature = ualSignature('{"a":1}', '1700000000000', '1234')
    expect(signature).toMatch(/^[0-9a-f]{32}$/u)
    // Deterministic for the same inputs, different for a different nonce.
    expect(ualSignature('{"a":1}', '1700000000000', '1234')).toBe(signature)
    expect(ualSignature('{"a":1}', '1700000000000', '1235')).not.toBe(signature)
  })
})

describe('the catalogue', () => {
  it('has the nine live slots (seven upstream + two probed candidates)', () => {
    expect(MARVIS_MODELS).toHaveLength(9)
    expect(findMarvisModel(MARVIS_DEFAULT_MODEL)).toBeDefined()
    expect(findMarvisModel('deepseek-v4-flash-official')?.name).toBe('DeepSeek V4 Flash Official')
    expect(findMarvisModel('deepseek-v4.1-flash-h20')?.name).toBe('DeepSeek V4.1 Flash H20')
  })

  it('shows the REAL model, not the slot name', () => {
    // The service routes a slot per account, so the id says nothing about what answered. The
    // display name is the model that was measured behind each slot.
    const main = findMarvisModel('main-auto')
    expect(main?.name).toBe('auto')
    expect(main?.name).not.toBe('main-auto')
    expect(findMarvisModel('deepseek-v4.1-flash-external')?.name).toBe('DeepSeek V4.1 Flash 1017')
    expect(findMarvisModel('venus-vision-llm')?.name).toBe('qwen3-vision')
  })

  it('does not keep 400-rejected slots and maps legacy ids to live slots', () => {
    for (const removed of ['claude-sonnet-4-6', 'claude-opus-4-6', 'gpt-5.4']) {
      expect(findMarvisModel(removed)).toBeUndefined()
    }
    expect(findMarvisModel('deepseek-v4-pro-external')?.id).toBe('deepseek-v4.1-flash-external')
    expect(findMarvisModel('hy3-preview-agent')?.id).toBe('deepseek-v4-flash-volcengine')
    expect(findMarvisModel('hy3-preview-agent-real')?.id).toBe('hy4-flash')
    expect(findMarvisModel('hunyuan-turbos-vision')?.id).toBe('HY-Vision-2.0-instruct')
  })

  it('keeps display names pure ASCII', () => {
    // A space or full-width bracket in a model name has been observed to stall some clients
    // during the reply phase.
    for (const model of MARVIS_MODELS) {
      expect(/^[ -~]+$/u.test(model.name), model.name).toBe(true)
    }
  })

  it('declares a smaller window for the vision model', () => {
    // Claiming a million here would let the host size a compaction against a limit nobody
    // promised.
    const vision = findMarvisModel('HY-Vision-2.0-instruct')
    expect(vision?.contextWindow).toBe(32_000)
    expect(vision?.contextWindow).toBeLessThan(1_000_000)
    expect(findMarvisModel('hunyuan-turbos-vision')?.contextWindow).toBe(32_000)
    expect(findMarvisModel('venus-vision-llm')?.contextWindow).toBe(32_000)
  })
})

describe('reading a pasted callback', () => {
  it('finds the code in a whole callback URL', () => {
    expect(extractCode('https://x.y/marvis_oauth?login_type=QC&code=ABC123xyz&state=31.1')).toBe('ABC123xyz')
  })

  it('finds it in a bare query fragment', () => {
    expect(extractCode('code=ABC123xyz&state=1')).toBe('ABC123xyz')
  })

  it('accepts a bare code', () => {
    expect(extractCode('ABC123xyzQ')).toBe('ABC123xyzQ')
  })

  it('reads a JSON blob', () => {
    expect(extractCode(JSON.stringify({ code: 'ABC123xyz' }))).toBe('ABC123xyz')
  })

  it('rejects a numeric failure code', () => {
    // A failure response carries `code: -107`; only a string of real length is an auth code.
    expect(extractCode(JSON.stringify({ code: -107 }))).toBeUndefined()
  })

  it('rejects text with no code at all', () => {
    expect(extractCode('https://x.y/nothing-here')).toBeUndefined()
    expect(extractCode('')).toBeUndefined()
  })
})
