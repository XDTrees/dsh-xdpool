/**
 * R3f（F06）：模式切换的回执要区分“本次已生效”与“下次启动会记住”。
 *
 * 契约（refactoring-roadmap.md R3f + architecture-audit.md F06 / E06）：
 *   - 后端切换成功就是成功：不得因为偏好落盘失败而报告切换失败；
 *   - 偏好保存抛错或写后核验返回 false 时，结果必须带可见提示，说明下次启动
 *     不会记住本次选择；
 *   - 偏好保存成功时不带提示；后端 404 与失败的既有语义不变。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { switchRunMode } from '../src/client/mode-switch.ts'

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

function backend(status: number, body: unknown): void {
  globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })) as unknown as typeof fetch
}

describe('模式切换与偏好落盘（R3f / F06）', () => {
  it('偏好保存抛错 → 切换仍成功，并提示下次启动不会记住', async () => {
    backend(200, { ok: true, mode: 'magpie' })
    const result = await switchRunMode('magpie', { set: async () => { throw new Error('storage denied') } })
    expect(result.ok).toBe(true)
    expect(result.mode).toBe('magpie')
    expect(result.error).toBeUndefined()
    expect(result.warning).toContain('下次启动')
  })

  it('偏好写后核验返回 false → 切换成功并提示', async () => {
    backend(200, { ok: true, mode: 'local' })
    const result = await switchRunMode('local', { set: async () => false })
    expect(result.ok).toBe(true)
    expect(result.warning).toContain('下次启动')
  })

  it('偏好保存成功 → 成功且无提示', async () => {
    backend(200, { ok: true, mode: 'local' })
    const set = vi.fn(async () => true)
    const result = await switchRunMode('local', { set })
    expect(result).toEqual({ ok: true, mode: 'local' })
    expect(set).toHaveBeenCalledWith('magpieMode', false)
  })

  it('后端 404 的既有提示不变，且不写偏好', async () => {
    backend(404, {})
    const set = vi.fn(async () => true)
    const result = await switchRunMode('magpie', { set })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('重启')
    expect(set).not.toHaveBeenCalled()
  })
})
