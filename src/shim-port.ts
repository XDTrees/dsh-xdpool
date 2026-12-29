/**
 * Remembers the loopback port each shim listener bound last time.
 *
 * WHY THIS EXISTS. Every shim used to call `listen(0)`, so the kernel picked a
 * fresh port on each host start. That port is the provider ENDPOINT the host
 * stores: after a restart the stored row still pointed at the previous run
 * (`127.0.0.1:25713`) and the settings page reported it as
 * `connect-refused ECONNREFUSED`. Users read that as "the plugin broke", when
 * the plugin was healthy on a new port nobody had told the host about.
 *
 * So: try the port we bound last time, and only fall back to an ephemeral one
 * when that port is taken (another harness instance, or a socket in TIME_WAIT).
 * A port that cannot be persisted only costs stability — never a request.
 * @module dsh-xdpool/shim-port
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { dataRoots } from './ignored.ts'

export const SHIM_PORTS_FILE = 'shim-ports.json'

/** `<pool data dir>/shim-ports.json` — beside accounts.json, as everything else is. */
export function shimPortsPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return join(dataRoots(env, home).pool, SHIM_PORTS_FILE)
}

function isPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value < 65536
}

function readBook(file: string): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const book: Record<string, number> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (isPort(value)) book[key] = value
    }
    return book
  } catch {
    // Missing or corrupt: the caller falls back to an ephemeral port.
    return {}
  }
}

/**
 * The port this lane used last time, if we have a sane record of one.
 *
 * Keys are lane identities (`cn`, `global`, `xdpool-apixd-g7`); they must stay
 * stable across restarts, or the book is useless.
 */
export function preferredShimPort(key: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): number | undefined {
  return readBook(shimPortsPath(env, home))[key]
}

/** Record the port a lane actually bound, so the next start can re-use it. */
export function rememberShimPort(key: string, port: number, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): void {
  if (!isPort(port)) return
  const file = shimPortsPath(env, home)
  try {
    const book = readBook(file)
    if (book[key] === port) return
    book[key] = port
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify(book, null, 2)}\n`, 'utf8')
  } catch {
    // Best effort: a missing port book only means an ephemeral port next time.
  }
}
