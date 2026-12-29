/**
 * Trae CN 的设备指纹形状（magpie-community/plugins#2354）—— 直测 vendored TS 源码。
 *
 * 行为断言直接 import trae.ts 的真实导出函数；结构断言核对 TS 源中的登录接线、
 * 刷新保留旧设备字段与迁移 tag（替代原 bundle 切片与 [xdpool-local] 文本断言）。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  deriveRotatingMachineId,
  generateDeviceId,
  generateMachineId,
  traeCheckinHeaders,
  traeSOLOHeaders,
} from '../vendor/channel-pack/src/trae.ts'
import { TRAE } from '../vendor/channel-pack/src/trae-product.ts'

const traeTs = readFileSync(new URL('../vendor/channel-pack/src/trae.ts', import.meta.url), 'utf8')
const traeOauthTs = readFileSync(new URL('../vendor/channel-pack/src/trae-oauth.ts', import.meta.url), 'utf8')

describe('新登录的 Trae CN 设备是客户端形状', () => {
  it('device_id 是 15 位、首位非 0 的纯数字', () => {
    for (let i = 0; i < 200; i++) {
      const id = generateDeviceId()
      expect(id, id).toMatch(/^[1-9]\d{14}$/u)
      expect(id).toHaveLength(15)
    }
  })

  it('machine_id 是 64 位小写十六进制（32 字节）', () => {
    for (let i = 0; i < 200; i++) {
      const id = generateMachineId()
      expect(id, id).toMatch(/^[0-9a-f]{64}$/u)
      expect(id).toHaveLength(64)
    }
  })

  it('两个生成器都接进了登录流程（两个入口共 4 处调用）', () => {
    const calls = traeOauthTs.match(/const (machineId|deviceId) = generate(Machine|Device)Id\(\)/gu) ?? []
    expect(calls).toHaveLength(4)
  })
})

describe('请求头原样透传凭证里的设备', () => {
  it('x-device-id / x-machine-id 就是登录时记下的 15/64', () => {
    const credential = {
      access_token: 'jwt',
      uid: 'u-1',
      device_id: '123456789012345',
      machine_id: 'ab'.repeat(32),
    } as never
    const headers = traeSOLOHeaders(credential, TRAE, true)
    expect(headers['X-Device-Id']).toBe('123456789012345')
    expect(headers['X-Machine-Id']).toBe('ab'.repeat(32))
  })

  it('轮换 machine_id 的世代不会动 device_id', () => {
    const credential = {
      access_token: 'jwt',
      uid: 'u-1',
      device_id: '123456789012345',
      machine_id: 'ab'.repeat(32),
    } as never
    const rotated = traeSOLOHeaders(credential, TRAE, true, 2)
    expect(rotated['X-Device-Id']).toBe('123456789012345')
    expect(rotated['X-Machine-Id']).toMatch(/^[0-9a-f]{64}$/u)
    expect(rotated['X-Machine-Id']).not.toBe('ab'.repeat(32))
  })
})

describe('轮换 machine_id 保持输入长度（兼容旧 32 hex 与新 64 hex）', () => {
  const legacy = 'ab'.repeat(16)
  const current = 'cd'.repeat(32)

  it('旧账号 32 hex：generation 0 原样，generation 1 仍 32 hex 且不同', () => {
    expect(deriveRotatingMachineId(legacy, 0)).toBe(legacy)
    const rotated = deriveRotatingMachineId(legacy, 1)
    expect(rotated).toMatch(/^[0-9a-f]{32}$/u)
    expect(rotated).not.toBe(legacy)
  })

  it('新账号 64 hex：generation 0 原样，generation 1 仍 64 hex 且不同', () => {
    expect(deriveRotatingMachineId(current, 0)).toBe(current)
    const rotated = deriveRotatingMachineId(current, 1)
    expect(rotated).toMatch(/^[0-9a-f]{64}$/u)
    expect(rotated).not.toBe(current)
  })
})

describe('签到设备', () => {
  const checkinDevice = (deviceId: string, uid = 'u-1'): string =>
    traeCheckinHeaders(
      { access_token: 'jwt', uid, device_id: deviceId } as never,
      TRAE,
      uid,
    )['X-Device-Id'] ?? ''

  it('已经是 15 位的 device_id 直接原样复用', () => {
    expect(checkinDevice('123456789012345')).toBe('123456789012345')
    expect(checkinDevice('987654321098765')).toBe('987654321098765')
  })

  it('旧的 16 位凭证仍能派生出一个 15 位、首位非 0 的 id', () => {
    for (const legacy of ['1234567890123456', '6543210987654321', '0000000000000001']) {
      const derived = checkinDevice(legacy)
      expect(derived, legacy).toMatch(/^[1-9]\d{14}$/u)
      expect(derived).not.toBe(legacy)
    }
  })

  it('旧的 32-hex 凭证同样能派生，不会把 32-hex 直接当签到设备', () => {
    const derived = checkinDevice('a'.repeat(32))
    expect(derived).toMatch(/^[1-9]\d{14}$/u)
    expect(derived).not.toBe('a'.repeat(32))
  })

  it('同一个账号每天签到用的是同一个派生 id', () => {
    const first = checkinDevice('1234567890123456', 'u-42')
    const second = checkinDevice('1234567890123456', 'u-42')
    expect(second).toBe(first)
  })

  it('没有 device_id 的旧凭证也不崩，仍派生 15 位', () => {
    expect(checkinDevice('', 'u-7')).toMatch(/^[1-9]\d{14}$/u)
  })
})

describe('旧凭证不原地改绑与迁移源码标记', () => {
  it('登录把新设备写进凭据，刷新展开 ...previous 且不改写 machine_id/device_id', () => {
    expect(traeTs).toContain('machine_id: session.machineId')
    expect(traeTs).toContain('device_id: session.deviceId')
    expect(traeTs).toContain('...previous')
    const prevAt = traeTs.indexOf('...previous,')
    const retStart = traeTs.lastIndexOf('return {', prevAt)
    const retEnd = traeTs.indexOf('}', prevAt)
    expect(retStart).toBeGreaterThan(-1)
    const retSlice = traeTs.slice(retStart, retEnd)
    expect(retSlice).toContain('...previous,')
    expect(retSlice).not.toContain('machine_id:')
    expect(retSlice).not.toContain('device_id:')
  })

  it('迁移标记与设备生成器源码在 trae.ts 中（重新 vendor 冲掉时这里先失败）', () => {
    expect(traeTs.split('[xdpool-migrated: trae-device-shape]').length - 1).toBeGreaterThanOrEqual(3)
    expect(traeTs).toContain("randomBytes(32).toString('hex')")
    expect(traeTs).toContain('randomInt(1, 10)')
    expect(traeTs).toContain('randomInt(0, 10)')
  })
})
