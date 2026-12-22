/**
 * 设备级 4100404 冷却。
 *
 * 上游的「请求被风控拦截」是**按设备**判的，不是按账号：同一台设备上任一账号撞上 4100404，
 * 继续换号重发只会把这段风控窗口拖得更长（magpie-marvis 0.2.61 `src/marvis/cooldown.mjs`
 * 的实测结论，2026-12-17）。所以这里把 4100404 从「单账号冷却几分钟后换下一个号」改成：
 *
 *   - 撞上 4100404 → 该设备进入冷却，初始 10 分钟，每再撞一次翻倍，上限 2 小时；
 *   - 冷却期内**所有共用这台设备的账号都不出网**（直接给出说明，不换号重试）；
 *   - 该设备任意一次请求成功 → 清零退避计数。
 *
 * 账号级的 `401` 跳过与软上限轮换仍由 `marvis-host-adapter.ts` 管，两边互不干扰。
 *
 * 状态只放在进程内：宿主重启后冷却清零。0.2.61 会把它落到临时文件里跨进程保留；这里先按最小
 * 改动实现内存版 —— 重启本身已经是最强的「停止出网」，不会因为丢了文件而反复打上游。
 *
 * @module dsh-xdpool/marvis-cooldown
 */

/** 首次撞上 4100404 的冷却时长：10 分钟。 */
export const MARVIS_DEVICE_COOLDOWN_BASE_MS = 10 * 60_000

/** 指数退避的上限：2 小时。 */
export const MARVIS_DEVICE_COOLDOWN_MAX_MS = 2 * 60 * 60_000

interface DeviceCoolEntry {
  /** epoch ms；到期后可以重新出网。 */
  until: number
  /** 连续撞上 4100404 的次数（成功后清零）。 */
  streak: number
}

const deviceCooldowns = new Map<string, DeviceCoolEntry>()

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

/** 这台设备还要冷却多少毫秒；0 表示可以出网。 */
export function marvisDeviceCooldownRemaining(deviceKey: string, nowMs: number = Date.now()): number {
  if (deviceKey === '') return 0
  const entry = deviceCooldowns.get(deviceKey)
  if (entry === undefined) return 0
  const remaining = entry.until - nowMs
  if (remaining <= 0) {
    deviceCooldowns.delete(deviceKey)
    return 0
  }
  return remaining
}

/**
 * 记一次 4100404：退避加一档，返回本次生效的冷却时长。
 *
 * 已经在冷却中又撞上（例如另一个进程/账号刚好打到同一个窗口）也照样加倍 —— 上游只会更严。
 */
export function noteMarvisDeviceCooldown(deviceKey: string, nowMs: number = Date.now()): number {
  if (deviceKey === '') return 0
  const prev = deviceCooldowns.get(deviceKey)
  const streak = (prev?.streak ?? 0) + 1
  const duration = marvisDeviceBackoffMs(streak)
  const until = nowMs + duration
  deviceCooldowns.set(deviceKey, { until, streak })
  return duration
}

/** 一次成功请求：这台设备的退避归零。 */
export function clearMarvisDeviceCooldown(deviceKey: string): void {
  if (deviceKey === '') return
  deviceCooldowns.delete(deviceKey)
}

/** 诊断用：当前这台设备的连续风控次数（不在冷却中时为 0）。 */
export function marvisDeviceRiskStreak(deviceKey: string): number {
  if (deviceKey === '') return 0
  return deviceCooldowns.get(deviceKey)?.streak ?? 0
}

/** 单测用：清空所有设备冷却状态。 */
export function resetMarvisDeviceCooldownsForTest(): void {
  deviceCooldowns.clear()
}
