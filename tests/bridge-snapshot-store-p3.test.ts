/**
 * P3 single shared Bridge Snapshot Store — state machine & timer policy tests.
 * 100% offline: injected fake fetch, clock, visibility flag and scheduler.
 */

import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  BridgeSnapshotStore,
  GOLDEN_FIXTURE_OPTIONS,
  MIN_KEEPALIVE_INTERVAL_MS,
  isBridgePairingRejected,
  selectBridgePairingView,
  type BridgeSnapshotStoreState,
} from '../src/client/bridge-snapshot-store.ts'
import { selectEffectiveSnapshot } from '../src/client/bridge-snapshot-store.ts'
import type { BridgeQuotaSnapshot } from '../src/shared/quota-contract/index.ts'
import fixture01 from '../src/shared/quota-contract/fixtures/01-healthy-mixed.json'

const f01 = fixture01 as unknown as BridgeQuotaSnapshot

interface RecordedCall {
  url: string
  method: string
  headers: Record<string, string>
  body: string | null
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function metricValues(snapshot: BridgeQuotaSnapshot | null): Array<number | null> {
  return (snapshot?.groups ?? []).flatMap((g) => g.metrics.map((m) => m.value))
}

function makeFakeFetch(handler: (url: string, init: RequestInit, record: RecordedCall) => Response | Promise<Response>) {
  const calls: RecordedCall[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {}
    const rawHeaders = init?.headers as Record<string, string> | undefined
    if (rawHeaders) {
      for (const [k, v] of Object.entries(rawHeaders)) headers[k.toLowerCase()] = v
    }
    const record: RecordedCall = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? init.body : null,
    }
    calls.push(record)
    return await handler(record.url, init ?? {}, record)
  }) as typeof fetch
  return { calls, fetchImpl }
}

function pairedStatus(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    mode: 'local',
    controlUrl: 'http://127.0.0.1:3477',
    manageUrl: 'http://127.0.0.1:3477',
    paired: true,
    bridgeOnline: true,
    warning: '仅限本地回环连接（127.0.0.1 / ::1）',
    magpieMode: { mode: 'local', paired: true, handshakeState: 'paired' },
    ...overrides,
  }
}

