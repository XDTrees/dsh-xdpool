/**
 * 图像能力的五档优先级（`src/model-visibility.ts`）。
 *
 * 这个顺序是这一轮改造的核心契约，而且它同时存在于两处：TypeScript 侧
 * （目录、适配器、route）与 `vendor/channel-pack/pack.js` 的
 * `traeModalityOverride`（bundle 不能 import 本模块）。两处都由测试钉住：
 * 这里钉 TS 版，`tests/trae-agent-v3.test.ts` 切 bundle 里的真实实现钉 JS 版。
 *
 * 顺序：运维环境变量 > 卡片手动开启 > 卡片手动关闭 > 渠道默认覆盖表 > 上游能力位。
 */
import { describe, expect, it } from 'vitest'
import {
  bareModelId,
  imageOverrideFor,
  modelIdListed,
  resolveImageCapability,
  withImageOverride,
} from '../src/model-visibility.ts'

describe('bareModelId / modelIdListed', () => {
  it('剥掉 provider 前缀并忽略大小写', () => {
    expect(bareModelId('TRAE/DeepSeek-V4.1-Flash')).toBe('deepseek-v4.1-flash')
    expect(bareModelId('  glm-5.2  ')).toBe('glm-5.2')
    expect(bareModelId('')).toBe('')
  })

  it('列表里任一条命中即算列出，空表与空 id 都不命中', () => {
    expect(modelIdListed('trae/glm-5.2', ['GLM-5.2'])).toBe(true)
    expect(modelIdListed('glm-5.2', [])).toBe(false)
    expect(modelIdListed('glm-5.2', undefined)).toBe(false)
    expect(modelIdListed('', ['glm-5.2'])).toBe(false)
  })
})

describe('resolveImageCapability 五档优先级', () => {
  const modelId = 'deepseek-v4.1-flash'

  it('没有任何意见时跟随上游能力位', () => {
    expect(resolveImageCapability({ modelId, upstream: true })).toBe(true)
    expect(resolveImageCapability({ modelId, upstream: false })).toBe(false)
    // 上游没说等于不支持：这是 DSH 的附件准入口径，不能放宽。
    expect(resolveImageCapability({ modelId })).toBe(false)
  })

  it('渠道默认覆盖表压过上游声明', () => {
    expect(resolveImageCapability({ modelId, defaults: [modelId], upstream: true })).toBe(false)
  })

  it('卡片手动开启压过默认覆盖表', () => {
    expect(resolveImageCapability({ modelId, on: [modelId], defaults: [modelId], upstream: false })).toBe(true)
  })

  it('卡片手动关闭压过上游声明，但压不过卡片手动开启', () => {
    expect(resolveImageCapability({ modelId, off: [modelId], upstream: true })).toBe(false)
    expect(resolveImageCapability({ modelId, on: [modelId], off: [modelId], upstream: false })).toBe(true)
  })

  it('环境变量压过卡片的两侧', () => {
    expect(resolveImageCapability({ modelId, envOn: [modelId], off: [modelId], upstream: false })).toBe(true)
    expect(resolveImageCapability({ modelId, envOff: [modelId], on: [modelId], upstream: true })).toBe(false)
    // 同一个 id 两个环境变量都写了：开着的赢。
    expect(resolveImageCapability({ modelId, envOn: [modelId], envOff: [modelId] })).toBe(true)
  })

  it('前缀与大小写都不参与比较', () => {
    expect(resolveImageCapability({
      modelId: 'TRAE/DeepSeek-V4.1-Flash',
      off: ['deepseek-v4.1-flash'],
      upstream: true,
    })).toBe(false)
  })
})

describe('imageOverrideFor', () => {
  it('没被点过的渠道返回两个空表，而不是 undefined', () => {
    expect(imageOverrideFor(undefined, 'trae')).toEqual({ on: [], off: [] })
    expect(imageOverrideFor({ on: {}, off: {} }, 'trae')).toEqual({ on: [], off: [] })
  })

  it('按渠道取表，并复制一份（调用方改不回去）', () => {
    const lists = { on: { trae: ['a'] }, off: { trae: ['b'], buddy: ['c'] } }
    const picked = imageOverrideFor(lists, 'trae')
    expect(picked).toEqual({ on: ['a'], off: ['b'] })
    picked.on.push('mutated')
    expect(lists.on.trae).toEqual(['a'])
  })
})

describe('withImageOverride', () => {
  it('开启：写进 on、从 off 摘掉', () => {
    const next = withImageOverride({ on: {}, off: { trae: ['glm-5.2'] } }, 'trae', 'glm-5.2', 'on')
    expect(next.on.trae).toEqual(['glm-5.2'])
    expect(next.off.trae).toBeUndefined()
  })

  it('关闭：写进 off、从 on 摘掉', () => {
    const next = withImageOverride({ on: { trae: ['glm-5.2'] }, off: {} }, 'trae', 'GLM-5.2', 'off')
    expect(next.off.trae).toEqual(['glm-5.2'])
    expect(next.on.trae).toBeUndefined()
  })

  it('恢复默认：两侧都不再提这个模型', () => {
    const next = withImageOverride({ on: { trae: ['a', 'b'] }, off: { trae: ['b'] } }, 'trae', 'b', 'default')
    expect(next.on.trae).toEqual(['a'])
    expect(next.off.trae).toBeUndefined()
  })

  it('空表被丢掉，不留 provider → [] 这种第二个「没有」的写法', () => {
    const next = withImageOverride({ on: { trae: ['a'] }, off: {} }, 'trae', 'a', 'default')
    expect(next).toEqual({ on: {}, off: {} })
  })

  it('只碰目标渠道，其它渠道原样带过去', () => {
    const next = withImageOverride({ on: { buddy: ['x'] }, off: {} }, 'trae', 'y', 'on')
    expect(next.on).toEqual({ buddy: ['x'], trae: ['y'] })
  })

  it('同一个 id 永远不会同时留在两张表里', () => {
    let lists: { on?: Record<string, string[]>, off?: Record<string, string[]> } = {}
    for (const state of ['on', 'off', 'on'] as const) {
      const next = withImageOverride(lists, 'trae', 'm', state)
      const bothOn = (next.on.trae ?? []).includes('m')
      const bothOff = (next.off.trae ?? []).includes('m')
      expect(bothOn && bothOff).toBe(false)
      lists = next
    }
  })
})
