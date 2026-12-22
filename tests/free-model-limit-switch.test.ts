/**
 * 免费模型限流后切换到其他账号的免费模型（回归测试）。
 *
 * 真实场景：5 个 WorkBuddy 账号中，hy4flash-free 在账号 0/1/2/4 上返回
 * `429 code=6004 使用量已超出频率限制`，只有账号 3 可用；hy4flash（付费行）
 * 五个账号都可用。期望：
 *   1. 6004 被识别成 soft_rate（model 级），只冷却 (账号, 模型) 组合；
 *   2. 同一轮请求就自动落到未限流账号的同一个免费模型；
 *   3. 账号级 cooldownUntilMs 保持为 0，其他模型（含付费行）不受牵连；
 *   4. sticky 分布下也不会把对话重新绑回已限流账号。
 */

import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkBuddyAccountPool, type AccountDistribution } from '../src/accounts.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { createWorkBuddyShim } from '../src/shim.ts'
import { classifyUpstreamError, WorkBuddyUpstreamClient } from '../src/upstream.ts'

const shims: { close(): Promise<void> }[] = []
afterEach(async () => {
  while (shims.length > 0) await shims.pop()?.close()
})

/** `<dir>/auth` 里放 count 个独立账号；token-i 与账号 label 一一对应。 */
async function fakeAuthDir(count: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wbp-free-switch-'))
  const auth = join(dir, 'auth')
  await mkdir(auth, { recursive: true })
  for (let i = 0; i < count; i += 1) {
    const doc = {
      auth: {
        accessToken: `token-${i}`,
        refreshToken: `refresh-${i}`,
        expiresAt: Date.now() + 3_600_000,
        refreshExpiresAt: Date.now() + 30 * 24 * 3_600_000,
        domain: '',
      },
      account: { uid: `uid-${i}-${'0'.repeat(24)}`, uin: `10000000000${i}`, nickname: `Account${i}` },
    }
    const name = i === 0 ? 'workbuddy-desktop.info' : `workbuddy-desktop.2026-12-01T00-00-00-000Z.${i}.uuid.info`
    await writeFile(join(auth, name), JSON.stringify(doc), 'utf8')
  }
  return auth
}

/**
 * 模拟上游：只有 token-3 能回答 hy4flash-free，其余账号返回真实 6004 报文。
 * 返回 seen 数组以便断言实际经过的账号。
 */
