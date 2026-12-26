/**
 * Patch channel-pack: classify Qoder transport failures instead of folding them all into
 * one `provider_error`, and stop turning one upstream queue hint into six re-sends.
 *
 * WHY THIS EXISTS
 *
 * The vendored `QoderAdapter` only knew two outcomes for a non-OK answer: "quota, so
 * switch account" (business codes 110 / 112 / pricingUrl) and "everything else, throw".
 * "Everything else" included the three shapes that dominate real traffic:
 *
 *   | shape                                 | what it actually means            |
 *   | ------------------------------------- | --------------------------------- |
 *   | HTTP 429 (+ optional `Retry-After`)   | upstream rate limit, per account  |
 *   | HTTP 5xx, often `<html>504 Gateway …` | upstream / gateway blip           |
 *   | HTTP 401/403 that is not 110/112      | this account cannot use the model |
 *
 * None of them rotated, so a pooled second account was never tried, and 429's
 * `Retry-After` was dropped on the floor. `dsh-providers-hub` (the upstream this pack
 * descends from) carries the semantic table this patch restores:
 *
 *   | class    | trigger                                  | rotate | cooldown                       |
 *   | -------- | ---------------------------------------- | ------ | ------------------------------ |
 *   | quota    | QUOTA_EXCEEDED / 110 / 112 / pricingUrl   | yes    | to next UTC+8 midnight         |
 *   | rate     | RATE_LIMIT / 429                          | yes    | 1h; a longer Retry-After raises|
 *   | auth     | AUTH / 401 / 403                          | yes    | NEVER                          |
 *   | upstream | SERVER + gateway / timeout wording        | yes    | NEVER                          |
 *   | other    | 400 parameter errors, risk-control pages  | no     | no                             |
 *
 * `auth` / `upstream` deliberately never write a cooldown: cooling an account for a
 * server blip is how one bad request hides a healthy account for a day.
 *
 * SECOND DEFECT: the queue → busy-retry storm.
 *
 * `10605` carries `retryAfterSeconds` of 30 or 60 (measured upstream), and the pack capped
 * every single wait at 10s. One 60s hint became six re-sends, each of which can queue
 * again from the back — the "无限排队" reports. The cap now matches the largest hint the
 * upstream actually sends, the total budget drops from 30 minutes to 5 minutes (five to
 * ten full hint cycles), and `DSH_QODER_QUEUE_TIMEOUT_MS` still wins.
 *
 * THIRD DEFECT: no header-stage timeout.
 *
 * `sendEncrypted` passed `options.signal` straight through, so an upstream that answers
 * nothing at all hung the turn until the host gave up. When Qoder routes a request into
 * its wait queue (dsh-providers-hub issue #191: a foreign harness identity in the system
 * prompt is enough) the socket stays open with zero bytes forever. The fetch now has its
 * own header budget — same knob as the first-token budget, so tests and users can shorten
 * it — and reports `TIMEOUT` instead of a bare `AbortError` or a silent hang. The timer is
 * cleared as soon as headers arrive, because undici binds the request signal to the
 * response body too.
 *
 * An explicit `TIMEOUT` does NOT rotate: that shape is the queue signature, and burning
 * the pool on it would only disguise "upstream is queueing us" as "the accounts are bad".
 *
 * NOT FIXED HERE (no evidence to act on, recorded in the audit instead):
 *   - `RESOURCE_LIMIT` is not a code this pack — nor dsh-providers-hub — ever observes.
 *   - `session_id` is a fresh UUID per request in the official client too.
 *
 * EDITING MODEL
 *
 * Line-based on purpose. `vendor/channel-pack/**` is marked `-text` in .gitattributes and
 * the bundle ships mixed line endings (mostly CRLF, a few LF). Normalising the whole file
 * would show up as a 3k-line diff and bury the real change, so each edit splices whole
 * lines and leaves every untouched line — including its terminator — exactly as it was.
 *
 * Idempotent: re-running finds the marker and stops. `--check` only reports.
 */
import { readFileSync, writeFileSync } from 'node:fs'

