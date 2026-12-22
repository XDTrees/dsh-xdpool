import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  marvisContext,
  marvisExt,
  marvisUskeyStatus,
  marvisUskeyTicket,
  resetMarvisNative,
  resetMarvisQimeiForTesting,
  setMarvisBeaconLoaderForTesting,
} from '../src/marvis-protocol.ts'

/**
 * qimei36 的来源链与「拿不到就失败闭合」。
 *
 * 顺序与 0.2.61 对齐：环境变量 → 缓存目录文件 → 原生 SDK `getQimei()`（取到后落盘）。
 * 客户端数据目录扫描是**显式 opt-in**（那些日志里可能躺登录态），默认关闭。
 *
 * 全部用假 qimei36（36 个 hex），不触碰本机任何真实设备号。
 */

const ENV_KEYS = [
  'MARVIS_NATIVE_DIR',
  'MARVIS_QIMEI36',
  'MARVIS_QIMEI_DISABLE',
  'MARVIS_QIMEI_SCAN',
  'MARVIS_QIMEI_SCAN_MAX_FILES',
  'MARVIS_QIMEI_SCAN_MAX_BYTES',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
] as const
const saved = new Map<string, string | undefined>()

const A = 'a'.repeat(36)
const B = 'b'.repeat(36)
const C = 'c'.repeat(36)
const D = 'd'.repeat(36)

let dir = ''

function account() {
  return { guid: 'g'.repeat(32), openid: 'o'.repeat(32), loginType: '1' }
}

function extOf(value: string): Record<string, unknown> {
  return JSON.parse(value) as Record<string, unknown>
}

function beaconOf(qimei: string) {
  return {
    init: () => 0,
    setCommonParams: () => {},
    setLoginIdentity: () => {},
    getUskey: () => { throw new Error('本地签票不应调用原生 getUskey') },
    getQimei: () => qimei,
  }
}

beforeEach(async () => {
  for (const key of ENV_KEYS) saved.set(key, process.env[key])
  dir = await mkdtemp(join(tmpdir(), 'xdpool-marvis-qimei-'))
  process.env['MARVIS_NATIVE_DIR'] = dir
  // 扫描永远只在临时目录里跑：真实 %LOCALAPPDATA% / %TEMP%\Tencent 里可能有真设备号。
  process.env['APPDATA'] = join(dir, 'appdata')
  process.env['LOCALAPPDATA'] = join(dir, 'localappdata')
  process.env['TEMP'] = join(dir, 'temp')
  delete process.env['MARVIS_QIMEI36']
  delete process.env['MARVIS_QIMEI_SCAN']
  delete process.env['MARVIS_QIMEI_SCAN_MAX_FILES']
  delete process.env['MARVIS_QIMEI_SCAN_MAX_BYTES']
  // 单测默认的隔离开关在这里要放开，否则测不到文件 / SDK 两条来源。
  process.env['MARVIS_QIMEI_DISABLE'] = '0'
  resetMarvisNative()
  resetMarvisQimeiForTesting()
})

afterEach(async () => {
  setMarvisBeaconLoaderForTesting(null)
  for (const key of ENV_KEYS) {
    const previous = saved.get(key)
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  }
  saved.clear()
  resetMarvisNative()
  resetMarvisQimeiForTesting()
  await rm(dir, { recursive: true, force: true })
})

