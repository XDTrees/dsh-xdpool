import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkBuddyCredential } from '../src/accounts.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import { marvisChat } from '../src/marvis-upstream.ts'
import { resetMarvisQimeiForTesting, setMarvisBeaconLoaderForTesting, type MarvisAccount } from '../src/marvis-protocol.ts'
import {
  appendVerboseLineForTest,
  isVerboseLoggingEnabled,
  resetVerboseLogForTests,
  setVerboseLogging,
  summarizeErrorBody,
  summarizeSafeHeaders,
  summarizeChatBodyShape,
  modelLabelForLog,
  redactForLog,
  verboseEvent,
  verboseLogPath,
  verboseConfigPath,
  VERBOSE_MAX_BYTES,
  VERBOSE_MAX_FILES,
  VERBOSE_MAX_LINE_CHARS,
  VERBOSE_SNIPPET_MAX_CHARS,
} from '../src/verbose-log.ts'
import { resetWorkBuddyRiskCircuitsForTests, tripWorkBuddyRiskCircuit } from '../src/workbuddy-risk-circuit.ts'

const dirs: string[] = []

function world(): string {
  const dir = mkdtempSync(join(tmpdir(), 'xdpool-verbose-test-'))
  dirs.push(dir)
  vi.stubEnv('DSH_HOME', dir)
  resetVerboseLogForTests()
  resetWorkBuddyRiskCircuitsForTests()
  return dir
}

afterEach(() => {
  setMarvisBeaconLoaderForTesting(null)
  resetMarvisQimeiForTesting()
  resetVerboseLogForTests()
  resetWorkBuddyRiskCircuitsForTests()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fakeCredential(uid: string, domain = 'copilot.tencent.com'): WorkBuddyCredential {
  return {
    accessToken: 'fake-access-token-9f8e7d6c5b4a3210SECRET',
    refreshToken: 'fake-refresh-token-ABCDEFGH12345678SECRET',
    expiresAtMs: Date.now() + 3600_000,
    uid,
    domain,
    sourcePath: 'test-fixture',
  }
}

function readRaw(): string {
  const file = verboseLogPath()
  if (!existsSync(file)) return ''
  return readFileSync(file, 'utf8')
}

function readEntries(): Array<Record<string, unknown>> {
  const raw = readRaw()
  if (raw === '') return []
  return raw
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line.slice(line.indexOf(' ') + 1)) as Record<string, unknown>)
}

function expectEveryLineValidJsonWithinLimit(): void {
  const raw = readRaw()
  for (const line of raw.split('\n').filter(Boolean)) {
    expect(line.length).toBeLessThanOrEqual(VERBOSE_MAX_LINE_CHARS)
    expect(() => JSON.parse(line.slice(line.indexOf(' ') + 1))).not.toThrow()
  }
}

