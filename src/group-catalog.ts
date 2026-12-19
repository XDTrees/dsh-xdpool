/**
 * 把路由组发布成虚拟模型行（阶段 B4-2）。
 *
 * 一个组对外就是 `group:<id>` 这个模型 id。为了让宿主选择器与网关分流**零改动**
 * 地认得它，这里把组生成成 `ComboModelRow` —— 与用户配的链是同一种行，只是 id
 * 前缀不同。shim 已有的 findCombo → serveComboCompletion 会照常展开成员、逐个
 * 尝试、失败换下一个。
 *
 * @module dsh-xdpool/group-catalog
 */
import {
  COMBO_DEFAULT_CONTEXT_WINDOW, COMBO_DEFAULT_MAX_OUTPUT,
  type ComboModelRow, type ComboSources, resolveComboMember,
} from './combos.ts'
import {
  groupModelId, normalizeGroups, parseGroupMember, validateGroup,
  type GroupSetting,
} from './group-routing.ts'

/** 组的虚拟模型 id 前缀，与 combos 的 `combo:` 并列。 */
export const GROUP_MODEL_PREFIX = 'group:'

/** True when the id names a group virtual model. */
export function isGroupId(id: string): boolean {
  return typeof id === 'string' && id.startsWith(GROUP_MODEL_PREFIX) && id.length > GROUP_MODEL_PREFIX.length
}

/**
 * 从一个组生成一条虚拟模型行。
 * 成员经 resolveComboMember 过滤（目录里没有的模型不发布），
 * 能力与链一样取交集，避免把做不到的能力 advertise 出去。
 */
export function buildGroupRow(
  group: GroupSetting,
  all: readonly GroupSetting[],
  sources: ComboSources,
): ComboModelRow | undefined {
  if (group.enabled === false || group.hidden === true) return undefined
  if (validateGroup(group, all) !== undefined) return undefined
  const off = new Set(group.off ?? [])
  const memberIds: string[] = []
  for (const raw of group.members) {
    if (off.has(raw)) continue
    const parsed = parseGroupMember(raw)
    if (parsed === undefined || parsed.nestedGroup !== undefined) {
      // 嵌套组：展开成它的成员（一层；更深的嵌套在递归里处理，限深防环）。
      if (parsed?.nestedGroup !== undefined) {
        const nested = all.find(g => g.id === parsed.nestedGroup)
        /**
         * R4e（执行侧）：保存校验会拒绝「引用已停用或隐藏的组」，但磁盘上的旧数据
         * 或直接写文件仍可能绕过保存路径。展开时必须自己再判一次，否则一个停用的
         * 子组仍会把成员带进父组。
         */
        if (nested !== undefined && nested.id !== group.id && nested.enabled !== false && nested.hidden !== true) {
          for (const nestedRaw of nested.members) {
            if (resolveComboMember(nestedRaw, sources) !== undefined) memberIds.push(nestedRaw)
          }
        }
      }
      continue
    }
    if (resolveComboMember(raw, sources) !== undefined) memberIds.push(raw)
  }
  if (memberIds.length === 0) return undefined
  const resolved = memberIds.map(id => resolveComboMember(id, sources)).filter(m => m !== undefined)
  if (resolved.length === 0) return undefined
  return {
    id: groupModelId(group),
    name: group.name,
    models: memberIds,
    // 执行顺序走 combo 已有的 fallback；B3 的策略排序用于目录层挑「推荐顺序」，
    // 这里先按成员原序，功能正确性优先（round-robin 由 comboChain 处理）。
    strategy: group.strategy === 'round-robin' ? 'round-robin' : 'fallback',
    stickyLimit: 1,
    contextWindow: Math.min(...resolved.map(m => m.contextWindow || COMBO_DEFAULT_CONTEXT_WINDOW)),
    maxOutputTokens: Math.min(...resolved.map(m => m.maxOutputTokens || COMBO_DEFAULT_MAX_OUTPUT)),
    supportsImages: resolved.every(m => m.supportsImages),
    combo: true,
  }
}

/** 从存储里的组构建所有可发布的虚拟模型行。 */
export function buildGroupCatalog(
  raw: unknown,
  sources: ComboSources,
): ComboModelRow[] {
  const groups = normalizeGroups(raw)
  const rows: ComboModelRow[] = []
  for (const group of groups) {
    const row = buildGroupRow(group, groups, sources)
    if (row !== undefined) rows.push(row)
  }
  return rows
}
