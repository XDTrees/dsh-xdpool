# magpie 能力移植规划（分阶段）

> 目标：把 magpie 的**路由组 / 路由策略**、**供应商登录引导与交互**、**凭据获取与浏览器自动化呼出**搬到 dsh-xdpool，
> 且**符合我们自己的 UI 规范**。这份文档是施工图，不是已完成的功能清单。

## 0. 铁律（照 AGENTS.md）

1. **UI 只来自设计稿**：任何新界面先在 `D:\dsh-home\xdpool-design/` 加页面/区块、复用现有类名
   （`.app-wide` / `.rail` / `.main` / `.mhead` / `.mbody` / `.sec` / `.chip` / `.tiny` / `.pop` / `.qr-grid` / `.steps` / `.step` / `.field` / `.input` / `.btn`…），
   再跑 `node scripts/extract-design-css.mjs` 生成 `src/client/design-css.ts`。**绝不手改 design-css.ts**，不新造 `xdp-*` 布局类。
2. `.app` 的直接子元素只能 `nav.rail` / `main.main`（`app-wide` 两栏）或 `nav.rail / aside.list / main.main`（三栏）；
   `display:contents` 容器的子元素会变成 grid item（3.0.4 事故根因）。
3. 每阶段：先设计稿 → 提取 → 组件（只写结构）→ `check_design` 量 1280/390 → 再进下一阶段。
4. 后端先行、UI 跟上：接口与状态逻辑可先落地并有测试，但**不接进界面**直到设计稿通过。

## 1. 参考来源（两个仓库，别搞混）

| 仓库 | 角色 | 关键路径 |
|---|---|---|
| `yetone/magpie`（Go） | 通用登录框架、路由组抽象、保活 | `internal/gui/assets/app.js`（UI 状态机）、`internal/provider/{signin.go,group.go,routing.go,plugin_keepalive.go}`、`internal/routes/{routes.go,strategies.go}`、`internal/gateway/fallback.go`、`internal/proc/browser.go` |
| `iJetLi/dsh-providers-hub`（TS，插件名 magpie） | 具体渠道实现（Accio/MagiCrew/AutoClaw/CodeArts/豆包） | `src/{login.ts,chromium-session.ts,login-preferences.ts,magicrew-browser-login.ts,monkeycode-browser-login.ts,baizhi-browser-login.ts,doubao-cookie.ts}`、`plugin-src/client/{new-account.js,doubao-cookie-modal.js,marvis-login-modal.js,qoder-web-session-modal.js}`、`docs/agent-notes/providers-*.md` |

`yetone/magpie` 内置渠道不含 Accio/MagiCrew/AutoClaw/CodeArts/豆包，那些在实现细节看 iJetLi。

## 2. 现状差距（我们 v3.0.7 缺什么）

| 能力 | 我们现状 | magpie 有、我们要搬 |
|---|---|---|
| 路由组 | `combos` 是扁平模型 id 链，策略只有 fallback/round-robin；无账号级候选、无自动发现 | `group/<id>` 虚拟模型、成员展开到账号候选、15 种可插拔策略（Smart=最早过期先用）、失败换成员、「自动发现→保存即接管」、组内组 |
| 登录引导 | `ChannelsPage.tsx` 三类（pack/window/paste）+ 三步引导 + 10min 超时；失败泛化为「再试一次」 | 状态机 risk/site/method/prompt/key、Callback URL 粘贴 + 端口占用差异化文案、浏览器打不开/弹窗被拦的「Open again/Copy link」、设备码展示、失败原因分流 |
| 浏览器自动化 | 各家 `*browser.ts` 开窗读 cookie/localStorage；依赖 browser-kit | 每次独立 `--user-data-dir`（防串号）、CDP 实时优先 + 磁盘兜底、`taskkill /T` 收进程树、拟人点击、登录态存活探测 |
| 自动开浏览器 | 无开关，行为写死 | 独立文档 `login-preferences.json`、默认开、只有显式 false 关、关时复制链接到剪贴板 |
| 凭据续期 | 主池有 refresh；渠道端（尤其 AutoClaw）缺 | 到期时间 + 提前量、每小时限量错峰、失败指数退避 1→30min、rotating 凭据禁止备份 |
| 登出提醒 | 无 | 失效/将过期桌面通知，点击直达账号编辑页 |

