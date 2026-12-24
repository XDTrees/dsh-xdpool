/**
 * 三个轮询点必须共用同一份 `/status` 缓存，并且真的会「走开就不查」。
 *
 * 这组断言盯着接线，不盯着实现细节：自动轮询带 `cache=1`，用户主动要看时带
 * `refresh=1`，隐藏页面的 tick 直接返回，回到前台立刻补一次。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

const creditDot = read('src/client/CreditDot.tsx')
const poolCard = read('src/client/PoolCard.tsx')
const balancePanel = read('src/client/BalancePanel.tsx')
const webStatus = read('src/web-status.ts')

describe('CreditDot', () => {
  it('轮询走缓存，打开卡片与「立即刷新」都是强制探测', () => {
    expect(creditDot).toContain("const statusQuery = force ? 'refresh=1' : 'cache=1'")
    expect(creditDot).toContain('?region=cn&${statusQuery}')
    expect(creditDot).toContain('?region=global&${statusQuery}')
    expect(creditDot).toContain('if (open) void load(true)')
    /* 复审 P2-6：刷新按钮曾经仍走 load()（cache=1），点了等于没点。 */
    expect(creditDot).toContain('void load(true)')
    const refreshButton = creditDot.slice(creditDot.indexOf('aria-label="立即刷新"'))
    expect(refreshButton.slice(0, 200)).toContain('void load(true)')
  })

  it('页面隐藏时不轮询，回来立刻补一次', () => {
    expect(creditDot).toContain("document.visibilityState === 'hidden'")
    expect(creditDot).toContain("document.addEventListener('visibilitychange', onVisible)")
    expect(creditDot).toContain("document.removeEventListener('visibilitychange', onVisible)")
  })
})

describe('PoolCard', () => {
  it('轮询默认 cache，手动刷新可要求 refresh', () => {
    expect(poolCard).toContain("mode === 'refresh' ? 'refresh=1' : 'cache=1'")
    expect(poolCard).toMatch(/mode: 'cache' \| 'refresh' = 'cache'/)
  })

  it('页面隐藏时不轮询，回来立刻补一次', () => {
    expect(poolCard).toContain("document.visibilityState === 'hidden'")
    expect(poolCard).toContain("document.addEventListener('visibilitychange', onVisible)")
  })
})

describe('BalancePanel', () => {
  it('读缓存并遵守页面可见性', () => {
    expect(balancePanel).toContain('?cache=1')
    expect(balancePanel).toContain("document.visibilityState === 'hidden'")
    expect(balancePanel).toContain("document.addEventListener('visibilitychange', onVisible)")
  })
})

describe('服务端契约', () => {
  it('refresh=1 才绕过缓存', () => {
    expect(webStatus).toContain("params.get('refresh') === '1'")
    expect(webStatus).toContain('{ force }')
  })

  it('每个会改变结果的路由都接上了失效', () => {
    /* 12 个变更路由 + 定义本身；少一个就会让卡片在 90 秒内看到旧状态。 */
    const calls = webStatus.match(/invalidatePoolStatus\(/g) ?? []
    expect(calls.length).toBeGreaterThanOrEqual(13)
    for (const marker of [
      'deps.pool.scan()',
      'deps.pool.resetCooldowns()',
      'deps.setAccountDisabled(',
      'deps.setPreferredAccount(',
      'deps.pool.refreshAccount(',
      'deps.setCreditReserve(',
      'deps.client.claimDailyCheckin(',
      'deps.saveSelection(',
    ]) {
      expect(webStatus).toContain(marker)
    }
  })

  it('命中缓存不得写冷却（命中分支里没有 pen/clear 调用）', () => {
    /* 命中直接走组装；组装只读探测结果，不碰池状态。 */
    const hitStart = webStatus.indexOf('export async function poolWebStatus')
    const runStart = webStatus.indexOf('async function runProbe')
    expect(hitStart).toBeGreaterThan(-1)
    expect(runStart).toBeGreaterThan(hitStart)
    const hitBody = webStatus.slice(hitStart, runStart)
    expect(hitBody).not.toContain('clearCredentialDead')
    expect(hitBody).not.toContain('penalizeCredentialDead')

    const assembleStart = webStatus.indexOf('function assemblePoolWebStatus')
    expect(assembleStart).toBeGreaterThan(-1)
    const assembleBody = webStatus.slice(assembleStart, assembleStart + 8000)
    expect(assembleBody).not.toContain('clearCredentialDead')
    expect(assembleBody).not.toContain('penalizeCredentialDead')
  })
})
