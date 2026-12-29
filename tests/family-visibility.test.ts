/**
 * 家族级可见性：勾中同名的任意一行，整族都在。
 *
 * 上游把一条产品线报成同名多行（免费一档 / 付费一档，各自独立限流），id 不同、
 * 展示名相同。旧的判定是「勾中的 id 才可见」，于是勾了付费那行之后，免费那行
 * 被当成没勾而整行消失——用户刷新模型列表后发现「自己明明勾过的模型没了」。
 */

import { describe, expect, it } from 'vitest'
import { WorkBuddyCatalog, catalogFromUpstream, familyKeyOf } from '../src/catalog.ts'

/** 只带 toModelInfo 需要的字段。 */
function rows() {
  return [
    { id: 'hy4.1-flash', name: 'Hy4.1 flash', contextWindow: 128000, maxTokens: 8192, creditMultiplier: 0 },
    { id: 'hy4.1-flash-paid', name: 'Hy4.1 flash', contextWindow: 128000, maxTokens: 8192, creditMultiplier: 0.03 },
    { id: 'hy3', name: 'Hy3', contextWindow: 128000, maxTokens: 8192, creditMultiplier: 0.05 },
  ]
}

function catalogWith(enabledModelIds: string[]) {
  const catalog = new WorkBuddyCatalog('cn')
  catalog.update(catalogFromUpstream(rows(), 'cn'))
  catalog.applySelection({ enabledModelIds })
  return catalog
}

describe('familyKeyOf', () => {
  it('带编号才算家族成员，去掉编号保留原名', () => {
    expect(familyKeyOf('Hy4.1 flash（2）')).toBe('Hy4.1 flash')
    expect(familyKeyOf('Hy4.1 flash（12）  ')).toBe('Hy4.1 flash')
    /*
     * 没有编号的原始展示名不构成家族。
     *
     * `hy3` / `hy3-x` 这种同名的别名行共用展示名，但它们不是两条独立计费的
     * 记录；把「名字相同」当家族键会让别名行被一并列出，聊天框里多出一条重复
     * 模型（tests/gateway-model-listing.test.ts 直接断言了这一点）。
     */
    expect(familyKeyOf('Hy4.1 flash')).toBeUndefined()
    expect(familyKeyOf('Hy3')).toBeUndefined()
  })
})

describe('家族级可见性', () => {
  it('勾中付费行时，免费行仍在列表里（这就是「免费那条不见了」的修复）', () => {
    const ids = catalogWith(['hy4.1-flash-paid']).visible().map(model => model.id)
    expect(ids).toContain('hy4.1-flash-paid')
    expect(ids).toContain('hy4.1-flash')
    expect(ids).not.toContain('hy3')
  })

  it('勾中免费行时，付费行也在（免费被限流时可以换过去）', () => {
    const ids = catalogWith(['hy4.1-flash']).visible().map(model => model.id)
    expect(ids).toContain('hy4.1-flash')
    expect(ids).toContain('hy4.1-flash-paid')
  })

  it('无关模型不受家族规则影响', () => {
    const ids = catalogWith(['hy3']).visible().map(model => model.id)
    expect(ids).toEqual(['hy3'])
  })

  it('空选择仍然等于「全都可见」', () => {
    expect(catalogWith([]).visible()).toHaveLength(3)
  })
})
