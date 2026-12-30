/**
 * Local-lane entry to Bridge pairing & QuotaCenter (P2/P3).
 *
 * Rendered OUTSIDE `PoolCard` (never a 4th child of `.app`), so local account pool
 * layout stays untouched while users can pair, view live/stale Bridge snapshots,
 * export redacted diagnostics and replay fixtures without switching model lanes.
 */

import { useState, type ReactElement } from 'react'
import { useQuotaCenter } from './useQuotaCenter.ts'
import { QuotaCenter } from './QuotaCenter.tsx'

function loopbackManageUrl(manageUrl?: string, controlUrl?: string): string | undefined {
  const raw = manageUrl ?? controlUrl
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    const u = new URL(raw.trim())
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined
    const host = u.hostname.replace(/^\[|\]$/gu, '')
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return undefined
    return u.toString().replace(/\/+$/u, '')
  } catch {
    return undefined
  }
}

export function LocalBridgeAccessPanel(): ReactElement {
  const [open, setOpen] = useState(true)
  const center = useQuotaCenter()
  const st = center.bridge.state
  const online = st.status?.bridgeOnline === true || st.status?.magpieMode?.health?.gateway?.online === true
  const paired = st.status?.paired === true
  const bridgeUrl = loopbackManageUrl(st.status?.manageUrl, st.status?.controlUrl)

  return (
    <div style={{ padding: '12px 14px 0', background: 'transparent' }} data-testid="local-bridge-access-wrapper">
      <div className="qc-root" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div
          className="qc-hero"
          style={{ padding: '10px 14px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
            <strong style={{ fontSize: 13 }}>Magpie Bridge 额度与连接</strong>
            <span className="qc-unit-tag">{online ? 'Bridge 在线' : 'Bridge 未连接'}</span>
            <span className="qc-unit-tag">{paired ? '已配对' : '未配对'}</span>
            <span style={{ fontSize: 11, color: 'var(--qc-muted)' }}>独立于模型 lane · 当前保持 Local 模式也可配对与看额度</span>
          </div>
          <button
            type="button"
            className="qc-btn"
            data-testid="local-bridge-toggle-btn"
            aria-expanded={open}
            onClick={() => { setOpen((v) => !v) }}
          >
            {open ? '收起' : '展开 Bridge 额度'}
          </button>
        </div>
        {open && (
          <QuotaCenter
            variant="fullscreen"
            center={center}
            privacyRevealed={false}
            bridgeUrl={bridgeUrl}
            section="quotas"
          />
        )}
      </div>
    </div>
  )
}
