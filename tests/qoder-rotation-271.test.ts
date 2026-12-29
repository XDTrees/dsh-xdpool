// Extracted from tests/channel-pack-b4a-ts.test.ts (B4a) — tests the migrated vendored TS sources directly.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isBillingBusinessCode, isNoSubscriptionBusinessCode, isQoderAccountLevelBusinessCode, qoderBusinessCodeOf, qoderRotateFailureSuffix } from '../vendor/channel-pack/src/model-queue.ts'
import { classifyInner, unwrapQoderEnvelopeStream } from '../vendor/channel-pack/src/qoder-envelope.ts'

const root = join(import.meta.dirname, '..')

const srcDir = join(root, 'vendor', 'channel-pack', 'src')

const readSrc = (name: string): string => readFileSync(join(srcDir, name), 'utf8')

function envelopeResponse(sse: string): Response {
  return new Response(new TextEncoder().encode(sse), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

async function unwrapQoder(sse: string): Promise<string> {
  return await unwrapQoderEnvelopeStream(envelopeResponse(sse), 'qoder').text()
}

function framesOf(sse: string): Array<Record<string, unknown>> {
  return sse.split('\n')
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trim())
    .filter(payload => payload.length > 0 && payload !== '[DONE]')
    .map(payload => JSON.parse(payload) as Record<string, unknown>)
}

const NO_SUBSCRIPTION_SSE =
  'data:{"headers":{},"body":"{\\"code\\":\\"112\\",\\"message\\":\\"{\\\\\\"pricingUrl\\\\\\":\\\\\\"https://qoder.com.cn/pricing?client=qoder\\\\\\"}\\"}","statusCodeValue":403,"statusCode":"FORBIDDEN"}\n\n'

const BILLING_110_SSE =
  'data:{"body":"{\\"code\\":\\"110\\",\\"message\\":\\"billing daily count exceeded\\"}","statusCodeValue":429,"statusCode":"TOO_MANY_REQUESTS"}\n\n'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete process.env.DSH_XDPOOL_CATALOG_TTL_MS
  delete process.env.DSH_TRAE_MAX_ROTATE
  delete globalThis.__xdpoolLaneSelection
})

