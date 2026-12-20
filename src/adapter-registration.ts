/**
 * Optional host-adapter registration helpers (#288).
 *
 * The host's `registerAdapter` is all-or-nothing and throws a structured
 * `LlmError` with code `DUPLICATE_ADAPTER` when one of the requested provider
 * ids is already owned by another plugin. Only that explicit conflict is safe
 * to skip for an optional channel adapter: the incumbent stays in place and
 * this plugin never receives a handle it could release later. Every other
 * failure must keep propagating to the caller's existing rollback path.
 *
 * @module dsh-xdpool/adapter-registration
 */
import type { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { AdapterHandle } from './adapter.ts'

/** A plain disposer, or one of the host's adapter handles. */
export type AdapterReleaser = () => void

/**
 * Whether a thrown value is the host's explicit duplicate-adapter conflict.
 *
 * Match the stable machine code (also exposed in `failure.code` on the host's
 * `LlmError`) rather than message text: a generic "already registered" error
 * or another adapter validation failure is not proof of an incumbent conflict.
 */
export function isDuplicateAdapterError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const candidate = error as { code?: unknown; failure?: { code?: unknown } | null }
  return candidate.code === 'DUPLICATE_ADAPTER' || candidate.failure?.code === 'DUPLICATE_ADAPTER'
}

/**
 * Register one optional adapter, skipping only an explicit duplicate conflict.
 *
 * On a duplicate the incumbent is left untouched, `onDuplicate` is notified,
 * and `undefined` is returned so cleanup has nothing of ours to release. Any
 * other throw is rethrown unchanged for the caller's normal rollback handling.
 */
export function registerOptionalAdapter<A extends LlmAdapter>(
  register: (providers: string[], adapter: A) => AdapterHandle,
  providers: readonly string[],
  adapter: A,
  onDuplicate: (error: unknown) => void = () => {},
): AdapterHandle | undefined {
  try {
    return register([...providers], adapter)
  } catch (error: unknown) {
    if (!isDuplicateAdapterError(error)) throw error
    onDuplicate(error)
    return undefined
  }
}

/** Release exactly the handles this plugin owns; skipped conflicts are absent. */
export function releaseAdapterHandles(handles: readonly (AdapterReleaser | undefined)[]): void {
  for (const release of handles) release?.()
}
