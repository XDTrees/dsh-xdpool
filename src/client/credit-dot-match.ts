/**
 * CreditDot 的模型/渠道匹配纯函数（#274）。
 * 独立成不依赖 React 的模块，便于直接用 Node 单测匹配规则。
 */
import { baseName } from './model-facts.ts'
import { findMarvisModel } from '../marvis-models.ts'
import { normalizeProviderId } from './quota-indicator.ts'

const SEAT_SELECTOR = '[data-composer-seat]'
const DOCK_SELECTOR = '[data-composer-dock]'
const COMPOSER_SELECTOR = `${SEAT_SELECTOR}, ${DOCK_SELECTOR}`
const MODEL_SELECTOR = '[data-model-id]'

/**
 * 模型名的比较键：去掉倍率后缀、渠道前缀和标点，只留小写字母数字。
 * `DeepSeek-V4.1-Flash · x0.11`、`deepseek-v4.1-flash`、`trae:deepseek-v4.1-flash`
 * 都是 `deepseekv41flash`。
 */
export function modelKey(text: string): string {
  const bare = baseName(text).toLowerCase()
  const last = bare.split('/').pop() ?? bare
  return last.replace(/^[a-z0-9-]+:(?=.)/u, '').replace(/[^a-z0-9]/gu, '')
}

/** Marvis 的弹窗模型行把槽位 id 换成真实模型名；其他渠道同名 id 不动。 */
export function creditModelLabel(model: string, channelId: string | undefined): string {
  if (model === '' || normalizeProviderId(channelId ?? '') !== 'marvis') return model
  const slot = model.replace(/^marvis[/:]/iu, '')
  return findMarvisModel(slot)?.name ?? model
}

/** 两个模型是不是同一个：完全相同，或只差一个日期 / 版本号尾巴（`…flash` 和 `…flash1017`）。 */
export function sameModel(a: string, b: string): boolean {
  if (a === '' || b === '') return false
  if (a === b) return true
  const [short, long] = a.length < b.length ? [a, b] : [b, a]
  return short.length >= 5 && long.startsWith(short) && /^(?:\d+|free|batch)+$/u.test(long.slice(short.length))
}

/**
 * 模型目录里是否有归一化后与 key 完全相等的模型 id。
 *
 * 只看 `id`：展示名（name）常被上游/账本截掉日期或加营销后缀，例如 WorkBuddy 的
 * `deepseek-v4.1-flash-1017` 展示名仍是 `DeepSeek-V4.1-Flash · x0.11`。若用 name
 * 判精确，就会把别家的 dated 模型误当成本模型的精确命中（#274）。
 */
export function publishesExact(
  models: readonly { id: string; name: string }[],
  key: string,
): boolean {
  return key !== '' && models.some(model => modelKey(model.id) === key)
}

export interface SelectedCaption {
  /** 输入框上展示的模型名（用于卡片文字）。 */
  model: string
  /** 归属匹配用的精确模型标识：宿主提供 data-model-id 时优先用它。 */
  matchModel: string
  multiplier: number | undefined
}

function composerRoots(scope?: ParentNode): ParentNode[] {
  if (scope !== undefined && scope !== null) return [scope]
  if (typeof document === 'undefined') return []
  return Array.from(document.querySelectorAll(COMPOSER_SELECTOR))
}

function modelNodesIn(root: ParentNode): Element[] {
  const nodes: Element[] = []
  if (typeof root.querySelectorAll === 'function') {
    nodes.push(...Array.from(root.querySelectorAll(MODEL_SELECTOR)))
  }
  if (nodes.length === 0 && typeof root.querySelector === 'function') {
    const single = root.querySelector(MODEL_SELECTOR)
    if (single !== null) nodes.push(single)
  }
  return nodes
}

function insideTrigger(node: Element): boolean {
  const closest = (node as unknown as { closest?: unknown }).closest
  if (typeof closest !== 'function') return false
  return (closest as (selector: string) => unknown).call(
    node,
    'button[aria-haspopup="menu"], button[data-selection-focus]',
  ) !== null
}

function activeModelNode(root: ParentNode): Element | undefined {
  const nodes = modelNodesIn(root)
  const withProvider = nodes.filter(node => (node.getAttribute('data-provider-id') ?? '').trim() !== '')
  return withProvider.find(insideTrigger)
    ?? withProvider[0]
    ?? nodes.find(insideTrigger)
    ?? nodes[0]
}

