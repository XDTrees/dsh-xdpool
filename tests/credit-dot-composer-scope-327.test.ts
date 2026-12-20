/**
 * #327: CreditDot sits in `[data-composer-dock]`, a child of `[data-composer-seat]`,
 * while the model selector is under the seat's card sibling. The scope must be the
 * owning seat, not the nearer dock, and must stay isolated per composer input.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  composerScopeOf,
  readActiveModelContext,
  readSelectedCaption,
  readSelectionIdentity,
} from '../src/client/credit-dot-match.ts'

type Attrs = Record<string, string>

beforeEach(() => {
  ;(globalThis as unknown as Record<string, unknown>).document = {
    querySelectorAll: () => [],
    querySelector: () => null,
  }
})

afterEach(() => {
  delete (globalThis as unknown as Record<string, unknown>).document
})

class FakeElement {
  readonly tag: string
  readonly attrs: Attrs
  readonly children: FakeElement[] = []
  parent: FakeElement | undefined
  text = ''

  constructor(tag: string, attrs: Attrs = {}) {
    this.tag = tag
    this.attrs = attrs
  }

  append(...children: FakeElement[]): this {
    for (const child of children) {
      child.parent = this
      this.children.push(child)
    }
    return this
  }

  get textContent(): string {
    return this.text !== '' ? this.text : this.children.map(child => child.textContent).join(' ')
  }

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null
  }

  matches(selectorList: string): boolean {
    return selectorList.split(',').some(raw => this.matchesOne(raw.trim()))
  }

  private matchesOne(selector: string): boolean {
    if (selector === 'button') return this.tag === 'button'
    if (selector === '[data-model-id]') return this.attrs['data-model-id'] !== undefined
    if (selector === '[data-composer-seat]') return this.attrs['data-composer-seat'] !== undefined
    if (selector === '[data-composer-dock]') return this.attrs['data-composer-dock'] !== undefined
    if (selector === 'button[aria-haspopup="menu"][title*="·"]') {
      return this.tag === 'button' && this.attrs['aria-haspopup'] === 'menu' && (this.attrs['title'] ?? '').includes('·')
    }
    if (selector === 'button[data-selection-focus]') {
      return this.tag === 'button' && this.attrs['data-selection-focus'] !== undefined
    }
    if (selector === '[class*="trigger"][title*="·"]') {
      return (this.attrs['class'] ?? '').includes('trigger') && (this.attrs['title'] ?? '').includes('·')
    }
    return false
  }

  closest(selector: string): FakeElement | null {
    let current: FakeElement | undefined = this
    while (current !== undefined) {
      if (current.matches(selector)) return current
      current = current.parent
    }
    return null
  }

  descendants(): FakeElement[] {
    return this.children.flatMap(child => [child, ...child.descendants()])
  }

  querySelectorAll(selector: string): FakeElement[] {
    return this.descendants().filter(node => node.matches(selector))
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

interface InputFixture {
  seat?: FakeElement
  dock: FakeElement
  anchor: FakeElement
  span: FakeElement
  button: FakeElement
}

function makeSeatInput(provider: string, model: string, label: string): InputFixture & { seat: FakeElement } {
  const seat = new FakeElement('div', { 'data-composer-seat': '' })
  const card = new FakeElement('div', { 'data-composer-card': '' })
  const span = new FakeElement('span', { 'data-model-id': model, 'data-provider-id': provider })
  const button = new FakeElement('button', {
    'aria-haspopup': 'menu',
    'data-selection-focus': '',
    'title': `${label} · x0.11`,
  })
  button.text = `${label} · x0.11 High`
  card.append(span, button)
  const dock = new FakeElement('div', { 'data-composer-dock': '' })
  const anchor = new FakeElement('span', { 'data-credit-dot': '' })
  dock.append(anchor)
  seat.append(card, dock)
  return { seat, dock, anchor, span, button }
}

describe('#327 composerScopeOf ownership', () => {
  it('prefers the owning seat over the nearer dock and reads the sibling model selector', () => {
    const input = makeSeatInput('trae', 'deepseek-v4.1-flash-1214', 'DeepSeek-V4.1-Flash')
    expect(input.anchor.closest('[data-composer-dock]')).toBe(input.dock)
    const scope = composerScopeOf(input.anchor)
    expect(scope).toBe(input.seat)
    expect(scope).not.toBe(input.dock)
    expect(readActiveModelContext(scope)).toEqual({
      modelId: 'deepseek-v4.1-flash-1214',
      providerId: 'trae',
      labelText: 'DeepSeek-V4.1-Flash · x0.11 DeepSeek-V4.1-Flash · x0.11 High',
    })
    expect(readSelectedCaption(scope)).toEqual({
      model: 'DeepSeek-V4.1-Flash',
      matchModel: 'deepseek-v4.1-flash-1214',
      multiplier: 0.11,
    })
  })

  it('falls back to the dock when the host has no seat wrapper', () => {
    const dock = new FakeElement('div', { 'data-composer-dock': '' })
    const span = new FakeElement('span', { 'data-model-id': 'dock-model', 'data-provider-id': 'dock-provider' })
    const anchor = new FakeElement('span', { 'data-credit-dot': '' })
    dock.append(span, anchor)
    const scope = composerScopeOf(anchor)
    expect(scope).toBe(dock)
    expect(readActiveModelContext(scope)).toEqual({
      modelId: 'dock-model',
      providerId: 'dock-provider',
      labelText: '',
    })
  })

  it('returns the nearest owning seat when seats are nested', () => {
    const outer = makeSeatInput('xdpool', 'outer-model', 'Outer Model')
    const inner = makeSeatInput('trae', 'inner-model', 'Inner Model')
    outer.seat.append(inner.seat)
    const scope = composerScopeOf(inner.anchor)
    expect(scope).toBe(inner.seat)
    expect(scope).not.toBe(outer.seat)
    expect(readActiveModelContext(scope).modelId).toBe('inner-model')
    expect(readActiveModelContext(scope).providerId).toBe('trae')
  })

  it('keeps sibling inputs isolated regardless of lookup order', () => {
    const first = makeSeatInput('xdpool', 'first-model', 'First Model')
    const second = makeSeatInput('trae', 'second-model', 'Second Model')
    const third = makeSeatInput('channel-pack:loomy', 'third-model', 'Third Model')
    const app = new FakeElement('div').append(first.seat, second.seat, third.seat)
    const anchors = [third.anchor, first.anchor, second.anchor]
    const expected = [
      [third.seat, 'third-model', 'channel-pack:loomy'],
      [first.seat, 'first-model', 'xdpool'],
      [second.seat, 'second-model', 'trae'],
    ] as const
    anchors.forEach((anchor, index) => {
      const scope = composerScopeOf(anchor)
      const [seat, modelId, providerId] = expected[index]!
      expect(scope).toBe(seat)
      expect(scope).not.toBe(first.seat === seat ? second.seat : first.seat)
      expect(readActiveModelContext(scope)).toMatchObject({ modelId, providerId })
    })
    expect(readSelectionIdentity(first.seat as unknown as ParentNode))
      .not.toBe(readSelectionIdentity(second.seat as unknown as ParentNode))
    expect(app.querySelectorAll('[data-composer-seat]')).toHaveLength(3)
  })
})
