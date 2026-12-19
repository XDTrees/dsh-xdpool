/**
 * #315 R2 回归：CreditDot 必须跟随宿主真实 provider identity，而不是只比模型显示名。
 *
 * 这里不读真实 DSH 页面：用最小合成 DOM、MutationObserver、localStorage 与模型目录
 * 直接执行真实选择/观察代码，覆盖 R2 指出的全部可复现点。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('react-dom', () => ({ createPortal: () => null }))

import { pickLane } from '../src/client/CreditDot.tsx'
import {
  composerScopeOf,
  observeSelectedModel,
  readActiveModelContext,
  readSelectedCaption,
  readSelectionIdentity,
} from '../src/client/credit-dot-match.ts'

type AttrMap = Record<string, string | null>

interface FakeButton {
  textContent: string
  title: string
  getAttribute(name: string): string | null
}

interface FakeSpan {
  attrs: AttrMap
  getAttribute(name: string): string | null
}

function makeSpan(attrs: AttrMap): FakeSpan {
  return {
    attrs,
    getAttribute(name: string): string | null {
      return this.attrs[name] ?? null
    },
  }
}

function makeButton(text: string, title = text): FakeButton {
  return {
    textContent: text,
    title,
    getAttribute(name: string): string | null {
      return name === 'title' ? this.title : null
    },
  }
}

function makeRoot(input: {
  buttons?: FakeButton[]
  spans?: FakeSpan[]
  trigger?: FakeButton | null
} = {}): ParentNode {
  const root: {
    buttons: FakeButton[]
    spans: FakeSpan[]
    trigger: FakeButton | null
    querySelectorAll: (selector: string) => unknown[]
    querySelector: (selector: string) => unknown
    closest: (selector: string) => unknown
  } = {
    buttons: input.buttons ?? [],
    spans: input.spans ?? [],
    trigger: input.trigger === undefined ? input.buttons?.[0] ?? null : input.trigger,
    querySelectorAll(selector: string): unknown[] {
      if (selector === 'button') return root.buttons
      if (selector === '[data-model-id]') return root.spans
      return []
    },
    querySelector(selector: string): unknown {
      if (selector === '[data-model-id]') return root.spans[0] ?? null
      if (selector === 'button[aria-haspopup="menu"][title*="·"]'
        || selector === 'button[data-selection-focus]'
        || selector === '[class*="trigger"][title*="·"]') return root.trigger
      return null
    },
    closest(selector: string): unknown {
      return selector === '[data-composer-seat], [data-composer-dock]' ? root : null
    },
  }
  return root as unknown as ParentNode
}

function installDocument(roots: ParentNode[], outsideSpans: FakeSpan[] = []): void {
  const doc = {
    body: { tagName: 'BODY' },
    querySelectorAll(selector: string): unknown[] {
      if (selector === '[data-composer-seat], [data-composer-dock]') return roots
      if (selector === '[data-model-id]') return [...outsideSpans, ...roots.flatMap(root => (root as unknown as { spans: FakeSpan[] }).spans)]
      return []
    },
    querySelector(selector: string): unknown {
      if (selector === '[data-model-id]') return outsideSpans[0] ?? (roots[0] as unknown as { spans: FakeSpan[] } | undefined)?.spans[0] ?? null
      if (selector.startsWith('button') || selector.startsWith('[class*="trigger"]')) {
        return (roots[0] as unknown as { querySelector: (s: string) => unknown } | undefined)?.querySelector(selector) ?? null
      }
      return null
    },
  }
  ;(globalThis as unknown as Record<string, unknown>).document = doc
}

function installStorage(entries: Record<string, string> = {}): void {
  const map = new Map(Object.entries(entries))
  ;(globalThis as unknown as Record<string, unknown>).localStorage = {
    get length(): number { return map.size },
    key(index: number): string | null { return [...map.keys()][index] ?? null },
    getItem(key: string): string | null { return map.get(key) ?? null },
    setItem(key: string, value: string): void { map.set(key, value) },
  }
}

class FakeMutationObserver {
  static instances: FakeMutationObserver[] = []
  readonly callback: MutationCallback
  target: Node | undefined
  options: MutationObserverInit | undefined
  disconnected = false

  constructor(callback: MutationCallback) {
    this.callback = callback
    FakeMutationObserver.instances.push(this)
  }

  observe(target: Node, options?: MutationObserverInit): void {
    this.target = target
    this.options = options
  }

  disconnect(): void {
    this.disconnected = true
  }

  trigger(): void {
    this.callback([], this as unknown as MutationObserver)
  }
}

function installObserver(): void {
  FakeMutationObserver.instances = []
  ;(globalThis as unknown as Record<string, unknown>).MutationObserver = FakeMutationObserver
  ;(globalThis as unknown as Record<string, unknown>).window = {
    requestAnimationFrame: (callback: FrameRequestCallback): number => {
      callback(0)
      return 1
    },
  }
}

interface FakeModel {
  id: string
  name: string
}

function makeLane(
  id: string,
  options: { models?: FakeModel[]; total?: number; accounts?: number; metered?: boolean } = {},
): Record<string, unknown> {
  return {
    id,
    name: id,
    total: options.total,
    unit: '积分',
    metered: options.metered ?? true,
    accounts: options.accounts ?? 1,
    accountItems: [],
    spent: 0,
    tokensToday: 0,
    served: false,
    models: options.models ?? [],
  }
}

function pick(
  selected: string,
  multiplier: number | undefined,
  raw: Record<string, unknown>,
  lanes: Map<string, Record<string, unknown>>,
  scope?: ParentNode,
): ReturnType<typeof pickLane> {
  return pickLane(
    selected,
    multiplier,
    raw as unknown as Parameters<typeof pickLane>[2],
    lanes as unknown as Parameters<typeof pickLane>[3],
    scope,
  )
}

afterEach(() => {
  const g = globalThis as unknown as Record<string, unknown>
  delete g.document
  delete g.localStorage
  delete g.MutationObserver
  delete g.window
})

describe('#315 R2 DOM 范围与真实 provider identity', () => {
  it('只读当前 composer 根，不把更早的聊天记录 [data-model-id] 当当前选择', () => {
    const history = makeSpan({
      'data-model-id': 'deepseek-v4.1-flash-1017',
      'data-provider-id': 'xdpool-global',
    })
    const activeSpan = makeSpan({
      'data-model-id': 'deepseek-v4.1-flash-1017',
      'data-provider-id': 'channel-pack:loomy',
    })
    const activeButton = makeButton('DeepSeek-V4.1-Flash · x0.11 High')
    const activeRoot = makeRoot({ buttons: [activeButton], spans: [activeSpan], trigger: activeButton })
    const otherSpan = makeSpan({
      'data-model-id': 'deepseek-v4.1-flash-1017',
      'data-provider-id': 'xdpool',
    })
    const otherRoot = makeRoot({ buttons: [makeButton('DeepSeek-V4.1-Flash · x0.11')], spans: [otherSpan] })
    installDocument([activeRoot, otherRoot], [history])

    expect(readActiveModelContext()).toEqual({
      modelId: 'deepseek-v4.1-flash-1017',
      providerId: 'channel-pack:loomy',
      labelText: 'DeepSeek-V4.1-Flash · x0.11 High DeepSeek-V4.1-Flash · x0.11 High',
    })
    expect(readActiveModelContext(otherRoot).providerId).toBe('xdpool')
    const anchor = { closest: (selector: string) => selector.includes('data-composer') ? activeRoot : null }
    expect(composerScopeOf(anchor)).toBe(activeRoot)
    expect(composerScopeOf(anchor)).not.toBe(otherRoot)
  })

  it('展示名可被截断，但匹配键保留宿主精确 data-model-id 与倍率', () => {
    const span = makeSpan({
      'data-model-id': 'channel-pack:loomy/deepseek-v4.1-flash-1017',
      'data-provider-id': 'channel-pack:loomy',
    })
    const btn = makeButton('DeepSeek-V4.1-Flash · x0.11 High')
    const root = makeRoot({ buttons: [btn], spans: [span], trigger: btn })
    installDocument([root])
    expect(readSelectedCaption(root)).toEqual({
      model: 'DeepSeek-V4.1-Flash',
      matchModel: 'channel-pack:loomy/deepseek-v4.1-flash-1017',
      multiplier: 0.11,
    })
  })

  it('同名同 id 只切 data-provider-id、或只改倍率/精确 id 时，观察器都立即 recompose', () => {
    const attrs: AttrMap = {
      'data-model-id': 'deepseek-v4.1-flash-1017',
      'data-provider-id': 'channel-pack:loomy',
    }
    const span = makeSpan(attrs)
    const btn = makeButton('DeepSeek-V4.1-Flash · x0.11 High')
    const root = makeRoot({ buttons: [btn], spans: [span], trigger: btn })
    installDocument([root])
    installObserver()

    const before = readSelectionIdentity(root)
    let recomposes = 0
    const stop = observeSelectedModel(root, () => { recomposes += 1 })
    const observer = FakeMutationObserver.instances.at(-1)
    expect(observer).toBeDefined()
    expect(observer?.target).toBe(root)
    expect(observer?.options?.attributeFilter).toEqual(expect.arrayContaining([
      'data-model-id',
      'data-provider-id',
      'title',
    ]))
    expect(recomposes).toBe(0)

    attrs['data-provider-id'] = 'xdpool-global'
    observer?.trigger()
    expect(readSelectionIdentity(root)).not.toBe(before)
    expect(recomposes).toBe(1)

    observer?.trigger()
    expect(recomposes).toBe(1)

    btn.textContent = 'DeepSeek-V4.1-Flash · x0.22 High'
    btn.title = btn.textContent
    observer?.trigger()
    expect(recomposes).toBe(2)

    attrs['data-model-id'] = 'deepseek-v4.1-flash-10170'
    observer?.trigger()
    expect(recomposes).toBe(3)

    stop?.()
    expect(observer?.disconnected).toBe(true)
  })
})

describe('#315 R2 pickLane 权威 provider、回退与精确 model id', () => {
  const exactModel = 'deepseek-v4.1-flash-1017'
  const staleLoomy = { id: 'loomy-old-model', name: 'Loomy Old · 免费' }
  const looseBuddy = { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash · x0.11' }
  const exactLoomy = { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek-V4.1-Flash · 免费' }

  function lanesForCatalog(): Map<string, Record<string, unknown>> {
    return new Map<string, Record<string, unknown>>([
      ['loomy', makeLane('loomy', { models: [staleLoomy], accounts: 1, metered: false })],
      ['buddy', makeLane('buddy', { models: [looseBuddy], total: 9000, accounts: 8 })],
      ['workbuddy', makeLane('workbuddy', { models: [exactLoomy], total: 8000, accounts: 4 })],
    ])
  }

  it('DOM 明确指定 channel-pack:loomy 时，即使目录滞后非空也不改判给 WorkBuddy', () => {
    const span = makeSpan({ 'data-model-id': exactModel, 'data-provider-id': 'channel-pack:loomy' })
    const root = makeRoot({ spans: [span], trigger: null })
    installDocument([root])
    installStorage()
    const raw = {
      status: undefined,
      spendChannels: [],
      spendRows: [],
      usage: [{ channel: 'workbuddy', region: 'global', model: exactModel, at: 2000 }],
    }
    const result = pick(exactModel, 0.11, raw, lanesForCatalog(), root)
    expect(result.lane?.id).toBe('loomy')
    expect(result.why).toBe('当前选择')
  })

  it('DOM provider 经 normalizeProviderId 映射到 lane 时同样权威', () => {
    const span = makeSpan({ 'data-model-id': exactModel, 'data-provider-id': 'xdpool-global' })
    const root = makeRoot({ spans: [span], trigger: null })
    installDocument([root])
    installStorage()
    const lanes = lanesForCatalog()
    lanes.set('workbuddy', makeLane('workbuddy', { models: [staleLoomy], total: 8000, accounts: 4 }))
    const raw = {
      status: undefined,
      spendChannels: [],
      spendRows: [],
      usage: [{ channel: 'buddy', region: 'cn', model: exactModel, at: 2000 }],
    }
    const result = pick(exactModel, 0.11, raw, lanes, root)
    expect(result.lane?.id).toBe('workbuddy')
    expect(result.why).toBe('当前选择')
  })

  it('DOM provider 尚无渠道快照时返回该 provider 的空壳，不借用别家余额或历史', () => {
    const span = makeSpan({ 'data-model-id': exactModel, 'data-provider-id': 'channel-pack:lagging' })
    const root = makeRoot({ spans: [span], trigger: null })
    installDocument([root])
    installStorage()
    const raw = {
      status: undefined,
      spendChannels: [],
      spendRows: [],
      usage: [{ channel: 'workbuddy', region: 'global', model: exactModel, at: 2000 }],
    }
    const result = pick(exactModel, 0.11, raw, lanesForCatalog(), root)
    expect(result.lane?.id).toBe('lagging')
    expect(result.lane?.total).toBeUndefined()
    expect(result.lane?.models).toEqual([])
    expect(result.why).toBe('当前选择')
  })

  it('没有 DOM 权威信号时 localStorage provider 仍受目录校验，不被当成事实', () => {
    const root = makeRoot({ spans: [], trigger: null })
    installDocument([root])
    installStorage({
      'dsh.model.selection': JSON.stringify({
        current: { providerId: 'channel-pack:loomy', model: exactModel },
      }),
    })
    const raw = {
      status: undefined,
      spendChannels: [],
      spendRows: [],
      usage: [{ channel: 'workbuddy', region: 'global', model: exactModel, at: 2000 }],
    }
    const result = pick(exactModel, 0.11, raw, lanesForCatalog(), root)
    expect(result.lane?.id).toBe('workbuddy')
    expect(result.why).toBe('最近一次调用')
  })

  it('截断展示名不妨碍历史 usage 用精确 model id 压过更新但宽松匹配的别家记录', () => {
    const span = makeSpan({ 'data-model-id': exactModel })
    const btn = makeButton('DeepSeek-V4.1-Flash · x0.11 High')
    const root = makeRoot({ spans: [span], buttons: [btn], trigger: btn })
    installDocument([root])
    installStorage()
    const caption = readSelectedCaption(root)
    expect(caption?.model).toBe('DeepSeek-V4.1-Flash')
    expect(caption?.matchModel).toBe(exactModel)
    const lanes = new Map<string, Record<string, unknown>>([
      ['loomy', makeLane('loomy', { models: [exactLoomy], accounts: 1, metered: false })],
      ['buddy', makeLane('buddy', { models: [looseBuddy], total: 9000, accounts: 8 })],
    ])
    const raw = {
      status: undefined,
      spendChannels: [],
      spendRows: [],
      usage: [
        { channel: 'buddy', region: 'cn', model: looseBuddy.id, at: 3000 },
        { channel: 'loomy', region: '', model: exactModel, at: 1000 },
      ],
    }
    const result = pick(caption?.matchModel ?? '', caption?.multiplier, raw, lanes, root)
    expect(result.lane?.id).toBe('loomy')
    expect(result.why).toBe('最近一次调用')
  })

  it('今日账本同样先选精确 model id，再在精确集合内比请求数', () => {
    const root = makeRoot({ spans: [], trigger: null })
    installDocument([root])
    installStorage()
    const lanes = new Map<string, Record<string, unknown>>([
      ['loomy', makeLane('loomy', { models: [exactLoomy], accounts: 1, metered: false })],
      ['buddy', makeLane('buddy', { models: [looseBuddy], total: 9000, accounts: 8 })],
    ])
    const raw = {
      status: undefined,
      spendChannels: [],
      usage: [],
      spendRows: [
        { channel: 'buddy', model: looseBuddy.id, requests: 100 },
        { channel: 'loomy', model: exactModel, requests: 1 },
      ],
    }
    const result = pick(exactModel, 0.11, raw, lanes, root)
    expect(result.lane?.id).toBe('loomy')
    expect(result.why).toBe('今天的调用记录')
  })

  it('模型目录评分中精确 id 命中高于余额、账号数和倍率启发式', () => {
    const root = makeRoot({ spans: [], trigger: null })
    installDocument([root])
    installStorage()
    const lanes = new Map<string, Record<string, unknown>>([
      ['loomy', makeLane('loomy', { models: [exactLoomy], accounts: 1, metered: false })],
      ['buddy', makeLane('buddy', { models: [looseBuddy], total: 9000, accounts: 8 })],
    ])
    const raw = { status: undefined, spendChannels: [], spendRows: [], usage: [] }
    const result = pick(exactModel, 0.11, raw, lanes, root)
    expect(result.lane?.id).toBe('loomy')
    expect(result.why).toContain('模型目录')
  })
})
