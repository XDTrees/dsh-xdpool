/**
 * 「已移出的账号」区块：把账号放回池子的唯一入口。
 *
 * WHY THIS EXISTS
 *
 * 「移出池子」是账号池里唯一不可见的操作：账号卡一消失，卡片上就再没有它的
 * 位置。3.x 的账号池页替换了 2.x 的 `AccountBlock`，顺手把「已移出」清单也
 * 丢了 —— 于是 #287 的反馈是「移出之后就没法再加回来」。后端其实一直把这份
 * 清单放在 `/dsh-xdpool/accounts/status` 的 `ignored` 字段里，`ignored` /
 * `unignore` 两条路由也早就有了；缺的只是页面。
 *
 * WHERE IT SITS
 *
 * 它在账号池页的 `.mbody` 里追加一个 `section.sec`，和「账号」「模型」平行的
 * 第三块：`AGENTS.md` 要求新内容复用设计稿已有的类名，所以这里只用
 * `.sec` / `.sec-head` / `.sec-title` / `.sec-n` / `.hint` / `.accts` /
 * `.acct` / `.acct-head` / `.acct-name` / `.acct-more` / `.tiny`，以及 3.x
 * 账号卡自己的 `.ic-acct-state` 状态胶囊。没有一个新的布局类名，也不碰
 * `design-css.ts`（那一份是提取产物）。
 *
 * MOBILE
 *
 * `.accts.ic-accts` 的列宽由设计稿的 `.app[data-w]` 规则接管：手机档是
 * `minmax(0,1fr)` 单列，中/窄档 240px 起，宽档 300px 起。卡片内部只有
 * 「名字 + 状态 + 一个按钮」，名字 `min-width:0` + 省略号，按钮 `flex:none`，
 * 所以 390px 下不会挤成两行或溢出。
 *
 * @module dsh-xdpool/client/ignored-accounts
 */
import type { ReactElement } from 'react'
import {
  POOL_ACCOUNT_IGNORE_PATH,
  POOL_ACCOUNT_PURGE_PATH,
  type PoolWebIgnoredAccount,
} from '../status-paths.ts'

/** 和账号卡同一套翻译签名：键由调用方注入，这里只取字符串。 */
type Translate = (key: never, params?: Record<string, unknown>) => string

/** 一条「已移出」记录来自哪条 lane；缺省表示老清单没记过。 */
export type IgnoredRegion = 'cn' | 'global'

/**
 * 只留这条 lane 自己的移除记录。
 *
 * 老文件里没有 `region`：那种记录不知道该属于哪条 lane，两条都显示 ——
 * 藏起来会让用户找不到恢复入口，这比多显示一条更糟。
 */
export function ignoredRowsForRegion(
  rows: readonly PoolWebIgnoredAccount[] | undefined,
  region: IgnoredRegion | undefined,
): readonly PoolWebIgnoredAccount[] {
  if (!Array.isArray(rows)) return []
  /**
   * 墓碑行（`purgedAt`）不再展示。
   *
   * 它们仍然留在 `ignored.json` 里 —— 那是「下次扫描不要再读回来」这条规则本身，
   * 删掉记录等于解除封禁。它们只是不再是"可以恢复的东西"：凭据已经不在本机，
   * 再给一颗「恢复」按钮只会换来一句"重新登录"。要撤销，走 CLI 的 `unpurge`。
   */
  const visible = rows.filter(row => row.purgedAt === undefined)
  if (region === undefined) return visible
  return visible.filter(row => row.region === undefined || row.region === region)
}

/**
 * 「今天 / 昨天 / N 天前」。
 *
 * 只给相对时间，不印绝对时间：这张卡回答的是「我刚移除的那个还在不在」，
 * 不是审计日志。时间戳缺失或坏掉时说实话，不假装「今天」。
 */
export function ignoredAgeText(iso: string | undefined, now: number = Date.now()): string {
  if (typeof iso !== 'string' || iso.trim() === '') return '移出时间未知'
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return '移出时间未知'
  const days = Math.floor((now - at) / 86_400_000)
  if (days <= 0) return '今天移出'
  if (days === 1) return '昨天移出'
  if (days < 30) return `${String(days)} 天前移出`
  const months = Math.floor(days / 30)
  return `${String(months)} 个月前移出`
}

