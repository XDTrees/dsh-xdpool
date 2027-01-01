/**
 * 主按钮文字的对比度守卫。
 *
 * 用户报的现象：跟随宿主、宿主是暗色、强调色被设成白色（或高亮浅色）时，
 * 设置页的「生成备份文件」「立即更新到 vX」、账号池的主按钮全是白底白字，
 * 完全读不出来。
 *
 * 两层原因：
 *   1. 插件把主色块上的字写死成白（`--accent-ink: #ffffff`），而宿主
 *      `--dsw-alias-brand-primary` 在暗色主题下本来就是近白；
 *   2. 没有「主色亮不亮」的判断，白色强调色永远不会翻成深色字。
 *
 * 所以这一套钉三件事：token 的映射（宿主前景色优先）、亮度兜底（> 0.6
 * 压深）、以及三种主题下真实的对比度够不够。
 */

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { BRIGHT_ACCENT_LUMINANCE, dangerInkForLuminance, relativeLuminance } from '../src/client/theme.ts'
import { ACCENT_FG_CSS, HOST_THEME_CSS, LIGHT_THEME_CSS, SWITCH_CSS } from '../src/client/theme-css.ts'
import { INFO_CENTER_CSS } from '../src/client/info-center-css.ts'

const themeSource = readFileSync(new URL('../src/client/theme.ts', import.meta.url), 'utf8')

/** 取 `selector { ... }` 的规则体（按花括号配平）。 */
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

/** WCAG 对比度：(亮 + .05) / (暗 + .05)。 */
function contrast(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  const first = relativeLuminance(a[0], a[1], a[2])
  const second = relativeLuminance(b[0], b[1], b[2])
  const lighter = Math.max(first, second)
  const darker = Math.min(first, second)
  return (lighter + 0.05) / (darker + 0.05)
}

/** oklch() → sRGB。只在测试里用，校验暗色主题那两个设计值。 */
function oklchToRgb(lightness: number, chroma: number, hueDegrees: number): readonly [number, number, number] {
  const hue = (hueDegrees * Math.PI) / 180
  const a = chroma * Math.cos(hue)
  const b = chroma * Math.sin(hue)
  const lRoot = lightness + 0.3963377774 * a + 0.2158037573 * b
  const mRoot = lightness - 0.1055613458 * a - 0.0638541728 * b
  const sRoot = lightness - 0.0894841775 * a - 1.2914855480 * b
  const l = lRoot ** 3
  const m = mRoot ** 3
  const s = sRoot ** 3
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ] as const
  const gamma = (value: number): number => {
    const clamped = Math.min(1, Math.max(0, value))
    return clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055
  }
  return linear.map(channel => Math.round(gamma(channel) * 255)) as unknown as readonly [number, number, number]
}

/** 从 oklch(...) 声明里取 L / C / h。 */
function readOklch(value: string): readonly [number, number, number] | undefined {
  const match = /oklch\(\s*([\d.]+)%\s+([\d.]+)\s+([\d.]+)\s*\)/u.exec(value)
  if (match === null) return undefined
  return [Number(match[1]) / 100, Number(match[2]), Number(match[3])]
}

const WHITE = [255, 255, 255] as const
const DEEP_INK = [17, 17, 17] as const

describe('亮度阈值', () => {
  it('白是 1、黑是 0，护眼绿的主色在阈值以下', () => {
    expect(relativeLuminance(255, 255, 255)).toBeCloseTo(1, 5)
    expect(relativeLuminance(0, 0, 0)).toBe(0)
    // #416D08
    expect(relativeLuminance(65, 109, 8)).toBeLessThan(BRIGHT_ACCENT_LUMINANCE)
    expect(BRIGHT_ACCENT_LUMINANCE).toBeGreaterThan(0.5)
    expect(BRIGHT_ACCENT_LUMINANCE).toBeLessThan(1)
  })

  it('阈值把「宿主强调色是白/高亮」和「自己的深绿主色」分开', () => {
    // 白、近白（#fafafa）、浅黄都该判成「要深色字」
    for (const color of [WHITE, [250, 250, 250], [250, 204, 21]] as const) {
      expect(relativeLuminance(color[0], color[1], color[2])).toBeGreaterThan(BRIGHT_ACCENT_LUMINANCE)
    }
  })
})

