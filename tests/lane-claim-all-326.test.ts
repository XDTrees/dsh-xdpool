/**
 * #326 的残留：「一键全部领取」与整渠道 `claim()` 仍然把 `buddy` 当成 pack 渠道。
 *
 * 名册给国内版声明了 `credits.claim`（国际版只有 `status`），于是旧逻辑把它归成
 * `kind: 'pack'` 并调 `callPack('credits.claimAll', { provider: 'buddy' })`。pack
 * 对这条 lane 答 "unsupported provider"，而且它按自己账号库里的 id 认人 —— 本池
 * 的账号在那里一个都没有。结果就是「点了一键全部领取，WorkBuddy 永远失败」。
 *
 * 这里全部是模拟数据与假 fetch：不接触真实账号、凭据或调度。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-dom', () => ({ createPortal: () => null }))

import { laneClaimNotice, runLaneClaimAll } from '../src/client/ChannelPoolSection.tsx'
import { POOL_CHECKIN_PATH } from '../src/status-paths.ts'

const section = readFileSync(new URL('../src/client/ChannelPoolSection.tsx', import.meta.url), 'utf8')

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

interface Call {
  url: string
  body: unknown
}

function recordingFetch(answer: () => Response): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = []
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    })
    return answer()
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

describe('#326 the buddy lane is claimed through the plugin route', () => {
  const accounts = [{ id: 'pool-cn-1' }, { id: 'pool-cn-2' }]
  const buddy = { provider: 'buddy', name: 'WorkBuddy 国内版' }

  it('claims every account of the lane, one POST per account', async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse({ ok: true, alreadyCheckedIn: false, claim: { credit: 10 } }))
    const outcome = await runLaneClaimAll(buddy, accounts, fetchImpl)
    expect(outcome).toEqual({
      name: 'WorkBuddy 国内版',
      claimed: 2,
      alreadyClaimed: 0,
      failed: 0,
      credit: 20,
    })
    expect(calls.map(call => call.url)).toEqual([POOL_CHECKIN_PATH, POOL_CHECKIN_PATH])
    expect(calls.map(call => call.body)).toEqual([
      { accountId: 'pool-cn-1', provider: 'buddy', region: 'cn' },
      { accountId: 'pool-cn-2', provider: 'buddy', region: 'cn' },
    ])
  })

  it('keeps the international lane on its own region', async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse({ ok: true, alreadyCheckedIn: false, claim: { credit: 5 } }))
    await runLaneClaimAll({ provider: 'workbuddy', name: 'WorkBuddy 国际版' }, [{ id: 'pool-gl-1' }], fetchImpl)
    expect(calls).toEqual([
      {
        url: POOL_CHECKIN_PATH,
        body: { accountId: 'pool-gl-1', provider: 'workbuddy', region: 'global' },
      },
    ])
  })

  it('counts already-checked-in accounts as already claimed, not as failures', async () => {
    let seen = 0
    const { fetchImpl } = recordingFetch(() => {
      seen += 1
      return seen === 1
        ? jsonResponse({ ok: true, alreadyCheckedIn: false, claim: { credit: 7 } })
        : jsonResponse({ ok: true, alreadyCheckedIn: true })
    })
    const outcome = await runLaneClaimAll(buddy, accounts, fetchImpl)
    expect(outcome).toEqual({
      name: 'WorkBuddy 国内版',
      claimed: 1,
      alreadyClaimed: 1,
      failed: 0,
      credit: 7,
    })
  })

  it('reports a refused account with the route message and keeps going', async () => {
    let seen = 0
    const { fetchImpl } = recordingFetch(() => {
      seen += 1
      return seen === 1
        ? jsonResponse({ error: 'unknown account' }, 404)
        : jsonResponse({ ok: true, alreadyCheckedIn: false, claim: { credit: 3 } })
    })
    const outcome = await runLaneClaimAll(buddy, accounts, fetchImpl)
    expect(outcome).toMatchObject({ claimed: 1, alreadyClaimed: 0, failed: 1, credit: 3 })
    expect(outcome.error).toBe('unknown account')
  })

  it('refuses duplicate ids instead of claiming the same account twice', async () => {
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse({ ok: true, claim: { credit: 1 } }))
    const outcome = await runLaneClaimAll(buddy, [{ id: 'dup' }, { id: 'dup' }], fetchImpl)
    expect(calls).toHaveLength(0)
    expect(outcome).toMatchObject({ claimed: 0, alreadyClaimed: 0, failed: 2 })
    expect(outcome.error).toContain('唯一定位')
  })

  it('refuses an empty lane and a non-lane provider without any request', async () => {
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse({ ok: true }))
    expect(await runLaneClaimAll(buddy, [], fetchImpl)).toMatchObject({ failed: 1, error: '这个渠道没有可签到的账号' })
    expect(await runLaneClaimAll({ provider: 'trae', name: 'TRAE' }, accounts, fetchImpl))
      .toMatchObject({ failed: 1, error: '不是 lane 渠道，已拒绝领取' })
    expect(await runLaneClaimAll(buddy, undefined, fetchImpl)).toMatchObject({ failed: 1 })
    expect(calls).toHaveLength(0)
  })

  /*
   * 活动没开放（409 / inactive）与上游没给结论（unknown）都不是「今天已经签过」：
   * 混进 alreadyClaimed 会让一个从没有过活动的渠道显示成「今天已签 N 个」。
   */
  it('counts inactive and unknown as skipped, never as already claimed', async () => {
    let seen = 0
    const { fetchImpl } = recordingFetch(() => {
      seen += 1
      if (seen === 1) return jsonResponse({ error: 'check-in activity is not active' }, 409)
      if (seen === 2) return jsonResponse({ ok: true })
      return jsonResponse({ ok: true, alreadyCheckedIn: true })
    })
    const outcome = await runLaneClaimAll(buddy, [{ id: 'a' }, { id: 'b' }, { id: 'c' }], fetchImpl)
    expect(outcome).toEqual({
      name: 'WorkBuddy 国内版',
      claimed: 0,
      alreadyClaimed: 1,
      failed: 0,
      credit: 0,
      skipped: 2,
    })
  })

  it('skips null or id-less rows before any request instead of throwing', async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse({ ok: true, alreadyCheckedIn: false, claim: { credit: 1 } }))
    const rows = [null, {}, { id: '' }, { id: 'pool-cn-1' }] as unknown as { id?: unknown }[]
    const outcome = await runLaneClaimAll(buddy, rows, fetchImpl)
    expect(outcome.claimed).toBe(1)
    expect(outcome.failed).toBe(3)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.body).toEqual({ accountId: 'pool-cn-1', provider: 'buddy', region: 'cn' })
  })
})

