/**
 * 模型区：对齐 Magpie 的「直出」交互。
 *
 * ## 为什么要从账号池页里拆出来
 *
 * 这一块原来嵌在 `ChannelPoolSection` 的渲染尾巴上，还带一个「编辑模型 / 完成」
 * 的二态：只读时是一行胶囊，编辑时才展开全量。那个二态把最常做的两件事
 * （关掉一个模型、看一眼它的窗口）藏在一次额外点击后面，而且「只读态」本身
 * 只列已勾选的模型 —— 一个全关的渠道就只剩一行「暂未启用模型」。
 *
 * 现在没有二态：模型始终是胶囊列表，点一下就开/关；右键（或胶囊上的 `⋯`）
 * 打开同一个菜单；菜单里的「模型设置...」打开逐模型弹窗。抽成组件不是为了
 * 「好看」，而是因为账号池页那个函数已经 6000 行，再往里塞菜单与弹窗状态，
 * 下一次改动就只能靠猜。
 *
 * ## 边界
 *
 * 这里只画界面。所有写入都通过 props 回到 `ChannelPoolSection`：
 * 开关走 `model.setDisabled` / 各 lane 自己的存储，窗口走
 * `model.setContextBudget`，图像三态走 `/dsh-xdpool/model/image`。这个组件
 * 不碰凭据、不发请求（探活那一条除外，它是用户点出来的）。
 *
 * @module dsh-xdpool/client/ModelArea
 */

import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import type { PoolWebChannelModel, PoolWebMarvisServedModel } from '../status-paths.ts'
import { probeChannelModel, type ChannelModel, type ChannelModelProbe } from './channel-rpc.ts'
import { clampMenuPosition, collectPromoBadgeLabels, filterModelAreaModels, promoBadgeHoverTitle, resolveModelFilter, type ModelFilter } from './model-area-view.ts'
import type { PromoBadgeMeta } from '../wb-promo.ts'
import { enrichCatalogModelAt } from '../wb-promo.ts'
import type { Translate } from './ChannelPoolSection.tsx'
import {
  CONTEXT_BUDGET_DEFAULT,
  baseName,
  formatModelCapacity,
  multiplierOf,
  multiplierTone,
} from './model-facts.ts'
import { bareModelId } from '../model-visibility.ts'

/** 用户的图像三态答案。`default` 是「收回我的意见」。 */
type ImageAnswer = 'on' | 'off' | 'default'

