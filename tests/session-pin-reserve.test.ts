/**
 * R2a（F03）：会话固定账号必须合格，保留额对固定路径同样生效。
 *
 * 契约（refactoring-roadmap.md R2a + architecture-audit.md F03 / E03）：
 *   - 固定只影响合格候选的顺序：固定账号停在保留额以下（含等于）时，正价模型
 *     不得被它服务，模拟推理 0 次；无其他可用账号时返回与未固定相同的 402 原因；
 *   - 实时零价例外保留：用固定账号自己的凭据查价，当次确认零价才放行，
 *     不得借用其他账号的查价结果；
 *   - 无余额读数的账号照旧可用，不查价（既有语义）；
 *   - 固定项不合格时按原有规则回退普通选号，不清空固定意图；
 *   - 冷却、停用、凭据失效四道门保持原样。
 *
 * 夹具：真实 shim + 真实账号池（假 auth 目录）+ 计数的查价与推理替身，
 * 与 reserve-free-request.test.ts 同一套，只多一个会话亲和头和固定账本。
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyAccountPool, type WorkBuddyCredential } from '../src/accounts.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { createWorkBuddyShim, type WorkBuddyShim } from '../src/shim.ts'
import { SessionRouteBook } from '../src/session-route.ts'
import type { WorkBuddyUpstreamClient, WorkBuddyUpstreamModel } from '../src/upstream.ts'

const dirs: string[] = []
const shims: WorkBuddyShim[] = []
afterEach(async () => {
  await Promise.all(shims.splice(0).map(shim => shim.close()))
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function model(creditMultiplier?: number): WorkBuddyUpstreamModel {
  return { id: 'hy3', name: 'Hy3', contextWindow: 32000, maxTokens: 1000,
    ...(creditMultiplier === undefined ? {} : { creditMultiplier }) }
}

const SESSION = 'pinned-session'

async function fixture(
  pricing: (credential: WorkBuddyCredential, signal?: AbortSignal) => Promise<readonly WorkBuddyUpstreamModel[]>,
  options: { count?: number; reserve?: number; balance?: number | undefined } = {},
) {
  const count = options.count ?? 1
  const dir = await mkdtemp(join(tmpdir(), 'pin-reserve-'))
  dirs.push(dir)
  const auth = join(dir, 'auth')
  await mkdir(auth)
  for (let n = 0; n < count; n += 1) {
    await writeFile(join(auth, n === 0 ? 'workbuddy-desktop.info' : `workbuddy-desktop.r.${n}.uuid.info`), JSON.stringify({
      auth: { accessToken: `fixture-token-${n}`, refreshToken: `fixture-refresh-${n}`, expiresAt: Date.now() + 3600000, domain: '' },
      account: { uin: `fixture-user-${n}`, nickname: `fixture-${n}` },
    }))
  }
  const pool = new WorkBuddyAccountPool({ authDirs: [auth], logger: { warn() {} } })
  await pool.scan()
  // E03 的数值：余额 5、保留额 10
  const reserve = options.reserve ?? 10
  // 显式传 undefined 表示「没有余额读数」，不能被默认值吞掉
  const balance = options.balance === undefined && !('balance' in options) ? 5 : options.balance
  pool.setCreditReserves(Object.fromEntries(pool.list().map(account => [account.id, reserve])))
  if (balance !== undefined) for (const account of pool.list()) pool.noteCredits(account.id, balance)
  const catalog = new WorkBuddyCatalog()
  const fetchModels = vi.fn(pricing)
  const chatStream = vi.fn(async (..._args: unknown[]) => ({ ok: true, response: new Response('data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  }) }))
  const client = {
    fetchModels, chatStream,
    prepareChatBodyFor: (raw: string) => JSON.parse(raw),
    fetchCredits: async () => { throw new Error('no background billing in fixture') },
  } as unknown as WorkBuddyUpstreamClient
  const book = new SessionRouteBook()
  const shim = createWorkBuddyShim({ pool, catalog, client, region: 'cn', sessionRoutes: book })
  shims.push(shim)
  await shim.ready
  const ids = pool.list().map(account => account.id)
  async function ask(sessionId: string | undefined = SESSION) {
    const response = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${shim.token()}`,
        ...(sessionId === undefined ? {} : { 'x-session-affinity': sessionId }),
      },
      body: JSON.stringify({ model: 'hy3', messages: [{ role: 'user', content: 'test' }] }),
    })
    return { status: response.status, body: await response.text() }
  }
  /** 这次推理实际落在哪个账号上（按 accessToken 识别）。 */
  function servedToken(call = 0): string | undefined {
    return (chatStream.mock.calls[call]?.[0] as { accessToken?: string } | undefined)?.accessToken
  }
  return { pool, book, ids, fetchModels, chatStream, ask, servedToken }
}