const PATH = 'vendor/channel-pack/pack.js'
const MARKER = '// [xdpool-local] qoder-failure-classes'

const check = process.argv.includes('--check')
const raw = readFileSync(PATH, 'utf8')

if (raw.includes(MARKER)) {
  console.log(check ? 'qoder transport error classes present' : 'already patched — nothing to do')
  process.exit(0)
}

if (check) {
  console.log('qoder transport error classes missing')
  process.exit(1)
}

/** Dominant terminator for freshly inserted lines (kept off every existing line). */
const CRLF = raw.includes('\r\n')
const suffix = CRLF ? '\r' : ''
// Keep each line's own terminator: splitting on `\n` leaves the `\r` attached, so
// untouched lines are written back byte-identical and the diff stays minimal.
const lines = raw.split('\n')

const bare = (line) => (line.endsWith('\r') ? line.slice(0, -1) : line)

/** The Qoder adapter's own region — ZCode's twin methods further down must not be touched. */
const ADAPTER_START = 'var QoderAdapter = class extends LlmAdapter4 {'
const ADAPTER_END = 'function promotionActiveNow2(promotion, now) {'

function indexOfLine(target, from = 0, to = lines.length) {
  const hits = []
  for (let index = from; index < to; index += 1) {
    if (bare(lines[index]) === target) hits.push(index)
  }
  return hits
}

function adapterBounds() {
  const starts = indexOfLine(ADAPTER_START)
  if (starts.length !== 1) throw new Error(`QoderAdapter class start: expected 1, found ${starts.length}`)
  const ends = indexOfLine(ADAPTER_END, starts[0] + 1)
  if (ends.length !== 1) throw new Error(`QoderAdapter class end: expected 1, found ${ends.length}`)
  return { from: starts[0], to: ends[0] }
}

/**
 * Find a block of exact lines (indentation included) and return its index.
 * `inside` restricts the search to the Qoder adapter, where look-alike code exists.
 */
function locate(block, label, inside = false) {
  const { from, to } = inside ? adapterBounds() : { from: 0, to: lines.length }
  const hits = []
  for (let index = from; index + block.length <= to; index += 1) {
    let matched = true
    for (let offset = 0; offset < block.length; offset += 1) {
      if (bare(lines[index + offset]) !== block[offset]) {
        matched = false
        break
      }
    }
    if (matched) hits.push(index)
  }
  if (hits.length !== 1) {
    throw new Error(`${label}: expected exactly 1 anchor, found ${hits.length} — re-derive the patch`)
  }
  return hits[0]
}

function splice(block, replacement, label, inside = false) {
  const at = locate(block, label, inside)
  lines.splice(at, block.length, ...replacement.map(line => line + suffix))
}

/* ------------------------------------------------------------------ 1. queue backoff */

splice(
  ['var QUEUE_MAX_DELAY_MS = 1e4;'],
  [
    '// [xdpool-local] qoder-queue-backoff：上游 `10605` 的 `retryAfterSeconds` 实测是',
    '// 30 / 60。旧上限 10s 会把一次「等 60s」切成 6 轮重发，每轮都可能重新排到队尾 ——',
    '// 这就是「无限排队」的形态。单次等待上限抬到 5 分钟（仍受总预算约束）。',
    'var QUEUE_MAX_DELAY_MS = 3e5;',
  ],
  'queue single-wait cap',
)

splice(
  [
    'function resolveQueueTimeoutMs() {',
    '  const raw = process.env.DSH_QODER_QUEUE_TIMEOUT_MS;',
    '  if (raw === void 0 || raw.length === 0) return 30 * 6e4;',
    '  const parsed = Number.parseInt(raw, 10);',
    '  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 30 * 6e4;',
    '}',
  ],
  [
    'function resolveQueueTimeoutMs() {',
    '  const raw = process.env.DSH_QODER_QUEUE_TIMEOUT_MS;',
    '  // [xdpool-local] qoder-queue-backoff：300s ≈ 5~10 个完整的上游建议周期。',
    '  // 30 分钟会把「一直在排队」变成用户眼里的死等；`0` 仍是合法配置（不等，立即超时）。',
    '  if (raw === void 0 || raw.length === 0) return 3e5;',
    '  const parsed = Number.parseInt(raw, 10);',
    '  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 3e5;',
    '}',
  ],
  'queue default budget',
)