/** `MM-DD HH:mm` in local time; empty when the timestamp is missing. */
function servedAtText(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function servedRecentTotal(recent: readonly { model: string; count: number }[]): number {
  return recent.reduce((sum, row) => sum + Math.max(0, row.count), 0)
}

/** Compact `model×N` list (top 6) for tooltips/menu/dialog. */
function servedDistributionText(recent: readonly { model: string; count: number }[]): string {
  const rows = recent.filter(row => row.model !== '' && row.count > 0)
  if (rows.length === 0) return ''
  const shown = rows.slice(0, 6).map(row => `${row.model}×${String(row.count)}`).join(', ')
  return rows.length > 6 ? `${shown} 等 ${String(rows.length)} 种` : shown
}

function shortServedModel(model: string): string {
  return model.length > 24 ? `${model.slice(0, 23)}…` : model
}

function servedTooltipText(slotId: string, served: PoolWebMarvisServedModel): string {
  const lines = [`实际响应: ${served.last}`]
  const at = servedAtText(served.lastAt)
  if (at !== '') lines.push(`最近: ${at}`)
  if (slotId === 'main-auto') {
    const distribution = servedDistributionText(served.recent)
    if (distribution !== '') {
      lines.push(`最近 ${String(servedRecentTotal(served.recent))} 次: ${distribution}`)
    }
  }
  return lines.join('\n')
}

/** One model's display facts, computed the same way every page computes them. */
interface ModelView {
  vision: boolean
  mult: string | undefined
  rateNumber: number | undefined
  free: boolean
  native: number | undefined
  capped: boolean
  budget: number | undefined
  promoBadges: readonly PromoBadgeMeta[]
}

function viewOf(model: ChannelModel, facts: ReadonlyMap<string, PoolWebChannelModel>, nowMs = Date.now()): ModelView {
  const fact = facts.get(model.id)
  const modalities = model.inputModalities ?? fact?.inputModalities
  const enriched = enrichCatalogModelAt(model, nowMs)
  const rateNumber = enriched.effectiveMultiplier ?? model.effectiveMultiplier ?? model.multiplier
  const mult = typeof rateNumber === 'number' && Number.isFinite(rateNumber)
    ? `x${rateNumber.toFixed(2)}`
    : multiplierOf(model.name)
  const freeNow = enriched.promoBadges?.some(b => b.free && b.active) === true
  const native = model.nativeContextWindow ?? model.contextWindow ?? fact?.contextWindow
  return {
    vision: modalities?.includes('image') === true || modalities?.includes('images') === true,
    mult,
    rateNumber: typeof rateNumber === 'number' && Number.isFinite(rateNumber) ? rateNumber : undefined,
    free: model.isFree === true || freeNow || (rateNumber === 0) || (mult !== undefined && multiplierTone(mult) === 'free'),
    native,
    capped: native !== undefined && native > CONTEXT_BUDGET_DEFAULT,
    budget: model.contextBudget ?? native,
    promoBadges: enriched.promoBadges ?? [],
  }
}

/**
 * 这个模型现在到底认不认图。
 *
 * 三态答案优先（手动开 = 开、手动关 = 关），没写过答案时看上游。上游也说不清
 * （APIXD 的 `/portal-api/models` 不带视觉位）时按「认图」处理 —— 胶囊徽标和
 * 右键菜单必须用同一个判断，否则会出现「徽标写图像、菜单却让你开启图片输入」。
 */
function effectiveVision(view: ModelView, answer: ImageAnswer, unknown: boolean): boolean {
  if (answer === 'on') return true
  if (answer === 'off') return false
  return view.vision || unknown
}

/**
 * The answer the user gave for one model, if any.
 *
 * Prefixes and case do not participate: the two pool lanes persist ids exactly
 * as the picker spells them (`xdpool/<model>`), every other channel persists
 * the bare id, and both have to light the same badge. `bareModelId` is the same
 * rule the host applies in `catalog.visible()`, imported rather than copied so
 * the card cannot answer differently from the gate that accepts the request.
 */
function answerFor(modelImages: ModelAreaProps['modelImages'], modelId: string): ImageAnswer {
  const bare = bareModelId(modelId)
  if (modelImages?.on?.some(id => bareModelId(id) === bare) === true) return 'on'
  if (modelImages?.off?.some(id => bareModelId(id) === bare) === true) return 'off'
  return 'default'
}

/** Copy without caring whether the clipboard exists (it can be absent in a webview). */
function copyText(value: string): void {
  void globalThis.navigator?.clipboard?.writeText(value).catch(() => undefined)
}

/** `x0.09` → `0.09×`, the way every other rate label on this page reads. */
function rateText(mult: string | undefined): string | undefined {
  if (mult === undefined || /免费/u.test(mult)) return undefined
  return mult.replace(/x\s*/giu, '×')
}

export interface ModelAreaProps {
  t?: Translate | undefined
  /** 卡片上的渠道 id（`trae` / `buddy` / `workbuddy` …）。 */
  providerId: string
  models: readonly ChannelModel[]
  facts: ReadonlyMap<string, PoolWebChannelModel>
  enabledIds: ReadonlySet<string>
  /** 逐模型的图像答案，来自插件设置。 */
  modelImages: { on: readonly string[], off: readonly string[] } | undefined
  /** 有写入在飞：开关与批量按钮一起禁用，避免两次写入互相覆盖。 */
  busy: boolean
  /** `model.list` 正在重读。 */
  catalogBusy: boolean
  query: string
  onQuery: (value: string) => void
  onToggle: (modelId: string, on: boolean) => void
  onAll: (on: boolean) => void
  onRefresh: () => void
  onBudget: (modelId: string, budget: number | undefined) => void
  onImage: (modelId: string, answer: ImageAnswer) => void
  /** 已选但当前目录里没有的模型数（只在 lane 上出现）。 */
  missingSelectedIds?: readonly string[] | undefined
  /**
   * 这次列模型失败的原因（上游拒绝 / 网络错误）。
   *
   * 与「空目录」分开说：渠道还没公布模型是正常的，被上游拒了是要用户去查的。
   */
  modelError?: string | undefined
  /** pack 的 `closed`：这个渠道有模型，但全被关掉了。 */
  allClosed?: boolean
  modelsTotal?: number | undefined
  /**
   * 收进分组卡的展开区时用：外侧不再套 `.ic-sec` 的间距，也不重复底部「提示」。
   *
   * APIXD 的分组卡已经有一层边框与内边距，再来一个 section 会把模型区读成
   * 「卡片里的第二个卡片」。
   */
  compact?: boolean | undefined
  /**
   * 卡片无从得知上游是否认图时置 true。
   *
   * APIXD 的 `/portal-api/models` 不带视觉位。徽标只有「图像 / 纯文本」两种
   * 写法，这里把「不知道」按「认图」展示（用户手动关掉才会变纯文本），
   * 免得默认多出一个「跟随默认」标签把自己和实际状态绕晕。
   */
  visionUnknown?: boolean | undefined
  /**
   * 覆盖探活实现。
   *
   * APIXD 的测活要带分组 id（同一模型在不同分组用不同 Key），通用路由只认
   * provider + model，所以由页面注入自己那一条；其余渠道不传，走默认。
   */
  onProbe?: ((modelId: string) => Promise<ChannelModelProbe>) | undefined
  /**
   * Marvis 各槽位最近观察到的实际 servedModel。
   *
   * `main-auto` 胶囊显示轻量副标（`→ 实际模型`）与完整 tooltip/菜单/弹窗明细；
   * 其他槽位只在 `last` 与槽位 ID 不一致时于 tooltip 等位置补充「实际响应」。
   */
  servedModels?: Readonly<Record<string, PoolWebMarvisServedModel>> | undefined
}

/**
 * 模型区。
 *
 * 布局刻意保持「一段标题 + 一行工具 + 一片胶囊」：这一页已经有三块 `.sec`，
 * 再加一层卡片壳只会让模型变成第二个页面。
 */
export function ModelArea(props: ModelAreaProps): ReactElement {
  const {
    t, providerId, models, facts, enabledIds, modelImages, busy, catalogBusy,
    query, onToggle, onAll, onRefresh, onBudget, onImage,
  } = props
  /*
   * 默认视角跟着「这个渠道有没有勾选模型」走，而不是钉死 `'all'`。选择连同
   * 渠道 id 一起存：换渠道时旧的选择自动失效（按新渠道的默认重来），不需要
   * 再用一个 effect 复位，也就没有「先渲染旧筛选、再纠正」的那一帧。
   */
  const [choice, setChoice] = useState<{ provider: string, filter: ModelFilter | null }>(
    { provider: providerId, filter: null },
  )
  /*
   * 菜单只记「谁」和「锚点」，位置另算。
   *
   * `x/y` 是视口坐标（右键点，或 ⋯ 按钮的底边）；`aboveY` 是菜单往上翻转时
   * 应该贴的边（右键就是光标本身，按钮是它的顶边再减一点）。分开存是因为
   * 翻转不是镜像：菜单要落在触发点上方，而不是从触发点向上长出去。
   */
  const [menu, setMenu] = useState<{ modelId: string, x: number, y: number, aboveY: number } | null>(null)
  const [menuAt, setMenuAt] = useState<{ left: number, top: number } | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [dialogId, setDialogId] = useState<string | null>(null)
  const [probes, setProbes] = useState<ReadonlyMap<string, ChannelModelProbe>>(new Map())
  const [probing, setProbing] = useState<string | null>(null)
  /** 促销时段边界重算：每 60s 推进一次时钟快照，卸载时清理定时器。 */
  const [nowMs, setNowMs] = useState<number>(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => { setNowMs(Date.now()) }, 60_000)
    return () => { clearInterval(timer) }
  }, [])
  const [badgeChoice, setBadgeChoice] = useState<{ provider: string, badge: string | null }>(
    { provider: providerId, badge: null },
  )

  /*
   * 菜单的两种关闭方式：点别处、按 Esc。挂在 window 上是安全的 —— 打开菜单的
   * 那次点击已经在 effect 注册之前冒泡完毕。
   */
  useEffect(() => {
    if (menu === null) return
    const close = (): void => { setMenu(null) }
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') setMenu(null) }
    globalThis.addEventListener?.('click', close)
    globalThis.addEventListener?.('keydown', onKey)
    return () => {
      globalThis.removeEventListener?.('click', close)
      globalThis.removeEventListener?.('keydown', onKey)
    }
  }, [menu])

  const enabledCount = models.filter(model => enabledIds.has(model.id)).length
  const filter = resolveModelFilter(choice.provider === providerId ? choice.filter : null, enabledCount)
  const choose = (next: ModelFilter): void => { setChoice({ provider: providerId, filter: next }) }
  const badgeFilter = badgeChoice.provider === providerId ? badgeChoice.badge : null
  const badgeLabels = collectPromoBadgeLabels(models, nowMs)
  const searchTextOf = (model: ChannelModel): string => {
    const fact = facts.get(model.id)
    return [
      model.id,
      model.name,
      model.description ?? '',
      fact?.description ?? '',
      ...(fact?.inputModalities ?? []),
    ].join(' ')
  }
  /*
   * `matchedAll` 先算一遍（只按搜索词，不按视角与徽标）再收窄：搜索或徽标筛选时如果
   * 「仅所选」里没有命中，需要知道全部里有没有 —— 有就值得给一个一键切过去的按钮。
   */
  const matchedAll = models.filter(model => filterModelAreaModels([model], {
    filter: 'all', enabledIds, badgeFilter: null, query, nowMs, searchTextOf,
  }).length > 0)
  const listed = filterModelAreaModels(models, {
    filter, enabledIds, badgeFilter, query, nowMs, searchTextOf,
  })

  const openMenuAt = (modelId: string, x: number, y: number, aboveY: number): void => {
    /* 上一份位置必须清掉：菜单尺寸按行数不同，沿用它一定会歪。 */
    setMenuAt(null)
    setMenu({ modelId, x, y, aboveY })
  }

  /*
   * 把菜单收进视口。
   *
   * 这里必须量过再定位：菜单高度取决于模型名换行与否、有没有探活结果那一行，
   * 用估算值做边界判断在 390px 上会差出两行。测量放在 useLayoutEffect 里，
   * 绘制前就定好位置，用户看不到「先出现在错的地方再跳一下」。
   */
  useLayoutEffect(() => {
    if (menu === null) { setMenuAt(null); return }
    const node = menuRef.current
    if (node === null) return
    const rect = node.getBoundingClientRect()
    setMenuAt(clampMenuPosition({
      anchorX: menu.x,
      anchorY: menu.y,
      aboveY: menu.aboveY,
      width: rect.width,
      height: rect.height,
      viewWidth: window.innerWidth,
      viewHeight: window.innerHeight,
    }))
    /*
     * 探活结果会多出一行，尺寸变了就得重新收一次。
     * 依赖 `probes` 而不是某一项读数：菜单里那一行来自这张表。
     */
  }, [menu, probing, probes])

  const runProbe = (modelId: string): void => {
    if (probing !== null) return
    setProbing(modelId)
    /* 页面注入的实现优先；它自己保证「失败也是一条读数」，这里再兜一次底。 */
    const ask = props.onProbe ?? ((id: string): Promise<ChannelModelProbe> => probeChannelModel(probeProviderOf(providerId), id))
    void ask(modelId)
      .then(reading => {
        setProbes(previous => new Map(previous).set(modelId, reading))
      })
      .catch((cause: unknown) => {
        setProbes(previous => new Map(previous).set(modelId, {
          ok: false,
          outputChars: 0,
          error: cause instanceof Error ? cause.message : String(cause),
        }))
      })
      .finally(() => { setProbing(current => current === modelId ? null : current) })
  }

  const menuModel = menu === null ? undefined : models.find(model => model.id === menu.modelId)
  const menuView = menuModel === undefined ? undefined : viewOf(menuModel, facts)
  /* 菜单那一行写「开启」还是「关闭」：与胶囊徽标同一个判断，两处不许分叉。 */
  const menuVisual = menuModel !== undefined && menuView !== undefined
    && effectiveVision(menuView, answerFor(modelImages, menuModel.id), props.visionUnknown === true)
  const dialogModel = dialogId === null ? undefined : models.find(model => model.id === dialogId)
  const menuProbe = menu === null ? undefined : probes.get(menu.modelId)
  const menuServed = menuModel === undefined ? undefined : props.servedModels?.[menuModel.id]
  const menuServedVisible = menuModel !== undefined && menuServed !== undefined
    && (menuModel.id === 'main-auto' || menuServed.last !== menuModel.id)

  return (
    <section className={props.compact === true ? 'sec ic-models ic-models-compact' : 'sec ic-sec ic-models'}>
      <div className="sec-head">
        <span className="sec-title">{t?.('channelpool.modelsTitle') ?? '模型'}</span>
        <span className="sec-n num">{`${String(enabledCount)}/${String(models.length)}`}</span>
        <span className="sec-actions">
          {/*
            筛选：全部 / 仅所选。两个「修复」过的旧问题都收在这一行里 ——
            计数与列表从此永远同源（都读 `enabledIds`），不会出现
            「选择器已禁用但卡片还写 8/8」。
          */}
          <span className="ic-models-tabs" role="group" aria-label={t?.('channelpool.modelsTitle') ?? '模型'}>
            <button type="button" className="ic-models-tab" aria-pressed={filter === 'all'}
              onClick={() => { choose('all') }}>
              全部
            </button>
            <button type="button" className="ic-models-tab" aria-pressed={filter === 'free'}
              onClick={() => { choose('free') }}>
              免费
            </button>
            <button type="button" className="ic-models-tab" aria-pressed={filter === 'on'}
              onClick={() => { choose('on') }}>
              {`仅所选 ${String(enabledCount)}`}
            </button>
          </span>
        </span>
      </div>
      {props.providerId === 'trae' ? (
        /*
          Trae 的视觉能力提示。

          上游目录把 `deepseek-v4.1-flash` 系列标成多模态，但转发实测带图必被
          `403 / code=4011 access_rejected [U002]` 拒掉，而且失败的一轮没有
          assistant 收尾，那张图会一直算「当前轮」，之后每条纯文字都继续报错。
          所以插件把它钉成纯文本，这里必须明说。
        */
        <p className="hint">
          提示：Trae 上游目录把 deepseek-v4.1-flash 系列标为多模态，但当前转发实测带图会报
          403/4011（且可能导致同会话后续纯文字连续报错）。已默认按纯文本处理；可在模型右键菜单
          或模型设置中手动开启视觉能力（或设环境变量 DSH_TRAE_VISION_MODELS）。
        </p>
      ) : null}
      {props.missingSelectedIds?.length ? (
        <p className="hint" role="status">
          {t?.('channelpool.missingSelected', { count: String(props.missingSelectedIds.length) })
            ?? `当前使用内置目录，${String(props.missingSelectedIds.length)} 个已选模型暂不可用。已保留选择，在线目录恢复后自动生效。`}
        </p>
      ) : null}
      {models.length === 0 ? (
        <p className="hint">
          {props.modelError === undefined
            ? (t?.('channelpool.noModels') ?? '这个渠道还没有公布模型。')
            /* 拒绝和空目录在线上长得一样，但只有一种是用户能处理的。 */
            : (t?.('channelpool.modelError', { message: props.modelError })
              ?? `无法读取模型列表：${props.modelError}`)}
        </p>
      ) : (
        <>
          <div className="ic-model-tools">
            <input
              type="search"
              className="ic-model-search"
              value={query}
              placeholder={`筛选 ${String(models.length)} 个模型...`}
              aria-label={t?.('channelpool.searchModels') ?? '搜索模型'}
              onChange={event => { props.onQuery(event.target.value) }}
            />
            <button type="button" className="ic-btn" disabled={busy}
              onClick={() => { onAll(true) }}>
              {t?.('channelpool.allOn') ?? '全选'}
            </button>
            <button type="button" className="ic-btn" disabled={busy}
              onClick={() => { onAll(false) }}>
              {t?.('channelpool.allOff') ?? '全不选'}
            </button>
            <button type="button" className="ic-btn" disabled={catalogBusy}
              title={t?.('channelpool.reloadModelsHint') ?? '从上游重新读取这个渠道的模型列表（含倍率）'}
              onClick={() => { onRefresh() }}>
              {catalogBusy
                ? (t?.('channelpool.reloadModelsBusy') ?? '正在读取…')
                : (t?.('channelpool.reloadModels') ?? '重新获取模型')}
            </button>
          </div>
          {badgeLabels.length > 0 ? (
            <div className="ic-model-tools" style={{ flexWrap: 'wrap', rowGap: '6px' }} role="group" aria-label="徽标筛选">
              <span className="tiny">徽标:</span>
              <span className="ic-models-tabs">
                <button type="button" className="ic-models-tab" aria-pressed={badgeFilter === null}
                  onClick={() => { setBadgeChoice({ provider: providerId, badge: null }) }}>
                  全部徽标
                </button>
                {badgeLabels.map(label => (
                  <button key={label} type="button" className="ic-models-tab" aria-pressed={badgeFilter === label}
                    onClick={() => { setBadgeChoice({ provider: providerId, badge: badgeFilter === label ? null : label }) }}>
                    {label}
                  </button>
                ))}
              </span>
            </div>
          ) : null}
          {listed.length === 0 ? (
            filter === 'on' && query.trim() === '' && badgeFilter === null ? (
              <p className="hint">
                <span>这个渠道还没有启用任何模型。</span>
                <button type="button" className="ic-btn" onClick={() => { choose('all') }}>
                  切到「全部」开始挑选
                </button>
              </p>
            ) : filter === 'on' && matchedAll.length > 0 && badgeFilter === null ? (
              /*
               * 搜索词在「仅所选」里没命中、但全部目录里有：直接把人送过去，
               * 比让他自己意识到「哦我还在筛选视角」快一步。
               */
              <p className="hint">
                <span>{`「仅所选」里没有匹配「${query.trim()}」的模型，全部里还有 ${String(matchedAll.length)} 个。`}</span>
                <button type="button" className="ic-btn" onClick={() => { choose('all') }}>
                  在全部中搜索
                </button>
              </p>
            ) : (
              <p className="hint">{`没有匹配「${query.trim() || badgeFilter || ''}」的模型。`}</p>
            )
          ) : (
            /*
              以当前视角与徽标筛选为 key：切换视角时让容器重挂一次，
              淡入动画才会重新播 —— 否则 React 只换子节点，动画不会触发。
            */
            <div className="ic-model-chips" key={`${filter}:${badgeFilter ?? ''}`}>
              {listed.map(model => {
                const view = viewOf(model, facts, nowMs)
                const on = enabledIds.has(model.id)
                const answer = answerFor(modelImages, model.id)
                const visual = effectiveVision(view, answer, props.visionUnknown === true)
                const rate = rateText(view.mult)
                const probe = probes.get(model.id)
                const capacity = view.native === undefined ? undefined : formatModelCapacity(view.native)
                const served = props.servedModels?.[model.id]
                const servedVisible = served !== undefined && (model.id === 'main-auto' || served.last !== model.id)
                const servedNote = servedVisible && served !== undefined ? servedTooltipText(model.id, served) : undefined
                const pillTitle = servedNote === undefined ? model.id : `${model.id}\n${servedNote}`
                return (
                  <span key={model.id} className="ic-model-pill-wrap">
                    <button
                      type="button"
                      className="ic-model-chip ic-model-pill"
                      data-on={on ? 'true' : 'false'}
                      data-answer={answer}
                      aria-pressed={on}
                      disabled={busy}
                      title={pillTitle}
                      onClick={() => { onToggle(model.id, !on) }}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        /* 右键用光标本身：菜单从指针处展开，是这一动作的习惯位置。 */
                        openMenuAt(model.id, event.clientX, event.clientY, event.clientY)
                      }}
                    >
                      <span className="ic-model-chip-name">{baseName(model.name)}</span>
                      {model.id === 'main-auto' && served !== undefined ? (
                        <span className="ic-model-chip-tag" data-served="true"
                          title={servedTooltipText(model.id, served)}>
                          {`→ ${shortServedModel(served.last)}`}
                        </span>
                      ) : null}
                      {rate === undefined || view.free ? null : (
                        <span className="ic-model-chip-mult">{rate}</span>
                      )}
                      {view.promoBadges.map((badge, badgeIndex) => {
                        const safeColor = badge.color !== undefined && /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(badge.color)
                          ? badge.color
                          : undefined
                        const offHours = badge.active === false
                        const badgeText = badge.effectiveMultiplier !== undefined && !badge.free
                          ? `${badge.label} · x${badge.effectiveMultiplier.toFixed(2)}`
                          : badge.label
                        return (
                          <span
                            key={`${badge.label}-${String(badgeIndex)}`}
                            className="ic-model-chip-tag"
                            title={promoBadgeHoverTitle(badge, view.rateNumber)}
                            style={{
                              ...(safeColor !== undefined ? { color: safeColor, borderColor: safeColor } : {}),
                              ...(offHours ? { borderStyle: 'dashed', opacity: 0.75 } : {}),
                            }}
                          >
                            {badgeText}
                          </span>
                        )
                      })}
                      {capacity === undefined ? null : (
                        <span className="ic-model-chip-tag num">{capacity}</span>
                      )}
                      {/*
                        只有两种写法：认图就是「图像」（含默认认图与手动开启），
                        不认就是「纯文本」。「跟随默认」是内部三态，不该出现在徽标上。
                      */}
                      <span className="ic-model-chip-tag"
                        data-vision={visual ? 'on' : 'off'}>
                        {visual ? '图像' : '纯文本'}
                      </span>
                      {probe === undefined ? null : (
                        <span className="ic-model-chip-tag" data-probe={probe.ok ? 'ok' : 'bad'}>
                          {probe.ok
                            ? (typeof probe.firstFrameMs === 'number' ? `${String(Math.round(probe.firstFrameMs))}ms` : '通')
                            : '失败'}
                        </span>
                      )}
                      {model.dead === true ? <span className="ic-model-chip-tag">不可用</span> : null}
                    </button>
                    <button
                      type="button"
                      className="ic-model-pill-more"
                      aria-label={`${baseName(model.name)} 更多操作`}
                      aria-haspopup="menu"
                      aria-expanded={menu?.modelId === model.id}
                      onClick={(event) => {
                        event.stopPropagation()
                        const rect = event.currentTarget.getBoundingClientRect()
                        /* 从按钮底边展开；向上翻转时贴它的顶边。 */
                        openMenuAt(model.id, rect.left, rect.bottom + 6, rect.top - 6)
                      }}
                    >
                      ⋯
                    </button>
                  </span>
                )
              })}
            </div>
          )}
        </>
      )}
      {props.allClosed === true && models.length > 0 ? (
        <p className="note">
          {t?.('channelpool.everyModelOff', { total: props.modelsTotal ?? models.length })
            ?? `全部 ${String(props.modelsTotal ?? models.length)} 个模型都已关闭。`}
        </p>
      ) : null}
      {props.compact === true ? null : (
        <div className="hint">
          <b>提示</b>
          <span>
            点胶囊开/关，右键（或 ⋯）打开模型菜单。倍率是相对积分消耗，越小越省；
            框里数字是该模型的原生上下文窗口。
          </span>
        </div>
      )}
      {menu !== null && menuModel !== undefined ? portalLayer(
        /*
         * 菜单与弹窗都挂到 body 上（见 `portalLayer`）：账号池的卡片和 APIXD
         * 的分组卡都会裁剪溢出，宿主设置页外面还可能套着一层做入场动画的
         * transform 容器 —— 那两者都会把 `position: fixed` 的包含块从视口改写成
         * 最近的那个祖先，菜单就在「相对卡片」与「相对视口」之间错位。
         */
        <div
          ref={menuRef}
          className="ic-model-menu"
          role="menu"
          style={{
            left: `${String(menuAt?.left ?? menu.x)}px`,
            top: `${String(menuAt?.top ?? menu.y)}px`,
            /* 尺寸量完再显形，避免先画在默认位置再跳一下。 */
            visibility: menuAt === null ? 'hidden' : 'visible',
          }}
          onClick={event => { event.stopPropagation() }}
        >
          {/*
            不再有标题区：右键/⋯ 是从某颗胶囊上点开的，模型名与 ID 只是把
            同一句话再说一遍。ID 仍能通过「复制模型 ID」拿到。
          */}
          <button type="button" className="ic-model-menu-item" role="menuitem"
            disabled={probing !== null}
            onClick={() => { runProbe(menuModel.id) }}>
            {probing === menuModel.id ? '测试中…' : '测试此模型'}
            {menuProbe === undefined ? null : (
              <span className="ic-model-menu-note" data-probe={menuProbe.ok ? 'ok' : 'bad'}>
                {menuProbe.ok
                  ? `${typeof menuProbe.firstFrameMs === 'number' ? `${String(Math.round(menuProbe.firstFrameMs))}ms · ` : ''}${String(menuProbe.outputChars)} 字`
                  : (menuProbe.error ?? '失败')}
              </span>
            )}
          </button>
          {menuModel !== undefined && menuServed !== undefined && menuServedVisible ? (
            <>
              <div className="ic-model-menu-split" role="separator" />
              <div className="ic-model-menu-label" data-served="true"
                title={servedTooltipText(menuModel.id, menuServed)}>
                {`实际响应: ${menuServed.last}${servedAtText(menuServed.lastAt) === '' ? '' : ` · ${servedAtText(menuServed.lastAt)}`}`}
              </div>
              {menuModel.id === 'main-auto' && menuServed.recent.length > 0 ? (
                <div className="ic-model-menu-label" data-served="true"
                  title={servedTooltipText(menuModel.id, menuServed)}>
                  {`最近 ${String(servedRecentTotal(menuServed.recent))} 次: ${servedDistributionText(menuServed.recent)}`}
                </div>
              ) : null}
            </>
          ) : null}
          <button type="button" className="ic-model-menu-item" role="menuitem"
            onClick={() => { copyText(menuModel.id); setMenu(null) }}>
            复制模型 ID
          </button>
          <button type="button" className="ic-model-menu-item" role="menuitem"
            onClick={() => { copyText(`${providerId}/${menuModel.id}`); setMenu(null) }}>
            复制完整 ID
          </button>
          <div className="ic-model-menu-split" role="separator" />
          {/*
            图片输入只用一行开关表达「下一步做什么」：现在是认图的 → 「关闭图片输入」
            写 off；现在不认（含上游没说明）→ 「开启图片输入」写 on。完整三态
            （含收回意见）留在「模型设置...」弹窗里。
          */}
          <button type="button" className="ic-model-menu-item" role="menuitem"
            onClick={() => {
              onImage(menuModel.id, menuVisual ? 'off' : 'on')
              setMenu(null)
            }}>
            {menuVisual ? '关闭图片输入' : '开启图片输入'}
          </button>
          {/*
            上下文窗口只在真有档位可切时出现：上游没公布窗口、或原生窗口本来
            就不超过默认档，这一整行（含标题）都不占菜单位置。
          */}
          {menuView === undefined || menuView.native === undefined || !menuView.capped ? null : (
            <>
              <div className="ic-model-menu-split" role="separator" />
              <span className="ic-model-menu-label">上下文窗口</span>
              <button type="button" className="ic-model-menu-item" role="menuitemradio"
                aria-checked={menuView.budget !== CONTEXT_BUDGET_DEFAULT}
                data-checked={menuView.budget !== CONTEXT_BUDGET_DEFAULT}
                onClick={() => { onBudget(menuModel.id, undefined); setMenu(null) }}>
                {`原生 ${formatModelCapacity(menuView.native)}`}
              </button>
              <button type="button" className="ic-model-menu-item" role="menuitemradio"
                aria-checked={menuView.budget === CONTEXT_BUDGET_DEFAULT}
                data-checked={menuView.budget === CONTEXT_BUDGET_DEFAULT}
                onClick={() => { onBudget(menuModel.id, CONTEXT_BUDGET_DEFAULT); setMenu(null) }}>
                {`压到 ${formatModelCapacity(CONTEXT_BUDGET_DEFAULT)}`}
              </button>
            </>
          )}
          <div className="ic-model-menu-split" role="separator" />
          <button type="button" className="ic-model-menu-item" role="menuitem"
            onClick={() => { setDialogId(menuModel.id); setMenu(null) }}>
            模型设置...
          </button>
        </div>,
      ) : null}
      {dialogModel === undefined ? null : portalLayer(
        <ModelSettingsDialog
          t={t}
          providerId={providerId}
          model={dialogModel}
          view={viewOf(dialogModel, facts)}
          answer={answerFor(modelImages, dialogModel.id)}
          served={props.servedModels?.[dialogModel.id]}
          onCancel={() => { setDialogId(null) }}
          onSave={(answer, budget) => {
            const current = answerFor(modelImages, dialogModel.id)
            if (answer !== current) onImage(dialogModel.id, answer)
            const view = viewOf(dialogModel, facts)
            if (budget !== view.budget) onBudget(dialogModel.id, budget)
            setDialogId(null)
          }}
        />,
      )}
    </section>
  )
}

