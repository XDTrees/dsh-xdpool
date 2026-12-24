import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// lane 账号用本插件账号池的 id，test/delete 必须走插件自己的 HTTP 路由。
const section = readFileSync(new URL('../src/client/ChannelPoolSection.tsx', import.meta.url), 'utf8')
const laneHelpers = readFileSync(new URL('../src/client/lane-helpers.ts', import.meta.url), 'utf8')

const start = section.indexOf('const accountAction = async')
expect(start).toBeGreaterThan(-1)
const body = section.slice(start)

describe('lane account actions are routed to the plugin pool', () => {
  it('detect the lane by region before falling back to the pack', () => {
    expect(body).toContain('const laneRegion = laneRegionOf(provider)')
    expect(body).toContain('if (laneRegion !== undefined) {')
    expect(body).toContain("const method = action === 'refresh' ? 'account.refresh'")
  })

  it('delete ignores the account (durable removal, credential file untouched)', () => {
    expect(body).toContain("if (action === 'delete') {")
    expect(body).toContain('fetch(POOL_ACCOUNT_IGNORE_PATH')
    expect(body).toContain('JSON.stringify({ accountId, ignored: true })')
    // #287：移出不再是单向门，提示必须指出回去的路，并说明桌面端重登不会自动回池。
    expect(body).toContain("setNotice('已移除账号，可在「已移出的账号」里恢复（桌面端重登不会自动回池）')")
  })

  it('toggle sends the desired state, which is the inverse of enabledNow', () => {
    expect(body).toContain("if (action === 'toggle') {")
    expect(body).toContain('fetch(POOL_ACCOUNT_DISABLE_PATH')
    expect(body).toContain('JSON.stringify({ accountId, disabled: enabledNow })')
    expect(body).toContain('const enabledNow = entry?.accounts.find(account => account.id === accountId)?.enabled !== false')
  })

  it('test re-reads the live status row instead of calling the pack', () => {
    expect(body).toContain("if (action === 'test') {")
    /* v3.5.9：「测试」是用户此刻要答案，必须绕过 /status 的 90 秒缓存。 */
    expect(body).toContain('const status = await readLaneStatus(laneRegion, undefined, { fresh: true })')
    expect(body).toContain('status.value?.accounts?.find(account => account.id === accountId)')
    expect(body).toContain('row.credentialDead === true')
    expect(body).toContain('登录已失效')
    expect(body).toContain('row.creditsError')
    expect(body).toContain('row.credits?.total')
  })

  it('recognizes a cooling account instead of reporting it available', () => {
    expect(body).toContain('row.cooling === true')
    expect(body).toContain('账号冷却中')
    expect(body).toContain('formatResetDuration(until - Date.now())')
  })

  it('refresh force-renews the sign-in through the plugin route', () => {
    expect(body).toContain('fetch(POOL_ACCOUNT_REFRESH_PATH')
    expect(body).toContain("method: 'POST'")
    expect(body).toContain('JSON.stringify({ accountId })')
    expect(body).toContain('refreshed === true')
    expect(body).toContain("'已刷新登录状态'")
  })
})

describe('readLaneStatus is reusable by the actions', () => {
  it('is exported so test can probe the card status source', () => {
    // #326 起多了一个可注入的 fetch（模拟签到后的刷新），签名因此跨行。
    expect(laneHelpers).toContain('export async function readLaneStatus(')
    expect(laneHelpers).toContain('value: PoolWebStatus | undefined')
    expect(section).toContain('readLaneStatus,')
  })
})
