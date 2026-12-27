/**
 * Aggregate-lane settings store: the user's own provider keys, persisted in the
 * plugin's own data directory.
 *
 * WHY A FILE AND NOT THE SETTINGS DOCUMENT
 *
 * Everything else on the card lives in the settings section, and this
 * deliberately does not. Two reasons, in order of weight:
 *
 *   1. The CLI has no settings service. The ignore list already established the
 *      pattern (`src/ignored.ts`): a plugin-owned file, atomically written, read
 *      by both halves. Two write paths for one list is how they drift apart.
 *   2. These strings are CREDENTIALS. The settings document is validated and
 *      echoed to the browser by the host's own form renderer, and every schema
 *      change would become a migration risk for the user's API keys.
 *
 * The file is re-read on EVERY call rather than cached, so a CLI edit made while
 * the card is open is picked up without a reload — the same contract
 * `ignored.ts` documents for the ignore list.
 *
 * @module dsh-xdpool/store
 */
import { readFile, rename, unlink } from 'node:fs/promises'
// The sync reader below needs `readFileSync`, and `node:fs/promises` does not
// export one. A second import from `node:fs` is the honest way to get it.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dataRoots } from './ignored.ts'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { randomUUID } from 'node:crypto'
import { env } from 'node:process'
import { ensureSecretDir, writeSecretFile } from './file-perms.ts'
import { carryUnknownAggregateEntries, readRawJson, rescueUnreadableJson } from './data-guard.ts'
import { isDistributionStrategy } from './status-paths.ts'
import { withStoreLock } from './store-lock.ts'
import { withProcessLock } from './store-process-lock.ts'
import type { AggregateSettings, ProviderRecord, ProviderSetting } from './providers.ts'
import { getProvider, listProviderIds, PROVIDERS } from './providers.ts'
import { normalizeCombos, type ComboSetting } from './combos.ts'
import { normalizeGroups, type GroupSetting } from './group-routing.ts'
/**
 * The aggregate section as it lives on disk.
 *
 * Combos live in the same file rather than a second one: they only mean
 * anything in terms of the models the providers beside them serve, so a user who
 * clears a key and leaves a chain behind would be editing a dangling reference
 * in a file that no longer explains it. One document, one delete to undo.
 *
 * The LAN relay's settings live here too, for the same "one file to delete"
 * reason and because they hold a shared secret.
 */
export type AggregateStore = AggregateSettings & {
  combos?: readonly ComboSetting[]
  /** 路由组（阶段 B4）：与 combos 同一份文档，删一个文件即可全部撤销。 */
  groups?: readonly GroupSetting[]
  relay?: RelaySetting
}
/** Bumped only if the on-disk shape ever changes incompatibly. */
const STORE_VERSION = 1
/**
 * The LAN relay's own settings.
 *
 * Stored beside the aggregate keys rather than in the settings document for the
 * same reason the keys are: this holds a credential. The relay key is shown to
 * the user once so it can be pasted into another device, and the settings
 * document is echoed to the browser by the host's own form renderer — we would
 * rather that path never carried a shared secret.
 */
