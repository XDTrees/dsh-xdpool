/**
 * #334：窄布局下渠道条把最右的渠道和「+ 添加渠道」裁掉了。
 *
 * 原因是 mid / narrow 把 `.list` 设成 `overflow: hidden`，`.list-scroll` 又变成
 * 一条藏了滚动条的横滑条：绑定 4 家以上渠道后，靠右的「腾讯 Marvis」与
 * 「+ 添加渠道 (N)」既看不见、也点不到。手机档同款结构，一并换行。
 *
 * 统计栏 `.list-head .ls` 在窄档里竖排，高度被压紧后下半截会被渠道条盖住，
 * 所以中窄档改成横排。
 *
 * 另外，详情页的「添加账号」以前只在「⋯ 操作」菜单里；这里要求账号分区标题栏
 * 常驻一个同动作入口。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (path: string): string =>
  readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n')

const css = read('src/client/responsive-css.ts')
const section = read('src/client/ChannelPoolSection.tsx')

/** 取出一个选择器规则块（选择器必须整行匹配，避免命中同前缀的规则）。 */
function ruleBlock(source: string, selectorLine: string): string {
  const at = source.indexOf(selectorLine)
  if (at < 0) throw new Error(`missing rule: ${selectorLine}`)
  const open = source.indexOf('{', at)
  const close = source.indexOf('\n}', open)
  return source.slice(open + 1, close)
}

describe('窄布局不再裁切渠道条', () => {
  for (const [label, selector] of [
    ['中/窄列表', '.app[data-w="mid"] .list,.app[data-w="narrow"] .list{'],
    ['手机列表', '.app[data-w="phone"] .list{'],
  ] as const) {
    it(`${label} 不再 overflow:hidden，高度随内容`, () => {
      const block = ruleBlock(css, selector)
      expect(block).toContain('overflow:visible')
      expect(block).toContain('height:auto')
      expect(block).not.toContain('overflow:hidden')
    })
  }

  for (const [label, selector] of [
    ['中/窄渠道条', '.app[data-w="mid"] .list-scroll,.app[data-w="narrow"] .list-scroll{'],
    ['手机渠道条', '.app[data-w="phone"] .list-scroll{'],
  ] as const) {
    it(`${label} 换行而不是横向滚动`, () => {
      const block = ruleBlock(css, selector)
      expect(block).toContain('flex-wrap:wrap')
      expect(block).toContain('overflow:visible')
      expect(block).not.toContain('overflow-x:auto')
      expect(block).not.toContain('scrollbar-width:none')
    })
  }

  it('兜底规则也不会把渠道条变回横向滚动', () => {
    const block = ruleBlock(
      css,
      '.app[data-w="mid"] .list-scroll,.app[data-w="narrow"] .list-scroll,.app[data-w="phone"] .list-scroll{',
    )
    expect(block).toContain('flex-wrap:wrap')
    expect(block).toContain('overflow:visible')
    expect(block).not.toContain('scrollbar-width')
  })
})

describe('窄布局统计栏不再重叠', () => {
  it('.ls 在中窄档横排并留 4px 间距', () => {
    const block = ruleBlock(css, '.app[data-w="mid"] .ls,.app[data-w="narrow"] .ls{')
    expect(block).toContain('flex-direction:row')
    expect(block).toContain('align-items:baseline')
    expect(block).toContain('gap:4px')
    expect(block).not.toContain('flex-direction:column')
  })
})

describe('详情页常驻添加账号入口', () => {
  it('账号分区标题栏有一个与菜单同动作的按钮', () => {
    /* 两处（Marvis / 普通渠道路径），都复用 setLoginChannelId —— 与「⋯ 操作」里那条同一流程。 */
    const entries = section.match(/aria-label=\{t\?\.\('chan\.login'\) \?\? '添加账号'\}/g) ?? []
    expect(entries).toHaveLength(2)
    expect(section).toContain('className="sec-actions"')
    expect(section).toContain('onClick={() => { setLoginChannelId(channel.id) }}')
  })
})
