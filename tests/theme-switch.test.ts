/**
 * 亮 / 暗切换的回归测试（护眼绿）。
 *
 * 这一套守的是 3.0.0 用户报的那条：「插件只有暗色，没有亮色模式」。
 *
 * 事情经过值得写下来，因为它不是「忘了做」而是「做了相反的决定」：2.x 的
 * `tokens.ts` 顶部明确写着「THERE IS NO THEME SWITCH, ON PURPOSE」——理由是
 * 宿主已经有主题开关，插件再放一个就有两处可看。等 3.0.0 把设计稿整套接进来
 * 之后，插件开始在 `.app` 上自带一整套暗色变量，不再问宿主要颜色，那条理由
 * 就失效了：一个自己决定颜色的界面，不给自己切换等于没有亮色。
 *
 * 断言分四层，缺一层都修不好这件事：
 *   1. **变量层**：护眼绿那一档必须真的存在，且关键变量全部被换掉
 *      （只换 --bg 不换 --text，就是一屏白底白字）。
 *   2. **作用域层**：挂在 `.app[data-theme]` 上，不是 `:root` —— 插件跑在宿主
 *      对话框里，往 html 上写主题会改到宿主。
 *   3. **一致性**：插件里的 `theme-css.ts` 与设计稿 `theme-light.css` 是同一套值，
 *      否则改一处漏一处，预览与实装会慢慢分家。
 *   4. **接线层**：开关把 `data-theme` 写到 `.app` 上，手机档也够得着。
 */

import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { hostSchemeForLuminance, hostTheme, initialTheme, otherTheme, storedTheme } from '../src/client/theme.ts'

const themeModule = readFileSync(new URL('../src/client/theme-css.ts', import.meta.url), 'utf8')
/**
 * 设计稿里的同一份亮色（静态预览用）。
 *
 * 它在**仓库外**（`xdpool-design/` 是作者本机的设计稿目录，不进 git），所以 CI 上
 * 不存在。存在就比对、不存在就跳过 —— 这样「本机守住漂移」和「CI 能跑」同时成立，
 * 而不是让 CI 因为一个不该进仓库的目录红掉。
 */
const designUrl = new URL('../../xdpool-design/theme-light.css', import.meta.url)
const hasDesign = existsSync(designUrl)
const designTokens = hasDesign ? readFileSync(designUrl, 'utf8') : ''
const styleInstaller = readFileSync(new URL('../src/client/design-style.ts', import.meta.url), 'utf8')
const shell = readFileSync(new URL('../src/client/shell.tsx', import.meta.url), 'utf8')
const settings = readFileSync(new URL('../src/client/BackupPanel.tsx', import.meta.url), 'utf8')
const poolCard = readFileSync(new URL('../src/client/PoolCard.tsx', import.meta.url), 'utf8')
const responsive = readFileSync(new URL('../src/client/responsive-css.ts', import.meta.url), 'utf8')
const locales = readFileSync(new URL('../src/client/locales.ts', import.meta.url), 'utf8')

/** 取 `selector { ... }` 的规则体，找不到返回 undefined。 */
/**
 * 取 `selector { ... }` 的规则体（按花括号配平）。
 *
 * 不能用 `indexOf(selector)`：文件头注释里也写着这个选择器（解释「为什么是 .app
 * 而不是 :root」），而 CSS 里还有 `.app[data-theme="light"] .sw::after { … }` 这类
 * 派生规则。所以认的是「选择器 + 紧跟着的左花括号」，再看花括号配对取整块。
 */
function ruleBody(css: string, selector: string): string | undefined {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const match = new RegExp(`${escaped}\\s*\\{`, 'u').exec(css)
  if (match === null) return undefined
  const open = match.index + match[0].length - 1
  let depth = 0
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1
    else if (css[i] === '}') {
      depth -= 1
      if (depth === 0) return css.slice(open + 1, i)
    }
  }
  return undefined
}

/** One declaration's value, or undefined. */
function valueOf(body: string, name: string): string | undefined {
  return new RegExp(`${name}:\\s*([^;]+);`, 'u').exec(body)?.[1]?.trim()
}

const REQUIRED = [
  '--bg', '--surface', '--surface-2', '--surface-3',
  '--text', '--muted', '--faint',
  '--line', '--line-2', '--line-3',
  '--accent', '--accent-strong', '--accent-dim', '--accent-line', '--accent-ink',
  '--ok', '--warn', '--danger', '--info',
  '--sh-sm', '--sh-md', '--sh-lg',
] as const

