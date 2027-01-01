/**
 * 亮色主题：护眼绿 —— 整套变量的一层覆盖。
 *
 * WHY THIS IS A SEPARATE FILE
 *
 * `design-css.ts` 是设计稿的产物（`scripts/extract-design-css.mjs` 生成，头注释写着
 * 「改样式请改设计稿源文件」）。把浅色塞进去，下次重新抽取会被整段冲掉，而这份
 * 覆盖层只认 `.app[data-theme="light"]`，两者互不干扰 —— 暗色那套一个字都不用改。
 *
 * WHY `.app[data-theme]` AND NOT `prefers-color-scheme`
 *
 * 宿主可能是暗色，插件的底色又是自己画的（`.app { background: var(--bg) }`），
 * 跟着系统走会在暗色宿主里冒出一块亮色面板。主题是插件自己的设置：初值先问宿主
 * 的层底色、再问系统（见 theme.ts），点过开关之后只认用户的选择。
 *
 * 与设计稿的对应
 *
 * 同一套值在设计稿里也有一份（`xdpool-design/theme-light.css`），那份给静态页
 * 预览用。tests/theme-switch.test.ts 比对两边的前 20 个变量，改一处漏一处会红。
 *
 * 取色来源（可复核）
 *
 * 2026-11-22 用户提供的 WorkBuddy 截图（1920×1040），逐区域统计最高频色：
 *   侧栏底 #F9FBF7 / 内容块 #F3F7EC / 分隔 #DDE7D3 / 主强调绿 #416D08 / 主文字 #2D3A25
 *
 * @module dsh-xdpool/client/theme-css
 */
export const LIGHT_THEME_CSS = `
/* ============================================================
   亮色 · 护眼绿
   ------------------------------------------------------------
   底不用纯白（1. 底色带一点绿，长时间看不刺眼）；
   面用纯白（2. 卡片要比底更亮，层次才出得来）；
   主色是深橄榄绿（3. 白底上对比 6.15:1，正文小字也够读）。

   这一份与插件里的 src/client/theme-css.ts 是同一套值：设计稿靠它预览亮色，
   插件靠那份注入。改色两边一起改 —— tests/theme-switch.test.ts 会比对关键变量。

   取色来源：2026-11-22 用户提供的 WorkBuddy 截图（1920×1040），逐区域统计
   最高频色后只做对比度校正：
     侧栏底 #F9FBF7 / 内容块 #F3F7EC / 分隔 #DDE7D3 / 主强调绿 #416D08 / 主文字 #2D3A25
   ============================================================ */
.app[data-theme="light"] {
  /* 让浏览器把原生控件（滚动条、输入框、下拉）也按亮色画 */
  color-scheme: light;

  /* ---- 表面：底带绿，面纯白，控件层最深 ---- */
  --bg: #F7F9F3;
  --surface: #FFFFFF;
  --surface-2: #F3F7EC;
  --surface-3: #E9EFE0;

  /* ---- 文字：近黑的橄榄灰，不用纯黑（纯黑在绿底上发脏） ---- */
  --text: #26301C;     /* 白底 13.8:1 */
  --muted: #55614A;    /* 白底 6.6:1 */
  --faint: #66715C;    /* 白底 5.2:1；--surface-2 上 4.7:1，12px 也过 AA */

  /* ---- 分隔线：深色半透明，和暗色那套的「一道光」互为正片/负片 ---- */
  --line: rgba(38, 48, 28, .09);
  --line-2: rgba(38, 48, 28, .15);
  --line-3: rgba(38, 48, 28, .24);

  /* ---- 主色：截图里的 #416D08（选中态、按钮、开关打开态） ---- */
  --accent: #416D08;          /* 白底 6.15:1 */
  --accent-strong: #345A05;   /* hover 压深，白底 8.0:1 */
  --accent-dim: rgba(65, 109, 8, .10);
  --accent-line: rgba(65, 109, 8, .36);
  --accent-ink: #FFFFFF;      /* 主色块上的字：浅色主题里主色是深的，字要反过来 */
  --accent-fg: #FFFFFF;       /* 主按钮文字色：与上面同值，独立出来给按钮读 */

  /* ---- 状态色：暗色那套是给深底提亮的，白底上要压暗才读得清 ---- */
  --ok: #2E7D46;       /* 5.1:1 */
  --warn: #755309;     /* 压暗到 #ECEADC 底上 ≥4.5:1（pill[data-tone=warn] 混色后） */
  --danger: #B23A26;   /* 白底 5.96:1；--danger-fill 沿用同值，上膛按钮配白字 */
  --danger-fill: var(--danger);
  --danger-ink: #FFFFFF;
  --info: #2F6A9E;     /* 5.7:1 */

  /* ---- 阴影：绿调中性灰，不用纯黑（纯黑阴影在白底上是脏的） ---- */
  --sh-sm: 0 1px 2px rgba(45, 58, 37, .06);
  --sh-md: 0 6px 18px rgba(45, 58, 37, .10), 0 1px 3px rgba(45, 58, 37, .06);
  --sh-lg: 0 18px 44px rgba(45, 58, 37, .14), 0 2px 8px rgba(45, 58, 37, .08);

  /* ---- 渠道色：色相/彩度照抄暗色那份，只把亮度压到白底能读的 52% ---- */
  --c-codearts: oklch(52% 0.145 28);
  --c-buddy: oklch(52% 0.145 258);
  --c-workbuddy: oklch(52% 0.145 258);
  --c-lobsterai: oklch(52% 0.145 45);
  --c-qoder: oklch(52% 0.145 279);
  --c-qodercn: oklch(52% 0.145 284);
  --c-trae: oklch(52% 0.121 179);
  --c-cline: oklch(52% 0.145 278);
  --c-loomy: oklch(52% 0.145 264);
  --c-raccoon: oklch(52% 0.103 195);
  --c-minimax: oklch(52% 0.145 358);
  --c-zcode: oklch(52% 0.145 265);
  --c-gemini: oklch(52% 0.145 260);
  --c-autoclaw: oklch(52% 0.145 260);
  --c-autoclaw-cn: oklch(52% 0.132 255);
  --c-baizhi: oklch(52% 0.145 261);
  --c-monkeycode: oklch(52% 0.145 286);
  --c-monkeycode-intl: oklch(52% 0.145 291);
  --c-accio: oklch(52% 0.145 45);
  --c-astudio: oklch(52% 0.145 261);
  --c-marvis: oklch(52% 0.145 261);
  --c-doubao: oklch(52% 0.138 264);

  /* 下拉浮层的投影。组件里写的是 var(--xd-pop-shadow, 暗色的 rgba(0,0,0,.35))，
     同一档纯黑在浅底上比卡片自带的 --sh-* 重得多，会显脏，所以这里给柔化版。 */
  --xd-pop-shadow: 0 8px 24px rgba(45, 58, 37, .16), 0 2px 6px rgba(45, 58, 37, .08);
}

/* 滚动条：暗色用白色半透明（深底上一道光），浅色必须换成深色半透明 */
.app[data-theme="light"] ::-webkit-scrollbar-thumb {
  background: rgba(38, 48, 28, .18);
  background-clip: content-box;
  border: 3px solid transparent;
}
.app[data-theme="light"] ::-webkit-scrollbar-thumb:hover {
  background: rgba(38, 48, 28, .30);
  background-clip: content-box;
}

/* 开关滑块：暗色那圈 40% 纯黑投影在白底上太硬 */
.app[data-theme="light"] .sw::after {
  box-shadow: 0 1px 2px rgba(38, 48, 28, .28), inset 0 1px 0 rgba(255, 255, 255, .9);
}

/* vision 徽标：原色是 oklch(76% .09 250)，白底上约 2.6:1，必须压暗 */
.app[data-theme="light"] .badge[data-kind="vision"] {
  border-color: rgba(42, 92, 138, .35);
  background: rgba(42, 92, 138, .10);
  color: #2A5C8A;
}

/* plan 徽标：文字走 --warn（已压暗），但边框/底色是字面值，白底上淡到几乎看不见 */
.app[data-theme="light"] .badge[data-kind="plan"] {
  border-color: rgba(138, 100, 16, .40);
  background: rgba(138, 100, 16, .10);
}

/* free 徽标：边框原为荧光绿，白底上偏亮，压回主色相 */
.app[data-theme="light"] .badge[data-kind="free"] {
  border-color: rgba(65, 109, 8, .34);
}

/* 「已绑定」小标签：边框也是那个荧光绿的字面值，同样压回主色相 */
.app[data-theme="light"] .ch-state[data-bound="true"] {
  border-color: rgba(65, 109, 8, .34);
}

/* ---- 交互描边 ----
   暗色用 oklch(64% .14 155 / .45) 做 hover 高亮；合成到白底是 #A1D6BA、仅 1.64:1，
   既跑出色相又在浅底上几乎看不见。亮色改为主色相 70% 不透明度的橄榄绿
   （#67945B，3.52:1，达到 UI 边界 3:1） */
.app[data-theme="light"] .acct:hover,
.app[data-theme="light"] .card-ch:hover {
  border-color: rgba(65, 109, 8, .70);
}

/* 已选中的分段按钮 / 芯片：同样换成本主题的强调色描边 */
.app[data-theme="light"] .chip[aria-pressed="true"] {
  border-color: rgba(65, 109, 8, .70);
}

/* ---- 柱状图 ----
   入账柱原为 oklch(64% .14 155 / .55)（白底 1.83:1），hover 柱 oklch(72% .14 155)
   （2.34:1）：两者在白底上都偏淡且偏薄荷绿，按主色相压暗，同时保留
   「hover 变亮」的原有关系 */
.app[data-theme="light"] .col-bar[data-kind="in"] {
  background: oklch(56% .12 152);
}

.app[data-theme="light"] .col:hover .col-bar {
  background: oklch(64% .13 152);
}
`

