/**
 * Client-side run-mode switcher (`magpie` <-> `local`).
 *
 * Always delegates the actual mode transition to the plugin backend
 * (`POST /dsh-xdpool/mode`) so the UI NEVER diverges from the live LLM
 * provider lane. Only after the backend confirms `{ ok: true, mode }` does
 * it persist `magpieMode` into `settingsScope` and notify both the main card
 * and the bottom composer indicator via `XDPOOL_MODE_CHANGED_EVENT`.
 */
import { POOL_MODE_PATH } from '../status-paths.ts'

export type ClientRunMode = 'magpie' | 'local'

export const MAGPIE_MODE_FIELD = 'magpieMode'
export const XDPOOL_MODE_CHANGED_EVENT = 'xdpool:mode-changed'

export interface ModeSettingsScope {
  set?(field: string, value: unknown): Promise<boolean | void> | boolean | void
}

export interface ClientModeSwitchResult {
  ok: boolean
  mode?: ClientRunMode
  error?: string
}

export async function switchRunMode(
  target: ClientRunMode,
  settingsScope?: ModeSettingsScope,
): Promise<ClientModeSwitchResult> {
  try {
    const response = await fetch(POOL_MODE_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: target }),
      cache: 'no-store',
    })
    if (response.status === 404) {
      return {
        ok: false,
        error: '当前运行中的 DSH 后端尚未加载最新模式热切换接口（仅热更新了前端资源）；为避免界面与实际请求通道不一致，已保留原模式。请重启一次 DSH 应用后再切换。',
      }
    }
    const body = await response.json().catch(() => ({})) as {
      ok?: boolean
      mode?: ClientRunMode
      error?: { message?: string }
    }
    if (!response.ok || body.ok !== true || (body.mode !== 'magpie' && body.mode !== 'local')) {
      return {
        ok: false,
        error: body.error?.message ?? `模式切换失败 (HTTP ${response.status})，已保留原模式。`,
      }
    }
    // Persist real `magpieMode` config field so future restarts remember the choice.
    if (settingsScope?.set !== undefined) {
      try {
        await settingsScope.set(MAGPIE_MODE_FIELD, body.mode === 'magpie')
      } catch {
        // Runtime backend already switched cleanly; persistence failure is non-fatal.
      }
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(XDPOOL_MODE_CHANGED_EVENT, { detail: { mode: body.mode } }))
    }
    return { ok: true, mode: body.mode }
  } catch (error) {
    return {
      ok: false,
      error: `模式切换请求异常，已保留原模式：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
