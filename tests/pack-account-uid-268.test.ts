/**
 * #268：扫码登录的 pack 凭据转换必须保留稳定 uid，不能退到 nickname 造成双账号。
 * 当前 pack 的 buildCredential 已写 user_id；宿主对旧凭据的别名字段与 JWT sub 兜底。
 */
import { describe, expect, it } from 'vitest'
import { packCredentialToWorkBuddy } from '../src/pack-accounts.ts'
import { workbuddyAccountId } from '../src/accounts.ts'

const entry = { id: 'buddy-1', provider: 'buddy', nickname: '191****4897', credentialRef: 'BUDDY_ACCOUNT_1' }
const base = {
  access_token: 'opaque-access-token',
  refresh_token: 'opaque-refresh-token',
  expires_at: '2027-01-01T00:00:00Z',
  nickname: '191****4897',
  domain: 'www.codebuddy.cn',
}

function jwt(sub: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({ sub, exp: 1893456000 })).toString('base64url')
  return `${header}.${payload}.sig`
}

describe('#268 pack 凭据转换保留 uid', () => {
  it('规范字段 user_id 优先', () => {
    const out = packCredentialToWorkBuddy(entry, { ...base, user_id: 'b98668a7-uid', uid: 'alias-ignored' })
    expect(out?.uid).toBe('b98668a7-uid')
  })

  it('旧凭据的 uid / userId 别名可作为兜底', () => {
    expect(packCredentialToWorkBuddy(entry, { ...base, uid: 'legacy-uid' })?.uid).toBe('legacy-uid')
    expect(packCredentialToWorkBuddy(entry, { ...base, userId: 'camel-uid' })?.uid).toBe('camel-uid')
  })

  it('文档没有身份字段时读取条目上的 uid / userId', () => {
    expect(packCredentialToWorkBuddy({ ...entry, uid: 'row-uid' }, base)?.uid).toBe('row-uid')
    expect(packCredentialToWorkBuddy({ ...entry, userId: 'row-user-id' }, base)?.uid).toBe('row-user-id')
  })

  it('只有 JWT access_token 时读取 sub，与 pack buildCredential 的兜底一致', () => {
    const out = packCredentialToWorkBuddy(entry, { ...base, access_token: jwt('jwt-subject-uid') })
    expect(out?.uid).toBe('jwt-subject-uid')
  })

  it('空串/空白字段不会被当作有效 uid', () => {
    const out = packCredentialToWorkBuddy(entry, { ...base, user_id: '  ', uid: '', userId: '\t', access_token: jwt('real-sub') })
    expect(out?.uid).toBe('real-sub')
  })

  it('不透明 token 且无任何身份字段时仍不崩，uid 省略（维持旧行为）', () => {
    const out = packCredentialToWorkBuddy(entry, base)
    expect(out).toBeDefined()
    expect(out?.accessToken).toBe('opaque-access-token')
    expect(out?.uid).toBeUndefined()
  })

  it('带 uid 的 pack 账号与宿主原始凭据算出同一个 workbuddyAccountId', () => {
    const out = packCredentialToWorkBuddy(entry, { ...base, user_id: 'b98668a7-7e4f-4be3-b38e-4b06fc70fc1b' })!
    expect(workbuddyAccountId(out)).toBe(workbuddyAccountId({ uid: 'b98668a7-7e4f-4be3-b38e-4b06fc70fc1b' } as never))
    expect(out.uid).not.toBe(entry.nickname)
  })
})
