/**
 * 回归守卫：shipped `vendor/channel-pack/pack.js` 的 Raccoon 模块初始化顺序。
 *
 * 历史缺陷：`raccoon-product.ts` 从 `raccoon.ts` 导入常量，与 `raccoon.ts`
 * 导入 `RACCOON` 形成运行时循环；esbuild 先执行 `raccoon-product.ts` 顶层，
 * 导致 `RACCOON.apiBase` / `RACCOON.phoneCipherSecret` 读到尚未赋值的
 * `RACCOON_API_BASE` / `RACCOON_PHONE_CIPHER_SECRET`（均为 `undefined`）。
 *
 * 本测试在隔离子进程中加载真实构建产物 `pack.js`，通过 `apply` 注册的
 * `raccoonAuth` 服务检查产品配置，并真实启动本地登录页生成二维码，捕获
 * 传给二维码编码器的 URL 文本。
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const packUrl = pathToFileURL(join(root, 'vendor', 'channel-pack', 'pack.js')).href
const RESULT_MARKER = '__XDPOOL_RACCOON_PACK_JSON__'

const CHILD_SCRIPT = String.raw`
const targetUrl = process.argv[1]
const result = { apiBase: null, phoneCipherSecret: null, qrUrls: [], pageOk: false, error: null }

const originalEncode = TextEncoder.prototype.encode
TextEncoder.prototype.encode = function (input) {
  if (typeof input === 'string' && input.startsWith('https://xiaohuanxiong.com/login/mp')) result.qrUrls.push(input)
  return originalEncode.call(this, input)
}

const originalFetch = globalThis.fetch
globalThis.fetch = async function (input, init) {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input && input.url
  if (typeof url === 'string' && url.includes('/api/iam/v1/auth/mp/qrcode')) {
    return new Response(JSON.stringify({
      code: 'OK',
      message: 'success',
      request_id: 'req-test',
      data: {
        qrcode_code: 'qr-test-123',
        scan_path: '/login/mp',
        expires_in: 300,
        poll_interval: 2,
        status: 'pending',
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  return originalFetch.call(this, input, init)
}

const noop = () => {}
const disposers = []
const provided = new Map()
const logger = { info: noop, warn: noop, error: noop, debug: noop, trace: noop, log: noop, child: () => logger }
const credentialsBase = {
  resolve: async () => undefined,
  describe: async () => ({ source: 'none', writable: true }),
  set: async () => {},
  unset: async () => {},
}
const credentials = new Proxy(credentialsBase, {
  get(t, k) { if (k in t) return t[k]; return async () => undefined },
})
const target = {
  llm: {
    registerAdapter() { return { dispose: noop } },
    registerConfigurableProviders() { return { dispose: noop } },
    listProviders() { return [] },
    async listModels() { return [] },
  },
  credentials,
  logger,
  settings: {},
  commands: { register() { return { dispose: noop } }, unregister: noop, list() { return [] } },
  effect(fn) {
    const d = fn()
    if (typeof d === 'function') disposers.push(d)
    else if (d && typeof d.dispose === 'function') disposers.push(() => d.dispose())
    return () => {}
  },
  inject() { return () => {} },
  provide(name, value) { provided.set(name, value); target[name] = value },
  reflect: { provide(name, value) { provided.set(name, value); target[name] = value; return () => {} } },
  get(name) { return target[name] },
  on() { return () => {} },
  once() { return () => {} },
  off() {},
  emit() {},
  setMaxListeners() {},
}
const ctx = new Proxy(target, {
  get(t, k, r) { if (typeof k === 'symbol' || k in t) return Reflect.get(t, k, r); return undefined },
})

function runDisposers() {
  for (let i = disposers.length - 1; i >= 0; i--) {
    try { disposers[i]() } catch {}
  }
}

try {
  const mod = await import(targetUrl)
  mod.apply(ctx, { disableOpencode: true })
  const auth = provided.get('raccoonAuth')
  if (!auth || !auth.product) throw new Error('raccoonAuth service was not registered by pack.js')
  result.apiBase = typeof auth.product.apiBase === 'string' ? auth.product.apiBase : null
  result.phoneCipherSecret = typeof auth.product.phoneCipherSecret === 'string' ? auth.product.phoneCipherSecret : null
  const flow = await auth.startLogin()
  try {
    const response = await fetch(flow.loginUrl)
    const html = await response.text()
    result.pageOk = response.status === 200
      && html.includes('id="qrBox"') && html.includes('<svg')
      && html.includes('id="tabBrowser"') && html.includes('id="doAuthorize"')
  } finally {
    flow.result.catch(() => {})
    await flow.close()
  }
} catch (error) {
  result.error = error && typeof error.stack === 'string' ? error.stack : String(error)
} finally {
  runDisposers()
}

process.stdout.write('\n' + ${JSON.stringify(RESULT_MARKER)} + JSON.stringify(result) + '\n', () => {
  process.exit(result.error ? 1 : 0)
})
`

describe('Raccoon 构建产物初始化顺序回归', () => {
  it('pack.js 中 RACCOON.apiBase / phoneCipherSecret 已初始化，二维码 URL 不含 undefined', () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'xdpool-raccoon-pack-'))
    try {
      const run = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD_SCRIPT, packUrl], {
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          HOME: homeDir,
          USERPROFILE: homeDir,
          DSH_HOME: join(homeDir, '.dsh'),
          XDG_CONFIG_HOME: join(homeDir, '.config'),
          XDG_DATA_HOME: join(homeDir, '.local', 'share'),
        },
      })
      const idx = run.stdout.lastIndexOf(RESULT_MARKER)
      expect(run.status, `stderr:\n${run.stderr}\nstdout:\n${run.stdout}`).toBe(0)
      expect(idx, run.stdout).toBeGreaterThanOrEqual(0)
      const parsed = JSON.parse(run.stdout.slice(idx + RESULT_MARKER.length).split(/\r?\n/)[0]!) as {
        apiBase: string | null
        phoneCipherSecret: string | null
        qrUrls: string[]
        pageOk: boolean
        error: string | null
      }
      expect(parsed.error).toBeNull()
      expect(parsed.apiBase).toBe('https://xiaohuanxiong.com')
      expect(typeof parsed.phoneCipherSecret).toBe('string')
      expect(parsed.phoneCipherSecret!.length).toBeGreaterThan(0)
      expect(parsed.pageOk).toBe(true)
      expect(parsed.qrUrls.length).toBeGreaterThan(0)
      for (const url of parsed.qrUrls) {
        expect(url).not.toContain('undefined')
        expect(url).toMatch(/^https:\/\/xiaohuanxiong\.com\/login\/mp\?code=qr-test-123&appname=.*&source=platform$/u)
      }
    } finally {
      rmSync(homeDir, { recursive: true, force: true })
    }
  }, 60_000)
})
