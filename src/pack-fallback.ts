/**
 * Reading the channel pack when another copy of it owns the process.
 *
 * `@module dsh-xdpool/pack-fallback`
 *
 * `dsh-our-free-model` vendors the byte-identical `channel-pack` and may mount it
 * before we do. The host's connection service throws on the duplicate
 * `/api/channel-pack` route, this plugin records `already-mounted-elsewhere` and
 * stands aside — correct for the route, wrong as an answer to "what models does
 * this channel have".
 *
 * Standing aside means no adapter is registered under any channel id in THIS
 * process, so `ctx.llm.listModels(<channel>)` throws for every one of them, and
 * `channelModels`' own `catch` turns that into an empty list. The card then draws
 * twenty-four channels with no models, which reads as "nobody is signed in" while
 * the accounts are sitting right there in the sibling's pool.
 *
 * The models are not gone. They are one HTTP call away: the owner of the route
 * serves `/api/channel-pack` on this very host, and its protocol is a constant in
 * the pack itself (`{type:'client-request', method:'channel-pack', payload}`).
 *
 * ## Why it has to run IN PROCESS
 *
 * `/api/channel-pack` is behind the host's browser-session admission
 * (`@deepseek-ai/dsh-client-connection`), not behind this plugin's
 * `originTrusted()` gate. Probed on a live desktop host:
 *
 * | request | answer |
 * | --- | --- |
 * | no `Origin`, no cookie | `401` |
 * | `Origin: http://<host>:<port>` | `403` |
 * | `Origin: null` | `403` |
 * | `Origin: dsh-app://app` | `403` |
 *
 * So an outside caller cannot reach it however the headers are spelled — only a
 * `fetch` issued inside the host process gets through. That is the whole reason
 * this is a host-side module and not a route the card calls.
 *
 * ## Failure is silent by design
 *
 * No port, no reachable address, no answer: the reader is `null` and every caller
 * behaves exactly as it did before this module existed. A fallback that can turn a
 * working card into an erroring one is worse than the gap it closes.
 */

import { networkInterfaces } from 'node:os'

/** Port for the peer's management route, when the deployment pins it. */
const ENV_PORT = 'DSH_XDPOOL_PACK_RPC_PORT'
/** Per-call deadline. The route answers from a warm catalogue; a slow answer is a dead one. */
const CALL_TIMEOUT_MS = 8_000

/** One model row as the pack's `model.list` reports it. */
export interface PackModelRow {
  readonly id: string
  readonly name?: string
  readonly contextWindow?: number
  readonly maxTokens?: number
  readonly inputModalities?: readonly string[]
}

/** One account row as the pack's `account.list` reports it. */
export interface PackAccountRow {
  readonly id: string
  readonly nickname?: string
  readonly enabled?: boolean
}

/** Read-only view of the peer pack. Absent methods answer empty, never throw. */
export interface PackFallback {
  /** Models one channel publishes, or `[]` when the peer cannot be asked. */
  models(provider: string): Promise<readonly PackModelRow[]>
  /** Accounts one channel holds, or `[]` when the peer cannot be asked. */
  accounts(provider: string): Promise<readonly PackAccountRow[]>
  /** Last known shape, for the channel document's `external` field. */
  snapshot(): { readonly port: number, readonly accounts: number }
}

/**
 * Where the peer's route lives.
 *
 * `ctx.webServer` exposes no single documented port accessor, so several shapes
 * are probed. A desktop host that binds only the LAN address also has nobody
 * listening on loopback — measured, not assumed: a `127.0.0.1`-only attempt came
 * back `ECONNREFUSED` on a host serving `192.168.x.x:50688`.
 *
 * @returns the bound port, or `undefined` when none can be discovered.
 */