/**
 * 把菜单 / 弹窗挂到 `document.body` 上。
 *
 * WHY NOT PLAIN `createPortal` TO BODY
 *
 * 这一套样式与主题变量都定义在 `.app` 上：`.app .ic-model-menu` 是选择器的一部分，
 * `--surface` / `--line-2` / `--fs-xs` 是它的自定义属性，亮色主题则是
 * `.app[data-theme="light"]` 覆盖。直接挂到 body，那个祖先就没了 —— 菜单会掉回
 * 宿主的默认字体、没有背景色、亮色主题也不再生效。
 *
 * 所以 portal 的容器同时带 `.app` 与 `.ic-portal`：前者拿到全部变量与选择器，
 * 后者（见 `info-center-css.ts`）把它压成一层透明的、不吃点击的全屏层。
 * `data-theme` / `data-w` 从源 `.app` 镜像过来，亮色与窄屏规则继续成立。
 *
 * 定位不受这一层影响：菜单与弹窗自己带 `position: fixed`，参照的仍是视口 ——
 * 这正是要脱离卡片 `overflow` 与宿主 transform 容器的原因。
 */
export function portalLayer(content: ReactElement): ReactElement {
  if (typeof document === 'undefined' || document.body === null) return content
  const app = document.querySelector('.app')
  const theme = app?.getAttribute('data-theme') ?? undefined
  const width = app?.getAttribute('data-w') ?? undefined
  return createPortal(
    <div className="app ic-portal" data-theme={theme} data-w={width}>{content}</div>,
    document.body,
  )
}

