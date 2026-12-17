/**
 * R7a：从装配入口提取的首个资源组 —— 模式切换路由。
 *
 * 契约：注册路径、方法、响应形状与释放方式与提取前一致；`index.ts` 只负责调用。
 */
import { describe, expect, it } from 'vitest'
import { Readable } from 'node:stream'
import { createModeController, registerModeRoute } from '../src/backend/mode-controller.ts'
import { POOL_MODE_PATH } from '../src/status-paths.ts'

function mount() {
  const routes = new Map<string, { kind: string; handler: (req: unknown, res: unknown) => Promise<void> }>()
  const effects: (() => void)[] = []
  const ctx = {
    inject(names: string[], callback: (webCtx: unknown) => void) {
      expect(names).toEqual(['webServer'])
      callback({
        webServer: { register(route: { path: string }) { routes.set(route.path, route); return () => { routes.delete(route.path) } } },
        effect(fn: () => unknown) { const dispose = fn(); if (typeof dispose === 'function') effects.push(dispose as () => void) },
      })
    },
  }
  const controller = createModeController({ initialMode: 'local', getControlUrl: () => undefined, mountLane: () => ({ dispose() {} }) })
  controller.start()
  registerModeRoute(ctx as never, controller)
  return { routes, effects, controller }
}

async function call(handler: (req: unknown, res: unknown) => Promise<void>, method: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = Readable.from([Buffer.from('{}')])
  Object.assign(req, { method, headers: { host: '127.0.0.1:3080' } })
  let status = 0
  let text = ''
  const res = { writeHead(code: number) { status = code; return this }, end(chunk?: string) { if (typeof chunk === 'string') text = chunk } }
  await handler(req, res)
  return { status, body: JSON.parse(text || '{}') as Record<string, unknown> }
}

describe('模式路由资源组（R7a）', () => {
  it('只注册模式路径，GET 返回当前模式，释放后路由消失', async () => {
    const { routes, effects, controller } = mount()
    try {
      expect([...routes.keys()]).toEqual([POOL_MODE_PATH])
      const route = routes.get(POOL_MODE_PATH)!
      expect(route.kind).toBe('exact')
      const answer = await call(route.handler, 'GET')
      expect(answer.status).toBe(200)
      expect(answer.body['mode']).toBe('local')
      for (const dispose of effects) dispose()
      expect(routes.has(POOL_MODE_PATH)).toBe(false)
    } finally { controller.dispose() }
  })
})
