import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Model, Api } from '@earendil-works/pi-ai'
import { createMagpieAdapter, groupMagpieCatalog } from '../src/backend/magpie-adapter.ts'
import {
  formatMagpieModelName, isMagpieProviderRouteId, isMagpieRouteGroupId, magpieVendorDisplayName, magpieVendorRouteId,
  MAGPIE_ROUTE_GROUP_LABEL, MAGPIE_ROUTE_GROUPS_PROVIDER_ID,
} from '../src/backend/magpie-model-name.ts'
import type { MagpieControlClient } from '../src/backend/magpie-client.ts'
import { parseCatalog } from '../src/backend/protocol.ts'

/** The rows that made the picker unreadable: one display name, many owners. */
const ROWS = [
  { id: 'group/glm-5.3-flash', displayName: 'GLM-5.3-Flash', provider: 'workbuddy' },
  { id: 'workbuddy/glm-5.3-flash', displayName: 'GLM-5.3-Flash', provider: 'workbuddy' },
  { id: 'qoder/gfmodel', displayName: 'GLM-5.3-Flash', provider: 'qoder' },
  { id: 'qoder-cn/gfmodel', displayName: 'GLM-5.3-Flash', provider: 'qoder-cn' },
  { id: 'auto/qwen3.8-flash', displayName: 'Qwen3.8 Flash', provider: 'qwenwork' },
  { id: 'group/group', displayName: '难题给强模型，简单的给便宜模型', provider: 'qoder' },
  { id: 'workbuddy/space-bunny', displayName: '', provider: 'workbuddy' },
]

describe('Magpie model ids', () => {
  it('tells a routing group by its id prefix, whichever member serves it', () => {
    expect(isMagpieRouteGroupId('group/glm-5.3')).toBe(true)
    expect(isMagpieRouteGroupId('auto/qwen3.8-flash')).toBe(true)
    // A provider that happens to be called "group" is still a plain model.
    expect(isMagpieRouteGroupId('group')).toBe(false)
    expect(isMagpieRouteGroupId('group/')).toBe(false)
    expect(isMagpieRouteGroupId('workbuddy/glm-5.3')).toBe(false)
    expect(isMagpieRouteGroupId('autocode/fast')).toBe(false)
  })
})

describe('Magpie picker names', () => {
  it('appends the provider so rows that share a display name stay apart', () => {
    expect(formatMagpieModelName(ROWS[1]!)).toBe('GLM-5.3-Flash · workbuddy')
    expect(formatMagpieModelName(ROWS[2]!)).toBe('GLM-5.3-Flash · qoder')
    expect(formatMagpieModelName(ROWS[3]!)).toBe('GLM-5.3-Flash · qoder-cn')
  })

  it('labels a routing group as one instead of naming its first member\'s provider', () => {
    expect(formatMagpieModelName(ROWS[0]!)).toBe(`GLM-5.3-Flash · ${MAGPIE_ROUTE_GROUP_LABEL}`)
    expect(formatMagpieModelName(ROWS[4]!)).toBe(`Qwen3.8 Flash · ${MAGPIE_ROUTE_GROUP_LABEL}`)
    expect(formatMagpieModelName(ROWS[5]!)).toBe(`难题给强模型，简单的给便宜模型 · ${MAGPIE_ROUTE_GROUP_LABEL}`)
  })

  it('gives every row in the sample a name of its own', () => {
    const names = ROWS.map((row) => formatMagpieModelName(row))
    expect(new Set(names).size).toBe(ROWS.length)
  })

  it('shows the id alone when the catalog gave no display name', () => {
    expect(formatMagpieModelName(ROWS[6]!)).toBe('workbuddy/space-bunny')
    expect(formatMagpieModelName({ id: 'a/b', displayName: 'a/b', provider: 'a' })).toBe('a/b')
  })

  it('does not decorate a label twice', () => {
    expect(formatMagpieModelName({ id: 'workbuddy/glm-5.3', displayName: 'GLM-5.3 · workbuddy', provider: 'workbuddy' }))
      .toBe('GLM-5.3 · workbuddy')
    expect(formatMagpieModelName({ id: 'group/glm-5.3', displayName: `GLM-5.3 · ${MAGPIE_ROUTE_GROUP_LABEL}`, provider: 'workbuddy' }))
      .toBe(`GLM-5.3 · ${MAGPIE_ROUTE_GROUP_LABEL}`)
    // A missing provider leaves the display name as it is rather than ending in a bare separator.
    expect(formatMagpieModelName({ id: 'x/y', displayName: 'Y', provider: ' ' })).toBe('Y')
  })
})

