/**
 * Whether a newer build of this plugin exists.
 *
 * WHY IT LIVES IN THE PLUGIN
 *
 * Updating meant watching the repository by hand or asking an agent to check — neither is
 * something a user should have to do to stay current. A version read from the registry on demand
 * answers the only question worth asking ("is there something newer than what I run?") without a
 * background task that phones home on its own schedule.
 *
 * WHAT IT ASKS
 *
 * The npm registry's abbreviated document for this package: `dist-tags.latest` and the publish
 * time of that version. Nothing else is read, nothing is sent beyond the package name, and the
 * answer is cached for a few minutes so opening the panel repeatedly is one request.
 *
 * A FAILURE IS AN ORDINARY ANSWER
 *
 * A machine behind a proxy, offline, or with no registry access still has a working plugin. The
 * result carries `error` and the card says "could not check" rather than hiding the control or
 * claiming there is nothing new — telling a user they are current when the check did not run is
 * the one wrong answer here.
 *
 * @module dsh-xdpool/update-check
 */
import { POOL_VERSION } from './version.ts'

/** The package name this plugin publishes under. */
const PACKAGE = 'dsh-xdpool'

/** The registries tried, in order. npm first: it is the canonical one. */
const REGISTRIES = [
  `https://registry.npmjs.org/${PACKAGE}/latest`,
  `https://registry.npmjs.org/${PACKAGE}`,
]

/** How long an answer is reused. */
const TTL_MS = 10 * 60 * 1000

/** What the card shows. */
export interface UpdateStatus {
  /** The version this process is running. */
  current: string
  /** The newest published version, when the registry answered. */
  latest?: string
  /** Whether `latest` is newer than `current`. */
  newer: boolean
  /** When the newest version was published, ISO, when known. */
  publishedAt?: string
  /** Why the check did not produce a version. */
  error?: string
  /** When this answer was produced. */
  checkedAt: string
  /**
   * The release notes for `latest`, as a short list of headings.
   *
   * The registry publishes the package README, not a changelog. Rather than render 12KB of
   * install instructions inside a settings dialog, the check extracts only the section that
   * lists what changed — see `extractNotes`.
   */
  notes?: readonly string[]
  /** The heading those notes were found under, so the panel can say where they came from. */
  notesTitle?: string
  /** Selected update channel (`stable` official release, `dev` GitHub dev branch). */
  channel?: UpdateChannel
  /** Commit SHA of the currently installed build when known from update state. */
  currentSha?: string
  /** Commit SHA (`gitHead` for npm) of the resolved target build. */
  remoteSha?: string
  /** Current profile dependency spec when known. */
  currentSpec?: string
  /** Target spec that will be written to the profile (e.g. version or github:...#<sha>). */
  targetSpec?: string
  /** Whether an install is meaningful (version bump, channel switch, branch SHA change, or downgrade back to stable). */
  updateAvailable?: boolean
}

export type UpdateChannel = 'stable' | 'dev'

/** A fully resolved, immutable download target for one update channel. */
export interface ChannelTarget {
  channel: UpdateChannel
  source: 'npm' | 'github'
  version: string
  sha?: string
  branch?: string
  tarballUrl: string
  spec: string
  readme?: string
  publishedAt?: string
}

export function parseUpdateChannel(value: unknown): UpdateChannel {
  return value === 'dev' ? 'dev' : 'stable'
}

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u
const GITHUB_REPO = 'XDTrees/dsh-xdpool'

export function isGithubRepoSpec(spec: string): boolean {
  const s = spec.trim().toLowerCase()
  return s.startsWith('github:') || s.startsWith('git+https://github.com/') || s.startsWith('git://github.com/')
    || s.includes('xdtrees/dsh-xdpool')
}

const cacheMap = new Map<string, { at: number; status: UpdateStatus }>()
const targetByChannel = new Map<UpdateChannel, ChannelTarget>()

/** Last target resolved by a check — used so install lands the exact SHA that was displayed. */
export function getResolvedTarget(channel: UpdateChannel): ChannelTarget | undefined {
  return targetByChannel.get(channel)
}

