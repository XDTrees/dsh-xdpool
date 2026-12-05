/**
 * 路由组存储（阶段 B4）：与 combos 同文档保存、规范化、坏项不毁 API key。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  groupsOf, readAggregateSettings, readAggregateSettingsSync, saveGroups, writeAggregateSettings,
} from '../src/store.ts'
import { listProviderIds } from '../src/providers.ts'

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'xdpool-groups-'))
  process.env['DSH_HOME'] = home
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  delete process.env['DSH_HOME']
})

describe('saveGroups / groupsOf', () => {
  it('保存后能读回，规范化字段', async () => {
    const next = await saveGroups([
      { id: 'fast', name: '快模型', members: ['a/m1', 'b/m2'], strategy: 'smart', enabled: true },
    ])
    expect(next.groups?.[0]).toMatchObject({ id: 'fast', name: '快模型', members: ['a/m1', 'b/m2'] })
    expect(groupsOf(await readAggregateSettings()).map(g => g.id)).toEqual(['fast'])
    expect(groupsOf(readAggregateSettingsSync()).map(g => g.id)).toEqual(['fast'])
  })

  it('空数组删除 groups 字段', async () => {
    await saveGroups([{ id: 'x', name: 'x', members: ['a'] }])
    const next = await saveGroups([])
    expect(next.groups).toBeUndefined()
    expect(groupsOf(await readAggregateSettings())).toEqual([])
  })

  it('坏项被规范化丢弃，不影响其它组', async () => {
    await saveGroups([null, { id: '', members: ['a'] }, { id: 'ok', members: ['m'] }])
    expect(groupsOf(await readAggregateSettings()).map(g => g.id)).toEqual(['ok'])
  })

  it('保存 groups 不抹掉同文档里的 API key', async () => {
    const pid = listProviderIds()[0]!
    await writeAggregateSettings({ providers: { [pid]: { apiKey: 'sk-keep', models: [] } } })
    await saveGroups([{ id: 'g', name: 'g', members: ['m'] }])
    const store = await readAggregateSettings()
    expect(store.providers?.[pid]?.apiKey).toBe('sk-keep')
    expect(groupsOf(store).map(g => g.id)).toEqual(['g'])
  })

  it('磁盘文档损坏时保存不放大破坏', async () => {
    const dir = join(home, '.xdpool')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'aggregate.json'), '{ broken', 'utf8')
    const next = await saveGroups([{ id: 'g', name: 'g', members: ['m'] }])
    expect(groupsOf(next).map(g => g.id)).toEqual(['g'])
  })
})
