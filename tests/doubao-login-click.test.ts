/**
 * The auto-click on Doubao's「登录」button: which of the two strategies ran.
 *
 * Doubao's login button handlers listen on `pointerdown` / `mousedown`, so a bare
 * `HTMLElement.click()` (which only dispatches `click`) never fires them — the QR code
 * never opens and the user has to find the button themselves. The click is therefore
 * two-level: a trusted browser-process mouse event at the button's center, falling back
 * to a synthetic dispatchEvent sequence when no clickable box exists.
 *
 * The outcome is three-state on purpose: a test that only asserts "did not throw" would
 * stay green if the whole thing were replaced with `loginEl.click()`.
 *
 * @module dsh-xdpool/tests/doubao-login-click
 */
import { describe, expect, it, vi } from 'vitest'
import { clickDoubaoLoginButton } from '../src/doubao-auth.ts'

/** One queued CDP answer: the value `Runtime.evaluate` should return. */
type Script = { evaluate?: unknown } | { error?: string }

/** Records what was sent and answers from a queue. */
function fakeWebSocket(queue: Script[]): {
  sent: { method: string; params: Record<string, unknown> }[]
  restore: () => void
} {
  const sent: { method: string; params: Record<string, unknown> }[] = []
  // A plain function, not an arrow: the production code news it up (`new Ctor(...)`),
  // and vi.fn of an arrow is not constructable.
  const Ctor = vi.fn(function (_url: string) {
    const listeners: Record<string, Array<(event: unknown) => void>> = {}
    const socket = {
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        listeners[type] = [...(listeners[type] ?? []), listener]
      },
      send: (data: string) => {
        const message = JSON.parse(data) as { method: string; params: Record<string, unknown> }
        sent.push({ method: message.method, params: message.params })
        const script = queue.shift()
        const payload = script !== undefined && 'error' in script
          ? { id: 1, error: { message: script.error } }
          : { id: 1, result: { value: script !== undefined ? (script as { evaluate?: unknown }).evaluate : undefined } }
        // Deliver asynchronously, like a real socket.
        setTimeout(() => {
          listeners['message']?.forEach(l => l({ data: JSON.stringify(payload) }))
        }, 0)
      },
      close: () => {},
    }
    // Fire `open` on the next tick: production registers its listeners right
    // after `new Ctor(...)`, so a synchronous fire inside the constructor
    // would reach nobody.
    setTimeout(() => {
      listeners['open']?.forEach(l => l({}))
    }, 0)
    return socket
  })
  const previous = (globalThis as { WebSocket?: unknown }).WebSocket
  Object.assign(globalThis, { WebSocket: Ctor })
  return {
    sent,
    restore: () => Object.assign(globalThis, { WebSocket: previous }),
  }
}

describe('clickDoubaoLoginButton', () => {
  it('clicks with a trusted browser-process mouse event at the button center', async () => {
    const fake = fakeWebSocket([{ evaluate: { x: 640, y: 320 } }])
    const outcome = await clickDoubaoLoginButton('ws://page', () => {})
    expect(outcome).toBe('trusted')
    // Locate first, then mousePressed + mouseReleased, in order, at the located point.
    expect(fake.sent.map(call => call.method)).toEqual([
      'Runtime.evaluate',
      'Input.dispatchMouseEvent',
      'Input.dispatchMouseEvent',
    ])
    const [pressed, released] = fake.sent.filter(call => call.method === 'Input.dispatchMouseEvent')
    expect(pressed?.params).toEqual({ type: 'mousePressed', x: 640, y: 320, button: 'left', buttons: 1, clickCount: 1 })
    expect(released?.params).toEqual({ type: 'mouseReleased', x: 640, y: 320, button: 'left', buttons: 0, clickCount: 1 })
    fake.restore()
  })

  it('falls back to the synthetic event sequence when the button has no clickable box', async () => {
    const fake = fakeWebSocket([
      { evaluate: 'no-box' },
      { evaluate: true },
    ])
    const outcome = await clickDoubaoLoginButton('ws://page', () => {})
    expect(outcome).toBe('synthetic')
    // No Input.dispatchMouseEvent at all — there was no point to click.
    expect(fake.sent.filter(call => call.method === 'Input.dispatchMouseEvent')).toEqual([])
    expect(fake.sent[0]?.method).toBe('Runtime.evaluate')
    fake.restore()
  })

  it('reports not-found when the button is gone before the synthetic dispatch', async () => {
    // The second evaluate must be READ: between the two, the page may have swapped the
    // button (QR auto-refresh) and dispatching to nothing would still log "clicked".
    const fake = fakeWebSocket([
      { evaluate: 'no-box' },
      { evaluate: false },
    ])
    const outcome = await clickDoubaoLoginButton('ws://page', () => {})
    expect(outcome).toBe('not-found')
    fake.restore()
  })

  it('reports not-found when there is no login button at all', async () => {
    const fake = fakeWebSocket([{ evaluate: 'not-found' }])
    const outcome = await clickDoubaoLoginButton('ws://page', () => {})
    expect(outcome).toBe('not-found')
    // Exactly one evaluate: the locate pass. No dispatch, no mouse events.
    expect(fake.sent).toHaveLength(1)
    fake.restore()
  })

  it('treats a covered button as synthetic (trusted clicks land on the overlay)', async () => {
    const fake = fakeWebSocket([
      { evaluate: 'covered' },
      { evaluate: true },
    ])
    const outcome = await clickDoubaoLoginButton('ws://page', () => {})
    expect(outcome).toBe('synthetic')
    fake.restore()
  })

  it('throws when CDP fails instead of claiming a click', async () => {
    // The caller (browserLogin) catches this and tells the user they can click
    // manually — the click is a convenience, never a precondition.
    const fake = fakeWebSocket([{ error: 'cannot find context' }])
    await expect(clickDoubaoLoginButton('ws://page', () => {})).rejects.toThrow(/cannot find context/)
    fake.restore()
  })
})