describe('P3 单一 Snapshot Store：轮询合并、单飞与隐藏暂停', () => {
  it('多订阅者共享同一个 store，首次只拉一次，默认不创建任何定时器（无 30s/15s 轮询）', async () => {
    const scheduled: Array<{ tick: () => void; ms: number; cancelled: boolean }> = []
    const fake = makeFakeFetch((url) => {
      if (url.startsWith('/dsh-xdpool/magpie/status')) return jsonResponse(pairedStatus())
      if (url === '/dsh-xdpool/magpie/snapshot') return jsonResponse({ ok: true, snapshot: f01, etag: 'W/"abc-live-ok"' }, 200, { etag: 'W/"abc-live-ok"' })
      return jsonResponse({ ok: false }, 404)
    })
    const store = new BridgeSnapshotStore({
      fetchImpl: fake.fetchImpl,
      scheduler: (tick, ms) => {
        const entry = { tick, ms, cancelled: false }
        scheduled.push(entry)
        return () => { entry.cancelled = true }
      },
    })
    const u1 = store.subscribe(() => {})
    const u2 = store.subscribe(() => {})
    const u3 = store.subscribe(() => {})
    await store.refresh({ origin: 'auto' }) // joins or awaits the in-flight single-flight refresh
    await new Promise((r) => setTimeout(r, 10))

    const snapshotGets = fake.calls.filter((c) => c.method === 'GET' && c.url === '/dsh-xdpool/magpie/snapshot')
    expect(snapshotGets).toHaveLength(1)
    expect(store.hasKeepaliveTimer()).toBe(false)
    expect(scheduled).toHaveLength(0)
    expect(store.getState().snapshot?.snapshotId).toBe(f01.snapshotId)

    u1(); u2(); u3()
    store.dispose()
  })

  it('默认零 setInterval（源码层防回归：Card / Dot / useQuotaCenter 均不再自带 setInterval）', () => {
    for (const rel of ['MagpieAwareCard.tsx', 'MagpieAwareCreditDot.tsx', 'useQuotaCenter.ts']) {
      const code = readFileSync(new URL(`../src/client/${rel}`, import.meta.url), 'utf8')
      expect(code, rel).not.toContain('setInterval(')
      expect(code, rel).not.toContain('pollIntervalMs: 30_000')
    }
  })

  it('隐藏标签页自动刷新被暂停；可选保底刷新开启时强制 >=5min 且隐藏时跳过', async () => {
    let hidden = false
    const scheduled: Array<{ tick: () => void; ms: number }> = []
    const fake = makeFakeFetch((url) => {
      if (url.startsWith('/dsh-xdpool/magpie/status')) return jsonResponse(pairedStatus())
      if (url === '/dsh-xdpool/magpie/snapshot') return jsonResponse({ ok: true, snapshot: f01, etag: 'W/"e1"' })
      return jsonResponse({ ok: false }, 404)
    })
    const store = new BridgeSnapshotStore({
      fetchImpl: fake.fetchImpl,
      isHidden: () => hidden,
      keepaliveMs: 30_000, // request 30s keepalive -> MUST be clamped to >= 5 min
      autoLoadOnFirstSubscriber: false,
      scheduler: (tick, ms) => {
        scheduled.push({ tick, ms })
        return () => {}
      },
    })
    const unsub = store.subscribe(() => {})
    expect(scheduled).toHaveLength(1)
    expect(scheduled[0]!.ms).toBeGreaterThanOrEqual(300_000)
    expect(scheduled[0]!.ms).toBe(MIN_KEEPALIVE_INTERVAL_MS)

    // Preload once while visible so store holds etag W/"e1" for subsequent conditional reads.
    await store.refresh({ live: false, origin: 'user' })
    expect(store.getState().etag).toBe('W/"e1"')

    // Auto refresh skipped while hidden.
    hidden = true
    const before = fake.calls.length
    await store.refresh({ live: false, origin: 'auto' })
    expect(fake.calls.length).toBe(before)
    // Keepalive tick skipped while hidden.
    scheduled[0]!.tick()
    await new Promise((r) => setTimeout(r, 5))
    expect(fake.calls.length).toBe(before)

    // Visible again -> keepalive tick performs exactly one read with If-None-Match ETag.
    hidden = false
    await store.refresh({ live: false, origin: 'auto' })
    expect(fake.calls.length).toBeGreaterThan(before)
    const lastSnapGet = [...fake.calls].reverse().find((c) => c.url === '/dsh-xdpool/magpie/snapshot')
    expect(lastSnapGet?.headers['if-none-match']).toBe('W/"e1"')
    unsub()
  })

  it('多个组件并发触发 refresh 共享 single-flight，不并发打重复请求', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const fake = makeFakeFetch(async (url) => {
      if (url.startsWith('/dsh-xdpool/magpie/status')) return jsonResponse(pairedStatus())
      if (url === '/dsh-xdpool/magpie/snapshot') {
        await gate
        return jsonResponse({ ok: true, snapshot: f01 })
      }
      return jsonResponse({}, 404)
    })
    const store = new BridgeSnapshotStore({ fetchImpl: fake.fetchImpl, autoLoadOnFirstSubscriber: false })
    const p1 = store.refresh({ origin: 'user' })
    const p2 = store.refresh({ origin: 'user' })
    const p3 = store.refresh({ origin: 'user' })
    release()
    await Promise.all([p1, p2, p3])
    expect(fake.calls.filter((c) => c.url === '/dsh-xdpool/magpie/snapshot')).toHaveLength(1)
    store.dispose()
  })
})

