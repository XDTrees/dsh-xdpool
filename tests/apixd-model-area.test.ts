/**
 * APIXD 分组模型区接入 ModelArea（2026-12-29）。
 *
 * 这一页原来是「两列短条 + 每行一个 测试 按钮 + 一个小开关」，和账号池页
 * 2026-12-29 之后的模型区是两套语言：账号池那边已经能点胶囊、右键开菜单、
 * 三态图片开关，这边还是三个控件挤一行。现在两边共用 ModelArea，但数据
 * 来源完全不同 —— 账号池读宿主目录，这里读 /portal-api/models。
 *
 * 这个文件钉住三件事：接入方式（provider 固定 apixd、探活带分组 id）、
 * 旧交互已删除、以及图片三态在这条 lane 上的读写形状。
 */
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchModelImages, setChannelModelImage } from '../src/client/channel-rpc.ts'
import { POOL_CHANNEL_MODELS_PATH, POOL_MODEL_IMAGE_PATH } from '../src/status-paths.ts'

const page = readFileSync(new URL('../src/client/ApixdPage.tsx', import.meta.url), 'utf8')

function stubFetch(handler: (url: string, init: RequestInit | undefined) => {
  ok?: boolean
  status?: number
  body?: unknown
}): { calls: Array<{ url: string, init: RequestInit | undefined }> } {
  const calls: Array<{ url: string, init: RequestInit | undefined }> = []
  vi.stubGlobal('fetch', (input: unknown, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    const answer = handler(url, init)
    return Promise.resolve({
      ok: answer.ok ?? true,
      status: answer.status ?? 200,
      json: () => Promise.resolve(answer.body),
    })
  })
  return { calls }
}

afterEach(() => { vi.unstubAllGlobals() })

describe('APIXD 分组模型区', () => {
  it('分组卡改用 ModelArea，provider 固定 apixd，探活带分组 id', () => {
    expect(page).toContain('<ModelArea')
    expect(page).toContain('providerId="apixd"')
    /*
      目录没有视觉位：页面声明 visionUnknown，徽标按「不知道 = 认图」默认展示，
      不会把整排模型武断地画成「纯文本」。
    */
    expect(page).toContain('visionUnknown')
    /* APIXD 的测活要分组作用域，通用 provider/model 路由不适用。 */
    expect(page).toContain('onProbe={modelId => probeGroupModel(key.groupId, modelId)}')
  })

  it('旧的两列「测试 + 开关」行已删除', () => {
    expect(page).not.toContain('role="switch"')
    expect(page).not.toContain('runModelTest')
    expect(page).not.toContain('modelTests')
  })

  it('开关与全开全关仍写回分组键（groupId:modelId）', () => {
    /* ModelArea 传进来的是「想变成的状态」，页面这边换算回 toggleModel 的「当前是否启用」。 */
    expect(page).toContain('toggleModel(entry, !want)')
    expect(page).toContain('setGroupModels(key.groupId, on)')
  })

  it('图片三态写入 /model/image，provider 为 apixd', async () => {
    const { calls } = stubFetch(() => ({ ok: true, body: { ok: true } }))
    const envelope = await setChannelModelImage('apixd', 'glm-5.3-flash', 'off')
    expect(envelope.ok).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(POOL_MODEL_IMAGE_PATH)
    expect(calls[0]!.init?.method).toBe('POST')
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      provider: 'apixd',
      modelId: 'glm-5.3-flash',
      images: 'off',
    })
  })

  it('图片三态读取只取 imageOverrides 里 apixd 的那一份', async () => {
    const { calls } = stubFetch(() => ({
      ok: true,
      body: {
        models: {},
        imageOverrides: {
          apixd: { on: ['glm-5.3-flash'], off: ['deepseek-v4.1-flash'] },
          trae: { on: [], off: ['x'] },
        },
      },
    }))
    const images = await fetchModelImages('apixd')
    expect(images).toEqual({ on: ['glm-5.3-flash'], off: ['deepseek-v4.1-flash'] })
    expect(calls[0]!.url).toBe(POOL_CHANNEL_MODELS_PATH)
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ providers: ['apixd'] })
  })

  it('读不到设置服务时按「没人表过态」处理，不抛错', async () => {
    stubFetch(() => ({ ok: false, status: 503, body: { error: 'no settings' } }))
    await expect(fetchModelImages('apixd')).resolves.toEqual({ on: [], off: [] })
  })
})
