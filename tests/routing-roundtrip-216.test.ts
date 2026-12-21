/**
 * #216：路由页保存之后那条链必须还在。
 *
 * 回显取的是「路由器此刻能服务的成员」（`buildComboCatalog` 会跳过关掉的链和
 * 解析不到的成员），而页面把这份裁剪视图当成「这条链有谁」，下一次保存整表
 * 写回；`normalizeCombos` 再把 0 成员的链静默丢掉。于是「看一眼」就把规则删了，
 * 全程没有任何一处报错 —— 用户无法判断是不能添加还是显示坏了。
 *
 * 这些用例锁住新的契约：状态文档给的是「存着的链」，`live` 另说；保存前整表
 * 校验，非法提交不覆盖原表并且说清是哪一条。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildComboCatalog,
  comboStatusRows,
  normalizeCombos,
  validateComboSubmission,
  type ComboSetting,
  type ComboSources,
} from '../src/combos.ts'

const ROOT = join(import.meta.dirname, '..')
const index = readFileSync(join(ROOT, 'src', 'index.ts'), 'utf8')
const webStatus = readFileSync(join(ROOT, 'src', 'web-status.ts'), 'utf8')
const routingPage = readFileSync(join(ROOT, 'src', 'client', 'RoutingPage.tsx'), 'utf8')

const HY3 = {
  id: 'hy3',
  name: 'HY3',
  contextWindow: 262_144,
  maxOutputTokens: 32_768,
  supportsImages: false,
}

const SOURCES: ComboSources = { pool: [HY3], aggregate: [] }

const STORED: ComboSetting[] = [
  {
    id: 'combo:main',
    name: '主力',
    models: ['hy3'],
    platforms: [{ owner: 'workbuddy', models: ['hy3'] }],
    strategy: 'fallback',
    stickyLimit: 1,
    enabled: false,
  },
]

describe('#216 the routing document describes the chain as stored', () => {
  it('keeps a switched-off chain visible with its members', () => {
    const rows = comboStatusRows(STORED, SOURCES, new Set(['hy3']))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: 'combo:main',
      name: '主力',
      models: ['hy3'],
      platforms: [{ owner: 'workbuddy', models: ['hy3'] }],
      live: [],
      missing: [],
      enabled: false,
    })
    // The resolver still agrees the chain cannot serve right now.
    expect(buildComboCatalog(STORED, SOURCES)).toEqual([])
  })

  it('keeps a member the roster lost, and reports it as missing', () => {
    const stored = normalizeCombos([{
      id: 'combo:lost',
      name: '含消失成员',
      models: ['hy3', 'gone/model'],
      strategy: 'fallback',
      stickyLimit: 1,
    }])
    const rows = comboStatusRows(stored, SOURCES, new Set(['hy3']))
    expect(rows[0]?.models).toEqual(['hy3', 'gone/model'])
    expect(rows[0]?.live).toEqual(['hy3'])
    expect(rows[0]?.missing).toEqual(['gone/model'])
    // It must still be in the document, or the next save would delete it.
    expect(rows).toHaveLength(1)
  })

  it('is a fixpoint: what the document returns saves back to the same chain', () => {
    const rows = comboStatusRows(STORED, SOURCES, new Set(['hy3']))
    const row = rows[0]!
    const wire = {
      id: row.id,
      name: row.name,
      models: row.models,
      platforms: row.platforms,
      strategy: row.strategy,
      stickyLimit: row.stickyLimit,
      enabled: row.enabled,
    }
    const saved = normalizeCombos([wire])
    expect(saved).toHaveLength(1)
    expect(saved[0]?.models).toEqual(row.models)
    expect(saved[0]?.enabled).toBe(false)
  })

  it('groups a flat chain the editor can still open', () => {
    const flat = normalizeCombos([{ id: 'combo:flat', name: 'flat', models: ['hy3'] }])
    const rows = comboStatusRows(flat, SOURCES, new Set(['hy3']))
    expect(rows[0]?.platforms).toEqual([{ owner: 'workbuddy', models: ['hy3'] }])
  })
})

describe('#216 a submission that would silently lose a chain is refused', () => {
  it('names the chain with no members', () => {
    const refused = validateComboSubmission([
      { name: '空链', platforms: [{ owner: 'workbuddy', models: [] }], models: [] },
    ])
    expect(refused).toContain('空链')
    expect(refused).toContain('一个成员都没有')
  })

  it('names the duplicate name instead of dropping the second one', () => {
    const refused = validateComboSubmission([
      { name: '重复', models: ['hy3'] },
      { name: '重复', models: ['hy3'] },
    ])
    expect(refused).toContain('重复')
    expect(refused).toContain('已经有一条')
  })

  it('still refuses a flat chain whose only model is the chain itself', () => {
    expect(validateComboSubmission([{ name: '自引用', models: ['combo:ziji'] }])).toContain('一个成员都没有')
  })

  it('accepts a legal table, including a switched-off chain', () => {
    expect(validateComboSubmission([
      { name: '一条', models: ['hy3'] },
      { name: '两条', platforms: [{ owner: 'workbuddy', models: ['hy3'] }], models: ['hy3'] },
    ])).toBeUndefined()
  })
})

describe('#216 the save path cannot answer 200 while dropping a chain', () => {
  it('validates before replacing the table', () => {
    const route = webStatus.slice(webStatus.indexOf('const disposeCombosSave'), webStatus.indexOf('const disposeRelay'))
    expect(route).toContain('validateComboSubmission(raw)')
    expect(route.indexOf('validateComboSubmission(raw)')).toBeLessThan(route.indexOf('deps.saveCombos(raw)'))
    expect(route).toContain("return json(res, 400, { error: refused })")
  })

  it('serves the stored view from the status document', () => {
    expect(index).toContain('comboStatusRows(chains, { pool: poolRows, aggregate: providerRows, host: hostRows }, known)')
    expect(index).not.toContain('splitPlatforms(resolved?.models ?? [])')
  })

  it('shows the refusal reason and will not offer an empty chain', () => {
    const persist = routingPage.slice(routingPage.indexOf('if (!response.ok) {'), routingPage.indexOf('if (!mounted.current) return false'))
    expect(persist).toContain('detail?.error')
    expect(persist).toContain('saveFailReason(response.status)')
    expect(routingPage).toContain('const memberless = platforms.reduce(')
    expect(routingPage).toContain('disabled={busy || !ready || blocked}')
    expect(routingPage).toContain('先给它加一个模型')
  })
})

describe('#216 an untouched legacy flat chain keeps its walk order', () => {
  const INTERLEAVED = ['hy3', 'openai/gpt-4', 'hy4']

  it('still shows the synthesized groups, but marks the chain as not grouped', () => {
    const [legacy] = normalizeCombos([{
      id: 'combo:legacy',
      name: '旧链',
      models: INTERLEAVED,
      enabled: true,
    }])
    if (legacy === undefined) throw new Error('legacy chain was dropped')
    expect(legacy.platforms).toBeUndefined()
    const [row] = comboStatusRows([legacy], SOURCES, new Set(INTERLEAVED))
    expect(row?.models).toEqual(INTERLEAVED)
    expect(row?.grouped).toBe(false)
    // The editor still gets groups to draw — they are just marked as derived.
    expect(row?.platforms).toEqual([
      { owner: 'workbuddy', models: ['hy3', 'hy4'] },
      { owner: 'openai', models: ['gpt-4'] },
    ])
  })

  it('preserves the order when only a DIFFERENT chain is toggled', () => {
    const stored = normalizeCombos([
      { id: 'combo:legacy', name: '旧链', models: INTERLEAVED, enabled: true },
      { id: 'combo:other', name: '另一条', models: ['hy3'], enabled: true },
    ])
    const rows = comboStatusRows(stored, SOURCES, new Set(INTERLEAVED))
    /*
     * This is what the routing page now sends: `platforms` only for a chain
     * whose stored shape actually has groups. A flat chain writes `models`
     * alone, so the server cannot re-flatten derived groups over the original
     * interleaved order.
     */
    const wire = rows.map(row => ({
      id: row.id,
      name: row.name,
      models: row.models,
      ...row.grouped ? { platforms: row.platforms } : {},
      strategy: row.strategy,
      stickyLimit: row.stickyLimit,
      enabled: row.id === 'combo:other' ? false : row.enabled,
    }))
    const saved = normalizeCombos(wire)
    const legacy = saved.find(chain => chain.id === 'combo:legacy')
    expect(legacy?.models).toEqual(INTERLEAVED)
    expect(legacy?.platforms).toBeUndefined()
    const reread = comboStatusRows(saved, SOURCES, new Set(INTERLEAVED))
      .find(row => row.id === 'combo:legacy')
    expect(reread?.models).toEqual(INTERLEAVED)
    expect(reread?.grouped).toBe(false)
    expect(saved.find(chain => chain.id === 'combo:other')?.enabled).toBe(false)
  })

  it('keeps saving a genuinely grouped chain through its platforms', () => {
    const stored = normalizeCombos([{
      id: 'combo:grouped',
      name: '分组链',
      platforms: [
        { owner: 'workbuddy', models: ['hy3', 'hy4'] },
        { owner: 'openai', models: ['gpt-4'] },
      ],
    }])
    const [row] = comboStatusRows(stored, SOURCES, new Set(INTERLEAVED))
    expect(row?.grouped).toBe(true)
    expect(row?.models).toEqual(['hy3', 'hy4', 'openai/gpt-4'])
    const wire = {
      id: row!.id,
      name: row!.name,
      models: row!.models,
      ...row!.grouped ? { platforms: row!.platforms } : {},
      strategy: row!.strategy,
      stickyLimit: row!.stickyLimit,
      enabled: row!.enabled,
    }
    const saved = normalizeCombos([wire])
    expect(saved[0]?.models).toEqual(['hy3', 'hy4', 'openai/gpt-4'])
    expect(saved[0]?.platforms).toHaveLength(2)
  })

  it('the page sends platforms only for a grouped draft', () => {
    expect(routingPage).toContain('grouped: combo.grouped === true')
    expect(routingPage).toContain('...draft.grouped')
    expect(routingPage).toContain('onChange({ platforms, flat: flattenDraft(platforms), grouped: true })')
  })
})
