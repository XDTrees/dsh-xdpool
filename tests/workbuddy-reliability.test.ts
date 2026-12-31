/**
 * WorkBuddy reliability: the four failure modes that made a freshly scanned
 * account stop working after a couple of requests.
 *
 * Every case here is a MOCK. Nothing in this file talks to a vendor: the
 * refresh and chat endpoints are replaced by recording fetchers, and the store
 * lives under a temporary `DSH_HOME`.
 *
 * The four:
 *
 *   1. a rotated refresh token that was never written down (so the next process
 *      spent it a second time and the upstream revoked the chain);
 *   2. two processes refreshing the same token at once;
 *   3. a revoked token being re-spent after its 30-minute mark lapsed;
 *   4. a 429 whose reset time was named in a sentence this code could not read.
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, unlink, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyAccountPool, type WorkBuddyCredential } from '../src/accounts.ts'
import {
  accountStorePath,
  saveStoredAccounts,
  snapshotDirPath,
  withAccountStoreTransaction,
  type StoredAccount,
} from '../src/account-store.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { createWorkBuddyShim } from '../src/shim.ts'
import {
  WorkBuddyUpstreamClient,
  chatCompletionHeaders,
  classifyUpstreamError,
  parseRateLimitReset,
  parseRetryAfter,
} from '../src/upstream.ts'

const shims: { close(): Promise<void> }[] = []

beforeEach(async () => {
  const home = await mkdtemp(join(tmpdir(), 'xdpool-reliability-'))
  vi.stubEnv('DSH_HOME', home)
  await mkdir(snapshotDirPath(), { recursive: true })
})

afterEach(async () => {
  for (const shim of shims.splice(0)) await shim.close()
  vi.unstubAllEnvs()
})

function credential(overrides: Partial<WorkBuddyCredential> = {}): WorkBuddyCredential {
  return {
    accessToken: 'access-old',
    refreshToken: 'refresh-old',
    expiresAtMs: Date.now() - 1,
    domain: 'www.workbuddy.cn',
    sourcePath: 'channel-pack:buddy:one',
    uin: '1000000000001',
    uid: 'uid-one',
    nickname: 'one',
    ...overrides,
  }
}

function poolWith(
  credentials: readonly WorkBuddyCredential[],
  refresher: { refreshToken(credential: WorkBuddyCredential): Promise<{ accessToken: string; refreshToken?: string; expiresInSec?: number }> },
): WorkBuddyAccountPool {
  const pool = new WorkBuddyAccountPool({
    persistent: true,
    authDirs: [],
    logger: { warn() {}, info() {}, error() {} },
    client: refresher,
  })
  pool.applyExternalSource(async () => credentials)
  return pool
}

async function storedRows(): Promise<StoredAccount[]> {
  const text = await readFile(accountStorePath(), 'utf8')
  return (JSON.parse(text) as { accounts: StoredAccount[] }).accounts
}

describe('a rotated refresh token is written down immediately', () => {
  it('persists the new pair and the issue time, without waiting for a rescan', async () => {
    const pool = poolWith([credential()], {
      async refreshToken() {
        return { accessToken: 'access-new', refreshToken: 'refresh-new', expiresInSec: 3600 }
      },
    })
    await pool.scan()
    const account = pool.list()[0]!
    expect(await pool.refreshAccount(account.id, { force: true })).toBe(true)

    const row = (await storedRows()).find(entry => entry.id === account.id)!
    expect(row.credential.accessToken).toBe('access-new')
    // The whole point: the rotated token survives a restart. Before this, the
    // store kept the spent one and the next process replayed it.
    expect(row.credential.refreshToken).toBe('refresh-new')
    expect(row.credential.lastRefreshAtMs).toBeGreaterThan(0)
    expect(row.credential.expiresAtMs).toBeGreaterThan(Date.now())
  })

  it('keeps the refreshed credential across a rescan from the same (stale) source', async () => {
    const stale = credential()
    const pool = poolWith([stale], {
      async refreshToken() {
        return { accessToken: 'access-new', refreshToken: 'refresh-new', expiresInSec: 3600 }
      },
    })
    await pool.scan()
    const id = pool.list()[0]!.id
    await pool.refreshAccount(id, { force: true })

    // The source still hands out the pre-rotation credential — exactly what the
    // channel pack does when this pool refreshed on its own.
    await pool.scan()
    expect(pool.list()[0]!.credential.refreshToken).toBe('refresh-new')
  })
})

describe('two refreshers never spend one refresh token twice', () => {
  it('adopts the rotation another process already saved instead of calling upstream', async () => {
    const mine = credential()
    let calls = 0
    const pool = poolWith([mine], {
      async refreshToken() {
        calls += 1
        return { accessToken: 'should-not-be-used', expiresInSec: 3600 }
      },
    })
    await pool.scan()
    const id = pool.list()[0]!.id

    // Another process rotated the same account a moment ago and saved it.
    await withAccountStoreTransaction(accountStorePath(), async () => {
      await saveStoredAccounts(accountStorePath(), [{
        id,
        label: 'one',
        credential: {
          ...mine,
          accessToken: 'access-other',
          refreshToken: 'refresh-other',
          expiresAtMs: Date.now() + 7_200_000,
          lastRefreshAtMs: Date.now() + 1,
        },
      }])
    })

    expect(await pool.refreshAccount(id, { force: true })).toBe(true)
    expect(calls).toBe(0)
    expect(pool.list()[0]!.credential.refreshToken).toBe('refresh-other')
  })
})

describe('a revoked refresh token is terminal, not a 30-minute timer', () => {
  const REVOKED = 'upstream session_dead (http 401): 12153:refresh token failed:'
    + '400 Bad Request: invalid_grant: Offline user session not found'

  it('never re-spends it after the dead mark lapses or the process restarts', async () => {
    let calls = 0
    const pool = poolWith([credential()], {
      async refreshToken() {
        calls += 1
        throw new Error(REVOKED)
      },
    })
    await pool.scan()
    const account = pool.list()[0]!
    expect(await pool.refreshAccount(account.id, { force: true })).toBe(false)
    expect(calls).toBe(1)

    // The 30-minute mark lapsing is what used to bring the dead token back.
    account.credentialDeadUntilMs = 0
    expect(await pool.refreshAccount(account.id, { force: true })).toBe(false)
    expect(calls).toBe(1)

    // A restart reads the same store: still terminal.
    const restarted = poolWith([account.credential], {
      async refreshToken() {
        calls += 1
        return { accessToken: 'nope', expiresInSec: 3600 }
      },
    })
    await restarted.scan()
    expect(await restarted.refreshAccount(restarted.list()[0]!.id, { force: true })).toBe(false)
    expect(calls).toBe(1)
  })

  it('keeps the digest, never the token, in the store', async () => {
    const pool = poolWith([credential()], {
      async refreshToken() { throw new Error(REVOKED) },
    })
    await pool.scan()
    await pool.refreshAccount(pool.list()[0]!.id, { force: true })
    const text = await readFile(accountStorePath(), 'utf8')
    expect(text).toContain('"revokedRefreshSha256"')
    expect(text).not.toContain('workbuddy-refresh')
  })

  it('clears itself when a new sign-in brings a different refresh token', async () => {
    const pool = poolWith([credential()], {
      async refreshToken() { throw new Error(REVOKED) },
    })
    await pool.scan()
    const account = pool.list()[0]!
    await pool.refreshAccount(account.id, { force: true })
    expect(pool.deadCredentials()).toHaveLength(1)

    // A fresh scan login: new tokens, later expiry.
    pool.applyExternalSource(async () => [credential({
      accessToken: 'access-new',
      refreshToken: 'refresh-new',
      expiresAtMs: Date.now() + 7_200_000,
    })])
    await pool.scan()
    expect(pool.deadCredentials()).toHaveLength(0)
    expect(pool.list()[0]!.credential.refreshToken).toBe('refresh-new')
  })

  it('does not let a network error become a permanent verdict', async () => {
    const pool = poolWith([credential()], {
      async refreshToken() { throw new Error('fetch failed') },
    })
    await pool.scan()
    const account = pool.list()[0]!
    expect(await pool.refreshAccount(account.id, { force: true })).toBe(true)
    expect(pool.deadCredentials()).toHaveLength(0)
    expect(pool.list()[0]!.revokedRefreshSha256).toBeUndefined()
  })
})

describe('risk control is recognised however it is delivered', () => {
  it('treats 400 + 11140 as risk_blocked, not as a client error', () => {
    expect(classifyUpstreamError(400, '{"code":11140,"msg":"account restricted"}')).toBe('risk_blocked')
    expect(classifyUpstreamError(400, '{"code": 11141}')).toBe('risk_blocked')
  })

  it('keeps 401 + 11140 an auth failure (the existing contract)', () => {
    expect(classifyUpstreamError(401, '{"code":11140}')).toBe('session_dead')
  })

  it('turns a 200 JSON envelope carrying 11140 into a refusal, not an empty answer', async () => {
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async () => new Response('{"code":11140,"msg":"account restricted"}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch,
    })
    const result = await client.chatStream(credential(), '{"model":"hy3","messages":[]}')
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.kind).toBe('risk_blocked')
  })

  it('leaves a real completion alone even when it carries a code field', async () => {
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async () => new Response('{"code":0,"choices":[{"message":{"content":"hi"}}]}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch,
    })
    const result = await client.chatStream(credential(), '{"model":"hy3","messages":[]}')
    expect(result.ok).toBe(true)
  })
})

describe('a 429 carries the wait it can learn', () => {
  it('reads Retry-After as seconds', async () => {
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async () => new Response('{"code":6004,"msg":"soft_rate"}', {
        status: 429,
        headers: { 'Retry-After': '42' },
      })) as unknown as typeof fetch,
    })
    const result = await client.chatStream(credential(), '{}')
    if (result.ok) throw new Error('expected a refusal')
    expect(result.kind).toBe('soft_rate')
    expect(result.retryAfterMs).toBe(42_000)
  })

  it('reads Retry-After as an HTTP date, and ignores a malformed one', () => {
    const inAMinute = new Date(Date.now() + 60_000).toUTCString()
    expect(parseRetryAfter(inAMinute)).toBeGreaterThan(50_000)
    expect(parseRetryAfter('soon')).toBeUndefined()
    expect(parseRetryAfter(null)).toBeUndefined()
  })

  it('reads the English reset sentence with its offset', () => {
    // The international build's own wording; `UTC+8` is what makes the wall
    // clock mean the same instant on any host.
    const reset = parseRateLimitReset(
      'usage exceeds frequency limit, but don\'t worry, your usage will reset at 2026-10-20 19:47:41 UTC+8',
    )
    expect(reset).toBe(Date.UTC(2026, 9, 20, 11, 47, 41))
  })

  it('reads the Chinese reset sentence with its offset', () => {
    const reset = parseRateLimitReset('您的使用量已超出频率限制，将在 2026-11-02 19:17:02 UTC+8 重置')
    expect(reset).toBe(Date.UTC(2026, 10, 2, 11, 17, 2))
  })

  it('ignores a reset so far out that it must be a misread', () => {
    expect(parseRateLimitReset('reset at 2036-10-20 19:47:41 UTC+8')).toBeUndefined()
    expect(parseRateLimitReset('"resetAt": 9999999999999999999')).toBeUndefined()
  })

  it('says how long the wait is in the cooling error', async () => {
    const pool = poolWith([credential({ expiresAtMs: Date.now() + 3_600_000 })], {
      async refreshToken() { return { accessToken: 'x', expiresInSec: 3600 } },
    })
    await pool.scan()
    const account = pool.list()[0]!
    pool.penalize(account.id, Date.now() + 42 * 60_000, 'hy4-preview')

    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async () => new Response('', { status: 200 })) as unknown as typeof fetch,
    })
    const shim = createWorkBuddyShim({ pool, client, catalog: new WorkBuddyCatalog(), region: 'cn' })
    shims.push(shim)
    await shim.ready

    const response = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shim.token()}` },
      body: JSON.stringify({ model: 'hy4-preview', messages: [{ role: 'user', content: 'hi' }] }),
    })
    const body = await response.json() as { error?: { message?: string } }
    expect(response.status).toBe(429)
    expect(body.error?.message ?? '').toContain('cooling, tried 0')
    expect(body.error?.message ?? '').toMatch(/retry in ~4[12]m/u)
  })
})

describe('the client identifies as the build it is talking to', () => {
  it('sends the CN app version to the domestic gateway', () => {
    const headers = chatCompletionHeaders(credential())
    expect(headers['X-IDE-Version']).toBe('5.13.2')
    expect(headers['User-Agent']).toBe('WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')
  })

  it('sends the international app version to the global gateway', () => {
    const headers = chatCompletionHeaders(credential({ domain: 'www.workbuddy.ai' }))
    expect(headers['X-IDE-Version']).toBe('5.12.5')
    expect(headers['User-Agent']).toBe('WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0')
  })

  it('identifies the refresher the way the reference implementation does', async () => {
    const seen: { url: string; headers: Record<string, string> }[] = []
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async (url: unknown, init: RequestInit) => {
        seen.push({ url: String(url), headers: init.headers as Record<string, string> })
        return new Response('{"code":0,"data":{"accessToken":"a","expiresIn":3600}}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }) as unknown as typeof fetch,
    })
    await client.refreshToken(credential())
    expect(seen[0]!.url.endsWith('/token/refresh')).toBe(true)
    expect(seen[0]!.headers['X-Auth-Refresh-Source']).toBe('plugin')
    expect(seen[0]!.headers['User-Agent']).toBe('WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')
  })

  it('keeps the global model config on the desktop spelling', async () => {
    const seen: string[] = []
    const client = new WorkBuddyUpstreamClient({
      catalogRetryBackoffMs: [],
      fetchImpl: (async (_url: unknown, init: RequestInit) => {
        seen.push((init.headers as Record<string, string>)['User-Agent'] ?? '')
        return new Response('{"code":0,"data":{"models":[],"agents":[]}}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }) as unknown as typeof fetch,
    })
    // An empty roster is a refusal by this client's own rule; the header it sent
    // is what this case is about.
    await client.fetchModels(credential({ domain: 'www.workbuddy.ai' })).catch(() => undefined)
    expect(seen[0]).toBe('WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.185.0')
  })
})

/**
 * A durable "revoked" verdict is the strongest thing this pool can record: it
 * keeps an account out of rotation until the user signs in again. It must
 * therefore come from ONE place — an explicit refusal on the REFRESH endpoint —
 * and never from the chat-side classification, which exists to say "try another
 * account", not "this sign-in is gone".
 *
 * The reference implementation (`opencode-workbuddy-auth@0.2.81`, its
 * `signInGone` predicate) draws the line in exactly the same place: `12153`, a body
 * saying `invalid_grant`, or a 401 saying "refresh token revoked". Everything
 * else — a bare 401/403, `invalid_token`, a 429, a 5xx, the network — leaves the
 * account as it was.
 */