describe('Qoder #271 信封业务码 110/112、解包与换号诊断（直测 TS）', () => {
  it('110/112 数字与字符串都认；0/10605/401/null/undefined 不误判换号', () => {
    for (const code of [110, '110']) expect(isBillingBusinessCode(code)).toBe(true)
    for (const code of [112, '112']) expect(isNoSubscriptionBusinessCode(code)).toBe(true)
    for (const code of [110, '110', 112, '112']) expect(isQoderAccountLevelBusinessCode(code)).toBe(true)
    for (const code of [0, '0', 10605, '10605', 401, undefined, null]) {
      expect(isQoderAccountLevelBusinessCode(code), String(code)).toBe(false)
    }
  })

  it('qoderBusinessCodeOf 解析明文/外层 body 字符串/嵌套对象；非法 JSON 不抛错', () => {
    expect(qoderBusinessCodeOf('{"code":112,"message":"no subscription"}')).toBe('112')
    expect(qoderBusinessCodeOf(JSON.stringify({ body: JSON.stringify({ code: '112', message: 'no subscription' }), statusCodeValue: 403 }))).toBe('112')
    expect(qoderBusinessCodeOf(JSON.stringify({ body: { code: 110 } }))).toBe('110')
    for (const text of ['', 'not json', '<html>503</html>', 'null', '[1,2]']) {
      expect(() => qoderBusinessCodeOf(text)).not.toThrow()
      expect(qoderBusinessCodeOf(text), text).toBeUndefined()
    }
  })

  it('112 信封改写成带业务码与外层 statusCodeValue=403 的错误帧', async () => {
    const frames = framesOf(await unwrapQoder(NO_SUBSCRIPTION_SSE))
    expect(frames).toHaveLength(1)
    const frame = frames[0]!
    expect(frame.code).toBe('112')
    expect(frame.statusCodeValue).toBe(403)
    expect(frame.type).toBe('model_error')
    expect(String(frame.message)).toContain('pricing')
    expect(classifyInner(JSON.stringify(frame))).toBe('error')
  })

  it('110 信封改写成 code=110、statusCodeValue=429 错误帧；pricing-only 112 同样可换号', async () => {
    const f110 = framesOf(await unwrapQoder(BILLING_110_SSE))[0]!
    expect(f110.code).toBe('110')
    expect(f110.type).toBe('model_error')
    expect(f110.statusCodeValue).toBe(429)

    const sse = 'data:{"body":"{\\"code\\":\\"112\\",\\"message\\":\\"{\\\\\\"pricingUrl\\\\\\":\\\\\\"https://qoder.com.cn/pricing\\\\\\"}\\"}","statusCodeValue":403}\n\n'
    const f112 = framesOf(await unwrapQoder(sse))[0]!
    expect(f112.code).toBe('112')
    expect(f112.statusCodeValue).toBe(403)
    expect(isQoderAccountLevelBusinessCode(f112.code)).toBe(true)
  })

  it('正常流式帧原样透传、[DONE] 透传、空 body 心跳丢弃', async () => {
    const chunk = '{"choices":[{"delta":{"content":"你好"}}]}'
    const sse = `data:{"body":${JSON.stringify(chunk)}}\n\ndata:{"body":"[DONE]"}\n\n`
    const out = await unwrapQoder(sse)
    expect(framesOf(out)[0]).toEqual(JSON.parse(chunk))
    expect(out).toContain('[DONE]')

    const heart = await unwrapQoder('data:{"body":"","statusCodeValue":200}\n\ndata:{"body":{"choices":[{"delta":{"content":"x"}}]}}\n\n')
    const hf = framesOf(heart)
    expect(hf).toHaveLength(1)
    expect(hf[0]?.choices).toBeDefined()
  })

  it('尾帧（无尾随换行）的 112 同样在 flush 中改写', async () => {
    const sse = 'data:{"body":{"choices":[{"delta":{"content":"部分"}}]}}\n\n' +
      'data:{"body":"{\\"code\\":\\"112\\",\\"message\\":\\"{\\\\\\"pricingUrl\\\\\\":\\\\\\"https://qoder.com.cn/pricing\\\\\\"}\\"}","statusCodeValue":403}'
    const frames = framesOf(await unwrapQoder(sse))
    expect(frames.length).toBeGreaterThanOrEqual(2)
    const errorFrame = frames.find(frame => frame.type === 'model_error')
    expect(errorFrame, JSON.stringify(frames)).toBeDefined()
    expect(errorFrame!.code).toBe('112')
    expect(errorFrame!.statusCodeValue).toBe(403)
  })

  it('qoderRotateFailureSuffix 列出全部已试账号及原因，空列表返回空串', () => {
    const suffix = qoderRotateFailureSuffix(['qoder-1: code=112 no subscription', 'qoder-2: code=110 billing daily count exceeded'])
    expect(suffix).toContain('已尝试 2 个账号')
    expect(suffix).toContain('qoder-1')
    expect(suffix).toContain('112')
    expect(suffix).toContain('qoder-2')
    expect(suffix).toContain('110')
    expect(qoderRotateFailureSuffix([])).toBe('')
  })

  it('TS 源结构：HTTP/SSE 换号收敛到同一 switchAccountOnQuota 且耗尽追加失败清单、HTTP 分支认 110/112', () => {
    const adapter = readSrc('qoder-adapter.ts')
    expect((adapter.match(/qoderRotateFailureSuffix\(accountFailures\)/gu) ?? []).length).toBeGreaterThanOrEqual(2)
    expect((adapter.match(/switchAccountOnQuota\(options, triedAccounts, activeAccountId[,)]/gu) ?? []).length).toBeGreaterThanOrEqual(2)
    const start = adapter.indexOf('if (!response.ok && (response.status === 401')
    const end = adapter.indexOf('if (!authRefreshed)', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const httpBranch = adapter.slice(start, end)
    expect(httpBranch).toContain('qoderBusinessCodeOf(errorText)')
    expect(httpBranch).toContain('isQoderAccountLevelBusinessCode')
  })
})


describe('Qoder #271 信封与换号迁移 tag 守卫', () => {
  it('qoder-envelope.ts 与 qoder-adapter.ts 保留迁移 tag', () => {
    expect(readSrc('qoder-envelope.ts')).toContain('[xdpool-migrated:')
    expect(readSrc('qoder-adapter.ts')).toContain('// [xdpool-migrated:')
  })
})
