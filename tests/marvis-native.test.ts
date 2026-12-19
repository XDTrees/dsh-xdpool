import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MARVIS_NATIVE_PLATFORM_REASON,
  compareVersionNames,
  ensureMarvisNative,
  expandNativeDirs,
  marvisInstallRoots,
  marvisNativeStatus,
  marvisRootFromIcon,
  parseRegistryQuery,
  windowsPowerShellEnv,
} from '../src/marvis-protocol.ts'
import { join } from 'node:path'

/**
 * 签名组件的自动发现。
 *
 * 这四个文件是腾讯 Marvis 客户端自带的二进制，插件包里不带；能不能找到它们，决定了 uskey
 * 是不是真签出来的。这里守三件事：注册表怎么认、安装目录怎么展开、非 Windows 怎么说。
 */

/** `reg query <Uninstall> /s` 的真实输出片段。 */
const REG_OUTPUT = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Marvis

    DisplayName    REG_SZ    Tencent Marvis
    DisplayVersion    REG_SZ    1.60.3400.408
    InstallLocation    REG_SZ    "C:\\Program Files\\Tencent\\Marvis"

HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Unrelated

    DisplayName    REG_SZ    Some Other App
    InstallLocation    REG_SZ    C:\\Program Files\\Other

HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{GUID}

    DisplayName    REG_SZ    QQ
    InstallLocation    REG_SZ    D:\\Tencent\\QQ
`

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('reading the uninstall hive', () => {
  it('parses key paths and their values', () => {
    const keys = parseRegistryQuery(REG_OUTPUT)
    const marvis = keys['HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Marvis']
    expect(marvis?.['DisplayName']).toBe('Tencent Marvis')
    expect(marvis?.['DisplayVersion']).toBe('1.60.3400.408')
  })

  it('picks only Marvis entries, and cleans the quoted path', () => {
    const roots = marvisInstallRoots(parseRegistryQuery(REG_OUTPUT))
    expect(roots).toEqual(['C:\\Program Files\\Tencent\\Marvis'])
    // 不相关的应用不会被当成 Marvis。
    expect(roots).not.toContain('C:\\Program Files\\Other')
    expect(roots).not.toContain('D:\\Tencent\\QQ')
  })

  it('finds an install whose DisplayName is pure Chinese', () => {
    // 中文包的 DisplayName 里根本没有 "Marvis"，只认名字会漏扫。
    const output = `
HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{ABCD}

    DisplayName    REG_SZ    腾讯智能助手
    InstallLocation    REG_SZ    C:\\Program Files\\Tencent\\Marvis
    DisplayIcon    REG_SZ    C:\\Program Files\\Tencent\\Marvis\\Marvis.exe
`
    expect(marvisInstallRoots(parseRegistryQuery(output)))
      .toEqual(['C:\\Program Files\\Tencent\\Marvis'])
  })

  it('uses DisplayIcon when InstallLocation is missing', () => {
    const output = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Something

    DisplayName    REG_SZ    Tencent Marvis
    DisplayIcon    REG_SZ    D:\\Apps\\Marvis\\Marvis.exe
`
    // 有的安装项只写 DisplayIcon；图标所在目录就是安装根目录（参考项目实测踩到的漏扫）。
    expect(marvisInstallRoots(parseRegistryQuery(output))).toEqual(['D:\\Apps\\Marvis'])
  })

  it('derives the install root from the official Application\\Uninstall.exe icon', () => {
    expect(marvisRootFromIcon('D:\\Apps\\Marvis\\Application\\Uninstall.exe')).toBe('D:\\Apps\\Marvis')
    expect(marvisRootFromIcon('"D:\\Apps\\Marvis\\Application\\Uninstall.exe",0')).toBe('D:\\Apps\\Marvis')
    expect(marvisRootFromIcon('D:\\Apps\\Marvis\\Application\\1.60.3400.408\\Marvis.exe')).toBe('D:\\Apps\\Marvis')
    expect(marvisRootFromIcon('"D:\\Apps\\Marvis\\Marvis.exe"')).toBe('D:\\Apps\\Marvis')
    expect(marvisRootFromIcon('')).toBe('')
  })

  it('prefers InstallLocation over DisplayIcon when both exist', () => {
    const output = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Marvis

    DisplayName    REG_SZ    Tencent Marvis
    InstallLocation    REG_SZ    E:\\Marvis
    DisplayIcon    REG_SZ    D:\\Other\\Marvis\\Marvis.exe
`
    expect(marvisInstallRoots(parseRegistryQuery(output))).toEqual(['E:\\Marvis'])
  })
})

describe('expanding an install root', () => {
  it('tries the root itself and win32-native, without blowing up on a missing Application dir', () => {
    const root = join('C:\\', 'NoSuchMarvis')
    const dirs = expandNativeDirs(root)
    expect(dirs).toContain(root)
    expect(dirs).toContain(join(root, 'win32-native'))
    // 没有 Application 目录时不该抛，也不该编出路径。
    expect(dirs).toHaveLength(2)
  })
})

describe('ordering version directories', () => {
  it('compares numerically, so 1.60.3400.10 beats 1.60.3400.9', () => {
    const versions = ['1.60.3400.9', '1.60.3400.10', '1.60.3400.2']
    expect(versions.sort(compareVersionNames)).toEqual(['1.60.3400.2', '1.60.3400.9', '1.60.3400.10'])
    // 字符串排序会把 .10 排到 .9 前面 —— 那正是「最新版本先试」会试错版本的原因。
    expect(versions.sort()).not.toEqual(['1.60.3400.2', '1.60.3400.9', '1.60.3400.10'])
  })

  it('treats missing segments as zero, and stays deterministic otherwise', () => {
    expect(compareVersionNames('1.2', '1.2.0')).toBeLessThan(0)
    expect(compareVersionNames('2.0', '1.9')).toBeGreaterThan(0)
    expect(compareVersionNames('beta', 'alpha')).toBeGreaterThan(0)
  })
})

describe('the platform gate', () => {
  it('answers the Windows-only message and never scans elsewhere', () => {
    const original = process.platform
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    try {
      const status = marvisNativeStatus()
      expect(status.ready).toBe(false)
      expect(status.reason).toBe(MARVIS_NATIVE_PLATFORM_REASON)
      expect(status.missing.length).toBe(4)
      // 幂等：再调一次还是同一句话，不会去碰注册表 / 磁盘。
      expect(ensureMarvisNative({ force: true }).reason).toBe(MARVIS_NATIVE_PLATFORM_REASON)
    } finally {
      Object.defineProperty(process, 'platform', { value: original, configurable: true })
    }
  })
})

describe('the signature check environment', () => {
  it('drops an inherited PowerShell 7 module path so Windows PowerShell 5.1 can autoload its own', () => {
    // 实测：PS7 的 PSModulePath 在前时，5.1 的 Microsoft.PowerShell.Security 加载失败，
    // Get-AuthenticodeSignature 变成 Unavailable，官方签名文件也会被拒绝。
    const env = windowsPowerShellEnv({
      PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules',
      PATH: 'C:\\Windows\\System32',
      SystemRoot: 'C:\\Windows',
    })
    expect(env['PSModulePath']).toBeUndefined()
    expect(env['PATH']).toBe('C:\\Windows\\System32')
    expect(env['SystemRoot']).toBe('C:\\Windows')
  })
})
