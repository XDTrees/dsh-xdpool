import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Config } from '../src/index.ts'
import {
  marvisDeviceCooldownRemaining,
  marvisDeviceKey,
  resetMarvisDeviceCooldownsForTest,
} from '../src/marvis-cooldown.ts'
import { MarvisHostAdapter, resetMarvisSchedulingStateForTest } from '../src/marvis-host-adapter.ts'
import { setMarvisBeaconLoaderForTesting, type MarvisAccount } from '../src/marvis-protocol.ts'
import {
  MARVIS_DEFAULT_FIRST_LINE,
  MarvisError,
  isTransientMarvisInvalidParameter,
  marvisChat,
} from '../src/marvis-upstream.ts'

/**
 * B3 Marvis 收口守卫（桶 3 `firstLine` 默认 off / `blocked` 兼容、facc00f uskey 门禁文案、20cee11 3000101 换号）。
 *
 * 全部走真实 `marvisChat` / `MarvisHostAdapter` + mock fetch 与假签名组件，不访问网络。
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

function makeAccount(n: number, guid = 'g'.repeat(32)): MarvisAccount {
  return {
    openid: `oid_${String(n)}`,
    accessToken: `at_${String(n)}`,
    refreshToken: `rt_${String(n)}`,
    loginType: n % 2 === 0 ? '2' : '1',
    guid,
    expiresAt: Date.now() + 3_600_000,
  }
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

const okStream = (): Response => new Response(
  'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  { status: 200, headers: { 'content-type': 'text/event-stream' } },
)
const jsonBody = (status: number, payload: Record<string, unknown>): Response => new Response(
  JSON.stringify(payload),
  { status, headers: { 'content-type': 'application/json' } },
)

beforeEach(() => {
  installFakeBeacon()
  resetMarvisDeviceCooldownsForTest()
  resetMarvisSchedulingStateForTest()
})

afterEach(() => {
  setMarvisBeaconLoaderForTesting(null)
  resetMarvisDeviceCooldownsForTest()
  resetMarvisSchedulingStateForTest()
  vi.unstubAllGlobals()
})

describe('桶 3 marvisFirstLineMode schema 与运行时兼容', () => {
  it('defaults to off, keeps blocked enum value as an alias, and rejects unknown modes', () => {
    expect(Config({}).marvisFirstLineMode).toBe('off')
    expect(Config({ marvisFirstLineMode: 'off' }).marvisFirstLineMode).toBe('off')
    expect(Config({ marvisFirstLineMode: 'blocked' }).marvisFirstLineMode).toBe('blocked')
    expect(Config({ marvisFirstLineMode: 'always' }).marvisFirstLineMode).toBe('always')
    expect(() => Config({ marvisFirstLineMode: 'retry-on-4100406' as never })).toThrow()
    expect(MARVIS_DEFAULT_FIRST_LINE.mode).toBe('off')
  })

  it('treats blocked identically to off on the wire (no rewrite, no resend)', async () => {
    const bodies: string[] = []
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      bodies.push(typeof init?.body === 'string' ? init.body : '')
      return jsonBody(403, { code: 4100406, msg: '非法请求' })
    })
    const base = {
      account: makeAccount(1),
      model: 'main-auto',
      messages: [{ role: 'user', content: 'hi' }],
      system: 'You are an AI agent powered by DeepSeek Harness.\nbe brief',
      signal: new AbortController().signal,
    }
    const offErr = await marvisChat({ ...base, firstLine: { mode: 'off', text: 'X' } }).catch((e: unknown) => e)
    const blockedErr = await marvisChat({ ...base, firstLine: { mode: 'blocked', text: 'X' } }).catch((e: unknown) => e)
    expect((offErr as Error).message).toBe((blockedErr as Error).message)
    expect(bodies).toHaveLength(2)
    expect(bodies[0]).toBe(bodies[1])
    const wire = JSON.parse(bodies[0]!) as { messages: { role: string }[] }
    expect(wire.messages.every(m => m.role === 'user')).toBe(true)
  })

  it('removes stale 4100406 resend / identity-word advice from client strings and locales', () => {
    const sectionSource = readFileSync(new URL('../src/client/ChannelPoolSection.tsx', import.meta.url), 'utf8')
    const localesSource = readFileSync(new URL('../src/client/locales.ts', import.meta.url), 'utf8')
    for (const stale of [
      '被上游拒绝时兜底重发',
      'Rewrite only when the upstream refuses',
      'rewrite only after a 4100406',
      '上游按「身份词」过滤',
    ]) {
      expect(sectionSource).not.toContain(stale)
      expect(localesSource).not.toContain(stale)
    }
    expect(localesSource).toContain("'channelpool.marvisFirstLineBlocked'")
  })
})

describe('facc00f: 4100404 文案点明 uskey 门禁，不误标普通 403', () => {
  it('names uskey 门禁 and无效补救方式 on 4100404 while keeping risk kind and device cooldown', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      calls.push(new Headers(init?.headers as HeadersInit | undefined).get('ual-access-openid') ?? '')
      return jsonBody(403, { code: 4100404, msg: '客户端通用错误:请求被风控拦截' })
    })
    const acc = makeAccount(1, '1'.repeat(32))
    const err = await drain(adapterWith([acc])).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(Error)
    expect((err as { code?: string }).code).toBe('PERMISSION')
    const message = (err as Error).message
    expect(message).toContain('4100404')
    expect(message).toContain('uskey 门禁')
    expect(message).toContain('换 IP')
    expect(message).toContain('换账号')
    expect(message).toContain('不会自动切换 uskey 生成方式重试')
    expect(message).not.toContain('本插件无法通过')
    expect(message).not.toContain('该渠道不可用')
    expect(calls).toEqual(['oid_1'])
    // 4100404 仍按设备记风控冷却（文案修改不改变冷却/换号语义）。
    expect(marvisDeviceCooldownRemaining(marvisDeviceKey(acc))).toBeGreaterThan(0)
  })

  it('does not tag an ordinary 403 without 4100404 with uskey 门禁 wording', async () => {
    vi.stubGlobal('fetch', async () => jsonBody(403, { msg: 'forbidden: scope denied by policy' }))
    const error = await marvisChat({
      account: makeAccount(1),
      model: 'main-auto',
      messages: [{ role: 'user', content: 'hi' }],
      signal: new AbortController().signal,
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(MarvisError)
    expect((error as MarvisError).kind).toBe('forbidden')
    expect((error as MarvisError).message).not.toContain('uskey 门禁')
  })
})

describe('20cee11: 3000101 瞬时参数抖动换号（不写冷却，不落入额度/登录终态）', () => {
  it('recognizes only business code 3000101 with invalid_request kind', () => {
    expect(isTransientMarvisInvalidParameter(new MarvisError('x', 400, '3000101', 'invalid_request'))).toBe(true)
    expect(isTransientMarvisInvalidParameter(new MarvisError('x', 400, '30001011', 'invalid_request'))).toBe(false)
    expect(isTransientMarvisInvalidParameter(new MarvisError('x', 400, '4130001', 'model_unavailable'))).toBe(false)
    expect(isTransientMarvisInvalidParameter(new MarvisError('x', 403, '3000101', 'risk'))).toBe(false)
    expect(isTransientMarvisInvalidParameter(new Error('3000101 invalid parameter'))).toBe(false)
  })

  it('rotates to the next account on 3000101 without marking cooldown and keeps the account healthy next turn', async () => {
    const openids: string[] = []
    const responses = [
      jsonBody(400, { code: 3000101, msg: 'invalid parameter' }),
      okStream(),
      okStream(),
    ]
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      openids.push(new Headers(init?.headers as HeadersInit | undefined).get('ual-access-openid') ?? '')
      const next = responses.shift()
      if (next === undefined) throw new Error('unexpected extra fetch')
      return next
    })
    const accounts = [makeAccount(1, '2'.repeat(32)), makeAccount(2, '2'.repeat(32))]
    const adapter = adapterWith(accounts)

    await drain(adapter)
    expect(openids).toEqual(['oid_1', 'oid_2'])

    // 第二轮优先使用的仍是第一个账号 —— 证明 3000101 没有给账号写冷却/配额耗尽/登录熔断，也没写设备退避。
    await drain(adapter)
    expect(openids).toEqual(['oid_1', 'oid_2', 'oid_1'])
    expect(marvisDeviceCooldownRemaining(marvisDeviceKey(accounts[0]!))).toBe(0)
  })

  it('throws the original INVALID_REQUEST error (not QUOTA/AUTH) after trying every account on 3000101', async () => {
    const openids: string[] = []
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      openids.push(new Headers(init?.headers as HeadersInit | undefined).get('ual-access-openid') ?? '')
      return jsonBody(400, { code: 3000101, msg: 'invalid parameter' })
    })
    const accounts = [makeAccount(1, '3'.repeat(32)), makeAccount(2, '3'.repeat(32))]
    const err = await drain(adapterWith(accounts)).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(Error)
    expect((err as { code?: string }).code).toBe('INVALID_REQUEST')
    expect((err as Error).message).toContain('3000101')
    expect(openids).toEqual(['oid_1', 'oid_2'])
    expect(marvisDeviceCooldownRemaining(marvisDeviceKey(accounts[0]!))).toBe(0)
  })

  it('keeps deterministic 400 codes on the original no-rotation path', async () => {
    for (const body of [
      { code: 3000102, msg: 'invalid parameter' },
      { code: 4130001, msg: 'model not found' },
    ]) {
      const openids: string[] = []
      vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
        openids.push(new Headers(init?.headers as HeadersInit | undefined).get('ual-access-openid') ?? '')
        return jsonBody(400, body)
      })
      const accounts = [makeAccount(1, '4'.repeat(32)), makeAccount(2, '4'.repeat(32))]
      const err = await drain(adapterWith(accounts)).catch((e: unknown) => e)

      expect((err as { code?: string }).code).toBe('INVALID_REQUEST')
      expect(openids).toEqual(['oid_1'])
      resetMarvisSchedulingStateForTest()
    }
  })
})