export interface RelaySetting {
  enabled?: boolean
  /** Bind address; only `127.0.0.1` and `0.0.0.0` are honoured. */
  host?: string
  port?: number
  /** URL-safe shared secret LAN clients authenticate with. */
  key?: string
  /**
   * Which models the gateway may serve, by gateway id (`buddy:hy3`,
   * `qoder:qfmodel`, `free:…`, `provider/model`).
   *
   * Absent and empty are DIFFERENT answers and the distinction is load-bearing:
   * absent means "no selection has ever been made, serve everything", so
   * upgrading does not silently break a gateway a device is already pointed at;
   * empty means "the user unticked everything", and is honoured as such.
   *
   * This is an allowlist enforced on the request, not just on the listing. A
   * relay key is one value shared by every device on the LAN, so "hidden from
   * /v1/models" would leave every other lane reachable to anything that guessed
   * an id — including the login channels, whose quota is this account's.
   */
  models?: string[]
  /**
   * 模型共享方式。'pool' = 按账号池启用列表（models 保留但不生效）；
   * 'custom' = 只放行 models。旧配置没有这个字段时按 models 是否存在推断，
   * 这样升级前存过列表的网关行为不变。
   */
  modelsMode?: 'pool' | 'custom'
}
export interface AggregateFile {
  version: number
  enabled?: boolean
  providers?: Record<string, ProviderSetting>
  combos?: unknown
  groups?: unknown
  relay?: unknown
}
/** A trimmed non-empty string, or ''. */
function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}
/** Where the aggregate settings live; undefined when no home directory resolves. */
export function aggregateSettingsPath(): string | undefined {
  // R5e：路径表来自 ignored.ts 的 dataRoots（空串的 DSH_HOME 视为未设置）。
  const dir = dataRoots(env, homedir()).aggregate
  if (dir === '') return undefined
  // CANONICAL PATH (R1a repair 1): resolve before use — the SAME value is the
  // lock key, the read target and the write target. `join` alone leaves a
  // relative DSH_HOME as a cwd-relative string, so `C:\dir` and `dir` (the same
  // directory from that cwd) produced TWO lock keys for ONE file and the two
  // queues interleaved (Codex W20 blocker 1). `resolve` normalises against cwd
  // exactly as every Node fs call would, so both spellings land on one queue.
  //
  // Deliberately NOT `realpath`: it would rewrite the string callers were given
  // (and change behaviour on symlinked homes) and add IO to every call.
  // Symlinked or case-variant directories that reach the same file but differ
  // as strings therefore remain two keys — a declared limitation, not
  // cross-process locking (that is R1c's scope).
  return resolvePath(join(dir, 'aggregate.json'))
}
/** Same as `aggregateSettingsPath`, but throwing when no home resolves: writers need one. */
function requireAggregateSettingsPath(): string {
  const path = aggregateSettingsPath()
  if (path === undefined) throw new Error('no home directory to store the aggregate settings in')
  return path
}
/** One provider's setting, normalised; an unknown id is dropped on read. */
function normalizeSetting(raw: unknown): ProviderSetting {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const value = raw as Record<string, unknown>
  const setting: ProviderSetting = {}
  if (typeof value.enabled === 'boolean') setting.enabled = value.enabled
  const key = text(value.apiKey)
  if (key !== '') setting.apiKey = key
  // The multi-key list. Read through the same cleaner as every other string list,
  // so a hand-edited file with a blank or duplicated entry cannot produce a
  // request guaranteed to 401. A one-entry list is dropped to keep the plain
  // shape, matching what `updateProviderSetting` writes.
  if (Array.isArray(value.apiKeys)) {
    const keys = stringList(value.apiKeys)
    const [only] = keys
    if (keys.length > 1) setting.apiKeys = keys
    else if (only !== undefined && setting.apiKey === undefined) setting.apiKey = only
  }
  // Which strategy spreads over those keys. Validated against the same vocabulary
  // the route enforces, so a stray value in the file is ignored rather than
  // carried into a decision nothing can act on.
  if (typeof value.distribution === 'string' && isDistributionStrategy(value.distribution.trim())) {
    setting.distribution = value.distribution.trim()
  }
  const baseUrl = text(value.baseUrl)
  if (baseUrl !== '') setting.baseUrl = baseUrl.replace(/\/+$/, '')
  if (Array.isArray(value.models)) {
    const models = stringList(value.models)
    if (models.length > 0) setting.models = models
  }
  if (Array.isArray(value.discovered)) {
    const discovered = stringList(value.discovered)
    if (discovered.length > 0) setting.discovered = discovered
  }
  // The OFF set behind a card's "编辑模型" list. Kept next to `discovered` and
  // for the same reason: without this pass-through the next unrelated save would
  // rewrite `aggregate.json` from this normalized view and silently switch every
  // model the user turned off back on.
  if (Array.isArray(value.disabledModels)) {
    const disabledModels = stringList(value.disabledModels)
    if (disabledModels.length > 0) setting.disabledModels = disabledModels
  }
  // Display label and per-model key tails (`xd apixd`). Both are written by
  // `syncApixdModels`; without this pass-through the next unrelated save would
  // rewrite `aggregate.json` from this normalized view and drop them, which is
  // the same silent-loss shape the top-level preservation exists to prevent.
  const modelLabels = recordMap(value.modelLabels, entry => text(entry) || undefined)
  if (modelLabels !== undefined) setting.modelLabels = modelLabels
  const modelKeys = recordMap(value.modelKeys, entry => {
    const tails = stringList(entry)
    return tails.length > 0 ? tails : undefined
  })
  if (modelKeys !== undefined) setting.modelKeys = modelKeys
  // The per-group half (`xd apixd`). Same pass-through rule: the split roster,
  // the group→key-tails map and the operator's group names are written by
  // `syncApixdModels`, and a save that forgot them would drop every group lane
  // back to the unioned `discovered` list the picker no longer uses.
  const groupModels = recordMap(value.groupModels, entry => {
    const ids = stringList(entry)
    return ids.length > 0 ? ids : undefined
  })
  if (groupModels !== undefined) setting.groupModels = groupModels
  const groupKeys = recordMap(value.groupKeys, entry => {
    const tails = stringList(entry)
    return tails.length > 0 ? tails : undefined
  })
  if (groupKeys !== undefined) setting.groupKeys = groupKeys
  const groupNames = recordMap(value.groupNames, entry => text(entry) || undefined)
  if (groupNames !== undefined) setting.groupNames = groupNames
  const groupLabels = recordMap(value.groupLabels, entry => {
    const labels = recordMap(entry, label => text(label) || undefined)
    return labels
  })
  if (groupLabels !== undefined) setting.groupLabels = groupLabels
  const addedAt = text(value.addedAt)
  if (addedAt !== '') setting.addedAt = addedAt
  // Which account the keys belong to. Kept, not derived: without it every read
  // would answer "owner unknown" and the single-account check upstream would
  // never have anything to compare against.
  const ownerMemberId = text(value.ownerMemberId)
  if (ownerMemberId !== '') setting.ownerMemberId = ownerMemberId
  return setting
}
/**
 * A `Record<string, T>` read from an untrusted value, keeping only the entries
 * whose key AND value are usable.
 *
 * `undefined` when nothing survives rather than `{}`: every caller here writes
 * the result back into a settings object, and an empty map would be stored as a
 * field that says nothing — the same reason `discovered: []` deletes the field.
 */
