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
  --danger: #B23A26;   /* 6.0:1 */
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
.app{ --accent-fg: var(--accent-ink); }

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
/* ---- 关闭态：中性轨道 + 看得见的滑块 ---- */
.sw::before {
  box-shadow: inset 0 0 0 1px var(--line-2);
}
.sw::after {
  background: var(--muted);
}

/* ---- 开启态：主色轨道 + 反色滑块 + 一圈内描边 ---- */
.sw[aria-checked="true"]::before,
.sw:has(input:checked)::before {
  background: var(--accent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent-fg) 28%, transparent);
}
.sw[aria-checked="true"]::after,
label.sw:has(input:checked)::after {
  transform: translateX(12px);
  background: var(--accent-fg);
  box-shadow: 0 1px 2px color-mix(in srgb, var(--accent-fg) 30%, transparent);
}
`
