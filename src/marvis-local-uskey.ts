/**
 * Marvis uskey — 纯 JS 本地现签（504 字符），不需要任何 DLL。
 *
 * 为什么需要这条路：2026-12-18 起，上游不再接受官方 Beacon SDK（`beacon_napi.node` /
 * `beacon_wrapper.dll`）现签的 524 字符票 —— 同一账号、同一套请求头，只把 uskey 换成这里
 * 生成的 504 字符票就恢复正常（magpie-marvis 0.2.59 实测，见其 CHANGELOG 与会话记录）。
 *
 * 算法来源：magpie-marvis `src/marvis/local-uskey.mjs`（0.2.61，GitHub `facron2004/magpie-marvis`
 * `4c2bcc0`），该文件是 MiraiHub `admin/platform/marvis/core/uskey_local.py` 的逐函数移植，
 * 按 MIT License 使用：
 *
 *   MiraiHub — https://github.com/xiaofan6ya/MiraiHub — MIT License
 *   Copyright (c) 2026 HanHan666666
 *   Copyright (c) 2026 Chris
 *
 * 完整许可文本（MIT）：
 *
 *   Permission is hereby granted, free of charge, to any person obtaining a copy
 *   of this software and associated documentation files (the "Software"), to deal
 *   in the Software without restriction, including without limitation the rights
 *   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 *   copies of the Software, and to permit persons to whom the Software is
 *   furnished to do so, subject to the following conditions:
 *
 *   The above copyright notice and this permission notice shall be included in all
 *   copies or substantial portions of the Software.
 *
 *   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 *   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 *   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 *   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 *   SOFTWARE.
 *
 * 本文件是同一算法的 TypeScript 逐字节移植：给定同一组
 * (qimei36, busInfo, dev18, rnd8, blob, head8, nowMs, anchorSec)，输出与上述实现一致
 * （504 字符，SHA-256 已在 `tests/marvis-local-uskey.test.ts` 里对拍）。
 *
 * 票绑定的是 qimei36 + 本次请求的 busInfo（conv / resp / scene / model / nonce / originOpenID），
 * 所以每个请求都要现签，不能缓存、不能跨请求复用。
 *
 * @module dsh-xdpool/marvis-local-uskey
 */
import { createCipheriv, createHash, randomBytes } from 'node:crypto'

/** 成品票长度：504 个自定义 base64 字符（对应 376 字节）。 */
export const MARVIS_LOCAL_USKEY_LENGTH = 504

/** AES-128 的 key 与 iv（同一串，算法本身的约定）。 */
const K_AES = Buffer.from('b3641ea93bf54cf4338bcd6c20121641', 'hex')

/** TEA 的 128 位 key。 */
const K_TEA = Buffer.from('b3641ea93bf54cf4338bcd6c20164178', 'hex')

/** 与设备号做异或的常量。 */
const C_CONST = Buffer.from('b3641e533bf54534358bcd6520111645', 'hex')

/** 自定义 base64 字母表（服务端只认这套置换）。 */
const ALPHA = 'CDABEFIJHGKLOPMNQRSTWXUVYZabecdfighlmjpqknouyzvrstwx0312546978+/'
const STD = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

const DELTA = 0x9e3779b9

/**
 * 320 字节 TLV 模板。
 *
 * 里面已经写死了 appKey（偏移 8）、UA / 版本串、`Marvis.exe` 与一份周计数 JSON 的占位；
 * 下面按偏移覆写本次请求才变的部分（qimei / busInfo 的 md5 / 时间戳 / 随机段）。
 */
const TLV_HEX =
  '013e0000045900103057494e3036593036444b5631495551000a312e36302e33342e313000073738303032353500120123456789abcdef012345673000deadbeef001050ff06148d833a5e72813bad5ee9ba8200000003000001a1e9f0847c000f179492450109739ef1cc1bc86f31d0000867a9ff9fb81ae1170007352e312e342e320000000f4d61727669734167656e742e65786500120123456789abcdef012345673000deadbeef0000000954582047616d696e670000000200717b2231223a31392c223130223a302c223131223a302c223132223a302c223133223a302c223134223a22222c223135223a302c2232223a313739343932343530312c2233223a332c2234223a312c2235223a302c2236223a302c2237223a302c2238223a224d61727669732e657865227d0010d41d8cd98f00b204e9800998ecf8427e'

/**
 * 写进 TLV 偏移 8 的 16 字节标识。
 *
 * 与官方客户端 `MARVIS_QIMEI_APPKEY` 同一个值（16 字节 ASCII），不是 `marvis` 那个 busid ——
 * 后者只用于 `getUskey(busId, busInfo)` 的调用参数。照抄 0.2.61 `local-uskey.mjs` 的 `BUSID`。
 */
