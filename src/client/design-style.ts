/**
 * 设计稿样式表只注入一次。
 *
 * 之前每个组件各自 `<style>{DESIGN_TOKENS_CSS + DESIGN_DETAIL_CSS}</style>`，
 * 一共 20 处。那是 113KB × 20 ≈ 2.2MB 的样式文本，浏览器要为每条规则
 * 建立索引，重复二十遍 —— 打开一页就卡一下。
 *
 * 改成：全部合并成一份，挂在 <head> 上一次。组件那边不再自带样式块。
 *
 * 为什么要用 JS 注入而不是让每个组件带 <style>：这几个页面是分别挂载的
 * （账号池、设置面板、输入框旁的余额点），任何一屏都可能先出现，
 * 所以不能指望「某一页的 <style> 顺带给别人带上样式」。
 */
import { DESIGN_DETAIL_CSS, DESIGN_TOKENS_CSS } from './design-css.ts'
import { RESPONSIVE_CSS } from './responsive-css.ts'
import { CREDIT_DOT_CSS } from './credit-dot-css.ts'
import { ACCENT_FG_CSS, HOST_THEME_CSS, LIGHT_THEME_CSS, SWITCH_CSS, UI_POLISH_CSS } from './theme-css.ts'
import { ACCOUNT_CARD_CSS } from './account-card.tsx'
import { MAGPIE_CONSOLE_CSS } from './magpie-console-css.ts'
import { QUOTA_CENTER_CSS } from './quota-center-css.ts'
import { INFO_CENTER_CSS } from './info-center-css.ts'

const STYLE_ID = 'dsh-xdpool/design.css'
// 窄屏规则放最后：它们按插件宽度（.app[data-w]）覆盖前面的三列布局。
// design-css.ts 是生成文件不能手改，所以单独一份。
// 聊天框里的积分小图标在 .app 外面，用它自己的 dsm-xdpool-dot* 样式（credit-dot-css.ts）。
//
// 护眼绿亮色排在最末：它只覆盖 `.app[data-theme="light"]` 下的变量与几处字面色
// （选择器权重也比 `.app` 高一层）。放最后是为了将来某份样式表也写了同名变量时，
// 仍然是它说话。ACCENT_FG_CSS / SWITCH_CSS 再往后：主按钮文字色和开关两态要压过
// 前面所有主题规则。
const FULL_CSS = `${DESIGN_TOKENS_CSS}\n${DESIGN_DETAIL_CSS}\n${RESPONSIVE_CSS}\n${CREDIT_DOT_CSS}\n${ACCOUNT_CARD_CSS}\n${MAGPIE_CONSOLE_CSS}\n${QUOTA_CENTER_CSS}\n${INFO_CENTER_CSS}\n${HOST_THEME_CSS}\n${LIGHT_THEME_CSS}\n${UI_POLISH_CSS}\n${ACCENT_FG_CSS}\n${SWITCH_CSS}`

/**
 * 装一次。重复调用不会重复插入。
 *
 * 幂等靠 `data-plugin-css` 标记：热重载时旧节点还在，直接替换内容，
 * 不会在 <head> 里堆出十几个同名 style。
 */
export function installDesignCss(): void {
  if (typeof document === 'undefined') return
  const head = document.head
  if (head === null) return
  const existing = head.querySelector<HTMLStyleElement>(`style[data-plugin-css="${STYLE_ID}"]`)
  if (existing !== null) {
    // 内容不同才写：热重载时避免无谓的重排。
    if (existing.textContent !== FULL_CSS) existing.textContent = FULL_CSS
    return
  }
  const tag = document.createElement('style')
  tag.dataset.plugin = 'dsh-xdpool'
  tag.dataset.pluginCss = STYLE_ID
  tag.textContent = FULL_CSS
  head.appendChild(tag)
}

/** 卸载（插件停用时调用）。 */
export function removeDesignCss(): void {
  if (typeof document === 'undefined') return
  document.head?.querySelector(`style[data-plugin-css="${STYLE_ID}"]`)?.remove()
}
