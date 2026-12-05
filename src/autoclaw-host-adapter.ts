/**
 * AutoClaw as a host adapter — one class, two sites.
 *
 * @module dsh-xdpool/autoclaw-host-adapter
 */
import {
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  AUTOCLAW_CONTEXT_WINDOW,
  AUTOCLAW_EFFORTS,
  AUTOCLAW_MODELS,
  type AutoclawCredential,
  type AutoclawModel,
  type AutoclawSite,
} from './autoclaw-protocol.ts'
import { autoclawCatalog, autoclawChat, refreshAutoclawToken } from './autoclaw-upstream.ts'
import { updateAutoclawCredential } from './autoclaw-store.ts'

/** How long a catalogue read stays usable. */
const CATALOG_TTL_MS = 10 * 60_000

/** The output ceiling the vendor does not publish. */
const MAX_OUTPUT = 64_000

/** The ladder's display names. */
const EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: '低',
  high: '高',
  max: '最高',
}

export interface AutoclawHostAdapterOptions {
  site: AutoclawSite
  credential: () => Promise<AutoclawCredential | undefined>
  /**
   * 可注入的续期/写回回调，仅用于测试；默认走 `refreshAutoclawToken` +
   * `updateAutoclawCredential`（issue #223）。
   */
  refreshToken?: (token: string) => Promise<AutoclawCredential>
  writeCredential?: (previous: AutoclawCredential, next: AutoclawCredential) => Promise<void>
}

/** 到期前 60 秒就算过期，和上游主池的 refresh margin 一致。 */
const REFRESH_MARGIN_MS = 60_000

/** 同一份 refresh token 的并发刷新去重：key = site + 旧 accessToken。 */
const refreshInflight = new Map<string, Promise<AutoclawCredential>>()

export class AutoclawHostAdapter extends LlmAdapter {
  private readonly options: AutoclawHostAdapterOptions
  private models: readonly AutoclawModel[] = AUTOCLAW_MODELS
  private modelsAt = 0
  /**
   * Which account the cached list was built for.
   *
   * The TTL alone is not enough: signing into a DIFFERENT account within ten minutes kept the
   * previous account's catalogue, so the card showed models the new account cannot use and none
   * of the ones it can.
   */
  private modelsFor: string | undefined
  private live = false

  constructor(options: AutoclawHostAdapterOptions) {
    super()
    this.options = options
  }

  /**
   * 取一份能用的凭据：过期就先刷新并写回（issue #223）。
   *
   * 以前这里只有 `refresh()` 刷模型目录，token 过期后整条渠道在 24 小时后失效。
   * 现在：到期时间未知（undefined）时不主动刷新（避免每次请求都刷），
   * 但已知且快到期就续；同一 refresh token 的并发请求共用一次刷新。
   */
  private async fresh(current: AutoclawCredential): Promise<AutoclawCredential> {
    const exp = current.expiresAt
    if (exp === undefined || exp <= 0 || exp > Date.now() + REFRESH_MARGIN_MS) return current
    if (current.refreshToken === undefined || current.refreshToken === '') {
      throw new LlmError('AutoClaw 登录已过期，且没有可用的 refresh token。请重新登录。', 'auth')
    }
    const key = `${this.options.site.id}\u0000${current.accessToken}`
    let pending = refreshInflight.get(key)
    if (pending === undefined) {
      pending = (this.options.refreshToken ?? (token => refreshAutoclawToken(this.options.site, token)))(
        current.refreshToken,
      ).then((next) => {
        const merged: AutoclawCredential = {
          ...next,
          site: current.site,
          ...current.nickname === undefined ? {} : { nickname: current.nickname },
        }
        return (this.options.writeCredential ?? ((prev, fresh) => updateAutoclawCredential(prev.site, prev.accessToken, fresh)))(
          current, merged,
        ).then(() => merged)
      }).finally(() => { refreshInflight.delete(key) })
      refreshInflight.set(key, pending)
    }
    try {
      return await pending
    } catch (error: unknown) {
      throw new LlmError(
        `AutoClaw 登录续期失败：${error instanceof Error ? error.message : String(error)}`,
        'auth',
      )
    }
  }

