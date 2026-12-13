import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-dom', () => ({ createPortal: (node: unknown) => node }))

import {
  QUOTA_INDICATOR_FIELD,
  formatExpiryShort,
  formatResetDuration,
  nearestCooldownUntil,
  normalizeProviderId,
  readQuotaIndicator,
  resolveQuotaTone,
  splitCreditPackages,
} from '../src/client/quota-indicator.ts'
import { apply, type WorkBuddyClientContext } from '../src/client/index.tsx'

const indexSrc = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
const poolCardSrc = readFileSync(new URL('../src/client/PoolCard.tsx', import.meta.url), 'utf8')
const settingsSrc = readFileSync(new URL('../src/client/BackupPanel.tsx', import.meta.url), 'utf8')
const dotSrc = readFileSync(new URL('../src/client/CreditDot.tsx', import.meta.url), 'utf8')
const dotCssSrc = readFileSync(new URL('../src/client/credit-dot-css.ts', import.meta.url), 'utf8')
const localesSrc = readFileSync(new URL('../src/client/locales.ts', import.meta.url), 'utf8')

describe('quotaIndicator setting reader', () => {
  it('defaults to true when scope or field is absent (fail-open)', () => {
    expect(readQuotaIndicator(undefined)).toBe(true)
    expect(readQuotaIndicator({ getSnapshot: () => ({}) })).toBe(true)
    expect(readQuotaIndicator({ getSnapshot: () => ({ value: {} }) })).toBe(true)
    expect(readQuotaIndicator({ getSnapshot: () => ({ value: { [QUOTA_INDICATOR_FIELD]: true } }) })).toBe(true)
    expect(readQuotaIndicator({ getSnapshot: () => { throw new Error('locked') } })).toBe(true)
  })

  it('returns false only when explicitly disabled', () => {
    expect(readQuotaIndicator({ getSnapshot: () => ({ value: { [QUOTA_INDICATOR_FIELD]: false } }) })).toBe(false)
  })
})

describe('resolveQuotaTone visual states', () => {
  it('distinguishes error, loading, nodata, unmetered, empty, low, and ok', () => {
    expect(resolveQuotaTone({
      failed: true, hasSnapshot: false, metered: false, hasChannel: false,
      total: undefined, unit: '', baseline: 0, spent: undefined,
    })).toBe('error')

    expect(resolveQuotaTone({
      failed: false, hasSnapshot: false, metered: false, hasChannel: false,
      total: undefined, unit: '', baseline: 0, spent: undefined,
    })).toBe('loading')

    // Missing channel or unread balance must be nodata, never fake 0% / empty.
    expect(resolveQuotaTone({
      failed: false, hasSnapshot: true, metered: true, hasChannel: false,
      total: undefined, unit: '积分', baseline: 0, spent: undefined,
    })).toBe('nodata')

    expect(resolveQuotaTone({
      failed: false, hasSnapshot: true, metered: true, hasChannel: true,
      total: undefined, unit: '积分', baseline: 0, spent: undefined,
    })).toBe('nodata')

    expect(resolveQuotaTone({
      failed: false, hasSnapshot: true, metered: false, hasChannel: true,
      total: undefined, unit: '', baseline: 0, spent: undefined,
    })).toBe('unmetered')

    expect(resolveQuotaTone({
      failed: false, hasSnapshot: true, metered: true, hasChannel: true,
      total: 0, unit: '积分', baseline: 100, spent: 100,
    })).toBe('empty')

    // Low by remaining ratio <= 15%
    expect(resolveQuotaTone({
      failed: false, hasSnapshot: true, metered: true, hasChannel: true,
      total: 120, unit: '积分', baseline: 1000, spent: 880,
    })).toBe('low')

    // Low by absolute points <= 100
    expect(resolveQuotaTone({
      failed: false, hasSnapshot: true, metered: true, hasChannel: true,
      total: 80, unit: '积分', baseline: 80, spent: 0,
    })).toBe('low')

    // Low by percentage <= 15%
    expect(resolveQuotaTone({
      failed: false, hasSnapshot: true, metered: true, hasChannel: true,
      total: 12, unit: '%', baseline: 100, spent: 88,
    })).toBe('low')

    // Healthy
    expect(resolveQuotaTone({
      failed: false, hasSnapshot: true, metered: true, hasChannel: true,
      total: 14089, unit: '积分', baseline: 14500, spent: 411,
    })).toBe('ok')
  })
})