function recordMap<T>(
  value: unknown,
  read: (entry: unknown) => T | undefined,
): Record<string, T> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, T> = {}
  for (const [rawKey, rawEntry] of Object.entries(value as Record<string, unknown>)) {
    const key = text(rawKey)
    if (key === '') continue
    const entry = read(rawEntry)
    if (entry === undefined) continue
    out[key] = entry
  }
  return Object.keys(out).length === 0 ? undefined : out
}
/** A de-duplicated list of non-empty trimmed strings from an untrusted array. */
function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of value) {
    const id = text(raw)
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}
/**
 * Read the store.
 *
 * Never throws: a missing file is a fresh install, and a corrupt one is a
 * recoverable user mistake. A provider id the registry no longer knows is
 * dropped rather than surfaced — the roster moves, and an unknown key must not
 * become an error the card cannot clear.
 */
export async function readAggregateSettings(): Promise<AggregateStore> {
  const path = aggregateSettingsPath()
  if (path === undefined) return {}
  return readAggregateStoreAt(path)
}
/** Read the store on the synchronous path; same rules, no cache. */
export function readAggregateSettingsSync(): AggregateStore {
  const path = aggregateSettingsPath()
  if (path === undefined) return {}
  try {
    return normalizeStore(JSON.parse(readFileSync(path, 'utf8')) as unknown)
  } catch {
    return {}
  }
}
/** Read the store from an already-resolved path; same rules, no cache. */
async function readAggregateStoreAt(path: string): Promise<AggregateStore> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch {
    return {}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  return normalizeStore(parsed)
}
/**
 * 写前读取状态（F02）：五个互斥答案，不再把一切异常折叠成「空」。
 *   missing    = 文件不存在（正常新建）
 *   blank      = 存在但只有空白（与 missing 同权：不救援、不声明备份）
 *   readable   = 存在且是合法 JSON
 *   unreadable = 存在、非空、解析失败（需要救援）
 *   readError  = 读取本身失败（EACCES 等）——绝不当成「不存在」覆盖
 */
type AggregateDiskState =
  | { kind: 'missing' }
  | { kind: 'blank' }
  | { kind: 'readable' }
  | { kind: 'unreadable' }
  | { kind: 'readError'; code: string }

function readAggregateDiskState(path: string): AggregateDiskState {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'readError', code: code ?? 'UNKNOWN' }
  }
  if (raw.trim() === '') return { kind: 'blank' }
  try {
    JSON.parse(raw)
    return { kind: 'readable' }
  } catch {
    return { kind: 'unreadable' }
  }
}
/** Shape an untrusted document into the settings type, dropping unknown ids. */
export function normalizeStore(parsed: unknown): AggregateStore {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const file = parsed as Partial<AggregateFile> & Record<string, unknown>
  const store: AggregateStore = {}
  if (typeof file.enabled === 'boolean') store.enabled = file.enabled
  const providers: Record<string, ProviderSetting> = {}
  if (file.providers !== null && typeof file.providers === 'object' && !Array.isArray(file.providers)) {
    for (const [id, raw] of Object.entries(file.providers as Record<string, unknown>)) {
      if (!getProvider(id)) continue
      providers[id] = normalizeSetting(raw)
    }
  }
  if (Object.keys(providers).length > 0) store.providers = providers
  // Chains are normalised rather than rejected when malformed: a chain the
  // catalogs can no longer satisfy is a user mistake to be edited, not a reason
  // to also throw away the API keys stored beside it.
  const combos = normalizeCombos(file.combos)
  if (combos.length > 0) store.combos = combos
  // 路由组：与 combos 一样「规范化而非拒绝」，坏项丢弃、好项保留。
  const groups = normalizeGroups(file.groups)
  if (groups.length > 0) store.groups = groups
  const relay = normalizeRelay(file.relay)
  if (relay !== undefined) store.relay = relay
  return store
}
/**
 * The relay setting, normalised; undefined when there is nothing to remember.
 *
 * A half-written section is dropped field by field rather than rejected whole,
 * for the same reason the chains are: the relay shares this file with the API
 * keys, and one bad field must not cost the user both.
 */
