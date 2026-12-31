/**
 * XD apixd 的适配层：字段映射、请求头、缓存，以及「明文不外泄」这条红线。
 *
 * The last group is the one that matters most: the portal returns `issued` once
 * and never again, so a mapping bug that passes it through would put a live key
 * into the browser document, the DOM and any screenshot of the card.
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  APIXD_FREE_GROUP_ID,
  normalizeBootstrap,
  normalizeCatalog,
  normalizeKeys,
  normalizeRewards,
  normalizeRouteMetrics,
  normalizeStats,
  unwrapData,
  formatAvailability,
  formatLatency,
  pickerGroups,
  prettyModelName,
} from '../src/apixd.ts'
import { cacheApixdCatalog, readApixdSettingsSync, saveApixdSession } from '../src/apixd-store.ts'
import {
  ApixdPortalError,
  adoptIssuedKey,
  apixdModelsStale,
  createKeyForGroup,
  deleteKey,
  onApixdBindingChanged,
  portalHeaders,
  readAccountSnapshot,
  readApixdModelSelection,
  readCatalog,
  readKeysSection,
  readRewardsSection,
  readRouteStatus,
  resetRouteStatusCache,
  readStatsSection,
  saveApixdDisabledModels,
  signOutApixd,
  syncApixdModels,
  testApixdModel,
} from '../src/apixd-portal.ts'
import { AggregateCatalog } from '../src/aggregate.ts'
import { readAggregateSettings } from '../src/store.ts'
import { cancelApixdLogin, readApixdLoginStatus, startApixdLogin } from '../src/apixd-login.ts'

const BOOTSTRAP = {
  data: {
    member: { id: 283, balance: 1.5, frozen_balance: 0, concurrency: 5, rpm_limit: 60, status: 'active' },
    features: { payment_enabled: true, turnstile_enabled: true },
    site: { site_name: 'apixd', api_base_url: 'https://api.apixd.top' },
    fx: 7.2,
    fxKind: 'USD/CNY',
  },
}
const REWARDS = {
  data: {
    tiers: [{ tier: 'gold', name: '黄金', threshold: 20, cash_mult: 1.2, status: 'active' }],
    streak: { current: 4, total: 4, checked_today: true, ladder: [0.5, 0.5, 0.5, 0.5, 1.05, 1.05, 2] },
    group91: { active: true, daily_cap: 5, remaining: 0.9, expires_at: '2026-12-28T00:00:00Z' },
    next_reset_at: '2026-12-28T16:00:00Z',
  },
}
const STATS = {
  data: {
    total_requests: 80,
    total_tokens: 9581606,
    today_actual_cost: 0,
    today_free_points: 0.09,
    total_free_points: 751.31,
    report: {
      start: '2026-12-22',
      end: '2026-12-28',
      trend: [
        { date: '2026-12-26', requests: 1, total_tokens: 204, actual_cost: 0 },
        { date: '2026-12-27', requests: 79, total_tokens: 9581402, actual_cost: 0.12 },
      ],
    },
  },
}
const CATALOG = [
  {
    id: 91,
    name: '国模 · 新人免费体验',
    platform: 'openai',
    rate_multiplier: 1,
    is_exclusive: false,
    subscription_type: 'subscription',
    models: [{ name: 'deepseek-v4.1-flash', platform: 'openai', pricing: { billing_mode: 'per-token', intervals: [{ min_tokens: 0, max_tokens: 1000, tier_label: '≤1k', input_price: 0.000002, output_price: 0.000008 }] } }],
    storefront: { intro: '新用户免费额度', tag: '免费' },
  },
  {
    id: 92,
    name: 'Claude 稳定',
    platform: 'anthropic',
    rate_multiplier: 0.09,
    is_exclusive: true,
    subscription_type: 'pay-as-you-go',
    models: [{ name: 'claude-sonnet-4', platform: 'anthropic', pricing: { billing_mode: 'per-token' } }],
    storefront: { intro: '轻量', tag: '常用' },
  },
]

let home = ''

/**
 * The browser the one-click sign-in drives, under test control.
 *
 * `launchLoginBrowser()` really spawns Chrome/Edge and waits for its DevTools
 * port, so it is replaced here by a deferred the test resolves by hand. That is
 * the only way to hold the run inside the "still starting" window and cancel it
 * there — the exact moment the orphan window used to be created.
 */
interface FakeSession {
  dir: string
  isExited: () => boolean
}

const browserStub = vi.hoisted(() => ({
  launch: null as null | ((url: string, tag: string) => Promise<FakeSession>),
  cookies: [] as { name: string; value: string }[],
  closed: [] as FakeSession[],
}))

vi.mock('../src/apixd-clean-browser.ts', () => ({
  launchCleanApixdWindow: async (url: string): Promise<FakeSession> => {
    if (browserStub.launch === null) throw new Error('clean browser launch was not stubbed for this test')
    return browserStub.launch(url, 'apixd')
  },
  closeCleanApixdWindow: async (session: FakeSession, options?: { cleanupProfile?: boolean }): Promise<boolean> => {
    // 阶段 2 确认锁释放用 `cleanupProfile: false` 预检；最终清理临时 profile 只计一次。
    if (options?.cleanupProfile !== false) browserStub.closed.push(session)
    return true
  },
  readOfflineApixdCookies: async (): Promise<{ cookies: { name: string; value: string }[]; cookieHeader: string }> => ({
    cookies: browserStub.cookies,
    cookieHeader: browserStub.cookies.map(c => `${c.name}=${c.value}`).join('; '),
  }),
}))

function fakeSession(exited = false): FakeSession {
  return { dir: 'stub-profile', isExited: () => exited }
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'xd-apixd-'))
  mkdirSync(join(home, '.xdpool'), { recursive: true })
  process.env['DSH_HOME'] = home
  resetRouteStatusCache()
  browserStub.launch = null
  browserStub.cookies = []
  browserStub.closed = []
})

afterEach(() => {
  delete process.env['DSH_HOME']
  vi.unstubAllGlobals()
})

/** The `apixd` row as it sits on disk, or `{}` when nothing is bound. */
function readApixdBinding(): {
  apiKey?: string
  apiKeys?: string[]
  enabled?: boolean
  ownerMemberId?: string
  discovered?: string[]
  disabledModels?: string[]
  groupModels?: Record<string, string[]>
  groupKeys?: Record<string, string[]>
  groupNames?: Record<string, string>
  groupLabels?: Record<string, Record<string, string>>
  modelLabels?: Record<string, string>
  modelKeys?: Record<string, string[]>
} {
  let raw: string
  try {
    raw = readFileSync(join(home, '.xdpool', 'aggregate.json'), 'utf8')
  } catch {
    return {}
  }
  const settings = JSON.parse(raw) as {
    providers?: Record<string, {
      apiKey?: string
      apiKeys?: string[]
      enabled?: boolean
      ownerMemberId?: string
      discovered?: string[]
      disabledModels?: string[]
      groupModels?: Record<string, string[]>
      groupKeys?: Record<string, string[]>
      groupNames?: Record<string, string>
      groupLabels?: Record<string, Record<string, string>>
      modelLabels?: Record<string, string>
      modelKeys?: Record<string, string[]>
    }>
  }
  return settings.providers?.['apixd'] ?? {}
}

describe('request headers', () => {
  it('adds Origin/Referer only on POST, and carries the session cookie', () => {
    const get = portalHeaders({ method: 'GET', session: 'sid=abc' })
    expect(get['X-XD-Web']).toBe('1')
    expect(get['Content-Type']).toBe('application/json')
    expect(get['Cookie']).toBe('sid=abc')
    expect(get['Origin']).toBeUndefined()
    expect(get['Referer']).toBeUndefined()

    const post = portalHeaders({ method: 'POST', session: 'sid=abc' })
    expect(post['Origin']).toBe('https://apixd.top')
    expect(post['Referer']).toBe('https://apixd.top/')
  })

  it('omits the cookie header when no session is stored', () => {
    expect(portalHeaders({ method: 'GET' })['Cookie']).toBeUndefined()
  })
})

