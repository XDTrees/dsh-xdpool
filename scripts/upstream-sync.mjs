#!/usr/bin/env node
/**
 * 双上游同步骨架（零运行时依赖 ESM，只使用 Node 内建模块与 `git` 命令行）。
 *
 * 子命令：
 *   node scripts/upstream-sync.mjs status [--json] [--mirrors-dir <dir>]
 *   node scripts/upstream-sync.mjs fetch [--upstream hub|ofm|all] [--json] [--mirrors-dir <dir>]
 *   node scripts/upstream-sync.mjs diff <module|--all> [--upstream hub|ofm|all] [--base <sha>] [--target <sha>] [--out <dir>] [--json]
 *   node scripts/upstream-sync.mjs verify [--pack-gate] [--json] [--paths <p1,p2>] [--require-mirrors]
 *
 * 安全与性能约束（来自 Step 1 实测教训）：
 * - 所有**本地只读 git 查询**强制带 `GIT_NO_LAZY_FETCH=1`，防止 `--filter=blob:none` partial clone
 *   在 `git log -S` / 逐 blob 遍历等场景静默向 GitHub 发几十个 lazy fetch 卡死。
 *   `diff` 只跑 tree/commit 级操作（`rev-list`、`git log --oneline/--name-only <base>..<target> -- <paths>`、`git diff --name-only`），
 *   不做 `-S` 字符串搜索；只有 `--out` 明确导出 patch 时才用 `git diff` 拉取相关文件 blob（且自动排除许可证红线文件）。
 * - `fetch` 是唯一主动联网子命令，调用时不设 `GIT_NO_LAZY_FETCH`；不会修改本仓 `git remote`、不会 checkout 到主工作区。
 * - 许可证红线（`upstream-lock.json` -> `upstreams.ofm.licenseRedLinePaths`）：凡 `ofm` 路径命中前缀即标 `clean-room-only`，
 *   在 `diff --out` 导出补丁时自动排除，在 `verify --paths ...` 中直接判失败（除非这些路径属于 B1 锁定的 `cleanChannelPack` 基座锚点内核对，不走同步路径）。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const lockPath = path.join(root, 'upstream-lock.json')

const REQUIRED_LOCK_ITEMS = {
  hubCommit: '75c33e8c33f8614f239cc089797c588ed8db3762',
  hubTag: 'v0.3.0-rc.38',
  hubLineageAnchor: '345f0a07b22713c0ae189ca7d8b97ec4f64626c6',
  ofmCommit: 'f129b04a09442b6ca5b4aecf0f263fdd97993ebc',
  ofmCleanBaseCommit: '8d6db2f8724f59b8d1915f5cfcc49ad8dedbc219',
  protocolRefs: {
    'marvis-proxy': '97f6fa4009a095a35a1e5ef4ab3d964c9ccca5c4',
    'magpie-marvis': '572ae59',
  },
  skippedCommits: ['7093d1d', '364b6a0', 'd391177', 'dc66211', '8010916', '62f5b4c'],
  ofmLicenseRedLinePaths: ['src/o2a/', 'src/local-optimize.js', 'src/providers/registry.json', 'src/token-saver/', 'vendor/', 'LICENSES/'],
}

export function readLock() {
  return JSON.parse(readFileSync(lockPath, 'utf8'))
}

export function parseArgs(argv) {
  const tokens = argv.filter(a => a !== '--')
  const positional = []
  const flags = {}
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (!t.startsWith('--')) {
      positional.push(t)
      continue
    }
    const eq = t.indexOf('=')
    if (eq !== -1) {
      flags[t.slice(2, eq)] = t.slice(eq + 1)
    } else if (i + 1 < tokens.length && !tokens[i + 1].startsWith('--') && ['upstream', 'mirrors-dir', 'base', 'target', 'out', 'paths', 'limit'].includes(t.slice(2))) {
      flags[t.slice(2)] = tokens[++i]
    } else {
      flags[t.slice(2)] = true
    }
  }
  return { positional, flags }
}

/** 解析镜像根目录：CLI --mirrors-dir > env XDPOOL_UPSTREAM_DIR > lock.mirrorsDir（相对仓根）> 常见后备位置。 */
export function resolveMirrorsDir(lock, flags = {}) {
  const candidates = []
  if (typeof flags['mirrors-dir'] === 'string') candidates.push(flags['mirrors-dir'])
  if (process.env.XDPOOL_UPSTREAM_DIR) candidates.push(process.env.XDPOOL_UPSTREAM_DIR)
  if (typeof lock.mirrorsDir === 'string') candidates.push(path.resolve(root, lock.mirrorsDir))
  candidates.push(path.resolve(root, '..', '_upstreams'))
  if (process.env.TEMP) candidates.push(path.join(process.env.TEMP, 'xdpool-upstreams'))
  for (const dir of candidates) {
    if (dir && existsSync(dir)) return { dir: path.resolve(dir), source: 'resolved-existing', candidates }
  }
  return { dir: path.resolve(candidates[0] || candidates[candidates.length - 1]), source: 'fallback-first-candidate', candidates }
}

