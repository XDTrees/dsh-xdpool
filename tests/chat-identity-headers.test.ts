/**
 * The client-identity headers on chat completions.
 *
 * These exist for one reason: the gateway attributes every
 * `/v2/chat/completions` to a client, and that attribution is what the user
 * sees in their billing console as the "使用端" column. The desktop app sends
 * `X-IDE-Type`/`X-IDE-Name`/`X-IDE-Version` and reads as "WorkBuddy"; without
 * them our requests attributed to nothing and the column showed "–" — which
 * read as broken billing even though every credit was deducted correctly.
 *
 * The regression this guards against is subtle, which is why the assertions are
 * on the exact header set rather than "some headers exist": the temptation when
 * refactoring is to fold these into the shared `chatHeaders()`, which would put
 * identity headers on the points-automation endpoints too — endpoints the
 * desktop app has never been shown to send them on. Both directions are wrong,
 * so both are pinned.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  WorkBuddyUpstreamClient,
  conversationIdentityOf,
  type WorkBuddyCredential,
} from '../src/upstream.ts'

/** A minimal credential; the headers under test do not depend on its details. */
function credential(): WorkBuddyCredential {
  return {
    accessToken: 'tok',
    refreshToken: 'ref',
    uid: 'u1',
    enterpriseId: 'e1',
    domain: 'd1',
  } as unknown as WorkBuddyCredential
}

/** A recording fetch that answers a chat with SSE and anything else with JSON. */
function recordingFetch() {
  const seen: { url: string; headers: Record<string, string> }[] = []
  const impl = async (url: unknown, init: RequestInit): Promise<Response> => {
    const target = String(url)
    seen.push({ url: target, headers: init.headers as Record<string, string> })
    // Chat completions stream; every other endpoint answers a JSON envelope.
    const isChat = target.includes('/v2/chat/completions')
    return new Response(isChat ? 'data: [DONE]\n\n' : '{"code":0,"data":[]}\n', {
      status: 200,
      headers: { 'Content-Type': isChat ? 'text/event-stream' : 'application/json' },
    })
  }
  return { seen, options: { fetchImpl: impl as unknown as typeof fetch } }
}

/** Every path in the client that POSTs a chat completion. */
function chatPaths(): { name: string; run: (client: WorkBuddyUpstreamClient) => Promise<unknown> }[] {
  return [
    { name: 'completeChat', run: (c) => c.completeChat(credential(), '{}') },
    { name: 'chatStream', run: (c) => c.chatStream(credential(), '{}') },
  ]
}

describe('chat completions carry the desktop client identity', () => {
  for (const path of chatPaths()) {
    it(`${path.name} sends the three X-IDE headers`, async () => {
      const { seen, options } = recordingFetch()
      const client = new WorkBuddyUpstreamClient(options)
      await path.run(client)
      expect(seen).toHaveLength(1)
      expect(seen[0].url).toContain('/v2/chat/completions')
      expect(seen[0].headers['X-IDE-Type']).toBe('WorkBuddy')
      expect(seen[0].headers['X-IDE-Name']).toBe('WorkBuddy')
      // The CN build's app version (`CLIENT_VERSIONS.workbuddy` in
      // opencode-workbuddy-auth@0.2.81). The credential above carries no global
      // domain, so this is the domestic spelling.
      expect(seen[0].headers['X-IDE-Version']).toBe('5.13.2')
    })

    it(`${path.name} keeps the shared auth and product headers alongside them`, async () => {
      const { seen, options } = recordingFetch()
      const client = new WorkBuddyUpstreamClient(options)
      await path.run(client)
      // The identity headers must not have REPLACED the auth contract.
      expect(seen[0].headers['Authorization']).toBe('Bearer tok')
      expect(seen[0].headers['X-Product']).toBe('SaaS')
      expect(seen[0].headers['X-User-Id']).toBe('u1')
    })
  }
})

/**
 * The conversation-identity triple the channel check demands.
 *
 * `www.workbuddy.ai` rejects a chat completion missing ANY of `X-Conversation-ID`,
 * `X-Conversation-Request-ID` or `X-Conversation-Message-ID` with business code
 * 11128. This was verified by elimination against live credentials, which is why
 * the assertions below pin all three by name rather than "some session headers".
 *
 * The stable/per-request split is pinned too: the upstream reads the triple as
 * one session, so regenerating the stable half per request would look like a new
 * conversation on every turn, while reusing the per-request half would look like
 * a duplicate submission.
 */