describe('field mapping', () => {
  it('unwraps `data` and survives a bare payload', () => {
    expect(unwrapData(BOOTSTRAP)).toBe(BOOTSTRAP.data)
    expect(unwrapData({ member: {} })).toEqual({ member: {} })
  })

  it('reads the wallet half', () => {
    const bootstrap = normalizeBootstrap(BOOTSTRAP)
    expect(bootstrap.balance).toBe(1.5)
    expect(bootstrap.concurrency).toBe(5)
    expect(bootstrap.rpmLimit).toBe(60)
    expect(bootstrap.fx).toBe(7.2)
    expect(bootstrap.apiBaseUrl).toBe('https://api.apixd.top')
  })

  it('reads the usage half without inventing numbers', () => {
    const stats = normalizeStats({ data: { total_requests: 80, today_free_points: 0.09 } }, 7)
    expect(stats.requests).toBe(80)
    expect(stats.todayFreePoints).toBe(0.09)
    expect(stats.cacheReadTokens).toBe(0)
    expect(stats.days).toBe(7)
  })

  it('reads the free-points block', () => {
    const rewards = normalizeRewards(REWARDS)
    expect(rewards.remaining).toBe(0.9)
    expect(rewards.dailyCap).toBe(5)
    expect(rewards.streakCurrent).toBe(4)
    expect(rewards.checkedToday).toBe(true)
    expect(rewards.nextResetAt).toBe('2026-12-28T16:00:00Z')
    expect(rewards.tiers[0]?.cashMultiplier).toBe(1.2)
    // The 7-day ladder comes from `streak.ladder`, never from `tiers`, and is
    // always exactly seven entries so the card can draw D1–D7.
    expect(rewards.ladder).toHaveLength(7)
    expect(rewards.ladder[4]).toBe(1.05)
    expect(rewards.ladder[6]).toBe(2)
  })

  it('keeps the per-day `report.trend` series', () => {
    const stats = normalizeStats(STATS, 7)
    expect(stats.totalFreePoints).toBe(751.31)
    expect(stats.trendEnd).toBe('2026-12-28')
    expect(stats.trend).toHaveLength(2)
    expect(stats.trend[0]).toMatchObject({ date: '2026-12-26', requests: 1, tokens: 204, cost: 0 })
    expect(stats.trend[1]).toMatchObject({ date: '2026-12-27', tokens: 9581402, cost: 0.12 })
  })

  it('pads a short ladder to seven days instead of shrinking it', () => {
    const rewards = normalizeRewards({ data: { streak: { current: 2, ladder: [0.5, 0.5] } } })
    expect(rewards.ladder).toHaveLength(7)
    expect(rewards.ladder.slice(2)).toEqual([0, 0, 0, 0, 0])
  })

  it('sorts groups by multiplier and keeps the storefront intro', () => {
    const groups = normalizeCatalog(CATALOG)
    expect(groups.map(group => group.id)).toEqual([92, 91])
    expect(groups[1]?.intro).toBe('新用户免费额度')
    expect(groups[1]?.models[0]?.tiers[0]?.maxTokens).toBe(1000)
  })

  it('prettifies an id the way the official channels print it', () => {
    expect(prettyModelName('deepseek-v4.1-flash-1214')).toBe('DeepSeek-V4.1-Flash-1214')
    expect(prettyModelName('glm-5.3-flash')).toBe('GLM-5.3-Flash')
    expect(prettyModelName('kimi-k3.1-pro')).toBe('Kimi-K3.1-Pro')
    // Anything it cannot read stays byte-for-byte: a guess here would rename a
    // model the user is trying to match against their bill.
    expect(prettyModelName('vendor:model')).toBe('vendor:model')
    expect(prettyModelName('a/b')).toBe('a/b')
    expect(prettyModelName('')).toBe('')
  })
})

describe('redaction', () => {
  it('drops any plaintext key the upstream might include', () => {
    const keys = normalizeKeys({ data: { items: [{ id: 1, name: 'k', suffix: 'wxyz', key: 'sk-leaked', group_id: 91, status: 'active' }] } })
    expect(keys[0]?.suffix).toBe('wxyz')
    expect(JSON.stringify(keys)).not.toContain('sk-leaked')
  })
})

describe('catalog cache', () => {
  it('reuses a fresh read and refetches when forced', async () => {
    const fetchStub = vi.fn(async () => new Response(JSON.stringify(CATALOG), { status: 200 }))
    vi.stubGlobal('fetch', fetchStub)

    const first = await readCatalog()
    expect(first.cached).toBe(false)
    expect(fetchStub).toHaveBeenCalledTimes(1)

    const second = await readCatalog()
    expect(second.cached).toBe(true)
    expect(fetchStub).toHaveBeenCalledTimes(1)

    const third = await readCatalog({ force: true })
    expect(third.cached).toBe(false)
    expect(fetchStub).toHaveBeenCalledTimes(2)
  })
})

describe('key creation', () => {
  it('binds the issued key to the aggregate provider and returns only the suffix', async () => {
    await saveApixdSession('sid=abc')
    const fetchStub = vi.fn(async () => new Response(JSON.stringify({
      data: { issued: 'sk-issued-xyz', id: 7, name: 'XD Pool', suffix: 'wxyz', group_id: 91, status: 'active' },
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchStub)

    const row = await createKeyForGroup(91, 'XD Pool')
    expect(row.suffix).toBe('wxyz')
    expect(JSON.stringify(row)).not.toContain('sk-issued-xyz')

    const settings = JSON.parse(readFileSync(join(home, '.xdpool', 'aggregate.json'), 'utf8')) as {
      providers?: Record<string, { apiKey?: string; apiKeys?: string[]; enabled?: boolean }>
    }
    expect(settings.providers?.['apixd']?.apiKey).toBe('sk-issued-xyz')
    // A one-key binding keeps the plain shape on disk; `apiKeys` only appears
    // once there is a second key to rotate to (the store applies this rule
    // everywhere, so a single key must not be stored in the list form).
    expect(settings.providers?.['apixd']?.apiKeys).toBeUndefined()
    expect(settings.providers?.['apixd']?.enabled).toBe(true)
  })

  it('never calls the reveal endpoint', async () => {
    await saveApixdSession('sid=abc')
    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input))
      return new Response(JSON.stringify({ data: { issued: 'sk-x', id: 1, suffix: 'abcd' } }), { status: 200 })
    }))
    await createKeyForGroup(92, '')
    expect(urls.every(url => !url.includes('reveal'))).toBe(true)
  })

  it('writes the key even when adoption is called directly', async () => {
    await adoptIssuedKey('sk-direct')
    const settings = JSON.parse(readFileSync(join(home, '.xdpool', 'aggregate.json'), 'utf8')) as {
      providers?: Record<string, { apiKey?: string }>
    }
    expect(settings.providers?.['apixd']?.apiKey).toBe('sk-direct')
  })
})

/**
 * Deleting is the only path that makes the pool LOSE a credential, so the two
 * halves are asserted separately: the upstream call must happen exactly once
 * and carry the vendor's own contract (`DELETE /portal-api/keys` + `{id}`), and
 * the local binding must follow it — but only when it succeeded.
 */
describe('key deletion', () => {
  function readBound(): { apiKey?: string; apiKeys?: string[]; enabled?: boolean } {
    const settings = JSON.parse(readFileSync(join(home, '.xdpool', 'aggregate.json'), 'utf8')) as {
      providers?: Record<string, { apiKey?: string; apiKeys?: string[]; enabled?: boolean }>
    }
    return settings.providers?.['apixd'] ?? {}
  }

  it('deletes upstream, then clears the binding that owned that suffix', async () => {
    await saveApixdSession('sid=abc')
    await adoptIssuedKey('sk-live-9f2c')
    const calls: { url: string; init?: RequestInit }[] = []
    // An empty 200 is one of the vendor's shapes; it must still count as done.
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      return new Response('', { status: 200 })
    }))

    await expect(deleteKey(42, '9f2c')).resolves.toEqual({ id: 42, unbound: true })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toContain('/portal-api/keys')
    expect(calls[0]?.init?.method).toBe('DELETE')
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ id: 42 })
    const headers = calls[0]?.init?.headers as Record<string, string>
    expect(headers['X-XD-Web']).toBe('1')
    expect(headers['Origin']).toBe('https://apixd.top')
    expect(headers['Referer']).toBe('https://apixd.top/')

    expect(readBound().apiKey).toBeUndefined()
    expect(readBound().apiKeys).toBeUndefined()
    // Off, not "on with no key": that row would be a guaranteed 401.
    expect(readBound().enabled).toBe(false)
  })

  it('keeps the local binding when the vendor refuses', async () => {
    await saveApixdSession('sid=abc')
    await adoptIssuedKey('sk-live-9f2c')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'KEY_NOT_FOUND' }), { status: 404 })))

    await expect(deleteKey(42, '9f2c')).rejects.toBeInstanceOf(ApixdPortalError)
    expect(readBound().apiKey).toBe('sk-live-9f2c')
    expect(readBound().enabled).toBe(true)
  })

  it('looks the suffix up when the caller only knows the id', async () => {
    await saveApixdSession('sid=abc')
    await adoptIssuedKey('sk-live-9f2c')
    const methods: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      methods.push(`${method} ${String(input)}`)
      if (method === 'GET') {
        return new Response(JSON.stringify({ data: { items: [{ id: 42, name: 'k', suffix: '9f2c', group_id: 91, status: 'active' }] } }), { status: 200 })
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 })
    }))

    await expect(deleteKey(42)).resolves.toEqual({ id: 42, unbound: true })
    expect(methods[0]?.startsWith('GET ')).toBe(true)
    expect(methods[0]).toContain('/portal-api/keys')
    expect(methods[1]?.startsWith('DELETE ')).toBe(true)
    expect(methods[1]).toContain('/portal-api/keys')
    expect(readBound().apiKey).toBeUndefined()
  })

  it('leaves a different binding alone', async () => {
    await saveApixdSession('sid=abc')
    await adoptIssuedKey('sk-other-1111')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 })))

    await expect(deleteKey(7, '9f2c')).resolves.toEqual({ id: 7, unbound: false })
    expect(readBound().apiKey).toBe('sk-other-1111')
  })
})