const MARVIS_LOCAL_APP_KEY = '0WIN06Y06DKV1IUQ'

const OFF_LEN = 0
const OFF_BUSID = 8
const OFF_QIMEI1 = 47
const OFF_MD5 = 67
const OFF_MS = 87
const OFF_BLOB = 97
const OFF_RND = 114
const OFF_QIMEI2 = 152
const OFF_JSON = 189
const JSON_BYTES = 113

const WEEK_EXE = 'Marvis.exe'
const STREAM_FLAG = 0x5a

/* ────────────────────────────── TEA ────────────────────────────── */

function teaEncryptBlock(w0: number, w1: number, k: readonly number[]): [number, number] {
  let left = w0 >>> 0
  let right = w1 >>> 0
  let sum = DELTA >>> 0
  const k0 = k[0] ?? 0
  const k1 = k[1] ?? 0
  const k2 = k[2] ?? 0
  const k3 = k[3] ?? 0
  for (let round = 0; round < 16; round += 1) {
    left = (left + ((((right << 4) >>> 0) + k0) ^ ((right + sum) >>> 0) ^ (((right >>> 5) + k1) >>> 0))) >>> 0
    right = (right + ((((left << 4) >>> 0) + k2) ^ ((left + sum) >>> 0) ^ (((left >>> 5) + k3) >>> 0))) >>> 0
    sum = (sum + DELTA) >>> 0
  }
  return [left >>> 0, right >>> 0]
}

function teaBlock(block8: Buffer, key: Buffer): Buffer {
  const k = [key.readUInt32BE(0), key.readUInt32BE(4), key.readUInt32BE(8), key.readUInt32BE(12)]
  const [w0, w1] = teaEncryptBlock(block8.readUInt32BE(0), block8.readUInt32BE(4), k)
  const out = Buffer.alloc(8)
  out.writeUInt32BE(w0 >>> 0, 0)
  out.writeUInt32BE(w1 >>> 0, 4)
  return out
}

function xorBuf(a: Buffer, b: Buffer): Buffer {
  const out = Buffer.alloc(a.length)
  for (let i = 0; i < a.length; i += 1) out[i] = (a[i] ?? 0) ^ (b[i % b.length] ?? 0)
  return out
}

function teaDualFeedback(data: Buffer, key: Buffer = K_TEA): Buffer {
  if (data.length % 8 !== 0) throw new Error(`teaDualFeedback 需 8 字节对齐：${String(data.length)}`)
  const out = Buffer.alloc(data.length)
  let sPrev: Buffer = Buffer.alloc(8)
  let cPrev: Buffer = Buffer.alloc(8)
  for (let i = 0; i < data.length; i += 8) {
    const chunk = data.subarray(i, i + 8)
    const s = xorBuf(chunk, cPrev)
    const c = xorBuf(teaBlock(s, key), sPrev)
    c.copy(out, i)
    sPrev = s
    cPrev = c
  }
  return out
}

/* ────────────────────────────── 工具 ────────────────────────────── */

function bcdSeconds(sec: number): Buffer {
  const text = String(Math.trunc(sec)).padStart(10, '0')
  if (text.length !== 10) throw new Error(`秒数必须是 10 位：${String(sec)}`)
  const out = Buffer.alloc(5)
  for (let i = 0; i < 10; i += 2) {
    out[i / 2] = (Number.parseInt(text[i] ?? '0', 10) << 4) | Number.parseInt(text[i + 1] ?? '0', 10)
  }
  return out
}

function buildWeekJson(sec: number, count = 19, exe = WEEK_EXE): Buffer {
  const text = `{"1":${String(count).padStart(2, '0')},"10":0,"11":0,"12":0,"13":0,"14":"","15":0,`
    + `"2":${String(Math.trunc(sec))},"3":3,"4":1,"5":0,"6":0,"7":0,"8":"${exe}"}`
  const out = Buffer.from(text, 'utf8')
  if (out.length !== JSON_BYTES) {
    throw new Error(`周计数 JSON 必须 ${String(JSON_BYTES)} 字节，实际 ${String(out.length)}`)
  }
  return out
}

/** 标准 base64 → 官方那套置换字母表。 */
function b64CustomEncode(raw: Buffer): string {
  const std = raw.toString('base64')
  let out = ''
  for (const ch of std) {
    const mapped = REV.get(ch)
    out += mapped ?? ch
  }
  return out
}

const REV: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>()
  for (let i = 0; i < 64; i += 1) map.set(STD.charAt(i), ALPHA.charAt(i))
  return map
})()

/* ────────────────────────────── 构造 ────────────────────────────── */

