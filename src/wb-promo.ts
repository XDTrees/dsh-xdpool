/**
 * WorkBuddy catalog promotion / tier badges and time-window resolution.
 *
 * Pure, DOM-free and zero `node:*` imports so both the host (`upstream.ts`,
 * `adapter.ts`) and the browser card (`ModelArea.tsx`) share one implementation.
 * All window evaluation takes an explicit `nowMs` so a 60s clock tick can
 * recompute badges without re-fetching the catalog.
 *
 * @module dsh-xdpool/wb-promo
 */

export type PromoSource = 'promotion' | 'tier'

export interface WorkBuddyPromoBadge {
  label: string
  labelEn?: string
  shortLabel?: string
  shortLabelEn?: string
  color?: string
  display?: 'activeOnly'
}

export interface WorkBuddyPromoHover {
  textZh?: string
  textEn?: string
}

export interface WorkBuddyPromoDailyWindow {
  start: string
  end: string
}

export interface WorkBuddyPromoSchedule {
  timezone?: string
  validFrom?: number
  validUntil?: number
  daily?: readonly WorkBuddyPromoDailyWindow[]
  dailyUnusable?: true
}

export interface WorkBuddyPromoDiscount {
  multiplier?: number
  displayMode?: 'replace' | 'strikethrough'
}

export interface WorkBuddyPromo {
  id: string
  source: PromoSource
  modelIds: readonly string[]
  badge: WorkBuddyPromoBadge
  hover?: WorkBuddyPromoHover
  schedule?: WorkBuddyPromoSchedule
  discount?: WorkBuddyPromoDiscount
  priority: number
}

export type PromoTone = 'neutral' | 'info' | 'success' | 'warning'

/** Resolved badge view (internal merge shape; keeps `tag` for tag-list syncing). */
export interface PromoBadgeView {
  label: string
  labelEn?: string
  color?: string
  kind: 'promo' | 'tier' | 'legacy'
  tone: PromoTone
  free: boolean
  active: boolean
  discountNow: boolean
  discounted?: number
  scheduledMultiplier?: number
  endLabel?: string
  hoursText?: string
  hoverText?: string
  tag: string
}

/** Public badge metadata carried on catalog/status/RPC model rows. */
export interface PromoBadgeMeta {
  label: string
  labelEn?: string
  color?: string
  kind: 'promo' | 'tier' | 'legacy'
  tone: PromoTone
  free: boolean
  active: boolean
  discountNow: boolean
  effectiveMultiplier?: number
  baseMultiplier?: number
  promoMultiplier?: number
  endLabel?: string
  hoursText?: string
  hoverText?: string
}

export interface WorkBuddyCatalogPromoCarrier {
  id: string
  multiplier?: number | undefined
  creditMultiplier?: number | undefined
  tags?: readonly string[] | undefined
  promos?: readonly WorkBuddyPromo[] | undefined
  promoFeed?: boolean | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function cleanLabel(value: unknown): string {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 32)
}

function minutesOfClock(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (match === null) return undefined
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || minutes > 59 || hours > 24) return undefined
  if (hours === 24) return minutes === 0 ? 1440 : undefined
  return hours * 60 + minutes
}

function parseInstant(value: unknown): number | undefined {
  const raw = text(value)
  if (raw === undefined) return undefined
  const ms = Date.parse(raw)
  return Number.isNaN(ms) ? undefined : ms
}

function parseModelIds(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const ids: string[] = []
  for (const entry of value) {
    const id = text(entry)
    if (id !== undefined && !ids.includes(id)) ids.push(id)
  }
  return ids.length === 0 ? undefined : ids
}

function parseBadge(value: unknown): WorkBuddyPromoBadge | undefined {
  const raw = isRecord(value) ? value : undefined
  if (raw === undefined) return undefined
  const label = text(raw['label']) ?? text(raw['labelEn']) ?? text(raw['shortLabel']) ?? text(raw['shortLabelEn'])
  if (label === undefined) return undefined
  const labelEn = text(raw['labelEn'])
  const shortLabel = text(raw['shortLabel'])
  const shortLabelEn = text(raw['shortLabelEn'])
  const color = text(raw['color'])
  const display = raw['display'] === 'activeOnly' ? 'activeOnly' as const : undefined
  return {
    label,
    ...(labelEn === undefined ? {} : { labelEn }),
    ...(shortLabel === undefined ? {} : { shortLabel }),
    ...(shortLabelEn === undefined ? {} : { shortLabelEn }),
    ...(color === undefined ? {} : { color }),
    ...(display === undefined ? {} : { display }),
  }
}

