/**
 * 每账号一套虚拟设备头。
 *
 * 关键性质只有三条，其余都是外观：
 *  1. 同一账号 → 永远同一台机器（跨调用、跨重启稳定，不落盘）；
 *  2. 不同账号 → 设备 id / 机器 id / 安装 id / qimei 全不同；
 *  3. 头里的机型、系统、UA 互相自洽（Windows 的 UA 不会配 macOS 的机型）。
 */

import { describe, expect, it } from 'vitest'
import type { WorkBuddyCredential } from '../src/accounts.ts'
import { virtualDeviceHeaders, virtualDeviceOf } from '../src/virtual-device.ts'

function credential(overrides: Partial<WorkBuddyCredential> = {}): WorkBuddyCredential {
  return {
    accessToken: 'AT-0123456789abcdef0123456789abcdef',
    refreshToken: 'RT',
    expiresAtMs: 0,
    domain: 'copilot.tencent.com',
    sourcePath: 'C:/x/auth.json',
    ...overrides,
  }
}

describe('virtualDeviceOf', () => {
  it('同一账号重复取到同一台机器', () => {
    const a = virtualDeviceOf(credential({ uid: 'user-1' }))
    const b = virtualDeviceOf(credential({ uid: 'user-1' }))
    expect(b).toBe(a)
    expect(a.deviceId).toBe(b.deviceId)
  })

  it('不同账号设备不同（id / machine / install / qimei 四项全不同）', () => {
    const a = virtualDeviceOf(credential({ uid: 'user-1' }))
    const b = virtualDeviceOf(credential({ uid: 'user-2' }))
    expect(a.deviceId).not.toBe(b.deviceId)
    expect(a.machineId).not.toBe(b.machineId)
    expect(a.installId).not.toBe(b.installId)
    expect(a.qimei36).not.toBe(b.qimei36)
  })

  it('uid 缺失时退化到 uin，再退化到 token 前缀，仍保持稳定', () => {
    const byUin = virtualDeviceOf(credential({ uin: '99887766' }))
    expect(virtualDeviceOf(credential({ uin: '99887766' }))).toBe(byUin)
    const byToken = virtualDeviceOf(credential())
    expect(byToken.seed.startsWith('token:')).toBe(true)
    expect(virtualDeviceOf(credential())).toBe(byToken)
  })

  it('生成的身份字段形状可信', () => {
    const device = virtualDeviceOf(credential({ uid: 'shape' }))
    expect(device.deviceId).toMatch(/^[1-9]\d{15}$/u)
    expect(device.machineId).toMatch(/^[0-9a-f]{36}$/u)
    expect(device.installId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u)
    expect(device.qimei36).toMatch(/^[0-9a-f]{36}$/u)
    expect(device.osName).toBe(device.type === 'windows' ? 'Windows' : 'macOS')
    expect(device.ua).toContain(device.type === 'windows' ? 'Windows NT' : 'Macintosh')
  })
})

describe('virtualDeviceHeaders', () => {
  it('十个设备头齐全且都是非空字符串', () => {
    const headers = virtualDeviceHeaders(credential({ uid: 'headers' }))
    expect(Object.keys(headers).sort()).toEqual([
      'X-Device-Brand',
      'X-Device-Cpu',
      'X-Device-Id',
      'X-Device-Model',
      'X-Device-Type',
      'X-Install-Id',
      'X-Machine-Id',
      'X-OS-Name',
      'X-OS-Version',
      'X-Qimei36',
    ])
    for (const value of Object.values(headers)) expect(value).not.toBe('')
  })

  it('不泄露 access token', () => {
    const token = 'AT-SECRET-SHOULD-NOT-LEAK'
    const blob = JSON.stringify(virtualDeviceHeaders(credential({ accessToken: token })))
    expect(blob).not.toContain(token)
  })
})
