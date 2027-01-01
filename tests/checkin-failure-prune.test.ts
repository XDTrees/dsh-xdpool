/**
 * Stale 签到 failure badges must clear on recovery, not on every healthy render.
 *
 * `checkinFailed` is a per-row Map written by `claimOne()`. Left alone, an old
 * red "签到失败：…" stayed on screen next to "今日已签"/"正常" long after the
 * reason was gone. The tempting fix — clear whenever `!credentialDead` — is
 * wrong: a healthy account whose ordinary 签到 got a real HTTP 500 must keep its
 * message until the user retries.
 *
 * `pruneCheckinFailures` therefore clears only on positive evidence:
 *   - the account is now confirmed signed in today, or
 *   - its credential recovered (credentialDead true → false).
 */

import { describe, expect, it } from 'vitest'
import { pruneCheckinFailures } from '../src/client/pool-health.ts'

const failure = new Map<string, string>([['acct', '上游返回 500']])

describe('pruneCheckinFailures', () => {
  it('clears the old key once the account is confirmed signed in today', () => {
    const next = pruneCheckinFailures({
      failed: failure,
      wasDead: new Map([['acct', false]]),
      isDead: new Map([['acct', false]]),
      confirmedToday: new Set(['acct']),
    })
    expect(next.has('acct')).toBe(false)
  })

  it('clears the old key when the credential recovers (dead true → false)', () => {
    const next = pruneCheckinFailures({
      failed: failure,
      wasDead: new Map([['acct', true]]),
      isDead: new Map([['acct', false]]),
      confirmedToday: new Set(),
    })
    expect(next.has('acct')).toBe(false)
  })

  it('keeps a healthy account’s ordinary failure (no false clearing)', () => {
    const next = pruneCheckinFailures({
      failed: failure,
      wasDead: new Map([['acct', false]]),
      isDead: new Map([['acct', false]]),
      confirmedToday: new Set(),
    })
    // Same reference means a React state setter is a no-op; the message stands.
    expect(next).toBe(failure)
    expect(next.get('acct')).toBe('上游返回 500')
  })

  it('does not clear a healthy account on the first render (no prior snapshot)', () => {
    const next = pruneCheckinFailures({
      failed: failure,
      wasDead: new Map(),
      isDead: new Map([['acct', false]]),
      confirmedToday: new Set(),
    })
    expect(next.has('acct')).toBe(true)
  })
})
