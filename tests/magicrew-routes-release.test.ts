/**
 * R3b（F05）：MagiCrew 双站点路由的注册与释放。
 *
 * 契约（refactoring-roadmap.md R3b + architecture-audit.md F05 / E06）：
 *   - 双站 10 条路由只由本实例的 effect 清理；卸载后路由表回到空集合；
 *   - 重复挂载/卸载不残留：连续两轮注册集合相同；
 *   - 国际站挂载中途失败时，国内站已注册的路由立即释放，不留下半套，
 *     之后的挂载仍能成功。
 *
 * 路由表替身按真实注册器约束：重复路径拒绝，释放只删自己那条。
 */
import { describe, expect, it } from 'vitest'
import { registerMagicrewRoutes } from '../src/magicrew-routes.ts'
import {
  POOL_MAGICREW_CN_ACCOUNTS_PATH, POOL_MAGICREW_CN_CHECKIN_PATH, POOL_MAGICREW_CN_LOGIN_PATH,
  POOL_MAGICREW_CN_SESSION_PATH, POOL_MAGICREW_CN_WALLET_PATH,
  POOL_MAGICREW_INTL_ACCOUNTS_PATH, POOL_MAGICREW_INTL_CHECKIN_PATH, POOL_MAGICREW_INTL_LOGIN_PATH,
  POOL_MAGICREW_INTL_SESSION_PATH, POOL_MAGICREW_INTL_WALLET_PATH,
} from '../src/status-paths.ts'

const ALL_PATHS = [
  POOL_MAGICREW_CN_LOGIN_PATH, POOL_MAGICREW_CN_SESSION_PATH, POOL_MAGICREW_CN_WALLET_PATH, POOL_MAGICREW_CN_CHECKIN_PATH, POOL_MAGICREW_CN_ACCOUNTS_PATH,
  POOL_MAGICREW_INTL_LOGIN_PATH, POOL_MAGICREW_INTL_SESSION_PATH, POOL_MAGICREW_INTL_WALLET_PATH, POOL_MAGICREW_INTL_CHECKIN_PATH, POOL_MAGICREW_INTL_ACCOUNTS_PATH,
]

function strictContext(routes: Map<string, unknown>, failOnCall?: number): { ctx: unknown; dispose: () => void } {
  const disposers: (() => void)[] = []
  let calls = 0
  const ctx = {
    effect(fn: () => unknown) {
      const result = fn()
      if (typeof result === 'function') disposers.push(result as () => void)
      return () => {}
    },
    webServer: {
      register(entry: { path: string; handler: unknown }) {
        calls += 1
        if (failOnCall !== undefined && calls === failOnCall) throw new Error('injected registration failure')
        if (routes.has(entry.path)) throw new Error(`duplicate route registration: ${entry.path}`)
        routes.set(entry.path, entry.handler)
        return () => { routes.delete(entry.path) }
      },
    },
  }
  return { ctx, dispose: () => { for (const dispose of disposers.splice(0).reverse()) dispose() } }
}

describe('MagiCrew 双站点路由的注册与释放（R3b / F05）', () => {
  it('挂载 10 条路由；卸载后路由表为空；连续两轮集合相同', () => {
    const routes = new Map<string, unknown>()
    const first = strictContext(routes)
    registerMagicrewRoutes(first.ctx as never, { adopted: () => {} })
    expect([...routes.keys()].sort()).toEqual([...ALL_PATHS].sort())
    first.dispose()
    expect([...routes.keys()]).toEqual([])

    const second = strictContext(routes)
    registerMagicrewRoutes(second.ctx as never, { adopted: () => {} })
    expect([...routes.keys()].sort()).toEqual([...ALL_PATHS].sort())
    second.dispose()
    expect([...routes.keys()]).toEqual([])
  })

  it.each([
    [2, '国内站第 2 条'],
    [5, '国内站第 5 条'],
    [6, '国际站首条'],
    [9, '国际站第 4 条'],
  ])('第 %s 次注册失败（%s）时，已注册的路由全部释放，之后仍可挂载', (failOnCall, _label) => {
    const routes = new Map<string, unknown>()
    const failing = strictContext(routes, failOnCall)
    expect(() => registerMagicrewRoutes(failing.ctx as never, { adopted: () => {} })).toThrow('injected registration failure')
    expect([...routes.keys()]).toEqual([])

    const again = strictContext(routes)
    registerMagicrewRoutes(again.ctx as never, { adopted: () => {} })
    expect([...routes.keys()].sort()).toEqual([...ALL_PATHS].sort())
    again.dispose()
  })
})
