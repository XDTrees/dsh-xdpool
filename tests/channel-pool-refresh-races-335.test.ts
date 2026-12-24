/**
 * #335: refresh and load races on the channel pool page.
 *
 * - a check-in status refresh must not be followed by a balance refresh when the
 *   status answer was invalidated;
 * - a full load must not roll back accounts refreshed while its slow sweeps were
 *   in flight;
 * - an un-ignore is verified across both lanes, because a legacy ignore record
 *   has no region.
 *
 * Exercise both the refresh helpers and the actual channel card, with synthetic
 * responses and no browser or user data.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isValidElement, type ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-dom', () => ({ createPortal: () => null }))

// Only supply the hook lifecycle. The component, its event handlers, the RPC
// readers and the JSX elements inspected below are the production ones.
const hooks = vi.hoisted(() => {
  const slots: unknown[] = []
  const effects: Array<() => unknown> = []
  let cursor = 0
  let mounted = false
  function useState(initial: unknown) {
    const index = cursor++
    if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
    return [slots[index], (value: unknown) => {
      slots[index] = typeof value === 'function' ? value(slots[index]) : value
    }]
  }
  return {
    begin() { cursor = 0 },
    reset() {
      mounted = false
      slots.length = 0
      effects.length = 0
    },
    mount() {
      mounted = true
      for (const run of effects.splice(0)) run()
    },
    useState,
    useRef: (current: unknown) => useState({ current })[0],
    useEffect(run: () => unknown, deps?: unknown[]) {
      if (!mounted && deps?.length === 0) effects.push(run)
    },
    useCallback: (fn: unknown) => fn,
  }
})

vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useState: hooks.useState,
  useRef: hooks.useRef,
  useEffect: hooks.useEffect,
  useCallback: hooks.useCallback,
}))

import {
  ChannelPoolSection,
  accountListedInAnyRegion,
  applyLaneStatusRefresh,
  createRefreshSequencer,
  generationSnapshotOf,
  invalidatePoolSnapshot,
  isLoadGenerationCurrent,
  runCheckinRefreshChain,
  shouldRefreshBalanceAfterCheckin,
} from '../src/client/ChannelPoolSection.tsx'

const ROOT = join(import.meta.dirname, '..')
const section = readFileSync(join(ROOT, 'src', 'client', 'ChannelPoolSection.tsx'), 'utf8')

interface LaneEntry {
  channel: { id: string }
  accounts: { id: string }[]
}

interface CardProps {
  className?: string
  children?: ReactNode
  'data-action'?: string
  'aria-haspopup'?: string
  disabled?: boolean
  onClick?: () => unknown
}

function cardElements(node: ReactNode): CardProps[] {
  if (Array.isArray(node)) return node.flatMap(cardElements)
  if (!isValidElement<CardProps>(node)) return []
  return [node.props, ...cardElements(node.props.children)]
}

function renderCard(active = 'buddy') {
  hooks.begin()
  const elements = cardElements(ChannelPoolSection({ active }))
  const text = (name: string) => elements.find(props => props.className?.split(' ').includes(name))?.children
  return {
    asset: text('ic-asset-total'),
    balance: text('ic-acct-balance'),
    badge: text('ic-acct-checkin'),
    actions: elements.find(props => props['aria-haspopup'] === 'menu' && props.className === 'ic-btn')?.onClick,
    refresh: elements.find(props => props.children === '刷新余额')?.onClick,
    retry: elements.find(props => props.children === '重试')?.onClick,
    checkin: elements.find(props => props['data-action'] === 'checkin' && !props.disabled)?.onClick,
  }
}

function deferred() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

it.each(['late lane', 'empty facts', 'late facts'])('keeps the check-in card, snapshot and load result current (%s)', async race => {
  const otherLane = deferred()
  const facts = deferred()
  let phase: 'initial' | 'offline' | 'reload' = 'initial'
  let signed = false
  let readOldX = false
  let readingFacts = false
  const totals: number[] = []
  const lane = (id: string, total: number, checked = false) => json({
    accounts: [{ id, credits: { total }, checkin: { todayCheckedIn: checked } }],
    models: [{ id: 'model-X' }],
  })
  vi.stubGlobal('localStorage', {
    getItem: () => null,
    setItem: (_key: string, raw: string) => {
      const balance = JSON.parse(raw).channels?.buddy?.balance
      if (typeof balance === 'number') totals.push(balance)
    },
  })
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/dsh-xdpool/channels') return phase === 'offline' ? json({}, 503) : json({ channels: [
      { id: 'buddy', name: 'X', credits: { claim: true, status: true } },
      { id: 'workbuddy', name: 'Y', credits: { status: true } },
    ] })
    if (path === '/api/channel-pack') return json({ result: { ok: true, value: {
      statuses: { buddy: { accounts: { total: 1, enabled: 1 }, models: { total: 1 } } },
    } } })
    if (path === '/dsh-xdpool/checkin') {
      signed = true
      return json({ ok: true, claim: { credit: 10 } })
    }
    if (path === '/dsh-xdpool/status?region=cn') {
      if (phase === 'reload' && !signed) readOldX = true
      return lane('X', signed ? 110 : 100, signed)
    }
    if (path === '/dsh-xdpool/status?region=global') {
      if (phase === 'reload') await otherLane.promise
      return lane('Y', phase === 'reload' ? 85 : 70)
    }
    if (path === '/dsh-xdpool/channels/models') {
      if (phase === 'reload') {
        readingFacts = true
        await facts.promise
      }
      return json({ models: race === 'empty facts' ? {} : { buddy: [{ id: 'model-X', name: phase }] } })
    }
    return json({})
  })
  invalidatePoolSnapshot()
  const expected = { asset: '110', balance: '110', badge: '今日已签' }
  try {
    hooks.reset()
    renderCard()
    hooks.mount()
    await vi.waitFor(() => expect(renderCard()).toMatchObject({ asset: '100', balance: '100', badge: '今日未签' }))
    // A failed refresh exposes the actual retry button. Its handler starts
    // the full load whose return value we inspect, with X still on screen.
    phase = 'offline'
    renderCard().actions!()
    renderCard().refresh!()
    await vi.waitFor(() => expect(renderCard().retry).toBeTypeOf('function'))
    phase = 'reload'
    const loading = renderCard().retry!()
    await vi.waitFor(() => expect(readOldX).toBe(true))
    if (race === 'late facts') {
      otherLane.release()
      await vi.waitFor(() => expect(readingFacts).toBe(true))
    }
    expect(renderCard().asset).toBe('100')
    renderCard().checkin!()
    await vi.waitFor(() => expect(renderCard()).toMatchObject(expected))
    if (race !== 'late facts') {
      otherLane.release()
      await vi.waitFor(() => expect(readingFacts).toBe(true))
    }
    expect(renderCard()).toMatchObject(expected)
    expect(renderCard('workbuddy').asset).toBe('85')
    facts.release()
    const loaded = await loading
    expect(renderCard()).toMatchObject(expected)
    expect(loaded).toMatchObject([
      {
        accounts: [{ id: 'X', credits: { total: 110 } }],
        statuses: [{ todayCheckedIn: true }],
        balancePending: false,
        facts: race === 'empty facts' ? new Map() : new Map([['model-X', { id: 'model-X', name: 'reload' }]]),
      },
      { accounts: [{ id: 'Y', credits: { total: 85 } }], balancePending: false },
    ])
    expect(totals.at(-1)).toBe(110)
    // A new mount has no optimistic check-in flag: it must get the true badge
    // and credit total from the same in-memory snapshot as the loaded card.
    hooks.reset()
    expect(renderCard()).toMatchObject(expected)
    expect(renderCard('workbuddy').asset).toBe('85')
  } finally {
    otherLane.release()
    facts.release()
    hooks.reset()
    invalidatePoolSnapshot()
    vi.unstubAllGlobals()
  }
})

describe('#335 a check-in refresh chain does not advance a newer generation', () => {
  it('keeps a valid shared generation and applies both refreshes', async () => {
    const sequencer = createRefreshSequencer()
    const statusToken = sequencer.begin('buddy')
    const status = deferred()
    const refreshes: string[] = []
    const pending = runCheckinRefreshChain({
      provider: 'buddy',
      sequencer,
      token: statusToken,
      refreshCreditStatuses: async (provider, token) => {
        refreshes.push(`status:${provider}`)
        expect(token).toBe(statusToken)
        await status.promise
        return true
      },
      refreshBalances: async (provider, force, quiet, seq, token) => {
        refreshes.push(`balances:${provider}`)
        expect([force, quiet, seq, token]).toEqual([true, false, undefined, statusToken])
      },
    })
    expect(refreshes).toEqual(['status:buddy'])
    status.release()
    await pending
    expect(refreshes).toEqual(['status:buddy', 'balances:buddy'])
    expect(sequencer.current('buddy')).toBe(statusToken)
  })

  it.each([false, true])('stops if the generation changed during the status read (fresh=%s)', async fresh => {
    const sequencer = createRefreshSequencer()
    const statusToken = sequencer.begin('buddy')
    const status = deferred()
    const balanceCalls: number[] = []
    const pending = runCheckinRefreshChain({
      provider: 'buddy',
      sequencer,
      token: statusToken,
      refreshCreditStatuses: async () => {
        await status.promise
        return fresh
      },
      refreshBalances: async (_provider, _force, _quiet, _seq, token) => {
        balanceCalls.push(token!)
      },
    })
    const newerToken = sequencer.invalidate('buddy')
    status.release()
    await pending
    expect(balanceCalls).toEqual([])
    expect(sequencer.current('buddy')).toBe(newerToken)
    expect(shouldRefreshBalanceAfterCheckin(false, newerToken, newerToken)).toBe(false)
    expect(shouldRefreshBalanceAfterCheckin(false, statusToken, newerToken)).toBe(false)
    expect(shouldRefreshBalanceAfterCheckin(true, statusToken, newerToken)).toBe(false)
    expect(shouldRefreshBalanceAfterCheckin(true, newerToken, newerToken)).toBe(true)
  })
})

describe('#335 a late full load cannot roll back a newer channel refresh', () => {
  it('keeps observed generations and decides per channel', () => {
    const sequencer = createRefreshSequencer()
    const initial = [{ channel: { id: 'buddy' } }, { channel: { id: 'workbuddy' } }]
    const observed = generationSnapshotOf(initial, sequencer)
    expect(observed).toEqual({ buddy: 0, workbuddy: 0 })

    sequencer.begin('buddy')
    expect(isLoadGenerationCurrent(observed, 'buddy', sequencer)).toBe(false)
    expect(isLoadGenerationCurrent(observed, 'workbuddy', sequencer)).toBe(true)

    sequencer.invalidate('buddy')
    expect(isLoadGenerationCurrent(observed, 'buddy', sequencer)).toBe(false)
    expect(isLoadGenerationCurrent(observed, 'workbuddy', sequencer)).toBe(true)
    expect(isLoadGenerationCurrent(undefined, 'buddy', sequencer)).toBe(true)
  })

  it('binds the source to the load sweep and the refresh generation order', () => {
    const refreshBody = section.slice(section.indexOf('const refreshBalances = async'), section.indexOf('const claim = async'))
    const loadBody = section.slice(section.indexOf('const load = async ()'), section.indexOf('const loadWithRetry ='))
    expect(refreshBody).toMatch(/const currentToken = token \?\? refreshSeq\.current\.begin\(provider\)/u)
    expect(refreshBody).toMatch(/refreshSeq\.current\.isCurrent\(provider, currentToken\)/u)
    expect(loadBody).toContain('const observedGenerations = generationSnapshotOf(entriesRef.current, refreshSeq.current)')
    expect(loadBody).toContain('isLoadGenerationCurrent(observedGenerations, entry.channel.id, refreshSeq.current)')
  })
})

describe('#335 restore verification accepts a cross-lane account', () => {
  it('finds a legacy row that returned to either lane', () => {
    const entries: LaneEntry[] = [
      { channel: { id: 'buddy' }, accounts: [{ id: 'legacy' }] },
    ]
    expect(accountListedInAnyRegion(entries, 'legacy')).toBe(true)
    expect(accountListedInAnyRegion(entries, 'other')).toBe(false)
    expect(accountListedInAnyRegion([], 'legacy')).toBe(false)
  })

  it('refreshes the pool after a state-change failure, then verifies across lanes', () => {
    const restore = section.slice(section.indexOf('const restoreIgnored = async'), section.indexOf('const accountAction = async'))
    expect(restore).toContain('accountListedInAnyRegion(loaded, accountId)')
    expect(restore).not.toContain('accountListedIn(loaded, provider, accountId)')
    expect(restore).toContain('invalidatePoolSnapshot()')
    expect(restore).toContain('await load()')
  })
})

/**
 * 复审二（P2-2）：状态合并不能把「本轮查询失败」画成「绿点 + 旧余额」。
 *
 * `applyLaneStatusRefresh` 过去只要新行没有 credits 就补回上一次的数字，
 * 于是 401/网络失败在界面上看起来仍然是「正常 + 上次余额」。
 */
describe('lane 状态合并：失败就是失败', () => {
  it('本轮带 creditsErrorKind 时不回填旧余额', () => {
    const entry = {
      accounts: [{ id: 'a1', nickname: 'A', credits: { total: 10 } }],
      statuses: [],
    }
    const reading = {
      accounts: [{ id: 'a1', nickname: 'A', creditsErrorKind: 'network' }],
      checkin: [],
    }
    const next = applyLaneStatusRefresh(entry, reading)
    expect(next.accounts[0]?.credits).toBeUndefined()
    expect(next.accounts[0]?.creditsErrorKind).toBe('network')
  })

  it('没有错误时保留上一次读数（冷却或跳过）', () => {
    const entry = { accounts: [{ id: 'a1', credits: { total: 10 } }], statuses: [] }
    const reading = { accounts: [{ id: 'a1' }], checkin: [] }
    expect(applyLaneStatusRefresh(entry, reading).accounts[0]?.credits).toEqual({ total: 10 })
  })
})