/** 本地只读 git 执行：GIT_NO_LAZY_FETCH=1 + 禁交互提示 + 禁分页器 + 禁 rename 相似度读 blob + 超时兜底。 */
function gitLocal(mirrorDir, args, { allowFailure = false, maxBuffer = 64 * 1024 * 1024, timeoutMs = 60000 } = {}) {
  const safeArgs = ['--no-pager', '-c', 'core.longpaths=true', '-c', 'core.quotepath=false', '-c', 'diff.renames=false', '-c', 'core.color=never', '-C', mirrorDir, ...args]
  const res = spawnSync('git', safeArgs, {
    env: {
      ...process.env,
      GIT_NO_LAZY_FETCH: '1',
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'Never',
      GIT_PAGER: 'cat',
      GIT_OPTIONAL_LOCKS: '0',
    },
    encoding: 'utf8',
    maxBuffer,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  })
  const timedOut = res.error?.code === 'ETIMEDOUT' || res.signal === 'SIGKILL'
  const stderrText = (res.stderr || '').trim()
  const combinedError = timedOut ? `git command timed out after ${timeoutMs}ms: git ${args.join(' ')}` : stderrText
  if ((res.status !== 0 || timedOut) && !allowFailure) {
    throw new Error(`git ${args.join(' ')} failed (exit ${res.status ?? -1}) in ${mirrorDir}: ${combinedError}`)
  }
  return { status: timedOut ? -2 : (res.status ?? -1), stdout: (res.stdout || '').trim(), stderr: stderrText, error: timedOut ? combinedError : undefined, ok: res.status === 0 && !timedOut }
}

