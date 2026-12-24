/**
 * Read-only probe for the CodeArts / Qoder / Qoder-CN Web surface.
 *
 * WHY THIS EXISTS
 *
 * The plan is to move these three channels onto the upstream methods that
 * `dsh-providers-hub` already ships (`src/codearts-*`, `src/qoder-*`). That work
 * needs real request bodies reviewed first, so this round only builds the link:
 * generate random test data, drive the plugin's own Web routes, and assert the
 * envelopes and status codes without spending a single upstream request.
 *
 * SAFETY
 *
 * - GET/POST only against routes that read local state (`/dsh-xdpool/channels`,
 *   pack RPC `provider.status` / `account.list`). Nothing is written, nothing is
 *   claimed, no model is called.
 * - The access token is read from `XDPOOL_TOKEN` and never printed. Every line
 *   that leaves this process goes through `redact()`, which also strips
 *   `token=` pairs from any URL it happens to echo.
 * - Random ids are only used for negative probes (an unknown provider id); they
 *   never name a real account.
 *
 * USAGE
 *
 *   XDPOOL_BASE_URL=http://127.0.0.1:3080 XDPOOL_TOKEN=… \
 *     node tools/probe-channel-web.mjs
 *
 * Exit code 0 only when every case passed.
 */

export const PROVIDERS = Object.freeze(['codearts', 'qoder', 'qodercn'])

/** A random, obviously-fake provider id for negative cases. */
export function randomId(prefix = 'zz-probe') {
  const bytes = new Uint8Array(6)
  crypto.getRandomValues(bytes)
  return `${prefix}-${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`
}

/** The pack's JSON-RPC envelope, exactly as the card sends it. */
export function rpcEnvelope(method, payload, rpcId = randomId('probe')) {
  return {
    type: 'client-request',
    rpcId,
    method: 'channel-pack',
    payload: { method, payload },
  }
}

/** Strip anything that looks like the access token before printing. */
export function redact(text) {
  return String(text)
    .replace(/([?&]token=)[^&\s"']+/giu, '$1[redacted]')
    .replace(/\b(token|authorization|cookie)\s*[:=]\s*\S+/giu, '$1=[redacted]')
    .slice(0, 300)
}

/** Unwrap `{type:'server-response', rpcId, result:{ok, value, error}}`. */
export function unwrap(body) {
  if (body !== null && typeof body === 'object' && 'result' in body) return body.result
  return body
}

/** A one-line, value-free description of an RPC result. */
export function describeResult(result) {
  if (result === null || typeof result !== 'object') return 'no-result'
  if (result.ok !== true) return `error:${String(result.error?.code ?? 'unknown')}`
  const value = result.value
  if (Array.isArray(value)) return `ok:array(${String(value.length)})`
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort()
    return `ok:object(${keys.join(',')})`
  }
  return `ok:${typeof value}`
}

export async function login(baseUrl, token, fetchImpl = fetch) {
  if (token === '') throw new Error('XDPOOL_TOKEN is empty')
  const response = await fetchImpl(`${baseUrl}/?token=${encodeURIComponent(token)}`, { redirect: 'manual' })
  const cookie = (response.headers.getSetCookie?.() ?? []).map(entry => entry.split(';')[0]).filter(Boolean).join('; ')
  if (cookie === '') throw new Error(`login did not set a session cookie (http ${String(response.status)})`)
  return cookie
}

async function getJson(baseUrl, path, cookie, fetchImpl) {
  const response = await fetchImpl(`${baseUrl}${path}`, { headers: { accept: 'application/json', cookie } })
  const body = await response.json().catch(() => undefined)
  return { status: response.status, body }
}

async function callRpc(baseUrl, cookie, method, payload, fetchImpl) {
  const response = await fetchImpl(`${baseUrl}/api/channel-pack`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(rpcEnvelope(method, payload)),
  })
  const body = await response.json().catch(() => undefined)
  return { status: response.status, body, result: unwrap(body) }
}

