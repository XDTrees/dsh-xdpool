import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  isAndroidRuntime,
  marvisExternalSignerConfigured,
  marvisPlatformSummary,
} from '../src/marvis-platform.ts'
import { chooseMarvisUskeyBackend } from '../src/marvis-uskkey-backends.ts'
import {
  browserLogin,
  resetManualLoginsForTesting,
} from '../src/marvis-login.ts'

/**
 * Android/DSH-Go compatibility guards.
 *
 * These are local checks: they prove the platform gate, the manual WeChat/QQ flow and the
 * Windows-free import graph. They do not claim that a real upstream accepts a ticket — that is
 * deliberately a separate acceptance step.
 */

afterEach(() => {
  delete process.env['ANDROID_ROOT']
  delete process.env['ANDROID_DATA']
  delete process.env['MARVIS_USKEY_URL']
  resetManualLoginsForTesting()
})

describe('Android runtime detection', () => {
  it('uses DSH-Go environment markers even when Node says linux', () => {
    expect(isAndroidRuntime({ ANDROID_ROOT: '/system' }, 'linux')).toBe(true)
    expect(isAndroidRuntime({ ANDROID_DATA: '/data' }, 'linux')).toBe(true)
    expect(isAndroidRuntime({}, 'linux')).toBe(false)
  })

  it('reports native as unsupported and external signer as available independently', () => {
    const summary = marvisPlatformSummary({ ANDROID_ROOT: '/system', MARVIS_USKEY_URL: 'http://signer' }, 'linux')
    expect(summary).toMatchObject({
      android: true,
      windows: false,
      nativeSupported: false,
      externalSignerConfigured: true,
    })
    expect(marvisExternalSignerConfigured({})).toBe(false)
  })
})

describe('Android login and backend choice', () => {
  it('starts a WeChat system-browser attempt without spawning a desktop browser', async () => {
    process.env['ANDROID_ROOT'] = '/system'
    const result = await browserLogin({ loginType: 'WX' })
    expect(result.manual).toBe(true)
    expect(result.loginUrl).toContain('open.weixin.qq.com')
    expect(result.reason).toContain('Android')
  })

  it('selects the external signer on Android when native is unavailable', () => {
    expect(chooseMarvisUskeyBackend({
      mode: 'auto',
      nativeAvailable: false,
      nativeReason: '仅支持 Windows',
      externalUrl: 'http://signer',
    })).toMatchObject({ source: 'external' })
  })
})

describe('Windows-only imports stay out of the Marvis general modules', () => {
  const read = (file: string): string => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')

  it('protocol/device/login do not statically import child_process', () => {
    for (const file of ['marvis-protocol.ts', 'marvis-device.ts', 'marvis-login.ts']) {
      expect(read(file), file).not.toMatch(/^import .*node:child_process/mu)
    }
  })

  it('login loads desktop browser discovery lazily, not at module top', () => {
    const source = read('marvis-login.ts')
    expect(source).not.toMatch(/^import .*default-browser/mu)
    expect(source).toContain("await import('./default-browser.ts')")
  })
})
