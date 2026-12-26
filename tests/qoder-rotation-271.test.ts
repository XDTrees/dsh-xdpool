/**
 * Qoder 加密推理通道的账号级失败识别（issue #271）。
 *
 * 症状：池里 3 个启用账号 × 3 个模型 = 9/9 实测都能 200，会话却报
 * `qoder: Error in upstream response (provider_error/model_error)` —— 因为加密通道
 * **HTTP 层恒为 200**，真实结果在 SSE 信封里：
 *
 *   data:{"body":"{\"code\":\"112\",\"message\":\"...\"}","statusCodeValue":403,
 *         "statusCode":"FORBIDDEN"}
 *
 * 旧判定只看 `response.status`（永远 200，不等于 "110"）与明文
 * `billing daily count exceeded` 文案，于是 112（无订阅）与 110（额度）都被包成
 * 一句笼统的 provider_error/model_error，`switchAccountOnQuota` 从未被调用。
 *
 * 这里把 bundle 里**真实的**函数切出来执行：`unwrapQoderEnvelopeStream` 真正跑一遍
 * TransformStream，把改写后的帧交给同包的真实 `classifyInner` / 业务码判定，
 * 而不是只对字符串做存在性检查。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

const pack = readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')

/** 从 bundle 中切出一段源码（起止锚点都必须存在，起点必须唯一）。 */
function sliceBetween(startMarker: string, endMarker: string): string {
  const start = pack.indexOf(startMarker)
  if (start < 0) throw new Error(`pack.js: missing start marker ${startMarker}`)
  if (pack.indexOf(startMarker, start + startMarker.length) !== -1) {
    throw new Error(`pack.js: start marker is not unique: ${startMarker}`)
  }
  const end = pack.indexOf(endMarker, start + startMarker.length)
  if (end < 0) throw new Error(`pack.js: missing end marker ${endMarker}`)
  return pack.slice(start, end)
}

const QUOTA_EXCEEDED_CODE = 'QUOTA'

/** model-queue 的账号级判定 + 信封解析 + 解包 TransformStream，同一作用域真实互调。 */
const envelopeSource = sliceBetween(
  '// vendor/channel-pack/src/qoder-envelope.ts',
  '// vendor/channel-pack/src/qoder-product.ts',
)
  .replace(/^import .*$/gmu, '')
  .replace(/\bLlmError5\b/gu, 'LlmError')

const qoder = new Function(
  'QUOTA',
  'LlmError',
  `${sliceBetween('var QUEUE_BUSINESS_CODE = ', 'var QUEUE_MAX_DELAY_MS = ')}
   ${envelopeSource}
   return {
     isBillingBusinessCode, isNoSubscriptionBusinessCode, isQoderAccountLevelBusinessCode,
     qoderBusinessCodeOf, qoderRotateFailureSuffix, looksLikeBillingError,
     innerTextOf, classifyInner, unwrapQoderEnvelopeStream,
   };`,
)(QUOTA_EXCEEDED_CODE, class LlmError extends Error {
  code: string
  constructor(message: string, code: string) {
    super(message)
    this.code = code
  }
}) as {
  isBillingBusinessCode: (code: unknown) => boolean
  isNoSubscriptionBusinessCode: (code: unknown) => boolean
  isQoderAccountLevelBusinessCode: (code: unknown) => boolean
  qoderBusinessCodeOf: (text: string) => string | undefined
  qoderRotateFailureSuffix: (notes: string[]) => string
  looksLikeBillingError: (text: string) => boolean
  innerTextOf: (payload: string) => string | null
  classifyInner: (inner: string) => string
  unwrapQoderEnvelopeStream: (response: Response, label: string) => Response
}

