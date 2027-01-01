/**
 * CN WorkBuddy 5.13.2 `401 / 12153` header contract, `openConversation` identity,
 * short background-chat risk circuit, and anti-cascade pool behavior.
 *
 * 100% offline: every fetch/refresh/conversation is scripted locally, all homes
 * and auth dirs are temporary, and no real tokens or account identifiers exist.
 */
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyAccountPool, type WorkBuddyAccount, type WorkBuddyCredential } from '../src/accounts.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { createWorkBuddyShim } from '../src/shim.ts'
import { WorkBuddyScheduler } from '../src/scheduler.ts'
import { SessionRouteBook } from '../src/session-route.ts'
import { RefreshUncertainError } from '../src/workbuddy-auth-policy.ts'
import { WorkBuddyUpstreamClient, chatCompletionHeaders } from '../src/upstream.ts'
import type { WorkBuddyTask } from '../src/upstream.ts'
import type { TaskEventChain } from '../src/task-events.ts'
import {
  isWorkBuddyRiskCircuitOpen,
  resetWorkBuddyRiskCircuitsForTests,
  tripWorkBuddyRiskCircuit,
  workBuddyRiskCircuitRemainingMs,
  WORKBUDDY_RISK_CIRCUIT_WINDOW_MS,
} from '../src/workbuddy-risk-circuit.ts'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const CN_CREDENTIAL = {
  accessToken: 'fake-at-cn',
  refreshToken: 'fake-rt-cn',
  expiresAtMs: Date.now() + 3_600_000,
  domain: 'www.workbuddy.cn',
  uid: 'fake-uid-1',
  enterpriseId: 'fake-ent-1',
} as unknown as WorkBuddyCredential

const shims: { close(): Promise<void> }[] = []
let tempRoots: string[] = []

beforeEach(async () => {
  resetWorkBuddyRiskCircuitsForTests()
  const home = await mkdtemp(join(tmpdir(), 'xdpool-risk-home-'))
  tempRoots.push(home)
  vi.stubEnv('DSH_HOME', home)
  await mkdir(join(home, '.xdpool'), { recursive: true }).catch(() => undefined)
})

afterEach(async () => {
  for (const shim of shims.splice(0)) await shim.close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  resetWorkBuddyRiskCircuitsForTests()
  tempRoots = []
})

function makeCredential(tag: string, domain = 'www.workbuddy.cn'): WorkBuddyCredential {
  return {
    accessToken: `at-${tag}`,
    refreshToken: `rt-${tag}`,
    expiresAtMs: Date.now() + 3_600_000,
    refreshExpiresAt: Date.now() + 86_400_000,
    domain,
    uid: `fake-uid-${tag}`,
  } as unknown as WorkBuddyCredential
}

async function fakeAuthDir(count: number, domain = 'www.workbuddy.cn'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'xdpool-risk-auth-'))
  tempRoots.push(dir)
  await mkdir(dir, { recursive: true })
  for (let i = 0; i < count; i += 1) {
    const document = {
      auth: {
        accessToken: `at-${i}`,
        refreshToken: `rt-${i}`,
        expiresAt: Date.now() + 3_600_000,
        refreshExpiresAt: Date.now() + 30 * 86_400_000,
        domain,
      },
      account: { uid: `fake-uid-${i}`, uin: `fake-uin-${i}`, nickname: `Fake${i}` },
    }
    const name = i === 0 ? 'workbuddy-desktop.info' : `workbuddy-desktop.2026-12-30T00-00-0${i}-000Z.1.fake.info`
    await writeFile(join(dir, name), JSON.stringify(document), 'utf8')
  }
  return dir
}

