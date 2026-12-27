/**
 * #287：「移出池子」之后必须有回程票。
 *
 * 3.x 的账号池页把 2.x 的「已移除」清单弄丢了，于是把 WorkBuddy 账号点掉就
 * 再也加不回来。后端一直把清单放在 status 文档的 `ignored` 里、`unignore`
 * 路由也一直存在，缺的是页面。这些用例锁住三件事：
 *
 *   1. 清单按 lane 过滤，老记录（没有 region）两条 lane 都显示；
 *   2. 恢复只走插件路由 `POST /dsh-xdpool/accounts/ignored`，成功/失败都有话说；
 *   3. 区块只用设计稿已有的类名，桌面与手机同一套结构。
 *
 * 全部是模拟数据与假 fetch：不接触真实账号、凭据或调度。
 */
import type { ReactElement, ReactNode } from 'react'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  IgnoredAccountsPanel,
  ignoredAgeText,
  ignoredRowsForRegion,
  purgeIgnoredAccountRequest,
  restoreIgnoredAccount,
} from '../src/client/ignored-accounts.tsx'
import { readLaneAccounts } from '../src/client/lane-helpers.ts'
import { POOL_ACCOUNT_IGNORE_PATH, POOL_ACCOUNT_PURGE_PATH } from '../src/status-paths.ts'
import {
  ignoreAccount,
  ignoredIdsPath,
  PurgedAccountError,
  purgeIgnoredAccount,
  readIgnoredAccounts,
  unignoreAccount,
  unpurgeAccount,
  writeIgnoredAccounts,
} from '../src/ignored.ts'
import { purgeAccountLocally } from '../src/account-purge.ts'
import { WorkBuddyAccountPool, workbuddyAccountId } from '../src/accounts.ts'
import { accountStorePath, snapshotDirPath } from '../src/account-store.ts'

const ROOT = join(import.meta.dirname, '..')
const section = readFileSync(join(ROOT, 'src', 'client', 'ChannelPoolSection.tsx'), 'utf8')
const laneHelpers = readFileSync(join(ROOT, 'src', 'client', 'lane-helpers.ts'), 'utf8')
const locales = readFileSync(join(ROOT, 'src', 'client', 'locales.ts'), 'utf8')
const ignoredAccounts = readFileSync(join(ROOT, 'src', 'client', 'ignored-accounts.tsx'), 'utf8')

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const ROWS = [
  { id: 'pool-cn-1', label: '国内号', ignoredAt: '2026-12-20T10:00:00.000Z', region: 'cn' as const },
  { id: 'pool-gl-1', label: '国际号', ignoredAt: '2026-12-01T10:00:00.000Z', region: 'global' as const },
  { id: 'legacy-1', label: '老记录', ignoredAt: '' },
] as const

/**
 * 不引入 react-dom 的「渲染」：组件是纯函数，直接调用它拿到元素树再遍历。
 *
 * 这样断言的是真实的组件输出（类名、按钮、禁用态、文案），而不是对源码做
 * 字符串匹配；仓库没有 react-dom 开发依赖，为了几条用例加一个宿主侧包不值。
 */
function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf((node as ReactElement<{ children?: ReactNode }>).props.children)
}

function findAll(
  node: ReactNode,
  predicate: (element: ReactElement<Record<string, unknown>>) => boolean,
  out: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  const element = node as ReactElement<Record<string, unknown> & { children?: ReactNode }>
  if (predicate(element)) out.push(element)
  findAll(element.props.children, predicate, out)
  return out
}

