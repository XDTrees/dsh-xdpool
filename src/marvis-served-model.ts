/**
 * Lightweight in-memory record of which real model each Marvis slot last served.
 *
 * Marvis takes a slot name as `model` (`main-auto`) and reports the real model it routed to
 * in the response's `model` field. That observation is useful on the model card, but writing
 * it into the verbose log alone means it disappears whenever verbose logging is off. This
 * module keeps a small bounded summary per slot — last value, timestamp, and a 20-event ring
 * aggregated into counts — and optionally mirrors it to `.xdpool/marvis-served-model.json`.
 *
 * Persistence is best-effort and throttled: only slot ids, model names and timestamps are
 * written (no accounts, tokens, openid, guid or qimei36), writes are atomic (temp + rename),
 * and any filesystem error silently leaves the in-memory state in charge.
 *
 * @module dsh-xdpool/marvis-served-model
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pluginDataDir } from './ignored.ts'
import type { PoolWebMarvisServedModel, PoolWebMarvisServedModels } from './status-paths.ts'

/** File inside `.xdpool/`. */
export const MARVIS_SERVED_MODEL_FILE = 'marvis-served-model.json'

/** How many recent observations the ring keeps per slot. */
export const MARVIS_SERVED_MODEL_RECENT = 20

/** Persist at most once per this interval; trailing changes are flushed by a timer. */
export const MARVIS_SERVED_MODEL_WRITE_THROTTLE_MS = 2_000

const MAX_SLOT_CHARS = 80
const MAX_MODEL_CHARS = 128

interface SlotRecord {
  last: string
  lastAt: number
  ring: string[]
}

interface Store {
  slots: Map<string, SlotRecord>
  dirty: boolean
  lastWriteAt: number
  timer: NodeJS.Timeout | undefined
}

const stores = new Map<string, Store>()

/** Absolute path of the optional summary cache. */
export function marvisServedModelPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(pluginDataDir(env), MARVIS_SERVED_MODEL_FILE)
}

function cleanText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (text === '') return ''
  return text.length > maxChars ? text.slice(0, maxChars) : text
}

function cleanSlot(value: unknown): string {
  return cleanText(value, MAX_SLOT_CHARS)
}

function cleanModel(value: unknown): string {
  return cleanText(value, MAX_MODEL_CHARS)
}

function loadStore(path: string): Store {
  const cached = stores.get(path)
  if (cached !== undefined) return cached
  const store: Store = { slots: new Map(), dirty: false, lastWriteAt: 0, timer: undefined }
  stores.set(path, store)
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (parsed === null || typeof parsed !== 'object') return store
    const slots = (parsed as { slots?: unknown }).slots
    if (slots === null || typeof slots !== 'object' || Array.isArray(slots)) return store
    for (const [rawSlot, rawRecord] of Object.entries(slots as Record<string, unknown>)) {
      const slot = cleanSlot(rawSlot)
      if (slot === '' || rawRecord === null || typeof rawRecord !== 'object') continue
      const record = rawRecord as { last?: unknown; lastAt?: unknown; ring?: unknown }
      const last = cleanModel(record.last)
      const lastAt = typeof record.lastAt === 'number' && Number.isFinite(record.lastAt)
        ? Math.max(0, Math.round(record.lastAt))
        : 0
      const ring: string[] = []
      if (Array.isArray(record.ring)) {
        for (const item of record.ring) {
          const model = cleanModel(item)
          if (model === '') continue
          ring.push(model)
        }
      }
      const bounded = ring.slice(-MARVIS_SERVED_MODEL_RECENT)
      if (last === '' && bounded.length === 0) continue
      store.slots.set(slot, {
        last: last !== '' ? last : (bounded[bounded.length - 1] ?? ''),
        lastAt,
        ring: bounded.length > 0 ? bounded : last === '' ? [] : [last],
      })
    }
  } catch {
    /* Missing or malformed file: start empty, memory remains authoritative. */
  }
  return store
}

function serializeStore(store: Store): string {
  const slots: Record<string, { last: string; lastAt: number; ring: string[] }> = {}
  for (const slot of [...store.slots.keys()].sort()) {
    const record = store.slots.get(slot)
    if (record === undefined) continue
    slots[slot] = { last: record.last, lastAt: record.lastAt, ring: record.ring.slice(-MARVIS_SERVED_MODEL_RECENT) }
  }
  return `${JSON.stringify({ version: 1, slots }, null, 2)}\n`
}

