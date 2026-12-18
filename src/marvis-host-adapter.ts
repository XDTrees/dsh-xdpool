/**
 * Marvis as a host adapter — the fifteenth login channel.
 *
 * Registered the same way every other channel is (`ctx.llm.registerAdapter`), because the model
 * PICKER reads that registry and nothing else. The wire is `marvis-upstream.ts`.
 *
 * WHAT IS DIFFERENT ABOUT THIS CHANNEL
 *
 *   - The account is an OAuth session (QQ or WeChat), not a cookie jar, and every request has to
 *     carry the device id it was authorised on.
 *   - `model` takes a slot name, and the reply reports the real model it routed to. The display
 *     name here is the REAL model, so a reader can tell what answered; the id stays the slot.
 *
 * @module dsh-xdpool/marvis-host-adapter
 */
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  ToolCallId,
  LlmAdapter,
  LlmError,
  QUOTA_EXCEEDED_CODE,
  ReasoningEffortId,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  MarvisSignatureError,
  normalizeMarvisUskeyMode,
  type MarvisAccount,
  type MarvisUskeyMode,
} from './marvis-protocol.ts'
import { MARVIS_MODELS, findMarvisModel } from './marvis-models.ts'
import {
  MarvisError,
  marvisChat,
  type MarvisDelta,
  type MarvisFirstLineOption,
  type MarvisImageResolver,
  type MarvisResult,
} from './marvis-upstream.ts'
import { refreshMarvisAccount, MarvisRefreshExpiredError } from './marvis-refresh.ts'
import { saveMarvisAccount } from './marvis-store.ts'

/** The provider id the picker groups by. */
export const MARVIS_PROVIDER_ID = 'marvis'

/** The name the picker shows. */
export const MARVIS_PROVIDER_NAME = '腾讯 Marvis'

/** The output ceiling the slots declare. */
const MAX_OUTPUT_TOKENS = 32_000

/** The ladder's display names. */
const EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: '低',
  mid: '中',
  high: '高',
  max: '最高',
}

export interface MarvisHostAdapterOptions {
  /** The stored account, read per call so a sign-in is visible without a restart. */
  account: () => Promise<MarvisAccount | undefined>
  /**
   * Reads one durable image attachment into a `data:` URL.
   *
   * The bytes live in the host's attachment store, which only the plugin context can reach — so
   * the wiring supplies this and the adapter stays free of filesystem knowledge.
   */
  readImage?: MarvisImageResolver
  /**
   * 首行改写的当前配置。
   *
   * 以 getter 传入而不是值：设置页改完立刻生效，不必重启宿主 —— 与账号读取同一个理由。
   */
  firstLine?: () => MarvisFirstLineOption
  /**
   * uskey 生成模式；缺省 auto。每次请求现读，改设置立刻生效。
   * `local` 是旧设置里的已移除模式，仍允许透传，进入请求前会被归一为 auto。
   */
  uskeyMode?: () => MarvisUskeyMode | 'local'
  /** 诊断日志：原生签名失败时调用，由宿主接到自己的 logger。 */
  log?: (message: string) => void
}

/** 到期前 5 分钟就算过期，和上游 refresh 的 lead time 一致。 */
const REFRESH_MARGIN_MS = 5 * 60_000

/**
 * 把 Marvis 的失败归因翻译成宿主认识的 `LlmError` 码。
 *
 * 宿主对 `AUTH` / `QUOTA` / `RATE_LIMIT` 有固定文案，所以登录过期、配额用完、风控拦截
 * 必须用各自的字面量；风控、普通 403 与内容过滤用 `PERMISSION` 让上游原文透出，不能被渲染成
 * 「密钥无效」或「额度用完」。`QUOTA_EXCEEDED_CODE` 的字面量是 `QUOTA`，直接引用常量。
 */
