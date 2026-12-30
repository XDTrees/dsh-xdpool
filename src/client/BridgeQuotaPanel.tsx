/**
 * Presentational Bridge v1 snapshot panel for QuotaCenter (P3).
 *
 * Renders `toQuotaCenterVM` output inside existing `.qc-*` cards and `--qc-*` /
 * `--dsw-alias-*` theme tokens (zero new global layout classes, zero changes to
 * theme variables). All effects/fetch live in `BridgeSnapshotStore`; this view is
 * deterministic and safe for `react-dom/server` `renderToStaticMarkup`.
 */

import { useState, type CSSProperties, type ReactElement } from 'react'
import type { BridgeQuotaSnapshot, CheckinState, QuotaCenterVM } from '../shared/quota-contract/index.ts'
import { selectEffectiveSnapshot, GOLDEN_FIXTURE_OPTIONS, type BridgeSnapshotStoreState, type DiagnosticExportResult } from './bridge-snapshot-store.ts'

export interface BridgePanelActions {
  refresh: (live?: boolean) => Promise<void>
  checkin: () => Promise<unknown>
  resetHandshake: () => Promise<void>
  startPairing: (controlUrl?: string) => Promise<void>
  pollPairing: (requestId?: string) => Promise<void>
  loadGoldenFixture: (key: string) => boolean
  loadFixtureText: (text: string, label?: string) => boolean
  clearFixture: () => Promise<void>
  exportDiagnostic: () => Promise<DiagnosticExportResult>
}

export interface BridgePanelModel {
  state: BridgeSnapshotStoreState
  vm: QuotaCenterVM | null
  dimmed: boolean
  actions: BridgePanelActions
}

export interface BridgeQuotaPanelProps {
  bridge: BridgePanelModel
  privacyRevealed?: boolean
  bridgeUrl?: string | undefined
  /** Optional download hook (defaults to browser Blob download). */
  onDownload?: (filename: string, text: string) => void
}

export function checkinStateText(state: CheckinState | null | undefined): string {
  if (state === 'signed') return '已签到'
  if (state === 'unsigned') return '未签到'
  return '签到状态未知'
}

function expiryKindText(kind: string | undefined): string | null {
  if (kind === 'permanent') return '永久有效'
  if (kind === 'expiring') return '临期到期'
  if (kind === 'unknown') return '到期未知'
  return null
}

function unitText(unit: string): string {
  if (unit === 'credits') return '积分'
  if (unit === 'tokens') return 'Token'
  if (unit === 'requests') return '请求次数'
  if (unit === 'currency') return '货币'
  return '其他'
}

function statusText(status: string): string {
  if (status === 'ok') return '正常'
  if (status === 'warn') return '部分异常'
  if (status === 'error') return '错误'
  return '未知'
}

function fmtIsoLocal(iso: string | null | undefined): string {
  if (!iso) return '未知'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  return new Date(ms).toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function badgeStyle(tone: string): CSSProperties {
  if (tone === 'good') return { color: 'var(--qc-ok)', background: 'var(--qc-ok-bg)', borderColor: 'rgba(52,211,153,0.3)' }
  if (tone === 'warn') return { color: 'var(--qc-warn)', background: 'var(--qc-warn-bg)', borderColor: 'rgba(245,158,11,0.3)' }
  if (tone === 'bad') return { color: 'var(--qc-bad)', background: 'var(--qc-bad-bg)', borderColor: 'rgba(248,113,113,0.3)' }
  return { color: 'var(--qc-muted)', background: 'var(--qc-s2)', borderColor: 'var(--qc-bd)' }
}

const pillBase: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  padding: '1px 7px',
  borderRadius: 999,
  fontSize: 10.5,
  fontWeight: 600,
  border: '1px solid transparent',
  whiteSpace: 'nowrap',
}

function barFillColor(percent: number | null): string {
  if (percent === null) return 'var(--qc-accent)'
  if (percent <= 15) return 'var(--qc-bad)'
  if (percent <= 35) return 'var(--qc-warn)'
  return 'var(--qc-ok)'
}