function parseHover(value: unknown): WorkBuddyPromoHover | undefined {
  const raw = isRecord(value) ? value : undefined
  if (raw === undefined) return undefined
  const textZh = text(raw['textZh'])
  const textEn = text(raw['textEn'])
  if (textZh === undefined && textEn === undefined) return undefined
  return {
    ...(textZh === undefined ? {} : { textZh }),
    ...(textEn === undefined ? {} : { textEn }),
  }
}

function parseDaily(value: unknown): readonly WorkBuddyPromoDailyWindow[] | undefined {
  if (!Array.isArray(value)) return undefined
  const windows: WorkBuddyPromoDailyWindow[] = []
  for (const entry of value) {
    const raw = isRecord(entry) ? entry : undefined
    if (raw === undefined) continue
    const start = text(raw['start'])
    const end = text(raw['end'])
    if (start === undefined || end === undefined || minutesOfClock(start) === undefined || minutesOfClock(end) === undefined) continue
    windows.push({ start, end })
  }
  return windows.length === 0 ? undefined : windows
}

function multiplierOfCredits(value: unknown): number | undefined {
  const raw = text(value)
  if (raw === undefined) return undefined
  const stripped = raw.replace(/x$/i, '').trim()
  if (stripped === '') return undefined
  const parsed = Number(stripped)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

function parseDiscount(value: unknown): WorkBuddyPromoDiscount | undefined {
  const raw = isRecord(value) ? value : undefined
  if (raw === undefined) return undefined
  const fromString = multiplierOfCredits(raw['discountedCredits'])
  const fromFactor = typeof raw['factor'] === 'number' && Number.isFinite(raw['factor']) && raw['factor'] >= 0
    ? raw['factor']
    : undefined
  const multiplier = fromString ?? fromFactor
  const displayMode = raw['displayMode'] === 'replace' || raw['displayMode'] === 'strikethrough' ? raw['displayMode'] : undefined
  if (multiplier === undefined && displayMode === undefined) return undefined
  return {
    ...(multiplier === undefined ? {} : { multiplier }),
    ...(displayMode === undefined ? {} : { displayMode }),
  }
}

function parseSchedule(value: unknown): WorkBuddyPromoSchedule | undefined {
  const raw = isRecord(value) ? value : undefined
  if (raw === undefined) return undefined
  const timezone = text(raw['timezone'])
  const validFrom = parseInstant(raw['validFrom'])
  const validUntil = parseInstant(raw['validUntil'])
  const daily = parseDaily(raw['daily'])
  const dailyUnusable = daily === undefined && Array.isArray(raw['daily']) && raw['daily'].length > 0
  if (timezone === undefined && validFrom === undefined && validUntil === undefined && daily === undefined && !dailyUnusable) {
    return undefined
  }
  return {
    ...(timezone === undefined ? {} : { timezone }),
    ...(validFrom === undefined ? {} : { validFrom }),
    ...(validUntil === undefined ? {} : { validUntil }),
    ...(daily === undefined ? {} : { daily }),
    ...(dailyUnusable ? { dailyUnusable: true as const } : {}),
  }
}

function parsePromo(value: unknown, source: PromoSource): WorkBuddyPromo | undefined {
  const raw = isRecord(value) ? value : undefined
  if (raw === undefined || raw['enabled'] === false) return undefined
  const modelIds = parseModelIds(raw['modelIds'])
  if (modelIds === undefined) return undefined
  const badge = parseBadge(raw['badge'])
  if (badge === undefined) return undefined
  const hover = parseHover(raw['hover'])
  const id = text(raw['id']) ?? `${source}:${modelIds.join(',')}`
  const schedule = parseSchedule(raw['schedule'])
  const discount = parseDiscount(raw['discount'])
  const priority = typeof raw['priority'] === 'number' && Number.isFinite(raw['priority']) ? raw['priority'] : 0
  return {
    id,
    source,
    modelIds,
    badge,
    ...(hover === undefined ? {} : { hover }),
    ...(schedule === undefined ? {} : { schedule }),
    ...(discount === undefined ? {} : { discount }),
    priority,
  }
}

/**
 * Parse `modelPromotions` then `modelTiers` from a `/v3/config` document.
 * Promotions come first so a priority tie favours a price badge over a tier badge.
 */
export function parseWorkBuddyPromos(rawPromotions: unknown, rawTiers?: unknown): WorkBuddyPromo[] {
  const promos: WorkBuddyPromo[] = []
  for (const entry of Array.isArray(rawPromotions) ? rawPromotions : []) {
    const promo = parsePromo(entry, 'promotion')
    if (promo !== undefined) promos.push(promo)
  }
  for (const entry of Array.isArray(rawTiers) ? rawTiers : []) {
    const tier = parsePromo(entry, 'tier')
    if (tier !== undefined) promos.push(tier)
  }
  return promos
}

/** Attach candidate promos per model WITHOUT resolving them against the clock. */
export function attachPromos<T extends { id: string; promos?: readonly WorkBuddyPromo[] }>(
  models: readonly T[],
  promos: readonly WorkBuddyPromo[],
): T[] {
  if (promos.length === 0) return models.map(model => ({ ...model }))
  const byModel = new Map<string, WorkBuddyPromo[]>()
  for (const promo of promos) {
    for (const modelId of promo.modelIds) {
      const list = byModel.get(modelId)
      if (list === undefined) byModel.set(modelId, [promo])
      else list.push(promo)
    }
  }
  return models.map(model => {
    const incoming = byModel.get(model.id)
    if (incoming === undefined) return model
    const merged: WorkBuddyPromo[] = []
    const seen = new Set<string>()
    for (const item of [...(Array.isArray(model.promos) ? model.promos : []), ...incoming]) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      merged.push(item)
    }
    return { ...model, promos: merged.sort((a, b) => b.priority - a.priority) }
  })
}

