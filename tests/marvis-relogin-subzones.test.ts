import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  breakMarvisNonUserMessages,
  marvisChat,
} from '../src/marvis-upstream.ts'
import { resetMarvisQimeiForTesting, setMarvisBeaconLoaderForTesting, type MarvisAccount } from '../src/marvis-protocol.ts'
import { resetVerboseLogForTests, verboseLogPath } from '../src/verbose-log.ts'
import { createCoalescedAdapterRefresher } from '../src/adapter-registration.ts'
import { MarvisHostAdapter, MARVIS_PROVIDER_ID } from '../src/marvis-host-adapter.ts'
import { readMarvisAccounts, saveMarvisAccount } from '../src/marvis-store.ts'
import { registerMarvisRoutes } from '../src/marvis-routes.ts'
import { POOL_MARVIS_SESSION_PATH } from '../src/status-paths.ts'
import { MARVIS_MODELS } from '../src/marvis-models.ts'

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
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const account: MarvisAccount = {
  openid: 'a'.repeat(32),
  accessToken: 'marvis-test-access-secret',
  refreshToken: 'marvis-test-refresh-secret',
  loginType: '1',
  guid: 'g'.repeat(32),
  expiresAt: Date.now() + 3_600_000,
}

function setupMarvisOffline(verbose: boolean): { bodies: string[]; home: string } {
  const home = tempDir('xdpool-marvis-subzone-home-')
  vi.stubEnv('DSH_HOME', home)
  resetVerboseLogForTests()
  if (verbose) vi.stubEnv('DSH_XDPOOL_VERBOSE', '1')
  setMarvisBeaconLoaderForTesting(() => ({
    init: () => 0,
    setCommonParams: () => {},
    setLoginIdentity: () => {},
    getUskey: () => 'TEST-TICKET',
    getQimei: () => '',
  }))
  resetMarvisQimeiForTesting()
  vi.stubEnv('MARVIS_NATIVE_DIR', tempDir('xdpool-marvis-subzone-native-'))
  vi.stubEnv('MARVIS_QIMEI_DISABLE', '1')
  const bodies: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(String(init?.body ?? ''))
    return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  }))
  return { bodies, home }
}

function readMarvisChatLog(): { raw: string; entry: Record<string, unknown> } {
  const raw = existsSync(verboseLogPath()) ? readFileSync(verboseLogPath(), 'utf8') : ''
  const line = raw.split('\n').find(l => l.includes('"event":"marvis_chat"')) ?? ''
  expect(line).not.toBe('')
  return { raw, entry: JSON.parse(line.slice(line.indexOf(' ') + 1)) as Record<string, unknown> }
}

