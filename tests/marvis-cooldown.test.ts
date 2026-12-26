import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MARVIS_DEVICE_COOLDOWN_BASE_MS,
  MARVIS_DEVICE_COOLDOWN_MAX_MS,
  MARVIS_DEVICE_STREAK_RETAIN_MS,
  clearMarvisDeviceCooldown,
  marvisDeviceBackoffMs,
  marvisDeviceCooldownEpoch,
  marvisDeviceCooldownRemaining,
  marvisDeviceKey,
  marvisDeviceRiskStreak,
  noteMarvisDeviceCooldown,
  resetMarvisDeviceCooldownsForTest,
} from '../src/marvis-cooldown.ts'
import { MarvisHostAdapter, resetMarvisSchedulingStateForTest } from '../src/marvis-host-adapter.ts'
import { setMarvisBeaconLoaderForTesting, type MarvisAccount } from '../src/marvis-protocol.ts'

/**
 * 注入假 SDK：冷却用例走的是真实聊天入口，必须让出票成功，才能走到「降级/冷却」分支。
 *
 * 不注入的话，Windows 开发机会静默加载本机真实 `beacon_napi.node`（测试就不再隔离），
 * Linux CI 则直接签不出票、整个文件红。
 */
function installFakeBeacon(): void {
  setMarvisBeaconLoaderForTesting(() => ({
    init: () => 0,
    setCommonParams: () => {},
    setLoginIdentity: () => {},
    getUskey: () => 'TEST-TICKET',
    getQimei: () => '',
  }))
}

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

beforeEach(() => {
  installFakeBeacon()
})

afterEach(() => {
  setMarvisBeaconLoaderForTesting(null)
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

  it('counts down, expires but keeps the streak inside the retention window', () => {
    const key = marvisDeviceKey({ guid: GUID })
    const now = 1_000_000
    expect(noteMarvisDeviceCooldown(key, now)).toBe(10 * 60_000)
    expect(marvisDeviceCooldownRemaining(key, now)).toBe(10 * 60_000)
    expect(marvisDeviceCooldownRemaining(key, now + 9 * 60_000)).toBe(60_000)
    expect(marvisDeviceCooldownRemaining(key, now + 11 * 60_000)).toBe(0)
    // 到期只解除阻塞：轮次还留着，下一次风控从 20 分钟起算。
    expect(marvisDeviceRiskStreak(key, now + 11 * 60_000)).toBe(1)
    expect(noteMarvisDeviceCooldown(key, now + 11 * 60_000)).toBe(20 * 60_000)

    clearMarvisDeviceCooldown(key)
    expect(marvisDeviceRiskStreak(key)).toBe(0)
    expect(noteMarvisDeviceCooldown(key, now)).toBe(10 * 60_000)
  })

  it('escalates 10m → 20m → 40m across consecutive expiries', () => {
    const key = marvisDeviceKey({ guid: GUID })
    const t0 = 1_000_000
    expect(noteMarvisDeviceCooldown(key, t0)).toBe(10 * 60_000)
    const t1 = t0 + 10 * 60_000 + 1_000
    expect(marvisDeviceCooldownRemaining(key, t1)).toBe(0)
    expect(noteMarvisDeviceCooldown(key, t1)).toBe(20 * 60_000)
    const t2 = t1 + 20 * 60_000 + 1_000
    expect(marvisDeviceCooldownRemaining(key, t2)).toBe(0)
    expect(noteMarvisDeviceCooldown(key, t2)).toBe(40 * 60_000)
  })

  it('forgets the streak beyond the retention window (until + 2h)', () => {
    const key = marvisDeviceKey({ guid: GUID })
    const t0 = 1_000_000
    noteMarvisDeviceCooldown(key, t0)
    const late = t0 + 10 * 60_000 + MARVIS_DEVICE_STREAK_RETAIN_MS + 1
    expect(marvisDeviceCooldownRemaining(key, late)).toBe(0)
    expect(marvisDeviceRiskStreak(key, late)).toBe(0)
    expect(noteMarvisDeviceCooldown(key, late)).toBe(10 * 60_000)
  })

  it('only clears when the epoch still matches (in-flight success cannot cancel a new cooldown)', () => {
    const key = marvisDeviceKey({ guid: GUID })
    const t0 = 1_000_000
    const before = marvisDeviceCooldownEpoch(key)
    noteMarvisDeviceCooldown(key, t0)
    const epoch = marvisDeviceCooldownEpoch(key)
    expect(epoch).not.toBe(before)

    // 冷却触发前发出的请求，带着旧版本号回来：什么都不清。
    clearMarvisDeviceCooldown(key, before)
    expect(marvisDeviceRiskStreak(key, t0)).toBe(1)
    expect(marvisDeviceCooldownRemaining(key, t0)).toBe(10 * 60_000)

    // 到期后新发的请求带当前版本号：正常清零。
    const t1 = t0 + 11 * 60_000
    const fresh = marvisDeviceCooldownEpoch(key)
    expect(fresh).toBe(epoch)
    clearMarvisDeviceCooldown(key, fresh)
    expect(marvisDeviceRiskStreak(key, t1)).toBe(0)
  })
})

