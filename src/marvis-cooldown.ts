/**
 * 设备级 4100404 冷却。
 *
 * 上游的「请求被风控拦截」是**按设备**判的，不是按账号：同一台设备上任一账号撞上 4100404，
 * 继续换号重发只会把这段风控窗口拖得更长（magpie-marvis 0.2.61 `src/marvis/cooldown.mjs`
 * 的实测结论，2026-12-17）。所以这里把 4100404 从「单账号冷却几分钟后换下一个号」改成：
 *
 *   - 撞上 4100404 → 该设备进入冷却，初始 10 分钟，每再撞一次翻倍，上限 2 小时；
 *   - 冷却期内**所有共用这台设备的账号都不出网**（直接给出说明，不换号重试）；
 *   - 冷却**到期后 2 小时内**轮次（streak）仍保留：这段时间再撞风控继续翻倍，
 *     而不是重置回 10 分钟（依据 0.2.61 的 `prune()`，见 `MARVIS_DEVICE_STREAK_RETAIN_MS`）；
 *   - 该设备任意一次请求成功 → 清零退避计数；但只清「本轮请求发出前就已存在的版本」，
 *     冷却触发前在途的旧请求晚到成功不会误清新冷却（见 `epoch`）。
 *
 * 账号级的 `401` 跳过与软上限轮换仍由 `marvis-host-adapter.ts` 管，两边互不干扰。
 *
 * 边界（P2-5，明确不做）：状态只放在**进程内内存**，宿主重启清零、多进程不共享。0.2.61 会
 * 落到临时文件并加读-改-写；这里不引入跨进程文件锁，重启本身已是最强的「停止出网」。
 *
 * @module dsh-xdpool/marvis-cooldown
 */

/** 首次撞上 4100404 的冷却时长：10 分钟。 */
export const MARVIS_DEVICE_COOLDOWN_BASE_MS = 10 * 60_000

/** 指数退避的上限：2 小时。 */
export const MARVIS_DEVICE_COOLDOWN_MAX_MS = 2 * 60 * 60_000

/**
 * 冷却**到期后**退避轮次（streak）的保留窗口。
 *
 * 依据 0.2.61 `cooldown.mjs` 的 `prune()`：risk 记录要等到 `until + MAX_RISK_COOLDOWN_MS`
 * （2 小时）之后才删除 —— 也就是「冷却结束后 2 小时内再撞风控」继续翻倍（10m → 20m），
 * 而不是重置回 10 分钟。超过这个窗口仍没有任何新请求，才把轮次归零。
 */
export const MARVIS_DEVICE_STREAK_RETAIN_MS = MARVIS_DEVICE_COOLDOWN_MAX_MS

interface DeviceCoolEntry {
  /** epoch ms；到期后可以重新出网（但 streak 仍保留，见上）。 */
  until: number
  /** 连续撞上 4100404 的次数（成功后清零）。 */
  streak: number
  /**
   * 单调递增的冷却版本号，每记一次风控 +1。
   *
   * 请求发出前采集它，成功时只有「当前版本 == 采集版本」才允许清理。这样「冷却触发前就
   * 在途」的旧请求晚到成功时，不会把刚建立的冷却/退避清掉 —— 用时间戳判断会在同一毫秒
   * 边界上失效，序号不会。
   */
  epoch: number
}

const deviceCooldowns = new Map<string, DeviceCoolEntry>()

/** 全局单调序号；只在记风控时自增。 */
let deviceEpochSeq = 0

/** 到期且过了保留窗口才真正删除；到期但仍在窗口内只解除阻塞、保留 streak。 */
function pruneDeviceCooldown(deviceKey: string, entry: DeviceCoolEntry, nowMs: number): void {
  if (entry.until + MARVIS_DEVICE_STREAK_RETAIN_MS <= nowMs) deviceCooldowns.delete(deviceKey)
}

/**
 * 冷却键：优先设备号（guid），没有时退回 openid。
 *
 * 上游按设备判，所以同一台机器上的多个账号必须共享一个键；只有账号连 guid 都没有时才按账号
 * 分开记，至少不会把无关账号一起关掉。
 */