export function marvisLlmFailure(error: Error): Error {
  if (error instanceof MarvisError) {
    const code = error.kind === 'auth'
      ? 'AUTH'
      : error.kind === 'quota'
        ? QUOTA_EXCEEDED_CODE
        : error.kind === 'rate_limit'
          ? 'RATE_LIMIT'
          : error.kind === 'risk' || error.kind === 'forbidden' || error.kind === 'content'
            ? 'PERMISSION'
            : error.kind === 'context_window'
              ? CONTEXT_WINDOW_EXCEEDED_CODE
              : error.kind === 'model_unavailable' || error.kind === 'invalid_request'
                ? 'INVALID_REQUEST'
                : 'SERVER'
    return new LlmError(error.message, code, { status: error.status, cause: error })
  }
  if (error instanceof MarvisSignatureError) {
    // 本地出票失败：不是账号或配额问题，重试不会自愈；保留原文让用户看到修法。
    return new LlmError(error.message, 'INVALID_REQUEST', { cause: error })
  }
  return error
}

/**
 * The adapter.
 *
 * `listModels` answers EMPTY when no account is stored — the same gate every other channel has.
 * Without it a deleted account would leave its group in the picker forever, offering models that
 * cannot answer.
 */
export class MarvisHostAdapter extends LlmAdapter {
  private readonly options: MarvisHostAdapterOptions
  /** 同一条签名失败只记一次日志，避免每次请求刷屏。 */
  private readonly logged = new Set<string>()

  constructor(options: MarvisHostAdapterOptions) {
    super()
    this.options = options
  }

  override providerInfo(_provider: string): LlmProviderInfo {
    return { id: MARVIS_PROVIDER_ID, name: MARVIS_PROVIDER_NAME }
  }

