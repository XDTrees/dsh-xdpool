/**
 * 路由组数据模型 + 策略（阶段 B2/B3）：成员解析、校验、席位排序、fail-open。
 */
import { describe, expect, it } from 'vitest'
import {
  applyGroupStrategy, cheapestOrder, freeFirstOrder, groupModelId, identityOrder,
  normalizeGroup, normalizeGroups, parseGroupMember, smartOrder, validateGroup,
} from '../src/group-routing.ts'

describe('parseGroupMember', () => {
  it('解析 provider/model、effort、account、嵌套组', () => {
    expect(parseGroupMember('accio/deepseek-v4-flash')).toMatchObject({
      modelId: 'accio/deepseek-v4-flash',
    })
    expect(parseGroupMember('accio/model:high')).toMatchObject({
      modelId: 'accio/model', effort: 'high',
    })
    expect(parseGroupMember('accio/model:high#acc-1')).toMatchObject({
      modelId: 'accio/model', effort: 'high', account: 'acc-1',
    })
    expect(parseGroupMember('group:fast')).toMatchObject({ nestedGroup: 'fast' })
    expect(parseGroupMember('group/smart')).toMatchObject({ nestedGroup: 'smart' })
  })

  it('channel 模型 id 里的冒号不当作 effort', () => {
    const parsed = parseGroupMember('trae:doubao-seed')
    expect(parsed?.modelId).toBe('trae:doubao-seed')
    expect(parsed?.effort).toBeUndefined()
  })

  it('空串和空嵌套组返回 undefined', () => {
    expect(parseGroupMember('')).toBeUndefined()
    expect(parseGroupMember('group:')).toBeUndefined()
  })
})

describe('normalizeGroup / normalizeGroups', () => {
  it('去空去重，损坏字段取安全默认', () => {
    const g = normalizeGroup({
      id: ' fast ', name: '', members: ['a', ' ', 'a', 42, 'b'],
      strategy: 'bogus', off: 'not-array', enabled: 'false',
    })
    expect(g).toMatchObject({ id: 'fast', name: 'fast', members: ['a', 'b'] })
    expect(g?.strategy).toBeUndefined()
    expect(g?.off).toBeUndefined()
    expect(g?.enabled).toBeUndefined()
  })

  it('数组按 id 去重，跳过坏项', () => {
    const groups = normalizeGroups([{ id: 'a', members: ['x'] }, { id: 'a', members: ['y'] }, null, { members: [] }, { id: 'b', members: ['z'] }])
    expect(groups.map(g => g.id)).toEqual(['a', 'b'])
  })

  it('对外虚拟模型 id', () => {
    expect(groupModelId({ id: 'fast', name: 'fast', members: ['a'] })).toBe('group:fast')
  })
})

describe('validateGroup', () => {
  it('拒绝空成员与全关', () => {
    expect(validateGroup({ id: 'g', name: 'g', members: [] }, [])).toContain('要有一个')
    expect(validateGroup({ id: 'g', name: 'g', members: ['a'], off: ['a'] }, [])).toContain('关掉')
  })

  it('拒绝嵌套环', () => {
    const a = { id: 'a', name: 'a', members: ['group:b'] }
    const b = { id: 'b', name: 'b', members: ['group:a'] }
    expect(validateGroup(a, [a, b])).toContain('循环')
  })

  it('合法组返回 undefined', () => {
    const a = { id: 'a', name: 'a', members: ['m1', 'group:b'] }
    const b = { id: 'b', name: 'b', members: ['m2'] }
    expect(validateGroup(a, [a, b])).toBeUndefined()
  })
})

describe('策略排序', () => {
  const seats = [
    { key: 'fresh', renewsInMs: 5000, used: 0.1, cost: 10, free: false },
    { key: 'soon', renewsInMs: 1000, used: 0.5, cost: 2, free: true },
    { key: 'spent', renewsInMs: 100, used: 1, cost: 1, free: true },
  ]

  it('smart：未用尽的按最早续期，用尽的沉底', () => {
    expect(smartOrder(seats).map(i => seats[i]!.key)).toEqual(['soon', 'fresh', 'spent'])
  })

  it('cheapest：价格升序', () => {
    expect(cheapestOrder(seats).map(i => seats[i]!.key)).toEqual(['spent', 'soon', 'fresh'])
  })

  it('free-first：免费可用优先', () => {
    expect(freeFirstOrder(seats).map(i => seats[i]!.key)[0]).toBe('soon')
  })

  it('ordered：原序', () => {
    expect(identityOrder(seats)).toEqual([0, 1, 2])
  })

  it('applyGroupStrategy 对未知/抛错策略 fail-open', () => {
    const out = applyGroupStrategy('smart', seats)
    expect(out.map(s => s.key)).toEqual(['soon', 'fresh', 'spent'])
    // 非策略名（运行时脏数据）走 smart 兜底，不抛
    expect(applyGroupStrategy('bogus' as never, seats)).toHaveLength(3)
  })
})
