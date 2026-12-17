/**
 * R3d（F06）：模式切换失败时回执必须与运行实例一致。
 *
 * 契约（refactoring-roadmap.md R3d + architecture-audit.md F06 / E06）：
 *   - 目标挂载失败、原模式重挂也失败时，不得宣称“已回滚”；回执说明当前没有
 *     运行中的实例，mode 仍是原模式（重试的目标）；
 *   - 失去实例后，再选同一模式不能短路成 unchanged：必须尝试重挂，成功即恢复，
 *     仍失败则如实报错；
 *   - 单次挂载失败、原模式重挂成功的既有行为不变（真正回滚）；
 *   - local/magpie、离线、未配对、忙碌的既有语义不变。
 */
import { describe, expect, it, vi } from 'vitest'
import { createModeController, READY_TIMEOUT_MS, type RunMode } from '../src/backend/mode-controller.ts'

function harness(failPlan: ('magpie' | 'local')[] = []) {
  const events: string[] = []
  const failures = [...failPlan]
  const controller = createModeController({
    initialMode: 'magpie',
    getControlUrl: () => 'http://127.0.0.1:3477',
    probeMagpie: async () => ({ online: true, paired: true, reason: '' }),
    mountLane: (mode: RunMode) => {
      if (failures[0] === mode) {
        failures.shift()
        events.push(`fail:${mode}`)
        throw new Error(`simulated ${mode} mount error`)
      }
      events.push(`mount:${mode}`)
      return { dispose: () => { events.push(`dispose:${mode}`) } }
    },
  })
  controller.start()
  return { controller, events }
}