## 3. 分阶段计划

### 阶段 A —— 登录引导与凭据获取（用户痛最直接；先做）
**A1. 设计稿（无功能代码）**
- 在 `xdpool-design/` 扩 `login-start.html` / `login.html` / `group.html`：
  - 登录方式选择卡（复用 `.cards/.card-ch/.ch-*`/`.chip`）
  - Callback URL 粘贴框（复用 `.field/.input/.btn`，新增状态文案区沿用 `.note/.hint/.tiny`）
  - 浏览器打不开的「Open again / Copy link」浮层（复用 `.pop/.pop-head/.pop-close`）
  - 设备码展示 + 复制、失败原因分流区（复用 `.steps/.step/.row/.banner`）
- 跑提取；`check_design` 量 1280/390；确认 `.app-wide` 两栏与三栏都不破坏。

**A2. 后端能力（有测试，先不接 UI）**
- `src/login-preferences.ts`：读写 `<DSH_HOME>/.xdpool/login-preferences.json`，默认开、显式 false 才关（抄 iJetLi `login-preferences.ts`）。
- `src/manual-callback.ts`：Callback URL 校验（host ∈ loopback、port/path/state 精确匹配、code 提取、claim 闸门防浏览器与粘贴重复兑换），抄 `signin.go:pastedCallback` + `parseManualCallbackUrl` 错误码文案。新增路由 `POST /plugins/dsh-xdpool/<channel>/callback`（按 `API.md` 约定：originTrusted + 明确 channel + body 校验）。
- `src/browser-session.ts`：独立 `--user-data-dir`（每次不同）、CDP 实时读 localStorage/cookie + 磁盘 leveldb 兜底、error 监听、`taskkill /T`、只清 6h 以上遗留目录（抄 iJetLi `chromium-session.ts`）。保留现有各家 browser 实现的业务差异，只替换底座。
- `src/credential-keepalive.ts`：到期提前量、每小时限量错峰、失败指数退避；rotating 凭据不进备份（抄 `plugin_keepalive.go`）。接进现有 scheduler 的 60s tick 或独立 timer。

**A3. UI 接线（设计稿通过后）**
- `ChannelsPage.tsx` 增：自动开浏览器开关（读 A2 偏好）、登录方式选择（站点/区域/验证码/粘贴）、Callback 粘贴框、失败原因分流、设备码复制。
- 文案与状态机照 magpie；布局类名全用设计稿里的。

**A4. 逐渠道落地**：Accio（cn/global 预选）、MagiCrew（本机导入/网页/手机号三路）、AutoClaw（本机导入/短信）、CodeArts（PKCE+DPoP+手动回调）、豆包（四步 Cookie 引导 + HttpOnly 警告）、Marvis（QQ/WX/导入）、Qoder（网页会话 Cookie）。

### 阶段 B —— 路由组 / 路由策略
**B1. 设计稿**：扩 `routing.html` / `group.html`：组卡（策略标签/成员摘要/自动发现小字）、内联编辑器（成员行 = 开关+拖拽手柄+图标+能力 chips+测试+上移下移+移除）、加模型多选 picker、策略下拉。全用现有 `.sec/.chip/.tiny/.pop/.field` 等。

**B2. 数据层**：`aggregate.json` 增加 `groups: Group[]`（`id/name/note/members/routing/off/pick/disabled/seen/hidden/auto`）。成员语法 `provider/model[:effort][#account]` / `group/<id>`；严格校验环、全 off。自动组不落盘、保存即接管（Seen/Hidden 语义）。

**B3. 纯策略层**：`src/group-routing.ts`，照 `routes.Strategy{Order([]Seat),By*}` + `Apply` fail-open；先实现 Smart（最早过期先用）、Ordered、FreeExpiring、Cheapest、Weighted；`By*` 懒计算。`src/aggregate.ts`/`combos.ts` 保持兼容，作为组的特例。

**B4. 计划层 / 网关**：`src/group-plan.ts` 把成员展开成账号级候选，order 按成员序+各自 provider 序、其他按一个池整体排序；失败换成员（复用现有 429/401 分类）、耐心窗口 replan、首 token 超时切换。`shim.ts` 的 model 解析识别 `group/<id>`。

**B5. UI 接线**：`RoutingPage.tsx` + 新 `GroupEditor`；策略标签快捷保存、成员行拖拽、加模型 picker、自动发现全局开关。

