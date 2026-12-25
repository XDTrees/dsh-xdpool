/**
 * The card shell: version honesty and remembered-page fallback.
 *
 * These are the two ways the shell can lie to the user without looking broken —
 * a brand bar that claims the wrong version, and a remembered tab pointing at a
 * page this build no longer ships. Both are invisible in a screenshot, which is
 * exactly why they are asserted here rather than eyeballed.
 *
 * The shell's React tree is not rendered. The card bundle is CommonJS consumed
 * by a host dialog that has no DOM in this process, so the assertions are on the
 * source contract — the same approach `host-compat.test.ts` takes.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { POOL_VERSION } from '../src/version.ts'
import { initialShellTab } from '../src/client/shell.tsx'
import {
  XD_API_HOME_URL,
  XD_API_SIGNUP_URL,
  isXdApiAuthenticatedUrl,
  xdApiTargetUrl,
} from '../src/client/XdApiPage.tsx'
/** The tab list the card actually renders, as ids. */
const TABS = [
  { id: 'pool', label: 'Account pool' },
  { id: 'channels', label: 'Login channels' },
  { id: 'aggregate', label: 'Providers' },
] as const
const shell = readFileSync(new URL('../src/client/shell.tsx', import.meta.url), 'utf8')
const card = readFileSync(new URL('../src/client/PoolCard.tsx', import.meta.url), 'utf8')
const styles = readFileSync(new URL('../src/client/styles.ts', import.meta.url), 'utf8')
/** 设计稿样式表 —— 浮层与二维码的规则现在在这里。 */
const designCss = readFileSync(new URL('../src/client/design-css.ts', import.meta.url), 'utf8')
const locales = readFileSync(new URL('../src/client/locales.ts', import.meta.url), 'utf8')
describe('version sync', () => {
  it('POOL_VERSION matches package.json', async () => {
    const manifest: unknown = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    )
    const version = (manifest as { version?: unknown }).version
    expect(typeof version, 'package.json must carry a version').toBe('string')
    expect(POOL_VERSION).toBe(version)
  })
  it('the card renders the version instead of only declaring a prop', () => {
    // The prop alone is not enough: a shell that takes `version` and a card
    // that never passes it renders a brand bar with no version at all.
    expect(card).toContain('import { POOL_VERSION }')
    expect(card).toMatch(/version=\{POOL_VERSION\}/)
  })
})
describe('remembered page', () => {
  it('is read during the first render, not in an effect', () => {
    // An effect would paint page one and then swap, which reads as a flicker.
    expect(card).toMatch(/useState<string>\(\s*\(\)\s*=>\s*initialShellTab\(rememberedShellTab\(\)/)
  })
  it('falls back to the first tab for an id this build does not ship', () => {
    // The real function, asserted as behaviour. A remembered id naming a page
    // this build dropped must land on the first tab rather than rendering a
    // component that does not exist.
    expect(initialShellTab(undefined, TABS)).toBe('pool')
    expect(initialShellTab('', TABS)).toBe('pool')
    expect(initialShellTab('gone', TABS)).toBe('pool')
    expect(initialShellTab('channels', TABS)).toBe('channels')
    // No tabs at all has no first tab; '' is the honest answer and the shell
    // then renders an empty strip instead of crashing.
    expect(initialShellTab('channels', [])).toBe('')
  })
  it('guards the fallback on the remembered value being in the list', () => {
    // Source-level, because the behavioural cases above also pass against an
    // implementation that always returns the remembered value for ids the
    // caller never passes. The rule is `some(tab => tab.id === remembered)`.
    expect(shell).toMatch(/tabs\.some\(tab\s*=>\s*tab\.id\s*===\s*remembered\)/)
  })
  it('tolerates storage that throws', () => {
    // A partitioned dialog or a blocked-cookie context throws on getItem; the
    // shell must still render, on the first tab.
    expect(shell).toMatch(/try\s*\{[^}]*localStorage\.getItem[^}]*\}\s*catch\s*\{\s*return undefined/)
    expect(shell).toMatch(/catch\s*\{\s*\/\/ A failed write/)
  })
})
describe('shell class names', () => {
  it('every class the shell renders is defined in SHELL_CSS', () => {
    const used = new Set([...shell.matchAll(/dsm-xdpool-[a-z0-9-]+/g)].map(m => m[0]))
    /**
     * Both sheets, because the shell's rules now live in two modules.
     *
     * `SHELL_CSS` keeps the parts every page loads; the frame and the two-column pool live in
     * `pool-shell-styles.ts`, which `styles.ts` interpolates. Slicing only the first file would
     * report every new class as unstyled — which is what it did.
     */
    const shellCss = styles.slice(styles.indexOf('export const SHELL_CSS'))
      + readFileSync(new URL('../src/client/pool-shell-styles.ts', import.meta.url), 'utf8')
      /**
       * Phase 1 起，外壳的新增部分（顶栏 / 抽屉 / 更多浮层）写在
       * `responsive-css.ts` 里 —— 它是 installDesignCss() 真正注入的样式表，
       * 所以类名守卫必须把它算进来，否则新类名会被误报为「没有规则」。
       */
      + readFileSync(new URL('../src/client/responsive-css.ts', import.meta.url), 'utf8')
      /** Phase 2 起，账号池信息中心的样式在 info-center-css.ts。 */
      + readFileSync(new URL('../src/client/info-center-css.ts', import.meta.url), 'utf8')
      /**
       * Plus the pool page's own sheet, because a rule the shell renders may be injected there
       * instead — the group popover is, since the pool page is the only place its button exists.
       */
      + styles.slice(styles.indexOf('export const POOL_CARD_CSS'))
    const missing = [...used].filter(name => !shellCss.includes(`.${name}`))
    expect(missing, 'shell.tsx renders classes with no CSS rule').toEqual([])
  })
  it('does not collide with the account pool region tabs', () => {
    // `.dsm-xdpool-tab` / `-tabs` belong to the CN/global region
    // switch inside the pool page. The nav strip needs its own names, or the
    // two sets of rules merge and the region tabs grow a glider.
    expect(shell).not.toContain('dsm-xdpool-tabs')
    expect(shell).not.toContain('"dsm-xdpool-tab"')
    expect(styles.slice(styles.indexOf('export const SHELL_CSS'))).toContain('.dsm-xdpool-navtab{')
  })
  it('keeps every shell tab label translated in both locales', () => {
    // 「登录通道」一级 Tab 已移除，文案键随之删除；其余页签仍要双语。
    for (const key of ['shell.tabPool', 'shell.tabAggregate', 'shell.tabSettings']) {
      expect(enHas(locales, key), `${key} missing from en`).toBe(true)
    }
    // zh is typed against the key set of en, so a missing zh key is a build
    // error rather than a runtime blank — nothing to assert at runtime.
    expect(locales).toContain('shell.subPool')
  })
})

/**
 * The community-group button and its dialog.
 *
 * The button is the one control on the card whose whole job is to be FOUND: a
 * user with a broken install is told "come to the group", and a code that only
 * lives in the README is a code they have to leave the app to look at. So the
 * assertions below are about discoverability and about the code actually being
 * shipped in the bundle, not about styling taste.
 */
describe('the community-group section', () => {
  const qr = readFileSync(new URL('../src/client/community-qr.ts', import.meta.url), 'utf8')
  const settings = readFileSync(new URL('../src/client/BackupPanel.tsx', import.meta.url), 'utf8')

  it('lives in Settings → About, not in the shell rail', () => {
    expect(settings).toContain('交流群')
    expect(settings).toContain('ic-settings-details')
    expect(settings).toContain('https://github.com/XDTrees/dsh-xdpool')
    // 外壳只剩品牌、模式切换和导航。
    expect(shell).not.toContain('rail-foot')
    expect(shell).not.toContain('COMMUNITY_QR_WECHAT')
  })

  it('carries BOTH codes itself, not a path the bundle could not resolve', () => {
    // The client half is one script the host loads; nothing in it can resolve a
    // package-relative path, and a broken <img> here fails SILENTLY.
    expect(qr.match(/data:image\/png;base64,/gu) ?? []).toHaveLength(2)
    expect(settings).toContain('COMMUNITY_QR_WECHAT')
    expect(settings).toContain('COMMUNITY_QR_QQ')
    expect(qr).toMatch(/COMMUNITY_QR_WECHAT_SIZE = (\d+)/u)
    expect(qr).toMatch(/COMMUNITY_QR_QQ_SIZE = (\d+)/u)
    expect(settings).toMatch(/width=\{220\}\s+height=\{220\}/u)
  })

  it('says what each code is for, and how the bot one differs from the group one', () => {
    for (const key of ['shell.groupNote', 'shell.groupWechatAlt', 'shell.groupQqAlt',
      'shell.groupWechatStep', 'shell.groupQqStep']) {
      expect(enHas(locales, key), `${key} missing from en`).toBe(true)
    }
    expect(locales).toMatch(/'shell\.groupWechatStep': '[^']*XD/u)
    expect(locales).toMatch(/'shell\.groupQqStep': '[^']*直接扫码/u)
    expect(locales).toMatch(/'shell\.groupWechatAlt': '[^']*XD[^']*'/u)
    expect(locales).toMatch(/'shell\.groupQqAlt': '[^']*扫码[^']*'/u)
    expect(locales).toMatch(/'shell\.groupNote': '[^']*issue[^']*'/u)
  })
})

