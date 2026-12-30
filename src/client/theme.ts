/**
 * 亮 / 暗切换。
 *
 * 为什么插件自己带一个开关，而 2.x 的注释里写着「故意不做主题开关」：
 *
 * 那一段的理由是「宿主已经有一个了，插件再放一个就有两处可看，两边一改就打架」。
 * 3.0.0 把设计稿整套接进来之后，这个理由不成立了 —— 插件现在自带一整套暗色
 * 变量（`.app` 上的 --bg / --surface / --text……），根本不问宿主要颜色，
 * 宿主切成亮色插件也还是暗的。一个自己决定颜色的界面，就必须自己给出切换，
 * 否则「只有暗色」不是取舍，是缺陷。
 *
 * 两条边界：
 *
 * 1. **状态挂在 .app 上，不挂 documentElement。** 插件跑在宿主的设置对话框里，
 *    往 <html> 上写 data-theme 会和宿主自己的主题标记抢同一个位置。
 * 2. **默认跟随宿主，选中之后跟随选择。** 3.4 起没存过值时默认 `host`：
 *    界面直接读宿主的 `--dsw-alias-*` 变量，DSH 换肤（含 Claude Style 这类
 *    第三方皮肤）时插件跟着走；一旦用户按过按钮，那个选择优先，宿主再变也
 *    不动它 —— 用户按过的东西不该被别人的设置悄悄改回去。
 *
 * 存储失败（无痕窗口、storage 被禁）时退回「跟随系统」并且不抛：切换按钮
 * 在当次会话里照常工作，只是记不住。
 *
 * @module dsh-xdpool/client/theme
 */

import { useCallback, useEffect, useLayoutEffect, useState } from 'react'

/**
 * 三种主题。
 *
 * `'host'` 是 3.4 起的新默认：整块界面桥接到宿主的 `--dsw-alias-*` 变量，
 * 所以 DSH 换肤（含 Claude Style 这类第三方皮肤）时插件跟着走，不再在暗色
 * 设置弹窗里贴一块自带配色的方框。`'light'` 对应 `.app[data-theme="light"]`
 * 那一段护眼绿变量，`'dark'` 是设计稿原本的暗色。
 */
export type PoolTheme = 'host' | 'light' | 'dark'

/** localStorage 键。带插件前缀，避免和宿主或别的插件撞。 */
const THEME_KEY = 'xdpool.theme'

/** 系统的偏好，读不到（SSR、老浏览器）时按暗色算 —— 这是 3.0.0 的样子。 */
export function systemTheme(): PoolTheme {
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
    }
  } catch {
    // matchMedia 在受限的 iframe 里会抛；跟随系统不成，就按暗色。
  }
  return 'dark'
}

/** 用户存下来的主题，没有或不可读时返回 undefined（= 还没选过）。 */
export function storedTheme(): PoolTheme | undefined {
  try {
    const raw = window.localStorage.getItem(THEME_KEY)
    return raw === 'host' || raw === 'light' || raw === 'dark' ? raw : undefined
  } catch {
    return undefined
  }
}

/**
 * 宿主现在是亮的还是暗的，读不出来时返回 undefined。
 *
 * 为什么先问宿主、再问系统：插件是嵌在 DSH 对话框里的一块界面，用户看到的是
 * 宿主 + 插件叠在一起。系统是亮色而宿主被设成暗色时，按系统走会让插件突兀地
 * 白一块。宿主自己的层底色（`--dsw-alias-bg-layer-0`，credit-dot 用的也是这
 * 一族变量）就是它此刻的答案，量一下亮度即可，不必去猜宿主的主题键叫什么。
 *
 * 探测用一个临时元素：`var()` 只在有元素承接时才解析出颜色，直接读
 * document.documentElement 拿不到这层的最终值。
 */
export function hostTheme(): PoolTheme | undefined {
  try {
    if (typeof document === 'undefined' || document.body === null) return undefined
    const probe = document.createElement('div')
    /*
      0.2.3 的主题注册表里，应用底色是 `--dsw-alias-bg-base`；
      `bg-layer-0` 是更早的写法，作为 fallback 留着。两个都读不到时是
      transparent，下面的正则匹配不到，退回系统偏好。
    */
    probe.style.cssText = 'position:absolute;left:-9999px;top:0;width:0;height:0;'
      + 'background:var(--dsw-alias-bg-base, var(--dsw-alias-bg-layer-0, transparent))'
    document.body.appendChild(probe)
    const color = window.getComputedStyle(probe).backgroundColor
    probe.remove()
    const rgb = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/u.exec(color)
    if (rgb === null) return undefined
    // 没有宿主变量的宿主体上会是 transparent，正则匹配不到 → undefined → 落到系统。
    const [r, g, b] = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b
    return luminance > 140 ? 'light' : 'dark'
  } catch {
    return undefined
  }
}

