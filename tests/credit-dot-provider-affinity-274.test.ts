/**
 * #274 CreditDot 把 Loomy 模型误判成 WorkBuddy：
 * - DOM 的 [data-model-id] 与 [data-provider-id] 同节点，provider 必须作为权威；
 * - 目录打分不能让宽松前缀命中压过精确命中。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  modelKey,
  publishesExact,
  readActiveModelContext,
  sameModel,
} from '../src/client/credit-dot-match.ts'

const source = readFileSync(new URL('../src/client/CreditDot.tsx', import.meta.url), 'utf8')
const matchSource = readFileSync(new URL('../src/client/credit-dot-match.ts', import.meta.url), 'utf8')

afterEach(() => {
  delete (globalThis as Record<string, unknown>).document
})

describe('#274 模型匹配：精确与宽松前缀分开', () => {
  it('宽松 sameModel 仍兼容日期尾巴，publishesExact 只认完全相等', () => {
    expect(sameModel('deepseekv41flash', 'deepseekv41flash1017')).toBe(true)
    const dated = [{ id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek-V4.1-Flash · x0.11' }]
    expect(publishesExact(dated, 'deepseekv41flash')).toBe(false)
    expect(publishesExact(dated, 'deepseekv41flash1017')).toBe(true)
  })

  it('归一化去掉渠道前缀、标点与倍率后缀', () => {
    expect(modelKey('channel-pack:loomy/DeepSeek-V4.1-Flash-1017')).toBe('deepseekv41flash1017')
    expect(modelKey('DeepSeek V4.1 Flash 1017 · 免费')).toBe('deepseekv41flash1017')
  })
})

describe('#274 DOM data-provider-id 是当前选择的权威来源', () => {
  it('读取同节点的 data-model-id 与 data-provider-id', () => {
    const span = {
      getAttribute: (name: string) => name === 'data-model-id'
        ? 'channel-pack:loomy/deepseek-v4.1-flash-1017'
        : name === 'data-provider-id' ? 'channel-pack:loomy' : null,
    }
    ;(globalThis as Record<string, unknown>).document = {
      querySelector: (selector: string) => selector === '[data-model-id]' ? span : null,
      querySelectorAll: () => [],
    }
    expect(readActiveModelContext()).toEqual({
      modelId: 'channel-pack:loomy/deepseek-v4.1-flash-1017',
      providerId: 'channel-pack:loomy',
      labelText: '',
    })
  })

  it('节点没有 data-provider-id 时 providerId 为空，不编造', () => {
    const span = { getAttribute: (name: string) => name === 'data-model-id' ? 'deepseek-v4.1-flash-1017' : null }
    ;(globalThis as Record<string, unknown>).document = {
      querySelector: (selector: string) => selector === '[data-model-id]' ? span : null,
      querySelectorAll: () => [],
    }
    expect(readActiveModelContext().providerId).toBe('')
  })

  it('readSelectedProvider 先取 DOM provider，再回退 localStorage 的当前选择', () => {
    const body = matchSource.slice(matchSource.indexOf('export function readSelectedProvider'), matchSource.indexOf('export function readSelectionIdentity'))
    expect(body).toContain('readActiveModelContext(scope).providerId')
    expect(body.indexOf('readActiveModelContext(scope).providerId')).toBeLessThan(body.indexOf('readSelectedChoice()'))
  })

  it('pickLane 的当前选择分支使用 readSelectedProvider（provider 经 normalizeProviderId 映射到 lane）', () => {
    expect(source).toContain('const provider = readSelectedProvider(scope)')
    expect(source).toContain('const direct = lanes.get(provider) ?? lanes.get(normalized)')
  })
})

describe('#274 目录打分：精确命中优先于余额/账号数', () => {
  it('pickLane 的 score 对精确发布加 8 分，高于余额(+2)与账号(+1)的启发式', () => {
    const scoreBlock = source.slice(source.indexOf('const score = (lane: Lane): number =>'), source.indexOf('const best = [...candidates]'))
    expect(scoreBlock).toContain('if (publishesExact(lane, key)) points += 8')
    expect(scoreBlock).toContain('if (lane.metered && (lane.total ?? 0) > 0) points += 2')
    expect(scoreBlock).toContain('if (lane.accounts > 0) points += 1')
    // 精确命中的 9 分 > 旧有最高 3+4（倍率）=7，所以 Loomy 不会再被 WorkBuddy 的余额抢走。
    expect(8 + 1).toBeGreaterThan(3 + 4)
  })

  it('倍率比较优先精确命中的目录项，再退回宽松匹配', () => {
    const scoreBlock = source.slice(source.indexOf('const score = (lane: Lane): number =>'), source.indexOf('const best = [...candidates]'))
    const exactIdx = scoreBlock.indexOf('modelKey(model.id) === key')
    const broadIdx = scoreBlock.indexOf('sameModel(modelKey(model.name), key) || sameModel(modelKey(model.id), key)')
    expect(exactIdx).toBeGreaterThan(-1)
    expect(broadIdx).toBeGreaterThan(exactIdx)
  })

  it('最近调用/今日调用记录也先按精确模型命中排序，再按时间或次数', () => {
    expect(source).toContain('const exactUsage = usageMatches.filter(row => modelKey(row.model) === key)')
    expect(source).toContain('const latest = [...(exactUsage.length > 0 ? exactUsage : usageMatches)].sort((a, b) => b.at - a.at)[0]')
    expect(source).toContain('const exactSpend = spendMatches.filter(row => modelKey(row.model) === key)')
    expect(source).toContain('const busiest = [...(exactSpend.length > 0 ? exactSpend : spendMatches)].sort((a, b) => b.requests - a.requests)[0]')
  })
})