describe('chatCompletionHeaders: locked CN 5.13.2 contract vs global and non-chat', () => {
  it('sends the v1.31.3 CN header family and strips billing/web and non-official headers', () => {
    const h = chatCompletionHeaders(CN_CREDENTIAL, 'conv-key')
    expect(h['User-Agent']).toBe('WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')
    expect(h['X-Product']).toBe('SaaS')
    expect(h['X-Client-Version']).toBe('5.13.2')
    expect(h['X-Client-Product']).toBe('WorkBuddy')
    expect(['windows', 'macos', 'linux', process.platform]).toContain(h['X-Client-Platform'])
    expect(h['X-Client-Platform']).not.toBe('win32')
    expect(h['X-Stainless-Package-Version']).toBe('7.39.0')
    expect(h['X-Stainless-Retry-Count']).toBe('0')
    expect(h['X-Stainless-Runtime-Version']).toBe('v22.21.1')
    expect(h['X-IDE-Type']).toBe('WorkBuddy')
    expect(h['X-IDE-Version']).toBe('5.13.2')
    expect(h['X-Agent-Purpose']).toBe('conversation')
    expect(h['X-Agent-Intent']).toBe('craft')
    expect(h['X-Agent-Type']).toBe('main')
    expect(h['X-Agent-Core']).toBe('agent-cli')
    expect(h['X-Private-Data']).toBe('true')
    expect(h['X-Feature-Module']).toBe('')
    expect(h['X-Auth-Method']).toBe('bearer')

    const userinfo = JSON.parse(Buffer.from(h['X-Userinfo']!, 'base64').toString('utf8')) as Record<string, string>
    expect(userinfo).toEqual({ uin: 'fake-uid-1', owner_uin: 'fake-ent-1', token_source: 'bearer' })

    // Session / trace headers.
    expect(h['X-Conversation-ID']).toMatch(UUID_RE)
    expect(h['X-Conversation-Request-ID']).toMatch(UUID_RE)
    expect(h['X-Conversation-Message-ID']).toMatch(UUID_RE)
    expect(h['X-Request-ID']).toBe(h['X-Conversation-Message-ID'])
    expect(h['X-Root-Request-ID']).toBe(h['X-Conversation-Request-ID'])
    expect(h['traceparent']).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/u)
    expect(h['b3']).toBeTruthy()
    expect(h['baggage']).toContain(`codebuddy.session_id=${encodeURIComponent(h['X-Conversation-ID']!)}`)

    // Must NOT be sent on CN chat completions.
    for (const forbidden of [
      'Origin', 'Referer', 'X-Requested-With', 'X-Product-Code',
      'X-No-User-Id', 'X-No-Enterprise-Id', 'X-No-Department-Info',
      'x-codebuddy-request', 'acp-connection-id', 'X-IDE-Intent', 'X-Device-Token',
    ]) {
      expect(h[forbidden], forbidden).toBeUndefined()
    }

    // Stable conversation id/request id, fresh message/request id per call.
    const second = chatCompletionHeaders(CN_CREDENTIAL, 'conv-key')
    expect(second['X-Conversation-ID']).toBe(h['X-Conversation-ID'])
    expect(second['X-Conversation-Message-ID']).not.toBe(h['X-Conversation-Message-ID'])
  })

  it('omits X-Userinfo / X-Auth-Method when uid is absent and never sends X-No-* on CN', () => {
    const h = chatCompletionHeaders({ ...CN_CREDENTIAL, uid: undefined, enterpriseId: undefined } as WorkBuddyCredential)
    expect(h['X-Userinfo']).toBeUndefined()
    expect(h['X-Auth-Method']).toBeUndefined()
    expect(h['X-No-User-Id']).toBeUndefined()
    expect(h['X-No-Enterprise-Id']).toBeUndefined()
  })

  it('keeps checkin/billing, refresh and desktop report headers untouched', async () => {
    const seen: { url: string; headers: Record<string, string>; method: string }[] = []
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async (url: unknown, init: RequestInit) => {
        seen.push({
          url: String(url),
          headers: (init.headers ?? {}) as Record<string, string>,
          method: init.method ?? 'GET',
        })
        return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { active: true, accessToken: 'new-at', expiresIn: 3600 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }) as unknown as typeof fetch,
    })

    await client.fetchCheckinStatus(CN_CREDENTIAL)
    await client.claimDailyCheckin(CN_CREDENTIAL)
    await client.refreshToken(CN_CREDENTIAL)
    await client.reportDesktopEvents(CN_CREDENTIAL, [{ eventCode: 'fake' }])
    await client.listTasks(CN_CREDENTIAL)

    const checkin = seen.find(s => s.url.includes('checkin'))!
    expect(checkin.headers['X-Product']).toBe('SaaS')
    expect(checkin.headers['X-Product-Code']).toBe('workbuddy')
    expect(checkin.headers['X-User-Id']).toBe('fake-uid-1')

    const refresh = seen.find(s => s.url.includes('/token/refresh'))!
    expect(refresh.headers['X-Auth-Refresh-Source']).toBe('plugin')
    expect(refresh.headers['X-Refresh-Token']).toBe('fake-rt-cn')
    expect(refresh.headers['X-Stainless-Package-Version']).toBeUndefined()

    const report = seen.find(s => s.url.includes('report') && !s.url.includes('chat/completions'))!
    expect(report.headers['User-Agent']).toBe('WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0')
    expect(report.headers['X-Product']).toBe('SaaS')

    // Non-chat task endpoints still use the original chatHeaders/commonHeaders set.
    const tasks = seen.find(s => s.url.includes('/growth/tasks'))!
    expect(tasks.headers['X-Requested-With']).toBe('XMLHttpRequest')
    expect(tasks.headers['Origin']).toBeTruthy()
    expect(tasks.headers['X-IDE-Type']).toBeUndefined()
  })
})

