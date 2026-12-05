import { mkdtemp, writeFile, unlink, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { WorkBuddyAccountPool } from '../src/accounts.ts'

it('reports an available pool when a different account has a revoked session', async () => {
  const pool = new WorkBuddyAccountPool({ authDirs: [] })
  pool.applyExternalSource(async () => ['a', 'b'].map(uid => ({
    uid, accessToken: uid, refreshToken: uid, domain: '', sourcePath: `channel-pack:buddy:${uid}`,
    expiresAtMs: Date.now() + 3600000,
  })))
  await pool.scan()
  pool.penalizeCredentialDead(pool.list()[0]!.id)
  expect(pool.unavailableReason('hy4-preview', 'cn').reason).toBe('none')
})

it.each(['missing', 'replaced'])('does not rank a remembered live credential over the current sign-in (%s)', async kind => {
  const dir = await mkdtemp(join(tmpdir(), 'xd-current-'))
  try {
    const path = join(dir, 'workbuddy-desktop.info')
    const doc = (uid: string) => JSON.stringify({ auth: { accessToken: 'old', refreshToken: 'old', expiresAt: Date.now() + 9000000, domain: '' }, account: { uid } })
    await writeFile(path, doc('same'))
    const pool = new WorkBuddyAccountPool({ authDirs: [dir] })
    await pool.scan()
    if (kind === 'missing') await unlink(path)
    else await writeFile(path, doc('someone-else'))
    pool.applyExternalSource(async () => [{ uid: 'same', accessToken: 'new', refreshToken: 'new',
      expiresAtMs: Date.now() + 3600000, domain: '', sourcePath: 'channel-pack:buddy:same' }])
    expect((await pool.scan()).find(a => a.credential.uid === 'same')?.credential.accessToken).toBe('new')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
