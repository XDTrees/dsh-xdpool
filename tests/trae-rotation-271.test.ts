// Extracted from tests/channel-pack-b4a-ts.test.ts (B4a) — tests the migrated vendored TS sources directly.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { classifyTraeError, shouldRotateTraeAccount } from '../vendor/channel-pack/src/trae-errors.ts'
import { TRAE_ROTATABLE_STREAM_ERROR, TraeAdapter, isRotatableStreamError, traeRotateFailureNote, traeRotateFailureSuffix, traeRotateLimit, traeStreamFailureNote } from '../vendor/channel-pack/src/trae-adapter.ts'

const root = join(import.meta.dirname, '..')

const srcDir = join(root, 'vendor', 'channel-pack', 'src')

const readSrc = (name: string): string => readFileSync(join(srcDir, name), 'utf8')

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

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete process.env.DSH_XDPOOL_CATALOG_TTL_MS
  delete process.env.DSH_TRAE_MAX_ROTATE
  delete globalThis.__xdpoolLaneSelection
})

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


describe('TRAE #271 固定截断常量与预算入口守卫', () => {
  it('不存在固定 3 次截断常量，预算由环境变量动态解析', () => {
    const ts = readSrc('trae-adapter.ts')
    expect(ts).not.toContain('TRAE_MAX_ROTATE = 3')
    expect(ts).not.toContain('var TRAE_MAX_ROTATE')
    expect(ts).not.toContain('TRAE_MAX_ROTATE - 1')
    expect(ts).toContain('DSH_TRAE_MAX_ROTATE')
  })
})