describe('护眼绿这一档真的存在', () => {
  it('插件侧有 .app[data-theme="light"]', () => {
    expect(ruleBody(themeModule, '.app[data-theme="light"]')).toBeDefined()
  })

  it('设计稿侧也有（静态页要能预览同一种亮色）', () => {
    // 仓库里没有设计稿目录时跳过这一条（见文件头的说明）。
    if (!hasDesign) return
    expect(ruleBody(designTokens, '.app[data-theme="light"]')).toBeDefined()
  })

  it('关键变量全部被换掉，不留任何一个还是暗色的值', () => {
    const body = ruleBody(themeModule, '.app[data-theme="light"]') ?? ''
    for (const name of REQUIRED) {
      expect(body, `${name} 必须在亮色档里重新声明`).toContain(`${name}:`)
    }
  })

  it('亮色不挂在 :root 上，也不跟 prefers-color-scheme 走', () => {
    // 挂 :root 会改到宿主；跟系统走会在暗色宿主里冒出一块亮面板。
    expect(themeModule).not.toContain(':root[data-theme')
    expect(themeModule).not.toMatch(/^\s*@media\s*\(prefers-color-scheme/mu)
  })

  it('分隔线翻成深色半透明，而不是继续用白色', () => {
    const body = ruleBody(themeModule, '.app[data-theme="light"]') ?? ''
    expect(valueOf(body, '--line')).not.toContain('100% 0 0')
    expect(valueOf(body, '--line')).toMatch(/rgba\(/u)
  })

  it('主色在亮色下是深的，所以主色上的字反过来是白的', () => {
    const body = ruleBody(themeModule, '.app[data-theme="light"]') ?? ''
    expect(valueOf(body, '--accent')).toBe('#416D08')
    expect(valueOf(body, '--accent-ink')).toBe('#FFFFFF')
  })

  it('渠道色在白底上也要压暗（22 家一个不漏）', () => {
    const body = ruleBody(themeModule, '.app[data-theme="light"]') ?? ''
    const channels = body.match(/--c-[a-z-]+:/gu) ?? []
    expect(channels.length).toBeGreaterThanOrEqual(22)
    // 亮度统一 52%：原值（68–78%）搬到白底会发白、读数困难。
    for (const line of body.split('\n').filter(text => text.includes('--c-'))) {
      expect(line).toContain('oklch(52%')
    }
  })
})

describe('插件与设计稿是同一套值', () => {
  it('两边的前 20 个变量逐字相同', () => {
    // 改一处漏一处会让静态预览和实装慢慢分家，而这种分家没人会去核对。
    // 设计稿目录不在仓库里（CI 上没有），那就没有「两边」可言 —— 跳过。
    if (!hasDesign) return
    const plugin = ruleBody(themeModule, '.app[data-theme="light"]') ?? ''
    const design = ruleBody(designTokens, '.app[data-theme="light"]') ?? ''
    for (const name of REQUIRED.slice(0, 20)) {
      expect(valueOf(plugin, name), `${name} 两边不一致`).toBe(valueOf(design, name))
    }
  })
})

describe('样式表把它接进去了', () => {
  it('FULL_CSS 末尾追加护眼绿', () => {
    expect(styleInstaller).toContain('LIGHT_THEME_CSS')
    // 排在最后：将来任何一份样式表也写了同名变量时，仍然是亮色档说话。
    // 3.4.1 之后末尾还多了 ACCENT_FG_CSS（主按钮文字色）与 SWITCH_CSS（开关
    // 两态），所以认「在 LIGHT_THEME_CSS 之后」而不是「紧跟反引号」。
    expect(styleInstaller.indexOf('${LIGHT_THEME_CSS}')).toBeGreaterThan(styleInstaller.indexOf('${INFO_CENTER_CSS}'))
    expect(styleInstaller).toContain('${SWITCH_CSS}`')
    expect(styleInstaller.indexOf('${ACCENT_FG_CSS}')).toBeGreaterThan(styleInstaller.indexOf('${LIGHT_THEME_CSS}'))
    expect(styleInstaller.indexOf('${SWITCH_CSS}')).toBeGreaterThan(styleInstaller.indexOf('${ACCENT_FG_CSS}'))
  })

  it('跟随宿主也接进去了，且排在护眼绿之前（主题层最后说话）', () => {
    expect(styleInstaller).toContain('HOST_THEME_CSS')
    expect(styleInstaller.indexOf('${HOST_THEME_CSS}')).toBeLessThan(styleInstaller.indexOf('${LIGHT_THEME_CSS}'))
    expect(styleInstaller.indexOf('${ACCENT_FG_CSS}')).toBeGreaterThan(styleInstaller.indexOf('${LIGHT_THEME_CSS}'))
  })
})

describe('跟随宿主（host）', () => {
  const hostBody = () => ruleBody(themeModule, '.app[data-theme="host"]') ?? ''
  const HOST_VARS = [
    '--bg', '--surface', '--surface-2', '--surface-3',
    '--text', '--muted', '--faint',
    '--line', '--line-2', '--line-3', '--line-strong',
    '--accent', '--accent-ink', '--accent-soft',
    '--ok', '--warn', '--danger',
  ] as const

  it('插件侧有 .app[data-theme="host"]', () => {
    expect(ruleBody(themeModule, '.app[data-theme="host"]')).toBeDefined()
  })

  it('关键变量全部映射到宿主主题变量，且带 fallback', () => {
    const body = hostBody()
    for (const name of HOST_VARS) expect(body, `${name} 必须在 host 档里声明`).toContain(`${name}:`)
    // 背景/文字/主色必须真正读宿主的 --dsw-alias-*，不是写死一套暗色
    for (const hostVar of [
      '--dsw-alias-bg-base',
      '--dsw-alias-bg-layer-1',
      '--dsw-alias-bg-layer-2',
      '--dsw-alias-border-l1',
      '--dsw-alias-border-l2',
      '--dsw-alias-label-primary',
      '--dsw-alias-label-secondary',
      '--dsw-alias-brand-primary',
    ]) {
      expect(body, `${hostVar} 未被桥接`).toContain(`var(${hostVar},`)
    }
  })

  it('不挂 :root，也不跟 prefers-color-scheme 走', () => {
    expect(themeModule).not.toContain(':root[data-theme')
    expect(themeModule).not.toMatch(/^\s*@media\s*\(prefers-color-scheme/mu)
  })

  it('主色上的字优先读宿主的前景色 token，缺了才回落到白', () => {
    /*
      这条以前断言「固定 #ffffff」。宿主暗色主题的 --dsw-alias-brand-primary
      是近白，用户再把强调色设成白色时就是白底白字 —— 所以前景色必须跟着
      宿主的 label-primary-foreground 走（浅色宿主白、暗色宿主近黑）。
    */
    expect(valueOf(hostBody(), '--accent-fg')).toBe('var(--dsw-alias-label-primary-foreground, #ffffff)')
    expect(valueOf(hostBody(), '--accent-ink')).toBe('var(--accent-fg)')
  })

  it('状态色走宿主的 state 变量，和品牌色解耦', () => {
    const body = hostBody()
    expect(valueOf(body, '--ok')).toContain('--dsw-alias-state-success-primary')
    expect(valueOf(body, '--warn')).toContain('--dsw-alias-state-warn-primary')
    expect(valueOf(body, '--danger')).toContain('--dsw-alias-state-error-primary')
  })

  it('host 亮色微调按实测背景亮度写入 data-host-scheme，非 host 清理', () => {
    expect(themeModule).toContain('.app[data-theme="host"][data-host-scheme="light"] .mhead')
    expect(themeModule).toContain('.app[data-theme="host"][data-host-scheme="light"] .acct')
    const themeTs = readFileSync(new URL('../src/client/theme.ts', import.meta.url), 'utf8')
    expect(themeTs).toContain("element.setAttribute('data-host-scheme', scheme)")
    expect(themeTs).toContain("element.removeAttribute('data-host-scheme')")
    expect(hostSchemeForLuminance(0.02)).toBe('dark')
    expect(hostSchemeForLuminance(0.85)).toBe('light')
  })
})

describe('开关接到 .app 上', () => {
  it('PoolShell 把主题写到 .app 的 data-theme', () => {
    expect(shell).toContain('data-theme={theme}')
  })

  it('主题三选一收进设置页，外壳不再有切换按钮', () => {
    expect(shell).not.toContain('rail-theme')
    expect(shell).not.toContain('xdpool-theme-toggle')
    expect(settings).toContain('ic-theme-pick')
    expect(settings).toContain("'shell.themeHost'")
    expect(settings).toContain("'shell.themeDark'")
    expect(settings).toContain("'shell.themeLight'")
    expect(poolCard).toContain('theme={theme}')
    expect(locales).toContain("'shell.themeLight': '护眼绿'")
  })

  it('手机顶栏只剩菜单、标题和模式胶囊', () => {
    expect(shell).not.toContain('xdpool-theme-toggle')
    expect(responsive).not.toContain('.app[data-w="phone"] .rail{position:absolute')
  })
})

describe('没有 window 时也要能算出一个主题', () => {
  it('node 环境下退回暗色，不抛', () => {
    expect(initialTheme()).toBe('dark')
  })

  it('读不到宿主主题时返回 undefined，而不是猜一个', () => {
    expect(hostTheme()).toBeUndefined()
    expect(storedTheme()).toBeUndefined()
  })

  it('三档循环：host → dark → light → host，不会卡住', () => {
    expect(otherTheme('host')).toBe('dark')
    expect(otherTheme('dark')).toBe('light')
    expect(otherTheme('light')).toBe('host')
  })
})
