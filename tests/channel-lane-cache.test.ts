/**
 * R4h（F13）：渠道目录的临时失败不得被当作空目录按正常缓存。
 *
 * 契约（refactoring-roadmap.md R4h + architecture-audit.md F13 / E08）：
 *   - 成功的列表（包括真正的空表）按正常窗口复用；
 *   - 查询失败时本次返回空列表，但只做很短的重试窗口，上游恢复后下一次请求
 *     即可重新取数，不必等满正常窗口；
 *   - 失败期间不继续展示旧账号的模型；
 *   - 并发请求只发起一次查询。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createChannelLane } from '../src/channel-lane.ts'

function harness() {
  let now = 1_000_000
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  let failNext = false
  const calls: string[] = []
  let gate: Promise<void> | undefined
  const lane = createChannelLane({
    llm: {
      async listModels(channel: string) {
        calls.push(channel)
        if (gate !== undefined) await gate
        if (failNext) {
          failNext = false
          throw new Error('temporarily unavailable')
        }
        return [{ id: 'm1', name: 'M1' }]
      },
    },
    providers: () => ['ch'],
    toId: (channel, modelId) => `${channel}:${modelId}`,
  })
  return {
    lane, calls,
    advance: (ms: number) => { now += ms },
    fail: () => { failNext = true },
    hold: (p: Promise<void>) => { gate = p },
  }
}

describe('渠道目录缓存对失败的处理（R4h / F13）', () => {
  afterEach(() => vi.restoreAllMocks())

  it('失败的列表不按正常窗口缓存：上游恢复后很快重新取数', async () => {
    const h = harness()
    h.fail()
    expect(await h.lane.rows()).toEqual([])
    h.advance(2_500)
    expect(await h.lane.rows()).toHaveLength(1)
    expect(h.calls).toEqual(['ch', 'ch'])
  })

  it('失败后的短时间内不重复查询（避免刷新时反复打已知故障的渠道）', async () => {
    const h = harness()
    h.fail()
    await h.lane.rows()
    h.advance(500)
    expect(await h.lane.rows()).toEqual([])
    expect(h.calls).toEqual(['ch'])
  })

  it('成功的列表按正常窗口复用；并发请求只查询一次', async () => {
    const h = harness()
    let release!: () => void
    h.hold(new Promise<void>(resolve => { release = resolve }))
    const [a, b] = [h.lane.rows(), h.lane.rows()]
    release()
    expect((await a).length).toBe(1)
    expect((await b).length).toBe(1)
    expect(h.calls).toEqual(['ch'])
    h.advance(30_000)
    await h.lane.rows()
    expect(h.calls).toEqual(['ch'])
  })

  it('先成功后失败：失败时不再展示旧模型', async () => {
    const h = harness()
    expect(await h.lane.rows()).toHaveLength(1)
    h.advance(61_000)
    h.fail()
    expect(await h.lane.rows()).toEqual([])
  })

  it('成功的空表仍按正常窗口缓存，不按失败的重试窗口', async () => {
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const calls: string[] = []
    const lane = createChannelLane({
      llm: { async listModels(channel: string) { calls.push(channel); return [] } },
      providers: () => ['ch'],
      toId: (channel, modelId) => `${channel}:${modelId}`,
    })
    expect(await lane.rows()).toEqual([])
    now += 30_000
    expect(await lane.rows()).toEqual([])
    expect(calls).toEqual(['ch'])
  })

  it('渠道注销（失效）后立即重新取数，不再命中旧窗口', async () => {
    const h = harness()
    expect(await h.lane.rows()).toHaveLength(1)
    h.advance(1_000)
    h.lane.invalidate('ch')
    expect(await h.lane.rows()).toHaveLength(1)
    expect(h.calls).toEqual(['ch', 'ch'])
  })

  it('失效时仍在途的查询结果不回填缓存', async () => {
    const h = harness()
    let release!: () => void
    h.hold(new Promise<void>(resolve => { release = resolve }))
    const first = h.lane.rows()
    h.lane.invalidate('ch')
    release()
    expect((await first).length).toBe(1)
    expect(await h.lane.rows()).toHaveLength(1)
    expect(h.calls).toEqual(['ch', 'ch'])
  })

  it('失效后立即到达的新请求不复用失效前在途的旧查询', async () => {
    const h = harness()
    let release!: () => void
    h.hold(new Promise<void>(resolve => { release = resolve }))
    const stale = h.lane.rows()
    h.lane.invalidate('ch')
    h.hold(Promise.resolve())
    const fresh = h.lane.rows()
    release()
    expect((await stale).length).toBe(1)
    expect((await fresh).length).toBe(1)
    expect(h.calls).toEqual(['ch', 'ch'])
  })

  it('不带参数时失效全部渠道', async () => {
    const calls: string[] = []
    const lane = createChannelLane({
      llm: { async listModels(channel: string) { calls.push(channel); return [{ id: 'm', name: 'M' }] } },
      providers: () => ['a', 'b'],
      toId: (channel, modelId) => `${channel}:${modelId}`,
    })
    await lane.rows()
    lane.invalidate()
    await lane.rows()
    expect(calls).toEqual(['a', 'b', 'a', 'b'])
  })
})