function tarballUrlForNpm(version: string): string {
  if (!VERSION_RE.test(version)) throw new Error(`registry 返回的版本号格式非法：${version}`)
  return `https://registry.npmjs.org/${PACKAGE}/-/${PACKAGE}-${version}.tgz`
}

async function fetchTextBounded(
  fetchImpl: typeof fetch,
  url: string,
  accept: string,
  timeoutMs: number,
  label: string,
): Promise<string> {
  let response: Response
  try {
    response = await fetchImpl(url, { headers: { accept }, signal: AbortSignal.timeout(timeoutMs) })
  } catch (error: unknown) {
    const name = error instanceof Error ? error.name : ''
    if (name === 'TimeoutError' || name === 'AbortError') throw new Error(`${label}超时，请检查网络或代理后重试`)
    throw new Error(`${label}失败：无法连接 ${new URL(url).hostname}（离线或代理未放行）`)
  }
  if (!response.ok) throw new Error(`${label}失败（HTTP ${String(response.status)}）`)
  return await response.text()
}

/**
 * Resolve the target for `dev` (GitHub `dev` branch HEAD via Atom feed + immutable
 * codeload tarball of that exact commit, carrying committed `lib/` build output)
 * or `stable` (npm official latest release). Never calls api.github.com, which is
 * subject to shared-IP anonymous rate limits.
 */
