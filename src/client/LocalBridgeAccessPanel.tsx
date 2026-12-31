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
import { selectBridgePairingView } from './bridge-snapshot-store.ts'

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
  const pairingView = selectBridgePairingView(st)
  const bridgeUrl = loopbackManageUrl(st.status?.manageUrl, st.status?.controlUrl)
  const pairingColor = pairingView.tone === 'ok' ? 'var(--qc-ok)' : pairingView.tone === 'warn' ? 'var(--qc-warn)' : 'var(--qc-muted)'

  return (
    <div style={{ padding: '8px 10px 0', background: 'transparent' }} data-testid="local-bridge-access-wrapper">
      <div className="qc-root" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div
          className="qc-hero"
          style={{ padding: '8px 12px', display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'nowrap' }}
          data-testid="local-bridge-header"
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0, flex: '1 1 auto' }}>
            <strong
              style={{ fontSize: 12.5, whiteSpace: 'nowrap' }}
              title="独立于模型 lane · 当前保持 Local 模式也可配对与查看 Bridge 额度"
            >
              Magpie Bridge 额度与连接
            </strong>
            <span className="qc-unit-tag" style={{ marginLeft: 0 }}>{online ? 'Bridge 在线' : 'Bridge 未连接'}</span>
            <span className="qc-unit-tag" data-testid="local-bridge-pairing-tag" data-tone={pairingView.tone} style={{ marginLeft: 0, color: pairingColor }}>
              {pairingView.label}
            </span>
          </div>
          <button
            type="button"
            className="qc-btn"
            style={{ flexShrink: 0, marginLeft: 'auto' }}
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
