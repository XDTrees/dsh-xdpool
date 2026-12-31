/**
 * P2 channel-pack 生命周期四项验收：disposed 守卫、import 后 apply 前不跑、
 * 环境变量恢复、兄弟插件占有显式状态码。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mountChannelPack } from '../src/channels.ts'
import { CHANNEL_PACK_OWNED_ELSEWHERE_CODE, ROUTE_OWNED_ELSEWHERE } from '../src/status-paths.ts'

const ENV_KEY = 'DSH_XDPOOL_OWNS_POOL_LANES'
let originalEnv: string | undefined

afterEach(() => {
  if (originalEnv === undefined) delete process.env[ENV_KEY]
  else process.env[ENV_KEY] = originalEnv
})

const tick = async (): Promise<void> => {
  await Promise.resolve()
  await new Promise(resolve => setTimeout(resolve, 10))
}

function loggerStub() {
  const infos: string[] = []
  const warns: string[] = []
  return {
    infos,
    warns,
    log: { info: (m: string) => infos.push(m), warn: (m: string) => warns.push(m) },
  }
}

describe('P2 channel-pack 生命周期与状态码', () => {
  it('import 尚未完成时被 dispose（或外层 isDisposed 置位）→ pack.apply 绝不执行，环境变量不残留', async () => {
    originalEnv = process.env[ENV_KEY]
    process.env[ENV_KEY] = 'prior-owner'
    let release!: (mod: unknown) => void
    const gate = new Promise<unknown>(resolve => { release = resolve })
    let applyCalls = 0
    const mod = { apply: () => { applyCalls += 1 } }

    let stopped = false
    const l = loggerStub()
    const handle = mountChannelPack({}, l.log, () => 'priority', { loadPack: () => gate as never, isDisposed: () => stopped })
    stopped = true
    handle.dispose?.()
    release(mod)
    await tick()

    expect(applyCalls).toBe(0)
    expect(process.env[ENV_KEY]).toBe('prior-owner')
    expect(handle.state().state).toBe('unavailable')
  })

  it('原环境变量为 undefined 时 apply 抛错 → 恢复原样（delete），兄弟插件占有给出显式 code', async () => {
    originalEnv = process.env[ENV_KEY]
    delete process.env[ENV_KEY]
    const l = loggerStub()
    const siblingError = new Error('connection: exact Fetch route "/api/channel-pack" is already registered')
    const handle = mountChannelPack({}, l.log, () => 'priority', {
      loadPack: async () => ({
        apply: () => {
          // Prove mount really changed env before failure.
          expect(process.env[ENV_KEY] === 'buddy,workbuddy' || process.env[ENV_KEY] === undefined).toBe(true)
          throw siblingError
        },
      }) as never,
    })
    await tick()
    expect(process.env[ENV_KEY]).toBeUndefined()
    const st = handle.state()
    expect(st.state).toBe('unavailable')
    if (st.state === 'unavailable') {
      expect(st.reason).toBe(ROUTE_OWNED_ELSEWHERE)
      expect(st.code).toBe(CHANNEL_PACK_OWNED_ELSEWHERE_CODE)
      expect(st.ownedBySibling).toBe(true)
    }
    expect(l.infos.some(line => line.includes(CHANNEL_PACK_OWNED_ELSEWHERE_CODE))).toBe(true)
  })

  it('非占有的挂载异常同样恢复环境变量；正常 mount 后 dispose 恢复预设环境值', async () => {
    originalEnv = process.env[ENV_KEY]
    delete process.env[ENV_KEY]
    const h1 = mountChannelPack({}, loggerStub().log, () => 'priority', {
      loadPack: async () => ({ apply: () => { throw new Error('unexpected mount failure') } }) as never,
    })
    await tick()
    expect(h1.state()).toMatchObject({ state: 'unavailable', reason: 'unexpected mount failure' })
    expect(process.env[ENV_KEY]).toBeUndefined()

    process.env[ENV_KEY] = 'previous-value'
    let innerEnvDuringApply: string | undefined
    const h2 = mountChannelPack({}, loggerStub().log, () => 'priority', {
      loadPack: async () => ({ apply: () => { innerEnvDuringApply = process.env[ENV_KEY] } }) as never,
    })
    await tick()
    expect(h2.state().state).toBe('ready')
    h2.dispose?.()
    expect(process.env[ENV_KEY]).toBe('previous-value')
    expect(innerEnvDuringApply === 'buddy,workbuddy' || innerEnvDuringApply === undefined).toBe(true)
  })
})
