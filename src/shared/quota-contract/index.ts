/** Browser-safe public entry. Must NEVER import `node:*` modules. */

export {
  BRIDGE_ERROR_CODES,
  BRIDGE_SCHEMA_VERSION,
  isBridgeErrorCode,
  validateBridgeQuotaSnapshot,
} from './schema.ts'
export type {
  BridgeErrorCode,
  BridgeQuotaSnapshot,
  CheckinState,
  ExpiryKind,
  QuotaAccountSummary,
  QuotaAction,
  QuotaGroup,
  QuotaMetric,
  QuotaStatus,
  QuotaUnit,
  SnapshotValidationResult,
  ValidationIssue,
} from './schema.ts'

export {
  canonicalSnapshotJson,
  computeSnapshotId,
  sha256Pure,
  withSnapshotId,
} from './canonical-id.ts'
export type { HashFn } from './canonical-id.ts'

export {
  DEFAULT_EXPIRING_DAYS,
  classifyLegacyUnit,
  fromLegacyBridge,
  markSnapshotStale,
} from './from-legacy-bridge.ts'
export type {
  LegacyAccountEntry,
  LegacyAdapterOptions,
  LegacyBridgePayload,
  LegacyPartialError,
  LegacyQuotaEntry,
  LegacyQuotaWindow,
} from './from-legacy-bridge.ts'

export {
  UNKNOWN_TEXT,
  formatQuotaNumber,
  toQuotaCenterVM,
} from './to-quota-center-vm.ts'
export type {
  ActionVM,
  GroupVM,
  MetricVM,
  QuotaCenterBannerVM,
  QuotaCenterVM,
} from './to-quota-center-vm.ts'

export {
  exportDiagnosticSnapshot,
  loadFixtureSnapshot,
  looksLikeTokenValue,
  maskEmail,
  redactSnapshot,
} from './redact.ts'
export type { DiagnosticSnapshotExport, LoadFixtureResult } from './redact.ts'
