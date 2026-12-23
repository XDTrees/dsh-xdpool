/**
 * #326：单账号签到之后的刷新必须走 lane 自己的状态文档。
 *
 * 4db0dad 只修了「签到请求」本身的分流；签到成功后 `claimOne` 仍按
 * `supportsCreditStatus` 决定刷新路径，而 buddy/workbuddy 的名册恰好声明了
 * `credits.status/claim`，于是每次签到成功都会再调一次 pack 的
 * `credits.status` / `credits.balances`。pack 用它自己账号库里的
 * `buddy-xxxxxxxx` 行作答，写进卡片后本池 16 位 hex id 的签到行被整组换掉，
 * 已读到的余额也会被清空或标错。
 *
 * 全部是模拟数据与假 fetch：不接触真实账号、凭据或调度。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-dom', () => ({ createPortal: () => null }))

import {
  applyLaneStatusRefresh,
  createRefreshSequencer,
  requestLaneStatusRefresh,
  runSingleAccountCheckin,
} from '../src/client/ChannelPoolSection.tsx'
import { POOL_CHECKIN_PATH, POOL_STATUS_PATH } from '../src/status-paths.ts'
import { localDateKey } from '../src/client/pool-health.ts'

const ROOT = join(import.meta.dirname, '..')
const section = readFileSync(join(ROOT, 'src', 'client', 'ChannelPoolSection.tsx'), 'utf8')

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const STATUS_DOC = {
  ok: true,
  accounts: [
    { id: 'pool-cn-1', label: '甲', nickname: '甲', credits: { total: 110 }, checkin: { todayCheckedIn: true, todayCredit: 10 } },
    { id: 'pool-cn-2', label: '乙', nickname: '乙' },
  ],
  selection: { enabledModelIds: [] },
}

describe('#326 the lane refresh reads the plugin status document', () => {
  it('GETs the lane region and maps accounts + today rows', async () => {
    const calls: string[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input))
      return jsonResponse(STATUS_DOC)
    }) as unknown as typeof fetch
    vi.stubGlobal('fetch', fetchImpl)
    try {
      const reading = await requestLaneStatusRefresh('buddy')
      expect(reading.ok).toBe(true)
      if (!reading.ok) return
      expect(calls).toEqual([`${POOL_STATUS_PATH}?region=cn`])
      expect(reading.accounts.map(account => account.id)).toEqual(['pool-cn-1', 'pool-cn-2'])
      expect(reading.accounts[0]?.credits?.total).toBe(110)
      expect(reading.checkin).toEqual([
        { accountId: 'pool-cn-1', nickname: '甲', observedOn: localDateKey(), todayCheckedIn: true, todayCredit: 10 },
      ])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('maps the other lane to its own region', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', (async (input: RequestInfo | URL) => {
      urls.push(String(input))
      return jsonResponse({ ...STATUS_DOC, region: 'global' })
    }) as unknown as typeof fetch)
    try {
      await requestLaneStatusRefresh('workbuddy')
      expect(urls).toEqual([`${POOL_STATUS_PATH}?region=global`])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('refuses a non-lane provider without touching the network', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    vi.stubGlobal('fetch', fetchImpl)
    try {
      await expect(requestLaneStatusRefresh('trae')).resolves.toEqual({
        ok: false,
        message: '不是 lane 账号，无法按 lane 刷新',
      })
      expect(fetchImpl).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('reports a refused or unreachable status read instead of blanking the card', async () => {
    vi.stubGlobal('fetch', (async () => jsonResponse({ error: 'boom' }, 500)) as unknown as typeof fetch)
    try {
      await expect(requestLaneStatusRefresh('buddy')).resolves.toEqual({ ok: false, message: 'HTTP 500' })
    } finally {
      vi.unstubAllGlobals()
    }
    vi.stubGlobal('fetch', (async () => { throw new Error('network down') }) as unknown as typeof fetch)
    try {
      await expect(requestLaneStatusRefresh('buddy')).resolves.toEqual({ ok: false, message: 'network down' })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('#326 folding a lane reading into the card', () => {
  const entry = {
    channel: { id: 'buddy' },
    accounts: [
      { id: 'pool-cn-1', provider: 'buddy', enabled: true, nickname: '甲', credits: { total: 100 } },
      { id: 'pool-cn-2', provider: 'buddy', enabled: true, nickname: '乙', credits: { total: 50 } },
    ],
    statuses: [
      { accountId: 'pool-cn-2', nickname: '乙', observedOn: localDateKey(), todayCheckedIn: true, todayCredit: 5 },
    ],
    balances: [{ accountId: 'buddy-1234', balance: { total: 999 } }],
    balancePending: true,
    balanceError: 'pack refused',
  }

  it('updates the checked-in row and its credits, and clears pack-shaped leftovers', () => {
    const next = applyLaneStatusRefresh(entry, {
      accounts: [
        { id: 'pool-cn-1', provider: 'buddy', enabled: true, nickname: '甲', credits: { total: 110 } },
        { id: 'pool-cn-2', provider: 'buddy', enabled: true, nickname: '乙' },
      ],
      checkin: [{ accountId: 'pool-cn-1', nickname: '甲', observedOn: localDateKey(), todayCheckedIn: true, todayCredit: 10 }],
    })
    expect(next.accounts[0]?.credits?.total).toBe(110)
    // 这次没读到 credits 的账号保留上一次的总额，而不是被清成「—」。
    expect(next.accounts[1]?.credits?.total).toBe(50)
    // 今天已签的账号这次没有 checkin 行：unknown 行不能把已知的「已签」打回未签。
    const second = next.statuses.find(row => row.accountId === 'pool-cn-2')
    expect(second?.todayCheckedIn).toBe(true)
    const first = next.statuses.find(row => row.accountId === 'pool-cn-1')
    expect(first?.todayCheckedIn).toBe(true)
    expect(first?.todayCredit).toBe(10)
    // pack 命名的余额行与错误一起消失，余额只认 account.credits。
    expect(next.balances).toEqual([])
    expect(next.balancePending).toBe(false)
    expect(next.balanceError).toBeUndefined()
    // 没有任何 pack id 混进结果。
    for (const row of next.statuses) expect(row.accountId).not.toMatch(/^buddy-/u)
    for (const row of next.accounts) expect(row.id).not.toMatch(/^buddy-/u)
  })

  it('is idempotent and never blanks a populated card on an empty reading', () => {
    const reading = {
      accounts: [{ id: 'pool-cn-1', provider: 'buddy', enabled: true, nickname: '甲', credits: { total: 110 } }],
      checkin: [{ accountId: 'pool-cn-1', nickname: '甲', observedOn: localDateKey(), todayCheckedIn: true, todayCredit: 10 }],
    }
    const once = applyLaneStatusRefresh(entry, reading)
    const twice = applyLaneStatusRefresh(once, reading)
    expect(twice).toEqual(once)
    const empty = applyLaneStatusRefresh(entry, { accounts: [], checkin: [] })
    expect(empty.accounts).toHaveLength(2)
  })
})

describe('#326 a simulated single-account check-in then refresh hits only lane paths', () => {
  it('never calls the pack for the lane, before or after the check-in', async () => {
    const urls: string[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      urls.push(url)
      if (url === POOL_CHECKIN_PATH) return jsonResponse({ ok: true, alreadyCheckedIn: false, claim: { credit: 10 } })
      if (url === `${POOL_STATUS_PATH}?region=cn`) return jsonResponse(STATUS_DOC)
      throw new Error(`unexpected request: ${url}`)
    }) as unknown as typeof fetch
    const pack = vi.fn()

    const checked = await runSingleAccountCheckin('buddy', 'pool-cn-1', {
      accounts: [{ id: 'pool-cn-1' }, { id: 'pool-cn-2' }],
      fetchImpl,
      callPackImpl: pack as never,
    })
    expect(checked).toEqual({
      ok: true,
      outcome: { accountId: 'pool-cn-1', kind: 'claimed', credit: 10 },
    })

    const reading = await requestLaneStatusRefresh('buddy', fetchImpl)
    expect(reading.ok).toBe(true)
    if (!reading.ok) return
    const next = applyLaneStatusRefresh({
      channel: { id: 'buddy' },
      accounts: [{ id: 'pool-cn-1', provider: 'buddy', enabled: true, nickname: '甲' }],
      statuses: [],
      balances: [],
      balancePending: true,
    }, reading)

    expect(pack).not.toHaveBeenCalled()
    expect(urls).toEqual([POOL_CHECKIN_PATH, `${POOL_STATUS_PATH}?region=cn`])
    expect(next.accounts[0]?.credits?.total).toBe(110)
    expect(next.statuses.find(row => row.accountId === 'pool-cn-1')?.todayCheckedIn).toBe(true)
  })
})

describe('#326 the wiring keeps the lane refresh off the pack path', () => {
  it('short-circuits refreshCreditStatuses before the pack call', () => {
    const body = section.slice(section.indexOf('const refreshCreditStatuses = async'), section.indexOf('const refreshBalances = async'))
    const laneBranch = body.indexOf('if (laneRegionOf(provider) !== undefined) {')
    const supports = body.indexOf('const supports = supportsCreditStatus(')
    const packCall = body.indexOf("callPack('credits.status'")
    expect(laneBranch).toBeGreaterThan(-1)
    expect(laneBranch).toBeLessThan(supports)
    expect(laneBranch).toBeLessThan(packCall)
    const branch = body.slice(laneBranch, supports)
    /* v3.5.9：`fresh` 由「刷新余额」传到 lane 读，默认轮询仍吃缓存。 */
    expect(branch).toContain('await requestLaneStatusRefresh(provider, fetch, { fresh })')
    expect(branch).toContain('applyLaneStatusRefresh(entry, reading)')
    expect(branch).not.toContain('callPack(')
  })

  it('short-circuits refreshBalances before the pack path', () => {
    const body = section.slice(section.indexOf('const refreshBalances = async'), section.indexOf('const refreshOwnWallet') === -1 ? undefined : section.indexOf('const refreshOwnWallet'))
    const laneBranch = body.indexOf('if (laneRegionOf(provider) !== undefined) {')
    const inlineStatus = body.indexOf('void refreshCreditStatuses(provider, currentToken)')
    const packCall = body.indexOf("callPack('credits.balances'")
    expect(laneBranch).toBeGreaterThan(-1)
    expect(laneBranch).toBeLessThan(inlineStatus)
    expect(laneBranch).toBeLessThan(packCall)
    // Just the `if` block: the comment after it mentions credits.status too.
    // (The source is CRLF in the working tree, so locate the closing brace
    // relative to the next anchor instead of matching a newline.)
    const branchEnd = body.lastIndexOf('    }', inlineStatus)
    expect(branchEnd).toBeGreaterThan(laneBranch)
    const branch = body.slice(laneBranch, branchEnd)
    expect(branch).toContain('balancePending: false')
    expect(branch).not.toContain('credits.status')
    expect(branch).not.toContain('credits.balances')
    expect(branch).not.toContain('refreshCreditStatuses(provider)')
  })

  it('stops asking the pack for a lane check-in state during load', () => {
    expect(section).toContain(
      "const statuses = laneRegionOf(provider) !== undefined || provider === 'doubao' || provider === 'marvis' || !wantStatus",
    )
  })

  it('keeps claimOne refreshing through both paths, in order', () => {
    const body = section.slice(section.indexOf('const claimOne = async'), section.indexOf('Claim the ONE-OFF rewards'))
    expect(body).toContain('await runCheckinRefreshChain({')
    expect(body).toContain('refreshCreditStatuses,')
    expect(body).toContain('refreshBalances,')
  })
})