describe('account snapshot', () => {
  it('reports "not configured" without touching the network', async () => {
    const fetchStub = vi.fn()
    vi.stubGlobal('fetch', fetchStub)
    const snapshot = await readAccountSnapshot()
    expect(snapshot.configured).toBe(false)
    expect(fetchStub).not.toHaveBeenCalled()
  })

  it('keeps the parts that answered when one read fails', async () => {
    await saveApixdSession('sid=abc')
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/bootstrap')) return new Response(JSON.stringify(BOOTSTRAP), { status: 200 })
      if (url.includes('/rewards')) return new Response(JSON.stringify(REWARDS), { status: 200 })
      return new Response(JSON.stringify({ error: 'INTERNAL' }), { status: 500 })
    }))
    const snapshot = await readAccountSnapshot()
    expect(snapshot.configured).toBe(true)
    expect(snapshot.bootstrap?.balance).toBe(1.5)
    expect(snapshot.rewards?.dailyCap).toBe(5)
    expect(snapshot.stats).toBeNull()
    expect(snapshot.error).toContain('500')
    expect(JSON.stringify(snapshot)).not.toContain('sid=abc')
  })

  it('stores the session only in the secret file', async () => {
    await saveApixdSession('sid=abc')
    expect(readApixdSettingsSync().session).toBe('sid=abc')
  })

  it('treats an anonymous 200 as a dead session instead of a ¥0 wallet', async () => {
    await saveApixdSession('sid=expired')
    const anonymous = {
      data: {
        member: { id: null, balance: 0, concurrency: 0, rpm_limit: 0, status: null },
        site: { site_name: 'apixd' },
        fx: 7,
      },
    }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(anonymous), { status: 200 })))
    const snapshot = await readAccountSnapshot()
    expect(snapshot.configured).toBe(true)
    expect(snapshot.bootstrap).toBeNull()
    expect(snapshot.stats).toBeNull()
    expect(snapshot.rewards).toBeNull()
    expect(snapshot.keys).toEqual([])
    expect(snapshot.error).toContain('会话已失效')
  })
})

describe('section reads', () => {
  it('hits exactly one upstream endpoint per section route', async () => {
    await saveApixdSession('sid=abc')
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      calls.push(url)
      if (url.includes('/stats')) return new Response(JSON.stringify({ data: { total_requests: 3 } }), { status: 200 })
      if (url.includes('/rewards')) return new Response(JSON.stringify(REWARDS), { status: 200 })
      return new Response(JSON.stringify({ data: { items: [] } }), { status: 200 })
    }))

    const stats = await readStatsSection(7)
    expect(stats.configured).toBe(true)
    expect(stats.value?.requests).toBe(3)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('/stats')

    const rewards = await readRewardsSection()
    expect(rewards.value?.dailyCap).toBe(5)
    expect(calls).toHaveLength(2)
    expect(calls[1]).toContain('/rewards')

    const keys = await readKeysSection()
    expect(keys.value).toEqual([])
    expect(calls).toHaveLength(3)
    expect(calls[2]).toContain('/keys')
  })
})

/**
 * 线路状态. The upstream sends one row per (group, MODEL) as a positional array,
 * and its `hours` list is indexed by "hours ago" (0 = the last hour) — both are
 * easy to get subtly wrong, so they are pinned here.
 */
const ROUTE_METRICS = {
  at: Date.parse('2026-12-27T16:57:02Z'),
  version: 2,
  windowHours: 24,
  stepMinutes: 60,
  rows: [
    [92, 'claude-sonnet-4', 100, 99, 100, 800, 90, 40, [[0, 10, 10], [1, 20, 19]], { pictures: 0, completed: 0, meanMs: null, p50Ms: null, limited: 0, timedOut: 0 }],
    [92, 'kimi-k3.2-flash', 50, 45, 4, 500, 3, 30, [[1, 5, 4]], { pictures: 0, completed: 0, meanMs: null, p50Ms: null, limited: 0, timedOut: 0 }],
    [91, 'glm-5.4', 4, 4, 4, 709, 4, 63.3, [[0, 4, 4]], { pictures: 0, completed: 0, meanMs: null, p50Ms: null, limited: 0, timedOut: 0 }],
  ],
}

describe('line status', () => {
  it('rolls every model of one group into a single row', () => {
    const groups = normalizeRouteMetrics(ROUTE_METRICS)
    expect(groups.map(group => group.groupId)).toEqual([91, 92])

    const paid = groups[1]
    expect(paid?.calls).toBe(150)
    expect(paid?.ok).toBe(144)
    // 144/150 = 96% — amber, not green: the vendor cuts at 99% and 95%.
    expect(paid?.availability).toBe(96)
    expect(paid?.state).toBe('warn')
    // First token comes from the model with the most samples (100 vs 4), never
    // from averaging two means.
    expect(paid?.ttftMs).toBe(800)

    const free = groups[0]
    expect(free?.availability).toBe(100)
    expect(free?.state).toBe('ok')
    expect(free?.ttftMs).toBe(709)
  })

  it('flips the vendor hour indexing into oldest → newest and fills the gaps', () => {
    const [free, paid] = normalizeRouteMetrics(ROUTE_METRICS)
    expect(free?.hours).toHaveLength(24)
    expect(paid?.hours).toHaveLength(24)

    // Upstream slot 0 is the LAST hour, so it must land at the right edge.
    expect(paid?.hours[23]).toMatchObject({ calls: 10, ok: 10, state: 'ok' })
    // Slot 1 is the hour before it: 20+5 calls, 19+4 ok = 92%.
    expect(paid?.hours[22]).toMatchObject({ calls: 25, ok: 23, state: 'low' })
    // Every untouched slot is a present, grey "no calls" bucket, not a hole.
    expect(paid?.hours[0]).toMatchObject({ calls: 0, ok: 0, state: 'empty' })
    // Hover labels come from `at`, snapped to the hour, so the oldest slot ends
    // exactly 24 hourly buckets before the newest one.
    const hour = 60 * 60 * 1000
    const newest = Math.floor(ROUTE_METRICS.at / hour) * hour
    expect(paid?.hours[23]?.at).toBe(newest)
    expect(paid?.hours[0]?.at).toBe(newest - 23 * hour)
  })

  it('reports an all-quiet group without inventing a 0% outage', () => {
    const quiet = normalizeRouteMetrics({
      data: { at: ROUTE_METRICS.at, version: 2, rows: [[91, 'glm-5.4', 0, 0, 0, 0, 0, 0, [], {}]] },
    })
    expect(quiet[0]?.availability).toBeNull()
    expect(quiet[0]?.state).toBe('empty')
    expect(quiet[0]?.ttftMs).toBeNull()
  })

  it('drops rows it cannot read, and answers "no data" with an empty list', () => {
    expect(normalizeRouteMetrics({ data: { rows: [] } })).toEqual([])
    expect(normalizeRouteMetrics(null)).toEqual([])
    // A truncated row and a row without a usable group id are both ignored.
    expect(normalizeRouteMetrics({ rows: [[92, 'x']] })).toEqual([])
    expect(normalizeRouteMetrics({ rows: [[0, 'x', 1, 1, 1, 1, 1, 1, []]] })).toEqual([])
  })

  it('formats the two readouts the strip prints', () => {
    expect(formatAvailability(99.8)).toBe('99.8%')
    expect(formatAvailability(100)).toBe('100%')
    expect(formatAvailability(null)).toBe('暂无调用')
    expect(formatLatency(709)).toBe('709 ms')
    expect(formatLatency(1240)).toBe('1.24 s')
    expect(formatLatency(null)).toBe('—')
  })

  it('reads the public feed once per TTL and never attaches the session', async () => {
    await saveApixdSession('sid=secret')
    const calls: { url: string; headers: Record<string, string> }[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> })
      return new Response(JSON.stringify(ROUTE_METRICS), { status: 200 })
    }))

    const first = await readRouteStatus()
    expect(first.cached).toBe(false)
    expect(first.groups).toHaveLength(2)
    const second = await readRouteStatus()
    expect(second.cached).toBe(true)
    expect(calls).toHaveLength(1)

    expect(calls[0]?.url).toContain('/portal-api/route-metrics')
    // The vendor serves this signed-out; sending the cookie would be a leak
    // with no upside.
    expect(calls[0]?.headers['Cookie']).toBeUndefined()
    expect(JSON.stringify(first)).not.toContain('sid=secret')
  })

  it('does not cache an empty answer', async () => {
    const fetchStub = vi.fn(async () => new Response(JSON.stringify({ data: { at: Date.now(), rows: [] } }), { status: 200 }))
    vi.stubGlobal('fetch', fetchStub)

    expect((await readRouteStatus()).groups).toEqual([])
    // A transient empty read must not hide every strip for the next 90s.
    expect((await readRouteStatus()).groups).toEqual([])
    expect(fetchStub).toHaveBeenCalledTimes(2)
  })
})

