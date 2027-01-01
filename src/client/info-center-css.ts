/**
 * Account-pool info center (Phase 2).
 *
 * The page's product rule: 90% of visits are "is my stuff alive" — balance,
 * today's check-in, expiry, which models are on — so the foreground is read-only
 * and dense, and every management control lives behind one of three doors:
 *
 *   ⚙ 管理        channel note / usage strategy / automation
 *   ⋯ 操作        refresh balances / claim everything / add account
 *   + 添加渠道     the unbound channels, searchable
 *
 * The models list does not follow that rule, and deliberately so: there is no
 * second door. Every model is a pill that toggles on click, with the rest of
 * its state behind a right-click menu — the two things people come here for
 * (turn one off, read its window) must not cost an extra click to reach.
 *
 * Every rule here is scoped to `.app` and, where the layout changes with the
 * panel width, keyed on `.app[data-w]` — never on the browser viewport. That is
 * what keeps a 500px settings dialog from inheriting desktop/tablet media rules.
 *
 * Injected once through `installDesignCss()` (design-style.ts), before the
 * light/host theme layers, so theme variables always win over these colours.
 *
 * @module dsh-xdpool/client/info-center-css
 */
export const INFO_CENTER_CSS = `
/* ============================================================
   1. 渠道导航：已登录为主角，未登录收进「添加渠道」
   ============================================================ */
.app .ic-add-channel{
  display:flex;align-items:center;justify-content:center;gap:6px;
  flex:0 0 auto;margin:8px var(--s2) 4px;padding:7px 10px;
  border:1px dashed var(--line-2);border-radius:var(--r-sm);
  background:transparent;color:var(--muted);
  font-size:var(--fs-xs);white-space:nowrap;
  position:sticky;bottom:0;z-index:1;
}
.app .ic-add-channel:hover{
  border-color:var(--line-3);color:var(--text);background:var(--surface-2);
}
.app .ic-add-plus{
  display:inline-grid;place-items:center;
  width:14px;height:14px;border-radius:4px;
  background:var(--surface-3);color:var(--muted);
  font-size:12px;line-height:1;font-weight:600;flex:0 0 auto;
}
.app .ic-add-label{min-width:0;overflow:hidden;text-overflow:ellipsis}
.app .ic-list-empty{
  margin:0;padding:14px var(--s3);color:var(--faint);
  font-size:var(--fs-xs);line-height:1.65;
}
.app .ic-ch{gap:6px}
.app .ic-ch-dot{
  width:5px;height:5px;border-radius:50%;flex:0 0 auto;
  background:var(--faint);
}
.app .ic-ch-dot[data-tone="ok"]{background:var(--ok)}
.app .ic-ch-dot[data-tone="warn"]{background:var(--warn)}
.app .ic-ch-dot[data-tone="err"]{background:var(--danger)}
.app .ic-ch-balance{
  margin-left:auto;flex:0 0 auto;
  font-size:var(--fs-xs);color:var(--faint);
  font-variant-numeric:tabular-nums;white-space:nowrap;
}

/* 添加渠道选择器 —— 桌面居中，手机底部抽屉 */
.app{position:relative;--accent-soft:var(--accent-dim)}
.app .ic-picker-mask{
  position:absolute;inset:0;z-index:130;
  display:flex;align-items:center;justify-content:center;
  padding:16px;background:rgba(0,0,0,.46);
  animation:ic-fade-in .14s ease-out both;
}
.app .ic-picker{
  width:min(520px,100%);max-height:100%;
  display:flex;flex-direction:column;gap:10px;
  padding:14px;border-radius:14px;
  border:1px solid var(--line-2);background:var(--surface-2);
  box-shadow:var(--sh-lg);overflow:hidden;
  animation:ic-pop-in .16s ease-out both;
}
@keyframes ic-fade-in{from{opacity:0}to{opacity:1}}
@keyframes ic-pop-in{from{opacity:0;transform:translateY(6px) scale(.985)}to{opacity:1;transform:none}}
.app .ic-picker-head{display:flex;align-items:center;gap:8px;flex-shrink:0}
.app .ic-picker-title{flex:1 1 auto;font-size:var(--fs-md);font-weight:600;color:var(--text)}
.app .ic-picker-search{
  width:100%;height:32px;padding:0 10px;flex-shrink:0;
  border:1px solid var(--line-2);border-radius:8px;
  background:var(--surface);color:var(--text);font-size:var(--fs-sm);
  /* 实体不透明底 + 底部分隔线：列表从它下面滚过时不再透出残影 */
  position:relative;z-index:1;
}
.app .ic-picker-search:focus{outline:2px solid var(--line-3);outline-offset:-1px;border-color:transparent}
.app .ic-picker-search-wrap{
  flex-shrink:0;
  padding-bottom:6px;
  border-bottom:1px solid var(--line-2);
}
.app .ic-picker-list{
  display:flex;flex-direction:column;gap:2px;
  flex:1 1 auto;min-height:0;overflow-y:auto;padding-right:2px;
  /* 上下留白：首行不再贴着搜索框被裁半行，末行不再贴死弹窗下边框 */
  padding-top:6px;
  padding-bottom:8px;
}
.app .ic-picker-item{
  display:flex;align-items:center;gap:10px;width:100%;
  padding:7px 8px;border:0;border-radius:8px;background:transparent;
  color:var(--text);font-size:var(--fs-sm);text-align:left;
}
.app .ic-picker-item:hover{background:var(--surface-3)}
.app .ic-picker-item .ch-mark{
  width:26px;height:26px;flex-basis:26px;
  /* 图标容器规范：固定尺寸 + 统一圆角 + 柔和底框 —— 白底方块、透明 logo、
     圆形图标与 MJ/MI 字母块在弹窗里坐进同一个视觉框。 */
  border-radius:var(--r-md);
  background-color:var(--surface-3);
  box-shadow:inset 0 0 0 1px var(--line);
  overflow:hidden;
}
.app .ic-picker-name{min-width:0;flex:0 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.app .ic-picker-org{
  margin-left:auto;flex:0 0 auto;color:var(--faint);
  font-size:var(--fs-xs);white-space:nowrap;
}
.app .ic-picker-empty{
  margin:0;padding:14px 6px;color:var(--faint);font-size:var(--fs-xs);text-align:center;
}
.app[data-w="phone"] .ic-picker-mask{align-items:flex-end;padding:12px 0 0}
.app[data-w="phone"] .ic-picker{
  width:100%;max-height:85%;border-radius:16px 16px 0 0;
  padding:12px 12px max(12px, env(safe-area-inset-bottom,0px));
  animation-name:ic-sheet-in;
}
@keyframes ic-sheet-in{from{transform:translateY(100%)}to{transform:none}}

/* ============================================================
   2. 详情页头部：健康状态 + 更新时间 + 两颗轻按钮
   ============================================================ */
.app .ic-mhead-title{gap:8px}
.app .mhead-title{
  flex:1 1 260px;min-width:0;row-gap:4px;
}
.app .mhead-title .mhead-org{overflow-wrap:anywhere}
.app .mhead-actions{
  margin-left:auto;flex-shrink:0;
}
.app .ic-updated{
  flex:0 0 auto;font-size:var(--fs-xs);color:var(--faint);
  font-variant-numeric:tabular-nums;white-space:nowrap;
}
.app .ic-mhead-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.app .ic-actions{position:relative;display:inline-flex}
/*
  手机档：.mhead 整体改成纵向排列，标题的 flex-basis（桌面档的
  「最小 260px 宽」）在纵轴里变成「高 260px」，标题组与 ⚙ 管理 / ⋯ 操作
  之间被撑出一大段空白。这里把它收回内容高度，头部只留 --s2 的换行间距。
*/
.app[data-w="phone"] .mhead{justify-content:flex-start}
.app[data-w="phone"] .mhead-title{flex:0 0 auto;width:100%}
.app[data-w="phone"] .mhead-actions{margin-left:0}
.app .ic-btn{
  display:inline-flex;align-items:center;justify-content:center;gap:4px;
  height:26px;padding:0 9px;
  border:1px solid var(--line-2);border-radius:6px;
  background:transparent;color:var(--muted);
  font-size:var(--fs-xs);white-space:nowrap;
}
.app .ic-btn:hover{border-color:var(--line-3);color:var(--text);background:var(--surface-2)}
.app .ic-btn[aria-expanded="true"]{
  border-color:var(--line-3);color:var(--text);background:var(--surface-2);
}
.app .ic-menu{
  position:absolute;top:calc(100% + 6px);right:0;z-index:70;
  min-width:168px;padding:4px;
  display:flex;flex-direction:column;gap:1px;
  border:1px solid var(--line-2);border-radius:10px;
  background:var(--surface-2);box-shadow:var(--sh-lg);
}
.app .ic-menu[data-align="left"]{left:0;right:auto}
.app .ic-menu-item{
  display:flex;align-items:center;gap:8px;width:100%;min-height:32px;
  padding:0 10px;border:0;border-radius:6px;background:transparent;
  color:var(--text);font-size:var(--fs-xs);text-align:left;white-space:nowrap;
}
.app .ic-menu-item:hover{background:var(--surface-3)}
.app .ic-menu-item:disabled{opacity:.45;cursor:not-allowed}

/* ============================================================
   3. 单行三列状态条 + 只读策略标签
   ============================================================ */
.app .ic-metrics{
  display:grid;grid-template-columns:repeat(3,minmax(0,1fr));
  gap:var(--s2);min-width:0;
}
.app .ic-metric{
  display:flex;flex-direction:column;gap:3px;min-width:0;
  padding:10px 12px;border:1px solid var(--line);
  border-radius:var(--r-lg);background:var(--surface);
}
.app .ic-metric-k{
  font-size:var(--fs-xs);color:var(--faint);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
}
.app .ic-metric-v{
  font-size:18px;font-weight:600;line-height:1.2;
  color:var(--text);font-variant-numeric:tabular-nums;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
}
.app .ic-metric[data-kind="credit"] .ic-metric-v{font-size:24px}
.app .ic-metric-u{font-size:var(--fs-xs);font-weight:400;color:var(--faint);margin-left:2px}
.app .ic-metric-sub{
  font-size:10px;line-height:1.4;color:var(--faint);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
}
.app .ic-metric[data-tone="todo"]{
  border-color:color-mix(in oklab, var(--warn) 46%, var(--line));
  background:color-mix(in oklab, var(--warn) 9%, var(--surface));
}
.app .ic-metric[data-tone="todo"] .ic-metric-v{color:var(--warn)}
.app .ic-metric[data-tone="done"] .ic-metric-v{color:var(--ok)}
.app .ic-metric[data-tone="none"] .ic-metric-v{color:var(--faint)}
.app .ic-chips{display:flex;flex-wrap:wrap;gap:6px;min-width:0}
.app .ic-chip{
  display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 9px;
  border:1px solid var(--line-2);border-radius:999px;
  background:transparent;color:var(--muted);
  font-size:11px;white-space:nowrap;
}
.app .ic-chip:hover{border-color:var(--line-3);color:var(--text);background:var(--surface-2)}

/* ============================================================
   4. 管理折叠面板
   ============================================================ */
.app .ic-manage{
  display:flex;flex-direction:column;gap:var(--s3);
  padding:var(--s3);border:1px solid var(--line);
  border-radius:var(--r-lg);background:var(--surface);
}
.app .ic-manage-head{display:flex;align-items:center;gap:8px}
.app .ic-manage-title{flex:1 1 auto;font-size:var(--fs-sm);font-weight:600;color:var(--text)}
.app .ic-icon-btn{
  display:inline-grid;place-items:center;width:24px;height:24px;padding:0;
  border:0;border-radius:6px;background:transparent;color:var(--faint);font-size:15px;line-height:1;
}
.app .ic-icon-btn:hover{background:var(--surface-3);color:var(--text)}
.app .ic-policies{display:flex;flex-direction:column;gap:var(--s3)}
.app .ic-seg{flex-wrap:wrap;gap:6px}
.app .ic-seg button{flex:0 0 auto;white-space:nowrap}

/* ============================================================
   5. 账号明细：自适应铺满，不再一个账号占 1/3
   ============================================================ */
.app .ic-accts{grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:var(--s2)}
.app[data-w="wide"] .ic-accts{grid-template-columns:repeat(auto-fit,minmax(300px,1fr))}
.app .ic-accts > .acct{min-width:0}
.app .ic-accts .acct-head{flex-wrap:wrap;row-gap:4px}
.app .ic-accts .acct-name{min-width:0}

/*
  手机档：账号卡头部强制单行。

  .acct-head 是 flex-wrap:wrap（桌面档徽标多时允许换行），但手机上
  「手机号 / 当前使用 / 正常」一起出现时，右侧的开关与 ⋯ 会被挤到第二行，
  卡片高度忽高忽低。这里改成不换行：姓名自己省略，徽标与右侧操作保持原尺寸，
  ⋯ 永远和开关钉在同一行右侧。
*/
.app[data-w="phone"] .ic-acct-head{flex-wrap:nowrap;row-gap:0;min-width:0}
.app[data-w="phone"] .ic-acct-head .acct-name{flex:1 1 auto;min-width:0}
.app[data-w="phone"] .ic-acct-head .ic-acct-serving,
.app[data-w="phone"] .ic-acct-head .ic-acct-state,
.app[data-w="phone"] .ic-acct-head .ic-acct-claim{
  flex:0 1 auto;min-width:0;max-width:30%;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.app[data-w="phone"] .ic-acct-head .ic-acct-menu-wrap,
.app[data-w="phone"] .ic-acct-head .sw{flex:0 0 auto}
.app .ic-accts .acct-total-v{font-size:22px;line-height:1.15}
.app .ic-acct-state{
  flex:0 0 auto;padding:0 6px;border-radius:999px;
  border:1px solid var(--line-2);color:var(--muted);
  font-size:10px;line-height:16px;white-space:nowrap;
}
.app .ic-acct-state[data-tone="ok"]{
  color:var(--ok);border-color:color-mix(in oklab, var(--ok) 36%, transparent);
  background:color-mix(in oklab, var(--ok) 9%, transparent);
}
.app .ic-acct-state[data-tone="err"]{
  color:var(--danger);border-color:color-mix(in oklab, var(--danger) 40%, transparent);
  background:color-mix(in oklab, var(--danger) 10%, transparent);
}
.app .ic-acct-state[data-tone="off"]{color:var(--faint)}
.app .ic-acct-claim{
  flex:0 0 auto;padding:0 6px;border-radius:999px;
  background:var(--surface-3);color:var(--muted);
  font-size:10px;line-height:16px;white-space:nowrap;
}
.app .ic-acct-claim[data-done="true"]{
  color:var(--ok);background:color-mix(in oklab, var(--ok) 10%, transparent);
}
.app .ic-acct-relogin{
  flex:0 0 auto;padding:0 6px;border-radius:999px;
  border:1px solid var(--line-2);background:var(--surface-2);color:var(--muted);
  font-size:10px;line-height:16px;white-space:nowrap;
}
.app .ic-acct-serving{
  flex:0 0 auto;padding:0 6px;border-radius:999px;
  background:var(--surface-2);color:var(--muted);
  font-size:10px;line-height:16px;white-space:nowrap;border:1px solid var(--line-2);
}
.app .acct[data-expired="true"]{
  border-color:color-mix(in oklab, var(--danger) 38%, var(--line));
}

/* ============================================================
   6. 模型：默认只读已启用，编辑态才展开全量
   ============================================================ */
.app .ic-model-chips{display:flex;flex-wrap:wrap;gap:6px;min-width:0}
.app .ic-model-chip{
  display:inline-flex;align-items:center;gap:5px;max-width:100%;
  padding:4px 8px;border:1px solid var(--line-2);border-radius:999px;
  background:var(--surface);font-size:var(--fs-xs);color:var(--text);
}
.app .ic-model-chip-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.app .ic-model-chip-tag{
  flex:0 0 auto;padding:0 4px;border-radius:4px;
  background:var(--surface-2);color:var(--muted);font-size:10px;line-height:14px;
  border:1px solid var(--line);
}
.app .ic-model-chip-mult{
  flex:0 0 auto;color:var(--faint);font-size:10px;
  font-variant-numeric:tabular-nums;
}
.app .ic-models-empty{
  display:flex;align-items:center;gap:6px;width:100%;
  padding:10px 12px;border:1px dashed var(--line-2);border-radius:8px;
  background:transparent;color:var(--faint);
  font-size:var(--fs-xs);text-align:left;
}
.app .ic-models-empty:hover{border-color:var(--line-3);color:var(--text);background:var(--surface-2)}
.app .ic-model-tools{
  display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0;
}
.app .ic-model-search{
  flex:1 1 160px;min-width:0;height:28px;padding:0 9px;
  border:1px solid var(--line-2);border-radius:6px;
  background:var(--surface);color:var(--text);font-size:var(--fs-xs);
}
.app .ic-model-search:focus{outline:2px solid var(--line-3);outline-offset:-1px;border-color:transparent}

/* ============================================================
   6b. 模型区（2026-12-29）：扁平胶囊 + 右键菜单 + 逐模型弹窗

   全部挂在 .ic-models 之下，或本身就是 ic- 前缀的新类 —— 不碰
   .models / .model / .kpis / .accts 这些设计稿类，免得改一处动到别的页。
   ============================================================ */
.app .ic-models-tabs{display:inline-flex;gap:2px;padding:2px;border:1px solid var(--line-2);border-radius:8px;background:var(--surface-2)}
.app .ic-models-tab{
  padding:2px 8px;border:0;border-radius:6px;background:transparent;
  color:var(--muted);font-size:var(--fs-xs);line-height:18px;white-space:nowrap;
}
.app .ic-models-tab[aria-pressed="true"]{background:var(--surface);color:var(--text);box-shadow:0 1px 2px rgba(0,0,0,.18)}
.app .ic-models-tab:hover{color:var(--text)}

.app .ic-model-pill-wrap{display:inline-flex;align-items:stretch;min-width:0;max-width:100%}
.app .ic-model-pill{border-top-right-radius:0;border-bottom-right-radius:0;border-right-width:0}
.app .ic-model-pill[data-on="false"]{opacity:.62;border-style:dashed;color:var(--muted)}
.app .ic-model-pill[data-on="false"] .ic-model-chip-name{text-decoration:line-through;text-decoration-thickness:1px}
.app .ic-model-pill[data-answer="on"]{border-color:color-mix(in oklab, var(--ok, #3fa96a) 55%, var(--line-2))}
.app .ic-model-pill[data-answer="off"]{border-color:color-mix(in oklab, var(--warn, #c98a2e) 45%, var(--line-2))}
.app .ic-model-pill-more{
  flex:0 0 auto;padding:0 6px;min-width:22px;
  border:1px solid var(--line-2);border-left:0;
  border-top-right-radius:999px;border-bottom-right-radius:999px;
  background:var(--surface);color:var(--faint);
  font-size:var(--fs-xs);line-height:1;
}
.app .ic-model-pill-more:hover{color:var(--text);background:var(--surface-2)}
.app .ic-model-chip-tag[data-probe="ok"]{color:var(--ok, #3fa96a);border-color:color-mix(in oklab, var(--ok, #3fa96a) 45%, var(--line))}
.app .ic-model-chip-tag[data-probe="bad"]{color:var(--danger);border-color:color-mix(in oklab, var(--danger) 45%, var(--line))}

.app .ic-model-menu{
  position:fixed;z-index:60;min-width:220px;max-width:min(320px, calc(100vw - 16px));
  display:flex;flex-direction:column;gap:1px;padding:6px;
  border:1px solid var(--line-2);border-radius:10px;
  background:var(--surface);box-shadow:0 12px 32px rgba(0,0,0,.32);
}
.app .ic-model-menu-label{padding:4px 8px 2px;font-size:10px;color:var(--faint);letter-spacing:.04em}
.app .ic-model-menu-item{
  display:flex;align-items:center;gap:8px;justify-content:flex-start;
  width:100%;padding:5px 8px;border:0;border-radius:6px;
  background:transparent;color:var(--text);font-size:var(--fs-xs);text-align:left;
}
.app .ic-model-menu-item:hover:not(:disabled){background:var(--surface-2)}
.app .ic-model-menu-item:disabled{color:var(--faint)}
/*
  单选项留一个固定 10px 的勾位：以前用 justify-content:space-between，
  那个 ::before 勾会被推到最左、文字被推到最右，中间空出一大截
  （「图片输入」三项就是这样裂开的）。勾位固定后选中与未选中的文字左沿一致。
*/
.app .ic-model-menu-item[role="menuitemradio"]::before{
  content:"";flex:0 0 10px;text-align:center;font-size:10px;
}
.app .ic-model-menu-item[data-checked="true"]::before{content:"✓";color:var(--ok, #3fa96a)}
.app .ic-model-menu-item[data-checked="true"]{color:var(--text)}
/* 探活结果仍靠右：位置由 margin 抢，不再靠 justify-content。 */
.app .ic-model-menu-note{max-width:180px;margin-left:auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px;color:var(--faint)}
.app .ic-model-menu-note[data-probe="ok"]{color:var(--ok, #3fa96a)}
.app .ic-model-menu-note[data-probe="bad"]{color:var(--danger)}
.app .ic-model-menu-split{height:1px;margin:4px 2px;background:var(--line-2)}

.app .ic-model-dialog-backdrop{
  position:fixed;inset:0;z-index:70;display:flex;align-items:center;justify-content:center;
  padding:16px;background:rgba(0,0,0,.45);
}
.app .ic-model-dialog{
  display:flex;flex-direction:column;gap:10px;
  width:min(420px, 100%);max-height:calc(100vh - 32px);overflow:auto;
  padding:14px;border:1px solid var(--line-2);border-radius:12px;
  background:var(--surface);box-shadow:0 18px 48px rgba(0,0,0,.4);
}
.app .ic-model-dialog-head{display:flex;align-items:center;gap:8px;justify-content:space-between}
.app .ic-model-dialog-title{font-size:var(--fs-sm, 13px);font-weight:600;color:var(--text);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.app .ic-model-dialog-id{
  margin:0;font-size:10px;color:var(--faint);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.app .ic-model-dialog-row{display:flex;align-items:center;gap:8px;justify-content:space-between;flex-wrap:wrap;font-size:var(--fs-xs);color:var(--muted)}
.app .ic-model-dialog-seg{display:inline-flex;gap:2px;padding:2px;border:1px solid var(--line-2);border-radius:8px;background:var(--surface-2)}
.app .ic-model-dialog-note{margin:0;font-size:10px;line-height:1.6;color:var(--faint)}
.app .ic-model-dialog-actions{display:flex;justify-content:flex-end;gap:8px;padding-top:2px}
.app .ic-model-dialog-actions .ic-btn[data-primary="true"]{
  border-color:color-mix(in oklab, var(--line-3) 70%, var(--text));
  color:var(--text);background:var(--surface-2);
}

/* 窄屏：胶囊保持一行一个的呼吸感，菜单与弹窗都不许出视口。 */
.app[data-w="phone"] .ic-models .sec-head,
.app[data-w="narrow"] .ic-models .sec-head{flex-wrap:wrap}
/*
   窄屏只放宽上限，不再用 !important 顶掉内联定位：
   位置现在由 JS 按视口量过再给，!important 会把它按回左上角。
*/
.app[data-w="phone"] .ic-model-menu{min-width:0;max-width:calc(100vw - 16px)}
.app[data-w="phone"] .ic-model-dialog{padding:12px;border-radius:10px}
.app[data-w="phone"] .ic-model-dialog-row{flex-direction:column;align-items:flex-start}

/*
   Portal 层：菜单与弹窗挂到 body 之后，需要一层「仍然是 .app」的容器来继承
   主题变量与 .app 后代选择器（见 ModelArea 的 portalLayer）。它本身不画东西、
   不吃点击 —— 真正可交互的是里面的菜单 / 弹窗。

  这一层是 fixed + inset:0 的全屏盒子，.app 上任何「画给自己看」的样式漏
  下来都会变成事故：background 必须 !important —— HOST_THEME_CSS 里的
  .app[data-theme="host"] 的 background:var(--bg) 与本规则权重相同（都是两个
  类/属性），却更晚注入；它一赢，右键菜单刚打开整页就被 --bg（亮色宿主里是
  纯白）盖住，只剩浮在上面的一小块菜单。格栅、100vh、裁切、窄屏 padding
  也一并复位：底色与投影只画在菜单 / 弹窗节点自己身上。
*/
.app.ic-portal{
  position:fixed;inset:0;display:block;
  grid-template-columns:none;
  width:auto;height:auto;min-width:0;min-height:0;max-width:none;max-height:none;
  padding:0;border:0;box-shadow:none;
  background:transparent !important;background-image:none !important;
  overflow:visible;
  pointer-events:none;z-index:9999;
}
.app.ic-portal > *{pointer-events:auto}

/* 收进分组卡展开区（APIXD）：外面已经有一层边框与内边距，这里只保留段内间距。 */
.app .ic-models-compact{gap:10px}
.app .ic-models-compact .sec-title{font-size:var(--fs-sm)}

/* 胶囊的 hover 反馈不依赖动效，减少动态偏好下也保留。 */
.app .ic-model-pill:hover:not(:disabled){border-color:var(--line-3)}

/*
   动效：只做「进来了」「开了/关了」两件事的过渡，不复用任何外部动画库。
   全部关在 prefers-reduced-motion: no-preference 之内 —— 用户要求减少动态时，
   下面那段 reduce 规则会把它们一并关掉，而不是靠每个选择器自己记得。
*/
@media (prefers-reduced-motion: no-preference){
  .app .ic-model-chips{animation:ic-model-fade 160ms ease both}
  .app .ic-model-pill{transition:border-color 140ms ease, color 140ms ease, opacity 140ms ease, background 140ms ease}
  .app .ic-model-pill[data-on="false"] .ic-model-chip-name{transition:opacity 140ms ease}
  .app .ic-model-pill-more{transition:color 140ms ease, background 140ms ease}
  .app .ic-model-menu{transform-origin:top left;animation:ic-model-pop 120ms cubic-bezier(.2,.7,.3,1) both}
  .app .ic-model-dialog-backdrop{animation:ic-model-fade 140ms ease both}
  .app .ic-model-dialog{animation:ic-model-pop 150ms cubic-bezier(.2,.7,.3,1) both}
}
@keyframes ic-model-fade{from{opacity:0}to{opacity:1}}
@keyframes ic-model-pop{from{opacity:0;transform:scale(.97) translateY(-2px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion: reduce){
  .app .ic-models,.app .ic-models *{animation:none !important;transition:none !important}
}

/* ============================================================
   7. 没有已登录渠道时的空态
   ============================================================ */
.app .ic-empty{
  display:flex;flex-direction:column;gap:var(--s3);
  padding:var(--s6) var(--s4);max-width:820px;margin:0 auto;
}
.app .ic-empty-title{margin:0;font-size:var(--fs-lg);font-weight:600;color:var(--text)}
.app .ic-empty-hint{margin:0;font-size:var(--fs-xs);line-height:1.65;color:var(--muted)}
.app .ic-empty-grid{
  display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));
  gap:var(--s2);margin-top:var(--s2);
}
.app .ic-empty-item{
  display:flex;align-items:center;gap:8px;min-width:0;
  padding:9px 10px;border:1px solid var(--line);border-radius:var(--r-md);
  background:var(--surface);color:var(--text);font-size:var(--fs-sm);text-align:left;
}
.app .ic-empty-item:hover{border-color:var(--line-3);background:var(--surface-2)}
.app .ic-empty-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.app .ic-empty-org{margin-left:auto;flex:0 0 auto;color:var(--faint);font-size:10px}

/* 容器类：只收敛间距，不另起一套排版 */
.app .ic-main{min-width:0}
.app .ic-body{gap:var(--s3)}
.app .ic-note{margin:0;font-size:var(--fs-xs);line-height:1.65;color:var(--muted)}
.app .ic-sec{gap:var(--s2)}

/* ============================================================
   8. 内容级排版：只认 .app[data-w]，不受浏览器视口 @media 影响
   ============================================================ */
/* 宽档锁定设计稿原始内边距，压掉 @media(max-width:1180px) 的 s4 */
.app[data-w="wide"] .mhead{padding:var(--s5) var(--s6) var(--s4)}
.app[data-w="wide"] .mbody{padding:0 var(--s6) var(--s7)}
.app[data-w="wide"] .ic-add-channel{position:sticky;bottom:0}
/* 中窄 / 手机：添加渠道变成横滑条末尾的胶囊 */
.app[data-w="mid"] .ic-add-channel,
.app[data-w="narrow"] .ic-add-channel,
.app[data-w="phone"] .ic-add-channel{
  margin:0;padding:5px 10px;min-height:30px;
  border:1px dashed var(--line-2);border-radius:var(--r-pill);
  position:static;color:var(--muted);background:var(--surface);
}
.app[data-w="phone"] .ic-metrics{gap:6px}
.app[data-w="phone"] .ic-metric{padding:8px 9px}
.app[data-w="phone"] .ic-metric[data-kind="credit"] .ic-metric-v{font-size:20px}
.app[data-w="phone"] .ic-metric-v{font-size:15px}
.app[data-w="phone"] .ic-metric-k{font-size:10px}
.app[data-w="phone"] .ic-metric-sub{font-size:9px}
.app[data-w="phone"] .ic-accts{grid-template-columns:minmax(0,1fr)}
.app[data-w="phone"] .ic-empty{padding:var(--s4) var(--s3)}
.app[data-w="mid"] .ic-manage,.app[data-w="narrow"] .ic-manage,.app[data-w="phone"] .ic-manage{padding:var(--s3)}

/* ============================================================
   9. 视觉收尾（Phase 2 验收）
   ============================================================ */
/* 中窄/手机选中胶囊：包括新增的余额数字、图标与状态点，全部用 accent-ink */
.app[data-w="mid"] .ch.ic-ch[aria-current="true"] > *,
.app[data-w="narrow"] .ch.ic-ch[aria-current="true"] > *,
.app[data-w="phone"] .ch.ic-ch[aria-current="true"] > *{
  color:var(--accent-ink);opacity:1;
}
.app[data-w="mid"] .ch[aria-current="true"] .ch-mark,
.app[data-w="narrow"] .ch[aria-current="true"] .ch-mark,
.app[data-w="phone"] .ch[aria-current="true"] .ch-mark{filter:none;opacity:1}
/* 红/绿点在暖橙底上会糊：加一圈微弱亮边把它托出来 */
.app[data-w="mid"] .ch[aria-current="true"] .ic-ch-dot,
.app[data-w="narrow"] .ch[aria-current="true"] .ic-ch-dot,
.app[data-w="phone"] .ch[aria-current="true"] .ic-ch-dot{
  box-shadow:0 0 0 1.5px rgba(255,255,255,.45);opacity:1;
}
/* 头部健康胶囊的「正常」必须说语义绿，不能沿用 .pill[data-tone=ok] 的品牌橙 */
.app .mhead .pill[data-tone="ok"]{
  color:var(--ok);
  border-color:color-mix(in oklab, var(--ok) 45%, transparent);
  background:color-mix(in oklab, var(--ok) 12%, transparent);
}
/* 中窄/手机：单账号也铺满（压掉旧 .accts auto-fill 的列宽） */
.app[data-w="mid"] .ic-accts,
.app[data-w="narrow"] .ic-accts,
.app[data-w="phone"] .ic-accts{
  grid-template-columns:repeat(auto-fit,minmax(240px,1fr));
}
/* 段落头保持一行：模型 x/y 在左，编辑按钮同行右对齐 */
.app[data-w="mid"] .ic-sec .sec-head,
.app[data-w="narrow"] .ic-sec .sec-head,
.app[data-w="phone"] .ic-sec .sec-head{
  flex-wrap:nowrap;align-items:center;
}
.app[data-w="mid"] .ic-sec .sec-title,
.app[data-w="narrow"] .ic-sec .sec-title,
.app[data-w="phone"] .ic-sec .sec-title{
  min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
}
.app[data-w="mid"] .ic-sec .sec-n,
.app[data-w="narrow"] .ic-sec .sec-n,
.app[data-w="phone"] .ic-sec .sec-n{flex:0 0 auto}
.app[data-w="mid"] .ic-sec .sec-actions,
.app[data-w="narrow"] .ic-sec .sec-actions,
.app[data-w="phone"] .ic-sec .sec-actions{
  width:auto;margin-left:auto;flex:0 0 auto;
}

/* ============================================================
   10. 两段式删除确认
   ------------------------------------------------------------
   普通态：轻描边红字；上膛态：实心危险红 + 纯白字，一眼能看出已经上膛。
   按钮自身不换行，文案变长时不挤乱同一排。
   ============================================================ */
.app .ic-delete-btn{
  flex:0 0 auto;white-space:nowrap;
  color:var(--danger);
  border-color:color-mix(in oklab, var(--danger) 32%, transparent);
}
.app .ic-delete-btn[data-armed="true"]{
  background:var(--danger-fill);
  color:var(--danger-ink);
  border-color:var(--danger-fill);
  font-weight:600;
}
.app .ic-delete-btn[data-armed="true"]:hover{
  background:var(--danger-fill);
  border-color:var(--danger);
}
.app .ic-delete-btn:disabled{opacity:.5}

/* ============================================================
   11. HTTP 404「路由未挂载」提示
   ------------------------------------------------------------
   只对 404 用危险色；其他状态仍走 warn 调。文字可换行，按钮不换行；
   宽屏 / 中窄 / 手机与 host / dark / light 都只读变量。
   ============================================================ */
.app .ic-http-alert{
  display:flex;align-items:flex-start;gap:var(--s3);flex-wrap:wrap;
  padding:10px 12px;border-radius:var(--r-md);
  border:1px solid color-mix(in oklab, var(--warn) 42%, transparent);
  background:color-mix(in oklab, var(--warn) 10%, var(--surface));
  color:var(--text);font-size:var(--fs-xs);line-height:1.6;
}
.app .ic-http-alert[data-tone="danger"]{
  border-color:color-mix(in oklab, var(--danger) 44%, transparent);
  background:color-mix(in oklab, var(--danger) 10%, var(--surface));
}
.app .ic-http-alert-text{flex:1 1 240px;min-width:0;overflow-wrap:anywhere}
.app .ic-http-alert .ic-btn{flex:0 0 auto;margin-left:auto;white-space:nowrap}
.app[data-w="phone"] .ic-http-alert{padding:8px 10px}

/* ============================================================
   12. 渠道积分资产卡
   ------------------------------------------------------------
   一张通栏卡：总积分主数字 + 永久/临期/最近过期三个纯数字指标。
   收起时单行；手机档拆成「总积分 + 箭头」与「三指标等宽」两行。
   展开是逐账号对账表，手机档只排两行。
   ============================================================ */
.app .ic-asset{
  display:flex;flex-direction:column;
  border:1px solid var(--line);border-radius:var(--r-lg);
  background:var(--surface);overflow:hidden;
}
.app .ic-asset-head{
  display:flex;align-items:center;gap:var(--s4);
  width:100%;padding:10px 12px;
  border:0;background:transparent;color:var(--text);text-align:left;
}
.app .ic-asset-head:hover{background:var(--surface-2)}
.app .ic-asset-head:disabled{cursor:default;opacity:1}
/* 静态横幅（Marvis 的 token 资产）：没有展开表，就别给 hover 高亮假装能点。 */
.app .ic-asset[data-static="true"] .ic-asset-head,
.app .ic-asset[data-static="true"] .ic-asset-head:hover{background:transparent;cursor:default}
.app .ic-asset-main{display:flex;align-items:baseline;gap:6px;flex:0 0 auto;min-width:0}
.app .ic-asset-k{font-size:var(--fs-xs);color:var(--muted);white-space:nowrap}
.app .ic-asset-total{font-size:26px;line-height:1.1;font-weight:700;letter-spacing:-.02em}
.app .ic-asset-unit{font-size:var(--fs-xs);color:var(--faint)}
.app .ic-asset-metrics{
  display:flex;align-items:center;gap:calc(var(--s3) + 4px);
  margin-left:auto;min-width:0;flex-wrap:nowrap;
}
.app .ic-asset-metric{display:flex;align-items:baseline;gap:5px;min-width:0;white-space:nowrap}
.app .ic-asset-mk{font-size:10px;color:var(--faint)}
.app .ic-asset-mv{font-size:var(--fs-sm);font-weight:600;color:var(--text);font-variant-numeric:tabular-nums}
.app .ic-asset-metric[data-tone="warn"] .ic-asset-mv{color:var(--warn)}
.app .ic-asset-metric[data-tone="err"] .ic-asset-mv{color:var(--danger)}
.app .ic-asset-caret{flex:0 0 auto;color:var(--faint);font-size:12px;line-height:1}
.app .ic-asset-table{border-top:1px solid var(--line);padding:6px 12px 8px}
.app .ic-asset-row{
  display:grid;grid-template-columns:minmax(0,1.35fr) repeat(4,minmax(0,.65fr));
  gap:8px;align-items:center;padding:5px 0;
  border-bottom:1px solid color-mix(in oklab, var(--line) 62%, transparent);
  font-size:var(--fs-xs);
}
.app .ic-asset-row:last-child{border-bottom:0}
.app .ic-asset-th{color:var(--faint);font-size:10px;padding-top:2px}
.app .ic-asset-row .num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.app .ic-asset-th span:not(:first-child){text-align:right}
.app .ic-asset-acct{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text)}
.app .ic-asset-near[data-tone="warn"]{color:var(--warn);font-weight:600}
.app .ic-asset-near[data-tone="err"]{color:var(--danger);font-weight:600}

/* 标签行的签到小标签：只有真有事/真完成才出现 */
.app .ic-chip[data-tone="warn"]{
  border-color:color-mix(in oklab, var(--warn) 42%, transparent);
  background:color-mix(in oklab, var(--warn) 10%, transparent);
  color:var(--warn);
}
.app .ic-chip[data-tone="ok"]{
  border-color:color-mix(in oklab, var(--ok) 38%, transparent);
  background:color-mix(in oklab, var(--ok) 9%, transparent);
  color:var(--ok);
}
/*
  策略 / 自动签 / 今日已签是只读状态条：没有按钮边框、没有点击手型，
  也不吃 hover 的 accent；改配置只走右上角「⚙ 管理」。
*/
.app .ic-chips .ic-chip{
  cursor:default;
  border-color:transparent;
  background:var(--surface-2);
  color:var(--muted);
}
.app .ic-chips .ic-chip:hover{
  border-color:transparent;
  background:var(--surface-2);
  color:var(--muted);
}
.app .ic-chips .ic-chip[data-tone="warn"],
.app .ic-chips .ic-chip[data-tone="warn"]:hover{
  border-color:transparent;
  background:color-mix(in oklab, var(--warn) 10%, transparent);
  color:var(--warn);
}
.app .ic-chips .ic-chip[data-tone="ok"],
.app .ic-chips .ic-chip[data-tone="ok"]:hover{
  border-color:transparent;
  background:color-mix(in oklab, var(--ok) 9%, transparent);
  color:var(--ok);
}

.app[data-w="phone"] .ic-asset-head{
  display:grid;grid-template-columns:minmax(0,1fr) auto;
  grid-template-areas:"main caret" "metrics metrics";
  gap:6px 8px;padding:10px;
}
.app[data-w="phone"] .ic-asset-main{grid-area:main}
.app[data-w="phone"] .ic-asset-caret{grid-area:caret;align-self:center}
.app[data-w="phone"] .ic-asset-metrics{
  grid-area:metrics;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));
  width:100%;margin:0;gap:6px;
}
.app[data-w="phone"] .ic-asset-metric{
  display:flex;flex-direction:column;align-items:flex-start;gap:1px;min-width:0;
}
.app[data-w="phone"] .ic-asset-mv{
  max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  font-size:11px;
}
.app[data-w="phone"] .ic-asset-table{padding:4px 10px 8px}
.app[data-w="phone"] .ic-asset-th{display:none}
.app[data-w="phone"] .ic-asset-row{
  grid-template-columns:repeat(3,minmax(0,1fr));
  grid-template-areas:"acct total total" "perm exp near";
  gap:2px 8px;padding:6px 0;
}
.app[data-w="phone"] .ic-asset-acct{grid-area:acct}
.app[data-w="phone"] .ic-asset-total-cell{grid-area:total;text-align:right}
.app[data-w="phone"] .ic-asset-perm{grid-area:perm}
.app[data-w="phone"] .ic-asset-exp{grid-area:exp}
.app[data-w="phone"] .ic-asset-near{grid-area:near;text-align:right}
.app[data-w="phone"] .ic-asset-row .num{text-align:left;min-width:0;overflow:hidden;text-overflow:ellipsis}
.app[data-w="phone"] .ic-asset-total-cell{text-align:right}
.app[data-w="phone"] .ic-asset-near{text-align:right}
.app[data-w="phone"] .ic-asset-row [data-label]::before{
  content:attr(data-label);margin-right:4px;
  color:var(--faint);font-size:9px;
}
.app[data-w="phone"] .ic-asset-total-cell::before{content:"";margin:0}

/* ============================================================
   13. 设置页（外观 / 备份 / 关于）
   ------------------------------------------------------------
   外壳不再有主题、Star、交流群和两个开关；这些全部收进这一页。
   主题选中态用中性 surface，不抢 --accent（品牌色只留给导航、
   开启态开关与主 CTA）。
   ============================================================ */
.app .ic-settings-sec{gap:var(--s3)}
.app .ic-settings-card{padding:var(--s3);gap:0}
.app .ic-settings-row{
  display:flex;align-items:center;justify-content:space-between;gap:var(--s4);
  padding:10px 0;border-bottom:1px solid var(--line);
}
.app .ic-settings-row:first-child{padding-top:2px}
.app .ic-settings-row:last-child{border-bottom:0;padding-bottom:2px}
.app .ic-settings-copy{display:flex;flex-direction:column;gap:3px;min-width:0}
.app .ic-settings-k{font-size:var(--fs-sm);font-weight:600;color:var(--text)}
.app .ic-settings-d{font-size:var(--fs-xs);color:var(--faint);line-height:1.55;overflow-wrap:anywhere}
.app .ic-theme-pick{display:flex;align-items:center;gap:4px;flex:0 0 auto}
.app .ic-theme-opt{
  min-width:64px;padding:5px 9px;border-radius:8px;
  border:1px solid var(--line-2);background:transparent;color:var(--muted);
  font-size:var(--fs-xs);white-space:nowrap;
}
.app .ic-theme-opt:hover{background:var(--surface-2);color:var(--text)}
.app .ic-theme-opt[data-active="true"]{
  background:var(--surface-2);border-color:var(--line-3);color:var(--text);font-weight:600;
}
.app .ic-settings-block-title{
  display:flex;align-items:center;gap:8px;
  padding:2px 0;color:var(--muted);font-size:var(--fs-xs);font-weight:600;
  letter-spacing:.02em;
}
.app .ic-settings-block-title .sec-n{margin-left:auto;color:var(--faint)}
.app .ic-settings-about{gap:var(--s3)}
.app .ic-settings-details{border-top:1px solid var(--line);padding-top:var(--s3)}
.app .ic-settings-details summary{
  cursor:pointer;color:var(--text);font-size:var(--fs-sm);font-weight:600;
}
.app .ic-settings-details .qr-grid{margin-top:var(--s3)}
.app[data-w="phone"] .ic-settings-row{flex-wrap:wrap}
.app[data-w="phone"] .ic-theme-pick{width:100%;display:grid;grid-template-columns:repeat(3,minmax(0,1fr))}
.app[data-w="phone"] .ic-theme-opt{min-width:0;width:100%;padding:6px 2px;text-align:center}
.app[data-w="phone"] .ic-settings-details .qr-grid{grid-template-columns:minmax(0,1fr)}

/* ============================================================
   14. 品牌色收敛
   ------------------------------------------------------------
   --accent 只留：当前导航、开启态开关、主 CTA。版本号、模型能力
   标签、当前使用、次级图标/外链与中窄选中渠道全部回中性色。
   ============================================================ */
.app .rail-ver:hover,
.app .dsm-xdpool-topver:hover{color:var(--faint)}
.app .dsm-xdpool-toplogo{background-color:var(--muted)}

.app[data-w="mid"] .ch.ic-ch[aria-current="true"],
.app[data-w="narrow"] .ch.ic-ch[aria-current="true"],
.app[data-w="phone"] .ch.ic-ch[aria-current="true"]{
  background:var(--accent-soft);
  border-color:var(--accent-line);
  color:var(--text);
}
.app[data-w="mid"] .ch.ic-ch[aria-current="true"] > *,
.app[data-w="narrow"] .ch.ic-ch[aria-current="true"] > *,
.app[data-w="phone"] .ch.ic-ch[aria-current="true"] > *{
  color:var(--text);opacity:1;
}
.app[data-w="mid"] .ch.ic-ch[aria-current="true"] .ch-mark,
.app[data-w="narrow"] .ch.ic-ch[aria-current="true"] .ch-mark,
.app[data-w="phone"] .ch.ic-ch[aria-current="true"] .ch-mark{
  filter:none;opacity:1;
}
.app[data-w="mid"] .ch.ic-ch[aria-current="true"] .ic-ch-dot,
.app[data-w="narrow"] .ch.ic-ch[aria-current="true"] .ic-ch-dot,
.app[data-w="phone"] .ch.ic-ch[aria-current="true"] .ic-ch-dot{
  box-shadow:none;
}

/* ============================================================
   15. 通用账号卡：整卡液位 + 卡片 ⋯ 菜单
   ------------------------------------------------------------
   液位层在卡片最底层，绿色永久段 + 琥珀临期段；已用部分不画，
   自然留出卡片底色。前景 z-index:1，文字不被淡色底吃掉。
   ============================================================ */
.app .acct.ic-acct{
  position:relative;overflow:visible;
}
.app .acct.ic-acct[data-menu="true"]{z-index:2}
.app .ic-acct-gauge{
  position:absolute;inset:0;z-index:0;display:flex;
  border-radius:inherit;overflow:hidden;pointer-events:none;
}
.app .ic-acct-gauge-perm{
  height:100%;
  background:color-mix(in srgb, var(--ok) 11%, transparent);
  box-shadow:inset 0 -2.5px 0 var(--ok);
}
.app .ic-acct-gauge-exp{
  height:100%;
  background:color-mix(in srgb, var(--warn) 14%, transparent);
  box-shadow:inset 0 -2.5px 0 var(--warn);
}
.app .ic-acct-body{
  position:relative;z-index:1;
  display:flex;flex-direction:column;gap:var(--s3);min-width:0;
}
.app .ic-acct-body .acct-dot{background:var(--ok)}
.app .ic-acct-head{gap:6px}
.app .ic-acct-head .sw{margin-left:auto;flex:0 0 auto}
.app .ic-acct-head .ic-acct-serving,
.app .ic-acct-head .ic-acct-state{flex:0 0 auto}
.app .ic-acct-line2{
  display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 6px;min-width:0;
}
.app .ic-acct-balance{
  font-size:22px;font-weight:700;letter-spacing:-.03em;line-height:1.15;
  font-variant-numeric:tabular-nums;
}
.app .ic-acct-unit{font-size:var(--fs-xs);color:var(--faint)}
.app .ic-acct-sep{color:var(--line-3);font-size:var(--fs-xs)}
.app .ic-acct-expiry{font-size:var(--fs-xs);color:var(--muted)}
.app .ic-acct-checkin{
  padding:0 6px;border-radius:999px;font-size:10px;line-height:16px;
  white-space:nowrap;
}
.app .ic-acct-checkin[data-tone="ok"]{
  color:var(--ok);
  background:color-mix(in srgb, var(--ok) 11%, transparent);
}
.app .ic-acct-checkin[data-tone="warn"]{
  color:var(--warn);
  background:color-mix(in srgb, var(--warn) 14%, transparent);
}
/* 状态未知（上游没有返回签到状态）：既不是已签，也不是确定未签 */
.app .ic-acct-checkin[data-tone="unknown"]{
  color:var(--muted);
  background:color-mix(in srgb, var(--muted) 14%, transparent);
}
/* 逐账号签到按钮与失败行：签到失败要留在这一行，而不是只闪一下页面提示 */
.app .ic-acct-checkin[data-tone="err"]{
  color:var(--danger);
  background:color-mix(in srgb, var(--danger) 14%, transparent);
}
.app button.ic-acct-checkin{
  border:1px solid color-mix(in srgb, var(--warn) 38%, transparent);
  background:transparent;color:var(--warn);
  font:inherit;cursor:pointer;
}
.app button.ic-acct-checkin:disabled{opacity:.5;cursor:default}
.app .ic-acct-checkin-fail{
  flex:1 1 100%;font-size:10px;line-height:1.4;color:var(--danger);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
}
.app .ic-acct-split{
  flex:1 1 100%;font-size:10px;color:var(--faint);line-height:1.4;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
}
.app .ic-acct-warn{
  font-size:var(--fs-xs);color:var(--warn);line-height:1.55;
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;
  overflow:hidden;
}
.app .ic-acct-alert{
  display:flex;align-items:center;flex-wrap:wrap;gap:6px;
  font-size:var(--fs-xs);color:var(--danger);line-height:1.5;
}

/* 卡片右上角的 ⋯：与操作菜单同一套“贴边翻转” */
.app .ic-acct-menu-wrap{position:relative;display:inline-flex;flex:0 0 auto}
.app .ic-acct-menu-btn{
  display:inline-grid;place-items:center;
  width:24px;height:24px;padding:0;border-radius:6px;
  border:1px solid var(--line-2);background:transparent;color:var(--muted);
  font-size:14px;line-height:1;
}
.app .ic-acct-menu-btn:hover{background:var(--surface-2);color:var(--text)}
.app .ic-acct-menu-btn[aria-expanded="true"]{
  background:var(--surface-2);border-color:var(--line-3);color:var(--text);
}
.app .ic-acct-menu{
  position:absolute;top:calc(100% + 4px);right:0;z-index:80;
  min-width:150px;padding:4px;
  display:flex;flex-direction:column;gap:1px;
  border:1px solid var(--line-2);border-radius:10px;
  background:var(--surface-2);box-shadow:var(--sh-lg);
}
.app .ic-acct-menu[data-align="left"]{left:0;right:auto}
.app .ic-acct-menu-item{
  display:flex;align-items:center;gap:8px;width:100%;min-height:30px;
  padding:0 9px;border:0;border-radius:6px;background:transparent;
  color:var(--text);font-size:var(--fs-xs);text-align:left;white-space:nowrap;
}
.app .ic-acct-menu-item:hover{background:var(--surface-3)}
.app .ic-acct-menu-item:disabled{opacity:.45;cursor:not-allowed}
.app .ic-acct-menu-danger{color:var(--danger)}
.app .ic-acct-menu-danger[data-armed="true"]{
  background:var(--danger-fill);color:var(--danger-ink);border-radius:6px;font-weight:600;
}
.app .ic-acct-menu-danger[data-armed="true"]:hover{
  background:var(--danger-fill);
}

/* ============================================================
   16. 管理子视图 / WorkBuddy 轻量令牌条
   ============================================================ */
.app .ic-manage-page{
  padding:0;border:0;border-radius:0;background:transparent;
}
.app .ic-region-tokens{
  display:flex;flex-direction:column;gap:4px;margin-top:2px;
}
.app .ic-region-token{
  display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 8px;
  font-size:var(--fs-xs);line-height:1.55;color:var(--faint);
}
.app .ic-region-token b{font-weight:500;color:var(--text);min-width:0;overflow-wrap:anywhere}
.app .ic-region-token [data-tone="warn"]{color:var(--warn)}

/* 宽屏左栏 210px 内的模式胶囊：收紧左右留白，保证「Magpie 模式」不贴边。 */
.app[data-w="wide"] .mp-rail-mode{
  margin:0 6px 10px;padding:8px 6px;min-width:0;box-sizing:border-box;
}
.app[data-w="wide"] .mp-rail-mode .mp-mode-seg{
  width:100%;min-width:0;box-sizing:border-box;
}
.app[data-w="wide"] .mp-rail-mode .mp-mode-btn{
  min-width:0;padding:4px 3px;font-size:10.5px;gap:3px;
  justify-content:center;box-sizing:border-box;
}
.app[data-w="wide"] .mp-rail-mode .mp-mode-name{
  min-width:0;overflow:hidden;text-overflow:ellipsis;
}
` 
