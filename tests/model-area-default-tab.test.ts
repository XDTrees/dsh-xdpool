/**
 * 模型区默认视角（2026-12-29）。
 *
 * 模型区放开成常驻胶囊之后，Trae 这种 60 个模型的渠道一进来就全铺开，把下面
 * 的自动化与提示整块推到屏幕外；而刚装好、一个都没勾的渠道如果反而默认只看
 * 已选，用户会看到一行「还没有启用任何模型」并且没有东西可点。
 *
 * 两条规则都很小，但错在任何一条都很难自己发现（页面只是「看起来空」），所以
 * 单独钉住：默认值、异步目录到位后的跟随、以及用户显式选择永远优先。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
/* 规则住在无 React 依赖的模块里：`ModelArea` 必须 import `react-dom`（portal），
   而那份依赖由宿主提供，node 下解析不到。 */
import { defaultModelFilter, resolveModelFilter } from '../src/client/model-area-view.ts'

const source = readFileSync(new URL('../src/client/ModelArea.tsx', import.meta.url), 'utf8')

describe('模型区的默认视角', () => {
  it('已有勾选时停在「仅所选」', () => {
    expect(defaultModelFilter(1)).toBe('on')
    expect(defaultModelFilter(12)).toBe('on')
    expect(defaultModelFilter(60)).toBe('on')
  })

  it('一个都没勾时停在「全部」，否则用户没有东西可点', () => {
    expect(defaultModelFilter(0)).toBe('all')
  })

  it('目录异步到位后默认跟着变，用户点过的选择不被覆盖', () => {
    /* 挂载那一刻目录还没回来，`enabledCount` 是 0；胶囊回来后才变成 12。 */
    expect(resolveModelFilter(null, 0)).toBe('all')
    expect(resolveModelFilter(null, 12)).toBe('on')
    /* 用户显式点过「全部」之后，默认值不得把他改回去。 */
    expect(resolveModelFilter('all', 12)).toBe('all')
    /* 「全关」之后留在「仅所选」是用户自己选的，也不纠正。 */
    expect(resolveModelFilter('on', 0)).toBe('on')
  })

  it('组件不再把初始 tab 写死成 all', () => {
    expect(source).not.toContain("useState<'all' | 'on'>('all')")
    expect(source).toContain('resolveModelFilter')
  })

  it('「仅所选」搜不到时给出一键切回「全部」的入口', () => {
    expect(source).toContain('matchedAll')
    expect(source).toContain('在全部中搜索')
  })
})
