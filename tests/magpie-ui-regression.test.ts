import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const cardSrc = readFileSync(new URL('../src/client/MagpieAwareCard.tsx', import.meta.url), 'utf8')
const dotSrc = readFileSync(new URL('../src/client/MagpieAwareCreditDot.tsx', import.meta.url), 'utf8')
const qcSrc = readFileSync(new URL('../src/client/QuotaCenter.tsx', import.meta.url), 'utf8')
const hookSrc = readFileSync(new URL('../src/client/useQuotaCenter.ts', import.meta.url), 'utf8')
const pageSrc = readFileSync(new URL('../src/client/page.tsx', import.meta.url), 'utf8')
const modeSrc = readFileSync(new URL('../src/backend/magpie-mode.ts', import.meta.url), 'utf8')
const settingsSrc = readFileSync(new URL('../src/client/BackupPanel.tsx', import.meta.url), 'utf8')

describe('Magpie × XDPool UI regressions', () => {
  it('renders MagpieModePanel inside PoolShell (wide) instead of bare 3-col .app', () => {
    // Regression: bare `<div className="app"><main className="main">` placed <main>
    // into the 200px left rail column of the 3-column grid.
    expect(cardSrc).toContain('<PoolShell')
    expect(cardSrc).toContain('wide')
    expect(cardSrc).not.toContain('<div className="app">')
    expect(pageSrc).toContain("height: '100%'")
    expect(pageSrc).toContain("overflow: 'auto'")
  })

  it('never hardcodes port 3455 and reads loopback manageUrl from host status', () => {
    expect(cardSrc).not.toContain('3455')
    expect(dotSrc).not.toContain('3455')
    expect(cardSrc).toContain('resolveMagpieManageUrl')
    expect(dotSrc).toContain('resolveMagpieManageUrl')
    expect(modeSrc).toContain('manageUrl: controlUrl')
  })

  it('keeps MagpieModePanel loading/offline intact and moves entry switches to Settings', () => {
    expect(cardSrc).toContain('正在检测运行模式')
    expect(cardSrc).toContain('Magpie 当前离线')
    expect(cardSrc).toContain('?refresh=1')
    // 外壳杂项已收进设置页；Magpie 模式不再单独维护第二套开关。
    expect(cardSrc).not.toContain('SIDEBAR_ROW_FIELD')
    expect(settingsSrc).toContain('sidebarRowTitle')
    expect(settingsSrc).toContain('xdpool-quota-indicator-toggle')
    expect(modeSrc).toContain("searchParams.get('refresh') === '1'")
  })

  it('opens MagpieAwareCreditDot popover upward from the bottom composer dock', () => {
    expect(dotSrc).toContain('const above = box.top - height - 8')
    expect(dotSrc).toContain('above >= margin ? above')
  })

  it('exposes multi-tab management console and real CLI-backed actions in Magpie mode', () => {
    expect(cardSrc).toContain('POOL_MAGPIE_PROVIDERS_PATH')
    expect(cardSrc).toContain('POOL_MAGPIE_GROUPS_PATH')
    expect(cardSrc).toContain('POOL_MAGPIE_ACTION_PATH')
    expect(cardSrc).toContain('POOL_MAGPIE_MIGRATION_PLAN_PATH')
    expect(cardSrc).toContain("id: 'provider.toggle'")
    expect(cardSrc).toContain("id: 'group.routing'")
    expect(cardSrc).toContain("id: 'accounts.checkin'")
    expect(modeSrc).toContain('POOL_MAGPIE_PROVIDERS_PATH')
    expect(modeSrc).toContain('POOL_MAGPIE_GROUPS_PATH')
    expect(modeSrc).toContain('POOL_MAGPIE_ACTION_PATH')
    expect(modeSrc).toContain('POOL_MAGPIE_MIGRATION_PLAN_PATH')
  })

  it('distinguishes XDPool Bridge from Magpie native app and includes 3-level hierarchy, privacy toggle, model test, and visual routing', () => {
    expect(cardSrc).toContain('打开 XDPool Bridge')
    expect(cardSrc).not.toContain('>在 Magpie 中管理<')
    expect(cardSrc).not.toContain("id: 'channels'")
    expect(qcSrc).toContain('XDPool Bridge ↗')
    expect(dotSrc).not.toContain('在 Magpie 中管理')
    expect(hookSrc).toContain('buildChannelHierarchy')
    expect(cardSrc).toContain('xdpool-privacy-toggle')
    expect(cardSrc).toContain('POOL_MAGPIE_PROVIDER_MODELS_PATH')
    expect(cardSrc).toContain("id: 'provider.model.test'")
    expect(cardSrc).toContain('路由可视化与策略控制')
    expect(qcSrc).toContain('Magpie 用量统计')
    expect(cardSrc).toContain('只读 Dry-Run 迁移预检')
  })

  it('enforces 2x2 KPI layout, collapsible routing groups with accurate order semantics, and honest migration scope', () => {
    expect(cardSrc).toContain("gridTemplateColumns: 'repeat(2, minmax(0, 1fr))'")
    expect(qcSrc).toContain('activeUsage.cost.toFixed(2)')
    expect(cardSrc).toContain('const isOrderedStrategy = g.strategy === \'order\'')
    expect(cardSrc).toContain('运行时动态调度，列表顺序不代表固定回退序')
    expect(cardSrc).toContain('未发现 aggregate.json（不代表 .xdpool 目录无其他本地数据）')
    expect(cardSrc).toContain('未纳入预检项')
  })

  it('unifies QuotaCenter across dock popover and main fullscreen with hover preview and mode headers', () => {
    expect(cardSrc).toContain('XDPool × Magpie mode')
    expect(cardSrc).toContain('XDPool × Local mode')
    expect(cardSrc).toContain('<QuotaCenter')
    expect(dotSrc).toContain('<QuotaCenter')
    expect(dotSrc).toContain('xdpool-dock-bar')
    expect(dotSrc).toContain('xdpool-dock-hover')
    expect(qcSrc).toContain('XDPool × Magpie mode')
    expect(qcSrc).toContain('临期优先')
    expect(qcSrc).toContain('手动签到')
    expect(qcSrc).toContain('不支持签到')
    expect(qcSrc).toContain('模型用量排行')
    expect(qcSrc).toContain('供应商用量分布')
  })

  it('exposes explicit Magpie/Local run mode switcher with confirmation and dock sync', () => {
    expect(cardSrc).toContain('xdpool-run-mode-switcher')
    expect(cardSrc).toContain('xdpool-confirm-local-switch')
    expect(cardSrc).toContain('Magpie 模式')
    expect(cardSrc).toContain('Local 模式')
    expect(cardSrc).toContain('switchRunMode')
    expect(dotSrc).toContain('XDPOOL_MODE_CHANGED_EVENT')
  })

  it('keeps credits, tokens and vendor units in separate Quota Center dimensions', () => {
    // The UI must ask for one unit queue at a time instead of filtering a mixed list.
    expect(hookSrc).toContain('buildExpiringQueues')
    expect(hookSrc).toContain('expiringQueues')
    expect(qcSrc).toContain('qc-unit-bar')
    expect(qcSrc).toContain('data-testid={`qc-unit-tab-${tab.kind}`}')
    expect(qcSrc).toContain('不参与积分汇总')
    expect(qcSrc).toContain('账号总积分')
    expect(qcSrc).toContain('账号总 Token')
    expect(qcSrc).toContain('qc-hero-tokens')
    expect(qcSrc).toContain('估算')
    // A token reset can no longer answer a credits expiry badge in the dock preview.
    expect(dotSrc).toContain("earliestChannelExpiry(ch, now, 'credits')")
    expect(dotSrc).toContain("earliestChannelExpiry(ch, now, 'tokens')")
  })

  it('marks routing group rows in the active catalog instead of showing only a member provider', () => {
    // `group/<id>` rows carry the provider of their first member; the badge alone read as "a qoder model".
    expect(cardSrc).toContain('isMagpieRouteGroupId(m.id)')
    expect(cardSrc).toContain('MAGPIE_ROUTE_GROUP_LABEL')
  })
})
