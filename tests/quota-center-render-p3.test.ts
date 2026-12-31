/**
 * P3 real component mounting & rendered-HTML tests (no react-dom dependency).
 *
 * Package C intentionally does NOT declare `react-dom` (the DSH host supplies it at
 * runtime — see docs/TECH-STACK.md). Following `tools/probe-card-render.mjs`, this
 * harness drives React's own hook dispatcher against real component functions
 * (`QuotaCenter`), runs mount effects (including
 * `useSyncExternalStore` subscriptions), walks function/fragment/memo components,
 * serializes host elements into HTML strings, and supports unmount cleanup checks.
 */
import { createElement, type ReactElement } from 'react'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('react-dom', () => ({ createPortal: (node: unknown) => node }))

import { readFileSync } from 'node:fs'
import {
  QuotaCenter,
  dedupeMetricTags,
  formatMetricAmount,
  metricBarPercent,
  summarizeUnitMetrics,
} from '../src/client/QuotaCenter.tsx'
import {
  BridgeSnapshotStore,
  GOLDEN_FIXTURE_OPTIONS,
  resetSharedBridgeSnapshotStoreForTests,
} from '../src/client/bridge-snapshot-store.ts'
import { useQuotaCenter, projectSnapshotToLegacyQuotas } from '../src/client/useQuotaCenter.ts'
import { MagpieAwareCreditDot } from '../src/client/MagpieAwareCreditDot.tsx'
import { buildChannelHierarchy } from '../src/client/quota-aggregate.ts'
import { switchRunMode } from '../src/client/mode-switch.ts'
import {
  POOL_MODE_PATH,
  POOL_MAGPIE_PROVIDERS_PATH,
  POOL_MAGPIE_GROUPS_PATH,
  POOL_MAGPIE_CATALOG_PATH,
  POOL_MAGPIE_PROVIDER_MODELS_PATH,
  POOL_MAGPIE_ACTION_PATH,
  POOL_MAGPIE_MIGRATION_PLAN_PATH,
} from '../src/status-paths.ts'
import type { BridgeQuotaSnapshot, MetricVM } from '../src/shared/quota-contract/index.ts'

type AnyRecord = Record<string, any>
interface HostElementRecord {
  tag: string
  props: AnyRecord
  html: string
}
interface RenderPassResult {
  html: string
  hosts: HostElementRecord[]
}

interface HookInstance {
  slots: AnyRecord[]
  cursor: number
  pendingEffects: Array<{ idx: number; run: () => void | (() => void) }>
  effectCleanups: Map<number, () => void>
}

interface ReactInternalsLike {
  ReactCurrentDispatcher: { current: AnyRecord | null }
}

const reactInternals = (React as unknown as {
  __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED: ReactInternalsLike
}).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function escapeAttr(value: string): string {
  return escapeHtml(value).replaceAll('"', '&quot;')
}

function kebab(name: string): string {
  if (name.startsWith('--')) return name
  return name.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)
}

function styleToCss(style: AnyRecord): string {
  return Object.entries(style)
    .filter(([, v]) => v !== null && v !== undefined && v !== false)
    .map(([k, v]) => `${kebab(k)}:${typeof v === 'number' && v !== 0 && k !== 'opacity' && k !== 'zIndex' && k !== 'flex' && k !== 'fontWeight' && k !== 'lineHeight' ? `${v}px` : String(v)}`)
    .join(';')
}

function propsToAttrs(props: AnyRecord): string {
  let out = ''
  for (const [key, value] of Object.entries(props)) {
    if (key === 'children' || key === 'key' || key === 'ref' || key.startsWith('on')) continue
    if (value === undefined || value === null || value === false) continue
    if (key === 'style' && typeof value === 'object') {
      const css = styleToCss(value as AnyRecord)
      if (css) out += ` style="${escapeAttr(css)}"`
      continue
    }
    if (key === 'className') {
      out += ` class="${escapeAttr(String(value))}"`
      continue
    }
    if (key === 'htmlFor') {
      out += ` for="${escapeAttr(String(value))}"`
      continue
    }
    const attr = key === 'value' || key === 'checked' || value === true ? key : key
    out += value === true ? ` ${attr}=""` : ` ${attr}="${escapeAttr(String(value))}"`
  }
  return out
}