/* --------------------------------------------------------- 2. failure classification */

splice(
  ['var parseQoderQueueError = parseQueueError;'],
  [
    MARKER + ' — see tools/patch-pack-qoder-transport-errors.mjs',
    '//',
    '// 加密通道的 HTTP 层恒为 200，真实结果在 SSE 信封里（已由 qoder-envelope 处理）；但',
    '// 401/403/429/5xx 是**明文**响应，旧实现把它们一律折成 provider_error：不换号、不认',
    '// `Retry-After`、池里第二个健康账号永远拿不到机会。这里补回 dsh-providers-hub 的',
    '// 「类别 → 动作」表，并给出冷却时长。',
    'var QODER_RATE_LIMIT_COOLDOWN_MS = 36e5;',
    'var QODER_MAX_RATE_COOLDOWN_MS = 6 * 36e5;',
    'var QODER_UPSTREAM_FAILURE_RE = /gateway time-?out|bad gateway|service unavailable|(?:first token|upstream) timeout/i;',
    'function looksLikeUpstreamProviderError(text) {',
    '  return typeof text === "string" && QODER_UPSTREAM_FAILURE_RE.test(text);',
    '}',
    '/**',
    ' * 把一次失败归类：`quota` / `rate` / `auth` / `upstream` / `other`。',
    ' *',
    ' * 码值优先、文案兜底（顺序是语义性的）。`upstream` 只认 `SERVER`：否则 400 参数错的',
    ' * 文案里出现 "upstream" 也会被当成可换号，白烧整池。',
    ' */',
    'function classifyQoderFailure(code, text) {',
    '  if (code === "QUOTA_EXCEEDED" || code === "QUOTA") return "quota";',
    '  if (code === "RATE_LIMIT") return "rate";',
    '  if (code === "AUTH") return "auth";',
    '  if (isBillingBusinessCode(code) || isNoSubscriptionBusinessCode(code) || looksLikeBillingError(text)) return "quota";',
    '  if (code === "SERVER" && looksLikeUpstreamProviderError(text)) return "upstream";',
    '  return "other";',
    '}',
    '/** `other` 换号只会白烧账号：400 参数错、风控页、空响应都不是账号问题。 */',
    'function shouldRotateQoderFailure(cls) {',
    '  return cls !== "other";',
    '}',
    '/** 只有额度与限流写冷却；auth / upstream / transport 绝不写。 */',
    'function recordsQoderRateLimit(cls) {',
    '  return cls === "quota" || cls === "rate";',
    '}',
    '/**',
    ' * 该写到的冷却时间点。',
    ' *',
    ' * 额度按**自然日**结算（UTC+8 当日 24:00）；限流是秒级/分钟级背压，按自然日写会把',
    ' * 一次瞬时限流封到明天。`Retry-After` 只会把限流冷却**抬高**（上限 6h），不会被忽略。',
    ' */',
    'function qoderCooldownUntilMs(cls, retryAfterMs) {',
    '  if (cls === "quota") return nextUtc8DayStartMs();',
    '  const hinted = typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : 0;',
    '  return Date.now() + Math.min(Math.max(QODER_RATE_LIMIT_COOLDOWN_MS, hinted), QODER_MAX_RATE_COOLDOWN_MS);',
    '}',
    '/** `Retry-After` 既可能是秒数也可能是 HTTP 日期；解析不出就是 undefined。 */',
    'function parseQoderRetryAfterMs(headers) {',
    '  let raw;',
    '  try {',
    '    raw = typeof headers?.get === "function" ? headers.get("retry-after") : void 0;',
    '  } catch {',
    '    return void 0;',
    '  }',
    '  if (typeof raw !== "string" || raw.trim().length === 0) return void 0;',
    '  const seconds = Number(raw.trim());',
    '  if (Number.isFinite(seconds) && seconds >= 0) return Math.trunc(seconds * 1e3);',
    '  const at = Date.parse(raw);',
    '  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : void 0;',
    '}',
    '/**',
    ' * 错误文案脱敏。',
    ' *',
    ' * 上游的错误正文可能原样回显请求头或凭据片段（实测有网关把 `authorization` 抄进 body）。',
    ' * 这些字符串会进 DSH 的会话与日志，故只在本适配器产出的文案上做一次替换 —— 不改变',
    ' * 判据（分类读的是原文），只改变**给用户看的那一句**。',
    ' */',
    'function redactQoderSecret(text) {',
    '  if (typeof text !== "string" || text.length === 0) return "";',
    '  return text',
    '    // `Bearer <x>` 先处理：授权头是最常见的一种，且它没有 `key: value` 形状。',
    '    .replace(/\\b(bearer|basic)\\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***")',
    '    // `token: x` / `token=x` / `authorization: Bearer x`（scheme 可选）。',
    '    .replace(/(access_token|security_oauth_token|refresh_token|token|authorization|cookie)(["\']?\\s*[:=]\\s*["\']?)(?:[A-Za-z]+\\s+)?[^\\s"\'&,}]+/gi, "$1$2***")',
    '    .replace(/([?&](?:token|access_token)=)[^&\\s"\']+/gi, "$1***");',
    '}',
    'var parseQoderQueueError = parseQueueError;',
  ],
  'classifier block',
)

