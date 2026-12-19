/**
 * 旧 Magpie 分组 id 的兼容（审查意见第 2 项）。
 *
 * 3.x 基线把全部 Magpie 模型注册在单一 provider `xdpool-magpie` 下；本版按
 * 供应商拆成 `xdpool-magpie-groups`（路由组）与 `xdpool-magpie-<vendor>`。
 * 宿主按 provider id 保存模型选择，所以旧分组下的勾选不会自动迁移——关键是
 * 不能静默：状态里要能查到旧 id 与拆分后的 id，启动日志也要说明。
 */
import { describe, expect, it } from 'vitest'
import {
  isMagpieProviderRouteId, LEGACY_MAGPIE_PROVIDER_ID, MAGPIE_PROVIDER_PREFIX,
  MAGPIE_ROUTE_GROUPS_PROVIDER_ID, magpieVendorRouteId,
} from '../src/backend/magpie-model-name.ts'

describe('Magpie 分组 id 的拆分与旧 id 兼容', () => {
  it('旧 id 仍被识别为本插件的分组，而不是别的插件的 Magpie', () => {
    expect(LEGACY_MAGPIE_PROVIDER_ID).toBe('xdpool-magpie')
    expect(isMagpieProviderRouteId(LEGACY_MAGPIE_PROVIDER_ID)).toBe(true)
  })

  it('新分组与旧 id 不冲突', () => {
    expect(MAGPIE_ROUTE_GROUPS_PROVIDER_ID).toBe('xdpool-magpie-groups')
    expect(MAGPIE_ROUTE_GROUPS_PROVIDER_ID).not.toBe(LEGACY_MAGPIE_PROVIDER_ID)
    expect(magpieVendorRouteId('workbuddy')).toBe('xdpool-magpie-workbuddy')
    expect(magpieVendorRouteId('workbuddy')).not.toBe(LEGACY_MAGPIE_PROVIDER_ID)
  })

  it('供应商分组都带前缀，且不会退回旧 id', () => {
    for (const provider of ['qoder', 'qoder-cn', 'workbuddy', 'minimax-code-global']) {
      const routeId = magpieVendorRouteId(provider)
      expect(routeId.startsWith(`${MAGPIE_PROVIDER_PREFIX}-`)).toBe(true)
      expect(routeId).not.toBe(LEGACY_MAGPIE_PROVIDER_ID)
    }
  })

  it('名为 groups 的供应商不会占用路由组分组', () => {
    expect(magpieVendorRouteId('groups')).toBe('xdpool-magpie-vendor-groups')
    expect(magpieVendorRouteId('groups')).not.toBe(MAGPIE_ROUTE_GROUPS_PROVIDER_ID)
  })
})