describe('#287 the removed list is lane-scoped without hiding legacy rows', () => {
  it('keeps this lane and every row that never recorded a region', () => {
    expect(ignoredRowsForRegion(ROWS, 'cn').map(row => row.id)).toEqual(['pool-cn-1', 'legacy-1'])
    expect(ignoredRowsForRegion(ROWS, 'global').map(row => row.id)).toEqual(['pool-gl-1', 'legacy-1'])
  })

  it('shows everything when the caller has no region, and nothing for a missing list', () => {
    expect(ignoredRowsForRegion(ROWS, undefined)).toHaveLength(3)
    expect(ignoredRowsForRegion(undefined, 'cn')).toEqual([])
    expect(ignoredRowsForRegion([], 'cn')).toEqual([])
  })

  it('reads the lane status document and forwards the ignored list', async () => {
    const fetchStub = vi.fn(async () => jsonResponse({
      ok: true,
      accounts: [{ id: 'pool-cn-1', label: '国内号' }],
      selection: { enabledModelIds: [] },
      ignored: [
        { id: 'pool-cn-2', label: '移出的国内号', ignoredAt: '2026-12-20T10:00:00.000Z', region: 'cn' },
        { id: 'pool-gl-2', label: '移出的国际号', ignoredAt: '2026-12-20T10:00:00.000Z', region: 'global' },
        { id: 'legacy-2', label: '老记录', ignoredAt: '' },
      ],
    }))
    vi.stubGlobal('fetch', fetchStub)
    try {
      const cn = await readLaneAccounts('cn')
      expect(cn.ok).toBe(true)
      if (!cn.ok) return
      expect(cn.value.ignored.map(row => row.id)).toEqual(['pool-cn-2', 'legacy-2'])
      const global = await readLaneAccounts('global')
      expect(global.ok).toBe(true)
      if (!global.ok) return
      expect(global.value.ignored.map(row => row.id)).toEqual(['pool-gl-2', 'legacy-2'])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('#287 relative age never invents a date', () => {
  const now = Date.parse('2026-12-21T12:00:00.000Z')

  it('speaks in days, and admits when the stamp is missing', () => {
    expect(ignoredAgeText('2026-12-21T08:00:00.000Z', now)).toBe('今天移出')
    expect(ignoredAgeText('2026-12-20T08:00:00.000Z', now)).toBe('昨天移出')
    expect(ignoredAgeText('2026-12-18T08:00:00.000Z', now)).toBe('3 天前移出')
    expect(ignoredAgeText('2026-10-21T08:00:00.000Z', now)).toBe('2 个月前移出')
    expect(ignoredAgeText('', now)).toBe('移出时间未知')
    expect(ignoredAgeText(undefined, now)).toBe('移出时间未知')
    expect(ignoredAgeText('not-a-date', now)).toBe('移出时间未知')
  })
})

describe('#287 restoring one account goes through the plugin route', () => {
  it('POSTs accountId with ignored:false and reports success', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      return jsonResponse({ ok: true, accountId: 'pool-cn-1', ignored: false })
    }) as unknown as typeof fetch
    await expect(restoreIgnoredAccount('pool-cn-1', fetchImpl)).resolves.toEqual({
      ok: true,
      restored: true,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(POOL_ACCOUNT_IGNORE_PATH)
    expect(calls[0]!.init?.method).toBe('POST')
    expect(calls[0]!.init?.credentials).toBe('same-origin')
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ accountId: 'pool-cn-1', ignored: false })
  })

  it('surfaces the route wording, the status code and transport failures', async () => {
    const attempt = (body: unknown, status = 200) => restoreIgnoredAccount(
      'pool-cn-1',
      (async () => jsonResponse(body, status)) as unknown as typeof fetch,
    )
    await expect(attempt({ error: 'invalid account ignore payload' }, 400)).resolves.toEqual({
      ok: false,
      message: 'invalid account ignore payload',
    })
    await expect(attempt({}, 503)).resolves.toEqual({ ok: false, message: 'HTTP 503' })
    const failing = (async () => { throw new Error('network down') }) as unknown as typeof fetch
    await expect(restoreIgnoredAccount('pool-cn-1', failing)).resolves.toEqual({
      ok: false,
      message: 'network down',
    })
  })

  it('refuses to call a 200 a success when the account did not return', async () => {
    const attempt = (body: unknown) => restoreIgnoredAccount(
      'pool-cn-1',
      (async () => jsonResponse(body)) as unknown as typeof fetch,
    )
    await expect(attempt({
      ok: true,
      restored: false,
      error: '账号已从忽略清单移除，但扫描后仍未回到账号池',
    })).resolves.toEqual({
      ok: false,
      message: '账号已从忽略清单移除，但扫描后仍未回到账号池',
    })
    // A route that only says `ok: false` is a failure too, with a fallback.
    const bare = await attempt({ ok: false })
    expect(bare.ok).toBe(false)
    if (!bare.ok) expect(bare.message).toContain('重新登录或重新导入')
  })

  it('refuses a blank id before any request', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    for (const accountId of ['', '   ']) {
      const result = await restoreIgnoredAccount(accountId, fetchImpl)
      expect(result.ok).toBe(false)
    }
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('#287 the panel is a real component with the design vocabulary', () => {
  const render = (props: {
    rows: readonly { id: string; label: string; ignoredAt: string }[]
    busyId?: string
  }): ReactElement | null => IgnoredAccountsPanel({
    rows: props.rows,
    ...props.busyId === undefined ? {} : { busyId: props.busyId },
    onRestore: () => {},
  })

  it('renders one card per removal with a restore button', () => {
    const tree = render({ rows: ROWS })
    expect(tree).not.toBeNull()
    const text = textOf(tree)
    expect(text).toContain('已移出的账号')
    expect(text).toContain('国内号')
    expect(text).toContain('国际号')
    expect(text).toContain('已移出')
    expect(text).toContain('恢复')
    const buttons = findAll(tree, element => element.type === 'button')
    expect(buttons).toHaveLength(3)
    expect(buttons.every(button => button.props.className === 'tiny')).toBe(true)
    // 设计稿已有的类名：同一套 .sec / .accts / .acct 结构，没有新布局类。
    expect(findAll(tree, element => element.type === 'section')[0]?.props.className).toBe('sec ic-sec')
    expect(findAll(tree, element => element.props.className === 'accts ic-accts')).toHaveLength(1)
    expect(findAll(tree, element => element.props.className === 'acct ic-acct')).toHaveLength(3)
    for (const element of findAll(tree, () => true)) {
      expect(String(element.props.className ?? '')).not.toMatch(/xdp-/u)
    }
  })

  it('disables every restore while one is in flight, and only that row says 恢复中', () => {
    const tree = render({ rows: ROWS, busyId: 'pool-cn-1' })
    const buttons = findAll(tree, element => element.type === 'button')
    expect(buttons).toHaveLength(3)
    expect(buttons.every(button => button.props.disabled === true)).toBe(true)
    const busy = findAll(tree, element => element.props['aria-busy'] === true)
    expect(busy).toHaveLength(1)
    // 同一行两处：时间行 + 按钮文案。
    expect(textOf(tree).match(/恢复中…/gu)).toHaveLength(2)
  })

  it('draws nothing when nobody was removed', () => {
    expect(render({ rows: [] })).toBeNull()
  })
})

describe('#287 the page wires the panel to the delete it undoes', () => {
  it('reads the lane list from the entry and offers restore', () => {
    expect(section).toContain('IgnoredAccountsPanel')
    expect(section).toContain('ignoredRowsForRegion(chosenEntry.ignored, laneRegionOf(channel.id))')
    expect(section).toContain('onRestore={(accountId) => { void restoreIgnored(channel.id, accountId) }}')
    expect(section).toContain("const result = await restoreIgnoredAccount(accountId)")
    // The HTTP 200 is followed by a load-backed check: the account must really
    // be visible in this lane before the page says "restored" (#287).
    expect(section).toContain('const visible = loaded !== undefined && accountListedInAnyRegion(loaded, accountId)')
    expect(section).not.toContain('loaded ?? poolSnapshot?.entries')
  })

  it('tells the reader where the removed account went', () => {
    expect(section).toContain('已移除账号，可在「已移出的账号」里恢复')
    expect(section).toContain('可在「已移出的账号」里恢复')
    // #287 的移出提示必须说明「桌面端重登不会自动回池」，否则用户会以为
    // 重新登录就能把账号带回来，从而找不到恢复入口。
    expect(section).toContain('桌面端重登不会自动回池')
    expect(locales).toContain('桌面端重登不会自动回池')
    expect(ignoredAccounts).toContain('桌面端重登不会自动回池')
    expect(locales).toContain('A desktop sign-in does not put the account back automatically')
  })

  it('carries the region through the ignore store and both locales', () => {
    expect(laneHelpers).toContain("status.value as PoolWebStatus | undefined)?.ignored")
    for (const key of ['row.ignoredTitle', 'row.ignoredState', 'row.ignoredRestore']) {
      expect(locales.match(new RegExp(`'${key.replace('.', '\\.')}':`, 'gu'))).toHaveLength(2)
    }
  })

  it('never promises a restore that does not need the credential again', () => {
    expect(ignoredAccounts).not.toContain('不需要重新登录')
    expect(locales).not.toMatch(/no new sign-in needed/iu)
    expect(locales).toContain('需要重新登录或重新导入')
  })
})

describe('#287 the ignore list round-trips its lane', () => {
  it('keeps the recorded region and tolerates a file written before it existed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xdpool-ignored-287-'))
    const path = join(dir, 'ignored.json')
    try {
      await writeIgnoredAccounts([
        { id: 'cn-1', label: '国内号', ignoredAt: '2026-12-20T10:00:00.000Z', region: 'cn' },
      ], path)
      expect(await readIgnoredAccounts(path)).toEqual([
        { id: 'cn-1', label: '国内号', ignoredAt: '2026-12-20T10:00:00.000Z', region: 'cn' },
      ])
      // 3.5.6 及更早写出的文件没有 region：读出来仍然是一条可用记录。
      await writeFile(path, JSON.stringify({
        version: 1,
        accounts: [{ id: 'old-1', label: '老记录', ignoredAt: '2026-01-01T00:00:00.000Z' }],
      }), 'utf8')
      expect(await readIgnoredAccounts(path)).toEqual([
        { id: 'old-1', label: '老记录', ignoredAt: '2026-01-01T00:00:00.000Z' },
      ])
      // 坏 region 值不阻塞读取，只是没有归属。
      await writeFile(path, JSON.stringify({
        version: 1,
        accounts: [{ id: 'bad-1', label: '坏区域', ignoredAt: '', region: 'mars' }],
      }), 'utf8')
      expect(await readIgnoredAccounts(path)).toEqual([{ id: 'bad-1', label: '坏区域', ignoredAt: '' }])
      expect(JSON.parse(await readFile(path, 'utf8'))).toBeTruthy()
    } finally {
      // Deliberately no deletion: repository policy forbids permanent removal,
      // including test cleanup. The unique temp directory is left for the OS.
    }
  })
})

describe('#287 an ignored record survives the next scan', () => {
  it('restores an account that exists only in accounts.json', async () => {
    /*
     * The reported failure: the account lives ONLY in the durable store (its
     * desktop file is gone). Ignoring it used to make the next scan rewrite the
     * store without it, so un-ignoring answered 200 while both lists were
     * empty. This drives the real pool: scan -> ignore -> scan -> unignore ->
     * scan, with a fresh DSH_HOME so no user data is involved.
     */
    const home = await mkdtemp(join(tmpdir(), 'xdpool-ignored-home-287-'))
    vi.stubEnv('DSH_HOME', home)
    try {
      const stateDir = join(home, '.xdpool')
      await mkdir(stateDir, { recursive: true })
      const storePath = accountStorePath()
      expect(storePath.startsWith(home)).toBe(true)
      expect(snapshotDirPath().startsWith(home)).toBe(true)
      const credential = {
        accessToken: 'store-only-access',
        refreshToken: 'store-only-refresh',
        expiresAtMs: Date.now() + 3_600_000,
        domain: 'www.workbuddy.cn',
        sourcePath: 'memory://only-copy',
        uin: '123456789',
        uid: 'uid-store-only',
        nickname: '仅存储账号',
      }
      const id = workbuddyAccountId(credential)
      await writeFile(storePath, JSON.stringify({
        version: 1,
        accounts: [{ id, label: '仅存储账号', credential, savedAtMs: Date.now() }],
      }), 'utf8')
      const authDir = join(home, 'empty-auth')
      await mkdir(authDir, { recursive: true })
      const pool = new WorkBuddyAccountPool({
        authDirs: [authDir],
        persistent: true,
        logger: { warn() {} },
      })

      expect((await pool.scan()).map(account => account.id)).toContain(id)

      pool.applyIgnored([id])
      expect((await pool.scan()).map(account => account.id)).not.toContain(id)
      // The decisive assertion: the credential record is still there.
      const afterIgnore = JSON.parse(await readFile(storePath, 'utf8')) as {
        accounts: { id: string; credential: { accessToken: string } }[]
      }
      expect(afterIgnore.accounts.map(account => account.id)).toContain(id)
      expect(afterIgnore.accounts.find(account => account.id === id)?.credential.accessToken)
        .toBe('store-only-access')

      pool.applyIgnored([])
      expect((await pool.scan()).map(account => account.id)).toContain(id)
      expect(pool.list().find(account => account.id === id)?.credential.accessToken)
        .toBe('store-only-access')
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

/** 桌面端写出的凭据文档（平铺形态，`parseWorkBuddyAuth` 认）。 */
function desktopCredential(name: string): string {
  return JSON.stringify({
    auth: {
      accessToken: `token-${name}`,
      refreshToken: `refresh-${name}`,
      expiresAt: Date.now() + 3_600_000,
      refreshExpiresAt: Date.now() + 86_400_000,
      domain: 'www.workbuddy.cn',
    },
    account: { uid: `uid-${name}`, uin: `uin-${name}`, nickname: name },
  })
}

describe('#purge the tombstone survives every write', () => {
  it('keeps purgedAt through normalize() and every read-modify-write', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xdpool-purge-flag-'))
    const path = join(dir, 'ignored.json')
    try {
      const row = {
        id: 'gone-1',
        label: '已删',
        ignoredAt: '2026-12-20T10:00:00.000Z',
        region: 'cn' as const,
        purgedAt: '2026-12-21T10:00:00.000Z',
      }
      await writeIgnoredAccounts([row], path)
      expect(await readIgnoredAccounts(path)).toEqual([row])

      /*
        The decisive case: a later write that has nothing to do with this account.
        If `normalize()` dropped `purgedAt`, this would silently un-blacklist the
        account — and nobody would notice until it reappeared in the pool.
      */
      await ignoreAccount({ id: 'other-1', label: '另一个' }, path)
      expect((await readIgnoredAccounts(path)).find(entry => entry.id === 'gone-1'))
        .toEqual(row)
    } finally {
      // 仓库政策禁止永久删除（含测试清理），临时目录留给系统。
    }
  })
})

describe('#purge clears the machine, not just the pool', () => {
  it('erases the store generations and the plugin snapshot, and blocks the next scan', async () => {
    const home = await mkdtemp(join(tmpdir(), 'xdpool-purge-home-'))
    vi.stubEnv('DSH_HOME', home)
    try {
      const stateDir = join(home, '.xdpool')
      await mkdir(stateDir, { recursive: true })
      /*
        插件自己的快照命名规则是 `<md5 前 8 位>.info`（`bin.ts` 的 `snapshotPath`）。
        这里以前用的是 `workbuddy-desktop.purge.info` —— 那不是本插件写出来的名字，
        而 `workbuddy-desktop.info` 恰是官方桌面端的 live 凭据，purge 不该碰它
        （#366 B3）。
      */
      const snapshot = join(stateDir, 'a1b2c3d4.info')
      await writeFile(snapshot, desktopCredential('purge'), 'utf8')
      const authDir = join(home, 'empty-auth')
      await mkdir(authDir, { recursive: true })
      const pool = new WorkBuddyAccountPool({
        authDirs: [authDir],
        persistent: true,
        logger: { warn() {} },
      })

      const scanned = await pool.scan()
      expect(scanned).toHaveLength(1)
      const id = scanned[0]!.id
      expect(id).toBe(workbuddyAccountId({ uin: 'uin-purge', nickname: 'purge' }))

      // 第一步「移出」；第二步「彻底删除」。
      pool.applyIgnored([id])
      expect((await pool.scan()).map(account => account.id)).not.toContain(id)
      const ignoredPath = ignoredIdsPath()
      await purgeIgnoredAccount({ id, label: 'purge' }, ignoredPath)

      const result = await purgeAccountLocally(pool, id, { label: 'purge' })
      expect(result.removed).toBe(true)
      expect(result.deleted).toContain(snapshot)
      expect(existsSync(snapshot)).toBe(false)
      expect(result.unresolved).toEqual([])
      expect(pool.list().map(account => account.id)).not.toContain(id)

      // 墓碑还在，而且带着时间戳。
      expect((await readIgnoredAccounts(ignoredPath)).find(entry => entry.id === id)?.purgedAt)
        .toBeTruthy()

      // 正本与上一代都不再有这一行（凭据是明文 token，只清正本等于没清）。
      const store = JSON.parse(await readFile(accountStorePath(), 'utf8')) as { accounts: { id: string }[] }
      expect(store.accounts.map(account => account.id)).not.toContain(id)
      if (existsSync(`${accountStorePath()}.bak`)) {
        const backup = JSON.parse(await readFile(`${accountStorePath()}.bak`, 'utf8')) as { accounts: { id: string }[] }
        expect(backup.accounts.map(account => account.id)).not.toContain(id)
      }

      /*
        桌面端那边重新登录一次，.info 又出现了：墓碑必须挡住它，否则「彻底删除」
        只是把账号从这一屏藏起来，下一次扫描又回来 —— 这正是用户报的那个现象。
      */
      await writeFile(snapshot, desktopCredential('purge'), 'utf8')
      const revived = new WorkBuddyAccountPool({
        authDirs: [authDir],
        persistent: true,
        logger: { warn() {} },
      })
      revived.applyIgnored(await readIgnoredAccounts(ignoredPath))
      expect((await revived.scan()).map(account => account.id)).not.toContain(id)

      // 普通「恢复」不能顺手解除墓碑，也不能悄悄把账号带回来。
      await expect(unignoreAccount(id, ignoredPath)).rejects.toBeInstanceOf(PurgedAccountError)
      expect((await readIgnoredAccounts(ignoredPath)).some(entry => entry.id === id)).toBe(true)

      // 显式解除墓碑之后，恢复这条路才通（凭据已不在，实际使用要重新登录）。
      await unpurgeAccount(id, ignoredPath)
      expect((await readIgnoredAccounts(ignoredPath)).find(entry => entry.id === id)?.purgedAt)
        .toBeUndefined()
      await unignoreAccount(id, ignoredPath)
      expect((await readIgnoredAccounts(ignoredPath)).some(entry => entry.id === id)).toBe(false)
      // 真链路里 `setAccountIgnored` 写完清单会 `refreshIgnored()` 再 `scan()`。
      revived.applyIgnored([])
      expect((await revived.scan()).map(account => account.id)).toContain(id)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('#purge the route answers honestly', () => {
  it('POSTs the id and reports the files it deliberately left alone', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      return jsonResponse({
        ok: true,
        purged: true,
        note: '已从本地彻底移除；如需撤销服务端登录态，请在官方 WorkBuddy 客户端退出登录。',
        unresolved: ['C:/left/behind.info', 7],
      })
    }) as unknown as typeof fetch
    const result = await purgeIgnoredAccountRequest('pool-cn-1', fetchImpl)
    expect(result).toEqual({
      ok: true,
      note: '已从本地彻底移除；如需撤销服务端登录态，请在官方 WorkBuddy 客户端退出登录。',
      unresolved: ['C:/left/behind.info'],
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(POOL_ACCOUNT_PURGE_PATH)
    expect(calls[0]!.init?.method).toBe('POST')
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ accountId: 'pool-cn-1' })
  })

  it('refuses to call a 200 a deletion when the route did not say purged', async () => {
    const attempt = (body: unknown, status = 200) => purgeIgnoredAccountRequest(
      'pool-cn-1',
      (async () => jsonResponse(body, status)) as unknown as typeof fetch,
    )
    await expect(attempt({ ok: true })).resolves.toEqual({ ok: false, message: 'HTTP 200' })
    await expect(attempt({ ok: false, error: 'unknown account' }, 404)).resolves.toEqual({
      ok: false,
      message: 'unknown account',
    })
    const failing = (async () => { throw new Error('network down') }) as unknown as typeof fetch
    await expect(purgeIgnoredAccountRequest('pool-cn-1', failing)).resolves.toEqual({
      ok: false,
      message: 'network down',
    })
  })

  it('refuses a blank id before any request', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    await expect(purgeIgnoredAccountRequest('   ', fetchImpl)).resolves.toEqual({
      ok: false,
      message: '账号身份缺失，已拒绝删除',
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('#purge the panel offers a two-step delete and hides tombstones', () => {
  const withPurge = (props: {
    rows: readonly { id: string; label: string; ignoredAt: string }[]
    armedId?: string
  }): ReactElement | null => IgnoredAccountsPanel({
    rows: props.rows,
    onRestore: () => {},
    onPurge: () => {},
    ...props.armedId === undefined ? {} : { armedId: props.armedId },
  })

  it('hides purged rows without forgetting them', () => {
    const rows = [
      ...ROWS,
      {
        id: 'gone-1',
        label: '已彻底删除',
        ignoredAt: '2026-12-20T10:00:00.000Z',
        purgedAt: '2026-12-21T10:00:00.000Z',
      },
    ]
    expect(ignoredRowsForRegion(rows, 'cn').map(row => row.id)).not.toContain('gone-1')
    expect(ignoredRowsForRegion(rows, undefined).map(row => row.id)).not.toContain('gone-1')
  })

  it('draws restore and delete side by side, in the existing vocabulary', () => {
    const tree = withPurge({ rows: ROWS })
    const buttons = findAll(tree, element => element.type === 'button')
    expect(buttons).toHaveLength(6)
    expect(buttons.every(button => button.props.className === 'tiny')).toBe(true)
    expect(textOf(tree)).toContain('彻底删除')
    expect(textOf(tree)).toContain('不影响官方客户端的登录态')
    for (const element of findAll(tree, () => true)) {
      expect(String(element.props.className ?? '')).not.toMatch(/xdp-/u)
    }
  })

  it('arms one row at a time instead of deleting on the first click', () => {
    const tree = withPurge({ rows: ROWS, armedId: 'pool-cn-1' })
    expect(textOf(tree)).toContain('确认删除')
    const armed = findAll(tree, element => element.props['data-armed'] === 'true')
    expect(armed).toHaveLength(1)
  })
})
