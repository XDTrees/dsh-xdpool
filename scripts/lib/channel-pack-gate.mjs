/**
 * Channel Pack 构建与回归门禁（吸收 OFM `scripts/lib/channel-pack-gate.mjs` 思路并按本仓现状改造）。
 *
 * B4b 现状（`pack.js` 已由 `vendor/channel-pack/src/` 全量源码重建）：
 * - `pack.js` 不再含任何本地补丁标记；所有本地逻辑均已迁回 `src/*.ts`，并在源码旁保留迁移 tag
 *   （注册于下方 `MIGRATED_MARKERS` 表）。门禁同时检查：源码未注册 tag、源码 tag 不足下限、
 *   构建产物中持久代码子串不足下限三个方向。
 * - `PACK_MARKERS` 为干净基线持久标记下限；provider 路由字符串与 `registerAdapter` 调用做静态核对，
 *   运行时 13 provider / `Config` / 导出行为由 `build-channel-pack.mjs` 的封网 smoke-import 实测。
 * - `PROVENANCE.md` 四个受管文件（`pack.js` / `qoder-auth-wasm.wasm` / `NOTICE.md` / `LICENSE`）的
 *   SHA-256 必须与 `vendor/channel-pack/` 磁盘文件一致（与 `tests/channel-pack-provenance.test.ts` 口径一致）。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

/** 干净基线（`ofm@8d6db2f` 打包产物）与当前 shipped `pack.js` 实测均满足的持久代码标记下限。 */
export const PACK_MARKERS = [
  { marker: 'createBlankReasoningSuppressor', minCount: 6 },
  { marker: 'createChannelFetch', minCount: 3 },
  { marker: 'ChannelNetworkError', minCount: 4 },
  { marker: 'registerAdapterIdempotent', minCount: 13 },
  { marker: 'createChannelPackStore', minCount: 2 },
  // B3 源码化后 `stream` 将原嵌套循环里 3 处重复 `classifyTraeError(...)` 合并为循环入口 1 处
  // （语义等价），产物命中从 5 变为 3（1 定义 + 1 stream 调用 + 1 trae-auth 调用）；行为由
  // `trae-4011-strict` 与 `trae-4011-339.test.ts` 覆盖。
  { marker: 'classifyTraeError', minCount: 3 },
  { marker: 'AccountPool', minCount: 5 },
  { marker: 'BuddyAuth', minCount: 15 },
  { marker: 'QoderAdapter', minCount: 7 },
  { marker: 'TraeAdapter', minCount: 5 },
  { marker: 'wrapAdapterWithTokenLedger', minCount: 2 },
  { marker: 'SettingsStore', minCount: 4 },
  { marker: 'CodeArtsAuth', minCount: 6 },
  { marker: 'isDuplicateRegistrationError', minCount: 2 },
  { marker: 'recordTokenUsage', minCount: 3 },
]

/**
 * 本仓本地补丁迁移标记表（约定源码注释 `// [xdpool-migrated: <id>]`）。
 *
 * B2 已迁入 15 条（每项同时在源码旁保留 ≥ `minSourceTags` 个 tag、在构建产物中保留 ≥ `minCount` 次
 * 持久代码子串）。注意 esbuild 非压缩打包会保留标识符名但剥离注释、并把字符串内非 ASCII 字符转义为
 * `\uXXXX`，因此 `marker` 一律选用纯 ASCII 标识符或 ASCII 代码片段。B3–B4 继续逐批追加断言。
 */
