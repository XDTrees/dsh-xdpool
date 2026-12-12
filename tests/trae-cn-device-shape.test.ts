/**
 * Trae CN 的设备指纹形状（magpie-community/plugins#2354）。
 *
 * 上游实测（2026-12-11）：官方 Trae CN 客户端注册的是「15 位、首位非 0 的
 * device_id + 64 位小写十六进制 machine_id」。同账号同时段、未装官方客户端的
 * 对照测试里，新登录的 15/64 调 `llm_utils_chat` 返回 200，旧的 16/32 在明文
 * 与加密两条路径都返回 4011（前端按 429 展示）。
 *
 * `pack.js` 是另一个仓库的构建产物，在本仓库里以 `[xdpool-local]` 标记原地
 * 打补丁，所以这里做两件事：
 *   1. 行为断言：把 bundle 里与设备形状有关的函数**切出来执行**，直接验证
 *      15 位/64 hex、签到复用 15 位 device_id、旧 16 位仍能派生；
 *   2. 结构断言：钉住登录流程仍然使用这两个生成器，且请求头原样透传
 *      凭证里的 device_id / machine_id。
 *
 * 这样下一次重新 vendor 把补丁冲掉时，测试会失败；而「逻辑本身是否成立」
 * 由第一组断言负责，不是只对字符串做存在性检查。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { createHash, getRandomValues, randomBytes, randomInt } from 'node:crypto'

const pack = readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')

/** 从 bundle 中切出一段函数源码（起止锚点都必须存在且唯一）。 */
function sliceBetween(startMarker: string, endMarker: string): string {
  const start = pack.indexOf(startMarker)
  if (start < 0) throw new Error(`pack.js: missing start marker ${startMarker}`)
  if (pack.indexOf(startMarker, start + startMarker.length) !== -1) {
    throw new Error(`pack.js: start marker is not unique: ${startMarker}`)
  }
  const end = pack.indexOf(endMarker, start + startMarker.length)
  if (end < 0) throw new Error(`pack.js: missing end marker ${endMarker}`)
  return pack.slice(start, end)
}

/** 登录设备生成器：`generateMachineId` / `generateDeviceId`。 */
const generators = new Function(
  'randomBytesTrae',
  'randomIntTrae',
  `${sliceBetween('function generateMachineId()', 'function deriveRotatingMachineId(')};
   return { generateMachineId, generateDeviceId };`,
)(randomBytes, randomInt) as {
  generateMachineId: () => string
  generateDeviceId: () => string
}

/** 请求头构造器 + 签到设备派生链（轮换函数在 bundle 里排在后面，一并切出）。 */
const traeHeaders = new Function(
  'createHash3',
  'crypto',
  `${sliceBetween('function traeSOLOHeaders(', 'function traeOAuthHeaders(')}
   ${sliceBetween('function deriveRotatingMachineId(', 'var TRAE_DEFAULT_MAX_COMPLETION_TOKENS')};
   return { traeSOLOHeaders, traeCheckinHeaders, deriveRotatingMachineId };`,
)(createHash, { getRandomValues }) as {
  traeSOLOHeaders: (
    credential: Record<string, string>,
    product: Record<string, string>,
    stream: boolean,
    generation?: number,
  ) => Record<string, string>
  traeCheckinHeaders: (
    credential: Record<string, string>,
    product: Record<string, string>,
    userId: string,
  ) => Record<string, string>
  deriveRotatingMachineId: (baseMachineId: string, generation: number) => string
}

const PRODUCT = {
  userAgent: 'Trae/0.1.52',
  appId: 'app-id',
  ideVersion: '0.1.52',
  ideVersionCode: '20260811',
  osVersion: 'macOS 15.7.4',
  deviceBrand: 'Apple',
}

