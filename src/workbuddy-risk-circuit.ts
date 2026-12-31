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
export const WORKBUDDY_RISK_CIRCUIT_WINDOW_MS = 120_000

const circuitUntilMs = new Map<'cn', number>()

/** Open (or extend) the CN background-chat circuit. Global is intentionally a no-op. */
export function tripWorkBuddyRiskCircuit(
  region: 'cn' | 'global',
  nowMs: number = Date.now(),
  windowMs: number = WORKBUDDY_RISK_CIRCUIT_WINDOW_MS,
): void {
  if (region !== 'cn') return
  circuitUntilMs.set('cn', Math.max(circuitUntilMs.get('cn') ?? 0, nowMs + windowMs))
}

/** Remaining circuit pause in ms (0 when closed or expired). */
export function workBuddyRiskCircuitRemainingMs(
  region: 'cn' | 'global' = 'cn',
  nowMs: number = Date.now(),
): number {
  if (region !== 'cn') return 0
  return Math.max(0, (circuitUntilMs.get('cn') ?? 0) - nowMs)
}

/** Whether the CN background-chat circuit is currently open. */
export function isWorkBuddyRiskCircuitOpen(
  region: 'cn' | 'global' = 'cn',
  nowMs: number = Date.now(),
): boolean {
  return workBuddyRiskCircuitRemainingMs(region, nowMs) > 0
}

/**
 * Chat-side session refusal that can indicate revocation rather than ordinary
 * token expiry: HTTP 401 (classified `session_dead`, never `soft_rate` or
 * `risk_blocked`) or a refusal carrying business code `12153`.
 */
export function isRiskChatSessionRefusal(input: {
  status: number
  kind: string
  message: string
}): boolean {
  if (input.kind !== 'session_dead') return false
  return input.status === 401 || input.message.includes('12153')
}

// ---------------------------------------------------------------------------
// 池级短窗熔断门（CN 同域）：60s 内 ≥2 个原本健康号确定性 12153/吊销 → 停派发 2 分钟
// ---------------------------------------------------------------------------

export const WORKBUDDY_POOL_BREAKER_WINDOW_MS = 60_000
export const WORKBUDDY_POOL_BREAKER_COOLDOWN_MS = 120_000
export const WORKBUDDY_POOL_BREAKER_ACCOUNT_THRESHOLD = 2

const poolBreakerHits = new Map<'cn', Map<string, number>>()
const poolBreakerUntilMs = new Map<'cn', number>()

/** 池级 CN 熔断剩余暂停时间（到期惰性归零自动恢复，不落盘、不跨进程连坐）。 */
export function workBuddyPoolBreakerRemainingMs(
  region: 'cn' | 'global' = 'cn',
  nowMs: number = Date.now(),
): number {
  if (region !== 'cn') return 0
  const until = poolBreakerUntilMs.get('cn') ?? 0
  if (until <= nowMs) {
    poolBreakerUntilMs.delete('cn')
    return 0
  }
  return until - nowMs
}

export function isWorkBuddyPoolBreakerOpen(
  region: 'cn' | 'global' = 'cn',
  nowMs: number = Date.now(),
): boolean {
  return workBuddyPoolBreakerRemainingMs(region, nowMs) > 0
}

/**
 * 记录一次池级确定性 `12153` / 肯定式吊销（仅统计 CN、只统计原本健康的号，由调用方判定健康）。
 *
 * 同一账号在窗口内重复命中只算 1 个号；达到 2 个不同账号时触发 2 分钟熔断。
 * 只有「刚触发」这一次会通过 `warn` 输出一条脱敏告警，避免连发多条。
 */
export function recordWorkBuddyPoolRevocation(input: {
  region: 'cn' | 'global'
  accountKey: string
  nowMs?: number
  warn?: (message: string) => void
}): { tripped: boolean; justOpened: boolean; accountCount: number; remainingMs: number } {
  if (input.region !== 'cn') return { tripped: false, justOpened: false, accountCount: 0, remainingMs: 0 }
  const now = input.nowMs ?? Date.now()
  const alreadyOpenMs = workBuddyPoolBreakerRemainingMs('cn', now)
  if (alreadyOpenMs > 0) {
    return { tripped: true, justOpened: false, accountCount: 0, remainingMs: alreadyOpenMs }
  }
  let hits = poolBreakerHits.get('cn')
  if (hits === undefined) {
    hits = new Map<string, number>()
    poolBreakerHits.set('cn', hits)
  }
  for (const [key, at] of hits) {
    if (now - at >= WORKBUDDY_POOL_BREAKER_WINDOW_MS || now < at - 1_000) hits.delete(key)
  }
  hits.set(input.accountKey, now)
  if (hits.size >= WORKBUDDY_POOL_BREAKER_ACCOUNT_THRESHOLD) {
    const accountCount = hits.size
    hits.clear()
    poolBreakerUntilMs.set('cn', now + WORKBUDDY_POOL_BREAKER_COOLDOWN_MS)
    input.warn?.(
      `dsh-xdpool: WorkBuddy CN pool breaker OPEN — ${String(accountCount)} previously healthy accounts hit `
        + `deterministic 12153/revocation within ${String(WORKBUDDY_POOL_BREAKER_WINDOW_MS / 1000)}s; `
        + `pausing CN pool dispatch for ${String(WORKBUDDY_POOL_BREAKER_COOLDOWN_MS / 1000)}s `
        + '(other channels and manual card management are unaffected).',
    )
    return {
      tripped: true,
      justOpened: true,
      accountCount,
      remainingMs: WORKBUDDY_POOL_BREAKER_COOLDOWN_MS,
    }
  }
  return {
    tripped: false,
    justOpened: false,
    accountCount: hits.size,
    remainingMs: 0,
  }
}

/** Test-only reset so module state never leaks between test cases. */
export function resetWorkBuddyRiskCircuitsForTests(): void {
  circuitUntilMs.clear()
  poolBreakerHits.clear()
  poolBreakerUntilMs.clear()
}
