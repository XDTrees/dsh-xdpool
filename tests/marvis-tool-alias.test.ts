import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildMarvisToolAliasPlan,
  marvisChat,
  restoreMarvisToolNamesInResponse,
  retargetMarvisToolChoice,
  type MarvisDelta,
} from '../src/marvis-upstream.ts'
import { resetMarvisQimeiForTesting, setMarvisBeaconLoaderForTesting, type MarvisAccount } from '../src/marvis-protocol.ts'
import { resetVerboseLogForTests, verboseLogPath } from '../src/verbose-log.ts'

const dirs: string[] = []
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

afterEach(() => {
  setMarvisBeaconLoaderForTesting(null)
  resetMarvisQimeiForTesting()
  resetVerboseLogForTests()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const account: MarvisAccount = {
  openid: 'b'.repeat(32),
  accessToken: 'marvis-test-at',
  refreshToken: 'marvis-test-rt',
  loginType: '1',
  guid: 'h'.repeat(32),
  expiresAt: Date.now() + 3_600_000,
}

function setupOffline(makeResponse: () => Response): string[] {
  vi.stubEnv('DSH_HOME', tempDir('xdpool-alias-home-'))
  vi.stubEnv('DSH_XDPOOL_VERBOSE', '1')
  resetVerboseLogForTests()
  setMarvisBeaconLoaderForTesting(() => ({
    init: () => 0,
    setCommonParams: () => {},
    setLoginIdentity: () => {},
    getUskey: () => 'TEST-TICKET',
    getQimei: () => '',
  }))
  resetMarvisQimeiForTesting()
  vi.stubEnv('MARVIS_NATIVE_DIR', tempDir('xdpool-alias-native-'))
  vi.stubEnv('MARVIS_QIMEI_DISABLE', '1')
  const bodies: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(String(init?.body ?? ''))
    return makeResponse()
  }))
  return bodies
}

function readChatLog(): { raw: string; entry: Record<string, unknown> } {
  const raw = existsSync(verboseLogPath()) ? readFileSync(verboseLogPath(), 'utf8') : ''
  const line = raw.split('\n').find(l => l.includes('"event":"marvis_chat"')) ?? ''
  expect(line).not.toBe('')
  return { raw, entry: JSON.parse(line.slice(line.indexOf(' ') + 1)) as Record<string, unknown> }
}

describe('Marvis tool name alias planner and tool_choice', () => {
  it('is deterministic, collision-safe, charset-clean and free of ply/lsf in aliases', () => {
    const tools = [
      { name: 'apply_patch' },
      { name: 'ply' },
      { name: 'LSF_tool' },
      { name: 'pl_y' }, // occupies the natural alias of `ply`
      { name: 'pl_y_xd1' },
      { name: 'read_file' },
    ]
    const plan = buildMarvisToolAliasPlan(tools)
    expect(plan.toolsCount).toBe(3)
    expect(plan.aliasByOriginal.get('apply_patch')).toBe('appl_y_patch')
    expect(plan.aliasByOriginal.get('LSF_tool')).toBe('LS_F_tool')
    const plyAlias = plan.aliasByOriginal.get('ply')
    expect(plyAlias).toBeDefined()
    for (const [, alias] of plan.aliasByOriginal) {
      expect(alias).toMatch(/^[A-Za-z0-9_-]+$/u)
      expect(alias).not.toMatch(/ply|lsf/iu)
      expect(tools.some(t => t.name === alias)).toBe(false)
    }
    expect(plan.originalByAlias.get(plyAlias!)).toBe('ply')
    const again = buildMarvisToolAliasPlan(tools)
    expect([...again.aliasByOriginal.entries()]).toEqual([...plan.aliasByOriginal.entries()])
  })

  it('retargets object tool_choice and restores non-stream response tool_calls by exact map', () => {
    const plan = buildMarvisToolAliasPlan(toolsSample())
    expect(retargetMarvisToolChoice({ type: 'function', function: { name: 'apply_patch' } }, plan.aliasByOriginal))
      .toEqual({ type: 'function', function: { name: 'appl_y_patch' } })
    expect(retargetMarvisToolChoice({ type: 'function', name: 'ply' }, plan.aliasByOriginal))
      .toEqual({ type: 'function', name: 'pl_y' })
    expect(retargetMarvisToolChoice('auto', plan.aliasByOriginal)).toBe('auto')

    const src = {
      choices: [{ message: { tool_calls: [{ id: 'c1', function: { name: 'appl_y_patch', arguments: '{}' } }] } }],
    }
    const restored = restoreMarvisToolNamesInResponse(src, plan.originalByAlias) as typeof src
    expect(restored.choices[0]!.message.tool_calls[0]!.function.name).toBe('apply_patch')
    expect(restored.choices[0]!.message.tool_call_id).toBeUndefined()
    expect(src.choices[0]!.message.tool_calls[0]!.function.name).toBe('appl_y_patch') // input not mutated
  })
})

function toolsSample(): Array<{ name: string }> {
  return [{ name: 'apply_patch' }, { name: 'ply' }]
}

