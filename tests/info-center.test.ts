import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  channelHealth,
  claimState,
  accountCreditGauge,
  isAccountCheckedIn,
  relativeAge,
  summarizePoolCredits,
} from '../src/client/pool-health.ts'

/**
 * The account-pool info center's two judgement rules.
 *
 * These are the assertions the old card could not make: a channel with one
 * expired account was painted green ("connected"), and "0/N claimed" looked the
 * same whether there was nothing to collect or a check-in was still owed.
 */

const HOUR = 3_600_000
const NOW = Date.UTC(2026, 11, 13, 1, 0, 0)

describe('channelHealth', () => {
  it('no account at all is "not signed in", not "dead"', () => {
    expect(channelHealth([], NOW)).toEqual({ tone: 'none', total: 0, live: 0, expired: 0 })
  })

  it('healthy accounts are ok', () => {
    const health = channelHealth([
      { enabled: true, expiresAt: NOW + 24 * HOUR },
      { enabled: true },
    ], NOW)
    expect(health).toEqual({ tone: 'ok', total: 2, live: 2, expired: 0 })
  })

  it('one expired account among live ones is a warning', () => {
    const health = channelHealth([
      { enabled: true, expiresAt: NOW - HOUR },
      { enabled: true, expiresAt: NOW + HOUR },
    ], NOW)
    expect(health).toMatchObject({ tone: 'warn', total: 2, live: 1, expired: 1 })
  })

  it('every account expired or switched off is an error', () => {
    expect(channelHealth([{ enabled: true, expiresAt: NOW - 1 }], NOW).tone).toBe('err')
    expect(channelHealth([{ enabled: false }], NOW).tone).toBe('err')
    expect(channelHealth([{ enabled: false }, { enabled: true, expiresAt: NOW }], NOW).tone).toBe('err')
  })

  it('treats the exact expiry instant as expired', () => {
    expect(channelHealth([{ enabled: true, expiresAt: NOW }], NOW).expired).toBe(1)
  })
})

describe('claimState', () => {
  it('nothing to claim when the channel has no claim path', () => {
    expect(claimState({ claimed: 0, enabled: 3, canClaim: false }))
      .toEqual({ tone: 'none', claimed: 0, total: 3, left: 0, unknown: 0 })
  })

  it('nothing to claim when there is no account', () => {
    expect(claimState({ claimed: 0, enabled: 0, canClaim: true }).tone).toBe('none')
  })

  it('all claimed is done', () => {
    expect(claimState({ claimed: 1, enabled: 1, canClaim: true }))
      .toEqual({ tone: 'done', claimed: 1, total: 1, left: 0, unknown: 0 })
  })

  it('partly claimed is todo, with the owed count', () => {
    expect(claimState({ claimed: 0, enabled: 1, canClaim: true }))
      .toEqual({ tone: 'todo', claimed: 0, total: 1, left: 1, unknown: 0 })
    expect(claimState({ claimed: 1, enabled: 3, canClaim: true }))
      .toEqual({ tone: 'todo', claimed: 1, total: 3, left: 2, unknown: 0 })
  })

  it('clamps counters that outrun the roster', () => {
    expect(claimState({ claimed: 9, enabled: 2, canClaim: true }))
      .toEqual({ tone: 'done', claimed: 2, total: 2, left: 0, unknown: 0 })
  })
})

describe('relativeAge', () => {
  it('says just now under 45 seconds', () => {
    expect(relativeAge(NOW - 10_000, NOW)).toBe('刚刚')
  })

  it('counts minutes and hours coarsely', () => {
    expect(relativeAge(NOW - 5 * 60_000, NOW)).toBe('5 分钟前')
    expect(relativeAge(NOW - 3 * HOUR, NOW)).toBe('3 小时前')
    expect(relativeAge(NOW - 2 * 24 * HOUR, NOW)).toBe('2 天前')
  })

  it('has no answer when there was never a read', () => {
    expect(relativeAge(undefined, NOW)).toBeUndefined()
    expect(relativeAge(0, NOW)).toBeUndefined()
  })

  it('never reports a negative age from a clock that jumped back', () => {
    expect(relativeAge(NOW + 10_000, NOW)).toBe('刚刚')
  })
})

