import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MARVIS_DEVICE_COOLDOWN_BASE_MS,
  MARVIS_DEVICE_COOLDOWN_MAX_MS,
  clearMarvisDeviceCooldown,
  marvisDeviceBackoffMs,
  marvisDeviceCooldownRemaining,
  marvisDeviceKey,
  marvisDeviceRiskStreak,
  noteMarvisDeviceCooldown,
  resetMarvisDeviceCooldownsForTest,
} from '../src/marvis-cooldown.ts'
import { MarvisHostAdapter, resetMarvisSchedulingStateForTest } from '../src/marvis-host-adapter.ts'
import type { MarvisAccount } from '../src/marvis-protocol.ts'

/**
 * 设备级 4100404 冷却（对齐 magpie-marvis 0.2.61 的 `cooldown.mjs`）。
 *
 * 守的边界：
 *   1. 10 分钟起，连续撞风控翻倍，封顶 2 小时；
 *   2. 冷却期内**不换号重试** —— 同一台设备上的其它账号也不出网；
 *   3. 一次成功把退避清零。
 */

const GUID = 'g'.repeat(32)

function makeAccount(n: number, guid = GUID): MarvisAccount {
  return {
    openid: `oid_${String(n)}`,
    accessToken: `at_${String(n)}`,
    refreshToken: `rt_${String(n)}`,
    loginType: n % 2 === 0 ? '2' : '1',
    guid,
    expiresAt: Date.now() + 3_600_000,
  }
}

const riskResponse = (): Response => new Response(
  JSON.stringify({ code: 4100404, msg: '客户端通用错误:请求被风控拦截' }),
  { status: 403, headers: { 'content-type': 'application/json' } },
)
const okStream = (): Response => new Response(
  'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  { status: 200, headers: { 'content-type': 'text/event-stream' } },
)

function countFetch(responses: Response[]): () => number {
  let calls = 0
  vi.stubGlobal('fetch', async () => {
    calls += 1
    return responses.shift() ?? okStream()
  })
  return () => calls
}

function adapterWith(accounts: readonly MarvisAccount[]): MarvisHostAdapter {
  return new MarvisHostAdapter({
    account: async () => accounts[0],
    accounts: async () => accounts,
    firstLine: () => ({ mode: 'off', text: '' }),
  })
}

async function drain(adapter: MarvisHostAdapter): Promise<void> {
  for await (const chunk of adapter.stream({
    model: 'main-auto',
    messages: [{ role: 'user', content: 'hi' }],
  } as never)) {
    void chunk
  }
}

afterEach(() => {
  resetMarvisDeviceCooldownsForTest()
  resetMarvisSchedulingStateForTest()
  vi.unstubAllGlobals()
})

describe('device backoff', () => {
  it('starts at 10 minutes and doubles up to a 2 hour ceiling', () => {
    expect(marvisDeviceBackoffMs(1)).toBe(MARVIS_DEVICE_COOLDOWN_BASE_MS)
    expect(marvisDeviceBackoffMs(2)).toBe(20 * 60_000)
    expect(marvisDeviceBackoffMs(3)).toBe(40 * 60_000)
    expect(marvisDeviceBackoffMs(4)).toBe(80 * 60_000)
    expect(marvisDeviceBackoffMs(5)).toBe(120 * 60_000)
    expect(marvisDeviceBackoffMs(6)).toBe(MARVIS_DEVICE_COOLDOWN_MAX_MS)
    expect(marvisDeviceBackoffMs(40)).toBe(MARVIS_DEVICE_COOLDOWN_MAX_MS)
  })

  it('keys by device, falling back to the account only when guid is missing', () => {
    expect(marvisDeviceKey({ guid: GUID })).toBe(`guid:${GUID}`)
    expect(marvisDeviceKey({ guid: GUID.toUpperCase() })).toBe(`guid:${GUID}`)
    expect(marvisDeviceKey({ guid: '', openid: 'oid_1' })).toBe('openid:oid_1')
    expect(marvisDeviceKey({})).toBe('')
  })

  it('counts down, expires, and clears on success', () => {
    const key = marvisDeviceKey({ guid: GUID })
    const now = 1_000_000
    expect(noteMarvisDeviceCooldown(key, now)).toBe(10 * 60_000)
    expect(marvisDeviceCooldownRemaining(key, now)).toBe(10 * 60_000)
    expect(marvisDeviceCooldownRemaining(key, now + 9 * 60_000)).toBe(60_000)
    expect(marvisDeviceCooldownRemaining(key, now + 11 * 60_000)).toBe(0)
    expect(marvisDeviceRiskStreak(key)).toBe(0)

    noteMarvisDeviceCooldown(key, now)
    noteMarvisDeviceCooldown(key, now)
    expect(marvisDeviceRiskStreak(key)).toBe(2)
    clearMarvisDeviceCooldown(key)
    expect(marvisDeviceRiskStreak(key)).toBe(0)
    expect(noteMarvisDeviceCooldown(key, now)).toBe(10 * 60_000)
  })
})

describe('the adapter refuses to hammer a cooled-down device', () => {
  it('cools the device on 4100404 and never tries the other account', async () => {
    const fetchCount = countFetch([riskResponse()])
    const adapter = adapterWith([makeAccount(1), makeAccount(2)])
    const error = await drain(adapter).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('冷却')
    expect((error as Error).message).toContain('换号重试')
    expect(fetchCount()).toBe(1)
    expect(marvisDeviceRiskStreak(marvisDeviceKey({ guid: GUID }))).toBe(1)
  })

  it('blocks a second call from a different account on the same device without any fetch', async () => {
    const fetchCount = countFetch([riskResponse()])
    const first = adapterWith([makeAccount(1)])
    await drain(first).catch(() => undefined)
    expect(fetchCount()).toBe(1)

    // 换成另一个账号、顺序也反了，但设备号相同 —— 依旧不出网。
    const second = adapterWith([makeAccount(2), makeAccount(3)])
    const error = await drain(second).catch((caught: unknown) => caught)
    expect((error as Error).message).toContain('冷却')
    expect(fetchCount()).toBe(1)
  })

  it('resets the backoff after a successful turn', async () => {
    const key = marvisDeviceKey({ guid: GUID })
    // 先制造一次「已经过期」的风控记录：退避计数还在，但冷却已过。
    noteMarvisDeviceCooldown(key, Date.now() - 11 * 60_000)
    expect(marvisDeviceRiskStreak(key)).toBe(1)

    countFetch([okStream()])
    await drain(adapterWith([makeAccount(1)]))
    // 成功那一轮把计数清零，下一次风控又从 10 分钟起算。
    expect(marvisDeviceRiskStreak(key)).toBe(0)
    expect(noteMarvisDeviceCooldown(key, Date.now())).toBe(10 * 60_000)
  })
})
