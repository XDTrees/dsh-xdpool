/**
 * TRAE 账号级失败换号（issue #271）。
 *
 * 症状：池里 9 个 trae 账号，会话却报 `quota exceeded (code=4008)` 直接失败 ——
 * 因为换号上限被硬编码成「额外 2 个账号」（`TRAE_MAX_ROTATE - 1`），第 4 个之后的
 * 账号永远不会被试到。
 *
 * `pack.js` 是另一个仓库的构建产物，在本仓库里以 `[xdpool-local]` 标记原地打补丁，
 * 所以这里把 bundle 里**真实的**换号相关函数切出来执行，而不是只做字符串存在性检查：
 *   1. 行为断言：用假的账号池驱动 `rotateTraeAccount`，验证「按 tried 集合自然收敛」——
 *      池里有几个能用的就试几个，9 个号的池能一路试到第 9 个；池返回重复候选 / null
 *      时立即停（不原地打转）；`DSH_TRAE_MAX_ROTATE` 只在显式设置时才是上限。
 *   2. 诊断断言：全部换号失败时的错误信息必须列出每个账号及其失败原因，
 *      不再只剩最后一个账号的报错。
 *   3. 结构断言：HTTP 层与 SSE 层共用同一套轮转（此前各写各的，修一处漏一处）；
 *      固定次数常量已不存在。
 */