/** Create a persistent mounted renderer whose hook state and subscriptions survive re-renders. */
function createMountedRenderer() {
  const instances = new Map<string, HookInstance>()
  let dirty = false

  const getInstance = (key: string): HookInstance => {
    let inst = instances.get(key)
    if (!inst) {
      inst = { slots: [], cursor: 0, pendingEffects: [], effectCleanups: new Map() }
      instances.set(key, inst)
    }
    return inst
  }

  function callComponent(fn: (props: AnyRecord) => unknown, props: AnyRecord, path: string): unknown {
    const inst = getInstance(path)
    inst.cursor = 0
    inst.pendingEffects = []
    const prev = reactInternals.ReactCurrentDispatcher.current
    const memoHook = (factory: () => unknown, deps?: readonly unknown[]): unknown => {
      const idx = inst.cursor++
      const prevSlot = inst.slots[idx] as { deps?: readonly unknown[]; value: unknown } | undefined
      const same = prevSlot !== undefined
        && deps !== undefined
        && prevSlot.deps !== undefined
        && deps.length === prevSlot.deps.length
        && deps.every((d, i) => Object.is(d, prevSlot.deps![i]))
      if (same) return prevSlot.value
      const value = factory()
      inst.slots[idx] = { deps, value }
      return value
    }
    const effectHook = (effect: () => void | (() => void), deps?: readonly unknown[]): void => {
      const idx = inst.cursor++
      const prevSlot = inst.slots[idx] as { deps?: readonly unknown[] } | undefined
      const same = prevSlot !== undefined
        && deps !== undefined
        && prevSlot.deps !== undefined
        && deps.length === prevSlot.deps.length
        && deps.every((d, i) => Object.is(d, prevSlot.deps![i]))
      inst.slots[idx] = { deps }
      if (!same) inst.pendingEffects.push({ idx, run: effect })
    }
    reactInternals.ReactCurrentDispatcher.current = {
      useState(init: unknown) {
        const idx = inst.cursor++
        if (idx >= inst.slots.length) inst.slots[idx] = { v: typeof init === 'function' ? (init as () => unknown)() : init }
        const slot = inst.slots[idx] as { v: unknown }
        return [slot.v, (next: unknown) => {
          const resolved = typeof next === 'function' ? (next as (p: unknown) => unknown)(slot.v) : next
          if (!Object.is(resolved, slot.v)) { slot.v = resolved; dirty = true }
        }]
      },
      useReducer(reducer: (s: unknown, a: unknown) => unknown, initArg: unknown, init?: (a: unknown) => unknown) {
        const idx = inst.cursor++
        if (idx >= inst.slots.length) inst.slots[idx] = { v: init ? init(initArg) : initArg }
        const slot = inst.slots[idx] as { v: unknown }
        return [slot.v, (action: unknown) => { slot.v = reducer(slot.v, action); dirty = true }]
      },
      useRef(initial: unknown) {
        const idx = inst.cursor++
        if (idx >= inst.slots.length) inst.slots[idx] = { current: initial }
        return inst.slots[idx]
      },
      useMemo: memoHook,
      useCallback: (fn: unknown, deps?: readonly unknown[]) => memoHook(() => fn, deps),
      useEffect: effectHook,
      useLayoutEffect: effectHook,
      useInsertionEffect: effectHook,
      useSyncExternalStore(subscribe: (cb: () => void) => () => void, getSnapshot: () => unknown, _getServerSnapshot?: () => unknown) {
        effectHook(() => subscribe(() => { dirty = true }), [subscribe])
        return getSnapshot()
      },
      useId() {
        const idx = inst.cursor++
        return `qc-test-${path.replace(/[^a-zA-Z0-9]/g, '_')}-${idx}`
      },
      useContext() { inst.cursor++; return undefined },
      useDebugValue() {},
      useDeferredValue(value: unknown) { inst.cursor++; return value },
      useTransition() { inst.cursor++; return [false, (fn: () => void) => fn()] },
      useMemoCache(size: number) { inst.cursor++; return Array.from({ length: size }) },
    }
    // Note: useSyncExternalStore above must reserve exactly 1 hook slot in a consistent way.
    try {
      return fn(props)
    } finally {
      reactInternals.ReactCurrentDispatcher.current = prev
    }
  }

  function renderToHtml(node: unknown, path: string, hosts: HostElementRecord[]): string {
    if (node === null || node === undefined || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return escapeHtml(String(node))
    if (Array.isArray(node)) return node.map((child, i) => renderToHtml(child, `${path}.${i}`, hosts)).join('')
    if (typeof node !== 'object') return ''
    const element = node as { type?: unknown; props?: AnyRecord }
    if (!element.props) return ''
    const type = element.type
    const props = element.props
    if (type === Symbol.for('react.fragment')) {
      return renderToHtml(props.children, `${path}.frag`, hosts)
    }
    if (typeof type === 'function') {
      const childPath = `${path}>${type.name || 'Component'}`
      const out = callComponent(type as (p: AnyRecord) => unknown, props, childPath)
      return renderToHtml(out, `${childPath}/out`, hosts)
    }
    if (typeof type === 'object' && type !== null) {
      const tObj = type as AnyRecord
      if (tObj.$$typeof === Symbol.for('react.memo') && typeof tObj.type === 'function') {
        return renderToHtml(createElement(tObj.type as never, props), `${path}.memo`, hosts)
      }
      if (tObj.$$typeof === Symbol.for('react.forward_ref') && typeof tObj.render === 'function') {
        const out = callComponent(tObj.render as (p: AnyRecord) => unknown, props, `${path}>ForwardRef`)
        return renderToHtml(out, `${path}.fr/out`, hosts)
      }
    }
    if (typeof type !== 'string') return ''
    const childHtml = renderToHtml(props.children, `${path}.${type}`, hosts)
    const html = VOID_TAGS.has(type)
      ? `<${type}${propsToAttrs(props)}>`
      : `<${type}${propsToAttrs(props)}>${childHtml}</${type}>`
    hosts.push({ tag: type, props, html })
    return html
  }

  function runPendingEffects(): void {
    for (const inst of instances.values()) {
      const pending = inst.pendingEffects.splice(0)
      for (const item of pending) {
        const prevCleanup = inst.effectCleanups.get(item.idx)
        if (prevCleanup) prevCleanup()
        const cleanup = item.run()
        if (typeof cleanup === 'function') inst.effectCleanups.set(item.idx, cleanup)
        else inst.effectCleanups.delete(item.idx)
      }
    }
  }

  return {
    /** Synchronously render once without flushing passive effects (like renderToStaticMarkup). */
    renderStatic(element: ReactElement): RenderPassResult {
      const hosts: HostElementRecord[] = []
      const html = renderToHtml(element, 'root', hosts)
      return { html, hosts }
    },
    /** Mount with effects (subscriptions) and settle store-driven updates until stable. */
    async mount(element: ReactElement, settleMs = 30): Promise<RenderPassResult> {
      const MAX_DIRTY_ROUNDS = 10
      let result = this.renderStatic(element)
      runPendingEffects()
      const deadline = Date.now() + 1500
      let dirtyRounds = 0
      for (;;) {
        dirty = false
        result = this.renderStatic(element)
        runPendingEffects()
        if (dirty) {
          dirtyRounds += 1
          expect(
            dirtyRounds,
            `dirty re-render exceeded ${MAX_DIRTY_ROUNDS} consecutive rounds in mount() (suspected infinite re-render loop)`,
          ).toBeLessThanOrEqual(MAX_DIRTY_ROUNDS)
          await Promise.resolve()
          continue
        }
        dirtyRounds = 0
        if (Date.now() >= deadline) break
        await new Promise((resolve) => setTimeout(resolve, 15))
        if (!dirty) break
      }
      void settleMs
      return result
    },
    async update(element: ReactElement): Promise<RenderPassResult> {
      const MAX_DIRTY_ROUNDS = 10
      dirty = false
      let result = this.renderStatic(element)
      runPendingEffects()
      let dirtyRounds = 0
      while (dirty) {
        dirtyRounds += 1
        expect(
          dirtyRounds,
          `dirty re-render exceeded ${MAX_DIRTY_ROUNDS} consecutive rounds in update() (suspected infinite re-render loop)`,
        ).toBeLessThanOrEqual(MAX_DIRTY_ROUNDS)
        dirty = false
        await Promise.resolve()
        result = this.renderStatic(element)
        runPendingEffects()
      }
      return result
    },
    unmount(): void {
      for (const inst of instances.values()) {
        for (const cleanup of inst.effectCleanups.values()) cleanup()
        inst.effectCleanups.clear()
      }
      instances.clear()
    },
  }
}

function findHost(result: RenderPassResult, testId: string): HostElementRecord[] {
  return result.hosts.filter((h) => h.props['data-testid'] === testId)
}

function findOneHost(result: RenderPassResult, testId: string): HostElementRecord {
  const matches = findHost(result, testId)
  expect(matches.length, `expected at least one element with data-testid="${testId}"`).toBeGreaterThan(0)
  return matches[0]!
}

const disposers: Array<() => void> = []
afterEach(() => {
  while (disposers.length > 0) disposers.pop()!()
})

function makeStoreWithFetch(handler: (url: string, init: RequestInit | undefined) => { status: number; body: unknown; headers?: Record<string, string> }) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = []
  const fakeFetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const headers: Record<string, string> = {}
    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers as AnyRecord)) headers[k.toLowerCase()] = String(v)
    }
    calls.push({ url, method, headers })
    const res = handler(url, init)
    return new Response(JSON.stringify(res.body), {
      status: res.status,
      headers: { 'content-type': 'application/json', ...(res.headers ?? {}) },
    })
  }) as typeof fetch
  const store = new BridgeSnapshotStore({ fetchImpl: fakeFetch, autoLoadOnFirstSubscriber: false })
  disposers.push(() => store.dispose())
  return { store, calls }
}

const healthySnapshot = GOLDEN_FIXTURE_OPTIONS.find((o) => o.key === '01')!.raw as BridgeQuotaSnapshot

function bridgeStatusBody(paired = true) {
  return {
    ok: true,
    mode: 'magpie',
    controlUrl: 'http://127.0.0.1:3477',
    manageUrl: 'http://127.0.0.1:3477',
    paired,
    bridgeOnline: true,
    warning: 'Magpie Bridge 仅允许本机回环连接（127.0.0.1 / ::1）。额度查看、配对与模型 lane 切换相互独立；签到为 WorkBuddy 全局操作。',
    magpieMode: { mode: 'magpie', paired, handshakeState: paired ? 'paired' : 'unpaired' },
    pending: null,
  }
}

const allFixtures = Object.fromEntries(GOLDEN_FIXTURE_OPTIONS.map((o) => [o.key, o.raw as BridgeQuotaSnapshot])) as Record<string, BridgeQuotaSnapshot>

function makeCenterApp(
  store: BridgeSnapshotStore,
  variant: 'fullscreen' | 'popover' = 'fullscreen',
  extraProps: Record<string, unknown> = {},
) {
  return createElement(function Harness() {
    const center = useQuotaCenter({ store })
    return createElement(QuotaCenter, {
      variant,
      center,
      privacyRevealed: false,
      bridgeUrl: 'http://127.0.0.1:3477',
      onTogglePrivacy: () => {},
      onClose: () => {},
      ...extraProps,
    })
  })
}