function normalizeRelay(raw: unknown): RelaySetting | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  const relay: RelaySetting = {}
  if (typeof value.enabled === 'boolean') relay.enabled = value.enabled
  const host = text(value.host)
  if (host !== '') relay.host = host
  if (typeof value.port === 'number' && Number.isInteger(value.port)) relay.port = value.port
  const key = text(value.key)
  if (key !== '') relay.key = key
  // An EMPTY array is preserved on purpose: it is the user's answer ("nothing"),
  // and collapsing it to "absent" would silently re-open the whole gateway.
  // Non-string entries are dropped rather than rejected, because this file also
  // holds the API keys and one bad entry must not cost the user both.
  if (Array.isArray(value.models)) {
    relay.models = normalizeRelayModels(value.models)
  }
  // 模型共享方式：'pool' = 按账号池启用列表（models 留着但不生效）；'custom' = 只放行 models。
  // 旧配置没有这个字段，读的地方按 models 是否存在推断。
  if (value.modelsMode === 'pool' || value.modelsMode === 'custom') relay.modelsMode = value.modelsMode
  return Object.keys(relay).length === 0 ? undefined : relay
}
/**
 * A shared-model list, cleaned: trimmed, de-duplicated, non-strings dropped.
 *
 * One helper for both doors into the field — reading the file and merging a
 * patch — so a list saved from the card is stored exactly as a list loaded from
 * disk would be, and the gateway cannot see two spellings of one selection.
 */
function normalizeRelayModels(raw: readonly unknown[]): string[] {
  return [...new Set(
    raw
      .map(entry => text(entry))
      .filter(entry => entry !== ''),
  )]
}
/**
 * The transaction's own read (R1b / F02). Unlike `readAggregateStoreAt` — a tolerant
 * reader for callers — a read that FAILS here must stop the write: merging onto `{}`
 * would silently drop every known field (the providers' API keys included), and the
 * synchronous pre-write check in `writeAggregateStoreAt` may well succeed a moment
 * later and never notice. The one tolerated outcome is a missing file: a normal
 * first write. Unparseable content stays tolerated too — the strict rescue in
 * `writeAggregateStoreAt` owns that case.
 */
async function readAggregateStoreForWrite(path: string): Promise<AggregateStore> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    const code = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN'
    throw new Error(`aggregate.json 读取失败（${code}），已拒绝写入以保护原件`)
  }
  try {
    return normalizeStore(JSON.parse(raw))
  } catch {
    return {}
  }
}
/**
 * Run one read-modify-write cycle on the aggregate store under the path's lock.
 *
 * WHY (F01 / E01, architecture-audit.md): `saveGroups` and `saveCombos` each used
 * to read the snapshot, merge their own field and write the whole document back,
 * with no mutual exclusion between the read and the write — and every writer
 * staged through the SAME `${path}.tmp`. Two successful saves could keep only one
 * of the two edits (E01: 11 of 12 rounds), or leave the file unparseable when the
 * writers overwrote each other's staging file mid-rename.
 *
 * The transaction contract:
 *   - the canonical path is resolved ONCE, at entry, so a mid-flight `DSH_HOME`
 *     change can no longer split one save across two files;
 *   - the lock spans reading the LATEST snapshot, merging, carrying the unknown
 *     fields, writing an independent temp file and the final rename;
 *   - the internal write (`writeAggregateStoreAt`) never re-enters the lock —
 *     the whole-list write queues through the same chain, but the transaction
 *     body calls it directly;
  *   - everything that may wait on the world (model discovery, catalog refresh,
  *     listener callbacks) stays OUTSIDE: callers do it after the save resolves.
  *
  * R1c：进程内队列之外再套一层跨进程互斥（见 store-process-lock.ts）。宿主、
  * CLI 或第二个实例各自都有独立的进程内队列，单靠 `withStoreLock` 挡不住两个
  * 进程各读一份旧快照后整体换档。两层锁的覆盖范围相同：从读取最新快照之前
  * 开始，到合并、坏档救援、写临时文件并换档之后结束。
 */
async function withAggregateStoreTransaction(
  work: (current: AggregateStore) => Promise<AggregateStore>,
): Promise<AggregateStore> {
  const path = requireAggregateSettingsPath()
  return withStoreLock(path, async () => {
    return withProcessLock(path, async () => {
      const current = await readAggregateStoreForWrite(path)
      const next = await work(current)
      await writeAggregateStoreAt(path, next)
      return next
    })
  })
}
/**
 * The raw write, WITHOUT taking the lock. Callers already hold the path's
 * transaction: re-entering `withStoreLock` here would deadlock on its own
 * promise chain.
 *
 * The temp file is UNIQUE per write (`aggregate.json.<uuid>.tmp`) instead of the
 * shared sibling `.tmp` — two writers must never be able to interleave bytes in
 * one staging file, which is the corruption half of F01. A failed write removes
 * its own temp (best effort), so a crash leaves either the old file or nothing.
 */