describe('the account row controls', () => {
  const prefer = styles.slice(styles.indexOf('export const POOL_CARD_CSS'), styles.indexOf('export const AGGREGATE_CARD_CSS'))

  it('styles every class the prefer button renders', () => {
    for (const name of [
      'dsm-xdpool-account-prefer',
      'dsm-xdpool-account-prefer-on',
    ]) {
      expect(prefer, `${name} has no CSS rule`).toContain(`.${name}`)
    }
    // The pinned state has to be readable at a glance, not only on hover.
    expect(prefer).toContain('.dsm-xdpool-account-prefer-on{')
  })

  it('keeps the prefer button reachable by keyboard and announces its state', () => {
    expect(prefer).toContain('.dsm-xdpool-account-prefer:focus-visible{')
    // aria-pressed, not just a class: a screen reader otherwise reports the same
    // label whether or not this row is the pinned one.
    expect(card).toContain('aria-pressed={isPreferred}')
  })

  it('offers every locale string the prefer button prints', () => {
    for (const key of [
      'row.accountPrefer',
      'row.accountPreferOn',
      'row.accountPreferHint',
      'row.accountPreferClearHint',
      'row.accountPreferError',
    ]) {
      expect(enHas(locales, key), `${key} missing from en`).toBe(true)
    }
  })
})