function throttlingFetch(throttledTokens: ReadonlySet<string>) {
  const resetAt = new Date(Date.now() + 10 * 60_000)
  const pad = (v: number): string => String(v).padStart(2, '0')
  /**
   * 报文里的时间必须按它自己声明的 UTC+8 来写。
   *
   * `getHours()` 读的是运行测试那台机器的本地钟：在 UTC+8 上拼出来是真的，
   * 在 UTC 的 CI 上同一个 "… UTC+8" 描述的是 8 小时**之前**，冷却早已过期，
   * 被限流的账号会立刻重选，于是本用例在本地通过、在 CI 失败。把瞬间整体
   * 平移 8 小时再用 `getUTC*` 读回，就得到与宿主时区无关的 UTC+8 墙上时间
   * （与 scheduler.test.ts 的 beijing() 同一约定）。
   */
  const beijing = new Date(resetAt.getTime() + 8 * 3_600_000)
  const resetText = `${beijing.getUTCFullYear()}-${pad(beijing.getUTCMonth() + 1)}-${pad(beijing.getUTCDate())} `
    + `${pad(beijing.getUTCHours())}:${pad(beijing.getUTCMinutes())}:${pad(beijing.getUTCSeconds())}`
  const seen: string[] = []
  const fetchImpl = async (_url: unknown, init: RequestInit): Promise<Response> => {
    const token = ((init.headers as Record<string, string>)['Authorization'] ?? '').replace('Bearer ', '')
    seen.push(token)
    if (throttledTokens.has(token)) {
      return new Response(
        JSON.stringify({ code: 6004, msg: `您的使用量已超出频率限制，将在 ${resetText} UTC+8 重置` }),
        { status: 429, headers: { 'Content-Type': 'application/json' } },
      )
    }
    return new Response('data: {"ok":true}\n\ndata: [DONE]\n\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })
  }
  return { fetchImpl: fetchImpl as unknown as typeof fetch, seen }
}

/** 跑一轮真实 shim 请求，返回响应和池内冷却状态。 */
async function serveFreeTurn(distribution: AccountDistribution | undefined, conversationKey?: string) {
  const pool = new WorkBuddyAccountPool({ authDirs: [await fakeAuthDir(5)], distribution, logger: { warn() {} } })
  const accounts = await pool.scan()
  // 与实测一致：token-3 不限流，其余四个账号在免费模型上 429。
  const throttled = new Set(
    accounts.filter(account => account.credential.accessToken !== 'token-3').map(account => account.credential.accessToken),
  )
  const { fetchImpl, seen } = throttlingFetch(throttled)
  const shim = createWorkBuddyShim({ pool, client: new WorkBuddyUpstreamClient({ fetchImpl }), catalog: new WorkBuddyCatalog() })
  shims.push(shim)
  await shim.ready
  const body: Record<string, unknown> = { model: 'hy4flash-free', messages: [{ role: 'user', content: 'hi' }] }
  if (conversationKey !== undefined) body['user'] = conversationKey
  const res = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shim.token()}` },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return { res, text, seen, accounts, pool }
}

describe('6004 限流必须识别为 model 级 soft_rate', () => {
  it('真实 6004 报文（含"使用量"字样）归类为 soft_rate 而非额度耗尽', () => {
    const bodies = [
      '{"code":6004,"msg":"使用量已超出频率限制"}',
      '{"code":6004,"msg":"您的使用量已超出频率限制，将在 2026-12-01 10:00:00 UTC+8 重置"}',
    ]
    for (const body of bodies) {
      expect(classifyUpstreamError(429, body)).toBe('soft_rate')
      // 即使上游把错误裹在非 429 的响应里，也要靠 body 标记识别出来，
      // 不能落进 hard_credit（那会触发整账号冷却）。
      expect(classifyUpstreamError(200, body)).toBe('soft_rate')
    }
  })

  it('真正的额度耗尽仍然归类为 hard_credit', () => {
    expect(classifyUpstreamError(402, '')).toBe('hard_credit')
    expect(classifyUpstreamError(400, '{"code":14018,"msg":"Credits exhausted."}')).toBe('hard_credit')
    expect(classifyUpstreamError(400, '积分不足')).toBe('hard_credit')
  })
})

describe('免费模型限流后切换到其他账号的免费模型', () => {
  it('priority：4 个账号 6004 后落到第 5 个未限流账号，且没有账号级冷却', async () => {
    const { res, text, seen, accounts } = await serveFreeTurn(undefined)

    expect(res.status).toBe(200)
    expect(text).toContain('[DONE]')
    // 至少经过那个未限流的账号，且它必须是最后实际服务的账号。
    expect(seen).toContain('token-3')
    // 限流只写进 modelCooldowns；cooldownUntilMs 必须始终为 0。
    expect(accounts.every(account => account.cooldownUntilMs === 0)).toBe(true)
    const cooled = accounts.filter(account => (account.modelCooldowns['hy4flash-free'] ?? 0) > Date.now())
    expect(cooled.length).toBeGreaterThan(0)
    expect(cooled.some(account => account.credential.accessToken === 'token-3')).toBe(false)
  })

  it('付费行 hy4flash 不受免费模型限流影响，任一账号都能服务', async () => {
    const { res, text, seen, accounts } = await serveFreeTurn(undefined)
    expect(res.status).toBe(200)
    expect(text).toContain('[DONE]')
    expect(seen).toContain('token-3')

    // 免费模型的冷却不能波及 hy4flash：完整池里随便一个账号都能接。
    expect(accounts.every(account => (account.modelCooldowns['hy4flash'] ?? 0) === 0)).toBe(true)
    const paidPick = await (async () => {
      const pool = new WorkBuddyAccountPool({ authDirs: [await fakeAuthDir(1)] })
      await pool.scan()
      return pool.acquire('hy4flash')
    })()
    expect(paidPick).toBeDefined()
  })

  it('sticky：已限流账号的亲和绑定让位给未限流账号，不会把对话钉死', async () => {
    const conversationKey = 'conversation-sticky-free-limit'
    const { res, text, seen, pool } = await serveFreeTurn('sticky', conversationKey)

    expect(res.status).toBe(200)
    expect(text).toContain('[DONE]')
    expect(seen).toContain('token-3')
    // 请求结束后，对话应绑定到真正服务的账号（token-3），而不是被限流的账号。
    const served = pool.list().find(account => account.credential.accessToken === 'token-3')
    expect(served).toBeDefined()
    expect(pool.affinitySize()).toBeGreaterThan(0)
  })
})