function writeNow(path: string, store: Store): void {
  store.dirty = false
  store.lastWriteAt = Date.now()
  try {
    const payload = serializeStore(store)
    mkdirSync(dirname(path), { recursive: true })
    const temporary = `${path}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(temporary, payload, { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, path)
  } catch {
    /* Read-only home, locked file, etc.: keep the summary in memory only. */
  }
}

function schedulePersist(path: string, store: Store): void {
  if (store.timer !== undefined) return
  const now = Date.now()
  const wait = MARVIS_SERVED_MODEL_WRITE_THROTTLE_MS - (now - store.lastWriteAt)
  if (wait <= 0) {
    writeNow(path, store)
    return
  }
  const timer = setTimeout(() => {
    store.timer = undefined
    if (store.dirty) writeNow(path, store)
  }, wait)
  timer.unref?.()
  store.timer = timer
}

/** Aggregate a slot's ring into `recent: [{ model, count }]` (highest count first). */
function summarize(record: SlotRecord): PoolWebMarvisServedModel {
  const counts = new Map<string, number>()
  for (const model of record.ring) counts.set(model, (counts.get(model) ?? 0) + 1)
  const recent = [...counts.entries()]
    .map(([model, count]) => ({ model, count }))
    .sort((left, right) => right.count - left.count || left.model.localeCompare(right.model))
  return { last: record.last, lastAt: record.lastAt, recent }
}

/**
 * Record one observed `servedModel` for a slot.
 *
 * Empty slot/model values are ignored (a stream that never reported `model` changes nothing).
 * The ring keeps the most recent {@link MARVIS_SERVED_MODEL_RECENT} observations; persistence
 * is throttled and failures degrade to memory-only.
 */
export function recordMarvisServedModel(
  slotId: string,
  servedModel: string | undefined | null,
  options: { nowMs?: number; env?: NodeJS.ProcessEnv } = {},
): void {
  const slot = cleanSlot(slotId)
  const model = cleanModel(servedModel)
  if (slot === '' || model === '') return
  const path = marvisServedModelPath(options.env)
  const store = loadStore(path)
  const now = options.nowMs !== undefined && Number.isFinite(options.nowMs) ? Math.max(0, Math.round(options.nowMs)) : Date.now()
  const previous = store.slots.get(slot)
  const ring = previous === undefined ? [] : previous.ring.slice()
  ring.push(model)
  if (ring.length > MARVIS_SERVED_MODEL_RECENT) ring.splice(0, ring.length - MARVIS_SERVED_MODEL_RECENT)
  store.slots.set(slot, { last: model, lastAt: now, ring })
  store.dirty = true
  schedulePersist(path, store)
}

/** Read-only summary for one slot (undefined when nothing has been observed). */
export function marvisServedModelFor(
  slotId: string,
  options: { env?: NodeJS.ProcessEnv } = {},
): PoolWebMarvisServedModel | undefined {
  const slot = cleanSlot(slotId)
  if (slot === '') return undefined
  const store = loadStore(marvisServedModelPath(options.env))
  const record = store.slots.get(slot)
  return record === undefined ? undefined : summarize(record)
}

/** Read-only summary of every observed slot. */
export function marvisServedModelSnapshot(
  options: { env?: NodeJS.ProcessEnv } = {},
): PoolWebMarvisServedModels {
  const store = loadStore(marvisServedModelPath(options.env))
  const out: Record<string, PoolWebMarvisServedModel> = {}
  for (const slot of [...store.slots.keys()].sort()) {
    const record = store.slots.get(slot)
    if (record !== undefined) out[slot] = summarize(record)
  }
  return out
}

/** Flush any pending throttled write immediately (also used by tests and shutdown). */
export function flushMarvisServedModel(env: NodeJS.ProcessEnv = process.env): void {
  const path = marvisServedModelPath(env)
  const store = stores.get(path)
  if (store === undefined) return
  if (store.timer !== undefined) {
    clearTimeout(store.timer)
    store.timer = undefined
  }
  if (store.dirty) writeNow(path, store)
}

/** Test hook: forget every cached store/timer so the next call re-reads disk. */
export function resetMarvisServedModelForTest(): void {
  for (const store of stores.values()) {
    if (store.timer !== undefined) clearTimeout(store.timer)
  }
  stores.clear()
}