function comparePromos(a: WorkBuddyPromo, b: WorkBuddyPromo): number {
  return b.priority - a.priority || (a.source === b.source ? 0 : a.source === 'promotion' ? -1 : 1)
}

function zonedMinutes(nowMs: number, timeZone?: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone ?? 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(nowMs))
    const hour = Number(parts.find(part => part.type === 'hour')?.value ?? '0')
    const minute = Number(parts.find(part => part.type === 'minute')?.value ?? '0')
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) return 0
    return hour * 60 + minute
  } catch {
    return 0
  }
}

function withinDailyWindows(windows: readonly WorkBuddyPromoDailyWindow[], nowMinutes: number): boolean {
  return windows.some(window => {
    const start = minutesOfClock(window.start)
    const end = minutesOfClock(window.end)
    if (start === undefined || end === undefined) return false
    if (start === end) return true
    if (end > start) return nowMinutes >= start && nowMinutes < end
    return nowMinutes >= start || nowMinutes < end
  })
}

export function promoWithinAbsoluteWindow(promo: WorkBuddyPromo, nowMs: number): boolean {
  const schedule = promo.schedule
  if (schedule === undefined) return true
  if (schedule.validFrom !== undefined && nowMs < schedule.validFrom) return false
  if (schedule.validUntil !== undefined && nowMs >= schedule.validUntil) return false
  return true
}

export function promoWithinDailyWindow(promo: WorkBuddyPromo, nowMs: number): boolean {
  const schedule = promo.schedule
  if (schedule === undefined) return true
  if (schedule.dailyUnusable === true) return false
  if (schedule.daily === undefined || schedule.daily.length === 0) return true
  return withinDailyWindows(schedule.daily, zonedMinutes(nowMs, schedule.timezone))
}

export function promoActiveAt(promo: WorkBuddyPromo, nowMs: number): boolean {
  return promoWithinAbsoluteWindow(promo, nowMs) && promoWithinDailyWindow(promo, nowMs)
}

function promoBadgeColor(promo: WorkBuddyPromo): string | undefined {
  const color = promo.badge.color
  if (color === undefined) return undefined
  return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(color) ? color : undefined
}

