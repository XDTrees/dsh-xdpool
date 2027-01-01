/**
 * Regression tests for the "models vanished after a restart" defect.
 *
 * Reported: a startup network hiccup made the CN catalog fetch fail, the plugin
 * silently fell back to its built-in table, and the picker lost half its models
 * (`deepseek-v4.1-flash` among them) for the rest of the session. The failure
 * was log-only, and the card's "detect accounts again" button could not fix it
 * because it only re-read desktop snapshots — so the only recovery was
 * restarting DSH.
 *
 * Three separate guards, matching the three things that went wrong:
 *   A. a fetch failure is RETRIED (a startup hiccup is usually gone in a second)
 *   B. the catalog says whether it is live or the built-in table, so the card
 *      can shout about it instead of hiding it in a log
 *   C. a refresh that fails keeps the working list instead of demoting it
 */

import { describe, expect, it } from 'vitest'
import {
  WorkBuddyUpstreamClient,
  CATALOG_RETRY_BACKOFF_MS,
  GLOBAL_CATALOG_DESKTOP_UA_5134,
  GLOBAL_CATALOG_CLI_UA_5134,
} from '../src/upstream.ts'
import type { WorkBuddyCredential } from '../src/accounts.ts'
import { WorkBuddyCatalog, FALLBACK_WORKBUDDY_MODELS } from '../src/catalog.ts'

/** A CN credential; only the fields the catalog fetch reads matter. */
function credential(): WorkBuddyCredential {
  return {
    accessToken: 'test-token',
    refreshToken: 'test-refresh',
    expiresAtMs: Date.now() + 3_600_000,
    domain: 'www.workbuddy.cn',
    sourcePath: '/tmp/x.info',
  }
}

/** One live catalog entry in the shape the CN gateway returns. */
function upstreamModel(id: string, name = id) {
  return {
    id,
    name,
    credits: 'x0.79 credits',
    maxInputTokens: 200_000,
    maxOutputTokens: 64_000,
    supportsImages: true,
  }
}

/** A success envelope wrapping the given models. */
function okBody(ids: readonly string[]) {
  return JSON.stringify({
    code: 0,
    data: {
      models: ids.map(id => upstreamModel(id)),
      agents: [{ name: 'cli', models: [...ids] }],
    },
  })
}

describe('A. a failed catalog fetch is retried', () => {
  it('recovers when the first attempt fails and the second succeeds', async () => {
    // The exact incident: the network was not up yet on the first try, and the
    // very next request succeeded. One attempt turned that into a session-long
    // downgrade.
    let attempts = 0
    const client = new WorkBuddyUpstreamClient({
      // No real sleeping in tests.
      catalogRetryBackoffMs: [0, 0, 0],
      fetchImpl: (async () => {
        attempts += 1
        if (attempts === 1) throw new TypeError('fetch failed')
        return new Response(okBody(['glm-5.3', 'deepseek-v4.1-flash']), { status: 200 })
      }) as unknown as typeof fetch,
    })

    const models = await client.fetchModels(credential())
    expect(attempts).toBe(2)
    expect(models.map(m => m.id)).toEqual(['glm-5.3', 'deepseek-v4.1-flash'])
  })

  it('keeps retrying up to the ladder, then throws the last error', async () => {
    let v2Attempts = 0
    const client = new WorkBuddyUpstreamClient({
      catalogRetryBackoffMs: [0, 0],
      fetchImpl: (async (url: unknown) => {
        if (String(url).includes('/v2/enterprises/personal/models')) v2Attempts += 1
        throw new TypeError('fetch failed')
      }) as unknown as typeof fetch,
    })

    await expect(client.fetchModels(credential())).rejects.toThrow('fetch failed')
    // 1 initial + the 2 configured retries (each attempt tries /v3 then falls back to /v2).
    expect(v2Attempts).toBe(3)
  })

  it('does not retry a request the caller aborted', async () => {
    // An abort is the CALLER giving up, not a flaky network: retrying it would
    // keep working after we were told to stop.
    let attempts = 0
    const abort = new Error('aborted')
    abort.name = 'AbortError'
    const client = new WorkBuddyUpstreamClient({
      catalogRetryBackoffMs: [0, 0, 0],
      fetchImpl: (async () => {
        attempts += 1
        throw abort
      }) as unknown as typeof fetch,
    })

    await expect(client.fetchModels(credential())).rejects.toThrow('aborted')
    expect(attempts).toBe(1)
  })

  it('reports each retry to the logger, so a slow catalog is explainable', async () => {
    const seen: string[] = []
    let attempts = 0
    const client = new WorkBuddyUpstreamClient({
      catalogRetryBackoffMs: [0],
      fetchImpl: (async () => {
        attempts += 1
        // Both /v3 and /v2 fail in attempt 1, so the outer ladder retries once.
        if (attempts <= 2) throw new TypeError('fetch failed')
        return new Response(okBody(['glm-5.3']), { status: 200 })
      }) as unknown as typeof fetch,
    })
    client.logger = { warn: (...args: unknown[]) => { seen.push(String(args[0])) } }

    await client.fetchModels(credential())
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatch(/retrying in/)
  })

  it('an empty ladder means a single attempt', async () => {
    let v2Attempts = 0
    const client = new WorkBuddyUpstreamClient({
      catalogRetryBackoffMs: [],
      fetchImpl: (async (url: unknown) => {
        if (String(url).includes('/v2/enterprises/personal/models')) v2Attempts += 1
        throw new TypeError('fetch failed')
      }) as unknown as typeof fetch,
    })
    await expect(client.fetchModels(credential())).rejects.toThrow()
    expect(v2Attempts).toBe(1)
  })

  it('honours a non-zero backoff before retrying', async () => {
    // The ladder must actually be WAITED, not skipped: a retry that fires
    // immediately would hammer a gateway that just rejected us.
    let calls = 0
    let v2Attempts = 0
    const started = Date.now()
    const client = new WorkBuddyUpstreamClient({
      catalogRetryBackoffMs: [40],
      fetchImpl: (async (url: unknown) => {
        calls += 1
        const href = String(url)
        if (href.includes('/v2/enterprises/personal/models')) v2Attempts += 1
        if (href.endsWith('/v3/config') || v2Attempts === 1) throw new TypeError('fetch failed')
        return new Response(okBody(['glm-5.3']), { status: 200 })
      }) as unknown as typeof fetch,
    })

    const models = await client.fetchModels(credential())
    const elapsed = Date.now() - started
    expect(v2Attempts).toBe(2)
    expect(models.map(m => m.id)).toEqual(['glm-5.3'])
    expect(elapsed).toBeGreaterThanOrEqual(30)
  })

  it('the production ladder is short enough to sit through', () => {
    // This runs during plugin startup, so a long ladder would delay the
    // provider appearing at all. Keep the total well under a minute.
    const total = CATALOG_RETRY_BACKOFF_MS.reduce((sum, ms) => sum + ms, 0)
    expect(CATALOG_RETRY_BACKOFF_MS.length).toBeGreaterThan(0)
    expect(total).toBeLessThan(30_000)
  })
})