/**
 * 跟随宿主：把插件自己的变量桥接到 DSH 的主题变量上。
 *
 * 变量名不是猜的 —— 它们来自运行中主题注册表的实测清单
 *（Client `Theme.listTokens`，DSH 0.2.3-alpha.4）：
 *
 *   --dsw-alias-bg-base           应用底色
 *   --dsw-alias-bg-layer-1        一级抬升面（卡片）
 *   --dsw-alias-bg-layer-2        二级嵌套面
 *   --dsw-alias-border-l1 / -l2   细 / 强边框
 *   --dsw-alias-label-primary     主文字
 *   --dsw-alias-label-secondary   次文字
 *   --dsw-alias-brand-primary     品牌主色（Claude Style 暖橙 / DeepSeek 蓝）
 *   --dsw-alias-state-success-primary / -warn-primary / -error-primary
 *
 * 有一条不在注册表里、但 credit-dot 与 theme.ts 一直在用：`bg-layer-0`。
 * 这里不依赖它，只在宿主缺变量时用 fallback 保证仍然可读。
 *
 * 语义色保持独立：`--ok / --warn / --danger` 只映射宿主的 state 系列，
 * 不跟随品牌色 —— 否则 Claude Style 的暖橙会和"待领琥珀黄"撞在一起。
 */