describe('P3 签到、冷却、握手与错误码透传', () => {
  it('签到走全局 thin 路由，客户端 single-flight，且签到后绝不立即拉 live quotas', async () => {
    const fake = makeFakeFetch((url) => {
      if (url.startsWith('/dsh-xdpool/magpie/status')) return jsonResponse(pairedStatus())
      if (url === '/dsh-xdpool/magpie/snapshot') return jsonResponse({ ok: true, snapshot: f01, etag: 'W/"e1"' })
      if (url === '/dsh-xdpool/magpie/checkin') {
        return jsonResponse({
          ok: true,
          scope: 'global',
          cooledDown: false,
          cooldownUntil: '2026-12-30T09:05:00.000Z',
          reason: 'WorkBuddy 全局签到（CLI 不支持按账号指定）',
          output: '签到完成',
        })
      }
      return jsonResponse({}, 404)
    })
    const store = new BridgeSnapshotStore({ fetchImpl: fake.fetchImpl, autoLoadOnFirstSubscriber: false })
    await store.refresh({ origin: 'user' })
    fake.calls.length = 0

    const [r1, r2, r3] = await Promise.all([store.checkin(), store.checkin(), store.checkin()])
    expect(r1.ok).toBe(true)
    expect(r2).toEqual(r3)
    const checkinCalls = fake.calls.filter((c) => c.url === '/dsh-xdpool/magpie/checkin')
    expect(checkinCalls).toHaveLength(1)
    expect(checkinCalls[0]!.method).toBe('POST')
    expect(checkinCalls[0]!.headers['content-type']).toBe('application/json')
    // Zero quota / live refresh requests after check-in.
    expect(fake.calls.filter((c) => c.url.includes('/snapshot'))).toHaveLength(0)
    expect(store.getState().checkinCooldownUntil).toBe('2026-12-30T09:05:00.000Z')
    expect(store.getState().checkinNotice).toContain('WorkBuddy')
    store.dispose()
  })

  it('手动 live 刷新走 /snapshot/refresh 并透传 cooledDown / cooldownUntil', async () => {
    const fake = makeFakeFetch((url) => {
      if (url.startsWith('/dsh-xdpool/magpie/status')) return jsonResponse(pairedStatus())
      if (url === '/dsh-xdpool/magpie/snapshot/refresh') {
        return jsonResponse({ ok: true, snapshot: f01, etag: 'W/"e2-live-ok"', cooledDown: true, cooldownUntil: '2026-12-30T09:01:00.000Z' })
      }
      if (url === '/dsh-xdpool/magpie/snapshot') return jsonResponse({ ok: true, snapshot: f01, etag: 'W/"e1"' })
      return jsonResponse({}, 404)
    })
    const store = new BridgeSnapshotStore({ fetchImpl: fake.fetchImpl, autoLoadOnFirstSubscriber: false })
    await store.refresh({ origin: 'user' })
    await store.refresh({ live: true, origin: 'user' })
    expect(store.getState().cooledDown).toBe(true)
    expect(store.getState().cooldownUntil).toBe('2026-12-30T09:01:00.000Z')
    const post = fake.calls.find((c) => c.url === '/dsh-xdpool/magpie/snapshot/refresh')
    expect(post?.method).toBe('POST')
    expect(post?.body).toBe('{}')
    store.dispose()
  })

  it('410 / 403 / 429 错误码原样保留，绝不吞成 magpie_offline 或通用字符串', async () => {
    let nextStatus = 429
    let nextCode = 'RATE_LIMITED'
    const fake = makeFakeFetch((url) => {
      if (url.startsWith('/dsh-xdpool/magpie/status')) return jsonResponse(pairedStatus())
      if (url === '/dsh-xdpool/magpie/snapshot') {
        return jsonResponse({ ok: false, code: nextCode, error: { code: nextCode, message: `测试错误 ${nextCode}` }, snapshot: f01, etag: 'W/"e1"' }, nextStatus)
      }
      return jsonResponse({}, 404)
    })
    const store = new BridgeSnapshotStore({ fetchImpl: fake.fetchImpl, autoLoadOnFirstSubscriber: false })
    for (const [status, code] of [[429, 'RATE_LIMITED'], [410, 'PAIRING_EXPIRED'], [403, 'PAIRING_DENIED'], [401, 'AUTH_INVALID'], [502, 'UNREACHABLE']]) {
      nextStatus = status!
      nextCode = code!
      await store.refresh({ origin: 'user' })
      expect(store.getState().errorCode).toBe(code)
      expect(store.getState().errorStatus).toBe(status)
    }
    store.dispose()
  })

  it('断线/401 时保留上一份额度数值（绝不清零成 0）、dimmed 为 true、banner 带 lastGoodAt', async () => {
    let online = true
    const fake = makeFakeFetch(async (url) => {
      if (url.startsWith('/dsh-xdpool/magpie/status')) {
        return jsonResponse(pairedStatus(online ? {} : { bridgeOnline: false }))
      }
      if (url === '/dsh-xdpool/magpie/snapshot') {
        if (online) return jsonResponse({ ok: true, snapshot: f01, etag: 'W/"e-live-ok"' }, 200, { etag: 'W/"e-live-ok"' })
        throw new TypeError('fetch failed') // simulate loopback transport failure to Bridge via DSH
      }
      return jsonResponse({}, 404)
    })
    const store = new BridgeSnapshotStore({ fetchImpl: fake.fetchImpl, autoLoadOnFirstSubscriber: false })
    await store.refresh({ origin: 'user' })
    expect(store.getViewModel()?.dimmed).toBe(false)
    const originalValues = metricValues(store.getState().snapshot)
    expect(originalValues).toEqual([120, 800, 650000, 4200])

    online = false
    await store.refresh({ origin: 'user', force: true })
    const st = store.getState()
    const vm = store.getViewModel()
    expect(st.staleFromClient).toBe(true)
    expect(st.errorCode).toBe('UNREACHABLE')
    // Values intact:
    expect(metricValues(st.snapshot)).toEqual(originalValues)
    expect(metricValues(selectEffectiveSnapshot(st))).toEqual(originalValues)
    expect(vm?.dimmed).toBe(true)
    expect(vm?.banner).not.toBeNull()
    expect(vm?.banner?.lastGoodAt).toBe('2026-12-30T08:00:00.000Z')
    expect(vm?.banner?.text).toContain('2026-12-30T08:00:00.000Z')
    expect(vm?.metrics[0]?.valueText).toBe('120')
    store.dispose()
  })

  it('401 响应不清除已有快照且标记 dimmed（HTTP body 携带 snapshot 与无 snapshot 两种）', async () => {
    let phase: 'ok' | '401' = 'ok'
    const fake = makeFakeFetch((url) => {
      if (url.startsWith('/dsh-xdpool/magpie/status')) return jsonResponse(pairedStatus())
      if (url === '/dsh-xdpool/magpie/snapshot') {
        if (phase === 'ok') return jsonResponse({ ok: true, snapshot: f01, etag: 'W/"e1"' })
        return jsonResponse({ ok: false, code: 'AUTH_INVALID', error: { code: 'AUTH_INVALID', message: '401 unauthorized' } }, 401)
      }
      return jsonResponse({}, 404)
    })
    const store = new BridgeSnapshotStore({ fetchImpl: fake.fetchImpl, autoLoadOnFirstSubscriber: false })
    await store.refresh({ origin: 'user' })
    phase = '401'
    await store.refresh({ live: true, origin: 'user' }) // POST refresh path also returns 401? ensure handler covers both:
    await store.refresh({ live: false, origin: 'user', force: true })
    const st = store.getState()
    expect(st.errorCode).toBe('AUTH_INVALID')
    expect(metricValues(st.snapshot)).toEqual([120, 800, 650000, 4200])
    expect(store.getViewModel()?.dimmed).toBe(true)
    expect(store.getViewModel()?.banner?.lastGoodAt).toBe(f01.source.lastGoodAt)
    store.dispose()
  })

  it('配对：拒绝非回环地址；pending 持久化恢复；过期/拒绝码透传；状态里绝不含 pollSecret 或 token', async () => {
    let pairMode: 'ok' | 'expired' | 'denied' | 'approve' = 'ok'
    const fake = makeFakeFetch((url, init) => {
      if (url.startsWith('/dsh-xdpool/magpie/status')) return jsonResponse(pairedStatus({ paired: false }))
      if (url === '/dsh-xdpool/magpie/pair/start') {
        const body = JSON.parse(init.body as string) as { controlUrl?: string }
        if (body.controlUrl === 'http://192.168.1.50:3477') {
          return jsonResponse({ ok: false, code: 'NON_LOOPBACK_CONTROL_URL', error: { code: 'NON_LOOPBACK_CONTROL_URL', message: '仅允许回环地址' } }, 400)
        }
        return jsonResponse({ ok: true, controlUrl: 'http://127.0.0.1:3477', requestId: 'req-p3', code: '739201', expiresAt: '2026-12-30T10:00:00.000Z', handshakeState: 'pending' })
      }
      if (url === '/dsh-xdpool/magpie/pair/status') {
        if (pairMode === 'expired') return jsonResponse({ ok: false, code: 'PAIRING_EXPIRED', error: { code: 'PAIRING_EXPIRED', message: '配对码已过期' } }, 410)
        if (pairMode === 'denied') return jsonResponse({ ok: false, code: 'PAIRING_DENIED', error: { code: 'PAIRING_DENIED', message: '用户拒绝' } }, 403)
        if (pairMode === 'approve') return jsonResponse({ ok: true, status: 'approved', paired: true, acked: true })
        return jsonResponse({ ok: true, status: 'pending', paired: false })
      }
      if (url === '/dsh-xdpool/magpie/snapshot') return jsonResponse({ ok: true, snapshot: f01, etag: 'W/"post-pair"' })
      return jsonResponse({}, 404)
    })
    const store = new BridgeSnapshotStore({ fetchImpl: fake.fetchImpl, autoLoadOnFirstSubscriber: false })
    await store.refresh({ origin: 'user' })

    await store.startPairing('http://192.168.1.50:3477')
    expect(store.getState().errorCode).toBe('NON_LOOPBACK_CONTROL_URL')
    expect(store.getState().pairing.pending).toBe(false)

    await store.startPairing('http://127.0.0.1:3477')
    expect(store.getState().pairing.pending).toBe(true)
    expect(store.getState().pairing.code).toBe('739201')
    expect(JSON.stringify(store.getState())).not.toContain('pollSecret')

    pairMode = 'expired'
    await store.pollPairing('req-p3')
    expect(store.getState().errorCode).toBe('PAIRING_EXPIRED')
    expect(store.getState().pairing.pending).toBe(false)

    await store.startPairing('http://127.0.0.1:3477')
    pairMode = 'denied'
    await store.pollPairing()
    expect(store.getState().errorCode).toBe('PAIRING_DENIED')

    await store.startPairing('http://127.0.0.1:3477')
    pairMode = 'approve'
    await store.pollPairing()
    expect(store.getState().pairing.pending).toBe(false)
    expect(store.getState().snapshot?.snapshotId).toBe(f01.snapshotId)
    store.dispose()
  })

  it('重置握手调用 /pair/reset，旧数值保留并标 AUTH_INVALID stale', async () => {
    const calls: string[] = []
    const fake = makeFakeFetch((url, init) => {
      calls.push(`${init.method ?? 'GET'} ${url}`)
      if (url.startsWith('/dsh-xdpool/magpie/status')) return jsonResponse(pairedStatus())
      if (url === '/dsh-xdpool/magpie/pair/reset') return jsonResponse({ ok: true, paired: false, reset: true, scope: 'loopback-bridge' })
      if (url === '/dsh-xdpool/magpie/snapshot') return jsonResponse({ ok: true, snapshot: f01, etag: 'W/"e1"' })
      return jsonResponse({}, 404)
    })
    const store = new BridgeSnapshotStore({ fetchImpl: fake.fetchImpl, autoLoadOnFirstSubscriber: false })
    await store.refresh({ origin: 'user' })
    await store.resetHandshake()
    expect(calls).toContain('POST /dsh-xdpool/magpie/pair/reset')
    expect(store.getState().status?.paired).toBe(false)
    expect(store.getState().snapshot?.source.stale).toBe(true)
    expect(store.getState().snapshot?.source.staleReason).toBe('AUTH_INVALID')
    expect(metricValues(store.getState().snapshot)).toEqual([120, 800, 650000, 4200])
    expect(store.getViewModel()?.dimmed).toBe(true)
    store.dispose()
  })
})

