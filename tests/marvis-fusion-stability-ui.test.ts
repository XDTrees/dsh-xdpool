import { createServer } from 'node:http'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { installSafeFetch, safeFetch } from '../src/safe-fetch.ts'
import {
  effectiveMarvisUsage,
  markMarvisAccountCooldown,
  markMarvisQuotaExhausted,
  recordMarvisTurnUsage,
  recordMarvisWalletSnapshot,
  resetMarvisSchedulingStateForTest,
  resolveMarvisSoftCapTokens,
  selectOrderedMarvisAccounts,
} from '../src/marvis-host-adapter.ts'
import { readMarvisAccounts, saveMarvisAccount } from '../src/marvis-store.ts'
import {
  buildUnifiedAccounts,
  extractMagpieAuthUrl,
  normalizeMagpieFusionConfig,
} from '../src/magpie-fusion.ts'
import {
  POOL_MAGPIE_ACTION_PATH,
  POOL_MAGPIE_FUSION_ACTION_PATH,
  POOL_MAGPIE_FUSION_STATUS_PATH,
  POOL_MAGPIE_STATUS_PATH,
  POOL_MARVIS_REFRESH_PATH,
} from '../src/status-paths.ts'
import { UI_POLISH_CSS } from '../src/client/theme-css.ts'
import type { MarvisAccount } from '../src/marvis-protocol.ts'

function makeMarvisAccount(n: number): MarvisAccount {
  return {
    openid: `oid_${String(n)}`,
    accessToken: `at_${String(n)}`,
    refreshToken: `rt_${String(n)}`,
    loginType: n % 2 === 0 ? '2' : '1',
    guid: `guid_${String(n)}`,
    expiresAt: Date.now() + 3_600_000,
  }
}

describe('safeFetch Node 24 native transport', () => {
  it('installSafeFetch stays inert under Vitest unless explicitly forced', () => {
    expect(installSafeFetch()).toBe(false)
  })

  it('handles HTTP GET, gzip decompression, and redirects cleanly', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/redir') {
        res.writeHead(302, { location: '/gzip' })
        res.end()
        return
      }
      if (req.url === '/gzip') {
        const body = gzipSync(Buffer.from(JSON.stringify({ ok: true, source: 'safe-fetch' }), 'utf8'))
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
        res.end(body)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
    try {
      const addr = server.address()
      if (addr === null || typeof addr === 'string') throw new Error('unexpected address')
      const res = await safeFetch(`http://127.0.0.1:${String(addr.port)}/redir`)
      expect(res.ok).toBe(true)
      expect(res.redirected).toBe(true)
      expect(await res.json()).toEqual({ ok: true, source: 'safe-fetch' })
    } finally {
      await new Promise<void>(resolve => { server.close(() => { resolve() }) })
    }
  })
})

describe('Marvis store concurrency and configurable soft-cap scheduling', () => {
  const prevHome = process.env['DSH_HOME']
  let tempHome: string | undefined

  afterEach(async () => {
    resetMarvisSchedulingStateForTest()
    if (prevHome === undefined) delete process.env['DSH_HOME']
    else process.env['DSH_HOME'] = prevHome
    if (tempHome !== undefined) {
      await rm(tempHome, { recursive: true, force: true })
      tempHome = undefined
    }
  })

  it('preserves account card order and drops zero writes across 5 concurrent saveMarvisAccount calls', async () => {
    tempHome = await mkdtemp(join(tmpdir(), 'xdpool-marvis-store-'))
    process.env['DSH_HOME'] = tempHome

    const seed = Array.from({ length: 6 }, (_, i) => makeMarvisAccount(i + 1))
    for (const acc of seed) await saveMarvisAccount(acc)

    await Promise.all([2, 4, 5, 6].map(n => saveMarvisAccount({
      ...seed[n - 1]!,
      accessToken: `fresh_at_${String(n)}`,
      expiresAt: 9_999_990_000 + n,
    })))

    const after = await readMarvisAccounts()
    expect(after.map(a => a.openid)).toEqual(seed.map(a => a.openid))
    for (const n of [2, 4, 5, 6]) {
      expect(after[n - 1]?.accessToken).toBe(`fresh_at_${String(n)}`)
    }
    const leftovers = (await readdir(join(tempHome, '.xdpool'))).filter(f => f.endsWith('.tmp'))
    expect(leftovers).toEqual([])
  })

  it('defaults softCapTokens to 0 (ordered failover) and supports fill-cap then round-robin when configured', () => {
    expect(resolveMarvisSoftCapTokens(0)).toBe(0)
    expect(resolveMarvisSoftCapTokens(4_000_000)).toBe(4_000_000)

    const now = Date.now()
    const accounts = [makeMarvisAccount(1), makeMarvisAccount(2), makeMarvisAccount(3)]

    // Default (0): ordered failover
    expect(selectOrderedMarvisAccounts(accounts, 0, now).phase).toBe('ordered')
    expect(selectOrderedMarvisAccounts(accounts, 0, now).ordered.map(a => a.openid)).toEqual(['oid_1', 'oid_2', 'oid_3'])

    // Configured 4M soft cap: sticks to oid_1 until 4M
    recordMarvisWalletSnapshot('oid_1', { total: 10_000_000, used: 1_500_000, available: 8_500_000, frozen: 0, resetAt: now + 3_600_000 })
    recordMarvisWalletSnapshot('oid_2', { total: 10_000_000, used: 0, available: 10_000_000, frozen: 0, resetAt: now + 3_600_000 })
    recordMarvisWalletSnapshot('oid_3', { total: 10_000_000, used: 0, available: 10_000_000, frozen: 0, resetAt: now + 3_600_000 })

    const p1 = selectOrderedMarvisAccounts(accounts, 4_000_000, now)
    expect(p1.phase).toBe('fill-cap')
    expect(p1.ordered[0]?.openid).toBe('oid_1')

    // oid_1 crosses 4M -> switches to oid_2
    recordMarvisTurnUsage('oid_1', { input: 5_000_000, output: 0, cached: 0 }, now)
    expect(effectiveMarvisUsage('oid_1', now).used).toBe(4_000_000)
    const p2 = selectOrderedMarvisAccounts(accounts, 4_000_000, now)
    expect(p2.phase).toBe('fill-cap')
    expect(p2.ordered[0]?.openid).toBe('oid_2')

    // All three reach 4M -> round-robin across remaining quota
    recordMarvisWalletSnapshot('oid_2', { total: 10_000_000, used: 4_000_000, available: 6_000_000, frozen: 0, resetAt: now + 3_600_000 })
    recordMarvisWalletSnapshot('oid_3', { total: 10_000_000, used: 4_000_000, available: 6_000_000, frozen: 0, resetAt: now + 3_600_000 })
    const rr1 = selectOrderedMarvisAccounts(accounts, 4_000_000, now)
    const rr2 = selectOrderedMarvisAccounts(accounts, 4_000_000, now)
    expect(rr1.phase).toBe('round-robin')
    expect(rr2.phase).toBe('round-robin')
    expect(rr1.ordered[0]?.openid).not.toBe(rr2.ordered[0]?.openid)

    // Risk cooldown + quota exhaustion push accounts behind healthy ones
    markMarvisAccountCooldown('oid_1', 180_000, now)
    markMarvisQuotaExhausted('oid_2', now)
    const p3 = selectOrderedMarvisAccounts(accounts, 4_000_000, now)
    expect(p3.ordered[0]?.openid).toBe('oid_3')
    expect(POOL_MARVIS_REFRESH_PATH).toBe('/dsh-xdpool/marvis/refresh')
  })
})

