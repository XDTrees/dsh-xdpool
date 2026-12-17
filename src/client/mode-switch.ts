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
  /** 运行时已切换，但下次启动的偏好没有保存成功时给出；与 error 互斥。 */
  warning?: string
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
    // R3f（F06）：运行时切换已经成功，落盘失败不能改写成“切换失败”，但也不能
    // 静默吞掉 —— 用户需要知道重启后模式会回到原来的样子。
    let warning: string | undefined
    if (settingsScope?.set !== undefined) {
      try {
        const written = await settingsScope.set(MAGPIE_MODE_FIELD, body.mode === 'magpie')
        if (written === false) {
          warning = PERSIST_WARNING
        }
      } catch {
        warning = PERSIST_WARNING
      }
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(XDPOOL_MODE_CHANGED_EVENT, { detail: { mode: body.mode } }))
    }
    return warning === undefined ? { ok: true, mode: body.mode } : { ok: true, mode: body.mode, warning }
  } catch (error) {
    return {
      ok: false,
      error: `模式切换请求异常，已保留原模式：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

const PERSIST_WARNING = '本次切换已生效，但运行模式偏好没有保存成功：下次启动 DSH 时会回到原来的模式，需要重新切换。'