export const MIGRATED_MARKERS = [
  { id: 'config-volatile-guard', marker: 'candidate.volatile', minCount: 2, minSourceTags: 2 },
  { id: 'wb-refresh-suppress', marker: 'AUTO_REFRESH_SUPPRESSED_PROVIDERS', minCount: 2, minSourceTags: 4 },
  { id: 'store-backend-336', marker: 'decideChannelPackBackend', minCount: 2, minSourceTags: 3 },
  { id: 'pool-persist-307', marker: 'ensureOrphansLoaded', minCount: 4, minSourceTags: 7 },
  { id: 'pool-orphan-r2', marker: 'orphanFingerprints', minCount: 4, minSourceTags: 8 },
  { id: 'pool-empty-guard-200', marker: 'DSH_XDPOOL_ALLOW_EMPTY_ACCOUNTS', minCount: 1, minSourceTags: 1 },
  { id: 'channel-usage-277', marker: 'orderXdpoolCandidates', minCount: 2, minSourceTags: 3 },
  { id: 'buddy-refresh-guard-359', marker: 'nextTime(token.expiresAt', minCount: 1, minSourceTags: 1 },
  { id: 'qoder-payload-slim-155', marker: 'shrinkQoderPayload', minCount: 2, minSourceTags: 2 },
  { id: 'qoder-queue-timeout', marker: 'QODER_QUEUE_MIN_DELAY_MS', minCount: 2, minSourceTags: 3 },
  { id: 'qoder-header-timeout', marker: 'clearTimeout(headerTimer)', minCount: 1, minSourceTags: 1 },
  { id: 'qoder-failure-classes', marker: 'classifyQoderFailure', minCount: 2, minSourceTags: 5 },
  { id: 'qoder-cooldown-scope', marker: 'recordsQoderRateLimit', minCount: 2, minSourceTags: 1 },
  { id: 'retry-after-overflow-guard', marker: 'MAX_QODER_TIMEOUT_DELAY_MS', minCount: 2, minSourceTags: 2 },
  { id: 'qoder-response-body-discard', marker: 'discardQoderResponseBody', minCount: 2, minSourceTags: 2 },
  // ── B3（TRAE 源码化 B4-05 / B4-06 / B4-07 与无冲突上游小项）──
  // 下列 marker 均实测在干净基线 `.tmp/pack.baseline.js` 中命中 0 次（保留为纯 ASCII 代码子串）。
  { id: 'trae-device-shape', marker: 'traeCheckinDeviceId', minCount: 1, minSourceTags: 3 },
  { id: 'trae-4011-channels', marker: 'TRAE_FALLBACK_CHANNELS_339', minCount: 1, minSourceTags: 1 },
  { id: 'trae-all-limited-guard', marker: 'throwIfAllAccountsRateLimited(TRAE', minCount: 1, minSourceTags: 1 },
  { id: 'trae-4011-strict', marker: 'isTrae4011', minCount: 2, minSourceTags: 4 },
  { id: 'trae-4011-sse-code', marker: 'rotatableError.upstreamCode', minCount: 1, minSourceTags: 2 },
  { id: 'trae-vision-five-tier', marker: 'traeModalityOverride', minCount: 1, minSourceTags: 5 },
  { id: 'trae-u002-access-rejected', marker: 'traeAccessRejectedError', minCount: 2, minSourceTags: 2 },
  { id: 'trae-u001-context-limit', marker: 'isTraeContextSizeRejection', minCount: 1, minSourceTags: 2 },
  { id: 'trae-session-code-4000105', marker: '4000105', minCount: 2, minSourceTags: 2 },
  { id: 'trae-agent-v3-seal', marker: 'traeAgentV3Seal', minCount: 2, minSourceTags: 1 },
  { id: 'trae-agent-v3-sticky', marker: 'traeAgentV3StickyKey', minCount: 2, minSourceTags: 1 },
  { id: 'trae-agent-v3-schema', marker: 'traeAgentV3UnwrapCall', minCount: 2, minSourceTags: 1 },
  { id: 'trae-agent-v3-turn', marker: 'agentV3Turn', minCount: 2, minSourceTags: 4 },
  // ── B4a 新增（以下 marker 均实测在干净基线 `.tmp/pack.baseline.js` 命中 0 次）──
  { id: 'lane-allowed-ids', marker: 'laneAllowedIds', minCount: 11, minSourceTags: 11 },
  { id: 'lane-display-name', marker: 'LANE_DISPLAY_NAME', minCount: 3, minSourceTags: 3 },
  { id: 'lane-yield-201', marker: 'DSH_XDPOOL_OWNS_POOL_LANES', minCount: 1, minSourceTags: 1 },
  { id: 'remote-catalog-ttl', marker: 'DSH_XDPOOL_CATALOG_TTL_MS', minCount: 1, minSourceTags: 10 },
  { id: 'channel-fetch-bind-140', marker: 'const boundFetch = options.fetchImpl', minCount: 1, minSourceTags: 1 },
  { id: 'store-context-budgets', marker: 'sanitizeContextBudgets', minCount: 4, minSourceTags: 2 },
  { id: 'store-selection-touched', marker: 'sanitizeSelectionTouched', minCount: 4, minSourceTags: 2 },
  { id: 'tool-flat-234', marker: 'tool.function ?? tool', minCount: 2, minSourceTags: 2 },
  { id: 'minimax-tool-name-226', marker: '(state.toolName ?? "")', minCount: 1, minSourceTags: 1 },
  { id: 'zcode-405-unsupported-client', marker: 'Unsupported client. Please use the official ZCode client.', minCount: 1, minSourceTags: 1 },
  { id: 'zcode-no-code-block', marker: 'isZcodeBlockedWithoutCode', minCount: 3, minSourceTags: 2 },

  {"id":"buddy-drop-blank-wire","marker":"dropBlankWireMessages","minCount":2,"minSourceTags":1},
  {"id":"channel-account-dedupe","marker":"const dedupeChannelAccounts = async () => {","minCount":1,"minSourceTags":1},
  {"id":"codearts-403-not-auth","marker":"|signature\\s+fail|Unauthorized/i.test(body)","minCount":1,"minSourceTags":1},
  {"id":"codearts-auth-rotate","marker":"const next = await this.options.accountPool.getAvailableAccount(\"codearts\", options.model, rateLimitTried);","minCount":1,"minSourceTags":1},
  {"id":"codearts-benefit-error-kinds","marker":"probe.includes(\"InferHub.4004.200\")","minCount":1,"minSourceTags":1},
  {"id":"codearts-benefit-header-150","marker":"const extraSignedHeaders = void 0","minCount":1,"minSourceTags":1},
  {"id":"codearts-claim-one-account","marker":"const singleId = typeof req.accountId === \"string\" ? req.accountId.trim() : \"\"","minCount":1,"minSourceTags":1},
  {"id":"codearts-credential-expired","marker":"function codeartsCredentialExpired(credential)","minCount":1,"minSourceTags":1},
  {"id":"codearts-credential-heal","marker":"healExpiredCodeArtsCredentials(","minCount":2,"minSourceTags":2},
  {"id":"codearts-credit-token-package","marker":"package_token_amount","minCount":1,"minSourceTags":3},
  {"id":"codearts-error-detail-41","marker":"const failureDetail = errorDetail(errorText).slice(0, 200)","minCount":1,"minSourceTags":1},
  {"id":"codearts-image-bridge","marker":"codearts: image attachment bridge is unavailable","minCount":1,"minSourceTags":3},
  {"id":"codearts-intl-host","marker":"function codeartsSiteHost(base)","minCount":1,"minSourceTags":4},
  {"id":"codearts-model-metadata","marker":"function modalitiesFor(","minCount":1,"minSourceTags":3},
  {"id":"codearts-quota-codes-192","marker":"TM.00001050","minCount":1,"minSourceTags":1},
  {"id":"codearts-resign-headers","marker":"if (this.options.codeartsResignHeaders === true)","minCount":1,"minSourceTags":1},
  {"id":"codearts-snap-envelope-strict","marker":"Object.hasOwn(raw, \"code\")","minCount":1,"minSourceTags":2},
  {"id":"codearts-sse-error-code","marker":"error_code=${data.error_code}","minCount":1,"minSourceTags":1},
  {"id":"codearts-sts-advice","marker":"const advice = codeartsCredentialExpired(credential)","minCount":1,"minSourceTags":1},
  {"id":"codearts-sts-expired-oauth","marker":"errorCode.includes(\"STS5.1806\")","minCount":1,"minSourceTags":1},
  {"id":"codearts-ua-override","marker":"headers.set(\"user-agent\", \"CodeArts-Agent/1.0 (Windows NT 10.0; Win64; x64)\");","minCount":1,"minSourceTags":1},
  {"id":"context-budget-adapter-wrap","marker":"Symbol(\"channel-pack:rawAdapter\")","minCount":1,"minSourceTags":2},
  {"id":"pool-context-budget-rpc","marker":"case \"model.setContextBudget\":","minCount":1,"minSourceTags":3},
  {"id":"pool-selection-context-budget","marker":"contextBudgetsFor(provider)","minCount":2,"minSourceTags":1},
  {"id":"startup-mute-empty-blocklist","marker":"const POOL_OWNED_PROVIDERS =","minCount":1,"minSourceTags":1},
  {"id":"trae-checkin-status-in-credits","marker":"collectCreditsStatus(traeStatusAccounts, TRAE, {","minCount":1,"minSourceTags":1},
  {"id":"qoder-account-biz-codes-271","marker":"function isQoderAccountLevelBusinessCode(","minCount":1,"minSourceTags":1},
  {"id":"qoder-account-failures-271","marker":"accountFailures.push(","minCount":1,"minSourceTags":1},
  {"id":"qoder-business-code-of-271","marker":"function qoderBusinessCodeOf(","minCount":1,"minSourceTags":1},
  {"id":"qoder-envelope-flush-271","marker":"qoderErrorFrame(inner, envelopeStatusOf(payload))","minCount":2,"minSourceTags":1},
  {"id":"qoder-envelope-status-271","marker":"function envelopeStatusOf(","minCount":1,"minSourceTags":1},
  {"id":"qoder-error-frame-271","marker":"function qoderErrorFrame(","minCount":1,"minSourceTags":1},
  {"id":"qoder-http-biz-rotate-271","marker":"isQoderAccountLevelBusinessCode(qoderBusinessCodeOf(errorText))","minCount":1,"minSourceTags":1},
  {"id":"qoder-pricing-refusal","marker":"detail: pricingUrl","minCount":1,"minSourceTags":1},
  {"id":"qoder-rotate-failure-suffix","marker":"function qoderRotateFailureSuffix(","minCount":1,"minSourceTags":1},
  {"id":"qoder-sse-code-quota-271","marker":"data.code === QUOTA_EXCEEDED_CODE","minCount":1,"minSourceTags":1},
  {"id":"qoder-sse-exhaust-note-271","marker":"qErr.code || \"QUOTA_EXCEEDED\"","minCount":1,"minSourceTags":1},
  {"id":"qoder-sse-status-quota-271","marker":"const qoderAccountLevel = label.startsWith(\"qoder\")","minCount":1,"minSourceTags":1},
  {"id":"raccoon-200109-policy","marker":"function throwIfRaccoonRestricted(","minCount":1,"minSourceTags":1},
  {"id":"raccoon-sse-throw-if-error","marker":"config.throwIfError?.(data)","minCount":1,"minSourceTags":1},
  {"id":"raccoon-account-policy-200109","marker":"function isRaccoonAccountRestricted(","minCount":1,"minSourceTags":1},
  {"id":"raccoon-catalog-headers-280","marker":"raccoonHeaders(credential, this.product),","minCount":1,"minSourceTags":1},
  {"id":"raccoon-chat-headers-280","marker":"raccoonHeaders(credential, this.product, { accept: \"text/event-stream\" })","minCount":1,"minSourceTags":1},
  {"id":"raccoon-credit-envelope-strict","marker":"envelope.explicitCodeOk","minCount":1,"minSourceTags":1},
  {"id":"raccoon-credits-headers-280","marker":"raccoonHeaders(credential, product),","minCount":2,"minSourceTags":1},
  {"id":"raccoon-device-seed-280","marker":"function raccoonStableAccountSeed(","minCount":1,"minSourceTags":1},
  {"id":"raccoon-headers-builder-280","marker":"product.clientPlatform.length > 0","minCount":1,"minSourceTags":1},
  {"id":"raccoon-headers-ua-280","marker":"product.userAgent.length > 0","minCount":1,"minSourceTags":1},
  {"id":"raccoon-no-throttle-280","marker":"function raccoonEffectiveDeviceId(","minCount":1,"minSourceTags":2},
  {"id":"raccoon-userinfo-headers","marker":"raccoonHeaders(credential, product),","minCount":2,"minSourceTags":1},
  {"id":"trae-emitted-no-rotate-271","marker":"!emittedAnyOutput","minCount":1,"minSourceTags":1},
  {"id":"trae-pool-fallback-154","marker":"resolveCredentialForAccount(entry.id).catch(() => void 0)","minCount":1,"minSourceTags":1},
  {"id":"trae-rotate-account-271","marker":"async rotateTraeAccount(","minCount":1,"minSourceTags":1},
  {"id":"trae-rotate-limit-271","marker":"function traeRotateLimit(","minCount":1,"minSourceTags":1},
  {"id":"trae-rotate-note-271","marker":"function traeRotateFailureNote(","minCount":1,"minSourceTags":1},
  {"id":"trae-rotate-suffix-271","marker":"function traeRotateFailureSuffix(","minCount":1,"minSourceTags":1},
  {"id":"trae-unified-rotate-loop-271","marker":"rotateLimit === void 0 || rotations < rotateLimit","minCount":1,"minSourceTags":1},
  {"id":"wb-codex-banner","marker":"You are a coding agent running in this environment, a terminal-based coding assistant","minCount":1,"minSourceTags":1},
  {"id":"wb-developer-to-system","marker":"if (message2.role === \"developer\") message2.role = \"system\";","minCount":1,"minSourceTags":1},
  {"id":"wb-intl-conversation-headers","marker":"\"X-Conversation-Request-ID\"","minCount":1,"minSourceTags":1},
  {"id":"wb-system-phrase-11128","marker":"\"running on DeepSeek Harness\"","minCount":1,"minSourceTags":1},
  { id: "openai-drop-blank-wire", marker: "return dropBlankWireMessages(wire)", minCount: 2, minSourceTags: 1 },
]

