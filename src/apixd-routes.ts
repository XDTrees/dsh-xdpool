/**
 * The `/portal-api/*` routes the settings card calls.
 *
 * WHY THESE ROUTES EXIST AT ALL
 *
 * The browser cannot talk to apixd.top: the portal is a different origin with a
 * cookie the browser will not attach cross-site, and the key endpoints are
 * `POST`/`DELETE`. So the Host proxies the reads/writes the card needs, from ONE
 * file, on top of {@link ./apixd-portal.ts}. When the operator moves an upstream
 * path, this file does not change — the portal module does.
 *
 * SECURITY POSTURE
 *
 *  - Same origin gate as the rest of the pool (`originTrusted`), so another
 *    site cannot drive a key creation through the user's Host.
 *  - `Cache-Control: no-store` everywhere: a session-derived balance must never
 *    be served from a browser cache.
 *  - The session POST takes the cookie IN and returns only a boolean; the GET
 *    never returns it. Nothing here echoes a credential, and no error message
 *    is built from a response body.
 *
 * @module dsh-xdpool/apixd-routes
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import {
  APIXD_BOOTSTRAP_PATH,
  APIXD_CATALOG_PATH,
  APIXD_KEYS_PATH,
  APIXD_KEYS_TEST_PATH,
  APIXD_LOGIN_PATH,
  APIXD_MODELS_PATH,
  APIXD_REWARDS_PATH,
  APIXD_ROUTE_METRICS_PATH,
  APIXD_SESSION_PATH,
  APIXD_STATS_PATH,
} from './apixd.ts'
import { originTrusted, type TrustedHosts } from './origin-trust.ts'
import { readApixdSettingsSync, saveApixdSession } from './apixd-store.ts'
import {
  ApixdPortalError,
  createKeyForGroup,
  deleteKey,
  readAccountSnapshot,
  readBootstrap,
  readCatalog,
  readKeysSection,
  readApixdModelSelection,
  readRewardsSection,
  readRouteStatus,
  readStatsSection,
  reconcileKeyOwnership,
  saveApixdDisabledModels,
  signOutApixd,
  syncApixdModels,
  testApixdModel,
  testKey,
} from './apixd-portal.ts'
import { cancelApixdLogin, readApixdLoginStatus, startApixdLogin } from './apixd-login.ts'

export interface ApixdRouteOptions {
  trustedHosts?: () => TrustedHosts
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

/** Smallest possible body reader, capped so a hung request cannot pin memory. */
function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > 64 * 1024) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw === '') {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(raw) as unknown
        resolve(typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {})
      } catch {
        reject(new Error('invalid json'))
      }
    })
    req.on('error', reject)
  })
}

/** Map a portal failure onto an HTTP answer without leaking a body. */
function failure(res: ServerResponse, error: unknown): void {
  if (error instanceof ApixdPortalError) {
    const status = error.code === 'not-configured' ? 409 : error.status >= 400 && error.status < 600 ? error.status : 502
    json(res, status, { error: error.message, code: error.code })
    return
  }
  const message = error instanceof Error ? error.message : 'unknown error'
  json(res, 500, { error: message.slice(0, 120) })
}

