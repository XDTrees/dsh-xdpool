import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * 「重新检测账号」必须真的存在，并且和「刷新余额」是两件事。
 *
 * 两条都曾经坏过：
 * 1. 3.0 重做时，`rescan()`（POST /dsh-xdpool/accounts/rescan，重新扫描本机
 *    WorkBuddy 客户端里已登录的账号文件）留了下来，但界面上再也没有按钮调它
 *    —— 用户能看到的只有渠道页那个本地刷新，于是「重新检测账号」凭空消失。
 * 2. 那个本地刷新按钮曾经也叫「重新检测账号」，但它只重读余额和状态，不扫
 *    账号文件；同名不同事，用户按了以为没反应。
 *
 * 卡片不在这里渲染（CJS 包，交给没有任何 DOM 的宿主对话框），所以断言落在
 * 源码契约上，与 `card-shell.test.ts` 的做法一致。
 */

const poolCard = readFileSync(new URL('../src/client/PoolCard.tsx', import.meta.url), 'utf8')
const channelPool = readFileSync(new URL('../src/client/ChannelPoolSection.tsx', import.meta.url), 'utf8')

describe('account rescan wiring', () => {
  it('wires a button to the server rescan instead of leaving rescan() dead', () => {
    /* The call, not merely the definition: a `rescan` that nothing invokes was
     * exactly the regression. */
    expect(poolCard).toMatch(/onClick=\{\(\)\s*=>\s*\{\s*void rescan\(region\)/)
    expect(poolCard).toContain('重新检测账号')
    expect(poolCard).toContain('POOL_RESCAN_PATH')
  })

  /**
   * The block that CONTAINS the button has to actually reach the DOM.
   *
   * It is gated on the channel the user selected, and the gate used to read a
   * `selectedChannel` state that nothing ever wrote (there is no onSelect to the
   * middle column), so the whole region-card block - account cards included -
   * never rendered. PoolCard now hands ChannelPoolSection a channel-aware
   * renderer, and ChannelPoolSection calls it with its own `chosen`.
   */
  it('renders the account block for the channel the section actually selected', () => {
    expect(poolCard).toMatch(/regionCards=\{channelId\s*=>/)
    expect(channelPool).toContain('regionCards?.(chosen)')
    expect(channelPool).not.toContain('showPoolAccounts')
  })

  it('keeps the local refresh labelled separately from the real rescan', () => {
    /* channel detail's recheck() only re-reads status/balances. */
    const recheckButtons = channelPool.match(/onClick=\{\(\)\s*=>\s*\{\s*void recheck\(channel\.id\)\s*\}\}[\s\S]{0,160}?<\/button>/gu) ?? []
    expect(recheckButtons.length).toBeGreaterThan(0)
    for (const button of recheckButtons) {
      expect(button).toContain('刷新余额')
      expect(button).not.toContain('重新检测账号')
    }
  })
})
