/**
 * Native `node:http` / `node:https` Fetch implementation.
 *
 * Avoids Node 24.x bundled Undici `Parser.finish assert(!this.paused)` crashes
 * inside Electron / DSH desktop hosts across outbound plugin requests (status,
 * credits, quotas, streaming chat, etc.) while staying transparent to unit test
 * fetch mocks when running outside Electron.
 *
 * @module dsh-xdpool/safe-fetch
 */
import { createWriteStream, mkdirSync, rmSync } from 'node:fs'
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { dirname } from 'node:path'
import type { Readable } from 'node:stream'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'

const origGlobalFetch: typeof globalThis.fetch | undefined = globalThis.fetch

export interface NativeHttpOptions {
  method?: string
  headers?: Record<string, string>
  body?: string | Buffer
  timeoutMs?: number
  maxRedirects?: number
  maxBytes?: number
}

export interface NativeHttpResult {
  ok: boolean
  status: number
  headers: IncomingHttpHeaders
  text: string
}

export interface NativeDownloadOptions {
  headers?: Record<string, string>
  timeoutMs?: number
  maxRedirects?: number
  hasher?: { update(chunk: Buffer): unknown }
  onProgress?: (received: number, totalBytes: number) => void
}

export interface NativeDownloadResult {
  ok: boolean
  status: number
  bytes: number
  totalBytes?: number
  headers: IncomingHttpHeaders
}

/**
 * Spec-compatible Fetch backed 100% by Node's native `node:http` / `node:https`.
 *
 * Outside Electron, if a test runner replaced `globalThis.fetch`, delegates to the
 * test mock so existing unit test suites continue working unchanged.
 */
