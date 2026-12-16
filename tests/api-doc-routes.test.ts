/**
 * R8b：接口文档与实际注册对齐。
 *
 * 挂载各注册函数，收集它们真实注册的路径，逐条核对 docs/API.md 是否列出该路径。
 * 新增或改名路由而忘记更新文档时，这里会失败；文档里列了但已不注册的路径由人工复核。
 * 渠道包自己的 RPC（/api/channel-pack）独立于普通路由，不在此核对。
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

function collect(): Map<string, string> {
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
  // 模式路由由装配入口直接注册，这里按同一常量登记
  ctxOf('mode').webServer.register({ path: POOL_MODE_PATH })
  return paths
}

describe('接口文档覆盖实际注册的路由（R8b）', () => {
  it('每条已注册路径都在 docs/API.md 中列出', () => {
    const paths = collect()
    expect(paths.size).toBeGreaterThan(30)
    // 文档按约定省略 /dsh-xdpool 前缀（见文档第 0 节），这里按同一写法比对
    const documented = new Set([...docs.matchAll(/`\/[a-z0-9/_-]+/gu)].map(match => match[0].slice(1)))
    const missing = [...paths.keys()]
      .map(path => path.replace(/^\/dsh-xdpool/u, ''))
      .filter(path => !documented.has(path))
    expect(missing, '未在 docs/API.md 列出的路由').toEqual([])
  })
})
