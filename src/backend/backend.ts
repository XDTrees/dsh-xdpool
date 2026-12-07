/** The two backends and the explicit mode switch. No silent fallback. */
import type { MagpieAccount, MagpieCatalog, MagpieHealth, MagpieQuota, MagpieUsage } from './protocol.ts'
import type { MagpieControlClient } from './magpie-client.ts'

export type BackendMode = 'local' | 'magpie'

export interface BackendHealth {
  mode: BackendMode
  online: boolean
  paired?: boolean
  gateway?: string
  reason?: string
}

export interface LocalSnapshot {
  catalog?: MagpieCatalog
  accounts?: MagpieAccount[]
  quotas?: MagpieQuota[]
  usage?: MagpieUsage
}

export interface PoolBackend {
  readonly mode: BackendMode
  health(): Promise<BackendHealth>
  catalog(): Promise<MagpieCatalog | null>
  accounts(): Promise<MagpieAccount[]>
  quotas(): Promise<MagpieQuota[]>
  usage(period: string): Promise<MagpieUsage | null>
}

/** Local mode is the existing XDPool implementation; this is its typed facade. */
export class LocalBackend implements PoolBackend {
  readonly mode = 'local' as const
  private readonly snapshot: (() => Promise<LocalSnapshot | undefined>) | undefined

  constructor(snapshot?: () => Promise<LocalSnapshot | undefined>) {
    this.snapshot = snapshot
  }

  async health(): Promise<BackendHealth> {
    return { mode: 'local', online: true }
  }

  async catalog(): Promise<MagpieCatalog | null> {
    return (await this.snapshot?.())?.catalog ?? null
  }

  async accounts(): Promise<MagpieAccount[]> {
    return (await this.snapshot?.())?.accounts ?? []
  }

  async quotas(): Promise<MagpieQuota[]> {
    return (await this.snapshot?.())?.quotas ?? []
  }

  async usage(_period: string): Promise<MagpieUsage | null> {
    return (await this.snapshot?.())?.usage ?? null
  }
}

/** Magpie mode: Magpie is authoritative; the control plane is the only reader. */
export class MagpieBackend implements PoolBackend {
  readonly mode = 'magpie' as const
  private readonly client: MagpieControlClient

  constructor(client: MagpieControlClient) {
    this.client = client
  }

  async health(): Promise<BackendHealth> {
    try {
      const health: MagpieHealth = await this.client.health()
      return {
        mode: 'magpie',
        online: health.gateway.online,
        paired: health.paired,
        gateway: health.gateway.baseUrl,
        ...(health.gateway.online ? {} : { reason: 'Magpie Gateway 离线' }),
      }
    } catch (error) {
      return { mode: 'magpie', online: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  async catalog(): Promise<MagpieCatalog | null> {
    return await this.client.catalog()
  }

  async accounts(): Promise<MagpieAccount[]> {
    return await this.client.accounts()
  }

  async quotas(): Promise<MagpieQuota[]> {
    return await this.client.quotas()
  }

  async usage(period: string): Promise<MagpieUsage | null> {
    return await this.client.usage(period)
  }
}

export class BackendRegistry {
  readonly mode: BackendMode
  readonly local: LocalBackend
  readonly magpie: MagpieBackend | undefined

  constructor(options: { mode: BackendMode; local: LocalBackend; magpie?: MagpieBackend }) {
    this.mode = options.mode
    this.local = options.local
    this.magpie = options.magpie
  }

  current(): PoolBackend {
    if (this.mode === 'local') return this.local
    if (this.magpie === undefined) throw new Error('Magpie 模式缺少 MagpieBackend；不会回退到本地')
    return this.magpie
  }

  async health(): Promise<BackendHealth> {
    return await this.current().health()
  }
}
