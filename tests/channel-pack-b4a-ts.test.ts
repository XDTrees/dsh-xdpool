/**
 * B4a 直测 TS 源码守卫：所有被测函数/类直接 import 自 `vendor/channel-pack/src/*.ts`，
 * 不读 shipped `pack.js`、不切 bundle 字符串；所有网络边界用内存 `fetchImpl` 或
 * `vi.stubGlobal('fetch', ...)` 替换，绝不访问真实模型上游。
 *
 * 覆盖：
 * - B4-11 / #270：经真实 `CodeArtsAdapter.stream` 全链路（mock `fetchImpl` 抓请求体 messages）
 *   验证原 8 项 wire 业务预期 + TS 源码工具循环无 `imageUrls`/`codeArtsContentParts`；
 * - #73：`dropBlankWireMessages` 纯函数与 `openai-compat.serializeMessages` 端到端剔除空正文；
 * - B4-01：CodeArts 403 非 auth、benefit 分类、`#150` 不发 benefit 头、`#192` 额度码、
 *   UA 覆盖、`bili` 默认关闭/显式开启、STS `STS5.1806`/已消费 token 判死（403/DPoP 不误判死）、
 *   `38387b4` ops 信封严格校验、`6defdf0` SSE `error_code` 透传、RPC `codearts-credential-heal`
 *   与 `claimOneAccount`（`codearts-claim-one-account`）；
 * - B4-02：lane `laneAllowedIds` 黑名单极性/undefined vs []/thunk 防 TDZ/空表保护 + 10 个调用点；
 * - B4-09：Raccoon #280 全部原行为断言（直测 TS 函数与 `requestJson`）+ 源结构断言 +
 *   `200109` 受限止损（ofm@6786b235 上游 pack 契约：8 形态立即抛 ACCOUNT_RESTRICTED、不换号/不刷新/不写冷却，普通 401/403 仍照旧刷新）+
 *   `884ff843` 积分严格信封（非 2xx、字符串业务码、缺 available_points 均不伪造 0 余额）；
 * - B4-10：Qoder #271 全部原断言（直测 `model-queue.ts`/`qoder-envelope.ts` + TS 源结构）；
 *   TRAE #271 全部原断言（直测 `TraeAdapter.rotateTraeAccount`、`consumeSse` 与换号循环源结构）；
 * - B4-16：`remoteModelsStale` `#281-A` 时间轴矩阵与 TS 9 处接线、store `contextBudgets`/
 *   `selectionTouched`/`#307` 去重消毒、TRAE `traeCheckinStatusInCredits` RPC 真实分支、
 *   ZCode `cf0d658f` 405 上游 7 项分类矩阵（直接测导出的 `describeUpstreamError`/`httpErrorCodeForZcode`）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { LlmError, QUOTA_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

import {
  CodeArtsAdapter,
  httpErrorCode as codeArtsHttpErrorCode,
  isAuthError as codeArtsIsAuthError,
  isSseQuotaExhaustedErrorCode,
} from '../vendor/channel-pack/src/llm-adapter.ts'
import { consumeOpenAiSse, serializeMessages as serializeOpenAiCompat } from '../vendor/channel-pack/src/openai-compat.ts'
import { dropBlankWireMessages, isBlankWireMessage } from '../vendor/channel-pack/src/wire-sanitize.ts'
import {
  RefreshTokenExpiredError,
  exchangeRefreshToken,
  generateDpopKeyPair,
} from '../vendor/channel-pack/src/oauth.ts'
import {
  codeartsCredentialExpired,
  fetchCodeArtsOpsActivitiesDetailed,
} from '../vendor/channel-pack/src/codearts-credits.ts'
import { laneAllowedIds, LANE_DISPLAY_NAME } from '../vendor/channel-pack/src/account-pool.ts'
import {
  REMOTE_CATALOG_TTL_MS,
  remoteModelsStale,
} from '../vendor/channel-pack/src/remote-catalog-gate.ts'
import {
  sanitizeAccounts,
  sanitizeContextBudgets,
  sanitizeSelectionTouched,
} from '../vendor/channel-pack/src/channel-pack-store.ts'
import {
  CHANNEL_PACK_API_PATH,
  registerChannelPackRpc,
} from '../vendor/channel-pack/src/channel-pack-rpc.ts'

import {
  RACCOON_ACCOUNT_RESTRICTED_MESSAGE,
  isRaccoonAccountRestricted,
  raccoonDeviceId,
  raccoonEffectiveDeviceId,
  raccoonHeaders,
  raccoonStableAccountSeed,
} from '../vendor/channel-pack/src/raccoon.ts'
import { refreshRaccoonCredential } from '../vendor/channel-pack/src/raccoon-oauth.ts'
import { RACCOON } from '../vendor/channel-pack/src/raccoon-product.ts'
import {
  fetchRaccoonCreditBalance,
  requestJson as raccoonRequestJson,
} from '../vendor/channel-pack/src/raccoon-credits.ts'
import { RaccoonAdapter } from '../vendor/channel-pack/src/raccoon-adapter.ts'

import {
  isBillingBusinessCode,
  isNoSubscriptionBusinessCode,
  isQoderAccountLevelBusinessCode,
  qoderBusinessCodeOf,
  qoderRotateFailureSuffix,
} from '../vendor/channel-pack/src/model-queue.ts'
import {
  classifyInner,
  unwrapQoderEnvelopeStream,
} from '../vendor/channel-pack/src/qoder-envelope.ts'

import { classifyTraeError, shouldRotateTraeAccount } from '../vendor/channel-pack/src/trae-errors.ts'
import {
  TRAE_ROTATABLE_STREAM_ERROR,
  TraeAdapter,
  isRotatableStreamError,
  traeRotateFailureNote,
  traeRotateFailureSuffix,
  traeRotateLimit,
  traeStreamFailureNote,
} from '../vendor/channel-pack/src/trae-adapter.ts'

import {
  describeUpstreamError as describeZcodeUpstreamError,
  httpErrorCodeForZcode,
} from '../vendor/channel-pack/src/zcode-adapter.ts'

const root = join(import.meta.dirname, '..')
const srcDir = join(root, 'vendor', 'channel-pack', 'src')
const readSrc = (name: string): string => readFileSync(join(srcDir, name), 'utf8')

function stripCommentLines(code: string): string {
  return code
    .split('\n')
    .filter(line => !line.trim().startsWith('//') && !line.trim().startsWith('*') && !line.trim().startsWith('/*'))
    .join('\n')
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete process.env.DSH_XDPOOL_CATALOG_TTL_MS
  delete process.env.DSH_TRAE_MAX_ROTATE
  delete globalThis.__xdpoolLaneSelection
})

// ────────────────────────────────────────────────────────────────────────────
// 1. B4-11 / #270 + #215 图片桥（全链路 CodeArtsAdapter.stream → 请求体 messages）
// ────────────────────────────────────────────────────────────────────────────

const CA_CRED = {
  access_key_id: 'AK_TEST',
  secret_access_key: 'SK_TEST',
  security_token: 'ST_TEST',
  expires_at: new Date(Date.now() + 3600_000).toISOString(),
}

function imageBlock(id: string) {
  return { type: 'image', attachment: { id } }
}

function imageBridges() {
  const seen: string[] = []
  return {
    seen,
    readImage: async (ref: unknown) => {
      seen.push((ref as { id: string }).id)
      return { mediaType: 'image/png', data: Buffer.from([1, 2, 3]) }
    },
  }
}

/** 跑一次真实 CodeArtsAdapter.stream，返回请求体中的 messages 数组。 */
async function codeArtsWire(
  messages: Array<{ role: string; content: unknown; [k: string]: unknown }>,
  readImage?: (ref: unknown) => Promise<{ mediaType: string; data: Buffer }>,
): Promise<Array<Record<string, unknown>>> {
  const captured: Array<Record<string, unknown>> = []
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { messages: Array<Record<string, unknown>> }
    captured.push(...body.messages)
    return new Response(
      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"glm-5.2","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n' +
      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"glm-5.2","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )
  }) as unknown as typeof fetch

  const adapter = new CodeArtsAdapter({
    credentialRef: 'CODEARTS_TEST',
    resolveCredential: async () => CA_CRED,
    refresh: async () => {},
    fetchImpl,
    ...(readImage === undefined ? {} : { readImage }),
  } as never)

  for await (const _chunk of adapter.stream({ model: 'glm-5.2', messages } as unknown as GenerateOptions)) {
    // drain
  }
  return captured
}

