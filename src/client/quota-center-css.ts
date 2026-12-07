/**
 * Unified Quota Center stylesheet (`.qc-*`).
 *
 * Works identically in BOTH the bottom-dock small window (portaled to
 * `document.body`) and the main-panel large screen (inside `.app`).
 * Dark-theme-first with full light-theme overrides.
 */
export const QUOTA_CENTER_CSS = `
.qc-root {
  --qc-bg: rgba(18, 21, 28, 0.98);
  --qc-s1: rgba(255, 255, 255, 0.03);
  --qc-s2: rgba(255, 255, 255, 0.055);
  --qc-s3: rgba(0, 0, 0, 0.22);
  --qc-bd: rgba(255, 255, 255, 0.09);
  --qc-bd-sub: rgba(255, 255, 255, 0.055);
  --qc-bd-hov: rgba(255, 255, 255, 0.17);
  --qc-ink: var(--dsw-alias-label-primary, #eceff5);
  --qc-muted: var(--dsw-alias-label-secondary, #95a0b4);
  --qc-dim: var(--dsw-alias-label-tertiary, #737e93);
  --qc-ok: #34d399;
  --qc-ok-bg: rgba(52, 211, 153, 0.12);
  --qc-warn: #f59e0b;
  --qc-warn-bg: rgba(245, 158, 11, 0.13);
  --qc-bad: #f87171;
  --qc-bad-bg: rgba(248, 113, 113, 0.13);
  --qc-accent: #818cf8;
  --qc-accent-bg: rgba(129, 140, 248, 0.14);
  --qc-sky: #38bdf8;
  color: var(--qc-ink);
  font-variant-numeric: tabular-nums;
}

.app[data-theme="light"] .qc-root,
:root[data-theme="light"] .qc-root,
body[data-theme="light"] .qc-root {
  --qc-bg: rgba(255, 255, 255, 0.98);
  --qc-s1: rgba(15, 23, 42, 0.03);
  --qc-s2: rgba(15, 23, 42, 0.055);
  --qc-s3: rgba(15, 23, 42, 0.04);
  --qc-bd: rgba(15, 23, 42, 0.11);
  --qc-bd-sub: rgba(15, 23, 42, 0.065);
  --qc-bd-hov: rgba(15, 23, 42, 0.20);
  --qc-ink: #111827;
  --qc-muted: #4b5563;
  --qc-dim: #6b7280;
  --qc-ok: #059669;
  --qc-ok-bg: rgba(5, 150, 105, 0.10);
  --qc-warn: #d97706;
  --qc-warn-bg: rgba(217, 119, 6, 0.10);
  --qc-bad: #dc2626;
  --qc-bad-bg: rgba(220, 38, 38, 0.10);
  --qc-accent: #4f46e5;
  --qc-accent-bg: rgba(79, 70, 229, 0.10);
  --qc-sky: #0284c7;
}

/* Popover shell */
.qc-popover {
  display: flex;
  flex-direction: column;
  width: 448px;
  max-width: calc(100vw - 16px);
  max-height: min(78vh, 640px);
  background: var(--qc-bg);
  border: 1px solid var(--qc-bd);
  border-radius: 14px;
  box-shadow: 0 22px 54px rgba(0, 0, 0, 0.48), 0 0 0 1px rgba(255, 255, 255, 0.04);
  backdrop-filter: blur(18px);
  overflow: hidden;
  font-size: 12.5px;
  line-height: 1.45;
}

.qc-pop-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 11px 14px;
  border-bottom: 1px solid var(--qc-bd-sub);
  flex: none;
}
.qc-pop-title {
  font-size: 13px;
  font-weight: 600;
  letter-spacing: -0.01em;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.qc-pop-tools {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: none;
}
.qc-pop-body {
  overflow-y: auto;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.qc-pop-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 14px;
  border-top: 1px solid var(--qc-bd-sub);
  font-size: 11px;
  color: var(--qc-dim);
  flex: none;
}

/* Fullscreen layout */
.qc-fullscreen {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

/* Compact buttons & segmented tabs inside QuotaCenter */
.qc-btn {
  appearance: none;
  border: 1px solid var(--qc-bd);
  background: var(--qc-s1);
  color: var(--qc-ink);
  border-radius: 7px;
  padding: 4px 9px;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
  transition: background-color 0.13s ease, border-color 0.13s ease;
}
.qc-btn:hover:not(:disabled) {
  background: var(--qc-s2);
  border-color: var(--qc-bd-hov);
}
.qc-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.qc-btn-primary {
  background: var(--qc-accent-bg);
  border-color: rgba(129, 140, 248, 0.34);
  color: var(--qc-accent);
}
.qc-btn-icon {
  padding: 3px 7px;
  font-size: 12px;
}

.qc-seg {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: 8px;
  background: var(--qc-s3);
  border: 1px solid var(--qc-bd-sub);
  gap: 2px;
}
.qc-seg-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--qc-muted);
  font-size: 11.5px;
  font-weight: 500;
  padding: 3px 9px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.13s ease, color 0.13s ease;
}
.qc-seg-btn[data-active="true"] {
  background: var(--qc-s2);
  color: var(--qc-ink);
  font-weight: 600;
}

/* Channel glyph badge */
.qc-glyph {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 700;
  flex: none;
  color: #0b0f17;
}
.qc-glyph-sm {
  width: 16px;
  height: 16px;
  border-radius: 4px;
  font-size: 9.5px;
}

/* Hero channel overview block */
.qc-hero {
  background: var(--qc-s1);
  border: 1px solid var(--qc-bd);
  border-radius: 12px;
  padding: 13px 15px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.qc-hero-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.qc-hero-name {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
  font-weight: 600;
}
.qc-hero-figure {
  display: flex;
  align-items: baseline;
  gap: 6px;
  flex-wrap: wrap;
}
.qc-hero-rem {
  font-size: 21px;
  font-weight: 600;
  letter-spacing: -0.02em;
}
.qc-hero-tot {
  font-size: 12.5px;
  color: var(--qc-muted);
}
.qc-hero-pct {
  font-size: 13px;
  font-weight: 600;
  margin-left: 4px;
  color: var(--qc-ok);
}
.qc-hero-pct[data-tone="warn"] { color: var(--qc-warn); }
.qc-hero-pct[data-tone="danger"] { color: var(--qc-bad); }
.qc-hero-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--qc-muted);
}
.qc-hero-meta .is-warn { color: var(--qc-warn); font-weight: 500; }

/* Expiry-priority queue list (Section 5.4) */
.qc-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.qc-section-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--qc-ink);
}
.qc-exp-list {
  border: 1px solid var(--qc-bd);
  border-radius: 11px;
  background: var(--qc-s1);
  overflow: hidden;
}
.qc-exp-row {
  padding: 10px 13px;
  border-bottom: 1px solid var(--qc-bd-sub);
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
}
.qc-exp-row:last-child { border-bottom: 0; }
.qc-exp-left {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 180px;
}
.qc-exp-ch {
  font-size: 11px;
  color: var(--qc-muted);
  display: flex;
  align-items: center;
  gap: 6px;
}
.qc-exp-main {
  font-size: 12.5px;
  font-weight: 500;
}
.qc-exp-right {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 3px;
  text-align: right;
  flex: none;
}
.qc-exp-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  background: var(--qc-s2);
  color: var(--qc-muted);
}
.qc-exp-tag[data-urgency="today"] {
  background: var(--qc-bad-bg);
  color: var(--qc-bad);
}
.qc-exp-tag[data-urgency="soon"] {
  background: var(--qc-warn-bg);
  color: var(--qc-warn);
}
.qc-exp-tag[data-urgency="permanent"] {
  background: var(--qc-ok-bg);
  color: var(--qc-ok);
}

/* Channel -> Account -> Package tree (unified, zero nested card clutter) */
.qc-ch-list {
  display: grid;
  gap: 10px;
}
.qc-ch {
  border: 1px solid var(--qc-bd);
  border-radius: 11px;
  background: var(--qc-s1);
  overflow: hidden;
}
.qc-ch-head {
  padding: 11px 14px;
  cursor: pointer;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  user-select: none;
  transition: background-color 0.13s ease;
}
.qc-ch-head:hover { background: var(--qc-s2); }
.qc-ch-body {
  border-top: 1px solid var(--qc-bd-sub);
  background: var(--qc-s3);
}
.qc-acct {
  border-bottom: 1px solid var(--qc-bd-sub);
}
.qc-acct:last-child { border-bottom: 0; }
.qc-acct-head {
  padding: 9px 14px 9px 20px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  cursor: pointer;
}
.qc-acct-head:hover { background: var(--qc-s1); }
.qc-pkg-list {
  margin: 0 14px 8px 34px;
  padding-left: 12px;
  border-left: 1.5px solid var(--qc-bd);
  display: grid;
}
.qc-pkg-row {
  display: grid;
  grid-template-columns: minmax(110px, 1.2fr) minmax(130px, 1fr) auto;
  align-items: center;
  gap: 6px 10px;
  padding: 5px 0;
  font-size: 11.5px;
  border-bottom: 1px solid var(--qc-bd-sub);
}
.qc-pkg-row:last-child { border-bottom: 0; }
@media (max-width: 520px) {
  .qc-pkg-row { grid-template-columns: 1fr; gap: 2px; }
}

/* Usage Statistics Center */
.qc-usage-box {
  border: 1px solid var(--qc-bd);
  border-radius: 12px;
  background: var(--qc-s1);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.qc-kpi-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}
.qc-fullscreen .qc-kpi-grid {
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px;
}
.qc-kpi {
  background: var(--qc-s3);
  border-radius: 9px;
  padding: 9px 11px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.qc-kpi-k {
  font-size: 10.5px;
  color: var(--qc-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.qc-kpi-v {
  font-size: 14.5px;
  font-weight: 600;
  color: var(--qc-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.qc-kpi-sub {
  font-size: 10px;
  color: var(--qc-dim);
}

/* Daily Token Bar Chart */
.qc-chart {
  display: flex;
  align-items: flex-end;
  gap: 4px;
  height: 92px;
  padding: 8px 4px 2px;
  border-bottom: 1px solid var(--qc-bd-sub);
}
.qc-fullscreen .qc-chart {
  height: 128px;
  gap: 6px;
}
.qc-bar-col {
  flex: 1 1 0;
  min-width: 6px;
  height: 100%;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  align-items: center;
  gap: 3px;
}
.qc-bar-stack {
  width: 100%;
  max-width: 24px;
  display: flex;
  flex-direction: column-reverse;
  border-radius: 3px 3px 0 0;
  overflow: hidden;
  background: var(--qc-s2);
  min-height: 2px;
}
.qc-bar-in { background: var(--qc-accent); }
.qc-bar-out { background: var(--qc-ok); }
.qc-bar-cr { background: var(--qc-sky); }
.qc-bar-cw { background: var(--qc-warn); }
.qc-bar-lbl {
  font-size: 9.5px;
  color: var(--qc-dim);
  white-space: nowrap;
  overflow: hidden;
  max-width: 100%;
  text-overflow: ellipsis;
}

/* Ranked Model / Provider Tables */
.qc-rank-grid {
  display: grid;
  gap: 12px;
}
.qc-fullscreen .qc-rank-grid {
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
}
.qc-rank-card {
  background: var(--qc-s3);
  border-radius: 9px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.qc-rank-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
  padding: 4px 0;
  border-bottom: 1px solid var(--qc-bd-sub);
}
.qc-rank-row:last-child { border-bottom: 0; }
.qc-rank-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.qc-rank-nums {
  flex: none;
  color: var(--qc-muted);
  white-space: nowrap;
}

/* Hover Preview Card (Section 四) */
.qc-hover {
  width: 296px;
  max-width: calc(100vw - 16px);
  background: var(--qc-bg);
  border: 1px solid var(--qc-bd);
  border-radius: 12px;
  padding: 11px 13px;
  box-shadow: 0 16px 38px rgba(0, 0, 0, 0.42);
  backdrop-filter: blur(16px);
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 12px;
}
.qc-hover-row {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
  padding: 6px 0;
  border-bottom: 1px solid var(--qc-bd-sub);
}
.qc-hover-row:last-child { border-bottom: 0; padding-bottom: 0; }
.qc-hover-foot {
  font-size: 10.5px;
  color: var(--qc-dim);
  padding-top: 4px;
  border-top: 1px solid var(--qc-bd-sub);
}

/* Unit isolation: every figure carries its unit, credits never share a row with tokens */
.qc-unit-bar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px 9px;
  border: 1px solid var(--qc-bd-sub);
  border-radius: 9px;
  background: var(--qc-s1);
}
.qc-unit-tabs {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
}
.qc-unit-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 8px;
  font-size: 11px;
  color: var(--qc-muted);
  line-height: 1.5;
}
.qc-unit-summary strong {
  color: var(--qc-ink);
  font-weight: 600;
}
.qc-unit-tag {
  display: inline-flex;
  align-items: center;
  margin-left: 5px;
  padding: 0 5px;
  border-radius: 4px;
  border: 1px solid var(--qc-bd-sub);
  background: var(--qc-s2);
  color: var(--qc-muted);
  font-size: 9.5px;
  line-height: 1.5;
  vertical-align: 1px;
  white-space: nowrap;
}
.qc-unit-tag[data-unit="tokens"] {
  border-color: rgba(56, 189, 248, 0.34);
  background: rgba(56, 189, 248, 0.12);
  color: var(--qc-sky);
}
.qc-unit-tag[data-estimated="true"] {
  border-color: rgba(245, 158, 11, 0.38);
  background: var(--qc-warn-bg);
  color: var(--qc-warn);
}
.qc-hero-unit {
  font-size: 11px;
  color: var(--qc-muted);
  padding-top: 3px;
  border-top: 1px dashed var(--qc-bd-sub);
}
.qc-hero-unit strong { color: var(--qc-ink); font-weight: 600; }
`
