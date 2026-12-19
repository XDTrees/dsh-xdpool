import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'

/**
 * CodeArts serializeMessages, issue #270 — tool results must survive history.
 *
 * Upstream's tool-result branch referenced two identifiers that are never
 * declared in the CodeArts adapter — an `imageUrls` map that does not exist
 * here (user images are inlined per block via `readImage`) and a
 * `codeArtsContentParts` helper that never existed at all. The branch was
 * unreachable as *logic*, but evaluating the reference threw first: in the
 * shipped ESM bundle any history containing a tool-result block died with
 * `ReferenceError: imageUrls is not defined` before a single byte reached
 * CodeArts, taking the whole channel down. The hotfix deletes the branch, so
 * tool results fall back to plain text like any other no-image content.
 *
 * Unlike `codearts-images.behavior.test.ts`, which stubs
 * `normalizeHarnessMessages` / `resolveToolPairing` to no-ops, this suite
 * slices the real helpers out of the same vendored `pack.js` window — message
 * normalization (tool-role → wrapped tool-result, developer dropped) and
 * call/result pairing run exactly as they do in the adapter, because the
 * defect only manifests through a *paired* call and result both surviving
 * normalization into the wire.
 */
const pack = readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')
const serializeStart = pack.indexOf('function contentToText(')
const serializeEnd = pack.indexOf('function isDeepseekV4Model(')
const serializeSource = pack.slice(serializeStart, serializeEnd)
// Real normalization and pairing, not the images suite's identity stubs: the
// window bounded by contentToText…isDeepseekV4Model calls both helpers, so
// the definitions are sliced from their own sections of the same bundle.
const normalizeSource = pack.slice(
  pack.indexOf('// vendor/channel-pack/src/message-shape.ts'),
  pack.indexOf('// vendor/channel-pack/src/sse.ts'),
)
const pairingSource = pack.slice(
  pack.indexOf('function hasUsableToolName('),
  pack.indexOf('function isTruncatedArguments('),
)
// serializeMessages also strips course-leak lines from assistant history via
// this section; the images suite never notices it because its fixtures carry
// no assistant messages.
const courseLeakSource = pack.slice(
  pack.indexOf('var ASCII_LETTER_RE'),
  pack.indexOf('function resolveThinkLeakStripFlag('),
)
const serialize = runInNewContext(
  `${normalizeSource}\n${pairingSource}\n${courseLeakSource}\n${serializeSource}\nserializeMessages`,
  { Buffer, process },
)
if (typeof serialize !== 'function') throw new Error('codearts serializeMessages not found in vendored pack')

/** Minimal shape the DSH host hands the adapter for one image attachment. */
function imageBlock(id: string): { type: 'image'; attachment: { id: string } } {
  return { type: 'image', attachment: { id } }
}

/** Every path serializeMessages can read an image through. */
function imageBridges(): { seen: string[]; readImage: (ref: unknown) => Promise<{ mediaType: string; data: Buffer }> } {
  const seen: string[] = []
  return {
    seen,
    readImage: async (ref: unknown) => {
      const id = (ref as { id: string }).id
      seen.push(id)
      return { mediaType: 'image/png', data: Buffer.from([1, 2, 3]) }
    },
  }
}

