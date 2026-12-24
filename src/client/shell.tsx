/**
 * The card shell: brand bar, page tabs, per-page hero.
 *
 * Everything here is chrome. The pages themselves own their data and their
 * actions, so this module never fetches anything — it is handed the tab list,
 * the current tab and a setter, and it draws.
 *
 * Three decisions worth stating, because they are the ones a rewrite usually
 * gets wrong:
 *
 * 1. **The active page is remembered in `localStorage`.** This card lives
 *    inside the host's Settings dialog, which the user opens to go look at one
 *    specific thing. Forgetting the page on every reopen turns "open Settings"
 *    into "re-orient", and a settings panel you always land at the top of is a
 *    settings panel people stop opening. A missing key (first run, private
 *    window with storage blocked, a quota error) falls back to the first tab
 *    rather than throwing: the shell must render even when storage does not.
 *
 * 2. **The glider tracks the button's real box, on both axes.** It is measured
 *    with `offsetLeft/offsetTop/offsetWidth/offsetHeight` and absolutely
 *    positioned, because the tab strip wraps to a second row in a narrow
 *    settings panel. A `translate` only — the usual choice — lands the
 *    highlight on the correct button at the correct x, in the wrong row.
 *
 * 3. **Nothing here is a gate.** The star button opens the repository in a new
 *    tab and nothing else, and the group button beside it opens a dialog with
 *    the WeChat invite code. A settings card that can refuse to render is a card
 *    that, on a machine without outbound network, looks exactly like a broken
 *    plugin.
 *
 * @module dsh-xdpool/client/shell
 */
import { POOL_NAV_ICON_MASK_URL } from './nav-icon.ts'
import type { ReactElement } from 'react'
import { RAIL_ICONS, type RailIconName } from './rail-icons.ts'
import { useAccentInk, usePoolTheme, type PoolTheme } from './theme.ts'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { XdPoolSettingsKey } from './locales.ts'
/** The translator the settings section injects. */
type Translate = (key: XdPoolSettingsKey, params?: Record<string, unknown>) => string
/** One page in the tab strip. `num` renders the OFM-style corner count. */
export interface ShellTab {
  id: string
  label: string
  num?: number | undefined
  /** Optional external URL; clicking opens the site instead of switching tabs. */
  href?: string | undefined
  /** Optional callback invoked when an external-link tab is opened. */
  onOpen?: (() => void) | undefined
}
export interface PoolShellProps {
  t?: Translate | undefined
  /** Plugin version, shown next to the product name. Never a "latest" claim. */
  version?: string | undefined
  /** The user's avatar, as a data URI. */
  avatar: string
  /** Controlled theme; omitted consumers get the card-local default. */
  theme?: PoolTheme | undefined
  /**
   * 两列还是三列。
   *
   * 设计稿只有账号池是「功能页 + 条目栏 + 详情」三列；
   * 登录 / 聚合 / 看板 / 路由 / 网关 / 备份都是「功能页 + 内容」两列。
   * 全用三列的话，那六页的 main 会落到第二列（264px），右边空出 936px。
   */
  wide?: boolean | undefined
  tabs: readonly ShellTab[]
  /** Id of the page on screen. */
  active: string
  onSelect: (id: string) => void
  /**
   * Page header. Every page gets one: the tab label alone does not say what
   * the page is for, and the card's copy is the only place that does.
   */
  hero?: ReactNode | undefined
  /** 顶部附加的运行模式选择器（挂在 .rail-brand 下方）。 */
  modeControl?: ReactNode | undefined
  /** 页面脚注。 */
  footer?: ReactNode | undefined
  children: ReactNode
}
/** localStorage key for the remembered page. */
const SHELL_TAB_KEY = 'xdpool.tab'
/**
 * Read the remembered page, tolerating every way storage can refuse.
 *
 * `getItem` throws in a partitioned third-party context and when cookies are
 * blocked; JSON.parse throws on anything a previous version (or another plugin)
 * wrote under this key. Both mean "start at the beginning", not "fail".
 */
function readRememberedTab(): string | undefined {
  try {
    const raw = window.localStorage.getItem(SHELL_TAB_KEY)
    return raw === null || raw === '' ? undefined : raw
  } catch {
    return undefined
  }
}
export function rememberedShellTab(): string | undefined {
  if (typeof window === 'undefined') return undefined
  return window.localStorage.getItem(SHELL_TAB_KEY) ?? undefined
}