/**
 * 单账号（B2）.
 *
 * The vendor's free domestic quota is per MEMBER, so this lane must never hold
 * two accounts at once — that is the "one person, many accounts" farming the
 * operator defends against, not an edge case. Two consequences are pinned here:
 *
 *   1. One account may hold several keys (one per group), so adoption APPENDS.
 *      The old write replaced the list, which silently unbound every earlier
 *      key while it stayed alive upstream.
 *   2. A key belongs to the account it was issued to. A key stamped for another
 *      account is refused, and a sign-out takes the keys with it.
 */
describe('one account, several keys', () => {
  it('appends a second key instead of replacing the first', async () => {
    await saveApixdSession('sid=abc', 283)
    await adoptIssuedKey('sk-free-91-aaaa', 283)
    await adoptIssuedKey('sk-paid-92-bbbb', 283)

    const bound = readApixdBinding()
    // Stored order is the retry order: the first key stays preferred.
    expect(bound.apiKeys).toEqual(['sk-free-91-aaaa', 'sk-paid-92-bbbb'])
    expect(bound.apiKey).toBe('sk-free-91-aaaa')
    expect(bound.ownerMemberId).toBe('283')
    expect(bound.enabled).toBe(true)
  })

  it('keeps appending to a binding that already holds several keys', async () => {
    await saveApixdSession('sid=abc', 283)
    await adoptIssuedKey('sk-a-0001', 283)
    await adoptIssuedKey('sk-b-0002', 283)
    await adoptIssuedKey('sk-c-0003', 283)

    expect(readApixdBinding().apiKeys).toEqual(['sk-a-0001', 'sk-b-0002', 'sk-c-0003'])
  })

  it('stores a repeated key once, where it already was', async () => {
    await saveApixdSession('sid=abc', 283)
    await adoptIssuedKey('sk-a-0001', 283)
    await adoptIssuedKey('sk-b-0002', 283)
    await adoptIssuedKey('sk-b-0002', 283)

    expect(readApixdBinding().apiKeys).toEqual(['sk-a-0001', 'sk-b-0002'])
  })

  it('refuses a key issued to a different account', async () => {
    await saveApixdSession('sid=a', 283)
    await adoptIssuedKey('sk-a-0001', 283)
    // Another session replaced the first: the stored keys still belong to 283.
    await saveApixdSession('sid=b', 999)

    await expect(adoptIssuedKey('sk-b-0002', 999)).rejects.toBeInstanceOf(ApixdPortalError)
    expect(readApixdBinding().apiKeys).toBeUndefined()
    expect(readApixdBinding().apiKey).toBe('sk-a-0001')
  })
})

describe('signing out takes the keys with it', () => {
  it('clears the keys, the owner stamp and the session', async () => {
    await saveApixdSession('sid=a', 283)
    await adoptIssuedKey('sk-a-0001', 283)

    await signOutApixd()

    const bound = readApixdBinding()
    expect(bound.apiKey).toBeUndefined()
    expect(bound.apiKeys).toBeUndefined()
    expect(bound.ownerMemberId).toBeUndefined()
    // Off, not "on with no key": that row is a guaranteed 401.
    expect(bound.enabled).toBe(false)
    expect(readApixdSettingsSync().session).toBe('')
    expect(readApixdSettingsSync().memberId).toBe(0)
  })

  it('leaves nothing for the next account to inherit (A out, B in)', async () => {
    await saveApixdSession('sid=a', 283)
    await adoptIssuedKey('sk-a-0001', 283)
    await signOutApixd()

    await saveApixdSession('sid=b', 999)
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/bootstrap')) {
        return new Response(JSON.stringify({ data: { member: { id: 999, balance: 0, concurrency: 1 } } }), { status: 200 })
      }
      if (url.includes('/keys')) return new Response(JSON.stringify({ data: { items: [] } }), { status: 200 })
      return new Response(JSON.stringify({ data: {} }), { status: 200 })
    }))

    const snapshot = await readAccountSnapshot()
    expect(snapshot.bootstrap?.memberId).toBe(999)
    expect(snapshot.keys).toEqual([])
    // Not one byte of A's key may survive anywhere in the local binding.
    expect(JSON.stringify(readApixdBinding())).not.toContain('sk-a-0001')
    expect(readApixdBinding().ownerMemberId).toBeUndefined()
  })
})

describe('a replaced session cannot re-adopt the previous account keys', () => {
  function stubPortal(options: { memberId: number; keys?: unknown[]; keysFail?: boolean }): void {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/bootstrap')) {
        return new Response(JSON.stringify({ data: { member: { id: options.memberId, balance: 1, concurrency: 5 } } }), { status: 200 })
      }
      if (url.includes('/keys')) {
        if (options.keysFail === true) return new Response(JSON.stringify({ error: 'INTERNAL' }), { status: 500 })
        return new Response(JSON.stringify({ data: { items: options.keys ?? [] } }), { status: 200 })
      }
      return new Response(JSON.stringify({ data: {} }), { status: 200 })
    }))
  }

  it('drops keys stamped for another member when the session is swapped by hand', async () => {
    await saveApixdSession('sid=a', 283)
    await adoptIssuedKey('sk-a-0001', 283)
    // Exactly what copying another `apixd.json` over this one does: B's cookie,
    // and no member id recorded yet.
    writeFileSync(
      join(home, '.xdpool', 'apixd.json'),
      `${JSON.stringify({ version: 1, session: 'sid=b', memberId: 0, updatedAt: '' }, null, 2)}\n`,
    )
    stubPortal({ memberId: 999, keys: [] })

    const snapshot = await readAccountSnapshot()
    expect(snapshot.error).toContain('不属于当前 apixd 账号')
    expect(snapshot.keys).toEqual([])
    expect(readApixdBinding().apiKey).toBeUndefined()
    // The id the read learned is recorded, so the next round compares directly.
    expect(readApixdSettingsSync().memberId).toBe(999)
  })

  it('keeps a legacy binding whose tail is still in the account key list', async () => {
    writeFileSync(
      join(home, '.xdpool', 'aggregate.json'),
      `${JSON.stringify({ providers: { apixd: { enabled: true, apiKey: 'sk-legacy-9f2c' } } }, null, 2)}\n`,
    )
    await saveApixdSession('sid=a', 283)
    stubPortal({ memberId: 283, keys: [{ id: 42, name: 'k', suffix: '9f2c', group_id: 91, status: 'active' }] })

    const snapshot = await readAccountSnapshot()
    expect(snapshot.error).toBeUndefined()
    // No owner stamp, but the account's own list vouches for the key.
    expect(readApixdBinding().apiKey).toBe('sk-legacy-9f2c')
  })

  it('drops a legacy binding that matches nothing in the account key list', async () => {
    writeFileSync(
      join(home, '.xdpool', 'aggregate.json'),
      `${JSON.stringify({ providers: { apixd: { enabled: true, apiKey: 'sk-legacy-9f2c' } } }, null, 2)}\n`,
    )
    await saveApixdSession('sid=a', 283)
    stubPortal({ memberId: 283, keys: [{ id: 7, name: 'other', suffix: '0000', group_id: 92, status: 'active' }] })

    await readAccountSnapshot()
    expect(readApixdBinding().apiKey).toBeUndefined()
    expect(readApixdBinding().enabled).toBe(false)
  })

  it('keeps the binding when the key list cannot be read', async () => {
    writeFileSync(
      join(home, '.xdpool', 'aggregate.json'),
      `${JSON.stringify({ providers: { apixd: { enabled: true, apiKey: 'sk-legacy-9f2c' } } }, null, 2)}\n`,
    )
    await saveApixdSession('sid=a', 283)
    // A transient failure proves nothing about ownership, so it must not be
    // allowed to destroy a working credential.
    stubPortal({ memberId: 283, keysFail: true })

    await readAccountSnapshot()
    expect(readApixdBinding().apiKey).toBe('sk-legacy-9f2c')
  })

  it('has nothing to compare before any key is bound', async () => {
    await saveApixdSession('sid=a', 283)
    stubPortal({ memberId: 283 })
    const snapshot = await readAccountSnapshot()
    expect(snapshot.error).toBeUndefined()
    expect(readApixdBinding()).toEqual({})
  })
})

