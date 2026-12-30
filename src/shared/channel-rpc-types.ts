/**
 * Pure RPC wire types shared by channel pack backend and browser client.
 * Kept free of runtime/Node imports so `tsconfig.client.json` (`types: []`) can
 * import these shapes without pulling `src/channels.ts` and its Node dependencies.
 */

export interface ChannelRpcEnvelope {
  ok: boolean
  value?: unknown
  error?: { code?: string; message?: string }
}
/** `account.create` → the account being created and where to sign in. */
export interface ChannelAccountCreated {
  accountId: string
  loginUrl: string
}
/** `login.poll` → whether the login finished. */
export interface ChannelLoginPoll {
  done: boolean
  success?: boolean
  error?: string
}
/** `account.list` → one connected account. */
export interface ChannelAccount {
  id: string
  provider: string
  nickname?: string
  label?: string
  enabled?: boolean
  /**
   * When the credential runs out, in epoch milliseconds; absent when the
   * vendor does not publish an expiry or the login never finished.
   *
   * The two are not the same and are not merged here: a placeholder row
   * (nickname still the generated id) and a completed login can both exist in
   * the pack's list, and only the difference in this field tells them apart.
   */
  expiresAt?: number
  /** Whether the pack can renew this credential without a new login. */
  refreshable?: boolean
  /**
   * When the pack wrote this row, in epoch milliseconds.
   *
   * The one field that can answer "which channel did I add most recently" without
   * guessing: the pack stamps it at `account.create` and keeps it through the
   * rename that a completed login performs. Absent for a row the pack synthesised
   * from a credential it found on disk with no pool entry (that path writes
   * `createdAt: 0`), which is why the readers treat a missing or zero stamp as
   * "unknown" rather than as "very old".
   */
  createdAt?: number
  /**
   * Remaining credits as the status bridge reports them, when present.
   *
   * Shape matches the status route { total, used, remaining, unit }; duck-typed
   * here (see where it is consumed) because a channel pack does not publish
   * credits at all and the card must still render those accounts.
   */
  credits?: { total?: number; used?: number; remaining?: number; unit?: string }
  /**
   * 这个账号的登录态已被上游拒绝（`credentialDead`）。
   *
   * 池文档里一直有这个字段，但 lane 的账号行以前没把它带过来，于是卡片只能看
   * 到「启用中」——徽标是绿的「正常」，积分却是 0，用户无从判断该重登。
   * 现在由 `readLaneAccounts` 原样透传；缺省表示「没有这个标记」，不是「正常」。
   */
  credentialDead?: boolean
  /**
   * 为什么被判失效（`revoked` / `expired` / `gateway_rejected`），见 status 文档。
   *
   * 卡片据此区分「需重新授权」和「已过期」；缺省表示后端没给原因，按「登录失效」讲。
   */
  credentialDeadReason?: 'revoked' | 'expired' | 'gateway_rejected'
  /**
   * 上一次读余额失败时的脱敏分类（见 `credential-errors.ts`）。
   *
   * 界面用它决定是「登录失效」还是「查询失败，稍后重试」，不读长文案。
   */
  creditsErrorKind?: string
  /**
   * 这个账号是不是账号池的首选。
   *
   * 首选是**整个池**的属性（下一次请求优先用它），不是某个渠道的 ——
   * 后端把它放在 `/dsh-xdpool/accounts/preferred` 上。
   * `account.list` 回来时会带上这个标记。
   */
  preferred?: boolean
}
