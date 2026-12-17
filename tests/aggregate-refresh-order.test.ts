/**
 * R4b（F07）：并发刷新时，晚到的旧结果不得覆盖已发布的新快照。
 *
 * 契约（refactoring-roadmap.md R4b + architecture-audit.md F07 / E04）：
 *   - 两次刷新读到不同配置，先发起的读取较慢、后发起的较快：后发起的先发布；
 *   - 先发起的那次随后完成时，目录仍保持后发起的结果，且不为旧结果发通知；
 *   - 单次刷新的既有行为不变。
 */
import { describe, expect, it, vi } from 'vitest'
import { AggregateCatalog } from '../src/aggregate.ts'
import type { WorkBuddyModelInfo } from '../src/catalog.ts'
import type { AggregateStore } from '../src/store.ts'

const small: WorkBuddyModelInfo = { id: 'hy3', name: 'HY3', contextWindow: 192_000, maxOutputTokens: 8_192, supportsImages: false }
const large: WorkBuddyModelInfo = { id: 'hy4', name: 'HY4', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true }

const storeWith = (members: readonly string[]): AggregateStore => ({
  version: 1,
  enabled: true,
  providers: {},
  groups: [{ id: 'g', name: '组', members: [...members], strategy: 'round-robin', enabled: true }],
})

describe('并发刷新的发布次序（R4b / F07）', () => {
  it('晚到的旧刷新不覆盖已发布的新快照', async () => {
    let releaseOld!: () => void
    const oldRead = new Promise<void>(resolve => { releaseOld = resolve })
    let calls = 0
    const catalog = new AggregateCatalog(async () => {
      calls += 1
      if (calls === 1) {
        await oldRead
        return storeWith(['hy3'])
      }
      return storeWith(['hy4'])
    }, () => [small, large])
    const listener = vi.fn()
    catalog.onChange(listener)

    const older = catalog.refresh()
    const newer = catalog.refresh()
    await newer
    expect(catalog.findCombo('group:g')?.contextWindow).toBe(1_000_000)
    expect(listener).toHaveBeenCalledTimes(1)

    releaseOld()
    await older
    expect(catalog.findCombo('group:g')?.contextWindow).toBe(1_000_000)
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('较新的刷新失败时，较早的成功结果也被丢弃，目录保留上一次发布的快照', async () => {
    let releaseOld!: () => void
    const oldRead = new Promise<void>(resolve => { releaseOld = resolve })
    let calls = 0
    const catalog = new AggregateCatalog(async () => {
      calls += 1
      if (calls === 1) return storeWith(['hy4'])
      if (calls === 2) {
        await oldRead
        return storeWith(['hy3'])
      }
      throw new Error('read failed')
    }, () => [small, large])
    await catalog.refresh()
    const older = catalog.refresh()
    await expect(catalog.refresh()).rejects.toThrow('read failed')
    releaseOld()
    await older
    expect(catalog.findCombo('group:g')?.contextWindow).toBe(1_000_000)
  })
})
