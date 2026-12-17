/**
 * Marvis routes: sign in, paste a callback, read the wallet.
 *
 * THREE DOORS, because the environment decides which one works:
 *
 *   - `POST /marvis/login` opens an isolated browser and drives QQ or WeChat there. This is the
 *     one that "just works" on a desktop.
 *   - `POST /marvis/paste` takes a callback URL — the only door on a machine with no browser, or
 *     where the driving browser is blocked by security software.
 *   - `POST /marvis/browser` is for the card's own two buttons; the body says which login type.
 *
 * @module dsh-xdpool/marvis-routes
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import {
  POOL_MARVIS_LOGIN_PATH,
  POOL_MARVIS_NATIVE_PATH,
  POOL_MARVIS_OPTIONS_PATH,
  POOL_MARVIS_PASTE_PATH,
  POOL_MARVIS_SESSION_PATH,
  POOL_MARVIS_WALLET_PATH,
} from './status-paths.ts'
import {
  ensureMarvisNative,
  marvisNativeStatus,
  marvisUskeyStatus,
  normalizeMarvisUskeyMode,
  type MarvisUskeyMode,
} from './marvis-protocol.ts'
import { originTrusted, type TrustedHosts } from './origin-trust.ts'
import { browserLogin } from './marvis-login.ts'
import { deviceGuid } from './marvis-device.ts'
import { exchangeCode, extractCode } from './marvis-session.ts'
import { readMarvisAccounts, removeAllMarvisAccounts, removeMarvisAccount, saveMarvisAccount } from './marvis-store.ts'
import {
  marvisWallet,
  normalizeFirstLineMode,
  normalizeFirstLineText,
  type MarvisFirstLineMode,
  type MarvisFirstLineOption,
} from './marvis-upstream.ts'
import { MARVIS_MODELS } from './marvis-models.ts'

/** The routes' dependencies. */
export interface MarvisRouteOptions {
  /** The accounts, so the card can show them. */
  accounts: () => Promise<readonly { openid: string; nickname?: string; loginType: string }[]>
  /** Called after a successful sign-in, so the adapter sees it without a restart. */
  adopted: () => void
  /** 当前的首行改写与 uskey 模式配置。 */
  options: () => Promise<MarvisFirstLineOption & { uskeyMode?: MarvisUskeyMode }>
  /** 写入配置；只带了的字段才改。 */
  saveOptions: (patch: {
    mode?: MarvisFirstLineMode
    text?: string
    uskeyMode?: MarvisUskeyMode
  }) => Promise<void>
  trustedHosts?: () => TrustedHosts
}

/** Write JSON. */
function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