/**
 * 主色底上的字要压深的亮度阈值。
 *
 * 0.6 是 WCAG 相对亮度（0 全黑、1 全白）。白色是 1，护眼绿的主色 #416D08
 * 只有约 0.10，暗色主题的浅绿 oklch(74% .085 165) 约 0.42 —— 线画在这里，
 * 正好把「宿主把强调色设成白/高亮浅色」和「插件自己的深绿/浅绿主色」分开。
 */
export const BRIGHT_ACCENT_LUMINANCE = 0.6

/**
 * WCAG 相对亮度。入参是 sRGB 0–255 三个通道。
 *
 * 公式（sRGB 线性化 + 0.2126/0.7152/0.0722）来自 WCAG 2.2 的
 * relative luminance 定义；对比度就是 (L1 + .05) / (L2 + .05)。
 */
export function relativeLuminance(r: number, g: number, b: number): number {
  const channel = (value: number): number => {
    const v = Math.min(255, Math.max(0, value)) / 255
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

/** `rgb()` / `rgba()` / `#rrggbb` / `#rgb` 三个通道；认不出来返回 undefined。 */
function colorChannels(color: string): readonly [number, number, number] | undefined {
  const text = color.trim().toLowerCase()
  const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/u.exec(text)
  if (rgb !== null) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
  }
  const hex = /^#([0-9a-f]{3,8})$/u.exec(text)
  if (hex !== null) {
    const digits = hex[1] ?? ''
    const size = digits.length === 3 || digits.length === 4 ? 1 : 2
    const at = (index: number): number => {
      const piece = digits.slice(index * size, index * size + size)
      return size === 1 ? Number.parseInt(piece + piece, 16) : Number.parseInt(piece, 16)
    }
    if (Number.isNaN(at(0))) return undefined
    return [at(0), at(1), at(2)]
  }
  return undefined
}

/**
 * `--accent` 画出来有多亮（0–1），读不出来时 undefined。
 *
 * 为什么要插一个探针元素：`--accent` 可能是 `oklch()`、`color-mix()` 或
 * 一串 var()，只有浏览器知道最终颜色。探针挂在 `root`（也就是 `.app`）里，
 * 才能继承到那一档主题的变量。
 */
function paintedLuminance(root: Element | undefined | null, cssColor: string): number | undefined {
  try {
    if (typeof document === 'undefined') return undefined
    const host = root ?? document.body
    if (host === null) return undefined
    const probe = document.createElement('div')
    probe.style.cssText = 'position:absolute;left:-9999px;top:0;width:0;height:0;'
      + `pointer-events:none;background-color:${cssColor}`
    host.appendChild(probe)
    const painted = window.getComputedStyle(probe).backgroundColor
    probe.remove()
    const direct = colorChannels(painted)
    if (direct !== undefined) return relativeLuminance(direct[0], direct[1], direct[2])
    /*
      Chromium 会把 oklch()/color-mix() 原样吐回来。canvas 的 fillStyle
      认这些写法，画一个像素再读回来就是 sRGB —— 比在 JS 里重写颜色
      解析要可靠，也能覆盖第三方皮肤自己写的颜色函数。
    */
    const canvas = document.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (context === null) return undefined
    context.fillStyle = '#010203'
    context.fillStyle = painted
    // 认不出来的颜色会被静默忽略，fillStyle 还停在哨兵值上。
    if (context.fillStyle === '#010203') return undefined
    context.fillRect(0, 0, 1, 1)
    const [r = 0, g = 0, b = 0] = context.getImageData(0, 0, 1, 1).data
    return relativeLuminance(r, g, b)
  } catch {
    return undefined
  }
}

export function accentLuminance(root?: Element | null): number | undefined {
  return paintedLuminance(root, 'var(--accent)')
}

/** 纯黑 / 白字取对比度较高者：任意实底色上至少约 4.58:1。 */
export function dangerInkForLuminance(luminance: number): '#ffffff' | '#000000' {
  const value = Math.min(1, Math.max(0, luminance))
  const whiteRatio = 1.05 / (value + 0.05)
  const blackRatio = (value + 0.05) / 0.05
  return whiteRatio >= blackRatio ? '#ffffff' : '#000000'
}

/** 宿主背景相对亮度对应的明暗标记（0.35 远离深色层与浅色层的典型亮度）。 */
export function hostSchemeForLuminance(luminance: number): 'light' | 'dark' {
  return luminance > 0.35 ? 'light' : 'dark'
}

/**
 * 宿主档的三项运行时测量：强调色字色、宿主明暗标记（给 UI_POLISH 亮色微调）、
 * 以及删除上膛态的前景字色（宿主 error 前景 token 缺失时按实绘 `--danger-fill` 选黑白）。
 * 只量宿主档：护眼绿与暗色两套自己定配色；非 host 档清理运行时标记。
 * 宿主换肤可能只改 html/body 上的属性或变量，不会重挂插件，所以除主题变化外还监听这些标记。
 */
export function useAccentInk(
  root: { readonly current: HTMLElement | null },
  theme: PoolTheme,
): void {
  useLayoutEffect(() => {
    const element = root.current
    if (element === null || typeof window === 'undefined') return undefined
    const measure = (): void => {
      if (theme !== 'host') {
        element.removeAttribute('data-accent-bright')
        element.removeAttribute('data-host-scheme')
        element.style.removeProperty('--danger-ink')
        return
      }
      const luminance = accentLuminance(element)
      const bright = luminance !== undefined && luminance > BRIGHT_ACCENT_LUMINANCE
      /*
        写 value 而不是只写属性：选择器是 [data-accent-bright="true"]，
        toggleAttribute(name, true) 只留一个空字符串，匹配不上。
      */
      if (bright) element.setAttribute('data-accent-bright', 'true')
      else element.removeAttribute('data-accent-bright')

      const bgLuminance = paintedLuminance(element, 'var(--bg)')
      const scheme = bgLuminance === undefined ? hostTheme() : hostSchemeForLuminance(bgLuminance)
      if (scheme === undefined) element.removeAttribute('data-host-scheme')
      else element.setAttribute('data-host-scheme', scheme)

      const hostDangerInk = window.getComputedStyle(element)
        .getPropertyValue('--dsw-alias-state-error-primary-foreground').trim()
      if (hostDangerInk !== '') {
        // 交还给 CSS 的 var(--dsw-alias-state-error-primary-foreground, #ffffff)
        element.style.removeProperty('--danger-ink')
      } else {
        const fillLuminance = paintedLuminance(element, 'var(--danger-fill)')
        if (fillLuminance === undefined) element.style.removeProperty('--danger-ink')
        else element.style.setProperty('--danger-ink', dangerInkForLuminance(fillLuminance))
      }
    }
    measure()
    const attributes = ['class', 'data-theme', 'data-ds-theme', 'style']
    const observer = typeof MutationObserver === 'undefined'
      ? undefined
      : new MutationObserver(measure)
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: attributes })
    if (document.body !== null) {
      observer?.observe(document.body, { attributes: true, attributeFilter: attributes })
    }
    const media = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : undefined
    media?.addEventListener?.('change', measure)
    const onFocus = (): void => { measure() }
    window.addEventListener('focus', onFocus)
    return () => {
      observer?.disconnect()
      media?.removeEventListener?.('change', measure)
      window.removeEventListener('focus', onFocus)
      element.removeAttribute('data-host-scheme')
      element.style.removeProperty('--danger-ink')
    }
  }, [root, theme])
}