import { describe, expect, it, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'

const pack = readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')

/** 从 bundle 中切出一段源码（起止锚点都必须存在，起点必须唯一）。 */
function sliceBetween(startMarker: string, endMarker: string): string {
  const start = pack.indexOf(startMarker)
  if (start < 0) throw new Error(`pack.js: missing start marker ${startMarker}`)
  if (pack.indexOf(startMarker, start + startMarker.length) !== -1) {
    throw new Error(`pack.js: start marker is not unique: ${startMarker}`)
  }
  const end = pack.indexOf(endMarker, start + startMarker.length)
  if (end < 0) throw new Error(`pack.js: missing end marker ${endMarker}`)
  return pack.slice(start, end)
}

/** 错误分类 + 换号预算 + 轮转 + 失败诊断（同一作用域，函数间互相调用的是真实实现）。 */
const trae = new Function(
  `${sliceBetween('// vendor/channel-pack/src/trae-errors.ts', '// vendor/channel-pack/src/trae-adapter.ts')}
   ${sliceBetween('var TRAE_RATE_LIMIT_FALLBACK_MS = 36e5;', 'var TRAE_MACHINE_ID_ROTATE_EVERY')}
   ${sliceBetween('function errorDetail5(body) {', 'function httpErrorCode5(status)')}
   return {
     classifyTraeError, shouldRotateTraeAccount, recordsTraeRateLimit,
     traeRotateLimit, traeRotateFailureNote, traeStreamFailureNote,
     traeRotateFailureSuffix, isRotatableStreamError,
   };`,
)() as {
  classifyTraeError: (status: number, body: string) => string
  shouldRotateTraeAccount: (kind: string) => boolean
  recordsTraeRateLimit: (kind: string) => boolean
  traeRotateLimit: () => number | undefined
  traeRotateFailureNote: (accountId: string, status: number, errorText: string) => string
  traeStreamFailureNote: (accountId: string, error: unknown) => string
  traeRotateFailureSuffix: (notes: string[]) => string
  isRotatableStreamError: (code: number) => boolean
}

interface PoolAccount {
  id: string
  credential: Record<string, string>
}

/**
 * 假账号池：`getAvailableAccount` 与真池同形（按 excludeAccountIds 排除已试账号），
 * 并记录每次调用，用来断言「试了几个账号」。
 */
function makePool(ids: string[], options: { ignoreExclusions?: boolean } = {}) {
  const calls: Array<Set<string>> = []
  const pool = {
    calls,
    rateLimited: [] as Array<{ accountId: string; modelId: string; resetAtMs: number }>,
    async getAvailableAccount(provider: string, modelId: string, tried?: Set<string>) {
      calls.push(new Set(tried ?? []))
      // 正常池按 excludeAccountIds 排除；ignoreExclusions 模拟「池不尊重排除」的退化实现，
      // 永远返回第一个账号 —— 这正是旧代码会原地打转的场景。
      const id = options.ignoreExclusions === true
        ? ids[0]
        : ids.find(candidate => !(tried ?? new Set()).has(candidate))
      if (id === undefined) return null
      return { entry: { id, provider, modelId }, credential: { access_token: `token-${id}`, uid: id } }
    },
    async updateModelRateLimit(accountId: string, modelId: string, resetAtMs: number) {
      pool.rateLimited.push({ accountId, modelId, resetAtMs })
    },
    listAccountsByProvider(provider: string) {
      return ids.map(id => ({ id, provider, enabled: true }))
    },
  }
  return pool
}

/**
 * 等价于适配器里的 `rotateTraeAccount`：直接用它自己的实现跑在假池上。
 *
 * 该方法是 `TraeAdapter` 的类成员，切片执行时以「最小宿主对象」承载：把切出来的
 * 方法体挂到一个带 `options.accountPool` / `product` 的对象上，保持真实控制流。
 */
function rotateOn(pool: ReturnType<typeof makePool>) {
  const methodBody = sliceBetween('  async rotateTraeAccount(options, tried, currentAccountId, markRateLimit) {', '  /** 发起一次 chat 请求')
  const factory = new Function(
    'TRAE_RATE_LIMIT_FALLBACK_MS',
    `return class {
      constructor(pool) { this.options = { accountPool: pool }; this.product = { id: 'trae' }; }
      ${methodBody}
    }`,
  )
  const Adapter = factory(36e5) as new (pool: ReturnType<typeof makePool>) => {
    rotateTraeAccount: (
      options: { model: string },
      tried: Set<string>,
      currentAccountId: string,
      markRateLimit: boolean,
    ) => Promise<{ credential: Record<string, string>; accountId: string } | undefined>
  }
  return new Adapter(pool)
}

afterEach(() => {
  delete process.env.DSH_TRAE_MAX_ROTATE
})

describe('TRAE 换号按 tried 集合自然收敛（9 个号的池能一路试到底）', () => {
  it('池里 9 个可用账号时，能连续换到第 9 个，而不是第 4 个就放弃', async () => {
    const ids = Array.from({ length: 9 }, (_, i) => `trae-${i + 1}`)
    const pool = makePool(ids)
    const adapter = rotateOn(pool)
    const tried = new Set<string>(['trae-1'])
    const visited = ['trae-1']

    for (;;) {
      const next = await adapter.rotateTraeAccount({ model: 'deepseek-v4.1-flash' }, tried, visited[visited.length - 1], true)
      if (next === undefined) break
      visited.push(next.accountId)
      expect(next.credential.access_token, next.accountId).toBe(`token-${next.accountId}`)
    }

    // 旧实现最多只额外试 2 个账号（共 3 个）；修复后必须穷尽池内可用账号。
    expect(visited).toEqual(ids)
    expect(tried.size).toBe(9)
  })

  it('每次换号都把上一个账号写进 tried，并记下该模型的冷却时间', async () => {
    const pool = makePool(['trae-a', 'trae-b', 'trae-c'])
    const adapter = rotateOn(pool)
    const tried = new Set<string>(['trae-a'])

    const next = await adapter.rotateTraeAccount({ model: 'glm-5.4' }, tried, 'trae-a', true)

    expect(next?.accountId).toBe('trae-b')
    expect(tried.has('trae-a')).toBe(true)
    expect(tried.has('trae-b')).toBe(true)
    expect(pool.rateLimited).toHaveLength(1)
    expect(pool.rateLimited[0]?.accountId).toBe('trae-a')
    expect(pool.rateLimited[0]?.modelId).toBe('glm-5.4')
    expect(pool.rateLimited[0]?.resetAtMs).toBeGreaterThan(Date.now())
  })

  it('markRateLimit 为假时不写冷却标记（5xx / 请求错误不是限流）', async () => {
    const pool = makePool(['trae-a', 'trae-b'])
    const adapter = rotateOn(pool)
    await adapter.rotateTraeAccount({ model: 'glm-5.4' }, new Set(['trae-a']), 'trae-a', false)
    expect(pool.rateLimited).toHaveLength(0)
  })

  it('池返回已试过的重复候选时立即停下，不原地打转', async () => {
    // 池不尊重 excludeAccountIds 的退化情形：永远返回第一个账号。
    const pool = makePool(['trae-a', 'trae-b'], { ignoreExclusions: true })
    const adapter = rotateOn(pool)
    const tried = new Set<string>(['trae-a'])
    const next = await adapter.rotateTraeAccount({ model: 'glm-5.4' }, tried, 'trae-a', false)
    expect(next).toBeUndefined()
    // 只问了池一次就停，没有循环重试。
    expect(pool.calls).toHaveLength(1)
  })

  it('池没有别的新账号时返回 undefined（由调用方报出诊断信息）', async () => {
    const pool = makePool(['trae-a'])
    const adapter = rotateOn(pool)
    expect(await adapter.rotateTraeAccount({ model: 'x' }, new Set(['trae-a']), 'trae-a', false)).toBeUndefined()
  })
})

describe('TRAE 换号预算', () => {
  it('未设置 DSH_TRAE_MAX_ROTATE 时没有上限（按 tried 穷尽）', () => {
    expect(trae.traeRotateLimit()).toBeUndefined()
  })

  it('设置了 DSH_TRAE_MAX_ROTATE 时才作为防御上限', () => {
    process.env.DSH_TRAE_MAX_ROTATE = '5'
    expect(trae.traeRotateLimit()).toBe(5)
  })

  it('非法值退回「无上限」，不会被 0 或 NaN 卡死', () => {
    process.env.DSH_TRAE_MAX_ROTATE = '0'
    expect(trae.traeRotateLimit()).toBeUndefined()
    process.env.DSH_TRAE_MAX_ROTATE = 'abc'
    expect(trae.traeRotateLimit()).toBeUndefined()
  })
})

describe('可换号错误判定', () => {
  it('4008 / 1005 / 4011 都在可换号集合内', () => {
    for (const code of [4008, 1005, 4011]) expect(trae.isRotatableStreamError(code), String(code)).toBe(true)
  })

  it('其它业务码不走流中途换号（已经输出过内容，换号会重放）', () => {
    for (const code of [1001, 2000, 500]) expect(trae.isRotatableStreamError(code), String(code)).toBe(false)
  })

  it('账号级失败一律可换号，不论 HTTP 状态码', () => {
    for (const kind of ['quota-exceeded', 'hard-plan', 'soft-rate', 'not-found', 'client', 'server']) {
      expect(trae.shouldRotateTraeAccount(kind), kind).toBe(true)
    }
    expect(trae.shouldRotateTraeAccount('none')).toBe(false)
  })

  it('4008 / 1005 / 4011 的报文体都被分类成账号级失败', () => {
    expect(trae.classifyTraeError(200, '{"code":4008,"message":"Your requests have exceeded the quota."}')).toBe('quota-exceeded')
    expect(trae.classifyTraeError(200, '{"code":1005,"message":"plan limit"}')).toBe('hard-plan')
    expect(trae.classifyTraeError(200, '{"code":4011}')).toBe('soft-rate')
  })
})

describe('换号全部失败时错误信息可诊断', () => {
  it('列出每个账号及其失败原因，而不是只留最后一个', () => {
    const notes = [
      trae.traeRotateFailureNote('trae-1', 200, '{"code":4008,"message":"quota exceeded"}'),
      trae.traeRotateFailureNote('trae-2', 200, '{"code":1005,"message":"plan limit"}'),
      trae.traeStreamFailureNote('trae-3', new Error('trae: quota (code=4011)')),
    ]
    const suffix = trae.traeRotateFailureSuffix(notes)

    expect(suffix).toContain('已尝试 3 个账号')
    expect(suffix).toContain('trae-1')
    expect(suffix).toContain('code=4008')
    expect(suffix).toContain('trae-2')
    expect(suffix).toContain('code=1005')
    expect(suffix).toContain('trae-3')
    expect(suffix).toContain('code=4011')
  })

  it('没有失败记录时不追加空括注', () => {
    expect(trae.traeRotateFailureSuffix([])).toBe('')
  })

  it('失败体为空时也留下状态码，便于判断是渠道故障还是额度问题', () => {
    const note = trae.traeRotateFailureNote('trae-9', 502, '')
    expect(note).toContain('trae-9')
    expect(note).toContain('HTTP_502')
  })
})

describe('换号循环是 HTTP 与 SSE 共用的一套', () => {
  it('固定次数常量已不存在（不再按「额外 2 个账号」截断）', () => {
    expect(pack).not.toContain('var TRAE_MAX_ROTATE = 3')
    expect(pack).not.toContain('TRAE_MAX_ROTATE - 1')
  })

  it('适配器只有一个换号出口 rotateTraeAccount，HTTP 与 SSE 都走它', () => {
    const adapter = sliceBetween('var TraeAdapter = class extends', 'function resolveFirstTokenTimeoutMs8()')
    const calls = adapter.match(/this\.rotateTraeAccount\(/gu) ?? []
    expect(calls.length).toBeGreaterThanOrEqual(2)
    // SSE 分支里的换号也必须走同一个方法，而不是自己再问一次池。
    const sseRotate = adapter.slice(adapter.indexOf('TRAE_ROTATABLE_STREAM_ERROR)'))
    expect(sseRotate).toContain('this.rotateTraeAccount(')
  })

  it('HTTP 换号成功后回到循环顶部（而不是直接消费 SSE 并结束）', () => {
    const adapter = sliceBetween('var TraeAdapter = class extends', 'function resolveFirstTokenTimeoutMs8()')
    const loop = adapter.slice(adapter.indexOf('const triedAccounts = '), adapter.indexOf('async rotateTraeAccount('))
    // SSE 只在一个地方被消费（成功分支），换号之后一律 continue 回顶部重新判定
    // HTTP 状态，因此新账号的 SSE 报错仍会落到同一个轮转出口。
    const consumes = loop.match(/yield\* this\.consumeSse\(/gu) ?? []
    expect(consumes).toHaveLength(1)
    const afterSend = loop.slice(loop.indexOf('response = await this.send(credential, body, options)'))
    expect(afterSend).toContain('continue')
  })

  it('请求已取消时不再换号（不重放、不覆盖用户的取消）', () => {
    const adapter = sliceBetween('var TraeAdapter = class extends', 'function resolveFirstTokenTimeoutMs8()')
    expect(adapter).toContain('if (options.signal?.aborted) throw error')
  })

  it('换号失败时不再把已读完 body 的响应交回 SSE 消费', () => {
    const adapter = sliceBetween('var TraeAdapter = class extends', 'function resolveFirstTokenTimeoutMs8()')
    // HTTP 分支换号后是 `continue` 回到循环顶部重新判定，而不是直接 consumeSse。
    const httpBranch = adapter.slice(adapter.indexOf('if (!response.ok) {'), adapter.indexOf('try {\n        yield* this.consumeSse'))
    expect(httpBranch).toContain('continue')
  })
})

describe('TRAE SSE 正文与换号边界', () => {
  // 执行实际解析器和异步生成器，流只来自内存中的 Response。
  const adapter = sliceBetween('var TraeAdapter = class extends', 'function registerTraeLlm(')
  const start = adapter.indexOf('async *consumeSse(')
  if (start < 0) throw new Error('missing TRAE consumeSse')
  const consume = new Function('isRotatableStreamError', `
    "use strict";
    ${sliceBetween('function parseTraeSSELine(', 'function normalizeTraeToolCalls(')}
    const isReasoningLoopGuardEnabled = () => false;
    const createBlankReasoningSuppressor = () => ({});
    const resolveChunkTimeoutMs5 = () => 0, resolveFirstTokenTimeoutMs5 = () => 0;
    const readWithIdleTimeout = reader => reader.read();
    const traeStreamErrorMessage = (_, message) => message;
    const TRAE_ROTATABLE_STREAM_ERROR = 'ROTATE';
    class LlmError8 extends Error {
      constructor(message, code) { super(message); this.code = code; }
    }
    return (new class { ${adapter.slice(start, adapter.lastIndexOf('};'))} }).consumeSse;
  `)(trae.isRotatableStreamError) as (response: Response, options: object) => AsyncGenerator<unknown>

  const quota = 'event:error\ndata:{"code":4008,"message":"quota exceeded"}\n\n'
  const output = (text: string) => 'event:output\ndata:' + JSON.stringify({ response: text }) + '\n\n'

  it('连续正文正常送出，之后额度耗尽不得换号重放', async () => {
    const stream = consume(new Response(output('你') + output('好') + quota), {})
    expect((await stream.next()).value).toMatchObject({ type: 'block-start', blockType: 'text' })
    expect((await stream.next()).value).toMatchObject({ type: 'text-delta', text: '你' })
    expect((await stream.next()).value).toMatchObject({ type: 'text-delta', text: '好' })
    await expect(stream.next()).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' })
  })

  it('空正文不阻止首次输出前的换号', async () => {
    const stream = consume(new Response(output('') + quota), {})
    await expect(stream.next()).rejects.toMatchObject({ code: 'ROTATE' })
  })
})
