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
/* ── Composer native quota indicator (bottom dock + compact card popover) ────
   Lives in conversation.composer.dock. Uses semantic data-tone states with
   BOTH colour and geometric badge shape so status is never colour-only. */
.dsm-xdpool-dotwrap{--xdp-ok:#34d399;--xdp-low:#f59e0b;--xdp-err:#f87171;--xdp-brand:#6366f1;--xdp-muted:var(--dsw-alias-label-tertiary,#8a90a0);position:relative;display:inline-flex;align-items:center;gap:5px;flex:none;height:22px;margin:0 2px;vertical-align:middle}
body[data-dsh-claude-style] .dsm-xdpool-dotwrap{margin:0 6px 0 0}
.dsm-xdpool-dot{position:relative;appearance:none;-webkit-appearance:none;display:inline-grid;place-items:center;width:20px;height:20px;padding:0;margin:0;border:1px solid color-mix(in srgb, var(--dsw-alias-border-l2,#ffffff1f) 70%, transparent);background:color-mix(in srgb, var(--dsw-alias-bg-layer-2,#1c1e22) 72%, transparent);cursor:pointer;flex:none;border-radius:6px;color:var(--xdp-muted);transition:background-color .15s ease,border-color .15s ease,color .15s ease}
.dsm-xdpool-dot:hover{background:color-mix(in srgb, var(--dsw-alias-label-primary,#e8eaf0) 11%, transparent);border-color:color-mix(in srgb, var(--dsw-alias-label-primary,#e8eaf0) 24%, transparent)}
.dsm-xdpool-dot[aria-expanded='true']{background:color-mix(in srgb, var(--dsw-alias-label-primary,#e8eaf0) 14%, transparent);border-color:color-mix(in srgb, currentColor 45%, transparent)}
.dsm-xdpool-dot-glyph{display:block;width:12px;height:12px;background-color:currentColor;-webkit-mask-image:var(--xdpool-dot-mask, none);mask-image:var(--xdpool-dot-mask, none);-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-position:center;mask-position:center;-webkit-mask-size:12px 12px;mask-size:12px 12px;transition:color .15s ease}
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

.dsm-xdpool-dotlabel{display:inline-flex;align-items:baseline;gap:4px;min-width:14px;max-width:210px;font-size:12px;font-weight:500;line-height:16px;white-space:nowrap;color:var(--dsw-alias-label-secondary,#b9becd);font-variant-numeric:tabular-nums;overflow:hidden;cursor:pointer}
.dsm-xdpool-dotlabel-main{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-xdpool-dotlabel[data-state='alive']{color:var(--xdp-ok)}
.dsm-xdpool-dotlabel[data-state='empty']{color:var(--xdp-muted)}
.dsm-xdpool-dotlabel[data-tone='ok']{color:var(--xdp-ok)}
.dsm-xdpool-dotlabel[data-tone='low']{color:var(--xdp-low);font-weight:600}
.dsm-xdpool-dotlabel[data-tone='error']{color:var(--xdp-err)}
.dsm-xdpool-dotlabel[data-tone='nodata'],.dsm-xdpool-dotlabel[data-tone='loading'],.dsm-xdpool-dotlabel[data-tone='empty']{color:var(--xdp-muted)}
.dsm-xdpool-dotlabel[data-tone='unmetered']{color:var(--dsw-alias-label-secondary,#b9bfcc)}
.dsm-xdpool-dotlabel-tag{flex:none;font-size:10px;line-height:14px;font-weight:600;opacity:.92}

/* ── Compact card popover (inspired by dsh-magpie-usage) ──────────────────── */
.dsm-xdpool-dotpanel{--xdp-ok:#34d399;--xdp-low:#f59e0b;--xdp-err:#f87171;--xdp-brand:#6366f1;--xdp-muted:var(--dsw-alias-label-tertiary,#8a90a0);--xdp-surface:color-mix(in srgb, var(--dsw-alias-bg-layer-2,#18181b) 95%, transparent);--xdp-card:rgb(255 255 255 / 4%);--xdp-card-sub:rgb(255 255 255 / 2.5%);--xdp-line:rgb(255 255 255 / 10%);--xdp-line-sub:rgb(255 255 255 / 6%);position:fixed;z-index:80;width:min(344px,calc(100vw - 24px));max-height:min(490px,calc(100vh - 72px));display:flex;flex-direction:column;gap:10px;padding:12px 13px;border-radius:12px;border:1px solid var(--xdp-line);background:var(--xdp-surface);color:var(--dsw-alias-label-primary,#f4f4f5);backdrop-filter:blur(24px);-webkit-backdrop-filter:blur(24px);box-shadow:0 22px 44px rgb(0 0 0 / 56%),0 0 0 1px rgb(255 255 255 / 5%);overflow-y:auto;box-sizing:border-box;animation:dsm-xdpool-dotpanel-in .14s cubic-bezier(.16,1,.3,1)}
.dsm-xdpool-dotpanel::-webkit-scrollbar{width:5px;height:5px}
.dsm-xdpool-dotpanel::-webkit-scrollbar-track{background:transparent}
.dsm-xdpool-dotpanel::-webkit-scrollbar-thumb{background:rgb(128 128 128 / 32%);border-radius:3px}
@keyframes dsm-xdpool-dotpanel-in{from{opacity:0;transform:translateY(4px) scale(.985)}to{opacity:1;transform:none}}

/* Top header: brand + title + used/remaining switch + refresh */
.dsm-xdpool-dotpanel-top{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-bottom:8px;border-bottom:1px solid var(--xdp-line-sub)}
.dsm-xdpool-dotpanel-brand{display:inline-flex;align-items:center;gap:6px;min-width:0}
.dsm-xdpool-dotpanel-brand-icon{display:block;width:15px;height:15px;flex:none;background-color:var(--xdp-brand);-webkit-mask-image:var(--xdpool-dot-mask, none);mask-image:var(--xdpool-dot-mask, none);-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-position:center;mask-position:center;-webkit-mask-size:15px 15px;mask-size:15px 15px}
.dsm-xdpool-dotpanel-title{font-size:13px;font-weight:650;color:var(--dsw-alias-label-primary,#f4f4f5);white-space:nowrap}
.dsm-xdpool-dotpanel-tools{display:inline-flex;align-items:center;gap:6px;flex:none}
.dsm-xdpool-dotseg{display:inline-flex;padding:2px;border-radius:6px;background:var(--xdp-card-sub);border:1px solid var(--xdp-line-sub)}
.dsm-xdpool-dotseg-btn{appearance:none;-webkit-appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#a1a1aa);font-size:11px;line-height:15px;padding:2px 7px;border-radius:4px;cursor:pointer;transition:background-color .15s ease,color .15s ease}
.dsm-xdpool-dotseg-btn[data-active='true']{background:var(--xdp-brand);color:#fff;font-weight:600}
.dsm-xdpool-dotrefresh{appearance:none;-webkit-appearance:none;display:inline-grid;place-items:center;width:24px;height:22px;padding:0;border-radius:6px;border:1px solid var(--xdp-line-sub);background:var(--xdp-card-sub);color:var(--dsw-alias-label-secondary,#a1a1aa);cursor:pointer;transition:background-color .15s ease,color .15s ease}
.dsm-xdpool-dotrefresh:hover{background:var(--xdp-card);color:var(--dsw-alias-label-primary,#f4f4f5)}

/* Session banner */
.dsm-xdpool-dotbanner{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 9px;border-radius:7px;background:var(--xdp-card-sub);border:1px solid var(--xdp-line-sub);font-size:11px;line-height:15px;color:var(--dsw-alias-label-secondary,#a1a1aa)}
.dsm-xdpool-dotbanner-left{display:inline-flex;align-items:center;gap:5px;min-width:0;overflow:hidden}
.dsm-xdpool-dotbanner-bolt{color:var(--xdp-ok);flex:none}
.dsm-xdpool-dotbanner-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-xdpool-dotbanner-action{flex:none;appearance:none;-webkit-appearance:none;border:0;background:none;padding:0;color:var(--dsw-alias-label-tertiary,#71717a);font-size:10.5px;cursor:pointer;white-space:nowrap}
.dsm-xdpool-dotbanner-action:hover{color:var(--dsw-alias-label-primary,#f4f4f5);text-decoration:underline}

/* Nested channel & account cards */
.dsm-xdpool-dotcard{display:flex;flex-direction:column;gap:8px;padding:10px 11px;border-radius:9px;background:var(--xdp-card);border:1px solid var(--xdp-line)}
.dsm-xdpool-dotpanel-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.dsm-xdpool-dotpanel-head-left{display:inline-flex;align-items:center;gap:6px;min-width:0;overflow:hidden}
.dsm-xdpool-dotpanel-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--xdp-ok)}
.dsm-xdpool-dotpanel-dot[data-tone='low']{background:var(--xdp-low)}
.dsm-xdpool-dotpanel-dot[data-tone='error']{background:var(--xdp-err)}
.dsm-xdpool-dotpanel-dot[data-tone='empty'],.dsm-xdpool-dotpanel-dot[data-tone='nodata'],.dsm-xdpool-dotpanel-dot[data-tone='loading']{background:var(--xdp-muted)}
.dsm-xdpool-dotpanel-dot[data-tone='unmetered']{background:var(--xdp-brand)}
.dsm-xdpool-dotpanel-channel{font-size:13px;font-weight:650;letter-spacing:.01em;color:var(--dsw-alias-label-primary,#f4f4f5);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.dsm-xdpool-dotpanel-status{flex:none;display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:5px;font-size:10.5px;line-height:16px;font-weight:600;white-space:nowrap;color:var(--xdp-muted);background:color-mix(in srgb, var(--xdp-muted) 14%, transparent);border:1px solid color-mix(in srgb, var(--xdp-muted) 22%, transparent)}
.dsm-xdpool-dotpanel-status[data-tone='ok']{color:var(--xdp-ok);background:color-mix(in srgb, var(--xdp-ok) 13%, transparent);border-color:color-mix(in srgb, var(--xdp-ok) 25%, transparent)}
.dsm-xdpool-dotpanel-status[data-tone='low']{color:var(--xdp-low);background:color-mix(in srgb, var(--xdp-low) 15%, transparent);border-color:color-mix(in srgb, var(--xdp-low) 30%, transparent)}
.dsm-xdpool-dotpanel-status[data-tone='error']{color:var(--xdp-err);background:color-mix(in srgb, var(--xdp-err) 14%, transparent);border-color:color-mix(in srgb, var(--xdp-err) 28%, transparent)}
.dsm-xdpool-dotpanel-status[data-tone='unmetered']{color:var(--dsw-alias-label-secondary,#b9bfcc);background:var(--xdp-card-sub);border-color:var(--xdp-line-sub)}

/* Progress row inside channel card */
.dsm-xdpool-dotprog-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-size:11px;line-height:16px}
.dsm-xdpool-dotprog-k{color:var(--dsw-alias-label-primary,#f4f4f5);font-weight:500}
.dsm-xdpool-dotprog-v{display:inline-flex;align-items:baseline;gap:6px;font-variant-numeric:tabular-nums}
.dsm-xdpool-dotprog-pct{font-weight:650;color:var(--xdp-ok)}
.dsm-xdpool-dotprog-pct[data-full='true']{color:var(--xdp-low)}
.dsm-xdpool-dotprog-rem{font-size:10.5px;color:var(--dsw-alias-label-secondary,#a1a1aa)}
.dsm-xdpool-dotbar{height:6px;border-radius:999px;overflow:hidden;background:rgb(255 255 255 / 9%);margin:0}
.dsm-xdpool-dotbar-fill{height:100%;border-radius:999px;background:var(--xdp-ok);transition:width .25s cubic-bezier(.16,1,.3,1),background-color .18s ease}
.dsm-xdpool-dotbar-fill[data-full='true']{background:var(--xdp-low)}
.dsm-xdpool-dotprog-sub{font-size:10px;line-height:14px;color:var(--dsw-alias-label-tertiary,#71717a);text-align:right}

/* 4-cell summary grid: total / expiring / permanent / spentToday */
.dsm-xdpool-dotgrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}
.dsm-xdpool-dotstat{display:flex;flex-direction:column;gap:1px;padding:5px 7px;border-radius:6px;background:var(--xdp-card-sub);border:1px solid var(--xdp-line-sub);min-width:0}
.dsm-xdpool-dotstat-k{font-size:10px;line-height:14px;color:var(--dsw-alias-label-tertiary,#71717a);white-space:nowrap}
.dsm-xdpool-dotstat-v{font-size:12px;line-height:16px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,#f4f4f5);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-xdpool-dotstat-v[data-accent='warn']{color:var(--xdp-low)}
.dsm-xdpool-dotstat-v[data-accent='ok']{color:var(--xdp-ok)}

/* Same-channel accounts list (compact cards with 1-click switch/pin, independently scrollable for many accounts).
 * The panel is a flex column capped at 490px with overflow-y:auto. Without flex:none on the
 * accounts section/cards and a min-height on the list, flex-shrink squeezes the account cards
 * to zero height whenever other sections (long model names, extra stats) push the panel over
 * that cap — the "本渠道账号" header stays visible but no account card or switch button can be
 * seen. Keep the section/cards at their natural height and let the list scroll internally. */
.dsm-xdpool-dotaccts{display:flex;flex-direction:column;gap:6px;min-height:0;flex:none}
.dsm-xdpool-dotaccts-head{display:flex;align-items:center;justify-content:space-between;font-size:10.5px;color:var(--dsw-alias-label-tertiary,#71717a);padding:0 1px;flex:none}
.dsm-xdpool-dotaccts-list{display:flex;flex-direction:column;gap:6px;min-height:64px;max-height:220px;overflow-y:auto;padding-right:2px;flex:none}
.dsm-xdpool-dotaccts-list::-webkit-scrollbar{width:4px;height:4px}
.dsm-xdpool-dotaccts-list::-webkit-scrollbar-track{background:transparent}
.dsm-xdpool-dotaccts-list::-webkit-scrollbar-thumb{background:rgb(128 128 128 / 32%);border-radius:3px}
.dsm-xdpool-dotacct{display:flex;flex:none;flex-direction:column;gap:5px;padding:7px 9px;border-radius:8px;background:var(--xdp-card);border:1px solid var(--xdp-line-sub);transition:border-color .15s ease,background-color .15s ease}
.dsm-xdpool-dotacct[data-active='true']{border-color:color-mix(in srgb, var(--xdp-ok) 45%, transparent);background:color-mix(in srgb, var(--xdp-ok) 6%, var(--xdp-card))}
.dsm-xdpool-dotacct-top{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0}
.dsm-xdpool-dotacct-name{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-primary,#f4f4f5);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.dsm-xdpool-dotacct-actions{display:inline-flex;align-items:center;gap:4px;flex:none}
.dsm-xdpool-dotacct-tag{font-size:9.5px;line-height:14px;padding:0 5px;border-radius:4px;background:var(--xdp-card-sub);border:1px solid var(--xdp-line-sub);color:var(--dsw-alias-label-secondary,#a1a1aa);white-space:nowrap}
.dsm-xdpool-dotacct-tag[data-kind='serving']{color:var(--xdp-ok);border-color:color-mix(in srgb, var(--xdp-ok) 35%, transparent);background:color-mix(in srgb, var(--xdp-ok) 12%, transparent)}
.dsm-xdpool-dotacct-tag[data-kind='warn']{color:var(--xdp-low);border-color:color-mix(in srgb, var(--xdp-low) 35%, transparent);background:color-mix(in srgb, var(--xdp-low) 12%, transparent)}
.dsm-xdpool-dotacct-btn{appearance:none;-webkit-appearance:none;padding:1px 6px;border-radius:4px;border:1px solid var(--xdp-line);background:var(--xdp-card-sub);color:var(--dsw-alias-label-secondary,#a1a1aa);font-size:10px;line-height:15px;cursor:pointer;white-space:nowrap;transition:all .14s ease}
.dsm-xdpool-dotacct-btn:hover{border-color:color-mix(in srgb, var(--xdp-brand) 55%, transparent);color:var(--dsw-alias-label-primary,#f4f4f5);background:color-mix(in srgb, var(--xdp-brand) 16%, transparent)}
.dsm-xdpool-dotacct-btn[data-pinned='true']{border-color:color-mix(in srgb, var(--xdp-brand) 55%, transparent);background:color-mix(in srgb, var(--xdp-brand) 22%, transparent);color:#c7d2fe}
.dsm-xdpool-dotacct-nums{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 10px;font-size:10.5px;line-height:15px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary,#a1a1aa)}
.dsm-xdpool-dotacct-nums b{font-weight:600;color:var(--dsw-alias-label-primary,#f4f4f5)}
.dsm-xdpool-dotacct-nums .is-exp{color:var(--xdp-low)}
.dsm-xdpool-dotacct-bar{height:4px;border-radius:999px;overflow:hidden;background:rgb(255 255 255 / 8%)}
.dsm-xdpool-dotacct-bar span{display:block;height:100%;border-radius:999px;background:var(--xdp-ok)}
.dsm-xdpool-dotacct-bar span[data-low='true']{background:var(--xdp-low)}

/* Detail key-value rows & footer */
.dsm-xdpool-dotpanel-rows{display:flex;flex-direction:column;gap:4px}
.dsm-xdpool-dotpanel-sec{display:grid;grid-template-columns:auto minmax(0,1fr);gap:10px;align-items:baseline;font-size:11px;line-height:16px}
.dsm-xdpool-dotpanel-k{color:var(--dsw-alias-label-tertiary,#8a90a0);white-space:nowrap}
.dsm-xdpool-dotpanel-v{text-align:right;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,#e8eaf0);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.dsm-xdpool-dotpanel-more{display:flex;flex-direction:column;gap:3px;padding-top:7px;margin-top:1px;border-top:1px solid var(--xdp-line-sub)}
.dsm-xdpool-dotpanel-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;font-size:11px;line-height:16px}
.dsm-xdpool-dotpanel-rowname{color:var(--dsw-alias-label-tertiary,#8a90a0);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-xdpool-dotpanel-rowname[data-used='true']{color:var(--dsw-alias-label-secondary,#b9bfcc)}
.dsm-xdpool-dotpanel-rowval{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary,#b9bfcc);white-space:nowrap}
.dsm-xdpool-dotpanel-hint{margin:0;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary,#8a90a0)}
.dsm-xdpool-dotpanel-k-sub{display:block;font-size:10px;line-height:14px;color:var(--dsw-alias-label-tertiary,#8a90a0)}
.dsm-xdpool-dotpanel-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:7px;border-top:1px solid var(--xdp-line-sub);font-size:10px;color:var(--dsw-alias-label-tertiary,#71717a)}
.dsm-xdpool-dotpanel-foot-model{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:200px}

/* Inline session route + pin + free recovery */
.dsm-xdpool-dotroute{display:flex;flex-direction:column;justify-content:center;gap:1px;min-width:0;max-width:160px;margin-left:4px}
.dsm-xdpool-dotroute-line{display:flex;align-items:baseline;gap:4px;min-width:0;font-size:10px;line-height:13px}
.dsm-xdpool-dotroute-line .dsm-xdpool-dotpanel-k{font-size:10px;line-height:13px}
.dsm-xdpool-dotroute-v{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary,#b9bfcc)}
.dsm-xdpool-dotpin{font-size:9px;line-height:13px;margin-left:4px;color:var(--xdp-ok);white-space:nowrap}
.dsm-xdpool-dotpin-select{max-width:100%;min-width:0;font-size:10.5px;line-height:16px;padding:1px 5px;border-radius:6px;border:1px solid var(--xdp-line);background:var(--dsw-alias-bg-layer-1,#23262d);color:var(--dsw-alias-label-primary,#e8eaf0);cursor:pointer}
.dsm-xdpool-dotpin-select:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:2px}
.dsm-xdpool-dotrecovery{display:inline-flex;align-items:center;gap:5px;max-width:210px;margin-left:6px;padding:1px 5px;border-radius:6px;font-size:10px;line-height:14px;color:var(--xdp-ok);background:color-mix(in srgb, var(--xdp-ok) 12%, transparent);white-space:nowrap}
.dsm-xdpool-dotrecovery-text{overflow:hidden;text-overflow:ellipsis;min-width:0}
.dsm-xdpool-dotrecovery-btn{flex:none;appearance:none;-webkit-appearance:none;padding:0 5px;border:1px solid color-mix(in srgb, var(--xdp-ok) 45%, transparent);border-radius:5px;background:none;color:var(--xdp-ok);font-size:10px;line-height:14px;cursor:pointer}
.dsm-xdpool-dotrecovery-btn:hover{background:color-mix(in srgb, var(--xdp-ok) 18%, transparent)}
.dsm-xdpool-dotrecovery-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:2px}
.dsm-xdpool-dotrecovery-ok{margin-left:6px;font-size:10px;line-height:14px;color:var(--xdp-ok);white-space:nowrap}

/* 实时路由链路（限定在弹出面板内） */
.dsm-xdpool-dotpanel .dsm-xdpool-dotroute{display:flex;flex-direction:column;gap:0;padding:2px 0;max-width:none;margin-left:0}
.dsm-xdpool-dotroute-node{position:relative;padding:4px 6px 4px 14px;margin-left:5px;border-left:1px solid var(--xdp-line)}
.dsm-xdpool-dotroute-node::before{content:'';position:absolute;left:-3.5px;top:10px;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#8a90a0)}
.dsm-xdpool-dotroute-node[data-served='true']{border-left-color:var(--xdp-ok);background:color-mix(in srgb, var(--xdp-ok) 7%, transparent);border-radius:0 6px 6px 0}
.dsm-xdpool-dotroute-node[data-served='true']::before{background:var(--xdp-ok)}
.dsm-xdpool-dotroute-name{display:block;font-size:11px;line-height:15px;color:var(--dsw-alias-label-primary,#e8eaf0);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-xdpool-dotroute-why{display:block;font-size:10px;line-height:14px;color:var(--dsw-alias-label-tertiary,#8a90a0)}
.dsm-xdpool-dotroute-bar{height:3px;border-radius:999px;background:rgb(255 255 255 / 9%);margin-top:3px;overflow:hidden}
.dsm-xdpool-dotroute-bar span{display:block;height:100%;border-radius:999px;background:var(--xdp-ok)}
.dsm-xdpool-dotroute-bar span[data-full='true']{background:var(--xdp-low)}

/* 浅色主题成套覆盖（高对比度 AA + 柔和阴影） */
:root[data-theme='light'] .dsm-xdpool-dotwrap,:root.light .dsm-xdpool-dotwrap,body[data-theme='light'] .dsm-xdpool-dotwrap,body.light .dsm-xdpool-dotwrap,
:root[data-theme='light'] .dsm-xdpool-dotpanel,:root.light .dsm-xdpool-dotpanel,body[data-theme='light'] .dsm-xdpool-dotpanel,body.light .dsm-xdpool-dotpanel{
  --xdp-ok:#047857;--xdp-low:#b45309;--xdp-err:#dc2626;--xdp-brand:#4f46e5;--xdp-muted:var(--dsw-alias-label-tertiary,#61666b);
  --xdp-surface:rgb(255 255 255 / 97%);--xdp-card:rgb(15 17 21 / 3.5%);--xdp-card-sub:rgb(15 17 21 / 2%);--xdp-line:rgb(15 17 21 / 12%);--xdp-line-sub:rgb(15 17 21 / 7%);
}
:root[data-theme='light'] .dsm-xdpool-dotpanel,:root.light .dsm-xdpool-dotpanel,body[data-theme='light'] .dsm-xdpool-dotpanel,body.light .dsm-xdpool-dotpanel{
  box-shadow:0 16px 40px rgb(15 17 21 / 16%),0 0 0 1px rgb(15 17 21 / 4%);
}
:root[data-theme='light'] .dsm-xdpool-dotbar,:root.light .dsm-xdpool-dotbar,body[data-theme='light'] .dsm-xdpool-dotbar,body.light .dsm-xdpool-dotbar,
:root[data-theme='light'] .dsm-xdpool-dotacct-bar,:root.light .dsm-xdpool-dotacct-bar,body[data-theme='light'] .dsm-xdpool-dotacct-bar,body.light .dsm-xdpool-dotacct-bar{
  background:rgb(15 17 21 / 8%);
}
:root[data-theme='light'] .dsm-xdpool-dotacct-btn[data-pinned='true'],body[data-theme='light'] .dsm-xdpool-dotacct-btn[data-pinned='true']{
  color:#4338ca;
}
@media (prefers-color-scheme: light){
  :root:not([data-theme='dark']):not(.dark) .dsm-xdpool-dotwrap,
  :root:not([data-theme='dark']):not(.dark) .dsm-xdpool-dotpanel{
    --xdp-ok:#047857;--xdp-low:#b45309;--xdp-err:#dc2626;--xdp-brand:#4f46e5;
  }
}
@media (max-width: 520px){
  .dsm-xdpool-dotlabel{max-width:110px}
  .dsm-xdpool-dotroute{display:none}
  .dsm-xdpool-dockpill-main{max-width:112px}
}

/* Unified Magpie-mode bottom dock pill (calm, zero redundant progress bar) */
.dsm-xdpool-dockpill{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 9px 0 6px;border-radius:999px;border:1px solid var(--xdp-line);background:var(--xdp-card);color:var(--dsw-alias-label-primary,#eceff5);font-size:11.5px;line-height:1;font-variant-numeric:tabular-nums;cursor:pointer;transition:background-color .14s ease,border-color .14s ease;max-width:100%}
.dsm-xdpool-dockpill:hover{background:color-mix(in srgb,var(--xdp-card) 60%,rgb(255 255 255 / 9%));border-color:color-mix(in srgb,var(--xdp-line) 70%,rgb(255 255 255 / 22%))}
.dsm-xdpool-dockpill:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#6366f1);outline-offset:2px}
.dsm-xdpool-dockpill[data-tone='error']{border-color:color-mix(in srgb,var(--xdp-err) 42%,transparent);background:color-mix(in srgb,var(--xdp-err) 10%,transparent)}
.dsm-xdpool-dockpill-icon{position:relative;display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;flex:none}
.dsm-xdpool-dockpill-main{max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;letter-spacing:-0.01em}
.dsm-xdpool-dockpill-tag{font-size:10.5px;color:var(--dsw-alias-label-secondary,#a1a1aa);white-space:nowrap}
.dsm-xdpool-dockpill-tag[data-tone='low']{color:var(--xdp-low)}
.dsm-xdpool-dockpill-tag[data-tone='err']{color:var(--xdp-err)}

/* Independent Magpie Popover (single cohesive surface, hero channel focus, zero progress bar) */
.dsm-xdpool-pop-conn{display:inline-flex;align-items:center;gap:5px;padding:2px 7px;border-radius:999px;font-size:10.5px;font-weight:500;background:var(--xdp-card);border:1px solid var(--xdp-line-sub);color:var(--dsw-alias-label-secondary,#a1a1aa);white-space:nowrap}
.dsm-xdpool-pop-conn[data-tone='ok']{color:var(--xdp-ok);border-color:color-mix(in srgb,var(--xdp-ok) 30%,transparent);background:color-mix(in srgb,var(--xdp-ok) 10%,transparent)}
.dsm-xdpool-pop-conn[data-tone='error']{color:var(--xdp-err);border-color:color-mix(in srgb,var(--xdp-err) 30%,transparent);background:color-mix(in srgb,var(--xdp-err) 10%,transparent)}
.dsm-xdpool-pop-conn[data-tone='nodata']{color:var(--xdp-low);border-color:color-mix(in srgb,var(--xdp-low) 30%,transparent);background:color-mix(in srgb,var(--xdp-low) 10%,transparent)}
.dsm-xdpool-pop-conn-dot{width:5.5px;height:5.5px;border-radius:50%;background:currentColor;flex:none}

.dsm-xdpool-pop-hero{padding:6px 2px 10px;display:flex;flex-direction:column;gap:5px}
.dsm-xdpool-pop-eyebrow{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:10.5px;color:var(--dsw-alias-label-tertiary,#8a90a0)}
.dsm-xdpool-pop-chrow{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.dsm-xdpool-pop-chname{font-size:14px;font-weight:600;letter-spacing:-0.015em;color:var(--dsw-alias-label-primary,#f4f4f5);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-xdpool-pop-pct{font-size:13px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary,#a1a1aa);flex:none}
.dsm-xdpool-pop-pct[data-tone='low']{color:var(--xdp-low)}
.dsm-xdpool-pop-pct[data-tone='err']{color:var(--xdp-err)}
.dsm-xdpool-pop-figure{display:flex;align-items:baseline;gap:6px;margin-top:2px;font-variant-numeric:tabular-nums}
.dsm-xdpool-pop-rem{font-size:23px;font-weight:600;line-height:1.15;letter-spacing:-0.025em;color:var(--dsw-alias-label-primary,#f4f4f5)}
.dsm-xdpool-pop-tot{font-size:12px;color:var(--dsw-alias-label-tertiary,#8a90a0)}
.dsm-xdpool-pop-sub{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;margin-top:3px;font-size:11px;color:var(--dsw-alias-label-tertiary,#8a90a0);font-variant-numeric:tabular-nums}
.dsm-xdpool-pop-sub .is-warn{color:var(--xdp-low);font-weight:500}

.dsm-xdpool-pop-meta{padding:9px 2px 2px;border-top:1px solid var(--xdp-line-sub);display:flex;flex-direction:column;gap:5px}
.dsm-xdpool-pop-line{display:flex;align-items:baseline;justify-content:space-between;gap:12px;font-size:11.5px;line-height:1.45}
.dsm-xdpool-pop-k{color:var(--dsw-alias-label-tertiary,#8a90a0);white-space:nowrap}
.dsm-xdpool-pop-v{color:var(--dsw-alias-label-primary,#e8eaf0);font-variant-numeric:tabular-nums;text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-xdpool-pop-v.is-muted{color:var(--dsw-alias-label-tertiary,#8a90a0);font-size:11px}
.dsm-xdpool-pop-v .is-err{color:var(--xdp-err)}

.dsm-xdpool-dotpanel-link{display:inline-flex;align-items:center;gap:3px;color:var(--dsw-alias-brand-primary,#818cf8);text-decoration:none;font-weight:500;padding:2px 6px;border-radius:6px;transition:background-color .14s ease}
.dsm-xdpool-dotpanel-link:hover{background:color-mix(in srgb,var(--xdp-brand) 14%,transparent)}
`