describe('codearts serializeMessages keeps tool results usable (issue #270)', () => {
  it('emits tool messages for a paired assistant call and tool result', async () => {
    const wire = await serialize([
      { role: 'user', content: 'list the files' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'reading' },
          { type: 'tool-call', id: 'call-1', name: 'read_file', arguments: '{"path":"a.txt"}' },
        ],
      },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call-1', content: [{ type: 'text', text: 'file body' }] }] },
    ])
    expect(wire).toEqual([
      { role: 'user', content: 'list the files' },
      {
        role: 'assistant',
        content: 'reading',
        reasoning_content: '',
        tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }],
      },
      { role: 'tool', tool_call_id: 'call-1', content: 'file body' },
    ])
  })

  it('serializes tool-role history through real normalization', async () => {
    // The host's newer shape carries results as role:"tool" with the call id
    // under `source`. normalizeHarnessMessages wraps them as tool-result
    // blocks; the defect threw in that very loop, so this is the exact
    // regression path of #270.
    const wire = await serialize([
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'call-9', name: 'run', arguments: '{}' }],
      },
      { role: 'tool', toolCallId: 'call-9', source: { callId: 'call-9' }, content: 'ok' },
    ])
    expect(wire[2]).toEqual({ role: 'tool', tool_call_id: 'call-9', content: 'ok' })
  })

  it('keeps an image user turn and a following tool result in one history', async () => {
    // The mix is the point: the image turn must not fall into the (deleted)
    // id→URL branch while the tool result in the SAME history still serializes.
    const bridge = imageBridges()
    const wire = await serialize([
      { role: 'user', content: [{ type: 'text', text: 'identify' }, imageBlock('shot-1')] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'call-2', name: 'describe', arguments: '{}' }],
      },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call-2', content: [{ type: 'text', text: 'a red square' }] }] },
    ], bridge.readImage)
    expect(bridge.seen).toEqual(['shot-1'])
    expect(wire).toEqual([
      { role: 'user', content: [
        { type: 'text', text: 'identify' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
      ] },
      { role: 'assistant', content: '', reasoning_content: '', tool_calls: [
        { id: 'call-2', type: 'function', function: { name: 'describe', arguments: '{}' } },
      ] },
      { role: 'tool', tool_call_id: 'call-2', content: 'a red square' },
    ])
  })

  it('falls back to plain text for a tool result with no image mapping', async () => {
    // With the unreachable branch gone, a text tool result must come out as
    // the wire string — the pre-fix bundle threw ReferenceError here instead.
    const wire = await serialize([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call-3', name: 'exec', arguments: '{}' }] },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call-3', content: 'done' }] },
    ])
    expect(wire[2]).toEqual({ role: 'tool', tool_call_id: 'call-3', content: 'done' })
  })

  it('substitutes "(no output)" for an empty tool result', async () => {
    const wire = await serialize([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call-4', name: 'exec', arguments: '{}' }] },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call-4', content: [] }] },
    ])
    expect(wire[2]).toEqual({ role: 'tool', tool_call_id: 'call-4', content: '(no output)' })
  })

  it('drops an unpaired tool result instead of emitting an orphan tool message', async () => {
    // resolveToolPairing only keeps results whose assistant call is present
    // with a usable name; a lone result produces neither a wire `tool` message
    // (skipped by pairing) nor a placeholder user message (the message holds
    // nothing but the dropped result).
    const wire = await serialize([
      { role: 'user', content: 'go' },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call-orphan', content: 'stale' }] },
    ])
    expect(wire).toEqual([{ role: 'user', content: 'go' }])
  })

  it('keeps plain user text history unchanged without any image bridge', async () => {
    const wire = await serialize([
      { role: 'system', content: 'you are codearts' },
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: [{ type: 'text', text: 'an answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'follow ' }, { type: 'text', text: 'up' }] },
    ])
    expect(wire).toEqual([
      { role: 'system', content: 'you are codearts' },
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'an answer', reasoning_content: '' },
      { role: 'user', content: 'follow up' },
    ])
  })

  it('inlines user image attachments without any id→URL map', async () => {
    const bridge = imageBridges()
    const wire = await serialize([
      { role: 'user', content: [{ type: 'text', text: 'see' }, imageBlock('pic-a'), imageBlock('pic-b')] },
    ], bridge.readImage)
    expect(bridge.seen).toEqual(['pic-a', 'pic-b'])
    expect(JSON.parse(JSON.stringify(wire))).toEqual([
      { role: 'user', content: [
        { type: 'text', text: 'see' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
      ] },
    ])
  })

  it('no longer references the undeclared identifiers inside the tool-result loop', () => {
    // Behavioral twin: a pack refresh that reintroduces `imageUrls` /
    // `codeArtsContentParts` into the CodeArts tool-result branch passes the
    // runtime checks above only if the identifiers happen to resolve — this
    // pins the fix at the source level, the same shape as
    // tests/chat-identity-headers.test.ts. Comments are dropped first: the fix
    // itself documents the removed identifiers, and those words inside a
    // comment are not a reference.
    const stripComments = (code: string) => code.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n')
    const source = stripComments(serializeSource)
    const toolLoop = source.slice(source.indexOf('for (const result of toolResults)'), source.indexOf('return wire'))
    expect(toolLoop).toContain('role: "tool"')
    expect(toolLoop).not.toMatch(/\bimageUrls\b/u)
    expect(toolLoop).not.toMatch(/\bcodeArtsContentParts\b/u)
    expect(source).not.toMatch(/\bcodeArtsContentParts\b/u)
  })
})