function clickTestId(result: RenderPassResult, testId: string): Promise<void> {
  const host = findOneHost(result, testId)
  expect(typeof host.props.onClick).toBe('function')
  host.props.onClick({ preventDefault() {}, stopPropagation() {}, currentTarget: {}, target: {} })
  return new Promise((resolve) => setTimeout(resolve, 15))
}

function clickActionById(result: RenderPassResult, actionId: string): Promise<void> {
  const btn = result.hosts.find((h) => h.props['data-testid'] === 'qc-action-btn' && h.props['data-action-id'] === actionId)
  expect(btn, `action button ${actionId} should exist`).toBeDefined()
  expect(btn!.props.disabled).not.toBe(true)
  btn!.props.onClick({ preventDefault() {}, stopPropagation() {}, currentTarget: {}, target: {} })
  return new Promise((resolve) => setTimeout(resolve, 15))
}

describe('QuotaCenter 合并版真实组件挂载与 HTML 渲染（保留原布局，无 BridgeQuotaPanel 平行面板）', () => {
  it('fullscreen 直接渲染原 QuotaCenter 布局（hero / seg / unit-bar / qc-exp-row / usage 齐全），不挂载平行面板壳，设置折区默认收起且无第二套常驻工具栏', async () => {
    const calls: Array<{ url: string; method: string }> = []
    const store2 = new BridgeSnapshotStore({
      fetchImpl: (async (input: unknown, init?: RequestInit) => {
        const url = String(input)
        calls.push({ url, method: init?.method ?? 'GET' })
        const res = url.startsWith('/dsh-xdpool/magpie/status')
          ? bridgeStatusBody(true)
          : { ok: true, snapshot: healthySnapshot, etag: 'W/"h1"' }
        return new Response(JSON.stringify(res), { status: 200, headers: { 'content-type': 'application/json' } })
      }) as typeof fetch,
      autoLoadOnFirstSubscriber: true,
    })
    disposers.push(() => store2.dispose())

    const qcSrc = readFileSync(new URL('../src/client/QuotaCenter.tsx', import.meta.url), 'utf8')
    expect(qcSrc).not.toContain('BridgeQuotaPanel')
    expect(qcSrc).not.toContain('setInterval(')

    const app = makeCenterApp(store2, 'fullscreen')
    const renderer = createMountedRenderer()
    try {
      let result = await renderer.mount(app)
      expect(result.html).toContain('class="qc-root qc-fullscreen"')
      expect(result.html).toContain('data-testid="qc-fullscreen"')
      expect(result.html).toContain('data-testid="qc-hero-channel"')
      expect(result.html).toContain('临期优先')
      expect(result.html).toContain('渠道明细')
      expect(result.html).toContain('data-testid="qc-unit-bar"')
      expect(result.html).toContain('data-testid="qc-expiry-list"')
      expect(result.hosts.some((h) => h.props.className === 'qc-exp-row')).toBe(true)
      expect(result.html).toContain('data-testid="qc-usage-center"')
      expect(result.html).toContain('Magpie 用量统计')
      // NO parallel BridgeQuotaPanel shell or its stacked top toolbars:
      expect(result.html).not.toContain('data-testid="bridge-quota-panel"')
      expect(result.html).not.toContain('data-testid="bridge-snapshot-area"')
      // Folded tools are NOT rendered on the main screen when settings fold is closed:
      expect(findHost(result, 'bridge-export-diag-btn')).toHaveLength(0)
      expect(findHost(result, 'bridge-reset-handshake-btn')).toHaveLength(0)
      expect(findHost(result, 'bridge-fixture-select')).toHaveLength(0)
      expect(findHost(result, 'bridge-fixture-file')).toHaveLength(0)
      expect(findHost(result, 'bridge-loopback-warning')).toHaveLength(0)
      // Settings toggle is outside dimmed area and opens a single fold containing all tools:
      expect(findOneHost(result, 'qc-bridge-settings-toggle').props['aria-expanded']).toBe(false)
      await clickTestId(result, 'qc-bridge-settings-toggle')
      result = await renderer.update(app)
      expect(findOneHost(result, 'qc-bridge-settings-toggle').props['aria-expanded']).toBe(true)
      expect(findHost(result, 'bridge-export-diag-btn')).toHaveLength(1)
      expect(findHost(result, 'bridge-reset-handshake-btn')).toHaveLength(1)
      expect(findHost(result, 'bridge-fixture-select')).toHaveLength(1)
      expect(findHost(result, 'bridge-fixture-file')).toHaveLength(1)
      expect(findHost(result, 'bridge-loopback-warning')).toHaveLength(1)
      const settingsHost = findOneHost(result, 'qc-bridge-settings')
      for (const id of ['bridge-export-diag-btn', 'bridge-reset-handshake-btn', 'bridge-fixture-select', 'bridge-loopback-warning']) {
        expect(settingsHost.html).toContain(`data-testid="${id}"`)
      }
      expect(settingsHost.html).toContain('仅限本地回环')
      // Mount subscribed -> status + snapshot fetched at most once each (no 30s/15s parallel timers):
      expect(calls.filter((c) => c.url.startsWith('/dsh-xdpool/magpie/status')).length).toBe(1)
      expect(calls.filter((c) => c.url.startsWith('/dsh-xdpool/magpie/snapshot')).length).toBeLessThanOrEqual(1)
    } finally {
      renderer.unmount()
    }
    expect(store2.hasKeepaliveTimer()).toBe(false)
  })

  it('popover 保留原 qc-pop-head / qc-pop-body / qc-pop-foot 与标题「XDPool × Magpie mode」；未配对时折区自动展开显示配对与回环警示且无 pollSecret', async () => {
    const { store } = makeStoreWithFetch((url) => {
      if (url.startsWith('/dsh-xdpool/magpie/status')) return { status: 200, body: bridgeStatusBody(false) }
      return { status: 200, body: { ok: true, snapshot: null } }
    })
    await store.refresh({ origin: 'user' })
    expect(store.getState().status?.paired).toBe(false)

    const result = createMountedRenderer().renderStatic(makeCenterApp(store, 'popover'))
    expect(result.html).toContain('class="qc-root qc-popover"')
    expect(result.html).toContain('data-testid="qc-popover"')
    expect(result.html).toContain('XDPool × Magpie mode')
    expect(result.html).toContain('切至 Local')
    expect(result.html).toContain('data-testid="qc-usage-center"')
    expect(result.html).not.toContain('data-testid="bridge-quota-panel"')
    expect(findOneHost(result, 'qc-bridge-settings-toggle').props['aria-expanded']).toBe(true)
    expect(findHost(result, 'bridge-pairing-card')).toHaveLength(1)
    expect(findHost(result, 'bridge-pair-start-btn')).toHaveLength(1)
    expect(findOneHost(result, 'bridge-control-url-input').props.value).toBe('http://127.0.0.1:3477')
    expect(findOneHost(result, 'bridge-control-url-input').props.className).toBe('input')
    expect(findOneHost(result, 'bridge-control-url-input').props.style.maxWidth ?? findOneHost(result, 'bridge-control-url-input').props.style.width).toBeDefined()
    expect(findOneHost(result, 'bridge-pairing-card').props.style.borderRadius).toBe(10)
    expect(findOneHost(result, 'bridge-loopback-warning').html).toContain('仅限本地回环')
    expect(result.html).toContain('http://127.0.0.1:3477')
    expect(result.html).toContain('发起配对')
    expect(result.html).not.toContain('pollSecret')
    expect(result.html).not.toContain('POLL_SECRET')
  })

  it('断线 stale：原额度区 qc-quota-area 整体灰化且保留旧数值 640 不清零，banner 显示 lastGoodAt 与「上次更新于」，banner/设置不随指标灰化', () => {
    const { store } = makeStoreWithFetch(() => ({ status: 500, body: {} }))
    expect(store.loadGoldenFixture('04')).toBe(true)
    const result = createMountedRenderer().renderStatic(makeCenterApp(store, 'fullscreen'))

    const area = findOneHost(result, 'qc-quota-area')
    expect(area.props['data-dimmed']).toBe('true')
    expect(area.props.style.opacity).toBe(0.56)
    expect(area.props.style.filter).toBe('grayscale(0.45)')
    expect(area.html).toContain('640')

    const banner = findOneHost(result, 'bridge-stale-banner')
    expect(banner.html).toContain('上次更新于')
    expect(banner.html).toContain('lastGoodAt')
    expect(banner.props['data-kind']).toBe('stale')
    const lastGoodAt = allFixtures['04']!.source.lastGoodAt
    expect(banner.html).toContain(lastGoodAt!)
    // Banner sits OUTSIDE the dimmed quota area:
    expect(area.html).not.toContain('data-testid="bridge-stale-banner"')

    // Healthy fixture 01 is NOT dimmed:
    expect(store.loadGoldenFixture('01')).toBe(true)
    const healthy = createMountedRenderer().renderStatic(makeCenterApp(store, 'fullscreen'))
    expect(findOneHost(healthy, 'qc-quota-area').props['data-dimmed']).toBe('false')
  })

  it('UPSTREAM_PARTIAL 全局仅 1 条提示且 detail 不重复；null 指标显示「未知」，bar 仅在 limit 有效时绘制（已知无 limit 也不画）', async () => {
    const { store } = makeStoreWithFetch(() => ({ status: 500, body: {} }))
    store.loadGoldenFixture('03')
    const app = makeCenterApp(store, 'fullscreen')
    const renderer = createMountedRenderer()
    try {
      let result = await renderer.mount(app)
      expect(findHost(result, 'bridge-partial-banner')).toHaveLength(1)
      expect(findOneHost(result, 'bridge-partial-banner').props['data-code']).toBe('UPSTREAM_PARTIAL')
      expect(result.html).toContain('UPSTREAM_PARTIAL')
      expect((result.html.match(/tokens 上游采集超时/gu) ?? []).length).toBe(1)
      expect(result.html).not.toContain('NaN')

      // Default credits tab: known 410 rendered with 1 progressbar (limit=600):
      expect(findOneHost(result, 'qc-metric-value').html).toContain('410')
      expect(result.hosts.filter((h) => h.props.role === 'progressbar')).toHaveLength(1)

      // Switch to Token tab using original qc-unit-tab-tokens: unknown value -> 「未知」, limit null -> ZERO bars:
      const tokenTab = findOneHost(result, 'qc-unit-tab-tokens')
      tokenTab.props.onClick()
      result = await renderer.update(app)
      expect(findOneHost(result, 'qc-metric-value').html).toContain('未知')
      expect(findOneHost(result, 'qc-metric-value').html).not.toContain('>0<')
      expect(result.hosts.filter((h) => h.props.role === 'progressbar')).toHaveLength(0)

      // Fixture 05 metric has known value 520 and bar=null -> shows 520, NEVER 「未知」, ZERO bars:
      expect(store.loadGoldenFixture('05')).toBe(true)
      result = await renderer.update(app)
      const creditsTab = findOneHost(result, 'qc-unit-tab-credits')
      creditsTab.props.onClick()
      result = await renderer.update(app)
      expect(findOneHost(result, 'qc-metric-value').html).toContain('520')
      expect(result.hosts.filter((h) => h.props.role === 'progressbar')).toHaveLength(0)
      expect(findHost(result, 'qc-metric-bar')).toHaveLength(0)
    } finally {
      renderer.unmount()
    }
  })

  it('去重与格式化：expiryKind/badge/estimated 同义不双标签，无重复（剩余 X），千分位/Token 紧凑格式与单位严格不混加', async () => {
    const f01 = allFixtures['01']!
    const mCreditB = f01.groups[0]!.metrics.find((m) => m.id === 'w-0-1-credits')!
    const mTokensEst = f01.groups[0]!.metrics.find((m) => m.id === 'w-0-2-tokens')!

    const toVmMetric = (raw: BridgeQuotaSnapshot['groups'][number]['metrics'][number]): MetricVM => ({
      id: raw.id,
      label: raw.label,
      value: raw.value,
      valueText: raw.value === null ? '未知' : String(raw.value),
      unit: raw.unit,
      ...(raw.unitLabel !== undefined ? { unitLabel: raw.unitLabel } : {}),
      ...(raw.expiryKind !== undefined ? { expiryKind: raw.expiryKind } : {}),
      ...(raw.expiresAt !== undefined ? { expiresAt: raw.expiresAt } : {}),
      ...(raw.estimated !== undefined ? { estimated: raw.estimated } : {}),
      bar: raw.bar === undefined ? null : { ...raw.bar, percentText: raw.bar.percent === null ? '未知' : `${Math.round(raw.bar.percent)}%` },
      badge: raw.badge ?? null,
    })

    // 1) expiryKind='expiring' + badge '临期' -> exactly ONE tag '临期'
    const creditTags = dedupeMetricTags(toVmMetric(mCreditB))
    expect(creditTags).toHaveLength(1)
    expect(creditTags[0]!.label).toBe('临期')

    // 2) expiryKind='expiring' + badge '临期到期' -> ONE concise '临期' tag
    const clashTags = dedupeMetricTags({ ...toVmMetric(mCreditB), badge: { label: '临期到期', tone: 'warn' } })
    expect(clashTags).toHaveLength(1)
    expect(clashTags[0]!.label).toBe('临期')

    // 3) estimated=true + badge '估算' -> ONLY ONE '估算' tag
    const estTags = dedupeMetricTags(toVmMetric(mTokensEst))
    expect(estTags.filter((t) => t.label.includes('估算'))).toHaveLength(1)
    expect(estTags).toHaveLength(1)
    // estimated=true without badge -> still one '估算' tag
    expect(dedupeMetricTags({ ...toVmMetric(mTokensEst), badge: null })).toHaveLength(1)

    // 4) Number formatting: thousand separator, compact tokens, null -> '未知'
    expect(formatMetricAmount(null, 'credits')).toBe('未知')
    expect(formatMetricAmount(Number.NaN, 'credits')).toBe('未知')
    expect(formatMetricAmount(4200, 'requests')).toBe(new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(4200))
    expect(formatMetricAmount(650000, 'tokens')).toBe('65.0 万')
    expect(formatMetricAmount(120, 'credits')).toBe('120')

    // 5) Unit isolation in summaries: credits NEVER mixed with tokens or requests
    const vmAll = f01.groups.flatMap((g) => g.metrics.map(toVmMetric))
    expect(summarizeUnitMetrics(vmAll, 'credits').remaining).toBe(920) // 120 + 800
    expect(summarizeUnitMetrics(vmAll, 'tokens').remaining).toBe(650000)
    expect(summarizeUnitMetrics(vmAll, 'requests').remaining).toBe(4200)

    // 6) metricBarPercent returns null unless limit > 0
    expect(metricBarPercent(toVmMetric(mTokensEst))).not.toBeNull()
    expect(metricBarPercent({ ...toVmMetric(mTokensEst), bar: null })).toBeNull()
    expect(metricBarPercent({ ...toVmMetric(mTokensEst), bar: { used: null, limit: 0, remaining: null, percent: null, percentText: '未知' } })).toBeNull()

    // 7) Rendered DOM check: 01 token row has exactly ONE ">估算<" tag, credit rows have 1 tag and no (剩余 ...) duplication
    const { store } = makeStoreWithFetch(() => ({ status: 500, body: {} }))
    store.loadGoldenFixture('01')
    const app = makeCenterApp(store, 'fullscreen')
    const renderer = createMountedRenderer()
    try {
      let result = await renderer.mount(app)
      expect(result.html).not.toContain('临期到期')
      expect(result.html).not.toContain('（剩余')
      expect(result.html).not.toContain('(剩余')
      for (const row of findHost(result, 'qc-metric-row')) {
        const tagCount = (row.html.match(/data-testid="qc-metric-(badge|expiry)"/gu) ?? []).length
        expect(tagCount).toBeLessThanOrEqual(1)
      }
      const tokenTab = findOneHost(result, 'qc-unit-tab-tokens')
      tokenTab.props.onClick()
      result = await renderer.update(app)
      expect((result.html.match(/>估算</gu) ?? []).length).toBe(1)
      expect(findOneHost(result, 'qc-metric-value').html).toContain('65.0 万')
    } finally {
      renderer.unmount()
    }
  })

  it('合并后动作与按钮真实接线：签到三态/disabledReason/冷却可见，禁用按钮 disabled，导出脱敏 JSON（含 token 伪装 accountId 与邮箱）零泄露', async () => {
    const { store } = makeStoreWithFetch(() => ({ status: 500, body: {} }))
    store.loadGoldenFixture('05')
    const checkinSpy = vi.spyOn(store, 'checkin').mockResolvedValue({} as never)
    const resetSpy = vi.spyOn(store, 'resetHandshake').mockResolvedValue(undefined)
    const downloads: Array<{ filename: string; text: string }> = []
    const app = makeCenterApp(store, 'fullscreen', {
      onDownloadBridgeExport: (filename: string, text: string) => { downloads.push({ filename, text }) },
    })

    const renderer = createMountedRenderer()
    try {
      let result = await renderer.mount(app)
      // Action tri-state & account tri-state in original layout's compact strip:
      const actionStates = findHost(result, 'qc-action-checkin-state').map((h) => h.props['data-state'])
      expect(actionStates).toEqual(expect.arrayContaining(['signed', 'unsigned', 'unknown']))
      expect(result.html).toContain('今日已签到')
      expect(result.html).toContain('冷却中，请稍后再试')
      expect(result.html).toContain('签到状态未知')
      const cooldownHost = findOneHost(result, 'qc-action-cooldown')
      expect(cooldownHost.props.title).toBe('2026-12-30T08:02:00.000Z')
      expect(cooldownHost.html).toContain('冷却截止')
      const accountStates = findHost(result, 'qc-bridge-account').map((h) => h.props['data-checkin-state'])
      expect(accountStates).toEqual(expect.arrayContaining(['signed', 'unsigned', 'unknown']))
      // Disabled flags on signed/cooldown buttons:
      const actionBtn = (id: string) => result.hosts.find((h) => h.props['data-testid'] === 'qc-action-btn' && h.props['data-action-id'] === id)!
      expect(actionBtn('checkin-signed').props.disabled).toBe(true)
      expect(actionBtn('checkin-unsigned').props.disabled).toBe(true)
      expect(actionBtn('checkin-unknown').props.disabled).toBe(false)

      // Enabled action triggers store.checkin():
      await clickActionById(result, 'checkin-unknown')
      expect(checkinSpy).toHaveBeenCalledTimes(1)

      // Open settings fold -> export & reset wired once each:
      result = await renderer.update(app)
      await clickTestId(result, 'qc-bridge-settings-toggle')
      result = await renderer.update(app)
      await clickTestId(result, 'bridge-reset-handshake-btn')
      expect(resetSpy).toHaveBeenCalledTimes(1)

      // Inject token-shaped accountId + full email into fixture 05 -> load as local fixture -> export redacted:
      const FAKE_JWT_OR_SK = 'sk-ant-api03-ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijklmno0123456789'
      const FAKE_EMAIL = 'sensitive.person-full@example.invalid'
      const tampered = JSON.parse(JSON.stringify(allFixtures['05'])) as BridgeQuotaSnapshot
      tampered.groups[0]!.accounts = [{ id: FAKE_JWT_OR_SK, label: FAKE_EMAIL, checkinState: 'unsigned' }, ...tampered.groups[0]!.accounts!]
      expect(store.loadFixture(JSON.stringify(tampered), 'tampered-secret-test.json')).toBe(true)
      result = await renderer.update(app)
      // Raw secret/token NEVER shown in panel HTML (id not rendered, label masked by displaySensitive when privacyRevealed=false):
      expect(result.html).not.toContain(FAKE_JWT_OR_SK)
      expect(result.html).not.toContain(FAKE_EMAIL)

      result = await renderer.update(app)
      const exportBtn = findOneHost(result, 'bridge-export-diag-btn')
      exportBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 30))
      result = await renderer.update(app)
      expect(downloads.length).toBe(1)
      expect(downloads[0]!.filename.endsWith('.json')).toBe(true)
      expect(downloads[0]!.text).not.toContain(FAKE_JWT_OR_SK)
      expect(downloads[0]!.text).not.toContain(FAKE_EMAIL)
      expect(downloads[0]!.text).not.toContain('authorization')
      expect(downloads[0]!.text).not.toContain('pollSecret')
      const parsed = JSON.parse(downloads[0]!.text) as { format: string; snapshot: BridgeQuotaSnapshot }
      expect(parsed.format).toBe('xdpool-bridge-diagnostic/1')
      // Redaction placeholders actually present (proving secrets were stripped, not just absent):
      expect(downloads[0]!.text).toContain('<REDACTED>')
      expect(findOneHost(result, 'bridge-export-note').html).toContain('已生成脱敏诊断文件：')
      expect(findOneHost(result, 'bridge-export-note').html).not.toContain(FAKE_EMAIL)
    } finally {
      renderer.unmount()
    }
  })

  it('6 份 golden fixture 依次在原 QuotaCenter 回放：01–05 正常渲染关键字段，06 与非法文本报 SCHEMA_MISMATCH 且保留旧值', async () => {
    const { store } = makeStoreWithFetch(() => ({ status: 500, body: { ok: false, code: 'UNREACHABLE' } }))
    const app = makeCenterApp(store, 'fullscreen')
    const renderer = createMountedRenderer()
    try {
      await renderer.mount(app)
      for (const key of ['01', '02', '03', '04', '05']) {
        expect(store.loadGoldenFixture(key)).toBe(true)
        let result = await renderer.update(app)
        expect(result.html).not.toContain('data-testid="bridge-fixture-error"')
        expect(findOneHost(result, 'qc-hero-channel')).toBeTruthy()
        expect(findOneHost(result, 'qc-usage-center')).toBeTruthy()
        expect(findHost(result, 'qc-metric-row').length).toBeGreaterThan(0)

        if (key === '01') {
          // Default credits tab shows 2 credits rows (unit isolated: tokens/requests NOT mixed into credits list):
          expect(findHost(result, 'qc-metric-row')).toHaveLength(2)
          expect(result.hosts.filter((h) => h.props.role === 'progressbar')).toHaveLength(2)
          expect(findHost(result, 'qc-metric-badge').length).toBeGreaterThanOrEqual(2)
          // Unit tabs switch cleanly:
          findOneHost(result, 'qc-unit-tab-requests').props.onClick()
          result = await renderer.update(app)
          expect(findHost(result, 'qc-metric-row')).toHaveLength(1)
          expect(findOneHost(result, 'qc-metric-value').html).toContain('4,200')
          expect(findOneHost(result, 'qc-unit-summary').html).toContain('不参与积分汇总')
          findOneHost(result, 'qc-unit-tab-credits').props.onClick()
          result = await renderer.update(app)
        }
        if (key === '02') {
          expect(result.html).toContain('永久有效')
          expect(result.html).toContain('到期未知')
          expect(result.html).toContain('临期')
          expect(result.html).not.toContain('临期到期')
          // 3 credit metrics, 3 deduped tags (1 per row), 3 bars (all have valid limits):
          expect(findHost(result, 'qc-metric-row')).toHaveLength(3)
          expect(findHost(result, 'qc-metric-badge')).toHaveLength(3)
          expect(findHost(result, 'qc-metric-bar')).toHaveLength(3)
        }
        if (key === '03') {
          expect(findHost(result, 'bridge-partial-banner')).toHaveLength(1)
          expect(result.html).toContain('410')
        }
        if (key === '04') {
          expect(findHost(result, 'bridge-stale-banner')).toHaveLength(1)
          expect(findOneHost(result, 'qc-quota-area').props['data-dimmed']).toBe('true')
          expect(findOneHost(result, 'qc-metric-value').html).toContain('640')
        }
        if (key === '05') {
          const actionStates = findHost(result, 'qc-action-checkin-state').map((h) => h.props['data-state'])
          expect(actionStates).toEqual(expect.arrayContaining(['signed', 'unsigned', 'unknown']))
          expect(result.html).toContain('今日已签到')
          expect(result.html).toContain('冷却中，请稍后再试')
          expect(findOneHost(result, 'qc-metric-value').html).toContain('520')
        }
      }

      // 06 invalid schemaVersion: 2 -> SCHEMA_MISMATCH banner, previous fixture 05 metrics STILL rendered:
      expect(store.loadGoldenFixture('06')).toBe(false)
      expect(store.getState().fixtureError?.code).toBe('SCHEMA_MISMATCH')
      let afterInvalid = await renderer.update(app)
      expect(findOneHost(afterInvalid, 'bridge-fixture-error').props['data-code']).toBe('SCHEMA_MISMATCH')
      expect(findHost(afterInvalid, 'bridge-fixture-issue').length).toBeGreaterThan(0)
      expect(findOneHost(afterInvalid, 'qc-metric-value').html).toContain('520')
      expect(afterInvalid.html).toContain('今日已签到')

      // Import invalid text via bridge actions -> same SCHEMA_MISMATCH path and old values preserved:
      expect(store.loadFixture(JSON.stringify({ schemaVersion: 99 }), 'custom-v99.json')).toBe(false)
      const customErr = await renderer.update(app)
      expect(findOneHost(customErr, 'bridge-fixture-error').props['data-code']).toBe('SCHEMA_MISMATCH')
      expect(findOneHost(customErr, 'qc-metric-value').html).toContain('520')

      // Fold contains all 6 golden options (value="01".."06"):
      afterInvalid = await renderer.update(app)
      await clickTestId(afterInvalid, 'qc-bridge-settings-toggle')
      afterInvalid = await renderer.update(app)
      const selectEl = findOneHost(afterInvalid, 'bridge-fixture-select')
      for (const opt of GOLDEN_FIXTURE_OPTIONS) expect(selectEl.html).toContain(`value="${opt.key}"`)
      expect(selectEl.html).toContain('非法')
    } finally {
      renderer.unmount()
    }
  })

  it('section="usage" 时只渲染原 Magpie 用量统计区，不渲染额度列表（贴合 MagpieModePanel ledger tab）', () => {
    const { store } = makeStoreWithFetch(() => ({ status: 500, body: {} }))
    store.loadGoldenFixture('01')
    const result = createMountedRenderer().renderStatic(
      createElement(function UsageHarness() {
        const center = useQuotaCenter({ store })
        return createElement(QuotaCenter, { variant: 'fullscreen', center, privacyRevealed: false, section: 'usage' })
      }),
    )
    expect(findHost(result, 'qc-usage-center')).toHaveLength(1)
    expect(findHost(result, 'qc-metric-row')).toHaveLength(0)
    expect(findHost(result, 'qc-expiry-list')).toHaveLength(0)
    expect(findHost(result, 'qc-quota-area')).toHaveLength(0)
  })
})

