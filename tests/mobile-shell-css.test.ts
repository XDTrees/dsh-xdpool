/**
 * 手机端外壳的两处回归：抽屉实底、顶栏模式胶囊的尺寸与文字。
 *
 * 两条都是 dsh-go 手机网页版实测出来的：
 *
 *   1. 点汉堡弹出的侧栏整块透明，正文和导航叠在一起。
 *      抽屉原来只有 `background: var(--bg)` 一条 —— 宿主没把主题变量解析到
 *      这个元素上时，这条声明属于「无效值」被浏览器丢弃，计算背景就是
 *      rgba(0,0,0,0)（把 --bg 置成非法值可以复现）。
 *   2. 「Local / Magpie」切换在窄顶栏里变成一块没有文字、只剩绿点的灰胶囊。
 *      原因是短名规则 `.app .mp-mode-name-short{display:none}` 的权重 (0,2,0)
 *      压过了 @container 里的裸 `.mp-mode-name-short{display:inline}` (0,1,0)，
 *      于是长名被隐藏、短名也被隐藏，两个都不显示。
 *
 * 样式是字符串常量，所以这里读源码；数值与选择器都来自 responsive-css.ts。
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const responsive = readFileSync(new URL('../src/client/responsive-css.ts', import.meta.url), 'utf8')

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

describe('手机抽屉必须有实底', () => {
  it('先用写死的底色垫底，再叠主题色，而不是只写 var(--bg)', () => {
    // 注释里会引用旧写法，判断只看真正的声明
    const body = (ruleBody(responsive, '.app .dsm-xdpool-drawer') ?? '').replace(/\/\*[\s\S]*?\*\//gu, '')
    // 主题色缺失时这条会失效，但 background-color 还在 → 仍然不透明
    expect(body, '抽屉要有不透明兜底底色').toMatch(/background-color:\s*#[0-9a-f]{6}/iu)
    // 主题色优先：正常主题下画的就是 --bg
    expect(body).toMatch(/background-image:\s*linear-gradient\(var\(--bg,/u)
    // 原来那条无兜底的写法不能再出现（它会让整块变透明）
    expect(body).not.toMatch(/background:\s*var\(--bg\)/u)
  })

  it('抽屉压在遮罩之上，两者都高于顶栏', () => {
    const drawer = ruleBody(responsive, '.app .dsm-xdpool-drawer') ?? ''
    const mask = ruleBody(responsive, '.app .dsm-xdpool-drawer-mask') ?? ''
    const drawerZ = Number(/z-index:\s*(\d+)/u.exec(drawer)?.[1])
    const maskZ = Number(/z-index:\s*(\d+)/u.exec(mask)?.[1])
    expect(Number.isFinite(drawerZ)).toBe(true)
    expect(Number.isFinite(maskZ)).toBe(true)
    expect(drawerZ).toBeGreaterThan(maskZ)
    // 顶栏是 40，抽屉必须盖过它
    expect(drawerZ).toBeGreaterThan(40)
  })
})

describe('手机顶栏：模式胶囊不再撑成一块', () => {
  it('顶栏行自己撑满，否则行内控件的 margin-left:auto 没有余量', () => {
    /*
      手机顶栏是 flex-row（.dsm-xdpool-topbar-phone）。行如果不带 flex/width，
      宽度会退成内容宽度（实测 126.9px），actions 的 margin-left:auto 无处可去，
      胶囊就紧贴标题。
    */
    const bodies = [...responsive.matchAll(/\.app\[data-w="phone"\] \.dsm-xdpool-topbar-row\{([^}]*)\}/gu)]
      .map(match => match[1] ?? '')
    const spanning = bodies.some(body => /flex:1 1 auto/u.test(body) && /width:100%/u.test(body))
    expect(spanning, '手机档顶栏行必须 flex:1 1 auto + width:100%').toBe(true)
  })

  it('窄容器里的短名规则带 .app，权重压得过 display:none', () => {
    /*
      不带 .app 时是 (0,1,0)，输给 `.app .mp-mode-name-short{display:none}` (0,2,0)，
      结果长短名同时隐藏 —— 胶囊里只剩一颗绿点。
    */
    expect(responsive).toContain('.app .mp-mode-name-short{display:none}')
    const block = ruleBody(responsive, '@container xdpool-topbar (max-width: 439px)') ?? ''
    expect(block, '@container 里必须隐藏长名').toContain('.app .mp-mode-name-full{display:none}')
    expect(block, '@container 里必须显示短名').toContain('.app .mp-mode-name-short{display:inline}')
    // 裸选择器版本不能再回来
    expect(responsive).not.toMatch(/^\s*\.mp-mode-name-short\{display:inline\}/mu)
  })

  it('手机档按钮收到 20px 高、字号 10.5px，且允许收缩', () => {
    const body = ruleBody(responsive, '.app[data-w="phone"] .dsm-xdpool-topbar .mp-mode-btn') ?? ''
    expect(body).toContain('height:20px')
    expect(body).toContain('font-size:10.5px')
    expect(body).toContain('min-width:0')
    const seg = ruleBody(responsive, '.app[data-w="phone"] .dsm-xdpool-topbar .mp-mode-seg') ?? ''
    expect(seg).toContain('max-width:100%')
    expect(seg).toContain('flex:0 1 auto')
  })
})