async function writeAggregateStoreAt(path: string, settings: AggregateStore): Promise<void> {
  // Owner-only: this document holds every third-party `apiKey` the user pasted.
  // The mode goes on the TEMP file so the rename carries it across, which is the
  // whole reason the write is staged.
  await ensureSecretDir(dirname(path))
  const document: AggregateFile = { version: STORE_VERSION, ...settings }
  // 兼容性保护（2.7.x 老用户升级时审计出来的「下一次保存静默抹掉」问题）：
  //   1. 磁盘上的文件读不懂（手改坏了、写到一半断电）时，readAggregateSettings 当它是空的，
  //      这次保存就会把所有 API Key 盖掉 —— R1b 起：写前先判状态，损坏时用严格救援
  //      （唯一副本 + 逐字节验证 + 不覆盖既有救援文件），救援失败则拒绝本次写入，
  //      原件逐字节不变；读失败（EACCES 等）绝不当作「不存在」覆盖。
  //   2. 注册表不认识的厂商 id、当前版本不认识的顶层字段，normalize 读的时候跳过了，
  //      这里把它们原样带回去，而不是在这次保存时永久丢掉。认识的字段一律以本次为准。
  const diskState = readAggregateDiskState(path)
  if (diskState.kind === 'readError') {
    throw new Error(`aggregate.json 读取失败（${diskState.code}），已拒绝写入以保护原件`)
  }
  if (diskState.kind === 'unreadable') {
    const rescue = rescueUnreadableJson(path)
    if (!rescue.ok) {
      throw new Error(`aggregate.json 原文损坏且救援失败，已拒绝写入以保护原件：${rescue.reason}`)
    }
  }
  const file = carryUnknownAggregateEntries(
    readRawJson(path),
    document as unknown as Record<string, unknown>,
    id => Boolean(getProvider(id)),
  )
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    await writeSecretFile(temp, `${JSON.stringify(file, null, 2)}\n`)
    await rename(temp, path)
  } catch (error) {
    // 换档失败时清掉自己那份临时文件（可能已写入一部分）；原件未动，错误照常传播。
    try { await unlink(temp) } catch { /* 目标不存在或不可删，都不改变本次失败 */ }
    throw error
  }
}
/**
 * Replace the whole store. Queues on the same per-path lock as every other
 * writer (so a concurrent `saveGroups` merges on top of THIS document rather
 * than racing it), while keeping the explicit-replacement contract: fields the
 * caller omitted are gone afterwards — a whole-list write is not a merge.
 */
export async function writeAggregateSettings(settings: AggregateStore): Promise<void> {
  const path = requireAggregateSettingsPath()
  await withStoreLock(path, () => withProcessLock(path, () => writeAggregateStoreAt(path, settings)))
}
/**
 * Merge one provider's patch into the store and write it back.
 *
 * Read-modify-write, not a full overwrite: the card sends one provider per
 * request, so two tabs editing two providers must not clobber each other. An
 * `apiKey` of '' CLEARS the key rather than storing an empty string — a stored
 * empty key would read as "configured" in any view that only checks presence.
 */