describe('GPT review client regressions (P0 #1, P1 #7, P1 #8, P2 #11, P2 #12)', () => {
  const RETIRED_MAGPIE_URLS = [
    POOL_MAGPIE_PROVIDERS_PATH,
    POOL_MAGPIE_GROUPS_PATH,
    POOL_MAGPIE_CATALOG_PATH,
    POOL_MAGPIE_PROVIDER_MODELS_PATH,
    POOL_MAGPIE_ACTION_PATH,
    POOL_MAGPIE_MIGRATION_PLAN_PATH,
  ]

  function stubBrowserEventTargets() {
    const win = new EventTarget() as EventTarget & Record<string, unknown>
    Object.assign(win, {
      innerWidth: 1280,
      innerHeight: 800,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    })
    const doc = new EventTarget() as EventTarget & Record<string, unknown>
    Object.assign(doc, { body: {}, visibilityState: 'visible', hidden: false })
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', doc)
    return { win, doc }
  }

  it('P2 #12 harness rejects runaway passive-effect dirty loops (>10 rounds) in both mount() and update()', async () => {
    function RunawayOnMount() {
      const [n, setN] = React.useState(0)
      React.useEffect(() => {
        setN((v: number) => v + 1)
      })
      return createElement('span', { 'data-count': n }, String(n))
    }
    function LoopAfterFlag(props: { loop: boolean }) {
      const [n, setN] = React.useState(0)
      React.useEffect(() => {
        if (props.loop) setN((v: number) => v + 1)
      }, [props.loop, n])
      return createElement('span', { 'data-count': n }, String(n))
    }

    const r1 = createMountedRenderer()
    try {
      await expect(r1.mount(createElement(RunawayOnMount))).rejects.toThrow(/dirty re-render exceeded 10/)
    } finally {
      r1.unmount()
    }

    const r2 = createMountedRenderer()
    try {
      await r2.mount(createElement(LoopAfterFlag, { loop: false }))
      await expect(r2.update(createElement(LoopAfterFlag, { loop: true }))).rejects.toThrow(/dirty re-render exceeded 10/)
    } finally {
      r2.unmount()
    }

    // Sanity: well-behaved store-driven component converges comfortably under the cap.
    const { store } = makeStoreWithFetch(() => ({ status: 200, body: { ok: true, snapshot: healthySnapshot } }))
    store.loadGoldenFixture('01')
    const okRenderer = createMountedRenderer()
    const app = makeCenterApp(store, 'fullscreen')
    try {
      const ok = await okRenderer.mount(app)
      expect(findOneHost(ok, 'qc-hero-channel')).toBeTruthy()
      await okRenderer.update(app)
    } finally {
      okRenderer.unmount()
    }
  })

  it('P0 #1 Popover 打开后 MagpieAwareCreditDot 收敛不无限重渲染且请求不风暴', async () => {
    stubBrowserEventTargets()
    const { store, calls } = makeStoreWithFetch((url) => {
      if (url.startsWith('/dsh-xdpool/magpie/status')) return { status: 200, body: bridgeStatusBody(true) }
      return { status: 200, body: { ok: true, snapshot: healthySnapshot } }
    })
    resetSharedBridgeSnapshotStoreForTests(store)
    await store.refresh({ origin: 'user' })
    const beforePopoverStatusCount = calls.filter((c) => c.url.startsWith('/dsh-xdpool/magpie/status')).length

    const app = createElement(MagpieAwareCreditDot, {})
    const renderer = createMountedRenderer()
    try {
      let result = await renderer.mount(app)
      expect(findOneHost(result, 'xdpool-dock-bar').props['aria-expanded']).toBe(false)

      await clickTestId(result, 'xdpool-dock-bar')
      result = await renderer.update(app)
      expect(findOneHost(result, 'xdpool-dock-bar').props['aria-expanded']).toBe(true)
      expect(result.html).toContain('data-testid="qc-popover"')

      // Let the single popover-open refresh settle.
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 5))
        result = await renderer.update(app)
        if (!store.getState().refreshing && !store.getState().loading) break
      }
      const settledStatusCount = calls.filter((c) => c.url.startsWith('/dsh-xdpool/magpie/status')).length
      const settledTotalCalls = calls.length

      // Repeated re-renders while open must not re-fire the [open, center.refreshAll] effect.
      for (let i = 0; i < 8; i++) {
        result = await renderer.update(app)
        await new Promise((r) => setTimeout(r, 5))
        result = await renderer.update(app)
      }
      expect(findOneHost(result, 'xdpool-dock-bar').props['aria-expanded']).toBe(true)
      expect(calls.filter((c) => c.url.startsWith('/dsh-xdpool/magpie/status')).length).toBe(settledStatusCount)
      expect(calls.length).toBe(settledTotalCalls)
      expect(settledStatusCount - beforePopoverStatusCount).toBeLessThanOrEqual(1)
      for (const retired of RETIRED_MAGPIE_URLS) {
        expect(calls.some((c) => c.url.startsWith(retired))).toBe(false)
      }
    } finally {
      renderer.unmount()
      resetSharedBridgeSnapshotStoreForTests(null)
      vi.unstubAllGlobals()
    }
  })

  it('P1 #7 单次切模式只触发 1 次 /status（两次切换恰好 2 次），全程零废弃路由 404', async () => {
    stubBrowserEventTargets()
    const statusUrls: string[] = []
    const allStoreUrls: string[] = []
    let currentMode: 'magpie' | 'local' = 'magpie'
    const store = new BridgeSnapshotStore({
      fetchImpl: (async (input: unknown) => {
        const url = String(input)
        allStoreUrls.push(url)
        if (url.startsWith('/dsh-xdpool/magpie/status')) {
          statusUrls.push(url)
          return new Response(JSON.stringify({ ...bridgeStatusBody(true), mode: currentMode }), {
            status: 200, headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ ok: true, snapshot: healthySnapshot }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }) as typeof fetch,
      autoLoadOnFirstSubscriber: false,
    })
    disposers.push(() => store.dispose())

    const modePosts: string[] = []
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url === POOL_MODE_PATH) {
        modePosts.push(url)
        const body = JSON.parse(String(init?.body ?? '{}')) as { mode: 'magpie' | 'local' }
        currentMode = body.mode
        return new Response(JSON.stringify({ ok: true, mode: currentMode }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: false, code: 'UNEXPECTED_URL' }), { status: 404 })
    }) as typeof fetch)

    const unsub = store.subscribe(() => {})
    try {
      const r1 = await switchRunMode('local')
      expect(r1.ok).toBe(true)
      for (let i = 0; i < 60 && (statusUrls.length < 1 || store.getState().refreshing); i++) {
        await new Promise((r) => setTimeout(r, 5))
      }
      await new Promise((r) => setTimeout(r, 15))
      expect(store.getState().status?.mode).toBe('local')
      expect(statusUrls).toHaveLength(1)

      const r2 = await switchRunMode('magpie')
      expect(r2.ok).toBe(true)
      for (let i = 0; i < 60 && (statusUrls.length < 2 || store.getState().refreshing); i++) {
        await new Promise((r) => setTimeout(r, 5))
      }
      await new Promise((r) => setTimeout(r, 25))
      expect(statusUrls).toHaveLength(2)
      expect(modePosts).toHaveLength(2)

      for (const retired of RETIRED_MAGPIE_URLS) {
        expect(allStoreUrls.some((u) => u.startsWith(retired))).toBe(false)
      }

      const cardSrc = readFileSync(new URL('../src/client/MagpieAwareCard.tsx', import.meta.url), 'utf8')
      const dotSrc = readFileSync(new URL('../src/client/MagpieAwareCreditDot.tsx', import.meta.url), 'utf8')
      expect(cardSrc).toContain('useBridgeSnapshotStore')
      expect(dotSrc).toContain('useBridgeSnapshotStore')
      for (const name of [
        'POOL_MAGPIE_PROVIDERS_PATH', 'POOL_MAGPIE_GROUPS_PATH', 'POOL_MAGPIE_CATALOG_PATH',
        'POOL_MAGPIE_PROVIDER_MODELS_PATH', 'POOL_MAGPIE_ACTION_PATH', 'POOL_MAGPIE_MIGRATION_PLAN_PATH',
        'probeMagpieStatus',
      ]) {
        expect(cardSrc).not.toContain(name)
      }
      expect(dotSrc).not.toContain('probeMagpieStatus')
    } finally {
      unsub()
      vi.unstubAllGlobals()
    }
  })

  it('P1 #8 冷启动异步状态到达时同步 settingsOpen/controlUrlInput，且绝不覆写用户已改输入', async () => {
    const { store } = makeStoreWithFetch((url) => {
      if (url.startsWith('/dsh-xdpool/magpie/status')) {
        return {
          status: 200,
          body: {
            ...bridgeStatusBody(false),
            controlUrl: 'http://127.0.0.1:3499',
            magpieMode: { mode: 'magpie', paired: false, handshakeState: 'unpaired' },
          },
        }
      }
      return { status: 200, body: { ok: true, snapshot: null } }
    })
    const app = makeCenterApp(store, 'popover')
    const renderer = createMountedRenderer()
    try {
      let result = await renderer.mount(app)
      expect(store.getState().status).toBeNull()
      expect(findOneHost(result, 'qc-bridge-settings-toggle').props['aria-expanded']).toBe(false)

      // First async status arrives after mount.
      await store.refresh({ origin: 'user' })
      result = await renderer.update(app)
      expect(store.getState().status?.controlUrl).toBe('http://127.0.0.1:3499')
      expect(findOneHost(result, 'qc-bridge-settings-toggle').props['aria-expanded']).toBe(true)
      expect(findOneHost(result, 'bridge-control-url-input').props.value).toBe('http://127.0.0.1:3499')

      // User edits URL manually -> subsequent store refreshes must NOT overwrite it.
      const input = findOneHost(result, 'bridge-control-url-input')
      input.props.onChange({ target: { value: 'http://127.0.0.1:3501' } })
      result = await renderer.update(app)
      expect(findOneHost(result, 'bridge-control-url-input').props.value).toBe('http://127.0.0.1:3501')

      await store.refresh({ origin: 'user' })
      result = await renderer.update(app)
      expect(findOneHost(result, 'bridge-control-url-input').props.value).toBe('http://127.0.0.1:3501')
    } finally {
      renderer.unmount()
    }
  })

  it('P1 #8 纯 requests 与纯 other 单位 Hero 渲染对应数值，不落入 qc-hero-unknown', () => {
    // Requests-only snapshot derived from golden fixture 01.
    const base = JSON.parse(JSON.stringify(allFixtures['01'])) as BridgeQuotaSnapshot
    const reqMetric = base.groups[0]!.metrics.find((m) => m.unit === 'requests')!
    const reqSnapshot: BridgeQuotaSnapshot = {
      ...base,
      groups: [{ ...base.groups[0]!, metrics: [reqMetric] }],
    }
    const reqStoreHolder = makeStoreWithFetch(() => ({ status: 500, body: {} }))
    expect(reqStoreHolder.store.loadFixture(JSON.stringify(reqSnapshot), 'requests-only')).toBe(true)
    const reqResult = createMountedRenderer().renderStatic(makeCenterApp(reqStoreHolder.store, 'fullscreen'))
    const reqHero = findOneHost(reqResult, 'qc-hero-requests')
    expect(findHost(reqResult, 'qc-hero-unknown')).toHaveLength(0)
    expect(reqHero.html).toContain(formatMetricAmount(reqMetric.value, 'requests'))

    // Other-unit-only snapshot (unit not credits/tokens/requests; omit optional bar/badge rather than null).
    const { bar: _omitBar, badge: _omitBadge, ...baseWithoutBar } = base.groups[0]!.metrics[0]!
    const otherMetric = {
      ...baseWithoutBar,
      id: 'w-other-1',
      label: '剩余次数包',
      unit: 'other' as const,
      unitLabel: '次',
      value: 24,
    }
    const otherSnapshot: BridgeQuotaSnapshot = {
      ...base,
      groups: [{ ...base.groups[0]!, metrics: [otherMetric] }],
    }
    const otherStoreHolder = makeStoreWithFetch(() => ({ status: 500, body: {} }))
    expect(otherStoreHolder.store.loadFixture(JSON.stringify(otherSnapshot), 'other-only')).toBe(true)
    const otherResult = createMountedRenderer().renderStatic(makeCenterApp(otherStoreHolder.store, 'fullscreen'))
    expect(findHost(otherResult, 'qc-hero-other').length).toBeGreaterThan(0)
    expect(findHost(otherResult, 'qc-hero-unknown')).toHaveLength(0)
  })

  it('P1 #8 bridge-checkin-footer 在 qc-quota-area 外（含断线 stale 灰化场景也不随额度区置灰）', async () => {
    const { store } = makeStoreWithFetch((url) => {
      if (url.includes('checkin')) {
        return {
          status: 200,
          body: {
            ok: true,
            cooledDown: true,
            cooldownUntil: new Date(Date.now() + 120_000).toISOString(),
            reason: '签到冷却中，本次未重复执行',
          },
        }
      }
      return { status: 500, body: {} }
    })
    store.loadGoldenFixture('04')
    await store.checkin()
    expect(store.getState().checkinCooldownUntil).not.toBeNull()
    expect(store.getState().checkinNotice).not.toBeNull()

    const result = createMountedRenderer().renderStatic(makeCenterApp(store, 'fullscreen'))
    const area = findOneHost(result, 'qc-quota-area')
    expect(area.props['data-dimmed']).toBe('true')
    expect(result.html).toContain('data-testid="bridge-checkin-footer"')
    expect(area.html).not.toContain('data-testid="bridge-checkin-footer"')
  })

  it('P1 #8 无 limit 但有绝对 remaining 的读数在投影与渠道汇总中保留，不被丢成 null/0', () => {
    const base = JSON.parse(JSON.stringify(allFixtures['01'])) as BridgeQuotaSnapshot
    const creditsMetric = base.groups[0]!.metrics.find((m) => m.unit === 'credits')!
    const snap: BridgeQuotaSnapshot = {
      ...base,
      groups: [{
        ...base.groups[0]!,
        metrics: [{ ...creditsMetric, value: 320, bar: null }],
      }],
    }
    const legacy = projectSnapshotToLegacyQuotas(snap)
    expect(legacy).toHaveLength(1)
    const w = legacy[0]!.windows[0]!
    expect(w.limit).toBeNull()
    expect(w.remaining).toBe(320)
    expect('amount' in w).toBe(false)

    const hierarchy = buildChannelHierarchy({ quotas: legacy })
    expect(hierarchy.length).toBeGreaterThan(0)
    const credits = hierarchy[0]!.credits
    expect(credits).not.toBeNull()
    expect(credits!.remaining).toBe(320)
    expect(credits!.remainingPercent).toBeNull()
  })

  it('P2 #11 存在未来 cooldownUntil 时挂单次 setTimeout 到期刷新，卸载 cleanup 调 clearTimeout', async () => {
    const cooldownIso = new Date(Date.now() + 400).toISOString()
    const { store } = makeStoreWithFetch((url) => {
      if (url.includes('checkin')) {
        return {
          status: 200,
          body: { ok: true, cooledDown: true, cooldownUntil: cooldownIso, reason: '冷却中' },
        }
      }
      return { status: 200, body: { ok: true, snapshot: healthySnapshot } }
    })
    store.loadGoldenFixture('01')
    await store.checkin()
    expect(store.getState().checkinCooldownUntil).toBe(cooldownIso)

    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
    const app = makeCenterApp(store, 'fullscreen')
    const renderer = createMountedRenderer()
    try {
      await renderer.mount(app)
      // Harness's own settle loop only uses 15ms timers; the component cooldown timer is ~425ms.
      const idx = setTimeoutSpy.mock.calls.findIndex((args) => {
        const ms = Number(args[1])
        return Number.isFinite(ms) && ms > 100 && ms < 2000
      })
      expect(idx).toBeGreaterThanOrEqual(0)
      const handle = setTimeoutSpy.mock.results[idx]!.value
      renderer.unmount()
      expect(clearTimeoutSpy.mock.calls.some((args) => args[0] === handle)).toBe(true)

      const qcSrc = readFileSync(new URL('../src/client/QuotaCenter.tsx', import.meta.url), 'utf8')
      expect(qcSrc).toContain('setTimeout(')
      expect(qcSrc).toContain('clearTimeout(')
      expect(qcSrc).not.toContain('setInterval(')
    } finally {
      setTimeoutSpy.mockRestore()
      clearTimeoutSpy.mockRestore()
    }
  })

  it('Bridge pairing_required 且无快照：折叠条不亮绿已配对、红框并入紧凑空态、空态自带明确刷新入口', async () => {
    const { store } = makeStoreWithFetch((url) => {
      if (url.startsWith('/dsh-xdpool/magpie/status')) return { status: 200, body: bridgeStatusBody(true) }
      if (url.startsWith('/dsh-xdpool/magpie/snapshot')) {
        return {
          status: 403,
          body: { ok: false, code: 'pairing_required', error: { code: 'pairing_required', message: 'pairing required' } },
        }
      }
      return { status: 200, body: { ok: false, code: 'UNEXPECTED' } }
    })
    await store.refresh({ origin: 'user' })
    const result = createMountedRenderer().renderStatic(makeCenterApp(store, 'fullscreen'))

    const connTag = findOneHost(result, 'qc-bridge-conn-tag')
    expect(connTag.html).toContain('需重新配对')
    expect(connTag.html).not.toContain('已配对')
    expect(connTag.props['data-tone']).toBe('warn')
    expect(store.getState().status?.paired).toBe(false)
    expect(store.getState().status?.magpieMode?.paired).toBe(false)

    // 未配对且无快照：不再叠加独立大红框（qc-hero 只剩设置折区与紧凑空态两层）
    expect(findHost(result, 'bridge-error-banner')).toHaveLength(0)
    expect(result.hosts.filter((h) => h.props.className === 'qc-hero')).toHaveLength(2)
    const empty = findOneHost(result, 'qc-bridge-empty-state')
    expect(empty.html).toContain('data-testid="bridge-empty-refresh-btn"')
    expect(empty.html).toContain('配对后再点击「刷新额度」')
    expect(findOneHost(result, 'bridge-empty-refresh-btn').props.disabled).toBe(true)
    expect(findOneHost(result, 'bridge-empty-error').props['data-code']).toBe('pairing_required')
  })

  it('Bridge 面板使用同一配对口径、默认收起且头部在可换行卡片头内排布', () => {
    const panelSrc = readFileSync(new URL('../src/client/LocalBridgeAccessPanel.tsx', import.meta.url), 'utf8')
    expect(panelSrc).toContain('selectBridgePairingView(st)')
    expect(panelSrc).toContain('{pairingView.label}')
    expect(panelSrc).toContain('useState(false)')
    expect(panelSrc).toContain('className="card stack"')
    expect(panelSrc).toContain('className="sec-head"')
    expect(panelSrc).toContain("flexWrap: 'wrap'")
    expect(panelSrc).toContain('data-testid="local-bridge-toggle-btn"')
    expect(panelSrc).not.toContain("flexWrap: 'nowrap'")
    expect(panelSrc).not.toContain("paired ? '已配对' : '未配对'")
  })
})

