/**
 * P3 real component mounting & rendered-HTML tests (no react-dom dependency).
 *
 * Package C intentionally does NOT declare `react-dom` (the DSH host supplies it at
 * runtime — see docs/TECH-STACK.md). Following `tools/probe-card-render.mjs`, this
 * harness drives React's own hook dispatcher against real component functions
 * (`QuotaCenter`, `BridgeQuotaPanel`), runs mount effects (including
 * `useSyncExternalStore` subscriptions), walks function/fragment/memo components,
 * serializes host elements into HTML strings, and supports unmount cleanup checks.
 */
import { createElement, type ReactElement } from 'react'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('react-dom', () => ({ createPortal: (node: unknown) => node }))

import { BridgeQuotaPanel, type BridgePanelModel } from '../src/client/BridgeQuotaPanel.tsx'
import { QuotaCenter } from '../src/client/QuotaCenter.tsx'
import {
  BridgeSnapshotStore,
  GOLDEN_FIXTURE_OPTIONS,
  selectDimmed,
  selectEffectiveSnapshot,
} from '../src/client/bridge-snapshot-store.ts'
import { useQuotaCenter } from '../src/client/useQuotaCenter.ts'
import { toQuotaCenterVM, type BridgeQuotaSnapshot } from '../src/shared/quota-contract/index.ts'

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
      let result = this.renderStatic(element)
      runPendingEffects()
      const deadline = Date.now() + 1500
      for (;;) {
        dirty = false
        result = this.renderStatic(element)
        runPendingEffects()
        if (dirty) continue
        if (Date.now() >= deadline) break
        await new Promise((resolve) => setTimeout(resolve, 15))
        if (!dirty) break
      }
      void settleMs
      return result
    },
    async update(element: ReactElement): Promise<RenderPassResult> {
      dirty = false
      let result = this.renderStatic(element)
      runPendingEffects()
      for (let i = 0; i < 20 && dirty; i++) {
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

describe('P3 QuotaCenter 真实组件挂载与 HTML 渲染（React dispatcher harness，零 react-dom 依赖）', () => {
  it('QuotaCenter fullscreen 真实渲染 BridgeQuotaPanel 替换旧 bodyContent，挂载订阅并自动拉取一次快照', async () => {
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

    const renderer = createMountedRenderer()
    try {
      const result = await renderer.mount(createElement(function Harness() {
        const center = useQuotaCenter({ store: store2 })
        return createElement(QuotaCenter, {
          variant: 'fullscreen',
          center,
          privacyRevealed: false,
          bridgeUrl: 'http://127.0.0.1:3477',
        })
      }))
      expect(result.html).toContain('class="qc-root qc-fullscreen"')
      expect(result.html).toContain('data-testid="qc-fullscreen"')
      expect(result.html).toContain('data-testid="bridge-quota-panel"')
      // Legacy inner content replaced by BridgeQuotaPanel (no qc-tabs / legacy hero inside bridge panel root):
      expect(findHost(result, 'bridge-metric').length).toBe(4)
      expect(result.html).toContain('data-testid="bridge-loopback-warning"')
      expect(result.html).toContain('仅限本地回环')
      // Mount subscribed once -> auto-loaded status + snapshot exactly once:
      expect(calls.filter((c) => c.url.startsWith('/dsh-xdpool/magpie/status')).length).toBe(1)
      expect(calls.filter((c) => c.url.startsWith('/dsh-xdpool/magpie/snapshot')).length).toBe(1)
    } finally {
      renderer.unmount()
    }
    expect(store2.hasKeepaliveTimer()).toBe(false)
  })

  it('QuotaCenter popover 真实渲染包含配对与回环提示，且不包含任何 pollSecret', async () => {
    const { store } = makeStoreWithFetch((url) => {
      if (url.startsWith('/dsh-xdpool/magpie/status')) return { status: 200, body: bridgeStatusBody(false) }
      return { status: 200, body: { ok: true, snapshot: null } }
    })
    await store.refresh({ origin: 'user' })
    expect(store.getState().status?.paired).toBe(false)

    const renderer = createMountedRenderer()
    try {
      const result = renderer.renderStatic(createElement(function Harness() {
        const center = useQuotaCenter({ store, enabled: false })
        return createElement(QuotaCenter, {
          variant: 'popover',
          center,
          privacyRevealed: false,
          bridgeUrl: 'http://127.0.0.1:3477',
          onTogglePrivacy: () => {},
          onClose: () => {},
        })
      }))
      expect(result.html).toContain('data-testid="qc-popover"')
      expect(result.html).toContain('data-testid="bridge-quota-panel"')
      expect(result.html).toContain('data-testid="bridge-pairing-card"')
      expect(result.html).toContain('data-testid="bridge-pair-start-btn"')
      expect(result.html).toContain('http://127.0.0.1:3477')
      expect(result.html).toContain('仅限本地回环')
      expect(result.html).toContain('发起配对')
      expect(result.html).not.toContain('pollSecret')
      expect(result.html).not.toContain('POLL_SECRET')
    } finally {
      renderer.unmount()
    }
  })

  it('断线 stale：整片灰化（data-dimmed=true, opacity 0.56, grayscale）、banner 带 lastGoodAt、数值绝不清零为 0', () => {
    const { store } = makeStoreWithFetch(() => ({ status: 500, body: {} }))
    expect(store.loadGoldenFixture('04')).toBe(true)
    const state = store.getState()
    const effective = selectEffectiveSnapshot(state)!
    const vm = toQuotaCenterVM(effective)
    const result = createMountedRenderer().renderStatic(createElement(BridgeQuotaPanel, {
      bridge: {
        state,
        vm,
        dimmed: selectDimmed(state, vm),
        actions: {
          refresh: async () => {}, checkin: async () => {}, resetHandshake: async () => {},
          startPairing: async () => {}, pollPairing: async () => {}, loadGoldenFixture: () => true,
          loadFixtureText: () => true, clearFixture: async () => {},
          exportDiagnostic: async () => ({ ok: false as const, code: 'X', message: '' }),
        },
      },
      privacyRevealed: false,
    }))

    expect(result.html).toContain('data-testid="bridge-stale-banner"')
    expect(result.html).toContain('lastGoodAt')
    expect(result.html).toContain('2026-12-30T08:00:00.000Z')
    expect(result.html).toContain('data-testid="bridge-snapshot-area" data-dimmed="true"')
    expect(result.html).toContain('opacity:0.56')
    expect(result.html).toContain('grayscale(0.45)')
    expect(findOneHost(result, 'bridge-metric-value').html).toContain('640')
    expect(findOneHost(result, 'bridge-metric-value').html).not.toContain('>0<')
  })

  it('部分失败缺值：UPSTREAM_PARTIAL 显式 banner，缺值指标显示「未知」且 limit 缺失时不画进度条', () => {
    const { store } = makeStoreWithFetch(() => ({ status: 500, body: {} }))
    store.loadGoldenFixture('03')
    const result = createMountedRenderer().renderStatic(createElement(function Harness() {
      const center = useQuotaCenter({ store, enabled: false })
      return createElement(QuotaCenter, { variant: 'fullscreen', center, privacyRevealed: false })
    }))

    expect(findOneHost(result, 'bridge-partial-banner').props['data-code']).toBe('UPSTREAM_PARTIAL')
    expect(findOneHost(result, 'bridge-group-partial').html).toContain('UPSTREAM_PARTIAL')
    expect(result.html).toContain('tokens 上游采集超时')
    expect(findHost(result, 'bridge-metric-no-bar').length).toBeGreaterThanOrEqual(1)
    const metricValues = findHost(result, 'bridge-metric-value')
    expect(metricValues.some((el) => el.html.includes('未知'))).toBe(true)
    expect(metricValues.some((el) => el.html.includes('>410<') || el.html.includes('410'))).toBe(true)
    // Zero progressbars for the metric without limit:
    const progressbars = result.hosts.filter((h) => h.props.role === 'progressbar')
    expect(progressbars.length).toBe(findHost(result, 'bridge-metric-bar').length)
    expect(progressbars.length).toBeLessThan(metricValues.length)
  })

  it('面板按钮真实接线（点击触发 refresh(true) / checkin / resetHandshake / exportDiagnostic 并写入提示）', async () => {
    const { store } = makeStoreWithFetch(() => ({ status: 500, body: {} }))
    store.loadGoldenFixture('01')
    const calls = { refreshLive: [] as boolean[], checkin: 0, reset: 0, exported: 0 }
    const bridge: BridgePanelModel = {
      get state() { return store.getState() },
      get vm() { const s = selectEffectiveSnapshot(this.state); return s ? toQuotaCenterVM(s) : null },
      get dimmed() { return selectDimmed(this.state, this.vm) },
      actions: {
        refresh: async (live?: boolean) => { calls.refreshLive.push(live === true) },
        checkin: async () => { calls.checkin += 1 },
        resetHandshake: async () => { calls.reset += 1 },
        startPairing: async () => {},
        pollPairing: async () => {},
        loadGoldenFixture: (key: string) => store.loadGoldenFixture(key),
        loadFixtureText: (text: string, label?: string) => store.loadFixture(text, label),
        clearFixture: async () => {},
        exportDiagnostic: async () => {
          calls.exported += 1
          const real = await store.exportDiagnostic()
          return real
        },
      },
    }
    const renderer = createMountedRenderer()
    try {
      const result = renderer.renderStatic(createElement(BridgeQuotaPanel, { bridge, privacyRevealed: false, onDownload: () => {} }))
      const clickTestId = async (testId: string) => {
        const btn = findOneHost(result, testId)
        expect(typeof btn.props.onClick).toBe('function')
        btn.props.onClick({ stopPropagation() {}, currentTarget: {}, target: {} })
        await new Promise((r) => setTimeout(r, 10))
      }
      await clickTestId('bridge-refresh-btn')
      expect(calls.refreshLive).toEqual([true])
      await clickTestId('bridge-sync-btn')
      expect(calls.refreshLive).toEqual([true, false])
      await clickTestId('bridge-global-checkin-btn')
      expect(calls.checkin).toBe(1)
      await clickTestId('bridge-reset-handshake-btn')
      expect(calls.reset).toBe(1)
      await clickTestId('bridge-export-diag-btn')
      expect(calls.exported).toBe(1)
      // Re-render after export -> exportNote text rendered inside bridge-export-note:
      const after = await renderer.update(createElement(BridgeQuotaPanel, { bridge, privacyRevealed: false, onDownload: () => {} }))
      expect(after.html).toContain('data-testid="bridge-export-note"')
      expect(after.html).toContain('已生成脱敏诊断文件：')
      expect(after.html).not.toContain('exportToken')
    } finally {
      renderer.unmount()
    }
  })

  it('6 份 golden fixture 依次回放：01/02/03/04/05 正常渲染关键字段，06 报 SCHEMA_MISMATCH 且不白屏不清空旧值', async () => {
    const { store } = makeStoreWithFetch(() => ({ status: 500, body: { ok: false, code: 'UNREACHABLE' } }))
    const renderer = createMountedRenderer()
    const actions = {
      refresh: async () => {}, checkin: async () => {}, resetHandshake: async () => {},
      startPairing: async () => {}, pollPairing: async () => {},
      loadGoldenFixture: (key: string) => store.loadGoldenFixture(key),
      loadFixtureText: (text: string, label?: string) => store.loadFixture(text, label),
      clearFixture: async () => { await store.clearFixture() },
      exportDiagnostic: async () => store.exportDiagnostic(),
    }
    const renderCurrent = () => {
      const state = store.getState()
      const effective = selectEffectiveSnapshot(state)
      const vm = effective !== null ? toQuotaCenterVM(effective) : null
      const bridge: BridgePanelModel = {
        state,
        vm,
        dimmed: selectDimmed(state, vm),
        actions,
      }
      return createElement(BridgeQuotaPanel, {
        bridge,
        privacyRevealed: false,
      })
    }

    try {
      for (const key of ['01', '02', '03', '04', '05']) {
        expect(store.loadGoldenFixture(key)).toBe(true)
        const result = await renderer.update(renderCurrent())
        expect(result.html).not.toContain('data-testid="bridge-fixture-error"')
        expect(findHost(result, 'bridge-metric').length).toBeGreaterThan(0)
        if (key === '01') {
          // Unit separation tags visible: 积分 / Token / 请求次数
          expect(result.html).toContain('积分')
          expect(result.html).toContain('Token')
          expect(result.html).toContain('请求次数')
          expect(result.html).toContain('估算')
          expect(findHost(result, 'bridge-metric-badge').length).toBeGreaterThanOrEqual(3)
          expect(findHost(result, 'bridge-metric-bar').length).toBe(4)
        }
        if (key === '02') {
          const expiries = findHost(result, 'bridge-metric-expiry').map((h) => h.props['data-expiry-kind'])
          expect(expiries).toEqual(expect.arrayContaining(['expiring', 'permanent', 'unknown']))
          expect(result.html).toContain('永久有效')
          expect(result.html).toContain('到期未知')
          // Expiring/permanent badges:
          expect(result.html).toContain('临期')
        }
        if (key === '04') {
          expect(result.html).toContain('data-testid="bridge-stale-banner"')
          expect(findOneHost(result, 'bridge-metric-value').html).toContain('640')
        }
        if (key === '05') {
          const actionStates = findHost(result, 'bridge-action-checkin-state').map((h) => h.props['data-state'])
          expect(actionStates).toEqual(expect.arrayContaining(['signed', 'unsigned', 'unknown']))
          expect(result.html).toContain('今日已签到')
          expect(result.html).toContain('冷却中，请稍后再试')
          expect(result.html).toContain('2026-12-30T08:02:00.000Z')
          expect(result.html).toContain('签到状态未知')
          expect(result.html).toContain('手动签到（全局）')
          expect(result.html).toContain('不会立即全量拉取实时额度')
          const accountStates = findHost(result, 'bridge-account').map((h) => h.props['data-checkin-state'])
          expect(accountStates).toEqual(expect.arrayContaining(['signed', 'unsigned', 'unknown']))
          // Signed and cooldown action buttons are disabled:
          const actionBlocks = findHost(result, 'bridge-action')
          const disabledButtons = result.hosts.filter((h) => h.tag === 'button' && h.props.disabled === true)
          expect(disabledButtons.length).toBeGreaterThanOrEqual(3)
          expect(actionBlocks.length).toBeGreaterThanOrEqual(3)
        }
      }

      // 06 invalid schemaVersion: 2 -> SCHEMA_MISMATCH banner, previous fixture metrics still rendered!
      expect(store.loadGoldenFixture('06')).toBe(false)
      expect(store.getState().fixtureError?.code).toBe('SCHEMA_MISMATCH')
      const afterInvalid = await renderer.update(renderCurrent())
      expect(afterInvalid.html).toContain('data-testid="bridge-fixture-error"')
      expect(afterInvalid.html).toContain('data-code="SCHEMA_MISMATCH"')
      expect(afterInvalid.html).toContain('SCHEMA_MISMATCH')
      expect(findHost(afterInvalid, 'bridge-fixture-issue').length).toBeGreaterThan(0)
      expect(afterInvalid.html).not.toContain('>null</div>')
      // Prior fixture 05 values still present (not wiped):
      expect(findHost(afterInvalid, 'bridge-action').length).toBeGreaterThan(0)

      // Import local invalid JSON text via actions -> same SCHEMA_MISMATCH path:
      expect(actions.loadFixtureText(JSON.stringify({ schemaVersion: 99 }), 'custom-v99.json')).toBe(false)
      const customErr = await renderer.update(renderCurrent())
      expect(customErr.html).toContain('data-code="SCHEMA_MISMATCH"')

      // All 6 option labels present in dropdown options:
      const selectEl = findOneHost(afterInvalid, 'bridge-fixture-select')
      expect(GOLDEN_FIXTURE_OPTIONS).toHaveLength(6)
      expect(selectEl.html).toContain('value="06"')
      expect(selectEl.html).toContain('非法')
    } finally {
      renderer.unmount()
    }
  })
})
