/**
 * #317 R2：真实 host producer → 环境变量 → vendored pack consumer。
 *
 * 这里不替换 pack 的排序实现：从 pack.js 取出真实的 getAvailableAccount 方法体，
 * 在带 stub 凭据的进程内执行；策略写入则调用 host 的 publishChannelUsage /
 * writeChannelUsage / channel-usage 路由。只使用临时 DSH_HOME 与合成凭据。
 */
import { readFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { publishChannelUsage, writeChannelUsage } from '../src/channel-usage.ts'
import { registerChannelUsageRoute } from '../src/channel-usage-route.ts'

const pack = readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')
const helperStart = pack.indexOf('// [xdpool-local] issue #277:')
const helperEnd = pack.indexOf('var AccountPool = class', helperStart)
if (helperStart < 0 || helperEnd < 0) throw new Error('missing #277 helper block')
const helperBlock = pack.slice(helperStart, helperEnd)
const methodStart = pack.indexOf('  async getAvailableAccount(provider, modelId, excludeAccountIds) {')
const methodEnd = pack.indexOf('\n  /**', methodStart + 10)
if (methodStart < 0 || methodEnd < 0) throw new Error('missing getAvailableAccount method')
const methodBlock = pack.slice(methodStart, methodEnd)

interface TestAccount {
  id: string
  provider: string
  enabled: boolean
  credentialRef: string
  nickname: string
  createdAt: number
  refreshable: boolean
  expiresAt?: number
}

interface FakePool {
  accounts: TestAccount[]
  readAccounts(): TestAccount[]
  ctx: {
    credentials: { resolve(ref: string): Promise<{ value: string } | undefined> }
    logger: { warn(message?: unknown): void }
  }
}

interface Consumer {
  getAvailableAccount(
    this: FakePool,
    provider: string,
    modelId: string,
    excludeAccountIds?: ReadonlySet<string>,
  ): Promise<{ entry: TestAccount; credential: Record<string, unknown> } | null>
  orderXdpoolCandidates<T extends { id: string }>(provider: string, candidates: T[], poolOrder?: readonly string[]): T[]
  xdpoolChannelUsageStrategy(provider: string): string
  xdpoolCandidateExpiry(entry: unknown): number
  resetXdpoolChannelUsageState(): void
}

const consumer = new Function(
  `const credentialRef = (ref) => ref;
${helperBlock}
const holder = {
${methodBlock}
};
return {
  getAvailableAccount: holder.getAvailableAccount,
  orderXdpoolCandidates,
  xdpoolChannelUsageStrategy,
  xdpoolCandidateExpiry,
  resetXdpoolChannelUsageState,
};`,
)() as Consumer

const previousHome = process.env['DSH_HOME']
const originalOverrideEnv = process.env['DSH_XDPOOL_CHANNEL_USAGE']
const originalPoolEnv = process.env['DSH_XDPOOL_CHANNEL_USAGE_POOL']

beforeEach(() => {
  process.env['DSH_HOME'] = mkdtempSync(join(tmpdir(), 'xdpool-r2-317-'))
  delete process.env['DSH_XDPOOL_CHANNEL_USAGE']
  delete process.env['DSH_XDPOOL_CHANNEL_USAGE_POOL']
  consumer.resetXdpoolChannelUsageState()
})
afterEach(() => {
  delete process.env['DSH_XDPOOL_CHANNEL_USAGE']
  delete process.env['DSH_XDPOOL_CHANNEL_USAGE_POOL']
  consumer.resetXdpoolChannelUsageState()
})
afterAll(() => {
  if (previousHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = previousHome
  if (originalOverrideEnv === undefined) delete process.env['DSH_XDPOOL_CHANNEL_USAGE']
  else process.env['DSH_XDPOOL_CHANNEL_USAGE'] = originalOverrideEnv
  if (originalPoolEnv === undefined) delete process.env['DSH_XDPOOL_CHANNEL_USAGE_POOL']
  else process.env['DSH_XDPOOL_CHANNEL_USAGE_POOL'] = originalPoolEnv
})

function makeHarness(provider = 'trae'): {
  accounts: TestAccount[]
  account(id: string): TestAccount
  pick(exclude?: ReadonlySet<string>): Promise<string | null>
  pool: FakePool
} {
  const accounts: TestAccount[] = ['a', 'b', 'c'].map(id => ({
    id,
    provider,
    enabled: true,
    credentialRef: `cred-${provider}-${id}`,
    nickname: id,
    createdAt: 1,
    refreshable: true,
  }))
  const credentials = new Map(accounts.map(account => [
    account.credentialRef,
    JSON.stringify({ access_token: `synthetic-token-${account.id}` }),
  ]))
  const pool: FakePool = {
    accounts,
    readAccounts() { return accounts },
    ctx: {
      credentials: {
        async resolve(ref: string): Promise<{ value: string } | undefined> {
          const value = credentials.get(ref)
          return value === undefined ? undefined : { value }
        },
      },
      logger: { warn() {} },
    },
  }
  return {
    accounts,
    account(id: string): TestAccount {
      const found = accounts.find(account => account.id === id)
      if (found === undefined) throw new Error(`missing account ${id}`)
      return found
    },
    async pick(exclude?: ReadonlySet<string>): Promise<string | null> {
      const picked = await consumer.getAvailableAccount.call(pool, provider, '', exclude)
      return picked?.entry.id ?? null
    },
    pool,
  }
}

interface CapturedRoute {
  handler: (req: unknown, res: unknown) => Promise<void> | void
}

function mountRoute(pool: () => string): CapturedRoute {
  let captured: CapturedRoute | undefined
  const ctx = {
    effect(fn: () => unknown) { return fn() },
    webServer: {
      register(route: CapturedRoute) { captured = route; return () => {} },
    },
  }
  registerChannelUsageRoute(ctx as never, { pool })
  if (captured === undefined) throw new Error('route was not registered')
  return captured
}

async function postRoute(route: CapturedRoute, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const payload = JSON.stringify(body)
  const req = {
    method: 'POST',
    headers: { host: '127.0.0.1:3080' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(payload, 'utf8')
    },
  }
  let status = 0
  let text = ''
  const res = {
    writeHead(code: number) { status = code; return this },
    end(chunk?: string) { if (typeof chunk === 'string') text = chunk },
  }
  await route.handler(req, res)
  return { status, body: JSON.parse(text) as Record<string, unknown> }
}

describe('#317 R2 池默认/覆盖经真实 host env 到 pack 消费者', () => {
  it('没有 override 时 pack 继承池默认 round-robin', async () => {
    publishChannelUsage('round-robin')
    expect(process.env['DSH_XDPOOL_CHANNEL_USAGE']).toBeUndefined()
    expect(process.env['DSH_XDPOOL_CHANNEL_USAGE_POOL']).toBe('round-robin')
    const harness = makeHarness('trae')
    expect([await harness.pick(), await harness.pick(), await harness.pick()]).toEqual(['a', 'b', 'c'])
  })

  it('显式 override 只影响该渠道，其他渠道仍继承池默认', async () => {
    publishChannelUsage('round-robin')
    expect(writeChannelUsage('trae', 'priority', 'round-robin')).toBe(true)
    const trae = makeHarness('trae')
    expect([await trae.pick(), await trae.pick()]).toEqual(['a', 'a'])
    const codearts = makeHarness('codearts')
    expect([await codearts.pick(), await codearts.pick()]).toEqual(['a', 'b'])
  })

  it('路由保存/清除 override 后同一个 pack 选择器立即切回池默认', async () => {
    let pool = 'round-robin'
    const route = mountRoute(() => pool)
    const saved = await postRoute(route, { channel: 'trae', strategy: 'sticky' })
    expect(saved.status).toBe(200)
    expect(process.env['DSH_XDPOOL_CHANNEL_USAGE_POOL']).toBe('round-robin')
    expect(JSON.parse(process.env['DSH_XDPOOL_CHANNEL_USAGE'] ?? '{}')).toEqual({ trae: 'sticky' })
    const sticky = makeHarness('trae')
    expect([await sticky.pick(), await sticky.pick()]).toEqual(['a', 'a'])

    pool = 'expiry'
    const cleared = await postRoute(route, { channel: 'trae', strategy: '' })
    expect(cleared.status).toBe(200)
    expect(cleared.body['pool']).toBe('expiry')
    expect(cleared.body['channels']).toEqual({})
    expect(process.env['DSH_XDPOOL_CHANNEL_USAGE']).toBeUndefined()
    expect(process.env['DSH_XDPOOL_CHANNEL_USAGE_POOL']).toBe('expiry')
    const expiry = makeHarness('trae')
    const base = 1_800_000_000_000
    expiry.account('a').expiresAt = base + 5_000
    expiry.account('b').expiresAt = base + 1_000
    expiry.account('c').expiresAt = base + 3_000
    expect(await expiry.pick()).toBe('b')
  })

  it('只改池默认也会刷新 env，已保存的 per-channel override 仍优先', async () => {
    expect(writeChannelUsage('trae', 'priority', 'priority')).toBe(true)
    expect(process.env['DSH_XDPOOL_CHANNEL_USAGE_POOL']).toBe('priority')
    publishChannelUsage('round-robin')
    expect(process.env['DSH_XDPOOL_CHANNEL_USAGE_POOL']).toBe('round-robin')
    const before = makeHarness('trae')
    expect([await before.pick(), await before.pick()]).toEqual(['a', 'a'])
    // 优先级 override 保留；未配置的 codearts 会跟随新的池默认
    expect(JSON.parse(process.env['DSH_XDPOOL_CHANNEL_USAGE'] ?? '{}')).toEqual({ trae: 'priority' })
    const codearts = makeHarness('codearts')
    expect([await codearts.pick(), await codearts.pick()]).toEqual(['a', 'b'])
  })
})

describe('#317 R2 真实 getAvailableAccount 的游标与策略语义', () => {
  it('round-robin：重试排除刚刚用过的 a 后取 b，再下一次取 c（不是 c→b）', async () => {
    publishChannelUsage('round-robin')
    const harness = makeHarness('trae')
    expect(await harness.pick()).toBe('a')
    expect(await harness.pick(new Set(['a']))).toBe('b')
    expect(await harness.pick()).toBe('c')
  })

  it('round-robin：排除下一个账号 b 时跳过它取 c，恢复后从 a 继续', async () => {
    publishChannelUsage('round-robin')
    const harness = makeHarness('trae')
    expect(await harness.pick()).toBe('a')
    expect(await harness.pick(new Set(['b']))).toBe('c')
    expect(await harness.pick()).toBe('a')
  })

  it('round-robin：只剩一个候选时仍推进游标，下一轮不会回到已服务账号', async () => {
    publishChannelUsage('round-robin')
    const harness = makeHarness('trae')
    expect(await harness.pick()).toBe('a')
    expect(await harness.pick(new Set(['a', 'b']))).toBe('c')
    expect(await harness.pick()).toBe('a')
  })

  it('round-robin：disabled 账号被跳过且游标仍按稳定顺序前进', async () => {
    publishChannelUsage('round-robin')
    const harness = makeHarness('trae')
    expect(await harness.pick()).toBe('a')
    harness.account('a').enabled = false
    expect(await harness.pick()).toBe('b')
    expect(await harness.pick()).toBe('c')
    harness.account('a').enabled = true
    expect(await harness.pick()).toBe('a')
  })

  it('sticky：禁用/排除当前账号时切到下一可用并粘住新账号，旧账号恢复不抢回', async () => {
    publishChannelUsage('sticky')
    const harness = makeHarness('trae')
    expect(await harness.pick()).toBe('a')
    expect(await harness.pick(new Set(['a']))).toBe('b')
    expect(await harness.pick()).toBe('b')
    consumer.resetXdpoolChannelUsageState()
    harness.account('a').enabled = false
    expect(await harness.pick()).toBe('b')
    harness.account('a').enabled = true
    expect(await harness.pick()).toBe('b')
  })

  it('expiry：按真实毫秒 entry.expiresAt 选最快到期，排除后依次取后续', async () => {
    publishChannelUsage('expiry')
    const harness = makeHarness('trae')
    const base = 1_800_000_000_000
    harness.account('a').expiresAt = base + 5_000
    harness.account('b').expiresAt = base + 1_000
    harness.account('c').expiresAt = base + 3_000
    expect(consumer.xdpoolCandidateExpiry(harness.account('b'))).toBe(base + 1_000)
    expect(await harness.pick()).toBe('b')
    expect(await harness.pick(new Set(['b']))).toBe('c')
    expect(await harness.pick(new Set(['b', 'c']))).toBe('a')
  })
})