describe('Magpie Fusion bridge isolation and helpers', () => {
  it('uses a dedicated route namespace separate from upstream magpieMode', () => {
    expect(POOL_MAGPIE_FUSION_STATUS_PATH).not.toBe(POOL_MAGPIE_STATUS_PATH)
    expect(POOL_MAGPIE_FUSION_ACTION_PATH).not.toBe(POOL_MAGPIE_ACTION_PATH)
    expect(POOL_MAGPIE_FUSION_STATUS_PATH.startsWith('/dsh-xdpool/magpie-fusion/')).toBe(true)
  })

  it('normalizes config, extracts OAuth URL + callback port, and deduplicates unified accounts', () => {
    const cfg = normalizeMagpieFusionConfig({ gatewayUrl: 'http://127.0.0.1:8787///', hiddenAccounts: ['a', 'a', ''] })
    expect(cfg.gatewayUrl).toBe('http://127.0.0.1:8787')
    expect(cfg.hiddenAccounts).toEqual(['a'])

    const parsed = extractMagpieAuthUrl('Open https://auth.example.com/oauth?code=1 callback http://127.0.0.1:54321/cb')
    expect(parsed.authUrl).toBe('https://auth.example.com/oauth?code=1')
    expect(parsed.callbackPort).toBe(54321)

    const merged = buildUnifiedAccounts(
      [{ id: 'xd-1', channel: 'workbuddy', label: 'Alice', enabled: true }],
      [{ id: 'mp-1', channel: 'magpie-workbuddy', label: 'alice', enabled: true }, { id: 'mp-2', channel: 'claude', label: 'Bob', enabled: true }],
      [],
    )
    expect(merged.stats.dedupedTotal).toBe(2)
    expect(merged.stats.overlapCount).toBe(1)
  })
})

describe('UI Polish v2, ChannelsPage Hooks safety, and TRAE zombie dedup', () => {
  it('UI_POLISH_CSS has balanced braces, zero literal middle dots, and strict scoping', () => {
    expect(UI_POLISH_CSS.includes('\u00b7')).toBe(false)
    let depth = 0
    for (const ch of UI_POLISH_CSS) {
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        expect(depth).toBeGreaterThanOrEqual(0)
      }
    }
    expect(depth).toBe(0)
    expect(UI_POLISH_CSS).toContain('@media (prefers-reduced-motion: reduce)')
    expect(UI_POLISH_CSS).toContain('.app .main::-webkit-scrollbar-thumb')
  })

  it('ChannelsPage invokes zero React hooks after any early JSX return', () => {
    const src = readFileSync(new URL('../src/client/ChannelsPage.tsx', import.meta.url), 'utf8')
    const fnStart = src.indexOf('export function ChannelsPage(')
    const fnEnd = src.indexOf('interface ChannelCardProps', fnStart)
    expect(fnStart).toBeGreaterThan(0)
    expect(fnEnd).toBeGreaterThan(fnStart)
    const body = src.slice(fnStart, fnEnd)
    const firstEarlyReturn = body.indexOf('  if (activeChannel !== undefined')
    expect(firstEarlyReturn).toBeGreaterThan(0)
    const afterEarlyReturn = body.slice(firstEarlyReturn)
    expect(afterEarlyReturn).not.toMatch(/\buse(State|Effect|Callback|Memo|Ref)\s*\(/u)
  })

  it('channel pack TS source (account-pool.ts) includes identity-based TRAE zombie dedup', () => {
    const poolTs = readFileSync(new URL('../vendor/channel-pack/src/account-pool.ts', import.meta.url), 'utf8')
    expect(poolTs).toContain('ownedIdentitiesByProvider')
  })})
