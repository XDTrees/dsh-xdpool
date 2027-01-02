// Extracted from tests/channel-pack-b4a-ts.test.ts (B4a) — tests the migrated vendored TS sources directly.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { raccoonDeviceId, raccoonEffectiveDeviceId, raccoonHeaders, raccoonStableAccountSeed } from '../vendor/channel-pack/src/raccoon.ts'
import { refreshRaccoonCredential } from '../vendor/channel-pack/src/raccoon-oauth.ts'
import { RACCOON } from '../vendor/channel-pack/src/raccoon-product.ts'
import { requestJson as raccoonRequestJson } from '../vendor/channel-pack/src/raccoon-credits.ts'
import { RaccoonAdapter } from '../vendor/channel-pack/src/raccoon-adapter.ts'

const root = join(import.meta.dirname, '..')

const srcDir = join(root, 'vendor', 'channel-pack', 'src')

const readSrc = (name: string): string => readFileSync(join(srcDir, name), 'utf8')

function stripCommentLines(code: string): string {
  return code
    .split('\n')
    .filter(line => !line.trim().startsWith('//') && !line.trim().startsWith('*') && !line.trim().startsWith('/*'))
    .join('\n')
}

type RacCred = Record<string, unknown>

const RAC_PRODUCT = {
  userAgent: 'Raccoon Work/1.0.35 (Windows)',
  clientPlatform: 'desktop-windows',
  clientVersion: 'v1.0.35',
}

const racProductArg = (p: RacCred) => p as never

