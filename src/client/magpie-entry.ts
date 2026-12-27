/**
 * The `magpieEntry` switch: whether the Magpie pages get entries in the shell.
 *
 * This is the replacement for the old 「Local 模式 / Magpie 模式」 segmented
 * control that used to sit under the rail brand and in the compact top bar. That
 * control asked the user to pick a *mode* before they could see anything, and the
 * Magpie pages then replaced the whole shell (their own tab list, their own
 * header) — so "look at the Magpie fusion page" read as "leave everything else".
 *
 * The entry is now an ordinary tab that is either listed or not, and this flag is
 * the only thing that decides it.
 *
 * Two differences from the neighbouring `sidebarRow` / `quotaIndicator` modules,
 * both deliberate:
 *
 * 1. **The default is OFF, and the read is fail-closed.** Those two switches
 *    protect features that already existed for everyone, so an unpopulated mirror
 *    has to keep them on. Magpie is an opt-in surface for a separate desktop app;
 *    a host that has not populated the mirror has not opted in either.
 * 2. **It governs the UI only.** The backend `magpieMode` setting (build the pool
 *    against Magpie's gateway and skip the local Node lane) is untouched: turning
 *    this off hides a tab, it never rewrites what the plugin serves.
 *
 * Kept JSX-free so both tsconfigs and the unit tests can import it without a DOM.
 */

/** Settings field the switch writes (declared in the plugin Config schema). */
export const MAGPIE_ENTRY_FIELD = 'magpieEntry'

/** The slice of the settings scope this module reads. */
interface MagpieEntryScope {
  getSnapshot(): { value?: unknown }
}

/**
 * Whether the Magpie pages should be listed in the shell.
 *
 * Never throws: a locked-down host stops reading the mirror, and the documented
 * degradation there is "no Magpie entries", which is also the default.
 */
export function readMagpieEntry(scope: MagpieEntryScope | undefined): boolean {
  if (scope === undefined) return false
  try {
    const value = scope.getSnapshot().value
    if (value === null || typeof value !== 'object') return false
    return (value as Record<string, unknown>)[MAGPIE_ENTRY_FIELD] === true
  } catch {
    return false
  }
}
