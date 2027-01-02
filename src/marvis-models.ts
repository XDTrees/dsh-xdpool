/**
 * The Marvis model catalogue.
 *
 * `model` on the wire is a SLOT name (`main-auto`), which the service routes to a real model per
 * account — and the real name comes back in the response's `model` field. So the display name is
 * the real model, and the id is the slot. Showing the slot name would tell a reader nothing about
 * what actually answered.
 *
 * Aligned with upstream `facron2004/magpie-marvis` (`src/context.mjs`, TABLE +
 * LEGACY_DISPLAY_ALIASES): the live slots below; the old 400-rejected `claude-*` / `gpt-5.4`
 * rows are gone. Old slot ids still resolve through {@link MARVIS_LEGACY_MODEL_IDS} so persisted
 * settings and old sessions keep their meaning (a disabled old id keeps disabling the slot that
 * replaced it).
 *
 * @module dsh-xdpool/marvis-models
 */

/** One catalogue row. */
export interface MarvisModel {
  /** The slot name to send as `model`. */
  id: string
  /** The real model this slot has been measured to serve. */
  name: string
  contextWindow: number
  /** The reasoning ladder this model accepts, when it reasons at all. */
  efforts?: readonly string[]
  vision?: boolean
  tools?: boolean
}

/**
 * The live models the account can use.
 *
 * The `auto` family (`main-auto`, `file-auto`, `computer-auto`, `browser-auto`) routes to the
 * same slot behaviour, so only `main-auto` is listed. The display name `auto` matches upstream;
 * it never claims a fixed model behind the routing slot.
 *
 * `HY-Vision-2.0-instruct` and `venus-vision-llm` publish a 32k window (no reasoning ladder);
 * `venus-vision-llm` also declares tools, while `HY-Vision-2.0-instruct` does not.
 *
 * 2027-01-02 probed once each through this channel: `deepseek-v4-flash-official` and
 * `deepseek-v4.1-flash-h20` both answered HTTP 200 with content and echoed their own slot
 * name as `servedModel`. The first one's upstream `servedModel` is `deepseek-v4-flash-official`
 * (a v4 id), so its display name deliberately says `V4 Flash` instead of `V4.1`.
 */
export const MARVIS_MODELS: readonly MarvisModel[] = [
  {
    id: 'main-auto',
    name: 'auto',
    contextWindow: 1_000_000,
    efforts: ['low', 'high', 'max'],
    vision: true,
    tools: true,
  },
  {
    id: 'deepseek-v4.1-flash-external',
    name: 'DeepSeek V4.1 Flash 1017',
    contextWindow: 1_000_000,
    efforts: ['low', 'high', 'max'],
    vision: true,
    tools: true,
  },
  {
    id: 'deepseek-v4-flash-volcengine',
    name: 'DeepSeek V4 Flash',
    contextWindow: 1_000_000,
    efforts: ['low', 'high', 'max'],
    vision: true,
    tools: true,
  },
  {
    id: 'deepseek-v4-flash-official',
    name: 'DeepSeek V4 Flash Official',
    contextWindow: 1_000_000,
    efforts: ['low', 'high', 'max'],
    vision: true,
    tools: true,
  },
  {
    id: 'deepseek-v4.1-flash-h20',
    name: 'DeepSeek V4.1 Flash H20',
    contextWindow: 1_000_000,
    efforts: ['low', 'high', 'max'],
    vision: true,
    tools: true,
  },
  {
    id: 'hy4',
    name: 'hy4',
    contextWindow: 1_000_000,
    efforts: ['low', 'high', 'max'],
    vision: true,
    tools: true,
  },
  {
    id: 'hy4-flash',
    name: 'hy4-flash',
    contextWindow: 1_000_000,
    efforts: ['low', 'high', 'max'],
    vision: true,
    tools: true,
  },
  {
    id: 'HY-Vision-2.0-instruct',
    name: 'HY-Vision-2.0-instruct',
    contextWindow: 32_000,
    vision: true,
  },
  {
    id: 'venus-vision-llm',
    name: 'qwen3-vision',
    contextWindow: 32_000,
    vision: true,
    tools: true,
  },
]

/**
 * Old slot / display ids from earlier catalogues → current live slot id.
 *
 * Kept deliberately smaller than old upstream's whole history: only the names that can still
 * appear in stored `marvisDisabledModels`, old sessions, or upstream's `LEGACY_DISPLAY_ALIASES`.
 * Removed 400 slots (`claude-sonnet-4-6`, `claude-opus-4-6`, `gpt-5.4`, …) are not mapped.
 */
export const MARVIS_LEGACY_MODEL_IDS: Readonly<Record<string, string>> = Object.freeze({
  'deepseek-v4-pro-202606': 'deepseek-v4.1-flash-external',
  'deepseek-v4-pro-external': 'deepseek-v4.1-flash-external',
  'deepseek-v4.1-flash-official': 'deepseek-v4.1-flash-external',
  'deepseek-v4-flash-ga-260731': 'deepseek-v4-flash-volcengine',
  'hy3-preview-agent': 'deepseek-v4-flash-volcengine',
  'hy3-preview-agent-real': 'hy4-flash',
  hy3: 'hy4-flash',
  'hunyuan-turbos-vision': 'HY-Vision-2.0-instruct',
})

/** Normalise a legacy slot / display id to its current live slot; unknown ids pass through. */
export function canonicalMarvisModelId(id: string): string {
  return MARVIS_LEGACY_MODEL_IDS[id] ?? id
}

/** The model a request falls back to. */
export const MARVIS_DEFAULT_MODEL = 'main-auto'

/** One entry by canonical or legacy id, or undefined. */
export function findMarvisModel(id: string): MarvisModel | undefined {
  const canonical = canonicalMarvisModelId(id)
  return MARVIS_MODELS.find(model => model.id === canonical)
}