describe('--accent-fg 映射到宿主的前景色 token', () => {
  it('宿主档优先读 label-primary-foreground，缺了才回落到白', () => {
    const body = ruleBody(HOST_THEME_CSS, '.app[data-theme="host"]') ?? ''
    expect(valueOf(body, '--accent-fg')).toBe('var(--dsw-alias-label-primary-foreground, #ffffff)')
    // 设计稿里的旧名字跟着走，选中的渠道胶囊、步骤圆点才不会漏
    expect(valueOf(body, '--accent-ink')).toBe('var(--accent-fg)')
  })

  it('暗色档沿用设计稿的深墨，护眼绿档是白', () => {
    expect(ruleBody(HOST_THEME_CSS, '.app') ?? '').toContain('--accent-fg: var(--accent-ink)')
    const light = ruleBody(LIGHT_THEME_CSS, '.app[data-theme="light"]') ?? ''
    expect(valueOf(light, '--accent-fg')).toBe('#FFFFFF')
  })

  it('主按钮自己读 --accent-fg，不是继续读死值', () => {
    for (const selector of ['.app .btn-primary', '.app .tiny-primary', '.app .step-n[data-done="true"]']) {
      expect(ACCENT_FG_CSS, `${selector} 必须用 --accent-fg`).toContain(`${selector}`)
    }
    expect(ACCENT_FG_CSS).toContain('color: var(--accent-fg);')
    // hover 也要跟上，否则按下/悬停时又回到白字
    expect(ACCENT_FG_CSS).toContain('.app .tiny-primary:hover { color: var(--accent-fg); }')
  })
})