describe('#270 / B4-11 干净 TS llm-adapter 全链路 serializeMessages（直测 CodeArtsAdapter.stream）', () => {
  it('1. 配对 assistant tool-call 与 tool-result 产出规范 tool 消息', async () => {
    const wire = await codeArtsWire([
      { role: 'user', content: 'list the files' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'reading' },
          { type: 'tool-call', id: 'call-1', name: 'read_file', arguments: '{"path":"a.txt"}' },
        ],
      },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call-1', content: [{ type: 'text', text: 'file body' }] }] },
    ])
    expect(wire).toEqual([
      { role: 'user', content: 'list the files' },
      {
        role: 'assistant',
        content: 'reading',
        reasoning_content: '',
        tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }],
      },
      { role: 'tool', tool_call_id: 'call-1', content: 'file body' },
    ])
  })

  it('2. role:"tool" + source.callId 新格式经真实归一化序列化', async () => {
    const wire = await codeArtsWire([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call-9', name: 'run', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'call-9', source: { callId: 'call-9' }, content: 'ok' },
    ])
    expect(wire[2]).toEqual({ role: 'tool', tool_call_id: 'call-9', content: 'ok' })
  })

  it('3. 图片 user 轮与后续 tool result 共存，不走 id→URL 分支', async () => {
    const bridge = imageBridges()
    const wire = await codeArtsWire([
      { role: 'user', content: [{ type: 'text', text: 'identify' }, imageBlock('shot-1')] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call-2', name: 'describe', arguments: '{}' }] },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call-2', content: [{ type: 'text', text: 'a red square' }] }] },
    ], bridge.readImage)
    expect(bridge.seen).toEqual(['shot-1'])
    expect(wire).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'identify' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
        ],
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: '',
        tool_calls: [{ id: 'call-2', type: 'function', function: { name: 'describe', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call-2', content: 'a red square' },
    ])
  })

  it('4. 无图片映射的 tool result 回退纯文本字符串', async () => {
    const wire = await codeArtsWire([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call-3', name: 'exec', arguments: '{}' }] },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call-3', content: 'done' }] },
    ])
    expect(wire[2]).toEqual({ role: 'tool', tool_call_id: 'call-3', content: 'done' })
  })

  it('5. 空 tool result 替换为 "(no output)"', async () => {
    const wire = await codeArtsWire([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call-4', name: 'exec', arguments: '{}' }] },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call-4', content: [] }] },
    ])
    expect(wire[2]).toEqual({ role: 'tool', tool_call_id: 'call-4', content: '(no output)' })
  })

  it('6. 孤儿 tool result 被丢弃，不产孤儿 tool 消息也不产占位 user 消息', async () => {
    const wire = await codeArtsWire([
      { role: 'user', content: 'go' },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call-orphan', content: 'stale' }] },
    ])
    expect(wire).toEqual([{ role: 'user', content: 'go' }])
  })

  it('7. 无 readImage 时纯文本历史原样序列化', async () => {
    const wire = await codeArtsWire([
      { role: 'system', content: 'you are codearts' },
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: [{ type: 'text', text: 'an answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'follow ' }, { type: 'text', text: 'up' }] },
    ])
    expect(wire).toEqual([
      { role: 'system', content: 'you are codearts' },
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'an answer', reasoning_content: '' },
      { role: 'user', content: 'follow up' },
    ])
  })

  it('8. 多图附件内联为 data:image URL（#215 图片桥真实接线）', async () => {
    const bridge = imageBridges()
    const wire = await codeArtsWire([
      { role: 'user', content: [{ type: 'text', text: 'see' }, imageBlock('pic-a'), imageBlock('pic-b')] },
    ], bridge.readImage)
    expect(bridge.seen).toEqual(['pic-a', 'pic-b'])
    expect(JSON.parse(JSON.stringify(wire))).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'see' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
        ],
      },
    ])
  })

  it('9. 源码层钉死：工具结果循环不含 imageUrls / codeArtsContentParts', () => {
    const tsSource = readSrc('llm-adapter.ts')
    const source = stripCommentLines(tsSource)
    const start = source.indexOf('for (const result of toolResults)')
    const end = source.indexOf('return wire', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const toolLoop = source.slice(start, end)
    expect(toolLoop).toContain('role: \'tool\'')
    expect(toolLoop).not.toMatch(/\bimageUrls\b/u)
    expect(toolLoop).not.toMatch(/\bcodeArtsContentParts\b/u)
    expect(source).not.toMatch(/\bcodeArtsContentParts\b/u)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// 2. #73 dropBlankWireMessages 与 openai-compat 调用
// ────────────────────────────────────────────────────────────────────────────

describe('#73 中断残留空正文 assistant/system 消息剔除（无标记直改补丁源码化）', () => {
  it('isBlankWireMessage 谓词分支完整', () => {
    expect(isBlankWireMessage({ role: 'assistant', content: '' })).toBe(true)
    expect(isBlankWireMessage({ role: 'assistant', content: '   \n\t' })).toBe(true)
    expect(isBlankWireMessage({ role: 'assistant', content: [] })).toBe(true)
    expect(isBlankWireMessage({ role: 'system', content: '  ' })).toBe(true)
    // reasoning_content 有值但 content 空串仍是空正文（网关按 content 判 400）
    expect(isBlankWireMessage({ role: 'assistant', content: '', reasoning_content: 'thinking...' })).toBe(true)
    // 带非空 tool_calls 的 assistant 合法，保留
    expect(isBlankWireMessage({
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{}' } }],
    })).toBe(false)
    expect(isBlankWireMessage({ role: 'user', content: '' })).toBe(false)
    expect(isBlankWireMessage({ role: 'system', content: '' })).toBe(true)
    expect(isBlankWireMessage({ role: 'assistant', content: 'text' })).toBe(false)
    expect(isBlankWireMessage(null)).toBe(false)
    expect(isBlankWireMessage('x')).toBe(false)
  })

  it('dropBlankWireMessages 无剔除时返回原数组引用，有剔除时返回新数组且不修改原数组', () => {
    const clean = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }]
    expect(dropBlankWireMessages(clean)).toBe(clean)
    const mixed = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: '' },
      { role: 'assistant', content: 'ok' },
    ]
    const out = dropBlankWireMessages(mixed)
    expect(out).toEqual([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }])
    expect(mixed).toHaveLength(3)
  })

  it('openai-compat.serializeMessages 端到端剔除 reasoning-only 空正文 assistant，保留正常轮次', () => {
    const wire = serializeOpenAiCompat([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'interrupted internal thought' }] },
      { role: 'user', content: 'continue' },
      { role: 'assistant', content: [{ type: 'text', text: 'sure' }] },
    ])
    expect(wire).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'user', content: 'continue' },
      { role: 'assistant', content: 'sure' },
    ])
  })

  it('openai-compat.serializeMessages 保留空正文但带非空 tool_calls 的 assistant', () => {
    const wire = serializeOpenAiCompat([
      { role: 'user', content: 'run' },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'exec', arguments: '{}' }] },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c1', content: 'ok' }] },
    ])
    expect(wire.some(m => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0)).toBe(true)
    expect(wire.filter(m => m.role === 'tool')).toHaveLength(1)
  })

  it('buddy-adapter 与 openai-compat 共用 wire-sanitize 模块（源码双侧接线）', () => {
    expect(readSrc('buddy-adapter.ts')).toContain('return dropBlankWireMessages(wire)')
    expect(readSrc('openai-compat.ts')).toContain('return dropBlankWireMessages(wire)')
    expect(readSrc('buddy-adapter.ts')).not.toContain('function isBlankWireMessage(')
    expect(readSrc('openai-compat.ts')).not.toContain('function isBlankWireMessage(')
  })
})

// ────────────────────────────────────────────────────────────────────────────
// 3. B4-01 CodeArts 分类 / 头 / OAuth STS / 签到信封 / RPC heal + claimOneAccount
// ────────────────────────────────────────────────────────────────────────────