/** xdpool 生产配置（`src/channels.ts` 传 `disableOpencode: true`）挂载的主渠道 provider 集合（13 个）。 */
export const EXPECTED_PROVIDERS = [
  'codearts',
  'buddy',
  'workbuddy',
  'lobsterai',
  'qoder',
  'qodercn',
  'trae',
  'cline',
  'loomy',
  'raccoon',
  'minimax',
  'gemini',
  'zcode',
]

/** 未传 `disableOpencode`（或传 false）时额外注册的 OpenCode 匿名免费路由。 */
export const OPTIONAL_PROVIDERS = ['opencode']

const MIGRATED_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/

export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

export function countOccurrences(text, needle) {
  if (typeof needle !== 'string' || needle.length === 0) return 0
  return text.split(needle).length - 1
}

export function countMarkers(text, list = PACK_MARKERS) {
  const map = new Map()
  for (const item of list) {
    const marker = typeof item === 'string' ? item : item.marker
    map.set(marker, countOccurrences(text, marker))
  }
  return map
}

/** 本次构建产物是否跌破基线标记下限。 */
export function markerShortfalls(builtText, list = PACK_MARKERS) {
  const out = []
  for (const item of list) {
    const marker = typeof item === 'string' ? item : item.marker
    const expected = typeof item === 'string' ? 1 : (item.minCount ?? 1)
    const actual = countOccurrences(builtText, marker)
    if (actual < expected) out.push({ marker, expected, actual })
  }
  return out
}

