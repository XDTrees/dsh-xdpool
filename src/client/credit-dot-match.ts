/**
 * CreditDot 的模型/渠道匹配纯函数（#274）。
 * 独立成不依赖 React 的模块，便于直接用 Node 单测匹配规则。
 */
import { baseName } from './model-facts.ts'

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

/** 宿主当前选中模型：优先读取同一节点上的 data-model-id / data-provider-id。 */
export function readActiveModelContext(): { modelId: string; providerId: string; labelText: string } {
  if (typeof document === 'undefined') return { modelId: '', providerId: '', labelText: '' }
  let modelId = ''
  let providerId = ''
  let labelText = ''
  const modelSpan = document.querySelector('[data-model-id]')
  if (modelSpan !== null) {
    modelId = (modelSpan.getAttribute('data-model-id') ?? '').trim()
    // #274：宿主 ModelSelect 把 data-model-id 与 data-provider-id 渲染在同一个 span 上，
    // 它是当前选中的权威来源，比余额启发式或 localStorage 猜测可靠。
    providerId = (modelSpan.getAttribute('data-provider-id') ?? '').trim()
  }
  const triggerBtn = document.querySelector('button[aria-haspopup="menu"][title*="·"]')
    ?? document.querySelector('button[data-selection-focus]')
    ?? document.querySelector('[class*="trigger"][title*="·"]')
  if (triggerBtn !== null) {
    labelText = `${triggerBtn.getAttribute('title') ?? ''} ${triggerBtn.textContent ?? ''}`.trim()
  }
  return { modelId, providerId, labelText }
}