  override async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    const account = await this.options.account()
    if (account === undefined || account.accessToken === '') return []
    return MARVIS_MODELS.map(model => this.describe(model))
  }

  override async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const known = findMarvisModel(model)
    // An unknown id is described from itself rather than refused: the upstream is the authority
    // on which slots exist, and a 400 from it names the real problem.
    return this.describe(known ?? { id: model, name: model, contextWindow: 128_000 })
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const resolved = await this.resolveModel(provider, model, signal)
    return {
      model: resolved,
      stream: (streamOptions: GenerateOptions) => this.stream(streamOptions),
    }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const account = await this.options.account()
    if (account === undefined || account.accessToken === '') {
      throw new LlmError('还没有登录态。请在 Marvis 卡片里用 QQ 或微信登录一次。', 'auth')
    }
    /**
     * 到期前先刷新（用户反馈「Marvis 用不了」：本机 3 个账号凭据已被上游撤权，
     * 本地 expiresAt 却显示未过期）。refresh token 终态失效时明确提示重登，
     * 不再拿死 token 去撞上游 401。
     */
    let usable = account
    if (account.expiresAt <= Date.now() + REFRESH_MARGIN_MS) {
      try {
        usable = await refreshMarvisAccount(account)
        await saveMarvisAccount(usable)
      } catch (error: unknown) {
        const hint = error instanceof MarvisRefreshExpiredError
          ? error.message
          : `Marvis 续期失败：${error instanceof Error ? error.message : String(error)}`
        throw new LlmError(hint, 'auth')
      }
    }
    const modelId = typeof options['model'] === 'string' ? options['model'] : ''
    if (modelId === '') throw new LlmError('这条请求没有指定模型', 'invalid')

    const messages = Array.isArray(options['messages']) ? options['messages'] as unknown[] : []
    const system = typeof options['system'] === 'string' ? options['system'] : ''
    const tools = Array.isArray(options['tools']) ? options['tools'] as unknown[] : undefined
    const temperature = typeof options['temperature'] === 'number' ? options['temperature'] : undefined
    const maxTokens = typeof options['maxTokens'] === 'number' ? options['maxTokens'] : undefined
    const stop = Array.isArray(options['stop']) ? options['stop'] as string[] : undefined
    const requested = options['reasoningEffort']
    const effort = typeof requested === 'string' && ['low', 'high', 'max'].includes(requested)
      ? requested
      : undefined
    const signal = options['signal'] instanceof AbortSignal
      ? options['signal'] as AbortSignal
      : new AbortController().signal
    const uskeyMode = normalizeMarvisUskeyMode(this.options.uskeyMode?.() ?? 'auto')

    /** Chunks are queued and drained so a long answer arrives progressively. */
    const queue: MarvisDelta[] = []
    let done = false
    let failure: Error | undefined
    let finished: MarvisResult | undefined
    const turn = marvisChat({
      account: usable,
      model: modelId,
      messages,
      ...(system === '' ? {} : { system }),
      ...(tools === undefined ? {} : { tools }),
      ...(this.options.readImage === undefined ? {} : { resolveImages: this.options.readImage }),
      ...(this.options.firstLine === undefined ? {} : { firstLine: this.options.firstLine() }),
      uskeyMode,
      ...(temperature === undefined ? {} : { temperature }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(stop === undefined ? {} : { stop }),
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
      signal,
      onDelta: delta => { queue.push(delta) },
    })
      .then((result) => { finished = result })
      .catch((error: unknown) => {
        const caught = error instanceof Error ? error : new Error(String(error))
        failure = caught
        if (caught instanceof MarvisSignatureError) {
          const line = `Marvis uskey 签名失败（模式 ${uskeyMode}）：${caught.message}`
          if (!this.logged.has(line)) {
            this.logged.add(line)
            this.options.log?.(line)
          }
        }
      })
      .finally(() => { done = true })

    /**
     * Block numbering.
     *
     * Every block gets its OWN index, because the host fixes a block's type from its first delta
     * (`BlockAssembler.ensure`) and never revisits it: sharing index 0 between reasoning and text
     * is what put the answer inside the thinking block.
     */
    let nextBlockIdx = 0
    let reasoningIdx: number | undefined
    let reasoningBuf = ''
    let textIdx: number | undefined
    let textBuf = ''
    interface ToolBlock {
      /** The host block index, assigned once. */
      index: number
      callId: string
      name: string
      args: string
      /** `block-start` is withheld until the name has arrived. */
      announced: boolean
    }
    const toolBlocks = new Map<number, ToolBlock>()

    function* closeOpenContent(): Generator<StreamChunk> {
      if (reasoningIdx !== undefined) {
        yield { type: 'block-end', index: reasoningIdx, block: { type: 'reasoning', text: reasoningBuf } }
        reasoningIdx = undefined
        reasoningBuf = ''
      }
      if (textIdx !== undefined) {
        yield { type: 'block-end', index: textIdx, block: { type: 'text', text: textBuf } }
        textIdx = undefined
        textBuf = ''
      }
    }

    while (!done || queue.length > 0) {
      const next = queue.shift()
      if (next === undefined) {
        if (done) break
        await Promise.race([turn, new Promise(resolve => setTimeout(resolve, 20))])
        continue
      }

      if (next.type === 'reasoning') {
        if (textIdx !== undefined) {
          yield { type: 'block-end', index: textIdx, block: { type: 'text', text: textBuf } }
          textIdx = undefined
          textBuf = ''
        }
        if (reasoningIdx === undefined) {
          reasoningIdx = nextBlockIdx++
          reasoningBuf = ''
          yield { type: 'block-start', index: reasoningIdx, blockType: 'reasoning' }
        }
        reasoningBuf += next.text
        yield { type: 'reasoning-delta', index: reasoningIdx, text: next.text }
        continue
      }

      if (next.type === 'text') {
        if (reasoningIdx !== undefined) {
          yield { type: 'block-end', index: reasoningIdx, block: { type: 'reasoning', text: reasoningBuf } }
          reasoningIdx = undefined
          reasoningBuf = ''
        }
        if (textIdx === undefined) {
          textIdx = nextBlockIdx++
          textBuf = ''
          yield { type: 'block-start', index: textIdx, blockType: 'text' }
        }
        textBuf += next.text
        yield { type: 'text-delta', index: textIdx, text: next.text }
        continue
      }

      yield* closeOpenContent()
      const slot = next.index
      let block = toolBlocks.get(slot)
      if (block === undefined) {
        block = {
          index: nextBlockIdx++,
          callId: next.id ?? `call_${String(slot)}`,
          name: '',
          args: '',
          announced: false,
        }
        toolBlocks.set(slot, block)
      }
      if (next.id !== undefined && next.id !== '') block.callId = next.id
      if (next.name !== undefined && next.name !== '') block.name = next.name
      block.args += next.argumentsDelta
      if (!block.announced) {
        // The name rides the first fragment; announcing before it would create an uncallable block.
        if (block.name === '') continue
        block.announced = true
        yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
        yield {
          type: 'tool-call-delta',
          index: block.index,
          id: ToolCallId(block.callId),
          name: block.name,
          argumentsDelta: block.args,
        }
      } else {
        yield {
          type: 'tool-call-delta',
          index: block.index,
          id: ToolCallId(block.callId),
          ...(block.name === '' ? {} : { name: block.name }),
          argumentsDelta: next.argumentsDelta,
        }
      }
    }
    await turn
    if (failure !== undefined) throw marvisLlmFailure(failure)

    yield* closeOpenContent()
    /**
     * Every announced call closes here, and a call whose name never arrived is still announced —
     * the gateway has already counted it as a call, so dropping it silently would let the loop
     * re-ask with a transcript that no longer matches.
     */
    let calledTools = false
    for (const block of toolBlocks.values()) {
      if (!block.announced && block.name !== '') {
        block.announced = true
        yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
        yield {
          type: 'tool-call-delta',
          index: block.index,
          id: ToolCallId(block.callId),
          name: block.name,
          argumentsDelta: block.args,
        }
      }
      if (!block.announced) continue
      calledTools = true
      yield {
        type: 'block-end',
        index: block.index,
        block: { type: 'tool-call', id: ToolCallId(block.callId), name: block.name, arguments: block.args },
      }
    }

    const used = finished?.usage
    if (used !== undefined) {
      const cached = used.cached
      yield {
        type: 'usage',
        usage: {
          // Counts are disjoint: cached input is reported separately, not inside the total.
          inputTokens: cached > 0 ? Math.max(0, used.input - cached) : used.input,
          outputTokens: used.output,
          ...(cached > 0 ? { cacheReadTokens: cached } : {}),
        },
      }
    }

    const ended = finished?.finishReason
    const kind: 'tool-calls' | 'max-tokens' | 'stop' = calledTools
      ? 'tool-calls'
      // `length` is the OpenAI word; `max_tokens` is what some gateways echo back.
      : ended === 'length' || ended === 'max_tokens' ? 'max-tokens' : 'stop'
    yield { type: 'finish', reason: { kind } }
  }

  /** Everything the picker shows for one model. */
  private describe(model: { id: string; name: string; contextWindow: number; efforts?: readonly string[]; vision?: boolean }): LlmResolvedModelInfo {
    const efforts = model.efforts ?? []
    return {
      provider: MARVIS_PROVIDER_ID,
      id: model.id,
      // The REAL model, not the slot: the service routes per account, and the slot name says
      // nothing about what actually answered.
      name: model.name,
      inputModalities: model.vision === true ? ['text', 'image'] : ['text'],
      defaultMaxTokens: MAX_OUTPUT_TOKENS,
      context: { contextWindow: model.contextWindow },
      ...(efforts.length === 0
        ? {}
        : {
          reasoning: {
            efforts: efforts.map(effort => ({
              id: ReasoningEffortId(effort),
              name: EFFORT_LABELS[effort] ?? effort,
            })),
            defaultEffort: ReasoningEffortId(efforts.includes('high') ? 'high' : efforts[0] ?? 'high'),
          },
        }),
    }
  }
}
