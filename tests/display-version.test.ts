import { describe, expect, it } from 'vitest'
import { formatPoolDisplayVersion, readGitDisplayInfo } from '../src/version.ts'
import { compareVersions } from '../src/update-check.ts'

const DEV_SHA = `d896503${'0123456789abcdef'.repeat(3)}`.slice(0, 40)

function fakeFs(files: Record<string, string>): (path: string) => string | null {
  return path => files[path] ?? null
}

describe('pool display version on dev branches', () => {
  it('returns `${base}+${shortSha7}` for dev via loose ref and packed-refs', () => {
    const loose = fakeFs({
      '.git/HEAD': 'ref: refs/heads/dev\n',
      '.git/refs/heads/dev': `${DEV_SHA}\n`,
    })
    expect(formatPoolDisplayVersion('3.10.0', readGitDisplayInfo(loose))).toBe('3.10.0+d896503')

    const packed = fakeFs({
      '.git/HEAD': 'ref: refs/heads/dev\n',
      '.git/packed-refs': `# pack-refs with: peeled fully-peeled\n${DEV_SHA} refs/heads/dev\n${'b'.repeat(40)} refs/heads/main\n`,
    })
    expect(formatPoolDisplayVersion('3.10.0', readGitDisplayInfo(packed))).toBe('3.10.0+d896503')

    // Worktree `.git` file + commondir packed-refs fallback.
    const worktree = fakeFs({
      '.git': 'gitdir: git-root/.git/worktrees/w1\n',
      'git-root/.git/worktrees/w1/HEAD': 'ref: refs/heads/dev\n',
      'git-root/.git/worktrees/w1/commondir': '../..\n',
      'git-root/.git/packed-refs': `${DEV_SHA} refs/heads/dev\n`,
    })
    expect(formatPoolDisplayVersion('3.10.0', readGitDisplayInfo(worktree))).toBe('3.10.0+d896503')
  })

  it('keeps base version on main, tags, detached HEAD, missing ref sha or without .git', () => {
    const main = fakeFs({
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.git/refs/heads/main': `${'b'.repeat(40)}\n`,
    })
    expect(formatPoolDisplayVersion('3.10.0', readGitDisplayInfo(main))).toBe('3.10.0')

    const tag = fakeFs({
      '.git/HEAD': 'ref: refs/tags/v3.10.0\n',
      '.git/refs/tags/v3.10.0': `${DEV_SHA}\n`,
    })
    expect(formatPoolDisplayVersion('3.10.0', readGitDisplayInfo(tag))).toBe('3.10.0')

    const detached = fakeFs({ '.git/HEAD': `${DEV_SHA}\n` })
    expect(formatPoolDisplayVersion('3.10.0', readGitDisplayInfo(detached))).toBe('3.10.0')

    const missingRef = fakeFs({ '.git/HEAD': 'ref: refs/heads/dev\n' })
    expect(formatPoolDisplayVersion('3.10.0', readGitDisplayInfo(missingRef))).toBe('3.10.0')

    expect(formatPoolDisplayVersion('3.10.0', readGitDisplayInfo(() => null))).toBe('3.10.0')
  })

  it('keeps SemVer comparison and update checks unaffected by +shortSha metadata', () => {
    expect(compareVersions('3.10.0+d896503', '3.10.0')).toBe(0)
    expect(compareVersions('3.10.0', '3.10.0+d896503')).toBe(0)
    expect(compareVersions('3.10.1', '3.10.0+d896503')).toBeGreaterThan(0)
    expect(compareVersions('3.10.0+d896503', '3.10.1')).toBeLessThan(0)
  })
})
