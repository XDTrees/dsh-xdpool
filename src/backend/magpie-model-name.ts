/**
 * What one Magpie model is called in the DSH model picker.
 *
 * The picker renders `model.name` and nothing else, and every Magpie model sits
 * under the one provider group "Magpie". The Gateway's `display_name` is the
 * vendor's own name for the model, so it repeats across providers: one catalog
 * lists 「GLM-5.3-Flash」 ten times (the routing group, workbuddy, qoder,
 * qoder-cn, qwenwork…). Passing it through unchanged left the picker with rows
 * nobody could tell apart, and a routing group reading exactly like the model
 * it stands in front of.
 *
 * The two facts that tell rows apart are both already in the catalog row: the
 * `provider` and the id's prefix (`group/<id>` and `auto/<model>` are routing
 * groups, as in Magpie's own `magpie_label`). This module writes them into the
 * name; the id is never touched, because the id is what a request sends.
 *
 * @module dsh-xdpool/magpie-model-name
 */
import type { MagpieModel } from './protocol.ts'

/** Every picker group this plugin registers for Magpie starts with this. */
export const MAGPIE_PROVIDER_PREFIX = 'xdpool-magpie'

/**
 * 3.x 基线上的单一分组 id。
 *
 * 本版把模型选择器按供应商拆分：路由组在 {@link MAGPIE_ROUTE_GROUPS_PROVIDER_ID}，
 * 各供应商在 `xdpool-magpie-<vendor>`（见 {@link magpieVendorRouteId}）。宿主按
 * provider id 保存模型选择，所以升级后旧分组下的勾选不会自动落到新分组上。
 *
 * 这里保留常量并让 {@link isMagpieProviderRouteId} 继续认它，是为了两件事：
 *   - 复用时不要把本插件旧版注册的分组当成「别的插件的 Magpie」；
 *   - `magpie-mode.ts` 能在状态与日志里明确说明拆分，而不是让用户以为模型丢了。
 */
export const LEGACY_MAGPIE_PROVIDER_ID = MAGPIE_PROVIDER_PREFIX

/** The picker group that holds every routing group. */
export const MAGPIE_ROUTE_GROUPS_PROVIDER_ID = `${MAGPIE_PROVIDER_PREFIX}-groups`

/** The name the Magpie groups share in the picker. */
export const MAGPIE_PROVIDER_NAME = 'Magpie'

/** Middle dot, the same separator the Local lanes use (`adapter.ts`). */
export const MAGPIE_NAME_SEPARATOR = ' · '

/** What a routing group row says in place of a provider. */
export const MAGPIE_ROUTE_GROUP_LABEL = '路由组'

/** Id prefixes Magpie uses for routing groups. */
const ROUTE_GROUP_PREFIXES: readonly string[] = ['group/', 'auto/']

/** True when a catalog id names a routing group rather than a single model. */
export function isMagpieRouteGroupId(id: string): boolean {
  return ROUTE_GROUP_PREFIXES.some((prefix) => id.startsWith(prefix) && id.length > prefix.length)
}

type NameSource = Pick<MagpieModel, 'id' | 'displayName' | 'provider'>

/** True when a provider route id is one of this plugin's Magpie groups. */
export function isMagpieProviderRouteId(id: string): boolean {
  return id === MAGPIE_PROVIDER_PREFIX || (id.startsWith(`${MAGPIE_PROVIDER_PREFIX}-`) && id.length > MAGPIE_PROVIDER_PREFIX.length + 1)
}

/**
 * The picker group for one vendor's models.
 *
 * Magpie's provider ids are already lower-case words joined by hyphens
 * (`qoder-cn`, `minimax-code-global`); anything else is folded to that shape,
 * and two providers that fold alike share one group rather than losing models.
 * A vendor literally called `groups` is moved aside so it cannot take the
 * routing groups' id.
 */
export function magpieVendorRouteId(provider: string): string {
  const slug = provider.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown'
  return slug === 'groups' ? `${MAGPIE_PROVIDER_PREFIX}-vendor-groups` : `${MAGPIE_PROVIDER_PREFIX}-${slug}`
}

/** What a vendor group is called in the picker: `Magpie · workbuddy`. */
export function magpieVendorDisplayName(routeId: string): string {
  const vendor = routeId.slice(MAGPIE_PROVIDER_PREFIX.length + 1).replace(/^vendor-/u, '')
  return `${MAGPIE_PROVIDER_NAME}${MAGPIE_NAME_SEPARATOR}${vendor}`
}

/**
 * The picker label for one catalog row.
 *
 * - a plain model: `<displayName> · <provider>`, e.g. `GLM-5.3-Flash · workbuddy`
 * - a routing group: `<displayName> · 路由组`, e.g. `GLM-5.3 · 路由组`
 * - a row with no display name shows its id, which already carries the provider
 *
 * A label that already ends with the suffix is returned as it is, so a catalog
 * that one day forwards Magpie's own `magpie_label` is not decorated twice.
 */
export function formatMagpieModelName(model: NameSource): string {
  const label = model.displayName.trim()
  if (label === '' || label === model.id) return model.id
  const suffix = isMagpieRouteGroupId(model.id) ? MAGPIE_ROUTE_GROUP_LABEL : model.provider.trim()
  if (suffix === '' || label.endsWith(`${MAGPIE_NAME_SEPARATOR}${suffix}`)) return label
  return `${label}${MAGPIE_NAME_SEPARATOR}${suffix}`
}
