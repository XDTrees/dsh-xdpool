import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseAutomationSwitch } from '../src/web-status.ts'

/**
 * B：「积分自动化」开关点了没反应。
 *
 * 真实根因不是接口 404，而是「写和读不是同一条链」：
 *
 *   · 卡片以前用 `settingsScope.set('automation', …)`（配置表单）写文档；
 *   · 开关显示的是 `status.automation.enabled`，来自**运行中的调度器**；
 *   · 调度器只在宿主重新发布配置时重读，有些宿主并不发那个事件（模型选择为此
 *     专门留了 10 秒兜底，自动化没有）。
 *
 * 于是写入成功、文档里已是 `enabled: true`，开关仍停在关，而且没有任何错误。
 * 修复把「写 + 应用 + 回读」合成一条路由，并让客户端以调度器的真实状态判定成败。
 */

const webStatus = readFileSync(new URL('../src/web-status.ts', import.meta.url), 'utf8')
const host = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
const poolCard = readFileSync(new URL('../src/client/PoolCard.tsx', import.meta.url), 'utf8')
const paths = readFileSync(new URL('../src/status-paths.ts', import.meta.url), 'utf8')

describe('B/1 请求体只接受真实形状', () => {
  it('enabled 必须是布尔值', () => {
    expect(parseAutomationSwitch({ enabled: true })).toEqual({ enabled: true })
    expect(parseAutomationSwitch({ enabled: false })).toEqual({ enabled: false })
    expect(parseAutomationSwitch({ enabled: 'true' })).toBeUndefined()
    expect(parseAutomationSwitch({})).toBeUndefined()
  })

  it('小时列表带着走，但每个值必须是合法钟点', () => {
    expect(parseAutomationSwitch({ enabled: true, hours: { checkinHours: [9, 21] } }))
      .toEqual({ enabled: true, hours: { checkinHours: [9, 21] } })
    expect(parseAutomationSwitch({ enabled: true, hours: { checkinHours: [24] } })).toBeUndefined()
    expect(parseAutomationSwitch({ enabled: true, hours: { checkinHours: [9.5] } })).toBeUndefined()
    expect(parseAutomationSwitch({ enabled: true, hours: 'nope' })).toBeUndefined()
  })
})

describe('B/2 后端：写入 + 应用 + 回读，三者不一致就是失败', () => {
  it('路由存在且要求 POST / 可信来源', () => {
    expect(paths).toContain("export const POOL_AUTOMATION_SET_PATH = '/dsh-xdpool/automation/set'")
    const route = webStatus.slice(webStatus.indexOf('const disposeAutomationSet'))
    expect(route).toContain('path: POOL_AUTOMATION_SET_PATH')
    expect(route).toContain("if (req.method !== 'POST') return json(res, 405")
    expect(route).toContain('if (!originTrusted(')
    expect(route).toContain('deps.setAutomationEnabled === undefined')
  })

  it('调度器没有采纳就回 500，而不是回 ok:true', () => {
    const route = webStatus.slice(webStatus.indexOf('const disposeAutomationSet'))
    expect(route).toContain('if (automation.enabled !== parsed.enabled)')
    expect(route).toContain('return json(res, 500, {')
    expect(route).toContain('自动化没有生效')
  })

  it('宿主实现：setSetting 回读校验 → applyConfigFromSource → 调度器 status', () => {
    const start = host.indexOf('setAutomationEnabled: async (')
    expect(start).toBeGreaterThan(-1)
    const body = host.slice(start, host.indexOf('saveSelection:', start))
    expect(body).toContain("await setSetting('automation', next, next)")
    expect(body).toContain('applyConfigFromSource()')
    expect(body).toContain('return core.scheduler.status()')
  })

  it('配置重发布事件缺失时有兜底：变更文档会被重新应用', () => {
    expect(host).toContain('appliedAutomationJson = canonicalJson(automationOptions(automation))')
    expect(host).toContain('settings/automation changed outside the event path; applying')
  })
})

describe('B/3 前端：不再直接改表单，也不伪造成功', () => {
  it('开关走插件路由，而不是 settingsScope.set', () => {
    const start = poolCard.indexOf('const setAutomationEnabled = async')
    expect(start).toBeGreaterThan(-1)
    const body = poolCard.slice(start, poolCard.indexOf('const runAutomationJob', start))
    expect(body).toContain('fetch(POOL_AUTOMATION_SET_PATH')
    expect(body).not.toContain('write.call(')
  })

  it('响应里的 enabled 与请求不一致时按失败处理', () => {
    const body = poolCard.slice(
      poolCard.indexOf('const setAutomationEnabled = async'),
      poolCard.indexOf('const runAutomationJob', poolCard.indexOf('const setAutomationEnabled = async')),
    )
    expect(body).toContain('if (body?.automation?.enabled !== enabled)')
    expect(body).toContain('自动化没有生效')
    expect(body).toContain('setError(')
  })

  it('成功后有明确反馈，而不是只有开关自己变', () => {
    expect(poolCard).toContain("t?.('row.autoOnDone')")
    expect(poolCard).toContain("t?.('row.autoOffDone')")
  })
})
