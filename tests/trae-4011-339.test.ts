/**
 * TRAE issue #339：三处确定性修复的回归。
 *
 * `pack.js` 是另一个仓库的构建产物，在本仓库以 `[xdpool-local]` 原地补丁维护，
 * 所以这里切出 bundle 里**真实的**实现执行，而不是只对打包后的文本做存在性检查：
 *
 *   1. 回退通道表：`solo_agent` / `builder_v3` 已剔除，顺序按上游实测优先级；
 *      `DSH_TRAE_CHANNELS` 显式覆盖仍然原样生效。
 *   2. 单凭据回退前的全池限流检查：只统计池内已启用账号；池为空（只用
 *      `TRAE_ACCESS_TOKEN`）时 `allAccountsRateLimitedForModel` 返回 undefined，
 *      不拦截单凭据路径。注册块里该检查必须排在读取默认凭据之前。
 *   3. 共用 `isTrae4011(raw)`：JSON 正文只认业务码字段，JSON 解析成功但业务码
 *      不是 4011 时绝不回退正则；非 JSON 才用排除连字符的词边界兜底。`classifyTraeError`
 *      与 HTTP 穷尽分支都改用它，命中统一映射 QUOTA_EXCEEDED。
 *
 * 完整 HTTP 路径的用例先跑真实 `classifyTraeError(status, body)`，再把分类结果
 * 交给真实的穷尽分支执行，而不是绕开前置分类直接塞 `lastErrorText`。
 *
 * 全部是切出的纯函数与假错误类：不联网、不读写用户数据。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

/** pack.js 同时含 CRLF 与 LF；切片与断言统一在 LF 视图上做。 */
const pack = readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')
  .replaceAll('\r\n', '\n')

function sliceBetween(text: string, start: string, end: string): string {
  const at = text.indexOf(start)
  if (at < 0) throw new Error(`pack.js: missing start marker ${start}`)
  if (text.indexOf(start, at + start.length) !== -1) {
    throw new Error(`pack.js: start marker is not unique: ${start}`)
  }
  const endAt = text.indexOf(end, at + start.length)
  if (endAt < 0) throw new Error(`pack.js: missing end marker ${end}`)
  return text.slice(at, endAt)
}

/** 上游实测的 fallback 顺序（#339）。 */
const EXPECTED_CHANNELS = [
  'solo_work_remote',
  'solo_work_lite',
  'solo_agent_remote',
  'chat_v3',
  'solo_coder',
  'solo_agent_lite',
  'solo_design_lite',
  'solo_design_remote',
  'git_ai',
  'code_reviewer',
  'code_review_summary',
  'multimodal',
  'system_diagnosis',
]

const resolveChannelList = new Function(
  `${sliceBetween(pack, 'function resolveChannelList(raw) {', 'function isTruthyFlag(raw) {')}
   return resolveChannelList;`,
)() as (raw?: string) => string[]

const allAccountsRateLimitedForModel = new Function(
  `${sliceBetween(
    pack,
    'function allAccountsRateLimitedForModel(accounts, modelId, now = Date.now()) {',
    'var XDPOOL_CHANNEL_USAGE_STRATEGIES',
  )}
   return allAccountsRateLimitedForModel;`,
)() as (
  accounts: { modelRateLimits?: Record<string, number> }[],
  modelId: string,
  now?: number,
) => { resetAtMs: number; accountCount: number } | undefined

const errorDetail5 = new Function(
  `${sliceBetween(pack, 'function errorDetail5(body) {', 'function httpErrorCode5(status) {')}
   return errorDetail5;`,
)() as (body: string) => string

const httpErrorCode5 = new Function(
  `${sliceBetween(pack, 'function httpErrorCode5(status) {', 'function traeStreamErrorMessage')}
   return httpErrorCode5;`,
)() as (status: number) => string

const traeRotateFailureSuffix = new Function(
  `${sliceBetween(
    pack,
    'function traeRotateFailureSuffix(notes) {',
    'var TRAE_ROTATABLE_STREAM_ERROR',
  )}
   return traeRotateFailureSuffix;`,
)() as (notes: string[]) => string

/** trae-errors 模块：markers + isTrae4011 + classifyTraeError + shouldRotate。 */
const traeErrorsSource = sliceBetween(
  pack,
  'var SESSION_DEAD_MARKERS = [',
  'function recordsTraeRateLimit(kind) {',
)

const traeErrors = new Function(
  `${traeErrorsSource}
   return { isTrae4011, classifyTraeError, shouldRotateTraeAccount };`,
)() as {
  isTrae4011: (raw: unknown) => boolean
  classifyTraeError: (status: number, body: string) => string
  shouldRotateTraeAccount: (kind: string) => boolean
}

class TestLlmError extends Error {
  readonly code: string
  readonly extra: unknown

