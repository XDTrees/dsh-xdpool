import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  breakMarvisNonUserMessages,
  breakMarvisNonUserToolDescriptions,
  marvisChat,
  normalizeMarvisTools,
  type MarvisFilterSkipStats,
} from '../src/marvis-upstream.ts'
import { resetMarvisQimeiForTesting, setMarvisBeaconLoaderForTesting, type MarvisAccount } from '../src/marvis-protocol.ts'
import { isVerboseLoggingEnabled, resetVerboseLogForTests, verboseLogPath } from '../src/verbose-log.ts'

const dirs: string[] = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  setMarvisBeaconLoaderForTesting(null)
  resetMarvisQimeiForTesting()
  resetVerboseLogForTests()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('non-user ply/lsf filter unit boundaries', () => {
  it('breaks assistant/tool content, reasoning_content and arguments JSON leaves while keeping names/IDs/keys byte-identical', () => {
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
    const toolCalls = [{ id: 'call_ply_1', type: 'function', function: { name: 'apply_patch', arguments: '{"path":"reply.txt","patch":"lsf"}' } }]
    const reasoning = 'reasoning ply lsf left alone'
    const messages = [
      { role: 'assistant', content: 'assistant reply with lsf and apply_patch and `ply`', tool_calls: toolCalls, reasoning_content: reasoning },
      { role: 'assistant', content: [{ type: 'text', text: 'pixels from block' }, { type: 'text', text: 'plain lsf block' }, image] },
      { role: 'tool', tool_call_id: 'call_ply_1', content: 'tool output reply lsf apply_patch' },
      { role: 'user', content: 'user untouched by non-user pass' },
    ]
    const out = breakMarvisNonUserMessages(messages)
    expect(out.assistantBreaks).toBe(7) // m0: content reply+lsf(2) + reasoning ply+lsf(2) + args reply.txt+lsf(2) = 6; m1: block lsf(1)
    expect(out.toolBreaks).toBe(2) // lsf + reply
    expect(out.messages[0]).toEqual({
      ...messages[0],
      content: 'assistant rep\u2060ly with l\u2060sf and apply_patch and `ply`',
      reasoning_content: 'reasoning p\u2060ly l\u2060sf left alone',
      tool_calls: [{ id: 'call_ply_1', type: 'function', function: { name: 'apply_patch', arguments: '{"path":"rep\u2060ly.txt","patch":"l\u2060sf"}' } }],
    })
    const m0Call = (out.messages[0]!['tool_calls'] as typeof toolCalls)[0]!
    expect(m0Call.id).toBe('call_ply_1') // ID byte-identical even though it contains ply
    expect(m0Call.function.name).toBe('apply_patch')
    expect(out.messages[1]!['content']).toEqual([
      { type: 'text', text: 'pixels from block' },
      { type: 'text', text: 'plain l\u2060sf block' },
      image,
    ])
    expect(out.messages[2]).toEqual({ role: 'tool', tool_call_id: 'call_ply_1', content: 'tool output rep\u2060ly l\u2060sf apply_patch' })
    expect(out.messages[3]).toBe(messages[3])

    // Idempotent: second run inserts zero more U+2060 and returns same content.
    const twice = breakMarvisNonUserMessages(out.messages)
    expect(twice).toMatchObject({ assistantBreaks: 0, toolBreaks: 0 })
    expect(twice.messages).toEqual(out.messages)
  })

  it('tool JSON content rewrites only string leaf values, never object keys or structural scalars', () => {
    const payload = {
      reply: 'value reply here',
      nested: ['lsf inside array', { ply: 'apply_patch in value' }],
      count: 12345,
      flag: true,
      nothing: null,
    }
    const raw = JSON.stringify(payload)
    const out = breakMarvisNonUserMessages([{ role: 'tool', tool_call_id: 't1', content: raw }])
    expect(out.toolBreaks).toBe(2) // value reply + array lsf (key `reply` and key `ply` are NOT values!)
    const parsed = JSON.parse(out.messages[0]!['content'] as string) as Record<string, unknown>
    expect(Object.keys(parsed)).toEqual(['reply', 'nested', 'count', 'flag', 'nothing'])
    expect(Object.prototype.hasOwnProperty.call(parsed, 'rep\u2060ly')).toBe(false)
    expect(parsed['reply']).toBe('value rep\u2060ly here')
    expect(parsed['nested']).toEqual(['l\u2060sf inside array', { ply: 'apply_patch in value' }])
    expect(parsed['count']).toBe(12345)
    expect(parsed['flag']).toBe(true)
    expect(parsed['nothing']).toBeNull()

    // Zero-hit JSON string is returned byte-for-byte (no whitespace/formatting churn).
    const cleanJson = '{ "a": 1, "b": [true, null] }'
    const unchanged = breakMarvisNonUserMessages([{ role: 'tool', content: cleanJson }])
    expect(unchanged.messages[0]!['content']).toBe(cleanJson)
    expect(unchanged.toolBreaks).toBe(0)
  })

  it('rewrites only function.description and nested schema descriptions, keeping all structural fields byte-identical', () => {
    const skipStats: MarvisFilterSkipStats = { fencedCode: 0, inlineCode: 0, underscoreIdent: 0 }
    const normalized = normalizeMarvisTools([{
      type: 'function',
      function: {
        name: 'apply_patch',
        description: 'Use reply to patch; apply_patch exempt; `lsf` code exempt\n```\nply fence\n```',
        parameters: {
          type: 'object',
          description: 'Root reply schema',
          properties: {
            reply: { type: 'string', description: 'Path for lsf target', enum: ['ply', 'lsf'] },
            plain: { type: 'string', const: 'reply' },
          },
          required: ['reply'],
          items: { type: 'string', description: 'Array item ply' },
          anyOf: [{ type: 'object', description: 'Alt lsf variant' }],
        },
      },
    }])!

    const out = breakMarvisNonUserToolDescriptions(normalized, skipStats)
    const fn = out.tools![0]!['function'] as Record<string, unknown>
    expect(fn['name']).toBe('apply_patch')
    expect(fn['description']).toBe('Use rep\u2060ly to patch; apply_patch exempt; `lsf` code exempt\n```\nply fence\n```')
    const params = fn['parameters'] as Record<string, unknown>
    const props = params['properties'] as Record<string, Record<string, unknown>>
    expect(Object.keys(props)).toEqual(['reply', 'plain'])
    expect(props['reply']!['enum']).toEqual(['ply', 'lsf'])
    expect(props['reply']!['type']).toBe('string')
    expect(props['reply']!['description']).toBe('Path for l\u2060sf target')
    expect(props['plain']!['const']).toBe('reply')
    expect(props['plain']!['description']).toBeUndefined()
    expect(params['required']).toEqual(['reply'])
    expect(params['description']).toBe('Root rep\u2060ly schema')
    expect((params['items'] as Record<string, unknown>)['description']).toBe('Array item p\u2060ly')
    expect((params['anyOf'] as Array<Record<string, unknown>>)[0]!['description']).toBe('Alt l\u2060sf variant')

    // skipStats 如实累加 description 内被豁免的代码块与下划线标识符次数。
    expect(skipStats.underscoreIdent).toBe(1) // apply_patch in function.description
    expect(skipStats.inlineCode).toBe(1) // `lsf`
    expect(skipStats.fencedCode).toBe(1) // ply inside fence
    expect(out.breaks).toBe(5) // desc reply(1) + root reply(1) + prop desc lsf(1) + items ply(1) + anyOf lsf(1)
  })
})