describe('#326 lane 整渠道签到的提示文案', () => {
  it('says 今天已签 instead of 今天没有可签到的账号 when everything was already done', () => {
    expect(laneClaimNotice({ name: 'b', claimed: 0, alreadyClaimed: 3, failed: 0, credit: 0 }))
      .toBe('今天已签 3 个账号')
  })

  it('shows the failures next to what this run did land', () => {
    expect(laneClaimNotice(
      { name: 'b', claimed: 1, alreadyClaimed: 1, failed: 2, credit: 10, error: '上游拒绝签到' },
      String,
    )).toBe('已签 1 个账号，+10；1 个今天已签；2 个失败（上游拒绝签到）')
  })

  it('reports skipped accounts without calling them already claimed', () => {
    expect(laneClaimNotice({ name: 'b', claimed: 0, alreadyClaimed: 0, skipped: 2, failed: 0, credit: 0 }))
      .toBe('2 个当前没有签到活动')
  })

  it('falls back to the refusal reason when nothing ran', () => {
    expect(laneClaimNotice({ name: 'b', claimed: 0, alreadyClaimed: 0, failed: 0, credit: 0, error: '没有签到路由' }))
      .toBe('没有签到路由')
  })
})

describe('#326 the bulk claim wiring keeps every lane off the pack', () => {
  it('passes the lane predicate into claimTargetsOf', () => {
    expect(section).toContain('claimTargetsOf(entries, OWN_CHECKIN_CHANNELS, laneRegionOf)')
  })

  it('claimQuietly branches on the lane kind before the pack call', () => {
    const body = section.slice(section.indexOf('const claimQuietly = async'), section.indexOf('const startBuddyCheckin'))
    const laneBranch = body.indexOf("if (target.kind === 'lane') {")
    const packCall = body.indexOf("callPack('credits.claimAll'")
    expect(laneBranch).toBeGreaterThan(-1)
    expect(packCall).toBeGreaterThan(-1)
    expect(laneBranch).toBeLessThan(packCall)
    const branch = body.slice(laneBranch, packCall)
    expect(branch).toContain('runLaneClaimAll(target, laneAccounts)')
    expect(branch).not.toContain('callPack(')
  })

  it('claim() guards the lane before credits.claimAll', () => {
    const body = section.slice(section.indexOf('const claim = async'), section.indexOf('const claimOne = async'))
    const laneBranch = body.indexOf('if (laneRegionOf(provider) !== undefined) {')
    const packCall = body.indexOf("callPack('credits.claimAll'")
    expect(laneBranch).toBeGreaterThan(-1)
    expect(packCall).toBeGreaterThan(-1)
    expect(laneBranch).toBeLessThan(packCall)
    const branch = body.slice(laneBranch, packCall)
    expect(branch).toContain('runLaneClaimAll')
    expect(branch).not.toContain('callPack(')
    expect(branch).toContain('refreshCreditStatuses(provider)')
    expect(branch).toContain('refreshBalances(provider, true)')
  })

  it('does not also start the desktop task pass while the lane is claimed directly', () => {
    const body = section.slice(section.indexOf('const claimEverything = async'))
    expect(body).toContain("const laneHandled = claimTargets.some(target => target.kind === 'lane')")
    expect(body).toContain('automation === undefined || laneHandled ? undefined : await startBuddyCheckin()')
  })
})
