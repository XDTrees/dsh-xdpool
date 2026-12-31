import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { checkForUpdate, resetUpdateCache, resolveUpdateTarget } from '../src/update-check.ts'
import { getUpdateChannel, readUpdateState, setUpdateChannel } from '../src/update-store.ts'
import { installTarget, updateToLatest } from '../src/update-install.ts'
import { POOL_VERSION } from '../src/version.ts'

const SHA_A = 'a1'.repeat(20)
const SHA_B = 'b2'.repeat(20)
const NPM_HEAD = '1913b65c16f31c5583f201e9e13a7a5ce6befb54'

const roots: string[] = []
let dshHome = ''
let profile = ''
let profilePkgPath = ''
let lockPath = ''
let userDataFile = ''

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, 'utf8')
}

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'xdpool-update-chan-test-'))
  roots.push(root)
  dshHome = join(root, 'dsh-home')
  profile = join(dshHome, 'profiles', 'desktop')
  profilePkgPath = join(profile, 'package.json')
  lockPath = join(profile, 'pnpm-lock.yaml')
  userDataFile = join(dshHome, '.xdpool', 'accounts.json')
  write(profilePkgPath, `${JSON.stringify({
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: { 'dsh-xdpool': POOL_VERSION, 'some-other-plugin': '1.0.0' },
  }, null, 2)}\n`)
  write(lockPath, "lockfileVersion: '9.0'\nlock-old: true\n")
  write(userDataFile, '{"accounts":[{"label":"DO-NOT-TOUCH"}]}\n')
  // Simulate an old version already installed in node_modules.
  writeInstalled('3.8.0', 'old-sha')

  vi.stubEnv('DSH_HOME', dshHome)
  vi.stubEnv('DSH_PROFILE_DIR', profile)
  resetUpdateCache()
})

afterEach(() => {
  resetUpdateCache()
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function writeInstalled(version: string, tag: string): void {
  const dir = join(profile, 'node_modules', 'dsh-xdpool')
  write(join(dir, 'package.json'), JSON.stringify({ name: 'dsh-xdpool', version }))
  write(join(dir, 'lib', 'index.js'), `// ${tag} index ${version}`)
  write(join(dir, 'lib', 'client.js'), `// ${tag} client ${version}`)
}

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512, 0)
  header.write(name.slice(0, 100), 0, 'utf8')
  header.write('0000644\0', 100, 'ascii')
  header.write('0000000\0', 108, 'ascii')
  header.write('0000000\0', 116, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii')
  header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'ascii')
  header.write('        ', 148, 'ascii')
  header.write('0', 156, 'ascii')
  header.write('ustar\0', 257, 'ascii')
  header.write('00', 263, 'ascii')
  let sum = 0
  for (let i = 0; i < 512; i += 1) sum += header[i]!
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  return header
}

function makeTarGz(files: Array<[string, string]>): Buffer {
  const parts: Buffer[] = []
  for (const [name, content] of files) {
    const data = Buffer.from(content, 'utf8')
    parts.push(tarHeader(name, data.length), data)
    const pad = (512 - (data.length % 512)) % 512
    if (pad > 0) parts.push(Buffer.alloc(pad, 0))
  }
  parts.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(parts))
}

function repoTarGz(rootPrefix: string, version: string, opts: { omitLibClient?: boolean } = {}): Buffer {
  const files: Array<[string, string]> = [
    [`${rootPrefix}/package.json`, JSON.stringify({ name: 'dsh-xdpool', version })],
    [`${rootPrefix}/lib/index.js`, `// committed built lib/index.js for ${version}\n`],
  ]
  if (!opts.omitLibClient) files.push([`${rootPrefix}/lib/client.js`, `// committed built lib/client.js for ${version}\n`])
  return makeTarGz(files)
}

interface MockServerOptions {
  devSha?: string
  stableVersion?: string
  tarballForUrl?: (url: string) => Response | undefined
  failAtomStatus?: number
}

