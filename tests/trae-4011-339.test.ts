/**
 * TRAE issue #339：三处确定性修复的回归（B3 起直测 TS 源码）。
 *
 * 测试口径：直接 import `vendor/channel-pack/src/` 下的 TS 实现并跑真实
 * `TraeAdapter.stream()`（不再从 shipped `pack.js` 切字符串 `new Function`）：
 *
 *   1. 回退通道表：`resolveChannelList` / `TRAE_FALLBACK_CHANNELS_339` 来自 `trae-product.ts`；
 *   2. 全池限流检查：`allAccountsRateLimitedForModel` 来自 `account-pool.ts`，
 *      守卫顺序检查 `vendor/channel-pack/src/index.ts` 的 `registerTraeLlm`；
 *   3. `isTrae4011` / `classifyTraeError` 来自 `trae-errors.ts`；完整 HTTP 路径
 *      通过真实 `TraeAdapter.stream`（mock `send` 返回假 `Response`）触发：
 *      - 隔离点仅为 `(adapter as any).send`（HTTP 传输层）与 `agentV3Eligible`
 *        （固定 false，避免 #339 HTTP 分类用例跨入 Agent V3 封包/网络分支）；
 *      - `accountPool` 只提供空可用账号（`getAvailableAccount → null`），
 *        保证有池/无池两种穷尽分支都走真实适配器逻辑并抛真实 `LlmError`。
 *
 * 不联网、不读写用户数据；`tests/trae-rotation-271.test.ts` 亦直测 TS 源码。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { resolveChannelList, TRAE_FALLBACK_CHANNELS_339 } from '../vendor/channel-pack/src/trae-product.ts'
import { allAccountsRateLimitedForModel } from '../vendor/channel-pack/src/account-pool.ts'
import {
  classifyTraeError,
  isTrae4011,
  shouldRotateTraeAccount,
} from '../vendor/channel-pack/src/trae-errors.ts'
import { TraeAdapter } from '../vendor/channel-pack/src/trae-adapter.ts'
import type { TraeCredential } from '../vendor/channel-pack/src/trae-auth.ts'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

const root = join(import.meta.dirname, '..')
const indexTsSource = readFileSync(join(root, 'vendor', 'channel-pack', 'src', 'index.ts'), 'utf8')
const traeErrorsTsSource = readFileSync(join(root, 'vendor', 'channel-pack', 'src', 'trae-errors.ts'), 'utf8')
const traeAdapterTsSource = readFileSync(join(root, 'vendor', 'channel-pack', 'src', 'trae-adapter.ts'), 'utf8')

function sliceBetween(text: string, start: string, end: string): string {
  const at = text.indexOf(start)
  if (at < 0) throw new Error(`missing start marker ${start}`)
  if (text.indexOf(start, at + start.length) !== -1) {
    throw new Error(`start marker is not unique: ${start}`)
  }
  const endAt = text.indexOf(end, at + start.length)
  if (endAt < 0) throw new Error(`missing end marker ${end}`)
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

/**
 * 完整 HTTP 路径：真实 `TraeAdapter.stream` 从 `send` 收到非 2xx 一路跑到分类、
 * 续期/换号与穷尽兜底抛出真实 `LlmError`。
 */
async function runHttpPath(
  status: number,
  body: string,
  hasPool = true,
): Promise<{ kind: string; error: LlmError }> {
  const kind = classifyTraeError(status, body)
  const credential = { access_token: 'tok-http-path', refresh_token: 'rt', expires_at: Date.now() + 3_600_000 }
  const pool = {
    getAvailableAccount: async () => null,
    updateModelRateLimit: async () => {},
    findAccountIdByCredential: async () => 'acc-http-path',
  }
  const adapter = new TraeAdapter({
    credentialRef: 'TRAE_ACCESS_TOKEN',
    resolveCredential: async () => credential as unknown as TraeCredential,
    refresh: async () => {},
    accountPool: hasPool ? (pool as never) : undefined,
  } as never)
  const internal = adapter as unknown as {
    send: () => Promise<Response>
    agentV3Eligible: () => boolean
  }
  internal.send = async () => new Response(body, { status })
  internal.agentV3Eligible = () => false
  const options = {
    model: 'deepseek-v4.1-flash',
    messages: [{ role: 'user', content: 'ping' }],
  } as unknown as GenerateOptions
  try {
    for await (const _chunk of adapter.stream(options)) {
      // 非 2xx 穷尽路径不应产出任何流块
    }
  } catch (error) {
    if (error instanceof LlmError) return { kind, error }
    throw error
  }
  throw new Error('HTTP 穷尽分支没有抛出错误')
}

describe('#339 TRAE fallback 通道表', () => {
  it('剔除 solo_agent / builder_v3 并按上游优先级排序', () => {
    expect(resolveChannelList(undefined)).toEqual(EXPECTED_CHANNELS)
    expect(resolveChannelList('')).toEqual(EXPECTED_CHANNELS)
    expect(TRAE_FALLBACK_CHANNELS_339).toEqual(EXPECTED_CHANNELS)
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
      indexTsSource,
      '  const traeAdapter = registerTraeLlm(ctx, {',
      '  const cline = new ClineAuth(',
    )
    const resolveBlock = sliceBetween(registration, 'resolveCredential:', '\n    },')
    const guard = resolveBlock.indexOf('throwIfAllAccountsRateLimited(TRAE, modelId)')
    const fallback = resolveBlock.indexOf('ctx.credentials.resolve(credentialRef(TRAE.defaultCredentialRef))')
    expect(guard).toBeGreaterThan(-1)
    expect(fallback).toBeGreaterThan(guard)
  })
})

