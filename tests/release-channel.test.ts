import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { classifyPackage, classifyVersion, RELEASE_CHANNELS } from '../tools/release-channel.mjs'

/**
 * The version → channel mapping and the workflow wiring that consumes it.
 *
 * Two things can silently ship a pre-dev build to every stable user: a version
 * that does not classify as pre-dev, and a `npm publish` that forgets `--tag`
 * (libnpmpublish defaults to `latest`). The classification is exercised for
 * real; the workflow files are read as text, the same contract-test style the
 * rest of this repository uses for shell/YAML wiring.
 */

const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
const release = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')
const autoMerge = readFileSync(new URL('../.github/workflows/auto-merge.yml', import.meta.url), 'utf8')
const createRelease = readFileSync(new URL('../tools/create-release.mjs', import.meta.url), 'utf8')
const docs = readFileSync(new URL('../.github/workflows/README.md', import.meta.url), 'utf8')

describe('version → release channel', () => {
  it('classifies a stable version', () => {
    expect(classifyVersion('3.0.9')).toEqual({
      version: '3.0.9',
      tag: 'v3.0.9',
      channel: 'stable',
      label: 'Stable',
      distTag: 'latest',
      branch: 'main',
      prerelease: false,
      makeLatest: 'true',
    })
  })

  it('accepts the tag form too', () => {
    expect(classifyVersion('v3.0.9').version).toBe('3.0.9')
    expect(classifyVersion('  v3.0.9  ').tag).toBe('v3.0.9')
  })

  it('classifies a pre-dev version, which must never touch latest', () => {
    const info = classifyVersion('v3.0.9-predev.1')
    expect(info.channel).toBe('predev')
    expect(info.distTag).toBe('predev')
    expect(info.branch).toBe('dev')
    expect(info.prerelease).toBe(true)
    expect(info.makeLatest).toBe('false')
    expect(info.tag).toBe('v3.0.9-predev.1')
  })

  it('rejects every version that is not one of the two channels', () => {
    for (const bad of [
      '3.0',
      '3',
      'v',
      '',
      '03.0.9',
      '3.0.9-rc.1',
      '3.0.9-beta.2',
      '3.0.9-predev.0',
      '3.0.9-predev',
      '3.0.9+build.5',
      '3.0.9-predev.1.2',
    ]) {
      expect(() => classifyVersion(bad), bad).toThrow(/not a release version/u)
    }
  })

  it('reads the version the manual workflow path uses', () => {
    expect(classifyPackage({ version: '3.1.0-predev.4' }).distTag).toBe('predev')
    expect(() => classifyPackage({})).toThrow(/no version/u)
  })

  it('documents both channels in one table', () => {
    expect(RELEASE_CHANNELS.map(entry => [entry.name, entry.distTag, entry.branch])).toEqual([
      ['stable', 'latest', 'main'],
      ['predev', 'predev', 'dev'],
    ])
  })
})

describe('CI covers both release branches', () => {
  it('runs verify for PRs into main and dev', () => {
    /* Comments sit between the keys; match the pair, not the exact whitespace. */
    expect(ci).toMatch(/pull_request:(?:[^\n]*\n)*?\s*branches: \[main, dev\]/u)
    expect(ci).not.toMatch(/branches: \[main\]\s*$/mu)
  })

  it('keeps the required check name intact', () => {
    /* The main ruleset requires the context `verify`; renaming the job breaks it. */
    expect(ci).toMatch(/\n {2}verify:/u)
  })
})

describe('release workflow publishes to the right dist-tag', () => {
  it('classifies through the shared script', () => {
    expect(release).toContain('node tools/release-channel.mjs "$GITHUB_REF_NAME"')
    expect(release).toContain('node tools/release-channel.mjs --from-package')
  })

  it('never publishes without an explicit --tag', () => {
    const publishLines = release.split(/\r?\n/u).filter(line => line.includes('npm publish'))
    expect(publishLines.length).toBe(1)
    expect(publishLines[0]).toContain('--tag "${{ steps.channel.outputs.dist_tag }}"')
  })

  it('validates the tag against the branch that owns the channel', () => {
    expect(release).toContain('merge-base --is-ancestor')
    expect(release).toContain('refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}')
    expect(release).toContain('fetch-depth: 0')
  })

  it('keeps the tag/version equality check', () => {
    expect(release).toContain('does not match package.json version')
  })

  it('keeps OIDC trusted publishing untouched', () => {
    expect(release).toContain('id-token: write')
    expect(release).not.toContain('NODE_AUTH_TOKEN')
  })
})

describe('auto-merge is limited to the release branches', () => {
  it('refuses any other target branch', () => {
    expect(autoMerge).toContain('PR_BASE: ${{ github.event.pull_request.base.ref }}')
    expect(autoMerge).toMatch(/case "\$PR_BASE" in\s*\n\s*main\|dev\)/u)
    expect(autoMerge).toContain('base-not-release-branch')
  })

  it('still waits for required checks instead of merging directly', () => {
    expect(autoMerge).toContain('gh pr merge --auto --squash')
  })
})

describe('the GitHub release step knows about pre-dev', () => {
  it('marks pre-dev releases as prerelease and not Latest', () => {
    expect(createRelease).toContain('prerelease: info.prerelease')
    expect(createRelease).toContain('make_latest: info.makeLatest')
    expect(release).toContain('--prerelease --latest=false')
  })

  it('checks ancestry against the branch that owns the channel', () => {
    expect(createRelease).toContain('history of ${branchName}')
    expect(createRelease).toContain('classifyVersion(tag)')
  })
})

describe('the release documentation covers both channels', () => {
  it('names main / dev, latest / predev and the install command', () => {
    for (const needle of ['main', 'dev', 'latest', 'predev', 'npm install', 'predev.N']) {
      expect(docs.toLowerCase()).toContain(needle.toLowerCase())
    }
  })
})
