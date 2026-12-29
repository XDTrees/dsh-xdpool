// Extracted from tests/channel-pack-b4a-ts.test.ts (B4a) — tests the migrated vendored TS sources directly.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { codeartsCredentialExpired } from '../vendor/channel-pack/src/codearts-credits.ts'
import { CHANNEL_PACK_API_PATH, registerChannelPackRpc } from '../vendor/channel-pack/src/channel-pack-rpc.ts'


const root = join(import.meta.dirname, '..')

const srcDir = join(root, 'vendor', 'channel-pack', 'src')

const readSrc = (name: string): string => readFileSync(join(srcDir, name), 'utf8')

function createRpcDriver(overrides?: {
  accounts?: Array<Record<string, unknown>>
  credentials?: Record<string, { value: string }>
  codeartsAuth?: Record<string, unknown>
  fetchStub?: typeof fetch
}) {
  const routes: Array<{ path: string; fetch: (request: Request) => Promise<Response> }> = []
  const warns: string[] = []
  const credMap = overrides?.credentials ?? {}
  const ctx = {
    logger: { warn: (m: string) => warns.push(m), info: () => {}, error: () => {} },
    inject: (_deps: string[], cb: (c: unknown) => void) => cb(ctx),
    get: (name: string) => (name === 'connection' ? connection : undefined),
    credentials: {
      resolve: async (ref: unknown) => credMap[String(ref)] ?? credMap[typeof ref === 'object' && ref !== null ? String((ref as { name?: string }).name) : ''] ?? undefined,
    },
  } as Record<string, unknown>
  const connection = {
    fetch: {
      register: (r: { path: string; fetch: (request: Request) => Promise<Response> }) => routes.push(r),
    },
  }
  ;(ctx as { connection?: unknown }).connection = connection

  const accounts = overrides?.accounts ?? []
  const pool = {
    listAccounts: async () => accounts,
    getAvailableAccount: async () => null,
  }
  const codeartsAuth = overrides?.codeartsAuth ?? { refreshAccountCredential: async () => {} }
  const dummy = {} as never
  registerChannelPackRpc(
    ctx as never,
    pool as never,
    codeartsAuth as never,
    dummy, dummy, dummy, dummy, dummy, dummy, dummy, dummy, dummy, dummy, dummy, dummy,
  )

  const route = routes.find(r => r.path === CHANNEL_PACK_API_PATH)
  expect(route).toBeDefined()

  const call = async (method: string, payload: unknown): Promise<Record<string, unknown>> => {
    const prevFetch = globalThis.fetch
    if (overrides?.fetchStub) vi.stubGlobal('fetch', overrides.fetchStub)
    try {
      const res = await route!.fetch(new Request(`http://localhost${CHANNEL_PACK_API_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: 'req-b4a',
          method: 'channel-pack',
          payload: { method, payload },
        }),
      }))
      const json = await res.json() as { result: Record<string, unknown> }
      return json.result
    } finally {
      vi.stubGlobal('fetch', prevFetch)
    }
  }

  return { call, warns }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete process.env.DSH_XDPOOL_CATALOG_TTL_MS
  delete process.env.DSH_TRAE_MAX_ROTATE
  delete globalThis.__xdpoolLaneSelection
})

const rpcTs = readSrc('channel-pack-rpc.ts')
const credTs = readSrc('codearts-credits.ts')

describe('RPC 层 CodeArts 统一 heal（codearts-credential-heal）与 claimOneAccount（codearts-claim-one-account）', () => {
  const expiredCa = JSON.stringify({
    access_key_id: 'AK', secret_access_key: 'SK', security_token: 'ST',
    refresh_token: 'rt-1', code_verifier: 'cv',
    dpop_private_key_jwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'd' },
    expires_at: new Date(Date.now() - 60_000).toISOString(),
  })
  const freshCa = JSON.stringify({ ...JSON.parse(expiredCa), expires_at: new Date(Date.now() + 3600_000).toISOString() })

  it('handleMethod 入口对 codearts 过期且可续期的启用账号先走 refreshAccountCredential，再进 method 分支', async () => {
    const refreshed: unknown[][] = []
    const driver = createRpcDriver({
      accounts: [
        { id: 'ca-1', provider: 'codearts', credentialRef: 'ca_ref_1', enabled: true },
        { id: 'ca-disabled', provider: 'codearts', credentialRef: 'ca_ref_2', enabled: false },
      ],
      credentials: { ca_ref_1: { value: expiredCa }, ca_ref_2: { value: expiredCa } },
      codeartsAuth: { refreshAccountCredential: async (...args: unknown[]) => { refreshed.push(args) } },
    })
    // 用未列出的方法名走到 switch default —— 零外网请求，但 heal 必须先执行
    const res = await driver.call('nonexistent.probe', { provider: 'codearts' })
    expect(res.ok).toBe(false)
    expect(refreshed).toHaveLength(1)
    expect(refreshed[0]?.[2]).toBe('ca-1')
    expect(refreshed[0]?.[0]).toBe('ca_ref_1')
  })

  it('非 codearts provider 不触发 heal；heal 内部抛错被 best-effort 吞掉并记录 warn', async () => {
    const refreshed: unknown[] = []
    const base = {
      accounts: [{ id: 'ca-1', provider: 'codearts', credentialRef: 'ca_ref_1', enabled: true }],
      credentials: { ca_ref_1: { value: expiredCa } },
    }
    const other = createRpcDriver({ ...base, codeartsAuth: { refreshAccountCredential: async () => { refreshed.push(1) } } })
    await other.call('nonexistent.probe', { provider: 'trae' })
    expect(refreshed).toHaveLength(0)

    const failing = createRpcDriver({
      ...base,
      codeartsAuth: { refreshAccountCredential: async () => { throw new Error('refresh boom') } },
    })
    const res = await failing.call('nonexistent.probe', { provider: 'codearts' })
    expect(res.ok).toBe(false)
    expect(failing.warns.some(w => w.includes('自动续期失败') || w.includes('对账失败'))).toBe(true)
  })

  it('credits.claimAll 带 accountId 只领指定账号，未知 accountId 返回 bad-request 而非空成功', async () => {
    const fetchCalls: string[] = []
    const stubFetch = (async (url: unknown) => {
      fetchCalls.push(String(url))
      // 500 令账户信息查询快速返回 failed（claimCodeArtsDailyCheckin 映射为 kind:'failed'），不发后续请求
      return new Response('{"error_code":"TEST.503","error_msg":"stub offline"}', { status: 503 })
    }) as unknown as typeof fetch

    const driver = createRpcDriver({
      accounts: [
        { id: 'ca-a', provider: 'codearts', credentialRef: 'ca_ref_a', enabled: true },
        { id: 'ca-b', provider: 'codearts', credentialRef: 'ca_ref_b', enabled: true },
      ],
      credentials: {
        ca_ref_a: { value: freshCa },
        ca_ref_b: { value: freshCa },
      },
      fetchStub: stubFetch,
    })

    const missing = await driver.call('credits.claimAll', { provider: 'codearts', accountId: 'does-not-exist' })
    expect(missing.ok).toBe(false)
    expect(String((missing.error as { message?: string }).message)).toContain('does-not-exist')
    expect(fetchCalls).toHaveLength(0)

    const single = await driver.call('credits.claimAll', { provider: 'codearts', accountId: 'ca-b' })
    expect(single.ok).toBe(true)
    const results = (single.value as { results: Array<{ accountId: string }> }).results
    expect(results.map(r => r.accountId)).toEqual(['ca-b'])
    expect(fetchCalls.length).toBeGreaterThan(0)
  })

  it('TRAE credits.status 复用真实 fetchTraeCheckinStatus 返回上游真值（trae-checkin-status-in-credits）', async () => {
    const fetchCalls: string[] = []
    const stubFetch = (async (url: unknown) => {
      fetchCalls.push(String(url))
      return new Response(JSON.stringify({
        code: 0, enable: true, checked_in: true, streak_days: 4, credits: 60, total_credits: 240,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch

    const driver = createRpcDriver({
      accounts: [{ id: 'trae-1', provider: 'trae', credentialRef: 'trae_ref_1', nickname: 'T1', enabled: true }],
      credentials: {
        trae_ref_1: { value: JSON.stringify({ access_token: 'trae-at', refresh_token: 'trae-rt', uid: 'uid-trae-1' }) },
      },
      fetchStub: stubFetch,
    })
    const res = await driver.call('credits.status', { provider: 'trae' })
    expect(res.ok).toBe(true)
    const list = (res.value as { accounts: Array<{ accountId: string; status: Record<string, unknown> | null }> }).accounts
    expect(list).toHaveLength(1)
    expect(list[0]?.accountId).toBe('trae-1')
    expect(list[0]?.status).not.toBeNull()
    expect(list[0]?.status?.['todayCheckedIn']).toBe(true)
    expect(list[0]?.status?.['streakDays']).toBe(4)
    expect(fetchCalls.length).toBeGreaterThan(0)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// 4. B4-02 lane 选择 + B4-16 store 消毒 + #281-A TTL
// ────────────────────────────────────────────────────────────────────────────


describe('CodeArts 过期凭证源码结构守卫（TS 源 + 纯函数行为）', () => {
  it('codeartsCredentialExpired 只看凭据 expires_at，不读池', () => {
    const start = credTs.indexOf('export function codeartsCredentialExpired(')
    expect(start).toBeGreaterThan(-1)
    const body = credTs.slice(start, credTs.indexOf('\n}\n', start))
    expect(body).toContain('credential.expires_at')
    expect(body).not.toContain('pool')

    expect(codeartsCredentialExpired(undefined)).toBe(false)
    expect(codeartsCredentialExpired(null)).toBe(false)
    expect(codeartsCredentialExpired({ expires_at: '' } as never)).toBe(false)
    expect(codeartsCredentialExpired({ expires_at: 'not-a-date' } as never)).toBe(false)
    expect(codeartsCredentialExpired({ expires_at: new Date(Date.now() - 60_000).toISOString() } as never)).toBe(true)
    expect(codeartsCredentialExpired({ expires_at: new Date(Date.now() + 3600_000).toISOString() } as never)).toBe(false)
  })

  it('入口 handleMethod 在 switch 前对所有 codearts 入口统一触发 heal，且失败被外层 catch 吞掉', () => {
    const at = rpcTs.indexOf('async function handleMethod(')
    const sw = rpcTs.indexOf('switch (method)', at)
    expect(at).toBeGreaterThan(-1)
    expect(sw).toBeGreaterThan(at)
    const head = rpcTs.slice(at, sw)
    expect(head).toContain('healExpiredCodeArtsCredentials(')
    expect(head).toContain(".provider === 'codearts'")
    expect(head.indexOf('healExpiredCodeArtsCredentials(')).toBeLessThan(head.indexOf("method.startsWith('opencode.')"))
    expect(head).toContain('catch (error)')
    expect(rpcTs).toContain('[xdpool-migrated: codearts-credential-heal]')
  })

  it('heal 循环跳过 disabled、未过期与不可续期账号，失败仅告警不抛出', () => {
    const at = rpcTs.indexOf('async function healExpiredCodeArtsCredentials(')
    expect(at).toBeGreaterThan(-1)
    const body = rpcTs.slice(at, rpcTs.indexOf('\n}\n', at))
    expect(body).toContain('entry.enabled === false')
    expect(body).toContain('if (!codeartsCredentialExpired(credential)) continue')
    expect(body).toContain('if (!isCodeArtsRefreshable(credential)) continue')
    expect(body).toContain('await auth.refreshAccountCredential(entry.credentialRef, pool, entry.id)')
    expect(body).toContain('catch (error)')
    expect(body).not.toMatch(/catch \(error\) \{\s*throw/u)
  })

  it('advice 文案与 claimOneAccount 单号过滤保留迁移 tag 与源码逻辑', () => {
    expect(rpcTs).toContain('[xdpool-migrated: codearts-sts-advice]')
    expect(rpcTs).toContain('刷新凭据')
    expect(rpcTs).toContain('// [xdpool-migrated: codearts-claim-one-account]')
    expect(rpcTs).toContain("const singleId = typeof req.accountId === 'string'")
    expect(rpcTs).toContain('allAccounts.filter((entry) => entry.id === singleId)')
  })
})
