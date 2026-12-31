/**
 * The two WorkBuddy lanes this plugin serves itself, mapped to the settings region.
 *
 * The channel ids ARE the lane ids the pack would have used. At mount the pack
 * stands aside for `buddy` / `workbuddy` (`DSH_XDPOOL_OWNS_POOL_LANES`), so its
 * `model.list`, `model.setDisabled` and `account.list` answer NOTHING for these
 * two ids. Every read and write for them goes through this plugin own HTTP
 * routes instead; driving them through the pack wrote into a blacklist nobody
 * reads and re-rendered from an empty catalogue — the switches looked dead.
 *
 * @module dsh-xdpool/client/lane-helpers
 */
import {
  POOL_MODELS_SAVE_PATH,
  POOL_STATUS_PATH,
  type PoolWebStatus,
  type PoolWebIgnoredAccount,
  type PoolWebModelSelection,
  type PoolWebSkippedFile,
} from '../status-paths.ts'
import { ignoredRowsForRegion } from './ignored-accounts.tsx'
import { modelsFrom, type ChannelModel, type ChannelCreditStatus } from './channel-rpc.ts'
import { localDateKey } from './pool-health.ts'
import { freeBadgeKind } from '../badges.ts'
import type { ChannelAccount, ChannelRpcEnvelope } from '../shared/channel-rpc-types.ts'

/** Which settings region a pool-owned lane belongs to, or undefined when not a lane. */
export function laneRegionOf(provider: string): 'cn' | 'global' | undefined {
  if (provider === 'buddy') return 'cn'
  if (provider === 'workbuddy') return 'global'
  return undefined
}

/**
 * A sentinel written as the ONLY enabled id to mean "nothing enabled".
 *
 * `enabledModelIds` cannot express "all off" on its own: the catalogue reads an
 * absent OR EMPTY list as "everything" (issue #122), so saving `[]` is
 * indistinguishable from a fresh install and re-publishes every model. An id
 * that matches no model makes the allow-set empty in effect while staying a
 * legal string for the schema.
 */
export const POOL_LANE_NONE_ID = '__none__'

/**
 * 一个读不出来的凭据文件该用哪句解释。
 *
 * `key-rotated`、`key-probe-incomplete` 与 `encrypted` 必须分开：前者只能
 * 重新登录，第二个要先确认每个桌面版本都应答（探测可能超时），后者才是
 * 「把桌面端装好/启动起来」。3.1.0 起枚举里就有 `key-rotated`，但一直没有
 * 文案键，界面还把两者都渲染成「启动一次 WorkBuddy 才能取到密钥」——正是
 * #178 报的那句把人带偏的提示。
 */
export function skippedFileReasonKey(
  reason: PoolWebSkippedFile['reason'] | string,
): 'row.skippedEncrypted' | 'row.skippedKeyRotated' | 'row.skippedKeyProbeIncomplete' | 'row.skippedUnreadable' | 'row.skippedMalformed' | 'row.skippedExpired' {
  if (reason === 'key-rotated') return 'row.skippedKeyRotated'
  if (reason === 'key-probe-incomplete') return 'row.skippedKeyProbeIncomplete'
  if (reason === 'unreadable') return 'row.skippedUnreadable'
  if (reason === 'malformed') return 'row.skippedMalformed'
  if (reason === 'expired') return 'row.skippedExpired'
  return 'row.skippedEncrypted'
}

/** The last selection each lane reported, kept so a switch flip can send the whole field back. */
const laneSelectionCache = new Map<string, PoolWebModelSelection>()

/**
 * Options for one lane read.
 *
 * `fresh` is for an explicit user action only (「刷新余额」/「测试」): it asks the
 * server to probe now instead of serving its 90-second document. Polling and
 * post-action reloads keep the default, because they would otherwise turn every
 * click into three upstream round trips per account again.
 */
export interface LaneReadOptions {
  readonly fresh?: boolean
}

/** `/status` URL for one region; `fresh` adds the server's force-probe flag. */
function laneStatusPath(region: string, options?: LaneReadOptions): string {
  return `${POOL_STATUS_PATH}?region=${region}${options?.fresh === true ? '&refresh=1' : ''}`
}

