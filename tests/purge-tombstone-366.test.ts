/**
 * 「彻底删除」的墓碑在重启、以及显式重新登录前后的行为（#366 复核 B2 / B3 / B6）。
 *
 * 三件事必须同时成立，缺一件这个功能就是坏的：
 *
 *   1. **重启后墓碑仍然生效**，而且本地存储里残留的旧行不会被当成「可恢复」写回去
 *      （`applyIgnored()` 拿到的是整行，不只是 id）；
 *   2. **只清自己的快照**。`workbuddy-desktop.info` 是官方桌面端的 live 凭据，
 *      不是本插件的导入副本，purge 不许碰它；目录读不出来也要如实报告，不能当作空；
 *   3. **显式重新登录可以解封，被动扫描不行**。墓碑挡的是回扫，不是用户自己扫码
 *      重新授权的那一次。
 */
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  WorkBuddyAccountPool,
  snapshotFilesIn,
  snapshotFilesSettled,
  workbuddyAccountId,
  type WorkBuddyCredential,
} from '../src/accounts.ts'
import { accountStorePath, scrubStoredAccount } from '../src/account-store.ts'
import { purgeAccountLocally } from '../src/account-purge.ts'
import {
  PurgedAccountError,
  adoptSignedInAccount,
  ignoredIdsPath,
  readIgnoredAccounts,
  unignoreAccount,
  unpurgeAccount,
} from '../src/ignored.ts'
import { POOL_ACCOUNT_ADOPT_PATH } from '../src/status-paths.ts'
import { registerPoolStatusRoute } from '../src/web-status.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import { adoptSignedInPoolAccount } from '../src/client/ChannelsPage.tsx'

const ROOT = join(import.meta.dirname, '..')

/** 桌面端写出的凭据文档（平铺形态，`parseWorkBuddyAuth` 认）。 */
function desktopCredential(name: string, uin: string): string {
  return JSON.stringify({
    auth: {
      accessToken: `token-${name}`,
      refreshToken: `refresh-${name}`,
      expiresAt: Date.now() + 3_600_000,
      refreshExpiresAt: Date.now() + 86_400_000,
      domain: 'www.workbuddy.cn',
    },
    account: { uid: `uid-${name}`, uin, nickname: name },
  })
}

/** 同一个账号在池内的身份，用来构造「本地存储里残留的旧行」。 */
function credentialOf(name: string, uin: string): WorkBuddyCredential {
  return {
    accessToken: `token-${name}`,
    refreshToken: `refresh-${name}`,
    expiresAtMs: Date.now() + 3_600_000,
    domain: 'www.workbuddy.cn',
    sourcePath: 'memory://stale-row',
    uin,
    uid: `uid-${name}`,
    nickname: name,
  }
}

function makePool(): WorkBuddyAccountPool {
  return new WorkBuddyAccountPool({ authDirs: [], persistent: true, logger: { warn() {} } })
}