/* ------------------------------------------------- 3. cooldown-aware account switch */

splice(
  [
    '  async switchAccountOnQuota(options, tried, activeAccountId) {',
    '    const pool = this.options.accountPool;',
    '    if (pool === void 0) return void 0;',
    '    if (activeAccountId !== void 0 && activeAccountId.length > 0) {',
    '      await pool.updateModelRateLimit(activeAccountId, options.model, nextUtc8DayStartMs());',
    '      tried.add(activeAccountId);',
    '    }',
  ],
  [
    '  async switchAccountOnQuota(options, tried, activeAccountId, cls = "quota", retryAfterMs = void 0) {',
    '    const pool = this.options.accountPool;',
    '    if (pool === void 0) return void 0;',
    '    if (activeAccountId !== void 0 && activeAccountId.length > 0) {',
    '      // [xdpool-local] qoder-failure-classes：只有额度 / 限流写冷却。记账失败也不能',
    '      // 中断换号（磁盘满或权限问题会让「一次写盘失败」退化成零换号），故 try/catch',
    '      // 隔离；而 `tried` 必须无条件记 —— 池的限流过滤器不会排除未记账账号，否则会把',
    '      // 刚失败的同号取回来，换号形同虚设。',
    '      if (recordsQoderRateLimit(cls)) {',
    '        try {',
    '          await pool.updateModelRateLimit(activeAccountId, options.model, qoderCooldownUntilMs(cls, retryAfterMs));',
    '        } catch (error) {',
    '          console.warn(`qoder: 写入模型限流标记失败（账号 ${activeAccountId} / 模型 ${options.model}）：${String(error)}`);',
    '        }',
    '      }',
    '      tried.add(activeAccountId);',
    '    }',
  ],
  'switchAccountOnQuota head',
  true,
)

/* -------------------------------------------- 4. HTTP 401/403: refresh once, then rotate */

splice(
  [
    '          noteQoderFailure(errorDetail4(errorText) || `HTTP_${response.status}`);',
  ],
  [
    '          noteQoderFailure(redactQoderSecret(errorDetail4(errorText)) || `HTTP_${response.status}`);',
  ],
  'quota note redaction',
  true,
)

splice(
  [
    '          const switched = await this.switchAccountOnQuota(options, triedAccounts, activeAccountId);',
  ],
  [
    '          const switched = await this.switchAccountOnQuota(options, triedAccounts, activeAccountId, "quota", parseQoderRetryAfterMs(response.headers));',
  ],
  '401/403 quota switch call',
  true,
)