### 阶段 C —— 收尾
- #223 AutoClaw 续期（B/A2 的 keepalive 底座就绪后）：对照 iJetLi `refresh.ts` 核实刷新端点，改多账号选号。
- #215 codearts 图片：`pack.js` 带 `[xdpool-local] #215` 标记补 readImage + 图片收集，跑全套测试。
- #233 relay stream：结构性重构单独一轮（把 send 延迟到 body 收完、重算 content-length），重测 relay 契约。
- #220 status 串行：缓存层 + 后台去重刷新，改测试前提，单独一轮。

## 4. 每阶段验收

- `node scripts/extract-design-css.mjs` 后 `check_design` 量 1280/390，无重叠/溢出/截断。
- `pnpm test` 全绿（当前基线 162 文件 / 1757 用例）。
- `pnpm typecheck` 宿主侧无新增错误。
- 不碰 `lib/` 产物以外的发布流程；**每阶段结束都不发版**，由用户实测确认后再决定。

## 5. 当前状态

- **阶段 A1 设计稿已完成**（2026-12-01）：
  - 新增 3 屏：`xdpool-design/login-method.html`（登录方式选择：浏览器/粘贴回调/API Key + 区域选择）、
    `login-callback.html`（回调地址粘贴 + 本机回环校验说明 + 端口占用提示）、
    `login-error.html`（失败分流 + 三步可操作提示）。
  - `login-start.html` 保持原样（浏览器开窗三步引导）；`theme-light.css` 与插件 `theme-css.ts`
    的 `--warn` 同步压暗到 `#755309`（混色后对比度 ≥4.5:1）。
  - `check_design` 三屏 × 1280/390 全通过（无重叠/溢出/对比度/点击区问题，跳转全通）。
  - `node scripts/extract-design-css.mjs` 重跑后 **design-css.ts 零差异** —— 新页面样式没有污染插件 bundle，
    现有 UI 完全不变。新增页面自带的 `<style>` 仅用于设计稿预览（卡片样式与 login.html 同值）。
- **阶段 A2 后端能力已完成（纯库，未接 UI/路由）**（2026-12-01）：
  - `src/login-preferences.ts`：自动开浏览器开关，默认开、只有显式 `false` 关，
    独立文档 `login-preferences.json` + 进程缓存 + 原子写（5 个测试）。
  - `src/manual-callback.ts`：回调 URL 校验（loopback / path / port / state 精确匹配）+ `CallbackClaim`
    一次性闸门（浏览器与粘贴竞速，先到先得）+ 9 种可操作错误文案（5 个测试）。
  - `src/credential-keepalive.ts`：`CredentialKeepalive` 保活调度器（提前量 / 每小时错峰额度 /
    失败 1→2→4…→30min 指数退避），由外部 tick 驱动，不自建定时器（6 个测试）。
  - A2-3 browser-session 复用现有 `src/browser-login.ts`（已有 launchLoginBrowser / waitForCredential /
    readBrowserCookies / openInDefaultBrowser 全套），**未重复造轮子**。
  - 这些模块已编译进 bundle 但**没有任何调用点**，对运行时零影响；路由在 A3 接。
  - 全量测试 165 文件 / 1773 用例全绿，构建成功。
- **阶段 A3 首批接线已完成（零 DOM 改动）**（2026-12-01）：
  - `src/client/ChannelsPage.tsx` 的 `submitPaste` 接入 `checkManualCallback` + `callbackReasonText`：
    当用户误把 OAuth 回调地址粘进凭据框时，给出设计稿 `login-callback.html` 里那套可操作文案
    （非本机地址 / 缺授权码 / 端口提示等），而不是拿去当 token 撞一句看不懂的错。
    真正的 claim 一次性闸门在后端 `manual-callback.ts`，A4 逐渠道接兑换端点时用。
  - **没有改任何 DOM 结构 / phase / 类名**，只换了失败提示文本 —— 现有登录流程与界面零变化。
  - client typecheck 通过，bundle 中 `node:` 依赖为 0（manual-callback 是纯 TS），全量测试 165/1773 全绿。