/** 每个用例一个全新的 DSH_HOME，互不共享 ignored.json / accounts.json。 */
async function isolateHome(): Promise<{ home: string; stateDir: string }> {
  const home = await mkdtemp(join(tmpdir(), 'xdpool-purge-366-'))
  vi.stubEnv('DSH_HOME', home)
  const stateDir = join(home, '.xdpool')
  await mkdir(stateDir, { recursive: true })
  return { home, stateDir }
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('#366 B2 the tombstone survives a restart', () => {
  it('keeps the purged id out of the pool and never writes a stale store row back', async () => {
    const { stateDir } = await isolateHome()
    await writeFile(join(stateDir, 'aaaaaaaa.info'), desktopCredential('a', '9001'), 'utf8')
    await writeFile(join(stateDir, 'bbbbbbbb.info'), desktopCredential('b', '9002'), 'utf8')
    const pool = makePool()
    const scanned = await pool.scan()
    expect(scanned).toHaveLength(2)
    const doomed = workbuddyAccountId(credentialOf('a', '9001'))
    const keeper = workbuddyAccountId(credentialOf('b', '9002'))
    expect(scanned.map(account => account.id).sort()).toEqual([doomed, keeper].sort())

    pool.applyIgnored([doomed])
    const purged = await purgeAccountLocally(pool, doomed, { label: 'a' })
    expect(purged.removed).toBe(true)
    expect((await readIgnoredAccounts(ignoredIdsPath())).find(entry => entry.id === doomed)?.purgedAt)
      .toBeTruthy()

    /*
      有人把这一行又写回了本地存储：旧版本没清干净，或者另一个进程带着内存里的旧行
      回来。重启之后它绝不能再被当成「可恢复」的忽略行 —— 那等于把刚清掉的明文
      token 放回 accounts.json。
    */
    await writeFile(accountStorePath(), JSON.stringify({
      version: 1,
      accounts: [{ id: doomed, label: 'a', credential: credentialOf('a', '9001'), savedAtMs: Date.now() }],
    }), 'utf8')

    const restarted = makePool()
    restarted.applyIgnored(await readIgnoredAccounts(ignoredIdsPath()))
    expect((await restarted.scan()).map(account => account.id)).toEqual([keeper])

    // 这一轮扫描会落盘（keeper 在），而落盘时不得把墓碑那只一起写回去。
    const disk = JSON.parse(await readFile(accountStorePath(), 'utf8')) as { accounts: { id: string }[] }
    expect(disk.accounts.map(account => account.id)).toEqual([keeper])
  })

  it('ordinary unignore cannot lift a tombstone; after unpurge the row is a plain ignore', async () => {
    const { stateDir } = await isolateHome()
    const snapshot = join(stateDir, 'aaaaaaaa.info')
    await writeFile(snapshot, desktopCredential('a', '9001'), 'utf8')
    const pool = makePool()
    const scanned = await pool.scan()
    const id = scanned[0]!.id
    pool.applyIgnored([id])
    await purgeAccountLocally(pool, id, { label: 'a' })

    await expect(unignoreAccount(id, ignoredIdsPath())).rejects.toBeInstanceOf(PurgedAccountError)
    expect((await readIgnoredAccounts(ignoredIdsPath())).some(entry => entry.id === id)).toBe(true)

    await unpurgeAccount(id, ignoredIdsPath())
    const entries = await readIgnoredAccounts(ignoredIdsPath())
    expect(entries.find(entry => entry.id === id)?.purgedAt).toBeUndefined()

    // 桌面端又写了一份凭据；普通忽略仍然挡着（重启后一样）。
    await writeFile(snapshot, desktopCredential('a', '9001'), 'utf8')
    const restarted = makePool()
    restarted.applyIgnored(entries)
    expect((await restarted.scan()).map(account => account.id)).not.toContain(id)
  })

  it('the CLI and the host hand the pool the whole rows, not bare ids', () => {
    const bin = readFileSync(join(ROOT, 'src', 'bin.ts'), 'utf8')
    const host = readFileSync(join(ROOT, 'src', 'index.ts'), 'utf8')
    // 两条入口必须同语义：少传一次 purgedAt，那个进程里的墓碑就退化成普通忽略。
    expect(bin).toContain('core.pool.applyIgnored(ignored)')
    expect(host).toContain('core.pool.applyIgnored(ignoredAccounts)')
    expect(bin).not.toContain('applyIgnored(ignored.map')
    expect(host).not.toContain('applyIgnored(ignoredAccounts.map')
  })
})

describe('#366 B3 the purge only touches the plugin own snapshots', () => {
  it('leaves the official desktop live credential file alone', async () => {
    const { stateDir } = await isolateHome()
    const live = join(stateDir, 'workbuddy-desktop.info')
    const ours = join(stateDir, 'aaaaaaaa.info')
    await writeFile(live, desktopCredential('a', '9001'), 'utf8')
    await writeFile(ours, desktopCredential('a', '9001'), 'utf8')

    expect(await snapshotFilesIn(stateDir)).toEqual([ours])
    const pool = makePool()
    const scanned = await pool.scan()
    expect(scanned).toHaveLength(1)
    const id = scanned[0]!.id
    pool.applyIgnored([id])
    const result = await purgeAccountLocally(pool, id, { label: 'a' })

    expect(result.deleted).toEqual([ours])
    expect(existsSync(ours)).toBe(false)
    // 这是官方客户端的会话：删了等于把用户登出，而且它下次登录又会写回来。
    expect(existsSync(live)).toBe(true)
    expect(result.unresolved).toEqual([])
  })

  it('treats only ENOENT as "no such directory", and reports the rest', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xdpool-b3-err-'))
    const notADirectory = join(dir, 'not-a-directory')
    await writeFile(notADirectory, 'x', 'utf8')

    // ENOTDIR / EACCES / EPERM 都不能读成「这里什么都没有」。
    expect(await snapshotFilesSettled(notADirectory)).toEqual({ files: [], unresolved: [notADirectory] })
    // 扫描仍然不该被一个坏目录带崩，只是它这里读不到东西。
    expect(await snapshotFilesIn(notADirectory)).toEqual([])
    expect(await scrubStoredAccount(join(notADirectory, 'accounts.json'), 'acc-1'))
      .toEqual({ rewritten: [], unresolved: [notADirectory] })

    // 真的不存在时才是「没有」。
    expect(await snapshotFilesSettled(join(dir, 'missing'))).toEqual({ files: [], unresolved: [] })
    expect(await scrubStoredAccount(join(dir, 'missing', 'accounts.json'), 'acc-1'))
      .toEqual({ rewritten: [], unresolved: [] })
  })
})

