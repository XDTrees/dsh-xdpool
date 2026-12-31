/**
 * Local Magpie Fusion management page.
 *
 * Strictly reuses design-system classes (`.main`, `.mhead`, `.mbody`, `.kpis`,
 * `.kpi`, `.banner`, `.sec`, `.sec-head`, `.cards`, `.card-ch`, `.accts`,
 * `.acct`, `.btn`, `.tiny`, `.pill`) with zero custom layout prefixes or inline
 * stylesheet blocks, and talks exclusively to `/dsh-xdpool/magpie-fusion/*`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  POOL_MAGPIE_FUSION_ACTION_PATH,
  POOL_MAGPIE_FUSION_CONFIG_PATH,
  POOL_MAGPIE_FUSION_STATUS_PATH,
} from '../status-paths.ts'
import type { XdPoolSettingsKey } from './locales.ts'

export interface MagpieFusionPageProps {
  t?: ((key: XdPoolSettingsKey, params?: Record<string, unknown>) => string) | undefined
  /** Bridge 额度与连接入口卡片：由 PoolCard 在本页（主导航下方、magpieEntry 开启时）注入。 */
  bridgePanel?: ReactNode | undefined
}

interface FusionConfig {
  enabled: boolean
  gatewayUrl: string
  autoStartGateway: boolean
  hiddenAccounts: string[]
}

interface FusionLoginMethod {
  index: number
  type: 'oauth' | 'api'
  label: string
}

interface FusionPluginEntry {
  id: string
  name: string
  nameZh?: string
  enabled: boolean
  version?: string
  modelsCount: number
  methods: FusionLoginMethod[]
}

interface FusionSubscriptionAgent {
  id: string
  name: string
  nameZh: string
}

interface FusionUnifiedAccount {
  id: string
  source: 'xdpool' | 'magpie'
  channel: string
  label: string
  status: 'active' | 'disabled' | 'expired' | 'hidden'
  dedupKey: string
  duplicatedInBoth: boolean
}

interface FusionActiveLogin {
  id: string
  kind: 'subscription' | 'plugin'
  provider: string
  label: string
  status: 'waiting' | 'done' | 'failed' | 'cancelled'
  startedAt: number
  authUrl?: string
  callbackPort?: number
  message?: string
}

export interface FusionStatusDoc {
  ok: boolean
  installed: boolean
  exePath?: string
  config: FusionConfig
  gateway: {
    url: string
    online: boolean
    latencyMs?: number
    modelsCount: number
    error?: string
  }
  subscriptionAgents: readonly FusionSubscriptionAgent[]
  pluginCatalog: readonly FusionPluginEntry[]
  unifiedAccounts: readonly FusionUnifiedAccount[]
  activeLogin?: FusionActiveLogin
  stats: {
    magpieAccounts: number
    xdpoolAccounts: number
    dedupedTotal: number
    overlapCount: number
  }
}

