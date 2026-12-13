/**
 * Two-step inline confirmation for destructive account actions.
 *
 * The native `window.confirm` dialog was the only modal left in the pool page,
 * and inside DSH Tauri it blocks the whole window. This reducer keeps the same
 * safety rule without a dialog:
 *
 *   first click  → arm this row (no action)
 *   second click → fire and disarm
 *   another row  → replaces the armed row, so at most one is armed at a time
 *
 * The UI is responsible for the 4-second timeout, ESC/outside-click/blur, and
 * cleanup on unmount; those are one `setTimeout` plus one listener each.
 *
 * @module dsh-xdpool/client/armed-delete
 */
export interface ArmedDeleteTransition {
  /** The row that should be armed after this click, or null. */
  armed: string | null
  /** True when this click is the confirming second click. */
  fire: boolean
}

/** How long an armed row stays armed without a second click. */
export const ARMED_DELETE_TIMEOUT_MS = 4_000

/**
 * Apply one click to the armed-row state.
 *
 * Keys are caller-owned (the pool uses `<provider>:<accountId>`); only equality
 * matters here.
 */
export function toggleArmedDelete(current: string | null, key: string): ArmedDeleteTransition {
  if (current === key) return { armed: null, fire: true }
  // A different row arrives: it replaces the previous one immediately.
  return { armed: key, fire: false }
}
