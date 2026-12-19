/**
 * 防止「下一次写盘时静默抹掉用户数据」的两个小工具。
 *
 * 背景（兼容性审计时发现，2.7.x 起就存在）：各个 store 读到坏 JSON 时一律当成「什么都没有」，
 * 紧接着的一次保存就用一份几乎为空的新文件把它盖掉；aggregate.json 里注册表不认识的厂商 id、
 * 当前版本不认识的顶层字段，也会在下一次保存时被 normalize 丢掉。
 *
 * 单独成一个模块、只依赖 node:fs，是为了让 store.ts / doubao-store.ts / compat-migrate.ts
 * 都能用它而不形成循环引用。
 *
 * @module dsh-xdpool/data-guard
 */
import { copyFileSync, existsSync, readFileSync, unlinkSync } from 'node:fs'

/**
 * 覆盖一个 JSON 文件之前调用：文件在、内容非空、却不是合法 JSON 时，原样另存为
 * `<path>.unreadable-<毫秒时间戳>`，返回另存的路径。
 *
 * 文件不存在、是合法 JSON、或是空文件时什么都不做，返回 undefined。永不抛错。
 * 同一毫秒重复调用不会覆盖已有的另存文件。
 */
export function preserveUnreadableJson(path: string, now: number = Date.now()): string | undefined {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
  if (text.trim() === '') return undefined
  try {
    JSON.parse(text)
    return undefined
  } catch {
    // 读不懂：往下另存。
  }
  const target = `${path}.unreadable-${String(now)}`
  try {
    if (!existsSync(target)) copyFileSync(path, target)
    return target
  } catch {
    return undefined
  }
}

export type JsonRescueResult = { ok: true; backupPath: string } | { ok: false; reason: string }

/**
 * 严格救援（R1b / F02）：把 path 原样复制为一份「不覆盖任何既有文件」的唯一副本，
 * 并验证副本与原件逐字节一致。任何失败（复制抛错、字节不一致、1000 次重名都避不开）
 * 都如实返回，调用方据此拒绝本次写入——不再静默吞错。
 *
 * 与 preserveUnreadableJson 的分工：doubao-store 等调用方继续使用尽力而为的
 * preserveUnreadableJson（契约不变）；聚合存储事务在写前用本函数，救援失败即失败。
 */
export function rescueUnreadableJson(path: string, now: number = Date.now()): JsonRescueResult {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const target = `${path}.unreadable-${String(now + attempt)}`
    if (existsSync(target)) continue
    try {
      copyFileSync(path, target)
    } catch (error) {
      return { ok: false, reason: `copy failed: ${(error as Error).message}` }
    }
    try {
      if (!readFileSync(path).equals(readFileSync(target))) {
        // 副本与原件不一致：删掉本次新建的坏副本（不是用户数据），如实失败。
        try { unlinkSync(target) } catch { /* 删除失败不掩盖字节不一致这一事实 */ }
        return { ok: false, reason: 'rescue copy differs from original' }
      }
      return { ok: true, backupPath: target }
    } catch (error) {
      return { ok: false, reason: `rescue verify failed: ${(error as Error).message}` }
    }
  }
  return { ok: false, reason: 'no free rescue filename after 1000 attempts' }
}

/** aggregate.json 里当前版本认识的顶层字段。 */
export const KNOWN_AGGREGATE_FIELDS: readonly string[] = ['version', 'enabled', 'providers', 'combos', 'groups', 'relay']

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 读磁盘上的 JSON 原文（不做任何 normalize）；不存在或读不懂时返回 undefined。永不抛错。
 */
export function readRawJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch {
    return undefined
  }
}

/**
 * 渠道账号文件写前保护（R5c 后续 · F02 同类）。
 *
 * 各渠道 store 的读取是容错的：读不到就当空表。于是「文件在但读不出来」时，下一次
 * 保存会用只剩新账号的表把整份文件盖掉。这里在写之前按磁盘状态放行或拒绝：
 *   - 不存在、空白：正常写入；
 *   - 合法 JSON：正常写入（调用方已在锁内读取并合并）；
 *   - 损坏：先用 {@link rescueUnreadableJson} 严格救援，成功才放行，失败即拒绝；
 *   - 读失败（EACCES 等）：直接拒绝，绝不当作不存在。
 * 原件在任何拒绝路径下逐字节不变。
 */
export function protectJsonFileBeforeWrite(path: string, label: string): void {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return
    throw new Error(`${label} 读取失败（${code ?? 'UNKNOWN'}），已拒绝写入以保护原件`)
  }
  if (text.trim() === '') return
  try {
    JSON.parse(text)
    return
  } catch {
    // 损坏：交给严格救援决定能否继续
  }
  const rescue = rescueUnreadableJson(path)
  if (!rescue.ok) {
    throw new Error(`${label} 原文损坏且救援失败，已拒绝写入以保护原件：${rescue.reason}`)
  }
}

/**
 * 把磁盘上那份 aggregate.json 里「当前版本不认识」的东西带进即将写入的文档。
 *
 * 两类：
 *   1. `providers` 下注册表里没有的厂商 id —— normalizeStore 读的时候会跳过它们，下一次
 *      保存就永久丢了那家的 API Key。注册表改名 / 下架一家厂商时就会发生。
 *   2. 不认识的顶层字段 —— 更新的版本写过、用户又降级回来时会遇到。
 *
 * 认识的字段一律以 `next` 为准（用户刚做的修改，包括删除），这里只补、不改。
 * 返回新对象，不修改入参。
 */
export function carryUnknownAggregateEntries(
  onDisk: unknown,
  next: Readonly<Record<string, unknown>>,
  isKnownProvider: (id: string) => boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...next }
  if (!isRecord(onDisk)) return out
  for (const [key, value] of Object.entries(onDisk)) {
    if (KNOWN_AGGREGATE_FIELDS.includes(key)) continue
    if (Object.hasOwn(out, key)) continue
    out[key] = value
  }
  const diskProviders = onDisk['providers']
  if (isRecord(diskProviders)) {
    const unknown = Object.entries(diskProviders).filter(([id]) => !isKnownProvider(id))
    if (unknown.length > 0) {
      const currentProviders = out['providers']
      const merged: Record<string, unknown> = isRecord(currentProviders) ? { ...currentProviders } : {}
      for (const [id, value] of unknown) {
        if (!Object.hasOwn(merged, id)) merged[id] = value
      }
      out['providers'] = merged
    }
  }
  return out
}
