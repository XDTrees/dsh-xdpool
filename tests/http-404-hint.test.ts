import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  isRouteNotMounted,
  routeNotMountedHint,
  textHasRouteNotMounted,
  withRouteNotMountedHint,
  withRouteNotMountedHintFromText,
} from '../src/client/http-hint.ts'

/**
 * A missing route table is a "restart DSH" situation, not a transient HTTP
 * failure: `/dsh-xdpool/*` is registered by the Local lane at host boot, and a
 * page reload cannot mount it. Only 404 gets that sentence.
 */
const aggregate = readFileSync(new URL('../src/client/AggregatePage.tsx', import.meta.url), 'utf8')
const gateway = readFileSync(new URL('../src/client/GatewayPage.tsx', import.meta.url), 'utf8')
const routing = readFileSync(new URL('../src/client/RoutingPage.tsx', import.meta.url), 'utf8')
const channels = readFileSync(new URL('../src/client/ChannelsPage.tsx', import.meta.url), 'utf8')
const locales = readFileSync(new URL('../src/client/locales.ts', import.meta.url), 'utf8')
const css = readFileSync(new URL('../src/client/info-center-css.ts', import.meta.url), 'utf8')
const poolCard = readFileSync(new URL('../src/client/PoolCard.tsx', import.meta.url), 'utf8')
const poolSection = readFileSync(new URL('../src/client/ChannelPoolSection.tsx', import.meta.url), 'utf8')
const magpieCard = readFileSync(new URL('../src/client/MagpieAwareCard.tsx', import.meta.url), 'utf8')

const t = (key: string): string => {
  if (key === 'error.routeNotMounted') return 'RESTART_DSH_HINT'
  return key
}

describe('only 404 carries the restart hint', () => {
  it('recognizes exactly 404', () => {
    expect(isRouteNotMounted(404)).toBe(true)
    for (const status of [403, 405, 500, 503, undefined, null]) {
      expect(isRouteNotMounted(status), `HTTP ${String(status)}`).toBe(false)
    }
  })

  it('appends the hint for 404 and leaves every other line untouched', () => {
    expect(withRouteNotMountedHint('读取厂商列表失败（HTTP 404）', 404, t))
      .toBe('读取厂商列表失败（HTTP 404） RESTART_DSH_HINT')
    for (const status of [403, 405, 503, undefined]) {
      const line = `读取厂商列表失败（HTTP ${String(status ?? '')}）`
      expect(withRouteNotMountedHint(line, status, t), `HTTP ${String(status)}`).toBe(line)
    }
    expect(withRouteNotMountedHint('网络没有发出去', undefined, t)).not.toContain('RESTART_DSH_HINT')
  })

  it('the text fallback is still 404-only', () => {
    expect(textHasRouteNotMounted('保存失败：HTTP 404')).toBe(true)
    expect(textHasRouteNotMounted('HTTP 403 forbidden')).toBe(false)
    expect(textHasRouteNotMounted('network timeout')).toBe(false)
    expect(withRouteNotMountedHintFromText('保存失败：HTTP 404', t)).toContain('RESTART_DSH_HINT')
    expect(withRouteNotMountedHintFromText('读取失败（HTTP 503）', t)).not.toContain('RESTART_DSH_HINT')
  })

  it('has a bilingual sentence that names DSH', () => {
    expect(routeNotMountedHint(undefined)).toContain('重启 DSH')
    expect(locales).toContain("'error.routeNotMounted': '本地插件服务路由未挂载（HTTP 404）")
    expect(locales).toContain("'error.routeNotMounted': 'Local plugin route is not mounted (HTTP 404). Try restarting DSH")
  })
})

describe('page wiring', () => {
  it('AggregatePage shows the alert and an inline retry', () => {
    expect(aggregate).toContain('withRouteNotMountedHint')
    expect(aggregate).toContain('setErrorStatus(response.status)')
    expect(aggregate).toContain('errorStatus === 404')
    expect(aggregate).toContain('ic-http-alert')
    expect(aggregate).toContain("onClick={() => { void load() }}")
  })

  it('Gateway, Routing and Channels use the same 404 rule', () => {
    expect(gateway).toContain('routeNotMountedHint')
    expect(gateway).toContain('errorStatus === 404')
    expect(routing).toContain('withRouteNotMountedHint')
    expect(channels).toContain('withRouteNotMountedHint')
  })

  it('pool, section and Magpie call sites that lost the status use the text fallback', () => {
    expect(poolCard).toContain('withRouteNotMountedHintFromText')
    expect(poolSection).toContain('withRouteNotMountedHintFromText')
    expect(magpieCard).toContain('withRouteNotMountedHintFromText')
  })

  it('the alert is styled by theme variables and can wrap safely', () => {
    expect(css).toContain('.app .ic-http-alert')
    expect(css).toContain('.app .ic-http-alert[data-tone="danger"]')
    expect(css).toContain('color-mix(in oklab, var(--danger)')
    expect(css).toContain('overflow-wrap:anywhere')
    expect(css).toContain('white-space:nowrap')
  })
})
