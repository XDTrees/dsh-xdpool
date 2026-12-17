/**
 * R8b：接口文档与实际注册对齐。
 *
 * 两类核对：
 *   1. 运行时注册的通用路由（状态、会话、用量、模式）每条都要在 docs/API.md 中出现；
 *   2. `src/status-paths.ts` 里每个账号渠道的每条子路径，都要在文档 5.1 的清单表里出现。
 *
 * 复审修正（实机验收报告）：
 *   - 渠道前缀曾写成 `/plugins/dsh-xdpool/`，实际是 `/dsh-xdpool/`；
 *   - 文档曾遗漏 travel / compensation 两个自动化任务与若干子路径。
 *   这里同时加一条“禁止再写错前缀”的断言，避免同类回归。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import { registerPoolStatusRoute } from '../src/web-status.ts'
import { registerSessionRoute } from '../src/session-route-handler.ts'
import { registerChannelUsageRoute } from '../src/channel-usage-route.ts'
import { POOL_MODE_PATH } from '../src/status-paths.ts'

const docs = readFileSync(new URL('../docs/API.md', import.meta.url), 'utf8')
const statusPathsSource = readFileSync(new URL('../src/status-paths.ts', import.meta.url), 'utf8')

/** 账号渠道（不含 Magpie 控制面代理）。 */
const ACCOUNT_CHANNELS = [
  'accio', 'astudio', 'autoclaw', 'autoclaw-cn', 'baizhi', 'doubao',
  'magicrew', 'magicrew-intl', 'marvis', 'monkeycode', 'monkeycode-intl',
] as const

function collectRuntimeRoutes(): Map<string, string> {
  const paths = new Map<string, string>()
  const ctxOf = (owner: string) => ({
    effect(fn: () => unknown) { return fn() },
    webServer: {
      register(route: { path: string }) {
        paths.set(route.path, `${owner}:${route.path}`)
        return () => {}
      },
    },
  })
  registerPoolStatusRoute(ctxOf('status') as never, {
    pool: { list: () => [] } as never,
    catalogs: { cn: new WorkBuddyCatalog(), global: new WorkBuddyCatalog() },
    client: new WorkBuddyUpstreamClient(),
  } as never)
  registerSessionRoute(ctxOf('session') as never, { book: () => undefined })
  registerChannelUsageRoute(ctxOf('usage') as never, { pool: () => 'priority' })
  ctxOf('mode').webServer.register({ path: POOL_MODE_PATH })
  return paths
}

/** 从 status-paths.ts 提取每个账号渠道的子路径集合。 */
function declaredChannelSubpaths(): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>()
  for (const channel of ACCOUNT_CHANNELS) {
    const pattern = new RegExp(`'/dsh-xdpool/${channel}/([a-z0-9-]+)'`, 'gu')
    const subs = new Set([...statusPathsSource.matchAll(pattern)].map(match => match[1]!))
    result.set(channel, subs)
  }
  return result
}

/** 解析文档 5.1 的清单表：渠道 → 子路径集合。 */
function documentedChannelSubpaths(): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>()
  // 文档可能以 CRLF 检出：先归一化，否则行尾的 \r 会让 `$` 匹配失败
  for (const line of docs.replace(/\r\n/gu, '\n').split('\n')) {
    const match = /^\| `([a-z0-9-]+)` \| (.+) \|$/u.exec(line)
    if (match === null) continue
    const subs = new Set([...match[2]!.matchAll(/`\/([a-z0-9-]+)`/gu)].map(m => m[1]!))
    if (subs.size > 0) result.set(match[1]!, subs)
  }
  return result
}

describe('接口文档覆盖实际注册的路由（R8b）', () => {
  it('运行时注册的通用路由都在 docs/API.md 中列出', () => {
    const paths = collectRuntimeRoutes()
    expect(paths.size).toBeGreaterThan(30)
    // 文档按约定省略 /dsh-xdpool 前缀（见文档第 0 节），这里按同一写法比对
    const documented = new Set([...docs.matchAll(/`\/[a-z0-9/_-]+/gu)].map(match => match[0].slice(1)))
    const missing = [...paths.keys()]
      .map(path => path.replace(/^\/dsh-xdpool/u, ''))
      .filter(path => !documented.has(path))
    expect(missing, '未在 docs/API.md 列出的路由').toEqual([])
  })

  it.each([...ACCOUNT_CHANNELS])('%s 的每条子路径都在文档 5.1 清单中', channel => {
    const declared = declaredChannelSubpaths().get(channel)!
    const recorded = documentedChannelSubpaths().get(channel) ?? new Set<string>()
    expect(declared.size, `${channel} 在 status-paths.ts 中没有路径常量`).toBeGreaterThan(0)
    const missing = [...declared].filter(sub => !recorded.has(sub))
    expect(missing, `${channel} 未在文档中列出的子路径`).toEqual([])
  })

  it('文档不再使用错误的 /plugins 前缀', () => {
    expect(docs).not.toContain('/plugins/dsh-xdpool')
  })

  it('自动化任务清单包含全部六项', () => {
    for (const job of ['checkin', 'report', 'tasks', 'streak', 'travel', 'compensation']) {
      expect(docs, `文档缺少自动化任务 ${job}`).toContain(job)
    }
  })
})
