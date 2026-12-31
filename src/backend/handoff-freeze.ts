/**
 * In-memory handoff freeze registry shared by the handoff machine and the Local
 * account pool / scheduler / web routes. Kept pure (zero fs/http imports) so the
 * account pool can consult `isHandoffFrozenAccount` without pulling route code.
 */
const handoffFrozenAccountIds = new Set<string>()

/** Local lane schedulers / check-in runners consult this to skip handed-off accounts. */
export function isHandoffFrozenAccount(sourceAccountId: string): boolean {
  return handoffFrozenAccountIds.has(sourceAccountId)
}

export function freezeHandoffAccountId(sourceAccountId: string): void {
  handoffFrozenAccountIds.add(sourceAccountId)
}

export function handoffFrozenAccountSnapshot(): string[] {
  return [...handoffFrozenAccountIds].sort()
}

export function resetHandoffFrozenRegistryForTests(): void {
  handoffFrozenAccountIds.clear()
}
