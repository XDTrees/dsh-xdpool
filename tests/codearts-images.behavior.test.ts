import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { serializeMessages } from '../vendor/channel-pack/src/llm-adapter.ts'

const llmAdapterTs = readFileSync(new URL('../vendor/channel-pack/src/llm-adapter.ts', import.meta.url), 'utf8')

it('loads attachment bytes into the outgoing user content in order', async () => {
  const refs: unknown[] = []
  const result = await serializeMessages([
    {
      role: 'user',
      content: [
        { type: 'text', text: 'identify' },
        { type: 'image', attachment: { id: 'red' } },
      ],
    },
  ], async (ref: unknown) => {
    refs.push(ref)
    return { mediaType: 'image/png', data: Uint8Array.from([1, 2, 3]) }
  })
  expect(refs).toEqual([{ id: 'red' }])
  expect(JSON.parse(JSON.stringify(result[0]!.content))).toEqual([
    { type: 'text', text: 'identify' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
  ])
})

it('refuses a missing attachment bridge rather than silently sending text only', async () => {
  await expect(Promise.resolve().then(() => serializeMessages([
    {
      role: 'user',
      content: [{ type: 'image', attachment: { id: 'missing' } }],
    },
  ]))).rejects.toThrow(/image|attachment/i)
})

it('keeps the image bridge source tag and serialization logic in llm-adapter.ts', () => {
  expect(llmAdapterTs).toContain('[xdpool-migrated: codearts-image-bridge]')
  expect(llmAdapterTs).toContain('export async function serializeMessages(')
})
