/**
 * 模型区的菜单 / 弹窗必须活在视口里（2026-12-29 实机报错）。
 *
 * 症状是「点 ⋯ 或右键，菜单出现在错的地方，甚至被卡片切掉」。根因有两层：
 * 菜单原来渲染在卡片内部，`position: fixed` 的包含块被最近的 `transform`
 * 祖先改写（宿主设置页外面那层入场动画就是一个）；同时卡片的 `overflow`
 * 与层叠上下文把 `z-index: 60` 关在更低的上下文里。
 *
 * 两件事分开钉：几何（clampMenuPosition 的翻转与钳制）和结构（真的走了
 * body portal，并且 portal 容器仍然带着 .app 的主题）。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
/* 几何规则在无 React 依赖的模块里（`ModelArea` 要 import `react-dom`，node 下解析不到）。 */
import { clampMenuPosition } from '../src/client/model-area-view.ts'

const source = readFileSync(new URL('../src/client/ModelArea.tsx', import.meta.url), 'utf8')
const css = readFileSync(new URL('../src/client/info-center-css.ts', import.meta.url), 'utf8')

const base = { width: 220, height: 300, viewWidth: 1280, viewHeight: 800, pad: 8 }

describe('菜单定位：先翻转，再钳制', () => {
  it('空间够时就用锚点，不做任何偏移', () => {
    expect(clampMenuPosition({ ...base, anchorX: 120, anchorY: 100, aboveY: 100 }))
      .toEqual({ left: 120, top: 100 })
  })

  it('右边放不下就向左翻，右边缘贴锚点', () => {
    /* 1200 + 220 > 1280 - 8，所以 left = 1200 - 220。 */
    expect(clampMenuPosition({ ...base, anchorX: 1200, anchorY: 100, aboveY: 100 }).left).toBe(980)
  })

  it('下面放不下就向上翻，贴触发点上沿', () => {
    /* 700 + 300 > 792，所以 top = aboveY(600) - 300；按钮的 aboveY 是它的顶边。 */
    expect(clampMenuPosition({ ...base, anchorX: 100, anchorY: 700, aboveY: 600 }).top).toBe(300)
  })

  it('390×844 窄屏：右边缘的胶囊也不出视口', () => {
    const placed = clampMenuPosition({
      ...base,
      width: 300,
      height: 420,
      viewWidth: 390,
      viewHeight: 844,
      anchorX: 380,
      anchorY: 780,
      aboveY: 760,
    })
    expect(placed.left).toBeGreaterThanOrEqual(8)
    expect(placed.left + 300).toBeLessThanOrEqual(390 - 8)
    expect(placed.top).toBeGreaterThanOrEqual(8)
    expect(placed.top + 420).toBeLessThanOrEqual(844 - 8)
  })

  it('比视口还高的菜单也收在安全边距里', () => {
    const placed = clampMenuPosition({
      ...base,
      width: 300,
      height: 900,
      viewWidth: 390,
      viewHeight: 700,
      anchorX: 40,
      anchorY: 600,
      aboveY: 560,
    })
    expect(placed.left).toBeGreaterThanOrEqual(8)
    expect(placed.top).toBe(8)
  })
})

