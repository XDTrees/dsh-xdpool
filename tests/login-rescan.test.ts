/**
 * 登录成功后不热加载：lane 账号写进凭据目录了，插件池的内存列表却没重扫。
 *
 * 「登录通道」页只重读状态文档（`loadConnected()` / `loadOwn()`），而
 * `buddy` / `workbuddy` 的账号是插件池扫描本机凭据文件得来的 —— 不重扫，
 * 刚登上的账号要等重启 DSH 才出现。
 *
 * 所以：只有「登录 / 扫码 / 授权成功」且该渠道是 lane 时才发一次
 * `POST /dsh-xdpool/accounts/rescan`；页面挂载、普通刷新、非 lane 渠道登录
 * 一律不发。重扫失败也不能吞掉页面自己的刷新。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-dom', () => ({ createPortal: () => null }))

import { requestPoolRescan, rescanAfterSignIn } from '../src/client/ChannelsPage.tsx'
import { POOL_RESCAN_PATH } from '../src/status-paths.ts'

const page = readFileSync(new URL('../src/client/ChannelsPage.tsx', import.meta.url), 'utf8')

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const LANES = (provider: string): string | undefined =>
  provider === 'buddy' ? 'cn' : provider === 'workbuddy' ? 'global' : undefined

describe('登录成功后重扫插件池', () => {
  it('POSTs the rescan route once and reads the scanned account count', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      return jsonResponse({ accounts: 2 })
    }) as unknown as typeof fetch
    await expect(requestPoolRescan(fetchImpl)).resolves.toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(POOL_RESCAN_PATH)
    expect(calls[0]!.init?.method).toBe('POST')
    expect(calls[0]!.init?.credentials).toBe('same-origin')
  })

  it('turns a refused, malformed or unreachable rescan into false instead of throwing', async () => {
    const refused = (async () => jsonResponse({ error: 'origin-not-trusted' }, 403)) as unknown as typeof fetch
    await expect(requestPoolRescan(refused)).resolves.toBe(false)
    const malformed = (async () => jsonResponse({ ok: true })) as unknown as typeof fetch
    await expect(requestPoolRescan(malformed)).resolves.toBe(false)
    const broken = (async () => { throw new Error('network down') }) as unknown as typeof fetch
    await expect(requestPoolRescan(broken)).resolves.toBe(false)
  })

  it('rescans a lane before refreshing the page data', async () => {
    const order: string[] = []
    await expect(rescanAfterSignIn('buddy', {
      rescan: async () => { order.push('rescan'); return true },
      refresh: () => { order.push('refresh') },
      laneOf: LANES,
    })).resolves.toBe(true)
    expect(order).toEqual(['rescan', 'refresh'])
  })

  it('does not rescan (or refresh) for a channel that is not a lane', async () => {
    const rescan = vi.fn(async () => true)
    const refresh = vi.fn()
    await expect(rescanAfterSignIn('trae', { rescan, refresh, laneOf: LANES })).resolves.toBe(false)
    expect(rescan).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('still refreshes when the rescan fails or throws', async () => {
    const refresh = vi.fn()
    await expect(rescanAfterSignIn('workbuddy', {
      rescan: async () => false,
      refresh,
      laneOf: LANES,
    })).resolves.toBe(false)
    expect(refresh).toHaveBeenCalledTimes(1)
    const throwing = vi.fn()
    await expect(rescanAfterSignIn('buddy', {
      rescan: async () => { throw new Error('boom') },
      refresh: throwing,
      laneOf: LANES,
    })).resolves.toBe(false)
    expect(throwing).toHaveBeenCalledTimes(1)
  })
})

describe('重扫只挂在登录成功这条路上', () => {
  it('reuses the route constant instead of a hard-coded path', () => {
    expect(page).toContain('POOL_RESCAN_PATH,')
    expect(page).not.toContain("'/dsh-xdpool/accounts/rescan'")
    expect(page).not.toContain('"/dsh-xdpool/accounts/rescan"')
  })

  it('never rescans on mount or on an ordinary refresh', () => {
    const refresh = page.slice(
      page.indexOf('const refresh = useCallback((): void => {'),
      page.indexOf('useEffect(() => {', page.indexOf('const refresh = useCallback((): void => {')),
    )
    expect(refresh).not.toContain('requestPoolRescan')
    expect(refresh).not.toContain('POOL_RESCAN_PATH')
    const mount = page.slice(
      page.indexOf('void load(controller.signal)'),
      page.indexOf('return () => { controller.abort() }'),
    )
    expect(mount).not.toContain('requestPoolRescan')
    expect(mount).not.toContain('POOL_RESCAN_PATH')
  })

  it('hooks the rescan into the single sign-in success funnel, gated on the lane', () => {
    const body = page.slice(page.indexOf('const finishDone = useCallback'), page.indexOf('const fail = useCallback'))
    const lane = body.indexOf('laneRegionOf(channelId) === undefined')
    const rescan = body.indexOf('rescanAfterSignIn(channelId, {')
    expect(lane).toBeGreaterThan(-1)
    expect(rescan).toBeGreaterThan(lane)
    expect(body.slice(lane, rescan)).toContain('finish()')
    expect(body).toContain('rescan: () => requestPoolRescan()')
    expect(body).toContain('rescanRunning.current')
  })

  it('keeps one rescan in flight for concurrent sign-ins', () => {
    const body = page.slice(page.indexOf('const finishDone = useCallback'), page.indexOf('const fail = useCallback'))
    expect(body).toContain('rescanRunning.current = true')
    expect(body).toContain('rescanRunning.current = false')
    expect(page).toContain('const rescanRunning = useRef(false)')
  })
})