/**
 * 一键登录的取消时序（B3）.
 *
 * `launchLoginBrowser()` takes a second or more. A cancel that lands inside that
 * window used to find `session` still undefined, store it afterwards, and return
 * on the first loop check — leaving a visible browser window nobody was watching.
 */
describe('cancelling a sign-in that has not finished starting', () => {
  it('closes the window that arrives after the cancel', async () => {
    let resolveLaunch: (session: FakeSession) => void = () => { /* replaced below */ }
    browserStub.launch = () => new Promise<FakeSession>((resolve) => { resolveLaunch = resolve })

    expect((await startApixdLogin()).state).toBe('launching')
    expect((await cancelApixdLogin()).state).toBe('closed')

    const session = fakeSession()
    resolveLaunch(session)

    await vi.waitFor(() => { expect(browserStub.closed).toContain(session) })
    // And the late start must not resurrect the run the user cancelled.
    expect(readApixdLoginStatus().state).toBe('closed')
    expect(readApixdLoginStatus().message).toBe('已取消登录')
  })

  it('does not turn a cancelled run into an error when the launch itself fails', async () => {
    let rejectLaunch: (error: Error) => void = () => { /* replaced below */ }
    browserStub.launch = () => new Promise<FakeSession>((_resolve, reject) => { rejectLaunch = reject })

    await startApixdLogin()
    await cancelApixdLogin()
    rejectLaunch(new Error('浏览器启动失败'))
    await Promise.resolve()
    await Promise.resolve()

    expect(readApixdLoginStatus().state).toBe('closed')
  })

  it('refuses a window that signed in as a different account', async () => {
    await saveApixdSession('sid=a', 283)
    browserStub.cookies = [{ name: 'sid', value: 'b' }]
    // 用户完成登录后关窗（exited=true），随后阶段 3 离线读到 Cookie 并由后端校验出他人账号。
    browserStub.launch = async () => fakeSession(true)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ data: { member: { id: 999, balance: 0, concurrency: 1 } } }),
      { status: 200 },
    )))

    await startApixdLogin()
    await vi.waitFor(() => { expect(readApixdLoginStatus().state).toBe('error') })

    expect(readApixdLoginStatus().message).toContain('只支持单账号')
    // Nothing was captured: A is still the bound account and the window is gone.
    expect(readApixdSettingsSync().memberId).toBe(283)
    expect(browserStub.closed).toHaveLength(1)
  })
})

/**
 * 模型名册（DSH 选择器看到的那一份）.
 *
 * Two things are pinned here that a regression would quietly break:
 *  - the ROSTER comes from the keys' own `/v1/models`, never from the five
 *    registry seeds, or a bound account keeps seeing models it cannot call;
 *  - the multiplier rides the LABEL only. The id that goes on the wire is the
 *    vendor's bare id — a suffix leaking into it is a "model not found" for
 *    every model the card renamed.
 */
describe('model roster publishing', () => {
  /**
   * The two keys this account holds: one for the free group, one for the paid
   * line. Compared by FULL value below, never by a typed tail — the vendor's
   * suffix is whatever the last four characters happen to be, and a test that
   * hard-codes them asserts on a coincidence.
   */
  const FREE_KEY = 'apixd-key-free-group-91'
  const PAID_KEY = 'apixd-key-paid-group-92'
  const freeTail = FREE_KEY.slice(-4)
  const paidTail = PAID_KEY.slice(-4)

  /** The catalog the card cached: group 92 only, which is the real shape (#91 is absent). */
  async function seedCatalog(): Promise<void> {
    await cacheApixdCatalog(normalizeCatalog([CATALOG[1]]), Date.now())
  }

  function stubPortalAndInference(): { calls: { url: string; auth: string }[] } {
    const calls: { url: string; auth: string }[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = (init?.headers ?? {}) as Record<string, string>
      calls.push({ url, auth: headers['authorization'] ?? '' })
      if (url.includes('/portal-api/keys')) {
        return new Response(JSON.stringify({
          items: [
            { id: 1, name: 'free', suffix: freeTail, group_id: 91, status: 'active' },
            { id: 2, name: 'paid', suffix: paidTail, group_id: 92, status: 'active' },
          ],
        }), { status: 200 })
      }
      if (url.endsWith('/v1/models')) {
        const ids = headers['authorization'] === `Bearer ${FREE_KEY}`
          ? ['deepseek-v4.1-flash', 'glm-5.4']
          : ['glm-5.4', 'claude-sonnet-4']
        return new Response(JSON.stringify({ data: ids.map(id => ({ id })) }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }))
    return { calls }
  }

  it('publishes the union of the bound keys, with each group’s rate on the label only', async () => {
    await seedCatalog()
    await saveApixdSession('sid=secret', 283)
    await adoptIssuedKey(FREE_KEY, 283)
    await adoptIssuedKey(PAID_KEY, 283)
    const { calls } = stubPortalAndInference()

    await syncApixdModels()

    const binding = readApixdBinding()
    expect(binding.discovered).toEqual(['deepseek-v4.1-flash', 'glm-5.4', 'claude-sonnet-4'])
    // One key was asked with each credential, never with the cookie.
    expect(calls.filter(call => call.url.endsWith('/v1/models'))).toHaveLength(2)
    // #92 is in the catalog (0.09×); #91 is not, and falls back to the free lane.
    expect(binding.modelLabels).toEqual({
      // The free lane (#91) adds NO suffix: its rows cost daily points, not ¥.
      'deepseek-v4.1-flash': 'DeepSeek-V4.1-Flash',
      // Sold by both, so the paid rate is the one that shows.
      'glm-5.4': 'GLM 5.4 · x0.09',
      'claude-sonnet-4': 'Claude-Sonnet-4 · x0.09',
    })
    // …and the ids themselves stay exactly what the vendor listed.
    for (const id of binding.discovered ?? []) expect(id).not.toContain('·')
    expect(binding.modelKeys).toEqual({
      'deepseek-v4.1-flash': [freeTail],
      'glm-5.4': [freeTail, paidTail],
      'claude-sonnet-4': [paidTail],
    })
  })

  it('keeps the published roster when every listing round fails', async () => {
    await seedCatalog()
    await saveApixdSession('sid=secret', 283)
    await adoptIssuedKey(FREE_KEY, 283)
    stubPortalAndInference()
    await syncApixdModels()
    const published = readApixdBinding().discovered
    expect(published).toEqual(['deepseek-v4.1-flash', 'glm-5.4'])

    // A flaky listing must not delete models the user can actually call.
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (
      String(input).endsWith('/v1/models')
        ? new Response('', { status: 502 })
        : new Response(JSON.stringify({ items: [] }), { status: 200 })
    )))
    await syncApixdModels()
    expect(readApixdBinding().discovered).toEqual(published)
  })

  /**
   * 部分失败：一把 Key 应答、一把 502。
   *
   * 应答者的并集只有它自己那几个模型，直接覆写就会把 502 那把 Key 独有的模型
   * 从选择器里撤掉 —— 而这一轮对它们什么都没证明。所以部分轮是**加**不是**换**：
   * 旧名册保留、新 id 追加，旧 `modelLabels` / `modelKeys` 里本轮没重写到的条目
   * 一并留着（否则那几行的倍率会退回裸名）。
   */
  it('keeps the previous roster when only some keys answer', async () => {
    await seedCatalog()
    await saveApixdSession('sid=secret', 283)
    await adoptIssuedKey(FREE_KEY, 283)
    await adoptIssuedKey(PAID_KEY, 283)
    stubPortalAndInference()
    await syncApixdModels()
    // Both answered: the free lane's two, the paid lane's two, one shared id.
    expect(readApixdBinding().discovered).toEqual(['deepseek-v4.1-flash', 'glm-5.4', 'claude-sonnet-4'])
    expect(readApixdBinding().modelKeys?.['claude-sonnet-4']).toEqual([paidTail])

    // The paid key now fails; the free key answers with one id it did not have.
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = (init?.headers ?? {}) as Record<string, string>
      if (url.endsWith('/v1/models')) {
        return headers['authorization'] === `Bearer ${PAID_KEY}`
          ? new Response('', { status: 502 })
          : new Response(JSON.stringify({ data: [{ id: 'kimi-k3.2-flash' }, { id: 'glm-5.4' }] }), { status: 200 })
      }
      return new Response(JSON.stringify({
        items: [
          { id: 1, name: 'free', suffix: freeTail, group_id: 91, status: 'active' },
          { id: 2, name: 'paid', suffix: paidTail, group_id: 92, status: 'active' },
        ],
      }), { status: 200 })
    }))
    await syncApixdModels()

    const binding = readApixdBinding()
    // Nothing retracted, and the answering key's new id was added.
    expect(binding.discovered).toEqual([
      'deepseek-v4.1-flash',
      'glm-5.4',
      'claude-sonnet-4',
      'kimi-k3.2-flash',
    ])
    // The silent key's model keeps its rate AND its key tail.
    expect(binding.modelLabels?.['claude-sonnet-4']).toBe('Claude-Sonnet-4 · x0.09')
    expect(binding.modelKeys?.['claude-sonnet-4']).toEqual([paidTail])
    // The id only the free lane served is still there, with its tail.
    expect(binding.modelKeys?.['deepseek-v4.1-flash']).toEqual([freeTail])
  })

  it('clears the roster and the labels when the session is signed out', async () => {
    await seedCatalog()
    await saveApixdSession('sid=secret', 283)
    await adoptIssuedKey(FREE_KEY, 283)
    stubPortalAndInference()
    await syncApixdModels()
    expect(readApixdBinding().discovered).toEqual(['deepseek-v4.1-flash', 'glm-5.4'])

    await signOutApixd()

    const binding = readApixdBinding()
    expect(binding.apiKey).toBeUndefined()
    expect(binding.enabled).toBe(false)
    // A next account must not inherit the previous owner's roster or rates.
    expect(binding.discovered).toBeUndefined()
    expect(binding.modelLabels).toBeUndefined()
    expect(binding.modelKeys).toBeUndefined()
  })

  it('asks for a startup catch-up only while the roster has never been published', async () => {
    // Nothing bound: a fresh machine must not make an upstream call at boot.
    expect(apixdModelsStale()).toBe(false)
    await adoptIssuedKey(FREE_KEY, 283)
    // Bound but never listed — the state this version inherits from the old one.
    expect(apixdModelsStale()).toBe(true)

    await seedCatalog()
    await saveApixdSession('sid=secret', 283)
    stubPortalAndInference()
    await syncApixdModels()

    expect(apixdModelsStale()).toBe(false)
  })

  /**
   * 升级实机截图：两把 Key 都在，`discovered` 也有 12 个模型，但 `groupModels`
   * 是空的 —— 这一版之前写下的名册。老判定只看 `discovered`，于是启动不补同步，
   * 卡片和选择器永远停在匿名「未分组」，两条分组车道一条都注册不出来。
   */
  it('treats a pre-split roster (models but no groups) as stale and rebuilds it', async () => {
    // The file an older version leaves behind: a flat roster, no group maps.
    writeFileSync(join(home, '.xdpool', 'aggregate.json'), JSON.stringify({
      version: 1,
      providers: {
        apixd: {
          enabled: true,
          apiKeys: [FREE_KEY, PAID_KEY],
          ownerMemberId: '283',
          addedAt: '2026-12-01T00:00:00.000Z',
          discovered: ['deepseek-v4.1-flash', 'glm-5.4'],
          modelLabels: { 'deepseek-v4.1-flash': 'DeepSeek-V4.1-Flash', 'glm-5.4': 'GLM 5.4 · x0.09' },
          modelKeys: { 'deepseek-v4.1-flash': [freeTail], 'glm-5.4': [freeTail, paidTail] },
        },
      },
    }))

    // The whole point: `discovered` is full, and it is still stale.
    expect(apixdModelsStale()).toBe(true)
    // …and what the card reads in that state is one anonymous group, all ON —
    // not a 0/12. A disabledModels match bug here would show up as `enabled:false`.
    const before = readApixdModelSelection()
    expect(before.groups).toHaveLength(1)
    expect(before.groups[0]?.id).toBe(0)
    expect(before.groups[0]?.models).toHaveLength(2)
    expect(before.groups[0]?.models.every(model => model.enabled)).toBe(true)
    expect(before.disabled).toEqual([])

    await seedCatalog()
    await saveApixdSession('sid=secret', 283)
    stubPortalAndInference()
    await syncApixdModels()

    expect(apixdModelsStale()).toBe(false)
    const binding = readApixdBinding()
    expect(Object.keys(binding.groupModels ?? {})).toEqual(['91', '92'])
    // The rebuilt groups are what the card and the picker then read, all ON.
    const after = readApixdModelSelection()
    expect(after.groups.map(group => group.id)).toEqual([91, 92])
    expect(after.groups.every(group => group.models.every(model => model.enabled))).toBe(true)
  })

  /**
   * 实机截图里出现过的两行原始小写 id：`deepseek-v4.1-flash-1214` 和
   * `glm-5.3-flash`。日期尾巴不能丢、大小写要按官方写法，且**只能进展示名**。
   */
  it('prettifies dated ids in the label and leaves `discovered` raw', async () => {
    await seedCatalog()
    await saveApixdSession('sid=secret', 283)
    await adoptIssuedKey(FREE_KEY, 283)
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (
      String(input).endsWith('/v1/models')
        ? new Response(JSON.stringify({
          data: [
            { id: 'deepseek-v4.1-flash-1214' },
            { id: 'glm-5.3-flash' },
          ],
        }), { status: 200 })
        : new Response(JSON.stringify({ items: [{ id: 1, suffix: freeTail, group_id: 91 }] }), { status: 200 })
    )))

    await syncApixdModels()

    const binding = readApixdBinding()
    // The ids the picker will send upstream are untouched.
    expect(binding.discovered).toEqual(['deepseek-v4.1-flash-1214', 'glm-5.3-flash'])
    expect(binding.modelLabels).toEqual({
      'deepseek-v4.1-flash-1214': 'DeepSeek-V4.1-Flash-1214',
      'glm-5.3-flash': 'GLM-5.3-Flash',
    })
    for (const id of Object.keys(binding.modelLabels ?? {})) {
      expect(id).not.toContain('·')
      expect(id).not.toMatch(/[A-Z]/u)
    }
  })
})

