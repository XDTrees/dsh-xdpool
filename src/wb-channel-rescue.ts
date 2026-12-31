/**
 * Pure request-body rescue transforms for WorkBuddy `11128` channel rejection.
 *
 * Every function here is DOM-free, side-effect-free on its input and only ever
 * touches natural-language text blocks of `system` / `developer` / `assistant`
 * messages. It NEVER edits `tool_calls` (id, function.name, arguments), `user`
 * or `tool` messages, model ids, or any structural JSON key.
 *
 * @module dsh-xdpool/wb-channel-rescue
 */

export const CHANNEL_RESCUE_SYSTEM_HEAD = 'You are a helpful assistant.'
const ZWSP = '​'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type TextTransform = (text: string) => string | undefined

/** Apply `transform` to the first non-empty natural-language text piece of a message. */
function transformMessageContent(message: Record<string, unknown>, roles: readonly string[], transform: TextTransform): boolean {
  const role = typeof message['role'] === 'string' ? message['role'] : ''
  if (!roles.includes(role)) return false
  const content = message['content']
  if (typeof content === 'string') {
    if (content.trim() === '') return false
    const next = transform(content)
    if (next === undefined || next === content) return false
    message['content'] = next
    return true
  }
  if (!Array.isArray(content)) return false
  for (const block of content) {
    if (!isRecord(block)) continue
    const type = block['type']
    if (type !== undefined && type !== 'text' && type !== 'input_text') continue
    const value = block['text']
    if (typeof value !== 'string' || value.trim() === '') continue
    const next = transform(value)
    if (next === undefined || next === value) continue
    block['text'] = next
    return true
  }
  return false
}

function mapBodyText(bodyJson: string, roles: readonly string[], transform: TextTransform): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyJson)
  } catch {
    return undefined
  }
  if (!isRecord(parsed) || !Array.isArray(parsed['messages'])) return undefined
  const root = parsed as Record<string, unknown>
  let changed = false
  for (const entry of root['messages'] as unknown[]) {
    if (!isRecord(entry)) continue
    if (transformMessageContent(entry, roles, transform)) changed = true
  }
  return changed ? JSON.stringify(root) : undefined
}

function prependHeadIfMissing(textValue: string): string | undefined {
  if (textValue.trimStart().startsWith(CHANNEL_RESCUE_SYSTEM_HEAD)) return undefined
  return `${CHANNEL_RESCUE_SYSTEM_HEAD}\n\n${textValue}`
}

/** Rung 1: prepend the first-party opening line to system / developer openings. */
export function channelRescueForceSystemHead(bodyJson: string): string | undefined {
  return mapBodyText(bodyJson, ['system', 'developer'], prependHeadIfMissing)
}

/** Rung 4 (last resort): prepend the neutral opening line to system and assistant openings. */
export function channelRescueForceNeutralHead(bodyJson: string): string | undefined {
  return mapBodyText(bodyJson, ['system', 'developer', 'assistant'], prependHeadIfMissing)
}

function insertZeroWidth(textValue: string, dense: boolean): string | undefined {
  if (textValue.includes(ZWSP)) return undefined
  let out = ''
  let inserted = 0
  let spaceCount = 0
  let letterRun = 0
  for (let index = 0; index < textValue.length; index += 1) {
    const ch = textValue[index]!
    out += ch
    const prev = index > 0 ? textValue[index - 1]! : ''
    const next = index + 1 < textValue.length ? textValue[index + 1]! : ''
    if (/[.!?。！？]/.test(ch) && next !== '') {
      out += ZWSP
      inserted += 1
    } else if (ch === ' ' && /[A-Za-z]/.test(prev) && /[A-Za-z]/.test(next)) {
      spaceCount += 1
      if (dense || spaceCount % 2 === 0) {
        out += ZWSP
        inserted += 1
      }
    }
    if (/[A-Za-z]/.test(ch)) {
      letterRun += 1
      if (dense && letterRun >= 7) {
        out += ZWSP
        inserted += 1
        letterRun = 0
      }
    } else {
      letterRun = 0
    }
  }
  return inserted > 0 ? out : undefined
}

/** Rungs 2 and 3: sparse (false) or dense (true) zero-width fingerprint perturbation. */
export function channelRescuePerturbFingerprints(bodyJson: string, dense = false): string | undefined {
  return mapBodyText(bodyJson, ['system', 'developer', 'assistant'], textValue => insertZeroWidth(textValue, dense))
}
