/**
 * 路由组：数据模型 + 成员解析 + 策略（阶段 B2/B3，纯函数）。
 *
 * 把 magpie 的「组是虚拟模型」语义落成可移植的纯逻辑：
 * - 组对外 id 是 `group/<id>`，成员是有序的模型 id 串；
 * - 成员可以是 `provider/model[:effort][#account]` 或嵌套 `group/<id>`；
 * - 策略只给一个「席位列表」排序，不直接选模型 —— 便于替换与 fail-open。
 *
 * 本模块不读写文件、不发请求、不碰 UI。存储与网关接线在 B4。
 *
 * @module dsh-xdpool/group-routing
 */

/** 组虚拟模型前缀。 */
export const GROUP_PREFIX = 'group:'
/** magpie 对外写法 group/<id> 里的斜杠形式，解析时都认。 */
export const GROUP_SLASH = 'group/'

/** 可插拔策略名。smart=额度优先（最早过期先用），ordered=按成员顺序。 */
export const GROUP_STRATEGIES = ['smart', 'ordered', 'round-robin', 'cheapest', 'free-first'] as const
export type GroupStrategy = (typeof GROUP_STRATEGIES)[number]

/** 一个路由组的落盘结构。 */
export interface GroupSetting {
  /** 稳定 id；对外虚拟模型是 `group:<id>`。 */
  id: string
  name: string
  note?: string
  /** 有序成员串：`provider/model[:effort][#account]` 或 `group:<id>`。 */
  members: readonly string[]
  /** 策略；缺省 smart。 */
  strategy?: GroupStrategy
  /** 关掉的成员（保留位置），便于 A/B。 */
  off?: readonly string[]
  /** 手动模式当前指定的成员。 */
  pick?: string
  /** 整组开关；显式 false 才关。 */
  enabled?: boolean
  /** 自动发现组：保存改动即接管（Seen/Hidden 语义留给 B4 存储层）。 */
  auto?: boolean
  /** 用户删掉的自动组。 */
  hidden?: boolean
  /** 接管时见过的成员，用于增量合并新来的 provider。 */
  seen?: readonly string[]
}

/** 解析后的成员。 */
export interface GroupMember {
  /** 原始成员串。 */
  id: string
  /** 模型 id（去掉 #account、:effort）。 */
  modelId: string
  /** 推理档位，如 low/high。 */
  effort?: string
  /** 限定账号。 */
  account?: string
  /** 嵌套组引用（成员是 group:*）。 */
  nestedGroup?: string
}

/** 解析一个成员串。 */
export function parseGroupMember(raw: string): GroupMember | undefined {
  const id = raw.trim()
  if (id === '') return undefined
  if (id.startsWith(GROUP_SLASH) || id.startsWith(GROUP_PREFIX)) {
    const nested = id.slice(id.startsWith(GROUP_SLASH) ? GROUP_SLASH.length : GROUP_PREFIX.length).trim()
    return nested === '' ? undefined : { id, modelId: id, nestedGroup: nested }
  }
  // account 后缀：provider/model#account
  const hash = id.indexOf('#')
  const withoutAccount = hash >= 0 ? id.slice(0, hash) : id
  const account = hash >= 0 ? id.slice(hash + 1).trim() : undefined
  // effort 后缀：最后一段冒号后的短词（模型 id 本身可能含冒号，如 channel:model，
  // 所以只在最后一段是已知 effort 词形时才当档位）。
  let modelId = withoutAccount
  let effort: string | undefined
  const colon = withoutAccount.lastIndexOf(':')
  if (colon > 0) {
    const tail = withoutAccount.slice(colon + 1)
    if (/^(low|medium|mid|high|xhigh|minimal)$/iu.test(tail)) {
      modelId = withoutAccount.slice(0, colon)
      effort = tail.toLowerCase()
    }
  }
  if (modelId === '') return undefined
  return {
    id,
    modelId,
    ...effort === undefined ? {} : { effort },
    ...account === undefined || account === '' ? {} : { account },
  }
}