describe('reset time helpers', () => {
  it('formats durations cleanly in zh and en', () => {
    expect(formatResetDuration(20_000, 'zh')).toBe('不到 1 分钟')
    expect(formatResetDuration(20_000, 'en')).toBe('<1m')
    expect(formatResetDuration(12 * 60_000, 'zh')).toBe('12 分钟')
    expect(formatResetDuration(90 * 60_000, 'zh')).toBe('1 小时 30 分')
    expect(formatResetDuration(120 * 60_000, 'en')).toBe('2h')
  })

  it('picks the earliest future cooldown expiry from status.accounts', () => {
    const now = Date.parse('2026-12-06T00:00:00.000Z')
    const past = now - 60_000
    const later = now + 30 * 60_000
    const sooner = now + 10 * 60_000
    expect(nearestCooldownUntil({
      accounts: [
        { id: 'a1', modelCooldowns: [{ modelId: 'm1', until: new Date(past).toISOString() }, { modelId: 'm2', until: new Date(later).toISOString() }] },
        { id: 'a2', modelCooldowns: [{ modelId: 'm3', until: sooner }] },
      ],
    }, now)).toBe(sooner)
    expect(nearestCooldownUntil({ accounts: [] }, now)).toBeUndefined()
  })
})

describe('runtime slot mounting and persistence behaviour', () => {
  function createHarness(initialValue: Record<string, unknown>) {
    let currentValue = { ...initialValue }
    const listeners = new Set<() => void>()
    const registered: { id: string; slot: string; disposed: boolean }[] = []

    const scope = {
      getSnapshot: () => ({ value: currentValue }),
      subscribe: (fn: () => void) => {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      },
      set: async (field: string, val: unknown) => {
        currentValue = { ...currentValue, [field]: val }
        for (const fn of listeners) fn()
        return true
      },
    }

    const ctx = {
      effect: (fn: () => void) => { fn() },
      locale: {
        register: () => () => {},
        bind: () => (key: string) => key,
      },
      slots: {
        inject: (_key: string, cb: () => unknown) => {
          const cleanup = cb()
          return typeof cleanup === 'function' ? (cleanup as () => void) : () => {}
        },
        register: (options: Record<string, unknown>) => {
          const entry = {
            id: String(options['id'] ?? ''),
            slot: String(options['name'] ?? ''),
            disposed: false,
          }
          registered.push(entry)
          return () => { entry.disposed = true }
        },
      },
      get: (serviceName: string) => {
        if (serviceName === 'configForms') {
          return {
            describe: () => ({ getSnapshot: () => ({ view: { namespaces: [{ ns: 'llm-xdpool' }] } }) }),
            get: () => scope,
          }
        }
        return undefined
      },
    } as unknown as WorkBuddyClientContext

    return { ctx, scope, registered }
  }

  it('splits expiring and permanent credits for both WorkBuddy and pack packages', () => {
    const now = Date.parse('2026-12-06T00:00:00.000Z')
    const in5d = now + 5 * 86_400_000
    const in25d = now + 25 * 86_400_000

    // WorkBuddy shape (remain + expiresAtMs)
    const wb = splitCreditPackages({
      total: 4378,
      packages: [
        { remain: 500, expiresAtMs: in25d },
        { remain: 3878 },
      ],
      now,
    })
    expect(wb.expiring).toBe(500)
    expect(wb.permanent).toBe(3878)
    expect(wb.nearestExpiryMs).toBe(in25d)

    // Login-channel pack shape (amount + expiresAt)
    const pack = splitCreditPackages({
      total: 1200,
      packages: [
        { amount: 200, expiresAt: in5d },
        { amount: 1000 },
      ],
      now,
    })
    expect(pack.expiring).toBe(200)
    expect(pack.permanent).toBe(1000)
    expect(pack.nearestExpiryMs).toBe(in5d)
    expect(formatExpiryShort(in5d, now)).toContain('5 天后')
  })

  it('normalizes host provider ids to channel lane ids', () => {
    expect(normalizeProviderId('xdpool')).toBe('buddy')
    expect(normalizeProviderId('xdpool-global')).toBe('workbuddy')
    expect(normalizeProviderId('xdpool-free')).toBe('free')
    expect(normalizeProviderId('xdpool-doubao')).toBe('doubao')
    expect(normalizeProviderId('channel-pack:trae')).toBe('trae')
    expect(normalizeProviderId('dsh-today')).toBe('dsh-today')
  })

  it('mounts by default, disposes immediately on toggle off, and remounts on toggle on', async () => {
    const { ctx, scope, registered } = createHarness({})
    apply(ctx)

    const dotEntries = () => registered.filter(item => item.id === 'xdpool-credit-dot')
    expect(dotEntries()).toHaveLength(1)
    expect(dotEntries()[0]?.slot).toBe('conversation.composer.dock')
    expect(dotEntries()[0]?.disposed).toBe(false)

    // Turn off at runtime: must dispose immediately (stops polling/observers)
    await scope.set(QUOTA_INDICATOR_FIELD, false)
    expect(dotEntries()).toHaveLength(1)
    expect(dotEntries()[0]?.disposed).toBe(true)

    // Turn back on at runtime: restores indicator immediately
    await scope.set(QUOTA_INDICATOR_FIELD, true)
    expect(dotEntries()).toHaveLength(2)
    expect(dotEntries()[1]?.disposed).toBe(false)
  })

  it('stays unmounted after restart when persisted as false', () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { ctx, registered } = createHarness({ [QUOTA_INDICATOR_FIELD]: false })
    apply(ctx)
    warn.mockRestore()

    const dotEntries = registered.filter(item => item.id === 'xdpool-credit-dot')
    expect(dotEntries).toHaveLength(0)
  })
})

