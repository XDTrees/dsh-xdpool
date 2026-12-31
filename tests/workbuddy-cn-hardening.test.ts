/**
 * Commit 1 WorkBuddy CN hardening tests:
 * - quota_probe / catalog_fetch header alignment (CN client UA, X-IDE-* / X-Client-* / X-Product / X-Domain, no cross-origin Origin/Referer);
 * - gateway_401_html (APISIX HTML 401) never writes credentialDead / revokedRefreshSha256 and never spends a refresh token;
 * - fetchModels retry ladder excludes 401 / gateway_401_html (no [1s,3s,8s] blind retries);
 * - same-account concurrent quota_probe in-flight sharing and short-window dedupe (refresh=1 single direct read);
 * - catalog seed failover and eligible-candidate filtering (including revokedRefreshSha256);
 * - non-conflicting gap items (~/.workbuddy/auth read-only source, 11128 bounded same-account rescue without cross-account RT spend,
 *   11141 risk_blocked cooldown, Offline user session not found session_dead, 5.13.4 global catalog UAs).
 *
 * 100% offline: all homes/dirs use tmpdir(), all upstream fetches are mocked, only local loopback shim is started.
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyAccountPool, defaultDesktopAuthDirs, workbuddyAccountId, type WorkBuddyCredential } from '../src/accounts.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { createWorkBuddyShim } from '../src/shim.ts'
import {
  GATEWAY_REJECTION_MESSAGE,
  GLOBAL_CATALOG_CLI_UA_5134,
  GLOBAL_CATALOG_DESKTOP_UA_5134,
  WorkBuddyUpstreamClient,
  classifyEnvelopeCode,
  classifyUpstreamError,
  cnCatalogHeaders,
  globalCatalogHeaders,
  quotaProbeHeaders,
} from '../src/upstream.ts'
import {
  credentialOwnerOf,
  isBareWorkBuddy401,
  isReadOnlyCredentialOwner,
} from '../src/workbuddy-auth-policy.ts'
import { resetWorkBuddyRiskCircuitsForTests } from '../src/workbuddy-risk-circuit.ts'
import { poolWebStatus } from '../src/web-status.ts'
import {
  CHANNEL_RESCUE_SYSTEM_HEAD,
  channelRescueForceNeutralHead,
  channelRescueForceSystemHead,
  channelRescuePerturbFingerprints,
} from '../src/wb-channel-rescue.ts'
import { seedCatalogsWithFailover } from '../src/wb-seed.ts'

let tempRoot = ''
let shims: { close(): Promise<void> }[] = []

beforeEach(async () => {
  resetWorkBuddyRiskCircuitsForTests()
  tempRoot = await mkdtemp(join(tmpdir(), 'xdpool-wb-c1-'))
  const home = join(tempRoot, 'dsh-home')
  await mkdir(join(home, '.xdpool'), { recursive: true })
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('WORKBUDDY_AUTH_FILE', '')
})

afterEach(async () => {
  for (const shim of shims.splice(0)) await shim.close().catch(() => undefined)
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  resetWorkBuddyRiskCircuitsForTests()
  if (tempRoot !== '') await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
})

function cred(tag: string, overrides: Partial<WorkBuddyCredential> = {}): WorkBuddyCredential {
  return {
    accessToken: `at-${tag}-token`,
    refreshToken: `rt-${tag}-token`,
    expiresAtMs: Date.now() + 3_600_000,
    expiresInSec: 3600,
    lastRefreshAtMs: Date.now(),
    sourcePath: join(tempRoot, 'auth', `${tag}.info`),
    domain: 'www.workbuddy.cn',
    uid: `uid-${tag}`,
    enterpriseId: `ent-${tag}`,
    ...overrides,
  }
}

function creditsJson(total = 88): Response {
  return new Response(JSON.stringify({
    code: 0,
    msg: 'ok',
    data: { Response: { Data: { Accounts: [{ CapacitySize: 100, CapacityRemain: total, PackageName: 'test-pack' }] } } },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

function sseOk(content = 'ok'): Response {
  return new Response(
    `data: ${JSON.stringify({ id: 'chatcmpl-c1', object: 'chat.completion.chunk', created: 1, model: 'hy4-preview', choices: [{ index: 0, delta: { content } }] })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  )
}

const APISIX_401_HTML = '<html><head><title>401 Authorization Required</title></head><body>openresty APISIX gateway</body></html>'

async function seedPool(credentials: WorkBuddyCredential[], client: Partial<WorkBuddyUpstreamClient> = {}, options: { disabledAccountIds?: string[] } = {}) {
  const pool = new WorkBuddyAccountPool({
    authDirs: [],
    client: {
      refreshToken: vi.fn(async (c: WorkBuddyCredential) => ({ accessToken: `${c.accessToken}-new`, expiresInSec: 3600 })),
      fetchCredits: vi.fn(async () => ({ total: 88 })),
      ...client,
    } as unknown as WorkBuddyUpstreamClient,
    disabledAccountIds: options.disabledAccountIds ?? [],
    logger: { warn: () => undefined, info: () => undefined },
  })
  pool.applyExternalSource(async () => credentials)
  await pool.scan()
  return pool
}

describe('CN quota_probe and catalog_fetch headers', () => {
  it('quota_probe uses CN CLIENT_UA with X-IDE-* and X-Product, never desktop 5.12.5 workbuddy-ai UA', async () => {
    const c = cred('hdr')
    const headers = quotaProbeHeaders(c)
    expect(headers['User-Agent']).toBe('WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')
    expect(headers['User-Agent']).not.toContain('workbuddy-ai')
    expect(headers['X-Product']).toBe('SaaS')
    expect(headers['X-Product-Code']).toBe('workbuddy')
    expect(headers['X-Domain']).toBe('www.workbuddy.cn')
    expect(headers['X-User-Id']).toBe(c.uid)
    expect(headers['X-IDE-Name']).toBeTruthy()
    expect(headers['X-IDE-Type']).toBeTruthy()
    expect(headers['X-IDE-Version']).toBeTruthy()
    expect(headers['X-Client-Version']).toBeTruthy()
    expect(headers['X-Client-Product']).toBe('WorkBuddy')
    expect(headers['X-Enterprise-Id']).toBe(c.enterpriseId)
    expect(headers['X-Tenant-Id']).toBe(c.enterpriseId)

    const seen: { url: string; headers: Record<string, string> }[] = []
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async (url: unknown, init?: RequestInit) => {
        seen.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> })
        return creditsJson(50)
      }) as unknown as typeof fetch,
    })
    await client.fetchCredits(c)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe('https://www.codebuddy.cn/v2/billing/meter/get-user-resource')
    expect(seen[0]!.headers['User-Agent']).toBe('WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')
    expect(seen[0]!.headers['X-IDE-Name']).toBeTruthy()
  })

  it('cnCatalogHeaders carries X-Product / X-Domain / X-User-Id / X-IDE-* / X-Client-* and no cross-origin Origin/Referer', () => {
    const c = cred('cat')
    const headers = cnCatalogHeaders(c)
    expect(headers['User-Agent']).toBe('WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')
    expect(headers['X-Product']).toBe('SaaS')
    expect(headers['X-Domain']).toBe('www.workbuddy.cn')
    expect(headers['X-User-Id']).toBe(c.uid)
    expect(headers['X-IDE-Name']).toBeTruthy()
    expect(headers['X-IDE-Version']).toBeTruthy()
    expect(headers['X-Client-Version']).toBeTruthy()
    expect(headers['X-Client-Product']).toBe('WorkBuddy')
    expect(headers).not.toHaveProperty('Origin')
    expect(headers).not.toHaveProperty('Referer')
  })

  it('global catalog exposes 5.13.4 desktop and CLI headers', () => {
    const g = cred('g', { domain: 'www.workbuddy.ai', uid: 'gid' })
    expect(GLOBAL_CATALOG_DESKTOP_UA_5134).toBe('WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.185.0')
    expect(GLOBAL_CATALOG_CLI_UA_5134).toBe('WorkBuddy/5.13.4 WorkBuddy/5.13.4 CLI/2.185.0')
    const desktop = globalCatalogHeaders(g, GLOBAL_CATALOG_DESKTOP_UA_5134)
    expect(desktop['User-Agent']).toBe(GLOBAL_CATALOG_DESKTOP_UA_5134)
    expect(desktop['X-IDE-Version']).toBe('5.13.4')
    expect(desktop['X-Domain']).toBe('www.workbuddy.ai')
    const cli = globalCatalogHeaders(g, GLOBAL_CATALOG_CLI_UA_5134)
    expect(cli['User-Agent']).toBe(GLOBAL_CATALOG_CLI_UA_5134)
  })

  it('quota_probe in-flight shares concurrent callers and short-window dedupes, while force and distinct tokens stay separate', async () => {
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async () => {
        calls += 1
        await gate
        return creditsJson(calls)
      }) as unknown as typeof fetch,
    })
    const c = cred('dedupe')
    const p1 = client.fetchCredits(c)
    const p2 = client.fetchCredits(c)
    const p3 = client.fetchCredits(c)
    expect(calls).toBe(1)
    release()
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    expect(r1).toEqual(r2)
    expect(r2).toEqual(r3)

    // Short-window settled dedupe (non-force) reuses the recent answer.
    await client.fetchCredits(c)
    expect(calls).toBe(1)
    // refresh=1 semantics: force bypasses the settled cache for a single direct read.
    await client.fetchCredits(c, undefined, { force: true })
    expect(calls).toBe(2)
    // Distinct account/token never shares another account's cached credits.
    await client.fetchCredits(cred('other'))
    expect(calls).toBe(3)
  })
})

describe('gateway_401_html handling and retry storm cut-off', () => {
  it('web-status gateway_401_html does not penalize credentialDead, does not revoke or refresh, and records the error kind', async () => {
    const c = cred('probe401')
    const refreshSpy = vi.fn(async (k: WorkBuddyCredential) => ({ accessToken: `${k.accessToken}-new`, expiresInSec: 3600 }))
    const pool = await seedPool([c], { refreshToken: refreshSpy })
    const penalizeDead = vi.spyOn(pool, 'penalizeCredentialDead')
    const rejection = Object.assign(new Error(GATEWAY_REJECTION_MESSAGE), {
      httpStatus: 401,
      contentType: 'text/html',
      failureKind: 'gateway_401_html',
    })
    const upstream = {
      fetchCredits: vi.fn(async () => { throw rejection }),
      fetchCheckinStatus: vi.fn(async () => ({ active: false, todayCheckedIn: false })),
    } as unknown as WorkBuddyUpstreamClient
    const catalog = new WorkBuddyCatalog()

    const deps: Parameters<typeof poolWebStatus>[0] = {
      pool,
      client: upstream,
      catalogs: { cn: catalog, global: new WorkBuddyCatalog() },
    }
    const doc = await poolWebStatus(deps, 'cn', { force: true })
    expect(doc.accounts[0]?.credentialDead).toBe(false)
    expect(doc.accounts[0]?.creditsErrorKind).toBe('gateway_401_html')
    expect(penalizeDead).not.toHaveBeenCalled()
    expect(refreshSpy).not.toHaveBeenCalled()
    const after = pool.list('cn')[0]!
    expect(after.credentialDeadUntilMs ?? 0).toBe(0)
    expect(after.revokedRefreshSha256 ?? '').toBe('')
  })

  it('fetchModels does not retry ladder on APISIX HTML 401 or HTTP 401 JSON, even with a non-zero backoff ladder', async () => {
    for (const body of [APISIX_401_HTML, JSON.stringify({ code: 40100, msg: 'unauthorized token' })]) {
      const urls: string[] = []
      const client = new WorkBuddyUpstreamClient({
        catalogRetryBackoffMs: [20, 20, 20],
        fetchImpl: (async (url: unknown) => {
          urls.push(String(url))
          return new Response(body, { status: 401, headers: { 'content-type': body.startsWith('<html') ? 'text/html' : 'application/json' } })
        }) as unknown as typeof fetch,
      })
      const started = Date.now()
      await expect(client.fetchModels(cred('cat401'))).rejects.toThrow()
      expect(Date.now() - started).toBeLessThan(1000)
      // Single attempt only: /v3 fallback to /v2 inside the attempt, and ZERO outer ladder retries.
      expect(urls).toEqual([
        'https://copilot.tencent.com/v3/config',
        'https://copilot.tencent.com/v2/enterprises/personal/models',
      ])
    }
  })
})

describe('catalog seed failover', () => {
  it('switches to the next eligible candidate on 401 / timeout / failure and only falls back after all fail', async () => {
    const c1 = cred('s1')
    const c2 = cred('s2')
    const c3 = cred('s3')
    const catalogs = { cn: new WorkBuddyCatalog(), global: new WorkBuddyCatalog() }
    const tried: string[] = []

    const result = await seedCatalogsWithFailover({
      candidates: region => (region === 'cn' ? [c1, c2, c3].map(credential => ({ credential })) : []),
      fetchModels: async credential => {
        tried.push(credential.accessToken)
        if (credential === c1) throw Object.assign(new Error('gateway 401'), { httpStatus: 401 })
        if (credential === c2) throw new Error('fetch failed (simulated timeout)')
        return [{ id: 'hy4-preview', name: 'Hy4 Preview' }] as never
      },
      catalogs,
      onWarn: () => undefined,
    })
    expect(tried).toEqual([c1.accessToken, c2.accessToken, c3.accessToken])
    expect(result.regions.cn).toMatchObject({ source: 'live', models: 1 })
    expect(catalogs.cn.currentSource()).toBe('live')

    const failCatalog = new WorkBuddyCatalog()
    const failSpy = vi.spyOn(failCatalog, 'noteFetchFailure')
    const allFail = await seedCatalogsWithFailover({
      candidates: region => (region === 'cn' ? [{ credential: c1 }, { credential: c2 }] : []),
      fetchModels: async () => { throw new Error('gateway_401_html') },
      catalogs: { cn: failCatalog, global: new WorkBuddyCatalog() },
    })
    expect(failSpy).toHaveBeenCalledTimes(1)
    expect(allFail.regions.cn.source).toBe('fallback')
  })

  it('catalogSeedCandidates skips disabled, cooling, credentialDead, revokedRefreshSha256-matching and expired accounts', async () => {
    const good = cred('good')
    const disabled = cred('disabled')
    const cooling = cred('cooling')
    const dead = cred('dead')
    const revoked = cred('revoked')
    const expired = cred('expired', { expiresAtMs: Date.now() - 1000 })
    const globalAcct = cred('global', { domain: 'www.workbuddy.ai' })
    const all = [good, disabled, cooling, dead, revoked, expired, globalAcct]

    const pool = await seedPool(all)
    const byTag = (tag: string) => pool.list().find(a => a.credential.uid === `uid-${tag}`)!
    ;(pool as unknown as { disabledIds: Set<string> }).disabledIds.add(workbuddyAccountId(disabled))
    pool.penalize(byTag('cooling').id, Date.now() + 120_000)
    pool.penalizeCredentialDead(byTag('dead').id)
    byTag('revoked').revokedRefreshSha256 = createHash('sha256').update(`workbuddy-refresh\0${revoked.refreshToken}`).digest('hex')

    const candidates = pool.catalogSeedCandidates('cn').map(a => a.credential.uid)
    expect(candidates).toEqual(['uid-good'])
    expect(pool.catalogSeedCandidates('global').map(a => a.credential.uid)).toEqual(['uid-global'])
  })
})

describe('non-conflicting gap items', () => {
  it('~/.workbuddy/auth is the first desktop auth dir and workbuddy-desktop-ai.info is a read-only live source', async () => {
    const home = join(tempRoot, 'fake-home')
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      const dirs = defaultDesktopAuthDirs(platform, home, {})
      expect(dirs[0]).toBe(join(home, '.workbuddy', 'auth'))
    }
    expect(defaultDesktopAuthDirs('win32', home, {})).toHaveLength(3)
    const linuxDirs = defaultDesktopAuthDirs('linux', home, {})
    expect(linuxDirs.some(d => d.includes('CodeBuddyExtension'))).toBe(true)

    const src = join(home, '.workbuddy', 'auth', 'workbuddy-desktop-ai.info')
    expect(credentialOwnerOf({ sourcePath: src })).toBe('desktop')
    expect(isReadOnlyCredentialOwner({ sourcePath: src })).toBe(true)

    // Real scan finds workbuddy-desktop-ai.info in a custom auth dir under tmpdir().
    const customAuth = join(tempRoot, 'custom-auth')
    await mkdir(customAuth, { recursive: true })
    const sessionFile = join(customAuth, 'workbuddy-desktop-ai.info')
    await writeFile(sessionFile, JSON.stringify({
      accessToken: 'ai-file-at-token', refreshToken: 'ai-file-rt-token', domain: 'www.workbuddy.cn',
      uid: 'uid-ai-file', expiresAt: Date.now() + 3600_000, enterpriseId: 'ent-ai',
    }), 'utf8')
    const pool = new WorkBuddyAccountPool({
      authDirs: [customAuth],
      client: { fetchCredits: vi.fn(async () => ({ total: 1 })), refreshToken: vi.fn() } as unknown as WorkBuddyUpstreamClient,
    })
    await pool.scan()
    expect(pool.list('cn').some(a => a.credential.accessToken === 'ai-file-at-token')).toBe(true)
  })

  it('11141 maps to risk_blocked and applies the 12h risk-block cooldown without credentialDead', async () => {
    expect(classifyEnvelopeCode(11141)).toBe('risk_blocked')
    expect(classifyUpstreamError(403, '{"code":11141,"msg":"risk control"}')).toBe('risk_blocked')
    expect(classifyUpstreamError(200, '{"code":11141,"msg":"risk control"}')).toBe('risk_blocked')

    const pool = await seedPool([cred('r11141')])
    const acct = pool.list('cn')[0]!
    pool.penalizeRiskBlocked(acct.id)
    const after = pool.list('cn')[0]!
    expect(after.cooldownUntilMs).toBeGreaterThan(Date.now() + 11 * 3_600_000)
    expect(after.credentialDeadUntilMs ?? 0).toBe(0)
  })

  it('Offline user session not found is session_dead (not bare401), while HTML 401 remains protected by bare401', () => {
    const body = '{"code":401,"msg":"Offline user session not found"}'
    expect(classifyUpstreamError(401, body)).toBe('session_dead')
    expect(isBareWorkBuddy401({ status: 401, body })).toBe(false)
    expect(isBareWorkBuddy401({ status: 401, body: APISIX_401_HTML })).toBe(true)
  })

  it('11128 rescue transforms touch only natural-language text and never tool_calls / arguments / keys', () => {
    const body = JSON.stringify({
      model: 'hy4-preview',
      messages: [
        { role: 'system', content: 'You are a custom bot. Follow rules carefully.' },
        { role: 'user', content: 'run tool with arguments unchanged' },
        {
          role: 'assistant',
          content: 'Sure thing, running now.',
          tool_calls: [{ id: 'call_11128_xyz', type: 'function', function: { name: 'apply_patch', arguments: '{"patch":"ply lsf apply_patch"}' } }],
        },
        { role: 'tool', tool_call_id: 'call_11128_xyz', content: 'tool result unchanged' },
      ],
    })
    for (const out of [
      channelRescueForceSystemHead(body),
      channelRescuePerturbFingerprints(body, false),
      channelRescuePerturbFingerprints(body, true),
      channelRescueForceNeutralHead(body),
    ]) {
      expect(out).toBeDefined()
      const parsed = JSON.parse(out!)
      expect(parsed.messages[0].content).toBeTruthy()
      expect(parsed.messages[1]).toEqual({ role: 'user', content: 'run tool with arguments unchanged' })
      expect(parsed.messages[2].tool_calls).toEqual(JSON.parse(body).messages[2].tool_calls)
      expect(parsed.messages[3]).toEqual(JSON.parse(body).messages[3])
      expect(parsed.model).toBe('hy4-preview')
    }

    // Rung 1 returns undefined when system already starts with the head (caller skips, never resends unchanged body).
    const headed = JSON.stringify({ messages: [{ role: 'system', content: `${CHANNEL_RESCUE_SYSTEM_HEAD}\nhello` }] })
    expect(channelRescueForceSystemHead(headed)).toBeUndefined()
    expect(channelRescueForceSystemHead('not json')).toBeUndefined()
    // Pure CJK string without insertable punctuation/spaces -> undefined rather than fake retry.
    const cjkOnly = JSON.stringify({ messages: [{ role: 'system', content: '你好' }] })
    expect(channelRescuePerturbFingerprints(cjkOnly, false)).toBeUndefined()
  })
})

describe('shim 11128 same-account bounded rescue (offline loopback)', () => {
  async function runShimScenario(behavior: (callIndex: number, bodyJson: string, auth: string) => Response) {
    const chatCalls: { body: Record<string, unknown>; auth: string }[] = []
    const fetchImpl = (async (url: unknown, init?: RequestInit) => {
      const href = String(url)
      if (href.includes('/chat/completions')) {
        const auth = String((init?.headers as Record<string, string> | undefined)?.['Authorization'] ?? '')
        const raw = typeof init?.body === 'string' ? init.body : ''
        chatCalls.push({ body: JSON.parse(raw) as Record<string, unknown>, auth })
        return behavior(chatCalls.length, raw, auth)
      }
      if (href.includes('billing/meter/get-user-resource')) return creditsJson(88)
      return new Response(JSON.stringify({ code: 0, data: { models: [{ id: 'hy4-preview', name: 'hy4-preview' }], agents: [{ name: 'cli', models: ['hy4-preview'] }] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    const client = new WorkBuddyUpstreamClient({ fetchImpl, catalogRetryBackoffMs: [] })
    const pool = new WorkBuddyAccountPool({
      authDirs: [],
      client: {
        refreshToken: vi.fn(async (c: WorkBuddyCredential) => ({ accessToken: `${c.accessToken}-new`, expiresInSec: 3600 })),
        fetchCredits: vi.fn(async () => ({ total: 88 })),
      } as unknown as WorkBuddyUpstreamClient,
      logger: { warn: () => undefined, info: () => undefined },
    })
    const creds = [cred('shim-a', { uid: 'uid-shim-a' }), cred('shim-b', { uid: 'uid-shim-b' })]
    pool.applyExternalSource(async () => creds)
    await pool.scan()

    const shim = createWorkBuddyShim({
      pool,
      client,
      catalog: new WorkBuddyCatalog(),
      region: 'cn',
      logger: { warn: () => undefined, info: () => undefined },
    })
    shims.push(shim)
    await shim.ready
    const res = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shim.token()}` },
      body: JSON.stringify({
        model: 'hy4-preview',
        messages: [
          { role: 'system', content: 'You are a custom coding assistant. Always think before answering the user.' },
          { role: 'user', content: 'hello' },
        ],
      }),
    })
    return { res, chatCalls, pool, creds }
  }

  const reject11128 = () => new Response(JSON.stringify({ code: 11128, msg: 'Illegal API invocation from an unapproved channel' }), {
    status: 400,
    headers: { 'content-type': 'application/json' },
  })

  it('recovers on a rescue rung on the SAME account, without cross-account retry, RT spend or dead mark', async () => {
    const { res, chatCalls, pool, creds } = await runShimScenario(callIndex => (callIndex === 1 ? reject11128() : sseOk('rescued')))
    expect(res.status).toBe(200)
    await res.text()
    expect(chatCalls.length).toBe(2)
    // Both calls hit the same account (not rotated to account 2).
    const tokens = new Set(chatCalls.map(c => c.auth))
    expect(tokens.size).toBe(1)
    // Second request differs from first and prepends the neutral head to the system message.
    const sysMsg = (chatCalls[1]!.body['messages'] as { role: string; content: string }[])[0]!
    expect(sysMsg.content.startsWith(CHANNEL_RESCUE_SYSTEM_HEAD)).toBe(true)
    expect(creds.every(c => pool.list().every(a => (a.credentialDeadUntilMs ?? 0) === 0))).toBe(true)
  })

  it('exhausts at most 1 + 4 attempts, returns 400 and never rotates accounts or penalizes the credential', async () => {
    const { res, chatCalls, pool } = await runShimScenario(() => reject11128())
    expect(res.status).toBe(400)
    await res.json()
    expect(chatCalls.length).toBeLessThanOrEqual(5)
    expect(chatCalls.length).toBeGreaterThanOrEqual(2)
    expect(new Set(chatCalls.map(c => c.auth)).size).toBe(1)
    for (const acct of pool.list('cn')) {
      expect(acct.credentialDeadUntilMs ?? 0).toBe(0)
      expect(acct.cooldownUntilMs ?? 0).toBeLessThanOrEqual(Date.now() + 1000)
      expect(acct.revokedRefreshSha256 ?? '').toBe('')
    }
  })
})
