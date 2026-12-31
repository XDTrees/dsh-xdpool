/**
 * #295 404 修复（P2 新契约）：桥状态/配对/只读快照路由常驻根作用域，本地模式也可直接探测。
 * 不再要求先命中 `mode === 'magpie'` 才允许访问状态接口。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { probeMagpieStatus } from '../src/client/magpie-status-probe.ts'
import { POOL_MAGPIE_STATUS_PATH, POOL_MODE_PATH } from '../src/status-paths.ts'

function fakeFetch(handler: (url: string, init?: { cache?: string }) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init?: { cache?: string } }> = []
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, ...(init === undefined ? {} : { init: { cache: init.cache as string | undefined } }) })
    return await handler(url, init as { cache?: string } | undefined)
  }) as unknown as typeof fetch
  return { calls, fetcher }
}

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

describe('P2 #295 常驻桥状态路由探测', () => {
  it('本地模式直接请求常驻 /magpie/status（由根路由 200 应答，绝不返回 404）', async () => {
    const f = fakeFetch(url => url === POOL_MAGPIE_STATUS_PATH
      ? json({ ok: true, mode: 'local', bridgeOnline: true, paired: false, magpieMode: { controlUrl: 'http://127.0.0.1:3477', manageUrl: 'http://127.0.0.1:3477' } })
      : json({ error: 'not found' }, 404))
    const result = await probeMagpieStatus(false, f.fetcher)
    expect(f.calls.map(call => call.url)).toEqual([POOL_MAGPIE_STATUS_PATH])
    expect(result?.ok).toBe(true)
    expect(result?.mode).toBe('local')
  })

  it('Magpie 模型 lane 下同样复用同一常驻状态接口（不依赖模型 lane 挂载）', async () => {
    const f = fakeFetch(() => json({ ok: true, mode: 'magpie', magpieMode: { paired: true } }))
    const result = await probeMagpieStatus(false, f.fetcher)
    expect(result?.ok).toBe(true)
    expect(result?.magpieMode).toEqual({ paired: true })
    expect(f.calls.every(call => call.init?.cache === 'no-store')).toBe(true)
  })

  it('强制刷新时状态请求带 refresh=1', async () => {
    const f = fakeFetch(() => json({ ok: true, magpieMode: {} }))
    await probeMagpieStatus(true, f.fetcher)
    expect(f.calls.map(c => c.url)).toEqual([`${POOL_MAGPIE_STATUS_PATH}?refresh=1`])
  })

  it('旧宿主若仍 404 / 返回非法 JSON 则优雅返回 null，不抛错', async () => {
    const notFound = fakeFetch(() => json({ error: 'not found' }, 404))
    expect(await probeMagpieStatus(false, notFound.fetcher)).toBeNull()
    const badJson = fakeFetch(() => new Response('x', { status: 200 }))
    expect(await probeMagpieStatus(false, badJson.fetcher)).toBeNull()
  })

  it('网络异常原样抛出，交给组件既有 catch 回退', async () => {
    const f = fakeFetch(() => { throw new TypeError('fetch failed') })
    await expect(probeMagpieStatus(false, f.fetcher)).rejects.toThrow('fetch failed')
  })
})

describe('P1 #7 状态入口统一订阅 BridgeSnapshotStore（不各自重复探测）', () => {
  const root = new URL('../src/client/', import.meta.url)
  for (const file of ['MagpieAwareCreditDot.tsx', 'MagpieAwareCard.tsx']) {
    it(`${file} 订阅共享 BridgeSnapshotStore，不再自行 probeMagpieStatus 或裸 fetch 状态 URL`, () => {
      const source = readFileSync(new URL(file, root), 'utf8')
      expect(source).toContain('useBridgeSnapshotStore(')
      expect(source).not.toContain('probeMagpieStatus(')
      expect(source).not.toContain('fetch(POOL_MAGPIE_STATUS_PATH')
      expect(source).not.toContain('POOL_MAGPIE_STATUS_PATH,')
    })
  }
  it('status-paths 常量不再与 mode 路由混为同一地址', () => {
    expect(POOL_MAGPIE_STATUS_PATH).not.toBe(POOL_MODE_PATH)
  })
})