/** 标记表中在当前 shipped bundle 里一次都不出现的失效项（仅作警告，方便人工刷新清单）。 */
export function staleMarkers(shippedText, list = PACK_MARKERS) {
  return list
    .map(item => (typeof item === 'string' ? item : item.marker))
    .filter(marker => countOccurrences(shippedText, marker) === 0)
}

/** 从源码文件列表收集所有 `// [xdpool-migrated: <id>]` 标签。 */
export function collectSourceMigratedTags(sourceFiles) {
  const tagCounts = new Map()
  const occurrences = []
  for (const { file, text } of sourceFiles) {
    const re = /\[\s*xdpool-migrated\s*:\s*([a-zA-Z0-9][a-zA-Z0-9._-]*)\s*\]/g
    let m
    while ((m = re.exec(text)) !== null) {
      const tag = m[1]
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1)
      occurrences.push({ tag, file })
    }
  }
  return { tagCounts, occurrences }
}

export function checkMigratedGate(sourceFiles, builtText, table = MIGRATED_MARKERS) {
  const failures = []
  const seenIds = new Set()
  const tableById = new Map()
  for (const entry of table) {
    if (!entry || typeof entry.id !== 'string' || !MIGRATED_ID_RE.test(entry.id)) {
      failures.push({ kind: 'invalid-migrated-entry', entry })
      continue
    }
    if (seenIds.has(entry.id)) failures.push({ kind: 'duplicate-migrated-id', id: entry.id })
    seenIds.add(entry.id)
    tableById.set(entry.id, entry)
    if (typeof entry.marker !== 'string' || entry.marker.length === 0) {
      failures.push({ kind: 'migrated-entry-missing-marker', id: entry.id })
    }
  }

  const { tagCounts } = collectSourceMigratedTags(sourceFiles)
  for (const [tag, count] of tagCounts) {
    if (!tableById.has(tag)) {
      failures.push({ kind: 'unregistered-migrated-tag', tag, sourceCount: count })
    }
  }

  for (const entry of table) {
    if (!entry || typeof entry.id !== 'string' || !tableById.has(entry.id)) continue
    const sourceCount = tagCounts.get(entry.id) ?? 0
    const minSourceTags = entry.minSourceTags ?? 1
    if (sourceCount < minSourceTags) {
      failures.push({ kind: 'migrated-tag-missing-in-source', id: entry.id, expected: minSourceTags, actual: sourceCount })
    }
    if (typeof entry.marker === 'string' && entry.marker.length > 0) {
      const expected = entry.minCount ?? 1
      const actual = countOccurrences(builtText, entry.marker)
      if (actual < expected) {
        failures.push({ kind: 'migrated-marker-shortfall-in-bundle', id: entry.id, marker: entry.marker, expected, actual })
      }
    }
  }
  return failures
}

