import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * Settings is now the only place for appearance, backup and about.
 *
 * The shell had collected theme, Star, the group QR and the sidebar/quota
 * switches across the rail, the compact top bar, the phone drawer and two
 * popovers. This pins the move: those controls exist once, in Settings, and the
 * shell is back to brand + mode + navigation.
 */
const settings = readFileSync(new URL('../src/client/BackupPanel.tsx', import.meta.url), 'utf8')
const shell = readFileSync(new URL('../src/client/shell.tsx', import.meta.url), 'utf8')
const poolCard = readFileSync(new URL('../src/client/PoolCard.tsx', import.meta.url), 'utf8')
const css = readFileSync(new URL('../src/client/info-center-css.ts', import.meta.url), 'utf8')
const locales = readFileSync(new URL('../src/client/locales.ts', import.meta.url), 'utf8')
const icons = readFileSync(new URL('../src/client/rail-icons.ts', import.meta.url), 'utf8')

describe('the Settings page', () => {
  it('keeps the three blocks in order', () => {
    const appearance = settings.indexOf('外观与入口')
    const backup = settings.indexOf('数据备份与恢复')
    const about = settings.indexOf('>关于<')
    expect(appearance).toBeGreaterThan(-1)
    expect(backup).toBeGreaterThan(appearance)
    expect(about).toBeGreaterThan(backup)
    expect(settings).toContain('立即备份')
    expect(settings).toContain('历史备份')
  })

  it('owns both entry switches and the three-way theme', () => {
    expect(settings).toContain("role=\"switch\" className=\"sw\"")
    expect(settings).toContain('xdpool-quota-indicator-toggle')
    expect(settings).toContain('ic-theme-pick')
    for (const key of ['shell.themeHost', 'shell.themeDark', 'shell.themeLight']) {
      expect(settings).toContain(key)
    }
    expect(poolCard).toContain('theme={theme}')
    expect(poolCard).toContain('sidebarRow={sidebarRow}')
    expect(poolCard).toContain('quotaIndicator={quotaIndicator}')
  })

  it('owns the about block: version, update, Star and both community codes', () => {
    expect(settings).toContain('<UpdatePanel')
    expect(settings).toContain('https://github.com/XDTrees/dsh-xdpool')
    expect(settings).toContain('COMMUNITY_QR_WECHAT')
    expect(settings).toContain('COMMUNITY_QR_QQ')
    expect(settings).toContain('ic-settings-details')
  })
})

describe('the shell after the move', () => {
  it('has no rail-foot, theme button, more menu or drawer footer', () => {
    for (const marker of ['rail-foot', 'rail-theme', 'xdpool-theme-toggle', 'topThemeButton',
      'dsm-xdpool-more', 'dsm-xdpool-drawer-foot', 'openPop']) {
      expect(shell, `${marker} 不应留在外壳`).not.toContain(marker)
    }
  })

  it('shows the version as plain text, not an update button', () => {
    expect(shell).toContain('<span className="rail-ver">')
    expect(shell).toContain('<span className="dsm-xdpool-topver">')
    expect(shell).not.toContain('data-pop-trigger="update"')
  })

  it('renames the tab to Settings and uses the gear icon', () => {
    expect(poolCard).toContain("t?.('shell.tabSettings')")
    expect(locales).toContain("'shell.tabSettings': 'Settings'")
    expect(locales).toContain("'shell.tabSettings': '设置'")
    // 路由 id 保留 backup，旧记忆不会变成死链。
    expect(poolCard).toContain("id: 'backup'")
    const backupIcon = icons.slice(icons.indexOf('backup:'), icons.indexOf('star:'))
    expect(backupIcon).toContain('<circle')
  })

  it('styles the settings rows and theme picker', () => {
    expect(css).toContain('.app .ic-settings-row{')
    expect(css).toContain('.app .ic-theme-opt[data-active="true"]')
    expect(css).toContain('.app[data-w="phone"] .ic-theme-pick')
  })
})