function triggerButtonIn(root: ParentNode): Element | undefined {
  if (typeof root.querySelector !== 'function') return undefined
  return root.querySelector('button[aria-haspopup="menu"][title*="·"]')
    ?? root.querySelector('button[data-selection-focus]')
    ?? root.querySelector('[class*="trigger"][title*="·"]')
    ?? undefined
}

/**
 * 找到 CreditDot 所在的那个 composer 根节点。
 *
 * 页面可能同时保留多个会话输入框（隐藏的 hero / 已切换的会话），不能从整页第一个
 * `[data-model-id]` 猜当前选择。组件优先用自己 anchor 的 closest() 拿到所属 composer。
 */
export function composerScopeOf(element: unknown): ParentNode | undefined {
  if (element === null || element === undefined || typeof element !== 'object') return undefined
  const closest = (element as { closest?: unknown }).closest
  if (typeof closest !== 'function') return undefined
  const find = closest as (selector: string) => unknown
  // The dock is a descendant of the seat and holds only the dot; the model
  // selector lives under the seat's card. Prefer the owning seat, falling back
  // to the dock only for hosts whose composer has no seat wrapper.
  const found = find.call(element, SEAT_SELECTOR) ?? find.call(element, DOCK_SELECTOR)
  return found !== null && found !== undefined && typeof found === 'object' ? found as ParentNode : undefined
}

/**
 * 宿主当前选中模型。
 *
 * `scope` 是当前 composer 时只在它内部查找；没有传时也只从 composer 根节点里找，
 * 避免把聊天记录或别的会话里的 `[data-model-id]` 当成当前选择。只有旧宿主/测试
 * 完全没有 composer 标记时才退回 document 级读取。同一节点上的
 * `data-model-id` 与 `data-provider-id` 是宿主明确渲染的当前选择。
 */
export function readActiveModelContext(scope?: ParentNode): { modelId: string; providerId: string; labelText: string } {
  if (typeof document === 'undefined') return { modelId: '', providerId: '', labelText: '' }
  let modelId = ''
  let providerId = ''
  let labelText = ''
  const roots = composerRoots(scope)
  let modelNode: Element | undefined
  let triggerBtn: Element | undefined
  if (roots.length > 0) {
    for (const root of roots) {
      modelNode = activeModelNode(root)
      if (modelNode !== undefined) break
    }
    for (const root of roots) {
      triggerBtn = triggerButtonIn(root)
      if (triggerBtn !== undefined) break
    }
  } else {
    // 兼容没有 composer 标记的旧宿主：仍然优先带 data-provider-id 的节点。
    modelNode = activeModelNode(document)
    triggerBtn = triggerButtonIn(document)
  }
  if (modelNode !== undefined) {
    modelId = (modelNode.getAttribute('data-model-id') ?? '').trim()
    providerId = (modelNode.getAttribute('data-provider-id') ?? '').trim()
  }
  if (triggerBtn !== undefined) {
    labelText = `${triggerBtn.getAttribute('title') ?? ''} ${triggerBtn.textContent ?? ''}`.trim()
  }
  return { modelId, providerId, labelText }
}

/**
 * 宿主自己存的当前选择（provider + model）。
 *
 * 键名和结构插件拿不到正式说明，所以只做宽松查找：键名带 model、值是 JSON、
 * 里面某层有 current / selected / active 对象。它只是没有 DOM 信号时的回退，
 * 不能压过宿主明确渲染的 data-provider-id。
 */
function readSelectedChoice(): { provider: string; model: string } | undefined {
  try {
    const store = globalThis.localStorage
    if (store === undefined || store === null) return undefined
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i)
      if (key === null || !/model/iu.test(key) || key.startsWith('dsh-xdpool')) continue
      const raw = store.getItem(key)
      if (raw === null || raw.length > 50_000 || !raw.trimStart().startsWith('{')) continue
      const found = findSelectedChoice(JSON.parse(raw) as unknown, 0)
      if (found !== undefined) return found
    }
  } catch {
    // 读不了就算了
  }
  return undefined
}

