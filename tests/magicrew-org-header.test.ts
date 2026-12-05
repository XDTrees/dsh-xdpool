/**
 * The CN site's business API rejects a request that omits `organization-code`
 * with `{"code":2182,"msg":"用户所在组织不存在"}` (#230) — the web page itself
 * sends the header on every call (CDP-captured), so the plugin was the only
 * party not sending it. The credential carries the code from login; the
 * fix is to forward it on all three JWT-authenticated calls.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { magicrewBalance } from '../src/magicrew-upstream.ts'
import { MAGICREW_CN, type MagicrewCredential } from '../src/magicrew-protocol.ts'

const CREDENTIAL: MagicrewCredential = {
  site: 'cn',
  jwt: 'jwt-value',
  organizationCode: 'no9a3cd3k09h',
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('magicrew business API calls carry the organization code', () => {
  it('sends organization-code on the balance read', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ total: 100 }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const answer = await magicrewBalance(CREDENTIAL, MAGICREW_CN)
    expect(answer.ok).toBe(true)
    const headers = fetchMock.mock.calls[0]![1]!.headers as Record<string, string>
    expect(headers['organization-code']).toBe('no9a3cd3k09h')
    expect(headers['authorization']).toBe('Bearer jwt-value')
  })

  it('omits the header when the credential has no organization code', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ total: 100 }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const { organizationCode: _omitted, ...withoutOrg } = CREDENTIAL
    const answer = await magicrewBalance(withoutOrg, MAGICREW_CN)
    expect(answer.ok).toBe(true)
    const headers = fetchMock.mock.calls[0]![1]!.headers as Record<string, string>
    expect(headers['organization-code']).toBeUndefined()
  })
})