describe('summarizePoolCredits', () => {
  /** Local noon: avoids turning "same day" into yesterday in a UTC test run. */
  const NOW = new Date(2026, 11, 13, 12, 0, 0).getTime()
  const at = (days: number, hour = 12): number =>
    new Date(2026, 11, 13 + days, hour, 0, 0).getTime()

  it('closes total === permanent + expiring', () => {
    const summary = summarizePoolCredits([
      { id: 'a', name: '甲', total: 100, packages: [{ amount: 40, expiresAt: at(10) }] },
    ], NOW)
    expect(summary.total).toBe(100)
    expect(summary.permanent).toBe(60)
    expect(summary.expiring).toBe(40)
    expect(summary.total).toBe(summary.permanent + summary.expiring)
    expect(summary.accounts[0]?.total)
      .toBe((summary.accounts[0]?.permanent ?? 0) + (summary.accounts[0]?.expiring ?? 0))
  })

  it('merges same-local-day expiries across accounts and keeps the earliest instant', () => {
    const summary = summarizePoolCredits([
      { id: 'a', name: '甲', total: 50, packages: [{ amount: 20, expiresAt: at(10, 15) }] },
      { id: 'b', name: '乙', total: 80, packages: [{ amount: 30, expiresAt: at(10, 9) }] },
    ], NOW)
    expect(summary.nearestExpiry).toEqual({ at: at(10, 9), amount: 50, daysLeft: 10 })
    // 同日到期先按最早时刻；B 的 09:00 在 A 的 15:00 前。
    expect(summary.accounts.map(row => row.id)).toEqual(['b', 'a'])
  })

  it('returns null when nothing has a future expiry', () => {
    const summary = summarizePoolCredits([
      { id: 'a', total: 25, packages: [{ amount: 5 }] },
    ], NOW)
    expect(summary.nearestExpiry).toBeNull()
    expect(summary.expiring).toBe(0)
    expect(summary.permanent).toBe(25)
  })

  it('computes 7 and 3 whole local days', () => {
    const seven = summarizePoolCredits([
      { id: 'a', total: 10, packages: [{ amount: 5, expiresAt: at(7) }] },
    ], NOW)
    const three = summarizePoolCredits([
      { id: 'a', total: 10, packages: [{ amount: 5, expiresAt: at(3) }] },
    ], NOW)
    expect(seven.nearestExpiry?.daysLeft).toBe(7)
    expect(three.nearestExpiry?.daysLeft).toBe(3)
  })

  it('keeps expired bundles out of expiring, matching the existing available-balance rule', () => {
    const summary = summarizePoolCredits([
      { id: 'a', total: 100, packages: [{ amount: 40, expiresAt: NOW - 1 }] },
    ], NOW)
    expect(summary.expiring).toBe(0)
    expect(summary.permanent).toBe(100)
    expect(summary.nearestExpiry).toBeNull()
    expect(summary.total).toBe(100)
  })

  it('sorts soonest expiry first, then the larger balance', () => {
    const summary = summarizePoolCredits([
      { id: 'late', total: 20, packages: [{ amount: 5, expiresAt: at(5) }] },
      { id: 'big', total: 100, packages: [{ amount: 8, expiresAt: at(1) }] },
      { id: 'none', total: 200 },
      { id: 'small', total: 10, packages: [{ amount: 3, expiresAt: at(1) }] },
    ], NOW)
    expect(summary.accounts.map(row => row.id)).toEqual(['big', 'small', 'late', 'none'])
  })

  it('treats an unreadable balance as zero and never invents packages', () => {
    const summary = summarizePoolCredits([
      { id: 'a', total: undefined, packages: [{ amount: 99, expiresAt: at(2) }] },
    ], NOW)
    expect(summary.total).toBe(0)
    expect(summary.permanent).toBe(0)
    expect(summary.expiring).toBe(0)
    expect(summary.nearestExpiry).toBeNull()
  })

  it('reads the WorkBuddy lane total from credits.total + account expiry', () => {
    // Chillpaw: no credits.balances row, 4,656 credits as account.credits.total,
    // credential expiring in 20 days. The .acct card shows this pair; the asset
    // card must not paint 0 / 0 / 0 / —.
    const summary = summarizePoolCredits([
      { id: 'chillpaw', name: 'Chillpaw', total: 4_656, expiresAt: at(20) },
    ], NOW)
    expect(summary.total).toBe(4_656)
    expect(summary.permanent).toBe(0)
    expect(summary.expiring).toBe(4_656)
    expect(summary.nearestExpiry).toEqual({ at: at(20), amount: 4_656, daysLeft: 20 })
    expect(summary.accounts[0]).toMatchObject({
      id: 'chillpaw',
      total: 4_656,
      permanent: 0,
      expiring: 4_656,
    })
  })

  it('prefers dated packages over the account expiry fallback', () => {
    const summary = summarizePoolCredits([
      {
        id: 'a',
        total: 100,
        expiresAt: at(2),
        packages: [{ amount: 40, expiresAt: at(10) }],
      },
    ], NOW)
    expect(summary.permanent).toBe(60)
    expect(summary.expiring).toBe(40)
    expect(summary.nearestExpiry).toEqual({ at: at(10), amount: 40, daysLeft: 10 })
  })
})