  constructor(message: string, code: string, extra?: unknown) {
    super(message)
    this.name = 'TestLlmError'
    this.code = code
    this.extra = extra
  }
}

/**
 * HTTP 穷尽分支的真实源码：从 4011 判定到方法结尾的全部兜底映射（不含方法外层 `}`）。
 * 它引用 `this.options.accountPool`，执行时用 `.call()` 注入最小宿主。
 */
const exhaustionTail = sliceBetween(
  pack,
  '    // [xdpool-local] issue #339: 上游以业务码 4011',
  '  }\n  /**\n   * [xdpool-local] issue #271: 换到下一个',
)

const runExhaustionTail = new Function(
  'lastErrorText',
  'failures',
  'lastStatus',
  'lastKind',
  'options',
  'LlmError8',
  'errorDetail5',
  'httpErrorCode5',
  'traeRotateFailureSuffix',
  'isTrae4011',
  'shouldRotateTraeAccount',
  `"use strict";
   ${exhaustionTail}
   return undefined;`,
) as (
  this: { options: { accountPool?: object } },
  lastErrorText: string,
  failures: string[],
  lastStatus: number,
  lastKind: string,
  options: { model: string },
  errorClass: typeof TestLlmError,
  detail: typeof errorDetail5,
  httpCode: typeof httpErrorCode5,
  suffix: typeof traeRotateFailureSuffix,
  is4011: (raw: unknown) => boolean,
  shouldRotate: (kind: string) => boolean,
) => undefined

/**
 * 完整 HTTP 路径：真实分类 → 真实穷尽分支。
 *
 * `hasPool` 对应适配器是否配置了 accountPool（false 即只用单凭据）。
 */
function runHttpPath(
  status: number,
  body: string,
  hasPool = true,
): { kind: string; error: TestLlmError } {
  const kind = traeErrors.classifyTraeError(status, body)
  try {
    runExhaustionTail.call(
      { options: hasPool ? { accountPool: { id: 'fake-pool' } } : {} },
      body,
      [],
      status,
      kind,
      { model: 'deepseek-v4.1-flash' },
      TestLlmError,
      errorDetail5,
      httpErrorCode5,
      traeRotateFailureSuffix,
      traeErrors.isTrae4011,
      traeErrors.shouldRotateTraeAccount,
    )
  } catch (error) {
    if (error instanceof TestLlmError) return { kind, error }
    throw error
  }
  throw new Error('HTTP 穷尽分支没有抛出错误')
}

describe('#339 TRAE fallback 通道表', () => {
  it('剔除 solo_agent / builder_v3 并按上游优先级排序', () => {
    expect(resolveChannelList(undefined)).toEqual(EXPECTED_CHANNELS)
    expect(resolveChannelList('')).toEqual(EXPECTED_CHANNELS)
    expect(resolveChannelList(undefined)).not.toContain('solo_agent')
    expect(resolveChannelList(undefined)).not.toContain('builder_v3')
  })

  it('显式 DSH_TRAE_CHANNELS 覆盖仍然原样生效', () => {
    expect(resolveChannelList('solo_agent,builder_v3')).toEqual(['solo_agent', 'builder_v3'])
  })
})

describe('#339 单凭据回退前先检查池内是否全部限流', () => {
  const now = 1_800_000_000_000

  it('池为空（只用 TRAE_ACCESS_TOKEN）时不拦截', () => {
    expect(allAccountsRateLimitedForModel([], 'deepseek-v4.1-flash', now)).toBeUndefined()
    expect(allAccountsRateLimitedForModel([{ modelRateLimits: {} }], 'deepseek-v4.1-flash', now)).toBeUndefined()
  })

  it('池内账号全部在限流时才给出最早解禁时间', () => {
    expect(allAccountsRateLimitedForModel([
      { modelRateLimits: { 'deepseek-v4.1-flash': now + 2_000 } },
      { modelRateLimits: { 'deepseek-v4.1-flash': now + 1_000 } },
    ], 'deepseek-v4.1-flash', now)).toEqual({ resetAtMs: now + 1_000, accountCount: 2 })
  })

  it('检查排在默认凭据读取之前', () => {
    const registration = sliceBetween(
      pack,
      '  const traeAdapter = registerTraeLlm(ctx, {',
      '  const cline = new ClineAuth(',
    )
    const guard = registration.indexOf('throwIfAllAccountsRateLimited(TRAE, modelId);')
    const fallback = registration.indexOf('ctx.credentials.resolve(credentialRef16(TRAE.defaultCredentialRef))')
    expect(guard).toBeGreaterThan(-1)
    expect(fallback).toBeGreaterThan(guard)
  })
})