describe('openConversation: unified chat headers, UUIDs, and circuit awareness', () => {
  function sseWithId(): Response {
    return new Response('data: {"id":"srv-req-1","choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })
  }

  it('CN openConversation uses the 5.13.2 chat UA (not 5.12.5 workbuddy-ai) and UUID headers', async () => {
    const sent: Record<string, string>[] = []
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async (_url: unknown, init: RequestInit) => {
        sent.push(init.headers as Record<string, string>)
        return sseWithId()
      }) as unknown as typeof fetch,
    })
    await client.openConversation(CN_CREDENTIAL, 'expert-1')
    expect(sent).toHaveLength(1)
    const h = sent[0]!
    expect(h['User-Agent']).toBe('WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')
    expect(h['User-Agent']).not.toContain('5.12.5')
    expect(h['Accept']).toBe('text/event-stream')
    expect(h['X-Expert-Id']).toBe('expert-1')
    expect(h['X-Conversation-ID']).toMatch(UUID_RE)
    expect(h['X-Conversation-Request-ID']).toMatch(UUID_RE)
    expect(h['X-Conversation-Message-ID']).toMatch(UUID_RE)
    expect(h['X-Request-ID']).toBe(h['X-Conversation-Message-ID'])
    expect(h['X-Conversation-ID']).not.toContain('wb2auto')
    expect(h['X-Stainless-Package-Version']).toBe('7.39.0')
    expect(h['Origin']).toBeUndefined()
  })

  it('global openConversation keeps the global chat UA', async () => {
    const sent: Record<string, string>[] = []
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async (_url: unknown, init: RequestInit) => {
        sent.push(init.headers as Record<string, string>)
        return sseWithId()
      }) as unknown as typeof fetch,
    })
    await client.openConversation(makeCredential('g', 'www.workbuddy.ai'))
    expect(sent[0]!['User-Agent']).toBe('WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0')
    expect(sent[0]!['X-Conversation-ID']).toMatch(UUID_RE)
  })

  it('a 401 / 12153 answer on openConversation trips the CN circuit and blocks further auto-opens until expiry', async () => {
    let calls = 0
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async () => {
        calls += 1
        return new Response('{"code":12153,"msg":"session invalid"}', { status: 401 })
      }) as unknown as typeof fetch,
    })
    expect(await client.openConversation(CN_CREDENTIAL)).toBeUndefined()
    expect(calls).toBe(1)
    expect(isWorkBuddyRiskCircuitOpen('cn')).toBe(true)
    // Second call is short-circuited locally: zero extra network calls.
    expect(await client.openConversation(CN_CREDENTIAL)).toBeUndefined()
    expect(calls).toBe(1)

    // Expiry check with a simulated clock past the 120s window, then clear the
    // in-memory circuit so the real-clock openConversation can attempt again.
    expect(isWorkBuddyRiskCircuitOpen('cn', Date.now() + WORKBUDDY_RISK_CIRCUIT_WINDOW_MS + 10)).toBe(false)
    expect(workBuddyRiskCircuitRemainingMs('cn', Date.now() + WORKBUDDY_RISK_CIRCUIT_WINDOW_MS + 10)).toBe(0)
    resetWorkBuddyRiskCircuitsForTests()
    expect(isWorkBuddyRiskCircuitOpen('cn')).toBe(false)
    await client.openConversation(CN_CREDENTIAL)
    expect(calls).toBe(2)
  })
})

