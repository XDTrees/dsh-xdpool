/**
 * Issue #215: CodeArts 声明支持 image，但 stream() 只序列化文本，图片块被静默丢弃。
 *
 * pack.js 是另一个仓库生成的 bundle，apply(ctx) 会一次性注册 13 个渠道并依赖
 * 大量宿主服务，单测里直接构造完整 ctx 的成本过高（同仓库其它 codearts 测试
 * 也采用源码断言）。因此这里用静态断言锁住三处补丁，并在尾部用动态 import
 * 验证 pack 本身可被加载、附件桥接函数确实导出。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const PACK_URL = new URL('../vendor/channel-pack/pack.js', import.meta.url)
const pack = readFileSync(PACK_URL, 'utf8')

const ADAPTER_DECL = 'var CodeArtsAdapter = class extends LlmAdapter {'

/** CodeArtsAdapter 类体，边界是下一个 adapter 子类声明。 */
function codeArtsAdapterWindow(): string {
  const started = pack.indexOf(ADAPTER_DECL)
  expect(started).toBeGreaterThan(-1)
  const rest = pack.slice(started + ADAPTER_DECL.length)
  const nextAdapter = rest.search(/var \w+ = class extends LlmAdapter\d* \{/)
  expect(nextAdapter).toBeGreaterThan(-1)
  return rest.slice(0, nextAdapter)
}

/** registerCodeArtsLlm 的 options 对象窗口。 */
function codeArtsRegistrationWindow(): string {
  const decl = 'const codearts = registerCodeArtsLlm(ctx, {'
  const started = pack.indexOf(decl)
  expect(started).toBeGreaterThan(-1)
  const rest = pack.slice(started + decl.length)
  const end = rest.indexOf('\n  });')
  expect(end).toBeGreaterThan(-1)
  return rest.slice(0, end)
}

describe('issue #215: CodeArts 通道不再静默丢弃图片', () => {
  it('注册时把 readImage / readImageRequest 桥接给适配器', () => {
    const registration = codeArtsRegistrationWindow()
    expect(registration).toContain('readImage: makeReadImage(ctx),')
    expect(registration).toContain('readImageRequest: makeReadImageRequest(ctx),')
  })

  it('stream() 用 collectImages3 收集图片，并在序列化时传入 imageUrls', () => {
    const adapter = codeArtsAdapterWindow()
    expect(adapter).toContain('collectImages3(message2.content, imageRefs)')
    expect(adapter).toContain('serializeMessages(options.messages, imageUrls)')
  })

  it('模型不支持图片 / readImage 缺失时抛 UNSUPPORTED_CONTENT，而不是丢弃', () => {
    const adapter = codeArtsAdapterWindow()
    expect(adapter).toContain('modalitiesFor(options.model).includes("image")')
    expect(adapter).toContain('this.options.readImage === void 0')
    expect(adapter.match(/new LlmError2\([^)]*UNSUPPORTED_CONTENT/gs)?.length).toBeGreaterThanOrEqual(2)
  })

  it('图片字节转成 image_url data URL 写进请求体', () => {
    const adapter = codeArtsAdapterWindow()
    expect(adapter).toContain(
      'imageUrls.set(id, `data:${image.mediaType};base64,${Buffer.from(image.data).toString("base64")}`);'
    )
    expect(adapter).toContain('JSON.stringify({')
    expect(adapter).toContain('messages,')
  })

  it('序列化函数在 imageUrls 存在时产出 image_url 块', () => {
    // 序列化函数位于 adapter 声明之前，单独取一段窗口。
    const start = pack.indexOf('function codeArtsContentParts(content, imageUrls) {')
    expect(start).toBeGreaterThan(-1)
    const end = pack.indexOf('function isDeepseekV4Model(model) {', start)
    expect(end).toBeGreaterThan(start)
    const serializer = pack.slice(start, end)
    expect(serializer).toContain('function serializeMessages(messages, imageUrls) {')
    expect(serializer).toContain("type: \"image_url\", image_url: { url }")
    expect(serializer).toContain('codeArtsContentParts(regular, imageUrls)')
  })

  it('pack 可动态 import，且附件桥接函数已导出', async () => {
    const mod = await import('../vendor/channel-pack/pack.js')
    expect(typeof mod.apply).toBe('function')
    expect(typeof mod.makeReadImage).toBe('function')
    expect(typeof mod.makeReadImageRequest).toBe('function')
  })
})
