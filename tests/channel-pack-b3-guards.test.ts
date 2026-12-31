import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { buildPack, parseArgs, smokeImportArtifact } from '../scripts/build-channel-pack.mjs'
import {
  deriveRotatingMachineId,
  generateDeviceId,
  generateMachineId,
  parseTraeSSELine,
  traeCheckinDeviceId,
  traeModalityOverride,
} from '../vendor/channel-pack/src/trae.ts'
import {
  TRAE_LIKELY_CONTEXT_LIMIT_TOKENS,
  TRAE_TRACE_HEADER_KEYS,
  estimateTraeMessageTokens,
  isTraeContextSizeRejection,
  tokensOfText,
  traeTraceHeadersSummary,
} from '../vendor/channel-pack/src/trae-errors.ts'
import {
  TRAE_ROTATABLE_STREAM_ERROR,
  TraeAdapter,
  serializeTraeMessages,
} from '../vendor/channel-pack/src/trae-adapter.ts'
import { traeAgentV3Error } from '../vendor/channel-pack/src/trae-agent-v3.ts'
import { TRAE_AGENT_V3_OLD_IMAGE } from '../vendor/channel-pack/src/trae-agent-v3.ts'
import type { TraeCredential } from '../vendor/channel-pack/src/trae-auth.ts'

/**
 * B3 补充守卫测试：优先直测 `vendor/channel-pack/src/*.ts` 与构建/冒烟脚本；
 * 仅对 `.tmp/pack.b3.js` 产物做独立封网 smoke-import，绝不在运行时 import shipped `pack.js` 或基线产物。
 */

const root = join(import.meta.dirname, '..')

afterEach(() => {
  for (const key of [
    'DSH_TRAE_VISION_MODELS',
    'DSH_TRAE_TEXT_ONLY',
    'DSH_XDPOOL_TRAE_VISION_ON',
    'DSH_XDPOOL_TRAE_VISION_OFF',
  ]) delete process.env[key]
})

function makeStreamAdapter(input: {
  status: number
  body: string
  headers?: Record<string, string>
  longTokenCount?: boolean
}): {
  adapter: TraeAdapter
  counters: { send: number; refresh: number; pool: number; resolve: number }
  poolMethods: string[]
} {
  const credential = { access_token: 'tok-b3-guard', refresh_token: 'rt', expires_at: Date.now() + 3_600_000 }
  const counters = { send: 0, refresh: 0, pool: 0, resolve: 0 }
  const poolMethods: string[] = []
  const pool = new Proxy({}, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined
      return async () => {
        counters.pool += 1
        poolMethods.push(prop)
        return prop === 'findAccountIdByCredential' ? 'acc-b3-guard' : undefined
      }
    },
  })
  const adapter = new TraeAdapter({
    credentialRef: 'TRAE_ACCESS_TOKEN',
    resolveCredential: async () => { counters.resolve += 1; return credential as unknown as TraeCredential },
    refresh: async () => { counters.refresh += 1 },
    accountPool: pool,
  } as never)
  const internal = adapter as unknown as {
    send: () => Promise<Response>
    agentV3Eligible: () => boolean
  }
  internal.send = async () => {
    counters.send += 1
    return new Response(input.body, {
      status: input.status,
      headers: { 'content-type': 'application/json', ...(input.headers ?? {}) },
    })
  }
  internal.agentV3Eligible = () => false
  return { adapter, counters, poolMethods }
}

async function drainStream(adapter: TraeAdapter, text: string): Promise<unknown> {
  const options = {
    model: 'deepseek-v4.1-flash',
    messages: [{ role: 'user', content: text }],
    signal: new AbortController().signal,
  } as unknown as GenerateOptions
  try {
    for await (const _chunk of adapter.stream(options)) {
      // 非 2xx 路径不应产出内容块
    }
  } catch (error) {
    return error
  }
  return undefined
}

