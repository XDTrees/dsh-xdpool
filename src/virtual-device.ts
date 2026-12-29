/**
 * 每账号一套「虚拟设备身份」。
 *
 * 现象：池子里所有账号共用同一份 UA、同一个写死的 `device_id`，上游看到的是
 * 「同一台机器登录了十几个账号」——这正是最典型的风控关联信号：一个账号被限，
 * 整串一起被限。
 *
 * 做法：设备身份从账号身份派生（sha256），不落盘也能跨重启稳定。账号不同 →
 * 设备不同；同一个账号永远表现为同一台「机器」，不会因为重启就换机。
 * 与 `bin.js` 的 `deriveDeviceId` 同思路，只是这里不依赖宿主登录态。
 *
 * 只改请求头，不动 qimei 与 any uskey 签名输入：qimei 是签名的一部分，伪造它
 * 会连同票据一起失效。
 */

import type { WorkBuddyCredential } from './accounts.ts'
import { createHash } from 'node:crypto'

export interface VirtualDevice {
  readonly seed: string
  readonly deviceId: string
  readonly machineId: string
  readonly installId: string
  readonly qimei36: string
  readonly type: 'windows' | 'macos'
  readonly osName: string
  readonly osVersion: string
  readonly brand: string
  readonly model: string
  readonly cpu: string
  readonly ua: string
}

interface DeviceProfile {
  type: 'windows' | 'macos'
  osName: string
  osVersion: string
  brand: string
  model: string
  cpu: string
}

/**
 * 机型池：只放真实存在、且与 UA 自洽的组合。全部是消费级笔记本/一体机，
 * 不选服务器机型——账号体系里「手机/笔记本」才是正常样本。
 */
const PROFILES: readonly DeviceProfile[] = Object.freeze([
  { type: 'windows', osName: 'Windows', osVersion: 'Windows 11 Pro 23H2', brand: 'ASUS', model: 'ROG Zephyrus G14', cpu: 'AMD64' },
  { type: 'windows', osName: 'Windows', osVersion: 'Windows 10 Pro 22H2', brand: 'LENOVO', model: 'ThinkPad X1 Carbon Gen 11', cpu: 'AMD64' },
  { type: 'windows', osName: 'Windows', osVersion: 'Windows 11 Home 24H2', brand: 'MSI', model: 'Katana 15 B13V', cpu: 'AMD64' },
  { type: 'macos', osName: 'macOS', osVersion: 'macOS 15.7.4', brand: 'Apple', model: 'MacBookPro18,3', cpu: 'Apple M1 Pro' },
  { type: 'macos', osName: 'macOS', osVersion: 'macOS 14.6.1', brand: 'Apple', model: 'Mac16,1', cpu: 'Apple M4' },
  { type: 'macos', osName: 'macOS', osVersion: 'macOS 15.2', brand: 'Apple', model: 'Mac14,7', cpu: 'Apple M2' },
])

const UA_BY_TYPE: Readonly<Record<'windows' | 'macos', string>> = Object.freeze({
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  macos: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15',
})

const cache = new Map<string, VirtualDevice>()

/** 账号身份种子：优先 uid，其次 uin / enterpriseId+domain，最后用 token 前缀兜底。 */
function seedOf(credential: WorkBuddyCredential): string {
  const candidates: (string | undefined)[] = [
    credential.uid,
    credential.uin,
    credential.enterpriseId === undefined ? undefined : `${credential.enterpriseId}@${credential.domain}`,
  ]
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim() !== '') return `id:${value.trim()}`
  }
  return `token:${credential.accessToken.slice(0, 32)}`
}

/** 一台「机器」的全部身份字段，全部由种子确定。 */
export function virtualDeviceOf(credential: WorkBuddyCredential): VirtualDevice {
  const seed = seedOf(credential)
  const cached = cache.get(seed)
  if (cached !== undefined) return cached
  const digest = (salt: string): string => createHash('sha256').update(`${salt}:${seed}`).digest('hex')
  /** 十六进制转十进制字符：device id 要纯数字。 */
  const digits = (salt: string, length: number): string =>
    digest(salt).replace(/[a-f]/gu, ch => String(ch.charCodeAt(0) % 10)).slice(0, length)
  const asUuid = (hex: string): string =>
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
  const profile = PROFILES[Number.parseInt(digest('profile').slice(0, 8), 16) % PROFILES.length] as DeviceProfile
  const device: VirtualDevice = Object.freeze({
    seed,
    deviceId: digits('did', 16).replace(/^0/u, '1'),
    machineId: digest('machine').slice(0, 36),
    installId: asUuid(digest('install')),
    qimei36: digest('qimei').slice(0, 36),
    type: profile.type,
    osName: profile.osName,
    osVersion: profile.osVersion,
    brand: profile.brand,
    model: profile.model,
    cpu: profile.cpu,
    ua: UA_BY_TYPE[profile.type],
  })
  cache.set(seed, device)
  return device
}

/** 设备头：每账号一套，跨请求、跨重启稳定。 */
export function virtualDeviceHeaders(credential: WorkBuddyCredential): Record<string, string> {
  const device = virtualDeviceOf(credential)
  return {
    'X-Device-Id': device.deviceId,
    'X-Machine-Id': device.machineId,
    'X-Install-Id': device.installId,
    'X-Device-Type': device.type,
    'X-Device-Brand': device.brand,
    'X-Device-Model': device.model,
    'X-Device-Cpu': device.cpu,
    'X-OS-Name': device.osName,
    'X-OS-Version': device.osVersion,
    'X-Qimei36': device.qimei36,
  }
}
