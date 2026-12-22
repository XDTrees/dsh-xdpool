/**
 * #178：密钥被轮换时，不能再让用户去「启动一次 WorkBuddy」。
 *
 * 3.1.0 起 `WorkBuddySkippedFile['reason']` 就有 `key-rotated`，但判定在原始
 * 文本上跑 `"keyId":"…"` 正则 —— 桌面端把信封存成 base64，正则对真实文件
 * 永远不命中；就算命中，`readAtRestKeyById` 的 `undefined` 也同时表示「一个
 * build 都没应答」和「密钥轮换了」，两者被合成同一句「启动一次」。而 3.x 又
 * 把跳过文件列表的渲染整个删掉，于是用户只看到账号莫名其妙少了一个。
 *
 * 这些用例锁三件事：判定分支（纯函数，不启动桌面端）、扫描时的真实标签、
 * 以及文案/渲染不再把两种处置混为一谈。
 */
import { createCipheriv, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  WorkBuddyAccountPool,
  encryptedTokenFailure,
} from '../src/accounts.ts'
import {
  clearAtRestKeyCache,
  deriveAtRestKey,
  deriveAtRestKeyId,
  atRestKeyProbeState,
  probeAtRestKeys,
  readAtRestKeyById,
  setAtRestKeysForTest,
} from '../src/at-rest.ts'
import { skippedFileReasonKey } from '../src/client/lane-helpers.ts'
import { snapshotDirPath } from '../src/account-store.ts'

const ROOT = join(import.meta.dirname, '..')
const accountsSource = readFileSync(join(ROOT, 'src', 'accounts.ts'), 'utf8')
const atRestSource = readFileSync(join(ROOT, 'src', 'at-rest.ts'), 'utf8')
const locales = readFileSync(join(ROOT, 'src', 'client', 'locales.ts'), 'utf8')
const section = readFileSync(join(ROOT, 'src', 'client', 'ChannelPoolSection.tsx'), 'utf8')

/** AAD transcript for one field-framed sym-v1 envelope (mirrors src/at-rest.ts). */
function fieldAad(keyId: string, suite: number): Buffer {
  const AAD_DOMAIN = Buffer.from('WB-AAD\0', 'ascii')
  const u32 = (v: number): Buffer => { const b = Buffer.allocUnsafe(4); b.writeUInt32BE(v); return b }
  const lp = (v: string): Buffer => { const b = Buffer.from(v, 'utf8'); return Buffer.concat([u32(b.length), b]) }
  return Buffer.concat([
    AAD_DOMAIN, Buffer.from([1]),
    lp('WBEV1'), lp('sym-v1'), u32(suite), lp(keyId),
    Buffer.from([2]), Buffer.from([0]), Buffer.from([0]),
  ])
}

/** Seal `plaintext` the way the desktop app does, for a payload JSON string. */
function seal(plaintext: string, payloadJson: string): { $wbEncrypted: 1; envelope: string } {
  const key = deriveAtRestKey(payloadJson)
  const keyId = deriveAtRestKeyId(key)
  const suite = 1
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
  cipher.setAAD(fieldAad(keyId, suite))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return {
    $wbEncrypted: 1,
    envelope: Buffer.from(JSON.stringify({
      suite,
      keyId,
      nonce: nonce.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    })).toString('base64'),
  }
}

const OLD_PAYLOAD = JSON.stringify({ atRestSecretKey: 'unit-test-at-rest-payload-old' })
const NEW_PAYLOAD = JSON.stringify({ atRestSecretKey: 'unit-test-at-rest-payload-new' })
const OLD_KEY_ID = deriveAtRestKeyId(deriveAtRestKey(OLD_PAYLOAD))
const NEW_KEY_ID = deriveAtRestKeyId(deriveAtRestKey(NEW_PAYLOAD))

afterEach(() => {
  clearAtRestKeyCache()
  vi.unstubAllEnvs()
})