export async function safeFetch(
  input: string | URL | Request,
  init: RequestInit = {},
): Promise<Response> {
  if (
    process.versions['electron'] === undefined
    && typeof globalThis.fetch === 'function'
    && globalThis.fetch !== origGlobalFetch
    && globalThis.fetch !== (safeFetch as unknown as typeof globalThis.fetch)
  ) {
    return await globalThis.fetch(input, init)
  }

  const isReqObj = typeof Request !== 'undefined' && input instanceof Request
  const rawUrl = isReqObj ? input.url : input instanceof URL ? input.toString() : String(input)
  const method = String(init.method ?? (isReqObj ? input.method : 'GET')).toUpperCase()
  const redirectMode: NonNullable<RequestInit['redirect']> = init.redirect ?? (isReqObj ? input.redirect : 'follow')
  const signal: AbortSignal | undefined = init.signal ?? (isReqObj ? input.signal : undefined)

  if (signal?.aborted) {
    throw (signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted.', 'AbortError'))
  }

  const hdrObj: Record<string, string> = {}
  const ingestHeaders = (src: RequestInit['headers'] | Headers | undefined | null): void => {
    if (src === undefined || src === null) return
    if (src instanceof Headers) {
      src.forEach((v, k) => {
        hdrObj[k.toLowerCase()] = v
      })
      return
    }
    if (Array.isArray(src)) {
      for (const pair of src) {
        const k = pair[0]
        const v = pair[1]
        if (k !== undefined && v !== undefined) hdrObj[String(k).toLowerCase()] = String(v)
      }
      return
    }
    if (typeof src === 'object') {
      for (const [k, v] of Object.entries(src)) {
        if (v !== undefined) hdrObj[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v)
      }
    }
  }
  if (isReqObj) ingestHeaders(input.headers)
  ingestHeaders(init.headers)

  /**
   * `node:http` sends no `user-agent`, while the undici `fetch` this replaces
   * always sends one (`node`). Anything that branches on the header therefore
   * behaved differently the moment `safeFetch` took over `globalThis.fetch`:
   * Bing's translate endpoint answers `400 Client Browser Version not supported`
   * and every plugin routing through the global fetch inherits the failure
   * (issue #333).
   *
   * Filled in only when the caller did not ask for one. `ingestHeaders` has
   * already lower-cased every key, so the check is case-insensitive whether the
   * caller passed an object, a `[name, value][]`, or a `Headers` — including the
   * ones carried by a `Request` input. Redirects copy the resolved header set,
   * so an explicit UA also survives a cross-origin hop.
   */
  if (hdrObj['user-agent'] === undefined) hdrObj['user-agent'] = 'node'

  let bodyBuf: Buffer | undefined
  const rawBody = init.body !== undefined ? init.body : (isReqObj && input.body !== null ? input.body : undefined)
  if (rawBody !== undefined && rawBody !== null) {
    if (typeof rawBody === 'string') {
      bodyBuf = Buffer.from(rawBody, 'utf8')
    } else if (Buffer.isBuffer(rawBody)) {
      bodyBuf = rawBody
    } else if (ArrayBuffer.isView(rawBody)) {
      bodyBuf = Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength)
    } else if (rawBody instanceof ArrayBuffer) {
      bodyBuf = Buffer.from(rawBody)
    } else if (rawBody instanceof URLSearchParams) {
      bodyBuf = Buffer.from(rawBody.toString(), 'utf8')
      if (hdrObj['content-type'] === undefined) {
        hdrObj['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8'
      }
    } else {
      const tmpRes = new Response(rawBody)
      const ct = tmpRes.headers.get('content-type')
      if (ct !== null && hdrObj['content-type'] === undefined) hdrObj['content-type'] = ct
      bodyBuf = Buffer.from(await tmpRes.arrayBuffer())
    }
  }

  if (hdrObj['accept-encoding'] === undefined) {
    const acceptVal = String(hdrObj['accept'] ?? '').toLowerCase()
    const isSseEndpoint = acceptVal.includes('text/event-stream') || rawUrl.includes('/chat/completions')
    hdrObj['accept-encoding'] = isSseEndpoint ? 'identity' : 'gzip, br'
  }

  const run = (
    currentUrl: string,
    currentMethod: string,
    currentHeaders: Record<string, string>,
    currentBody: Buffer | undefined,
    redirectsLeft: number,
    redirected: boolean,
  ): Promise<Response> => new Promise((resolve, reject) => {
    let parsed: URL
    try {
      parsed = new URL(currentUrl)
    } catch (err) {
      reject(err)
      return
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      reject(new TypeError(`unsupported protocol: ${parsed.protocol}`))
      return
    }
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted.', 'AbortError'))
      return
    }

    const sendHeaders: Record<string, string> = { ...currentHeaders }
    if (currentBody !== undefined && sendHeaders['content-length'] === undefined) {
      sendHeaders['content-length'] = String(currentBody.length)
    }

    let settled = false
    let activeStream: Readable | undefined
    const cleanupAbort = (): void => {
      if (signal !== undefined) {
        try {
          signal.removeEventListener('abort', onAbort)
        } catch {}
      }
    }
    const onAbort = (): void => {
      const err = signal?.reason instanceof Error
        ? signal.reason
        : new DOMException('The operation was aborted.', 'AbortError')
      try { req.destroy(err) } catch {}
      try { activeStream?.destroy(err) } catch {}
      if (!settled) {
        settled = true
        cleanupAbort()
        reject(err)
      }
    }
    if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })

    const transport = parsed.protocol === 'https:' ? httpsRequest : httpRequest
    const req = transport(parsed, { method: currentMethod, headers: sendHeaders }, (res: IncomingMessage) => {
      const status = res.statusCode ?? 200
      const statusText = res.statusMessage ?? ''
      const loc = res.headers['location']
      if (status >= 300 && status < 400 && typeof loc === 'string' && loc !== '') {
        if (redirectMode === 'error') {
          res.resume()
          if (!settled) {
            settled = true
            cleanupAbort()
            reject(new TypeError('redirect mode is set to error'))
          }
          return
        }
        if (redirectMode === 'follow') {
          res.resume()
          if (redirectsLeft <= 0) {
            if (!settled) {
              settled = true
              cleanupAbort()
              reject(new TypeError('too many redirects'))
            }
            return
          }
          let nextParsed: URL
          try {
            nextParsed = new URL(loc, parsed)
          } catch (err) {
            if (!settled) {
              settled = true
              cleanupAbort()
              reject(err)
            }
            return
          }
          const nextHeaders: Record<string, string> = { ...currentHeaders }
          if (nextParsed.origin !== parsed.origin) {
            delete nextHeaders['authorization']
            delete nextHeaders['cookie']
            delete nextHeaders['host']
          }
          let nextMethod = currentMethod
          let nextBody = currentBody
          if (status === 303 || ((status === 301 || status === 302) && currentMethod === 'POST')) {
            nextMethod = 'GET'
            nextBody = undefined
            delete nextHeaders['content-length']
            delete nextHeaders['content-type']
          }
          if (!settled) {
            settled = true
            cleanupAbort()
            resolve(run(nextParsed.toString(), nextMethod, nextHeaders, nextBody, redirectsLeft - 1, true))
          }
          return
        }
      }

      const enc = String(res.headers['content-encoding'] ?? '').toLowerCase().trim()
      const contentLengthZero = String(res.headers['content-length'] ?? '').trim() === '0'
      const nullBody = currentMethod === 'HEAD' || status === 101 || status === 204 || status === 205 || status === 304
      const shouldDecompress = !nullBody && !contentLengthZero && (enc === 'gzip' || enc === 'x-gzip' || enc === 'deflate' || enc === 'br')
      const webHeaders = new Headers()
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue
        if (shouldDecompress && (k === 'content-encoding' || k === 'content-length')) continue
        if (Array.isArray(v)) {
          for (const item of v) {
            try { webHeaders.append(k, String(item)) } catch {}
          }
        } else {
          try { webHeaders.append(k, String(v)) } catch {}
        }
      }

      let responseObj: Response
      if (nullBody) {
        res.resume()
        cleanupAbort()
        responseObj = new Response(null, { status, statusText, headers: webHeaders })
      } else {
        let stream: Readable = res
        if (shouldDecompress) {
          const decoder = enc === 'br'
            ? createBrotliDecompress()
            : enc === 'deflate'
              ? createInflate()
              : createGunzip()
          res.on('error', err => decoder.destroy(err))
          stream = res.pipe(decoder)
        }
        activeStream = stream
        const webBody = new ReadableStream<Uint8Array>({
          start(controller) {
            let closed = false
            let receivedBytes = 0
            const safeClose = (): void => {
              if (closed) return
              closed = true
              cleanupAbort()
              try { controller.close() } catch {}
            }
            const safeError = (err: Error & { code?: string }): void => {
              if (closed) return
              if (shouldDecompress && receivedBytes === 0 && (err?.code === 'Z_BUF_ERROR' || err?.code === 'ERR_ZLIB_BINDING_CLOSED')) {
                safeClose()
                return
              }
              closed = true
              cleanupAbort()
              try { controller.error(err) } catch {}
            }
            stream.on('data', (chunk: Buffer | Uint8Array | string) => {
              if (closed) return
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
              receivedBytes += buf.length
              try {
                controller.enqueue(Uint8Array.from(buf))
                if (controller.desiredSize !== null && controller.desiredSize <= 0) stream.pause()
              } catch {
                closed = true
                stream.destroy()
                req.destroy()
              }
            })
            stream.on('end', safeClose)
            stream.on('close', () => {
              if (!closed && !stream.readableEnded) safeClose()
            })
            stream.on('error', safeError)
            res.on('error', safeError)
          },
          pull() {
            try {
              if (activeStream !== undefined && !activeStream.destroyed) activeStream.resume()
            } catch {}
          },
          cancel() {
            cleanupAbort()
            try { activeStream?.destroy() } catch {}
            try { res.destroy() } catch {}
            try { req.destroy() } catch {}
          },
        })
        responseObj = new Response(webBody, { status, statusText, headers: webHeaders })
      }

      try {
        Object.defineProperty(responseObj, 'url', { value: parsed.toString() })
        Object.defineProperty(responseObj, 'redirected', { value: redirected })
      } catch {}
      if (!settled) {
        settled = true
        resolve(responseObj)
      }
    })

    req.on('error', err => {
      if (!settled) {
        settled = true
        cleanupAbort()
        const isAbort = err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')
        reject(isAbort ? err : new TypeError('fetch failed', { cause: err }))
      }
    })
    if (currentBody !== undefined) req.write(currentBody)
    req.end()
  })

  return await run(rawUrl, method, hdrObj, bodyBuf, 10, false)
}