/**
 * #91 选组卡片. 公开目录通常不返回这个福利组，但新账号第一个该用的就是它。
 */
describe('group picker', () => {
  it('adds the free domestic lane when the catalog omits it', () => {
    const catalog = normalizeCatalog(CATALOG).filter(group => group.id !== 91)
    const groups = pickerGroups(catalog)

    const card = groups[0]
    expect(card?.id).toBe(APIXD_FREE_GROUP_ID)
    expect(card?.name).toBe('免费国模积分 · 国模 · 新人免费体验')
    expect(card?.rateMultiplier).toBe(1)
    expect(card?.intro).toBe('当日积分优先，默认用完暂停；开启余额接续后按 #92 计费')
    // No invented roster: the card shows a purpose line instead of a count.
    expect(card?.models).toEqual([])
    // Everything the catalog DID return survives, in order.
    expect(groups.slice(1).map(group => group.id)).toEqual(catalog.map(group => group.id))
  })

  it('never doubles the card when the catalog already lists #91', () => {
    const groups = pickerGroups(normalizeCatalog(CATALOG))
    expect(groups.filter(group => group.id === APIXD_FREE_GROUP_ID)).toHaveLength(1)
    expect(groups).toHaveLength(2)
  })
})

/**
 * 同一批模型 id 由两个分组各卖一次（`#91` 免费积分、`#92` 钱包余额）。
 *
 * 名册必须按组分别落盘：并集成一个 `discovered` 时，"这个模型开着还是关着"
 * 只有一个答案，用户无法表达"我要免费那份、不要付费那份"，选择器也没法给出
 * 两个价格不同却同名的行。
 */
