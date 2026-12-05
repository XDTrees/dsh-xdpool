import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withAccountStoreTransaction } from '../src/account-store.ts'

/**
 * The store transaction takes a cross-process lock file.
 *
 * The original rule was "any orphan fails closed", which bricked the store: a
 * crash between create and release left an empty lock, and from then on every
 * scan/repair/write was refused until the file was deleted by hand. Found on
 * the real profile on 2026-12-05, where the leftover lock blocked the plugin's
 * own recovery path.
 *
 * The rule now is narrower: reclaim only a lock whose recorded owner is
 * provably dead on THIS host; anything else (live pid, other host, no readable
 * owner record) still fails closed.
 */

/** A directory of our own, so the per-path promise chain never shares state. */
function storePath(): string {
  return join(mkdtempSync(join(tmpdir(), 'xd-lock-')), 'accounts.json')
}

/**
 * A pid that is guaranteed not to be running: a child that already exited.
 *
 * Computed once — spawning a node child per test is slow enough to push this
 * file over the default timeout when the whole suite runs in parallel.
 */
let cachedDeadPid: number | undefined
function deadPid(): number {
  if (cachedDeadPid !== undefined) return cachedDeadPid
  const result = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  if (typeof result.pid !== 'number' || result.pid <= 0) throw new Error('could not observe a child pid')
  cachedDeadPid = result.pid
  return cachedDeadPid
}

beforeEach(() => {
  /* Keep the fail-closed cases from costing the full production 5 s each. */
  vi.stubEnv('DSH_XDPOOL_STORE_LOCK_WAIT_MS', '80')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('a leftover account-store lock', () => {
  it('is reclaimed when its recorded owner is dead, and the lock is released', async () => {
    const path = storePath()
    writeFileSync(`${path}.lock`, JSON.stringify({ pid: deadPid(), host: hostname(), startedAt: '2026-12-05T00:00:00.000Z' }))
    await expect(withAccountStoreTransaction(path, async () => 'written')).resolves.toBe('written')
    expect(existsSync(`${path}.lock`)).toBe(false)
  }, 20_000)

  it('is NOT stolen from a live owner on this host', async () => {
    const path = storePath()
    writeFileSync(`${path}.lock`, JSON.stringify({ pid: process.pid, host: hostname(), startedAt: '2026-12-05T00:00:00.000Z' }))
    await expect(withAccountStoreTransaction(path, async () => 'written')).rejects.toThrow(/locked by pid/)
    /* The live owner's lock must still be there. */
    expect(existsSync(`${path}.lock`)).toBe(true)
  }, 20_000)

  it('is NOT stolen when it carries no readable owner record', async () => {
    const path = storePath()
    writeFileSync(`${path}.lock`, '')
    await expect(withAccountStoreTransaction(path, async () => 'written')).rejects.toThrow(/unidentifiable owner/)
    expect(existsSync(`${path}.lock`)).toBe(true)
  })

  it('records its own owner while held, then releases it', async () => {
    const path = storePath()
    const seen = await withAccountStoreTransaction(path, async () => {
      return JSON.parse(readFileSync(`${path}.lock`, 'utf8')) as { pid?: number; host?: string }
    })
    expect(seen.pid).toBe(process.pid)
    expect(seen.host).toBe(hostname())
    expect(existsSync(`${path}.lock`)).toBe(false)
  })
})