- **A4 自动开浏览器开关已闭环**（2026-12-01）：
  - 新增 `GET/POST /plugins/dsh-xdpool/login-preferences` 路由（读/写开关，同源校验，1 个测试）。
  - `ChannelsPage.tsx` 的 **pack 渠道**登录在开窗前读偏好：关时不自动 `window.open`，
    引导页改说「请手动打开登录页」+「打开登录页」按钮（复用已有的 `loginUrl` 按钮，零 DOM 结构变化）。
    **只对 pack 渠道生效** —— 插件自开 Chromium 的渠道（doubao/marvis/astudio/monkeycode/baizhi/magicrew）
    必须开窗口读 cookie/localStorage，关掉会让登录无法工作，故刻意不应用该开关。
  - 全量测试 165 文件 / 1774 用例全绿，构建部署本机。
- **A4 剩余**（Callback 兑换端点：逐渠道 OAuth receiver + claim 闸门接线）、阶段 C **未开始**。
  Callback 兑换要逐渠道核实 OAuth 回调协议，且需要真实登录流程验证，不适合批量改。
- **阶段 B2/B3 纯逻辑层已完成**（2026-12-01）：
  - `src/group-routing.ts`（纯函数，无 Node 依赖）：
    - 数据模型 `GroupSetting`（id/name/members/strategy/off/pick/enabled/auto/hidden/seen）；
      成员语法 `provider/model[:effort][#account]` 与嵌套 `group:<id>` 的解析（`parseGroupMember`）；
      规范化（去空/去重/类型修正，`normalizeGroup(s)`）；校验（空成员 / 全 off / 嵌套环，`validateGroup`）。
    - 策略层 `Seat` + `applyGroupStrategy`：smart（额度优先，最早续期先用、用尽沉底）、
      ordered、round-robin、cheapest、free-first；非法/抛错 **fail-open 回原序**。
  - 14 条测试；全量 166 文件 / 1788 用例全绿，构建部署本机。
  - **未接入存储（B4 数据层）与网关/UI（B5）** —— 模块已编译进 bundle 但无调用点，零运行时影响。
- **阶段 B4-1 存储层已完成**（2026-12-01）：
  - `src/store.ts`：`AggregateStore.groups` / `AggregateFile.groups` 字段，`normalizeStore` 加载时
    `normalizeGroups`，新增 `saveGroups(raw)` / `groupsOf(store)`（照抄 combos 模式）。
  - `src/data-guard.ts`：`KNOWN_AGGREGATE_FIELDS` 加 `groups` —— 不加的话「删除全部组」会被
    carryUnknown 从磁盘把旧 groups 当未知字段带回（测试抓到的真实 bug）。
  - 5 条测试（保存/读回/空删除/不抹 API key/损坏文件保护）；全量 169 文件 / 1804 用例全绿。
  - 换行符归一为 LF（改动 23+1 行，干净）。
- **阶段 B 已全部完成**（2026-12-01）：
  - **B4-2 目录层**：`src/group-catalog.ts` 的 `buildGroupCatalog` 把每个 group 发布成
    `group:<id>` 虚拟模型行（`ComboModelRow`），成员经 `resolveComboMember` 过滤、能力取交集、
    嵌套组展开一层、off 成员排除；`isGroupId` 识别。
  - **B4-3 网关层**：`isComboId`（combos.ts）扩展认 `group:` 前缀，`AggregateCatalog.refresh`
    把 group 行并入 chainRows —— shim 的 findCombo → serveComboCompletion **无需改动**就接住
    group 模型（成员逐个尝试、失败换下一个、能力交集全部复用）。
  - **B4-4 HTTP 路由**：`GET /plugins/dsh-xdpool/groups` + `POST /groups/save`，
    deps 注入 `groupsDocument/saveGroups`（index.ts 写后 refresh catalog 立刻生效）。
  - **B5 UI**：设计稿 `routing.html` 加「路由组」区块（复用 `.sec/.table/.tr/.pill/.sw/.hint`，
    `check_design` 1280/390 通过、提取后 design-css.ts 零差异）；`RoutingPage.tsx` 加只读
    路由组表格（groups fetch 独立、失败不影响规则表），展示成员可用数/自动发现状态/为何默认关闭。
    **编辑/picker/拖拽是后续轮次**（本轮只解决「看到组与状态」的痛点）。
  - 全量测试 170 文件 / 1812 用例全绿，构建部署本机。