describe('Magpie adapter model list', () => {
  it('names the models it registers while sending the catalog ids unchanged', async () => {
    const catalog = parseCatalog({
      revision: '0123456789abcdef',
      fetchedAt: '2026-12-16T00:00:00.000Z',
      models: [
        ...ROWS,
        { id: 'group/gpt-6.3-astra', displayName: 'GPT-6.3 Astra', provider: 'codex', reasoningLevels: ['low', 'high'] },
      ].map((row) => ({ ...row, kind: 'chat' })),
    })
    const ctx = { get: () => undefined } as unknown as Context
    const client = { catalog: async () => catalog } as unknown as MagpieControlClient
    const built = await createMagpieAdapter({ ctx, client, gatewayBase: 'http://127.0.0.1:3425/', catalog })
    const models = built.buildModels() as Model<Api>[]

    // The id is the wire contract: Magpie routes on it, and DSH persists a selection by it.
    expect(models.map((model) => model.id).sort()).toEqual(catalog.models.map((model) => model.id).sort())
    // Routing groups come first, then the vendors in catalog order.
    expect(models.map((model) => model.provider)).toEqual([
      'xdpool-magpie-groups', 'xdpool-magpie-groups', 'xdpool-magpie-groups', 'xdpool-magpie-groups',
      'xdpool-magpie-workbuddy', 'xdpool-magpie-workbuddy', 'xdpool-magpie-qoder', 'xdpool-magpie-qoder-cn',
    ])
    expect(models.every((model) => model.baseUrl === 'http://127.0.0.1:3425/v1')).toBe(true)

    const byId = new Map(models.map((model) => [model.id, model.name]))
    expect(byId.get('workbuddy/glm-5.3-flash')).toBe('GLM-5.3-Flash · workbuddy')
    expect(byId.get('qoder-cn/gfmodel')).toBe('GLM-5.3-Flash · qoder-cn')
    expect(byId.get('group/glm-5.3-flash')).toBe(`GLM-5.3-Flash · ${MAGPIE_ROUTE_GROUP_LABEL}`)
    expect(byId.get('auto/qwen3.8-flash')).toBe(`Qwen3.8 Flash · ${MAGPIE_ROUTE_GROUP_LABEL}`)
    // The other fields are untouched by the naming change.
    expect(models.find((model) => model.id === 'group/gpt-6.3-astra')?.reasoning).toBe(true)
    expect(new Set(models.map((model) => model.name)).size).toBe(models.length)
  })
})

