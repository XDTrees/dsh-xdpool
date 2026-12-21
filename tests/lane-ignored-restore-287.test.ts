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
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  IgnoredAccountsPanel,
  ignoredAgeText,
  ignoredRowsForRegion,
  restoreIgnoredAccount,
} from '../src/client/ignored-accounts.tsx'
import { readLaneAccounts } from '../src/client/lane-helpers.ts'
import { POOL_ACCOUNT_IGNORE_PATH } from '../src/status-paths.ts'
import { readIgnoredAccounts, writeIgnoredAccounts } from '../src/ignored.ts'

const ROOT = join(import.meta.dirname, '..')
const section = readFileSync(join(ROOT, 'src', 'client', 'ChannelPoolSection.tsx'), 'utf8')
const laneHelpers = readFileSync(join(ROOT, 'src', 'client', 'lane-helpers.ts'), 'utf8')
const locales = readFileSync(join(ROOT, 'src', 'client', 'locales.ts'), 'utf8')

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
    await expect(restoreIgnoredAccount('pool-cn-1', fetchImpl)).resolves.toEqual({ ok: true })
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
    expect(section).toContain('onRestore={(accountId) => { void restoreIgnored(accountId) }}')
    expect(section).toContain("const result = await restoreIgnoredAccount(accountId)")
  })

  it('tells the reader where the removed account went', () => {
    expect(section).toContain('已移除账号，可在「已移出的账号」里恢复')
    expect(section).toContain('可在「已移出的账号」里恢复')
  })

  it('carries the region through the ignore store and both locales', () => {
    expect(laneHelpers).toContain("status.value as PoolWebStatus | undefined)?.ignored")
    for (const key of ['row.ignoredTitle', 'row.ignoredState', 'row.ignoredRestore']) {
      expect(locales.match(new RegExp(`'${key.replace('.', '\\.')}':`, 'gu'))).toHaveLength(2)
    }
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
      await rm(dir, { recursive: true, force: true })
    }
  })
})
