/**
 * 逐模型图像开关在**两条插件自有 lane** 上真的生效。
 *
 * `src/model-visibility.ts` 只描述优先级；能不能兑现要看每个适配器把答案放进
 * `inputModalities` 的那个位置。两条 lane 的入口不同（Marvis 在 `describe()`，
 * Doubao 在 `describe()` + 一个纯函数），所以各自钉一次 —— 这里不测优先级本身
 * （`tests/model-visibility.test.ts` 负责），只测「传进去就变」。
 *
 * 为什么要紧：`inputModalities` 是宿主的**附件准入闸门**。少一个 `image`，图
 * 在入库阶段就被换成占位文本，用户看到的是「当前模型不支持图片」——而请求根本
 * 没发出去，所以任何「上游拒绝」的解释都是错的。
 */
import { describe, expect, it } from 'vitest'
import { MarvisHostAdapter } from '../src/marvis-host-adapter.ts'
import type { MarvisAccount } from '../src/marvis-protocol.ts'
import { imageModalities } from '../src/doubao-host-adapter.ts'
import { MARVIS_MODELS } from '../src/marvis-models.ts'

const ACCOUNT: MarvisAccount = {
  openid: 'openid-test',
  accessToken: 'access-token',
  refreshToken: 'refresh-token',
  nickname: '测试号',
  loginType: '1',
  guid: 'a'.repeat(32),
  expiresAt: Date.now() + 3_600_000,
}

function marvis(override: (modelId: string) => { on?: readonly string[], off?: readonly string[] } | undefined): MarvisHostAdapter {
  return new MarvisHostAdapter({
    account: async () => ACCOUNT,
    accounts: async () => [ACCOUNT],
    disabled: () => [],
    imageOverride: override,
  })
}

describe('Marvis：卡片说了算，否则跟随模型表', () => {
  it('手动关闭把 vision 模型降成纯文本', async () => {
    const visionModel = MARVIS_MODELS.find(model => model.vision === true)
    expect(visionModel).toBeDefined()
    const id = visionModel?.id ?? ''
    const models = await marvis(modelId => modelId === id ? { off: [modelId] } : undefined).listModels('marvis')
    expect(models.find(model => model.id === id)?.inputModalities).toEqual(['text'])
  })

  it('手动开启把纯文本模型提成图文', async () => {
    // Upstream magpie-marvis 0.2.65 marks ALL seven live slots `vision: true` (measured vision-capable),
    // so MARVIS_MODELS intentionally has no non-vision row to borrow. `resolveModel` on an unlisted slot
    // describes it with `vision` undefined (non-vision default) and runs through the SAME `describe()`
    // `imageOverride` -> `inputModalities` seam.
    const id = 'fixture-text-only-slot'
    expect((await marvis(() => undefined).resolveModel('marvis', id)).inputModalities).toEqual(['text'])
    const resolved = await marvis(modelId => modelId === id ? { on: [modelId] } : undefined).resolveModel('marvis', id)
    expect(resolved.inputModalities).toEqual(['text', 'image'])
  })

  it('没有意见时保持模型表自己的答案', async () => {
    const models = await marvis(() => undefined).listModels('marvis')
    for (const model of MARVIS_MODELS) {
      expect(models.find(row => row.id === model.id)?.inputModalities)
        .toEqual(model.vision === true ? ['text', 'image'] : ['text'])
    }
  })
})

describe('Doubao：默认全部图文，卡片可逐条收回', () => {
  it('没有意见时是图文（豆包的对话接口本来收图）', () => {
    expect(imageModalities(undefined, 'glm-5.2', true)).toEqual(['text', 'image'])
  })

  it('手动关闭即纯文本，哪怕这条 lane 默认收图', () => {
    expect(imageModalities({ off: ['glm-5.2'] }, 'glm-5.2', true)).toEqual(['text'])
  })

  it('手动开与手动关同时命中时开着的赢（与 resolveImageCapability 同口径）', () => {
    expect(imageModalities({ on: ['glm-5.2'], off: ['glm-5.2'] }, 'glm-5.2', false)).toEqual(['text', 'image'])
  })

  it('前缀与大小写不参与比较', () => {
    expect(imageModalities({ off: ['doubao/GLM-5.2'] }, 'glm-5.2', true)).toEqual(['text'])
  })
})
