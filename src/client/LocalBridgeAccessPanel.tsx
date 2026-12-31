/**
 * Local-lane entry to Bridge pairing & QuotaCenter (P2/P3).
 *
 * Rendered INSIDE the Magpie page's `main.main > .mbody` (below `mhead` / main
 * navigation, only when `magpieEntry` is enabled). Default collapsed so it never
 * sits above the Logo as a permanent cross-tab top banner or steals page height.
 * Uses design-system `.card` / `.stack` / `.chip` / `.btn` classes and variables.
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
  const [open, setOpen] = useState(false)
  const center = useQuotaCenter()
  const st = center.bridge.state
  const online = st.status?.bridgeOnline === true || st.status?.magpieMode?.health?.gateway?.online === true
  const pairingView = selectBridgePairingView(st)
  const bridgeUrl = loopbackManageUrl(st.status?.manageUrl, st.status?.controlUrl)
  const pairingColor = pairingView.tone === 'ok' ? 'var(--qc-ok)' : pairingView.tone === 'warn' ? 'var(--qc-warn)' : 'var(--qc-muted)'

  return (
    <section className="card stack" data-testid="local-bridge-access-panel" data-open={open} style={{ minWidth: 0 }}>
      <div className="sec-head" data-testid="local-bridge-header" style={{ flexWrap: 'wrap', gap: 'var(--s2)', marginBottom: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--s2)', flexWrap: 'wrap', minWidth: 0, flex: '1 1 220px' }}>
          <strong
            className="sec-title"
            title="独立于模型 lane · 当前保持 Local 模式也可配对与查看 Bridge 额度"
          >
            Magpie Bridge 额度与连接
          </strong>
          <span className="chip">{online ? 'Bridge 在线' : 'Bridge 未连接'}</span>
          <span className="chip" data-testid="local-bridge-pairing-tag" data-tone={pairingView.tone} style={{ color: pairingColor }}>
            {pairingView.label}
          </span>
        </div>
        <button
          type="button"
          className="btn"
          data-testid="local-bridge-toggle-btn"
          aria-expanded={open}
          onClick={() => { setOpen((v) => !v) }}
        >
          {open ? '收起' : '展开 Bridge 额度'}
        </button>
      </div>
      {open && (
        <div style={{ minWidth: 0 }}>
          <QuotaCenter
            variant="fullscreen"
            center={center}
            privacyRevealed={false}
            bridgeUrl={bridgeUrl}
            section="quotas"
          />
        </div>
      )}
    </section>
  )
}
