import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
const pack = readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')
const source = pack.slice(pack.indexOf('function contentToText('), pack.indexOf('function isDeepseekV4Model('))
const serialize = runInNewContext(`${source}\nserializeMessages`, { Buffer,
  normalizeHarnessMessages: (messages: unknown) => messages,
  resolveToolPairing: () => ({ keepCallIds: new Set(), keepResultIds: new Set() }),
})
it('loads attachment bytes into the outgoing user content in order', async () => {
  const refs: unknown[] = []
  const result = await serialize([{ role: 'user', content: [{ type: 'text', text: 'identify' },
    { type: 'image', attachment: { id: 'red' } }] }], async (ref: unknown) => {
    refs.push(ref); return { mediaType: 'image/png', data: Buffer.from([1, 2, 3]) }
  })
  expect(refs).toEqual([{ id: 'red' }])
  expect(JSON.parse(JSON.stringify(result[0].content))).toEqual([{ type: 'text', text: 'identify' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }])
})
it('refuses a missing attachment bridge rather than silently sending text only', async () => {
  await expect(Promise.resolve().then(() => serialize([{ role: 'user', content: [
    { type: 'image', attachment: { id: 'missing' } },
  ] }]))).rejects.toThrow(/image|attachment/i)
})
