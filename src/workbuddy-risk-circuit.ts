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

/** Test-only reset so module state never leaks between test cases. */
export function resetWorkBuddyRiskCircuitsForTests(): void {
  circuitUntilMs.clear()
}