function isInsideRepo(targetDir) {
  const rel = path.relative(root, path.resolve(targetDir))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function normalizeSkipped(lock) {
  return (Array.isArray(lock.skippedCommits) ? lock.skippedCommits : []).map(s => (typeof s === 'string' ? s : s.commit))
}

export function normalizeRepoPath(p) {
  return String(p).replace(/\\/g, '/').replace(/^a\//, '').replace(/^b\//, '').replace(/^\.\//, '')
}

/** 命中 OFM 许可证红线时返回匹配的前缀，否则返回 null。 */
export function matchOfmLicenseRedLine(relPath, prefixes) {
  const norm = normalizeRepoPath(relPath)
  for (const prefix of prefixes || []) {
    const p = normalizeRepoPath(prefix)
    if (!p) continue
    if (p.endsWith('/')) {
      if (norm.startsWith(p)) return p
    } else {
      if (norm === p || norm.startsWith(`${p}/`)) return p
    }
  }
  return null
}

function selectedUpstreamKeys(lock, flagValue) {
  const all = Object.keys(lock.upstreams || {})
  if (!flagValue || flagValue === 'all' || flagValue === true) return all
  const list = String(flagValue).split(',').map(s => s.trim()).filter(Boolean)
  return all.filter(k => list.includes(k))
}

function inspectUpstream(lock, key, mirrorsDir) {
  const spec = lock.upstreams[key]
  const dir = path.join(mirrorsDir, spec.mirrorDir || key)
  const out = {
    key,
    dir,
    present: existsSync(path.join(dir, '.git')) || existsSync(path.join(dir, 'HEAD')),
    branch: spec.branch,
    pinnedCommit: spec.commit,
    tag: spec.tag || null,
    lineageAnchor: spec.lineageAnchor || null,
  }
  if (!out.present) {
    out.error = 'mirror directory not found (or not a git work tree)'
    return out
  }
  try {
    out.head = gitLocal(dir, ['rev-parse', 'HEAD']).stdout
    out.originBranchSha = gitLocal(dir, ['rev-parse', '--verify', spec.remoteRef || `origin/${spec.branch}`], { allowFailure: true })
    if (!out.originBranchSha.ok) out.originBranchSha = null
    else out.originBranchSha = out.originBranchSha.stdout

    const pinObj = gitLocal(dir, ['cat-file', '-t', `${spec.commit}^{commit}`], { allowFailure: true })
    out.pinPresentLocally = pinObj.ok && pinObj.stdout === 'commit'

    if (spec.tag) {
      const tagRes = gitLocal(dir, ['rev-parse', `refs/tags/${spec.tag}^{commit}`], { allowFailure: true })
      out.tagCommitResolved = tagRes.ok ? tagRes.stdout : null
      out.tagMatchesExpectedCommit = tagRes.ok && tagRes.stdout === (spec.tagCommit || spec.commit)
    }
    if (spec.lineageAnchor) {
      out.lineageAnchorPresentLocally = gitLocal(dir, ['cat-file', '-e', `${spec.lineageAnchor}^{commit}`], { allowFailure: true }).ok
    }
    if (spec.cleanPackBaseCommit) {
      out.cleanPackBaseCommitPresentLocally = gitLocal(dir, ['cat-file', '-e', `${spec.cleanPackBaseCommit}^{commit}`], { allowFailure: true }).ok
      if (out.cleanPackBaseCommitPresentLocally) {
        // `git merge-base --is-ancestor` 只看 commit DAG，不读 blob，可安全离线执行
        out.cleanPackBaseIsAncestorOfPin = gitLocal(dir, ['merge-base', '--is-ancestor', spec.cleanPackBaseCommit, spec.commit], { allowFailure: true }).ok
      }
    }
    if (out.pinPresentLocally && out.originBranchSha) {
      const aheadBehind = gitLocal(dir, ['rev-list', '--count', `${spec.commit}..${out.originBranchSha}`], { allowFailure: true })
      out.commitsOriginAheadOfPin = aheadBehind.ok ? Number(aheadBehind.stdout) : null
      const behind = gitLocal(dir, ['rev-list', '--count', `${out.originBranchSha}..${spec.commit}`], { allowFailure: true })
      out.commitsPinAheadOfOrigin = behind.ok ? Number(behind.stdout) : null
    }
    out.pinMatchesHead = out.head === spec.commit
  } catch (err) {
    out.error = String(err?.message || err)
  }
  return out
}

function cmdStatus(lock, flags) {
  const m = resolveMirrorsDir(lock, flags)
  const upstreams = {}
  for (const key of selectedUpstreamKeys(lock, flags.upstream)) {
    upstreams[key] = inspectUpstream(lock, key, m.dir)
  }
  return {
    ok: true,
    command: 'status',
    repoRoot: root,
    mirrorsDir: m.dir,
    mirrorsDirSource: m.source,
    gitNoLazyFetch: true,
    upstreams,
    skippedCommitsCount: normalizeSkipped(lock).length,
    protocolRefs: lock.protocolRefs,
  }
}

function cmdFetch(lock, flags) {
  const m = resolveMirrorsDir(lock, flags)
  const results = {}
  for (const key of selectedUpstreamKeys(lock, flags.upstream)) {
    const spec = lock.upstreams[key]
    const dir = path.join(m.dir, spec.mirrorDir || key)
    if (!existsSync(dir)) {
      results[key] = { ok: false, dir, error: 'mirror dir missing; clone it manually outside the repo first (script never writes main git remotes)' }
      continue
    }
    // 唯一允许联网的子命令：故意不设置 GIT_NO_LAZY_FETCH
    const res = spawnSync('git', ['-c', 'core.longpaths=true', '-C', dir, 'fetch', '--tags', '--prune', 'origin'], {
      env: { ...process.env, GIT_NO_LAZY_FETCH: undefined },
      encoding: 'utf8',
      timeout: 180000,
    })
    results[key] = { ok: res.status === 0, status: res.status, dir, stdout: res.stdout || '', stderr: (res.stderr || '').slice(-2000) }
  }
  return { ok: Object.values(results).every(r => r.ok), command: 'fetch', mirrorsDir: m.dir, results }
}

function cmdDiff(lock, flags, positional) {
  const m = resolveMirrorsDir(lock, flags)
  const moduleName = positional[0] || null
  const moduleMap = lock.moduleMap || {}
  let modulesToRun = []
  if (moduleName === '--all' || flags.all) {
    modulesToRun = Object.keys(moduleMap)
  } else if (moduleName) {
    if (!moduleMap[moduleName]) {
      return { ok: false, command: 'diff', error: `unknown module "${moduleName}"`, knownModules: Object.keys(moduleMap) }
    }
    modulesToRun = [moduleName]
  } else {
    return { ok: false, command: 'diff', error: 'diff requires <module> (or --all)', knownModules: Object.keys(moduleMap) }
  }

  const skippedPrefixes = normalizeSkipped(lock)
  const redPrefixes = lock.upstreams?.ofm?.licenseRedLinePaths || []
  const keys = selectedUpstreamKeys(lock, flags.upstream)
  const diffs = {}
  const warnings = []

  for (const mod of modulesToRun) {
    for (const key of keys) {
      const entry = moduleMap[mod]
      const repoPaths = Array.isArray(entry?.[key]) ? entry[key] : []
      if (repoPaths.length === 0) continue
      const spec = lock.upstreams[key]
      const dir = path.join(m.dir, spec.mirrorDir || key)
      if (!existsSync(dir)) {
        warnings.push(`mirror missing for ${key}: ${dir}`)
        continue
      }
      // 默认 base：ofm 取干净基线 commit（便于看自干净基线以来的增量），hub 取谱系锚点；--base/--target 可覆盖
      const base = typeof flags.base === 'string'
        ? flags.base
        : (key === 'ofm' ? (lock.cleanChannelPack?.commit || spec.cleanPackBaseCommit || spec.commit) : (spec.lineageAnchor || spec.commit))
      const target = typeof flags.target === 'string' ? flags.target : spec.commit
      const revRange = `${base}..${target}`

      const logRes = gitLocal(dir, ['log', '--no-merges', '--no-renames', '--format=%H%x09%ad%x09%s', '--date=short', revRange, '--', ...repoPaths])
      let commits = logRes.stdout ? logRes.stdout.split('\n').filter(Boolean).map(line => {
        const [sha, date, ...rest] = line.split('\t')
        return { sha, date, subject: rest.join('\t') }
      }) : []

      const skippedFound = commits.filter(c => skippedPrefixes.some(p => c.sha.startsWith(p) || p.startsWith(c.sha.slice(0, 7))))
      commits = commits.filter(c => !skippedFound.some(s => s.sha === c.sha))
      if (typeof flags.limit === 'string') commits = commits.slice(0, Number(flags.limit))

      // 触碰文件列表：git log --name-only 只看 tree diff，配合 GIT_NO_LAZY_FETCH=1 离线安全
      const nameRes = gitLocal(dir, ['log', '--no-merges', '--no-renames', '--name-only', '--format=', revRange, '--', ...repoPaths])
      const touchedFiles = [...new Set((nameRes.stdout || '').split('\n').map(s => s.trim()).filter(Boolean))]
      const cleanRoomOnlyFiles = []
      const cleanFiles = []
      for (const f of touchedFiles) {
        const red = key === 'ofm' ? matchOfmLicenseRedLine(f, redPrefixes) : null
        if (red) cleanRoomOnlyFiles.push({ path: f, matchedRedLine: red, label: lock.policy?.cleanRoomOnlyLabel || 'clean-room-only' })
        else cleanFiles.push(f)
      }

      const item = {
        ok: true,
        module: mod,
        upstream: key,
        mirrorDir: dir,
        base,
        target,
        gitNoLazyFetch: true,
        paths: repoPaths,
        commitCount: commits.length,
        commits,
        skippedFound,
        touchedFileCount: touchedFiles.length,
        cleanFiles,
        cleanRoomOnlyFiles,
      }

      if (typeof flags.out === 'string' && flags.out.length > 0) {
        // 导出 patch 时强制排除 clean-room-only 路径；写到仓外或 .tmp/ 下指定目录（绝不写进 src/）
        const outDir = path.resolve(process.cwd(), flags.out)
        if (isInsideRepo(outDir) && !path.relative(root, outDir).startsWith('.tmp')) {
          return { ok: false, command: 'diff', error: `refusing to write diff patch into repo path outside .tmp/: ${outDir}` }
        }
        mkdirSync(outDir, { recursive: true })
        const patchName = `${mod}-${key}-${target.slice(0, 12)}.patch`
        const patchPath = path.join(outDir, patchName)
        if (cleanFiles.length === 0) {
          writeFileSync(patchPath, '', 'utf8')
        } else {
          // 显式导出 patch 时才允许 git 按需补齐所涉及文件的 blob（仅 cleanFiles 子集；禁 rename 相似度避免遍历无关文件 blob）
          const res = spawnSync('git', ['--no-pager', '-c', 'core.longpaths=true', '-c', 'core.quotepath=false', '-c', 'diff.renames=false', '-c', 'core.color=never', '-C', dir, 'diff', '--no-renames', '--no-color', `${base}..${target}`, '--', ...cleanFiles], {
            env: {
              ...process.env,
              GIT_TERMINAL_PROMPT: '0',
              GCM_INTERACTIVE: 'Never',
              GIT_PAGER: 'cat',
            },
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024,
            timeout: 120000,
          })
          if (res.status !== 0) {
            item.patchWriteError = (res.stderr || '').trim()
          } else {
            writeFileSync(patchPath, res.stdout || '', 'utf8')
            item.patchFile = patchPath
            item.patchBytes = Buffer.byteLength(res.stdout || '')
          }
        }
        item.patchExcludedRedLineFiles = cleanRoomOnlyFiles.map(x => x.path)
      }
      if (cleanRoomOnlyFiles.length > 0) {
        warnings.push(`${mod}/${key}: ${cleanRoomOnlyFiles.length} file(s) flagged clean-room-only (${cleanRoomOnlyFiles.map(x => x.path).join(', ')})`)
      }
      diffs[`${mod}:${key}`] = item
    }
  }

  return { ok: true, command: 'diff', mirrorsDir: m.dir, diffs, warnings }
}

function checkLockIntegrity(lock) {
  const checks = []
  const push = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail })
  const hub = lock.upstreams?.hub || {}
  const ofm = lock.upstreams?.ofm || {}

  push('hub.commit pinned', hub.commit === REQUIRED_LOCK_ITEMS.hubCommit, hub.commit)
  push('hub.tag pinned', hub.tag === REQUIRED_LOCK_ITEMS.hubTag, hub.tag)
  push('hub.lineageAnchor pinned', hub.lineageAnchor === REQUIRED_LOCK_ITEMS.hubLineageAnchor, hub.lineageAnchor)
  push('hub.tagCommit matches pin (lightweight/single commit tag)', hub.tagCommit === REQUIRED_LOCK_ITEMS.hubCommit, hub.tagCommit)
  push('ofm.commit pinned', ofm.commit === REQUIRED_LOCK_ITEMS.ofmCommit, ofm.commit)
  push('ofm.tagCommit pinned (v3.2.8 != ofm HEAD pin by design)', ofm.tagCommit === 'c3905446d2ce4c44d5fa3c5d34aff2327843b8b8', ofm.tagCommit)
  push('ofm.cleanPackBaseCommit / cleanChannelPack.commit pinned',
    ofm.cleanPackBaseCommit === REQUIRED_LOCK_ITEMS.ofmCleanBaseCommit && lock.cleanChannelPack?.commit === REQUIRED_LOCK_ITEMS.ofmCleanBaseCommit,
    { ofmCleanPackBase: ofm.cleanPackBaseCommit, cleanChannelPack: lock.cleanChannelPack?.commit })

  for (const [k, sha] of Object.entries(REQUIRED_LOCK_ITEMS.protocolRefs)) {
    push(`protocolRefs.${k}`, lock.protocolRefs?.[k]?.commit === sha, lock.protocolRefs?.[k]?.commit)
  }

  const skipped = normalizeSkipped(lock)
  for (const s of REQUIRED_LOCK_ITEMS.skippedCommits) {
    push(`skippedCommits includes ${s}`, skipped.some(x => x === s || x.startsWith(s)), s)
  }

  const redLines = Array.isArray(ofm.licenseRedLinePaths) ? ofm.licenseRedLinePaths : []
  push('ofm.licenseRedLinePaths contains all required red-line paths',
    REQUIRED_LOCK_ITEMS.ofmLicenseRedLinePaths.every(p => redLines.includes(p)), redLines)

  push('cleanChannelPack reference sha256 recorded',
    lock.cleanChannelPack?.referencePackSha256 === '18c7629f2e65c894b46e24e95b6dfa45397fa1f4490590a645c1e1058264daa9',
    lock.cleanChannelPack?.referencePackSha256)

  return checks
}