export async function resolveUpdateTarget(
  channel: UpdateChannel,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<ChannelTarget> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 10_000
  if (channel === 'dev') {
    const atomUrl = `https://github.com/${GITHUB_REPO}/commits/dev.atom`
    const atom = await fetchTextBounded(fetchImpl, atomUrl, 'application/atom+xml, application/xml, text/xml', timeoutMs, '获取 GitHub dev 分支提交')
    const match = /Commit\/([0-9a-f]{40})/u.exec(atom)
    const sha = match?.[1]
    if (sha === undefined) throw new Error('GitHub dev 分支返回的 Atom Feed 中没有有效的提交 SHA')
    const pkgRaw = await fetchTextBounded(
      fetchImpl,
      `https://raw.githubusercontent.com/${GITHUB_REPO}/${sha}/package.json`,
      'application/json',
      timeoutMs,
      '读取 GitHub dev 分支 package.json',
    )
    let version: unknown
    try {
      version = (JSON.parse(pkgRaw) as Record<string, unknown>)['version']
    } catch {
      throw new Error('GitHub dev 分支的 package.json 不是合法 JSON')
    }
    if (typeof version !== 'string' || !VERSION_RE.test(version)) {
      throw new Error('GitHub dev 分支 package.json 的版本号缺失或格式非法')
    }
    return {
      channel: 'dev',
      source: 'github',
      version,
      sha,
      branch: 'dev',
      tarballUrl: `https://codeload.github.com/${GITHUB_REPO}/tar.gz/${sha}`,
      // Pin the full commit SHA in the profile spec: an unchanged `#dev` spec would
      // let `pnpm install` reuse an old lockfile resolution and keep the old commit.
      spec: `github:${GITHUB_REPO}#${sha}`,
    }
  }

  let lastError = ''
  for (const url of REGISTRIES) {
    try {
      const response = await fetchImpl(url, {
        headers: { accept: 'application/vnd.npm.install-v1+json, application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) {
        lastError = `HTTP ${String(response.status)}`
        continue
      }
      const parsed = parseRegistry(await response.json())
      if (parsed.latest === undefined || !VERSION_RE.test(parsed.latest)) continue
      return {
        channel: 'stable',
        source: 'npm',
        version: parsed.latest,
        ...(parsed.gitHead === undefined ? {} : { sha: parsed.gitHead }),
        tarballUrl: tarballUrlForNpm(parsed.latest),
        spec: parsed.latest,
        ...(parsed.readme === undefined ? {} : { readme: parsed.readme }),
        ...(parsed.publishedAt === undefined ? {} : { publishedAt: parsed.publishedAt }),
      }
    } catch (error: unknown) {
      lastError = error instanceof Error ? error.message : String(error)
    }
  }
  throw new Error(`无法访问 npm registry（离线或代理未放行）${lastError === '' ? '' : `：${lastError.slice(0, 120)}`}`)
}

/**
 * Compare two dotted versions.
 *
 * Numeric segments compare as numbers and everything else as text, which is the ordering npm
 * itself uses for the plain `x.y.z` releases this package publishes. A prerelease tag is older
 * than its release (`2.7.3-rc.1 < 2.7.3`), which is what the `-` check below states.
 */
export function compareVersions(left: string, right: string): number {
  const parse = (value: string): { parts: number[]; pre: string } => {
    const [core, ...rest] = value.trim().replace(/^v/u, '').split('-')
    const parts = (core ?? '').split('.').map(segment => {
      const number = Number.parseInt(segment, 10)
      return Number.isFinite(number) ? number : 0
    })
    return { parts, pre: rest.join('-') }
  }
  const a = parse(left)
  const b = parse(right)
  const length = Math.max(a.parts.length, b.parts.length)
  for (let i = 0; i < length; i += 1) {
    const left1 = a.parts[i] ?? 0
    const right1 = b.parts[i] ?? 0
    if (left1 !== right1) return left1 < right1 ? -1 : 1
  }
  // Same numbers: a prerelease is older than the release it precedes.
  if (a.pre === '' && b.pre !== '') return 1
  if (a.pre !== '' && b.pre === '') return -1
  return a.pre === b.pre ? 0 : (a.pre < b.pre ? -1 : 1)
}

/** Read `dist-tags.latest`, its publish time and the README from a registry document. */
function parseRegistry(body: unknown): { latest?: string; publishedAt?: string; readme?: string; gitHead?: string } {
  if (body === null || typeof body !== 'object') return {}
  const record = body as Record<string, unknown>
  // `/latest` answers the version document; the full document nests it under dist-tags.
  const readmeRaw = record['readme']
  const readme = typeof readmeRaw === 'string' ? readmeRaw : undefined
  const gitHeadRaw = record['gitHead']
  const gitHead = typeof gitHeadRaw === 'string' && /^[0-9a-f]{7,40}$/iu.test(gitHeadRaw) ? gitHeadRaw : undefined
  const withCommon = <T extends { latest?: string; publishedAt?: string; readme?: string }>(v: T): T & { gitHead?: string } => ({
    ...v,
    ...(gitHead === undefined ? {} : { gitHead }),
  })
  const direct = record['version']
  if (typeof direct === 'string' && direct !== '') {
    return withCommon({ latest: direct, ...(readme === undefined ? {} : { readme }) })
  }
  const tags = record['dist-tags']
  if (tags !== null && typeof tags === 'object') {
    const latest = (tags as Record<string, unknown>)['latest']
    if (typeof latest === 'string' && latest !== '') {
      const times = record['time']
      const when = times !== null && typeof times === 'object'
        ? (times as Record<string, unknown>)[latest]
        : undefined
      return withCommon({
        latest,
        ...(typeof when === 'string' ? { publishedAt: when } : {}),
        ...(readme === undefined ? {} : { readme }),
      })
    }
  }
  return {}
}

/**
 * Ask the registry, or answer from the cache.
 *
 * `force` skips the cache — that is what the card's button does, and a button that silently
 * returns a ten-minute-old answer is indistinguishable from one that did nothing.
 */
export async function checkForUpdate(options: {
  force?: boolean
  now?: number
  channel?: UpdateChannel
  currentVersion?: string
  currentSpec?: string
  installedSha?: string
  previousChannel?: UpdateChannel
  fetchImpl?: typeof fetch
  timeoutMs?: number
} = {}): Promise<UpdateStatus> {
  const now = options.now ?? Date.now()
  const channel: UpdateChannel = options.channel ?? 'stable'
  const currentVersion = options.currentVersion ?? POOL_VERSION
  const key = `${channel}|${options.installedSha ?? '-'}|${options.previousChannel ?? '-'}|${options.currentSpec ?? '-'}`
  const hit = cacheMap.get(key)
  if (options.force !== true && hit !== undefined && now - hit.at < TTL_MS) return hit.status

  const checkedAt = new Date().toISOString()
  try {
    const target = await resolveUpdateTarget(channel, {
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    })
    targetByChannel.set(channel, target)
    const newer = compareVersions(target.version, currentVersion) > 0
    const previousChannel = options.previousChannel
    let updateAvailable = newer
    if (channel === 'dev') {
      // Equal package.json versions are normal on dev: commits move while `version` stays.
      updateAvailable = newer || options.installedSha !== target.sha || (previousChannel !== undefined && previousChannel !== channel)
    } else {
      // Returning from dev (or a GitHub branch spec) to official stable npm release must not
      // be short-circuited by equal semver versions — it is a reinstall/downgrade switch.
      updateAvailable = newer || previousChannel === 'dev' || (options.currentSpec !== undefined && isGithubRepoSpec(options.currentSpec))
    }
    const extracted = extractNotes(target.readme)
    const status: UpdateStatus = {
      current: currentVersion,
      latest: target.version,
      newer,
      ...(target.sha === undefined ? {} : { remoteSha: target.sha }),
      ...(target.publishedAt === undefined ? {} : { publishedAt: target.publishedAt }),
      ...(options.installedSha === undefined ? {} : { currentSha: options.installedSha }),
      ...(options.currentSpec === undefined ? {} : { currentSpec: options.currentSpec }),
      targetSpec: target.spec,
      channel,
      updateAvailable,
      checkedAt,
      ...extracted.title === undefined ? {} : { notesTitle: extracted.title },
      ...extracted.notes === undefined ? {} : { notes: extracted.notes },
    }
    cacheMap.set(key, { at: now, status })
    return status
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    const status: UpdateStatus = {
      current: currentVersion,
      newer: false,
      channel,
      updateAvailable: false,
      error: channel === 'dev' ? `无法检查 GitHub dev 分支更新：${message}` : message,
      checkedAt,
    }
    // A failure is cached for the shorter of the two intervals, so a transient outage does not
    // pin "could not check" for ten minutes.
    cacheMap.set(key, { at: now - TTL_MS + 60_000, status })
    return status
  }
}


/**
 * Pull the "what changed" section out of a README.
 *
 * The registry only publishes the README, so the release notes live in a section of it. The
 * search is by heading text rather than by position: the section moves every release, and a
 * fixed slice would drift onto the install instructions the first time it did.
 *
 * Returns the bullet lines under the first matching heading, stopping at the next heading of
 * the same or higher level. Bullets only, because prose paragraphs in a settings dialog read
 * as marketing and the reader came here for a list.
 */
export function extractNotes(readme: string | undefined): { title?: string; notes?: readonly string[] } {
  if (readme === undefined || readme === '') return {}
  const HEADINGS = /更新公告|更新内容|更新日[志志]|变更记录|更新记录|what'?s\s+new|changelog|release\s+notes/iu
  const lines = readme.split(/\r?\n/u)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const heading = /^(#{1,6})\s+(.*)$/u.exec(line)
    if (heading === null) continue
    if (!HEADINGS.test(heading[2] ?? '')) continue
    const level = (heading[1] ?? '#').length
    const title = (heading[2] ?? '').trim()
    const notes: string[] = []
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j] ?? ''
      const nextHeading = /^(#{1,6})\s+/u.exec(next)
      // A heading at the same or a higher level ends the section.
      if (nextHeading !== null && (nextHeading[1] ?? '#').length <= level) break
      // Bullets and numbered items only; blank lines and prose are skipped rather than kept.
      const bullet = /^\s*(?:[-*+]|\d+\.)\s+(.+)$/u.exec(next)
      if (bullet !== null) {
        const text = (bullet[1] ?? '').replace(/\*\*/gu, '').replace(/`/gu, '').trim()
        if (text !== '' && text.length <= 160) notes.push(text)
      }
      if (notes.length >= 12) break
    }
    if (notes.length > 0) return { title, notes }
  }
  return {}
}

/** Drop the cache, for a test. */
export function resetUpdateCache(): void {
  cacheMap.clear()
  targetByChannel.clear()
}
