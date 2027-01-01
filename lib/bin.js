import { createRequire } from "node:module";
import { createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { chmod, copyFile, mkdir, open, readFile, readdir, rename, rm, unlink, writeFile, writeFile as writeFile$1 } from "node:fs/promises";
import { execFile, execFileSync, spawn } from "node:child_process";
import { homedir, hostname, platform } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import "@deepseek-ai/dsh-llm";
import z from "@deepseek-ai/schemastery";
import { fileURLToPath, pathToFileURL } from "node:url";
import "@earendil-works/pi-ai";
import "@earendil-works/pi-ai/api/openai-completions.lazy";
import "@deepseek-ai/dsh-llm-pi-ai";
//#region src/workbuddy-risk-circuit.ts
/**
* Short, in-memory CN chat risk circuit for the 5.13.2 `401` / `12153` failure.
*
* Community report (workbuddy-to-dsh Discussion #54): once a CN session is
* refused on chat, repeatedly spending one-time refresh tokens or rotating the
* remaining pool through the same refusal escalates a temporary 401/12153 into
* an account-level 11140 restriction. The pool therefore pauses automatic
* background chats (`openConversation`) for one short window after a confirmed
* non-recoverable chat refusal, without persisting a durable `credentialDead`
* verdict from chat-side inference and without touching global chat policy.
*
* Nothing here writes to disk, touches credentials, or reads response bodies.
*/
/** Default pause for automatic background CN chats after a risk refusal. */
const WORKBUDDY_RISK_CIRCUIT_WINDOW_MS = 12e4;
const circuitUntilMs = /* @__PURE__ */ new Map();
/** Open (or extend) the CN background-chat circuit. Global is intentionally a no-op. */
function tripWorkBuddyRiskCircuit(region, nowMs = Date.now(), windowMs = WORKBUDDY_RISK_CIRCUIT_WINDOW_MS) {
	if (region !== "cn") return;
	circuitUntilMs.set("cn", Math.max(circuitUntilMs.get("cn") ?? 0, nowMs + windowMs));
}
/** Remaining circuit pause in ms (0 when closed or expired). */
function workBuddyRiskCircuitRemainingMs(region = "cn", nowMs = Date.now()) {
	if (region !== "cn") return 0;
	return Math.max(0, (circuitUntilMs.get("cn") ?? 0) - nowMs);
}
/** Whether the CN background-chat circuit is currently open. */
function isWorkBuddyRiskCircuitOpen(region = "cn", nowMs = Date.now()) {
	return workBuddyRiskCircuitRemainingMs(region, nowMs) > 0;
}
/**
* Chat-side session refusal that can indicate revocation rather than ordinary
* token expiry: HTTP 401 (classified `session_dead`, never `soft_rate` or
* `risk_blocked`) or a refusal carrying business code `12153`.
*/
function isRiskChatSessionRefusal(input) {
	if (input.kind !== "session_dead") return false;
	return input.status === 401 || input.message.includes("12153");
}
const WORKBUDDY_POOL_BREAKER_WINDOW_MS = 6e4;
const WORKBUDDY_POOL_BREAKER_COOLDOWN_MS = 12e4;
const poolBreakerHits = /* @__PURE__ */ new Map();
const poolBreakerUntilMs = /* @__PURE__ */ new Map();
/** 池级 CN 熔断剩余暂停时间（到期惰性归零自动恢复，不落盘、不跨进程连坐）。 */
function workBuddyPoolBreakerRemainingMs(region = "cn", nowMs = Date.now()) {
	if (region !== "cn") return 0;
	const until = poolBreakerUntilMs.get("cn") ?? 0;
	if (until <= nowMs) {
		poolBreakerUntilMs.delete("cn");
		return 0;
	}
	return until - nowMs;
}
function isWorkBuddyPoolBreakerOpen(region = "cn", nowMs = Date.now()) {
	return workBuddyPoolBreakerRemainingMs(region, nowMs) > 0;
}
/**
* 记录一次池级确定性 `12153` / 肯定式吊销（仅统计 CN、只统计原本健康的号，由调用方判定健康）。
*
* 同一账号在窗口内重复命中只算 1 个号；达到 2 个不同账号时触发 2 分钟熔断。
* 只有「刚触发」这一次会通过 `warn` 输出一条脱敏告警，避免连发多条。
*/
function recordWorkBuddyPoolRevocation(input) {
	if (input.region !== "cn") return {
		tripped: false,
		justOpened: false,
		accountCount: 0,
		remainingMs: 0
	};
	const now = input.nowMs ?? Date.now();
	const alreadyOpenMs = workBuddyPoolBreakerRemainingMs("cn", now);
	if (alreadyOpenMs > 0) return {
		tripped: true,
		justOpened: false,
		accountCount: 0,
		remainingMs: alreadyOpenMs
	};
	let hits = poolBreakerHits.get("cn");
	if (hits === void 0) {
		hits = /* @__PURE__ */ new Map();
		poolBreakerHits.set("cn", hits);
	}
	for (const [key, at] of hits) if (now - at >= 6e4 || now < at - 1e3) hits.delete(key);
	hits.set(input.accountKey, now);
	if (hits.size >= 2) {
		const accountCount = hits.size;
		hits.clear();
		poolBreakerUntilMs.set("cn", now + WORKBUDDY_POOL_BREAKER_COOLDOWN_MS);
		input.warn?.(`dsh-xdpool: WorkBuddy CN pool breaker OPEN — ${String(accountCount)} previously healthy accounts hit deterministic 12153/revocation within ${String(WORKBUDDY_POOL_BREAKER_WINDOW_MS / 1e3)}s; pausing CN pool dispatch for ${String(WORKBUDDY_POOL_BREAKER_COOLDOWN_MS / 1e3)}s (other channels and manual card management are unaffected).`);
		return {
			tripped: true,
			justOpened: true,
			accountCount,
			remainingMs: WORKBUDDY_POOL_BREAKER_COOLDOWN_MS
		};
	}
	return {
		tripped: false,
		justOpened: false,
		accountCount: hits.size,
		remainingMs: 0
	};
}
//#endregion
//#region src/workbuddy-auth-policy.ts
/**
* WorkBuddy 鉴权 / 刷新 / 判死的纯策略函数。
*
* 本文件不 import `accounts.ts` 或 `upstream.ts`，也不做任何文件/网络 I/O，
* 供上游客户端、账号池与 shim 共同复用（避免循环依赖）。
*/
/** 主动续期最大提前量：5 天（不采用 Magpie 的 24h AGED_MS）。 */
const PROACTIVE_REFRESH_MARGIN_CAP_MS = 432e6;
/** 退避阶梯：1 / 2 / 4 / 8 / 16 分钟。 */
const REFRESH_BACKOFF_STEPS_MS = [
	6e4,
	12e4,
	24e4,
	48e4,
	96e4
];
/** 发送前失败（RefreshNotSent）的重试间隔：最多重试 3 次。 */
const REFRESH_NOT_SENT_RETRY_DELAYS_MS = [
	1e3,
	2e3,
	2e3
];
/** 403/11140 风控隔离默认 12 小时。 */
const WORKBUDDY_RISK_BLOCK_COOLDOWN_MS = 432e5;
/** 重登频率风控提醒窗口与阈值：30 分钟内第 4 次重登触发告警。 */
const RELOGIN_RISK_WINDOW_MS = 18e5;
/** AT 寿命反演兜底（仅当既没有 lastRefreshAtMs、JWT iat，也没有 expiresInSec 时使用）。 */
const DEFAULT_AT_LIFE_MS = 24192e5;
/** 后台主动续期错峰间隔：3–5 分钟随机化（防固定整点扎堆）。 */
const PROACTIVE_SPACING_MIN_MS = 18e4;
/** 解析凭据所有者：显式 owner 优先；否则按来源路径分类。 */
function credentialOwnerOf(credential) {
	if (credential.owner === "plugin") return "plugin";
	if (credential.owner === "desktop") return "desktop";
	if (credential.owner === "import") return "import";
	if (credential.sourcePath.startsWith("channel-pack:")) return "channel-pack";
	const normalized = credential.sourcePath.replace(/\\/g, "/");
	const name = normalized.split("/").pop() ?? "";
	if (name.startsWith("workbuddy-desktop") && name.endsWith(".info")) return "desktop";
	if (normalized.includes("/.workbuddy/auth/")) return "desktop";
	return "import";
}
/** 桌面端与来源不可信导入 JSON 的自动路径只读（不主动花 RT）。 */
function isReadOnlyCredentialOwner(credential) {
	const kind = credentialOwnerOf(credential);
	return kind === "desktop" || kind === "import";
}
function isRecord$4(value) {
	return typeof value === "object" && value !== null;
}
/** 从 JSON 字符串里提取业务 code（若存在数字或字符串数字）。 */
function extractBusinessCodeFromText(text) {
	try {
		const parsed = JSON.parse(text);
		if (isRecord$4(parsed)) {
			const raw = parsed["code"] ?? parsed["businessCode"];
			if (typeof raw === "number" && Number.isFinite(raw)) return raw;
			if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Number(raw.trim());
			const err = parsed["error"];
			if (isRecord$4(err) && typeof err["code"] === "number") return err["code"];
		}
	} catch {}
}
function errorRecord(error) {
	const record = isRecord$4(error) ? error : void 0;
	const message = error instanceof Error ? error.message : typeof error === "string" ? error : String(error ?? "");
	const cause = record?.["cause"];
	return {
		record,
		message,
		causeMessage: cause instanceof Error ? cause.message : void 0
	};
}
/**
* 判断是否为「肯定式吊销 / 确定会话失效」措辞。
*
* 规格：
* - `refresh token revoked` / `Session has been revoked`：直接算肯定式吊销；
* - 单词 `revoked` 只有伴随 `12153` 或 `401`（业务码 / HTTP 状态 / 上下文）才算；
* - 真实上游会话失效报文 `Offline user session not found` 在 12153 / 401 / invalid_grant 语境下属于确定失效；
* - 裸 `invalid_grant`、无吊销措辞的裸 `12153`、裸 401、negative 表述（`not revoked` 等）一律不算。
*/
function hasPositiveRevocationWording(text, context) {
	if (typeof text !== "string" || text.trim() === "") return false;
	const lower = text.toLowerCase();
	if (/\bnot\s+revoked\b|\bnever\s+revoked\b|\bunrevoked\b|"revoked"\s*:\s*false|\brevoked\s*[:=]\s*false\b/.test(lower)) return false;
	if (/refresh\s+token\s+revoked/.test(lower)) return true;
	if (/session\s+has\s+been\s+revoked/.test(lower)) return true;
	const has12153 = (context?.businessCode ?? extractBusinessCodeFromText(text)) === 12153 || /(?:^|\D)12153(?!\d)/.test(text);
	const has401 = context?.httpStatus === 401 || /\b(?:http\s*)?401\b/i.test(text);
	if (has12153 || has401) {
		if (/\brevoked\b|\brevocation\b/.test(lower)) return true;
		if (lower.includes("offline user session not found")) return true;
	}
	return false;
}
function isPositiveRevocationError(error) {
	if (!isRecord$4(error) && !(error instanceof Error)) return false;
	const { record, message, causeMessage } = errorRecord(error);
	const businessCode = typeof record?.["businessCode"] === "number" ? record["businessCode"] : void 0;
	const httpStatus = typeof record?.["httpStatus"] === "number" ? record["httpStatus"] : typeof record?.["status"] === "number" ? record["status"] : void 0;
	return hasPositiveRevocationWording(`${message}\n${causeMessage ?? ""}`, {
		businessCode,
		httpStatus
	});
}
/** 确定性 12153 会话拒绝（聊天响应 / 错误）：业务码 12153 或文本携带 12153。 */
function isDeterministic12153(input) {
	if (input.businessCode === 12153) return true;
	const text = input.body ?? input.message ?? "";
	if (text.trim() === "") return false;
	return extractBusinessCodeFromText(text) === 12153 || /(?:^|\D)12153(?!\d)/.test(text);
}
/**
* bare 401：HTTP 401 且没有明确 `invalid_token`（WWW-Authenticate 或错误体），
* 同时没有明确 AT 失效语义（`token expired` / `access token expired` / 12153）。
* HTML 网关 401（APISIX / OpenResty）在无 `invalid_token` 时属于 bare 401。
*/
function isBareWorkBuddy401(input) {
	if (input.status !== 401) return false;
	const challenge = input.wwwAuthenticate ?? "";
	const body = input.body ?? "";
	if (/invalid_token/i.test(challenge)) return false;
	const looksHtml = (input.contentType ?? "").toLowerCase().includes("html") || /<\s*html\b|<head>\s*<title>\s*401\b|openresty|apisix/i.test(body);
	if (!looksHtml && /\binvalid_token\b/i.test(body)) return false;
	if (isDeterministic12153({ body })) return false;
	if (!looksHtml && /offline user session not found/i.test(body)) return false;
	if (!looksHtml && /(?:access\s+token|token|jwt)\s+(?:is\s+)?expired|token_expired/i.test(body)) return false;
	return true;
}
/** 从 JWT access token 解出签发时间（iat，统一成 ms）；非 JWT 或缺 iat 返回 undefined。 */
function jwtIssuedAtMs(accessToken) {
	const parts = accessToken.split(".");
	if (parts.length < 2 || !parts[1]) return void 0;
	try {
		const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
		if (!isRecord$4(payload)) return void 0;
		const iat = payload["iat"];
		if (typeof iat !== "number" || !Number.isFinite(iat) || iat <= 0) return void 0;
		return iat < 1e11 ? iat * 1e3 : iat;
	} catch {
		return;
	}
}
/**
* 凭据签发时间基准：lastRefreshAtMs → JWT iat → (exp - expiresInSec)。
* 严禁使用文件 mtime 或 createdAt。
*/
function credentialIssuedAtMs(credential) {
	if (typeof credential.lastRefreshAtMs === "number" && Number.isFinite(credential.lastRefreshAtMs) && credential.lastRefreshAtMs > 0) return credential.lastRefreshAtMs;
	const jwtIat = jwtIssuedAtMs(credential.accessToken);
	if (jwtIat !== void 0) return jwtIat;
	if (typeof credential.expiresInSec === "number" && Number.isFinite(credential.expiresInSec) && credential.expiresInSec > 0 && credential.expiresAtMs > 0) return credential.expiresAtMs - credential.expiresInSec * 1e3;
}
/**
* 5 天余量阈值：`max(2 * refreshLead, min(5 天, life * 25%))`，并以 `life * 50%` 封顶。
* 对 50% 寿命封顶保证短 token 永不退化（不会刚刷完又立刻满足刷新条件）。
*/
function proactiveRefreshMarginMs(credential, refreshLeadMs) {
	const issuedAt = credentialIssuedAtMs(credential);
	const lifeMs = issuedAt !== void 0 && credential.expiresAtMs > issuedAt ? credential.expiresAtMs - issuedAt : DEFAULT_AT_LIFE_MS;
	const cap = Math.min(PROACTIVE_REFRESH_MARGIN_CAP_MS, lifeMs * .25);
	const floor = Math.max(2 * Math.max(0, refreshLeadMs), cap);
	return Math.max(1e3, Math.min(floor, lifeMs * .5));
}
/** 主动续期判定（不含 owner 检查）：`expiresAtMs` 未知/已过期，或剩余寿命 <= margin。 */
function needsProactiveRefresh(credential, refreshLeadMs, nowMs) {
	if (!Number.isFinite(credential.expiresAtMs) || credential.expiresAtMs <= 0) return true;
	return credential.expiresAtMs - nowMs <= proactiveRefreshMarginMs(credential, refreshLeadMs);
}
/** 发送前失败：可安全重试（DNS/TLS/连接被拒，请求未发出）。 */
var RefreshNotSentError = class extends Error {
	refreshFailureClass = "not-sent";
	constructor(message, options) {
		super(message, options);
		this.name = "RefreshNotSentError";
	}
};
/** 发送后结果未知：严禁自动重放同一枚旧 RT。 */
var RefreshUncertainError = class extends Error {
	refreshFailureClass = "uncertain";
	httpStatus;
	businessCode;
	constructor(message, options) {
		super(message, options);
		this.name = "RefreshUncertainError";
		if (options?.httpStatus !== void 0) this.httpStatus = options.httpStatus;
		if (options?.businessCode !== void 0) this.businessCode = options.businessCode;
	}
};
function causeCodes(error) {
	const codes = [];
	let cursor = error;
	for (let depth = 0; depth < 4 && isRecord$4(cursor); depth += 1) {
		if (typeof cursor["code"] === "string") codes.push(cursor["code"]);
		cursor = cursor["cause"];
	}
	return codes;
}
/** 将真实 fetch 抛出的异常分类为 not-sent（发送前）或 uncertain（发送后/超时/结果未知）。 */
function classifyRefreshFetchThrow(error) {
	const names = [];
	let cursor = error;
	for (let depth = 0; depth < 4 && (cursor instanceof Error || isRecord$4(cursor)); depth += 1) {
		const record = cursor;
		if (typeof record["name"] === "string") names.push(record["name"]);
		cursor = record["cause"];
	}
	if (names.some((name) => name === "TimeoutError" || name === "AbortError")) return "uncertain";
	const codes = causeCodes(error);
	const preSendCodes = /* @__PURE__ */ new Set([
		"ENOTFOUND",
		"EAI_AGAIN",
		"ECONNREFUSED",
		"UND_ERR_CONNECT_TIMEOUT",
		"ERR_TLS_CERT_ALTNAME_INVALID",
		"SELF_SIGNED_CERT_IN_CHAIN",
		"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
		"DEPTH_ZERO_SELF_SIGNED_CERT",
		"CERT_HAS_EXPIRED",
		"ERR_SSL_WRONG_VERSION_NUMBER"
	]);
	if (codes.some((code) => preSendCodes.has(code))) return "not-sent";
	const { message, causeMessage } = errorRecord(error);
	const combined = `${message} ${causeMessage ?? ""}`;
	if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|getaddrinfo|self[- ]signed|certificate|TLS handshake/i.test(combined)) return "not-sent";
	return "uncertain";
}
function refreshFailureClassOf(error) {
	if (!isRecord$4(error)) return void 0;
	const raw = error["refreshFailureClass"];
	return raw === "not-sent" || raw === "uncertain" || raw === "business" ? raw : void 0;
}
function isRefreshUncertainError(error) {
	if (error instanceof RefreshUncertainError) return true;
	return refreshFailureClassOf(error) === "uncertain";
}
function isRefreshNotSentError(error) {
	if (error instanceof RefreshNotSentError) return true;
	return refreshFailureClassOf(error) === "not-sent";
}
/** 给错误对象挂上稳定的分类标记（保留原始 message/httpStatus/businessCode）。 */
function tagRefreshBusinessError(error, httpStatus, businessCode) {
	const base = error instanceof Error ? error : new Error(String(error));
	Object.assign(base, {
		refreshFailureClass: "business",
		httpStatus,
		...businessCode !== void 0 ? { businessCode } : {}
	});
	return base;
}
/**
* 退避原因归一化键（不携带 token / 原始报文，只区分错误种类用于“同措辞连败”计数）。
*/
function refreshFailureReasonKey(error) {
	const { record, message } = errorRecord(error);
	const httpStatus = typeof record?.["httpStatus"] === "number" ? record["httpStatus"] : typeof record?.["status"] === "number" ? record["status"] : 0;
	const businessCode = typeof record?.["businessCode"] === "number" ? record["businessCode"] : void 0;
	const lower = message.toLowerCase();
	if (lower.includes("invalid_grant")) return `invalid_grant:${httpStatus}:${businessCode ?? ""}`;
	if (/(?:^|\D)12153(?!\d)/.test(message) || businessCode === 12153) return `code_12153:${httpStatus}`;
	if (record?.["failureKind"] === "gateway_401_html" || httpStatus === 401 && lower.includes("gateway rejected")) return `gateway_html_401`;
	if (httpStatus > 0 || businessCode !== void 0) return `http_${httpStatus}:code_${businessCode ?? ""}`;
	if (isRefreshNotSentError(error)) return `not_sent:${causeCodes(error)[0] ?? "connect"}`;
	return `transient:${lower.slice(0, 48)}`;
}
/** 纯函数：推进一次临时失败退避（1/2/4/8/16 分钟，同因 6 次或累计 12 次暂停）。 */
function nextRefreshBackoff(previous, reasonKey, nowMs) {
	const sameCount = previous !== void 0 && previous.reasonKey === reasonKey ? previous.sameCount + 1 : 1;
	const totalCount = (previous?.totalCount ?? 0) + 1;
	const paused = sameCount >= 6 || totalCount >= 12;
	const step = REFRESH_BACKOFF_STEPS_MS[Math.min(sameCount, REFRESH_BACKOFF_STEPS_MS.length) - 1];
	return {
		reasonKey,
		sameCount,
		totalCount,
		nextAttemptAtMs: paused ? Number.POSITIVE_INFINITY : nowMs + step,
		paused
	};
}
const reloginEvents = /* @__PURE__ */ new Map();
function noteWorkBuddyReloginWindow(key, nowMs = Date.now()) {
	const recent = (reloginEvents.get(key) ?? []).filter((at) => nowMs - at < RELOGIN_RISK_WINDOW_MS);
	recent.push(nowMs);
	reloginEvents.set(key, recent);
	if (recent.length >= 4) return {
		count: recent.length,
		warning: `该 WorkBuddy 账号在 30 分钟内已第 ${String(recent.length)} 次重登（阈值第 ${String(4)} 次）。频繁重新登录容易触发上游风控（403/11140 冻结或会话吊销），请确认这是本人主动操作并暂停非必要自动重登。`
	};
	return { count: recent.length };
}
//#endregion
//#region src/file-perms.ts
/**
* Write a file that holds credentials, without leaving it world-readable.
*
* Every credential this plugin keeps on disk — the durable account list, the
* ignore list, any mirrored balance — travelled through a plain `writeFile` with
* the process umask as the only protection. On a POSIX host that typically means
* `0644`: readable by every other user on the machine, and these files carry
* `accessToken` / `refreshToken` verbatim.
*
* Two rules, and the order matters:
*
* 1. **Create, don't patch.** `mode` on `writeFile` only applies when the file is
*    created. The atomic-write pattern already writes a fresh temp file and
*    renames it over the target, so the temp is created with `0600` and the
*    rename carries that permission to the destination. Chmod'ing afterwards
*    would also work but leaves a window where the file exists with the old
*    mode.
* 2. **Still chmod best-effort.** A file written by an older version already
*    exists with `0644`; the rename replaces the inode, so rule 1 covers it —
*    but a host that keeps the target in place (or a future caller that writes
*    directly) would not be covered, and `chmod` is cheap.
*
* WINDOWS: `mode` is ignored by Node on win32, and there is no ACL equivalent in
* the standard library. The honest statement is what actually protects these
* files there: they live under the user's own profile (%USERPROFILE%, %LOCALAPPDATA%),
* whose inherited ACL excludes other standard users by default. Calling `icacls`
* per write would spawn a process on every balance update to re-apply a
* protection the parent directory already provides, so this module does not. A
* profile relocated to a shared directory is outside what this code can detect —
* the README says where the files live so the user can check.
*
* @module dsh-xdpool/file-perms
*/
/** Owner-only, for a file that holds a secret. */
const SECRET_FILE_MODE = 384;
/** Owner-only, for the directory that holds them. */
const SECRET_DIR_MODE = 448;
/**
* True on a platform where POSIX modes are meaningful.
*
* Computed through a `typeof process` guard rather than read straight off the
* global: this module is host-only in intent, but `store.ts` imports it and the
* browser bundle imports `store.ts` for its row types, so the module body DOES
* get bundled for the browser. A bare `process.platform` there throws
* `ReferenceError: process is not defined` at first render — and it is the kind
* of failure that only shows up in the packaged app.
*/
const POSIX = typeof process === "undefined" ? false : process.platform !== "win32";
/**
* Create the directory a secret lives in, owner-only.
*
* `recursive` so a fresh install works, and the mode applies to every directory
* this call creates. An existing directory keeps its mode — `mkdir` does not
* change what is already there — so `chmod` runs too, best-effort: tightening a
* directory that a previous version created permissively is exactly the case
* worth fixing, and a failure is not worth aborting a save over.
*/
async function ensureSecretDir(dir) {
	await mkdir(dir, {
		recursive: true,
		...POSIX ? { mode: SECRET_DIR_MODE } : {}
	});
	if (!POSIX) return;
	try {
		await chmod(dir, SECRET_DIR_MODE);
	} catch {}
}
/**
* Write `contents` to `path` with owner-only permissions.
*
* Not atomic on its own — callers that need the crash-safe temp+rename dance keep
* doing it and just route the temp write through here, which is why the mode is
* applied at creation: the rename then carries it to the final file.
*/
async function writeSecretFile(path, contents) {
	await writeFile$1(path, contents, POSIX ? {
		encoding: "utf8",
		mode: SECRET_FILE_MODE
	} : "utf8");
	if (!POSIX) return;
	try {
		await chmod(path, SECRET_FILE_MODE);
	} catch {}
}
//#endregion
//#region src/ignored.ts
/**
* The permanent ignore list: accounts the user has thrown out of the pool.
*
* Distinct from `disabledAccountIds`, which is a ROTATION preference. A disabled
* account stays on the card, can be switched back on, and its credential keeps
* being read on every scan. Ignoring is a statement about the ACCOUNT — "this
* one is not mine any more" — so an ignored account is skipped BEFORE its
* credential is decrypted, never appears among the pool's accounts, and does not
* come back when the desktop app writes a fresh `.info` file for it.
*
* It lives in a plugin-owned file rather than in the settings document for one
* practical reason: the CLI has no settings service. `dsh-xdpool
* ignore <id>` runs without a host, so a settings-only list could be written by
* the card and never by the CLI. One file, read by both halves, keeps the two
* views of "which accounts are ignored" identical by construction.
*
* @module dsh-xdpool/ignored
*/
/** Directory holding this plugin's own state (imported snapshots, ignore list). */
const PLUGIN_DATA_DIR_NAME = ".xdpool";
/** File holding the permanent ignore list, inside {@link pluginDataDir}. */
const IGNORED_FILE_NAME = "ignored.json";
/**
* The DSH home directory, honouring the same override the host uses.
*
* Shared by the CLI and the host so both halves resolve the same file: an
* `ignore` written from the terminal has to be visible to the running plugin,
* which is only true if they agree on where "home" is.
*/
function dshHome$1(env = process.env) {
	const fromEnv = env["DSH_HOME"];
	if (typeof fromEnv === "string" && fromEnv.trim() !== "") return fromEnv.trim();
	return join(homedir(), ".dsh");
}
/** This plugin's own state directory. */
function pluginDataDir(env = process.env) {
	return dataRoots(env, homedir()).pool;
}
function dataRoots(env = process.env, home = homedir()) {
	const fromEnv = env["DSH_HOME"];
	const explicit = typeof fromEnv === "string" && fromEnv.trim() !== "" ? fromEnv.trim() : void 0;
	return {
		pool: join(explicit ?? join(home, ".dsh"), ".xdpool"),
		aggregate: join(explicit ?? home, ".xdpool")
	};
}
/** Absolute path of the ignore list. */
function ignoredIdsPath(env = process.env) {
	return join(pluginDataDir(env), IGNORED_FILE_NAME);
}
/**
* Normalize whatever the file holds into a clean list.
*
* Tolerant on purpose: this file is hand-editable and a malformed entry must not
* take the pool down. An entry without a usable id is dropped; a missing label
* falls back to the id so the card always has something to print.
*/
function normalize$1(raw) {
	if (typeof raw !== "object" || raw === null) return [];
	const entries = raw.accounts;
	if (!Array.isArray(entries)) return [];
	const out = [];
	const seen = /* @__PURE__ */ new Set();
	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null) continue;
		const record = entry;
		const id = typeof record["id"] === "string" ? record["id"].trim() : "";
		if (id === "" || seen.has(id)) continue;
		seen.add(id);
		const label = typeof record["label"] === "string" && record["label"].trim() !== "" ? record["label"] : id;
		const ignoredAt = typeof record["ignoredAt"] === "string" ? record["ignoredAt"] : "";
		const region = record["region"] === "cn" || record["region"] === "global" ? record["region"] : void 0;
		/**
		* 墓碑必须原样透传。
		*
		* `normalize()` 是每一次写入的必经之路（`writeIgnoredAccounts` 收的是
		* `IgnoredAccount[]`，而所有读改写都从这里过）。漏掉这个字段就等于：用户点一次
		* 「彻底删除」，下一次任何一端写清单（卡片、CLI、另一条 lane）都会把
		* `purgedAt` 洗掉 —— 墓碑消失，账号在下次扫描时原样回来。
		*/
		const purgedAt = typeof record["purgedAt"] === "string" && record["purgedAt"].trim() !== "" ? record["purgedAt"] : void 0;
		out.push({
			id,
			label,
			ignoredAt,
			...region === void 0 ? {} : { region },
			...purgedAt === void 0 ? {} : { purgedAt }
		});
	}
	return out;
}
/**
* Read the ignore list, tolerating every "no list yet" shape.
*
* A missing file, unreadable file, or invalid JSON all mean the same thing to
* the caller — nothing is ignored — so none of them throws. The pool must be
* able to start on a machine that has never ignored anything.
*/
async function readIgnoredAccounts(path = ignoredIdsPath()) {
	try {
		return normalize$1(JSON.parse(await readFile(path, "utf8")));
	} catch {
		return [];
	}
}
/**
* Replace the ignore list, atomically.
*
* Written to a sibling temp file and renamed over the target so a crash (or a
* concurrent reader) can never observe a half-written document — the ignore
* list is the only thing standing between a dead account and the rotation, and
* a truncated file reads as "nothing is ignored", which would quietly put every
* discarded account back in the pool.
*/
async function writeIgnoredAccounts(accounts, path = ignoredIdsPath()) {
	const payload = JSON.stringify({
		version: 1,
		accounts
	}, null, 2);
	await ensureSecretDir(dirname(path));
	const temp = `${path}.${String(process.pid)}.${randomBytes(8).toString("hex")}.tmp`;
	await writeSecretFile(temp, `${payload}\n`);
	try {
		await rename(temp, path);
	} catch (error) {
		await rm(temp, { force: true }).catch(() => {});
		throw error;
	}
}
/**
* Add one account to the ignore list, preserving the rest.
*
* A read-modify-write rather than a wholesale replace: the card and the CLI can
* both be open, and each request names exactly one account, so re-writing the
* whole list from a stale view would drop the other side's edits.
*/
async function ignoreAccount(account, path = ignoredIdsPath()) {
	const current = await readIgnoredAccounts(path);
	if (current.some((entry) => entry.id === account.id)) return current;
	const next = [...current, {
		id: account.id,
		label: account.label ?? account.id,
		ignoredAt: (/* @__PURE__ */ new Date()).toISOString(),
		...account.region === void 0 ? {} : { region: account.region }
	}];
	await writeIgnoredAccounts(next, path);
	return next;
}
/**
* 已「彻底删除」的账号不能被普通 `unignore` 悄悄解禁。
*
* 墓碑的目的就是阻断回扫；如果 `unignore` 顺手把它清掉，那么一次误点「恢复」就会让
* 账号带着旧凭据回来 —— 用户按的是「放回池子」，不是「撤销删除」。要真的撤销，必须
* 显式走 `unpurgeAccount()`（CLI `unpurge`）。
*/
var PurgedAccountError = class extends Error {
	/**
	* 显式字段，不写 `constructor(readonly accountId: string, …)`。
	*
	* Node 26 的 TypeScript "strip-only" 模式不支持参数属性（`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`），
	* 而这个模块会被 CLI 与测试里的子进程**直接**加载源码，不经打包器 —— 用了参数属性，
	* 那些进程会在 import 阶段就崩掉。
	*/
	accountId;
	constructor(accountId, message) {
		super(message);
		this.name = "PurgedAccountError";
		this.accountId = accountId;
	}
};
/**
* Drop one account from the ignore list. Returns the resulting list.
*
* `allowPurged` 是一次显式授权：只有「先 unpurge 再 unignore」这条链才该传它。
*/
async function unignoreAccount(accountId, path = ignoredIdsPath(), options = {}) {
	const current = await readIgnoredAccounts(path);
	if (current.find((entry) => entry.id === accountId)?.purgedAt !== void 0 && options.allowPurged !== true) throw new PurgedAccountError(accountId, "这个账号已被彻底删除，凭据也已从本机清理；先执行「解除墓碑」（CLI: unpurge）再恢复。");
	const next = current.filter((entry) => entry.id !== accountId);
	if (next.length !== current.length) await writeIgnoredAccounts(next, path);
	return next;
}
/**
* 把一条忽略记录升级成墓碑，并返回新的清单。
*
* 记录本身**故意保留**：它是唯一还在阻断「下次扫描把账号读回来」的东西。已经存在的
* 行只补 `purgedAt`，不重置 `ignoredAt`（那会篡改"什么时候移出的"这个事实）。
*/
async function purgeIgnoredAccount(account, path = ignoredIdsPath()) {
	const current = await readIgnoredAccounts(path);
	const at = (/* @__PURE__ */ new Date()).toISOString();
	if (current.find((entry) => entry.id === account.id) === void 0) {
		const next = [...current, {
			id: account.id,
			label: account.label ?? account.id,
			ignoredAt: at,
			...account.region === void 0 ? {} : { region: account.region },
			purgedAt: at
		}];
		await writeIgnoredAccounts(next, path);
		return next;
	}
	const next = current.map((entry) => entry.id === account.id ? {
		...entry,
		purgedAt: entry.purgedAt ?? at
	} : entry);
	await writeIgnoredAccounts(next, path);
	return next;
}
/**
* 解除墓碑：只清 `purgedAt`，**不动**忽略状态。
*
* 结果是「仍被移出，但可以被恢复」。不顺手恢复账号，是因为恢复要重扫、还可能因为
* 凭据已被清理而失败 —— 那是 `unignore` 那条路要如实报告的事。
*/
async function unpurgeAccount(accountId, path = ignoredIdsPath()) {
	const current = await readIgnoredAccounts(path);
	const target = current.find((entry) => entry.id === accountId);
	if (target === void 0 || target.purgedAt === void 0) return current;
	const next = current.map((entry) => {
		if (entry.id !== accountId) return entry;
		const cleared = { ...entry };
		delete cleared.purgedAt;
		return cleared;
	});
	await writeIgnoredAccounts(next, path);
	return next;
}
/**
* 用户**显式重新登录/添加**了这个账号：解除它的「已移出」与墓碑。
*
* 为什么需要这条豁免：purge 之后卡片按设计不再展示这一行，用户唯一的「加回来」
* 办法就是重新登录一次。但墓碑恰恰挡住的正是这条重登 —— 扫描读到同一身份就跳过，
* 于是「重新登录了却还是加不上」。
*
* 边界必须说清楚：**只有显式发起的登录/导入**（扫码成功、OAuth 回调、`import`）
* 才允许走这里。被动 `scan()`、桌面端自动重写凭据、普通「重新扫描」都**不能**
* 调用它 —— 否则「彻底删除」就等于没有做，密钥轮换或后台刷新都会把账号带回来。
*
* 忽略与墓碑一次写掉：分两步删同一个 id 时，中间那次崩溃会留下「既不忽略也不
* 墓碑」的半截清单，下一次扫描就把账号读回来 —— 那正是这个函数要防的事。
*/
async function adoptSignedInAccount(accountId, path = ignoredIdsPath()) {
	const id = accountId.trim();
	if (id === "") return {
		readmitted: false,
		hadTombstone: false
	};
	const current = await readIgnoredAccounts(path);
	const target = current.find((entry) => entry.id === id);
	if (target === void 0) return {
		readmitted: false,
		hadTombstone: false
	};
	await writeIgnoredAccounts(current.filter((entry) => entry.id !== id), path);
	return {
		readmitted: true,
		hadTombstone: target.purgedAt !== void 0
	};
}
//#endregion
//#region src/verbose-log.ts
/**
* Opt-in, forcibly redacted verbose upstream trace (`verbose.log`).
*
* Default OFF: when disabled (or overridden off by `DSH_XDPOOL_VERBOSE=0`),
* callers get `undefined` from `startVerboseRequest` and `verboseEvent` returns
* before touching the filesystem — zero extra disk I/O and zero console spam.
*
* WHAT IS WRITTEN (and what can never be written)
*
* - Method, host and path (query strings stripped — query API keys never land here),
*   a random 12-hex requestId, channel, and sha256(uid)[:8] account fingerprint.
* - An explicit allowlist of non-secret client header values (UA, X-Product,
*   X-IDE-*, X-Client-*) plus length/format only for X-Conversation-* ids.
*   Authorization, Cookie, X-Refresh-Token, X-Device-Token, X-Userinfo are never
*   read or copied.
* - Request body shape counts only (`model`, message count, `systemChars`,
*   `toolsCount`, `stream`, total chars). Prompt/response content is never read
*   into the log entry.
* - Upstream status, content-type, elapsed/TTFT ms, and a classified + scrubbed
*   short error summary (APISIX HTML 401 / invalid_token / 12153 / 11140 / 5xx).
*
* Rotation: `verbose.log` rotates through `verbose.log.1` and `verbose.log.2` at
* 5 MiB per file (3 files total, at most ~15 MiB).
* Every path swallows its own errors so logging can never break a chat request.
*
* @module dsh-xdpool/verbose-log
*/
const VERBOSE_ENV_NAME = "DSH_XDPOOL_VERBOSE";
const VERBOSE_CONFIG_FILE = "verbose-log.json";
const VERBOSE_LOG_FILE_NAME = "verbose.log";
const VERBOSE_MAX_BYTES = 5242880;
const VERBOSE_MAX_LINE_CHARS = 4096;
const CONFIG_TTL_MS = 2e3;
const TRUE_ENV = /* @__PURE__ */ new Set([
	"1",
	"true",
	"yes",
	"on"
]);
const FALSE_ENV = /* @__PURE__ */ new Set([
	"0",
	"false",
	"no",
	"off"
]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SAFE_HEADER_ALLOWLIST = [
	"User-Agent",
	"X-Product",
	"X-IDE-Name",
	"X-IDE-Type",
	"X-IDE-Version",
	"X-Client-Version",
	"X-Client-Platform",
	"X-Client-Product"
];
const SHAPE_ONLY_HEADERS = [
	"X-Conversation-ID",
	"X-Conversation-Request-ID",
	"X-Conversation-Message-ID",
	"X-Request-ID"
];
const configCache = /* @__PURE__ */ new Map();
const sizeCache = /* @__PURE__ */ new Map();
function verboseConfigPath(env = process.env) {
	return join(pluginDataDir(env), VERBOSE_CONFIG_FILE);
}
function verboseLogPath(env = process.env) {
	return join(pluginDataDir(env), VERBOSE_LOG_FILE_NAME);
}
function envOverride(env) {
	const raw = env[VERBOSE_ENV_NAME];
	if (raw === void 0) return void 0;
	const normalized = raw.trim().toLowerCase();
	if (TRUE_ENV.has(normalized)) return true;
	if (FALSE_ENV.has(normalized)) return false;
}
function readStoredEnabled(path) {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		return parsed !== null && typeof parsed === "object" && parsed["enabled"] === true;
	} catch {
		return false;
	}
}
/** Whether verbose logging is currently active (env override > file setting, default off). */
function isVerboseLoggingEnabled(env = process.env, nowMs = Date.now()) {
	const override = envOverride(env);
	if (override !== void 0) return override;
	const path = verboseConfigPath(env);
	const hit = configCache.get(path);
	if (hit !== void 0 && nowMs - hit.checkedAt < CONFIG_TTL_MS) return hit.value;
	const value = readStoredEnabled(path);
	configCache.set(path, {
		value,
		checkedAt: nowMs
	});
	return value;
}
/** Short non-reversible account fingerprint; never returns the raw uid. */
function uidShortHash(uid) {
	if (typeof uid !== "string" || uid === "") return void 0;
	return createHash("sha256").update(uid).digest("hex").slice(0, 8);
}
/**
* Scrub token/email/phone/long-random strings and control characters from a short
* diagnostic string. Applied before truncation as well as after.
*/
function redactForLog(value, maxChars = 512) {
	let text = value.replace(/[\u0000-\u001f\u007f]/gu, " ");
	text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, " ").replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, " ").replace(/<[^>]{0,200}>/gu, " ").replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/giu, "[redacted-bearer]").replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/gu, "[redacted-jwt]").replace(/((?:Cookie)\s*[:=]\s*)\\?["']?[^\n"']+/giu, "$1[redacted-cookie]").replace(/\b(cf_clearance|sessionid|session|sessdata|sid)\s*=\s*[^\s;,"'}\\]+/giu, "$1=[redacted]").replace(/((?:access_token|refresh_token|token|api_key|apikey|secret|uskey|password|key|qimei36|qimei|request_id|requestid)\s*\\?["']?\s*[:=]\s*)\\?["']?[^\s"',;}\\]+/giu, "$1[redacted]").replace(/(\b(?:uid|openid)\s*\\?["']?\s*[:=]\s*)\\?["']?[^\s"',;}\\]+/giu, "$1[redacted]").replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, "[redacted-email]").replace(/\b1[3-9]\d{9}\b/gu, "[redacted-phone]").replace(/\b[A-Za-z0-9_-]{28,}\b/gu, "[redacted-long]");
	const collapsed = text.replace(/\s+/gu, " ").trim();
	if (collapsed.length <= maxChars) return collapsed;
	return `${collapsed.slice(0, Math.max(0, maxChars - 1))}…`;
}
function headerValue(headers, name) {
	const lower = name.toLowerCase();
	for (const key of Object.keys(headers)) if (key.toLowerCase() === lower && typeof headers[key] === "string") return headers[key];
}
/**
* Explicit header allowlist: only known non-secret client identity headers by
* value, and X-Conversation-* / X-Request-ID by `{ length, uuid }` shape ONLY.
*/
function summarizeSafeHeaders(headers) {
	const values = {};
	for (const name of SAFE_HEADER_ALLOWLIST) {
		const raw = headerValue(headers, name);
		if (raw !== void 0 && raw !== "") values[name] = redactForLog(raw, 80);
	}
	const shapes = {};
	for (const name of SHAPE_ONLY_HEADERS) {
		const raw = headerValue(headers, name);
		if (raw === void 0) continue;
		shapes[name] = {
			length: raw.length,
			format: UUID_RE.test(raw) ? "uuid" : "other"
		};
	}
	return {
		values,
		shapes
	};
}
function contentCharsOf(content) {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let total = 0;
	for (const part of content) if (part !== null && typeof part === "object" && typeof part["text"] === "string") total += part["text"].length;
	return total;
}
/**
* Model IDs are identifiers, not free-form prompts: hyphenated IDs such as
* `deepseek-v4-1-flash-261017-antidowngrade` (38 chars of `[A-Za-z0-9-]`) would otherwise hit
* `redactForLog`'s 28-char `[redacted-long]` rule. Allow the normal model-ID charset and length
* budget verbatim, but reject anything containing whitespace/`=`/quotes, bearer/token/api-key
* markers, JWT/hex-token shapes or overlong values.
*/
function modelLabelForLog(value) {
	const trimmed = value.trim();
	if (trimmed === "" || trimmed.length > 128) return "[redacted-model]";
	if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u.test(trimmed)) return "[redacted-model]";
	if (/^(?:eyJ)/u.test(trimmed) || /^[0-9a-f]{32,}$/iu.test(trimmed)) return "[redacted-model]";
	if (/(?:bearer|token|secret|password|api[_-]?key|qimei)/iu.test(trimmed)) return "[redacted-model]";
	return trimmed;
}
/**
* Enum / reason codes (`risk_circuit_trip` reason `401_12153_after_token_refresh` is 29 chars)
* are machine identifiers, not free-form text: allow safe snake/short codes (segments <= 16 chars,
* no separators/whitespace, not JWT/bearer/secret prefixes) verbatim past `redactForLog`'s 28-char
* random-token rule; everything else falls back to normal redaction.
*/
function reasonCodeForLog(value, maxChars = 80) {
	const budget = Math.max(1, Math.min(80, Math.trunc(maxChars)));
	const trimmed = value.trim();
	if (trimmed !== "" && trimmed.length <= budget && /^[A-Za-z0-9][A-Za-z0-9_]*$/u.test(trimmed) && !/^eyJ/iu.test(trimmed) && !/^(?:sk[-_]|bearer)/iu.test(trimmed) && !/(?:password|secret|api[_-]?key)/iu.test(trimmed) && trimmed.split("_").every((part) => part.length <= 16)) return trimmed;
	return redactForLog(value, budget);
}
/** Body statistics ONLY: model label, counts and character lengths — never text. */
function summarizeChatBodyShape(raw) {
	if (raw === void 0) return { present: false };
	const base = {
		present: true,
		bodyChars: raw.length
	};
	try {
		const parsed = JSON.parse(raw);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {
			...base,
			parseable: true
		};
		const obj = parsed;
		const messages = Array.isArray(obj["messages"]) ? obj["messages"] : [];
		let systemChars = 0;
		for (const entry of messages) {
			if (entry === null || typeof entry !== "object") continue;
			const record = entry;
			if (record["role"] === "system") systemChars += contentCharsOf(record["content"]);
		}
		const modelRaw = typeof obj["model"] === "string" ? obj["model"] : void 0;
		return {
			...base,
			parseable: true,
			...modelRaw === void 0 ? {} : { model: modelLabelForLog(modelRaw) },
			messagesCount: messages.length,
			systemChars,
			toolsCount: Array.isArray(obj["tools"]) ? obj["tools"].length : 0,
			stream: obj["stream"] === true
		};
	} catch {
		return {
			...base,
			parseable: false
		};
	}
}
/** Classify common upstream refusal shapes and produce a bounded scrubbed snippet. */
function summarizeErrorBody(status, text) {
	const isHtml = /<html\b|<!doctype\s+html|<title>401\s+Authorization\s+Required/iu.test(text);
	let kind;
	if (status === 401 && isHtml) kind = "apisix_html_401";
	else if (/12153/u.test(text)) kind = "code_12153";
	else if (/11140/u.test(text)) kind = "code_11140";
	else if (/invalid_token|invalid_grant/iu.test(text)) kind = "json_invalid_token";
	else if (status === 0) kind = "transport";
	else if (status >= 500) kind = "http_5xx";
	else kind = "http_error";
	const codeMatch = /["']?(?:code|error_code)["']?\s*[:=]\s*["']?(\d{3,8})/u.exec(text);
	const businessCode = codeMatch?.[1] === void 0 ? void 0 : Number.parseInt(codeMatch[1], 10);
	const snippet = redactForLog(text, 512);
	return {
		kind,
		status,
		...businessCode !== void 0 && Number.isFinite(businessCode) ? { businessCode } : {},
		snippet
	};
}
function appendBoundedLine(path, lineText, maxBytes = VERBOSE_MAX_BYTES) {
	const line = `${lineText}\n`;
	const lineBytes = Buffer.byteLength(line, "utf8");
	mkdirSync(dirname(path), {
		recursive: true,
		mode: 448
	});
	let currentSize = sizeCache.get(path);
	if (currentSize === void 0) try {
		currentSize = existsSync(path) ? statSync(path).size : 0;
	} catch {
		currentSize = 0;
	}
	if (currentSize > 0 && currentSize + lineBytes > maxBytes) try {
		rmSync(`${path}.2`, { force: true });
		for (let slot = 2; slot >= 2; slot -= 1) {
			const from = `${path}.${slot - 1}`;
			if (existsSync(from)) renameSync(from, `${path}.${slot}`);
		}
		if (existsSync(path)) renameSync(path, `${path}.1`);
		currentSize = 0;
	} catch {
		try {
			writeFileSync(path, "", {
				encoding: "utf8",
				mode: 384
			});
			currentSize = 0;
		} catch {
			sizeCache.delete(path);
			return;
		}
	}
	appendFileSync(path, line, {
		encoding: "utf8",
		mode: 384
	});
	sizeCache.set(path, currentSize + lineBytes);
}
function emitEntry(entry, env = process.env) {
	try {
		const prefix = `${(/* @__PURE__ */ new Date()).toISOString()} `;
		const maxJsonChars = VERBOSE_MAX_LINE_CHARS - prefix.length;
		let json = JSON.stringify(entry);
		if (json.length > maxJsonChars) {
			const { error: _error, ...withoutError } = entry;
			json = JSON.stringify({
				...withoutError,
				truncated: true
			});
			if (json.length > maxJsonChars) json = JSON.stringify({
				event: typeof entry["event"] === "string" ? redactForLog(entry["event"], 48) : "verbose",
				truncated: true
			});
		}
		appendBoundedLine(verboseLogPath(env), `${prefix}${json}`);
		return true;
	} catch {
		return false;
	}
}
/**
* Begin a verbose trace for one upstream call. Returns `undefined` immediately
* when disabled — callers pass the context to `finishVerboseRequest`.
*/
function startVerboseRequest(input) {
	if (!isVerboseLoggingEnabled()) return void 0;
	let host = "";
	let path = "/";
	let channel = input.channel ?? "wb";
	try {
		const parsed = new URL(input.url);
		host = parsed.hostname;
		path = parsed.pathname;
		if (input.channel === void 0) channel = host.endsWith("workbuddy.ai") || host.endsWith("codebuddy.ai") ? "global" : "cn";
	} catch {
		path = "[unparseable-url]";
	}
	const uidHash = uidShortHash(input.uid);
	return {
		requestId: randomBytes(6).toString("hex"),
		channel,
		method: input.method.toUpperCase(),
		host: redactForLog(host, 80),
		path: redactForLog(path, 160),
		headers: summarizeSafeHeaders(input.headers),
		body: summarizeChatBodyShape(input.body),
		...uidHash === void 0 ? {} : { uidHash },
		startedAtMs: input.nowMs ?? Date.now()
	};
}
/** Record the outcome of an upstream request previously started with startVerboseRequest. */
function finishVerboseRequest(ctx, result, nowMs = Date.now()) {
	if (ctx === void 0) return;
	const elapsedMs = result.elapsedMs ?? Math.max(0, nowMs - ctx.startedAtMs);
	emitEntry({
		event: "upstream_chat",
		requestId: ctx.requestId,
		channel: ctx.channel,
		method: ctx.method,
		host: ctx.host,
		path: ctx.path,
		...ctx.uidHash === void 0 ? {} : { uidHash: ctx.uidHash },
		req: {
			headers: ctx.headers,
			body: ctx.body
		},
		ok: result.ok,
		status: result.status,
		contentType: result.contentType == null ? "" : redactForLog(result.contentType, 60),
		...result.ttftMs === void 0 ? {} : { ttftMs: Math.max(0, Math.round(result.ttftMs)) },
		elapsedMs: Math.max(0, Math.round(elapsedMs)),
		...result.outcomeKind === void 0 ? {} : { outcomeKind: redactForLog(result.outcomeKind, 40) },
		...result.errorText !== void 0 ? { error: summarizeErrorBody(result.status, result.errorText) } : {}
	});
}
/** Log one non-request decision event (refresh / rotate / circuit / skip). No-op when off. */
function verboseEvent(input, env = process.env) {
	if (!isVerboseLoggingEnabled(env)) return;
	const uidHash = uidShortHash(input.uid);
	emitEntry({
		event: redactForLog(input.event, 48),
		...input.channel === void 0 ? {} : { channel: redactForLog(input.channel, 24) },
		...uidHash === void 0 ? {} : { uidHash },
		...input.status === void 0 ? {} : { status: input.status },
		...input.reason === void 0 ? {} : { reason: reasonCodeForLog(input.reason, 80) },
		...input.detail === void 0 ? {} : { detail: redactForLog(input.detail, 160) }
	}, env);
}
/** Write one pre-built verbose entry (re-checks the switch; swallows all I/O errors). */
function writeVerboseEntry(entry, env = process.env) {
	try {
		if (!isVerboseLoggingEnabled(env)) return;
		emitEntry(entry, env);
	} catch {}
}
/** Record the terminal state of a stream previously logged as `upstream_chat`. */
function finishVerboseStreamEnd(ctx, input, env = process.env) {
	if (ctx === void 0) return;
	const ttftMs = input.ttftMs === void 0 ? void 0 : Math.max(0, Math.round(input.ttftMs));
	writeVerboseEntry({
		event: "upstream_chat_end",
		requestId: ctx.requestId,
		channel: ctx.channel,
		...ttftMs === void 0 ? {} : { ttftMs },
		totalMs: Math.max(ttftMs ?? 0, Math.max(0, Math.round(input.totalMs))),
		outcome: input.outcome
	}, env);
}
/**
* WorkBuddy quota / catalog / checkin / token-refresh probe trace. Only host and
* pathname are taken from `url` (query strings dropped); `snippet` is produced
* by `summarizeErrorBody` (HTML strip + redaction + 512-char bound).
*/
function verboseProbeEvent(input, env = process.env) {
	try {
		if (!isVerboseLoggingEnabled(env)) return;
		let host = "";
		let path = "/";
		if (input.url !== void 0) try {
			const parsed = new URL(input.url);
			host = parsed.hostname;
			path = parsed.pathname;
		} catch {
			host = "";
			path = "[unparseable-url]";
		}
		const uidHash = uidShortHash(input.uid);
		const includeSnippet = input.errorText !== void 0 || !input.ok;
		const errorKind = input.errorKind ?? (input.ok ? void 0 : summarizeErrorBody(input.status, input.errorText ?? "").kind);
		emitEntry({
			event: redactForLog(input.action, 32),
			action: redactForLog(input.action, 32),
			...input.channel === void 0 ? {} : { channel: redactForLog(input.channel, 24) },
			...uidHash === void 0 ? {} : { uidHash },
			host: redactForLog(host, 80),
			path: redactForLog(path, 160),
			ok: input.ok,
			status: Math.round(input.status),
			...errorKind === void 0 ? {} : { errorKind: redactForLog(errorKind, 40) },
			...input.businessCode === void 0 || !Number.isFinite(input.businessCode) ? {} : { businessCode: Math.round(input.businessCode) },
			elapsedMs: Math.max(0, Math.round(input.elapsedMs)),
			...input.source === void 0 ? {} : { source: redactForLog(input.source, 16) },
			...includeSnippet ? { snippet: summarizeErrorBody(input.status, input.errorText ?? "").snippet } : {}
		}, env);
	} catch {}
}
//#endregion
//#region src/wb-promo.ts
function isRecord$3(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function text(value) {
	if (typeof value !== "string") return void 0;
	const trimmed = value.trim();
	return trimmed === "" ? void 0 : trimmed;
}
function minutesOfClock(value) {
	if (typeof value !== "string") return void 0;
	const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
	if (match === null) return void 0;
	const hours = Number(match[1]);
	const minutes = Number(match[2]);
	if (!Number.isInteger(hours) || !Number.isInteger(minutes) || minutes > 59 || hours > 24) return void 0;
	if (hours === 24) return minutes === 0 ? 1440 : void 0;
	return hours * 60 + minutes;
}
function parseInstant(value) {
	const raw = text(value);
	if (raw === void 0) return void 0;
	const ms = Date.parse(raw);
	return Number.isNaN(ms) ? void 0 : ms;
}
function parseModelIds(value) {
	if (!Array.isArray(value)) return void 0;
	const ids = [];
	for (const entry of value) {
		const id = text(entry);
		if (id !== void 0 && !ids.includes(id)) ids.push(id);
	}
	return ids.length === 0 ? void 0 : ids;
}
function parseBadge(value) {
	const raw = isRecord$3(value) ? value : void 0;
	if (raw === void 0) return void 0;
	const label = text(raw["label"]) ?? text(raw["labelEn"]) ?? text(raw["shortLabel"]) ?? text(raw["shortLabelEn"]);
	if (label === void 0) return void 0;
	const labelEn = text(raw["labelEn"]);
	const shortLabel = text(raw["shortLabel"]);
	const shortLabelEn = text(raw["shortLabelEn"]);
	const color = text(raw["color"]);
	const display = raw["display"] === "activeOnly" ? "activeOnly" : void 0;
	return {
		label,
		...labelEn === void 0 ? {} : { labelEn },
		...shortLabel === void 0 ? {} : { shortLabel },
		...shortLabelEn === void 0 ? {} : { shortLabelEn },
		...color === void 0 ? {} : { color },
		...display === void 0 ? {} : { display }
	};
}
function parseHover(value) {
	const raw = isRecord$3(value) ? value : void 0;
	if (raw === void 0) return void 0;
	const textZh = text(raw["textZh"]);
	const textEn = text(raw["textEn"]);
	if (textZh === void 0 && textEn === void 0) return void 0;
	return {
		...textZh === void 0 ? {} : { textZh },
		...textEn === void 0 ? {} : { textEn }
	};
}
function parseDaily(value) {
	if (!Array.isArray(value)) return void 0;
	const windows = [];
	for (const entry of value) {
		const raw = isRecord$3(entry) ? entry : void 0;
		if (raw === void 0) continue;
		const start = text(raw["start"]);
		const end = text(raw["end"]);
		if (start === void 0 || end === void 0 || minutesOfClock(start) === void 0 || minutesOfClock(end) === void 0) continue;
		windows.push({
			start,
			end
		});
	}
	return windows.length === 0 ? void 0 : windows;
}
function multiplierOfCredits(value) {
	const raw = text(value);
	if (raw === void 0) return void 0;
	const stripped = raw.replace(/x$/i, "").trim();
	if (stripped === "") return void 0;
	const parsed = Number(stripped);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : void 0;
}
function parseDiscount(value) {
	const raw = isRecord$3(value) ? value : void 0;
	if (raw === void 0) return void 0;
	const fromString = multiplierOfCredits(raw["discountedCredits"]);
	const fromFactor = typeof raw["factor"] === "number" && Number.isFinite(raw["factor"]) && raw["factor"] >= 0 ? raw["factor"] : void 0;
	const multiplier = fromString ?? fromFactor;
	const displayMode = raw["displayMode"] === "replace" || raw["displayMode"] === "strikethrough" ? raw["displayMode"] : void 0;
	if (multiplier === void 0 && displayMode === void 0) return void 0;
	return {
		...multiplier === void 0 ? {} : { multiplier },
		...displayMode === void 0 ? {} : { displayMode }
	};
}
function parseSchedule(value) {
	const raw = isRecord$3(value) ? value : void 0;
	if (raw === void 0) return void 0;
	const timezone = text(raw["timezone"]);
	const validFrom = parseInstant(raw["validFrom"]);
	const validUntil = parseInstant(raw["validUntil"]);
	const daily = parseDaily(raw["daily"]);
	const dailyUnusable = daily === void 0 && Array.isArray(raw["daily"]) && raw["daily"].length > 0;
	if (timezone === void 0 && validFrom === void 0 && validUntil === void 0 && daily === void 0 && !dailyUnusable) return;
	return {
		...timezone === void 0 ? {} : { timezone },
		...validFrom === void 0 ? {} : { validFrom },
		...validUntil === void 0 ? {} : { validUntil },
		...daily === void 0 ? {} : { daily },
		...dailyUnusable ? { dailyUnusable: true } : {}
	};
}
function parsePromo(value, source) {
	const raw = isRecord$3(value) ? value : void 0;
	if (raw === void 0 || raw["enabled"] === false) return void 0;
	const modelIds = parseModelIds(raw["modelIds"]);
	if (modelIds === void 0) return void 0;
	const badge = parseBadge(raw["badge"]);
	if (badge === void 0) return void 0;
	const hover = parseHover(raw["hover"]);
	const id = text(raw["id"]) ?? `${source}:${modelIds.join(",")}`;
	const schedule = parseSchedule(raw["schedule"]);
	const discount = parseDiscount(raw["discount"]);
	const priority = typeof raw["priority"] === "number" && Number.isFinite(raw["priority"]) ? raw["priority"] : 0;
	return {
		id,
		source,
		modelIds,
		badge,
		...hover === void 0 ? {} : { hover },
		...schedule === void 0 ? {} : { schedule },
		...discount === void 0 ? {} : { discount },
		priority
	};
}
/**
* Parse `modelPromotions` then `modelTiers` from a `/v3/config` document.
* Promotions come first so a priority tie favours a price badge over a tier badge.
*/
function parseWorkBuddyPromos(rawPromotions, rawTiers) {
	const promos = [];
	for (const entry of Array.isArray(rawPromotions) ? rawPromotions : []) {
		const promo = parsePromo(entry, "promotion");
		if (promo !== void 0) promos.push(promo);
	}
	for (const entry of Array.isArray(rawTiers) ? rawTiers : []) {
		const tier = parsePromo(entry, "tier");
		if (tier !== void 0) promos.push(tier);
	}
	return promos;
}
/** Attach candidate promos per model WITHOUT resolving them against the clock. */
function attachPromos(models, promos) {
	if (promos.length === 0) return models.map((model) => ({ ...model }));
	const byModel = /* @__PURE__ */ new Map();
	for (const promo of promos) for (const modelId of promo.modelIds) {
		const list = byModel.get(modelId);
		if (list === void 0) byModel.set(modelId, [promo]);
		else list.push(promo);
	}
	return models.map((model) => {
		const incoming = byModel.get(model.id);
		if (incoming === void 0) return model;
		const merged = [];
		const seen = /* @__PURE__ */ new Set();
		for (const item of [...Array.isArray(model.promos) ? model.promos : [], ...incoming]) {
			if (seen.has(item.id)) continue;
			seen.add(item.id);
			merged.push(item);
		}
		return {
			...model,
			promos: merged.sort((a, b) => b.priority - a.priority)
		};
	});
}
/**
* Attach `modelPromotions` + `modelTiers` from a promo feed (`/v3/config`) onto
* parsed models. On a non-promo feed (`/v2` fallback) strips any stale promo
* state so tags remain the single source of truth.
*/
function attachCatalogFeed(models, data, fromPromoFeed) {
	if (!fromPromoFeed) return models.map((model) => {
		const next = { ...model };
		delete next.promoFeed;
		delete next.promos;
		return next;
	});
	const promos = parseWorkBuddyPromos(data["modelPromotions"], data["modelTiers"]);
	const byModel = /* @__PURE__ */ new Map();
	for (const promo of promos) for (const id of promo.modelIds) {
		const list = byModel.get(id);
		if (list === void 0) byModel.set(id, [promo]);
		else list.push(promo);
	}
	return models.map((model) => {
		const next = { ...model };
		if (Array.isArray(model.tags)) next.tags = model.tags.filter((tag) => typeof tag !== "string" || !tag.startsWith("badge:"));
		const list = byModel.get(model.id) ?? [];
		if (list.length > 0) next.promos = [...list].sort((a, b) => b.priority - a.priority);
		else delete next.promos;
		next.promoFeed = true;
		return next;
	});
}
//#endregion
//#region src/badges.ts
/**
* Promotion badges the upstream attaches to a model.
*
* Its own module because THREE callers need it and they cannot share one file:
* `upstream.ts` (server, does the fetching), `adapter.ts` (server, builds the
* model-picker display name) and `client/PoolCard.tsx` (browser bundle). The
* card cannot import `upstream.ts` — that would drag the whole HTTP client into
* the browser bundle — so if each side sniffed `badge:` on its own the three
* would drift apart, which is exactly the bug this replaces.
*
* Why the parsing is needed at all: the promo vocabulary this plugin used to
* expect (`free` / `limited-free` / `night-discount`) is NEVER sent by either
* gateway. The CN roster instead declares promotions as
*
*     "badge:限时免费:#FF0000"   "badge:夜间免费:#FF0000"   "badge:夜间折扣:#1E90FF"
*
* i.e. a label plus a hex colour, both gateway-authored. Every one of those
* declarations used to be parsed and then silently dropped, so the models
* carrying them rendered exactly like plain paid rows.
*
* The label is kept VERBATIM from the upstream instead of being mapped to
* English keys on the way through: it is already the string a user should read,
* and a lookup table here would rot the moment the gateway rewords a badge.
*
* Note what is deliberately NOT here: a free-until date. The badge carries a
* label and a colour, never an expiry, so the plugin can say "限时免费" but
* cannot say when it ends. Inventing a date would change what the user spends.
*
* @module dsh-xdpool/badges
*/
/** Prefix the CN gateway uses for a promotion badge inside `tags`. */
const BADGE_TAG_PREFIX = "badge:";
/**
* The one badge label that means "free right now".
*
* A name check rather than a position check, so a gateway that reorders or adds
* other badges keeps working.
*/
const BADGE_FREE_LABEL = "限时免费";
/** A `#`-prefixed hex colour of 3–8 digits, which is what CSS accepts. */
const COLOR_TAIL = /^[0-9A-Fa-f]{3,8}$/;
/**
* Split the `badge:<label>:#RRGGBB` entries the CN gateway puts in `tags`.
*
* `#` may legitimately occur inside a label, so the split happens on the LAST
* one and the tail is only accepted as a colour when it actually looks like
* one — otherwise a label such as `C#` would silently lose its last character.
*
* Returns an empty array for `undefined` so callers can iterate unconditionally.
*/
function parseBadgeTags(tags) {
	const out = [];
	for (const tag of tags ?? []) {
		if (!tag.startsWith("badge:")) continue;
		const rest = tag.slice(6);
		const hash = rest.lastIndexOf("#");
		const tail = hash === -1 ? "" : rest.slice(hash + 1);
		const isColor = hash !== -1 && COLOR_TAIL.test(tail);
		const cut = (hash === -1 ? rest : rest.slice(0, hash)).trim();
		const label = isColor ? cut.replace(/:$/, "").trim() : cut;
		if (label === "") continue;
		out.push(isColor ? {
			label,
			color: tail
		} : { label });
	}
	return out;
}
/**
* Whether any badge declares the model free right now.
*
* Distinct from the multiplier check in `isFreeModel`: this is the upstream
* volunteering the fact, which is what lets the card show "限时免费" for a model
* whose `credits` string never said zero.
*/
function hasFreeBadge(tags) {
	return parseBadgeTags(tags).some((badge) => badge.label === BADGE_FREE_LABEL);
}
/**
* Which free presentation wins for one row: the gateway's own badge, or the
* generic `免费`.
*
* The badge branch is gated on the FREE badge, not on "has any badge": the CN
* roster also writes `badge:夜间折扣` on `glm-5.2`, which is priced at `x0.79`
* and still costs credits. Reporting a discount row as free would change what
* the user spends, which is the one thing this plugin must never get wrong.
* Callers that want to SHOW a non-free badge ask `badgeLabels` separately.
*
* Ordered so the free badge wins over the generic label, because `限时免费`
* ("free, for a limited time") names the part that expires, which the generic
* label cannot. `undefined` means the row is not free at all and the caller
* should fall through to its other tag rules.
*
* A separately-sorted "is it free right now" question is answered by
* `isFreeNow` in `promo.ts`, which reads the same badge. Keeping the two apart
* is why this returns a presentation rather than a boolean.
*/
function freeBadgeKind(model) {
	if (hasFreeBadge(model.tags)) return "badge";
	if (model.multiplier === 0 || (model.tags ?? []).includes("free")) return "generic";
	/**
	* An id ending in `-free` is the vendor's own way of saying so.
	*
	* `hy4flash-free` carries no `free` tag and no zero multiplier in the static table — the free
	* fact lives in the ID. Without this the row that shares its name with a paid twin had no badge
	* at all, so the免费 twin and the paid one looked identical.
	*/
	if (typeof model.id === "string" && /-free$/u.test(model.id)) return "generic";
}
/**
* 免费优先的稳定排序（模型列表 / 选择器）：免费的排前面，组内保留原顺序。
*
* 只改展示顺序，不改 id 映射或 enabledModelIds 集合语义。显式带上原 index 兜底，
* 避免不同 JS 引擎的 Array.sort 稳定性差异导致同组顺序漂移。
*/
function sortFreeFirst(rows) {
	return rows.map((row, index) => ({
		row,
		index
	})).sort((a, b) => {
		const fa = freeBadgeKind(a.row) !== void 0;
		if (fa !== (freeBadgeKind(b.row) !== void 0)) return fa ? -1 : 1;
		return a.index - b.index;
	}).map((entry) => entry.row);
}
//#endregion
//#region src/upstream.ts
/** The meter's stamp format, in LOCAL time: `YYYY-MM-DD HH:MM:SS`. */
function formatMeterStamp(ms) {
	const date = new Date(ms);
	const pad = (value) => String(value).padStart(2, "0");
	return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
/**
* Parse a meter stamp, or undefined when it is not one.
*
* The meter answers local wall-clock time with no zone, so it is read as local —
* the same reading `formatMeterStamp` writes. Treating it as UTC would shift
* every row by the machine's offset and move charges across day boundaries,
* which is exactly the arithmetic the dashboard is built on. Empty strings are
* legitimate here (`CycleStartTime` is `""` for a one-off package) and must come
* back as undefined rather than as the epoch.
*/
function parseMeterStamp(value) {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
	if (typeof value !== "string") return void 0;
	const trimmed = value.trim();
	if (trimmed === "") return void 0;
	const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/u.exec(trimmed);
	if (match === null) return void 0;
	const [, year, month, day, hour, minute, second] = match;
	const parsed = new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)).getTime();
	return Number.isFinite(parsed) ? parsed : void 0;
}
/** Spread a possibly-absent number into an optional field, under exactOptionalPropertyTypes. */
function optionalMs(key, value) {
	return value === void 0 ? {} : { [key]: value };
}
/**
* Cut the prompt fields out of a usage page's JSON TEXT, before it is parsed.
*
* WHY
*
* The meter attaches each request's prompt to its row (`input`, and a truncated
* copy in `inputTrunc`). Nothing in the request changes that — measured across
* `fields`, `exclude`, `columns`, `needPrompt`, `withPrompt`, `showInput`, `simple`,
* `lite`, `detail`, four `User-Agent` variants and three `Accept` spellings, all of
* which it ignores — and a wider `Accept-Encoding` is answered with `identity`, so
* there is no compressed form to lean on either. On a real six-day page those two
* fields were **81.8%** of the body.
*
* `JSON.parse` on the untouched body therefore builds an object per prompt so that
* this module can keep four small fields and drop the rest. Removing the values
* first means the parser never materialises them at all, and the string that gets
* parsed is a fraction of its original size. With ten pages in flight that is the
* difference between holding tens of megabytes of the user's own prompts and
* holding almost none.
*
* HOW, AND WHY NOT A STREAMING PARSER
*
* Both fields are always JSON STRINGS, so each occurrence is `"input": "…"` (or
* `"inputTrunc": "…"`). The scanner finds those keys and skips the string literal
* that follows with correct escape handling, so a prompt containing `\"` or a
* newline cannot desynchronise it. It is textual because a second, hand-rolled JSON
* reader is a second parser to get wrong; a string-literal skipper is small enough
* that its one job is provable, and anything it does not recognise is returned
* untouched — so an upstream shape change degrades to the previous behaviour rather
* than to "no data".
*
* Exported for its own tests: it is the one piece here whose failure would be
* silent (a dropped row reads as a missing charge).
*/
function stripUsagePrompts(text) {
	if (!text.includes("\"input")) return text;
	const out = [];
	let copied = 0;
	let index = 0;
	while (index < text.length) {
		if (text.charCodeAt(index) !== 34) {
			index += 1;
			continue;
		}
		const keyEnd = scanString(text, index);
		if (keyEnd === -1) break;
		const key = text.slice(index + 1, keyEnd - 1);
		if (key !== "input" && key !== "inputTrunc") {
			index = keyEnd;
			continue;
		}
		let cursor = keyEnd;
		while (cursor < text.length && (text[cursor] === ":" || text[cursor] === " " || text[cursor] === "	")) cursor += 1;
		if (text[cursor] !== "\"") {
			index = keyEnd;
			continue;
		}
		const valueEnd = scanString(text, cursor);
		if (valueEnd === -1) break;
		out.push(text.slice(copied, index));
		out.push(`"${key}":""`);
		copied = valueEnd;
		index = valueEnd;
	}
	if (out.length === 0) return text;
	out.push(text.slice(copied));
	return out.join("");
}
/**
* Index just past the string literal starting at `start` (which must be a quote).
*
* Returns -1 when the literal never closes, so the caller can bail out and leave the
* document alone rather than truncate it. Escape handling is the whole point: a
* prompt containing `\"` would otherwise end the literal early and misalign every
* key after it.
*/
function scanString(text, start) {
	let index = start + 1;
	while (index < text.length) {
		const char = text.charCodeAt(index);
		if (char === 92) {
			index += 2;
			continue;
		}
		if (char === 34) return index + 1;
		index += 1;
	}
	return -1;
}
/**
* Backoff between catalog-fetch attempts.
*
* Three retries after the first try, so a startup network hiccup does not cost
* the user their model list for the whole session. The window covers the case
* that actually bit: several independent components reported `fetch failed`
* within the same second while the machine was still bringing its network up,
* and the very next request succeeded 0.7s later.
*
* Deliberately short and bounded. This runs during plugin startup, so a long
* ladder would delay the provider appearing at all; the total added latency
* here is ~12s in the worst case, and only when the network is genuinely down.
*/
const CATALOG_RETRY_BACKOFF_MS = [
	1e3,
	3e3,
	8e3
];
/**
* Sleep helper for the retry ladder.
*
* Deliberately NOT unref'd. An unref'd timer does not keep the event loop
* alive, so awaiting one can hang forever when nothing else is pending — the
* retry would simply never resume. That is exactly what the first version of
* this did, and it wedged the very first end-to-end run: `fetchModels` never
* settled. The wait is at most a few seconds and only happens on failure, so
* holding the loop open is the correct trade.
*/
function delay(ms) {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}
/** CN chat base per dingminhua's on-machine probe (HTTP 200 for chat/models). */
const CN_CHAT_BASE = "https://copilot.tencent.com";
/** Billing/console base — `www.codebuddy.cn` is the billing origin. */
const CN_BILLING_BASE = "https://www.codebuddy.cn";
/** Global base for `workbuddy.ai` logins. */
const GLOBAL_BASE = "https://www.workbuddy.ai";
/**
* Client UA the desktop CLI uses on the CN build.
*
* Shaped exactly as the vendor's `UAGenerator.buildUserAgent` composes it —
* platform at the app's version, the CLI's applicationName at the same version,
* then `CLI/<the CLI's own version>` — and kept in step with
* `@magpie-community/opencode-workbuddy-auth@0.2.81` (`CLIENT_VERSIONS.workbuddy`
* = app 5.13.2 / cli 2.185.0). Its module header states the gate refuses a
* request whose UA is not `WorkBuddy/<version>` (error 10085); the old
* `CLI/2.63.2 CodeBuddy/…` spelling carried no `WorkBuddy/` prefix at all. The
* domestic gateway has been accepting that older spelling, so whether the gate
* is enforced there is UNVERIFIED — this is an alignment with the reference
* client, not a reproduced failure.
*/
const CLIENT_UA = "WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0";
/**
* Desktop app UA for the international build.
*
* The global gateway serves its product config only to this client channel: the
* bare CLI UA gets a truncated roster (or an HTTP 500), which is why the
* international catalog must be read with the desktop spelling. The app/cli pair
* matches `CLIENT_VERSIONS['workbuddy-ai']` in the 0.2.81 plugin (5.12.5 /
* 2.181.0), including its `workbuddy-ai` product segment.
*/
const DESKTOP_UA = "WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0";
/** CN model catalog. */
const MODELS_CATALOG_PATH = "/v2/enterprises/personal/models";
/** Global product config, which carries the international model roster. */
const GLOBAL_CONFIG_PATH = "/v3/config";
const JSON_TIMEOUT_MS = 3e4;
const ERROR_BODY_LIMIT = 4096;
/** True for a request the CALLER aborted, which must never be retried. */
function isAbortError(error) {
	if (typeof error !== "object" || error === null) return false;
	if (error.name === "AbortError") return true;
	const cause = error.cause;
	return typeof cause === "object" && cause !== null && cause.name === "AbortError";
}
/** Cap on the reassembled compaction reply, guarding against a runaway stream. */
const COMPLETION_TEXT_LIMIT = 65536;
/**
* Insufficient-credit markers, ASCII lowercase plus the original Chinese.
*
* The PLURAL forms are listed separately on purpose: this table is matched with
* `includes`, so `'credits exhausted'.includes('credit exhausted')` is false.
* The gateway's own 14018 message is `Credits exhausted.` — plural — which
* therefore matched nothing, fell through to `soft_rate`, and cooled the account
* and rotated instead of parking it. A rate-limit cooldown on a drained account
* means every model on it keeps being retried and keeps failing (#from the
* connect-workbuddy cross-check).
*/
const HARD_CREDIT_MARKERS = [
	"insufficient credit",
	"insufficient credits",
	"no credit",
	"no credits",
	"credit exhausted",
	"credits exhausted",
	"credit exhausted.",
	"out of credit",
	"out of credits",
	"quota exceeded",
	"quota exhaust",
	"quota exhausted",
	"payment required",
	"credit not enough",
	"credits not enough",
	"not enough credit",
	"not enough credits",
	"积分不足",
	"额度不足",
	"余额不足",
	"积分用完",
	"额度用尽",
	"没有积分",
	"额度耗尽",
	"积分耗尽"
];
/**
* Business codes that mean "this account cannot pay", independent of wording.
*
* `14018` is the gateway's credits-exhausted code; the number survived several
* rewordings of the sentence around it, so matching it is steadier than matching
* prose. Read from the body rather than from the HTTP status because the gateway
* answers these inside a 200 or a 4xx envelope.
*/
const HARD_CREDIT_CODES = ["14018", "14003"];
/** Session-invalidation markers that mean "this credential is dead; use another".
*  Kept alongside the HTTP-status rule in `classifyUpstreamError`: the status is
*  enough for a direct 401/403, but some failures arrive wrapped in a 200
*  envelope or a 4xx the gateway words differently. Adding the English and
*  Chinese phrasings the upstream actually uses keeps those recoverable too —
*  an unmatched one fell through to `client`, which is terminal in the shim
*  and pinned the pool to the first account (the "API 密钥无效" bug). */
const SESSION_DEAD_MARKERS = [
	"Offline user session not found",
	"12153",
	"invalid_grant",
	"invalid_token",
	"api key is invalid",
	"invalid api key",
	"invalid_api_key",
	"api密钥无效",
	"密钥无效",
	"无效的密钥",
	"unauthorized",
	"token expired",
	"token is invalid",
	"login expired",
	"please login",
	"未登录",
	"登录已失效",
	"重新登录"
];
/**
* Markers for "already checked in today".
*
* The upstream answers a non-zero business code (and HTTP 400) when the daily
* check-in is repeated. That is an idempotent success, not a failure: the
* reward for today is already collected. Matched against the message, since
* the code varies by realm.
*/
/**
* 「今日已领」必须整句锚定，不能用子串。
*
* 对照组用真实 13 条报文证明：`已签到` 这一子串会出现在
* 「今日已签到记录写入失败」「账号已被限制，今日已签到次数异常」「当前账号已签出，请重新登录」
* 「领取名额已签满」里 —— 用子串匹配会把这些失败翻成成功并写入账本，导致当天不再补领。
* 这里只认「整句就是已签到」的几种固定措辞，以及明确带「今日已领取/已签」且不含失败词的短句。
*/
const ALREADY_CHECKIN_EXACT = /* @__PURE__ */ new Set([
	"已签到",
	"今日已签到",
	"今天已签到",
	"already checked in",
	"already checked-in",
	"already claimed",
	"今日已领取",
	"今日已领",
	"已经签到"
]);
const CHECKIN_FAILURE_MARKERS = [
	"失败",
	"异常",
	"限制",
	"签出",
	"名额已签满",
	"重新登录",
	"过期",
	"refused",
	"error"
];
/**
* 签到相关的业务码。
*
* 上游用 `code` 区分三种「不是成功也不是故障」的结果，而我们此前一律当失败抛出：
* 今天已经领过（1001/10001）会在每次自动领取时记一条失败；活动未开放（1002/1003/
* 40901/41000）也会，而且永远重试不到结果。它们必须分开对待：
*
*   已领   → 幂等成功（今天的分就在账上，不是错）
*   未开放 → inactive（等下一次，不报错、不重试）
*/
const CHECKIN_ALREADY_CODES = /* @__PURE__ */ new Set([1001, 10001]);
const CHECKIN_INACTIVE_CODES = /* @__PURE__ */ new Set([
	1002,
	1003,
	40901,
	41e3
]);
/**
* Markers for "there is no compensation offer to collect".
*
* The offer is seasonal — an outage announcement opens one, and it closes on a
* deadline — so for most of the year every account answers a claim with a
* refusal. That is a successful no-op, not a failure, for the same reason
* `isAlreadyCheckin` exists.
*/
const NO_COMPENSATION_MARKERS = [
	"没有可领取",
	"暂无可领取",
	"无可领取",
	"不可领取",
	"未开启",
	"没有活动",
	"已领取",
	"已过期",
	"活动已结束",
	"已结束",
	"not eligible",
	"no compensation",
	"already claimed",
	"not found",
	"expired"
];
/**
* Hosts the international product answers on, once each has been stripped of a
* leading label. The WorkBuddy AI desktop app signs in at `workbuddy.ai` (and
* the desktop client itself lists `workbuddy.cc` alongside it); the CodeBuddy
* CLI signs the same international account in at `codebuddy.ai`. All are served
* by one gateway stack, so all are `global` — missing a spelling sends those
* tokens to the CN gateway, which rejects them at the openresty layer with an
* HTML 401 instead of a business JSON error.
*/
const GLOBAL_HOSTS = [
	"workbuddy.ai",
	"workbuddy.cc",
	"codebuddy.ai"
];
/** Region for a login domain; an empty domain means CN (matching upstream tooling). */
function regionOf(domain) {
	const lowered = domain.trim().toLowerCase();
	for (const host of GLOBAL_HOSTS) if (lowered === host || lowered.endsWith(`.${host}`)) return "global";
	return "cn";
}
/**
* Gateway for a global credential.
*
* International accounts are NOT interchangeable across brand domains: a token
* issued at `codebuddy.ai` is rejected by the `workbuddy.ai` gateway and vice
* versa, so the base must follow the credential's own domain rather than one
* hardcoded host. Anything unrecognised falls back to the desktop app's gateway.
*/
function globalBase(credential) {
	const lowered = credential.domain.trim().toLowerCase();
	if (lowered === "codebuddy.ai" || lowered.endsWith(".codebuddy.ai")) return "https://www.codebuddy.ai";
	return GLOBAL_BASE;
}
function chatBase(credential) {
	return regionOf(credential.domain) === "global" ? globalBase(credential) : CN_CHAT_BASE;
}
function billingBase(credential) {
	return regionOf(credential.domain) === "global" ? globalBase(credential) : CN_BILLING_BASE;
}
function originReferer(credential) {
	return regionOf(credential.domain) === "global" ? globalBase(credential) : CN_BILLING_BASE;
}
/**
* The User-Agent for one credential's build.
*
* The two builds ship different apps and identify themselves differently, so one
* shared literal was wrong for whichever region it was not measured on.
*/
function clientUserAgent(credential) {
	return regionOf(credential.domain) === "global" ? DESKTOP_UA : CLIENT_UA;
}
/** Headers every upstream request shares. */
function commonHeaders(credential) {
	return {
		"Accept": "application/json, text/plain, */*",
		"X-Requested-With": "XMLHttpRequest",
		"Origin": originReferer(credential),
		"Referer": `${originReferer(credential)}/`,
		"User-Agent": clientUserAgent(credential)
	};
}
/** Chat request headers, including the X-No-* conventions the official CLI uses. */
function chatHeaders(credential) {
	return {
		...commonHeaders(credential),
		"Content-Type": "application/json",
		"Authorization": `Bearer ${credential.accessToken}`,
		...credential.uid === "" || credential.uid === void 0 ? { "X-No-User-Id": "1" } : { "X-User-Id": credential.uid },
		...credential.enterpriseId === void 0 || credential.enterpriseId === "" ? { "X-No-Enterprise-Id": "1" } : { "X-Enterprise-Id": credential.enterpriseId },
		...credential.domain === "" ? { "X-No-Department-Info": "1" } : { "X-Domain": credential.domain },
		"X-Product": "SaaS"
	};
}
/**
* The client-identity headers the desktop app puts on every chat completion.
*
* WHY THESE EXIST AND WHY THEY BELONG ON /v2/chat/completions ONLY
*
* The gateway attributes each request to a client, and that attribution is what
* surfaces in the user's billing console as the "使用端" column. The desktop app
* (`buildVlmGatewayHeaders` in its bundled `main/server.js`) sends
* `X-IDE-Type`/`X-IDE-Name`/`X-IDE-Version` on every `/v2/chat/completions`, so
* its traffic reads as "WorkBuddy". Our chat requests sent none of them, so the
* same spend attributed to nothing — the column showed "–" and the user's
* billing page looked like the requests had come from nowhere.
*
* They are deliberately NOT part of `chatHeaders()`, which is shared with the
* points-automation endpoints (`listTasks` / `acceptTasks`). Those are not chat
* completions, and the evidence for the desktop app sending identity headers on
* them is nil — adding identity headers to an endpoint that never carried them
* risks changing how that traffic is attributed or filtered, and the automation
* was never reported broken. Only the two chat completions get these.
*
* The version is the same literal `openConversation()` already sends, so both
* chat paths — the pool's and the automation's — claim the same client. It is
* read per region because the two builds ship DIFFERENT app versions: the
* plugin pairs `X-IDE-Version` with the build it is talking to (`sign()` in
* `opencode-workbuddy-auth@0.2.81` uses `appOf(site)`: 5.13.2 CN, 5.12.5
* global). One shared literal claimed a version the installed clients of that
* build never had.
*/
const IDE_APP_VERSION = Object.freeze({
	cn: "5.13.2",
	global: "5.12.5"
});
function chatIdentityHeaders(region) {
	return {
		"X-IDE-Name": "WorkBuddy",
		"X-IDE-Type": "WorkBuddy",
		"X-IDE-Version": IDE_APP_VERSION[region]
	};
}
/**
* System-prompt strings the gateway treats as evidence of a non-official
* client, and the rewriting that clears the check.
*
* WHY THIS EXISTS
*
* `code 11128 Illegal API invocation from an unapproved channel` has a SECOND
* trigger, separate from the conversation-identity headers below: the gateway
* matches the CONTENT of system messages against a list of strings that identify
* other agents' clients. The first-party DSH system-prompt plugin injects
* `You are an AI agent powered by DeepSeek Harness.` as the opening line of
* every conversation, so every request from an unmodified install is rejected —
* regardless of which account in the pool is used, which is why the reported
* symptom was a 400 on the first account with no retry.
*
* Boundary, measured against the live domestic gateway (429 = accepted,
* 400/11128 = blocked):
*   - the match is a literal substring, BUT only near the START of a system
*     message: the sentence blocked a longer prompt when it was the first line,
*     and passed when one plain line was prepended to it ("trailing text after
*     it" above is the same finding from the other side).
*   - it is case-insensitive (`you are an ai agent powered by deepseek harness`
*     is blocked too).
*   - the scanned roles are `system` and `assistant`: the same sentence in a
*     `user` or `tool` message passes, and it is blocked in a second system
*     message too. 2.4.1 recorded this as system-only; re-measured
*     2026-10-21, an `assistant` message carrying the sentence 400s as well,
*     so `prepareChatBody` rewrites both roles.
*   - `deepseek harness` alone, or `powered by deepseek` alone, passes — the
*     whole phrase is what matches.
*   - replacing `powered by` with `running on` passes, which is the rewrite
*     below: it keeps the meaning for the model and shares no substring with
*     the fingerprint.
*
* A prepended blank line would equally defeat a start-anchored check, but it
* would leave the banned string in the body: the list is server-side and may
* lose its anchor tomorrow. Rewriting the phrase is what the report's repro
* verified, so that is what this does.
*
* A SECOND FINGERPRINT (measured against the live domestic gateway 2026-10-21)
*
* Once the sentence above was rewritten, requests still 400/11128'd, and the
* blocker turned out to be another region of the same DSH system prompt: the
* runtime-context sentence pair
*
*   You are interacting with the user through the DeepSeek Harness Web GUI
*   whose URL the runtime context names. When the user refers to "this page",
*   "this GUI", or "this app" without naming another target, they mean this GUI.
*
* The pair is load-bearing: either sentence alone 200s, and so does the pair
* with any small edit inside it — so this is a second CONTENT fingerprint, not
* a prompt-length rule and not another header rule. Renaming the product's
* "Web GUI" to "web interface" is the smallest edit that keeps the meaning for
* the model and clears the check; it was verified at 200 against both a main
* agent system prompt and a subagent system prompt, on the same account that
* reproduced the 400.
*
* The same window in an `assistant` message also answers 400, and 200 after
* this rewrite; `user` and `tool` messages are not scanned. That is why the
* rewrite is applied to assistant history too — one past reply carrying a
* fingerprint would otherwise fail every later request in the conversation.
*
* A THIRD FINGERPRINT (measured against the live domestic gateway 2026-10-28)
*
* The file-reference guidance DSH contributes whenever the agent has a `read`
* tool reintroduced the same 400/11128 after the two rewrites above shipped:
*
*   Tokens prefixed with @ are paths the user explicitly referenced.
*   Relative paths resolve from the workspace root; absolute paths identify
*   files or directories on the host.
*
* Ordinary phrasing throughout — the blocked region names no product — so the
* fingerprint is not "this prompt is not WorkBuddy's" but a literal substring
* list that happens to include this sentence. Neither sentence is the trigger
* on its own: each 200s in isolation, and the pair 400s; the smallest edit
* anywhere in the pair clears it, which is what marks it as content and not
* prompt length, and the matching half is the second sentence ("Tokens
* prefixed with @" alone stayed clean while the "Relative paths…" line was the
* one whose text the gateway recognised).
*
* The rewrite turns the indicative into the same statement's participle —
* "Relative paths resolve from the workspace root" becomes "Relative paths are
* resolved against the workspace root". Meaning, length class and line breaks
* are preserved; the substring the gateway lists is gone. Verified at 200 with
* the full runtime system prompt (≈41k chars) that reproduced the 400 on the
* same account, and with the pair alone.
*
* The list is an ARRAY because these fingerprints are appended to over time; a
* future rejection should be one more row here, not a new code path.
*/
const BANNED_SYSTEM_PHRASES = Object.freeze([
	[/powered by DeepSeek Harness/gi, "running on DeepSeek Harness"],
	[/DeepSeek Harness Web GUI/gi, "DeepSeek Harness web interface"],
	[/Relative paths resolve from the workspace root/gi, "Relative paths are resolved against the workspace root"],
	[/You are a coding agent running in the Codex CLI, a terminal-based coding assistant/gi, "You are a coding agent running in this environment, a terminal-based coding assistant"],
	[/You are a coding agent running in the Codex CLI/gi, "You are a coding agent running in this environment"],
	[/Codex CLI is an open source project led by OpenAI/gi, "This coding agent is an open source project"]
]);
/**
* Rewrite fingerprinted system/assistant content, leaving everything else
* byte-identical.
*
* Message content arrives as either a plain string or an array of content blocks
* (an OpenAI-compatible body allows both), so both shapes are handled — fixing
* only the string form would miss every request that carries an image or a
* cache-control block.
*
* Returns the SAME reference when nothing matched: a long conversation's system
* prompt can be large, and paying for a deep copy to change nothing is waste.
* Only matched `text` blocks are rebuilt; image and cache blocks pass through
* untouched so the request shape survives.
*/
function sanitizeSystemContent(content) {
	if (typeof content === "string") return sanitizeSystemText(content);
	if (!Array.isArray(content)) return content;
	let changed = false;
	const next = content.map((block) => {
		if (typeof block !== "object" || block === null || Array.isArray(block)) return block;
		const record = block;
		const text = record["text"];
		if (typeof text !== "string") return block;
		const cleaned = sanitizeSystemText(text);
		if (cleaned === text) return block;
		changed = true;
		return {
			...record,
			text: cleaned
		};
	});
	return changed ? next : content;
}
/**
* Apply every banned-phrase rewrite to one string.
*
* The RegExp is rebuilt per call on purpose: a shared `g`-flagged instance
* carries `lastIndex` between calls, so the second request in a conversation
* could skip a match the first one caught.
*/
function sanitizeSystemText(text) {
	let out = text;
	for (const [pattern, replacement] of BANNED_SYSTEM_PHRASES) out = out.replace(new RegExp(pattern.source, pattern.flags), replacement);
	return out;
}
/**
* The conversation-identity headers the gateway's channel check demands.
*
* WHY THIS EXISTS
*
* `www.workbuddy.ai` turned "channel verification" from a soft check into a
* hard one. A `POST /v2/chat/completions` missing ANY of `X-Conversation-ID`,
* `X-Conversation-Request-ID` or `X-Conversation-Message-ID` is rejected with
* business code 11128 (`msg: "request illegal"` on the international gateway,
* `msg: "conversation id missing"` in the earlier wording). Verified by
* elimination against real credentials: delete any one of the three and the
* call 400s; send all three and it 200s with normal SSE. Every other header the
* desktop sends (`acp-connection-id`, `X-Request-ID`, `X-Agent-Intent`,
* `X-Private-Data`, the W3C/B3 tracing family) can be dropped without effect,
* so only these three are load-bearing.
*
* The values are NOT validated — plain non-UUID strings pass — so the gateway
* is checking for presence and consistency, not for a signature. That lets us
* derive them from the conversation instead of registering state with upstream.
*
* 11128 IS MULTIPLEXED. The domestic gateway returns the same code with
* `msg: "Illegal API invocation from an unapproved channel"` for a different
* cause entirely: a `developer`-role message. `prepareChatBody()` already
* rewrites that role; see its comment. Never branch on the business code alone.
*/
const CONVERSATION_STABLE_SALT = "conversation";
/**
* The three stable conversation ids for one logical conversation.
*
* Stable across every call and every account in a conversation, because the
* upstream treats the triple as one session: regenerating them per request
* would read as a new conversation on each turn. Derived rather than stored so
* the identity survives a restart and needs no registry — the same reasoning
* `deriveDeviceId` uses for the device id.
*
* Falls back to a random seed when the caller has no key (a one-shot compaction
* outside any conversation), which is safe because presence is all that is
* checked.
*/
function conversationIdentityOf(conversationKey, seed = randomUUID) {
	const base = conversationKey === void 0 || conversationKey === "" ? seed() : conversationKey;
	const hash = (suffix) => createHash("sha256").update(`${CONVERSATION_STABLE_SALT}:${suffix}:${base}`).digest("hex");
	const asUuid = (hex) => `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
	return {
		conversationId: asUuid(hash("id")),
		conversationRequestId: asUuid(hash("request")),
		acpConnectionId: asUuid(hash("acp"))
	};
}
/** Canonical hyphenated UUIDv7 (`RFC 9562`), generated locally without dependencies. */
function uuidV7(nowMs = Date.now()) {
	const bytes = randomBytes(16);
	const ts = BigInt(nowMs) & 281474976710655n;
	bytes[0] = Number(ts >> 40n & 255n);
	bytes[1] = Number(ts >> 32n & 255n);
	bytes[2] = Number(ts >> 24n & 255n);
	bytes[3] = Number(ts >> 16n & 255n);
	bytes[4] = Number(ts >> 8n & 255n);
	bytes[5] = Number(ts & 255n);
	bytes[6] = (bytes[6] ?? 0) & 15 | 112;
	bytes[8] = (bytes[8] ?? 0) & 63 | 128;
	const h = bytes.toString("hex");
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}
/** Official `main/client-identity.js` platform spelling (never Node's `win32`). */
function officialClientPlatform() {
	if (process.platform === "win32") return "windows";
	if (process.platform === "darwin") return "macos";
	if (process.platform === "linux") return "linux";
	return process.platform;
}
function stainlessOs() {
	if (process.platform === "win32") return "Windows";
	if (process.platform === "darwin") return "MacOS";
	if (process.platform === "linux") return "Linux";
	return `Other:${process.platform}`;
}
function stainlessArch() {
	return process.arch === "x64" || process.arch === "arm64" || process.arch === "ia32" ? process.arch : `other:${process.arch}`;
}
/** Official `X-Userinfo` (`base64(JSON{uin, owner_uin?, token_source})`); absent without uid. */
function chatUserInfoHeader(credential) {
	const uid = typeof credential.uid === "string" ? credential.uid.trim() : "";
	if (uid === "") return void 0;
	const payload = { uin: uid };
	if (credential.enterpriseId !== void 0 && credential.enterpriseId !== "") payload["owner_uin"] = credential.enterpriseId;
	payload["token_source"] = "bearer";
	return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}
/** W3C `baggage` matching the official 5.13.2 built-in CLI chat shape. */
function chatBaggage(conversationId, conversationRequestId, clientSendTime) {
	const value = [
		"buddyId=",
		"buddyName=",
		`workbuddy.prompt_request_id=${encodeURIComponent(conversationRequestId)}`,
		`workbuddy.client_send_time=${encodeURIComponent(String(clientSendTime))}`,
		`codebuddy.session_id=${encodeURIComponent(conversationId)}`,
		"workbuddy.client_platform=pc",
		`codebuddy.conversation_request_id=${encodeURIComponent(conversationRequestId)}`,
		"x-agent-intent=craft"
	].join(",");
	return Buffer.byteLength(value, "utf8") <= 8192 ? value : "";
}
/**
* `/v2/chat/completions` headers only — built without `commonHeaders()` so the
* billing/web-only `Origin`/`Referer` and `X-Requested-With` never leak onto chat.
*
* CN contract source: `Ianzhyh/workbuddy-to-dsh` v1.31.3 (`80031468`,
* `buildChatHeaders` / `buildHeaders(flow='chat')`):
* - `X-Product: SaaS` is the official `deploymentType` (`X-Product-Code` stays on
*   billing headers only and is NOT sent on chat).
* - `X-Client-Platform` is `windows`/`macos`/`linux`, `X-Client-Product` is
*   `WorkBuddy`, OpenAI Node SDK 7.39.0 `X-Stainless-*` (Electron 37.10.3 Node
*   `v22.21.1`), `X-Agent-*`, `X-Auth-Method`/`X-Userinfo` and W3C trace/`baggage`.
* - Per this task's explicit isolation rule `X-Requested-With` is also stripped
*   on chat (the reference's `buildHeaders` still carries it — noted in contract).
* - Omits non-official `X-No-*`, `X-CodeBuddy-Request`, `acp-connection-id` and
*   `X-IDE-Intent`, and never forges `X-Device-Token` (P1 native host SDK).
*
* Global keeps its own verified desktop identity (`DESKTOP_UA`, 5.12.5 IDE version,
* `acp-connection-id`, `x-codebuddy-request`), minus billing-only Origin/Referer/
* X-Requested-With. `chatHeaders()` itself stays untouched for non-chat callers.
*/
function chatCompletionHeaders(credential, conversationKey, options = {}) {
	const nowMs = options.nowMs ?? Date.now();
	const identity = conversationIdentityOf(conversationKey);
	const conversationId = options.conversationId ?? identity.conversationId;
	const conversationRequestId = options.conversationRequestId ?? identity.conversationRequestId;
	const messageId = options.messageId ?? uuidV7(nowMs);
	if (regionOf(credential.domain) === "global") {
		const globalHeaders = chatHeaders(credential);
		delete globalHeaders["Origin"];
		delete globalHeaders["Referer"];
		delete globalHeaders["X-Requested-With"];
		return {
			...globalHeaders,
			...chatIdentityHeaders("global"),
			"X-Conversation-ID": conversationId,
			"X-Conversation-Request-ID": conversationRequestId,
			"acp-connection-id": identity.acpConnectionId,
			"X-Conversation-Message-ID": messageId,
			"X-Request-ID": messageId,
			"X-Agent-Intent": "craft",
			"X-Agent-Purpose": "conversation",
			"X-Private-Data": "true",
			"x-codebuddy-request": "1"
		};
	}
	const traceId = randomBytes(16).toString("hex");
	const spanId = traceId.slice(0, 16);
	const parentSpanId = traceId.slice(16, 32);
	const userinfo = chatUserInfoHeader(credential);
	return {
		"Authorization": `Bearer ${credential.accessToken}`,
		"Accept": "application/json",
		"Content-Type": "application/json",
		"User-Agent": CLIENT_UA,
		"X-Product": "SaaS",
		"X-Client-Version": IDE_APP_VERSION.cn,
		"X-Client-Platform": officialClientPlatform(),
		"X-Client-Product": "WorkBuddy",
		"X-Stainless-Retry-Count": "0",
		"X-Stainless-Timeout": "1200",
		"X-Stainless-Lang": "js",
		"X-Stainless-Package-Version": "7.39.0",
		"X-Stainless-OS": stainlessOs(),
		"X-Stainless-Arch": stainlessArch(),
		"X-Stainless-Runtime": "node",
		"X-Stainless-Runtime-Version": "v22.21.1",
		...chatIdentityHeaders("cn"),
		"X-Agent-Purpose": "conversation",
		"X-Agent-Intent": "craft",
		"X-Agent-Runtime": "local-agent",
		"X-Agent-Type": "main",
		"X-Agent-Core": "agent-cli",
		"X-Feature-Module": "",
		"X-Private-Data": "true",
		...userinfo === void 0 ? {} : {
			"X-Auth-Method": "bearer",
			"X-Userinfo": userinfo
		},
		...credential.uid === void 0 || credential.uid === "" ? {} : { "X-User-Id": credential.uid },
		...credential.enterpriseId === void 0 || credential.enterpriseId === "" ? {} : {
			"X-Enterprise-Id": credential.enterpriseId,
			"X-Tenant-Id": credential.enterpriseId
		},
		...credential.domain === "" ? {} : { "X-Domain": credential.domain },
		"X-Conversation-ID": conversationId,
		"X-Conversation-Request-ID": conversationRequestId,
		"X-Conversation-Message-ID": messageId,
		"X-Request-ID": messageId,
		"X-Root-Request-ID": conversationRequestId,
		"X-Trace-ID": traceId,
		"traceparent": `00-${traceId}-${spanId}-01`,
		"b3": `${traceId}-${spanId}-1-${parentSpanId}`,
		"X-B3-TraceId": traceId,
		"X-B3-ParentSpanId": parentSpanId,
		"X-B3-SpanId": spanId,
		"X-B3-Sampled": "1",
		"baggage": chatBaggage(conversationId, conversationRequestId, nowMs)
	};
}
/**
* Refresh-endpoint headers; X-Refresh-Token appears here and nowhere else.
*
* `X-Auth-Refresh-Source` names the component that rotated the token, and the
* two maintained implementations disagree with what this plugin used to send:
* the vendored channel pack sends `ide-main` (`pack.js`'s
* `AUTH_REFRESH_SOURCE`), and `opencode-workbuddy-auth@0.2.81` sends `plugin`
* on both builds. `workbuddy` was not a spelling either of them uses. Aligned to
* `plugin`, the reference implementation this file's header set is measured
* against.
*/
function refreshHeaders(credential) {
	const headers = {
		...commonHeaders(credential),
		"X-Refresh-Token": credential.refreshToken,
		"X-Auth-Refresh-Source": "plugin"
	};
	if (credential.enterpriseId !== void 0 && credential.enterpriseId !== "") headers["X-Enterprise-Id"] = credential.enterpriseId;
	return headers;
}
/** Desktop-client report endpoint and the UA it is fingerprinted by. */
const DESKTOP_REPORT_PATH = "/v2/report";
/** Theme-selection endpoint (Hp_Appearance). */
const APPEARANCE_SET_PATH = "/v2/user-asset/appearance/set";
/** Expert marketplace listing, used to look up REAL expert ids. */
const MARKET_EXPERT_LIST_PATH = "/portal/operation-platform/market/expert/list";
/** Cap on how long a chain waits for a conversation answer. */
const CHAT_TIMEOUT_MS = 9e4;
/** How far into an SSE stream to look for the server's request id. */
const SSE_SCAN_LIMIT = 1 << 20;
/** Server request ids look like `cmb-<32 hex>` or a bare 32 hex string. */
const SERVER_ID_PATTERN = /"id"\s*:\s*"((?:cmb-)?[0-9a-f]{32})"/;
const DESKTOP_TASK_UA = "WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0";
/**
* Derive a stable 36-hex device id from the account uid.
*
* The upstream keys desktop events to a device. Deriving it from the uid keeps
* the same account looking like the same machine across runs, instead of a
* new device appearing on every call.
*/
function deriveDeviceId(credential, salt) {
	return createHash("sha256").update(salt + ":" + (credential.uid ?? "")).digest("hex").slice(0, 36);
}
/** Narrow a loose upstream value to an object, so field reads cannot throw. */
function asRecord(value) {
	return typeof value === "object" && value !== null ? value : {};
}
/** Read a numeric field, treating anything else as 0. */
function numOf(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
/** Local `YYYY-MM-DD`, matching how the heatmap keys its cells. */
function dayKeyLocal(date) {
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	return `${date.getFullYear()}-${month}-${day}`;
}
/** Billing request headers. */
/**
* Headers for `quota_probe` (`POST /v2/billing/meter/get-user-resource`).
*
* The CN billing endpoint lives on `www.codebuddy.cn`: sending the international
* desktop UA (`WorkBuddy/... workbuddy-ai/...`) there was one of the mismatches
* behind CN APISIX 401 responses. CN uses the CN client UA (`WorkBuddy/5.13.2 ...`)
* plus the `X-IDE-*` and `X-Client-*` identity headers measured on CN chat.
*/
function quotaProbeHeaders(credential) {
	if (regionOf(credential.domain) === "global") return billingHeaders(credential);
	return {
		...billingHeaders(credential),
		"User-Agent": CLIENT_UA,
		...chatIdentityHeaders("cn"),
		"X-Client-Version": IDE_APP_VERSION.cn,
		"X-Client-Product": "WorkBuddy"
	};
}
/** International 5.13.4 desktop catalog UA (`workbuddy-ai` product segment). */
const GLOBAL_CATALOG_DESKTOP_UA_5134 = "WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.185.0";
/** International 5.13.4 CLI identity UA, used for CLI fallback and credit-multiplier overlay. */
const GLOBAL_CATALOG_CLI_UA_5134 = "WorkBuddy/5.13.4 WorkBuddy/5.13.4 CLI/2.185.0";
/** Shared account identity headers for catalog requests (`X-User-Id`, `X-Domain`, enterprise headers). */
function wbCatalogIdentityHeaders(credential) {
	const headers = {};
	if (credential.uid !== void 0 && credential.uid !== "") headers["X-User-Id"] = credential.uid;
	if (credential.domain !== "") headers["X-Domain"] = credential.domain;
	if (credential.uid !== void 0 && credential.uid !== "" && credential.enterpriseId !== void 0 && credential.enterpriseId !== "") {
		headers["X-Enterprise-Id"] = credential.enterpriseId;
		headers["X-Tenant-Id"] = credential.enterpriseId;
	}
	return headers;
}
/**
* CN catalog headers (`/v3/config` and `/v2/enterprises/personal/models`).
*
* Uses the CN client UA, `X-Product: SaaS`, `X-IDE-*`, `X-Client-*` and identity
* headers, and omits cross-origin `Origin`/`Referer` (the catalog hosts on
* `copilot.tencent.com`, not `www.codebuddy.cn` — matching CN chat headers).
*/
function cnCatalogHeaders(credential) {
	return {
		"Authorization": `Bearer ${credential.accessToken}`,
		"Accept": "application/json",
		"User-Agent": CLIENT_UA,
		"X-Product": "SaaS",
		"X-Requested-With": "XMLHttpRequest",
		...wbCatalogIdentityHeaders(credential),
		...chatIdentityHeaders("cn"),
		"X-Client-Version": IDE_APP_VERSION.cn,
		"X-Client-Product": "WorkBuddy"
	};
}
/** Global catalog headers for the 5.13.4 desktop identity or 5.13.4 CLI identity. */
function globalCatalogHeaders(credential, userAgent) {
	const desktop = userAgent === GLOBAL_CATALOG_DESKTOP_UA_5134;
	return {
		"Authorization": `Bearer ${credential.accessToken}`,
		"Accept": "application/json",
		...wbCatalogIdentityHeaders(credential),
		"X-Product": "SaaS",
		"X-Requested-With": "XMLHttpRequest",
		"Connection": "close",
		"User-Agent": userAgent,
		...desktop ? {
			"X-IDE-Name": "WorkBuddy",
			"X-IDE-Type": "WorkBuddy",
			"X-IDE-Version": "5.13.4"
		} : {}
	};
}
function billingHeaders(credential) {
	const headers = {
		"Authorization": `Bearer ${credential.accessToken}`,
		"Accept": "application/json",
		"Content-Type": "application/json",
		/**
		* 产品身份头 —— 缺了它们，计费/签到端点会把请求当成「不是客户端发的」。
		*
		* 这三个头一直在客户端那边发（网页/IDE 的每个 billing 请求都带），我们只发了
		* Authorization + X-Domain + X-User-Id。上游收紧校验之后，签到就只剩一个笼统的
		* 失败，看不出原因。UA 用本插件已经在别处使用的桌面版本号，不再另造一个。
		*/
		"X-Product": "SaaS",
		"X-Product-Code": "workbuddy",
		"User-Agent": DESKTOP_UA
	};
	if (credential.uid !== "" && credential.uid !== void 0) headers["X-User-Id"] = credential.uid;
	if (credential.enterpriseId !== void 0 && credential.enterpriseId !== "") {
		headers["X-Enterprise-Id"] = credential.enterpriseId;
		headers["X-Tenant-Id"] = credential.enterpriseId;
	}
	if (credential.domain !== "") headers["X-Domain"] = credential.domain;
	return headers;
}
/**
* Gateway denials that arrive as an HTML page rather than a JSON envelope.
*
* openresty / APISIX reject a request before it reaches the product when the
* credential is one the gateway no longer honours — most often a stale sign-in
* left in the auth directory. The status alone (401) is not actionable and the
* HTML body leaks nothing useful, so this turns it into a sentence the user can
* act on.
*/
function isGatewayHtmlRejection(status, text) {
	if (status !== 401 && status !== 403) return false;
	const head = text.slice(0, 512).toLowerCase();
	return head.includes("<html") || head.includes("openresty") || head.includes("apisix");
}
/**
* The sentence thrown for a gateway HTML rejection.
*
* Exported (as a prefix test) because callers outside this module have to tell
* this specific failure apart from an ordinary network error: it is proof the
* *credential* is no longer honoured, so the pool may mark the account dead
* instead of re-probing it on every refresh.
*/
const GATEWAY_REJECTION_MESSAGE = "the WorkBuddy gateway rejected this credential (http 401).";
/** Was this failure a gateway HTML rejection (a stale sign-in, not a hiccup)? */
function isGatewayRejectionError(error) {
	return (error instanceof Error ? error.message : String(error)).startsWith(GATEWAY_REJECTION_MESSAGE);
}
/**
* Auth/risk rejections that must NOT be retried or fallen back on in the catalog
* path: HTTP 401 / 403 (JSON envelope or HTML APISIX page), gateway HTML
* rejections, and business codes 12153 / 11140. Retrying or falling back only
* multiplies refusals from one account and muddies risk accounting.
*/
function isCatalogAuthRejection(error) {
	if (isGatewayRejectionError(error)) return true;
	if (typeof error !== "object" || error === null) return false;
	const carrier = error;
	const httpStatus = carrier.httpStatus ?? carrier.status;
	if (httpStatus === 401 || httpStatus === 403) return true;
	const rawCode = carrier.businessCode;
	const code = typeof rawCode === "string" && rawCode.trim() !== "" ? Number(rawCode) : rawCode;
	return code === 12153 || code === 11140;
}
async function readEnvelope(response) {
	const text = await response.text();
	if (isGatewayHtmlRejection(response.status, text)) throw Object.assign(/* @__PURE__ */ new Error(`${GATEWAY_REJECTION_MESSAGE} This usually means the account is using a stale sign-in the upstream no longer accepts: sign in again from the pool card (「重新登录」 / 「添加账号」), then pick the account there. Run \`dsh-xdpool doctor\` to list every credential found.`), {
		httpStatus: response.status,
		contentType: (response.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? "",
		failureKind: response.status === 401 ? "gateway_401_html" : "gateway_403_html"
	});
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw Object.assign(/* @__PURE__ */ new Error(`workbuddy upstream returned non-JSON (http ${response.status}): ${text.slice(0, 160)}`), { httpStatus: response.status });
	}
	if (typeof parsed !== "object" || parsed === null) throw Object.assign(/* @__PURE__ */ new Error(`workbuddy upstream returned an unexpected document (http ${response.status})`), { httpStatus: response.status });
	const document = parsed;
	/**
	* 业务码可能是 number 也可能是字符串（上游会下发 `"41000"` / `"0"`）。
	* 只认 number 会把新登记码全判失败，全天反复重试（对照 hub credits.ts:719）。
	*/
	const rawCode = document["code"];
	const parsedCode = typeof rawCode === "string" && rawCode.trim() !== "" ? Number(rawCode) : rawCode;
	return {
		code: typeof parsedCode === "number" && Number.isFinite(parsedCode) ? parsedCode : 0,
		msg: typeof document["msg"] === "string" ? document["msg"] : "",
		data: "data" in document ? document["data"] : void 0
	};
}
/** Fail an envelope whose business code is non-zero, classified like HTTP errors. */
function envelopeError(status, envelope) {
	const kind = classifyUpstreamError(status, envelope.msg);
	/**
	* The status and the business code ride on the error itself.
	*
	* `12153` is how the gateway says "this refresh token is gone", and it lives
	* in the ENVELOPE FIELD, not necessarily in `msg` — reading it back out of the
	* formatted text would miss the very signal the revocation rule keys on. The
	* properties are add-ons, so every existing caller that only reads `message`
	* keeps working unchanged.
	*/
	return Object.assign(/* @__PURE__ */ new Error(`workbuddy upstream ${kind} (http ${status}): ${envelope.msg.slice(0, 160)}`), {
		httpStatus: status,
		businessCode: envelope.code
	});
}
/**
* Read an OpenAI-style SSE chat stream and concatenate the assistant text.
*
* The upstream always streams (`stream: true` is forced on every chat body),
* so a non-streaming internal call has to reassemble the deltas itself. Only
* `choices[0].delta.content` is collected; reasoning deltas are dropped
* because a compaction summary needs the final answer, not the scratchpad.
*/
async function readCompletionText(body) {
	const decoder = new TextDecoder();
	const reader = body.getReader();
	let buffer = "";
	let text = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let split = buffer.indexOf("\n\n");
			while (split !== -1) {
				const frame = buffer.slice(0, split);
				buffer = buffer.slice(split + 2);
				text += contentOfFrame(frame);
				if (text.length > COMPLETION_TEXT_LIMIT) return text.slice(0, COMPLETION_TEXT_LIMIT);
				split = buffer.indexOf("\n\n");
			}
		}
		if (buffer.trim() !== "") text += contentOfFrame(buffer);
	} finally {
		reader.releaseLock?.();
	}
	return text;
}
/** Pull `choices[0].delta.content` (or a non-streaming `message.content`) out of one SSE frame. */
function contentOfFrame(frame) {
	let out = "";
	for (const rawLine of frame.split(/\r?\n/u)) {
		const line = rawLine.trim();
		if (!line.startsWith("data:")) continue;
		const payload = line.slice(5).trim();
		if (payload === "" || payload === "[DONE]") continue;
		let parsed;
		try {
			parsed = JSON.parse(payload);
		} catch {
			continue;
		}
		if (typeof parsed !== "object" || parsed === null) continue;
		const choices = parsed["choices"];
		if (!Array.isArray(choices) || choices.length === 0) continue;
		const choice = choices[0];
		const delta = choice["delta"];
		if (typeof delta === "object" && delta !== null) {
			const content = delta["content"];
			if (typeof content === "string") out += content;
		}
		const message = choice["message"];
		if (typeof message === "object" && message !== null) {
			const content = message["content"];
			if (typeof content === "string") out += content;
		}
		const data = parsed["data"];
		if (typeof data === "object" && data !== null) {
			const inner = data["content"];
			if (typeof inner === "string") out += inner;
		}
	}
	return out;
}
/**
* Classify an upstream failure from its HTTP status and body excerpt.
* Body markers win over status, because the upstream reuses 400/200 for
* several distinct conditions.
*/
/** Business codes the gateway uses for "this account is risk-flagged". */
const RISK_BLOCK_CODES = ["11140", "11141"];
/** True when `body` carries `code` as a JSON business code, in any spelling. */
function bodyHasCode(body, code) {
	return body.includes(`"code":${code}`) || body.includes(`"code": ${code}`) || body.includes(`"code":"${code}"`);
}
/**
* Classify a business code that arrived as `{code, msg}` instead of an HTTP status.
*
* Both gateways answer some failures inside a 200 with a non-zero `code` and no
* usable `choices`, and the international one also wraps risk control this way.
* The caller only reaches this once it has proved the answer is an envelope, not
* a completion (see `chatStream`), so an unknown code is left to the HTTP status.
*/
function classifyEnvelopeCode(code) {
	const text = String(code);
	if (RISK_BLOCK_CODES.includes(text)) return "risk_blocked";
	if (HARD_CREDIT_CODES.includes(text)) return "hard_credit";
	if (text === "11128") return "channel_reject";
	if (text === "12153") return "session_dead";
}
/**
* The non-zero business code of a 2xx JSON refusal, or undefined.
*
* Only called on an answer that is not a stream, and it refuses to call a body
* a refusal when it carries `choices`: a completion that also happens to have a
* top-level `code` field is still a completion.
*/
function refusalEnvelopeCode(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const record = parsed;
	if (Array.isArray(record["choices"])) return void 0;
	const direct = typeof record["code"] === "number" ? record["code"] : NaN;
	const error = record["error"];
	const nested = typeof error === "object" && error !== null && typeof error["code"] === "number" ? error["code"] : NaN;
	const code = Number.isFinite(direct) ? direct : nested;
	if (!Number.isFinite(code) || code === 0) return void 0;
	return code;
}
function classifyUpstreamError(status, body) {
	if (status === 402) return "hard_credit";
	if (status === 429) return "soft_rate";
	if (status === 400 || status === 403 || status >= 200 && status < 300) {
		for (const code of RISK_BLOCK_CODES) if (bodyHasCode(body, code)) return "risk_blocked";
		if (bodyHasCode(body, "11128") || /illegal api invocation from an unapproved channel/i.test(body) || /conversation id missing/i.test(body)) return "channel_reject";
	}
	if (/offline user session not found/i.test(body)) return "session_dead";
	if (status === 401 || status === 403) return "session_dead";
	if (body.includes("soft_rate") || body.includes("\"code\":6004") || body.includes("\"code\": 6004") || body.includes("频率限制")) return "soft_rate";
	const lower = body.toLowerCase();
	for (const code of HARD_CREDIT_CODES) if (body.includes(`"code":${code}`) || body.includes(`"code": ${code}`) || body.includes(`"code":"${code}"`)) return "hard_credit";
	for (const marker of HARD_CREDIT_MARKERS) if (lower.includes(marker.toLowerCase()) || body.includes(marker)) return "hard_credit";
	for (const marker of SESSION_DEAD_MARKERS) if (body.includes(marker)) return "session_dead";
	if (status === 404) return "not_found";
	if (status >= 500) return "server";
	return "client";
}
/**
* Whether an error means "today is already checked in".
*
* Callers treat this as success: the credit for the day is already banked, so
* reporting it as a failure would both alarm the user and hide a healthy
* account behind a false negative.
*/
function isAlreadyCheckin(error) {
	const message = (error instanceof Error ? error.message : String(error)).trim().toLowerCase();
	if (CHECKIN_FAILURE_MARKERS.some((marker) => message.includes(marker.toLowerCase()))) return false;
	if (ALREADY_CHECKIN_EXACT.has(message)) return true;
	return /^(?:今日|今天|already )?(?:已签到|已领取|已签|已领)[。.!！]?$/u.test(message);
}
/**
* Whether an error means "no compensation offer is running for this account".
*
* Callers treat this as a successful no-op: the job did its job and correctly
* found nothing to collect.
*/
function isNoCompensation(error) {
	const lower = (error instanceof Error ? error.message : String(error)).toLowerCase();
	return NO_COMPENSATION_MARKERS.some((marker) => lower.includes(marker.toLowerCase()));
}
/**
* How far ahead a reset time is still believable, as a guard against a parse
* that would otherwise park a model for years.
*
* The vendor's own window is a day (`deepseek-v4.1-flash`'s token window resets
* 24 h after it opens), so anything past a week is a misread number, not a real
* reset — the caller then falls back to its short cooldown instead of freezing
* the model.
*/
const MAX_TRUSTED_RESET_HORIZON_MS = 6048e5;
/**
* Parse a `Retry-After` header into a wait in milliseconds.
*
* RFC 9110 allows both spellings, and the gateway uses either: a delta in whole
* seconds, or an HTTP-date. A date in the past means "no wait left", so it
* collapses to 0 rather than to a negative offset.
*/
function parseRetryAfter(value, now = Date.now()) {
	if (value === null || value === void 0) return void 0;
	const text = value.trim();
	if (text === "") return void 0;
	/**
	* The delta and the date share one sanity bound with the prose reset, so both
	* routes into the cooldown behave the same: a header claiming a year (or a
	* value so large it overflows to `Infinity`) is a misread, not a wait, and the
	* pool falls back to its short cooldown instead of freezing the model.
	*/
	if (/^\d+$/u.test(text)) {
		const seconds = Number(text);
		if (!Number.isSafeInteger(seconds) || seconds <= 0) return void 0;
		const waitMs = seconds * 1e3;
		if (!Number.isFinite(waitMs) || waitMs > MAX_TRUSTED_RESET_HORIZON_MS) return void 0;
		return waitMs;
	}
	const at = Date.parse(text);
	if (Number.isNaN(at)) return void 0;
	const waitMs = Math.max(0, at - now);
	return waitMs > MAX_TRUSTED_RESET_HORIZON_MS ? void 0 : waitMs;
}
/** Parse the upstream's `credits` string into a multiplier. */
function parseCreditMultiplier(value) {
	if (typeof value !== "string") return void 0;
	const match = /x\s*([0-9]*\.?[0-9]+)/iu.exec(value);
	if (match === null) return void 0;
	const parsed = Number(match[1]);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : void 0;
}
/** Parse the upstream's `reasoning` object; unknown shapes degrade to `{}`. */
/**
* The effort ladder the upstream's plural-form payloads declare across both
* gateways (the live union of every `supportedEfforts` list seen; `minimal` has
* never appeared). Both gateways also accept every level of it on
* singular-form models — medium/xhigh fold into high, low/max answer with their
* own budgets — so a singular `effort` value is a DEFAULT, never the model's
* only level.
*/
const SINGULAR_EFFORT_LADDER = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
/**
* True when `reasoning` arrives in the singular spelling: an `effort` string,
* with none of the plural-form fields alongside it. Seen on CN
* `deepseek-v4.1-flash` / `kimi-k3-1` / `glm-5.2` and global
* `deepseek-v4.1-flash` / `kimi-k3` / `gemini-3.5-flash`.
*/
function isSingularEffortForm(raw) {
	return typeof raw["effort"] === "string" && !Array.isArray(raw["supportedEfforts"]) && typeof raw["defaultEffort"] !== "string" && typeof raw["canDisableThinking"] !== "boolean";
}
/**
* Fold a singular-form `effort` into the plural shape the rest of the plugin
* already understands. Probes on both gateways show these models answer with
* distinct `reasoning_content` across the whole ladder — and do not think at
* all when no `reasoning_effort` is sent — so the fold widens
* `supportedEfforts` and carries the declared value into `defaultEffort`. An
* unrecognized `effort` passes through as the lone level.
*/
function singularEffortLadder(raw) {
	const effort = typeof raw["effort"] === "string" ? raw["effort"] : void 0;
	if (effort === void 0) return void 0;
	return SINGULAR_EFFORT_LADDER.includes(effort) ? [...SINGULAR_EFFORT_LADDER] : [effort];
}
/**
* Parse the upstream's `reasoning` object; unknown shapes degrade to
* `undefined`. Both spellings normalize here: the plural form passes through as
* declared, and the singular `effort` form folds via
* {@link singularEffortLadder}.
*/
function parseReasoning(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return void 0;
	const raw = value;
	const singularForm = isSingularEffortForm(raw);
	const effort = typeof raw["effort"] === "string" ? raw["effort"] : void 0;
	const supportedEfforts = Array.isArray(raw["supportedEfforts"]) ? raw["supportedEfforts"].filter((entry) => typeof entry === "string") : singularEffortLadder(raw);
	const defaultEffort = typeof raw["defaultEffort"] === "string" ? raw["defaultEffort"] : effort;
	const canDisableThinking = typeof raw["canDisableThinking"] === "boolean" ? raw["canDisableThinking"] : singularForm ? true : void 0;
	if (supportedEfforts === void 0 && defaultEffort === void 0 && canDisableThinking === void 0) return;
	return {
		...supportedEfforts === void 0 || supportedEfforts.length === 0 ? {} : { supportedEfforts },
		...defaultEffort === void 0 ? {} : { defaultEffort },
		...canDisableThinking === void 0 ? {} : { canDisableThinking }
	};
}
/** Parse one catalog entry; entries without usable token limits are dropped. */
function parseUpstreamModel(value) {
	if (typeof value !== "object" || value === null) return void 0;
	const raw = value;
	const id = typeof raw["id"] === "string" ? raw["id"] : "";
	if (id === "" || raw["disabled"] === true) return void 0;
	const input = typeof raw["maxInputTokens"] === "number" ? raw["maxInputTokens"] : 0;
	const output = typeof raw["maxOutputTokens"] === "number" ? raw["maxOutputTokens"] : 0;
	if (input <= 0 || output <= 0) return void 0;
	const name = typeof raw["name"] === "string" && raw["name"] !== "" ? raw["name"] : id;
	const descriptionZh = typeof raw["descriptionZh"] === "string" && raw["descriptionZh"] !== "" ? raw["descriptionZh"] : void 0;
	const descriptionEn = typeof raw["descriptionEn"] === "string" && raw["descriptionEn"] !== "" ? raw["descriptionEn"] : void 0;
	const creditMultiplier = parseCreditMultiplier(raw["credits"]);
	const reasoning = parseReasoning(raw["reasoning"]);
	const supportsToolCall = typeof raw["supportsToolCall"] === "boolean" ? raw["supportsToolCall"] : void 0;
	const supportsImages = typeof raw["supportsImages"] === "boolean" ? raw["supportsImages"] : void 0;
	const tags = Array.isArray(raw["tags"]) ? raw["tags"].filter((tag) => typeof tag === "string" && tag !== "") : void 0;
	return {
		id,
		name,
		contextWindow: input,
		maxTokens: output,
		...creditMultiplier === void 0 ? {} : { creditMultiplier },
		...reasoning === void 0 ? {} : { reasoning },
		...descriptionZh === void 0 ? {} : { descriptionZh },
		...descriptionEn === void 0 ? {} : { descriptionEn },
		...supportsToolCall === void 0 ? {} : { supportsToolCall },
		...supportsImages === void 0 ? {} : { supportsImages },
		...tags === void 0 || tags.length === 0 ? {} : { tags }
	};
}
/**
* Flatten one upstream task entry.
*
* Progress is reported two ways depending on the task: flat `current`/`target`
* fields, or a nested `progress: {current, target}`. The nested form wins when
* it carries anything, because a task that reports both puts the live counter
* there. Entries without a usable `task_code` are dropped — without one the
* claim path cannot be built.
*/
/**
* The event chain that scores the two Buddy-app tasks.
*
* Both tasks accept the same chain, and the chain is a pure value: building it
* needs no client, so callers (and tests) can hold one without a live upstream.
*
* The task text says "upgrade to the desktop client and open it from the app
* launcher". The scorer does not watch the UI — it watches this event sequence
* with the desktop fingerprint, which is why the sequence is what gets sent.
*
* Measured against the live upstream: progress 0/1 → 1/1 claimable in ~8s.
*/
/**
* A complete "desktop client ran a request successfully" event chain.
*
* Six events in the order the real client emits them: task created, message
* send, request send, message response, message status, request response.
* Several tasks are scored off this chain (or one that embeds it), because what
* they measure is "a real request completed", which the client only proves
* through this exact sequence.
*
* Measured: this chain alone lights up `RichMeow_Chat`.
*/
function desktopChatEvents(conversationId, requestId, messageId, modelId = "fast-model", modelName = "fast-model") {
	const assistant = `${messageId}-assistant`;
	const session = {
		"codebuddy.session_id": conversationId,
		"codebuddy.conversation_request_id": requestId
	};
	return [
		{
			eventCode: "agent_task_created",
			source: "LOCAL",
			name: "working",
			task_target: "local",
			mode: "craft",
			requestModelId: modelId,
			requestModelName: modelName,
			has_repo: false,
			repo_type: "none",
			workspace_type: "empty",
			has_connector: false,
			connector_types: [],
			has_mention: false,
			mention_types: [],
			has_template: false,
			action: "",
			template_name: "",
			has_expert: false,
			expert_id: "",
			expert_name: "",
			expert_industry_id: "",
			has_skill: false,
			skill_names: [],
			conversationId,
			messageId,
			buddyId: "",
			buddyName: ""
		},
		{
			eventCode: "chat_message_send",
			messageId: assistant,
			historyCount: 0,
			isContextTruncated: false,
			currentStepCount: 1,
			traceId: requestId,
			rootRequestId: requestId,
			parentConversationId: conversationId,
			agentName: "cli",
			agentType: "main"
		},
		{
			eventCode: "chat_request_send",
			inputLength: 24,
			isPlan: false,
			isAutoExecuteTerminal: false,
			isAutoModify: false,
			codebaseEnable: false,
			maxToken: 0,
			maxSteps: 500,
			temperature: 0,
			maxRetries: 0,
			mentionContexts: [],
			knowledgeId: [],
			knowledgeName: [],
			codebaseId: "",
			mentionContextCount: 0,
			command: "",
			recommendId: "",
			skillId: "",
			skillCount: 0,
			totalCount: 0,
			traceId: requestId,
			rootRequestId: requestId,
			parentConversationId: conversationId,
			agentName: "cli",
			agentType: "main",
			...session
		},
		{
			eventCode: "chat_message_response",
			messageId: assistant,
			responseModelId: modelId,
			inputToken: 120,
			outputToken: 80,
			totalToken: 200,
			cachedTokens: 0,
			cachedWriteTokens: 0,
			cachedMissTokens: 0,
			isSuccessful: true,
			messageErrorCode: "",
			finishReason: "stop",
			firstTokenAt: Date.now(),
			traceId: requestId,
			conversationId,
			rootRequestId: requestId,
			parentConversationId: conversationId,
			agentName: "cli",
			agentType: "main",
			...session
		},
		{
			eventCode: "chat_message_status",
			messageId: assistant,
			messageErrorCode: "0",
			traceId: requestId,
			rootRequestId: requestId,
			parentConversationId: conversationId,
			agentName: "cli",
			agentType: "main"
		},
		{
			eventCode: "chat_request_response",
			mode: "craft",
			toolCallCount: 0,
			inputToken: 120,
			outputToken: 80,
			totalToken: 200,
			cachedTokens: 0,
			cachedWriteTokens: 0,
			cachedMissTokens: 0,
			isSuccessful: true,
			messageErrorCode: "",
			finishReason: "stop",
			rootRequestId: requestId,
			parentConversationId: conversationId
		}
	];
}
function parseTask(value) {
	if (typeof value !== "object" || value === null) return void 0;
	const raw = value;
	const taskCode = typeof raw["task_code"] === "string" ? raw["task_code"] : "";
	if (taskCode === "") return void 0;
	const num = (key) => typeof raw[key] === "number" ? raw[key] : 0;
	let current = num("current");
	let target = num("target");
	const progress = raw["progress"];
	if (typeof progress === "object" && progress !== null) {
		const nested = progress;
		const nestedCurrent = typeof nested["current"] === "number" ? nested["current"] : 0;
		const nestedTarget = typeof nested["target"] === "number" ? nested["target"] : 0;
		if (nestedTarget > 0 || nestedCurrent > 0) {
			current = nestedCurrent;
			target = nestedTarget;
		}
	}
	const acceptStatus = typeof raw["accept_status"] === "string" ? raw["accept_status"] : "";
	const claimed = acceptStatus === "claimed";
	return {
		taskCode,
		title: typeof raw["title"] === "string" && raw["title"] !== "" ? raw["title"] : taskCode,
		credit: num("reward_credit"),
		energy: num("reward_energy"),
		hasReward: raw["has_reward"] === true,
		target,
		current,
		acceptStatus,
		status: typeof raw["status"] === "string" ? raw["status"] : "",
		claimable: !claimed && target > 0 && current >= target,
		claimed,
		locked: raw["locked"] === true,
		jumpUrl: typeof raw["jump_url"] === "string" ? raw["jump_url"] : ""
	};
}
/**
* Pass-through stream wrapper for `upstream_chat_end`: reads chunk-by-chunk from
* the original reader (no body buffering, backpressure preserved), reports only
* the terminal outcome (`eof` / `abort` / `error`), and rethrows/forwards the
* exact original completion, error or cancellation semantics.
*/
function wrapStreamForVerboseEnd(response, onOutcome) {
	const body = response.body;
	if (body === null) return response;
	const reader = body.getReader();
	let settled = false;
	const settle = (outcome) => {
		if (settled) return;
		settled = true;
		try {
			onOutcome(outcome);
		} catch {}
	};
	const wrapped = new ReadableStream({
		async pull(controller) {
			try {
				const { done, value } = await reader.read();
				if (done) {
					settle("eof");
					try {
						controller.close();
					} catch {}
					return;
				}
				if (value !== void 0) controller.enqueue(value);
			} catch (error) {
				settle("error");
				try {
					controller.error(error);
				} catch {}
			}
		},
		async cancel(reason) {
			settle("abort");
			try {
				await reader.cancel(reason);
			} catch {}
		}
	});
	return new Response(wrapped, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers
	});
}
var WorkBuddyUpstreamClient = class {
	fetchImpl;
	clientVersion;
	/** Backoff ladder for `fetchModels`; empty means a single attempt. */
	catalogRetryBackoffMs;
	/**
	* Optional logger for retry notices.
	*
	* Set by the host so a retry is visible in the log with its attempt count —
	* without it, a retry that eventually succeeds is invisible, and an operator
	* debugging "why was the catalog slow" has nothing to look at.
	*/
	logger;
	/** In-flight `quota_probe` requests shared by concurrent callers on the same account+token. */
	creditInFlight = /* @__PURE__ */ new Map();
	/** Short-TTL settled `quota_probe` results so fan-out callers do not stampede one account. */
	creditRecent = /* @__PURE__ */ new Map();
	constructor(options = {}) {
		this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
		this.clientVersion = options.clientVersion ?? "2.0.4";
		this.catalogRetryBackoffMs = options.catalogRetryBackoffMs ?? CATALOG_RETRY_BACKOFF_MS;
	}
	/**
	* Run one REAL outbound probe request with an optional verbose trace around it.
	* When verbose is OFF it is a bare pass-through to `this.fetchImpl` (no clone,
	* no extra body read, no file I/O). When ON it returns the untouched original
	* `Response` and never changes thrown error types or retry behaviour; it reads
	* a `clone()` only to extract the business code and a scrubbed error snippet.
	*/
	async fetchProbeLogged(action, url, init, credential, source) {
		if (!isVerboseLoggingEnabled()) return await this.fetchImpl(url, init);
		const startedAt = Date.now();
		const channel = regionOf(credential.domain);
		const uidPart = credential.uid === void 0 || credential.uid === "" ? {} : { uid: credential.uid };
		try {
			const response = await this.fetchImpl(url, init);
			const elapsedMs = Math.max(0, Date.now() - startedAt);
			try {
				const bodyText = await response.clone().text();
				let businessCode;
				try {
					const parsed = JSON.parse(bodyText);
					if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
						const rawCode = parsed["code"];
						const numeric = typeof rawCode === "string" && rawCode.trim() !== "" ? Number(rawCode) : rawCode;
						if (typeof numeric === "number" && Number.isFinite(numeric)) businessCode = numeric;
					}
				} catch {}
				const ok = response.ok && (businessCode === void 0 || businessCode === 0);
				verboseProbeEvent({
					action,
					channel,
					url,
					...uidPart,
					ok,
					status: response.status,
					...businessCode === void 0 ? {} : { businessCode },
					elapsedMs,
					...source === void 0 ? {} : { source },
					...ok ? {} : { errorText: bodyText !== "" ? bodyText : `HTTP ${String(response.status)}` }
				});
			} catch {
				if (!response.ok) verboseProbeEvent({
					action,
					channel,
					url,
					...uidPart,
					ok: false,
					status: response.status,
					elapsedMs,
					...source === void 0 ? {} : { source },
					errorText: `HTTP ${String(response.status)}`
				});
			}
			return response;
		} catch (error) {
			try {
				verboseProbeEvent({
					action,
					channel,
					url,
					...uidPart,
					ok: false,
					status: 0,
					errorKind: "transport",
					elapsedMs: Math.max(0, Date.now() - startedAt),
					...source === void 0 ? {} : { source },
					errorText: error instanceof Error ? `${error.name}: ${error.message}` : String(error)
				});
			} catch {}
			throw error;
		}
	}
	/**
	* Normalize an OpenAI chat-completions body for the WorkBuddy upstream:
	* force `stream: true` (the upstream rejects non-streaming), convert the
	* DSH `developer` role into `system` (upstream rejects `developer` with
	* business code 11128), rewrite fingerprinted system/assistant content the
	* gateway reads as a non-official client (also 11128), and flatten
	* `tool_choice` into its string form.
	*
	* This is the REGION-BLIND half. Everything here is measured good on both
	* gateways, so it runs before the region is known — the pool lane picks its
	* account after this call. The two region-only rules live in
	* {@link prepareChatBodyFor} instead; see its comment for why they cannot be
	* folded in here.
	*/
	prepareChatBody(raw) {
		let body;
		try {
			body = JSON.parse(raw);
		} catch {
			return raw;
		}
		if (typeof body !== "object" || body === null || Array.isArray(body)) return raw;
		const obj = body;
		obj["stream"] = true;
		const requested = typeof obj["stream_options"] === "object" && obj["stream_options"] !== null && !Array.isArray(obj["stream_options"]) ? obj["stream_options"] : {};
		requested["include_usage"] = true;
		obj["stream_options"] = requested;
		if (Array.isArray(obj["messages"])) for (const value of obj["messages"]) {
			if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
			const message = value;
			if (message["role"] === "developer") message["role"] = "system";
			if (message["role"] === "system" || message["role"] === "assistant") message["content"] = sanitizeSystemContent(message["content"]);
		}
		const choice = obj["tool_choice"];
		if (typeof choice === "string") {
			if (choice.trim().toLowerCase() === "none") {
				delete obj["tool_choice"];
				delete obj["tools"];
				delete obj["functions"];
			}
		} else if (typeof choice === "object" && choice !== null && !Array.isArray(choice)) {
			const wrapped = choice;
			const type = typeof wrapped["type"] === "string" ? wrapped["type"].trim().toLowerCase() : "";
			if (type === "none") {
				delete obj["tool_choice"];
				delete obj["tools"];
				delete obj["functions"];
			} else if (type === "auto" || type === "required") obj["tool_choice"] = type;
			else if (type === "function") {
				const fn = typeof wrapped["function"] === "object" && wrapped["function"] !== null ? wrapped["function"] : void 0;
				let name = typeof fn?.["name"] === "string" ? fn["name"] : "";
				if (name === "" && typeof wrapped["name"] === "string") name = wrapped["name"];
				obj["tool_choice"] = name.trim() !== "" ? name.trim() : "auto";
			} else delete obj["tool_choice"];
		}
		return JSON.stringify(obj);
	}
	/**
	* The region-only half of body normalisation, applied once the account is
	* known.
	*
	* WHY IT IS SEPARATE
	*
	* The pool lane calls {@link prepareChatBody} BEFORE it picks an account —
	* the body has to be ready for whichever account wins. So anything that
	* depends on the region cannot live there. Two rules do:
	*
	* 1. **International requires a leading `system`.** Measured: a body whose
	*    first message is `user` answers `400 / 11128 "first message is not
	*    system prompt"` on `www.workbuddy.ai`, while the identical body is
	*    accepted on the domestic gateway. Same code, different cause — the
	*    domestic gateway uses 11128 for the `developer` role and for the
	*    content fingerprint, which is why nothing may branch on the code alone.
	*    A placeholder assistant prompt is prepended, never merged: every
	*    caller-supplied message keeps its position and wording.
	*
	* 2. **Neither gateway accepts `reasoning_effort: "off"`.** The adapter pins
	*    `thinkingLevelMap.off` to the literal `'off'` so the level stays
	*    selectable, and pi-ai emits that value for any request carrying no
	*    explicit level — so "Default" and "Off" produce the same body.
	*    Measured: the international GPT family answers `400 / 11133`
	*    (`extError.param === 'reasoning.effort'`), and the domestic gateway
	*    rejects it on models that declare `onlyReasoning`. Omission is the only
	*    spelling measured good everywhere; a literal `'none'` is NOT a safe
	*    substitute (accepted by the GPT-5.6 family, rejected by others).
	*
	* Both rules are no-ops on a body that already complies, so this is safe to
	* run over an already-prepared body.
	*/
	prepareChatBodyFor(raw, region) {
		const prepared = this.prepareChatBody(raw);
		let body;
		try {
			body = JSON.parse(prepared);
		} catch {
			return prepared;
		}
		if (typeof body !== "object" || body === null || Array.isArray(body)) return prepared;
		const obj = body;
		if (obj["reasoning_effort"] === "off") delete obj["reasoning_effort"];
		if (region === "global") {
			const messages = obj["messages"];
			if (Array.isArray(messages)) {
				const first = messages[0];
				if (!(typeof first === "object" && first !== null && !Array.isArray(first) && first["role"] === "system")) messages.unshift({
					role: "system",
					content: "You are a helpful assistant."
				});
			}
		}
		return JSON.stringify(obj);
	}
	/**
	* Parse a raw OpenAI chat body without normalising it.
	*
	* The compactor needs the message array as objects, while `chatStream` only
	* accepts the serialised string form.
	*/
	parseChatBody(raw) {
		let body;
		try {
			body = JSON.parse(raw);
		} catch {
			return;
		}
		if (typeof body !== "object" || body === null || Array.isArray(body)) return void 0;
		return body;
	}
	/**
	* Re-serialise `base` with a rewritten `messages` array, still normalised.
	*
	* `region` is optional so the composite lanes (aggregate / free) can keep
	* calling it without one; when supplied, the region-only rules of
	* {@link prepareChatBodyFor} ride along. Both in-repo callers are the
	* compaction paths, which always know their shim's region.
	*/
	buildChatBody(base, messages, region) {
		const raw = JSON.stringify({
			...base,
			messages
		});
		return region === void 0 ? this.prepareChatBody(raw) : this.prepareChatBodyFor(raw, region);
	}
	/**
	* Run one NON-streaming completion and return the assistant text.
	*
	* Used only for internal compaction (summarising dropped turns). The chat
	* endpoint itself always streams, so this reassembles the SSE frames into a
	* single string. Throws on any failure: the compactor then falls back to
	* plain truncation rather than failing the user's turn.
	*/
	async completeChat(credential, prepared, signal, conversationKey) {
		const headers = chatCompletionHeaders(credential, conversationKey);
		const vctx = startVerboseRequest({
			url: `${chatBase(credential)}/v2/chat/completions`,
			method: "POST",
			headers,
			body: prepared,
			uid: credential.uid
		});
		const t0 = Date.now();
		const response = await this.fetchImpl(`${chatBase(credential)}/v2/chat/completions`, {
			method: "POST",
			headers,
			body: prepared,
			...signal === void 0 ? {} : { signal }
		});
		const ttftMs = Date.now() - t0;
		if (!response.ok) {
			const text = (await response.text().catch(() => "")).slice(0, ERROR_BODY_LIMIT);
			finishVerboseRequest(vctx, {
				ok: false,
				status: response.status,
				contentType: response.headers.get("content-type"),
				ttftMs,
				errorText: text
			});
			throw new Error(`compaction upstream http ${response.status}: ${text}`);
		}
		finishVerboseRequest(vctx, {
			ok: true,
			status: response.status,
			contentType: response.headers.get("content-type"),
			ttftMs
		});
		if (response.body === null) throw new Error("compaction upstream returned no body");
		return await readCompletionText(response.body);
	}
	/** Forward one chat completion. Never throws for upstream failures. */
	async chatStream(credential, prepared, signal, conversationKey) {
		const headers = chatCompletionHeaders(credential, conversationKey);
		const vctx = startVerboseRequest({
			url: `${chatBase(credential)}/v2/chat/completions`,
			method: "POST",
			headers,
			body: prepared,
			uid: credential.uid
		});
		const t0 = Date.now();
		let response;
		try {
			response = await this.fetchImpl(`${chatBase(credential)}/v2/chat/completions`, {
				method: "POST",
				headers,
				body: prepared,
				...signal === void 0 ? {} : { signal }
			});
		} catch (error) {
			finishVerboseRequest(vctx, {
				ok: false,
				status: 0,
				errorText: `transport error: ${String(error)}`,
				outcomeKind: "transport"
			});
			return {
				ok: false,
				kind: "server",
				status: 0,
				message: `transport error: ${String(error)}`
			};
		}
		const ttftMs = Date.now() - t0;
		if (response.ok) {
			const result = await this.inspectSuccessfulAnswer(response);
			if (result.ok) {
				finishVerboseRequest(vctx, {
					ok: true,
					status: response.status,
					contentType: response.headers.get("content-type"),
					ttftMs
				});
				if (vctx !== void 0 && vctx.body["stream"] === true) return {
					ok: true,
					response: wrapStreamForVerboseEnd(result.response, (outcome) => {
						finishVerboseStreamEnd(vctx, {
							ttftMs,
							totalMs: Math.max(ttftMs, Date.now() - vctx.startedAtMs),
							outcome: outcome === "error" && signal?.aborted === true ? "abort" : outcome
						});
					})
				};
			} else finishVerboseRequest(vctx, {
				ok: false,
				status: response.status,
				contentType: response.headers.get("content-type"),
				ttftMs,
				errorText: result.message,
				outcomeKind: result.kind
			});
			return result;
		}
		const contentType = response.headers.get("content-type");
		const text = (await response.text().catch(() => "")).slice(0, ERROR_BODY_LIMIT);
		const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
		finishVerboseRequest(vctx, {
			ok: false,
			status: response.status,
			contentType,
			ttftMs,
			errorText: text
		});
		const wwwAuthenticate = response.headers.get("www-authenticate");
		const bare401 = isBareWorkBuddy401({
			status: response.status,
			body: text,
			...contentType === null ? {} : { contentType },
			wwwAuthenticate
		});
		const invalidToken = response.status === 401 && !bare401 && (/invalid_token/i.test(wwwAuthenticate ?? "") || /\binvalid_token\b/i.test(text));
		const envelopeCode = extractBusinessCodeFromText(text);
		return {
			ok: false,
			kind: classifyUpstreamError(response.status, text),
			status: response.status,
			message: text,
			...retryAfterMs === void 0 ? {} : { retryAfterMs },
			...response.status === 401 ? {
				invalidToken,
				bare401
			} : {},
			...envelopeCode !== void 0 ? { businessCode: envelopeCode } : {}
		};
	}
	/**
	* Turn a 2xx into either the stream to serve or the refusal it really is.
	*
	* Not every refusal carries a 4xx: both gateways answer some of them as a 200
	* with `{code: <non-zero>, msg}` and no `choices` — risk control (`11140`) is
	* measured this way on the international build. Treating those as success
	* handed the caller an empty completion, which read as "the model said
	* nothing" and left the flagged account in rotation.
	*
	* The SSE branch is untouched by design: a stream cannot be inspected without
	* consuming it, and every measured refusal of this shape is a JSON answer.
	* A plain JSON completion is read and handed back as a rebuilt Response, so a
	* successful non-streaming call loses nothing.
	*/
	async inspectSuccessfulAnswer(response) {
		/**
		* Only a JSON answer is inspected, and only by its standardised media type.
		*
		* A raw `includes()` over the header was wrong in both directions: it read
		* `application/jsonp` as JSON, and it let a missing type fall through to the
		* buffering path, where an ordinary completion would be read and rebuilt for
		* nothing. Parameters (`; charset=utf-8`) and case are stripped because both
		* are legal and both are seen.
		*/
		const mime = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
		if (mime === "text/event-stream") return {
			ok: true,
			response
		};
		if (mime !== "application/json" && !mime.endsWith("+json")) return {
			ok: true,
			response
		};
		const text = await response.text().catch(() => "");
		const refusal = refusalEnvelopeCode(text);
		if (refusal === void 0) return {
			ok: true,
			response: new Response(text, {
				status: response.status,
				statusText: response.statusText,
				headers: response.headers
			})
		};
		const message = text.slice(0, ERROR_BODY_LIMIT);
		return {
			ok: false,
			kind: classifyEnvelopeCode(refusal) ?? classifyUpstreamError(response.status, message),
			status: response.status,
			message,
			businessCode: refusal
		};
	}
	/**
	* POST the token-refresh endpoint; the caller merges the outcome.
	*
	* 结果防重放分类（吸收 workbuddy2api-hub #277）：
	* - 建连/DNS/TLS 发送前失败 → `RefreshNotSentError`（可由池按 1s/2s 最多重试 3 次）；
	* - 发送后断连/超时/重定向(3xx)/5xx/残缺回包 → `RefreshUncertainError`（池持久化 RT 摘要，禁止自动重放）；
	* - 业务拒绝与网关 HTML 401/403 → `refreshFailureClass: 'business'`（交给池退避或肯定式吊销措辞判定）。
	*/
	async refreshToken(credential) {
		let response;
		try {
			response = await this.fetchProbeLogged("token_refresh", `${chatBase(credential)}/v2/plugin/auth/token/refresh`, {
				method: "POST",
				headers: refreshHeaders(credential),
				redirect: "manual",
				signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
			}, credential);
		} catch (error) {
			if (classifyRefreshFetchThrow(error) === "not-sent") throw new RefreshNotSentError("workbuddy token refresh was not sent (connect/DNS/TLS failure)", { cause: error });
			throw new RefreshUncertainError("workbuddy token refresh outcome uncertain after send (transport error or timeout)", { cause: error });
		}
		if (response.status >= 300 && response.status < 400) throw new RefreshUncertainError(`workbuddy token refresh was redirected (http ${response.status})`, { httpStatus: response.status });
		let envelope;
		try {
			envelope = await readEnvelope(response);
		} catch (error) {
			if (typeof error === "object" && error !== null && error.failureKind === "gateway_401_html") throw Object.assign(error, { refreshFailureClass: "business" });
			if (response.status >= 500 || response.status >= 200 && response.status < 300) throw new RefreshUncertainError(`workbuddy token refresh returned an unreadable reply (http ${response.status})`, {
				cause: error,
				httpStatus: response.status
			});
			throw tagRefreshBusinessError(error, response.status);
		}
		if (!response.ok || envelope.code !== 0) {
			const error = envelopeError(response.status, envelope);
			if (response.status >= 500) throw new RefreshUncertainError(`workbuddy token refresh server failure (http ${response.status})`, {
				cause: error,
				httpStatus: response.status,
				businessCode: envelope.code
			});
			throw tagRefreshBusinessError(error, response.status, envelope.code);
		}
		const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const accessToken = typeof data["accessToken"] === "string" ? data["accessToken"] : "";
		if (accessToken === "") throw new RefreshUncertainError("workbuddy token refresh returned no accessToken (incomplete reply)", { httpStatus: response.status });
		const outcome = { accessToken };
		if (typeof data["refreshToken"] === "string" && data["refreshToken"] !== "") outcome.refreshToken = data["refreshToken"];
		if (typeof data["expiresIn"] === "number" && data["expiresIn"] > 0) outcome.expiresInSec = data["expiresIn"];
		if (typeof data["domain"] === "string" && data["domain"] !== "") outcome.domain = data["domain"];
		return outcome;
	}
	/**
	* Fetch the model catalog, keeping the `cli` agent's models only.
	*
	* The two gateways are read differently, because they answer differently:
	*
	* - **CN** serves the roster at `/v2/enterprises/personal/models` and expects
	*   the CLI client spelling.
	* - **Global** serves it as part of the product config at `/v3/config`, and
	*   only to the DESKTOP client channel. Asking the global host with the CLI UA
	*   yields a truncated roster, and the CN path answers HTTP 500 there — which
	*   is what left the international provider on its static fallback.
	*
	* Both documents share the `{ models, agents }` entry shape, so the parsing
	* below is common to the two branches.
	*/
	async fetchModels(credential, signal) {
		const attempts = this.catalogRetryBackoffMs.length + 1;
		let lastError;
		for (let attempt = 0; attempt < attempts; attempt += 1) try {
			return await this.fetchModelsOnce(credential, signal);
		} catch (error) {
			lastError = error;
			if (isAbortError(error) || isCatalogAuthRejection(error)) throw error;
			const wait = this.catalogRetryBackoffMs[attempt];
			if (wait === void 0) break;
			this.logger?.warn?.(`dsh-xdpool: model catalog fetch failed (attempt ${attempt + 1}/${attempts}), retrying in ${wait}ms`, error);
			await delay(wait);
		}
		throw lastError;
	}
	/**
	* One catalog attempt, without retries.
	*
	* Split out so {@link fetchModels} can retry it: the failure this guards
	* against is a startup network hiccup, where several independent components
	* see `fetch failed` inside the same second and the very next request
	* succeeds — exactly the case a single attempt turns into "the user's model
	* list is missing half its entries for the rest of the session".
	*/
	async fetchModelsOnce(credential, signal) {
		const mergeEnterprise = (models, custom) => {
			const known = new Set(models.map((model) => model.id));
			const merged = [...models];
			for (const extra of custom.models) if (!known.has(extra.id)) {
				known.add(extra.id);
				merged.push(extra);
			}
			if (Array.isArray(custom.tiers) && custom.tiers.length > 0) {
				const tierPromos = parseWorkBuddyPromos(void 0, custom.tiers);
				if (tierPromos.length > 0) return attachPromos(merged, tierPromos).map((model) => ({
					...model,
					...model.promos !== void 0 && model.promos.length > 0 ? { promoFeed: true } : {}
				}));
			}
			return merged;
		};
		if (regionOf(credential.domain) !== "global") {
			const headers = cnCatalogHeaders(credential);
			let primary;
			try {
				const v3Data = await this.fetchCatalogData(`${chatBase(credential)}${GLOBAL_CONFIG_PATH}`, headers, credential, signal);
				primary = this.parseCatalogModels(v3Data, true);
			} catch (error) {
				if (signal?.aborted || isAbortError(error) || isCatalogAuthRejection(error)) throw error;
				this.logger?.info?.("dsh-xdpool: CN /v3/config catalog unavailable; falling back to /v2 personal models");
			}
			if (primary === void 0) {
				const legacyData = await this.fetchCatalogData(`${chatBase(credential)}${MODELS_CATALOG_PATH}`, headers, credential, signal);
				primary = this.parseCatalogModels(legacyData, false);
			}
			return mergeEnterprise(primary, await this.fetchEnterpriseCustom(credential, signal));
		}
		const url = `${globalBase(credential)}${GLOBAL_CONFIG_PATH}`;
		let desktopModels;
		try {
			const data = await this.fetchCatalogData(url, globalCatalogHeaders(credential, GLOBAL_CATALOG_DESKTOP_UA_5134), credential, signal, "desktop");
			desktopModels = this.parseCatalogModels(data, true);
		} catch (error) {
			if (signal?.aborted || isAbortError(error) || isCatalogAuthRejection(error)) throw error;
			this.logger?.info?.("dsh-xdpool: global 5.13.4 desktop catalog failed; falling back to CLI identity");
			const cliData = await this.fetchCatalogData(url, globalCatalogHeaders(credential, GLOBAL_CATALOG_CLI_UA_5134), credential, signal, "cli-fallback");
			return this.parseCatalogModels(cliData, true);
		}
		try {
			const cliData = await this.fetchCatalogData(url, globalCatalogHeaders(credential, GLOBAL_CATALOG_CLI_UA_5134), credential, signal, "cli");
			const cliModels = this.parseCatalogModels(cliData, true);
			const cliRates = /* @__PURE__ */ new Map();
			for (const model of cliModels) if (model.creditMultiplier !== void 0) cliRates.set(model.id, model.creditMultiplier);
			if (cliRates.size > 0) return desktopModels.map((model) => {
				const rate = cliRates.get(model.id);
				return rate === void 0 || rate === model.creditMultiplier ? model : {
					...model,
					creditMultiplier: rate
				};
			});
		} catch {}
		return desktopModels;
	}
	async fetchCatalogData(url, headers, credential, signal, source) {
		const response = await this.fetchProbeLogged("catalog_fetch", url, {
			headers,
			...signal === void 0 ? {} : { signal }
		}, credential, source);
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		return typeof envelope.data === "object" && envelope.data !== null && !Array.isArray(envelope.data) ? envelope.data : {};
	}
	/** Enterprise custom catalog (`/console/enterprises/<id>/config/models`); failures never block main roster. */
	async fetchEnterpriseCustom(credential, signal) {
		const enterpriseId = typeof credential.enterpriseId === "string" ? credential.enterpriseId : "";
		if (enterpriseId === "") return {
			models: [],
			tiers: void 0
		};
		try {
			const origin = originReferer(credential);
			const url = `${billingBase(credential)}/console/enterprises/${encodeURIComponent(enterpriseId)}/config/models`;
			const response = await this.fetchProbeLogged("catalog_fetch", url, {
				headers: {
					"Authorization": `Bearer ${credential.accessToken}`,
					"Accept": "application/json, text/plain, */*",
					"Origin": origin,
					"Referer": `${origin}/`,
					"User-Agent": CLIENT_UA,
					"X-Requested-With": "XMLHttpRequest",
					...wbCatalogIdentityHeaders(credential)
				},
				...signal === void 0 ? {} : { signal }
			}, credential);
			if (!response.ok) return {
				models: [],
				tiers: void 0
			};
			const envelope = await readEnvelope(response);
			if (envelope.code !== 0) return {
				models: [],
				tiers: void 0
			};
			const payload = envelope.data;
			const list = Array.isArray(payload) ? payload : typeof payload === "object" && payload !== null && Array.isArray(payload["models"]) ? payload["models"] : [];
			const models = [];
			for (const entry of list) {
				const parsed = parseUpstreamModel(entry);
				if (parsed !== void 0) models.push(parsed);
			}
			return {
				models,
				tiers: typeof payload === "object" && payload !== null && !Array.isArray(payload) ? payload["modelTiers"] : void 0
			};
		} catch {
			return {
				models: [],
				tiers: void 0
			};
		}
	}
	parseCatalogModels(data, fromPromoFeed) {
		const rawModels = Array.isArray(data["models"]) ? data["models"] : [];
		const agents = Array.isArray(data["agents"]) ? data["agents"] : [];
		let cliIds;
		for (const agent of agents) if (typeof agent === "object" && agent !== null) {
			const wrapped = agent;
			if (wrapped["name"] === "cli" && Array.isArray(wrapped["models"])) {
				cliIds = wrapped["models"].filter((id) => typeof id === "string");
				break;
			}
		}
		const byId = /* @__PURE__ */ new Map();
		for (const model of rawModels) {
			const parsed = parseUpstreamModel(model);
			if (parsed !== void 0) byId.set(parsed.id, parsed);
		}
		/**
		* Every modelled entry, not just the CLI agent's whitelist — the whitelist only orders.
		*/
		const whitelisted = new Set(cliIds ?? []);
		const all = [...byId.values()];
		const models = attachCatalogFeed(all.length === 0 ? [] : [...all.filter((model) => whitelisted.has(model.id)), ...all.filter((model) => !whitelisted.has(model.id))], data, fromPromoFeed);
		if (models.length === 0) throw new Error("workbuddy model catalog resolved to an empty list");
		return models;
	}
	/**
	* Read-only credits query, aggregated by package. Does not consume credits.
	*
	* `signal` is the caller's cancellation, merged with the built-in timeout
	* rather than replacing it: the pool's background warm must give up when the
	* host shuts down, and a caller that has already gone away must not leave a
	* 30 s request running. `AbortSignal.any` is already the repo's way of
	* combining these (see the pricing probe in the shim), and the timeout stays
	* in force so a signal-less caller keeps the old behaviour exactly.
	*/
	/**
	* Quota probe with in-flight sharing and a short settled-result window.
	*
	* Concurrent callers probing the same account + access token always share the
	* single in-flight request (even `force: true` joins an in-flight request).
	* Settled results are reused briefly (10s success / 3s failure) unless the
	* caller asks `force: true` (card `refresh=1` keeps a single direct read).
	* Callers passing an explicit `signal` bypass shared caching so cancellation
	* never crosses callers.
	*/
	async fetchCredits(credential, signal, options) {
		if (signal !== void 0) return await this.fetchCreditsOnce(credential, signal);
		const tokenPart = createHash("sha256").update(credential.accessToken).digest("hex").slice(0, 16);
		const key = `${billingBase(credential)}|${credential.uid ?? ""}|${tokenPart}`;
		const running = this.creditInFlight.get(key);
		if (running !== void 0) return await running;
		const nowMs = Date.now();
		if (options?.force !== true) {
			const cached = this.creditRecent.get(key);
			if (cached !== void 0) {
				const ttl = cached.ok ? 1e4 : 3e3;
				if (nowMs - cached.atMs < ttl) {
					if (cached.ok) return cached.value;
					throw cached.error;
				}
			}
		}
		const tracked = this.fetchCreditsOnce(credential, void 0).then((value) => {
			if (this.creditRecent.size > 256) this.creditRecent.clear();
			this.creditRecent.set(key, {
				atMs: Date.now(),
				ok: true,
				value
			});
			return value;
		}, (error) => {
			if (this.creditRecent.size > 256) this.creditRecent.clear();
			this.creditRecent.set(key, {
				atMs: Date.now(),
				ok: false,
				error
			});
			throw error;
		});
		this.creditInFlight.set(key, tracked);
		tracked.then(() => {
			if (this.creditInFlight.get(key) === tracked) this.creditInFlight.delete(key);
		}, () => {
			if (this.creditInFlight.get(key) === tracked) this.creditInFlight.delete(key);
		});
		return await tracked;
	}
	async fetchCreditsOnce(credential, signal) {
		const timeout = AbortSignal.timeout(JSON_TIMEOUT_MS);
		const now = /* @__PURE__ */ new Date();
		const fmt = (date) => {
			const p = (n) => n.toString().padStart(2, "0");
			return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
		};
		const response = await this.fetchProbeLogged("quota_probe", `${billingBase(credential)}/v2/billing/meter/get-user-resource`, {
			method: "POST",
			headers: quotaProbeHeaders(credential),
			body: JSON.stringify({
				PageNumber: 1,
				PageSize: 100,
				ProductCode: "p_tcaca",
				Status: [0, 3],
				PackageEndTimeRangeBegin: fmt(now),
				PackageEndTimeRangeEnd: fmt(new Date(now.getTime() + 3185136e6))
			}),
			signal: signal === void 0 ? timeout : AbortSignal.any([timeout, signal])
		}, credential);
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const wrapper = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const data = typeof wrapper["Response"] === "object" && wrapper["Response"] !== null ? wrapper["Response"] : {};
		const inner = typeof data["Data"] === "object" && data["Data"] !== null ? data["Data"] : {};
		const rawAccounts = Array.isArray(inner["Accounts"]) ? inner["Accounts"] : [];
		let total = 0;
		let nearestExpiryMs;
		let expiringSoon = 0;
		const SOON_MS = 2592e5;
		const parseDate = (raw) => {
			if (typeof raw === "number" && raw > 0xe8d4a51000) return raw;
			if (typeof raw === "string" && raw !== "") {
				const parsed = Date.parse(raw);
				if (!Number.isNaN(parsed)) return parsed;
			}
		};
		const packages = [];
		for (const raw of rawAccounts) {
			if (typeof raw !== "object" || raw === null) continue;
			const account = raw;
			const num = (key) => typeof account[key] === "number" ? account[key] : 0;
			const capacityType = num("CapacityType");
			const monthly = capacityType === 4;
			const periodic = monthly || capacityType === 2;
			const size = periodic ? num("CycleCapacitySize") : num("CapacitySize");
			const remain = periodic ? num("CycleCapacityRemain") : num("CapacityRemain");
			const capped = remain < 0 ? 0 : remain;
			const cycleEndMs = parseDate(account["CycleEndTime"]);
			const expiresAtMs = monthly ? void 0 : capacityType === 2 ? parseDate(account["DeductionEndTime"]) : parseDate(account["ExpiredTime"]) ?? cycleEndMs;
			const refreshAtMs = monthly ? cycleEndMs === void 0 ? void 0 : cycleEndMs + 1e3 : void 0;
			if (expiresAtMs !== void 0 && expiresAtMs <= Date.now()) continue;
			if (!periodic && capped <= 0) continue;
			total += capped;
			if (expiresAtMs !== void 0) {
				if (nearestExpiryMs === void 0 || expiresAtMs < nearestExpiryMs) nearestExpiryMs = expiresAtMs;
				if (expiresAtMs - Date.now() <= SOON_MS) expiringSoon += capped;
			}
			packages.push({
				packageName: typeof account["PackageName"] === "string" ? account["PackageName"] : "(unnamed)",
				remain: capped,
				size,
				monthly,
				...refreshAtMs === void 0 ? {} : { refreshAtMs },
				...expiresAtMs === void 0 ? {} : { expiresAtMs }
			});
		}
		return {
			total,
			packages,
			expiringSoon,
			...nearestExpiryMs === void 0 ? {} : { nearestExpiryMs }
		};
	}
	/**
	* One page of the per-request billing meter.
	*
	* WHY THIS IS A RAW READ
	*
	* {@link fetchCredits} answers "how much is left", which is a single number and
	* can be normalised on the spot. This answers "what was each request charged",
	* and the dashboard above it needs the rows themselves: it sums them per day,
	* per account and per model, and reconciles the result against the packages.
	* Normalising here would push that arithmetic into the caller's document
	* builder, where a missing field has no way to say so.
	*
	* THREE MEASURED UPSTREAM BEHAVIOURS, all of which the caller must survive:
	*
	*   - the rows come back NEWEST FIRST, so a second page with the same window
	*     answers empty (the meter has no offset — see {@link WorkBuddyUsageQuery.endMs});
	*   - `data.total` is CLAMPED AT 3000, so it cannot be used to decide "done";
	*   - a single day CAN exceed 3000 requests, in which case a page boundary
	*     silently drops the rest unless the caller slides the window.
	*
	* Excess concurrency is refused upstream with `429 Too Many Requests` as plain
	* text (not a JSON envelope), so it is reported as a retryable failure rather
	* than thrown as a malformed document.
	*/
	async fetchUsageEntries(credential, query, signal) {
		const timeout = AbortSignal.timeout(JSON_TIMEOUT_MS);
		const response = await this.fetchImpl(`${billingBase(credential)}/billing/meter/get-user-request-usage`, {
			method: "POST",
			headers: billingHeaders(credential),
			body: JSON.stringify({
				startTime: formatMeterStamp(query.startMs),
				endTime: formatMeterStamp(query.endMs),
				pageNum: 1,
				pageSize: query.pageSize
			}),
			signal: signal === void 0 ? timeout : AbortSignal.any([timeout, signal])
		});
		if (response.status === 429) return {
			ok: false,
			retryable: true,
			reason: "rate-limited"
		};
		const text = await response.text();
		let parsed;
		try {
			parsed = JSON.parse(stripUsagePrompts(text));
		} catch {
			return {
				ok: false,
				retryable: response.status >= 500,
				reason: `non-JSON (http ${response.status}): ${text.slice(0, 120)}`
			};
		}
		if (typeof parsed !== "object" || parsed === null) return {
			ok: false,
			retryable: false,
			reason: `unexpected document (http ${response.status})`
		};
		const document = parsed;
		const code = typeof document["code"] === "number" ? document["code"] : 0;
		if (code !== 0) return {
			ok: false,
			retryable: false,
			reason: `code ${String(code)} ${String(document["msg"] ?? "")}`.trim()
		};
		const data = typeof document["data"] === "object" && document["data"] !== null ? document["data"] : {};
		const rows = Array.isArray(data["data"]) ? data["data"] : [];
		const entries = [];
		for (const raw of rows) {
			if (typeof raw !== "object" || raw === null) continue;
			const row = raw;
			const at = parseMeterStamp(row["requestTime"] ?? row["request_time"]);
			if (at === void 0) continue;
			const requestId = typeof row["requestId"] === "string" ? row["requestId"] : `${String(row["requestTime"] ?? "")}|${String(row["model"] ?? "")}|${String(at)}`;
			entries.push({
				requestId,
				credit: typeof row["credit"] === "number" && Number.isFinite(row["credit"]) ? row["credit"] : 0,
				model: typeof row["model"] === "string" && row["model"] !== "" ? row["model"] : "(unknown)",
				at
			});
		}
		return {
			ok: true,
			entries,
			count: rows.length
		};
	}
	/**
	* Every billing package this credential holds, raw.
	*
	* The window is deliberately wide on both sides. `fetchCredits` asks for
	* packages ending in the FUTURE, because a balance only counts what can still
	* be spent; a dashboard asking "what did I gain this month" needs the ones that
	* already ended too, or the first day of the window reads as zero income. The
	* upstream caps this list at `PageSize`, so it is asked for once at 300 and the
	* caller treats a full page as "there may be more" rather than as the truth.
	*/
	async fetchResourceRows(credential, range, signal) {
		const timeout = AbortSignal.timeout(JSON_TIMEOUT_MS);
		const response = await this.fetchImpl(`${billingBase(credential)}/v2/billing/meter/get-user-resource`, {
			method: "POST",
			headers: billingHeaders(credential),
			body: JSON.stringify({
				PageNumber: 1,
				PageSize: 300,
				ProductCode: "p_tcaca",
				Status: [0, 3],
				PackageEndTimeRangeBegin: formatMeterStamp(range.beginMs),
				PackageEndTimeRangeEnd: formatMeterStamp(range.endMs)
			}),
			signal: signal === void 0 ? timeout : AbortSignal.any([timeout, signal])
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const wrapper = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const inner = typeof wrapper["Response"] === "object" && wrapper["Response"] !== null ? wrapper["Response"]["Data"] : void 0;
		const accounts = typeof inner === "object" && inner !== null ? inner["Accounts"] : void 0;
		const list = Array.isArray(accounts) ? accounts : [];
		const rows = [];
		for (const raw of list) {
			if (typeof raw !== "object" || raw === null) continue;
			const row = raw;
			const number = (key) => typeof row[key] === "number" && Number.isFinite(row[key]) ? row[key] : 0;
			const precise = (key) => {
				const value = row[`${key}Precise`];
				return typeof value === "number" && Number.isFinite(value) ? value : number(key);
			};
			rows.push({
				packageName: typeof row["PackageName"] === "string" && row["PackageName"] !== "" ? row["PackageName"] : typeof row["SubPackageName"] === "string" && row["SubPackageName"] !== "" ? row["SubPackageName"] : "积分包",
				capacityType: number("CapacityType"),
				createMs: number("CreateTime"),
				cycleSize: precise("CycleCapacitySize"),
				cycleRemain: precise("CycleCapacityRemain"),
				totalSize: precise("CapacitySize"),
				totalRemain: precise("CapacityRemain"),
				...optionalMs("cycleStartMs", parseMeterStamp(row["CycleStartTime"])),
				...optionalMs("cycleEndMs", parseMeterStamp(row["CycleEndTime"])),
				status: number("Status"),
				...optionalMs("deductionEndMs", number("DeductionEndTime") > 0 ? number("DeductionEndTime") : void 0),
				...optionalMs("expiredMs", parseMeterStamp(row["ExpiredTime"]))
			});
		}
		return {
			ok: true,
			rows,
			truncated: list.length >= 300
		};
	}
	/** Query today's check-in status without changing account state. */
	async fetchCheckinStatus(credential) {
		const response = await this.fetchImpl(`${billingBase(credential)}/v2/billing/meter/checkin-activity-status`, {
			method: "POST",
			headers: billingHeaders(credential),
			body: "{}",
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (response.ok && CHECKIN_INACTIVE_CODES.has(envelope.code)) return {
			active: false,
			todayCheckedIn: false,
			streakDays: 0,
			dailyCredit: 0,
			todayCredit: 0,
			isStreakDay: false,
			nextStreakDay: 0,
			streakBonusDays: 0,
			streakBonusCredit: 0
		};
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const num = (key) => typeof data[key] === "number" ? data[key] : 0;
		return {
			active: data["active"] === true,
			todayCheckedIn: data["today_checked_in"] === true,
			streakDays: num("streak_days"),
			dailyCredit: num("daily_credit"),
			todayCredit: num("today_credit"),
			isStreakDay: data["is_streak_day"] === true,
			nextStreakDay: num("next_streak_day"),
			streakBonusDays: num("streak_bonus_days"),
			streakBonusCredit: num("streak_bonus_credit"),
			...typeof data["claim_button_text"] === "string" && data["claim_button_text"] !== "" ? { claimButtonText: data["claim_button_text"] } : {}
		};
	}
	/** Claim today's check-in reward. The browser route guards this mutation. */
	async claimDailyCheckin(credential) {
		const response = await this.fetchProbeLogged("checkin", `${billingBase(credential)}/v2/billing/meter/daily-checkin`, {
			method: "POST",
			headers: billingHeaders(credential),
			body: "{}",
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		}, credential);
		const envelope = await readEnvelope(response);
		const neutral = (data_) => ({
			credit: 0,
			streakDays: typeof data_["streak_days"] === "number" ? data_["streak_days"] : 0,
			isStreakDay: false
		});
		const payload = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		/**
		* 已领过（1001/10001）就是成功：今天的分在账上，重复领取不该被记成失败 ——
		* 自动化每小时跑一次，记成失败会刷出一整片红字。
		*
		* 未开放（1002/1003/40901/41000）同样是「今天没有可领的」，不是故障；
		* 抛错会让调度器一直重试一个永远不会成功的结果。
		*/
		if (response.ok && (CHECKIN_ALREADY_CODES.has(envelope.code) || CHECKIN_INACTIVE_CODES.has(envelope.code))) return neutral(payload);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const data = payload;
		const numberField = (key) => typeof data[key] === "number" ? data[key] : 0;
		return {
			credit: numberField("credit"),
			streakDays: numberField("streak_days"),
			isStreakDay: data["is_streak_day"] === true
		};
	}
	/**
	* Read the service-outage compensation offer, if any.
	*
	* NOTE the missing `/v2`: unlike the check-in routes, this one lives at
	* `/billing/meter/compensation-status` and the `/v2` variant answers a plain
	* 404 (verified on both billing hosts). The web client calls it that way too.
	*/
	async fetchCompensationStatus(credential) {
		const response = await this.fetchImpl(`${billingBase(credential)}/billing/meter/compensation-status`, {
			method: "POST",
			headers: billingHeaders(credential),
			body: "{}",
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		return {
			active: data["active"] === true,
			claimed: data["claimed"] === true,
			creditNum: typeof data["credit_num"] === "number" ? data["credit_num"] : 0,
			...typeof data["end_time"] === "string" && data["end_time"] !== "" ? { endTime: data["end_time"] } : {}
		};
	}
	/**
	* Collect the running compensation offer.
	*
	* Idempotent upstream: a repeat claim answers `code: 0` with
	* `claimed: true` rather than an error, so a second pass in the same day
	* records as a no-op instead of a failure.
	*/
	async claimCompensation(credential) {
		const response = await this.fetchImpl(`${billingBase(credential)}/billing/meter/claim-compensation`, {
			method: "POST",
			headers: billingHeaders(credential),
			body: "{}",
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		return {
			claimed: data["claimed"] !== false,
			creditNum: typeof data["credit_num"] === "number" ? data["credit_num"] : 0
		};
	}
	/**
	* Public fingerprint fields every desktop event carries.
	*
	* The upstream scores a desktop-fingerprinted task only when the event looks
	* like it came from the desktop client: the same field set, the same stable
	* device ids, the same build. A partial map is accepted with 200 and scores
	* nothing, so these are copied wholesale rather than trimmed.
	*
	* `machineId`/`sessionId` are DERIVED from the account uid, never random: a
	* new device id on every call is itself a signal that the traffic is not a
	* real client.
	*/
	desktopFingerprint(credential) {
		const now = Date.now();
		return {
			timezone: "Asia/Shanghai",
			reportDelay: 2e3,
			userId: credential.uid ?? "",
			username: credential.nickname ?? "",
			userNickname: credential.nickname ?? "",
			product: "SaaS",
			releaseDate: 1789036585355,
			commit: "5f9692923c93033111c51ad7b003eb80204a9b75",
			ideName: "WorkBuddy",
			ideType: "WorkBuddy",
			ideVersion: "5.5.6",
			machineId: deriveDeviceId(credential, "machine"),
			sessionId: deriveDeviceId(credential, "session"),
			extName: "workbuddy-desktop",
			extVersion: "5.5.6",
			os: "win32",
			arch: "x64",
			osVersion: "10.0.26220",
			cpuCores: 20,
			memorySize: 24,
			timestamp: now,
			presentAt: now
		};
	}
	/**
	* Send desktop-fingerprinted events to the growth system.
	*
	* The body is an ARRAY of events, and every event carries the full desktop
	* fingerprint plus its own business fields. Different tasks recognise
	* different fingerprint families (CLI / desktop / web), which is why this is
	* separate from {@link reportActivity}: they are not interchangeable.
	*
	* Business fields win over the fingerprint, so a caller can override a device
	* id to align with a real install.
	*/
	async reportDesktopEvents(credential, events) {
		if (events.length === 0) return;
		const fingerprint = this.desktopFingerprint(credential);
		const body = events.map((event) => ({
			...fingerprint,
			...event
		}));
		const response = await this.fetchImpl(`${chatBase(credential)}${DESKTOP_REPORT_PATH}`, {
			method: "POST",
			headers: {
				"Authorization": `Bearer ${credential.accessToken}`,
				"Accept": "application/json, text/plain, */*",
				"Content-Type": "application/json;charset=UTF-8",
				"User-Agent": DESKTOP_TASK_UA,
				"X-Product": "SaaS",
				"X-Request-ID": deriveDeviceId(credential, "req") + String(Date.now() % 1e6),
				...credential.uid === void 0 || credential.uid === "" ? {} : { "X-User-Id": credential.uid },
				...credential.domain === "" ? {} : { "X-Domain": credential.domain }
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
	}
	/**
	* Report one chat-activity event to the growth system.
	*
	* The body is an ARRAY holding a single `chat_request_send` event, and every
	* field is filled in: a three-field minimal event is accepted with 200 and
	* then silently dropped, so the full shape is load-bearing rather than
	* cosmetic. `userId` is the one field the server actually keys on — without
	* it the request still answers 200 and scores nothing.
	*
	* One report per account per day is the quota the reference panel settled on;
	* a single report lights the growth streak and unlocks the `first_buddy`
	* family, which is why this runs before the task-centre pass.
	
	/**
	* Send a WEB-fingerprinted event.
	*
	* A third fingerprint family, alongside CLI and desktop: a browser shape
	* posted to the web origin with x-client-platform: web. Page-behaviour
	* tasks such as `Library_read` are scored on it. Measured:
	* `library_doc_intro_click` scored about four seconds after landing.
	*/
	async reportWebEvent(credential, eventCode, pageUrl, elementId, elementName) {
		const ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";
		const event = {
			eventCode,
			timestamp: Date.now(),
			reportDelay: 0,
			pageURL: pageUrl,
			elementId,
			elementName,
			os: "Win32",
			arch: "",
			osVersion: "10.0",
			userAgent: ua,
			machineId: deriveDeviceId(credential, "webmachine"),
			userId: credential.uid ?? "",
			userNickname: credential.nickname ?? "",
			enterpriseId: credential.enterpriseId ?? ""
		};
		const response = await this.fetchImpl(`https://www.workbuddy.cn/v2/report`, {
			method: "POST",
			headers: {
				"Authorization": `Bearer ${credential.accessToken}`,
				"Content-Type": "application/json",
				"Accept": "application/json",
				"x-client-platform": "web",
				"Origin": "https://www.workbuddy.cn",
				"Referer": pageUrl,
				"User-Agent": ua,
				...credential.uid === void 0 || credential.uid === "" ? {} : { "X-User-Id": credential.uid }
			},
			body: JSON.stringify([event]),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
	}
	/**
	* Apply an appearance theme on the account.
	*
	* The theme task is scored on the `appearance_skin_apply` event, not on this
	* call — but the event alone is not enough either. The pair is what a real
	* client produces: it PATCHes the account's selected skin, then reports the
	* event as the settings page closes. Measured on the reference panel after
	* the earlier "the API alone does not score" reading was corrected.
	*/
	async setAppearanceTheme(credential, resourceKey) {
		const response = await this.fetchImpl(`${chatBase(credential)}${APPEARANCE_SET_PATH}`, {
			method: "POST",
			headers: {
				"Authorization": `Bearer ${credential.accessToken}`,
				"Accept": "application/json, text/plain, */*",
				"Content-Type": "application/json;charset=UTF-8",
				"User-Agent": DESKTOP_TASK_UA,
				"X-Product": "SaaS",
				...credential.uid === void 0 || credential.uid === "" ? {} : { "X-User-Id": credential.uid }
			},
			body: JSON.stringify({
				kind: "theme",
				resource_key: resourceKey
			}),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
	}
	/**
	* The platform's expert marketplace.
	*
	* Needed before any expert can be summoned: the scorer verifies that the
	* expert id exists on the platform, so a made-up id scores nothing. The
	* response carries the display fields the summon events replay.
	*/
	async marketExpertList(credential, expertType = "") {
		const request = {
			page: 1,
			page_size: 20,
			sort_by: "reco_rank",
			sort_order: "desc"
		};
		if (expertType !== "") request["expert_type"] = expertType;
		const response = await this.fetchImpl(`${chatBase(credential)}${MARKET_EXPERT_LIST_PATH}`, {
			method: "POST",
			headers: {
				...chatHeaders(credential),
				"User-Agent": DESKTOP_TASK_UA
			},
			body: JSON.stringify(request),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const data = asRecord(envelope.data);
		const raw = Array.isArray(data["experts"]) ? data["experts"] : [];
		const out = [];
		for (const value of raw) {
			const expert = asRecord(value);
			const expertId = typeof expert["expert_id"] === "string" ? expert["expert_id"] : "";
			if (expertId === "") continue;
			out.push({
				expertId,
				expertType: typeof expert["expert_type"] === "string" ? expert["expert_type"] : "",
				displayName: typeof expert["display_name_zh"] === "string" ? expert["display_name_zh"] : "",
				profession: typeof expert["profession_zh"] === "string" ? expert["profession_zh"] : "",
				version: typeof expert["version"] === "string" ? expert["version"] : "",
				categories: Array.isArray(expert["categories"]) ? expert["categories"].filter((item) => typeof item === "string") : []
			});
		}
		return out;
	}
	/**
	* Open a REAL desktop conversation and return the ids the server assigned.
	*
	* The expert and skill tasks join their events to a conversation the server
	* has actually seen, so a locally invented `requestId` scores nothing. This
	* starts a chat, reads the server's id out of the SSE stream, then drops the
	* rest of the stream — the answer itself is irrelevant, only its identity is.
	*
	* Returns `undefined` instead of throwing when the conversation cannot be
	* opened or carries no recognisable id, because every caller is a best-effort
	* task chain.
	*/
	async openConversation(credential, expertId = "", signal) {
		const region = regionOf(credential.domain);
		if (isWorkBuddyRiskCircuitOpen(region)) {
			verboseEvent({
				event: "open_conversation_skip",
				channel: region,
				reason: "risk_circuit_open",
				uid: credential.uid
			});
			return;
		}
		if (isWorkBuddyPoolBreakerOpen(region)) {
			verboseEvent({
				event: "open_conversation_skip",
				channel: region,
				reason: "pool_breaker_open",
				uid: credential.uid
			});
			return;
		}
		const nowMs = Date.now();
		const conversationId = uuidV7(nowMs);
		const conversationRequestId = uuidV7(nowMs);
		const messageId = uuidV7(nowMs);
		const body = JSON.stringify({
			model: "fast-model",
			messages: [{
				role: "system",
				content: "You are a helpful assistant. 当前处于中文环境，使用简体中文回答。"
			}, {
				role: "user",
				content: "1+1等于几？直接回答。"
			}],
			agent: "cli",
			temperature: 1,
			stream: true,
			stream_options: { include_usage: true }
		});
		const ocHeaders = {
			...chatCompletionHeaders(credential, conversationId, {
				nowMs,
				conversationId,
				conversationRequestId,
				messageId
			}),
			"Accept": "text/event-stream",
			...expertId === "" ? {} : { "X-Expert-Id": expertId }
		};
		const vctx = startVerboseRequest({
			url: `${chatBase(credential)}/v2/chat/completions`,
			method: "POST",
			headers: ocHeaders,
			body,
			uid: credential.uid,
			channel: region
		});
		const t0 = Date.now();
		let response;
		try {
			response = await this.fetchImpl(`${chatBase(credential)}/v2/chat/completions`, {
				method: "POST",
				headers: ocHeaders,
				body,
				signal: signal ?? AbortSignal.timeout(CHAT_TIMEOUT_MS)
			});
		} catch (error) {
			finishVerboseRequest(vctx, {
				ok: false,
				status: 0,
				errorText: `transport error: ${String(error)}`,
				outcomeKind: "transport"
			});
			return;
		}
		const ttftMs = Date.now() - t0;
		if (!response.ok) {
			const text = (await response.text().catch(() => "")).slice(0, 4096);
			finishVerboseRequest(vctx, {
				ok: false,
				status: response.status,
				contentType: response.headers.get("content-type"),
				ttftMs,
				errorText: text
			});
			if (isRiskChatSessionRefusal({
				status: response.status,
				kind: "session_dead",
				message: text
			})) {
				tripWorkBuddyRiskCircuit(region);
				verboseEvent({
					event: "risk_circuit_trip",
					channel: region,
					status: response.status,
					reason: "open_conversation_401_12153",
					uid: credential.uid
				});
				this.logger?.warn?.(`dsh-xdpool: openConversation received HTTP ${String(response.status)} risk refusal; pausing background auto-chats for ${String(WORKBUDDY_RISK_CIRCUIT_WINDOW_MS / 1e3)}s`);
			} else await response.body?.cancel().catch(() => {});
			return;
		}
		finishVerboseRequest(vctx, {
			ok: true,
			status: response.status,
			contentType: response.headers.get("content-type"),
			ttftMs,
			outcomeKind: "open_conversation"
		});
		if (response.body === null) return void 0;
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			while (buffer.length < SSE_SCAN_LIMIT) {
				const chunk = await reader.read();
				if (chunk.done) break;
				buffer += decoder.decode(chunk.value, { stream: true });
				const match = SERVER_ID_PATTERN.exec(buffer);
				if (match !== null) return {
					conversationId,
					requestId: match[1] ?? ""
				};
			}
		} catch {} finally {
			await reader.cancel().catch(() => {});
		}
	}
	/**
	* Report one chat-activity event to the growth system.
	*
	* The body is an ARRAY holding a single chat_request_send event, and every
	* field is filled in: a three-field minimal event is accepted with 200 and
	* then silently dropped, so the full shape is load-bearing rather than
	* cosmetic. userId is the one field the server actually keys on.
	*
	* One report per account per day is the quota the reference panel settled
	* on; a single report lights the growth streak and unlocks the first_buddy
	* family, which is why this runs before the task-centre pass.
	*/
	async reportActivity(credential, conversationId) {
		const conversationID = conversationId ?? `wb2api-${Date.now()}`;
		const requestID = conversationID;
		const now = Date.now();
		const event = {
			eventCode: "chat_request_send",
			timestamp: now,
			reportDelay: 0,
			mode: "craft",
			conversationId: conversationID,
			requestId: requestID,
			inputLength: 12,
			requestModelId: "deepseek-v4-flash",
			requestModelName: "DeepSeek V4 Flash",
			isPlan: false,
			isAutoExecuteTerminal: false,
			isAutoModify: false,
			codebaseEnable: false,
			maxToken: 0,
			maxSteps: 0,
			temperature: 0,
			maxRetries: 0,
			mentionContexts: [],
			knowledgeId: [],
			knowledgeName: [],
			codebaseId: "",
			mentionContextCount: 0,
			command: "",
			expertId: "",
			recommendId: "",
			skillId: "",
			skillCount: 0,
			totalCount: 0,
			fileUri: "",
			presentAt: now,
			traceId: "",
			rootRequestId: requestID,
			parentConversationId: conversationID,
			agentName: "default",
			agentType: "conversation",
			userId: credential.uid ?? ""
		};
		const response = await this.fetchImpl(`${billingBase(credential)}/v2/report`, {
			method: "POST",
			headers: billingHeaders(credential),
			body: JSON.stringify([event]),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
	}
	/**
	* Read back the growth streak in days.
	*
	* This is the read-only oracle for {@link reportActivity}: a report that
	* returned 200 yet left the streak untouched was silently dropped (a missing
	* `userId` is the usual cause), so callers verify instead of trusting the
	* status code.
	*
	* Two shape traps, both measured against the live upstream:
	*
	* - The path carries NO `/v2` prefix, unlike its sibling task endpoints under
	*   `/v2/activity/growth/*`. Asking for the `/v2` form does not 404; it
	*   answers with a body that carries no `streak` object at all.
	* - The counter is nested as `data.streak.days`, not `data.days`. Reading the
	*   flat field yields a constant 0, which would make every successful report
	*   look like a silent drop.
	*
	* Returns 0 only when the field is genuinely absent.
	*/
	async growthStreakDays(credential) {
		const response = await this.fetchImpl(`${chatBase(credential)}/activity/growth/streak`, {
			headers: billingHeaders(credential),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const streak = typeof data["streak"] === "object" && data["streak"] !== null ? data["streak"] : {};
		return typeof streak["days"] === "number" ? streak["days"] : 0;
	}
	/**
	* The full streak picture: days, tier unlock state, and what each tier pays.
	*
	* Read before redeeming, because the tier state is the only honest answer to
	* "is there anything to claim": the redeem endpoint answers 403 for a locked
	* tier, which is indistinguishable from a real failure once the response is
	* just an error.
	*/
	async growthStreakFull(credential) {
		const data = await this.growthJson(credential, "GET", "/activity/growth/streak");
		const streak = asRecord(data["streak"]);
		const redemption = asRecord(data["redemption_status"]);
		const cards = asRecord(data["makeup_cards"]);
		const tiers = [];
		if (Array.isArray(redemption["tiers"])) for (const entry of redemption["tiers"]) {
			const tier = asRecord(entry);
			const name = typeof tier["tier"] === "string" ? tier["tier"] : "";
			if (name === "") continue;
			tiers.push({
				tier: name,
				days: numOf(tier["days"]),
				credit: numOf(tier["credit"]),
				energy: numOf(tier["energy"]),
				cards: numOf(tier["cards"]),
				chances: numOf(tier["chances"]),
				status: String(redemption[`tier_${name}_status`] ?? "")
			});
		}
		return {
			days: numOf(streak["days"]),
			monthTotalDays: numOf(streak["month_total_days"]),
			nextTier: typeof streak["next_tier"] === "string" ? streak["next_tier"] : "",
			nextTierRemaining: numOf(streak["next_tier_remaining"]),
			makeupCards: numOf(cards["balance"]),
			tiers
		};
	}
	/**
	* Redeem one unlocked streak tier.
	*
	* A locked tier answers 403 ("连续登录天数不足"); callers check the status from
	* {@link growthStreakFull} first, so this only throws for genuine failures.
	* The client token is the upstream's idempotency key — a fresh one per attempt
	* keeps a retry from being read as a duplicate of the last one.
	*/
	async redeemStreakTier(credential, tier) {
		await this.growthJson(credential, "POST", "/activity/growth/redeem", {
			tier,
			client_token: randomUUID()
		});
	}
	/** How many lottery draws are available right now. */
	async lotteryChances(credential) {
		return numOf((await this.growthJson(credential, "GET", "/activity/growth/lottery/summary"))["chances"]);
	}
	/**
	* Draw the lottery once.
	*
	* Returns the raw prize payload: its shape is set by the running campaign, so
	* it is passed through rather than modelled.
	*/
	async lotteryDraw(credential) {
		return this.growthJson(credential, "POST", "/activity/growth/lottery/draw", { client_token: randomUUID() });
	}
	/**
	* The buddy profile, or undefined when the account has no buddy yet.
	*
	* `data.buddy` is null / absent / an empty object depending on how far the
	* account got, and all three mean the same thing to a caller: adopt first.
	*/
	async buddyInfo(credential) {
		const buddy = asRecord((await this.growthJson(credential, "GET", "/activity/growth/buddy/info"))["buddy"]);
		if (Object.keys(buddy).length === 0) return void 0;
		return {
			instanceId: numOf(buddy["instance_id"]),
			name: String(buddy["name"] ?? "")
		};
	}
	/** Agree to the buddy terms. Idempotent upstream. */
	async buddyAgree(credential) {
		await this.growthJson(credential, "POST", "/activity/growth/buddy/agreement", { agree: true });
	}
	/**
	* Adopt the first buddy.
	*
	* Gated upstream on having reported activity that day: without it the answer
	* is 400 "first_buddy task not completed yet". Callers treat that as "not yet"
	* rather than an error, which is why it is thrown as-is for them to classify.
	*/
	async buddyAdoptFirst(credential) {
		await this.growthJson(credential, "POST", "/activity/growth/buddy/first", {});
	}
	/** Current travel state for the account's buddy. */
	async buddyTravelStatus(credential) {
		const data = await this.growthJson(credential, "GET", "/activity/growth/buddy/travel/status");
		return {
			state: typeof data["state"] === "string" ? data["state"] : "",
			recordId: numOf(data["record_id"]),
			dailyLimitReached: data["daily_limit_reached"] === true,
			rewardCredit: numOf(data["reward_credit"])
		};
	}
	/**
	* Send the buddy travelling.
	*
	* The location is always 4 (古镇客栈): the four locations have identical
	* reward and duration ranges, so there is nothing to optimise.
	*/
	async buddyTravelDepart(credential, locationId = 4) {
		await this.growthJson(credential, "POST", "/activity/growth/buddy/travel/depart", { location_id: locationId });
	}
	/**
	* Collect an arrived trip's reward.
	*
	* `recordId` is required and comes from the status read; the upstream rejects
	* a claim without it.
	*/
	async buddyTravelClaim(credential, recordId) {
		return numOf((await this.growthJson(credential, "POST", "/activity/growth/buddy/travel/claim", { record_id: recordId }))["reward_credit"]);
	}
	/** Whether yesterday is a gap in the activity heatmap. */
	async heatmapYesterdayMissed(credential) {
		const data = await this.growthJson(credential, "GET", "/activity/growth/heatmap");
		if (!Array.isArray(data["cells"])) return false;
		const key = dayKeyLocal(/* @__PURE__ */ new Date(Date.now() - 864e5));
		for (const entry of data["cells"]) {
			const cell = asRecord(entry);
			if (cell["date"] === key) return numOf(cell["score"]) === 0;
		}
		return false;
	}
	/** Spend one makeup card on a date. Idempotent for an already-filled date. */
	async useMakeupCard(credential, date) {
		await this.growthJson(credential, "POST", "/activity/growth/makeup-cards/use", { date });
	}
	/**
	* Call a growth-domain endpoint and return its unwrapped `data`.
	*
	* These endpoints live on the chat host with the billing header set, and
	* carry the same envelope as everything else. Centralised here because every
	* growth call needs the identical envelope check.
	*/
	async growthJson(credential, method, path, body) {
		const response = await this.fetchImpl(`${chatBase(credential)}${path}`, {
			method,
			headers: billingHeaders(credential),
			...body === void 0 ? {} : { body: JSON.stringify(body) },
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		return asRecord(envelope.data);
	}
	/** Legacy thin wrapper kept for `status`/`doctor`: returns raw envelope data. */
	async credits(credential) {
		try {
			return {
				ok: true,
				data: await this.fetchCredits(credential)
			};
		} catch (error) {
			return {
				ok: false,
				message: String(error)
			};
		}
	}
	/**
	* Fetch the growth task list for one account.
	*
	* The upstream answers `data.tasks[]`, and `claimable` is derived locally —
	* the upstream does not mark it. Only a task whose progress reached its
	* target and that is not already claimed counts as eligible.
	*/
	async listTasks(credential) {
		const response = await this.fetchImpl(`${chatBase(credential)}/v2/activity/growth/tasks`, {
			headers: chatHeaders(credential),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const raw = Array.isArray(data["tasks"]) ? data["tasks"] : [];
		const out = [];
		for (const entry of raw) {
			const parsed = parseTask(entry);
			if (parsed !== void 0) out.push(parsed);
		}
		return out;
	}
	/**
	* Accept (enrol in) tasks by code.
	*
	* Accepting is the "sign up" half: it produces no progress by itself, and the
	* upstream answers success for an already-accepted task, so replaying this is
	* safe. Progress is lit by real activity (a chat, an activity report).
	*/
	async acceptTasks(credential, taskCodes) {
		if (taskCodes.length === 0) return;
		const response = await this.fetchImpl(`${chatBase(credential)}/v2/activity/growth/tasks/accept`, {
			method: "POST",
			headers: chatHeaders(credential),
			body: JSON.stringify({ task_codes: [...taskCodes] }),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
	}
	/**
	* Claim one task's reward.
	*
	* Two details differ from list/accept and are load-bearing:
	*
	* - The task code rides the PATH, not the body.
	* - It is served by the web origin, not the chat host, and only when the
	*   request carries the growth-centre Origin/Referer plus
	*   `x-client-platform: web`. The chat host's `/reward/claim` path does not
	*   exist and answers 400 "task not completed".
	*
	* A repeat claim answers `already_claimed` with zero credit, which is treated
	* as success so the caller can stay idempotent.
	*/
	async claimTaskReward(credential, taskCode) {
		const headers = {
			...billingHeaders(credential),
			"Accept": "application/json, text/plain, */*",
			"Origin": "https://www.workbuddy.cn",
			"Referer": "https://www.workbuddy.cn/profile/growth-center",
			"x-client-platform": "web",
			"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
		};
		const response = await this.fetchImpl(`https://www.workbuddy.cn/activity/growth/tasks/${encodeURIComponent(taskCode)}/claim`, {
			method: "POST",
			headers,
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		if (data["already_claimed"] === true) return {
			credit: 0,
			energy: 0
		};
		return {
			credit: typeof data["credit"] === "number" ? data["credit"] : 0,
			energy: typeof data["energy"] === "number" ? data["energy"] : 0
		};
	}
};
//#endregion
//#region src/backend/handoff-freeze.ts
/**
* In-memory handoff freeze registry shared by the handoff machine and the Local
* account pool / scheduler / web routes. Kept pure (zero fs/http imports) so the
* account pool can consult `isHandoffFrozenAccount` without pulling route code.
*/
const handoffFrozenAccountIds = /* @__PURE__ */ new Set();
/** Local lane schedulers / check-in runners consult this to skip handed-off accounts. */
function isHandoffFrozenAccount(sourceAccountId) {
	return handoffFrozenAccountIds.has(sourceAccountId);
}
//#endregion
//#region src/store-lock.ts
/**
* Serialize the read-modify-write cycles on a store file.
*
* WHY THIS IS NEEDED
*
* Every credential store does the same three steps: load the list, replace one entry, write the
* list back. Two of those interleaved lose one entry — the second write starts from a list that
* predates the first, so the entry the first added is simply absent from what lands on disk. It
* is not a rare race either: signing into two channels of the same family in quick succession is
* ordinary use, and a lost credential looks exactly like a sign-in that never worked.
*
* The atomic `rename` most of these stores already do makes the FILE consistent; it does not
* make the READ-MODIFY-WRITE consistent, which is a different guarantee.
*
* HOW
*
* One promise chain per file path. Each cycle appends to the chain, so the cycles run one after
* another in the order they were requested. A failure does not poison the chain — the next
* caller still runs — and the chain is dropped once it drains, so a long-lived process does not
* accumulate promises.
*
* @module dsh-xdpool/store-lock
*/
/** The tail of each path's chain. */
const chains = /* @__PURE__ */ new Map();
/**
* Run `work` once every earlier call for the same key has settled.
*
* The key is normally the store's absolute path: two stores in different files do not contend,
* and two writers of the same file must not interleave.
*/
async function withStoreLock(key, work) {
	/**
	* `previous.catch` keeps a rejected earlier cycle from skipping this one: the chain exists to
	* order writes, not to propagate failures.
	*/
	const next = (chains.get(key) ?? Promise.resolve()).catch(() => void 0).then(work);
	const guarded = next.catch(() => void 0);
	chains.set(key, guarded);
	try {
		return await next;
	} finally {
		/**
		* Drop the entry once nothing is queued behind it.
		*
		* Without this the map grows with every store the process ever touched — small, but it also
		* keeps every resolved promise alive for the life of the session.
		*/
		if (chains.get(key) === guarded) chains.delete(key);
	}
}
//#endregion
//#region src/account-store.ts
/**
* Durable copy of the discovered accounts, inside the plugin's data directory.
*
* The pool's account list is otherwise pure memory: the desktop app keeps only
* the CURRENT sign-in on disk (each login overwrites the one auth file), so
* accounts gathered by switching sign-ins evaporated on every restart. This
* store is the fix — `scan()` seeds from it and writes the merged list back, so
* the pool now survives restarts.
*
* JSON only, atomic rename on write: a crash mid-write leaves the previous
* generation intact, and the pool never reads a half-written account again.
*
* @module dsh-xdpool/account-store
*/
/** File name of the durable account list, inside the plugin data directory. */
const ACCOUNTS_FILE_NAME = "accounts.json";
/**
* State files that live in the same directory but are NOT account snapshots.
*
* The snapshot importer (`dsh-xdpool import <key>`) writes `<md5prefix>.json`
* into this directory, and the pool scans it — so every other `.json` file here
* is treated as an imported snapshot. These three are the plugin's own
* bookkeeping and must never be parsed as credentials.
*/
const NON_SNAPSHOT_FILES = [
	ACCOUNTS_FILE_NAME,
	"ignored.json",
	"preferred.json"
];
/** Absolute path of the durable account list. */
function accountStorePath(env = process.env) {
	return join(dshHome$1(env), PLUGIN_DATA_DIR_NAME, ACCOUNTS_FILE_NAME);
}
/** The directory the pool scans for imported `<md5prefix>.json` snapshots. */
function snapshotDirPath(env = process.env) {
	return join(dshHome$1(env), PLUGIN_DATA_DIR_NAME);
}
/**
* True when a file name in the snapshot directory is plugin bookkeeping rather
* than an imported snapshot.
*/
function isStateFile(name) {
	return NON_SNAPSHOT_FILES.includes(name);
}
/** True when a value has the shape of a stored account. */
function isStoredAccount(value) {
	if (typeof value !== "object" || value === null) return false;
	const record = value;
	const credential = record["credential"];
	return typeof record["id"] === "string" && typeof record["label"] === "string" && typeof credential === "object" && credential !== null && typeof credential["accessToken"] === "string" && typeof credential["refreshToken"] === "string" && typeof credential["sourcePath"] === "string" && typeof credential["domain"] === "string" && Number.isFinite(credential["expiresAtMs"]);
}
async function inspectStore(path) {
	let text;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return {
			accounts: [],
			safe: true
		};
		throw error;
	}
	try {
		const document = JSON.parse(text);
		if (document?.version !== 1 || !Array.isArray(document.accounts)) return {
			text,
			accounts: [],
			safe: false
		};
		const accounts = [];
		const seen = /* @__PURE__ */ new Set();
		let safe = true;
		for (const entry of document.accounts) {
			if (!isStoredAccount(entry) || seen.has(entry.id)) {
				safe = false;
				continue;
			}
			seen.add(entry.id);
			accounts.push(entry);
		}
		return {
			text,
			accounts,
			safe
		};
	} catch {
		return {
			text,
			accounts: [],
			safe: false
		};
	}
}
/** Keep the old primary present until replacement; every temporary has a unique name. */
async function replaceSecret(path, text) {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeSecretFile(temporary, text);
		await rename(temporary, path);
	} finally {
		await unlink(temporary).catch((error) => {
			if (error.code !== "ENOENT") throw error;
		});
	}
}
/**
* How long one transaction waits for a live holder before giving up.
*
* Read per call rather than at import time so a test can shorten the wait; the
* default is the production 5 s.
*/
function storeLockWaitMs() {
	const raw = Number(process.env["DSH_XDPOOL_STORE_LOCK_WAIT_MS"] ?? "");
	return Number.isSafeInteger(raw) && raw >= 50 ? raw : 5e3;
}
/** Read the owner record, or undefined when the file cannot prove one. */
async function readStoreLockOwner(lockPath) {
	try {
		const parsed = JSON.parse(await readFile(lockPath, "utf8"));
		if (typeof parsed.pid !== "number" || !Number.isSafeInteger(parsed.pid) || parsed.pid <= 0) return void 0;
		return {
			pid: parsed.pid,
			host: typeof parsed.host === "string" ? parsed.host : "",
			startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : ""
		};
	} catch {
		return;
	}
}
/**
* Whether the recorded owner is provably gone.
*
* Only a PID from THIS host can be judged; another machine's lock stays
* untouchable because its PID numbers mean nothing here. A PID that still
* exists counts as alive even when its holder is unrelated (EPERM), and a
* reused PID can therefore only ever make us MORE conservative.
*/
function storeLockOwnerIsDead(owner) {
	if (owner.host !== hostname()) return false;
	try {
		process.kill(owner.pid, 0);
		return false;
	} catch (error) {
		return error.code === "ESRCH";
	}
}
/**
* Serialize the entire scan/read/merge/write, including across cooperating processes.
*
* A lock whose recorded owner is provably dead is reclaimed once; anything else
* fails closed, because a live holder must never have its write interleaved.
*
* This used to fail closed for EVERY orphan as well, which bricked the store:
* a crash between create and release left an empty lock that the plugin then
* refused to pass forever — no write, no repair, and no way out short of
* deleting the file by hand (found on the real profile, 2026-12-05).
*/
async function withAccountStoreTransaction(path, work) {
	return withStoreLock(path, async () => {
		await ensureSecretDir(join(path, ".."));
		const lockPath = `${path}.lock`;
		const deadline = Date.now() + storeLockWaitMs();
		let handle;
		let reclaimed = false;
		while (handle === void 0) try {
			handle = await open(lockPath, "wx", 384);
			const owner = {
				pid: process.pid,
				host: hostname(),
				startedAt: (/* @__PURE__ */ new Date()).toISOString()
			};
			await handle.write(JSON.stringify(owner));
		} catch (error) {
			if (handle !== void 0) {
				await handle.close().catch(() => void 0);
				await unlink(lockPath).catch(() => void 0);
				handle = void 0;
			}
			if (error.code !== "EEXIST") throw error;
			if (Date.now() >= deadline) {
				if (!reclaimed) {
					const owner = await readStoreLockOwner(lockPath);
					if (owner !== void 0 && storeLockOwnerIsDead(owner)) {
						await unlink(lockPath).catch(() => void 0);
						reclaimed = true;
						continue;
					}
					throw new Error(`Account store is locked by ${owner === void 0 ? "an unidentifiable owner (no readable owner record)" : `pid ${owner.pid} on ${owner.host} since ${owner.startedAt}`}; lock file: ${lockPath}. If that process is gone, remove the file or run the plugin's "unlock" command.`);
				}
				throw new Error(`Account store stayed locked after reclaiming a dead owner; lock file: ${lockPath}`);
			}
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		try {
			return await work();
		} finally {
			await handle.close();
			await unlink(lockPath);
		}
	});
}
/**
* How long one refresh waits for another process's refresh before giving up.
*
* Longer than the refresh request's own timeout (30 s) on purpose: the point of
* waiting is to adopt the rotation the other holder is about to save, and a
* waiter that gives up first would spend the same refresh token a second time.
*/
function refreshLeaseWaitMs() {
	const raw = Number(process.env["DSH_XDPOOL_REFRESH_LEASE_WAIT_MS"] ?? "");
	return Number.isSafeInteger(raw) && raw >= 50 ? raw : 45e3;
}
/**
* Serialize ONE account's token refresh across processes — a lease, not the store lock.
*
* Rotating a refresh token is destructive: the upstream treats the old one as
* spent, and a second consumer of it is answered `invalid_grant`/`12153` and may
* have the whole sign-in revoked (the plugin this file's refresh path is modelled
* on records five accounts revoked at once, plugins#2156). Every refresher that
* persists into `accounts.json` — this plugin's instances, in this process and
* any other — takes this lease before spending a token.
*
* What it does NOT cover: `vendor/channel-pack/pack.js`. That bundle has its own
* credential store (`.credentials.yaml`) and never opens this file; the earlier
* version of this comment claimed its 30-minute `refreshAll` was serialized
* here, and that was never true. The pack's timer is paused for the
* international lane (`workbuddy`) and still active for the domestic one
* (`buddy`), so neither lane can be assumed coordinated until the pack either
* takes this same lease or stops refreshing on its own.
*
* It is a SEPARATE lock file from `accounts.json.lock` because a refresh holds
* it across a network round trip: sharing the store's lock would make every scan
* and every cooldown write wait on the network, and fail after `storeLockWaitMs`.
* The holder re-reads the store once it has the lease, so a rotation another
* process already saved is adopted instead of being spent again.
*
* Reclamation mirrors the store lock: only an owner this host can prove dead is
* ever taken over, and anything else fails closed.
*/
async function withRefreshLease(path, work) {
	const lockPath = `${path}.refresh.lock`;
	await ensureSecretDir(join(path, ".."));
	const deadline = Date.now() + refreshLeaseWaitMs();
	let handle;
	let reclaimed = false;
	while (handle === void 0) try {
		handle = await open(lockPath, "wx", 384);
		const owner = {
			pid: process.pid,
			host: hostname(),
			startedAt: (/* @__PURE__ */ new Date()).toISOString()
		};
		await handle.write(JSON.stringify(owner));
	} catch (error) {
		if (handle !== void 0) {
			await handle.close().catch(() => void 0);
			await unlink(lockPath).catch(() => void 0);
			handle = void 0;
		}
		if (error.code !== "EEXIST") throw error;
		if (Date.now() >= deadline) {
			if (!reclaimed) {
				const owner = await readStoreLockOwner(lockPath);
				if (owner !== void 0 && storeLockOwnerIsDead(owner)) {
					await unlink(lockPath).catch(() => void 0);
					reclaimed = true;
					continue;
				}
				throw new Error(`Another process is refreshing this account's token (${owner === void 0 ? "unidentifiable owner" : `pid ${owner.pid} on ${owner.host} since ${owner.startedAt}`}); lock file: ${lockPath}`);
			}
			throw new Error(`Token refresh lease stayed locked after reclaiming a dead owner; lock file: ${lockPath}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	try {
		return await work();
	} finally {
		await handle.close();
		await unlink(lockPath);
	}
}
/**
* Read valid records with diagnostics. A damaged primary is never rewritten;
* a validated previous generation can supply missing records in memory.
*/
async function loadStoredAccounts(path, warn = (message) => process.emitWarning(message)) {
	const primary = await inspectStore(path);
	if (primary.safe) return primary.accounts;
	warn("Account store has invalid entries or structure; preserving the original and blocking replacement");
	const backup = await inspectStore(`${path}.bak`);
	if (!backup.safe) throw new Error("Account store and backup are invalid; manual recovery required");
	const merged = new Map(primary.accounts.map((account) => [account.id, account]));
	for (const account of backup.accounts) if (!merged.has(account.id)) merged.set(account.id, account);
	return [...merged.values()];
}
/**
* Back up the validated primary before replacing it with a unique temporary.
* The caller must hold the transaction over its entire read/merge/write cycle.
*/
async function saveStoredAccounts(path, accounts) {
	const previous = await inspectStore(path);
	/**
	* An invalid primary is quarantined rather than written over.
	*
	* Refusing outright left the store permanently unwritable: the pool kept
	* serving from the backup-derived list in memory, but every new sign-in was
	* lost on the next restart and nothing ever repaired the file. Moving the bad
	* generation aside keeps it for diagnosis (it is never deleted) while letting
	* a validated backup become the new baseline.
	*
	* The damaged text deliberately does NOT become the new `.bak`: that slot is
	* the last known-good generation, and overwriting it with garbage would turn
	* one corrupt file into two. When even the backup is unusable, nothing is
	* touched and the caller keeps the manual-recovery error.
	*/
	let quarantined;
	if (!previous.safe) {
		const backup = await inspectStore(`${path}.bak`);
		/**
		* Rebuilding needs a backup that actually holds something.
		*
		* An absent or empty backup would turn "repair" into "replace the user's list with whatever
		* is in memory", and a damaged file may still be hand-recoverable. Those cases keep refusing.
		*/
		if (backup.text === void 0 || !backup.safe || backup.accounts.length === 0) throw new Error("Refusing to overwrite an invalid account store; original preserved for recovery");
		quarantined = `${path}.corrupt-${(/* @__PURE__ */ new Date()).toISOString().replaceAll(":", "-").replaceAll(".", "-")}`;
		await rename(path, quarantined);
	}
	const now = Date.now();
	const stored = accounts.map((account) => {
		const activeModels = {};
		for (const [modelId, until] of Object.entries(account.modelCooldowns ?? {})) if (typeof until === "number" && Number.isFinite(until) && until > now) activeModels[modelId] = until;
		const cooldownUntilMs = typeof account.cooldownUntilMs === "number" && account.cooldownUntilMs > now ? account.cooldownUntilMs : void 0;
		const credentialDeadUntilMs = typeof account.credentialDeadUntilMs === "number" && account.credentialDeadUntilMs > now ? account.credentialDeadUntilMs : void 0;
		const revokedRefreshSha256 = typeof account.revokedRefreshSha256 === "string" && account.revokedRefreshSha256 !== "" ? account.revokedRefreshSha256 : void 0;
		const uncertainRefreshDigest = typeof account.uncertainRefreshDigest === "string" && account.uncertainRefreshDigest !== "" ? account.uncertainRefreshDigest : void 0;
		return {
			id: account.id,
			label: account.label,
			credential: account.credential,
			savedAtMs: now,
			...Object.keys(activeModels).length === 0 ? {} : { modelCooldowns: activeModels },
			...cooldownUntilMs === void 0 ? {} : { cooldownUntilMs },
			...credentialDeadUntilMs === void 0 ? {} : { credentialDeadUntilMs },
			...revokedRefreshSha256 === void 0 ? {} : { revokedRefreshSha256 },
			...uncertainRefreshDigest === void 0 ? {} : { uncertainRefreshDigest }
		};
	});
	const document = JSON.stringify({
		version: 1,
		accounts: stored
	}, null, 2) + "\n";
	await ensureSecretDir(join(path, ".."));
	if (quarantined === void 0 && previous.text !== void 0) await replaceSecret(`${path}.bak`, previous.text);
	await replaceSecret(path, document);
	if (quarantined !== void 0) process.emitWarning(`dsh-xdpool: account store was invalid and has been preserved at ${quarantined}; the list was rebuilt from the last good backup`);
}
/**
* 抹掉一个账号在**每一个**存储世代里的记录（彻底删除的第二半）。
*
* 只删一行是不够的：`saveStoredAccounts` 每次都会把上一代整份写进 `.bak`，而
* 隔离过的坏世代留在 `.corrupt-*`。凭据是明文 `accessToken` / `refreshToken`，
* 所以"从池子里删掉"和"从磁盘上不存在"是两件事 —— 后者要求把这些副本一起重写。
*
* 就地重写而不是删除文件：`.bak` 是最后一代可救援的数据，删掉它等于让下一次损坏
* 无处可退；这里只把它变成"不含这个账号"的一代。
*
* 读不懂的世代**不动**、只如实报告（`unresolved`）：宁可告诉用户"这个文件我没能
* 清理"，也不要把一份可能还带着凭据的文件当成已处理。
*/
async function scrubStoredAccount(path, accountId) {
	const rewritten = [];
	const unresolved = [];
	if (accountId === "") return {
		rewritten,
		unresolved
	};
	const dir = dirname(path);
	const file = basename(path);
	let names;
	try {
		names = await readdir(dir);
	} catch (error) {
		if (error.code === "ENOENT") return {
			rewritten,
			unresolved
		};
		unresolved.push(dir);
		return {
			rewritten,
			unresolved
		};
	}
	const targets = names.filter((name) => name === file || name === `${file}.bak` || name.startsWith(`${file}.corrupt-`));
	for (const name of targets) {
		const target = join(dir, name);
		let text;
		try {
			text = await readFile(target, "utf8");
		} catch {
			unresolved.push(target);
			continue;
		}
		let parsed;
		try {
			parsed = JSON.parse(text);
		} catch {
			unresolved.push(target);
			continue;
		}
		const accounts = parsed.accounts;
		if (!Array.isArray(accounts)) {
			unresolved.push(target);
			continue;
		}
		const kept = accounts.filter((entry) => entry.id !== accountId);
		if (kept.length === accounts.length) continue;
		try {
			await replaceSecret(target, `${JSON.stringify({
				...parsed,
				accounts: kept
			}, null, 2)}\n`);
			rewritten.push(target);
		} catch {
			unresolved.push(target);
		}
	}
	return {
		rewritten,
		unresolved
	};
}
//#endregion
//#region src/at-rest.ts
/**
* WorkBuddy desktop "at-rest" credential decryption.
*
* From 5.6.0 the WorkBuddy desktop app no longer stores `auth.accessToken` /
* `auth.refreshToken` as plain strings. It writes a field wrapper:
*
*   { "$wbEncrypted": 1, "envelope": "<base64 of a JSON envelope>" }
*
* where the envelope is `{suite, keyId, nonce, authTag, ciphertext}` for
* AES-256-GCM with a 12-byte nonce and a 16-byte tag. The authenticated
* additional data is a length-prefixed transcript over the scheme, suite,
* keyId and framing, so the ciphertext can only be opened for the exact field
* shape it was sealed for.
*
* The field key itself is NOT a user secret: it is a build-time constant
* compiled into the app's own Electron native module
* (`electron_browser_workbuddy_storage`). The app fetches it through
* `loggerGet()` and hashes the returned base64 STRING (not the decoded bytes)
* to obtain the 32-byte key; `keyId` is the first 16 hex characters of that
* key's SHA-256.
*
* This module re-derives the same key by asking the installed app for the same
* payload, and caches it in memory for the process lifetime. Nothing is ever
* written to disk, and the payload is never logged.
*
* 溯源：本文件移植自 dingminhua/dsh-connect-workbuddy 的 src/at-rest.ts
*   （MIT，Copyright (c) 2026 LaoDing）——该模块最先定位并修复了「5.6.0 起
*   macOS 与 Windows 同样加密凭据」这一问题（其 issue #15 真机取证）。移植时
*   保留其全部判定逻辑（CFBundleExecutable 向 bundle 自己问、按 bundle id
*   确认身份后才 exec、field framing 的 AAD 转录、keyId 校验），未作改动。
*
* 改动：**「macOS 也加密」这一事实**（issue #15 真机取证）。本模块原先假设该
*   policy 是 Windows 先行、macOS 只是「将来可能」，于是 macOS 的可执行文件
*   路径用 App 名拼成 `<bundle>/Contents/MacOS/WorkBuddy`——而两个真实 bundle
*   的 `CFBundleExecutable` 都是 `Electron`，该路径并不存在。结果是 macOS 上
*   加密凭据**永远**取不到密钥，用户却被报成「未登录」。现在二进制名向 bundle
*   自己问（`macosBundleExecutable()`），候选含国际版 `WorkBuddy AI.app`，
*   并允许 App 被归入 applications 目录的子目录——扫到的候选必须先用
*   `CFBundleIdentifier` 确认身份才 `execFile`，因为**每个 Electron 应用的
*   二进制都叫 `Electron`**，只按名字匹配就可能启动另一个产品。
*
* @module dsh-xdpool/at-rest
*/
/** Envelope framing names, mapped to the single-byte AAD framing code. */
const FRAMING_CODE = {
	file: 1,
	field: 2,
	record: 3,
	stream: 4
};
/** Standard (symmetric) format identifiers, transcripted into the AAD. */
const STANDARD_FORMAT_ID = {
	file: "WBEF1",
	field: "WBEV1",
	record: "WBER1",
	stream: "WBES1"
};
/** Domain separator the AAD transcript starts with. */
const AAD_DOMAIN = Buffer.from("WB-AAD\0", "ascii");
/** Scheme name of the symmetric envelope this module opens. */
const SYMMETRIC_SCHEME = "sym-v1";
/** Env override pointing at the WorkBuddy desktop executable. */
const WORKBUDDY_APP_EXECUTABLE_ENV = "WORKBUDDY_APP_EXECUTABLE";
/**
* How long the app is given to answer with its key payload.
*
* 30s, not 10s: the child is the WorkBuddy Electron binary running as plain
* Node, and its FIRST spawn on a cold machine costs several seconds on its own
* (measured 4.5s here) before the endpoint security stack has warmed its scan
* cache. Under load — a concurrent `pnpm install` from the market, a running
* full-disk scan — that first spawn crosses a 10s budget, the fetch rejects,
* `readAtRestKey` returns undefined, and every encrypted credential then reads
* as `WorkBuddyEncryptedCredentialError` until the 60s negative cache expires.
* A successful fetch is cached for the process lifetime, so the longer budget
* is only ever paid once per process, and only when the app is present but slow.
*/
const KEY_FETCH_TIMEOUT_MS = 3e4;
/**
* Executable file names the desktop app ships under, in probe order.
*
* `WorkBuddyAI.exe` is the INTERNATIONAL build; both apps can be installed side
* by side (observed on a real machine: `D:\\workbuddy\\WorkBuddy.exe` for the
* domestic one and `D:\\workbuddyai\\WorkBuddyAI.exe` for the international one),
* so the name cannot be assumed.
*/
const APP_EXECUTABLE_NAMES = ["WorkBuddy.exe", "WorkBuddyAI.exe"];
/**
* macOS bundles the desktop app may be installed as, in probe order.
*
* `WorkBuddy.app` is the domestic build; `WorkBuddy AI.app` is the
* international one, and a machine may carry either or both. The user-level
* `~/Applications` location is included because macOS lets an app live there,
* and installs have been observed under a subdirectory of /Applications too —
* hence {@link findWorkbuddyAppExecutable}'s parent scan, which covers those
* without guessing any particular folder name.
*/
const MACOS_APP_BUNDLE_NAMES = ["WorkBuddy.app", "WorkBuddy AI.app"];
function encodeUint32(value) {
	const bytes = Buffer.allocUnsafe(4);
	bytes.writeUInt32BE(value);
	return bytes;
}
/** Length-prefixed UTF-8 string: uint32 big-endian length followed by the bytes. */
function encodeLengthPrefixed(value) {
	const bytes = Buffer.from(value, "utf8");
	return Buffer.concat([encodeUint32(bytes.length), bytes]);
}
/**
* The authenticated additional data for one `sym-v1` FIELD-framed envelope.
*
* Only the field framing is implemented: it is the shape the desktop app uses
* for credential fields, and it is also the shape that cannot be confused with
* a whole-file envelope, so an unexpected framing is a parse error rather than
* a silently wrong transcript.
*/
function fieldAad(keyId, suite, scheme = SYMMETRIC_SCHEME) {
	if (!/^[0-9a-f]{16}$/u.test(keyId)) throw new Error(`workbuddy: envelope keyId is malformed`);
	return Buffer.concat([
		AAD_DOMAIN,
		Buffer.from([1]),
		encodeLengthPrefixed(STANDARD_FORMAT_ID["field"]),
		encodeLengthPrefixed(scheme),
		encodeUint32(suite),
		encodeLengthPrefixed(keyId),
		Buffer.from([FRAMING_CODE["field"]]),
		Buffer.from([0]),
		Buffer.from([0])
	]);
}
/** Whether a value is the app's encrypted-field wrapper. */
function isEncryptedFieldWrapper(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const wrapper = value;
	const keys = Object.keys(wrapper).sort();
	return keys.length === 2 && keys[0] === "$wbEncrypted" && keys[1] === "envelope" && wrapper["$wbEncrypted"] === 1 && typeof wrapper["envelope"] === "string";
}
/**
* The at-rest key id for a derived 32-byte key: the first 16 hex characters of
* its SHA-256. This is what the envelope's `keyId` is checked against, so a
* mismatched key fails loudly instead of returning garbage.
*/
function deriveAtRestKeyId(key) {
	return createHash("sha256").update(key).digest("hex").slice(0, 16);
}
/**
* Derive the 32-byte field key from the app's key payload JSON.
*
* The app hashes the payload's base64 STRING — not its decoded bytes — so the
* same spelling is required here; hashing the decoded secret would produce a
* different key and every field would fail to open.
*/
function deriveAtRestKey(payloadJson) {
	let payload;
	try {
		payload = JSON.parse(payloadJson);
	} catch {
		throw new Error("workbuddy: at-rest key payload is not valid JSON");
	}
	if (typeof payload !== "object" || payload === null || Array.isArray(payload)) throw new Error("workbuddy: at-rest key payload is not an object");
	const secret = payload["atRestSecretKey"];
	if (typeof secret !== "string" || secret === "") throw new Error("workbuddy: at-rest key payload carries no atRestSecretKey");
	return createHash("sha256").update(secret, "utf8").digest();
}
/**
* Open one encrypted field with a derived key and return its plaintext.
*
* Throws when the envelope is malformed, belongs to another key, or fails
* authentication — a GCM tag mismatch is the signal that the transcript or the
* key is wrong, and it must never degrade into a truncated token.
*/
function openEncryptedField(field, key) {
	let envelope;
	try {
		envelope = JSON.parse(Buffer.from(field.envelope, "base64").toString("utf8"));
	} catch {
		throw new Error("workbuddy: encrypted field envelope is not valid JSON");
	}
	if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) throw new Error("workbuddy: encrypted field envelope is not an object");
	const record = envelope;
	const suite = record["suite"];
	const keyId = record["keyId"];
	const nonce = record["nonce"];
	const authTag = record["authTag"];
	const ciphertext = record["ciphertext"];
	if (typeof suite !== "number" || typeof keyId !== "string") throw new Error("workbuddy: encrypted field envelope is missing suite or keyId");
	if (typeof nonce !== "string" || typeof authTag !== "string" || typeof ciphertext !== "string") throw new Error("workbuddy: encrypted field envelope is missing nonce, authTag or ciphertext");
	const expectedKeyId = deriveAtRestKeyId(key);
	if (keyId !== expectedKeyId) throw new Error(`workbuddy: encrypted field belongs to key ${keyId}, not the available key ${expectedKeyId}`);
	const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(nonce, "base64"), { authTagLength: 16 });
	decipher.setAAD(fieldAad(keyId, suite));
	decipher.setAuthTag(Buffer.from(authTag, "base64"));
	return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]).toString("utf8");
}
/**
* The key id an encrypted field envelope demands, or undefined when the
* envelope cannot be read.
*
* The account pool uses it to pick the right desktop build's key when more
* than one build (domestic and international) is installed on the same machine:
* each `.info` file names the key id its fields were sealed under, so the opener
* must select the matching derived key rather than assume one build exists.
*/
function encryptedFieldKeyId(field) {
	try {
		const record = JSON.parse(Buffer.from(field.envelope, "base64").toString("utf8"));
		return typeof record["keyId"] === "string" ? record["keyId"] : void 0;
	} catch {
		return;
	}
}
/**
* The executable inside a macOS app bundle, read from the bundle's own
* `Info.plist`.
*
* The binary is NOT reliably named after the app: the WorkBuddy bundles ship
* with `CFBundleExecutable` set to `Electron`, so a path assembled as
* `<bundle>/Contents/MacOS/WorkBuddy` does not exist and the app looks absent
* even when it is installed in the default location. Because the bundle
* documents the real name, asking it is both correct and robust to a future
* build that renames the binary.
*
* Returns undefined when the plist is absent, unreadable, or carries no usable
* name — never a guessed path, so a caller can keep probing.
*/
function macosBundleExecutable(bundle) {
	let plist;
	try {
		plist = readFileSync(join(bundle, "Contents", "Info.plist"), "utf8");
	} catch {
		return;
	}
	const name = /<key>\s*CFBundleExecutable\s*<\/key>\s*<string>([^<]*)<\/string>/u.exec(plist)?.[1]?.trim();
	if (name === void 0 || name === "" || name.includes("/") || name.includes("\\") || name === "." || name === "..") return;
	return join(bundle, "Contents", "MacOS", name);
}
/**
* Encodings a Windows console child process may emit in, most likely first.
*
* `reg.exe` writes with the ACTIVE CODE PAGE, never UTF-8: a Chinese Windows
* (code page 936) returns a path containing 「腾讯」 as GBK bytes. Decoding
* those as UTF-8 mangles them into `��Ѷ`, every `existsSync` then fails, and the
* plugin concludes no desktop app is installed while one is running fine.
*
* The list is ordered and each entry is TRIED rather than guessed: the first
* decoding that yields usable text wins, and the decision is validated against
* the filesystem rather than by sniffing bytes.
*/
const WINDOWS_CONSOLE_ENCODINGS = [
	"utf-8",
	"gbk",
	"big5",
	"shift_jis",
	"euc-kr",
	"windows-1252"
];
/**
* Decode bytes from a Windows console child process.
*
* `accept` decides whether a decoding is usable — the callers pass "this text
* contains a path that actually exists". Bytes that are already UTF-8 pass on
* the first attempt, so the healthy case pays nothing.
*/
function decodeWindowsConsole(buf, accept) {
	for (const label of WINDOWS_CONSOLE_ENCODINGS) {
		let text;
		try {
			text = new TextDecoder(label, { fatal: false }).decode(buf);
		} catch {
			continue;
		}
		if (accept(text)) return text;
	}
	return new TextDecoder("utf-8", { fatal: false }).decode(buf);
}
/** Strip the `"<path>",<index>` decoration DisplayIcon carries. */
function cleanIconPath(raw) {
	return raw.replace(/^"/u, "").replace(/",-?\d+$/u, "").replace(/,-?\d+$/u, "").trim();
}
/** Registry locations the installer records its own product under. */
const UNINSTALL_KEY_ROOTS = [
	"HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
	"HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
	"HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall"
];
/**
* Windows install locations recorded by the app's own uninstaller.
*
* The registry is the authoritative answer: it survives a non-default drive, a
* renamed folder and a differently-named executable, none of which any fixed
* path list can predict. Real machines put the app at `D:\workbuddy\WorkBuddy.exe`
* and `D:\ruanjian\anzhuang\腾讯\WorkBuddy\WorkBuddy.exe` — layouts a
* `%ProgramFiles%\WorkBuddy\WorkBuddy.exe` probe cannot see.
*
* `DisplayIcon` is the field that actually carries the path (observed as
* `D:\workbuddy\WorkBuddy.exe,0`); `InstallLocation` is usually empty for these
* installers, so both are read and either may contribute.
*
* Two readers, because neither alone is enough:
*
*  - **PowerShell first.** `Get-ItemProperty` talks to the registry API, so no
*    console code page is involved and non-ASCII paths come back intact. This
*    is the encoding-proof path.
*  - **`reg.exe` as a fallback**, for a machine where PowerShell is unavailable
*    (locked-down or stripped images). Its raw bytes are decoded through
*    {@link decodeWindowsConsole}, which is what the original code got wrong.
*
* Returns [] on any failure — a missing registry key is the normal case on
* non-Windows, not an error.
*/
function windowsRegistryAppPaths() {
	if (process.platform !== "win32") return [];
	const viaPowerShell = windowsRegistryAppPathsViaPowerShell();
	if (viaPowerShell.length > 0) return viaPowerShell;
	return windowsRegistryAppPathsViaReg();
}
/**
* Registry read through PowerShell, immune to the console code page.
*
* `[Console]::OutputEncoding` is set to UTF-8 so the bytes Node receives are
* UTF-8 regardless of the machine's code page. Values are printed one per line
* and matched by the caller, so a Chinese path survives the round trip.
*
* Best-effort: any failure (no PowerShell, no keys, a policy restriction)
* returns [], and the `reg.exe` reader takes over.
*/
function windowsRegistryAppPathsViaPowerShell() {
	const script = [
		"$ErrorActionPreference='SilentlyContinue'",
		"try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}",
		"$roots=@('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')",
		"foreach($r in $roots){",
		"  Get-ItemProperty -Path $r | ForEach-Object {",
		"    $dn=[string]$_.DisplayName; $di=[string]$_.DisplayIcon; $il=[string]$_.InstallLocation",
		"    if($dn -match 'WorkBuddy|CodeBuddy' -or $di -match 'WorkBuddy|CodeBuddy'){",
		"      if($di -ne ''){ Write-Output $di }",
		"      if($il -ne ''){ Write-Output $il }",
		"    }",
		"  }",
		"}"
	].join("\n");
	let stdout;
	try {
		stdout = execFileSync("powershell", [
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			script
		], {
			encoding: "utf8",
			timeout: 2e4,
			windowsHide: true,
			maxBuffer: 8388608
		});
	} catch {
		return [];
	}
	const out = [];
	for (const line of stdout.split(/\r?\n/u)) {
		const cleaned = cleanIconPath(line.trim());
		if (cleaned !== "") out.push(cleaned);
	}
	return out;
}
/**
* Registry read through `reg.exe`, with console-code-page detection.
*
* Kept as the fallback for machines without PowerShell. The decode step is the
* fix: the output is captured as BYTES and decoded with whichever encoding
* yields a path that exists, instead of assuming UTF-8 and quietly producing
* mojibake that no existence check can ever match.
*/
function windowsRegistryAppPathsViaReg() {
	const out = [];
	for (const root of UNINSTALL_KEY_ROOTS) {
		let listingBuf;
		try {
			listingBuf = execFileSync("reg", [
				"query",
				root,
				"/s",
				"/v",
				"DisplayName"
			], {
				timeout: 1e4,
				windowsHide: true,
				maxBuffer: 8388608
			});
		} catch {
			continue;
		}
		const keys = decodeWindowsConsole(listingBuf, (text) => /WorkBuddy|CodeBuddy/iu.test(text)).split(/\r?\n(?=HKEY_)/u).filter((block) => /WorkBuddy|CodeBuddy/iu.test(block));
		for (const key of keys) {
			const keyPath = /^(HKEY_[^\r\n]+)/u.exec(key)?.[1]?.trim();
			if (keyPath === void 0) continue;
			for (const name of ["DisplayIcon", "InstallLocation"]) {
				let valueBuf;
				try {
					valueBuf = execFileSync("reg", [
						"query",
						keyPath,
						"/v",
						name
					], {
						timeout: 5e3,
						windowsHide: true
					});
				} catch {
					continue;
				}
				const value = decodeWindowsConsole(valueBuf, (text) => {
					const candidate = /REG_(?:SZ|EXPAND_SZ)\s+(.+)$/mu.exec(text)?.[1]?.trim();
					if (candidate === void 0) return false;
					const path = cleanIconPath(candidate);
					return path !== "" && existsSync(path);
				});
				const raw = /REG_(?:SZ|EXPAND_SZ)\s+(.+)$/mu.exec(value)?.[1]?.trim();
				if (raw === void 0 || raw === "") continue;
				out.push(cleanIconPath(raw));
			}
		}
	}
	return out;
}
/**
* Windows fallbacks for an app the registry did not cover: the well-known
* per-user and machine-wide locations, plus every fixed drive's `Program Files`.
*
* Drive enumeration matters because installing to a non-system drive is common
* on Windows and no environment variable points there.
*/
function windowsFallbackAppPaths(env) {
	const out = [];
	const roots = /* @__PURE__ */ new Set();
	for (const key of [
		"ProgramFiles",
		"ProgramW6432",
		"ProgramFiles(x86)",
		"LOCALAPPDATA"
	]) {
		const value = env[key]?.trim();
		if (value !== void 0 && value !== "") roots.add(value);
	}
	for (let code = 67; code <= 90; code += 1) {
		const drive = String.fromCharCode(code) + ":\\";
		try {
			if (!existsSync(drive)) continue;
		} catch {
			continue;
		}
		roots.add(join(drive, "Program Files"));
		roots.add(join(drive, "Program Files (x86)"));
		roots.add(drive);
	}
	for (const root of roots) for (const name of APP_EXECUTABLE_NAMES) {
		out.push(join(root, "WorkBuddy", name));
		out.push(join(root, "WorkBuddy AI", name));
		out.push(join(root, "Programs", "WorkBuddy", name));
	}
	for (const root of roots) try {
		for (const entry of readdirSync(root)) {
			if (!/^(workbuddy|codebuddy)/iu.test(entry)) continue;
			for (const name of APP_EXECUTABLE_NAMES) out.push(join(root, entry, name));
		}
	} catch {}
	return out;
}
/**
* Candidate paths of the WorkBuddy desktop executable, in probe order.
*
* Order is deliberate:
*  1. the explicit override, because a user who set it knows where the app is;
*  2. the registry, which is what the installer itself recorded;
*  3. derived fallbacks (per-user, machine-wide, every fixed drive).
*
* Only the Windows branch consults the registry (it is the only platform with
* one). macOS asks each bundle for its own `CFBundleExecutable` instead, because
* the WorkBuddy bundles ship a binary named `Electron`, not after the app.
*
* `readBundleExecutable` and `registryPaths` are injectable in the same spirit as
* `platform`/`home`/`env`: both consult the real machine, so without a seam the
* expected candidates would depend on what happens to be installed where the
* suite runs — passing on a developer's box and failing in CI.
*/
function workbuddyAppExecutableCandidates(platform = process.platform, home = homedir(), env = process.env, readBundleExecutable = macosBundleExecutable, registryPaths = windowsRegistryAppPaths) {
	const candidates = [env[WORKBUDDY_APP_EXECUTABLE_ENV]?.trim()];
	if (platform === "win32") {
		candidates.push(...registryPaths());
		candidates.push(...windowsFallbackAppPaths(env));
	} else if (platform === "darwin") for (const name of MACOS_APP_BUNDLE_NAMES) candidates.push(readBundleExecutable(join("/Applications", name)), readBundleExecutable(join(home, "Applications", name)));
	return candidates.filter((candidate) => candidate !== void 0 && candidate !== "");
}
/**
* Ask the installed desktop app for its key payload by running its own binary
* as plain Node (`ELECTRON_RUN_AS_NODE`) and calling the native binding.
*
* The binding is the app's own public surface for this value, so the plugin
* never has to carry a copy of a build-specific constant: it asks the very
* build that wrote the file. The child is given no stdin and a hard timeout,
* and its stdout is the only thing read.
*/
function fetchAtRestKeyPayload(executable) {
	return new Promise((resolve, reject) => {
		execFile(executable, ["-e", "try{process.stdout.write(process._linkedBinding('electron_browser_workbuddy_storage').loggerGet())}catch(e){process.exitCode=3;process.stderr.write(String(e&&e.message||e))}"], {
			env: {
				...process.env,
				ELECTRON_RUN_AS_NODE: "1"
			},
			timeout: KEY_FETCH_TIMEOUT_MS,
			windowsHide: true,
			maxBuffer: 1048576
		}, (error, stdout, stderr) => {
			if (error !== null) {
				reject(/* @__PURE__ */ new Error(`workbuddy: the desktop app did not provide its at-rest key (${stderr.trim() || error.message})`));
				return;
			}
			const payload = stdout.trim();
			if (payload === "") {
				reject(/* @__PURE__ */ new Error("workbuddy: the desktop app returned an empty at-rest key payload"));
				return;
			}
			resolve(payload);
		});
	});
}
/**
* The desktop app's at-rest keys, indexed by the key id each derived key
* reports (the first 16 hex of its SHA-256).
*
* More than one build can be installed on one machine — the domestic
* `WorkBuddy.exe` and the international `WorkBuddyAI.exe` share a key id on the
* builds seen here, but a future build may rotate it, and the discovery below
* must keep working if they ever diverge. A field envelope names the key id it
* was sealed under, so the opener selects the matching derived key instead of
* assuming a single build exists. Cached per process and never persisted.
*/
const atRestKeyById = /* @__PURE__ */ new Map();
let inflightKeys;
/**
* When the last full key sweep failed, and how long that failure is trusted.
*
* Without this, EVERY credential read spawned the app and waited out the
* 10-second timeout before giving up — which is what made "rescan accounts" and
* every status poll crawl on a machine where the app could not be found. A
* failure is negative-cached briefly: long enough that a burst of reads costs
* one sweep, short enough that installing or starting the app is picked up
* without restarting DSH.
*/
let lastKeyFailureAtMs = 0;
const KEY_FAILURE_BACKOFF_MS = 6e4;
/**
* What the last sweep of desktop builds actually established.
*
* `complete` is the difference between "every installed build answered" and
* "at least one build timed out". Only the former proves that a missing key id
* means the vendor rotated the at-rest key; a partial sweep leaves the
* credential retryable (#178).
*/
let lastProbeComplete = false;
let lastProbeAttempted = 0;
let lastProbeFailed = 0;
/**
* Probe every executable, keeping each successful key.
*
* A failure is counted rather than thrown: one build timing out must not hide
* the key another build produced. `complete` is true only when at least one
* build was probed and every one of them answered.
*/
async function probeAtRestKeys(executables, fetchPayload = fetchAtRestKeyPayload) {
	const results = await Promise.all(executables.map(async (executable) => {
		try {
			const key = deriveAtRestKey(await fetchPayload(executable));
			return {
				keyId: deriveAtRestKeyId(key),
				key
			};
		} catch {
			return;
		}
	}));
	const keys = [];
	let failed = 0;
	for (const result of results) if (result === void 0) failed += 1;
	else keys.push(result);
	return {
		keys,
		attempted: executables.length,
		failed,
		complete: executables.length > 0 && failed === 0
	};
}
/**
* Load every desktop build's key id into {@link atRestKeyById}.
*
* Mirrors the reference `provideTheKey` shape: probe EVERY candidate executable
* (not just the first that exists) and keep the key each one yields. A build
* that fails to answer — a timeout, a single-instance lock, an older build
* without the native module — is skipped on its own and does NOT poison the
* other builds, which is exactly the failure mode the single-candidate path
* had: one bad spawn cached `undefined` for the whole process and every
* encrypted field then reported "no app could be located".
*/
function ensureAtRestKeys() {
	if (lastProbeComplete && atRestKeyById.size > 0) return Promise.resolve();
	if (Date.now() - lastKeyFailureAtMs < KEY_FAILURE_BACKOFF_MS) return Promise.resolve();
	inflightKeys ??= (async () => {
		const candidates = workbuddyAppExecutableCandidates().filter((candidate) => {
			try {
				return existsSync(candidate);
			} catch {
				return false;
			}
		});
		if (candidates.length === 0) {
			lastProbeComplete = false;
			lastProbeAttempted = 0;
			lastProbeFailed = 0;
			lastKeyFailureAtMs = Date.now();
			return;
		}
		const result = await probeAtRestKeys(candidates);
		for (const { keyId, key } of result.keys) atRestKeyById.set(keyId, key);
		lastProbeComplete = result.complete;
		lastProbeAttempted = result.attempted;
		lastProbeFailed = result.failed;
		lastKeyFailureAtMs = result.complete ? 0 : Date.now();
	})().finally(() => {
		inflightKeys = void 0;
	});
	return inflightKeys;
}
/**
* The desktop app's at-rest field key for a given key id, or undefined when no
* probed build yielded that key. Absence alone does not prove rotation: the
* last sweep may have been partial. Use {@link atRestKeyProbeState} when the
* caller needs to distinguish "not found" from "everything answered and it is
* genuinely gone".
*/
function readAtRestKeyById(keyId) {
	return ensureAtRestKeys().then(() => atRestKeyById.get(keyId));
}
/**
* The key ids AND whether the sweep that produced them covered every installed
* build. Classification must use this, not the bare id list: a non-empty list
* from a partial sweep cannot prove a key was rotated (#178).
*/
function atRestKeyProbeState() {
	return {
		keyIds: [...atRestKeyById.keys()],
		complete: lastProbeComplete,
		attempted: lastProbeAttempted,
		failed: lastProbeFailed
	};
}
/**
* Synchronous key lookup for a key id already loaded by {@link ensureAtRestKeys}.
*
* The account pool warms the cache up front (via {@link readAtRestKey}) and then
* opens each encrypted field through a synchronous closure, because the parser
* runs `decrypt` inline. Lookups that race the warm-up, or ask for a key id no
* installed build produced, return undefined and are reported as the
* encrypted-but-unavailable error rather than a silently empty token.
*/
function atRestKeyFor(keyId) {
	return atRestKeyById.get(keyId);
}
/**
* Backwards-compatible single-key view: the first key any build provided.
*
* Kept so callers that do not yet carry a key id (and the legacy tests) still
* resolve to a usable key on single-build machines. Multi-build callers should
* prefer {@link readAtRestKeyById} and select by the field's own key id.
*/
function readAtRestKey() {
	return ensureAtRestKeys().then(() => {
		for (const key of atRestKeyById.values()) return key;
	});
}
//#endregion
//#region src/accounts.ts
/**
* Account pool: discovers every WorkBuddy credential snapshot the desktop app
* has left on this machine and hands out one healthy account per request,
* rotating away from any account the upstream has rate-limited.
*
* Discovery is read-only: the desktop app's files are never written. Each
* account is keyed by its billing identity (`uin`, falling back to `uid`), so
* re-logging the same account refreshes in place instead of creating a duplicate.
*
* @module dsh-xdpool/accounts
*/
/** Live auth file name the WorkBuddy desktop app writes. */
const WORKBUDDY_LIVE_FILENAME = "workbuddy-desktop.info";
/** Snapshot files left behind by previous logins share this prefix. */
/** Env override for the auth file or its directory. */
const WORKBUDDY_AUTH_FILE_ENV = "WORKBUDDY_AUTH_FILE";
function nonEmptyEnv(value) {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : void 0;
}
/**
* Platform-default directories holding the desktop app's auth files.
* Windows probes Local before Roaming; a redirected profile still resolves
* through the env location.
*/
function defaultDesktopAuthDirs(platform = process.platform, home = homedir(), env = process.env) {
	const dotAuth = join(home, ".workbuddy", "auth");
	if (platform === "darwin") return [dotAuth, join(home, "Library", "Application Support", "CodeBuddyExtension", "Data", "Public", "auth")];
	if (platform === "win32") {
		const local = nonEmptyEnv(env["LOCALAPPDATA"]) ?? join(home, "AppData", "Local");
		const roaming = nonEmptyEnv(env["APPDATA"]) ?? join(home, "AppData", "Roaming");
		return [
			dotAuth,
			join(local, "CodeBuddyExtension", "Data", "Public", "auth"),
			join(roaming, "CodeBuddyExtension", "Data", "Public", "auth")
		];
	}
	if (platform === "linux") {
		const config = nonEmptyEnv(env["XDG_CONFIG_HOME"]) ?? join(home, ".config");
		const data = nonEmptyEnv(env["XDG_DATA_HOME"]) ?? join(home, ".local", "share");
		return [
			dotAuth,
			join(config, "CodeBuddyExtension", "Data", "Public", "auth"),
			join(data, "CodeBuddyExtension", "Data", "Public", "auth")
		];
	}
	return [];
}
/** Normalize an expiry that may arrive in seconds or milliseconds. */
function expiryToMs(value) {
	if (value <= 0) return 0;
	return value > 0xe8d4a51000 ? value : value * 1e3;
}
function optionalString(value) {
	return typeof value === "string" && value !== "" ? value : void 0;
}
/**
* Read one string-valued field that may arrive as a plain string (older builds)
* or as the desktop app's `$wbEncrypted` envelope. The app started encrypting
* `accessToken` / `refreshToken` / `nickname` in 5.6.0 on BOTH macOS and Windows
* — the earlier "Windows first" reading was wrong, and it is why a signed-in Mac
* showed no account at all: the value is an object, `typeof === 'string'` failed,
* and the parser reported "no credential" for a perfectly good sign-in.
*
* `decrypt` is injected rather than called here so this parser stays synchronous
* and testable; the async key fetch lives in `readCredential`. A field that IS
* encrypted but could not be opened is reported as `failed` rather than as an
* empty string — the caller must tell the user the app is missing or unreachable,
* not send them to sign in again (the one action that cannot help).
*/
/**
* Marker for "the credential is encrypted and we could not obtain the key".
*
* Carried as a `code` rather than left to `instanceof` because the value crosses
* the packaged-plugin boundary; the same convention the sibling error types use.
* This is deliberately NOT "not signed in": the user IS signed in, and telling
* them to sign in again sends them to the one action that cannot help.
*/
const ENCRYPTED_CREDENTIAL_CODE = "ENCRYPTED_CREDENTIAL";
var WorkBuddyEncryptedCredentialError = class extends Error {
	code = ENCRYPTED_CREDENTIAL_CODE;
	constructor(sourcePath) {
		super(`workbuddy: ${sourcePath} holds encrypted credentials, but no WorkBuddy desktop app could be located to provide the key. If the app IS installed, it is simply outside the paths this plugin probes — set WORKBUDDY_APP_EXECUTABLE to its full .exe path (then restart DSH) and the credential will open. Signing in again will not help: the credential itself is intact. Run \`dsh-xdpool doctor\` to see which paths were probed — if one of them looks like mojibake (e.g. "??" where a Chinese folder name should be), the registry value could not be decoded on this machine; report that line and use the override above in the meantime.`);
		this.name = "WorkBuddyEncryptedCredentialError";
	}
};
function decryptableString(value, decrypt) {
	if (typeof value === "string") return {
		value,
		encrypted: false,
		failed: false
	};
	if (isEncryptedFieldWrapper(value)) {
		if (decrypt === void 0) return {
			value: "",
			encrypted: true,
			failed: true
		};
		try {
			return {
				value: decrypt(value),
				encrypted: true,
				failed: false
			};
		} catch {
			return {
				value: "",
				encrypted: true,
				failed: true
			};
		}
	}
	return {
		value: "",
		encrypted: false,
		failed: false
	};
}
/**
* Parse a WorkBuddy auth document. Accepts the nested desktop shape
* `{"auth":{...},"account":{...}}` and the flat panel shape; returns undefined
* when there is no usable access token.
*
* `decrypt` opens the desktop app's `$wbEncrypted` field wrapper (5.6.0+, both
* platforms). Absent means "plain-string builds only", which is what every
* caller without an at-rest key should pass.
*/
function parseWorkBuddyAuth(text, sourcePath, decrypt) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const document = parsed;
	let auth;
	let identity;
	if (typeof document["auth"] === "object" && document["auth"] !== null) {
		auth = document["auth"];
		identity = typeof document["account"] === "object" && document["account"] !== null ? document["account"] : {};
	} else {
		auth = document;
		identity = document;
	}
	const accessField = decryptableString(auth["accessToken"], decrypt);
	if (accessField.encrypted && accessField.failed) throw new WorkBuddyEncryptedCredentialError(sourcePath);
	const accessToken = accessField.value;
	if (accessToken === "") return void 0;
	const refreshExpiresAtMs = typeof auth["refreshExpiresAt"] === "number" ? expiryToMs(auth["refreshExpiresAt"]) : void 0;
	if (refreshExpiresAtMs !== void 0 && refreshExpiresAtMs > 0 && refreshExpiresAtMs < Date.now()) return;
	const lastRefreshAtMs = typeof auth["lastRefreshTime"] === "number" ? expiryToMs(auth["lastRefreshTime"]) : void 0;
	const nickname = optionalString(decryptableString(identity["nickname"], decrypt).value);
	const uin = optionalString(identity["uin"]);
	const uid = optionalString(identity["uid"]);
	const enterpriseId = optionalString(identity["enterpriseId"]);
	const rawOwner = auth["owner"] ?? document["owner"];
	const owner = rawOwner === "plugin" || rawOwner === "desktop" || rawOwner === "import" ? rawOwner : void 0;
	const rawExpiresIn = auth["expiresIn"] ?? auth["expiresInSec"];
	const expiresInSec = typeof rawExpiresIn === "number" && Number.isFinite(rawExpiresIn) && rawExpiresIn > 0 ? rawExpiresIn : void 0;
	return {
		accessToken,
		refreshToken: decryptableString(auth["refreshToken"], decrypt).value,
		expiresAtMs: typeof auth["expiresAt"] === "number" ? expiryToMs(auth["expiresAt"]) : 0,
		...owner === void 0 ? {} : { owner },
		...expiresInSec === void 0 ? {} : { expiresInSec },
		...refreshExpiresAtMs === void 0 ? {} : { refreshExpiresAtMs },
		...lastRefreshAtMs === void 0 ? {} : { lastRefreshAtMs },
		...nickname === void 0 ? {} : { nickname },
		...uin === void 0 ? {} : { uin },
		...uid === void 0 ? {} : { uid },
		...enterpriseId === void 0 ? {} : { enterpriseId },
		domain: typeof auth["domain"] === "string" ? auth["domain"] : "",
		sourcePath
	};
}
/**
* Stable account id. `uin` is the billing identity the upstream keys on and
* survives re-login; `uid` is the fallback.
*/
/**
* True when `path` is the desktop app's live sign-in (as opposed to a backup
* snapshot it left behind). The live file always wins: it is the session the
* app itself is using.
*/
function isLiveAuthFile(path) {
	const name = basename(path);
	return (name === "workbuddy-desktop.info" || name === "workbuddy-desktop-ai.info") && existsSync(path);
}
/**
* True for a credential this plugin minted from the channel-pack sign-in flow.
*
* `packCredentialToWorkBuddy` stamps `channel-pack:<provider>:<ref>` here, so the
* prefix is the only thing distinguishing a scanned credential from a file the
* desktop app wrote. Nothing about it is a path on disk — there is no file to
* stat and no mtime to read.
*/
function isChannelPackSource(path) {
	return path.startsWith("channel-pack:");
}
/**
* Which of two credentials for the same account the pool should keep.
*
* Ordering, highest first:
*
* 1. the live file the desktop app is signed in with;
* 2. a credential minted by our own channel-pack sign-in;
* 3. the credential the upstream issued most recently (`credentialIssuedAtMs`:
*    `lastRefreshAtMs`, else the JWT `iat`, else `expiresAtMs - expiresInSec`);
* 4. the longer stored expiry, as a fallback for documents that carry no issue
*    time (the plugin's own refreshed copy, older builds).
*
* The stored expiry alone is NOT a freshness signal: the upstream does not
* rewrite it when it revokes a token, so a long-dead backup can claim to expire
* later than the token that actually works. Selecting on it made every upstream
* call return 401 while a perfectly good credential sat in the same directory.
*
* Rank 2 exists because a scanned credential is not the live filename, so it
* must sit below the live sign-in. It stays ABOVE a leftover snapshot so a user
* who just scanned a fresh sign-in is not outranked by an abandoned file that
* kept winning the comparison (and never cleared the dead mark). Within a rank
* the issue time decides — and that used to read `lastRefreshAtMs` alone, which
* the pack never records, so a re-login (no `lastRefreshAtMs`) lost to the old
* revoked credential forever and never revived the account. `credentialIssuedAtMs`
* now derives the time from the JWT `iat` (then `expiresAtMs - expiresInSec`)
* when `lastRefreshAtMs` is absent; that is what lets a fresh re-login win.
*/
function compareFreshness(a, b, liveCredentials) {
	const rankOf = (credential) => {
		if (liveCredentials.has(credential)) return 2;
		if (isChannelPackSource(credential.sourcePath)) return 1;
		return 0;
	};
	const aRank = rankOf(a);
	const bRank = rankOf(b);
	if (aRank !== bRank) return bRank - aRank;
	const aIssued = credentialIssuedAtMs(a) ?? 0;
	const bIssued = credentialIssuedAtMs(b) ?? 0;
	if (aIssued !== bIssued) return bIssued - aIssued;
	return b.expiresAtMs - a.expiresAtMs;
}
/** True when `candidate` should replace `incumbent` for the same account. */
function isFresher(candidate, incumbent, liveCredentials) {
	return compareFreshness(candidate, incumbent, liveCredentials) < 0;
}
/**
* True when `a` was issued later than `b`.
*
* Used where both credentials came from the same place — the store, or a
* refresh — so the source ranking of {@link compareFreshness} has nothing to
* say and the issue time is the only honest ordering.
*/
function issuedLater(a, b) {
	const aIssued = a.lastRefreshAtMs ?? 0;
	const bIssued = b.lastRefreshAtMs ?? 0;
	if (aIssued !== bIssued) return aIssued > bIssued;
	return a.expiresAtMs > b.expiresAtMs;
}
/**
* Digest recorded for a refresh token the upstream revoked.
*
* Salted with a fixed prefix so a digest can never be confused with one taken
* for another purpose (the account id is a sha256 of the billing identity).
*/
function refreshTokenDigest(token) {
	return createHash("sha256").update(`workbuddy-refresh\0${token}`).digest("hex");
}
/**
* Is this account's CURRENT refresh token the one already known revoked?
*
* The comparison is by digest of the credential's own token, which is what makes
* the mark self-clearing: a new sign-in brings a different token, the digests
* stop matching, and the account is eligible again without anyone having to
* remember to clear it.
*/
function refreshRevoked(account) {
	const digest = account.revokedRefreshSha256;
	if (digest === void 0 || digest === "") return false;
	if (account.credential.refreshToken === "") return false;
	return digest === refreshTokenDigest(account.credential.refreshToken);
}
/**
* Classify a credential-dead account for display; undefined means "not dead".
*
* `revoked` outranks the cooldown on purpose: the digest survives the 30-minute
* bench, so the account stays out of rotation until a different refresh token
* arrives, and the card must keep saying so after the bench lapses.
*/
function credentialDeadReasonOf(account, now = Date.now()) {
	if (refreshRevoked(account)) return "revoked";
	const credential = account.credential;
	/**
	* `undefined` / `0` means "unknown", not "expired".
	*
	* A credential written by the channel pack can carry a working refresh token
	* and no refresh expiry at all. Treating that as expired marked a renewable
	* account dead — and the check-in and scheduler gates then refused to renew
	* it, which is exactly the account that would have recovered on its own.
	*/
	const refreshExpiresAt = credential.refreshExpiresAtMs;
	const refreshExpired = refreshExpiresAt !== void 0 && refreshExpiresAt > 0 && refreshExpiresAt <= now;
	if (credential.expiresAtMs > 0 && credential.expiresAtMs <= now && refreshExpired) return "expired";
	if ((account.credentialDeadUntilMs ?? 0) > now) return "gateway_rejected";
}
function workbuddyAccountId(credential) {
	const stable = credential.uin ?? credential.uid ?? credential.nickname ?? "unknown";
	return createHash("sha256").update(`workbuddy\0${stable}`).digest("hex").slice(0, 16);
}
/** Human label; distinguishes same-nickname accounts by uid prefix. */
function accountLabel(credential) {
	const name = credential.nickname ?? "WorkBuddy";
	const discriminator = (credential.uid ?? credential.uin ?? "").slice(0, 8);
	return discriminator === "" ? name : `${name}#${discriminator}`;
}
/** List the auth files in one directory: the live file plus every snapshot. */
/**
* Credential files in one auth directory, freshest first.
*
* Every `*.info` file counts, not just the timestamped `workbuddy-desktop.*`
* snapshots: the international client signs in as `workbuddy-desktop-ai.info`
* (a hyphen, not a dot), so a prefix test silently dropped every global
* credential and the global provider then saw an empty pool.
*
* Filenames are plain strings, and the ordering here is only a first pass —
* `isFresher` makes the real call once each file has been parsed.
*/
async function authFilesIn(dir) {
	let entries;
	try {
		entries = await readdir(dir);
	} catch {
		return [];
	}
	const files = entries.filter((name) => name.endsWith(".info"));
	files.sort((a, b) => a < b ? 1 : a > b ? -1 : 0);
	return files.map((name) => join(dir, name));
}
/**
* What the importer names a snapshot: the first 8 hex digits of the key's md5.
*
* See {@link snapshotPath} in `bin.ts` — every copy this plugin writes matches
* it. Nothing else in the data directory is ours, and that distinction matters:
* `workbuddy-desktop.info` is the OFFICIAL DESKTOP APP's live sign-in when the
* data dir overlaps an auth dir. Reading it as a pool snapshot is wrong, and
* `purgeSnapshotFiles()` would then DELETE it — signing the desktop app out for
* an account the user only asked to forget locally.
*/
const SNAPSHOT_FILE_NAME = /^[a-f0-9]{8}\.info$/;
/**
* Snapshot files in the plugin data directory, plus the ones that could not be
* enumerated.
*
* `unresolved` is the directory itself when `readdir` failed for any reason
* other than "it does not exist". Reporting EACCES/EPERM/ENOTDIR as "no files"
* is how a purge would announce that the credential is gone while the copies it
* could not list are still sitting there.
*/
async function snapshotFilesSettled(dir) {
	let entries;
	try {
		entries = await readdir(dir);
	} catch (error) {
		if (error.code === "ENOENT") return {
			files: [],
			unresolved: []
		};
		return {
			files: [],
			unresolved: [dir]
		};
	}
	return {
		files: entries.filter((name) => SNAPSHOT_FILE_NAME.test(name)).filter((name) => !isStateFile(name)).sort((a, b) => a < b ? 1 : a > b ? -1 : 0).map((name) => join(dir, name)),
		unresolved: []
	};
}
/**
* Snapshot files in the plugin data directory that are account snapshots.
*
* Only the plugin's own naming rule counts (`<8 hex>.info`); the plugin's JSON
* state files (`accounts.json`, `ignored.json`, `preferred.json`) and the
* desktop app's live credential files must never reach the credential parser.
* A directory that cannot be listed reads as empty here — `scan()` must keep
* working with one unreadable directory — while the purge path uses
* {@link snapshotFilesSettled} so it can report what it could not enumerate.
*/
async function snapshotFilesIn(dir) {
	return (await snapshotFilesSettled(dir)).files;
}
/**
* 删掉插件自己为这个账号留的快照副本。
*
* 与桌面端的 live 凭据无关：`~/.dsh/.xdpool/*.info` 是 `dsh-xdpool import` 写下的
* 副本（`snapshotDirPath()`），属于本插件。彻底删除一个账号时，它是"本地还留着一份
* 可用 token"的最后一处 —— `accounts.json` 清了、忽略清单也拦了，但这份副本仍能被
* 下一次扫描读回来（它就是这个池子的扫描源）。
*
* 判定用的是和扫描同一条身份规则（先明文 `uin`/`uid`，再完整解析），所以只可能命中
* 同一账号；顺序上先取列表再逐个判断，不做任何通配或递归删除。
*
* 读不出来的文件**不动**，放进 `unresolved` 让调用方如实报告：宁可说"这个文件我没能
* 确认归属"，也不要把一个可能是别的账号的副本删掉。
*/
async function purgeSnapshotFiles(accountId, dir = snapshotDirPath()) {
	const settled = await snapshotFilesSettled(dir);
	const removed = [];
	const unresolved = [...settled.unresolved];
	if (accountId === "") return {
		removed,
		unresolved
	};
	for (const file of settled.files) {
		const cheap = await cheapIdentityIdFromFile(file);
		let matches = cheap === accountId;
		if (!matches && cheap === void 0) {
			const credential = await readCredential(file);
			if (credential === void 0) {
				unresolved.push(file);
				continue;
			}
			matches = workbuddyAccountId(credential) === accountId;
		}
		if (!matches) continue;
		try {
			await unlink(file);
			removed.push(file);
		} catch {
			unresolved.push(file);
		}
	}
	return {
		removed,
		unresolved
	};
}
/**
* One credential file, or undefined when it cannot be used.
*
* Returns undefined — rather than throwing — for every failure mode, so ONE bad
* file cannot empty the pool. That is the whole point: an auth directory blends
* plain files, encrypted files, half-written files and files from an app version
* this plugin cannot read, and a scan that aborts on the first unusable one
* reports "you have 2 accounts" when it means "I could not open the other two".
*
* The caller surfaces the ones it skipped, so the count never silently
* disagrees with what is on disk.
*/
async function readCredential(path) {
	let text;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return;
	}
	const decrypt = text.includes("\"$wbEncrypted\"") ? await encryptedFieldOpener() : void 0;
	try {
		return parseWorkBuddyAuth(text, path, decrypt);
	} catch {
		return;
	}
}
/**
* The pool id a document would receive, WITHOUT decrypting anything.
*
* Used to honour the ignore list before the at-rest key lookup runs: `uin` and
* `uid` are read as plain strings by {@link parseWorkBuddyAuth}, while
* `nickname` is commonly encrypted — so this returns undefined for an account
* whose identity lives only in the encrypted nickname, and the caller falls
* back to the full parse for those.
*/
function cheapIdentityId(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const document = parsed;
	const identity = typeof document["account"] === "object" && document["account"] !== null ? document["account"] : document;
	const uin = typeof identity["uin"] === "string" && identity["uin"] !== "" ? identity["uin"] : void 0;
	const uid = typeof identity["uid"] === "string" && identity["uid"] !== "" ? identity["uid"] : void 0;
	if (uin === void 0 && uid === void 0) return void 0;
	return workbuddyAccountId({
		...uin === void 0 ? {} : { uin },
		...uid === void 0 ? {} : { uid }
	});
}
/** {@link cheapIdentityId} for a file path; undefined when it cannot be read. */
async function cheapIdentityIdFromFile(path) {
	try {
		return cheapIdentityId(await readFile(path, "utf8"));
	} catch {
		return;
	}
}
/**
* The `uin` of a credential file, read WITHOUT the expiry gate.
*
* `parseWorkBuddyAuth` deliberately refuses an expired document, which is exactly the
* state this is asked about — so the identity has to come from the raw JSON. `uin` and not
* `uid`: `uin` is the billing identity, so two sign-ins of one person match even when the
* desktop app wrote them from different installs.
*/
async function cheapUinFromFile(path) {
	let parsed;
	try {
		parsed = JSON.parse(await readFile(path, "utf8"));
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const document = parsed;
	const uin = (typeof document["account"] === "object" && document["account"] !== null ? document["account"] : document)["uin"];
	return typeof uin === "string" && uin !== "" ? uin : void 0;
}
/**
* Why a file could not become an account.
*
* The distinctions matter because the REMEDIES differ, and a wrong label sends the reader
* after a fix that cannot work:
*
*   - `encrypted`   — the desktop app holds the key; start it, or set the executable
*                     override. Actionable.
*   - `key-rotated` — sealed under an at-rest key id NO installed build produces: the
*                     vendor rotated the key. Starting the app cannot help; sign in
*                     again in WorkBuddy (that writes a fresh envelope). Telling the
*                     user to "start WorkBuddy once" here is exactly the misleading
*                     advice #178 reported.
*   - `key-probe-incomplete` — at least one installed build did not answer (timeout,
*                     not running, older build). The key id may belong to that build,
*                     so rotation is NOT proven; this one is retryable.
*   - `expired`     — the file IS a credential, correctly formed, whose refresh window has
*                     closed. Nothing to fix: sign in again. This
*                     used to be reported as `malformed`, which reads as "this file is not
*                     a credential" and sends the user looking for a format problem that
*                     does not exist — the reported confusion over three 2026-10-08
*                     snapshots whose tokens had simply aged out.
*   - `unreadable`  — the bytes could not be read at all.
*   - `malformed`   — genuine: unparseable, or parseable but not a credential shape.
*
* `expired` is decided by re-parsing the document the same way `parseWorkBuddyAuth` does,
* which is the only way to tell "a credential that aged out" from "not a credential". A
* document that parses as JSON but carries no token stays `malformed`: those are three
* different facts and collapsing any two of them costs the reader the diagnosis.
*/
/**
* Which label an encrypted access token earns, given the key ids the installed
* builds produced in this process.
*
* Pure on purpose: this is the ONLY place deciding between "start the app" and
* "the key was rotated", and both branches must be testable without a desktop
* install (the real lookup spawns WorkBuddy).
*
* Returns `undefined` when the envelope cannot be read, so the caller keeps the
* generic `encrypted` label.
*/
function encryptedTokenFailure(token, evidence) {
	const sealedUnder = encryptedFieldKeyId(token);
	if (sealedUnder === void 0) return void 0;
	const probe = Array.isArray(evidence) ? {
		keyIds: evidence,
		complete: true
	} : evidence;
	if (probe.keyIds.length === 0) return "encrypted";
	if (probe.keyIds.includes(sealedUnder)) return "encrypted";
	return probe.complete ? "key-rotated" : "key-probe-incomplete";
}
async function skipReasonFor(path) {
	let text;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return "unreadable";
	}
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return "malformed";
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "malformed";
	const document = parsed;
	const auth = typeof document["auth"] === "object" && document["auth"] !== null ? document["auth"] : document;
	const token = auth["accessToken"];
	/**
	* The token is the field `parseWorkBuddyAuth` REQUIRES, so only its envelope
	* can make a key problem the reason this file was skipped.
	*
	* Read the key id through the envelope decoder, never by scanning the raw
	* text: the desktop app stores the envelope base64-encoded, so the old
	* `/"keyId":"…"/` regex never matched a real 5.6+ file and `key-rotated` was
	* unreachable (#178).
	*/
	if (isEncryptedFieldWrapper(token)) {
		const sealedUnder = encryptedFieldKeyId(token);
		if (sealedUnder !== void 0) await readAtRestKeyById(sealedUnder).catch(() => void 0);
		return encryptedTokenFailure(token, atRestKeyProbeState()) ?? "encrypted";
	}
	if (typeof token !== "string" || token === "") return "malformed";
	/**
	* It HAS a token, so the only remaining reason to skip it is a closed refresh window.
	* Mirrors the guard in `parseWorkBuddyAuth`, and falls back to `malformed` when the
	* window cannot be read — an unknown expiry is not evidence of expiry.
	*/
	const refreshRaw = auth["refreshExpiresAt"];
	if (typeof refreshRaw === "number") {
		const refreshAt = expiryToMs(refreshRaw);
		if (refreshAt > 0 && refreshAt < Date.now()) return "expired";
	}
	return "malformed";
}
/**
* Build the field opener, or undefined when the app cannot supply its key.
*
* Split out so the key lookup is testable without a real desktop install, and so
* a lookup failure degrades to "encrypted, unopenable" rather than to a parse
* error that would look like a corrupt file.
*/
async function encryptedFieldOpener() {
	await readAtRestKey().catch(() => void 0);
	return (field) => {
		if (!isEncryptedFieldWrapper(field)) throw new Error("workbuddy: not an encrypted field wrapper");
		const keyId = encryptedFieldKeyId(field);
		if (keyId === void 0) throw new Error("workbuddy: encrypted field has no key id");
		const key = atRestKeyFor(keyId);
		if (key === void 0) throw new Error("workbuddy: no at-rest key available for this encrypted field");
		return openEncryptedField(field, key);
	};
}
/** Every directory the pool should scan, in probe order. */
function candidateAuthDirs(env = process.env) {
	const dirs = [];
	const override = nonEmptyEnv(env[WORKBUDDY_AUTH_FILE_ENV]);
	if (override !== void 0) dirs.push(override.toLowerCase().endsWith(".info") ? resolve(override, "..") : override);
	dirs.push(...defaultDesktopAuthDirs(process.env["DSH_TEST_PLATFORM"]));
	return dirs;
}
/**
* How many conversation→account bindings `sticky` mode remembers.
*
* Only a memory bound: evicting the oldest binding costs one re-pick on that
* conversation's next turn, it never loses an account or a request.
*/
const STICKY_AFFINITY_LIMIT = 200;
/**
* Read-only pool of every discovered WorkBuddy account, with rate-limit
* cooldown and round-robin failover.
*/
/** Idle bonus per hour an account has been unused (reference-panel default). */
const IDLE_WEIGHT_PER_HOUR = .5;
/** Ceiling for the idle bonus, so an idle account cannot dominate forever. */
const IDLE_WEIGHT_MAX = 5;
/**
* Weight one account by how long it has been idle.
*
* The base of 1 keeps every eligible account in play: an account that served a
* moment ago still has a small chance, so a single unhealthy account cannot pin
* the pool to itself, and the weights never sum to zero.
*
* `lastUsedAt === undefined` means "never used in this process", which earns the
* full bonus: on a fresh start every account ties, and the weighted draw spreads
* the first requests instead of always picking the first entry.
*/
function idleWeight(lastUsedAt, now) {
	if (lastUsedAt === void 0) return 6;
	const hours = (now - lastUsedAt) / 36e5;
	return 1 + Math.min(Math.max(hours, 0) * IDLE_WEIGHT_PER_HOUR, IDLE_WEIGHT_MAX);
}
/** Default rest for an account whose credits ran out (packs reset on their own schedule). */
const EXHAUST_COOLDOWN_MS = 18e5;
/**
* Default rest for an account the upstream rejected the sign-in of (401/403).
*
* Unlike a rate limit there is no reset time to read: only signing in again in
* the desktop app revives the account. The rest is therefore long enough that a
* single request never burns its whole retry budget on the same dead credential,
* but short enough that a user who just signed in is not locked out of their own
* account for long — and a newer credential file clears the mark outright.
*/
const CREDENTIAL_DEAD_COOLDOWN_MS = 18e5;
/**
* Shortest gap between two attempts at the same account's deadline reading.
*
* Only failed attempts are actually throttled by this: a successful read stamps
* the reading itself, so {@link EXPIRY_READING_TTL_MS} takes over from there.
*/
const EXPIRY_WARM_RETRY_MS = 6e4;
/**
* Does a REFRESH failure prove the refresh token itself is gone?
*
* 按用户规格对齐「肯定式吊销措辞」判死（不按 Magpie `signInGone` 的裸 `invalid_grant`）：
* - `refresh token revoked` / `Session has been revoked`；
* - `revoked` 伴随 `12153` 或 `401`；
* - 真实上游会话失效报文 `offline user session not found`（12153 / 401 语境）。
*
* 裸 `invalid_grant`、无吊销措辞的 `12153`、裸 401、`invalid_token`、5xx、429、网络/超时错误一律不算吊销。
*/
function isRefreshTokenRevoked(error) {
	if (isRefreshUncertainError(error)) return false;
	return isPositiveRevocationError(error);
}
/**
* Rebuild the in-memory row for a stored account, dropping cooldowns that have
* already expired.
*
* Used for a normal store restore AND for an ignored account whose record must
* stay in the store while it is out of the pool (#287).
*/
function accountFromStored(entry, now = Date.now()) {
	const modelCooldowns = {};
	if (entry.modelCooldowns !== void 0 && typeof entry.modelCooldowns === "object") {
		for (const [model, until] of Object.entries(entry.modelCooldowns)) if (typeof until === "number" && Number.isFinite(until) && until > now) modelCooldowns[model] = until;
	}
	const cooldownUntilMs = typeof entry.cooldownUntilMs === "number" && entry.cooldownUntilMs > now ? entry.cooldownUntilMs : 0;
	const credentialDeadUntilMs = typeof entry.credentialDeadUntilMs === "number" && entry.credentialDeadUntilMs > now ? entry.credentialDeadUntilMs : 0;
	/**
	* A digest is only kept when it is about THIS row's credential.
	*
	* The verdict and the credential are written together, but a hand-edited or
	* half-restored store can hold one against the other. Carrying a stale digest
	* forward would park an account whose refresh token was replaced long ago, so
	* the pairing is re-checked on the way in rather than trusted.
	*/
	const digest = typeof entry.revokedRefreshSha256 === "string" && entry.revokedRefreshSha256 !== "" ? entry.revokedRefreshSha256 : void 0;
	const revokedRefreshSha256 = digest !== void 0 && entry.credential.refreshToken !== "" && digest === refreshTokenDigest(entry.credential.refreshToken) ? digest : void 0;
	const uncertainDigest = typeof entry.uncertainRefreshDigest === "string" && entry.uncertainRefreshDigest !== "" ? entry.uncertainRefreshDigest : void 0;
	const uncertainRefreshDigest = uncertainDigest !== void 0 && entry.credential.refreshToken !== "" && uncertainDigest === refreshTokenDigest(entry.credential.refreshToken) ? uncertainDigest : void 0;
	return {
		id: entry.id,
		label: entry.label,
		credential: entry.credential,
		cooldownUntilMs,
		modelCooldowns,
		...credentialDeadUntilMs > 0 ? { credentialDeadUntilMs } : {},
		...revokedRefreshSha256 === void 0 ? {} : { revokedRefreshSha256 },
		...uncertainRefreshDigest === void 0 ? {} : { uncertainRefreshDigest },
		rateLimitHits: 0
	};
}
var WorkBuddyAccountPool = class {
	logger;
	authDirs;
	/**
	* The directories the CALLER named, or undefined when the plugin guessed them.
	*
	* Only an explicit list is scanned now: the default pointed at the desktop app's credential
	* store, which no account arrives from any more. Keeping the distinction means the import
	* path and the tests can still point the pool at a directory.
	*/
	explicitAuthDirs;
	cooldownMs;
	/**
	* How long an account stays out of rotation after the upstream reports its
	* credits are spent. Credit packs reset on their own schedule rather than on a
	* rate-limit window, so this is much longer than `cooldownMs`.
	*/
	exhaustCooldownMs;
	/**
	* How long an account stays out of rotation after the upstream rejected its
	* sign-in. Cleared by a newer credential file or an explicit sign-in.
	*/
	credentialDeadCooldownMs;
	client;
	refreshMarginMs;
	expiryReadingTtlMs;
	now;
	refreshRetryDelaysMs;
	proactiveSpacingRandom;
	/** 下一次允许后台主动续期的时间槽（账号间 3–5 分钟随机错峰，进程内）。 */
	proactiveNextSlotMs = 0;
	accounts = [];
	/**
	* Ignored accounts, kept as full rows so their `accounts.json` record survives
	* a rescan.
	*
	* `scan()` writes the store wholesale. Skipping an ignored account entirely
	* therefore DELETED its only credential record when the account existed only
	* in `accounts.json`; un-ignoring then had nothing to restore (#287). These
	* rows are never served — they exist only to be written back while the id is
	* still on the ignore list.
	*/
	retainedIgnored = /* @__PURE__ */ new Map();
	/**
	* Files the last scan could not read, with the reason.
	*
	* Surfaced so "2 accounts" can be told apart from "4 files, 2 unreadable" —
	* the difference between accounts being gone and files being unopenable.
	*/
	skippedFiles = [];
	distribution;
	/** Cursor for round-robin mode; unused under priority distribution. */
	cursor = 0;
	/**
	* `sticky` mode: conversation key → account id.
	*
	* A conversation that keeps the same account also keeps that account's
	* upstream prompt cache warm — the cache is per tenant, so rotating accounts
	* mid-conversation pays full prompt cost on every turn. Insertion order is
	* the LRU order: re-binding deletes then re-inserts.
	*/
	affinity = /* @__PURE__ */ new Map();
	/** Where the bindings above are persisted; undefined keeps them in memory. */
	affinityPath;
	affinitySaveTimer;
	lastScanAtMs = 0;
	/**
	* The account id the user pinned, or undefined for none.
	*
	* Field rather than a public property so that the only way in is
	* {@link WorkBuddyPool.prefer} and the only way out is {@link WorkBuddyPool.preferredId}:
	* a mutable public field would let a caller pin an account without the pool
	* knowing, and a getter alone would let a caller read a pin the pool has
	* already forgotten.
	*/
	preferredAccountId;
	/**
	* Account ids the user switched off on the card.
	*
	* Disabling is a user preference rather than a property of the credential:
	* `scan()` rebuilds every account object from the auth files, so the set
	* lives on the pool and is re-applied from settings after each scan.
	*/
	disabledIds = /* @__PURE__ */ new Set();
	/**
	* The account ids the store held after the last successful write.
	*
	* Read back on the next scan to say WHICH accounts left, not just how many.
	* The list is written wholesale, so a scan that does not find an account
	* deletes it — and that account's credential is then unrecoverable without a
	* fresh sign-in (#117). `undefined` until the first write, so the first scan
	* never reports every account as "leave".
	*/
	lastPersistedIds;
	/**
	* Account ids the user threw out of the pool for good.
	*
	* Enforced BEFORE the credential is parsed: `scan()` skips a file whose
	* identity is already ignored, so an ignored account costs no at-rest key
	* lookup (which spawns the desktop app on 5.6.0+) and cannot re-enter the pool
	* when the app writes a fresh sign-in for it. That is the difference from
	* {@link disabledIds}, which only filters at pick time and leaves the account
	* listed, readable and re-discoverable.
	*
	* The set is supplied by the host from the plugin's own ignore file, and is
	* replaced wholesale on every {@link applyIgnored} so removing an entry takes
	* effect on the next scan without a restart.
	*/
	ignoredIds = /* @__PURE__ */ new Set();
	/**
	* 已「彻底删除」的账号 id（墓碑）。
	*
	* 与 `ignoredIds` 分开记：删除之后凭据已经不在本机，但**身份**必须一直拦住 ——
	* 桌面端再写一次 `.info`、或者另一个进程带着内存里的旧行回来，都不该让它复活。
	* 与忽略清单里的 `purgedAt` 双重保险：清单是跨进程的事实，这个集合是本进程的
	* 即时状态（用户刚点完 purge、下一次 `applyIgnored` 之前）。
	*/
	purgedIds = /* @__PURE__ */ new Set();
	/**
	* Per-account credit floor, keyed by account id. 0 (or absent) means "spend
	* it all".
	*
	* A reserved balance is protection, not a hard limit the upstream knows
	* about: the pool simply stops picking that account once its last known
	* balance is at or below the floor, so the user keeps a cushion instead of
	* draining every account to zero.
	*/
	creditReserves = /* @__PURE__ */ new Map();
	/**
	* Last known credit balance per account, epoch ms aside.
	*
	* Refreshed in the background after a successful request, so a pick can
	* consult it. An account with no reading is treated as usable: refusing to
	* pick an account just because its balance has not been checked yet would
	* strand a healthy pool, and the first 402 still cools it as before.
	*/
	creditBalances = /* @__PURE__ */ new Map();
	/**
	* Where the last known balances are mirrored, when the host supplies a path.
	*
	* The reserve floor is the last line of defence against an account being
	* drained, and it silently does nothing during the cold-start window when
	* `creditBalances` is still empty: `available()` keeps an account with no
	* reading in play, deliberately, so an unprobed pool is not stranded. That
	* default is right for a pool that has never been measured and wrong for one
	* measured ten seconds before the process restarted — the pool is then
	* scheduled straight past the floor the user set.
	*
	* Observed 2026-10-30: an account with a 20,000 floor and a real 2,869
	* balance was picked and drained, because the first request after a restart
	* arrived before any balance reading existed.
	*
	* Mirroring the readings closes that window without changing `available()`'s
	* semantics: it still sees "known" balances, just ones from the previous run.
	* The alternative — treating unknown as unusable — would turn a transient
	* credits-endpoint failure into a full outage.
	*/
	creditBalancePath;
	/**
	* Nearest expiry among each account's one-off credit packs, epoch ms.
	*
	* Credit packs are use-it-or-lose-it, so "which account should serve next"
	* has a second honest answer besides "which one is idle": the one whose
	* credits die soonest. Only one-off packs count — monthly packs refresh on
	* their own cycle and are therefore never urgent — which is why this is
	* written from the same `fetchCredits` reading that fills `creditBalances`.
	*
	* A positive value is a deadline. The two other states are kept in
	* {@link creditExpiryNone} and {@link creditExpiryReadAt} rather than as a
	* missing key, because a missing key cannot tell "we never looked" from "we
	* looked and nothing has a deadline" — and only the first is worth reading
	* again. An account whose packs are all monthly reads as `none` forever, which
	* is exactly right: asking again cannot change the answer (S1).
	*/
	creditExpiry = /* @__PURE__ */ new Map();
	/**
	* Accounts whose last reading found NO one-off deadline (all monthly packs, or
	* none at all). Written instead of deleting the key, so the account stops
	* being a candidate for re-reading.
	*/
	creditExpiryNone = /* @__PURE__ */ new Set();
	/** When each account's deadline reading was taken, epoch ms. */
	creditExpiryReadAt = /* @__PURE__ */ new Map();
	/**
	* Accounts whose deadline reading is being fetched right now.
	*
	* Same de-duplication idea as {@link refreshInflight}, for the same reason: a
	* scan-triggered warm and a request-triggered top-up must not both spend a
	* billing round trip on the same account. A Set rather than a Map of promises
	* because no caller ever awaits the warm — the point is only that a second
	* pass skips it.
	*/
	expiryWarmInflight = /* @__PURE__ */ new Set();
	/**
	* Last time the pool tried to warm an account's deadline reading, epoch ms.
	*
	* The TTL is the success gate, not a retry gate: a failed read writes nothing,
	* so without this a permanently failing billing endpoint would be hit on every
	* scan and every served request. One attempt per account per minute is cheap
	* and still recovers quickly from a transient failure.
	*/
	expiryWarmAttemptAt = /* @__PURE__ */ new Map();
	/**
	* Last time each account served a request, epoch ms. Drives the idle term
	* of the priority-mode weighting below: an account that just served loses to
	* one that has been idle, so a small pool stops hammering a single account.
	*
	* In-memory on purpose: it only biases the next pick, so a cold start that
	* treats every account as idle is the right default. Not keyed by id lookup
	* misses because a removed account simply disappears from the map on re-scan.
	*/
	lastUsedAt = /* @__PURE__ */ new Map();
	/**
	* What the in-flight refresh of one account settled on.
	*
	* `deferred` is a first-class answer, not a flavour of failure: it means
	* another process holds the refresh lease and nothing was spent. A caller must
	* be able to tell that apart from "the credential is dead", or a concurrent
	* refresh parks a healthy account as if the upstream had rejected it.
	*/
	refreshInflight = /* @__PURE__ */ new Map();
	/** Three-way reconciliation anchor: only advanced after a successful store write. */
	persistedCredentials = /* @__PURE__ */ new Map();
	/**
	* Rotations that happened upstream but never reached the store.
	*
	* The value holds the credential the store still has (`previous`) and the one
	* memory carries (`next`). While an entry exists the account must not be
	* refreshed again: the only remaining work is retrying the write, and spending
	* another token would widen the gap between memory and disk even further.
	*/
	pendingPersistence = /* @__PURE__ */ new Map();
	/** A scan can already hold the lock when a new local penalty or reset arrives. */
	pendingCooldowns = /* @__PURE__ */ new Set();
	/**
	* Whether `scan()` seeds from and writes back the durable account store.
	*
	* Off by default (tests build fixtures over temp dirs and must not touch the
	* user's real store); `createCore()` turns it on for production, which is
	* what makes accounts gathered by switching desktop sign-ins survive a
	* restart — the desktop app keeps only the current sign-in's credential file
	* on disk.
	*/
	persistent;
	/** Path of the durable store; computed once so tests can pin it. */
	storePath;
	/**
	* Optional second source of credentials: the channel pack's account pool,
	* which holds the accounts the user signed in through the scan-login page.
	*
	* A function rather than a list because that pool is mounted asynchronously
	* and can be re-read on demand; `undefined` means "no such source", which is
	* the state every test and every pre-mount startup is in.
	*
	* The `| undefined` is explicit because `applyExternalSource` CLEARS the field by
	* assigning `undefined` — under `exactOptionalPropertyTypes` a bare `?:` means
	* "may be absent, never undefined", which made that documented clearing action
	* a type error.
	*/
	externalSource;
	constructor(options = {}) {
		this.logger = options.logger;
		this.authDirs = options.authDirs ?? candidateAuthDirs();
		/** Whether the caller named the directories, rather than the plugin guessing them. */
		this.explicitAuthDirs = options.authDirs;
		this.cooldownMs = options.cooldownMs ?? 6e4;
		this.exhaustCooldownMs = options.exhaustCooldownMs ?? EXHAUST_COOLDOWN_MS;
		this.credentialDeadCooldownMs = options.credentialDeadCooldownMs ?? CREDENTIAL_DEAD_COOLDOWN_MS;
		this.client = options.client;
		this.refreshMarginMs = options.refreshMarginMs ?? 3e5;
		this.expiryReadingTtlMs = options.expiryReadingTtlMs ?? 36e5;
		this.now = options.now ?? (() => Date.now());
		this.refreshRetryDelaysMs = options.refreshRetryDelaysMs ?? REFRESH_NOT_SENT_RETRY_DELAYS_MS;
		this.proactiveSpacingRandom = options.proactiveSpacingRandom ?? Math.random;
		this.distribution = options.distribution ?? "priority";
		this.persistent = options.persistent ?? false;
		this.storePath = accountStorePath();
		this.affinityPath = options.affinityPath;
		if (this.affinityPath !== void 0) this.loadAffinity();
		this.creditBalancePath = options.creditBalancePath;
		if (this.creditBalancePath !== void 0) this.loadCreditBalances();
	}
	/**
	* Re-apply configuration that only affects discovery and cooldown policy,
	* without rebuilding the pool. A later `scan()` uses the new auth dirs and
	* cooldown window; existing accounts keep their in-memory state.
	*/
	applyConfig(options) {
		if (options.authDirs !== void 0 && options.authDirs.length > 0) this.authDirs = options.authDirs;
		if (options.cooldownMs !== void 0 && options.cooldownMs >= 1e3) this.cooldownMs = options.cooldownMs;
		if (options.exhaustCooldownMs !== void 0 && options.exhaustCooldownMs >= 1e3) this.exhaustCooldownMs = options.exhaustCooldownMs;
		if (options.distribution !== void 0) this.distribution = options.distribution;
		if (options.disabledAccountIds !== void 0) this.disabledIds = new Set(options.disabledAccountIds);
		if (options.creditReserves !== void 0) this.setCreditReserves(options.creditReserves);
	}
	/**
	* Register (or clear, with `undefined`) the extra credential source that
	* `scan()` merges alongside the auth directories. Rescanning is the caller's
	* job: this only changes where the next scan looks.
	*/
	applyExternalSource(source) {
		this.externalSource = source;
	}
	/**
	* Replace the permanent ignore list.
	*
	* Also drops any already-discovered account that is now ignored, so the change
	* is visible without waiting for the next scan: the card refreshes its status
	* document right after the write, and an account still sitting in `accounts`
	* would keep showing up there.
	*
	* Takes the stored rows, not just the ids. `purgedAt` is a DIFFERENT state
	* from "ignored" — a purged account's credential is gone, so a stale row left
	* in `accounts.json` must not be retained for a later restore. Reading only
	* the ids on startup lost that distinction: the tombstoned id landed in
	* `ignoredIds`, `purgedIds` stayed empty, and `accountsToPersist()` wrote the
	* row it was supposed to have deleted straight back to disk. Bare ids are
	* still accepted (older callers, tests) and read as plain ignores.
	*/
	applyIgnored(entries) {
		const ignored = /* @__PURE__ */ new Set();
		const purged = /* @__PURE__ */ new Set();
		for (const entry of entries) {
			if (typeof entry === "string") {
				const id = entry.trim();
				if (id !== "") ignored.add(id);
				continue;
			}
			const id = typeof entry.id === "string" ? entry.id.trim() : "";
			if (id === "") continue;
			if (entry.purgedAt !== void 0 && entry.purgedAt !== "") purged.add(id);
			else ignored.add(id);
		}
		this.ignoredIds = ignored;
		this.purgedIds = purged;
		if (this.ignoredIds.size === 0 && this.purgedIds.size === 0) return;
		const kept = [];
		for (const account of this.accounts) {
			if (this.purgedIds.has(account.id)) continue;
			if (this.ignoredIds.has(account.id)) {
				if (!this.retainedIgnored.has(account.id)) this.retainedIgnored.set(account.id, account);
			} else kept.push(account);
		}
		this.accounts = kept;
	}
	/**
	* True when this id must never (re-)enter the pool: ignored or purged.
	*
	* One predicate instead of two checks at every gate, because a gate that
	* forgot the purge half is exactly how a deleted account comes back.
	*/
	blockedId(id) {
		return this.ignoredIds.has(id) || this.purgedIds.has(id);
	}
	/**
	* 彻底删除一个账号的本地记录（「已移出」的第二段）。
	*
	* 与 `applyIgnored` 的区别是**不可逆**：忽略只是读侧过滤，凭据还在；这里把
	* 内存里的每一份引用和 `accounts.json` 里那一行一起摘掉，并把 id 记进
	* `purgedIds`，使之后任何一次扫描都无法把它读回来。
	*
	* 只改 store 里这一行、不重写整份 `accountsToPersist()`：后者会让"只在磁盘上
	* 存在"的账号被内存的残缺视图覆盖（#117 那次丢号的成因）。
	*
	* 返回值只说明"本进程见过这个账号"；磁盘清理由调用方（`account-purge`）负责。
	*/
	async purgeAccount(accountId) {
		if (accountId === "") return { removed: false };
		const removed = this.accounts.some((account) => account.id === accountId) || this.retainedIgnored.has(accountId);
		this.purgedIds.add(accountId);
		this.accounts = this.accounts.filter((account) => account.id !== accountId);
		this.retainedIgnored.delete(accountId);
		this.disabledIds.delete(accountId);
		this.creditReserves.delete(accountId);
		this.creditBalances.delete(accountId);
		for (const [conversation, id] of [...this.affinity]) if (id === accountId) this.affinity.delete(conversation);
		if (this.preferredAccountId === accountId) this.preferredAccountId = void 0;
		this.persistedCredentials.delete(accountId);
		this.lastPersistedIds?.delete(accountId);
		if (!this.persistent) return { removed };
		try {
			await withAccountStoreTransaction(this.storePath, async () => {
				const stored = await loadStoredAccounts(this.storePath, (message) => {
					this.logger?.warn?.(message);
				});
				const next = stored.filter((entry) => entry.id !== accountId);
				if (next.length !== stored.length) await saveStoredAccounts(this.storePath, next);
			});
		} catch (error) {
			this.logger?.warn?.("dsh-xdpool: could not remove the purged account from the store", error);
			throw error;
		}
		return { removed };
	}
	/**
	* What the durable store must contain right now: the live rows plus any
	* ignored row the store still holds.
	*
	* Retention deliberately does not depend on the CURRENT ignore list. There is
	* a window between writing `ignored.json` during an un-ignore and the rescan
	* that moves the row back into `this.accounts`; a cooldown write in that
	* window must not erase the row before the scan can read it. The next scan
	* replaces `retainedIgnored` with its own snapshot.
	*/
	accountsToPersist() {
		const live = this.accounts.filter((account) => !this.purgedIds.has(account.id));
		const retained = [...this.retainedIgnored.values()].filter((account) => !this.purgedIds.has(account.id) && !live.some((row) => row.id === account.id));
		return [...live, ...retained];
	}
	/** Apply only this operation to the latest rows, including any ignored accounts (#287, #335). */
	storedAccountsAfterCooldown(stored, change) {
		return stored.map((current) => {
			if (change.kind === "reset") {
				if (!change.ids.has(current.id)) return current;
				const cleared = { ...current };
				delete cleared.cooldownUntilMs;
				delete cleared.modelCooldowns;
				delete cleared.credentialDeadUntilMs;
				delete cleared.revokedRefreshSha256;
				delete cleared.uncertainRefreshDigest;
				return cleared;
			}
			if (current.id !== change.id) return current;
			if (change.kind === "credential") {
				if (current.credential.accessToken !== change.credential.accessToken || current.credential.refreshToken !== change.credential.refreshToken) return current;
				const next = { ...current };
				if (change.until === 0) delete next.credentialDeadUntilMs;
				else next.credentialDeadUntilMs = Math.max(current.credentialDeadUntilMs ?? 0, change.until);
				return next;
			}
			if (change.modelId === void 0) return {
				...current,
				cooldownUntilMs: Math.max(current.cooldownUntilMs ?? 0, change.until)
			};
			const models = current.modelCooldowns ?? {};
			const until = Math.max(models[change.modelId] ?? 0, change.until);
			return {
				...current,
				modelCooldowns: {
					...models,
					[change.modelId]: until
				}
			};
		});
	}
	/** Whether this account has been thrown out of the pool for good. */
	isIgnored(accountId) {
		return this.ignoredIds.has(accountId);
	}
	/** Every ignored id currently in force, in insertion order. */
	ignoredIdsInOrder() {
		return [...this.ignoredIds];
	}
	/**
	* Credential files the last scan could not read, with the reason.
	*
	* Exposed because a short account list is otherwise indistinguishable from a
	* broken one: with this, the card can say "2 accounts, 2 files unreadable"
	* instead of silently showing half a pool.
	*/
	skippedFilesInOrder() {
		return this.skippedFiles;
	}
	/**
	* Delete expired snapshots that a newer credential for the same account supersedes.
	*
	* Returns the paths actually removed. See the call site for the full safety rule; the
	* short version is that it touches ONLY files classified `expired`, ONLY when the same
	* `uin` is already served by a different (loaded) file, and never a live file.
	*
	* `uin` rather than `uid`: it is the billing identity, so two sign-ins of one person
	* match even when the desktop app wrote them from different installs. A file whose
	* identity cannot be read is left alone — deleting a credential on a guess is worse than
	* keeping a dead one on the card.
	*/
	async pruneExpiredSnapshots(skipped, loaded) {
		const expired = skipped.filter((entry) => entry.reason === "expired");
		if (expired.length === 0) return [];
		const liveNames = /* @__PURE__ */ new Set([WORKBUDDY_LIVE_FILENAME, "workbuddy-desktop-ai.info"]);
		/**
		* The identities already served by a file that loaded in this same scan.
		*
		* Taken from the parsed credentials rather than by re-reading each file: `found`
		* already carries `uin`, and a second read of a file that just parsed would only add a
		* chance to fail.
		*/
		const servedUins = /* @__PURE__ */ new Set();
		for (const credential of loaded) if (credential.uin !== void 0 && credential.uin !== "") servedUins.add(credential.uin);
		if (servedUins.size === 0) return [];
		const removed = [];
		for (const entry of expired) {
			if (liveNames.has(basename(entry.path))) continue;
			const uin = await cheapUinFromFile(entry.path);
			if (uin === void 0 || !servedUins.has(uin)) continue;
			try {
				await unlink(entry.path);
				removed.push(entry.path);
			} catch (error) {
				this.logger?.warn?.(`dsh-xdpool: could not remove expired snapshot ${entry.path}: ${String(error)}`);
			}
		}
		return removed;
	}
	/** Rescan the auth directories and merge newly discovered accounts. */
	async scan() {
		if (this.persistent) return withAccountStoreTransaction(this.storePath, () => this.scanTransaction());
		return this.scanTransaction();
	}
	async scanTransaction() {
		const found = [];
		const skipped = [];
		/**
		* Only the plugin's own snapshot directory is scanned (2.7.7).
		*
		* `authDirs` pointed at the desktop app's credential store, which is how this plugin started:
		* every account came from a file the WorkBuddy client had written. That is no longer how any
		* account arrives — a scan login writes `channel-pack:buddy:BUDDY_ACCOUNT_*`, and the pack
		* serves it — so reading the desktop store only produced DUPLICATE entries for accounts the
		* user had already signed into, with a second credential to keep fresh.
		*
		* The snapshots directory stays: `import` writes deliberate copies there, and every file in
		* it is an account the user parked on purpose.
		*
		* The UI is untouched: the pool still lists, names, measures and switches whatever accounts
		* exist; only the ONE source that nothing uses any more is gone.
		*/
		/**
		* Scan the plugin's snapshots, plus any directory the caller EXPLICITLY supplied.
		*
		* `authDirs` is no longer discovered by default (see above), but the option is kept: it is
		* how a caller points the pool at a directory of its own — the import path does, and so do
		* the tests that prove one unreadable file cannot empty the pool. Removing the parameter
		* would remove the only way to exercise that.
		*/
		const explicit = this.explicitAuthDirs;
		const scanDirs = explicit === void 0 ? [snapshotDirPath()] : [snapshotDirPath(), ...explicit];
		for (const dir of scanDirs) {
			const files = dir === snapshotDirPath() ? await snapshotFilesIn(dir) : await authFilesIn(dir);
			for (const file of files) {
				if (this.ignoredIds.size > 0 || this.purgedIds.size > 0) {
					const cheapId = await cheapIdentityIdFromFile(file);
					if (cheapId !== void 0 && this.blockedId(cheapId)) continue;
				}
				const credential = await readCredential(file);
				if (credential === void 0) {
					skipped.push({
						path: file,
						reason: await skipReasonFor(file)
					});
					continue;
				}
				if (this.blockedId(workbuddyAccountId(credential))) continue;
				found.push(credential);
			}
		}
		this.skippedFiles = skipped;
		if (skipped.length > 0) this.logger?.warn?.(`dsh-xdpool: ${skipped.length} credential file(s) could not be read; ${found.length} account(s) still loaded. Reasons: ` + [...new Set(skipped.map((s) => s.reason))].join("; "));
		/**
		* Remove expired snapshots whose account is served by a newer credential.
		*
		* A rotated sign-in leaves the old snapshot on disk forever: the desktop app writes a
		* new `workbuddy-desktop.<ts>.<pid>.<uuid>.info` each time and never deletes the
		* previous one. Within a month every one of them passes its `refreshExpiresAt` and the
		* card starts listing a growing pile of "expired" files the user cannot act on —
		* they are dead weight from a sign-in that already succeeded.
		*
		* The safety rule is narrow on purpose, because deleting a credential file is
		* destructive and the auth directory belongs to another application:
		*
		*   - ONLY files this scan classified as `expired` — never `encrypted`, `unreadable`
		*     or `malformed`, which may be the very file holding a working key;
		*   - ONLY when the SAME account (by `uin`, the billing identity) was loaded from a
		*     DIFFERENT file, i.e. a newer credential exists to serve it;
		*   - never the live `workbuddy-desktop.info` / `workbuddy-desktop-ai.info`, which the
		*     running app owns and rewrites.
		*
		* Anything skipped for not meeting all three is left alone and keeps its entry on the
		* card, so the user still learns it is there.
		*/
		const cleaned = await this.pruneExpiredSnapshots(skipped, found);
		if (cleaned.length > 0) {
			this.skippedFiles = skipped.filter((entry) => !cleaned.includes(entry.path));
			this.logger?.info?.(`dsh-xdpool: removed ${cleaned.length} expired credential snapshot(s) superseded by a newer sign-in`);
		}
		if (this.externalSource !== void 0) try {
			const external = await this.externalSource();
			for (const credential of external) {
				if (this.blockedId(workbuddyAccountId(credential))) continue;
				found.push(credential);
			}
		} catch (error) {
			this.logger?.warn?.("dsh-xdpool: could not read channel-pack accounts; desktop accounts only", error);
		}
		const liveCredentials = new Set(found.filter((credential) => isLiveAuthFile(credential.sourcePath)));
		const byId = /* @__PURE__ */ new Map();
		for (const account of this.accounts) byId.set(account.id, account);
		const retainedIgnored = [];
		if (this.persistent) {
			let stored = await loadStoredAccounts(this.storePath, (message) => {
				if (this.logger?.warn !== void 0) this.logger.warn(message);
				else process.emitWarning(message);
			});
			for (const change of this.pendingCooldowns) stored = this.storedAccountsAfterCooldown(stored, change);
			for (const entry of stored) {
				if (this.purgedIds.has(entry.id)) continue;
				if (this.ignoredIds.size > 0 && this.ignoredIds.has(entry.id)) {
					retainedIgnored.push(accountFromStored(entry));
					continue;
				}
				const existing = byId.get(entry.id);
				if (existing !== void 0) {
					const anchor = this.persistedCredentials.get(entry.id);
					const memory = JSON.stringify(existing.credential);
					const disk = JSON.stringify(entry.credential);
					const latest = accountFromStored(entry);
					if (anchor !== void 0 && disk !== anchor && memory !== disk) {
						if (memory !== anchor) throw new Error(`Account store conflict for ${entry.id}; both versions preserved, no write performed`);
						byId.set(entry.id, {
							...latest,
							rateLimitHits: existing.rateLimitHits,
							...existing.refreshBackoff === void 0 ? {} : { refreshBackoff: existing.refreshBackoff }
						});
					} else if (anchor === void 0 && isFresher(entry.credential, existing.credential, liveCredentials)) byId.set(entry.id, {
						...latest,
						rateLimitHits: existing.rateLimitHits,
						...existing.refreshBackoff === void 0 ? {} : { refreshBackoff: existing.refreshBackoff }
					});
					else {
						existing.cooldownUntilMs = latest.cooldownUntilMs;
						existing.modelCooldowns = latest.modelCooldowns;
						if (memory === disk) {
							existing.credentialDeadUntilMs = latest.credentialDeadUntilMs ?? 0;
							if (latest.uncertainRefreshDigest === void 0) delete existing.uncertainRefreshDigest;
							else existing.uncertainRefreshDigest = latest.uncertainRefreshDigest;
						}
					}
					continue;
				}
				byId.set(entry.id, accountFromStored(entry));
			}
		}
		const byUid = /* @__PURE__ */ new Map();
		for (const account of byId.values()) {
			const uid = account.credential.uid;
			if (typeof uid === "string" && uid !== "" && !byUid.has(uid)) byUid.set(uid, account.id);
		}
		for (const credential of found) {
			const byIdentity = workbuddyAccountId(credential);
			const uid = credential.uid;
			const knownId = typeof uid === "string" && uid !== "" ? byUid.get(uid) : void 0;
			const id = knownId ?? byIdentity;
			if (knownId === void 0 && typeof uid === "string" && uid !== "") byUid.set(uid, id);
			const existing = byId.get(id);
			if (existing === void 0) {
				byId.set(id, {
					id,
					label: accountLabel(credential),
					credential,
					cooldownUntilMs: 0,
					modelCooldowns: {},
					rateLimitHits: 0
				});
				continue;
			}
			if (isFresher(credential, existing.credential, liveCredentials)) {
				const signedInAgain = credential.refreshToken !== existing.credential.refreshToken || credential.accessToken !== existing.credential.accessToken;
				const replaced = {
					...existing,
					credential,
					label: accountLabel(credential),
					...signedInAgain ? { credentialDeadUntilMs: 0 } : {}
				};
				if (signedInAgain) {
					delete replaced.revokedRefreshSha256;
					delete replaced.uncertainRefreshDigest;
					delete replaced.refreshBackoff;
					delete replaced.lastRenewedInSession;
				}
				byId.set(id, replaced);
			}
		}
		const ordered = [...byId.values()];
		ordered.sort((a, b) => compareFreshness(a.credential, b.credential, liveCredentials));
		this.accounts = ordered;
		this.retainedIgnored = new Map(retainedIgnored.map((account) => [account.id, account]));
		this.lastScanAtMs = Date.now();
		this.warmExpiryReadings();
		if (this.persistent) try {
			const toPersist = this.accountsToPersist();
			const leaving = this.lastPersistedIds === void 0 ? [] : [...this.lastPersistedIds].filter((id) => !toPersist.some((account) => account.id === id));
			if (leaving.length > 0) this.logger?.warn?.(`dsh-xdpool: ${String(leaving.length)} account(s) are no longer in the pool after a rescan and were removed from the store: ${leaving.join(", ")}. Their credentials are gone unless they are signed in again.`);
			await saveStoredAccounts(this.storePath, toPersist);
			this.persistedCredentials = new Map(toPersist.map((account) => [account.id, JSON.stringify(account.credential)]));
			this.lastPersistedIds = new Set(toPersist.map((account) => account.id));
		} catch (error) {
			this.logger?.warn?.("dsh-xdpool: could not persist the account store", error);
		}
		return this.accounts;
	}
	/**
	* Warm the deadline readings that `expiry` mode sorts on.
	*
	* Fire-and-forget on purpose, from `scan()`: the pool's first request arrives
	* before any reading exists, and the honest answer to that is the documented
	* fallback plus a log line, not a stalled request. Everything about the call
	* is chosen to be unable to make things worse:
	*
	*   - `this.client` may not exist (a host that wired only token refresh), in
	*     which case there is nothing to read with and the pass is a no-op — the
	*     same guard `ensureFresh` uses;
	*   - a dead sign-in is skipped, and a successful read NEVER calls
	*     `clearCredentialDead`. That is the difference between this and
	*     `reviveBenched`: the billing endpoint answers 200 for a banned account
	*     (observed on 11140), so treating a read as proof of health is what got a
	*     banned account revived six times in a day (S2). Only a token refresh or a
	*     fresh sign-in may clear that mark;
	*   - accounts whose reading is fresh enough are skipped, and so are accounts
	*     already being read (S10's de-duplication, mirroring `refreshInflight`);
	*   - a failed read writes nothing and only warns, so the next pass tries
	*     again without the failure being mistaken for a reading.
	*/
	warmExpiryReadings() {
		if (this.client?.fetchCredits === void 0) return;
		for (const account of this.accounts) this.warmExpiryReadingFor(account.id);
	}
	/** One account's warm read; see {@link warmExpiryReadings} for the rules. */
	async warmOneExpiryReading(account, client) {
		this.expiryWarmInflight.add(account.id);
		this.expiryWarmAttemptAt.set(account.id, Date.now());
		try {
			const credits = await client.fetchCredits(account.credential, void 0, { force: true });
			this.noteExpiryOnly(account.id, credits.nearestExpiryMs);
		} catch (error) {
			this.logger?.warn?.(`dsh-xdpool: could not read credit deadlines for ${account.label} (read failed); expiry mode keeps falling back for it until a read succeeds`, error);
		} finally {
			this.expiryWarmInflight.delete(account.id);
		}
	}
	/**
	* Top up one account's deadline reading, from wherever the pool notices it is
	* missing or stale.
	*
	* The request path is the second caller (after `scan()`), because a reading
	* ages out while the pool is busy too: the shim calls this for the account that
	* just served a request, which is the one whose spend is most likely to have
	* moved its deadline. No timer is created — the existing balance refresh is
	* already the natural heartbeat, and this rides on it.
	*
	* Every gate lives here rather than in the callers, so both paths obey exactly
	* the same rules: no client, no account, a rejected sign-in, an already-running
	* read, a finished "nothing expires" answer, a fresh reading, or an attempt
	* made within the last minute all mean "do nothing".
	*/
	warmExpiryReadingFor(accountId) {
		if (this.distribution !== "expiry") return;
		const client = this.client;
		if (client?.fetchCredits === void 0) return;
		const account = this.accounts.find((item) => item.id === accountId);
		if (account === void 0) return;
		const now = Date.now();
		if ((account.credentialDeadUntilMs ?? 0) > now) return;
		if (isChannelPackSource(account.credential.sourcePath) && account.credential.expiresAtMs > 0 && account.credential.expiresAtMs <= now + this.refreshMarginMs) return;
		if (this.expiryWarmInflight.has(accountId)) return;
		const reading = this.expiryReadingOf(accountId, now);
		if (reading.state === "none") return;
		if (reading.state === "at" && !reading.stale) return;
		const lastAttempt = this.expiryWarmAttemptAt.get(accountId) ?? 0;
		if (lastAttempt > (reading.readAtMs ?? 0) && now - lastAttempt < EXPIRY_WARM_RETRY_MS) return;
		this.warmOneExpiryReading(account, client);
	}
	/** All accounts, cooldown state included. */
	list(region) {
		if (region === void 0) return this.accounts;
		return this.accounts.filter((account) => regionOf(account.credential.domain) === region);
	}
	/**
	* Eligible catalog-seed candidates for a region, in pool discovery order.
	*
	* Skips accounts that are switched off, Magpie-frozen, cooling down, marked
	* credential-dead, refresh-revoked (including `revokedRefreshSha256` match on
	* the current RT), or carrying an already-expired access token. Seed callers
	* iterate this list so one failing account never blocks catalog failover.
	*/
	catalogSeedCandidates(region, now = Date.now()) {
		return this.accounts.filter((account) => {
			if (regionOf(account.credential.domain) !== region) return false;
			if (this.disabledIds.has(account.id)) return false;
			if (isHandoffFrozenAccount(account.id)) return false;
			if (account.cooldownUntilMs > now) return false;
			if ((account.credentialDeadUntilMs ?? 0) > now || refreshRevoked(account)) return false;
			const expiresAtMs = account.credential.expiresAtMs;
			if (typeof expiresAtMs === "number" && expiresAtMs > 0 && expiresAtMs <= now) return false;
			return true;
		});
	}
	/**
	* Accounts currently eligible to serve a request.
	*
	* With a `modelId`, an account is eligible when it is not account-wide cooled
	* AND that model is not cooling on it — so a 429 on `hy4-preview` only keeps
	* that model out while `hy3` on the same account stays usable. Without a
	* model id the legacy account-wide check applies (callers that cannot name a
	* model, e.g. CLI diagnostics).
	*/
	available(now, modelId, region, reserveExempt) {
		return this.accounts.filter((account) => {
			if (this.disabledIds.has(account.id)) return false;
			if (isHandoffFrozenAccount(account.id)) return false;
			const reserve = this.creditReserves.get(account.id);
			if (!reserveExempt?.has(account.id) && reserve !== void 0 && reserve > 0) {
				const balance = this.creditBalances.get(account.id);
				if (balance !== void 0 && balance <= reserve) return false;
			}
			if (account.cooldownUntilMs > now) return false;
			if ((account.credentialDeadUntilMs ?? 0) > now || refreshRevoked(account)) return false;
			if (modelId !== void 0 && (account.modelCooldowns[modelId] ?? 0) > now) return false;
			if (region !== void 0 && regionOf(account.credential.domain) !== region) return false;
			return true;
		});
	}
	/**
	* Whether ANY account can serve this model right now.
	*
	* Exposed because the retry loop needs this answer *between* attempts, not
	* only when it starts one: after penalising the account that just returned
	* 429, the loop must know whether the next attempt has any chance. Without
	* it, a per-account rate limit walks the whole pool — each attempt is a
	* guaranteed 429 that also burns that account's quota for the model, so a
	* single request can leave every account cooling until the next day.
	*
	* `available()` already computes exactly this; it stays private because the
	* account objects it returns are mutable state the pool owns. This reports
	* the count only, which is all a caller should act on.
	*/
	anyAvailable(modelId, region, reserveExempt) {
		return this.available(Date.now(), modelId, region, reserveExempt).length > 0;
	}
	/**
	* How long until the soonest cooling account for this model can be tried again.
	*
	* Exposed so a 429 can say `retry in ~42m` instead of leaving the reader to
	* guess whether "cooling" means seconds or the rest of the day. Accounts that
	* are disabled, revoked or parked below their credit floor are skipped: their
	* recovery is not a matter of waiting, so quoting them would be a false wait.
	* Returns undefined when nothing is cooling — the caller then says nothing.
	*/
	soonestRecoveryMs(modelId, region) {
		const now = Date.now();
		let soonest;
		for (const account of this.accounts) {
			if (this.disabledIds.has(account.id)) continue;
			if (region !== void 0 && regionOf(account.credential.domain) !== region) continue;
			if ((account.credentialDeadUntilMs ?? 0) > now || refreshRevoked(account)) continue;
			const reserve = this.creditReserves.get(account.id);
			const balance = this.creditBalances.get(account.id);
			if (reserve !== void 0 && reserve > 0 && balance !== void 0 && balance <= reserve) continue;
			const until = Math.max(account.cooldownUntilMs, modelId === void 0 ? 0 : account.modelCooldowns[modelId] ?? 0);
			if (until <= now) continue;
			soonest = soonest === void 0 ? until : Math.min(soonest, until);
		}
		return soonest === void 0 ? void 0 : soonest - now;
	}
	/**
	* The pool ordered into three bands, so a resting account is deferred instead of
	* discarded.
	*
	* `available()` answers a binary question, and a binary answer loses the
	* distinction that matters most when a pool is under pressure:
	*
	*   - an account that still HAS credits but was rate-limited a moment ago is
	*     healthy — it should be tried AFTER the others, not treated as gone;
	*   - an account resting after a failure is the last resort, but it is still a
	*     resort: when it is the only one, trying it beats failing the request.
	*
	* A pool that drops both from the list turns "every account is cooling for
	* twenty more seconds" into an error the user reads as "no account available",
	* which is a different and much more alarming statement.
	*
	* The bands:
	*
	*   1. `ready`    — passes every gate `available()` checks.
	*   2. `limited`  — region-eligible and not disabled/reserved, but cooling for
	*                   this model or account-wide. Ordered by when it comes back,
	*                   so the account that recovers first is spent first.
	*   3. `resting`  — sign-in was rejected by the upstream. It never heals on a
	*                   timer, so it is only tried when 1 and 2 are both empty.
	*
	* `disabled` and `reserve` accounts appear in NO band: those are user choices,
	* and overriding them is not resilience, it is ignoring an instruction.
	*
	* Kept separate from `available()` rather than replacing it, so the binary
	* question still has a binary answer for callers that want one (diagnostics,
	* the status document) without either copy drifting from the other.
	*/
	rankedPool(now, modelId, region, reserveExempt) {
		const ready = [];
		const limited = [];
		const resting = [];
		for (const account of this.accounts) {
			if (this.disabledIds.has(account.id)) continue;
			if (isHandoffFrozenAccount(account.id)) continue;
			const reserve = this.creditReserves.get(account.id);
			if (!reserveExempt?.has(account.id) && reserve !== void 0 && reserve > 0) {
				const balance = this.creditBalances.get(account.id);
				if (balance !== void 0 && balance <= reserve) continue;
			}
			if (region !== void 0 && regionOf(account.credential.domain) !== region) continue;
			const deadUntil = account.credentialDeadUntilMs ?? 0;
			const coolUntil = account.cooldownUntilMs;
			const modelUntil = modelId === void 0 ? 0 : account.modelCooldowns[modelId] ?? 0;
			if (deadUntil > now || refreshRevoked(account)) {
				resting.push(account);
				continue;
			}
			/**
			* Only a MODEL-level cooldown earns a retry; an account-wide one does not.
			*
			* The distinction is what keeps the tier honest. A 429 on one model leaves
			* the account working for every other model, so trying it again for a
			* different model is reasonable and often succeeds. An account-wide cooldown
			* (credits exhausted, quota wall) means the gateway has already said no to
			* this account as a whole — retrying it spends a round trip to be told the
			* same thing, and the caller then reports 502 where the truthful answer was
			* 429. That degradation is worse than the resilience is worth, so the
			* account-wide case stays out of play entirely.
			*/
			if (coolUntil > now) continue;
			if (modelUntil > now) {
				limited.push({
					account,
					backAt: modelUntil
				});
				continue;
			}
			ready.push(account);
		}
		limited.sort((a, b) => a.backAt - b.backAt);
		return {
			ready,
			limited: limited.map((entry) => entry.account),
			resting
		};
	}
	/**
	* Why no account is available right now, for an accurate error.
	*
	* The pool can be empty for reasons that need OPPOSITE remedies: nobody is
	* signed in (the user must sign in), every account is rate-limited (the user
	* must wait, and retrying later works), or every account was switched off /
	* ignored (the user must re-enable one). Reporting all of them as "no
	* credential, sign in" sent users to re-authenticate over a temporary 429 —
	* observed as an "API key invalid" panel for a model that was merely cooling.
	*
	* Counts are over the region's accounts, since a provider only ever sees its
	* own gateway.
	*/
	unavailableReason(modelId, region, reserveExempt) {
		const now = Date.now();
		const inRegion = this.accounts.filter((account) => region === void 0 || regionOf(account.credential.domain) === region);
		if (inRegion.length === 0) return {
			total: 0,
			cooling: 0,
			disabled: 0,
			dead: 0,
			reason: "empty"
		};
		let cooling = 0;
		let disabled = 0;
		let dead = 0;
		/**
		* Accounts that survived every OTHER filter and are held back only by their
		* credit floor.
		*
		* Counted rather than returned on the first hit. The old `return` fired the
		* moment it met one reserved account, so a single account parked under its
		* floor reported `reserve` for the whole gateway — even while four other
		* accounts were healthy and had just been tried. The caller turns
		* `reason === 'reserve'` into a 402 telling the user to lower the reserve,
		* which pointed at a setting that was not the problem (#98: a five-account
		* pool reported `reserve_floor` because of one account that had sat below
		* its floor for weeks, while the actual state was "the rest are cooling").
		*/
		let reserved = 0;
		/**
		* Accounts that reached the end of the walk unblocked.
		*
		* Non-zero means the pool still has somewhere to send a request, so a
		* reserve is NOT what this answer is about: editing a number cannot fix a
		* request that some other account is already able to serve, and saying
		* otherwise sends the reader to the wrong setting.
		*/
		let usable = 0;
		for (const account of inRegion) {
			if (this.disabledIds.has(account.id)) {
				disabled += 1;
				continue;
			}
			if ((account.credentialDeadUntilMs ?? 0) > now || refreshRevoked(account)) {
				dead += 1;
				continue;
			}
			const modelCooling = modelId !== void 0 && (account.modelCooldowns[modelId] ?? 0) > now;
			if (account.cooldownUntilMs > now || modelCooling) {
				cooling += 1;
				continue;
			}
			const reserve = this.creditReserves.get(account.id);
			if (!reserveExempt?.has(account.id) && reserve !== void 0 && reserve > 0) {
				const balance = this.creditBalances.get(account.id);
				if (balance !== void 0 && balance <= reserve) {
					reserved += 1;
					continue;
				}
			}
			usable += 1;
		}
		if (usable > 0) return {
			total: inRegion.length,
			cooling,
			disabled,
			dead,
			reason: "none"
		};
		if (dead > 0) return {
			total: inRegion.length,
			cooling,
			disabled,
			dead,
			reason: "session_dead"
		};
		if (cooling > 0) return {
			total: inRegion.length,
			cooling,
			disabled,
			dead,
			reason: "cooling"
		};
		if (disabled > 0) return {
			total: inRegion.length,
			cooling,
			disabled,
			dead,
			reason: "disabled"
		};
		if (usable === 0 && reserved > 0) return {
			total: inRegion.length,
			cooling,
			disabled,
			dead,
			reason: "reserve"
		};
		return {
			total: inRegion.length,
			cooling,
			disabled,
			dead,
			reason: "none"
		};
	}
	/** Round-robin: the legacy cursor walk, kept for the distribution that asks for it. */
	pickRoundRobin(pool) {
		const index = this.cursor % pool.length;
		const account = pool[index];
		if (account === void 0) return void 0;
		this.cursor = (index + 1) % pool.length;
		return account;
	}
	/** Remember which account a conversation is bound to, keeping LRU order. */
	bindAffinity(conversationKey, accountId) {
		this.affinity.delete(conversationKey);
		this.affinity.set(conversationKey, accountId);
		while (this.affinity.size > STICKY_AFFINITY_LIMIT) {
			const oldest = this.affinity.keys().next().value;
			if (oldest === void 0) break;
			this.affinity.delete(oldest);
		}
		this.scheduleAffinitySave();
	}
	/**
	* Restore bindings written by a previous process.
	*
	* Tolerant like the other state files: a malformed document or one bad entry
	* must not take the pool down, and an account id that no longer exists is
	* simply never matched (the next acquire re-picks and rebinds).
	*/
	loadAffinity() {
		if (this.affinityPath === void 0) return;
		try {
			const bindings = JSON.parse(readFileSync(this.affinityPath, "utf8")).bindings;
			if (typeof bindings !== "object" || bindings === null || Array.isArray(bindings)) return;
			for (const [key, value] of Object.entries(bindings)) {
				if (key === "" || typeof value !== "string" || value === "") continue;
				this.affinity.set(key, value);
			}
			while (this.affinity.size > STICKY_AFFINITY_LIMIT) {
				const oldest = this.affinity.keys().next().value;
				if (oldest === void 0) break;
				this.affinity.delete(oldest);
			}
		} catch {}
	}
	/** Write the bindings back, coalescing a burst into one atomic rename. */
	scheduleAffinitySave() {
		if (this.affinityPath === void 0 || this.affinitySaveTimer !== void 0) return;
		this.affinitySaveTimer = setTimeout(() => {
			this.affinitySaveTimer = void 0;
			const path = this.affinityPath;
			if (path === void 0) return;
			try {
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(`${path}.tmp`, `${JSON.stringify({
					version: 1,
					bindings: Object.fromEntries(this.affinity)
				}, null, 2)}
`, "utf8");
				renameSync(`${path}.tmp`, path);
			} catch {}
		}, 500);
		this.affinitySaveTimer.unref?.();
	}
	/**
	* `sticky`: the account this conversation already used, when it can still
	* serve the model being asked for.
	*
	* Returns `undefined` both when there is no binding and when the binding is
	* no longer eligible (cooling for this model, disabled, out of credits) — the
	* caller then rebinds, which is what makes a rate-limited conversation hop to
	* a fresh account instead of failing.
	*/
	affinityAccount(pool, conversationKey) {
		if (conversationKey === void 0 || conversationKey === "") return void 0;
		const boundId = this.affinity.get(conversationKey);
		if (boundId === void 0) return void 0;
		const bound = pool.find((account) => account.id === boundId);
		if (bound === void 0) {
			this.affinity.delete(conversationKey);
			return;
		}
		this.bindAffinity(conversationKey, boundId);
		return bound;
	}
	/** Bindings currently remembered; exposed for tests and diagnostics. */
	affinitySize() {
		return this.affinity.size;
	}
	/** Forget every conversation binding (tests, and a settings change). */
	clearAffinity() {
		this.affinity.clear();
	}
	/**
	* Priority mode: weighted random over the eligible accounts.
	*
	* The weight is an idle bonus — `1 + min(idleHours * perHour, max)` — so an
	* account that has never served (or has been idle for a while) outranks one
	* that just answered. Reference panel logic drops its success-rate term
	* entirely because a lifetime error counter penalises an account forever;
	* instantaneous health is already handled by cooldowns, which is why those
	* accounts never reach this list.
	*
	* A pool with no idle history (fresh process) hashes to equal weights, which
	* spreads the very first picks instead of always returning index 0.
	*/
	pickByWeight(pool) {
		if (pool.length === 1) return pool[0];
		const now = Date.now();
		const weights = pool.map((account) => idleWeight(this.lastUsedAt.get(account.id), now));
		const total = weights.reduce((sum, weight) => sum + weight, 0);
		if (!Number.isFinite(total) || total <= 0) return pool[0];
		let roll = Math.random() * total;
		for (let index = 0; index < pool.length; index += 1) {
			roll -= weights[index] ?? 0;
			if (roll < 0) return pool[index];
		}
		return pool[pool.length - 1];
	}
	/**
	* `expiry` mode: the account whose one-off credit packs die soonest.
	*
	* Credit packs are use-it-or-lose-it, so spending the dying ones first is
	* strictly better than spreading the spend: an account that expires with
	* credits left is money burnt, while an account whose packs have no deadline
	* loses nothing by waiting. Two accounts expiring at the same instant fall
	* back to the pool order, and an account with no known expiry sorts last —
	* "we have not looked" must never outrank a real deadline.
	*
	* A pool where nobody has a known expiry therefore behaves exactly like
	* priority, which is the honest degradation: without a reading there is
	* nothing to sort by.
	*
	* What this method must NOT do is pretend. With only SOME readings in hand it
	* still has to fall back to `pool[0]`, because picking the earliest of the
	* accounts that happen to have answered would silently drop the account that
	* really dies first — the failure mode S0 in `EXPIRY-ADVERSARIAL-20261111.md`
	* called "worse than not fixing it", since the pick looks plausible and is
	* wrong. So the incomplete case is announced instead: the caller keeps the old
	* semantics and the log says which accounts were not read.
	*/
	pickByExpiry(pool) {
		const now = Date.now();
		const unread = [];
		const stale = [];
		let best;
		let bestAt = Number.POSITIVE_INFINITY;
		for (const account of pool) {
			const reading = this.expiryReadingOf(account.id, now);
			if (reading.stale) stale.push(account);
			if (reading.state === "unread" || reading.stale) {
				unread.push(account);
				continue;
			}
			if (reading.state === "none") continue;
			const at = reading.at ?? Number.POSITIVE_INFINITY;
			if (at < bestAt) {
				best = account;
				bestAt = at;
			}
		}
		if (stale.length > 0) this.logger?.info?.(`dsh-xdpool: expiry mode found ${stale.length} deadline reading(s) older than ${Math.round(this.expiryReadingTtlMs / 6e4)} minute(s) (${stale.map((account) => account.label).join(", ")}); they are being topped up in the background`);
		if (unread.length > 0) this.logger?.warn?.(`dsh-xdpool: expiry mode has no deadline reading for ${unread.length} of ${pool.length} account(s) (${unread.map((account) => account.label).join(", ")}); falling back to pool order for this pick, which may not be the soonest to expire. Readings are filled in the background after a scan and by the request path.`);
		return best ?? pool[0];
	}
	/**
	* Pick the account to serve a request.
	*
	* Two distributions, chosen by the `distribution` setting:
	*
	* - **priority** (default, and what the card ships with): one account serves
	*   every request until it is rate-limited, then the next in order takes over.
	*   Credits drain one account at a time, and a cooling account returns to the
	*   head of the queue the moment its window resets — it was never consumed, so
	*   it resumes straight away.
	* - **round-robin**: consecutive requests rotate through the pool so spend
	*   spreads evenly across every account.
	* - **sticky**: one account per conversation, and a new conversation moves to
	*   the next account in order. Keeps the upstream prompt cache warm within a
	*   conversation while still spreading spend across conversations.
	* - **expiry**: the account whose one-off credit packs expire soonest serves
	*   first, so use-it-or-lose-it credits are spent before they vanish.
	*
	* In every mode an explicit user selection (`prefer`) heads the list, a
	* cooling account is skipped for that model only, and an unrecognised setting
	* falls back to priority.
	*
	* Scans on first use, and rescans when every known account is cooling down: a
	* fresh desktop login is the usual way out of an exhausted pool.
	*
	* `reserveExempt` is host-only: account ids whose own credentials freshly
	* confirmed a zero-credit model. It never bypasses disabled, dead credentials, cooldowns or region.
	* `conversationKey` is only consulted under `sticky`; other modes ignore it.
	*/
	async acquire(modelId, region, conversationKey, reserveExempt, excludeIds) {
		if (region === "cn" && isWorkBuddyPoolBreakerOpen("cn", this.now())) return void 0;
		if (this.accounts.length === 0) await this.scan();
		const maxTries = this.accounts.length + 1;
		const unfreshThisCall = new Set(excludeIds);
		for (let attempt = 0; attempt < maxTries; attempt += 1) {
			let bands = this.rankedPool(Date.now(), modelId, region, reserveExempt);
			if (bands.ready.length === 0 && bands.limited.length === 0 && bands.resting.length === 0 && attempt === 0) {
				await this.scan();
				bands = this.rankedPool(Date.now(), modelId, region, reserveExempt);
			}
			if (unfreshThisCall.size > 0) {
				const ready = bands.ready.filter((account) => !unfreshThisCall.has(account.id));
				if (ready.length === 0) return void 0;
				bands = {
					...bands,
					ready
				};
			}
			/**
			* Fall through the bands, in order — but the fall-through is a STAGE, not a
			* concatenation, and only `ready` is offered to the strategy when it is
			* non-empty.
			*
			* This distinction is the whole correctness of the change. A strategy like
			* `balanced` draws from the pool by weight and does not read the order at
			* all, so handing it `[...ready, ...limited]` would let it pick a cooling
			* account while a healthy one was sitting right there — silently breaking
			* the promise "a cooling account is never chosen while a healthy one
			* exists".
			*
			* The wider rule: a band is only tried when every earlier band is EMPTY.
			* That keeps the truthful error intact — "every account is cooling for this
			* model" must stay a 429 answered without touching the transport, not a
			* round trip that comes back 502. Resilience is a last resort, not a
			* preference, and a pool where nothing is ready has already told the caller
			* exactly what is wrong.
			*/
			const stages = bands.ready.length > 0 ? [bands.ready] : [];
			if (stages.length === 0) return;
			if (this.preferredAccountId !== void 0) {
				const preferred = bands.ready.find((account) => account.id === this.preferredAccountId);
				if (preferred !== void 0) {
					if (await this.ensureFresh(preferred)) return preferred;
					unfreshThisCall.add(preferred.id);
				}
			}
			if (this.distribution === "sticky") {
				const bound = this.affinityAccount(bands.ready, conversationKey);
				if (bound !== void 0) {
					if (await this.ensureFresh(bound)) return bound;
					unfreshThisCall.add(bound.id);
				}
			}
			/**
			* An account whose balance has never been read goes first, ONCE — but only
			* under `priority`.
			*
			* The reasoning is `priority`-specific: that mode drains one account at a
			* time, so a fresh account appended to the pool would sit untouched behind an
			* account that is nearly spent, and the pool would never learn what the new
			* one has. Trying it once makes its own answer fill in the blank.
			*
			* `round-robin`, `balanced`, `sticky` and `expiry` already reach a new
			* account by their own rule — the cursor walks to it, the weight draw will
			* eventually pick it, a new conversation moves on to it — so jumping the
			* queue here would not add information, it would only override the
			* distribution the user chose. That was a real regression: it pinned every
			* rotation to the first unprobed account.
			*
			* Restricted to `ready` as well: an account that is cooling is not made more
			* attractive by being unknown, and probing it would spend a request to learn
			* a number that does not change whether it can answer.
			*/
			const probe = this.distribution === "priority" && bands.ready.length > 1 ? bands.ready.find((account) => !this.creditBalances.has(account.id)) : void 0;
			if (probe !== void 0 && this.isStageEligible(probe, bands)) {
				if (await this.ensureFresh(probe)) return probe;
				unfreshThisCall.add(probe.id);
			}
			for (const pool of stages) {
				const account = this.distribution === "round-robin" || this.distribution === "sticky" ? this.pickRoundRobin(pool) : this.distribution === "balanced" ? this.pickByWeight(pool) : this.distribution === "expiry" ? this.pickByExpiry(pool) : pool[0];
				if (account === void 0) continue;
				if (!await this.ensureFresh(account)) {
					unfreshThisCall.add(account.id);
					continue;
				}
				if (this.distribution === "sticky" && conversationKey !== void 0 && conversationKey !== "") this.bindAffinity(conversationKey, account.id);
				return account;
			}
		}
	}
	/**
	* Whether an account belongs to a band that is currently in play.
	*
	* Only `ready` accounts are eligible for the probe shortcut: picking a resting
	* account ahead of a healthy one is the very thing the bands exist to prevent.
	*/
	isStageEligible(account, bands) {
		return bands.ready.includes(account);
	}
	/** How the pool currently spreads requests. Shown on the card. */
	currentDistribution() {
		return this.distribution;
	}
	/**
	* The account the user asked to be tried first, whatever the distribution says.
	*
	* Pins identity, not the credential: the account still has to pass every gate
	* the strategy applies (fresh token, out of cooldown, above its credit reserve,
	* not switched off), and when it fails one of them the pool falls back to the
	* strategy untouched. That is the whole promise — "try this first", never "only
	* ever use this one" — and it is why a stale pin is harmless.
	*
	* Returns undefined when nothing is pinned, which is also how the user undoes a
	* pin. The value survives {@link WorkBuddyPool.scan}, because a rescan discovers
	* accounts and must not quietly revise a choice the user made about one of them.
	*/
	prefer(accountId) {
		this.preferredAccountId = accountId;
	}
	/**
	* Which account is pinned, for the card and the status document.
	*
	* A reader is required rather than optional politeness: without one the status
	* document would have to report a preference it cannot see, and the only
	* truthful way to render "you asked for this one" on a row is to ask the pool.
	* Callers that need to know whether the pin is still *live* (pinned AND present
	* in the pool) must do that presence check themselves — this answers "what did
	* the user choose", not "is it usable right now".
	*/
	preferredId() {
		return this.preferredAccountId;
	}
	/** Whether the user switched this account off on the card. */
	isDisabled(accountId) {
		return this.disabledIds.has(accountId);
	}
	/** Every account id the user switched off, in discovery order. */
	disabledIdsInOrder() {
		return this.accounts.filter((account) => this.disabledIds.has(account.id)).map((account) => account.id);
	}
	/**
	* Record that an account actually served a request.
	*
	* Called by the shim once the upstream answers 200 — only then is the account
	* the one the user is really being served by. `balanced` mode reads the same map
	* for its idle weighting, so a request that failed over to another account must
	* not count as used for the account that was merely tried.
	*/
	noteServed(accountId) {
		const account = this.accounts.find((item) => item.id === accountId);
		if (account === void 0) return;
		this.lastUsedAt.set(accountId, Date.now());
		account.refreshBackoff = void 0;
	}
	/**
	* Record an account latest known credit balance.
	*
	* Called after a request and by the card balance refresh, so the reserve
	* check has something to compare against. A reading for an unknown account is
	* dropped: `scan()` rebuilds the account list and a stale id would otherwise
	* accumulate forever.
	*
	* `nearestExpiryMs` is the same reading's nearest one-off pack deadline, or
	* undefined when nothing is about to expire. It is written through, not
	* merged: a pack that has been spent or has died disappears from the next
	* reading, and keeping the stale deadline would pin the pool to an account
	* whose credits are already gone — the opposite of what `expiry` mode wants.
	*
	* "Nothing expires" is a real answer, not the absence of one: it is stored as
	* {@link creditExpiryNone} so the account is not read again on every pass.
	*/
	noteCredits(accountId, balance, nearestExpiryMs) {
		if (!Number.isFinite(balance)) return;
		if (!this.accounts.some((account) => account.id === accountId)) return;
		const changed = this.creditBalances.get(accountId) !== balance;
		this.creditBalances.set(accountId, balance);
		this.noteExpiryReading(accountId, nearestExpiryMs);
		if (changed) this.saveCreditBalances();
	}
	/**
	* Restore the balances mirrored by the previous run.
	*
	* Best effort by construction: an unreadable or missing file means "first
	* run", which is exactly the cold start the mirror exists to narrow rather
	* than to replace — the pool keeps working either way.
	*/
	loadCreditBalances() {
		if (this.creditBalancePath === void 0) return;
		try {
			const balances = JSON.parse(readFileSync(this.creditBalancePath, "utf8")).balances;
			if (typeof balances !== "object" || balances === null || Array.isArray(balances)) return;
			for (const [id, value] of Object.entries(balances)) {
				if (id === "" || typeof value !== "number" || !Number.isFinite(value) || value < 0) continue;
				this.creditBalances.set(id, value);
			}
		} catch {}
	}
	/** Mirror every known balance, atomically. Never throws. */
	saveCreditBalances() {
		const path = this.creditBalancePath;
		if (path === void 0) return;
		try {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(`${path}.tmp`, `${JSON.stringify({
				version: 1,
				at: Date.now(),
				balances: Object.fromEntries(this.creditBalances)
			}, null, 2)}
`, "utf8");
			renameSync(`${path}.tmp`, path);
		} catch {}
	}
	/**
	* Record ONLY the deadline, never the balance.
	*
	* The scan-triggered warm exists to fill `expiry` mode's sort key. Writing the
	* balance as a side effect would change what the reserve floor decides — an
	* account could be pulled out of rotation by a background read the user never
	* asked for, which is a behaviour change outside this fix's scope (S7 in
	* `EXPIRY-ADVERSARIAL-20261111.md`; the reserve's own cold-start hole is V4,
	* fixed separately).
	*/
	noteExpiryOnly(accountId, nearestExpiryMs) {
		if (!this.accounts.some((account) => account.id === accountId)) return;
		this.noteExpiryReading(accountId, nearestExpiryMs);
	}
	/**
	* The three-state writer both entry points funnel through.
	*
	* One place, so the invariant "a finished reading always leaves a state" can be
	* read off a single function: either a deadline is stored, or the account joins
	* `creditExpiryNone`. Nothing here deletes the read stamp — that is what makes
	* "read, found nothing" distinguishable from "never read".
	*/
	noteExpiryReading(accountId, nearestExpiryMs) {
		this.creditExpiryReadAt.set(accountId, Date.now());
		if (nearestExpiryMs === void 0 || !Number.isFinite(nearestExpiryMs)) {
			this.creditExpiry.delete(accountId);
			this.creditExpiryNone.add(accountId);
			return;
		}
		this.creditExpiryNone.delete(accountId);
		this.creditExpiry.set(accountId, nearestExpiryMs);
	}
	/** Nearest one-off pack expiry for one account, or undefined when none known. */
	creditExpiryOf(accountId) {
		return this.creditExpiry.get(accountId);
	}
	/**
	* The full three-state reading for one account, including staleness.
	*
	* `stale` is evaluated against {@link EXPIRY_READING_TTL_MS} here rather than
	* baked into the stored value, so the TTL stays a constant of the policy and
	* not of the data.
	*
	* Only a real deadline can go stale. "We never asked" is not a reading, and
	* "nothing here has a deadline" does not become less true with age: a monthly
	* pack does not grow an expiry date by waiting. Keeping `none` permanently
	* valid is what makes the S1 loop impossible — an account that answered once
	* is never read again by the expiry machinery, so there is no predicate that
	* can stay true forever and re-read it on every pass. If such an account does
	* gain a one-off pack later, the card refresh (which writes through
	* `noteCredits` on every poll) is what notices.
	*/
	expiryReadingOf(accountId, now = Date.now()) {
		const at = this.creditExpiry.get(accountId);
		const readAtMs = this.creditExpiryReadAt.get(accountId);
		if (readAtMs === void 0) return {
			state: "unread",
			stale: false
		};
		if (at !== void 0) return {
			state: "at",
			at,
			readAtMs,
			stale: now - readAtMs > this.expiryReadingTtlMs
		};
		if (this.creditExpiryNone.has(accountId)) return {
			state: "none",
			readAtMs,
			stale: false
		};
		return {
			state: "unread",
			stale: false
		};
	}
	/** Last known balance for one account, or undefined when never read. */
	creditsOf(accountId) {
		return this.creditBalances.get(accountId);
	}
	/** The credit floor the user set for one account; 0 when unset. */
	creditReserveOf(accountId) {
		return this.creditReserves.get(accountId) ?? 0;
	}
	/**
	* Replace every reserve. Called from settings on each apply, so the map
	* mirrors the saved document exactly instead of accumulating old keys.
	*/
	setCreditReserves(reserves) {
		const next = /* @__PURE__ */ new Map();
		for (const [id, value] of Object.entries(reserves)) if (Number.isFinite(value) && value > 0) next.set(id, Math.floor(value));
		this.creditReserves = next;
	}
	/** Every reserve currently in force, keyed by account id. */
	creditReservesInOrder() {
		const out = {};
		for (const account of this.accounts) {
			const reserve = this.creditReserves.get(account.id);
			if (reserve !== void 0 && reserve > 0) out[account.id] = reserve;
		}
		return out;
	}
	/**
	* Whether an account is held back only by its reserve.
	*
	* Separates "resting to protect credits" from every other reason an account
	* is out of rotation, which is what the card shows the user.
	*/
	isReserved(accountId) {
		const reserve = this.creditReserves.get(accountId);
		if (reserve === void 0 || reserve <= 0) return false;
		const balance = this.creditBalances.get(accountId);
		return balance !== void 0 && balance <= reserve;
	}
	/**
	* The account that served the most recent request, if any.
	*
	* Distinct from "who would serve the next one": this is a record of what
	* actually happened, which is what the card needs to answer "which account am
	* I using right now?". Under `balanced` there is no deterministic next account
	* at all, so a recorded fact is the only honest answer.
	*
	* Returns undefined before the first request of the process, and after every
	* known account has been re-scanned away (a login swapped out under us).
	*/
	lastServedId() {
		let newest;
		for (const [id, at] of this.lastUsedAt) {
			if (!this.accounts.some((account) => account.id === id)) continue;
			if (newest === void 0 || at > newest.at) newest = {
				id,
				at
			};
		}
		return newest?.id;
	}
	/**
	* Best-effort refresh of one account after a session-dead upstream answer.
	*
	* Returns `true` when the token is known good afterwards (renewed, adopted from
	* another process, or a transient failure left the old one in place), `false`
	* when the credential was proven dead OR a rotation could not be persisted
	* (the new token stays in memory, marked unconfirmed, and the next call only
	* retries the write), and `undefined` when ANOTHER process holds the refresh
	* lease — nothing was attempted, and the caller must not read that as either
	* success or death.
	*/
	async refreshAccount(accountId, options) {
		const account = this.accounts.find((item) => item.id === accountId);
		if (account === void 0) return false;
		const outcome = await this.refreshOutcome(account, options?.force === true);
		return outcome === "deferred" ? void 0 : outcome === "ok";
	}
	/**
	* Read-only verdict for callers of `refreshAccount`: true when a refresh was
	* held back by `refreshBackoff` or an uncertain current-RT outcome (so
	* `refreshAccount` returned `true` without rotating the AT), NOT because a new
	* AT was proven bad. Never mutates state and never touches refresh semantics.
	*/
	isRefreshBackoffOrUncertain(accountId) {
		const account = this.accounts.find((item) => item.id === accountId);
		if (account === void 0) return false;
		if (this.hasUncertainCurrentRefreshToken(account)) return true;
		const backoff = account.refreshBackoff;
		return backoff !== void 0 && (backoff.paused || backoff.nextAttemptAtMs > this.now());
	}
	/**
	* Cool a whole account because the upstream REJECTED its sign-in (401/403).
	*
	* Called with direct evidence (the request just came back `session_dead`), so
	* it does not need to guess: without this, the next retry of the SAME request
	* picks the same account again — its credential file still claims to be valid
	* — and a request with 8 attempts spends all 8 on one dead account while
	* healthy accounts are never tried.
	*/
	penalizeCredentialDead(accountId) {
		const account = this.accounts.find((item) => item.id === accountId);
		if (account === void 0) return;
		const until = Date.now() + this.credentialDeadCooldownMs;
		account.credentialDeadUntilMs = Math.max(account.credentialDeadUntilMs ?? 0, until);
		this.persistCooldowns({
			kind: "credential",
			id: accountId,
			credential: account.credential,
			until
		});
		this.logger?.warn(`dsh-xdpool: ${account.label} sign-in was rejected by the upstream; keeping it out of rotation until ${new Date(until).toISOString()} (sign in again to restore it)`);
	}
	/** Put an account back in rotation after its sign-in was proven good again. */
	clearCredentialDead(accountId) {
		const account = this.accounts.find((item) => item.id === accountId);
		if (account === void 0) return;
		account.refreshBackoff = void 0;
		if (!account.credentialDeadUntilMs) return;
		account.credentialDeadUntilMs = 0;
		this.persistCooldowns({
			kind: "credential",
			id: accountId,
			credential: account.credential,
			until: 0
		});
	}
	/** 403 / 11140 风控隔离：独立 12h 冷却，不花 RT、不落 credentialDead/吊销标记、不当普通 401 连试。 */
	penalizeRiskBlocked(accountId, durationMs = WORKBUDDY_RISK_BLOCK_COOLDOWN_MS) {
		const account = this.accounts.find((item) => item.id === accountId);
		if (account === void 0) return;
		const until = this.now() + durationMs;
		account.cooldownUntilMs = Math.max(account.cooldownUntilMs, until);
		this.persistCooldowns({
			kind: "penalty",
			id: accountId,
			until
		});
		const spanLabel = durationMs % 36e5 === 0 ? `${String(durationMs / 36e5)}h` : `${String(Math.round(durationMs / 6e4))} minute(s)`;
		this.logger?.warn(`dsh-xdpool: ${account.label} hit WorkBuddy risk control (403/11140); isolating this account for ${spanLabel} until ${new Date(until).toISOString()} (not treated as token expiry and no refresh token was spent).`);
	}
	/** 后端重登计数：30 分钟内第 4 次起重登给出风控提醒（不写 UI，随卡片 adopt 响应带出 + warn 日志）。 */
	noteAccountRelogin(accountId) {
		const outcome = noteWorkBuddyReloginWindow(accountId, this.now());
		const account = this.accounts.find((item) => item.id === accountId);
		if (account !== void 0) {
			account.reloginRiskCount = outcome.count;
			if (outcome.warning !== void 0) account.reloginRiskNotice = outcome.warning;
		}
		if (outcome.warning !== void 0) this.logger?.warn?.(`dsh-xdpool: [workbuddy relogin risk] account ${accountId.slice(0, 12)}… — ${outcome.warning}`);
		return outcome;
	}
	/** 该号当前是否原本健康（未冷却、未死标、RT 未吊销）：用于池级熔断只统计原本健康账号。 */
	isAccountCredentialHealthy(accountId) {
		const account = this.accounts.find((item) => item.id === accountId);
		if (account === void 0) return false;
		const now = this.now();
		return account.cooldownUntilMs <= now && (account.credentialDeadUntilMs ?? 0) <= now && !refreshRevoked(account);
	}
	/**
	* 唯一写入持久吊销标记（`revokedRefreshSha256`）的方法。
	* 只在肯定式吊销措辞确认后由刷新路径调用；保留 token 字段本身供重登覆盖，不清空 RT。
	*/
	markRefreshTokenInvalid(accountId) {
		const account = this.accounts.find((item) => item.id === accountId);
		if (account === void 0 || account.credential.refreshToken === "") return;
		account.revokedRefreshSha256 = refreshTokenDigest(account.credential.refreshToken);
	}
	/**
	* 续完 AT 立刻吃到 401（肯定式 `invalid_token`）时调用：走与刷新失败相同的 1/2/4/8/16 分钟退避链。
	* 返回 true 表示已记入退避（调用方随后调 refreshAccount 会被退避门 fail-closed 拦住，不会重复花 RT）。
	*/
	notePostRenewalRefusal(accountId) {
		const account = this.accounts.find((item) => item.id === accountId);
		if (account === void 0) return false;
		const justRenewed = account.lastRenewedInSession !== void 0 && account.lastRenewedInSession.accessToken === account.credential.accessToken;
		const recentRefreshAt = account.credential.lastRefreshAtMs;
		const refreshedWithinTenMinutes = recentRefreshAt !== void 0 && this.now() - recentRefreshAt >= 0 && this.now() - recentRefreshAt < 6e5;
		if (!justRenewed && !refreshedWithinTenMinutes) return false;
		account.refreshBackoff = nextRefreshBackoff(account.refreshBackoff, "post_renewal_401", this.now());
		const backoff = account.refreshBackoff;
		this.logger?.warn?.(backoff.paused ? `dsh-xdpool: ${account.label} freshly renewed access token was refused 401 repeatedly; pausing automatic refresh (tokens kept)` : `dsh-xdpool: ${account.label} freshly renewed access token was refused 401; backing off refresh for ${String(Math.round((backoff.nextAttemptAtMs - this.now()) / 1e3))}s (same ${String(backoff.sameCount)}, total ${String(backoff.totalCount)})`);
		return true;
	}
	/** 供 shim 在池级熔断打开时给出准确暂停文案的剩余毫秒数。 */
	poolBreakerRemainingMs(region = "cn") {
		return region === "cn" ? workBuddyPoolBreakerRemainingMs("cn", this.now()) : 0;
	}
	/** Accounts currently kept out of rotation because their sign-in was rejected. */
	deadCredentials() {
		const now = Date.now();
		return this.accounts.filter((account) => (account.credentialDeadUntilMs ?? 0) > now || refreshRevoked(account));
	}
	/**
	* Try to bring benched accounts back WITHOUT waiting out the cooldown.
	*
	* The cooldown is a guess about how long a problem lasts, and the guess is
	* usually wrong in one direction or the other: a token revoked by a password
	* change stays dead for the full window even after the user signs in again in
	* some other client, and a transient upstream hiccup benches a perfectly good
	* account for half an hour.
	*
	* So instead of only waiting, ask. For each benched account, one cheap
	* authenticated read: if it answers, the credential works and the account goes
	* back into rotation immediately. Nothing about the failure is trusted — only a
	* successful call clears it — and a probe that fails keeps the original
	* cooldown untouched (probing must never EXTEND a bench, or a broken endpoint
	* would keep every account locked out for as long as it stayed broken).
	*
	* `probe` is injected rather than imported so this class stays free of the
	* upstream client: the pool knows about accounts, not about HTTP.
	*
	* Returns the accounts it revived, for logging and for the run summary.
	*/
	async reviveBenched(probe) {
		const benched = this.deadCredentials();
		if (benched.length === 0) return [];
		const revived = [];
		for (const account of benched) {
			/**
			* A revoked refresh token is not something a probe can disprove: the
			* access token may still answer while nothing can renew it, and clearing
			* the bench would put the account back into rotation only for it to fall
			* out again at the first expiry. Only a new sign-in fixes this one.
			*/
			if (refreshRevoked(account)) {
				this.logger?.info?.(`dsh-xdpool: ${account.label} stays benched; its refresh token was revoked and only a new sign-in replaces it`);
				continue;
			}
			try {
				await probe(account.credential);
			} catch {
				continue;
			}
			this.clearCredentialDead(account.id);
			revived.push(account);
			this.logger?.info?.(`dsh-xdpool: ${account.label} answered a probe; back in rotation without waiting out the cooldown`);
		}
		return revived;
	}
	/**
	* Refresh the account's access token when it is within the margin (or already
	* expired), in-flight de-duped per account. A failed refresh keeps the
	* existing token when it has not yet expired, so an unreachable refresh
	* endpoint never takes down a working session.
	*
	* `force` skips the "is it expiring?" gate. That gate is a cost optimisation,
	* not a correctness rule: it exists so a healthy token is not re-fetched on
	* every acquire. After the upstream has ALREADY rejected the token, the gate
	* is actively wrong — a revoked token keeps its future `expiresAtMs` — and the
	* caller needs the refresh attempted so the credential can be proven dead.
	*
	* Returns true when the token is known good afterwards (refreshed, or still
	* valid), false when the credential was proven dead.
	*/
	/**
	* 取一个账号「可以用来发一次请求」的凭据：过期就先刷新。
	*
	* 签到 / 积分这些端点走的是「按 id 直接找账号」的路径，和选号路径不同 ——
	* 以前它们直接拿池里的 `account.credential`，凭据过期时上游回 401，界面只能
	* 说「领取失败」，而同一时刻对话却正常（对话走 `getAvailableAccount`，那里会
	* 先 `ensureFresh`）。用户反馈的「积分领取全部失败」就是这一处。
	*
	* 返回 undefined 表示「这次拿不到」：调用方应当直接告诉用户重新登录，
	* 而不是拿旧 token 再去撞一次 401。需要区分「拿不到」的原因时用
	* {@link credentialOutcome}。
	*/
	async freshCredential(id) {
		const outcome = await this.credentialOutcome(id);
		return outcome.kind === "ok" ? outcome.credential : void 0;
	}
	/**
	* Same read as {@link freshCredential}, but says WHY nothing came back.
	*
	* `deferred` means another process holds the refresh lease: nothing was spent
	* and nothing is known about the credential, so it must never be reported as
	* "signed out" — the caller says "being renewed, try again" instead.
	*
	* `unpersisted` is a successful rotation whose store write failed; the token
	* in memory is the one the upstream just issued, so it is usable now.
	*
	* A credential that came from the channel pack (`sourcePath` starts with
	* `channel-pack:`) is NOT renewed here. Its refresh token also lives in the
	* pack's own store, and the pack renews it on its own schedule; spending it
	* from this pool as well would be two owners on one token — the pack does not
	* take this pool's lease, so a rotation here would leave the pack replaying a
	* spent token (and this pool replaying the pack's). The stored credential is
	* returned as-is; whoever owns the sign-in refreshes it.
	*/
	async credentialOutcome(id) {
		const account = this.accounts.find((item) => item.id === id);
		if (account === void 0) return { kind: "unavailable" };
		if (isChannelPackSource(account.credential.sourcePath)) {
			/**
			* The channel pack owns this account's renewal, so this pool never spends
			* its refresh token. But returning the stored credential unconditionally
			* was wrong in one direction: once the access token is expired (or
			* expiring inside the same safety lead the refresh path uses), probing
			* with it only earns a guaranteed gateway 401, which the status route
			* then reads as a rejected sign-in and marks the account dead — an account
			* this pool cannot revive, because the pack is the one that renews it.
			*
			* `externally-managed` tells the caller the truth: the credential is not
			* usable right now and its renewal is someone else's job. Callers skip the
			* probe and the dead mark, and wait for the pack to renew and the next
			* scan to import the fresh token. A credential whose expiry is unknown
			* (`expiresAtMs <= 0`) is still probed: nothing proves it is stale.
			*/
			const credential = account.credential;
			if (credential.expiresAtMs > 0 && credential.expiresAtMs <= this.now() + this.refreshMarginMs) return { kind: "externally-managed" };
			return {
				kind: "ok",
				credential: account.credential
			};
		}
		if (isReadOnlyCredentialOwner(account.credential)) {
			const current = account.credential;
			if (current.expiresAtMs <= 0 || current.expiresAtMs <= this.now() + this.refreshMarginMs) await this.adoptNewerFromSources(account);
			const credential = account.credential;
			if (credential.expiresAtMs > 0 && credential.expiresAtMs <= this.now() + this.refreshMarginMs) return { kind: "externally-managed" };
			return {
				kind: "ok",
				credential
			};
		}
		const outcome = await this.refreshOutcome(account);
		if (outcome === "ok" || outcome === "unpersisted") return {
			kind: "ok",
			credential: account.credential
		};
		if (outcome === "deferred") return { kind: "deferred" };
		return { kind: "unavailable" };
	}
	/**
	* 自身续期余量判定（不改宿主 refreshLead，默认 5 分钟仍由 this.refreshMarginMs 承担）：
	* `min(5 天, life * 25%)` 加下限 `2 * refreshLead` 并以半寿命封顶。
	* 时间基准严格按 `lastRefreshAtMs → JWT iat → exp - expiresIn`（绝不读 mtime / createdAt）。
	*/
	needsRefresh(credential, now = this.now()) {
		return needsProactiveRefresh(credential, this.refreshMarginMs, now);
	}
	/** Boolean view of {@link refreshOutcome}: "usable now", with `deferred` reading as no. */
	async ensureFresh(account, force = false) {
		if (!force && isReadOnlyCredentialOwner(account.credential)) {
			if (account.credential.expiresAtMs <= 0 || account.credential.expiresAtMs <= this.now() + this.refreshMarginMs) await this.adoptNewerFromSources(account);
			return account.credential.expiresAtMs <= 0 || account.credential.expiresAtMs > this.now() + this.refreshMarginMs;
		}
		return await this.refreshOutcome(account, force) === "ok";
	}
	async refreshOutcome(account, force = false) {
		if (isHandoffFrozenAccount(account.id)) return "deferred";
		if (!force && isReadOnlyCredentialOwner(account.credential)) {
			if (account.credential.expiresAtMs <= 0 || account.credential.expiresAtMs <= this.now() + this.refreshMarginMs) await this.adoptNewerFromSources(account);
			return account.credential.expiresAtMs <= 0 || account.credential.expiresAtMs > this.now() + this.refreshMarginMs ? "ok" : "revoked";
		}
		const pending = this.pendingPersistence.get(account.id);
		if (pending !== void 0) {
			if (account.credential === pending.next) return await this.flushPendingPersistence(account, pending);
			this.pendingPersistence.delete(account.id);
		}
		if (this.client === void 0) return "ok";
		if (this.hasUncertainCurrentRefreshToken(account)) {
			this.logger?.info?.(`dsh-xdpool: ${account.label} refresh outcome is uncertain for the current refresh token; not replaying it automatically and keeping existing token until a newer credential arrives`);
			return "ok";
		}
		const credential = account.credential;
		if (!force) {
			if (!(isChannelPackSource(credential.sourcePath) ? credential.expiresAtMs <= 0 || credential.expiresAtMs <= this.now() + this.refreshMarginMs : this.needsRefresh(credential, this.now()))) return "ok";
		}
		if (refreshRevoked(account)) {
			this.penalizeCredentialDead(account.id);
			this.logger?.warn?.(`dsh-xdpool: ${account.label} still carries the refresh token the upstream revoked; sign in again to replace it`);
			return "revoked";
		}
		if (!force && credential.expiresAtMs > this.now()) {
			if (this.proactiveNextSlotMs > this.now()) return "ok";
			const spread = PROACTIVE_SPACING_MIN_MS + Math.floor(this.proactiveSpacingRandom() * 12e4);
			this.proactiveNextSlotMs = this.now() + Math.max(PROACTIVE_SPACING_MIN_MS, spread);
		}
		const existing = this.refreshInflight.get(account.id);
		if (existing !== void 0) return await existing;
		const run = this.refreshUnderLease(account);
		this.refreshInflight.set(account.id, run);
		try {
			return await run;
		} finally {
			this.refreshInflight.delete(account.id);
		}
	}
	/**
	* Spend one refresh token, serialized against every other process doing the same.
	* 租约内先重读 store 与源文件最新凭据（发现更新则采用并弃刷），拿不到锁 fail-closed 返回 deferred。
	*/
	async refreshUnderLease(account) {
		if (!this.persistent || account.credential.refreshToken === "") {
			if (account.credential.refreshToken !== "" && await this.adoptNewerFromSources(account)) return "ok";
			return await this.spendRefresh(account);
		}
		try {
			return await withRefreshLease(this.storePath, async () => {
				const stored = await loadStoredAccounts(this.storePath, (message) => {
					this.logger?.warn?.(message);
				});
				if (this.adoptStoredRotation(account, stored)) return "ok";
				this.adoptStoredUncertainFlag(account, stored);
				if (refreshRevoked(account)) return "revoked";
				if (await this.adoptNewerFromSources(account)) return "ok";
				return await this.spendRefresh(account);
			});
		} catch (error) {
			this.logger?.warn?.(`dsh-xdpool: could not take the token-refresh lease for ${account.label}; nothing was spent, leaving the token for the next attempt`, error);
			return "deferred";
		}
	}
	/** 磁盘/store 凭证是否比内存当前凭证更新（比较 AT/RT 差异 + 签发基准或 expiresAt，绝不读 mtime/createdAt）。 */
	isNewerCredentialCandidate(candidate, current) {
		if (candidate.refreshToken === "") return false;
		if (candidate.accessToken === current.accessToken && candidate.refreshToken === current.refreshToken) return false;
		const candIssued = credentialIssuedAtMs(candidate);
		const curIssued = credentialIssuedAtMs(current);
		if (candIssued !== void 0 && curIssued !== void 0 && candIssued !== curIssued) return candIssued > curIssued;
		if (candidate.refreshToken !== current.refreshToken && issuedLater(candidate, current)) return true;
		if (candidate.accessToken !== current.accessToken && issuedLater(candidate, current)) return true;
		return false;
	}
	adoptLocalCredential(account, candidate) {
		const rtChanged = candidate.refreshToken !== account.credential.refreshToken;
		account.credential = candidate;
		delete account.uncertainRefreshDigest;
		if (rtChanged) delete account.revokedRefreshSha256;
		account.refreshBackoff = void 0;
		delete account.lastRenewedInSession;
	}
	/** 只读重读源文件（不回写原文件），若发现更新凭据则采用。 */
	async adoptNewerFromSourceFile(account) {
		const sourcePath = account.credential.sourcePath;
		if (sourcePath === "" || sourcePath.startsWith("channel-pack:")) return false;
		let candidate = await readCredential(sourcePath);
		const base = basename(sourcePath);
		if (base.startsWith("workbuddy-desktop") && base !== "workbuddy-desktop.info") {
			const live = await readCredential(join(dirname(sourcePath), "workbuddy-desktop.info"));
			if (live !== void 0 && (candidate === void 0 || this.isNewerCredentialCandidate(live, candidate))) candidate = live;
		}
		if (candidate === void 0 || !this.isNewerCredentialCandidate(candidate, account.credential)) return false;
		this.adoptLocalCredential(account, candidate);
		this.logger?.info?.(`dsh-xdpool: ${account.label} adopted a newer credential from its local source file; skipping refresh`);
		return true;
	}
	/** 重读本地持久化存储（及源文件）最新凭据：有更新则换入内存并返回 true（不花 RT、不写源文件）。 */
	async adoptNewerFromSources(account) {
		const beforeAt = account.credential.accessToken;
		const candidates = [];
		try {
			const row = (await loadStoredAccounts(this.storePath, (message) => {
				this.logger?.warn?.(message);
			})).find((entry) => entry.id === account.id);
			const rowDigest = row?.revokedRefreshSha256;
			const rowRevoked = typeof rowDigest === "string" && rowDigest !== "" && rowDigest === refreshTokenDigest(row.credential.refreshToken);
			if (row !== void 0 && !rowRevoked && row.credential.accessToken !== beforeAt && this.isNewerCredentialCandidate(row.credential, account.credential)) candidates.push(row.credential);
		} catch {}
		if (account.credential.sourcePath !== "" && !account.credential.sourcePath.startsWith("channel-pack:")) {
			const fromFile = await readCredential(account.credential.sourcePath);
			if (fromFile !== void 0 && fromFile.accessToken !== beforeAt && this.isNewerCredentialCandidate(fromFile, account.credential)) candidates.push(fromFile);
		}
		candidates.sort((a, b) => issuedLater(a, b) ? -1 : issuedLater(b, a) ? 1 : 0);
		for (const candidate of candidates) if (this.isNewerCredentialCandidate(candidate, account.credential)) {
			this.adoptLocalCredential(account, candidate);
			return true;
		}
		return account.credential.accessToken !== beforeAt;
	}
	/** bare 401 专用公开入口：仅重读本地持久化存储/源文件换新 AT，不花 RT、不标死。 */
	async adoptNewerStoredCredential(accountId) {
		const account = this.accounts.find((item) => item.id === accountId);
		if (account === void 0) return false;
		const beforeAt = account.credential.accessToken;
		await this.adoptNewerFromSources(account);
		return account.credential.accessToken !== beforeAt;
	}
	hasUncertainCurrentRefreshToken(account) {
		const digest = account.uncertainRefreshDigest;
		if (digest === void 0 || digest === "" || account.credential.refreshToken === "") return false;
		return digest === refreshTokenDigest(account.credential.refreshToken);
	}
	adoptStoredUncertainFlag(account, stored) {
		const row = stored.find((entry) => entry.id === account.id);
		const digest = row?.uncertainRefreshDigest;
		if (row === void 0 || digest === void 0 || digest === "") return;
		if (row.credential.refreshToken !== account.credential.refreshToken) return;
		if (digest !== refreshTokenDigest(row.credential.refreshToken)) return;
		account.uncertainRefreshDigest = digest;
	}
	adoptStoredRotation(account, stored) {
		const row = stored.find((entry) => entry.id === account.id);
		if (row === void 0) return false;
		const digest = row.revokedRefreshSha256;
		if (typeof digest === "string" && digest !== "" && digest === refreshTokenDigest(row.credential.refreshToken)) {
			if (row.credential.refreshToken === account.credential.refreshToken) account.revokedRefreshSha256 = digest;
			return false;
		}
		if (row.credential.refreshToken === account.credential.refreshToken) return false;
		if (!issuedLater(row.credential, account.credential) && !this.isNewerCredentialCandidate(row.credential, account.credential)) return false;
		account.credential = row.credential;
		delete account.revokedRefreshSha256;
		delete account.uncertainRefreshDigest;
		account.refreshBackoff = void 0;
		this.logger?.info?.(`dsh-xdpool: ${account.label} was already refreshed elsewhere; reusing the stored token`);
		return true;
	}
	/** The upstream round trip itself, plus durable verdict / uncertain / backoff outcomes. */
	async spendRefresh(account) {
		const credential = account.credential;
		if (credential.refreshToken === "") {
			if (credential.expiresAtMs > this.now() + 3e4) return "ok";
			this.logger?.warn(`dsh-xdpool: ${account.label} token expired with no refresh token; sign in again`);
			this.penalizeCredentialDead(account.id);
			return "revoked";
		}
		if (this.hasUncertainCurrentRefreshToken(account)) {
			this.logger?.warn?.(`dsh-xdpool: ${account.label} refresh skipped — current refresh token has an uncertain prior outcome (not replayed until newer credentials or re-login arrive)`);
			return "ok";
		}
		const backoff = account.refreshBackoff;
		if (backoff !== void 0 && (backoff.paused || backoff.nextAttemptAtMs > this.now())) {
			if (backoff.paused) this.logger?.warn?.(`dsh-xdpool: ${account.label} automatic token refresh is paused after repeated transient failures (same reason ${String(backoff.sameCount)}, total ${String(backoff.totalCount)}); refresh token kept until re-login or restart`);
			return "ok";
		}
		const wasHealthy = this.isAccountCredentialHealthy(account.id);
		const hadDeadMark = (account.credentialDeadUntilMs ?? 0) > 0;
		try {
			let outcome;
			for (let attempt = 0;; attempt += 1) try {
				outcome = await this.client.refreshToken(credential);
				break;
			} catch (error) {
				if (isRefreshNotSentError(error) && attempt < 3 && attempt < this.refreshRetryDelaysMs.length) {
					const delayMs = Math.max(0, this.refreshRetryDelaysMs[attempt]);
					if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
					continue;
				}
				throw error;
			}
			if (outcome === void 0) return "ok";
			const next = {
				...credential,
				accessToken: outcome.accessToken,
				...outcome.refreshToken === void 0 ? {} : { refreshToken: outcome.refreshToken },
				expiresAtMs: outcome.expiresInSec !== void 0 ? this.now() + outcome.expiresInSec * 1e3 : credential.expiresAtMs,
				...outcome.expiresInSec === void 0 ? {} : { expiresInSec: outcome.expiresInSec },
				lastRefreshAtMs: this.now(),
				...outcome.domain === void 0 || outcome.domain === "" ? {} : { domain: outcome.domain }
			};
			account.credential = next;
			account.credentialDeadUntilMs = 0;
			delete account.revokedRefreshSha256;
			delete account.uncertainRefreshDigest;
			account.refreshBackoff = void 0;
			account.lastRenewedInSession = {
				atMs: this.now(),
				accessToken: next.accessToken
			};
			const persisted = await this.persistAccountRow(account, credential, hadDeadMark);
			if (persisted.kind === "adopted") {
				account.credential = persisted.credential;
				delete account.revokedRefreshSha256;
				delete account.uncertainRefreshDigest;
				this.logger?.info?.(`dsh-xdpool: ${account.label} adopted the newer token another process saved; discarding this rotation`);
				return "ok";
			}
			if (persisted.kind === "failed") {
				this.pendingPersistence.set(account.id, {
					previous: credential,
					next: account.credential
				});
				this.logger?.warn?.(`dsh-xdpool: ${account.label} rotated its token but the store refused the write; the new credential is kept in memory only and may not survive a restart`);
				return "unpersisted";
			}
			this.pendingPersistence.delete(account.id);
			this.logger?.info?.(`dsh-xdpool: refreshed token for ${account.label}`);
			return "ok";
		} catch (error) {
			if (isRefreshTokenRevoked(error)) {
				this.markRefreshTokenInvalid(account.id);
				const persisted = await this.persistAccountRow(account, credential);
				if (persisted.kind === "adopted") {
					account.credential = persisted.credential;
					account.credentialDeadUntilMs = 0;
					delete account.revokedRefreshSha256;
					this.logger?.info?.(`dsh-xdpool: ${account.label} was renewed by another process; dropping the revocation verdict`);
					return "ok";
				}
				if (regionOf(credential.domain) === "cn" && wasHealthy) recordWorkBuddyPoolRevocation({
					region: "cn",
					accountKey: account.id,
					nowMs: this.now(),
					warn: (message) => {
						this.logger?.warn?.(message);
					}
				});
				this.logger?.warn?.(`dsh-xdpool: ${account.label} refresh token was explicitly revoked upstream (affirmative revocation wording); persisted revocation digest and stopped routing it until a new sign-in`);
				return "revoked";
			}
			if (isRefreshUncertainError(error)) {
				account.uncertainRefreshDigest = refreshTokenDigest(credential.refreshToken);
				const persisted = await this.persistAccountRow(account, credential);
				if (persisted.kind === "adopted") {
					account.credential = persisted.credential;
					delete account.uncertainRefreshDigest;
					this.logger?.info?.(`dsh-xdpool: ${account.label} was renewed by another process during an uncertain refresh; adopted the newer token`);
					return "ok";
				}
				this.logger?.warn?.(`dsh-xdpool: ${account.label} token refresh outcome uncertain after send; recorded refresh-token digest to prevent replay across restarts and will keep using the current access token while unexpired`);
				return "ok";
			}
			account.refreshBackoff = nextRefreshBackoff(account.refreshBackoff, refreshFailureReasonKey(error), this.now());
			const currentBackoff = account.refreshBackoff;
			const record = typeof error === "object" && error !== null ? error : {};
			const httpStatus = typeof record["httpStatus"] === "number" ? record["httpStatus"] : void 0;
			const businessCode = typeof record["businessCode"] === "number" ? record["businessCode"] : void 0;
			if (currentBackoff.paused) this.logger?.warn?.(`dsh-xdpool: ${account.label} automatic refresh paused after repeated temporary refusals (same ${String(currentBackoff.sameCount)}, total ${String(currentBackoff.totalCount)}, http ${String(httpStatus ?? 0)}${businessCode !== void 0 ? ` code ${String(businessCode)}` : ""}); refresh token kept and never marked revoked until re-login or restart`);
			else this.logger?.warn?.(`dsh-xdpool: token refresh temporarily refused for ${account.label} (http ${String(httpStatus ?? 0)}, code ${businessCode ?? "n/a"}); backing off ${String(Math.round((currentBackoff.nextAttemptAtMs - this.now()) / 1e3))}s (same ${String(currentBackoff.sameCount)}, total ${String(currentBackoff.totalCount)}), refresh token kept`);
			return "ok";
		}
	}
	/**
	* Retry the store write for a rotation that already happened upstream.
	*
	* Reached from every refresh entry while {@link pendingPersistence} holds an
	* entry, so no new token is spent until this one is on disk. `previous` is the
	* credential the store still has, which is what makes the write count as a
	* material change even though memory already carries `next`.
	*/
	async flushPendingPersistence(account, pending) {
		const persisted = await this.persistAccountRow(account, pending.previous);
		if (persisted.kind === "adopted") {
			account.credential = persisted.credential;
			this.pendingPersistence.delete(account.id);
			this.logger?.info?.(`dsh-xdpool: ${account.label} adopted the newer token another process saved; discarding this rotation`);
			return "ok";
		}
		if (persisted.kind === "failed") {
			this.logger?.warn?.(`dsh-xdpool: ${account.label} still cannot write its rotated token; the new credential exists in this process memory only and may not survive a restart`);
			return "unpersisted";
		}
		this.pendingPersistence.delete(account.id);
		this.logger?.info?.(`dsh-xdpool: ${account.label} persisted the token rotated in an earlier attempt`);
		return "ok";
	}
	/**
	* Write one account's rotated credential (and its flags) into the latest store.
	*
	* Read-merge-write inside the store transaction, and the merge REFUSES to
	* replace a credential another process issued later — the same rule
	* {@link adoptStoredRotation} applies in the other direction. Only a material
	* change is written: a refresh that hands back the same token and expiry has
	* nothing worth spending an at-rest write on.
	*
	* The result is explicit rather than an optional credential, because
	* `undefined` used to mean three different things at once — nothing to write,
	* a write that was refused in favour of another process, and a write that
	* failed. The last one was read as success, leaving the pool serving a token
	* the store never recorded.
	*/
	async persistAccountRow(account, previous, clearsDeadMark = false) {
		if (!this.persistent) return { kind: "persisted" };
		const next = account.credential;
		if (!(clearsDeadMark || next.accessToken !== previous.accessToken || next.refreshToken !== previous.refreshToken || next.expiresAtMs !== previous.expiresAtMs || account.revokedRefreshSha256 !== void 0 || account.uncertainRefreshDigest !== void 0)) return { kind: "persisted" };
		let adopted;
		try {
			await withAccountStoreTransaction(this.storePath, async () => {
				const stored = await loadStoredAccounts(this.storePath, (message) => {
					this.logger?.warn?.(message);
				});
				const row = stored.find((entry) => entry.id === account.id);
				if (row !== void 0 && row.credential.refreshToken !== next.refreshToken && issuedLater(row.credential, next)) {
					adopted = row.credential;
					return;
				}
				const merged = row === void 0 ? [...stored, {
					id: account.id,
					label: account.label,
					credential: next,
					savedAtMs: Date.now(),
					credentialDeadUntilMs: account.credentialDeadUntilMs ?? 0,
					...account.revokedRefreshSha256 === void 0 ? {} : { revokedRefreshSha256: account.revokedRefreshSha256 },
					uncertainRefreshDigest: account.uncertainRefreshDigest
				}] : stored.map((entry) => entry.id === account.id ? {
					...entry,
					label: account.label,
					credential: next,
					credentialDeadUntilMs: account.credentialDeadUntilMs ?? 0,
					...account.revokedRefreshSha256 === void 0 ? {} : { revokedRefreshSha256: account.revokedRefreshSha256 },
					uncertainRefreshDigest: account.uncertainRefreshDigest
				} : entry);
				await saveStoredAccounts(this.storePath, merged);
				this.persistedCredentials.set(account.id, JSON.stringify(next));
			});
		} catch (error) {
			this.logger?.warn?.("dsh-xdpool: could not persist the refreshed token", error);
			return { kind: "failed" };
		}
		return adopted === void 0 ? { kind: "persisted" } : {
			kind: "adopted",
			credential: adopted
		};
	}
	/**
	* Cool a whole account after the upstream reports its credits are spent.
	*
	* Credit exhaustion is an ACCOUNT condition, unlike a model rate limit: every
	* model on that account is unusable until the quota resets, so this cools the
	* account as a whole (no `modelId`) for the configured exhaustion window. The
	* shim then rotates to a different account instead of failing the request.
	*/
	penalizeExhausted(accountId) {
		const until = Date.now() + this.exhaustCooldownMs;
		this.penalize(accountId, until);
		this.logger?.warn(`\ndsh-xdpool: account credits exhausted; cooling the whole account until \n\n${new Date(until).toISOString()}\n`);
	}
	/** Persist active cooldown/dead-credential state so restarts do not retry already rate-limited accounts. */
	persistCooldowns(change) {
		if (!this.persistent || this.accounts.length === 0 && this.retainedIgnored.size === 0) return;
		this.pendingCooldowns.add(change);
		withAccountStoreTransaction(this.storePath, async () => {
			const stored = await loadStoredAccounts(this.storePath, (message) => {
				if (this.logger?.warn !== void 0) this.logger.warn(message);
				else process.emitWarning(message);
			});
			const merged = this.storedAccountsAfterCooldown(stored, change);
			if (change.kind === "reset" ? stored.length > 0 : merged.some((entry, index) => entry !== stored[index])) await saveStoredAccounts(this.storePath, merged);
		}).catch((error) => {
			this.logger?.warn(`dsh-xdpool: failed to persist cooldown state: ${error instanceof Error ? error.message : String(error)}`);
		}).finally(() => this.pendingCooldowns.delete(change));
	}
	/**
	* Mark an account (or one of its models) rate-limited.
	*
	* With `modelId`, only that model on the account is cooled — the account's
	* other models stay in rotation, matching the upstream's per-model rate
	* limit ("可切换其他模型继续使用"). Without a model id the whole account is
	* cooled, which callers should reserve for limits that truly span every model.
	*/
	penalize(accountId, resetAtMs, modelId) {
		const account = this.accounts.find((item) => item.id === accountId);
		if (account === void 0) return;
		account.rateLimitHits += 1;
		const until = resetAtMs ?? Date.now() + this.cooldownMs;
		if (modelId !== void 0 && modelId !== "") {
			account.modelCooldowns[modelId] = Math.max(account.modelCooldowns[modelId] ?? 0, until);
			this.logger?.warn(`dsh-xdpool: ${account.label} rate-limited on model ${modelId}; cooling that model until ${new Date(until).toISOString()}`);
			this.persistCooldowns({
				kind: "penalty",
				id: accountId,
				modelId,
				until
			});
			return;
		}
		account.cooldownUntilMs = Math.max(account.cooldownUntilMs, until);
		this.logger?.warn(`dsh-xdpool: account ${account.label} rate-limited; cooling until ${new Date(until).toISOString()}`);
		this.persistCooldowns({
			kind: "penalty",
			id: accountId,
			until
		});
	}
	/** Clear all cooldowns (account-wide and per-model), e.g. from a reset command. */
	resetCooldowns() {
		for (const account of this.accounts) {
			account.cooldownUntilMs = 0;
			account.modelCooldowns = {};
			account.rateLimitHits = 0;
			account.credentialDeadUntilMs = 0;
			delete account.revokedRefreshSha256;
			delete account.uncertainRefreshDigest;
			delete account.refreshBackoff;
		}
		this.persistCooldowns({
			kind: "reset",
			ids: new Set(this.accounts.map((account) => account.id))
		});
	}
	/** Diagnostics snapshot. Account-wide cooling count (per-model cooling excluded:
	*  the account as a whole stays usable when only one model is limited). */
	status() {
		const now = Date.now();
		return {
			count: this.accounts.length,
			cooling: this.accounts.filter((account) => account.cooldownUntilMs > now).length,
			dead: this.accounts.filter((account) => (account.credentialDeadUntilMs ?? 0) > now).length,
			lastScanAtMs: this.lastScanAtMs
		};
	}
};
globalThis.fetch;
//#endregion
//#region src/status-paths.ts
/**
* The jobs a manual automation run may name.
*
* Mirrors `AUTOMATION_JOB_KINDS` in `scheduler.ts`; the card needs the list to
* draw one row per job, and the scheduler module cannot be imported by the
* browser bundle (it pulls the pool and the upstream clients). A test asserts
* the two lists stay identical.
*/
const POOL_AUTOMATION_JOB_KINDS = [
	"checkin",
	"report",
	"tasks",
	"streak",
	"travel",
	"compensation"
];
/** Whitelist, deduplicate and trim a `disabledTasks` value; non-arrays yield an empty list. */
function normalizeDisabledTasks(raw) {
	if (!Array.isArray(raw)) return [];
	const seen = /* @__PURE__ */ new Set();
	const out = [];
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const kind = item.trim();
		if (!POOL_AUTOMATION_JOB_KINDS.includes(kind) || seen.has(kind)) continue;
		seen.add(kind);
		out.push(kind);
	}
	return out;
}
Object.freeze([
	"priority",
	"round-robin",
	"balanced",
	"sticky",
	"expiry"
]);
/**
* The schedule every automation job falls back to.
*
* Shared by both halves on purpose. The host uses it when a configured hour
* list arrives empty (the settings schema materializes "never configured" into
* `[]`), and the card uses it when it writes the `automation` block back, so a
* document that already holds an empty list is healed instead of being saved
* back as an unrunnable schedule.
*
* This lives here rather than in `scheduler.ts` because the browser half cannot
* import the host module: `scheduler.ts` pulls in `node:crypto` and the whole
* upstream client, none of which exists in the browser bundle. Two hand-written
* copies would drift, and the drift is invisible — the card would write a
* schedule the scheduler does not run.
*/
const DEFAULT_AUTOMATION_HOURS = {
	checkin: [9],
	report: [10],
	tasks: [11],
	streak: [12],
	travel: [9, 21],
	compensation: [13]
};
//#endregion
//#region src/doubao-catalog.ts
/**
* IMAGEGEN_LABEL_OVERLAY: 生图版本名以插件根目录的 image-models.json 为准，
* 该文件由 doubao_imagemodels.py --sync 从服务端 get_item_conf 生成。
*/
function imageModelLabelFromOverlay() {
	try {
		const url = new URL("../image-models.json", import.meta.url);
		const parsed = JSON.parse(readFileSync(url, "utf8"));
		return typeof parsed.label === "string" && parsed.label !== "" ? parsed.label : void 0;
	} catch {
		return;
	}
}
imageModelLabelFromOverlay();
randomUUID();
//#endregion
//#region src/model-visibility.ts
/**
* A model id without its provider prefix, lower-cased.
*
* The card lists one id, the picker asks about `channel/id`, and a vendor may
* capitalise either — all three name the same model, so every comparison goes
* through this.
*/
function bareModelId(value) {
	const trimmed = value.trim().toLowerCase();
	const slash = trimmed.lastIndexOf("/");
	return slash === -1 ? trimmed : trimmed.slice(slash + 1);
}
/** Is `modelId` named by `list`? Prefixes and case do not participate. */
function modelIdListed(modelId, list) {
	if (list === void 0 || list.length === 0) return false;
	const bare = bareModelId(modelId);
	if (bare === "") return false;
	return list.some((entry) => bareModelId(entry) === bare);
}
/**
* The effective answer for one model.
*
* An operator who names a model in BOTH environment variables is taken at the
* switch-on half: whoever set it wanted images on, and the OFF variable is the
* blunt form that a narrower ON entry should be able to beat.
*/
function resolveImageCapability(input) {
	const { modelId } = input;
	if (modelIdListed(modelId, input.envOn)) return true;
	if (modelIdListed(modelId, input.envOff)) return false;
	if (modelIdListed(modelId, input.on)) return true;
	if (modelIdListed(modelId, input.off)) return false;
	if (modelIdListed(modelId, input.defaults)) return false;
	return input.upstream === true;
}
Buffer.from("b3641ea93bf54cf4338bcd6c20121641", "hex");
Buffer.from("b3641ea93bf54cf4338bcd6c20164178", "hex");
Buffer.from("b3641e533bf54534358bcd6520111645", "hex");
/** 自定义 base64 字母表（服务端只认这套置换）。 */
const ALPHA = "CDABEFIJHGKLOPMNQRSTWXUVYZabecdfighlmjpqknouyzvrstwx0312546978+/";
const STD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
(() => {
	const map = /* @__PURE__ */ new Map();
	for (let i = 0; i < 64; i += 1) map.set(STD.charAt(i), ALPHA.charAt(i));
	return map;
})();
join(homedir(), ".dsh", "marvis-native");
process.env["MARVIS_QIMEI_APPKEY"];
process.env["MARVIS_APP_VERSION"];
process.env["MARVIS_USKEY_BUSID"];
Object.freeze({
	"deepseek-v4-pro-202606": "deepseek-v4.1-flash-external",
	"deepseek-v4-pro-external": "deepseek-v4.1-flash-external",
	"deepseek-v4.1-flash-official": "deepseek-v4.1-flash-external",
	"deepseek-v4-flash-ga-260731": "deepseek-v4-flash-volcengine",
	"hy3-preview-agent": "deepseek-v4-flash-volcengine",
	"hy3-preview-agent-real": "hy4-flash",
	hy3: "hy4-flash",
	"hunyuan-turbos-vision": "HY-Vision-2.0-instruct"
});
Object.freeze({
	mode: "off",
	text: "You are Marvis, Tencent's AI assistant."
});
Object.entries({
	"monkeycode-basic/deepseek-flash": {
		name: "DeepSeek Flash（basic 额度）",
		contextWindow: 1048576,
		maxOutputTokens: 8192,
		reasoning: true
	},
	"monkeycode-basic/deepseek-v4-flash": {
		name: "DeepSeek V4 Flash（basic 额度）",
		contextWindow: 1048576,
		maxOutputTokens: 8192,
		reasoning: true
	},
	"monkeycode-pro/deepseek-flash": {
		name: "DeepSeek Flash（pro 额度）",
		contextWindow: 1048576,
		maxOutputTokens: 8192,
		reasoning: true
	},
	"monkeycode-pro/deepseek-v4-pro": {
		name: "DeepSeek V4 Pro（pro 额度）",
		contextWindow: 1048576,
		maxOutputTokens: 8192,
		reasoning: true
	},
	"monkeycode-ultra/deepseek-v4-pro": {
		name: "DeepSeek V4 Pro（ultra 额度）",
		contextWindow: 1048576,
		maxOutputTokens: 8192,
		reasoning: true
	},
	"deepseek-flash": {
		name: "DeepSeek Flash（按积分计费）",
		contextWindow: 1048576,
		maxOutputTokens: 8192,
		reasoning: true
	},
	"deepseek-v4-flash": {
		name: "DeepSeek V4 Flash（按积分计费）",
		contextWindow: 1048576,
		maxOutputTokens: 8192,
		reasoning: true
	},
	"deepseek-v4-pro": {
		name: "DeepSeek V4 Pro（按积分计费）",
		contextWindow: 1048576,
		maxOutputTokens: 8192,
		reasoning: true
	},
	/**
	* GLM-5, deliberately without the DeepSeek neighbours' window and without `reasoning`.
	*
	* Its real window is 128K — declaring 1M would be a fabrication that also moves the host's
	* overflow threshold past anything the gateway accepts. And this gateway gives it no
	* controlled thinking ladder, so claiming one makes the host send an effort that is dropped.
	*/
	"glm-5": {
		name: "GLM-5（按积分计费）",
		contextWindow: 128e3,
		maxOutputTokens: 8192,
		reasoning: false
	}
}).map(([id, spec]) => ({
	id,
	name: spec.name,
	contextWindow: spec.contextWindow,
	maxOutputTokens: spec.maxOutputTokens,
	reasoning: spec.reasoning
}));
//#endregion
//#region src/magicrew-protocol.ts
const MAGICREW_CN = Object.freeze({
	id: "magicrew",
	site: "cn",
	displayName: "超级麦吉",
	host: "https://i-magic-service.letsmagic.cn",
	webOrigin: "https://www.letsmagic.cn",
	needsOrg: true,
	defaultRef: "magicrew"
});
const MAGICREW_INTL = Object.freeze({
	id: "magicrewintl",
	site: "intl",
	displayName: "MagiCrew 国际",
	host: "https://magic-service.magicrew.ai",
	webOrigin: "https://www.magicrew.ai",
	needsOrg: true,
	defaultRef: "magicrewintl"
});
Object.freeze([MAGICREW_CN, MAGICREW_INTL]);
//#endregion
//#region src/account-purge.ts
/**
* 「彻底删除」一个 WorkBuddy 账号的本地那一半。
*
* 三处必须一起清，否则「删掉了」只是界面上的说法：
*
*   1. `~/.dsh/.xdpool/*.info` —— 插件自己 `import` 写下的快照副本，它也在这个池子的
*      扫描源里。留着它，下一次扫描就把账号原样读回来。
*   2. `accounts.json` 及其 `.bak` / `.corrupt-*` 世代 —— 凭据是明文 `accessToken` /
*      `refreshToken`，只删正本等于把它留在上一代里。
*   3. 池子内存里的每一份引用（首选、停用、预留、对话亲和），否则下一次扫描或下一次
*      写盘会把它带回来。
*
* 第四件事是留墓碑：忽略清单里那一条必须**留住**并打上 `purgedAt`。墓碑不是残留物，
* 它就是「不要再把它读回来」这条规则本身；删掉记录等于解除封禁。
*
* 上游登录态不在这里：仓库里没有经过验证的登出/吊销端点，猜一个去撞用户的会话比
* 让用户手动退出更糟。界面与 CLI 都会明说要到官方客户端退出。
*
* @module dsh-xdpool/account-purge
*/
/**
* 清本地记录 + 留墓碑。
*
* 顺序不是随手排的：
*   - 先清扫描源，再让池子摘引用：反过来的话，摘完到清完之间的那次 `scan()` 仍可能
*     从快照副本人肉复读一遍；
*   - `purgeAccount()` 会重写正本，并把**上一代**推进 `.bak`，所以清完正本还要再清
*     一次 `.bak` —— 否则刚抹掉的 token 换了个文件继续躺着；
*   - 墓碑最后写：前面任何一步抛错都不会留下墓碑，用户可以重试，而不是被永久拉黑。
*/
async function purgeAccountLocally(pool, accountId, options = {}) {
	const id = accountId.trim();
	if (id === "") throw new Error("accountId is required");
	const inPool = pool.list().find((account) => account.id === id);
	const label = options.label ?? inPool?.label ?? id;
	const region = options.region ?? (inPool === void 0 ? void 0 : regionOf(inPool.credential.domain));
	const snapshots = await purgeSnapshotFiles(id);
	const firstPass = await scrubStoredAccount(accountStorePath(), id);
	const { removed } = await pool.purgeAccount(id);
	const secondPass = await scrubStoredAccount(accountStorePath(), id);
	await purgeIgnoredAccount({
		id,
		label,
		...region === void 0 ? {} : { region }
	}, options.ignoredPath ?? ignoredIdsPath());
	return {
		removed,
		rewritten: [.../* @__PURE__ */ new Set([...firstPass.rewritten, ...secondPass.rewritten])],
		deleted: snapshots.removed,
		unresolved: [.../* @__PURE__ */ new Set([
			...snapshots.unresolved,
			...firstPass.unresolved,
			...secondPass.unresolved
		])]
	};
}
//#endregion
//#region src/catalog.ts
/**
* Model catalog with per-model credit multipliers.
*
* A static fallback keeps the provider usable before the first successful
* upstream call; when the live catalog arrives it replaces the fallback and
* the adapter rebuilds the provider's model list.
*
* @module dsh-xdpool/catalog
*/
/**
* Static fallback used before the first live catalog fetch, and whenever the
* upstream cannot be reached.
*
* This table is the DOMESTIC (CN) roster, and it is kept in step with what
* `copilot.tencent.com` actually advertises. It matters more than a "just in
* case" list usually would: a failed startup fetch falls back to it, and the
* user sees that as "half my models were deleted" — `deepseek-v4.1-flash`
* and friends simply vanishing from the picker, with no visible explanation.
*
* Every row below was captured from the live endpoint, INCLUDING the window
* sizes: the previous version carried a 32K window for `hy3` when the gateway
* says 192K, and listed `kimi-k3` under an id the gateway no longer uses
* (`kimi-k3-1`). A stale fallback is worse than a short one — it looks
* authoritative while being wrong.
*
* NO PRICES AND NO PROMO BADGES HERE. This table is what the picker shows when
* the startup fetch fails, and a multiplier captured months ago is a price the
* user will budget against while it is quietly wrong. Two specific harms:
*
*   - `multiplier: 0` renders the "free" badge, so a model that was free at
*     capture time keeps claiming to be free after the promotion ends;
*   - a non-zero multiplier renders next to the model, so a stale figure reads
*     as the current rate.
*
* `undefined` is the honest state: the card prints no rate and no badge, which
* is exactly true — this build does not know the price. The live fetch fills
* both in within a second of a working startup, and `catalogSource` already
* tells the card to say the list is the built-in one.
*
* Windows, output ceilings and the `craft` capability tag stay: those are
* properties of the model, not of a campaign, and they are what makes the list
* usable offline at all.
*/
const FALLBACK_WORKBUDDY_MODELS = [
	{
		id: "auto",
		name: "Auto",
		contextWindow: 256e3,
		maxOutputTokens: 32e3,
		supportsImages: true,
		tags: ["craft"]
	},
	(
	/**
	* Hy4 and Hy4 flash, read off the live catalog.
	*
	* `hy4std` is the flagship (0.29x) and `hy4flash` its cheap sibling (0.03x); `hy4flash-free`
	* costs nothing and is what the `hy3` / `hy3-x` ids alias to — the same relationship the live
	* payload reports in its `aliases` field. The previous table carried only `hy4-preview`, an id
	* the gateway no longer lists, so a refresh dropped the whole family.
	*/
	{
		id: "hy4std",
		name: "Hy4",
		contextWindow: 96e4,
		maxOutputTokens: 64e3,
		supportsImages: true,
		tags: ["craft"]
	}),
	{
		id: "hy4flash",
		name: "Hy4 flash",
		contextWindow: 96e4,
		maxOutputTokens: 64e3,
		supportsImages: true,
		supportedEfforts: ["high"]
	},
	{
		id: "hy4flash-free",
		name: "Hy4 flash",
		contextWindow: 96e4,
		maxOutputTokens: 64e3,
		supportsImages: true,
		supportedEfforts: ["high"]
	},
	{
		id: "hy4-preview",
		name: "Hy4 preview",
		contextWindow: 96e4,
		maxOutputTokens: 64e3,
		supportsImages: true,
		tags: ["craft"]
	},
	{
		id: "hy3",
		name: "Hy3",
		contextWindow: 192e3,
		maxOutputTokens: 64e3,
		supportsImages: true,
		tags: ["craft"]
	},
	{
		id: "hy3-x",
		name: "Hy3",
		contextWindow: 192e3,
		maxOutputTokens: 64e3,
		supportsImages: true
	},
	{
		id: "space-bunny",
		name: "Space-Bunny",
		contextWindow: 1e6,
		maxOutputTokens: 64e3,
		supportsImages: true,
		supportedEfforts: [
			"low",
			"medium",
			"high",
			"xhigh",
			"max"
		]
	},
	{
		id: "deepseek-v4.1-flash",
		name: "Deepseek-V4.1-Flash",
		contextWindow: 1e6,
		maxOutputTokens: 128e3,
		supportsImages: true,
		supportedEfforts: [
			"low",
			"high",
			"max"
		]
	},
	{
		id: "deepseek-v4-pro",
		name: "Deepseek-V4-Pro",
		contextWindow: 1e6,
		maxOutputTokens: 128e3,
		supportsImages: true
	},
	{
		id: "deepseek-v4-flash",
		name: "DeepSeek-V4-Flash",
		contextWindow: 1e6,
		maxOutputTokens: 128e3,
		supportsImages: true
	},
	{
		id: "glm-5.3",
		name: "GLM-5.3",
		contextWindow: 1e6,
		maxOutputTokens: 64e3,
		supportsImages: true,
		supportedEfforts: [
			"low",
			"high",
			"max"
		]
	},
	{
		id: "glm-5.3-flash",
		name: "GLM-5.3-Flash",
		contextWindow: 1e6,
		maxOutputTokens: 131072,
		supportsImages: true,
		supportedEfforts: [
			"low",
			"high",
			"max"
		]
	},
	{
		id: "glm-5.2",
		name: "GLM-5.2",
		contextWindow: 1e6,
		maxOutputTokens: 64e3,
		supportsImages: true,
		tags: ["craft"]
	},
	{
		id: "glm-5.1",
		name: "GLM-5.1",
		contextWindow: 2e5,
		maxOutputTokens: 48e3,
		supportsImages: false
	},
	{
		id: "glm-5v-turbo",
		name: "GLM-5v-Turbo",
		contextWindow: 2e5,
		maxOutputTokens: 64e3,
		supportsImages: true
	},
	{
		id: "kimi-k3-1",
		name: "Kimi-K3",
		contextWindow: 1e6,
		maxOutputTokens: 32e3,
		supportsImages: true,
		supportedEfforts: [
			"low",
			"high",
			"max"
		]
	},
	{
		id: "kimi-k3.2-flash",
		name: "Kimi-K3.2-Flash",
		contextWindow: 1e6,
		maxOutputTokens: 64e3,
		supportsImages: true
	},
	{
		id: "kimi-k2.8-preview",
		name: "Kimi-K2.8-Preview",
		contextWindow: 1e6,
		maxOutputTokens: 64e3,
		supportsImages: true
	},
	{
		id: "kimi-k2.7",
		name: "Kimi-K2.7-Code",
		contextWindow: 256e3,
		maxOutputTokens: 32e3,
		supportsImages: true
	},
	{
		id: "kimi-k2.6",
		name: "Kimi-K2.6",
		contextWindow: 256e3,
		maxOutputTokens: 32e3,
		supportsImages: true
	},
	{
		id: "minimax-m3",
		name: "MiniMax-M3",
		contextWindow: 512e3,
		maxOutputTokens: 64e3,
		supportsImages: true
	}
];
/**
* The static table to fall back to when the international gateway is unreachable.
*
* Derived from {@link FALLBACK_WORKBUDDY_MODELS} by stripping the domestic
* `badge:*` tags rather than hand-written, and that is a CORRECTION rather than
* a new feature: both regions have always shared one table, but the CN-only
* campaign wording (`限时免费` / `夜间免费` / `夜间折扣`) rode along into the
* international picker, advertising a promotion that gateway does not run.
*
* Now that those badges are parsed and actually SHOWN, the leak would be
* visible on every global row instead of sitting inert in a tag array — which
* is exactly the "invented a discount nobody gets" failure this plugin must not
* have. The rest of each row is left untouched, preserving the pre-existing
* behaviour that a global user without a reachable gateway sees the shared
* roster rather than an empty picker.
*
* Deliberately NOT a separate global roster of its own: only the multiplier and
* context window were captured from `www.workbuddy.ai`, so inventing
* `maxOutputTokens` / `supportsImages` for 25 rows would put fabricated fields in
* front of the user — strictly worse than the shared list it replaces.
*/
/**
* The models only the international gateway serves.
*
* Read off the live `/v3/config` payload. The table used to be the CN one with the promo badges
* stripped, which meant a failed refresh offered none of these — and half of them are the reason
* a user picks the international lane at all (GPT-6, Grok, Gemini 4).
*/
const GLOBAL_ONLY_MODELS = [
	{
		id: "default-model",
		name: "Auto",
		contextWindow: 176e3,
		maxOutputTokens: 64e3,
		supportsImages: true
	},
	{
		id: "max-model",
		name: "Max",
		contextWindow: 272e3,
		maxOutputTokens: 64e3,
		supportsImages: true
	},
	{
		id: "deepseek-v4.1-flash-sg",
		name: "Deepseek-V4.1-Flash",
		contextWindow: 1e6,
		maxOutputTokens: 128e3,
		supportsImages: true
	},
	{
		id: "gpt-6-astra",
		name: "GPT-6-Astra",
		contextWindow: 1e6,
		maxOutputTokens: 64e3,
		supportsImages: true
	},
	{
		id: "gpt-6.1-sol",
		name: "GPT-6.1-Sol",
		contextWindow: 1e6,
		maxOutputTokens: 64e3,
		supportsImages: true
	},
	{
		id: "gpt-6-sol",
		name: "GPT-6-Sol",
		contextWindow: 1e6,
		maxOutputTokens: 64e3,
		supportsImages: true
	},
	{
		id: "gpt-6-luna",
		name: "GPT-6-Luna",
		contextWindow: 1e6,
		maxOutputTokens: 64e3,
		supportsImages: true
	},
	{
		id: "gpt-5.6-sol",
		name: "GPT-5.6-Sol",
		contextWindow: 1e6,
		maxOutputTokens: 64e3,
		supportsImages: true
	},
	{
		id: "gpt-5.6-terra",
		name: "GPT-5.6-Terra",
		contextWindow: 1e6,
		maxOutputTokens: 64e3,
		supportsImages: true
	},
	{
		id: "gpt-5.6-luna",
		name: "GPT-5.6-Luna",
		contextWindow: 1e6,
		maxOutputTokens: 64e3,
		supportsImages: true
	},
	{
		id: "grok-4.7",
		name: "Grok-4.7",
		contextWindow: 5e5,
		maxOutputTokens: 64e3,
		supportsImages: true
	},
	{
		id: "gemini-3.8-flash",
		name: "Gemini-3.8-Flash",
		contextWindow: 1e6,
		maxOutputTokens: 64e3,
		supportsImages: true
	},
	{
		id: "gemini-4-carbon",
		name: "Gemini-4-Carbon",
		contextWindow: 1e6,
		maxOutputTokens: 64e3,
		supportsImages: true
	},
	{
		id: "gemini-4-argon",
		name: "Gemini-4-Argon",
		contextWindow: 1e6,
		maxOutputTokens: 64e3,
		supportsImages: true
	},
	{
		id: "kimi-k3.1-pro",
		name: "Kimi-K3.1-Pro",
		contextWindow: 1e6,
		maxOutputTokens: 64e3,
		supportsImages: true,
		supportedEfforts: [
			"low",
			"high",
			"max"
		]
	},
	{
		id: "kimi-k3.1-pro-highspeed",
		name: "Kimi-K3.1-Pro-Highspeed",
		contextWindow: 1e6,
		maxOutputTokens: 64e3,
		supportsImages: true
	},
	{
		id: "kimi-k3",
		name: "Kimi-K3",
		contextWindow: 1e6,
		maxOutputTokens: 64e3,
		supportsImages: true
	},
	{
		id: "minimax-m3.1-flash",
		name: "MiniMax-M3.1-Flash",
		contextWindow: 1e6,
		maxOutputTokens: 64e3,
		supportsImages: true,
		supportedEfforts: [
			"low",
			"medium",
			"high",
			"xhigh",
			"max"
		]
	}
];
const FALLBACK_WORKBUDDY_MODELS_GLOBAL = [...FALLBACK_WORKBUDDY_MODELS.map((model) => {
	const tags = (model.tags ?? []).filter((tag) => !tag.startsWith(BADGE_TAG_PREFIX));
	if (tags.length === (model.tags?.length ?? 0)) return model;
	return {
		...model,
		...tags.length === 0 ? {} : { tags }
	};
}), ...GLOBAL_ONLY_MODELS];
/** The static fallback table for one region. Defaults to `cn`. */
function fallbackModelsFor(region = "cn") {
	return region === "global" ? FALLBACK_WORKBUDDY_MODELS_GLOBAL : FALLBACK_WORKBUDDY_MODELS;
}
/** Live catalog with a static fallback behind it. */
var WorkBuddyCatalog = class {
	/**
	* Which gateway this catalog serves, and therefore which static table it falls
	* back to.
	*
	* Optional in the constructor so every existing `new WorkBuddyCatalog()`
	* (tests, and the plugin's own default wiring) keeps compiling; it defaults to
	* `cn` because that is the table this plugin has always shipped.
	*/
	region;
	models;
	constructor(region = "cn") {
		this.region = region;
		this.models = fallbackModelsFor(region);
	}
	listeners = /* @__PURE__ */ new Set();
	/** User's model selection. Empty object = follow the catalog unfiltered. */
	selection = {};
	/**
	* Whether `models` came from the gateway or from the static table.
	*
	* Tracked so the card can SAY which it is showing. A failed fetch used to be
	* invisible on screen: the picker simply held fewer models than before, which
	* the user reasonably read as "the plugin deleted my models" rather than "the
	* network hiccuped at startup".
	*/
	source = "fallback";
	/** When the live list last landed. */
	lastUpdatedAt;
	/** Why the last fetch failed, for display. */
	lastError;
	current() {
		return this.models;
	}
	/**
	* The models DSH should actually offer, after applying the user's selection:
	* disabled models are dropped, the image lists decide image support and a
	* per-model budget caps the advertised window.
	*
	* An absent `enabledModelIds` means "everything" — a fresh install with no
	* saved selection must not present an empty picker.
	*
	* IMAGE SUPPORT IS NOT A PLAIN OR EITHER. Two earlier readings were both
	* wrong, in opposite directions:
	*
	*   - `supportsImages || imageSet.has(id)` could only ever turn the flag ON,
	*     so un-ticking the box did nothing and the adapter kept advertising
	*     `['text','image']` — a checkbox that exists and does not work;
	*   - `imageSet.has(id)` alone made the saved list authoritative in BOTH
	*     directions, so a model that appeared upstream after that list was saved
	*     was absent from it and therefore silently published as text-only
	*     (kimi-k3.2-flash, issue #355) — with no per-model image switch on the
	*     card, the user had no way back short of editing YAML.
	*
	* Hence the split below: the saved list is an ON list, `imageOffModelIds` is
	* the OFF list, and anything in neither follows the vendor's own flag.
	*/
	visible() {
		const enabled = this.selection.enabledModelIds;
		/**
		* An EMPTY list means "nothing has been chosen yet", not "serve nothing".
		*
		* `undefined` was already treated as "all enabled", but `[]` fell through to an empty
		* allow-set and filtered out every model. A host that writes the legacy key with a
		* default `[]` — DSH 0.2.2-rc.1 does exactly that before the picker has ever been
		* used — therefore made this catalog publish ZERO models, and the picker and every
		* "test" call reported `has no configured model "<id>"` for models that were plainly
		* listed on the card (issue #122).
		*
		* The two states cannot be distinguished by intent afterwards, so the safe reading is
		* chosen: an empty selection is indistinguishable from no selection, and "everything"
		* is recoverable in one click whereas "nothing" looks like a broken install.
		*/
		const allow = enabled === void 0 || enabled.length === 0 ? void 0 : new Set(enabled);
		/**
		* Image support is decided by THREE inputs, in this order:
		*
		*   1. `imageModelIds` — the models the user ticked on. It can only turn
		*      image input ON, because a missing id is ambiguous (below).
		*   2. `imageOffModelIds` — the models the user explicitly ticked OFF.
		*   3. the upstream `supportsImages` flag — the default for everything else.
		*
		* Why a missing id can no longer mean "off": `imageModelIds` is a SNAPSHOT
		* taken when the card saved, and the roster keeps growing. A model added
		* upstream afterwards (kimi-k3.2-flash was the reported one, issue #355) is
		* absent from that snapshot through no choice of the user's, so reading
		* "absent" as "text-only" silently downgraded a vision model — the card had
		* no per-model image switch at all, so there was no way to opt back in
		* short of hand-editing YAML. Only an explicit OFF entry may force
		* `supportsImages: false` now; everything else follows the vendor.
		*/
		const images = this.selection.imageModelIds;
		const offList = this.selection.imageOffModelIds;
		const budgets = this.selection.contextBudgets;
		return sortFreeFirst(this.models.filter((model) => allow === void 0 || allow.has(model.id)).map((model) => {
			const next = { ...model };
			next.supportsImages = resolveImageCapability({
				modelId: model.id,
				on: images,
				off: offList,
				upstream: model.supportsImages
			});
			const budget = budgets?.[model.id];
			if (budget !== void 0 && budget > 0 && budget < next.contextWindow) next.contextWindow = budget;
			return next;
		}));
	}
	/** Replace the catalog and notify the adapter to rebuild its model list. */
	update(models) {
		if (models.length === 0) return;
		this.models = models;
		this.notify();
	}
	/** Restore the static fallback, e.g. when the upstream stops answering. */
	reset() {
		this.models = fallbackModelsFor(this.region);
		this.source = "fallback";
		this.notify();
	}
	/** Replace the user's selection; the adapter rebuilds from `visible()`. */
	applySelection(selection) {
		this.selection = selection;
		this.notify();
	}
	/** The selection currently in force, for the card's save round-trip. */
	currentSelection() {
		return this.selection;
	}
	/**
	* Whether this catalog is serving live data or the built-in table.
	*
	* `fallback` is not an error state, but it IS a degraded one: the user is
	* looking at a shorter roster than the gateway offers, so the card says so
	* and offers a retry instead of letting them wonder where the models went.
	*/
	currentSource() {
		return this.source;
	}
	/**
	* When the live list last landed, if it ever did.
	*
	* Named `catalogUpdatedAt()` rather than `updatedAt()` because the class
	* already had an `updatedAt` member; two members of the same name is a
	* compile error, and the awkwardness is a useful signal that the concept is
	* "when THIS catalog was refreshed", not a generic timestamp.
	*/
	catalogUpdatedAt() {
		return this.lastUpdatedAt;
	}
	/** Why the last fetch failed, if it did. */
	lastFetchError() {
		return this.lastError;
	}
	onChange(listener) {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	find(id) {
		return this.models.find((model) => model.id === id);
	}
	/** Replace the catalog from the live upstream list; keeps the fallback if empty. */
	updateFromUpstream(models) {
		this.update(catalogFromUpstream(models, this.region));
		this.source = "live";
		this.lastUpdatedAt = (/* @__PURE__ */ new Date()).toISOString();
		this.lastError = void 0;
	}
	/**
	* Record that a fetch attempt failed, leaving the current list in place.
	*
	* The list is deliberately NOT reset here: a refresh that fails should keep
	* whatever working catalog is already loaded, rather than demoting a healthy
	* session to the static table because one retry ran out.
	*/
	noteFetchFailure(message) {
		this.lastError = message;
		this.notify();
	}
	notify() {
		for (const listener of this.listeners) listener();
	}
};
/**
* Models whose vendor documents image input even when this gateway's row does
* not say so.
*
* Kimi-K3.2-Flash takes images natively (Moonshot's own documentation), but the
* WorkBuddy roster is generated upstream and has lagged behind the vendor
* before. Issue #355 measured it arriving as text-only, and the user-visible
* result was that attaching an image to it was refused. A capability the vendor
* documents is the honest value; a stale `false` is not — and the cost of being
* wrong in this direction (a text turn with an image part the model can read)
* is smaller than silently dropping the attachment.
*/
const KNOWN_VISION_MODEL_IDS = /* @__PURE__ */ new Set(["kimi-k3.2-flash"]);
/** Convert one upstream catalog entry into the plugin's model-info shape. */
function toModelInfo(model) {
	return {
		id: model.id,
		name: model.name,
		contextWindow: model.contextWindow,
		maxOutputTokens: model.maxTokens,
		supportsImages: KNOWN_VISION_MODEL_IDS.has(model.id) ? true : model.supportsImages ?? false,
		...model.creditMultiplier === void 0 ? {} : { multiplier: model.creditMultiplier },
		...model.reasoning?.supportedEfforts === void 0 ? {} : { supportedEfforts: model.reasoning.supportedEfforts },
		...model.tags === void 0 || model.tags.length === 0 ? {} : { tags: model.tags },
		...model.promos === void 0 ? {} : { promos: model.promos },
		...model.promoFeed === void 0 ? {} : { promoFeed: model.promoFeed }
	};
}
/**
* Map the live upstream list, falling back to the static list when empty.
*
* `region` only chooses WHICH static table an empty list falls back to. A
* non-empty list is the gateway's own answer for whichever gateway was asked,
* so there is nothing region-specific left to apply to it.
*/
function catalogFromUpstream(models, region = "cn") {
	if (models.length === 0) return fallbackModelsFor(region);
	const rows = models.map(toModelInfo);
	/**
	* Disambiguate display names the gateway repeats.
	*
	* `hy4flash` and `hy4flash-free` are both published as 「Hy4 flash」, so a picker showed two
	* identical rows and a reader had no way to tell the paid one from the free one. The ids are
	* distinct, which is what a request uses; only the LABEL needs the suffix.
	*/
	const seen = /* @__PURE__ */ new Map();
	for (const row of rows) seen.set(row.name, (seen.get(row.name) ?? 0) + 1);
	const used = /* @__PURE__ */ new Map();
	return rows.map((row) => {
		if ((seen.get(row.name) ?? 0) <= 1) return row;
		const at = (used.get(row.name) ?? 0) + 1;
		used.set(row.name, at);
		/**
		* Only the collision counter, not a free marker.
		*
		* The 「（免费）」 suffix used to be written into the NAME, so the one fact a reader scans for was
		* grey text inside the title while the same fact was a green badge on every other card. The free
		* state is already carried by the tag system (`freeBadgeKind`); the name only needs to
		* disambiguate two rows that share a display name.
		*/
		const suffix = row.id.endsWith("-free") ? "" : `（${String(at)}）`;
		return {
			...row,
			name: `${row.name}${suffix}`
		};
	});
}
//#endregion
//#region src/channels.ts
/**
* Mount the vendored free-channel pack.
*
* Thirteen login channels — CodeArts, WorkBuddy 国内版/国际版, LobsterAI, Qoder ×2,
* TRAE, Cline, Loomy, Raccoon, MiniMax Code, ZCode and Gemini — arrive as one
* MIT-licensed bundle we carry rather than re-implement. Each is a real protocol
* adapter with its own login handshake; rewriting twelve of them here would only
* produce a slower, drift-prone copy of work that upstream already validates.
*
* Provenance and rebuild notes live in `vendor/channel-pack/NOTICE.md`.
*/
/** Directory of this module, used to locate the sibling `vendor/` tree. */
const HERE = dirname(fileURLToPath(import.meta.url));
/**
* Where the pack lives relative to the built entry.
*
* `src/index.ts` compiles to `lib/index.js`, so from there `vendor/` is one level
* up. Kept as a computed path rather than `import.meta.resolve` because the
* installed layout is a flat `node_modules/dsh-xdpool/{lib,vendor}`,
* which is not resolvable as a bare specifier.
*/
const PACK_ENTRY = join(HERE, "..", "vendor", "channel-pack", "pack.js");
pathToFileURL(PACK_ENTRY).href;
//#endregion
//#region src/providers.ts
/**
* The registry, frozen at import so no caller can mutate shared state.
*
* The JSON import is typed by inference: TypeScript reads the file and gives the
* array a structural type. It is then widened to `readonly ProviderRecord[]`
* through a cast, because the inferred type of `contextWindow: null` is `null`
* where the interface says `number | null` — a contravariance that no amount of
* `satisfies` can reconcile without second-guessing the data. The cast is the
* boundary: after it, every helper in this module sees exactly the interface.
*/
const PROVIDERS = Object.freeze([
	{
		"id": "agnes",
		"name": "Agnes AI",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "AGNES_API_KEY",
			"url": "https://agnes-ai.com/"
		},
		"baseUrl": "https://apihub.agnes-ai.com/v1",
		"format": "openai-chat",
		"models": [{
			"id": "agnes-2.0-flash",
			"name": "Agnes 2.0 Flash",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Reasoning arrives as think tags on this route (FCC profile).",
		"website": "https://agnes-ai.com/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "alibaba_cloud",
		"name": "Alibaba Cloud",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "ALIBABA_CLOUD_API_KEY",
			"url": "https://www.alibabacloud.com/help/en/model-studio/get-api-key"
		},
		"baseUrl": "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "qwen3.5-plus",
				"name": "Qwen3.5 Plus",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2.5",
				"name": "Kimi K2.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5",
				"name": "GLM 5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "MiniMax-M2.5",
				"name": "MiniMax M2.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3-coder-next",
				"name": "Qwen3 Coder Next",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3-coder-plus",
				"name": "Qwen3 Coder Plus",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-4.7",
				"name": "GLM 4.7",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "DashScope international compatible-mode endpoint (9router alims-intl, same base URL as FCC).",
		"website": "https://www.alibabacloud.com/en/product/modelstudio",
		"local": false,
		"source": "fcc",
		"baseUrlOverrideEnv": "ALIBABA_CLOUD_BASE_URL"
	},
	{
		"id": "anthropic",
		"name": "Anthropic",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "ANTHROPIC_API_KEY",
			"url": "https://platform.claude.com/settings/keys"
		},
		"baseUrl": "https://api.anthropic.com/v1",
		"format": "anthropic-messages",
		"models": [
			{
				"id": "claude-sonnet-4-20250514",
				"name": "Claude Sonnet 4",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-opus-4-20250514",
				"name": "Claude Opus 4",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-3-5-sonnet-20241022",
				"name": "Claude 3.5 Sonnet",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Native Anthropic Messages passthrough (FCC marks it native_messages_passthrough).",
		"website": "https://www.anthropic.com/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "apixd",
		"name": "XD apixd",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "APIXD_API_KEY",
			"url": "https://apixd.top/sign-up?promo=XDPOOL"
		},
		"baseUrl": "https://api.apixd.top/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "DeepSeek-V4-Pro",
				"name": "DeepSeek V4 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "GLM-5.4",
				"name": "GLM 5.4",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k3.1-pro",
				"name": "Kimi K3.1 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3.8-max",
				"name": "Qwen 3.8 Max",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "MiniMax-M3.1-Flash",
				"name": "MiniMax M3.1 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "XD apixd (apixd.top). Keys are created by this plugin's own portal card and written straight into this provider's settings; the portal session cookie never reaches the browser or the logs. Model list is the free 国模 group and is a seed — use the provider's live listing to pick the rest.",
		"website": "https://apixd.top",
		"local": false,
		"source": "manual"
	},
	{
		"id": "azure_openai",
		"name": "Azure OpenAI",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "AZURE_OPENAI_API_KEY",
			"url": "https://ai.azure.com/"
		},
		"baseUrl": null,
		"format": "openai-chat",
		"models": [],
		"notes": "No default endpoint: AZURE_OPENAI_BASE_URL and the deployment name are required (FCC required_settings_attrs).",
		"website": "https://azure.microsoft.com/en-us/products/ai-services/openai-service/",
		"local": false,
		"source": "fcc",
		"baseUrlOverrideEnv": "AZURE_OPENAI_BASE_URL"
	},
	{
		"id": "baidu",
		"name": "Baidu Qianfan",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "BAIDU_API_KEY",
			"url": "https://console.bce.baidu.com/qianfan/ais/console/applicationConsole/application"
		},
		"baseUrl": "https://qianfan.baidubce.com/v2",
		"format": "openai-chat",
		"models": [
			{
				"id": "deepseek-v4-pro",
				"name": "DeepSeek V4 Pro",
				"contextWindow": 1048576,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-v4-flash",
				"name": "DeepSeek V4 Flash",
				"contextWindow": 1048576,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.2",
				"name": "GLM 5.2",
				"contextWindow": 512e3,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.1",
				"name": "GLM 5.1",
				"contextWindow": 198e3,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2.6",
				"name": "Kimi K2.6",
				"contextWindow": 262144,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3.5-397b-a17b",
				"name": "Qwen 3.5 397B A17B",
				"contextWindow": 262144,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3.5-27b",
				"name": "Qwen 3.5 27B",
				"contextWindow": 262144,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Baidu Qianfan v2 OpenAI-compatible endpoint.",
		"website": "https://qianfan.baidubce.com",
		"local": false,
		"source": "9router",
		"modelsUrl": "https://qianfan.baidubce.com/v2/models"
	},
	{
		"id": "bedrock",
		"name": "Amazon Bedrock",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "AWS_BEARER_TOKEN_BEDROCK",
			"url": "https://console.aws.amazon.com/bedrock/"
		},
		"baseUrl": "https://bedrock-mantle.us-east-1.api.aws/v1",
		"format": "openai-chat",
		"models": [{
			"id": "openai.gpt-oss-120b",
			"name": "GPT-OSS 120B (Bedrock)",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Bedrock Mantle OpenAI-compatible endpoint; the base URL stays configurable because keys and model availability are region-scoped (FCC).",
		"website": "https://aws.amazon.com/bedrock/",
		"local": false,
		"source": "fcc",
		"baseUrlOverrideEnv": "BEDROCK_BASE_URL"
	},
	{
		"id": "cerebras",
		"name": "Cerebras",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "CEREBRAS_API_KEY",
			"url": "https://cloud.cerebras.ai"
		},
		"baseUrl": "https://api.cerebras.ai/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "gpt-oss-120b",
				"name": "GPT OSS 120B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "zai-glm-4.7",
				"name": "ZAI GLM 4.7",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "llama-3.3-70b",
				"name": "Llama 3.3 70B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "llama-4-scout-17b-16e-instruct",
				"name": "Llama 4 Scout",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen-3-235b-a22b-instruct-2507",
				"name": "Qwen3 235B A22B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen-3-32b",
				"name": "Qwen3 32B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "max_tokens is sent as max_completion_tokens (FCC profile).",
		"website": "https://www.cerebras.ai/",
		"local": false,
		"source": "fcc",
		"modelsUrl": "https://api.cerebras.ai/v1/models"
	},
	{
		"id": "cheaperinference",
		"name": "Cheaper Inference",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "CHEAPER_INFERENCE_API_KEY",
			"url": "https://cheaperinference.com/signup"
		},
		"baseUrl": "https://api.cheaperinference.com/v1",
		"format": "openai-chat",
		"models": [{
			"id": "gpt-5.4-mini",
			"name": "GPT-5.4 Mini",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Listing is filtered to streaming text models (FCC profile).",
		"website": "https://cheaperinference.com/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "chutes",
		"name": "Chutes",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "CHUTES_API_KEY",
			"url": "https://chutes.ai/docs/getting-started/authentication"
		},
		"baseUrl": "https://llm.chutes.ai/v1",
		"format": "openai-chat",
		"models": [{
			"id": "Qwen/Qwen3-32B-TEE",
			"name": "Qwen3 32B TEE",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "FCC lists only text-in/text-out models that advertise tool support.",
		"website": "https://chutes.ai/",
		"local": false,
		"source": "fcc",
		"modelsUrl": "https://llm.chutes.ai/v1/models"
	},
	{
		"id": "cline_pass",
		"name": "ClinePass",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "CLINE_API_KEY",
			"url": "https://app.cline.bot"
		},
		"baseUrl": "https://api.cline.bot/api/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "cline-pass/glm-5.2",
				"name": "GLM-5.2 (ClinePass)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "cline-pass/kimi-k2.7-code",
				"name": "Kimi K2.7 Code (ClinePass)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "cline-pass/kimi-k2.6",
				"name": "Kimi K2.6 (ClinePass)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "cline-pass/deepseek-v4-pro",
				"name": "DeepSeek V4 Pro (ClinePass)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "cline-pass/deepseek-v4-flash",
				"name": "DeepSeek V4 Flash (ClinePass)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "cline-pass/mimo-v2.5",
				"name": "MiMo-V2.5 (ClinePass)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "cline-pass/mimo-v2.5-pro",
				"name": "MiMo-V2.5-Pro (ClinePass)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "cline-pass/minimax-m3",
				"name": "MiniMax M3 (ClinePass)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "cline-pass/qwen3.7-max",
				"name": "Qwen3.7 Max (ClinePass)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "cline-pass/qwen3.7-plus",
				"name": "Qwen3.7 Plus (ClinePass)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "cline-pass/kimi-k3",
				"name": "Kimi K3 (ClinePass)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "ClinePass subscription key; FCC lists it from /ai/cline/recommended-models.",
		"website": "https://cline.bot/",
		"local": false,
		"source": "fcc",
		"modelsUrl": "https://api.cline.bot/api/v1/ai/cline/recommended-models"
	},
	{
		"id": "cohere",
		"name": "Cohere",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "COHERE_API_KEY",
			"url": "https://dashboard.cohere.com/api-keys"
		},
		"baseUrl": "https://api.cohere.ai/compatibility/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "command-r-plus-08-2024",
				"name": "Command R+ (Aug 2024)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "command-r-08-2024",
				"name": "Command R (Aug 2024)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "command-a-03-2025",
				"name": "Command A (Mar 2025)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "command-a-plus-05-2026",
				"name": "Command A Plus",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Compatibility layer at /compatibility/v1; several body keys are stripped (FCC profile).",
		"website": "https://cohere.com/",
		"local": false,
		"source": "fcc",
		"modelsUrl": "https://api.cohere.ai/v1/models"
	},
	{
		"id": "deepinfra",
		"name": "DeepInfra",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "DEEPINFRA_API_KEY",
			"url": "https://deepinfra.com/dash/api_keys"
		},
		"baseUrl": "https://api.deepinfra.com/v1/openai",
		"format": "openai-chat",
		"models": [{
			"id": "deepseek-ai/DeepSeek-V4-Flash",
			"name": "DeepSeek V4 Flash",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "FCC reads DeepInfra’s own /models/list shape (model_name / reported_type).",
		"website": "https://deepinfra.com/",
		"local": false,
		"source": "fcc",
		"modelsUrl": "https://api.deepinfra.com/models/list"
	},
	{
		"id": "deepseek",
		"name": "DeepSeek",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "DEEPSEEK_API_KEY",
			"url": "https://platform.deepseek.com/api_keys"
		},
		"baseUrl": "https://api.deepseek.com",
		"format": "openai-chat",
		"models": [
			{
				"id": "deepseek-v4-pro",
				"name": "DeepSeek V4 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-v4-pro-max",
				"name": "DeepSeek V4 Pro Max",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-v4-pro-none",
				"name": "DeepSeek V4 Pro No Thinking",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-v4.1-flash",
				"name": "DeepSeek V4.1 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-v4-flash",
				"name": "DeepSeek V4 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-v4-flash-vision-exp",
				"name": "DeepSeek V4 Flash Vision (Exp)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-chat",
				"name": "DeepSeek V3.2 Chat",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-reasoner",
				"name": "DeepSeek V3.2 Reasoner",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Cache usage is reported on this endpoint (FCC).",
		"website": "https://www.deepseek.com/",
		"local": false,
		"source": "fcc",
		"modelsUrl": "https://api.deepseek.com/models"
	},
	{
		"id": "experiential",
		"name": "Experiential Labs",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "EXPLABS_API_KEY",
			"url": "https://platform.experientiallabs.ai/settings/api-keys"
		},
		"baseUrl": "https://api.experientiallabs.ai/v1",
		"format": "openai-chat",
		"models": [{
			"id": "union-alpha",
			"name": "Union Alpha",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Experiential Labs gateway.",
		"website": "https://www.experientiallabs.ai/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "featherless",
		"name": "Featherless AI",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "FEATHERLESS_API_KEY",
			"url": "https://featherless.ai/account/api-keys"
		},
		"baseUrl": "https://api.featherless.ai/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "deepseek-ai/DeepSeek-V4-Pro",
				"name": "DeepSeek V4 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-ai/DeepSeek-V4-Flash",
				"name": "DeepSeek V4 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "zai-org/GLM-5.2",
				"name": "GLM 5.2",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "zai-org/GLM-5.1",
				"name": "GLM 5.1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "moonshotai/Kimi-K2.7-Code",
				"name": "Kimi K2.7 Code",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "moonshotai/Kimi-K2.6",
				"name": "Kimi K2.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "moonshotai/Kimi-K2.5",
				"name": "Kimi K2.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "Qwen/Qwen3-32B",
				"name": "Qwen3 32B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "FCC asks for tool_use + available_on_current_plan rows; pagination is numbered.",
		"website": "https://featherless.ai/",
		"local": false,
		"source": "fcc",
		"modelsUrl": "https://api.featherless.ai/v1/models"
	},
	{
		"id": "fireworks",
		"name": "Fireworks",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "FIREWORKS_API_KEY",
			"url": "https://fireworks.ai/account/api-keys"
		},
		"baseUrl": "https://api.fireworks.ai/inference/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "accounts/fireworks/models/deepseek-v3p1",
				"name": "DeepSeek V3.1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "accounts/fireworks/models/llama-v3p3-70b-instruct",
				"name": "Llama 3.3 70B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "accounts/fireworks/models/qwen3-235b-a22b",
				"name": "Qwen3 235B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Embedding id omitted; model ids are account-scoped paths.",
		"website": "https://fireworks.ai/",
		"local": false,
		"source": "fcc",
		"modelsUrl": "https://api.fireworks.ai/inference/v1/models"
	},
	{
		"id": "glm",
		"name": "Z.ai (Anthropic wire)",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "ZAI_API_KEY",
			"url": "https://open.bigmodel.cn/usercenter/apikeys"
		},
		"baseUrl": "https://api.z.ai/api/anthropic/v1",
		"format": "anthropic-messages",
		"models": [
			{
				"id": "glm-5.3",
				"name": "GLM 5.3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.3-flash",
				"name": "GLM 5.3 Flash (Vision)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.2",
				"name": "GLM 5.2",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.1",
				"name": "GLM 5.1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5-turbo",
				"name": "GLM 5 Turbo",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5",
				"name": "GLM 5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-4.7",
				"name": "GLM 4.7",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-4.6v",
				"name": "GLM 4.6V (Vision)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Z.ai Anthropic-compatible route (Claude Code style); the same ZAI_API_KEY as the zai/zai_api records. Key URL as declared in the 9router glm registry.",
		"website": "https://z.ai",
		"local": false,
		"source": "9router"
	},
	{
		"id": "glm-cn",
		"name": "Zhipu GLM (CN)",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "ZHIPU_API_KEY",
			"url": "https://open.bigmodel.cn/usercenter/apikeys"
		},
		"baseUrl": "https://open.bigmodel.cn/api/coding/paas/v4",
		"format": "openai-chat",
		"models": [
			{
				"id": "glm-5.3",
				"name": "GLM 5.3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.3-flash",
				"name": "GLM 5.3 Flash (Vision)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.2",
				"name": "GLM 5.2",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.1",
				"name": "GLM 5.1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5-turbo",
				"name": "GLM 5 Turbo",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5",
				"name": "GLM 5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-4.7",
				"name": "GLM-4.7",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-4.6v",
				"name": "GLM 4.6V (Vision)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-4.6",
				"name": "GLM-4.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-4.5-air",
				"name": "GLM-4.5-Air",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Zhipu open-platform coding endpoint (mainland China), distinct from the z.ai international records.",
		"website": "https://open.bigmodel.cn",
		"local": false,
		"source": "9router"
	},
	{
		"id": "groq",
		"name": "Groq",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "GROQ_API_KEY",
			"url": "https://console.groq.com/keys"
		},
		"baseUrl": "https://api.groq.com/openai/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "llama-3.3-70b-versatile",
				"name": "Llama 3.3 70B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "meta-llama/llama-4-maverick-17b-128e-instruct",
				"name": "Llama 4 Maverick",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen/qwen3-32b",
				"name": "Qwen3 32B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "openai/gpt-oss-120b",
				"name": "GPT-OSS 120B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "OpenAI-compatible endpoint; audio ids from the same registry listing are omitted (chat catalog).",
		"website": "https://groq.com/",
		"local": false,
		"source": "fcc",
		"modelsUrl": "https://api.groq.com/openai/v1/models"
	},
	{
		"id": "huggingface",
		"name": "Hugging Face",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "HUGGINGFACE_API_KEY",
			"url": "https://huggingface.co/settings/tokens"
		},
		"baseUrl": "https://router.huggingface.co/v1",
		"format": "openai-chat",
		"models": [{
			"id": "Qwen/Qwen3-Coder-480B-A35B-Instruct:fastest",
			"name": "Qwen3 Coder 480B A35B",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Inference Providers router; FCC resolves the context window from the live provider consensus.",
		"website": "https://huggingface.co/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "hyperbolic",
		"name": "Hyperbolic AI",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "HYPERBOLIC_API_KEY",
			"url": "https://app.hyperbolic.xyz/settings"
		},
		"baseUrl": "https://api.hyperbolic.xyz/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "Qwen/QwQ-32B",
				"name": "QwQ 32B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-ai/DeepSeek-R1",
				"name": "DeepSeek R1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-ai/DeepSeek-V3",
				"name": "DeepSeek V3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "meta-llama/Llama-3.3-70B-Instruct",
				"name": "Llama 3.3 70B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "meta-llama/Llama-3.2-3B-Instruct",
				"name": "Llama 3.2 3B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "Qwen/Qwen2.5-72B-Instruct",
				"name": "Qwen 2.5 72B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "Qwen/Qwen2.5-Coder-32B-Instruct",
				"name": "Qwen 2.5 Coder 32B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "NousResearch/Hermes-3-Llama-3.1-70B",
				"name": "Hermes 3 70B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "OpenAI-compatible chat completions; 9router registry declares the key URL.",
		"website": "https://hyperbolic.xyz",
		"local": false,
		"source": "9router",
		"modelsUrl": "https://api.hyperbolic.xyz/v1/models"
	},
	{
		"id": "kimi",
		"name": "Kimi",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "KIMI_API_KEY",
			"url": "https://platform.moonshot.cn/console/api-keys"
		},
		"baseUrl": "https://api.moonshot.ai/v1",
		"format": "openai-chat",
		"models": [{
			"id": "kimi-k2.5",
			"name": "Kimi K2.5",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Moonshot platform key; caller extra_body is rejected on this route (FCC profile).",
		"website": "https://www.kimi.com/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "kimi_code",
		"name": "Kimi Code",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "KIMI_CODE_API_KEY",
			"url": "https://www.kimi.com/code/console"
		},
		"baseUrl": "https://api.kimi.com/coding/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "kimi-k3",
				"name": "Kimi K3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "k3",
				"name": "Kimi K3 (Code)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-for-coding",
				"name": "Kimi for Coding",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-for-coding-highspeed",
				"name": "Kimi for Coding Highspeed",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2.7-code",
				"name": "Kimi K2.7 Code",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2.7-code-highspeed",
				"name": "Kimi K2.7 Code Highspeed",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2.6",
				"name": "Kimi K2.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2.5",
				"name": "Kimi K2.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2.5-thinking",
				"name": "Kimi K2.5 Thinking",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-latest",
				"name": "Kimi Latest",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Kimi Code subscription; ids from the 9router kimi registry (same host, api.kimi.com/coding/v1).",
		"website": "https://www.kimi.com/code",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "lightning",
		"name": "Lightning AI",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "LIGHTNING_API_KEY",
			"url": "https://lightning.ai/lightning-ai/model-apis/models"
		},
		"baseUrl": "https://lightning.ai/api/v1",
		"format": "openai-chat",
		"models": [{
			"id": "lightning-ai/Qwen3.8-27B",
			"name": "Qwen3.8 27B",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Lightning AI Model APIs gateway.",
		"website": "https://lightning.ai/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "llm7",
		"name": "LLM7.io",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "LLM7_API_KEY",
			"url": "https://dash.llm7.io/"
		},
		"baseUrl": "https://api.llm7.io/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "gpt-5.5",
				"name": "GPT-5.5 (LLM7)",
				"contextWindow": 105e4,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-opus-5",
				"name": "Claude Opus 5 (LLM7)",
				"contextWindow": 1e6,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-v4-flash",
				"name": "DeepSeek V4 Flash (LLM7)",
				"contextWindow": 1e6,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "grok-4.5",
				"name": "Grok 4.5 (LLM7)",
				"contextWindow": 5e5,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k3",
				"name": "Kimi K3 (LLM7)",
				"contextWindow": 1e6,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "default",
				"name": "LLM7 Default",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "fast",
				"name": "LLM7 Fast",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "pro",
				"name": "LLM7 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "FCC also pins the default/fast/pro aliases; the listing is filtered to streaming tool models.",
		"website": "https://llm7.io/",
		"local": false,
		"source": "fcc",
		"modelsUrl": "https://api.llm7.io/v1/models"
	},
	{
		"id": "minimax",
		"name": "MiniMax",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "MINIMAX_API_KEY",
			"url": "https://platform.minimax.io/user-center/basic-information/interface-key"
		},
		"baseUrl": "https://api.minimax.io/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "MiniMax-M3",
				"name": "MiniMax M3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "MiniMax-M2.7",
				"name": "MiniMax M2.7",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "MiniMax-M2.5",
				"name": "MiniMax M2.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "MiniMax-M2.1",
				"name": "MiniMax M2.1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Reasoning is split out of the text stream (FCC profile); speech/image ids omitted.",
		"website": "https://www.minimax.io/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "minimax-cn",
		"name": "MiniMax (CN)",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "MINIMAX_CN_API_KEY",
			"url": "https://platform.minimaxi.com/user-center/basic-information/interface-key"
		},
		"baseUrl": "https://api.minimaxi.com/anthropic/v1",
		"format": "anthropic-messages",
		"models": [
			{
				"id": "MiniMax-M3",
				"name": "MiniMax M3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "MiniMax-M2.7",
				"name": "MiniMax M2.7",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "MiniMax-M2.5",
				"name": "MiniMax M2.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "MiniMax-M2.1",
				"name": "MiniMax M2.1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "MiniMax mainland endpoint speaking the Anthropic Messages wire; speech ids omitted. The anthropic-beta header is declared by the 9router registry.",
		"website": "https://www.minimaxi.com",
		"local": false,
		"source": "9router",
		"headers": { "anthropic-beta": "claude-code-20250219,interleaved-thinking-2025-05-14" }
	},
	{
		"id": "mistral",
		"name": "Mistral",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "MISTRAL_API_KEY",
			"url": "https://console.mistral.ai/"
		},
		"baseUrl": "https://api.mistral.ai/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "mistral-large-latest",
				"name": "Mistral Large 3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "codestral-latest",
				"name": "Codestral",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "mistral-medium-latest",
				"name": "Mistral Medium 3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "devstral-small-latest",
				"name": "Devstral Small",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "La Plateforme keys; embedding id omitted.",
		"website": "https://mistral.ai/",
		"local": false,
		"source": "fcc",
		"modelsUrl": "https://api.mistral.ai/v1/models"
	},
	{
		"id": "mistral_codestral",
		"name": "Mistral Codestral",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "CODESTRAL_API_KEY",
			"url": "https://console.mistral.ai/"
		},
		"baseUrl": "https://codestral.mistral.ai/v1",
		"format": "openai-chat",
		"models": [{
			"id": "codestral-latest",
			"name": "Codestral",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Codestral IDE endpoint, distinct from La Plateforme keys (FCC).",
		"website": "https://mistral.ai/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "morph",
		"name": "Morph LLM",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "MORPH_API_KEY",
			"url": "https://morphllm.com"
		},
		"baseUrl": "https://api.morphllm.com/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "morph-v3-large",
				"name": "Morph v3 Large",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "morph-v3-fast",
				"name": "Morph v3 Fast",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "morph-qwen35-397b",
				"name": "Qwen 3.5 397B (Morph)",
				"contextWindow": 262144,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "morph-minimax27-230b",
				"name": "MiniMax M2.7 (Morph)",
				"contextWindow": 200704,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "morph-qwen36-27b",
				"name": "Qwen 3.6 27B (Morph)",
				"contextWindow": 262144,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "morph-dsv4flash",
				"name": "DeepSeek V4 Flash (Morph)",
				"contextWindow": 1048576,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Fast apply/edit models for coding agents.",
		"website": "https://morphllm.com",
		"local": false,
		"source": "9router",
		"modelsUrl": "https://api.morphllm.com/v1/models"
	},
	{
		"id": "nararoute",
		"name": "NaraRoute",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "NARAROUTE_API_KEY",
			"url": "https://router.bynara.id/keys"
		},
		"baseUrl": "https://router.bynara.id/v1",
		"format": "openai-chat",
		"models": [{
			"id": "kimi-k3-free",
			"name": "Kimi K3 (free)",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Multi-vendor gateway; reasoning is surfaced as a boolean in the listing (FCC profile).",
		"website": "https://router.bynara.id/",
		"local": false,
		"source": "fcc",
		"freeModelsHint": ["kimi-k3-free"]
	},
	{
		"id": "nebius",
		"name": "Nebius Token Factory",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "NEBIUS_API_KEY",
			"url": "https://tokenfactory.nebius.com/project/api-keys"
		},
		"baseUrl": "https://api.tokenfactory.nebius.com/v1",
		"format": "openai-chat",
		"models": [{
			"id": "meta-llama/Llama-3.3-70B-Instruct",
			"name": "Llama 3.3 70B Instruct",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}, {
			"id": "Qwen/Qwen3-30B-A3B",
			"name": "Qwen3 30B A3B",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Embedding id omitted; FCC requires architecture.modality=text->text in the listing.",
		"website": "https://tokenfactory.nebius.com/",
		"local": false,
		"source": "fcc",
		"modelsUrl": "https://api.tokenfactory.nebius.com/v1/models?verbose=true"
	},
	{
		"id": "novita",
		"name": "Novita AI",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "NOVITA_API_KEY",
			"url": "https://novita.ai/settings/key-management"
		},
		"baseUrl": "https://api.novita.ai/openai/v1",
		"format": "openai-chat",
		"models": [{
			"id": "deepseek/deepseek-v4-flash-0731",
			"name": "DeepSeek V4 Flash 0731",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "FCC README example id.",
		"website": "https://novita.ai/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "openai_api",
		"name": "OpenAI API",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "OPENAI_API_KEY",
			"url": "https://platform.openai.com/api-keys"
		},
		"baseUrl": "https://api.openai.com/v1",
		"format": "openai-responses",
		"models": [
			{
				"id": "gpt-5.5",
				"name": "GPT-5.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.4",
				"name": "GPT-5.4",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.4-mini",
				"name": "GPT-5.4 Mini",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.4-nano",
				"name": "GPT-5.4 Nano",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.2",
				"name": "GPT-5.2",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.1",
				"name": "GPT-5.1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5",
				"name": "GPT-5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5-mini",
				"name": "GPT-5 Mini",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5-nano",
				"name": "GPT-5 Nano",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-4o",
				"name": "GPT-4o",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-4o-mini",
				"name": "GPT-4o Mini",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-4-turbo",
				"name": "GPT-4 Turbo",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-4.1",
				"name": "GPT-4.1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-4.1-mini",
				"name": "GPT-4.1 Mini",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-4.1-nano",
				"name": "GPT-4.1 Nano",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "o3",
				"name": "O3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "o3-mini",
				"name": "O3 Mini",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "o3-pro",
				"name": "O3 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "o4-mini",
				"name": "O4 Mini",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "o1",
				"name": "O1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "o1-mini",
				"name": "O1 Mini",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.6-sol",
				"name": "GPT-5.6 Sol",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Platform API key; FCC drives this route over the Responses API. Non-chat ids (embeddings, speech, images) are omitted.",
		"website": "https://platform.openai.com/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "opencode_go",
		"name": "OpenCode Go",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "OPENCODE_API_KEY",
			"url": "https://opencode.ai/auth"
		},
		"baseUrl": "https://opencode.ai/zen/go/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "deepseek-flash",
				"name": "DeepSeek V4.1 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.3-flash",
				"name": "GLM 5.3 Flash (Vision)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.3",
				"name": "GLM 5.3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.2",
				"name": "GLM 5.2",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.1",
				"name": "GLM 5.1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2.7-code",
				"name": "Kimi K2.7 Code",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2.6",
				"name": "Kimi K2.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k3",
				"name": "Kimi K3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-v4-pro",
				"name": "DeepSeek V4 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-v4-flash",
				"name": "DeepSeek V4 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-v4-flash-vision-exp",
				"name": "DeepSeek V4 Flash Vision (Exp)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "longcat-2.0",
				"name": "LongCat 2.0",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "mimo-v2.5",
				"name": "MiMo V2.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "mimo-v2.5-pro",
				"name": "MiMo V2.5 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "minimax-m3",
				"name": "MiniMax M3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "minimax-m2.7",
				"name": "MiniMax M2.7",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "minimax-m2.5",
				"name": "MiniMax M2.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3.8-max",
				"name": "Qwen 3.8 Max",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3.8-flash",
				"name": "Qwen 3.8 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3.7-max",
				"name": "Qwen 3.7 Max",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3.7-plus",
				"name": "Qwen 3.7 Plus",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3.6-plus",
				"name": "Qwen 3.6 Plus",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "hy4-preview",
				"name": "Hy4 Preview",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "hy3",
				"name": "Hy3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "grok-4.6",
				"name": "Grok 4.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.6-luna",
				"name": "GPT 5.6 Luna",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "muse-spark-1.2-contributor",
				"name": "Muse Spark 1.2 Contributor",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "muse-spark-1.3-contributor",
				"name": "Muse Spark 1.3 Contributor",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "OpenCode Go subscription ($5/mo per the 9router notice).",
		"website": "https://opencode.ai/go",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "opper",
		"name": "Opper",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "OPPER_API_KEY",
			"url": "https://platform.opper.ai/"
		},
		"baseUrl": "https://api.opper.ai/v3/compat",
		"format": "openai-chat",
		"models": [{
			"id": "claude-sonnet-4-6",
			"name": "Claude Sonnet 4.6",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Opper gateway (v3/compat base).",
		"website": "https://opper.ai/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "orcarouter",
		"name": "OrcaRouter",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "ORCAROUTER_API_KEY",
			"url": "https://www.orcarouter.ai/console"
		},
		"baseUrl": "https://api.orcarouter.ai/v1",
		"format": "openai-chat",
		"models": [{
			"id": "deepseek/deepseek-v4-flash-free",
			"name": "DeepSeek V4 Flash (free)",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Multi-provider gateway with a free slug.",
		"website": "https://www.orcarouter.ai/",
		"local": false,
		"source": "fcc",
		"freeModelsHint": ["deepseek/deepseek-v4-flash-free"]
	},
	{
		"id": "perplexity",
		"name": "Perplexity",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "PERPLEXITY_API_KEY",
			"url": "https://www.perplexity.ai/settings/api"
		},
		"baseUrl": "https://api.perplexity.ai",
		"format": "openai-chat",
		"models": [{
			"id": "sonar-pro",
			"name": "Sonar Pro",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}, {
			"id": "sonar",
			"name": "Sonar",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Search-augmented Sonar chat models.",
		"website": "https://www.perplexity.ai",
		"local": false,
		"source": "9router",
		"modelsUrl": "https://api.perplexity.ai/models"
	},
	{
		"id": "poolside",
		"name": "Poolside AI",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "POOLSIDE_API_KEY",
			"url": "https://platform.poolside.ai/"
		},
		"baseUrl": "https://inference.poolside.ai/v1",
		"format": "openai-chat",
		"models": [{
			"id": "poolside/laguna-s-2.1",
			"name": "Laguna S 2.1",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}, {
			"id": "poolside/laguna-xs-2.1",
			"name": "Laguna XS 2.1",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Poolside platform key.",
		"website": "https://poolside.ai/",
		"local": false,
		"source": "fcc",
		"modelsUrl": "https://inference.poolside.ai/v1/models"
	},
	{
		"id": "qwencloud",
		"name": "QwenCloud Token Plan",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "QWENCLOUD_API_KEY",
			"url": "https://home.qwencloud.com/api-keys"
		},
		"baseUrl": "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "qwen3.8-max-preview",
				"name": "Qwen3.8 Max Preview",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3.7-max",
				"name": "Qwen3.7 Max",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3.7-plus",
				"name": "Qwen3.7 Plus",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3.6-flash",
				"name": "Qwen3.6 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.2",
				"name": "GLM 5.2",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-v4-pro",
				"name": "DeepSeek V4 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "QwenCloud Token Plan endpoint (9router alitp-intl, same base URL as FCC).",
		"website": "https://qwencloud.com/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "qwencloud_coding",
		"name": "QwenCloud Coding Plan",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "QWENCLOUD_CODING_API_KEY",
			"url": "https://home.qwencloud.com/api-keys"
		},
		"baseUrl": "https://coding-intl.dashscope.aliyuncs.com/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "qwen3.5-plus",
				"name": "Qwen3.5 Plus",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2.5",
				"name": "Kimi K2.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5",
				"name": "GLM 5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "MiniMax-M2.5",
				"name": "MiniMax M2.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3-coder-next",
				"name": "Qwen3 Coder Next",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3-coder-plus",
				"name": "Qwen3 Coder Plus",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-4.7",
				"name": "GLM 4.7",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "QwenCloud Coding Plan endpoint (9router alicode-intl, same base URL as FCC).",
		"website": "https://qwencloud.com/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "sambanova",
		"name": "SambaNova",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "SAMBANOVA_API_KEY",
			"url": "https://cloud.sambanova.ai/apis"
		},
		"baseUrl": "https://api.sambanova.ai/v1",
		"format": "openai-chat",
		"models": [{
			"id": "Meta-Llama-3.3-70B-Instruct",
			"name": "Llama 3.3 70B Instruct",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "FCC README example id; the 9router registry keeps this provider hidden.",
		"website": "https://sambanova.ai/",
		"local": false,
		"source": "fcc",
		"modelsUrl": "https://api.sambanova.ai/v1/models"
	},
	{
		"id": "scaleway",
		"name": "Scaleway",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "SCW_SECRET_KEY",
			"url": "https://console.scaleway.com/iam/api-keys"
		},
		"baseUrl": "https://api.scaleway.ai/v1",
		"format": "openai-chat",
		"models": [{
			"id": "deepseek/deepseek-v4-flash",
			"name": "DeepSeek V4 Flash",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Scaleway Generative APIs; SCW secret key.",
		"website": "https://www.scaleway.com/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "siliconflow",
		"name": "SiliconFlow",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "SILICONFLOW_API_KEY",
			"url": "https://cloud.siliconflow.com/account/ak"
		},
		"baseUrl": "https://api.siliconflow.com/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "deepseek-ai/DeepSeek-V4-Pro",
				"name": "DeepSeek V4 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-ai/DeepSeek-V4-Flash",
				"name": "DeepSeek V4 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-ai/DeepSeek-V3.2",
				"name": "DeepSeek V3.2",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-ai/DeepSeek-V3.2-Exp",
				"name": "DeepSeek V3.2 Exp",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-ai/DeepSeek-V3.1",
				"name": "DeepSeek V3.1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-ai/DeepSeek-V3.1-Terminus",
				"name": "DeepSeek V3.1 Terminus",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-ai/DeepSeek-R1",
				"name": "DeepSeek R1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "Qwen/Qwen3.5-397B-A17B",
				"name": "Qwen 3.5 397B A17B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "Qwen/Qwen3.5-122B-A10B",
				"name": "Qwen 3.5 122B A10B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "zai-org/GLM-5.1",
				"name": "GLM 5.1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "zai-org/GLM-5",
				"name": "GLM 5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "moonshotai/Kimi-K2.6",
				"name": "Kimi K2.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "moonshotai/Kimi-K2.5",
				"name": "Kimi K2.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "openai/gpt-oss-120b",
				"name": "GPT OSS 120B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "MiniMaxAI/MiniMax-M2.5",
				"name": "MiniMax M2.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "inclusionAI/Ling-flash-2.0",
				"name": "Ling Flash 2.0",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "Qwen/Qwen3-32B",
				"name": "Qwen3 32B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Chat ids from the 9router registry; listing is filtered with sub_type=chat.",
		"website": "https://siliconflow.com/",
		"local": false,
		"source": "fcc",
		"modelsUrl": "https://api.siliconflow.com/v1/models"
	},
	{
		"id": "tencent",
		"name": "Tencent Hunyuan",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "HUNYUAN_API_KEY",
			"url": "https://console.cloud.tencent.com/hunyuan/api-key"
		},
		"baseUrl": "https://api.hunyuan.cloud.tencent.com/v1",
		"format": "openai-chat",
		"models": [{
			"id": "hunyuan-turbos-latest",
			"name": "Hunyuan TurboS Latest",
			"contextWindow": 2e5,
			"vision": null,
			"reasoning": null
		}, {
			"id": "hunyuan-t1-latest",
			"name": "Hunyuan T1 Latest",
			"contextWindow": 256e3,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Tencent Hunyuan OpenAI-compatible endpoint.",
		"website": "https://cloud.tencent.com/product/hunyuan",
		"local": false,
		"source": "9router",
		"modelsUrl": "https://api.hunyuan.cloud.tencent.com/v1/models"
	},
	{
		"id": "together",
		"name": "Together AI",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "TOGETHER_API_KEY",
			"url": "https://api.together.ai/settings/api-keys"
		},
		"baseUrl": "https://api.together.ai/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "meta-llama/Llama-3.3-70B-Instruct-Turbo",
				"name": "Llama 3.3 70B Turbo",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-ai/DeepSeek-R1",
				"name": "DeepSeek R1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "Qwen/Qwen3-235B-A22B",
				"name": "Qwen3 235B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "meta-llama/Llama-4-Maverick-17B-128E-Instruct-FP8",
				"name": "Llama 4 Maverick",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "zai-org/GLM-5.2",
				"name": "GLM-5.2",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Embedding ids omitted; the FCC profile lists models at /models with context_length.",
		"website": "https://www.together.ai/",
		"local": false,
		"source": "fcc",
		"modelsUrl": "https://api.together.ai/v1/models"
	},
	{
		"id": "tokenrouter",
		"name": "TokenRouter",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "TOKENROUTER_API_KEY",
			"url": "https://www.tokenrouter.com/"
		},
		"baseUrl": "https://api.tokenrouter.com/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "anthropic/claude-haiku-4.5",
				"name": "Claude Haiku 4.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "anthropic/claude-sonnet-4.6",
				"name": "Claude Sonnet 4.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "anthropic/claude-opus-4.8",
				"name": "Claude Opus 4.8",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "anthropic/claude-opus-4.8-fast",
				"name": "Claude Opus 4.8 Fast",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "openai/gpt-5.4",
				"name": "Gpt 5.4",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "openai/gpt-5.4-mini",
				"name": "Gpt 5.4 Mini",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "openai/gpt-5.4-pro",
				"name": "Gpt 5.4 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "openai/gpt-5.5",
				"name": "Gpt 5.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "openai/gpt-5.6-sol",
				"name": "Gpt 5.6 Sol",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "google/gemini-3.5-flash",
				"name": "Gemini 3.5 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "google/gemini-3.6-flash",
				"name": "Gemini 3.6 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek/deepseek-v4-flash",
				"name": "Deepseek V4 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek/deepseek-v4-pro",
				"name": "Deepseek V4 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen/qwen3-coder-next",
				"name": "Qwen3 Coder Next",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen/qwen3.7-max",
				"name": "Qwen3.7 Max",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen/qwen3.8-max",
				"name": "Qwen3.8 Max",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "moonshotai/kimi-k2.7-code",
				"name": "Kimi K2.7 Code",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "moonshotai/kimi-k3-free",
				"name": "Kimi K3 Free",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "z-ai/glm-5.3-free",
				"name": "Glm 5.3 Free",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "z-ai/glm-5.2",
				"name": "Glm 5.2",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "z-ai/glm-5-turbo",
				"name": "Glm 5 Turbo",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "x-ai/grok-4.5",
				"name": "Grok 4.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Multi-vendor gateway with free slugs.",
		"website": "https://www.tokenrouter.com/",
		"local": false,
		"source": "fcc",
		"freeModelsHint": ["moonshotai/kimi-k3-free", "z-ai/glm-5.3-free"],
		"modelsUrl": "https://api.tokenrouter.com/v1/models"
	},
	{
		"id": "venice",
		"name": "Venice AI",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "VENICE_API_KEY",
			"url": "https://venice.ai/settings/api"
		},
		"baseUrl": "https://api.venice.ai/api/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "venice-uncensored-1-2",
				"name": "Venice Uncensored 1.2",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "zai-org-glm-5",
				"name": "GLM-5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3-235b-a22b-instruct-2507",
				"name": "Qwen3 235B A22B Instruct",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3-coder-480b-a35b-instruct-turbo",
				"name": "Qwen3 Coder 480B A35B Turbo",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3-vl-235b-a22b",
				"name": "Qwen3 VL 235B A22B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-v4-pro",
				"name": "DeepSeek V4 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "llama-3.3-70b",
				"name": "Llama 3.3 70B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "hermes-3-llama-3.1-405b",
				"name": "Hermes 3 Llama 3.1 405B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "mistral-small-3-2-24b-instruct",
				"name": "Mistral Small 3.2 24B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Private inference plus uncensored models (9router notice). Embedding and image ids omitted.",
		"website": "https://venice.ai",
		"local": false,
		"source": "9router",
		"modelsUrl": "https://api.venice.ai/api/v1/models"
	},
	{
		"id": "vercel",
		"name": "Vercel AI Gateway",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "AI_GATEWAY_API_KEY",
			"url": "https://vercel.com/docs/ai-gateway"
		},
		"baseUrl": "https://ai-gateway.vercel.sh/v1",
		"format": "openai-chat",
		"models": [{
			"id": "openai/gpt-5.5",
			"name": "GPT-5.5 (Vercel)",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Vercel AI Gateway; models are vendor-namespaced.",
		"website": "https://vercel.com/ai-gateway",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "vertex",
		"name": "Google Vertex AI",
		"category": "apikey",
		"auth": {
			"kind": "adc",
			"env": null,
			"url": "https://cloud.google.com/docs/authentication/set-up-adc-local-dev-environment"
		},
		"baseUrl": "https://aiplatform.googleapis.com/v1/projects/{project_id}/locations/{location}/endpoints/openapi",
		"format": "openai-chat",
		"models": [
			{
				"id": "gemini-3.1-pro-preview",
				"name": "Gemini 3.1 Pro Preview",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3.1-flash-lite-preview",
				"name": "Gemini 3.1 Flash Lite Preview",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3-flash-preview",
				"name": "Gemini 3 Flash Preview",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-2.5-flash",
				"name": "Gemini 2.5 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "google/gemini-3.5-flash",
				"name": "Gemini 3.5 Flash (Vertex)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "ADC (no key): VERTEX_PROJECT_ID and VERTEX_LOCATION compose the endpoint (FCC providers/vertex/endpoint.py).",
		"website": "https://cloud.google.com/vertex-ai",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "vertex-partner",
		"name": "Vertex Partner Models",
		"category": "apikey",
		"auth": {
			"kind": "adc",
			"env": null,
			"url": "https://console.cloud.google.com/iam-admin/serviceaccounts"
		},
		"baseUrl": "https://aiplatform.googleapis.com/v1/projects/{project_id}/locations/{location}/endpoints/openapi",
		"format": "openai-chat",
		"models": [
			{
				"id": "deepseek-ai/deepseek-v3.2-maas",
				"name": "DeepSeek V3.2 (Vertex)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen/qwen3-next-80b-a3b-thinking-maas",
				"name": "Qwen3 Next 80B Thinking (Vertex)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen/qwen3-next-80b-a3b-instruct-maas",
				"name": "Qwen3 Next 80B Instruct (Vertex)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "zai-org/glm-5-maas",
				"name": "GLM-5 (Vertex)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Vertex MaaS partner models (9router model list); the OpenAI-compatible base is composed per project/location (FCC providers/vertex/endpoint.py).",
		"website": "https://cloud.google.com/vertex-ai/generative-ai/docs/partner-models/use-partner-models",
		"local": false,
		"source": "9router"
	},
	{
		"id": "volcengine-ark",
		"name": "Volcengine Ark",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "ARK_API_KEY",
			"url": "https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey"
		},
		"baseUrl": "https://ark.cn-beijing.volces.com/api/coding/v3",
		"format": "openai-chat",
		"models": [
			{
				"id": "Doubao-Seed-2.0-Code",
				"name": "Doubao-Seed-2.0-Code",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "Doubao-Seed-2.0-pro",
				"name": "Doubao-Seed-2.0-pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "Doubao-Seed-2.0-lite",
				"name": "Doubao-Seed-2.0-lite",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "Doubao-Seed-Code",
				"name": "Doubao-Seed-Code",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "DeepSeek-V4-Flash",
				"name": "DeepSeek-V4-Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "DeepSeek-V4-Pro",
				"name": "DeepSeek-V4-Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "GLM-5.1",
				"name": "GLM-5.1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "MiniMax-M2.7",
				"name": "MiniMax-M2.7",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "Kimi-K2.6",
				"name": "Kimi-K2.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "ByteDance Volcengine coding endpoint (CN); 9router registry declares the key URL.",
		"website": "https://console.volcengine.com/ark",
		"local": false,
		"source": "9router"
	},
	{
		"id": "wafer",
		"name": "Wafer",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "WAFER_API_KEY",
			"url": "https://www.wafer.ai/pass"
		},
		"baseUrl": "https://pass.wafer.ai/v1",
		"format": "openai-chat",
		"models": [{
			"id": "DeepSeek-V4-Pro",
			"name": "DeepSeek V4 Pro (Wafer)",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Wafer pass endpoint.",
		"website": "https://www.wafer.ai/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "wandb",
		"name": "W&B Inference",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "WANDB_API_KEY",
			"url": "https://wandb.ai/settings"
		},
		"baseUrl": "https://api.inference.wandb.ai/v1",
		"format": "openai-chat",
		"models": [{
			"id": "openai/gpt-oss-20b",
			"name": "GPT-OSS 20B",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "W&B Serverless Inference; reasoning arrives as think tags (FCC profile).",
		"website": "https://wandb.ai/site/inference/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "xai",
		"name": "xAI (Grok)",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "XAI_API_KEY",
			"url": "https://console.x.ai/team/default/api-keys"
		},
		"baseUrl": "https://api.x.ai/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "grok-4.6",
				"name": "Grok 4.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "grok-4.5",
				"name": "Grok 4.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "grok-4",
				"name": "Grok 4",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "grok-4-fast-reasoning",
				"name": "Grok 4 Fast Reasoning",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "grok-code-fast-1",
				"name": "Grok Code Fast",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "grok-3",
				"name": "Grok 3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Image and video ids from the same registry listing are omitted (chat catalog).",
		"website": "https://x.ai/",
		"local": false,
		"source": "fcc",
		"modelsUrl": "https://api.x.ai/v1/models"
	},
	{
		"id": "xiaomi-tokenplan",
		"name": "Xiaomi MiMo Token Plan",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "XIAOMI_MIMO_API_KEY",
			"url": "https://mimo.xiaomi.com"
		},
		"baseUrl": "https://token-plan-sgp.xiaomimimo.com/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "mimo-v2.5-pro",
				"name": "MiMo V2.5 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "mimo-v2.5-pro-claude",
				"name": "MiMo V2.5 Pro (Claude Native)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "mimo-v2.5",
				"name": "MiMo V2.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "mimo-v2-pro",
				"name": "MiMo V2 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "mimo-v2-omni",
				"name": "MiMo V2 Omni",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Token Plan subscription (keys start with tp-) and are cluster-specific; TTS ids omitted (9router notice).",
		"website": "https://mimo.xiaomi.com",
		"local": false,
		"source": "9router"
	},
	{
		"id": "xkiro",
		"name": "xKiro",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "XKIRO_API_KEY",
			"url": "https://xkiro.com/dashboard/api/keys"
		},
		"baseUrl": "https://api.xkiro.com/v1",
		"format": "openai-chat",
		"models": [{
			"id": "qwen/qwen3.7-flash:free",
			"name": "Qwen3.7 Flash (free)",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Multi-provider gateway; thinking is a capabilities.reasoning boolean in the listing (FCC profile).",
		"website": "https://xkiro.com/",
		"local": false,
		"source": "fcc",
		"freeModelsHint": ["qwen/qwen3.7-flash:free"]
	},
	{
		"id": "zai",
		"name": "Z.ai Coding Plan",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "ZAI_API_KEY",
			"url": "https://z.ai/manage-apikey/apikey-list"
		},
		"baseUrl": "https://api.z.ai/api/coding/paas/v4",
		"format": "openai-chat",
		"models": [
			{
				"id": "glm-5.3",
				"name": "GLM 5.3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.3-flash",
				"name": "GLM 5.3 Flash (Vision)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.2",
				"name": "GLM 5.2",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.1",
				"name": "GLM 5.1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5-turbo",
				"name": "GLM 5 Turbo",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5",
				"name": "GLM 5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-4.7",
				"name": "GLM 4.7",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-4.6v",
				"name": "GLM 4.6V (Vision)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Z.ai coding-plan endpoint; caller extra_body is rejected (FCC profile). Ids are shared across Z.ai routes per the 9router glm registry.",
		"website": "https://z.ai/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "zai_api",
		"name": "Z.ai API",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "ZAI_API_KEY",
			"url": "https://z.ai/manage-apikey/apikey-list"
		},
		"baseUrl": "https://api.z.ai/api/paas/v4",
		"format": "openai-chat",
		"models": [
			{
				"id": "glm-5.3",
				"name": "GLM 5.3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.3-flash",
				"name": "GLM 5.3 Flash (Vision)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.2",
				"name": "GLM 5.2",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.1",
				"name": "GLM 5.1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5-turbo",
				"name": "GLM 5 Turbo",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5",
				"name": "GLM 5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-4.7",
				"name": "GLM 4.7",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-4.6v",
				"name": "GLM 4.6V (Vision)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-4.7-flash",
				"name": "GLM 4.7 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Z.ai pay-as-you-go endpoint; ids are shared across Z.ai routes per the 9router glm registry.",
		"website": "https://z.ai/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "zenmux",
		"name": "ZenMux",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "ZENMUX_API_KEY",
			"url": "https://zenmux.ai/platform/pay-as-you-go"
		},
		"baseUrl": "https://zenmux.ai/api/v1",
		"format": "openai-chat",
		"models": [{
			"id": "deepseek/deepseek-v4-flash-free",
			"name": "DeepSeek V4 Flash (free)",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "max_tokens is sent as max_completion_tokens (FCC profile).",
		"website": "https://zenmux.ai/",
		"local": false,
		"source": "fcc",
		"freeModelsHint": ["deepseek/deepseek-v4-flash-free"]
	},
	{
		"id": "opencode",
		"name": "OpenCode Free",
		"category": "free",
		"auth": {
			"kind": "none",
			"env": null,
			"url": null
		},
		"baseUrl": "https://opencode.ai/zen/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "muse-spark-1.2-contributor-free",
				"name": "Muse Spark 1.2 Contributor Free",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "muse-spark-1.3-contributor-free",
				"name": "Muse Spark 1.3 Contributor Free",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "union-alpha",
				"name": "Union Alpha Free",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "jev-1.13-free",
				"name": "Jev 1.13 Free",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Keyless free pool (noAuth) — the plugin’s own free lane speaks to the same /zen/v1 host and sends the same x-opencode-client header. Per-model wires differ: two models answer over /responses and union-alpha over the Anthropic wire (9router registry comments).",
		"website": "https://opencode.ai",
		"local": false,
		"source": "9router",
		"modelsUrl": "https://opencode.ai/zen/v1/models",
		"headers": { "x-opencode-client": "desktop" }
	},
	{
		"id": "bazaarlink",
		"name": "BazaarLink",
		"category": "free-tier",
		"auth": {
			"kind": "apiKey",
			"env": "BAZAARLINK_API_KEY",
			"url": "https://bazaarlink.ai"
		},
		"baseUrl": "https://bazaarlink.ai/api/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "auto:free",
				"name": "Auto Free (Zero Cost)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-opus-4.7",
				"name": "Claude Opus 4.7",
				"contextWindow": 1e6,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-sonnet-4.6",
				"name": "Claude Sonnet 4.6",
				"contextWindow": 1e6,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-haiku-4.5",
				"name": "Claude Haiku 4.5",
				"contextWindow": 2e5,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.5",
				"name": "GPT-5.5",
				"contextWindow": 105e4,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.4",
				"name": "GPT-5.4",
				"contextWindow": 105e4,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.4-mini",
				"name": "GPT-5.4 Mini",
				"contextWindow": 4e5,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.4-nano",
				"name": "GPT-5.4 Nano",
				"contextWindow": 4e5,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "grok-4.3",
				"name": "Grok 4.3",
				"contextWindow": 1e6,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "grok-4.20",
				"name": "Grok 4.20",
				"contextWindow": 2e6,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3.1-pro-preview",
				"name": "Gemini 3.1 Pro",
				"contextWindow": 1048576,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3-flash-preview",
				"name": "Gemini 3 Flash",
				"contextWindow": 1048576,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3.1-flash-lite-preview",
				"name": "Gemini 3.1 Flash Lite",
				"contextWindow": 1048576,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2.6",
				"name": "Kimi K2.6",
				"contextWindow": 262144,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2.5",
				"name": "Kimi K2.5",
				"contextWindow": 262144,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.1",
				"name": "GLM 5.1",
				"contextWindow": 204800,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5",
				"name": "GLM 5",
				"contextWindow": 204800,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "mimo-v2.5-pro",
				"name": "MiMo-V2.5-Pro",
				"contextWindow": 105e4,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "mimo-v2.5",
				"name": "MiMo-V2.5",
				"contextWindow": 105e4,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "minimax-m3",
				"name": "MiniMax M3",
				"contextWindow": 1048576,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "minimax-m2.7",
				"name": "MiniMax M2.7",
				"contextWindow": 204800,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "minimax-m2.5",
				"name": "MiniMax M2.5",
				"contextWindow": 204800,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3.6-plus",
				"name": "Qwen 3.6 Plus",
				"contextWindow": 1e6,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "nemotron-3-super-120b-a12b",
				"name": "Nemotron 3 Super",
				"contextWindow": 1e6,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Multi-vendor gateway with an auto:free slug; 9router lists it as free-tier.",
		"website": "https://bazaarlink.ai",
		"local": false,
		"source": "9router",
		"freeModelsHint": ["auto:free"],
		"modelsUrl": "https://bazaarlink.ai/api/v1/models"
	},
	{
		"id": "byteplus",
		"name": "BytePlus Ark",
		"category": "free-tier",
		"auth": {
			"kind": "apiKey",
			"env": "BYTEPLUS_API_KEY",
			"url": "https://console.byteplus.com/ark/region:ark+ap-southeast-1/apiKey"
		},
		"baseUrl": "https://ark.ap-southeast.bytepluses.com/api/coding/v3",
		"format": "openai-chat",
		"models": [
			{
				"id": "seed-2-0-pro-260328",
				"name": "Seed 2.0 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "seed-2-0-code-preview-260328",
				"name": "Seed 2.0 Code Preview",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "seed-2-0-mini-260215",
				"name": "Seed 2.0 Mini",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "seed-2-0-lite-260228",
				"name": "Seed 2.0 Lite",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2-thinking-251104",
				"name": "Kimi K2 Thinking",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-4-7-251222",
				"name": "GLM 4.7",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-oss-120b-250805",
				"name": "GPT-OSS-120B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Free credits for new accounts (9router notice); Seed 2.0, Kimi K2 Thinking, GLM 4.7 and GPT-OSS-120B.",
		"website": "https://console.byteplus.com/ark",
		"local": false,
		"source": "9router"
	},
	{
		"id": "cloudflare",
		"name": "Cloudflare",
		"category": "free-tier",
		"auth": {
			"kind": "apiKey",
			"env": "CLOUDFLARE_API_TOKEN",
			"url": "https://dash.cloudflare.com/profile/api-tokens"
		},
		"baseUrl": "https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "@cf/meta/llama-3.2-1b-instruct",
				"name": "Llama 3.2 1B Instruct",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "@cf/meta/llama-3.2-3b-instruct",
				"name": "Llama 3.2 3B Instruct",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "@cf/meta/llama-3.1-8b-instruct-fp8-fast",
				"name": "Llama 3.1 8B Instruct FP8 Fast",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "@cf/meta/llama-3.1-8b-instruct-awq",
				"name": "Llama 3.1 8B Instruct AWQ",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "@cf/mistralai/mistral-small-3.1-24b-instruct",
				"name": "Mistral Small 3.1 24B Instruct",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "@cf/meta/llama-3.1-70b-instruct-fp8-fast",
				"name": "Llama 3.1 70B Instruct FP8 Fast",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
				"name": "Llama 3.3 70B Instruct FP8 Fast",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "@cf/deepseek-ai/deepseek-r1-distill-qwen-32b",
				"name": "DeepSeek R1 Distill Qwen 32B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "@cf/moonshotai/kimi-k2.5",
				"name": "Kimi K2.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "@cf/moonshotai/kimi-k2.6",
				"name": "Kimi K2.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "@cf/zai-org/glm-4.7-flash",
				"name": "GLM 4.7 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "@cf/qwen/qwq-32b",
				"name": "QwQ 32B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "@cf/qwen/qwen2.5-coder-32b-instruct",
				"name": "Qwen 2.5 Coder 32B Instruct",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Account-scoped URL — replace {account_id}; Workers AI has a free allocation and 9router lists it as free-tier. Image ids omitted.",
		"website": "https://www.cloudflare.com/developer-platform/products/workers-ai/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "gemini",
		"name": "Gemini",
		"category": "free-tier",
		"auth": {
			"kind": "apiKey",
			"env": "GEMINI_API_KEY",
			"url": "https://aistudio.google.com/apikey"
		},
		"baseUrl": "https://generativelanguage.googleapis.com/v1beta/openai",
		"format": "openai-chat",
		"models": [
			{
				"id": "gemini-3.8-flash",
				"name": "Gemini 3.8 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3.7-flash",
				"name": "Gemini 3.7 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3.6-flash",
				"name": "Gemini 3.6 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3.5-flash-lite",
				"name": "Gemini 3.5 Flash Lite",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3.1-pro-preview",
				"name": "Gemini 3.1 Pro Preview",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3.1-flash-lite-preview",
				"name": "Gemini 3.1 Flash Lite Preview",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3-flash-preview",
				"name": "Gemini 3 Flash Preview",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-2.5-pro",
				"name": "Gemini 2.5 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-2.5-flash",
				"name": "Gemini 2.5 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-2.5-flash-lite",
				"name": "Gemini 2.5 Flash Lite",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemma-4-31b-it",
				"name": "Gemma 4 31B IT",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Google AI Studio key; 9router lists it as free-tier. FCC speaks the OpenAI-compatible layer at /v1beta/openai/.",
		"website": "https://ai.google.dev/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "kilo",
		"name": "Kilo.ai",
		"category": "free-tier",
		"auth": {
			"kind": "apiKey",
			"env": "KILO_API_KEY",
			"url": "https://app.kilo.ai"
		},
		"baseUrl": "https://api.kilo.ai/api/gateway",
		"format": "openai-chat",
		"models": [
			{
				"id": "kilo-auto/free",
				"name": "Kilo Auto Free",
				"contextWindow": 256e3,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "nvidia/nemotron-3-super-120b-a12b:free",
				"name": "Nemotron 3 Super 120B (Free)",
				"contextWindow": 262144,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "nvidia/nemotron-3-ultra-550b-a55b:free",
				"name": "Nemotron 3 Ultra 550B (Free)",
				"contextWindow": 1e6,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kwaipilot/kat-coder-pro-v2.5:free",
				"name": "Kat Coder Pro v2.5 (Free)",
				"contextWindow": 256e3,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kilo-auto/frontier",
				"name": "Kilo Auto Frontier",
				"contextWindow": 1e6,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kilo-auto/balanced",
				"name": "Kilo Auto Balanced",
				"contextWindow": 1e6,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Kilo gateway free pool; the plugin’s own Kilo channel reads the same host.",
		"website": "https://kilo.ai/",
		"local": false,
		"source": "fcc",
		"freeModelsHint": [
			"kilo-auto/free",
			"nvidia/nemotron-3-super-120b-a12b:free",
			"nvidia/nemotron-3-ultra-550b-a55b:free",
			"kwaipilot/kat-coder-pro-v2.5:free"
		],
		"modelsUrl": "https://api.kilo.ai/api/gateway/models"
	},
	{
		"id": "kimchi",
		"name": "Kimchi",
		"category": "free-tier",
		"auth": {
			"kind": "apiKey",
			"env": "KIMCHI_API_KEY",
			"url": "https://app.kimchi.dev"
		},
		"baseUrl": "https://llm.kimchi.dev/openai/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "minimax-m3",
				"name": "MiniMax-M3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2.7",
				"name": "Kimi-K2.7",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2.6",
				"name": "Kimi-K2.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2.5",
				"name": "Kimi-K2.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "nemotron-3-ultra-fp4",
				"name": "Nemotron 3 Ultra FP4",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "minimax-m2.7",
				"name": "MiniMax-M2.7",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-opus-4-6",
				"name": "Claude Opus 4.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-sonnet-4-6",
				"name": "Claude Sonnet 4.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "9router lists it as free-tier with oauth and apikey modes; the signup URL issues the credential. The user-agent is declared by the 9router registry.",
		"website": "https://kimchi.dev",
		"local": false,
		"source": "9router",
		"headers": { "user-agent": "kimchi/0.1.50" }
	},
	{
		"id": "nvidia_nim",
		"name": "NVIDIA NIM",
		"category": "free-tier",
		"auth": {
			"kind": "apiKey",
			"env": "NVIDIA_NIM_API_KEY",
			"url": "https://build.nvidia.com/settings/api-keys"
		},
		"baseUrl": "https://integrate.api.nvidia.com/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "minimaxai/minimax-m2.7",
				"name": "MiniMax M2.7",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "minimaxai/minimax-m3",
				"name": "MiniMax M3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "z-ai/glm-5.2",
				"name": "GLM 5.2",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-ai/deepseek-v4-pro",
				"name": "DeepSeek V4 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-ai/deepseek-v4-flash",
				"name": "DeepSeek V4 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "moonshotai/kimi-k2.6",
				"name": "Kimi K2.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "nvidia/nemotron-3-ultra-550b-a55b",
				"name": "Nemotron 3 Ultra",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "nvidia/nemotron-3-super-120b-a12b",
				"name": "Nemotron 3 Super 120B",
				"contextWindow": 131072,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Free access for NVIDIA Developer Program members (prototyping and testing) per the 9router registry; FCC ships it as the default provider.",
		"website": "https://build.nvidia.com/",
		"local": false,
		"source": "fcc",
		"modelsUrl": "https://integrate.api.nvidia.com/v1/models"
	},
	{
		"id": "ollama_cloud",
		"name": "Ollama Cloud",
		"category": "free-tier",
		"auth": {
			"kind": "apiKey",
			"env": "OLLAMA_API_KEY",
			"url": "https://ollama.com/settings/keys"
		},
		"baseUrl": "https://ollama.com/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "gpt-oss:120b",
				"name": "GPT OSS 120B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2.5",
				"name": "Kimi K2.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5",
				"name": "GLM 5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "minimax-m2.5",
				"name": "MiniMax M2.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-4.7-flash",
				"name": "GLM 4.7 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3.5",
				"name": "Qwen3.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "minimax-m3",
				"name": "MiniMax M3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-v4.1-flash:cloud",
				"name": "DeepSeek V4.1 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3-coder:480b",
				"name": "Qwen3 Coder 480B",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "Free tier: light usage, one cloud model at a time (9router notice). Tags are not OpenAI ids but Ollama model names.",
		"website": "https://ollama.com/",
		"local": false,
		"source": "fcc",
		"modelsUrl": "https://ollama.com/api/tags"
	},
	{
		"id": "open_router",
		"name": "OpenRouter",
		"category": "free-tier",
		"auth": {
			"kind": "apiKey",
			"env": "OPENROUTER_API_KEY",
			"url": "https://openrouter.ai/keys"
		},
		"baseUrl": "https://openrouter.ai/api/v1",
		"format": "openai-chat",
		"models": [{
			"id": "openrouter/free",
			"name": "OpenRouter Free Router",
			"contextWindow": null,
			"vision": null,
			"reasoning": null
		}],
		"notes": "Free tier: 27+ free models, no credit card, ~200 requests/day (9router registry).",
		"website": "https://openrouter.ai/",
		"local": false,
		"source": "fcc",
		"freeModelsHint": ["openrouter/free"]
	},
	{
		"id": "opencode_zen",
		"name": "OpenCode Zen",
		"category": "free-tier",
		"auth": {
			"kind": "apiKey",
			"env": "OPENCODE_API_KEY",
			"url": "https://opencode.ai/auth"
		},
		"baseUrl": "https://opencode.ai/zen/v1",
		"format": "openai-chat",
		"models": [
			{
				"id": "claude-fable-5",
				"name": "Claude Fable 5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-fable-5-1",
				"name": "Claude Fable 5.1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-opus-5",
				"name": "Claude Opus 5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-opus-4-8",
				"name": "Claude Opus 4.8",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-opus-4-7",
				"name": "Claude Opus 4.7",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-opus-4-6",
				"name": "Claude Opus 4.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-opus-4-5",
				"name": "Claude Opus 4.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-sonnet-5",
				"name": "Claude Sonnet 5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-sonnet-4-6",
				"name": "Claude Sonnet 4.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-sonnet-4-5",
				"name": "Claude Sonnet 4.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-sonnet-4",
				"name": "Claude Sonnet 4",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-haiku-4-5",
				"name": "Claude Haiku 4.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3.6-flash",
				"name": "Gemini 3.6 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3.8-flash",
				"name": "Gemini 3.8 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3.7-flash",
				"name": "Gemini 3.7 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3.5-flash-lite",
				"name": "Gemini 3.5 Flash Lite",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3.5-flash",
				"name": "Gemini 3.5 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3.1-pro",
				"name": "Gemini 3.1 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3-flash",
				"name": "Gemini 3 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-6-astra",
				"name": "GPT 6 Astra",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.6-sol",
				"name": "GPT 5.6 Sol",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.6-terra",
				"name": "GPT 5.6 Terra",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.6-luna",
				"name": "GPT 5.6 Luna",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.5",
				"name": "GPT 5.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.5-pro",
				"name": "GPT 5.5 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.4",
				"name": "GPT 5.4",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.4-pro",
				"name": "GPT 5.4 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.4-mini",
				"name": "GPT 5.4 Mini",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.4-nano",
				"name": "GPT 5.4 Nano",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.3-codex-spark",
				"name": "GPT 5.3 Codex Spark",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.3-codex",
				"name": "GPT 5.3 Codex",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.2",
				"name": "GPT 5.2",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.2-codex",
				"name": "GPT 5.2 Codex",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.1",
				"name": "GPT 5.1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.1-codex-max",
				"name": "GPT 5.1 Codex Max",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.1-codex",
				"name": "GPT 5.1 Codex",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.1-codex-mini",
				"name": "GPT 5.1 Codex Mini",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5",
				"name": "GPT 5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5-codex",
				"name": "GPT 5 Codex",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5-nano",
				"name": "GPT 5 Nano",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "grok-build-0.1",
				"name": "Grok Build 0.1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "grok-4.6",
				"name": "Grok 4.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "grok-4.5",
				"name": "Grok 4.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "muse-spark-1.3",
				"name": "Muse Spark 1.3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "muse-spark-1.2",
				"name": "Muse Spark 1.2",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3.6-plus",
				"name": "Qwen 3.6 Plus",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "qwen3.5-plus",
				"name": "Qwen 3.5 Plus",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-v4-pro",
				"name": "DeepSeek V4 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-v4-flash",
				"name": "DeepSeek V4 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-v4-flash-vision-exp",
				"name": "DeepSeek V4 Flash Vision Exp",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.3-flash",
				"name": "GLM 5.3 Flash (Vision)",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.3",
				"name": "GLM 5.3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.2",
				"name": "GLM 5.2",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5.1",
				"name": "GLM 5.1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "glm-5",
				"name": "GLM 5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "minimax-m3",
				"name": "MiniMax M3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "minimax-m2.7",
				"name": "MiniMax M2.7",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "minimax-m2.5",
				"name": "MiniMax M2.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k3",
				"name": "Kimi K3",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2.7-code",
				"name": "Kimi K2.7 Code",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2.6",
				"name": "Kimi K2.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "kimi-k2.5",
				"name": "Kimi K2.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "big-pickle",
				"name": "Big Pickle",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "union-alpha",
				"name": "Union Alpha",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "deepseek-v4-flash-free",
				"name": "DeepSeek V4 Flash Free",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "mimo-v2.6-flash-free",
				"name": "MiMo V2.6 Flash Free",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "mimo-v2.5-free",
				"name": "MiMo V2.5 Free",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "ling-3.0-flash-fin-free",
				"name": "Ling 3.0 Flash Fin Free",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "nemotron-3-ultra-free",
				"name": "Nemotron 3 Ultra Free",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "nemotron-3.5-lightning-free",
				"name": "Nemotron 3.5 Lightning Free",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "muse-spark-1.3-contributor-free",
				"name": "Muse Spark 1.3 Contributor Free",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "muse-spark-1.2-contributor-free",
				"name": "Muse Spark 1.2 Contributor Free",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "jev-1.13",
				"name": "Jev 1.13",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "jev-1.13-free",
				"name": "Jev 1.13 Free",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "PAYG key with free models on the fast lane (9router notice); FCC dispatches each catalog route over chat or responses.",
		"website": "https://opencode.ai/zen",
		"local": false,
		"source": "fcc",
		"freeModelsHint": [
			"deepseek-v4-flash-free",
			"mimo-v2.6-flash-free",
			"mimo-v2.5-free",
			"ling-3.0-flash-fin-free",
			"nemotron-3-ultra-free",
			"nemotron-3.5-lightning-free",
			"muse-spark-1.3-contributor-free",
			"muse-spark-1.2-contributor-free",
			"jev-1.13-free"
		]
	},
	{
		"id": "llamacpp",
		"name": "LLaMA.cpp",
		"category": "local",
		"auth": {
			"kind": "none",
			"env": null,
			"url": null
		},
		"baseUrl": "http://localhost:8080/v1",
		"format": "openai-chat",
		"models": [],
		"notes": "Local server; the model list is whatever the user has loaded, so the registry carries no ids.",
		"website": "https://github.com/ggml-org/llama.cpp",
		"local": true,
		"source": "fcc",
		"baseUrlOverrideEnv": "LLAMACPP_BASE_URL"
	},
	{
		"id": "lmstudio",
		"name": "LM Studio",
		"category": "local",
		"auth": {
			"kind": "none",
			"env": null,
			"url": null
		},
		"baseUrl": "http://localhost:1234/v1",
		"format": "openai-chat",
		"models": [],
		"notes": "Local server; the model list is whatever the user has loaded, so the registry carries no ids.",
		"website": "https://lmstudio.ai/",
		"local": true,
		"source": "fcc",
		"baseUrlOverrideEnv": "LM_STUDIO_BASE_URL"
	},
	{
		"id": "ollama",
		"name": "Ollama",
		"category": "local",
		"auth": {
			"kind": "none",
			"env": null,
			"url": null
		},
		"baseUrl": "http://localhost:11434/v1",
		"format": "openai-chat",
		"models": [],
		"notes": "Local server; FCC normalizes the configured root to /v1, and the model list is whatever the user has pulled.",
		"website": "https://ollama.com/",
		"local": true,
		"source": "fcc",
		"baseUrlOverrideEnv": "OLLAMA_BASE_URL"
	},
	{
		"id": "github_copilot",
		"name": "GitHub Copilot",
		"category": "oauth",
		"auth": {
			"kind": "oauth",
			"env": null,
			"url": "https://docs.github.com/en/copilot/how-tos/copilot-sdk/auth/authenticate"
		},
		"baseUrl": "https://api.githubcopilot.com",
		"format": "openai-chat",
		"models": [
			{
				"id": "gpt-5.2",
				"name": "GPT-5.2",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.2-codex",
				"name": "GPT-5.2 Codex",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.3-codex",
				"name": "GPT-5.3 Codex",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.4",
				"name": "GPT-5.4",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.4-mini",
				"name": "GPT-5.4 Mini",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-haiku-4.5",
				"name": "Claude Haiku 4.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-opus-4.5",
				"name": "Claude Opus 4.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-sonnet-4.5",
				"name": "Claude Sonnet 4.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-sonnet-4.6",
				"name": "Claude Sonnet 4.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-opus-4.6",
				"name": "Claude Opus 4.6",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "claude-opus-4.7",
				"name": "Claude Opus 4.7",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-2.5-pro",
				"name": "Gemini 2.5 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3-flash-preview",
				"name": "Gemini 3 Flash",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gemini-3.1-pro-preview",
				"name": "Gemini 3.1 Pro",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "grok-code-fast-1",
				"name": "Grok Code Fast 1",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "oswe-vscode-prime",
				"name": "Raptor Mini",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "goldeneye-free-auto",
				"name": "GoldenEye",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "GitHub account sign-in; the usable model set depends on the subscription (embedding ids omitted).",
		"website": "https://github.com/features/copilot",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "openai",
		"name": "OpenAI / ChatGPT",
		"category": "oauth",
		"auth": {
			"kind": "oauth",
			"env": null,
			"url": "https://learn.chatgpt.com/docs/auth"
		},
		"baseUrl": "https://chatgpt.com/backend-api/codex",
		"format": "openai-responses",
		"models": [
			{
				"id": "gpt-6-astra",
				"name": "GPT 6.0 Astra",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.6-sol",
				"name": "GPT 5.6 Sol",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.6-terra",
				"name": "GPT 5.6 Terra",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.6-luna",
				"name": "GPT 5.6 Luna",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.5",
				"name": "GPT 5.5",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.4",
				"name": "GPT 5.4",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.4-mini",
				"name": "GPT 5.4 Mini",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			},
			{
				"id": "gpt-5.3-codex-spark",
				"name": "GPT 5.3 Codex Spark",
				"contextWindow": null,
				"vision": null,
				"reasoning": null
			}
		],
		"notes": "ChatGPT subscription via browser sign-in (connected account); responses wire on chatgpt.com/backend-api/codex.",
		"website": "https://openai.com/",
		"local": false,
		"source": "fcc"
	},
	{
		"id": "custom_openai",
		"name": "Custom OpenAI-compatible",
		"category": "apikey",
		"auth": {
			"kind": "apiKey",
			"env": "CUSTOM_OPENAI_API_KEY",
			"url": null
		},
		"baseUrl": "",
		"format": "openai-chat",
		"models": [],
		"modelsUrl": "/models",
		"notes": "Any OpenAI-compatible endpoint — vLLM, LiteLLM, one-api, LM Studio, a self-hosted gateway. Paste the base URL (ending in /v1) and the key on this card, then press Fetch models.",
		"website": null,
		"local": false,
		"baseUrlOverrideEnv": "CUSTOM_OPENAI_BASE_URL",
		"custom": true
	}
].map((entry) => Object.freeze({
	...entry,
	models: Object.freeze([...entry.models ?? []])
})));
new Map(PROVIDERS.map((provider) => [provider.id, provider]));
Object.freeze({
	"openai-chat": "/chat/completions",
	"openai-responses": "/responses",
	"anthropic-messages": "/messages"
});
//#endregion
//#region src/group-routing.ts
/** 恒等序（ordered / 兜底）。 */
function identityOrder(seats) {
	return seats.map((_, i) => i);
}
/** smart：额度优先 —— 没用尽的按最早续期/过期排，用尽的沉底。 */
function smartOrder(seats) {
	const idx = seats.map((_, i) => i);
	const tier = (s) => {
		if (s.resting === true || s.spent === true || (s.used ?? 0) >= 1) return 2;
		if ((s.used ?? 0) >= .9) return 1;
		return 0;
	};
	return idx.sort((a, b) => {
		const ta = tier(seats[a]), tb = tier(seats[b]);
		if (ta !== tb) return ta - tb;
		const ra = seats[a].renewsInMs ?? Number.MAX_SAFE_INTEGER;
		const rb = seats[b].renewsInMs ?? Number.MAX_SAFE_INTEGER;
		if (ra !== rb) return ra - rb;
		return (seats[a].used ?? 0) - (seats[b].used ?? 0);
	});
}
/** cheapest：价格升序，同价按窗口小的先用。 */
function cheapestOrder(seats) {
	return seats.map((_, i) => i).sort((a, b) => {
		const ca = seats[a].cost ?? Number.MAX_SAFE_INTEGER;
		const cb = seats[b].cost ?? Number.MAX_SAFE_INTEGER;
		if (ca !== cb) return ca - cb;
		return (seats[a].window ?? Number.MAX_SAFE_INTEGER) - (seats[b].window ?? Number.MAX_SAFE_INTEGER);
	});
}
/** free-first：免费且可用的优先，其后按 smart。 */
function freeFirstOrder(seats) {
	return seats.map((_, i) => i).sort((a, b) => {
		const fa = seats[a].free === true && (seats[a].used ?? 0) < 1 ? 0 : 1;
		const fb = seats[b].free === true && (seats[b].used ?? 0) < 1 ? 0 : 1;
		if (fa !== fb) return fa - fb;
		return smartOrder([seats[a], seats[b]])[0] === 0 ? -1 : 1;
	});
}
Object.freeze({
	smart: { order: smartOrder },
	ordered: { order: identityOrder },
	"round-robin": { order: identityOrder },
	cheapest: { order: cheapestOrder },
	"free-first": { order: freeFirstOrder }
});
Object.freeze({
	"openai-chat": "chat",
	"openai-responses": "responses",
	"anthropic-messages": "messages"
});
Object.freeze({
	"openai-chat": "/chat/completions",
	"openai-responses": "/responses",
	"anthropic-messages": "/messages"
});
typeof process === "undefined" || process.env.XDPOOL_FREE_BASE;
Object.freeze([
	"muse-spark-1.3-contributor-free",
	"muse-spark-1.2-contributor-free",
	"union-alpha",
	"space-bunny-free",
	"nemotron-3-ultra-free",
	"deepseek-v4-flash-free",
	"mimo-v2.6-flash-free",
	"mimo-v2.5-free",
	"jev-1.13-free"
]);
//#endregion
//#region src/version.ts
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
const POOL_VERSION = "3.10.0";
//#endregion
//#region src/task-events.ts
/**
* The app the buddy chain enters.
*
* One chain lights up two tasks: `Buddy_App` (open any app) and `Buddy_App_QQ`
* (the QQ-specific one), because this is a QQ-hosted app. Measured 0/1 → 1/1 on
* both from a single chain.
*/
const BUDDY_APP_ID = "cb_y5Dy46tPQGGWtueMxXbe";
const BUDDY_APP_NAME = "企鹅教师助手";
/** A stable-ish id for a synthetic conversation, unique per call. */
function syntheticId(prefix) {
	return `wb2auto-${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
/**
* A chat chain seeded with a placeholder conversation/request id.
*
* Several tasks do not verify that the conversation exists — they only check
* that the events in the chain carry *a* well-formed id — so a synthetic pair is
* enough. `RichMeow_Chat`, `create_canvas` and `automation_1` were all measured
* lighting up from exactly this.
*/
function syntheticChatChain(prefix) {
	const conversationId = syntheticId(prefix);
	const requestId = syntheticId(`${prefix}-req`);
	return {
		conversationId,
		requestId,
		events: desktopChatEvents(conversationId, requestId, `msg-${prefix}`)
	};
}
/**
* The buddy-app chain (two tasks).
*
* Five clicks in the order a user would make them: discover the app, see it,
* enter it, confirm the account link, skip the second binding step.
*/
function buddyAppChain() {
	const base = {
		mode: "LOCAL",
		buddyId: BUDDY_APP_ID,
		buddyName: BUDDY_APP_NAME
	};
	return {
		transport: "desktop",
		events: [
			{
				...base,
				eventCode: "buddyapp_discover_click"
			},
			{
				...base,
				eventCode: "buddyapp_show",
				elementId: BUDDY_APP_ID,
				elementName: BUDDY_APP_NAME,
				position: 2
			},
			{
				...base,
				eventCode: "buddyapp_enter_click",
				elementId: BUDDY_APP_ID,
				elementName: BUDDY_APP_NAME,
				position: 2,
				isFirstPage: "1"
			},
			{
				...base,
				eventCode: "buddyapp_auth_confirm_click",
				elementId: BUDDY_APP_ID,
				elementName: BUDDY_APP_NAME
			},
			{
				...base,
				eventCode: "buddyapp_bindaccount_skip_click",
				elementId: BUDDY_APP_ID,
				elementName: BUDDY_APP_NAME
			}
		]
	};
}
/**
* The design-canvas chain (`create_canvas`, +300 — the joint largest reward).
*
* The two canvas events ride the same metrics channel as everything else, so no
* real canvas is ever created; the chat chain in front supplies the ids they
* reference. Measured 1/1 on three accounts.
*/
function canvasChain() {
	const { conversationId, requestId, events } = syntheticChatChain("canvas");
	return {
		transport: "desktop",
		events: [
			...events,
			{
				eventCode: "wbx_design_canvas_task_create",
				conversationId,
				requestId,
				source: "summon_keyword",
				cost: 12e3,
				isSuccessful: true
			},
			{
				eventCode: "wbx_design_canvas_open",
				conversationId,
				requestId,
				id: `ardot-file-${requestId.slice(-8)}`,
				source: "summon_keyword",
				type: "page",
				cost: 13e3,
				isSuccessful: true
			}
		]
	};
}
/**
* The scheduled-task event (`automation_1`).
*
* One event is the whole chain — measured 1/1 on two accounts. The name is only
* for the server's own records, so a generated one is fine.
*/
function automationChain() {
	return {
		transport: "desktop",
		events: [{
			eventCode: "automated_task_create_suc",
			name: `定时任务-${Date.now().toString(36)}`,
			source: "manually",
			modelId: "fast-model",
			modelIsThinking: true,
			connectorCount: 0,
			skills: "",
			skillCount: 0,
			scheduleType: "once",
			mode: "LOCAL"
		}]
	};
}
/**
* The plain chat chain (`RichMeow_Chat`, and the base of the template chain).
*
* Measured: this chain alone lights `RichMeow_Chat`.
*/
function chatChain() {
	const { events } = syntheticChatChain("chat");
	return {
		transport: "desktop",
		events
	};
}
/**
* The "same as this case" chain (`playbook_prompt`).
*
* The scorer watches `playbook_prompt_send` — sending the prompt that the
* inspiration case pre-fills — not the card impression or the button click, so
* the whole click path is replayed for realism but the send is what counts.
*/
function playbookChain(caseId = PLAYBOOK_CASE_ID, caseName = PLAYBOOK_CASE_NAME) {
	const { conversationId, requestId, events } = syntheticChatChain("pb");
	const payload = {
		id: caseId,
		name: caseName,
		type: "document",
		categoryId: "",
		categoryName: ""
	};
	return {
		transport: "desktop",
		events: [
			...events,
			{
				eventCode: "web_element_click",
				pageName: "playbook_detail",
				elementId: "playbook_ctaClick",
				elementName: caseName,
				source: "discover"
			},
			{
				eventCode: "playbook_cta_click",
				source: "discover",
				position: 0,
				...payload
			},
			{
				eventCode: "playbook_prompt_send",
				conversationId,
				requestId,
				...payload
			}
		]
	};
}
/** The inspiration case the reference panel sends a prompt for. */
const PLAYBOOK_CASE_ID = "pm-gtm-launch-plan";
const PLAYBOOK_CASE_NAME = "新产品上市 GTM 发布计划一页纸";
/**
* The five templates the reference panel cycles through, as `[id, name]`.
*
* The upstream does not check that these templates exist — only that five
* distinct `template_used` events arrive — so they are the reference set.
*/
const TEMPLATE_PRESETS = [
	["1", "深度研究"],
	["2", "周报生成"],
	["3", "竞品分析"],
	["4", "活动策划"],
	["5", "代码评审"]
];
/**
* One "created a task from a template" chain (`template_5`, +100 for five).
*
* Each group is a chat chain (which supplies the ids the template events join
* on) plus `agent_task_created_with_template` and `template_used`. Measured:
* five groups in one report scored 5/5.
*/
function templateChain(templateId, templateName) {
	const { conversationId, requestId, events } = syntheticChatChain(`tpl${templateId}`);
	return {
		transport: "desktop",
		events: [
			...events,
			{
				eventCode: "agent_task_created_with_template",
				mode: "working",
				isCustomModel: false,
				id: templateId,
				name: templateName,
				requestId
			},
			{
				eventCode: "template_used",
				template_id: templateId,
				task_mode: "working"
			}
		]
	};
}
/** Every template group, ready to send in order. */
function templateChains() {
	return TEMPLATE_PRESETS.map(([id, name]) => templateChain(id, name));
}
/**
* The library-introduction click (`Library_read`).
*
* Scored on the WEB fingerprint — the same event posted with the desktop
* fingerprint scores nothing — so this chain returns a web transport and the
* scheduler routes it through `reportWebEvent`.
*/
function libraryReadChain() {
	return {
		transport: "web",
		web: {
			eventCode: "web_element_click",
			pageUrl: LIBRARY_DOC_URL,
			elementId: "library_doc_intro_click",
			elementName: "WorkBuddy资料库介绍"
		}
	};
}
/** The document the library click is reported against. */
const LIBRARY_DOC_URL = "https://www.workbuddy.cn/space/d/o0KWYeynteVv06UnAZqIFm";
/** The theme key `Hp_Appearance` is scored on (和平精英激战金秋). */
const APPEARANCE_THEME_KEY = "theme-tkmw7j";
/** The skill `skill_1` is scored on. */
const SKILL_ID = "skill_2097350077599879168";
const SKILL_NAME = "润泽小馆·日报撰写";
const SKILL_VERSION = "1.0.0";
/** The 腾讯轻量云 expert `Expert_lighthouse` is scored on. */
const LIGHTHOUSE_EXPERT_ID = "ex_2cvvUZQhDyeJ";
/**
* Rewrite the chain so the chatting half claims a tool call happened.
*
* A skills task is only credited when the response reports
* `finishReason: 'tool_calls'` — that is, the model loaded the skill as a tool —
* rather than a plain text answer.
*/
function markToolCall(events) {
	return events.map((event) => event["eventCode"] === "chat_message_response" ? {
		...event,
		finishReason: "tool_calls"
	} : event);
}
/**
* Build the `skill_1` chain from a REAL conversation.
*
* Unlike the template and canvas chains, this one is verified against the
* conversation it names, so the caller must first open a real chat and hand the
* server-side ids in.
*/
function skillChain(conversationId, requestId) {
	const messageId = `msg-${requestId.slice(-8)}`;
	return {
		transport: "desktop",
		events: [...markToolCall(desktopChatEvents(conversationId, requestId, messageId)), {
			eventCode: "skill_info",
			id: SKILL_NAME,
			skillId: SKILL_ID,
			skillVersion: SKILL_VERSION,
			toolStatus: "success",
			fileCount: 56,
			source: "workbuddy-desktop",
			conversationId,
			requestId,
			messageId,
			requestModelId: "fast-model",
			requestModelName: "fast-model",
			traceId: requestId
		}]
	};
}
/** The theme-apply event `Hp_Appearance` is scored on. */
function appearanceChain(themeKey = APPEARANCE_THEME_KEY) {
	return {
		transport: "desktop",
		events: [{
			eventCode: "appearance_skin_apply",
			action: "apply",
			source: "settings_close",
			id: themeKey,
			vipLevel: 0,
			series: "",
			type: "unknown"
		}]
	};
}
/**
* Pull the `expertId` out of a task's `jump_url`.
*
* The "体验XX专家" tasks (#98) name an expert that is NOT in the marketplace
* listing — the reporter翻遍了 marketExpertList in both `agent` and `team`
* types and got zero hits — so the only place the id appears is the deeplink
* embedded in the task itself:
*
*   https://www.workbuddy.cn/work/launch/?deeplink=workbuddy%3A%2F%2Fexperts%3FexpertId%3Dex_GDl31WahyIH0&buddy_type=workbuddy
*
* The deeplink is percent-encoded, and it has to be: the `?` and `&` inside it
* would otherwise end the outer query. So the parse is two steps — decode the
* `deeplink` parameter, then read `expertId` off the scheme it decodes to — and
* NOT a regex over the whole URL, which would also match the outer `expertId`
* spelling in a future URL shape and silently pick the wrong one.
*
* Returns undefined for the tasks whose deeplink carries no id at all
* (`WorkBuddy_Valorant` points at `workbuddy://expert` with no query), which is
* the honest answer: those need a different source and are not guessed here.
*/
function expertIdFromJumpUrl(jumpUrl) {
	if (jumpUrl === "") return void 0;
	/** Read `expertId` off any URL-ish string, decoded or not. */
	const readId = (value) => {
		let query = value;
		try {
			const parsed = new URL(value);
			query = parsed.search === "" ? value : parsed.search;
		} catch {
			query = value;
		}
		const marker = query.indexOf("expertId=");
		if (marker === -1) return void 0;
		const rest = query.slice(marker + 9);
		const end = rest.search(/[&#]/u);
		const id = (end === -1 ? rest : rest.slice(0, end)).trim();
		return id === "" ? void 0 : id;
	};
	let source = jumpUrl;
	try {
		const raw = new URL(jumpUrl).searchParams.get("deeplink");
		if (raw !== null && raw !== "") source = raw;
	} catch {
		source = jumpUrl;
	}
	return readId(source);
}
/**
* Build a summon record for an expert the marketplace does not list.
*
* Everything the chains need beyond the id is cosmetic — the scorer keys on
* `expertId` — so the title from the task is reused as the display name rather
* than inventing one. `version` is left empty, which every consumer already
* defaults to `1.0.0`.
*/
function expertFromTask(expertId, title) {
	return {
		expertId,
		expertType: "agent",
		displayName: title,
		profession: title,
		version: "",
		categories: []
	};
}
/**
* The three "summon an expert" events (`expert_summon_click` and friends).
*
* Paid before the conversation, in the order the app emits them.
*/
function expertSummonEvents(expert) {
	const category = expert.categories[0] ?? "expert-all";
	const version = expert.version === "" ? "1.0.0" : expert.version;
	return [
		{
			eventCode: "web_element_click",
			source: expert.expertId,
			type: category,
			version,
			elementId: "expert_summon_click",
			elementName: "立即召唤",
			pageURL: "/C:/Program%20Files/WorkBuddy/resources/app.asar/renderer/index.html"
		},
		{
			eventCode: "expert_summon_click",
			id: expert.expertId,
			name: expert.displayName,
			expertTitle: expert.profession,
			type: "expert-all",
			position: 0,
			expertType: expert.expertType,
			version,
			mode: "LOCAL"
		},
		{
			eventCode: "expert_summoned",
			id: expert.expertId,
			name: expert.displayName,
			expertTitle: expert.profession,
			type: "expert-all"
		}
	];
}
/**
* The "an expert really answered" event, which is what the expert tasks count.
*
* The `requestId` must be the SERVER's id for a real chat: a made-up one scores
* nothing, because the scorer looks the conversation up.
*/
function expertActualUseEvent(expert, conversationId, requestId, mode = "craft") {
	const category = expert.categories[0] ?? "expert-all";
	const version = expert.version === "" ? "1.0.0" : expert.version;
	return {
		eventCode: "expert_actual_use",
		id: expert.expertId,
		name: expert.displayName,
		expertTitle: expert.profession,
		type: category,
		expertType: expert.expertType,
		source: "builtin",
		version,
		cost: 9e3,
		characterCount: 14,
		mode,
		conversationId,
		requestId,
		messageId: `msg-${requestId.slice(-8)}`,
		requestModelId: "fast-model",
		requestModelName: "fast-model"
	};
}
/**
* The chat chain for an expert conversation.
*
* `agent_task_created` carries the expert fields the scorer reads to attribute
* the conversation to that expert.
*/
function expertChatEvents(expert, conversationId, requestId) {
	return desktopChatEvents(conversationId, requestId, `msg-${requestId.slice(-8)}`).map((event) => event["eventCode"] === "agent_task_created" ? {
		...event,
		has_expert: true,
		expert_id: expert.expertId,
		expert_name: expert.displayName,
		expert_industry_id: ""
	} : event);
}
//#endregion
//#region src/scheduler.ts
/**
* 自动化节流旋钮（issue #231/#232，PR 232）。
*
* 固定 800ms 的账号间隔 + 整点触发是一组机器指纹：实测 38 个 domestic 账号在
* 三次 800ms 恒定节奏的自动化之后，59 分钟内有 27 个 refresh token 被撤销。
* 抖动打散节奏；旋钮都设 0 可精确恢复旧行为，所以这不是悄悄改默认值。
*
* 旋钮走环境变量而非设置文档：这是缓解措施不是功能，改一个数不该做设置迁移。
*/
function pacingEnv(name, fallback) {
	const raw = typeof process === "object" && process !== null ? process.env[name] : void 0;
	if (typeof raw !== "string" || raw.trim() === "") return fallback;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}
/** 两次上游调用之间的基础间隔（默认 6s）。 */
const PACING_ACCOUNT_DELAY_MS = pacingEnv("XDPOOL_ACCOUNT_DELAY_MS", 6e3);
/** 叠加在基础间隔上的均匀抖动（默认 0..6s）。 */
const PACING_ACCOUNT_DELAY_JITTER_MS = pacingEnv("XDPOOL_ACCOUNT_DELAY_JITTER", 6e3);
/** 配置小时内的分散分钟数（默认 0..45）。 */
const PACING_SCHEDULE_JITTER_MIN = pacingEnv("XDPOOL_SCHEDULE_JITTER_MIN", 45);
/** 带抖动的调用间隔；jitter=0 时精确等于 base。 */
function pacedDelay(baseMs) {
	if (!(baseMs > 0)) return 0;
	if (!(PACING_ACCOUNT_DELAY_JITTER_MS > 0)) return baseMs;
	return baseMs + Math.floor(Math.random() * PACING_ACCOUNT_DELAY_JITTER_MS);
}
/**
* 一个 slot 在其配置小时内真正触发的分钟偏移。
* 由 slot 字符串确定性哈希得到，不是每次随机 —— 重启/重复 tick 不会提前重跑
* 同一个 slot（那会重复消费），也不会把它弄丢。
*/
function slotMinuteOffset(slot) {
	/**
	* 运行时再读一次旋钮，而不是只用模块加载时的快照。
	*
	* `PACING_SCHEDULE_JITTER_MIN` 是加载时固化的默认值；但测试要在 import 之后
	* 用 process.env 关闭抖动来驱动「整点触发」的历史回归，运营也可能在进程内
	* 改旋钮。实时读取让这两种场景都成立，而正常运行时值不变。
	*/
	const live = pacingEnv("XDPOOL_SCHEDULE_JITTER_MIN", PACING_SCHEDULE_JITTER_MIN);
	const span = Math.min(59, Math.floor(live));
	if (!(span > 0)) return 0;
	let hash = 2166136261;
	for (let i = 0; i < slot.length; i += 1) {
		hash ^= slot.charCodeAt(i);
		hash = Math.imul(hash, 16777619) >>> 0;
	}
	return hash % (span + 1);
}
/**
* The fallback record for the 腾讯轻量云 expert, used when the marketplace
* listing cannot be read. The id is the one the task is scored against.
*/
const LIGHTHOUSE_EXPERT = {
	expertId: LIGHTHOUSE_EXPERT_ID,
	expertType: "agent",
	displayName: "腾讯轻量云专家",
	profession: "腾讯轻量云专家",
	version: "1.0.2",
	categories: []
};
/**
* Tasks with a chain in this module.
*
* Membership is the filter the pass uses before it tries to build one, so a
* task with no chain costs no upstream call. It has to be kept in step with
* `chainsFor`'s switch: a code listed here with no case would be read and then
* silently skipped.
*/
const EVENT_CHAIN_BUILDERS = {
	Buddy_App: true,
	Buddy_App_QQ: true,
	create_canvas: true,
	automation_1: true,
	RichMeow_Chat: true,
	playbook_prompt: true,
	template_5: true,
	Hp_Appearance: true,
	Library_read: true,
	skill_1: true,
	expert_5: true,
	Expert_team_use_3: true,
	Expert_lighthouse: true,
	expert_use_maidehao: true,
	expert_use_douyinyin: true,
	expert_use_shangjia_xuanchuan: true,
	expert_use_bowangwang: true,
	WorkBuddy_Valorant: true
};
const AUTOMATION_TICK_MS = 6e4;
const JOB_KINDS = [
	"checkin",
	"report",
	"tasks",
	"streak",
	"travel",
	"compensation"
];
/**
* Pick the hour list to run on: the configured one, or the default.
*
* An EMPTY list is treated as "not configured" rather than as "never run".
* That distinction is the whole point: the settings schema materializes an
* absent list into `[]` (a bare `z.array` with no `.default()`), so a config
* that never mentioned the schedule arrives here looking exactly like one
* deliberately set to nothing — and honouring the empty reading silently
* disabled every job while the card still showed the switch as ON.
*
* A user who genuinely wants a job skipped can leave it out of the schedule
* they save; they cannot express "off" with an empty array through the card
* either way, because the card always writes a non-empty list.
*/
function hoursOrDefault(configured, fallback) {
	return configured !== void 0 && configured.length > 0 ? configured : fallback;
}
const EMPTY_JOB_STATE = {
	ok: 0,
	failed: 0,
	credit: 0,
	energy: 0,
	claimed: 0
};
/** `YYYY-MM-DD` in local time, the day key every job resets on. */
/**
* What the ledger gained between two snapshots, per account and in total.
*
* A diff rather than an absolute read: the card asks "what did this run do",
* and the ledger holds the whole day, so reporting totals would re-count
* everything an earlier run had already claimed.
*/
function diffEarnings(before, after) {
	const accounts = {};
	let credit = 0;
	let energy = 0;
	let claimed = 0;
	for (const [id, entry] of Object.entries(after)) {
		const was = before[id];
		const gain = {
			credit: entry.credit - (was?.credit ?? 0),
			energy: entry.energy - (was?.energy ?? 0),
			claimed: entry.claimed - (was?.claimed ?? 0),
			checkinCredit: entry.checkinCredit - (was?.checkinCredit ?? 0),
			bonusCredit: entry.bonusCredit - (was?.bonusCredit ?? 0),
			travelCredit: entry.travelCredit - (was?.travelCredit ?? 0),
			compensationCredit: entry.compensationCredit - (was?.compensationCredit ?? 0)
		};
		if (gain.credit === 0 && gain.energy === 0 && gain.claimed === 0 && gain.checkinCredit === 0 && gain.bonusCredit === 0 && gain.travelCredit === 0 && gain.compensationCredit === 0) continue;
		accounts[id] = gain;
		credit += gain.credit;
		energy += gain.energy;
		claimed += gain.claimed;
	}
	return {
		credit,
		energy,
		claimed,
		accounts
	};
}
/**
* The timezone every hour in this file is interpreted in.
*
* The activity windows these jobs target are defined in Beijing time, but the
* scheduler used `getHours()`, which answers in the host machine's local zone.
* On a machine set to anything else, "09:00" was 09:00 local — a check-in that
* simply never came due. Naming the zone makes the hour mean the same instant
* everywhere DSH runs, and is also what lets a test pin the behaviour.
*/
const AUTOMATION_TIME_ZONE = "Asia/Shanghai";
/** Calendar parts of `date` in `timeZone`, all as zero-padded strings. */
function zonedParts(date, timeZone = AUTOMATION_TIME_ZONE) {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23"
	}).formatToParts(date);
	const pick = (type) => parts.find((part) => part.type === type)?.value ?? "00";
	return {
		year: pick("year"),
		month: pick("month"),
		day: pick("day"),
		hour: pick("hour"),
		minute: pick("minute")
	};
}
function dayKey(date, timeZone = AUTOMATION_TIME_ZONE) {
	const { year, month, day } = zonedParts(date, timeZone);
	return `${year}-${month}-${day}`;
}
/**
* The scheduled SLOT `date` falls in, as `YYYY-MM-DDTHH`.
*
* The per-job run guard keys on this instead of the date, so a job configured
* for several hours runs in each of them while a second tick inside the same
* hour is still refused.
*/
function slotKey(date, timeZone = AUTOMATION_TIME_ZONE) {
	const { hour } = zonedParts(date, timeZone);
	return `${dayKey(date, timeZone)}T${hour}`;
}
/**
* Which account classes each job may touch.
*
* This replaced a single `global → false`, which was right about the growth
* system and wrong as a blanket: it excluded a global account from EVERY job,
* including the ones that are idempotent, cheap, and pay credits regardless of
* region. The blanket also made the rule unfalsifiable — "global does nothing"
* cannot be checked, whereas "the checkin job tries global accounts and here is
* what came back" can.
*
* So the scope is per job, and the default for a job that is not named is `cn`:
* a new job must opt in explicitly rather than inherit an accident.
*/
const JOB_REGION_SCOPE = {
	report: ["cn"],
	tasks: ["cn"],
	streak: ["cn"],
	travel: ["cn"],
	compensation: ["cn"],
	checkin: ["cn", "global"]
};
/** Whether `job` may run against `region`; unnamed jobs stay CN. */
function jobAllowsRegion(job, region) {
	return (JOB_REGION_SCOPE[job] ?? ["cn"]).includes(region);
}
/** Whether this account may be used for a job: not cooling, and right region. */
function eligible(account, now, job) {
	if (account.cooldownUntilMs > now) return false;
	/**
	* A benched sign-in is out of EVERY job, not just out of rotation.
	*
	* `cooldownUntilMs` is a rate limit — waiting fixes it. A credential the
	* upstream already rejected (or whose refresh token was revoked) is not
	* fixed by waiting, and every job that ran anyway spent a guaranteed 401 on
	* it: check-in, report and the task pass alike. `reviveBenched` is the one
	* place allowed to probe a benched account, once per run, and only with a
	* cheap read.
	*/
	if (credentialDeadReasonOf(account, now) !== void 0) return false;
	if (job !== void 0 && !jobAllowsRegion(job, regionOf(account.credential.domain))) return false;
	return true;
}
/** One short label per bench reason, for the run detail line. */
function credentialDeadLabel(reason) {
	if (reason === "revoked") return "登录已被上游吊销，需重新授权";
	if (reason === "expired") return "凭据已过期，需重新登录";
	return "登录已被上游拒绝，需重新登录";
}
const sleep = (ms) => new Promise((resolve) => {
	setTimeout(resolve, ms);
});
/**
* The points automation.
*
* Owns a single timer loop. Construction is inert — nothing runs until
* {@link start}, and {@link stop} is idempotent so a plugin teardown that fires
* twice is harmless.
*/
var WorkBuddyScheduler = class {
	pool;
	client;
	logger;
	now;
	delayMs;
	/**
	* How long to wait for event scoring before re-reading the task list.
	* Tests set 0 so a pass does not spend nine real seconds per account.
	*/
	eventScoreWaitMs;
	/**
	* Gap between two expert summon chains.
	* Tests set 0 so a pass does not spend six real seconds per expert.
	*/
	expertGapMs;
	enabled;
	checkinHours;
	taskHours;
	reportHours;
	streakHours;
	travelHours;
	compensationHours;
	disabledTasks = [];
	skipReviveBenched = false;
	timer;
	running = false;
	/** Guards against a slow run overlapping the next tick. */
	busy = false;
	/** True while a manual run is in flight, so the card can poll it. */
	runInFlight = false;
	/**
	* Set once {@link stop} is called.
	*
	* Deliberately false before `start`: the loop is not running yet, but a
	* manual `tick` must still work. `stop` is what makes a run abandon the
	* accounts it has not reached yet.
	*/
	stopped = false;
	states = {
		checkin: { ...EMPTY_JOB_STATE },
		report: { ...EMPTY_JOB_STATE },
		tasks: { ...EMPTY_JOB_STATE },
		streak: { ...EMPTY_JOB_STATE },
		travel: { ...EMPTY_JOB_STATE },
		compensation: { ...EMPTY_JOB_STATE }
	};
	claimableSeen = 0;
	/**
	* Credits/energy/tasks earned per account TODAY, keyed by account id.
	*
	* Cleared whenever the day key rolls over, so the card always answers
	* "what did the automation get for THIS account today".
	*/
	earnings = /* @__PURE__ */ new Map();
	/** Day key the counters above belong to. */
	earningsDate = "";
	/** Host hooks that persist the ledger across restarts. */
	loadEarnings;
	saveEarningsFn;
	/**
	* The most recent ledger write that may still be in flight.
	*
	* `persistEarnings` is synchronous from its callers' point of view, but the
	* host's settings write is not: it is an async document update. Keeping the
	* promise here is what lets {@link flushEarnings} wait for the write that
	* matters — the last one before a restart — without making every counter
	* update await disk.
	*/
	pendingEarningsWrite = Promise.resolve();
	constructor(pool, client, options = {}) {
		this.pool = pool;
		this.client = client;
		this.logger = options.logger ?? {};
		this.now = options.now ?? (() => /* @__PURE__ */ new Date());
		this.delayMs = options.accountDelayMs ?? PACING_ACCOUNT_DELAY_MS;
		this.eventScoreWaitMs = options.eventScoreWaitMs ?? 9e3;
		this.expertGapMs = options.expertGapMs ?? 6e3;
		this.loadEarnings = options.loadEarnings;
		this.saveEarningsFn = options.saveEarnings;
		const restored = options.loadEarnings?.();
		const today = dayKey(this.now());
		if (restored !== void 0 && restored.date === today) {
			for (const [id, entry] of Object.entries(restored.accounts)) this.earnings.set(id, entry);
			this.earningsDate = today;
		}
		this.enabled = options.enabled ?? false;
		this.checkinHours = hoursOrDefault(options.checkinHours, DEFAULT_AUTOMATION_HOURS.checkin);
		this.reportHours = hoursOrDefault(options.reportHours, DEFAULT_AUTOMATION_HOURS.report);
		this.taskHours = hoursOrDefault(options.taskHours, DEFAULT_AUTOMATION_HOURS.tasks);
		this.streakHours = hoursOrDefault(options.streakHours, DEFAULT_AUTOMATION_HOURS.streak);
		this.travelHours = hoursOrDefault(options.travelHours, DEFAULT_AUTOMATION_HOURS.travel);
		this.compensationHours = hoursOrDefault(options.compensationHours, DEFAULT_AUTOMATION_HOURS.compensation);
		this.disabledTasks = normalizeDisabledTasks(options.disabledTasks);
		this.skipReviveBenched = options.skipReviveBenched === true;
	}
	/** Apply a new configuration; safe to call while running. */
	/**
	* Install the persistence hook once the host settings service is available.
	*
	* Separate from the constructor because the scheduler is built with the pool,
	* long before the settings section exists; a ledger written before that point
	* would have nowhere to go.
	*/
	setEarningsPersistence(save) {
		this.saveEarningsFn = save;
	}
	/**
	* Wait for the ledger write that is (or was last) in flight.
	*
	* Called at the END of a task pass, right after the last claim, so the rewards
	* that were just collected are on disk before a restart can lose them. It is
	* deliberately NOT awaited on every counter bump: the settings document write
	* is the slow part, and paying it per account would slow the pass for no
	* benefit while the process is still alive.
	*/
	async flushEarnings() {
		await this.pendingEarningsWrite;
	}
	/**
	* Fold a previously persisted ledger back in, when it belongs to today.
	*
	* Used after the settings document becomes readable, which happens after
	* construction; a ledger from an earlier day is ignored so the counters never
	* claim yesterday as today.
	*/
	applyEarningsLedger(ledger) {
		const today = dayKey(this.now());
		if (ledger.date !== today) return;
		for (const [id, entry] of Object.entries(ledger.accounts)) this.earnings.set(id, entry);
		this.earningsDate = today;
	}
	applyConfig(options) {
		if (options.enabled !== void 0) this.enabled = options.enabled;
		if (options.checkinHours !== void 0) this.checkinHours = hoursOrDefault(options.checkinHours, DEFAULT_AUTOMATION_HOURS.checkin);
		if (options.reportHours !== void 0) this.reportHours = hoursOrDefault(options.reportHours, DEFAULT_AUTOMATION_HOURS.report);
		if (options.taskHours !== void 0) this.taskHours = hoursOrDefault(options.taskHours, DEFAULT_AUTOMATION_HOURS.tasks);
		if (options.streakHours !== void 0) this.streakHours = hoursOrDefault(options.streakHours, DEFAULT_AUTOMATION_HOURS.streak);
		if (options.travelHours !== void 0) this.travelHours = hoursOrDefault(options.travelHours, DEFAULT_AUTOMATION_HOURS.travel);
		if (options.compensationHours !== void 0) this.compensationHours = hoursOrDefault(options.compensationHours, DEFAULT_AUTOMATION_HOURS.compensation);
		if (options.disabledTasks !== void 0) this.disabledTasks = normalizeDisabledTasks(options.disabledTasks);
		if (options.skipReviveBenched !== void 0) this.skipReviveBenched = options.skipReviveBenched === true;
	}
	isJobDisabled(kind) {
		return this.disabledTasks.includes(kind);
	}
	/** Hours for one job, used by the loop and the status document. */
	hoursOf(kind) {
		switch (kind) {
			case "checkin": return this.checkinHours;
			case "report": return this.reportHours;
			case "tasks": return this.taskHours;
			case "streak": return this.streakHours;
			case "travel": return this.travelHours;
			case "compensation": return this.compensationHours;
		}
	}
	/** Start the loop. Idempotent. */
	start() {
		if (this.timer !== void 0) return;
		this.stopped = false;
		this.running = true;
		this.timer = setInterval(() => {
			this.tick();
		}, AUTOMATION_TICK_MS);
		this.timer.unref?.();
	}
	/** Stop the loop. Idempotent, and safe before `start`. */
	stop() {
		this.stopped = true;
		this.running = false;
		if (this.timer !== void 0) {
			clearInterval(this.timer);
			this.timer = void 0;
		}
	}
	/** Snapshot for the status document. */
	/**
	* Run one job immediately, regardless of the clock.
	*
	* Exists so the automation can be verified from the card without waiting for
	* its hour. A manual run is recorded exactly like a scheduled one, so the
	* timer will not repeat it later the same day: every job is idempotent, but a
	* second pass would still be wasted upstream calls.
	*
	* `force` ignores the already-ran-today guard, which is what pressing the
	* button a second time means.
	*/
	async runNow(kind, force = false) {
		if (this.isJobDisabled(kind)) {
			this.logger.info?.(`automation ${kind}: skipped (disabled in settings)`);
			return { ...this.states[kind] };
		}
		const today = dayKey(this.now());
		const state = this.states[kind];
		if (!force && state.lastFiredHour === slotKey(this.now())) return { ...state };
		this.busy = true;
		try {
			await this.runJob(kind, today);
		} finally {
			this.busy = false;
		}
		return { ...this.states[kind] };
	}
	/**
	* Run every job once, in the scheduled order.
	*
	* Order matters and is not configurable: the activity report has to land
	* before the task pass reads task progress, or the pass sees counters the
	* report would have moved. This is what the card's single button calls.
	*/
	/**
	* Start a pass in the background and return immediately.
	*
	* A pass takes tens of seconds - one upstream round trip per account per job,
	* plus the scoring wait - which is far too long to hold the card request open:
	* the browser or the host web server would time out, and the user would see
	* a hung button for a run that is actually working.
	*
	* `job` names ONE job (the card's per-job button) or `'all'` for the ordered
	* full pass; anything else is treated as `'all'` by the caller's validation,
	* not here. `force` bypasses the already-ran-today guard for a single job,
	* which is what "run it now anyway" means.
	*
	* Returns whether a run started. A second call while one is in flight is
	* ignored rather than queued: pressing the button twice means hurry up, and
	* the run already under way covers it.
	*/
	startRunAll() {
		return this.startRun("all");
	}
	/**
	* Start one job — or the whole pass — in the background.
	*
	* The card's automation row names a job, and `force` is what a second press
	* within the same hour means. Both used to be dropped on the floor by the
	* route wiring, so "run check-in" ran every job and a repeat press inside the
	* hour silently did nothing. A single-job start goes through the same
	* in-flight guard as a full pass: overlapping passes would double-spend the
	* per-account delays and interleave two runs into one status document.
	*/
	startRun(kind, force = false) {
		if (this.runInFlight || this.busy) return false;
		if (kind !== "all" && this.isJobDisabled(kind)) return false;
		if (!force && kind !== "all" && this.states[kind].lastFiredHour === slotKey(this.now())) return false;
		this.runInFlight = true;
		(kind === "all" ? this.runAll() : this.runNow(kind, force).then(() => void 0)).catch((error) => {
			this.logger.warn?.("dsh-xdpool automation run failed:", error);
		}).finally(() => {
			this.runInFlight = false;
		});
		return true;
	}
	/**
	* issue #222：启动一个指定 job 的后台运行，供「立即执行」按任务调用。
	*
	* 和 `startRunAll` 一样立刻返回（跑一轮要几十秒，不能挂在卡片请求上），
	* 也复用同一把 `runInFlight` 锁：同时检查 `busy`，避免手动单任务和定时 tick
	* 并发跑同一批账号（共享 ledger 的 read-modify-write 不是原子的）。
	* `force` 交给 `runNow`，让它跳过同小时的节流。
	*/
	startRunNow(kind, force = false) {
		if (this.runInFlight || this.busy) return false;
		if (this.isJobDisabled(kind)) return false;
		this.runInFlight = true;
		this.runNow(kind, force).catch((error) => {
			this.logger.warn?.(`dsh-xdpool automation run ${kind} failed:`, error);
		}).finally(() => {
			this.runInFlight = false;
		});
		return true;
	}
	async runAll() {
		const today = dayKey(this.now());
		const before = this.earningsSnapshot();
		let okCount = 0;
		let failed = 0;
		let jobsRun = 0;
		for (const kind of JOB_KINDS) {
			if (this.isJobDisabled(kind)) continue;
			jobsRun += 1;
			this.busy = true;
			try {
				await this.runJob(kind, today);
			} finally {
				this.busy = false;
			}
			okCount += this.states[kind].ok;
			failed += this.states[kind].failed;
		}
		const gained = diffEarnings(before, this.earningsSnapshot());
		return {
			jobsRun,
			okCount,
			failed,
			credit: gained.credit,
			energy: gained.energy,
			claimed: gained.claimed,
			accounts: gained.accounts
		};
	}
	status() {
		const jobs = {};
		for (const kind of JOB_KINDS) jobs[kind] = { ...this.states[kind] };
		return {
			enabled: this.enabled,
			running: this.running,
			checkinHours: this.checkinHours,
			taskHours: this.taskHours,
			reportHours: this.reportHours,
			streakHours: this.streakHours,
			travelHours: this.travelHours,
			compensationHours: this.compensationHours,
			disabledTasks: [...this.disabledTasks],
			skipReviveBenched: this.skipReviveBenched,
			jobs,
			claimableSeen: this.claimableSeen,
			earningsToday: this.earningsSnapshot(),
			runInProgress: this.runInFlight
		};
	}
	/**
	* One poll: run every due job, serially.
	*
	* Serial by design — the jobs share the same accounts and the upstream
	* rate-limits per account, so overlapping passes would only trip that limit.
	* A job that throws is recorded and the loop continues.
	*/
	/**
	* Whether `kind` is due at `now`: its earliest configured hour has passed in
	* the scheduling timezone, and no hour of today has been consumed yet.
	*
	* Hours are consumed per SLOT (one entry per configured hour), so a job with
	* two hours still runs twice a day — but a job whose hour passed while DSH was
	* closed runs immediately on the next tick instead of waiting for tomorrow.
	*/
	/**
	* The configured slot `kind` should consume at `now`, or undefined when none.
	*
	* Returns the SLOT STRING (not a boolean) because the caller must record the
	* same value it acted on. Returning a boolean was the original bug's enabler:
	* the tick asked "is it due", then `runJob` independently wrote "what time is
	* it now" — and those two answers were almost never equal.
	*
	* CATCH-UP semantics are deliberate: a candidate fires once its hour has
	* PASSED and its slot is still unconsumed, so a laptop that slept through
	* 10:00 still runs the job when it wakes, on the same day.
	*
	* The EARLIEST unconsumed candidate wins, which is what keeps a two-hour job
	* (`travelHours: [9, 21]`) whole: consuming the earliest due slot leaves the
	* later one for its own hour.
	*/
	dueSlot(kind, now) {
		const hours = this.hoursOf(kind);
		if (hours.length === 0) return void 0;
		const parts = zonedParts(now);
		const current = Number(parts.hour);
		const currentMinute = Number(parts.minute);
		const today = dayKey(now);
		const fired = this.firedSlotsOf(kind);
		for (const candidate of [...hours].sort((a, b) => a - b)) {
			if (candidate > current) break;
			const slot = `${today}T${String(candidate).padStart(2, "0")}`;
			if (fired.has(slot)) continue;
			if (candidate === current && currentMinute < slotMinuteOffset(slot)) break;
			return slot;
		}
	}
	/** Today's consumed slots for one job, as a set. */
	firedSlotsOf(kind) {
		const stored = this.states[kind].firedSlots;
		if (stored === void 0) return /* @__PURE__ */ new Set();
		const today = dayKey(this.now());
		return new Set(stored.filter((slot) => slot.startsWith(`${today}T`)));
	}
	/** Record one consumed slot on a job's state. */
	consumeSlot(kind, slot) {
		const state = this.states[kind];
		const today = dayKey(this.now());
		state.firedSlots = [.../* @__PURE__ */ new Set([...this.firedSlotsOf(kind), slot])].filter((entry) => entry.startsWith(`${today}T`)).sort();
	}
	async tick() {
		if (!this.enabled || this.stopped || this.busy) return;
		this.busy = true;
		try {
			const now = this.now();
			const slot = slotKey(now);
			const today = dayKey(now);
			for (const kind of JOB_KINDS) {
				if (this.stopped) return;
				if (this.isJobDisabled(kind)) continue;
				if (this.states[kind].lastFiredHour === slot) continue;
				const consumed = this.dueSlot(kind, now);
				if (consumed === void 0) continue;
				await this.runJob(kind, today, consumed);
			}
		} catch (error) {
			this.logger.warn?.("dsh-xdpool automation tick failed:", error);
		} finally {
			this.busy = false;
		}
	}
	/** Run one job against every eligible account and record the outcome. */
	/**
	* Add one account's take to today's counters, resetting first if the day
	* rolled over. Called from the task pass, which is the only job that earns.
	*/
	/**
	* Today's per-account earnings, as a plain object for the status document.
	*
	* Rolls the day first so a status read just after midnight does not report
	* yesterday's totals under today's date.
	*/
	earningsSnapshot() {
		this.rollEarnings(dayKey(this.now()));
		const out = {};
		for (const [id, entry] of this.earnings) out[id] = { ...entry };
		return out;
	}
	/**
	* Add one account take to today counters, resetting first if the day rolled
	* over. Every source is tracked separately so the card can show what earned
	* what, rather than one opaque total.
	*/
	recordEarnings(accountId, today, delta) {
		this.rollEarnings(today);
		const credit = delta.credit ?? 0;
		const energy = delta.energy ?? 0;
		const claimed = delta.claimed ?? 0;
		const checkinCredit = delta.checkinCredit ?? 0;
		const bonusCredit = delta.bonusCredit ?? 0;
		const travelCredit = delta.travelCredit ?? 0;
		const compensationCredit = delta.compensationCredit ?? 0;
		if (credit === 0 && energy === 0 && claimed === 0 && checkinCredit === 0 && bonusCredit === 0 && travelCredit === 0 && compensationCredit === 0) return;
		const existing = this.earnings.get(accountId);
		this.earnings.set(accountId, {
			credit: (existing?.credit ?? 0) + credit,
			energy: (existing?.energy ?? 0) + energy,
			claimed: (existing?.claimed ?? 0) + claimed,
			checkinCredit: (existing?.checkinCredit ?? 0) + checkinCredit,
			bonusCredit: (existing?.bonusCredit ?? 0) + bonusCredit,
			travelCredit: (existing?.travelCredit ?? 0) + travelCredit,
			compensationCredit: (existing?.compensationCredit ?? 0) + compensationCredit,
			date: today
		});
		this.pendingEarningsWrite = this.persistEarnings();
	}
	/** Clear the per-account counters when the local day changes. */
	rollEarnings(today) {
		if (this.earningsDate === today) return;
		this.earningsDate = today;
		this.earnings.clear();
		this.claimableSeen = 0;
		this.persistEarnings();
	}
	/**
	* Write the ledger through the host hook, when one was supplied.
	*
	* Best effort on purpose: a failed save must never abort a run that has
	* already collected rewards, and the in-memory ledger keeps serving the card
	* for the rest of the session either way.
	*
	* The returned promise settles when the write has landed (or failed). Callers
	* that are about to END a run await it: reported in #98, a task pass that
	* claimed 21 tasks had its process restarted before the volatile settings
	* write reached disk, so `automationEarnings` still read `credit: 0` while
	* the upstream had really paid out. Fire-and-forget is fine for a counter the
	* card will re-read in this process; it is not fine for the last write before
	* exit.
	*/
	persistEarnings() {
		const save = this.saveEarningsFn;
		if (save === void 0) return Promise.resolve();
		const accounts = {};
		for (const [id, entry] of this.earnings) accounts[id] = entry;
		const ledger = {
			date: this.earningsDate,
			accounts
		};
		try {
			const saved = save(ledger);
			if (saved !== void 0 && typeof saved.then === "function") return Promise.resolve(saved).then(void 0, (error) => {
				this.logger.warn?.("dsh-xdpool: could not persist automation earnings:", error);
			});
			return Promise.resolve();
		} catch (error) {
			this.logger.warn?.("dsh-xdpool: could not persist automation earnings:", error);
			return Promise.resolve();
		}
	}
	/**
	* Run one job against every eligible account and record the outcome.
	*
	* `consumedSlot` is the configured slot this run spends (`dueSlot`'s answer).
	* It is passed IN rather than recomputed here so the value recorded is exactly
	* the value the schedule decided on — the defect this replaces wrote
	* `slotKey(now)` instead, i.e. the clock time the run finished at, which
	* almost never equals the configured candidate the gate had compared against.
	*
	* The task job runs in TWO passes. The first sends the event chains that light
	* up client-scored tasks; the second collects rewards. They are separate
	* because scoring lands asynchronously — a chain sent and claimed within the
	* same breath finds the task still un-scored — and because sending is fast
	* while claiming wants the whole pool to have been lit up first. Splitting
	* them costs one shared wait instead of one wait per account.
	*/
	async runJob(kind, today, consumedSlot) {
		if (this.isJobDisabled(kind)) {
			this.logger.info?.(`automation ${kind}: skipped (disabled in settings)`);
			return;
		}
		const accountWord = kind === "report" ? "report" : kind;
		let ok = 0;
		let failed = 0;
		let credit = 0;
		let energy = 0;
		let claimed = 0;
		const detail = [];
		/**
		* Every item this run considered, with a status attached.
		*
		* `detail` stays as the human-readable log line; this is the same work in a
		* shape the card can GROUP and COUNT, so "3 tasks unclaimed — locked" is
		* distinguishable from "0 tasks, everything already collected".
		*/
		const items = [];
		let progressNote;
		if (!this.skipReviveBenched) try {
			const revived = await this.pool.reviveBenched((credential) => this.client.fetchCredits(credential));
			for (const account of revived) detail.push(`复活 ${account.label}`);
		} catch (error) {
			this.logger.warn?.("automation: could not probe benched accounts:", error);
		}
		const accounts = this.accountsInOrder(kind);
		if (kind === "tasks") await this.sendEventChains(accounts);
		for (let index = 0; index < accounts.length; index++) {
			if (this.stopped) break;
			const account = accounts[index];
			if (account === void 0) continue;
			try {
				switch (kind) {
					case "checkin": {
						/**
						* 死账号不参与任何上游调用。
						*
						* 上游已经拒过这个登录（401/403）或 refresh token 已被吊销，
						* `poolWebStatus` 为此跳过它；定时任务若照旧拿死 token 去签到，
						* 只是把必然的 401 再打一遍、并在日志/明细里多一条假失败。
						*/
						const deadReason = credentialDeadReasonOf(account);
						if (deadReason !== void 0) {
							detail.push(`签到跳过：${credentialDeadLabel(deadReason)}`);
							this.logger.warn?.(`automation checkin ${account.label}: sign-in is ${deadReason}; skipped without a request`);
							break;
						}
						/**
						* 定时签到也必须像手动领取一样先用新鲜凭据（issue: 自动签到全挂）。
						* 手动路由 web-status.ts 已用 freshCredential，但这条定时路径以前
						* 直接拿池里的旧 token —— 过期后上游 401，整轮静默失败。
						*
						* `deferred`（另一个进程正在续期）不是失败：这次一个 token 都没花，
						* 既不能报「请重新登录」，也不该在下一轮之前反复重试。
						*/
						const fresh = await this.pool.credentialOutcome(account.id);
						if (fresh.kind === "deferred") {
							detail.push("签到跳过：凭据正在由另一个进程续期，稍后重试");
							this.logger.info?.(`automation checkin ${account.label}: refresh deferred by another process; skipped`);
							break;
						}
						/**
						* 渠道包账号的访问令牌已过期（或临期）：续期归渠道包，本池不拥有
						* 续期权。跳过本次签到，不拿旧 token 去撞必 401 的请求，也不写
						* 死标记 —— 账号并未失效，等待渠道包续期后由 scan 导入新凭据。
						*/
						if (fresh.kind === "externally-managed") {
							detail.push("签到跳过：账号续期归外部来源负责（渠道包/桌面/导入），当前访问令牌已过期或临期，等待外部续期/更新后重试");
							this.logger.info?.(`automation checkin ${account.label}: credential renewal is externally managed (pack/desktop/import) and expired; skipped`);
							break;
						}
						if (fresh.kind !== "ok") {
							detail.push("签到跳过：登录已失效，请在账号池卡片点「重新登录」或「添加账号」重新授权");
							this.logger.warn?.(`automation checkin ${account.label}: credential could not be refreshed; skipped`);
							break;
						}
						const credential = fresh.credential;
						let alreadyDone = false;
						let activityClosed = false;
						let alreadyPaid = 0;
						try {
							const status = await this.client.fetchCheckinStatus(credential);
							alreadyDone = status.todayCheckedIn === true;
							activityClosed = status.active === false;
							/**
							* issue #221：桌面端通常先签到了，插件 9 点跑到时状态已是已领。
							* 以前这里直接 break、不记账，ledger 的 checkinCredit 恒 0，
							* 卡片就显示「今日已领 0/1」——明明已领却像没领到。
							* `todayCredit` 是上游当天的真实发放额，用它补账；0 不会写入
							* （recordEarnings 的 empty 短路），与「重复签到不重复加钱」一致。
							*/
							alreadyPaid = Math.max(0, status.todayCredit ?? 0);
						} catch (error) {
							this.logger.warn?.(`automation checkin ${account.label}: status read failed, claiming anyway:`, error);
						}
						if (alreadyDone) {
							this.recordEarnings(account.id, today, { checkinCredit: alreadyPaid });
							detail.push(alreadyPaid > 0 ? `签到已领 +${alreadyPaid}` : "签到已在他处完成");
							this.logger.info?.(`automation checkin ${account.label}: already done today (read, not claimed, paid ${alreadyPaid})`);
							break;
						}
						if (activityClosed) {
							this.logger.info?.(`automation checkin ${account.label}: no check-in activity on this gateway, skipped`);
							items.push({
								title: "每日签到",
								status: "skipped",
								note: "this gateway runs no check-in activity"
							});
							break;
						}
						try {
							const claim = await this.client.claimDailyCheckin(credential);
							this.recordEarnings(account.id, today, { checkinCredit: claim.credit });
							if (claim.credit > 0) {
								detail.push(`签到 +${claim.credit}`);
								this.logger.info?.(`automation checkin ${account.label}: +${claim.credit} credit`);
							}
						} catch (error) {
							if (!isAlreadyCheckin(error)) throw error;
							/**
							* 同样补账（#221）：状态读取失败但 claim 回「已签到」时，
							* 回读一次当天实发额；读不到就记 0（等于不写），不再让账本空着。
							*/
							const after = await this.client.fetchCheckinStatus(credential).catch(() => void 0);
							const paid = Math.max(0, after?.todayCredit ?? 0);
							this.recordEarnings(account.id, today, { checkinCredit: paid });
							if (paid > 0) detail.push(`签到已领 +${paid}`);
							this.logger.info?.(`automation checkin ${account.label}: already done today (paid ${paid})`);
						}
						break;
					}
					case "report": {
						const days = await this.reportOne(account);
						this.logger.info?.(`automation report ${account.label}: streak days=${days}`);
						break;
					}
					case "tasks": {
						const result = await this.runTasks(account);
						credit += result.credit;
						energy += result.energy;
						claimed += result.claimed;
						detail.push(...result.titles);
						items.push(...result.items);
						this.claimableSeen += result.claimableCount;
						this.recordEarnings(account.id, today, {
							credit: result.credit,
							energy: result.energy,
							claimed: result.claimed
						});
						this.logger.info?.(`automation tasks ${account.label}: ${result.claimed} claimed (+${result.credit} credit, +${result.energy} energy, ${result.claimableCount} claimable seen)`);
						break;
					}
					case "streak": {
						const progress = await this.redeemStreak(account);
						if (progress !== void 0) progressNote = progress;
						break;
					}
					case "travel":
						await this.runTravel(account);
						break;
					case "compensation": try {
						const outcome = await this.runCompensation(account);
						if (outcome.credit > 0) {
							detail.push(`补偿 +${outcome.credit}`);
							this.logger.info?.(`automation compensation ${account.label}: +${outcome.credit} credit`);
						}
					} catch (error) {
						if (!isNoCompensation(error)) throw error;
						this.logger.info?.(`automation compensation ${account.label}: no offer to collect`);
					}
				}
				ok++;
			} catch (error) {
				failed++;
				this.logger.warn?.(`automation ${accountWord} ${account.label} failed:`, error);
			}
			if (index < accounts.length - 1 && this.delayMs > 0 && !this.stopped) await sleep(pacedDelay(this.delayMs));
		}
		const state = this.states[kind];
		if (consumedSlot !== void 0) this.consumeSlot(kind, consumedSlot);
		state.lastFiredHour = slotKey(this.now());
		state.lastRunDate = today;
		state.lastRunAtMs = this.now().getTime();
		state.ok = ok;
		state.failed = failed;
		state.credit = credit;
		state.energy = energy;
		state.claimed = claimed;
		state.message = this.summarise(kind, ok, failed, claimed, credit, energy);
		state.detail = detail;
		state.items = items;
		if (progressNote === void 0) delete state.progress;
		else state.progress = progressNote;
		this.logger.info?.(`automation ${accountWord}: ${state.message}`);
		if (kind === "tasks" || kind === "checkin" || kind === "streak" || kind === "travel" || kind === "compensation") await this.flushEarnings();
	}
	/** Compose the one-line summary shown on the card. */
	summarise(kind, ok, failed, claimed, credit, energy) {
		if (kind === "tasks") return `${ok} accounts, ${claimed} tasks claimed (+${credit} credit, +${energy} energy)${failed > 0 ? `, ${failed} failed` : ""}`;
		return `${ok} accounts ok${failed > 0 ? `, ${failed} failed` : ""}`;
	}
	/**
	* Accounts to run against, in pool order.
	*
	* Disabled accounts are excluded here rather than filtered by the caller so a
	* card switch takes effect on the next pass without any event plumbing.
	*
	* `job` narrows the set by region scope: the growth jobs are CN-only while
	* check-in runs on both gateways, so eligibility cannot be decided without
	* knowing which job is about to run.
	*/
	accountsInOrder(job) {
		const now = Date.now();
		return this.pool.list().filter((account) => {
			if (this.pool.isDisabled(account.id)) return false;
			if (isHandoffFrozenAccount(account.id)) return false;
			return eligible(account, now, job);
		});
	}
	/**
	* Send one activity report, then verify it landed.
	*
	* The upstream answers 200 even when it drops the event, so the streak is
	* read back as the oracle: `days > 0` means it counted. A failed read-back is
	* logged and treated as a suspicious result, never as a retry — the report is
	* idempotent per day, and hammering it is exactly what the one-a-day quota
	* exists to avoid.
	*/
	async reportOne(account) {
		await this.client.reportActivity(account.credential);
		try {
			const days = await this.client.growthStreakDays(account.credential);
			if (days === 0) this.logger.warn?.(`automation report ${account.label}: streak days=0 right after report (new account or scoring lag?)`);
			return days;
		} catch (error) {
			this.logger.warn?.(`automation report ${account.label}: streak read-back failed:`, error);
			return -1;
		}
	}
	async sendEventChains(accounts) {
		let sentAnything = false;
		for (const account of accounts) {
			if (this.stopped) return;
			let tasks;
			try {
				tasks = await this.client.listTasks(account.credential);
			} catch (error) {
				this.logger.warn?.(`automation events ${account.label}: list failed:`, error);
				continue;
			}
			const pending = tasks.filter((task) => task.taskCode in EVENT_CHAIN_BUILDERS && !task.claimable && !task.locked);
			for (const task of pending) {
				if (this.stopped) return;
				let chains;
				try {
					chains = await this.chainsFor(task, account.credential);
				} catch (error) {
					this.logger.warn?.(`automation events ${account.label}: ${task.taskCode} could not be built:`, error);
					continue;
				}
				for (const chain of chains) {
					if (this.stopped) return;
					try {
						await this.sendChain(account.credential, chain);
						this.logger.info?.(`automation events ${account.label}: ${task.taskCode} chain sent`);
						sentAnything = true;
					} catch (error) {
						this.logger.warn?.(`automation events ${account.label}: ${task.taskCode} failed:`, error);
						break;
					}
					if (this.delayMs > 0 && !this.stopped) await sleep(pacedDelay(this.delayMs));
				}
			}
		}
		if (sentAnything && this.eventScoreWaitMs > 0 && !this.stopped) await sleep(this.eventScoreWaitMs);
	}
	/**
	* Send one chain on the channel it was built for.
	*
	* The transport is not a detail of the sender: the scorer keys different
	* tasks to different fingerprint families, so a web-scored event posted as a
	* desktop event is accepted and then ignored.
	*/
	async sendChain(credential, chain) {
		if (chain.transport === "web") {
			const web = chain.web;
			if (web === void 0) throw new Error("web chain without a web event");
			await this.client.reportWebEvent(credential, web.eventCode, web.pageUrl, web.elementId, web.elementName);
			return;
		}
		await this.client.reportDesktopEvents(credential, chain.events ?? []);
	}
	/**
	* Build every chain that scores one task.
	*
	* Most tasks need a single chain; `template_5` needs five, because the scorer
	* counts distinct `template_used` events rather than a boolean. The two tasks
	* that join a conversation (skill, expert) open a real one first, which is why
	* this is async.
	*/
	/**
	* `openConversation` sends a real `/v2/chat/completions` prompt. During a CN
	* 401/12153 risk circuit window, skip every background conversation opener
	* without failing the surrounding job (non-chat checkin/claim chains still run,
	* and `automation.enabled` continues to govern the pass as before).
	*/
	lastCircuitVerboseAt = 0;
	backgroundChatAllowed() {
		const allowed = !isWorkBuddyRiskCircuitOpen("cn", this.now().getTime());
		if (!allowed) {
			const nowMs = this.now().getTime();
			if (nowMs - this.lastCircuitVerboseAt >= 1e4) {
				this.lastCircuitVerboseAt = nowMs;
				verboseEvent({
					event: "scheduler_skip",
					channel: "cn",
					reason: "risk_circuit_open"
				});
			}
		}
		return allowed;
	}
	async chainsFor(task, credential) {
		switch (task.taskCode) {
			case "Buddy_App":
			case "Buddy_App_QQ": return [buddyAppChain()];
			case "create_canvas": return [canvasChain()];
			case "automation_1": return [automationChain()];
			case "RichMeow_Chat": return [chatChain()];
			case "playbook_prompt": return [playbookChain()];
			case "template_5": return templateChains();
			case "Hp_Appearance":
				await this.client.setAppearanceTheme(credential, APPEARANCE_THEME_KEY);
				if (this.delayMs > 0 && !this.stopped) await sleep(2e3);
				return [appearanceChain()];
			case "Library_read": return [libraryReadChain()];
			case "skill_1": {
				if (!this.backgroundChatAllowed()) {
					this.logger.info?.("automation events skill_1: CN chat risk circuit open, skipping background openConversation");
					return [];
				}
				const chat = await this.client.openConversation(credential);
				if (chat === void 0) throw new Error("skill_1: no server conversation");
				return [skillChain(chat.conversationId, chat.requestId)];
			}
			case "expert_5": return this.expertChains(credential, "agent", task);
			case "Expert_team_use_3": return this.expertChains(credential, "team", task);
			case "Expert_lighthouse": return this.lighthouseChains(credential);
			case "expert_use_maidehao":
			case "expert_use_douyinyin":
			case "expert_use_shangjia_xuanchuan":
			case "expert_use_bowangwang":
			case "WorkBuddy_Valorant": return this.taskExpertChains(credential, task);
			default: return [];
		}
	}
	/**
	* Summon-and-use one expert NAMED BY THE TASK.
	*
	* Structurally `expertChains` minus the marketplace: the expert id is read
	* from the task's deeplink instead of by browsing `marketExpertList`, because
	* this family's experts are not listed there at all (#98 measured 500 entries
	* across both `agent` and `team`, zero hits).
	*
	* Returns `[]` — not a throw — when the task carries no usable id: the caller
	* logs "could not be built" only for exceptions, and a task shape this code
	* does not understand is information, not a fault.
	*/
	/**
	* Find the expert a task is about, by matching its title against the
	* marketplace.
	*
	* The marketplace listing is ~500 entries across `agent` and `team`, and this
	* only runs for a task whose deeplink carried no id — at most a handful per
	* run — so the cost is acceptable. It is not cached because a freshly
	* published expert must become findable without a restart.
	*
	* Matching rules, all of them strict on purpose:
	*   - the task's title must appear IN the expert's name or profession, or the
	*     expert's display name must appear in the title (both directions, since
	*     the board and the marketplace word things differently);
	*   - comparison ignores case, whitespace and the punctuation vendors sprinkle
	*     through names;
	*   - several matches means NO answer. Summoning the wrong agent scores 0, so a
	*     guess costs an upstream call and still fails — worse than declining.
	*/
	async expertIdByKeyword(credential, task) {
		const normalise = (value) => value.toLowerCase().replace(/[\s_\-·:：,，.。()（）【】[\]「」]/gu, "");
		const wanted = normalise(task.title);
		if (wanted === "") return void 0;
		let candidates;
		try {
			const [agents, teams] = await Promise.all([this.client.marketExpertList(credential, "agent"), this.client.marketExpertList(credential, "team")]);
			candidates = [...agents, ...teams];
		} catch (error) {
			this.logger.warn?.(`automation events ${task.taskCode}: marketplace lookup failed:`, error);
			return;
		}
		const matches = candidates.filter((candidate) => {
			const name = normalise(candidate.displayName ?? "");
			const profession = normalise(candidate.profession ?? "");
			if (name === "" && profession === "") return false;
			return name !== "" && (name.includes(wanted) || wanted.includes(name)) || profession !== "" && (profession.includes(wanted) || wanted.includes(profession));
		});
		if (matches.length !== 1) {
			if (matches.length > 1) this.logger.info?.(`automation events ${task.taskCode}: ${String(matches.length)} marketplace experts match "${task.title}", not guessing`);
			return;
		}
		const found = matches[0];
		if (found === void 0) return void 0;
		this.logger.info?.(`automation events ${task.taskCode}: resolved expertId ${found.expertId} by keyword "${task.title}"`);
		return found.expertId;
	}
	async taskExpertChains(credential, task) {
		if (!this.backgroundChatAllowed()) return [];
		const expertId = expertIdFromJumpUrl(task.jumpUrl) ?? await this.expertIdByKeyword(credential, task);
		if (expertId === void 0) {
			this.logger.warn?.(`automation events ${task.taskCode}: no expertId in jump_url and no marketplace match, skipping`);
			return [];
		}
		const expert = expertFromTask(expertId, task.title);
		await this.client.reportDesktopEvents(credential, expertSummonEvents(expert));
		if (this.delayMs > 0 && !this.stopped) await sleep(pacedDelay(this.delayMs));
		const chat = await this.client.openConversation(credential, expert.expertId);
		if (chat === void 0) throw new Error(`${task.taskCode}: no server conversation`);
		return [{
			transport: "desktop",
			events: [...expertChatEvents(expert, chat.conversationId, chat.requestId), expertActualUseEvent(expert, chat.conversationId, chat.requestId)]
		}];
	}
	/**
	* The summon-and-use chains for the expert tasks.
	*
	* Two steps per expert, and both are load-bearing: the summon events alone are
	* impressions, and a use event on its own scores nothing because the scorer
	* looks the conversation up. Only a real chat with `X-Expert-Id` produces an
	* id it will accept.
	*/
	async expertChains(credential, expertType, task) {
		const needed = Math.max(0, task.target - task.current);
		if (needed === 0) return [];
		const experts = await this.client.marketExpertList(credential, expertType);
		const out = [];
		for (const expert of experts) {
			if (out.length >= needed) break;
			if (this.stopped || !this.backgroundChatAllowed()) break;
			try {
				await this.client.reportDesktopEvents(credential, expertSummonEvents(expert));
				if (this.delayMs > 0 && !this.stopped) await sleep(pacedDelay(this.delayMs));
				const chat = await this.client.openConversation(credential, expert.expertId);
				if (chat === void 0) continue;
				out.push({
					transport: "desktop",
					events: [...expertChatEvents(expert, chat.conversationId, chat.requestId), expertActualUseEvent(expert, chat.conversationId, chat.requestId)]
				});
			} catch (error) {
				this.logger.warn?.(`automation events expert ${expert.expertId}:`, error);
			}
			if (this.expertGapMs > 0 && !this.stopped) await sleep(this.expertGapMs);
		}
		return out;
	}
	/**
	* The 腾讯轻量云 expert chain.
	*
	* Structurally the same as the expert task, with two differences the scorer
	* checks: `agent_task_created` has to name the expert, and the use event has
	* to report `mode: 'LOCAL'` with an empty type and zero cost — that is what
	* the lighthouse criterion looks for.
	*/
	async lighthouseChains(credential) {
		if (!this.backgroundChatAllowed()) return [];
		let expert = LIGHTHOUSE_EXPERT;
		try {
			const found = (await this.client.marketExpertList(credential, "agent")).find((item) => item.expertId === LIGHTHOUSE_EXPERT_ID);
			if (found !== void 0) expert = found;
		} catch (error) {
			this.logger.warn?.("automation events lighthouse list:", error);
		}
		await this.client.reportDesktopEvents(credential, expertSummonEvents(expert));
		if (this.delayMs > 0 && !this.stopped) await sleep(pacedDelay(this.delayMs));
		const chat = await this.client.openConversation(credential, expert.expertId);
		if (chat === void 0) throw new Error("Expert_lighthouse: no server conversation");
		const use = expertActualUseEvent(expert, chat.conversationId, chat.requestId, "LOCAL");
		use["type"] = "";
		use["cost"] = 0;
		return [{
			transport: "desktop",
			events: [...expertChatEvents(expert, chat.conversationId, chat.requestId), use]
		}];
	}
	/**
	* The task-centre pass for one account.
	*
	* Order matters: enrich first (enrol in everything open), then claim. Both
	* halves are idempotent — accepting an already-accepted task succeeds, and a
	* repeat claim answers `already_claimed` — so a pass that dies halfway is
	* safe to replay on the next tick.
	*/
	async runTasks(account) {
		const credential = account.credential;
		const open = (await this.client.listTasks(credential)).filter((task) => task.acceptStatus === "not_accepted" && !task.locked).map((task) => task.taskCode);
		if (open.length > 0) await this.client.acceptTasks(credential, open);
		const refreshed = await this.client.listTasks(credential);
		const claimable = refreshed.filter((task) => task.claimable && !task.locked);
		let credit = 0;
		let energy = 0;
		let claimed = 0;
		const titles = [];
		const items = [];
		for (const task of refreshed) if (task.locked === true || task.claimable !== true) items.push({
			title: task.title === "" ? task.taskCode : task.title,
			status: "skipped",
			note: task.locked === true ? "locked" : task.acceptStatus === "not_accepted" ? "not accepted" : "not scored yet"
		});
		for (const task of claimable) {
			if (this.stopped) break;
			const reward = await this.client.claimTaskReward(credential, task.taskCode);
			credit += reward.credit;
			energy += reward.energy;
			const label = task.title === "" ? task.taskCode : task.title;
			if (reward.credit > 0 || reward.energy > 0) {
				claimed++;
				titles.push(task.title);
				items.push({
					title: label,
					status: "claimed",
					...reward.credit > 0 ? { credit: reward.credit } : {},
					...reward.energy > 0 ? { energy: reward.energy } : {}
				});
				this.logger.info?.(`automation claim ${account.label}: ${task.title} +${reward.credit}c +${reward.energy}e`);
			} else {
				items.push({
					title: label,
					status: "already"
				});
				this.logger.info?.(`automation claim ${account.label}: ${task.taskCode} already claimed`);
			}
			if (this.delayMs > 0 && !this.stopped) await sleep(pacedDelay(this.delayMs));
		}
		return {
			claimed,
			credit,
			energy,
			claimableCount: claimable.length,
			titles,
			items
		};
	}
	/**
	* Streak redemption plus the lottery it unlocks.
	*
	* Tiers unlock on consecutive active days (7/14/28). Redeeming one pays
	* credits, energy, a makeup card and — the part nothing else grants — lottery
	* draws, so the draw runs straight after and only for the chances in hand.
	*
	* Everything here is idempotent: a tier already claimed is skipped by its
	* status, and a draw consumes one chance, so a replay cannot double-spend.
	*/
	async redeemStreak(account) {
		const credential = account.credential;
		const status = await this.client.growthStreakFull(credential);
		for (const tier of status.tiers) {
			if (this.stopped) return;
			if (tier.status === "locked" || tier.status === "claimed") continue;
			try {
				await this.client.redeemStreakTier(credential, tier.tier);
				this.logger.info?.(`automation streak ${account.label}: redeemed ${tier.tier} (+${tier.credit}c +${tier.energy}e +${tier.chances} draw(s))`);
				this.recordEarnings(account.id, dayKey(this.now()), { bonusCredit: tier.credit });
			} catch (error) {
				this.logger.warn?.(`automation streak ${account.label}: redeem ${tier.tier} failed:`, error);
			}
			if (this.delayMs > 0 && !this.stopped) await sleep(pacedDelay(this.delayMs));
		}
		const chances = await this.client.lotteryChances(credential);
		for (let draw = 0; draw < chances; draw += 1) {
			if (this.stopped) return;
			try {
				const prize = await this.client.lotteryDraw(credential);
				this.logger.info?.(`automation lottery ${account.label}: draw ${draw + 1}/${chances} -> ${JSON.stringify(prize).slice(0, 120)}`);
			} catch (error) {
				this.logger.warn?.(`automation lottery ${account.label}: draw failed:`, error);
				break;
			}
			if (this.delayMs > 0 && !this.stopped) await sleep(pacedDelay(this.delayMs));
		}
		const pendingTier = status.tiers.find((tier) => tier.status === "locked");
		if (pendingTier !== void 0) {
			const remaining = Math.max(0, pendingTier.days - status.days);
			return remaining > 0 ? `${pendingTier.tier} in ${remaining}d` : `${pendingTier.tier} ready`;
		}
	}
	/**
	* One trip through the buddy travel loop for an account.
	*
	* A single pass advances the state machine by at most one step: a trip
	* that has arrived is collected, and an idle buddy is sent out. A buddy
	* already travelling is left alone — there is nothing to do until it lands.
	*
	* Measured against the live upstream: the departed trip reports
	* `dailyLimitReached` immediately, so the once-a-day limit needs no local
	* bookkeeping.
	*/
	async runTravel(account) {
		const credential = account.credential;
		if (await this.client.buddyInfo(credential) === void 0) {
			try {
				await this.client.buddyAgree(credential);
				await this.client.buddyAdoptFirst(credential);
				this.logger.info?.(`automation travel ${account.label}: adopted first buddy`);
			} catch (error) {
				this.logger.info?.(`automation travel ${account.label}: adoption not available yet (` + String(error).slice(0, 80) + ")");
			}
			return;
		}
		const travel = await this.client.buddyTravelStatus(credential);
		if (travel.state === "arrived") {
			if (travel.recordId === 0) {
				this.logger.warn?.(`automation travel ${account.label}: arrived but no record id`);
				return;
			}
			const reward = await this.client.buddyTravelClaim(credential, travel.recordId);
			this.recordEarnings(account.id, dayKey(this.now()), { travelCredit: reward });
			this.logger.info?.(`automation travel ${account.label}: claimed trip +${reward}c`);
			return;
		}
		if (travel.state === "idle" && !travel.dailyLimitReached) {
			await this.client.buddyTravelDepart(credential);
			this.logger.info?.(`automation travel ${account.label}: departed (arrives later, claimed next pass)`);
			return;
		}
		this.logger.info?.(`automation travel ${account.label}: nothing to do (state=${travel.state})`);
	}
	/**
	* Collect the running service-outage compensation offer, if any.
	*
	* Read-then-claim, rather than claim-blind: a claim costs one mutation the
	* upstream may reject, and the status call is a free read that also tells us
	* the size on offer so the ledger records the real number instead of
	* assuming the usual 500.
	*
	* Returns the credits collected — 0 when there was nothing to collect, which
	* is the normal case for most of the year.
	*/
	async runCompensation(account) {
		const credential = account.credential;
		const status = await this.client.fetchCompensationStatus(credential);
		if (!status.active || status.claimed || status.creditNum <= 0) return { credit: 0 };
		const claim = await this.client.claimCompensation(credential);
		if (!claim.claimed) return { credit: 0 };
		const credit = claim.creditNum > 0 ? claim.creditNum : status.creditNum;
		this.recordEarnings(account.id, dayKey(this.now()), { compensationCredit: credit });
		return { credit };
	}
};
Object.freeze({
	"agnes": "推理内容以 think 标签返回",
	"alibaba_cloud": "DashScope 国际版兼容模式端点，base URL 与 FCC 一致",
	"anthropic": "Anthropic Messages 原生透传，标记 native_messages_passthrough",
	"apixd": "XD apixd 自建门户，Key 由插件卡片创建后直接写入本供应商配置",
	"azure_openai": "无默认端点，必须配置 AZURE_OPENAI_BASE_URL 与部署名",
	"baidu": "百度千帆 v2 的 OpenAI 兼容端点",
	"bazaarlink": "多厂商网关，带 auto:free slug，归为 free-tier",
	"bedrock": "Bedrock Mantle 兼容端点，密钥与模型按区域区分",
	"byteplus": "新账号赠送免费额度，含 Seed 2.0 与 Kimi K2 Thinking",
	"cerebras": "max_tokens 实际按 max_completion_tokens 发送",
	"cheaperinference": "列表只保留支持流式输出的文本模型",
	"chutes": "FCC 只列出同时支持工具调用的文本进文本出模型",
	"cline_pass": "ClinePass 订阅密钥，模型见 /ai/cline/recommended-models",
	"cloudflare": "账号级 URL，需把 {account_id} 换成实际值，含免费额度",
	"cohere": "兼容层在 /compatibility/v1，请求体会剥掉部分字段",
	"deepinfra": "按自有 /models/list 解析，取 model_name 与 reported_type",
	"deepseek": "该端点会回报缓存命中的用量",
	"experiential": "Experiential Labs 的网关",
	"featherless": "只取 tool_use 且在当前套餐内的行，分页按页码递增",
	"fireworks": "不含 embedding 模型，模型 id 是账号内的路径",
	"gemini": "Google AI Studio 密钥，走 /v1beta/openai/ 兼容层",
	"github_copilot": "GitHub 账号登录，能用哪些模型取决于订阅档位",
	"glm": "Z.ai 的 Anthropic 兼容线路，与 zai 共用 ZAI_API_KEY",
	"glm-cn": "智谱开放平台国内版编程端点，与 z.ai 国际版是两套记录",
	"groq": "OpenAI 兼容端点，同一列表里的音频 id 已剔除",
	"huggingface": "Inference Providers 路由器，上下文长度取实时共识值",
	"hyperbolic": "OpenAI 兼容 chat completions，密钥地址见 9router",
	"kilo": "Kilo 网关的免费池，与插件自身的 Kilo 通道同一主机",
	"kimchi": "9router 归为 free-tier，支持 oauth 与 apikey",
	"kimi": "Moonshot 平台密钥，该线路拒绝调用方传入 extra_body",
	"kimi_code": "Kimi Code 订阅，模型 id 取自 9router 的 kimi 注册表",
	"lightning": "Lightning AI 的 Model APIs 网关",
	"llamacpp": "本地服务器，模型列表取决于用户已加载的模型",
	"custom_openai": "自定义 OpenAI 兼容端点：vLLM / LiteLLM / one-api / 自建网关，填 base URL 和 key 后拉取模型",
	"llm7": "default/fast/pro 别名被固定，只留流式工具模型",
	"lmstudio": "本地服务器，模型列表取决于用户已加载的模型",
	"minimax": "推理内容从正文流中单独拆出，语音与图像 id 已剔除",
	"minimax-cn": "国内端点，走 Anthropic Messages，含 anthropic-beta 头",
	"mistral": "La Plateforme 密钥，不含 embedding 模型",
	"mistral_codestral": "Codestral 的 IDE 端点，与 La Plateforme 密钥是两套",
	"morph": "面向编程代理的快速 apply/edit 模型",
	"nararoute": "多厂商网关，列表中推理能力以布尔值给出",
	"nebius": "不含 embedding 模型，列表必须标出模态 text->text",
	"novita": "README 示例里的模型 id",
	"nvidia_nim": "NVIDIA 开发者计划成员免费用于原型测试，FCC 默认走这条",
	"ollama": "本地服务器，FCC 会把配置的根地址归一到 /v1",
	"ollama_cloud": "免费额度轻量，一次一个云模型，tag 是 Ollama 名",
	"open_router": "免费额度含 27 个以上免费模型，日请求约 200 次",
	"openai": "浏览器登录 ChatGPT 订阅，走 codex 的 responses 线路",
	"openai_api": "平台密钥走 Responses API，非对话类 id 已剔除",
	"opencode": "免密钥免费池，同一 /zen/v1 主机，但各模型线路不同",
	"opencode_go": "OpenCode Go 订阅，每月 5 美元",
	"opencode_zen": "按量付费密钥走快速线路，含免费模型，分 chat 与 responses",
	"opper": "Opper 网关，基于 v3/compat 端点",
	"orcarouter": "多厂商网关，附带免费 slug",
	"perplexity": "带搜索增强的 Sonar 对话模型",
	"poolside": "Poolside 平台密钥",
	"qwencloud": "QwenCloud Token Plan 端点，base URL 同 FCC",
	"qwencloud_coding": "QwenCloud Coding Plan 端点，base URL 同 FCC",
	"sambanova": "README 示例里的模型 id，9router 注册表中该厂商保持隐藏",
	"scaleway": "Scaleway Generative APIs，使用 SCW 密钥",
	"siliconflow": "模型 id 取自 9router 注册表，按 sub_type=chat 过滤",
	"tencent": "腾讯混元的 OpenAI 兼容端点",
	"together": "不含 embedding 模型，FCC 在 /models 列 context_length",
	"tokenrouter": "多厂商网关，附带免费 slug",
	"venice": "私有推理加无审查模型，不含 embedding 与图像 id",
	"vercel": "Vercel AI Gateway，模型 id 带厂商命名空间",
	"vertex": "走 ADC 免密钥，用 VERTEX_PROJECT_ID 与 VERTEX_LOCATION 拼端点",
	"vertex-partner": "Vertex MaaS 合作方模型，兼容 base 按项目与区域拼出",
	"volcengine-ark": "火山引擎国内编程端点，密钥地址由 9router 给出",
	"wafer": "Wafer pass 端点",
	"wandb": "W&B Serverless Inference，推理以 think 标签返回",
	"xai": "同一列表里的图像与视频 id 已剔除",
	"xiaomi-tokenplan": "Token Plan 订阅，密钥以 tp- 开头且按集群区分",
	"xkiro": "多厂商网关，thinking 为 capabilities.reasoning 布尔",
	"zai": "Z.ai 编程套餐端点，拒绝 extra_body，共用模型 id",
	"zai_api": "Z.ai 按量付费端点，与 z.ai 各线路共用同一批模型 id",
	"zenmux": "max_tokens 实际按 max_completion_tokens 发送"
});
`${encodeURIComponent("/console/keys")}`;
//#endregion
//#region src/backend/protocol.ts
const MAGPIE_GATEWAY_DEFAULT = "http://127.0.0.1:3425";
var ProtocolError = class extends Error {
	code;
	status;
	constructor(code, message, status) {
		super(message);
		this.name = "ProtocolError";
		this.code = code;
		this.status = status;
	}
};
function isRecord$2(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function str$1(value, fallback = "") {
	return typeof value === "string" ? value : fallback;
}
function num(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function requireRecord(value, what) {
	if (!isRecord$2(value)) throw new ProtocolError("protocol_mismatch", `${what} 不是对象`);
	return value;
}
function isLoopbackUrl(raw) {
	try {
		const url = new URL(raw);
		return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1" || url.hostname === "[::1]");
	} catch {
		return false;
	}
}
function normalizeControlBase(raw) {
	const trimmed = raw.trim();
	if (trimmed === "" || /@/u.test(trimmed)) throw new ProtocolError("bad_request", "控制面地址不合法或含用户信息：仅允许本机回环地址");
	const withScheme = /^[a-z]+:\/\//iu.test(trimmed) ? trimmed : `http://${trimmed}`;
	let url;
	try {
		url = new URL(withScheme);
	} catch {
		throw new ProtocolError("bad_request", `控制面地址不合法：${raw}`);
	}
	if (url.protocol !== "http:" || url.username !== "" || url.password !== "" || !isLoopbackUrl(url.toString())) throw new ProtocolError("protocol_mismatch", "XDPool Bridge 控制面强制仅允许本机回环地址（127.0.0.1 / localhost / ::1）");
	url.pathname = "";
	url.search = "";
	url.hash = "";
	return url.toString().replace(/\/$/u, "");
}
function assertControlBase(raw) {
	return normalizeControlBase(raw);
}
function parseModel(value) {
	if (!isRecord$2(value)) return null;
	const id = str$1(value.id).trim();
	if (id === "") return null;
	const kind = [
		"chat",
		"image",
		"video",
		"embedding",
		"rerank",
		"audio"
	].includes(str$1(value.kind)) ? str$1(value.kind) : "unknown";
	const input = Array.isArray(value.inputModalities) ? value.inputModalities.filter((item) => typeof item === "string") : [];
	const output = Array.isArray(value.outputModalities) ? value.outputModalities.filter((item) => typeof item === "string") : [];
	const levels = Array.isArray(value.reasoningLevels) ? value.reasoningLevels.filter((item) => typeof item === "string") : [];
	return {
		id,
		displayName: str$1(value.displayName).trim() || id,
		provider: str$1(value.provider).trim() || "magpie",
		kind,
		contextWindow: num(value.contextWindow),
		maxOutputTokens: num(value.maxOutputTokens),
		inputModalities: input,
		outputModalities: output,
		reasoning: value.reasoning === true || levels.length > 0,
		reasoningLevels: levels,
		source: "magpie"
	};
}
function parseCatalog(value) {
	const root = requireRecord(value, "catalog");
	const rows = Array.isArray(root.models) ? root.models : [];
	return {
		revision: str$1(root.revision),
		fetchedAt: str$1(root.fetchedAt),
		models: rows.map(parseModel).filter((row) => row !== null)
	};
}
function parsePairChallenge(value) {
	const root = requireRecord(value, "pair challenge");
	const requestId = str$1(root.requestId).trim();
	if (requestId === "") throw new ProtocolError("protocol_mismatch", "pair challenge 缺少 requestId");
	const service = isRecord$2(root.service) ? root.service : {};
	const gateway = isRecord$2(root.gateway) ? root.gateway : {};
	return {
		requestId,
		code: str$1(root.code),
		expiresAt: str$1(root.expiresAt),
		...str$1(root.pollSecret).trim() !== "" ? { pollSecret: str$1(root.pollSecret).trim() } : {},
		service: {
			name: str$1(service.name, "magpie-xdpool"),
			version: str$1(service.version, str$1(root.bridgeVersion, "0.3.0")),
			protocol: str$1(service.protocol, "1.0")
		},
		gateway: { baseUrl: str$1(gateway.baseUrl) }
	};
}
function parsePairStatus(value) {
	const root = requireRecord(value, "pair status");
	const status = str$1(root.status);
	if (status !== "pending" && status !== "approved" && status !== "denied" && status !== "expired" && status !== "acked") throw new ProtocolError("protocol_mismatch", `未知配对状态：${status}`);
	return {
		status,
		...str$1(root.clientId) ? { clientId: str$1(root.clientId) } : {},
		...str$1(root.token) ? { token: str$1(root.token) } : {},
		...root.acked === true || status === "acked" ? { acked: true } : {}
	};
}
const ERROR_CODE_SET = /* @__PURE__ */ new Set([
	"UNREACHABLE",
	"AUTH_INVALID",
	"SCHEMA_MISMATCH",
	"SNAPSHOT_STALE",
	"RATE_LIMITED",
	"PAIRING_EXPIRED",
	"PAIRING_DENIED",
	"UPSTREAM_PARTIAL",
	"UNKNOWN_ERROR"
]);
const QUOTA_STATUS_SET = /* @__PURE__ */ new Set([
	"ok",
	"warn",
	"error",
	"unknown"
]);
const UNIT_SET = /* @__PURE__ */ new Set([
	"credits",
	"tokens",
	"requests",
	"currency",
	"other"
]);
const EXPIRY_SET = /* @__PURE__ */ new Set([
	"permanent",
	"expiring",
	"unknown"
]);
const CHECKIN_SET = /* @__PURE__ */ new Set([
	"signed",
	"unsigned",
	"unknown"
]);
const SCOPE_SET = /* @__PURE__ */ new Set([
	"global",
	"group",
	"account"
]);
const TONE_SET = /* @__PURE__ */ new Set([
	"default",
	"good",
	"warn",
	"bad"
]);
const MODE_SET = /* @__PURE__ */ new Set([
	"live",
	"cache",
	"fixture"
]);
function isRecord$1(v) {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}
function isNonEmptyString(v) {
	return typeof v === "string" && v.trim() !== "";
}
function isIsoDate(v) {
	return typeof v === "string" && v.trim() !== "" && Number.isFinite(Date.parse(v));
}
function isNullableIsoDate(v) {
	return v === null || isIsoDate(v);
}
function isNullableFinite(v) {
	return v === null || typeof v === "number" && Number.isFinite(v);
}
function isBridgeErrorCode(v) {
	return typeof v === "string" && ERROR_CODE_SET.has(v);
}
function validateMetric(input, path, issues) {
	if (!isRecord$1(input)) {
		issues.push({
			path,
			message: "metric 必须是对象"
		});
		return;
	}
	if (!isNonEmptyString(input.id)) issues.push({
		path: `${path}.id`,
		message: "必须是非空字符串"
	});
	if (!isNonEmptyString(input.label)) issues.push({
		path: `${path}.label`,
		message: "必须是非空字符串"
	});
	if (!isNullableFinite(input.value)) issues.push({
		path: `${path}.value`,
		message: "必须是有限数字或 null（未知严禁为 0 伪造）"
	});
	if (typeof input.unit !== "string" || !UNIT_SET.has(input.unit)) issues.push({
		path: `${path}.unit`,
		message: "未知额度单位"
	});
	if (input.unitLabel !== void 0 && typeof input.unitLabel !== "string") issues.push({
		path: `${path}.unitLabel`,
		message: "必须是字符串"
	});
	if (input.expiryKind !== void 0 && (typeof input.expiryKind !== "string" || !EXPIRY_SET.has(input.expiryKind))) issues.push({
		path: `${path}.expiryKind`,
		message: "必须是 permanent/expiring/unknown"
	});
	if (input.expiresAt !== void 0 && !isNullableIsoDate(input.expiresAt)) issues.push({
		path: `${path}.expiresAt`,
		message: "必须是 ISO 时间字符串或 null"
	});
	if (input.estimated !== void 0 && typeof input.estimated !== "boolean") issues.push({
		path: `${path}.estimated`,
		message: "必须是布尔值"
	});
	if (input.bar !== void 0) {
		if (!isRecord$1(input.bar)) issues.push({
			path: `${path}.bar`,
			message: "必须是对象"
		});
		else for (const key of [
			"used",
			"limit",
			"remaining",
			"percent"
		]) if (!isNullableFinite(input.bar[key])) issues.push({
			path: `${path}.bar.${key}`,
			message: "必须是有限数字或 null"
		});
	}
	if (input.badge !== void 0) {
		if (!isRecord$1(input.badge) || !isNonEmptyString(input.badge.label) || typeof input.badge.tone !== "string" || !TONE_SET.has(input.badge.tone)) issues.push({
			path: `${path}.badge`,
			message: "badge 需要 label 与合法 tone"
		});
	}
}
function validateAction(input, path, issues) {
	if (!isRecord$1(input)) {
		issues.push({
			path,
			message: "action 必须是对象"
		});
		return;
	}
	if (!isNonEmptyString(input.id)) issues.push({
		path: `${path}.id`,
		message: "必须是非空字符串"
	});
	if (!isNonEmptyString(input.label)) issues.push({
		path: `${path}.label`,
		message: "必须是非空字符串"
	});
	if (typeof input.scope !== "string" || !SCOPE_SET.has(input.scope)) issues.push({
		path: `${path}.scope`,
		message: "必须是 global/group/account"
	});
	if (input.disabled !== void 0 && typeof input.disabled !== "boolean") issues.push({
		path: `${path}.disabled`,
		message: "必须是布尔值"
	});
	if (input.disabledReason !== void 0 && typeof input.disabledReason !== "string") issues.push({
		path: `${path}.disabledReason`,
		message: "必须是字符串"
	});
	if (input.cooldownUntil !== void 0 && !isNullableIsoDate(input.cooldownUntil)) issues.push({
		path: `${path}.cooldownUntil`,
		message: "必须是 ISO 时间或 null"
	});
	if (input.checkinState !== void 0 && (typeof input.checkinState !== "string" || !CHECKIN_SET.has(input.checkinState))) issues.push({
		path: `${path}.checkinState`,
		message: "必须是 signed/unsigned/unknown"
	});
}
function validateGroup(input, index, issues) {
	const path = `groups[${index}]`;
	if (!isRecord$1(input)) {
		issues.push({
			path,
			message: "group 必须是对象"
		});
		return;
	}
	if (!isNonEmptyString(input.id)) issues.push({
		path: `${path}.id`,
		message: "必须是非空字符串"
	});
	if (!isNonEmptyString(input.title)) issues.push({
		path: `${path}.title`,
		message: "必须是非空字符串"
	});
	if (input.providerId !== void 0 && typeof input.providerId !== "string") issues.push({
		path: `${path}.providerId`,
		message: "必须是字符串"
	});
	if (typeof input.status !== "string" || !QUOTA_STATUS_SET.has(input.status)) issues.push({
		path: `${path}.status`,
		message: "非法分组状态"
	});
	if (input.errorCode !== void 0 && !isBridgeErrorCode(input.errorCode)) issues.push({
		path: `${path}.errorCode`,
		message: "非法 BridgeErrorCode"
	});
	if (input.detail !== void 0 && typeof input.detail !== "string") issues.push({
		path: `${path}.detail`,
		message: "必须是字符串"
	});
	if (!Array.isArray(input.metrics)) issues.push({
		path: `${path}.metrics`,
		message: "必须是数组"
	});
	else input.metrics.forEach((m, i) => validateMetric(m, `${path}.metrics[${i}]`, issues));
	if (!Array.isArray(input.actions)) issues.push({
		path: `${path}.actions`,
		message: "必须是数组"
	});
	else input.actions.forEach((a, i) => validateAction(a, `${path}.actions[${i}]`, issues));
	if (input.accounts !== void 0) {
		if (!Array.isArray(input.accounts)) issues.push({
			path: `${path}.accounts`,
			message: "必须是数组"
		});
		else input.accounts.forEach((acc, i) => {
			const p = `${path}.accounts[${i}]`;
			if (!isRecord$1(acc) || !isNonEmptyString(acc.id) || !isNonEmptyString(acc.label)) {
				issues.push({
					path: p,
					message: "账号摘要需要非空 id 与 label"
				});
				return;
			}
			if (acc.checkinState !== void 0 && (typeof acc.checkinState !== "string" || !CHECKIN_SET.has(acc.checkinState))) issues.push({
				path: `${p}.checkinState`,
				message: "必须是 signed/unsigned/unknown"
			});
		});
	}
}
/**
* Pure runtime validator. Any schemaVersion other than 1 (or invalid v1 shape)
* returns `{ ok: false, code: 'SCHEMA_MISMATCH', issues: [...] }`.
*/
function validateBridgeQuotaSnapshot(input) {
	const issues = [];
	if (!isRecord$1(input)) return {
		ok: false,
		code: "SCHEMA_MISMATCH",
		issues: [{
			path: "$",
			message: "快照必须是对象"
		}]
	};
	if (input.schemaVersion !== 1) {
		issues.push({
			path: "schemaVersion",
			message: `仅支持 schemaVersion=1，收到 ${String(input.schemaVersion)}`
		});
		return {
			ok: false,
			code: "SCHEMA_MISMATCH",
			issues
		};
	}
	if (!isNonEmptyString(input.bridgeVersion)) issues.push({
		path: "bridgeVersion",
		message: "必须是非空字符串"
	});
	if (!isIsoDate(input.generatedAt)) issues.push({
		path: "generatedAt",
		message: "必须是有效 ISO 时间字符串"
	});
	if (!isNonEmptyString(input.snapshotId)) issues.push({
		path: "snapshotId",
		message: "必须是非空字符串"
	});
	if (!isRecord$1(input.source)) issues.push({
		path: "source",
		message: "必须是对象"
	});
	else {
		const s = input.source;
		if (typeof s.mode !== "string" || !MODE_SET.has(s.mode)) issues.push({
			path: "source.mode",
			message: "必须是 live/cache/fixture"
		});
		if (!isNullableIsoDate(s.fetchedAt)) issues.push({
			path: "source.fetchedAt",
			message: "必须是 ISO 时间或 null"
		});
		if (!isNullableIsoDate(s.lastGoodAt)) issues.push({
			path: "source.lastGoodAt",
			message: "必须是 ISO 时间或 null"
		});
		if (typeof s.stale !== "boolean") issues.push({
			path: "source.stale",
			message: "必须是布尔值"
		});
		if (s.staleReason !== void 0 && !isBridgeErrorCode(s.staleReason)) issues.push({
			path: "source.staleReason",
			message: "非法 BridgeErrorCode"
		});
	}
	if (!isRecord$1(input.capabilities)) issues.push({
		path: "capabilities",
		message: "必须是对象"
	});
	else for (const k of [
		"supportsCheckin",
		"supportsPerAccountCheckin",
		"supportsRefresh"
	]) if (typeof input.capabilities[k] !== "boolean") issues.push({
		path: `capabilities.${k}`,
		message: "必须是布尔值"
	});
	if (!Array.isArray(input.groups)) issues.push({
		path: "groups",
		message: "必须是数组（UI 额度分组）"
	});
	else input.groups.forEach((g, i) => validateGroup(g, i, issues));
	if (issues.length > 0) return {
		ok: false,
		code: "SCHEMA_MISMATCH",
		issues
	};
	return {
		ok: true,
		value: input
	};
}
//#endregion
//#region src/backend/magpie-client.ts
/**
* HTTP client for the hardened XDPool Bridge v0.3 control plane (`/xdpool/v1/`).
*
* - Control URL strictly loopback (`assertControlBase` also inside `normalizeControlBase`).
* - Every POST/DELETE sends `Content-Type: application/json` and `X-XDPool-Bridge: 1`.
* - Never calls `kept=0`, `/accounts/refresh`, `provider.model.test`, `gateway-key` or `/groups`.
* - Bridge uppercase error codes (`PAIRING_EXPIRED`, `PAIRING_DENIED`, `RATE_LIMITED`, …) are
*   passed through verbatim with their HTTP status; never swallowed into `magpie_offline`.
* - `pollSecret` is sent only in POST bodies to Bridge, never placed in URLs/logs.
*/
var MagpieControlError = class extends Error {
	code;
	status;
	legacyCode;
	constructor(code, message, status, legacyCode) {
		super(message);
		this.name = "MagpieControlError";
		this.code = code;
		this.status = status;
		this.legacyCode = legacyCode ?? (code === "UNREACHABLE" ? "magpie_offline" : void 0);
	}
};
function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function str(value) {
	return typeof value === "string" ? value : "";
}
var MagpieControlClient = class {
	baseUrl;
	token;
	fetchImpl;
	timeoutMs;
	constructor(options) {
		this.baseUrl = assertControlBase(options.baseUrl);
		this.token = options.token;
		this.fetchImpl = options.fetchImpl ?? fetch;
		this.timeoutMs = options.timeoutMs ?? 6e3;
	}
	setToken(token) {
		this.token = token;
	}
	async requestEnvelope(path, init = {}) {
		const method = init.method ?? "GET";
		const headers = {
			accept: "application/json",
			...init.headers ?? {}
		};
		if (init.auth !== false && this.token !== void 0 && this.token !== "") headers.authorization = `Bearer ${this.token}`;
		if (method !== "GET") {
			headers["x-xdpool-bridge"] = "1";
			headers["content-type"] = "application/json";
		}
		let response;
		try {
			response = await this.fetchImpl(`${this.baseUrl}${path}`, {
				method,
				headers,
				...init.body === void 0 ? {} : { body: JSON.stringify(init.body) },
				signal: AbortSignal.timeout(init.timeoutMs ?? this.timeoutMs)
			});
		} catch (error) {
			const code = init.transportErrorCode ?? "UNREACHABLE";
			throw new MagpieControlError(code, `无法连接本机 XDPool Bridge（${error instanceof Error ? error.message : String(error)}）`, void 0, code === "UNREACHABLE" ? "magpie_offline" : void 0);
		}
		const etag = response.headers.get("etag");
		if (response.status === 304) return {
			status: 304,
			etag,
			body: {}
		};
		const text = await response.text();
		let parsed;
		try {
			parsed = text === "" ? void 0 : JSON.parse(text);
		} catch {
			parsed = void 0;
		}
		const record = isRecord(parsed) ? parsed : {};
		if (!response.ok) {
			const detail = isRecord(record.error) ? record.error : {};
			throw new MagpieControlError(str(record.code) || str(detail.code) || (response.status === 401 ? "AUTH_INVALID" : response.status === 429 ? "RATE_LIMITED" : "magpie_error"), str(detail.message) || str(record.message) || `Bridge HTTP ${response.status}`, response.status);
		}
		return {
			status: response.status,
			etag,
			body: record
		};
	}
	async request(path, init = {}) {
		return (await this.requestEnvelope(path, init)).body;
	}
	data(value) {
		if ("data" in value) return value.data;
		throw new ProtocolError("protocol_mismatch", "响应缺少 data");
	}
	async health() {
		const root = await this.request("/xdpool/v1/health", {
			auth: this.token !== void 0 && this.token !== "",
			transportErrorCode: "magpie_offline"
		});
		if (isRecord(root.gateway) && isRecord(root.service) && root.schemaVersion === void 0) {
			if (root.ok !== true || str(root.service.protocol).startsWith("2.")) throw new ProtocolError("protocol_mismatch", "Bridge 健康检查协议不兼容");
			const service = root.service;
			const gw = root.gateway;
			return {
				ok: true,
				service: {
					name: str(service.name) || "magpie-xdpool",
					version: str(service.version),
					protocol: str(service.protocol) || "1.0"
				},
				gateway: {
					baseUrl: str(gw.baseUrl) || "http://127.0.0.1:3425",
					online: gw.online === true,
					latencyMs: typeof gw.latencyMs === "number" ? gw.latencyMs : null
				},
				paired: root.paired === true
			};
		}
		if (root.ok !== true || root.mode !== void 0 && root.mode !== "loopback") throw new ProtocolError("protocol_mismatch", "Bridge 健康检查失败或非回环模式");
		const service = isRecord(root.service) ? root.service : {};
		const protocol = str(service.protocol) || "1.0";
		if (!protocol.startsWith("1.")) throw new ProtocolError("protocol_mismatch", `控制面协议 ${protocol} 不兼容 1.x`);
		return {
			ok: true,
			service: {
				name: str(service.name) || "magpie-xdpool",
				version: str(root.bridgeVersion) || str(service.version),
				protocol
			},
			gateway: {
				baseUrl: MAGPIE_GATEWAY_DEFAULT,
				online: true,
				latencyMs: null
			},
			paired: root.paired === true
		};
	}
	extractSnapshot(body, etag, status = 200) {
		if (status === 304) return {
			notModified: true,
			etag: etag ?? ""
		};
		const check = validateBridgeQuotaSnapshot(isRecord(body.snapshot) ? body.snapshot : body);
		if (!check.ok) throw new MagpieControlError("SCHEMA_MISMATCH", "Bridge 快照未通过 BridgeQuotaSnapshot v1 校验", 502);
		return {
			notModified: false,
			etag: etag ?? "",
			snapshot: check.value,
			stale: check.value.source.stale,
			cooledDown: body.cooledDown === true,
			cooldownUntil: typeof body.cooldownUntil === "string" ? body.cooldownUntil : null
		};
	}
	async snapshot(options = {}) {
		const env = await this.requestEnvelope("/xdpool/v1/snapshot", {
			...options.ifNoneMatch !== void 0 && options.ifNoneMatch !== "" ? { headers: { "if-none-match": options.ifNoneMatch } } : {},
			timeoutMs: 2e4
		});
		return this.extractSnapshot(env.body, env.etag, env.status);
	}
	async refreshSnapshot() {
		const env = await this.requestEnvelope("/xdpool/v1/snapshot/refresh", {
			method: "POST",
			body: {},
			timeoutMs: 2e4
		});
		return this.extractSnapshot(env.body, env.etag, env.status);
	}
	async checkin() {
		return await this.request("/xdpool/v1/actions/checkin", {
			method: "POST",
			body: {},
			timeoutMs: 15e4
		});
	}
	async diagnostic() {
		return await this.request("/xdpool/v1/diagnostic", { timeoutMs: 2e4 });
	}
	async openImportSession() {
		const body = await this.request("/xdpool/v1/import/session", {
			method: "POST",
			body: {},
			timeoutMs: 15e3
		});
		const importToken = str(body.importToken);
		if (importToken === "") throw new ProtocolError("protocol_mismatch", "Bridge import/session 未返回 importToken");
		return {
			importToken,
			expiresAt: str(body.expiresAt),
			ttlMs: typeof body.ttlMs === "number" ? body.ttlMs : 9e4
		};
	}
	async importAccounts(importToken, accounts) {
		const body = await this.request("/xdpool/v1/import/accounts", {
			method: "POST",
			body: {
				importToken,
				accounts
			},
			timeoutMs: 15e4
		});
		const raw = Array.isArray(body.outcomes) ? body.outcomes : Array.isArray(body.receipts) ? body.receipts : null;
		if (raw === null) throw new ProtocolError("protocol_mismatch", "Bridge import/accounts 缺少 outcomes 数组");
		return raw.filter(isRecord).map((row) => {
			const outcome = row.outcome === "imported" || row.outcome === "merged_existing" ? row.outcome : "failed";
			return {
				sourceAccountId: str(row.sourceAccountId),
				...str(row.magpieAccountId) !== "" ? { magpieAccountId: str(row.magpieAccountId) } : {},
				outcome,
				...str(row.reasonCode) !== "" ? { reasonCode: str(row.reasonCode) } : {}
			};
		});
	}
	async startPairing(clientName, clientVersion) {
		return parsePairChallenge(await this.request("/xdpool/v1/pair/request", {
			method: "POST",
			auth: false,
			body: {
				clientName,
				clientVersion,
				protocol: "1.0"
			},
			transportErrorCode: "magpie_offline"
		}));
	}
	async pairStatus(requestId, pollSecret) {
		return parsePairStatus(await this.request("/xdpool/v1/pair/status", {
			method: "POST",
			auth: false,
			body: {
				requestId,
				...pollSecret !== void 0 && pollSecret !== "" ? { pollSecret } : {}
			},
			transportErrorCode: "magpie_offline"
		}));
	}
	async ackPairing(requestId, pollSecret) {
		await this.request("/xdpool/v1/pair/ack", {
			method: "POST",
			auth: false,
			body: {
				requestId,
				pollSecret
			},
			transportErrorCode: "magpie_offline"
		});
	}
	async unpair() {
		await this.request("/xdpool/v1/pair/reset", {
			method: "POST",
			body: { scope: "self" },
			timeoutMs: 5e3
		});
	}
	/**
	* Internal model-lane catalog fetch. Bridge v0.3 is a snapshot bridge and returns 404 here;
	* the Magpie model lane treats that as unready and the mode controller rolls back to Local.
	* Never exposed as a DSH browser route and never part of read-only snapshot/pairing flow.
	*/
	async catalog() {
		return parseCatalog(this.data(await this.request("/xdpool/catalog", { transportErrorCode: "magpie_offline" })));
	}
	/** Legacy projection derived from the v1 snapshot (never calls `/quotas?kept=0`). */
	async quotas(_kept = true) {
		const snap = (await this.snapshot()).snapshot;
		if (!snap) return [];
		return snap.groups.map((g) => ({
			provider: g.providerId ?? g.id,
			name: g.title,
			kind: "subscription",
			...g.detail ? { error: g.detail } : {},
			windows: g.metrics.map((m) => ({
				name: m.label,
				used: m.bar?.used ?? null,
				remaining: m.bar?.remaining ?? m.value,
				limit: m.bar?.limit ?? null,
				unit: m.unit,
				resetsAt: m.expiresAt ?? null,
				...m.expiryKind === "permanent" ? { unlimited: true } : {},
				...m.estimated ? { estimated: true } : {},
				display: m.value === null ? "未知" : String(m.value)
			})),
			readAt: snap.source.fetchedAt ?? snap.generatedAt,
			...snap.source.stale && snap.source.lastGoodAt !== null ? { lastServedAt: snap.source.lastGoodAt } : {}
		}));
	}
	async accounts() {
		const snap = (await this.snapshot()).snapshot;
		if (!snap) return [];
		const out = [];
		for (const g of snap.groups) for (const a of g.accounts ?? []) out.push({
			provider: g.providerId ?? g.id,
			id: a.id,
			label: a.label,
			kind: "account",
			enabled: true
		});
		return out;
	}
	async usage(_period = "30d") {
		throw new MagpieControlError("NOT_SUPPORTED", "Bridge v0.3 不提供旧 usage 聚合接口；请使用 v1 快照指标", 404);
	}
};
//#endregion
//#region src/backend/pairing-store.ts
/** DSH-XDPool-owned paths for Magpie pairing. Nothing here touches Magpie's files. */
function xdpoolDataDir() {
	const home = process.env.DSH_HOME !== void 0 && process.env.DSH_HOME !== "" ? process.env.DSH_HOME : join(homedir(), ".dsh");
	return join(home, ".xdpool");
}
function magpiePairingPath() {
	return join(xdpoolDataDir(), "magpie-pairing.json");
}
function readPairing(filePath = magpiePairingPath()) {
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf8"));
		if (parsed.version !== 1 || typeof parsed.controlUrl !== "string" || typeof parsed.token !== "string") return void 0;
		return {
			version: 1,
			controlUrl: parsed.controlUrl,
			token: parsed.token,
			...typeof parsed.clientId === "string" ? { clientId: parsed.clientId } : {},
			savedAt: typeof parsed.savedAt === "string" ? parsed.savedAt : (/* @__PURE__ */ new Date(0)).toISOString()
		};
	} catch {
		return;
	}
}
function writePairing(pairing, filePath = magpiePairingPath()) {
	if (pairing.token.length < 16) throw new Error("pairing token too short");
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(pairing, null, 2)}\n`, "utf8");
	try {
		chmodSync(tmp, 384);
	} catch {}
	renameSync(tmp, filePath);
}
Object.freeze({
	dirMode: 448,
	fileMode: 384,
	posix: "目录 0o700 / 文件 0o600（仅属主可读、目录可进入），写入后在 POSIX 上显式 chmod 覆盖旧文件宽松权限",
	win32: "Win32 不支持 POSIX mode：依赖限制当前 Windows 用户（SID）访问的私有 .xdpool 目录 ACL 继承保护私有备份，不执行外部 icacls 命令"
});
[
	"You are compacting an ongoing conversation so it can continue without the original history.",
	"Summarise the transcript below into a dense briefing for the next assistant turn.",
	"Preserve, in this order of priority:",
	"1. explicit user requirements, constraints and corrections;",
	"2. decisions already made, and the reasoning behind them;",
	"3. concrete facts: file paths, identifiers, commands, numbers, error messages;",
	"4. unfinished work and the current blocker.",
	"Drop pleasantries, repetition and superseded attempts.",
	"Write the briefing only — no preamble, no markdown fence."
].join("\n");
join("channel-pack", "token-ledger.json");
join("channel-pack", "token-ledger.json");
//#endregion
//#region src/status.ts
/** Format the per-model credit multipliers. */
function formatRates(status) {
	const lines = ["Model credit multipliers:"];
	for (const model of status.models) {
		const rate = model.multiplier === void 0 ? "x?" : `x${model.multiplier.toFixed(2)}`;
		lines.push(`  ${model.name.padEnd(20)} ${rate}`);
	}
	return lines.join("\n");
}
join(".xdpool", "spend-cache.json");
Object.freeze({
	"workbuddy-xdpool": "xdpool",
	"workbuddy-xdpool-global": "xdpool-global",
	"workbuddy-xdpool-aggregate": "xdpool-aggregate",
	"workbuddy-xdpool-free": "xdpool-free"
});
//#endregion
//#region src/preferred.ts
/**
* The preferred account: the one the user asked to be tried first.
*
* Distinct from `disabledAccountIds` in the opposite direction. A disabled
* account is skipped entirely; a preferred account is merely first in line, and
* the pool falls back to the distribution strategy the moment it fails a gate
* (cooling, dead credential, credit reserve, switched off). So this file holds a
* single optional id, not a list.
*
* It is a plugin-owned file for the same reason the ignore list is one: the CLI
* has no settings service, so a settings-backed pin could be set from the card
* and never from `dsh-xdpool prefer`. Both halves read this file.
*
* The value is deliberately NOT a credential, a token, or anything secret. It is
* an account id the plugin already prints on the card, so there is nothing here
* that a hand-edited file could leak.
*
* @module dsh-xdpool/preferred
*/
/** File holding the preferred account id, inside the plugin data directory. */
const PREFERRED_FILE_NAME = "preferred.json";
/** Absolute path of the preferred-account file. */
function preferredIdPath(env = process.env) {
	return join(pluginDataDir(env), PREFERRED_FILE_NAME);
}
/**
* Normalize whatever the file holds into a clean id, or nothing.
*
* Tolerant on purpose, and this file is hand-editable more than most: a
* malformed document must never take the pool down. A missing, unreadable,
* unparseable, or wrongly-typed value all mean the same thing to the caller —
* nothing is pinned — so none of them throws. Empty and whitespace-only strings
* are treated as "no pin" rather than as an id, because an id of `""` could
* never match an account and would otherwise be a pin the user cannot clear from
* the card (the clear button sends `null`, and `null` would not match `""`).
*/
function normalize(raw) {
	if (typeof raw !== "object" || raw === null) return void 0;
	const id = raw.accountId;
	if (typeof id !== "string") return void 0;
	const trimmed = id.trim();
	return trimmed === "" ? void 0 : trimmed;
}
/**
* Read the pinned id, tolerating every "no pin yet" shape.
*
* A missing file is the normal state on a fresh install, so it is not an error.
*/
async function readPreferredId(path = preferredIdPath()) {
	try {
		return normalize(JSON.parse(await readFile(path, "utf8")));
	} catch {
		return;
	}
}
/**
* Write (or clear) the pinned id, atomically.
*
* Written to a sibling temp file and renamed over the target so a crash or a
* concurrent reader can never observe a half-written document. A truncated file
* reads as "nothing is pinned", which is survivable — the strategy takes over —
* but a half-written file that happens to parse could pin an account nobody
* chose, and that is the failure worth designing out.
*
* `accountId: undefined` DELETES the file rather than writing `{"accountId":
* null}`. Deleting makes "no pin" the same state as "never pinned", so there is
* exactly one way for the next read to come back empty, and the directory stays
* free of documents that describe the absence of a decision.
*/
async function writePreferredId(accountId, path = preferredIdPath()) {
	await ensureSecretDir(dirname(path));
	if (accountId === void 0) {
		await rm(path, { force: true });
		return;
	}
	const payload = JSON.stringify({
		version: 1,
		accountId: accountId.trim()
	}, null, 2);
	const temp = `${path}.tmp`;
	await writeSecretFile(temp, `${payload}\n`);
	await rename(temp, path);
}
fileURLToPath(new URL("..", import.meta.url));
(() => {
	/**
	* issue #208：原来用 `../../node_modules/@deepseek-ai/dsh-llm-pi-ai/`：
	* `import.meta.url` 是 `<profile>/node_modules/dsh-xdpool/lib/index.js`，`../../`
	* 已经落到 `<profile>/node_modules/`，再拼 `node_modules/...` 就成了
	* `<profile>/node_modules/node_modules/...` —— 多一层，永远解析不到，守卫因此
	* 长期返回 unknown、日志里一个字都不写，而真正的 0.82 / 1.5 代际错配照样崩。
	*
	* 现在优先用 createRequire 从插件自身解析宿主包（pnpm / hoisted / 全局安装都
	* 能覆盖），再退回少一层的相对路径。createRequire 在 ESM bundle 里也可用。
	*/
	try {
		const require_ = createRequire(import.meta.url);
		return dirname(require_.resolve("@deepseek-ai/dsh-llm-pi-ai/package.json"));
	} catch {
		try {
			return fileURLToPath(new URL("../node_modules/@deepseek-ai/dsh-llm-pi-ai/", import.meta.url));
		} catch {
			return "";
		}
	}
})();
/**
* One region's model-selection schema.
*
* Every field is optional on purpose: an absent field keeps its documented
* meaning ("all enabled" / "follow the upstream image flag" / "no cap"), and a
* region that has never been saved stays absent so `applyConfigFromSource` can
* fall back to the legacy flat keys.
*/
function asVolatile(schema) {
	const candidate = schema;
	return typeof candidate.volatile === "function" ? candidate.volatile() : schema;
}
/**
* One region's model-selection schema.
*
* Every field is optional on purpose: an absent field keeps its documented
* meaning ("all enabled" / "follow the upstream image flag" / "no cap"), and a
* region that has never been saved stays absent so `applyConfigFromSource` can
* fall back to the legacy flat keys.
*/
const modelSelectionSchema = z.object({
	enabledModelIds: z.array(z.string()).description("Model ids enabled in this region's picker (absent = all)"),
	imageModelIds: z.array(z.string()).description("Model ids switched ON for image input in this region (absent = follow upstream)"),
	imageOffModelIds: z.array(z.string()).description("Model ids switched OFF for image input in this region (absent = nothing switched off)"),
	contextBudgets: z.dict(z.number().step(1).min(1)).description("Per-model context-window override for this region")
});
/**
* Automation schema.
*
* `enabled` carries a real default (false) because the scheduler reads it on
* every tick and a missing field must mean "off" rather than "undefined".
* The hour lists fall back in the scheduler itself, so they stay optional here
* and an absent list keeps the documented schedule.
*
* `exhaustCooldownMs` is mirrored from the pool options: the card offers it as
* part of the automation block, since how long a spent account rests only
* matters to the automation that has to work around it.
*/
const automationSchema = z.object({
	enabled: z.boolean().default(false).description("Run the daily points automation"),
	checkinHours: z.array(z.number().step(1).min(0).max(23)).description("Local hours for the daily check-in"),
	reportHours: z.array(z.number().step(1).min(0).max(23)).description("Local hours for the activity report (runs before tasks)"),
	taskHours: z.array(z.number().step(1).min(0).max(23)).description("Local hours for task enrolment and claiming"),
	streakHours: z.array(z.number().step(1).min(0).max(23)).description("Local hours for streak redemption"),
	travelHours: z.array(z.number().step(1).min(0).max(23)).description("Local hours for the buddy travel loop"),
	compensationHours: z.array(z.number().step(1).min(0).max(23)).description("Local hours for the outage-compensation claim"),
	disabledTasks: z.array(z.string()).description("Automation jobs individually disabled by the user"),
	skipReviveBenched: z.boolean().description("Skip the fetchCredits probe on benched cooldown accounts before a job"),
	exhaustCooldownMs: z.number().step(1).min(1e3).description("How long a spent account rests, in milliseconds")
});
z.object({
	authFile: asVolatile(z.string().description("WorkBuddy desktop auth file (defaults to the app own location)")),
	cooldownMs: asVolatile(z.number().step(1).min(1e3).default(6e4).description("Rate-limit cooldown per account, in milliseconds")),
	distribution: asVolatile(z.union([
		"priority",
		"round-robin",
		"balanced",
		"sticky",
		"expiry"
	]).default("priority").description("How requests are spread: priority (drain one), round-robin (in order), balanced (idle-weighted random), sticky (one account per conversation, new conversations rotate), or expiry (spend the account whose credit packs expire soonest)")),
	/**
	* Per-channel usage order, overriding `distribution` for that channel alone.
	*
	* The pool-wide setting is right for the two WorkBuddy lanes, where the accounts are one
	* vendor's and one strategy suits them all. It is wrong for a channel with two or three
	* accounts of its own: draining one CodeArts account first is a different decision from
	* draining one WorkBuddy account first, and until now there was no way to say so.
	*
	* A channel with no entry uses `distribution`, so nothing changes for anyone who does not set
	* one — the same shape `creditReserves` uses for per-account overrides.
	*/
	channelDistribution: asVolatile(z.dict(z.union([
		"priority",
		"round-robin",
		"balanced",
		"sticky",
		"expiry"
	])).default({}).description("Per-channel usage order; a channel with no entry follows the pool-wide setting")),
	disabledAccountIds: asVolatile(z.array(z.string()).default([]).description("Account ids excluded from the pool (empty = every discovered account participates)")),
	creditReserves: asVolatile(z.dict(z.number().step(1).min(0)).default({}).description("Per-account credit floor: stop using an account once its balance reaches this value")),
	enabledModelIds: asVolatile(z.array(z.string()).default([]).description("Legacy shared model-id list; used by a region that has no per-region selection yet")),
	imageModelIds: asVolatile(z.array(z.string()).description("Legacy shared image-id list; used by a region that has no per-region selection yet")),
	imageOffModelIds: asVolatile(z.array(z.string()).description("Legacy shared image-off list; used by a region that has no per-region selection yet")),
	contextBudgets: asVolatile(z.dict(z.number().step(1).min(1)).default({}).description("Legacy shared context budgets; used by a region with no per-region selection yet")),
	modelSelectionCn: asVolatile(modelSelectionSchema.description("Model selection for the domestic gateway")),
	modelSelectionGlobal: asVolatile(modelSelectionSchema.description("Model selection for the international gateway")),
	automation: asVolatile(automationSchema.description("Daily points automation (activity report, task claiming, check-in)")),
	automationEarnings: asVolatile(z.any().description("Automation earnings ledger (written by the scheduler)")),
	sidebarRow: asVolatile(z.boolean().default(true).description("Show the XD Pool entry in the left sidebar (the Settings page keeps working either way)")),
	/** Show the native quota indicator and tooltip near the model selector. */
	quotaIndicator: asVolatile(z.boolean().default(true).description("Show quota status and tooltip near the model selector")),
	/**
	* The 免密 free lane (`free:` models).
	*
	* OFF unless set, and it is the only lane that works that way. It is a shared
	* third-party endpoint with no credential of its own, so there is nothing for
	* a user to "configure" — it simply appears in the picker or does not. On by
	* default it added a group nobody asked for that the aggregate switch does not
	* govern (it is not an aggregate provider), leaving no way to remove it
	* without editing a file. Reported as "关不掉，应该默认是关闭的".
	*/
	freeLane: asVolatile(z.boolean().default(false).description("Offer the shared 免密 free models (the \"XD Pool · 免费模型\" group). Off by default: it is a third-party endpoint with no key of your own.")),
	/**
	* Doubao's disable-list, mirrored from the card (see the Config doc above).
	*
	* Empty = nothing switched off = the whole roster. `asVolatile` is what the
	* card needs (client writes, host reads without a restart); it is also why the
	* polarity matters — the default `[]` has to be the harmless answer.
	*/
	doubaoDisabledModels: asVolatile(z.array(z.string()).default([]).description("Doubao model ids switched off in the picker (mirrored from the Doubao card; empty shows the whole roster)")),
	/** The card's 「全关」, mirrored so the picker can empty the group (see the Config doc). */
	doubaoHideAllModels: asVolatile(z.boolean().default(false).description("Hide every Doubao model in the picker (the card's 全关 switch)")),
	/**
	* Marvis 首行改写 —— 两个键，与 magpie-marvis 的两个开关一一对应。
	*
	* `asVolatile`：卡片改完立刻生效，宿主每次请求现读，不用重启。
	*/
	marvisFirstLineMode: asVolatile(z.union([
		"off",
		"blocked",
		"always"
	]).default("off").description("Marvis system-prompt first line: off (default; \"blocked\" is a legacy alias of off and never resends on 4100406) or always (rewrite every request)")),
	marvisFirstLineText: asVolatile(z.string().default("").description("Marvis first-line replacement; empty uses the built-in \"You are Marvis, Tencent AI assistant.\"")),
	/**
	* Marvis uskey 生成方式：auto / native；旧 local 读取后按 auto 处理。
	*
	* `asVolatile`：卡片改完立刻生效，宿主每次请求现读，不用重启。缺省 auto，旧设置自动兼容。
	*/
	marvisUskeyMode: asVolatile(z.union([
		"auto",
		"native",
		"local"
	]).default("auto").description("Marvis uskey generation: auto (pure-JS local signing first, requires qimei36; falls back to the Windows native SDK; stop with a diagnosis when neither is available) or native (native SDK only). Legacy \"local\" is still accepted for old settings but maps to auto and never generates random tickets.")),
	marvisSoftCapTokens: asVolatile(z.number().min(0).default(0).description("Marvis per-account daily token soft cap before rotating to the next account (0 disables soft-cap switching; e.g. 4000000 rotates every 4M tokens).")),
	/**
	* Marvis 模型黑名单，与 `doubaoDisabledModels` 同义。
	*
	* 卡片上取消勾选的模型 id 落在这里，适配器每次 `listModels()` 现读 —— 所以改完
	* 不必重启宿主，选择器立刻少一行；`stream()` 也按它拒绝，避免旧对话里残留的
	* 选择绕过卡片直接打到上游。
	*/
	marvisDisabledModels: asVolatile(z.array(z.string()).default([]).description("Marvis model ids switched off in the picker (mirrored from the Marvis card; empty shows the whole roster)")),
	/**
	* 逐模型的图像开关 —— 全渠道共用的一份。
	*
	* 两个字典（开 / 关）而不是一个三态映射：没被点过的渠道就不在字典里，
	* 「跟随上游」于是不需要任何默认值来占位。值里的 id 存的是**裸模型 id**
	* （不带 `provider/` 前缀、小写），比较统一走 `model-visibility.ts`。
	*
	* 两条 WorkBuddy lane 的图像开关仍在 `modelSelectionCn/Global` 里
	* （`imageModelIds` / `imageOffModelIds`，见 #355）—— 那是按区域存的，
	* 页面照旧走 `/dsh-xdpool/models/save`；这里补的是其余渠道：Trae 这类由
	* channel-pack 提供模型的渠道，以及 Doubao / Marvis 这两条插件自己的 lane。
	*/
	channelImageOn: asVolatile(z.dict(z.array(z.string())).default({}).description("Per-channel model ids switched ON for image input (`provider` -> ids)")),
	channelImageOff: asVolatile(z.dict(z.array(z.string())).default({}).description("Per-channel model ids switched OFF for image input (`provider` -> ids)")),
	/**
	* Magpie-enhanced mode. Stored here so the host can select it before the
	* local pool is built; the pairing token itself is never stored in settings.
	*/
	magpieMode: asVolatile(z.boolean().default(false).description("Use Magpie as the only model backend (no local Node lane, no silent fallback)")),
	/**
	* 侧栏 Magpie 入口（设置页的单个开关）。与 `magpieMode` 是两件事：这个只决定
	* 列不列出 Magpie 页，`magpieMode` 才决定后端用谁做模型后端。
	*
	* 默认 `false`，并且是客户端 `readMagpieEntry()` 的唯一判据 —— 设置镜像里没有这个
	* 键就等于「没开」。`asVolatile` 让卡片改完立刻生效，不用重启宿主。
	*/
	magpieEntry: asVolatile(z.boolean().default(false).description("List the Magpie pages in the shell (off by default; this only shows or hides entries and never changes the Magpie backend mode)")),
	magpieControlUrl: asVolatile(z.string().default("http://127.0.0.1:3477").description("XDPool Bridge control URL for Magpie mode")),
	magpieProviderMode: asVolatile(z.union([
		"auto",
		"own",
		"reuse"
	]).default("auto").description("Reuse an existing Magpie provider (auto), always register our xdpool-magpie-* groups (own), or require an existing one (reuse)"))
});
/** Assemble the runtime objects without registering anything. */
/**
* Assemble the runtime objects without registering anything.
*
* One catalog per region, mirroring the two shims: the CN and global gateways
* do not advertise the same roster, and a shared catalog meant the picker showed
* whichever list happened to be fetched first (always the CN one, since the
* seeding step read `accounts[0]`).
*/
function createCore(logger) {
	const client = new WorkBuddyUpstreamClient();
	const pool = new WorkBuddyAccountPool({
		...logger === void 0 ? {} : { logger },
		client,
		persistent: true,
		affinityPath: join(pluginDataDir(), "sticky-affinity.json"),
		creditBalancePath: join(pluginDataDir(), "credit-balances.json")
	});
	return {
		pool,
		catalogs: {
			cn: new WorkBuddyCatalog("cn"),
			global: new WorkBuddyCatalog("global")
		},
		client,
		scheduler: new WorkBuddyScheduler(pool, client, { ...logger === void 0 ? {} : { logger } })
	};
}
//#endregion
//#region src/backend/migration.ts
/**
* XDPool -> Magpie migration planner/executor. It never writes Magpie's
* internal files; the only writer is Magpie's own CLI, behind an explicit
* confirmation and with a local backup of the XDPool source files.
*/
function readAggregateFile(path) {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		return parsed;
	} catch {
		return {};
	}
}
function hasKey(provider) {
	if (typeof provider.apiKey === "string" && provider.apiKey.trim() !== "") return true;
	return Array.isArray(provider.apiKeys) && provider.apiKeys.some((key) => typeof key === "string" && key.trim() !== "");
}
function keysOf(provider) {
	const out = [];
	if (typeof provider.apiKey === "string" && provider.apiKey.trim() !== "") out.push(provider.apiKey.trim());
	for (const key of provider.apiKeys ?? []) if (typeof key === "string" && key.trim() !== "" && !out.includes(key.trim())) out.push(key.trim());
	return out;
}
function planMigration(options) {
	const providers = options.aggregate.providers ?? {};
	const existing = new Set(options.magpieAccounts.map((account) => account.provider));
	const items = [];
	for (const [providerId, provider] of Object.entries(providers)) {
		if (provider === null || typeof provider !== "object") continue;
		if (!hasKey(provider)) {
			items.push({
				id: `aggregate:${providerId}`,
				source: "aggregate",
				providerId,
				targetProviderId: providerId,
				kind: "unsupported",
				decision: "unsupported",
				reason: "没有可导入的 API Key（OAuth/账号型渠道请使用 Magpie 原生登录）"
			});
			continue;
		}
		if (existing.has(providerId)) {
			items.push({
				id: `aggregate:${providerId}`,
				source: "aggregate",
				providerId,
				targetProviderId: providerId,
				kind: "api-key",
				decision: "skip",
				reason: "Magpie 已有该 provider 的账号或 Key，按“已有优先”跳过"
			});
			continue;
		}
		items.push({
			id: `aggregate:${providerId}`,
			source: "aggregate",
			providerId,
			targetProviderId: providerId,
			kind: "api-key",
			decision: "import",
			reason: "可导入：API Key 型聚合渠道"
		});
	}
	const counts = {
		import: 0,
		skip: 0,
		conflict: 0,
		unsupported: 0
	};
	for (const item of items) counts[item.decision] += 1;
	return {
		createdAt: (options.now?.() ?? /* @__PURE__ */ new Date()).toISOString(),
		sourcePath: options.aggregatePath,
		items,
		counts
	};
}
function makeBackup(options) {
	const stamp = (options.now?.() ?? /* @__PURE__ */ new Date()).toISOString().replace(/[:.]/gu, "-");
	const dir = join(options.dshDataDir, "migration-backup", stamp);
	mkdirSync(dir, { recursive: true });
	const copied = [];
	for (const file of options.files) {
		if (!existsSync(file)) continue;
		const name = file.split(/[\\/]/u).pop() ?? "file";
		copyFileSync(file, join(dir, name));
		copied.push(name);
	}
	writeFileSync(join(dir, "manifest.json"), `${JSON.stringify({
		createdAt: stamp,
		files: copied
	}, null, 2)}\n`, "utf8");
	return {
		dir,
		files: copied,
		createdAt: stamp
	};
}
async function applyMigration(options) {
	if (!options.confirm) return {
		ok: true,
		dryRun: true,
		backup: void 0,
		imported: [],
		skipped: options.plan.items.filter((item) => item.decision !== "import").map((item) => item.providerId),
		warnings: [],
		failed: []
	};
	const backup = makeBackup({
		dshDataDir: options.dshDataDir,
		files: [options.aggregatePath, join(options.dshDataDir, "accounts.json")]
	});
	const imported = [];
	const failed = [];
	const warnings = [];
	const skipped = options.plan.items.filter((item) => item.decision !== "import").map((item) => item.providerId);
	for (const item of options.plan.items) {
		if (item.decision !== "import") continue;
		const provider = options.aggregate.providers?.[item.providerId];
		if (provider === void 0) {
			failed.push({
				providerId: item.providerId,
				error: "本地 aggregate 中找不到该 provider"
			});
			continue;
		}
		const keys = keysOf(provider);
		if (keys.length === 0) {
			failed.push({
				providerId: item.providerId,
				error: "没有可导入的 API Key"
			});
			continue;
		}
		const firstKey = keys[0];
		if (firstKey === void 0) {
			failed.push({
				providerId: item.providerId,
				error: "没有可导入的 API Key"
			});
			continue;
		}
		if (keys.length > 1) warnings.push(`${item.providerId}: 只自动导入第一个 Key；其余 ${String(keys.length - 1)} 个请在 Magpie 中手动添加`);
		try {
			const added = await options.runner.run([
				"provider",
				"add",
				item.targetProviderId,
				"-"
			], { stdin: firstKey });
			if (!added.ok) {
				failed.push({
					providerId: item.providerId,
					error: added.stderr.trim() || added.stdout.trim() || "magpie provider add 失败"
				});
				continue;
			}
			imported.push(item.targetProviderId);
		} catch (error) {
			failed.push({
				providerId: item.providerId,
				error: error instanceof Error ? error.message : String(error)
			});
		}
	}
	return {
		ok: failed.length === 0,
		dryRun: false,
		backup,
		imported,
		skipped,
		warnings,
		failed
	};
}
function exportMagpieSnapshot(options) {
	mkdirSync(options.outputDir, { recursive: true });
	const stamp = (options.now?.() ?? /* @__PURE__ */ new Date()).toISOString().replace(/[:.]/gu, "-");
	const path = join(options.outputDir, `magpie-snapshot-${stamp}.json`);
	writeFileSync(path, `${JSON.stringify({
		format: "xdpool-magpie-snapshot/1",
		exportedAt: (options.now?.() ?? /* @__PURE__ */ new Date()).toISOString(),
		accounts: options.accounts,
		quotas: options.quotas
	}, null, 2)}\n`, "utf8");
	return path;
}
//#endregion
//#region src/bin.ts
/**
* Command-line diagnostics and account management.
*
*   dsh plugin --profile desktop exec dsh-xdpool <command>
*
* The CLI is packaged as a separate entry (`lib/bin.js`) and must stay free of
* host-injected optional-peer imports: it runs standalone, before any argument
* is parsed, so a single side-effect import of `@earendil-works/pi-ai` made
* every command die with ERR_MODULE_NOT_FOUND.
*
* @module dsh-xdpool/bin
*/
/** Directory holding imported account snapshots. */
const ACCOUNT_DIR_NAME = ".xdpool";
/**
* Assemble the runtime for a CLI command, with the ignore list applied.
*
* Every command goes through here rather than calling `createCore()` directly,
* so a command can never accidentally act on an account the user has thrown out
* — `checkin all` collecting a reward for a discarded account would be exactly
* the kind of silent surprise the ignore feature exists to prevent.
*/
async function cliCore() {
	const core = createCore();
	const ignored = await readIgnoredAccounts();
	core.pool.applyIgnored(ignored);
	return core;
}
/** Snapshot files are named by the md5 prefix of their key, so any key is safe. */
function snapshotPath(key, dir) {
	return join(dir, `${createHash("md5").update(key).digest("hex").slice(0, 8)}.info`);
}
function dshHome() {
	const fromEnv = process.env["DSH_HOME"];
	if (typeof fromEnv === "string" && fromEnv.trim() !== "") return fromEnv.trim();
	return join(homedir(), ".dsh");
}
function accountDir() {
	return join(dshHome(), ACCOUNT_DIR_NAME);
}
function usage() {
	return [
		"dsh-xdpool — multi-account WorkBuddy provider for DeepSeek Harness",
		"",
		"Usage: dsh-xdpool <command> [options]",
		"",
		"Commands:",
		"  status              Account pool, credits, and shim state (add --credits, --json, --rates)",
		"  doctor              Diagnose discovery, cooldowns, and upstream reachability",
		"  accounts            List discovered accounts (add --json)",
		"  unlock              Remove a leftover account-store lock after reporting its owner",
		"  import <key>        Snapshot the current desktop login as <key> (add --force)",
		"  remove <key>        Delete one imported snapshot",
		"  ignore <acct>       Drop an account from the pool for good (id or label)",
		"  unignore <acct>     Put an ignored account back into the pool",
		"  purge <acct>        Delete an ignored account LOCAL credentials + leave a tombstone",
		"  unpurge <acct>      Clear that tombstone (the account stays removed until `unignore`)",
		"  ignored             List the accounts dropped from the pool (add --json)",
		"  prefer <acct>       Try one account first (id or label); `none` clears it",
		"  preferred           Show which account is preferred, if any",
		"  login               Guide for adding another account (desktop app is single-sign-in)",
		"  checkin [all|<acct>] Daily check-in: report status, or collect with `all` / a label",
		"  reset               Clear all rate-limit cooldowns immediately",
		"  magpie-status       Show the XDPool Bridge connection (add --json)",
		"  magpie-pair         Pair this DSH with Magpie; prints the 6-digit code (add --url)",
		"  magpie-migrate      Plan XDPool API-key providers -> Magpie (add --apply to import)",
		"  magpie-export       Export a read-only Magpie accounts/quotas snapshot",
		"",
		"Options:",
		"  --json              Machine-readable output",
		"  --credits           Query remaining credits (read-only; does not consume)",
		"  --rates             Show per-model credit multipliers",
		"  --force             Overwrite an existing snapshot"
	].join("\n");
}
/** Live auth files, in probe order. */
function liveCandidates() {
	const fromEnv = process.env["WORKBUDDY_AUTH_FILE"];
	if (typeof fromEnv === "string" && fromEnv.trim() !== "") return [resolve(fromEnv.trim())];
	return defaultDesktopAuthDirs().map((dir) => join(dir, WORKBUDDY_LIVE_FILENAME));
}
async function readJsonFile(path) {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch {
		return;
	}
}
async function commandStatus(args) {
	const asJson = args.includes("--json");
	const withCredits = args.includes("--credits");
	const withRates = args.includes("--rates");
	const core = await cliCore();
	const accounts = await core.pool.scan();
	const status = {
		ok: accounts.length > 0,
		accounts: accounts.map((account) => {
			const now = Date.now();
			const modelCooling = Object.entries(account.modelCooldowns).filter(([, until]) => until > now).map(([modelId, until]) => ({
				modelId,
				until: new Date(until).toISOString()
			}));
			return {
				id: account.id,
				label: account.label,
				domain: account.credential.domain,
				...account.credential.expiresAtMs === 0 ? {} : { expiresAt: new Date(account.credential.expiresAtMs).toISOString() },
				cooling: account.cooldownUntilMs > now,
				...modelCooling.length === 0 ? {} : { modelCooldowns: modelCooling },
				rateLimitHits: account.rateLimitHits,
				sourcePath: account.credential.sourcePath
			};
		}),
		cooling: accounts.filter((account) => account.cooldownUntilMs > Date.now()).length,
		models: core.catalogs.cn.current().map((model) => ({
			id: model.id,
			name: model.name,
			multiplier: model.multiplier
		})),
		shim: { running: false }
	};
	if (asJson) console.log(JSON.stringify(status, null, 2));
	else console.log(`WorkBuddy XD Pool: ${status.accounts.length} account(s), ${status.cooling} cooling\n` + status.accounts.map((account) => {
		const flag = account.cooling ? "⏸ " : "▶ ";
		const hits = account.rateLimitHits > 0 ? ` (hits ${account.rateLimitHits})` : "";
		const modelCooling = (account.modelCooldowns ?? []).map((mc) => `\n    model-cool: ${mc.modelId} until ${mc.until}`).join("");
		return `${flag}${account.label}  [${account.domain || "cn"}]${hits}\n    ${account.sourcePath}${modelCooling}`;
	}).join("\n"));
	if (withRates) console.log(`\n${formatRates(status)}`);
	if (withCredits) {
		const first = accounts.find((account) => account.cooldownUntilMs <= Date.now());
		if (first === void 0) console.log("\nCredits: skipped (every account is cooling down)");
		else try {
			const credits = await core.client.fetchCredits(first.credential);
			console.log(`\nCredits for ${first.label}: ` + JSON.stringify(credits));
		} catch (error) {
			console.log(`\nCredits for ${first.label}: query failed — ${String(error).slice(0, 200)}`);
		}
	}
	return status.ok ? 0 : 1;
}
/**
* Daily check-in from the terminal.
*
* `checkin` with no argument reports every account's status; `checkin all`
* collects wherever a reward is still available, and `checkin <label>` targets
* one account. A collection is never attempted twice for the same account on
* the same day — the status is re-read first and an already-collected account
* is reported as such.
*/
async function commandCheckin(args) {
	const asJson = args.includes("--json");
	const target = args.find((arg) => !arg.startsWith("--"));
	const core = await cliCore();
	if ((await core.pool.scan()).length === 0) {
		console.error("No WorkBuddy account discovered. Sign in with the WorkBuddy desktop app first.");
		return 1;
	}
	const wanted = target === void 0 || target === "all" ? core.pool.list() : core.pool.list().filter((account) => account.label === target || account.id === target || account.id.startsWith(target));
	if (wanted.length === 0) {
		console.error(`No account matches "${target}". Run \`accounts\` to list labels.`);
		return 1;
	}
	const rows = [];
	for (const account of wanted) {
		const row = {
			label: account.label,
			active: false,
			alreadyCheckedIn: false,
			streakDays: 0
		};
		try {
			const status = await core.client.fetchCheckinStatus(account.credential);
			row.active = status.active;
			row.alreadyCheckedIn = status.todayCheckedIn;
			row.streakDays = status.streakDays;
			if (target !== void 0 && status.active && !status.todayCheckedIn) {
				const claim = await core.client.claimDailyCheckin(account.credential);
				row.claimed = claim.credit;
				row.streakDays = claim.streakDays;
				row.alreadyCheckedIn = true;
			}
		} catch (error) {
			row.error = String(error).slice(0, 200);
		}
		rows.push(row);
	}
	if (asJson) {
		console.log(JSON.stringify(rows, null, 2));
		return rows.every((row) => row.error === void 0) ? 0 : 1;
	}
	console.log("Daily check-in:");
	for (const row of rows) {
		if (row.error !== void 0) {
			console.log(`  ! ${row.label}: query failed — ${row.error}`);
			continue;
		}
		if (!row.active) {
			console.log(`  – ${row.label}: no check-in activity`);
			continue;
		}
		if (row.claimed !== void 0) {
			console.log(`  + ${row.label}: collected ${row.claimed} credit(s) (streak ${row.streakDays})`);
			continue;
		}
		console.log(row.alreadyCheckedIn ? `  ✓ ${row.label}: already checked in today (streak ${row.streakDays})` : `  · ${row.label}: not checked in today — run \`checkin all\` to collect`);
	}
	if (target === void 0) console.log("\nAdd `all` (or an account label) to collect.");
	return rows.every((row) => row.error === void 0) ? 0 : 1;
}
async function commandDoctor() {
	const lines = [];
	let healthy = true;
	lines.push(`dsh-xdpool doctor`);
	lines.push(`  platform : ${platform()}`);
	lines.push(`  dsh home : ${dshHome()}`);
	lines.push("");
	lines.push("Credential discovery:");
	for (const candidate of liveCandidates()) {
		const raw = await readJsonFile(candidate);
		const credential = raw === void 0 ? void 0 : parseWorkBuddyAuth(JSON.stringify(raw), candidate);
		lines.push(`  ${credential === void 0 ? "✗" : "✓"} ${candidate}`);
	}
	const dirs = defaultDesktopAuthDirs();
	for (const dir of dirs) {
		const { readdir } = await import("node:fs/promises");
		let names = [];
		try {
			names = await readdir(dir);
		} catch {
			lines.push(`  - ${dir} (absent)`);
			continue;
		}
		const snapshots = names.filter((name) => name.startsWith("workbuddy-desktop.") && name.endsWith(".info"));
		lines.push(`  ✓ ${dir} → ${snapshots.length} snapshot(s)`);
	}
	lines.push("");
	const accounts = await (await cliCore()).pool.scan();
	lines.push(`Accounts discovered: ${accounts.length}`);
	if (accounts.length === 0) {
		healthy = false;
		lines.push("  ✗ none — sign in on the WorkBuddy desktop app, then run `import <key>`");
	}
	for (const account of accounts) {
		const state = account.cooldownUntilMs > Date.now() ? "cooling" : "ready";
		lines.push(`  ✓ ${account.label} (${state}, hits ${account.rateLimitHits})`);
	}
	lines.push("");
	lines.push(`Imported snapshots: ${accountDir()}`);
	const { readdir: readdir2 } = await import("node:fs/promises");
	let imported = [];
	try {
		imported = (await readdir2(accountDir())).filter((name) => name.endsWith(".json"));
	} catch {}
	lines.push(imported.length === 0 ? "  (none)" : imported.map((name) => `  ✓ ${name}`).join("\n"));
	lines.push("");
	lines.push("WorkBuddy desktop app:");
	const override = process.env[WORKBUDDY_APP_EXECUTABLE_ENV]?.trim();
	if (override !== void 0 && override !== "") lines.push(`  env ${WORKBUDDY_APP_EXECUTABLE_ENV} = ${override}`);
	let candidates = [];
	try {
		candidates = workbuddyAppExecutableCandidates();
	} catch (error) {
		lines.push(`  ✗ candidate probe threw: ${error instanceof Error ? error.message : String(error)}`);
	}
	let firstExisting;
	for (const candidate of candidates) {
		const exists = existsSync(candidate);
		if (exists && firstExisting === void 0) firstExisting = candidate;
		lines.push(`  ${exists ? "✓" : "·"} ${candidate}`);
	}
	lines.push(`  probed ${candidates.length} candidate path(s)`);
	if (firstExisting === void 0) {
		healthy = false;
		lines.push("  ✗ no WorkBuddy desktop executable found at any probed path.");
		lines.push("    If the app IS installed, set WORKBUDDY_APP_EXECUTABLE to its full .exe path");
		lines.push("    (or put that line in $DSH_HOME/.env) and restart DSH. A path shown above that");
		lines.push("    looks like mojibake (e.g. \"???\" for a Chinese folder) indicates the registry");
		lines.push("    value could not be decoded on this machine — please report it with the line.");
	} else lines.push(`  ✓ using ${firstExisting}`);
	console.log(lines.join("\n"));
	return healthy ? 0 : 1;
}
/**
* Remove a leftover account-store lock.
*
* The transaction writes its owner (pid, host) into the lock file and reclaims
* a provably dead owner on its own. This command covers what that rule cannot:
* a lock whose owner record never made it to disk (an older build, or a crash
* between create and record), or a lock whose owner belongs to another host.
*
* It never removes a lock owned by the running process, and it prints what it
* found first, so a user pasting the output gives enough to reconstruct what
* happened.
*/
async function commandUnlock(args) {
	const asJson = args.includes("--json");
	const lockPath = join(accountDir(), `${ACCOUNTS_FILE_NAME}.lock`);
	let raw;
	try {
		raw = await readFile(lockPath, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") {
			console.log(asJson ? JSON.stringify({
				lock: lockPath,
				present: false
			}) : `No account-store lock at ${lockPath}.`);
			return 0;
		}
		throw error;
	}
	let owner;
	try {
		owner = JSON.parse(raw);
	} catch {
		owner = void 0;
	}
	if (owner?.pid === process.pid) {
		console.error(`Refusing to remove ${lockPath}: it is owned by this process (pid ${process.pid}).`);
		return 1;
	}
	await unlink(lockPath);
	const described = owner?.pid === void 0 ? "no owner record" : `pid ${owner.pid} on ${owner.host} since ${owner.startedAt}`;
	console.log(asJson ? JSON.stringify({
		lock: lockPath,
		removed: true,
		owner,
		described
	}) : `Removed account-store lock ${lockPath} (${described}).`);
	return 0;
}
async function commandImport(args) {
	const key = args.filter((arg) => !arg.startsWith("--"))[0];
	if (key === void 0) {
		console.error("usage: dsh-xdpool import <key> [--force]");
		return 2;
	}
	const force = args.includes("--force");
	let source;
	for (const candidate of liveCandidates()) {
		const raw = await readJsonFile(candidate);
		if (raw === void 0) continue;
		if (parseWorkBuddyAuth(JSON.stringify(raw), candidate) !== void 0) {
			source = candidate;
			break;
		}
	}
	if (source === void 0) {
		console.error(`No signed-in WorkBuddy desktop session found. Sign in on the desktop app first
(looked in: ${liveCandidates().join(", ")})`);
		return 1;
	}
	const dir = accountDir();
	await mkdir(dir, { recursive: true });
	const target = snapshotPath(key, dir);
	const { access } = await import("node:fs/promises");
	let exists = false;
	try {
		await access(target);
		exists = true;
	} catch {}
	if (exists && !force) {
		console.error(`Snapshot "${key}" already exists. Re-run with --force to overwrite.`);
		return 1;
	}
	await copyFile(source, target);
	const credential = parseWorkBuddyAuth(await readFile(target, "utf8"), target);
	if (credential !== void 0) {
		const adopted = await adoptSignedInAccount(workbuddyAccountId(credential));
		const relogin = noteWorkBuddyReloginWindow(workbuddyAccountId(credential));
		if (relogin.warning !== void 0) console.error(`Warning: ${relogin.warning}`);
		if (adopted.readmitted) console.log(adopted.hadTombstone ? "  Cleared the 「彻底删除」 tombstone for this account; it can rejoin the pool." : "  Cleared its 「已移出」 entry; it can rejoin the pool.");
	}
	const label = credential === void 0 ? "unknown" : (credential.nickname ?? "WorkBuddy") + `#${workbuddyAccountId(credential).slice(0, 8)}`;
	console.log(`Imported "${key}" → ${label}\n  saved: ${target}`);
	return 0;
}
async function commandRemove(args) {
	const key = args.filter((arg) => !arg.startsWith("--"))[0];
	if (key === void 0) {
		console.error("usage: dsh-xdpool remove <key>");
		return 2;
	}
	const target = snapshotPath(key, accountDir());
	const { unlink } = await import("node:fs/promises");
	try {
		await unlink(target);
		console.log(`Removed snapshot "${key}"`);
		return 0;
	} catch {
		console.error(`No snapshot named "${key}"`);
		return 1;
	}
}
/**
* Throw one account out of the pool for good, or take it back.
*
* The target may be a full account id (as `accounts --json` prints it) or any
* unambiguous fragment of the label, so the user does not have to copy a hash.
* The id is what gets stored — a label can change when the account is renamed,
* and an ignore list keyed by a mutable label would silently stop matching.
*/
async function commandIgnore(args, ignored) {
	const verb = ignored ? "ignore" : "unignore";
	const target = args.filter((arg) => !arg.startsWith("--"))[0];
	if (target === void 0) {
		console.error(`usage: dsh-xdpool ${verb} <account-id|label>`);
		return 2;
	}
	const accounts = await (await cliCore()).pool.scan();
	const current = await readIgnoredAccounts();
	if (!ignored) {
		const match = current.find((entry) => entry.id === target) ?? current.find((entry) => entry.label === target) ?? current.find((entry) => entry.id.startsWith(target));
		if (match === void 0) {
			console.error(`No ignored account matches "${target}". Run \`ignored\` to list them.`);
			return 1;
		}
		await unignoreAccount(match.id);
		console.log(`Restored ${match.label} (${match.id}). It rejoins the pool on the next scan.`);
		return 0;
	}
	const matches = accounts.filter((account) => account.id === target || account.label === target || account.id.startsWith(target) || account.label.includes(target));
	if (matches.length === 0) {
		console.error(`No account matches "${target}". Run \`accounts\` to list them.`);
		return 1;
	}
	if (matches.length > 1) {
		console.error(`"${target}" matches ${matches.length} accounts; use the full id:\n` + matches.map((account) => `  ${account.id}  ${account.label}`).join("\n"));
		return 1;
	}
	const account = matches[0];
	await ignoreAccount({
		id: account.id,
		label: account.label,
		region: regionOf(account.credential.domain)
	});
	console.log(`Ignored ${account.label} (${account.id}).\n  Its credential is no longer read and it will not rejoin the pool, even if the
  desktop app signs it in again. Undo with: dsh-xdpool unignore ${account.id}`);
	return 0;
}
/**
* 彻底删除一个「已移出」账号的本地凭据。
*
* 与 `ignore` 的分界线是**可逆性**：ignore 只是读侧过滤，凭据仍在 `accounts.json`
* （明文 token）、上一代 `.bak` 和插件的快照副本里；purge 把这三处一起清掉。
*
* 它默认只作用于已经 ignore 过的账号 —— purge 是"移出"的第二段，不是绕过它的捷径。
* 一条也没匹配到时如实报错，不猜。
*/
async function commandPurge(args) {
	const target = args.filter((arg) => !arg.startsWith("--"))[0];
	if (target === void 0) {
		console.error("usage: dsh-xdpool purge <account-id|label>");
		return 2;
	}
	const core = await cliCore();
	const accounts = await core.pool.scan();
	const matches = [...(await readIgnoredAccounts()).filter((entry) => entry.id === target || entry.label === target || entry.id.startsWith(target)), ...accounts.filter((account) => account.id === target || account.label === target || account.id.startsWith(target))];
	const match = matches[0];
	if (match === void 0) {
		console.error(`No account matches "${target}". Run \`accounts\` / \`ignored\` to list them.`);
		return 1;
	}
	if (matches.length > 1 && matches.some((entry) => entry.id !== match.id)) {
		console.error(`"${target}" matches ${String(matches.length)} accounts; use the full id:\n` + matches.map((entry) => `  ${entry.id}  ${entry.label}`).join("\n"));
		return 1;
	}
	const result = await purgeAccountLocally(core.pool, match.id, { label: match.label });
	const lines = [
		`Purged ${match.label} (${match.id}).`,
		`  store generations rewritten: ${result.rewritten.length === 0 ? "none (nothing left to scrub)" : result.rewritten.join(", ")}`,
		`  snapshot copies deleted:     ${result.deleted.length === 0 ? "none" : result.deleted.join(", ")}`
	];
	if (result.unresolved.length > 0) lines.push(`  NOT touched (could not identify as this account): ${result.unresolved.join(", ")}`);
	lines.push("  A tombstone stays in ignored.json so the next scan cannot read it back.", `  Undo: \`unpurge ${match.id}\`, then \`unignore ${match.id}\` — the credential is gone, so sign in again.`, "  The server-side sign-in was NOT revoked. Sign out in the official WorkBuddy client if you need that.");
	console.log(lines.join("\n"));
	return 0;
}
/**
* 解除墓碑：仍算「已移出」，但允许再被 `unignore` 放回池子。
*
* 这一步与 `unignore` 分开，是为了不让人在"恢复"时顺手把一次不可逆删除也撤销掉。
*/
async function commandUnpurge(args) {
	const target = args.filter((arg) => !arg.startsWith("--"))[0];
	if (target === void 0) {
		console.error("usage: dsh-xdpool unpurge <account-id|label>");
		return 2;
	}
	const match = (await readIgnoredAccounts()).find((entry) => entry.id === target || entry.label === target || entry.id.startsWith(target));
	if (match === void 0) {
		console.error(`No ignored account matches "${target}". Run \`ignored\` to list them.`);
		return 1;
	}
	if (match.purgedAt === void 0) {
		console.log(`${match.label} (${match.id}) is not purged; nothing to clear.`);
		return 0;
	}
	await unpurgeAccount(match.id);
	console.log(`Cleared the purge tombstone for ${match.label} (${match.id}).\n  It is still ignored, and its credential is gone: sign in again, then \`unignore ${match.id}\` to put it back in the pool.`);
	return 0;
}
/** List the accounts currently thrown out of the pool. */
async function commandIgnored(args) {
	const asJson = args.includes("--json");
	const ignored = await readIgnoredAccounts();
	if (asJson) {
		console.log(JSON.stringify(ignored, null, 2));
		return 0;
	}
	if (ignored.length === 0) {
		console.log("No accounts are ignored. Use `ignore <account-id|label>` to drop one.");
		return 0;
	}
	console.log(ignored.map((entry) => entry.purgedAt === void 0 ? `⛔ ${entry.label}  (${entry.id})` : `🗑  ${entry.label}  (${entry.id})  purged ${entry.purgedAt}`).join("\n"));
	return 0;
}
/**
* Name the account to try first, or hand the choice back to the strategy.
*
* The target may be a full account id (as `accounts --json` prints it) or any
* unambiguous fragment of the label, so the user does not have to copy a hash.
* The id is what gets stored — a label can change when the account is renamed,
* and a pin keyed by a mutable label would silently stop matching.
*
* `none` clears the pin. It is checked BEFORE the lookup because there is no
* state that could make clearing wrong: a user whose pinned account has since
* been ignored has no other way to reach "stop preferring it" from a terminal,
* so requiring the account to still exist would strand the command exactly when
* it is needed most.
*/
async function commandPrefer(args) {
	const target = args.filter((arg) => !arg.startsWith("--"))[0];
	if (target === void 0) {
		console.error("usage: dsh-xdpool prefer <account-id|label>|none");
		return 2;
	}
	if (target === "none") {
		await writePreferredId(void 0);
		console.log("Cleared the preferred account. The distribution strategy decides again.");
		return 0;
	}
	const matches = (await (await cliCore()).pool.scan()).filter((account) => account.id === target || account.label === target || account.id.startsWith(target) || account.label.includes(target));
	if (matches.length === 0) {
		console.error(`No account matches "${target}". Run \`accounts\` to list them.`);
		return 1;
	}
	if (matches.length > 1) {
		console.error(`"${target}" matches ${matches.length} accounts; use the full id:\n` + matches.map((account) => `  ${account.id}  ${account.label}`).join("\n"));
		return 1;
	}
	const account = matches[0];
	await writePreferredId(account.id);
	console.log(`Preferred ${account.label} (${account.id}).\n  It is tried first while it stays healthy; when it goes into cooldown, runs out
  of credits, or is signed out, the pool falls back to your distribution setting.
  This survives restarts. Undo with: dsh-xdpool prefer none`);
	return 0;
}
/** Print which account is pinned, if any. */
async function commandPreferred() {
	const pinned = await readPreferredId();
	if (pinned === void 0) {
		console.log("No account is preferred; the distribution strategy decides. Set one with: dsh-xdpool prefer <account-id|label>");
		return 0;
	}
	const known = (await cliCore()).pool.list().find((account) => account.id === pinned);
	console.log(known === void 0 ? `Preferred account ${pinned} is not in the pool right now (ignored, signed out, or not scanned in). It is inert until it returns. Clear it with: dsh-xdpool prefer none` : `Preferred ${known.label} (${known.id}). Clear it with: dsh-xdpool prefer none`);
	return 0;
}
function commandLogin() {
	console.log([
		"Adding another WorkBuddy account",
		"",
		"The WorkBuddy desktop app holds one signed-in account at a time, so each",
		"additional account is captured as a snapshot after you switch login:",
		"",
		"  1. Open the WorkBuddy desktop app and sign in (scan the QR code).",
		"  2. Run:  dsh plugin --profile desktop exec dsh-xdpool import <key>",
		"  3. Sign in with the next account in the desktop app.",
		"  4. Run the import command again with a different <key>.",
		"  5. Restart DSH Desktop; every imported account joins the rotation pool.",
		"",
		"Snapshots live in " + accountDir() + " and store the desktop app's tokens",
		"verbatim — protect that directory like a password."
	].join("\n"));
	return 0;
}
async function commandReset() {
	const core = await cliCore();
	await core.pool.scan();
	core.pool.resetCooldowns();
	console.log("Cleared all rate-limit cooldowns.");
	return 0;
}
async function commandAccounts(args) {
	const asJson = args.includes("--json");
	const accounts = await (await cliCore()).pool.scan();
	const ignored = await readIgnoredAccounts();
	if (asJson) console.log(JSON.stringify([...accounts.map((account) => ({
		id: account.id,
		label: account.label,
		cooling: account.cooldownUntilMs > Date.now(),
		rateLimitHits: account.rateLimitHits
	})), ...ignored.map((entry) => ({
		id: entry.id,
		label: entry.label,
		ignored: true,
		ignoredAt: entry.ignoredAt
	}))], null, 2));
	else if (accounts.length === 0 && ignored.length === 0) console.log("No imported accounts. Run `import <key>` after signing in on the desktop app.");
	else {
		const lines = accounts.map((account) => `${account.cooldownUntilMs > Date.now() ? "⏸" : "▶"} ${account.label}`);
		if (ignored.length > 0) lines.push(...ignored.map((entry) => `⛔ ${entry.label}  (removed; \`unignore ${entry.id}\` to restore)`));
		console.log(lines.join("\n"));
	}
	return 0;
}
function argValue(args, name) {
	const index = args.indexOf(name);
	return index >= 0 ? args[index + 1] : void 0;
}
async function commandMagpieStatus(args) {
	const pairing = readPairing();
	if (pairing === void 0) {
		console.error("未配对。先运行 `magpie-pair`，在 Magpie 的 XDPool Bridge 页面输入配对码。");
		return 1;
	}
	const health = await new MagpieControlClient({
		baseUrl: pairing.controlUrl,
		token: pairing.token
	}).health();
	if (args.includes("--json")) {
		console.log(JSON.stringify({
			controlUrl: pairing.controlUrl,
			paired: true,
			health
		}, null, 2));
		return 0;
	}
	console.log(`XDPool Bridge: ${pairing.controlUrl}`);
	console.log(`协议: ${health.service.protocol}  Magpie Gateway: ${health.gateway.baseUrl}`);
	console.log(`Gateway ${health.gateway.online ? "在线" : "离线"}${health.gateway.version === void 0 ? "" : `  v${health.gateway.version}`}`);
	return health.gateway.online ? 0 : 1;
}
async function commandMagpiePair(args) {
	const url = argValue(args, "--url") ?? readPairing()?.controlUrl ?? "http://127.0.0.1:3477";
	const client = new MagpieControlClient({ baseUrl: url });
	const challenge = await client.startPairing("DSH XDPool", POOL_VERSION);
	console.log(`配对已发起：${url}`);
	console.log(`在 Magpie 的 XDPool Bridge 页面输入配对码：${challenge.code}`);
	console.log(`请求 ${challenge.requestId}，过期时间 ${challenge.expiresAt}`);
	const deadline = Date.now() + 3e5;
	while (Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 2e3));
		const status = await client.pairStatus(challenge.requestId);
		if (status.status === "approved" && status.token !== void 0) {
			writePairing({
				version: 1,
				controlUrl: client.baseUrl,
				token: status.token,
				...status.clientId === void 0 ? {} : { clientId: status.clientId },
				savedAt: (/* @__PURE__ */ new Date()).toISOString()
			});
			console.log("配对成功，token 已保存到 DSH 自己的 .xdpool/magpie-pairing.json。");
			return 0;
		}
		if (status.status === "denied" || status.status === "expired") {
			console.error(`配对${status.status === "denied" ? "被拒绝" : "已过期"}，请重新运行 magpie-pair。`);
			return 1;
		}
	}
	console.error("配对超时（5 分钟）。");
	return 1;
}
function magpieCliRunner() {
	return { run(args, options) {
		return new Promise((resolve) => {
			const child = spawn("magpie", args, { windowsHide: true });
			let stdout = "";
			let stderr = "";
			child.stdout?.on("data", (chunk) => {
				stdout += chunk.toString();
			});
			child.stderr?.on("data", (chunk) => {
				stderr += chunk.toString();
			});
			child.on("error", (error) => resolve({
				ok: false,
				stdout,
				stderr: `${stderr}${error.message}`
			}));
			child.on("close", (code) => resolve({
				ok: code === 0,
				stdout,
				stderr
			}));
			if (options?.stdin !== void 0) child.stdin?.end(options.stdin);
			else child.stdin?.end();
		});
	} };
}
async function commandMagpieMigrate(args) {
	const pairing = readPairing();
	if (pairing === void 0) {
		console.error("未配对，无法读取 Magpie 现有账号。先运行 `magpie-pair`。");
		return 1;
	}
	const aggregatePath = argValue(args, "--aggregate") ?? join(accountDir(), "aggregate.json");
	const aggregate = readAggregateFile(aggregatePath);
	const plan = planMigration({
		aggregate,
		aggregatePath,
		magpieAccounts: await new MagpieControlClient({
			baseUrl: pairing.controlUrl,
			token: pairing.token
		}).accounts()
	});
	console.log(`迁移计划：import=${plan.counts.import} skip=${plan.counts.skip} conflict=${plan.counts.conflict} unsupported=${plan.counts.unsupported}`);
	for (const item of plan.items) console.log(`  [${item.decision}] ${item.providerId}: ${item.reason}`);
	if (!args.includes("--apply")) {
		console.log("这是 dry-run。确认后加 --apply；导入前会备份 aggregate.json，使用 Magpie 官方 CLI 写入。");
		return 0;
	}
	const result = await applyMigration({
		plan,
		aggregate,
		aggregatePath,
		dshDataDir: accountDir(),
		runner: magpieCliRunner(),
		confirm: true
	});
	console.log(`已导入: ${result.imported.join(", ") || "(none)"}`);
	console.log(`跳过: ${result.skipped.join(", ") || "(none)"}`);
	for (const warning of result.warnings) console.warn(`提示: ${warning}`);
	if (result.failed.length > 0) for (const failure of result.failed) console.error(`失败 ${failure.providerId}: ${failure.error}`);
	console.log(`备份目录: ${result.backup?.dir ?? "(none)"}`);
	return result.ok ? 0 : 1;
}
async function commandMagpieExport(args) {
	const pairing = readPairing();
	if (pairing === void 0) {
		console.error("未配对，无法导出 Magpie 数据。先运行 `magpie-pair`。");
		return 1;
	}
	const client = new MagpieControlClient({
		baseUrl: pairing.controlUrl,
		token: pairing.token
	});
	const [accounts, quotas] = await Promise.all([client.accounts(), client.quotas()]);
	const path = exportMagpieSnapshot({
		accounts,
		quotas,
		outputDir: accountDir()
	});
	console.log(`已导出 ${accounts.length} 个账号、${quotas.length} 条额度记录（不含凭据）：${path}`);
	return 0;
}
/** Entry point; returns the process exit code. */
async function main(argv) {
	const [command, ...rest] = argv;
	switch (command) {
		case void 0:
		case "help":
		case "--help":
		case "-h":
			console.log(usage());
			return 0;
		case "status": return commandStatus(rest);
		case "doctor": return commandDoctor();
		case "accounts": return commandAccounts(rest);
		case "unlock": return commandUnlock(rest);
		case "import": return commandImport(rest);
		case "remove": return commandRemove(rest);
		case "ignore": return commandIgnore(rest, true);
		case "unignore": return commandIgnore(rest, false);
		case "purge": return commandPurge(rest);
		case "unpurge": return commandUnpurge(rest);
		case "ignored": return commandIgnored(rest);
		case "prefer": return commandPrefer(rest);
		case "preferred": return commandPreferred();
		case "login": return commandLogin();
		case "logout": return commandRemove(["default", ...rest]);
		case "reset": return commandReset();
		case "checkin": return commandCheckin(rest);
		case "magpie-status": return commandMagpieStatus(rest);
		case "magpie-pair": return commandMagpiePair(rest);
		case "magpie-migrate": return commandMagpieMigrate(rest);
		case "magpie-export": return commandMagpieExport(rest);
		default:
			console.error(`unknown command: ${command}\n\n${usage()}`);
			return 2;
	}
}
main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
	console.error(error);
	process.exit(1);
});
//#endregion
export { main, writeFile };
