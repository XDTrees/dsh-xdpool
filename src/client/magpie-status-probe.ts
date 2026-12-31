/**
 * Magpie 状态探测（P2 解耦后更新）。
 *
 * `/dsh-xdpool/magpie/status` 现在由根作用域的 `bridge-core-controller.ts` 常驻挂载，
 * 在 Local 与 Magpie 模型 lane 下都返回 200（桥状态 + 配对状态 + 只读快照摘要）。
 * 因此浏览器在本地模式也可直接探测桥状态与发起配对，不再先查 mode 门控导致本地拿不到状态。
 */
import { POOL_MAGPIE_STATUS_PATH } from '../status-paths.ts'

export interface MagpieStatusEnvelope {
  ok?: boolean
  mode?: unknown
  paired?: boolean
  bridgeOnline?: boolean
  code?: string
  warning?: string
  magpieMode?: unknown
  [key: string]: unknown
}

export async function probeMagpieStatus(
  forceRefresh = false,
  fetcher: typeof fetch = fetch,
): Promise<MagpieStatusEnvelope | null> {
  const url = forceRefresh ? `${POOL_MAGPIE_STATUS_PATH}?refresh=1` : POOL_MAGPIE_STATUS_PATH
  const response = await fetcher(url, { cache: 'no-store' })
  if (!response.ok) return null
  try {
    const body = await response.json() as MagpieStatusEnvelope | null
    return body !== null && typeof body === 'object' ? body : null
  } catch {
    return null
  }
}