describe('marvisChat non-user integration and model id logging', () => {
  const account: MarvisAccount = {
    openid: 'o'.repeat(32),
    accessToken: 'marvis-access-token-secret',
    refreshToken: 'marvis-refresh-secret',
    loginType: '1',
    guid: 'g'.repeat(32),
    expiresAt: Date.now() + 3_600_000,
  }

  function setupMock() {
    const home = tempDir('xdpool-nonuser-dsh-')
    vi.stubEnv('DSH_HOME', home)
    resetVerboseLogForTests()
    setMarvisBeaconLoaderForTesting(() => ({
      init: () => 0,
      setCommonParams: () => {},
      setLoginIdentity: () => {},
      getUskey: () => 'TEST-TICKET',
      getQimei: () => '',
    }))
    resetMarvisQimeiForTesting()
    vi.stubEnv('MARVIS_NATIVE_DIR', tempDir('xdpool-nonuser-native-'))
    vi.stubEnv('MARVIS_QIMEI_DISABLE', '1')
    const bodies: string[] = []
    vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ''))
      return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    })
    return { home, bodies }
  }

  it('sends broken non-user text with aliased tool names and intact tool_call IDs/schema structure and logs long model id', async () => {
    const { bodies } = setupMock()
    vi.stubEnv('DSH_XDPOOL_VERBOSE', '1')
    resetVerboseLogForTests()
    const longModel = 'deepseek-v4-1-flash-261017-antidowngrade'
    const toolCalls = [{ id: 'call_1', type: 'function', function: { name: 'apply_patch', arguments: '{"path":"reply.txt","patch":"lsf"}' } }]

    const result = await marvisChat({
      account,
      model: longModel,
      messages: [
        { role: 'user', content: 'plain user question' },
        { role: 'assistant', content: 'assistant reply lsf', tool_calls: toolCalls },
        { role: 'tool', tool_call_id: 'call_1', content: JSON.stringify({ reply: 'tool ply result' }) },
      ] as never,
      tools: [{
        type: 'function',
        function: {
          name: 'apply_patch',
          description: 'Patch reply helper',
          parameters: {
            type: 'object',
            properties: { reply: { type: 'string', description: 'lsf description', enum: ['ply'] } },
            required: ['reply'],
          },
        },
      }] as never,
      signal: new AbortController().signal,
    })
    expect(result.text).toBe('ok')
    expect(bodies).toHaveLength(1)

    const sent = JSON.parse(bodies[0]!) as {
      messages: Array<Record<string, unknown>>
      tools: Array<{ function: { name: string; description: string; parameters: Record<string, unknown> } }>
    }
    const assistant = sent.messages.find(m => m['role'] === 'assistant')!
    expect(assistant['content']).toBe('assistant rep\u2060ly l\u2060sf')
    const sentCalls = assistant['tool_calls'] as typeof toolCalls
    expect(sentCalls).toHaveLength(1)
    expect(sentCalls[0]!.id).toBe('call_1')
    expect(sentCalls[0]!.type).toBe('function')
    expect(sentCalls[0]!.function.name).toBe('appl_y_patch')
    expect(sentCalls[0]!.function.arguments).toBe('{"path":"rep\u2060ly.txt","patch":"l\u2060sf"}')
    const toolMsg = sent.messages.find(m => m['role'] === 'tool')!
    expect(toolMsg['tool_call_id']).toBe('call_1')
    const toolContent = JSON.parse(toolMsg['content'] as string) as Record<string, unknown>
    expect(Object.keys(toolContent)).toEqual(['reply'])
    expect(toolContent['reply']).toBe('tool p\u2060ly result')

    const fn = sent.tools[0]!.function
    expect(fn.name).toBe('appl_y_patch')
    expect(fn.description).toBe('Patch rep\u2060ly helper')
    const props = fn.parameters['properties'] as Record<string, Record<string, unknown>>
    expect(Object.keys(props)).toEqual(['reply'])
    expect(props['reply']!['enum']).toEqual(['ply'])
    expect(props['reply']!['description']).toBe('l\u2060sf description')

    const rawLog = existsSync(verboseLogPath()) ? readFileSync(verboseLogPath(), 'utf8') : ''
    const line = rawLog.split('\n').find(l => l.includes('"event":"marvis_chat"'))!
    expect(line).toBeTruthy()
    const entry = JSON.parse(line.slice(line.indexOf(' ') + 1)) as Record<string, unknown>
    expect(entry['model']).toBe(longModel)
    expect(entry['plyLsfHitCount']).toBe(7)
    const byZone = entry['plyLsfHitsByZone'] as Record<string, number>
    expect(byZone).toEqual({ system: 0, user: 0, assistant: 4, tool: 1, tools: 2 })
    expect(entry['plyLsfHitCount']).toBe(Object.values(byZone).reduce((a, b) => a + b, 0))
    expect((bodies[0]!.match(/\u2060/gu) ?? []).length).toBe(entry['plyLsfHitCount'])
  })

  it('still breaks non-user zones when verbose is OFF and writes zero log files', async () => {
    const { home, bodies } = setupMock()
    expect(isVerboseLoggingEnabled()).toBe(false) // default OFF, no config file written
    await marvisChat({
      account,
      model: 'deepseek-v4-flash',
      messages: [
        { role: 'user', content: 'plain user question' },
        { role: 'assistant', content: 'assistant lsf' },
      ] as never,
      signal: new AbortController().signal,
    })
    const sent = JSON.parse(bodies[0]!) as { messages: Array<Record<string, unknown>> }
    expect(sent.messages.find(m => m['role'] === 'assistant')!['content']).toBe('assistant l\u2060sf')
    expect(existsSync(verboseLogPath())).toBe(false)
    expect(existsSync(join(home, '.xdpool'))).toBe(false)
  })
})
