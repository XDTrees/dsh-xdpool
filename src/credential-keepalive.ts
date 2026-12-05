/**
 * 渠道凭据保活调度器（阶段 A2-4）：到期前续期 + 错峰 + 指数退避。
 *
 * 抄自 magpie `plugin_keepalive.go`：
 * - 每个账号记 `expiresAt`，到期前 `leadMs` 才续，不提前骚扰上游；
 * - 每小时只处理有限个账号（错峰），避免几十个账号同一 IP 同时续期触发风控；
 * - 失败按 1→2→4→…→30 分钟指数退避，成功清零；
 * - 一次性（rotating）凭据由调用方标记 `rotating`，续期成功后由调用方写回，
 *   本模块不碰存储，也不把凭据放进任何日志。
 *
 * 这是纯调度逻辑，不绑定具体渠道、不碰 HTTP 路由、不接 UI；各渠道在 A4 接入。
 *
 * @module dsh-xdpool/credential-keepalive
 */

/** 一个需要保活的凭据条目。 */
export interface KeepaliveEntry {
  /** 稳定 id（日志与去重键，不是凭据本身）。 */
  id: string
  /** 凭据到期时间（epoch ms）；0 或缺失表示未知，未知视为需要探测。 */
  expiresAtMs?: number
  /** 一次性 refresh token：调用方据此决定要不要进备份，本模块只透传。 */
  rotating?: boolean
}

/** 调度器依赖：怎么续一个条目。 */
export interface KeepaliveDeps {
  /** 返回当前所有需要保活的条目。 */
  entries: () => readonly KeepaliveEntry[]
  /** 续期一个条目；返回新的到期时间，或抛出失败。 */
  renew: (entry: KeepaliveEntry) => Promise<number>
  /** 现在（可注入测试）。 */
  now?: () => number
  /** 日志（可选）。 */
  log?: (line: string) => void
}

export const DEFAULT_LEAD_MS = 5 * 60 * 1000
export const DEFAULT_MAX_PER_HOUR = 12
export const DEFAULT_MAX_BACKOFF_MS = 30 * 60 * 1000

/**
 * 指数退避：第 n 次失败后等多久（1,2,4,… 分钟，封顶 30 分钟）。
 */
export function backoffMs(failures: number, max = DEFAULT_MAX_BACKOFF_MS): number {
  if (failures <= 0) return 0
  return Math.min(max, 60_000 * 2 ** (failures - 1))
}

/**
 * 判断一个条目此刻是否该续期。
 * 到期时间未知（<=0）视为该续（宁可探测一次，也不要放着过期不知道）。
 */
export function isDue(entry: KeepaliveEntry, now: number, leadMs = DEFAULT_LEAD_MS): boolean {
  const exp = entry.expiresAtMs ?? 0
  return exp <= 0 || exp <= now + leadMs
}

/**
 * 一个纯函数式的保活规划器：给一批条目 + 当前失败次数 + 每小时额度，
 * 返回这一轮「该续哪些」。
 *
 * 排序保证最早到期的先续；超过每小时额度的留到下一小时（错峰）。
 */
export function planRenewals(
  entries: readonly KeepaliveEntry[],
  now: number,
  failures: ReadonlyMap<string, number>,
  retryAt: ReadonlyMap<string, number>,
  options: { leadMs?: number; maxPerHour?: number } = {},
): KeepaliveEntry[] {
  const lead = options.leadMs ?? DEFAULT_LEAD_MS
  const cap = options.maxPerHour ?? DEFAULT_MAX_PER_HOUR
  return entries
    .filter(entry => isDue(entry, now, lead))
    .filter(entry => (retryAt.get(entry.id) ?? 0) <= now)
    .sort((a, b) => (a.expiresAtMs ?? 0) - (b.expiresAtMs ?? 0))
    .slice(0, cap)
}

/**
 * 保活服务：由外部定时器（如 scheduler 的 60s tick）驱动 `tick()`。
 * 不自己 setInterval —— 生命周期交给宿主 ctx.effect 管理。
 */
export class CredentialKeepalive {
  private readonly failures = new Map<string, number>()
  private readonly retryAt = new Map<string, number>()
  private readonly leadMs: number
  private readonly maxPerHour: number

  constructor(private readonly deps: KeepaliveDeps, options: { leadMs?: number; maxPerHour?: number } = {}) {
    this.leadMs = options.leadMs ?? DEFAULT_LEAD_MS
    this.maxPerHour = options.maxPerHour ?? DEFAULT_MAX_PER_HOUR
  }

  /** 跑一轮：规划 + 逐个续期；单个失败不影响其它条目。 */
  async tick(): Promise<{ renewed: string[]; failed: string[] }> {
    const now = this.deps.now?.() ?? Date.now()
    const plan = planRenewals(this.deps.entries(), now, this.failures, this.retryAt, {
      leadMs: this.leadMs,
      maxPerHour: this.maxPerHour,
    })
    const renewed: string[] = []
    const failed: string[] = []
    for (const entry of plan) {
      try {
        await this.deps.renew(entry)
        this.failures.delete(entry.id)
        this.retryAt.delete(entry.id)
        renewed.push(entry.id)
      } catch (error: unknown) {
        const n = (this.failures.get(entry.id) ?? 0) + 1
        this.failures.set(entry.id, n)
        const wait = backoffMs(n)
        this.retryAt.set(entry.id, now + wait)
        failed.push(entry.id)
        this.deps.log?.(`keepalive ${entry.id}: 续期失败（第 ${n} 次），${Math.round(wait / 1000)}s 后重试: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { renewed, failed }
  }
}