- **A4 Callback 兑换端点（Accio 首渠道）已完成**（2026-12-01）：
  - `src/accio-oauth.ts` 新增 `submitAccioCallback(state, rawUrl)`：用 A2 的 `checkManualCallback`
    校验 loopback/path/port/state，把 code 写进与浏览器回调**同一个 result 槽** ——
    finishAccioOAuth 消费后删 pending，先到先得（claim 闸门，迟到自动作废）。
  - `startAccioOAuth` 入参加 region（存进 pending），`finishAccioOAuth` 返回带 region 的凭据。
  - **真正注册**了此前只是常量的 `POOL_ACCIO_OAUTH_LOGIN_PATH`：
    `GET ?action=start` 起 receiver 返回 authUrl+state；`POST {state,callbackUrl}` 手动存回调；
    `GET ?action=finish&state` 轮询兑换并写凭据。
  - 4 条测试；全量 171 文件 / 1816 用例全绿，构建部署本机。
  - **其它渠道的手动 Callback 兑换未做**（各家用不同 OAuth 协议，需逐渠道核实）；
    Accio 作为首个打通的样板，其余渠道沿用现有粘贴凭据 / 开窗登录路径。

- **实时路由视图（magpie「路由 · 实时」精简版）已完成**（2026-12-01）：
  - `src/routing-trace.ts`：进程内环形缓冲（24 条），记录每次 chain 路由决策
    （model / 谁被跳过及原因 / 最终命中），只留摘要、不携带任何凭据。
  - `src/shim.ts`：serveComboCompletion 的成功与全失败出口写入 trace（原本只写日志）。
  - `GET /plugins/dsh-xdpool/route-trace` 暴露最近 N 条（同源校验）。
  - `CreditDot.tsx` 弹窗（AGENTS.md 划定的例外区）加「最近路由」区，打开时每 5 秒轮询，
    展示最近 3 条：命中成员 + 切换次数/失败类型。用现有 `dotpanel-*` 类名，未碰 `.app` 三列。
  - 这是 magpie 实时视图的**精简版**：没有连线图/配额条/失败倒计时（那些需要厂商 allowance
    数据的完整移植）。字段与传输参考了 magpie `trace.go`（Route/Try/Rest）与
    `GET /api/gateway/trace?after=` 长轮询设计。
  - 2 条测试；全量 172 文件 / 1818 用例全绿，构建部署本机。

## 6. 用户实测反馈后的补充修复（2026-12-01 下午）

- **模型开关后选择器没变化**（根因：卡片走 `settingsScope.set` 写文件，但某些宿主线不发 volatile 事件，
  `applyConfigFromSource` 不被触发）：双管齐下——
  ① `src/index.ts saveSelection`（HTTP /models/save 路径）写盘后立即 `applySelection` + `invalidateCatalog`；
  ② 新增 10s 定时器比对 settings 的 modelSelection 与 catalog 当前 selection，不一致就 apply（覆盖 settingsScope 路径），
  teardown 时 clearInterval，unref 避免拖住进程。
- **免费模型置顶**：`src/badges.ts` 加 `sortFreeFirst`（复用 freeBadgeKind，组内稳定保序），
  应用于 `catalog.visible()`（覆盖 pi-ai 选择器 + discovery）与 `web-status.ts` 的 models section。3 条测试。
- **账号卡「优先用此账号」**：按钮本来就有（`account-card.tsx` 的 onPrefer），把文案从含糊的「优先」改成
  「优先用此账号」/「取消优先」（locales 中英 + 设计稿预览同步）。
- **实时路由连线图（用户点名的 magpie 效果）**：主池多账号 failover 也写 trace —— shim 的 chatCompletions
  成功/全失败出口记录 `WorkBuddy 国内版/国际版 + 账号跳过原因 + 命中账号`；CreditDot 弹窗的「最近路由」
  从两列文字升级成**连线节点**：每个账号一个节点（竖线串联），命中的亮绿，跳过显示失败类型/状态码。
  样式在 credit-dot-css.ts 例外区加 `dotroute-*`（12px 字号，设计稿 credit-route.html 量测通过）。
- 全量测试 172 文件 / 1819 用例全绿，构建部署本机，design-css.ts 提取零差异。

## 8. 「magpie 能签到我们不行」+ Marvis + 豆包（2026-12-01 晚）

