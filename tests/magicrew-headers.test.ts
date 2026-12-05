/**
 * MagiCrew 国内站的组织码必须随每个上游请求一起发出 —— issue #230。
 *
 * 浏览器登录时能从 localStorage 读到 `organizationCode` 并存进凭据，但上游四个
 * 端点（余额 / 模型目录 / 签到 / 续期）缺这个头就回 HTTP 200 + code 2182
 * 「用户所在组织不存在」。以前 call() 只发 authorization/x-api-key，组织码
 * 写了却从未送出，于是所有账号被误判「组织不存在」。
 */

import { describe, expect, it, vi } from 'vitest'
import { MAGICREW_CN } from '../src/magicrew-protocol.ts'
import { magicrewBalance, magicrewCatalog, magicrewCheckin } from '../src/magicrew-upstream.ts'

/** 一个带组织码的假凭据。 */
const CREDENTIAL = {
  jwt: 'jwt-abc',
  refreshToken: 'refresh-abc',
  organizationCode: 'ORG-12345',
  expiresAt: Date.now() + 3_600_000,
} as never

/** 捕获 fetch 的 headers，返回空的成功信封。 */
function capturingFetch(): { headers: () => Record<string, string> } {
  let seen: Record<string, string> = {}
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    seen = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k, String(v)]))
    return new Response(JSON.stringify({ code: 0, data: {} }), {
      status: 200, headers: { 'content-type': 'application/json' },
    })
  }))
  return { headers: () => seen }
}

describe('organization-code 头', () => {
  it('国内站：余额 / 模型目录 / 签到都带上组织码', async () => {
    const calls = ['balance', 'catalog', 'checkin'] as const
    for (const kind of calls) {
      const capture = capturingFetch()
      if (kind === 'balance') await magicrewBalance(CREDENTIAL, MAGICREW_CN)
      else if (kind === 'catalog') await magicrewCatalog(CREDENTIAL, MAGICREW_CN)
      else await magicrewCheckin(CREDENTIAL, MAGICREW_CN)
      expect(capture.headers()['organization-code'], `${kind} 缺组织码头`).toBe('ORG-12345')
    }
  })

  it('国内站被标记为需要组织码，避免后续实现再次漏掉', () => {
    expect(MAGICREW_CN.needsOrg).toBe(true)
  })
})