/** 把 SSE 文本塞进一个 200 响应（加密通道的真实形态）。 */
function envelopeResponse(sse: string): Response {
  return new Response(new TextEncoder().encode(sse), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

/** 跑完解包流，返回改写后的 SSE 文本。 */
async function unwrap(sse: string): Promise<string> {
  const response = qoder.unwrapQoderEnvelopeStream(envelopeResponse(sse), 'qoder')
  return await response.text()
}

/** 取出解包后所有 `data:` 帧的 JSON（忽略 [DONE]）。 */
function framesOf(sse: string): Array<Record<string, unknown>> {
  return sse
    .split('\n')
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trim())
    .filter(payload => payload.length > 0 && payload !== '[DONE]')
    .map(payload => JSON.parse(payload) as Record<string, unknown>)
}

/** 上游真实形态的 112（无订阅）信封。 */
const NO_SUBSCRIPTION_SSE =
  'data:{"headers":{},"body":"{\\"code\\":\\"112\\",\\"message\\":\\"{\\\\\\"pricingUrl\\\\\\":\\\\\\"https://qoder.com.cn/pricing?client=qoder\\\\\\"}\\"}","statusCodeValue":403,"statusCode":"FORBIDDEN"}\n\n'

/** 上游真实形态的 110（额度耗尽）信封。 */
const BILLING_110_SSE =
  'data:{"body":"{\\"code\\":\\"110\\",\\"message\\":\\"billing daily count exceeded\\"}","statusCodeValue":429,"statusCode":"TOO_MANY_REQUESTS"}\n\n'

describe('信封业务码：110 / 112 都是账号级失败', () => {
  it('数字与字符串两种写法都认（上游两种都出现过）', () => {
    for (const code of [110, '110']) expect(qoder.isBillingBusinessCode(code), String(code)).toBe(true)
    for (const code of [112, '112']) expect(qoder.isNoSubscriptionBusinessCode(code), String(code)).toBe(true)
    for (const code of [110, '110', 112, '112']) {
      expect(qoder.isQoderAccountLevelBusinessCode(code), String(code)).toBe(true)
    }
  })

  it('非账号级业务码不会被误判成换号', () => {
    for (const code of [0, '0', 10605, '10605', 401, undefined, null]) {
      expect(qoder.isQoderAccountLevelBusinessCode(code), String(code)).toBe(false)
    }
  })
})

describe('从错误正文提取业务码（含 SSlestE 信封）', () => {
  it('明文 403 响应体里的 code=112', () => {
    expect(qoder.qoderBusinessCodeOf('{"code":112,"message":"no subscription"}')).toBe('112')
  })

  it('加密通道非 200 响应体：业务码在 body 字符串里', () => {
    const body = JSON.stringify({ body: JSON.stringify({ code: '112', message: 'no subscription' }), statusCodeValue: 403 })
    expect(qoder.qoderBusinessCodeOf(body)).toBe('112')
  })

  it('body 已是对象时同样能取到', () => {
    expect(qoder.qoderBusinessCodeOf(JSON.stringify({ body: { code: 110 } }))).toBe('110')
  })

  it('非 JSON / 空正文返回 undefined，不抛错', () => {
    for (const text of ['', 'not json', '<html>503</html>', 'null', '[1,2]']) {
      expect(() => qoder.qoderBusinessCodeOf(text)).not.toThrow()
      expect(qoder.qoderBusinessCodeOf(text), text).toBeUndefined()
    }
  })
})

describe('解包后仍带着信封里的真实状态码与业务码（换号判定读得到）', () => {
  it('112：HTTP 200 的信封被改写成带业务码与外层 403 的错误帧', async () => {
    const frames = framesOf(await unwrap(NO_SUBSCRIPTION_SSE))
    expect(frames).toHaveLength(1)
    const frame = frames[0]!
    expect(frame.code).toBe('112')
    // 外层 statusCodeValue 必须保留 —— 它是「这是账号级失败」的最直接证据。
    expect(frame.statusCodeValue).toBe(403)
    expect(frame.type).toBe('model_error')
    expect(String(frame.message)).toContain('pricing')
  })

  it('110：额度耗尽被改写成带 code=110 的错误帧', async () => {
    const frames = framesOf(await unwrap(BILLING_110_SSE))
    const frame = frames[0]!
    expect(frame.code).toBe('110')
    expect(frame.type).toBe('model_error')
    expect(frame.statusCodeValue).toBe(429)
  })

  it('改写后的帧仍然被 classifyInner 认成 error（不会当成正常 chunk）', async () => {
    const frames = framesOf(await unwrap(NO_SUBSCRIPTION_SSE))
    expect(qoder.classifyInner(JSON.stringify(frames[0]))).toBe('error')
  })

  it('只给 pricingUrl 的拒答被升级为 QUOTA 信号（#118 的既有行为不回归）', async () => {
    // 上游真实形态：业务码 112 + message 内嵌 pricingUrl。改写后 code 必须保留，
    // 让换号判定读得到 112；pricing 只作为详情出现，不当成正文。
    const sse = 'data:{"body":"{\\"code\\":\\"112\\",\\"message\\":\\"{\\\\\\"pricingUrl\\\\\\":\\\\\\"https://qoder.com.cn/pricing\\\\\\"}\\"}","statusCodeValue":403}\n\n'
    const frame = framesOf(await unwrap(sse))[0]!
    expect(frame.code).toBe('112')
    expect(frame.statusCodeValue).toBe(403)
    expect(qoder.isQoderAccountLevelBusinessCode(frame.code)).toBe(true)
  })

  it('正常流式帧原样透传，不被错误改写污染', async () => {
    const chunk = '{"choices":[{"delta":{"content":"你好"}}]}'
    const sse = `data:{"body":${JSON.stringify(chunk)}}\n\ndata:{"body":"[DONE]"}\n\n`
    const out = await unwrap(sse)
    expect(framesOf(out)[0]).toEqual(JSON.parse(chunk))
    expect(out).toContain('[DONE]')
  })

  it('心跳（空 body）被丢弃，不会变成空帧', async () => {
    const sse = 'data:{"body":"","statusCodeValue":200}\n\ndata:{"body":{"choices":[{"delta":{"content":"x"}}]}}\n\n'
    const frames = framesOf(await unwrap(sse))
    expect(frames).toHaveLength(1)
    expect(frames[0]?.choices).toBeDefined()
  })
})

describe('尾帧（无尾随换行）同样走错误改写', () => {
  it('最后一帧不带换行的 112 也被识别，而不是原始 body 直接放行', async () => {
    // 没有结尾的 \n\n：只有 transform 的 flush 能看到它。
    const sse = 'data:{"body":{"choices":[{"delta":{"content":"部分"}}]}}\n\n' +
      'data:{"body":"{\\"code\\":\\"112\\",\\"message\\":\\"{\\\\\\"pricingUrl\\\\\\":\\\\\\"https://qoder.com.cn/pricing\\\\\\"}\\"}","statusCodeValue":403}'
    const frames = framesOf(await unwrap(sse))
    expect(frames.length).toBeGreaterThanOrEqual(2)
    const errorFrame = frames.find(frame => frame.type === 'model_error')
    expect(errorFrame, JSON.stringify(frames)).toBeDefined()
    expect(errorFrame!.code).toBe('112')
    expect(errorFrame!.statusCodeValue).toBe(403)
  })
})

describe('换号全部失败时的诊断信息', () => {
  it('列出每个账号与原因', () => {
    const suffix = qoder.qoderRotateFailureSuffix([
      'qoder-1: code=112 no subscription',
      'qoder-2: code=110 billing daily count exceeded',
    ])
    expect(suffix).toContain('已尝试 2 个账号')
    expect(suffix).toContain('qoder-1')
    expect(suffix).toContain('112')
    expect(suffix).toContain('qoder-2')
    expect(suffix).toContain('110')
  })

  it('没有记录时不追加空括注', () => {
    expect(qoder.qoderRotateFailureSuffix([])).toBe('')
  })

  it('适配器在换号耗尽时抛出的是带账号清单的错误，而不是裸 provider_error', () => {
    const adapter = sliceBetween('var QoderAdapter = class extends', '// vendor/channel-pack/src/trae-adapter.ts')
    // SSE 层与 HTTP 层两个换号耗尽点都必须追加诊断后缀。
    const suffixes = adapter.match(/qoderRotateFailureSuffix\(accountFailures\)/gu) ?? []
    expect(suffixes.length).toBeGreaterThanOrEqual(2)
    // HTTP 层与 SSE 层都在同一个换号出口 switchAccountOnQuota 上收敛。
    //
    // 3.5.9 Qoder 专项给这个出口加了「失败类别 + Retry-After」两个入参
    // （`tests/qoder-359-transport-errors.test.ts`），故这里不再断言逐字的三参调用，
    // 只断言所有调用点都收敛到同一个方法名 —— 断言的目的（唯一出口）不变。
    const calls = adapter.match(/switchAccountOnQuota\(options, triedAccounts, activeAccountId[,)]/gu) ?? []
    expect(calls.length).toBeGreaterThanOrEqual(2)
  })

  it('HTTP 层判定同时认 110（billing）与 112（无订阅）', () => {
    const adapter = sliceBetween('var QoderAdapter = class extends', '// vendor/channel-pack/src/trae-adapter.ts')
    const httpBranch = adapter.slice(adapter.indexOf('if (!response.ok && (response.status === 401'), adapter.indexOf('if (!authRefreshed)'))
    expect(httpBranch).toContain('qoderBusinessCodeOf(errorText)')
    expect(httpBranch).toContain('isQoderAccountLevelBusinessCode')
  })
})
