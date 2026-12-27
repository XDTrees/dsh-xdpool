/**
 * `xd apixd` 的分组车道生命周期。
 *
 * 每个分组是一个 provider + 一个 loopback shim，所以"多建一个"和"少关一个"
 * 都会长期占着端口：前者每次设置应用泄漏一个监听器，后者让一个 Key 已经被删掉
 * 的分组继续挂在选择器里。这里把两条规则钉住。
 */
import { describe, expect, it } from 'vitest'
import { reconcileApixdLanes, type ApixdLane } from '../src/apixd-lanes.ts'

interface TestLane extends ApixdLane {
  groupId: number
  released: boolean
}

function factory(created: number[]): (groupId: number) => TestLane {
  return groupId => {
    created.push(groupId)
    const lane: TestLane = {
      groupId,
      released: false,
      release: () => { lane.released = true },
    }
    return lane
  }
}

describe('reconciling the per-group lanes', () => {
  it('opens each bound group once and keeps it across later passes', () => {
    const lanes = new Map<number, TestLane>()
    const created: number[] = []
    const first = reconcileApixdLanes(lanes, [92, 91], factory(created))
    expect(first.added).toEqual([91, 92])
    expect(created).toEqual([92, 91])

    // A second pass with the same set must not touch the listeners — that is the
    // port leak this function exists to prevent.
    const again = reconcileApixdLanes(lanes, [91, 92], factory(created))
    expect(again).toEqual({ added: [], removed: [] })
    expect(created).toHaveLength(2)
    expect([...lanes.values()].every(lane => !lane.released)).toBe(true)
  })

  it('closes only the group whose key went away', () => {
    const lanes = new Map<number, TestLane>()
    const created: number[] = []
    const open = factory(created)
    reconcileApixdLanes(lanes, [91, 92], open)
    const paid = lanes.get(92)

    const diff = reconcileApixdLanes(lanes, [91], open)
    expect(diff.removed).toEqual([92])
    // The retired lane's shim is closed; the surviving one is untouched.
    expect(paid?.released).toBe(true)
    expect(lanes.get(91)?.released).toBe(false)
    expect([...lanes.keys()]).toEqual([91])
  })

  it('closes every lane when the account signs out', () => {
    const lanes = new Map<number, TestLane>()
    const open = factory([])
    reconcileApixdLanes(lanes, [91, 92, 93], open)
    const diff = reconcileApixdLanes(lanes, [], open)
    expect(diff.removed).toEqual([91, 92, 93])
    expect(lanes.size).toBe(0)
  })

  it('keeps the other lanes when one group cannot be created', () => {
    const lanes = new Map<number, TestLane>()
    const created: number[] = []
    const open = factory(created)
    const diff = reconcileApixdLanes(lanes, [91, 92], groupId => (groupId === 92 ? undefined : open(groupId)))
    expect(diff.added).toEqual([91])
    expect([...lanes.keys()]).toEqual([91])
  })
})