function promoBadgeTone(promo: { badge: Pick<WorkBuddyPromoBadge, 'color'> }): PromoTone {
  const raw = promo.badge.color
  const color = raw !== undefined && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(raw) ? raw : undefined
  if (color === undefined) return 'neutral'
  const hex = color.slice(1)
  if (hex.length !== 6) return 'neutral'
  const r = Number.parseInt(hex.slice(0, 2), 16)
  const g = Number.parseInt(hex.slice(2, 4), 16)
  const b = Number.parseInt(hex.slice(4, 6), 16)
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return 'neutral'
  if (g > r + 24 && g > b + 24) return 'success'
  if (b > r + 24 && b > g + 8) return 'info'
  if (r > b + 24) return 'warning'
  return 'neutral'
}

function selectPromoMultiplier(promos: readonly WorkBuddyPromo[] | undefined, nowMs: number): number | undefined {
  if (promos === undefined || promos.length === 0) return undefined
  const sorted = [...promos].sort(comparePromos)
  for (const promo of sorted) {
    const discount = promo.discount
    if (discount === undefined || discount.multiplier === undefined) continue
    if (discount.displayMode !== 'replace' && discount.displayMode !== 'strikethrough') continue
    if (!promoActiveAt(promo, nowMs)) continue
    return discount.multiplier
  }
  return undefined
}

function activeWindowEndLabel(promo: WorkBuddyPromo, nowMs: number): string | undefined {
  const schedule = promo.schedule
  if (schedule === undefined || schedule.daily === undefined || schedule.daily.length === 0 || schedule.dailyUnusable === true) {
    return undefined
  }
  const nowMinutes = zonedMinutes(nowMs, schedule.timezone)
  for (const w of schedule.daily) {
    const start = minutesOfClock(w.start)
    const end = minutesOfClock(w.end)
    if (start === undefined || end === undefined) continue
    const inside = start === end
      ? true
      : end > start
        ? nowMinutes >= start && nowMinutes < end
        : nowMinutes >= start || nowMinutes < end
    if (inside) return w.end
  }
  return undefined
}

function buildViewForPromo(promo: WorkBuddyPromo, nowMs: number): PromoBadgeView | undefined {
  const label = cleanLabel(promo.badge.label)
  if (label === '') return undefined
  const labelEn = cleanLabel(promo.badge.labelEn)
  const color = promoBadgeColor(promo)
  const active = promoActiveAt(promo, nowMs)
  const d = promo.discount
  const ownDiscount = d !== undefined
    && (d.displayMode === 'replace' || d.displayMode === 'strikethrough')
    && active
    && typeof d.multiplier === 'number'
    ? d.multiplier
    : undefined
  const free = ownDiscount === 0 || (active && label.includes('免费'))
  const tone: PromoTone = free && color === undefined
    ? 'success'
    : color !== undefined
      ? promoBadgeTone(promo)
      : promo.source === 'tier' || !free
        ? 'info'
        : 'success'
  const endLabel = active ? activeWindowEndLabel(promo, nowMs) : undefined
  const hoursText = promo.schedule?.daily !== undefined && promo.schedule.daily.length > 0
    ? promo.schedule.daily.slice(0, 3).map(w => `${w.start}–${w.end}`).join(' / ')
    : undefined
  const hoverText = promo.hover?.textZh ?? promo.hover?.textEn
  return {
    label,
    ...(labelEn !== '' ? { labelEn } : {}),
    ...(color !== undefined ? { color } : {}),
    kind: promo.source === 'tier' ? 'tier' : 'promo',
    tone,
    free,
    active,
    discountNow: ownDiscount !== undefined,
    ...(ownDiscount !== undefined ? { discounted: ownDiscount } : {}),
    ...(d !== undefined && (d.displayMode === 'replace' || d.displayMode === 'strikethrough') && typeof d.multiplier === 'number'
      ? { scheduledMultiplier: d.multiplier }
      : {}),
    ...(endLabel !== undefined ? { endLabel } : {}),
    ...(hoursText !== undefined ? { hoursText } : {}),
    ...(typeof hoverText === 'string' && hoverText !== '' ? { hoverText } : {}),
    tag: `badge:${label}${color !== undefined ? `:${color}` : ''}`,
  }
}