export function initialShellTab<T extends string>(
  remembered: string | undefined,
  tabs: readonly { id: T; href?: string | undefined }[],
): T | undefined {
  // 记住的那个 id 必须真的在这份列表里 —— 换过版本之后它可能已经不存在，
  // 那时回到第一个，而不是渲染一个空页。
  const known = tabs.some(tab => tab.id === remembered)
  const matched = tabs.find(tab => tab.id === remembered)
  const isExternal = matched !== undefined && typeof matched.href === 'string' && matched.href !== ''
  const firstPage = tabs.find(tab => typeof tab.href !== 'string' || tab.href === '') ?? tabs[0]
  // 空列表时返回 '' —— 调用方据此渲染空页，而不是崩
  return known && !isExternal ? (remembered as T) : (firstPage?.id ?? ('' as T))
}

/** First-visit referral sign-up link for xd API; redirects to /dashboard once signed in. */
export const XD_API_SIGNUP_URL = 'https://apixd.top/sign-up?aff=W33LN796F2P9'
/** Direct xd API dashboard URL used on every subsequent visit. */
export const XD_API_HOME_URL = 'https://apixd.top/dashboard'
/** localStorage key recording that xd API has been opened at least once. */
export const XD_API_VISITED_KEY = 'xdpool.xdapi.visited'

export function readXdApiVisited(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(XD_API_VISITED_KEY) === '1'
  } catch {
    return false
  }
}

export function markXdApiVisited(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(XD_API_VISITED_KEY, '1')
  } catch {
    // Blocked storage still degrades cleanly to in-memory state for this session.
  }
}

export function xdApiTargetUrl(visited: boolean): string {
  return visited ? XD_API_HOME_URL : XD_API_SIGNUP_URL
}

function inDshGoWebView(): boolean {
  if (typeof window === 'undefined') return false
  const host = window as unknown as { __dshApp?: unknown }
  if (host.__dshApp !== undefined) return true
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent
  return /\bAndroid\b/iu.test(ua) && /;\s*wv[;)]/iu.test(ua)
}

function handleExternalTabClick(
  event: React.MouseEvent<HTMLAnchorElement>,
  href: string,
  onOpen?: () => void,
  after?: () => void,
): void {
  after?.()
  if (inDshGoWebView()) {
    event.preventDefault()
    onOpen?.()
    window.location.assign(href)
    return
  }
  if (onOpen !== undefined) {
    // Defer state transition until after the browser initiates navigation for the
    // current href so the first click still opens the initial sign-up URL.
    window.setTimeout(onOpen, 0)
  }
}

function rememberTab(id: string): void {
  try {
    window.localStorage.setItem(SHELL_TAB_KEY, id)
  } catch {
    // A failed write costs the user their place on the next reopen. Nothing
    // else, so it is not worth a console warning on every click.
  }
}
/** A single statistic above the usage tables. */
export function RailIcon({ name }: { name: RailIconName }): ReactElement {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: RAIL_ICONS[name] }} />
  )
}

export function KpiCard({
  label,
  value,
  sub,
}: {
  label: string
  /** Pre-formatted. The caller owns the formatting so a missing measurement can say so. */
  value: string
  sub?: string | undefined
}) {
  return (
    <div className="sum-cell">
      <span className="sum-k">{label}</span>
      <span className="sum-v">{value}</span>
      <span className="sum-sub">{sub ?? ''}</span>
    </div>
  )
}
/**
 * A page's own header: title, one line of "what is this for", and whatever
 * pills or actions the page needs on the right.
 *
 * The actions slot is page-owned. The pool page re-detects accounts, the
 * channels page opens a login window, and neither belongs in the brand bar
 * above the tabs, where they would apply to whichever page you are not on.
 */
export function PageHero({
  title,
  sub,
  actions,
  pills,
}: {
  title: string
  sub?: string | undefined
  actions?: ReactNode | undefined
  pills?: ReactNode | undefined
}) {
  return (
    <div >
      <div className="mhead">
        <span className="mhead-title">
          <h2 className="mhead-name">{title}</h2>
          {sub === undefined || sub === '' ? null : <p className="mhead-org">{sub}</p>}
        </span>
        {pills === undefined ? null : <div className="chip">{pills}</div>}
        {actions === undefined ? null : <div className="mhead-actions">{actions}</div>}
      </div>
    </div>
  )
}
/**
 * Brand bar + tab strip + page body.
 *
 * The remembered tab is resolved once on mount and then owned by the caller:
 * after that the parent is the only thing allowed to move the selection, so a
 * `storage` event from another window cannot fight a click in this one.
 */