describe('浅色强调色兜底成深色字', () => {
  it('data-accent-bright 同时改 --accent-ink 与 --accent-fg', () => {
    const body = ruleBody(ACCENT_FG_CSS, '.app[data-accent-bright="true"]') ?? ''
    expect(valueOf(body, '--accent-fg')).toBe('#111111')
    expect(valueOf(body, '--accent-ink')).toBe('#111111')
  })

  it('白底配 #111111 远超 AA', () => {
    expect(contrast(WHITE, DEEP_INK)).toBeGreaterThan(4.5)
    expect(contrast(WHITE, DEEP_INK)).toBeGreaterThan(15)
  })

  it('标记写的是 value="true"，不是只有一个空属性', () => {
    /*
      这里踩过一次：toggleAttribute(name, true) 只留下一个空字符串，
      选择器 [data-accent-bright="true"] 匹配不上，规则等于没写。
    */
    expect(themeSource).toContain("setAttribute('data-accent-bright', 'true')")
    // 注释里可以提到这个错误写法，真正的调用不许再出现。
    expect(themeSource).not.toMatch(/\.toggleAttribute\(/u)
  })
})

describe('三种主题下的主按钮文字对比度', () => {
  it('暗色：浅绿主色配设计稿的深墨', () => {
    // 设计稿的 --accent / --accent-ink（design-css.ts 的 .app）
    const accent = readOklch('oklch(74% 0.085 165)')
    const ink = readOklch('oklch(14% 0.018 165)')
    expect(accent).toBeDefined()
    expect(ink).toBeDefined()
    const ratio = contrast(oklchToRgb(...(accent as [number, number, number])), oklchToRgb(...(ink as [number, number, number])))
    expect(ratio, `暗色主按钮对比 ${ratio.toFixed(2)}:1`).toBeGreaterThan(4.5)
  })

  it('护眼绿：#416D08 配白字', () => {
    expect(contrast([65, 109, 8], WHITE)).toBeGreaterThan(4.5)
  })

  it('跟随宿主暗色 + 白色强调色：兜底后不再是白底白字', () => {
    // 修复前：--accent 白 + --accent-ink #fff ⇒ 1:1
    expect(contrast(WHITE, WHITE)).toBe(1)
    // 修复后：亮度 > 0.6 ⇒ 深色字
    expect(relativeLuminance(255, 255, 255)).toBeGreaterThan(BRIGHT_ACCENT_LUMINANCE)
    expect(contrast(WHITE, DEEP_INK)).toBeGreaterThan(4.5)
  })
})

describe('删除上膛态对比度（--danger-fill / --danger-ink）', () => {
  it('暗色档填充压暗后白字 ≥ 4.5:1，原 --danger 不改写', () => {
    const rootBody = ruleBody(HOST_THEME_CSS, '.app') ?? ''
    const fill = valueOf(rootBody, '--danger-fill')
    expect(fill).toBe('oklch(56% 0.110 25)')
    expect(valueOf(rootBody, '--danger-ink')).toBe('#ffffff')
    expect(valueOf(rootBody, '--danger')).toBeUndefined()
    const fillRgb = oklchToRgb(...(readOklch(fill ?? '') as [number, number, number]))
    expect(contrast(fillRgb, WHITE)).toBeGreaterThanOrEqual(4.5)
  })

  it('护眼绿沿用 #B23A26，白字约 5.96:1', () => {
    const light = ruleBody(LIGHT_THEME_CSS, '.app[data-theme="light"]') ?? ''
    expect(valueOf(light, '--danger')).toBe('#B23A26')
    expect(valueOf(light, '--danger-fill')).toBe('var(--danger)')
    expect(valueOf(light, '--danger-ink')).toBe('#FFFFFF')
    expect(contrast([178, 58, 38], WHITE)).toBeGreaterThanOrEqual(4.5)
  })

  it('host 优先宿主 error 前景 token，缺 token 时黑白字在任意亮度下都 ≥ 4.5:1', () => {
    const host = ruleBody(HOST_THEME_CSS, '.app[data-theme="host"]') ?? ''
    expect(valueOf(host, '--danger')).toContain('--dsw-alias-state-error-primary')
    expect(valueOf(host, '--danger-fill')).toBe('var(--danger)')
    expect(valueOf(host, '--danger-ink')).toBe('var(--dsw-alias-state-error-primary-foreground, #ffffff)')
    for (let step = 0; step <= 20; step += 1) {
      const luminance = step / 20
      const ink = dangerInkForLuminance(luminance)
      const inkLum = ink === '#ffffff' ? 1 : 0
      const ratio = (Math.max(luminance, inkLum) + 0.05) / (Math.min(luminance, inkLum) + 0.05)
      expect(ratio).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('两处上膛态与 hover 都统一使用 fill / ink 变量', () => {
    expect(INFO_CENTER_CSS).toContain('background:var(--danger-fill);')
    expect(INFO_CENTER_CSS).toContain('color:var(--danger-ink);')
    expect(INFO_CENTER_CSS).toContain('background:var(--danger-fill);color:var(--danger-ink);')
    expect(ruleBody(INFO_CENTER_CSS, '.app .ic-delete-btn[data-armed="true"]:hover')).toContain('background:var(--danger-fill);')
    expect(ruleBody(INFO_CENTER_CSS, '.app .ic-acct-menu-danger[data-armed="true"]:hover')).toContain('background:var(--danger-fill);')
  })
})

describe('手机档渠道详情头部不再被 flex-basis 撑高', () => {
  it('标题组收回内容高度，头部从顶部开始排', () => {
    expect(INFO_CENTER_CSS).toContain('.app[data-w="phone"] .mhead-title{flex:0 0 auto;width:100%}')
    expect(INFO_CENTER_CSS).toContain('.app[data-w="phone"] .mhead{justify-content:flex-start}')
    expect(INFO_CENTER_CSS).toContain('.app[data-w="phone"] .mhead-actions{margin-left:0}')
  })

  it('桌面档仍然保留「标题至少 260px 宽」的换行策略', () => {
    expect(INFO_CENTER_CSS).toMatch(/\.app \.mhead-title\{\s*flex:1 1 260px;min-width:0;row-gap:4px;\s*\}/u)
  })
})

/**
 * 开关（`.sw`）两态。
 *
 * 用户的第二条反馈：跟随宿主（暗色）时开启态的轨道和滑块糊在一起，
 * 看不出「已启用」。原因是轨道用 --accent（宿主暗色下是近白），滑块又写死
 * 成 oklch(98% 0 0)（也近白）；`label.sw` 变体更糟：轨道永远是关态灰，
 * 只有滑块位移。设计稿是生成文件，所以覆盖规则放在 SWITCH_CSS 里。
 */
describe('开关：开启态一眼可辨', () => {
  it('开启态：主色轨道 + accent-fg 滑块，按钮与 label 两种写法都覆盖', () => {
    expect(SWITCH_CSS).toContain('.sw[aria-checked="true"]::before')
    expect(SWITCH_CSS).toContain('.sw:has(input:checked)::before')
    expect(SWITCH_CSS).toContain('.sw[aria-checked="true"]::after')
    expect(SWITCH_CSS).toContain('label.sw:has(input:checked)::after')
    expect(SWITCH_CSS).toContain('background: var(--accent);')
    expect(SWITCH_CSS).toContain('background: var(--accent-fg);')
    // 滑块位移统一 12px：26px 轨道扣掉 1px 内描边后内腔 8px–32px（24px 宽），
    // 12px 滑块从 left:8px 起 translateX(12px) 落到 20px–32px，正好贴内腔右缘；
    // 关态 8px–20px 贴左缘 —— 两态沿内腔左右对称。14px 会顶到 22px–34px 溢出右缘。
    expect(SWITCH_CSS).toContain('transform: translateX(12px);')
    expect(SWITCH_CSS).not.toContain('translateX(16px)')
    expect(SWITCH_CSS).not.toContain('translateX(14px)')
    // 旧的「白滑块」不能再回来
    expect(SWITCH_CSS).not.toContain('oklch(98% 0 0)')
  })

  it('关闭态：中性轨道 + 更亮的滑块，和开启态不只差一个位移', () => {
    expect(SWITCH_CSS).toContain('.sw::before')
    expect(SWITCH_CSS).toContain('box-shadow: inset 0 0 0 1px var(--line-2);')
    expect(SWITCH_CSS).toContain('.sw::after')
    expect(SWITCH_CSS).toContain('background: var(--muted);')
  })

  it('三种主题下，滑块对轨道的对比度都够（WCAG 非文本 3:1）', () => {
    // 跟随宿主·暗色（近白轨道 + 深色滑块，实测 #fafafa / #111111）
    expect(contrast([250, 250, 250], DEEP_INK)).toBeGreaterThan(3)
    // 跟随宿主·亮色（近黑轨道 + 白滑块）
    expect(contrast([15, 17, 21], WHITE)).toBeGreaterThan(3)
    // 插件暗色：浅绿轨道 + 深墨滑块
    const darkAccent = readOklch('oklch(74% 0.085 165)')
    const darkInk = readOklch('oklch(14% 0.018 165)')
    const darkRatio = contrast(
      oklchToRgb(...(darkAccent as [number, number, number])),
      oklchToRgb(...(darkInk as [number, number, number])),
    )
    expect(darkRatio, `暗色开关 ${darkRatio.toFixed(2)}:1`).toBeGreaterThan(3)
    // 插件护眼绿：深绿轨道 + 白滑块
    expect(contrast([65, 109, 8], WHITE)).toBeGreaterThan(3)
  })
})
