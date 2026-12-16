/**
 * R5d（F15）：渠道用量策略写失败必须走错误通道，不能回 200 假装生效。
 *
 * 契约（refactoring-roadmap.md R5d + architecture-audit.md F15 / E07）：
 *   - 目录不可写时 POST 返回非 2xx，响应里带 error 与写入前的状态（旧值继续可见）；
 *   - 成功写入的响应形状不变（200 + pool/channels）；
 *   - 清除覆盖的既有语义不变。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { registerChannelUsageRoute } from '../src/channel-usage-route.ts'

const repoRoot = resolvePath(__dirname, '..')

interface Captured { handler: (req: unknown, res: unknown) => Promise<void> | void }

function fakeCtx(): { ctx: never; captured: Captured } {
  let captured: Captured | undefined
  const ctx = {
    effect(fn: () => unknown) { return fn() },
    webServer: { register(route: Captured) { captured = route; return () => {} } },
  }
  return { ctx: ctx as never, get captured() { return captured as Captured } } as unknown as { ctx: never; captured: Captured }
}

async function call(captured: Captured, method: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const payload = body === undefined ? '' : JSON.stringify(body)
  const req = { method, headers: { host: '127.0.0.1:3080' }, async *[Symbol.asyncIterator]() { if (payload !== '') yield Buffer.from(payload, 'utf8') } }
  let status = 0
  let text = ''
  const res = { writeHead(code: number) { status = code; return this }, end(chunk?: string) { if (typeof chunk === 'string') text = chunk } }
  await captured.handler(req, res)
  return { status, body: JSON.parse(text || '{}') as Record<string, unknown> }
}

describe('渠道用量策略写失败（R5d / F15）', () => {
  let home: string | undefined
  beforeEach(() => {
    home = process.env['DSH_HOME']
    const tmp = join(repoRoot, '.tmp')
    mkdirSync(tmp, { recursive: true })
    process.env['DSH_HOME'] = mkdtempSync(join(tmp, 'r5d-usage-'))
  })
  afterEach(() => {
    if (home === undefined) delete process.env['DSH_HOME']
    else process.env['DSH_HOME'] = home
  })

  it('成功写入仍为 200，并回写后的状态', async () => {
    const handle = fakeCtx()
    registerChannelUsageRoute(handle.ctx, { pool: () => 'priority' })
    const answer = await call(handle.captured, 'POST', { channel: 'codearts', strategy: 'sticky' })
    expect(answer.status).toBe(200)
    expect(answer.body['channels']).toEqual({ codearts: 'sticky' })
  })

  it('目录不可写时返回错误状态，带原因与旧状态；文件保持原样', async () => {
    const handle = fakeCtx()
    registerChannelUsageRoute(handle.ctx, { pool: () => 'priority' })
    expect((await call(handle.captured, 'POST', { channel: 'codearts', strategy: 'sticky' })).status).toBe(200)
    const before = readFileSync(join(process.env['DSH_HOME']!, '.xdpool', 'channel-usage.json'), 'utf8')
    // 目录与旧文件都在，只是写不进：把临时文件名占成目录，写入第一步即失败
    const { mkdirSync: md } = await import('node:fs')
    md(join(process.env['DSH_HOME']!, '.xdpool', 'channel-usage.json.tmp'))
    const answer = await call(handle.captured, 'POST', { channel: 'codearts', strategy: 'balanced' })
    expect(answer.status).toBeGreaterThanOrEqual(400)
    expect(String(answer.body['error'])).toContain('没有写入')
    expect(answer.body['channels']).toEqual({ codearts: 'sticky' })
    expect(readFileSync(join(process.env['DSH_HOME']!, '.xdpool', 'channel-usage.json'), 'utf8')).toBe(before)
  })
})
