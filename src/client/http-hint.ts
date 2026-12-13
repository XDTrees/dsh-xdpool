/**
 * Route-not-mounted guidance.
 *
 * `/dsh-xdpool/*` are host routes registered by the plugin's Local lane. When
 * the host boots before that lane is mounted (or a stale Local page survives a
 * switch to Magpie), every call falls through to the host's catch-all and comes
 * back 404. The fix is a full DSH restart, not a page reload — so a 404 gets one
 * explicit sentence, while 403/405/503/network failures keep their own copy.
 *
 * @module dsh-xdpool/client/http-hint
 */
import type { XdPoolSettingsKey } from './locales.ts'

type Translate = (key: XdPoolSettingsKey, params?: Record<string, unknown>) => string

/** True only for the "this route is not registered at all" status. */
export function isRouteNotMounted(status: number | null | undefined): boolean {
  return status === 404
}

/** The restart-DSH sentence, in the page's current locale. */
export function routeNotMountedHint(t: Translate | undefined): string {
  return t?.('error.routeNotMounted')
    ?? '本地插件服务路由未挂载（HTTP 404），请尝试彻底退出并重启 DSH 后重试。'
}

/** Append the 404 guidance to an existing line; any other status passes through. */
export function withRouteNotMountedHint(
  line: string,
  status: number | null | undefined,
  t: Translate | undefined,
): string {
  return isRouteNotMounted(status) ? `${line} ${routeNotMountedHint(t)}` : line
}

/**
 * Fallback for call sites that kept only the rendered line, not the status.
 *
 * A few pages format an error at the throw site (`HTTP ${status}`) and store
 * just the string. Matching the same marker they wrote is still 404-only, and
 * it avoids re-plumbing status through every action.
 */
export function textHasRouteNotMounted(line: string): boolean {
  return /(?:HTTP|http)\s*404\b/u.test(line)
}

export function withRouteNotMountedHintFromText(line: string, t: Translate | undefined): string {
  return textHasRouteNotMounted(line) ? `${line} ${routeNotMountedHint(t)}` : line
}