splice(
  [
    '        }',
    '        throw new LlmError7(`qoder: ${errorDetail4(errorText)}`, httpErrorCode4(response.status), { status: response.status });',
  ],
  [
    '        }',
    '        // [xdpool-local] qoder-failure-classes：续期只做一次；仍失败说明这个账号用不了',
    '        // 该模型（token 作废 / 被限制 / 无权限）⇒ 换下一个账号，但**绝不**写冷却 ——',
    '        // 冷却会把一个只是 token 坏了的账号藏到第二天。',
    '        noteQoderFailure(redactQoderSecret(errorDetail4(errorText)) || `HTTP_${response.status}`);',
    '        const authSwitch = await this.switchAccountOnQuota(options, triedAccounts, activeAccountId, "auth");',
    '        if (authSwitch !== void 0) {',
    '          credential = authSwitch.credential;',
    '          activeAccountId = authSwitch.accountId;',
    '          authRefreshed = false;',
    '          continue;',
    '        }',
    '        throw new LlmError7(`qoder: ${redactQoderSecret(errorDetail4(errorText))}`, "AUTH", { status: response.status });',
  ],
  '401/403 non-quota tail',
  true,
)

/* ------------------------------------- 5. other non-OK (429 / 5xx / other 4xx) rotate */

splice(
  [
    '        const errorText = await response.text().catch(() => "");',
    '        throw new LlmError7(`qoder: ${errorDetail4(errorText)}`, httpErrorCode4(response.status), { status: response.status });',
  ],
  [
    '        const errorText = await response.text().catch(() => "");',
    '        // [xdpool-local] qoder-failure-classes：429 / 5xx 是**账号或上游的瞬时状态**，',
    '        // 旧实现一律直接抛 ⇒ 池里第二个账号从未被尝试，`Retry-After` 也被丢掉。',
    '        const statusClass = classifyQoderFailure(httpErrorCode4(response.status), errorText);',
    '        const retryAfterMs = parseQoderRetryAfterMs(response.headers);',
    '        noteQoderFailure(redactQoderSecret(errorDetail4(errorText)) || `HTTP_${response.status}`);',
    '        if (shouldRotateQoderFailure(statusClass)) {',
    '          const switched = await this.switchAccountOnQuota(options, triedAccounts, activeAccountId, statusClass, retryAfterMs);',
    '          if (switched !== void 0) {',
    '            credential = switched.credential;',
    '            activeAccountId = switched.accountId;',
    '            authRefreshed = false;',
    '            continue;',
    '          }',
    '        }',
    '        const retryHint = retryAfterMs === void 0 ? "" : `（上游 Retry-After: ${Math.ceil(retryAfterMs / 1e3)}s）`;',
    '        throw new LlmError7(',
    '          `qoder: ${redactQoderSecret(errorDetail4(errorText))}${retryHint}${qoderRotateFailureSuffix(accountFailures)}`,',
    '          statusClass === "quota" ? "QUOTA_EXCEEDED" : httpErrorCode4(response.status),',
    '          { status: response.status, ...retryAfterMs === void 0 ? {} : { retryAfterMs } }',
    '        );',
  ],
  'non-OK classification',
  true,
)

/* ----------------------------------------------- 6. SSE-layer quota switch keeps class */

splice(
  [
    '            const switched = await this.switchAccountOnQuota(options, triedAccounts, activeAccountId);',
  ],
  [
    '            const switched = await this.switchAccountOnQuota(options, triedAccounts, activeAccountId, "quota");',
  ],
  'SSE quota switch call',
  true,
)

/* -------------------------------------------------- 7. transport rotation on send */

