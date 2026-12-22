/**
 * Which channels a global "claim all" press touches, and how their answers
 * fold into one sentence.
 *
 * Kept out of the page component so the two rules that are easy to get wrong
 * are testable: a channel with no account is not attempted, and a channel with
 * its own check-in route must not also be sent to the pack (the pack answers
 * "unsupported provider" for those, which reads like a failure).
 *
 * @module dsh-xdpool/client/claim-all
 */

/** The shape of a roster entry this module needs. */
export interface ClaimTargetChannel {
  id: string
  name: string
  credits?: { claim?: boolean } | undefined
}
export interface ClaimTargetEntry {
  channel: ClaimTargetChannel
  accounts: readonly unknown[]
}

export type ClaimTargetKind = 'pack' | 'own' | 'doubao' | 'lane'

export interface ClaimTarget {
  provider: string
  name: string
  kind: ClaimTargetKind
}

/**
 * Channels to attempt, in page order.
 *
 * Doubao is included without a `claim` flag because its credits come from
 * campaign tasks behind its own automation route, not from the pack.
 *
 * `laneOf` answers which settings region a provider belongs to, or `undefined`
 * when it is not one of the two lanes this plugin serves itself. It is injected
 * rather than imported so this module stays free of the client bundle's other
 * dependencies — but it is required on purpose: a default that pretended
 * "nothing is a lane" would silently send `buddy` back to the pack, which is
 * exactly the #326 leftover this module is meant to prevent.
 *
 * A lane channel NEVER goes to the pack: `credits.claimAll` answers
 * "unsupported provider" for it and matches accounts against the pack's own
 * credential store, where none of this pool's ids exist. The one lane that
 * declares a daily claim keeps being claimed, through the plugin's own route
 * (`kind: 'lane'`); a status-only lane (WorkBuddy international) stays out of
 * the run, as before.
 */
export function claimTargetsOf(
  entries: readonly ClaimTargetEntry[],
  ownCheckinRoutes: Readonly<Record<string, string>>,
  laneOf: (provider: string) => string | undefined,
): readonly ClaimTarget[] {
  const targets: ClaimTarget[] = []
  for (const entry of entries) {
    if (entry.accounts.length === 0) continue
    const provider = entry.channel.id
    if (provider === 'doubao') {
      targets.push({ provider, name: entry.channel.name, kind: 'doubao' })
      continue
    }
    if (laneOf(provider) !== undefined) {
      if (entry.channel.credits?.claim === true) {
        targets.push({ provider, name: entry.channel.name, kind: 'lane' })
      }
      continue
    }
    if (ownCheckinRoutes[provider] !== undefined) {
      targets.push({ provider, name: entry.channel.name, kind: 'own' })
      continue
    }
    if (entry.channel.credits?.claim === true) {
      targets.push({ provider, name: entry.channel.name, kind: 'pack' })
    }
  }
  return targets
}

/** One channel's answer, already normalised into account counts. */
export interface ClaimOutcome {
  name: string
  claimed: number
  alreadyClaimed: number
  /**
   * Accounts with nothing to claim right now — the activity is closed
   * (`inactive`) or the upstream gave no verdict (`unknown`).
   *
   * Kept apart from `alreadyClaimed` on purpose: "this activity is not open" is
   * a different sentence from "you already collected today", and folding them
   * made the lane card say "今天已签 N 个" for accounts that never had a
   * reward to collect.
   */
  skipped?: number | undefined
  failed: number
  credit: number
  error?: string | undefined
}

export interface ClaimRunSummary {
  /** Channels that answered with anything at all. */
  channels: number
  claimed: number
  alreadyClaimed: number
  /**
   * Accounts that had nothing to claim at all (activity closed / no verdict).
   *
   * Summed here as well as counted per channel: a run where every channel was
   * skipped must not be reported as "nothing to claim" — that sentence is for a
   * run with no targets at all, and the two read very differently to a user
   * whose activity is simply not open yet.
   */
  skipped: number
  failed: number
  failures: readonly { name: string; error: string }[]
}

/** Sum a run's outcomes and keep the failure reasons, one per channel. */
export function summarizeClaimRun(outcomes: readonly ClaimOutcome[]): ClaimRunSummary {
  let claimed = 0
  let alreadyClaimed = 0
  let skipped = 0
  let failed = 0
  const failures: { name: string; error: string }[] = []
  for (const outcome of outcomes) {
    claimed += outcome.claimed
    alreadyClaimed += outcome.alreadyClaimed
    /* 没带这个字段的调用方（早期目标、pack 汇总）按 0 处理。 */
    skipped += outcome.skipped ?? 0
    failed += outcome.failed
    if (outcome.error !== undefined && outcome.error !== '') {
      failures.push({ name: outcome.name, error: outcome.error })
    } else if (outcome.failed > 0) {
      failures.push({ name: outcome.name, error: String(outcome.failed) })
    }
  }
  return { channels: outcomes.length, claimed, alreadyClaimed, skipped, failed, failures }
}