/** 规范化一组配置：去空、去重、修正类型。损坏字段一律取安全默认值。 */
export function normalizeGroup(raw: unknown): GroupSetting | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const id = typeof record['id'] === 'string' ? record['id'].trim() : ''
  if (id === '') return undefined
  const members = Array.isArray(record['members'])
    ? [...new Set(record['members']
        .filter((m): m is string => typeof m === 'string' && m.trim() !== '')
        .map(m => m.trim()))]
    : []
  const rawStrategy = record['strategy']
  const strategy: GroupStrategy | undefined = typeof rawStrategy === 'string'
    && (GROUP_STRATEGIES as readonly string[]).includes(rawStrategy)
    ? rawStrategy as GroupStrategy
    : undefined
  const cleanList = (v: unknown): readonly string[] | undefined =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined
  const off = cleanList(record['off'])
  const seen = cleanList(record['seen'])
  return {
    id,
    name: typeof record['name'] === 'string' && record['name'].trim() !== '' ? record['name'].trim() : id,
    members,
    ...strategy === undefined ? {} : { strategy },
    ...off === undefined ? {} : { off },
    ...typeof record['pick'] === 'string' ? { pick: record['pick'] } : {},
    ...typeof record['enabled'] === 'boolean' ? { enabled: record['enabled'] } : {},
    ...typeof record['auto'] === 'boolean' ? { auto: record['auto'] } : {},
    ...typeof record['hidden'] === 'boolean' ? { hidden: record['hidden'] } : {},
    ...seen === undefined ? {} : { seen },
    ...typeof record['note'] === 'string' ? { note: record['note'] } : {},
  }
}

/** 规范化一组组的数组。 */
export function normalizeGroups(raw: unknown): GroupSetting[] {
  if (!Array.isArray(raw)) return []
  const out: GroupSetting[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const group = normalizeGroup(item)
    if (group === undefined || seen.has(group.id)) continue
    seen.add(group.id)
    out.push(group)
  }
  return out
}

/**
 * 校验一个组：拒绝环、拒绝全 off、拒绝空成员。
 * 返回可用的错误信息（中文），没有问题时返回 undefined。
 */
export function validateGroup(group: GroupSetting, all: readonly GroupSetting[]): string | undefined {
  if (group.members.length === 0) return '路由组至少要有一个成员。'
  const off = new Set(group.off ?? [])
  if (group.members.every(m => off.has(m))) return '不能把所有成员都关掉，否则这个组没有可用成员。'
  // 嵌套环检测：沿 nestedGroup 引用走，回到起点就是环。
  const byId = new Map(all.map(g => [g.id, g]))
  const visit = (id: string, path: Set<string>): string | undefined => {
    if (path.has(id)) return `路由组之间存在循环引用：${[...path, id].join(' → ')}`
    const next = path.add(id)
    const g = byId.get(id)
    if (g === undefined) return undefined
    for (const member of g.members) {
      const parsed = parseGroupMember(member)
      if (parsed?.nestedGroup === undefined) continue
      const found = visit(parsed.nestedGroup, new Set(next))
      if (found !== undefined) return found
    }
    return undefined
  }
  return visit(group.id, new Set())
}

/**
 * 保存前的整表校验（R4d/R4e）。读取路径不受影响：已落盘的旧数据照常加载，
 * 只有新提交会被拒绝，被拒绝的提交不会覆盖原表。
 *
 * 规则（用户裁决）：
 *   - 每个组自身的规则见 {@link validateGroup}；
 *   - 引用的嵌套组必须存在；
 *   - 嵌套深度最多一层：被引用的组不能再引用别的组；
 *   - 被父组引用的组不能是停用或隐藏的。
 */
export function validateGroupSubmission(raw: unknown): { groups: GroupSetting[]; error?: undefined } | { groups: undefined; error: string } {
  const groups = normalizeGroups(raw)
  if (!Array.isArray(raw)) return { groups: undefined, error: 'expected {groups: [...]}' }
  const byId = new Map(groups.map(group => [group.id, group]))
  for (const group of groups) {
    const own = validateGroup(group, groups)
    if (own !== undefined) return { groups: undefined, error: `路由组 ${group.id}：${own}` }
    for (const member of group.members) {
      const nested = parseGroupMember(member)?.nestedGroup
      if (nested === undefined) continue
      const target = byId.get(nested)
      if (target === undefined) {
        return { groups: undefined, error: `路由组 ${group.id} 引用了不存在的路由组 ${nested}。` }
      }
      if (target.enabled === false || target.hidden === true) {
        return { groups: undefined, error: `路由组 ${group.id} 引用了已停用或隐藏的路由组 ${nested}，请先恢复该组或移除引用。` }
      }
      if (target.members.some(candidate => parseGroupMember(candidate)?.nestedGroup !== undefined)) {
        return { groups: undefined, error: `路由组 ${group.id} 引用的 ${nested} 又引用了其他路由组；路由组最多嵌套一层。` }
      }
    }
  }
  return { groups }
}

/** 组的对外虚拟模型 id。 */
export function groupModelId(group: GroupSetting): string {
  return `${GROUP_PREFIX}${group.id}`
}

