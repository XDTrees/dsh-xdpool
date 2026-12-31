import { mkdtempSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkBuddyCredential } from '../src/accounts.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import {
  appendVerboseLineForTest,
  isVerboseLoggingEnabled,
  resetVerboseLogForTests,
  setVerboseLogging,
  summarizeErrorBody,
  summarizeSafeHeaders,
  verboseEvent,
  verboseConfigPath,
  verboseLogPath,
  VERBOSE_MAX_BYTES,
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
  resetVerboseLogForTests()
  resetWorkBuddyRiskCircuitsForTests()
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fakeCredential(uid: string): WorkBuddyCredential {
  return {
    accessToken: 'fake-access-token-9f8e7d6c5b4a3210SECRET',
    refreshToken: 'fake-refresh-token-ABCDEFGH12345678SECRET',
    expiresAtMs: Date.now() + 3600_000,
    uid,
    domain: 'copilot.tencent.com',
    sourcePath: 'test-fixture',
  }
}

function readEntries(): Array<Record<string, unknown>> {
  const file = verboseLogPath()
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line.slice(line.indexOf(' ') + 1)) as Record<string, unknown>)
}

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
    const longFakeToken = 'tok_' + 'aB3dEf9'.repeat(12) // >28 chars, must be scrubbed if in error text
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

    const raw = readFileSync(verboseLogPath(), 'utf8')
    const entries = readEntries().filter(e => e['event'] === 'upstream_chat')
    expect(entries).toHaveLength(3)
    const e1 = entries[0]!
    const e2 = entries[1]!
    const e3 = entries[2]!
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

    // Hard redaction invariants on the RAW file content:
    for (const forbidden of [longFakeToken, secretPrompt, secretUid, fakeEmail, fakePhone, 'Bearer', 'fake-access-token', 'fake-refresh-token']) {
      expect(raw).not.toContain(forbidden)
    }
    // Every line respects the single-line character bound.
    for (const line of raw.split('\n').filter(Boolean)) {
      expect(line.length).toBeLessThanOrEqual(2048)
    }
    // Error snippets themselves stay short.
    for (const err of [err1, err2, err3]) {
      expect(String(err['snippet']).length).toBeLessThanOrEqual(160)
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
      expect(readFileSync(verboseLogPath(), 'utf8')).not.toContain('raw-uid-conv-skip-12345')
    })
  })

  it('rotates bounded log files and caps total size', () => {
    const dir = mkdtempSync(join(tmpdir(), 'xdpool-verbose-rot-'))
    dirs.push(dir)
    const file = join(dir, 'verbose.log')
    for (let i = 0; i < 40; i += 1) {
      appendVerboseLineForTest(file, JSON.stringify({ i, pad: 'x'.repeat(100) }), 600)
    }
    expect(existsSync(`${file}.1`)).toBe(true)
    const activeSize = statSync(file).size
    const rotatedSize = statSync(`${file}.1`).size
    expect(activeSize).toBeLessThanOrEqual(600 + 300)
    expect(rotatedSize).toBeLessThanOrEqual(600 + 300)
    expect(activeSize + rotatedSize).toBeLessThanOrEqual(1800)
  })

  it('exposes conservative static limits', () => {
    expect(VERBOSE_MAX_BYTES).toBe(2 * 1024 * 1024)
    expect(summarizeErrorBody(502, '<html>Bad Gateway</html>').kind).toBe('http_5xx')
  })
})