/** Run every case; returns `{name, ok, detail}` rows. */
export async function runProbe(options) {
  const {
    baseUrl = 'http://127.0.0.1:3080',
    token = process.env['XDPOOL_TOKEN'] ?? '',
    fetchImpl = fetch,
    log = () => {},
  } = options ?? {}

  const rows = []
  const record = (name, ok, detail) => {
    rows.push({ name, ok, detail })
    log(`${ok ? 'PASS' : 'FAIL'} ${name} — ${detail}`)
  }

  const cookie = await login(baseUrl, token, fetchImpl)

  /* 1. The roster must know all three channels, and the pack must be mounted. */
  const channels = await getJson(baseUrl, '/dsh-xdpool/channels', cookie, fetchImpl)
  const ids = Array.isArray(channels.body?.channels) ? channels.body.channels.map(row => row?.id) : []
  record(
    'channels.roster',
    channels.status === 200 && channels.body?.state === 'ready'
      && PROVIDERS.every(id => ids.includes(id)),
    `http=${String(channels.status)} state=${String(channels.body?.state)} ids=${PROVIDERS.filter(id => ids.includes(id)).join(',')}`,
  )

  /* 2. provider.status: one answer for all three, read from the local store. */
  const statuses = await callRpc(baseUrl, cookie, 'provider.status', { providers: [...PROVIDERS] }, fetchImpl)
  record(
    'rpc.provider.status',
    statuses.status === 200
      && statuses.result?.ok === true
      && statuses.result?.value?.statuses !== null
      && typeof statuses.result?.value?.statuses === 'object',
    `http=${String(statuses.status)} ${describeResult(statuses.result)}`,
  )

  /* 3. account.list per channel: shape only, never the rows themselves. */
  for (const provider of PROVIDERS) {
    const answer = await callRpc(baseUrl, cookie, 'account.list', { provider }, fetchImpl)
    const accounts = answer.result?.value?.accounts
    record(
      `rpc.account.list:${provider}`,
      answer.status === 200 && answer.result?.ok === true && Array.isArray(accounts),
      `http=${String(answer.status)} accounts=${Array.isArray(accounts) ? String(accounts.length) : 'n/a'}`,
    )
  }

  /* 4. Random negative: an unknown provider must be ignored, not crash the route. */
  const unknown = randomId()
  const unknownAnswer = await callRpc(baseUrl, cookie, 'provider.status', { providers: [unknown] }, fetchImpl)
  record(
    'rpc.provider.status:unknown-provider',
    unknownAnswer.status === 200 && unknownAnswer.result?.ok === true,
    `http=${String(unknownAnswer.status)} ${describeResult(unknownAnswer.result)}`,
  )

  /* 5. Malformed envelope: the pack answers a structured refusal, not a 500. */
  const malformed = await fetchImpl(`${baseUrl}/api/channel-pack`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ type: 'not-a-client-request' }),
  })
  const malformedBody = await malformed.json().catch(() => undefined)
  const malformedResult = unwrap(malformedBody)
  record(
    'rpc.bad-envelope',
    malformed.status === 200 && malformedResult?.ok === false
      && malformedResult?.error?.code === 'gateway/bad-request',
    `http=${String(malformed.status)} ${describeResult(malformedResult)}`,
  )

  /* 6. GET on the POST-only route must not be accepted. */
  const wrongMethod = await fetchImpl(`${baseUrl}/api/channel-pack`, { headers: { cookie } })
  record(
    'rpc.get-not-allowed',
    wrongMethod.status === 404 || wrongMethod.status === 405,
    `http=${String(wrongMethod.status)}`,
  )

  return rows
}

if (import.meta.url === `file://${process.argv[1]?.replaceAll('\\', '/')}` || process.argv[1]?.endsWith('probe-channel-web.mjs')) {
  const rows = await runProbe({ log: line => console.log(redact(line)) })
  const failed = rows.filter(row => !row.ok)
  console.log(redact(`\n${String(rows.length - failed.length)}/${String(rows.length)} passed; wrote nothing (read-only)`))
  process.exit(failed.length === 0 ? 0 : 1)
}