/**
 * 列出迁移标记表每一项的实测命中数（源码 tag 数与产物子串数），供门禁摘要与报告销号使用。
 */
export function describeMigratedMarkers(sourceFiles, builtText, table = MIGRATED_MARKERS) {
  const { tagCounts } = collectSourceMigratedTags(sourceFiles)
  return table.map(entry => {
    const sourceTagCount = tagCounts.get(entry.id) ?? 0
    const markerCount = countOccurrences(builtText, entry.marker)
    const minSourceTags = entry.minSourceTags ?? 1
    const minCount = entry.minCount ?? 1
    return {
      id: entry.id,
      marker: entry.marker,
      minCount,
      markerCount,
      minSourceTags,
      sourceTagCount,
      ok: markerCount >= minCount && sourceTagCount >= minSourceTags,
    }
  })
}

/** 解析 `PROVENANCE.md` 表格里的文件 SHA-256（与 tests/channel-pack-provenance.test.ts 相同格式）。 */
export function parseProvenanceHashes(provenanceText) {
  const map = {}
  for (const line of provenanceText.split('\n')) {
    const m = /^\|\s*`([^`]+)`\s*\|\s*(\d+)\s*\|\s*`([0-9a-f]{64})`\s*\|/.exec(line.trim())
    if (m) map[m[1]] = { bytes: Number(m[2]), sha256: m[3] }
  }
  return map
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 执行完整渠道包门禁。
 * @param {{ root: string, builtText: string, sourceFiles: { file: string, text: string }[] }} options
 */
export function evaluatePackGate({ root, builtText, sourceFiles }) {
  const failures = []
  const warnings = []

  const packDir = path.join(root, 'vendor', 'channel-pack')
  const shippedPath = path.join(packDir, 'pack.js')
  const shippedText = existsSync(shippedPath) ? readFileSync(shippedPath, 'utf8') : ''
  if (!shippedText) failures.push({ kind: 'shipped-pack-missing', path: 'vendor/channel-pack/pack.js' })

  // 1. Banner 存在（上游脚本约定，表明 esbuild banner 未被弄丢）
  const bannerOk = builtText.slice(0, 400).includes('Generated by scripts/build-channel-pack.mjs')
  if (!bannerOk) failures.push({ kind: 'missing-banner' })

  // 2. 基线持久标记下限
  const shortfalls = markerShortfalls(builtText, PACK_MARKERS)
  for (const s of shortfalls) failures.push({ kind: 'baseline-marker-shortfall', ...s })
  const stale = staleMarkers(shippedText, PACK_MARKERS)
  if (stale.length > 0) warnings.push({ kind: 'stale-pack-markers-in-shipped', markers: stale })

  // 3. 本仓迁移标记门禁（`// [xdpool-migrated: ...]` ↔ MIGRATED_MARKERS ↔ 构建产物断言）
  const migratedFailures = checkMigratedGate(sourceFiles, builtText, MIGRATED_MARKERS)
  for (const f of migratedFailures) failures.push(f)

  // 4. Provider 路由静态存在性（运行时 13/14 provider 行为一致性在 Step 2 用封网沙箱另做实测）
  const missingProviderIds = []
  for (const id of [...EXPECTED_PROVIDERS, ...OPTIONAL_PROVIDERS]) {
    const re = new RegExp(`["']${escapeRegExp(id)}["']`)
    if (!re.test(builtText)) missingProviderIds.push(id)
  }
  if (missingProviderIds.length > 0) failures.push({ kind: 'missing-provider-ids', ids: missingProviderIds })
  const hasRegisterCall = builtText.includes('.registerAdapter(')
  if (!hasRegisterCall) failures.push({ kind: 'missing-registerAdapter-call' })

  // 5. Shipped `PROVENANCE.md` 四个受管文件哈希校验（确保 shipped `pack.js`/wasm/NOTICE/LICENSE 没被改动）
  const provenancePath = path.join(packDir, 'PROVENANCE.md')
  const provenanceResults = []
  if (!existsSync(provenancePath)) {
    failures.push({ kind: 'provenance-missing' })
  } else {
    const recorded = parseProvenanceHashes(readFileSync(provenancePath, 'utf8'))
    for (const name of ['pack.js', 'qoder-auth-wasm.wasm', 'NOTICE.md', 'LICENSE']) {
      const filePath = path.join(packDir, name)
      const actual = existsSync(filePath) ? sha256Hex(readFileSync(filePath)) : null
      const expected = recorded[name]?.sha256 ?? null
      const ok = actual !== null && actual === expected
      provenanceResults.push({ name, ok, expected, actual })
      if (!ok) failures.push({ kind: 'provenance-hash-mismatch', name, expected, actual })
    }
  }

  // 6. `package.json` `files` 发布范围检查（pack.js 与 wasm 仍发包，`src/` 被排除）
  const pkgPath = path.join(root, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  const files = Array.isArray(pkg.files) ? pkg.files : []
  const publishChecks = {
    includesVendor: files.includes('vendor') || files.includes('vendor/channel-pack/pack.js'),
    excludesPackSrc: files.includes('!vendor/channel-pack/src') || files.includes('!vendor/channel-pack/src/'),
    excludesPackTsconfig: files.includes('!vendor/channel-pack/tsconfig.json'),
    doesNotExcludePackJs: !files.includes('!vendor/channel-pack/pack.js') && !files.includes('!vendor/**'),
    doesNotExcludeWasm: !files.includes('!vendor/channel-pack/qoder-auth-wasm.wasm'),
  }
  for (const [key, ok] of Object.entries(publishChecks)) {
    if (!ok) failures.push({ kind: 'package-files-check-failed', check: key })
  }

  return {
    ok: failures.length === 0,
    failures,
    warnings,
    checks: {
      bannerOk,
      baselineMarkerShortfalls: shortfalls,
      migratedMarkerCount: MIGRATED_MARKERS.length,
      migratedMarkers: describeMigratedMarkers(sourceFiles, builtText),
      sourceMigratedTagCount: sourceFiles.reduce((acc, f) => acc + countOccurrences(f.text, '[xdpool-migrated:'), 0),
      expectedMainProviders: EXPECTED_PROVIDERS,
      missingProviderIds,
      hasRegisterCall,
      provenance: provenanceResults,
      publishChecks,
      shippedXdpoolLocalMarkerCount: countOccurrences(shippedText, '[xdpool-local]'),
    },
  }
}
