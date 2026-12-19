/**
 * #295 剩余 404：本地模式不得请求仅 Magpie 模式挂载的 /dsh-xdpool/magpie/status。
 * 先查始终存在的 GET /dsh-xdpool/mode，只有真实模式为 magpie 才探测状态接口。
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

describe('#295 Magpie 状态探测先问运行模式', () => {
  it('本地模式只请求 /mode，绝不请求 /magpie/status（不产生 404）', async () => {
    const f = fakeFetch(() => json({ ok: true, mode: 'local' }))
    const result = await probeMagpieStatus(false, f.fetcher)
    expect(result).toBeNull()
    expect(f.calls.map(call => call.url)).toEqual([POOL_MODE_PATH])
    expect(f.calls.some(call => call.url.includes(POOL_MAGPIE_STATUS_PATH))).toBe(false)
  })

  it('Magpie 模式才请求状态接口并返回信封', async () => {
    const f = fakeFetch(url => url === POOL_MODE_PATH
      ? json({ ok: true, mode: 'magpie' })
      : json({ ok: true, magpieMode: { paired: true, provider: 'magpie' } }))
    const result = await probeMagpieStatus(false, f.fetcher)
    expect(f.calls.map(call => call.url)).toEqual([POOL_MODE_PATH, POOL_MAGPIE_STATUS_PATH])
    expect(result?.ok).toBe(true)
    expect(result?.magpieMode).toEqual({ paired: true, provider: 'magpie' })
    expect(f.calls.every(call => call.init?.cache === 'no-store')).toBe(true)
  })

  it('强制刷新时状态请求带 refresh=1，模式探测不带', async () => {
    const f = fakeFetch(url => url === POOL_MODE_PATH ? json({ mode: 'magpie' }) : json({ ok: true, magpieMode: {} }))
    await probeMagpieStatus(true, f.fetcher)
    expect(f.calls[0]?.url).toBe(POOL_MODE_PATH)
    expect(f.calls[1]?.url).toBe(`${POOL_MAGPIE_STATUS_PATH}?refresh=1`)
  })

  it('模式接口不可用（旧宿主 / 404）返回 null，且不继续探测', async () => {
    const f = fakeFetch(() => json({ error: 'not found' }, 404))
    expect(await probeMagpieStatus(false, f.fetcher)).toBeNull()
    expect(f.calls).toHaveLength(1)
  })

  it('模式响应非法 JSON 返回 null，不抛错', async () => {
    const f = fakeFetch(() => new Response('not-json', { status: 200 }))
    expect(await probeMagpieStatus(false, f.fetcher)).toBeNull()
    expect(f.calls).toHaveLength(1)
  })

  it('Magpie 模式下状态接口 404 / 非法 JSON 返回 null', async () => {
    const notFound = fakeFetch(url => url === POOL_MODE_PATH ? json({ mode: 'magpie' }) : json({}, 404))
    expect(await probeMagpieStatus(false, notFound.fetcher)).toBeNull()
    expect(notFound.calls).toHaveLength(2)
    const badJson = fakeFetch(url => url === POOL_MODE_PATH ? json({ mode: 'magpie' }) : new Response('x', { status: 200 }))
    expect(await probeMagpieStatus(false, badJson.fetcher)).toBeNull()
  })

  it('网络异常原样抛出，交给组件既有 catch 回退', async () => {
    const f = fakeFetch(() => { throw new TypeError('fetch failed') })
    await expect(probeMagpieStatus(false, f.fetcher)).rejects.toThrow('fetch failed')
  })
})

describe('#295 两个 Magpie UI 入口都走受模式保护的探测', () => {
  const root = new URL('../src/client/', import.meta.url)
  for (const file of ['MagpieAwareCreditDot.tsx', 'MagpieAwareCard.tsx']) {
    it(`${file} 不再直接 fetch Magpie 状态接口`, () => {
      const source = readFileSync(new URL(file, root), 'utf8')
      expect(source).toContain('probeMagpieStatus(')
      expect(source).not.toContain('fetch(POOL_MAGPIE_STATUS_PATH')
      expect(source).not.toContain('fetch(url, { cache: \'no-store\' })')
      expect(source).not.toContain('POOL_MAGPIE_STATUS_PATH,')
    })
  }
})