/** A promise you resolve by hand, for out-of-order response tests. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

describe('#326 refresh responses obey the per-channel generation', () => {
  const initial = {
    channel: { id: 'buddy' },
    accounts: [
      { id: 'pool-cn-1', provider: 'buddy', enabled: true, nickname: '甲', credits: { total: 100 } },
      { id: 'pool-cn-2', provider: 'buddy', enabled: true, nickname: '乙', credits: { total: 100 } },
    ],
    statuses: [],
  }
  const newerReading = {
    accounts: [
      { id: 'pool-cn-1', provider: 'buddy', enabled: true, nickname: '甲', credits: { total: 110 } },
      { id: 'pool-cn-2', provider: 'buddy', enabled: true, nickname: '乙', credits: { total: 115 } },
    ],
    checkin: [],
  }
  const olderReading = {
    accounts: [
      { id: 'pool-cn-1', provider: 'buddy', enabled: true, nickname: '甲', credits: { total: 110 } },
      { id: 'pool-cn-2', provider: 'buddy', enabled: true, nickname: '乙', credits: { total: 100 } },
    ],
    checkin: [],
  }

  it('keeps A=110 / B=115 when the newer answer lands before the older one', async () => {
    const sequencer = createRefreshSequencer()
    const oldToken = sequencer.begin('buddy')
    const newToken = sequencer.begin('buddy')
    let state = initial
    const apply = (token: number, reading: typeof newerReading): void => {
      if (sequencer.isCurrent('buddy', token)) state = applyLaneStatusRefresh(state, reading)
    }
    const oldAnswer = deferred<typeof olderReading>()
    const newAnswer = deferred<typeof newerReading>()
    const oldRun = oldAnswer.promise.then(reading => { apply(oldToken, reading) })
    const newRun = newAnswer.promise.then(reading => { apply(newToken, reading) })

    newAnswer.resolve(newerReading)
    await newRun
    expect(state.accounts.map(account => account.credits?.total)).toEqual([110, 115])

    oldAnswer.resolve(olderReading)
    await oldRun
    // The late older answer is dropped, so B does not roll back to 100.
    expect(state.accounts.map(account => account.credits?.total)).toEqual([110, 115])
  })

  it('does not resurrect an account removed while its refresh was in flight', async () => {
    const sequencer = createRefreshSequencer()
    const token = sequencer.begin('buddy')
    let state: typeof initial = initial
    const answer = deferred<typeof newerReading>()
    const run = answer.promise.then(reading => {
      if (sequencer.isCurrent('buddy', token)) state = applyLaneStatusRefresh(state, reading)
    })

    // The user removes B; the action invalidates the in-flight refresh.
    state = { ...state, accounts: state.accounts.filter(account => account.id !== 'pool-cn-2') }
    sequencer.invalidate('buddy')

    answer.resolve(newerReading)
    await run
    expect(state.accounts.map(account => account.id)).toEqual(['pool-cn-1'])
  })

  it('keeps channels independent: X advancing does not cancel Y', () => {
    const sequencer = createRefreshSequencer()
    const buddy = sequencer.begin('buddy')
    const workbuddy = sequencer.begin('workbuddy')
    sequencer.invalidate('buddy')
    expect(sequencer.isCurrent('workbuddy', workbuddy)).toBe(true)
    expect(sequencer.isCurrent('buddy', buddy)).toBe(false)
  })

  it('invalidates in-flight refreshes on a full load and on account mutations', () => {
    const loadBody = section.slice(section.indexOf('const load = async ()'), section.indexOf('const loadWithRetry ='))
    expect(loadBody).toContain('refreshSeq.current.invalidateAll')
    for (const anchor of ['const claimOne = async', 'const claim = async', 'const preferAccount = async']) {
      const body = section.slice(section.indexOf(anchor), section.indexOf(anchor) + 900)
      expect(body).toContain('refreshSeq.current.invalidate(provider)')
    }
    const restore = section.slice(section.indexOf('const restoreIgnored = async'), section.indexOf('const accountAction = async'))
    expect(restore).toContain('refreshSeq.current.invalidate(provider)')
    const action = section.slice(section.indexOf('const accountAction = async'), section.indexOf('const accountAction = async') + 900)
    expect(action).toContain('refreshSeq.current.invalidate(provider)')
  })
})
