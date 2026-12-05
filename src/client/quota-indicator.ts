/**
 * The `quotaIndicator` switch and pure visual-state helpers for the native
 * composer quota indicator (`CreditDot`).
 *
 * Kept JSX-free so both tsconfigs (host + client) and unit tests can import it
 * directly without a browser DOM.
 *
 * The default is ON (fail-open): an unpopulated settings mirror or a locked-down
 * host keeps the existing experience intact; only the literal `false` hides the
 * indicator and unmounts its polling component.
 */

/** Settings field the switch writes (declared in the plugin Config schema). */
export const QUOTA_INDICATOR_FIELD = 'quotaIndicator'

/** The slice of the settings scope this module reads. */
interface QuotaIndicatorScope {
  getSnapshot(): { value?: unknown }
}

/**
 * Whether the native quota indicator near the model selector should be shown.
 *
 * Never throws: a locked-down host degrades to showing the indicator rather
 * than silently hiding it.
 */
export function readQuotaIndicator(scope: QuotaIndicatorScope | undefined): boolean {
  if (scope === undefined) return true
  try {
    const value = scope.getSnapshot().value
    if (value === null || typeof value !== 'object') return true
    return (value as Record<string, unknown>)[QUOTA_INDICATOR_FIELD] !== false
  } catch {
    return true
  }
}

/**
 * Fine-grained visual tone for the quota indicator.
 *
 * Separate from the legacy 3-value `data-state` (`alive` / `none` / `empty`) so
 * existing contracts stay intact while the icon and tooltip clearly distinguish
 * healthy, low, depleted, error, no-data, loading, and unmetered states.
 */
export type QuotaTone = 'ok' | 'low' | 'empty' | 'error' | 'nodata' | 'loading' | 'unmetered'

export interface QuotaToneInput {
  readonly failed: boolean
  readonly hasSnapshot: boolean
  readonly metered: boolean
  readonly hasChannel: boolean
  readonly total: number | undefined
  readonly unit: string
  readonly baseline: number
  readonly spent: number | undefined
}

/**
 * Low-quota thresholds when no period baseline is known.
 *
 * Kept conservative so healthy accounts do not false-alarm while genuinely
 * tight balances surface early.
 */
const LOW_RATIO_THRESHOLD = 0.15
const LOW_POINTS_THRESHOLD = 100
const LOW_DOLLARS_THRESHOLD = 1
const LOW_TOKENS_THRESHOLD = 1_000_000

/**
 * Derive the indicator's visual tone from the current snapshot.
 *
 * Missing data NEVER collapses into `empty` or a fake `0%`: when the channel
 * cannot be resolved or its balance is unread, the tone is `nodata`.
 */
export function resolveQuotaTone(input: QuotaToneInput): QuotaTone {
  if (input.failed) return 'error'
  if (!input.hasSnapshot) return 'loading'
  if (!input.hasChannel) return 'nodata'
  if (!input.metered) return 'unmetered'
  if (input.total === undefined || !Number.isFinite(input.total)) return 'nodata'
  if (input.total <= 0) return 'empty'

  if (input.unit === '%' && input.total <= LOW_RATIO_THRESHOLD * 100) return 'low'
  if (input.baseline > 0 && input.spent !== undefined && input.spent > 0) {
    const remainingRatio = input.total / input.baseline
    if (remainingRatio <= LOW_RATIO_THRESHOLD) return 'low'
  }
  if (input.unit === '美元' && input.total <= LOW_DOLLARS_THRESHOLD) return 'low'
  if (input.unit === 'token' && input.total <= LOW_TOKENS_THRESHOLD) return 'low'
  if (input.unit === '积分' && input.total <= LOW_POINTS_THRESHOLD) return 'low'
  return 'ok'
}

/**
 * Format a positive duration in milliseconds into a concise human-readable span.
 */
export function formatResetDuration(ms: number, locale: 'zh' | 'en' = 'zh'): string {
  const clamped = Math.max(0, Math.round(ms / 60_000))
  if (clamped < 1) return locale === 'en' ? '<1m' : '不到 1 分钟'
  const hours = Math.floor(clamped / 60)
  const mins = clamped % 60
  if (hours === 0) return locale === 'en' ? `${String(mins)}m` : `${String(mins)} 分钟`
  if (mins === 0) return locale === 'en' ? `${String(hours)}h` : `${String(hours)} 小时`
  return locale === 'en' ? `${String(hours)}h ${String(mins)}m` : `${String(hours)} 小时 ${String(mins)} 分`
}

/**
 * Map a host provider id (e.g. `xdpool`, `xdpool-global`, `xdpool-doubao`,
 * `channel-pack:trae`) to the channel lane id used by `CreditDot` and the
 * usage ledger (`buddy`, `workbuddy`, `doubao`, `trae`, ...).
 */
export function normalizeProviderId(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  const lower = trimmed.toLowerCase()
  if (lower === 'xdpool' || lower === 'workbuddy-xdpool') return 'buddy'
  if (lower === 'xdpool-global' || lower === 'workbuddy-xdpool-global') return 'workbuddy'
  if (lower === 'xdpool-free' || lower === 'workbuddy-xdpool-free') return 'free'
  if (lower === 'xdpool-aggregate' || lower === 'workbuddy-xdpool-aggregate') return 'aggregate'
  if (lower.startsWith('xdpool-')) return lower.slice('xdpool-'.length)
  if (lower.startsWith('workbuddy-xdpool-')) return lower.slice('workbuddy-xdpool-'.length)
  if (lower.startsWith('channel-pack:')) return lower.slice('channel-pack:'.length)
  if (lower.startsWith('channel-pack/')) return lower.slice('channel-pack/'.length)
  return lower
}

/**
 * Find the earliest future model-cooldown expiry from `status.accounts`.
 *
 * Reuses the already-fetched status payload without issuing any extra request.
 */
export function nearestCooldownUntil(
  status: Record<string, unknown> | undefined,
  now: number = Date.now(),
): number | undefined {
  if (status === undefined) return undefined
  const accounts = status['accounts']
  if (!Array.isArray(accounts)) return undefined
  let earliest: number | undefined
  for (const raw of accounts) {
    if (raw === null || typeof raw !== 'object') continue
    const cooldowns = (raw as Record<string, unknown>)['modelCooldowns']
    if (!Array.isArray(cooldowns)) continue
    for (const item of cooldowns) {
      if (item === null || typeof item !== 'object') continue
      const untilRaw = (item as Record<string, unknown>)['until']
      const ts = typeof untilRaw === 'number'
        ? untilRaw
        : typeof untilRaw === 'string'
          ? Date.parse(untilRaw)
          : Number.NaN
      if (!Number.isFinite(ts) || ts <= now) continue
      if (earliest === undefined || ts < earliest) earliest = ts
    }
  }
  return earliest
}
