/**
 * The loopback port has to survive a restart.
 *
 * The provider endpoint the host stores IS this port. `listen(0)` gave every
 * start a new one, so after a restart the stored row still pointed at the
 * previous run and the settings page showed `connect-refused` — the plugin was
 * fine, on a port nobody had told the host about. These cases pin the two
 * halves of the fix: the port book remembers, and a taken port still starts.
 */
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkBuddyAccountPool } from '../src/accounts.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { createWorkBuddyShim } from '../src/shim.ts'
import { preferredShimPort, rememberShimPort, shimPortsPath } from '../src/shim-port.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'

const shims: { close(): Promise<void> }[] = []

afterEach(async () => {
  while (shims.length > 0) await shims.pop()?.close()
})

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'wbport-'))
}

function portOf(baseUrl: string): number {
  const match = /:(\d+)$/.exec(baseUrl)
  if (match === null) throw new Error(`no port in ${baseUrl}`)
  return Number(match[1])
}

/** A shim that binds `preferredPort` when it can, reporting what it got. */
function shimOn(preferredPort: number | undefined): { shim: { baseUrl(): string }; bound: number[]; ready: Promise<void> } {
  const bound: number[] = []
  const shim = createWorkBuddyShim({
    pool: new WorkBuddyAccountPool({ authDirs: [] }),
    client: new WorkBuddyUpstreamClient({ fetchImpl: (async () => new Response('{}')) as never }),
    catalog: new WorkBuddyCatalog(),
    region: 'cn',
    ...(preferredPort === undefined ? {} : { preferredPort }),
    onBound: port => bound.push(port),
  })
  shims.push(shim)
  return { shim: { baseUrl: () => shim.baseUrl() }, bound, ready: shim.ready }
}

describe('shim port book', () => {
  it('round-trips a port per lane key, under DSH_HOME', async () => {
    const home = await tempHome()
    const env = { DSH_HOME: home } as NodeJS.ProcessEnv
    expect(preferredShimPort('cn', env, home)).toBeUndefined()
    rememberShimPort('cn', 45123, env, home)
    rememberShimPort('global', 45124, env, home)
    expect(preferredShimPort('cn', env, home)).toBe(45123)
    expect(preferredShimPort('global', env, home)).toBe(45124)
    const book = JSON.parse(await readFile(shimPortsPath(env, home), 'utf8')) as Record<string, number>
    expect(book).toEqual({ cn: 45123, global: 45124 })
  })

  it('ignores junk instead of trusting it', async () => {
    const home = await tempHome()
    const env = { DSH_HOME: home } as NodeJS.ProcessEnv
    const file = shimPortsPath(env, home)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, 'not json', 'utf8')
    expect(preferredShimPort('cn', env, home)).toBeUndefined()
    await writeFile(file, JSON.stringify({ cn: 'x', global: 0, group: 70000, ok: 45125 }), 'utf8')
    expect(preferredShimPort('cn', env, home)).toBeUndefined()
    expect(preferredShimPort('global', env, home)).toBeUndefined()
    expect(preferredShimPort('group', env, home)).toBeUndefined()
    expect(preferredShimPort('ok', env, home)).toBe(45125)
    rememberShimPort('ok', -1, env, home)
    expect(preferredShimPort('ok', env, home)).toBe(45125)
  })
})

describe('shim binding', () => {
  it('re-uses the requested port, so a restart keeps the endpoint', async () => {
    const first = shimOn(undefined)
    await first.ready
    const picked = portOf(first.shim.baseUrl())
    await shims.pop()?.close()

    const again = shimOn(picked)
    await again.ready
    expect(portOf(again.shim.baseUrl())).toBe(picked)
    expect(again.bound).toEqual([picked])
  })

  it('falls back to a free port when the requested one is taken', async () => {
    const first = shimOn(undefined)
    await first.ready
    const taken = portOf(first.shim.baseUrl())

    const second = shimOn(taken)
    await second.ready
    const secondPort = portOf(second.shim.baseUrl())
    expect(secondPort).not.toBe(taken)
    // The caller still learns the port it really got, so the book stays truthful.
    expect(second.bound).toEqual([secondPort])
  })
})
