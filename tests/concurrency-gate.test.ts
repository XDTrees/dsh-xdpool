import { describe, expect, it } from 'vitest'
import { bodyBytesOf, ConcurrencyGate, PoolBusyError } from '../src/concurrency-gate.ts'

const tick = (ms = 0): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

describe('ConcurrencyGate · 账号在飞上限', () => {
  it('超过上限的请求排队，释放后按先来后到放行', async () => {
    const gate = new ConcurrencyGate({ accountLimit: 1 })
    const first = await gate.acquireAccountSlot('A')
    expect(gate.snapshot().accounts.A).toEqual({ active: 1, queued: 0 })

    let secondGot = false
    const second = gate.acquireAccountSlot('A').then(release => {
      secondGot = true
      return release
    })
    await tick(5)
    expect(secondGot).toBe(false)
    expect(gate.snapshot().accounts.A).toEqual({ active: 1, queued: 1 })

    first()
    const releaseSecond = await second
    expect(secondGot).toBe(true)
    expect(gate.snapshot().accounts.A).toEqual({ active: 1, queued: 0 })

    releaseSecond()
    expect(gate.snapshot().accounts.A).toEqual({ active: 0, queued: 0 })
  })

  it('释放函数幂等，重复调用不会把别人的位置吃掉', async () => {
    const gate = new ConcurrencyGate({ accountLimit: 2 })
    const a = await gate.acquireAccountSlot('A')
    const b = await gate.acquireAccountSlot('A')
    a()
    a()
    a()
    expect(gate.snapshot().accounts.A.active).toBe(1)
    b()
    expect(gate.snapshot().accounts.A.active).toBe(0)
  })

  it('不同账号互不影响', async () => {
    const gate = new ConcurrencyGate({ accountLimit: 1 })
    const a = await gate.acquireAccountSlot('A')
    const b = await gate.acquireAccountSlot('B')
    expect(gate.snapshot().accounts).toEqual({ A: { active: 1, queued: 0 }, B: { active: 1, queued: 0 } })
    a()
    b()
  })

  it('排队中被取消就退出队列，不留下幽灵位置', async () => {
    const gate = new ConcurrencyGate({ accountLimit: 1 })
    const release = await gate.acquireAccountSlot('A')
    const controller = new AbortController()
    const queued = gate.acquireAccountSlot('A', controller.signal)
    await tick(5)
    controller.abort()
    await expect(queued).rejects.toBeDefined()
    expect(gate.snapshot().accounts.A).toEqual({ active: 1, queued: 0 })
    release()
    expect(gate.snapshot().accounts.A).toEqual({ active: 0, queued: 0 })
  })
})

describe('ConcurrencyGate · 大请求单飞', () => {
  it('小请求不占位', async () => {
    const gate = new ConcurrencyGate({ bodyThreshold: 1000 })
    expect(await gate.acquireBodySlot(10)).toBeUndefined()
    expect(gate.snapshot().body).toEqual({ active: 0, queued: 0 })
  })

  it('大请求同时只放一个，第二个等释放才通过', async () => {
    const gate = new ConcurrencyGate({ bodyThreshold: 1000 })
    const release = await gate.acquireBodySlot(2000)
    expect(release).toBeTypeOf('function')

    let secondGot = false
    const second = gate.acquireBodySlot(2000).then(slot => {
      secondGot = true
      return slot
    })
    await tick(5)
    expect(secondGot).toBe(false)
    expect(gate.snapshot().body).toEqual({ active: 1, queued: 1 })

    release?.()
    const secondSlot = await second
    secondSlot?.()
    expect(gate.snapshot().body).toEqual({ active: 0, queued: 0 })
  })

  it('排队超时抛 PoolBusyError，调用方据此回 503', async () => {
    const gate = new ConcurrencyGate({ bodyThreshold: 1000 })
    const release = await gate.acquireBodySlot(2000)
    const busy = gate.acquireBodySlot(2000, undefined, 30)
    await expect(busy).rejects.toBeInstanceOf(PoolBusyError)
    await expect(busy).rejects.toMatchObject({ code: 'request_body_busy' })
    release?.()
  })

  it('体量估算：字符串按 UTF-8 字节、对象按 JSON、异常输入记 0', () => {
    expect(bodyBytesOf('中文')).toBe(6)
    expect(bodyBytesOf({ a: 1 })).toBe(7)
    expect(bodyBytesOf(undefined)).toBe(0)
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(bodyBytesOf(cyclic)).toBe(0)
  })
})