export const HOST_THEME_CSS = `
/* 主色块上的字：默认沿用设计稿的 --accent-ink（暗色主题里是深墨）。 */
.app{
  --accent-fg: var(--accent-ink);
  /* 上膛按钮专用填充：暗色 --danger oklch(64% ...) 对白色只有约 3.5:1，压到 L=56% 后约 4.91:1 */
  --danger-fill: oklch(56% 0.110 25);
  --danger-ink: #ffffff;
}

.app[data-theme="host"]{
  --bg: var(--dsw-alias-bg-base, #101216);
  --surface: var(--dsw-alias-bg-layer-1, #171a20);
  --surface-2: var(--dsw-alias-bg-layer-2, #1e222a);
  --surface-3: color-mix(in oklab, var(--dsw-alias-bg-layer-2, #1e222a) 88%, var(--dsw-alias-label-primary, #f2f3f5) 12%);

  --text: var(--dsw-alias-label-primary, #f2f3f5);
  --muted: var(--dsw-alias-label-secondary, #aeb5c2);
  --faint: color-mix(in oklab, var(--dsw-alias-label-secondary, #aeb5c2) 74%, var(--dsw-alias-bg-base, #101216) 26%);

  --line: var(--dsw-alias-border-l1, rgba(255,255,255,.10));
  --line-2: var(--dsw-alias-border-l2, rgba(255,255,255,.18));
  --line-3: color-mix(in oklab, var(--dsw-alias-border-l2, rgba(255,255,255,.18)) 72%, var(--dsw-alias-label-primary, #f2f3f5) 28%);
  --line-strong: var(--line-3);

  --accent: var(--dsw-alias-brand-primary, #4d6bfe);
  --accent-strong: color-mix(in oklab, var(--dsw-alias-brand-primary, #4d6bfe) 78%, var(--dsw-alias-label-primary, #f2f3f5) 22%);
  --accent-dim: color-mix(in oklab, var(--dsw-alias-brand-primary, #4d6bfe) 14%, transparent);
  --accent-line: color-mix(in oklab, var(--dsw-alias-brand-primary, #4d6bfe) 38%, transparent);
  --accent-soft: var(--accent-dim);
  /*
    主色块上的字：优先读宿主为品牌色填充准备的前景 token。

    宿主的 --dsw-alias-brand-primary 在浅色主题里是近黑、在暗色主题里是
    近白（见 DSH 主题注册表），配套的前景色恰好是反过来的：浅色主题
    --dsw-alias-label-primary-foreground 是白，暗色主题是近黑。以前这里
    写死 #ffffff，暗色宿主把强调色设成白色/高亮浅色时就成了白底白字。

    宿主没提供这个 token 时回落到白；如果 --accent 仍然很亮，theme.ts 的
    useAccentInk 会按亮度给 .app 打 data-accent-bright，把字压成深色
    （见文件末尾的 ACCENT_FG_CSS）。
  */
  --accent-fg: var(--dsw-alias-label-primary-foreground, #ffffff);
  --accent-ink: var(--accent-fg);

  /* 状态色只跟宿主的 state 系列走，和品牌色解耦 */
  --ok: var(--dsw-alias-state-success-primary, #2ea86b);
  --warn: var(--dsw-alias-state-warn-primary, #d9a11a);
  --danger: var(--dsw-alias-state-error-primary, #e5484d);
  /* 保留 --danger 供暗底错误文字使用；上膛实底单独走 --danger-fill，字色由 useAccentInk 兜底 */
  --danger-fill: var(--danger);
  --danger-ink: var(--dsw-alias-state-error-primary-foreground, #ffffff);
  --err: var(--danger);
  --info: var(--dsw-alias-brand-primary, #4d6bfe);

  --sh-sm: 0 1px 2px rgba(0,0,0,.18);
  --sh-md: 0 6px 18px rgba(0,0,0,.24), 0 1px 3px rgba(0,0,0,.16);
  --sh-lg: 0 18px 44px rgba(0,0,0,.36), 0 2px 8px rgba(0,0,0,.22);

  /* 原生控件（滚动条、输入框、下拉）的明暗交给宿主：宿主在 :root 上设的
     color-scheme 会被 .app 继承。这里不写死 light dark，否则系统偏好与
     宿主主题不一致时会出现"浅底 + 深色滚动条"的混搭。 */
  background: var(--bg);
  color: var(--text);
  border: 0;
  box-shadow: none;
}
/* 设置弹窗里宿主自己画了外框；插件这层不再叠一圈，避免"方框里套方框" */
.app[data-theme="host"] .main,
.app[data-theme="host"] .list,
.app[data-theme="host"] .rail{
  border-color: var(--line);
}
`

/**
 * 主色块上的字：一个独立 token，三种主题共用。
 *
 * 设计稿把「主色上的字」写作 `--accent-ink`，按钮、选中的渠道胶囊、步骤
 * 圆点都用它。宿主档的 `--accent` 是宿主的品牌色，DSH 换肤后可能是白色
 * 或高亮浅色 —— 只换变量还不够：按钮自己要读 `--accent-fg`，运行时
 *（theme.ts 的 `useAccentInk`）才能按亮度把它压深。
 *
 * 这份排在主题层之后：`--accent-fg` 与 `data-accent-bright` 都要压过前面
 * 三档主题变量（同权重时后写的赢）；开关的 SWITCH_CSS 再往后。
 */
export const ACCENT_FG_CSS = `
.app .btn-primary,
.app .tiny-primary,
.app .step-n[data-done="true"] { color: var(--accent-fg); }
.app .tiny-primary:hover { color: var(--accent-fg); }

/* 宿主强调色是浅色（相对亮度 > 0.6）时 shell 给 .app 打上这个标记：
   主色块上的字压成深色，白底白字不再出现。 */
.app[data-accent-bright="true"] {
  --accent-ink: #111111;
  --accent-fg: #111111;
}
`

/**
 * 开关（`.sw`）：开启 / 关闭两态必须一眼可分。
 *
 * 设计稿把开启态画成「主色轨道 + 白色滑块」。跟随宿主时主色可能是近白
 *（DSH 暗色主题的 `--dsw-alias-brand-primary` 就是 #fafafa），白轨道配
 * 白滑块只剩一个没有滑块的亮色胶囊；插件暗色主题的浅绿轨道配白滑块也
 * 只有 2.09:1。
 *
 * 这里把滑块改用 `--accent-fg`（「主色上的字」那个 token）：它与轨道天然
 * 反色 —— 护眼绿与宿主亮色是白滑块，暗色与宿主暗色是深色滑块。关闭态
 * 保持中性轨道，但滑块从 `--faint` 提到 `--muted`、轨道加一道 `--line-2`
 * 描边，让「开 / 关」不只差一个位移。
 *
 * 只覆盖设计稿已有的 `.sw` 选择器，没有新造类名。
 */
