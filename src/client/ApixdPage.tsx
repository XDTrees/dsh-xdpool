/**
 * XD apixd（apixd.top）账号卡。
 *
 * WHAT THIS PAGE IS FOR
 *
 * One vendor, one account, two kinds of money: a ¥ wallet and a daily free
 * allowance that resets at Beijing midnight. The card answers "how much is
 * left" and offers exactly two write actions: create a key in the group you
 * pick, and delete one you no longer want. Everything else here would be a
 * button that spends money.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *
 * No check-in, no prize draw, no `reveal`, no reading of a GitHub session. The
 * vendor protects those flows with Turnstile and device fingerprints, and a
 * plugin that drove them would be impersonating the user. The links to the
 * vendor's own pages open in a real browser, where the user is the one acting.
 *
 * Credentials: the session cookie is typed ONCE into a password field, posted
 * to the Host, and never rendered again. The key the vendor issues goes straight
 * into the provider settings on the Host side; this page only ever sees a
 * four-character suffix.
 *
 * @module dsh-xdpool/client/ApixdPage
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  APIXD_BOOTSTRAP_PATH,
  APIXD_CATALOG_PATH,
  APIXD_FREE_GROUP_ID,
  APIXD_KEYS_PATH,
  APIXD_KEYS_TEST_PATH,
  APIXD_LOGIN_PATH,
  APIXD_MODELS_PATH,
  APIXD_REWARDS_URL,
  APIXD_ROUTE_METRICS_PATH,
  APIXD_SESSION_PATH,
  APIXD_SIGNUP_URL,
  APIXD_SITE,
  formatAvailability,
  formatHourLabel,
  formatLatency,
  formatMultiplier,
  formatYuan,
  pickerGroups,
  type ApixdAccountSnapshot,
  type ApixdCatalogGroup,
  type ApixdKey,
  type ApixdLoginStatus,
  type ApixdModelTest,
  type ApixdModelSelection,
  type ApixdRouteHealth,
  type ApixdRouteStatus,
  type ApixdStats,
} from '../apixd.ts'

/**
 * One model row's probe state.
 *
 * `running` is its own shape rather than a boolean beside the result, so a row
 * cannot accidentally render a stale latency next to "测试中…".
 */
type ModelProbe = { running: true } | ApixdModelTest

/** Common groups first: the cheap free lanes are what a new user wants. */
const PINNED_GROUPS = [APIXD_FREE_GROUP_ID]

/** The domestic lanes are not a `platform` value, so the tab carries its own token. */
const MAINLAND_TAB = '__mainland'

function platformLabel(platform: string): string {
  if (platform === '') return '其他'
  return platform.charAt(0).toUpperCase() + platform.slice(1)
}

/** Upstream intros run 60–120 chars; keep the first sentence-ish and mark the cut. */
function clipIntro(intro: string): string {
  const text = intro.trim()
  if (text.length <= 72) return text
  return `${text.slice(0, 72).trimEnd()}…`
}

/** One bar of the 7-day mini chart. */
interface TrendPoint {
  label: string
  tokens: number
  cost: number
}

/** Seven unlabeled tracks for the "no series" state. */
const EMPTY_TREND_SLOTS: TrendPoint[] = Array.from({ length: 7 }, () => ({ label: '', tokens: 0, cost: 0 }))

/**
 * The last seven calendar days, ending on the newest day the portal reported.
 *
 * `report.trend` only carries days that had traffic, so the gap days are filled
 * with zeros — that is a true "no usage" reading, and it keeps seven real date
 * labels on the axis instead of made-up `-6 … -0` placeholders. An empty array
 * means the portal did not send a series at all; the caller shows "unavailable".
 */
function readTrend(stats: ApixdStats | null): TrendPoint[] {
  const raw = stats?.trend ?? []
  if (raw.length === 0) return []
  const byDate = new Map<string, { tokens: number; cost: number }>()
  let newest = ''
  for (const point of raw) {
    const key = point.date.slice(0, 10)
    if (key === '') continue
    byDate.set(key, { tokens: point.tokens, cost: point.cost })
    if (key > newest) newest = key
  }
  // Prefer the portal's own window end: it includes today even when today has
  // no usage yet, so the rightmost bar is "today = 0" rather than a stale day.
  const tail = (stats?.trendEnd ?? '').slice(0, 10) || newest
  if (tail === '') return []
  const end = Date.parse(`${tail}T00:00:00Z`)
  if (!Number.isFinite(end)) return []
  const series: TrendPoint[] = []
  for (let offset = 6; offset >= 0; offset -= 1) {
    const day = new Date(end - offset * 86_400_000).toISOString().slice(0, 10)
    const hit = byDate.get(day)
    series.push({ label: day.slice(5), tokens: hit?.tokens ?? 0, cost: hit?.cost ?? 0 })
  }
  return series
}

/**
 * `streak.ladder` arrives in cash units (`0.5` = ¥0.5 worth of points) while
 * the vendor's page quotes the same rung as `500` 积分. Scale it; never hard-code
 * the amounts, the operator can change the ladder at any time.
 */
function formatLadderPoints(value: number): string {
  if (!Number.isFinite(value)) return '—'
  return Math.round(value * 1000).toLocaleString('en-US')
}

/**
 * The wallet-style numbers (`remaining`, `daily_cap`) are quoted in ¥, the same
 * unit family as the ladder, so the header and the rungs must scale together:
 * `0.9` is `900 积分`, not `0.9 积分`.
 */
function formatPointBalance(value: number): string {
  if (!Number.isFinite(value)) return '0'
  return Math.round(value * 1000).toLocaleString('en-US')
}