describe('chat completions carry the conversation identity the channel check wants', () => {
  // CN (`credential()` above has non-global domain) follows the v1.31.3 contract,
  // which does NOT send `acp-connection-id`; global keeps its own triple below.
  const STABLE = ['X-Conversation-ID', 'X-Conversation-Request-ID'] as const
  const PER_REQUEST = ['X-Conversation-Message-ID', 'X-Request-ID'] as const

  for (const path of chatPaths()) {
    it(`${path.name} sends all three stable conversation ids`, async () => {
      const { seen, options } = recordingFetch()
      const client = new WorkBuddyUpstreamClient(options)
      await path.run(client)
      for (const header of STABLE) {
        const value = seen[0].headers[header]
        expect(value, header).toBeTypeOf('string')
        expect(value, header).not.toBe('')
      }
      expect(seen[0].headers['X-Conversation-Message-ID']).toBeTypeOf('string')
    })

    it(`${path.name} keeps the stable ids stable across calls in one conversation`, async () => {
      const { seen, options } = recordingFetch()
      const client = new WorkBuddyUpstreamClient(options)
      // Same conversation key on both calls: what `conversationKeyOf` produces
      // for two turns of one chat.
      await client.chatStream(credential(), '{}', undefined, 'same-conversation')
      await client.chatStream(credential(), '{}', undefined, 'same-conversation')
      for (const header of STABLE) {
        expect(seen[1].headers[header], header).toBe(seen[0].headers[header])
      }
    })

    it(`${path.name} mints a fresh message and request id every call`, async () => {
      const { seen, options } = recordingFetch()
      const client = new WorkBuddyUpstreamClient(options)
      await client.chatStream(credential(), '{}', undefined, 'same-conversation')
      await client.chatStream(credential(), '{}', undefined, 'same-conversation')
      for (const header of PER_REQUEST) {
        expect(seen[1].headers[header], header).not.toBe(seen[0].headers[header])
      }
    })

    it(`${path.name} gives different conversations different identities`, async () => {
      const { seen, options } = recordingFetch()
      const client = new WorkBuddyUpstreamClient(options)
      await client.chatStream(credential(), '{}', undefined, 'conversation-a')
      await client.chatStream(credential(), '{}', undefined, 'conversation-b')
      expect(seen[1].headers['X-Conversation-ID']).not.toBe(seen[0].headers['X-Conversation-ID'])
    })

    it(`${path.name} still sends an identity when the caller has no key`, async () => {
      // A one-shot compaction can run outside any conversation. Presence is all
      // the gateway checks, so falling back to a random seed is safe — and much
      // safer than omitting the headers and eating a 11128.
      const { seen, options } = recordingFetch()
      const client = new WorkBuddyUpstreamClient(options)
      await client.chatStream(credential(), '{}')
      expect(seen[0].headers['X-Conversation-ID']).toBeTypeOf('string')
      expect(seen[0].headers['X-Conversation-ID']).not.toBe('')
    })
  }

  it('the desktop chat-conversation headers ride along', async () => {
    const { seen, options } = recordingFetch()
    const client = new WorkBuddyUpstreamClient(options)
    await client.chatStream(credential(), '{}')
    expect(seen[0].headers['X-Agent-Intent']).toBe('craft')
    expect(seen[0].headers['X-Agent-Purpose']).toBe('conversation')
    expect(seen[0].headers['X-Private-Data']).toBe('true')
    // Locked v1.31.3 CN contract: no X-CodeBuddy-Request or acp-connection-id.
    expect(seen[0].headers['x-codebuddy-request']).toBeUndefined()
    expect(seen[0].headers['acp-connection-id']).toBeUndefined()
    expect(seen[0].headers['X-Client-Product']).toBe('WorkBuddy')
    expect(seen[0].headers['X-Stainless-Package-Version']).toBe('7.39.0')
    expect(seen[0].headers['X-Auth-Method']).toBe('bearer')
  })

  it('global chat keeps its own verified triple and x-codebuddy-request', async () => {
    const { seen, options } = recordingFetch()
    const client = new WorkBuddyUpstreamClient(options)
    const globalCred = { ...credential(), domain: 'www.workbuddy.ai' } as WorkBuddyCredential
    await client.chatStream(globalCred, '{}', undefined, 'global-conv')
    const h = seen[0].headers
    expect(h['User-Agent']).toBe('WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0')
    expect(h['X-IDE-Version']).toBe('5.12.5')
    expect(h['acp-connection-id']).toBeTruthy()
    expect(h['x-codebuddy-request']).toBe('1')
    expect(h['X-Stainless-Package-Version']).toBeUndefined()
    expect(h['Origin']).toBeUndefined()
    expect(h['Referer']).toBeUndefined()
  })
})

