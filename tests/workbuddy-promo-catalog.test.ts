/**
 * Commit 2 tests: WorkBuddy `/v3/config` + `/v2` fallback, enterprise `modelTiers` merge,
 * international 5.13.4 desktop catalog + CLI multiplier overlay, clock-aware promo badges
 * (expired filtering, cross-midnight window boundaries, fake timers), `徽标:` filter composition
 * and native `<Tag>` metadata on `adapter.listModels`.
 *
 * 100% offline: all fetchImpl calls are mocked in memory; zero real network or DSH_HOME access.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWorkBuddyAdapter } from '../src/adapter.ts'
import { WorkBuddyCatalog, catalogFromUpstream, toModelInfo } from '../src/catalog.ts'
import {
  GLOBAL_CATALOG_CLI_UA_5134,
  GLOBAL_CATALOG_DESKTOP_UA_5134,
  WorkBuddyUpstreamClient,
  type WorkBuddyCredential,
  type WorkBuddyUpstreamModel,
} from '../src/upstream.ts'
import {
  activeBadgeViews,
  attachCatalogFeed,
  attachPromos,
  enrichCatalogModelAt,
  modelBadgeLabelsAt,
  parseWorkBuddyPromos,
  promoWithinAbsoluteWindow,
  wbNativeBadgeFor,
} from '../src/wb-promo.ts'
import {
  resetVerboseLogForTests,
  verboseLogPath,
} from '../src/verbose-log.ts'
import {
  collectPromoBadgeLabels,
  filterModelAreaModels,
  promoBadgeHoverTitle,
} from '../src/client/model-area-view.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function cred(domain = 'www.workbuddy.cn', enterpriseId = 'ent-1'): WorkBuddyCredential {
  return {
    accessToken: 'at-catalog-test-token',
    refreshToken: 'rt-catalog-test-token',
    expiresAtMs: Date.now() + 3_600_000,
    expiresInSec: 3600,
    lastRefreshAtMs: Date.now(),
    sourcePath: '/tmp/mock-auth.json',
    domain,
    uid: 'uid-catalog-test',
    enterpriseId,
  }
}

function rawModel(id: string, credits: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, name: id.toUpperCase(), maxInputTokens: 128_000, maxOutputTokens: 8_192, credits, ...extra }
}

function jsonOk(data: unknown): Response {
  return new Response(JSON.stringify({ code: 0, msg: 'ok', data }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

describe('CN /v3/config priority, /v2 fallback and modelTiers / enterprise merge', () => {
  it('prefers CN /v3/config with modelPromotions + modelTiers and merges enterprise custom models and tiers', async () => {
    const urls: string[] = []
    const nightPromo = {
      id: 'promo-night',
      modelIds: ['glm-5.3'],
      badge: { label: '夜间折扣', labelEn: 'Night Discount', color: '#12ab34' },
      discount: { discountedCredits: '0.4x', displayMode: 'replace' },
      schedule: { timezone: 'Asia/Shanghai', daily: [{ start: '22:00', end: '08:00' }] },
      priority: 10,
    }
    const tierPromo = {
      id: 'tier-sub',
      modelIds: ['glm-5.3', 'ent-extra'],
      badge: { label: '订阅优先', color: '#3366ff' },
      priority: 1,
    }
    const client = new WorkBuddyUpstreamClient({
      catalogRetryBackoffMs: [],
      fetchImpl: (async (url: unknown) => {
        const href = String(url)
        urls.push(href)
        if (href.endsWith('/v3/config')) {
          return jsonOk({
            models: [rawModel('glm-5.3', 'x0.80'), rawModel('kimi-k3', 'x0.50')],
            agents: [{ name: 'cli', models: ['glm-5.3'] }],
            modelPromotions: [nightPromo],
            modelTiers: [tierPromo],
          })
        }
        if (href.includes('/console/enterprises/ent-1/config/models')) {
          return jsonOk({
            models: [rawModel('ent-extra', 'x0.60')],
            modelTiers: [tierPromo],
          })
        }
        throw new Error(`unexpected URL ${href}`)
      }) as unknown as typeof fetch,
    })

    const models = await client.fetchModels(cred())
    expect(urls.some(u => u.endsWith('/v3/config'))).toBe(true)
    expect(urls.some(u => u.endsWith('/v2/enterprises/personal/models'))).toBe(false)

    const glm = models.find(m => m.id === 'glm-5.3')!
    expect(glm.promoFeed).toBe(true)
    expect(glm.promos?.map(p => p.badge.label).sort()).toEqual(['夜间折扣', '订阅优先'])
    expect(models.map(m => m.id)).toContain('ent-extra')
    const extra = models.find(m => m.id === 'ent-extra')!
    expect(extra.promos?.some(p => p.badge.label === '订阅优先')).toBe(true)

    // Metadata pass-through into WorkBuddyModelInfo for catalog / adapter / web-status.
    const info = toModelInfo(glm)
    expect(info.promoFeed).toBe(true)
    expect(info.promos?.length).toBe(2)
  })

  it('falls back from CN /v3/config failure to /v2 personal models without promoFeed', async () => {
    const urls: string[] = []
    const client = new WorkBuddyUpstreamClient({
      catalogRetryBackoffMs: [],
      fetchImpl: (async (url: unknown) => {
        const href = String(url)
        urls.push(href)
        if (href.endsWith('/v3/config')) {
          return new Response(JSON.stringify({ code: 50301, msg: 'temporarily unavailable' }), { status: 503 })
        }
        if (href.endsWith('/v2/enterprises/personal/models')) {
          return jsonOk({ models: [rawModel('glm-5.3', 'x0.79', { tags: ['badge:限时折扣:#ff8800'] })], agents: [] })
        }
        // enterprise custom probe fails — must not block /v2 fallback
        return new Response('not found', { status: 404 })
      }) as unknown as typeof fetch,
    })

    const models = await client.fetchModels(cred())
    expect(urls[0]).toBe('https://copilot.tencent.com/v3/config')
    expect(urls[1]).toBe('https://copilot.tencent.com/v2/enterprises/personal/models')
    const glm = models.find(m => m.id === 'glm-5.3')!
    expect(glm.promoFeed).toBeUndefined()
    expect(glm.tags).toContain('badge:限时折扣:#ff8800')
    expect(modelBadgeLabelsAt(glm, Date.now())).toEqual(['限时折扣'])
  })

  it('attaches all six promo badge labels via /v3/config modelTiers / modelPromotions', () => {
    const labels = ['限时免费', '夜间免费', '夜间折扣', '限时折扣', '订阅优先', 'Pro Only']
    const data = {
      modelPromotions: labels.map((label, i) => ({
        id: `p-${i}`,
        modelIds: ['m1'],
        badge: { label },
        priority: 10 - i,
      })),
      modelTiers: [],
    }
    const base: WorkBuddyUpstreamModel[] = [{
      id: 'm1', name: 'M1', contextWindow: 128_000, maxTokens: 8192, creditMultiplier: 0.5,
    }]
    const attached = attachCatalogFeed(base, data, true)
    expect(modelBadgeLabelsAt(attached[0]!, Date.now()).sort()).toEqual([...labels].sort())
  })
})

describe('International 5.13.4 desktop catalog + CLI multiplier overlay', () => {
  it('overlays CLI creditMultiplier onto 5.13.4 desktop roster and keeps desktop-only models', async () => {
    const uas: string[] = []
    const client = new WorkBuddyUpstreamClient({
      catalogRetryBackoffMs: [],
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>
        const ua = headers['User-Agent'] ?? ''
        uas.push(ua)
        if (ua === GLOBAL_CATALOG_DESKTOP_UA_5134) {
          return jsonOk({
            models: [rawModel('glm-5.3', 'x0.99'), rawModel('desktop-only', 'x1.20')],
            agents: [],
          })
        }
        if (ua === GLOBAL_CATALOG_CLI_UA_5134) {
          return jsonOk({
            models: [rawModel('glm-5.3', 'x0.40')],
            agents: [],
          })
        }
        throw new Error(`unexpected UA ${ua}`)
      }) as unknown as typeof fetch,
    })

    const models = await client.fetchModels(cred('www.workbuddy.ai'))
    expect(uas).toEqual([GLOBAL_CATALOG_DESKTOP_UA_5134, GLOBAL_CATALOG_CLI_UA_5134])
    expect(models.find(m => m.id === 'glm-5.3')?.creditMultiplier).toBe(0.4)
    expect(models.find(m => m.id === 'desktop-only')?.creditMultiplier).toBe(1.2)
  })

  it('falls back to 5.13.4 CLI catalog identity when global desktop /v3/config fails', async () => {
    const uas: string[] = []
    const client = new WorkBuddyUpstreamClient({
      catalogRetryBackoffMs: [],
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const ua = ((init?.headers ?? {}) as Record<string, string>)['User-Agent'] ?? ''
        uas.push(ua)
        if (ua === GLOBAL_CATALOG_DESKTOP_UA_5134) {
          return new Response(JSON.stringify({ code: 40301, msg: 'desktop channel refused' }), { status: 403 })
        }
        return jsonOk({ models: [rawModel('glm-5.3', 'x0.35')], agents: [] })
      }) as unknown as typeof fetch,
    })

    const models = await client.fetchModels(cred('www.workbuddy.ai'))
    expect(uas).toEqual([GLOBAL_CATALOG_DESKTOP_UA_5134, GLOBAL_CATALOG_CLI_UA_5134])
    expect(models.map(m => m.id)).toEqual(['glm-5.3'])
  })

  it('tags the two sequential global /v3/config pulls with source=desktop and source=cli in verbose catalog_fetch', async () => {
    const home = mkdtempSync(join(tmpdir(), 'xdpool-global-source-'))
    try {
      vi.stubEnv('DSH_HOME', home)
      vi.stubEnv('DSH_XDPOOL_VERBOSE', '1')
      resetVerboseLogForTests()
      const client = new WorkBuddyUpstreamClient({
        catalogRetryBackoffMs: [],
        fetchImpl: (async (_url: unknown, init?: RequestInit) => {
          const ua = ((init?.headers ?? {}) as Record<string, string>)['User-Agent'] ?? ''
          if (ua === GLOBAL_CATALOG_DESKTOP_UA_5134) {
            return jsonOk({ models: [rawModel('glm-5.3', 'x0.99')], agents: [] })
          }
          if (ua === GLOBAL_CATALOG_CLI_UA_5134) {
            return jsonOk({ models: [rawModel('glm-5.3', 'x0.40')], agents: [] })
          }
          throw new Error('unexpected UA')
        }) as unknown as typeof fetch,
      })
      const models = await client.fetchModels(cred('www.workbuddy.ai'))
      expect(models.find(m => m.id === 'glm-5.3')?.creditMultiplier).toBe(0.4)
      const raw = readFileSync(verboseLogPath(), 'utf8')
      const entries = raw.split('\n').filter(l => l.includes('"event":"catalog_fetch"')).map(l => JSON.parse(l.slice(l.indexOf(' ') + 1)) as Record<string, unknown>)
      expect(entries).toHaveLength(2)
      expect(entries.map(e => e['path'])).toEqual(['/v3/config', '/v3/config'])
      expect(entries.map(e => e['source'])).toEqual(['desktop', 'cli'])
    } finally {
      resetVerboseLogForTests()
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('promo expiry, daily time-window boundaries and fake clock', () => {
  const nightPromoRaw = {
    id: 'night-1',
    modelIds: ['glm-5.3'],
    badge: { label: '夜间折扣', labelEn: 'Night', color: '#22aa66' },
    discount: { discountedCredits: '0.4x', displayMode: 'replace' },
    schedule: {
      timezone: 'Asia/Shanghai',
      validFrom: '2026-12-01T00:00:00Z',
      validUntil: '2027-01-31T23:59:59Z',
      daily: [{ start: '22:00', end: '08:00' }],
    },
    hover: { textZh: '夜间时段积分倍率 0.4 倍' },
    priority: 5,
  }

  it('filters out expired promos (validUntil <= now)', () => {
    const nowMs = Date.parse('2026-12-31T15:00:00Z')
    const expired = parseWorkBuddyPromos([{
      ...nightPromoRaw,
      id: 'expired',
      schedule: { ...nightPromoRaw.schedule, validUntil: '2026-12-31T14:59:59Z' },
    }])
    expect(expired).toHaveLength(1)
    expect(promoWithinAbsoluteWindow(expired[0]!, nowMs)).toBe(false)
    const model = { id: 'glm-5.3', promoFeed: true, promos: expired, multiplier: 0.8 }
    expect(activeBadgeViews(model, nowMs)).toEqual([])
    expect(modelBadgeLabelsAt(model, nowMs)).toEqual([])
    expect(enrichCatalogModelAt(model, nowMs).effectiveMultiplier).toBeUndefined()
  })

  it('tracks cross-midnight 22:00–08:00 boundaries on a fake clock (dashed off-hours vs active discount)', () => {
    vi.useFakeTimers()
    const model = {
      id: 'glm-5.3',
      name: 'GLM-5.3',
      multiplier: 0.8,
      promoFeed: true,
      promos: parseWorkBuddyPromos([nightPromoRaw]),
    }

    // 21:59:59 Asia/Shanghai — 1s before window: badge exists but active=false (dashed), base rate applies.
    vi.setSystemTime(Date.parse('2026-12-31T13:59:59Z'))
    const before = enrichCatalogModelAt(model)
    expect(before.promoBadges).toHaveLength(1)
    expect(before.promoBadges![0]!.active).toBe(false)
    expect(before.effectiveMultiplier).toBeUndefined()
    const offHover = promoBadgeHoverTitle(before.promoBadges![0]!, 0.8)
    expect(offHover).toContain('时段 22:00–08:00')
    expect(offHover).toContain('非优惠时段')
    expect(offHover).toContain('当前倍率 x0.80')
    expect(offHover).toContain('优惠倍率 x0.40')

    // 22:00:00 Asia/Shanghai — window opens: active=true, effectiveMultiplier=0.4.
    vi.setSystemTime(Date.parse('2026-12-31T14:00:00Z'))
    const opened = enrichCatalogModelAt(model)
    expect(opened.promoBadges![0]!.active).toBe(true)
    expect(opened.effectiveMultiplier).toBe(0.4)
    expect(opened.promoBadges![0]!.effectiveMultiplier).toBe(0.4)
    expect(opened.promoBadges![0]!.baseMultiplier).toBe(0.8)
    const nativeBadge = wbNativeBadgeFor(model)
    expect(nativeBadge?.text).toEqual({ en: 'Night', zh: '夜间折扣' })

    // 07:59:59 Asia/Shanghai next morning — still inside cross-midnight window.
    vi.setSystemTime(Date.parse('2026-12-31T23:59:59Z'))
    expect(enrichCatalogModelAt(model).effectiveMultiplier).toBe(0.4)

    // 08:00:00 Asia/Shanghai — window closed again (half-open interval [start, end)).
    vi.setSystemTime(Date.parse('2027-01-01T00:00:00Z'))
    const closed = enrichCatalogModelAt(model)
    expect(closed.promoBadges![0]!.active).toBe(false)
    expect(closed.effectiveMultiplier).toBeUndefined()

    // activeOnly promo off-hours is hidden entirely (not drawn dashed).
    const activeOnly = parseWorkBuddyPromos([{
      ...nightPromoRaw,
      badge: { ...nightPromoRaw.badge, display: 'activeOnly' },
    }])
    const aoModel = { id: 'glm-5.3', promoFeed: true, promos: activeOnly }
    expect(modelBadgeLabelsAt(aoModel, Date.parse('2026-12-31T13:00:00Z'))).toEqual([])
    expect(modelBadgeLabelsAt(aoModel, Date.parse('2026-12-31T15:00:00Z'))).toEqual(['夜间折扣'])
  })

  it('attaches tier promos through parseWorkBuddyPromos and attachPromos without losing promotion priority order', () => {
    const parsed = parseWorkBuddyPromos(
      [{ id: 'p', modelIds: ['m'], badge: { label: '限时折扣' }, priority: 2 }],
      [{ id: 't', modelIds: ['m'], badge: { label: '订阅优先' }, priority: 8 }],
    )
    const attached = attachPromos([{ id: 'm' }], parsed)
    expect(attached[0]!.promos?.map(p => p.badge.label)).toEqual(['订阅优先', '限时折扣'])
  })
})

describe('徽标: filter bar composition and native <Tag> metadata', () => {
  const nowMs = Date.parse('2026-12-31T15:00:00Z') // 23:00 Asia/Shanghai (night promo active)
  const models = [
    { id: 'm-free', name: 'Alpha Free', multiplier: 0, isFree: true, tags: ['badge:限时免费:#22aa66'] },
    {
      id: 'm-night', name: 'GLM Night', multiplier: 0.8, promoFeed: true,
      promos: parseWorkBuddyPromos([{
        id: 'n', modelIds: ['m-night'], badge: { label: '夜间折扣', color: '#123456' },
        discount: { discountedCredits: '0.4x', displayMode: 'replace' },
        schedule: { timezone: 'Asia/Shanghai', daily: [{ start: '22:00', end: '08:00' }] },
      }]),
    },
    { id: 'm-sub', name: 'Pro Max', multiplier: 1.2, tags: ['badge:Pro Only', 'badge:订阅优先'] },
    { id: 'm-plain', name: 'Plain Flash', multiplier: 0.5 },
  ]

  it('collects badge labels and composes badgeFilter with 全部 / 免费 / 仅所选 and search', () => {
    expect(collectPromoBadgeLabels(models, nowMs)).toEqual(['限时免费', '夜间折扣', 'Pro Only', '订阅优先'])

    const ids = (opts: Parameters<typeof filterModelAreaModels>[1]): string[] =>
      filterModelAreaModels(models, { nowMs, ...opts }).map(m => m.id)

    // Badge filter alone.
    expect(ids({ filter: 'all', enabledIds: new Set(), badgeFilter: '夜间折扣' })).toEqual(['m-night'])
    // Stacked with 仅所选 (enabledIds excludes m-sub so 订阅优先 matches nothing in 仅所选).
    expect(ids({ filter: 'on', enabledIds: new Set(['m-free', 'm-night']), badgeFilter: '订阅优先' })).toEqual([])
    expect(ids({ filter: 'on', enabledIds: new Set(['m-free', 'm-night']), badgeFilter: '限时免费' })).toEqual(['m-free'])
    // Stacked with search query (both terms and badge must match).
    expect(ids({ filter: 'all', enabledIds: new Set(), badgeFilter: '夜间折扣', query: 'glm' })).toEqual(['m-night'])
    expect(ids({ filter: 'all', enabledIds: new Set(), badgeFilter: '夜间折扣', query: 'plain' })).toEqual([])
    // 免费 tab only returns currently free models.
    expect(ids({ filter: 'free', enabledIds: new Set() })).toEqual(['m-free'])
    // Clearing badgeFilter restores all tab rows.
    expect(ids({ filter: 'all', enabledIds: new Set(), badgeFilter: null }).length).toBe(4)
  })

  it('enriches web-status model rows with promoBadges and effectiveMultiplier (status doc wire shape)', async () => {
    const { poolWebStatus } = await import('../src/web-status.ts')
    const { mkdtemp, mkdir } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { WorkBuddyAccountPool } = await import('../src/accounts.ts')
    const home = await mkdtemp(join(tmpdir(), 'xdpool-c2-status-'))
    vi.stubEnv('DSH_HOME', home)
    try {
      await mkdir(join(home, '.xdpool'), { recursive: true })
      const nightPromo = parseWorkBuddyPromos([{
        id: 'night-1',
        modelIds: ['glm-5.3'],
        badge: { label: '夜间折扣', labelEn: 'Night', color: '#22aa66' },
        discount: { discountedCredits: '0.4x', displayMode: 'replace' },
        schedule: {
          timezone: 'Asia/Shanghai',
          validFrom: '2026-12-01T00:00:00Z',
          validUntil: '2027-01-31T23:59:59Z',
          daily: [{ start: '00:00', end: '23:59' }],
        },
        hover: { textZh: '夜间时段积分倍率 0.4 倍' },
        priority: 5,
      }])[0]!
      const liveModels = attachPromos([{
        id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 128_000, maxTokens: 8192, creditMultiplier: 0.8, promoFeed: true,
      }], [nightPromo])
      const catalog = new WorkBuddyCatalog('cn')
      catalog.update(catalogFromUpstream(liveModels, 'cn'))
      const globalCatalog = new WorkBuddyCatalog('global')
      const pool = new WorkBuddyAccountPool({ authDirs: [], logger: { warn: () => undefined, info: () => undefined } })
      const doc = await poolWebStatus({
        pool,
        catalogs: { cn: catalog, global: globalCatalog },
        client: {} as never,
      }, 'cn', { force: true })
      expect(catalog.current().find(m => m.id === 'glm-5.3')?.promoFeed).toBe(true)
      const row = doc.models.find(m => m.id === 'glm-5.3')!
      expect(row.promoFeed).toBe(true)
      expect(row.promoBadges?.some(b => b.label === '夜间折扣' && b.active)).toBe(true)
      expect(row.effectiveMultiplier).toBe(0.4)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('createWorkBuddyAdapter listModels attaches native LlmModelBadge metadata and buildModels shows · x0.xx', async () => {
    const live = [{
      id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 128_000, maxTokens: 8192, creditMultiplier: 0.8,
      promoFeed: true,
      promos: parseWorkBuddyPromos([{
        id: 'always', modelIds: ['glm-5.3'], badge: { label: '限时折扣', color: '#aa3311' },
        discount: { discountedCredits: '0.25x', displayMode: 'replace' },
      }]),
    }, {
      id: 'plain', name: 'Plain', contextWindow: 128_000, maxTokens: 8192, creditMultiplier: 0.79,
    }]
    const catalog = new WorkBuddyCatalog('cn')
    catalog.update(catalogFromUpstream(live, 'cn'))
    const fakeShim = { baseUrl: () => 'http://127.0.0.1:9', token: () => 'loopback-test-secret' }
    const fakeCtx = { get: () => undefined }
    const w = createWorkBuddyAdapter({
      shim: fakeShim as never,
      catalog,
      ctx: fakeCtx as never,
      providerId: 'xdpool',
      hasAccounts: () => true,
    })

    const listed = await w.adapter.listModels('xdpool')
    const promoRow = listed.find(r => r.id === 'glm-5.3') as { badge?: { text: unknown; tone: string } } | undefined
    expect(promoRow?.badge?.text).toBe('限时折扣')
    expect(promoRow?.badge?.tone).toBeTruthy()
    const plainRow = listed.find(r => r.id === 'plain') as { badge?: unknown } | undefined
    expect(plainRow?.badge).toBeUndefined()

    const built = w.buildModels()
    expect(built.find(m => m.id === 'glm-5.3')?.name).toContain('· x0.25')
    expect(built.find(m => m.id === 'plain')?.name).toContain('· x0.79')
  })

  it('6h catalog auto-refresh timer and 60s promo clock timer both have cleanup and exist in source', () => {
    const indexSource = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
    expect(indexSource).toContain('catalogRefreshWatch')
    expect(indexSource).toContain('clearInterval(catalogRefreshWatch)')
    const modelAreaSource = readFileSync(new URL('../src/client/ModelArea.tsx', import.meta.url), 'utf8')
    expect(modelAreaSource).toContain('60_000')
    expect(modelAreaSource).toContain('clearInterval(timer)')
    expect(modelAreaSource).toContain('徽标:')
  })
})