async function collectConsumeSse(adapter: TraeAdapter, sseText: string): Promise<unknown[]> {
  const internal = adapter as unknown as {
    consumeSse(response: Response, options: GenerateOptions): AsyncIterable<unknown>
  }
  const response = new Response(sseText, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  const out: unknown[] = []
  for await (const chunk of internal.consumeSse(response, {
    model: 'deepseek-v4.1-flash',
    messages: [],
  } as unknown as GenerateOptions)) {
    out.push(chunk)
  }
  return out
}

describe('--smoke-import 运行期导入门禁', () => {
  // --verify-artifact 按契约跑当前全量 MIGRATED_MARKERS，须对当前 TS 现编产物执行（B3 历史快照不含 B4 标记）。
  const cliArtifactRel = `.tmp/b3-guards-cli-${process.pid}.js`
  beforeAll(async () => {
    const built = await buildPack({ out: cliArtifactRel, quiet: true })
    expect(built.ok).toBe(true)
  }, 120_000)
  afterAll(() => {
    rmSync(join(root, cliArtifactRel), { force: true })
  })

  it('passes on freshly built TS bundle with 13 providers, clean Config parse and zero fetch/timers', () => {
    const res = smokeImportArtifact({ out: cliArtifactRel })
    expect(res.ok).toBe(true)
    expect(res.childExitCode).toBe(0)
    expect(res.timedOut).toBe(false)
    expect(res.exportsOk).toBe(true)
    expect(res.configParsed).toBe(true)
    expect(res.configTypeError).toBe(false)
    expect(res.applyOk).toBe(true)
    expect(res.providerIdsMatch).toBe(true)
    expect(res.providerIds).toHaveLength(13)
    expect(res.providerIds).not.toContain('opencode')
    expect(res.fetchAttempts).toBe(0)
    expect(res.timerSchedules).toBe(0)
  })

  it('CLI --verify-artifact on freshly built TS bundle --smoke-import --json exits 0 and merges smokeImport', () => {
    const run = spawnSync(process.execPath, [
      join(root, 'scripts', 'build-channel-pack.mjs'),
      '--verify-artifact', cliArtifactRel,
      '--smoke-import', '--json',
    ], { cwd: root, encoding: 'utf8', timeout: 60_000 })
    expect(run.status).toBe(0)
    const parsed = JSON.parse(run.stdout) as { ok: boolean, smokeImport?: { ok: boolean, providerIdsMatch: boolean } }
    expect(parsed.ok).toBe(true)
    expect(parsed.smokeImport?.ok).toBe(true)
    expect(parsed.smokeImport?.providerIdsMatch).toBe(true)
  })

  it('rejects invalid flag combinations and missing target files cleanly', () => {
    expect(parseArgs(['--smoke-import']).unknown.length).toBeGreaterThan(0)
    expect(parseArgs(['--smoke-import', '--check']).unknown.length).toBeGreaterThan(0)
    expect(parseArgs(['--smoke-import', '--verify-artifact', '.tmp/pack.b3.js']).unknown).toEqual([])
    expect(parseArgs(['--smoke-import', '--out', '.tmp/pack.b3.js']).unknown).toEqual([])

    const missing = smokeImportArtifact({ out: '.tmp/b3-definitely-missing-artifact.js' })
    expect(missing.ok).toBe(false)
    expect(String(missing.error)).toContain('artifact not found')
  })

  it('catches a bare .volatile() TypeError at Config() time (negative control)', () => {
    const rel = `.tmp/b3-smoke-negative-${process.pid}-${Date.now()}.mjs`
    const abs = join(root, rel)
    const fixtureUrl = pathToFileURL(abs).href
    void fixtureUrl
    writeFileSync(abs, [
      "export const name = 'bad-smoke'",
      "export const inject = ['llm']",
      "export function Config() { throw new TypeError('schema.volatile is not a function') }",
      "export function apply() {}",
      'export function channelProxyBypassed() { return false }',
      'export function createChannelFetch() {}',
      'export function makeReadImage() {}',
      'export function makeReadImageRequest() {}',
      'export function parseWindowsProxy() {}',
    ].join('\n'), 'utf8')
    try {
      const res = smokeImportArtifact({ out: rel })
      expect(res.ok).toBe(false)
      expect(res.configTypeError).toBe(true)
      expect(res.configParsed).toBe(false)
    } finally {
      rmSync(abs, { force: true })
    }
    expect(relative(root, abs).startsWith('.tmp')).toBe(true)
  })
})

describe('B4-05 TRAE 设备形状与旧值派生', () => {
  it('generates 15-digit non-zero-leading device_id and 64-hex machine_id', () => {
    const seen = new Set<string>()
    for (let i = 0; i < 20; i += 1) {
      const id = generateDeviceId()
      expect(id).toMatch(/^[1-9]\d{14}$/u)
      seen.add(id)
    }
    expect(seen.size).toBe(20)
    for (let i = 0; i < 5; i += 1) expect(generateMachineId()).toMatch(/^[0-9a-f]{64}$/u)
  })

  it('traeCheckinDeviceId reuses valid 15-digit shape and deterministically derives legacy values', () => {
    expect(traeCheckinDeviceId({ device_id: ' 123456789012345 ' }, 'user-a')).toBe('123456789012345')
    for (const legacy of [{ device_id: '1234567890123456' }, { device_id: 'a'.repeat(32) }, {}]) {
      const derived = traeCheckinDeviceId(legacy, 'user-a')
      expect(derived).toMatch(/^[1-9]\d{14}$/u)
      expect(traeCheckinDeviceId(legacy, 'user-a')).toBe(derived)
    }
    expect(traeCheckinDeviceId({}, 'user-a')).not.toBe(traeCheckinDeviceId({}, 'user-b'))
  })

  it('deriveRotatingMachineId keeps generation 0 unchanged and matches base length afterwards', () => {
    const base = 'a'.repeat(64)
    expect(deriveRotatingMachineId(base, 0)).toBe(base)
    const next = deriveRotatingMachineId(base, 1)
    expect(next).toHaveLength(64)
    expect(next).toMatch(/^[0-9a-f]+$/u)
    expect(next).not.toBe(base)
    expect(deriveRotatingMachineId('abc123', 2)).toHaveLength(6)
  })
})

describe('B4-07 五档视觉覆盖与对账头白名单', () => {
  it('honors five-tier vision override precedence and tolerates provider/ prefix & case', () => {
    expect(traeModalityOverride('deepseek-v4.1-flash')).toBe('off')
    process.env.DSH_XDPOOL_TRAE_VISION_ON = 'deepseek-v4.1-flash'
    expect(traeModalityOverride('TRAe/deepseek-V4.1-Flash')).toBe('on')
    process.env.DSH_XDPOOL_TRAE_VISION_OFF = 'deepseek-v4.1-flash'
    expect(traeModalityOverride('deepseek-v4.1-flash')).toBe('on')
    process.env.DSH_TRAE_TEXT_ONLY = 'deepseek-v4.1-flash'
    expect(traeModalityOverride('deepseek-v4.1-flash')).toBe('off')
    process.env.DSH_TRAE_VISION_MODELS = 'deepseek-v4.1-flash'
    expect(traeModalityOverride('deepseek-v4.1-flash')).toBe('on')
  })

  it('limits reconciliation summary to 7 whitelisted headers and never emits undefined', () => {
    expect(TRAE_TRACE_HEADER_KEYS).toHaveLength(7)
    expect(TRAE_TRACE_HEADER_KEYS).not.toContain('x-tt-trace-host')
    expect(traeTraceHeadersSummary(new Headers())).toBe('')
    expect(traeTraceHeadersSummary(null)).toBe('')
    const headers = new Headers({
      'x-tt-logid': 'log-1',
      'x-tt-trace-host': 'should-not-leak.example',
      'set-cookie': 'secret=1',
    })
    const summary = traeTraceHeadersSummary(headers)
    expect(summary).toContain('x-tt-logid: log-1')
    expect(summary).not.toContain('x-tt-trace-host')
    expect(summary).not.toContain('should-not-leak')
    expect(summary).not.toContain('secret')
    expect(summary).not.toContain('undefined')
  })
})

describe('[U001] CJK 加权估算、上下文拒绝判定与真实 stream 行为', () => {
  it('weights CJK chars ~1 token and skips image/data URLs in estimates', () => {
    expect(tokensOfText('你好世界')).toBe(4)
    expect(tokensOfText('abcdefgh')).toBe(2)
    const onlyImagesSmall = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(50_000) } }] }]
    const onlyImagesHuge = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(500_000) } }] }]
    // 载荷字节完全不参与估算：把 base64 放大 10 倍估算值不变，且只剩结构标签的几个 token。
    expect(estimateTraeMessageTokens(onlyImagesSmall)).toBe(estimateTraeMessageTokens(onlyImagesHuge))
    expect(estimateTraeMessageTokens(onlyImagesSmall)).toBeLessThan(10)
    expect(estimateTraeMessageTokens([{ image_url: 'data:image/png;base64,' + 'A'.repeat(50_000) }])).toBe(0)
  })

  it('recognizes [U001] access_rejected and excludes [U002]', () => {
    expect(isTraeContextSizeRejection('{"error":"access_rejected [U001] size"}')).toBe(true)
    expect(isTraeContextSizeRejection('{"error":"ACCESS_REJECTED [u001] size"}')).toBe(true)
    expect(isTraeContextSizeRejection('access_rejected [U002] policy rejected')).toBe(false)
    expect(isTraeContextSizeRejection('[U001] missing marker')).toBe(false)
  })

  it('stream maps long [U001] rejection to CONTEXT_WINDOW_EXCEEDED without refresh / rotation / cooldown', async () => {
    const body = '{"error":{"message":"access_rejected [U001] request too large"}}'
    const { adapter, counters, poolMethods } = makeStreamAdapter({ status: 403, body })
    const err = await drainStream(adapter, '中'.repeat(TRAE_LIKELY_CONTEXT_LIMIT_TOKENS + 500)) as LlmError & { failure?: { status?: number } }
    expect(err).toBeInstanceOf(LlmError)
    expect(err.code).toBe(CONTEXT_WINDOW_EXCEEDED_CODE)
    expect(err.failure?.status).toBe(413)
    expect(counters.send).toBe(1)
    expect(counters.refresh).toBe(0)
    expect(poolMethods).not.toContain('updateModelRateLimit')
    expect(poolMethods).not.toContain('getAvailableAccount')
    expect(poolMethods.every(m => m === 'findAccountIdByCredential' || m === 'disabledModelsFor')).toBe(true)
  })

  it('stream maps short [U001] rejection to access_rejected INVALID_REQUEST (422) with trace headers, no refresh/pool', async () => {
    const body = '{"error":{"message":"access_rejected [U001] rejected"}}'
    const { adapter, counters, poolMethods } = makeStreamAdapter({ status: 403, body, headers: { 'x-tt-logid': 'trace-u001-42' } })
    const err = await drainStream(adapter, '短输入') as LlmError & { failure?: { status?: number }, traeAccessRejected?: boolean }
    expect(err).toBeInstanceOf(LlmError)
    expect(err.code).toBe('INVALID_REQUEST')
    expect(err.failure?.status).toBe(422)
    expect(err.traeAccessRejected).toBe(true)
    expect(err.message).toContain('[U001]')
    expect(err.message).toContain('x-tt-logid: trace-u001-42')
    expect(counters.send).toBe(1)
    expect(counters.refresh).toBe(0)
    expect(poolMethods).not.toContain('updateModelRateLimit')
    expect(poolMethods).not.toContain('getAvailableAccount')
    expect(poolMethods.every(m => m === 'findAccountIdByCredential' || m === 'disabledModelsFor')).toBe(true)
  })
})

