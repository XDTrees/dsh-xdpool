/**
 * uskey backend selection and the cross-platform external signer.
 *
 * The plugin must never mint a ticket it is not entitled to. There are exactly three sources:
 *
 *   - `native`   — the official Windows Beacon SDK (only where the PE binaries can load);
 *   - `external` — an operator-supplied signer at `MARVIS_USKEY_URL` (any platform);
 *   - `local`    — the existing explicit experimental random placeholder.
 *
 * `auto` prefers native, then external, and otherwise fails closed. It does not silently fall
 * back to `local`, and neither `native` nor `external` retries with a different source after an
 * upstream rejection.
 *
 * @module dsh-xdpool/marvis-uskkey-backends
 */

export type MarvisUskeyMode = 'auto' | 'native' | 'local' | 'external'

export type MarvisUskeySource = 'native' | 'external' | 'local'

/** One backend decision, without touching the network. */
export interface MarvisUskeyBackendChoice {
  source: MarvisUskeySource | null
  reason: string
}

/** A ticket returned by the external signer. */
export interface MarvisExternalUskey {
  uskey: string
  /** Optional: the signer may know the device qimei36; the ext carries it when present. */
  qimei36?: string
}

/** The external signer is configured but did not produce a usable ticket. */
export class MarvisExternalUskeyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MarvisExternalUskeyError'
  }
}

/** Safe display form: never echo credentials or query tokens from the signer URL. */
function displaySigner(raw: string): string {
  try {
    const parsed = new URL(raw)
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`
  } catch {
    return '已配置的外部签名服务'
  }
}

export interface MarvisUskeyBackendInput {
  mode: MarvisUskeyMode
  nativeAvailable: boolean
  nativeReason: string
  externalUrl: string
}

/**
 * Pick what would sign this request.
 *
 * Pure and synchronous: callers can ask for diagnostics without loading a SDK or opening a
 * socket. `nativeAvailable` is the caller's fact (it already owns the platform gate).
 */
export function chooseMarvisUskeyBackend(input: MarvisUskeyBackendInput): MarvisUskeyBackendChoice {
  const { mode, nativeAvailable, nativeReason, externalUrl } = input
  if (mode === 'local') {
    return { source: 'local', reason: 'local 模式（实验性）：只使用本地生成，不加载原生组件' }
  }
  if (mode === 'native') {
    return nativeAvailable
      ? { source: 'native', reason: '原生组件可用' }
      : { source: null, reason: nativeReason }
  }
  if (mode === 'external') {
    return externalUrl === ''
      ? { source: null, reason: '未配置 MARVIS_USKEY_URL，external 模式没有可用的签名服务' }
      : { source: 'external', reason: `使用外部签名服务（${displaySigner(externalUrl)}）` }
  }
  if (nativeAvailable) {
    return { source: 'native', reason: '原生组件可用' }
  }
  if (externalUrl !== '') {
    return {
      source: 'external',
      reason: `原生组件不可用（${nativeReason}）；使用外部签名服务（${displaySigner(externalUrl)}）`,
    }
  }
  return {
    source: null,
    reason: `auto 模式：原生组件不可用（${nativeReason}）；也未配置 MARVIS_USKEY_URL 外部签名服务；`
      + 'auto 不会自动改用未经验证的 local（实验性）',
  }
}

/** Only http(s) endpoints are acceptable; anything else is a configuration error. */
function signerUrl(raw: string): URL {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new MarvisExternalUskeyError('MARVIS_USKEY_URL 不是合法地址')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new MarvisExternalUskeyError(`MARVIS_USKEY_URL 只支持 http/https：${parsed.protocol}`)
  }
  return parsed
}

/** Parse the signer's answer: `{uskey}` / `{data:{uskey}}` or a bare ticket. */
function ticketFromBody(text: string): MarvisExternalUskey {
  const trimmed = text.trim()
  if (trimmed === '') throw new MarvisExternalUskeyError('外部签名服务返回了空响应')
  if (trimmed.startsWith('{')) {
    let json: unknown
    try {
      json = JSON.parse(trimmed)
    } catch {
      throw new MarvisExternalUskeyError('外部签名服务返回的 JSON 无法解析')
    }
    const record = json as Record<string, unknown>
    const data = record['data']
    const nested = data !== null && typeof data === 'object' && !Array.isArray(data)
      ? data as Record<string, unknown>
      : undefined
    const rawTicket = record['uskey'] ?? nested?.['uskey']
    const rawQimei = record['qimei36'] ?? nested?.['qimei36']
    const uskey = typeof rawTicket === 'string' ? rawTicket.trim() : ''
    if (uskey === '') throw new MarvisExternalUskeyError('外部签名服务没有返回 uskey')
    const qimei36 = typeof rawQimei === 'string' ? rawQimei.trim() : ''
    return { uskey, ...(qimei36 === '' ? {} : { qimei36 }) }
  }
  return { uskey: trimmed }
}

export interface MarvisExternalSignInput {
  url: string
  busInfo: string
  identity: { guid: string; openid?: string; loginType?: string }
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

/**
 * Ask the external signer for one ticket.
 *
 * The request shape matches the community `uskey-server` convention:
 * `{busid, businfo, common:{guid, login_openid, login_type}}` → `{uskey}`.
 * Every call is a fresh ticket for one busInfo; nothing is cached or replayed.
 */
export async function signWithExternalUskey(input: MarvisExternalSignInput): Promise<MarvisExternalUskey> {
  const endpoint = signerUrl(input.url)
  const fetchImpl = input.fetchImpl ?? fetch
  const body = JSON.stringify({
    busid: 'marvis',
    businfo: input.busInfo,
    common: {
      guid: input.identity.guid,
      login_openid: input.identity.openid ?? '',
      login_type: input.identity.loginType ?? '6',
    },
  })
  let response: Response
  try {
    response = await fetchImpl(endpoint.href, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: AbortSignal.timeout(input.timeoutMs ?? 20_000),
    })
  } catch (error: unknown) {
    throw new MarvisExternalUskeyError(
      `外部签名服务请求失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const text = await response.text()
  if (!response.ok) {
    // Do not echo the response body: a misconfigured endpoint can reflect request material.
    throw new MarvisExternalUskeyError(`外部签名服务返回 HTTP ${String(response.status)}`)
  }
  const ticket = ticketFromBody(text)
  if (ticket.uskey.length < 64 || ticket.uskey.length > 4096) {
    throw new MarvisExternalUskeyError(
      `外部签名服务返回的 uskey 长度异常（${String(ticket.uskey.length)} 字符，期望 64–4096）`,
    )
  }
  return ticket
}