/**
 * 逐模型设置弹窗。
 *
 * 两件事，都是这一页唯一需要「选」而不是「点」的：上下文窗口档位、图像三态。
 * 其余（名字、ID）只是给用户一个可以复制的落点。改动在「完成」时一次交出，
 * 取消就整份丢掉 —— 半份生效的设置比没有设置更难解释。
 */
export function ModelSettingsDialog({ t, providerId, model, view, answer, served, onCancel, onSave }: {
  t?: Translate | undefined
  providerId: string
  model: ChannelModel
  view: ModelView
  answer: ImageAnswer
  served?: PoolWebMarvisServedModel | undefined
  onCancel: () => void
  onSave: (answer: ImageAnswer, budget: number | undefined) => void
}): ReactElement {
  const [draftAnswer, setDraftAnswer] = useState<ImageAnswer>(answer)
  const [draftBudget, setDraftBudget] = useState<number | undefined>(view.budget)
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') onCancel() }
    globalThis.addEventListener?.('keydown', onKey)
    return () => { globalThis.removeEventListener?.('keydown', onKey) }
  }, [onCancel])
  return (
    <div className="ic-model-dialog-backdrop" role="presentation" onClick={onCancel}>
      <div className="ic-model-dialog" role="dialog" aria-modal="true" aria-label={`${baseName(model.name)} 设置`}
        onClick={event => { event.stopPropagation() }}>
        <div className="ic-model-dialog-head">
          <span className="ic-model-dialog-title">{baseName(model.name)}</span>
          <button type="button" className="ic-btn" onClick={() => { copyText(`${providerId}/${model.id}`) }}>
            复制 ID
          </button>
        </div>
        <p className="ic-model-dialog-id num">{model.id}</p>
        {served !== undefined && (model.id === 'main-auto' || served.last !== model.id) ? (
          <>
            <p className="ic-model-dialog-note" data-served="true">
              {`实际响应: ${served.last}${servedAtText(served.lastAt) === '' ? '' : ` · ${servedAtText(served.lastAt)}`}`}
            </p>
            {model.id === 'main-auto' && served.recent.length > 0 ? (
              <p className="ic-model-dialog-note" data-served="true">
                {`最近 ${String(servedRecentTotal(served.recent))} 次分布: ${servedDistributionText(served.recent)}`}
              </p>
            ) : null}
          </>
        ) : null}
        <label className="ic-model-dialog-row">
          <span>上下文窗口</span>
          <select
            className="ctx-select"
            value={String(draftBudget ?? '')}
            disabled={view.native === undefined}
            onChange={event => {
              const next = event.target.value
              setDraftBudget(next === '' ? undefined : Number(next))
            }}
          >
            <option value="">{view.native === undefined ? '未公布' : formatModelCapacity(view.native)}</option>
            {view.capped ? <option value={String(CONTEXT_BUDGET_DEFAULT)}>{formatModelCapacity(CONTEXT_BUDGET_DEFAULT)}</option> : null}
          </select>
        </label>
        <div className="ic-model-dialog-row">
          <span>支持图片输入</span>
          <span className="ic-model-dialog-seg" role="group" aria-label="图片输入">
            {([
              ['default', '跟随默认'],
              ['on', '手动开启'],
              ['off', '手动关闭'],
            ] as const).map(([value, label]) => (
              <button key={value} type="button" className="ic-models-tab"
                aria-pressed={draftAnswer === value}
                onClick={() => { setDraftAnswer(value) }}>
                {label}
              </button>
            ))}
          </span>
        </div>
        <p className="ic-model-dialog-note">
          「跟随默认」= 交给渠道自己的能力位决定。手动开启只对真的能读图的模型有意义：
          上游不认图时，这一轮会被拒绝（Trae 的 flash 系列就是这种情况）。
        </p>
        <div className="ic-model-dialog-actions">
          <button type="button" className="ic-btn" onClick={onCancel}>
            取消
          </button>
          <button type="button" className="ic-btn" data-primary="true"
            onClick={() => { onSave(draftAnswer, draftBudget) }}>
            完成
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * 探活要用的 provider id。
 *
 * 卡片上的渠道 id 与宿主注册的 provider id 在两条 WorkBuddy lane 上不同名：
 * 卡片叫 `buddy` / `workbuddy`（扫码登录页的叫法），宿主注册的是
 * `xdpool` / `xdpool-global`（选择器与持久化用的 id）。同一个映射在
 * `model-switch-bridge.ts` 里也以字面量形式存在，理由相同。
 */
export function probeProviderOf(providerId: string): string {
  if (providerId === 'buddy') return 'xdpool'
  if (providerId === 'workbuddy') return 'xdpool-global'
  return providerId
}
