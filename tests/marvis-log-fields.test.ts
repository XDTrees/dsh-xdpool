import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { marvisChat } from '../src/marvis-upstream.ts'
import { resetMarvisQimeiForTesting, setMarvisBeaconLoaderForTesting } from '../src/marvis-protocol.ts'
import { resetVerboseLogForTests, setVerboseLogging, verboseLogPath } from '../src/verbose-log.ts'

const P = ['da', 'ta', ': '].join('')
const NL = String.fromCharCode(10) + String.fromCharCode(10)

afterEach(() => {
  setMarvisBeaconLoaderForTesting(null)
  resetMarvisQimeiForTesting()
  resetVerboseLogForTests()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('marvis_chat observability fields', () => {
  it('logs servedModel, finishReason and reply lengths without any reply text', async () => {
    const home = mkdtempSync(join(tmpdir(), 'xdpool-logfields-'))
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('MARVIS_QIMEI_DISABLE', '1')
    vi.stubEnv('MARVIS_NATIVE_DIR', home)
    resetVerboseLogForTests()
    setVerboseLogging(true)
    setMarvisBeaconLoaderForTesting(() => ({
      init: () => 0,
      setCommonParams: () => {},
      setLoginIdentity: () => {},
      getUskey: () => 'TEST-TICKET',
      getQimei: () => '',
    }))
    resetMarvisQimeiForTesting()

    const served = 'HY-V4.1-Flash-0513'
    const frames = [
      P + JSON.stringify({ model: served, choices: [{ delta: { reasoning_content: 'THINK_MARK' } }] }),
      P + JSON.stringify({ model: served, choices: [{ delta: { content: 'REPLY_MARK' } }] }),
      P + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] }),
      P + '[DONE]',
    ]
    const body = frames.join(NL) + NL
    vi.stubGlobal('fetch', async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))

    const account = {
      openid: 'openid-raw-should-never-appear',
      accessToken: 'access-should-never-appear',
      refreshToken: 'refresh-should-never-appear',
      loginType: '1',
      guid: 'd'.repeat(32),
      expiresAt: Date.now() + 3600000,
    }
    const result = await marvisChat({ account, model: 'main-auto', messages: [{ role: 'user', content: 'hi' }], signal: new AbortController().signal })
    expect(result.servedModel).toBe(served)
    expect(result.finishReason).toBe('length')

    const logPath = verboseLogPath()
    expect(existsSync(logPath)).toBe(true)
    const raw = readFileSync(logPath, 'utf8')
    const line = raw.split(String.fromCharCode(10)).filter(l => l.includes('marvis_chat')).pop()!
    const entry = JSON.parse(line.slice(line.indexOf('{'))) as Record<string, unknown>
    expect(entry['model']).toBe('main-auto')
    expect(entry['servedModel']).toBe(served)
    expect(entry['finishReason']).toBe('length')
    expect(entry['replyTextChars']).toBe('REPLY_MARK'.length)
    expect(entry['replyReasoningChars']).toBe('THINK_MARK'.length)
    expect(raw).not.toContain('REPLY_MARK')
    expect(raw).not.toContain('THINK_MARK')
    expect(raw).not.toContain('openid-raw-should-never-appear')
  })
})