function legacyBadgeViews(tags: readonly string[] | undefined): PromoBadgeView[] {
  const out: PromoBadgeView[] = []
  const seen = new Set<string>()
  for (const tag of Array.isArray(tags) ? tags : []) {
    if (typeof tag !== 'string' || !tag.startsWith('badge:')) continue
    const rest = tag.slice(6)
    const hash = rest.lastIndexOf('#')
    const tail = hash === -1 ? '' : rest.slice(hash + 1)
    const isColor = hash !== -1 && /^[0-9A-Fa-f]{3,8}$/.test(tail)
    const cut = (hash === -1 ? rest : rest.slice(0, hash)).trim()
    const label = cleanLabel(isColor ? cut.replace(/:$/, '').trim() : cut)
    if (label === '' || seen.has(label)) continue
    seen.add(label)
    const color = isColor && tail.length === 6 ? `#${tail}` : undefined
    const free = label === '限时免费'
    out.push({
      label,
      ...(color !== undefined ? { color } : {}),
      kind: 'legacy',
      tone: color !== undefined ? promoBadgeTone({ badge: { color } }) : free ? 'success' : 'info',
      free,
      active: true,
      discountNow: false,
      tag,
    })
  }
  return out
}

/**
 * All currently drawable badges (including off-hours campaign badges, marked
 * `active: false` for dashed rendering; `activeOnly` and expired ones excluded).
 */
export function activeBadgeViews(model: WorkBuddyCatalogPromoCarrier, nowMs = Date.now()): PromoBadgeView[] {
  if (model === null || typeof model !== 'object') return []
  if (model.promoFeed !== true) return legacyBadgeViews(model.tags)
  const sorted = [...(Array.isArray(model.promos) ? model.promos : [])].sort(comparePromos)
  const views: PromoBadgeView[] = []
  for (const promo of sorted) {
    if (!promoWithinAbsoluteWindow(promo, nowMs)) continue
    if (promo.schedule?.dailyUnusable === true) continue
    const active = promoActiveAt(promo, nowMs)
    if (promo.badge.display === 'activeOnly' && !active) continue
    const view = buildViewForPromo(promo, nowMs)
    if (view !== undefined) views.push(view)
  }
  return views
}

export function mergeBadgeViewsByLabel(views: readonly PromoBadgeView[]): PromoBadgeView[] {
  const out: PromoBadgeView[] = []
  const byLabel = new Map<string, PromoBadgeView>()
  for (const v of views) {
    const prev = byLabel.get(v.label)
    if (prev === undefined) {
      const copy = { ...v }
      byLabel.set(v.label, copy)
      out.push(copy)
      continue
    }
    prev.discountNow = prev.discountNow || v.discountNow
    if (prev.discounted === undefined && v.discounted !== undefined) prev.discounted = v.discounted
    if (v.hoursText !== undefined && (prev.hoursText === undefined || !prev.hoursText.includes(v.hoursText))) {
      prev.hoursText = prev.hoursText === undefined ? v.hoursText : `${prev.hoursText} / ${v.hoursText}`
    }
    if (prev.endLabel === undefined && v.endLabel !== undefined) prev.endLabel = v.endLabel
    if (v.free === true && !prev.free) prev.free = true
  }
  return out
}

/**
 * Compute the clock-aware view of a catalog model at `nowMs`: `promoBadges`,
 * primary `promoBadge`, `effectiveMultiplier` (only when a promo discount is
 * active), and synced `tags` (`badge:...` + `free`).
 */