/**
 * 恢复一条记录的结果。
 *
 * `restored` 是后端扫描后的真实答案，不是「HTTP 200」的同义词：忽略清单里删掉
 * 一条记录、账号池里却没有这个账号，同样是一次失败（#287）。
 */
export type RestoreIgnoredResult =
  | { ok: true; restored: boolean }
  | { ok: false; message: string }

/** 「彻底删除」的结果：`note` 是后端给出的、可以直接给用户看的那句话。 */
export type PurgeIgnoredResult =
  | { ok: true; note: string; unresolved: readonly string[] }
  | { ok: false; message: string }

/**
 * 彻底删除一条「已移出」记录：清本机凭据，留墓碑。
 *
 * 与 {@link restoreIgnoredAccount} 共用同一套判断：空 id 在发请求前就拒掉，
 * 非 2xx 把后端原话透出来。多出来的是 `unresolved` —— 有文件没能确认归属时，
 * 界面必须说清"这些没动过"，而不是笼统地报一句"已删除"。
 */
export async function purgeIgnoredAccountRequest(
  accountId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PurgeIgnoredResult> {
  if (typeof accountId !== 'string' || accountId.trim() === '') {
    return { ok: false, message: '账号身份缺失，已拒绝删除' }
  }
  try {
    const response = await fetchImpl(POOL_ACCOUNT_PURGE_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountId }),
    })
    const body = await response.json().catch(() => undefined) as
      | { ok?: unknown; purged?: unknown; note?: unknown; unresolved?: unknown; error?: unknown }
      | undefined
    if (!response.ok || body?.ok === false || body?.purged !== true) {
      return {
        ok: false,
        message: typeof body?.error === 'string' && body.error !== ''
          ? body.error
          : `HTTP ${String(response.status)}`,
      }
    }
    const unresolved = Array.isArray(body.unresolved)
      ? body.unresolved.filter((file): file is string => typeof file === 'string')
      : []
    return {
      ok: true,
      note: typeof body.note === 'string' && body.note !== ''
        ? body.note
        : '已从本地彻底移除；如需撤销服务端登录态，请在官方 WorkBuddy 客户端退出登录。',
      unresolved,
    }
  } catch (cause: unknown) {
    return { ok: false, message: cause instanceof Error ? cause.message : String(cause) }
  }
}

/**
 * 把一条「已移出」记录放回池子。
 *
 * 走插件自己的 `POST /dsh-xdpool/accounts/ignored`（`ignored: false`）：
 * 和 CLI 的 `unignore` 写同一个文件，所以卡片恢复完，终端里 `ignored` 也立刻
 * 少一条。空 id 在发请求前就拒掉 —— 后端把空串当作非法 payload 返回 400，
 * 让用户看到一句「HTTP 400」不如直接说身份缺失。
 */
export async function restoreIgnoredAccount(
  accountId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RestoreIgnoredResult> {
  if (typeof accountId !== 'string' || accountId.trim() === '') {
    return { ok: false, message: '账号身份缺失，已拒绝恢复' }
  }
  try {
    const response = await fetchImpl(POOL_ACCOUNT_IGNORE_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountId, ignored: false }),
    })
    const body = await response.json().catch(() => undefined) as
      | { ok?: unknown; restored?: unknown; error?: unknown }
      | undefined
    if (!response.ok) {
      return {
        ok: false,
        message: typeof body?.error === 'string' && body.error !== ''
          ? body.error
          : `HTTP ${String(response.status)}`,
      }
    }
    // A route that answers 200 while saying the account did not come back is a
    // failure, not a success. An older route omits `restored`; treat that as
    // unknown-but-successful for compatibility.
    if (body?.ok === false || body?.restored === false) {
      return {
        ok: false,
        message: typeof body?.error === 'string' && body.error !== ''
          ? body.error
          : '账号已从忽略清单移除，但重新扫描后仍未回到账号池；请重新登录或重新导入。',
      }
    }
    return { ok: true, restored: body?.restored !== false }
  } catch (cause: unknown) {
    return { ok: false, message: cause instanceof Error ? cause.message : String(cause) }
  }
}

/**
 * 「已移出的账号」区块。
 *
 * 没有记录时整块不画：空区块会让人以为这个渠道本来就没有账号，而真实原因
 * 只是「没人被移除过」。恢复按钮只禁用正在恢复的那一行，其它行还能点。
 */