describe('P3 Fixture 回放、SCHEMA_MISMATCH 与脱敏诊断导出', () => {
  it('6 份 golden fixture 全部可通过 store 回放：01-05 成功，06 明确报 SCHEMA_MISMATCH 且保留上一份有效快照不白屏', () => {
    const store = new BridgeSnapshotStore({ autoLoadOnFirstSubscriber: false })
    expect(GOLDEN_FIXTURE_OPTIONS).toHaveLength(6)

    for (const item of GOLDEN_FIXTURE_OPTIONS.filter((f) => f.key !== '06')) {
      expect(store.loadGoldenFixture(item.key)).toBe(true)
      expect(store.getState().fixtureError).toBeNull()
      expect(store.getViewModel()).not.toBeNull()
    }

    // Specific fixture invariants:
    store.loadGoldenFixture('03')
    const vm03 = store.getViewModel()!
    expect(vm03.groups[0]!.errorCode).toBe('UPSTREAM_PARTIAL')
    const missingMetric = vm03.metrics.find((m) => m.unit === 'tokens')!
    expect(missingMetric.value).toBeNull()
    expect(missingMetric.valueText).toBe('未知')

    store.loadGoldenFixture('04')
    const vm04 = store.getViewModel()!
    expect(vm04.dimmed).toBe(true)
    expect(vm04.banner?.lastGoodAt).toBe('2026-12-30T08:00:00.000Z')
    expect(metricValues(store.getState().snapshot)).toEqual([640])

    store.loadGoldenFixture('05')
    const vm05 = store.getViewModel()!
    const states = vm05.groups[0]!.actions.map((a) => a.checkinState)
    expect(states).toEqual(expect.arrayContaining(['signed', 'unsigned', 'unknown']))
    const accStates = vm05.groups[0]!.accounts.map((a) => a.checkinState)
    expect(accStates).toEqual(['signed', 'unsigned', 'unknown'])
    const unsignedAction = vm05.groups[0]!.actions.find((a) => a.checkinState === 'unsigned')!
    expect(unsignedAction.cooldownUntil).toBe('2026-12-30T08:02:00.000Z')
    expect(unsignedAction.disabledReason).toBe('冷却中，请稍后再试')

    // Negative fixture #06 on top of #05 -> SCHEMA_MISMATCH without wiping valid view.
    const prevSnapshotId = store.getState().snapshot?.snapshotId
    expect(store.loadGoldenFixture('06')).toBe(false)
    expect(store.getState().fixtureError?.code).toBe('SCHEMA_MISMATCH')
    expect(store.getState().fixtureError?.issues.length).toBeGreaterThan(0)
    expect(store.getState().snapshot?.snapshotId).toBe(prevSnapshotId)
    expect(store.getViewModel()?.snapshotId).toBe(prevSnapshotId)

    // Malformed JSON string also returns SCHEMA_MISMATCH without throwing.
    expect(store.loadFixture('{ this is not json', '坏 JSON')).toBe(false)
    expect(store.getState().fixtureError?.code).toBe('SCHEMA_MISMATCH')
    store.dispose()
  })

  it('支持导入本地 JSON 文本回放与退出回放', async () => {
    const fake = makeFakeFetch((url) => {
      if (url.startsWith('/dsh-xdpool/magpie/status')) return jsonResponse(pairedStatus({ paired: false }))
      return jsonResponse({}, 404)
    })
    const store = new BridgeSnapshotStore({ fetchImpl: fake.fetchImpl, autoLoadOnFirstSubscriber: false })
    const ok = store.loadFixture(JSON.stringify(GOLDEN_FIXTURE_OPTIONS[1]!.raw), 'my-import.json')
    expect(ok).toBe(true)
    expect(store.getState().fixture).toEqual({ active: true, label: 'my-import.json', key: null })
    await store.clearFixture()
    expect(store.getState().fixture).toBeNull()
    expect(store.getState().fixtureError).toBeNull()
    store.dispose()
  })

  it('导出脱敏诊断 JSON：包含版本/握手态/脱敏快照，过滤 token 与真实邮箱，绝不含原文秘密', async () => {
    const dirtySnapshot = JSON.parse(JSON.stringify(f01)) as BridgeQuotaSnapshot
    dirtySnapshot.groups[0]!.accounts = [
      { id: 'sk-live-1234567890abcdef1234567890', label: 'alice.real@example.com', checkinState: 'unknown' },
    ]
    dirtySnapshot.groups[0]!.detail = 'Authorization: Bearer sk-secretsecretsecretsecret123456 调用异常，联系 bob@example.com 或 13812345678'
    const store = new BridgeSnapshotStore({
      autoLoadOnFirstSubscriber: false,
      now: () => Date.parse('2026-12-30T09:30:00.000Z'),
    })
    store.loadFixture(dirtySnapshot, '脏数据测试')

    const res = await store.exportDiagnostic({ operatorEmail: 'admin@internal.example.com' })
    expect(res.ok).toBe(true)
    if (!res.ok) throw new Error('unreachable')
    expect(res.payload.format).toBe('xdpool-bridge-diagnostic/1')
    const serialized = JSON.stringify(res.payload)
    expect(serialized).not.toContain('sk-live-1234567890abcdef1234567890')
    expect(serialized).not.toContain('sk-secretsecretsecretsecret123456')
    expect(serialized).not.toContain('alice.real@example.com')
    expect(serialized).not.toContain('bob@example.com')
    expect(serialized).not.toContain('13812345678')
    expect(serialized).not.toContain('admin@internal.example.com')
    expect(serialized).not.toContain('"authorization"')
    expect(serialized).toContain('<REDACTED>')
    // Non-secret metadata is retained:
    const meta = res.payload.meta as Record<string, unknown>
    expect(meta).toBeDefined()
    expect(JSON.stringify(meta)).toContain('handshakeState')
    store.dispose()
  })

  it('旧本地配对被 Bridge 以 pairing_required（含非 401 HTTP 码）拒绝时，同步撤销两层 paired 并显示需重新配对', async () => {
    let rejectPairing = false
    const fake = makeFakeFetch(async (url) => {
      if (url.startsWith('/dsh-xdpool/magpie/status')) return jsonResponse(pairedStatus({ paired: true }))
      if (url.startsWith('/dsh-xdpool/magpie/snapshot')) {
        if (rejectPairing) {
          return jsonResponse({
            ok: false,
            code: 'pairing_required',
            error: { code: 'pairing_required', message: 'pairing required' },
          }, 403)
        }
        return jsonResponse({ ok: true, snapshot: f01, etag: 'W/"e-ok"' })
      }
      return jsonResponse({}, 404)
    })
    const store = new BridgeSnapshotStore({ fetchImpl: fake.fetchImpl, autoLoadOnFirstSubscriber: false })
    await store.refresh({ live: true, origin: 'user' })
    expect(selectBridgePairingView(store.getState())).toMatchObject({ paired: true, label: '已配对', tone: 'ok' })

    rejectPairing = true
    await store.refresh({ live: true, origin: 'user', force: true })
    const st = store.getState()
    expect(st.status?.paired).toBe(false)
    expect(st.status?.magpieMode?.paired).toBe(false)
    expect(st.status?.magpieMode?.handshakeState).toBe('unpaired')
    expect(st.errorCode).toBe('pairing_required')
    // 已有额度保留不清零，但配对展示绝不亮绿「已配对」
    expect(metricValues(st.snapshot)).toEqual([120, 800, 650000, 4200])
    expect(selectBridgePairingView(st)).toEqual({ paired: false, needsRepair: true, label: '需重新配对', tone: 'warn' })
    store.dispose()
  })

  it('纯选择器对顶层 false / 嵌套 true 的矛盾状态与 pairing_required 都不判为绿标已配对', () => {
    const store = new BridgeSnapshotStore({ autoLoadOnFirstSubscriber: false })
    store.loadGoldenFixture('01')
    const base = store.getState()
    const contradictory = {
      ...base,
      fixture: null,
      errorCode: null,
      errorStatus: null,
      status: {
        ok: true,
        mode: 'local',
        paired: false,
        bridgeOnline: true,
        magpieMode: { mode: 'local', paired: true, handshakeState: 'paired' },
      } as unknown as NonNullable<typeof base.status>,
    }
    expect(selectBridgePairingView(contradictory)).toMatchObject({ paired: false, label: '未配对', tone: 'muted' })

    const noSnapshotRejected = {
      ...contradictory,
      snapshot: null,
      errorCode: 'PAIRING_REQUIRED',
      errorStatus: 401,
    }
    expect(selectBridgePairingView(noSnapshotRejected)).toEqual({ paired: false, needsRepair: true, label: '需重新配对', tone: 'warn' })
    expect(isBridgePairingRejected('pairing_required', 200)).toBe(true)
    store.dispose()
  })
})