/** `1.2M` for the summary line: token counts do not deserve six digits here. */
function compactNumber(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}K`
  return value.toLocaleString()
}

/** The vendor's domestic lanes are named, not tagged, so match on the name. */
function isMainlandGroup(group: ApixdCatalogGroup): boolean {
  return /国模|国产|deepseek|qwen|glm|kimi|mimo|step|hunyuan|ernie|doubao|minimax/i.test(group.name)
}

/** `03:12:40` until the next Beijing midnight, or '' when unknown. */
function countdown(target: string, now: number): string {
  const at = Date.parse(target)
  if (!Number.isFinite(at)) return ''
  const left = at - now
  if (left <= 0) return '00:00:00'
  const total = Math.floor(left / 1000)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  return [hours, minutes, seconds].map(value => String(value).padStart(2, '0')).join(':')
}

/**
 * The four hour tones, taken from the design sheet's own tokens.
 *
 * `empty` is a neutral line colour, not a red one: an hour with no calls is not
 * an outage, and the vendor's board says exactly that in its legend.
 */
const HOUR_TONE: Record<ApixdRouteHealth, string> = {
  ok: 'var(--ok)',
  warn: 'var(--warn)',
  low: 'var(--danger)',
  empty: 'var(--line-2)',
}

/**
 * 24 hour bars, oldest on the left.
 *
 * A fixed `repeat(24, minmax(0, 1fr))` grid with `minWidth: 0` is what keeps
 * this from pushing the row wider than its column at 390px: the tracks shrink
 * instead of the container growing.
 */
function RouteBars({ status, height }: { status: ApixdRouteStatus; height: number }) {
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(24, minmax(0, 1fr))',
        gap: '1px',
        width: '100%',
        minWidth: 0,
        boxSizing: 'border-box',
      }}
    >
      {status.hours.map(hour => (
        <span
          key={hour.at}
          title={`${formatHourLabel(hour.at)} 时段 · ${hour.calls > 0 ? `${String(hour.calls)} 次调用 · ${String(hour.ok)} 成功` : '无调用'}`}
          style={{
            height: `${String(height)}px`,
            borderRadius: '1px',
            background: HOUR_TONE[hour.state],
            minWidth: 0,
          }}
        />
      ))}
    </div>
  )
}

/**
 * One line of "可用率 · 首字" plus the bars, or nothing at all.
 *
 * HIDING IS THE FALLBACK. A group the feed does not mention (a welfare lane the
 * operator keeps private, or a failed read) renders nothing — a `0%` strip with
 * 24 red bars would report an outage that never happened.
 */
function RouteStatus({
  status,
  height = 7,
  compact = false,
}: {
  status: ApixdRouteStatus | undefined
  height?: number
  compact?: boolean
}) {
  if (status === undefined) return null
  const idle = status.calls === 0
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0, width: '100%', maxWidth: '320px', boxSizing: 'border-box' }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'baseline',
          gap: '6px',
          minWidth: 0,
          flexWrap: 'nowrap',
          fontSize: 'var(--fs-xs)',
          color: 'var(--faint)',
        }}
      >
        <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {idle ? '近 24h 暂无调用' : `可用率 ${formatAvailability(status.availability)}`}
        </span>
        {!idle && (
          <span style={{ whiteSpace: 'nowrap' }}>
            {`· 首字 ${formatLatency(status.ttftMs)}`}
          </span>
        )}
        {!compact && !idle && (
          <span style={{ whiteSpace: 'nowrap', marginLeft: 'auto' }}>
            {`${String(status.ok)}/${String(status.calls)}`}
          </span>
        )}
      </div>
      <RouteBars status={status} height={height} />
    </div>
  )
}

export function ApixdPage() {
  const [snapshot, setSnapshot] = useState<ApixdAccountSnapshot | undefined>(undefined)
  const [groups, setGroups] = useState<ApixdCatalogGroup[]>([])
  const [catalogError, setCatalogError] = useState<string | undefined>(undefined)
  // Line health, keyed by group id when read. A failed or empty read leaves this
  // as an empty map, and the strips simply do not render.
  const [routeStatus, setRouteStatus] = useState<ApixdRouteStatus[]>([])
  // The roster and OFF set behind each group card's model rows. A LOCAL read
  // (both live in `aggregate.json`), so opening a group never costs an upstream
  // call — only an explicit 测试 button does.
  const [modelList, setModelList] = useState<ApixdModelSelection | undefined>(undefined)
  // Which group card is open. One at a time: each open card carries twelve model
  // rows, and two of those push the second group's heading off a 1280 viewport.
  const [expandedGroup, setExpandedGroup] = useState<number | undefined>(undefined)
  // Per-model probe results, keyed `groupId:modelId`. A missing entry means
  // "never tested here", which is different from "tested and failed".
  const [modelTests, setModelTests] = useState<Record<string, ModelProbe>>({})
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [cookieDraft, setCookieDraft] = useState('')
  // Progress of the one-click sign-in window; `undefined` until it is started.
  const [login, setLogin] = useState<ApixdLoginStatus | undefined>(undefined)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [platform, setPlatform] = useState('')
  const [confirmGroup, setConfirmGroup] = useState<number | undefined>(undefined)
  const [selectedGroup, setSelectedGroup] = useState<number | undefined>(undefined)
  // Two-step in-place confirm, the same shape the pool's other destructive
  // buttons use: the first click only arms, the second one deletes. The armed
  // row reverts on its own so a stray click cannot leave a live "确认删除" there.
  const [armedDelete, setArmedDelete] = useState<number | undefined>(undefined)
  // Hover state for the delete label: it only turns red under the pointer, so a
  // resting card never looks like it is one click from deleting a key.
  const [hoverDelete, setHoverDelete] = useState<number | undefined>(undefined)
  const [now, setNow] = useState(() => Date.now())
  const mounted = useRef(true)
  /**
   * Whether the first group has already been opened for this mount.
   *
   * Separate from `expandedGroup` on purpose — see the effect that reads it.
   */
  const autoExpandedFirstGroup = useRef(false)
  /**
   * Groups whose empty roster this mount has already tried to repair.
   *
   * A repair that fails leaves the roster empty, so an effect that only watched
   * "is the open group empty" would fire again on every re-render and turn a
   * broken listing into an upstream loop. One attempt per group per mount.
   */
  const repairedGroups = useRef<Set<number>>(new Set())
  const pickerRef = useRef<HTMLElement | null>(null)
  // Layout switches are driven by the viewport width and applied as inline
  // styles scoped to this page: the shared .acct / .accts rules stay untouched
  // so no other page shifts because this one needed a breakpoint.
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)

  const load = useCallback(async (): Promise<void> => {
    const read = async (): Promise<ApixdAccountSnapshot> => {
      const res = await fetch(APIXD_BOOTSTRAP_PATH, { credentials: 'same-origin', headers: { accept: 'application/json' } })
      const body = await res.json().catch(() => undefined) as ApixdAccountSnapshot | undefined
      if (body === undefined) throw new Error('读取 apixd 账号失败')
      return body
    }
    // One silent retry: the first render lands while the Host is still opening
    // its outbound connection, and a single failed read used to surface as a
    // frightening "无法连接 apixd.top" on a perfectly healthy session.
    let failure = ''
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 600))
      if (!mounted.current) return
      try {
        const body = await read()
        if (!mounted.current) return
        // Stay silent on the first failure: only the retry's outcome is shown.
        if (body.error === undefined || attempt === 1) {
          setSnapshot(body)
          setError(body.error)
          return
        }
        failure = body.error
      } catch (cause: unknown) {
        failure = cause instanceof Error ? cause.message : String(cause)
      }
    }
    if (!mounted.current) return
    setError(failure)
  }, [])

  const loadCatalog = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch(APIXD_CATALOG_PATH, { credentials: 'same-origin', headers: { accept: 'application/json' } })
      const body = await res.json().catch(() => undefined) as { groups?: ApixdCatalogGroup[]; error?: string } | undefined
      if (!mounted.current) return
      if (Array.isArray(body?.groups)) {
        setGroups(body.groups)
        setCatalogError(undefined)
      } else {
        setCatalogError(body?.error ?? '读取分组目录失败')
      }
    } catch (cause: unknown) {
      if (!mounted.current) return
      setCatalogError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  /**
   * Line health for every group, in one call.
   *
   * The Host caches it for 90s, so this runs on open and on an explicit refresh
   * only — there is no timer here, by design. A failure is swallowed: the strips
   * disappear rather than turning the card into an error page.
   */
  const loadRoutes = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch(APIXD_ROUTE_METRICS_PATH, { credentials: 'same-origin', headers: { accept: 'application/json' } })
      const body = await res.json().catch(() => undefined) as { groups?: ApixdRouteStatus[] } | undefined
      if (!mounted.current) return
      if (Array.isArray(body?.groups)) setRouteStatus(body.groups)
    } catch {
      if (mounted.current) setRouteStatus([])
    }
  }, [])

  /**
   * The published roster and the OFF set, in one local read.
   *
   * Separate from `load()` on purpose: `load()` is the account round (wallet,
   * quota, keys) and is re-run after every key change, while this one only
   * changes when a sync round or an edit lands. A failure is silent — the block
   * simply does not render rather than turning the card into an error page.
   */
  /**
   * `sync` = the 刷新 button, not a mount.
   *
   * A roster published before the per-group split has models but no groups, and
   * nothing in this install would ever re-list them (no key is created or
   * deleted), so the host is asked to catch up once. Left off the mount read so
   * a broken session cannot turn every page visit into an upstream round.
   */
  const loadModels = useCallback(async (sync = false): Promise<void> => {
    try {
      const url = sync ? `${APIXD_MODELS_PATH}?sync=1` : APIXD_MODELS_PATH
      const res = await fetch(url, { credentials: 'same-origin', headers: { accept: 'application/json' } })
      const body = await res.json().catch(() => undefined) as ApixdModelSelection | undefined
      if (!mounted.current) return
      if (Array.isArray(body?.models) && Array.isArray(body.disabled)) {
        setModelList({
          models: body.models,
          disabled: body.disabled,
          groups: Array.isArray(body.groups) ? body.groups : [],
          unbound: body.unbound === true,
        })
      }
    } catch {
      // Keeping the previous list is the honest answer: the picker still serves it.
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    void load()
    void loadCatalog()
    void loadRoutes()
    void loadModels()
    return () => { mounted.current = false }
  }, [load, loadCatalog, loadRoutes, loadModels])

  const resetAt = snapshot?.rewards?.nextResetAt ?? ''
  useEffect(() => {
    if (resetAt === '') return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => { window.clearInterval(timer) }
  }, [resetAt])

  useEffect(() => {
    if (!pickerOpen) return
    pickerRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }, [pickerOpen])

  useEffect(() => {
    const onResize = (): void => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const saveSession = useCallback(async (): Promise<void> => {
    const cookie = cookieDraft.trim()
    if (cookie === '') {
      setError('请先粘贴会话 Cookie')
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const res = await fetch(APIXD_SESSION_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ cookie }),
      })
      const body = await res.json().catch(() => undefined) as { configured?: boolean; error?: string } | undefined
      if (!mounted.current) return
      if (body?.configured === true) {
        setCookieDraft('')
        setNotice('会话已保存。Cookie 只写在 Host 本地，不会再显示。')
        await load()
        await loadModels()
      } else {
        setError(body?.error ?? '保存会话失败')
      }
    } catch (cause: unknown) {
      if (!mounted.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }, [cookieDraft, load, loadModels])

  const signOut = useCallback(async (): Promise<void> => {
    setBusy(true)
    try {
      await fetch(APIXD_SESSION_PATH, { method: 'DELETE', credentials: 'same-origin' })
      setSnapshot(undefined)
      setNotice('已清除本地会话。')
      await load()
      // The OFF set belonged to that account's roster and is dropped with it.
      setModelList(undefined)
      setModelTests({})
      await loadModels()
    } finally {
      if (mounted.current) setBusy(false)
    }
  }, [load, loadModels])

  /**
   * Ask the Host to open the sign-in window.
   *
   * The Host owns the window: it opens a throwaway browser profile, watches the
   * cookie jar, and writes `apixd.json` itself once `/bootstrap` reports a real
   * member. The card only reads a state token back, so no credential ever
   * passes through this page.
   */
  const startLogin = useCallback(async (): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try {
      const res = await fetch(APIXD_LOGIN_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: '{}',
      })
      const body = await res.json().catch(() => undefined) as { status?: ApixdLoginStatus; error?: string } | undefined
      if (!mounted.current) return
      if (body?.status !== undefined) setLogin(body.status)
      else setError(body?.error ?? '打开登录窗口失败')
    } catch (cause: unknown) {
      if (!mounted.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }, [])

  const cancelLogin = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch(APIXD_LOGIN_PATH, { method: 'DELETE', credentials: 'same-origin' })
      const body = await res.json().catch(() => undefined) as { status?: ApixdLoginStatus } | undefined
      if (!mounted.current) return
      if (body?.status !== undefined) setLogin(body.status)
    } catch {
      // The window may already be gone; the poll below settles the state.
    }
  }, [])

  const loginActive = login?.state === 'launching' || login?.state === 'waiting'

  /**
   * Poll while the window is open.
   *
   * 1.5s is under the Host's 1.8s cookie poll, so the card notices the moment
   * the write lands. The interval stops itself as soon as the state settles —
   * nothing is polled while the card is connected.
   */
  useEffect(() => {
    if (!loginActive) return
    const timer = setInterval(() => {
      void (async () => {
        try {
          const res = await fetch(APIXD_LOGIN_PATH, { credentials: 'same-origin', headers: { accept: 'application/json' } })
          const body = await res.json().catch(() => undefined) as { status?: ApixdLoginStatus } | undefined
          if (!mounted.current || body?.status === undefined) return
          setLogin(body.status)
          if (body.status.state === 'ok') {
            setNotice(body.status.message)
            setCookieDraft('')
            await load()
            await loadModels()
          } else if (body.status.state === 'error') {
            setError(body.status.message)
          } else if (body.status.state === 'closed' || body.status.state === 'timeout') {
            setNotice(body.status.message)
          }
        } catch {
          // A single missed poll means nothing while the window is open.
        }
      })()
    }, 1_500)
    return () => clearInterval(timer)
  }, [loginActive, load, loadModels])

  const createInGroup = useCallback(async (group: ApixdCatalogGroup): Promise<void> => {
    const existing = snapshot?.keys.find(key => key.groupId === group.id)
    if (existing !== undefined && confirmGroup !== group.id) {
      setConfirmGroup(group.id)
      setError(`分组「${group.name}」已有 Key（••••${existing.suffix}）。再建一把不会顶替旧 Key，确认继续请再点一次。`)
      return
    }
    setBusy(true)
    setConfirmGroup(undefined)
    setError(undefined)
    try {
      const res = await fetch(APIXD_KEYS_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ groupId: group.id, name: `XD Pool · ${group.name}` }),
      })
      const body = await res.json().catch(() => undefined) as { item?: ApixdKey; bound?: boolean; error?: string } | undefined
      if (!mounted.current) return
      if (body?.item !== undefined) {
        setSelectedGroup(group.id)
        setPickerOpen(false)
        setNotice(`已在「${group.name}」创建 Key（••••${body.item.suffix}），并写入本机 XD apixd 供应商配置。`)
        await load()
        // A new key can carry a whole group's roster, so the model list has to
        // move with it — otherwise the block would still say `6/6` after a key
        // that publishes twelve models landed.
        await loadModels()
      } else {
        setError(body?.error ?? '创建 Key 失败')
      }
    } catch (cause: unknown) {
      if (!mounted.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }, [confirmGroup, load, loadModels, snapshot])

  /**
   * Probe ONE model on ONE group's key, in place.
   *
   * The Host picks the key by that group's own tails, so this cannot spend the
   * free lane's points on a paid row or the reverse. The result lands on the row
   * that asked for it — a card-wide banner could not say which of twelve models
   * answered. Kept out of `busy` on purpose: one probe must not disable every
   * other button on the page while it runs.
   */
  const runModelTest = useCallback(async (groupId: number, modelId: string): Promise<void> => {
    const stateKey = `${String(groupId)}:${modelId}`
    setModelTests(current => ({ ...current, [stateKey]: { running: true } }))
    const settle = (result: ModelProbe): void => {
      if (!mounted.current) return
      setModelTests(current => ({ ...current, [stateKey]: result }))
    }
    try {
      const res = await fetch(APIXD_KEYS_TEST_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ groupId, model: modelId }),
      })
      const body = await res.json().catch(() => undefined) as (ApixdModelTest & { error?: string }) | undefined
      if (body === undefined) {
        settle({ ok: false, latencyMs: 0, model: modelId, message: `测试失败（HTTP ${String(res.status)}）` })
        return
      }
      settle({
        ok: body.ok === true,
        latencyMs: Number(body.latencyMs) || 0,
        model: modelId,
        message: body.error ?? body.message ?? '',
      })
    } catch (cause: unknown) {
      settle({ ok: false, latencyMs: 0, model: modelId, message: cause instanceof Error ? cause.message : String(cause) })
    }
  }, [])

  /**
   * Delete one key upstream and un-bind it locally.
   *
   * The Host performs both halves in that order, so a refusal from apixd.top
   * leaves the local key list untouched and the row still shows its binding.
   */
  const removeKey = useCallback(async (key: ApixdKey): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try {
      const res = await fetch(APIXD_KEYS_PATH, {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ id: key.id, suffix: key.suffix }),
      })
      const body = await res.json().catch(() => undefined) as { id?: number; unbound?: boolean; error?: string } | undefined
      if (!mounted.current) return
      if (!res.ok || body === undefined || body.error !== undefined) {
        setError(`${body?.error ?? `删除失败（HTTP ${String(res.status)}）`}；本地绑定已保留`)
      } else {
        setNotice(
          body.unbound === false
            ? `已删除 Key（••••${key.suffix}）；本机未找到对应绑定，供应商配置未改动`
            : `已删除 Key（••••${key.suffix}），并清除本机绑定`,
        )
        await load()
        await loadModels()
      }
    } catch (cause: unknown) {
      if (!mounted.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mounted.current) {
        setBusy(false)
        setArmedDelete(undefined)
      }
    }
  }, [load, loadModels])

  // Four seconds, then the row forgets it was armed.
  useEffect(() => {
    if (armedDelete === undefined) return
    const timer = setTimeout(() => setArmedDelete(undefined), 4000)
    return () => clearTimeout(timer)
  }, [armedDelete])

  /**
   * Store the OFF set for one account.
   *
   * The Host intersects the list with the published roster before writing, so a
   * body can only narrow what the picker offers — never add a row the keys do
   * not serve. Its answer IS the new state, so the rows re-render from what was
   * actually stored instead of from what was clicked.
   *
   * Every toggle saves immediately (`announce: false`): the per-model switch is
   * the only control now, and a switch that needs a second "完成" click is the
   * interaction this rewrite removed.
   */
  const saveModels = useCallback(async (disabled: readonly string[], announce = true): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try {
      const res = await fetch(APIXD_MODELS_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ disabled }),
      })
      const body = await res.json().catch(() => undefined) as ApixdModelSelection & { error?: string } | undefined
      if (!mounted.current) return
      if (body === undefined || body.error !== undefined || !Array.isArray(body.models) || !Array.isArray(body.disabled)) {
        setError(body?.error ?? '保存模型选择失败')
        return
      }
      const groups = Array.isArray(body.groups) ? body.groups : []
      setModelList({ models: body.models, disabled: body.disabled, groups, unbound: body.unbound === true })
      if (announce) {
        const off = new Set(body.disabled)
        const total = groups.reduce((sum, group) => sum + group.models.length, 0)
        const on = groups.reduce(
          (sum, group) => sum + group.models.filter(model => !off.has(model.key) && !off.has(model.id)).length,
          0,
        )
        setNotice(`已保存模型选择：启用了 ${String(on)}/${String(total)} 个模型。`)
      }
    } catch (cause: unknown) {
      if (!mounted.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }, [])

  /** One row's switch: the stored key is `groupId:modelId`, plus the bare id. */
  const toggleModel = useCallback(async (
    entry: { id: string; key: string },
    active: boolean,
  ): Promise<void> => {
    const next = new Set(modelList?.disabled ?? [])
    if (active) next.add(entry.key)
    else {
      next.delete(entry.key)
      // A pre-split install stored the bare id; clearing only the scoped one
      // would leave the model off with no visible row still on.
      next.delete(entry.id)
    }
    await saveModels([...next], false)
  }, [modelList, saveModels])

  /** 全开 / 全关 for one group, in the same `groupId:modelId` spelling. */
  const setGroupModels = useCallback(async (groupId: number, on: boolean): Promise<void> => {
    const group = modelList?.groups.find(item => item.id === groupId)
    if (group === undefined) return
    const next = new Set(modelList?.disabled ?? [])
    for (const model of group.models) {
      if (on) {
        next.delete(model.key)
        next.delete(model.id)
      } else next.add(model.key)
    }
    await saveModels([...next], false)
  }, [modelList, saveModels])

  const platforms = useMemo(() => {
    const seen = new Set<string>()
    for (const group of groups) seen.add(group.platform)
    return [...seen].sort((left, right) => left.localeCompare(right))
  }, [groups])

  const visibleGroups = useMemo(() => {
    const needle = query.trim().toLowerCase()
    // `#91` is a welfare lane the public catalog usually omits; `pickerGroups`
    // adds it back (and never twice). Everything below — search, platform tab,
    // pinning — then treats it like any other group, so creating a key in it
    // needs no special path.
    const filtered = pickerGroups(groups).filter(group => {
      if (platform === MAINLAND_TAB) {
        if (!isMainlandGroup(group)) return false
      } else if (platform !== '' && group.platform !== platform) return false
      if (needle === '') return true
      return group.name.toLowerCase().includes(needle)
        || group.platform.toLowerCase().includes(needle)
        || group.models.some(model => model.name.toLowerCase().includes(needle))
    })
    return [...filtered].sort((left, right) => {
      const leftPinned = PINNED_GROUPS.includes(left.id) ? 0 : 1
      const rightPinned = PINNED_GROUPS.includes(right.id) ? 0 : 1
      return leftPinned - rightPinned || left.rateMultiplier - right.rateMultiplier
    })
  }, [groups, platform, query])

  const bootstrap = snapshot?.bootstrap ?? null
  const rewards = snapshot?.rewards ?? null
  const stats = snapshot?.stats ?? null
  const keys = snapshot?.keys ?? []
  const boundGroup = selectedGroup === undefined ? undefined : groups.find(group => group.id === selectedGroup)
  const rewardPct = rewards !== null && rewards.dailyCap > 0
    ? Math.max(0, Math.min(100, Math.round((rewards.remaining / rewards.dailyCap) * 100)))
    : 0
  const trend = readTrend(stats)
  const trendMax = Math.max(1, ...trend.map(point => point.tokens))
  const trendTotal = trend.reduce((sum, point) => sum + point.tokens, 0)
  const trendHasData = trend.some(point => point.tokens > 0 || point.cost > 0)
  const trendBars = trend
  // Always seven days, straight from `streak.ladder`; never truncated to the
  // current streak length, and the gift marker belongs to D7 alone.
  const ladder = rewards?.ladder ?? []
  const checkedToday = rewards?.checkedToday === true
  const doneDays = rewards?.streakCurrent ?? 0
  const todayIndex = checkedToday ? Math.max(0, doneDays - 1) : doneDays
  const keyRow = viewportWidth >= 720
  const ladderCols = viewportWidth >= 560 ? 7 : 4
  const pickerTwoCol = viewportWidth >= 900
  // Line health is looked up per group: the vendor reports it per (group,
  // model) and `normalizeRouteMetrics` has already rolled it up.
  const routeByGroup = new Map(routeStatus.map(status => [status.groupId, status]))
  /**
   * Open the first group ONCE, when the key list first arrives.
   *
   * The section IS the model list, so a fully collapsed start shows two headings
   * and no rows on every visit. The guard is a ref, not `expandedGroup ===
   * undefined`: after the user collapses the only open card that state IS
   * `undefined`, and an effect that watched it re-opened the card the user had
   * just closed — "可以切换但收不起来". One ref, one auto-open, ever.
   */
  useEffect(() => {
    if (autoExpandedFirstGroup.current) return
    const first = keys[0]
    if (first === undefined) return
    autoExpandedFirstGroup.current = true
    setExpandedGroup(first.groupId)
  }, [keys])

  /**
   * Repair an empty group roster once, when its card is opened.
   *
   * The group headings come from the vendor's key list, but the rows under them
   * come from the published roster. A key whose `/v1/models` listing failed has
   * a heading and no rows — the card then says "还没有同步到模型名册" and, before
   * this, stayed that way until a restart because nothing else asked the vendor.
   * One forced round here closes that gap without the user having to read the
   * hint. `repairedGroups` bounds it: a repair that also fails leaves the roster
   * empty, and re-firing on every render would hammer the vendor.
   *
   * Waits for `modelList` to arrive before deciding — `undefined` means the first
   * read is still in flight, which is not the same thing as an empty roster.
   */
  useEffect(() => {
    if (expandedGroup === undefined || modelList === undefined) return
    if (repairedGroups.current.has(expandedGroup)) return
    const roster = modelList.groups.find(group => group.id === expandedGroup)?.models ?? []
    if (roster.length > 0) return
    repairedGroups.current.add(expandedGroup)
    void loadModels(true)
  }, [expandedGroup, modelList, loadModels])

  return (
    <main className="main">
      <header className="mhead">
        <div className="mhead-title">
          <span className="mhead-name">XD apixd</span>
          <span className="mhead-org">
            {bootstrap !== null
              ? `${bootstrap.apiBaseUrl} · ${String(groups.length)} 个分组`
              : `apixd.top · 独立供应商 · ${String(groups.length)} 个分组`}
          </span>
          <span className="pill" data-tone={snapshot?.error !== undefined ? 'warn' : bootstrap !== null ? 'ok' : 'warn'}>
            {snapshot?.error !== undefined
              ? '会话异常'
              : bootstrap !== null ? '已连接' : (snapshot?.configured === true ? '会话已保存' : '未绑定会话')}
          </span>
        </div>
        <div className="mhead-actions">
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => { void load(); void loadCatalog(); void loadRoutes(); void loadModels(true) }}
          >
            刷新
          </button>
          <button type="button" className="btn btn-primary" disabled={busy || snapshot?.configured !== true} onClick={() => setPickerOpen(true)}>
            ＋ 创建并绑定 Key
          </button>
        </div>
      </header>

      <div className="mbody">
        {notice !== undefined && <p className="note" role="status">{notice}</p>}
        {error !== undefined && (
          <div className="banner" role="alert">
            <span className="banner-icon">!</span>
            <div className="banner-body">
              <span className="banner-t">操作没有完成</span>
              <span className="banner-d">{error}</span>
            </div>
          </div>
        )}

        {bootstrap === null && (
          // Equal-height cards: the sign-in card grows a disclosure row for the
          // manual fallback, and a lone short card beside it read as broken.
          <div className="grid2" style={{ alignItems: 'stretch' }}>
            <section className="acct">
              <div className="acct-head">
                <span className="step-n">1</span>
                <span className="acct-name">拿到 apixd.top 账号</span>
              </div>
              <p className="step-d">还没有账号就点下面用邀请码 XDPOOL 注册；已经有账号可以直接做第 2 步。</p>
              <div className="acct-more">
                <a className="btn btn-primary" href={APIXD_SIGNUP_URL} target="_blank" rel="noopener noreferrer">用邀请码 XDPOOL 注册</a>
                <a className="tiny" href={APIXD_SITE} target="_blank" rel="noopener noreferrer">控制台</a>
              </div>
            </section>
            <section className="acct" style={{ alignSelf: 'stretch' }}>
              <div className="acct-head">
                <span className="step-n">2</span>
                <span className="acct-name">登录 apixd.top（自动获取会话）</span>
              </div>
              <p className="step-d">
                {snapshot?.configured === true
                  ? '本地保存的会话没有通过校验。点下面重新登录一次即可覆盖（会话只写入本机，不显示、不写日志）。'
                  : '点下面会打开一个独立的登录窗口。登录成功后自动把会话写入本机、关掉窗口，并切回已连接视图。'}
              </p>
              <div className="acct-more">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy || loginActive}
                  onClick={() => { void startLogin() }}
                >
                  {loginActive ? '等待登录完成…' : '打开窗口登录 apixd.top'}
                </button>
                {loginActive && (
                  <button type="button" className="tiny" onClick={() => { void cancelLogin() }}>取消</button>
                )}
                {snapshot?.configured === true && !loginActive && (
                  <button type="button" className="tiny" disabled={busy} onClick={() => { void signOut() }}>退出本地会话</button>
                )}
              </div>
              {login !== undefined && login.message !== '' && (
                <p className="note" role="status" style={{ margin: 0 }}>{login.message}</p>
              )}
              {/*
                手动兜底。自动捕获失败的人（安全软件拦远程调试、公司策略禁第三方
                浏览器）仍然是真实存在的，所以入口保留，只是降到一行低对比度折叠里，
                不再占着卡片的主视线。
              */}
              <details style={{ marginTop: 'auto', paddingTop: 'var(--s2)' }}>
                <summary style={{ fontSize: 'var(--fs-xs)', color: 'var(--faint)', cursor: 'pointer' }}>
                  无法自动获取？手动粘贴 Cookie
                </summary>
                <div className="row" style={{ marginTop: '6px' }}>
                  <input
                    type="password"
                    className="input"
                    placeholder="Cookie: xxx=…"
                    value={cookieDraft}
                    onChange={event => setCookieDraft(event.target.value)}
                  />
                  <button type="button" className="btn" disabled={busy} onClick={() => { void saveSession() }}>保存会话</button>
                </div>
              </details>
            </section>
          </div>
        )}

        {bootstrap !== null && (
          <div
            style={{
              // Full-width stacked cards: the chart and the check-in ladder both
              // need the whole column to stay legible at every width.
              display: 'flex',
              flexDirection: 'column',
              gap: 'var(--s3)',
              alignItems: 'stretch',
              minWidth: 0,
              boxSizing: 'border-box',
            }}
          >
            <section
              className="acct"
              style={{ width: '100%', minWidth: 0, boxSizing: 'border-box', gap: 'var(--s2)', flexDirection: 'column', alignSelf: 'stretch' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', minWidth: 0 }}>
                <span className="acct-name" style={{ flex: '1 1 auto' }}>钱包余额</span>
                <a className="tiny" href={APIXD_SITE} target="_blank" rel="noopener noreferrer">控制台 / 充值 ↗</a>
                <button type="button" className="tiny" disabled={busy} onClick={() => { void signOut() }}>退出本地会话</button>
              </div>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 'var(--s2)', flexWrap: 'wrap', minWidth: 0 }}>
                <span className="acct-total-v">{formatYuan(bootstrap.balance)}</span>
                <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--faint)' }}>
                  {`冻结 ${formatYuan(bootstrap.frozenBalance)} · 并发 ${String(bootstrap.concurrency)}`}
                </span>
                {bootstrap.status !== '' && bootstrap.status !== 'active' && (
                  <span className="pill" data-tone="warn">{bootstrap.status}</span>
                )}
              </div>

              <div style={{ marginTop: 'auto', paddingTop: 'var(--s2)', display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: '6px', flexWrap: 'wrap', minWidth: 0 }}>
                  <span style={{ fontSize: 'var(--fs-xs)' }}>{`今日实付 ${formatYuan(stats?.todayActualCost ?? 0)}`}</span>
                  <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--muted)' }}>
                    {`· 近 7 天 ${compactNumber(trendHasData ? trendTotal : (stats?.tokens ?? 0))} Token`}
                  </span>
                  <span style={{ marginLeft: 'auto', fontSize: 'var(--fs-xs)', color: 'var(--faint)' }}>
                    {`今日免费积分消耗 ${(stats?.todayFreePoints ?? 0).toFixed(2)}`}
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'flex-end', gap: '4px', height: '44px', minWidth: 0 }}>
                  {(trendBars.length > 0 ? trendBars : EMPTY_TREND_SLOTS).map((bar, index) => {
                    // An empty day still gets a visible tick: a 4% bar reads as
                    // blank space, which is what made the card look empty.
                    const pct = bar.tokens > 0 ? Math.max(8, Math.round((bar.tokens / trendMax) * 100)) : 16
                    return (
                      <div
                        key={`bar-${bar.label}-${String(index)}`}
                        title={trendBars.length > 0
                          ? `${bar.label} · ${bar.tokens.toLocaleString()} Token · ${formatYuan(bar.cost)}`
                          : '按日趋势暂不可用'}
                        style={{ flex: '1 1 0', minWidth: 0, height: '100%', display: 'flex', alignItems: 'flex-end' }}
                      >
                        <div
                          style={{
                            width: '100%',
                            // A full-width bar on a now-full-width card turned
                            // into a grey brick; keep the bars slim and centred.
                            maxWidth: '36px',
                            margin: '0 auto',
                            height: `${String(pct)}%`,
                            borderRadius: '3px 3px 0 0',
                            // Brand primary is near-white in this theme, so the
                            // data bars take the success accent instead of a
                            // neutral grey that reads as an empty block.
                            background: bar.tokens > 0
                              ? 'color-mix(in oklab, var(--ok) 68%, var(--surface-2))'
                              : 'var(--surface-3)',
                            borderTop: bar.tokens > 0 ? undefined : '1px solid var(--line-2)',
                          }}
                        />
                      </div>
                    )
                  })}
                </div>
                {trendBars.length > 0 && (
                  <div style={{ display: 'flex', gap: '4px', minWidth: 0 }}>
                    {trendBars.map((bar, index) => (
                      <span
                        key={`axis-${bar.label}-${String(index)}`}
                        style={{
                          flex: '1 1 0',
                          minWidth: 0,
                          textAlign: 'center',
                          fontSize: '10px',
                          color: 'var(--faint)',
                          overflow: 'hidden',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {bar.label}
                      </span>
                    ))}
                  </div>
                )}
                {trendBars.length === 0 && (
                  <span style={{ fontSize: '10px', color: 'var(--faint)' }}>按日趋势暂不可用</span>
                )}
              </div>
            </section>

            <section
              className="acct"
              style={{ width: '100%', minWidth: 0, boxSizing: 'border-box', gap: 'var(--s2)', flexDirection: 'column', alignSelf: 'stretch' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', minWidth: 0 }}>
                <span className="acct-name" style={{ flex: '1 1 auto' }}>免费国模积分</span>
                <span className="badge" data-kind="free">{`连签 ${String(doneDays)} 天`}</span>
                {!checkedToday && rewards !== null && <span className="badge" data-kind="plan">今日未签</span>}
              </div>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 'var(--s2)', flexWrap: 'wrap', minWidth: 0 }}>
                <span className="acct-total-v">{formatPointBalance(rewards?.remaining ?? 0)}</span>
                <span className="acct-total-u">积分</span>
                <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--faint)' }}>
                  {`/ 日上限 ${formatPointBalance(rewards?.dailyCap ?? 0)} 积分`}
                </span>
                <span className="mono" style={{ marginLeft: 'auto', fontSize: 'var(--fs-xs)', color: 'var(--faint)' }}>
                  {`${countdown(rewards?.nextResetAt ?? '', now) || '—'} 后重置`}
                </span>
              </div>
              <div className="quota-bar" data-low={rewardPct < 20 ? 'true' : undefined} style={{ marginTop: '2px' }}>
                <span style={{ width: `${String(rewardPct)}%` }} />
              </div>

              {(
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: `repeat(${String(ladderCols)}, minmax(0, 1fr))`,
                    gap: '4px',
                    marginTop: 'auto',
                    paddingTop: 'var(--s2)',
                    minWidth: 0,
                  }}
                >
                  {ladder.map((points, index) => {
                    const done = index < doneDays
                    const isToday = index === todayIndex
                    const isGift = index === 6
                    const dayLabel = `第 ${String(index + 1)} 天${isGift ? '+' : ''}`
                    const claimable = isToday && !done
                    return (
                      <div
                        key={`ladder-${String(index + 1)}`}
                        title={`${dayLabel} · ${formatLadderPoints(points)} 积分${isGift ? ' · 满 7 天连签礼' : ''}`}
                        style={{
                          position: 'relative',
                          minWidth: 0,
                          padding: '3px 2px',
                          borderRadius: 'var(--r-sm)',
                          border: `1px solid ${claimable ? 'color-mix(in oklab, var(--accent) 55%, transparent)' : 'var(--line-2)'}`,
                          background: claimable ? 'var(--accent-dim)' : 'transparent',
                          textAlign: 'center',
                          lineHeight: 1.3,
                        }}
                      >
                        {done && (
                          <span
                            aria-hidden="true"
                            style={{
                              position: 'absolute',
                              top: '2px',
                              right: '3px',
                              fontSize: '9px',
                              lineHeight: 1,
                              color: 'var(--ok)',
                            }}
                          >
                            ✓
                          </span>
                        )}
                        <span style={{ display: 'block', fontSize: '10px', color: 'var(--faint)', whiteSpace: 'nowrap' }}>
                          {`${dayLabel}${isGift ? ' 🎁' : ''}`}
                        </span>
                        <span
                          style={{
                            display: 'block',
                            fontSize: 'var(--fs-xs)',
                            fontWeight: 600,
                            color: claimable ? 'var(--accent)' : (done ? 'var(--text)' : 'var(--muted)'),
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {`${formatLadderPoints(points)} 积分`}
                        </span>
                        {claimable && (
                          <span style={{ display: 'block', fontSize: '9px', color: 'var(--accent)', whiteSpace: 'nowrap' }}>
                            可领
                          </span>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}

              <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--s2)', flexWrap: 'wrap', paddingTop: 'var(--s2)', minWidth: 0 }}>
                {checkedToday
                  ? <a className="btn" href={APIXD_REWARDS_URL} target="_blank" rel="noopener noreferrer">查看福利 ↗</a>
                  : <a className="btn btn-primary" href={APIXD_REWARDS_URL} target="_blank" rel="noopener noreferrer">去官方签到 ↗</a>}
                <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--faint)', minWidth: 0 }}>
                  {checkedToday
                    ? `今日已签${doneDays >= 7 || ladder[doneDays] === undefined ? '' : ` · 明日第 ${String(doneDays + 1)} 天 +${formatLadderPoints(ladder[doneDays] ?? 0)} 积分`}`
                    : '签到在官网完成，插件不会代签'}
                </span>
              </div>
            </section>
          </div>
        )}

        {snapshot?.configured === true && (
          <section className="sec">
            <div
              className="sec-head"
              style={{
                display: 'grid',
                gridTemplateColumns: 'minmax(0, 1fr) auto',
                alignItems: 'center',
                width: '100%',
                boxSizing: 'border-box',
                minWidth: 0,
              }}
            >
              <span className="sec-title" style={{ minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                分组
              </span>
              <span className="sec-actions" style={{ justifySelf: 'end', marginLeft: 0 }}>
                <span className="badge">{`${String(keys.length)} 个`}</span>
              </span>
            </div>
            {keys.length === 0
              ? <p className="note">还没有 Key。点右上角「＋ 创建并绑定 Key」，选一个分组即可。</p>
              : (
                <div className="stack">
                  {keys.map(key => {
                    const group = groups.find(item => item.id === key.groupId)
                    // The free lane (#91) is a welfare group the public catalog
                    // does not list, so a missing entry is expected there — show
                    // its real name instead of a misleading "0 款模型".
                    const missingName = key.groupId === APIXD_FREE_GROUP_ID ? '免费国模体验组' : `分组 #${String(key.groupId)}`
                    const groupName = group?.name ?? missingName
                    const isFreeLane = group?.subscriptionType === 'subscription' || key.groupId === APIXD_FREE_GROUP_ID
                    const route = routeByGroup.get(key.groupId)
                    /**
                     * The roster this group's lane publishes, plus that lane's
                     * OFF set. Both are keyed the same way the lane filters
                     * (`groupId:modelId`), so a switch here IS the picker.
                     */
                    const roster = modelList?.groups.find(item => item.id === key.groupId)?.models ?? []
                    const off = new Set(modelList?.disabled ?? [])
                    const isOff = (model: { id: string; key: string }): boolean => off.has(model.key) || off.has(model.id)
                    const onCount = roster.filter(model => !isOff(model)).length
                    const expanded = expandedGroup === key.groupId
                    const modelTotal = group?.models.length ?? roster.length
                    const closing = (event: { stopPropagation: () => void }): void => { event.stopPropagation() }
                    return (
                      <div
                        className="acct"
                        key={key.id}
                        style={{ width: '100%', minWidth: 0, boxSizing: 'border-box' }}
                      >
                        {/*
                          Two lines, no repeated title: line one is "who", line
                          two is "how it is doing". The whole head toggles, and
                          every control inside stops the event so a delete or a
                          switch never collapses the card it sits in.
                        */}
                        <div
                          role="button"
                          tabIndex={0}
                          aria-expanded={expanded}
                          aria-label={`${groupName}，${expanded ? '收起' : '展开'}模型列表`}
                          onClick={() => { setExpandedGroup(prev => (prev === key.groupId ? undefined : key.groupId)) }}
                          onKeyDown={event => {
                            if (event.key !== 'Enter' && event.key !== ' ') return
                            event.preventDefault()
                            setExpandedGroup(prev => (prev === key.groupId ? undefined : key.groupId))
                          }}
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '6px',
                            minWidth: 0,
                            cursor: 'pointer',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 }}>
                            <span className="acct-dot" style={{ background: key.status === 'active' ? 'var(--ok)' : 'var(--warn)' }} />
                            <span
                              className="acct-name"
                              title={`${groupName} · ${key.name}`}
                              style={{ fontSize: 'var(--fs-sm)', fontWeight: 600, flex: '0 1 auto', minWidth: 0 }}
                            >
                              {groupName}
                            </span>
                            <span className="badge" data-kind={isFreeLane ? 'free' : undefined}>
                              {isFreeLane ? '免费积分 1×' : (group === undefined ? '—' : formatMultiplier(group.rateMultiplier))}
                            </span>
                            <span className="mono" style={{ color: 'var(--faint)', fontSize: 'var(--fs-xs)', flex: '0 0 auto' }}>
                              {`••••${key.suffix}`}
                            </span>
                            {key.status !== 'active' && <span className="pill" data-tone="warn">{key.status || '未知'}</span>}
                            <span style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '4px', flex: '0 0 auto' }}>
                              {/*
                                Borderless until hovered: a permanent red label
                                reads as an already-armed destructive control.
                              */}
                              <button
                                type="button"
                                className="tiny"
                                title="先删除 apixd.top 上的这把 Key，再清除本机保存的绑定"
                                disabled={busy}
                                onMouseEnter={() => { setHoverDelete(key.id) }}
                                onMouseLeave={() => { setHoverDelete(current => (current === key.id ? undefined : current)) }}
                                style={{
                                  background: 'none',
                                  border: '1px solid transparent',
                                  minHeight: '22px',
                                  padding: '0 6px',
                                  color: armedDelete === key.id || hoverDelete === key.id ? 'var(--danger)' : 'var(--faint)',
                                  borderColor: armedDelete === key.id
                                    ? 'color-mix(in oklch, var(--danger) 42%, transparent)'
                                    : 'transparent',
                                }}
                                onClick={event => {
                                  closing(event)
                                  if (armedDelete === key.id) void removeKey(key)
                                  else setArmedDelete(key.id)
                                }}
                              >
                                {armedDelete === key.id ? '确认删除' : '删除'}
                              </button>
                              <svg
                                width="12"
                                height="12"
                                viewBox="0 0 12 12"
                                aria-hidden="true"
                                style={{
                                  color: 'var(--muted)',
                                  flex: '0 0 auto',
                                  transform: expanded ? 'rotate(90deg)' : 'none',
                                  transition: 'transform 160ms ease',
                                }}
                              >
                                <path
                                  d="M4.5 2.5 L8 6 L4.5 9.5"
                                  fill="none"
                                  stroke="currentColor"
                                  strokeWidth="1.2"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                />
                              </svg>
                            </span>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 'var(--s2)', flexWrap: 'wrap', minWidth: 0 }}>
                            <span
                              style={{
                                flex: '1 1 220px',
                                minWidth: 0,
                                fontSize: 'var(--fs-xs)',
                                color: 'var(--faint)',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {`${String(modelTotal)} 款模型 · 并发 ${String(key.currentConcurrency)} · 余额接续：${key.walletFallback ? '开' : '关'}`}
                              {route !== undefined && route.calls > 0
                                ? ` · 可用率 ${formatAvailability(route.availability)} · 首字 ${formatLatency(route.ttftMs)}`
                                : ''}
                            </span>
                            {/*
                              The 24h strip, aligned with the metric it belongs to.
                              A group the feed does not mention renders nothing —
                              a row of red bars would report an outage that never
                              happened.
                            */}
                            {route !== undefined && (
                              <span style={{ flex: keyRow ? '0 0 168px' : '1 1 100%', minWidth: 0, display: 'flex' }}>
                                <RouteBars status={route} height={6} />
                              </span>
                            )}
                          </div>
                        </div>
                        {expanded && (
                          <div
                            style={{
                              // Full-bleed to the card's own padding, so the
                              // divider reads as a seam rather than a boxed-off
                              // second card.
                              margin: '2px calc(-1 * var(--s3)) calc(-1 * var(--s3))',
                              borderTop: '1px solid var(--line)',
                              background: 'rgba(255, 255, 255, 0.02)',
                              borderRadius: '0 0 var(--r-lg) var(--r-lg)',
                              padding: '12px 14px',
                              display: 'flex',
                              flexDirection: 'column',
                              gap: '10px',
                              minWidth: 0,
                            }}
                          >
                            {roster.length === 0
                              ? (
                                <p className="note" style={{ margin: 0 }}>
                                  {modelList === undefined
                                    ? '正在读取模型名册…'
                                    : '这个分组还没有同步到模型名册。点右上角「刷新」重新同步一次。'}
                                </p>
                              )
                              : (
                                <>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--s2)', minWidth: 0 }}>
                                    <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--muted)' }}>模型</span>
                                    <span className="sec-n num">{`${String(onCount)}/${String(roster.length)}`}</span>
                                    <span style={{ marginLeft: 'auto', display: 'flex', gap: '2px' }}>
                                      {/*
                                        Deliberately lighter than the rows: these
                                        are bulk corrections, not the main action.
                                      */}
                                      <button
                                        type="button"
                                        className="tiny"
                                        disabled={busy}
                                        style={{ background: 'none', border: '1px solid transparent', color: 'var(--muted)', minHeight: '22px' }}
                                        onClick={() => { void setGroupModels(key.groupId, true) }}
                                      >
                                        全开
                                      </button>
                                      <button
                                        type="button"
                                        className="tiny"
                                        disabled={busy}
                                        style={{ background: 'none', border: '1px solid transparent', color: 'var(--muted)', minHeight: '22px' }}
                                        onClick={() => { void setGroupModels(key.groupId, false) }}
                                      >
                                        全关
                                      </button>
                                    </span>
                                  </div>
                                  {/*
                                    Two columns of short bars instead of twelve
                                    full-width rows: the same information, half
                                    the height, and the toggle sits where the eye
                                    already is.
                                  */}
                                  <div
                                    style={{
                                      display: 'grid',
                                      // 640, not the card's own 720 breakpoint: two
                                      // columns of a short bar stay readable well
                                      // below the width where the header needs to
                                      // stack.
                                      gridTemplateColumns: viewportWidth >= 640 ? 'repeat(2, minmax(0, 1fr))' : 'minmax(0, 1fr)',
                                      gap: '8px',
                                      minWidth: 0,
                                    }}
                                  >
                                    {roster.map(model => {
                                      const active = !isOff(model)
                                      const probe = modelTests[`${String(key.groupId)}:${model.id}`]
                                      const testing = probe !== undefined && 'running' in probe
                                      // `GLM 5.4 · x0.09` → name + muted rate. The
                                      // suffix is already display-only; the wire
                                      // id never carries it.
                                      const cut = model.label.lastIndexOf(' · ')
                                      const name = cut > 0 ? model.label.slice(0, cut) : model.label
                                      const rate = cut > 0 ? model.label.slice(cut + 3) : ''
                                      return (
                                        <div
                                          key={model.key}
                                          title={model.id}
                                          style={{
                                            display: 'flex',
                                            alignItems: 'center',
                                            gap: '8px',
                                            minWidth: 0,
                                            padding: '5px 8px',
                                            borderRadius: 'var(--r-sm)',
                                            background: 'rgba(255, 255, 255, 0.03)',
                                          }}
                                        >
                                          <span
                                            style={{
                                              flex: '1 1 auto',
                                              minWidth: 0,
                                              overflow: 'hidden',
                                              textOverflow: 'ellipsis',
                                              whiteSpace: 'nowrap',
                                              fontSize: 'var(--fs-xs)',
                                              color: active ? 'var(--text)' : 'var(--muted)',
                                              opacity: active ? 1 : 0.55,
                                            }}
                                          >
                                            {name}
                                            {rate === ''
                                              ? ''
                                              : <span style={{ color: 'var(--faint)', marginLeft: '5px' }}>{`· ${rate}`}</span>}
                                          </span>
                                          {probe !== undefined && !testing && !probe.ok && (
                                            <span
                                              style={{
                                                flex: '0 1 auto',
                                                maxWidth: '40%',
                                                fontSize: '9px',
                                                color: 'var(--danger)',
                                                overflow: 'hidden',
                                                textOverflow: 'ellipsis',
                                                whiteSpace: 'nowrap',
                                              }}
                                            >
                                              {probe.message}
                                            </span>
                                          )}
                                          <button
                                            type="button"
                                            className="tiny"
                                            title="用本分组的 Key 对该模型发一次最小请求（max_tokens: 1）"
                                            disabled={testing}
                                            style={{
                                              flex: '0 0 auto',
                                              background: 'none',
                                              border: '1px solid transparent',
                                              minHeight: '20px',
                                              padding: '0 5px',
                                              color: probe !== undefined && !testing && probe.ok ? 'var(--ok)' : 'var(--muted)',
                                              fontVariantNumeric: 'tabular-nums',
                                            }}
                                            onClick={() => { void runModelTest(key.groupId, model.id) }}
                                          >
                                            {testing
                                              ? '…'
                                              : probe !== undefined && probe.ok ? `${String(probe.latencyMs)}ms` : '测试'}
                                          </button>
                                          {/*
                                            A real switch, not a labelled button:
                                            the row's state should be readable
                                            without reading a word.
                                          */}
                                          <button
                                            type="button"
                                            role="switch"
                                            aria-checked={active}
                                            aria-label={`${model.id}${active ? ' 已启用' : ' 已停用'}`}
                                            disabled={busy}
                                            onClick={() => { void toggleModel(model, active) }}
                                            style={{
                                              position: 'relative',
                                              flex: '0 0 auto',
                                              width: '26px',
                                              height: '15px',
                                              padding: 0,
                                              borderRadius: '999px',
                                              border: `1px solid ${active ? 'var(--accent-line)' : 'var(--line-3)'}`,
                                              background: active ? 'var(--accent-dim)' : 'var(--surface-2)',
                                              cursor: busy ? 'default' : 'pointer',
                                              transition: 'background 140ms ease, border-color 140ms ease',
                                            }}
                                          >
                                            <span
                                              style={{
                                                position: 'absolute',
                                                top: '1px',
                                                left: active ? '12px' : '1px',
                                                width: '11px',
                                                height: '11px',
                                                borderRadius: '50%',
                                                background: active ? 'var(--accent)' : 'var(--faint)',
                                                transition: 'left 140ms ease, background 140ms ease',
                                              }}
                                            />
                                          </button>
                                        </div>
                                      )
                                    })}
                                  </div>
                                </>
                              )}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            {boundGroup !== undefined && <p className="note">最近创建于分组「{boundGroup.name}」（{formatMultiplier(boundGroup.rateMultiplier)} 倍率）。</p>}
          </section>
        )}
      {/*
        分组选择器。

        设计体系里没有浮层/弹窗的类（只有 .sec / .filters / .chip / .facts），
        按仓库规则不能在 src 里另造一套，所以这里用「页内面板」承担弹窗的职责：
        同一时刻只有一个写操作入口，选完即收起。窄屏 390px 上它比浮层更稳。
        它必须留在 .mbody 里：挪出去会丢掉内容列的内边距，宽度也比同页其它
        section 宽 16–24px（1280 与 390 都量到过）。
      */}
      {pickerOpen && (
        <section className="sec" ref={pickerRef} style={{ scrollMarginTop: '72px' }}>
          <div
            className="sec-head"
            style={{
              display: 'grid',
              gridTemplateColumns: 'minmax(0, 1fr) auto',
              alignItems: 'center',
              width: '100%',
              boxSizing: 'border-box',
              minWidth: 0,
            }}
          >
            <span className="sec-title" style={{ minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              选择分组创建 Key
            </span>
            <span className="sec-actions" style={{ justifySelf: 'end', marginLeft: 0 }}>
              <button type="button" className="tiny" onClick={() => { setPickerOpen(false); setConfirmGroup(undefined) }}>收起</button>
            </span>
          </div>
          <div className="row" style={{ minWidth: 0 }}>
            <input
              type="search"
              className="input"
              placeholder="搜索分组 / 平台 / 模型"
              value={query}
              onChange={event => setQuery(event.target.value)}
              style={{ minWidth: 0 }}
            />
          </div>
          <div className="filters" style={{ minWidth: 0 }}>
            <button type="button" className="chip" aria-pressed={platform === ''} onClick={() => setPlatform('')}>全部</button>
            <button
              type="button"
              className="chip"
              aria-pressed={platform === MAINLAND_TAB}
              onClick={() => setPlatform(platform === MAINLAND_TAB ? '' : MAINLAND_TAB)}
            >
              国产模型
            </button>
            {platforms.map(name => (
              <button
                key={name}
                type="button"
                className="chip"
                aria-pressed={platform === name}
                onClick={() => setPlatform(platform === name ? '' : name)}
              >
                {platformLabel(name)}
              </button>
            ))}
          </div>
          {catalogError !== undefined && <p className="hint" role="alert">{catalogError}</p>}
          {visibleGroups.length === 0 && <p className="note">没有匹配的分组。</p>}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: pickerTwoCol ? 'repeat(2, minmax(0, 1fr))' : 'minmax(0, 1fr)',
              gap: 'var(--s2)',
              minWidth: 0,
              boxSizing: 'border-box',
            }}
          >
            {visibleGroups.map(group => {
              const existing = keys.find(key => key.groupId === group.id)
              const confirming = confirmGroup === group.id
              const cheap = group.rateMultiplier > 0 && group.rateMultiplier <= 0.2
              // The synthesised free-lane card carries no roster (the vendor does
              // not publish one), so it shows a purpose line instead of a count,
              // and its own badge wording instead of a bare `1×`.
              const freeLane = group.id === APIXD_FREE_GROUP_ID && group.models.length === 0
              return (
                <div
                  className="acct"
                  key={group.id}
                  style={{ width: '100%', minWidth: 0, boxSizing: 'border-box', gap: 'var(--s1)', alignSelf: 'stretch' }}
                >
                  <div className="acct-head" style={{ gap: '6px', minWidth: 0, alignItems: 'baseline' }}>
                    <span className="acct-name" title={group.name} style={{ whiteSpace: 'normal' }}>{group.name}</span>
                    <span className="badge" data-kind={freeLane || cheap ? 'free' : undefined}>
                      {freeLane ? '免费积分 1×' : formatMultiplier(group.rateMultiplier)}
                    </span>
                  </div>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                      flexWrap: 'wrap',
                      minWidth: 0,
                      fontSize: 'var(--fs-xs)',
                      color: 'var(--faint)',
                    }}
                  >
                    <span>{`#${String(group.id)}`}</span>
                    <span>{freeLane ? '每日签到积分池' : `${platformLabel(group.platform)} · ${String(group.models.length)} 款模型`}</span>
                    {group.subscriptionType !== '' && <span className="badge">{group.subscriptionType}</span>}
                    {group.exclusive && <span className="badge">独享</span>}
                  </div>
                  {group.intro !== '' && <p className="note" style={{ margin: 0 }}>{clipIntro(group.intro)}</p>}
                  <RouteStatus status={routeByGroup.get(group.id)} height={6} compact />
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 'var(--s2)',
                      flexWrap: 'wrap',
                      marginTop: 'auto',
                      paddingTop: 'var(--s1)',
                      minWidth: 0,
                    }}
                  >
                    {existing !== undefined && <span className="badge" data-kind="plan">{`已有 Key ••••${existing.suffix}`}</span>}
                    {confirming && <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--warn)' }}>再点一次确认</span>}
                    <button
                      type="button"
                      className={confirming ? 'tiny tiny-primary' : 'tiny'}
                      style={{ marginLeft: 'auto' }}
                      disabled={busy}
                      onClick={() => { void createInGroup(group) }}
                    >
                      {confirming ? '确认创建' : '创建并绑定'}
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      )}
        <p className="note" style={{ fontSize: 'var(--fs-xs)', color: 'var(--faint)' }}>
          {'倍率与价格以控制台为准；签到、抽奖、明文取回与充值请前往 apixd.top'}
        </p>
      </div>
    </main>
  )
}

