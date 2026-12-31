/** Optional Node-only SHA-256 helpers. Import from `@xdpool/bridge-quota-contract/node`, never from browser code. */
import { createHash } from 'node:crypto'
import { canonicalSnapshotJson } from './canonical-id.ts'
import type { BridgeQuotaSnapshot } from './schema.ts'

export function sha256Node(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function computeSnapshotIdNode(snapshot: BridgeQuotaSnapshot | Record<string, unknown>): string {
  return sha256Node(canonicalSnapshotJson(snapshot))
}

export function withSnapshotIdNode<T extends BridgeQuotaSnapshot>(snapshot: T): T {
  return { ...snapshot, snapshotId: computeSnapshotIdNode(snapshot) }
}