describe('assistant reasoning_content / tool_calls arguments string-leaf sanitization', () => {
  it('breaks reasoning_content (string and blocks) and arguments JSON string leaves while keeping protocol fields byte-identical', () => {
    const id = 'call_ply_lsf_001'
    const name = 'lsftool' // contains `lsf`, NO underscore: would be broken if name were scanned by mistake
    const argPayload = {
      query: 'ply and reply here',
      apply_patch_key: 'keep-me',
      'ply': 'lsf value', // key `ply` must never change; value `lsf` must break
      count: 4100406,
      flag: true,
      nothing: null,
      list: ['apply_patch', 'plain'],
    }
    const rawArgs = JSON.stringify(argPayload)
    const messages = [
      {
        role: 'assistant',
        content: 'content lsf with `ply` inline and apply_patch',
        reasoning_content: 'thinking ply and apply_patch inside\n```\nply fence\n```',
        tool_calls: [
          { id, type: 'function', function: { name, arguments: rawArgs } },
          { id: 'call_nonjson_1', type: 'function', function: { name: 'plainName', arguments: 'ply non-json raw arguments' } },
          { id: 'call_clean_1', type: 'function', function: { name: 'cleanName', arguments: '{ "a": 1, "b": [true, null] }' } },
        ],
      },
      {
        role: 'assistant',
        content: null,
        reasoning_content: [{ type: 'text', text: 'block reasoning reply' }, { type: 'image_url', url: 'x' }],
      },
    ]
    const out = breakMarvisNonUserMessages(messages, { fencedCode: 0, inlineCode: 0, underscoreIdent: 0 })
    const m0 = out.messages[0]!
    expect(m0['content']).toBe('content l\u2060sf with `ply` inline and apply_patch')
    expect(m0['reasoning_content']).toBe('thinking p\u2060ly and apply_patch inside\n```\nply fence\n```')

    const calls = m0['tool_calls'] as Array<{ id: string; type: string; function: { name: string; arguments: string } }>
    // function.name / id / type byte-identical even though they contain lsf/ply without underscores
    expect(calls[0]!.id).toBe(id)
    expect(calls[0]!.function.name).toBe(name)
    expect(calls[1]!.function.arguments).toBe('ply non-json raw arguments') // non-JSON arguments untouched
    expect(calls[2]!.function.arguments).toBe('{ "a": 1, "b": [true, null] }') // zero-hit JSON kept verbatim

    const parsedArgs = JSON.parse(calls[0]!.function.arguments) as Record<string, unknown>
    expect(Object.keys(parsedArgs)).toEqual(['query', 'apply_patch_key', 'ply', 'count', 'flag', 'nothing', 'list'])
    expect(parsedArgs['query']).toBe('p\u2060ly and rep\u2060ly here')
    expect(parsedArgs['apply_patch_key']).toBe('keep-me')
    expect(parsedArgs['ply']).toBe('l\u2060sf value') // value broken, key untouched
    expect(parsedArgs['count']).toBe(4100406)
    expect(parsedArgs['flag']).toBe(true)
    expect(parsedArgs['nothing']).toBeNull()
    expect(parsedArgs['list']).toEqual(['apply_patch', 'plain'])

    expect(out.messages[1]!['reasoning_content']).toEqual([
      { type: 'text', text: 'block reasoning rep\u2060ly' },
      { type: 'image_url', url: 'x' },
    ])
    expect(out.assistantBreaks).toBe(6) // m0: content lsf(1) + reasoning ply(1) + args query 2 + value lsf 1(3) = 5; m1: block reply(1)

    // Idempotent: a second pass inserts zero new U+2060 characters.
    const again = breakMarvisNonUserMessages(out.messages)
    expect(again.assistantBreaks).toBe(0)
    expect(again.messages).toEqual(out.messages)
  })
})