describe('4000105 分类与 SSE 字符串 "4011" 归一', () => {
  it('consumeSse maps non-rotatable 4000105 error frame to INVALID_REQUEST', async () => {
    const { adapter } = makeStreamAdapter({ status: 200, body: '' })
    const err = await collectConsumeSse(adapter, 'event: error\ndata: {"code":4000105,"msg":"too many session turns"}\n\n')
      .then(() => undefined, (caught: unknown) => caught) as LlmError
    expect(err).toBeInstanceOf(LlmError)
    expect(err.code).toBe('INVALID_REQUEST')
    expect(err.message).toContain('4000105')
  })

  it('traeAgentV3Error maps numeric and string 4000105 to INVALID_REQUEST (not SERVER)', () => {
    const a = traeAgentV3Error({ status: 400, code: 4000105, message: 'turn limit' })
    const b = traeAgentV3Error({ status: 400, code: '4000105', message: 'turn limit' })
    expect(a.code).toBe('INVALID_REQUEST')
    expect(b.code).toBe('INVALID_REQUEST')
    expect(a.message).toContain('4000105')
  })

  it('parseTraeSSELine normalizes string "4011" to numeric errorCode and keeps msg alias', () => {
    const ev = parseTraeSSELine('error', '{"code":"4011","msg":"soft rate limit"}')
    expect(ev?.errorCode).toBe(4011)
    expect(ev?.errorMessage).toBe('soft rate limit')
  })

  it('consumeSse throws rotatable sentinel carrying upstreamCode 4011 for string code frame', async () => {
    const { adapter } = makeStreamAdapter({ status: 200, body: '' })
    const err = await collectConsumeSse(adapter, 'event: error\ndata: {"code":"4011","msg":"soft rate limit"}\n\n')
      .then(() => undefined, (caught: unknown) => caught) as LlmError & { upstreamCode?: number }
    expect(err).toBeInstanceOf(LlmError)
    expect(err.code).toBe(TRAE_ROTATABLE_STREAM_ERROR)
    expect(err.upstreamCode).toBe(4011)
  })
})