function recordingRaccoonFetch(body: unknown = { code: 0, data: { available_points: 5 } }) {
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

const racRefreshed = (credential: RacCred, accessToken: string): RacCred => ({
  ...credential, access_token: accessToken, refresh_token: 'refresh-2', expires_at: '1893456000000',
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete process.env.DSH_XDPOOL_CATALOG_TTL_MS
  delete process.env.DSH_TRAE_MAX_ROTATE
  delete globalThis.__xdpoolLaneSelection
})

describe('Raccoon #280 设备号派生、请求头与 requestJson（直测 TS 函数）', () => {
  const device = (credential: RacCred) => raccoonDeviceId(credential as never)
  const effective = (credential: RacCred) => raccoonEffectiveDeviceId(credential as never)

  it('32 位小写 hex、同账号恒定、不同账号不同', () => {
    expect(device({ user_id: 'u-1', access_token: 'tok' })).toMatch(/^[0-9a-f]{32}$/u)
    const a = device({ user_id: 'u-1', access_token: 'tok-a' })
    expect(a).toBe(device({ user_id: 'u-1', access_token: 'tok-a' }))
    expect(a).not.toBe(device({ user_id: 'u-2', access_token: 'tok-a' }))
  })

  it('user_id 空串/空白回退 phone；再缺回退 access_token；全空不发明设备号', () => {
    const phoneOnly = device({ phone: '13800000001', access_token: 'tok' })
    expect(device({ user_id: '', phone: '13800000001', access_token: 'tok' })).toBe(phoneOnly)
    expect(device({ user_id: '   ', phone: '13800000001', access_token: 'tok' })).toBe(phoneOnly)
    const tokenOnly = device({ access_token: 'tok' })
    expect(tokenOnly).toMatch(/^[0-9a-f]{32}$/u)
    expect(tokenOnly).not.toBe(device({ user_id: 'u-1', access_token: 'tok' }))
    expect(tokenOnly).not.toBe(phoneOnly)
    expect(device({ access_token: '' })).toBeUndefined()
    expect(device({})).toBeUndefined()
    expect(device(undefined as unknown as RacCred)).toBeUndefined()
  })

  it('nickname 不参与派生（且 TS 源码种子函数不含 nickname）', () => {
    expect(device({ nickname: 'RaccoonAva', access_token: '' })).toBeUndefined()
    const a = device({ nickname: 'RaccoonAva', access_token: 'tok-a' })
    const b = device({ nickname: 'RaccoonAva', access_token: 'tok-b' })
    expect(a).not.toBe(b)
    const racSrc = readSrc('raccoon.ts')
    const s = racSrc.indexOf('export function raccoonStableAccountSeed')
    const e = racSrc.indexOf('export function raccoonDeviceId', s)
    expect(s).toBeGreaterThan(-1)
    expect(e).toBeGreaterThan(s)
    expect(racSrc.slice(s, e)).not.toContain('nickname')
    expect(raccoonStableAccountSeed({ user_id: 'u-1' } as never)).toBe('u-1')
  })

  it('有稳定 id 时续期设备号不变；裸 token 续期设备号变（已知限制）', () => {
    const before = { user_id: 'u-1', phone: '13800000001', access_token: 'tok-old', refresh_token: 'refresh-1' }
    expect(device(racRefreshed(before, 'tok-new'))).toBe(device(before))
    const phoneOnly = { phone: '13800000001', access_token: 'tok-old', refresh_token: 'refresh-1' }
    expect(device(racRefreshed(phoneOnly, 'tok-new'))).toBe(device(phoneOnly))
    const bare = { access_token: 'tok-old', refresh_token: 'refresh-1' }
    expect(device(racRefreshed(bare, 'tok-new'))).not.toBe(device(bare))
  })

  it('显式 device_id 非空白优先，空/空白/非字符串回退派生', () => {
    expect(effective({ device_id: 'configured-device', user_id: 'u-1', access_token: 'tok' })).toBe('configured-device')
    const derived = raccoonDeviceId({ user_id: 'u-1', access_token: 'tok' })
    expect(effective({ device_id: '', user_id: 'u-1', access_token: 'tok' })).toBe(derived)
    expect(effective({ device_id: '   ', user_id: 'u-1', access_token: 'tok' })).toBe(derived)
    expect(effective({ device_id: 12345, user_id: 'u-1', access_token: 'tok' })).toBe(derived)
  })

  it('raccoonHeaders 9 基础头、个人 X-Org-Code 空串、SSE Accept、自定义 product、缺字段回退 UA 不发平台/版本、无设备号不发头', () => {
    const cred = { user_id: 'u-1', access_token: 'tok', office_identity: 'org-1' }
    const headers = raccoonHeaders(cred as never, racProductArg(RAC_PRODUCT))
    expect(headers['User-Agent']).toBe(RAC_PRODUCT.userAgent)
    expect(headers['X-Client-Platform']).toBe(RAC_PRODUCT.clientPlatform)
    expect(headers['X-Client-Version']).toBe(RAC_PRODUCT.clientVersion)
    expect(headers['X-Client-Device-ID']).toBe(raccoonDeviceId(cred as never))
    expect(headers['Authorization']).toBe('Bearer tok')
    expect(headers['X-Org-Code']).toBe('org-1')
    expect(headers['X-Raccoon-Language']).toBe('zh')
    expect(headers['Accept']).toBe('application/json')
    expect(headers['Content-Type']).toBe('application/json')

    expect(raccoonHeaders({ access_token: 'tok' } as never, racProductArg(RAC_PRODUCT))['X-Org-Code']).toBe('')
    expect(raccoonHeaders(cred as never, racProductArg(RAC_PRODUCT), { accept: 'text/event-stream' })['Accept']).toBe('text/event-stream')

    const custom = raccoonHeaders(cred as never, racProductArg({
      userAgent: 'Raccoon Work/9.9.9 (macOS)', clientPlatform: 'desktop-macos', clientVersion: 'v9.9.9',
    }))
    expect(custom['User-Agent']).toBe('Raccoon Work/9.9.9 (macOS)')
    expect(custom['X-Client-Platform']).toBe('desktop-macos')
    expect(custom['X-Client-Version']).toBe('v9.9.9')

    const partial = raccoonHeaders(cred as never, racProductArg({}))
    expect(partial['User-Agent']).toBe(RACCOON.userAgent)
    expect(partial).not.toHaveProperty('X-Client-Platform')
    expect(partial).not.toHaveProperty('X-Client-Version')
    for (const value of Object.values(partial)) expect(typeof value).toBe('string')

    const noDevice = raccoonHeaders({ access_token: '' } as never, racProductArg(RAC_PRODUCT))
    expect(noDevice).not.toHaveProperty('X-Client-Device-ID')
    expect(noDevice['User-Agent']).toBe(RAC_PRODUCT.userAgent)
  })

  it('requestJson：GET 全套头与 4 键信封、POST body 透传、A/B 设备隔离与续期稳定、网络错误归 ok:false', async () => {
    const { seen, fetcher } = recordingRaccoonFetch()
    const credential = { user_id: 'u-1', access_token: 'tok' }
    const envelope = await raccoonRequestJson('https://example.test/points/balance', credential as never, racProductArg(RAC_PRODUCT), { method: 'GET' }, fetcher)
    expect(envelope).toEqual({ ok: true, code: 0, message: '', data: { available_points: 5 } })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe('https://example.test/points/balance')
    expect(seen[0]!.method).toBe('GET')
    expect(seen[0]!.body).toBeUndefined()
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal)
    expect(seen[0]!.headers['User-Agent']).toBe(RAC_PRODUCT.userAgent)
    expect(seen[0]!.headers['X-Client-Platform']).toBe(RAC_PRODUCT.clientPlatform)
    expect(seen[0]!.headers['X-Client-Version']).toBe(RAC_PRODUCT.clientVersion)
    expect(seen[0]!.headers['Authorization']).toBe('Bearer tok')
    expect(seen[0]!.headers['X-Client-Device-ID']).toBe(raccoonDeviceId(credential as never))

    const postRec = recordingRaccoonFetch({ code: 0, data: { granted: true } })
    await raccoonRequestJson('https://example.test/grant', credential as never, racProductArg(RAC_PRODUCT), { method: 'POST', body: '{}' }, postRec.fetcher)
    expect(postRec.seen[0]!.method).toBe('POST')
    expect(postRec.seen[0]!.body).toBe('{}')

    const multi = recordingRaccoonFetch()
    const accountA = { user_id: 'u-1', access_token: 'tok-a' }
    const accountB = { user_id: 'u-2', access_token: 'tok-b' }
    await raccoonRequestJson('https://example.test/balance', accountA as never, racProductArg(RAC_PRODUCT), { method: 'GET' }, multi.fetcher)
    await raccoonRequestJson('https://example.test/balance', accountB as never, racProductArg(RAC_PRODUCT), { method: 'GET' }, multi.fetcher)
    await raccoonRequestJson('https://example.test/balance', racRefreshed(accountA, 'tok-a2') as never, racProductArg(RAC_PRODUCT), { method: 'GET' }, multi.fetcher)
    const [a, b, a2] = multi.seen.map(c => c.headers)
    expect(a!['X-Client-Device-ID']).not.toBe(b!['X-Client-Device-ID'])
    expect(a2!['X-Client-Device-ID']).toBe(a!['X-Client-Device-ID'])
    expect(a!['Authorization']).toBe('Bearer tok-a')
    expect(a2!['Authorization']).toBe('Bearer tok-a2')

    const failing = (async () => { throw new Error('fetch failed') }) as unknown as typeof fetch
    const failEnv = await raccoonRequestJson('https://example.test/balance', { access_token: 'tok' } as never, racProductArg(RAC_PRODUCT), { method: 'GET' }, failing)
    expect(failEnv.ok).toBe(false)
    expect(failEnv.code).toBe(-1)
    expect(failEnv.message).toBe('fetch failed')
  })
})

