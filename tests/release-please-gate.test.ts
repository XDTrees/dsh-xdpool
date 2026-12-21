/**
 * The release-please exemption must not be a label race (#335).
 *
 * `release-please` creates the version PR first and adds `autorelease: pending`
 * about a second later. A `pull_request` event snapshots labels at creation, so
 * the 3.5.6 release PR (#329) looked unlabelled and its build baseline check
 * failed on three bundled files. These cases pin the replacement evidence:
 * same repository, release-please branch prefix, and only release-managed files.
 */
import { describe, expect, it } from 'vitest'
import {
  RELEASE_PLEASE_BRANCH_PREFIX,
  RELEASE_PLEASE_MANAGED_FILES,
  listPullRequestFiles,
  releasePleaseDecision,
} from '../tools/check-release-please-pr.mjs'

const REPO = 'XDTrees/dsh-xdpool'
const BRANCH = 'release-please--branches--main--components--dsh-xdpool'
const VERSION_FILES = [...RELEASE_PLEASE_MANAGED_FILES]

describe('the release-please build-baseline exemption', () => {
  it('lets a real same-repository version PR through without reading labels', () => {
    expect(RELEASE_PLEASE_BRANCH_PREFIX).toBe('release-please--')
    expect(releasePleaseDecision({
      baseRepo: REPO,
      headRepo: REPO,
      headRef: BRANCH,
      files: VERSION_FILES,
    })).toMatchObject({ exempt: true })
  })

  it('blocks a same-named branch that also changes business source', () => {
    expect(releasePleaseDecision({
      baseRepo: REPO,
      headRepo: REPO,
      headRef: BRANCH,
      files: [...VERSION_FILES, 'src/accounts.ts'],
    })).toMatchObject({ exempt: false })
  })

  it('blocks a fork imitating the release-please branch', () => {
    expect(releasePleaseDecision({
      baseRepo: REPO,
      headRepo: 'someone-else/dsh-xdpool',
      headRef: BRANCH,
      files: VERSION_FILES,
    })).toMatchObject({ exempt: false })
  })

  it('blocks a normal feature branch even when its files happen to match', () => {
    expect(releasePleaseDecision({
      baseRepo: REPO,
      headRepo: REPO,
      headRef: 'feat/version-bump',
      files: VERSION_FILES,
    })).toMatchObject({ exempt: false })
  })

  it('blocks a release branch that touches lib/ or the workflows', () => {
    for (const extra of ['lib/index.js', '.github/workflows/ci.yml']) {
      expect(releasePleaseDecision({
        baseRepo: REPO,
        headRepo: REPO,
        headRef: BRANCH,
        files: [...VERSION_FILES, extra],
      })).toMatchObject({ exempt: false })
    }
  })

  it('fails closed when the source or file list is missing', () => {
    expect(releasePleaseDecision({ baseRepo: REPO, headRepo: undefined, headRef: BRANCH, files: VERSION_FILES }))
      .toMatchObject({ exempt: false })
    expect(releasePleaseDecision({ baseRepo: REPO, headRepo: REPO, headRef: BRANCH, files: [] }))
      .toMatchObject({ exempt: false })
  })

  it('also inspects the previous path when a file was renamed', () => {
    let invoked: string[] = []
    const files = listPullRequestFiles(REPO, '335', (command, args) => {
      invoked = [String(command), ...args.map(String)]
      return 'CHANGELOG.md\r\nsrc/accounts.ts\r\n'
    })
    expect(files).toEqual(['CHANGELOG.md', 'src/accounts.ts'])
    expect(invoked.join(' ')).toContain('previous_filename')
    // A source file renamed TO a managed name must still count as an
    // unexpected path; otherwise a PR could hide a source deletion behind a
    // managed destination filename.
    expect(releasePleaseDecision({
      baseRepo: REPO,
      headRepo: REPO,
      headRef: BRANCH,
      files,
    })).toMatchObject({ exempt: false })
  })
})
