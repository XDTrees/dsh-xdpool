/**
 * Re-login through the channel pack must beat an old, revoked credential.
 *
 * Root cause (P0): `packCredentialToWorkBuddy` never records `lastRefreshAtMs`,
 * and `compareFreshness` compared `lastRefreshAtMs ?? 0`. A fresh sign-in
 * therefore scored 0 and always lost to the pool's older credential — which,
 * if it had ever been refreshed or revoked, carried a positive timestamp. The
 * scan never replaced it, `signedInAgain` never fired, and the account sat on
 * "已被上游吊销" forever even after a successful re-login.
 *
 * The fix compares `credentialIssuedAtMs` (lastRefreshAtMs → JWT iat →
 * expiresAtMs - expiresInSec) so a JWT-backed re-login is honestly newer.
 */

import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  WorkBuddyAccountPool,
  compareFreshness,
  isFresher,
  type WorkBuddyAccount,
  type WorkBuddyCredential,
} from '../src/accounts.ts'

/** A JWT whose payload carries only `iat` (seconds), which is all we decode. */
function jwt(iatSec: number): string {
  const enc = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${enc({ alg: 'none', typ: 'JWT' })}.${enc({ iat: iatSec })}.sig`
}

/** A credential shaped like the one `packCredentialToWorkBuddy` produces. */
function packCredential(overrides: Partial<WorkBuddyCredential>): WorkBuddyCredential {
  return {
    accessToken: 'at',
    refreshToken: 'rt',
    expiresAtMs: Date.now() + 3_600_000,
    domain: 'www.workbuddy.cn',
    sourcePath: 'channel-pack:workbuddy:ref',
    ...overrides,
  }
}

/** Point DSH_HOME at a fresh temp dir so `scan()` never touches the real one. */
function isolatedHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'xdpool-freshness-home-'))
  mkdirSync(join(home, '.xdpool'), { recursive: true })
  vi.stubEnv('DSH_HOME', home)
  return home
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('compareFreshness: a channel-pack re-login outranks the revoked old credential', () => {
  const nowSec = Math.floor(Date.now() / 1000)

  it('isFresher treats the JWT-iat re-login (no lastRefreshAtMs) as newer', () => {
    // Both are channel-pack (rank 1), so the issue time decides. The old one has
    // a positive lastRefreshAtMs AND a longer stored expiry — the trap that made
    // expiry-based rules keep a dead token.
    const old = packCredential({
      accessToken: jwt(nowSec - 7200),
      refreshToken: 'revoked-rt',
      expiresAtMs: Date.now() + 9 * 86_400_000,
      lastRefreshAtMs: Date.now() - 7_200_000,
      sourcePath: 'channel-pack:workbuddy:OLD',
    })
    const fresh = packCredential({
      accessToken: jwt(nowSec),
      refreshToken: 'fresh-rt',
      expiresAtMs: Date.now() + 3_600_000,
      sourcePath: 'channel-pack:workbuddy:NEW',
    })

    expect(compareFreshness(fresh, old, new Set())).toBeLessThan(0)
    expect(isFresher(fresh, old, new Set())).toBe(true)
    // And it is not just picking the longer stored expiry:
    expect(isFresher(old, fresh, new Set())).toBe(false)
  })

  it('does NOT swap two same-source rows with the same issue time', () => {
    const issuedSec = nowSec - 60
    const base: Partial<WorkBuddyCredential> = {
      accessToken: jwt(issuedSec),
      refreshToken: 'same-rt',
      expiresAtMs: 5_000_000_000_000,
      sourcePath: 'channel-pack:workbuddy:SAME',
    }
    const a = packCredential(base)
    const b = packCredential(base)
    expect(isFresher(a, b, new Set())).toBe(false)
  })
})

describe('scanTransaction: re-login replaces the credential and clears revoked/dead marks', () => {
  it('keeps the new sourcePath and drops revokedRefreshSha256 / credentialDeadUntilMs', async () => {
    isolatedHome()
    const dir = mkdtempSync(join(tmpdir(), 'wbpool-relogin-'))
    const pool = new WorkBuddyAccountPool({ authDirs: [dir], logger: { warn() {} } })
    const nowSec = Math.floor(Date.now() / 1000)

    const oldCred = packCredential({
      accessToken: jwt(nowSec - 7200),
      refreshToken: 'revoked-rt',
      expiresAtMs: Date.now() + 9 * 86_400_000,
      lastRefreshAtMs: Date.now() - 7_200_000,
      uin: 'uin-relogin',
      nickname: 'relogin',
      sourcePath: 'channel-pack:workbuddy:OLD',
    })
    pool.applyExternalSource(async () => [oldCred])
    await pool.scan()

    // Leave it in the exact state a revoked refresh produces: dead + revoked.
    const live = (pool as unknown as { accounts: WorkBuddyAccount[] }).accounts[0]!
    live.credentialDeadUntilMs = Date.now() + 3_600_000
    live.revokedRefreshSha256 = createHash('sha256')
      .update(`workbuddy-refresh\0revoked-rt`)
      .digest('hex')
    expect(pool.deadCredentials()).toHaveLength(1)

    // Re-login: a NEW channel-pack credential, no lastRefreshAtMs, newer JWT iat.
    const newCred = packCredential({
      accessToken: jwt(nowSec),
      refreshToken: 'fresh-rt',
      expiresAtMs: Date.now() + 3_600_000,
      uin: 'uin-relogin',
      nickname: 'relogin',
      sourcePath: 'channel-pack:workbuddy:NEW',
    })
    pool.applyExternalSource(async () => [newCred])
    const accounts = await pool.scan()

    expect(accounts).toHaveLength(1)
    const merged = accounts[0]!
    expect(merged.credential.accessToken).toBe(newCred.accessToken)
    expect(merged.credential.sourcePath).toBe('channel-pack:workbuddy:NEW')
    expect(merged.revokedRefreshSha256).toBeUndefined()
    expect(merged.credentialDeadUntilMs ?? 0).toBe(0)
    expect(pool.deadCredentials()).toHaveLength(0)
  })
})