describe('#366 B6 an explicit re-login lifts the tombstone, a passive scan does not', () => {
  it('keeps blocking the rescan and readmits only after the explicit adoption', async () => {
    const { stateDir } = await isolateHome()
    const snapshot = join(stateDir, 'aaaaaaaa.info')
    await writeFile(snapshot, desktopCredential('a', '9001'), 'utf8')
    const pool = makePool()
    const id = (await pool.scan())[0]!.id
    pool.applyIgnored([id])
    await purgeAccountLocally(pool, id, { label: 'a' })

    // 被动路径：桌面端后台重写了一份凭据（用户没做任何显式操作）。
    await writeFile(snapshot, desktopCredential('a', '9001'), 'utf8')
    const passive = makePool()
    passive.applyIgnored(await readIgnoredAccounts(ignoredIdsPath()))
    expect((await passive.scan()).map(account => account.id)).not.toContain(id)

    // 显式路径：用户扫码/导入同一个账号，登录回调解封。
    expect(await adoptSignedInAccount(id, ignoredIdsPath()))
      .toEqual({ readmitted: true, hadTombstone: true })
    const entries = await readIgnoredAccounts(ignoredIdsPath())
    expect(entries.some(entry => entry.id === id)).toBe(false)

    const explicit = makePool()
    explicit.applyIgnored(entries)
    expect((await explicit.scan()).map(account => account.id)).toContain(id)
  })

  it('is a no-op when the account was never ignored', async () => {
    await isolateHome()
    expect(await adoptSignedInAccount('never-ignored', ignoredIdsPath()))
      .toEqual({ readmitted: false, hadTombstone: false })
  })
})

/** 挂载真实路由表，替换掉写盘那一半，只测路由契约。 */
function mountStatusRoutes(overrides: Partial<Parameters<typeof registerPoolStatusRoute>[1]> = {}): Map<string, unknown> {
  const routes = new Map<string, unknown>()
  const ctx = {
    effect(fn: () => unknown) {
      fn()
      return () => {}
    },
    webServer: {
      register(entry: { path: string }) {
        routes.set(entry.path, (entry as unknown as { handler: unknown }).handler)
        return () => { routes.delete(entry.path) }
      },
    },
  }
  const pool = new WorkBuddyAccountPool({ authDirs: [], logger: { warn() {} } })
  registerPoolStatusRoute(ctx as never, {
    pool,
    catalogs: { cn: new WorkBuddyCatalog(), global: new WorkBuddyCatalog() },
    client: new WorkBuddyUpstreamClient(),
    ...overrides,
  })
  return routes
}

