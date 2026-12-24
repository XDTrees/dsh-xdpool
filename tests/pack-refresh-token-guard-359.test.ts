/**
 * 一次不含 `refreshToken` 的续期响应，不能把可用凭据换成空的。
 *
 * `BuddyAuth.refreshCredential()` 把响应字段原样写回，而 `parseTokenData()`
 * 对缺失字段返回 `""`。上游只要有一次没回 `refreshToken`（或回了一串空白），
 * 旧 token 就被覆盖成空串 —— 旧的那份已经花掉、新的那份续不了任何东西，
 * 账号只能重新登录。这是单向门，不是「稍后重试」。
 *
 * 这里测两层：脚本本身幂等且 `--check` 只读；以及从真实 `pack.js` 抽出的
 * `refreshCredential()` 在四种响应形状下的行为（照 `tests/codearts-quota-cooling.test.ts`
 * 的做法执行包内源码，而不是对着字符串许愿）。
 */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const PACK = join(root, 'vendor', 'channel-pack', 'pack.js')
const SCRIPT = join(root, 'tools', 'patch-pack-buddy-refresh-token-guard.mjs')
const MARKER = '// [xdpool-local] 空值保护（3.5.9）'

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** A throwaway tree shaped as the script expects: `<dir>/vendor/channel-pack/pack.js`. */
function tree(packText: string): { dir: string; target: string } {
  const dir = mkdtempSync(join(tmpdir(), 'xdpool-token-guard-'))
  mkdirSync(join(dir, 'vendor', 'channel-pack'), { recursive: true })
  const target = join(dir, 'vendor', 'channel-pack', 'pack.js')
  writeFileSync(target, packText)
  return { dir, target }
}

function run(dir: string, ...args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: 'utf8' })
}

/** 未经本补丁的 `refreshCredential()`：四字段无条件写回。 */
const UNPATCHED = [
  'var BuddyAuth = class {',
  '  async refreshCredential(credential) {',
  '    const token = await refreshToken(credential, this.fetchImpl, void 0, this.product);',
  '    return {',
  '      ...credential,',
  '      access_token: token.accessToken,',
  '      refresh_token: token.refreshToken,',
  '      expires_at: token.expiresAt,',
  '      refresh_expires_at: token.refreshExpiresAt,',
  '      token_type: token.tokenType,',
  '      scope: token.scope',
  '    };',
  '  }',
  '};',
  '',
].join('\n')

describe('patch-pack-buddy-refresh-token-guard 幂等', () => {
  it('只应用一次，重复运行字节不变', () => {
    const { dir, target } = tree(UNPATCHED)
    const first = run(dir)
    expect(first.status, first.stderr).toBe(0)
    const afterFirst = readFileSync(target, 'utf8')
    expect(afterFirst).toContain(MARKER)
    expect(afterFirst).toContain('token.refreshToken.trim().length > 0')

    const second = run(dir)
    expect(second.status, second.stderr).toBe(0)
    expect(readFileSync(target, 'utf8')).toBe(afterFirst)
  })

  it('--check 只报告，不改文件', () => {
    const { dir, target } = tree(UNPATCHED)
    const before = sha(readFileSync(target, 'utf8'))
    const missing = run(dir, '--check')
    expect(missing.status).toBe(1)
    expect(missing.stdout).toContain('missing')
    expect(sha(readFileSync(target, 'utf8'))).toBe(before)

    run(dir)
    const present = run(dir, '--check')
    expect(present.status).toBe(0)
    expect(present.stdout).toContain('present')
  })

  it('锚点消失时拒绝写入（不能盲改）', () => {
    const { dir, target } = tree('// pack.js changed shape\n')
    const result = run(dir)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(/re-derive the patch|refreshToken call/)
    expect(readFileSync(target, 'utf8')).toBe('// pack.js changed shape\n')
  })
})

/**
 * 把真实包里的 `BuddyAuth.refreshCredential()` 抽出来执行。
 *
 * 方法体只依赖 `refreshToken()` 与 `this.fetchImpl` / `this.product`，所以用
 * 一个工厂把 `refreshToken` 注入作用域，再把 `this` 绑成空对象即可。取源码
 * 用本补丁的标记定位，避免抓到包里同名但属于其它渠道的实现。
 */