describe('菜单与弹窗走 body portal', () => {
  it('用 createPortal 渲染到 document.body', () => {
    expect(source).toContain('createPortal')
    expect(source).toContain('document.body')
    /* portal 容器同时带 .app（主题变量与选择器）和 .ic-portal（透明、不吃点击）。 */
    expect(source).toContain('className="app ic-portal"')
    expect(source).toContain("getAttribute('data-theme')")
    expect(source).toContain("getAttribute('data-w')")
  })

  it('菜单与弹窗是 portal 渲染，不再挂在卡片里', () => {
    expect(source).toContain('portalLayer(')
    expect(source).toContain('ref={menuRef}')
    /* 量过再显形，不能先画在默认位置。 */
    expect(source).toContain("visibility: menuAt === null ? 'hidden' : 'visible'")
  })

  it('portal 层自己不吃点击，也不裁切', () => {
    expect(css).toContain('.app.ic-portal{')
    expect(css).toContain('pointer-events:none')
    expect(css).toContain('.app.ic-portal > *{pointer-events:auto}')
  })

  it('portal 层不许把整页盖住：背景与盒模型必须显式复位', () => {
    const start = css.indexOf('.app.ic-portal{')
    const rule = css.slice(start, css.indexOf('}', start))
    /*
      `.app[data-theme="host"]{background:var(--bg)}` 与本规则权重相同，且在
      HOST_THEME_CSS 里更晚注入：不加 !important 时右键菜单一打开，整页就被
      --bg（亮色宿主里是纯白）盖住，只剩浮在上面的一小块菜单。
    */
    expect(rule).toContain('background:transparent !important')
    expect(rule).toContain('padding:0')
    expect(rule).toContain('border:0')
    expect(rule).toContain('box-shadow:none')
    expect(rule).toContain('min-height:0')
    expect(rule).toContain('overflow:visible')
  })

  it('单选项的勾位固定，不与文字分居两端', () => {
    const item = css.slice(
      css.indexOf('.app .ic-model-menu-item{'),
      css.indexOf('.app .ic-model-menu-item:hover'),
    )
    expect(item).toContain('justify-content:flex-start')
    expect(item).not.toContain('space-between')
    /* 勾位（空 / ✓）固定 10px，选中与未选中的文字左沿一致。 */
    expect(css).toContain('.app .ic-model-menu-item[role="menuitemradio"]::before{')
    expect(css).toContain('content:"";flex:0 0 10px')
  })

  it('窄屏规则不再用 !important 顶掉内联位置', () => {
    expect(css).not.toContain('left:8px !important')
  })
})

describe('模型菜单精简（对齐胶囊本身）', () => {
  /** 只看菜单那一段 JSX：弹窗里的三态选项仍然存在，不能拿全文当证据。 */
  const menu = source.slice(
    source.indexOf('className="ic-model-menu"'),
    /* 模块头注释里也提过「模型设置...」，取最后一处（菜单里的那个按钮）。 */
    source.lastIndexOf('模型设置...'),
  )

  it('没有标题区，第一项就是「测试此模型」', () => {
    expect(menu).not.toBe('')
    expect(menu).not.toContain('ic-model-menu-head')
    expect(menu).not.toContain('ic-model-menu-title')
    expect(menu).not.toContain('ic-model-menu-sub')
    // 第一项动作是探活，两个「复制」排在它后面。
    expect(menu.indexOf('runProbe(menuModel.id)')).toBeLessThan(menu.indexOf('copyText('))
    expect(menu.indexOf('测试此模型')).toBeGreaterThan(0)
  })

  it('图片输入是一行开关，不再是三选一', () => {
    expect(menu).toContain("menuVisual ? '关闭图片输入' : '开启图片输入'")
    expect(menu).not.toContain('手动开启')
    expect(menu).not.toContain('手动关闭')
    expect(menu).not.toContain('跟随渠道默认')
    // 只有一行：不再有「图片输入」分组标题。
    expect(menu).not.toContain('>图片输入<')
  })

  it('上游没公布窗口时整块（标题 + 提示）都不出现', () => {
    expect(menu).not.toContain('上游没有公布这个模型的窗口')
    expect(menu).toContain('!menuView.capped ? null')
  })

  it('胶囊徽标只有「图像 / 纯文本」两种写法', () => {
    expect(source).not.toContain('图像·开')
    expect(source).toContain("visual ? '图像' : '纯文本'")
    expect(source).toContain('data-vision={visual ?')
    /* 已经被隐藏的旧默认标签不再出现在徽标里。 */
    expect(source).not.toContain(': props.visionUnknown === true ?')
    /* 三态只留在「模型设置...」弹窗里。 */
    expect(source).toContain("['default', '跟随默认']")
  })
})
