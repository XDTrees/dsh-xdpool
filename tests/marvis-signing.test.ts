import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MarvisSignatureError,
  isTencentSigner,
  marvisExt,
  marvisContext,
  marvisUskeyStatus,
  parseSignatureReport,
  loginPlaceholderUskey,
  resetMarvisNative,
  resetMarvisQimeiForTesting,
  safeNativeSdkError,
  setMarvisBeaconLoaderForTesting,
  signatureVerdict,
} from '../src/marvis-protocol.ts'
import { MarvisHostAdapter } from '../src/marvis-host-adapter.ts'
import { marvisChat, marvisWallet } from '../src/marvis-upstream.ts'

/**
 * 签名、流内错误帧、钱包业务码。
 *
 * 真实签名要走 Windows 的 Beacon DLL，CI 上没有；所以这里用可注入的假 SDK 覆盖分支：
 * 「签不出来就中止」比「签不出来发随机票撞 4100404」重要得多，而后者正是审查指出的问题。
 */

const QQ = { openid: 'a'.repeat(32), accessToken: 't', loginType: '1', guid: 'g'.repeat(32), expiresAt: 0 }
const WX = { openid: 'b'.repeat(32), accessToken: 't2', loginType: '2', guid: 'h'.repeat(32), expiresAt: 0 }

const SSE_OK = 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
const sseError = (code: number, msg: string): string => `data: ${JSON.stringify({ code, msg })}\n\n`

function fakeBeacon(options: { failGetUskey?: boolean; emptyUskey?: boolean } = {}) {
  const commons: Record<string, string>[] = []
  const identities: [string, string][] = []
  const mod = {
    init: () => 0,
    setCommonParams: (common: Record<string, string>) => { commons.push(common) },
    setLoginIdentity: (openid: string, loginType: string) => { identities.push([openid, loginType]) },
    getUskey: () => {
      if (options.failGetUskey === true) throw new Error('boom')
      return options.emptyUskey === true ? '' : 'SIGNED-TICKET'
    },
    getQimei: () => '',
  }
  return { mod, commons, identities }
}

/** 记录每次 fetch 的请求，并按顺序返回给定响应。 */
function recordFetch(responses: Response[]): { url: string; headers: Record<string, string>; body: string }[] {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({
      url,
      headers: init.headers as Record<string, string>,
      body: typeof init.body === 'string' ? init.body : '',
    })
    const next = responses.shift()
    if (next === undefined) throw new Error('unexpected extra fetch')
    return next
  })
  return calls
}

const okStream = (): Response => new Response(SSE_OK, {
  status: 200,
  headers: { 'content-type': 'text/event-stream' },
})

function chat(account: typeof QQ, extra: Record<string, unknown> = {}) {
  return marvisChat({
    account,
    model: 'main-auto',
    messages: [{ role: 'user', content: 'hi' }],
    system: 'You are an AI agent powered by DeepSeek Harness.',
    signal: new AbortController().signal,
    ...extra,
  })
}

afterEach(() => {
  setMarvisBeaconLoaderForTesting(null)
  vi.unstubAllGlobals()
})

describe('the chat path refuses to send an unsigned request', () => {
  it('native mode aborts before fetch when the SDK is unavailable', async () => {
    const calls = recordFetch([])
    setMarvisBeaconLoaderForTesting(() => null)
    await expect(chat(QQ, { uskeyMode: 'native' })).rejects.toThrow(/Beacon|中止/u)
    // 关键：一次网络请求都没有发出去。
    expect(calls).toHaveLength(0)
  })

  it('aborts before fetch when getUskey throws', async () => {
    const calls = recordFetch([])
    const { mod } = fakeBeacon({ failGetUskey: true })
    setMarvisBeaconLoaderForTesting(() => mod)
    await expect(chat(QQ)).rejects.toThrow(/getUskey/u)
    expect(calls).toHaveLength(0)
  })

  it('aborts before fetch when getUskey returns an empty ticket', async () => {
    const calls = recordFetch([])
    const { mod } = fakeBeacon({ emptyUskey: true })
    setMarvisBeaconLoaderForTesting(() => mod)
    await expect(chat(QQ)).rejects.toThrow(/空票|中止/u)
    expect(calls).toHaveLength(0)
  })

  it('keeps a random placeholder only for the login window (no context)', () => {
    // 登录窗口没有 busInfo，只能显式用随机票；聊天路径永远走不到这里。
    expect(marvisExt({ guid: 'g'.repeat(32) })).toContain('uskey')
    expect(loginPlaceholderUskey()).not.toBe(loginPlaceholderUskey())
  })
})