async function cmdVerify(lock, flags) {
  const m = resolveMirrorsDir(lock, flags)
  const lockChecks = checkLockIntegrity(lock)
  const failures = []
  for (const c of lockChecks) if (!c.ok) failures.push({ kind: 'lock-integrity', name: c.name, detail: c.detail })

  // 1. 许可证红线路径参数检查（`--paths a,b` 按 ofm 仓库相对路径核对）
  const redLineHits = []
  if (typeof flags.paths === 'string' && flags.paths.trim()) {
    const redPrefixes = lock.upstreams?.ofm?.licenseRedLinePaths || []
    for (const raw of flags.paths.split(',').map(s => s.trim()).filter(Boolean)) {
      const red = matchOfmLicenseRedLine(raw, redPrefixes)
      if (red) redLineHits.push({ path: raw, matchedRedLine: red, label: lock.policy?.cleanRoomOnlyLabel || 'clean-room-only' })
    }
    if (redLineHits.length > 0) {
      failures.push({ kind: 'clean-room-only-paths-in-verify', hits: redLineHits })
    }
  }

  // 2. 上游镜像离线 pin 存在性核验（GIT_NO_LAZY_FETCH=1；缺镜像时报告但不阻断纯代码门禁，--require-mirrors 可强制）
  const mirrorPinChecks = {}
  for (const key of ['hub', 'ofm']) {
    const spec = lock.upstreams[key]
    const dir = path.join(m.dir, spec.mirrorDir || key)
    const exists = existsSync(path.join(dir, '.git')) || existsSync(path.join(dir, 'HEAD'))
    const item = { dir, present: exists }
    if (exists) {
      item.commitExists = gitLocal(dir, ['cat-file', '-e', `${spec.commit}^{commit}`], { allowFailure: true }).ok
      item.lineageAnchorExists = spec.lineageAnchor ? gitLocal(dir, ['cat-file', '-e', `${spec.lineageAnchor}^{commit}`], { allowFailure: true }).ok : null
      if (spec.cleanPackBaseCommit) {
        item.cleanPackBaseCommitExists = gitLocal(dir, ['cat-file', '-e', `${spec.cleanPackBaseCommit}^{commit}`], { allowFailure: true }).ok
        item.cleanPackBaseAncestorOfPin = gitLocal(dir, ['merge-base', '--is-ancestor', spec.cleanPackBaseCommit, spec.commit], { allowFailure: true }).ok
      }
      if (spec.tag) {
        const t = gitLocal(dir, ['rev-parse', `refs/tags/${spec.tag}^{commit}`], { allowFailure: true })
        item.tagCommit = t.ok ? t.stdout : null
        item.expectedTagCommit = spec.tagCommit || spec.commit
        item.tagMatchesExpectedCommit = t.ok && t.stdout === item.expectedTagCommit
      }
      if (!item.commitExists || (spec.lineageAnchor && item.lineageAnchorExists !== true)) {
        failures.push({ kind: 'mirror-missing-pinned-commit', upstream: key, item })
      }
      if (spec.tag && item.tagMatchesExpectedCommit !== true) {
        failures.push({ kind: 'mirror-tag-mismatch', upstream: key, item })
      }
      if (key === 'ofm' && (item.cleanPackBaseCommitExists !== true || item.cleanPackBaseAncestorOfPin !== true)) {
        failures.push({ kind: 'ofm-clean-base-not-ancestor-of-pin', item })
      }
    } else if (flags['require-mirrors']) {
      failures.push({ kind: 'mirror-missing', upstream: key, dir })
    }
    mirrorPinChecks[key] = item
  }

  // 3. 可选 --pack-gate：渠道包源码 staging 构建 + 门禁（不碰 shipped pack.js）+ B2 目标文件存在性检查
  let packGate = { ran: false }
  if (flags['pack-gate']) {
    const { buildPack } = await import('./build-channel-pack.mjs')
    const res = await buildPack({ check: true, quiet: true })
    const b2Targets = ['account-pool.ts', 'qoder-adapter.ts', 'buddy-auth.ts', 'channel-pack-store.ts']
    const b2Presence = {}
    for (const f of b2Targets) b2Presence[f] = existsSync(path.join(root, 'vendor', 'channel-pack', 'src', f))
    const b2AllPresent = Object.values(b2Presence).every(Boolean)
    if (!res.ok) failures.push({ kind: 'pack-gate-failed', failures: res.gate?.failures || res.error || res })
    if (!b2AllPresent) failures.push({ kind: 'b2-target-files-missing', b2Presence })
    packGate = {
      ran: true,
      ok: Boolean(res.ok) && b2AllPresent,
      mode: res.mode,
      bytes: res.bytes ?? null,
      sha256: res.sha256 ?? null,
      shippedUntouched: res.shippedUntouched ?? null,
      shippedSha256: res.shippedSha256 ?? null,
      migratedMarkers: res.gate?.checks?.migratedMarkerCount ?? null,
      provenanceOk: res.gate?.checks?.provenance?.every(p => p.ok) ?? false,
      b2TargetFilesPresent: b2Presence,
      gateFailures: res.gate?.failures || (res.error ? [res.error] : []),
      gateWarnings: res.gate?.warnings || [],
    }
  }

  return {
    ok: failures.length === 0,
    command: 'verify',
    gitNoLazyFetch: true,
    mirrorsDir: m.dir,
    lockChecksPassed: lockChecks.filter(c => c.ok).length,
    lockChecksTotal: lockChecks.length,
    lockChecks,
    mirrorPinChecks,
    redLineChecks: {
      configuredOfmRedLinePaths: lock.upstreams?.ofm?.licenseRedLinePaths || [],
      requestedPathsFlagged: redLineHits,
    },
    packGate,
    failures,
  }
}