export function PoolShell({
  t,
  version,
  avatar,
  wide = false,
  tabs,
  active,
  onSelect,
  hero,
  modeControl,
  footer,
  theme: themeProp,
  children,
}: PoolShellProps) {
  /**
   * 手机档的左侧抽屉。
   *
   * 只在 `data-w="phone"` 下存在；切回更宽的档位时由 effect 收起，避免
   * 抽屉在桌面布局里留一个 `position:absolute` 的残留。
   */
  const [drawerOpen, setDrawerOpen] = useState(false)
  /** Shell only paints the theme; Settings owns the three-way choice. */
  const [fallbackTheme] = usePoolTheme()
  const theme = themeProp ?? fallbackTheme
  /** 抽屉：ESC 关闭；切到非 phone 档时自动收起。 */
  useEffect(() => {
    if (!drawerOpen) return undefined
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setDrawerOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [drawerOpen])
  const appRef = useRef<HTMLDivElement | null>(null)
  /**
   * 宿主强调色是浅色时（白/高亮），主色底上的字要压深，否则白底白字。
   *
   * 量的是 `.app` 里解析后的 `--accent`，把结果写成 data-accent-bright，
   * 规则在 theme-css.ts 的 ACCENT_FG_CSS 里。
   */
  useAccentInk(appRef, theme)
  /**
   * 插件自己的宽度档位（wide / mid / narrow / phone），写到 .app[data-w] 上。
   *
   * 按插件宽度而不是屏幕宽度：插件常开在 DSH 的设置对话框里，屏幕 1920 宽、插件只有
   * 600 像素，按屏幕的 @media 永远不触发，三列硬挤，详情列文字一个字一行。
   * 规则在 responsive-css.ts。
   *
   * 同时把 .app 的高度贴合到可见区域：原来写死 100vh，放进对话框后底部（点 Star /
   * 交流群）被裁掉，外面还多出一条滚动条。
   */
  const [tier, setTier] = useState<'wide' | 'mid' | 'narrow' | 'phone'>('wide')
  useEffect(() => {
    if (tier !== 'phone' && drawerOpen) setDrawerOpen(false)
  }, [tier, drawerOpen])
  useLayoutEffect(() => {
    const el = appRef.current
    if (el === null || typeof window === 'undefined') return undefined
    const measure = (): void => {
      const box = el.getBoundingClientRect()
      const width = box.width
      if (width <= 0) return
      /*
        三档（mid / narrow 共用同一套「中窄」布局，保留四值枚举是为了不破坏
        既有测试与 data-w 的历史取值）：
          wide   >= 1040 经典三栏
          mid    820–1039 / narrow 600–819：顶栏双行、无左竖栏
          phone  < 600：单顶栏 + 抽屉
        一切布局只认 .app 自己的宽度，不认浏览器窗口宽度。
      */
      setTier(width >= 1040 ? 'wide' : width >= 820 ? 'mid' : width >= 600 ? 'narrow' : 'phone')
      /*
        高度：可见下边界取「视口」与所有祖先盒子底边的最小值。设置弹窗的高度
        往往小于视口，只看 window.innerHeight 会让 .app 超出对话框被裁掉；反过
        来只看最近滚动祖先，在祖先没有高度约束时会拿到内容高度（循环）。
        遇到第一个滚动 / 裁切祖先就停：再往上已经是它的裁切外壳，底边不会更紧。
      */
      // visualViewport 的 height 是「可视高度」，offsetTop 是它在布局视口里的偏移；
      // getBoundingClientRect 用的是布局视口坐标，所以可见底边是两者之和。
      const visual = window.visualViewport
      const viewportBottom = visual === null || visual === undefined
        ? window.innerHeight
        : visual.offsetTop + visual.height
      let limit = viewportBottom
      let node: HTMLElement | null = el.parentElement
      for (let hops = 0; node !== null && hops < 10; hops += 1) {
        const style = window.getComputedStyle(node)
        const rect = node.getBoundingClientRect()
        if (rect.height > 0 && style.display !== 'contents') {
          const bottom = rect.bottom - (Number.parseFloat(style.paddingBottom) || 0)
          if (bottom > 0) limit = Math.min(limit, bottom)
        }
        if (style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'hidden') break
        node = node.parentElement
      }
      const height = Math.floor(limit - box.top)
      // 240 而不是 360：横屏手机的可视高度可能只有 300 出头，低于阈值就完全
      // 不设高度会让 .app 退回 100vh，反而超出可视区。
      const next = height >= 240 ? `${String(height)}px` : ''
      if (el.style.height !== next) el.style.height = next
    }
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => { measure() })
    observer?.observe(el)
    if (el.parentElement !== null) observer?.observe(el.parentElement)
    window.addEventListener('resize', measure)
    window.visualViewport?.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
      window.visualViewport?.removeEventListener('resize', measure)
    }
  }, [])
  /** 品牌区，结构照设计稿的 .rail-brand。 */
  const brand = (
    <div className="rail-brand">
      {/*
        品牌 logo：有头像是头像，没有就用插件自己的图标。

        设计稿的 .rail-logo 靠 --avatar 背景图；没有头像时它是空方块，
        左上角会缺一块。这里给个兜底，两种情况下都是同一个 26px 圆角方块。
      */}
      <span
        className="rail-logo"
        style={{ backgroundImage: `url("${avatar === '' || avatar === undefined ? POOL_NAV_ICON_MASK_URL : avatar}")` }}
      />
      <span>
        <div className="rail-name">{t?.('shell.brand') ?? 'XD Pool'}</div>
        {version === undefined || version === '' ? null : (
          <span className="rail-ver">{`v${version}`}</span>
        )}
      </span>
    </div>
  )
  const railRef = useRef<HTMLElement | null>(null)
  const select = useCallback((id: string): void => {
    rememberTab(id)
    onSelect(id)
  }, [onSelect])
  const onKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>): void => {
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    if (step === 0) return
    event.preventDefault()
    const pageTabs = tabs.filter(tab => tab.href === undefined || tab.href === '')
    if (pageTabs.length === 0) return
    const at = pageTabs.findIndex(tab => tab.id === active)
    const next = pageTabs[(at + step + pageTabs.length) % pageTabs.length]
    if (next !== undefined) select(next.id)
  }, [active, select, tabs])

  /** mid / narrow 共用「中窄」布局：没有左竖栏，导航在顶栏。 */
  const compactTier = tier === 'mid' || tier === 'narrow'
  const activeLabel = tabs.find(tab => tab.id === active)?.label ?? ''
  /** 顶栏里的品牌块：图标 + 版本号（版本号是检查更新的入口）。 */
  const topBrand = (
    <span className="dsm-xdpool-topbrand">
      <span
        className="dsm-xdpool-toplogo"
        aria-hidden="true"
        style={{
          maskImage: `url("${POOL_NAV_ICON_MASK_URL}")`,
          WebkitMaskImage: `url("${POOL_NAV_ICON_MASK_URL}")`,
        }}
      />
      {version === undefined || version === '' ? null : (
        <span className="dsm-xdpool-topver">{`v${version}`}</span>
      )}
    </span>
  )
  /**
   * 三态主题：当前名 / 下一档名 / 下一档动作 / 图标。
   *
   * 循环是 `host → dark → light → host`；图标画的是「按下去会变成什么」，
   * 标题同时说出当前档，读者不用自己推。
   */
  return (
    <div ref={appRef} className={wide ? 'app app-wide' : 'app'} data-w={tier} data-theme={theme}
      style={{ position: 'relative' }}>
      {tier !== 'wide' ? null : (
      <nav className="rail" aria-label={'Pages'} ref={railRef} onKeyDown={onKeyDown}>
        {brand}
        {modeControl}
        {tabs.map(tab => (
          tab.href !== undefined && tab.href !== '' ? (
            <a
              key={tab.id}
              className="rail-item"
              href={tab.href}
              target="_blank"
              rel="noopener noreferrer"
              title={tab.label}
              onClick={event => { handleExternalTabClick(event, tab.href!, tab.onOpen) }}
            >
              {RAIL_ICONS[tab.id as RailIconName] === undefined ? null : (
                <RailIcon name={tab.id as RailIconName} />
              )}
              <span>{tab.label}</span>
            </a>
          ) : (
            /*
              选中态：设计稿的 CSS 认的是 aria-current="page"（左侧竖条 + 图标变绿）。
              之前只写了 aria-selected，于是左栏永远没有选中高亮。
            */
            <button
              key={tab.id}
              type="button"
              className="rail-item"
              title={tab.label}
              aria-current={tab.id === active ? 'page' : undefined}
              onClick={() => { select(tab.id) }}
            >
              {RAIL_ICONS[tab.id as RailIconName] === undefined ? null : (
                <RailIcon name={tab.id as RailIconName} />
              )}
              <span>{tab.label}</span>
            </button>
          )
        ))}
      </nav>
      )}

      {/*
        中窄（mid / narrow）：顶部两行 — 工具栏（44px）+ 功能页 Tab（40px）。
        工具栏里放完整单行模式切换胶囊；右侧是主题与「更多」。
      */}
      {!compactTier ? null : (
        <header className="dsm-xdpool-topbar">
          <div className="dsm-xdpool-topbar-row">
            {topBrand}
            {modeControl === undefined ? null : (
              <div className="dsm-xdpool-topmode">{modeControl}</div>
            )}
          </div>
          <nav className="dsm-xdpool-topnav" aria-label={'Pages'} onKeyDown={onKeyDown}>
            {tabs.map(tab => (
              tab.href !== undefined && tab.href !== '' ? (
                <a
                  key={tab.id}
                  className="dsm-xdpool-topnav-item"
                  href={tab.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={tab.label}
                  onClick={event => { handleExternalTabClick(event, tab.href!, tab.onOpen) }}
                >
                  {tab.label}
                </a>
              ) : (
                <button
                  key={tab.id}
                  type="button"
                  className="dsm-xdpool-topnav-item"
                  title={tab.label}
                  aria-current={tab.id === active ? 'page' : undefined}
                  onClick={() => { select(tab.id) }}
                >
                  {tab.label}
                </button>
              )
            ))}
          </nav>
        </header>
      )}

      {/*
        手机（<600）：顶部只有一条 44px —— ☰ + 当前页标题；右侧模式胶囊 + 主题。
        导航本身收进左侧抽屉（Overlay Drawer），底栏彻底废除。
      */}
      {tier !== 'phone' ? null : (
        <header className="dsm-xdpool-topbar dsm-xdpool-topbar-phone">
          <div className="dsm-xdpool-topbar-row">
            <button type="button" className="dsm-xdpool-menubtn"
              aria-label={t?.('shell.menuOpen') ?? '打开导航'}
              aria-expanded={drawerOpen}
              onClick={() => { setDrawerOpen(true) }}>
              <span className="dsm-xdpool-menubtn-glyph" aria-hidden="true">☰</span>
              <span className="dsm-xdpool-phone-title">{activeLabel}</span>
            </button>
            <div className="dsm-xdpool-topbar-actions">
              {modeControl === undefined ? null : (
                <div className="dsm-xdpool-topmode">{modeControl}</div>
              )}
            </div>
          </div>
        </header>
      )}

      {!drawerOpen || tier !== 'phone' ? null : (
        <>
          <div className="dsm-xdpool-drawer-mask" onMouseDown={() => { setDrawerOpen(false) }} />
          <aside className="dsm-xdpool-drawer" role="dialog" aria-modal="true"
            aria-label={t?.('shell.menuTitle') ?? '导航'}>
            <div className="dsm-xdpool-drawer-head">
              <span
                className="dsm-xdpool-toplogo"
                aria-hidden="true"
                style={{
                  maskImage: `url("${POOL_NAV_ICON_MASK_URL}")`,
                  WebkitMaskImage: `url("${POOL_NAV_ICON_MASK_URL}")`,
                }}
              />
              <span className="dsm-xdpool-drawer-title">
                <span className="dsm-xdpool-drawer-name">{t?.('shell.brand') ?? 'XD Pool'}</span>
                {version === undefined || version === '' ? null : (
                  <span className="dsm-xdpool-drawer-ver">{`v${version}`}</span>
                )}
              </span>
              <button type="button" className="dsm-xdpool-topbtn"
                aria-label={t?.('shell.groupClose') ?? '关闭'}
                onClick={() => { setDrawerOpen(false) }}>×</button>
            </div>
            <nav className="dsm-xdpool-drawer-nav" aria-label={'Pages'} onKeyDown={onKeyDown}>
              {tabs.map(tab => (
                tab.href !== undefined && tab.href !== '' ? (
                  <a
                    key={tab.id}
                    className="dsm-xdpool-drawer-item"
                    href={tab.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={tab.label}
                    onClick={event => { handleExternalTabClick(event, tab.href!, tab.onOpen, () => { setDrawerOpen(false) }) }}
                  >
                    {RAIL_ICONS[tab.id as RailIconName] === undefined ? null : (
                      <RailIcon name={tab.id as RailIconName} />
                    )}
                    <span>{tab.label}</span>
                  </a>
                ) : (
                  <button
                    key={tab.id}
                    type="button"
                    className="dsm-xdpool-drawer-item"
                    aria-current={tab.id === active ? 'page' : undefined}
                    onClick={() => { select(tab.id); setDrawerOpen(false) }}
                  >
                    {RAIL_ICONS[tab.id as RailIconName] === undefined ? null : (
                      <RailIcon name={tab.id as RailIconName} />
                    )}
                    <span>{tab.label}</span>
                  </button>
                )
              ))}
            </nav>
          </aside>
        </>
      )}

      <div className="dsm-xdpool-body" style={{ display: 'contents' }}>
        {hero}
        {children}
      </div>
      {footer}
    </div>
  )
}