describe('marvisChat alias integration: outbound wire + inbound fragmented SSE / JSON restore', () => {
  it('aliases outbound names/text/tool_choice consistently and restores split multi-slot SSE names without partial leaks', async () => {
    const frames = [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'appl_y_' } }] } }] },
      { choices: [{ delta: { tool: 'x', tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'pl_' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":"x' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 1, function: { name: 'y' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 2, id: 'call_c', function: { name: 'pl_yx', arguments: '{}' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'patch' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '.ts"}' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '{}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]
    const sse = frames.map(f => `data: ${JSON.stringify(f)}`).join('\n\n') + '\n\ndata: [DONE]\n\n'
    const bodies = setupOffline(() => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const deltas: MarvisDelta[] = []
    await marvisChat({
      account,
      model: 'main-auto',
      system: 'Call apply_patch when patching.',
      messages: [
        { role: 'user', content: 'Run apply_patch... actually use apply_patch; keep my_fooapply_patch and apply_patch_extra intact.' },
        {
          role: 'assistant',
          content: 'I will run apply_patch.',
          reasoning_content: 'thinking about apply_patch',
          tool_calls: [{ id: 'call_hist_1', type: 'function', function: { name: 'apply_patch', arguments: '{"path":"a.ts"}' } }],
        },
        { role: 'tool', tool_call_id: 'call_hist_1', content: 'done by apply_patch' },
      ],
      tools: [
        { name: 'apply_patch', description: 'Tool apply_patch edits files' },
        { name: 'ply', description: 'helper' },
        { name: 'plyx', description: 'helper x' },
      ],
      toolChoice: { type: 'function', function: { name: 'apply_patch' } },
      signal: new AbortController().signal,
      onDelta: d => { deltas.push(d) },
    })

    const rawBody = bodies[0]!
    // Exact original-name references all replaced on wire (only boundary-safe partial lookalikes remain).
    expect(JSON.parse(rawBody)).toBeTruthy()
    const sent = JSON.parse(rawBody) as {
      messages: Array<{ role: string; content?: string; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> }>
      tools: Array<{ function: { name: string; description: string } }>
      tool_choice: { function: { name: string } }
    }
    expect(sent.tools.map(t => t.function.name)).toEqual(['appl_y_patch', 'pl_y', 'pl_yx'])
    expect(sent.tools[0]!.function.description).toBe('Tool appl_y_patch edits files')
    expect(sent.tool_choice.function.name).toBe('appl_y_patch')
    const asst = sent.messages.find(m => m.tool_calls !== undefined)!
    expect(asst.tool_calls![0]!.id).toBe('call_hist_1')
    expect(asst.tool_calls![0]!.function.name).toBe('appl_y_patch')
    expect(asst.tool_calls![0]!.function.arguments).toBe('{"path":"a.ts"}')
    const textJoined = sent.messages.map(m => m.content ?? '').join('\n')
    expect(textJoined).toContain('appl_y_patch')

    // Boundary guard preserves `my_fooapply_patch` (preceded by `_`, identifier char) and `apply_patch_extra`.
    // Body contains substring inside those non-identifier tokens — check exact counts of bare references instead.
    expect(textJoined).toContain('my_fooapply_patch')
    expect(textJoined).toContain('apply_patch_extra')
    expect(textApplyCount(textJoined)).toBe(0) // no standalone `apply_patch` token left

    const tDeltas = deltas.filter(d => d.type === 'tool-call-delta')
    const emittedNames = tDeltas.map(d => d.name).filter((n): n is string => n !== undefined)
    expect(emittedNames.sort()).toEqual(['apply_patch', 'ply', 'plyx'].sort())
    expect(emittedNames).not.toContain('pl_')
    expect(emittedNames).not.toContain('pl_y')

    const bySlot = new Map<number, { name?: string; args: string }>()
    for (const d of tDeltas) {
      const cur = bySlot.get(d.index) ?? { args: '' }
      if (d.name !== undefined) cur.name = d.name
      cur.args += d.argumentsDelta
      bySlot.set(d.index, cur)
    }
    expect(bySlot.get(0)).toEqual({ name: 'apply_patch', args: '{"path":"x.ts"}' })
    expect(bySlot.get(1)).toEqual({ name: 'ply', args: '{}' })
    expect(bySlot.get(2)).toEqual({ name: 'plyx', args: '{}' })

    const { entry, raw } = readChatLog()
    expect(entry['aliasedToolsCount']).toBe(3)
    expect(typeof entry['aliasedCount']).toBe('undefined')
    expect(raw).not.toContain('appl_y_patch')
  })

  it('restores aliased tool names in non-streaming JSON responses', async () => {
    const payload = {
      model: 'main-auto',
      choices: [{
        index: 0,
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'ns_1', type: 'function', function: { name: 'ls_f_tool', arguments: '{"x":"a"}' } }],
        },
      }],
    }
    const bodies = setupNonStreamOffline(payload)
    const gotNames: string[] = []
    const gotArgs: string[] = []
    await marvisChat({
      account,
      model: 'main-auto',
      messages: [{ role: 'user', content: 'run it' }],
      tools: [{ name: 'lsf_tool', description: 'runs lsf_tool' }],
      signal: new AbortController().signal,
      onDelta: (d) => {
        if (d.type === 'tool-call-delta') {
          if (d.name !== undefined) gotNames.push(d.name)
          gotArgs.push(d.argumentsDelta)
        }
      },
    })
    expect(JSON.parse(bodies[0]!).tools[0].function.name).toBe('ls_f_tool')
    expect(gotNames).toEqual(['lsf_tool'])
    expect(gotArgs.join('')).toBe('{"x":"a"}')
    expect(readChatLog().entry['aliasedToolsCount']).toBe(1)
  })
})

function setupNonStreamOffline(payload: unknown): string[] {
  return setupOffline(() => new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }))
}

function textApplyCount(text: string): number {
  return text.match(/(?<![A-Za-z0-9_])apply_patch(?![A-Za-z0-9_])/gu)?.length ?? 0
}