/** Read one lane status document (also refreshes the cached selection). */
export async function readLaneStatus(
  region: string,
  fetchImpl: typeof fetch = fetch,
  options: LaneReadOptions = {},
): Promise<{ ok: true; value: PoolWebStatus | undefined } | { ok: false; error: { message: string } }> {
  try {
    const response = await fetchImpl(laneStatusPath(region, options), {
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
    })
    if (!response.ok) return { ok: false, error: { message: `HTTP ${String(response.status)}` } }
    const status = await response.json().catch(() => undefined) as PoolWebStatus | undefined
    if (status !== undefined && status.selection !== undefined) laneSelectionCache.set(region, status.selection)
    return { ok: true, value: status }
  } catch (cause) {
    return { ok: false, error: { message: cause instanceof Error ? cause.message : String(cause) } }
  }
}

/** Models of one lane, in the shape the channel card already renders. */
export async function readLaneModels(region: string, options: LaneReadOptions = {}): Promise<{ ok: true; value: { models: readonly ChannelModel[]; missingSelectedIds?: readonly string[] } } | { ok: false; error: { message: string } }> {
  const status = await readLaneStatus(region, undefined, options)
  if (!status.ok) return { ok: false, error: status.error }
  const rows = (status.value as PoolWebStatus | undefined)?.models ?? []
  const models: ChannelModel[] = []
  for (const row of rows) {
    if (typeof row.id !== 'string' || row.id === '') continue
    // 免费信号在 status 文档里是 multiplier / tags / id 后缀，而渠道卡只认
    // ChannelModel.isFree —— 在这里折算一次，卡片的排序和「免费」徽标才看得到。
    const free = freeBadgeKind(row as { id?: string; multiplier?: number; tags?: readonly string[] })
    models.push({
      id: row.id,
      name: typeof row.name === 'string' && row.name !== '' ? row.name : row.id,
      ...(typeof (row as { description?: unknown }).description === 'string' && (row as { description?: unknown }).description !== '' ? { description: (row as unknown as { description: string }).description } : {}),
      ...free === undefined ? {} : { isFree: true },
      ...row.enabled === false ? { disabled: true } : {},
      ...typeof row.multiplier === 'number' ? { multiplier: row.multiplier } : {},
      ...row.tags === undefined ? {} : { tags: row.tags },
      ...row.promos === undefined ? {} : { promos: row.promos },
      ...row.promoFeed === undefined ? {} : { promoFeed: row.promoFeed },
      ...row.promoBadge === undefined ? {} : { promoBadge: row.promoBadge },
      ...row.promoBadges === undefined ? {} : { promoBadges: row.promoBadges },
      ...row.effectiveMultiplier === undefined ? {} : { effectiveMultiplier: row.effectiveMultiplier },
      ...typeof row.contextWindow === 'number' && row.contextWindow > 0 ? { contextWindow: row.contextWindow } : {},
      ...row.nativeContextWindow > 0 ? { nativeContextWindow: row.nativeContextWindow } : {},
      ...row.maxOutputTokens > 0 ? { maxTokens: row.maxOutputTokens } : {},
      ...row.supportsImages ? { inputModalities: ['text', 'image'] } : {},
    })
  }
  // Count the full catalogue, not just visible rows. __none__ is an explicit opt-out.
  const listed = new Set(models.map(model => model.id))
  const saved = status.value?.selection?.enabledModelIds
  const missingSelectedIds = status.value?.catalogSource === 'fallback' && Array.isArray(saved)
    ? [...new Set(saved.filter(id => typeof id === 'string' && id !== '' && id !== POOL_LANE_NONE_ID && !listed.has(id)))]
    : []
  return { ok: true, value: { models, ...(missingSelectedIds.length ? { missingSelectedIds } : {}) } }
}