export function enrichCatalogModelAt<T extends WorkBuddyCatalogPromoCarrier>(
  model: T,
  nowMs = Date.now(),
): T & { promoBadges?: PromoBadgeMeta[]; promoBadge?: PromoBadgeMeta; effectiveMultiplier?: number } {
  if (model === null || typeof model !== 'object') return model
  const merged = mergeBadgeViewsByLabel(activeBadgeViews(model, nowMs))
  const discounted = model.promoFeed === true ? selectPromoMultiplier(model.promos, nowMs) : undefined
  const baseRate = model.multiplier ?? model.creditMultiplier
  const next: T & { promoBadges?: PromoBadgeMeta[]; promoBadge?: PromoBadgeMeta; effectiveMultiplier?: number } = { ...model }
  if (discounted !== undefined) next.effectiveMultiplier = discounted
  else delete next.effectiveMultiplier

  const rateNow = discounted ?? baseRate
  const freeNow = rateNow === 0 || merged.some(b => b.free)
  const keep = Array.isArray(model.tags)
    ? model.promoFeed === true
      ? model.tags.filter(t => typeof t !== 'string' || (!t.startsWith('badge:') && t !== 'free'))
      : [...model.tags]
    : []
  for (const b of merged) {
    if (b.free || !b.label.includes('免费')) {
      if (!keep.includes(b.tag)) keep.push(b.tag)
    }
  }
  if (freeNow && !keep.includes('free')) keep.push('free')
  if (keep.length > 0) next.tags = keep
  else delete next.tags

  const badges: PromoBadgeMeta[] = merged.map(b => ({
    label: b.label,
    ...(b.labelEn !== undefined ? { labelEn: b.labelEn } : {}),
    ...(b.color !== undefined ? { color: b.color } : {}),
    kind: b.kind,
    tone: b.tone,
    free: b.free,
    active: b.active,
    discountNow: b.discountNow,
    ...(b.discounted !== undefined ? { effectiveMultiplier: b.discounted } : {}),
    ...(typeof baseRate === 'number' ? { baseMultiplier: baseRate } : {}),
    ...(b.scheduledMultiplier !== undefined && !b.free ? { promoMultiplier: b.scheduledMultiplier } : {}),
    ...(b.endLabel !== undefined ? { endLabel: b.endLabel } : {}),
    ...(b.hoursText !== undefined ? { hoursText: b.hoursText } : {}),
    ...(b.hoverText !== undefined ? { hoverText: b.hoverText } : {}),
  }))
  const firstBadge = badges[0]
  if (firstBadge !== undefined) {
    next.promoBadges = badges
    next.promoBadge = firstBadge
  } else {
    delete next.promoBadges
    delete next.promoBadge
  }
  return next
}

/** Distinct badge labels visible on a model right now (for the 徽标: filter bar). */
export function modelBadgeLabelsAt(model: WorkBuddyCatalogPromoCarrier, nowMs = Date.now()): string[] {
  return activeBadgeViews(model, nowMs).map(view => view.label).filter((label, index, all) => all.indexOf(label) === index)
}

/** Native host `<Tag>` metadata (`LlmModelBadge` on host 0.2.2+; older hosts ignore it). */
export function wbNativeBadgeFor(model: WorkBuddyCatalogPromoCarrier, nowMs = Date.now()): { text: string | { en: string; zh: string }; tone: PromoTone } | undefined {
  const enriched = enrichCatalogModelAt(model, nowMs)
  const badges = enriched.promoBadges
  if (badges === undefined || badges.length === 0) return undefined
  const activeFirst = badges.find(b => b.active) ?? badges[0]!
  return {
    text: activeFirst.labelEn !== undefined ? { en: activeFirst.labelEn, zh: activeFirst.label } : activeFirst.label,
    tone: activeFirst.tone,
  }
}

/**
 * Attach `modelPromotions` + `modelTiers` from a promo feed (`/v3/config`) onto
 * parsed models. On a non-promo feed (`/v2` fallback) strips any stale promo
 * state so tags remain the single source of truth.
 */
export function attachCatalogFeed<T extends WorkBuddyCatalogPromoCarrier>(
  models: readonly T[],
  data: Record<string, unknown>,
  fromPromoFeed: boolean,
): T[] {
  if (!fromPromoFeed) {
    return models.map(model => {
      const next = { ...model }
      delete next.promoFeed
      delete next.promos
      return next
    })
  }
  const promos = parseWorkBuddyPromos(data['modelPromotions'], data['modelTiers'])
  const byModel = new Map<string, WorkBuddyPromo[]>()
  for (const promo of promos) {
    for (const id of promo.modelIds) {
      const list = byModel.get(id)
      if (list === undefined) byModel.set(id, [promo])
      else list.push(promo)
    }
  }
  return models.map(model => {
    const next = { ...model }
    if (Array.isArray(model.tags)) {
      next.tags = model.tags.filter(tag => typeof tag !== 'string' || !tag.startsWith('badge:'))
    }
    const list = byModel.get(model.id) ?? []
    if (list.length > 0) next.promos = [...list].sort((a, b) => b.priority - a.priority)
    else delete next.promos
    next.promoFeed = true
    return next
  })
}
