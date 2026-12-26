/**
 * 「彻底删除」一个 WorkBuddy 账号的本地那一半。
 *
 * 三处必须一起清，否则「删掉了」只是界面上的说法：
 *
 *   1. `~/.dsh/.xdpool/*.info` —— 插件自己 `import` 写下的快照副本，它也在这个池子的
 *      扫描源里。留着它，下一次扫描就把账号原样读回来。
 *   2. `accounts.json` 及其 `.bak` / `.corrupt-*` 世代 —— 凭据是明文 `accessToken` /
 *      `refreshToken`，只删正本等于把它留在上一代里。
 *   3. 池子内存里的每一份引用（首选、停用、预留、对话亲和），否则下一次扫描或下一次
 *      写盘会把它带回来。
 *
 * 第四件事是留墓碑：忽略清单里那一条必须**留住**并打上 `purgedAt`。墓碑不是残留物，
 * 它就是「不要再把它读回来」这条规则本身；删掉记录等于解除封禁。
 *
 * 上游登录态不在这里：仓库里没有经过验证的登出/吊销端点，猜一个去撞用户的会话比
 * 让用户手动退出更糟。界面与 CLI 都会明说要到官方客户端退出。
 *
 * @module dsh-xdpool/account-purge
 */
import { accountStorePath, scrubStoredAccount } from './account-store.ts'
import { purgeSnapshotFiles, type WorkBuddyAccountPool } from './accounts.ts'
import { ignoredIdsPath, purgeIgnoredAccount } from './ignored.ts'
import { regionOf } from './upstream.ts'

/** Where the tombstone goes, and what the card should call this account. */
export interface PurgeAccountOptions {
  /** 覆盖点：测试与 CLI 可以指向另一份忽略清单。 */
  ignoredPath?: string
  /** 已知的展示名；缺省取池子里的 label，再缺省就是 id。 */
  label?: string
  /** 已知的 lane；缺省按池中凭据的域名推断。 */
  region?: 'cn' | 'global'
}

export interface PurgeAccountResult {
  /**
   * 池子里确实见过这个账号。
   *
   * `false` 不是失败：一个只在忽略清单里的记录（凭据早就没了）同样可以被彻底删掉。
   */
  removed: boolean
  /** 被重写（store 世代）或删掉（快照副本）的文件。 */
  rewritten: string[]
  /** 被删掉的插件自有快照副本（扫描源）。 */
  deleted: string[]
  /** 没能确认归属、因此**没有动过**的文件。界面必须如实说明。 */
  unresolved: string[]
}

/**
 * 清本地记录 + 留墓碑。
 *
 * 顺序不是随手排的：
 *   - 先清扫描源，再让池子摘引用：反过来的话，摘完到清完之间的那次 `scan()` 仍可能
 *     从快照副本人肉复读一遍；
 *   - `purgeAccount()` 会重写正本，并把**上一代**推进 `.bak`，所以清完正本还要再清
 *     一次 `.bak` —— 否则刚抹掉的 token 换了个文件继续躺着；
 *   - 墓碑最后写：前面任何一步抛错都不会留下墓碑，用户可以重试，而不是被永久拉黑。
 */
export async function purgeAccountLocally(
  pool: Pick<WorkBuddyAccountPool, 'purgeAccount' | 'list'>,
  accountId: string,
  options: PurgeAccountOptions = {},
): Promise<PurgeAccountResult> {
  const id = accountId.trim()
  if (id === '') throw new Error('accountId is required')
  const inPool = pool.list().find(account => account.id === id)
  const label = options.label ?? inPool?.label ?? id
  const region = options.region ?? (inPool === undefined ? undefined : regionOf(inPool.credential.domain))

  const snapshots = await purgeSnapshotFiles(id)
  const firstPass = await scrubStoredAccount(accountStorePath(), id)
  const { removed } = await pool.purgeAccount(id)
  const secondPass = await scrubStoredAccount(accountStorePath(), id)
  await purgeIgnoredAccount(
    { id, label, ...region === undefined ? {} : { region } },
    options.ignoredPath ?? ignoredIdsPath(),
  )

  return {
    removed,
    rewritten: [...new Set([...firstPass.rewritten, ...secondPass.rewritten])],
    deleted: snapshots.removed,
    unresolved: [...new Set([...snapshots.unresolved, ...firstPass.unresolved, ...secondPass.unresolved])],
  }
}