describe('one roster, one lane per selling group', () => {
  const FREE = '{{SECRET_gnvhx2tt}}'
  const PAID = '{{SECRET_w8xr4cpu}}'
  const freeTail = FREE.slice(-4)
  const paidTail = PAID.slice(-4)
  const FREE_MODELS = ['deepseek-v4.1-flash', 'glm-5.4']
  const PAID_MODELS = ['glm-5.4', 'claude-sonnet-4']

  function stubVendor(failing: readonly string[] = []): void {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = (init?.headers ?? {}) as Record<string, string>
      if (url.endsWith('/v1/models')) {
        const auth = headers['authorization'] ?? ''
        const key = auth.replace(/^Bearer /u, '')
        if (failing.includes(key)) return new Response('', { status: 502 })
        const ids = key === FREE ? FREE_MODELS : PAID_MODELS
        return new Response(JSON.stringify({ data: ids.map(id => ({ id })) }), { status: 200 })
      }
      return new Response(JSON.stringify({
        items: [
          { id: 1, name: 'free', suffix: freeTail, group_id: 91, status: 'active' },
          { id: 2, name: 'paid', suffix: paidTail, group_id: 92, status: 'active' },
        ],
      }), { status: 200 })
    }))
  }

  async function seeded(): Promise<void> {
    // Both groups are in the cached catalog, so their real names are published.
    await cacheApixdCatalog(normalizeCatalog(CATALOG), Date.now())
    await saveApixdSession('sid=secret', 283)
    await adoptIssuedKey(FREE, 283)
    await adoptIssuedKey(PAID, 283)
    stubVendor()
    await syncApixdModels()
  }

  it('publishes each group’s roster, key tails, name and rate separately', async () => {
    await seeded()
    const binding = readApixdBinding()
    expect(binding.groupModels).toEqual({ '91': FREE_MODELS, '92': PAID_MODELS })
    expect(binding.groupKeys).toEqual({ '91': [freeTail], '92': [paidTail] })
    expect(binding.groupNames?.['91']).toBe('国模 · 新人免费体验')
    // The name comes from the cached catalog, not from a constant in this code.
    expect(binding.groupNames?.['92']).toBe(CATALOG[1]?.name)
    // The rate belongs to the GROUP: free prints the bare name, paid prints `· x`.
    expect(binding.groupLabels?.['91']?.['glm-5.4']).toBe('GLM 5.4')
    expect(binding.groupLabels?.['92']?.['glm-5.4']).toBe('GLM 5.4 · x0.09')
    // The union view survives for the card's plain list, paid rate winning.
    expect(binding.modelLabels?.['glm-5.4']).toBe('GLM 5.4 · x0.09')
  })

  it('switches a model off in one group only, and clears every group on sign-out', async () => {
    await seeded()
    expect(readApixdModelSelection().groups.map(group => group.id)).toEqual([91, 92])

    await saveApixdDisabledModels(['92:glm-5.4'])
    expect(readApixdBinding().disabledModels).toEqual(['92:glm-5.4'])
    const selection = readApixdModelSelection()
    const enabledIn = (groupId: number, modelId: string): boolean | undefined =>
      selection.groups.find(group => group.id === groupId)?.models.find(model => model.id === modelId)?.enabled
    expect(enabledIn(92, 'glm-5.4')).toBe(false)
    // The free group's copy of the same id is untouched.
    expect(enabledIn(91, 'glm-5.4')).toBe(true)
    // …and a re-sync does not resurrect it.
    await syncApixdModels()
    expect(readApixdBinding().disabledModels).toEqual(['92:glm-5.4'])

    await signOutApixd()
    const after = readApixdBinding()
    expect(after.groupModels).toBeUndefined()
    expect(after.groupKeys).toBeUndefined()
    expect(after.groupLabels).toBeUndefined()
    expect(after.disabledModels).toBeUndefined()
    expect(readApixdModelSelection().groups).toEqual([])
  })

  it('keeps a group’s roster when only that group’s key fails', async () => {
    await seeded()
    // The paid key now answers 502; the free key still answers.
    stubVendor([PAID])
    await syncApixdModels()
    const binding = readApixdBinding()
    // A round that proved nothing about the paid group does not retract it…
    expect(binding.groupModels?.['92']).toEqual(PAID_MODELS)
    expect(binding.groupKeys?.['92']).toEqual([paidTail])
    expect(binding.groupLabels?.['92']?.['glm-5.4']).toBe('GLM 5.4 · x0.09')
    // …while the group that answered is still authoritative for its own roster.
    expect(binding.groupModels?.['91']).toEqual(FREE_MODELS)
  })

  /**
   * 首次 listing 偶发失败 → 同一轮里的那次重试把它补齐。
   *
   * 实机故障（v3.8.0）：绑定 #91 后卡片展开显示「这个分组还没有同步到模型名册」。
   * 根因不是「没重试」这么简单——那一刻之后**没有任何路径**会为这一组再跑一轮：
   * `syncApixdModels()` 只在绑定/删除时触发，而「刷新」按钮当时要求整份名册为空
   * （`apixdModelsStale()`），兄弟组已有名册时它什么都不做。所以这里断言的是
   * 「一次失败不必让用户再点一次」：同一轮内的单次重试就该补出该组名册。
   */
  it('repairs a group whose first listing failed, on the retry inside the round', async () => {
    await cacheApixdCatalog(normalizeCatalog(CATALOG), Date.now())
    await saveApixdSession('sid=secret', 283)
    await adoptIssuedKey(FREE, 283)
    await adoptIssuedKey(PAID, 283)
    let paidListings = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = (init?.headers ?? {}) as Record<string, string>
      if (url.endsWith('/v1/models')) {
        const key = (headers['authorization'] ?? '').replace(/^Bearer /u, '')
        if (key === PAID) {
          paidListings += 1
          // One transient refusal — the shape a key often gets right after it
          // is issued. The retry below is what has to absorb it.
          if (paidListings === 1) return new Response('', { status: 502 })
        }
        const ids = key === FREE ? FREE_MODELS : PAID_MODELS
        return new Response(JSON.stringify({ data: ids.map(id => ({ id })) }), { status: 200 })
      }
      return new Response(JSON.stringify({
        items: [
          { id: 1, name: 'free', suffix: freeTail, group_id: 91, status: 'active' },
          { id: 2, name: 'paid', suffix: paidTail, group_id: 92, status: 'active' },
        ],
      }), { status: 200 })
    }))

    await syncApixdModels()

    // Asked twice: the refusal, then the retry.
    expect(paidListings).toBe(2)
    const binding = readApixdBinding()
    expect(binding.groupModels?.['92']).toEqual(PAID_MODELS)
    expect(binding.groupModels?.['91']).toEqual(FREE_MODELS)
    // Both lanes exist, which is what the card's two headings are drawn from.
    expect(readApixdModelSelection().groups.map(group => group.id)).toEqual([91, 92])
  })
})

/**
 * 卡片上的「编辑模型」：停用集合必须落到磁盘、跨同步保留、退出时清空。
 *
 * 这三件事各自对应一种真实故障：不落盘 = 刷新就还原；被 sync 洗掉 = 每次开
 * 卡片都要重勾；退出不清 = 下一个账号继承上一个账号的停用名单。
 */
describe('the card’s model list', () => {
  const KEY = 'sk-fixture-card-models-1'
  const tail = KEY.slice(-4)

  function stubListing(ids: readonly string[], groupId = 92): void {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/portal-api/keys')) {
        return new Response(JSON.stringify({
          items: [{ id: 1, name: 'paid', suffix: tail, group_id: groupId, status: 'active' }],
        }), { status: 200 })
      }
      if (url.endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: ids.map(id => ({ id })) }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }))
  }

  /** A bound key with a published three-model roster. */
  async function seeded(): Promise<void> {
    await cacheApixdCatalog(normalizeCatalog([CATALOG[1]]), Date.now())
    await saveApixdSession('sid=secret', 283)
    await adoptIssuedKey(KEY, 283)
    stubListing(['deepseek-v4.1-flash', 'glm-5.4', 'claude-sonnet-4'])
    await syncApixdModels()
  }

  it('stores the switched-off id, keeps it across a re-sync, and clears it on sign-out', async () => {
    await seeded()
    expect(readApixdModelSelection()).toMatchObject({
      disabled: [],
      unbound: false,
    })
    expect(readApixdModelSelection().models.map(model => model.id))
      .toEqual(['deepseek-v4.1-flash', 'glm-5.4', 'claude-sonnet-4'])
    // The label is display only; the id is what a request is built from.
    expect(readApixdModelSelection().models[1]?.label).toBe('GLM 5.4 · x0.09')

    await saveApixdDisabledModels(['glm-5.4'])
    expect(readApixdBinding().disabledModels).toEqual(['glm-5.4'])

    // A re-sync rewrites `discovered`; the OFF set is the user's, not the vendor's.
    await syncApixdModels()
    expect(readApixdBinding().discovered).toHaveLength(3)
    expect(readApixdModelSelection().disabled).toEqual(['glm-5.4'])

    await signOutApixd()
    // Nothing bound, nothing switched off — the next account inherits neither.
    expect(readApixdBinding().disabledModels).toBeUndefined()
    expect(readApixdModelSelection()).toMatchObject({ disabled: [], models: [], unbound: true })
  })

  it('never claims an id the published roster does not serve', async () => {
    await seeded()
    const stored = await saveApixdDisabledModels(['glm-5.4', 'model-that-was-deleted', ''])
    expect(stored).toEqual(['glm-5.4'])
    // Stored in roster order, so two saves of the same set do not churn the file.
    expect(await saveApixdDisabledModels(['claude-sonnet-4', 'glm-5.4']))
      .toEqual(['glm-5.4', 'claude-sonnet-4'])
  })

  it('does nothing at all on a machine with no binding', async () => {
    expect(readApixdModelSelection()).toMatchObject({ models: [], disabled: [], unbound: true })
    expect(await saveApixdDisabledModels(['glm-5.4'])).toEqual([])
    expect(readApixdBinding()).toEqual({})
  })
})

/**
 * 「加了新分组却看不到新模型」这条链路的实证。
 *
 * 链路上每一次交接都被断言过一次：新 Key 的明文参与本轮 `/v1/models`，
 * 并集写进 `discovered`，`onApixdBindingChanged` 通知宿主，宿主的 refresh 让
 * `APIXD` 分组多出这些行。任何一环断掉，这里都会失败 —— 这就是「是否必须重启」
 * 的答案，而不是靠读代码猜。
 */