describe('Raccoon TS 接线结构守卫（替代原 bundle 切片断言，语义不减）', () => {
  it('对话/chat、积分 requestJson、user_info、catalog、IAM confirm 五处全部走 raccoonHeaders（非注释计数 6 = 1 定义 + 5 调用）', () => {
    let count = 0
    for (const f of readdirSync(srcDir).filter(f => f.startsWith('raccoon') && f.endsWith('.ts'))) {
      count += (stripCommentLines(readSrc(f)).match(/raccoonHeaders\(/g) ?? []).length
      expect(readSrc(f)).not.toContain('chatDeviceId')
    }
    expect(count).toBe(6)
    expect(readSrc('raccoon-auth.ts')).toContain('raccoonHeaders(')
    expect(readSrc('raccoon-oauth.ts')).toContain('raccoonHeaders(')
    expect(readSrc('raccoon-credits.ts')).toContain('raccoonHeaders(')
    expect(readSrc('raccoon-iam-confirm.ts')).toContain('raccoonHeaders(')
  })

  it('RaccoonAdapter 每次 send 重建头、刷新后先替换 credential 再 send、无 600ms 节流', () => {
    const adapterSrc = readSrc('raccoon-adapter.ts')
    expect(adapterSrc).toMatch(/raccoonHeaders\(credential(?:\s+as\s+\w+)?,\s*this\.product,\s*\{\s*accept:\s*'text\/event-stream'\s*\}\)/u)

    const reassigned = adapterSrc.indexOf('credential = refreshed')
    const resent = adapterSrc.indexOf('response = await send()', reassigned)
    expect(reassigned).toBeGreaterThan(-1)
    expect(resent).toBeGreaterThan(reassigned)

    const sendStart = adapterSrc.indexOf('const send = async')
    const sendEnd = adapterSrc.indexOf('let response = await send()', sendStart)
    expect(sendStart).toBeGreaterThan(-1)
    expect(sendEnd).toBeGreaterThan(sendStart)
    const sendSlice = adapterSrc.slice(sendStart, sendEnd)
    expect(sendSlice).toContain('raccoonHeaders(credential')
    expect(sendSlice).not.toContain('setTimeout')

    const creditsSrc = readSrc('raccoon-credits.ts')
    const rjStart = creditsSrc.indexOf('export async function requestJson(')
    const rjEnd = creditsSrc.indexOf('function makePackage(', rjStart)
    const rjSlice = creditsSrc.slice(rjStart, rjEnd)
    expect(rjSlice).not.toContain('setTimeout')
    expect(rjSlice).not.toContain('await new Promise')

    for (const gone of ['raccoonAccountPacing', 'raccoonLastRequestAt', 'RACCOON_MIN_REQUEST_INTERVAL_MS', 'resolveRaccoonMinIntervalMs', 'DSH_RACCOON_MIN_REQUEST_INTERVAL_MS']) {
      for (const f of readdirSync(srcDir).filter(f => f.startsWith('raccoon') && f.endsWith('.ts'))) {
        expect(stripCommentLines(readSrc(f)), `${f}:${gone}`).not.toContain(gone)
      }
    }
    // 移除理由与迁移 tag 留在源码里
    expect(readSrc('raccoon.ts')).toContain('raccoon-no-throttle-280')
    expect(readSrc('raccoon.ts')).toContain('600ms')
  })

  it('续期保留身份字段、raccoon.ts 直接 import createHash、产品常量含三元组', () => {
    const oa = readSrc('raccoon-oauth.ts')
    const s = oa.indexOf('export async function refreshRaccoonCredential')
    const e = oa.indexOf('export async function fetchRaccoonUserInfo', s)
    const slice = oa.slice(s, e)
    expect(s).toBeGreaterThan(-1)
    expect(e).toBeGreaterThan(s)
    expect(slice).toContain('...credential,')
    expect(slice).toContain('access_token: accessToken')
    expect(slice).toContain('refresh_token: nextRefresh')

    expect(readSrc('raccoon.ts')).toMatch(/import\s*\{[^}]*\bcreateHash\s+as\s+createHashRaccoon\b[^}]*\}\s*from\s*'node:crypto'/u)
    expect(readSrc('raccoon.ts')).toMatch(/createHashRaccoon\(['"]sha256['"]\)\.update\(/u)
    expect(RACCOON.userAgent).toMatch(/^Raccoon Work\//u)
    expect(RACCOON.clientPlatform).toMatch(/^desktop-[a-z]+$/u)
    expect(RACCOON.clientVersion).toMatch(/^v\d+\.\d+\.\d+$/u)
  })
})