describe('schema, UI switch, locales, and styling guardrails', () => {
  it('declares quotaIndicator in host Config with default true', () => {
    expect(indexSrc).toContain('quotaIndicator: asVolatile(z.boolean().default(true)')
  })

  it('moves the switch into Settings and feeds it from PoolCard', () => {
    expect(poolCardSrc).toContain('QUOTA_INDICATOR_FIELD')
    expect(poolCardSrc).toContain('quotaIndicator={quotaIndicator}')
    expect(settingsSrc).toContain('xdpool-quota-indicator-toggle')
    expect(settingsSrc).toContain("'row.quotaIndicatorTitle'")
    expect(settingsSrc).toContain('aria-checked={quotaIndicator}')
  })

  it('provides paired en and zh copy for all new setting and status keys', () => {
    const keys = [
      'row.quotaIndicatorTitle',
      'row.quotaIndicatorOn',
      'row.quotaIndicatorOff',
      'dot.statusOk',
      'dot.statusLow',
      'dot.statusEmpty',
      'dot.statusError',
      'dot.statusNoData',
      'dot.statusLoading',
      'dot.statusUnmetered',
      'dot.usedRatio',
      'dot.resetAt',
      'dot.resetDaily',
      'dot.resetCooldown',
    ]
    for (const key of keys) {
      const escaped = key.replace('.', '\\.')
      expect(localesSrc.match(new RegExp(`'${escaped}':`, 'g'))?.length, `${key} en+zh`).toBe(2)
    }
  })

  it('uses non-colour geometric marks and introduces zero infinite animations', () => {
    const cssRulesOnly = dotCssSrc.replace(/\/\*[\s\S]*?\*\//gu, '')
    expect(dotSrc).toContain('QuotaToneMark')
    expect(dotSrc).toContain('dsm-xdpool-dot-badge')
    expect(dotSrc).toContain('data-tone={tone}')
    expect(cssRulesOnly).not.toMatch(/infinite/iu)
    expect(cssRulesOnly).toContain('.dsm-xdpool-dotpanel .dsm-xdpool-dotroute')
  })
})