describe('新登录的 Trae CN 设备是客户端形状', () => {
  it('device_id 是 15 位、首位非 0 的纯数字', () => {
    for (let i = 0; i < 200; i++) {
      const id = generators.generateDeviceId()
      expect(id, id).toMatch(/^[1-9]\d{14}$/u)
      expect(id).toHaveLength(15)
    }
  })

  it('machine_id 是 64 位小写十六进制（32 字节）', () => {
    for (let i = 0; i < 200; i++) {
      const id = generators.generateMachineId()
      expect(id, id).toMatch(/^[0-9a-f]{64}$/u)
      expect(id).toHaveLength(64)
    }
  })

  it('两个生成器都接进了登录流程', () => {
    // 两个入口（一次性 URL 流程与本地回调服务器流程）都必须用同一对生成器，
    // 否则用户走哪条登录路径会得到不同的形状。
    const calls = pack.match(/const (machineId|deviceId) = generate(Machine|Device)Id\(\);/gu) ?? []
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
    }
    const headers = traeHeaders.traeSOLOHeaders(credential, PRODUCT, true)
    expect(headers['X-Device-Id']).toBe(credential.device_id)
    expect(headers['X-Machine-Id']).toBe(credential.machine_id)
  })

  it('轮换 machine_id 的世代不会动 device_id', () => {
    const credential = {
      access_token: 'jwt',
      uid: 'u-1',
      device_id: '123456789012345',
      machine_id: 'ab'.repeat(32),
    }
    const rotated = traeHeaders.traeSOLOHeaders(credential, PRODUCT, true, 2)
    expect(rotated['X-Device-Id']).toBe(credential.device_id)
    // 轮换只用于 DSH_TRAE_ROTATE_MACHINE_ID 实验，形状与 machine_id 一样是 64 hex。
    expect(rotated['X-Machine-Id']).toMatch(/^[0-9a-f]{64}$/u)
    expect(rotated['X-Machine-Id']).not.toBe(credential.machine_id)
  })
})

describe('轮换 machine_id 保持输入长度（兼容旧 32 hex 与新 64 hex）', () => {
  const legacy = 'ab'.repeat(16)
  const current = 'cd'.repeat(32)

  it('旧账号 32 hex：generation 0 原样，generation 1 仍 32 hex 且不同', () => {
    expect(traeHeaders.deriveRotatingMachineId(legacy, 0)).toBe(legacy)
    const rotated = traeHeaders.deriveRotatingMachineId(legacy, 1)
    expect(rotated).toMatch(/^[0-9a-f]{32}$/u)
    expect(rotated).not.toBe(legacy)
  })

  it('新账号 64 hex：generation 0 原样，generation 1 仍 64 hex 且不同', () => {
    expect(traeHeaders.deriveRotatingMachineId(current, 0)).toBe(current)
    const rotated = traeHeaders.deriveRotatingMachineId(current, 1)
    expect(rotated).toMatch(/^[0-9a-f]{64}$/u)
    expect(rotated).not.toBe(current)
  })
})

describe('签到设备', () => {
  const checkinDevice = (deviceId: string, uid = 'u-1'): string =>
    traeHeaders.traeCheckinHeaders(
      { access_token: 'jwt', uid, device_id: deviceId },
      PRODUCT,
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

describe('旧凭证不原地改绑', () => {
  it('登录只把新设备写进凭据，刷新沿用 previous 的设备', () => {
    // 换掉旧 token 的 device_id 会让 Trae 报 1001；自动登出又会打断本来
    // 还能用的凭证。所以只新增登录设备，不在刷新时重写。
    expect(pack).toContain('machine_id: session.machineId')
    expect(pack).toContain('device_id: session.deviceId')
    expect(pack).toContain('...previous')
  })

  it('补丁标记还在（重新 vendor 冲掉时这里先失败）', () => {
    expect(pack).toContain('[xdpool-local] traeCnDeviceShape')
    expect(pack).toContain('randomBytesTrae(32).toString("hex")')
    expect(pack).toContain('randomIntTrae(1, 10)')
    expect(pack).toContain('randomIntTrae(0, 10)')
  })
})
