/**
 * #333: `safeFetch` speaks `node:http`, which sends NO `user-agent`, while the
 * undici `fetch` it replaces always sends one. Anything that branches on the
 * header (Bing's translate endpoint among them) therefore broke the moment the
 * plugin took over `globalThis.fetch`.
 *
 * These cases run against a real loopback server, so they assert what actually
 * goes out on the wire — not what the code intended to set.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { safeFetch } from '../src/safe-fetch.ts'

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections?.()
    server.close(() => { resolve() })
  })))
})

/** Start a loopback server. `handler` gets the request and returns a status. */
async function listen(handler: (headers: Record<string, string | string[] | undefined>, reply: (status: number, location?: string) => void) => void): Promise<string> {
  const server = createServer((req, res) => {
    handler(req.headers as Record<string, string | string[] | undefined>, (status, location) => {
      res.writeHead(status, location === undefined ? {} : { location })
      res.end('ok')
    })
  })
  servers.push(server)
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${String(port)}/`
}

/** Echo the user-agent the server actually received, then answer 200. */
async function userAgentSeenBy(init: RequestInit = {}): Promise<string | undefined> {
  let seen: string | undefined
  const url = await listen((headers, reply) => {
    const raw = headers['user-agent']
    seen = Array.isArray(raw) ? raw[0] : raw
    reply(200)
  })
  const response = await safeFetch(url, init)
  await response.text()
  return seen
}

describe('#333 safeFetch fills in the UA undici would have sent', () => {
  it('sends "node" when the caller set no user-agent', async () => {
    expect(await userAgentSeenBy()).toBe('node')
  })

  it('never overwrites an explicit UA given as an object', async () => {
    // Mixed case on purpose: the check has to be case-insensitive.
    expect(await userAgentSeenBy({ headers: { 'User-Agent': 'custom/1.0' } })).toBe('custom/1.0')
  })

  it('keeps an explicit UA given as a Headers instance', async () => {
    expect(await userAgentSeenBy({ headers: new Headers({ 'user-agent': 'from-headers/2.0' }) }))
      .toBe('from-headers/2.0')
  })

  it('keeps an explicit UA given as name/value tuples', async () => {
    expect(await userAgentSeenBy({ headers: [['USER-AGENT', 'from-array/3.0']] })).toBe('from-array/3.0')
  })

  it('keeps a UA carried by a Request input', async () => {
    let seen: string | undefined
    const probe = await listen((headers, reply) => {
      const raw = headers['user-agent']
      seen = Array.isArray(raw) ? raw[0] : raw
      reply(200)
    })
    const request = new Request(probe, { headers: { 'user-agent': 'from-request/4.0' } })
    expect(request.headers.get('user-agent')).toBe('from-request/4.0')
    const response = await safeFetch(request)
    await response.text()
    expect(seen).toBe('from-request/4.0')
  })

  it('keeps an explicit UA across a cross-origin redirect', async () => {
    let seen: string | undefined
    const target = await listen((headers, reply) => {
      const raw = headers['user-agent']
      seen = Array.isArray(raw) ? raw[0] : raw
      reply(200)
    })
    // A different port is a different origin, which is where cookies and
    // authorization are stripped — the UA must survive that.
    const origin = await listen((headers, reply) => { reply(302, target) })
    const response = await safeFetch(origin, { headers: { 'user-agent': 'redirect-keep/5.0' } })
    await response.text()
    expect(seen).toBe('redirect-keep/5.0')
  })

  it('fills the default UA on a redirect hop as well', async () => {
    let seen: string | undefined
    const target = await listen((headers, reply) => {
      const raw = headers['user-agent']
      seen = Array.isArray(raw) ? raw[0] : raw
      reply(200)
    })
    const origin = await listen((headers, reply) => { reply(302, target) })
    const response = await safeFetch(origin)
    await response.text()
    expect(seen).toBe('node')
  })
})
