/**
 * Marvis servedModel summary: bounded recording, throttled best-effort persistence and the
 * read-only session-route field. No network is touched here.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MARVIS_SERVED_MODEL_FILE,
  MARVIS_SERVED_MODEL_RECENT,
  flushMarvisServedModel,
  marvisServedModelFor,
  marvisServedModelPath,
  marvisServedModelSnapshot,
  recordMarvisServedModel,
  resetMarvisServedModelForTest,
} from '../src/marvis-served-model.ts'
import { registerMarvisRoutes } from '../src/marvis-routes.ts'
import { POOL_MARVIS_SESSION_PATH } from '../src/status-paths.ts'
import { marvisChat } from '../src/marvis-upstream.ts'
import { resetMarvisQimeiForTesting, setMarvisBeaconLoaderForTesting } from '../src/marvis-protocol.ts'
import { resetVerboseLogForTests } from '../src/verbose-log.ts'

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), 'xdpool-served-model-'))
}

afterEach(() => {
  resetMarvisServedModelForTest()
  resetVerboseLogForTests()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('marvis-served-model', () => {
  it('records last/lastAt and de-duplicates counts inside the 20-event ring', () => {
    const env = { DSH_HOME: tempHome() }
    recordMarvisServedModel('main-auto', 'deepseek-v4.1-flash-external', { nowMs: 1_000, env })
    recordMarvisServedModel('main-auto', 'deepseek-v4.1-flash-external', { nowMs: 2_000, env })
    recordMarvisServedModel('main-auto', 'deepseek-v4-flash-official', { nowMs: 3_000, env })
    recordMarvisServedModel('main-auto', 'deepseek-v4.1-flash-external', { nowMs: 4_000, env })

    const summary = marvisServedModelFor('main-auto', { env })
    expect(summary).toEqual({
      last: 'deepseek-v4.1-flash-external',
      lastAt: 4_000,
      recent: [
        { model: 'deepseek-v4.1-flash-external', count: 3 },
        { model: 'deepseek-v4-flash-official', count: 1 },
      ],
    })
  })

  it('evicts the oldest observation once 20 events are exceeded', () => {
    const env = { DSH_HOME: tempHome() }
    for (let i = 0; i < MARVIS_SERVED_MODEL_RECENT; i++) {
      recordMarvisServedModel('slot-a', `model-${String(i)}`, { nowMs: i + 1, env })
    }
    recordMarvisServedModel('slot-a', 'model-new', { nowMs: 100, env })
    const summary = marvisServedModelFor('slot-a', { env })
    expect(summary?.recent.reduce((sum, row) => sum + row.count, 0)).toBe(MARVIS_SERVED_MODEL_RECENT)
    expect(summary?.recent.map(row => row.model)).toContain('model-new')
    expect(summary?.recent.map(row => row.model)).not.toContain('model-0')
    expect(summary?.recent.map(row => row.model)).toContain('model-1')
  })

  it('ignores empty slot ids and empty servedModel values', () => {
    const env = { DSH_HOME: tempHome() }
    recordMarvisServedModel('', 'deepseek-v4.1-flash-external', { env })
    recordMarvisServedModel('main-auto', '', { env })
    recordMarvisServedModel('main-auto', '   ', { env })
    recordMarvisServedModel('main-auto', undefined, { env })
    recordMarvisServedModel('main-auto', null, { env })
    expect(marvisServedModelFor('main-auto', { env })).toBeUndefined()
    expect(marvisServedModelSnapshot({ env })).toEqual({})
  })

  it('persists atomically (throttled) and reloads from disk', () => {
    const home = tempHome()
    const env = { DSH_HOME: home }
    const path = marvisServedModelPath(env)
    expect(path).toBe(join(home, '.xdpool', MARVIS_SERVED_MODEL_FILE))

    recordMarvisServedModel('main-auto', 'deepseek-v4.1-flash-external', { nowMs: 10, env })
    expect(existsSync(path)).toBe(true)
    recordMarvisServedModel('main-auto', 'deepseek-v4-flash-official', { nowMs: 20, env })
    // Throttled: the second change is still in memory until flush.
    const before = JSON.parse(readFileSync(path, 'utf8')) as { slots: Record<string, { last: string }> }
    expect(before.slots['main-auto']?.last).toBe('deepseek-v4.1-flash-external')

    flushMarvisServedModel(env)
    const after = JSON.parse(readFileSync(path, 'utf8')) as { version: number; slots: Record<string, { last: string; lastAt: number; ring: string[] }> }
    expect(after.version).toBe(1)
    expect(after.slots['main-auto']?.last).toBe('deepseek-v4-flash-official')
    expect(after.slots['main-auto']?.ring).toEqual(['deepseek-v4.1-flash-external', 'deepseek-v4-flash-official'])
    // No account / credential fields are ever written.
    const text = readFileSync(path, 'utf8')
    expect(text).not.toMatch(/openid|accessToken|refreshToken|guid|qimei/i)

    resetMarvisServedModelForTest()
    expect(marvisServedModelFor('main-auto', { env })?.last).toBe('deepseek-v4-flash-official')
  })

  it('degrades to memory-only when the state file cannot be written', () => {
    const root = tempHome()
    const blocker = join(root, 'blocker')
    writeFileSync(blocker, 'not a directory')
    const env = { DSH_HOME: join(blocker, 'nested') }

    expect(() => recordMarvisServedModel('main-auto', 'deepseek-v4.1-flash-external', { nowMs: 5, env })).not.toThrow()
    expect(() => flushMarvisServedModel(env)).not.toThrow()
    expect(marvisServedModelFor('main-auto', { env })?.last).toBe('deepseek-v4.1-flash-external')
    expect(existsSync(marvisServedModelPath(env))).toBe(false)
  })

  it('session route returns the read-only servedModel summary and keeps main-auto as auto', async () => {
    const home = tempHome()
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('DSH_XDPOOL_VERBOSE', '0')
    resetMarvisServedModelForTest()
    recordMarvisServedModel('main-auto', 'deepseek-v4.1-flash-external', { nowMs: 123_456 })

    const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
    const ctx = {
      effect(fn: () => unknown) {
        const r = fn()
        return typeof r === 'function' ? r : () => {}
      },
      webServer: {
        register(entry: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) {
          routes.set(entry.path, entry.handler)
          return () => routes.delete(entry.path)
        },
      },
    }
    registerMarvisRoutes(ctx as never, {
      accounts: async () => [],
      adopted: () => {},
      options: async () => ({ mode: 'off', text: '' }),
      saveOptions: async () => {},
    })
    const handler = routes.get(POOL_MARVIS_SESSION_PATH)
    expect(handler).toBeTruthy()
    const res = {
      status: 0,
      body: '',
      writeHead(code: number) { this.status = code },
      end(payload?: string) { this.body = payload ?? '' },
    }
    await handler!({ method: 'GET', headers: {} }, res)
    expect(res.status).toBe(200)
    const body = JSON.parse(res.body) as {
      models: { id: string; name: string }[]
      servedModel: Record<string, { last: string; lastAt: number; recent: { model: string; count: number }[] }>
    }
    expect(body.models).toContainEqual({ id: 'main-auto', name: 'auto' })
    expect(body.models).toContainEqual({ id: 'deepseek-v4-flash-official', name: 'DeepSeek V4 Flash Official' })
    expect(body.models).toContainEqual({ id: 'deepseek-v4.1-flash-h20', name: 'DeepSeek V4.1 Flash H20' })
    expect(body.servedModel['main-auto']).toEqual({
      last: 'deepseek-v4.1-flash-external',
      lastAt: 123_456,
      recent: [{ model: 'deepseek-v4.1-flash-external', count: 1 }],
    })
  })
})

describe('marvisChat onServedModel', () => {
  it('fires once when the first SSE frame carries model, before the turn ends', async () => {
    const home = tempHome()
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('DSH_XDPOOL_VERBOSE', '0')
    vi.stubEnv('MARVIS_QIMEI_DISABLE', '1')
    vi.stubEnv('MARVIS_NATIVE_DIR', home)
    resetVerboseLogForTests()
    setMarvisBeaconLoaderForTesting(() => ({
      init: () => 0,
      setCommonParams: () => {},
      setLoginIdentity: () => {},
      getUskey: () => 'TEST-TICKET',
      getQimei: () => '',
    }))
    resetMarvisQimeiForTesting()

    const P = ['da', 'ta', ': '].join('')
    const NL = `${String.fromCharCode(10)}${String.fromCharCode(10)}`
    const served = 'deepseek-v4.1-flash-external'
    const frames = [
      P + JSON.stringify({ model: served, choices: [{ delta: { content: 'ok' } }] }),
      P + JSON.stringify({ model: served, choices: [{ delta: {}, finish_reason: 'stop' }] }),
      P + '[DONE]',
    ]
    vi.stubGlobal('fetch', async () => new Response(frames.join(NL) + NL, { status: 200, headers: { 'content-type': 'text/event-stream' } }))

    const seen: string[] = []
    const result = await marvisChat({
      account: {
        openid: 'openid-test',
        accessToken: 'access-test',
        refreshToken: 'refresh-test',
        loginType: '1',
        guid: 'd'.repeat(32),
        expiresAt: Date.now() + 3_600_000,
      },
      model: 'main-auto',
      messages: [{ role: 'user', content: 'hi' }],
      signal: new AbortController().signal,
      onServedModel: model => { seen.push(model) },
    })
    expect(result.servedModel).toBe(served)
    expect(seen).toEqual([served])
  })
})
