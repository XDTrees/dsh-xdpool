import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const cardSrc = readFileSync(new URL('../src/client/MagpieAwareCard.tsx', import.meta.url), 'utf8')
const dotSrc = readFileSync(new URL('../src/client/MagpieAwareCreditDot.tsx', import.meta.url), 'utf8')
const qcSrc = readFileSync(new URL('../src/client/QuotaCenter.tsx', import.meta.url), 'utf8')
const hookSrc = readFileSync(new URL('../src/client/useQuotaCenter.ts', import.meta.url), 'utf8')
const pageSrc = readFileSync(new URL('../src/client/page.tsx', import.meta.url), 'utf8')
const modeSrc = readFileSync(new URL('../src/backend/magpie-mode.ts', import.meta.url), 'utf8')
const coreSrc = readFileSync(new URL('../src/backend/bridge-core-controller.ts', import.meta.url), 'utf8')
const settingsSrc = readFileSync(new URL('../src/client/BackupPanel.tsx', import.meta.url), 'utf8')
const shellSrc = readFileSync(new URL('../src/client/shell.tsx', import.meta.url), 'utf8')
const poolCardSrc = readFileSync(new URL('../src/client/PoolCard.tsx', import.meta.url), 'utf8')
const storeSrc = readFileSync(new URL('../src/client/bridge-snapshot-store.ts', import.meta.url), 'utf8')
const magpieEntrySrc = readFileSync(new URL('../src/client/magpie-entry.ts', import.meta.url), 'utf8')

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
    expect(coreSrc).toContain('manageUrl: controlUrl')
  })

  it('keeps MagpieModePanel loading/offline intact and moves entry switches to Settings', () => {
    expect(cardSrc).toContain('正在检测运行模式')
    expect(cardSrc).toContain('Magpie 当前离线')
    // Live refresh is driven through BridgeSnapshotStore (`?refresh=1` lives in store).
    expect(cardSrc).toContain('store.refresh({ live: true')
    expect(storeSrc).toContain('?refresh=1')
    // 外壳杂项已收进设置页；Magpie 模式不再单独维护第二套开关。
    expect(cardSrc).not.toContain('SIDEBAR_ROW_FIELD')
    expect(settingsSrc).toContain('sidebarRowTitle')
    expect(settingsSrc).toContain('xdpool-quota-indicator-toggle')
    expect(coreSrc).toContain("searchParams.get('refresh') === '1'")
  })

  it('opens MagpieAwareCreditDot popover upward from the bottom composer dock', () => {
    expect(dotSrc).toContain('const above = box.top - height - 8')
    expect(dotSrc).toContain('above >= margin ? above')
  })

  it('exposes multi-tab management console without retired-route 404 fetches in Magpie mode (P1 #7)', () => {
    // Retired Bridge v0.3 endpoints (previously 404 loops) are NEVER referenced by the card.
    expect(cardSrc).not.toContain('POOL_MAGPIE_PROVIDERS_PATH')
    expect(cardSrc).not.toContain('POOL_MAGPIE_GROUPS_PATH')
    expect(cardSrc).not.toContain('POOL_MAGPIE_ACTION_PATH')
    expect(cardSrc).not.toContain('POOL_MAGPIE_MIGRATION_PLAN_PATH')
    expect(cardSrc).not.toContain('POOL_MAGPIE_CATALOG_PATH')
    expect(cardSrc).not.toContain('POOL_MAGPIE_PROVIDER_MODELS_PATH')
    // Live bridge routes that DO exist remain wired.
    expect(cardSrc).toContain('POOL_MAGPIE_PAIR_START_PATH')
    expect(cardSrc).toContain('POOL_MAGPIE_PAIR_STATUS_PATH')
    expect(cardSrc).toContain('POOL_MAGPIE_UNPAIR_PATH')
    expect(cardSrc).toContain('runCheckin')
    // Action identifiers kept in the UI for local handling/feedback.
    expect(cardSrc).toContain("id: 'provider.toggle'")
    expect(cardSrc).toContain("id: 'group.routing'")
    expect(cardSrc).toContain("id: 'accounts.checkin'")
    // P2: dangerous admin/proxy routes are NEVER registered by the model lane or root bridge core.
    expect(modeSrc).not.toContain('POOL_MAGPIE_PROVIDERS_PATH')
    expect(modeSrc).not.toContain('POOL_MAGPIE_GROUPS_PATH')
    expect(modeSrc).not.toContain('POOL_MAGPIE_ACTION_PATH')
    expect(coreSrc).not.toContain('POOL_MAGPIE_GATEWAY_KEYS_PATH')
    expect(coreSrc).not.toContain('POOL_MAGPIE_ACTION_PATH')
    expect(coreSrc).toContain('POOL_MAGPIE_SNAPSHOT_PATH')
  })

  it('distinguishes XDPool Bridge from Magpie native app and includes 3-level hierarchy, privacy toggle, model test, and visual routing', () => {
    expect(cardSrc).toContain('打开 XDPool Bridge')
    expect(cardSrc).not.toContain('>在 Magpie 中管理<')
    expect(cardSrc).not.toContain("id: 'channels'")
    expect(qcSrc).toContain('XDPool Bridge ↗')
    expect(dotSrc).not.toContain('在 Magpie 中管理')
    expect(hookSrc).toContain('buildChannelHierarchy')
    expect(cardSrc).toContain('xdpool-privacy-toggle')
    // Online model test / provider model route is retired in Bridge v0.3: local explanation only, no request.
    expect(cardSrc).not.toContain('POOL_MAGPIE_PROVIDER_MODELS_PATH')
    expect(cardSrc).not.toContain('POOL_MAGPIE_ACTION_PATH')
    expect(cardSrc).not.toContain("id: 'provider.model.test'")
    expect(cardSrc).toContain('runExactModelTest')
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

  it('drops the always-on Magpie/Local switcher and keeps the escape hatch plus dock sync', () => {
    /*
     * 侧栏顶部常驻的「XDPool × Local mode + Local 模式 | Magpie 模式」分段控件已移除：
     * 它要求先选一套模式才看得到内容，而 Magpie 模式会整套换壳，于是「看一眼
     * Magpie 页」读起来像「离开其它所有页」。入口改为设置页的单个开关。
     *
     * 保住的：后端 magpieMode、`switchRunMode`、以及 Magpie 模式页里的「切回 Local」
     * 出口 —— 那个对话框原来是分段控件的下游，控件没了就必须另留一个入口。
     */
    expect(cardSrc).not.toContain('mp-mode-seg')
    expect(cardSrc).not.toContain('xdpool-run-mode-switcher')
    expect(cardSrc).not.toContain('XDPool × Local mode')
    // 外壳不再有模式控件的位置（宽档 .rail-brand 下 / 中窄顶栏 / 手机顶栏三处）
    expect(shellSrc).not.toContain('modeControl')
    expect(shellSrc).not.toContain('dsm-xdpool-topmode')
    expect(poolCardSrc).not.toContain('modeControl')
    expect(cardSrc).toContain('xdpool-confirm-local-switch')
    expect(cardSrc).toContain('xdpool-switch-local')
    expect(cardSrc).toContain('Magpie 模式')
    expect(cardSrc).toContain('Local 模式')
    expect(cardSrc).toContain('switchRunMode')
    expect(dotSrc).toContain('useBridgeSnapshotStore')
    expect(dotSrc).not.toContain('probeMagpieStatus(')
    expect(storeSrc).toContain('XDPOOL_MODE_CHANGED_EVENT')
    // 入口显隐由设置页的开关决定，默认关闭
    expect(settingsSrc).toContain('xdpool-magpie-entry-toggle')
    expect(magpieEntrySrc).toContain("MAGPIE_ENTRY_FIELD = 'magpieEntry'")
    expect(poolCardSrc).toContain('readMagpieEntry(settingsScope)')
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
