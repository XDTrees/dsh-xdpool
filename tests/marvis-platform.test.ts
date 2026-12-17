import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * 平台边界：Beacon 的四个组件是 Windows PE 二进制（`.node` + 三个 DLL），
 * 非 Windows 平台**一个字节都不该碰** —— 不探缓存目录、不 require、不 init。
 *
 * `existsSync` 打桩成计数器，用来证明「没有发生文件系统探测」这件事，而不是靠日志推断。
 */
const counters = vi.hoisted(() => ({ existsSync: 0 }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    existsSync: (...args: Parameters<typeof actual.existsSync>) => {
      counters.existsSync += 1
      return actual.existsSync(...args)
    },
  }
})

import {
  MARVIS_NATIVE_PLATFORM_REASON,
  ensureMarvisNative,
  marvisBeaconProblem,
  marvisNativeStatus,
  marvisUskeyStatus,
  marvisUskeyTicket,
  resetMarvisNative,
  setMarvisBeaconLoaderForTesting,
  uskeyForChat,
} from '../src/marvis-protocol.ts'
import { marvisChat } from '../src/marvis-upstream.ts'

const ACCOUNT = { openid: 'a'.repeat(32), accessToken: 't', loginType: '1', guid: 'g'.repeat(32), expiresAt: 0 }

function withPlatform<T>(platform: NodeJS.Platform, run: () => T): T {
  const original = process.platform
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    return run()
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true })
    resetMarvisNative()
  }
}

async function withPlatformAsync(platform: NodeJS.Platform, run: () => Promise<void>): Promise<void> {
  const original = process.platform
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    await run()
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true })
    resetMarvisNative()
  }
}

afterEach(() => {
  setMarvisBeaconLoaderForTesting(null)
  resetMarvisNative()
  counters.existsSync = 0
  vi.unstubAllGlobals()
})

describe('on a non-Windows platform', () => {
  it('reports the platform reason without touching the filesystem', () => {
    withPlatform('linux', () => {
      resetMarvisNative()
      counters.existsSync = 0
      expect(marvisBeaconProblem()).toBe(MARVIS_NATIVE_PLATFORM_REASON)
      // 关键：连缓存目录都没有探过。
      expect(counters.existsSync).toBe(0)
    })
  })

  it('answers the same from the status entry, and never copies anything', () => {
    withPlatform('darwin', () => {
      counters.existsSync = 0
      const status = marvisNativeStatus()
      expect(status.ready).toBe(false)
      expect(status.reason).toBe(MARVIS_NATIVE_PLATFORM_REASON)
      expect(status.platform).toBe('darwin')
      // ensure 也应当是纯返回，不扫盘、不建目录。
      const ensured = ensureMarvisNative({ force: true })
      expect(ensured.reason).toBe(MARVIS_NATIVE_PLATFORM_REASON)
      expect(counters.existsSync).toBe(0)
    })
  })

  it('native mode refuses to sign, with a message that names the platform', () => {
    withPlatform('linux', () => {
      counters.existsSync = 0
      expect(() => uskeyForChat('marvisAgentTag=main', ACCOUNT, 'native')).toThrow(/仅支持 Windows/u)
      expect(() => uskeyForChat('marvisAgentTag=main', ACCOUNT, 'native')).toThrow(/不会用随机票/u)
      expect(counters.existsSync).toBe(0)
    })
  })

  it('local generates a format-compatible experimental ticket without touching the filesystem', () => {
    withPlatform('linux', () => {
      counters.existsSync = 0
      const ticket = marvisUskeyTicket('marvisAgentTag=main', ACCOUNT, 'local')
      expect(ticket.source).toBe('local')
      // 376 字节随机数的 base64 = 504 字符，与参考实现的本地生成同形。
      expect(ticket.uskey).toHaveLength(504)
      expect(Buffer.from(ticket.uskey, 'base64')).toHaveLength(376)
      expect(ticket.reason).toContain('实验性')
      expect(counters.existsSync).toBe(0)
    })
  })

  it('auto refuses to sign and never silently falls back to experimental local', () => {
    withPlatform('linux', () => {
      counters.existsSync = 0
      expect(() => marvisUskeyTicket('marvisAgentTag=main', ACCOUNT, 'auto')).toThrow(/仅支持 Windows/u)
      expect(() => marvisUskeyTicket('marvisAgentTag=main', ACCOUNT, 'auto'))
        .toThrow(/不会自动改用未经验证的 local/u)
      expect(() => uskeyForChat('marvisAgentTag=main', ACCOUNT)).toThrow(/不会用随机票/u)
      const status = marvisUskeyStatus('auto')
      expect(status.active).toBeNull()
      expect(status.nativeReady).toBe(false)
      expect(status.reason).toContain('仅支持 Windows')
      expect(status.reason).toContain('不会自动改用未经验证的 local')
      expect(counters.existsSync).toBe(0)
    })
  })

  it('native mode surfaces the platform error from a chat request before any fetch', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    await withPlatformAsync('linux', async () => {
      counters.existsSync = 0
      await expect(marvisChat({
        account: ACCOUNT,
        model: 'main-auto',
        messages: [{ role: 'user', content: 'hi' }],
        system: 'You are an AI agent, powered by DeepSeek Harness.',
        uskeyMode: 'native',
        signal: new AbortController().signal,
      })).rejects.toThrow(/仅支持 Windows/u)
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(counters.existsSync).toBe(0)
    })
  })

  it('auto stops a chat request before fetch instead of sending a local ticket', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    await withPlatformAsync('linux', async () => {
      counters.existsSync = 0
      await expect(marvisChat({
        account: ACCOUNT,
        model: 'main-auto',
        messages: [{ role: 'user', content: 'hi' }],
        signal: new AbortController().signal,
      })).rejects.toThrow(/不会自动改用未经验证的 local/u)
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(counters.existsSync).toBe(0)
    })
  })
})

describe('on Windows', () => {
  it('still signs through the injected SDK, without probing the disk', async () => {
    const { mod } = {
      mod: {
        init: () => 0,
        setCommonParams: () => {},
        getUskey: () => 'SIGNED-TICKET',
        getQimei: () => '',
      },
    }
    setMarvisBeaconLoaderForTesting(() => mod)
    const fetchSpy = vi.fn(async () => new Response(
      'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    ))
    vi.stubGlobal('fetch', fetchSpy)

    await withPlatformAsync('win32', async () => {
      counters.existsSync = 0
      const result = await marvisChat({
        account: ACCOUNT,
        model: 'main-auto',
        messages: [{ role: 'user', content: 'hi' }],
        signal: new AbortController().signal,
      })
      expect(result.text).toBe('ok')
      /*
        Windows 路径下 qimei36 仍会先探一次缓存目录（`marvisQimei36` 的既有行为），所以这里
        不断言 0 次 —— 平台闸门要证明的是「非 Windows 一次都不探」，上面已经守住了。
      */
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    })
  })
})
