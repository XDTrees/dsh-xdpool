/**
 * 登录成功后不热加载：lane 账号写进凭据目录了，插件池的内存列表却没重扫。
 *
 * 「登录通道」页只重读状态文档（`loadConnected()` / `loadOwn()`），而
 * `buddy` / `workbuddy` 的账号是插件池扫描本机凭据文件得来的 —— 不重扫，
 * 刚登上的账号要等重启 DSH 才出现。
 *
 * 但两次登录几乎同时完成时，两轮磁盘扫描既没必要、也不能重叠：一轮进行中到达
 * 的登录必须等「它到达之后才启动」的下一轮，等这一轮结束才 refresh + finish，
 * 否则内嵌面板会比扫描先关，宿主读到的还是旧文档。这里的测试用可控 Promise
 * 直接跑调度器的四条不变量。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-dom', () => ({ createPortal: () => null }))

import {
  createRescanScheduler,
  requestPoolRescan,
  rescanAfterSignIn,
  type SignInRescanCaller,
} from '../src/client/ChannelsPage.tsx'
import { POOL_RESCAN_PATH } from '../src/status-paths.ts'

const page = readFileSync(new URL('../src/client/ChannelsPage.tsx', import.meta.url), 'utf8')

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const LANES = (provider: string): string | undefined =>
  provider === 'buddy' ? 'cn' : provider === 'workbuddy' ? 'global' : undefined

/** 让已排入微任务 / 定时器的收尾都跑完。 */
async function flush(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
}

/**
 * 可以手放行的扫描：`run` 记录启动次数，`release()` 放行当前那一轮。
 *
 * 用它就能精确断言「第 1 轮结束前第 2 个登录不会 finish」「第 2 轮一定启动」；
 * `maxActive()` 用来锁死「任意时刻最多一个 run() 在飞」。
 */
function controllableRun(): {
  run: () => Promise<boolean>
  starts: () => number
  maxActive: () => number
  release: () => void
} {
  let starts = 0
  let active = 0
  let maxActive = 0
  const pending: (() => void)[] = []
  return {
    run: () => new Promise<boolean>(resolve => {
      starts += 1
      active += 1
      maxActive = Math.max(maxActive, active)
      pending.push(() => {
        active -= 1
        resolve(true)
      })
    }),
    starts: () => starts,
    maxActive: () => maxActive,
    release: () => {
      const next = pending.shift()
      if (next === undefined) throw new Error('no run in flight')
      next()
    },
  }
}

function callerOf(tag: string, events: string[]): SignInRescanCaller {
  return {
    refresh: () => { events.push(`${tag}-refresh`) },
    finish: () => { events.push(`${tag}-finish`) },
  }
}

describe('重扫请求本身', () => {
  it('POSTs the rescan route once and reads the scanned account count', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      return jsonResponse({ accounts: 2 })
    }) as unknown as typeof fetch
    await expect(requestPoolRescan(fetchImpl)).resolves.toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(POOL_RESCAN_PATH)
    expect(calls[0]!.init?.method).toBe('POST')
    expect(calls[0]!.init?.credentials).toBe('same-origin')
  })

  it('turns a refused, malformed or unreachable rescan into false instead of throwing', async () => {
    const refused = (async () => jsonResponse({ error: 'origin-not-trusted' }, 403)) as unknown as typeof fetch
    await expect(requestPoolRescan(refused)).resolves.toBe(false)
    const malformed = (async () => jsonResponse({ ok: true })) as unknown as typeof fetch
    await expect(requestPoolRescan(malformed)).resolves.toBe(false)
    const broken = (async () => { throw new Error('network down') }) as unknown as typeof fetch
    await expect(requestPoolRescan(broken)).resolves.toBe(false)
  })

  it('gives up on its own timeout instead of hanging the sign-in', async () => {
    /* 模拟一次挂住的请求：只有 abort 才会结束，超时后必须自己返回 false。 */
    const hanging = ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => { reject(new Error('aborted')) })
    })) as unknown as typeof fetch
    await expect(requestPoolRescan(hanging, 5)).resolves.toBe(false)
  })
})