/**
 * Installs `safeFetch` onto `globalThis.fetch` inside Electron / DSH host runtimes
 * (or when `DSH_XDPOOL_SAFE_FETCH=1` is set), never overriding test mocks under Vitest.
 */
export function installSafeFetch(): boolean {
  if (process.env['VITEST'] !== undefined && process.env['DSH_XDPOOL_SAFE_FETCH'] !== '1') {
    return false
  }
  const shouldInstall = process.versions['electron'] !== undefined || process.env['DSH_XDPOOL_SAFE_FETCH'] === '1'
  if (!shouldInstall) return false
  if (globalThis.fetch !== (safeFetch as unknown as typeof globalThis.fetch)) {
    globalThis.fetch = safeFetch as unknown as typeof globalThis.fetch
  }
  return true
}

/** Safely release an unconsumed Fetch response body. */
export function cancelResponseBody(res: Response | undefined | null): void {
  try {
    const body = res?.body
    if (body !== undefined && body !== null && typeof body.cancel === 'function') {
      void body.cancel().catch(() => {})
    }
  } catch {}
}

/** Native `node:http` / `node:https` buffered request bypassing bundled Undici. */
export function nativeHttpRequest(rawUrl: string, options: NativeHttpOptions = {}): Promise<NativeHttpResult> {
  const method = options.method ?? 'GET'
  const timeoutMs = options.timeoutMs ?? 15_000
  const maxRedirects = options.maxRedirects ?? 5
  const maxBytes = options.maxBytes ?? 8 * 1024 * 1024
  const reqHeaders: Record<string, string> = {
    'accept-encoding': 'gzip, deflate, br',
    ...options.headers,
  }
  const bodyBuf = options.body === undefined
    ? undefined
    : Buffer.isBuffer(options.body)
      ? options.body
      : Buffer.from(String(options.body), 'utf8')
  if (bodyBuf !== undefined && reqHeaders['content-length'] === undefined && reqHeaders['Content-Length'] === undefined) {
    reqHeaders['content-length'] = String(bodyBuf.length)
  }

  const run = (currentUrl: string, redirectsLeft: number): Promise<NativeHttpResult> => new Promise((resolve, reject) => {
    let parsed: URL
    try {
      parsed = new URL(currentUrl)
    } catch (err) {
      reject(err)
      return
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      reject(new Error(`unsupported protocol: ${parsed.protocol}`))
      return
    }
    let settled = false
    const finishResolve = (value: NativeHttpResult | Promise<NativeHttpResult>): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const finishReject = (err: unknown): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    }
    const transport = parsed.protocol === 'https:' ? httpsRequest : httpRequest
    const req = transport(parsed, { method, headers: reqHeaders }, (res: IncomingMessage) => {
      const status = res.statusCode ?? 0
      const loc = res.headers['location']
      if (status >= 300 && status < 400 && typeof loc === 'string' && loc !== '' && redirectsLeft > 0) {
        res.resume()
        try {
          finishResolve(run(new URL(loc, parsed).toString(), redirectsLeft - 1))
        } catch (err) {
          finishReject(err)
        }
        return
      }
      const enc = String(res.headers['content-encoding'] ?? '').toLowerCase().trim()
      let stream: Readable = res
      if (enc === 'gzip' || enc === 'x-gzip') {
        const gz = createGunzip()
        res.on('error', err => gz.destroy(err))
        stream = res.pipe(gz)
      } else if (enc === 'deflate') {
        const inf = createInflate()
        res.on('error', err => inf.destroy(err))
        stream = res.pipe(inf)
      } else if (enc === 'br') {
        const br = createBrotliDecompress()
        res.on('error', err => br.destroy(err))
        stream = res.pipe(br)
      }
      const chunks: Buffer[] = []
      let total = 0
      stream.on('data', (chunk: Buffer | Uint8Array | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += buf.length
        if (total > maxBytes) {
          req.destroy()
          stream.destroy()
          finishReject(new Error(`response exceeded ${String(maxBytes)} bytes`))
          return
        }
        chunks.push(buf)
      })
      stream.on('error', finishReject)
      res.on('error', finishReject)
      stream.on('end', () => {
        finishResolve({
          ok: status >= 200 && status < 300,
          status,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
        })
      })
    })
    const timer = setTimeout(() => {
      req.destroy(new Error(`request timed out after ${String(timeoutMs)}ms`))
    }, timeoutMs)
    timer.unref?.()
    req.on('error', finishReject)
    if (bodyBuf !== undefined) req.write(bodyBuf)
    req.end()
  })

  return run(rawUrl, maxRedirects)
}