export function resolvePackRpcPort(ctx: { readonly webServer?: unknown, readonly get?: (name: string, strict?: boolean) => unknown }): number | undefined {
  const pinned = Number(process.env[ENV_PORT] ?? '')
  if (Number.isInteger(pinned) && pinned > 0) return pinned
  const webServer = ctx.webServer as
    | undefined
    | {
        port?: () => unknown
        address?: () => unknown
        server?: () => unknown
      }
  const probes: readonly (() => unknown)[] = [
    () => webServer?.port?.(),
    () => (webServer?.address?.() as { port?: unknown } | undefined)?.port,
    () => (webServer?.server?.() as { address?: () => { port?: unknown } } | undefined)?.address?.()?.port,
    () => (ctx.get?.('webServer', false) as { port?: () => unknown } | undefined)?.port?.(),
  ]
  for (const probe of probes) {
    try {
      const value = probe()
      if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
    } catch {
      // A shape that throws is simply not the one this host uses.
    }
  }
  return undefined
}

/**
 * Candidate hosts, most likely first.
 *
 * The loopback entries are not decoration: a host bound to `0.0.0.0` answers on
 * both, and keeping loopback first avoids routing a purely local call through an
 * interface that a firewall may police.
 */
function candidateHosts(): string[] {
  const hosts = ['127.0.0.1', 'localhost']
  for (const entries of Object.values(networkInterfaces() ?? {})) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal === true) continue
      if (!hosts.includes(entry.address)) hosts.push(entry.address)
    }
  }
  return hosts
}

/**
 * Build a reader for the peer pack, or `null` when there is nothing to talk to.
 *
 * @param ctx - host context, used only to discover the port.
 * @param logger - receives one warning per unreachable base while probing.
 * @param port - overrides discovery; `undefined` disables the reader.
 */
export function createPackRpcFallback(
  ctx: { readonly webServer?: unknown, readonly get?: (name: string, strict?: boolean) => unknown },
  logger: { warn?: (message: string) => void } | undefined,
  port: number | undefined = resolvePackRpcPort(ctx),
): PackFallback | null {
  if (port === undefined) return null
  let seq = 0
  /**
   * Host proven to answer, pinned after the first success so later calls skip
   * probing. When nothing answers, the LAST host that got far enough to reply is
   * pinned too: retrying the whole list on every call would turn one dead host
   * into a warning per candidate per request.
   */
  let proven: string | undefined
  /** Set once a full walk has failed, so the warning is emitted once, not per call. */
  let walked = false
  let seenModels = 0
  let seenAccounts = 0

  const call = async (method: string, payload: unknown): Promise<unknown> => {
    const body = JSON.stringify({
      type: 'client-request',
      rpcId: `xdpool-fallback-${Date.now().toString(36)}-${String(seq++)}`,
      method: 'channel-pack',
      payload: { method, payload },
    })
    const hosts = proven === undefined ? candidateHosts() : [proven]
    for (const host of hosts) {
      try {
        const response = await fetch(`http://${host}:${String(port)}/api/channel-pack`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        })
        // Reached a listener but it refused. Remember this host: it is the one
        // worth asking again, even if this particular answer was a 401.
        proven = host
        if (!response.ok) return undefined
        const document = await response.json().catch(() => undefined) as
          | { result?: { ok?: boolean, value?: unknown } }
          | undefined
        const result = document?.result
        return result?.ok === true ? result.value : undefined
      } catch (cause: unknown) {
        // Reported once per process: a host that binds one address makes the
        // others fail every single time, and logging each attempt per request
        // would bury the log under a defect that is not changing.
        if (!walked) {
          logger?.warn?.(`[xdpool] pack fallback: ${method} failed at ${host} (${cause instanceof Error ? cause.message : String(cause)})`)
        }
      }
    }
    walked = true
    return undefined
  }

  return {
    async models(provider: string): Promise<readonly PackModelRow[]> {
      const value = await call('model.list', { provider }) as { models?: readonly PackModelRow[] } | undefined
      const rows = Array.isArray(value?.models) ? value.models : []
      if (rows.length > 0) seenModels += rows.length
      return rows
    },
    async accounts(provider: string): Promise<readonly PackAccountRow[]> {
      const value = await call('account.list', { provider }) as { accounts?: readonly PackAccountRow[] } | undefined
      const rows = Array.isArray(value?.accounts) ? value.accounts : []
      if (rows.length > 0) seenAccounts = rows.length
      return rows
    },
    snapshot(): { readonly port: number, readonly accounts: number } {
      void seenModels
      return { port, accounts: seenAccounts }
    },
  }
}
