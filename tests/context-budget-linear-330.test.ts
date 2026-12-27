/**
 * #330: compaction must not re-estimate the whole prompt on every dropped
 * message.
 *
 * A 1,200-message history used to make `estimateTextTokens` run ~1.39M times and
 * stall the DSH main thread for ~9.5s inside `compactMessages`. The fix keeps a
 * running total, so the cost of one compaction is linear in the number of
 * messages.
 *
 * Two things are checked here, and both matter:
 *   1. the output is unchanged — every case is compared against a literal copy
 *      of the pre-fix algorithm, including the transcript handed to the
 *      summariser;
 *   2. the estimation work is linear — counted through a getter on `content`,
 *      which `estimateContentTokens` reads exactly once per message.
 */
import { describe, expect, it } from 'vitest'
import {
  compactMessages,
  compactWithSummary,
  estimateMessagesTokens,
  hardTruncate,
  SUMMARIZE_INSTRUCTION,
  transcriptOf,
  type ChatMessage,
  type CompactOptions,
} from '../src/context-budget.ts'

const PINNED = (role: string): boolean => role === 'system' || role === 'developer'

/** Pre-fix `compactMessages`, verbatim, for equivalence comparison. */
function referenceCompact(messages: readonly ChatMessage[], options: CompactOptions) {
  const keepRecent = Math.max(1, options.keepRecent ?? 4)
  const estimate = estimateMessagesTokens(messages)
  if (estimate <= options.budget) {
    return { messages: [...messages], dropped: [], tokens: estimate, changed: false }
  }
  const pinned: ChatMessage[] = []
  const body: ChatMessage[] = []
  for (const message of messages) {
    if (PINNED(message.role)) pinned.push(message)
    else body.push(message)
  }
  const keep = Math.min(keepRecent, body.length)
  const tail = body.slice(body.length - keep)
  const head = body.slice(0, body.length - keep)
  let dropCount = 0
  let candidate = [...pinned, ...head, ...tail]
  let total = estimateMessagesTokens(candidate)
  while (total > options.budget && dropCount < head.length) {
    dropCount += 1
    candidate = [...pinned, ...head.slice(dropCount), ...tail]
    total = estimateMessagesTokens(candidate)
  }
  return { messages: candidate, dropped: head.slice(0, dropCount), tokens: total, changed: dropCount > 0 }
}

/** Pre-fix `hardTruncate`. */
function referenceTruncate(messages: readonly ChatMessage[], budget: number) {
  if (messages.length === 0) return { messages: [], dropped: [], tokens: 0, changed: false }
  let start = 0
  let candidate = [...messages]
  let total = estimateMessagesTokens(candidate)
  while (total > budget && start < messages.length - 1) {
    start += 1
    candidate = messages.slice(start)
    total = estimateMessagesTokens(candidate)
  }
  return { messages: candidate, dropped: messages.slice(0, start), tokens: total, changed: start > 0 }
}

/** Re-insert the summary the way `injectSummary` does. */
function withSummaryMessage(compacted: readonly ChatMessage[], summary: string): ChatMessage[] {
  const pinned = compacted.filter(message => PINNED(message.role))
  const rest = compacted.filter(message => !PINNED(message.role))
  return [
    ...pinned,
    {
      role: 'system',
      content: [
        'The earlier part of this conversation was compacted to fit the model context window.',
        'Briefing produced from the dropped turns:',
        '',
        summary.trim(),
      ].join('\n'),
    },
    ...rest,
  ]
}

/** Pre-fix `compactWithSummary`, with the same injected summariser result. */
async function referenceSummary(
  messages: readonly ChatMessage[],
  options: CompactOptions,
  reply: string,
) {
  const first = referenceCompact(messages, options)
  if (!first.changed) return { messages: first.messages, tokens: first.tokens, transcript: undefined }
  const summaryBudget = Math.max(256, Math.floor(options.budget / 4))
  let toSummarize = first.dropped
  let elided = 0
  while (estimateMessagesTokens(toSummarize) > summaryBudget && toSummarize.length > 1) {
    toSummarize = toSummarize.slice(1)
    elided += 1
  }
  const instruction = elided > 0
    ? `${SUMMARIZE_INSTRUCTION}\n\nNote: the ${elided} oldest turn(s) were elided before this transcript.`
    : SUMMARIZE_INSTRUCTION
  const suffix = elided > 0 ? `\n(the ${elided} oldest turn(s) were elided)` : ''
  const transcript = `${transcriptOf(toSummarize)}${suffix}`
  const request: ChatMessage[] = [{ role: 'system', content: instruction }, { role: 'user', content: transcript }]
  const summary = reply.trim()
  // An empty summary is the "skipped" path: the compacted list is returned as-is.
  if (summary === '') return { messages: first.messages, tokens: first.tokens, transcript, request, summary: undefined }
  const next = withSummaryMessage(first.messages, summary)
  const tokens = estimateMessagesTokens(next)
  if (tokens > options.budget) {
    const truncated = referenceTruncate(next, options.budget)
    return { messages: truncated.messages, tokens: truncated.tokens, transcript, request, summary }
  }
  return { messages: next, tokens, transcript, request, summary }
}