/** Read a JSON body, or an empty object. */
async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  if (chunks.length === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

/** The safe message of an unknown error. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Mount the Marvis routes. */
export function registerMarvisRoutes(ctx: Context, deps: MarvisRouteOptions): void {
  ctx.effect(() => {
    const trust = (req: IncomingMessage): boolean => originTrusted(req, deps.trustedHosts?.() ?? [])

    /** The session: what is stored, and how to forget it. */
    const disposeSession = ctx.webServer.register({
      kind: 'exact',
      path: POOL_MARVIS_SESSION_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!trust(req)) return json(res, 403, { error: 'origin-not-trusted' })
        try {
          if (req.method === 'DELETE') {
            const body = await readBody(req)
            const openid = typeof body['openid'] === 'string' ? body['openid'] : ''
            if (openid === '') await removeAllMarvisAccounts()
            else await removeMarvisAccount(openid)
            deps.adopted()
            return json(res, 200, { ok: true, accounts: await deps.accounts() })
          }
          if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
          const accounts = await deps.accounts()
          return json(res, 200, {
            ok: true,
            signedIn: accounts.length > 0,
            accounts,
            models: MARVIS_MODELS.map(model => ({ id: model.id, name: model.name })),
            /** The device this machine presents; shown so a support thread can compare. */
            guid: deviceGuid(),
          })
        } catch (error: unknown) {
          return json(res, 500, { error: messageOf(error) })
        }
      },
    })

    /** Sign in through a browser this process drives. */
    const disposeLogin = ctx.webServer.register({
      kind: 'exact',
      path: POOL_MARVIS_LOGIN_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!trust(req)) return json(res, 403, { error: 'origin-not-trusted' })
        try {
          /**
           * 登录前后各静默检测一次：出票组件是客户端自带的二进制，先把它们缓存到本地，
           * 之后用户卸掉客户端也不影响。失败不阻断登录 —— 只是拿不到真指纹。
           */
          ensureMarvisNative()
          const body = await readBody(req)
          const loginType = body['loginType'] === 'WX' ? 'WX' : 'QC'
          const result = await browserLogin({ loginType })
          if (!result.ok || result.code === undefined) {
            return json(res, 200, { ok: false, reason: result.reason ?? '没有拿到授权码' })
          }
          const account = await exchangeCode({
            code: result.code,
            loginType,
            guid: deviceGuid(),
            ...(result.state === undefined ? {} : { state: result.state }),
          })
          await saveMarvisAccount(account)
          deps.adopted()
          return json(res, 200, {
            ok: true,
            signedIn: true,
            ...(account.nickname === undefined ? {} : { nickname: account.nickname }),
            accounts: await deps.accounts(),
          })
        } catch (error: unknown) {
          return json(res, 200, { ok: false, reason: messageOf(error) })
        }
      },
    })

    /** Paste a callback URL — the door for a machine with no driveable browser. */
    const disposePaste = ctx.webServer.register({
      kind: 'exact',
      path: POOL_MARVIS_PASTE_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        if (!trust(req)) return json(res, 403, { error: 'origin-not-trusted' })
        try {
          /** 粘贴回调这条路同样先静默缓存出票组件。 */
          ensureMarvisNative()
          const body = await readBody(req)
          const raw = typeof body['callback'] === 'string' ? body['callback'] : ''
          const loginType = body['loginType'] === 'WX' ? 'WX' : 'QC'
          const code = extractCode(raw)
          if (code === undefined) {
            return json(res, 200, {
              ok: false,
              reason: '这段内容里找不到授权码。请把地址栏里那条 …marvis_oauth?code=… 整条粘贴进来',
            })
          }
          /** `state` travels verbatim: QQ's is a decimal and the service compares the string. */
          let state: string | undefined
          try {
            state = new URL(raw).searchParams.get('state') ?? undefined
          } catch {
            state = undefined
          }
          const account = await exchangeCode({
            code,
            loginType,
            guid: deviceGuid(),
            ...(state === undefined ? {} : { state }),
          })
          await saveMarvisAccount(account)
          deps.adopted()
          return json(res, 200, {
            ok: true,
            signedIn: true,
            ...(account.nickname === undefined ? {} : { nickname: account.nickname }),
            accounts: await deps.accounts(),
          })
        } catch (error: unknown) {
          return json(res, 200, { ok: false, reason: messageOf(error) })
        }
      },
    })

    /**
     * The wallet: charged tokens used and left — PER ACCOUNT.
     *
     * Every account has its own daily allowance, so `accounts` carries one row each. The
     * top-level fields stay the first account's, for readers written before the list existed.
     */
    const disposeWallet = ctx.webServer.register({
      kind: 'exact',
      path: POOL_MARVIS_WALLET_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
        if (!trust(req)) return json(res, 403, { error: 'origin-not-trusted' })
        try {
          const accounts = await readMarvisAccounts()
          const account = accounts[0]
          if (account === undefined) return json(res, 200, { ok: false, signedIn: false })
          const wallets = await Promise.all(accounts.map(async entry => ({
            openid: entry.openid,
            ...(entry.nickname === undefined ? {} : { nickname: entry.nickname }),
            loginType: entry.loginType,
            ...(entry.expiresAt > 0 ? { expiresAt: entry.expiresAt } : {}),
            ...(await marvisWallet(entry)),
          })))
          const wallet = wallets[0] ?? await marvisWallet(account)
          return json(res, 200, {
            ok: wallet.error === undefined,
            signedIn: true,
            ...wallet,
            ...(wallet.error === undefined ? {} : { error: wallet.error }),
            accounts: wallets,
          })
        } catch (error: unknown) {
          return json(res, 200, { ok: false, signedIn: true, error: messageOf(error) })
        }
      },
    })

    /**
     * 首行改写设置。
     *
     * GET 给卡片回填当前值，POST 写回设置 —— 两条都走同一份 `deps`，所以卡片上看到的就是
     * 宿主下一次请求真正会用到的值。
     */
    const disposeOptions = ctx.webServer.register({
      kind: 'exact',
      path: POOL_MARVIS_OPTIONS_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!trust(req)) return json(res, 403, { error: 'origin-not-trusted' })
        try {
          if (req.method === 'GET') {
            const current = await deps.options()
            const uskeyMode = normalizeMarvisUskeyMode(current.uskeyMode)
            return json(res, 200, {
              ok: true,
              mode: normalizeFirstLineMode(current.mode),
              text: current.text,
              effective: normalizeFirstLineText(current.text),
              uskeyMode,
              uskey: marvisUskeyStatus(uskeyMode),
            })
          }
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          const body = await readBody(req)
          await deps.saveOptions({
            ...(typeof body['mode'] === 'string' ? { mode: normalizeFirstLineMode(body['mode']) } : {}),
            ...(typeof body['text'] === 'string' ? { text: body['text'] } : {}),
            ...(body['uskeyMode'] !== undefined ? { uskeyMode: normalizeMarvisUskeyMode(body['uskeyMode']) } : {}),
          })
          const next = await deps.options()
          const uskeyMode = normalizeMarvisUskeyMode(next.uskeyMode)
          return json(res, 200, {
            ok: true,
            mode: normalizeFirstLineMode(next.mode),
            text: next.text,
            effective: normalizeFirstLineText(next.text),
            uskeyMode,
            uskey: marvisUskeyStatus(uskeyMode),
          })
        } catch (error: unknown) {
          return json(res, 500, { error: messageOf(error) })
        }
      },
    })

    /**
     * 本地签名组件。
     *
     * GET 只回答现状（一个字节都不动）；POST 强制重新检测并静默拷贝 —— 卡片上的「重新检测」
     * 就是它。组件是腾讯 Marvis 客户端自带的二进制，所以插件包里不带任何腾讯二进制文件，
     * 只从用户机器上的安装目录取。
     */
    const disposeNative = ctx.webServer.register({
      kind: 'exact',
      path: POOL_MARVIS_NATIVE_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!trust(req)) return json(res, 403, { error: 'origin-not-trusted' })
        try {
          if (req.method === 'GET') return json(res, 200, { ok: true, ...marvisNativeStatus() })
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          return json(res, 200, { ok: true, ...ensureMarvisNative({ force: true }) })
        } catch (error: unknown) {
          return json(res, 500, { error: messageOf(error) })
        }
      },
    })

    return () => {
      disposeNative()
      disposeOptions()
      disposeWallet()
      disposePaste()
      disposeLogin()
      disposeSession()
    }
  })
}