function jsonResponse(body: string, status: number): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'application/json' } })
}

/** A pool whose refresher is the REAL client, so the errors are the real envelopes. */
function poolServingRefresh(
  fetchImpl: (url: unknown, init: RequestInit) => Promise<Response>,
): { pool: WorkBuddyAccountPool; calls: () => number } {
  let calls = 0
  const counting = (async (url: unknown, init: RequestInit) => {
    calls += 1
    return await fetchImpl(url, init)
  }) as unknown as typeof fetch
  const client = new WorkBuddyUpstreamClient({ fetchImpl: counting, catalogRetryBackoffMs: [] })
  return { pool: poolWith([credential()], client), calls: () => calls }
}

async function refreshThrough(response: () => Promise<Response>): Promise<{
  verdict: boolean | undefined
  revoked: string | undefined
}> {
  const { pool } = poolServingRefresh(response)
  await pool.scan()
  const id = pool.list()[0]!.id
  const verdict = await pool.refreshAccount(id, { force: true })
  return { verdict, revoked: pool.list()[0]!.revokedRefreshSha256 }
}

describe('only affirmative revocation wording condemns the refresh token', () => {
  it('treats HTTP 400 + affirmative revocation wording as a verdict', async () => {
    const { verdict, revoked } = await refreshThrough(async () =>
      jsonResponse('{"code":400,"msg":"refresh token revoked: Session has been revoked"}', 400))
    expect(verdict).toBe(false)
    expect(revoked).toBeDefined()
  })

  it('does NOT treat bare invalid_grant without revocation wording as a permanent verdict (backoff instead)', async () => {
    const { verdict, revoked } = await refreshThrough(async () =>
      jsonResponse('{"code":400,"msg":"invalid_grant: Offline user session not found"}', 400))
    expect(verdict).toBe(true)
    expect(revoked).toBeUndefined()
  })

  it('does NOT treat bare business code 12153 without revocation wording as a permanent verdict (backoff instead)', async () => {
    const { verdict, revoked } = await refreshThrough(async () =>
      jsonResponse('{"code":12153,"msg":"refresh token failed"}', 401))
    expect(verdict).toBe(true)
    expect(revoked).toBeUndefined()
  })

  const notVerdicts: readonly [string, () => Promise<Response>][] = [
    ['a bare 401', async () => jsonResponse('{"code":401,"msg":"unauthorized"}', 401)],
    ['a bare 403', async () => jsonResponse('{"code":403,"msg":"forbidden"}', 403)],
    ['invalid_token (the ACCESS-token signal, not the refresh one)', async () =>
      jsonResponse('{"code":401,"msg":"invalid_token"}', 401)],
    ['a 429', async () => jsonResponse('{"code":429,"msg":"soft_rate"}', 429)],
    ['a 500', async () => jsonResponse('{"code":500,"msg":"internal error"}', 500)],
  ]
  for (const [name, response] of notVerdicts) {
    it(`does not condemn the token on ${name}`, async () => {
      const { verdict, revoked } = await refreshThrough(response)
      expect(verdict).toBe(true) // still usable: the old token stays in place
      expect(revoked).toBeUndefined()
    })
  }

  it('does not condemn the token on a network failure', async () => {
    const { verdict, revoked } = await refreshThrough(async () => {
      throw new Error('fetch failed')
    })
    expect(verdict).toBe(true)
    expect(revoked).toBeUndefined()
  })
})