export const SWITCH_CSS = `
/* ---- 按钮本体：清掉宿主 button 默认底色/边框，只由轨道与滑块表达状态 ---- */
.app .sw {
  position: relative;
  width: 40px;
  height: 24px;
  padding: 0;
  border: 0;
  background: transparent;
  appearance: none;
  display: grid;
  place-items: center;
}

/* ---- 基础轨道/滑块几何：绝对定位锚在按钮中心，不随宿主 padding/line-height 漂移 ---- */
.app .sw::before {
  content: '';
  position: absolute;
  left: 50%;
  top: 50%;
  width: 26px;
  height: 15px;
  margin-left: -13px;
  margin-top: -7.5px;
  border-radius: 999px;
  background: var(--surface-3);
  box-shadow: inset 0 0 0 1px var(--line-2);
}
.app .sw::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 8px;
  right: auto;
  width: 12px;
  height: 12px;
  margin-top: -6px;
  border-radius: 50%;
  background: var(--muted);
  transform: none;
}

/* ---- 关闭态（aria-checked=false）：显式压住宿主同名类规则，滑块在左、中性轨道 ---- */
.app .sw[aria-checked="false"]::before {
  background: var(--surface-3);
  box-shadow: inset 0 0 0 1px var(--line-2);
}
.app .sw[aria-checked="false"]::after {
  left: 8px;
  right: auto;
  transform: none;
  background: var(--muted);
}

/* ---- 开启态（aria-checked=true）：主色轨道 + 反色滑块 + 一圈内描边 + 滑块在右 ---- */
.app .sw[aria-checked="true"]::before,
.app .sw:has(input:checked)::before {
  background: var(--accent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent-fg) 28%, transparent);
}
.app .sw[aria-checked="true"]::after,
.app label.sw:has(input:checked)::after {
  left: 8px;
  right: auto;
  /* 几何：26px 轨道（width:26 / margin-left:-13 锚在按钮中心）扣掉 1px 内描边后，
     内腔是 8px–32px（宽 24px）。12px 滑块从 left:8px 起 translateX(12px) 后落在
     20px–32px，右缘正好贴住内腔右缘；关态在 8px–20px 贴住左缘。两个位置沿 24px
     内腔左右对称贴边 —— 所以 12px 才是「开 / 关」两态的对称位移。14px 会把它推到
     22px–34px，越过轨道右缘（33px）溢出。 */
  transform: translateX(12px);
  background: var(--accent-fg);
  box-shadow: 0 1px 2px color-mix(in srgb, var(--accent-fg) 30%, transparent);
}

.app .sw:disabled {
  opacity: 0.45;
  cursor: default;
}
`

/**
 * UI 精细化抛光 v2：空间层次、触感交互、三套主题一致性与无障碍降动效。
 *
 * 严格限定在 `.app` / `.xdp-` / `.dsm-xdpool-` 作用域内，只覆盖设计稿既有选择器，
 * 不新造页面级布局类名，也不向宿主页面泄漏任何全局样式。
 */