describe('setCommonParams follows the account in use', () => {
  it('passes the current account every time, with its own login type (1/2)', async () => {
    const { mod, commons } = fakeBeacon()
    setMarvisBeaconLoaderForTesting(() => mod)
    recordFetch([okStream(), okStream()])

    await chat(QQ)
    await chat(WX)

    expect(commons).toHaveLength(2)
    /*
      SDK 侧要的是**账号自己的** QC/WX 码（1/2），不是聊天头里的 `6`：前者是登录身份，
      后者是 client 的 LOGIN_TYPE_PC_MARVIS。两边混用会让票绑错身份 → 4100404。
    */
    expect(commons[0]).toEqual({ guid: QQ.guid, login_openid: QQ.openid, login_type: '1' })
    expect(commons[1]).toEqual({ guid: WX.guid, login_openid: WX.openid, login_type: '2' })
    // 两个号之间没有把 guid 串在一起。
    expect(commons[0]?.['guid']).not.toBe(commons[1]?.['guid'])
  })

  it('binds each ticket to its account with the SDK login identity (QC / WX)', async () => {
    const { mod, identities } = fakeBeacon()
    setMarvisBeaconLoaderForTesting(() => mod)
    recordFetch([okStream(), okStream()])

    await chat(QQ)
    await chat(WX)

    // 不调用 setLoginIdentity，票里没有账号绑定，上游会按未登录身份 4100404。
    expect(identities).toEqual([
      [QQ.openid, 'QC'],
      [WX.openid, 'WX'],
    ])
  })

  it('falls back to MARVIS_LOGIN_TYPE only when the account carries no login type', async () => {
    const { mod, commons } = fakeBeacon()
    setMarvisBeaconLoaderForTesting(() => mod)
    recordFetch([okStream()])
    const previous = process.env['MARVIS_LOGIN_TYPE']
    process.env['MARVIS_LOGIN_TYPE'] = '9'
    try {
      await chat({ ...QQ, loginType: '' } as typeof QQ)
    } finally {
      if (previous === undefined) delete process.env['MARVIS_LOGIN_TYPE']
      else process.env['MARVIS_LOGIN_TYPE'] = previous
    }
    expect(commons[0]?.['login_type']).toBe('9')
  })
})