describe('shim CN 401/12153 anti-cascade circuit vs recoverable refresh, soft_rate and global', () => {
  async function makePool(
    count: number,
    refresh: (credential: WorkBuddyCredential) => Promise<{ accessToken: string; expiresInSec: number }>,
    domain = 'www.workbuddy.cn',
  ): Promise<WorkBuddyAccountPool> {
    const pool = new WorkBuddyAccountPool({
      authDirs: [await fakeAuthDir(count, domain)],
      logger: { warn() {}, info() {}, error() {} },
      client: { refreshToken: refresh },
    })
    await pool.scan()
    return pool
  }

  function chatRequest(shim: { baseUrl(): string; token(): string }): Promise<Response> {
    return fetch(`${shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shim.token()}` },
      body: JSON.stringify({ model: 'hy4-preview', messages: [{ role: 'user', content: 'hi' }] }),
    })
  }

  it('CN bare 401 without invalid_token never spends RT, never marks dead, and never rotates across accounts', async () => {
    let refreshes = 0
    const chatTokens: string[] = []
    const pool = await makePool(2, async (credential) => {
      refreshes += 1
      return { accessToken: `${credential.accessToken}-fresh${refreshes}`, expiresInSec: 3600 }
    })
    const acquireSpy = vi.spyOn(pool, 'acquire')

    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async (_url: unknown, init: RequestInit) => {
        const token = String(((init.headers ?? {}) as Record<string, string>)['Authorization']).replace('Bearer ', '')
        chatTokens.push(token)
        return new Response('{"code":401,"msg":"unauthorized"}', {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        })
      }) as unknown as typeof fetch,
    })
    const shim = createWorkBuddyShim({ pool, client, catalog: new WorkBuddyCatalog(), region: 'cn' })
    shims.push(shim)
    await shim.ready

    const response = await chatRequest(shim)
    expect(response.status).toBe(401)
    const body = await response.json() as { error?: { code?: string; message?: string } }
    expect(body.error?.code).toBe('workbuddy_401_without_invalid_token')
    expect(body.error?.message ?? '').toContain('401 without invalid_token')
    expect(chatTokens).toHaveLength(1) // first account only — zero cross-account fan-out
    expect(refreshes).toBe(0)
    expect(acquireSpy.mock.calls.length).toBe(1)
    expect(pool.deadCredentials()).toHaveLength(0)
    expect(pool.list().every(a => a.revokedRefreshSha256 === undefined)).toBe(true)
    expect(isWorkBuddyRiskCircuitOpen('cn')).toBe(false)
  })

  it('CN explicit invalid_token 401 that persists after one successful token refresh halts fan-out without durable chat-side dead marks', async () => {
    let refreshes = 0
    const chatTokens: string[] = []
    const pool = await makePool(2, async (credential) => {
      refreshes += 1
      return { accessToken: `${credential.accessToken}-fresh${refreshes}`, expiresInSec: 3600 }
    })
    // Pin acquire to the first account so a cross-account cascade would be observable.
    const first = pool.list()[0]!
    const acquireSpy = vi.spyOn(pool, 'acquire').mockResolvedValue(first)

    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async (_url: unknown, init: RequestInit) => {
        const token = String(((init.headers ?? {}) as Record<string, string>)['Authorization']).replace('Bearer ', '')
        chatTokens.push(token)
        return new Response('{"code":401,"msg":"invalid_token"}', {
          status: 401,
          headers: { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer error="invalid_token"' },
        })
      }) as unknown as typeof fetch,
    })
    const shim = createWorkBuddyShim({ pool, client, catalog: new WorkBuddyCatalog(), region: 'cn' })
    shims.push(shim)
    await shim.ready

    const response = await chatRequest(shim)
    expect(response.status).toBe(401)
    const body = await response.json() as { error?: { code?: string } }
    expect(body.error?.code).toBe('session_dead')
    expect(refreshes).toBe(1)
    expect(acquireSpy.mock.calls.length).toBe(2) // old token attempt + fresh token retry, never a 3rd cascade
    // Chat-side inference never wrote a durable credentialDead mark.
    expect(pool.deadCredentials()).toHaveLength(0)
    expect(isWorkBuddyRiskCircuitOpen('cn')).toBe(true)
  })

  it('CN recoverable 401 refresh does NOT trip the risk circuit', async () => {
    let refreshes = 0
    const pool = await makePool(1, async () => {
      refreshes += 1
      return { accessToken: 'fresh-good-at', expiresInSec: 3600 }
    })
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async (_url: unknown, init: RequestInit) => {
        const auth = String(((init.headers ?? {}) as Record<string, string>)['Authorization'])
        if (auth.includes('fresh-good-at')) {
          return new Response('data: {"ok":true}\n\ndata: [DONE]\n\n', { status: 200 })
        }
        return new Response('{"code":401,"msg":"token expired"}', { status: 401 })
      }) as unknown as typeof fetch,
    })
    const shim = createWorkBuddyShim({ pool, client, catalog: new WorkBuddyCatalog(), region: 'cn' })
    shims.push(shim)
    await shim.ready
    const response = await chatRequest(shim)
    expect(response.status).toBe(200)
    expect(refreshes).toBe(1)
    expect(isWorkBuddyRiskCircuitOpen('cn')).toBe(false)
    expect(workBuddyRiskCircuitRemainingMs('cn')).toBe(0)
  })

  it('soft_rate (429) still rotates to another account and never trips the chat risk circuit', async () => {
    let refreshes = 0
    const pool = await makePool(2, async (credential) => {
      refreshes += 1
      return { accessToken: credential.accessToken, expiresInSec: 3600 }
    })
    let rateLimitedToken = ''
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async (_url: unknown, init: RequestInit) => {
        const token = String(((init.headers ?? {}) as Record<string, string>)['Authorization']).replace('Bearer ', '')
        if (rateLimitedToken === '') {
          rateLimitedToken = token
          return new Response('{"code":6004,"msg":"频率限制"}', { status: 429 })
        }
        return new Response('data: {"ok":true}\n\ndata: [DONE]\n\n', { status: 200 })
      }) as unknown as typeof fetch,
    })
    const shim = createWorkBuddyShim({ pool, client, catalog: new WorkBuddyCatalog(), region: 'cn' })
    shims.push(shim)
    await shim.ready
    const response = await chatRequest(shim)
    expect(response.status).toBe(200)
    expect(rateLimitedToken).not.toBe('')
    expect(refreshes).toBe(0)
    expect(isWorkBuddyRiskCircuitOpen('cn')).toBe(false)
  })

  it('global session_dead keeps its existing cross-account refresh/rotate path and never trips CN circuit', async () => {
    const pool = await makePool(2, async () => {
      throw new Error('401 12153 refresh token failed: invalid_grant')
    }, 'www.workbuddy.ai')
    const deadTokens = new Set<string>([pool.list()[0]!.credential.accessToken])
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async (_url: unknown, init: RequestInit) => {
        const token = String(((init.headers ?? {}) as Record<string, string>)['Authorization']).replace('Bearer ', '')
        if (deadTokens.has(token)) return new Response('{"code":401,"msg":"invalid_token"}', { status: 401 })
        return new Response('data: {"ok":true}\n\ndata: [DONE]\n\n', { status: 200 })
      }) as unknown as typeof fetch,
    })
    const shim = createWorkBuddyShim({ pool, client, catalog: new WorkBuddyCatalog(), region: 'global' })
    shims.push(shim)
    await shim.ready
    const response = await chatRequest(shim)
    expect(response.status).toBe(200)
    expect(isWorkBuddyRiskCircuitOpen('cn')).toBe(false)
  })
})

