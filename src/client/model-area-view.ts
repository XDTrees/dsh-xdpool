/**
 * 模型区里与渲染无关的那几条规则。
 *
 * 单独一个文件不是为了分层好看，是因为 `ModelArea.tsx` 必须 import
 * `react-dom`（portal），而 `react-dom` 由宿主提供、不在本仓库的依赖里 ——
 * 任何直接 import 那个组件的单测都会在 node 下报「Cannot find package
 * 'react-dom'」。默认视角与菜单定位这两条恰好是可以脱离 DOM 说清楚的规则，
 * 放这里就能被测到。
 *
 * @module dsh-xdpool/client/model-area-view
 */

/** 模型区的两个视角：全量目录、只要已勾选的那些。 */
export type ModelFilter = 'all' | 'on'

/**
 * 这个渠道第一次打开时该停在哪个视角。
 *
 * 有勾选就只看已选：Trae 那种六十个模型的渠道，一上来全铺开会把整块内容推到
 * 屏幕外，而这一页九成的访问是「看一眼我开着哪些」。一个都没勾时反过来 ——
 * 那时用户要做的第一件事就是从全部里挑，给他一个空列表等于让他多点一次。
 */
export function defaultModelFilter(enabledCount: number): ModelFilter {
  return enabledCount > 0 ? 'on' : 'all'
}

/**
 * 用户点过就用他的，没点过就按当前目录算默认。
 *
 * 「没点过」必须能和「点回了 all」区分开：目录是异步到的，挂载时
 * `enabledCount` 还是 0，等胶囊回来才变成 12，那时候默认应当跟着变成
 * `on`。把两者压成一个 `'all'` 字面量就做不到这件事。
 */
export function resolveModelFilter(chosen: ModelFilter | null, enabledCount: number): ModelFilter {
  return chosen ?? defaultModelFilter(enabledCount)
}

/**
 * 把菜单收进视口的那一步。
 *
 * 三条规则，缺一条都会在某个宽度上翻车：
 *   1. 右边放不下就向左翻（右边缘贴锚点），而不是把菜单推到屏幕外再钳回来 ——
 *      后者会让菜单离触发点很远，看起来像点错了地方；
 *   2. 下面放不下就向上翻，贴 `aboveY`（按钮顶边／光标），同理；
 *   3. 最后无论如何都收进安全边距内：一条比视口还高的菜单（模型名很长 +
 *      探活结果换行）只能靠这一步兜住。
 */
export function clampMenuPosition(input: {
  anchorX: number
  anchorY: number
  aboveY: number
  width: number
  height: number
  viewWidth: number
  viewHeight: number
  pad?: number
}): { left: number, top: number } {
  const pad = input.pad ?? 8
  const maxLeft = Math.max(pad, input.viewWidth - input.width - pad)
  const maxTop = Math.max(pad, input.viewHeight - input.height - pad)
  const left = input.anchorX + input.width > input.viewWidth - pad
    ? input.anchorX - input.width
    : input.anchorX
  const top = input.anchorY + input.height > input.viewHeight - pad
    ? input.aboveY - input.height
    : input.anchorY
  return {
    left: Math.round(Math.min(Math.max(pad, left), maxLeft)),
    top: Math.round(Math.min(Math.max(pad, top), maxTop)),
  }
}
