/**
 * AutoClaw credential rotation (issue #223).
 *
 * Without it the lane dies 24h after sign-in: the stored access token expires
 * and nothing anywhere rotates it, so the channel goes from green to "invalid
 * token" with no warning. `autoclawCredentialFor` must notice the expiry, try
 * the refresh token, and keep using the account when the exchange succeeds —
 * and say "expired" when it cannot.
 *
 * Runs against a temp `DSH_HOME` and a stubbed `fetch`, so nothing touches the
 * user's real credential file and no network is involved.
 */
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AUTOCLAW_CN, type AutoclawCredential } from '../src/autoclaw-protocol.ts'
import { autoclawCredentialFor, saveAutoclawCredential } from '../src/autoclaw-store.ts'

const savedHome = process.env['DSH_HOME']
let home: string

afterEach(() => {
  vi.restoreAllMocks()
  if (savedHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = savedHome
})

/** A credential pair, expressed in the file's own field names. */
function stored(options: {
  accessToken: string
  refreshToken?: string
  /** Epoch ms; undefined means "no expiry known". */
  expiresAt?: number
}): AutoclawCredential {
  return {
    site: AUTOCLAW_CN.id,
    accessToken: options.accessToken,
    ...(options.refreshToken === undefined ? {} : { refreshToken: options.refreshToken }),
    ...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
  }
}

describe('autoclaw credential rotation', () => {
  it('refreshes an expired credential instead of declaring the account dead', async () => {
    home = await mkdtemp(join(tmpdir(), 'autoclaw-rot-'))
    process.env['DSH_HOME'] = home
    // Past the 10-minute lead, so the "usable" scan finds nothing.
    await saveAutoclawCredential(stored({
      accessToken: 'token-expired',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() - 60_000,
    }))

    const fetchMock = vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ code: 0, data: { access_token: 'token-fresh', refresh_token: 'refresh-2', expires_in: 86400 } }),
      { status: 200 },
    ))
    vi.stubGlobal('fetch', fetchMock)

    const answer = await autoclawCredentialFor(AUTOCLAW_CN)
    expect(answer).toBeDefined()
    expect(answer!.accessToken).toBe('token-fresh')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    // The rotated token is persisted, so the next read does not refresh again.
    const again = await autoclawCredentialFor(AUTOCLAW_CN)
    expect(again!.accessToken).toBe('token-fresh')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('hands back the expired credential when the refresh token is refused', async () => {
    home = await mkdtemp(join(tmpdir(), 'autoclaw-rot2-'))
    process.env['DSH_HOME'] = home
    await saveAutoclawCredential(stored({
      accessToken: 'token-expired',
      refreshToken: 'refresh-dead',
      expiresAt: Date.now() - 60_000,
    }))

    const fetchMock = vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ code: 4001, msg: 'refresh token expired' }),
      { status: 200 },
    ))
    vi.stubGlobal('fetch', fetchMock)

    // The caller reads the still-expired expiresAt and reports "expired"
    // (issue #223's signedIn:false), rather than a channel error.
    const answer = await autoclawCredentialFor(AUTOCLAW_CN)
    expect(answer).toBeDefined()
    expect(answer!.accessToken).toBe('token-expired')
    expect(answer!.expiresAt).toBeLessThan(Date.now())
  })

  it('uses a still-fresh credential without touching the network', async () => {
    home = await mkdtemp(join(tmpdir(), 'autoclaw-rot3-'))
    process.env['DSH_HOME'] = home
    await saveAutoclawCredential(stored({
      accessToken: 'token-live',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 24 * 3_600_000,
    }))

    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const answer = await autoclawCredentialFor(AUTOCLAW_CN)
    expect(answer!.accessToken).toBe('token-live')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
