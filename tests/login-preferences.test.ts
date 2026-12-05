/**
 * 自动开浏览器偏好（阶段 A2-1）：默认开、只有显式 false 关。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  autoOpenBrowser, clearLoginPreferencesCache, loginPreferencesPath,
  parseAutoOpen, setAutoOpenBrowser,
} from '../src/login-preferences.ts'

let root: string
let env: NodeJS.ProcessEnv

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'xdpool-loginprefs-'))
  env = { DSH_HOME: root }
  clearLoginPreferencesCache()
})
afterEach(() => {
  clearLoginPreferencesCache()
  rmSync(root, { recursive: true, force: true })
})

describe('parseAutoOpen', () => {
  it('只有布尔 false 才算关', () => {
    expect(parseAutoOpen({ autoOpen: false })).toBe(false)
    expect(parseAutoOpen({ autoOpen: 'false' })).toBe(true)
    expect(parseAutoOpen({ autoOpen: 0 })).toBe(true)
    expect(parseAutoOpen({})).toBe(true)
    expect(parseAutoOpen(null)).toBe(true)
    expect(parseAutoOpen([])).toBe(true)
  })
})

describe('autoOpenBrowser', () => {
  it('缺文件时默认开', () => {
    expect(autoOpenBrowser(env)).toBe(true)
  })

  it('显式 false 关，且写后同进程立刻生效', () => {
    setAutoOpenBrowser(false, env)
    expect(autoOpenBrowser(env)).toBe(false)
    // 文件内容是规范化的 JSON
    expect(JSON.parse(readFileSync(loginPreferencesPath(env), 'utf8'))).toEqual({ autoOpen: false })
  })

  it('损坏的文件不会让登录失败，按开处理', () => {
    const path = loginPreferencesPath(env)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, '{ not json', 'utf8')
    clearLoginPreferencesCache()
    expect(autoOpenBrowser(env)).toBe(true)
  })

  it('清缓存后能读到外部改动', () => {
    setAutoOpenBrowser(false, env)
    setAutoOpenBrowser(true, env)
    expect(autoOpenBrowser(env)).toBe(true)
    clearLoginPreferencesCache()
    expect(autoOpenBrowser(env)).toBe(true)
  })
})