describe('调度器：并发登录不重叠、也不丢收尾', () => {
  it('keeps one scan in flight and makes the second login wait for the next round', async () => {
    const run = controllableRun()
    const scheduler = createRescanScheduler(run.run)
    const events: string[] = []

    scheduler.schedule(callerOf('a', events))
    expect(run.starts()).toBe(1)
    scheduler.schedule(callerOf('b', events))
    expect(scheduler.busy()).toBe(true)
    expect(scheduler.pending()).toBe(1)
    await flush()
    // b 到达时第一轮还在跑：b 不能提前 finish，a 也还没结束。
    expect(events).toEqual([])
    expect(run.starts()).toBe(1)

    run.release()
    await flush()
    expect(events).toEqual(['a-refresh', 'a-finish'])
    // 第一轮结束后，b 等的那一轮（在 b 到达之后才启动）必定已经开始。
    expect(run.starts()).toBe(2)
    expect(scheduler.pending()).toBe(0)

    run.release()
    await flush()
    expect(events).toEqual(['a-refresh', 'a-finish', 'b-refresh', 'b-finish'])
    expect(scheduler.busy()).toBe(false)
    expect(run.starts()).toBe(2)
  })

  it('merges two logins that both arrived during one round into a single follow-up scan', async () => {
    const run = controllableRun()
    const scheduler = createRescanScheduler(run.run)
    const events: string[] = []

    scheduler.schedule(callerOf('a', events))
    scheduler.schedule(callerOf('b', events))
    scheduler.schedule(callerOf('c', events))
    expect(run.starts()).toBe(1)
    expect(scheduler.pending()).toBe(2)

    run.release()
    await flush()
    expect(events).toEqual(['a-refresh', 'a-finish'])
    expect(run.starts()).toBe(2)

    run.release()
    await flush()
    expect(events).toEqual(['a-refresh', 'a-finish', 'b-refresh', 'b-finish', 'c-refresh', 'c-finish'])
    // 两个等待者共用第二轮，总共两轮扫描。
    expect(run.starts()).toBe(2)
    expect(scheduler.busy()).toBe(false)
  })

  it('survives a failed scan and can start a new round for the next sign-in', async () => {
    const failures: (() => Promise<boolean>)[] = [
      async () => false,
      async () => { throw new Error('boom') },
    ]
    for (const fail of failures) {
      let runs = 0
      const scheduler = createRescanScheduler(async () => {
        runs += 1
        return await fail()
      })
      const events: string[] = []
      scheduler.schedule(callerOf('a', events))
      await flush()
      expect(events).toEqual(['a-refresh', 'a-finish'])
      expect(scheduler.busy()).toBe(false)

      scheduler.schedule(callerOf('b', events))
      await flush()
      expect(events).toEqual(['a-refresh', 'a-finish', 'b-refresh', 'b-finish'])
      expect(runs).toBe(2)
    }
  })

  it('does not let one caller throw kill the queue or the other callers', async () => {
    const run = controllableRun()
    const scheduler = createRescanScheduler(run.run)
    const events: string[] = []

    scheduler.schedule({
      refresh: () => { throw new Error('refresh blew up') },
      finish: () => { events.push('a-finish') },
    })
    scheduler.schedule(callerOf('b', events))

    run.release()
    await flush()
    expect(events).toEqual(['a-finish'])
    run.release()
    await flush()
    expect(events).toEqual(['a-finish', 'b-refresh', 'b-finish'])
  })

  /*
   * settle 里的 refresh()/finish() 会同步重入 schedule()。旧写法在旧轮的 finally
   * 里无条件 `start(waiting)`，于是重入开起的下一轮与旧轮各拉起一轮 —— 两次磁盘
   * 扫描同时在飞。这里同时盯住「最大并发 1」和「每个调用都在自己那轮之后才 finish」。
   */
  it('stays serial when refresh() and finish() re-enter schedule() synchronously', async () => {
    const run = controllableRun()
    const scheduler = createRescanScheduler(run.run)
    const events: string[] = []
    scheduler.schedule({
      refresh: () => {
        events.push('a-refresh')
        scheduler.schedule(callerOf('b', events))
      },
      finish: () => {
        events.push('a-finish')
        scheduler.schedule(callerOf('c', events))
      },
    })
    expect(run.starts()).toBe(1)

    run.release()
    await flush()
    /* B 的轮次在 A 的收尾里同步开跑；C 还在队列里，不能跟着抢跑。 */
    expect(events).toEqual(['a-refresh', 'a-finish'])
    expect(run.starts()).toBe(2)
    expect(scheduler.pending()).toBe(1)
    expect(run.maxActive()).toBe(1)

    run.release()
    await flush()
    expect(events).toEqual(['a-refresh', 'a-finish', 'b-refresh', 'b-finish'])
    expect(run.starts()).toBe(3)
    expect(run.maxActive()).toBe(1)

    run.release()
    await flush()
    expect(events).toEqual([
      'a-refresh',
      'a-finish',
      'b-refresh',
      'b-finish',
      'c-refresh',
      'c-finish',
    ])
    expect(scheduler.busy()).toBe(false)
    expect(scheduler.pending()).toBe(0)
    expect(run.maxActive()).toBe(1)
  })

  it('does not let a throwing finish() kill the queue', async () => {
    const run = controllableRun()
    const scheduler = createRescanScheduler(run.run)
    const events: string[] = []
    scheduler.schedule({
      refresh: () => { events.push('a-refresh') },
      finish: () => { throw new Error('finish blew up') },
    })
    scheduler.schedule(callerOf('b', events))

    run.release()
    await flush()
    expect(events).toEqual(['a-refresh'])
    run.release()
    await flush()
    expect(events).toEqual(['a-refresh', 'b-refresh', 'b-finish'])
    expect(run.maxActive()).toBe(1)
    expect(scheduler.busy()).toBe(false)
  })
})