describe('a newly bound group reaches the picker', () => {
  const FREE_KEY = 'sk-fixture-free-lane-1'
  const PAID_KEY = 'sk-fixture-paid-lane-2'
  const freeTail = FREE_KEY.slice(-4)
  const paidTail = PAID_KEY.slice(-4)
  const FREE_MODELS = ['deepseek-v4.1-flash', 'glm-5.4']
  const PAID_MODELS = ['glm-5.4', 'claude-sonnet-4']

  function stubVendor(): { listing: string[] } {
    const listing: string[] = []
    const bound = (): string[] => {
      const binding = readApixdBinding()
      if (Array.isArray(binding.apiKeys)) return [...binding.apiKeys]
      return binding.apiKey === undefined ? [] : [binding.apiKey]
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = (init?.headers ?? {}) as Record<string, string>
      if (url.endsWith('/v1/models')) {
        const auth = headers['authorization'] ?? ''
        listing.push(auth)
        const ids = auth === `Bearer ${FREE_KEY}` ? FREE_MODELS : PAID_MODELS
        return new Response(JSON.stringify({ data: ids.map(id => ({ id })) }), { status: 200 })
      }
      if (url.includes('/portal-api/keys') && init?.method === 'POST') {
        return new Response(JSON.stringify({
          data: {
            issued: PAID_KEY,
            item: { id: 2, name: 'paid', suffix: paidTail, group_id: 92, status: 'active' },
          },
        }), { status: 200 })
      }
      if (url.includes('/portal-api/keys')) {
        const paid = bound().includes(PAID_KEY)
        return new Response(JSON.stringify({
          items: [
            { id: 1, name: 'free', suffix: freeTail, group_id: 91, status: 'active' },
            ...(paid ? [{ id: 2, name: 'paid', suffix: paidTail, group_id: 92, status: 'active' }] : []),
          ],
        }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }))
    return { listing }
  }

  it('publishes the new group’s rows without a restart, and notifies the host once per change', async () => {
    await cacheApixdCatalog(normalizeCatalog([CATALOG[1]]), Date.now())
    await saveApixdSession('sid=secret', 283)
    await adoptIssuedKey(FREE_KEY, 283)
    const vendor = stubVendor()
    await syncApixdModels()

    const catalog = new AggregateCatalog(() => readAggregateSettings())
    await catalog.refresh()
    // Groups are picker groups of their own now, so the apixd rows live outside
    // the shared `providerRows()` list rather than being folded into it.
    expect(catalog.rowsOfVendor('apixd')).toEqual([])
    expect(catalog.apixdGroupIds()).toEqual([91])
    expect(catalog.groupRows(91).map(row => row.modelId)).toEqual(FREE_MODELS)

    /* The card's `POST /portal-api/keys`, in the order the route performs it. */
    await createKeyForGroup(92, 'paid')
    // 1) the new plaintext took part in this round's listing…
    await syncApixdModels()
    expect(vendor.listing).toContain(`Bearer ${PAID_KEY}`)
    // 2) …its models were unioned into `discovered`…
    expect(readApixdBinding().discovered).toEqual(['deepseek-v4.1-flash', 'glm-5.4', 'claude-sonnet-4'])
    // 3) …and the refresh the host's listener runs puts them in the `APIXD` group.
    await catalog.refresh()
    expect(catalog.apixdGroupIds()).toEqual([91, 92])
    expect(catalog.groupRows(91).map(row => row.modelId)).toEqual(FREE_MODELS)
    expect(catalog.groupRows(92).map(row => row.modelId)).toEqual(PAID_MODELS)
  })

  it('reports the binding change that makes the host rebuild the picker', async () => {
    let notified = 0
    const off = onApixdBindingChanged(() => { notified += 1 })
    try {
      await cacheApixdCatalog(normalizeCatalog([CATALOG[1]]), Date.now())
      await saveApixdSession('sid=secret', 283)
      stubVendor()
      await adoptIssuedKey(FREE_KEY, 283)
      expect(notified).toBe(1)
      await syncApixdModels()
      expect(notified).toBe(2)
      await saveApixdDisabledModels(['glm-5.4'])
      expect(notified).toBe(3)
    } finally {
      off()
    }
  })
})

/**
 * 单模型测活：用「该分组自己的 Key」测「该分组自己的模型」。
 *
 * 卡片现在一行一个模型，所以每行要能自己证明可用性；同时这条链路绝不能把
 * 免费组的 Key 用到付费行上，也不能把 Key 带进错误文案。
 */
describe('one model, one group’s key', () => {
  const FREE = 'sk-free-only-group-91-aaaa'
  const PAID = 'sk-paid-only-group-92-bbbb'
  const freeTail = FREE.slice(-4)
  const paidTail = PAID.slice(-4)
  const FREE_MODELS = ['deepseek-v4.1-flash', 'glm-5.4']
  const PAID_MODELS = ['glm-5.4', 'claude-sonnet-4']

  interface ChatCall { auth: string; model: string; maxTokens: number }

  function stubChat(failure?: { model: string; status: number; message: string }): { calls: ChatCall[] } {
    const calls: ChatCall[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = (init?.headers ?? {}) as Record<string, string>
      if (url.endsWith('/chat/completions')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string; max_tokens?: number }
        calls.push({
          auth: headers['authorization'] ?? '',
          model: body.model ?? '',
          maxTokens: Number(body.max_tokens ?? 0),
        })
        if (failure !== undefined && body.model === failure.model) {
          return new Response(JSON.stringify({ error: { message: failure.message } }), { status: failure.status })
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: 'pong' } }] }), { status: 200 })
      }
      if (url.endsWith('/v1/models')) {
        const key = (headers['authorization'] ?? '').replace(/^Bearer /u, '')
        const ids = key === FREE ? FREE_MODELS : PAID_MODELS
        return new Response(JSON.stringify({ data: ids.map(id => ({ id })) }), { status: 200 })
      }
      return new Response(JSON.stringify({
        items: [
          { id: 1, name: 'free', suffix: freeTail, group_id: 91, status: 'active' },
          { id: 2, name: 'paid', suffix: paidTail, group_id: 92, status: 'active' },
        ],
      }), { status: 200 })
    }))
    return { calls }
  }

  async function seeded(): Promise<void> {
    await cacheApixdCatalog(normalizeCatalog(CATALOG), Date.now())
    await saveApixdSession('sid=secret', 283)
    await adoptIssuedKey(FREE, 283)
    await adoptIssuedKey(PAID, 283)
    stubChat()
    await syncApixdModels()
  }

  it('calls the group’s own key with the bare model id and max_tokens: 1', async () => {
    await seeded()
    const { calls } = stubChat()

    const free = await testApixdModel(91, 'deepseek-v4.1-flash')
    expect(free.ok).toBe(true)
    const paid = await testApixdModel(92, 'claude-sonnet-4')
    expect(paid.ok).toBe(true)

    // Isolation: the free lane never spends the paid key, and the reverse.
    expect(calls.map(call => call.auth)).toEqual([`Bearer ${FREE}`, `Bearer ${PAID}`])
    // The wire carries the vendor's id — no group name, no rate suffix.
    expect(calls.map(call => call.model)).toEqual(['deepseek-v4.1-flash', 'claude-sonnet-4'])
    expect(calls.every(call => call.maxTokens === 1)).toBe(true)
    expect(free.latencyMs).toBeGreaterThanOrEqual(0)
  })

  it('refuses a model the group does not sell, before any upstream call', async () => {
    await seeded()
    const { calls } = stubChat()

    await expect(testApixdModel(91, 'claude-sonnet-4')).rejects.toMatchObject({ code: 'unknown-model' })
    // …and symmetrically for the paid group.
    await expect(testApixdModel(92, 'deepseek-v4.1-flash')).rejects.toMatchObject({ code: 'unknown-model' })
    expect(calls).toEqual([])
  })

  it('reports an upstream refusal without putting the key on the card', async () => {
    await seeded()
    const { calls } = stubChat({ model: 'glm-5.4', status: 402, message: `insufficient balance for ${PAID}` })

    const result = await testApixdModel(92, 'glm-5.4')

    expect(result.ok).toBe(false)
    expect(result.message).toContain('402')
    expect(result.message).toContain('insufficient balance')
    expect(result.message).not.toContain(PAID)
    expect(result.message).toContain('***')
    expect(calls).toHaveLength(1)
  })

  it('refuses a group with no roster entry, an invalid group and an empty model', async () => {
    await seeded()
    const { calls } = stubChat()

    // 93 has no key on this machine.
    await expect(testApixdModel(93, 'glm-5.4')).rejects.toMatchObject({ code: 'unknown-model' })
    await expect(testApixdModel(0, 'glm-5.4')).rejects.toMatchObject({ code: 'bad-group-id' })
    await expect(testApixdModel(91, '  ')).rejects.toMatchObject({ code: 'bad-model' })
    expect(calls).toEqual([])
  })
})
