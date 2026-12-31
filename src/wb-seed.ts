/**
 * Per-region catalog seed failover across eligible accounts.
 *
 * Pure orchestration over injected callbacks so tests run 100% offline with
 * `tmpdir()`/mock credentials — zero network, zero real DSH_HOME access.
 *
 * @module dsh-xdpool/wb-seed
 */

import type { WorkBuddyCredential } from './accounts.ts'
import type { WorkBuddyUpstreamModel, WorkBuddyRegion } from './upstream.ts'

export const DEFAULT_MAX_CATALOG_SEED_CANDIDATES = 5

export interface CatalogSeedCandidate {
  credential: WorkBuddyCredential
}

export interface CatalogSeedTarget {
  updateFromUpstream(models: readonly WorkBuddyUpstreamModel[]): void
  noteFetchFailure(message: string): void
  currentSource(): 'live' | 'fallback'
  current(): readonly unknown[]
}

export interface SeedCatalogsFailoverOptions {
  candidates: (region: WorkBuddyRegion) => readonly CatalogSeedCandidate[]
  fetchModels: (credential: WorkBuddyCredential) => Promise<readonly WorkBuddyUpstreamModel[]>
  catalogs: Record<WorkBuddyRegion, CatalogSeedTarget>
  maxCandidatesPerRegion?: number
  onInfo?: (message: string) => void
  onWarn?: (message: string, error?: unknown) => void
}

export interface SeedCatalogsResult {
  regions: Record<WorkBuddyRegion, { source: 'live' | 'fallback'; models: number; error?: string }>
}

export async function seedCatalogsWithFailover(options: SeedCatalogsFailoverOptions): Promise<SeedCatalogsResult> {
  const maxCandidates = Math.max(1, options.maxCandidatesPerRegion ?? DEFAULT_MAX_CATALOG_SEED_CANDIDATES)
  const regions = {} as SeedCatalogsResult['regions']
  for (const region of ['cn', 'global'] as const) {
    const allCandidates = options.candidates(region)
    const candidates = allCandidates.slice(0, maxCandidates)
    if (candidates.length === 0) {
      options.onInfo?.(`dsh-xdpool: no ${region} account yet; keeping the static ${region} catalog`)
      regions[region] = { source: 'fallback', models: options.catalogs[region].current().length }
      continue
    }
    let installed = false
    let lastError: unknown
    for (const account of candidates) {
      try {
        const models = await options.fetchModels(account.credential)
        options.catalogs[region].updateFromUpstream(models)
        options.onInfo?.(`dsh-xdpool: ${region} catalog seeded with ${models.length} model(s)`)
        regions[region] = { source: 'live', models: models.length }
        installed = true
        break
      } catch (error: unknown) {
        lastError = error
        options.onWarn?.(`dsh-xdpool: ${region} catalog seed candidate failed; trying next eligible account`, error)
      }
    }
    if (!installed) {
      const message = lastError instanceof Error ? lastError.message : String(lastError ?? 'unknown error')
      options.catalogs[region].noteFetchFailure(message)
      options.onWarn?.(`dsh-xdpool: ${region} model catalog unavailable; using fallback`, lastError)
      regions[region] = {
        source: options.catalogs[region].currentSource(),
        models: options.catalogs[region].current().length,
        error: message,
      }
    }
  }
  return { regions }
}
