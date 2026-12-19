/**
 * 渠道账号文件的坏档保护（R5c 后续 · F02 同类）。
 *
 * 契约（比照 R1b）：写前区分 不存在 / 空白 / 可解析 / 损坏 / 读失败。
 *   - 损坏 + 救援成功：保存成功，原件副本逐字节一致；
 *   - 损坏 + 救援失败：保存失败、调用方收到错误、原件逐字节不变、无新文件；
 *   - 读失败（EACCES）：不得当作不存在，保存失败、原件不变；
 *   - 空白文件：正常写入；合法文件：正常合并写入。
 * 四个渠道（讯飞、百智云、MonkeyCode、Marvis）逐一验证。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'

const gate = vi.hoisted(() => ({
  failCopyLeft: 0,
  failReadLeft: 0,
  readCode: 'EACCES',
  path: '',
}))

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    copyFileSync: (src: unknown, dest: unknown) => {
      if (gate.failCopyLeft > 0 && String(dest).includes('.unreadable-')) {
        gate.failCopyLeft -= 1
        throw new Error('injected copy failure')
      }
      return actual.copyFileSync(src as Parameters<typeof actual.copyFileSync>[0], dest as Parameters<typeof actual.copyFileSync>[1])
    },
    readFileSync: (path: unknown, options?: unknown) => {
      if (gate.failReadLeft > 0 && String(path) === gate.path) {
        gate.failReadLeft -= 1
        const e = new Error('injected read denial') as NodeJS.ErrnoException
        e.code = gate.readCode
        throw e
      }
      return actual.readFileSync(path as Parameters<typeof actual.readFileSync>[0], options as Parameters<typeof actual.readFileSync>[1])
    },
  }
})

import { astudioAccountsPath, readAstudioAccounts, saveAstudioAccount } from '../src/astudio-store.ts'
import { baizhiAccountsPath, readBaizhiCredentials, saveBaizhiCredential } from '../src/baizhi-store.ts'
import { monkeycodeAccountsPath, readMonkeycodeCredentials, saveMonkeycodeCredential } from '../src/monkeycode-store.ts'
import { marvisAccountsPath, readMarvisAccounts, saveMarvisAccount } from '../src/marvis-store.ts'

const repoRoot = resolvePath(__dirname, '..')
const CORRUPT = '[{"accountId":"broken"'
const stores = [
  {
    name: '讯飞', path: () => astudioAccountsPath(), save: (n: number) => saveAstudioAccount({ accountId: `a${n}`, bearer: 'b', cookie: '' }),
    read: async () => (await readAstudioAccounts()).length,
  },
  {
    name: '百智云', path: () => baizhiAccountsPath(), save: (n: number) => saveBaizhiCredential({ apiKey: `k${n}` } as never),
    read: async () => (await readBaizhiCredentials()).length,
  },
  {
    name: 'MonkeyCode', path: () => monkeycodeAccountsPath(), save: (n: number) => saveMonkeycodeCredential({ site: `s${n}`, cookie: 'c' } as never),
    read: async () => (await readMonkeycodeCredentials()).length,
  },
  {
    name: 'Marvis', path: () => marvisAccountsPath(), save: (n: number) => saveMarvisAccount({ openid: `o${n}`, accessToken: 't', guid: 'g', loginType: '1', expiresAt: 0 } as never),
    read: async () => (await readMarvisAccounts()).length,
  },
]

let home: string | undefined
beforeEach(() => {
  home = process.env['DSH_HOME']
  const tmp = join(repoRoot, '.tmp')
  mkdirSync(tmp, { recursive: true })
  process.env['DSH_HOME'] = mkdtempSync(join(tmp, 'guard-'))
  gate.failCopyLeft = 0
  gate.failReadLeft = 0
})
afterEach(() => {
  vi.restoreAllMocks()
  if (home === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = home
})

function seed(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content, 'utf8')
}

describe.each(stores)('$name 账号文件的坏档保护', store => {
  it('损坏 + 救援成功：保存成功，原件副本逐字节一致', async () => {
    const path = store.path()
    seed(path, CORRUPT)
    await store.save(1)
    const dir = join(path, '..')
    const copies = readdirSync(dir).filter(f => f.startsWith(`${path.split(/[\\/]/).pop()!}.unreadable-`))
    expect(copies).toHaveLength(1)
    expect(readFileSync(join(dir, copies[0]!)).equals(Buffer.from(CORRUPT))).toBe(true)
    expect(await store.read()).toBe(1)
  })

  it('损坏 + 救援失败：保存失败、原件不变、无新文件', async () => {
    const path = store.path()
    seed(path, CORRUPT)
    gate.failCopyLeft = 1
    await expect(store.save(1)).rejects.toThrow(/救援失败|读取失败/)
    expect(readFileSync(path, 'utf8')).toBe(CORRUPT)
    expect(readdirSync(join(path, '..')).filter(f => f !== path.split(/[\\/]/).pop())).toEqual([])
  })

  it('读失败（EACCES）：不得当作不存在，保存失败、原件不变', async () => {
    const path = store.path()
    seed(path, CORRUPT)
    gate.path = path
    gate.failReadLeft = 1
    gate.readCode = 'EACCES'
    await expect(store.save(1)).rejects.toThrow(/读取失败/)
    expect(readFileSync(path, 'utf8')).toBe(CORRUPT)
  })

  it('空白文件正常写入；合法文件合并写入', async () => {
    const path = store.path()
    seed(path, '   \n')
    await store.save(1)
    expect(await store.read()).toBe(1)
    await store.save(2)
    expect(await store.read()).toBe(2)
  })
})