describe('isAccountCheckedIn', () => {
  it('merges pack status and the WorkBuddy lane map', () => {
    const account = { id: 'a1' }
    expect(isAccountCheckedIn(account, { todayCheckedIn: true }, undefined)).toBe(true)
    expect(isAccountCheckedIn(account, { todayCheckedIn: false }, { checkin: new Map([['a1', true]]) })).toBe(true)
    expect(isAccountCheckedIn(account, undefined, { checkin: new Map([['a1', true]]) })).toBe(true)
    expect(isAccountCheckedIn(account, { todayCheckedIn: false }, { checkin: new Map([['other', true]]) })).toBe(false)
    expect(isAccountCheckedIn(account, undefined, undefined)).toBe(false)
  })
})

describe('accountCreditGauge', () => {
  const NOW = new Date(2026, 11, 13, 12, 0, 0).getTime()
  const at = (days: number): number => new Date(2026, 11, 13 + days, 12, 0, 0).getTime()

  it('leaves the used part blank when a package has a real total', () => {
    const gauge = accountCreditGauge({
      id: 'a',
      total: 398,
      packages: [
        { amount: 300, total: 500 },
        { amount: 98, total: 200, expiresAt: at(10) },
      ],
    }, NOW)
    expect(gauge.remaining).toBe(398)
    expect(gauge.permanent).toBe(300)
    expect(gauge.expiring).toBe(98)
    expect(gauge.remaining).toBe(gauge.permanent + gauge.expiring)
    expect(gauge.capacity).toBe(700)
    expect(gauge.permanentPct + gauge.expiringPct).toBeLessThanOrEqual(100)
    expect(gauge.permanentPct).toBeGreaterThan(0)
    expect(gauge.expiringPct).toBeGreaterThan(0)
  })

  it('fills the permanent/expiring split when packages have no total', () => {
    const gauge = accountCreditGauge({
      id: 'a',
      total: 398,
      packages: [
        { amount: 300 },
        { amount: 98, expiresAt: at(10) },
      ],
    }, NOW)
    expect(gauge.capacity).toBe(398)
    expect(gauge.permanent).toBe(300)
    expect(gauge.expiring).toBe(98)
    expect(gauge.permanentPct + gauge.expiringPct).toBeCloseTo(100, 6)
  })

  it('is empty for a zero balance and never exceeds 100%', () => {
    const zero = accountCreditGauge({ id: 'a', total: 0, packages: [{ amount: 400, total: 500 }] }, NOW)
    expect(zero.permanentPct).toBe(0)
    expect(zero.expiringPct).toBe(0)
    const full = accountCreditGauge({
      id: 'b',
      total: 100,
      packages: [{ amount: 200, total: 300 }, { amount: 200, total: 300 }],
    }, NOW)
    expect(full.permanentPct + full.expiringPct).toBeLessThanOrEqual(100)
  })

  it('fills a WorkBuddy lane with credits.total and account expiry', () => {
    const gauge = accountCreditGauge({ id: 'chillpaw', total: 4_656, expiresAt: at(20) }, NOW)
    expect(gauge.remaining).toBe(4_656)
    expect(gauge.permanent).toBe(0)
    expect(gauge.expiring).toBe(4_656)
    expect(gauge.expiringPct).toBe(100)
  })
})

