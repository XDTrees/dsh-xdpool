/**
 * WorkBuddy hardening state machine (bare 401, affirmative revocation + backoff,
 * uncertain-refresh replay guard, conservative 5d margin + owner read-only,
 * 403/11140 12h isolation, pool-level CN breaker and relogin risk counter).
 *
 * 100% offline: every refresh/chat transport is mocked, all homes/dirs live under
 * `tmpdir()`, and no real tokens or account identifiers exist.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyAccountPool, workbuddyAccountId, type TokenRefresher, type WorkBuddyCredential } from '../src/accounts.ts'
import {
  accountStorePath,
  loadStoredAccounts,
  saveStoredAccounts,
  withAccountStoreTransaction,
  withRefreshLease,
  type PersistableAccount,
} from '../src/account-store.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { createWorkBuddyShim } from '../src/shim.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import {
  credentialIssuedAtMs,
  hasPositiveRevocationWording,
  isBareWorkBuddy401,
  isDeterministic12153,
  nextRefreshBackoff,
  resetWorkBuddyReloginWindowForTests,
  REFRESH_BACKOFF_STEPS_MS,
} from '../src/workbuddy-auth-policy.ts'
import {
  isWorkBuddyPoolBreakerOpen,
  isWorkBuddyRiskCircuitOpen,
  recordWorkBuddyPoolRevocation,
  resetWorkBuddyRiskCircuitsForTests,
  workBuddyPoolBreakerRemainingMs,
} from '../src/workbuddy-risk-circuit.ts'

interface TestWorld {
  root: string
  home: string
  authDir: string
  now: { value: number }
  warns: string[]
  refreshImpl: TokenRefresher['refreshToken']
  refreshSpy: ReturnType<typeof vi.fn<TokenRefresher['refreshToken']>>
}

const worlds: TestWorld[] = []
const shims: { close(): Promise<void> }[] = []

beforeEach(async () => {
  resetWorkBuddyRiskCircuitsForTests()
  resetWorkBuddyReloginWindowForTests()
  const root = await mkdtemp(join(tmpdir(), 'xdpool-wb-hard-'))
  const home = join(root, 'dsh-home')
  const authDir = join(root, 'auth')
  await mkdir(join(home, '.xdpool'), { recursive: true })
  await mkdir(authDir, { recursive: true })
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('WORKBUDDY_AUTH_FILE', '')
  worlds.push({
    root,
    home,
    authDir,
    now: { value: Date.now() },
    warns: [],
    refreshImpl: async credential => ({ accessToken: `${credential.accessToken}-new`, expiresInSec: 86_400 }),
    refreshSpy: vi.fn(),
  })
})

afterEach(async () => {
  for (const shim of shims.splice(0)) await shim.close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  resetWorkBuddyRiskCircuitsForTests()
  resetWorkBuddyReloginWindowForTests()
  for (const w of worlds.splice(0)) await rm(w.root, { recursive: true, force: true }).catch(() => undefined)
})

function currentWorld(): TestWorld {
  const w = worlds[worlds.length - 1]
  if (w === undefined) throw new Error('test world missing')
  w.refreshSpy = vi.fn((credential: WorkBuddyCredential) => w.refreshImpl(credential))
  w.refreshSpy.mockName('refreshToken')
  // Store the spy on a property that persists across pool constructions.
  const holder = w as TestWorld & { boundRefreshSpy?: ReturnType<typeof vi.fn<TokenRefresher['refreshToken']>> }
  if (holder.boundRefreshSpy === undefined) holder.boundRefreshSpy = w.refreshSpy
  return w
}

function boundRefresh(w: TestWorld): TokenRefresher['refreshToken'] {
  const holder = w as TestWorld & { boundRefreshSpy?: ReturnType<typeof vi.fn<TokenRefresher['refreshToken']>> }
  if (holder.boundRefreshSpy === undefined) {
    holder.boundRefreshSpy = vi.fn((credential: WorkBuddyCredential) => w.refreshImpl(credential))
  }
  return (credential: WorkBuddyCredential) => holder.boundRefreshSpy!(credential)
}

function refreshCallCount(w: TestWorld): number {
  const holder = w as TestWorld & { boundRefreshSpy?: ReturnType<typeof vi.fn<TokenRefresher['refreshToken']>> }
  return holder.boundRefreshSpy?.mock.calls.length ?? 0
}

function makeCredential(tag: string, overrides: Partial<WorkBuddyCredential> = {}): WorkBuddyCredential {
  const w = worlds[worlds.length - 1]!
  return {
    accessToken: `at-${tag}`,
    refreshToken: `rt-${tag}`,
    expiresAtMs: w.now.value + 3_600_000,
    expiresInSec: 3600,
    lastRefreshAtMs: w.now.value,
    sourcePath: join(w.authDir, `fixture-${tag}.json`),
    domain: 'www.workbuddy.cn',
    uid: `uid-${tag}`,
    owner: 'plugin',
    ...overrides,
  }
}

async function makePool(
  credentials: WorkBuddyCredential[],
  options: { persistent?: boolean; refreshRetryDelaysMs?: number[]; spacingRandom?: number } = {},
): Promise<WorkBuddyAccountPool> {
  const w = currentWorld()
  const persistent = options.persistent ?? false
  if (persistent) {
    await withAccountStoreTransaction(accountStorePath(), async () => {
      await saveStoredAccounts(accountStorePath(), credentials.map(credentialToStored))
    })
  }
  const pool = new WorkBuddyAccountPool({
    authDirs: credentials.length === 0 || credentials.every(c => c.sourcePath === '') ? [] : undefined,
    persistent,
    now: () => w.now.value,
    refreshRetryDelaysMs: options.refreshRetryDelaysMs ?? [0, 0, 0],
    proactiveSpacingRandom: () => options.spacingRandom ?? 0,
    client: { refreshToken: boundRefresh(w) },
    logger: {
      warn: (...args: unknown[]) => { w.warns.push(args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')) },
      info: () => undefined,
    },
  })
  if (persistent || credentials.length > 0) {
    // Seed via external source for non-persistent pools, and scan() for persistent store rows.
    if (!persistent) pool.applyExternalSource(async () => credentials)
    await pool.scan()
    // applyExternalSource synchronously replaced the list; for persistent pools force account ordering stable.
    if (!persistent) {
      // Source-backed list persists across subsequent scan() calls (source cached).
    }
  }
  return pool
}

function credentialToStored(credential: WorkBuddyCredential): PersistableAccount {
  const id = workbuddyAccountId(credential)
  return {
    id,
    label: credential.nickname ?? `acct-${id.slice(0, 8)}`,
    credential,
    savedAtMs: Date.now(),
  }
}

function idOf(pool: WorkBuddyAccountPool, index = 0): string {
  const account = pool.list()[index]
  if (account === undefined) throw new Error(`expected account at index ${index}`)
  return account.id
}

async function seedStore(rows: readonly WorkBuddyCredential[]): Promise<void> {
  await withAccountStoreTransaction(accountStorePath(), async () => {
    await saveStoredAccounts(accountStorePath(), rows.map(credentialToStored))
  })
}

async function startShim(pool: WorkBuddyAccountPool, fetchImpl: typeof fetch) {
  const w = currentWorld()
  // Isolate chat/completions traffic from shim's background fetchModels/openConversation probes.
  const chatOnlyFetch = (async (url: unknown, init?: RequestInit) => {
    if (!String(url).includes('/chat/completions')) {
      return new Response(JSON.stringify({ code: 0, data: { models: [] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return fetchImpl(url, init)
  }) as unknown as typeof fetch
  const client = new WorkBuddyUpstreamClient({ fetchImpl: chatOnlyFetch })
  const shim = createWorkBuddyShim({
    pool,
    client,
    catalog: new WorkBuddyCatalog(),
    region: 'cn',
    logger: { warn: (...a: unknown[]) => { w.warns.push(a.map(String).join(' ')) }, info: () => undefined },
  })
  shims.push(shim)
  await shim.ready
  return shim
}

function postChat(shim: { baseUrl(): string; token(): string }): Promise<Response> {
  return fetch(`${shim.baseUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shim.token()}` },
    body: JSON.stringify({ model: 'hy4-preview', messages: [{ role: 'user', content: 'hi' }] }),
  })
}

function sseResponse(content = 'ok'): Response {
  return new Response(
    `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'hy4-preview', choices: [{ index: 0, delta: { content } }] })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  )
}

describe('policy primitives', () => {
  it('detects affirmative revocation wording only (with negation guards) and distinguishes bare 401', () => {
    expect(hasPositiveRevocationWording('401 refresh token revoked')).toBe(true)
    expect(hasPositiveRevocationWording('{"code":401,"msg":"Session has been revoked"}')).toBe(true)
    expect(hasPositiveRevocationWording('{"code":12153,"msg":"session revoked"}')).toBe(true)
    expect(hasPositiveRevocationWording('12153 Offline user session not found')).toBe(true)
    expect(hasPositiveRevocationWording('{"code":401,"msg":"invalid_grant"}')).toBe(false)
    expect(hasPositiveRevocationWording('{"code":12153,"msg":"refresh token failed"}')).toBe(false)
    expect(hasPositiveRevocationWording('12153 refresh token is not revoked')).toBe(false)
    expect(hasPositiveRevocationWording('401 revoked:false')).toBe(false)
    expect(hasPositiveRevocationWording('revoked')).toBe(false) // no 12153 or 401 context

    expect(isBareWorkBuddy401({ status: 401, body: '{"code":401,"msg":"unauthorized"}' })).toBe(true)
    expect(isBareWorkBuddy401({ status: 401, body: '<html><head><title>401</title></head><body>openresty</body></html>' })).toBe(true)
    expect(isBareWorkBuddy401({ status: 401, body: '{"code":401,"msg":"unauthorized"}', wwwAuthenticate: 'Bearer error="invalid_token"' })).toBe(false)
    expect(isBareWorkBuddy401({ status: 401, body: '{"error":"invalid_token"}' })).toBe(false)
    expect(isBareWorkBuddy401({ status: 401, body: '{"code":401,"msg":"token expired"}' })).toBe(false)
    expect(isBareWorkBuddy401({ status: 401, body: '{"code":12153,"msg":"unauthorized"}' })).toBe(false)
    expect(isBareWorkBuddy401({ status: 403, body: 'unauthorized' })).toBe(false)
    expect(isDeterministic12153({ businessCode: 12153, message: 'msg' })).toBe(true)
  })
})

describe('bare 401 (without invalid_token) never spends RT or marks dead', () => {
  for (const [label, body, contentType] of [
    ['JSON bare 401', '{"code":401,"msg":"unauthorized"}', 'application/json'],
    ['APISIX/OpenResty HTML 401', '<html><head><title>401 Authorization Required</title></head><body>nginx</body></html>', 'text/html'],
  ] as const) {
    it(`${label} via chat does 0 refreshes, 0 cross-account retries, 0 dead/revoked marks, and logs the classification`, async () => {
      const w = currentWorld()
      const pool = await makePool([makeCredential('a'), makeCredential('b')])
      const firstId = idOf(pool, 0)
      const chatTokens: string[] = []
      const shim = await startShim(pool, (async (_url: unknown, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>
        chatTokens.push(String(headers['Authorization'] ?? ''))
        return new Response(body, { status: 401, headers: { 'Content-Type': contentType } })
      }) as unknown as typeof fetch)

      const response = await postChat(shim)
      expect(response.status).toBe(401)
      expect(chatTokens).toHaveLength(1) // never rotated to the second account
      expect(refreshCallCount(w)).toBe(0)
      expect(pool.deadCredentials()).toHaveLength(0)
      expect(pool.list().every(a => (a.credentialDeadUntilMs ?? 0) === 0 && a.revokedRefreshSha256 === undefined)).toBe(true)
      expect(pool.list().find(a => a.id === firstId)?.credential.accessToken).toBe('at-a')
      expect(w.warns.some(line => line.includes('401 without invalid_token'))).toBe(true)
      expect(isWorkBuddyRiskCircuitOpen('cn')).toBe(false)
      expect(isWorkBuddyPoolBreakerOpen('cn')).toBe(false)
    })
  }

  it('retries once on the SAME account when local store gained a fresher access token, and still refuses a second bare 401 without refresh', async () => {
    const w = currentWorld()
    const c = makeCredential('a')
    const pool = await makePool([c], { persistent: true })
    const accountId = idOf(pool)
    const seenTokens: string[] = []
    let useFreshInStore = true
    w.refreshImpl = async () => { throw new Error('must not refresh on bare 401') }

    const shim = await startShim(pool, (async (_url: unknown, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      const token = String(headers['Authorization'] ?? '').replace('Bearer ', '')
      seenTokens.push(token)
      if (token === 'at-a' && useFreshInStore) {
        // External process rotates ONLY the local store row while request is in flight.
        await withAccountStoreTransaction(accountStorePath(), async () => {
          const rows = await loadStoredAccounts(accountStorePath())
          for (const row of rows) {
            row.credential = {
              ...row.credential,
              accessToken: 'at-from-disk',
              lastRefreshAtMs: w.now.value + 1_000,
              expiresAtMs: w.now.value + 3_700_000,
            }
          }
          await saveStoredAccounts(accountStorePath(), rows)
        })
      }
      return token === 'at-from-disk' && useFreshInStore
        ? sseResponse('fresh')
        : new Response('{"code":401,"msg":"unauthorized"}', { status: 401, headers: { 'Content-Type': 'application/json' } })
    }) as unknown as typeof fetch)

    const response = await postChat(shim)
    expect(response.status).toBe(200)
    expect(seenTokens).toEqual(['at-a', 'at-from-disk'])
    expect(refreshCallCount(w)).toBe(0)
    expect(pool.deadCredentials()).toHaveLength(0)
    expect(pool.list()[0]?.credential.accessToken).toBe('at-from-disk')
    expect(w.warns.some(line => line.includes('401 without invalid_token'))).toBe(true)
    expect(accountId).toBe(idOf(pool))

    // Now make even the new token hit bare 401 (no newer store row): must NOT rotate/refresh.
    useFreshInStore = false
    const shim2ClientTokensBefore = seenTokens.length
    const response2 = await postChat(shim)
    expect(response2.status).toBe(401)
    expect(seenTokens.slice(shim2ClientTokensBefore)).toEqual(['at-from-disk'])
    expect(refreshCallCount(w)).toBe(0)
    expect(pool.deadCredentials()).toHaveLength(0)
  })
})

describe('affirmative revocation vs backoff chain and success reset', () => {
  for (const [label, errorFactory] of [
    ['explicit 401 refresh token revoked', () => Object.assign(new Error('workbuddy refresh http 401: refresh token revoked'), { httpStatus: 401, businessCode: 401 })],
    ['Session has been revoked', () => Object.assign(new Error('workbuddy refresh http 401: Session has been revoked'), { httpStatus: 401, businessCode: 401 })],
    ['revoked with 12153', () => Object.assign(new Error('12153 session revoked'), { httpStatus: 401, businessCode: 12153 })],
  ] as const) {
    it(`persists revocation digest and stops routing for ${label} while keeping RT for re-login`, async () => {
      const w = currentWorld()
      w.refreshImpl = async () => { throw errorFactory() }
      const pool = await makePool([makeCredential('r'), makeCredential('other')], { persistent: true })
      const accountId = idOf(pool)
      const markSpy = vi.spyOn(pool, 'markRefreshTokenInvalid')
      const beforeRt = pool.list()[0]!.credential.refreshToken

      expect(await pool.refreshAccount(accountId, { force: true })).toBe(false)
      expect(markSpy).toHaveBeenCalledTimes(1)
      expect(pool.list()[0]?.revokedRefreshSha256).toBeDefined()
      expect(pool.list()[0]?.credential.refreshToken).toBe(beforeRt) // token kept, not cleared
      expect(pool.list()[0]?.credentialDeadUntilMs ?? 0).toBe(0) // durable revocation marker, not a timed cooldown guess
      expect(pool.deadCredentials().map(a => a.id)).toEqual([accountId]) // parked from routing by revocation
      expect(await pool.acquire(undefined, 'cn')).not.toBeUndefined() // 'other' is picked instead
      expect((await pool.acquire(undefined, 'cn'))?.id).not.toBe(accountId)

      // Survives restart: re-created pool refuses to spend RT or route it.
      const restarted = new WorkBuddyAccountPool({
        authDirs: [],
        persistent: true,
        client: { refreshToken: boundRefresh(w) },
        logger: { warn: () => undefined },
      })
      await restarted.scan()
      const reloaded = restarted.list().find(a => a.id === accountId)!
      expect(reloaded.revokedRefreshSha256).toBeDefined()
      expect(reloaded.credential.refreshToken).toBe(beforeRt)
      const callsBefore = refreshCallCount(w)
      await restarted.refreshAccount(accountId, { force: true })
      expect(refreshCallCount(w)).toBe(callsBefore) // no new upstream refresh call on the dead RT
    })
  }

  it('bare invalid_grant, bare 12153 without revocation wording, 5xx, 429 and network errors only back off and never call markRefreshTokenInvalid', async () => {
    const w = currentWorld()
    const cases: unknown[] = [
      Object.assign(new Error('workbuddy refresh http 400: invalid_grant'), { httpStatus: 400 }),
      Object.assign(new Error('workbuddy upstream session_dead (http 401): {"code":12153,"msg":"refresh token failed"}'), { httpStatus: 401, businessCode: 12153 }),
      Object.assign(new Error('workbuddy refresh http 503: service unavailable'), { httpStatus: 503 }),
      Object.assign(new Error('workbuddy refresh http 429: too many requests'), { httpStatus: 429 }),
      new TypeError('socket hang up'),
    ]
    for (const err of cases) {
      w.refreshImpl = async () => { throw err }
      w.now.value = Date.now() + 5_000
      const pool = await makePool([makeCredential('nb')], { persistent: true })
      const accountId = idOf(pool)
      const markSpy = vi.spyOn(pool, 'markRefreshTokenInvalid')

      // 1st failure -> 1 minute backoff, no persistent dead/revoked flag, old AT retained.
      expect(await pool.refreshAccount(accountId, { force: true })).toBe(true)
      expect(markSpy).not.toHaveBeenCalled()
      const account = pool.list()[0]!
      expect(account.revokedRefreshSha256).toBeUndefined()
      expect(account.credentialDeadUntilMs ?? 0).toBe(0)
      expect(account.credential.accessToken).toBe('at-nb')
      expect(account.refreshBackoff?.sameCount).toBe(1)
      expect(account.refreshBackoff?.nextAttemptAtMs).toBe(w.now.value + REFRESH_BACKOFF_STEPS_MS[0])

      // Inside backoff window: even force refresh never spends RT.
      const calls = refreshCallCount(w)
      await pool.refreshAccount(accountId, { force: true })
      expect(refreshCallCount(w)).toBe(calls)

      // Persisted store row does NOT carry a revoked digest.
      const stored = await loadStoredAccounts(accountStorePath())
      expect(stored.find(row => row.id === accountId)?.revokedRefreshSha256).toBeUndefined()
    }
  })

  it('backs off at 1/2/4/8/16 minutes, pauses after 6 consecutive same-reason or 12 cumulative failures, clears on success, and resets on restart', async () => {
    const w = currentWorld()
    w.refreshImpl = async () => {
      throw Object.assign(new Error('invalid_grant: user not found?'), { httpStatus: 400, businessCode: 400 })
    }
    // Remove 'not revoked' style text — pure invalid_grant message above has no revoked wording.
    w.refreshImpl = async () => {
      throw Object.assign(new Error('{"code":400,"msg":"invalid_grant"}'), { httpStatus: 400, businessCode: 400 })
    }
    const pool = await makePool([makeCredential('bo')], { persistent: true })
    const accountId = idOf(pool)

    for (let failure = 1; failure <= 6; failure += 1) {
      await pool.refreshAccount(accountId, { force: true })
      const backoff = pool.list()[0]!.refreshBackoff!
      expect(backoff.sameCount).toBe(failure)
      if (failure < 6) {
        expect(backoff.paused).toBe(false)
        const expectedStep = REFRESH_BACKOFF_STEPS_MS[Math.min(failure - 1, REFRESH_BACKOFF_STEPS_MS.length - 1)]!
        expect(backoff.nextAttemptAtMs - w.now.value).toBe(expectedStep)
        w.now.value = backoff.nextAttemptAtMs + 10
      } else {
        expect(backoff.paused).toBe(true)
      }
    }
    const spentBeforePause = refreshCallCount(w)
    w.now.value += 30 * 60_000
    await pool.refreshAccount(accountId, { force: true })
    expect(refreshCallCount(w)).toBe(spentBeforePause)
    expect(pool.list()[0]!.credential.refreshToken).toBe('rt-bo')
    expect(pool.list()[0]!.revokedRefreshSha256).toBeUndefined()

    // Business success clears the pause immediately.
    pool.noteServed(accountId)
    expect(pool.list()[0]!.refreshBackoff).toBeUndefined()
    await pool.refreshAccount(accountId, { force: true })
    expect(refreshCallCount(w)).toBe(spentBeforePause + 1)

    // Restart clears in-memory backoff (auto-refresh allowed again without re-login if not paused by digest).
    const restarted = new WorkBuddyAccountPool({
      authDirs: [],
      persistent: true,
      now: () => w.now.value,
      client: { refreshToken: boundRefresh(w) },
      logger: { warn: () => undefined },
    })
    await restarted.scan()
    expect(restarted.list()[0]!.refreshBackoff).toBeUndefined()
  })

  it('resets same-reason counter when reason key changes while keeping cumulative total', () => {
    let state: ReturnType<typeof nextRefreshBackoff> | undefined
    state = nextRefreshBackoff(state, 'reason-a', 1_000)
    state = nextRefreshBackoff(state, 'reason-a', 2_000)
    expect(state.sameCount).toBe(2)
    state = nextRefreshBackoff(state, 'reason-b', 3_000)
    expect(state.sameCount).toBe(1)
    expect(state.totalCount).toBe(3)
  })

  it('alternating reason keys do not trip the 6-same limit early, but pause at 12 total', () => {
    let state: ReturnType<typeof nextRefreshBackoff> | undefined
    const seenSame: number[] = []
    for (let i = 0; i < 12; i += 1) {
      state = nextRefreshBackoff(state, i % 2 === 0 ? 'alt-a' : 'alt-b', i * 60_000)
      seenSame.push(state.sameCount)
      if (i < 11) expect(state.paused).toBe(false)
    }
    expect(Math.max(...seenSame)).toBe(1)
    expect(state!.totalCount).toBe(12)
    expect(state!.paused).toBe(true)
  })

  it('post-renewal immediate 401 enters the same backoff chain without spending another RT until window elapses', async () => {
    const w = currentWorld()
    const pool = await makePool([makeCredential('pr')], { persistent: true })
    const accountId = idOf(pool)
    await pool.refreshAccount(accountId, { force: true })
    expect(refreshCallCount(w)).toBe(1)
    expect(pool.list()[0]!.credential.accessToken).toBe('at-pr-new')

    expect(pool.notePostRenewalRefusal(accountId)).toBe(true)
    expect(pool.list()[0]!.refreshBackoff?.nextAttemptAtMs).toBe(w.now.value + 60_000)
    // Even after window, force refresh in backoff is skipped; after 1 min it can retry once.
    w.now.value += 60_001
    await pool.refreshAccount(accountId, { force: true })
    expect(refreshCallCount(w)).toBe(2)
  })
})

describe('uncertain refresh digest (pre-send vs post-send result-unknown guard)', () => {
  it('retries pre-send failures (DNS/TLS/connect) up to 3 retries and never sets uncertainRefreshDigest', async () => {
    const w = currentWorld()
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      throw Object.assign(new TypeError('getaddrinfo ENOTFOUND fake.example'), { cause: { code: 'ENOTFOUND' } })
    }) as unknown as typeof fetch
    const upstream = new WorkBuddyUpstreamClient({ fetchImpl })
    const pool = new WorkBuddyAccountPool({
      authDirs: [],
      persistent: true,
      refreshRetryDelaysMs: [0, 0, 0],
      client: upstream,
      logger: { warn: (...a: unknown[]) => { w.warns.push(a.map(String).join(' ')) } },
    })
    await seedStore([makeCredential('dns')])
    await pool.scan()
    const accountId = idOf(pool)

    await pool.refreshAccount(accountId, { force: true })
    expect(calls).toBe(4) // 1 initial + 3 retries
    expect(pool.list()[0]!.uncertainRefreshDigest).toBeUndefined()
    expect(pool.list()[0]!.revokedRefreshSha256).toBeUndefined()
    const stored = await loadStoredAccounts(accountStorePath())
    expect(stored[0]!.uncertainRefreshDigest).toBeUndefined()
  })

  it('pre-send transient failures can succeed on retry without setting uncertainRefreshDigest', async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      if (calls < 3) {
        throw Object.assign(new TypeError('connect ECONNREFUSED'), { cause: { code: 'ECONNREFUSED' } })
      }
      return new Response(JSON.stringify({ code: 0, data: { accessToken: 'at-recovered', refreshToken: 'rt-new-1', expiresIn: 3600 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as unknown as typeof fetch
    const upstream = new WorkBuddyUpstreamClient({ fetchImpl })
    await seedStore([makeCredential('retry')]);
    const pool = new WorkBuddyAccountPool({
      authDirs: [],
      persistent: true,
      refreshRetryDelaysMs: [0, 0, 0],
      client: upstream,
      logger: { warn: () => undefined },
    })
    await pool.scan()
    await pool.refreshAccount(idOf(pool), { force: true })
    expect(calls).toBe(3)
    expect(pool.list()[0]!.credential.accessToken).toBe('at-recovered')
    expect(pool.list()[0]!.uncertainRefreshDigest).toBeUndefined()
  })

  const uncertainCases: readonly [string, (init: RequestInit) => Promise<Response> | never][] = [
    ['post-send timeout (TimeoutError)', () => { throw Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' }) }],
    ['post-send socket reset', () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }) }],
    ['HTTP 503 server error', async () => new Response('{"code":503,"msg":"upstream busy"}', { status: 503, headers: { 'Content-Type': 'application/json' } })],
    ['HTTP 302 redirect (manual)', async () => new Response('redirecting', { status: 302, headers: { Location: 'https://other.example/refresh' } })],
    ['HTTP 200 missing accessToken (incomplete)', async () => new Response('{"code":0,"data":{}}', { status: 200, headers: { 'Content-Type': 'application/json' } })],
    ['HTTP 200 unreadable body', async () => new Response('not-json', { status: 200, headers: { 'Content-Type': 'application/json' } })],
  ]

  for (const [label, handler] of uncertainCases) {
    it(`blocks automatic replay of old RT across restart after ${label}, keeps unexpired old AT serving, and clears on new credentials`, async () => {
      const w = currentWorld()
      let refreshCalls = 0
      const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
        refreshCalls += 1
        expect(init?.redirect).toBe('manual')
        return handler(init ?? {})
      }) as unknown as typeof fetch
      const makeFreshPool = () => new WorkBuddyAccountPool({
        authDirs: [],
        persistent: true,
        now: () => w.now.value,
        client: new WorkBuddyUpstreamClient({ fetchImpl }),
        logger: { warn: (...a: unknown[]) => { w.warns.push(a.map(String).join(' ')) } },
      })

      await seedStore([makeCredential('u')])
      const pool = makeFreshPool()
      await pool.scan()
      const accountId = idOf(pool)
      const oldRt = pool.list()[0]!.credential.refreshToken

      await pool.refreshAccount(accountId, { force: true })
      expect(refreshCalls).toBe(1)
      expect(pool.list()[0]!.revokedRefreshSha256).toBeUndefined()
      expect(pool.list()[0]!.uncertainRefreshDigest).toBeDefined()
      expect(pool.list()[0]!.credential.accessToken).toBe('at-u') // old AT untouched
      const stored = await loadStoredAccounts(accountStorePath())
      expect(stored[0]!.uncertainRefreshDigest).toBe(pool.list()[0]!.uncertainRefreshDigest)

      // Survives restart: restarted pool refuses to replay even with force: true, while AT still serves.
      const restarted = makeFreshPool()
      await restarted.scan()
      expect(restarted.list()[0]!.uncertainRefreshDigest).toBe(pool.list()[0]!.uncertainRefreshDigest)
      await restarted.refreshAccount(accountId, { force: true })
      await restarted.refreshAccount(accountId, {})
      expect(refreshCalls).toBe(1)
      const outcome = await restarted.credentialOutcome(accountId)
      expect(outcome.kind).toBe('ok')
      if (outcome.kind === 'ok') expect(outcome.credential.accessToken).toBe('at-u')
      const served = await restarted.acquire('hy4-preview', 'cn')
      expect(served?.credential.accessToken).toBe('at-u')
      expect(refreshCalls).toBe(1)

      // A newer external credential (different RT + newer timestamp) clears the uncertain digest.
      await withAccountStoreTransaction(accountStorePath(), async () => {
        const rows = await loadStoredAccounts(accountStorePath())
        for (const row of rows) {
          row.credential = {
            ...row.credential,
            accessToken: 'at-external-new',
            refreshToken: 'rt-external-new',
            lastRefreshAtMs: w.now.value + 60_000,
            expiresAtMs: w.now.value + 86_400_000,
          }
        }
        await saveStoredAccounts(accountStorePath(), rows)
      })
      await restarted.scan()
      const afterScan = restarted.list().find(a => a.id === accountId)!
      expect(afterScan.uncertainRefreshDigest).toBeUndefined()
      expect(afterScan.credential.refreshToken).toBe('rt-external-new')
      expect(oldRt).not.toBe(afterScan.credential.refreshToken)
    })
  }

  it('HTML gateway 401 on refresh is a business backoff (never RT revocation and never uncertain digest)', async () => {
    const fetchImpl = (async () => new Response('<html><title>401</title>openresty</html>', {
      status: 401,
      headers: { 'Content-Type': 'text/html' },
    })) as unknown as typeof fetch
    const w = currentWorld()
    await seedStore([makeCredential('html')]);
    const pool = new WorkBuddyAccountPool({
      authDirs: [],
      persistent: true,
      refreshRetryDelaysMs: [0, 0, 0],
      client: new WorkBuddyUpstreamClient({ fetchImpl }),
      logger: { warn: () => undefined },
    })
    await pool.scan()
    const accountId = idOf(pool)
    await pool.refreshAccount(accountId, { force: true })
    expect(pool.list()[0]!.uncertainRefreshDigest).toBeUndefined()
    expect(pool.list()[0]!.revokedRefreshSha256).toBeUndefined()
    expect(pool.list()[0]!.refreshBackoff).toBeDefined()
    expect(pool.deadCredentials()).toHaveLength(0)
  })
})

describe('conservative 5d margin, JWT iat / lastRefreshAtMs time base, and owner read-only', () => {
  it('uses min(5d, life*25%) with >=2*refreshLead floor and <=0.5*life cap so >5d does not refresh and <=5d does, and short tokens do not degenerate', async () => {
    const w = currentWorld()
    const day = 86_400_000
    const t0 = w.now.value
    const c28 = makeCredential('life28', {
      expiresInSec: 28 * 86_400,
      lastRefreshAtMs: t0,
      expiresAtMs: t0 + 28 * day,
    })
    const pool = await makePool([c28])
    const account = pool.list()[0]!

    expect(pool.needsRefresh(account.credential, t0 + 28 * day - 5 * day - 60_000)).toBe(false) // >5d remaining
    expect(pool.needsRefresh(account.credential, t0 + 28 * day - 5 * day)).toBe(true) // <=5d remaining

    // Short 1h token: 25% life = 15m (< refreshLead floor? floor is 2*5m = 10m -> 15m). Fresh 1h token not refreshed.
    const shortToken = makeCredential('short', {
      expiresInSec: 3600,
      lastRefreshAtMs: t0,
      expiresAtMs: t0 + 3_600_000,
    })
    expect(pool.needsRefresh(shortToken, t0)).toBe(false)
    expect(pool.needsRefresh(shortToken, t0 + 50 * 60_000)).toBe(true) // 10m remaining <= 15m margin

    // Tiny 8-minute token: margin capped at life*0.5 = 4m so a freshly minted token is not refreshed immediately.
    const tinyToken = makeCredential('tiny', {
      expiresInSec: 480,
      lastRefreshAtMs: t0,
      expiresAtMs: t0 + 480_000,
    })
    expect(pool.needsRefresh(tinyToken, t0)).toBe(false)

    // Proactive credentialOutcome end-to-end: >5d remaining does not call refresh, <=5d refreshes and writes lastRefreshAtMs.
    const w2 = currentWorld()
    const proactive = makeCredential('pro', {
      expiresInSec: 28 * 86_400,
      lastRefreshAtMs: w.now.value,
      expiresAtMs: w.now.value + 28 * day,
    })
    const persistentPool = await makePool([proactive], { persistent: true })
    const accountId = idOf(persistentPool)
    w2.now.value += 23 * day - 60_000 // remaining 4d 23h59m? No: 28 - (23d - 1m) = 5d + 1m => still >5d
    expect((await persistentPool.credentialOutcome(accountId)).kind).toBe('ok')
    expect(refreshCallCount(w2)).toBe(0)

    w2.now.value = proactive.expiresAtMs! - 4 * day - 23 * 3_600_000 // remaining 5d - 1h <= 5d
    // Ensure proactive spacing slot doesn't block non-force here (first proactive call sets slot only after decision).
    const outcome = await persistentPool.credentialOutcome(accountId)
    expect(outcome.kind).toBe('ok')
    expect(refreshCallCount(w2)).toBe(1)
    expect(persistentPool.list()[0]!.credential.lastRefreshAtMs).toBe(w2.now.value)
    const stored = await loadStoredAccounts(accountStorePath())
    expect(stored[0]!.credential.lastRefreshAtMs).toBe(w2.now.value)
  })

  it('computes issue time from lastRefreshAtMs -> JWT iat -> exp - expiresInSec, never file mtime or createdAt', async () => {
    const w = currentWorld()
    const now = w.now.value
    // Unsigned JWT with iat = now - 20d
    const iatSec = Math.floor((now - 20 * 86_400_000) / 1000)
    const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url')
    const jwt = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ iat: iatSec, exp: Math.floor((now + 8 * 86_400_000) / 1000) })}.sig`
    const noCreated: WorkBuddyCredential = {
      accessToken: jwt,
      refreshToken: 'rt-jwt',
      expiresAtMs: now + 8 * 86_400_000,
      expiresInSec: 28 * 86_400,
      sourcePath: '',
      domain: 'www.workbuddy.cn',
      uid: 'jwt-u',
      owner: 'plugin',
    } as WorkBuddyCredential
    expect(credentialIssuedAtMs(noCreated)).toBe(iatSec * 1000)

    // Anchor file on disk with fake mtime: result of needsRefresh must not change.
    const file = join(w.authDir, 'imported-snapshot.json')
    await writeFile(file, JSON.stringify({ accessToken: jwt, refreshToken: 'rt-jwt' }))
    const pool = await makePool([])
    await utimes(file, new Date(now - 200 * 86_400_000), new Date(now - 200 * 86_400_000))
    expect(pool.needsRefresh({ ...noCreated, sourcePath: file }, now)).toBe(false) // 8d remaining > 5d
    await utimes(file, new Date(now + 5 * 86_400_000), new Date(now + 5 * 86_400_000))
    expect(pool.needsRefresh({ ...noCreated, sourcePath: file }, now)).toBe(false)
    expect(pool.needsRefresh({ ...noCreated, expiresAtMs: now + 4 * 86_400_000 }, now)).toBe(true) // 4d <= 5d

    // lastRefreshAtMs overrides JWT iat: refreshed 1h ago with exp still iat+28d => issued = lastRefreshAtMs.
    const refreshed = { ...noCreated, lastRefreshAtMs: now - 3_600_000 }
    expect(credentialIssuedAtMs(refreshed)).toBe(now - 3_600_000)

    // Opaque token without lastRefreshAtMs or JWT iat falls back to expiresAtMs - expiresInSec.
    const baseOpaque = makeCredential('opaque', { accessToken: 'opaque-token', expiresInSec: 28 * 86_400, expiresAtMs: now + 20 * 86_400_000 })
    const { lastRefreshAtMs: _omit, ...opaque } = baseOpaque
    void _omit
    expect(credentialIssuedAtMs(opaque)).toBe(opaque.expiresAtMs - 28 * 86_400_000)
  })

  it('keeps desktop and imported (non-plugin-owned) credentials read-only on automatic paths: no RT spent, no source file rewrite, expired only returns externally-managed', async () => {
    const w = currentWorld()
    const desktopDoc = JSON.stringify({
      auth: {
        accessToken: 'at-desktop-old',
        refreshToken: 'rt-desktop',
        expiresAt: w.now.value - 10_000,
        expiresIn: 3600,
        domain: 'www.workbuddy.cn',
      },
      account: { uid: 'uid-desktop', nickname: 'Desktop' },
    })
    const desktopFile = join(w.authDir, 'workbuddy-desktop.info')
    await writeFile(desktopFile, desktopDoc)

    const importFile = join(w.authDir, 'snapshot-import.json')
    const importCredential = makeCredential('imp', {
      owner: 'import',
      accessToken: 'at-imp-valid',
      sourcePath: importFile,
      expiresAtMs: w.now.value + 30 * 60_000, // unexpired, 30m left
      lastRefreshAtMs: w.now.value - 25 * 86_400_000,
      expiresInSec: 28 * 86_400,
    })
    const importDoc = JSON.stringify({
      auth: {
        accessToken: importCredential.accessToken,
        refreshToken: importCredential.refreshToken,
        expiresAt: importCredential.expiresAtMs,
        domain: 'www.workbuddy.cn',
        owner: 'import',
      },
      account: { uid: 'uid-imp', nickname: 'Import' },
    })
    await writeFile(importFile, importDoc)

    const { parseWorkBuddyAuth } = await import('../src/accounts.ts')
    const desktopCredential = parseWorkBuddyAuth(desktopDoc, desktopFile)!
    const pool = await makePool([desktopCredential, importCredential], { persistent: false })

    for (const account of pool.list()) {
      expect(account.credential.owner).not.toBe('plugin')
      const outcome = await pool.credentialOutcome(account.id)
      if (account.credential.uid === 'uid-desktop') {
        expect(outcome.kind).toBe('externally-managed')
        expect(await pool.refreshAccount(account.id, {})).toBe(false)
      } else {
        // Unexpired import token serves directly without proactive refresh.
        expect(outcome.kind).toBe('ok')
        expect(await pool.acquire('hy4-preview', 'cn')).toBeDefined()
      }
    }
    expect(refreshCallCount(w)).toBe(0)
    expect(await readFile(desktopFile, 'utf8')).toBe(desktopDoc)
    expect(await readFile(importFile, 'utf8')).toBe(importDoc)
    expect(pool.deadCredentials()).toHaveLength(0)
  })

  it('staggers background proactive renewals by 3–5 minutes with single-flight deduplication', async () => {
    const w = currentWorld()
    const day = 86_400_000
    const makeNearExpiry = (tag: string) => makeCredential(tag, {
      expiresInSec: 28 * 86_400,
      lastRefreshAtMs: w.now.value - 25 * day,
      expiresAtMs: w.now.value + 3 * day, // 3d remaining <= 5d margin
    })
    // spacingRandom = 0 -> spacing = 3 min minimum.
    const pool = await makePool([makeNearExpiry('s1'), makeNearExpiry('s2')], { spacingRandom: 0 })

    // Non-force refreshAccount with !force uses refreshOutcome.
    await pool.refreshAccount(idOf(pool, 0), {})
    expect(refreshCallCount(w)).toBe(1)
    // Second account within 3–5 min stagger window keeps valid old AT without refreshing.
    expect(await pool.refreshAccount(idOf(pool, 1), {})).toBe(true)
    expect(refreshCallCount(w)).toBe(1)

    // After 3 minutes + 1ms the slot opens for the next account.
    w.now.value += 3 * 60_000 + 1
    await pool.refreshAccount(idOf(pool, 1), {})
    expect(refreshCallCount(w)).toBe(2)

    // Single-flight: concurrent refreshes on one account share one upstream call.
    let release!: (value: { accessToken: string; expiresInSec: number }) => void
    w.refreshImpl = async () => new Promise(resolve => { release = resolve })
    const inflight = Promise.all([
      pool.refreshAccount(idOf(pool, 0), { force: true }),
      pool.refreshAccount(idOf(pool, 0), { force: true }),
    ])
    await new Promise(resolve => setTimeout(resolve, 20))
    release({ accessToken: 'at-s1-single', expiresInSec: 3600 })
    await inflight
    expect(refreshCallCount(w)).toBe(3) // one additional call total, not two
  })
})

describe('owner & disk freshness & lease fail-closed', () => {
  it('abandons refresh when disk store already holds newer credentials (even with same RT and only newer AT/iat)', async () => {
    const w = currentWorld()
    const pool = await makePool([makeCredential('disk')], { persistent: true })
    const accountId = idOf(pool)

    await withAccountStoreTransaction(accountStorePath(), async () => {
      const rows = await loadStoredAccounts(accountStorePath())
      rows[0]!.credential = {
        ...rows[0]!.credential,
        accessToken: 'at-disk-newer-same-rt',
        lastRefreshAtMs: w.now.value + 120_000,
        expiresAtMs: w.now.value + 3_720_000,
      }
      await saveStoredAccounts(accountStorePath(), rows)
    })

    expect(await pool.refreshAccount(accountId, { force: true })).toBe(true)
    expect(refreshCallCount(w)).toBe(0)
    expect(pool.list()[0]!.credential.accessToken).toBe('at-disk-newer-same-rt')
  })

  it('fails closed without spending RT when another process holds the refresh lease (returns deferred / undefined)', async () => {
    vi.stubEnv('DSH_XDPOOL_REFRESH_LEASE_WAIT_MS', '60')
    const w = currentWorld()
    const pool = await makePool([makeCredential('lease')], { persistent: true })
    const accountId = idOf(pool)
    await pool.refreshAccount(accountId, { force: true }) // warm: AT fresh, but we force next call
    expect(refreshCallCount(w)).toBe(1)

    await withRefreshLease(accountStorePath(), async () => {
      expect(await pool.refreshAccount(accountId, { force: true })).toBeUndefined()
      // Make proactive path due so credentialOutcome must also go through the lease.
      pool.list()[0]!.credential.expiresAtMs = w.now.value - 1_000
      const outcome = await pool.credentialOutcome(accountId)
      expect(outcome.kind).toBe('deferred')
    })
    expect(refreshCallCount(w)).toBe(1)
    expect(pool.deadCredentials()).toHaveLength(0)
  })
})

describe('403/11140 12h isolation and CN pool breaker', () => {
  it('403/11140 on chat isolates the account for ~12h without refresh or credentialDead, and penalizeRiskBlocked defaults to 12h', async () => {
    const w = currentWorld()
    const pool = await makePool([makeCredential('risk1'), makeCredential('risk2')])
    const startNow = w.now.value
    const shim = await startShim(pool, (async (_url: unknown, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      const token = String(headers['Authorization'] ?? '')
      if (token === 'Bearer at-risk1') {
        return new Response('{"code":11140,"msg":"risk control"}', { status: 403, headers: { 'Content-Type': 'application/json' } })
      }
      return sseResponse('healthy account')
    }) as unknown as typeof fetch)

    const response = await postChat(shim)
    expect(response.status).toBe(200) // rotated to the healthy second account, not a false login-expired 401
    expect(refreshCallCount(w)).toBe(0)
    const first = pool.list().find(a => a.credential.accessToken === 'at-risk1')!
    expect(first.cooldownUntilMs).toBeGreaterThanOrEqual(startNow + 12 * 3_600_000 - 5_000)
    expect(first.cooldownUntilMs).toBeLessThanOrEqual(Date.now() + 12 * 3_600_000 + 60_000)
    expect(first.credentialDeadUntilMs ?? 0).toBe(0)
    expect(pool.deadCredentials()).toHaveLength(0)
    expect(isWorkBuddyPoolBreakerOpen('cn')).toBe(false)

    // Direct pool API uses 12h default and logs a 11140/risk isolation line rather than rate-limited.
    pool.penalizeRiskBlocked(first.id)
    expect(pool.list().find(a => a.id === first.id)!.cooldownUntilMs).toBeGreaterThanOrEqual(Date.now() + 11.99 * 3_600_000)
    expect(w.warns.some(line => line.includes('11140') && line.includes('12h'))).toBe(true)
  })

  it('pool-level breaker deduplicates same account, trips on >=2 distinct accounts in 60s, warns once, and auto-recovers after 120s', () => {
    const t0 = 1_800_000_000_000
    const warns: string[] = []
    expect(recordWorkBuddyPoolRevocation({ region: 'cn', accountKey: 'acc-1', nowMs: t0, warn: m => warns.push(m) }).tripped).toBe(false)
    expect(recordWorkBuddyPoolRevocation({ region: 'cn', accountKey: 'acc-1', nowMs: t0 + 5_000, warn: m => warns.push(m) }).tripped).toBe(false)
    expect(isWorkBuddyPoolBreakerOpen('cn', t0 + 5_000)).toBe(false)

    const second = recordWorkBuddyPoolRevocation({ region: 'cn', accountKey: 'acc-2', nowMs: t0 + 30_000, warn: m => warns.push(m) })
    expect(second.tripped).toBe(true)
    expect(second.justOpened).toBe(true)
    expect(isWorkBuddyPoolBreakerOpen('cn', t0 + 30_001)).toBe(true)
    expect(workBuddyPoolBreakerRemainingMs('cn', t0 + 30_000)).toBe(120_000)
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('WorkBuddy CN pool breaker OPEN')

    // Third account while open neither extends the window nor logs again.
    recordWorkBuddyPoolRevocation({ region: 'cn', accountKey: 'acc-3', nowMs: t0 + 40_000, warn: m => warns.push(m) })
    expect(workBuddyPoolBreakerRemainingMs('cn', t0 + 40_000)).toBe(110_000)
    expect(warns).toHaveLength(1)

    // Auto-expire at now + 120s.
    expect(isWorkBuddyPoolBreakerOpen('cn', t0 + 149_999)).toBe(true)
    expect(isWorkBuddyPoolBreakerOpen('cn', t0 + 150_000)).toBe(false)

    // Outside 60s window two accounts do NOT trip.
    resetWorkBuddyRiskCircuitsForTests()
    recordWorkBuddyPoolRevocation({ region: 'cn', accountKey: 'acc-1', nowMs: t0, warn: m => warns.push(m) })
    expect(recordWorkBuddyPoolRevocation({ region: 'cn', accountKey: 'acc-2', nowMs: t0 + 60_001, warn: m => warns.push(m) }).tripped).toBe(false)

    // Global region never trips CN breaker.
    expect(recordWorkBuddyPoolRevocation({ region: 'global', accountKey: 'acc-g1', nowMs: t0, warn: () => undefined }).tripped).toBe(false)
  })

  it('pauses only CN pool dispatch after >=2 previously healthy accounts hit 12153 within 60s and auto-recovers after 2 minutes', async () => {
    const w = currentWorld()
    const pool = await makePool([makeCredential('p1'), makeCredential('p2'), makeCredential('p3')])
    // Non-revocation 12153 so pool doesn't spend RT or mark RT revoked, and breaker counts original healthy hits.
    w.refreshImpl = async () => { throw Object.assign(new Error('{"code":12153,"msg":"refresh token failed"}'), { httpStatus: 401, businessCode: 12153 }) }

    let targetUid = 'p1'
    const chatTokens: string[] = []
    const shim = await startShim(pool, (async (_url: unknown, init?: RequestInit) => {
      const token = String((((init?.headers ?? {}) as Record<string, string>)['Authorization']) ?? '').replace('Bearer ', '')
      chatTokens.push(token)
      if (token.startsWith('at-p1') || token.startsWith('at-p2')) {
        return new Response('{"code":12153,"msg":"session invalid, retry later"}', { status: 401, headers: { 'Content-Type': 'application/json' } })
      }
      return sseResponse('ok')
    }) as unknown as typeof fetch)
    // Ensure first two requests hit p1 and p2 deterministically via pool.acquire pinning.
    let cursor = 0
    const order = [pool.list()[0]!, pool.list()[1]!]
    vi.spyOn(pool, 'acquire').mockImplementation(async (_model, region) => {
      if (region === 'cn' && isWorkBuddyPoolBreakerOpen('cn', w.now.value)) return undefined
      const picked = order[Math.min(cursor, order.length - 1)]!
      cursor += 1
      void targetUid
      return picked
    })

    expect((await postChat(shim)).status).toBe(401)
    expect(isWorkBuddyPoolBreakerOpen('cn', w.now.value)).toBe(false)
    expect((await postChat(shim)).status).toBe(401)
    expect(isWorkBuddyPoolBreakerOpen('cn', w.now.value)).toBe(true)
    const remainingAtTrip = pool.poolBreakerRemainingMs('cn')
    expect(remainingAtTrip).toBeGreaterThan(119_000)
    // Switch back to the REAL pool.acquire now that the breaker has been opened.
    vi.mocked(pool.acquire).mockRestore()

    // CN pool dispatch (acquire + shim) paused, manual list/penalize untouched.
    expect(await pool.acquire('hy4-preview', 'cn')).toBeUndefined()
    const blockedResponse = await postChat(shim)
    expect(blockedResponse.status).toBe(429)
    const errBody = await blockedResponse.json() as { error?: { message?: string } }
    expect(errBody.error?.message ?? '').toContain('pool risk breaker')

    // Advance pool clock by 121s: pool breaker closes and healthy p3 can be acquired again.
    w.now.value += 121_000
    expect(isWorkBuddyPoolBreakerOpen('cn', w.now.value)).toBe(false)
    expect(pool.poolBreakerRemainingMs('cn')).toBe(0)
    expect(await pool.acquire('hy4-preview', 'cn')).toBeDefined()
    expect(warnsContaining(w.warns, 'WorkBuddy CN pool breaker OPEN')).toHaveLength(1)
  })
})

function warnsContaining(warns: readonly string[], needle: string): string[] {
  return warns.filter(w => w.includes(needle))
}

describe('relogin risk counter (30 min window, >=4 relogins)', () => {
  it('warns starting at the 4th relogin within 30 minutes and forgets events outside the sliding window', async () => {
    const w = currentWorld()
    const pool = await makePool([makeCredential('relogin')])
    const accountId = idOf(pool)
    const base = w.now.value

    for (let i = 1; i <= 3; i += 1) {
      const r = pool.noteAccountRelogin(accountId)
      expect(r.count).toBe(i)
      expect(r.warning).toBeUndefined()
      w.now.value += 60_000
    }
    const fourth = pool.noteAccountRelogin(accountId)
    expect(fourth.count).toBe(4)
    expect(fourth.warning).toContain('4')
    expect(pool.list()[0]!.reloginRiskCount).toBe(4)
    expect(pool.list()[0]!.reloginRiskNotice).toBe(fourth.warning)
    expect(w.warns.some(line => line.includes(fourth.warning!))).toBe(true)

    // Jump past 30 minutes so the oldest events slide out of the window.
    w.now.value = base + 31 * 60_000
    const afterGap = pool.noteAccountRelogin(accountId)
    expect(afterGap.count).toBeLessThan(4)
    expect(afterGap.warning).toBeUndefined()
  })
})
