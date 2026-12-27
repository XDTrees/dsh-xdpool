/**
 * 按需增删 `xd apixd` 的「一个分组 = 一个 provider」车道。
 *
 * WHY THIS IS A MODULE OF ITS OWN
 *
 * The lane set is not known at startup: it is whatever groups the user's bound
 * keys belong to, and that changes every time a key is created, deleted or the
 * account is signed out. Anything that adds loopback listeners has to be held to
 * two rules, and both are easy to get wrong inside a host callback:
 *
 *  1. an unchanged group keeps its listener — recreating one per settings apply
 *     leaks a port each time;
 *  2. a retired group CLOSES its listener — leaving it open keeps a handler alive
 *     for a group whose key is gone.
 *
 * Kept pure (a map, a desired set and a factory) so both rules are testable
 * without booting the host.
 *
 * @module dsh-xdpool/apixd-lanes
 */

/** Anything the reconciler may own: one lane, with a way to let it go. */
export interface ApixdLane {
  release: () => void
}

export interface ApixdLaneDiff {
  /** Group ids registered by this pass. */
  added: number[]
  /** Group ids retired by this pass (their listener has been closed). */
  removed: number[]
}

/**
 * Bring `lanes` in line with `desired`.
 *
 * Retire first, then register: a group id can move between groups in principle,
 * and closing before opening means two listeners for one id are never alive at
 * the same moment. A `create` that throws is treated as "not registered" and the
 * reconciler keeps the rest — one broken group must not cost the others.
 */
export function reconcileApixdLanes<T extends ApixdLane>(
  lanes: Map<number, T>,
  desired: Iterable<number>,
  create: (groupId: number) => T | undefined,
): ApixdLaneDiff {
  const wanted = new Set(desired)
  const removed: number[] = []
  for (const [groupId, lane] of [...lanes]) {
    if (wanted.has(groupId)) continue
    lanes.delete(groupId)
    try {
      lane.release()
    } catch {
      // Already disposed (a plugin reload raced this pass): nothing to close.
    }
    removed.push(groupId)
  }
  const added: number[] = []
  for (const groupId of wanted) {
    if (lanes.has(groupId)) continue
    const lane = create(groupId)
    if (lane === undefined) continue
    lanes.set(groupId, lane)
    added.push(groupId)
  }
  added.sort((left, right) => left - right)
  removed.sort((left, right) => left - right)
  return { added, removed }
}
