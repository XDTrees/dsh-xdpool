import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * 单渠道登录流已经并入账号池：一级「登录通道」Tab 移除，登录状态机只留一份。
 *
 * The bundle has no DOM in this process, so — like the rest of this suite — the
 * contract is asserted on the source: the pool embeds ChannelsPage instead of
 * re-implementing the polling/opening/paste flow, and the old tab is gone from
 * every nav surface.
 */
const poolCard = readFileSync(new URL('../src/client/PoolCard.tsx', import.meta.url), 'utf8')
const section = readFileSync(new URL('../src/client/ChannelPoolSection.tsx', import.meta.url), 'utf8')
const channels = readFileSync(new URL('../src/client/ChannelsPage.tsx', import.meta.url), 'utf8')

describe('one login state machine', () => {
  it('the pool embeds ChannelsPage for the active channel', () => {
    expect(section).toContain("from './ChannelsPage.tsx'")
    expect(section).toContain('<ChannelsPage')
    expect(section).toContain('embeddedChannel={loginEntry.channel}')
    expect(section).toContain('onSignedIn={')
    expect(section).toContain('onExit={')
    // 旧的就地登录轮询已删除，不能留下第二套
    expect(section).not.toContain('login.poll')
    expect(section).not.toContain('loginKindOf')
  })

  it('keeps the verified flow in ChannelsPage, not a copy', () => {
    for (const marker of [
      'POLL_INTERVAL_MS = 2_000',
      "callPack('login.poll'",
      "callPack('account.create'",
      '我已完成登录',
      '重新打开登录页',
      'submitPaste',
      'paste-credential',
      'embeddedChannel',
    ]) {
      expect(channels, `${marker} 应仍在登录状态机里`).toContain(marker)
    }
  })

  it('has no import cycle back into the pool', () => {
    expect(channels).not.toContain("from './ChannelPoolSection.tsx'")
  })

  it('offers all three in-place entries', () => {
    expect(section).toContain('暂未添加账号 · 点击添加账号')
    expect(section).toContain('重新登录')
    expect(section).toContain('setLoginChannelId(channel.id)')
  })

  it('keeps only the header cancel in the embedded login view', () => {
    const cancels = channels.match(/>取消<\/button>/gu) ?? []
    // 登录主视图 + 自动启动前的占位视图各一个，且都在 .mhead 右上角。
    expect(cancels).toHaveLength(2)
    const paste = channels.slice(
      channels.indexOf("activeUi.via === 'paste'"),
      channels.indexOf("phase === 'paste-credential'"),
    )
    expect(paste).not.toContain('取消')
  })
})

describe('the login tab is gone', () => {
  it('PoolCard has no channels tab and no ChannelsPage import', () => {
    expect(poolCard).not.toContain("id: 'channels'")
    expect(poolCard).not.toContain("from './ChannelsPage.tsx'")
    expect(poolCard).not.toContain("setPage('channels')")
  })

  it('keeps the other six top-level tabs', () => {
    for (const id of ['pool', 'aggregate', 'ledger', 'routing', 'gateway', 'backup']) {
      expect(poolCard).toContain(`{ id: '${id}'`)
    }
  })

  it('does not auto-start a login from the unbound picker', () => {
    // 选择器只切换渠道详情；登录必须由虚线框 / 操作菜单 / 重新登录再点一次。
    const picker = section.slice(section.indexOf('const picker ='), section.indexOf('const emptyMain ='))
    expect(picker).toContain('setOwnActive(entry.channel.id)')
    expect(picker).not.toContain('setLoginChannelId')
  })
})
