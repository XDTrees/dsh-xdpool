/**
 * R5c（复审补）：七个渠道账号文件的「增、删、改、清空」必须共用同一路径锁。
 *
 * 报告指出的两个缺口：
 *   - Accio 的单删（`removeAccioCredential`）在锁外读改写，与保存交错会把刚写入的账号覆盖；
 *   - 五个 `removeAll*` 在锁外 `unlink`，与保存交错时可能删掉保存刚换档的文件，
 *     或让「清空」被后来的写复活。
 *
 * 这里用真实并发（`Promise.all`）验证最终状态确定，而不是靠内部实现细节。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { withStoreLock } from '../src/store-lock.ts'
import {
  accioAccountsPath, readAccioCredentials, removeAccioCredential, removeAllAccioCredentials, saveAccioCredential,
} from '../src/accio-store.ts'
import {
  astudioAccountsPath, readAstudioAccounts, removeAllAstudioAccounts, saveAstudioAccount,
} from '../src/astudio-store.ts'
import {
  baizhiAccountsPath, readBaizhiCredentials, removeAllBaizhiCredentials, saveBaizhiCredential,
} from '../src/baizhi-store.ts'
import {
  monkeycodeAccountsPath, readMonkeycodeCredentials, removeAllMonkeycodeCredentials, saveMonkeycodeCredential,
} from '../src/monkeycode-store.ts'
import {
  marvisAccountsPath, readMarvisAccounts, removeAllMarvisAccounts, saveMarvisAccount,
} from '../src/marvis-store.ts'

const repoRoot = resolvePath(__dirname, '..')

/** 等一个 promise 结算，最多等 ms；返回是否已结算。 */
async function settledWithin(promise: Promise<unknown>, ms = 120): Promise<boolean> {
  return await Promise.race([
    promise.then(() => true, () => true),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms)),
  ])
}

const accioAccount = (region: 'cn' | 'global', token: string) => ({ region, accessToken: token, cookie: '', userId: token })
const astudioAccount = (id: string) => ({ accountId: id, bearer: `bearer-${id}`, cookie: '' })
const baizhiAccount = (key: string) => ({ apiKey: key, sessionCookie: '', cookie: '' })
const monkeycodeAccount = (site: string) => ({ site, cookie: `cookie-${site}` })
const marvisAccount = (openid: string) => ({ openid, accessToken: 't', guid: 'g', loginType: '1', expiresAt: 0 })

describe('R5c：清空与单删必须与保存共用同一路径锁', () => {
  let home: string | undefined
  beforeEach(() => {
    home = process.env['DSH_HOME']
    const tmp = join(repoRoot, '.tmp')
    mkdirSync(tmp, { recursive: true })
    process.env['DSH_HOME'] = mkdtempSync(join(tmp, 'r5c-clear-'))
  })
  afterEach(() => {
    if (home === undefined) delete process.env['DSH_HOME']
    else process.env['DSH_HOME'] = home
  })

  it('Accio 单删与保存并发：两个写者串行，最终状态确定', async () => {
    await saveAccioCredential(accioAccount('cn', 'A') as never)
    await saveAccioCredential(accioAccount('cn', 'B') as never)
    // 并发：删掉 B，同时保存 C。无锁时可能复活 B 或丢掉 C。
    await Promise.all([
      removeAccioCredential('cn', 'B'),
      saveAccioCredential(accioAccount('cn', 'C') as never),
    ])
    const tokens = (await readAccioCredentials()).map(entry => entry.accessToken).sort()
    expect(tokens).toEqual(['A', 'C'])
    // 文件始终可解析
    expect(() => JSON.parse(readFileSync(accioAccountsPath(), 'utf8'))).not.toThrow()
  })

  it('Accio 单删等在锁外：持锁期间不完成', async () => {
    await saveAccioCredential(accioAccount('cn', 'A') as never)
    let release!: () => void
    const holding = withStoreLock(accioAccountsPath(), () => new Promise<void>(resolve => { release = resolve }))
    const removing = removeAccioCredential('cn', 'A')
    expect(await settledWithin(removing)).toBe(false)
    release()
    await holding
    await removing
    expect(await readAccioCredentials()).toEqual([])
  })

  it.each([
    ['讯飞', astudioAccountsPath, () => saveAstudioAccount(astudioAccount('a') as never), removeAllAstudioAccounts, async () => (await readAstudioAccounts()).length],
    ['百智云', baizhiAccountsPath, () => saveBaizhiCredential(baizhiAccount('k') as never), removeAllBaizhiCredentials, async () => (await readBaizhiCredentials()).length],
    ['MonkeyCode', monkeycodeAccountsPath, () => saveMonkeycodeCredential(monkeycodeAccount('cn') as never), removeAllMonkeycodeCredentials, async () => (await readMonkeycodeCredentials()).length],
    ['Marvis', marvisAccountsPath, () => saveMarvisAccount(marvisAccount('o') as never), removeAllMarvisAccounts, async () => (await readMarvisAccounts()).length],
    ['Accio', accioAccountsPath, () => saveAccioCredential(accioAccount('cn', 'A') as never), removeAllAccioCredentials, async () => (await readAccioCredentials()).length],
  ] as const)('%s：清空在持锁期间不完成，放行后生效', async (_name, path, save, removeAll, count) => {
    await save()
    expect(await count()).toBe(1)
    let release!: () => void
    const holding = withStoreLock(path(), () => new Promise<void>(resolve => { release = resolve }))
    const clearing = removeAll()
    expect(await settledWithin(clearing)).toBe(false)
    release()
    await holding
    await clearing
    expect(await count()).toBe(0)
    expect(existsSync(path())).toBe(false)
  })
})
