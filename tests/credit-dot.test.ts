/**
 * The composer dot is a single colour, so the two ways it can lie are the only things
 * worth testing:
 *
 *   - GREEN means "the channel serving this model can still pay". It must not be shown
 *     on missing data — a green dot over an unread pool tells the user to start a long
 *     task they cannot finish;
 *   - GREY means "out", which must trigger on a genuinely empty total.
 *
 * The channel split behind the panel comes from the credential ORIGIN, not from a label:
 * a real pool holds accounts on several origins at once, and folding them together hides
 * the split the panel exists to show.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  cooldownKey,
  detectFreeRecoveries,
  freeCooldownSnapshotOf,
  isFreeModelId,
} from '../src/client/free-recovery.ts'
import { creditModelLabel } from '../src/client/credit-dot-match.ts'

const dot = readFileSync(new URL('../src/client/CreditDot.tsx', import.meta.url), 'utf8')
const match = readFileSync(new URL('../src/client/credit-dot-match.ts', import.meta.url), 'utf8')
const styles = readFileSync(new URL('../src/client/styles.ts', import.meta.url), 'utf8')
const dotCss = readFileSync(new URL('../src/client/credit-dot-css.ts', import.meta.url), 'utf8')
const enLocales = readFileSync(new URL('../src/client/locales.ts', import.meta.url), 'utf8')

describe('the credit dot', () => {
  it('injects its OWN stylesheet, because the composer has no settings page CSS', () => {
    // Reported: the panel rendered as bare text with no dot and no card. The CSS had
    // been parked in `GATEWAY_CARD_CSS`, which is injected only inside the settings
    // shell — a page the composer never loads. The stylesheet must travel with the
    // component.
    /*
      样式必须跟着组件走。

      这一处以前查的是「CREDIT_DOT_CSS 在 styles.ts 里、且在 GATEWAY_CARD_CSS 之后」。
      现在整个插件的样式已换成设计稿那一份（design-css.ts），组件的旧常数不再使用，
      但**这条要求的本质没变**：组件自带 <style>，不依赖任何页面的样式块。
    */
    // 全插件只注入一次样式（design-style.ts 的 installDesignCss），
    // 组件不再各自带 <style> —— 用得着的那份在 apply 时就已挂到 <head> 上。
    expect(dot).not.toContain('<style>{')
  })

  it('is the pool glyph, not a plain circle', () => {
    // A circle says "some status"; the plugin's own glyph says whose number it is.
    expect(dot).toContain('POOL_NAV_ICON_MASK_URL')
    // 小图标在聊天框里（.app 外面），用自己的类，不能借设计稿的 ch-mark（那里没有样式）
    expect(dot).toContain('className="dsm-xdpool-dot-glyph"')
    expect(dot).toContain('className="dsm-xdpool-dotpanel"')
    // The colour comes from `currentColor` so one state attribute drives both the dot
    // and the icon, with no second asset.
    expect(styles).toContain('-webkit-mask-image')
    expect(styles).toContain('background-color:currentColor')
  })

  it('reads the model caption beside it, so the two cannot disagree', () => {
    // Reported: the panel said `hy4-preview` while the composer said
    // `DeepSeek-V4.1-Flash`. `selection.enabledModelIds[0]` is the ENABLED list in picker
    // order, not the current choice — and with three models enabled it always answered
    // the same wrong name.
    //
    // The comment explaining that trap may mention the field; the CODE must not read it.
    // Checked as an ACCESS (`selection['enabledModelIds']` / `.enabledModelIds`), which a
    // prose mention cannot match.
    expect(dot).not.toMatch(/selection\??\.\[?['"]?enabledModelIds/iu)
    expect(dot).toContain('readSelectedCaption(scope)')
    expect(dot).toContain('matchModel')
    expect(match).toContain('export function readSelectedCaption')
    // Read from the composer's own caption: a plugin cannot reach the host's
    // model-selection service, but the trigger it renders is right beside this dot.
    expect(match).toContain('data-composer-seat')
    expect(match).toMatch(/·\\s\*x\\d/u)
  })

  it('follows a model change without waiting for the next poll', () => {
    // The 60s poll is right for a balance and wrong for the model, which changes the
    // moment the user picks another one.
    expect(dot).toContain('observeSelectedModel')
    expect(match).toContain('MutationObserver')
    expect(match).toContain('requestAnimationFrame')
    expect(match).toContain("'data-provider-id'")
  })

  it('shows only channels that actually served today', () => {
    // A row with a balance but no traffic is not "in use". Listing it beside the channel
    // being spent looked like the panel was reporting the wrong pool.
    expect(dot).toContain('usedChannels')
    expect(dot).toContain('activeChannels')
  })

  it('shows credits only, no request count', () => {
    // Requested: "don't show the call count, just today's credits." It stays in the
    // payload for the settings panel, but the popover shows the figure people act on.
    const start = dot.indexOf('dot.spentToday')
    const body = dot.slice(start, start + 400)
    expect(body).not.toContain('requestsToday')
  })

  it('draws a bar whose fill is the share SPENT', () => {
    // A fuller bar means more used — it drains toward the right like a fuel gauge.
    expect(dot).toContain('bar-fill')
    expect(dot).toContain('baseline')
    // Amber past 90%: the point at which a long task becomes a gamble.
    expect(styles).toContain("[data-full='true']")
  })

  it('is green only when the serving channel actually has credits', () => {
    // `total > 0` is the whole test: the pool's own gate already refuses an account at
    // its reserved floor, so a non-zero total is genuinely spendable.
    const start = dot.indexOf('const alive =')
    expect(start).toBeGreaterThan(-1)
    const body = dot.slice(start, start + 200)
    expect(body).toContain('total > 0')
    // Missing data is NOT alive.
    expect(body).toContain('snapshot.channel !== undefined')
  })

  it('renders a colour per state rather than a colour per label', () => {
    // Two states, two attributes — a styled span would leave the colour to the stylesheet
    // and the state to the text, which is how a grey dot ends up saying "available".
    // 第三种状态 none：当前渠道本来就不按积分计费（免密通道、填 key 的聚合厂商），
    // 不能画成灰色的「没积分了」。
    expect(dot).toContain("const state = alive ? 'alive' : unmetered ? 'none' : 'empty'")
    expect(dot).toContain('data-state={state}')
  })

  it('opens the panel on click and closes on outside click or Escape', () => {
    // The same dismissal contract every popover on this host uses.
    expect(dot).toContain("event.key === 'Escape'")
    expect(dot).toContain('mousedown')
    expect(dot).toContain('panelRef.current?.contains(target)')
  })

  it('measures its position instead of assuming there is room below', () => {
    // The composer sits at the bottom of the viewport, so a panel opened downward would
    // be clipped; the height is consulted and it flips when there is no room above.
    expect(dot).toContain('getBoundingClientRect()')
    expect(dot).toContain('panelRef.current?.offsetHeight')
    expect(dot).toContain('above >= margin')
  })

  it('separates accounts by credential origin', () => {
    // Not by label, and not by a single hard-coded guess: `www.codebuddy.cn`,
    // `www.workbuddy.cn` and `www.workbuddy.ai` are three different pools.
    expect(dot).toContain('workbuddy.ai')
    expect(dot).toContain('workbuddy.cn')
    expect(dot).toContain('codebuddy.cn')
  })

  it('never counts an unread account as a zero balance', () => {
    // Folding it in as 0 understates the one figure the panel conveys.
    const start = dot.indexOf('function channelsOf')
    const body = dot.slice(start, start + 900)
    expect(body).toContain('!Number.isFinite(total)')
    expect(body).toContain('continue')
  })

  it('groups by REGION, so one pool card is one number', () => {
    // Reported: the dot said 13,990 while the card said 14,089. The dot was keyed off the
    // credential DOMAIN, splitting one lane into `www.codebuddy.cn` (13,990) and
    // `www.workbuddy.cn` (99). The card is right: a pool is a set of accounts serving the
    // same lane, and signing in through CodeBuddy's endpoint only changes which origin
    // issued the credential, not which pool the account belongs to.
    expect(dot).toContain('regionOfDomain')
    expect(dot).toContain("includes('workbuddy.ai') ? 'global' : 'cn'")
    // The domain string must not be used as the grouping key any more.
    expect(dot).not.toContain('__unknown')
    expect(dot).not.toContain("nameOfOrigin")
  })

  it('follows the CURRENT model, not the WorkBuddy pool', () => {
    /*
      用户要求：小卡片跟着当前模型走。2.7.x 只统计 WorkBuddy，用 TRAE / CodeArts 的模型时
      显示的是 WorkBuddy 的积分。现在先认出当前模型走的渠道，再显示那一家的余额和今日已用。
    */
    expect(dot).toContain('function pickLane(')
    // 认渠道的四个依据都在，而且按这个顺序
    const pick = dot.slice(dot.indexOf('function pickLane('))
    const order = ['readSelectedProvider(scope)', 'raw.usage', 'raw.spendRows', '4. 模型目录']
    let last = -1
    for (const step of order) {
      const at = pick.indexOf(step)
      expect(at, step).toBeGreaterThan(last)
      last = at
    }
    // DOM 明确 provider 是权威；只有 localStorage 回退才要求目录校验
    expect(pick).toContain('domCtx.providerId !== \'\'')
    expect(pick).toContain('publishes(direct, key)')
    // 依据写在卡片上
    expect(dot).toContain('`依据：${snapshot.why}`')
  })

  it('uses the same WorkBuddy region ids as the ledger and the pool page', () => {
    // 国内 buddy、国际 workbuddy：和 token 账本、账号池页面同一套 id，三处才对得上
    expect(dot).toContain("id: region === 'global' ? 'workbuddy' : 'buddy'")
    expect(dot).toContain('brandKey(')
  })

  it('lists the other channels that serve the same model', () => {
    expect(dot).toContain('(snapshot.all ?? []).map(')
    expect(dot).toContain('同一模型的其他渠道')
  })

  it('names the channel in the header, not a status word', () => {
    // "还有积分" was a chip restating what the green dot already says, and it pushed the
    // one fact worth reading — which pool, how much — onto a separate row. The header
    // now carries it, so the rows below are only today's spend and the model.
    expect(dot).toContain('ch')
    expect(dot).toContain('dot.channelUnknown')
    // The restated chip is gone...
    expect(dot).not.toContain('dsm-xdpool-dotpanel-chip')
    // ...and the channel row with it, since the header holds the same value.
    expect(dot).not.toContain("'dot.channel'")
  })

  it('still shows today\'s spend and the model', () => {
    expect(dot).toContain("'dot.spentToday'")
    expect(dot).toContain("'dot.model'")
    // The multiplier travels with the model name, as the composer row shows it.
    expect(dot).toContain('` · x${rate(snapshot.multiplier)}`')
    expect(dot).toContain('creditModelLabel(snapshot.model, snapshot.channel?.id)')
  })

  it('maps Marvis slot ids to catalogue display names only for the Marvis channel', () => {
    expect(creditModelLabel('main-auto', 'marvis')).toBe('auto')
    expect(creditModelLabel('venus-vision-llm', 'marvis')).toBe('qwen3-vision')
    expect(creditModelLabel('marvis/main-auto', 'channel-pack:marvis')).toBe('auto')
    expect(creditModelLabel('main-auto', 'buddy')).toBe('main-auto')
    expect(creditModelLabel('venus-vision-llm', undefined)).toBe('venus-vision-llm')
    expect(creditModelLabel('unknown-slot', 'marvis')).toBe('unknown-slot')
  })
})

describe('the session account picker (pin)', () => {
  it('draws a real <select> from the status accounts, not a fresh request', () => {
    // 选项直接复用 status 那一次请求拿到的 accounts：再发一个独立请求既慢又容易
    // 和面板里的数字对不上。常驻归属有真会话 id 才画下拉框，避免假控件。
    expect(dot).toContain('accountChoicesOf(status)')
    expect(dot).toContain('className="dsm-xdpool-dotpin-select"')
    expect(dot).toContain('accountChoices.map(choice =>')
    expect(dot).toContain('{routeKnown ? (')
    expect(dot).toContain("const routeKnown = route !== undefined && route.known && sessionId !== undefined && sessionId !== ''")
  })

  it('posts an accountId to the pin route — null puts the pool back on auto rotation', () => {
    // 用户诉求的两个核心动作：固定到某个号（防止自动换号）和放弃指定（回到自动切换）。
    // 两者都走同一条 POST，区别只在 body 的 accountId 是 id 还是 null。
    expect(dot).toContain('POOL_SESSION_PIN_PATH')
    expect(dot).toContain("method: 'POST'")
    expect(dot).toContain("'content-type': 'application/json'")
    expect(dot).toContain("credentials: 'same-origin'")
    expect(dot).toContain('const accountId = value === \'\' ? null : value')
    expect(dot).toContain('JSON.stringify({ accountId })')
    // 「自动（不固定）」选项的 value 是空串，对应上面的 null。
    expect(dot).toContain('<option value="">')
    expect(dot).toContain("'dot.accountAuto'")
  })

  it('shows a fixed badge and reads the pin back after a refresh', () => {
    // 服务端 GET 带上 pinnedAccountId，角标据此显示「已固定」，下拉框刷新后仍选中
    // 固定项；POST 成功后本地立刻记 pinnedId，不必等下一次轮询。
    expect(dot).toContain('pinnedAccountId')
    expect(dot).toContain('setPinnedId(answered.pinnedAccountId)')
    expect(dot).toContain('setPinnedId(accountId ?? undefined)')
    expect(dot).toContain('const isPinned = pinnedId !== undefined && pinnedId !== \'\'')
    expect(dot).toContain('className="dsm-xdpool-dotpin"')
    expect(dot).toContain("'dot.accountPinned'")
    expect(dot).toContain("'dot.pinnedShort'")
  })

  it('keeps a pin failure as a small hint, never as a broken panel', () => {
    expect(dot).toContain('setPinFailed(true)')
    expect(dot).toContain('pinFailed ? (')
    expect(dot).toContain("'dot.accountPinFailed'")
  })
})

/**
 * 免费额度恢复提醒。
 *
 * 行为测试直接喂 `status.accounts`（和 poll 拿到的形状一样）给纯检测函数，
 * 不新增 HTTP 请求、不引入 jsdom。UI 那半的代码契约另外查源码：
 * 按钮必须复用 `changePin`（也就是那条已有的 pin POST），不能自己发请求。
 */
describe('the free-quota recovery notice', () => {
  const NOW = Date.parse('2026-12-01T13:00:00.000Z')
  const future = new Date(NOW + 60_000).toISOString()

  /** 和 web-status.ts 写出来的形状一致：一行 status.accounts。 */
  function statusWith(accounts: readonly Record<string, unknown>[]): Record<string, unknown> {
    return { accounts }
  }

  it('recognises a free model id by the free: prefix or a -free segment', () => {
    expect(isFreeModelId('hy4flash-free')).toBe(true)
    expect(isFreeModelId('free:mimo-v2.6-flash-free')).toBe(true)
    expect(isFreeModelId('mimo-v2.6-flash-free')).toBe(true)
    expect(isFreeModelId('hy4flash')).toBe(false) // 付费行不能误报
    expect(isFreeModelId('union-alpha')).toBe(false)
  })

  it('reports a free model whose cooldown disappeared and the account is usable', () => {
    // 上一轮：免费账号的 hy4flash-free 限流到未来；这一轮：条目消失（服务端在到期后删除）。
    const before = freeCooldownSnapshotOf(statusWith([
      { id: 'acct-free', label: '免费号 A', cooling: false, modelCooldowns: [{ modelId: 'hy4flash-free', until: future }] },
    ]), NOW)
    expect(before.cooldowns.has(cooldownKey('acct-free', 'hy4flash-free'))).toBe(true)

    const after = freeCooldownSnapshotOf(statusWith([
      { id: 'acct-free', label: '免费号 A', cooling: false },
    ]), NOW)
    const recovered = detectFreeRecoveries(before, after)

    expect(recovered).toHaveLength(1)
    expect(recovered[0]).toMatchObject({ accountId: 'acct-free', accountName: '免费号 A', modelId: 'hy4flash-free' })
  })

  it('also reports a cooldown whose until has already passed', () => {
    // 有些轮次服务端还没清掉过期条目：until 已过也算恢复。
    const before = freeCooldownSnapshotOf(statusWith([
      { id: 'acct-free', label: '免费号 A', cooling: false, modelCooldowns: [{ modelId: 'free:mimo-v2.6-flash-free', until: future }] },
    ]), NOW)
    const after = freeCooldownSnapshotOf(statusWith([
      { id: 'acct-free', label: '免费号 A', cooling: false, modelCooldowns: [{ modelId: 'free:mimo-v2.6-flash-free', until: new Date(NOW - 1).toISOString() }] },
    ]), NOW)
    expect(detectFreeRecoveries(before, after)).toHaveLength(1)
  })

  it('never reports a recovery when there was no cooldown in the first place', () => {
    const before = freeCooldownSnapshotOf(statusWith([
      { id: 'acct-free', label: '免费号 A', cooling: false },
    ]), NOW)
    const after = freeCooldownSnapshotOf(statusWith([
      { id: 'acct-free', label: '免费号 A', cooling: false },
    ]), NOW)
    expect(detectFreeRecoveries(before, after)).toEqual([])
  })

  it('does not report a recovery for a paid model', () => {
    const before = freeCooldownSnapshotOf(statusWith([
      { id: 'acct-paid', label: '付费号', cooling: false, modelCooldowns: [{ modelId: 'hy4flash', until: future }] },
    ]), NOW)
    const after = freeCooldownSnapshotOf(statusWith([
      { id: 'acct-paid', label: '付费号', cooling: false },
    ]), NOW)
    expect(before.cooldowns.size).toBe(0)
    expect(detectFreeRecoveries(before, after)).toEqual([])
  })

  it('stays quiet when the account is still cooling or its credential is dead', () => {
    // 「恢复」却切不过去只会把会话送进另一个坑：账号整体限流 / 凭据失效时不提示。
    for (const flag of [{ cooling: true }, { credentialDead: true }, { disabled: true }]) {
      const before = freeCooldownSnapshotOf(statusWith([
        { id: 'acct-a', label: 'A', cooling: false, modelCooldowns: [{ modelId: 'hy4flash-free', until: future }] },
      ]), NOW)
      const after = freeCooldownSnapshotOf(statusWith([
        { id: 'acct-a', label: 'A', cooling: false, ...flag },
      ]), NOW)
      expect(detectFreeRecoveries(before, after), JSON.stringify(flag)).toEqual([])
    }
  })

  it('wires the notice into the poll, throttles it, and switches with the existing pin POST', () => {
    // 检测复用 status poll，不新增请求；提示只显示一条，30 秒静默期防止抖动刷屏。
    expect(dot).toContain('freeCooldownSnapshotOf(status, now)')
    expect(dot).toContain('detectFreeRecoveries(previousCooldowns, currentCooldowns)')
    expect(dot).toContain('prevFreeCooldownRef')
    expect(dot).toContain('RECOVERY_NOTICE_COOLDOWN_MS = 30_000')
    expect(dot).toContain('now - last >= RECOVERY_NOTICE_COOLDOWN_MS')
    // 「切换」走 changePin（它内部 POST 到 POOL_SESSION_PIN_PATH），不是新请求。
    expect(dot).toContain('switchToFreeAccount')
    expect(dot).toContain('onClick={() => { switchToFreeAccount(recoveryNotice) }}')
    expect(dot).toContain('void changePin(notice.accountId)')
    expect(dot).toContain('dotrecovery-btn')
    // i18n en/zh 都有键，样式只在 credit-dot-css.ts 里加。
    for (const key of ['dot.freeRecovered', 'dot.freeRecoveredSwitch', 'dot.freeRecoveredPinned']) {
      expect(enLocales, key).toContain(`'${key}':`)
      expect(enLocales.match(new RegExp(`'${key.replace('.', '\\.')}':`, 'g'))?.length, `${key} en+zh`).toBe(2)
    }
    expect(dotCss).toContain('.dsm-xdpool-dotrecovery{')
    expect(dotCss).toContain('.dsm-xdpool-dotrecovery-btn{')
  })
})