splice(
  [
    '      response = await this.sendEncrypted(await buildRequest(credential), options);',
  ],
  [
    '      // [xdpool-local] qoder-failure-classes：建连失败（`fetch failed` / ECONNRESET /',
    '      // socket hang up）通常是出口问题，换一个账号往往就过；但**不写冷却** —— 把一个',
    '      // 可能完全健康的账号封到次日 24 点，正是「换了号还是超时、第二天才好」的来源。',
    '      //',
    '      // ⚠️ `TIMEOUT`（等待响应头超时）**不换号**：那是上游把请求挂进队列的特征形态',
    '      // （dsh-providers-hub issue #191），换号既救不回来又会烧掉整池，只会把「排队」',
    '      // 伪装成「账号坏了」。',
    '      try {',
    '        response = await this.sendEncrypted(await buildRequest(credential), options);',
    '      } catch (transportError) {',
    '        if (transportError instanceof LlmError7 && transportError.code === "TRANSPORT") {',
    '          noteQoderFailure(transportError.message);',
    '          const switched = await this.switchAccountOnQuota(options, triedAccounts, activeAccountId, "transport");',
    '          if (switched !== void 0) {',
    '            credential = switched.credential;',
    '            activeAccountId = switched.accountId;',
    '            authRefreshed = false;',
    '            continue;',
    '          }',
    '        }',
    '        throw transportError;',
    '      }',
  ],
  'transport rotation',
  true,
)

/* ------------------------------------------------------- 8. header-stage timeout */

splice(
  [
    '  async sendEncrypted(request2, options) {',
    '    const headers = new Headers(request2.headers);',
    '    headers.set("Accept", "text/event-stream");',
    '    try {',
    '      return await this.fetchImpl(request2.url, {',
    '        method: "POST",',
    '        headers,',
    '        body: request2.body,',
    '        signal: options.signal',
    '      });',
    '    } catch (error) {',
    '      if (options.signal?.aborted) throw error;',
  ],
  [
    '  async sendEncrypted(request2, options) {',
    '    const headers = new Headers(request2.headers);',
    '    headers.set("Accept", "text/event-stream");',
    '    // [xdpool-local] qoder-header-timeout：等**响应头**也要有预算。',
    '    //',
    '    // 上游把请求挂进等待队列时连接一直开着但零字节返回；没有这一步，整个回合会挂到',
    '    // 宿主自己超时，用户只看到「深度求索中…」。用独立 controller 而**不**用',
    '    // `AbortSignal.timeout()`：undici 把请求 signal 也绑到了响应体上，长期挂着会在长',
    '    // 回复中途把流掐断。拿到响应头后 `finally` 立刻 clearTimeout，该 controller 再也',
    '    // 不会 abort ⇒ 不影响读流。',
    '    const headerBudgetMs = resolveFirstTokenTimeoutMs4();',
    '    const headerController = new AbortController();',
    '    const headerTimer = setTimeout(() => {',
    '      headerController.abort();',
    '    }, headerBudgetMs);',
    '    headerTimer.unref?.();',
    '    const headerSignal = options.signal === void 0 ? headerController.signal : AbortSignal.any([options.signal, headerController.signal]);',
    '    try {',
    '      return await this.fetchImpl(request2.url, {',
    '        method: "POST",',
    '        headers,',
    '        body: request2.body,',
    '        signal: headerSignal',
    '      });',
    '    } catch (error) {',
    '      if (headerController.signal.aborted && options.signal?.aborted !== true) {',
    '        throw new LlmError7(',
    '          `qoder: 等待响应头超时（${Math.round(headerBudgetMs / 1e3)}s 内未收到任何响应头）—— 上游可能把请求挂进了排队队列`',
    '          + `（可用 DSH_QODER_SSE_FIRST_TOKEN_TIMEOUT_MS 调整）`,',
    '          "TIMEOUT",',
    '          { cause: error }',
    '        );',
    '      }',
    '      if (options.signal?.aborted) throw error;',
  ],
  'sendEncrypted header timeout',
  true,
)

splice(
  [
    '      throw error;',
    '    }',
    '  }',
    '};',
  ],
  [
    '      throw error;',
    '    } finally {',
    '      // 必须走 `finally`：所有 return / throw 路径都要停掉头阶段计时器，否则预算到点时',
    '      // `headerController.abort()` 会把正在读取的响应体掐断（流到一半报 aborted）。',
    '      clearTimeout(headerTimer);',
    '    }',
    '  }',
    '};',
  ],
  'sendEncrypted finally',
  true,
)

/* ----------------------------------------------------------------------- 9. write back */

writeFileSync(PATH, lines.join('\n'), 'utf8')
console.log(`patched ${PATH}: Qoder failure classes, queue backoff, header timeout`)