describe('a chat refusal never condemns the refresh token', () => {
  const chatRefusals: readonly [string, string, number, number][] = [
    ['invalid_token', '{"error":"invalid_token"}', 401, 1],
    ['a bare 401', '{"error":"unauthorized"}', 401, 0],
    ['a 403', '{"error":"forbidden"}', 403, 1],
  ]
  for (const [name, body, status, expectedRefreshes] of chatRefusals) {
    it(`${name} costs ${expectedRefreshes} refresh(es) and nothing more`, async () => {
      let refreshed = 0
      const pool = poolWith([credential({ expiresAtMs: Date.now() + 3_600_000 })], {
        async refreshToken() {
          refreshed += 1
          return { accessToken: 'access-new', refreshToken: 'refresh-new', expiresInSec: 3600 }
        },
      })
      await pool.scan()
      const client = new WorkBuddyUpstreamClient({
        fetchImpl: (async () => new Response(body, {
          status,
          headers: { 'Content-Type': 'application/json' },
        })) as unknown as typeof fetch,
      })
      const shim = createWorkBuddyShim({ pool, client, catalog: new WorkBuddyCatalog(), region: 'cn' })
      shims.push(shim)
      await shim.ready

      const response = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shim.token()}` },
        body: JSON.stringify({ model: 'hy4-preview', messages: [{ role: 'user', content: 'hi' }] }),
      })
      await response.text()

      expect(response.status).toBe(401)
      expect(refreshed).toBe(expectedRefreshes)
      expect(pool.list()[0]!.revokedRefreshSha256).toBeUndefined()
    })
  }
})

describe('a 2xx is only inspected when it claims to be JSON', () => {
  function clientFor(response: Response): WorkBuddyUpstreamClient {
    return new WorkBuddyUpstreamClient({
      fetchImpl: (async () => response) as unknown as typeof fetch,
    })
  }

  it('hands an SSE response back untouched, body included', async () => {
    const response = new Response('data: [DONE]\n\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
    })
    const result = await clientFor(response).chatStream(credential(), '{}')
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('unreachable')
    expect(result.response).toBe(response)
    // Nothing was pre-read: the stream is still there for the caller.
    expect(await result.response.text()).toContain('[DONE]')
  })

  it('hands a non-JSON body back untouched', async () => {
    const response = new Response('{"code":11140}', {
      status: 200,
      headers: { 'Content-Type': 'text/plain' },
    })
    const result = await clientFor(response).chatStream(credential(), '{}')
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('unreachable')
    expect(result.response).toBe(response)
  })

  it('ignores a 2xx that names no media type at all', async () => {
    // The tradeoff, stated: a refusal that carries no Content-Type is not
    // detected. Both gateways set one on every JSON answer we have measured, and
    // buffering an untyped body to look for a code risks consuming a stream.
    const response = new Response('{"code":11140}', { status: 200 })
    const result = await clientFor(response).chatStream(credential(), '{}')
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('unreachable')
    expect(await result.response.text()).toBe('{"code":11140}')
  })

  it('reads a mixed-case JSON media type', async () => {
    const response = new Response('{"code":11140,"msg":"restricted"}', {
      status: 200,
      headers: { 'Content-Type': 'Application/JSON' },
    })
    const result = await clientFor(response).chatStream(credential(), '{}')
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.kind).toBe('risk_blocked')
  })

  it('reads a +json media type', async () => {
    const response = new Response('{"code":11141,"msg":"restricted"}', {
      status: 200,
      headers: { 'Content-Type': 'application/problem+json' },
    })
    const result = await clientFor(response).chatStream(credential(), '{}')
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.kind).toBe('risk_blocked')
  })
})

describe('rate-limit time parsing stays bounded', () => {
  it('reads UTC-5 and GMT+8 offsets', () => {
    expect(parseRateLimitReset('reset at 2026-10-20 19:47:41 UTC-5')).toBe(Date.UTC(2026, 9, 21, 0, 47, 41))
    expect(parseRateLimitReset('reset at 2026-10-20 19:47:41 GMT+8')).toBe(Date.UTC(2026, 9, 20, 11, 47, 41))
  })

  it('drops a sentence whose offset cannot be real', () => {
    // Falling back to local time here would silently land 39 minutes off.
    expect(parseRateLimitReset('reset at 2026-10-20 19:47:41 UTC+8:99')).toBeUndefined()
    expect(parseRateLimitReset('reset at 2026-10-20 19:47:41 UTC+15:00')).toBeUndefined()
    /**
     * The bound is on the total offset, not on each field: `+14:00` is the
     * largest one in use, so every `14:xx` with a non-zero minute is a misread.
     */
    expect(parseRateLimitReset('reset at 2026-10-20 19:47:41 UTC+14:30')).toBeUndefined()
    expect(parseRateLimitReset('reset at 2026-10-20 19:47:41 GMT-14:59')).toBeUndefined()
    expect(parseRateLimitReset('reset at 2026-10-20 19:47:41 UTC+14:00'))
      .toBe(Date.UTC(2026, 9, 20, 5, 47, 41))
    expect(parseRateLimitReset('reset at 2026-10-20 19:47:41 UTC+13:45'))
      .toBe(Date.UTC(2026, 9, 20, 6, 2, 41))
  })

  it('rejects a Retry-After that would freeze the model', () => {
    expect(parseRetryAfter('999999999')).toBeUndefined() // ~31 years
    expect(parseRetryAfter('999999999999999999999')).toBeUndefined() // not a safe integer
    expect(parseRetryAfter('0')).toBeUndefined()
    const eightDaysOut = new Date(Date.now() + 8 * 24 * 3_600_000).toUTCString()
    expect(parseRetryAfter(eightDaysOut)).toBeUndefined()
  })

  it('does not echo the upstream body into the 429 the user reads', async () => {
    const pool = poolWith([credential({ expiresAtMs: Date.now() + 3_600_000 })], {
      async refreshToken() { return { accessToken: 'x', expiresInSec: 3600 } },
    })
    await pool.scan()
    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async () => new Response(
        '{"code":6004,"msg":"soft_rate for Bearer sk-test-secret refresh_token=leaked-value"}',
        { status: 429, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch,
    })
    const shim = createWorkBuddyShim({ pool, client, catalog: new WorkBuddyCatalog(), region: 'cn' })
    shims.push(shim)
    await shim.ready

    const response = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shim.token()}` },
      body: JSON.stringify({ model: 'hy4-preview', messages: [{ role: 'user', content: 'hi' }] }),
    })
    const text = await response.text()
    expect(response.status).toBe(429)
    expect(text).toContain('soft_rate')
    expect(text).not.toContain('sk-test-secret')
    expect(text).not.toContain('leaked-value')
    expect(text).not.toContain('refresh_token=')
  })
})