export async function updateProviderSetting(
  providerId: string,
  /**
   * The fields to change, plus one INSTRUCTION that is not a stored field.
   *
   * `appendApiKey` is deliberately outside `ProviderSetting`: it is an operation
   * on the key list ("add this one after the ones already stored"), not a value
   * to persist. Modelling it as a stored field would put a stray key in the
   * document and, worse, would let a whole list be overwritten by a caller that
   * only ever saw a COUNT.
   */
  patch: Partial<ProviderSetting> & { appendApiKey?: string },
): Promise<AggregateStore> {
  const provider = getProvider(providerId)
  if (provider === null) throw new Error(`unknown provider: ${providerId}`)
  // Merge INSIDE the transaction so the patch lands on the latest snapshot
  // (another writer may have touched this very provider while we waited).
  return withAggregateStoreTransaction(async current => {
    const providers = { ...current.providers }
    const before = providers[providerId] ?? {}
    const after: ProviderSetting = { ...before }
    if (patch.enabled !== undefined) after.enabled = patch.enabled
    if (patch.baseUrl !== undefined) {
      const baseUrl = text(patch.baseUrl).replace(/\/+$/, '')
      if (baseUrl === '') delete after.baseUrl
      else after.baseUrl = baseUrl
    }
    if (patch.appendApiKey !== undefined) {
      // APPEND, not replace. The card cannot send the stored list (keys never leave
      // the host), so the only instruction it can give is "add this one". A
      // duplicate is dropped rather than stored twice: the same key listed twice
      // would make the retry loop spend two attempts on one credential and report
      // a rotation that never happened.
      const added = text(patch.appendApiKey)
      if (added !== '') {
        const existing = [...new Set([...providerApiKeys(after)])]
        if (!existing.includes(added)) existing.push(added)
        const first = existing[0]
        if (first !== undefined) {
          after.apiKey = first
          if (existing.length > 1) after.apiKeys = existing
          else delete after.apiKeys
        }
      }
    }
    // KEYS: two spellings, one stored truth.
    //
    // `apiKeys` wins when both are supplied, because it is the newer field and the
    // only one that can express alternates. Whichever arrives, the pair is kept
    // consistent afterwards: `apiKey` mirrors entry 0 (so an older reader, and the
    // redaction helper, still see a key) and `apiKeys` is dropped when it would be
    // a single entry, so a one-key provider keeps the plain shape on disk.
    //
    // An empty value CLEARS, in both spellings: a stored `''` would look like a
    // configured key to anything that only tests for presence.
    if (patch.apiKeys !== undefined || patch.apiKey !== undefined) {
      const incoming = patch.apiKeys !== undefined ? patch.apiKeys : [patch.apiKey ?? '']
      const keys = [...new Set(incoming.map(entry => text(entry)).filter(key => key !== ''))]
      const first = keys[0]
      if (first === undefined) {
        delete after.apiKey
        delete after.apiKeys
      } else {
        after.apiKey = first
        if (keys.length > 1) after.apiKeys = keys
        else delete after.apiKeys
      }
    }
    if (patch.models !== undefined) {
      const models = stringList(patch.models)
      if (models.length === 0) delete after.models
      else after.models = models
    }
    if (patch.distribution !== undefined) {
      // Validated at the route, so anything arriving here either names a strategy or
      // is being cleared. An empty string clears it back to the documented default
      // rather than storing a value nothing reads.
      const strategy = text(patch.distribution)
      if (strategy === '') delete after.distribution
      else after.distribution = strategy
    }
    if (patch.discovered !== undefined) {
      const discovered = stringList(patch.discovered)
      if (discovered.length === 0) delete after.discovered
      else after.discovered = discovered
    }
    // An EMPTY list clears the field rather than storing `[]` — the same
    // convention `discovered` and `apiKey` already follow: a stored empty array
    // reads as "set" to anything that only tests for presence.
    if (patch.disabledModels !== undefined) {
      const disabledModels = stringList(patch.disabledModels)
      if (disabledModels.length === 0) delete after.disabledModels
      else after.disabledModels = disabledModels
    }
    // Display-only label map, and the per-model key tails that decide which key
    // leads a turn. Both are cleared by writing an empty map, the same way an
    // empty `apiKey` clears the pair — a stored `{}` would read as "set".
    if (patch.modelLabels !== undefined) {
      const labels = recordMap(patch.modelLabels, entry => text(entry) || undefined)
      if (labels === undefined) delete after.modelLabels
      else after.modelLabels = labels
    }
    if (patch.modelKeys !== undefined) {
      const tails = recordMap(patch.modelKeys, entry => {
        const list = stringList(entry)
        return list.length > 0 ? list : undefined
      })
      if (tails === undefined) delete after.modelKeys
      else after.modelKeys = tails
    }
    // The per-group half. An empty map clears, like every other map here: a
    // stored `{}` would read as "set" and leave a picker group with no roster.
    if (patch.groupModels !== undefined) {
      const groupModels = recordMap(patch.groupModels, entry => {
        const ids = stringList(entry)
        return ids.length > 0 ? ids : undefined
      })
      if (groupModels === undefined) delete after.groupModels
      else after.groupModels = groupModels
    }
    if (patch.groupKeys !== undefined) {
      const groupKeys = recordMap(patch.groupKeys, entry => {
        const tails = stringList(entry)
        return tails.length > 0 ? tails : undefined
      })
      if (groupKeys === undefined) delete after.groupKeys
      else after.groupKeys = groupKeys
    }
    if (patch.groupNames !== undefined) {
      const names = recordMap(patch.groupNames, entry => text(entry) || undefined)
      if (names === undefined) delete after.groupNames
      else after.groupNames = names
    }
    if (patch.groupLabels !== undefined) {
      const labels = recordMap(patch.groupLabels, entry => recordMap(entry, label => text(label) || undefined))
      if (labels === undefined) delete after.groupLabels
      else after.groupLabels = labels
    }
    if (patch.ownerMemberId !== undefined) {
      // Which account owns the keys (see `ProviderSetting.ownerMemberId`).
      //
      // An empty value CLEARS the field, the same convention `apiKey` uses: a
      // binding whose owner is no longer known has to be able to go back to
      // "unknown". Without that, signing out could only overwrite the id with
      // another one, and the previous account's stamp would linger on a row that
      // no longer holds any of its keys.
      const owner = text(patch.ownerMemberId)
      if (owner === '') delete after.ownerMemberId
      else after.ownerMemberId = owner
    }
    // The first time a provider is touched it is stamped, so the settings page can
    // show when it joined without asking the user to fill in a date.
    if (after.addedAt === undefined) after.addedAt = new Date().toISOString()
    // A provider that ends up carrying nothing but its timestamp is REMOVED
    // instead of stored as a near-empty object. `configuredProviderIds` is what
    // the card's "已接入" list reads, and a key the user cleared would otherwise
    // keep its row on screen forever — the same failure as a removed account
    // staying in the pool.
    const meaningful = Object.keys(after).filter(key => key !== 'addedAt')
    if (meaningful.length === 0) delete providers[providerId]
    else providers[providerId] = after
    return { ...current, providers }
  })
}
/** Remove one provider's setting entirely (the card's "forget this key"). */
export async function clearProviderSetting(providerId: string): Promise<AggregateStore> {
  return withAggregateStoreTransaction(async current => {
    const providers = { ...current.providers }
    delete providers[providerId]
    const next: AggregateStore = { ...current, providers }
    if (Object.keys(providers).length === 0) delete next.providers
    return next
  })
}
/** Flip the lane's own master switch. */
export async function setAggregateEnabled(enabled: boolean): Promise<AggregateStore> {
  return withAggregateStoreTransaction(async current => ({ ...current, enabled }))
}
/**
 * Replace the whole chain list.
 *
 * Whole-list replacement rather than per-chain patches, because the card edits
 * chains as units (add a member, flip a strategy, delete the row) and a partial
 * merge would have to invent rules for "the user removed a member" — which is
 * indistinguishable from "the user removed the chain" once the ids are the same.
 * The list is normalised on the way in, so a chain the catalogs can never serve
 * is simply not written back.
 */
