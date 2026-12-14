/**
 * 聊天输入框旁边的积分小图标，以及点开后的「本会话积分」小卡片。
 *
 * 跟着当前模型走
 *
 * 小卡片说的是「我现在选的这个模型，走的是哪个渠道、那个渠道还剩多少、今天花了多少」。
 * 2.7.x 只统计 WorkBuddy 账号池，用 TRAE、CodeArts 这类登录渠道的模型时显示的却是
 * WorkBuddy 的积分 —— 一个和当前模型无关的数字。现在按下面的顺序认出当前模型的渠道：
 *
 *   1. 宿主自己存的「当前选择」里带了渠道（provider）且这家确实有这个模型 → 用它；
 *   2. 本次启动以来最近一次调用这个模型的渠道（POOL_USAGE_PATH 的逐条记录）；
 *   3. 今天的用量账本里调用这个模型最多的渠道；
 *   4. 模型目录：哪几家发布了这个模型（倍率对得上的优先，有余额的优先）。
 *
 * 认出来的依据会写在卡片上（「依据：最近一次调用」），读者能判断这个数字可不可信。
 *
 * 数据从哪来
 *
 *   - WorkBuddy 国内 / 国际：账号池状态（POOL_STATUS_PATH），按地区合并 —— 和账号池卡片一个数。
 *   - 登录渠道：账号池页面存在本机的快照（dsh-xdpool.pool-snapshot.v2）里的余额和模型；
 *     卡片打开或轮询时，再向 pack 现读一次当前渠道的余额（只读这一家）。
 *   - 今日已用：token 账本（POOL_CREDITS_SPEND_PATH?days=1），按渠道取。
 *   - Marvis：按 token 计，用快照里每个账号的「已用 / 总量」。
 *
 * 绿点 = 当前渠道还有余额；灰点 = 没余额或读不到（读不到不能说「还有」）；
 * 不按积分计费的渠道（免密通道、聚合渠道填 key 的）是中性色，卡片上写明「不按积分计费」。
 *
 * 样式在 credit-dot-css.ts（dsm-xdpool-dot* 命名空间）：小图标在 DSH 的聊天框里，
 * 不在插件页面的 .app 里，设计稿的类名在这里没有样式。
 *
 * @module dsh-xdpool/client/CreditDot
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { POOL_ACCOUNT_PREFER_PATH, POOL_CREDITS_SPEND_PATH, POOL_ROUTE_TRACE_PATH, POOL_SESSION_PIN_PATH, POOL_SESSION_ROUTE_PATH, POOL_STATUS_PATH, POOL_USAGE_PATH } from '../status-paths.ts'

import { POOL_NAV_ICON_MASK_URL } from './nav-icon.ts'
import { brandKey, brandName } from './ledger-charts.tsx'
import { balanceAmount, balancePackages, balancesFrom, balancesTotal, callPack, type ChannelBalance as PackBalance } from './channel-rpc.ts'
import { baseName, multiplierOf } from './model-facts.ts'
import {
  detectFreeRecoveries,
  freeCooldownSnapshotOf,
  type FreeCooldownSnapshot,
  type FreeRecoveryNotice,
} from './free-recovery.ts'
import {
  formatExpiryShort,
  formatResetDuration,
  nearestCooldownUntil,
  normalizeProviderId,
  resolveQuotaTone,
  splitCreditPackages,
  type CreditPackageLike,
  type QuotaTone,
} from './quota-indicator.ts'
import { singlePreferredId, summarizePoolCredits } from './pool-health.ts'
import type { XdPoolSettingsKey } from './locales.ts'

type Translate = (key: XdPoolSettingsKey, params?: Record<string, unknown>) => string

/** 单个账号在卡片上的紧凑明细（支持 WorkBuddy 与所有登录渠道）。 */
interface LaneAccount {
  id: string
  name: string
  total: number | undefined
  expiring: number | undefined
  permanent: number | undefined
  nearestExpiryMs: number | undefined
  /**
   * The account's own expiry (credential/package end), when known.
   *
   * Kept on the item because the live re-read rebuilds the list from these rows:
   * without it, a channel whose balance carries no dated package loses the
   * account-level fallback the detail page uses, and every credit reads 永久.
   */
  expiresAt?: number | undefined
  preferred?: boolean | undefined
  cooling?: boolean | undefined
  disabled?: boolean | undefined
}

/** WorkBuddy 账号池按地区合并后的一行。 */
interface RegionBalance {
  id: string
  name: string
  total: number
  accounts: number
  expiring: number | undefined
  permanent: number | undefined
  nearestExpiryMs: number | undefined
  accountItems: readonly LaneAccount[]
}

/** 一家渠道在卡片上的样子。 */
interface Lane {
  /** 和用量账本、账号池一致的渠道 id：buddy / workbuddy / trae / codearts / free / 聚合厂商 id… */
  id: string
  name: string
  /** 剩余；undefined = 这家不报余额，或者还没读到 */
  total: number | undefined
  /** 所有账号汇总的临期积分 */
  expiring?: number | undefined
  /** 所有账号汇总的永久/长期积分 */
  permanent?: number | undefined
  /** 最近一份临期积分的到期时间戳 */
  nearestExpiryMs?: number | undefined
  /** 余额的单位 */
  unit: string
  /** 这家按积分 / 额度计费（免密通道、填 key 的聚合厂商不算） */
  metered: boolean
  accounts: number
  /** 该渠道下的各个账号明细（支持单卡片展示与切换） */
  accountItems: readonly LaneAccount[]
  /** 今天花了多少（和 total 同单位）；undefined = 不知道 */
  spent: number | undefined
  /** 今天经它走的 token（花费没定价时的兜底） */
  tokensToday: number
  /** 今天确实服务过请求 */
  served: boolean
  /** Marvis 这类按 token 计的：今天的总额度 */
  quotaTotal?: number | undefined
  /** 发布的模型（用来认「当前模型是谁家的」） */
  models: readonly { id: string; name: string }[]
}

/** 卡片要画的全部。 */
interface Snapshot {
  /** 当前模型所在的渠道；认不出来时 undefined */
  channel: Lane | undefined
  /** 同一个模型还能走的其他渠道 */
  all: readonly Lane[]
  /** 认出渠道的依据，写在卡片上 */
  why: string
  model: string
  multiplier: number | undefined
  /** 余额 + 今日已用 = 今天开始时有多少，用来画用量条 */
  baseline: number
  /** 今天服务过请求的那几家 */
  usedChannels: readonly Lane[]
  /** 本机还没有账号池快照（没打开过账号池页面），登录渠道的余额读不到 */
  noStore: boolean
}

/** 轮询间隔。余额只在花钱时变，不用太勤。 */
const POLL_MS = 45_000
/** 同一条免费额度恢复提示的静默期。冷却条目可能连续几轮抖动，别反复弹。 */
const RECOVERY_NOTICE_COOLDOWN_MS = 30_000
/** 账号池页面写的本机快照（见 ChannelPoolSection.tsx 的 writeStoredPool）。 */
const POOL_STORE_KEY = 'dsh-xdpool.pool-snapshot.v2'
/**
 * 余额不走 pack credits.balances 的渠道：它们有插件自己的钱包路由，
 * 卡片直接用快照里的数，不在聊天框里再发一次请求。
 */
const OWN_WALLET: ReadonlySet<string> = new Set([
  'buddy', 'workbuddy', 'doubao', 'marvis', 'astudio', 'accio', 'monkeycode', 'monkeycode-intl',
  'baizhi', 'autoclaw', 'autoclaw-intl', 'autoclaw-cn', 'magicrew', 'magicrew-intl',
])

/** `21887` → `21,887`。 */
function grouped(value: number): string {
  return Number.isFinite(value) ? Math.round(value).toLocaleString('en-US') : '0'
}

/** `0.11` → `0.11`。倍率是价格，原样写。 */
function rate(value: number): string {
  return Number.isFinite(value) ? String(value) : '—'
}

/** token 数写成「123.4 万」。 */
function wan(value: number): string {
  if (!Number.isFinite(value)) return '0'
  if (value < 10_000) return grouped(value)
  return `${(value / 10_000).toLocaleString('en-US', { maximumFractionDigits: 1 })} 万`
}

/** 一个数加单位。token 用「万」，其余分千位。 */
function withUnit(value: number, unit: string): string {
  if (unit === 'token') return `${wan(value)} token`
  if (unit === '%') return `${String(Math.round(value))}%`
  if (unit === '美元') return `$${value.toFixed(2)}`
  return `${grouped(value)} ${unit}`
}

/**
 * 已用/剩余百分比。
 *
 * 不足 1% 但确实大于 0 时保留一位小数：额度按 token 计时，一条消息就是几十万 token 的
 * 千分之几，四舍五入成 `0%` 会让人以为额度没动过。
 */
function percentText(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value < 1) return value.toFixed(1)
  return String(Math.round(value))
}

/**
 * 按地区分 WorkBuddy 账号，不按凭据域名。
 *
 * 一个号池是服务同一个网关的一组账号；从 copilot.tencent.com、codebuddy.cn 还是
 * workbuddy.cn 登进来，只是凭据的签发方不同，不是另一个池。按域名分会把账号池卡片上的
 * 「WorkBuddy 国内版 · 14,089」拆成 13,990 + 99 两行，两个界面对不上。
 */
function regionOfDomain(domain: string): 'cn' | 'global' {
  // `www.workbuddy.ai` 是国际站；其余（copilot.tencent.com / codebuddy.cn / workbuddy.cn）都是国内池。
  return domain.toLowerCase().includes('workbuddy.ai') ? 'global' : 'cn'
}

interface RegionAcc {
  total: number
  accounts: number
  expiring: number
  sawExpiring: boolean
  permanent: number
  sawPermanent: boolean
  nearestExpiryMs: number | undefined
  items: LaneAccount[]
}

function channelsOf(value: unknown): RegionBalance[] {
  if (value === null || typeof value !== 'object') return []
  const accounts = (value as { accounts?: unknown }).accounts
  if (!Array.isArray(accounts)) return []
  const byRegion = new Map<string, RegionAcc>()
  for (const raw of accounts) {
    if (raw === null || typeof raw !== 'object') continue
    const row = raw as Record<string, unknown>
    const credits = row['credits']
    if (credits === null || typeof credits !== 'object') continue
    const creditObj = credits as Record<string, unknown>
    const total = creditObj['total']
    // 没读到余额的账号不算进总数（算成 0 会低估），但它仍属于这个地区
    if (typeof total !== 'number' || !Number.isFinite(total)) continue
    const preferredId = typeof (value as { preferredAccountId?: unknown }).preferredAccountId === 'string'
      ? (value as { preferredAccountId: string }).preferredAccountId
      : undefined
    const domain = typeof row['domain'] === 'string' ? row['domain'] : ''
    const region = regionOfDomain(domain)
    const current = byRegion.get(region) ?? {
      total: 0,
      accounts: 0,
      expiring: 0,
      sawExpiring: false,
      permanent: 0,
      sawPermanent: false,
      nearestExpiryMs: undefined,
      items: [],
    }
    const packages = Array.isArray(creditObj['packages']) ? creditObj['packages'] as CreditPackageLike[] : []
    const expiringSoon = typeof creditObj['expiringSoon'] === 'number' ? creditObj['expiringSoon'] : undefined
    const nearestRaw = typeof creditObj['nearestExpiryMs'] === 'number' ? creditObj['nearestExpiryMs'] : undefined
    const breakdown = splitCreditPackages({
      total,
      packages,
      expiringSoon,
      nearestExpiryMs: nearestRaw,
    })
    current.total += total
    current.accounts += 1
    if (breakdown.expiring !== undefined) {
      current.expiring += breakdown.expiring
      current.sawExpiring = true
    }
    if (breakdown.permanent !== undefined) {
      current.permanent += breakdown.permanent
      current.sawPermanent = true
    }
    if (breakdown.nearestExpiryMs !== undefined
      && (current.nearestExpiryMs === undefined || breakdown.nearestExpiryMs < current.nearestExpiryMs)) {
      current.nearestExpiryMs = breakdown.nearestExpiryMs
    }
    const id = typeof row['id'] === 'string' ? row['id'] : `acct-${String(current.accounts)}`
    const label = typeof row['label'] === 'string' ? row['label'] : ''
    const nickname = typeof row['nickname'] === 'string' ? row['nickname'] : ''
    current.items.push({
      id,
      name: accountLabel({ id, label, nickname }),
      total,
      expiring: breakdown.expiring,
      permanent: breakdown.permanent,
      nearestExpiryMs: breakdown.nearestExpiryMs,
      preferred: preferredId !== undefined && preferredId === id,
      cooling: row['cooling'] === true,
      disabled: row['disabled'] === true,
    })
    byRegion.set(region, current)
  }
  return [...byRegion.entries()]
    .map(([region, value2]) => ({
      // 和用量账本、账号池页面同一套 id：国内 buddy，国际 workbuddy
      id: region === 'global' ? 'workbuddy' : 'buddy',
      name: region === 'global' ? 'WorkBuddy 国际版' : 'WorkBuddy 国内版',
      total: value2.total,
      accounts: value2.accounts,
      expiring: value2.sawExpiring ? Math.round(value2.expiring * 100) / 100 : undefined,
      permanent: value2.sawPermanent ? Math.round(value2.permanent * 100) / 100 : undefined,
      nearestExpiryMs: value2.nearestExpiryMs,
      accountItems: value2.items,
    }))
    .sort((a, b) => b.total - a.total)
}

