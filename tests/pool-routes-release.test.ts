/**
 * R3a（F05）：本地管理路由注册与释放成对。
 *
 * 契约（refactoring-roadmap.md R3a + architecture-audit.md F05 / E06）：
 *   - 注册函数返回的清理函数执行后，路由表必须回到初始（空）集合；
 *   - 同一路由不能重复注册：真实注册器遇到重复路径会拒绝，所以残留会让
 *     下一次挂载失败；清理后必须能再次挂载，连续两轮结果相同；
 *   - 动词、路径、响应形状不变（这里只核对路径集合与清理行为）。
 *
 * 路由表替身按真实注册器的约束实现：重复路径直接抛错，释放只删除自己那条。
 * 账号目录放在仓库 .tmp\ 下，产物保留，不做永久删除。
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { WorkBuddyAccountPool } from '../src/accounts.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import { registerPoolStatusRoute } from '../src/web-status.ts'
import { POOL_CREDITS_TODAY_PATH, POOL_SPEND_REPORT_PATH, POOL_STATUS_PATH } from '../src/status-paths.ts'

const repoRoot = resolvePath(__dirname, '..')

async function fakeAuthDir(): Promise<string> {
  const tmp = join(repoRoot, '.tmp')
  mkdirSync(tmp, { recursive: true })
  const dir = mkdtempSync(join(tmp, 'r3a-auth-'))
  const auth = join(dir, 'auth')
  mkdirSync(auth)
  const document = {
    auth: { accessToken: 'token-0', refreshToken: 'refresh-0', expiresAt: Date.now() + 3_600_000, refreshExpiresAt: Date.now() + 86_400_000, domain: '' },
    account: { uid: `uid-0-${'0'.repeat(24)}`, uin: '100000000000', nickname: 'Account0' },
  }
  writeFileSync(join(auth, 'workbuddy-desktop.0.info'), JSON.stringify(document), 'utf8')
  return auth
}

/** 与真实注册器同约束的路由表：重复路径拒绝，释放只删自己。 */
function strictContext(routes: Map<string, unknown>): { ctx: unknown; cleanup: () => void } {
  let cleanup: () => void = () => {}
  const ctx = {
    effect(fn: () => unknown) {
      const result = fn()
      if (typeof result === 'function') cleanup = result as () => void
      return () => {}
    },
    webServer: {
      register(entry: { path: string; handler: unknown }) {
        if (routes.has(entry.path)) throw new Error(`duplicate route registration: ${entry.path}`)
        routes.set(entry.path, entry.handler)
        return () => { routes.delete(entry.path) }
      },
    },
  }
  return { ctx, cleanup: () => cleanup() }
}

async function mount(): Promise<{ routes: Map<string, unknown>; cleanup: () => void }> {
  const pool = new WorkBuddyAccountPool({ authDirs: [await fakeAuthDir()], logger: { warn() {} } })
  await pool.scan()
  const routes = new Map<string, unknown>()
  const handle = strictContext(routes)
  registerPoolStatusRoute(handle.ctx as never, {
    pool,
    catalogs: { cn: new WorkBuddyCatalog(), global: new WorkBuddyCatalog() },
    client: new WorkBuddyUpstreamClient(),
    saveSelection() {},
    setCreditReserve() {},
  })
  return { routes, cleanup: handle.cleanup }
}

describe('本地管理路由的注册与释放（R3a / F05）', () => {
  it('注册中途失败时，已注册的路由被逆序释放（R3a 复审）', () => {
    const routes = new Map<string, unknown>()
    const disposed: string[] = []
    let count = 0
    const ctx = {
      effect(fn: () => unknown) { return fn() },
      webServer: {
        register(entry: { path: string; handler: unknown }) {
          count += 1
          // 第 2 条注册失败：模拟「32 条里有一条抛错」
          if (count === 2) throw new Error('injected registration failure')
          routes.set(entry.path, entry.handler)
          return () => { disposed.push(entry.path); routes.delete(entry.path) }
        },
      },
    }
    const pool = { list: () => [] } as unknown as WorkBuddyAccountPool
    expect(() => registerPoolStatusRoute(ctx as never, {
      pool,
      catalogs: { cn: new WorkBuddyCatalog(), global: new WorkBuddyCatalog() },
      client: new WorkBuddyUpstreamClient(),
    })).toThrow('injected registration failure')
    // 第 1 条已注册，必须被释放；表里不应留下任何路由
    expect(disposed).toHaveLength(1)
    expect([...routes.keys()]).toEqual([])
  })

  it('卸载后路由表回到空集合，包括今日消耗与支出报告两条', async () => {
    const { routes, cleanup } = await mount()
    expect(routes.has(POOL_STATUS_PATH)).toBe(true)
    expect(routes.has(POOL_CREDITS_TODAY_PATH)).toBe(true)
    expect(routes.has(POOL_SPEND_REPORT_PATH)).toBe(true)
    cleanup()
    expect([...routes.keys()]).toEqual([])
  })

  it('连续两轮挂载/卸载都成功，第二轮注册集合与第一轮相同', async () => {
    const first = await mount()
    const firstPaths = [...first.routes.keys()].sort()
    first.cleanup()
    const second = await mount()
    expect([...second.routes.keys()].sort()).toEqual(firstPaths)
    second.cleanup()
    expect([...second.routes.keys()]).toEqual([])
  })
})