describe('the adapter refuses to hammer a cooled-down device', () => {
  it('cools the device on 4100404 and never tries the other account', async () => {
    const fetchCount = countFetch([riskResponse()])
    const adapter = adapterWith([makeAccount(1), makeAccount(2)])
    const error = await drain(adapter).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('冷却')
    /*
      文案是「整机等待」，不是「换个号再试」：冷却键是设备 guid，同一台机器上所有
      Marvis 账号共用它。这一条断言防的是文案退回去把用户推去做无用功。
    */
    expect((error as Error).message).toContain('整机等待')
    expect((error as Error).message).toContain('换号也没有用')
    expect((error as Error).message).not.toContain('换号重试')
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

  it('a stray success from an in-flight request cannot clear a newer cooldown', async () => {
    const key = marvisDeviceKey({ guid: GUID })
    let releaseA: ((response: Response) => void) | undefined
    let aStarted!: () => void
    const started = new Promise<void>((resolve) => { aStarted = resolve })
    let calls = 0
    vi.stubGlobal('fetch', async () => {
      calls += 1
      if (calls === 1) {
        aStarted()
        return await new Promise<Response>((resolve) => { releaseA = resolve })
      }
      return riskResponse()
    })

    // A 先发出（此时还没有任何冷却记录）。
    const a = drain(adapterWith([makeAccount(1)]))
    await started
    // B 在 A 在途时撞上 4100404，建立冷却。
    const bError = await drain(adapterWith([makeAccount(2)])).catch((caught: unknown) => caught)
    expect((bError as Error).message).toContain('冷却')
    expect(marvisDeviceRiskStreak(key)).toBe(1)

    // A 晚到成功：带着旧 epoch，不能清掉 B 刚建立的冷却与轮次。
    releaseA?.(okStream())
    await a
    expect(marvisDeviceRiskStreak(key)).toBe(1)
    expect(marvisDeviceCooldownRemaining(key)).toBeGreaterThan(0)
  })

  it('records the device cooldown when 4100404 arrives after streamed deltas', async () => {
    const key = marvisDeviceKey({ guid: GUID })
    const body = 'data: {"choices":[{"delta":{"content":"半截话"}}]}\n\n'
      + 'data: {"code":4100404,"msg":"请求被风控拦截"}\n\n'
    const fetchCount = countFetch([
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    ])
    const error = await drain(adapterWith([makeAccount(1)])).catch((caught: unknown) => caught)
    // 已经吐过 delta：不重试、按冷却抛错，但设备冷却必须记下来。
    expect((error as Error).message).toContain('冷却')
    expect(fetchCount()).toBe(1)
    expect(marvisDeviceRiskStreak(key)).toBe(1)
  })

  it('records the device cooldown for a first-frame 4100404 inside HTTP 200 too', async () => {
    const key = marvisDeviceKey({ guid: GUID })
    const body = 'data: {"code":4100404,"msg":"请求被风控拦截"}\n\n'
    const fetchCount = countFetch([
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    ])
    const error = await drain(adapterWith([makeAccount(1)])).catch((caught: unknown) => caught)
    expect((error as Error).message).toContain('冷却')
    expect(fetchCount()).toBe(1)
    expect(marvisDeviceRiskStreak(key)).toBe(1)
  })
})