/** 本次出票里可以固定的随机/时间部分（单测对拍用；生产一律现取）。 */
export interface MarvisLocalUskeyOptions {
  /** 毫秒时间戳；默认 `Date.now()`。 */
  nowMs?: number
  /** 写进 blob 的秒级锚点；默认取 `nowMs` 的秒。 */
  anchorSec?: number
  /** 18 字节设备号（header 与异或密钥都用它）；默认随机。 */
  dev18?: Buffer
  /** 8 字节随机块；默认随机。 */
  rnd8?: Buffer
  /** 15 字节 blob（BCD 秒 + 10 字节随机）；默认现造。 */
  blob?: Buffer
  /** 流头 8 字节；默认取 `rnd8`。 */
  head8?: Buffer
  /** 周计数字段；默认 19。 */
  weekCount?: number
  /** 流标志位；默认 0x5a。 */
  flag?: number
}

/** qimei36 必须是 36 个 hex 字符（18 字节）。 */
export function isMarvisQimei36(value: string): boolean {
  return /^[0-9a-f]{36}$/iu.test(value)
}

function buildTlv(busInfo: string, qimei36: string, options: MarvisLocalUskeyOptions): Buffer {
  const qb = Buffer.from(qimei36, 'hex')
  if (qb.length !== 18) throw new Error('qimei36 必须是 36 个 hex 字符')
  const ts = options.nowMs ?? Date.now()
  const sec = options.anchorSec ?? Math.floor(ts / 1000)

  const tlv = Buffer.from(TLV_HEX, 'hex')
  tlv.writeUInt16BE(tlv.length - 2, OFF_LEN)
  Buffer.from(MARVIS_LOCAL_APP_KEY, 'ascii').copy(tlv, OFF_BUSID, 0, 16)
  qb.copy(tlv, OFF_QIMEI1)
  qb.copy(tlv, OFF_QIMEI2)
  createHash('md5').update(String(busInfo), 'utf8').digest().copy(tlv, OFF_MD5)
  tlv.writeBigUInt64BE(BigInt(ts), OFF_MS)
  const blob = options.blob ?? Buffer.concat([bcdSeconds(sec), randomBytes(10)])
  blob.copy(tlv, OFF_BLOB, 0, 15)
  const rnd = options.rnd8 ?? randomBytes(8)
  rnd.copy(tlv, OFF_RND, 0, 8)
  buildWeekJson(sec, options.weekCount).copy(tlv, OFF_JSON)
  return tlv
}

function buildStream(tlv: Buffer, options: MarvisLocalUskeyOptions): Buffer {
  if (tlv.length !== 320) throw new Error(`TLV 必须 320 字节，收到 ${String(tlv.length)}`)
  const head = Buffer.from(options.head8 ?? options.rnd8 ?? randomBytes(8))
  head[0] = ((head[0] ?? 0) & 0xf8) | 0x06
  return Buffer.concat([head, Buffer.from([options.flag ?? STREAM_FLAG]), tlv, Buffer.alloc(7)])
}

function buildPayload(stream: Buffer, dev18: Buffer): Buffer {
  if (dev18.length !== 18) throw new Error(`dev18 必须 18 字节，收到 ${String(dev18.length)}`)
  const raw = teaDualFeedback(stream)
  const ks = xorBuf(dev18.subarray(2, 18), C_CONST)
  const out = Buffer.alloc(raw.length)
  for (let i = 0; i < raw.length; i += 1) out[i] = (raw[i] ?? 0) ^ (ks[i % 16] ?? 0)
  return out
}

/**
 * 签一张 504 字符的 uskey。
 *
 * `qimei36` 是整个算法的输入前提：取不到它就不能签（这也是「没有 DLL 也能出票」的唯一硬依赖）。
 * 调用方必须在此之前拿到真值，绝不允许拿随机串顶上。
 */
export function mintMarvisLocalUskey(
  qimei36: string,
  busInfo: string,
  options: MarvisLocalUskeyOptions = {},
): string {
  if (!isMarvisQimei36(qimei36)) throw new Error('qimei36 必须是 36 个 hex 字符')
  const dev18 = options.dev18 ?? randomBytes(18)
  if (dev18.length !== 18) throw new Error('dev18 必须 18 字节')
  const tlv = buildTlv(busInfo, qimei36, options)
  const stream = buildStream(tlv, options)
  const payload = buildPayload(stream, dev18)
  const cipher = createCipheriv('aes-128-cbc', K_AES, K_AES)
  const enc = Buffer.concat([cipher.update(payload), cipher.final()])
  const header = Buffer.concat([Buffer.from('030057040111', 'hex'), dev18])
  const out = b64CustomEncode(Buffer.concat([header, enc]))
  if (out.length !== MARVIS_LOCAL_USKEY_LENGTH) {
    throw new Error(`uskey 必须 ${String(MARVIS_LOCAL_USKEY_LENGTH)} 字符，实际 ${String(out.length)}`)
  }
  return out
}
