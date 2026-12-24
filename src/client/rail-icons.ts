/**
 * 设计稿的功能页图标。
 *
 * 全部是 24 网格、stroke-width 1.8、圆头描边 —— 和设计稿的 rail-item 一致。
 * 路径逐条照抄 xdpool-design/lib.mjs 的 NAV 与 rail-foot，改设计稿时这里一起改。
 * 用法：<RailIcon name="pool" />
 *
 * 键名 = 功能页的 tab id。登录通道的 tab id 是 `channels`（不是 `login`），
 * 之前只登记了 `login`，于是「登录通道」那一行一直没有图标。两个键都留着。
 */
const LOGIN_ICON = '<path d="M4 8V5a1 1 0 011-1h14a1 1 0 011 1v3M4 16v3a1 1 0 001 1h14a1 1 0 001-1v-3M8 12h8"/>'

export const RAIL_ICONS = {
  pool: '<path d="M3 7h18M3 12h18M3 17h12"/>',
  xdapi: '<circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8"/><path d="M12 3a13.5 13.5 0 010 18M12 3a13.5 13.5 0 000 18"/>',
  channels: LOGIN_ICON,
  login: LOGIN_ICON,
  aggregate: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/>',
  magpie: '<path d="M12 3l3 6 6 1-4.5 4.2 1.2 6.3L12 17.6 6.3 20.5l1.2-6.3L3 10l6-1z"/>',
  ledger: '<path d="M4 19V9M10 19V5M16 19v-7M22 19H2"/>',
  routing: '<path d="M6 3v18M18 3v18M6 8h12M6 16h12"/>',
  gateway: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18"/>',
  backup: '<circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 00.34 1.87l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.7 1.7 0 00-1.87-.34 1.7 1.7 0 00-1 1.55V21a2 2 0 11-4 0v-.09a1.7 1.7 0 00-1-1.55 1.7 1.7 0 00-1.87.34l-.06.06a2 2 0 11-2.83-2.83l.06-.06A1.7 1.7 0 004.6 15a1.7 1.7 0 00-1.55-1H3a2 2 0 110-4h.09a1.7 1.7 0 001.55-1 1.7 1.7 0 00-.34-1.87l-.06-.06a2 2 0 112.83-2.83l.06.06A1.7 1.7 0 009 4.6a1.7 1.7 0 001-1.55V3a2 2 0 114 0v.09a1.7 1.7 0 001 1.55 1.7 1.7 0 001.87-.34l.06-.06a2 2 0 112.83 2.83l-.06.06A1.7 1.7 0 0019.4 9c.12.36.44.62.82.7"/>',
  star: '<path d="M12 3l2.6 5.6 6.4.8-4.7 4.4 1.2 6.2L12 17l-5.5 3 1.2-6.2L3 9.4l6.4-.8z"/>',
  group: '<path d="M21 12a9 9 0 11-4.5-7.8L21 3l-1 4.5"/><path d="M8 12h8M12 8v8"/>',
  sidebar: '<circle cx="12" cy="12" r="9"/><path d="M9 12h6"/>',
  quota: '<path d="M12 4a8 8 0 108 8"/><path d="M12 12l5-5"/><circle cx="12" cy="12" r="1.5"/>',
  dock: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  /*
    主题开关的两枚图标：太阳 / 月亮。

    同一套 24 网格、1.8 描边、圆头，和功能页图标放在一起看不出是后加的。
    月亮用一条月牙形路径（外圆 + 内圆挖掉），不描边填充 —— 描边版在 15px
    下会糊成一团。
  */
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M20 14.5A8.5 8.5 0 019.5 4a8.5 8.5 0 1010.5 10.5z"/>',
  /* 跟随宿主：一台显示器 + 底座，和太阳/月亮同一套描边 */
  host: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
} as const

export type RailIconName = keyof typeof RAIL_ICONS
