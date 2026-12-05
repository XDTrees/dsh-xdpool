/**
 * Which release channel a version belongs to.
 *
 * The repository ships two channels out of one package:
 *
 *   stable   `3.0.9`            → npm dist-tag `latest`, tag must live on `main`
 *   predev   `3.0.9-predev.1`   → npm dist-tag `predev`, tag must live on `dev`
 *
 * The mapping lives HERE, in one file, because three call sites have to agree:
 * `release.yml` (which dist-tag `npm publish` writes), `tools/create-release.mjs`
 * (whether the GitHub release is marked prerelease / Latest) and the tests that
 * pin both. Reading it out of a shell `if` inside a workflow is how the two
 * channels drift apart the first time one of them changes.
 *
 * `predev` is deliberately the ONLY prerelease identifier accepted. `-rc.1`,
 * `-beta.3` and friends are not a second pre-release lane: the plugin's update
 * check reads `dist-tags.latest`, so a version published under any other
 * confusing identifier would either hijack stable users (if tagged latest) or be
 * invisible to the predev users it was meant for.
 *
 * @module release-channel
 */

/** The two channels, in the order the docs present them. */
export const RELEASE_CHANNELS = [
  {
    name: 'stable',
    label: 'Stable',
    distTag: 'latest',
    branch: 'main',
  },
  {
    name: 'predev',
    label: 'Pre-dev',
    distTag: 'predev',
    branch: 'dev',
  },
]

/**
 * `X.Y.Z` or `X.Y.Z-predev.N`.
 *
 * Deliberately stricter than npm's own parser: no leading zeros, no build
 * metadata, no other prerelease identifiers. A tag that does not match is a
 * typo or a channel nobody configured, and both must fail before a publish.
 */
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-predev\.([1-9]\d*))?$/u

/**
 * Describe one release version.
 *
 * Accepts the tag form (`v3.0.9`) as well as the bare version (`3.0.9`); every
 * caller here has one or the other, and asking them to strip the `v` is how a
 * `vv3.0.9` gets published.
 *
 * @param {string} input tag or version
 * @returns {{ version: string, tag: string, channel: 'stable' | 'predev', label: string, distTag: string, branch: string, prerelease: boolean, makeLatest: string }}
 */
export function classifyVersion(input) {
  const raw = String(input).trim()
  const version = raw.startsWith('v') ? raw.slice(1) : raw
  const match = SEMVER.exec(version)
  if (match === null) {
    throw new Error(
      `not a release version: ${raw === '' ? '(empty)' : raw} — expected X.Y.Z (stable) or X.Y.Z-predev.N (pre-dev)`,
    )
  }
  const prerelease = match[4] !== undefined
  const channel = RELEASE_CHANNELS.find(entry => entry.name === (prerelease ? 'predev' : 'stable'))
  return {
    version,
    tag: `v${version}`,
    channel: channel.name,
    label: channel.label,
    distTag: channel.distTag,
    branch: channel.branch,
    prerelease,
    /*
     * GitHub's `make_latest` is a string enum in the API ("true" | "false" |
     * "legacy"). A pre-dev release must never become the Latest badge: the
     * repository page would then advertise an unreleased build as the thing to
     * install.
     */
    makeLatest: prerelease ? 'false' : 'true',
  }
}

/**
 * Read a version out of a package.json-shaped object.
 *
 * Used by the manual `workflow_dispatch` path, where no tag exists yet.
 */
export function classifyPackage(pkg) {
  const version = pkg?.version
  if (typeof version !== 'string' || version === '') {
    throw new Error('package.json has no version')
  }
  return classifyVersion(version)
}

/**
 * Write the classification to `$GITHUB_OUTPUT` for the workflow to consume.
 *
 * Keys are the ones `release.yml` reads: `channel`, `dist_tag`, `branch`,
 * `prerelease`, `make_latest`, `version`.
 */
export function writeGithubOutput(info, outputPath) {
  const lines = [
    `channel=${info.channel}`,
    `version=${info.version}`,
    `dist_tag=${info.distTag}`,
    `branch=${info.branch}`,
    `prerelease=${String(info.prerelease)}`,
    `make_latest=${info.makeLatest}`,
  ]
  if (outputPath === undefined || outputPath === '') {
    throw new Error('GITHUB_OUTPUT is not set')
  }
  return lines
}

/** True when this module was executed directly (`node tools/release-channel.mjs …`). */
function invokedDirectly() {
  const entry = process.argv[1]
  if (entry === undefined) return false
  const self = new URL(import.meta.url).pathname
  return self.endsWith(entry.replace(/\\/gu, '/').split('/').pop() ?? '\u0000')
}

if (invokedDirectly()) {
  const args = process.argv.slice(2)
  const fromPackage = args.includes('--from-package')
  const positional = args.filter(arg => !arg.startsWith('--'))
  let info
  if (fromPackage) {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const root = join(import.meta.dirname, '..')
    info = classifyPackage(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')))
  } else if (positional.length === 1) {
    info = classifyVersion(positional[0])
  } else {
    console.error('usage: node tools/release-channel.mjs <tag|version> | --from-package')
    process.exit(2)
  }
  if (args.includes('--github-output')) {
    for (const line of writeGithubOutput(info, process.env.GITHUB_OUTPUT)) console.log(line)
  } else {
    console.log(JSON.stringify(info))
  }
}
