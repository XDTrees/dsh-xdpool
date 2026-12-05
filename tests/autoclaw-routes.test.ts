import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerAutoclawRoutes } from '../src/autoclaw-routes.ts'
import { saveAutoclawCredential } from '../src/autoclaw-store.ts'
import {
  POOL_AUTOCLAW_CN_SESSION_PATH,
  POOL_AUTOCLAW_INTL_SESSION_PATH,
} from '../src/status-paths.ts'

/**
 * The session route as the card uses it.
 *
 * Two accounts on one site used to be indistinguishable: GET answered only the first and DELETE
 * dropped every row for the site. The route now lists all of them with their own ids, and a
 * DELETE that names one leaves its sibling signed in.
 */

const homes: string[] = []
const oldHome = process.env['DSH_HOME']

afterEach(async () => {
  if (oldHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = oldHome
  await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true })))
})

async function freshHome(): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'xd-autoclaw-route-'))
  homes.push(home)
  process.env['DSH_HOME'] = home
}

type Handler = (req: unknown, res: unknown) => Promise<void>

/** Mount every AutoClaw route into a table, the way cordis does at registration. */
function mount(): Map<string, Handler> {
  const routes = new Map<string, Handler>()
  const ctx = {
    effect(fn: () => unknown) {
      const result = fn()
      return typeof result === 'function' ? result : () => {}
    },
    webServer: {
      register(entry: { path: string; handler: Handler }) {
        routes.set(entry.path, entry.handler)
        return () => { routes.delete(entry.path) }
      },
    },
  }
  registerAutoclawRoutes(ctx as never, { adopted() {} })
  return routes
}

/** Call one handler and collect the JSON answer. */
async function call(
  routes: Map<string, Handler>,
  path: string,
  req: { method: string; url: string; headers?: Record<string, string> },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const handler = routes.get(path)
  expect(handler, `${path} should be registered`).toBeDefined()
  return await new Promise((resolve, reject) => {
    let status = 0
    const res = {
      writeHead(code: number) { status = code },
      end(text: string) {
        try {
          resolve({ status, body: JSON.parse(text) as Record<string, unknown> })
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      },
    }
    void (handler as Handler)({ headers: {}, ...req }, res).catch(reject)
  })
}

interface AccountRow { id: string; nickname?: string }

describe('the AutoClaw session route', () => {
  it('lists every account of the site with its own id', async () => {
    await freshHome()
    await saveAutoclawCredential({ site: 'autoclaw-cn', accessToken: 'a1', accountId: 'user-1' })
    await saveAutoclawCredential({ site: 'autoclaw-cn', accessToken: 'b1', accountId: 'user-2' })
    const answer = await call(mount(), POOL_AUTOCLAW_CN_SESSION_PATH, { method: 'GET', url: POOL_AUTOCLAW_CN_SESSION_PATH })
    expect(answer.body['signedIn']).toBe(true)
    const accounts = answer.body['accounts'] as AccountRow[]
    expect(accounts).toHaveLength(2)
    expect(new Set(accounts.map(row => row.id)).size).toBe(2)
    /* The vendor id is the display fallback when there is no nickname. */
    expect(accounts.map(row => row.nickname)).toEqual(['user-1', 'user-2'])
  })

  it('deletes only the account the query names', async () => {
    await freshHome()
    await saveAutoclawCredential({ site: 'autoclaw-cn', accessToken: 'a1', accountId: 'user-1' })
    await saveAutoclawCredential({ site: 'autoclaw-cn', accessToken: 'b1', accountId: 'user-2' })
    const routes = mount()
    const before = await call(routes, POOL_AUTOCLAW_CN_SESSION_PATH, { method: 'GET', url: POOL_AUTOCLAW_CN_SESSION_PATH })
    const target = (before.body['accounts'] as AccountRow[])[1]
    expect(target).toBeDefined()
    const answer = await call(routes, POOL_AUTOCLAW_CN_SESSION_PATH, {
      method: 'DELETE',
      url: `${POOL_AUTOCLAW_CN_SESSION_PATH}?id=${encodeURIComponent(target?.id ?? '')}`,
    })
    const accounts = answer.body['accounts'] as AccountRow[]
    expect(accounts).toHaveLength(1)
    expect(accounts[0]?.nickname).toBe('user-1')
    expect(answer.body['signedIn']).toBe(true)
  })

  it('keeps the old sign-out meaning when no id is given', async () => {
    await freshHome()
    await saveAutoclawCredential({ site: 'autoclaw-cn', accessToken: 'a1', accountId: 'user-1' })
    await saveAutoclawCredential({ site: 'autoclaw-cn', accessToken: 'b1', accountId: 'user-2' })
    const answer = await call(mount(), POOL_AUTOCLAW_CN_SESSION_PATH, { method: 'DELETE', url: POOL_AUTOCLAW_CN_SESSION_PATH })
    expect(answer.body['signedIn']).toBe(false)
    expect(answer.body['accounts']).toEqual([])
  })

  it('does not leak one site into the other', async () => {
    await freshHome()
    await saveAutoclawCredential({ site: 'autoclaw', accessToken: 'intl', accountId: 'user-intl' })
    const routes = mount()
    const intl = await call(routes, POOL_AUTOCLAW_INTL_SESSION_PATH, { method: 'GET', url: POOL_AUTOCLAW_INTL_SESSION_PATH })
    const cn = await call(routes, POOL_AUTOCLAW_CN_SESSION_PATH, { method: 'GET', url: POOL_AUTOCLAW_CN_SESSION_PATH })
    expect((intl.body['accounts'] as AccountRow[])).toHaveLength(1)
    expect(cn.body['accounts']).toEqual([])
  })
})