describe('error frames inside an HTTP 200 stream', () => {
  it('retries a 4100406 once, with a freshly signed identity', async () => {
    const { mod } = fakeBeacon()
    setMarvisBeaconLoaderForTesting(() => mod)
    const calls = recordFetch([
      new Response(sseError(4100406, '非法请求'), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      okStream(),
    ])

    const result = await chat(QQ, { firstLine: { mode: 'blocked', text: 'You are Marvis.' } })
    expect(result.text).toBe('ok')
    expect(calls).toHaveLength(2)
    // 重发换了请求上下文，所以 uskey 的签名原文（ext）也必须变。
    expect(calls[1]!.headers['Ual-Access-MarvisExt']).not.toBe(calls[0]!.headers['Ual-Access-MarvisExt'])
    expect(calls[1]!.headers['Marvis-Response-ID']).not.toBe(calls[0]!.headers['Marvis-Response-ID'])
  })

  it('does not retry once a delta has already been shown', async () => {
    const { mod } = fakeBeacon()
    setMarvisBeaconLoaderForTesting(() => mod)
    const body = 'data: {"choices":[{"delta":{"content":"半截话"}}]}\n\n' + sseError(4100406, '非法请求')
    const calls = recordFetch([new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })])

    await expect(chat(QQ, { firstLine: { mode: 'blocked', text: 'You are Marvis.' } }))
      .rejects.toThrow(/4100406/u)
    expect(calls).toHaveLength(1)
  })

  it('never retries 4100404 and points at the signature', async () => {
    const { mod } = fakeBeacon()
    setMarvisBeaconLoaderForTesting(() => mod)
    const calls = recordFetch([
      new Response(sseError(4100404, '请求被风控拦截'), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    ])
    await expect(chat(QQ)).rejects.toThrow(/4100404/u)
    expect(calls).toHaveLength(1)
  })

  it('never retries 4100403 and asks for a re-login', async () => {
    const { mod } = fakeBeacon()
    setMarvisBeaconLoaderForTesting(() => mod)
    const calls = recordFetch([
      new Response(sseError(4100403, '登录态过期'), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    ])
    await expect(chat(QQ)).rejects.toThrow(/登录态已过期/u)
    expect(calls).toHaveLength(1)
  })
})

describe('native identity binding fails closed', () => {
  it('refuses to sign when the SDK has no setLoginIdentity', async () => {
    const calls = recordFetch([])
    const getUskey = vi.fn(() => 'SHOULD-NOT-BE-USED')
    setMarvisBeaconLoaderForTesting(() => ({
      init: () => 0,
      setCommonParams: () => {},
      getUskey,
      getQimei: () => '',
    }))
    const error = await chat(QQ, { uskeyMode: 'native' }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MarvisSignatureError)
    expect((error as Error).message).toContain('setLoginIdentity')
    // 关键：身份绑定不可用时不再继续调 getUskey，也不发请求。
    expect(getUskey).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
  })

  it('refuses to sign when setLoginIdentity throws', async () => {
    const calls = recordFetch([])
    const getUskey = vi.fn(() => 'SHOULD-NOT-BE-USED')
    setMarvisBeaconLoaderForTesting(() => ({
      init: () => 0,
      setCommonParams: () => {},
      setLoginIdentity: () => { throw new Error('bind boom') },
      getUskey,
      getQimei: () => '',
    }))
    const error = await chat(QQ, { uskeyMode: 'native' }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MarvisSignatureError)
    expect((error as Error).message).toContain('setLoginIdentity 抛错')
    expect(getUskey).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
  })

  it('refuses to sign when setCommonParams is missing', async () => {
    const calls = recordFetch([])
    const getUskey = vi.fn(() => 'SHOULD-NOT-BE-USED')
    setMarvisBeaconLoaderForTesting(() => ({
      init: () => 0,
      setLoginIdentity: () => {},
      getUskey,
      getQimei: () => '',
    }))
    const error = await chat(QQ, { uskeyMode: 'native' }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MarvisSignatureError)
    expect((error as Error).message).toContain('setCommonParams')
    expect(getUskey).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
  })

  it('refuses to sign when setCommonParams throws', async () => {
    const calls = recordFetch([])
    const getUskey = vi.fn(() => 'SHOULD-NOT-BE-USED')
    setMarvisBeaconLoaderForTesting(() => ({
      init: () => 0,
      setCommonParams: () => { throw new Error('common boom') },
      setLoginIdentity: () => {},
      getUskey,
      getQimei: () => '',
    }))
    const error = await chat(QQ, { uskeyMode: 'native' }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MarvisSignatureError)
    expect((error as Error).message).toContain('setCommonParams 抛错')
    expect(getUskey).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
  })
})

describe('native SDK exceptions are sanitized', () => {
  const FAKE_OPENID = 'openid_FAKE_SECRET_123'
  const FAKE_QIMEI = 'qimei_FAKE_0123456789abcdef0123456789abcdef'
  const FAKE_USKEY = 'uskey_FAKE_ABCDEF_XYZ'
  const LEAK = `${FAKE_OPENID} ${FAKE_QIMEI} ${FAKE_USKEY}`

  const leaked = (extra: Record<string, unknown> = {}): Error => Object.assign(new Error(LEAK), extra)

  it('never forwards a setCommonParams exception message or an oversized code', async () => {
    recordFetch([])
    setMarvisBeaconLoaderForTesting(() => ({
      init: () => 0,
      setCommonParams: () => { throw leaked({ code: 'X'.repeat(80) }) },
      setLoginIdentity: () => {},
      getUskey: () => 'SHOULD-NOT-BE-USED',
      getQimei: () => '',
    }))
    const error = await chat(QQ, { uskeyMode: 'native' }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MarvisSignatureError)
    const message = (error as Error).message
    expect(message).toContain('setCommonParams 抛错')
    expect(message).toContain('Error')
    // 原文一个字都不能出现，超长 code 也不带。
    for (const secret of [FAKE_OPENID, FAKE_QIMEI, FAKE_USKEY, 'X'.repeat(80)]) {
      expect(message).not.toContain(secret)
    }
    expect(message).not.toContain('stack')
  })

  it('keeps a finite numeric code but drops the message for setLoginIdentity', async () => {
    recordFetch([])
    setMarvisBeaconLoaderForTesting(() => ({
      init: () => 0,
      setCommonParams: () => {},
      setLoginIdentity: () => { throw leaked({ code: 4100411 }) },
      getUskey: () => 'SHOULD-NOT-BE-USED',
      getQimei: () => '',
    }))
    const error = await chat(QQ, { uskeyMode: 'native' }).catch((caught: unknown) => caught)
    const message = (error as Error).message
    expect(message).toContain('setLoginIdentity 抛错')
    expect(message).toContain('code=4100411')
    expect(message).not.toContain(FAKE_OPENID)
    expect(message).not.toContain(FAKE_QIMEI)
    expect(message).not.toContain(FAKE_USKEY)
  })

  it('keeps an identifier-shaped error name and a short ASCII code for getUskey', async () => {
    recordFetch([])
    const thrown = Object.assign(new Error(LEAK), { name: 'NapiError', code: 'E_INVALID' })
    setMarvisBeaconLoaderForTesting(() => ({
      init: () => 0,
      setCommonParams: () => {},
      setLoginIdentity: () => {},
      getUskey: () => { throw thrown },
      getQimei: () => '',
    }))
    const error = await chat(QQ, { uskeyMode: 'native' }).catch((caught: unknown) => caught)
    const message = (error as Error).message
    expect(message).toContain('getUskey 抛错')
    expect(message).toContain('NapiError')
    expect(message).toContain('code=E_INVALID')
    for (const secret of [FAKE_OPENID, FAKE_QIMEI, FAKE_USKEY]) {
      expect(message).not.toContain(secret)
    }
  })

  it('labels a thrown non-Error without echoing its fields', async () => {
    recordFetch([])
    setMarvisBeaconLoaderForTesting(() => ({
      init: () => 0,
      setCommonParams: () => {},
      setLoginIdentity: () => { throw { code: 'EINVAL', message: LEAK } },
      getUskey: () => 'SHOULD-NOT-BE-USED',
      getQimei: () => '',
    }))
    const error = await chat(QQ, { uskeyMode: 'native' }).catch((caught: unknown) => caught)
    const message = (error as Error).message
    expect(message).toContain('non-Error')
    expect(message).toContain('code=EINVAL')
    expect(message).not.toContain(FAKE_OPENID)
  })

  it('drops an identifier-shaped error name that is not on the allowlist', async () => {
    recordFetch([])
    setMarvisBeaconLoaderForTesting(() => ({
      init: () => 0,
      setCommonParams: () => {},
      // 旧实现用「像标识符」的正则，这个名字会被原样带出去。
      setLoginIdentity: () => { throw Object.assign(new Error('x'), { name: FAKE_OPENID }) },
      getUskey: () => 'SHOULD-NOT-BE-USED',
      getQimei: () => '',
    }))
    const error = await chat(QQ, { uskeyMode: 'native' }).catch((caught: unknown) => caught)
    const message = (error as Error).message
    expect(message).toContain('setLoginIdentity 抛错')
    expect(message).toContain('Error')
    expect(message).not.toContain(FAKE_OPENID)
  })

  it('drops unknown short codes and uid-like numbers instead of echoing them', () => {
    const shortCode = Object.assign(new Error('x'), { code: 'OPENID_FAKE_SECRET_123' })
    const summary = safeNativeSdkError('Beacon setCommonParams', shortCode)
    expect(summary).toContain('Beacon setCommonParams 抛错')
    expect(summary).not.toContain('OPENID_FAKE_SECRET_123')
    expect(summary).not.toContain('code=')

    // uid / 雪花 id 这类大整数不在白名单里，不能当成错误码回显。
    const uidCode = Object.assign(new Error('x'), { code: 9348572394857 })
    expect(safeNativeSdkError('Beacon getUskey', uidCode)).not.toContain('9348572394857')
  })

  it('survives throwing name/code getters without raising a second error', () => {
    const trapped = new Error(LEAK)
    Object.defineProperty(trapped, 'name', { get: () => { throw new Error('name boom') } })
    Object.defineProperty(trapped, 'code', { get: () => { throw new Error('code boom') } })
    const summary = safeNativeSdkError('Beacon setLoginIdentity', trapped)
    expect(summary).toContain('setLoginIdentity 抛错')
    expect(summary).toContain('Error')
    expect(summary).not.toContain('boom')
    expect(summary).not.toContain(FAKE_OPENID)
  })

  it('sanitizes the SDK init entry through the same wrapper', () => {
    const summary = safeNativeSdkError(
      'Beacon init',
      Object.assign(new Error(LEAK), { name: 'NapiError', code: 'napi_generic_failure' }),
    )
    expect(summary).toContain('Beacon init 抛错')
    expect(summary).toContain('NapiError')
    expect(summary).toContain('code=napi_generic_failure')
    for (const secret of [FAKE_OPENID, FAKE_QIMEI, FAKE_USKEY]) {
      expect(summary).not.toContain(secret)
    }
  })

  it('never echoes a getQimei exception into the diagnostics', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xdpool-signing-qimei-'))
    const previousDir = process.env['MARVIS_NATIVE_DIR']
    const previous = process.env['MARVIS_QIMEI_DISABLE']
    /*
      vitest 默认用 MARVIS_QIMEI_DISABLE=1 隔离本机设备文件；这条要真走到 SDK 那一级。
      显式 MARVIS_NATIVE_DIR 让非 Windows（CI）也越过「默认目录不探」的平台闸门。
    */
    process.env['MARVIS_NATIVE_DIR'] = dir
    process.env['MARVIS_QIMEI_DISABLE'] = '0'
    resetMarvisNative()
    resetMarvisQimeiForTesting()
    try {
      setMarvisBeaconLoaderForTesting(() => ({
        init: () => 0,
        setCommonParams: () => {},
        setLoginIdentity: () => {},
        getUskey: () => 'TEST-TICKET',
        getQimei: () => { throw leaked() },
      }))
      const status = marvisUskeyStatus('auto')
      // auto 先看 qimei：SDK 取不到就走原生，诊断里只有阶段名与安全类型。
      expect(status.qimeiProblem ?? '').toContain('beacon.getQimei()')
      expect(status.qimeiProblem ?? '').not.toContain(FAKE_OPENID)
      expect(status.qimeiProblem ?? '').not.toContain(FAKE_QIMEI)
    } finally {
      if (previousDir === undefined) delete process.env['MARVIS_NATIVE_DIR']
      else process.env['MARVIS_NATIVE_DIR'] = previousDir
      if (previous === undefined) delete process.env['MARVIS_QIMEI_DISABLE']
      else process.env['MARVIS_QIMEI_DISABLE'] = previous
      resetMarvisNative()
      resetMarvisQimeiForTesting()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps the host log line free of SDK exception text', async () => {
    const logs: string[] = []
    const adapter = new MarvisHostAdapter({
      account: async () => ({ ...QQ, expiresAt: Date.now() + 3_600_000 }),
      firstLine: () => ({ mode: 'off', text: '' }),
      log: (message) => { logs.push(message) },
    })
    setMarvisBeaconLoaderForTesting(() => ({
      init: () => 0,
      setCommonParams: () => {},
      setLoginIdentity: () => { throw leaked() },
      getUskey: () => 'SHOULD-NOT-BE-USED',
      getQimei: () => '',
    }))
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const error = await (async () => {
      for await (const chunk of adapter.stream({
        model: 'main-auto',
        messages: [{ role: 'user', content: 'hi' }],
      } as never)) {
        void chunk
      }
    })().catch((caught: unknown) => caught)
    expect(fetchSpy).not.toHaveBeenCalled()
    const logged = logs.join('\n')
    expect(logged).toContain('setLoginIdentity 抛错')
    expect(logged).not.toContain(FAKE_OPENID)
    expect((error as Error).message).not.toContain(FAKE_OPENID)
  })
})

describe('authenticode verdicts', () => {
  const files = ['beacon_napi.node', 'qimei.dll', 'beacon_sdk.dll', 'beacon_wrapper.dll']
  const tencent = 'CN=Tencent Technology (Shenzhen) Company Limited, O=Tencent Technology (Shenzhen) Company Limited, L=Paris, S=Ile-de-France, C=FR'
  const reportOf = (status: string, subject: string): string =>
    JSON.stringify(files.map(file => ({ file, status, subject })))

  it('accepts four valid files signed by Tencent', () => {
    expect(signatureVerdict(files, parseSignatureReport(reportOf('Valid', tencent))).ok).toBe(true)
  })

  it('rejects a file whose status is not Valid', () => {
    const report = parseSignatureReport(JSON.stringify([
      { file: files[0], status: 'Valid', subject: tencent },
      { file: files[1], status: 'NotSigned', subject: '' },
      { file: files[2], status: 'Valid', subject: tencent },
      { file: files[3], status: 'Valid', subject: tencent },
    ]))
    const verdict = signatureVerdict(files, report)
    expect(verdict.ok).toBe(false)
    expect(verdict.reason).toContain('NotSigned')
  })

  it('rejects a valid signature from somebody else', () => {
    const verdict = signatureVerdict(files, parseSignatureReport(reportOf('Valid', 'CN=Evil Corp, O=Evil')))
    expect(verdict.ok).toBe(false)
    expect(verdict.reason).toContain('不是腾讯')
  })

  it('treats a missing entry as a failure', () => {
    const report = parseSignatureReport(JSON.stringify([{ file: files[0], status: 'Valid', subject: tencent }]))
    expect(signatureVerdict(files, report).reason).toContain('没有验签结果')
  })

  it('accepts the Chinese subject and tolerates whitespace variants', () => {
    expect(isTencentSigner('CN=深圳市腾讯计算机系统有限公司, O=深圳市腾讯计算机系统有限公司')).toBe(true)
    expect(isTencentSigner('CN=Tencent  Technology (Shenzhen)  Company Limited')).toBe(true)
    expect(isTencentSigner('CN=Tencent Technology(Shenzhen) Company Limited')).toBe(true)
    // 不能因为串里带 "Tencent" 三个字就放行。
    expect(isTencentSigner('CN=NotTencent Ltd, O=Evil')).toBe(false)
  })
})

describe('the wallet endpoint', () => {
  it('surfaces a business error code instead of a zero balance', async () => {
    vi.stubGlobal('fetch', async () => new Response(
      JSON.stringify({ code: 4100403, msg: '登录态已过期' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))
    const wallet = await marvisWallet(QQ)
    expect(wallet.error).toContain('4100403')
    expect(wallet.error).toContain('登录态已过期')
  })

  it('surfaces a missing data object as an error', async () => {
    vi.stubGlobal('fetch', async () => new Response(
      JSON.stringify({ code: 0, msg: 'ok' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))
    const wallet = await marvisWallet(QQ)
    expect(wallet.error).toContain('data')
  })

  it('still reads a normal payload', async () => {
    vi.stubGlobal('fetch', async () => new Response(
      JSON.stringify({ code: 0, data: { total_tokens: 1000, used_tokens: 250, avail_tokens: 750 } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))
    const wallet = await marvisWallet(QQ)
    expect(wallet.error).toBeUndefined()
    expect(wallet.total).toBe(1000)
    expect(wallet.used).toBe(250)
    expect(wallet.available).toBe(750)
  })
})

describe('context helper', () => {
  it('mints distinct ids per call', () => {
    const one = marvisContext('main-auto')
    const two = marvisContext('main-auto')
    expect(one.conversationId).not.toBe(two.conversationId)
    expect(one.responseId).not.toBe(two.responseId)
  })
})