describe('the refresh lease is a real file lock', () => {
  const leasePath = (): string => `${accountStorePath()}.refresh.lock`

  async function seedLock(pid: number): Promise<void> {
    await writeFile(leasePath(), JSON.stringify({
      pid,
      host: hostname(),
      startedAt: new Date().toISOString(),
    }), 'utf8')
  }

  function freshEnvelope(): Response {
    return jsonResponse('{"code":0,"data":{"accessToken":"fresh","refreshToken":"refresh-fresh","expiresIn":3600}}', 200)
  }

  it('reclaims a stale lock left by a process this host can prove is gone', async () => {
    const { pool, calls } = poolServingRefresh(async () => freshEnvelope())
    await pool.scan()
    await seedLock(999_999)
    vi.stubEnv('DSH_XDPOOL_REFRESH_LEASE_WAIT_MS', '120')
    try {
      expect(await pool.refreshAccount(pool.list()[0]!.id, { force: true })).toBe(true)
      expect(calls()).toBe(1)
      expect(pool.list()[0]!.credential.refreshToken).toBe('refresh-fresh')
      expect(existsSync(leasePath())).toBe(false)
    } finally {
      await unlink(leasePath()).catch(() => undefined)
    }
  })

  it('refuses to steal a live lock, and spends nothing', async () => {
    const { pool, calls } = poolServingRefresh(async () => freshEnvelope())
    await pool.scan()
    await seedLock(process.pid)
    vi.stubEnv('DSH_XDPOOL_REFRESH_LEASE_WAIT_MS', '80')
    try {
      const verdict = await pool.refreshAccount(pool.list()[0]!.id, { force: true })
      // Neither success nor death: another process is renewing this token.
      expect(verdict).toBeUndefined()
      expect(calls()).toBe(0)
      expect(pool.list()[0]!.credential.refreshToken).toBe('refresh-old')
      expect(pool.list()[0]!.revokedRefreshSha256).toBeUndefined()
      expect(existsSync(leasePath())).toBe(true)
    } finally {
      await unlink(leasePath()).catch(() => undefined)
    }
  })
})