describe('marvis_chat pure-integer subzone and per-zone skip diagnostics', () => {
  it('reports exact integer subzones and zone skips with zero prompt/arguments/name text leakage', async () => {
    const { bodies } = setupMarvisOffline(true)
    const callId = 'call_ply_diag_99'
    await marvisChat({
      account,
      model: 'deepseek-v4.1-flash',
      system: 'plain system prompt',
      messages: [
        { role: 'user', content: 'plain question' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'answer reply SECRET_CONTENT_MARKER_101' },
            { type: 'reasoning', text: 'think lsf apply_patch SECRET_REASON_MARKER_202' },
          ],
          tool_calls: [{
            id: callId,
            type: 'function',
            function: { name: 'lsftool', arguments: JSON.stringify({ q: 'arg lsf SECRET_ARG_MARKER_303', note: 'apply_patch' }) },
          }],
        },
        { role: 'tool', tool_call_id: callId, content: 'ok result' },
      ] as never,
      tools: [{
        type: 'function',
        function: {
          name: 'lsftool',
          description: 'tool reply desc',
          parameters: {
            type: 'object',
            properties: {
              replyProp: { type: 'string', enum: ['ply', 'clean'], description: 'field ply desc' },
            },
            required: ['replyProp'],
          },
        },
      }] as never,
      signal: new AbortController().signal,
    })

    expect(bodies).toHaveLength(1)
    const wire = JSON.parse(bodies[0]!) as {
      messages: Array<Record<string, unknown>>
      tools: Array<{ function: { name: string; description: string; parameters: Record<string, unknown> } }>
    }
    const wireAssistant = wire.messages.find(m => m['role'] === 'assistant')!
    expect(wireAssistant['content']).toBe('answer rep\u2060ly SECRET_CONTENT_MARKER_101')
    expect(wireAssistant['reasoning_content']).toBe('think l\u2060sf apply_patch SECRET_REASON_MARKER_202')
    const wireCall = (wireAssistant['tool_calls'] as Array<{ id: string; function: { name: string; arguments: string } }>)[0]!
    expect(wireCall.id).toBe(callId)
    expect(wireCall.function.name).toBe('ls_ftool') // 可逆别名替换，不插 U+2060
    expect(JSON.parse(wireCall.function.arguments)).toEqual({ q: 'arg l\u2060sf SECRET_ARG_MARKER_303', note: 'apply_patch' })

    expect(wire.tools[0]!.function.name).toBe('ls_ftool')
    const params = wire.tools[0]!.function.parameters
    expect(Object.keys(params['properties'] as Record<string, unknown>)).toEqual(['replyProp'])
    expect((params['properties'] as Record<string, Record<string, unknown>>)['replyProp']!['enum']).toEqual(['ply', 'clean'])
    expect(params['required']).toEqual(['replyProp'])

    const { raw, entry } = readMarvisChatLog()
    const sub = entry['plyLsfRawSubzones'] as Record<string, unknown>
    expect(Object.keys(sub).sort()).toEqual([
      'assistantContent',
      'assistantReasoning',
      'assistantToolCallArgs',
      'assistantToolCallName',
      'toolsDesc',
      'toolsName',
      'toolsOther',
    ])
    for (const v of Object.values(sub)) expect(typeof v === 'number' && Number.isInteger(v) && v >= 0).toBe(true)
    expect(sub['assistantContent']).toBe(1) // content `reply` 中的 ply
    expect(sub['assistantReasoning']).toBe(2) // lsf(1) + apply_patch 中的 ply(1)
    expect(sub['assistantToolCallArgs']).toBe(2) // value `lsf`(1) + value `apply_patch` 的 ply(1)
    expect(sub['assistantToolCallName']).toBe(1) // lsftool
    expect(sub['toolsName']).toBe(1) // lsftool
    expect(sub['toolsDesc']).toBe(2) // top desc `reply`(1) + nested desc `ply`(1)
    expect(sub['toolsOther']).toBeGreaterThanOrEqual(2) // `replyProp` 键/required 与 enum `'ply'`

    const rawByZone = entry['plyLsfRawByZone'] as Record<string, number>
    expect(rawByZone['assistant']).toBe(1 + 2 + 2) // content + reasoning + args (excludes function.name)
    expect(rawByZone['tools']).toBe(sub['toolsName']! + sub['toolsDesc']! + sub['toolsOther']!)
    expect(entry['plyLsfHitsByZone']).toEqual({ system: 0, user: 0, assistant: 3, tool: 0, tools: 2 })
    expect(entry['plyLsfHitCount']).toBe(5)

    const skippedZone = entry['plyLsfSkippedByZone'] as Record<string, unknown>
    expect(Object.keys(skippedZone).sort()).toEqual(['assistant', 'system', 'tool', 'tools', 'user'])
    for (const v of Object.values(skippedZone)) expect(typeof v === 'number' && Number.isInteger(v) && v >= 0).toBe(true)
    const skippedReason = entry['plyLsfSkippedByReason'] as Record<string, number>
    const sumSkippedZone = Object.values(skippedZone as Record<string, number>).reduce((a, b) => a + b, 0)
    const sumSkippedReason = Object.values(skippedReason).reduce((a, b) => a + b, 0)
    expect(sumSkippedZone).toBe(sumSkippedReason)
    expect(skippedZone['assistant']).toBeGreaterThanOrEqual(2) // apply_patch in reasoning + note in args

    // Zero prompt / reasoning / argument / key / tool-name leakage in the verbose log.
    for (const marker of [
      'SECRET_CONTENT_MARKER_101',
      'SECRET_REASON_MARKER_202',
      'SECRET_ARG_MARKER_303',
      'apply_patch',
      'lsftool',
      'replyProp',
    ]) {
      expect(raw).not.toContain(marker)
    }
  })
})