export function IgnoredAccountsPanel({
  rows,
  busyId,
  armedId,
  purgingId,
  onRestore,
  onPurge,
  t,
}: {
  rows: readonly PoolWebIgnoredAccount[]
  /**
   * 正在恢复的账号 id；同一时间只允许一条。
   *
   * 一条在飞时其它行也一起禁用：后端是读改写同一个文件，两条并发恢复会互相
   * 覆盖对方的清单。按钮只在「正在恢复的这一行」显示「恢复中」，其余行只是
   * 点了没反应，所以禁用态必须让用户看得出来。
   */
  busyId?: string | undefined
  /**
   * 已经上膛「彻底删除」的那一行。
   *
   * 与账号卡的删除同一套两段式：第一下只上膛，第二下才真的删。上膛状态放在调用方
   * （账号池页），因为这个组件被当作纯函数直接调用（见 `tests/ignored-restore-287`），
   * 不能持有自己的 hook 状态。
   */
  armedId?: string | undefined
  /** 正在删除的那一行；同一时间只允许一条。 */
  purgingId?: string | undefined
  onRestore: (accountId: string) => void
  /**
   * 彻底删除。未提供时不画那颗按钮 —— 这样"只看不删"的调用方（测试、未来的只读
   * 视图）不需要额外分支。
   */
  onPurge?: ((accountId: string) => void) | undefined
  t?: Translate | undefined
}): ReactElement | null {
  if (rows.length === 0) return null
  return (
    <section className="sec ic-sec" aria-label={t?.('row.ignoredTitle' as never) ?? '已移出的账号'}>
      <div className="sec-head">
        <span className="sec-title">{t?.('row.ignoredTitle' as never) ?? '已移出的账号'}</span>
        <span className="sec-n num">{String(rows.length)}</span>
      </div>
      <p className="hint" role="note">
        {t?.('row.ignoredSummary' as never, { count: rows.length })
          ?? `${String(rows.length)} 个账号已不在池中`}
        {t?.('row.ignoredNote' as never)
          ?? '。桌面端重登不会自动回池，只有在这里点「恢复」才会重新加入；若凭据已不在本机，需要重新登录或重新导入。'}
        {t?.('row.ignoredPurgeNote' as never)
          ?? '「彻底删除」会清掉本机保存的凭据（含备份与导入副本），不影响官方客户端的登录态。'}
      </p>
      <div className="accts ic-accts">
        {rows.map(row => {
          const busy = busyId === row.id
          const purging = purgingId === row.id
          const armed = armedId === row.id
          const locked = busyId !== undefined || purgingId !== undefined
          return (
            <article key={row.id} className="acct ic-acct" data-ignored="true"
              data-armed={armed ? 'true' : undefined} aria-busy={busy || purging}>
              <div className="acct-head ic-acct-head">
                <span className="acct-dot" aria-hidden="true" style={{ background: 'var(--line-3)' }} />
                <span className="acct-name" title={row.id}>{row.label}</span>
                <span className="ic-acct-state" data-tone="off">
                  {t?.('row.ignoredState' as never) ?? '已移出'}
                </span>
              </div>
              <div className="ic-acct-line2">
                <span className="acct-k">{busy ? '恢复中…' : ignoredAgeText(row.ignoredAt)}</span>
              </div>
              <div className="acct-more">
                <button
                  type="button"
                  className="tiny"
                  disabled={locked}
                  title={t?.('row.ignoredRestoreHint' as never) ?? '把这个账号放回池子'}
                  onClick={() => { onRestore(row.id) }}
                >
                  {busy ? '恢复中…' : (t?.('row.ignoredRestore' as never) ?? '恢复')}
                </button>
                {onPurge === undefined ? null : (
                  <button
                    type="button"
                    className="tiny"
                    disabled={locked}
                    title={t?.('row.ignoredPurgeHint' as never)
                      ?? '清掉本机保存的凭据并留下墓碑，使它不会在下次扫描时回到池子'}
                    onClick={() => { onPurge(row.id) }}
                  >
                    {purging
                      ? '删除中…'
                      : armed
                        ? (t?.('row.ignoredPurgeConfirm' as never) ?? '确认删除')
                        : (t?.('row.ignoredPurge' as never) ?? '彻底删除')}
                  </button>
                )}
              </div>
            </article>
          )
        })}
      </div>
    </section>
  )
}
