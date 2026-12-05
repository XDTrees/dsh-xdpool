/**
 * 输入框旁边那个积分小图标（CreditDot）的样式。
 *
 * 必须单独一份、不能用设计稿的类名：
 *   设计稿的样式（design-css.ts）只在插件页面的 .app 里生效，变量（--accent 等）也定义在 .app 上。
 *   小图标长在 DSH 的聊天输入框里，面板 portal 到 document.body —— 都在 .app 外面。
 *   改版时它的类名被换成了 strip / ch-dot / pop，结果在聊天框里一条样式都没有：
 *   小图标只剩一个空的圆角框，点开的面板也没有定位和背景（「点不出来」）。
 *
 * 所以恢复成 2.7.x 的 dsm-xdpool-dot* 命名空间和这份样式（原样取自 styles.ts 的 CREDIT_DOT_CSS），
 * 颜色走宿主自己的 --dsw-alias-* 变量，深浅色都跟着 DSH 走。
 */
export const CREDIT_DOT_CSS = `
/* ── Composer native quota indicator ────────────────────────────────────────
   Lives beside the model selector on the composer toolbar row. Uses semantic
   data-tone states with BOTH colour and geometric badge shape so status is
   never communicated by colour alone. Zero infinite animations. */
.dsm-xdpool-dotwrap{--xdp-ok:#22c55e;--xdp-low:#f59e0b;--xdp-err:#ef4444;--xdp-muted:var(--dsw-alias-label-tertiary,#8a90a0);position:relative;display:inline-flex;align-items:center;gap:5px;flex:none;height:22px;margin:0 2px;vertical-align:middle}
body[data-dsh-claude-style] .dsm-xdpool-dotwrap{margin:0 6px 0 0}
.dsm-xdpool-dot{position:relative;appearance:none;-webkit-appearance:none;display:inline-grid;place-items:center;width:20px;height:20px;padding:0;margin:0;border:1px solid color-mix(in srgb, var(--dsw-alias-border-l2,#ffffff1f) 70%, transparent);background:color-mix(in srgb, var(--dsw-alias-bg-layer-2,#1c1e22) 72%, transparent);cursor:pointer;flex:none;border-radius:6px;color:var(--xdp-muted);transition:background-color .15s ease,border-color .15s ease,color .15s ease}
.dsm-xdpool-dot:hover{background:color-mix(in srgb, var(--dsw-alias-label-primary,#e8eaf0) 11%, transparent);border-color:color-mix(in srgb, var(--dsw-alias-label-primary,#e8eaf0) 24%, transparent)}
.dsm-xdpool-dot[aria-expanded='true']{background:color-mix(in srgb, var(--dsw-alias-label-primary,#e8eaf0) 14%, transparent);border-color:color-mix(in srgb, currentColor 45%, transparent)}
.dsm-xdpool-dot-glyph{display:block;width:12px;height:12px;background-color:currentColor;-webkit-mask-image:var(--xdpool-dot-mask, none);mask-image:var(--xdpool-dot-mask, none);-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-position:center;mask-position:center;-webkit-mask-size:12px 12px;mask-size:12px 12px;transition:color .15s ease}
/* Non-colour status corner mark: shape differentiates ok / low / empty / error / nodata / loading / unmetered. */
.dsm-xdpool-dot-badge{position:absolute;right:-3px;bottom:-3px;width:9px;height:9px;display:grid;place-items:center;border-radius:999px;background:var(--dsw-alias-bg-layer-2,#1c1e22);color:currentColor;box-shadow:0 0 0 1px var(--dsw-alias-bg-layer-2,#1c1e22);pointer-events:none}
.dsm-xdpool-dot-badge svg{display:block;width:8px;height:8px}
.dsm-xdpool-dot[data-state='alive']{color:var(--xdp-ok)}
.dsm-xdpool-dot[data-state='empty']{color:var(--xdp-muted)}
.dsm-xdpool-dot[data-state='none']{color:var(--dsw-alias-label-secondary,#b9bfcc)}
.dsm-xdpool-dot[data-tone='ok']{color:var(--xdp-ok);border-color:color-mix(in srgb, var(--xdp-ok) 32%, transparent);background:color-mix(in srgb, var(--xdp-ok) 9%, transparent)}
.dsm-xdpool-dot[data-tone='low']{color:var(--xdp-low);border-color:color-mix(in srgb, var(--xdp-low) 42%, transparent);background:color-mix(in srgb, var(--xdp-low) 12%, transparent)}
.dsm-xdpool-dot[data-tone='empty']{color:var(--xdp-muted);border-color:color-mix(in srgb, var(--xdp-muted) 32%, transparent)}
.dsm-xdpool-dot[data-tone='error']{color:var(--xdp-err);border-color:color-mix(in srgb, var(--xdp-err) 42%, transparent);background:color-mix(in srgb, var(--xdp-err) 11%, transparent)}
.dsm-xdpool-dot[data-tone='nodata']{color:var(--xdp-muted);border-style:dashed;border-color:color-mix(in srgb, var(--xdp-muted) 42%, transparent)}
.dsm-xdpool-dot[data-tone='loading']{color:var(--xdp-muted);opacity:.82}
.dsm-xdpool-dot[data-tone='unmetered']{color:var(--dsw-alias-label-secondary,#b9bfcc)}
.dsm-xdpool-dot:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:2px}

/* Compact inline readout beside the icon: tabular-nums + stable min-width to prevent load jitter. */
.dsm-xdpool-dotlabel{display:inline-flex;align-items:baseline;gap:4px;min-width:14px;max-width:196px;font-size:11.5px;font-weight:500;line-height:16px;white-space:nowrap;color:var(--dsw-alias-label-secondary,#b9becd);font-variant-numeric:tabular-nums;overflow:hidden}
.dsm-xdpool-dotlabel-main{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-xdpool-dotlabel[data-state='alive']{color:var(--xdp-ok)}
.dsm-xdpool-dotlabel[data-state='empty']{color:var(--xdp-muted)}
.dsm-xdpool-dotlabel[data-tone='ok']{color:var(--xdp-ok)}
.dsm-xdpool-dotlabel[data-tone='low']{color:var(--xdp-low);font-weight:600}
.dsm-xdpool-dotlabel[data-tone='error']{color:var(--xdp-err)}
.dsm-xdpool-dotlabel[data-tone='nodata'],.dsm-xdpool-dotlabel[data-tone='loading'],.dsm-xdpool-dotlabel[data-tone='empty']{color:var(--xdp-muted)}
.dsm-xdpool-dotlabel[data-tone='unmetered']{color:var(--dsw-alias-label-secondary,#b9bfcc)}
.dsm-xdpool-dotlabel-tag{flex:none;font-size:10px;line-height:14px;font-weight:600;opacity:.92}

/* Measured coordinates, not flow: the composer sits at the bottom of the viewport, so a
   panel laid out downward would be clipped. */
.dsm-xdpool-dotpanel{--xdp-ok:#22c55e;--xdp-low:#f59e0b;--xdp-err:#ef4444;--xdp-muted:var(--dsw-alias-label-tertiary,#8a90a0);position:fixed;z-index:80;width:max-content;min-width:228px;max-width:min(308px,calc(100vw - 24px));display:flex;flex-direction:column;gap:8px;padding:11px 13px 12px;border-radius:12px;border:1px solid color-mix(in srgb, var(--dsw-alias-border-l2,#ffffff1f) 92%, transparent);background:var(--dsw-alias-bg-layer-2,#1c1e22);color:var(--dsw-alias-label-primary,#e8eaf0);box-shadow:0 16px 40px rgb(0 0 0 / 38%),0 2px 8px rgb(0 0 0 / 22%),inset 0 1px 0 rgb(255 255 255 / 6%);animation:dsm-xdpool-dotpanel-in .14s cubic-bezier(.16,1,.3,1)}
@keyframes dsm-xdpool-dotpanel-in{from{opacity:0;transform:translateY(4px) scale(.985)}to{opacity:1;transform:none}}
.dsm-xdpool-dotpanel-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.dsm-xdpool-dotpanel-channel{font-size:12.5px;font-weight:600;letter-spacing:.01em;color:var(--dsw-alias-label-primary,#e8eaf0);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.dsm-xdpool-dotpanel-status{flex:none;display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;font-size:10.5px;line-height:16px;font-weight:600;white-space:nowrap;color:var(--xdp-muted);background:color-mix(in srgb, var(--xdp-muted) 14%, transparent)}
.dsm-xdpool-dotpanel-status[data-tone='ok']{color:var(--xdp-ok);background:color-mix(in srgb, var(--xdp-ok) 14%, transparent)}
.dsm-xdpool-dotpanel-status[data-tone='low']{color:var(--xdp-low);background:color-mix(in srgb, var(--xdp-low) 16%, transparent)}
.dsm-xdpool-dotpanel-status[data-tone='error']{color:var(--xdp-err);background:color-mix(in srgb, var(--xdp-err) 15%, transparent)}
.dsm-xdpool-dotpanel-status[data-tone='unmetered']{color:var(--dsw-alias-label-secondary,#b9bfcc);background:color-mix(in srgb, var(--dsw-alias-label-secondary,#b9bfcc) 14%, transparent)}

/* Primary quota metric block: remaining figure + unit + used percentage. */
.dsm-xdpool-dotpanel-metric{display:flex;align-items:baseline;justify-content:space-between;gap:10px;padding:6px 8px;border-radius:8px;background:color-mix(in srgb, var(--dsw-alias-label-primary,#e8eaf0) 4%, transparent);border:1px solid color-mix(in srgb, var(--dsw-alias-border-l2,#ffffff1f) 55%, transparent)}
.dsm-xdpool-dotpanel-metric-main{display:inline-flex;align-items:baseline;gap:4px;min-width:0;overflow:hidden}
.dsm-xdpool-dotpanel-num{font-size:16px;font-weight:650;line-height:20px;letter-spacing:-.01em;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,#e8eaf0);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-xdpool-dotpanel-num[data-tone='low']{color:var(--xdp-low)}
.dsm-xdpool-dotpanel-num[data-tone='empty'],.dsm-xdpool-dotpanel-num[data-tone='nodata']{color:var(--xdp-muted)}
.dsm-xdpool-dotpanel-unit{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#8a90a0);white-space:nowrap}
.dsm-xdpool-dotpanel-pct{flex:none;font-size:11px;line-height:16px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary,#b9bfcc);white-space:nowrap}
.dsm-xdpool-dotpanel-pct[data-full='true']{color:var(--xdp-low);font-weight:600}

.dsm-xdpool-dotpanel-rows{display:flex;flex-direction:column;gap:4px}
.dsm-xdpool-dotpanel-sec{display:grid;grid-template-columns:auto minmax(0,1fr);gap:12px;align-items:baseline;font-size:11.5px;line-height:17px}
.dsm-xdpool-dotpanel-k{color:var(--dsw-alias-label-tertiary,#8a90a0);white-space:nowrap}
.dsm-xdpool-dotpanel-v{text-align:right;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,#e8eaf0);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}

/* The spend bar. A fuller bar means MORE used, so it reads as a fuel gauge draining
   toward the right; it turns amber past 90% because that is the point at which a long
   task becomes a gamble. */
.dsm-xdpool-dotbar{height:5px;border-radius:999px;overflow:hidden;background:color-mix(in srgb, var(--dsw-alias-label-tertiary,#8a90a0) 20%, transparent);margin:0}
.dsm-xdpool-dotbar-fill{height:100%;border-radius:999px;background:var(--xdp-ok);transition:width .25s cubic-bezier(.16,1,.3,1),background-color .18s ease}
.dsm-xdpool-dotbar-fill[data-full='true']{background:var(--xdp-low)}
.dsm-xdpool-dotpanel-more{display:flex;flex-direction:column;gap:3px;padding-top:7px;margin-top:1px;border-top:1px solid color-mix(in srgb, var(--dsw-alias-border-l2,#ffffff1f) 65%, transparent)}
.dsm-xdpool-dotpanel-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;font-size:11px;line-height:16px}
.dsm-xdpool-dotpanel-rowname{color:var(--dsw-alias-label-tertiary,#8a90a0);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* The channel that served today gets a brighter label; the rest still count
   toward the total and are shown, because hiding them is what made the composer
   dot disagree with the account-pool card. */
.dsm-xdpool-dotpanel-rowname[data-used='true']{color:var(--dsw-alias-label-secondary,#b9bfcc)}
.dsm-xdpool-dotpanel-rowval{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary,#b9bfcc);white-space:nowrap}

/* 面板里的提示行、说明 */
.dsm-xdpool-dotpanel-hint{margin:0;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary,#8a90a0)}
/* 认出渠道的依据、「同一模型的其他渠道」这种小字 */
.dsm-xdpool-dotpanel-k-sub{display:block;font-size:10.5px;line-height:15px;color:var(--dsw-alias-label-tertiary,#8a90a0);margin-top:-3px}
.dsm-xdpool-dotpanel-more .dsm-xdpool-dotpanel-k-sub{margin:0 0 2px}

/* 角标旁常驻的两行归属（和弹出面板里那两行同源，不用点开就能看见）。
   横向排布、字号压到 10px，避免把输入框那一行撑高；值过长时省略号截断。 */
.dsm-xdpool-dotroute{display:flex;flex-direction:column;justify-content:center;gap:1px;min-width:0;max-width:160px;margin-left:4px}
.dsm-xdpool-dotroute-line{display:flex;align-items:baseline;gap:4px;min-width:0;font-size:10px;line-height:13px}
.dsm-xdpool-dotroute-line .dsm-xdpool-dotpanel-k{font-size:10px;line-height:13px}
.dsm-xdpool-dotroute-v{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary,#b9bfcc)}
/* 会话账号被固定时的小标记：角标旁两行里的小字，别把那一行撑高。 */
.dsm-xdpool-dotpin{font-size:9px;line-height:13px;margin-left:4px;color:var(--xdp-ok);white-space:nowrap}
/* 弹出面板里的账号下拉框：10.5px、宽度自适应、不撑破 max-content 的面板。
   max-width:100% + min-width:0 让长账号名由 option 自己截断，而不是把面板拉宽。 */
.dsm-xdpool-dotpin-select{max-width:100%;min-width:0;font-size:10.5px;line-height:16px;padding:1px 5px;border-radius:6px;border:1px solid color-mix(in srgb, var(--dsw-alias-border-l2,#ffffff1f) 80%, transparent);background:var(--dsw-alias-bg-layer-1,#23262d);color:var(--dsw-alias-label-primary,#e8eaf0);cursor:pointer}
.dsm-xdpool-dotpin-select:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:2px}
/* 免费额度恢复提醒：角标旁一条紧凑提示 +「切换」按钮，点击复用 pin POST。
   和常驻归属两行共用 10px 字号，避免把输入框那一行撑高。 */
.dsm-xdpool-dotrecovery{display:inline-flex;align-items:center;gap:5px;max-width:210px;margin-left:6px;padding:1px 5px;border-radius:6px;font-size:10px;line-height:14px;color:var(--xdp-ok);background:color-mix(in srgb, var(--xdp-ok) 12%, transparent);white-space:nowrap}
.dsm-xdpool-dotrecovery-text{overflow:hidden;text-overflow:ellipsis;min-width:0}
.dsm-xdpool-dotrecovery-btn{flex:none;appearance:none;-webkit-appearance:none;padding:0 5px;border:1px solid color-mix(in srgb, var(--xdp-ok) 45%, transparent);border-radius:5px;background:none;color:var(--xdp-ok);font-size:10px;line-height:14px;cursor:pointer}
.dsm-xdpool-dotrecovery-btn:hover{background:color-mix(in srgb, var(--xdp-ok) 18%, transparent)}
.dsm-xdpool-dotrecovery-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:2px}
.dsm-xdpool-dotrecovery-ok{margin-left:6px;font-size:10px;line-height:14px;color:var(--xdp-ok);white-space:nowrap}

/* 实时路由链路（限定在弹出面板内，避免覆盖常驻归属 .dsm-xdpool-dotroute 的宽度限制）。 */
.dsm-xdpool-dotpanel .dsm-xdpool-dotroute{display:flex;flex-direction:column;gap:0;padding:2px 0;max-width:none;margin-left:0}
.dsm-xdpool-dotroute-node{position:relative;padding:4px 6px 4px 14px;margin-left:5px;border-left:1px solid color-mix(in srgb, var(--dsw-alias-border-l2,#ffffff1f) 80%, transparent)}
.dsm-xdpool-dotroute-node::before{content:'';position:absolute;left:-3.5px;top:10px;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#8a90a0)}
.dsm-xdpool-dotroute-node[data-served='true']{border-left-color:var(--xdp-ok);background:color-mix(in srgb, var(--xdp-ok) 7%, transparent);border-radius:0 6px 6px 0}
.dsm-xdpool-dotroute-node[data-served='true']::before{background:var(--xdp-ok)}
.dsm-xdpool-dotroute-name{display:block;font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-primary,#e8eaf0);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-xdpool-dotroute-why{display:block;font-size:10.5px;line-height:15px;color:var(--dsw-alias-label-tertiary,#8a90a0)}
.dsm-xdpool-dotroute-bar{height:3px;border-radius:999px;background:color-mix(in srgb, var(--dsw-alias-label-tertiary,#8a90a0) 22%, transparent);margin-top:3px;overflow:hidden}
.dsm-xdpool-dotroute-bar span{display:block;height:100%;border-radius:999px;background:var(--xdp-ok)}
.dsm-xdpool-dotroute-bar span[data-full='true']{background:var(--xdp-low)}

/* 浅色主题对比度增强：绿/琥珀/红在浅底上压深到 AA 可读对比度，阴影柔化。 */
:root[data-theme='light'] .dsm-xdpool-dotwrap,:root.light .dsm-xdpool-dotwrap,body[data-theme='light'] .dsm-xdpool-dotwrap,body.light .dsm-xdpool-dotwrap,
:root[data-theme='light'] .dsm-xdpool-dotpanel,:root.light .dsm-xdpool-dotpanel,body[data-theme='light'] .dsm-xdpool-dotpanel,body.light .dsm-xdpool-dotpanel{
  --xdp-ok:#15803d;--xdp-low:#b45309;--xdp-err:#b91c1c;--xdp-muted:var(--dsw-alias-label-tertiary,#5b6472);
}
:root[data-theme='light'] .dsm-xdpool-dotpanel,:root.light .dsm-xdpool-dotpanel,body[data-theme='light'] .dsm-xdpool-dotpanel,body.light .dsm-xdpool-dotpanel{
  box-shadow:0 12px 32px rgb(15 23 42 / 14%),0 2px 8px rgb(15 23 42 / 8%);
}
@media (prefers-color-scheme: light){
  :root:not([data-theme='dark']):not(.dark) .dsm-xdpool-dotwrap,
  :root:not([data-theme='dark']):not(.dark) .dsm-xdpool-dotpanel{
    --xdp-ok:#15803d;--xdp-low:#b45309;--xdp-err:#b91c1c;
  }
}
@media (max-width: 520px){
  .dsm-xdpool-dotlabel{max-width:96px}
  .dsm-xdpool-dotroute{display:none}
}
`
