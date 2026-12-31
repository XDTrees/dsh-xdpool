/**
 * The plugin's own version, hand-maintained for the browser bundle.
 *
 * The card ships as `lib/client.js`, served to the host dialog as a browser
 * script: `package.json` is neither reachable nor guaranteed to be the file
 * the running build came from. A manifest lying next to the code is worse than
 * a number a test keeps honest.
 *
 * `tests/version-sync.test.ts` fails when this drifts from `package.json`, so
 * the release checklist cannot ship a card that calls itself the wrong version.
 *
 * @module dsh-xdpool/version
 */
export const POOL_VERSION = '3.10.0' // x-release-please-version

export interface PoolGitRefInfo {
  branch: string | null
  sha: string | null
}

function cleanGitRelPath(raw: string): string {
  const p = raw.replace(/\\/gu, '/')
  const drive = /^[A-Za-z]:\//u.test(p) ? p.slice(0, 2) : ''
  const isAbs = drive !== '' || p.startsWith('/')
  const rest = drive !== '' ? p.slice(2) : isAbs ? p.slice(1) : p
  const parts: string[] = []
  for (const seg of rest.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop()
      else if (!isAbs) parts.push('..')
    } else {
      parts.push(seg)
    }
  }
  const prefix = drive !== '' ? `${drive}/` : isAbs ? '/' : ''
  return `${prefix}${parts.join('/')}` || '.'
}

function joinGitRelPath(baseDir: string, target: string): string {
  const t = target.replace(/\\/gu, '/')
  if (t.startsWith('/') || /^[A-Za-z]:\//u.test(t)) return cleanGitRelPath(t)
  if (baseDir === '.' || baseDir === '') return cleanGitRelPath(t)
  return cleanGitRelPath(`${baseDir}/${t}`)
}

/**
 * Pure `.git` reader (no `node:fs` here — this module is also imported by the browser bundle).
 * `read` receives a path relative to the package root (POSIX separators) or an absolute path
 * for `gitdir:` targets outside the root, and returns file text or `null` when absent.
 */
export function readGitDisplayInfo(read: (path: string) => string | null): PoolGitRefInfo {
  const dotGit = read('.git')
  let gitDir = '.git'
  const gitDirMatch = dotGit === null ? undefined : /^gitdir:\s*(.+)$/m.exec(dotGit)
  if (gitDirMatch !== undefined && gitDirMatch !== null) {
    gitDir = joinGitRelPath('.', gitDirMatch[1]!.trim())
  }
  const head = read(joinGitRelPath(gitDir, 'HEAD'))?.trim()
  if (head === undefined || head === '') return { branch: null, sha: null }

  const commonRaw = read(joinGitRelPath(gitDir, 'commondir'))?.trim()
  const commonDir = commonRaw === undefined || commonRaw === '' ? gitDir : joinGitRelPath(gitDir, commonRaw)

  const findSha = (ref: string): string | null => {
    for (const base of [gitDir, commonDir]) {
      const loose = read(joinGitRelPath(base, ref))?.trim()
      if (loose !== undefined && /^[0-9a-f]{40}$/i.test(loose)) return loose.toLowerCase()
    }
    for (const base of [gitDir, commonDir]) {
      const packed = read(joinGitRelPath(base, 'packed-refs'))
      if (packed === null) continue
      for (const line of packed.split(/\r?\n/u)) {
        const t = line.trim()
        if (t === '' || t.startsWith('#') || t.startsWith('^')) continue
        const sep = t.indexOf(' ')
        if (sep <= 0 || t.slice(sep + 1).trim() !== ref) continue
        const sha = t.slice(0, sep)
        if (/^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase()
      }
    }
    return null
  }

  if (head.startsWith('ref:')) {
    const ref = head.slice(4).trim()
    const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null
    return { branch, sha: findSha(ref) }
  }
  if (/^[0-9a-f]{40}$/i.test(head)) return { branch: null, sha: head.toLowerCase() }
  return { branch: null, sha: null }
}

/** `dev` branch only: `${base}+${shortSha7}`; main, tags, detached HEAD and missing `.git` stay `${base}`. */
export function formatPoolDisplayVersion(baseVersion: string, info: PoolGitRefInfo | null | undefined): string {
  const sha = info?.sha?.trim() ?? ''
  if (info?.branch !== 'dev' || !/^[0-9a-f]{40}$/i.test(sha)) return baseVersion
  return `${baseVersion}+${sha.slice(0, 7).toLowerCase()}`
}