function sseResponse(chunks: string[], failAt?: number): Response {
  let index = 0
  const enc = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await new Promise(resolve => setTimeout(resolve, 4))
      if (failAt !== undefined && index === failAt) {
        controller.error(new Error('simulated stream drop'))
        return
      }
      if (index >= chunks.length) {
        controller.close()
        return
      }
      controller.enqueue(enc.encode(chunks[index]!))
      index += 1
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

const SSE_FRAMES = [
  'data: {"choices":[{"delta":{"content":"a"}}]}\n\n',
  'data: {"choices":[{"delta":{"content":"b"},"finish_reason":"stop"}]}\n\n',
  'data: [DONE]\n\n',
]

describe('verbose logging switch', () => {
  it('is OFF by default and writes nothing to disk during chatStream', async () => {
    const dir = world()
    const fetchImpl = vi.fn(async () => new Response('<html><title>401 Authorization Required</title></html>', { status: 401 }))
    const client = new WorkBuddyUpstreamClient({ fetchImpl })
    const res = await client.chatStream(fakeCredential('uid-off-default'), JSON.stringify({ model: 'm', messages: [] }))
    expect(res.ok).toBe(false)
    expect(isVerboseLoggingEnabled()).toBe(false)
    expect(existsSync(verboseLogPath())).toBe(false)
    expect(existsSync(verboseConfigPath())).toBe(false)
    expect(existsSync(join(dir, '.xdpool'))).toBe(false)
  })

  it('honours DSH_XDPOOL_VERBOSE override over persisted setting', () => {
    world()
    setVerboseLogging(true)
    expect(isVerboseLoggingEnabled()).toBe(true)
    vi.stubEnv('DSH_XDPOOL_VERBOSE', '0')
    expect(isVerboseLoggingEnabled()).toBe(false)
    vi.stubEnv('DSH_XDPOOL_VERBOSE', 'off')
    expect(isVerboseLoggingEnabled()).toBe(false)
    setVerboseLogging(false)
    vi.stubEnv('DSH_XDPOOL_VERBOSE', '1')
    expect(isVerboseLoggingEnabled()).toBe(true)
    vi.stubEnv('DSH_XDPOOL_VERBOSE', 'TRUE')
    expect(isVerboseLoggingEnabled()).toBe(true)
    vi.stubEnv('DSH_XDPOOL_VERBOSE', 'unexpected-value')
    expect(isVerboseLoggingEnabled()).toBe(false)
  })

  it('never writes files for verboseEvent when disabled', () => {
    world()
    for (let i = 0; i < 50; i += 1) verboseEvent({ event: 'token_refresh_start', detail: 'disabled' })
    expect(existsSync(verboseLogPath())).toBe(false)
  })
})

describe('verbose header/body redaction and error classification', () => {
  it('allowlists safe headers and shape-only conversation IDs', () => {
    const summary = summarizeSafeHeaders({
      'User-Agent': 'WorkBuddy/5.13.2',
      'X-Product': 'SaaS',
      'X-Conversation-ID': '550e8400-e29b-41d4-a716-446655440000',
      'Authorization': 'Bearer secret-bearer-value-1234567890',
      'Cookie': 'session=cookie-secret-value',
      'X-Refresh-Token': 'refresh-secret-token-value',
      'X-Device-Token': 'device-token-secret',
      'X-Userinfo': '{"uid":"secret-uid-json"}',
    })
    const text = JSON.stringify(summary)
    expect(summary.values).toMatchObject({ 'User-Agent': 'WorkBuddy/5.13.2', 'X-Product': 'SaaS' })
    expect(summary.shapes).toMatchObject({ 'X-Conversation-ID': { length: 36, format: 'uuid' } })
    for (const secret of ['secret-bearer', 'cookie-secret', 'refresh-secret', 'device-token-secret', 'secret-uid-json', '550e8400-e29b-41d4-a716-446655440000']) {
      expect(text).not.toContain(secret)
    }
  })

  it('distinguishes APISIX HTML 401 vs JSON 12153 vs JSON 11140 without leaking secrets', async () => {
    world()
    setVerboseLogging(true)
    const longFakeToken = 'tok_' + 'aB3dEf9'.repeat(12)
    const secretPrompt = 'USER_PROMPT_SECRET_MARK_XYZ_987'
    const secretUid = 'raw-uid-998877665544-full-value'
    const fakeEmail = 'someone@example-secret.test'
    const fakePhone = '13800138000'

    const queue = [
      new Response(
        `<html><head><title>401 Authorization Required</title><script>var k="${longFakeToken}";</script></head><body>APISIX denied ${longFakeToken}</body></html>`,
        { status: 401, headers: { 'content-type': 'text/html' } },
      ),
      new Response(JSON.stringify({ code: 12153, msg: `会话失效 ${longFakeToken} ${fakeEmail}` }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
      new Response(JSON.stringify({ code: 11140, msg: `risk refusal ${fakePhone}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ]
    let idx = 0
    const fetchImpl = vi.fn(async () => queue[idx++]!)
    const client = new WorkBuddyUpstreamClient({ fetchImpl })
    const body = JSON.stringify({
      model: 'test-model-v1',
      messages: [
        { role: 'system', content: `system ${secretPrompt}` },
        { role: 'user', content: secretPrompt },
      ],
      tools: [{ type: 'function', function: { name: 't1' } }],
      stream: true,
    })

    const r1 = await client.chatStream(fakeCredential(secretUid), body, undefined)
    const r2 = await client.chatStream(fakeCredential(secretUid), body, undefined)
    const r3 = await client.chatStream(fakeCredential(secretUid), body, undefined)
    expect(r1.ok).toBe(false)
    expect(r2.ok).toBe(false)
    expect(r3.ok).toBe(false)

    const raw = readRaw()
    const entries = readEntries().filter(e => e['event'] === 'upstream_chat')
    expect(entries).toHaveLength(3)
    const [e1, e2, e3] = [entries[0]!, entries[1]!, entries[2]!]
    const err1 = e1['error'] as Record<string, unknown>
    const err2 = e2['error'] as Record<string, unknown>
    const err3 = e3['error'] as Record<string, unknown>
    expect(err1['kind']).toBe('apisix_html_401')
    expect(err2['kind']).toBe('code_12153')
    expect(err2['businessCode']).toBe(12153)
    expect(err3['kind']).toBe('code_11140')
    expect(err3['businessCode']).toBe(11140)
    expect(e1['path']).toBe('/v2/chat/completions')
    expect(e1['method']).toBe('POST')
    expect(typeof e1['requestId']).toBe('string')
    expect(e1['ttftMs']).toBeTypeOf('number')
    expect(e1['elapsedMs']).toBeTypeOf('number')
    const reqBody = (e1['req'] as Record<string, Record<string, unknown>>)['body']!
    expect(reqBody['model']).toBe('test-model-v1')
    expect(reqBody['messagesCount']).toBe(2)
    expect(reqBody['toolsCount']).toBe(1)
    expect(reqBody['stream']).toBe(true)
    expect(typeof reqBody['systemChars']).toBe('number')
    expect(e1['uidHash']).toMatch(/^[0-9a-f]{8}$/u)

    for (const forbidden of [longFakeToken, secretPrompt, secretUid, fakeEmail, fakePhone, 'fake-access-token', 'fake-refresh-token']) {
      expect(raw).not.toContain(forbidden)
    }
    expect(raw).not.toContain('Bearer secret')
    expectEveryLineValidJsonWithinLimit()
    for (const err of [err1, err2, err3]) {
      expect(String(err['snippet']).length).toBeLessThanOrEqual(VERBOSE_SNIPPET_MAX_CHARS)
    }
  })

  it('records openConversation circuit skip and verboseEvent fields without raw uid', () => {
    world()
    setVerboseLogging(true)
    tripWorkBuddyRiskCircuit('cn')
    const fetchImpl = vi.fn()
    const client = new WorkBuddyUpstreamClient({ fetchImpl: fetchImpl as unknown as typeof fetch })
    return client.openConversation(fakeCredential('raw-uid-conv-skip-12345')).then(async () => {
      expect(fetchImpl).not.toHaveBeenCalled()
      const entries = readEntries()
      expect(entries.some(e => e['event'] === 'open_conversation_skip' && e['reason'] === 'risk_circuit_open')).toBe(true)
      expect(readRaw()).not.toContain('raw-uid-conv-skip-12345')
    })
  })

  it('rotates across active + .1 + .2 (3 files total) and drops the oldest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'xdpool-verbose-rot-'))
    dirs.push(dir)
    const file = join(dir, 'verbose.log')
    for (let i = 0; i < 60; i += 1) {
      appendVerboseLineForTest(file, JSON.stringify({ i, pad: 'x'.repeat(100) }), 600)
    }
    expect(existsSync(`${file}.1`)).toBe(true)
    expect(existsSync(`${file}.2`)).toBe(true)
    expect(existsSync(`${file}.3`)).toBe(false)
    const totalSize = [file, `${file}.1`, `${file}.2`]
      .map(p => statSync(p).size)
      .reduce((a, b) => a + b, 0)
    for (const p of [file, `${file}.1`, `${file}.2`]) {
      expect(statSync(p).size).toBeLessThanOrEqual(600 + 150)
    }
    expect(totalSize).toBeLessThanOrEqual(3 * (600 + 150))
    const combined = [file, `${file}.1`, `${file}.2`].map(p => readFileSync(p, 'utf8')).join('\n')
    expect(combined).not.toContain('"i":0,')
  })

  it('preserves long hyphenated model IDs verbatim while masking bearer/token/JWT/hex secrets', () => {
    for (const id of [
      'deepseek-v4-flash',
      'deepseek-v4.1-flash-external',
      'deepseek-v4-1-flash-261017-antidowngrade',
    ]) {
      expect(modelLabelForLog(id)).toBe(id)
      expect(summarizeChatBodyShape(JSON.stringify({ model: id, messages: [] }))['model']).toBe(id)
    }
    // General redactForLog rule is unchanged — 38-char contiguous token still masked there.
    expect(redactForLog('deepseek-v4-1-flash-261017-antidowngrade')).toBe('[redacted-long]')
    for (const bad of [
      'Bearer sk-live-abcdef123456',
      'token=supersecretvalue',
      'api_key=abcdef1234567890',
      'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyIjoiMTIzIn0.signature',
      'a'.repeat(40),
      'model with spaces',
      'x'.repeat(200),
    ]) {
      expect(modelLabelForLog(bad)).toBe('[redacted-model]')
    }
  })

  it('exposes 5 MiB x 3 limits and 512-char snippet budget', () => {
    expect(VERBOSE_MAX_BYTES).toBe(5 * 1024 * 1024)
    expect(VERBOSE_MAX_FILES).toBe(3)
    expect(VERBOSE_MAX_LINE_CHARS).toBe(4096)
    expect(VERBOSE_SNIPPET_MAX_CHARS).toBe(512)
    expect(summarizeErrorBody(502, '<html>Bad Gateway</html>').kind).toBe('http_5xx')
  })

  it('keeps 512-char 11133 extError.message details while masking secrets and staying valid JSON', async () => {
    world()
    setVerboseLogging(true)
    const marker = 'tail marker reason effort detail 777'
    const extMsg = 'Value out of range here. '.repeat(8) + marker + '. ' + 'More detail follows here. '.repeat(8)
    const bodyText = JSON.stringify({
      code: 11133,
      msg: 'model_param_invalid',
      extError: { code: 'model_param_invalid', param: 'reasoning.effort', message: extMsg },
    })
    const summary = summarizeErrorBody(400, bodyText)
    expect(summary.businessCode).toBe(11133)
    expect(summary.snippet.length).toBeGreaterThan(200)
    expect(summary.snippet.length).toBeLessThanOrEqual(512)
    expect(summary.snippet).toContain(marker)

    const qimeiVal = '0123456789abcdef0123456789abcdef0123'
    const jwtVal = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyIjoiMTIzIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6y'
    const secretTail = [
      'Bearer sk-live-token-abcdef1234567890',
      jwtVal,
      'token=superSecretTokenValue999',
      'requestId=reqSensitiveValue12345',
      'Cookie: session=cookieSecretSession99',
      `cf_clearance=cfClearanceSecret123`,
      `qimei36=${qimeiVal}`,
      'uid=rawUidSensitiveNumber884422',
      'alice@example-secret.org',
      '13712345678',
      'Z'.repeat(40),
      marker,
    ].join(' | ')
    const bigError = `${bodyText} ${secretTail} ${'padding '.repeat(400)}`
    const fetchImpl = vi.fn(async () => new Response(bigError, { status: 400, headers: { 'content-type': 'application/json' } }))
    const client = new WorkBuddyUpstreamClient({ fetchImpl })
    const res = await client.chatStream(fakeCredential('uid-512'), JSON.stringify({ model: 'm', messages: [], stream: true }))
    expect(res.ok).toBe(false)

    const entries = readEntries().filter(e => e['event'] === 'upstream_chat')
    const err = entries[0]!['error'] as Record<string, unknown>
    expect(String(err['snippet']).length).toBeLessThanOrEqual(512)
    expect(String(err['snippet'])).toContain(marker)
    expectEveryLineValidJsonWithinLimit()
    const raw = readRaw()
    const redactedSecrets = redactForLog(secretTail)
    for (const secret of [
      'sk-live-token-abcdef1234567890', jwtVal, 'superSecretTokenValue999', 'reqSensitiveValue12345',
      'cookieSecretSession99', 'cfClearanceSecret123', qimeiVal, 'rawUidSensitiveNumber884422',
      'alice@example-secret.org', '13712345678', 'Z'.repeat(40),
    ]) {
      expect(redactedSecrets).not.toContain(secret)
      expect(raw).not.toContain(secret)
    }
  })
})

describe('stream completion verbose event (upstream_chat_end)', () => {
  it('writes upstream_chat immediately on headers and upstream_chat_end on EOF with totalMs >= ttftMs', async () => {
    world()
    setVerboseLogging(true)
    const fetchImpl = vi.fn(async () => sseResponse(SSE_FRAMES))
    const client = new WorkBuddyUpstreamClient({ fetchImpl })
    const res = await client.chatStream(fakeCredential('uid-eof'), JSON.stringify({ model: 'm', messages: [], stream: true }))
    expect(res.ok).toBe(true)
    // Before consuming the body, upstream_chat is already persisted, and end event is not yet written.
    expect(readEntries().filter(e => e['event'] === 'upstream_chat')).toHaveLength(1)
    expect(readEntries().filter(e => e['event'] === 'upstream_chat_end')).toHaveLength(0)

    let received = 0
    const reader = res.response!.body!.getReader()
    for (;;) {
      const step = await reader.read()
      if (step.done) break
      received += step.value.byteLength
    }
    expect(received).toBeGreaterThan(0)
    const endEvents = readEntries().filter(e => e['event'] === 'upstream_chat_end')
    expect(endEvents).toHaveLength(1)
    const head = readEntries().find(e => e['event'] === 'upstream_chat')!
    const end = endEvents[0]!
    expect(end['requestId']).toBe(head['requestId'])
    expect(end['channel']).toBe(head['channel'])
    expect(end['outcome']).toBe('eof')
    expect(typeof end['ttftMs']).toBe('number')
    expect(typeof end['totalMs']).toBe('number')
    expect(end['totalMs'] as number).toBeGreaterThanOrEqual(end['ttftMs'] as number)
    expectEveryLineValidJsonWithinLimit()
  })

  it('records outcome abort on consumer cancel without breaking cancellation', async () => {
    world()
    setVerboseLogging(true)
    const fetchImpl = vi.fn(async () => sseResponse(SSE_FRAMES))
    const client = new WorkBuddyUpstreamClient({ fetchImpl })
    const res = await client.chatStream(fakeCredential('uid-abort'), JSON.stringify({ model: 'm', messages: [], stream: true }))
    expect(res.ok).toBe(true)
    const reader = res.response!.body!.getReader()
    await reader.read()
    await reader.cancel('caller stop')
    const ends = readEntries().filter(e => e['event'] === 'upstream_chat_end')
    expect(ends).toHaveLength(1)
    expect(ends[0]!['outcome']).toBe('abort')
  })

  it('records outcome error and propagates original stream error', async () => {
    world()
    setVerboseLogging(true)
    const fetchImpl = vi.fn(async () => sseResponse(SSE_FRAMES, 1))
    const client = new WorkBuddyUpstreamClient({ fetchImpl })
    const res = await client.chatStream(fakeCredential('uid-err'), JSON.stringify({ model: 'm', messages: [], stream: true }))
    expect(res.ok).toBe(true)
    const reader = res.response!.body!.getReader()
    await expect((async () => {
      for (;;) {
        const step = await reader.read()
        if (step.done) break
      }
    })()).rejects.toThrow('simulated stream drop')
    const ends = readEntries().filter(e => e['event'] === 'upstream_chat_end')
    expect(ends).toHaveLength(1)
    expect(ends[0]!['outcome']).toBe('error')
    expect(ends[0]!['totalMs'] as number).toBeGreaterThanOrEqual(ends[0]!['ttftMs'] as number)
  })
})

describe('WorkBuddy probe / catalog / checkin / token_refresh verbose events', () => {
  const MODELS_OK = JSON.stringify({
    code: 0,
    msg: 'ok',
    data: {
      models: [{ id: 'm1', name: 'Model One', maxInputTokens: 128000, maxOutputTokens: 4096 }],
      agents: [{ name: 'cli', models: ['m1'] }],
    },
  })

  it('records quota_probe, catalog_fetch, token_refresh and checkin on success without leaking body fields', async () => {
    world()
    setVerboseLogging(true)
    const uid = 'raw-uid-probe-0123456789'
    const secretNick = 'NICKNAME_SHOULD_NEVER_LOG_9988'
    const phone = '13612345678'
    const urls: string[] = []
    const queue = [
      new Response(JSON.stringify({
        code: 0, msg: 'ok',
        data: { Response: { Data: { Accounts: [{ CapacitySize: 100, CapacityRemain: 50, PackageName: `${secretNick}-${phone}` }] } } },
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
      // /v3/config fails with a transient 503 → client falls back to /v2 personal models.
      new Response(JSON.stringify({ code: 50301, msg: 'v3 temporarily unavailable' }), { status: 503 }),
      new Response(MODELS_OK, { status: 200, headers: { 'content-type': 'application/json' } }),
      new Response(JSON.stringify({ code: 0, msg: 'ok', data: { accessToken: 'brand-new-access-token-secret-9999', refreshToken: 'brand-new-refresh-secret-8888' } }), { status: 200 }),
      new Response(JSON.stringify({ code: 0, msg: 'ok', data: { credit: 50, streak_days: 1, is_streak_day: false } }), { status: 200 }),
    ]
    const fetchImpl = vi.fn(async (input: unknown) => {
      urls.push(String(input))
      return queue.shift()!
    })
    const client = new WorkBuddyUpstreamClient({ fetchImpl: fetchImpl as unknown as typeof fetch, catalogRetryBackoffMs: [] })
    const cred = fakeCredential(uid)
    await client.fetchCredits(cred)
    const models = await client.fetchModels(cred)
    expect(models).toHaveLength(1)
    await client.refreshToken(cred)
    await client.claimDailyCheckin(cred)

    const entries = readEntries()
    const byAction = (name: string) => entries.find(e => e['action'] === name)
    expect(byAction('quota_probe')).toMatchObject({ event: 'quota_probe', ok: true, status: 200, channel: 'cn', businessCode: 0, host: 'www.codebuddy.cn', path: '/v2/billing/meter/get-user-resource' })
    expect(byAction('catalog_fetch')).toMatchObject({ action: 'catalog_fetch', ok: false, status: 503, channel: 'cn', path: '/v3/config' })
    expect(entries.find(e => e['action'] === 'catalog_fetch' && e['ok'] === true)).toMatchObject({ action: 'catalog_fetch', ok: true, status: 200, channel: 'cn', path: '/v2/enterprises/personal/models' })
    expect(byAction('token_refresh')).toMatchObject({ action: 'token_refresh', ok: true, status: 200, channel: 'cn', path: '/v2/plugin/auth/token/refresh' })
    expect(byAction('checkin')).toMatchObject({ action: 'checkin', ok: true, status: 200, channel: 'cn', path: '/v2/billing/meter/daily-checkin' })
    const expectedHash = createHash('sha256').update(uid).digest('hex').slice(0, 8)
    expect(byAction('quota_probe')!['uidHash']).toBe(expectedHash)
    for (const e of entries.filter(x => x['action'] !== undefined)) {
      expect(typeof e['elapsedMs']).toBe('number')
      expect(String(e['path'])).not.toContain('?')
    }

    // Global catalog fetch maps to channel=global and pathname-only host/path.
    const globalFetch = vi.fn(async () => new Response(MODELS_OK, { status: 200 }))
    const globalClient = new WorkBuddyUpstreamClient({ fetchImpl: globalFetch as unknown as typeof fetch, catalogRetryBackoffMs: [] })
    await globalClient.fetchModels(fakeCredential(uid, 'www.workbuddy.ai'))
    expect(byAction('catalog_fetch')!['channel']).toBe('cn')
    const okCatalog = readEntries().filter(e => e['action'] === 'catalog_fetch' && e['ok'] === true)
    expect(okCatalog.filter(e => e['channel'] === 'cn')).toHaveLength(1)
    expect(okCatalog.find(e => e['channel'] === 'global')).toMatchObject({ channel: 'global', host: 'www.workbuddy.ai', path: '/v3/config' })

    const raw = readRaw()
    expect(urls.length).toBeGreaterThanOrEqual(4)
    for (const forbidden of [uid, secretNick, phone, 'brand-new-access-token-secret-9999', 'brand-new-refresh-secret-8888']) {
      expect(raw).not.toContain(forbidden)
    }
    expectEveryLineValidJsonWithinLimit()
  })

  it('records failures (HTTP business error and network error) with redacted snippet and unchanged errors', async () => {
    world()
    setVerboseLogging(true)
    const marker = 'ext err detail tail marker 123'
    const extMsg = 'The supplied parameter value is not supported by this model endpoint please adjust. '.repeat(4) + marker
    const longSecret = 's3cr3tLongTokenValue'.repeat(3)
    const queue: Array<Response | Error> = [
      new Response(JSON.stringify({ code: 11133, msg: 'model_param_invalid', extError: { code: 'model_param_invalid', message: extMsg } }), { status: 400 }),
      new Response(JSON.stringify({ code: 50301, msg: `bad gateway v3 token=${longSecret}` }), { status: 503 }),
      new Response(JSON.stringify({ code: 50301, msg: `bad gateway v2 token=${longSecret}` }), { status: 503 }),
      new Error(`connect timeout refresh_token=${longSecret}`),
      new Response(JSON.stringify({ code: 40001, msg: 'claim denied 13911112222 email@secret.test' }), { status: 400 }),
    ]
    const fetchImpl = vi.fn(async () => {
      const next = queue.shift()!
      if (next instanceof Error) throw next
      return next
    })
    const client = new WorkBuddyUpstreamClient({ fetchImpl: fetchImpl as unknown as typeof fetch, catalogRetryBackoffMs: [] })
    const cred = fakeCredential('uid-probe-fail')

    await expect(client.fetchCredits(cred)).rejects.toThrow()
    await expect(client.fetchModels(cred)).rejects.toThrow()
    await expect(client.refreshToken(cred)).rejects.toThrow()
    await expect(client.claimDailyCheckin(cred)).rejects.toThrow()

    const probes = readEntries().filter(e => typeof e['action'] === 'string')
    expect(probes).toHaveLength(5)
    const [p1, p2, p3, p4, p5] = probes as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>]
    expect(p1).toMatchObject({ action: 'quota_probe', ok: false, status: 400, businessCode: 11133 })
    expect(String(p1['snippet'])).toContain(marker)
    expect(String(p1['snippet']).length).toBeLessThanOrEqual(512)
    expect(p2).toMatchObject({ action: 'catalog_fetch', ok: false, status: 503, businessCode: 50301, path: '/v3/config' })
    expect(p3).toMatchObject({ action: 'catalog_fetch', ok: false, status: 503, businessCode: 50301, path: '/v2/enterprises/personal/models' })
    expect(p4).toMatchObject({ action: 'token_refresh', ok: false, status: 0, errorKind: 'transport' })
    expect(p5).toMatchObject({ action: 'checkin', ok: false, status: 400, businessCode: 40001 })
    const raw = readRaw()
    expect(raw).not.toContain(longSecret)
    expect(raw).not.toContain('13911112222')
    expect(raw).not.toContain('email@secret.test')
    expect(raw).not.toContain(cred.uid!)
    expectEveryLineValidJsonWithinLimit()
  })

  it('emits zero probe / Marvis / stream-end log and zero .xdpool directory when OFF', async () => {
    const dir = world()
    setMarvisBeaconLoaderForTesting(() => ({
      init: () => 0,
      setCommonParams: () => {},
      setLoginIdentity: () => {},
      getUskey: () => 'TEST-TICKET',
      getQimei: () => '',
    }))
    vi.stubEnv('MARVIS_NATIVE_DIR', mkdirAndReturn(join(dir, 'native-empty')))
    vi.stubEnv('MARVIS_QIMEI_DISABLE', '1')

    vi.stubGlobal('fetch', async () => new Response(SSE_FRAMES.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    await marvisChat({
      account: { openid: 'o'.repeat(32), accessToken: 'tok', loginType: '1', guid: 'g'.repeat(32), expiresAt: Date.now() + 60_000 },
      model: 'main-auto',
      messages: [{ role: 'user', content: 'hello' }],
      signal: new AbortController().signal,
    })

    const client = new WorkBuddyUpstreamClient({
      fetchImpl: (async () => new Response(JSON.stringify({ code: 0, msg: 'ok', data: { credit: 1, streak_days: 1 } }), { status: 200 })) as unknown as typeof fetch,
      catalogRetryBackoffMs: [],
    })
    await client.claimDailyCheckin(fakeCredential('uid-off-2'))
    expect(existsSync(verboseLogPath())).toBe(false)
    expect(existsSync(join(dir, '.xdpool'))).toBe(false)
  })
})

function mkdirAndReturn(path: string): string {
  mkdirSync(path, { recursive: true })
  return path
}

describe('Marvis verbose outbound trace with ply/lsf zone and skip diagnostics', () => {
  const marvisAccount: MarvisAccount = {
    openid: 'marvis-openid-raw-0123456789abcdef',
    accessToken: 'marvis-access-token-secret-abcdef123456789',
    refreshToken: 'marvis-refresh-token-secret-123456789abc',
    nickname: 'MarvisSecretNickname',
    loginType: '1',
    guid: 'c'.repeat(32),
    expiresAt: Date.now() + 3_600_000,
  }

  function setupMarvisMock(impl: () => Promise<Response> | Response): { wireBodies: string[] } {
    const wireBodies: string[] = []
    setMarvisBeaconLoaderForTesting(() => ({
      init: () => 0,
      setCommonParams: () => {},
      setLoginIdentity: () => {},
      getUskey: () => 'TEST-TICKET',
      getQimei: () => '',
    }))
    resetMarvisQimeiForTesting()
    const dir = mkdtempSync(join(tmpdir(), 'xdpool-marvis-native-empty-'))
    dirs.push(dir)
    vi.stubEnv('MARVIS_NATIVE_DIR', dir)
    vi.stubEnv('MARVIS_QIMEI_DISABLE', '1')
    vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
      wireBodies.push(String(init?.body ?? ''))
      return impl()
    })
    return { wireBodies }
  }

  it('logs success with request/shape fields, exact ply/lsf zone and skip integers and zero prompt leakage', async () => {
    world()
    setVerboseLogging(true)
    const u1 = 'apply_patch then lsf then `inline ply` then\n```js\nply apply_patch\n```\nend'
    const u2 = 'reply now'
    const assistantText = 'assistant has ply SECRET_ASSISTANT_MARKER_555'
    const toolText = 'tool result lsf SECRET_TOOL_MARKER_666'
    const secretDesc = 'apply ply or lsf SECRET_DESC_MARKER_777'
    const { wireBodies } = setupMarvisMock(() => new Response(
      'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    ))

    const result = await marvisChat({
      account: marvisAccount,
      model: 'main-auto',
      system: 'You are Marvis assistant.',
      messages: [
        { role: 'user', content: u1 },
        { role: 'user', content: u2 },
        { role: 'assistant', content: assistantText, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'apply_patch', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: toolText },
      ] as never,
      tools: [{ type: 'function', function: { name: 'apply_patch', description: secretDesc, parameters: { type: 'object', properties: {} } } }] as never,
      signal: new AbortController().signal,
    })
    expect(result.text).toBe('ok')

    const entries = readEntries().filter(e => e['event'] === 'marvis_chat')
    expect(entries).toHaveLength(1)
    const e = entries[0]!
    expect(e).toMatchObject({
      channel: 'marvis',
      model: 'main-auto',
      method: 'POST',
      host: 'yybadaccess.3g.qq.com',
      path: '/v1/chat/completions',
      ok: true,
      status: 200,
      businessCode: 0,
      stream: true,
      roleConvertedCount: 1,
      plyLsfHitCount: 7,
      qimei36State: { present: false, length: 0 },
    })
    expect(String(e['uidHash'])).toMatch(/^[0-9a-f]{8}$/u)
    expect(typeof e['requestId']).toBe('string')
    expect(typeof e['messagesCount']).toBe('number')
    expect(e['systemChars']).toBe('You are Marvis assistant.'.length)
    expect(e['toolsCount']).toBe(1)
    expect(typeof e['bodyChars']).toBe('number')
    expect(e['contentType']).toContain('text/event-stream')
    expect(e['elapsedMs'] as number).toBeGreaterThanOrEqual(e['ttftMs'] as number)
    expect(e['error']).toBeUndefined()
    // New observability fields: upstream finish word + reply lengths (this fixture has no model).
    expect(e['finishReason']).toBe('stop')
    expect(e['replyTextChars']).toBe(2)
    expect(e['replyReasoningChars']).toBe(0)
    expect(e['servedModel']).toBeUndefined()

    const rawZones = e['plyLsfRawByZone'] as Record<string, unknown>
    expect(Object.keys(rawZones).sort()).toEqual(['assistant', 'system', 'tool', 'tools', 'user'])
    for (const v of Object.values(rawZones)) expect(Number.isInteger(v) && (v as number) >= 0).toBe(true)
    expect(rawZones).toMatchObject({ system: 0, user: 6, assistant: 1, tool: 1 })
    expect(rawZones['tools'] as number).toBeGreaterThanOrEqual(2)

    const skipped = e['plyLsfSkippedByReason'] as Record<string, unknown>
    expect(Object.keys(skipped).sort()).toEqual(['fencedCode', 'inlineCode', 'underscoreIdent'])
    expect(skipped).toEqual({ fencedCode: 2, inlineCode: 1, underscoreIdent: 1 })

    // Cross-check plyLsfHitCount against actual inserted U+2060 count in the wire body.
    expect(wireBodies).toHaveLength(1)
    const inserted = (wireBodies[0]!.match(/\u2060/gu) ?? []).length
    expect(e['plyLsfHitCount']).toBe(inserted)
    expect(e['plyLsfHitsByZone']).toEqual({ system: 0, user: 2, assistant: 1, tool: 1, tools: 3 })
    // Non-user assistant/tool text is now safely broken, while tool_calls stay untouched.
    const wireParsed = JSON.parse(wireBodies[0]!) as { messages: Array<Record<string, unknown>>; tools: Array<Record<string, unknown>> }
    expect(e['messagesCount']).toBe(wireParsed.messages.length)
    const wireAssistant = wireParsed.messages.find(m => m['role'] === 'assistant')!
    expect(wireAssistant['content']).toBe('assistant has p\u2060ly SECRET_ASSISTANT_MARKER_555')
    expect(JSON.stringify(wireAssistant['tool_calls'])).not.toContain('\u2060')
    expect((wireParsed.tools[0]!['function'] as Record<string, unknown>)['name']).toBe('apply_patch')

    expectEveryLineValidJsonWithinLimit()
    const raw = readRaw()
    for (const forbidden of [
      marvisAccount.openid, marvisAccount.accessToken, marvisAccount.refreshToken, marvisAccount.nickname!,
      'SECRET_ASSISTANT_MARKER_555', 'SECRET_TOOL_MARKER_666', 'SECRET_DESC_MARKER_777',
    ]) {
      expect(raw).not.toContain(forbidden)
    }
  })

  it('logs qimei36 presence and length only, never the qimei value', async () => {
    world()
    setVerboseLogging(true)
    const qimeiVal = '0123456789abcdef0123456789abcdef0123'
    setupMarvisMock(() => new Response(
      'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    ))
    vi.stubEnv('MARVIS_QIMEI36', qimeiVal)
    resetMarvisQimeiForTesting()

    await marvisChat({
      account: marvisAccount,
      model: 'main-auto',
      messages: [{ role: 'user', content: 'hi' }],
      signal: new AbortController().signal,
    })
    const e = readEntries().find(x => x['event'] === 'marvis_chat')!
    expect(e['qimei36State']).toEqual({ present: true, length: 36 })
    expect(readRaw()).not.toContain(qimeiVal)
  })

  it('logs HTTP 4100406, SSE 4100404, 429 and transport errors with businessCode/status and redacted snippet', async () => {
    world()
    setVerboseLogging(true)
    const http4100406 = JSON.stringify({ code: 4100406, msg: 'gateway rejected ply filter token=errSecretTok4100406', requestId: 'reqUpstreamSecret7788' })
    const sseErr4100404 = 'data: {"error":{"code":4100404,"message":"risk control rejected","token":"sseErrSecretTok"}}' + '\n\n'
    const http429 = JSON.stringify({ code: 42901, msg: 'too many requests uskey=uskeySecret123456' })
    const queue: Array<Response | Error> = [
      new Response(http4100406, { status: 403, headers: { 'content-type': 'application/json' } }),
      new Response(sseErr4100404, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      new Response(http429, { status: 429, headers: { 'content-type': 'application/json' } }),
      new Error('socket hang up authorization=Bearer netSecretBearer999'),
    ]
    setupMarvisMock(() => {
      const next = queue.shift()!
      if (next instanceof Error) throw next
      return next
    })

    const call = () => marvisChat({
      account: marvisAccount,
      model: 'main-auto',
      messages: [{ role: 'user', content: 'question without triggers' }],
      signal: new AbortController().signal,
    })
    await expect(call()).rejects.toMatchObject({ status: 400, code: '4100406' })
    await expect(call()).rejects.toMatchObject({ code: '4100404' })
    await expect(call()).rejects.toMatchObject({ status: 429 })
    await expect(call()).rejects.toThrow('socket hang up')

    const entries = readEntries().filter(e => e['event'] === 'marvis_chat')
    expect(entries).toHaveLength(4)
    const [e1, e2, e3, e4] = entries as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>]
    expect(e1).toMatchObject({ ok: false, status: 403, businessCode: 4100406, channel: 'marvis', path: '/v1/chat/completions' })
    expect((e1['error'] as Record<string, unknown>)['snippet']).toEqual(expect.any(String))
    expect(e2).toMatchObject({ ok: false, status: 200, businessCode: 4100404 })
    expect(e2['status']).not.toBe(403)
    expect(e3).toMatchObject({ ok: false, status: 429, businessCode: 42901 })
    expect(e4).toMatchObject({ ok: false, status: 0 })
    expect(e4['path']).toBe('/v1/chat/completions')
    expect(e4['host']).toBe('yybadaccess.3g.qq.com')
    for (const e of [e1, e2, e3, e4]) {
      expect(((e['error'] as Record<string, unknown>)['snippet'] as string).length).toBeLessThanOrEqual(512)
    }
    expectEveryLineValidJsonWithinLimit()
    const raw = readRaw()
    for (const forbidden of [
      'errSecretTok4100406', 'reqUpstreamSecret7788', 'sseErrSecretTok', 'uskeySecret123456', 'netSecretBearer999',
      marvisAccount.openid, marvisAccount.accessToken,
    ]) {
      expect(raw).not.toContain(forbidden)
    }
  })
})