/** 嗅探 DSH 宿主当前选中的模型 id 与触发按钮文本（兼容非 WorkBuddy 渠道）。 */
function readActiveModelContext(): { modelId: string; labelText: string } {
  if (typeof document === 'undefined') return { modelId: '', labelText: '' }
  let modelId = ''
  let labelText = ''
  const modelSpan = document.querySelector('[data-model-id]')
  if (modelSpan !== null) {
    modelId = (modelSpan.getAttribute('data-model-id') ?? '').trim()
  }
  const triggerBtn = document.querySelector('button[aria-haspopup="menu"][title*="·"]')
    ?? document.querySelector('button[data-selection-focus]')
    ?? document.querySelector('[class*="trigger"][title*="·"]')
  if (triggerBtn !== null) {
    labelText = `${triggerBtn.getAttribute('title') ?? ''} ${triggerBtn.textContent ?? ''}`.trim()
  }
  return { modelId, labelText }
}

/**
 * 输入框里当前选中的模型名。
 *
 * 账号池状态里没有「当前模型」字段（`selection` 是启用的模型列表，取第一个永远是
 * hy4-preview）。宿主把当前选择渲染在输入框那一行的按钮上 ——
 * `DeepSeek-V4.1-Flash · x0.11 High`，读它就和输入框永远一致。
 */
function readSelectedModel(): string {
  return readSelectedCaption()?.model ?? ''
}

/** 当前模型的按钮文字，拆成「模型名」和「倍率」。 */
function readSelectedCaption(): { model: string; multiplier: number | undefined } | undefined {
  if (typeof document !== 'undefined') {
    // 只在输入框那一块找，免得把聊天记录里的模型名当成当前选择
    const roots = document.querySelectorAll('[data-composer-seat], [data-composer-dock]')
    for (const root of roots) {
      for (const button of root.querySelectorAll('button')) {
        const text = (button.textContent ?? '').trim()
        if (text === '') continue
        // 模型按钮的文字带倍率后缀，这是它和返回、发送按钮的区别
        const priced = /·\s*x\d/u.test(text)
        // 登录渠道的免费模型写的是「· 免费」而不是倍率
        const free = /·\s*(?:限时)?免费/u.test(text)
        if (!priced && !free) continue
        const model = text.split('·')[0]?.trim() ?? ''
        if (model === '') continue
        const mult = /·\s*x\s*([\d.]+)/u.exec(text)?.[1]
        const multiplier = free ? 0 : mult === undefined ? undefined : Number(mult)
        return { model, multiplier: multiplier !== undefined && Number.isFinite(multiplier) ? multiplier : undefined }
      }
    }
  }
  // 非 WorkBuddy 渠道（如 TRAE / CodeArts / Doubao / Marvis / 聚合模型等）按钮往往不带倍率后缀：
  // 依次从宿主 DOM 的 [data-model-id] / 触发按钮、再从 localStorage 读取当前模型。
  const domCtx = readActiveModelContext()
  if (domCtx.modelId !== '') {
    return { model: domCtx.modelId, multiplier: undefined }
  }
  if (domCtx.labelText !== '') {
    const first = domCtx.labelText.split('·')[0]?.trim() ?? ''
    if (first !== '') return { model: first, multiplier: undefined }
  }
  const choice = readSelectedChoice()
  if (choice !== undefined && choice.model !== '') {
    return { model: choice.model, multiplier: undefined }
  }
  return undefined
}

/**
 * 宿主自己存的当前选择（provider + model）。
 *
 * 宿主的模型选择存在 localStorage 里，但键名和结构插件拿不到正式说明，所以这里只做
 * 宽松的查找：键名带 model、值是 JSON、里面某层有 current / selected / active 对象。
 */
function readSelectedChoice(): { provider: string; model: string } | undefined {
  try {
    const store = globalThis.localStorage
    if (store === undefined || store === null) return undefined
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i)
      if (key === null || !/model/iu.test(key) || key.startsWith('dsh-xdpool')) continue
      const raw = store.getItem(key)
      if (raw === null || raw.length > 50_000 || !raw.trimStart().startsWith('{')) continue
      const found = findSelectedChoice(JSON.parse(raw) as unknown, 0)
      if (found !== undefined) return found
    }
  } catch {
    // 读不了就算了
  }
  return undefined
}

function readSelectedProvider(): string | undefined {
  return readSelectedChoice()?.provider
}

