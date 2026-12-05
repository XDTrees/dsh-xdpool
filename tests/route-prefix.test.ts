import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as paths from '../src/status-paths.ts'

/**
 * Plugin HTTP routes live under `/dsh-xdpool/`, never under `/plugins/`.
 *
 * DSH 0.2.x hands the `/plugins/` prefix to the client-module asset server
 * (`/plugins/??@scope/pkg/client.js`). That server answers first: an unknown
 * asset path is a bodyless 404 and a non-GET is `405 Allow: GET, HEAD`. Routes
 * registered under `/plugins/dsh-xdpool/...` were therefore unreachable on that
 * line — the card's status fetch 404'd and its rescan button 405'd — while the
 * plugin itself logged "routes ... ok", because registration had succeeded.
 *
 * The host's own plugins serve from a plugin-owned top-level prefix
 * (`/dsh-prompt-optimizer/optimize`), which is the shape these paths mirror.
 */

const PREFIX = '/dsh-xdpool/'

/**
 * Every exported string constant in status-paths.ts that this plugin serves.
 *
 * `/api/channel-pack` is the HOST's RPC route (the pack registers it), so it is
 * not part of this plugin's namespace and is skipped.
 */
function routePaths(): [string, string][] {
  return Object.entries(paths).filter(
    (entry): entry is [string, string] =>
      typeof entry[1] === 'string' && entry[1].startsWith('/') && !entry[1].startsWith('/api/'),
  )
}

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourceFiles(full))
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full)
  }
  return out
}

describe('plugin route namespace', () => {
  it('serves every route from the plugin-owned prefix', () => {
    const entries = routePaths()
    expect(entries.length).toBeGreaterThan(20)
    for (const [name, value] of entries) {
      expect(value.startsWith(PREFIX), `${name} = ${value}`).toBe(true)
    }
  })

  it('declares no route inside the client-asset namespace', () => {
    const offenders: string[] = []
    for (const file of sourceFiles('src')) {
      /* Comments explain the reserved prefix on purpose; only CODE may not use it. */
      const code = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//gu, '')
        .replace(/\/\/[^\n]*/gu, '')
      if (/'\/plugins\/dsh-xdpool|"\/plugins\/dsh-xdpool|`\/plugins\/dsh-xdpool/.test(code)) offenders.push(file)
    }
    expect(offenders).toEqual([])
  })

  it('keeps the manifest client inject list free of packages the host no longer ships', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { dsh?: { client?: { inject?: string[] } } }
    const inject = pkg.dsh?.client?.inject ?? []
    /* `dsh-client-ui-settings-plugins` became `dsh-client-ui-plugin-manager` in
     * 0.2.x; the old name is absent from that line's module graph. */
    expect(inject).not.toContain('@deepseek-ai/dsh-client-ui-settings-plugins')
    expect(inject).toContain('@deepseek-ai/dsh-client-ui-settings')
    expect(inject).toContain('@deepseek-ai/dsh-client-locale')
  })
})