export async function saveCombos(raw: unknown): Promise<AggregateStore> {
  return withAggregateStoreTransaction(async current => {
    const combos = normalizeCombos(raw)
    const next: AggregateStore = { ...current }
    if (combos.length === 0) delete next.combos
    else next.combos = combos
    return next
  })
}
/** The stored chains, normalised; empty when the file has none. */
export function combosOf(store: AggregateStore): ComboSetting[] {
  return normalizeCombos(store.combos)
}
/** Save the routing groups; normalised the same way as combos (阶段 B4). */
export async function saveGroups(raw: unknown): Promise<AggregateStore> {
  return withAggregateStoreTransaction(async current => {
    const groups = normalizeGroups(raw)
    const next: AggregateStore = { ...current }
    if (groups.length === 0) delete next.groups
    else next.groups = groups
    return next
  })
}

/** The stored groups, normalised; empty when the file has none. */
export function groupsOf(store: AggregateStore): GroupSetting[] {
  return normalizeGroups(store.groups)
}

/** The stored relay section, normalised; undefined when unset. */
export function relayOf(store: AggregateStore): RelaySetting | undefined {
  return store.relay
}
/**
 * Merge a relay patch and write it back.
 *
 * `key` of '' CLEARS the key rather than storing an empty string: an empty key
 * reads as "configured" in any view that only checks presence, and a relay with
 * no key must refuse every request rather than accept them.
 */
export async function updateRelaySetting(patch: Partial<RelaySetting>): Promise<AggregateStore> {
  return withAggregateStoreTransaction(async current => {
    const before = current.relay ?? {}
    const after: RelaySetting = { ...before }
    if (patch.enabled !== undefined) after.enabled = patch.enabled
    if (patch.host !== undefined) {
      const host = text(patch.host)
      if (host === '') delete after.host
      else after.host = host
    }
    if (patch.port !== undefined) {
      const port = patch.port
      // Three distinct cases, deliberately not one range check. A port out of
      // range is a typo and is IGNORED, so one bad field cannot move the listener
      // away from the address the user configured; `0` is not a typo but the card's
      // "forget my settings" value and CLEARS the field, which drops back to the
      // default rather than to whatever it happened to be before.
      if (Number.isInteger(port) && port > 0 && port < 65_536) after.port = port
      else if (port === 0) delete after.port
    }
    if (patch.key !== undefined) {
      const key = text(patch.key)
      if (key === '') delete after.key
      else after.key = key
    }
    if (patch.models !== undefined) {
      // Stored as written, INCLUDING `[]`: an empty list is the user unticking
      // everything, and the gateway reads the same absent-vs-empty rule back. An
      // absent field leaves the stored list alone, so a save of the address or the
      // key never reopens a closed gateway.
      after.models = normalizeRelayModels(patch.models)
    }
    if (patch.modelsMode === 'pool' || patch.modelsMode === 'custom') after.modelsMode = patch.modelsMode
    const next: AggregateStore = { ...current }
    // A section that carries nothing is removed instead of saved as `{}`: the card
    // reads presence to decide whether the relay has ever been configured, and an
    // empty object would leave that row on screen forever.
    if (Object.keys(after).length === 0) delete next.relay
    else next.relay = after
    return next
  })
}
/** One provider's saved setting, or `{}`. */
export function providerSettingOf(store: AggregateStore, providerId: string): ProviderSetting {
  const setting = store.providers?.[providerId]
  return setting ?? {}
}
/**
 * Every usable key a provider holds, preferred first.
 *
 * One reader for two spellings. A config written before multi-key support has
 * only `apiKey`; one written by the multi-key card has `apiKeys` with a mirrored
 * `apiKey`. Both must answer the same list, deduplicated, with blanks dropped — a
 * blank entry is a request guaranteed to 401 and, worse, would make the card
 * believe the provider is configured.
 *
 * Order is meaningful: entry 0 is the preferred key, the rest are alternates.
 */