describe('Marvis relogin model refresh', () => {
  it('coalesces same-tick refreshes, isolates throwing handles, and respects cancellation', async () => {
    const calls: string[][] = []
    const refresh = createCoalescedAdapterRefresher([
      {
        handle: () => ({
          replace: (ids: string[]) => {
            calls.push(ids)
          },
        }),
        providers: [MARVIS_PROVIDER_ID],
      },
      {
        handle: () => ({
          replace: () => { throw new Error('disposed handle') },
        }),
        providers: ['broken'],
      },
      {
        handle: () => ({
          replace: (ids: string[]) => {
            calls.push(ids)
          },
        }),
        providers: ['after-broken'],
      },
    ])
    refresh()
    refresh()
    refresh()
    expect(calls).toEqual([]) // deferred to microtask; login HTTP path never blocks on it
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(calls).toEqual([[MARVIS_PROVIDER_ID], ['after-broken']])

    // Second independent tick (e.g. delete then relogin) triggers a fresh run.
    refresh()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(calls).toHaveLength(4)

    let cancelled = false
    const cancelledRefresh = createCoalescedAdapterRefresher([
      { handle: () => ({ replace: (ids: string[]) => calls.push(ids) }), providers: ['never'] },
    ], { isCancelled: () => cancelled })
    cancelled = true
    cancelledRefresh()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(calls).toHaveLength(4)
  })

  it('wires delete and re-login through Marvis routes to rebuild cached models without DSH restart or network', async () => {
    const home = tempDir('xdpool-marvis-relogin-home-')
    vi.stubEnv('DSH_HOME', home)
    const fetchSpy = vi.fn(async () => { throw new Error('network must not be called') })
    vi.stubGlobal('fetch', fetchSpy)

    const adapter = new MarvisHostAdapter({
      account: async () => (await readMarvisAccounts())[0],
      accounts: () => readMarvisAccounts(),
      disabled: () => [],
    })

    // Simulate the HOST's per-provider cached model list, rebuilt only when handle.replace fires.
    let hostCachedModelIds: string[] = []
    let replaceCalls = 0
    const rebuildHostCache = async (): Promise<void> => {
      hostCachedModelIds = (await adapter.listModels('marvis')).map(m => m.id)
    }
    await rebuildHostCache()
    expect(hostCachedModelIds).toEqual([]) // not signed in yet

    const laneInvalidates: number[] = []
    let adapterRefresher: (() => void) | undefined
    const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
    const ctx = {
      effect(fn: () => unknown) {
        const r = fn()
        return typeof r === 'function' ? r : () => {}
      },
      webServer: {
        register(entry: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) {
          routes.set(entry.path, entry.handler)
          return () => routes.delete(entry.path)
        },
      },
    }
    const deps = {
      accounts: async () => (await readMarvisAccounts()).map(a => ({ openid: a.openid, loginType: a.loginType })),
      adopted: () => { laneInvalidates.push(1); adapterRefresher?.() },
      options: async () => ({ mode: 'off' as const, text: '' }),
      saveOptions: async () => {},
    }
    registerMarvisRoutes(ctx as never, deps)
    adapterRefresher = createCoalescedAdapterRefresher([
      {
        handle: () => ({
          replace: (ids: string[]) => {
            if (ids.includes(MARVIS_PROVIDER_ID)) {
              replaceCalls += 1
              void rebuildHostCache()
            }
          },
        }),
        providers: [MARVIS_PROVIDER_ID],
      },
    ])
    const flush = async (): Promise<void> => {
      await new Promise(resolve => setTimeout(resolve, 10))
      await rebuildHostCache() // settle async listModels reads deterministically
    }

    // 1. Sign in, simulate initial host discovery while account exists.
    await saveMarvisAccount(account)
    deps.adopted()
    await flush()
    expect(hostCachedModelIds.length).toBe(MARVIS_MODELS.length)

    // 2. Delete via REAL route handler -> host cache rebuilds to [].
    const sessionHandler = routes.get(POOL_MARVIS_SESSION_PATH)!
    expect(sessionHandler).toBeTruthy()
    const res = {
      status: 0,
      body: '',
      writeHead(code: number) { this.status = code },
      end(payload?: string) { this.body = payload ?? '' },
    }
    await sessionHandler({
      method: 'DELETE',
      headers: {},
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ openid: account.openid })) },
    }, res)
    expect(res.status).toBe(200)
    await flush()
    expect(await readMarvisAccounts()).toEqual([])
    expect(hostCachedModelIds).toEqual([])

    // 3. Re-login (store write + the route's adopted hook) -> refresh triggers again, models return.
    await saveMarvisAccount(account)
    deps.adopted()
    deps.adopted() // duplicate burst coalesced into one extra rebuild
    await flush()
    expect(replaceCalls).toBe(3) // initial sign-in(1) + delete(1) + coalesced re-login burst(1)
    expect(hostCachedModelIds).toEqual(MARVIS_MODELS.map(m => m.id))
    expect(laneInvalidates.length).toBeGreaterThanOrEqual(3)
    expect(fetchSpy).not.toHaveBeenCalled()

    // Source-level guard on index.ts wiring (slot assignment + Marvis handle in refresher + adopted hook).
    const src = readFileSync(join(process.cwd(), 'src/index.ts'), 'utf8')
    expect(src).toContain('ownAdapterRefresherSlot.current = refreshOwnAdapters')
    expect(src).toContain("{ handle: () => releaseAdapterMarvis, providers: [MARVIS_PROVIDER_ID] }")
    expect(src).toContain('adopted: () => { channelLane.invalidate(); ownAdapterRefresherSlot.current?.() }')
    expect(src).toContain('ownAdapterRefresherSlot.current = undefined')
  })
})
