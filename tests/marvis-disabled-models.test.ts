/**
 * Marvis「模型可编辑」：设置归一化、适配器收窄、以及重启后仍然生效。
 *
 * 这件事以前是硬编码只读的（`isMarvis ? null` 三处），原因不是风控，而是没人给
 * Marvis 一条"把选择存哪儿"的路：它的编目是插件自己的常量，pack 里没有它的模型
 * 记录，`model.setDisabled` 只会答 unknown provider（豆包 #196 同一个坑）。
 *
 * 这些用例锁住三件事：
 *   1. 存进去的清单永远是编目内的 id（改名后的旧 id 不会越积越多）；
 *   2. `listModels()` 少一行，`stream()` 直接拒（旧对话里的残留选择不能绕过）；
 *   3. 设置是**宿主**那一份，重读一次（等价于重启）仍然生效。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { normalizeMarvisDisabledModels } from '../src/marvis-routes.ts'
import { MarvisHostAdapter } from '../src/marvis-host-adapter.ts'
import { MARVIS_MODELS } from '../src/marvis-models.ts'
import { setMarvisBeaconLoaderForTesting, type MarvisAccount } from '../src/marvis-protocol.ts'

const ROOT = join(import.meta.dirname, '..')
const indexSource = readFileSync(join(ROOT, 'src', 'index.ts'), 'utf8')
const routesSource = readFileSync(join(ROOT, 'src', 'marvis-routes.ts'), 'utf8')
const sectionSource = readFileSync(join(ROOT, 'src', 'client', 'ChannelPoolSection.tsx'), 'utf8')

const ACCOUNT: MarvisAccount = {
  openid: 'openid-test',
  accessToken: 'access-token',
  refreshToken: 'refresh-token',
  nickname: '测试号',
  loginType: '1',
  guid: 'a'.repeat(32),
  expiresAt: Date.now() + 3_600_000,
}

function adapter(disabled: readonly string[]): MarvisHostAdapter {
  return new MarvisHostAdapter({
    account: async () => ACCOUNT,
    accounts: async () => [ACCOUNT],
    disabled: () => disabled,
  })
}

/**
 * 注入假 Beacon SDK，只为了「放行的那条路真的会出网」这一条断言。
 *
 * 出票（uskey）在请求构造之前：`auto` 模式先要 qimei36，拿不到再找原生
 * `beacon_napi.node`，两条都没有就抛 `MarvisSignatureError`，请求根本到不了
 * `fetch`。本机装了 Marvis 客户端时第二条路是真的通的，所以这条用例在开发机
 * 上靠「本机恰好装了 SDK」才绿；ubuntu CI 上没有那个组件、也没有 qimei 缓存，
 * 于是 `expect(fetchStub).toHaveBeenCalled()` 失败（CI #366）。
 *
 * 这不是产品缺陷，也不该靠删断言掩盖：这里要证明的是「禁用清单放行」
 * 与「被拦」的差别，出票环节不属于被测逻辑，给它一张确定的票即可。
 */
function installFakeBeacon(): void {
  setMarvisBeaconLoaderForTesting(() => ({
    init: () => 0,
    setCommonParams: () => {},
    setLoginIdentity: () => {},
    getUskey: () => 'TEST-TICKET',
    getQimei: () => '',
  }))
}

describe('the stored disable list is always a decidable set', () => {
  it('trims, de-duplicates and drops ids the catalogue cannot serve', () => {
    expect(normalizeMarvisDisabledModels([' hy4-flash ', 'hy4-flash', 'venus-vision-llm']))
      .toEqual(['hy4-flash', 'venus-vision-llm'])
    // 旧槽位改名后留在设置里的 id：归一映射到现役槽位，否则留着只会让「全开」越点越乱；
    // 没有现役槽位的老 id 丢弃。
    expect(normalizeMarvisDisabledModels(['deepseek-v4-pro-external']))
      .toEqual(['deepseek-v4.1-flash-external'])
    expect(normalizeMarvisDisabledModels(['main-auto', 'retired-slot-2025'])).toEqual(['main-auto'])
    expect(normalizeMarvisDisabledModels([])).toEqual([])
    expect(normalizeMarvisDisabledModels(undefined)).toEqual([])
    expect(normalizeMarvisDisabledModels('hy4-flash')).toEqual(['hy4-flash'])
    expect(normalizeMarvisDisabledModels([1, null, {}, 'hunyuan-turbos-vision']))
      .toEqual(['HY-Vision-2.0-instruct'])
  })

  it('never grows past the catalogue it describes', () => {
    const everything = MARVIS_MODELS.map(model => model.id)
    expect(normalizeMarvisDisabledModels([...everything, ...everything, 'nope']))
      .toHaveLength(MARVIS_MODELS.length)
  })
})

describe('the picker is narrowed, not just decorated', () => {
  it('drops every disabled row from listModels', async () => {
    const models = await adapter(['hy4-flash', 'venus-vision-llm']).listModels('marvis')
    const ids = models.map(model => model.id)
    expect(ids).not.toContain('hy4-flash')
    expect(ids).not.toContain('venus-vision-llm')
    expect(ids).toContain('main-auto')
    expect(ids).toHaveLength(MARVIS_MODELS.length - 2)
  })

  it('maps legacy stored ids onto their live slot in listModels', async () => {
    const ids = (await adapter(['deepseek-v4-pro-external', 'hunyuan-turbos-vision']).listModels('marvis'))
      .map(model => model.id)
    expect(ids).not.toContain('deepseek-v4.1-flash-external')
    expect(ids).not.toContain('HY-Vision-2.0-instruct')
    expect(ids).toContain('main-auto')
  })

  it('publishes the whole roster when nothing is switched off', async () => {
    const models = await adapter([]).listModels('marvis')
    expect(models.map(model => model.id)).toEqual(MARVIS_MODELS.map(model => model.id))
  })

  it('publishes nothing at all before a sign-in, however the ticks look', async () => {
    const empty = new MarvisHostAdapter({
      account: async () => undefined,
      accounts: async () => [],
      disabled: () => [],
    })
    expect(await empty.listModels('marvis')).toEqual([])
  })
})