function computeBarPercent(metricBar: NonNullable<import('../shared/quota-contract/index.ts').MetricVM['bar']>): number | null {
  if (metricBar.percent !== null && Number.isFinite(metricBar.percent)) return metricBar.percent
  if (metricBar.remaining !== null && metricBar.limit !== null && metricBar.limit > 0 && Number.isFinite(metricBar.remaining)) {
    return (metricBar.remaining / metricBar.limit) * 100
  }
  return null
}

export function BridgeQuotaPanel({ bridge, bridgeUrl, onDownload }: BridgeQuotaPanelProps): ReactElement {
  const { state, vm, dimmed } = bridge
  const [controlUrlInput, setControlUrlInput] = useState<string>(
    state.status?.controlUrl ?? 'http://127.0.0.1:3477',
  )
  const [exportNote, setExportNote] = useState<{ ok: boolean; text: string } | null>(null)

  const effective: BridgeQuotaSnapshot | null = selectEffectiveSnapshot(state)
  const controlUrl = state.status?.controlUrl ?? controlUrlInput
  const paired = state.status?.paired === true || state.status?.magpieMode?.paired === true
  const manageUrl = state.status?.manageUrl ?? state.status?.controlUrl ?? bridgeUrl
  const loopbackWarning = state.status?.warning
  const hasPartial = state.warningCode === 'UPSTREAM_PARTIAL'
    || (vm !== null && vm.groups.some((g) => g.errorCode === 'UPSTREAM_PARTIAL'))

  const handleExport = async () => {
    const res = await bridge.actions.exportDiagnostic()
    if (!res.ok) {
      setExportNote({ ok: false, text: `导出失败（${res.code}）：${res.message}` })
      return
    }
    const text = JSON.stringify(res.payload, null, 2)
    if (onDownload !== undefined) {
      onDownload(res.filename, text)
      setExportNote({ ok: true, text: `已生成脱敏诊断文件：${res.filename}` })
      return
    }
    try {
      const blob = new Blob([text], { type: 'application/json;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = res.filename
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      setTimeout(() => { URL.revokeObjectURL(url) }, 1000)
      setExportNote({ ok: true, text: `已导出脱敏诊断 JSON：${res.filename}` })
    } catch (error) {
      setExportNote({ ok: false, text: `浏览器下载失败：${error instanceof Error ? error.message : String(error)}` })
    }
  }

  const runAction = (actionId: string): void => {
    if (actionId === 'refresh') {
      void bridge.actions.refresh(true)
      return
    }
    if (actionId === 'checkin' || actionId.startsWith('checkin')) {
      void bridge.actions.checkin()
      return
    }
    void bridge.actions.refresh(false)
  }

  const showPairingCard = state.bridgeActive && (!paired || state.pairing.pending)

  return (
    <div data-testid="bridge-quota-panel" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* 1. Loopback-only safety notice */}
      <div
        className="qc-hero"
        data-testid="bridge-loopback-warning"
        style={{ borderColor: 'rgba(129, 140, 248, 0.32)', background: 'var(--qc-accent-bg)', padding: '9px 12px', fontSize: 11.5 }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <strong style={{ color: 'var(--qc-accent)' }}>仅限本地回环</strong>
          <span style={{ color: 'var(--qc-muted)', fontSize: 10.5 }}>Bridge v{effective?.bridgeVersion ?? '0.3'} · schemaVersion 1</span>
          {state.fixture !== null && (
            <span className="qc-unit-tag" data-testid="bridge-fixture-active-tag" style={{ color: 'var(--qc-warn)' }}>
              回放中
            </span>
          )}
        </div>
        <div style={{ color: 'var(--qc-muted)' }}>
          {loopbackWarning ?? '仅连接本机 127.0.0.1 / ::1 上的 XDPool Bridge；查看额度、配对与模型 lane 切换互不影响。非回环地址会被直接拒绝。'}
        </div>
      </div>

      {/* 2. Primary action bar: refresh, reset handshake, redacted diagnostic export */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
        <button
          type="button"
          className="qc-btn qc-btn-primary"
          data-testid="bridge-refresh-btn"
          disabled={state.refreshing || state.fixture !== null}
          title="手动触发服务端受冷却保护的刷新（默认不轮询上游；冷却期内返回缓存并标记 cooledDown）"
          onClick={() => { void bridge.actions.refresh(true) }}
        >
          {state.refreshing ? '刷新中…' : state.cooledDown ? '刷新（冷却保护中）' : '手动刷新额度'}
        </button>
        <button
          type="button"
          className="qc-btn"
          data-testid="bridge-sync-btn"
          disabled={state.refreshing || state.fixture !== null}
          title="只读同步 Bridge 当前快照（带 ETag / If-None-Match，命中时不重传）"
          onClick={() => { void bridge.actions.refresh(false) }}
        >
          同步快照
        </button>
        <button
          type="button"
          className="qc-btn"
          data-testid="bridge-export-diag-btn"
          onClick={() => { void handleExport() }}
        >
          导出脱敏诊断 JSON
        </button>
        <button
          type="button"
          className="qc-btn"
          data-testid="bridge-reset-handshake-btn"
          disabled={state.resetting}
          title="调用 Bridge /pair/reset（scope=self）仅撤销当前 DSH 客户端握手；本地保留旧数值并标记为非实时"
          onClick={() => { void bridge.actions.resetHandshake() }}
        >
          {state.resetting ? '重置中…' : '重置握手'}
        </button>
      </div>

      {/* 3. Offline fixture replay toolbar */}
      <div className="qc-hero" style={{ padding: '9px 12px', gap: 8 }} data-testid="bridge-fixture-toolbar">
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          <span style={{ fontSize: 11.5, color: 'var(--qc-muted)' }}>离线 Fixture 回放</span>
          <select
            aria-label="选择回放夹具"
            data-testid="bridge-fixture-select"
            className="qc-btn"
            style={{ background: 'var(--qc-s2)', color: 'var(--qc-ink)' }}
            value={state.fixture?.key ?? ''}
            onChange={(event) => {
              const next = event.target.value
              if (next === '') void bridge.actions.clearFixture()
              else bridge.actions.loadGoldenFixture(next)
            }}
          >
            <option value="">关闭回放（Bridge 快照）</option>
            {GOLDEN_FIXTURE_OPTIONS.map((item) => (
              <option key={item.key} value={item.key}>{item.label}</option>
            ))}
          </select>
          <label className="qc-btn" style={{ cursor: 'pointer' }}>
            导入本地 JSON
            <input
              type="file"
              accept="application/json,.json"
              data-testid="bridge-fixture-file"
              style={{ display: 'none' }}
              onChange={(event) => {
                const input = event.currentTarget
                const file = input.files?.[0]
                if (file === undefined) return
                void file.text().then((text) => {
                  bridge.actions.loadFixtureText(text, file.name)
                })
                input.value = ''
              }}
            />
          </label>
          {state.fixture !== null && (
            <button
              type="button"
              className="qc-btn"
              data-testid="bridge-fixture-exit-btn"
              onClick={() => { void bridge.actions.clearFixture() }}
            >
              退出回放
            </button>
          )}
        </div>
        {state.fixture !== null && (
          <div style={{ fontSize: 11, color: 'var(--qc-warn)' }}>
            当前正由本地夹具驱动（{state.fixture.label}），不会请求上游额度；退出回放后恢复 Bridge 快照。
          </div>
        )}
      </div>

      {/* 4. Explicit alerts: fixture SCHEMA_MISMATCH, transport/auth errors, stale banner, partial */}
      {state.fixtureError !== null && (
        <div
          className="qc-hero"
          role="alert"
          data-testid="bridge-fixture-error"
          data-code={state.fixtureError.code}
          style={{ borderColor: 'var(--qc-bad)', background: 'var(--qc-bad-bg)' }}
        >
          <strong style={{ color: 'var(--qc-bad)' }}>{state.fixtureError.code}：离线回放数据格式不兼容</strong>
          <span style={{ fontSize: 11.5, color: 'var(--qc-muted)' }}>
            {state.fixtureError.message}（要求 schemaVersion = 1，非法版本已拒绝加载，页面不会白屏）
          </span>
          <ul style={{ margin: '2px 0 0', paddingLeft: 18, fontSize: 11, color: 'var(--qc-bad)' }}>
            {state.fixtureError.issues.slice(0, 6).map((issue, idx) => (
              <li key={`${issue.path}-${idx}`} data-testid="bridge-fixture-issue">
                {issue.path}：{issue.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {state.errorCode !== null && state.fixture === null && (
        <div
          className="qc-hero"
          role="alert"
          data-testid="bridge-error-banner"
          data-code={state.errorCode}
          style={{
            borderColor: state.errorCode === 'RATE_LIMITED' ? 'var(--qc-warn)' : 'var(--qc-bad)',
            background: state.errorCode === 'RATE_LIMITED' ? 'var(--qc-warn-bg)' : 'var(--qc-bad-bg)',
          }}
        >
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <span className="qc-exp-tag" style={badgeStyle(state.errorCode === 'RATE_LIMITED' ? 'warn' : 'bad')}>
              {state.errorCode}
            </span>
            <strong style={{ fontSize: 12 }}>{state.errorMessage ?? 'Bridge 请求未成功'}</strong>
          </div>
          {state.snapshot !== null && (
            <div style={{ fontSize: 11.5, color: 'var(--qc-muted)' }}>
              已保留上一份额度数值（绝不清零为 0）；上次成功更新于 {state.snapshot.source.lastGoodAt ?? '未知'}。
            </div>
          )}
        </div>
      )}

      {vm?.banner != null && (
        <div
          className="qc-hero"
          role="status"
          data-testid="bridge-stale-banner"
          data-kind={vm.banner.kind}
          data-tone={vm.banner.tone}
          style={{
            borderColor: vm.banner.tone === 'bad' ? 'var(--qc-bad)' : 'var(--qc-warn)',
            background: vm.banner.tone === 'bad' ? 'var(--qc-bad-bg)' : 'var(--qc-warn-bg)',
          }}
        >
          <strong style={{ color: vm.banner.tone === 'bad' ? 'var(--qc-bad)' : 'var(--qc-warn)' }}>
            {vm.banner.text}
          </strong>
          <span style={{ fontSize: 11.5, color: 'var(--qc-muted)' }}>
            上次成功更新时间（lastGoodAt）：{vm.banner.lastGoodAt ?? vm.lastGoodAt ?? '未知'}
          </span>
        </div>
      )}

      {hasPartial && (
        <div
          className="qc-hero"
          role="status"
          data-testid="bridge-partial-banner"
          data-code="UPSTREAM_PARTIAL"
          style={{ borderColor: 'var(--qc-warn)', background: 'var(--qc-warn-bg)', fontSize: 11.5, color: 'var(--qc-warn)' }}
        >
          UPSTREAM_PARTIAL：部分上游读数未取回（accounts / usage / 部分窗口可能缺失），缺失指标显示“未知”，其余读数照常展示。
        </div>
      )}

      {state.notice !== null && (
        <div style={{ fontSize: 11, color: 'var(--qc-accent)' }} data-testid="bridge-notice">{state.notice}</div>
      )}
      {exportNote !== null && (
        <div style={{ fontSize: 11, color: exportNote.ok ? 'var(--qc-ok)' : 'var(--qc-bad)' }} data-testid="bridge-export-note">
          {exportNote.text}
        </div>
      )}

      {/* 5. Pairing card (works in Local model lane too) */}
      {showPairingCard && (
        <div className="qc-hero" data-testid="bridge-pairing-card" style={{ gap: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <strong>连接本机 XDPool Bridge</strong>
            <span className="qc-unit-tag" data-testid="bridge-handshake-state">
              {state.pairing.pending ? '等待批准' : paired ? '已配对' : '未配对'}
            </span>
          </div>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11.5, color: 'var(--qc-muted)' }}>
            Bridge 控制地址（仅允许 http://127.0.0.1、localhost 或 [::1]）
            <input
              type="text"
              className="qc-btn"
              data-testid="bridge-control-url-input"
              value={controlUrlInput}
              placeholder="http://127.0.0.1:3477"
              onChange={(event) => { setControlUrlInput(event.target.value) }}
              style={{ width: '100%', justifyContent: 'flex-start', background: 'var(--qc-s3)' }}
            />
          </label>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
            <button
              type="button"
              className="qc-btn qc-btn-primary"
              data-testid="bridge-pair-start-btn"
              disabled={state.pairingBusy}
              onClick={() => { void bridge.actions.startPairing(controlUrlInput || undefined) }}
            >
              {state.pairingBusy ? '发起中…' : '发起配对'}
            </button>
            <button
              type="button"
              className="qc-btn"
              data-testid="bridge-pair-check-btn"
              disabled={!state.pairing.pending || state.pairing.checking}
              onClick={() => { void bridge.actions.pollPairing() }}
            >
              {state.pairing.checking ? '检查中…' : '检查配对状态'}
            </button>
            {manageUrl !== undefined && manageUrl !== '' && (
              <a href={manageUrl} target="_blank" rel="noopener noreferrer" style={{ fontSize: 11.5, color: 'var(--qc-accent)' }}>
                打开本机 Bridge 管理页 ↗
              </a>
            )}
          </div>
          {state.pairing.code !== undefined && (
            <div style={{ fontSize: 12, background: 'var(--qc-s3)', borderRadius: 8, padding: '8px 10px' }} data-testid="bridge-pair-code-box">
              <div>配对验证码：<strong data-testid="bridge-pair-code" style={{ fontSize: 16, color: 'var(--qc-accent)', letterSpacing: 2 }}>{state.pairing.code}</strong></div>
              <div style={{ fontSize: 11, color: 'var(--qc-muted)', marginTop: 4 }}>
                请求编号 requestId：<code>{state.pairing.requestId ?? '—'}</code>
                {state.pairing.expiresAt !== undefined ? ` · 过期时间：${fmtIsoLocal(state.pairing.expiresAt)}` : ''}
              </div>
            </div>
          )}
          {state.pairing.message !== undefined && (
            <div style={{ fontSize: 11, color: 'var(--qc-muted)' }} data-testid="bridge-pair-message">{state.pairing.message}</div>
          )}
        </div>
      )}

      {/* 6. Metrics area (dimmed as a whole when stale/offline/401; values NEVER zeroed) */}
      <div
        data-testid="bridge-snapshot-area"
        data-dimmed={String(dimmed)}
        data-stale={String(vm?.stale ?? false)}
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
          opacity: dimmed ? 0.56 : 1,
          filter: dimmed ? 'grayscale(0.45)' : 'none',
          transition: 'opacity 0.16s ease, filter 0.16s ease',
        }}
      >
        {vm === null ? (
          <div className="qc-hero" data-testid="bridge-empty-state">
            <strong>暂无 Bridge 额度快照</strong>
            <span style={{ fontSize: 11.5, color: 'var(--qc-muted)' }}>
              {paired ? '点击上方“同步快照”或“手动刷新额度”读取本机 Bridge 快照。' : '完成上方配对后即可查看；也可使用“离线 Fixture 回放”预览全部状态。'}
            </span>
          </div>
        ) : (
          vm.groups.map((group) => (
            <section
              key={group.id}
              className="qc-hero"
              data-testid="bridge-group"
              data-group-id={group.id}
              data-status={group.status}
            >
              <div className="qc-hero-top" style={{ flexWrap: 'wrap', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: 13.5 }}>{group.title}</strong>
                  <span className="qc-unit-tag" data-testid="bridge-group-status">{statusText(group.status)}</span>
                  {group.errorCode !== null && group.errorCode !== 'UPSTREAM_PARTIAL' && (
                    <span className="qc-exp-tag" style={badgeStyle(group.errorCode === 'AUTH_INVALID' ? 'bad' : 'warn')}>
                      {group.errorCode}
                    </span>
                  )}
                </div>
                {vm.lastGoodAt !== null && (
                  <span style={{ fontSize: 11, color: 'var(--qc-dim)' }}>成功于 {fmtIsoLocal(vm.lastGoodAt)}</span>
                )}
              </div>

              {group.errorCode === 'UPSTREAM_PARTIAL' && (
                <div
                  role="alert"
                  data-testid="bridge-group-partial"
                  style={{
                    fontSize: 11.5,
                    color: 'var(--qc-warn)',
                    background: 'var(--qc-warn-bg)',
                    border: '1px solid rgba(245, 158, 11, 0.28)',
                    borderRadius: 8,
                    padding: '6px 9px',
                  }}
                >
                  UPSTREAM_PARTIAL · {group.detail ?? '部分上游数据读取失败，缺失指标已标为未知'}
                </div>
              )}
              {group.detail !== null && group.errorCode !== 'UPSTREAM_PARTIAL' && (
                <div style={{ fontSize: 11.5, color: 'var(--qc-muted)' }}>{group.detail}</div>
              )}

              {group.metrics.length === 0 ? (
                <div style={{ fontSize: 11.5, color: 'var(--qc-dim)' }}>该分组暂无可展示指标</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 2 }}>
                  {group.metrics.map((metric) => {
                    const bar = metric.bar
                    const hasLimit = bar !== null && bar.limit !== null && Number.isFinite(bar.limit) && bar.limit > 0
                    const pct = hasLimit && bar !== null ? computeBarPercent(bar) : null
                    const pctClamped = pct === null ? null : Math.min(100, Math.max(0, pct))
                    return (
                      <div
                        key={metric.id}
                        data-testid="bridge-metric"
                        data-metric-id={metric.id}
                        data-unit={metric.unit}
                        style={{
                          background: 'var(--qc-s2)',
                          border: '1px solid var(--qc-bd-sub)',
                          borderRadius: 9,
                          padding: '8px 10px',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 5,
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
                            <span style={{ fontSize: 12, fontWeight: 600 }}>{metric.label}</span>
                            <span className="qc-unit-tag" data-unit={metric.unit}>{metric.unitLabel ?? unitText(metric.unit)}</span>
                            {metric.estimated === true && (
                              <span className="qc-unit-tag" data-estimated="true" style={{ color: 'var(--qc-warn)' }}>估算</span>
                            )}
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                            {metric.badge != null && (
                              <span className="qc-exp-tag" data-testid="bridge-metric-badge" data-tone={metric.badge.tone} style={badgeStyle(metric.badge.tone)}>
                                {metric.badge.label}
                              </span>
                            )}
                            {expiryKindText(metric.expiryKind) !== null && (
                              <span className="qc-unit-tag" data-testid="bridge-metric-expiry" data-expiry-kind={metric.expiryKind}>
                                {expiryKindText(metric.expiryKind)}
                              </span>
                            )}
                          </div>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' }}>
                          <strong
                            data-testid="bridge-metric-value"
                            style={{
                              fontSize: 20,
                              color: metric.value === null ? 'var(--qc-dim)' : 'var(--qc-ink)',
                            }}
                          >
                            {metric.valueText}
                          </strong>
                          {metric.bar !== null && metric.bar.limit !== null && (
                            <span style={{ fontSize: 11.5, color: 'var(--qc-muted)' }}>
                              / 上限 {metric.bar.limit}（剩余 {metric.bar.remaining === null ? '未知' : metric.bar.remaining}）
                            </span>
                          )}
                          {metric.expiresAt !== null && metric.expiresAt !== undefined && (
                            <span style={{ fontSize: 11, color: 'var(--qc-muted)' }}>到期 {fmtIsoLocal(metric.expiresAt)}</span>
                          )}
                        </div>

                        {hasLimit && pctClamped !== null ? (
                          <div data-testid="bridge-metric-bar" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <div
                              role="progressbar"
                              aria-label={`${metric.label} 剩余比例`}
                              aria-valuemin={0}
                              aria-valuemax={100}
                              aria-valuenow={Math.round(pctClamped)}
                              style={{ flex: 1, height: 6, borderRadius: 999, background: 'var(--qc-s3)', overflow: 'hidden' }}
                            >
                              <div
                                style={{
                                  width: `${pctClamped}%`,
                                  height: '100%',
                                  borderRadius: 999,
                                  background: barFillColor(pctClamped),
                                }}
                              />
                            </div>
                            <span data-testid="bridge-metric-bar-percent" style={{ fontSize: 11, color: 'var(--qc-muted)' }}>
                              {bar?.percentText ?? '未知'}
                            </span>
                          </div>
                        ) : (
                          <span data-testid="bridge-metric-no-bar" style={{ fontSize: 10.5, color: 'var(--qc-dim)' }}>
                            {hasLimit ? '比例未知（不绘制进度条）' : '缺少上限 limit，不将剩余值当作百分比绘制进度条'}
                          </span>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}

              {group.accounts.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }} data-testid="bridge-group-accounts">
                  {group.accounts.map((account) => (
                    <div
                      key={account.id}
                      data-testid="bridge-account"
                      data-checkin-state={account.checkinState}
                      style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 11.5, alignItems: 'center' }}
                    >
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{account.label}</span>
                      <span
                        className="qc-unit-tag"
                        data-checkin-state={account.checkinState}
                        style={{
                          color: account.checkinState === 'signed'
                            ? 'var(--qc-ok)'
                            : account.checkinState === 'unsigned' ? 'var(--qc-warn)' : 'var(--qc-dim)',
                        }}
                      >
                        {checkinStateText(account.checkinState)}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {group.actions.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 4 }}>
                  {group.actions.map((action) => {
                    const isCheckinAction = action.id === 'checkin' || action.id.startsWith('checkin')
                    const busyDisabled = (action.id === 'refresh' && (state.refreshing || state.fixture !== null))
                      || (isCheckinAction && state.checkingIn)
                    return (
                      <div
                        key={action.id}
                        data-testid="bridge-action"
                        data-action-id={action.id}
                        style={{ display: 'flex', flexDirection: 'column', gap: 3, maxWidth: '100%' }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            className={action.id === 'refresh' ? 'qc-btn qc-btn-primary' : 'qc-btn'}
                            disabled={action.disabled || busyDisabled}
                            title={action.disabledReason ?? (action.cooldownUntil !== null ? `冷却截止 ${action.cooldownUntil}` : undefined)}
                            onClick={() => { runAction(action.id) }}
                          >
                            {action.label}
                          </button>
                          {action.checkinState !== null && (
                            <span
                              className="qc-unit-tag"
                              data-testid="bridge-action-checkin-state"
                              data-state={action.checkinState}
                              style={{
                                color: action.checkinState === 'signed'
                                  ? 'var(--qc-ok)'
                                  : action.checkinState === 'unsigned' ? 'var(--qc-warn)' : 'var(--qc-muted)',
                              }}
                            >
                              {checkinStateText(action.checkinState)}
                            </span>
                          )}
                        </div>
                        {action.disabledReason !== null && (
                          <span data-testid="bridge-action-disabled-reason" style={{ fontSize: 10.5, color: 'var(--qc-muted)' }}>
                            {action.disabledReason}
                          </span>
                        )}
                        {action.cooldownUntil !== null && (
                          <span data-testid="bridge-action-cooldown" style={{ fontSize: 10.5, color: 'var(--qc-warn)' }}>
                            冷却截止：{action.cooldownUntil}
                          </span>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </section>
          ))
        )}
      </div>

      {/* 7. Global check-in explanation + result (outside dimmed area so users can always act) */}
      <div className="qc-hero" style={{ padding: '9px 12px', gap: 5 }} data-testid="bridge-checkin-footer">
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <button
            type="button"
            className="qc-btn"
            data-testid="bridge-global-checkin-btn"
            disabled={state.checkingIn || state.fixture !== null}
            onClick={() => { void bridge.actions.checkin() }}
          >
            {state.checkingIn ? '签到执行中…' : '手动签到（全局）'}
          </button>
          <span style={{ fontSize: 11, color: 'var(--qc-muted)' }}>
            scope: global · 服务端 single-flight + 冷却，签到后不会立即全量拉取实时额度
          </span>
        </div>
        {state.checkinCooldownUntil !== null && state.checkinCooldownUntil !== undefined && (
          <div style={{ fontSize: 11, color: 'var(--qc-warn)' }} data-testid="bridge-checkin-cooldown">
            下次可签到时间（cooldownUntil）：{state.checkinCooldownUntil}
          </div>
        )}
        {state.checkinNotice !== null && (
          <div style={{ fontSize: 11, color: 'var(--qc-muted)' }}>{state.checkinNotice}</div>
        )}
        {state.lastCheckinResult !== null && (
          <div
            data-testid="bridge-checkin-result"
            data-ok={String(state.lastCheckinResult.ok)}
            style={{ fontSize: 11, color: state.lastCheckinResult.ok ? 'var(--qc-ok)' : 'var(--qc-bad)' }}
          >
            {state.lastCheckinResult.text}
          </div>
        )}
      </div>
    </div>
  )
}