const HELP = `usage: node scripts/upstream-sync.mjs <status|fetch|diff|verify> [options]
  status [--json] [--mirrors-dir <dir>] [--upstream hub|ofm|all]
  fetch  [--upstream hub|ofm|all] [--json] [--mirrors-dir <dir>]   (only subcommand that uses network)
  diff   <module|--all> [--upstream hub|ofm|all] [--base <sha>] [--target <sha>] [--out <dir>] [--limit <n>] [--json]
  verify [--pack-gate] [--paths a,b] [--require-mirrors] [--json] [--mirrors-dir <dir>]
common:
  --mirrors-dir <dir> or env XDPOOL_UPSTREAM_DIR overrides upstream-lock.json mirrorsDir (default ../_upstreams)
  all local git queries run with GIT_NO_LAZY_FETCH=1`

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2))
  const sub = positional[0]
  if (!sub || flags.help || sub === 'help' || sub === '--help') {
    console.log(HELP)
    process.exit(sub ? 0 : 1)
  }
  const lock = readLock()
  let result
  if (sub === 'status') result = cmdStatus(lock, flags)
  else if (sub === 'fetch') result = cmdFetch(lock, flags)
  else if (sub === 'diff') result = cmdDiff(lock, flags, positional.slice(1))
  else if (sub === 'verify') result = await cmdVerify(lock, flags)
  else {
    result = { ok: false, error: `unknown subcommand "${sub}"` }
  }

  if (flags.json) {
    console.log(JSON.stringify(result))
  } else {
    if (result.command === 'status') {
      console.log(`mirrorsDir: ${result.mirrorsDir} (${result.mirrorsDirSource})`)
      for (const [k, u] of Object.entries(result.upstreams)) {
        console.log(`  ${k}: present=${u.present} pin=${String(u.pinnedCommit).slice(0, 12)} head=${String(u.head || '').slice(0, 12)} pinPresentLocally=${u.pinPresentLocally} tag=${u.tag}${u.error ? ' error=' + u.error : ''}`)
      }
    } else if (result.command === 'verify') {
      console.log(`verify: ${result.ok ? 'OK' : 'FAILED'} (${result.lockChecksPassed}/${result.lockChecksTotal} lock checks, mirrorsDir=${result.mirrorsDir})`)
      if (result.packGate?.ran) {
        console.log(`  pack-gate: ok=${result.packGate.ok} bytes=${result.packGate.bytes} shippedUntouched=${result.packGate.shippedUntouched} provenanceOk=${result.packGate.provenanceOk}`)
      }
      for (const f of result.failures) console.log(`  FAIL: ${JSON.stringify(f)}`)
    } else {
      console.log(JSON.stringify(result, null, 2))
    }
  }
  process.exit(result.ok ? 0 : 1)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: String(err?.stack || err) }))
    else console.error(String(err?.stack || err))
    process.exit(1)
  })
}