/** Offline mock fetch covering Atom, raw package.json, npm registry and tarball URLs. */
function mockFetch(opts: MockServerOptions = {}): { fetchImpl: typeof fetch; calls: string[] } {
  const calls: string[] = []
  const fetchImpl = vi.fn(async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    calls.push(url)
    expect(url.startsWith('https://api.github.com/')).toBe(false) // avoid rate-limited API by contract
    if (url.endsWith('/commits/dev.atom')) {
      if (opts.failAtomStatus !== undefined) return new Response('forbidden', { status: opts.failAtomStatus })
      const sha = opts.devSha ?? SHA_A
      return new Response(`<?xml version="1.0"?><feed><entry><id>tag:github.com,2008:Grit::Commit/${sha}</id></entry></feed>`, { status: 200 })
    }
    if (url.includes(`raw.githubusercontent.com/XDTrees/dsh-xdpool/`)) {
      const version = opts.stableVersion ?? POOL_VERSION
      return new Response(JSON.stringify({ name: 'dsh-xdpool', version }), { status: 200 })
    }
    if (url === 'https://registry.npmjs.org/dsh-xdpool/latest') {
      const version = opts.stableVersion ?? POOL_VERSION
      return new Response(JSON.stringify({
        name: 'dsh-xdpool',
        version,
        gitHead: NPM_HEAD,
        dist: { tarball: `https://registry.npmjs.org/dsh-xdpool/-/dsh-xdpool-${version}.tgz` },
      }), { status: 200 })
    }
    const custom = opts.tarballForUrl?.(url)
    if (custom !== undefined) return custom
    if (url.startsWith('https://codeload.github.com/XDTrees/dsh-xdpool/tar.gz/')) {
      const sha = url.split('/').pop()!
      return new Response(repoTarGz(`dsh-xdpool-${sha}`, POOL_VERSION), { status: 200 })
    }
    if (url.startsWith('https://registry.npmjs.org/dsh-xdpool/-/dsh-xdpool-')) {
      return new Response(repoTarGz('package', opts.stableVersion ?? POOL_VERSION), { status: 200 })
    }
    return new Response('unexpected url', { status: 500 })
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

/** Simulates a successful pnpm sync that updates lockfile and node_modules for the written spec. */
async function pnpmSimSync(prof: string, _timeoutMs?: number): Promise<{ ok: boolean; detail: string }> {
  write(join(prof, 'pnpm-lock.yaml'), `lockfileVersion: '9.0'\nlock-synced: ${POOL_VERSION}\n`)
  writeInstalled(POOL_VERSION, 'installed')
  return { ok: true, detail: 'mock pnpm sync ok' }
}

describe('channel resolution and equal-version branch commits', () => {
  it('resolves dev target to immutable SHA tarball + pinned github spec (never api.github.com)', async () => {
    const { fetchImpl, calls } = mockFetch({ devSha: SHA_A })
    const target = await resolveUpdateTarget('dev', { fetchImpl })
    expect(target.channel).toBe('dev')
    expect(target.sha).toBe(SHA_A)
    expect(target.version).toBe(POOL_VERSION)
    expect(target.tarballUrl).toBe(`https://codeload.github.com/XDTrees/dsh-xdpool/tar.gz/${SHA_A}`)
    expect(target.spec).toBe(`github:XDTrees/dsh-xdpool#${SHA_A}`)
    expect(calls.some(u => u.endsWith('/commits/dev.atom'))).toBe(true)
  })

  it('detects dev updates even when package.json version stays 3.9.0, and only after last installed SHA', async () => {
    const first = mockFetch({ devSha: SHA_A })
    const s1 = await checkForUpdate({ channel: 'dev', installedSha: SHA_A, previousChannel: 'dev', fetchImpl: first.fetchImpl, force: true })
    expect(s1.newer).toBe(false) // same semver
    expect(s1.updateAvailable).toBe(false) // already at SHA_A

    const advanced = mockFetch({ devSha: SHA_B })
    const s2 = await checkForUpdate({ channel: 'dev', installedSha: SHA_A, previousChannel: 'dev', fetchImpl: advanced.fetchImpl, force: true })
    expect(s2.newer).toBe(false) // version string still 3.9.0
    expect(s2.updateAvailable).toBe(true) // commit SHA moved -> must offer update
    expect(s2.remoteSha).toBe(SHA_B)
    expect(s2.currentSha).toBe(SHA_A)
  })

  it('persists channel preference (default stable) atomically in plugin data dir', () => {
    expect(getUpdateChannel(process.env)).toBe('stable')
    setUpdateChannel('dev')
    expect(getUpdateChannel(process.env)).toBe('dev')
    expect(JSON.parse(readFileSync(join(dshHome, '.xdpool', 'update-preferences.json'), 'utf8'))).toMatchObject({ channel: 'dev' })
    setUpdateChannel('stable')
    expect(getUpdateChannel(process.env)).toBe('stable')
  })
})

describe('stable ↔ dev bidirectional switching and same-version progression', () => {
  it('stable → dev installs pinned commit, next dev commit updates with equal version, dev → stable switches back to official npm release', async () => {
    const server = mockFetch({ devSha: SHA_A })
    setUpdateChannel('dev')
    const r1 = await updateToLatest({ fetchImpl: server.fetchImpl, syncImpl: (p) => pnpmSimSync(p) })
    expect(r1.ok, r1.error).toBe(true)
    expect(r1.channel).toBe('dev')
    expect(r1.sha).toBe(SHA_A)
    expect(r1.restartRequired).toBe(true)
    expect(JSON.parse(readFileSync(profilePkgPath, 'utf8')).dependencies['dsh-xdpool']).toBe(`github:XDTrees/dsh-xdpool#${SHA_A}`)
    expect(readUpdateState()?.sha).toBe(SHA_A)
    expect(readUpdateState()?.channel).toBe('dev')
    expect(readFileSync(userDataFile, 'utf8')).toContain('DO-NOT-TOUCH')

    // origin/dev advances with unchanged package.json version: must still install!
    const server2 = mockFetch({ devSha: SHA_B })
    const r2 = await updateToLatest({ fetchImpl: server2.fetchImpl, syncImpl: (p) => pnpmSimSync(p) })
    expect(r2.ok, r2.error).toBe(true)
    expect(r2.sha).toBe(SHA_B)
    expect(JSON.parse(readFileSync(profilePkgPath, 'utf8')).dependencies['dsh-xdpool']).toBe(`github:XDTrees/dsh-xdpool#${SHA_B}`)

    // Switch back to stable even though npm stable version is also 3.9.0 (downgrade/reinstall).
    setUpdateChannel('stable')
    const server3 = mockFetch({ stableVersion: POOL_VERSION })
    const r3 = await updateToLatest({ fetchImpl: server3.fetchImpl, syncImpl: (p) => pnpmSimSync(p) })
    expect(r3.ok, r3.error).toBe(true)
    expect(r3.channel).toBe('stable')
    expect(r3.restartRequired).toBe(true)
    expect(JSON.parse(readFileSync(profilePkgPath, 'utf8')).dependencies['dsh-xdpool']).toBe(POOL_VERSION)
    expect(readUpdateState()?.channel).toBe('stable')

    // Re-checking right away on unchanged stable: explicit alreadyUpToDate, no fake update, no extra pnpm run.
    const server4 = mockFetch({ stableVersion: POOL_VERSION })
    let syncCalled = 0
    const r4 = await updateToLatest({
      fetchImpl: server4.fetchImpl,
      syncImpl: async (p) => { syncCalled += 1; return pnpmSimSync(p) },
    })
    expect(r4.ok).toBe(true)
    expect(r4.alreadyUpToDate).toBe(true)
    expect(r4.restartRequired).toBe(false)
    expect(syncCalled).toBe(0)

    // Explicit reinstall/repair button still works when asked.
    const r5 = await updateToLatest({
      forceReinstall: true,
      fetchImpl: server4.fetchImpl,
      syncImpl: (p) => pnpmSimSync(p),
    })
    expect(r5.ok).toBe(true)
    expect(r5.alreadyUpToDate).not.toBe(true)
  })
})

describe('failure safety: network, verification, sync and fake-success rollback', () => {
  function snapshotProfile(): { pkg: string; lock: string; installed: string } {
    return {
      pkg: readFileSync(profilePkgPath, 'utf8'),
      lock: readFileSync(lockPath, 'utf8'),
      installed: readFileSync(join(profile, 'node_modules', 'dsh-xdpool', 'package.json'), 'utf8'),
    }
  }

  it('network failure during tarball download leaves package.json, lockfile and user data untouched', async () => {
    setUpdateChannel('dev')
    const before = snapshotProfile()
    const server = mockFetch({ tarballForUrl: () => { throw new TypeError('fetch failed') } })
    const r = await updateToLatest({ fetchImpl: server.fetchImpl, syncImpl: pnpmSimSync })
    expect(r.ok).toBe(false)
    expect(r.error).toBeTruthy()
    expect(r.steps?.at(-1)).toMatchObject({ id: 'download', ok: false })
    expect(snapshotProfile()).toEqual(before)
    expect(readFileSync(userDataFile, 'utf8')).toContain('DO-NOT-TOUCH')
  })

  it('Atom / GitHub branch check failure surfaces HTTP status and never touches profile', async () => {
    setUpdateChannel('dev')
    const before = snapshotProfile()
    const server = mockFetch({ failAtomStatus: 403 })
    const r = await updateToLatest({ fetchImpl: server.fetchImpl, syncImpl: pnpmSimSync })
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/403/u)
    expect(r.steps ?? []).toHaveLength(0)
    expect(snapshotProfile()).toEqual(before)
  })

  it('rejects tarball missing prebuilt lib/ without running pnpm build or touching package.json', async () => {
    setUpdateChannel('dev')
    const before = snapshotProfile()
    const server = mockFetch({
      tarballForUrl: (url) => url.includes('codeload.github.com')
        ? new Response(repoTarGz(`dsh-xdpool-${SHA_A}`, POOL_VERSION, { omitLibClient: true }))
        : undefined,
    })
    let syncCalled = 0
    const r = await updateToLatest({
      fetchImpl: server.fetchImpl,
      syncImpl: async (p) => { syncCalled += 1; return pnpmSimSync(p) },
    })
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/lib\/client\.js/u)
    expect(r.steps?.map(s => [s.id, s.ok])).toEqual([['download', true], ['verify', false]])
    expect(syncCalled).toBe(0)
    expect(snapshotProfile()).toEqual(before)
    expect(existsSync(join(dshHome, '.xdpool', 'pre-update'))).toBe(false)
  })

  it('rejects corrupted gzip, wrong package version and path traversal entries safely', async () => {
    const devTarget = await resolveUpdateTarget('dev', { fetchImpl: mockFetch().fetchImpl })

    // 1. Valid gzip magic but non-tar garbage inside.
    const garbage = await installTarget(devTarget, {
      fetchImpl: (async () => new Response(gzipSync(Buffer.from('not a real tar archive')))) as unknown as typeof fetch,
      syncImpl: pnpmSimSync,
    })
    expect(garbage.ok).toBe(false)
    expect(garbage.steps?.map(s => [s.id, s.ok])).toEqual([['download', true], ['verify', false]])

    // 2. Version mismatch inside package.json.
    const mismatch = await installTarget(devTarget, {
      fetchImpl: (async () => new Response(repoTarGz(`dsh-xdpool-${SHA_A}`, '9.9.9'))) as unknown as typeof fetch,
      syncImpl: pnpmSimSync,
    })
    expect(mismatch.ok).toBe(false)
    expect(mismatch.error).toMatch(/不一致/u)

    // 3. Path traversal entry must not escape extraction root.
    const evilTar = makeTarGz([
      [`dsh-xdpool-${SHA_A}/package.json`, JSON.stringify({ name: 'dsh-xdpool', version: POOL_VERSION })],
      [`dsh-xdpool-${SHA_A}/lib/index.js`, 'ok'],
      [`dsh-xdpool-${SHA_A}/lib/client.js`, 'ok'],
      [`../evil-traversal-marker.txt`, 'owned'],
    ])
    const traversal = await installTarget(devTarget, {
      fetchImpl: (async () => new Response(evilTar)) as unknown as typeof fetch,
      syncImpl: pnpmSimSync,
    })
    expect(traversal.ok, traversal.error).toBe(true)
    expect(existsSync(join(dirname(profile), 'evil-traversal-marker.txt'))).toBe(false)
    expect(existsSync(join(tmpdir(), 'evil-traversal-marker.txt'))).toBe(false)
  })

  it('rolls back BOTH package.json and pnpm-lock.yaml when pnpm sync fails after touching lockfile', async () => {
    setUpdateChannel('dev')
    const before = snapshotProfile()
    const server = mockFetch()
    const r = await updateToLatest({
      fetchImpl: server.fetchImpl,
      syncImpl: async (prof) => {
        write(join(prof, 'pnpm-lock.yaml'), 'lock-corrupted-by-failed-pnpm: true\n')
        return { ok: false, detail: 'pnpm 退出码 1：模拟依赖冲突' }
      },
    })
    expect(r.ok).toBe(false)
    expect(r.restartRequired).toBe(false)
    expect(r.error).toMatch(/已回滚/u)
    expect(r.steps?.at(-1)).toMatchObject({ id: 'sync', ok: false })
    expect(snapshotProfile()).toEqual(before)
    expect(readFileSync(userDataFile, 'utf8')).toContain('DO-NOT-TOUCH')
  })

  it('catches fake pnpm success (exit ok but node_modules not updated) and rolls back instead of reporting success', async () => {
    setUpdateChannel('dev')
    const before = snapshotProfile()
    const server = mockFetch()
    const r = await updateToLatest({
      fetchImpl: server.fetchImpl,
      // pnpm claimed ok but left old 3.8.0 in node_modules untouched.
      syncImpl: async () => ({ ok: true, detail: 'claimed ok without installing' }),
    })
    expect(r.ok).toBe(false)
    expect(r.restartRequired).toBe(false)
    expect(r.error).toMatch(/3\.8\.0|落地|不一致/u)
    expect(snapshotProfile()).toEqual(before)
  })

  it('refuses to overwrite local link:/file: development specs', async () => {
    write(profilePkgPath, JSON.stringify({ name: 'p', dependencies: { 'dsh-xdpool': 'link:../../my-local-xdpool' } }, null, 2))
    const before = readFileSync(profilePkgPath, 'utf8')
    setUpdateChannel('dev')
    const server = mockFetch()
    const r = await updateToLatest({ fetchImpl: server.fetchImpl, syncImpl: pnpmSimSync })
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/本地开发链接/u)
    expect(readFileSync(profilePkgPath, 'utf8')).toBe(before)
  })

  it('cleans up staging temp directories after install', async () => {
    const beforeTemp = readdirSafe(join(tmpdir(), '')).filter(n => n.startsWith('dsh-xdpool-update-'))
    setUpdateChannel('dev')
    const server = mockFetch()
    const r = await updateToLatest({ fetchImpl: server.fetchImpl, syncImpl: pnpmSimSync })
    expect(r.ok, r.error).toBe(true)
    const afterTemp = readdirSafe(join(tmpdir(), '')).filter(n => n.startsWith('dsh-xdpool-update-'))
    expect(afterTemp.length).toBeLessThanOrEqual(beforeTemp.length)
  })
})

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}
