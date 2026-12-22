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
 *   3. HTTP 穷尽分支：正文确实带业务码 4011 时映射为 QUOTA_EXCEEDED 并注明
 *      「上游 4011 限流/风控，非登录态失效」；`40110` / `14011` / 请求 id 内嵌
 *      的数字不算（带词边界），401 状态码也不再被误报成 AUTH。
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

const traeRotateFailureSuffix = new Function(
  `${sliceBetween(
    pack,
    'function traeRotateFailureSuffix(notes) {',
    'var TRAE_ROTATABLE_STREAM_ERROR',
  )}
   return traeRotateFailureSuffix;`,
)() as (notes: string[]) => string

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

/** HTTP 穷尽分支（从 4011 注释到 pool-exhausted 分支之前）的真实源码。 */
const exhaustionBranch = sliceBetween(
  pack,
  '    // [xdpool-local] issue #339: 上游以业务码 4011',
  '    if (this.options.accountPool !== void 0 && shouldRotateTraeAccount(lastKind)) {',
)

const runExhaustionBranch = new Function(
  'lastErrorText',
  'failures',
  'lastStatus',
  'options',
  'LlmError8',
  'errorDetail5',
  'traeRotateFailureSuffix',
  `"use strict";
   ${exhaustionBranch}
   return undefined;`,
) as (
  lastErrorText: string,
  failures: string[],
  lastStatus: number,
  options: { model: string },
  errorClass: typeof TestLlmError,
  detail: typeof errorDetail5,
  suffix: typeof traeRotateFailureSuffix,
) => undefined

function runExhaustion(lastErrorText: string, lastStatus = 401): TestLlmError | undefined {
  try {
    runExhaustionBranch(
      lastErrorText,
      [],
      lastStatus,
      { model: 'deepseek-v4.1-flash' },
      TestLlmError,
      errorDetail5,
      traeRotateFailureSuffix,
    )
    return undefined
  } catch (error) {
    if (error instanceof TestLlmError) return error
    throw error
  }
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

describe('#339 HTTP 穷尽分支把上游 4011 映射为限额而非登录失效', () => {
  it('正文携带业务码 4011 时报 QUOTA_EXCEEDED 并注明限流/风控', () => {
    const failure = runExhaustion('{"code":4011,"message":"abnormal account limit"}', 401)
    expect(failure).toBeInstanceOf(TestLlmError)
    expect(failure?.code).toBe('QUOTA_EXCEEDED')
    expect(failure?.message).toContain('上游 4011 限流/风控，非登录态失效')
    expect(failure?.message).toContain('code=4011')
  })

  it('带词边界：40110 / 14011 / 请求 id 内嵌的数字都不算 4011', () => {
    for (const body of [
      '{"code":40110}',
      '{"code":14011}',
      '{"request_id":"a4011b"}',
      '{"code":401}',
      '',
    ]) {
      expect(runExhaustion(body), body).toBeUndefined()
    }
  })

  it('只有真正带边界 4011 的正文才命中，不改其它错误的映射', () => {
    expect(runExhaustion('{"code":4011}')).toBeInstanceOf(TestLlmError)
    expect(runExhaustion('{"code":"4011"}')).toBeInstanceOf(TestLlmError)
    expect(runExhaustion('upstream returned 4011 (risk control)')).toBeInstanceOf(TestLlmError)
  })

  it('分支使用带词边界的 test，而不是宽松的 includes', () => {
    expect(exhaustionBranch).toContain('/\\b4011\\b/.test(lastErrorText)')
    expect(exhaustionBranch).not.toContain('.includes("4011")')
    expect(pack.indexOf('    // [xdpool-local] issue #339: 上游以业务码 4011'))
      .toBeLessThan(pack.indexOf('    if (this.options.accountPool !== void 0 && shouldRotateTraeAccount(lastKind)) {'))
  })
})
