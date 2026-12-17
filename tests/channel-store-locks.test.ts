/**
 * R5c（F04，百智云 / MonkeyCode / Marvis）：各渠道账号文件的增、删共用同一路径锁。
 * 讯飞见 astudio-store-lock.test.ts；本文件按渠道分别复现，互不混用。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { baizhiAccountsPath, readBaizhiCredentials, removeBaizhiCredential, saveBaizhiCredential } from '../src/baizhi-store.ts'
import { monkeycodeAccountsPath, readMonkeycodeCredentials, removeMonkeycodeCredential, saveMonkeycodeCredential } from '../src/monkeycode-store.ts'
import { marvisAccountsPath, readMarvisAccounts, removeMarvisAccount, saveMarvisAccount } from '../src/marvis-store.ts'
import { withStoreLock } from '../src/store-lock.ts'

const repoRoot = resolvePath(__dirname, '..')
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
async function settled(promise: Promise<unknown>): Promise<boolean> {
  return await Promise.race([promise.then(() => true, () => true), sleep(80).then(() => false)])
}

describe('渠道账号文件的读改写互斥（R5c / F04）', () => {
  let home: string | undefined
  beforeEach(() => {
    home = process.env['DSH_HOME']
    const tmp = join(repoRoot, '.tmp')
    mkdirSync(tmp, { recursive: true })
    process.env['DSH_HOME'] = mkdtempSync(join(tmp, 'r5c-channels-'))
  })
  afterEach(() => {
    if (home === undefined) delete process.env['DSH_HOME']
    else process.env['DSH_HOME'] = home
  })

  it('百智云：持锁期间删除排队，放行后生效', async () => {
    await saveBaizhiCredential({ apiKey: 'k1', sessionCookie: '', cookie: '' } as never)
    await saveBaizhiCredential({ apiKey: 'k2', sessionCookie: '', cookie: '' } as never)
    let release!: () => void
    const holding = withStoreLock(baizhiAccountsPath(), () => new Promise<void>(resolve => { release = resolve }))
    const removing = removeBaizhiCredential('k1')
    expect(await settled(removing)).toBe(false)
    release(); await holding; await removing
    expect((await readBaizhiCredentials()).map(entry => entry.apiKey)).toEqual(['k2'])
  })

  it('MonkeyCode：持锁期间删除排队，放行后生效', async () => {
    await saveMonkeycodeCredential({ site: 'cn', cookie: 'c1' } as never)
    await saveMonkeycodeCredential({ site: 'intl', cookie: 'c2' } as never)
    let release!: () => void
    const holding = withStoreLock(monkeycodeAccountsPath(), () => new Promise<void>(resolve => { release = resolve }))
    const removing = removeMonkeycodeCredential('cn')
    expect(await settled(removing)).toBe(false)
    release(); await holding; await removing
    expect((await readMonkeycodeCredentials()).map(entry => entry.site)).toEqual(['intl'])
  })

  it('Marvis：持锁期间保存与删除都排队，放行后生效', async () => {
    const account = { openid: 'o1', accessToken: 't', guid: 'g', loginType: '1', expiresAt: 0 }
    let release!: () => void
    const holding = withStoreLock(marvisAccountsPath(), () => new Promise<void>(resolve => { release = resolve }))
    const saving = saveMarvisAccount(account)
    expect(await settled(saving)).toBe(false)
    release(); await holding; await saving
    expect((await readMarvisAccounts()).map(entry => entry.openid)).toEqual(['o1'])

    let release2!: () => void
    const holding2 = withStoreLock(marvisAccountsPath(), () => new Promise<void>(resolve => { release2 = resolve }))
    const removing = removeMarvisAccount('o1')
    expect(await settled(removing)).toBe(false)
    release2(); await holding2; await removing
    expect(await readMarvisAccounts()).toEqual([])
  })
})