describe('模式控制器：失败回执与实例一致（R3d / F06）', () => {
  it('对照：目标挂载失败、原模式重挂成功 → 真正回滚', async () => {
    const { controller, events } = harness(['local'])
    try {
      const result = await controller.switchTo('local')
      expect(result.ok).toBe(false)
      expect(result.mode).toBe('magpie')
      expect(result.error?.message).toContain('已回滚')
      expect(controller.mode).toBe('magpie')
      expect(events).toEqual(['mount:magpie', 'dispose:magpie', 'fail:local', 'mount:magpie'])
    } finally { controller.dispose() }
  })

  it('目标与原模式都挂载失败 → 不宣称回滚，说明没有运行中的实例', async () => {
    const { controller, events } = harness(['local', 'magpie'])
    try {
      const result = await controller.switchTo('local')
      expect(result.ok).toBe(false)
      expect(result.mode).toBe('magpie')
      expect(result.error?.message).not.toContain('已回滚')
      expect(result.error?.message).toContain('没有运行中的模式实例')
      expect(events).toEqual(['mount:magpie', 'dispose:magpie', 'fail:local', 'fail:magpie'])
    } finally { controller.dispose() }
  })

  it('失去实例后再选同一模式 → 尝试重挂并恢复，不回答 unchanged', async () => {
    const { controller, events } = harness(['local', 'magpie'])
    try {
      await controller.switchTo('local')
      const retry = await controller.switchTo('magpie')
      expect(retry.ok).toBe(true)
      expect(retry.unchanged).toBeUndefined()
      expect(retry.mode).toBe('magpie')
      expect(events.at(-1)).toBe('mount:magpie')
      // 恢复后同模式请求才重新是 unchanged
      const again = await controller.switchTo('magpie')
      expect(again).toEqual({ ok: true, mode: 'magpie', unchanged: true })
    } finally { controller.dispose() }
  })

  it('失去实例后重挂仍失败 → 如实报错，之后还能再次尝试', async () => {
    const { controller } = harness(['local', 'magpie', 'magpie'])
    try {
      await controller.switchTo('local')
      const failed = await controller.switchTo('magpie')
      expect(failed.ok).toBe(false)
      expect(failed.mode).toBe('magpie')
      const recovered = await controller.switchTo('magpie')
      expect(recovered.ok).toBe(true)
      expect(controller.mode).toBe('magpie')
    } finally { controller.dispose() }
  })

  it('离线与未配对的既有语义不变', async () => {
    let probe = { online: false, paired: false, reason: 'offline' }
    const controller = createModeController({
      initialMode: 'local',
      getControlUrl: () => undefined,
      probeMagpie: async () => probe,
      mountLane: () => ({ dispose() {} }),
    })
    controller.start()
    try {
      expect((await controller.switchTo('magpie')).error?.code).toBe('magpie_offline')
      probe = { online: true, paired: false, reason: 'not paired' }
      expect((await controller.switchTo('magpie')).error?.code).toBe('not_paired')
      expect(controller.mode).toBe('local')
    } finally { controller.dispose() }
  })

  it('R3e：目标目录就绪之前不返回成功回执；就绪后才成功', async () => {
    const events: string[] = []
    let resolveReady!: (ok: boolean) => void
    const ready = new Promise<boolean>(resolve => { resolveReady = resolve })
    const controller = createModeController({
      initialMode: 'local',
      getControlUrl: () => undefined,
      probeMagpie: async () => ({ online: true, paired: true, reason: '' }),
      mountLane: (mode: RunMode) => {
        events.push(`mount:${mode}`)
        const handle = { dispose: () => { events.push(`dispose:${mode}`) } }
        return mode === 'magpie' ? { ...handle, ready } : handle
      },
    })
    controller.start()
    try {
      let settled = false
      const switching = controller.switchTo('magpie').then(result => { settled = true; return result })
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(settled).toBe(false)
      resolveReady(true)
      const result = await switching
      expect(result.ok).toBe(true)
      expect(result.mode).toBe('magpie')
    } finally { controller.dispose() }
  })

  it('R3e：目标目录未就绪 → 切换失败并回滚到原模式', async () => {
    const events: string[] = []
    const controller = createModeController({
      initialMode: 'local',
      getControlUrl: () => undefined,
      probeMagpie: async () => ({ online: true, paired: true, reason: '' }),
      mountLane: (mode: RunMode) => {
        events.push(`mount:${mode}`)
        const handle = { dispose: () => { events.push(`dispose:${mode}`) } }
        return mode === 'magpie' ? { ...handle, ready: Promise.resolve(false) } : handle
      },
    })
    controller.start()
    try {
      const result = await controller.switchTo('magpie')
      expect(result.ok).toBe(false)
      expect(result.error?.message).toContain('目录未就绪')
      expect(result.error?.message).toContain('已回滚')
      expect(controller.mode).toBe('local')
      expect(events.slice(0, 5)).toEqual(['mount:local', 'dispose:local', 'mount:magpie', 'dispose:magpie', 'mount:local'])
    } finally { controller.dispose() }
  })

  it('失去实例后重挂但目录未就绪 → 实例被释放，下一次同模式请求重新尝试而不是假成功', async () => {
    const events: string[] = []
    const failures: ('magpie' | 'local')[] = ['local', 'magpie']
    let ready = Promise.resolve(false)
    const controller = createModeController({
      initialMode: 'magpie',
      getControlUrl: () => undefined,
      probeMagpie: async () => ({ online: true, paired: true, reason: '' }),
      mountLane: (mode: RunMode) => {
        if (failures[0] === mode) {
          failures.shift()
          events.push(`fail:${mode}`)
          throw new Error(`simulated ${mode} mount error`)
        }
        events.push(`mount:${mode}`)
        return { dispose: () => { events.push(`dispose:${mode}`) }, ready: mode === 'magpie' ? ready : undefined }
      },
    })
    controller.start()
    try {
      // 双失败：实例消失
      await controller.switchTo('local')
      ready = Promise.resolve(false)
      const failed = await controller.switchTo('magpie')
      expect(failed.ok).toBe(false)
      expect(failed.error?.code).toBe('recover_failed')
      expect(events.slice(-2)).toEqual(['mount:magpie', 'dispose:magpie'])
      ready = Promise.resolve(true)
      const recovered = await controller.switchTo('magpie')
      expect(recovered.ok).toBe(true)
      expect(recovered.unchanged).toBeUndefined()
      expect(events.at(-1)).toBe('mount:magpie')
    } finally { controller.dispose() }
  })

  it('就绪回执长时间不回应 → 按未就绪处理并回滚，而不是永久挂起', async () => {
    vi.useFakeTimers()
    try {
      const controller = createModeController({
        initialMode: 'local',
        getControlUrl: () => undefined,
        probeMagpie: async () => ({ online: true, paired: true, reason: '' }),
        mountLane: (mode: RunMode) => mode === 'magpie'
          ? { dispose() {}, ready: new Promise<boolean>(() => {}) }
          : { dispose() {} },
      })
      controller.start()
      const switching = controller.switchTo('magpie')
      await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS + 1)
      const result = await switching
      expect(result.ok).toBe(false)
      expect(result.error?.message).toContain('目录未就绪')
      expect(controller.mode).toBe('local')
    } finally {
      vi.useRealTimers()
    }
  })
})