/**
 * 首屏要用的主题：存过就用存的，否则默认跟随宿主。
 *
 * 浏览器里默认 `'host'`（3.4 的产品决定：原生融入宿主）。Node 侧（探针、单测）
 * 没有宿主可跟，仍返回 `'dark'` —— 这是 3.0 以来的既定回退，也避免 SSR 首帧
 * 因为 `window` 不存在而抛。
 */
export function initialTheme(): PoolTheme {
  const stored = storedTheme()
  if (stored !== undefined) return stored
  if (typeof window === 'undefined') return 'dark'
  return 'host'
}

/** 记下用户的选择。写不进去不算失败。 */
export function rememberTheme(theme: PoolTheme): void {
  try {
    window.localStorage.setItem(THEME_KEY, theme)
  } catch {
    // 记不住就记不住：本次会话照样生效。
  }
}

/** 下一个主题：跟随宿主 → 暗色 → 护眼绿 → 跟随宿主。 */
export function otherTheme(theme: PoolTheme): PoolTheme {
  if (theme === 'host') return 'dark'
  if (theme === 'dark') return 'light'
  return 'host'
}

/**
 * Theme state for one card.
 *
 * Lifting this out of `PoolShell` is what lets Settings own the only theme
 * controls: the shell still applies `data-theme` to `.app`, but the three-way
 * choice now lives beside the sidebar/quota switches instead of in the rail,
 * top bar and drawer. Persistence and the "untouched choice follows the host"
 * rule are unchanged.
 */
export function usePoolTheme(): readonly [PoolTheme, (next: PoolTheme) => void] {
  const [theme, setTheme] = useState<PoolTheme>(initialTheme)
  /**
   * 没按过按钮时跟随系统。
   *
   * 只在「用户还没表达过偏好」时生效：按过一次之后，系统再变也不动它 ——
   * 那是用户明确选的，不该被系统的日落切换悄悄改回去。
   */
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const media = window.matchMedia('(prefers-color-scheme: light)')
    const onChange = (): void => {
      if (storedTheme() !== undefined) return
      setTheme(initialTheme())
    }
    media.addEventListener?.('change', onChange)
    return () => { media.removeEventListener?.('change', onChange) }
  }, [])
  const choose = useCallback((next: PoolTheme): void => {
    rememberTheme(next)
    setTheme(next)
  }, [])
  return [theme, choose] as const
}
