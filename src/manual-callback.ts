/**
 * 手动粘贴的 OAuth 回调地址：校验 + 一次性兑换闸门（阶段 A2-2）。
 *
 * 场景：用户在手机或另一台设备完成登录，浏览器跳回 `127.0.0.1:<port>` 失败
 * （端口被 Hyper-V/WSL 保留、在服务器/Docker 里、或根本跳不回来）。此时让用户
 * 把浏览器最后那条地址整条复制回来，由我们完成兑换。
 *
 * 语义抄自 magpie（`signin.go:pastedCallback/ownCallback`）：
 * - 只接受回环地址（127.0.0.1 / localhost / ::1），不接受任意 host；
 * - path / port / state 必须和发起时精确一致，防止把别的登录结果粘进来；
 * - claim 闸门：一轮登录只允许兑换一次，浏览器自动回调与手动粘贴谁先到谁生效，
 *   迟到的那一份被拒绝 —— 否则同一 code 会被用两次。
 *
 * 这是纯工具模块，不碰 HTTP 路由；路由与 UI 在 A3 接。
 *
 * @module dsh-xdpool/manual-callback
 */

/** 校验失败的可操作原因。前端据此给差异化文案。 */
export type CallbackReason =
  | 'empty'
  | 'not-a-url'
  | 'not-loopback'
  | 'wrong-path'
  | 'wrong-port'
  | 'wrong-state'
  | 'no-code'
  | 'expired'
  | 'already-claimed'

export interface CallbackCheck {
  ok: boolean
  reason?: CallbackReason
  /** 解析出的 code；仅 ok 时有。 */
  code?: string
}

/** 回环主机名集合。 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/**
 * 校验一条粘贴的回调地址。
 *
 * @param raw 用户粘贴的整条 URL
 * @param expected 发起登录时记下的期望值；缺失的项不校验（兼容没有 state 的渠道）
 */
export function checkManualCallback(
  raw: string,
  expected: { path?: string; port?: string; state?: string } = {},
): CallbackCheck {
  const text = raw.trim()
  if (text === '') return { ok: false, reason: 'empty' }

  let url: URL
  try {
    url = new URL(text)
  } catch {
    return { ok: false, reason: 'not-a-url' }
  }

  const host = url.hostname.replace(/^\[|\]$/gu, '')
  if (!LOOPBACK_HOSTS.has(host) && host !== '127.0.0.1') return { ok: false, reason: 'not-loopback' }

  if (expected.path !== undefined && url.pathname !== expected.path) {
    return { ok: false, reason: 'wrong-path' }
  }
  if (expected.port !== undefined && url.port !== expected.port && url.port !== '') {
    return { ok: false, reason: 'wrong-port' }
  }
  if (expected.state !== undefined && url.searchParams.get('state') !== expected.state) {
    return { ok: false, reason: 'wrong-state' }
  }

  const code = url.searchParams.get('code')
  if (code === null || code === '') return { ok: false, reason: 'no-code' }
  return { ok: true, code }
}

/** 把校验失败原因翻成一句用户能照做的中文。 */
export function callbackReasonText(reason: CallbackReason): string {
  switch (reason) {
    case 'empty':
      return '先把浏览器地址栏里那条完整链接复制过来。'
    case 'not-a-url':
      return '这不像一条完整的地址。请复制地址栏里以 http:// 或 https:// 开头的整条链接。'
    case 'not-loopback':
      return '这条地址的主机不是本机（127.0.0.1 / localhost）。请复制浏览器实际跳转到的那条本机地址。'
    case 'wrong-path':
      return '这条地址不是本次登录的回调地址。请回到跳转失败的那一页重新复制。'
    case 'wrong-port':
      return '这条地址的端口和本次登录不一致。请重新发起登录，再粘贴新的地址。'
    case 'wrong-state':
      return '这条地址属于另一次登录。请用本次登录页面跳出来的那条地址。'
    case 'no-code':
      return '这段地址里找不到授权码。如果只复制到了 ?code=… 的查询串，请把前面的地址一起带上。'
    case 'expired':
    case 'already-claimed':
      return '这份回调属于上一轮登录（已成功或已超时），本轮没有使用它。请重新点击「新建账号」发起登录。'
  }
}

/**
 * 一次性兑换闸门：一轮登录只让第一条回调通过。
 *
 * 浏览器自动回调与手动粘贴会竞速；先到的那条把闸门关上，迟到的被拒绝。
 * 这样同一 state 的 code 不会被兑换两次。
 */
export class CallbackClaim {
  private settled = false

  /** 尝试认领这条回调。成功返回 true；已经认领过返回 false。 */
  claim(): boolean {
    if (this.settled) return false
    this.settled = true
    return true
  }

  /** 本轮是否已经结算（成功或超时）。 */
  get isSettled(): boolean {
    return this.settled
  }
}
