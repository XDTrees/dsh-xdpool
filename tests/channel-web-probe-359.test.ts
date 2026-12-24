/**
 * 上游方法接线的「先搭链路」脚手架：探针本身要可测。
 *
 * 这一轮不改 pack、不接 CodeArts/Qoder 的上游方法（真实请求体留给 GPT 审核），
 * 所以先把 Web 链路钉住：随机负例、RPC 信封、只读约束、令牌不外泄。等上游方法
 * 落地时，只需要把 `runProbe` 里的调用点换成新方法，断言和清理方式不变。
 */
import { describe, expect, it } from 'vitest'
import {
  PROVIDERS,
  describeResult,
  randomId,
  redact,
  rpcEnvelope,
  runProbe,
  unwrap,
} from '../tools/probe-channel-web.mjs'

describe('探针的随机数据与信封', () => {
  it('随机 id 每次不同、带前缀、只含十六进制', () => {
    const first = randomId()
    const second = randomId()
    expect(first).not.toBe(second)
    expect(first).toMatch(/^zz-probe-[0-9a-f]{12}$/u)
  })

  it('RPC 信封与卡片发送的形状一致', () => {
    const body = rpcEnvelope('account.list', { provider: 'codearts' }, 'probe-1')
    expect(body).toEqual({
      type: 'client-request',
      rpcId: 'probe-1',
      method: 'channel-pack',
      payload: { method: 'account.list', payload: { provider: 'codearts' } },
    })
  })

  it('覆盖三个渠道：codearts / qoder / qodercn', () => {
    expect([...PROVIDERS]).toEqual(['codearts', 'qoder', 'qodercn'])
  })
})

describe('输出与解包', () => {
  it('redact 抹掉 token 参数与常见键值', () => {
    expect(redact('GET /?token=tok-123')).toBe('GET /?token=[redacted]')
    expect(redact('cookie: sid-abc')).toBe('cookie=[redacted]')
    expect(redact('plain line')).toBe('plain line')
  })

  it('unwrap 解出 server-response.result，非信封原样返回', () => {
    expect(unwrap({ type: 'server-response', rpcId: 'r', result: { ok: true, value: 1 } })).toEqual({ ok: true, value: 1 })
    expect(unwrap({ ok: true })).toEqual({ ok: true })
  })

  it('describeResult 只报形状，不报内容', () => {
    expect(describeResult({ ok: true, value: { accounts: [] } })).toBe('ok:object(accounts)')
    expect(describeResult({ ok: true, value: [1, 2] })).toBe('ok:array(2)')
    expect(describeResult({ ok: false, error: { code: 'gateway/bad-request' } })).toBe('error:gateway/bad-request')
    expect(describeResult(undefined)).toBe('no-result')
  })
})

/** 一个按 URL 路由的假 fetch：只应答探针会问的只读接口。 */
function scriptedFetch(): typeof fetch {
  let rpcIndex = 0
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.pathname === '/' && url.searchParams.has('token')) {
      return new Response(null, { status: 303, headers: { location: '/', 'set-cookie': 'sid=test; Path=/' } })
    }
    if (url.pathname === '/dsh-xdpool/channels') {
      return Response.json({ state: 'ready', channels: PROVIDERS.map(id => ({ id })) })
    }
    if (url.pathname === '/api/channel-pack') {
      if ((init?.method ?? 'GET') === 'GET') return new Response('not found', { status: 404 })
      const body = JSON.parse(String(init?.body ?? '{}'))
      if (body.type !== 'client-request') {
        return Response.json({ type: 'server-response', rpcId: 'invalid-request', result: { ok: false, error: { code: 'gateway/bad-request' } } })
      }
      rpcIndex += 1
      const method = body.payload?.method
      const result = method === 'account.list'
        ? { ok: true, value: { accounts: [] } }
        : { ok: true, value: { statuses: {} } }
      return Response.json({ type: 'server-response', rpcId: `r${String(rpcIndex)}`, result })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch
}

describe('runProbe 走完整条只读链路', () => {
  it('全部用例通过，且不写任何东西', async () => {
    const lines: string[] = []
    const rows = await runProbe({ token: 'test-token', fetchImpl: scriptedFetch(), log: line => lines.push(line) })
    expect(rows.every(row => row.ok)).toBe(true)
    expect(rows.map(row => row.name)).toEqual([
      'channels.roster',
      'rpc.provider.status',
      'rpc.account.list:codearts',
      'rpc.account.list:qoder',
      'rpc.account.list:qodercn',
      'rpc.provider.status:unknown-provider',
      'rpc.bad-envelope',
      'rpc.get-not-allowed',
    ])
    /* 任何一行都不允许出现令牌原文。 */
    expect(lines.join('\n')).not.toContain('test-token')
  })

  it('没有会话 cookie 时立刻失败，不继续打接口', async () => {
    const noCookie = (async () => new Response(null, { status: 303, headers: { location: '/' } })) as unknown as typeof fetch
    await expect(runProbe({ token: 'x', fetchImpl: noCookie })).rejects.toThrow(/session cookie/u)
  })
})