function loadRefreshCredential() {
  const text = readFileSync(PACK, 'utf8')
  const markerAt = text.indexOf(MARKER)
  if (markerAt < 0) throw new Error(`pack.js is missing ${MARKER} — run the guard script`)
  const methodAt = text.lastIndexOf('async refreshCredential(credential) {', markerAt)
  if (methodAt < 0) throw new Error('BuddyAuth.refreshCredential is missing above the marker')
  const open = text.indexOf('{', methodAt)
  let depth = 0
  let end = -1
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === '{') depth += 1
    else if (text[index] === '}') {
      depth -= 1
      if (depth === 0) { end = index + 1; break }
    }
  }
  if (end < 0) throw new Error('BuddyAuth.refreshCredential is not closed')
  const source = text.slice(methodAt, end)
  /* `method` is not a valid standalone expression; as an object literal it is. */
  const factory = new Function(
    'refreshToken',
    `return ({ ${source} }).refreshCredential;`,
  ) as unknown as (stub: unknown) => (credential: unknown) => Promise<Record<string, unknown>>
  return factory
}

const CREDENTIAL = {
  access_token: 'access-old',
  refresh_token: 'refresh-old',
  expires_at: '1700000000000',
  refresh_expires_at: '1900000000000',
  token_type: 'Bearer',
  scope: 'x',
  domain: 'copilot.tencent.com',
}

function refresher(answer: Record<string, unknown>) {
  const factory = loadRefreshCredential()
  /* `parseTokenData()` always hands back strings (and a `domain`), so the stub
     mirrors that shape — a missing field arrives as `""`, which is the case
     that matters here. */
  const parsed = {
    accessToken: '',
    refreshToken: '',
    expiresAt: '',
    refreshExpiresAt: '',
    tokenType: 'Bearer',
    scope: '',
    domain: '',
    ...answer,
  }
  const method = factory(async () => parsed)
  return async () => await method.call({ fetchImpl: undefined, product: undefined }, { ...CREDENTIAL })
}

describe('BuddyAuth.refreshCredential 不再把空值写回', () => {
  it('响应缺 refreshToken 字段时保留旧值', async () => {
    const next = await refresher({ accessToken: 'access-new', expiresAt: '1800000000000' })()
    expect(next['access_token']).toBe('access-new')
    expect(next['refresh_token']).toBe('refresh-old')
  })

  it('refreshToken 为空串或纯空白时保留旧值', async () => {
    for (const value of ['', '   ', '\t\n']) {
      const next = await refresher({
        accessToken: 'access-new',
        refreshToken: value,
        expiresAt: '1800000000000',
      })()
      expect(next['refresh_token'], JSON.stringify(value)).toBe('refresh-old')
    }
  })

  it('refreshToken 有效时才覆盖', async () => {
    const next = await refresher({
      accessToken: 'access-new',
      refreshToken: 'refresh-new',
      expiresAt: '1800000000000',
      refreshExpiresAt: '1950000000000',
    })()
    expect(next['refresh_token']).toBe('refresh-new')
    expect(next['refresh_expires_at']).toBe('1950000000000')
  })

  it('过期字段为空或不可解析时保留旧值', async () => {
    for (const value of ['', '  ', 'not-a-date']) {
      const next = await refresher({
        accessToken: 'access-new',
        refreshToken: 'refresh-new',
        expiresAt: value,
        refreshExpiresAt: value,
      })()
      expect(next['expires_at'], JSON.stringify(value)).toBe('1700000000000')
      expect(next['refresh_expires_at'], JSON.stringify(value)).toBe('1900000000000')
    }
  })

  it('access_token 为空时抛错，不写回半条凭据', async () => {
    for (const value of ['', '   ', undefined]) {
      const call = refresher({ accessToken: value, refreshToken: 'refresh-new' })
      await expect(call()).rejects.toThrow(/access_token/)
    }
  })

  it('正常响应仍然整条更新（不误伤）', async () => {
    const next = await refresher({
      accessToken: 'access-new',
      refreshToken: 'refresh-new',
      expiresAt: '1760000000000',
      refreshExpiresAt: '1960000000000',
    })()
    expect(next).toMatchObject({
      access_token: 'access-new',
      refresh_token: 'refresh-new',
      expires_at: '1760000000000',
      refresh_expires_at: '1960000000000',
      domain: 'copilot.tencent.com',
    })
  })
})

describe('仓库内的 pack.js 已经打上该补丁', () => {
  it('标记存在，且脚本 --check 通过', () => {
    const text = readFileSync(PACK, 'utf8')
    expect(text).toContain(MARKER)
    const check = spawnSync(process.execPath, [SCRIPT, '--check'], { cwd: root, encoding: 'utf8' })
    expect(check.status, check.stdout + check.stderr).toBe(0)
  })
})