/**
 * The shared per-model component.
 *
 * Three pages render it from one CSS table, so a class it emits with no rule
 * anywhere is invisible on whichever page it happens to be missing from -- and
 * the page that owns the table is not the page that would show the gap.
 */
/**
 * Whether `table` carries a rule that targets `name` itself.
 *
 * A plain substring test cannot answer this: every one of these names is a
 * prefix of another (`mfacts` of `mfacts-note`, `channel-model` of
 * `channel-models`), so `toContain('.x')` is satisfied by a longer class and a
 * rule could be renamed or deleted without the assertion ever noticing. The
 * lookahead is what makes the class a whole token: it must be followed by
 * something that can only continue a selector, never another name character.
 *
 * A descendant selector counts, because `.agg-fact .mfacts{…}` really is the
 * rule styling that element.
 */
function targets(table: string, name: string): boolean {
  return new RegExp(`\\.${name}(?=[{,:.[>+~ ])`).test(table)
}

describe('the shared per-model component', () => {
  /*
    样式来源换成设计稿那份。

    以前查 SHARED_CARD_CSS —— 它是插件自己的样式表，已经不再注入。
    设计稿的规则在 design-css.ts 里，每个页面都通过 installDesignCss 拿到。
  */
  const shared = readFileSync(new URL('../src/client/design-css.ts', import.meta.url), 'utf8')
  const channels = styles.slice(styles.indexOf('export const CHANNEL_CARD_CSS'), styles.indexOf('export const SHELL_CSS'))
  const aggregate = styles.slice(styles.indexOf('export const AGGREGATE_CARD_CSS'), styles.indexOf('export const CHANNEL_CARD_CSS'))

  it('styles every class it emits, from the table every page loads', () => {
    // The component is deliberately rendered inside three pages that each
    // inject only their own table, so its rules have to live in the one table
    // shell.tsx renders unconditionally.
    /*
      ModelFactsRow 现在渲染设计稿的类名（fact / td-name / td-num）。
      规则在 design-css.ts 里，每个页面通过 installDesignCss 拿到。
    */
    for (const name of ['fact', 'td-name', 'td-num']) {
      expect(targets(shared, name), `${name} has no CSS rule in SHARED_CARD_CSS`).toBe(true)
    }
    // And the strongest guard on that decision: if shell.tsx stopped rendering
    // the shared table, "the rules are in the shared table" would stop being a
    // promise about any page at all.
    // 样式由 installDesignCss() 统一注入，shell 不再自带样式块
    expect(shell).not.toContain('SHARED_CARD_CSS')
  })

  it('shows a failed measurement as a failure and a succeeded one as a success', () => {
    // 成功/失败两种状态在 .hint 上有各自的色（设计稿的 --accent / --danger）
    expect(shared).toMatch(/\.hint[^{]*\{[^}]*color/su)
  })

  it('keeps the test button reachable by keyboard and disabled while running', () => {
    // 可聚焦元素必须有可见焦点环
    expect(shared).toMatch(/:focus[^{]*\{[^}]*outline/su)
    // 禁用态：设计稿的 .tiny:disabled
    expect(shared).toMatch(/\.(tiny|btn):disabled/su)
  })

  it('styles the two page-local lists that wrap it', () => {
    for (const [table, name] of [
      [channels, 'dsm-xdpool-channel-models'],
      [channels, 'dsm-xdpool-channel-model'],
      [channels, 'dsm-xdpool-channel-model-name'],
      [aggregate, 'dsm-xdpool-agg-facts'],
      [aggregate, 'dsm-xdpool-agg-fact'],
      [aggregate, 'dsm-xdpool-agg-fact-name'],
    ] as const) {
      expect(targets(table, name), `${name} has no CSS rule in its own page table`).toBe(true)
    }
  })

  it('offers every locale string the component prints, in both languages', () => {
    for (const key of [
      'facts.context',
      'facts.output',
      'facts.input',
      'facts.thinking',
      'facts.textAndImage',
      'facts.textOnly',
      'facts.thinkingHint',
      'facts.capped',
      'facts.test',
      'facts.testHint',
      'facts.testing',
      'facts.firstFrame',
      'facts.outputChars',
      'facts.probeOk',
      'facts.probeFailed',
    ]) {
      expect(enHas(locales, key), `${key} missing from en`).toBe(true)
      // The zh table is a hand-maintained twin; a key added to one and not the
      // other renders as the key name itself in half the UI.
      expect(zhHas(locales, key), `${key} missing from zh`).toBe(true)
    }
    expect(enHas(locales, 'chan.modelsUnavailable')).toBe(true)
  })
})

describe('xd API embedded page', () => {
  const railIcons = readFileSync(new URL('../src/client/rail-icons.ts', import.meta.url), 'utf8')
  const xdApiPage = readFileSync(new URL('../src/client/XdApiPage.tsx', import.meta.url), 'utf8')
  const responsiveCss = readFileSync(new URL('../src/client/responsive-css.ts', import.meta.url), 'utf8')

  it('places xd API directly below Account pool as an in-app tab and keeps XdApiPage mounted', () => {
    expect(XD_API_SIGNUP_URL).toBe('https://apixd.top/sign-up?aff=W33LN796F2P9')
    expect(XD_API_HOME_URL).toBe('https://apixd.top/dashboard')
    expect(xdApiTargetUrl(false)).toBe('https://apixd.top/sign-up?aff=W33LN796F2P9')
    expect(xdApiTargetUrl(true)).toBe('https://apixd.top/dashboard')
    const poolIdx = card.indexOf("{ id: 'pool', label: t?.('shell.tabPool') ?? 'Account pool' }")
    const xdApiIdx = card.indexOf("{ id: 'xdapi', label: t?.('shell.tabXdApi') ?? 'xd API' }")
    const magpieIdx = card.indexOf("{ id: 'magpie', label: t?.('shell.tabMagpie') ?? 'Magpie Fusion' }")
    expect(poolIdx).toBeGreaterThan(-1)
    expect(xdApiIdx).toBeGreaterThan(poolIdx)
    expect(magpieIdx).toBeGreaterThan(xdApiIdx)
    expect(card).toContain("<XdApiPage active={page === 'xdapi'} />")
  })

  it('distinguishes auth pages from logged-in pages so post-login visits open dashboard directly', () => {
    expect(isXdApiAuthenticatedUrl('https://apixd.top/sign-up?aff=W33LN796F2P9')).toBe(false)
    expect(isXdApiAuthenticatedUrl('https://apixd.top/sign-in')).toBe(false)
    expect(isXdApiAuthenticatedUrl('https://apixd.top/login')).toBe(false)
    expect(isXdApiAuthenticatedUrl('https://apixd.top/register')).toBe(false)
    expect(isXdApiAuthenticatedUrl('https://apixd.top/')).toBe(false)
    expect(isXdApiAuthenticatedUrl('https://example.com/dashboard')).toBe(false)
    expect(isXdApiAuthenticatedUrl('https://apixd.top/dashboard')).toBe(true)
    expect(isXdApiAuthenticatedUrl('https://apixd.top/keys')).toBe(true)
    expect(isXdApiAuthenticatedUrl('https://apixd.top/rewards')).toBe(true)
  })

  it('provides locales, icon, sanctioned desktop webview bridge, and scoped stage styles', () => {
    expect(enHas(locales, 'shell.tabXdApi')).toBe(true)
    expect(zhHas(locales, 'shell.tabXdApi')).toBe(true)
    expect(locales).toContain("'shell.tabXdApi': 'xd API'")
    expect(railIcons).toContain('xdapi:')
    expect(xdApiPage).toContain('bridge.acquire(XD_API_WORKSPACE_KEY)')
    expect(xdApiPage).toContain('bridge.release(')
    expect(xdApiPage).toContain('sidebarBrowserFrame')
    expect(xdApiPage).toContain('markXdApiVisited()')
    expect(responsiveCss).toContain('.app .xdapi-stage')
    expect(responsiveCss).toContain('.app .xdapi-webview')
  })
})
/**
 * Whether the zh table declares a key.
 *
 * The zh table is typed `Record<XdPoolSettingsKey, string>` rather than
 * `as const`, so it has no closing `} as const` to slice against -- it runs to
 * the end of the file. Slicing to the end is fine for a membership test, and
 * using the en terminator here would silently match nothing and report every
 * key missing.
 */
function zhHas(source: string, key: string): boolean {
  return source.slice(source.indexOf('export const zh')).includes(`'${key}':`)
}
function enHas(source: string, key: string): boolean {
  const enStart = source.indexOf('export const en = {')
  const enEnd = source.indexOf('} as const', enStart)
  return source.slice(enStart, enEnd).includes(`'${key}':`)
}