export const UI_POLISH_CSS = `
/* 统一插件内部细窄滚动条 */
.app .main::-webkit-scrollbar,
.app .list-scroll::-webkit-scrollbar,
.app .pick-list::-webkit-scrollbar,
.app .xdp-pop-body::-webkit-scrollbar,
.app .code::-webkit-scrollbar {
  width: 8px;
  height: 8px;
}
.app .main::-webkit-scrollbar-track,
.app .list-scroll::-webkit-scrollbar-track,
.app .pick-list::-webkit-scrollbar-track,
.app .xdp-pop-body::-webkit-scrollbar-track,
.app .code::-webkit-scrollbar-track {
  background: transparent;
}
.app .main::-webkit-scrollbar-thumb,
.app .list-scroll::-webkit-scrollbar-thumb,
.app .pick-list::-webkit-scrollbar-thumb,
.app .xdp-pop-body::-webkit-scrollbar-thumb,
.app .code::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--text) 16%, transparent);
  border-radius: 999px;
  border: 2px solid transparent;
  background-clip: content-box;
}
.app .main::-webkit-scrollbar-thumb:hover,
.app .list-scroll::-webkit-scrollbar-thumb:hover,
.app .pick-list::-webkit-scrollbar-thumb:hover,
.app .xdp-pop-body::-webkit-scrollbar-thumb:hover,
.app .code::-webkit-scrollbar-thumb:hover {
  background: color-mix(in srgb, var(--text) 30%, transparent);
  background-clip: content-box;
}

/* 左侧功能导航栏 */
.app .rail {
  background: color-mix(in srgb, var(--bg) 94%, var(--surface));
}
.app .rail-brand {
  padding-bottom: var(--s4);
  margin-bottom: var(--s1);
  border-bottom: 1px solid var(--line);
}
.app .rail-logo {
  box-shadow: 0 0 0 1px var(--line-2), var(--sh-sm);
  transition: box-shadow var(--t-fast) var(--ease), transform var(--t-fast) var(--ease);
}
.app .rail-brand:hover .rail-logo {
  box-shadow: 0 0 0 1px var(--accent-line), var(--sh-sm);
}
.app .rail-item {
  border-radius: var(--r-md);
  transition: background var(--t-fast) var(--ease), color var(--t-fast) var(--ease), box-shadow var(--t-fast) var(--ease);
}
.app .rail-item:hover {
  background: color-mix(in srgb, var(--surface-2) 72%, transparent);
}
.app .rail-item[aria-current="page"] {
  background: var(--accent-dim);
  color: var(--text);
  font-weight: 600;
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 22%, transparent);
}
.app .rail-item[aria-current="page"]::before {
  width: 3px;
  height: 18px;
  box-shadow: 0 0 8px color-mix(in srgb, var(--accent) 55%, transparent);
}
.app .rail-item svg {
  transition: opacity var(--t-fast) var(--ease), color var(--t-fast) var(--ease);
}
.app .rail-item:hover svg {
  opacity: .95;
}
.app .rail-foot {
  border-top: 1px solid var(--line);
  padding-top: var(--s3);
}
.app[data-w="phone"] .rail-brand {
  border-bottom: 0;
  margin-bottom: 0;
}
.app[data-w="phone"] .rail-foot {
  border-top: 0;
  padding: 0;
}
.app[data-w="phone"] .rail-item[aria-current="page"]::before {
  display: none;
}

/* 渠道侧栏：汇总三格边框、分组徽章、未连渠道悬停显色 */
.app .list-head {
  border-bottom: 1px solid var(--line);
  background: linear-gradient(180deg, color-mix(in srgb, var(--surface-2) 30%, var(--surface)), var(--surface));
}
.app .list-stats {
  border: 1px solid var(--line);
  border-radius: var(--r-md);
  box-shadow: var(--sh-sm);
}
.app .ls {
  padding: 7px var(--s2);
  background: var(--surface);
  transition: background var(--t-fast) var(--ease);
}
.app .ls:hover {
  background: var(--surface-2);
}
.app .ls-v {
  font-weight: 700;
  color: var(--text);
}
.app .list-group::before {
  width: 5px;
  height: 5px;
  box-shadow: 0 0 6px color-mix(in srgb, var(--accent) 50%, transparent);
}
.app .list-group[data-empty="true"]::before {
  box-shadow: none;
}
.app .list-group .list-group-n {
  padding: 0 6px;
  border-radius: var(--r-pill);
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--muted);
  font-size: 11px;
  line-height: 16px;
}
.app .ch {
  border-radius: var(--r-md);
  padding: 6px 8px;
  transition: background var(--t-fast) var(--ease), color var(--t-fast) var(--ease), box-shadow var(--t-fast) var(--ease);
}
.app .ch-mark {
  box-shadow: 0 0 0 1px var(--line);
  transition: opacity var(--t-base) var(--ease), filter var(--t-base) var(--ease), transform var(--t-fast) var(--ease);
}
.app .ch:hover .ch-mark {
  transform: scale(1.04);
}
.app .ch[data-bound="false"]:hover .ch-mark {
  opacity: .92;
  filter: grayscale(0);
}
.app .ch[data-bound="false"]:hover .ch-name {
  color: var(--text);
}
.app .ch[aria-current="true"] {
  background: var(--accent-dim);
  color: var(--text);
  font-weight: 600;
  box-shadow: inset 0 0 0 1px var(--accent-line), inset 2px 0 0 var(--accent);
}
.app[data-w="narrow"] .ch[aria-current="true"],
.app[data-w="phone"] .ch[aria-current="true"] {
  background: var(--accent);
  box-shadow: none;
  color: var(--accent-fg, var(--accent-ink));
}
.app[data-w="narrow"] .ch[aria-current="true"] .ch-n,
.app[data-w="phone"] .ch[aria-current="true"] .ch-n {
  color: var(--accent-fg, var(--accent-ink));
}

/* 顶栏毛玻璃吸附、按钮触感与统一输入聚焦 */
.app .mhead {
  background: color-mix(in srgb, var(--bg) 88%, transparent);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--line);
  box-shadow: 0 8px 24px -18px rgba(0, 0, 0, .38);
}
.app[data-w="phone"] .mhead {
  padding: var(--s3);
  margin-bottom: var(--s2);
}
.app .btn {
  border-radius: var(--r-md);
  background: color-mix(in srgb, var(--surface) 82%, transparent);
  transition: background var(--t-fast) var(--ease), border-color var(--t-fast) var(--ease), box-shadow var(--t-fast) var(--ease), transform var(--t-fast) var(--ease);
}
.app .btn:hover:not(:disabled) {
  background: var(--surface-2);
  border-color: var(--line-3);
  box-shadow: var(--sh-sm);
}
.app .btn-primary {
  background: var(--accent);
  border-color: transparent;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .18), 0 1px 2px rgba(0, 0, 0, .18);
}
.app .btn-primary:hover:not(:disabled) {
  background: var(--accent-strong);
  border-color: transparent;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .24), 0 4px 14px -3px color-mix(in srgb, var(--accent) 46%, transparent);
}
/* 禁用的主按钮：底色仍是主色时（宿主近白主题）opacity 叠加后白底白字，
   文字完全读不出来。禁用态把字与边框拉回中性色，形状保留、对比度可读。 */
.app .btn-primary:disabled {
  background: transparent;
  border-color: var(--line-3);
  color: var(--muted);
  box-shadow: none;
}
.app .tiny,
.app a.tiny {
  border-radius: var(--r-sm);
  background: color-mix(in srgb, var(--surface-2) 62%, transparent);
  transition: background var(--t-fast) var(--ease), color var(--t-fast) var(--ease), border-color var(--t-fast) var(--ease), box-shadow var(--t-fast) var(--ease);
}
.app .tiny:hover:not(:disabled),
.app a.tiny:hover {
  background: var(--surface-3);
  color: var(--text);
  border-color: var(--line-3);
}
.app .tiny-primary {
  background: var(--accent);
  border-color: transparent;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .16);
}
.app .tiny-primary:hover:not(:disabled) {
  background: var(--accent-strong);
  border-color: transparent;
  color: var(--accent-fg, var(--accent-ink));
  box-shadow: 0 3px 10px -2px color-mix(in srgb, var(--accent) 42%, transparent);
}
.app .btn-danger,
.app .tiny.btn-danger {
  color: var(--danger);
  border-color: color-mix(in oklch, var(--danger) 36%, transparent);
  background: color-mix(in oklch, var(--danger) 6%, transparent);
}
.app .btn-danger:hover:not(:disabled),
.app .tiny.btn-danger:hover:not(:disabled) {
  background: color-mix(in oklch, var(--danger) 14%, transparent);
  border-color: color-mix(in oklch, var(--danger) 58%, transparent);
  color: var(--danger);
}
.app .search,
.app .input,
.app .select,
.app .ctx-select,
.app .vd-input {
  transition: border-color var(--t-fast) var(--ease), box-shadow var(--t-fast) var(--ease), background var(--t-fast) var(--ease);
}
.app .search:hover,
.app .input:hover,
.app .select:hover,
.app .ctx-select:hover,
.app .vd-input:hover {
  border-color: var(--line-3);
}
.app .search:focus,
.app .input:focus,
.app .select:focus,
.app .ctx-select:focus,
.app .vd-input:focus {
  outline: none;
  border-color: var(--accent-line);
  box-shadow: 0 0 0 2px var(--accent-dim);
}

/* 信息横幅与即时反馈条 */
@keyframes xdp-fade-in {
  from { opacity: 0; transform: translateY(-2px); }
  to { opacity: 1; transform: none; }
}
.app .banner {
  background: linear-gradient(135deg, color-mix(in srgb, var(--accent) 7%, var(--surface)), var(--surface) 64%);
  border-color: color-mix(in srgb, var(--accent) 24%, var(--line));
  /* 左侧提示条用描边而不是 3px 内阴影：跟随宿主时 --accent 可能近白，
     一条 3px 的白粗边压在渐变上非常刺眼。4px 的柔和色条足够可见，
     又不会在近白主色下变成一条白杠。 */
  box-shadow: inset 4px 0 0 color-mix(in srgb, var(--accent) 45%, var(--accent-line)), var(--sh-sm);
}
.app .banner-icon {
  background: var(--accent-dim);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 26%, transparent);
}
/* 空态的趋势图：130px 的图表高度是为柱子准备的，占位文字用不着这么高。 */
.app .chart:has(> .col) { height: 130px; }
.app .trend .chart { min-height: 0; }
.app .trend .chart:not(:has(.col)) { height: 56px; }

/* 页面大标题回到无衬线：--sans-head 是设计稿的衬线标题 token（.sec-title 等
   分区小标题继续用它），但页面级 mhead-name 与左侧导航、正文并排时衬线显混。
   只拉回这一个选择器，token 体系不动。 */
.app .mhead-name {
  font-family: var(--sans);
  letter-spacing: -0.01em;
}

/* 展开箭头与前面的数字/文字贴得太近（如积分条 1258.76▾）：统一补一点左距。
   四处复用同一 caret（积分条 / 余额面板 / 用量窗 / 豆包面板），一并受益。 */
.app .strip-caret { margin-left: 6px; }
.app .hint {
  border: 1px solid var(--line);
  border-radius: var(--r-md);
  background: linear-gradient(90deg, color-mix(in srgb, var(--accent) 6%, var(--surface)), var(--surface) 45%);
  box-shadow: var(--sh-sm);
  animation: xdp-fade-in 180ms var(--ease);
}

/* KPI、策略卡与分段控件 */
.app .kpi,
.app .policy,
.app .card,
.app .lane {
  background: linear-gradient(180deg, color-mix(in srgb, var(--surface-2) 38%, var(--surface)), var(--surface));
  transition: border-color var(--t-base) var(--ease), box-shadow var(--t-base) var(--ease);
}
.app .kpi {
  padding: 14px var(--s4);
  gap: 3px;
}
.app .kpi:hover,
.app .policy:hover,
.app .lane:hover {
  border-color: var(--line-2);
  box-shadow: var(--sh-sm);
}
.app .kpi-k,
.app .policy-k {
  font-weight: 500;
  letter-spacing: .01em;
}
.app .policy {
  padding: 14px var(--s4);
  gap: var(--s2);
}
.app .policy-v {
  flex-wrap: wrap;
}
.app .policy-hint {
  color: var(--muted);
  line-height: 1.55;
}
.app .seg {
  border: 1px solid var(--line);
  border-radius: var(--r-md);
  background: color-mix(in srgb, var(--bg) 50%, var(--surface-2));
  padding: 3px;
  gap: 2px;
}
.app .seg button {
  border-radius: 6px;
  padding: 0 11px;
}
.app .seg button:hover {
  background: color-mix(in srgb, var(--surface-3) 65%, transparent);
}
.app .seg button[aria-pressed="true"] {
  background: var(--accent-dim);
  color: var(--accent);
  box-shadow: inset 0 0 0 1px var(--accent-line), var(--sh-sm);
  font-weight: 600;
}
.app .summary {
  box-shadow: var(--sh-sm);
}
.app .sum-cell {
  transition: background var(--t-fast) var(--ease);
}
.app .sum-cell:hover {
  background: color-mix(in srgb, var(--surface-2) 55%, var(--surface));
}

/* 账号卡片网格与进度条 */
.app .accts {
  grid-template-columns: repeat(auto-fill, minmax(276px, 1fr));
  gap: var(--s3);
}
.app .acct,
.app .xdp-acct {
  padding: 14px;
  gap: 10px;
  background: linear-gradient(180deg, color-mix(in srgb, var(--surface-2) 34%, var(--surface)), var(--surface));
  transition: border-color var(--t-base) var(--ease), background var(--t-base) var(--ease), box-shadow var(--t-base) var(--ease), transform var(--t-base) var(--ease), opacity var(--t-base) var(--ease);
}
.app .acct:hover,
.app .xdp-acct:hover {
  transform: translateY(-1px);
  box-shadow: var(--sh-md);
  border-color: var(--accent-line);
  background: linear-gradient(180deg, color-mix(in srgb, var(--surface-2) 68%, var(--surface)), var(--surface));
}
.app .acct[data-off="true"] {
  opacity: .62;
}
.app .acct[data-off="true"]:hover {
  opacity: .88;
  transform: none;
}
.app .acct-head {
  flex-wrap: nowrap;
  gap: 6px;
}
.app .acct-head > .pill,
.app .acct-head > .login-kind,
.app .acct-head > .sw {
  flex: 0 0 auto;
}
.app .acct-dot {
  width: 7px;
  height: 7px;
  box-shadow: 0 0 0 3px var(--accent-dim);
}
.app .acct[data-off="true"] .acct-dot {
  background: var(--faint);
  box-shadow: none;
}
.app .acct-name {
  font-weight: 600;
}
.app .acct-bar,
.app .quota-bar {
  height: 5px;
  background: color-mix(in srgb, var(--text) 10%, var(--surface-3));
  box-shadow: inset 0 1px 1px rgba(0, 0, 0, .14);
}
.app .acct-bar span,
.app .quota-bar span {
  background: linear-gradient(90deg, var(--accent), color-mix(in srgb, var(--accent) 76%, #ffffff));
  transition: width var(--t-base) var(--ease);
}
.app .quota-bar[data-low="true"] span {
  background: linear-gradient(90deg, var(--warn), color-mix(in srgb, var(--warn) 76%, #ffffff));
}
.app .acct-detail > summary {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: var(--r-sm);
  border: 1px solid var(--line);
  background: color-mix(in srgb, var(--surface-2) 55%, transparent);
  color: var(--muted);
  font-size: var(--fs-xs);
  cursor: pointer;
  transition: background var(--t-fast) var(--ease), color var(--t-fast) var(--ease), border-color var(--t-fast) var(--ease);
}
.app .acct-detail > summary:hover {
  border-color: var(--line-2);
  background: var(--surface-2);
  color: var(--text);
}
.app .acct-detail > .facts {
  padding: 8px 10px;
  border-radius: var(--r-sm);
  border: 1px solid var(--line);
  background: color-mix(in srgb, var(--bg) 42%, var(--surface));
  gap: 5px;
}
.app .acct-more {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding-top: 8px;
  margin-top: auto;
  border-top: 1px solid var(--line);
}
.app .acct-more:empty,
.app .ch-foot:empty,
.app .vd-foot:empty {
  display: none;
}

/* 区块计数徽章与模型列表 */
.app .sec-n {
  padding: 1px 8px;
  border-radius: var(--r-pill);
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--muted);
  font-weight: 500;
}
.app .models {
  box-shadow: var(--sh-sm);
}
.app .model {
  padding: 9px var(--s3);
  transition: background var(--t-fast) var(--ease), opacity var(--t-fast) var(--ease);
}
.app .model:not([data-off="true"]) {
  background: color-mix(in srgb, var(--accent) 3.5%, transparent);
}
.app .model:hover {
  background: var(--surface-2);
}
.app .model[data-off="true"] {
  opacity: .76;
}
.app .model[data-off="true"]:hover {
  opacity: 1;
}
.app .model:not([data-off="true"]) .model-name {
  font-weight: 500;
  color: var(--text);
}
.app .badge,
.app .login-kind {
  font-size: 11px;
  line-height: 16px;
  padding: 0 6px;
  font-weight: 500;
}

/* 登录通道、聚合渠道与标签页 */
.app .group-dot {
  width: 7px;
  height: 7px;
  box-shadow: 0 0 0 3px var(--accent-dim);
}
.app .group-dot[data-empty="true"] {
  box-shadow: none;
}
.app .group-n {
  border: 1px solid var(--line);
  font-weight: 500;
}
.app .cards {
  gap: var(--s3);
}
.app .card-ch {
  padding: 14px;
  gap: 10px;
  background: linear-gradient(180deg, color-mix(in srgb, var(--surface-2) 34%, var(--surface)), var(--surface));
  transition: border-color var(--t-base) var(--ease), background var(--t-base) var(--ease), box-shadow var(--t-base) var(--ease), transform var(--t-base) var(--ease);
}
.app .card-ch[data-bound="true"] {
  border-color: color-mix(in srgb, var(--accent) 26%, var(--line));
}
.app .card-ch:hover {
  transform: translateY(-1.5px);
  box-shadow: var(--sh-md);
  border-color: var(--accent-line);
  background: linear-gradient(180deg, color-mix(in srgb, var(--surface-2) 66%, var(--surface)), var(--surface));
}
.app .ch-logo {
  box-shadow: 0 0 0 1px var(--line);
  transition: opacity var(--t-base) var(--ease), filter var(--t-base) var(--ease), transform var(--t-base) var(--ease);
}
.app .card-ch:hover .ch-logo {
  transform: scale(1.04);
}
.app .card-ch[data-bound="false"]:hover .ch-logo {
  opacity: 1;
  filter: grayscale(0);
}
.app .card-ch[data-bound="false"]:hover .ch-title {
  color: var(--text);
}
.app .ch-foot {
  border-top: 1px solid var(--line);
  padding-top: var(--s2);
}
.app .vd {
  padding: 12px 14px;
  gap: var(--s2);
  border-radius: var(--r-lg);
  background: linear-gradient(180deg, color-mix(in srgb, var(--surface-2) 34%, var(--surface)), var(--surface));
  transition: border-color var(--t-base) var(--ease), box-shadow var(--t-base) var(--ease), transform var(--t-base) var(--ease);
}
.app .vd:hover {
  transform: translateY(-1px);
  box-shadow: var(--sh-md);
  border-color: var(--line-3);
}
.app .vd[data-on="true"]:hover {
  border-color: var(--accent-line);
}
.app .vd-foot {
  border-top: 1px solid var(--line);
  padding-top: var(--s2);
}
.app .vd-state[data-on="true"]::before {
  box-shadow: 0 0 0 3px var(--accent-dim);
}
.app .tabs {
  border: 1px solid var(--line);
  border-radius: var(--r-md);
  background: color-mix(in srgb, var(--bg) 50%, var(--surface));
  padding: 3px;
  gap: 3px;
}
.app .tab {
  border-radius: 6px;
  transition: background var(--t-fast) var(--ease), color var(--t-fast) var(--ease), box-shadow var(--t-fast) var(--ease);
}
.app .tab:hover {
  background: color-mix(in srgb, var(--surface-2) 70%, transparent);
}
.app .tab[aria-pressed="true"] {
  background: var(--accent-dim);
  color: var(--accent);
  box-shadow: inset 0 0 0 1px var(--accent-line);
  font-weight: 600;
}
.app .chip {
  transition: background var(--t-fast) var(--ease), color var(--t-fast) var(--ease), border-color var(--t-fast) var(--ease), box-shadow var(--t-fast) var(--ease);
}
.app .chip[aria-pressed="true"] {
  box-shadow: var(--sh-sm);
}

/* 数据看板图表、榜单、表格与步骤条 */
.app .trend,
.app .rank,
.app .table {
  box-shadow: var(--sh-sm);
}
.app .col-bar {
  border-radius: 4px 4px 0 0;
  background: linear-gradient(180deg, var(--accent), color-mix(in srgb, var(--accent) 62%, transparent));
}
.app .col-bar[data-kind="in"] {
  background: linear-gradient(180deg, var(--accent-line), color-mix(in srgb, var(--accent-line) 55%, transparent));
}
.app .col:hover .col-bar {
  filter: brightness(1.14);
}
.app .rank-bar {
  height: 4px;
}
.app .rank-bar span {
  background: linear-gradient(90deg, var(--accent), color-mix(in srgb, var(--accent) 75%, #ffffff));
  transition: width var(--t-base) var(--ease);
}
.app .step-n {
  box-shadow: inset 0 0 0 1px var(--accent-line);
}

/* 浮层、弹窗与输入框积分浮窗 */
.xdp-pop-backdrop {
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
}
.app .pop,
.xdp-pop {
  background-color: var(--surface);
  box-shadow: var(--sh-lg);
}
.xdp-pop {
  animation: pop-in 150ms var(--ease) both;
}
.xdp-pop-close {
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  border-radius: var(--r-sm);
  transition: background var(--t-fast) var(--ease), color var(--t-fast) var(--ease);
}
.xdp-pop-close:hover {
  background: var(--surface-2);
}
.dsm-xdpool-dotpanel,
.dsm-xdpool-dothover {
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-2, #1c1e22) 92%, transparent);
}
.dsm-xdpool-dotpanel::-webkit-scrollbar {
  width: 6px;
}
.dsm-xdpool-dotpanel::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--dsw-alias-label-tertiary, #8a90a0) 35%, transparent);
  border-radius: 999px;
}
.dsm-xdpool-dotpanel-acct {
  transition: border-color .15s ease, background-color .15s ease;
}
.dsm-xdpool-dotpanel-acct:hover {
  background: color-mix(in srgb, var(--dsw-alias-label-tertiary, #8a90a0) 13%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-border-l2, #ffffff1f) 90%, transparent);
}
.dsm-xdpool-dotpanel-acct[data-active="true"]:hover {
  border-color: rgb(234 179 8 / 80%);
  background: rgb(234 179 8 / 12%);
}
.dsm-xdpool-dotpanel-row {
  padding: 2px 4px;
  border-radius: 5px;
  transition: background-color .14s ease;
}
.dsm-xdpool-dotpanel-row:hover {
  background: color-mix(in srgb, var(--dsw-alias-label-tertiary, #8a90a0) 10%, transparent);
}

/* 亮色护眼绿与浅色宿主主题协调微调 */
.app[data-theme="light"] .mhead,
.app[data-theme="host"][data-host-scheme="light"] .mhead {
  box-shadow: 0 6px 18px -14px rgba(38, 48, 28, .18);
}
.app[data-theme="light"] .acct,
.app[data-theme="light"] .xdp-acct,
.app[data-theme="light"] .card-ch,
.app[data-theme="light"] .vd,
.app[data-theme="light"] .kpi,
.app[data-theme="light"] .policy {
  background: var(--surface);
  box-shadow: var(--sh-sm);
}
.app[data-theme="light"] .acct:hover,
.app[data-theme="light"] .xdp-acct:hover,
.app[data-theme="light"] .card-ch:hover {
  background: var(--surface);
  border-color: rgba(65, 109, 8, .58);
  box-shadow: var(--sh-md);
}
.app[data-theme="light"] .acct-bar span,
.app[data-theme="light"] .quota-bar span,
.app[data-theme="light"] .rank-bar span {
  background: linear-gradient(90deg, var(--accent), var(--ok));
}
.app[data-theme="light"] .col-bar[data-kind="in"] {
  background: linear-gradient(180deg, oklch(56% .12 152), oklch(56% .12 152 / .55));
}
.app[data-theme="light"] .acct-detail > .facts {
  background: var(--surface-2);
}
.app[data-theme="host"][data-host-scheme="light"] .acct,
.app[data-theme="host"][data-host-scheme="light"] .xdp-acct,
.app[data-theme="host"][data-host-scheme="light"] .card-ch,
.app[data-theme="host"][data-host-scheme="light"] .vd,
.app[data-theme="host"][data-host-scheme="light"] .kpi,
.app[data-theme="host"][data-host-scheme="light"] .policy {
  background: var(--surface);
  box-shadow: var(--sh-sm);
}

/* 尊重系统减少动态效果偏好 */
@media (prefers-reduced-motion: reduce) {
  .app .acct:hover,
  .app .xdp-acct:hover,
  .app .card-ch:hover,
  .app .vd:hover,
  .app .ch:hover .ch-mark,
  .app .card-ch:hover .ch-logo {
    transform: none;
  }
  .app .hint,
  .xdp-pop,
  .app .pop,
  .dsm-xdpool-dotpanel,
  .dsm-xdpool-dothover {
    animation: none;
  }
}
`