function globalCredential(): WorkBuddyCredential {
  return { ...credential(), domain: 'www.workbuddy.ai' }
}

function refusalBody(status: number, code: number, msg: string): Response {
  return new Response(JSON.stringify({ code, msg }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('A-auth. catalog auth/risk refusals never fall back or burn retry ladder', () => {
  const authCases = [
    { label: 'HTTP 401', status: 401, code: 401, msg: 'unauthorized' },
    { label: 'HTTP 403', status: 403, code: 403, msg: 'forbidden' },
    { label: 'business 11140', status: 403, code: 11140, msg: 'forbidden by policy' },
    { label: 'business 12153 (even on HTTP 200)', status: 200, code: 12153, msg: 'refresh token revoked' },
  ] as const

  for (const c of authCases) {
    it(`CN /v3/config ${c.label} rethrows without /v2 fallback or ladder retries`, async () => {
      const urls: string[] = []
      const client = new WorkBuddyUpstreamClient({
        catalogRetryBackoffMs: [0, 0, 0],
        fetchImpl: (async (url: unknown) => {
          const href = String(url)
          urls.push(href)
          if (href.endsWith('/v3/config')) return refusalBody(c.status, c.code, c.msg)
          return new Response(okBody(['glm-5.3']), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }) as unknown as typeof fetch,
      })
      await expect(client.fetchModels(credential())).rejects.toThrow()
      expect(urls.filter(u => u.endsWith('/v3/config'))).toHaveLength(1)
      expect(urls.filter(u => u.includes('/v2/enterprises/personal/models'))).toHaveLength(0)
    })

    it(`Global desktop ${c.label} rethrows without cli-fallback or ladder retries`, async () => {
      const uas: string[] = []
      const client = new WorkBuddyUpstreamClient({
        catalogRetryBackoffMs: [0, 0, 0],
        fetchImpl: (async (_url: unknown, init?: RequestInit) => {
          const headers = (init?.headers ?? {}) as Record<string, string>
          const ua = headers['User-Agent'] ?? ''
          uas.push(ua)
          if (ua === GLOBAL_CATALOG_DESKTOP_UA_5134) return refusalBody(c.status, c.code, c.msg)
          return new Response(okBody(['global-model']), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }) as unknown as typeof fetch,
      })
      await expect(client.fetchModels(globalCredential())).rejects.toThrow()
      expect(uas).toEqual([GLOBAL_CATALOG_DESKTOP_UA_5134])
    })
  }

  it('CN non-JSON HTTP 403 also rethrows without /v2 fallback (httpStatus carried on error)', async () => {
    const urls: string[] = []
    const client = new WorkBuddyUpstreamClient({
      catalogRetryBackoffMs: [0, 0],
      fetchImpl: (async (url: unknown) => {
        const href = String(url)
        urls.push(href)
        if (href.endsWith('/v3/config')) return new Response('Forbidden', { status: 403 })
        return new Response(okBody(['glm-5.3']), { status: 200 })
      }) as unknown as typeof fetch,
    })
    await expect(client.fetchModels(credential())).rejects.toThrow()
    expect(urls).toHaveLength(1)
  })

  it('CN /v3/config 404 and 500 still fall back to /v2 personal models', async () => {
    for (const status of [404, 500]) {
      const urls: string[] = []
      const client = new WorkBuddyUpstreamClient({
        catalogRetryBackoffMs: [0, 0],
        fetchImpl: (async (url: unknown) => {
          const href = String(url)
          urls.push(href)
          if (href.endsWith('/v3/config')) return refusalBody(status, status === 404 ? 1004 : 1500, status === 404 ? 'not found' : 'server error')
          return new Response(okBody(['glm-5.3']), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }) as unknown as typeof fetch,
      })
      const models = await client.fetchModels(credential())
      expect(models.map(m => m.id)).toEqual(['glm-5.3'])
      expect(urls.filter(u => u.endsWith('/v3/config'))).toHaveLength(1)
      expect(urls.filter(u => u.includes('/v2/enterprises/personal/models'))).toHaveLength(1)
    }
  })

  it('Global desktop 404 and 500 still fall back to cli-fallback identity', async () => {
    for (const status of [404, 500]) {
      const uas: string[] = []
      const client = new WorkBuddyUpstreamClient({
        catalogRetryBackoffMs: [0, 0],
        fetchImpl: (async (_url: unknown, init?: RequestInit) => {
          const headers = (init?.headers ?? {}) as Record<string, string>
          const ua = headers['User-Agent'] ?? ''
          uas.push(ua)
          if (ua === GLOBAL_CATALOG_DESKTOP_UA_5134) return refusalBody(status, status === 404 ? 1004 : 1500, 'not supported')
          return new Response(okBody(['global-model']), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }) as unknown as typeof fetch,
      })
      const models = await client.fetchModels(globalCredential())
      expect(models.map(m => m.id)).toEqual(['global-model'])
      expect(uas).toEqual([GLOBAL_CATALOG_DESKTOP_UA_5134, GLOBAL_CATALOG_CLI_UA_5134])
    }
  })
})

describe('B. the catalog says whether it is live or the built-in table', () => {
  it('starts as fallback, because nothing has been fetched yet', () => {
    const catalog = new WorkBuddyCatalog()
    expect(catalog.currentSource()).toBe('fallback')
    expect(catalog.catalogUpdatedAt()).toBeUndefined()
    expect(catalog.current().length).toBe(FALLBACK_WORKBUDDY_MODELS.length)
  })

  it('flips to live once an upstream roster lands', () => {
    const catalog = new WorkBuddyCatalog()
    catalog.updateFromUpstream([upstreamModel('glm-5.3')] as never)
    expect(catalog.currentSource()).toBe('live')
    expect(typeof catalog.catalogUpdatedAt()).toBe('string')
    expect(catalog.lastFetchError()).toBeUndefined()
  })

  it('records the failure message without throwing away the list', () => {
    const catalog = new WorkBuddyCatalog()
    catalog.updateFromUpstream([upstreamModel('glm-5.3'), upstreamModel('deepseek-v4.1-flash')] as never)
    catalog.noteFetchFailure('fetch failed')
    // A failed REFRESH must not demote a working live list.
    expect(catalog.currentSource()).toBe('live')
    expect(catalog.current().map(m => m.id)).toContain('deepseek-v4.1-flash')
    expect(catalog.lastFetchError()).toBe('fetch failed')
  })

  it('a later success clears the recorded error', () => {
    const catalog = new WorkBuddyCatalog()
    catalog.noteFetchFailure('fetch failed')
    expect(catalog.lastFetchError()).toBe('fetch failed')
    catalog.updateFromUpstream([upstreamModel('glm-5.3')] as never)
    expect(catalog.lastFetchError()).toBeUndefined()
  })

  it('reset() goes back to the built-in table and says so', () => {
    const catalog = new WorkBuddyCatalog()
    catalog.updateFromUpstream([upstreamModel('glm-5.3')] as never)
    catalog.reset()
    expect(catalog.currentSource()).toBe('fallback')
  })
})

describe('C. the built-in table hides nothing the user had enabled', () => {
  it('names the models from the report', () => {
    // These are the ones that "vanished". If the table names them, a failed
    // fetch degrades the ROSTER but does not break an existing selection.
    const ids = new Set(FALLBACK_WORKBUDDY_MODELS.map(m => m.id))
    expect(ids.has('deepseek-v4.1-flash')).toBe(true)
  })

  it('every row carries a usable window and output limit', () => {
    // A row with a 0 window would silently cap the context budget downstream.
    for (const model of FALLBACK_WORKBUDDY_MODELS) {
      expect(model.contextWindow, `${model.id} contextWindow`).toBeGreaterThan(0)
      expect(model.maxOutputTokens, `${model.id} maxOutputTokens`).toBeGreaterThan(0)
    }
  })

  it('has no duplicate ids', () => {
    const ids = FALLBACK_WORKBUDDY_MODELS.map(m => m.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})
