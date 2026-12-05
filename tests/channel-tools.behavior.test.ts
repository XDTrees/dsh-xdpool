import { expect, it } from 'vitest'
import { createChannelLane } from '../src/channel-lane.ts'
async function send(body: Record<string, unknown>) {
  let captured: Record<string, any> = {}
  const lane = createChannelLane({ providers: () => ['loomy'], toId: (p, m) => `${p}:${m}`,
    llm: { listModels: async () => [], async *stream(options) { captured = options; yield { type: 'finish', reason: 'stop' } } } })
  for await (const _ of lane.turn({ channel: 'loomy', modelId: 'm', body, signal: new AbortController().signal })) { /* consume */ }
  return captured
}
it('converts OpenAI function tools and round-trip call/result correlation for the host', async () => {
  const options = await send({ tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
    messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'done' }] })
  expect(options.tools).toEqual([{ name: 'lookup', description: '', parameters: { type: 'object' } }])
  expect(options.messages[0].content).toEqual([{ type: 'tool-call', id: 'c1', name: 'lookup', arguments: '{}' }])
  expect(options.messages[1]).toMatchObject({ role: 'user', content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: 'done' }] }] })
})
it('honors tool_choice none and refuses forced choices the host cannot represent', async () => {
  expect((await send({ tools: [{ type: 'function', function: { name: 'x' } }], tool_choice: 'none' })).tools).toBeUndefined()
  await expect(send({ tool_choice: 'required' })).rejects.toThrow(/tool_choice/)
})
