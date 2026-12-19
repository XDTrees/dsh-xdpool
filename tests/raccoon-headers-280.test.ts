/**
 * Raccoon（商汤）的客户端请求头与设备号（issue #280）。
 *
 * 上游 pack 对 Raccoon 的对话 / 积分 / user_info / 模型目录四条认证路径都不发
 * `User-Agent`（Node fetch 缺省是 "node"）、`X-Client-Platform` / `X-Client-Version`
 * 与 `X-Client-Device-ID`，而官方桌面客户端总是发送它们 —— 这是风控能识别的
 * 机器特征。`pack.js` 是另一个仓库的构建产物，在本仓库里以 `[xdpool-local]`
 * 标记原地打补丁，所以这里沿用 trae-cn-device-shape 的做法：
 *   1. 行为断言：把 bundle 里的构造器**切出来执行**，直接验证设备号派生的
 *      优先级 / 稳定性 / 区分度，以及积分路径 `requestJson` 真正发出的头；
 *   2. 结构断言：钉住对话适配器也走同一个构造器、401 刷新后重建、节流已移除。
 *
 * 设备号的几条口径都是真实缺陷换来的：
 *   - `user_id: ""` 必须回退（`"" ?? x` 不回退，旧写法让这类账号直接没有设备号）；
 *   - `nickname` 不能当种子（服务端默认名 `RaccoonAva` 多账号重名，两个账号会
 *     派生出同一设备号）；
 *   - 有稳定 id 的账号，token 续期不能改变设备号（续期只换 token，身份字段原样保留）。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

const pack = readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')

/** 从 bundle 中切出一段函数源码（起止锚点都必须存在，起点必须唯一）。 */
function sliceBetween(startMarker: string, endMarker: string): string {
  const start = pack.indexOf(startMarker)
  if (start < 0) throw new Error(`pack.js: missing start marker ${startMarker}`)
  if (pack.indexOf(startMarker, start + startMarker.length) !== -1) {
    throw new Error(`pack.js: start marker is not unique: ${startMarker}`)
  }
  const end = pack.indexOf(endMarker, start + startMarker.length)
  if (end < 0) throw new Error(`pack.js: missing end marker ${endMarker}`)
  return pack.slice(start, end)
}

type Credential = Record<string, unknown>

interface Product {
  userAgent?: string
  clientPlatform?: string
  clientVersion?: string
}

/** 与 bundle 里 RACCOON 产品常量一致的客户端三元组（测试里显式传入，不依赖全局）。 */
const PRODUCT: Product = {
  userAgent: 'Raccoon Work/1.0.35 (Windows)',
  clientPlatform: 'desktop-windows',
  clientVersion: 'v1.0.35',
}

/** 构造器回退用的全局产品（bundle 里 raccoonHeaders 对缺省 UA 回退到 RACCOON.userAgent）。 */
const RACCOON_FALLBACK = { userAgent: 'Raccoon Work/1.0.35 (Windows)' }

/**
 * 设备号派生链 + 统一请求头构造器 + 积分路径的 requestJson。
 * 三段源码放进同一个作用域，requestJson 调用的正是被测的 raccoonHeaders。
 */
const raccoon = new Function(
  'createHashRaccoon',
  'RACCOON',
  'RACCOON_REQUEST_TIMEOUT_MS',
  `${sliceBetween('function raccoonStableAccountSeed(', '// vendor/channel-pack/src/raccoon-product.ts')}
   ${sliceBetween('function parseEnvelope(payload, status)', 'function makePackage2(')}
   return { raccoonStableAccountSeed, raccoonDeviceId, raccoonEffectiveDeviceId, raccoonHeaders, requestJson };`,
)(createHash, RACCOON_FALLBACK, 60_000) as {
  raccoonStableAccountSeed: (credential: Credential | undefined) => string | undefined
  raccoonDeviceId: (credential: Credential | undefined) => string | undefined
  raccoonEffectiveDeviceId: (credential: Credential | undefined) => string | undefined
  raccoonHeaders: (credential: Credential, product: Product, opts?: { accept?: string }) => Record<string, string>
  requestJson: (
    url: string,
    credential: Credential,
    product: Product,
    init: { method: string; body?: string },
    fetcher: typeof fetch,
  ) => Promise<{ ok: boolean; code: number; message: string; data?: Record<string, unknown> }>
}