/** Accounts of one lane, in the shape `accountsFrom` would produce. */
export async function readLaneAccounts(
  region: string,
  fetchImpl: typeof fetch = fetch,
  options: LaneReadOptions = {},
): Promise<{ ok: true; value: { accounts: readonly ChannelAccount[]; checkin: readonly ChannelCreditStatus[]; ignored: readonly PoolWebIgnoredAccount[]; skippedFiles: readonly PoolWebSkippedFile[] } } | { ok: false; error: { message: string } }> {
  const status = await readLaneStatus(region, fetchImpl, options)
  if (!status.ok) return { ok: false, error: status.error }
  const rows = (status.value as PoolWebStatus | undefined)?.accounts ?? []
  // 读不出来的凭据文件：账号数变少时唯一的解释（#178 的另一半 —— 以前连
  // 这条解释都没有任何组件渲染，用户只看到「少了一个账号」）。
  const skippedFiles = (status.value as PoolWebStatus | undefined)?.skippedFiles ?? []
  /*
   * 「已移出」清单和账号行在同一个 status 文档里（`ignored`）。之前这里
   * 只读 accounts / checkin，清单被丢在半路，页面于是没有恢复入口（#287）。
   * 按 lane 过滤，老记录没有 region 时两条 lane 都显示（见 ignoredRowsForRegion）。
   */
  const ignored = ignoredRowsForRegion(
    (status.value as PoolWebStatus | undefined)?.ignored,
    region === 'cn' || region === 'global' ? region : undefined,
  )
  /*
   * 首选标记：status 文档本来就有 `preferredAccountId`，只是这里从来没读，
   * 于是账号卡的 ⋯ 菜单永远显示「设为首选」，也就永远看不出当前是哪个号 ——
   * 明明后端已经把它写在文档里了。
   */
  const preferredId = (status.value as PoolWebStatus | undefined)?.preferredAccountId
  const provider = region === 'cn' ? 'buddy' : 'workbuddy'
  const accounts: ChannelAccount[] = rows.map(row => ({
    id: row.id,
    provider,
    ...typeof row.nickname === 'string' && row.nickname !== '' ? { nickname: row.nickname } : {},
    ...typeof row.label === 'string' && row.label !== '' ? { label: row.label } : {},
    ...typeof row.expiresAt === 'string' ? { expiresAt: Date.parse(row.expiresAt) } : {},
    enabled: !row.disabled,
    ...row.credits !== undefined ? { credits: row.credits } : {},
    ...row.id === preferredId ? { preferred: true } : {},
    /*
     * 登录失效标记必须一起带过来。
     *
     * 少了这一行，卡片对「上游已拒绝这个登录」的账号仍然是绿点「正常」+ 0 积分：
     * 后端在 status 文档里明明写了 `credentialDead`（并且已经趁冷却期跳过探测），
     * 界面却把「读不到」当成「余额就是 0」。这是本次修改的核心。
     */
    ...row.credentialDead === true ? { credentialDead: true } : {},
    ...row.credentialDeadReason === 'revoked' || row.credentialDeadReason === 'expired'
      || row.credentialDeadReason === 'gateway_rejected'
      ? { credentialDeadReason: row.credentialDeadReason }
      : {},
    ...typeof row.creditsErrorKind === 'string' && row.creditsErrorKind !== ''
      ? { creditsErrorKind: row.creditsErrorKind }
      : {},
  }))
  // 两条 lane 的签到状态在 status 文档里，pack 对它们 stand down，credits.status 没有对应行。
  // 一并把 checkin 带回去，卡片才知道「今日已领」该算几个。
  const checkin: ChannelCreditStatus[] = []
  for (const row of rows) {
    const today = row.checkin
    if (today === undefined) continue
    checkin.push({
      accountId: row.id,
      ...(typeof row.nickname === 'string' && row.nickname !== '' ? { nickname: row.nickname } : {}),
      /* 这是今天从 status 文档读到的答案：带上本地日期，跨天后不被当成今天。 */
      observedOn: localDateKey(),
      ...today.todayCheckedIn ? { todayCheckedIn: true } : {},
      ...typeof today.todayCredit === 'number' ? { todayCredit: today.todayCredit } : {},
    })
  }
  return { ok: true, value: { accounts, checkin, ignored, skippedFiles } }
}

async function laneSelectionOf(region: string): Promise<PoolWebModelSelection | undefined> {
  if (!laneSelectionCache.has(region)) await readLaneModels(region)
  return laneSelectionCache.get(region)
}

/**
 * Write one lane enabled-model ids through the plugin save route.
 *
 * Only `enabledModelIds` is sent: the route fills the other two fields from the
 * document it already holds, so a switch flip cannot silently drop the user
 * image opt-ins or per-model context caps.
 */
export async function saveLaneModels(region: string, ids: readonly string[], missing: readonly string[] = []): Promise<ChannelRpcEnvelope> {
  const held = await laneSelectionOf(region)
  // Only a deliberate bulk disable drops selections outside the current catalogue.
  const enabled = ids.includes(POOL_LANE_NONE_ID) ? [] : [...new Set([...ids, ...missing])]
  const response = await fetch(POOL_MODELS_SAVE_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({
      region,
      enabledModelIds: enabled.length ? enabled : [POOL_LANE_NONE_ID],
      ...Array.isArray(held?.imageModelIds) ? { imageModelIds: held.imageModelIds } : {},
      ...held?.contextBudgets !== undefined ? { contextBudgets: held.contextBudgets } : {},
    }),
  })
  const body = await response.json().catch(() => undefined) as { error?: string } | undefined
  if (!response.ok) return { ok: false, error: { message: typeof body?.error === 'string' ? body.error : `HTTP ${String(response.status)}` } }
  return { ok: true, value: body }
}