describe('qimei36 resolution order', () => {
  it('prefers the explicit environment variable over the cache file and the SDK', async () => {
    process.env['MARVIS_QIMEI36'] = A
    await writeFile(join(dir, 'qimei36.txt'), `${B}\n`, 'utf8')
    setMarvisBeaconLoaderForTesting(() => beaconOf(C))
    expect(extOf(marvisExt(account()))['qimei36']).toBe(A)
  })

  it('reads qimei36.txt when the environment is silent', async () => {
    await writeFile(join(dir, 'qimei36.txt'), `${B}\n`, 'utf8')
    setMarvisBeaconLoaderForTesting(() => beaconOf(C))
    expect(extOf(marvisExt(account()))['qimei36']).toBe(B)
  })

  it('falls back to the SDK and persists what it got', async () => {
    setMarvisBeaconLoaderForTesting(() => beaconOf(C))
    expect(extOf(marvisExt(account()))['qimei36']).toBe(C)
    // 落盘成功：下一次（甚至换了 SDK 都取不到时）直接从文件读。
    expect((await readFile(join(dir, 'qimei36.txt'), 'utf8')).trim()).toBe(C)
    setMarvisBeaconLoaderForTesting(() => null)
    resetMarvisNative()
    expect(extOf(marvisExt(account()))['qimei36']).toBe(C)
  })

  it('honours an explicit MARVIS_NATIVE_DIR even where the platform gate would otherwise stop', async () => {
    await writeFile(join(dir, 'qimei36.txt'), `${B}\n`, 'utf8')
    const original = process.platform
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    try {
      resetMarvisNative()
      resetMarvisQimeiForTesting()
      setMarvisBeaconLoaderForTesting(() => beaconOf(''))
      // 显式目录是用户主动指过来的，不算「探测本机 Windows 路径」。
      expect(extOf(marvisExt(account()))['qimei36']).toBe(B)
    } finally {
      Object.defineProperty(process, 'platform', { value: original, configurable: true })
      resetMarvisNative()
      resetMarvisQimeiForTesting()
    }
  })

  it('omits the field entirely when every source is empty', () => {
    setMarvisBeaconLoaderForTesting(() => beaconOf(''))
    expect(extOf(marvisExt(account()))['qimei36']).toBeUndefined()
  })

  it('does not scan client data unless MARVIS_QIMEI_SCAN=1', async () => {
    const appData = join(dir, 'appdata')
    const logs = join(appData, 'Tencent', 'Marvis', 'Logs')
    await mkdir(logs, { recursive: true })
    await writeFile(join(logs, 'session.log'), `qimei36: ${D}\n`, 'utf8')
    process.env['APPDATA'] = appData
    setMarvisBeaconLoaderForTesting(() => beaconOf(''))
    expect(extOf(marvisExt(account()))['qimei36']).toBeUndefined()

    resetMarvisNative()
    resetMarvisQimeiForTesting()
    process.env['MARVIS_QIMEI_SCAN'] = '1'
    expect(extOf(marvisExt(account()))['qimei36']).toBe(D)
  })

  it('honours the test isolation switch even when a cache file exists', async () => {
    process.env['MARVIS_QIMEI_DISABLE'] = '1'
    await writeFile(join(dir, 'qimei36.txt'), `${B}\n`, 'utf8')
    setMarvisBeaconLoaderForTesting(() => beaconOf(C))
    resetMarvisNative()
    expect(extOf(marvisExt(account()))['qimei36']).toBeUndefined()
  })
})

describe('qimei36 source validation', () => {
  const UPPER = 'ABCDEF0123456789ABCDEF0123456789ABCD'

  it('normalizes a valid uppercase value with surrounding whitespace to lowercase', () => {
    process.env['MARVIS_QIMEI36'] = `  ${UPPER}\t`
    expect(extOf(marvisExt(account()))['qimei36']).toBe(UPPER.toLowerCase())
  })

  it('rejects internal whitespace, wrong lengths and non-hex, falling through to the file', async () => {
    // 内部空白：trim 不会去掉它，必须整串拒绝。
    process.env['MARVIS_QIMEI36'] = `${A.slice(0, 18)} ${A.slice(18)}`
    await writeFile(join(dir, 'qimei36.txt'), `${B}\n`, 'utf8')
    setMarvisBeaconLoaderForTesting(() => beaconOf(''))
    expect(extOf(marvisExt(account()))['qimei36']).toBe(B)
  })

  it('skips an invalid qimei36.txt and continues with qimei.txt', async () => {
    await writeFile(join(dir, 'qimei36.txt'), `${'a'.repeat(40)}\n`, 'utf8')
    await writeFile(join(dir, 'qimei.txt'), `${C}\n`, 'utf8')
    setMarvisBeaconLoaderForTesting(() => beaconOf(''))
    expect(extOf(marvisExt(account()))['qimei36']).toBe(C)
  })

  it('ignores 37 to 40 hex values, short values and non-hex values', async () => {
    for (const bad of ['a'.repeat(37), 'a'.repeat(40), 'a'.repeat(35), 'z'.repeat(36), '']) {
      process.env['MARVIS_QIMEI36'] = bad
      resetMarvisNative()
      resetMarvisQimeiForTesting()
      setMarvisBeaconLoaderForTesting(() => beaconOf(''))
      expect(extOf(marvisExt(account()))['qimei36'], bad).toBeUndefined()
    }
  })

  it('never serializes an invalid qimei36 into the ext', () => {
    process.env['MARVIS_QIMEI36'] = 'x'.repeat(36)
    const ext = extOf(marvisExt(account()))
    expect(ext['qimei36']).toBeUndefined()
    // 诊断只写来源与原因，绝不回显那个值。
    expect(marvisUskeyStatus('auto').qimeiProblem).toContain('环境变量')
    expect(marvisUskeyStatus('auto').qimeiProblem).not.toContain('x'.repeat(36))
  })

  it('does not cache or persist an invalid SDK value', async () => {
    setMarvisBeaconLoaderForTesting(() => beaconOf('b'.repeat(40)))
    expect(extOf(marvisExt(account()))['qimei36']).toBeUndefined()
    // 第二级：换一个合法 SDK 值应立刻可用 —— 说明非法值没有占住缓存。
    resetMarvisNative()
    resetMarvisQimeiForTesting()
    setMarvisBeaconLoaderForTesting(() => beaconOf(C))
    expect(extOf(marvisExt(account()))['qimei36']).toBe(C)
    // 非法值也没有被写进文件。
    expect((await readFile(join(dir, 'qimei36.txt'), 'utf8')).trim()).toBe(C)
  })

  it('never truncates a 37-40 hex run to 36 in the scanner', async () => {
    const appData = join(dir, 'appdata')
    const logs = join(appData, 'Tencent', 'Marvis', 'Logs')
    await mkdir(logs, { recursive: true })
    await writeFile(join(logs, 'long.log'), `qimei36: ${'d'.repeat(40)}\n`, 'utf8')
    process.env['APPDATA'] = appData
    process.env['MARVIS_QIMEI_SCAN'] = '1'
    setMarvisBeaconLoaderForTesting(() => beaconOf(''))
    expect(extOf(marvisExt(account()))['qimei36']).toBeUndefined()

    // 对照：恰好 36 位才认。
    resetMarvisNative()
    resetMarvisQimeiForTesting()
    await writeFile(join(logs, 'exact.log'), `qimei36: ${D}\n`, 'utf8')
    expect(extOf(marvisExt(account()))['qimei36']).toBe(D)
  })

  it('stops scanning once the file budget is exhausted', async () => {
    const appData = join(dir, 'appdata')
    const logs = join(appData, 'Tencent', 'Marvis', 'Logs')
    await mkdir(logs, { recursive: true })
    await writeFile(join(logs, 'a.log'), 'no match here\n', 'utf8')
    await writeFile(join(logs, 'b.log'), `qimei36: ${D}\n`, 'utf8')
    process.env['APPDATA'] = appData
    process.env['MARVIS_QIMEI_SCAN'] = '1'
    process.env['MARVIS_QIMEI_SCAN_MAX_FILES'] = '1'
    setMarvisBeaconLoaderForTesting(() => beaconOf(''))
    expect(extOf(marvisExt(account()))['qimei36']).toBeUndefined()
    expect(marvisUskeyStatus('auto').qimeiProblem).toContain('预算')
  })

  it('stops scanning once the byte budget is exhausted', async () => {
    const appData = join(dir, 'appdata')
    const logs = join(appData, 'Tencent', 'Marvis', 'Logs')
    await mkdir(logs, { recursive: true })
    await writeFile(join(logs, 'big.log'), `padding-${'x'.repeat(64)}\nqimei36: ${D}\n`, 'utf8')
    process.env['APPDATA'] = appData
    process.env['MARVIS_QIMEI_SCAN'] = '1'
    process.env['MARVIS_QIMEI_SCAN_MAX_BYTES'] = '8'
    setMarvisBeaconLoaderForTesting(() => beaconOf(''))
    expect(extOf(marvisExt(account()))['qimei36']).toBeUndefined()
    expect(marvisUskeyStatus('auto').qimeiProblem).toContain('预算')
  })
})