describe('rescanAfterSignIn：只有 lane 才排队重扫', () => {
  it('queues the lane sign-in instead of finishing it early', () => {
    const schedule = vi.fn()
    const scheduler = { schedule, busy: () => false, pending: () => 0 }
    const refresh = vi.fn()
    const finish = vi.fn()
    expect(rescanAfterSignIn('buddy', { scheduler, laneOf: LANES, refresh, finish })).toBe(true)
    expect(schedule).toHaveBeenCalledTimes(1)
    expect(schedule.mock.calls[0]![0]).toEqual({ refresh, finish })
    // 收尾交给扫描结束之后，不能在这里先关弹窗。
    expect(finish).not.toHaveBeenCalled()
    expect(rescanAfterSignIn('workbuddy', { scheduler, laneOf: LANES, refresh, finish })).toBe(true)
    expect(schedule).toHaveBeenCalledTimes(2)
  })

  it('finishes a non-lane sign-in immediately without scanning', () => {
    const schedule = vi.fn()
    const scheduler = { schedule, busy: () => false, pending: () => 0 }
    const refresh = vi.fn()
    const finish = vi.fn()
    expect(rescanAfterSignIn('trae', { scheduler, laneOf: LANES, refresh, finish })).toBe(false)
    expect(schedule).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(finish).toHaveBeenCalledTimes(1)
  })
})

describe('重扫只挂在登录成功这条路上', () => {
  it('reuses the route constant instead of a hard-coded path', () => {
    expect(page).toContain('POOL_RESCAN_PATH,')
    expect(page).not.toContain("'/dsh-xdpool/accounts/rescan'")
    expect(page).not.toContain('"/dsh-xdpool/accounts/rescan"')
  })

  it('never rescans on mount or on an ordinary refresh', () => {
    const refresh = page.slice(
      page.indexOf('const refresh = useCallback((): void => {'),
      page.indexOf('useEffect(() => {', page.indexOf('const refresh = useCallback((): void => {')),
    )
    expect(refresh).not.toContain('requestPoolRescan')
    expect(refresh).not.toContain('POOL_RESCAN_PATH')
    const mount = page.slice(
      page.indexOf('void load(controller.signal)'),
      page.indexOf('return () => { controller.abort() }'),
    )
    expect(mount).not.toContain('requestPoolRescan')
    expect(mount).not.toContain('POOL_RESCAN_PATH')
  })

  it('hooks the sweep into the single sign-in success funnel, gated on the lane', () => {
    const body = page.slice(page.indexOf('const finishDone = useCallback'), page.indexOf('const fail = useCallback'))
    expect(body).toContain('rescanAfterSignIn(channelId, {')
    expect(body).toContain('scheduler: rescanScheduler')
    expect(body).toContain('laneOf: laneRegionOf')
    expect(body).toContain('refresh: () => { if (mounted.current) refresh() }')
    /* 非 lane 的即时收尾、lane 的排队都在 rescanAfterSignIn 里；两条路都 finish。 */
    expect(body).toContain('finish,')
    expect(page).toContain('const rescanScheduler = useMemo(() => createRescanScheduler(() => requestPoolRescan()), [])')
    expect(page).toContain('if (hooks.laneOf(channelId) === undefined) {')
    expect(page).not.toContain('rescanRunning')
  })
})