describe('shim refresh deferral by refreshBackoff / uncertain outcome never writes false credentialDead marks', () => {
  async function makePool(
    count: number,
    refresh: (credential: WorkBuddyCredential) => Promise<{ accessToken: string; expiresInSec: number }>,
    domain = 'www.workbuddy.ai',
  ): Promise<WorkBuddyAccountPool> {
    const pool = new WorkBuddyAccountPool({
      authDirs: [await fakeAuthDir(count, domain)],
      logger: { warn() {}, info() {}, error() {} },
      client: { refreshToken: refresh },
    })
    await pool.scan()
    return pool
  }

  function chatRequest(shim: { baseUrl(): string; token(): string }): Promise<Response> {
    return fetch(`${shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shim.token()}` },
      body: JSON.stringify({ model: 'hy4-preview', messages: [{ role: 'user', content: 'hi' }] }),
    })
  }

  it('global session_dead deferred by pre-existing refreshBackoff skips penalizeCredentialDead and rotates to next healthy account', async () => {
    let refreshes = 0
    const pool = await makePool(2, async (credential) => {
      refreshes += 1
      return { accessToken: `${credential.accessToken}-new`, expiresInSec: 3600 }
    })
    pool.list()[0]!.refreshBackoff = {
      reasonKey: 'transient:429', sameCount: 1, totalCount: 1, nextAttemptAtMs: Date.now() + 60_000, paused: false,
    }
    const chatTokens: string[] = []
    const firstToken = pool.list()[0]!.credential.accessToken
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async (_url: unknown, init: RequestInit) => {
        const token = String(((init.headers ?? {}) as Record<string, string>)['Authorization']).replace('Bearer ', '')
        chatTokens.push(token)
        if (token === firstToken) return new Response('{"code":401,"msg":"token expired"}', { status: 401 })
        return new Response('data: {"ok":true}\n\ndata: [DONE]\n\n', { status: 200 })
      }) as unknown as typeof fetch,
    })
    const shim = createWorkBuddyShim({ pool, client, catalog: new WorkBuddyCatalog(), region: 'global' })
    shims.push(shim)
    await shim.ready

    const response = await chatRequest(shim)
    expect(response.status).toBe(200)
    expect(refreshes).toBe(0) // RT never spent: backoff gate held
    expect(pool.deadCredentials()).toHaveLength(0)
    expect(pool.list()[0]!.credentialDeadUntilMs ?? 0).toBe(0)
    expect(chatTokens[0]).toBe(firstToken)
    expect(chatTokens.length).toBeGreaterThanOrEqual(2)
    expect(chatTokens[1]).not.toBe(firstToken)
    expect(chatTokens.slice(1)).not.toContain(firstToken)
    expect(isWorkBuddyRiskCircuitOpen('cn')).toBe(false)
  })

  it('global session_dead where refresh lands uncertain-after-send skips dead mark and rotates', async () => {
    let refreshes = 0
    const pool = await makePool(2, async () => {
      refreshes += 1
      throw new RefreshUncertainError('response lost after request sent')
    })
    const chatTokens: string[] = []
    const firstToken = pool.list()[0]!.credential.accessToken
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async (_url: unknown, init: RequestInit) => {
        const token = String(((init.headers ?? {}) as Record<string, string>)['Authorization']).replace('Bearer ', '')
        chatTokens.push(token)
        if (token === firstToken) return new Response('{"code":401,"msg":"token expired"}', { status: 401 })
        return new Response('data: {"ok":true}\n\ndata: [DONE]\n\n', { status: 200 })
      }) as unknown as typeof fetch,
    })
    const shim = createWorkBuddyShim({ pool, client, catalog: new WorkBuddyCatalog(), region: 'global' })
    shims.push(shim)
    await shim.ready

    const response = await chatRequest(shim)
    expect(response.status).toBe(200)
    expect(refreshes).toBe(1)
    expect(pool.list()[0]!.uncertainRefreshDigest).toBeDefined()
    expect(pool.deadCredentials()).toHaveLength(0)
    expect(chatTokens[0]).toBe(firstToken)
    expect(chatTokens.length).toBeGreaterThanOrEqual(2)
    expect(chatTokens[1]).not.toBe(firstToken)
    expect(chatTokens.slice(1)).not.toContain(firstToken)
    expect(isWorkBuddyRiskCircuitOpen('cn')).toBe(false)
  })

  it('CN 401/12153 riskRefusal with refreshBackoff deferral STILL marks dead, trips circuit and halts fan-out', async () => {
    let refreshes = 0
    const pool = await makePool(2, async (credential) => {
      refreshes += 1
      return { accessToken: `${credential.accessToken}-new`, expiresInSec: 3600 }
    }, 'www.workbuddy.cn')
    pool.list()[0]!.refreshBackoff = {
      reasonKey: 'transient:429', sameCount: 1, totalCount: 1, nextAttemptAtMs: Date.now() + 60_000, paused: false,
    }
    const chatTokens: string[] = []
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async (_url: unknown, init: RequestInit) => {
        const token = String(((init.headers ?? {}) as Record<string, string>)['Authorization']).replace('Bearer ', '')
        chatTokens.push(token)
        return new Response('{"code":401,"msg":"invalid_token"}', {
          status: 401,
          headers: { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer error="invalid_token"' },
        })
      }) as unknown as typeof fetch,
    })
    const shim = createWorkBuddyShim({ pool, client, catalog: new WorkBuddyCatalog(), region: 'cn' })
    shims.push(shim)
    await shim.ready

    const response = await chatRequest(shim)
    expect(response.status).toBe(401)
    const body = await response.json() as { error?: { code?: string } }
    expect(body.error?.code).toBe('session_dead')
    expect(refreshes).toBe(0)
    expect(chatTokens).toEqual([pool.list()[0]!.credential.accessToken])
    expect(isWorkBuddyRiskCircuitOpen('cn')).toBe(true)
    expect(pool.deadCredentials().map(a => a.id)).toContain(pool.list()[0]!.id)
  })

  it('pinned session skips refresh-deferred account on rotation instead of re-selecting it via pin', async () => {
    let refreshes = 0
    const pool = await makePool(2, async (credential) => {
      refreshes += 1
      return { accessToken: `${credential.accessToken}-new`, expiresInSec: 3600 }
    })
    const account0 = pool.list()[0]!
    const account1 = pool.list()[1]!
    account0.refreshBackoff = {
      reasonKey: 'transient:429', sameCount: 1, totalCount: 1, nextAttemptAtMs: Date.now() + 60_000, paused: false,
    }
    const sessionId = 'sess-pin-refresh-deferral'
    const sessionRoutes = new SessionRouteBook()
    sessionRoutes.pin(sessionId, account0.id)
    const chatTokens: string[] = []
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async (_url: unknown, init: RequestInit) => {
        const token = String(((init.headers ?? {}) as Record<string, string>)['Authorization']).replace('Bearer ', '')
        chatTokens.push(token)
        if (token === account0.credential.accessToken) {
          return new Response('{"code":401,"msg":"token expired"}', { status: 401 })
        }
        return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', { status: 200 })
      }) as unknown as typeof fetch,
    })
    const shim = createWorkBuddyShim({ pool, client, catalog: new WorkBuddyCatalog(), region: 'global', sessionRoutes })
    shims.push(shim)
    await shim.ready

    const response = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${shim.token()}`,
        'x-session-affinity': sessionId,
      },
      body: JSON.stringify({ model: 'hy4-preview', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(response.status).toBe(200)
    expect(refreshes).toBe(0)
    expect(pool.deadCredentials()).toHaveLength(0)
    expect(account0.credentialDeadUntilMs ?? 0).toBe(0)
    expect(chatTokens[0]).toBe(account0.credential.accessToken)
    expect(chatTokens[1]).toBe(account1.credential.accessToken)
    expect(chatTokens.slice(1)).not.toContain(account0.credential.accessToken)
    expect(sessionRoutes.pinned(sessionId)).toBe(account0.id)
    expect(isWorkBuddyRiskCircuitOpen('cn')).toBe(false)
  })
})

describe('scheduler skips all background openConversation paths during the CN risk circuit', () => {
  interface FakeClientState {
    openCalls: number
    summonCalls: number
  }

  function buildScheduler(circuitOpen: boolean): { scheduler: WorkBuddyScheduler; state: FakeClientState; invoke: (taskCode: string, jumpUrl?: string) => Promise<readonly TaskEventChain[]> } {
    resetWorkBuddyRiskCircuitsForTests()
    if (circuitOpen) tripWorkBuddyRiskCircuit('cn')
    const state: FakeClientState = { openCalls: 0, summonCalls: 0 }
    const credential = CN_CREDENTIAL
    const account = { id: 'acc-1', label: 'fake', credential } as unknown as WorkBuddyAccount
    const fakePool = {
      list: () => [account],
      accounts: [account],
    } as unknown as WorkBuddyAccountPool
    const fakeClient = {
      async listTasks() { return [] },
      async acceptTasks() {},
      async marketExpertList() {
        return [{ expertId: 'ex_1', expertType: 'agent', displayName: 'E', profession: 'p', version: '1.0.0', categories: [] }]
      },
      async reportDesktopEvents() { state.summonCalls += 1 },
      async openConversation() {
        state.openCalls += 1
        return { conversationId: 'conv-1', requestId: 'req-1' }
      },
    } as unknown as WorkBuddyUpstreamClient

    const scheduler = new WorkBuddyScheduler(fakePool, fakeClient, {
      enabled: true,
      accountDelayMs: 0,
      eventScoreWaitMs: 0,
      expertGapMs: 0,
    })
    const invoke = (taskCode: string, jumpUrl = ''): Promise<readonly TaskEventChain[]> => {
      const task = {
        taskCode,
        title: taskCode,
        jumpUrl,
        target: 1,
        current: 0,
        acceptStatus: 'in_progress',
        claimable: false,
        locked: false,
      } as unknown as WorkBuddyTask
      return (scheduler as unknown as {
        chainsFor(task: WorkBuddyTask, credential: WorkBuddyCredential): Promise<readonly TaskEventChain[]>
      }).chainsFor(task, credential)
    }
    return { scheduler, state, invoke }
  }

  it('skips skill_1, expert family, expert_5 and Expert_lighthouse conversation opens while circuit is open', async () => {
    const { state, invoke } = buildScheduler(true)
    const jumpUrl = 'workbuddy://experts?expertId=ex_1'
    for (const code of ['skill_1', 'expert_use_maidehao', 'expert_5', 'Expert_lighthouse']) {
      const chains = await invoke(code, jumpUrl)
      expect(chains, code).toEqual([])
    }
    expect(state.openCalls).toBe(0)
    // Summon events are not fired ahead of a skipped conversation either.
    expect(state.summonCalls).toBe(0)

    // Non-chat task chains are unaffected by the chat-only circuit.
    const nonChat = await invoke('Buddy_App')
    expect(nonChat.length).toBe(1)
  })

  it('opens background conversations normally once the circuit is closed', async () => {
    const { state, invoke } = buildScheduler(false)
    const jumpUrl = 'workbuddy://experts?expertId=ex_1'
    for (const code of ['skill_1', 'expert_use_maidehao', 'expert_5', 'Expert_lighthouse']) {
      const chains = await invoke(code, jumpUrl)
      expect(chains.length, code).toBeGreaterThan(0)
    }
    expect(state.openCalls).toBe(4)
  })
})