describe('#178 rotated-key classification is pure and honest', () => {
  it('calls a key id no installed build produces "key-rotated"', () => {
    expect(encryptedTokenFailure(seal('token', OLD_PAYLOAD), [NEW_KEY_ID])).toBe('key-rotated')
    expect(encryptedTokenFailure(seal('token', OLD_PAYLOAD), [NEW_KEY_ID, 'other'])).toBe('key-rotated')
  })

  it('never blames rotation when no build answered at all', () => {
    // Empty set = not installed / not running / probe timed out / negative cache.
    // All of those are fixable, so the honest label is still `encrypted`.
    expect(encryptedTokenFailure(seal('token', OLD_PAYLOAD), [])).toBe('encrypted')
  })

  it('never blames rotation when only SOME builds answered', () => {
    /*
     * Domestic build answered, international build timed out. The missing id
     * may belong to the build that never answered, so the honest label is
     * retryable "probe incomplete" — not "the vendor rotated the key" (#178).
     */
    expect(encryptedTokenFailure(seal('token', OLD_PAYLOAD), {
      keyIds: [NEW_KEY_ID],
      complete: false,
    })).toBe('key-probe-incomplete')
    expect(encryptedTokenFailure(seal('token', OLD_PAYLOAD), {
      keyIds: [],
      complete: false,
    })).toBe('encrypted')
    expect(atRestKeyProbeState()).toMatchObject({ complete: false, keyIds: [] })
  })

  it('counts a failed build without discarding the successful one', async () => {
    const partial = await probeAtRestKeys(['domestic.exe', 'international.exe'], async executable => {
      if (executable === 'domestic.exe') return OLD_PAYLOAD
      throw new Error('probe timed out')
    })
    expect(partial.complete).toBe(false)
    expect(partial.attempted).toBe(2)
    expect(partial.failed).toBe(1)
    expect(partial.keys.map(entry => entry.keyId)).toEqual([OLD_KEY_ID])

    const complete = await probeAtRestKeys(['domestic.exe', 'international.exe'], async () => OLD_PAYLOAD)
    expect(complete.complete).toBe(true)
    expect(complete.failed).toBe(0)
    expect(complete.keys).toHaveLength(2)
  })

  it('does not turn a cached partial sweep into rotation on a later lookup', async () => {
    setAtRestKeysForTest(
      [{ keyId: NEW_KEY_ID, key: deriveAtRestKey(NEW_PAYLOAD) }],
      { complete: false, attempted: 2, failed: 1 },
    )
    // The backoff prevents a spawn here; this is the path a scan takes when a
    // credential names a key the partial sweep did not see.
    await expect(readAtRestKeyById(OLD_KEY_ID)).resolves.toBeUndefined()
    const state = atRestKeyProbeState()
    expect(state).toMatchObject({ complete: false, attempted: 2, failed: 1 })
    expect(encryptedTokenFailure(seal('token', OLD_PAYLOAD), state)).toBe('key-probe-incomplete')
  })

  it('keeps the matching key as encrypted, not rotation', () => {
    expect(encryptedTokenFailure(seal('token', OLD_PAYLOAD), [OLD_KEY_ID])).toBe('encrypted')
  })

  it('returns undefined when the envelope itself cannot be read', () => {
    expect(encryptedTokenFailure({ $wbEncrypted: 1, envelope: 'not-base64' }, [NEW_KEY_ID])).toBeUndefined()
    expect(encryptedTokenFailure({ $wbEncrypted: 1, envelope: '' }, [NEW_KEY_ID])).toBeUndefined()
  })

  it('reads the key id through the envelope decoder, not the raw text', () => {
    // The old regex only matched a literal `"keyId":"…"`; the desktop app stores
    // the envelope as base64, so this branch was unreachable on real files.
    expect(accountsSource).toContain('encryptedFieldKeyId(token)')
    expect(accountsSource).toContain('atRestKeyProbeState()')
    // The old implementation scanned the raw JSON text for a keyId and read the
    // `exec(text)?.[1]` capture; both are gone.
    expect(accountsSource).not.toContain('exec(text)?.[1]')
    expect(atRestSource).toContain('export function atRestKeyProbeState(): {')
  })
})