describe('hub@7673488 / 2488d94 序列化边界：半截 reasoning 与历史图', () => {
  it('drops pure-reasoning assistant without emitting content:"", while keeping string assistant text', () => {
    const wire = serializeTraeMessages([
      { role: 'user', content: [{ type: 'text', text: 'u1' }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'unfinished private thought' }] },
      { role: 'assistant', content: 'plain string answer' },
      { role: 'user', content: 'u2' },
    ])
    expect(wire).toEqual([
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'plain string answer' },
      { role: 'user', content: 'u2' },
    ])
    expect(wire.some(m => m.role === 'assistant' && (m.content === '' || m.content === null))).toBe(false)
  })

  it('replaces earlier-turn user images with placeholder while keeping last human user image after dropped assistant', () => {
    const imageUrls = new Map([
      ['img-old', 'data:image/png;base64,OLD'],
      ['img-new', 'data:image/png;base64,NEW'],
    ])
    const wire = serializeTraeMessages([
      {
        role: 'user',
        content: [{ type: 'text', text: 'first question' }, { type: 'image', attachment: { attachmentId: 'img-old' } }],
      },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'cut-off reasoning between turns' }] },
      {
        role: 'user',
        content: [{ type: 'text', text: 'follow-up question' }, { type: 'image', attachment: { attachmentId: 'img-new' } }],
      },
    ], imageUrls, 'vision-model')

    const users = wire.filter(m => m.role === 'user')
    expect(users).toHaveLength(2)
    const firstParts = users[0]!.content as Array<{ type: string, text?: string, image_url?: { url: string } }>
    expect(firstParts.some(p => p.type === 'image_url')).toBe(false)
    expect(firstParts.some(p => p.text === TRAE_AGENT_V3_OLD_IMAGE)).toBe(true)
    expect(firstParts.some(p => p.text === 'first question')).toBe(true)

    const lastParts = users[1]!.content as Array<{ type: string, text?: string, image_url?: { url: string } }>
    expect(lastParts.some(p => p.type === 'image_url' && p.image_url?.url === 'data:image/png;base64,NEW')).toBe(true)
  })
})
