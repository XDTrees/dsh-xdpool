/**
 * 路由决策轨迹（实时视图）：最近若干次请求「怎么路由的」。
 *
 * shim 的 chain 执行已经记录了每次换成员的原因，但只写日志、前端拿不到
 * （见 shim.ts `noteSwitch` 的注释 "Logged, not returned"）。这里做一份
 * 进程内的环形缓冲：不落盘、不携带token、只留决策摘要，供 CreditDot 弹窗
 * 展示「最近一个请求是怎么路由的」。
 *
 * @module dsh-xdpool/routing-trace
 */

/** 一次成员切换/尝试。 */
export interface RouteStep {
  /** 成员模型 id（不携带任何凭据）。 */
  member: string
  /** 结果：served=最终命中，skipped=失败换下一个。 */
  outcome: 'served' | 'skipped'
  /** 失败类型（如 soft_rate / auth / session_dead），served 时无。 */
  kind?: string
  /** HTTP 状态码，served 时无。 */
  status?: number
}

/** 一次请求的路由决策。 */
export interface RouteDecision {
  /** 单调递增的序号，前端据此判断「有没有新的」。 */
  seq: number
  at: number
  /** 请求的模型 id（chain/group 的虚拟 id，或单模型）。 */
  model: string
  /** 最终命中的成员；没有成员成功时无。 */
  servedBy?: string
  steps: readonly RouteStep[]
}

const MAX_DECISIONS = 24
const buffer: RouteDecision[] = []
let seq = 0

/** 记录一次决策；只留摘要，绝不写凭据。 */
export function recordDecision(decision: Omit<RouteDecision, 'seq' | 'at'> & { at?: number }): RouteDecision {
  const full: RouteDecision = {
    ...decision,
    seq: ++seq,
    at: decision.at ?? Date.now(),
  }
  buffer.push(full)
  if (buffer.length > MAX_DECISIONS) buffer.shift()
  return full
}

/** 最近若干条，新的在前（前端直接渲染）。 */
export function recentDecisions(limit = 8): readonly RouteDecision[] {
  const n = Math.max(0, Math.min(MAX_DECISIONS, Math.floor(limit)))
  if (n === 0) return []
  return buffer.slice(-n).reverse()
}

/** 当前最新序号，供前端判断是否有新决策。 */
export function latestDecisionSeq(): number {
  return seq
}