describe('#178 the scan labels a rotated credential as rotated', () => {
  const plain = JSON.stringify({
    auth: {
      accessToken: 'plain-token',
      refreshToken: 'plain-refresh',
      expiresAt: Date.now() + 3_600_000,
      refreshExpiresAt: Date.now() + 86_400_000,
      domain: 'www.workbuddy.cn',
    },
    account: { uid: 'uid-plain', uin: 'uin-plain', nickname: 'plain' },
  })

  function sealedCredential(payloadJson: string): string {
    return JSON.stringify({
      auth: {
        accessToken: seal('token-abc', payloadJson),
        refreshToken: seal('refresh-abc', payloadJson),
        expiresAt: Date.now() + 3_600_000,
        refreshExpiresAt: Date.now() + 86_400_000,
        domain: 'www.workbuddy.cn',
      },
      account: { uid: 'uid-sealed', uin: 'uin-sealed', nickname: 'sealed' },
    })
  }

  function dirWith(contents: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'xdpool-keyrot-178-'))
    for (const [name, text] of Object.entries(contents)) writeFileSync(join(dir, name), text)
    return dir
  }

  /**
   * Point DSH_HOME at a fresh directory before touching the pool.
   *
   * `authDirs` only redirects the EXPLICIT source; `scanTransaction()` always
   * scans (and may prune) the default snapshot directory. Without this the test
   * could read or unlink a real user's snapshots (#335). Temporary directories
   * are left for the OS to reclaim: repository policy forbids permanent
   * deletion, including test cleanup.
   */
  function isolateDshHome(): string {
    const home = mkdtempSync(join(tmpdir(), 'xdpool-keyrot-home-178-'))
    vi.stubEnv('DSH_HOME', home)
    mkdirSync(join(home, '.xdpool'), { recursive: true })
    expect(snapshotDirPath().startsWith(home)).toBe(true)
    return home
  }

  it('reports key-rotated when a build answered but the sealed key id is unknown', async () => {
    isolateDshHome()
    // Seeding the cache is what "a build answered" means, and it also keeps the
    // scan from spawning the real desktop app.
    setAtRestKeysForTest([{ keyId: NEW_KEY_ID, key: deriveAtRestKey(NEW_PAYLOAD) }])
    const dir = dirWith({
      'workbuddy-desktop.plain.info': plain,
      'workbuddy-desktop.sealed.info': sealedCredential(OLD_PAYLOAD),
    })
    const pool = new WorkBuddyAccountPool({ authDirs: [dir], logger: { warn() {} } })
    const accounts = await pool.scan()
    expect(accounts).toHaveLength(1)
    expect(accounts[0]?.label).toContain('plain')
    const skipped = pool.skippedFilesInOrder()
    expect(skipped).toHaveLength(1)
    expect(skipped[0]?.reason).toBe('key-rotated')
  }, 60_000)

  it('reports encrypted, not rotation, when the key id is known but cannot open the field', async () => {
    /*
     * A build answered (the key id IS in the set) yet the material is wrong —
     * a corrupt envelope or an unsupported suite. The label must stay
     * `encrypted`: "the key was rotated" would tell the user to sign in again,
     * which is not what a broken ciphertext needs.
     */
    isolateDshHome()
    setAtRestKeysForTest([{ keyId: OLD_KEY_ID, key: deriveAtRestKey(NEW_PAYLOAD) }])
    const dir = dirWith({ 'workbuddy-desktop.sealed.info': sealedCredential(OLD_PAYLOAD) })
    const pool = new WorkBuddyAccountPool({ authDirs: [dir], logger: { warn() {} } })
    await pool.scan()
    const skipped = pool.skippedFilesInOrder()
    expect(skipped).toHaveLength(1)
    expect(skipped[0]?.reason).toBe('encrypted')
  }, 60_000)

  it('reports key-probe-incomplete, never key-rotated, when a build did not answer', async () => {
    isolateDshHome()
    /*
     * Domestic build answered with NEW_KEY_ID; the international build timed
     * out. A credential sealed under OLD_KEY_ID may belong to that build, so
     * rotation is not provable (#178).
     */
    setAtRestKeysForTest(
      [{ keyId: NEW_KEY_ID, key: deriveAtRestKey(NEW_PAYLOAD) }],
      { complete: false, attempted: 2, failed: 1 },
    )
    const dir = dirWith({ 'workbuddy-desktop.sealed.info': sealedCredential(OLD_PAYLOAD) })
    const pool = new WorkBuddyAccountPool({ authDirs: [dir], logger: { warn() {} } })
    await pool.scan()
    const skipped = pool.skippedFilesInOrder()
    expect(skipped).toHaveLength(1)
    expect(skipped[0]?.reason).toBe('key-probe-incomplete')
  }, 60_000)
})

describe('#178 the two remedies never share one sentence', () => {
  it('maps every reason to its own locale key', () => {
    expect(skippedFileReasonKey('encrypted')).toBe('row.skippedEncrypted')
    expect(skippedFileReasonKey('key-rotated')).toBe('row.skippedKeyRotated')
    expect(skippedFileReasonKey('key-probe-incomplete')).toBe('row.skippedKeyProbeIncomplete')
    expect(skippedFileReasonKey('unreadable')).toBe('row.skippedUnreadable')
    expect(skippedFileReasonKey('malformed')).toBe('row.skippedMalformed')
    expect(skippedFileReasonKey('expired')).toBe('row.skippedExpired')
    // An unknown future reason must not crash the card.
    expect(skippedFileReasonKey('something-new')).toBe('row.skippedEncrypted')
  })

  it('dropped the "start WorkBuddy once" advice in both languages', () => {
    expect(locales).not.toContain('启动一次 WorkBuddy 才能取到密钥')
    expect(locales).not.toContain('start WorkBuddy once so its key can be read')
    // The rotated copy is its own sentence, present once per language.
    expect(locales.match(/'row\.skippedKeyRotated':/gu)).toHaveLength(2)
    expect(locales).toContain('密钥已轮换')
    expect(locales).toContain('at-rest key rotated')
  })

  it('tells the reader to retry an incomplete probe, never to delete the file', () => {
    expect(locales.match(/'row\.skippedKeyProbeIncomplete':/gu)).toHaveLength(2)
    const skippedCopy = locales
      .split('\n')
      .filter(line => line.includes("'row.skipped"))
      .join('\n')
    expect(skippedCopy).not.toMatch(/删除|delete/iu)
  })

  it('renders the skipped files instead of leaving the count unexplained', () => {
    expect(section).toContain("t?.('row.skippedFiles', { count: chosenEntry.skippedFiles.length })")
    expect(section).toContain('skippedFileReasonKey(file.reason)')
    expect(section).toContain('chosenEntry.skippedFiles.slice(0, 3)')
  })
})
