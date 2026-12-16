/**
 * R5c（F04，讯飞）：账号文件的增、删、改共用同一路径锁，读改写整体串行。
 *
 * 契约（refactoring-roadmap.md R5c + architecture-audit.md F04 / E02）：
 *   - 持锁期间，同一路径上的删除与更新必须排队，不得在锁外完成读改写；
 *   - 放行后操作照常完成，最终文件反映全部变更；
 *   - 保存（已有锁）的行为不变。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import type { AstudioAccount } from '../src/astudio-account.ts'
import {
  astudioAccountsPath, readAstudioAccounts, removeAstudioAccount, saveAstudioAccount, updateAstudioBearer,
} from '../src/astudio-store.ts'
import { withStoreLock } from '../src/store-lock.ts'

const repoRoot = resolvePath(__dirname, '..')
const account = (id: string): AstudioAccount => ({ accountId: id, bearer: `bearer-${id}`, cookie: '' })

async function settled(promise: Promise<unknown>): Promise<boolean> {
  return await Promise.race([promise.then(() => true, () => true), new Promise<false>(resolve => setTimeout(() => resolve(false), 80))])
}

describe('讯飞账号文件的读改写互斥（R5c / F04）', () => {
  let home: string | undefined
  beforeEach(async () => {
    home = process.env['DSH_HOME']
    const tmp = join(repoRoot, '.tmp')
    mkdirSync(tmp, { recursive: true })
    process.env['DSH_HOME'] = mkdtempSync(join(tmp, 'r5c-astudio-'))
    await saveAstudioAccount(account('a'))
    await saveAstudioAccount(account('b'))
  })
  afterEach(() => {
    if (home === undefined) delete process.env['DSH_HOME']
    else process.env['DSH_HOME'] = home
  })

  it('持锁期间删除排队，放行后生效', async () => {
    let release!: () => void
    const holding = withStoreLock(astudioAccountsPath(), () => new Promise<void>(resolve => { release = resolve }))
    const removing = removeAstudioAccount('a')
    expect(await settled(removing)).toBe(false)
    release()
    await holding
    await removing
    expect((await readAstudioAccounts()).map(entry => entry.accountId)).toEqual(['b'])
  })

  it('持锁期间更新 bearer 排队，放行后生效', async () => {
    let release!: () => void
    const holding = withStoreLock(astudioAccountsPath(), () => new Promise<void>(resolve => { release = resolve }))
    const updating = updateAstudioBearer('b', 'renewed')
    expect(await settled(updating)).toBe(false)
    release()
    await holding
    await updating
    const disk = JSON.parse(readFileSync(astudioAccountsPath(), 'utf8')) as AstudioAccount[]
    expect(disk.map(entry => [entry.accountId, entry.bearer])).toEqual([['a', 'bearer-a'], ['b', 'renewed']])
  })

  it('持锁期间保存排队（既有行为）', async () => {
    let release!: () => void
    const holding = withStoreLock(astudioAccountsPath(), () => new Promise<void>(resolve => { release = resolve }))
    const saving = saveAstudioAccount(account('c'))
    expect(await settled(saving)).toBe(false)
    release()
    await holding
    await saving
    expect((await readAstudioAccounts()).map(entry => entry.accountId)).toEqual(['a', 'b', 'c'])
  })
})