/**
 * Wiring, at the source level: the page is a CommonJS browser bundle and the
 * test process has no DOM, the same reason card-shell.test.ts reads sources.
 */
describe('info-center wiring', () => {
  const section = readFileSync(new URL('../src/client/ChannelPoolSection.tsx', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../src/client/info-center-css.ts', import.meta.url), 'utf8')
  const installer = readFileSync(new URL('../src/client/design-style.ts', import.meta.url), 'utf8')

  it('lists bound channels only and puts the rest behind one entry', () => {
    expect(section).toContain('bound.map(entry => channelRow(entry))')
    expect(section).toContain('ic-add-channel')
    expect(section).toContain('添加渠道')
    expect(section).toContain('ic-picker-search')
    // 未登录渠道不再作为主列表的一组渲染
    expect(section).not.toContain('已登录<span className="list-group-n')
  })

  it('has an explicit empty state when nothing is bound', () => {
    expect(section).toContain('bound.length === 0')
    expect(section).toContain('ic-empty-title')
    expect(section).toContain('还没有已登录的渠道')
  })

  it('moves management behind the three doors', () => {
    expect(section).toContain('manageOpen')
    expect(section).toContain('actionsOpen')
    /*
      模型区不再是「管理面板后面的一颗开关」：2026-12-29 起它是常驻的扁平区块
      （`ModelArea`），筛选 / 菜单 / 逐模型弹窗都在组件自己手里。
    */
    expect(section).toContain('<ModelArea')
    // 注释里仍会提到这个已删除的按钮；要断言的是它不再是可渲染的文案。
    expect(section).not.toContain("'编辑模型'")
    expect(section).toContain('ic-manage')
    expect(section).toContain('ic-menu-item')
    // 管理是详情列子视图，不再在资产卡/账号列表下面内联展开。
    expect(section).not.toContain('{!manageOpen || isMarvis ? null : (')
    expect(section).toContain('const managementView')
    /*
      Marvis 以前是唯一跳过管理子视图的渠道（`manageOpen && !isMarvis`）：它的
      签名组件 / 首行改写 / uskey / 软上限平铺在正文里。现在所有渠道统一。
    */
    expect(section).not.toContain('manageOpen && !isMarvis')
    expect(section).toContain('if (manageOpen) {')
    expect(section).toContain('ic-manage-page')
    const management = section.slice(
      section.indexOf('const managementView'),
      section.indexOf('if (manageOpen) {'),
    )
    expect(management).toContain('channel.note')
    expect(management).toContain('regionCards?.(chosen)')
    expect(management).toContain('setChannelMode')
    expect(management).toContain('onAutoClaim')
    // 返回/切渠道都会复位。
    expect(section).toContain('setManageOpen(false)')
    // 管理分支在资产卡/账号列表之前 return，绝不与它们同屏。
    const manageBranch = section.indexOf('if (manageOpen) {')
    expect(section.indexOf('ic-asset')).toBeGreaterThan(manageBranch)
    expect(section.indexOf('channelpool.accountsTitle')).toBeGreaterThan(manageBranch)
  })

  it('flips the actions menu left when the trigger is near the app edge', () => {
    expect(section).toContain('actionsButtonRef')
    expect(section).toContain("button.closest('.app')")
    expect(section).toContain('buttonBox.right - appBox.left < 200')
    expect(section).toContain("setActionsAlign(buttonBox.right - appBox.left < 200 ? 'left' : 'right')")
    expect(section).toContain('data-align={actionsAlign}')
    expect(css).toContain('.app .ic-menu[data-align="left"]{left:0;right:auto}')
  })

  it('keeps the header actions on the right when the title wraps', () => {
    expect(css).toContain('.app .mhead-title{')
    expect(css).toContain('flex:1 1 260px')
    expect(css).toContain('.app .mhead-actions{')
    expect(css).toContain('margin-left:auto;flex-shrink:0')
  })

  it('keeps the wide-rail mode capsule inside its 210px column', () => {
    expect(css).toContain('.app[data-w="wide"] .mp-rail-mode{')
    expect(css).toContain('.app[data-w="wide"] .mp-rail-mode .mp-mode-btn{')
    expect(css).toContain('min-width:0')
    expect(css).toContain('box-sizing:border-box')
  })

  it('feeds the header pill and the claim cell from the pure rules', () => {
    expect(section).toContain('channelHealth(accounts)')
    // The tally now carries the unknown bucket apart from the owed count.
    expect(section).toContain('claimState({')
    expect(section).toContain('unknown: unknownToday')
    expect(section).toContain('relativeAge(lastReadAt)')
  })

  it('replaces the three KPI cards with one expandable credit asset card', () => {
    expect(section).toContain('summarizePoolCredits')
    expect(section).toContain('ic-asset')
    expect(section).toContain('ic-asset-total')
    expect(section).toContain('creditsOpen')
    expect(section).toContain('creditNearestText')
    expect(section).not.toContain('channelpool.statCredit')
    expect(section).not.toContain('无领取任务')
    // WorkBuddy lane: same source as the .acct card, not just balancesTotal.
    expect(section).toContain('accountCreditTotal(account, balance)')
    expect(section).toContain('expiresAt: account.expiresAt')
  })

  it('shows the check-in chip only for a claimable channel with enabled accounts', () => {
    expect(section).toContain('canClaim && enabledAccounts.length > 0')
    expect(section).toContain('今日签到')
    expect(section).toContain('今日已签')
    expect(section).toContain('个账号今日未签到')
  })

  it('makes the strategy / automation / check-in row read-only', () => {
    const start = section.indexOf('<div className="ic-chips">')
    const chips = section.slice(start, section.indexOf('</div>', start))
    expect(chips).not.toContain('<button')
    expect(chips).not.toContain('setManageOpen')
    expect(css).toContain('.app .ic-chips .ic-chip{')
    expect(css).toContain('cursor:default')
  })

  it('keeps the brand accent out of secondary chips and selected channel fills', () => {
    expect(css).toContain('.app .ic-model-chip-tag{')
    expect(css).toContain('.app .ic-acct-serving{')
    expect(css).toContain('.app .rail-ver:hover')
    expect(css).toContain('.app[data-w="mid"] .ch.ic-ch[aria-current="true"]')
    expect(css).toContain('background:var(--accent-soft)')
    expect(css).toContain('color:var(--text)')
    // 普通能力标签/当前使用不再吃 --accent
    const tagRule = css.slice(css.indexOf('.app .ic-model-chip-tag{'), css.indexOf('}', css.indexOf('.app .ic-model-chip-tag{')))
    expect(tagRule).not.toContain('--accent')
    const servingRule = css.slice(css.indexOf('.app .ic-acct-serving{'), css.indexOf('}', css.indexOf('.app .ic-acct-serving{')))
    expect(servingRule).not.toContain('--accent')
  })

  it('draws the account card as a gauge and moves actions into its ⋯ menu', () => {
    expect(section).toContain('accountCreditGauge')
    expect(section).toContain('ic-acct-gauge-perm')
    expect(section).toContain('ic-acct-gauge-exp')
    expect(section).toContain('ic-acct-menu-btn')
    expect(section).toContain('ic-acct-menu-item')
    expect(section).toContain('setAccountMenuKey')
    // 旧的「积分明细」折叠/未领行彻底移除。
    expect(section).not.toContain('acct-detail')
    expect(section).not.toContain('积分明细')
    expect(css).toContain('.app .ic-acct-gauge{')
    expect(css).toContain('.app .ic-acct-menu[data-align="left"]')
  })

  it('merges the WorkBuddy lane check-in into the claim count', () => {
    // 专属管理卡的「今日已签到」读 status 文档的 accounts[].checkin；KPI 必须合并同一份
    expect(section).toContain('laneInfo?.(chosen)')
    // 合并点现在同时产出三态（已签/未签/未知），KPI 与行徽标都读它。
    expect(section).toContain('checkinStateOf({')
    expect(section).toContain('unknown: unknownToday')
    // 专属管理卡只在 ⚙ 管理里出现，前台不再有第二份同一账号
    expect(section).toContain('{regionCards?.(chosen)}')
  })

  it('keeps the audit fixes in the stylesheet', () => {
    expect(css).toContain('.ic-acct-serving')
    expect(css).toContain('.app .mhead .pill[data-tone="ok"]')
    expect(css).toContain('box-shadow:0 0 0 1.5px rgba(255,255,255,.45)')
    expect(css).toContain('.app[data-w="mid"] .ic-sec .sec-head')
    expect(css).toContain('.app[data-w="mid"] .ic-accts')
  })

  it('keeps the Marvis branch', () => {
    expect(section).toContain("const isMarvis = channel.id === 'marvis'")
    expect(section).toContain('Marvis 令牌')
    expect(section).toContain('marvisResetText')
  })

  it('gives Marvis the same header / asset banner / account card skeleton', () => {
    /*
      Marvis 以前是三处例外：顶栏摘掉 ⚙ 管理、概览用三格 .ic-metrics、
      账号卡是整行大卡 + 平铺的「刷新用量 / 刷新登录态 / 删除」。
      现在它读同一套骨架，低频设置只在管理页出现。
    */
    expect(section).not.toContain('manageOpen && !isMarvis')
    expect(section).not.toContain('ic-metric-v')
    // 静态资产横幅（token）：与 .ic-asset 同骨架，但没有逐账号展开表。
    expect(section).toContain('data-static="true"')
    expect(css).toContain('.app .ic-asset[data-static="true"] .ic-asset-head')
    // 账号卡：液位条 + 状态 pill + ⋯ 菜单，平铺按钮组退场。
    expect(section).toMatch(/className=\{low \? 'ic-acct-gauge-exp' : 'ic-acct-gauge-perm'\}/u)
    expect(section).not.toContain('acct-more')
    expect(section).not.toContain('login-kind')
    // 低频设置搬进管理页（Marvis 专属面板仍按 isMarvis 收口）。
    expect(section).toContain('marvisNativeChecking')
  })

  it('is injected through design-style, before the theme layers', () => {
    expect(installer).toContain('INFO_CENTER_CSS')
    expect(installer.indexOf('${INFO_CENTER_CSS}')).toBeLessThan(installer.indexOf('${HOST_THEME_CSS}'))
  })

  it('drives its layout by .app[data-w], not viewport media', () => {
    const rules = css.replace(/\/\*[\s\S]*?\*\//gu, '')
    expect(rules).toContain('.app[data-w="phone"] .ic-picker')
    expect(rules).toContain('.app[data-w="wide"] .ic-accts')
    expect(rules).not.toMatch(/@media\s*\(max-width/u)
  })

  it('keeps the add-channel layer inside the .app box, never vh-limited', () => {
    const rules = css.replace(/\/\*[\s\S]*?\*\//gu, '')
    expect(rules).toContain('max-height:100%')
    expect(rules).toContain('max-height:85%')
    expect(rules).not.toContain('76vh')
    expect(rules).toContain('.app[data-w="phone"] .ic-picker-mask{align-items:flex-end;padding:12px 0 0}')
    expect(rules).toContain('.app .ic-picker-head{display:flex;align-items:center;gap:8px;flex-shrink:0}')
    expect(rules).toContain('.app .ic-picker-list{')
  })
})
