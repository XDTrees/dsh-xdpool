/**
 * Pure free-lane model id classification and capability table.
 * Zero Node/network imports so browser code can read `knownCapabilities` / `isFreeLane`
 * without pulling `free-catalog.ts` -> `free-upstream.ts` into the client program.
 */
import { baseModelId } from './base-model-id.ts'

/** Ids that are free-tier without carrying the `-free` suffix. */
const ALWAYS_FREE = new Set(['union-alpha', 'space-bunny-free'])

interface CapabilityEntry {
  match: RegExp
  vision: boolean
  reasoning: boolean
  contextWindow: number
  maxOutput: number
  canDisableThinking?: boolean
}

/**
 * Local capability baseline.
 *
 * `contextWindow`/`maxOutput` are the published capacities; `vision` is what this
 * lane actually accepted under a direct image-input probe, not what a model card
 * claims.
 */
const CAPABILITIES: readonly CapabilityEntry[] = [
  { match: /^mimo.*v2\.6/u, vision: true, reasoning: true, contextWindow: 1_048_576, maxOutput: 131_072, canDisableThinking: false },
  { match: /^mimo.*v2\.5/u, vision: true, reasoning: true, contextWindow: 1_048_576, maxOutput: 131_072, canDisableThinking: false },
  { match: /^mimo/u, vision: true, reasoning: true, contextWindow: 262_144, maxOutput: 131_072 },
  { match: /^muse.?spark/u, vision: true, reasoning: true, contextWindow: 1_048_576, maxOutput: 131_072 },
  { match: /^nemotron/u, vision: false, reasoning: true, contextWindow: 128_000, maxOutput: 32_768 },
  { match: /^ling/u, vision: false, reasoning: true, contextWindow: 128_000, maxOutput: 32_768 },
  { match: /^space.?bunny/u, vision: true, reasoning: true, contextWindow: 262_144, maxOutput: 65_536 },
  { match: /^union/u, vision: true, reasoning: false, contextWindow: 262_144, maxOutput: 131_072 },
  { match: /^deepseek/u, vision: false, reasoning: true, contextWindow: 128_000, maxOutput: 64_000 },
  { match: /^jev/u, vision: false, reasoning: false, contextWindow: 32_768, maxOutput: 4_096 },
]

/** Is this id on the免密 lane? The listing mixes paid and free; only these answer. */
export function isFreeLane(modelId: string): boolean {
  const base = baseModelId(modelId)
  if (ALWAYS_FREE.has(base)) return true
  return /(?:^|[-_])free(?:$|[-_.])/u.test(base)
}

/** What a matched {@link CapabilityEntry} publishes. */
export interface KnownCapability {
  vision: boolean
  reasoning: boolean
  contextWindow: number
  maxOutput: number
  canDisableThinking: boolean
}

/**
 * The measured figures for an id the table covers, or `undefined` when it covers
 * none.
 *
 * Split out from {@link capabilitiesFor} because that one must ALWAYS answer: the
 * lane needs a serving contract for every id it lists, and a guessed window beats
 * no window there. A caller that would be *printing* the number to a user must
 * use this one instead — "the table has never heard of this model" and "this
 * model has a 128K window" are different claims, and only this function keeps
 * them apart.
 */
export function knownCapabilities(modelId: string): KnownCapability | undefined {
  const base = baseModelId(modelId)
  for (const entry of CAPABILITIES) {
    if (entry.match.test(base)) {
      return {
        vision: entry.vision,
        reasoning: entry.reasoning,
        contextWindow: entry.contextWindow,
        maxOutput: entry.maxOutput,
        canDisableThinking: entry.canDisableThinking !== false,
      }
    }
  }
  return undefined
}