describe('B4-01 CodeArts 分类、请求头与 OAuth STS 判死（直测 TS）', () => {
  it('403 非 token 原因不归 AUTH，401 / APIG.0602 / token 过期归 AUTH', () => {
    expect(codeArtsIsAuthError(401, 'unauthorized')).toBe(true)
    expect(codeArtsIsAuthError(403, '{"error_code":"TM.00000001","error_msg":"access denied"}')).toBe(false)
    expect(codeArtsIsAuthError(403, 'APIG.0602 security token expired')).toBe(true)
    expect(codeArtsIsAuthError(403, 'token expired')).toBe(true)
    expect(codeArtsHttpErrorCode(403, '{"error_code":"TM.00000001"}')).not.toBe('AUTH')
    expect(codeArtsHttpErrorCode(401, 'anything')).toBe('AUTH')
  })

  it('benefitNotFound（InferHub.4004.200 / benefit not found）归类 INVALID_REQUEST 而非 AUTH', () => {
    expect(codeArtsHttpErrorCode(403, '{"error_code":"InferHub.4004.200","error_msg":"benefit not found"}')).toBe('INVALID_REQUEST')
    expect(codeArtsHttpErrorCode(200, '{"message":"Benefit Not Found"}')).toBe('INVALID_REQUEST')
    expect(codeArtsHttpErrorCode(429, 'slow down')).toBe('RATE_LIMIT')
    expect(codeArtsHttpErrorCode(503, 'boom')).toBe('SERVER')
  })

  it('#192 额度识别认 4291、TM.00001050 与 insufficient quota/中文文案', () => {
    expect(isSseQuotaExhaustedErrorCode('InferHub.4291.123', '')).toBe(true)
    expect(isSseQuotaExhaustedErrorCode('TM.00001050', '')).toBe(true)
    expect(isSseQuotaExhaustedErrorCode('InferHub.Other', 'insufficient quota for account')).toBe(true)
    expect(isSseQuotaExhaustedErrorCode('', '积分已耗尽')).toBe(true)
    expect(isSseQuotaExhaustedErrorCode('', '积分不足，请充值')).toBe(true)
    expect(isSseQuotaExhaustedErrorCode('InferHub.81111.429', 'queue full')).toBe(false)
  })

  it('消费过的 refresh token（STS5.1806 / ExpiredRefreshToken / has been used）抛 RefreshTokenExpiredError，InvalidDPoPHeader 不误判死', async () => {
    const keyPair = await generateDpopKeyPair()
    const respond = (body: Record<string, unknown>, status = 400) =>
      (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch

    for (const body of [
      { error: 'invalid_grant', error_code: 'STS5.1806.1', error_msg: 'invalid refresh token' },
      { error: 'invalid_grant', error_code: 'ExpiredRefreshToken' },
      { error: 'invalid_grant', error_msg: 'the refresh token has been used' },
    ]) {
      await expect(exchangeRefreshToken('rt-1', 'verifier', keyPair, respond(body))).rejects.toBeInstanceOf(RefreshTokenExpiredError)
    }

    let nonTerminal: unknown
    try {
      await exchangeRefreshToken('rt-1', 'verifier', keyPair, respond({ error: 'invalid_request', error_code: 'InvalidDPoPHeader' }))
    } catch (err) {
      nonTerminal = err
    }
    expect(nonTerminal).toBeInstanceOf(Error)
    expect(nonTerminal).not.toBeInstanceOf(RefreshTokenExpiredError)
  })

  it('codeartsCredentialExpired 按凭据自身 expires_at 判定', () => {
    expect(codeartsCredentialExpired({ ...CA_CRED, expires_at: new Date(Date.now() - 1000).toISOString() })).toBe(true)
    expect(codeartsCredentialExpired(CA_CRED)).toBe(false)
    expect(codeartsCredentialExpired(undefined)).toBe(false)
    expect(codeartsCredentialExpired({ ...CA_CRED, expires_at: '' })).toBe(false)
  })

  it('CodeArts 请求头：UA 覆盖为 CodeArts IDE、bili 重签头默认不发且显式开启时含正确凭据载荷、#150 不发 benefit 头', async () => {
    const seenHeaders: Array<Record<string, string>> = []
    const makeFetch = () => (async (_u: unknown, init?: RequestInit) => {
      seenHeaders.push(Object.fromEntries(new Headers(init?.headers as HeadersInit).entries()))
      return new Response('data: {"id":"c1","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }) as unknown as typeof fetch

    for (const resign of [undefined, true]) {
      const adapter = new CodeArtsAdapter({
        credentialRef: 'CODEARTS_TEST',
        resolveCredential: async () => CA_CRED,
        refresh: async () => {},
        fetchImpl: makeFetch(),
        ...(resign === undefined ? {} : { codeartsResignHeaders: resign }),
      } as never)
      for await (const _c of adapter.stream({ model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }] } as unknown as GenerateOptions)) {
        // drain
      }
    }

    const [offH, onH] = seenHeaders as [Record<string, string>, Record<string, string>]
    for (const h of [offH, onH]) {
      expect(h['user-agent']).toBe('CodeArts-Agent/1.0 (Windows NT 10.0; Win64; x64)')
      expect(Object.keys(h).some(k => /benefit/iu.test(k))).toBe(false)
    }
    expect(offH['x-bili-resign']).toBeUndefined()
    expect(offH['x-bili-resign-credential']).toBeUndefined()
    expect(onH['x-bili-resign']).toBe('sdk-hmac-sha256')
    expect(JSON.parse(Buffer.from(String(onH['x-bili-resign-credential']), 'base64').toString('utf8'))).toEqual({
      ak: CA_CRED.access_key_id,
      sk: CA_CRED.secret_access_key,
      token: CA_CRED.security_token,
    })
  })

  it('6defdf0：SSE 内嵌 error_code 在错误 message 中透传', async () => {
    const fetchImpl = (async () => new Response(
      'data: {"error_code":"ModelArts.4999.1","error_msg":"upstream rejected"}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )) as unknown as typeof fetch
    const adapter = new CodeArtsAdapter({
      credentialRef: 'CODEARTS_TEST',
      resolveCredential: async () => CA_CRED,
      refresh: async () => {},
      fetchImpl,
    } as never)

    let caught: unknown
    try {
      for await (const _c of adapter.stream({ model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }] } as unknown as GenerateOptions)) {
        // drain
      }
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(LlmError)
    expect((caught as Error).message).toContain('error_code=ModelArts.4999.1')
    expect((caught as Error).message).toContain('upstream rejected')
  })

  it('38387b4：ops 业务码异常（非 0、非整数、缺 code）不误报签到活动成功', async () => {
    const fetchWith = (payload: unknown) => (async () => new Response(
      JSON.stringify(payload),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as unknown as typeof fetch

    const bizErr = await fetchCodeArtsOpsActivitiesDetailed(CA_CRED, fetchWith({ code: 10001, message: 'activity not started', data: { items: [] } }))
    expect(bizErr.ok).toBe(false)
    if (!bizErr.ok) expect(bizErr.message).toContain('activity not started')

    const strCodeErr = await fetchCodeArtsOpsActivitiesDetailed(CA_CRED, fetchWith({ code: 'not-a-code', data: { items: [] } }))
    expect(strCodeErr.ok).toBe(false)
    if (!strCodeErr.ok) expect(strCodeErr.message).toBe('响应 code 字段无效')

    const missingCode = await fetchCodeArtsOpsActivitiesDetailed(CA_CRED, fetchWith({ data: { items: [] } }))
    expect(missingCode.ok).toBe(false)
    if (!missingCode.ok) expect(missingCode.message).toBe('响应缺少 code 字段')

    const ok = await fetchCodeArtsOpsActivitiesDetailed(CA_CRED, fetchWith({ code: 0, data: { items: [] } }))
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.activities).toEqual([])
  })
})

/** 驱动真实 `registerChannelPackRpc` 注册的 HTTP POST 端点。 */
function createRpcDriver(overrides?: {
  accounts?: Array<Record<string, unknown>>
  credentials?: Record<string, { value: string }>
  codeartsAuth?: Record<string, unknown>
  fetchStub?: typeof fetch
}) {
  const routes: Array<{ path: string; fetch: (request: Request) => Promise<Response> }> = []
  const warns: string[] = []
  const credMap = overrides?.credentials ?? {}
  const ctx = {
    logger: { warn: (m: string) => warns.push(m), info: () => {}, error: () => {} },
    inject: (_deps: string[], cb: (c: unknown) => void) => cb(ctx),
    get: (name: string) => (name === 'connection' ? connection : undefined),
    credentials: {
      resolve: async (ref: unknown) => credMap[String(ref)] ?? credMap[typeof ref === 'object' && ref !== null ? String((ref as { name?: string }).name) : ''] ?? undefined,
    },
  } as Record<string, unknown>
  const connection = {
    fetch: {
      register: (r: { path: string; fetch: (request: Request) => Promise<Response> }) => routes.push(r),
    },
  }
  ;(ctx as { connection?: unknown }).connection = connection

  const accounts = overrides?.accounts ?? []
  const pool = {
    listAccounts: async () => accounts,
    getAvailableAccount: async () => null,
  }
  const codeartsAuth = overrides?.codeartsAuth ?? { refreshAccountCredential: async () => {} }
  const dummy = {} as never
  registerChannelPackRpc(
    ctx as never,
    pool as never,
    codeartsAuth as never,
    dummy, dummy, dummy, dummy, dummy, dummy, dummy, dummy, dummy, dummy, dummy, dummy,
  )

  const route = routes.find(r => r.path === CHANNEL_PACK_API_PATH)
  expect(route).toBeDefined()

  const call = async (method: string, payload: unknown): Promise<Record<string, unknown>> => {
    const prevFetch = globalThis.fetch
    if (overrides?.fetchStub) vi.stubGlobal('fetch', overrides.fetchStub)
    try {
      const res = await route!.fetch(new Request(`http://localhost${CHANNEL_PACK_API_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: 'req-b4a',
          method: 'channel-pack',
          payload: { method, payload },
        }),
      }))
      const json = await res.json() as { result: Record<string, unknown> }
      return json.result
    } finally {
      vi.stubGlobal('fetch', prevFetch)
    }
  }

  return { call, warns }
}

describe('RPC 层 CodeArts 统一 heal（codearts-credential-heal）与 claimOneAccount（codearts-claim-one-account）', () => {
  const expiredCa = JSON.stringify({
    access_key_id: 'AK', secret_access_key: 'SK', security_token: 'ST',
    refresh_token: 'rt-1', code_verifier: 'cv',
    dpop_private_key_jwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'd' },
    expires_at: new Date(Date.now() - 60_000).toISOString(),
  })
  const freshCa = JSON.stringify({ ...JSON.parse(expiredCa), expires_at: new Date(Date.now() + 3600_000).toISOString() })

  it('handleMethod 入口对 codearts 过期且可续期的启用账号先走 refreshAccountCredential，再进 method 分支', async () => {
    const refreshed: unknown[][] = []
    const driver = createRpcDriver({
      accounts: [
        { id: 'ca-1', provider: 'codearts', credentialRef: 'ca_ref_1', enabled: true },
        { id: 'ca-disabled', provider: 'codearts', credentialRef: 'ca_ref_2', enabled: false },
      ],
      credentials: { ca_ref_1: { value: expiredCa }, ca_ref_2: { value: expiredCa } },
      codeartsAuth: { refreshAccountCredential: async (...args: unknown[]) => { refreshed.push(args) } },
    })
    // 用未列出的方法名走到 switch default —— 零外网请求，但 heal 必须先执行
    const res = await driver.call('nonexistent.probe', { provider: 'codearts' })
    expect(res.ok).toBe(false)
    expect(refreshed).toHaveLength(1)
    expect(refreshed[0]?.[2]).toBe('ca-1')
    expect(refreshed[0]?.[0]).toBe('ca_ref_1')
  })

  it('非 codearts provider 不触发 heal；heal 内部抛错被 best-effort 吞掉并记录 warn', async () => {
    const refreshed: unknown[] = []
    const base = {
      accounts: [{ id: 'ca-1', provider: 'codearts', credentialRef: 'ca_ref_1', enabled: true }],
      credentials: { ca_ref_1: { value: expiredCa } },
    }
    const other = createRpcDriver({ ...base, codeartsAuth: { refreshAccountCredential: async () => { refreshed.push(1) } } })
    await other.call('nonexistent.probe', { provider: 'trae' })
    expect(refreshed).toHaveLength(0)

    const failing = createRpcDriver({
      ...base,
      codeartsAuth: { refreshAccountCredential: async () => { throw new Error('refresh boom') } },
    })
    const res = await failing.call('nonexistent.probe', { provider: 'codearts' })
    expect(res.ok).toBe(false)
    expect(failing.warns.some(w => w.includes('自动续期失败') || w.includes('对账失败'))).toBe(true)
  })

  it('credits.claimAll 带 accountId 只领指定账号，未知 accountId 返回 bad-request 而非空成功', async () => {
    const fetchCalls: string[] = []
    const stubFetch = (async (url: unknown) => {
      fetchCalls.push(String(url))
      // 500 令账户信息查询快速返回 failed（claimCodeArtsDailyCheckin 映射为 kind:'failed'），不发后续请求
      return new Response('{"error_code":"TEST.503","error_msg":"stub offline"}', { status: 503 })
    }) as unknown as typeof fetch

    const driver = createRpcDriver({
      accounts: [
        { id: 'ca-a', provider: 'codearts', credentialRef: 'ca_ref_a', enabled: true },
        { id: 'ca-b', provider: 'codearts', credentialRef: 'ca_ref_b', enabled: true },
      ],
      credentials: {
        ca_ref_a: { value: freshCa },
        ca_ref_b: { value: freshCa },
      },
      fetchStub: stubFetch,
    })

    const missing = await driver.call('credits.claimAll', { provider: 'codearts', accountId: 'does-not-exist' })
    expect(missing.ok).toBe(false)
    expect(String((missing.error as { message?: string }).message)).toContain('does-not-exist')
    expect(fetchCalls).toHaveLength(0)

    const single = await driver.call('credits.claimAll', { provider: 'codearts', accountId: 'ca-b' })
    expect(single.ok).toBe(true)
    const results = (single.value as { results: Array<{ accountId: string }> }).results
    expect(results.map(r => r.accountId)).toEqual(['ca-b'])
    expect(fetchCalls.length).toBeGreaterThan(0)
  })

  it('TRAE credits.status 复用真实 fetchTraeCheckinStatus 返回上游真值（trae-checkin-status-in-credits）', async () => {
    const fetchCalls: string[] = []
    const stubFetch = (async (url: unknown) => {
      fetchCalls.push(String(url))
      return new Response(JSON.stringify({
        code: 0, enable: true, checked_in: true, streak_days: 4, credits: 60, total_credits: 240,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch

    const driver = createRpcDriver({
      accounts: [{ id: 'trae-1', provider: 'trae', credentialRef: 'trae_ref_1', nickname: 'T1', enabled: true }],
      credentials: {
        trae_ref_1: { value: JSON.stringify({ access_token: 'trae-at', refresh_token: 'trae-rt', uid: 'uid-trae-1' }) },
      },
      fetchStub: stubFetch,
    })
    const res = await driver.call('credits.status', { provider: 'trae' })
    expect(res.ok).toBe(true)
    const list = (res.value as { accounts: Array<{ accountId: string; status: Record<string, unknown> | null }> }).accounts
    expect(list).toHaveLength(1)
    expect(list[0]?.accountId).toBe('trae-1')
    expect(list[0]?.status).not.toBeNull()
    expect(list[0]?.status?.['todayCheckedIn']).toBe(true)
    expect(list[0]?.status?.['streakDays']).toBe(4)
    expect(fetchCalls.length).toBeGreaterThan(0)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// 4. B4-02 lane 选择 + B4-16 store 消毒 + #281-A TTL
// ────────────────────────────────────────────────────────────────────────────

describe('B4-02 laneAllowedIds 黑名单极性与 10 个 adapter 调用点（直测 TS）', () => {
  const roster = [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }, { id: 'm4' }]

  it('宿主未发布该 lane 白名单时原样返回 disabled（含 undefined）', () => {
    globalThis.__xdpoolLaneSelection = {}
    const disabled = new Set(['m2'])
    expect(laneAllowedIds(disabled, 'buddy', roster)).toBe(disabled)
    expect(laneAllowedIds(undefined, 'buddy', roster)).toBeUndefined()
  })

  it('返回补集黑名单而非白名单（勾 m1/m3 禁掉 m2 与未勾的 m4）', () => {
    globalThis.__xdpoolLaneSelection = { buddy: ['m1', 'm3'] }
    const out = laneAllowedIds(new Set(['m2']), 'buddy', roster)
    expect(out).toEqual(new Set(['m2', 'm4']))
    expect(out?.has('m1')).toBe(false)
    expect(out?.has('m3')).toBe(false)
  })

  it('allow 为空数组表示全关（返回目录全部条目的黑名单）', () => {
    globalThis.__xdpoolLaneSelection = { buddy: [] }
    expect(laneAllowedIds(undefined, 'buddy', roster)).toEqual(new Set(['m1', 'm2', 'm3', 'm4']))
  })

  it('catalogue 支持 thunk，抛错/TDZ/空数组时回退 disabled', () => {
    globalThis.__xdpoolLaneSelection = { buddy: ['m1'] }
    const disabled = new Set(['m4'])
    expect(laneAllowedIds(disabled, 'buddy', () => { throw new ReferenceError('Cannot access source before initialization') })).toBe(disabled)
    expect(laneAllowedIds(disabled, 'buddy', () => undefined)).toBe(disabled)
    expect(laneAllowedIds(disabled, 'buddy', () => [])).toBe(disabled)
  })

  it('补集为空时返回原 disabled（保持 size===0 短路语义）', () => {
    globalThis.__xdpoolLaneSelection = { buddy: ['m1', 'm2'] }
    const disabled = new Set<string>()
    expect(laneAllowedIds(disabled, 'buddy', [{ id: 'm1' }, { id: 'm2' }])).toBe(disabled)
  })

  it('源码层：10 个 adapter 传 thunk（5 source + 5 all）、无裸两参、下一行不是 const source（无 TDZ）', () => {
    const tsFiles = readdirSync(srcDir).filter(f => f.endsWith('.ts'))
    let sourceCount = 0
    let allCount = 0
    let bare = 0
    let lateDecl = 0
    for (const f of tsFiles) {
      const text = readSrc(f)
      sourceCount += (text.match(/this\.product\.id, \(\) => source\)/g) ?? []).length
      allCount += (text.match(/this\.product\.id, \(\) => all\)/g) ?? []).length
      bare += (text.match(/laneAllowedIds\(this\.options\.accountPool\?\.disabledModelsFor\(this\.product\.id\), this\.product\.id\)/g) ?? []).length
      const lines = text.split('\n')
      lines.forEach((l, i) => {
        if (l.includes('laneAllowedIds(this.options') && /^\s+const source\s*=/u.test(lines[i + 1] ?? '')) lateDecl += 1
      })
    }
    expect(sourceCount).toBe(5)
    expect(allCount).toBe(5)
    expect(sourceCount + allCount).toBe(10)
    expect(bare).toBe(0)
    expect(lateDecl).toBe(0)
    expect(LANE_DISPLAY_NAME.buddy).toBeDefined()
    expect(LANE_DISPLAY_NAME.workbuddy).toBeDefined()
  })
})

describe('B4-16 ChannelPackState 扩展字段与 #307 账号去重消毒（直测 TS）', () => {
  it('contextBudgets 只保留正安全整数', () => {
    expect(sanitizeContextBudgets({ trae: { 'm1': 200000, bad: -1, zero: 0, frac: 1.5, str: '100' }, '': { x: 10 } })).toEqual({
      trae: { m1: 200000 },
    })
    expect(sanitizeContextBudgets(null)).toEqual({})
    expect(sanitizeContextBudgets([1])).toEqual({})
  })

  it('selectionTouched 只保留值为严格 true 的非空 provider', () => {
    expect(sanitizeSelectionTouched({ buddy: true, trae: false, codearts: 1, '': true })).toEqual({ buddy: true })
    expect(sanitizeSelectionTouched('nope')).toEqual({})
  })

  it('#307 按 credentialRef 去重且只保留具备 id/provider/credentialRef 的账号', () => {
    const rows = [
      { id: 'a-old', provider: 'buddy', credentialRef: 'ref1', createdAt: 1 },
      { id: 'a-new', provider: 'buddy', credentialRef: 'ref1', createdAt: 10 },
      { id: 'bad', provider: 'buddy' },
      null,
    ]
    const out = sanitizeAccounts(rows)
    expect(out).toHaveLength(1)
    expect(out[0]?.credentialRef).toBe('ref1')
  })
})

describe('#76 / #281-A remoteModelsStale TTL（直测 TS remoteModelsStale）', () => {
  function runTtl(configured: string | undefined) {
    let now = 0
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    if (configured === undefined) delete process.env.DSH_XDPOOL_CATALOG_TTL_MS
    else process.env.DSH_XDPOOL_CATALOG_TTL_MS = configured
    const setNow = (v: number) => { now = v }
    return { setNow, check: (owner: object) => remoteModelsStale(owner) }
  }

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['spaces', '   '],
    ['tabs/newlines', '\t\n'],
  ])('uses 600000ms default when DSH_XDPOOL_CATALOG_TTL_MS is %s', (_label, configured) => {
    const t = runTtl(configured)
    const rosterRef: unknown[] = []
    const owner = { remoteModels: rosterRef }
    expect(REMOTE_CATALOG_TTL_MS).toBe(600_000)
    expect(t.check(owner)).toBe(false)
    t.setNow(599_999)
    expect(t.check(owner)).toBe(false)
    t.setNow(600_000)
    expect(t.check(owner)).toBe(true)
    // 过期不清空缓存（last known good）
    expect(owner.remoteModels).toBe(rosterRef)
    t.setNow(1_199_999)
    expect(t.check(owner)).toBe(false)
    t.setNow(1_200_000)
    expect(t.check(owner)).toBe(true)
  })

  it('keeps an explicit zero as immediate expiry, including surrounding whitespace', () => {
    for (const configured of ['0', ' 0 ']) {
      const t = runTtl(configured)
      const owner = { remoteModels: [] }
      expect(t.check(owner)).toBe(false)
      expect(t.check(owner)).toBe(true)
    }
  })

  it('honors a positive override and falls back for invalid values', () => {
    const one = runTtl('1')
    const owner = { remoteModels: [] }
    expect(one.check(owner)).toBe(false)
    one.setNow(1)
    expect(one.check(owner)).toBe(true)

    for (const invalid of ['-1', 'not-a-number', 'Infinity']) {
      const t = runTtl(invalid)
      const fresh = { remoteModels: [] }
      expect(t.check(fresh)).toBe(false)
      t.setNow(599_999)
      expect(t.check(fresh)).toBe(false)
      t.setNow(600_000)
      expect(t.check(fresh)).toBe(true)
    }
  })

  it('returns true when remoteModels itself is undefined', () => {
    const t = runTtl(undefined)
    expect(t.check({})).toBe(true)
  })

  it('TS 源码层 9 个懒加载器都走 stale 检查且保留 4 处 fetch 后复检', () => {
    const tsFiles = readdirSync(srcDir).filter(f => f.endsWith('.ts'))
    let staleCalls = 0
    let postFetch = 0
    let stalePostFetch = 0
    for (const f of tsFiles) {
      const t = stripCommentLines(readSrc(f))
      staleCalls += (t.match(/!remoteModelsStale\(this\)/g) ?? []).length
      postFetch += (t.match(/if \(this\.remoteModels !== undefined\) return this\.remoteModels/g) ?? []).length
      stalePostFetch += (t.match(/!remoteModelsStale\(this\)\) return this\.remoteModels/g) ?? []).length
    }
    expect(staleCalls).toBe(9)
    expect(postFetch).toBe(4)
    expect(stalePostFetch).toBe(4)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// 5. B4-09 Raccoon #280 + 200109 + 884ff843（全部直测 TS）
// ────────────────────────────────────────────────────────────────────────────

type RacCred = Record<string, unknown>
const RAC_PRODUCT = {
  userAgent: 'Raccoon Work/1.0.35 (Windows)',
  clientPlatform: 'desktop-windows',
  clientVersion: 'v1.0.35',
}
const racProductArg = (p: RacCred) => p as never

function recordingRaccoonFetch(body: unknown = { code: 0, data: { available_points: 5 } }) {
  const seen: { url: string; method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }[] = []
  const impl = (async (url: unknown, init: RequestInit) => {
    seen.push({
      url: String(url),
      method: String(init.method),
      headers: init.headers as Record<string, string>,
      ...init.body === undefined ? {} : { body: String(init.body) },
      signal: init.signal as AbortSignal,
    })
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch
  return { seen, fetcher: impl }
}

const racRefreshed = (credential: RacCred, accessToken: string): RacCred => ({
  ...credential, access_token: accessToken, refresh_token: 'refresh-2', expires_at: '1893456000000',
})

describe('Raccoon #280 设备号派生、请求头与 requestJson（直测 TS 函数）', () => {
  const device = (credential: RacCred) => raccoonDeviceId(credential as never)
  const effective = (credential: RacCred) => raccoonEffectiveDeviceId(credential as never)

  it('32 位小写 hex、同账号恒定、不同账号不同', () => {
    expect(device({ user_id: 'u-1', access_token: 'tok' })).toMatch(/^[0-9a-f]{32}$/u)
    const a = device({ user_id: 'u-1', access_token: 'tok-a' })
    expect(a).toBe(device({ user_id: 'u-1', access_token: 'tok-a' }))
    expect(a).not.toBe(device({ user_id: 'u-2', access_token: 'tok-a' }))
  })

  it('user_id 空串/空白回退 phone；再缺回退 access_token；全空不发明设备号', () => {
    const phoneOnly = device({ phone: '13800000001', access_token: 'tok' })
    expect(device({ user_id: '', phone: '13800000001', access_token: 'tok' })).toBe(phoneOnly)
    expect(device({ user_id: '   ', phone: '13800000001', access_token: 'tok' })).toBe(phoneOnly)
    const tokenOnly = device({ access_token: 'tok' })
    expect(tokenOnly).toMatch(/^[0-9a-f]{32}$/u)
    expect(tokenOnly).not.toBe(device({ user_id: 'u-1', access_token: 'tok' }))
    expect(tokenOnly).not.toBe(phoneOnly)
    expect(device({ access_token: '' })).toBeUndefined()
    expect(device({})).toBeUndefined()
    expect(device(undefined as unknown as RacCred)).toBeUndefined()
  })

  it('nickname 不参与派生（且 TS 源码种子函数不含 nickname）', () => {
    expect(device({ nickname: 'RaccoonAva', access_token: '' })).toBeUndefined()
    const a = device({ nickname: 'RaccoonAva', access_token: 'tok-a' })
    const b = device({ nickname: 'RaccoonAva', access_token: 'tok-b' })
    expect(a).not.toBe(b)
    const racSrc = readSrc('raccoon.ts')
    const s = racSrc.indexOf('export function raccoonStableAccountSeed')
    const e = racSrc.indexOf('export function raccoonDeviceId', s)
    expect(s).toBeGreaterThan(-1)
    expect(e).toBeGreaterThan(s)
    expect(racSrc.slice(s, e)).not.toContain('nickname')
    expect(raccoonStableAccountSeed({ user_id: 'u-1' } as never)).toBe('u-1')
  })

  it('有稳定 id 时续期设备号不变；裸 token 续期设备号变（已知限制）', () => {
    const before = { user_id: 'u-1', phone: '13800000001', access_token: 'tok-old', refresh_token: 'refresh-1' }
    expect(device(racRefreshed(before, 'tok-new'))).toBe(device(before))
    const phoneOnly = { phone: '13800000001', access_token: 'tok-old', refresh_token: 'refresh-1' }
    expect(device(racRefreshed(phoneOnly, 'tok-new'))).toBe(device(phoneOnly))
    const bare = { access_token: 'tok-old', refresh_token: 'refresh-1' }
    expect(device(racRefreshed(bare, 'tok-new'))).not.toBe(device(bare))
  })

  it('显式 device_id 非空白优先，空/空白/非字符串回退派生', () => {
    expect(effective({ device_id: 'configured-device', user_id: 'u-1', access_token: 'tok' })).toBe('configured-device')
    const derived = raccoonDeviceId({ user_id: 'u-1', access_token: 'tok' })
    expect(effective({ device_id: '', user_id: 'u-1', access_token: 'tok' })).toBe(derived)
    expect(effective({ device_id: '   ', user_id: 'u-1', access_token: 'tok' })).toBe(derived)
    expect(effective({ device_id: 12345, user_id: 'u-1', access_token: 'tok' })).toBe(derived)
  })

  it('raccoonHeaders 9 基础头、个人 X-Org-Code 空串、SSE Accept、自定义 product、缺字段回退 UA 不发平台/版本、无设备号不发头', () => {
    const cred = { user_id: 'u-1', access_token: 'tok', office_identity: 'org-1' }
    const headers = raccoonHeaders(cred as never, racProductArg(RAC_PRODUCT))
    expect(headers['User-Agent']).toBe(RAC_PRODUCT.userAgent)
    expect(headers['X-Client-Platform']).toBe(RAC_PRODUCT.clientPlatform)
    expect(headers['X-Client-Version']).toBe(RAC_PRODUCT.clientVersion)
    expect(headers['X-Client-Device-ID']).toBe(raccoonDeviceId(cred as never))
    expect(headers['Authorization']).toBe('Bearer tok')
    expect(headers['X-Org-Code']).toBe('org-1')
    expect(headers['X-Raccoon-Language']).toBe('zh')
    expect(headers['Accept']).toBe('application/json')
    expect(headers['Content-Type']).toBe('application/json')

    expect(raccoonHeaders({ access_token: 'tok' } as never, racProductArg(RAC_PRODUCT))['X-Org-Code']).toBe('')
    expect(raccoonHeaders(cred as never, racProductArg(RAC_PRODUCT), { accept: 'text/event-stream' })['Accept']).toBe('text/event-stream')

    const custom = raccoonHeaders(cred as never, racProductArg({
      userAgent: 'Raccoon Work/9.9.9 (macOS)', clientPlatform: 'desktop-macos', clientVersion: 'v9.9.9',
    }))
    expect(custom['User-Agent']).toBe('Raccoon Work/9.9.9 (macOS)')
    expect(custom['X-Client-Platform']).toBe('desktop-macos')
    expect(custom['X-Client-Version']).toBe('v9.9.9')

    const partial = raccoonHeaders(cred as never, racProductArg({}))
    expect(partial['User-Agent']).toBe(RACCOON.userAgent)
    expect(partial).not.toHaveProperty('X-Client-Platform')
    expect(partial).not.toHaveProperty('X-Client-Version')
    for (const value of Object.values(partial)) expect(typeof value).toBe('string')

    const noDevice = raccoonHeaders({ access_token: '' } as never, racProductArg(RAC_PRODUCT))
    expect(noDevice).not.toHaveProperty('X-Client-Device-ID')
    expect(noDevice['User-Agent']).toBe(RAC_PRODUCT.userAgent)
  })

  it('requestJson：GET 全套头与 4 键信封、POST body 透传、A/B 设备隔离与续期稳定、网络错误归 ok:false', async () => {
    const { seen, fetcher } = recordingRaccoonFetch()
    const credential = { user_id: 'u-1', access_token: 'tok' }
    const envelope = await raccoonRequestJson('https://example.test/points/balance', credential as never, racProductArg(RAC_PRODUCT), { method: 'GET' }, fetcher)
    expect(envelope).toEqual({ ok: true, code: 0, message: '', data: { available_points: 5 } })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe('https://example.test/points/balance')
    expect(seen[0]!.method).toBe('GET')
    expect(seen[0]!.body).toBeUndefined()
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal)
    expect(seen[0]!.headers['User-Agent']).toBe(RAC_PRODUCT.userAgent)
    expect(seen[0]!.headers['X-Client-Platform']).toBe(RAC_PRODUCT.clientPlatform)
    expect(seen[0]!.headers['X-Client-Version']).toBe(RAC_PRODUCT.clientVersion)
    expect(seen[0]!.headers['Authorization']).toBe('Bearer tok')
    expect(seen[0]!.headers['X-Client-Device-ID']).toBe(raccoonDeviceId(credential as never))

    const postRec = recordingRaccoonFetch({ code: 0, data: { granted: true } })
    await raccoonRequestJson('https://example.test/grant', credential as never, racProductArg(RAC_PRODUCT), { method: 'POST', body: '{}' }, postRec.fetcher)
    expect(postRec.seen[0]!.method).toBe('POST')
    expect(postRec.seen[0]!.body).toBe('{}')

    const multi = recordingRaccoonFetch()
    const accountA = { user_id: 'u-1', access_token: 'tok-a' }
    const accountB = { user_id: 'u-2', access_token: 'tok-b' }
    await raccoonRequestJson('https://example.test/balance', accountA as never, racProductArg(RAC_PRODUCT), { method: 'GET' }, multi.fetcher)
    await raccoonRequestJson('https://example.test/balance', accountB as never, racProductArg(RAC_PRODUCT), { method: 'GET' }, multi.fetcher)
    await raccoonRequestJson('https://example.test/balance', racRefreshed(accountA, 'tok-a2') as never, racProductArg(RAC_PRODUCT), { method: 'GET' }, multi.fetcher)
    const [a, b, a2] = multi.seen.map(c => c.headers)
    expect(a!['X-Client-Device-ID']).not.toBe(b!['X-Client-Device-ID'])
    expect(a2!['X-Client-Device-ID']).toBe(a!['X-Client-Device-ID'])
    expect(a!['Authorization']).toBe('Bearer tok-a')
    expect(a2!['Authorization']).toBe('Bearer tok-a2')

    const failing = (async () => { throw new Error('fetch failed') }) as unknown as typeof fetch
    const failEnv = await raccoonRequestJson('https://example.test/balance', { access_token: 'tok' } as never, racProductArg(RAC_PRODUCT), { method: 'GET' }, failing)
    expect(failEnv.ok).toBe(false)
    expect(failEnv.code).toBe(-1)
    expect(failEnv.message).toBe('fetch failed')
  })
})

describe('Raccoon TS 接线结构守卫（替代原 bundle 切片断言，语义不减）', () => {
  it('对话/chat、积分 requestJson、user_info、catalog、IAM confirm 五处全部走 raccoonHeaders（非注释计数 6 = 1 定义 + 5 调用）', () => {
    let count = 0
    for (const f of readdirSync(srcDir).filter(f => f.startsWith('raccoon') && f.endsWith('.ts'))) {
      count += (stripCommentLines(readSrc(f)).match(/raccoonHeaders\(/g) ?? []).length
      expect(readSrc(f)).not.toContain('chatDeviceId')
    }
    expect(count).toBe(6)
    expect(readSrc('raccoon-auth.ts')).toContain('raccoonHeaders(')
    expect(readSrc('raccoon-oauth.ts')).toContain('raccoonHeaders(')
    expect(readSrc('raccoon-credits.ts')).toContain('raccoonHeaders(')
    expect(readSrc('raccoon-iam-confirm.ts')).toContain('raccoonHeaders(')
  })

  it('RaccoonAdapter 每次 send 重建头、刷新后先替换 credential 再 send、无 600ms 节流', () => {
    const adapterSrc = readSrc('raccoon-adapter.ts')
    expect(adapterSrc).toMatch(/raccoonHeaders\(credential(?:\s+as\s+\w+)?,\s*this\.product,\s*\{\s*accept:\s*'text\/event-stream'\s*\}\)/u)

    const reassigned = adapterSrc.indexOf('credential = refreshed')
    const resent = adapterSrc.indexOf('response = await send()', reassigned)
    expect(reassigned).toBeGreaterThan(-1)
    expect(resent).toBeGreaterThan(reassigned)

    const sendStart = adapterSrc.indexOf('const send = async')
    const sendEnd = adapterSrc.indexOf('let response = await send()', sendStart)
    expect(sendStart).toBeGreaterThan(-1)
    expect(sendEnd).toBeGreaterThan(sendStart)
    const sendSlice = adapterSrc.slice(sendStart, sendEnd)
    expect(sendSlice).toContain('raccoonHeaders(credential')
    expect(sendSlice).not.toContain('setTimeout')

    const creditsSrc = readSrc('raccoon-credits.ts')
    const rjStart = creditsSrc.indexOf('export async function requestJson(')
    const rjEnd = creditsSrc.indexOf('function makePackage(', rjStart)
    const rjSlice = creditsSrc.slice(rjStart, rjEnd)
    expect(rjSlice).not.toContain('setTimeout')
    expect(rjSlice).not.toContain('await new Promise')

    for (const gone of ['raccoonAccountPacing', 'raccoonLastRequestAt', 'RACCOON_MIN_REQUEST_INTERVAL_MS', 'resolveRaccoonMinIntervalMs', 'DSH_RACCOON_MIN_REQUEST_INTERVAL_MS']) {
      for (const f of readdirSync(srcDir).filter(f => f.startsWith('raccoon') && f.endsWith('.ts'))) {
        expect(stripCommentLines(readSrc(f)), `${f}:${gone}`).not.toContain(gone)
      }
    }
    // 移除理由与迁移 tag 留在源码里
    expect(readSrc('raccoon.ts')).toContain('raccoon-no-throttle-280')
    expect(readSrc('raccoon.ts')).toContain('600ms')
  })

  it('续期保留身份字段、raccoon.ts 直接 import createHash、产品常量含三元组', () => {
    const oa = readSrc('raccoon-oauth.ts')
    const s = oa.indexOf('export async function refreshRaccoonCredential')
    const e = oa.indexOf('export async function fetchRaccoonUserInfo', s)
    const slice = oa.slice(s, e)
    expect(s).toBeGreaterThan(-1)
    expect(e).toBeGreaterThan(s)
    expect(slice).toContain('...credential,')
    expect(slice).toContain('access_token: accessToken')
    expect(slice).toContain('refresh_token: nextRefresh')

    expect(readSrc('raccoon.ts')).toMatch(/import\s*\{[^}]*\bcreateHash\s+as\s+createHashRaccoon\b[^}]*\}\s*from\s*'node:crypto'/u)
    expect(readSrc('raccoon.ts')).toMatch(/createHashRaccoon\(['"]sha256['"]\)\.update\(/u)
    expect(RACCOON.userAgent).toMatch(/^Raccoon Work\//u)
    expect(RACCOON.clientPlatform).toMatch(/^desktop-[a-z]+$/u)
    expect(RACCOON.clientVersion).toMatch(/^v\d+\.\d+\.\d+$/u)
  })
})

describe('Raccoon 200109 账号受限止损（ofm@6786b235 上游 pack 契约 clean-room）与 884ff843 积分严格信封', () => {
  it('isRaccoonAccountRestricted 精确契约：正向嵌套/内嵌 JSON/[200109] 全中，反向 2001090/正文 choices/相近码/循环引用不误报', () => {
    const payload = { code: 200109, message: 'risk control' }
    for (const v of [payload, { code: '200109' }, { error: { data: payload } }, { code: 401, message: JSON.stringify(payload) }, '{"msg":"[200109] risk"}', 'vendor [200109] refusal']) {
      expect(isRaccoonAccountRestricted(v)).toBe(true)
    }
    for (const v of [{ code: 401 }, { code: 429 }, { code: 2001090 }, { code: '2001090' }, { message: 'reference 200109' }, { choices: [{ delta: { content: JSON.stringify(payload) } }] }, '', '{\"code\":\"130109\"}']) {
      expect(isRaccoonAccountRestricted(v)).toBe(false)
    }
    const cyclic: Record<string, unknown> = {}
    cyclic.error = cyclic
    expect(isRaccoonAccountRestricted(cyclic)).toBe(false)
    expect(RACCOON_ACCOUNT_RESTRICTED_MESSAGE).toMatch(/账号暂时受限.*等待/u)
  })

  const futureIso = new Date(Date.now() + 3600_000).toISOString()
  const credA = { user_id: 'u-a', access_token: 'tok-a', refresh_token: 'rt-a', expires_at: futureIso }
  const restrictedPayload = { code: 200109, message: '检测到异常调用或非官方客户端访问' }
  const sseBody = (frames: unknown[]) => frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n'
  const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const sseRes = (frames: unknown[]) => new Response(sseBody(frames), { status: 200, headers: { 'content-type': 'text/event-stream' } })

  const failures: Array<[string, () => Response]> = [
    ['HTTP 200 JSON', () => jsonRes(restrictedPayload, 200)],
    ['HTTP 401', () => jsonRes(restrictedPayload, 401)],
    ['HTTP 403 nested', () => jsonRes({ error: { data: { code: '200109' } } }, 403)],
    ['HTTP 429 nested', () => jsonRes({ error: { code: '200109' } }, 429)],
    ['SSE error', () => sseRes([{ error: restrictedPayload }])],
    ['SSE top-level', () => sseRes([restrictedPayload])],
    ['SSE nested', () => sseRes([{ error: { message: JSON.stringify({ error: { code: '200109' } }) } }])],
    ['SSE partial', () => sseRes([{ choices: [{ delta: { content: 'partial' } }] }, { error: restrictedPayload }])],
  ]

  async function drainRaccoon(adapter: RaccoonAdapter): Promise<string> {
    const text: string[] = []
    for await (const chunk of adapter.stream({
      model: 'glm-5.3',
      messages: [{ role: 'user', content: 'hi' }],
    } as unknown as GenerateOptions)) {
      const c = chunk as { type?: string; text?: string }
      if (c.type === 'text-delta' && typeof c.text === 'string') text.push(c.text)
    }
    return text.join('')
  }

  for (const [label, makeRes] of failures) {
    it(`上游 pack 契约 · ${label}：立即抛 ACCOUNT_RESTRICTED，1 次请求、不换号、不刷新 token、不写冷却、无编造 retryAfterMs`, async () => {
      const sent: string[] = []
      const selected: unknown[] = []
      const marked: unknown[] = []
      let refreshCalls = 0
      const credB = { ...credA, access_token: 'tok-b' }
      const pool = {
        getAvailableAccount: async (...args: unknown[]) => { selected.push(args); return { entry: { id: 'b' }, credential: credB } },
        findAccountIdByCredential: async () => 'a',
        updateModelRateLimit: async (...args: unknown[]) => { marked.push(args) },
      }
      const adapter = new RaccoonAdapter({
        credentialRef: 'RAC_FIXTURE',
        resolveCredential: async () => credA,
        refresh: async () => { refreshCalls += 1 },
        accountPool: pool,
        fetchImpl: (async (url: unknown) => { sent.push(String(url)); return makeRes() }) as unknown as typeof fetch,
      } as never)

      let err: LlmError | undefined
      try { await drainRaccoon(adapter) } catch (e) { err = e as LlmError }
      expect(err?.code).toBe('ACCOUNT_RESTRICTED')
      expect(err?.message).toMatch(/账号暂时受限.*等待/u)
      expect(err?.failure?.providerRetryAfterMs).toBeUndefined()
      expect(sent).toHaveLength(1)
      expect(selected).toEqual([])
      expect(marked).toEqual([])
      expect(refreshCalls).toBe(0)
    })
  }

  it('普通 401/403（无 200109）仍照旧 refresh 一次并重试成功；普通 429 返回 RATE_LIMIT 不刷新 token', async () => {
    for (const status of [401, 403]) {
      let sent = 0, refreshCalls = 0
      const adapter = new RaccoonAdapter({
        credentialRef: 'RAC_FIXTURE',
        resolveCredential: async () => credA,
        refresh: async () => { refreshCalls += 1 },
        fetchImpl: (async () => {
          sent += 1
          return sent === 1 ? jsonRes({ code: status, message: 'ordinary failure' }, status) : sseRes([{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }])
        }) as unknown as typeof fetch,
      } as never)
      expect(await drainRaccoon(adapter)).toBe('ok')
      expect(sent).toBe(2)
      expect(refreshCalls).toBe(1)
    }
    let sent429 = 0, refresh429 = 0
    const a429 = new RaccoonAdapter({
      credentialRef: 'RAC_FIXTURE',
      resolveCredential: async () => credA,
      refresh: async () => { refresh429 += 1 },
      fetchImpl: (async () => { sent429 += 1; return jsonRes({ code: 429, message: 'ordinary failure' }, 429) }) as unknown as typeof fetch,
    } as never)
    await expect(drainRaccoon(a429)).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    expect(sent429).toBe(1)
    expect(refresh429).toBe(0)
  })

  it('默认 consumeOpenAiSse 不传 throwIfError 时行为不变（SSE error 仍抛 SERVER）', async () => {
    const collect = async () => {
      const out: unknown[] = []
      for await (const c of consumeOpenAiSse(sseRes([{ error: restrictedPayload }]), {}, { label: 'ordinary', firstTokenTimeoutMs: 1000, chunkTimeoutMs: 1000 })) out.push(c)
      return out
    }
    await expect(collect()).rejects.toMatchObject({ code: 'SERVER' })
  })

  it('refreshRaccoonCredential 端点返回 200109（HTTP 200 或 401）直接抛 ACCOUNT_RESTRICTED，不当作登录失效重试', async () => {
    for (const status of [200, 401]) {
      let sent = 0
      await expect(refreshRaccoonCredential(
        RACCOON,
        credA as never,
        (async () => { sent += 1; return jsonRes(restrictedPayload, status) }) as unknown as typeof fetch,
      )).rejects.toMatchObject({ code: 'ACCOUNT_RESTRICTED' })
      expect(sent).toBe(1)
    }
  })
  it('884ff843：非 2xx / 非明确成功业务码 / 缺 available_points 一律返回 null，正常 2xx 返回真实余额', async () => {
    const fetchWith = (status: number, body: unknown) => (async () => new Response(
      JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } },
    )) as unknown as typeof fetch

    const okBal = await fetchRaccoonCreditBalance(RACCOON, credA as never, fetchWith(200, { code: 0, data: { available_points: 42, daily_points: 7 } }))
    expect(okBal).not.toBeNull()
    expect(okBal?.total).toBe(42)
    expect(okBal?.expiredTotal).toBe(0)

    // HTTP 503 即便 body 声称 code:0 & available_points:50 也绝不可当余额
    expect(await fetchRaccoonCreditBalance(RACCOON, credA as never, fetchWith(503, { code: 0, data: { available_points: 50 } }))).toBeNull()
    // 字符串业务码 "200109"（HTTP 200）explicitCodeOk=false → null（不误显 0）
    expect(await fetchRaccoonCreditBalance(RACCOON, credA as never, fetchWith(200, { code: '200109', message: '受限', data: { available_points: 0 } }))).toBeNull()
    // 数字业务码 200109 → ok:false → null
    expect(await fetchRaccoonCreditBalance(RACCOON, credA as never, fetchWith(200, { code: 200109, message: '受限', data: { available_points: 0 } }))).toBeNull()
    // 缺 available_points → 不编造 0
    expect(await fetchRaccoonCreditBalance(RACCOON, credA as never, fetchWith(200, { code: 0, data: {} }))).toBeNull()
    expect(await fetchRaccoonCreditBalance(RACCOON, credA as never, fetchWith(200, { code: 0, data: { available_points: 'n/a' } }))).toBeNull()
  })
})

// ────────────────────────────────────────────────────────────────────────────
// 6. B4-10 Qoder #271 与 TRAE #271（全部原断言直测 TS）
// ────────────────────────────────────────────────────────────────────────────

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

function makeTraePool(ids: string[], options: { ignoreExclusions?: boolean } = {}) {
  const calls: Array<Set<string>> = []
  const rateLimited: Array<{ accountId: string; modelId: string; resetAtMs: number }> = []
  const pool = {
    calls,
    rateLimited,
    async getAvailableAccount(provider: string, modelId: string, tried?: Set<string>) {
      calls.push(new Set(tried ?? []))
      const id = options.ignoreExclusions === true
        ? ids[0]
        : ids.find(candidate => !(tried ?? new Set()).has(candidate))
      if (id === undefined) return null
      return { entry: { id, provider, modelId }, credential: { access_token: `token-${id}`, uid: id } }
    },
    async updateModelRateLimit(accountId: string, modelId: string, resetAtMs: number) {
      rateLimited.push({ accountId, modelId, resetAtMs })
    },
    listAccountsByProvider(provider: string) {
      return ids.map(id => ({ id, provider, enabled: true }))
    },
  }
  return pool
}

function makeTraeAdapterWithPool(pool: ReturnType<typeof makeTraePool>) {
  return new TraeAdapter({
    credentialRef: 'TRAE_ACCESS_TOKEN',
    resolveCredential: async () => undefined,
    refresh: async () => {},
    accountPool: pool,
  } as never)
}

async function callRotate(
  adapter: TraeAdapter,
  options: { model: string },
  tried: Set<string>,
  currentAccountId: string,
  markRateLimit: boolean,
) {
  const internal = adapter as unknown as {
    rotateTraeAccount: (
      options: { model: string },
      tried: Set<string>,
      currentAccountId: string,
      markRateLimit: boolean,
    ) => Promise<{ credential: Record<string, string>; accountId: string } | undefined>
  }
  return internal.rotateTraeAccount(options, tried, currentAccountId, markRateLimit)
}

describe('TRAE #271 换号穷尽池内账号、预算与诊断（直测真实 TraeAdapter.rotateTraeAccount）', () => {
  it('池里 9 个可用账号能一路试到第 9 个', async () => {
    const ids = Array.from({ length: 9 }, (_, i) => `trae-${i + 1}`)
    const pool = makeTraePool(ids)
    const adapter = makeTraeAdapterWithPool(pool)
    const tried = new Set<string>(['trae-1'])
    const visited = ['trae-1']
    for (;;) {
      const next = await callRotate(adapter, { model: 'deepseek-v4.1-flash' }, tried, visited[visited.length - 1]!, true)
      if (next === undefined) break
      visited.push(next.accountId)
      expect(next.credential.access_token, next.accountId).toBe(`token-${next.accountId}`)
    }
    expect(visited).toEqual(ids)
    expect(tried.size).toBe(9)
  })

  it('换号把当前与下一个账号写进 tried 并记限流冷却；markRateLimit=false 不记冷却', async () => {
    const pool = makeTraePool(['trae-a', 'trae-b', 'trae-c'])
    const adapter = makeTraeAdapterWithPool(pool)
    const tried = new Set<string>(['trae-a'])
    const next = await callRotate(adapter, { model: 'glm-5.4' }, tried, 'trae-a', true)
    expect(next?.accountId).toBe('trae-b')
    expect(tried.has('trae-a')).toBe(true)
    expect(tried.has('trae-b')).toBe(true)
    expect(pool.rateLimited).toHaveLength(1)
    expect(pool.rateLimited[0]?.accountId).toBe('trae-a')
    expect(pool.rateLimited[0]?.modelId).toBe('glm-5.4')
    expect(pool.rateLimited[0]?.resetAtMs).toBeGreaterThan(Date.now())

    const pool2 = makeTraePool(['trae-a', 'trae-b'])
    await callRotate(makeTraeAdapterWithPool(pool2), { model: 'glm-5.4' }, new Set(['trae-a']), 'trae-a', false)
    expect(pool2.rateLimited).toHaveLength(0)
  })

  it('池返回重复候选立即停下只问一次；池无新账号返回 undefined', async () => {
    const pool = makeTraePool(['trae-a', 'trae-b'], { ignoreExclusions: true })
    const next = await callRotate(makeTraeAdapterWithPool(pool), { model: 'glm-5.4' }, new Set(['trae-a']), 'trae-a', false)
    expect(next).toBeUndefined()
    expect(pool.calls).toHaveLength(1)

    const pool1 = makeTraePool(['trae-a'])
    expect(await callRotate(makeTraeAdapterWithPool(pool1), { model: 'x' }, new Set(['trae-a']), 'trae-a', false)).toBeUndefined()
  })

  it('换号预算 env 解析（未设/0/abc → 无上限，5 → 5）', () => {
    delete process.env.DSH_TRAE_MAX_ROTATE
    expect(traeRotateLimit()).toBeUndefined()
    process.env.DSH_TRAE_MAX_ROTATE = '5'
    expect(traeRotateLimit()).toBe(5)
    process.env.DSH_TRAE_MAX_ROTATE = '0'
    expect(traeRotateLimit()).toBeUndefined()
    process.env.DSH_TRAE_MAX_ROTATE = 'abc'
    expect(traeRotateLimit()).toBeUndefined()
  })

  it('可换号错误判定与分类（1005/4008/4011 认，1001/2000/500 不认）', () => {
    for (const code of [4008, 1005, 4011]) expect(isRotatableStreamError(code)).toBe(true)
    for (const code of [1001, 2000, 500]) expect(isRotatableStreamError(code)).toBe(false)
    for (const kind of ['quota-exceeded', 'hard-plan', 'soft-rate', 'not-found', 'client', 'server']) {
      expect(shouldRotateTraeAccount(kind as never), kind).toBe(true)
    }
    expect(shouldRotateTraeAccount('none' as never)).toBe(false)
    expect(classifyTraeError(200, '{"code":4008,"message":"Your requests have exceeded the quota."}')).toBe('quota-exceeded')
    expect(classifyTraeError(200, '{"code":1005,"message":"plan limit"}')).toBe('hard-plan')
    expect(classifyTraeError(200, '{"code":4011}')).toBe('soft-rate')
    expect(classifyTraeError(401, '{}')).toBe('session-dead')
  })

  it('换号失败诊断列出每个账号原因、空失败体留 HTTP_502、空记录不追加', () => {
    const notes = [
      traeRotateFailureNote('trae-1', 200, '{"code":4008,"message":"quota exceeded"}'),
      traeRotateFailureNote('trae-2', 200, '{"code":1005,"message":"plan limit"}'),
      traeStreamFailureNote('trae-3', new Error('trae: quota (code=4011)')),
    ]
    const suffix = traeRotateFailureSuffix(notes)
    expect(suffix).toContain('已尝试 3 个账号')
    expect(suffix).toContain('trae-1')
    expect(suffix).toContain('code=4008')
    expect(suffix).toContain('trae-2')
    expect(suffix).toContain('code=1005')
    expect(suffix).toContain('trae-3')
    expect(suffix).toContain('code=4011')
    expect(traeRotateFailureSuffix([])).toBe('')
    const note = traeRotateFailureNote('trae-9', 502, '')
    expect(note).toContain('trae-9')
    expect(note).toContain('HTTP_502')
  })

  it('TS 源结构：HTTP 与 SSE 共用 rotateTraeAccount、单一 consumeSse 消费点、取消不换号、固定次数常量不存在', () => {
    const full = readSrc('trae-adapter.ts')
    expect(full).not.toContain('TRAE_MAX_ROTATE - 1')
    const classStart = full.indexOf('export class TraeAdapter')
    const classEnd = full.indexOf('export function registerTraeLlm', classStart)
    const adapter = full.slice(classStart, classEnd)
    expect(classStart).toBeGreaterThan(-1)
    expect((adapter.match(/this\.rotateTraeAccount\(/gu) ?? []).length).toBeGreaterThanOrEqual(2)

    const ssePos = adapter.indexOf('code === TRAE_ROTATABLE_STREAM_ERROR')
    expect(ssePos).toBeGreaterThan(-1)
    expect(adapter.slice(ssePos)).toContain('this.rotateTraeAccount(')

    const loop = adapter.slice(adapter.indexOf('const triedAccounts = '), adapter.indexOf('async rotateTraeAccount('))
    expect((loop.match(/yield\* this\.consumeSse\(/gu) ?? []).length).toBe(1)
    expect(loop).toContain('if (options.signal?.aborted) throw error')
    const afterSend = loop.slice(loop.search(/response\s*=\s*await\s+this\.send\(/u))
    expect(afterSend).toContain('continue')

    const httpBranch = loop.slice(loop.indexOf('if (!response.ok) {'), loop.indexOf('yield* this.consumeSse('))
    expect(httpBranch).toContain('continue')
  })
})

describe('TRAE SSE 正文与换号边界（直测真实 TraeAdapter.consumeSse）', () => {
  const quota = 'event:error\ndata:{"code":4008,"message":"quota exceeded"}\n\n'
  const output = (text: string) => 'event:output\ndata:' + JSON.stringify({ response: text }) + '\n\n'

  async function collectSse(sseText: string) {
    const adapter = new TraeAdapter({
      credentialRef: 'TRAE_ACCESS_TOKEN',
      resolveCredential: async () => undefined,
      refresh: async () => {},
    } as never)
    const internal = adapter as unknown as {
      consumeSse: (response: Response, options: GenerateOptions) => AsyncIterable<Record<string, unknown>>
    }
    const response = new Response(sseText, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const chunks: Array<Record<string, unknown>> = []
    let caught: unknown
    try {
      for await (const chunk of internal.consumeSse(response, { model: 'deepseek-v4.1-flash', messages: [] } as unknown as GenerateOptions)) {
        chunks.push(chunk)
      }
    } catch (err) {
      caught = err
    }
    return { chunks, caught }
  }

  it('已送出「你」「好」后再遇 4008：不换号（不抛 TRAE_ROTATABLE_STREAM_ERROR），直接抛 QUOTA_EXCEEDED', async () => {
    const { chunks, caught } = await collectSse(output('你') + output('好') + quota)
    expect(chunks[0]).toMatchObject({ type: 'block-start', blockType: 'text' })
    expect(chunks[1]).toMatchObject({ type: 'text-delta', text: '你' })
    expect(chunks[2]).toMatchObject({ type: 'text-delta', text: '好' })
    expect(caught).toBeInstanceOf(LlmError)
    expect((caught as LlmError).code).toBe('QUOTA_EXCEEDED')
    expect((caught as LlmError).code).not.toBe(TRAE_ROTATABLE_STREAM_ERROR)
  })

  it('尚未产出任何正文遇 4008：抛真实 TRAE_ROTATABLE_STREAM_ERROR 哨兵供外层换号', async () => {
    const { chunks, caught } = await collectSse(output('') + quota)
    expect(caught).toBeInstanceOf(LlmError)
    expect((caught as LlmError).code).toBe(TRAE_ROTATABLE_STREAM_ERROR)
    expect(chunks.filter(c => c['type'] === 'text-delta')).toHaveLength(0)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// 7. ZCode cf0d658f：上游 405 矩阵 7 行直测 TS 分类器与文案函数
// ────────────────────────────────────────────────────────────────────────────

describe('ZCode cf0d658f：HTTP 405 非官方客户端拒绝的精确文案与分类码（上游 7 项矩阵）', () => {
  const U = 'Unsupported client. Please use the official ZCode client.'
  const clientHint = /405.*3012.*(?:官方 ZCode 客户端|official ZCode client)/u

  const rows: Array<{ status: number; body: unknown; code: string; message: RegExp }> = [
    { status: 405, body: { code: 3012, msg: U, logid: 'fixture-private' }, code: 'PERMISSION', message: clientHint },
    { status: 405, body: { code: '3012', msg: U }, code: 'PERMISSION', message: clientHint },
    { status: 405, body: { code: 3012, msg: 'unusual activity' }, code: 'PERMISSION', message: /unusual activity/u },
    { status: 405, body: { code: 3012, msg: 'unknown reason', logid: U }, code: 'PERMISSION', message: /unknown reason/u },
    { status: 405, body: { code: 13012, msg: U }, code: 'SERVER', message: /Unsupported client\./u },
    { status: 503, body: { code: 3012, msg: U }, code: 'PERMISSION', message: /Unsupported client\./u },
    { status: 405, body: 'upstream unavailable', code: 'SERVER', message: /upstream unavailable/u },
  ]

  for (const [i, row] of rows.entries()) {
    it(`row ${i + 1}: HTTP ${row.status} → code=${row.code} 且文案匹配 ${String(row.message)}`, () => {
      const raw = typeof row.body === 'string' ? row.body : JSON.stringify(row.body)
      const message = describeZcodeUpstreamError(row.status, raw)
      const code = httpErrorCodeForZcode(row.status, raw)
      expect(message).toMatch(row.message)
      expect(code).toBe(row.code)
      if (row.message === clientHint) {
        expect(message).not.toMatch(/unusual activity|风控|logid|fixture-private|[{}]/iu)
      } else {
        expect(message).not.toMatch(clientHint)
      }
    })
  }
})