三份只读调研（magpie 自动签到 / Marvis / miaocell 豆包项目）后的修复：

- **自动签到全挂的根因（强证据）**：scheduler 的 checkin 分支直接用池里旧 credential，
  而手动路由早已改用 `freshCredential` —— 过期后上游 401、定时路径静默失败。
  已修：`scheduler.ts` checkin case 先 `await this.pool.freshCredential(account.id)`，刷新失败记跳过。
- **业务码字符串 + 已领误判**：`readEnvelope` 现在把 `"41000"` / `"0"` 这类字符串 code 解析为 number；
  `isAlreadyCheckin` 从子串匹配改成整句锚定 + 失败词排除（「今日已签到记录写入失败」等不再被吞成成功）。
- **豆包签到资产风险（P0）**：参照 miaocell/magpie-doubao-work-auth 真机实测——Web 会话调用
  `POST /alice/ug/campaign/landing/checkin` 会吃掉用户当天额度且不可回滚。
  `attemptCheckin` 已改为**只读**活动状态、不再发写请求，提示用户去客户端手动签到。
- **Marvis 用不了**：本机实测上游 401/4100403（登录态过期），refresh token 已终态失效（-107），
  且我们全无刷新链路。已补 `marvis-refresh.ts`（POST `/marvis_client_login/marvis_refresh_token`，
  loginType 恒 'Marvis'、保留空串 refresh_token、expires_in 字符串兼容、-107/-101 终态）；
  host-adapter 过期前刷新并写回 store；upstream 按 4100403/4100404 给明确中文提示（不再显示成 503 冷却）。
  **用户仍需重新登录一次 Marvis**（现有 refresh token 已死，任何代码都救不回来）。
- 全量测试 173 文件 / 1824 用例全绿，构建部署本机。

## 7. 总结

magpie 移植的四大块（路由组 / 路由策略 / 登录引导 / 凭据获取与浏览器自动化）
已全部有落地：**A1 设计稿、A2 后端库、A3-A4 接线、B 全阶段、阶段 C 4 个 host issue**。
累积全量测试 171 文件 / 1816 用例全绿。**全程未 commit / push / 发版，npm 仍 3.0.7**，
等待用户实测确认后再决定发布。
- **阶段 C 的 4 个 host issue 已全部修复**（2026-12-01）：
  - **#215 codearts 图片**：`vendor/channel-pack/pack.js` 给 CodeArtsAdapter 补图片收集
    （`codeArtsContentParts` / `serializeMessages(messages, imageUrls)`），注册点补 `readImage/readImageRequest`；
    缺 readImage 或模型不支持图片时抛 LlmError 不静默丢图。带 `[xdpool-local] #215` 标记（6 测试）。
  - **#223 AutoClaw 续期**：刷新协议从 iJetLi providers hub 核实（`/userapi/v1/refresh` → `/agent-refresh`，
    `X-Auth-*` + body `{refresh_token,source_id,device_id}`）。`autoclaw-upstream.ts` 新增
    `refreshAutoclawToken`；`autoclaw-store.ts` 新增 `autoclawCredentialsFor`（同站多账号）+
    `autoclawCredentialFor` 改为挑未过期/到期最远的一条 + `updateAutoclawCredential`（withStoreLock）；
    `autoclaw-host-adapter.ts` 加 `fresh()`（过期刷新 + 写回 + 同 refresh token 并发去重）（5 测试）。
  - **#233 relay stream**：`src/relay.ts` 对 `/v1/chat/completions` POST 且 body 无 `stream` 键的请求
    缓冲（8MB 上限）、注入 `stream:false`、重算 content-length；显式 stream 与其它路径原样透传，
    Harness 直连 shim 行为不变（34 测试）。
  - **#220 status 串行慢**：`web-status.ts` 的 `poolWebStatus` 把每账号两次上游探测从串行 for
    改为 `Promise.all` 并发（账号内 credits→checkin 顺序不变，行序不变），19 账号首屏从 12.6s
    降到约单次往返（35 测试通过）。
  - 全量测试 168 文件 / 1799 用例全绿，构建部署本机。pack.js 换行符已归一为 LF（diff 103/4 真实改动）。
- 已修 7 项 host 侧 issue（上轮 6 项 + #231/#232）+ 设计稿 3 屏 + A2 后端库，已部署本机、未发版。