export function registerApixdRoutes(ctx: Context, deps: ApixdRouteOptions = {}): void {
  ctx.effect(() => {
    const registered: (() => void)[] = []
    const register = (entry: Parameters<typeof ctx.webServer.register>[0]): (() => void) => {
      const dispose = ctx.webServer.register(entry)
      registered.push(dispose)
      return dispose
    }
    const trusted = (req: IncomingMessage): boolean => originTrusted(req, deps.trustedHosts?.() ?? [])
    try {
      register({
        kind: 'exact',
        path: APIXD_SESSION_PATH,
        handler: (req: IncomingMessage, res: ServerResponse) => {
          if (!trusted(req)) return json(res, 403, { error: 'origin-not-trusted' })
          if (req.method === 'GET') {
            return json(res, 200, { configured: readApixdSettingsSync().session.trim() !== '' })
          }
          if (req.method === 'DELETE') {
            // Signing out is not just "delete the cookie file": every locally
            // bound key belonged to that account, so it goes with it. See
            // `signOutApixd` for why leaving them behind is a quota leak.
            void signOutApixd().then(() => json(res, 200, { configured: false })).catch(error => failure(res, error))
            return
          }
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          void readJsonBody(req).then(async body => {
            const cookie = typeof body['cookie'] === 'string' ? body['cookie'] : ''
            if (cookie.trim() === '') return json(res, 400, { error: 'cookie required' })
            /*
             * Read the member id BEFORE storing the cookie, so a pasted second
             * account is refused here rather than merged. The read also turns a
             * dead cookie into an honest 400 instead of a stored session that
             * every later call fails on.
             */
            const bootstrap = await readBootstrap(cookie)
            if (bootstrap.memberId <= 0) {
              return json(res, 400, { error: '这个 Cookie 读不到会员信息，可能已过期；请重新登录后再试' })
            }
            const bound = readApixdSettingsSync().memberId
            if (bound > 0 && bound !== bootstrap.memberId) {
              return json(res, 409, {
                error: '本机已绑定另一个 apixd 账号。本插件只支持单账号：请先「退出本地会话」，再绑定新账号。',
                code: 'account-mismatch',
              })
            }
            await saveApixdSession(cookie, bootstrap.memberId)
            // Anything stamped for a different account is dropped as the new
            // session lands, not on some later page visit.
            await reconcileKeyOwnership()
            // Keys that survived that check were bound before this session
            // existed (a rebind, or a restart that lost the roster). Re-publish
            // their models now so the picker matches `aggregate.json` without
            // waiting for the next key to be created.
            await syncApixdModels().catch(() => { /* the roster is a cache, never a gate */ })
            // The answer is a boolean on purpose: the card must be able to tell
            // "saved" from "saved wrong" without ever holding the value again.
            return json(res, 200, { configured: true })
          }).catch(error => failure(res, error))
          return
        },
      })
      // One-click sign-in. `POST` opens the window and returns the first status,
      // `GET` is what the card polls, `DELETE` closes the window early. The
      // credential never travels through this route in either direction.
      register({
        kind: 'exact',
        path: APIXD_LOGIN_PATH,
        handler: (req: IncomingMessage, res: ServerResponse) => {
          if (!trusted(req)) return json(res, 403, { error: 'origin-not-trusted' })
          if (req.method === 'GET') return json(res, 200, { status: readApixdLoginStatus() })
          if (req.method === 'DELETE') {
            void cancelApixdLogin().then(status => json(res, 200, { status })).catch(error => failure(res, error))
            return
          }
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          void startApixdLogin().then(status => json(res, 200, { status })).catch(error => failure(res, error))
          return
        },
      })
      register({
        kind: 'exact',
        path: APIXD_BOOTSTRAP_PATH,
        handler: (req: IncomingMessage, res: ServerResponse) => {
          if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
          if (!trusted(req)) return json(res, 403, { error: 'origin-not-trusted' })
          void readAccountSnapshot().then(snapshot => json(res, 200, snapshot)).catch(error => failure(res, error))
        },
      })
      register({
        kind: 'exact',
        path: APIXD_STATS_PATH,
        handler: (req: IncomingMessage, res: ServerResponse) => {
          if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
          if (!trusted(req)) return json(res, 403, { error: 'origin-not-trusted' })
          const days = Math.max(1, Math.min(90, Number(new URL(req.url ?? '/', 'http://x').searchParams.get('days') ?? 7) || 7))
          void readStatsSection(days).then(section => json(res, 200, {
            configured: section.configured,
            days,
            stats: section.value,
            ...(section.error === undefined ? {} : { error: section.error }),
          })).catch(error => failure(res, error))
        },
      })
      register({
        kind: 'exact',
        path: APIXD_REWARDS_PATH,
        handler: (req: IncomingMessage, res: ServerResponse) => {
          if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
          if (!trusted(req)) return json(res, 403, { error: 'origin-not-trusted' })
          void readRewardsSection().then(section => json(res, 200, {
            configured: section.configured,
            rewards: section.value,
            ...(section.error === undefined ? {} : { error: section.error }),
          })).catch(error => failure(res, error))
        },
      })
      register({
        kind: 'exact',
        path: APIXD_CATALOG_PATH,
        handler: (req: IncomingMessage, res: ServerResponse) => {
          if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
          if (!trusted(req)) return json(res, 403, { error: 'origin-not-trusted' })
          const force = (req.url ?? '').includes('refresh=1')
          void readCatalog({ force }).then(result => json(res, 200, result)).catch(error => failure(res, error))
        },
      })
      // Line health is public upstream and cached in process, so this route is
      // a read like the catalog: one upstream GET per 90s at most, never a
      // timer, and a failure is reported as an error the card simply hides.
      register({
        kind: 'exact',
        path: APIXD_ROUTE_METRICS_PATH,
        handler: (req: IncomingMessage, res: ServerResponse) => {
          if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
          if (!trusted(req)) return json(res, 403, { error: 'origin-not-trusted' })
          const force = (req.url ?? '').includes('refresh=1')
          void readRouteStatus({ force }).then(result => json(res, 200, result)).catch(error => failure(res, error))
        },
      })
      register({
        kind: 'exact',
        path: APIXD_KEYS_PATH,
        handler: (req: IncomingMessage, res: ServerResponse) => {
          if (!trusted(req)) return json(res, 403, { error: 'origin-not-trusted' })
          if (req.method === 'GET') {
            void readKeysSection().then(section => json(res, 200, {
              configured: section.configured,
              items: section.value ?? [],
              ...(section.error === undefined ? {} : { error: section.error }),
            })).catch(error => failure(res, error))
            return
          }
          // Deleting a key is the second — and last — write this card performs.
          // It is bound to a per-row two-step confirm in the UI, because the
          // vendor's own console deletes without a modal either.
          if (req.method === 'DELETE') {
            void readJsonBody(req).then(async body => {
              const id = Number(body['id'] ?? 0)
              const suffix = typeof body['suffix'] === 'string' ? body['suffix'] : ''
              // The upstream call is made first inside `deleteKey`: a refusal
              // leaves the local binding untouched.
              const outcome = await deleteKey(id, suffix)
              // The roster follows the keys: the deleted key's group may have
              // been the only one serving some models. A failed round keeps the
              // published list rather than emptying the picker.
              await syncApixdModels().catch(() => { /* see above */ })
              return json(res, 200, outcome)
            }).catch(error => failure(res, error))
            return
          }
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          void readJsonBody(req).then(async body => {
            const groupId = Number(body['groupId'] ?? body['group_id'] ?? 0)
            const name = typeof body['name'] === 'string' ? body['name'] : ''
            const row = await createKeyForGroup(groupId, name)
            // Publish the new key's models (and this group's rate) straight
            // away: the picker is built from `aggregate.json`, and nothing else
            // tells the host that a vendor it already knew about just grew.
            await syncApixdModels().catch(() => { /* the key is bound either way */ })
            return json(res, 200, { item: row, bound: true })
          }).catch(error => failure(res, error))
          return
        },
      })
      register({
        kind: 'exact',
        path: APIXD_KEYS_TEST_PATH,
        handler: (req: IncomingMessage, res: ServerResponse) => {
          if (!trusted(req)) return json(res, 403, { error: 'origin-not-trusted' })
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          void readJsonBody(req).then(async body => {
            /**
             * TWO SHAPES, ONE PATH.
             *
             * `{ id }` is the vendor's own key test (portal side, ~0.09 free
             * points). `{ groupId, model }` is the card's per-model row: one
             * `max_tokens: 1` inference call on that group's own key, which is
             * the only way to say whether THIS model answers on THIS group.
             */
            const model = typeof body['model'] === 'string' ? body['model'] : ''
            if (model !== '') {
              return json(res, 200, await testApixdModel(Number(body['groupId'] ?? 0), model))
            }
            const id = Number(body['id'] ?? 0)
            return json(res, 200, await testKey(id))
          }).catch(error => failure(res, error))
          return
        },
      })
      /**
       * The card's "编辑模型" list.
       *
       * `GET` is a local read — the roster and the OFF set both live in
       * `aggregate.json`, so this route touches no credential and no upstream.
       * `POST` accepts ONLY ids the published roster already contains
       * (`saveApixdDisabledModels` intersects), so a body cannot widen what the
       * picker offers, only narrow it.
       */
      register({
        kind: 'exact',
        path: APIXD_MODELS_PATH,
        handler: (req: IncomingMessage, res: ServerResponse) => {
          if (!trusted(req)) return json(res, 403, { error: 'origin-not-trusted' })
          if (req.method === 'GET') {
            /**
             * `sync=1` is the card's 刷新 button (and its empty-group repair),
             * and it is the ONLY caller.
             *
             * Kept off the plain GET on purpose — a mount must stay a read, or an
             * expired cookie would turn every page visit into an upstream round.
             * But the explicit action must actually sync: this used to be gated on
             * `apixdModelsStale()`, which is false as soon as ANY group has a
             * roster. A user who bound a second group whose listing failed was
             * then told by the card to press 刷新, and 刷新 did nothing — the
             * empty group stayed empty until a restart. The round is cheap (one
             * listing per key) and concurrent calls coalesce inside the sync.
             */
            if (!(req.url ?? '').includes('sync=1')) {
              return json(res, 200, readApixdModelSelection())
            }
            void syncApixdModels()
              .catch(() => { /* the roster is a cache, never a gate */ })
              .then(() => { json(res, 200, readApixdModelSelection()) })
            return
          }
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          void readJsonBody(req).then(async body => {
            const raw = body['disabled']
            if (!Array.isArray(raw)) return json(res, 400, { error: 'disabled must be an array' })
            if (!raw.every(entry => typeof entry === 'string')) {
              return json(res, 400, { error: 'disabled must contain only strings' })
            }
            const disabled = await saveApixdDisabledModels(raw as string[])
            return json(res, 200, { ...readApixdModelSelection(), disabled })
          }).catch(error => failure(res, error))
          return
        },
      })
    } catch (error) {
      for (const dispose of registered.splice(0).reverse()) {
        try { dispose() } catch { /* one failed release must not hide the others */ }
      }
      throw error
    }
    return () => {
      for (const dispose of registered.splice(0).reverse()) {
        try { dispose() } catch { /* ignore */ }
      }
    }
  })
}
