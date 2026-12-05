/**
 * issue #231/#232：自动化的固定 800ms + 整点触发是一组机器指纹。
 * 这里守住抖动函数的两个契约：确定性 slot 偏移、base+jitter 间隔。
 */
import { describe, expect, it } from 'vitest'
import { PACING_ACCOUNT_DELAY_JITTER_MS, pacedDelay, slotMinuteOffset } from '../src/scheduler.ts'

describe('automation pacing', () => {
  it('slot 偏移由 slot 字符串确定，重启不变', () => {
    const a = slotMinuteOffset('2026-11-26T09')
    expect(slotMinuteOffset('2026-11-26T09')).toBe(a)
    expect(a).toBeGreaterThanOrEqual(0)
    expect(a).toBeLessThanOrEqual(59)
  })

  it('不同 slot 的偏移不同（打散整点）', () => {
    const slots = Array.from({ length: 12 }, (_, i) => `2026-11-26T${String(i + 1).padStart(2, '0')}`)
    const offsets = new Set(slots.map(slotMinuteOffset))
    expect(offsets.size).toBeGreaterThan(1)
  })

  it('带抖动的间隔落在 [base, base+jitter)', () => {
    const base = 100
    for (let i = 0; i < 30; i += 1) {
      const delay = pacedDelay(base)
      expect(delay).toBeGreaterThanOrEqual(base)
      expect(delay).toBeLessThan(base + PACING_ACCOUNT_DELAY_JITTER_MS)
    }
  })
})