function jsonRes(): { status: number; body: unknown; writeHead(status: number): void; end(payload: string): void } {
  return {
    status: 0,
    body: undefined,
    writeHead(status: number) { this.status = status },
    end(payload: string) { this.body = JSON.parse(payload) },
  }
}

function postReq(body: unknown, origin = 'http://localhost:3000'): unknown {
  const req = {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    on(event: string, listener: (arg?: unknown) => void) {
      if (event === 'data') setTimeout(() => { listener(Buffer.from(JSON.stringify(body), 'utf8')) }, 0)
      if (event === 'end') setTimeout(() => { listener() }, 1)
      return req
    },
    destroy() {},
  }
  return req
}

describe('#366 B6 the adopt route', () => {
  it('passes the pack sign-in id to the host and reports what happened', async () => {
    const calls: [string, string][] = []
    const routes = mountStatusRoutes({
      adoptSignedInAccount: (provider, accountId) => {
        calls.push([provider, accountId])
        return { adopted: true, accountId: 'pool-acc-1', hadTombstone: true }
      },
    })
    const handler = routes.get(POOL_ACCOUNT_ADOPT_PATH) as (req: unknown, res: unknown) => Promise<void>
    const res = jsonRes()
    await handler(postReq({ provider: 'buddy', accountId: 'pack-acc-1' }), res)
    expect(res.status).toBe(200)
    expect(calls).toEqual([['buddy', 'pack-acc-1']])
    expect(res.body).toMatchObject({ ok: true, adopted: true, accountId: 'pool-acc-1', hadTombstone: true })
  })

  it('refuses anything that could clear the wrong account', async () => {
    const routes = mountStatusRoutes({ adoptSignedInAccount: () => ({ adopted: true }) })
    const handler = routes.get(POOL_ACCOUNT_ADOPT_PATH) as (req: unknown, res: unknown) => Promise<void>

    const getRes = jsonRes()
    await handler({ method: 'GET', headers: { origin: 'http://localhost:3000' }, on() {}, destroy() {} }, getRes)
    expect(getRes.status).toBe(405)

    const foreignRes = jsonRes()
    await handler(postReq({ provider: 'buddy', accountId: 'x' }, 'http://192.168.1.50:3000'), foreignRes)
    expect(foreignRes.status).toBe(403)

    const wrongProvider = jsonRes()
    await handler(postReq({ provider: 'trae', accountId: 'x' }), wrongProvider)
    expect(wrongProvider.status).toBe(400)

    const noId = jsonRes()
    await handler(postReq({ provider: 'buddy', accountId: '' }), noId)
    expect(noId.status).toBe(400)
  })

  it('answers 503 instead of pretending when the host did not wire it', async () => {
    const routes = mountStatusRoutes()
    const handler = routes.get(POOL_ACCOUNT_ADOPT_PATH) as (req: unknown, res: unknown) => Promise<void>
    const res = jsonRes()
    await handler(postReq({ provider: 'buddy', accountId: 'pack-1' }), res)
    expect(res.status).toBe(503)
  })
})

describe('#366 B6 the card side', () => {
  it('posts the pack sign-in id for a lane channel and stays quiet for the others', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      return new Response(JSON.stringify({ ok: true, adopted: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    await expect(adoptSignedInPoolAccount('buddy', 'pack-1', fetchImpl)).resolves.toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(POOL_ACCOUNT_ADOPT_PATH)
    expect(calls[0]!.init?.method).toBe('POST')
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ provider: 'buddy', accountId: 'pack-1' })

    // 不是这两条 lane 的渠道：账号不在这个池子里，一个请求都不发。
    await expect(adoptSignedInPoolAccount('trae', 'acc-1', fetchImpl)).resolves.toBe(false)
    expect(calls).toHaveLength(1)
  })
})
