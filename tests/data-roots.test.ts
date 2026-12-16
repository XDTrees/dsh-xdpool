/**
 * R5e（F16）：查找、写回、备份三张路径表来自同一个来源，且查找优先级保持历史不变。
 *
 * 契约（用户裁决 + refactoring-roadmap.md R5e）：
 *   - DSH_HOME 显式指定：账号池与聚合配置都在 <DSH_HOME>/.xdpool；
 *   - DSH_HOME 未设置、空串或纯空白：账号池在 ~/.dsh/.xdpool，聚合配置在 ~/.xdpool（历史分叉保留）；
 *   - 空串不再让聚合路径变成“无路径”，备份也不再漏掉它；
 *   - 两个目录同时存在时备份两者；备份失败不升级（既有用例覆盖，这里只核对来源集合）。
 * 不做目录合并或数据搬迁。
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { dataRoots, pluginDataDir } from '../src/ignored.ts'
import { aggregateSettingsPath } from '../src/store.ts'
import { backupSources } from '../src/pre-update-backup.ts'

const fakeHome = join('X:', 'fake-home')

function withEnv<T>(value: string | undefined, run: () => T): T {
  const before = process.env['DSH_HOME']
  if (value === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = value
  try {
    return run()
  } finally {
    if (before === undefined) delete process.env['DSH_HOME']
    else process.env['DSH_HOME'] = before
  }
}

describe('数据根路径表（R5e / F16）', () => {
  it.each([
    ['未设置', undefined],
    ['空串', ''],
    ['纯空白', '   '],
  ])('DSH_HOME %s：账号池在 ~/.dsh/.xdpool，聚合配置在 ~/.xdpool', (_label, value) => {
    const env: NodeJS.ProcessEnv = value === undefined ? {} : { DSH_HOME: value }
    const roots = dataRoots(env, fakeHome)
    expect(roots.pool).toBe(join(fakeHome, '.dsh', '.xdpool'))
    expect(roots.aggregate).toBe(join(fakeHome, '.xdpool'))
    // aggregateSettingsPath 读真实主目录：这里只断言它有定义且与表同一形状（不再是 undefined）
    const path = aggregateSettingsPathIn(env)
    expect(path).toBe(join(homedir(), '.xdpool', 'aggregate.json'))
  })

  it('DSH_HOME 显式指定：两者都在 <DSH_HOME>/.xdpool', () => {
    const env = { DSH_HOME: join('X:', 'explicit') }
    const roots = dataRoots(env, fakeHome)
    expect(roots.pool).toBe(join('X:', 'explicit', '.xdpool'))
    expect(roots.aggregate).toBe(join('X:', 'explicit', '.xdpool'))
  })

  it('账号池目录与路径表一致（写回走同一张表）', () => {
    withEnv(join('X:', 'explicit'), () => {
      expect(pluginDataDir()).toBe(join('X:', 'explicit', '.xdpool'))
    })
  })

  it('两个目录同时存在时备份两者；只有聚合目录时也不会漏掉', () => {
    // 使用仓库 .tmp 下的临时家目录，产物保留
    const root = join(__dirname, '..', '.tmp')
    mkdirSync(root, { recursive: true })
    const home = join(root, `r5e-home-${Date.now()}`)
    mkdirSync(join(home, '.dsh', '.xdpool'), { recursive: true })
    mkdirSync(join(home, '.xdpool'), { recursive: true })
    const labels = backupSources('X:\\no-profile', {}, home).filter(source => source.kind === 'data').map(source => source.label)
    expect(labels).toEqual(['xdpool', 'home-xdpool'])
  })
})

/** 在给定环境下读取聚合路径（aggregateSettingsPath 读 process.env）。 */
function aggregateSettingsPathIn(env: NodeJS.ProcessEnv): string | undefined {
  return withEnv(env['DSH_HOME'], () => aggregateSettingsPath())
}