/**
 * ── 策略层（阶段 B3）──
 *
 * 策略不直接选模型，只给「席位」排序。这样策略可插拔、可单测，且某个策略
 * 抛错时 fail-open（退回原序），不会让整条路由挂掉。
 */

/** 一个可排序的席位。字段按需填，策略只用它关心的那些。 */
export interface Seat {
  key: string
  /** 是否账号级候选（组展开后每个账号一个席位）。 */
  account?: boolean
  /** 已用额度（0..1，1=用尽）。 */
  used?: number
  /** 距离下次续期/过期的毫秒数，越小越该先用。 */
  renewsInMs?: number
  /** 价格（每百万 token），越小越便宜。 */
  cost?: number
  /** 是否免费额度。 */
  free?: boolean
  /** 上下文窗口，小窗口优先用掉。 */
  window?: number
  /** 权重（round-robin 用）。 */
  weight?: number
  /** 休息中/已用尽，排到最后。 */
  resting?: boolean
  spent?: boolean
}

/** 策略排序结果：席位下标的一个排列。 */
export interface Strategy {
  order: (seats: readonly Seat[]) => number[]
}

/** 恒等序（ordered / 兜底）。 */
export function identityOrder(seats: readonly Seat[]): number[] {
  return seats.map((_, i) => i)
}

/** smart：额度优先 —— 没用尽的按最早续期/过期排，用尽的沉底。 */
export function smartOrder(seats: readonly Seat[]): number[] {
  const idx = seats.map((_, i) => i)
  const tier = (s: Seat): number => {
    if (s.resting === true || s.spent === true || (s.used ?? 0) >= 1) return 2
    if ((s.used ?? 0) >= 0.9) return 1
    return 0
  }
  return idx.sort((a, b) => {
    const ta = tier(seats[a]!), tb = tier(seats[b]!)
    if (ta !== tb) return ta - tb
    const ra = seats[a]!.renewsInMs ?? Number.MAX_SAFE_INTEGER
    const rb = seats[b]!.renewsInMs ?? Number.MAX_SAFE_INTEGER
    if (ra !== rb) return ra - rb
    return (seats[a]!.used ?? 0) - (seats[b]!.used ?? 0)
  })
}

/** cheapest：价格升序，同价按窗口小的先用。 */
export function cheapestOrder(seats: readonly Seat[]): number[] {
  return seats.map((_, i) => i).sort((a, b) => {
    const ca = seats[a]!.cost ?? Number.MAX_SAFE_INTEGER
    const cb = seats[b]!.cost ?? Number.MAX_SAFE_INTEGER
    if (ca !== cb) return ca - cb
    return (seats[a]!.window ?? Number.MAX_SAFE_INTEGER) - (seats[b]!.window ?? Number.MAX_SAFE_INTEGER)
  })
}

/** free-first：免费且可用的优先，其后按 smart。 */
export function freeFirstOrder(seats: readonly Seat[]): number[] {
  return seats.map((_, i) => i).sort((a, b) => {
    const fa = seats[a]!.free === true && (seats[a]!.used ?? 0) < 1 ? 0 : 1
    const fb = seats[b]!.free === true && (seats[b]!.used ?? 0) < 1 ? 0 : 1
    if (fa !== fb) return fa - fb
    return smartOrder([seats[a]!, seats[b]!])[0] === 0 ? -1 : 1
  })
}

/** 内置策略表。 */
export const GROUP_STRATEGY_IMPL: Readonly<Record<GroupStrategy, Strategy>> = Object.freeze({
  smart: { order: smartOrder },
  ordered: { order: identityOrder },
  'round-robin': { order: identityOrder }, // 轮换状态由调用方的 cursor 决定，这里保持原序
  cheapest: { order: cheapestOrder },
  'free-first': { order: freeFirstOrder },
})

/**
 * 应用策略：返回排序后的席位。任何异常都 fail-open 回原序 ——
 * 一个坏策略不该让整条路由没有可用成员。
 */
export function applyGroupStrategy(
  strategy: GroupStrategy | undefined,
  seats: readonly Seat[],
): Seat[] {
  const impl = GROUP_STRATEGY_IMPL[strategy ?? 'smart']
  if (impl === undefined) return [...seats]
  try {
    const order = impl.order(seats)
    const valid = order.length === seats.length
      && new Set(order).size === seats.length
      && order.every(i => Number.isInteger(i) && i >= 0 && i < seats.length)
    if (!valid) return [...seats]
    return order.map(i => seats[i]!)
  } catch {
    return [...seats]
  }
}