describe('conversationIdentityOf derives rather than stores', () => {
  it('is deterministic for one key and distinct across keys', () => {
    const a = conversationIdentityOf('abc')
    const b = conversationIdentityOf('abc')
    const c = conversationIdentityOf('abd')
    expect(a).toEqual(b)
    expect(a.conversationId).not.toBe(c.conversationId)
    expect(a.conversationRequestId).not.toBe(a.conversationId)
    expect(a.acpConnectionId).not.toBe(a.conversationRequestId)
  })

  it('shapes the ids like UUIDs so downstream parsers keep working', () => {
    const { conversationId } = conversationIdentityOf('abc')
    expect(conversationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  })

  it('accepts a missing key by seeding randomly, and says so per call', () => {
    const first = conversationIdentityOf(undefined)
    const second = conversationIdentityOf(undefined)
    // Different seeds, so different ids: two one-shot calls are two sessions.
    expect(first.conversationId).not.toBe(second.conversationId)
  })
})

describe('non-chat endpoints stay free of identity headers', () => {
  it('the points-automation task list does not claim to be the desktop app', async () => {
    const { seen, options } = recordingFetch()
    const client = new WorkBuddyUpstreamClient(options)
    await client.listTasks(credential())
    expect(seen).toHaveLength(1)
    expect(seen[0].url).not.toContain('/v2/chat/completions')
    expect(seen[0].headers['X-IDE-Type']).toBeUndefined()
    expect(seen[0].headers['X-IDE-Name']).toBeUndefined()
  })

  it('openConversation keeps sending its own identity headers', async () => {
    // The automation's conversation opener predates this fix and already sent
    // the three headers inline. It now shares the same constant, so pinning it
    // here catches one path drifting from the other.
    const { seen, options } = recordingFetch()
    const client = new WorkBuddyUpstreamClient(options)
    const opened = await client.openConversation(credential())
    // openConversation tolerates a stream that ends immediately.
    expect(seen).toHaveLength(1)
    expect(seen[0].headers['X-IDE-Type']).toBe('WorkBuddy')
    expect(opened === undefined || typeof opened === 'object').toBe(true)
  })
})

/**
 * Client-identity headers and 11128 phrase sanitization in the vendored TS source
 * (`vendor/channel-pack/src/buddy-adapter.ts`, BuddyAdapter class scope), aligned
 * phrase-for-phrase with `src/upstream.ts` BANNED_SYSTEM_PHRASES.
 */
describe('vendored TS BuddyAdapter carries chat client identity + 11128 phrase cleaning', () => {
  const buddyTs = readFileSync(new URL('../vendor/channel-pack/src/buddy-adapter.ts', import.meta.url), 'utf8')
  const classStart = buddyTs.indexOf('export class BuddyAdapter')
  const classEnd = buddyTs.indexOf('\nfunction isCredentialExpired(', classStart)
  const buddyClass = buddyTs.slice(classStart, classEnd > classStart ? classEnd : undefined)

  it('sets X-Conversation-ID / Request-ID / Message-ID headers on chat requests', () => {
    expect(classStart).toBeGreaterThan(-1)
    expect(buddyClass).toContain("headers.set('X-Conversation-ID', ")
    expect(buddyClass).toContain("headers.set('X-Conversation-Request-ID', ")
    expect(buddyClass).toContain("headers.set('X-Conversation-Message-ID', ")
  })

  it('converts developer messages to system before prepending options.system', () => {
    const serialized = buddyClass.indexOf('serializeMessages(options.messages, imageUrls)')
    expect(serialized).toBeGreaterThan(-1)
    const prepended = buddyClass.indexOf("messages.unshift({ role: 'system', content: options.system })", serialized)
    expect(prepended).toBeGreaterThan(serialized)
    const window = buddyClass.slice(serialized, prepended + 200)
    expect(window).toContain("if (message.role === 'developer') message.role = 'system'")
  })

  it('rewrites message roles in place via for-loop without reordering or dropping messages', () => {
    const prepended = buddyClass.indexOf("messages.unshift({ role: 'system', content: options.system })")
    expect(prepended).toBeGreaterThan(-1)
    const around = buddyClass.slice(Math.max(0, prepended - 500), prepended + 200)
    expect(around).toContain('for (const message of messages)')
    expect(around).not.toMatch(/messages\.(filter|sort|splice|reverse)\(/u)
  })

  it('applies exact same 6 BANNED_SYSTEM_PHRASES rules as src/upstream.ts on non-assistant text before body construction', () => {
    const rules: Array<readonly [RegExp, string]> = [
  [/powered by DeepSeek Harness/gi, "running on DeepSeek Harness"],
  [/DeepSeek Harness Web GUI/gi, "DeepSeek Harness web interface"],
  [/Relative paths resolve from the workspace root/gi, "Relative paths are resolved against the workspace root"],
  [/You are a coding agent running in the Codex CLI, a terminal-based coding assistant/gi, "You are a coding agent running in this environment, a terminal-based coding assistant"],
  [/You are a coding agent running in the Codex CLI/gi, "You are a coding agent running in this environment"],
  [/Codex CLI is an open source project led by OpenAI/gi, "This coding agent is an open source project"],
    ]
    expect(rules).toHaveLength(6)

    const prepended = buddyClass.indexOf("messages.unshift({ role: 'system', content: options.system })")
    const bodyObj = buddyClass.indexOf('const bodyObj', prepended)
    expect(bodyObj).toBeGreaterThan(prepended)
    const window = buddyClass.slice(prepended, bodyObj)
    expect(window).toContain("message.role === 'assistant'")
    expect(window).toContain('for (const message of messages)')

    for (const [pattern, replacement] of rules) {
      const call = `.replace(${String(pattern)}, '${replacement}')`
      expect(window, `expected buddy-adapter.ts window to contain ${call}`).toContain(call)
    }
  })
})