describe('a stale selection cannot reach the upstream', () => {
  it('refuses the turn before any request leaves the process', async () => {
    const fetchStub = vi.fn()
    vi.stubGlobal('fetch', fetchStub)
    try {
      const stream = adapter(['hy4-flash']).stream({
        model: 'hy4-flash',
        messages: [{ role: 'user', content: 'hi' }],
      })
      const failure = await stream.next().then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(failure).toBeInstanceOf(Error)
      expect((failure as Error).message).toContain('在 Marvis 卡片上被关闭')
      expect((failure as { code?: string }).code).toBe('INVALID_REQUEST')
      // 一条都不该出网：拒绝发生在花掉额度之前。
      expect(fetchStub).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('still lets an enabled model through to the wire', async () => {
    const fetchStub = vi.fn(async () => {
      throw new Error('stop-here')
    })
    vi.stubGlobal('fetch', fetchStub)
    installFakeBeacon()
    try {
      const stream = adapter(['hy4-flash']).stream({
        model: 'main-auto',
        messages: [{ role: 'user', content: 'hi' }],
      })
      await stream.next().catch(() => undefined)
      // 它走到了网络层（被测试自己的桩打断），说明拦截放行的判断是"按模型 id"的。
      expect(fetchStub).toHaveBeenCalled()
    } finally {
      setMarvisBeaconLoaderForTesting(null)
      vi.unstubAllGlobals()
    }
  })

  it('refuses a legacy model id when its legacy slot is disabled and sends the canonical id otherwise', async () => {
    const fetchStub = vi.fn()
    vi.stubGlobal('fetch', fetchStub)
    try {
      const stream = adapter(['deepseek-v4-pro-external']).stream({
        model: 'deepseek-v4-pro-external',
        messages: [{ role: 'user', content: 'hi' }],
      })
      const failure = await stream.next().then(() => undefined, (error: unknown) => error)
      expect((failure as Error).message).toContain('在 Marvis 卡片上被关闭')
      expect(fetchStub).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }

    let capturedBody: Record<string, unknown> | undefined
    const wireFetch = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      throw new Error('stop-here')
    })
    vi.stubGlobal('fetch', wireFetch)
    installFakeBeacon()
    try {
      const stream = adapter([]).stream({
        model: 'deepseek-v4-pro-external',
        messages: [{ role: 'user', content: 'hi' }],
      })
      await stream.next().catch(() => undefined)
      expect(capturedBody?.['model']).toBe('deepseek-v4.1-flash-external')
    } finally {
      setMarvisBeaconLoaderForTesting(null)
      vi.unstubAllGlobals()
    }
  })
})

describe('the choice lives in the host, so a restart keeps it', () => {
  it('reads the same list back after a settings round-trip', async () => {
    // 卡片 POST 一次 → 路由归一化 → 写设置 → 宿主重启后 `current()` 再读出来。
    const persisted = normalizeMarvisDisabledModels(['hy4-flash'])
    const reloaded = normalizeMarvisDisabledModels(JSON.parse(JSON.stringify(persisted)))
    expect(reloaded).toEqual(['hy4-flash'])
    const models = await adapter(reloaded).listModels('marvis')
    expect(models.map(model => model.id)).not.toContain('hy4-flash')
    expect(models).toHaveLength(MARVIS_MODELS.length - 1)
  })

  it('is wired as a host setting, a route pair and an adapter getter', () => {
    // 设置项：与 doubaoDisabledModels 同形，default [] = 全部可见。
    expect(indexSource).toContain('marvisDisabledModels: asVolatile(')
    expect(indexSource).toContain('.default([])')
    // 写入必须走 setSetting，否则宿主进程读不到（选择器由宿主构建）。
    expect(indexSource).toContain("setSetting('marvisDisabledModels'")
    // 适配器现读，卡片改完不需要重启。
    expect(indexSource).toContain('disabled: () => current().marvisDisabledModels ?? []')
    // 路由：读回给卡片，写入前归一化。
    expect(routesSource).toContain('disabledModels: normalizeMarvisDisabledModels(current.disabledModels)')
    expect(routesSource).toContain("body['disabledModelIds'] !== undefined")
  })

  it('no longer short-circuits the model section for marvis', () => {
    /*
      Three hard-coded `isMarvis` read-only branches used to sit in the model
      section: the 编辑模型 button, the full-roster branch, and the hint. Any one
      of them left is enough to make the card look editable-but-frozen.
    */
    expect(sectionSource).not.toContain(') : !modelsEditing || isMarvis ? (')
    expect(sectionSource).not.toContain('{isMarvis || !modelsEditing ? null : (')
    expect(sectionSource).not.toMatch(/\{isMarvis \? null : \(\s*<span className="sec-actions">/u)
    // 选择改为写插件设置，而不是发给 pack（pack 里没有 marvis 的模型记录）。
    expect(sectionSource).toContain('saveMarvisFirstLine({ disabledModelIds: disabled })')
    // 计数与勾选同源：`enabledFor` 必须认 marvis 那一份。
    expect(sectionSource).toContain("if (provider === 'marvis') {")
    expect(sectionSource).toContain('marvisFirstLine?.disabledModels')
  })
})
