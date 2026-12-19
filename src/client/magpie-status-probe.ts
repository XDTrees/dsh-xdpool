/**
 * Magpie 状态探测（issue #295 剩余 404）。
 *
 * `/dsh-xdpool/magpie/status` 只由 `applyMagpieMode` 在 Magpie 模式挂载；
 * 本地模式下浏览器直接请求它必然得到 404。`GET /dsh-xdpool/mode` 则始终注册，
 * 返回当前真实运行模式。因此先问模式，只有 `magpie` 才请求 Magpie 状态接口。
 *
 * 网络异常（fetch reject）原样抛出，由调用方沿用各自的离线/回退 UI；
 * 模式不是 magpie、响应非 2xx 或 JSON 非法时返回 null（等价于“无需 Magpie 指示器”）。
 */
import { POOL_MAGPIE_STATUS_PATH, POOL_MODE_PATH } from '../status-paths.ts'

export interface MagpieStatusEnvelope {
  ok?: boolean
  magpieMode?: unknown
}

export async function probeMagpieStatus(
  forceRefresh = false,
  fetcher: typeof fetch = fetch,
): Promise<MagpieStatusEnvelope | null> {
  const modeResponse = await fetcher(POOL_MODE_PATH, { cache: 'no-store' })
  if (!modeResponse.ok) return null
  let modeBody: { mode?: unknown }
  try {
    modeBody = await modeResponse.json() as { mode?: unknown }
  } catch {
    return null
  }
  if (modeBody?.mode !== 'magpie') return null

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
