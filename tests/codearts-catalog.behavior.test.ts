import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseModelInfo } from '../vendor/channel-pack/src/models.ts'
import { CodeArtsAdapter, contextWindowFor, modalitiesFor } from '../vendor/channel-pack/src/llm-adapter.ts'

const llmAdapterTs = readFileSync(new URL('../vendor/channel-pack/src/llm-adapter.ts', import.meta.url), 'utf8')

describe('CodeArts model catalog metadata (TS source functions)', () => {
  it('preserves published model IDs and numeric limits', () => {
    const model = parseModelInfo({ model_id: 'deepseek-v4.1-flash-1017', context_window: 1048576, max_tokens: 65535 }, new Set())
    expect(model).toBeDefined()
    expect(model!.id).toBe('deepseek-v4.1-flash-1017')
    expect(model!.maxTokens).toBe(65535)
    expect(contextWindowFor(model!.id, model!.contextWindow)).toBe(1048576)
  })

  it('honors explicit image false and ignores invalid capacities', () => {
    const model = parseModelInfo({ model_id: 'deepseek-v4.1-flash', supports_images: false, context_window: -1 }, new Set())
    expect(model).toBeDefined()
    expect(model!.supportsImages).toBe(false)
    expect(model!.contextWindow).toBeUndefined()
    expect(modalitiesFor(model!.id, model!.supportsImages)).toEqual(['text'])
  })

  it.each([[384000, 65536], [65535, 65535], [1024, 1024]])('clamps remote output %s to %s', async (remote, expected) => {
    const adapter = new CodeArtsAdapter({ accountPool: undefined } as never)
    ;(adapter as unknown as { ensureRemoteModels: () => Promise<void> }).ensureRemoteModels = async () => {}
    ;(adapter as unknown as { remoteModels: Array<Record<string, unknown>> }).remoteModels = [
      { id: 'deepseek-v4.1-flash-1017', contextWindow: 1048576, maxTokens: remote, supportsImages: false },
    ]
    const models = await adapter.listModels('codearts')
    expect(models).toHaveLength(1)
    expect(models[0]!.maxTokens).toBe(expected)
    expect(models[0]!.contextWindow).toBe(1048576)
    expect(models[0]!.inputModalities).toEqual(['text'])
  })

  it('carries model-metadata migration tag and model capability logic in TS', () => {
    expect(llmAdapterTs).toContain('[xdpool-migrated: codearts-model-metadata]')
    expect(llmAdapterTs).toContain('maxTokens: Math.min(m.maxTokens ?? CODEARTS_MAX_OUTPUT_TOKENS, CODEARTS_MAX_OUTPUT_TOKENS),')
  })
})