  override providerInfo(_provider: string): LlmProviderInfo {
    return { id: this.options.site.id, name: this.options.site.displayName }
  }

  override async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    const credential = await this.options.credential()
    if (credential === undefined || credential.accessToken === '') return []
    const fresh = await this.fresh(credential)
    await this.refresh(fresh)
    return this.models.map(model => this.describe(model))
  }

  override async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const known = this.models.find(row => row.id === model)
    return this.describe(known ?? { id: model, name: model, free: false })
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const resolved = await this.resolveModel(provider, model, signal)
    return { model: resolved, stream: (streamOptions: GenerateOptions) => this.stream(streamOptions) }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const credential = await this.options.credential()
    if (credential === undefined || credential.accessToken === '') {
      throw new LlmError('还没有登录态。请在 AutoClaw 卡片里粘贴凭据。', 'auth')
    }
    const usable = await this.fresh(credential)
    const modelId = typeof options['model'] === 'string' ? options['model'] : ''
    if (modelId === '') throw new LlmError('这条请求没有指定模型', 'invalid')
    const messages = Array.isArray(options['messages']) ? options['messages'] as unknown[] : []
    const system = typeof options['system'] === 'string' ? options['system'] : ''
    const requested = options['reasoningEffort']
    const effort = typeof requested === 'string' && requested !== '' ? requested : undefined
    const signal = options['signal'] instanceof AbortSignal
      ? options['signal'] as AbortSignal
      : new AbortController().signal

    const queue: { type: 'text' | 'reasoning'; text: string }[] = []
    let done = false
    let failure: Error | undefined
    const turn = autoclawChat({
      site: this.options.site,
      credential: usable,
      model: modelId,
      messages,
      ...(system === '' ? {} : { system }),
      ...(effort === undefined ? {} : { effort }),
      signal,
      onDelta: delta => { queue.push(delta) },
    })
      .catch((error: unknown) => { failure = error instanceof Error ? error : new Error(String(error)) })
      .finally(() => { done = true })

    while (!done || queue.length > 0) {
      const next = queue.shift()
      if (next !== undefined) {
        yield next.type === 'reasoning'
          ? { type: 'reasoning-delta', index: 0, text: next.text }
          : { type: 'text-delta', index: 0, text: next.text }
        continue
      }
      if (done) break
      await Promise.race([turn, new Promise(resolve => setTimeout(resolve, 20))])
    }
    await turn
    if (failure !== undefined) throw failure
  }

  /** Read the catalogue once per TTL, keeping the measured table if the call fails. */
  private async refresh(credential: AutoclawCredential): Promise<void> {
    const changed = this.modelsFor !== credential.accessToken
    if (!changed && this.live && Date.now() - this.modelsAt < CATALOG_TTL_MS) return
    const result = await autoclawCatalog(this.options.site, credential)
    if (result.error === undefined && result.models.length > 0) {
      this.models = result.models
      this.modelsFor = credential.accessToken
      this.modelsAt = Date.now()
      this.live = true
    }
  }

  /** Everything the picker shows for one model. */
  private describe(model: AutoclawModel): LlmResolvedModelInfo {
    return {
      provider: this.options.site.id,
      id: model.id,
      name: model.free ? `${model.name}（限免）` : model.name,
      inputModalities: ['text'],
      defaultMaxTokens: MAX_OUTPUT,
      context: { contextWindow: AUTOCLAW_CONTEXT_WINDOW },
      reasoning: {
        efforts: AUTOCLAW_EFFORTS.map(effort => ({
          id: ReasoningEffortId(effort),
          name: EFFORT_LABELS[effort] ?? effort,
        })),
        /**
         * `off` is expressed by Omitting the field, which is why there is no `none` rung — the
         * vendor's client does the same.
         */
        defaultEffort: ReasoningEffortId('high'),
      },
    }
  }
}