describe('固定账号与积分保留额（R2a / F03）', () => {
  it('对照：未固定、正价、全池受限 → 402，查价 1 次，推理 0 次', async () => {
    const f = await fixture(async () => [model(0.29)])
    const result = await f.ask(undefined)
    expect(result.status).toBe(402)
    expect(result.body).toContain('reserve_floor')
    expect(f.fetchModels).toHaveBeenCalledTimes(1)
    expect(f.chatStream).not.toHaveBeenCalled()
  })

  it('固定同一账号、正价、全池受限 → 仍为 402，用自己的凭据查价 1 次，推理 0 次', async () => {
    const f = await fixture(async () => [model(0.29)])
    f.book.pin(SESSION, f.ids[0]!)
    const result = await f.ask()
    expect(result.status).toBe(402)
    expect(result.body).toContain('reserve_floor')
    // 修复前：200、未查价、推理 1 次 —— 固定路径越过保留额
    expect(f.fetchModels).toHaveBeenCalledTimes(1)
    expect(f.fetchModels.mock.calls[0]?.[0]).toMatchObject({ accessToken: 'fixture-token-0' })
    expect(f.chatStream).not.toHaveBeenCalled()
  })

  it('余额等于下限同样受限', async () => {
    const f = await fixture(async () => [model(1)], { balance: 10 })
    f.book.pin(SESSION, f.ids[0]!)
    expect((await f.ask()).status).toBe(402)
    expect(f.chatStream).not.toHaveBeenCalled()
  })

  it('固定项不合格后固定意图仍在账本里', async () => {
    const f = await fixture(async () => [model(0.29)])
    f.book.pin(SESSION, f.ids[0]!)
    await f.ask()
    expect(f.book.pinned(SESSION)).toBe(f.ids[0])
  })

  it('取消固定、当次确认零价 → 200，查价 1 次，推理 1 次（既有语义）', async () => {
    const f = await fixture(async () => [model(0)])
    const result = await f.ask(undefined)
    expect(result.status).toBe(200)
    expect(f.fetchModels).toHaveBeenCalledTimes(1)
    expect(f.chatStream).toHaveBeenCalledTimes(1)
  })

  it('固定账号、当次确认零价 → 放行，落在固定账号上', async () => {
    const f = await fixture(async () => [model(0)])
    f.book.pin(SESSION, f.ids[0]!)
    const result = await f.ask()
    expect(result.status).toBe(200)
    expect(f.fetchModels).toHaveBeenCalledTimes(1)
    expect(f.fetchModels.mock.calls[0]?.[0]).toMatchObject({ accessToken: 'fixture-token-0' })
    expect(f.chatStream).toHaveBeenCalledTimes(1)
    expect(f.servedToken()).toBe('fixture-token-0')
  })

  it.each([
    ['未知价', async () => [model()]],
    ['空目录', async () => []],
    ['缺该模型', async () => [{ ...model(0), id: 'another-model' }]],
    ['查价失败', async () => { throw new Error('offline') }],
  ])('固定账号、%s → 不放行', async (_label, pricing) => {
    const f = await fixture(pricing as () => Promise<readonly WorkBuddyUpstreamModel[]>)
    f.book.pin(SESSION, f.ids[0]!)
    expect((await f.ask()).status).toBe(402)
    expect(f.chatStream).not.toHaveBeenCalled()
  })

  it('无余额读数：固定账号照旧可用，不查价', async () => {
    const f = await fixture(async () => { throw new Error('must not query') }, { balance: undefined })
    f.book.pin(SESSION, f.ids[0]!)
    expect((await f.ask()).status).toBe(200)
    expect(f.fetchModels).not.toHaveBeenCalled()
    expect(f.servedToken()).toBe('fixture-token-0')
  })

  it('固定账号受限、备用账号可用 → 回退普通选号，只为固定账号查价，不借用结果', async () => {
    const f = await fixture(async credential => [model(credential.accessToken === 'fixture-token-0' ? 1 : 0.29)], { count: 2 })
    f.pool.noteCredits(f.ids[1]!, 100)
    f.book.pin(SESSION, f.ids[0]!)
    expect((await f.ask()).status).toBe(200)
    expect(f.chatStream).toHaveBeenCalledTimes(1)
    expect(f.servedToken()).toBe('fixture-token-1')
    expect(f.fetchModels).toHaveBeenCalledTimes(1)
    expect(f.fetchModels.mock.calls[0]?.[0]).toMatchObject({ accessToken: 'fixture-token-0' })
    // 固定账号的保留额未被改动
    expect(f.pool.isReserved(f.ids[0]!)).toBe(true)
  })

  it('固定账号正价、另一受限账号自己的零价 → 由另一账号服务', async () => {
    const f = await fixture(async credential => [model(credential.accessToken === 'fixture-token-0' ? 1 : 0)], { count: 2 })
    f.book.pin(SESSION, f.ids[0]!)
    expect((await f.ask()).status).toBe(200)
    expect(f.servedToken()).toBe('fixture-token-1')
    // 两个账号各查一次，各用各的凭据
    expect(f.fetchModels.mock.calls.map(call => (call[0] as { accessToken: string }).accessToken).sort())
      .toEqual(['fixture-token-0', 'fixture-token-1'])
  })

  it('固定账号零价、另一受限账号正价 → 固定账号服务', async () => {
    const f = await fixture(async credential => [model(credential.accessToken === 'fixture-token-0' ? 0 : 1)], { count: 2 })
    f.book.pin(SESSION, f.ids[0]!)
    expect((await f.ask()).status).toBe(200)
    expect(f.servedToken()).toBe('fixture-token-0')
    expect(f.fetchModels).toHaveBeenCalledTimes(1)
  })

  it('固定账号在模型上冷却 → 不为它查价，回退普通选号', async () => {
    const f = await fixture(async credential => [model(credential.accessToken === 'fixture-token-0' ? 0 : 0)], { count: 2 })
    f.pool.noteCredits(f.ids[1]!, 100)
    f.pool.penalize(f.ids[0]!, Date.now() + 60_000, 'hy3')
    f.book.pin(SESSION, f.ids[0]!)
    expect((await f.ask()).status).toBe(200)
    expect(f.fetchModels).not.toHaveBeenCalled()
    expect(f.servedToken()).toBe('fixture-token-1')
  })
})
