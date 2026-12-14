/**
 * Unified visual design system for Magpie-mode console (`MagpieAwareCard.tsx`).
 *
 * Scoped under `.app` with `.mp-*` classes so it never collides with Local-mode
 * `PoolCard.tsx` rules or `POOL_SHELL_CSS` / `DETAIL_PAGE_CSS`.
 * Dark-theme-first with full `.app[data-theme="light"]` overrides.
 */
export const MAGPIE_CONSOLE_CSS = `
.app {
  --mp-surface-1: rgba(255, 255, 255, 0.028);
  --mp-surface-2: rgba(255, 255, 255, 0.048);
  --mp-surface-3: rgba(0, 0, 0, 0.22);
  --mp-border: rgba(255, 255, 255, 0.085);
  --mp-border-subtle: rgba(255, 255, 255, 0.055);
  --mp-border-hover: rgba(255, 255, 255, 0.16);
  --mp-ok: #34d399;
  --mp-ok-bg: rgba(52, 211, 153, 0.12);
  --mp-ok-bd: rgba(52, 211, 153, 0.28);
  --mp-warn: #f59e0b;
  --mp-warn-bg: rgba(245, 158, 11, 0.12);
  --mp-warn-bd: rgba(245, 158, 11, 0.30);
  --mp-bad: #f87171;
  --mp-bad-bg: rgba(248, 113, 113, 0.12);
  --mp-bad-bd: rgba(248, 113, 113, 0.28);
  --mp-accent: #818cf8;
  --mp-accent-bg: rgba(129, 140, 248, 0.14);
  --mp-accent-bd: rgba(129, 140, 248, 0.32);
  --mp-sky: #38bdf8;
  --mp-track: rgba(255, 255, 255, 0.08);
  --mp-shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.18);
  --mp-radius-lg: 12px;
  --mp-radius-md: 9px;
  --mp-radius-sm: 6px;
  /*
    语义化次级表面：优先跟当前主题的 --surface-2，宿主没给就退到中性灰。
    模式切换的轨道用它，四套主题（跟随宿主亮/暗、插件暗色、护眼绿）自动一致。
  */
  --card-2: var(--surface-2, rgba(127, 127, 127, 0.14));
}

.app[data-theme="light"] {
  --mp-surface-1: rgba(15, 23, 42, 0.028);
  --mp-surface-2: rgba(15, 23, 42, 0.052);
  --mp-surface-3: rgba(15, 23, 42, 0.042);
  --mp-border: rgba(15, 23, 42, 0.10);
  --mp-border-subtle: rgba(15, 23, 42, 0.065);
  --mp-border-hover: rgba(15, 23, 42, 0.20);
  --mp-ok: #059669;
  --mp-ok-bg: rgba(5, 150, 105, 0.10);
  --mp-ok-bd: rgba(5, 150, 105, 0.28);
  --mp-warn: #d97706;
  --mp-warn-bg: rgba(217, 119, 6, 0.10);
  --mp-warn-bd: rgba(217, 119, 6, 0.28);
  --mp-bad: #dc2626;
  --mp-bad-bg: rgba(220, 38, 38, 0.09);
  --mp-bad-bd: rgba(220, 38, 38, 0.26);
  --mp-accent: #4f46e5;
  --mp-accent-bg: rgba(79, 70, 229, 0.10);
  --mp-accent-bd: rgba(79, 70, 229, 0.26);
  --mp-sky: #0284c7;
  --mp-track: rgba(15, 23, 42, 0.09);
  --mp-shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.06);
}

/* Header & top controls */
.app .mp-head-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.01em;
  border: 1px solid var(--mp-border);
  background: var(--mp-surface-2);
}
.app .mp-head-status[data-tone="ok"] {
  color: var(--mp-ok);
  background: var(--mp-ok-bg);
  border-color: var(--mp-ok-bd);
}
.app .mp-head-status[data-tone="danger"] {
  color: var(--mp-bad);
  background: var(--mp-bad-bg);
  border-color: var(--mp-bad-bd);
}
.app .mp-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  flex: none;
}

.app .mp-privacy-btn[data-revealed="true"] {
  border-color: var(--mp-warn-bd);
  background: var(--mp-warn-bg);
  color: var(--mp-warn);
}

/*
  Run Mode Selector (Magpie <-> Local)，语义化分段控件

  只用主题语义 token：
    轨道   = 次级表面 --card-2 + 细描边 --line
    未选中 = 透明底 + --muted
    选中   = 主按钮体系 --accent / --accent-fg（白色或浅色强调色下自动反色）

  不再画状态小绿点（.mp-mode-dot）：护眼绿主题里它对比度极低、几乎看不见，
  窄屏还白占宽度；选中态本身的实心高亮已经足够说明当前模式。
*/
.app .mp-mode-seg {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: 8px;
  background: var(--card-2, rgba(127, 127, 127, 0.14));
  border: 1px solid var(--line, rgba(127, 127, 127, 0.22));
  gap: 2px;
}
.app .mp-mode-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--muted, #9aa3b5);
  font-size: 11.5px;
  font-weight: 500;
  padding: 3px 9px;
  border-radius: 6px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
  transition: background-color 0.14s ease, color 0.14s ease;
}
/* hover 只作用于未选中项，避免把选中态的高亮字色盖掉 */
.app .mp-mode-btn:not([data-active="true"]):hover:not(:disabled) {
  color: var(--text);
  background: color-mix(in srgb, currentColor 8%, transparent);
}
.app .mp-mode-btn[data-active="true"] {
  background: var(--accent);
  color: var(--accent-fg, #ffffff);
  font-weight: 600;
  box-shadow: none;
}
.app .mp-mode-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

/* Compact mode control slot in Local mode rail */
.app .mp-rail-mode {
  margin: 0 8px 10px;
  padding: 8px 9px;
  border-radius: 9px;
  background: var(--surface, rgba(127, 127, 127, 0.08));
  border: 1px solid var(--line, rgba(127, 127, 127, 0.22));
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.app .mp-rail-mode-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 10.5px;
  color: var(--muted, #9aa3b5);
}
.app .mp-rail-mode .mp-mode-seg {
  width: 100%;
  display: grid;
  grid-template-columns: 1fr 1fr;
}
.app .mp-rail-mode .mp-mode-btn {
  justify-content: center;
  padding: 4px 6px;
  font-size: 11px;
}
.app .mp-rail-mode-err {
  font-size: 11px;
  line-height: 1.45;
  color: var(--mp-bad);
  background: var(--mp-bad-bg);
  border: 1px solid var(--mp-bad-bd);
  border-radius: 6px;
  padding: 5px 7px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

/* Restrained callout / banner (replaces dashed boxes) */
.app .mp-callout {
  position: relative;
  padding: 10px 13px 10px 15px;
  border-radius: var(--mp-radius-md);
  background: var(--mp-surface-1);
  border: 1px solid var(--mp-border-subtle);
  font-size: 12px;
  line-height: 1.55;
  color: var(--muted, #9aa3b5);
  margin: 8px 0 12px;
}
.app .mp-callout::before {
  content: '';
  position: absolute;
  left: 0;
  top: 8px;
  bottom: 8px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--mp-border-hover);
}
.app .mp-callout[data-tone="warn"] {
  background: var(--mp-warn-bg);
  border-color: var(--mp-warn-bd);
  color: inherit;
}
.app .mp-callout[data-tone="warn"]::before {
  background: var(--mp-warn);
}
.app .mp-callout[data-tone="danger"] {
  background: var(--mp-bad-bg);
  border-color: var(--mp-bad-bd);
  color: inherit;
}
.app .mp-callout[data-tone="danger"]::before {
  background: var(--mp-bad);
}
.app .mp-callout[data-tone="accent"] {
  background: var(--mp-accent-bg);
  border-color: var(--mp-accent-bd);
  color: inherit;
}
.app .mp-callout[data-tone="accent"]::before {
  background: var(--mp-accent);
}
.app .mp-callout[data-tone="ok"] {
  background: var(--mp-ok-bg);
  border-color: var(--mp-ok-bd);
  color: inherit;
}
.app .mp-callout[data-tone="ok"]::before {
  background: var(--mp-ok);
}

.app .mp-toast {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
  white-space: pre-wrap;
}

/* KPI grid & elevated metric cards */
.app .mp-kpi-grid {
  display: grid;
  gap: 10px;
  margin-bottom: 14px;
}
.app .mp-kpi-card {
  background: var(--mp-surface-1);
  border: 1px solid var(--mp-border);
  border-radius: var(--mp-radius-lg);
  padding: 13px 15px;
  box-shadow: var(--mp-shadow-sm);
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  transition: border-color 0.16s ease, background-color 0.16s ease;
}
.app .mp-kpi-card:hover {
  border-color: var(--mp-border-hover);
  background: var(--mp-surface-2);
}
.app .mp-kpi-label {
  font-size: 11.5px;
  color: var(--muted, #9aa3b5);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.app .mp-kpi-val {
  font-size: 19px;
  font-weight: 600;
  line-height: 1.2;
  letter-spacing: -0.015em;
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.app .mp-kpi-val[data-tone="ok"] { color: var(--mp-ok); }
.app .mp-kpi-val[data-tone="danger"] { color: var(--mp-bad); }
.app .mp-kpi-sub {
  font-size: 11px;
  color: var(--muted, #9aa3b5);
  font-variant-numeric: tabular-nums;
}

/* Layered surface card & KV grid */
.app .mp-card {
  background: var(--mp-surface-1);
  border: 1px solid var(--mp-border);
  border-radius: var(--mp-radius-lg);
  padding: 14px 16px;
  box-shadow: var(--mp-shadow-sm);
}
.app .mp-card + .mp-card {
  margin-top: 10px;
}
.app .mp-grid-2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
  gap: 10px;
}
.app .mp-subcard {
  background: var(--mp-surface-1);
  border: 1px solid var(--mp-border-subtle);
  border-radius: var(--mp-radius-md);
  padding: 12px 14px;
}
.app .mp-subcard-title {
  font-size: 12.5px;
  font-weight: 600;
  margin-bottom: 4px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

/* Unified toolbar & form controls */
.app .mp-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin: 10px 0 12px;
}
.app .mp-input,
.app .mp-select {
  background: var(--mp-surface-3);
  color: inherit;
  border: 1px solid var(--mp-border);
  border-radius: var(--mp-radius-sm);
  padding: 6px 10px;
  font-size: 12px;
  line-height: 1.4;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}
.app .mp-input {
  flex: 1 1 200px;
  min-width: 160px;
}
.app .mp-select {
  min-width: 110px;
  cursor: pointer;
}
.app .mp-input:focus,
.app .mp-select:focus {
  outline: none;
  border-color: var(--mp-accent);
  box-shadow: 0 0 0 2px var(--mp-accent-bg);
}

/* Segmented control (Usage period switcher) */
.app .mp-seg {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: 8px;
  background: var(--mp-surface-3);
  border: 1px solid var(--mp-border);
  gap: 2px;
}
.app .mp-seg-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--muted, #9aa3b5);
  font-size: 12px;
  font-weight: 500;
  padding: 4px 11px;
  border-radius: 6px;
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease;
}
.app .mp-seg-btn:hover:not(:disabled) {
  color: inherit;
}
.app .mp-seg-btn[data-active="true"] {
  background: var(--mp-surface-2);
  color: inherit;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
}

/* Restrained semantic badges */
.app .mp-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 1.35;
  font-weight: 500;
  border: 1px solid var(--mp-border-subtle);
  background: var(--mp-surface-2);
  color: var(--muted, #9aa3b5);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.app .mp-badge[data-tone="ok"] {
  color: var(--mp-ok);
  background: var(--mp-ok-bg);
  border-color: var(--mp-ok-bd);
}
.app .mp-badge[data-tone="warn"] {
  color: var(--mp-warn);
  background: var(--mp-warn-bg);
  border-color: var(--mp-warn-bd);
}
.app .mp-badge[data-tone="danger"] {
  color: var(--mp-bad);
  background: var(--mp-bad-bg);
  border-color: var(--mp-bad-bd);
}
.app .mp-badge[data-tone="accent"] {
  color: var(--mp-accent);
  background: var(--mp-accent-bg);
  border-color: var(--mp-accent-bd);
}

/* Progress bars */
.app .mp-bar {
  width: 100%;
  height: 5px;
  border-radius: 999px;
  background: var(--mp-track);
  overflow: hidden;
}
.app .mp-bar-sm {
  width: 68px;
  height: 4px;
  flex: none;
}
.app .mp-bar-fill {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: var(--mp-ok);
  transition: width 0.25s ease;
}
.app .mp-bar-fill[data-tone="warn"] { background: var(--mp-warn); }
.app .mp-bar-fill[data-tone="danger"] { background: var(--mp-bad); }

/* 3-Level Quota Tree (Redesigned: calm master list, no nested boxes, hairline channel bar only) */
.app .mp-q-hint {
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--muted, #9aa3b5);
  margin: 4px 0 10px;
}
.app .mp-tree {
  display: grid;
  gap: 12px;
}
.app .mp-qch {
  background: var(--mp-surface-1);
  border: 1px solid var(--mp-border);
  border-radius: var(--mp-radius-lg);
  overflow: hidden;
  transition: border-color 0.15s ease;
}
.app .mp-qch:hover {
  border-color: var(--mp-border-hover);
}
.app .mp-qch-head {
  position: relative;
  padding: 15px 18px 14px;
  cursor: pointer;
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
  flex-wrap: wrap;
  user-select: none;
  transition: background-color 0.14s ease;
}
.app .mp-qch-head:hover {
  background: var(--mp-surface-2);
}
.app .mp-qch-left {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
  flex: 1 1 200px;
}
.app .mp-qch-info {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.app .mp-qch-name-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
}
.app .mp-qch-name {
  font-size: 14.5px;
  font-weight: 600;
  letter-spacing: -0.015em;
  line-height: 1.3;
}
.app .mp-qch-meta {
  font-size: 11.5px;
  color: var(--muted, #9aa3b5);
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.app .mp-qch-right {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 3px;
  flex: none;
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.app .mp-qch-figure {
  display: flex;
  align-items: baseline;
  gap: 5px;
  line-height: 1.25;
}
.app .mp-qch-rem {
  font-size: 16.5px;
  font-weight: 600;
  letter-spacing: -0.02em;
}
.app .mp-qch-tot {
  font-size: 12px;
  color: var(--muted, #9aa3b5);
}
.app .mp-qch-pct {
  font-size: 12px;
  font-weight: 600;
  margin-left: 4px;
  color: var(--muted, #9aa3b5);
}
.app .mp-qch-pct[data-tone="ok"] { color: var(--mp-ok); }
.app .mp-qch-pct[data-tone="warn"] { color: var(--mp-warn); }
.app .mp-qch-pct[data-tone="danger"] { color: var(--mp-bad); }
.app .mp-qch-sub {
  font-size: 11.5px;
  color: var(--muted, #9aa3b5);
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: flex-end;
}
.app .mp-qch-sub .is-warn { color: var(--mp-warn); font-weight: 500; }
.app .mp-qch-sub .is-ok { color: var(--mp-ok); }

/* Single whisper-thin 2px hairline indicator at channel bottom edge only */
.app .mp-qch-rail {
  height: 2px;
  width: 100%;
  background: var(--mp-border-subtle);
  overflow: hidden;
}
.app .mp-qch-rail-fill {
  display: block;
  height: 100%;
  background: var(--mp-ok);
  opacity: 0.72;
  transition: width 0.25s ease;
}
.app .mp-qch-rail-fill[data-tone="warn"] { background: var(--mp-warn); opacity: 0.9; }
.app .mp-qch-rail-fill[data-tone="danger"] { background: var(--mp-bad); opacity: 0.95; }

/* Level 2: Account Rows (borderless list inside channel, zero nested boxes) */
.app .mp-qch-body {
  border-top: 1px solid var(--mp-border-subtle);
  background: rgba(0, 0, 0, 0.14);
}
.app[data-theme="light"] .mp-qch-body {
  background: rgba(15, 23, 42, 0.024);
}
.app .mp-qacct {
  border-bottom: 1px solid var(--mp-border-subtle);
}
.app .mp-qacct:last-child {
  border-bottom: 0;
}
.app .mp-qacct-head {
  padding: 11px 18px 11px 22px;
  cursor: pointer;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  transition: background-color 0.12s ease;
}
.app .mp-qacct-head:hover {
  background: var(--mp-surface-1);
}
.app .mp-qacct-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
  font-size: 12.5px;
}
.app .mp-qacct-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--mp-ok);
  flex: none;
}
.app .mp-qacct-dot[data-enabled="false"] {
  background: var(--mp-bad);
}
.app .mp-qacct-name {
  font-weight: 500;
}
.app .mp-qacct-plan {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--mp-surface-2);
  color: var(--muted, #9aa3b5);
}
.app .mp-qacct-off {
  font-size: 11px;
  color: var(--mp-bad);
}
.app .mp-qacct-right {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.app .mp-qacct-nums strong {
  font-weight: 600;
}

/* Level 3: Compact Resource Package Rows (clean aligned grid, zero boxes/bars) */
.app .mp-qpkg-list {
  margin: 0 18px 10px 38px;
  padding-left: 14px;
  border-left: 1.5px solid var(--mp-border);
  display: grid;
}
.app .mp-qpkg-row {
  display: grid;
  grid-template-columns: minmax(140px, 1.3fr) minmax(150px, 1.1fr) auto;
  align-items: center;
  gap: 8px 14px;
  padding: 6px 0;
  font-size: 11.5px;
  border-bottom: 1px solid var(--mp-border-subtle);
  font-variant-numeric: tabular-nums;
}
.app .mp-qpkg-row:last-child {
  border-bottom: 0;
}
.app .mp-qpkg-name {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.app .mp-qpkg-name span:first-child {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.app .mp-qpkg-role {
  font-size: 10px;
  color: var(--muted, #9aa3b5);
  padding: 0 5px;
  border-radius: 4px;
  background: var(--mp-surface-2);
  flex: none;
}
.app .mp-qpkg-nums {
  color: var(--muted, #9aa3b5);
  white-space: nowrap;
}
.app .mp-qpkg-nums b {
  color: inherit;
  font-weight: 600;
  opacity: 1;
}
.app .mp-qpkg-exp {
  text-align: right;
  font-size: 11px;
  color: var(--muted, #9aa3b5);
  white-space: nowrap;
}
.app .mp-qpkg-exp[data-tone="warn"] { color: var(--mp-warn); font-weight: 500; }
.app .mp-qpkg-exp[data-tone="ok"] { color: var(--mp-ok); }
@media (max-width: 640px) {
  .app .mp-qpkg-row {
    grid-template-columns: 1fr;
    gap: 2px;
  }
  .app .mp-qpkg-exp {
    text-align: left;
  }
}

.app .mp-chev {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 5px;
  background: var(--mp-surface-2);
  font-size: 11px;
  opacity: 0.85;
  flex: none;
  margin-top: 1px;
}

/* Providers & Inset Model Drawer */
.app .mp-prov-list {
  display: grid;
  gap: 8px;
}
.app .mp-prov-card {
  background: var(--mp-surface-1);
  border: 1px solid var(--mp-border);
  border-radius: var(--mp-radius-lg);
  overflow: hidden;
  transition: border-color 0.15s ease;
}
.app .mp-prov-card:hover {
  border-color: var(--mp-border-hover);
}
.app .mp-prov-head {
  padding: 12px 14px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.app .mp-prov-meta {
  font-size: 12px;
  color: var(--muted, #9aa3b5);
  margin-top: 4px;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.app .mp-model-drawer {
  border-top: 1px solid var(--mp-border-subtle);
  background: var(--mp-surface-3);
  padding: 10px 14px 12px;
}
.app .mp-model-list {
  margin-top: 6px;
  display: grid;
}
.app .mp-model-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 7px 6px;
  border-bottom: 1px solid var(--mp-border-subtle);
  font-size: 12px;
  border-radius: 5px;
  transition: background-color 0.12s ease;
}
.app .mp-model-row:hover {
  background: var(--mp-surface-1);
}
.app .mp-model-row:last-child {
  border-bottom: 0;
}

/* Visual Routing Flow Timeline */
.app .mp-group-list {
  display: grid;
  gap: 10px;
}
.app .mp-group-card {
  background: var(--mp-surface-1);
  border: 1px solid var(--mp-border);
  border-radius: var(--mp-radius-lg);
  overflow: hidden;
  transition: border-color 0.15s ease;
}
.app .mp-group-card:hover {
  border-color: var(--mp-border-hover);
}
.app .mp-group-head {
  padding: 12px 15px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.app .mp-flow {
  border-top: 1px solid var(--mp-border-subtle);
  background: var(--mp-surface-3);
  padding: 14px 16px 14px 20px;
  display: grid;
  gap: 0;
}
.app .mp-flow-node {
  position: relative;
  padding: 0 0 14px 28px;
}
.app .mp-flow-node:last-child {
  padding-bottom: 0;
}
.app .mp-flow-node::before {
  content: '';
  position: absolute;
  left: 9px;
  top: 22px;
  bottom: 0;
  width: 1.5px;
  background: var(--mp-border);
}
.app .mp-flow-node:last-child::before {
  display: none;
}
.app .mp-flow-step {
  position: absolute;
  left: 0;
  top: 1px;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: var(--mp-surface-2);
  border: 1px solid var(--mp-border-hover);
  color: var(--muted, #9aa3b5);
  font-size: 10px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-variant-numeric: tabular-nums;
}
.app .mp-flow-node[data-accent="true"] .mp-flow-step {
  background: var(--mp-accent-bg);
  border-color: var(--mp-accent-bd);
  color: var(--mp-accent);
}
.app .mp-flow-title {
  font-size: 12.5px;
  font-weight: 600;
  line-height: 20px;
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}
.app .mp-flow-desc {
  font-size: 12px;
  color: var(--muted, #9aa3b5);
  margin-top: 3px;
  line-height: 1.5;
}
.app .mp-branch-list {
  margin-top: 6px;
  display: grid;
  gap: 4px;
}
.app .mp-branch-item {
  font-size: 11.5px;
  padding: 5px 9px;
  border-radius: var(--mp-radius-sm);
  background: var(--mp-surface-1);
  border-left: 2px solid var(--mp-accent);
}
.app .mp-cand-pool {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 7px;
}
.app .mp-cand {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: 6px;
  font-size: 11.5px;
  background: var(--mp-surface-2);
  border: 1px solid var(--mp-border);
  font-variant-numeric: tabular-nums;
}
.app .mp-cand[data-primary="true"] {
  background: var(--mp-ok-bg);
  border-color: var(--mp-ok-bd);
  color: var(--mp-ok);
}
.app .mp-cand[data-blocked="true"] {
  background: var(--mp-bad-bg);
  border-color: var(--mp-bad-bd);
  color: var(--mp-bad);
  opacity: 0.85;
}

/* Active Catalog compact rows */
.app .mp-cat-list {
  display: grid;
  border: 1px solid var(--mp-border);
  border-radius: var(--mp-radius-lg);
  background: var(--mp-surface-1);
  overflow: hidden;
}
.app .mp-cat-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 9px 14px;
  border-bottom: 1px solid var(--mp-border-subtle);
}
.app .mp-cat-row:last-child {
  border-bottom: 0;
}

/* Usage Token Composition Bar */
.app .mp-token-card {
  background: var(--mp-surface-1);
  border: 1px solid var(--mp-border);
  border-radius: var(--mp-radius-lg);
  padding: 14px 16px;
  margin-top: 10px;
}
.app .mp-token-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 10px;
  font-size: 12.5px;
}
.app .mp-token-bar {
  display: flex;
  height: 8px;
  border-radius: 999px;
  overflow: hidden;
  background: var(--mp-track);
  gap: 2px;
}
.app .mp-token-seg {
  height: 100%;
  min-width: 2px;
  transition: width 0.25s ease;
}
.app .mp-token-seg[data-k="in"] { background: var(--mp-accent); }
.app .mp-token-seg[data-k="out"] { background: var(--mp-ok); }
.app .mp-token-seg[data-k="cr"] { background: var(--mp-sky); }
.app .mp-token-seg[data-k="cw"] { background: var(--mp-warn); }
.app .mp-token-legend {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 8px 12px;
  margin-top: 12px;
}
.app .mp-legend-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 11.5px;
  padding: 6px 9px;
  border-radius: var(--mp-radius-sm);
  background: var(--mp-surface-3);
}
.app .mp-legend-k {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--muted, #9aa3b5);
}
.app .mp-legend-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
}

/* Data & Migration structured status list */
.app .mp-status-list {
  display: grid;
  border: 1px solid var(--mp-border);
  border-radius: var(--mp-radius-lg);
  background: var(--mp-surface-1);
  overflow: hidden;
  margin-top: 10px;
}
.app .mp-status-row {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
  padding: 11px 14px;
  border-bottom: 1px solid var(--mp-border-subtle);
}
.app .mp-status-row:last-child {
  border-bottom: 0;
}
.app .mp-status-k {
  font-size: 12px;
  color: var(--muted, #9aa3b5);
  min-width: 110px;
}
.app .mp-status-v {
  flex: 1 1 240px;
  font-size: 12.5px;
  text-align: right;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}
`
