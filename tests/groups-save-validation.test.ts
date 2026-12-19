/**
 * R4d（裁决：组保存只接受对象格式）与 R4e（一层嵌套、停用或隐藏的组不可被引用）。
 *
 * 契约：
 *   - 裸数组、非对象体、缺 groups 键 → 400，提示不再声称支持裸数组；
 *   - 合法对象提交 → 200；
 *   - 空表（groups: []）仍是合法的“清空全部组”；
 *   - 循环引用、自引用、缺失引用、超过一层嵌套、引用停用或隐藏的组 → 400，
 *     且保存函数从未被调用（原表不被覆盖）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import { registerPoolStatusRoute } from '../src/web-status.ts'
import { WorkBuddyAccountPool } from '../src/accounts.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import { POOL_GROUPS_SAVE_PATH } from '../src/status-paths.ts'

interface Captured { path: string; handler: (req: unknown, res: unknown) => Promise<void> | void }

function mount(saveGroups: (raw: unknown) => Promise<{ groups: readonly unknown[] }>): Captured {
  let captured: Captured | undefined
  const ctx = {
    effect(fn: () => unknown) { return fn() },
    webServer: {
      register(route: Captured) {
        if (route.path === POOL_GROUPS_SAVE_PATH) captured = route
        return () => {}
      },
    },
  }
  registerPoolStatusRoute(ctx as never, {
    pool: { list: () => [] } as unknown as WorkBuddyAccountPool,
    catalogs: { cn: new WorkBuddyCatalog(), global: new WorkBuddyCatalog() },
    client: new WorkBuddyUpstreamClient(),
    saveGroups,
  })
  return captured as Captured
}

async function post(captured: Captured, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')])
  Object.assign(req, { method: 'POST', headers: { host: '127.0.0.1:3080' } })
  let status = 0
  let text = ''
  const res = { writeHead(code: number) { status = code; return this }, end(chunk?: string) { if (typeof chunk === 'string') text = chunk } }
  await captured.handler(req, res)
  return { status, body: JSON.parse(text || '{}') as Record<string, unknown> }
}

const group = (id: string, members: string[] = ['hy3'], extra: Record<string, unknown> = {}) => ({
  id, name: id, members, strategy: 'round-robin', enabled: true, ...extra,
})

describe('组保存接口的输入与嵌套校验（R4d / R4e）', () => {
  let saveGroups: ReturnType<typeof vi.fn>
  let route: Captured
  beforeEach(() => {
    saveGroups = vi.fn(async (raw: unknown) => ({ groups: raw as readonly unknown[] }))
    route = mount(saveGroups)
  })

  it('合法对象提交通过', async () => {
    const answer = await post(route, { groups: [group('g')] })
    expect(answer.status, JSON.stringify(answer.body)).toBe(200)
    expect(saveGroups).toHaveBeenCalledTimes(1)
  })

  it('空表是合法的清空全部组', async () => {
    expect((await post(route, { groups: [] })).status).toBe(200)
    expect(saveGroups).toHaveBeenCalledWith([])
  })

  it.each([
    ['裸数组', [group('g')]],
    ['非对象体', 'string'],
    ['缺 groups 键', { combos: [] }],
  ])('%s → 400，提示不再声称支持裸数组', async (_label, body) => {
    const answer = await post(route, body)
    expect(answer.status).toBe(400)
    expect(String(answer.body['error'])).not.toContain('bare array')
    expect(saveGroups).not.toHaveBeenCalled()
  })

  it('循环引用 → 400', async () => {
    const answer = await post(route, { groups: [group('a', ['group:b']), group('b', ['group:a'])] })
    expect(answer.status).toBe(400)
    expect(String(answer.body['error'])).toContain('循环引用')
    expect(saveGroups).not.toHaveBeenCalled()
  })

  it('自引用 → 400', async () => {
    expect((await post(route, { groups: [group('a', ['group:a'])] })).status).toBe(400)
    expect(saveGroups).not.toHaveBeenCalled()
  })

  it('缺失引用 → 400', async () => {
    const answer = await post(route, { groups: [group('a', ['group:missing'])] })
    expect(answer.status).toBe(400)
    expect(String(answer.body['error'])).toContain('不存在')
    expect(saveGroups).not.toHaveBeenCalled()
  })

  it('超过一层嵌套 → 400', async () => {
    const answer = await post(route, { groups: [group('a', ['group:b']), group('b', ['group:c']), group('c')] })
    expect(answer.status).toBe(400)
    expect(String(answer.body['error'])).toContain('一层')
    expect(saveGroups).not.toHaveBeenCalled()
  })

  it.each([
    ['停用', { enabled: false }],
    ['隐藏', { hidden: true }],
  ])('引用%s的组 → 400', async (_label, extra) => {
    const answer = await post(route, { groups: [group('a', ['group:b']), group('b', ['hy3'], extra)] })
    expect(answer.status).toBe(400)
    expect(saveGroups).not.toHaveBeenCalled()
  })

  it('停用但未被引用的组仍可保存（停用本身合法）', async () => {
    const answer = await post(route, { groups: [group('a', ['hy3'], { enabled: false })] })
    expect(answer.status).toBe(200)
    expect(saveGroups).toHaveBeenCalledTimes(1)
  })
})