export function marvisDeviceKey(account: { guid?: string; openid?: string }): string {
  const guid = typeof account.guid === 'string' ? account.guid.trim() : ''
  if (guid !== '') return `guid:${guid.toLowerCase()}`
  const openid = typeof account.openid === 'string' ? account.openid.trim() : ''
  return openid === '' ? '' : `openid:${openid}`
}

/** 第 `streak` 次连续风控对应的冷却时长：10m → 20m → 40m → … → 2h。 */
export function marvisDeviceBackoffMs(streak: number): number {
  const rounds = Math.max(1, Math.trunc(streak)) - 1
  // 2^20 已经远超上限，先夹住再乘，避免位移溢出。
  const factor = 2 ** Math.min(rounds, 20)
  return Math.min(MARVIS_DEVICE_COOLDOWN_BASE_MS * factor, MARVIS_DEVICE_COOLDOWN_MAX_MS)
}

/** 这台设备还要冷却多少毫秒；0 表示可以出网（streak 仍可能在保留窗口内）。 */
export function marvisDeviceCooldownRemaining(deviceKey: string, nowMs: number = Date.now()): number {
  if (deviceKey === '') return 0
  const entry = deviceCooldowns.get(deviceKey)
  if (entry === undefined) return 0
  pruneDeviceCooldown(deviceKey, entry, nowMs)
  if (entry.until > nowMs) return entry.until - nowMs
  return 0
}

/**
 * 当前冷却版本号（请求发出前采集）。
 *
 * 没有记录时返回全局序号：之后任何一次 `noteMarvisDeviceCooldown()` 都会让序号变大，
 * 因此迟到的成功一定对不上，清不掉新冷却。
 */
export function marvisDeviceCooldownEpoch(deviceKey: string): number {
  if (deviceKey === '') return 0
  return deviceCooldowns.get(deviceKey)?.epoch ?? deviceEpochSeq
}

/**
 * 记一次 4100404：退避加一档，返回本次生效的冷却时长。
 *
 * 已经在冷却中又撞上（例如另一个账号刚好打到同一个窗口）也照样加倍 —— 上游只会更严。
 */
export function noteMarvisDeviceCooldown(deviceKey: string, nowMs: number = Date.now()): number {
  if (deviceKey === '') return 0
  const prev = deviceCooldowns.get(deviceKey)
  if (prev !== undefined) pruneDeviceCooldown(deviceKey, prev, nowMs)
  const kept = deviceCooldowns.get(deviceKey)
  const streak = (kept?.streak ?? 0) + 1
  const duration = marvisDeviceBackoffMs(streak)
  deviceEpochSeq += 1
  deviceCooldowns.set(deviceKey, { until: nowMs + duration, streak, epoch: deviceEpochSeq })
  return duration
}

/**
 * 一次成功请求：这台设备的退避归零。
 *
 * `epoch` 是本轮请求**发出前**采集的版本号。冷却触发前就已在途的旧请求晚到成功时，
 * 它的 epoch 一定落后于当前记录，于是这里什么都不做 —— 新冷却和新轮次都保留。
 */
export function clearMarvisDeviceCooldown(deviceKey: string, epoch?: number): void {
  if (deviceKey === '') return
  const entry = deviceCooldowns.get(deviceKey)
  if (entry === undefined) return
  if (epoch !== undefined && entry.epoch !== epoch) return
  deviceCooldowns.delete(deviceKey)
}

/** 诊断用：当前这台设备的连续风控次数（保留窗口内仍可见）。 */
export function marvisDeviceRiskStreak(deviceKey: string, nowMs: number = Date.now()): number {
  if (deviceKey === '') return 0
  const entry = deviceCooldowns.get(deviceKey)
  if (entry === undefined) return 0
  pruneDeviceCooldown(deviceKey, entry, nowMs)
  return deviceCooldowns.get(deviceKey)?.streak ?? 0
}

/** 单测用：清空所有设备冷却状态。 */
export function resetMarvisDeviceCooldownsForTest(): void {
  deviceCooldowns.clear()
  deviceEpochSeq = 0
}
