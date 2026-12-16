/**
 * R3c（F05）：宿主装配里由本插件自己创建的目录订阅必须把解除函数交给 effect。
 *
 * 范围说明：13 个模型适配器都经 `ctx.llm.registerAdapter` 注册，宿主侧是否自行
 * 登记 effect 尚无残留证据，按路线图“无残留证据时只留测试，不添加重复清理”，
 * 这里不对适配器释放做任何断言或改动。只固定四个目录订阅（聚合、免费、国内、
 * 国际网关）都通过 `ctx.effect` 持有解除函数。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')

describe('目录订阅的解除函数由 effect 持有（R3c / F05）', () => {
  it.each(['aggregateCatalog', 'freeCatalog'])('%s 的订阅通过 ctx.effect 登记', name => {
    const wrapped = source.includes(`ctx.effect(() => ${name}.onChange(`)
    const discarded = new RegExp(`void ${name}\\.onChange\\(`).test(source)
    expect(wrapped, `${name}.onChange 应包裹在 ctx.effect 中`).toBe(true)
    expect(discarded, `${name}.onChange 的解除函数不应被 void 丢弃`).toBe(false)
  })

  it('两个网关目录的订阅保持原有的 effect 写法', () => {
    expect(source).toContain('ctx.effect(() => catalog.onChange(')
  })
})
