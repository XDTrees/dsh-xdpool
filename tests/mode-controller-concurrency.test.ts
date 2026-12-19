/**
 * P1 并发竞态：switchTo 的准入必须在任何挂载动作之前。
 *
 * 反例（修复前）：失去实例后 activeMode 仍是 local、activeLane 为 undefined。
 * 一次 local→magpie 的切换正在进行（probe 挂在闸门上，switching=true），此时
 * 再来一个「切到 local」——它命中同模式恢复分支，看到 activeLane 为空便直接
 * mountLane('local')，与正在进行的切换交错，导致两个实例同时存在。
 *
 * 修复后：switching 检查前移到最前，同模式恢复也在切换锁内执行，并发请求
 * 只能拿到 busy。
 */
import { describe, expect, it } from 'vitest'
import { createModeController, type RunMode } from '../src/backend/mode-controller.ts'

function harness() {
  const mounts: RunMode[] = []
  const disposed: RunMode[] = []
  let failures: RunMode[] = []
  let holdProbe = false
  let releaseProbe: (() => void) | undefined

  const controller = createModeController({
    initialMode: 'local',
    getControlUrl: () => undefined,
    probeMagpie: async () => {
      if (holdProbe) {
        await new Promise<void>(resolve => { releaseProbe = resolve })
      }
      return { online: true, paired: true, reason: '' }
    },
    mountLane: (mode: RunMode) => {
      if (failures[0] === mode) {
        failures.shift()
        throw new Error(`simulated ${mode} mount error`)
      }
      mounts.push(mode)
      return { dispose: () => { disposed.push(mode) } }
    },
  })
  controller.start()
  return {
    controller,
    mounts,
    disposed,
    failNext: (modes: RunMode[]) => { failures = [...modes] },
    holdProbe: () => { holdProbe = true },
    releaseProbe: () => { releaseProbe?.() },
  }
}

/** 让已发起的 promise 推进到它的第一个 await 之后。 */
const flush = async (): Promise<void> => { await new Promise<void>(resolve => setTimeout(resolve, 5)) }

describe('模式切换的并发准入（P1）', () => {
  it('切换进行中时同模式恢复被拒绝为 busy，不会挂载第二个实例', async () => {
    const h = harness()
    try {
      // 制造双失败：实例消失，模式仍是 local
      h.failNext(['magpie', 'local'])
      const failed = await h.controller.switchTo('magpie')
      expect(failed.ok).toBe(false)
      expect(h.controller.mode).toBe('local')
      const before = h.mounts.filter(mode => mode === 'local').length

      // 下一次切换卡在 probe 上
      h.holdProbe()
      const switching = h.controller.switchTo('magpie')
      await flush()

      const same = await h.controller.switchTo('local')
      expect(same.ok).toBe(false)
      expect(same.error?.code).toBe('busy')

      h.releaseProbe()
      await switching
      // 同模式请求没有挂载 local
      expect(h.mounts.filter(mode => mode === 'local')).toHaveLength(before)
    } finally { h.controller.dispose() }
  })

  it('切换进行中时反向切换被拒绝为 busy', async () => {
    const h = harness()
    try {
      h.holdProbe()
      const forward = h.controller.switchTo('magpie')
      await flush()
      const back = await h.controller.switchTo('local')
      expect(back.ok).toBe(false)
      expect(back.error?.code).toBe('busy')
      h.releaseProbe()
      const result = await forward
      expect(result.ok).toBe(true)
      expect(h.controller.mode).toBe('magpie')
    } finally { h.controller.dispose() }
  })

  it('两次并发的同模式恢复只有一个真正执行', async () => {
    const h = harness()
    try {
      h.failNext(['magpie', 'local'])
      await h.controller.switchTo('magpie')
      const before = h.mounts.filter(mode => mode === 'local').length

      const first = h.controller.switchTo('local')
      const second = await h.controller.switchTo('local')
      expect(second.ok).toBe(false)
      expect(second.error?.code).toBe('busy')

      const result = await first
      expect(result.ok).toBe(true)
      expect(result.unchanged).toBeUndefined()
      expect(h.mounts.filter(mode => mode === 'local')).toHaveLength(before + 1)
    } finally { h.controller.dispose() }
  })
})
