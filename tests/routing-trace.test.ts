/**
 * 实时路由轨迹（阶段 A4 实时视图）：环形缓冲 + 只留摘要不漏凭据。
 */
import { describe, expect, it } from 'vitest'
import { latestDecisionSeq, recentDecisions, recordDecision } from '../src/routing-trace.ts'

describe('routing trace', () => {
  it('记录后能读回，新的在前，seq 递增', () => {
    const before = latestDecisionSeq()
    recordDecision({ model: 'group:fast', servedBy: 'm1', steps: [{ member: 'm2', outcome: 'skipped', kind: 'soft_rate', status: 429 }, { member: 'm1', outcome: 'served' }] })
    recordDecision({ model: 'm3', steps: [{ member: 'm3', outcome: 'served' }] })
    const recent = recentDecisions(2)
    expect(recent[0]?.model).toBe('m3')
    expect(recent[1]?.model).toBe('group:fast')
    expect(latestDecisionSeq()).toBe(before + 2)
    expect(recent[1]?.steps[1]).toMatchObject({ member: 'm1', outcome: 'served' })
  })

  it('环形缓冲有上限，limit 生效', () => {
    for (let i = 0; i < 40; i += 1) recordDecision({ model: `m${i}`, steps: [] })
    expect(recentDecisions(8)).toHaveLength(8)
    expect(recentDecisions(100).length).toBeLessThanOrEqual(24)
    expect(recentDecisions(0)).toEqual([])
  })
})
