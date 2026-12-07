/**
 * Magpie-mode composer indicator + Hover preview + Click Quota Center (small window).
 *
 * - Dock bar: `[Channel Icon] WorkBuddy  剩余 92%  剩余 16,280 积分` (no progress bar, no online/paired noise)
 * - Mouse Hover: lightweight preview card above the dock bar (never closes while pointer is inside, 180ms leave delay)
 * - Click: opens the unified `QuotaCenter` (`variant="popover"`) sharing 100% of data & actions with the main panel
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { CreditDot } from './CreditDot.tsx'
import { resolveMagpieManageUrl } from './MagpieAwareCard.tsx'
import { XDPOOL_MODE_CHANGED_EVENT } from './mode-switch.ts'
import {
  channelGlyph,
  earliestChannelExpiry,
  pickDockChannel,
  type ChannelQuotaSummary,
} from './quota-aggregate.ts'
import { useQuotaCenter } from './useQuotaCenter.ts'
import { QuotaCenter } from './QuotaCenter.tsx'
import { POOL_MAGPIE_STATUS_PATH } from '../status-paths.ts'
import type { XdPoolSettingsKey } from './locales.ts'

type Translate = (key: XdPoolSettingsKey, params?: Record<string, unknown>) => string

interface MagpieStatus {
  controlUrl?: string
  manageUrl?: string
  paired?: boolean
  provider?: string
  health?: {
    gateway?: { baseUrl?: string; online?: boolean; version?: string | null; latencyMs?: number | null }
    protocol?: string
  }
  catalog?: { revision?: string; models?: number; fetchedAt?: string }
}

function fmtShortNum(n: number): string {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(n)
}

function fmtShortTokens(n: number): string {
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(2)} 亿`
  if (n >= 10_000) return `${(n / 10_000).toFixed(1)} 万`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(Math.trunc(n))
}

export { pickDockChannel }

export function MagpieAwareCreditDot(input: {
  readonly t?: Translate | undefined
  readonly sessionId?: string | undefined
}): ReactElement | null {
  const [status, setStatus] = useState<MagpieStatus | null | undefined>(undefined)

  const probe = useCallback(async () => {
    try {
      const response = await fetch(POOL_MAGPIE_STATUS_PATH, { cache: 'no-store' })
      if (!response.ok) { setStatus(null); return }
      const body = await response.json() as { ok?: boolean; magpieMode?: MagpieStatus }
      setStatus(body.ok === true && body.magpieMode !== undefined ? body.magpieMode : null)
    } catch {
      setStatus(null)
    }
  }, [])

  useEffect(() => {
    void probe()
    const onModeChanged = () => { void probe() }
    if (typeof window !== 'undefined') {
      window.addEventListener(XDPOOL_MODE_CHANGED_EVENT, onModeChanged)
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener(XDPOOL_MODE_CHANGED_EVENT, onModeChanged)
      }
    }
  }, [probe])

  if (status === undefined) return null
  if (status === null) return <CreditDot t={input.t} sessionId={input.sessionId} />
  return <MagpieCreditDot initial={status} onModeReprobe={probe} />
}

function MagpieCreditDot({
  initial,
  onModeReprobe,
}: {
  initial: MagpieStatus
  onModeReprobe: () => Promise<void>
}): ReactElement {
  const [status, setStatus] = useState<MagpieStatus>(initial)
  const [open, setOpen] = useState(false)
  const [hoverOpen, setHoverOpen] = useState(false)
  const [privacyRevealed, setPrivacyRevealed] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number } | undefined>(undefined)
  const [hoverPos, setHoverPos] = useState<{ top: number; left: number } | undefined>(undefined)
  const anchorRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const hoverRef = useRef<HTMLDivElement | null>(null)
  const hoverTimerRef = useRef<number | undefined>(undefined)

  const refreshStatus = useCallback(async (forceRefresh = true) => {
    try {
      const url = forceRefresh ? `${POOL_MAGPIE_STATUS_PATH}?refresh=1` : POOL_MAGPIE_STATUS_PATH
      const response = await fetch(url, { cache: 'no-store' })
      if (!response.ok) return
      const body = await response.json() as { ok?: boolean; magpieMode?: MagpieStatus }
      if (body.ok === true && body.magpieMode !== undefined) {
        setStatus(body.magpieMode)
      }
    } catch {}
  }, [])

  const gateway = status.health?.gateway
  const online = gateway?.online === true
  const paired = status.paired === true
  const tone = !online ? 'error' : !paired ? 'nodata' : 'ok'
  const bridgeUrl = resolveMagpieManageUrl(status)

  // Unified Quota Center hook (shared data & actions with main panel!)
  const center = useQuotaCenter({
    enabled: online && paired,
    pollIntervalMs: 30_000,
    loadGroups: false,
  })

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      void refreshStatus(true)
    }, 30_000)
    return () => { window.clearInterval(timer) }
  }, [refreshStatus])

  const cancelHoverClose = useCallback(() => {
    if (hoverTimerRef.current !== undefined) {
      window.clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = undefined
    }
  }, [])

  const scheduleHoverClose = useCallback(() => {
    cancelHoverClose()
    hoverTimerRef.current = window.setTimeout(() => {
      setHoverOpen(false)
    }, 180)
  }, [cancelHoverClose])

  useEffect(() => () => { cancelHoverClose() }, [cancelHoverClose])

  const measurePanel = useCallback((
    el: HTMLDivElement | null,
    fallbackW: number,
    fallbackH: number,
    setter: (next: { top: number; left: number }) => void,
  ): void => {
    const anchor = anchorRef.current
    if (anchor === null) return
    const box = anchor.getBoundingClientRect()
    const width = el?.offsetWidth ?? fallbackW
    const height = el?.offsetHeight ?? fallbackH
    const margin = 8
    const left = Math.min(
      Math.max(margin, box.left + box.width / 2 - width / 2),
      Math.max(margin, window.innerWidth - width - margin),
    )
    const above = box.top - height - 8
    const top = above >= margin ? above : Math.min(window.innerHeight - height - margin, box.bottom + 8)
    setter({ top, left })
  }, [])

  useLayoutEffect(() => {
    if (!open) { setPos(undefined); return }
    measurePanel(panelRef.current, 448, 520, setPos)
  }, [open, center.channels, center.activeUsage, measurePanel])

  useLayoutEffect(() => {
    if (!hoverOpen || open) { setHoverPos(undefined); return }
    measurePanel(hoverRef.current, 296, 180, setHoverPos)
  }, [hoverOpen, open, center.channels, measurePanel])

  useEffect(() => {
    if (!open) return
    void refreshStatus(true)
    void center.refreshAll(false)
    const onDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (target !== null && panelRef.current?.contains(target) === true) return
      if (target !== null && anchorRef.current?.contains(target) === true) return
      setOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, refreshStatus, center.refreshAll])

  // Format dock bar text strictly per Section 3:
  // `[Channel Icon] WorkBuddy  剩余 92%  剩余 16,280 积分`
  const dockCh: ChannelQuotaSummary | undefined = center.dockChannel
  const glyph = dockCh !== undefined
    ? channelGlyph(dockCh.provider, dockCh.name)
    : { glyph: 'X', tone: online ? '#818cf8' : '#f87171' }

  let dockName = !online ? 'Magpie 离线' : !paired ? 'XDPool 未配对' : (dockCh?.name ?? 'XDPool')
  let dockPctText = ''
  let dockRemText = ''
  let dockPctNum: number | null = null

  if (online && paired && dockCh !== undefined) {
    if (dockCh.credits !== null) {
      dockPctNum = dockCh.credits.remainingPercent !== null ? Math.round(dockCh.credits.remainingPercent) : null
      dockPctText = dockPctNum !== null ? `剩余 ${dockPctNum}%` : ''
      dockRemText = `剩余 ${fmtShortNum(dockCh.credits.remaining)} 积分`
    } else if (dockCh.tokens !== null) {
      dockPctNum = dockCh.tokens.remainingPercent !== null ? Math.round(dockCh.tokens.remainingPercent) : null
      dockPctText = dockPctNum !== null ? `剩余 ${dockPctNum}%` : ''
      dockRemText = `剩余 ${fmtShortTokens(dockCh.tokens.remaining)} tok`
    } else {
      dockRemText = `${dockCh.accountCount} 个账号`
    }
  } else if (online && paired) {
    dockRemText = '等待请求'
  }

  const pctTone: 'low' | 'err' | undefined = dockPctNum !== null
    ? (dockPctNum <= 15 ? 'err' : dockPctNum <= 35 ? 'low' : undefined)
    : undefined

  // Hover preview channels: show recent channel first, plus up to 3 other channels separately (never merged!)
  const hoverChannels = (() => {
    const list: ChannelQuotaSummary[] = []
    if (dockCh !== undefined) list.push(dockCh)
    for (const ch of center.channels) {
      if (ch.provider !== dockCh?.provider && list.length < 4) list.push(ch)
    }
    return list
  })()

  return (
    <span className="dsm-xdpool-dotwrap" data-tone={tone}>
      <button
        ref={anchorRef}
        type="button"
        className="dsm-xdpool-dockpill"
        data-testid="xdpool-dock-bar"
        data-state={online && paired ? 'alive' : 'empty'}
        data-tone={tone}
        aria-expanded={open}
        aria-label={`${dockName} ${dockPctText} ${dockRemText}`.trim()}
        onMouseEnter={() => {
          cancelHoverClose()
          if (!open) setHoverOpen(true)
        }}
        onMouseLeave={scheduleHoverClose}
        onClick={() => {
          cancelHoverClose()
          setHoverOpen(false)
          setOpen((v) => !v)
        }}
      >
        <span
          className="qc-glyph qc-glyph-sm"
          style={{ background: glyph.tone }}
          aria-hidden="true"
        >
          {glyph.glyph}
        </span>
        <span className="dsm-xdpool-dockpill-main">{dockName}</span>
        {dockPctText !== '' && (
          <span className="dsm-xdpool-dockpill-tag" data-tone={pctTone}>
            {dockPctText}
          </span>
        )}
        {dockRemText !== '' && (
          <span className="dsm-xdpool-dockpill-tag">
            {dockRemText}
          </span>
        )}
      </button>

      {/* Lightweight Hover Preview (opens on mouse hover without clicking) */}
      {hoverOpen && !open && createPortal(
        <div
          ref={hoverRef}
          className="qc-root qc-hover"
          data-testid="xdpool-dock-hover"
          role="tooltip"
          onMouseEnter={cancelHoverClose}
          onMouseLeave={scheduleHoverClose}
          style={hoverPos === undefined
            ? { visibility: 'hidden', position: 'fixed' }
            : { position: 'fixed', top: `${String(hoverPos.top)}px`, left: `${String(hoverPos.left)}px`, zIndex: 2147482999 }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11, color: 'var(--qc-muted)' }}>
            <span>{center.dockBasis === 'recent' ? '最近使用与关联渠道额度' : '渠道额度快速预览'}</span>
            <span>{hoverChannels.length} 个渠道</span>
          </div>
          {hoverChannels.length === 0 ? (
            <div style={{ fontSize: 11.5, color: 'var(--qc-muted)' }}>
              {online ? '尚未产生可识别的渠道请求。' : 'Magpie 当前离线（未回退 Local）。'}
            </div>
          ) : (
            <div>
              {hoverChannels.map((ch) => {
                const cg = channelGlyph(ch.provider, ch.name)
                const now = Date.now()
                // Expiry is a per-unit fact: a token reset never answers a credits badge.
                const creditExpiry = ch.credits !== null ? earliestChannelExpiry(ch, now, 'credits') : null
                const tokenExpiry = ch.tokens !== null ? earliestChannelExpiry(ch, now, 'tokens') : null
                const isRecent = ch.provider === dockCh?.provider && center.dockBasis === 'recent'
                return (
                  <div key={ch.provider} className="qc-hover-row">
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span className="qc-glyph qc-glyph-sm" style={{ background: cg.tone }}>{cg.glyph}</span>
                        <strong style={{ fontSize: 12 }}>{ch.name}</strong>
                        {isRecent && <span style={{ fontSize: 10, color: 'var(--qc-accent)' }}>最近</span>}
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                        {creditExpiry !== null && (
                          <span className="qc-exp-tag" data-urgency={creditExpiry.urgency} style={{ alignSelf: 'flex-start' }}>
                            积分 · {creditExpiry.label}
                          </span>
                        )}
                        {tokenExpiry !== null && (
                          <span className="qc-exp-tag" data-urgency={tokenExpiry.urgency} style={{ alignSelf: 'flex-start' }}>
                            Token · {tokenExpiry.label}
                          </span>
                        )}
                      </div>
                    </div>
                    <div style={{ textAlign: 'right', fontSize: 11.5, flex: 'none' }}>
                      {ch.credits !== null && (
                        <>
                          <div>
                            <strong>剩余 {fmtShortNum(ch.credits.remaining)}</strong> 积分
                          </div>
                          <div style={{ fontSize: 10.5, color: 'var(--qc-muted)' }}>
                            {ch.credits.remainingPercent !== null ? `剩余 ${Math.round(ch.credits.remainingPercent)}%` : '比例未知'}
                          </div>
                        </>
                      )}
                      {ch.tokens !== null && (
                        <>
                          <div style={{ marginTop: ch.credits !== null ? 3 : 0 }}>
                            <strong>Token 剩 {fmtShortTokens(ch.tokens.remaining)}</strong>
                            {ch.tokens.includesEstimate ? <span style={{ fontSize: 10, color: 'var(--qc-warn)' }}>（估算）</span> : null}
                          </div>
                          <div style={{ fontSize: 10.5, color: 'var(--qc-muted)' }}>
                            {ch.tokens.remainingPercent !== null ? `${Math.round(ch.tokens.remainingPercent)}% · 独立计量` : '独立计量'}
                          </div>
                        </>
                      )}
                      {ch.credits === null && ch.tokens === null && (
                        <span style={{ color: 'var(--qc-dim)' }}>未知</span>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
          <div className="qc-hover-foot">
            点击打开完整额度中心（账号明细 · 签到 · 用量统计）
          </div>
        </div>,
        document.body,
      )}

      {/* Full Unified Quota Center (Small Window Popover) */}
      {open && createPortal(
        <div
          ref={panelRef}
          role="dialog"
          aria-label="XDPool × Magpie 额度中心"
          style={pos === undefined
            ? { visibility: 'hidden', position: 'fixed' }
            : { position: 'fixed', top: `${String(pos.top)}px`, left: `${String(pos.left)}px`, zIndex: 2147483000 }}
        >
          <QuotaCenter
            variant="popover"
            center={center}
            privacyRevealed={privacyRevealed}
            onTogglePrivacy={() => { setPrivacyRevealed((v) => !v) }}
            bridgeUrl={bridgeUrl}
            onModeSwitched={() => {
              setOpen(false)
              void onModeReprobe()
            }}
            onClose={() => { setOpen(false) }}
          />
        </div>,
        document.body,
      )}
    </span>
  )
}
