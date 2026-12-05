import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The vendored pack's two source-level fixes.
 *
 * Both are strings in a bundled vendor file rather than importable functions, so the checks
 * are structural: they assert the SHAPE that fixes the defect is present, which is what a
 * future regeneration of the bundle would silently drop.
 */
const packPath = join(import.meta.dirname, '..', 'vendor', 'channel-pack', 'pack.js')

describe('the vendored pack', () => {
  const pack = readFileSync(packPath, 'utf8')

  it('falls back to any pool account when listing TRAE models (issue #154)', () => {
    // `getAvailableAccount` skips an account that is cooling, disabled or simply not picked,
    // and the old code then resolved `TRAE_ACCESS_TOKEN` — a ref a scan login never writes.
    // The result was an empty catalogue, a silent give-up, and the 28 hard-coded fallback
    // rows under names the vendor never published.
    expect(pack).toContain('listAccountsByProvider(this.product.id)')
    expect(pack).toContain('issue #154')
  })

  it('shrinks a Qoder payload before it reaches the WASM (issue #155)', () => {
    // The encrypted-infer glue declares ~1 MB and the whole request is written into it; the
    // overflow panics Rust and surfaces as the bare word `unreachable`.
    expect(pack).toContain('shrinkQoderPayload(payload)')
    expect(pack).toContain('QODER_PAYLOAD_BYTE_BUDGET')
    expect(pack).toContain('issue #155')
  })

  it('cuts OLDEST turns first and never the last message', () => {
    // Dropping the current question would answer something the user did not ask; dropping a
    // lone tool result would make the request invalid rather than merely shorter.
    const shrink = pack.slice(pack.indexOf('function shrinkQoderPayload'), pack.indexOf('async function getGlue'))
    expect(shrink).toContain('out.messages.length > 2')
    expect(shrink).toContain('out.messages.shift()')
  })

  it('never sends the retired benefit header (issue #150)', () => {
    // `maas_type: benefit` lands the request on a lane the upstream retired; every CodeArts
    // turn failed with "The API does not exist" until it stopped being sent.
    expect(pack).toContain('const extraSignedHeaders = void 0')
    expect(pack).not.toContain('{ maas_type: "benefit" }')
  })

  it('sends images as parts on the codearts lane (issue #215)', () => {
    // The adapter used to stringify every user message, so pasted images never reached
    // the model — the wire shape for images is a parts array, not a string.
    expect(pack).toContain('codeartsCollectImages(message2.content, imageRefs)')
    expect(pack).toContain('serializeMessages(options.messages, imageUrls)')
    expect(pack).toContain('readImage: makeReadImage(ctx),')
    expect(pack.indexOf('serializeMessages(options.messages, imageUrls)')).toBeGreaterThan(
      pack.indexOf('codeartsCollectImages(message2.content, imageRefs)'),
    )
  })

  it('keeps the tool name on minimax tool-call deltas (issue #226)', () => {
    // input_json_delta chunks used to drop `name`, so streamed tool calls arrived
    // with no function name and the harness could not pair them.
    expect(pack).toContain('state?.toolName.length > 0 ? { name: state.toolName } : {}')
  })

  it('normalizes OpenAI-shaped tools before reading .description (issue #234)', () => {
    // OpenAI-shaped tool definitions carry { type, function: {...} }; reading
    // tool.description.length on them threw a TypeError and surfaced as a 502.
    expect(pack).toContain('const fn = tool.function ?? tool')
    expect(pack).toContain('fn.description?.length')
  })

  it('switches CodeArts to the international site via env (issue #244)', () => {
    // Every Huawei endpoint was a hardcoded mainland literal, so international-site
    // accounts were rejected at the login portal — the two sites share no accounts.
    expect(pack).toContain('DSH_XDPOOL_CODEARTS_INTL')
    expect(pack).toContain('snap-access.ap-southeast-1.myhuaweicloud.com')
    expect(pack).toContain('codearts.ap-southeast-1.huaweicloud.com')
    // STS token exchange is shared by both sites (measured) — must NOT be rewritten.
    expect(pack).toContain('STS_TOKEN_ENDPOINT = "https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens"')
    // International site has no daily check-in; answer inactive instead of erroring.
    expect(pack).toContain('国际站无每日签到活动')
  })
})