describe('#339 isTrae4011 严格只认业务码字段', () => {
  it('JSON 对象只认顶层 code，数字与字符串都命中', () => {
    expect(isTrae4011('{"code":4011}')).toBe(true)
    expect(isTrae4011('  {"code":"4011"}  ')).toBe(true)
    expect(isTrae4011('{"code":4011,"message":"abnormal account limit"}')).toBe(true)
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
      expect(isTrae4011(body), body).toBe(false)
    }
  })

  it('只有非 JSON 才回退词边界，并排除连字符 ID', () => {
    expect(isTrae4011('upstream returned 4011 (risk control)')).toBe(true)
    expect(isTrae4011('code:4011')).toBe(true)
    expect(isTrae4011('error 4011')).toBe(true)
    expect(isTrae4011('upstream returned 40110 (risk control)')).toBe(false)
    expect(isTrae4011('upstream returned 14011 (risk control)')).toBe(false)
    expect(isTrae4011('req-4011-x')).toBe(false)
    expect(isTrae4011('')).toBe(false)
    expect(isTrae4011(undefined)).toBe(false)
  })
})

describe('#339 完整 HTTP 分类与穷尽映射', () => {
  it('HTTP 401 + code 401 + req-4011-x 不归 soft-rate，最终不是 QUOTA_EXCEEDED', async () => {
    const body = '{"code":401,"request_id":"req-4011-x"}'
    const result = await runHttpPath(401, body)
    expect(result.kind).toBe('session-dead')
    expect(result.kind).not.toBe('soft-rate')
    expect(result.error.code).toBe('AUTH')
    expect(result.error.code).not.toBe('QUOTA_EXCEEDED')
  })

  it('JSON 里的 40110 / 14011 不归 soft-rate，也不映射 QUOTA_EXCEEDED', async () => {
    for (const body of ['{"code":40110}', '{"code":14011}']) {
      const kind = classifyTraeError(401, body)
      expect(kind, body).not.toBe('soft-rate')
      const result = await runHttpPath(401, body)
      expect(result.kind, body).not.toBe('soft-rate')
      expect(result.error.code, body).not.toBe('QUOTA_EXCEEDED')
    }
  })

  it('HTTP 429 + 4011 数字/字符串归 soft-rate，穷尽后 QUOTA_EXCEEDED', async () => {
    for (const body of [
      '{"code":4011,"message":"abnormal account limit"}',
      '{"code":"4011"}',
    ]) {
      expect(classifyTraeError(429, body), body).toBe('soft-rate')
      const result = await runHttpPath(429, body)
      expect(result.kind, body).toBe('soft-rate')
      expect(result.error.code, body).toBe('QUOTA_EXCEEDED')
      expect(result.error.message).toContain('上游 4011 限流/风控，非登录态失效')
      expect(result.error.message).toContain('4011')
    }
  })

  it('单凭据路径（无 accountPool）同样把 4011 映射为 QUOTA_EXCEEDED', async () => {
    const result = await runHttpPath(429, '{"code":4011}', false)
    expect(result.kind).toBe('soft-rate')
    expect(result.error.code).toBe('QUOTA_EXCEEDED')
  })

  it('非 JSON 纯文本：4011 命中，40110 与 req-4011-x 不命中', async () => {
    expect(classifyTraeError(502, 'upstream returned 4011 (risk control)')).toBe('soft-rate')
    expect((await runHttpPath(502, 'upstream returned 4011 (risk control)')).error.code).toBe('QUOTA_EXCEEDED')

    expect(classifyTraeError(502, 'upstream returned 40110 (risk control)')).toBe('server')
    expect((await runHttpPath(502, 'upstream returned 40110 (risk control)')).error.code).toBe('SERVER')

    expect(isTrae4011('upstream request req-4011-x failed')).toBe(false)
    expect((await runHttpPath(502, 'upstream request req-4011-x failed')).error.code).toBe('SERVER')
  })

  it('两处判定都改用 isTrae4011，不再保留宽松 includes / 旧正则', () => {
    const classifyFn = sliceBetween(traeErrorsTsSource, 'export function classifyTraeError', '\nexport function shouldRotateTraeAccount')
    expect(classifyFn).toContain('isTrae4011(body)')
    expect(classifyFn).not.toContain('body.includes("4011")')
    expect(classifyFn).not.toContain('"code":4011')
    expect(shouldRotateTraeAccount('soft-rate')).toBe(true)

    const exhaustTail = sliceBetween(traeAdapterTsSource, 'if (isTrae4011(lastErrorText)) {', 'async rotateTraeAccount(')
    expect(exhaustTail).toContain('if (isTrae4011(lastErrorText)) {')
    expect(exhaustTail).not.toContain('/\\b4011\\b/.test(lastErrorText)')
  })
})
