import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  MARVIS_LOCAL_USKEY_LENGTH,
  isMarvisQimei36,
  mintMarvisLocalUskey,
} from '../src/marvis-local-uskey.ts'

/**
 * 纯 JS 本地出票（504 字符）。
 *
 * 对拍基准是 `magpie-marvis@0.2.61`（`4c2bcc0`）的 `src/marvis/local-uskey.mjs`：同一组
 * (qimei36, busInfo, dev18, rnd8, blob, head8, nowMs, anchorSec) 下它输出 504 字符、SHA-256
 * `4e5ebeef…c675eee`。这里只断言长度与哈希 —— 不把票面写进仓库。
 *
 * 只用测试向量里的假 qimei36，不代表任何真实设备。
 */

const QIMEI = 'ae4d11adae8bf584ed1aed8730001911ac06'
const BUS_INFO =
  'marvisAgentTag=main'
  + '&marvisConversationID=11111111-1111-1111-1111-111111111111'
  + '&marvisResponseID=chatcmpl-22222222-2222-2222-2222-222222222222'
  + '&marvisScene=agent_chat'
  + '&model=main-auto'
  + '&nonce=33333333-3333-3333-3333-333333333333'
  + '&originOpenID=5A428647C87D7ADC9DF0DC7E192CF0C1'

/** 与 0.2.61 参考实现对拍的参考哈希。 */
const REFERENCE_SHA256 = '4e5ebeef6e609065ed780585b9d6718f0d79b38e10310740608d30635c675eee'

const FIXED = {
  nowMs: 1_794_924_501_000,
  anchorSec: 1_794_924_501,
  dev18: Buffer.from('00112233445566778899aabbccddeeff0011', 'hex'),
  rnd8: Buffer.from('0102030405060708', 'hex'),
  blob: Buffer.from('179492450109739ef1cc1bc86f3100', 'hex').subarray(0, 15),
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')

describe('local uskey', () => {
  it('matches the 0.2.61 reference vector byte for byte', () => {
    const ticket = mintMarvisLocalUskey(QIMEI, BUS_INFO, FIXED)
    expect(ticket).toHaveLength(MARVIS_LOCAL_USKEY_LENGTH)
    expect(sha256(ticket)).toBe(REFERENCE_SHA256)
  })

  it('is deterministic for the same inputs and request context', () => {
    expect(mintMarvisLocalUskey(QIMEI, BUS_INFO, FIXED)).toBe(mintMarvisLocalUskey(QIMEI, BUS_INFO, FIXED))
  })

  it('binds the ticket to the request context', () => {
    // 换 conversation / model / nonce 任何一项，票就必须变 —— 服务端按 busInfo 校验。
    const other = BUS_INFO.replace('model=main-auto', 'model=hy4')
    expect(mintMarvisLocalUskey(QIMEI, other, FIXED)).not.toBe(mintMarvisLocalUskey(QIMEI, BUS_INFO, FIXED))
  })

  it('binds the ticket to the device qimei36', () => {
    const other = '0123456789abcdef0123456789abcdef0123'
    expect(mintMarvisLocalUskey(other, BUS_INFO, FIXED)).not.toBe(mintMarvisLocalUskey(QIMEI, BUS_INFO, FIXED))
  })

  it('produces a 504-character ticket in the custom alphabet when nothing is fixed', () => {
    const first = mintMarvisLocalUskey(QIMEI, BUS_INFO)
    const second = mintMarvisLocalUskey(QIMEI, BUS_INFO)
    expect(first).toHaveLength(MARVIS_LOCAL_USKEY_LENGTH)
    expect(first).toMatch(/^[A-Za-z0-9+/]{502}==$/u)
    // 随机段（dev18 / rnd8 / blob）每次现取，两张票不会相同。
    expect(first).not.toBe(second)
  })

  it('refuses anything that is not a 36-hex qimei36', () => {
    for (const bad of ['', 'not-hex', 'abc', `${QIMEI}00`, QIMEI.slice(0, 35)]) {
      expect(isMarvisQimei36(bad), bad).toBe(false)
      expect(() => mintMarvisLocalUskey(bad, BUS_INFO, FIXED), bad).toThrow(/qimei36/u)
    }
    expect(isMarvisQimei36(QIMEI)).toBe(true)
  })

  it('refuses an off-size device id instead of padding it', () => {
    expect(() => mintMarvisLocalUskey(QIMEI, BUS_INFO, { ...FIXED, dev18: Buffer.alloc(17) }))
      .toThrow(/dev18/u)
  })
})