function findSelectedChoice(node: unknown, depth: number): { provider: string; model: string } | undefined {
  if (depth > 4 || node === null || typeof node !== 'object' || Array.isArray(node)) return undefined
  const record = node as Record<string, unknown>
  for (const slot of ['current', 'selected', 'active']) {
    const value = record[slot]
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const row = value as Record<string, unknown>
      const provider = row['providerId'] ?? row['provider']
      const model = row['modelId'] ?? row['model']
      if (typeof provider === 'string' && provider !== '' && typeof model === 'string' && model !== '') {
        return { provider, model }
      }
    }
  }
  for (const value of Object.values(record)) {
    const found = findSelectedChoice(value, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

/** 当前模型的按钮文字，拆成展示名、精确匹配 id 与倍率。 */
export function readSelectedCaption(scope?: ParentNode): SelectedCaption | undefined {
  const domCtx = readActiveModelContext(scope)
  const roots = composerRoots(scope)
  for (const root of roots) {
    if (typeof root.querySelectorAll !== 'function') continue
    for (const button of Array.from(root.querySelectorAll('button'))) {
      const text = (button.textContent ?? '').trim()
      if (text === '') continue
      // 模型按钮的文字带倍率后缀，这是它和返回、发送按钮的区别
      const priced = /·\s*x\d/u.test(text)
      // 登录渠道的免费模型写的是「· 免费」而不是倍率
      const free = /·\s*(?:限时)?免费/u.test(text)
      if (!priced && !free) continue
      const model = text.split('·')[0]?.trim() ?? ''
      if (model === '') continue
      const mult = /·\s*x\s*([\d.]+)/u.exec(text)?.[1]
      const multiplier = free ? 0 : mult === undefined ? undefined : Number(mult)
      return {
        model,
        matchModel: domCtx.modelId !== '' ? domCtx.modelId : model,
        multiplier: multiplier !== undefined && Number.isFinite(multiplier) ? multiplier : undefined,
      }
    }
  }
  // 非 WorkBuddy 渠道按钮往往不带倍率后缀：依次从当前 composer 的
  // [data-model-id] / 触发按钮、再从 localStorage 读取当前模型。
  if (domCtx.modelId !== '') {
    return { model: domCtx.modelId, matchModel: domCtx.modelId, multiplier: undefined }
  }
  if (domCtx.labelText !== '') {
    const first = domCtx.labelText.split('·')[0]?.trim() ?? ''
    if (first !== '') return { model: first, matchModel: first, multiplier: undefined }
  }
  const choice = readSelectedChoice()
  if (choice !== undefined && choice.model !== '') {
    return { model: choice.model, matchModel: choice.model, multiplier: undefined }
  }
  return undefined
}

/** 当前选择里的 provider：DOM 权威值优先，缺失时才回退 localStorage。 */
export function readSelectedProvider(scope?: ParentNode): string | undefined {
  const fromDom = readActiveModelContext(scope).providerId
  if (fromDom !== '') return fromDom
  return readSelectedChoice()?.provider
}

/**
 * 影响 CreditDot 归属与显示的完整比较键。
 *
 * 同一个模型 id/显示名切到另一家 provider 时，只有 data-provider-id 变了；
 * 同名模型改了倍率时，只有倍率变了。两者都必须触发 recompose，否则卡片会
 * 继续展示上一家渠道的余额，直到下一次 45 秒轮询。
 */
export function readSelectionIdentity(scope?: ParentNode): string {
  const caption = readSelectedCaption(scope)
  const domCtx = readActiveModelContext(scope)
  const provider = readSelectedProvider(scope) ?? ''
  return JSON.stringify([
    caption?.model ?? '',
    caption?.matchModel ?? '',
    caption?.multiplier ?? null,
    domCtx.modelId,
    domCtx.providerId,
    domCtx.labelText,
    provider,
  ])
}

/**
 * 跟随当前 composer 的选择变化。观察范围优先限定在 composer 根内；
 * data-provider-id 必须出现在 attributeFilter 里，否则同名模型切渠道不会派发回调。
 */
export function observeSelectedModel(
  scope: ParentNode | undefined,
  onChange: () => void,
): (() => void) | undefined {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return undefined
  const target = (scope ?? document.body) as Node
  let scheduled = false
  let last = readSelectionIdentity(scope)
  const raf = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
    ? window.requestAnimationFrame.bind(window)
    : (callback: FrameRequestCallback): number => {
      callback(0)
      return 0
    }
  const sync = (): void => {
    scheduled = false
    const next = readSelectionIdentity(scope)
    if (next === last) return
    last = next
    onChange()
  }
  const observer = new MutationObserver(() => {
    if (scheduled) return
    scheduled = true
    raf(sync)
  })
  observer.observe(target, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['data-model-id', 'data-provider-id', 'title', 'aria-label'],
  })
  return () => { observer.disconnect() }
}
