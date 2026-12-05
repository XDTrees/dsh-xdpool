/**
 * 登录引导偏好：要不要自动打开登录页面（阶段 A2-1）。
 *
 * 语义抄自 magpie：默认打开，只有显式 `false` 才算关闭 —— 缺文件、读失败、
 * 字段缺失、字符串 `'false'` 一律按「打开」处理。理由：一个只等回调却从不
 * 打开页面的登录，对用户来说就是「点了没反应然后超时」；把默认放关闭那侧
 * 会让所有不知道这个开关的用户都踩一次。
 *
 * 文件放在插件自己的数据目录，不放 localStorage：CLI 与卡片都可能读它，
 * 而且 Web origin 变了不该影响本机的登录行为。
 *
 * @module dsh-xdpool/login-preferences
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pluginDataDir } from './ignored.ts'

/** 偏好文件名。 */
export const LOGIN_PREFERENCES_FILE = 'login-preferences.json'

/** 进程内缓存：路径 → 偏好。写后即时更新，避免每次登录都读盘。 */
const cache = new Map<string, boolean>()

/** 偏好文件的绝对路径。 */
export function loginPreferencesPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(pluginDataDir(env), LOGIN_PREFERENCES_FILE)
}

/**
 * 从一段文件内容里读出「自动打开」偏好。
 * 只有 `autoOpen === false`（布尔）才是关；其它任何形状都是开。
 */
export function parseAutoOpen(body: unknown): boolean {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return true
  const value = (body as Record<string, unknown>)['autoOpen']
  return value !== false
}

/** 读偏好：带进程内缓存，读失败一律按「打开」。 */
export function autoOpenBrowser(env: NodeJS.ProcessEnv = process.env): boolean {
  const path = loginPreferencesPath(env)
  const hit = cache.get(path)
  if (hit !== undefined) return hit
  let value = true
  try {
    value = parseAutoOpen(JSON.parse(readFileSync(path, 'utf8')) as unknown)
  } catch {
    value = true
  }
  cache.set(path, value)
  return value
}

/**
 * 写偏好。目录建好 + 原子写（tmp + rename）+ 文件权限 0600。
 * 写成功后立刻更新缓存，让同进程内的下一次登录看到新值。
 */
export function setAutoOpenBrowser(value: boolean, env: NodeJS.ProcessEnv = process.env): void {
  const path = loginPreferencesPath(env)
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, `${JSON.stringify({ autoOpen: value }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, path)
  try { rmSync(tmp, { force: true }) } catch { /* tmp 已 rename 走，删不到无害 */ }
  cache.set(path, value)
}

/** 仅供测试：清空进程内缓存。 */
export function clearLoginPreferencesCache(): void {
  cache.clear()
}
