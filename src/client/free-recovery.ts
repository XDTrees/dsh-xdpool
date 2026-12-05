/**
 * 免费额度「从限流中恢复」的检测，纯函数、不碰 DOM、不发请求。
 *
 * 数据只来自账号池状态那一次 poll（`POOL_STATUS_PATH`）里的
 * `accounts[].modelCooldowns`：服务端把每条限流写成 `{ modelId, until }`（ISO 时间），
 * 到期后这一项会从列表里消失。把「上一轮的冷却集合」和「这一轮的冷却集合」一比，
 * 少了的那条就是刚恢复的免费额度。
 *
 * 为什么不直接复用 `free-catalog.ts` 的 `isFreeLane`：那个模块顺着
 * `free-upstream.ts` 引到了 `node:crypto` / `node:http`，而这里跑在浏览器里
 * （见 `tests/client-bundle-purity.test.ts`）。免费 id 的形状在两边保持一致：
 * `free:` 前缀，或 `baseModelId` 上的 `-free` / `_free` / `free-` 段。
 *
 * @module dsh-xdpool/client/free-recovery
 */

/** 一条仍在冷却中的免费模型。 */
export interface FreeCooldownEntry {
  readonly accountId: string
  readonly accountName: string
  readonly modelId: string
  readonly until: string
}

/**
 * 一次 poll 的冷却快照。
 *
 * `available` 单独记：模型额度消失这件事本身不够——账号如果整体限流 /
 * 凭据失效 / 被用户关掉，提示用户「切过去」只会把会话送到另一个死号上。
 */
export interface FreeCooldownSnapshot {
  readonly cooldowns: ReadonlyMap<string, FreeCooldownEntry>
  readonly available: ReadonlyMap<string, boolean>
}

/** 一条值得提示的恢复。 */
export interface FreeRecoveryNotice {
  readonly accountId: string
  readonly accountName: string
  readonly modelId: string
  readonly modelName: string
}

/** 复合键的分隔符：账号 id 和模型 id 都可能带各种标点，用一个控制字符不会撞。 */
const KEY_SEP = '\u0000'

/** `(账号, 模型)` 的唯一键。 */
export function cooldownKey(accountId: string, modelId: string): string {
  return `${accountId}${KEY_SEP}${modelId}`
}

/** 这个 id 是免费行的 id 吗（`free:xxx` / `xxx-free` / `xxx_free` …）。 */
export function isFreeModelId(modelId: string): boolean {
  const bare = modelId.replace(/\([^()]+\)\s*$/u, '').trim()
  if (bare.startsWith('free:')) return true
  // 与 free-catalog.ts 的 isFreeLane 同一条规则：free 是一个完整的 id 段。
  return /(?:^|[-_])free(?:$|[-_.])/u.test(bare)
}

/** 把冷却里的模型 id 写成能放在提示行上的名字。 */
export function freeModelName(modelId: string): string {
  const bare = modelId.replace(/\([^()]+\)\s*$/u, '').trim()
  const noPrefix = bare.startsWith('free:') ? bare.slice('free:'.length) : bare
  const name = noPrefix.replace(/(?:^|[-_])free(?:$|[-_.])/u, '').replace(/[-_.]+/gu, ' ').trim()
  return name === '' ? modelId : name
}

/**
 * 从状态响应里挑出「此刻仍在冷却」的免费模型。
 *
 * 只认 `modelId` 是免费行、且 `until` 还没过的条目；无效时间直接跳过，
 * 一条坏数据不该触发一条假提示。账号可用性按当前这一轮的状态记下来。
 */
export function freeCooldownSnapshotOf(
  status: Record<string, unknown> | undefined,
  now: number,
): FreeCooldownSnapshot {
  const cooldowns = new Map<string, FreeCooldownEntry>()
  const available = new Map<string, boolean>()
  if (status === undefined) return { cooldowns, available }
  const accounts = status['accounts']
  if (!Array.isArray(accounts)) return { cooldowns, available }
  for (const raw of accounts) {
    if (raw === null || typeof raw !== 'object') continue
    const row = raw as Record<string, unknown>
    const id = typeof row['id'] === 'string' ? row['id'] : ''
    if (id === '') continue
    const label = typeof row['label'] === 'string' ? row['label'] : ''
    const nickname = typeof row['nickname'] === 'string' ? row['nickname'] : ''
    const accountName = (label || nickname || id).trim() || id
    // 整体限流 / 凭据失效 / 用户关掉的号都不算可用：恢复提示要能真的切过去。
    available.set(id, row['cooling'] !== true && row['credentialDead'] !== true && row['disabled'] !== true)
    const list = row['modelCooldowns']
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (item === null || typeof item !== 'object') continue
      const entry = item as Record<string, unknown>
      const modelId = typeof entry['modelId'] === 'string' ? entry['modelId'] : ''
      const until = typeof entry['until'] === 'string' ? entry['until'] : ''
      if (modelId === '' || until === '' || !isFreeModelId(modelId)) continue
      const at = Date.parse(until)
      if (!Number.isFinite(at) || at <= now) continue
      cooldowns.set(cooldownKey(id, modelId), { accountId: id, accountName, modelId, until })
    }
  }
  return { cooldowns, available }
}

/**
 * 上一轮在冷却、这一轮不在了，而且账号现在可用的免费模型 —— 就是「刚恢复」。
 *
 * 每个账号最多给一条：十几个模型同时解锁时提示一条就够了，刷屏只会把那条
 * 真正能点的「切换」挤下去。调用方再做 30 秒节流，避免同一条反复弹。
 */
export function detectFreeRecoveries(
  before: FreeCooldownSnapshot,
  after: FreeCooldownSnapshot,
): FreeRecoveryNotice[] {
  const found: FreeRecoveryNotice[] = []
  const seen = new Set<string>()
  for (const [key, entry] of before.cooldowns) {
    if (after.cooldowns.has(key)) continue
    if (after.available.get(entry.accountId) !== true) continue
    if (seen.has(entry.accountId)) continue
    seen.add(entry.accountId)
    found.push({
      accountId: entry.accountId,
      accountName: entry.accountName,
      modelId: entry.modelId,
      modelName: freeModelName(entry.modelId),
    })
  }
  return found.sort((a, b) => a.accountId.localeCompare(b.accountId))
}