describe('uskey source selection with qimei36', () => {
  it('signs a 504-character local ticket in auto mode without touching the SDK', () => {
    process.env['MARVIS_QIMEI36'] = A
    const ctx = marvisContext('main-auto')
    const ticket = marvisUskeyTicket('marvisAgentTag=main', { ...account(), guid: 'g'.repeat(32) }, 'auto')
    expect(ticket.source).toBe('local')
    expect(ticket.uskey).toHaveLength(504)
    expect(ticket.dir).toBeUndefined()
    expect(ticket.reason).toContain('本地现签')
    // 聊天 ext 用同一张票；fake beacon 的 getUskey 会抛错，能走到这里就证明没调它。
    const ext = extOf(marvisExt(account(), ctx))
    expect(ext['uskey']).toHaveLength(504)
  })

  it('reports local as the active backend, and native when only the SDK is left', () => {
    process.env['MARVIS_QIMEI36'] = A
    setMarvisBeaconLoaderForTesting(() => beaconOf(''))
    expect(marvisUskeyStatus('auto')).toMatchObject({ active: 'local' })
    expect(marvisUskeyStatus('auto').reason).toContain('本地')

    resetMarvisNative()
    resetMarvisQimeiForTesting()
    delete process.env['MARVIS_QIMEI36']
    setMarvisBeaconLoaderForTesting(() => beaconOf(''))
    expect(marvisUskeyStatus('auto').active).toBe('native')
    // native 模式压根不看本地签票。
    expect(marvisUskeyStatus('native').active).toBe('native')
  })

  it('fails closed instead of minting a random ticket when no source can sign', () => {
    setMarvisBeaconLoaderForTesting(() => null)
    expect(() => marvisUskeyTicket('marvisAgentTag=main', account(), 'auto')).toThrow(/不会使用随机票/u)
    expect(marvisUskeyStatus('auto').active).toBeNull()
  })

  it('native mode never signs locally even when qimei36 is present', () => {
    process.env['MARVIS_QIMEI36'] = A
    setMarvisBeaconLoaderForTesting(() => null)
    expect(() => marvisUskeyTicket('marvisAgentTag=main', account(), 'native')).toThrow(/native 模式/u)
  })
})