export function MagpieFusionPage({ t: _t, bridgePanel }: MagpieFusionPageProps) {
  const [doc, setDoc] = useState<FusionStatusDoc | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [gatewayDraft, setGatewayDraft] = useState('')
  const [callbackInput, setCallbackInput] = useState('')
  const [query, setQuery] = useState('')
  const mounted = useRef(true)

  const load = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch(POOL_MAGPIE_FUSION_STATUS_PATH, {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      const body = await res.json().catch(() => undefined) as FusionStatusDoc | undefined
      if (!mounted.current) return
      if (body?.ok === true) {
        setDoc(body)
        setGatewayDraft(prev => (prev === '' ? body.config.gatewayUrl : prev))
        setError(undefined)
      } else {
        setError('读取 Magpie 融合状态失败')
      }
    } catch (cause: unknown) {
      if (!mounted.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    void load()
    return () => { mounted.current = false }
  }, [load])

  useEffect(() => {
    if (doc?.activeLogin?.status !== 'waiting') return
    const timer = window.setInterval(() => { void load() }, 2500)
    return () => { window.clearInterval(timer) }
  }, [doc?.activeLogin?.status, load])

  const runAction = useCallback(async (action: string, payload: Record<string, unknown> = {}): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try {
      const res = await fetch(POOL_MAGPIE_FUSION_ACTION_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ action, ...payload }),
      })
      const body = await res.json().catch(() => undefined) as { ok?: boolean; message?: string; error?: string; status?: FusionStatusDoc } | undefined
      if (!mounted.current) return
      if (body?.status?.ok === true) setDoc(body.status)
      if (body?.ok === true) {
        setNotice(body.message ?? '操作已完成')
        if (action === 'submit-login-callback') setCallbackInput('')
      } else {
        setError(body?.error ?? body?.message ?? '操作未完成')
      }
    } catch (cause: unknown) {
      if (!mounted.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }, [])

  const saveGateway = useCallback(async (): Promise<void> => {
    const trimmed = gatewayDraft.trim()
    if (!/^https?:\/\//iu.test(trimmed)) {
      setError('网关地址需要以 http:// 或 https:// 开头')
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const res = await fetch(POOL_MAGPIE_FUSION_CONFIG_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ gatewayUrl: trimmed }),
      })
      if (!mounted.current) return
      if (res.ok) {
        setNotice('已保存 Magpie 网关地址')
        await load()
      } else {
        setError('保存配置失败')
      }
    } catch (cause: unknown) {
      if (!mounted.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }, [gatewayDraft, load])

  const filteredAccounts = useMemo(() => {
    const rows = doc?.unifiedAccounts ?? []
    const needle = query.trim().toLowerCase()
    if (needle === '') return rows
    return rows.filter(row =>
      row.label.toLowerCase().includes(needle)
      || row.channel.toLowerCase().includes(needle)
      || row.source.toLowerCase().includes(needle),
    )
  }, [doc?.unifiedAccounts, query])

  const activeLogin = doc?.activeLogin?.status === 'waiting' ? doc.activeLogin : undefined

  return (
    <main className="main">
      <header className="mhead">
        <div className="mhead-title">
          <span className="mhead-name">Magpie 融合</span>
          <span className="mhead-org">本地 Magpie CLI 与网关融合桥接</span>
          <span className="pill" data-tone={doc?.gateway.online ? 'ok' : 'warn'}>
            {doc === undefined ? '检测中' : doc.gateway.online ? '网关在线' : '网关离线'}
          </span>
        </div>
        <div className="mhead-actions">
          <button type="button" className="btn" disabled={busy} onClick={() => { void runAction('refresh') }}>
            刷新状态
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || doc?.installed !== true}
            onClick={() => { void runAction('start-gateway') }}
          >
            启动网关
          </button>
        </div>
      </header>

      <div className="mbody">
        {bridgePanel ?? null}
        {notice !== undefined && (
          <p className="hint" role="status">
            <b>提示</b>
            <span>{notice}</span>
          </p>
        )}
        {error !== undefined && (
          <p className="hint" role="alert">
            <b>异常</b>
            <span>{error}</span>
          </p>
        )}

        {doc !== undefined && !doc.installed && (
          <div className="banner">
            <span className="banner-icon" aria-hidden="true">MP</span>
            <span className="banner-body">
              <span className="banner-t">未检测到本机 Magpie CLI</span>
              <span className="banner-d">
                安装 Magpie CLI 后（或通过环境变量 MAGPIE_CLI_PATH 指定路径），即可直接在本页与「登录通道」启动 Magpie 订阅和插件渠道登录并自动去重。
              </span>
            </span>
          </div>
        )}

        {activeLogin !== undefined && (
          <div className="banner">
            <span className="banner-icon" aria-hidden="true">
              <span className="spinner" />
            </span>
            <span className="banner-body">
              <span className="banner-t">
                {`正在等待 ${activeLogin.label} 授权${activeLogin.callbackPort ? `（回调端口 ${String(activeLogin.callbackPort)}）` : ''}`}
              </span>
              <span className="banner-d">
                在浏览器完成授权后会自动接入；如果本地 127.0.0.1 回调被拦截，可把浏览器地址栏完整回调链接粘贴到下方提交。
              </span>
              <span className="row" style={{ marginTop: 8 }}>
                {activeLogin.authUrl !== undefined && (
                  <a className="tiny tiny-primary" href={activeLogin.authUrl} target="_blank" rel="noopener noreferrer">
                    打开授权页
                  </a>
                )}
                <button type="button" className="tiny" disabled={busy} onClick={() => { void runAction('cancel-login') }}>
                  取消登录
                </button>
              </span>
              <span className="row" style={{ marginTop: 8 }}>
                <input
                  type="text"
                  className="search"
                  style={{ flex: '1 1 280px' }}
                  placeholder="粘贴完整 127.0.0.1 回调链接"
                  value={callbackInput}
                  onChange={e => { setCallbackInput(e.target.value) }}
                />
                <button
                  type="button"
                  className="tiny tiny-primary"
                  disabled={busy || callbackInput.trim() === ''}
                  onClick={() => { void runAction('submit-login-callback', { callbackUrl: callbackInput }) }}
                >
                  提交回调
                </button>
              </span>
            </span>
          </div>
        )}

        <div className="kpis">
          <div className="kpi">
            <span className="kpi-k">去重总账号</span>
            <span className="kpi-v num">{String(doc?.stats.dedupedTotal ?? 0)}</span>
            <span className="kpi-sub">
              {`XD Pool ${String(doc?.stats.xdpoolAccounts ?? 0)} | Magpie ${String(doc?.stats.magpieAccounts ?? 0)}`}
            </span>
          </div>
          <div className="kpi">
            <span className="kpi-k">网关模型</span>
            <span className="kpi-v num">{String(doc?.gateway.modelsCount ?? 0)}</span>
            <span className="kpi-sub">
              {doc?.gateway.latencyMs !== undefined ? `延迟 ${String(doc.gateway.latencyMs)} ms` : '未连接'}
            </span>
          </div>
          <div className="kpi">
            <span className="kpi-k">已安装插件</span>
            <span className="kpi-v num">{String(doc?.pluginCatalog.length ?? 0)}</span>
            <span className="kpi-sub">
              {doc?.exePath ? 'CLI 已就绪' : '等待安装 CLI'}
            </span>
          </div>
        </div>

        <section className="sec">
          <div className="sec-head">
            <span className="sec-title">本地网关连接</span>
          </div>
          <div className="policy">
            <span className="policy-k">Magpie Gateway 地址</span>
            <div className="policy-v">
              <input
                type="text"
                className="input"
                style={{ flex: '1 1 240px', maxWidth: 380 }}
                value={gatewayDraft}
                placeholder="http://127.0.0.1:8787"
                onChange={e => { setGatewayDraft(e.target.value) }}
              />
              <button type="button" className="tiny tiny-primary" disabled={busy} onClick={() => { void saveGateway() }}>
                保存并探测
              </button>
            </div>
            <span className="policy-hint">
              与官方 Magpie 增强模式（/dsh-xdpool/magpie/*）隔离运行，仅在本地模式下桥接融合账号。
            </span>
          </div>
        </section>

        <section className="sec">
          <div className="sec-head">
            <span className="sec-title">官方订阅与插件快速登录</span>
            <span className="sec-n num">
              {String((doc?.subscriptionAgents.length ?? 0) + (doc?.pluginCatalog.length ?? 0))}
            </span>
          </div>
          <div className="cards">
            {(doc?.subscriptionAgents ?? []).map(agent => (
              <article key={`sub-${agent.id}`} className="card-ch">
                <div className="ch-head">
                  <span className="ch-titles">
                    <span className="ch-title">{agent.nameZh}</span>
                    <span className="ch-org">Magpie 官方订阅</span>
                  </span>
                  <span className="ch-state">订阅</span>
                </div>
                <div className="ch-foot">
                  <button
                    type="button"
                    className="tiny tiny-primary"
                    disabled={busy || doc?.installed !== true}
                    onClick={() => { void runAction('login-subscription', { provider: agent.id, label: agent.nameZh }) }}
                  >
                    登录
                  </button>
                </div>
              </article>
            ))}
            {(doc?.pluginCatalog ?? []).map(plugin => (
              <article key={`plg-${plugin.id}`} className="card-ch">
                <div className="ch-head">
                  <span className="ch-titles">
                    <span className="ch-title">{plugin.nameZh ?? plugin.name}</span>
                    <span className="ch-org">{plugin.version ? `Magpie 插件 v${plugin.version}` : 'Magpie 插件'}</span>
                  </span>
                  <span className="ch-state" data-bound={plugin.enabled ? 'true' : undefined}>
                    {plugin.enabled ? '已启用' : '已停用'}
                  </span>
                </div>
                <div className="ch-foot">
                  <button
                    type="button"
                    className="tiny tiny-primary"
                    disabled={busy || doc?.installed !== true}
                    onClick={() => { void runAction('login-plugin', { provider: plugin.id, label: plugin.nameZh ?? plugin.name }) }}
                  >
                    登录
                  </button>
                </div>
              </article>
            ))}
          </div>
        </section>

        <section className="sec">
          <div className="sec-head">
            <span className="sec-title">统一账号视图</span>
            <span className="sec-n num">{String(filteredAccounts.length)}</span>
            <div className="sec-actions">
              <input
                type="search"
                className="search"
                placeholder="筛选渠道或账号"
                value={query}
                onChange={e => { setQuery(e.target.value) }}
              />
            </div>
          </div>
          <div className="accts">
            {filteredAccounts.map(acc => (
              <article key={`${acc.source}-${acc.id}`} className="acct" data-off={acc.status !== 'active' ? 'true' : undefined}>
                <div className="acct-head">
                  <span className="acct-dot" aria-hidden="true" />
                  <span className="acct-name" title={acc.label}>{acc.label}</span>
                  <span className="login-kind">{acc.source === 'magpie' ? 'Magpie' : 'XD Pool'}</span>
                  {acc.duplicatedInBoth && <span className="pill" data-tone="ok">双端去重</span>}
                </div>
                <div className="acct-row">
                  <span className="acct-k">渠道</span>
                  <span className="acct-v">{acc.channel}</span>
                </div>
                <div className="acct-more">
                  {acc.status === 'hidden' ? (
                    <button
                      type="button"
                      className="tiny"
                      disabled={busy}
                      onClick={() => { void runAction('restore-account', { accountId: acc.id }) }}
                    >
                      恢复显示
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="tiny"
                      disabled={busy}
                      onClick={() => { void runAction('hide-account', { accountId: acc.id }) }}
                    >
                      隐藏
                    </button>
                  )}
                </div>
              </article>
            ))}
          </div>
        </section>
      </div>
    </main>
  )
}
