/**
 * Cross-platform facts about the host running Marvis.
 *
 * The Marvis channel has one Windows-only signing backend (the official Beacon SDK) and one
 * transport-neutral backend (an explicit external signer). Everything that has to know
 * "what kind of host is this?" goes through this module, so the protocol, login and device
 * layers do not each grow their own `process.platform` branches.
 *
 * @module dsh-xdpool/marvis-platform
 */

/** Why the native signing backend cannot run here (shown to users verbatim). */
export const MARVIS_NATIVE_PLATFORM_REASON = '腾讯 Marvis 本地签名组件目前仅支持 Windows 端'

/** Whether the current platform can load the Windows Beacon SDK at all. */
export function isWindowsPlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32'
}

/**
 * Whether this process is the DSH-Go Android runtime.
 *
 * DSH-Go starts the DSH web process under proot and sets `ANDROID_ROOT` / `ANDROID_DATA`
 * (`DshProcess.kt`), while Node reports the guest platform as Linux. Those markers are the
 * reliable signal that no desktop Chromium can be driven.
 */
export function isAndroidRuntime(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'android') return true
  const root = (env['ANDROID_ROOT'] ?? '').trim()
  const data = (env['ANDROID_DATA'] ?? '').trim()
  return root !== '' || data !== ''
}

/** Whether this host can use the native Beacon backend. */
export function marvisNativeSupported(platform: NodeJS.Platform = process.platform): boolean {
  return isWindowsPlatform(platform)
}

/**
 * An explicit, operator-supplied uskey signer.
 *
 * This is the cross-platform door: a host that cannot load the Windows SDK (Android/DSH-Go,
 * Linux, macOS) can point at a signer the operator is allowed to run. The plugin never
 * fabricates tickets itself, and a missing/unreachable signer fails closed.
 */
export function marvisExternalSignerUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env['MARVIS_USKEY_URL'] ?? '').trim()
}

/** Whether an external signer has been configured. */
export function marvisExternalSignerConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return marvisExternalSignerUrl(env) !== ''
}

/**
 * Explicit device id override.
 *
 * On a host without the Windows client there is no registry `svid`. The existing fallback derives
 * a stable 32-hex id from host/user; this environment override lets an operator supply the id the
 * account was actually bound to without changing code or inventing a device.
 */
export function marvisDeviceGuidOverride(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = (env['MARVIS_DEVICE_GUID'] ?? '').trim()
  return /^[0-9a-f]{32}$/iu.test(raw) ? raw.toLowerCase() : undefined
}

/** Platform summary for diagnostics (no secrets, no filesystem access). */
export interface MarvisPlatformSummary {
  platform: string
  android: boolean
  windows: boolean
  nativeSupported: boolean
  externalSignerConfigured: boolean
}

export function marvisPlatformSummary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): MarvisPlatformSummary {
  return {
    platform,
    android: isAndroidRuntime(env, platform),
    windows: isWindowsPlatform(platform),
    nativeSupported: marvisNativeSupported(platform),
    externalSignerConfigured: marvisExternalSignerConfigured(env),
  }
}