describe('two pool instances on one store', () => {
  it('spends the refresh token once and both end on the same credential', async () => {
    const shared = credential()
    let firstCalls = 0
    let secondCalls = 0
    const first = poolWith([shared], {
      async refreshToken() {
        firstCalls += 1
        return { accessToken: 'first-new', refreshToken: 'refresh-from-first', expiresInSec: 3600 }
      },
    })
    const second = poolWith([shared], {
      async refreshToken() {
        secondCalls += 1
        return { accessToken: 'second-new', refreshToken: 'refresh-from-second', expiresInSec: 3600 }
      },
    })
    await first.scan()
    await second.scan()
    const id = first.list()[0]!.id

    const [one, two] = await Promise.all([
      first.refreshAccount(id, { force: true }),
      second.refreshAccount(id, { force: true }),
    ])

    expect(one).toBe(true)
    expect(two).toBe(true)
    // Exactly one upstream spend: the loser adopted the winner's rotation.
    expect(firstCalls + secondCalls).toBe(1)
    const winner = first.list()[0]!.credential.refreshToken
    expect(second.list()[0]!.credential.refreshToken).toBe(winner)
    expect((await storedRows()).find(entry => entry.id === id)!.credential.refreshToken).toBe(winner)
  })

  it('adopts the newer token from disk when its own rotation cannot be written', async () => {
    const mine = credential()
    const { pool, calls } = poolServingRefresh(async () =>
      jsonResponse('{"code":0,"data":{"accessToken":"mine-new","refreshToken":"refresh-mine","expiresIn":3600}}', 200))
    await pool.scan()
    const id = pool.list()[0]!.id

    // A row this instance must not overwrite: later issue time, different token,
    // and a verdict filed against ITS OWN token (so it is not adopted up front).
    const disk = {
      ...mine,
      accessToken: 'disk-new',
      refreshToken: 'refresh-disk',
      expiresAtMs: Date.now() + 7_200_000,
      lastRefreshAtMs: Date.now() + 10_000,
    }
    await withAccountStoreTransaction(accountStorePath(), async () => {
      await saveStoredAccounts(accountStorePath(), [{
        id,
        label: 'one',
        credential: disk,
        revokedRefreshSha256: createHash('sha256').update(`workbuddy-refresh\0refresh-disk`).digest('hex'),
      }])
    })

    expect(await pool.refreshAccount(id, { force: true })).toBe(true)
    // The rotation did happen; what was refused is the WRITE.
    expect(calls()).toBe(1)
    // Memory follows the store instead of keeping the token it just minted.
    expect(pool.list()[0]!.credential.refreshToken).toBe('refresh-disk')
    expect(pool.list()[0]!.revokedRefreshSha256).toBeUndefined()
  })
})