describe('#339 isTrae4011 严格只认业务码字段', () => {
  it('JSON 对象只认顶层 code，数字与字符串都命中', () => {
    expect(traeErrors.isTrae4011('{"code":4011}')).toBe(true)
    expect(traeErrors.isTrae4011('  {"code":"4011"}  ')).toBe(true)
    expect(traeErrors.isTrae4011('{"code":4011,"message":"abnormal account limit"}')).toBe(true)
  })

  it('JSON 解析成功但业务码不符时绝不回退正则', () => {
    for (const body of [
      '{"code":401}',
      '{"code":40110}',
      '{"code":14011}',
      '{"request_id":"req-4011-x"}',
      '{"code":401,"request_id":"req-4011-x"}',
      // 上游 4011 的正文是顶层 code；没有证据表明会包在 error.code 里。
      '{"error":{"code":4011}}',
      '"4011"',
      '[4011]',
    ]) {
      expect(traeErrors.isTrae4011(body), body).toBe(false)
    }
  })

  it('只有非 JSON 才回退词边界，并排除连字符 ID', () => {
    expect(traeErrors.isTrae4011('upstream returned 4011 (risk control)')).toBe(true)
    expect(traeErrors.isTrae4011('code:4011')).toBe(true)
    expect(traeErrors.isTrae4011('error 4011')).toBe(true)
    expect(traeErrors.isTrae4011('upstream returned 40110 (risk control)')).toBe(false)
    expect(traeErrors.isTrae4011('upstream returned 14011 (risk control)')).toBe(false)
    expect(traeErrors.isTrae4011('req-4011-x')).toBe(false)
    expect(traeErrors.isTrae4011('')).toBe(false)
    expect(traeErrors.isTrae4011(undefined)).toBe(false)
  })
})

describe('#339 完整 HTTP 分类与穷尽映射', () => {
  it('HTTP 401 + code 401 + req-4011-x 不归 soft-rate，最终不是 QUOTA_EXCEEDED', () => {
    const body = '{"code":401,"request_id":"req-4011-x"}'
    const kind = traeErrors.classifyTraeError(401, body)
    expect(kind).toBe('session-dead')
    expect(kind).not.toBe('soft-rate')
    const result = runHttpPath(401, body)
    expect(result.kind).toBe('session-dead')
    expect(result.error.code).toBe('AUTH')
    expect(result.error.code).not.toBe('QUOTA_EXCEEDED')
  })

  it('JSON 里的 40110 / 14011 不归 soft-rate，也不映射 QUOTA_EXCEEDED', () => {
    for (const body of ['{"code":40110}', '{"code":14011}']) {
      const kind = traeErrors.classifyTraeError(401, body)
      expect(kind, body).not.toBe('soft-rate')
      expect(runHttpPath(401, body).error.code, body).not.toBe('QUOTA_EXCEEDED')
    }
  })

  it('HTTP 429 + 4011 数字/字符串归 soft-rate，穷尽后 QUOTA_EXCEEDED', () => {
    for (const body of [
      '{"code":4011,"message":"abnormal account limit"}',
      '{"code":"4011"}',
    ]) {
      expect(traeErrors.classifyTraeError(429, body), body).toBe('soft-rate')
      const result = runHttpPath(429, body)
      expect(result.error.code, body).toBe('QUOTA_EXCEEDED')
      expect(result.error.message).toContain('上游 4011 限流/风控，非登录态失效')
      expect(result.error.message).toContain('4011')
    }
  })

  it('单凭据路径（无 accountPool）同样把 4011 映射为 QUOTA_EXCEEDED', () => {
    const result = runHttpPath(429, '{"code":4011}', false)
    expect(result.kind).toBe('soft-rate')
    expect(result.error.code).toBe('QUOTA_EXCEEDED')
  })

  it('非 JSON 纯文本：4011 命中，40110 与 req-4011-x 不命中', () => {
    expect(traeErrors.classifyTraeError(502, 'upstream returned 4011 (risk control)')).toBe('soft-rate')
    expect(runHttpPath(502, 'upstream returned 4011 (risk control)').error.code).toBe('QUOTA_EXCEEDED')

    expect(traeErrors.classifyTraeError(502, 'upstream returned 40110 (risk control)')).toBe('server')
    expect(runHttpPath(502, 'upstream returned 40110 (risk control)').error.code).toBe('SERVER')

    expect(traeErrors.isTrae4011('upstream request req-4011-x failed')).toBe(false)
    expect(runHttpPath(502, 'upstream request req-4011-x failed').error.code).toBe('SERVER')
  })

  it('两处判定都改用 isTrae4011，不再保留宽松 includes / 旧正则', () => {
    expect(traeErrorsSource).toContain('if (isTrae4011(body)) {')
    expect(traeErrorsSource).not.toContain('body.includes("4011")')
    expect(traeErrorsSource).not.toContain('"code":4011')
    expect(exhaustionTail).toContain('if (isTrae4011(lastErrorText)) {')
    expect(exhaustionTail).not.toContain('/\\b4011\\b/.test(lastErrorText)')
  })
})