/** 记录请求的 fetch 替身：返回一个 code=0 的 JSON 信封。 */
function recordingFetch(body: unknown = { code: 0, data: { available_points: 5 } }) {
  const seen: { url: string; method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }[] = []
  const impl = (async (url: unknown, init: RequestInit) => {
    seen.push({
      url: String(url),
      method: String(init.method),
      headers: init.headers as Record<string, string>,
      ...init.body === undefined ? {} : { body: String(init.body) },
      signal: init.signal as AbortSignal,
    })
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch
  return { seen, fetcher: impl }
}

/** 模拟 bundle 里 refreshRaccoonCredential 的续期结果：只换 token，身份字段原样保留。 */
function refreshed(credential: Credential, accessToken: string): Credential {
  return { ...credential, access_token: accessToken, refresh_token: 'refresh-2', expires_at: '1893456000000' }
}

describe('设备号按账号稳定字段派生', () => {
  const device = (credential: Credential) => raccoon.raccoonDeviceId(credential)

  it('形状是 32 位小写十六进制', () => {
    expect(device({ user_id: 'u-1', access_token: 'tok' })).toMatch(/^[0-9a-f]{32}$/u)
  })

  it('同一账号恒定一致，不同账号互不相同', () => {
    const a = device({ user_id: 'u-1', access_token: 'tok-a' })
    const b = device({ user_id: 'u-1', access_token: 'tok-a' })
    const c = device({ user_id: 'u-2', access_token: 'tok-a' })
    expect(a).toBe(b)
    expect(a).not.toBe(c)
  })

  it('user_id 是空串时回退到 phone，而不是没有设备号', () => {
    const emptyUserId = device({ user_id: '', phone: '13800000001', access_token: 'tok' })
    const phoneOnly = device({ phone: '13800000001', access_token: 'tok' })
    expect(emptyUserId).toBeDefined()
    expect(emptyUserId).toBe(phoneOnly)
    // 空串 / 纯空白都不算「有 user_id」。
    expect(device({ user_id: '   ', phone: '13800000001', access_token: 'tok' })).toBe(phoneOnly)
  })

  it('user_id 与 phone 都缺时才用 access_token 兜底', () => {
    const tokenOnly = device({ access_token: 'tok' })
    expect(tokenOnly).toMatch(/^[0-9a-f]{32}$/u)
    expect(tokenOnly).not.toBe(device({ user_id: 'u-1', access_token: 'tok' }))
    expect(tokenOnly).not.toBe(device({ phone: '13800000001', access_token: 'tok' }))
  })

  it('什么稳定字段都没有时不发明设备号', () => {
    expect(device({ access_token: '' })).toBeUndefined()
    expect(device({})).toBeUndefined()
    expect(device(undefined)).toBeUndefined()
  })

  it('nickname 不参与派生：重名账号不会被并成同一台设备', () => {
    // 远端 name 是自动生成的默认名（实测 RaccoonAva），两个账号会重名。
    expect(device({ nickname: 'RaccoonAva', access_token: '' })).toBeUndefined()
    const a = device({ nickname: 'RaccoonAva', access_token: 'tok-a' })
    const b = device({ nickname: 'RaccoonAva', access_token: 'tok-b' })
    expect(a).not.toBe(b)
    // 构造器源码本身也不许引用 nickname（防止下次改种子链时把它加回来）。
    expect(sliceBetween('function raccoonStableAccountSeed(', 'function raccoonDeviceId(')).not.toContain('nickname')
  })

  it('有稳定 id 的账号，token 续期不改变设备号', () => {
    const before = { user_id: 'u-1', phone: '13800000001', access_token: 'tok-old', refresh_token: 'refresh-1' }
    expect(device(refreshed(before, 'tok-new'))).toBe(device(before))
    // 只有 phone 的老账号同样稳定。
    const phoneOnly = { phone: '13800000001', access_token: 'tok-old', refresh_token: 'refresh-1' }
    expect(device(refreshed(phoneOnly, 'tok-new'))).toBe(phoneOnly && device(phoneOnly))
  })

  it('裸 token 凭据（没有任何稳定 id）续期后设备号会变 —— 已知限制', () => {
    // 这类凭据只来自手工写入的裸 token；启动时 repairAccountNicknames 会补 user_id / phone。
    const before = { access_token: 'tok-old', refresh_token: 'refresh-1' }
    expect(device(refreshed(before, 'tok-new'))).not.toBe(device(before))
  })
})

describe('显式 device_id 优先于派生', () => {
  const effective = (credential: Credential) => raccoon.raccoonEffectiveDeviceId(credential)

  it('凭据里写了非空 device_id 就原样使用', () => {
    expect(effective({ device_id: 'configured-device', user_id: 'u-1', access_token: 'tok' })).toBe('configured-device')
  })

  it('空串 / 空白 / 非字符串的 device_id 不算显式配置，回退派生且不抛错', () => {
    const derived = raccoon.raccoonDeviceId({ user_id: 'u-1', access_token: 'tok' })
    expect(effective({ device_id: '', user_id: 'u-1', access_token: 'tok' })).toBe(derived)
    expect(effective({ device_id: '   ', user_id: 'u-1', access_token: 'tok' })).toBe(derived)
    expect(effective({ device_id: 12345, user_id: 'u-1', access_token: 'tok' })).toBe(derived)
  })
})

describe('raccoonHeaders：四条路径共用的请求头构造器', () => {
  const credential: Credential = {
    user_id: 'u-1',
    access_token: 'tok',
    office_identity: 'org-1',
  }

  it('带齐官方客户端的 UA / 平台 / 版本 / 设备号，且保留原有认证头', () => {
    const headers = raccoon.raccoonHeaders(credential, PRODUCT)
    expect(headers['User-Agent']).toBe(PRODUCT.userAgent)
    expect(headers['X-Client-Platform']).toBe(PRODUCT.clientPlatform)
    expect(headers['X-Client-Version']).toBe(PRODUCT.clientVersion)
    expect(headers['X-Client-Device-ID']).toBe(raccoon.raccoonDeviceId(credential))
    expect(headers['Authorization']).toBe('Bearer tok')
    expect(headers['X-Org-Code']).toBe('org-1')
    expect(headers['X-Raccoon-Language']).toBe('zh')
    expect(headers['Accept']).toBe('application/json')
    expect(headers['Content-Type']).toBe('application/json')
  })

  it('个人账号的 X-Org-Code 为空串（客户端总是发送该头）', () => {
    expect(raccoon.raccoonHeaders({ access_token: 'tok' }, PRODUCT)['X-Org-Code']).toBe('')
  })

  it('对话路径要的 SSE Accept 由调用方指定，缺省仍是 JSON', () => {
    expect(raccoon.raccoonHeaders(credential, PRODUCT, { accept: 'text/event-stream' })['Accept']).toBe('text/event-stream')
    expect(raccoon.raccoonHeaders(credential, PRODUCT)['Accept']).toBe('application/json')
  })

  it('UA / 平台 / 版本全部取自传入的 product，对话与积分不会各说各话', () => {
    const custom: Product = {
      userAgent: 'Raccoon Work/9.9.9 (macOS)',
      clientPlatform: 'desktop-macos',
      clientVersion: 'v9.9.9',
    }
    const headers = raccoon.raccoonHeaders(credential, custom)
    expect(headers['User-Agent']).toBe(custom.userAgent)
    expect(headers['X-Client-Platform']).toBe(custom.clientPlatform)
    expect(headers['X-Client-Version']).toBe(custom.clientVersion)
  })

  it('product 缺字段时不发明头：UA 回退到产品常量，平台 / 版本直接不发', () => {
    const headers = raccoon.raccoonHeaders(credential, {})
    expect(headers['User-Agent']).toBe(RACCOON_FALLBACK.userAgent)
    expect(headers).not.toHaveProperty('X-Client-Platform')
    expect(headers).not.toHaveProperty('X-Client-Version')
    // 任何头的值都不能是 undefined（fetch 会把整个请求头集合变成非法）。
    for (const value of Object.values(headers)) expect(value, String(value)).toBeTypeOf('string')
  })

  it('派生不出设备号时不发 X-Client-Device-ID，其余头照常', () => {
    const headers = raccoon.raccoonHeaders({ access_token: '' }, PRODUCT)
    expect(headers).not.toHaveProperty('X-Client-Device-ID')
    expect(headers['User-Agent']).toBe(PRODUCT.userAgent)
  })
})

describe('积分路径 requestJson 真正发出的请求头', () => {
  it('余额查询带全套客户端头，方法与 URL 原样透传，信封解析正确', async () => {
    const { seen, fetcher } = recordingFetch()
    const credential: Credential = { user_id: 'u-1', access_token: 'tok' }
    const envelope = await raccoon.requestJson('https://example.test/points/balance', credential, PRODUCT, { method: 'GET' }, fetcher)
    expect(envelope).toEqual({ ok: true, code: 0, message: '', data: { available_points: 5 } })
    expect(seen).toHaveLength(1)
    expect(seen[0].url).toBe('https://example.test/points/balance')
    expect(seen[0].method).toBe('GET')
    expect(seen[0].body).toBeUndefined()
    expect(seen[0].signal).toBeInstanceOf(AbortSignal)
    const headers = seen[0].headers
    expect(headers['User-Agent']).toBe(PRODUCT.userAgent)
    expect(headers['X-Client-Platform']).toBe(PRODUCT.clientPlatform)
    expect(headers['X-Client-Version']).toBe(PRODUCT.clientVersion)
    expect(headers['Authorization']).toBe('Bearer tok')
    expect(headers['X-Client-Device-ID']).toBe(raccoon.raccoonDeviceId(credential))
  })

  it('领取类 POST 保留请求体', async () => {
    const { seen, fetcher } = recordingFetch({ code: 0, data: { granted: true } })
    await raccoon.requestJson('https://example.test/grant', { user_id: 'u-1', access_token: 'tok' }, PRODUCT, { method: 'POST', body: '{}' }, fetcher)
    expect(seen[0].method).toBe('POST')
    expect(seen[0].body).toBe('{}')
  })

  it('不同账号的设备号不同；同一账号续期后设备号不变、token 已更新', async () => {
    const { seen, fetcher } = recordingFetch()
    const accountA = { user_id: 'u-1', access_token: 'tok-a' }
    const accountB = { user_id: 'u-2', access_token: 'tok-b' }
    await raccoon.requestJson('https://example.test/balance', accountA, PRODUCT, { method: 'GET' }, fetcher)
    await raccoon.requestJson('https://example.test/balance', accountB, PRODUCT, { method: 'GET' }, fetcher)
    await raccoon.requestJson('https://example.test/balance', refreshed(accountA, 'tok-a2'), PRODUCT, { method: 'GET' }, fetcher)
    const [a, b, a2] = seen.map((call) => call.headers)
    expect(a['X-Client-Device-ID']).not.toBe(b['X-Client-Device-ID'])
    expect(a2['X-Client-Device-ID']).toBe(a['X-Client-Device-ID'])
    expect(a['Authorization']).toBe('Bearer tok-a')
    expect(a2['Authorization']).toBe('Bearer tok-a2')
  })

  it('网络失败归一成 ok=false 的信封，不向上抛', async () => {
    const failing = (async () => {
      throw new Error('fetch failed')
    }) as unknown as typeof fetch
    const envelope = await raccoon.requestJson('https://example.test/balance', { access_token: 'tok' }, PRODUCT, { method: 'GET' }, failing)
    expect(envelope.ok).toBe(false)
    expect(envelope.code).toBe(-1)
    expect(envelope.message).toBe('fetch failed')
  })
})

describe('bundle 接线：对话适配器与其它 raccoon 调用走同一构造器', () => {
  /** RaccoonAdapter 类到超时函数之间的窗口（避开 loomy 等同形适配器）。 */
  const adapter = sliceBetween('var RaccoonAdapter = class extends LlmAdapter8 {', 'function resolveFirstTokenTimeoutMs8()')

  it('对话请求头在每次 send 时重建，SSE Accept 由 opts 传入', () => {
    expect(adapter).toContain('headers: raccoonHeaders(credential, this.product, { accept: "text/event-stream" })')
    // 旧的「进 stream 时算一次设备号再闭包」写法必须消失：刷新后它不会重新构建。
    expect(pack).not.toContain('chatDeviceId')
  })

  it('401/403 刷新替换 credential 之后再重发，重发读到的是新 token', () => {
    const reassigned = adapter.indexOf('credential = refreshed;')
    const resent = adapter.indexOf('response = await send();', reassigned)
    expect(reassigned).toBeGreaterThan(-1)
    expect(resent).toBeGreaterThan(reassigned)
    // send 体内引用的是闭包变量 credential，而非提前拷贝的 token。
    const sendStart = adapter.indexOf('const send = async () => {')
    const sendEnd = adapter.indexOf('let response = await send();')
    expect(sendStart).toBeGreaterThan(-1)
    expect(sendEnd).toBeGreaterThan(sendStart)
    expect(adapter.slice(sendStart, sendEnd)).toContain('raccoonHeaders(credential, this.product')
  })

  it('user_info 与模型目录也带客户端头（此前连 UA 都没有）', () => {
    expect(pack).toContain('headers: raccoonHeaders(credential, product)')
    expect(pack).toContain('headers: raccoonHeaders(credential, this.product)')
    // 恰好四处调用：对话、requestJson、user_info、model_catalog。
    expect(pack.match(/raccoonHeaders\(/gu)?.length ?? 0).toBe(5)
    // 模型目录旧的内联最小头集合不再存在。
    expect(pack).not.toContain('"X-Raccoon-Language": "zh"\n          },\n          signal: AbortSignal.timeout(2e4)')
  })

  it('续期只换 token，身份字段原样保留（设备号因此稳定）', () => {
    const refresh = sliceBetween('async function refreshRaccoonCredential(', 'async function fetchRaccoonUserInfo(')
    expect(refresh).toContain('...credential,')
    expect(refresh).toContain('access_token: accessToken,')
    expect(refresh).toContain('refresh_token: nextRefresh,')
  })

  it('createHash 在 raccoon 模块内显式导入，不再借用别的模块的导入', () => {
    expect(pack).toContain('import { createCipheriv, createHash as createHashRaccoon, randomBytes as randomBytes2 } from "node:crypto";')
    expect(pack).toContain('createHashRaccoon("sha256").update(`raccoon-device:${seed}`')
  })

  it('产品常量提供 UA / 平台 / 版本三元组', () => {
    const product = sliceBetween('var RACCOON = {', '// vendor/channel-pack/src/raccoon-adapter.ts')
    expect(product).toContain('userAgent: "Raccoon Work/')
    expect(product).toMatch(/clientPlatform: "desktop-[a-z]+",/u)
    expect(product).toMatch(/clientVersion: "v\d+\.\d+\.\d+",/u)
  })
})

describe('600ms 请求节流已移除', () => {
  it('调度 Map、env 开关与两处调用点都不在了', () => {
    for (const gone of ['raccoonAccountPacing', 'raccoonLastRequestAt', 'RACCOON_MIN_REQUEST_INTERVAL_MS', 'resolveRaccoonMinIntervalMs']) {
      expect(pack, gone).not.toContain(gone)
    }
    expect(pack).not.toContain('process.env.DSH_RACCOON_MIN_REQUEST_INTERVAL_MS')
  })

  it('对话与积分路径发请求前没有人为等待', () => {
    const adapter = sliceBetween('var RaccoonAdapter = class extends LlmAdapter8 {', 'function resolveFirstTokenTimeoutMs8()')
    expect(adapter.slice(adapter.indexOf('const send = async'), adapter.indexOf('let response = await send();'))).not.toContain('setTimeout')
    const requestJson = sliceBetween('async function requestJson(', 'function makePackage2(')
    expect(requestJson).not.toContain('setTimeout')
    expect(requestJson).not.toContain('await new Promise')
  })

  it('移除理由留在了源码里（下次有人想加回来先读到它）', () => {
    expect(pack).toContain('[xdpool-local] issue #280: 这里曾有一版「同账号请求最小间隔 600ms」节流')
  })
})
