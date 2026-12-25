/**
 * 外壳响应式样式（Phase 1）。
 *
 * 分档只认 `.app` 自己的宽度，由 shell.tsx 的 ResizeObserver 写到 `data-w` 上：
 *
 *   wide    >= 1040px  经典三栏：左 .rail + 中 .list + 右 .main
 *   mid     820–1039px 中窄：无左竖栏，顶部双行（工具栏 + 功能页 Tab）
 *   narrow  600–819px  与 mid 同一套「中窄」布局（保留枚举只为兼容 data-w 历史值）
 *   phone   < 600px    单顶栏 + 左侧滑出抽屉；底栏彻底废除
 *
 * design-css.ts 是设计稿的生成产物（不能手改），里面还留着按「浏览器窗口宽度」
 * 判断的 @media（1180 的 60/224 列宽、640 的 .rail position:fixed 与 .dock）。
 * 本文件末尾用 `.app[data-w]` 的更高特异性把它们压掉，布局 100% 由插件自身
 * 宽度决定，不受宿主窗口外框影响。
 *
 * 所有选择器都以 `.app` 开头，不会漏到宿主页面。
 */
export const RESPONSIVE_CSS = `
/* ============================================================
   0. 宽档：锁死经典三栏
   ============================================================ */
.app[data-w="wide"]{
  display:grid;
  grid-template-columns:var(--rail-w) var(--list-w) minmax(0,1fr);
  grid-template-rows:minmax(0,1fr);
  height:100%;
  padding-bottom:0;
}
.app-wide.app[data-w="wide"]{grid-template-columns:var(--rail-w) minmax(0,1fr)}
/* 把 @media(max-width:1180px) 对侧栏的「图标条」化改回完整侧栏 */
.app[data-w="wide"] .rail{padding:var(--s3) var(--s2);align-items:stretch;position:static}
.app[data-w="wide"] .rail-brand{
  flex-direction:row;align-items:center;width:auto;gap:var(--s2);
  padding:var(--s1) var(--s2) var(--s5);
}
.app[data-w="wide"] .rail-logo{width:26px;height:26px;border-radius:var(--r-md)}
.app[data-w="wide"] .rail-name{display:block}
.app[data-w="wide"] .rail-ver{
  display:inline-flex;justify-content:flex-start;min-height:24px;gap:3px;color:var(--faint);
}
.app[data-w="wide"] .rail-ver svg{width:10px;height:10px}
.app[data-w="wide"] .rail-item{
  justify-content:flex-start;width:100%;height:auto;min-height:0;margin:0;padding:7px var(--s2);
}
.app[data-w="wide"] .rail-item > span:not(.sw){display:inline}
.app[data-w="wide"] .rail-item > span.sw{display:grid}
.app[data-w="wide"] .rail-item .badge{display:inline-flex}
.app[data-w="wide"] .rail-item svg{width:15px;height:15px}
.app[data-w="wide"] .rail-item[aria-current="page"]::before{left:-8px}

/* ============================================================
   1. 中窄（mid / narrow）：顶栏双行，无左竖栏
   ============================================================ */
.app[data-w="mid"],.app[data-w="narrow"]{
  display:flex;flex-direction:column;
  overflow:hidden;
  grid-template-columns:none;grid-template-rows:none;
  height:100%;min-height:0;padding-bottom:0;
}
.app[data-w="mid"] .rail,.app[data-w="narrow"] .rail{display:none;position:static}
/* 渠道列表变成顶栏下方的一条横滑胶囊条 */
.app[data-w="mid"] .list,.app[data-w="narrow"] .list{
  flex:0 0 auto;border-right:0;border-bottom:1px solid var(--line);
  background:var(--surface);min-width:0;overflow:hidden;
}
.app[data-w="mid"] .list-head,.app[data-w="narrow"] .list-head{
  flex-direction:row;align-items:center;gap:var(--s3);
  padding:var(--s2) var(--s3);min-width:0;
}
.app[data-w="mid"] .list-title,.app[data-w="narrow"] .list-title{white-space:nowrap;flex:0 0 auto}
.app[data-w="mid"] .list-stats,.app[data-w="narrow"] .list-stats{
  flex:1 1 auto;max-width:none;min-width:0;
}
.app[data-w="mid"] .ls,.app[data-w="narrow"] .ls{padding:2px var(--s2)}
.app[data-w="mid"] .ls-v,.app[data-w="narrow"] .ls-v{font-size:13px}
.app[data-w="mid"] .list-scroll,.app[data-w="narrow"] .list-scroll{
  display:flex;flex-direction:row;align-items:center;gap:6px;
  padding:0 var(--s3) var(--s2);
  overflow-x:auto;overflow-y:hidden;
  scrollbar-width:none;overscroll-behavior-x:contain;
}
.app[data-w="mid"] .list-scroll::-webkit-scrollbar,
.app[data-w="narrow"] .list-scroll::-webkit-scrollbar{display:none}
.app[data-w="mid"] .list-group,.app[data-w="narrow"] .list-group{display:none}
.app[data-w="mid"] .ch,.app[data-w="narrow"] .ch{
  flex:0 0 auto;width:auto;max-width:220px;padding:5px 10px;min-height:30px;
  border:1px solid var(--line-2);border-radius:var(--r-pill);
  background:var(--surface);display:inline-flex;align-items:center;gap:6px;
}
.app[data-w="mid"] .ch-mark,.app[data-w="narrow"] .ch-mark{width:16px;height:16px;flex-basis:16px;flex-shrink:0}
.app[data-w="mid"] .ch-name,.app[data-w="narrow"] .ch-name{
  font-size:var(--fs-xs);flex:1 1 auto;min-width:0;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.app[data-w="mid"] .ch-n,.app[data-w="narrow"] .ch-n{font-size:var(--fs-xs);flex:0 0 auto;margin-left:2px}
/* 主内容拿回整宽，自己滚自己的 */
.app[data-w="mid"] .main,.app[data-w="narrow"] .main{
  flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;
}
.app[data-w="mid"] .mhead,.app[data-w="narrow"] .mhead{padding:var(--s4) var(--s4) var(--s3);margin-bottom:var(--s2)}
.app[data-w="mid"] .mbody,.app[data-w="narrow"] .mbody{padding:0 var(--s4) var(--s5);gap:var(--s4)}
.app[data-w="mid"] .kpis,.app[data-w="narrow"] .kpis,
.app[data-w="mid"] .summary,.app[data-w="narrow"] .summary{grid-template-columns:repeat(2,minmax(0,1fr)) !important}
.app[data-w="mid"] .accts,.app[data-w="narrow"] .accts{grid-template-columns:repeat(auto-fill,minmax(240px,1fr))}
.app[data-w="mid"] .policies,.app[data-w="narrow"] .policies{grid-template-columns:repeat(auto-fit,minmax(220px,1fr))}
.app[data-w="mid"] .seg,.app[data-w="narrow"] .seg{flex-wrap:wrap}
.app[data-w="mid"] .sec-actions,.app[data-w="narrow"] .sec-actions{margin-left:0;width:100%}
.app[data-w="mid"] .vendors,.app[data-w="narrow"] .vendors{grid-template-columns:minmax(0,1fr)}

/* ============================================================
   2. 手机（<600）：单顶栏 + 左侧抽屉；没有底栏
   ============================================================ */
.app[data-w="phone"]{
  display:flex;flex-direction:column;
  overflow:hidden;
  grid-template-columns:none;grid-template-rows:none;
  height:100%;min-height:0;padding-bottom:0;
}
.app[data-w="phone"] .rail{display:none;position:static}
.app[data-w="phone"] .list{
  flex:0 0 auto;border-right:0;border-bottom:1px solid var(--line);
  background:var(--surface);min-width:0;overflow:hidden;
}
.app[data-w="phone"] .list-head{
  flex-direction:row;align-items:center;gap:var(--s2);
  padding:var(--s2) var(--s3);min-width:0;overflow-x:auto;
}
.app[data-w="phone"] .list-title{font-size:var(--fs-md);white-space:nowrap}
.app[data-w="phone"] .list-stats{flex:0 0 auto;min-width:0}
.app[data-w="phone"] .ls{padding:2px var(--s2)}
.app[data-w="phone"] .ls-v{font-size:12px}
.app[data-w="phone"] .list-scroll{
  display:flex;flex-direction:row;align-items:center;gap:6px;
  padding:0 var(--s3) var(--s2);
  overflow-x:auto;overflow-y:hidden;
  scrollbar-width:none;overscroll-behavior-x:contain;
}
.app[data-w="phone"] .list-scroll::-webkit-scrollbar{display:none}
.app[data-w="phone"] .list-group{display:none}
.app[data-w="phone"] .ch{
  flex:0 0 auto;width:auto;max-width:180px;padding:5px 10px;min-height:30px;
  border:1px solid var(--line-2);border-radius:var(--r-pill);
  background:var(--surface);display:inline-flex;align-items:center;gap:6px;
}
.app[data-w="phone"] .ch-mark{width:16px;height:16px;flex-basis:16px;flex-shrink:0}
.app[data-w="phone"] .ch-name{
  font-size:var(--fs-xs);flex:1 1 auto;min-width:0;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.app[data-w="phone"] .ch-n{font-size:var(--fs-xs);flex:0 0 auto;margin-left:2px}
/* 主滚动区：底部留安全区，所有内容滑到底都能完整露出 */
.app[data-w="phone"] .main{
  flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;
  -webkit-overflow-scrolling:touch;
  padding-bottom:max(16px, env(safe-area-inset-bottom,0px));
}
.app[data-w="phone"] .mhead{
  padding:var(--s3);gap:var(--s2);
  flex-wrap:wrap;flex-direction:column;align-items:stretch;
}
.app[data-w="phone"] .mhead-title{flex-direction:column;align-items:flex-start;gap:2px}
.app[data-w="phone"] .mhead-name{font-size:var(--fs-lg);line-height:1.25}
.app[data-w="phone"] .mhead-org{font-size:var(--fs-xs);line-height:1.3}
.app[data-w="phone"] .mhead-actions{width:100%;flex-wrap:wrap}
.app[data-w="phone"] .mhead-actions .btn{flex:1 1 auto;justify-content:center;min-width:0}
.app[data-w="phone"] .mbody{padding:var(--s3) var(--s3) var(--s5);gap:var(--s4)}
.app[data-w="phone"] .kpis,.app[data-w="phone"] .summary{grid-template-columns:repeat(2,minmax(0,1fr)) !important}
.app[data-w="phone"] .accts{grid-template-columns:minmax(0,1fr)}
.app[data-w="phone"] .policies{grid-template-columns:minmax(0,1fr)}
.app[data-w="phone"] .seg{flex-wrap:wrap}
.app[data-w="phone"] .sec-actions{margin-left:0;width:100%}
.app[data-w="phone"] .vendors{grid-template-columns:minmax(0,1fr)}

/* ============================================================
   3. 顶栏（中窄 + 手机共用）
   ============================================================ */
.app .dsm-xdpool-topbar{
  flex:0 0 auto;display:flex;flex-direction:column;
  min-width:0;position:relative;z-index:40;
  background:var(--surface);border-bottom:1px solid var(--line);
  /* 顶栏自身作为尺寸容器：<440px 时把模式文案换成 Local / Magpie 短版 */
  container-type:inline-size;container-name:xdpool-topbar;
}
.app .dsm-xdpool-topbar-row{
  display:flex;align-items:center;gap:8px;
  height:44px;min-height:44px;padding:0 10px;min-width:0;
}
.app .dsm-xdpool-topbrand{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;min-width:0}
.app .dsm-xdpool-toplogo{
  width:20px;height:20px;flex:0 0 20px;border-radius:6px;
  background-color:var(--accent);
  -webkit-mask-size:contain;mask-size:contain;
  -webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;
  -webkit-mask-position:center;mask-position:center;
}
.app .dsm-xdpool-topver{
  display:inline-flex;align-items:center;gap:4px;
  border:0;background:transparent;padding:0 2px;min-height:24px;
  color:var(--faint);font-size:11px;font-variant-numeric:tabular-nums;
  white-space:nowrap;
}
.app .dsm-xdpool-topver:hover{color:var(--accent)}
.app .dsm-xdpool-topdot{width:6px;height:6px;border-radius:50%;background:var(--accent);flex:0 0 auto}
.app .dsm-xdpool-topmode{display:flex;align-items:center;min-width:0;flex:0 1 auto}
.app .dsm-xdpool-topbar-actions{
  margin-left:auto;display:inline-flex;align-items:center;gap:4px;flex:0 0 auto;
}
.app .dsm-xdpool-topbtn{
  display:inline-grid;place-items:center;
  width:32px;height:32px;padding:0;
  border:0;border-radius:8px;background:transparent;
  color:var(--muted);font-size:16px;line-height:1;
}
.app .dsm-xdpool-topbtn:hover{background:var(--surface-2);color:var(--text)}
.app .dsm-xdpool-topbtn svg{width:16px;height:16px}

/* 模式切换胶囊：把 MagpieAwareCard 传来的 .mp-rail-mode 压成单行，绝不裁字 */
.app .dsm-xdpool-topbar .mp-rail-mode{
  margin:0;padding:0;border:0;background:transparent;
  flex-direction:row;gap:0;min-width:0;
}
.app .dsm-xdpool-topbar .mp-rail-mode-label{display:none}
.app .dsm-xdpool-topbar .mp-rail-mode .mp-mode-seg{
  width:auto;display:inline-flex;padding:2px;gap:2px;
}
.app .dsm-xdpool-topbar .mp-mode-seg{
  width:auto;display:inline-flex;padding:2px;gap:2px;flex:0 0 auto;
}
.app .dsm-xdpool-topbar .mp-rail-mode .mp-mode-btn{
  padding:3px 8px;font-size:11px;white-space:nowrap;
}
.app .dsm-xdpool-topbar .mp-mode-btn{
  padding:3px 8px;font-size:11px;white-space:nowrap;
  min-width:0;max-width:100%;
}
.app .mp-mode-name{display:inline-flex;align-items:baseline;min-width:0}
.app .mp-mode-name-short{display:none}
/*
  窄顶栏换短名（Local / Magpie）。手机档顶栏恒窄于 600，所以阈值直接取 599：
  一进手机档就只显示 Local / Magpie，不会出现「长名被隐藏、短名又被压住」的空胶囊。

  这两条必须带 .app：上一行 .app .mp-mode-name-short{display:none} 是 (0,2,0)，
  裸的 .mp-mode-name-short 只有 (0,1,0) —— 以前容器一窄，长名被这条 @container
  隐藏、短名又被上面的 display:none 压住，两个都不显示，模式切换就只剩一颗
  绿点的灰胶囊，看上去像一块不明所以的圆角色块。
*/
@container xdpool-topbar (max-width: 599px){
  .app .mp-mode-name-full{display:none}
  .app .mp-mode-name-short{display:inline}
}
.app .dsm-xdpool-topbar .mp-rail-mode-err{
  position:absolute;top:44px;left:10px;right:10px;z-index:70;
  font-size:10.5px;padding:4px 7px;
}

/* 第二行：7 个功能页，横向单行、可滑、无原生粗滚动条 */
.app .dsm-xdpool-topnav{
  display:flex;align-items:stretch;gap:2px;
  height:40px;min-height:40px;padding:0 8px;
  overflow-x:auto;overflow-y:hidden;
  scrollbar-width:none;overscroll-behavior-x:contain;scroll-behavior:smooth;
  border-top:1px solid var(--line);
}
.app .dsm-xdpool-topnav::-webkit-scrollbar{display:none}
.app .dsm-xdpool-topnav-item{
  position:relative;flex:0 0 auto;
  display:inline-flex;align-items:center;justify-content:center;
  padding:0 10px;border:0;border-radius:6px 6px 0 0;
  background:transparent;color:var(--muted);
  font-size:12px;white-space:nowrap;text-decoration:none;box-sizing:border-box;
}
.app .dsm-xdpool-topnav-item:hover{color:var(--text)}
.app .dsm-xdpool-topnav-item[aria-current="page"]{
  background:var(--surface-2);color:var(--text);font-weight:600;
}
.app .dsm-xdpool-topnav-item[aria-current="page"]::after{
  content:'';position:absolute;left:8px;right:8px;bottom:0;
  height:2px;border-radius:2px;background:var(--accent);
}

/* 手机顶栏：☰ + 当前页标题 */
/*
  这一行必须自己撑满顶栏。

  手机顶栏是 row 方向（.dsm-xdpool-topbar-phone），行原来是 flex 子项且没有
  flex/width，宽度就退成内容宽度（实测 126.9px / 520 宽时 236.5px），于是
  .dsm-xdpool-topbar-actions 的 margin-left:auto 没有余量可用，模式胶囊
  只能紧贴标题，挤占「≡ 账号池」那一行。
*/
.app[data-w="phone"] .dsm-xdpool-topbar-row{
  flex:1 1 auto;width:100%;min-width:0;
  height:44px;min-height:44px;padding:0 6px;gap:4px;
}
.app[data-w="phone"] .dsm-xdpool-topbar-phone{flex-direction:row;align-items:center}
.app[data-w="phone"] .dsm-xdpool-topbar-row{padding-right:4px}
.app[data-w="phone"] .dsm-xdpool-topbar-actions{gap:2px;flex:0 0 auto;min-width:0;margin-left:auto}
.app[data-w="phone"] .dsm-xdpool-menubtn{flex:1 1 auto;min-width:0}
/*
  模式胶囊在手机档收到 24px 高：轨道 1px 内边距 + 按钮 20px，字号 10.5px，
  名字超长时省略而不是把顶栏撑开。
*/
.app[data-w="phone"] .dsm-xdpool-topbar .mp-mode-seg{
  padding:1px;gap:1px;max-width:100%;min-width:0;flex:0 1 auto;
}
.app[data-w="phone"] .dsm-xdpool-topbar .mp-mode-btn{
  padding:2px 6px;font-size:10.5px;gap:4px;height:20px;
  min-width:0;max-width:100%;box-sizing:border-box;
}
.app[data-w="phone"] .dsm-xdpool-topbar .mp-mode-name{
  min-width:0;max-width:5.4em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.app .dsm-xdpool-menubtn{
  display:inline-flex;align-items:center;gap:6px;
  min-width:0;flex:1 1 auto;height:36px;padding:0 4px;
  border:0;border-radius:8px;background:transparent;
  color:var(--text);font-size:14px;font-weight:600;text-align:left;
}
.app .dsm-xdpool-menubtn:hover{background:var(--surface-2)}
.app .dsm-xdpool-menubtn-glyph{font-size:16px;line-height:1;color:var(--muted);flex:0 0 auto}
.app .dsm-xdpool-phone-title{
  min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}

/* ============================================================
   4. 手机抽屉（Overlay Drawer）
   ============================================================ */
.app .dsm-xdpool-drawer-mask{
  position:absolute;inset:0;z-index:120;
  background:rgba(0,0,0,.48);
  animation:dsm-xdpool-mask-in .16s ease-out both;
}
.app .dsm-xdpool-drawer{
  position:absolute;top:0;left:0;bottom:0;z-index:121;
  width:min(84vw,300px);
  display:flex;flex-direction:column;
  /*
    抽屉必须有实底：它盖在页面内容上，背景一旦算成透明，正文就会和导航叠在一起。

    以前这里只有 background:var(--bg) 一条。宿主（dsh-go 网页版）没把主题变量
    解析到这个元素上时，这条声明属于「无效值」，浏览器直接丢弃 —— 实测把 --bg
    置为非法值后计算背景是 rgba(0,0,0,0)，正是用户看到的透明侧栏。

    现在先铺一层不透明底色，再用主题色盖一层渐变。底色不写死成深色，而是取
    当前主题的 --surface：护眼绿与亮色主题下是白面，暗色与跟随宿主下是卡片面，
    因此 --bg 缺失时既不会透字，也不会在浅色主题里冒出「一块黑底」。
  */
  background-color:var(--surface,#171a20);
  background-image:linear-gradient(var(--bg,var(--surface,#171a20)),var(--bg,var(--surface,#171a20)));
  border-right:1px solid var(--line-2, rgba(255,255,255,.18));
  box-shadow:var(--sh-lg);
  animation:dsm-xdpool-drawer-in .18s ease-out both;
}
@keyframes dsm-xdpool-mask-in{from{opacity:0}to{opacity:1}}
@keyframes dsm-xdpool-drawer-in{from{transform:translateX(-100%)}to{transform:none}}
.app .dsm-xdpool-drawer-head{
  flex:0 0 auto;display:flex;align-items:center;gap:8px;
  padding:14px 12px;border-bottom:1px solid var(--line);
}
.app .dsm-xdpool-drawer-title{display:flex;flex-direction:column;min-width:0;flex:1 1 auto}
.app .dsm-xdpool-drawer-name{
  font-size:14px;font-weight:600;color:var(--text);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.app .dsm-xdpool-drawer-ver{font-size:11px;color:var(--faint);font-variant-numeric:tabular-nums}
.app .dsm-xdpool-drawer-nav{
  flex:1 1 auto;min-height:0;overflow-y:auto;
  display:flex;flex-direction:column;gap:2px;padding:8px;
}
.app .dsm-xdpool-drawer-item{
  display:flex;align-items:center;gap:10px;width:100%;min-height:42px;
  padding:0 10px;border:0;border-radius:8px;background:transparent;
  color:var(--muted);font-size:13px;text-align:left;text-decoration:none;box-sizing:border-box;
}
.app .dsm-xdpool-drawer-item:hover{background:var(--surface-2);color:var(--text)}
.app .dsm-xdpool-drawer-item[aria-current="page"]{
  background:var(--surface-2);color:var(--text);font-weight:600;
}
.app .dsm-xdpool-drawer-item svg{width:16px;height:16px;flex:0 0 16px}
.app .dsm-xdpool-drawer-foot{
  flex:0 0 auto;display:flex;flex-direction:column;gap:1px;
  padding:8px 8px max(8px, env(safe-area-inset-bottom,0px));
  border-top:1px solid var(--line);
}
/*
  抽屉 / 更多浮层里的 rail-item 是竖排列表。
  必须把 @media(max-width:1180px) 里「只留图标」的那几条压回来：那个媒体查询
  按窗口宽度生效，手机/设置弹窗的窗口几乎永远小于 1180，会把开关和文字全藏掉。
*/
.app .dsm-xdpool-drawer-foot .rail-item,
.app .dsm-xdpool-more-switches .rail-item{
  width:100%;font-size:var(--fs-xs);padding:8px 10px;
  justify-content:flex-start;height:auto;min-height:0;margin:0;
}
.app .dsm-xdpool-drawer-foot .rail-item > span:not(.sw),
.app .dsm-xdpool-more-switches .rail-item > span:not(.sw){display:inline}
.app .dsm-xdpool-drawer-foot .rail-item > span.sw,
.app .dsm-xdpool-more-switches .rail-item > span.sw{display:grid}

/* ============================================================
   5. 「更多」浮层（中窄档）
   ============================================================ */
.app .dsm-xdpool-more{padding:8px;gap:2px;min-width:200px}
.app .dsm-xdpool-more-item{
  display:flex;align-items:center;gap:8px;width:100%;min-height:34px;
  padding:0 10px;border:0;border-radius:6px;background:transparent;
  color:var(--text);font-size:12px;text-align:left;text-decoration:none;
}
.app .dsm-xdpool-more-item:hover{background:var(--surface-3)}
.app .dsm-xdpool-more-note{margin-left:auto;color:var(--faint);font-size:11px;font-variant-numeric:tabular-nums}
.app .dsm-xdpool-more-sep{height:1px;background:var(--line);margin:6px 4px;flex:0 0 auto}
.app .dsm-xdpool-more-switches{display:flex;flex-direction:column;gap:1px}

/* ============================================================
   6. 渠道选中态：任何档位都不许出现灰字压底
   ------------------------------------------------------------
   design-css.ts:484 的 .ch[data-bound="false"] .ch-name 会给子元素
   直接上 --faint；这里用更高特异性（.app + aria-current + 子元素）
   把选中态的前景色锁死，窄档/手机档的 --accent 底配 --accent-ink。
   ============================================================ */
.app .ch[aria-current="true"]{color:var(--text)}
.app .ch[aria-current="true"] .ch-name,
.app .ch[aria-current="true"] .ch-n,
.app .ch[aria-current="true"] .ch-mark{color:var(--text);opacity:1}
.app .ch[aria-current="true"] .ch-mark{filter:none}
.app[data-w="mid"] .ch[aria-current="true"],
.app[data-w="narrow"] .ch[aria-current="true"],
.app[data-w="phone"] .ch[aria-current="true"]{
  border-color:transparent;background:var(--accent);color:var(--accent-ink);
}
.app[data-w="mid"] .ch[aria-current="true"] .ch-name,
.app[data-w="narrow"] .ch[aria-current="true"] .ch-name,
.app[data-w="phone"] .ch[aria-current="true"] .ch-name,
.app[data-w="mid"] .ch[aria-current="true"] .ch-n,
.app[data-w="narrow"] .ch[aria-current="true"] .ch-n,
.app[data-w="phone"] .ch[aria-current="true"] .ch-n{
  color:var(--accent-ink);opacity:1;
}
.app[data-w="mid"] .ch[aria-current="true"] .ch-mark,
.app[data-w="narrow"] .ch[aria-current="true"] .ch-mark,
.app[data-w="phone"] .ch[aria-current="true"] .ch-mark{opacity:1}

/* ============================================================
   7. 分组标题：任何情况下都不许逐字竖排
   ============================================================ */
.app .list-group{white-space:nowrap;flex-shrink:0;flex-wrap:nowrap}
.app .list-group .list-group-n{flex:0 0 auto;white-space:nowrap}

/* 横滑条统一藏原生滚动条（中窄与手机已在上面各自声明，这里再兜底一次） */
.app[data-w="mid"] .list-scroll,.app[data-w="narrow"] .list-scroll,.app[data-w="phone"] .list-scroll{
  scrollbar-width:none;
}
.app[data-w="mid"] .list-scroll::-webkit-scrollbar,
.app[data-w="narrow"] .list-scroll::-webkit-scrollbar,
.app[data-w="phone"] .list-scroll::-webkit-scrollbar{display:none}

/* ============================================================
   8. 显式压掉 design-css.ts 遗留的 viewport @media
   ------------------------------------------------------------
   同一断点、更高特异性。以后就算 design-css.ts 重新抽取，这几条仍然说话。
   ============================================================ */
@media (max-width:1180px){
  .app[data-w="wide"]{grid-template-columns:var(--rail-w) var(--list-w) minmax(0,1fr)}
  .app-wide.app[data-w="wide"]{grid-template-columns:var(--rail-w) minmax(0,1fr)}
  .app[data-w="mid"],.app[data-w="narrow"],.app[data-w="phone"]{
    grid-template-columns:none;grid-template-rows:none;
  }
}
@media (max-width:640px){
  .app[data-w="wide"],
  .app[data-w="mid"],
  .app[data-w="narrow"],
  .app[data-w="phone"]{height:100%;padding-bottom:0}
  .app[data-w="mid"],.app[data-w="narrow"],.app[data-w="phone"]{
    grid-template-columns:none;grid-template-rows:none;
  }
  /* 遗留的 .rail{position:fixed} 与 .dock 底栏在这里被中和：新外壳不渲染它们 */
  .app[data-w="wide"] .rail{position:static;padding:var(--s3) var(--s2);align-items:stretch}
  .app[data-w="mid"] .rail,.app[data-w="narrow"] .rail,.app[data-w="phone"] .rail{
    display:none;position:static;
  }
  .app[data-w="mid"] .dock,.app[data-w="narrow"] .dock,
  .app[data-w="phone"] .dock,.app[data-w="wide"] .dock{display:none}
}

/* ============================================================
   9. 内嵌 xd API 浏览器页（填充右侧主内容区）
   ============================================================ */
.app .xdapi-stage{overflow:hidden;height:100%;background:var(--bg)}
.app .xdapi-stage[data-hidden="true"]{display:none}
.app .xdapi-bar{
  display:flex;align-items:center;gap:6px;height:38px;padding:0 10px;
  flex:0 0 auto;border-bottom:1px solid var(--line);background:var(--bg);
}
.app .xdapi-btn{
  display:inline-flex;align-items:center;justify-content:center;gap:4px;
  height:26px;min-width:26px;padding:0 8px;border:1px solid transparent;
  border-radius:var(--r-sm);background:transparent;color:var(--muted);
  font-size:var(--fs-xs);text-decoration:none;cursor:pointer;white-space:nowrap;
  transition:background var(--t-fast) var(--ease),color var(--t-fast) var(--ease);
}
.app .xdapi-btn:hover:not(:disabled){background:var(--surface);color:var(--text)}
.app .xdapi-btn:disabled{opacity:.35;cursor:default}
.app .xdapi-ext{border-color:var(--line)}
.app .xdapi-url{
  flex:1 1 auto;min-width:0;height:26px;padding:0 10px;display:flex;
  align-items:center;gap:6px;border-radius:var(--r-sm);border:1px solid var(--line);
  background:var(--surface);color:var(--muted);font-size:var(--fs-xs);
  font-family:var(--mono);overflow:hidden;
}
.app .xdapi-url-text{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;min-width:0}
.app .xdapi-dot{
  width:6px;height:6px;border-radius:50%;flex:none;background:var(--accent);
  animation:xdapi-pulse 1s ease-in-out infinite;
}
@keyframes xdapi-pulse{0%,100%{opacity:.35}50%{opacity:1}}
.app .xdapi-error{
  display:flex;align-items:center;justify-content:space-between;gap:10px;
  padding:6px 12px;flex:0 0 auto;border-bottom:1px solid var(--line);
  background:color-mix(in srgb, var(--danger) 12%, transparent);
  color:var(--text);font-size:var(--fs-xs);
}
.app .xdapi-viewport-wrap{
  position:relative;flex:1 1 auto;display:flex;min-width:0;min-height:0;
  width:100%;height:100%;overflow:hidden;
}
.app .xdapi-viewport{display:flex;flex:1 1 auto;min-width:0;min-height:0;width:100%;height:100%}
.app .xdapi-webview{
  display:flex;flex:1 1 auto;min-width:0;min-height:0;
  width:100%;height:100%;border:0;-webkit-app-region:no-drag;
}
html:has([data-dockkit-pointer]) .app .xdapi-webview{pointer-events:none}
.app .xdapi-overlay,.app .xdapi-fallback{
  position:absolute;inset:0;display:flex;flex-direction:column;
  align-items:center;justify-content:center;gap:12px;padding:24px;
  text-align:center;background:var(--bg);color:var(--text);
}
.app .xdapi-fallback{position:static;flex:1 1 auto}
.app .xdapi-fallback-title{margin:0;font-size:var(--fs-lg);font-weight:600}
.app .xdapi-fallback-desc{margin:0;max-width:440px;color:var(--muted);font-size:var(--fs-sm);line-height:1.6}
`