describe('Magpie picker groups', () => {
  const catalog = parseCatalog({
    revision: '0123456789abcdef',
    fetchedAt: '2026-12-16T00:00:00.000Z',
    models: [
      ...ROWS,
      { id: 'codex/gpt-6.3-astra', displayName: 'GPT-6.3 Astra', provider: 'codex' },
      { id: 'minimax-code-global/DeepSeek-Flash', displayName: 'DeepSeek-Flash', provider: 'MiniMax Code Global' },
    ].map((row) => ({ ...row, kind: 'chat' })),
  })

  it('puts every vendor under its own route and the routing groups under one', () => {
    const groups = groupMagpieCatalog(catalog.models)
    expect(groups.map((group) => [group.routeId, group.displayName, group.models.length])).toEqual([
      [MAGPIE_ROUTE_GROUPS_PROVIDER_ID, 'Magpie · 路由组', 3],
      ['xdpool-magpie-workbuddy', 'Magpie · workbuddy', 2],
      ['xdpool-magpie-qoder', 'Magpie · qoder', 1],
      ['xdpool-magpie-qoder-cn', 'Magpie · qoder-cn', 1],
      ['xdpool-magpie-codex', 'Magpie · codex', 1],
      ['xdpool-magpie-minimax-code-global', 'Magpie · minimax-code-global', 1],
    ])
    // Every model lands in exactly one group.
    expect(groups.flatMap((group) => group.models).map((model) => model.id).sort()).toEqual(catalog.models.map((model) => model.id).sort())
  })

  it('derives route ids that cannot collide with the routing groups or each other by accident', () => {
    expect(magpieVendorRouteId('groups')).toBe('xdpool-magpie-vendor-groups')
    expect(magpieVendorDisplayName('xdpool-magpie-vendor-groups')).toBe('Magpie · groups')
    expect(magpieVendorRouteId('  ')).toBe('xdpool-magpie-unknown')
    expect(magpieVendorRouteId('Qoder CN')).toBe(magpieVendorRouteId('qoder-cn'))
    expect(isMagpieProviderRouteId('xdpool-magpie-groups')).toBe(true)
    expect(isMagpieProviderRouteId('xdpool-magpie-workbuddy')).toBe(true)
    expect(isMagpieProviderRouteId('magpie')).toBe(false)
  })

  it('serves each group its own models and reports a new vendor after a refresh', async () => {
    let current = catalog
    const ctx = { get: () => undefined } as unknown as Context
    const client = { catalog: async () => current } as unknown as MagpieControlClient
    const built = await createMagpieAdapter({ ctx, client, gatewayBase: 'http://127.0.0.1:3425', catalog })

    expect(built.routes()).toEqual(['xdpool-magpie-groups', 'xdpool-magpie-workbuddy', 'xdpool-magpie-qoder', 'xdpool-magpie-qoder-cn', 'xdpool-magpie-codex', 'xdpool-magpie-minimax-code-global'])
    const workbuddy = built.buildModels('xdpool-magpie-workbuddy') as Model<Api>[]
    expect(workbuddy.map((model) => model.id)).toEqual(['workbuddy/glm-5.3-flash', 'workbuddy/space-bunny'])
    expect(workbuddy.every((model) => model.provider === 'xdpool-magpie-workbuddy')).toBe(true)
    expect(built.buildModels('xdpool-magpie-groups').map((model) => (model as Model<Api>).id)).toEqual(['group/glm-5.3-flash', 'auto/qwen3.8-flash', 'group/group'])
    expect(built.buildModels('not-a-route')).toEqual([])

    current = parseCatalog({
      ...catalog,
      revision: 'fedcba9876543210',
      models: [...catalog.models, { id: 'trae-cn/fast', displayName: 'Fast', provider: 'trae-cn', kind: 'chat' }],
    })
    expect(await built.refresh()).toEqual({
      changed: true,
      revision: 'fedcba9876543210',
      // The new vendor is appended; the existing groups keep their routes.
      routes: ['xdpool-magpie-groups', 'xdpool-magpie-workbuddy', 'xdpool-magpie-qoder', 'xdpool-magpie-qoder-cn', 'xdpool-magpie-codex', 'xdpool-magpie-minimax-code-global', 'xdpool-magpie-trae-cn'],
    })
    expect(built.routes().at(-1)).toBe('xdpool-magpie-trae-cn')
    expect(built.buildModels('xdpool-magpie-trae-cn').map((model) => model.name)).toEqual(['Fast · trae-cn'])
    expect((await built.refresh()).changed).toBe(false)
  })
})

describe('Magpie reasoning levels', () => {
  it('declares a model non-reasoning when none of its levels is one the host offers', async () => {
    const catalog = parseCatalog({
      revision: '0123456789abcdef',
      fetchedAt: '2026-12-16T00:00:00.000Z',
      models: [
        { id: 'qwenwork/only-none', displayName: 'Only None', provider: 'qwenwork', kind: 'chat', reasoning: true, reasoningLevels: ['none', 'ultra', 'persistent'] },
        { id: 'qwenwork/has-low', displayName: 'Has Low', provider: 'qwenwork', kind: 'chat', reasoning: true, reasoningLevels: ['low', 'ultra'] },
      ],
    })
    const built = await createMagpieAdapter({
      ctx: { get: () => undefined } as unknown as Context,
      client: { catalog: async () => catalog } as unknown as MagpieControlClient,
      gatewayBase: 'http://127.0.0.1:3425',
      catalog,
    })
    const models = built.buildModels() as Model<Api>[]
    // A map with every level null would leave the group with zero efforts and get it rejected.
    expect(models[0]?.reasoning).toBe(false)
    expect(models[0]).not.toHaveProperty('thinkingLevelMap')
    expect(models[1]?.reasoning).toBe(true)
    expect((models[1] as unknown as { thinkingLevelMap: Record<string, string | null> }).thinkingLevelMap).toMatchObject({ low: 'low', high: null })
  })
})
