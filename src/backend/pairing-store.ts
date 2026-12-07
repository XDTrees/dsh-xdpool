/** DSH-XDPool-owned paths for Magpie pairing. Nothing here touches Magpie's files. */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export function xdpoolDataDir(): string {
  const home = process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, '.xdpool')
}

export function magpiePairingPath(): string {
  return join(xdpoolDataDir(), 'magpie-pairing.json')
}

export interface StoredPairing {
  version: 1
  controlUrl: string
  token: string
  clientId?: string
  savedAt: string
}

export function readPairing(filePath = magpiePairingPath()): StoredPairing | undefined {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<StoredPairing>
    if (parsed.version !== 1 || typeof parsed.controlUrl !== 'string' || typeof parsed.token !== 'string') return undefined
    return {
      version: 1,
      controlUrl: parsed.controlUrl,
      token: parsed.token,
      ...(typeof parsed.clientId === 'string' ? { clientId: parsed.clientId } : {}),
      savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : new Date(0).toISOString(),
    }
  } catch {
    return undefined
  }
}

export function writePairing(pairing: StoredPairing, filePath = magpiePairingPath()): void {
  if (pairing.token.length < 16) throw new Error('pairing token too short')
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(pairing, null, 2)}\n`, 'utf8')
  try {
    chmodSync(tmp, 0o600)
  } catch {}
  renameSync(tmp, filePath)
}

export function clearPairing(filePath = magpiePairingPath()): void {
  if (!existsSync(filePath)) return
  try {
    writeFileSync(filePath, '', 'utf8')
    chmodSync(filePath, 0o600)
  } catch {}
}