function findSelectedChoice(node: unknown, depth: number): { provider: string; model: string } | undefined {
  if (depth > 4 || node === null || typeof node !== 'object' || Array.isArray(node)) return undefined
  const record = node as Record<string, unknown>
  for (const slot of ['current', 'selected', 'active']) {
    const value = record[slot]
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const row = value as Record<string, unknown>
      const provider = row['providerId'] ?? row['provider']
      const model = row['modelId'] ?? row['model']
      if (typeof provider === 'string' && provider !== '' && typeof model === 'string' && model !== '') {
        return { provider, model }
      }
    }
  }
  for (const value of Object.values(record)) {
    const found = findSelectedChoice(value, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

/**
 * 模型名的比较键：去掉倍率后缀、渠道前缀和标点，只留小写字母数字。
 * `DeepSeek-V4.1-Flash · x0.11`、`deepseek-v4.1-flash`、`trae:deepseek-v4.1-flash`
 * 都是 `deepseekv41flash`。
 */
function modelKey(text: string): string {
  const bare = baseName(text).toLowerCase()
  const last = bare.split('/').pop() ?? bare
  return last.replace(/^[a-z0-9-]+:(?=.)/u, '').replace(/[^a-z0-9]/gu, '')
}

/** 两个模型是不是同一个：完全相同，或只差一个日期 / 版本号尾巴（`…flash` 和 `…flash1017`）。 */
function sameModel(a: string, b: string): boolean {
  if (a === '' || b === '') return false
  if (a === b) return true
  const [short, long] = a.length < b.length ? [a, b] : [b, a]
  return short.length >= 5 && long.startsWith(short) && /^(?:\d+|free|batch)+$/u.test(long.slice(short.length))
}

/** 本机快照里的一家渠道。 */
interface StoredLane {
  id: string
  name: string
  unit: string
  metered: boolean
  accounts: number
  total: number | undefined
  expiring: number | undefined
  permanent: number | undefined
  nearestExpiryMs: number | undefined
  accountItems: readonly LaneAccount[]
  models: readonly { id: string; name: string }[]
}

/** 从 PackBalance[] 聚合渠道级临期/永久/总积分与单账号明细。 */
function accountItemsFromPack(
  rawAccounts: readonly {
    id: string
    nickname?: string | undefined
    preferred?: boolean | undefined
    enabled?: boolean | undefined
    expiresAt?: number | undefined
  }[],
  balances: readonly PackBalance[],
): {
  total: number | undefined
  expiring: number | undefined
  permanent: number | undefined
  nearestExpiryMs: number | undefined
  items: LaneAccount[]
} {
  const byId = new Map<string, PackBalance>()
  for (const b of balances) byId.set(b.accountId, b)
  const ids = new Set<string>([...rawAccounts.map(a => a.id), ...balances.map(b => b.accountId)])
  let totalSum = 0
  let sawTotal = false
  let expiringSum = 0
  let permanentSum = 0
  let nearest: number | undefined
  const items: LaneAccount[] = []
  /*
   * 同一渠道只能有 ONE 个首选：快照里的旧标记与数组顺序可能同时指向不同账号，
   * 两处都当真就会出现两张卡同时高亮。口径收敛在 `singlePreferredId` 一处。
   */
  const preferredId = singlePreferredId(rawAccounts)

  for (const id of ids) {
    const acc = rawAccounts.find(a => a.id === id)
    const bal = byId.get(id)
    const amount = bal === undefined ? undefined : balanceAmount(bal.balance)
    const pkgs = bal === undefined
      ? []
      : (bal.packages !== undefined && bal.packages.length > 0 ? bal.packages : balancePackages(bal.balance))
    /*
     * 与渠道详情页同一口径：账号没有带日期的积分包时，把整笔余额挂到账号自己的
     * 到期时间上（`summarizePoolCredits` 里的同一条规则）。以前这里只认 packages，
     * 于是详情页显示「临期 4701.97 / 永久 0」，弹窗却把同一笔钱全算成永久。
     */
    const summary = amount === undefined
      ? undefined
      : summarizePoolCredits([{
        id,
        name: (bal?.nickname || acc?.nickname || id).trim() || id,
        total: amount,
        packages: pkgs,
        expiresAt: acc?.expiresAt,
      }]).accounts[0]
    if (amount !== undefined && Number.isFinite(amount)) {
      totalSum += summary?.total ?? amount
      sawTotal = true
      expiringSum += summary?.expiring ?? 0
      permanentSum += summary?.permanent ?? 0
      const at = summary?.nearestExpiry?.at
      if (at !== undefined && (nearest === undefined || at < nearest)) nearest = at
    }
    items.push({
      id,
      name: (bal?.nickname || acc?.nickname || id).trim() || id,
      total: amount === undefined ? undefined : summary?.total ?? amount,
      expiring: summary?.expiring,
      permanent: summary?.permanent,
      nearestExpiryMs: summary?.nearestExpiry?.at,
      expiresAt: acc?.expiresAt,
      preferred: acc !== undefined && acc.id === preferredId,
      disabled: acc?.enabled === false,
    })
  }
  return {
    total: sawTotal ? Math.round(totalSum * 100) / 100 : balancesTotal(balances),
    expiring: sawTotal ? Math.round(expiringSum * 100) / 100 : undefined,
    permanent: sawTotal ? Math.round(permanentSum * 100) / 100 : undefined,
    nearestExpiryMs: nearest,
    items,
  }
}

/** 读账号池页面存下的快照（同时兼容 v2 与 v3）。没打开过账号池页面就是空的。 */
function readStoredLanes(): { lanes: StoredLane[]; marvis: { used: number; total: number; available: number }[] } {
  const empty = { lanes: [], marvis: [] }
  try {
    const raw = globalThis.localStorage?.getItem(POOL_STORE_KEY)
    if (raw === null || raw === undefined) return empty
    const parsed = JSON.parse(raw) as { v?: unknown; entries?: unknown; marvis?: unknown } | null
    if (parsed === null || (parsed.v !== 2 && parsed.v !== 3) || !Array.isArray(parsed.entries)) return empty
    const lanes: StoredLane[] = []
    for (const item of parsed.entries as unknown[]) {
      if (item === null || typeof item !== 'object') continue
      const entry = item as { channel?: unknown; accounts?: unknown; models?: unknown; balances?: unknown }
      const channel = entry.channel as { id?: unknown; name?: unknown; credits?: unknown } | undefined
      if (channel === undefined || typeof channel.id !== 'string') continue
      const credits = channel.credits !== null && typeof channel.credits === 'object'
        ? channel.credits as { unit?: unknown; quota?: unknown }
        : undefined
      const rawAccounts = Array.isArray(entry.accounts)
        ? (entry.accounts as {
          id?: unknown
          nickname?: unknown
          preferred?: unknown
          enabled?: unknown
          expiresAt?: unknown
        }[])
          .filter((row): row is {
            id: string
            nickname?: unknown
            preferred?: unknown
            enabled?: unknown
            expiresAt?: unknown
          } =>
            typeof row.id === 'string' && !row.id.startsWith('cached-'))
          .map(row => ({
            id: row.id,
            ...(typeof row.nickname === 'string' ? { nickname: row.nickname } : {}),
            ...(row.preferred === true ? { preferred: true } : {}),
            ...(typeof row.enabled === 'boolean' ? { enabled: row.enabled } : {}),
            ...(typeof row.expiresAt === 'number' && Number.isFinite(row.expiresAt)
              ? { expiresAt: row.expiresAt }
              : {}),
          }))
        : []
      const models = Array.isArray(entry.models)
        ? (entry.models as { id?: unknown; name?: unknown }[])
          .filter((row): row is { id: string; name: string } =>
            typeof row.id === 'string' && !row.id.startsWith('cached-') && typeof row.name === 'string')
          .map(row => ({ id: row.id, name: row.name }))
        : []
      const balances = Array.isArray(entry.balances) ? entry.balances as PackBalance[] : []
      const summary = accountItemsFromPack(rawAccounts, balances)
      lanes.push({
        id: channel.id,
        name: typeof channel.name === 'string' ? channel.name : brandName(channel.id),
        unit: channel.id === 'marvis' ? 'token'
          : credits?.unit === 'dollars' ? '美元'
            : credits?.unit === 'tokens' ? 'token'
              : credits?.quota === true ? '%' : '积分',
        metered: credits !== undefined || channel.id === 'marvis',
        accounts: rawAccounts.length,
        total: summary.total,
        expiring: summary.expiring,
        permanent: summary.permanent,
        nearestExpiryMs: summary.nearestExpiryMs,
        accountItems: summary.items,
        models,
      })
    }
    const marvis = Array.isArray(parsed.marvis)
      ? (parsed.marvis as { used?: unknown; total?: unknown; available?: unknown; error?: unknown }[])
        .filter(row => row.error === undefined || row.error === null)
        .flatMap(row => {
          /**
           * 没有真实总额就不画。
           *
           * 以前这里缺省成 1000 万：钱包接口报错（比如业务码 4100403）时，卡片会显示一个
           * 看起来完全正常的额度，比显示「—」更误导。现在宁可空着。
           */
          if (typeof row.total !== 'number' || row.total <= 0) return []
          const used = typeof row.used === 'number' ? row.used : 0
          const total = row.total
          const available = typeof row.available === 'number' ? row.available : Math.max(0, total - used)
          return [{ used, total, available }]
        })
      : []
    return { lanes, marvis }
  } catch {
    return empty
  }
}

/** 一次轮询拿到的原始数据；换模型时不用重新请求，直接用它重新认渠道。 */
interface Raw {
  status: Record<string, unknown> | undefined
  spendChannels: readonly { channel: string; credits: number | undefined; requests: number; tokens: number }[]
  spendRows: readonly { channel: string; model: string; requests: number }[]
  usage: readonly { channel: string; region: string; model: string; at: number }[]
  sessionRoute?: SessionRouteAnswer | undefined
}

/** 把几处数据合成每家渠道一行。 */
function buildLanes(
  raw: Raw,
  live: ReadonlyMap<string, number>,
  liveBalances?: ReadonlyMap<string, readonly PackBalance[]>,
): Map<string, Lane> {
  const lanes = new Map<string, Lane>()
  const stored = readStoredLanes()
  const startOfToday = new Date(new Date().setHours(0, 0, 0, 0)).getTime()
  const spendOf = (id: string): Raw['spendChannels'][number] | undefined =>
    raw.spendChannels.find(row => row.channel === id)
  const usageToday = (id: string): number =>
    raw.usage.filter(row => row.at >= startOfToday && brandKey(row.channel, row.region) === id).length
  const base = (id: string, name: string): Lane => {
    const spend = spendOf(id)
    return {
      id,
      name,
      total: undefined,
      unit: '',
      metered: false,
      accounts: 0,
      accountItems: [],
      spent: spend?.credits,
      tokensToday: spend?.tokens ?? 0,
      served: (spend?.requests ?? 0) > 0 || usageToday(id) > 0,
      models: [],
    }
  }
  for (const row of stored.lanes) {
    const freshPack = liveBalances?.get(row.id)
    const freshSummary = freshPack !== undefined && freshPack.length > 0
      ? accountItemsFromPack(
        row.accountItems.map(item => ({
          id: item.id,
          nickname: item.name,
          preferred: item.preferred,
          enabled: item.disabled === true ? false : true,
          expiresAt: item.expiresAt,
        })),
        freshPack,
      )
      : undefined
    lanes.set(row.id, {
      ...base(row.id, row.name),
      total: freshSummary?.total ?? live.get(row.id) ?? row.total,
      expiring: freshSummary?.expiring ?? row.expiring,
      permanent: freshSummary?.permanent ?? row.permanent,
      nearestExpiryMs: freshSummary?.nearestExpiryMs ?? row.nearestExpiryMs,
      unit: row.unit,
      metered: row.metered,
      accounts: Math.max(row.accounts, freshSummary?.items.length ?? 0),
      accountItems: freshSummary?.items ?? row.accountItems,
      models: row.models,
    })
  }
  /* WorkBuddy：账号池状态是现读的，比快照新；模型列表也在状态里 */
  const statusModels = raw.status?.['models']
  const poolModels = Array.isArray(statusModels)
    ? (statusModels as Record<string, unknown>[])
      .filter(row => typeof row['id'] === 'string')
      .map(row => ({ id: row['id'] as string, name: typeof row['name'] === 'string' ? row['name'] as string : row['id'] as string }))
    : []
  for (const region of channelsOf(raw.status)) {
    const before = lanes.get(region.id)
    lanes.set(region.id, {
      ...(before ?? base(region.id, region.name)),
      name: region.name,
      total: region.total,
      expiring: region.expiring,
      permanent: region.permanent,
      nearestExpiryMs: region.nearestExpiryMs,
      unit: '积分',
      metered: true,
      accounts: region.accounts,
      accountItems: region.accountItems,
      models: poolModels.length > 0 ? poolModels : before?.models ?? [],
    })
  }
  /* Marvis：按 token 计，用每个账号自己的「已用 / 总量」 */
  const marvis = lanes.get('marvis')
  if (marvis !== undefined && stored.marvis.length > 0) {
    const used = stored.marvis.reduce((sum, row) => sum + row.used, 0)
    const total = stored.marvis.reduce((sum, row) => sum + row.total, 0)
    lanes.set('marvis', {
      ...marvis,
      unit: 'token',
      total: stored.marvis.reduce((sum, row) => sum + row.available, 0),
      spent: used,
      quotaTotal: total,
    })
  }
  /* 账本里出现、但快照里没有的渠道（免密通道、聚合厂商）：不按积分计费 */
  for (const row of raw.spendChannels) {
    if (!lanes.has(row.channel)) lanes.set(row.channel, base(row.channel, brandName(row.channel)))
  }
  for (const row of raw.usage) {
    const id = brandKey(row.channel, row.region)
    if (!lanes.has(id)) lanes.set(id, base(id, brandName(id)))
  }
  return lanes
}

/** 这家渠道发布了这个模型吗。 */
function publishes(lane: Lane, key: string): boolean {
  return lane.models.some(model => sameModel(modelKey(model.id), key) || sameModel(modelKey(model.name), key))
}

/** 认出当前模型走的是哪家。 */
function pickLane(
  selected: string,
  multiplier: number | undefined,
  raw: Raw,
  lanes: ReadonlyMap<string, Lane>,
): { lane: Lane | undefined; why: string; candidates: readonly Lane[] } {
  const key = modelKey(selected)
  const candidates = [...lanes.values()].filter(lane => publishes(lane, key))
  if (key === '') return { lane: undefined, why: '', candidates: [] }

  /* 1. 宿主当前选择里的 provider（含 DOM [data-model-id] 前缀与触发按钮名称） */
  const provider = readSelectedProvider()
  if (provider !== undefined) {
    const normalized = normalizeProviderId(provider)
    const direct = lanes.get(provider) ?? lanes.get(normalized)
    if (direct !== undefined && (publishes(direct, key) || direct.models.length === 0)) {
      return { lane: direct, why: '当前选择', candidates }
    }
  }
  const domCtx = readActiveModelContext()
  const modelPrefix = (domCtx.modelId || selected).split('/')[0]?.toLowerCase() ?? ''
  if (modelPrefix !== '' && (domCtx.modelId.includes('/') || selected.includes('/'))) {
    const byPrefix = lanes.get(normalizeProviderId(modelPrefix))
    if (byPrefix !== undefined) return { lane: byPrefix, why: '当前选择', candidates }
  }
  if (domCtx.labelText !== '') {
    const lowerLabel = domCtx.labelText.toLowerCase()
    for (const lane of lanes.values()) {
      const id = lane.id.toLowerCase()
      const name = lane.name.toLowerCase()
      if ((id.length > 2 && lowerLabel.includes(id)) || (name.length > 2 && lowerLabel.includes(name))) {
        return { lane, why: '当前选择', candidates }
      }
    }
  }
  /* 2. 本次启动以来最近一次调用这个模型的渠道 */
  const latest = [...raw.usage]
    .filter(row => sameModel(modelKey(row.model), key))
    .sort((a, b) => b.at - a.at)[0]
  if (latest !== undefined) {
    const lane = lanes.get(brandKey(latest.channel, latest.region))
    if (lane !== undefined) return { lane, why: '最近一次调用', candidates }
  }
  /* 3. 今天账本里调这个模型最多的渠道 */
  const busiest = [...raw.spendRows]
    .filter(row => row.requests > 0 && sameModel(modelKey(row.model), key))
    .sort((a, b) => b.requests - a.requests)[0]
  if (busiest !== undefined) {
    const lane = lanes.get(busiest.channel)
    if (lane !== undefined) return { lane, why: '今天的调用记录', candidates }
  }
  /* 4. 模型目录：倍率对得上的优先，有余额的优先，有账号的优先 */
  const score = (lane: Lane): number => {
    let points = 0
    if (multiplier !== undefined) {
      const hit = lane.models.find(model => sameModel(modelKey(model.name), key) || sameModel(modelKey(model.id), key))
      const text = hit === undefined ? undefined : multiplierOf(hit.name)
      const value = text === undefined ? undefined : /免费/u.test(text) ? 0 : Number(/[\d.]+/u.exec(text.split('→').pop() ?? '')?.[0])
      if (value !== undefined && Number.isFinite(value) && Math.abs(value - multiplier) < 0.005) points += 4
    }
    if (lane.metered && (lane.total ?? 0) > 0) points += 2
    if (lane.accounts > 0) points += 1
    return points
  }
  const best = [...candidates].sort((a, b) => score(b) - score(a))[0]
  if (best !== undefined) return { lane: best, why: candidates.length > 1 ? '模型目录（多家都有，按倍率和余额推断）' : '模型目录', candidates }
  // 5. 兜底：优先使用服务端记录的本会话真实渠道，其次使用宿主当前选择里的 provider；
  //    避免非 WorkBuddy 渠道（如登录渠道、聚合渠道、免密渠道、外部插件渠道）误报「未连接渠道」。
  const fallbackChannelId = (() => {
    if (raw.sessionRoute?.known === true && raw.sessionRoute.channel !== '') {
      return brandKey(raw.sessionRoute.channel, raw.sessionRoute.region)
    }
    if (provider !== undefined) return normalizeProviderId(provider)
    return ''
  })()
  if (fallbackChannelId !== '') {
    const why = raw.sessionRoute?.known === true && raw.sessionRoute.channel !== '' ? '本会话归属' : '当前选择'
    const existing = lanes.get(fallbackChannelId)
    if (existing !== undefined) return { lane: existing, why, candidates }
    return {
      lane: {
        id: fallbackChannelId,
        name: brandName(fallbackChannelId),
        total: undefined,
        unit: '',
        metered: false,
        accounts: 0,
        accountItems: [],
        spent: undefined,
        tokensToday: 0,
        served: false,
        models: [],
      },
      why,
      candidates,
    }
  }
  return { lane: undefined, why: '', candidates }
}

/** 把一次轮询的原始数据和当前模型合成卡片。 */
function compose(
  raw: Raw,
  live: ReadonlyMap<string, number>,
  caption: { model: string; multiplier: number | undefined } | undefined,
  poolMultiplier: number | undefined,
  liveBalances?: ReadonlyMap<string, readonly PackBalance[]>,
): Snapshot {
  const lanes = buildLanes(raw, live, liveBalances)
  const model = caption?.model || (raw.sessionRoute?.known === true ? raw.sessionRoute.model : '')
  const multiplier = caption?.multiplier ?? poolMultiplier
  const { lane, why, candidates } = pickLane(model, multiplier, raw, lanes)
  const all = candidates.filter(row => row.id !== lane?.id && (row.accounts > 0 || row.total !== undefined))
  const usedChannels = [...lanes.values()].filter(row => row.served)
  const baseline = lane === undefined
    ? 0
    : lane.quotaTotal ?? ((lane.total ?? 0) + (lane.spent ?? 0))
  return {
    channel: lane,
    all,
    why,
    model,
    multiplier,
    baseline,
    usedChannels,
    noStore: readStoredLanes().lanes.length === 0,
  }
}

/**
 * 本会话的归属：哪家、哪个号。
 *
 * 与卡片上「当前模型走哪家」是两件事，所以是两次读：卡片那半是猜出来的（按模型名
 * 对渠道、对倍率、对余额，`compose` 里四条依据），而这半是**记下来的**——池子真的
 * 把这一轮交给了哪个号，只有服务端知道。用户问「我这个会话用的是谁的号」时，
 * 猜出来的答案不算答案。
 */
export interface SessionRouteAnswer {
  known: boolean
  channel: string
  region: string
  model: string
  account: string
  at: number
  /**
   * 这个会话被用户固定的账号 id（服务端记下的 pin），没有固定时 undefined。
   *
   * 和 `account` 分开：`account` 是实际服务者的 label，pin 是用户「只让/优先让这个号
   * 服务」的选择。角标要靠它区分「用户固定到这个号」和「池子正好轮换到这个号」。
   */
  pinnedAccountId?: string | undefined
}

/** 读一次会话归属。失败一律读成「未知」：这是角标上的小字，不是错误页。 */
async function fetchSessionRoute(sessionId: string): Promise<SessionRouteAnswer | undefined> {
  const url = `${POOL_SESSION_ROUTE_PATH}?sessionId=${encodeURIComponent(sessionId)}`
  const response = await fetch(url, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
    .catch(() => undefined)
  if (response === undefined || !response.ok) return undefined
  const body = await response.json().catch(() => undefined) as Record<string, unknown> | undefined
  if (body === undefined) return undefined
  const pinnedAccountId = typeof body['pinnedAccountId'] === 'string' && body['pinnedAccountId'] !== ''
    ? body['pinnedAccountId'] as string
    : undefined
  if (body['known'] !== true) {
    return { known: false, channel: '', region: '', model: '', account: '', at: 0, pinnedAccountId }
  }
  const text = (key: string): string => (typeof body[key] === 'string' ? body[key] as string : '')
  return {
    known: true,
    channel: text('channel'),
    region: text('region'),
    model: text('model'),
    account: text('account'),
    at: typeof body['at'] === 'number' ? body['at'] as number : 0,
    pinnedAccountId,
  }
}

/**
 * 一个会话的账号列表里，用来显示的那一行文字。
 *
 * 优先用户看得懂的 label，其次昵称，最后才是 id —— 和账号池卡片上的顺序一致。
 */
function accountLabel(account: { id: string; label?: string; nickname?: string }): string {
  return (account.label || account.nickname || account.id).trim() || account.id
}

/** 账号池状态里的一行，够下拉框用就行（不复制整份凭据状态）。 */
interface AccountChoice {
  id: string
  label: string
}

/** 从 `POOL_STATUS_PATH` 的原始响应里取账号列表；别的形状一律读成空，不让坏数据撑破面板。 */
function accountChoicesOf(status: Record<string, unknown> | undefined): AccountChoice[] {
  if (status === undefined) return []
  const accounts = status['accounts']
  if (!Array.isArray(accounts)) return []
  const choices: AccountChoice[] = []
  const seen = new Set<string>()
  for (const raw of accounts) {
    if (raw === null || typeof raw !== 'object') continue
    const row = raw as Record<string, unknown>
    const id = typeof row['id'] === 'string' ? row['id'] as string : ''
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    const label = typeof row['label'] === 'string' ? row['label'] as string : ''
    const nickname = typeof row['nickname'] === 'string' ? row['nickname'] as string : ''
    choices.push({ id, label: accountLabel({ id, label, nickname }) })
  }
  return choices
}

/**
 * 当前下拉框里该选哪一项。
 *
 * 固定优先（用户明确选过）；没固定但服务端记下了实际服务者时，按 label 反查它的 id，
 * 让下拉框显示「现在这个号」而不是空白 —— 但底层仍是自动切换（value 不是 pin）。
 * 两者都没有就回到「自动（不固定）」。
 */
function selectValueOf(pinnedId: string | undefined, accountName: string, choices: readonly AccountChoice[]): string {
  if (pinnedId !== undefined && pinnedId !== '') return pinnedId
  if (accountName === '') return ''
  const matched = choices.find(choice => choice.label === accountName || choice.id === accountName)
  return matched?.id ?? ''
}

/**
 * Geometric status mark paired with colour so state is never communicated by
 * colour alone (filled dot = ok, triangle = low, barred ring = empty,
 * exclamation = error, dashed ring = no data, arc = loading, diamond = unmetered).
 */
function QuotaToneMark({ tone }: { readonly tone: QuotaTone }): ReactElement {
  return (
    <svg viewBox="0 0 8 8" width="8" height="8" aria-hidden="true">
      {tone === 'ok' ? <circle cx="4" cy="4" r="3" fill="currentColor" />
        : tone === 'low' ? <path d="M4 1L7.3 6.8H.7L4 1Z" fill="currentColor" />
          : tone === 'error' ? (
            <>
              <circle cx="4" cy="4" r="3.5" fill="currentColor" />
              <path d="M4 2v2.2M4 5.7h.01" stroke="#fff" strokeWidth="1.2" strokeLinecap="round" />
            </>
          )
            : tone === 'empty' ? (
              <>
                <circle cx="4" cy="4" r="2.8" fill="none" stroke="currentColor" strokeWidth="1.2" />
                <path d="M2.5 4h3" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
              </>
            )
              : tone === 'nodata' ? (
                <circle cx="4" cy="4" r="2.8" fill="none" stroke="currentColor" strokeWidth="1.15" strokeDasharray="1.6 1.2" />
              )
                : tone === 'loading' ? (
                  <path d="M4 1.2a2.8 2.8 0 012.8 2.8" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
                )
                  : <path d="M4 1.2L6.8 4L4 6.8L1.2 4Z" fill="none" stroke="currentColor" strokeWidth="1.2" />}
    </svg>
  )
}

/** Split a formatted balance into numeric part and unit for clearer hierarchy. */
function splitBalance(value: number, unit: string): { num: string; unit: string } {
  if (unit === 'token') return { num: wan(value), unit: 'token' }
  if (unit === '%') return { num: `${String(Math.round(value))}%`, unit: '' }
  if (unit === '美元') return { num: `$${value.toFixed(2)}`, unit: 'USD' }
  return { num: grouped(value), unit }
}

export function CreditDot(input: {
  readonly t?: Translate | undefined
  /**
   * The DSH Session this composer belongs to.
   *
   * Delivered by the slot framework, not by this plugin: `conversation.composer.dock`
   * is declared `scope: 'session'`, so `sessionId` is one of its standard props.
   */
  readonly sessionId?: string | undefined
}): ReactElement | null {
  const { t, sessionId } = input
  const [snapshot, setSnapshot] = useState<Snapshot | undefined>(undefined)
  /**
   * 实时路由轨迹（阶段 A4 实时视图）：最近几次请求怎么路由的。
   * 只在弹窗打开时轮询，关闭时停；读失败就当没有，不影响积分信息。
   */
  const [routeTrace, setRouteTrace] = useState<{
    seq: number
    routes: readonly {
      seq: number; model: string; servedBy?: string; steps: readonly {
        member: string; outcome: string; kind?: string; status?: number
      }[]
    }[]
  } | undefined>(undefined)
  const [open, setOpen] = useState(false)
  const [failed, setFailed] = useState(false)
  const [route, setRoute] = useState<SessionRouteAnswer | undefined>(undefined)
  /** 账号池状态里的账号列表，下拉框的选项；和 status 同一次请求拿到，不另发请求。 */
  const [accountChoices, setAccountChoices] = useState<readonly AccountChoice[]>([])
  /** 本地记下的固定账号 id：POST 成功后立刻更新；刷新后由 GET 的 pinnedAccountId 补上。 */
  const [pinnedId, setPinnedId] = useState<string | undefined>(undefined)
  /** 固定 / 取消失败时的一行小字，和读取失败一样不弹错误页。 */
  const [pinFailed, setPinFailed] = useState(false)
  const anchorRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ top: number; left: number } | undefined>(undefined)
  const mounted = useRef(true)
  /** 最近一次轮询的原始数据：换模型时直接拿它重新认渠道，不再发请求 */
  const rawRef = useRef<Raw | undefined>(undefined)
  /** 向 pack 现读到的余额（只读当前那一家），渠道 id → 余额 */
  const liveRef = useRef<Map<string, number>>(new Map())
  /** 向 pack 现读到的账号余额明细，渠道 id → PackBalance[] */
  const liveBalancesRef = useRef<Map<string, readonly PackBalance[]>>(new Map())
  const liveAtRef = useRef<Map<string, number>>(new Map())
  /** 已用 / 剩余视角切换，持久化到 localStorage。 */
  const [viewMode, setViewModeState] = useState<'remaining' | 'used'>(() => {
    try {
      return globalThis.localStorage?.getItem('dsh-xdpool.dot.viewMode') === 'used' ? 'used' : 'remaining'
    } catch {
      return 'remaining'
    }
  })
  const setViewMode = useCallback((next: 'remaining' | 'used'): void => {
    setViewModeState(next)
    try { globalThis.localStorage?.setItem('dsh-xdpool.dot.viewMode', next) } catch { /* ignore */ }
  }, [])
  /** 最近一次成功刷新时间（用于卡片底栏显示）。 */
  const [updatedAt, setUpdatedAt] = useState<number | undefined>(undefined)
  /** 正在切换首选/固定账号的 id。 */
  const [switchingAccountId, setSwitchingAccountId] = useState<string | undefined>(undefined)
  /**
   * 刚刚切换成功的 pack 账号。
   *
   * pack 渠道的「当前账号」就是账号数组的顺序（`account.reorder` 的持久化结果），
   * 但本弹窗的账号列表来自账号池页存下的快照，切换后它要等那次页面重读才会变。
   * 这个标记只用于本次弹窗内把「刚切过去的那个号」画成当前项；它写在一次真实
   * 成功的持久化之后，不是先画后写。
   */
  const [switchedAccountId, setSwitchedAccountId] = useState<string | undefined>(undefined)
  /** 这个「刚切换」属于哪条 lane：别的渠道的残留不能染指当前列表。 */
  const [switchedLaneId, setSwitchedLaneId] = useState<string | undefined>(undefined)
  /**
   * 切换那一刻，数据里原本的首选是谁。
   *
   * 用于区分两种「数据看起来没变」：
   *   · 数据仍是旧的首选 → 这是刚切换、快照还没刷新，应显示 switched；
   *   · 数据已经变成另一个人 → 用户在别处重新设了首选，switched 必须让位。
   * 没有这一格，残留的 switched 会和外部设置的首选同时高亮。
   */
  const switchedBasePreferredIdRef = useRef<string | undefined>(undefined)
  /** 切换失败的原始原因：面板上要能看到「为什么」，而不是只有一句「固定失败」。 */
  const [switchError, setSwitchError] = useState<string | undefined>(undefined)
  /** 上一轮 poll 里还在冷却的免费模型；和这一轮比就能看出「刚恢复」。 */
  const prevFreeCooldownRef = useRef<FreeCooldownSnapshot | undefined>(undefined)
  /** 最近提示过一次的 (账号, 模型) → 时间，30 秒内不重复提示同一条。 */
  const recoveryNotifiedAtRef = useRef<Map<string, number>>(new Map())
  /** 当前要显示的恢复提醒；点过「切换」后清掉。 */
  const [recoveryNotice, setRecoveryNotice] = useState<FreeRecoveryNotice | undefined>(undefined)
  /** 刚点过「切换」的账号名，用来在原提醒的位置显示一句确认。 */
  const [recoverySwitchedTo, setRecoverySwitchedTo] = useState<string | undefined>(undefined)

  /** 用手上的数据重新合成卡片（换模型、现读余额回来时调用）。 */
  const recompose = useCallback((): void => {
    const raw = rawRef.current
    if (raw === undefined || !mounted.current) return
    const caption = readSelectedCaption()
    const statusModels = raw.status?.['models']
    const models = Array.isArray(statusModels) ? statusModels as Record<string, unknown>[] : []
    const chosen = caption?.model ?? ''
    const row = chosen === '' ? undefined : models.find(candidate => candidate['id'] === chosen || candidate['name'] === chosen)
    const poolMultiplier = typeof row?.['multiplier'] === 'number' ? row['multiplier'] as number : undefined
    const next = compose(raw, liveRef.current, caption, poolMultiplier, liveBalancesRef.current)
    setSnapshot(next)
    /*
     * The lane total is authoritative from the status document itself. When it
     * differs from the balance we last read from the pack, refresh the live value
     * and recompose — otherwise the dot keeps showing the old number after a
     * WorkBuddy account change until the next poll (#205).
     */
    const creditLane = next.channel
    const creditKey = creditLane === undefined ? undefined : creditLane.id
    if (creditLane !== undefined && creditLane.metered && creditLane.total !== undefined
      && creditKey !== undefined && liveRef.current.get(creditKey) !== creditLane.total) {
      liveRef.current.set(creditKey, creditLane.total)
      setSnapshot(compose(raw, liveRef.current, caption, poolMultiplier, liveBalancesRef.current))
    }
    /* 当前渠道是走 pack 的登录渠道：现读一次它的余额（45 秒内不重复） */
    const lane = next.channel
    if (lane !== undefined && lane.metered && !OWN_WALLET.has(lane.id)
      && Date.now() - (liveAtRef.current.get(lane.id) ?? 0) > POLL_MS) {
      liveAtRef.current.set(lane.id, Date.now())
      void callPack('credits.balances', { provider: lane.id })
        .then(envelope => {
          if (!envelope.ok) return
          const balances = balancesFrom(envelope)
          if (balances.length > 0) liveBalancesRef.current.set(lane.id, balances)
          const total = balancesTotal(balances)
          if (total !== undefined) liveRef.current.set(lane.id, total)
          if (balances.length > 0 || total !== undefined) recompose()
        })
        .catch(() => undefined)
    }
  }, [])

  /** 弹窗打开时每 5 秒读一次路由轨迹；关闭即停。 */
  useEffect(() => {
    if (!open) return
    let alive = true
    const read = (): void => {
      fetch(`${POOL_ROUTE_TRACE_PATH}?limit=4`, { headers: { accept: 'application/json' } })
        .then(response => response.ok ? response.json() : undefined)
        .then((body: unknown) => {
          if (alive && body !== undefined && typeof body === 'object' && Array.isArray((body as { routes?: unknown }).routes)) {
            setRouteTrace(body as typeof routeTrace)
          }
        })
        .catch(() => undefined)
    }
    read()
    const timer = setInterval(read, 5000)
    return () => { alive = false; clearInterval(timer) }
  }, [open])

  const load = useCallback(async (): Promise<void> => {
    try {
      const [statusCnRes, statusGlobalRes, spendRes, usageRes] = await Promise.all([
        fetch(`${POOL_STATUS_PATH}?region=cn`, { headers: { accept: 'application/json' } }).catch(() => undefined),
        fetch(`${POOL_STATUS_PATH}?region=global`, { headers: { accept: 'application/json' } }).catch(() => undefined),
        fetch(`${POOL_CREDITS_SPEND_PATH}?days=1`, { headers: { accept: 'application/json' } }).catch(() => undefined),
        fetch(POOL_USAGE_PATH, { headers: { accept: 'application/json' }, credentials: 'same-origin' }).catch(() => undefined),
      ])
      if (!mounted.current) return
      const [statusCn, statusGlobal] = await Promise.all([
        statusCnRes?.ok === true ? await statusCnRes.json().catch(() => undefined) as Record<string, unknown> | undefined : undefined,
        statusGlobalRes?.ok === true ? await statusGlobalRes.json().catch(() => undefined) as Record<string, unknown> | undefined : undefined,
      ])
      const status = statusCn ?? statusGlobal
      /*
       * The two regions each publish their own accounts. Merge them by id so the
       * dot sees every WorkBuddy account: fetching only one region used to hide
       * the other entirely (#205).
       */
      if (status !== undefined) {
        const seen = new Set<string>()
        const merged: unknown[] = []
        const addAccounts = (list: unknown): void => {
          for (const row of Array.isArray(list) ? list : []) {
            const id = row !== null && typeof row === 'object' ? (row as Record<string, unknown>)['id'] : undefined
            if (typeof id === 'string') {
              if (seen.has(id)) continue
              seen.add(id)
            }
            merged.push(row)
          }
        }
        addAccounts(status['accounts'])
        addAccounts(statusGlobal?.['accounts'])
        status['accounts'] = merged
      }

      /* 今天每家渠道花了多少（activeChannels：今天真正服务过请求的渠道） */
      const activeChannels = new Set<string>()
      const spendChannels: Raw['spendChannels'][number][] = []
      const spendRows: Raw['spendRows'][number][] = []
      if (spendRes !== undefined && spendRes.ok) {
        const spend = await spendRes.json().catch(() => undefined) as { channels?: unknown; rows?: unknown } | undefined
        const spendChannelList = spend?.channels
        const spendRowList = spend?.rows
        for (const item of Array.isArray(spendChannelList) ? spendChannelList as unknown[] : []) {
          if (item === null || typeof item !== 'object') continue
          const record = item as Record<string, unknown>
          const rawId = record['channel']
          const id = typeof rawId === 'string' ? rawId : ''
          if (id === '') continue
          const num = (key: string): number => {
            const value = record[key]
            return typeof value === 'number' && Number.isFinite(value) ? value : 0
          }
          const credits = record['credits']
          const requests = num('requests')
          if (requests > 0) activeChannels.add(id)
          spendChannels.push({
            channel: id,
            // 0 积分但有调用：这家的模型没有公布系数，不是「没花」
            credits: typeof credits === 'number' && Number.isFinite(credits) && (credits > 0 || num('unpricedModels') === 0)
              ? Math.round(credits * 100) / 100
              : undefined,
            requests,
            tokens: num('inputTokens') + num('outputTokens') + num('cacheTokens'),
          })
        }
        for (const item of Array.isArray(spendRowList) ? spendRowList as unknown[] : []) {
          if (item === null || typeof item !== 'object') continue
          const record = item as Record<string, unknown>
          const rowChannel = record['channel']
          const rowModel = record['model']
          if (typeof rowChannel !== 'string' || typeof rowModel !== 'string') continue
          spendRows.push({
            channel: rowChannel,
            model: rowModel,
            requests: typeof record['requests'] === 'number' ? record['requests'] : 0,
          })
        }
      }
      const usage: Raw['usage'][number][] = []
      if (usageRes !== undefined && usageRes.ok) {
        const body = await usageRes.json().catch(() => undefined) as { entries?: unknown } | undefined
        const entries = body?.entries
        for (const item of Array.isArray(entries) ? entries as unknown[] : []) {
          if (item === null || typeof item !== 'object') continue
          const record = item as Record<string, unknown>
          const callModel = record['model']
          const callAt = record['at']
          const callChannel = record['channel']
          const callRegion = record['region']
          if (typeof callModel !== 'string' || typeof callAt !== 'number') continue
          usage.push({
            channel: typeof callChannel === 'string' ? callChannel : '',
            region: typeof callRegion === 'string' ? callRegion : '',
            model: callModel,
            at: callAt,
          })
        }
      }
      if (!mounted.current) return
      if (status === undefined && spendChannels.length === 0 && usage.length === 0 && readStoredLanes().lanes.length === 0) {
        throw new Error('nothing readable')
      }
      rawRef.current = { status, spendChannels, spendRows, usage }
      setAccountChoices(accountChoicesOf(status))
      void activeChannels
      /*
        免费额度恢复提醒：只用这一次 poll 已经拿到的 status.accounts，不另发请求。
        上一轮有冷却、这一轮没了（到期从列表消失或 until 已过），且账号现在可用，
        就是「刚恢复」；30 秒内同一条不重复提示。
      */
      const now = Date.now()
      // 这一轮没读到 status 就保持上一轮的快照：一次网络抖动读成「全部恢复」
      // 会弹出假提醒，比晚 45 秒才提示糟糕得多。
      if (status !== undefined) {
        const currentCooldowns = freeCooldownSnapshotOf(status, now)
        const previousCooldowns = prevFreeCooldownRef.current
        prevFreeCooldownRef.current = currentCooldowns
        if (previousCooldowns !== undefined) {
          const recovered = detectFreeRecoveries(previousCooldowns, currentCooldowns)
          const fresh = recovered.find(entry => {
            const key = `${entry.accountId}\u0000${entry.modelId}`
            const last = recoveryNotifiedAtRef.current.get(key) ?? 0
            return now - last >= RECOVERY_NOTICE_COOLDOWN_MS
          })
          if (fresh !== undefined) {
            recoveryNotifiedAtRef.current.set(`${fresh.accountId}\u0000${fresh.modelId}`, now)
            setRecoveryNotice(fresh)
          }
        }
      }
      /*
        会话归属单独一读，和上面三个并发请求分开。

        这不是能合并进 `Promise.all` 的一条：会话 id 可能没有（在没有会话的
        hero 页、在做兼容的宿主上），而上面三个请求无论如何都要发。为了一个
        可有可无的小字，让整张卡片依赖它的成败，是最容易被一次 404 打掉的做法。
      */
      if (sessionId !== undefined && sessionId !== '') {
        const answered = await fetchSessionRoute(sessionId).catch(() => undefined)
        if (mounted.current) {
          setRoute(answered)
          if (rawRef.current !== undefined) rawRef.current = { ...rawRef.current, sessionRoute: answered }
          // 服务端是 pin 的权威来源：刷新后从这里补回真实的固定状态，
          // 也在外部取消（别的标签页）后跟着回退，不让本地状态说谎。
          if (answered !== undefined) setPinnedId(answered.pinnedAccountId)
        }
      }
      recompose()
      setFailed(false)
      setUpdatedAt(Date.now())
    } catch {
      if (mounted.current) setFailed(true)
    }
    // `sessionId` is a dependency because the id is what the route is asked
    // about: a session switch must re-ask, not reuse the previous chat's answer.
  }, [recompose, sessionId])

  /**
   * 固定 / 取消这个会话的账号。
   *
   * POST 是写操作，和只读的归属分开：成功就本地记下新 pin、重新读一次归属，让
   * 「已固定」和下拉框的选中项立刻跟上；失败只写一行小字，不把角标或面板打掉。
   */
  const changePin = useCallback(async (value: string): Promise<void> => {
    if (sessionId === undefined || sessionId === '') return
    const accountId = value === '' ? null : value
    try {
      const response = await fetch(
        `${POOL_SESSION_PIN_PATH}?sessionId=${encodeURIComponent(sessionId)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ accountId }),
        },
      )
      if (!response.ok) throw new Error('pin rejected')
      if (!mounted.current) return
      setPinnedId(accountId ?? undefined)
      setPinFailed(false)
      // 重新读一次归属：固定后服务端可能立刻换了服务者，角标要显示真值。
      const answered = await fetchSessionRoute(sessionId).catch(() => undefined)
      if (mounted.current) setRoute(answered)
    } catch {
      if (mounted.current) setPinFailed(true)
    }
  }, [sessionId])

  /**
   * 在小卡片里一键切换同渠道的不同账号：
   *   - WorkBuddy 池且有 sessionId：走会话固定（再次点击已固定账号则取消固定回到自动）；
   *   - WorkBuddy 池但无 sessionId：走 POOL_ACCOUNT_PREFER_PATH 设为首选账号；
   *   - 其他登录渠道（pack 管的）：走 pack 的 `account.reorder`。
   *
   * 最后一条是这次的修复：pack 渠道**没有** preferred 字段，它按账号数组顺序
   * 取号，所以“切换”= 把这号排到第一。以前这里一律发 WorkBuddy 的 pin 路由，
   * 那条路由只认池里的账号 id，pack 账号一律 400 —— 于是按钮只会亮一下
   * 「固定失败」，账号根本没变。
   */
  /** 数据侧唯一首选：正常一个 lane 只会命中一个 id。 */
  const preferredIdOfLane = (lane: Lane): string | undefined =>
    lane.accountItems.find(item => item.preferred === true)?.id

  const switchChannelAccount = useCallback(async (lane: Lane, accountId: string): Promise<void> => {
    const laneId = lane.id
    setSwitchingAccountId(accountId)
    setSwitchError(undefined)
    try {
      /*
       * 记下切换前的首选，切换成功后据此判断“数据是否被外部改过”：
       * 数据仍是这个值 = 本地快照还没刷新，显示刚切过去的号；
       * 数据变成别人 = 用户在详情页重新设了首选，switched 必须让位。
       */
      switchedBasePreferredIdRef.current = preferredIdOfLane(lane)
      const isWorkBuddy = laneId === 'buddy' || laneId === 'workbuddy'
      if (isWorkBuddy) {
        if (sessionId !== undefined && sessionId !== '') {
          const nextPin = pinnedId === accountId ? '' : accountId
          await changePin(nextPin)
          return
        }
        /* 池内账号的首选是插件自己的 pin（pack 对这两条 lane stand down）。 */
        const response = await fetch(POOL_ACCOUNT_PREFER_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ accountId }),
        })
        if (!response.ok) {
          const body = await response.json().catch(() => undefined) as { error?: unknown } | undefined
          throw new Error(typeof body?.error === 'string' && body.error !== ''
            ? body.error
            : `HTTP ${String(response.status)}`)
        }
        if (mounted.current) {
          setPinFailed(false)
          setSwitchedAccountId(accountId)
          setSwitchedLaneId(laneId)
          await load()
        }
        return
      }
      const orderedIds = [accountId, ...lane.accountItems.map(item => item.id).filter(id => id !== accountId)]
      const envelope = await callPack('account.reorder', { provider: laneId, orderedIds })
      if (envelope.ok !== true) throw new Error(envelope.error?.message ?? '渠道拒绝调整账号顺序')
      if (mounted.current) {
        setPinFailed(false)
        setSwitchedAccountId(accountId)
        setSwitchedLaneId(laneId)
        await load()
      }
    } catch (cause: unknown) {
      if (mounted.current) {
        setPinFailed(true)
        setSwitchError(cause instanceof Error ? cause.message : String(cause))
      }
    } finally {
      if (mounted.current) setSwitchingAccountId(undefined)
    }
  }, [changePin, load, pinnedId, sessionId])

  /**
   * 提醒上的「切换」：固定到刚恢复免费额度的那个号，复用已有的 pin POST。
   *
   * 只有真有会话 id 才有意义（pin 是按会话记的）；提醒本身先收起来，
   * 固定结果由下拉框上的「已固定」和账号名表达，不再反复问用户点不点。
   */
  const switchToFreeAccount = useCallback((notice: FreeRecoveryNotice): void => {
    setRecoveryNotice(undefined)
    void changePin(notice.accountId)
    setRecoverySwitchedTo(notice.accountName)
  }, [changePin])

  /*
   * 外部改首选后清掉本地残留。
   *
   * 在渠道详情页把另一个号设为首选时，数据里的 preferred 会换人；本弹窗若还留着
   * 上一次「切换」的 switchedAccountId，两张卡就会同时画成「首选」。这里一旦发现
   * 数据换成了与切换时不同的人，就让 switched 让位给数据。
   */
  useEffect(() => {
    if (switchedAccountId === undefined) return
    const lane = snapshot?.channel
    if (lane === undefined) return
    const nowPreferred = lane.accountItems.find(item => item.preferred === true)?.id
    if (nowPreferred !== undefined && nowPreferred !== switchedBasePreferredIdRef.current) {
      setSwitchedAccountId(undefined)
      setSwitchedLaneId(undefined)
    }
  }, [snapshot, switchedAccountId])

  useEffect(() => {
    mounted.current = true
    void load()
    const timer = window.setInterval(() => { void load() }, POLL_MS)
    return () => {
      mounted.current = false
      window.clearInterval(timer)
    }
  }, [load])

  /** 「已固定到免费账号」只是一句带过确认，几秒后自己收起，不长期占输入框那一行。 */
  useEffect(() => {
    if (recoverySwitchedTo === undefined) return undefined
    const timer = window.setTimeout(() => { setRecoverySwitchedTo(undefined) }, 6_000)
    return () => { window.clearTimeout(timer) }
  }, [recoverySwitchedTo])

  /* 打开卡片时立刻刷新一次：读者点开就是要看现在的数 */
  useEffect(() => {
    if (open) void load()
  }, [open, load])

  /**
   * 跟着输入框里的模型变。
   *
   * 余额 45 秒轮询一次就够，模型却是用户一选就变。MutationObserver 在按钮文字变化时
   * 触发，用手上的数据重新认渠道，不发网络请求；合并到下一帧，一次重渲染只算一次。
   */
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return undefined
    let scheduled = false
    let lastModel = readSelectedModel()
    const sync = (): void => {
      scheduled = false
      if (!mounted.current) return
      const next = readSelectedModel()
      if (next === '' || next === lastModel) return
      lastModel = next
      recompose()
    }
    const observer = new MutationObserver(() => {
      if (scheduled) return
      scheduled = true
      window.requestAnimationFrame(sync)
    })
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['data-model-id', 'title'],
    })
    return () => { observer.disconnect() }
  }, [recompose])

  /**
   * Place the panel above the dot.
   *
   * Measured rather than CSS-anchored because the composer row can be at the bottom of
   * the viewport, and a panel that opens downward would be clipped by it. `side: top`
   * with a viewport clamp is the same rule the host's own meters follow.
   */
  useLayoutEffect(() => {
    if (!open) { setPos(undefined); return }
    const anchor = anchorRef.current
    if (anchor === null) return
    const box = anchor.getBoundingClientRect()
    /**
     * The panel sizes to its content (`width: max-content`), so its width can only be
     * read AFTER it has rendered. A hard-coded number here was what made a short line of
     * text sit in a 300px box: the width came from this layout maths rather than from
     * what the text needed. Measuring the element keeps the two in step.
     *
     * Falling back to 200 when the ref is not attached yet (first frame) is safe: the
     * effect re-runs on `open`, and the panel is `visibility: hidden` until `pos` exists.
     */
    const width = panelRef.current?.offsetWidth ?? 200
    const margin = 8
    const left = Math.min(
      Math.max(margin, box.left + box.width / 2 - width / 2),
      Math.max(margin, window.innerWidth - width - margin),
    )
    // Above the dot by default; if there is no room, below it.
    const panelHeight = panelRef.current?.offsetHeight ?? 240
    const above = box.top - panelHeight - 8
    const top = above >= margin ? above : box.bottom + 8
    setPos({ top, left })
  }, [open])

  /**
   * Re-measure once the panel has painted.
   *
   * `width: max-content` means the first pass measures a zero-width element: the panel is
   * attached but `pos` is still undefined, so it is laid out at its min-width. Re-running
   * after the content exists is what makes the width follow the text rather than the
   * placeholder. Keyed on the model and the channel so a longer name (a real possibility
   * with a `· 14,031` suffix) triggers a fresh measurement.
   */
  useLayoutEffect(() => {
    if (!open) return
    const anchor = anchorRef.current
    const panel = panelRef.current
    if (anchor === null || panel === null) return
    const box = anchor.getBoundingClientRect()
    const width = panel.offsetWidth
    const margin = 8
    const left = Math.min(
      Math.max(margin, box.left + box.width / 2 - width / 2),
      Math.max(margin, window.innerWidth - width - margin),
    )
    const above = box.top - panel.offsetHeight - 8
    setPos(current => {
      if (current === undefined) return current
      const top = above >= margin ? above : box.bottom + 8
      // Skip the write when nothing moved: an identical setState still schedules a render.
      if (current.top === top && current.left === left) return current
      return { top, left }
    })
  }, [open, snapshot?.model, snapshot?.channel?.total, snapshot?.channel?.spent])

  /** Outside click and Escape, the two ways any popover on this host closes. */
  useEffect(() => {
    if (!open) return undefined
    const onPointer = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (target === null) return
      if (anchorRef.current?.contains(target) === true) return
      if (panelRef.current?.contains(target) === true) return
      setOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onPointer, true)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onPointer, true)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])


  /*
    小图标永远画出来，读不到数据时在卡片里说明 —— 否则新会话点下去是一个空框。

    颜色三种：
      alive  当前渠道还有余额（绿）
      empty  没余额，或者读不到（灰）—— 读不到不能说「还有」
      none   当前渠道本来就不按积分计费（免密通道、填 key 的聚合厂商）
  */
  const ready = snapshot !== undefined && !failed
  /** 会话归属存在，且这个会话有 id —— 只有这时下拉框才是真控件，不是摆设。 */
  const routeKnown = route !== undefined && route.known && sessionId !== undefined && sessionId !== ''
  /** 已经固定了账号（本地刚设，或服务端读回来的）。 */
  const isPinned = pinnedId !== undefined && pinnedId !== ''
  /** 当前账号行上显示的固定标记，短到能塞进角标旁的两行里。 */
  const pinnedBadge = isPinned
    ? <span className="dsm-xdpool-dotpin" title={t?.('dot.accountPinned') ?? '已固定，不会自动切换'}>📌 {t?.('dot.pinnedShort') ?? '固定'}</span>
    : null
  /** 下拉框当前值：固定优先，其次按实际服务者的 label 反查 id，都没有就是自动。 */
  const selectedAccount = selectValueOf(pinnedId, route?.account ?? '', accountChoices)
  const total = snapshot?.channel?.total ?? 0
  const alive = ready && snapshot.channel !== undefined && snapshot.channel.metered && total > 0
  const unmetered = ready && snapshot.channel !== undefined && !snapshot.channel.metered
  const state = alive ? 'alive' : unmetered ? 'none' : 'empty'
  const lane = ready ? snapshot.channel : undefined
  const tone = resolveQuotaTone({
    failed,
    hasSnapshot: snapshot !== undefined,
    metered: lane?.metered ?? false,
    hasChannel: lane !== undefined,
    total: lane?.total,
    unit: lane?.unit ?? '',
    baseline: snapshot?.baseline ?? 0,
    spent: lane?.spent,
  })
  const toneLabel = tone === 'ok'
    ? (t?.('dot.statusOk') ?? '正常')
    : tone === 'low'
      ? (t?.('dot.statusLow') ?? '额度偏低')
      : tone === 'empty'
        ? (t?.('dot.statusEmpty') ?? '已用完')
        : tone === 'error'
          ? (t?.('dot.statusError') ?? '读取异常')
          : tone === 'nodata'
            ? (t?.('dot.statusNoData') ?? '无数据')
            : tone === 'loading'
              ? (t?.('dot.statusLoading') ?? '读取中')
              : (t?.('dot.statusUnmetered') ?? '不计积分')
  const label = alive
    ? (tone === 'low' ? toneLabel : (t?.('dot.alive') ?? '还有积分'))
    : unmetered
      ? '当前渠道不按积分计费'
      : tone === 'error' || tone === 'nodata' || tone === 'loading'
        ? toneLabel
        : (t?.('dot.empty') ?? '没有积分了')
  /** 今日已用：有定价就是积分 / token，没定价就写经它走了多少 token。 */
  const spentText = lane === undefined
    ? '—'
    : lane.spent !== undefined && lane.unit !== ''
      ? withUnit(lane.spent, lane.unit)
      : lane.tokensToday > 0
        ? `${wan(lane.tokensToday)} token`
        : lane.served ? '—' : '0'
  const fill = snapshot === undefined || snapshot.baseline <= 0 || lane === undefined || lane.total === undefined
    ? undefined
    : Math.min(100, Math.max(0, (lane.spent ?? 0) / snapshot.baseline * 100))
  const cooldownUntil = nearestCooldownUntil(rawRef.current?.status)
  const resetText = lane?.id === 'marvis'
    ? (t?.('dot.resetDaily') ?? '每日 00:00 重置')
    : cooldownUntil !== undefined
      ? (t?.('dot.resetCooldown', { time: formatResetDuration(cooldownUntil - Date.now()) })
        ?? `约 ${formatResetDuration(cooldownUntil - Date.now())} 后恢复`)
      : undefined
  /**
   * token 额度型渠道（腾讯 Marvis）。
   *
   * 它按 token 计，没有「临期 / 永久」之分，也没有可兑换的积分池 —— 所以这一档只画一条
   * 进度条，把具体用量放进进度条的上下两行，而不是套用积分的四宫格。
   */
  const tokenLane = lane !== undefined && lane.metered && lane.unit === 'token'
  /** 该渠道的额度总量：Marvis 报 `quotaTotal`，兜底用「余额 + 今日已用」。 */
  const quotaTotal = lane?.quotaTotal ?? snapshot?.baseline
  /** 已用：账本给了就用账本，否则由「起始额度 − 剩余」倒推。 */
  const quotaUsed = lane === undefined
    ? undefined
    : lane.spent ?? (snapshot !== undefined && lane.total !== undefined
      ? Math.max(0, snapshot.baseline - lane.total)
      : undefined)
  /** 进度条上方那行：具体用量，跟随顶部「已用 / 剩余」切换。 */
  const quotaText = lane === undefined || !tokenLane || quotaTotal === undefined
    ? '—'
    : viewMode === 'used'
      ? `已用 ${wan(quotaUsed ?? 0)} / ${wan(quotaTotal)} token`
      : `剩余 ${wan(lane.total ?? 0)} / ${wan(quotaTotal)} token`
  /** 进度条下方那行：token 渠道固定是每日重置说明。 */
  const progressSub = tokenLane
    ? resetText
    : lane === undefined
      ? undefined
      : lane.nearestExpiryMs !== undefined
        ? `最近到期 ${formatExpiryShort(lane.nearestExpiryMs)}`
        : resetText
  const tooltipSummary = (() => {
    const parts: string[] = [toneLabel]
    if (lane !== undefined) {
      parts.push(lane.name)
      if (!lane.metered) {
        parts.push(t?.('dot.statusUnmetered') ?? '不计积分')
      } else if (lane.total !== undefined) {
        parts.push(withUnit(lane.total, lane.unit))
        if (fill !== undefined) parts.push(`${t?.('dot.usedRatio') ?? '已用占比'} ${String(Math.round(fill))}%`)
      } else {
        parts.push('—')
      }
    }
    if (resetText !== undefined) parts.push(resetText)
    return parts.join(' · ')
  })()
  const inlineText = tone === 'loading'
    ? '…'
    : tone === 'error'
      ? toneLabel
      : lane === undefined
        ? '—'
        : !lane.metered
          ? lane.name
          : lane.total === undefined
            ? `${lane.name} —`
            : `${lane.name} ${withUnit(lane.total, lane.unit)}`
  const metric = lane !== undefined && lane.metered && lane.total !== undefined
    ? splitBalance(lane.total, lane.unit)
    : undefined

  return (
    <span
      className="dsm-xdpool-dotwrap"
      data-tone={tone}
      style={{ ['--xdpool-dot-mask' as string]: `url("${POOL_NAV_ICON_MASK_URL}")` }}
    >
      <button
        ref={anchorRef}
        type="button"
        className="dsm-xdpool-dot"
        data-state={state}
        data-tone={tone}
        aria-label={`${label}${lane === undefined ? '' : ` · ${lane.name}`}`}
        aria-expanded={open}
        title={tooltipSummary}
        onClick={() => { setOpen(current => !current) }}
      >
        {/* 插件自己的图标做遮罩，颜色与角标形状共同表达状态 */}
        <span className="dsm-xdpool-dot-glyph" aria-hidden="true" />
        <span className="dsm-xdpool-dot-badge" data-tone={tone} aria-hidden="true">
          <QuotaToneMark tone={tone} />
        </span>
      </button>
      <span
        className="dsm-xdpool-dotlabel"
        data-state={state}
        data-tone={tone}
        title={tooltipSummary}
        onClick={() => { setOpen(current => !current) }}
      >
        <span className="dsm-xdpool-dotlabel-main">{inlineText}</span>
        {tone === 'low' ? <span className="dsm-xdpool-dotlabel-tag">· {toneLabel}</span> : null}
      </span>
      {/*
        归属两行常驻在角标旁，不用点开就能看见「本会话走哪家、用哪个号」。

        这是弹出面板里那两行的同一份数据（服务端记下来的事实，不是按模型猜的）：
        面板里保留原样，这里只是一份紧凑副本，避免用户为了一个账号名去点开卡片。
        `known === false` / 读不到时不显示 —— 一个刚打开、还没说过话的会话没有
        归属可画，画占位只会让人以为它真的在用某个号。
      */}
      {route === undefined || !route.known ? null : (
        <span className="dsm-xdpool-dotroute" aria-label={t?.('dot.sessionRouteInline') ?? '本会话归属'}>
          <span className="dsm-xdpool-dotroute-line">
            <span className="dsm-xdpool-dotpanel-k">{t?.('dot.sessionChannel') ?? '本会话走'}</span>
            <span className="dsm-xdpool-dotroute-v">
              {route.channel === '' ? '—' : brandName(route.channel)}
              {route.region === '' ? '' : ` · ${route.region === 'global' ? '国际版' : '国内版'}`}
            </span>
          </span>
          <span className="dsm-xdpool-dotroute-line">
            <span className="dsm-xdpool-dotpanel-k">{t?.('dot.sessionAccount') ?? '本会话账号'}</span>
            <span
              className="dsm-xdpool-dotroute-v"
              title={route.account === '' ? (t?.('dot.sessionAccountUnknown') ?? '这个渠道的账号由它自己挑选') : route.account}
            >
              {route.account === '' ? (t?.('dot.sessionAccountUnknownShort') ?? '由渠道自行挑选') : route.account}
              {pinnedBadge}
            </span>
          </span>
        </span>
      )}
      {/*
        免费额度恢复提醒：常驻在角标旁，不用点开卡片就能看见并一键切回免费账号。
        `switchToFreeAccount` 复用面板里那条 pin POST，pin 的 fail-open 行为不变
        （服务端在该号限流时仍会自动回退，不会把会话卡死）。
      */}
      {recoveryNotice === undefined ? null : (
        <span className="dsm-xdpool-dotrecovery" role="status">
          <span className="dsm-xdpool-dotrecovery-text">
            {t?.('dot.freeRecovered', { account: recoveryNotice.accountName, model: recoveryNotice.modelName })
              ?? `免费额度已恢复：${recoveryNotice.accountName} · ${recoveryNotice.modelName}`}
          </span>
          {recoveryNotice.accountId === pinnedId ? null : (
            <button
              type="button"
              className="dsm-xdpool-dotrecovery-btn"
              onClick={() => { switchToFreeAccount(recoveryNotice) }}
            >
              {t?.('dot.freeRecoveredSwitch') ?? '切换'}
            </button>
          )}
        </span>
      )}
      {recoverySwitchedTo === undefined ? null : (
        <span className="dsm-xdpool-dotrecovery-ok" role="status">
          {t?.('dot.freeRecoveredPinned', { account: recoverySwitchedTo })
            ?? `已固定到免费账号：${recoverySwitchedTo}`}
        </span>
      )}
      {/*
        卡片 portal 到 document.body：输入框外层带 will-change: transform，
        fixed 定位会以它为参照，卡片会跑到窗口下面几百像素、还把会话区撑出一块空白。
      */}
      {!open ? null : createPortal((
        <div
          ref={panelRef}
          className="dsm-xdpool-dotpanel"
          role="dialog"
          aria-label={t?.('dot.panelTitle') ?? '本会话积分'}
          style={pos === undefined ? { visibility: 'hidden' } : { top: `${String(pos.top)}px`, left: `${String(pos.left)}px` }}
        >
          {/* 顶部栏：XD Pool 额度摘要 + 已用/剩余切换 + 手动刷新 */}
          <div className="dsm-xdpool-dotpanel-top" style={{ ['--xdpool-dot-mask' as string]: `url("${POOL_NAV_ICON_MASK_URL}")` }}>
            <div className="dsm-xdpool-dotpanel-brand">
              <span className="dsm-xdpool-dotpanel-brand-icon" aria-hidden="true" />
              <span className="dsm-xdpool-dotpanel-title">XD Pool 额度摘要</span>
            </div>
            <div className="dsm-xdpool-dotpanel-tools">
              <div className="dsm-xdpool-dotseg" role="group" aria-label="视角切换">
                <button
                  type="button"
                  className="dsm-xdpool-dotseg-btn"
                  data-active={viewMode === 'used' ? 'true' : 'false'}
                  onClick={() => { setViewMode('used') }}
                >已用</button>
                <button
                  type="button"
                  className="dsm-xdpool-dotseg-btn"
                  data-active={viewMode === 'remaining' ? 'true' : 'false'}
                  onClick={() => { setViewMode('remaining') }}
                >剩余</button>
              </div>
              <button
                type="button"
                className="dsm-xdpool-dotrefresh"
                title="立即刷新"
                aria-label="立即刷新"
                onClick={() => {
                  liveAtRef.current.clear()
                  void load()
                }}
              >
                <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M21 12a9 9 0 1 1-2.6-6.4L21 8" /><path d="M21 3v5h-5" />
                </svg>
              </button>
            </div>
          </div>

          {!ready ? (
            <div className="dsm-xdpool-dotcard">
              <div className="dsm-xdpool-dotpanel-head">
                <span className="dsm-xdpool-dotpanel-channel">{t?.('dot.panelTitle') ?? '本会话'}</span>
                <span className="dsm-xdpool-dotpanel-status" data-tone={tone}>
                  <QuotaToneMark tone={tone} />
                  <span>{toneLabel}</span>
                </span>
              </div>
              <p className="dsm-xdpool-dotpanel-hint">
                {failed
                  ? (t?.('dot.loadFailed') ?? '积分数据读取失败')
                  : (t?.('dot.loading') ?? '正在读取积分…')}
              </p>
            </div>
          ) : null}
          {!ready ? null : (
            <>
              {/* 跟随当前会话状态条 */}
              <div className="dsm-xdpool-dotbanner">
                <span className="dsm-xdpool-dotbanner-left">
                  <svg className="dsm-xdpool-dotbanner-bolt" viewBox="0 0 24 24" width="11" height="11" fill="currentColor" aria-hidden="true">
                    <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
                  </svg>
                  <span className="dsm-xdpool-dotbanner-text">
                    {lane === undefined
                      ? '未匹配当前模型渠道'
                      : `跟随当前会话：${lane.name}`}
                  </span>
                </span>
                {isPinned && routeKnown ? (
                  <button
                    type="button"
                    className="dsm-xdpool-dotbanner-action"
                    onClick={() => { void changePin('') }}
                  >恢复自动</button>
                ) : lane !== undefined && lane.accountItems.length > 1 ? (
                  <span className="dsm-xdpool-dotpanel-k-sub">点账号可切换</span>
                ) : null}
              </div>

              {/* 主渠道汇总卡片（类似 Magpie 卡片视觉 + 总积分/临期/永久/今日已用） */}
              <div className="dsm-xdpool-dotcard">
                <div className="dsm-xdpool-dotpanel-head">
                  <span className="dsm-xdpool-dotpanel-head-left">
                    <span className="dsm-xdpool-dotpanel-dot" data-tone={tone} aria-hidden="true" />
                    <span className="dsm-xdpool-dotpanel-channel" title={lane?.name}>
                      {lane === undefined
                        ? (t?.('dot.channelUnknown') ?? '没认出当前模型的渠道')
                        : lane.name}
                    </span>
                  </span>
                  <span className="dsm-xdpool-dotpanel-status" data-tone={tone}>
                    <QuotaToneMark tone={tone} />
                    <span>{toneLabel}</span>
                  </span>
                </div>
                {lane === undefined || snapshot.why === '' ? null : (
                  <span className="dsm-xdpool-dotpanel-k-sub">
                    {`依据：${snapshot.why}`}
                    {lane.accounts > 0 ? ` · ${String(lane.accounts)} 个账号` : ''}
                  </span>
                )}
                {/* 主进度条（已用 / 剩余视角切换；无数据时绝不显示虚假 0%） */}
                {lane !== undefined && lane.metered ? (
                  <>
                    <div className="dsm-xdpool-dotprog-head">
                      <span className="dsm-xdpool-dotprog-k">{tokenLane ? 'Token 额度' : '积分合计'}</span>
                      <span className="dsm-xdpool-dotprog-v">
                        {tokenLane ? (
                          <span className="dsm-xdpool-dotprog-rem">{quotaText}</span>
                        ) : (
                          <span className="dsm-xdpool-dotprog-rem">
                            {metric === undefined ? '—' : `剩余 ${metric.num}${metric.unit === '' ? '' : ` ${metric.unit}`}`}
                          </span>
                        )}
                        {fill === undefined ? null : (
                          <span className="dsm-xdpool-dotprog-pct" data-full={fill >= 85 ? 'true' : 'false'}>
                            {viewMode === 'used'
                              ? `已用 ${percentText(fill)}%`
                              : `剩余 ${percentText(Math.max(0, 100 - fill))}%`}
                          </span>
                        )}
                      </span>
                    </div>
                    {fill === undefined ? null : (
                      <div className="dsm-xdpool-dotbar" role="img" aria-label={t?.('dot.barLabel') ?? '今日已用占比'}>
                        <div
                          className="dsm-xdpool-dotbar-fill"
                          data-full={fill >= 90 ? 'true' : 'false'}
                          style={{ width: `${String(viewMode === 'used' ? fill : Math.max(0, 100 - fill))}%` }}
                        />
                      </div>
                    )}
                    {progressSub === undefined ? null : (
                      <div className="dsm-xdpool-dotprog-sub">{progressSub}</div>
                    )}
                  </>
                ) : null}
                {/* 4 格汇总指标：所有账号总积分 / 临期积分 / 永久积分 / 今日已用 */}
                {lane !== undefined && !tokenLane ? (
                  <div className="dsm-xdpool-dotgrid">
                    <div className="dsm-xdpool-dotstat">
                      <span className="dsm-xdpool-dotstat-k">总剩余</span>
                      <span className="dsm-xdpool-dotstat-v" data-accent={tone === 'low' ? 'warn' : tone === 'ok' ? 'ok' : undefined}>
                        {!lane.metered ? '不计积分' : lane.total === undefined ? '—' : withUnit(lane.total, lane.unit)}
                      </span>
                    </div>
                    <div className="dsm-xdpool-dotstat">
                      <span className="dsm-xdpool-dotstat-k">{t?.('dot.spentToday') ?? '今日已用'}</span>
                      <span className="dsm-xdpool-dotstat-v">
                        {lane.quotaTotal === undefined ? spentText : `${spentText} / ${wan(lane.quotaTotal)}`}
                      </span>
                    </div>
                    <div className="dsm-xdpool-dotstat">
                      <span className="dsm-xdpool-dotstat-k">临期积分</span>
                      <span className="dsm-xdpool-dotstat-v" data-accent={(lane.expiring ?? 0) > 0 ? 'warn' : undefined}>
                        {lane.expiring === undefined ? '—' : withUnit(lane.expiring, lane.unit || '积分')}
                      </span>
                    </div>
                    <div className="dsm-xdpool-dotstat">
                      <span className="dsm-xdpool-dotstat-k">永久积分</span>
                      <span className="dsm-xdpool-dotstat-v">
                        {lane.permanent === undefined ? '—' : withUnit(lane.permanent, lane.unit || '积分')}
                      </span>
                    </div>
                  </div>
                ) : null}
              </div>

              {/* 同渠道账号列表：简洁展示各账号的临期/永久/总积分，支持一键切换 */}
              {lane !== undefined && lane.accountItems.length > 0 ? (
                <div className="dsm-xdpool-dotaccts">
                  <div className="dsm-xdpool-dotaccts-head">
                    <span>{`本渠道账号 (${String(lane.accountItems.length)})`}</span>
                    {lane.accountItems.length > 1 ? <span>点击切换使用账号</span> : null}
                  </div>
                  {switchError === undefined ? null : (
                    <p className="dsm-xdpool-dotpanel-k-sub" role="alert">
                      {`切换失败：${switchError}`}
                    </p>
                  )}
                  <div className="dsm-xdpool-dotaccts-list">
                  {lane.accountItems.map(acct => {
                    const isWorkBuddy = lane.id === 'buddy' || lane.id === 'workbuddy'
                    const isAcctPinned = isWorkBuddy && pinnedId === acct.id
                    const isAcctServing = route?.known === true && (route.account === acct.name || route.account === acct.id)
                    /*
                     * 一个渠道只能有 ONE 个「首选」高亮。
                     * 数据侧首选与「刚切换过去」是两路信号，这里先合成成唯一
                     * preferredId，再只比较一次：
                     *   · 切换后的数据还没刷新（与切换时相同）→ 显示 switched；
                     *   · 数据已经被详情页改成别人 → 只显示数据里的那个。
                     */
                    const lanePreferredId = lane.accountItems.find(item => item.preferred === true)?.id
                    const switchedIsFresh = switchedLaneId === lane.id
                      && switchedAccountId !== undefined
                      && lanePreferredId === switchedBasePreferredIdRef.current
                    const preferredId = switchedIsFresh ? switchedAccountId : lanePreferredId
                    const isAcctPreferred = !isWorkBuddy && preferredId !== undefined && acct.id === preferredId
                    const isActive = isAcctPinned || isAcctServing || isAcctPreferred
                    const acctRatio = acct.total !== undefined && acct.total > 0 && acct.expiring !== undefined
                      ? Math.min(100, Math.max(0, (acct.expiring / acct.total) * 100))
                      : undefined
                    /**
                     * token 渠道没有临期/永久之分：这一行只报该账号的已用或剩余，
                     * 总量沿用渠道的额度总量（同一渠道的号共用一个额度池）。
                     */
                    const acctQuota = !tokenLane
                      ? undefined
                      : viewMode === 'used'
                        ? quotaTotal !== undefined && acct.total !== undefined
                          ? Math.max(0, quotaTotal - acct.total)
                          : undefined
                        : acct.total
                    return (
                      <div className="dsm-xdpool-dotacct" data-active={isActive ? 'true' : 'false'} key={acct.id}>
                        <div className="dsm-xdpool-dotacct-top">
                          <span className="dsm-xdpool-dotacct-name" title={acct.name}>{acct.name}</span>
                          <span className="dsm-xdpool-dotacct-actions">
                            {isAcctServing ? <span className="dsm-xdpool-dotacct-tag" data-kind="serving">当前</span> : null}
                            {acct.cooling === true ? <span className="dsm-xdpool-dotacct-tag" data-kind="warn">冷却中</span> : null}
                            {acct.disabled === true ? <span className="dsm-xdpool-dotacct-tag">已停用</span> : null}
                            {lane.accountItems.length > 1 && acct.disabled !== true ? (
                              <button
                                type="button"
                                className="dsm-xdpool-dotacct-btn"
                                data-pinned={isAcctPinned || isAcctPreferred ? 'true' : 'false'}
                                disabled={switchingAccountId === acct.id}
                                onClick={() => { void switchChannelAccount(lane, acct.id) }}
                              >
                                {switchingAccountId === acct.id
                                  ? '切换中…'
                                  : isAcctPinned
                                    ? '📌 已固定'
                                    : isAcctPreferred
                                      ? '首选'
                                      : '切换'}
                              </button>
                            ) : null}
                          </span>
                        </div>
                        <div className="dsm-xdpool-dotacct-nums">
                          {tokenLane ? (
                            <span>
                              {viewMode === 'used' ? '已用' : '剩余'}{' '}
                              <b>{acctQuota === undefined ? '—' : wan(acctQuota)}</b>
                              {quotaTotal === undefined ? '' : ` / ${wan(quotaTotal)} token`}
                            </span>
                          ) : (
                            <>
                              <span>总 <b>{acct.total === undefined ? '—' : withUnit(acct.total, lane.unit || '积分')}</b></span>
                              <span>临期 <b className={(acct.expiring ?? 0) > 0 ? 'is-exp' : undefined}>{acct.expiring === undefined ? '—' : withUnit(acct.expiring, lane.unit || '积分')}</b></span>
                              <span>永久 <b>{acct.permanent === undefined ? '—' : withUnit(acct.permanent, lane.unit || '积分')}</b></span>
                            </>
                          )}
                        </div>
                        {acct.nearestExpiryMs !== undefined ? (
                          <div className="dsm-xdpool-dotprog-sub">{`到期 ${formatExpiryShort(acct.nearestExpiryMs)}`}</div>
                        ) : null}
                        {acctRatio === undefined ? null : (
                          <div className="dsm-xdpool-dotacct-bar" aria-hidden="true">
                            <span data-low={acctRatio > 50 ? 'true' : 'false'} style={{ width: `${String(Math.max(4, 100 - acctRatio))}%` }} />
                          </div>
                        )}
                      </div>
                    )
                  })}
                  </div>
                </div>
              ) : null}

              <div className="dsm-xdpool-dotpanel-rows">
                <div className="dsm-xdpool-dotpanel-sec">
                  <span className="dsm-xdpool-dotpanel-k">{t?.('dot.model') ?? '模型'}</span>
                  <span
                    className="dsm-xdpool-dotpanel-v"
                    title={snapshot.model === '' ? undefined : `${snapshot.model}${snapshot.multiplier === undefined ? '' : ` · x${rate(snapshot.multiplier)}`}`}
                  >
                    {snapshot.model === '' ? '—' : snapshot.model}
                    {snapshot.multiplier === undefined ? '' : ` · x${rate(snapshot.multiplier)}`}
                  </span>
                </div>
              </div>
              {/*
                本会话真正被谁服务。

                与上面几行刻意分开：那几行是「按当前模型猜渠道」，这一行是服务端记下来
                的事实。账号那一格可能是空的 —— 扫码登录渠道的号由宿主自己挑、不回传，
                留空比编一个名字诚实（见 `session-route.ts` 的 `account` 说明）。
              */}
              {route === undefined || !route.known ? null : (
                <>
                  <div className="dsm-xdpool-dotpanel-sec">
                    <span className="dsm-xdpool-dotpanel-k">{t?.('dot.sessionChannel') ?? '本会话走'}</span>
                    <span className="dsm-xdpool-dotpanel-v">
                      {route.channel === '' ? '—' : brandName(route.channel)}
                      {route.region === '' ? '' : ` · ${route.region === 'global' ? '国际版' : '国内版'}`}
                    </span>
                  </div>
                  <div className="dsm-xdpool-dotpanel-sec">
                    <span className="dsm-xdpool-dotpanel-k">{t?.('dot.sessionAccount') ?? '本会话账号'}</span>
                    <span className="dsm-xdpool-dotpanel-v" title={route.account === '' ? (t?.('dot.sessionAccountUnknown') ?? '这个渠道的账号由它自己挑选') : route.account}>
                      {route.account === '' ? (t?.('dot.sessionAccountUnknown') ?? '由渠道自行挑选') : route.account}
                      {pinnedBadge}
                    </span>
                  </div>
                  {/*
                    固定到某个账号，防止池子在会话中途自动换号。
                    只在真有会话归属时才渲染：没有归属却画一个下拉框，会让人以为
                    「选了就能生效」，而服务端根本没有这个会话的记录。
                    「自动（不固定）」发 {accountId:null}，把选择权还给池子的轮换机制。
                  */}
                  {routeKnown ? (
                    <div className="dsm-xdpool-dotpanel-sec">
                      <span className="dsm-xdpool-dotpanel-k">{t?.('dot.accountPinLabel') ?? '账号选择'}</span>
                      <span className="dsm-xdpool-dotpanel-v">
                        <select
                          className="dsm-xdpool-dotpin-select"
                          aria-label={t?.('dot.accountPinLabel') ?? '账号选择'}
                          value={selectedAccount}
                          onChange={event => { void changePin(event.target.value) }}
                        >
                          <option value="">{t?.('dot.accountAuto') ?? '自动（不固定）'}</option>
                          {accountChoices.map(choice => (
                            <option value={choice.id} key={choice.id}>{choice.label}</option>
                          ))}
                        </select>
                      </span>
                    </div>
                  ) : null}
                  {routeKnown && isPinned ? (
                    <span className="dsm-xdpool-dotpanel-k-sub">
                      {t?.('dot.accountPinTo') ?? '固定到'} {accountChoices.find(choice => choice.id === pinnedId)?.label ?? pinnedId}
                    </span>
                  ) : null}
                  {pinFailed ? (
                    <span className="dsm-xdpool-dotpanel-k-sub">{t?.('dot.accountPinFailed') ?? '固定失败，请重试'}</span>
                  ) : null}
                </>
              )}
              {/* 同一个模型还能走的其他渠道：今天用过的名字亮一点 */}
              {(snapshot.all ?? []).length === 0 ? null : (
                <div className="dsm-xdpool-dotpanel-more">
                  <span className="dsm-xdpool-dotpanel-k-sub">同一模型的其他渠道</span>
                  {(snapshot.all ?? []).map(other => {
                    const used = snapshot.usedChannels.some(row => row.id === other.id)
                    return (
                      <div className="dsm-xdpool-dotpanel-row" key={other.id}>
                        <span className="dsm-xdpool-dotpanel-rowname" data-used={used ? 'true' : 'false'}>
                          {other.name}
                        </span>
                        <span className="dsm-xdpool-dotpanel-rowval">
                          {!other.metered ? '不计积分' : other.total === undefined ? '—' : withUnit(other.total, other.unit)}
                        </span>
                      </div>
                    )
                  })}
                </div>
              )}
              {lane === undefined && snapshot.noStore ? (
                <p className="dsm-xdpool-dotpanel-hint">打开一次 XD Pool 的账号池页面，这里就能认出登录渠道的模型和积分。</p>
              ) : null}
              {/* 实时路由：最近几次请求怎么路由的（magpie 式实时视图的精简版） */}
              {!ready || (routeTrace?.routes ?? []).length === 0 ? null : (
                <div className="dsm-xdpool-dotpanel-more">
                  <span className="dsm-xdpool-dotpanel-k-sub">最近一个请求是怎么路由的</span>
                  {(() => {
                    const d = routeTrace!.routes[0]!
                    return (
                      <div className="dsm-xdpool-dotroute">
                        <div className="dsm-xdpool-dotroute-node" data-served="true" style={{ borderLeftColor: 'transparent', paddingLeft: 8, marginLeft: 0 }}>
                          <span className="dsm-xdpool-dotroute-name">{d.model}</span>
                          <span className="dsm-xdpool-dotroute-why">
                            {d.steps.length} 次尝试 · {d.servedBy === undefined ? '未命中' : '已命中'}
                          </span>
                        </div>
                        {d.steps.map((step, i) => {
                          const served = step.outcome === 'served'
                          return (
                            <div className="dsm-xdpool-dotroute-node" data-served={served ? 'true' : 'false'} key={`${step.member}-${String(i)}`}>
                              <span className="dsm-xdpool-dotroute-name">{step.member}</span>
                              <span className="dsm-xdpool-dotroute-why">
                                {served ? '命中 · 已接入本次回复' : `${step.kind ?? '失败'} · ${String(step.status ?? '')} · 切下一个`}
                              </span>
                            </div>
                          )
                        })}
                      </div>
                    )
                  })()}
                </div>
              )}
              {/*
                底部状态栏：只留更新时间。

                右上角模型名曾经也在这里出现一次，与上面「模型」那一行是同一个
                `snapshot.model`（Marvis 这类槽位渠道就是 `main-auto`），弹窗里因此会
                连着读两遍同一个名字 —— 重复的那份去掉。
              */}
              <div className="dsm-xdpool-dotpanel-foot">
                <span>
                  {updatedAt === undefined
                    ? ''
                    : (() => {
                      const d = new Date(updatedAt)
                      return `更新于 ${String(d.getMonth() + 1)}月${String(d.getDate())}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
                    })()}
                </span>
              </div>
            </>
          )}
        </div>
      ), document.body)}
    </span>
  )
}
