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
it.each([[384000, 65536], [65535, 65535], [1024, 1024]])('clamps remote output %s to %s', (remote, expected) => {
  const start = pack.indexOf('  async listModels(_provider)', pack.indexOf('var CodeArtsAdapter ='))
  const end = pack.indexOf('  async resolveModel(', start)
  const body = pack.slice(start, end).replace('async listModels(_provider)', 'async function(_provider)')
  const list = runInNewContext(`(${body.trim()})`, { providerCatalogVisible: async () => true,
    PROVIDER: 'codearts', CODEARTS_MAX_OUTPUT_TOKENS: 65536,
    contextWindowFor: api.contextWindowFor, modalitiesFor: api.modalitiesFor })
  return list.call({ options: {}, ensureRemoteModels: async () => {}, listAllModels: () => [
    { id: 'deepseek-v4.1-flash-1017', contextWindow: 1048576, maxTokens: remote, supportsImages: false },
  ] }).then((models: any[]) => {
    expect(models[0].maxTokens).toBe(expected)
    expect(models[0].contextWindow).toBe(1048576)
    expect(Array.from(models[0].inputModalities)).toEqual(['text'])
  })
})
