import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
const pack = readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')
const parse = pack.slice(pack.indexOf('function normalizeModelId('), pack.indexOf('function extractJsonArray('))
const capabilities = pack.slice(pack.indexOf('function contextWindowFor(model'), pack.indexOf('function contentToText('))
const api = runInNewContext(`${parse}\n${capabilities}\n({parseModelInfo,contextWindowFor,modalitiesFor})`, {
  CONTEXT_WINDOWS: new Map([['deepseek-v4.1-flash', 123]]), IMAGE_MODELS: new Set(['deepseek-v4.1-flash']),
})
it('preserves published model IDs and numeric limits', () => {
  const model = api.parseModelInfo({ model_id: 'deepseek-v4.1-flash-1017', context_window: 1048576, max_tokens: 65535 }, new Set())
  expect(model.id).toBe('deepseek-v4.1-flash-1017')
  expect(model.maxTokens).toBe(65535)
  expect(api.contextWindowFor(model.id, model.contextWindow)).toBe(1048576)
})
it('honors explicit image false and ignores invalid capacities', () => {
  const model = api.parseModelInfo({ model_id: 'deepseek-v4.1-flash', supports_images: false, context_window: -1 }, new Set())
  expect(model.supportsImages).toBe(false)
  expect(model.contextWindow).toBeUndefined()
  expect(Array.from(api.modalitiesFor(model.id, model.supportsImages))).toEqual(['text'])
})