/** Native `node:http` / `node:https` streaming file downloader with immediate error cleanup. */
export function nativeDownloadToFile(
  rawUrl: string,
  destPath: string,
  options: NativeDownloadOptions = {},
): Promise<NativeDownloadResult> {
  const timeoutMs = options.timeoutMs ?? 120_000
  const maxRedirects = options.maxRedirects ?? 5
  const reqHeaders: Record<string, string> = { ...options.headers }

  const run = (currentUrl: string, redirectsLeft: number): Promise<NativeDownloadResult> => new Promise((resolve, reject) => {
    let parsed: URL
    try {
      parsed = new URL(currentUrl)
    } catch (err) {
      reject(err)
      return
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      reject(new Error(`unsupported protocol: ${parsed.protocol}`))
      return
    }
    let settled = false
    let ws: ReturnType<typeof createWriteStream> | undefined
    const cleanupFile = (): void => {
      try { rmSync(destPath, { force: true }) } catch {}
    }
    const finishResolve = (value: NativeDownloadResult | Promise<NativeDownloadResult>): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const finishReject = (err: unknown, removeOnFail = false): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (removeOnFail) {
        try { ws?.destroy() } catch {}
        cleanupFile()
      }
      reject(err)
    }
    const transport = parsed.protocol === 'https:' ? httpsRequest : httpRequest
    const req = transport(parsed, { method: 'GET', headers: reqHeaders }, (res: IncomingMessage) => {
      const status = res.statusCode ?? 0
      const loc = res.headers['location']
      if (status >= 300 && status < 400 && typeof loc === 'string' && loc !== '' && redirectsLeft > 0) {
        res.resume()
        try {
          finishResolve(run(new URL(loc, parsed).toString(), redirectsLeft - 1))
        } catch (err) {
          finishReject(err)
        }
        return
      }
      if (status < 200 || status >= 300) {
        res.resume()
        finishResolve({ ok: false, status, bytes: 0, headers: res.headers })
        return
      }
      const totalBytes = Number(res.headers['content-length'] ?? 0)
      mkdirSync(dirname(destPath), { recursive: true })
      ws = createWriteStream(destPath)
      ws.on('error', err => {
        req.destroy()
        res.destroy()
        finishReject(err, true)
      })
      let received = 0
      res.on('data', (chunk: Buffer | Uint8Array | string) => {
        if (settled) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        if (options.hasher !== undefined) options.hasher.update(buf)
        received += buf.length
        if (options.onProgress !== undefined) {
          try { options.onProgress(received, totalBytes) } catch {}
        }
        if (ws !== undefined && !ws.write(buf)) {
          res.pause()
          ws.once('drain', () => {
            if (!settled) res.resume()
          })
        }
      })
      res.on('error', err => finishReject(err, true))
      res.on('aborted', () => finishReject(new Error('download connection aborted'), true))
      res.on('end', () => {
        if (settled || ws === undefined) return
        ws.end(() => {
          finishResolve({
            ok: true,
            status,
            bytes: received,
            totalBytes,
            headers: res.headers,
          })
        })
      })
    })
    const timer = setTimeout(() => {
      req.destroy(new Error(`download timed out after ${String(timeoutMs)}ms`))
    }, timeoutMs)
    timer.unref?.()
    req.on('error', err => finishReject(err, ws !== undefined))
    req.end()
  })

  return run(rawUrl, maxRedirects)
}
