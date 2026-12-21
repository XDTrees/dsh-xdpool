#!/usr/bin/env node
/**
 * Decide whether the committed-build-baseline check may be skipped for a PR.
 *
 * release-please creates its version PR before it applies `autorelease: pending`,
 * and a `pull_request` event snapshots the labels at creation time. Reading
 * `github.event.pull_request.labels` therefore misses the real release PR (#335).
 *
 * The exemption is deliberately narrow: the PR must come from THIS repository
 * (not a fork), its head branch must use release-please's own prefix, and every
 * changed file must be one release-please itself writes. A same-named branch
 * carrying source code, or a fork imitating the branch, is still checked.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/** release-please's own head-branch prefix (`release-please--branches--main...`). */
export const RELEASE_PLEASE_BRANCH_PREFIX = 'release-please--'

/**
 * The only files a release-please version PR may change.
 *
 * Measured on the 3.5.6 release PR (#329): package.json, CHANGELOG.md,
 * src/version.ts and .release-please-manifest.json. `lib/` is rebuilt by the
 * post-release sync PR, not by release-please, so it is intentionally absent.
 */
export const RELEASE_PLEASE_MANAGED_FILES = Object.freeze([
  '.release-please-manifest.json',
  'CHANGELOG.md',
  'package.json',
  'src/version.ts',
])

/**
 * Pure gate used by the workflow and the regression tests.
 *
 * Fails closed on every missing or malformed input. `exempt: true` is only
 * returned when all three independent conditions hold.
 */
export function releasePleaseDecision({ baseRepo, headRepo, headRef, files }) {
  if (typeof baseRepo !== 'string' || baseRepo === '') {
    return { exempt: false, reason: 'base repository is unknown' }
  }
  if (typeof headRepo !== 'string' || headRepo !== baseRepo) {
    return { exempt: false, reason: 'PR head is not this repository (fork or missing head repository)' }
  }
  if (typeof headRef !== 'string' || !headRef.startsWith(RELEASE_PLEASE_BRANCH_PREFIX)) {
    return { exempt: false, reason: 'head branch is not a release-please branch' }
  }
  const changed = Array.isArray(files) ? files.filter(file => typeof file === 'string' && file !== '') : []
  if (changed.length === 0) {
    return { exempt: false, reason: 'changed files could not be read' }
  }
  const managed = new Set(RELEASE_PLEASE_MANAGED_FILES)
  const unexpected = changed.filter(file => !managed.has(file))
  if (unexpected.length > 0) {
    return { exempt: false, reason: `non release-managed files: ${unexpected.join(', ')}` }
  }
  return { exempt: true, reason: 'same-repository release-please PR touching only release-managed files' }
}

/** List every changed file, following GitHub's pagination. */
export function listPullRequestFiles(repo, pullRequest, run = execFileSync) {
  const output = run(
    'gh',
    [
      'api',
      `repos/${repo}/pulls/${pullRequest}/files`,
      '--paginate',
      '--jq',
      '.[] | .filename, (.previous_filename // empty)',
    ],
    { encoding: 'utf8' },
  )
  return String(output)
    .split('\n')
    .map(line => line.replace(/\r$/u, ''))
    .filter(line => line !== '')
}

function option(name, fallback) {
  const index = process.argv.indexOf(name)
  return index === -1 ? fallback : process.argv[index + 1]
}

function main() {
  const baseRepo = option('--repo', process.env['GITHUB_REPOSITORY'])
  const pullRequest = option('--pr', process.env['PR_NUMBER'])
  const headRepo = option('--head-repo', process.env['HEAD_REPO_FULL_NAME'])
  const headRef = option('--head-ref', process.env['HEAD_REF'])

  let decision
  try {
    if (baseRepo === undefined || baseRepo === '' || pullRequest === undefined || pullRequest === '') {
      decision = { exempt: false, reason: 'repository or pull request number is missing' }
    } else {
      const files = listPullRequestFiles(baseRepo, pullRequest)
      decision = releasePleaseDecision({ baseRepo, headRepo, headRef, files })
    }
  } catch (error) {
    // A failed listing is not evidence that this is a release PR: keep the
    // baseline check enabled rather than opening a hole.
    decision = { exempt: false, reason: `could not inspect the PR: ${error instanceof Error ? error.message : String(error)}` }
  }

  console.log(`release-please exemption: ${decision.exempt ? 'yes' : 'no'} (${decision.reason})`)
  const output = process.env['GITHUB_OUTPUT']
  if (output !== undefined && output !== '') {
    // One workflow output per line: an exception message can contain newlines,
    // and a raw one would truncate the file or forge a second output.
    const reason = decision.reason.replaceAll(/[\r\n]+/gu, ' ')
    appendFileSync(output, `exempt=${decision.exempt ? 'true' : 'false'}\nreason=${reason}\n`)
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main()