export function providerApiKeys(setting: ProviderSetting): readonly string[] {
  const list = Array.isArray(setting.apiKeys) ? setting.apiKeys : []
  const out: string[] = []
  const seen = new Set<string>()
  // `apiKeys` first, then the legacy single field, so a store written by the
  // older card still answers one key and a store holding both cannot duplicate.
  for (const raw of [...list, setting.apiKey]) {
    const key = text(raw)
    if (key === '' || seen.has(key)) continue
    seen.add(key)
    out.push(key)
  }
  return out
}

/**
 * The order to TRY this provider's keys in, per the chosen strategy.
 *
 * `priority` (the default) is the stored order, which is also what the retry loop
 * walks: the preferred key first, then the alternates. The other four strategies
 * reorder the FIRST attempt only — the alternates behind it still follow in
 * stored order, because the point of a fallback is to reach a working key quickly,
 * not to shuffle the whole list on every attempt.
 *
 * Deliberately a pure function of `(keys, strategy, picker)`: the pool lane's
 * strategies depend on live account state, which keys do not have. `picker`
 * returns a float in [0,1) so a test can drive the random branches.
 */
export function orderApiKeys(
  keys: readonly string[],
  strategy: string | undefined,
  picker: () => number = Math.random,
): readonly string[] {
  if (keys.length <= 1) return keys
  const [first, ...rest] = keys
  if (first === undefined) return keys
  switch (strategy) {
    case 'round-robin': {
      // Rotate: the least-recently-first key leads this time. Without shared
      // state the honest approximation is a random start, which spreads the load
      // evenly over a session instead of always hammering entry 0.
      const at = Math.floor(picker() * keys.length)
      const index = at < 0 || at >= keys.length ? 0 : at
      return [...keys.slice(index), ...keys.slice(0, index)]
    }
    case 'balanced': {
      // Same idea, chosen for even spread rather than strict rotation.
      const at = Math.floor(picker() * keys.length)
      const index = at < 0 || at >= keys.length ? 0 : at
      return [...keys.slice(index), ...keys.slice(0, index)]
    }
    case 'expiry':
      // Keys carry no expiry this lane can read, so "use the one with the most
      // life left" has no input. Answering the stored order is the honest
      // fallback rather than inventing an ordering.
      return keys
    case 'sticky':
      // Pinning belongs to a conversation, not to a key list; one request is one
      // stick. The stored order is the correct answer here.
      return keys
    case 'priority':
    default:
      return keys
  }
}
/**
 * Whether a provider could serve a model right now.
 *
 * Keyless and local providers are usable with nothing configured; `oauth` and
 * `adc` never are, because their tokens are minted by a sign-in flow this lane
 * does not drive — and `defaultHeaders` would not even attach a pasted key, so
 * the row would be a guaranteed 401.
 */
export function providerAuthUsable(provider: ProviderRecord, setting: ProviderSetting): boolean {
  if (provider.auth.kind === 'oauth' || provider.auth.kind === 'adc') return false
  if (provider.auth.kind === 'apiKey') return providerApiKeys(setting).length > 0
  return true
}
/**
 * Whether a provider contributes models right now.
 *
 * An explicit flag always wins — that is the user's own decision and nothing
 * overrides it. With no flag the answer is NO, for every vendor, with one
 * deliberate exception: pasting a key IS the act of opting in, so a provider
 * holding a usable key counts as on.
 *
 * This replaced "absent means on", which drew the whole seventy-six-vendor
 * roster with every switch already flipped. The user asked for the opposite:
 * the rows are a directory of vendors to CHOOSE from, and a page where
 * everything looks enabled says nothing about what is actually configured —
 * the one vendor that was set up looked exactly like the seventy-five that
 * were not. A keyless vendor stays off too, because "needs no credential" is
 * not the same as "belongs in my pool"; `opencode` alone would otherwise drop
 * seventy-four models into the picker for someone who never asked for them.
 */
export function providerEnabled(provider: ProviderRecord, setting: ProviderSetting): boolean {
  if (setting.enabled !== undefined) return setting.enabled
  return provider.auth.kind === 'apiKey' && providerAuthUsable(provider, setting)
}
/** Every provider with its state, in registry order; the settings page's list. */
export function listProviderStates(store: AggregateStore): {
  provider: ProviderRecord
  setting: ProviderSetting
  usable: boolean
}[] {
  const out: { provider: ProviderRecord; setting: ProviderSetting; usable: boolean }[] = []
  for (const provider of PROVIDERS) {
    const setting = providerSettingOf(store, provider.id)
    out.push({ provider, setting, usable: providerAuthUsable(provider, setting) })
  }
  return out
}
/** Provider ids the user has actually configured, in registry order. */
export function configuredProviderIds(store: AggregateStore): string[] {
  const known = new Set<string>(store.providers ? Object.keys(store.providers) : [])
  const out: string[] = []
  for (const id of listProviderIds()) if (known.has(id)) out.push(id)
  return out
}