/** A conversation with the shapes compaction has to keep intact. */
function conversation(length: number): ChatMessage[] {
  const out: ChatMessage[] = [{ role: 'system', content: 'you are a helpful assistant' }]
  for (let index = 0; index < length; index += 1) {
    const kind = index % 7
    if (kind === 3) {
      out.push({ role: 'assistant', content: [{ type: 'text', text: '样本测算'.repeat(40) }], tool_calls: [{ id: 'c1', function: { name: 'ls', arguments: '{}' } }] })
      continue
    }
    if (kind === 5) {
      out.push({ role: 'tool', name: 'ls', content: 'x'.repeat(2000) })
      continue
    }
    out.push({ role: index % 2 === 0 ? 'assistant' : 'user', content: `第${String(index)}条 abc样本测算`.repeat(20) })
  }
  return out
}

describe('#330 the linearised compaction returns exactly what the old one did', () => {
  const cases: { name: string; messages: ChatMessage[]; options: CompactOptions }[] = [
    { name: 'empty', messages: [], options: { budget: 1000 } },
    { name: 'already fits', messages: conversation(4), options: { budget: 10_000_000 } },
    { name: 'needs a few drops', messages: conversation(40), options: { budget: 6000, keepRecent: 4 } },
    { name: 'needs all drops', messages: conversation(60), options: { budget: 600, keepRecent: 2 } },
    { name: 'pinned only survives', messages: conversation(30), options: { budget: 260, keepRecent: 1 } },
    { name: 'budget at the boundary', messages: conversation(20), options: { budget: estimateMessagesTokens(conversation(20)), keepRecent: 3 } },
  ]

  for (const testCase of cases) {
    it(`matches on: ${testCase.name}`, () => {
      const expected = referenceCompact(testCase.messages, testCase.options)
      const actual = compactMessages(testCase.messages, testCase.options)
      expect(actual.messages).toEqual(expected.messages)
      expect(actual.dropped).toEqual(expected.dropped)
      expect(actual.tokens).toBe(expected.tokens)
      expect(actual.changed).toBe(expected.changed)
      expect(actual.tokens).toBe(estimateMessagesTokens(actual.messages))
    })
  }

  for (const budget of [1, 500, 5000, 50_000, 10_000_000]) {
    it(`truncates like before at budget ${String(budget)}`, () => {
      const messages = conversation(25)
      const expected = referenceTruncate(messages, budget)
      const actual = hardTruncate(messages, budget)
      expect(actual.messages).toEqual(expected.messages)
      expect(actual.dropped).toEqual(expected.dropped)
      expect(actual.tokens).toBe(expected.tokens)
      expect(actual.changed).toBe(expected.changed)
    })
  }

  for (const reply of ['离线示例', '   ', 'x'.repeat(400)]) {
    it(`summarises like before for reply ${String(reply.length)} chars`, async () => {
      const messages = conversation(50)
      const options: CompactOptions = { budget: 3000, keepRecent: 4 }
      const expected = await referenceSummary(messages, options, reply)
      const seen: { request?: ChatMessage[] } = {}
      const actual = await compactWithSummary(messages, options, {
        complete: async request => {
          seen.request = request
          return reply
        },
      })
      expect(actual.messages).toEqual(expected.messages)
      expect(actual.tokens).toBe(expected.tokens)
      expect(seen.request).toEqual(expected.request)
    })
  }
})

describe('#330 estimation work is linear in the number of messages', () => {
  /** Messages whose `content` counts every read the estimator performs. */
  function counted(length: number): { messages: ChatMessage[]; reads: () => number } {
    let reads = 0
    const messages: ChatMessage[] = []
    for (let index = 0; index < length; index += 1) {
      messages.push({
        role: index % 2 === 0 ? 'assistant' : 'user',
        content: {
          get text(): string {
            reads += 1
            return 'abc样本测算'.repeat(85)
          },
        },
      })
    }
    return { messages, reads: () => reads }
  }

  async function compactAndCount(length: number): Promise<number> {
    const { messages, reads } = counted(length)
    await compactWithSummary(messages, { budget: 18_000, keepRecent: 6 }, { complete: async () => '离线示例' })
    return reads()
  }

  it('does not multiply work when the history doubles', async () => {
    const small = await compactAndCount(400)
    const large = await compactAndCount(800)
    /*
     * Linear would be ~2x. The old implementation was ~4x (quadratic), so 2.6x
     * separates them with room for test noise; the absolute bound below is the
     * harder assertion.
     */
    expect(large).toBeLessThan(small * 2.6)
    expect(large).toBeLessThan(800 * 8)
  })

  it('keeps the 1,200-message repro in the thousands, not the millions', async () => {
    const reads = await compactAndCount(1200)
    // Pre-fix: ~1,389,679. Allow slack for the summariser transcript, nothing more.
    expect(reads).toBeLessThan(1200 * 12)
  })
})
