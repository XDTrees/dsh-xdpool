# 前端 / 界面架构

> 这份文档回答：client bundle 怎么进宿主、设置面板有哪些页、账号池页三列分别谁渲染、样式从哪来。

## 1. 挂载链路

### 1.1 bundle → 宿主

`tsdown.config.ts:59-85` 把 `src/client/index.tsx` 打成 **CJS** `lib/client.js`，外层包成：

```js
window.__ModuleLoader__.load({ id: 'dsh-xdpool', factory: (require) => { ... } })
```

宿主按 `package.json:65-79` 的 `dsh.client.inject` 注入 5 个客户端包（locale / runtime / ui-slots / ui-settings-plugins / ui-primitives），`platform: "web"`。

### 1.2 插件入口 `src/client/index.tsx`

- `name='dsh-xdpool-client'`（`:94`），`inject=['slots','locale']`（`:106`）——刻意只声明两条宿主各线共有的服务，避免依赖门让插件永久 PENDING。
- `apply(ctx)`（`:119-264`）整体 try/catch 降级，注册 4 个 slot：

| slot | 位置 | 内容 |
|---|---|---|
| `settings.section` | `:142-156` | id `xdpool`、order 440、组件 `PoolCard`，注入 `{t, settingsScope}` |
| `sidebar.panellist` | `:178-209` | 侧栏入口开关（`readSidebarRow`），`settingsScope.subscribe` 跟踪 |
| `main` | `:225-231` | key `xdpool`，组件 `PoolPage`（`page.tsx:39-45`，给 PoolCard 套滚动容器） |
| `conversation.composer.dock` | `:249-258` | `CreditDot`，独立 try/catch |

- **插件不调用 ReactDOM.render / createRoot**：组件由宿主 shell 挂进对应容器。自己操作 DOM 的只有：样式注入（`design-style.ts:36-51`）、侧栏图标 mask（`index.tsx:300-402`，MutationObserver）、主题探针（`theme.ts:69-75`）。

### 1.3 状态来源

- **翻译**：`ctx.locale.register('settings.xdpool', {zh,en})` + `bind`（`index.tsx:121-123`）。
- **settingsScope**：`resolveSettingsScope()`（`index.tsx:418-450`）软探测——0.1.7 走 `configForms.get(entryId)`（entryId 从 `forms.describe()` 动态解析），0.1.5 走 `settingsScope.bind({namespace:'xdpool'})`，都没有则只读降级。**绝不直接属性访问 `ctx.configForms`**。
- **业务数据**：全部 HTTP fetch（同源 `/plugins/dsh-xdpool/*`）或 pack RPC（`channel-rpc.ts:callPack`）。无 redux/context，状态是各组件 `useState`。

## 2. 页面路由

`PoolCard.tsx:549-557` 定义 7 个 tab：

```
pool(账号池) / channels(登录通道) / aggregate(聚合渠道) / ledger(数据看板)
/ routing(路由) / gateway(网关) / backup(备份)
```

- page state：`PoolCard.tsx:560-562`，初值来自 `localStorage['xdpool.tab']`（`shell.tsx:82-112`），失效 id 回退首 tab。
- 切换：`PoolShell active={page} onSelect={setPage}`（`PoolCard.tsx:1518-1524`），`select()` 先写 localStorage（`shell.tsx:419-422`），支持 ↑↓ 键。
- page → 组件映射（`PoolCard.tsx:1551-1556`）：

| page | 组件 | 列数 |
|---|---|---|
| `pool` | 三列账号池 fragment（`:1557-1671`） | 三列 |
| `channels` | `ChannelsPage` | 两列（`wide` 由 `page !== 'pool'` 决定，`:1526`） |
| `aggregate` | `AggregatePage` | 两列 |
| `ledger` | `LedgerPage`（传 `usage`） | 两列 |
| `routing` | `RoutingPage` | 两列 |
| `gateway` | `GatewayPage` | 两列 |
| `backup` | `BackupPanel` | 两列 |

## 3. 账号池页的三列结构

**铁律**：`.app` 的直接子元素必须正好是 `nav.rail` / `aside.list` / `main.main` 三个（`shell.tsx:547-556`）；其它内容全放进 `display:contents` 容器或 `.mbody`。多挂一块就会成为第 4 个 grid item，把列表和详情挤到第二行、被 `overflow:hidden` 裁掉（3.0.4 事故，v3.0.7 修，见 `AGENTS.md:76-77`）。

| 列 | 渲染者 | 内容 |
|---|---|---|
| `.rail`（200px） | `PoolShell`（`shell.tsx:436-499`） | 品牌行（头像+名字+版本按钮）、7 个 tab、`.rail-foot`（主题开关 / Star / 交流群 / 侧栏入口开关） |
| `.list`（264px） | `ChannelPoolSection`（`ChannelPoolSection.tsx:2584-2624`） | `.list-head`（标题 + 账号总数/已连/积分）、`.list-scroll`（已登录/未登录两组 `.ch` 渠道行，`:2556-2582`） |
| `main.main` | `ChannelPoolSection`（`:2649+`） | `mhead`（渠道名/厂商/状态/添加账号）+ `mbody`（note → kpis → policies → 账号 section → 模型 section） |

`AccountPoolShell.tsx` 里有可复用的 `ChannelRail`/`PoolSummaryBar`，但当前账号池页实际用的是 `ChannelPoolSection` 内的 list。

### 账号卡的位置与门控

- 卡片组件：`account-card.tsx:52-153` 的 `AccountCard`（自包含 `xdp-acct*` 类名 + CSS `:167-183`）。
- 数据由 `PoolCard.tsx:1603-1639` 按 `statusOf(region).accounts` 生成，**只在选中 `buddy`（cn）或 `workbuddy`（global）渠道时显示**（`showPoolAccounts`，`:1503-1504`）。
- 通过 `regionCards` prop 传给 `ChannelPoolSection`，渲染进详情列 `mbody`（`ChannelPoolSection.tsx:2633/2782`）。
- 2.x 的 `AccountBlock` 还在 `PoolCard.tsx:1677+`，但已不挂载（类名污染设计体系的历史遗留）。

选中渠道：`PoolCard.tsx:559` 的 `selectedChannel` → `<ChannelPoolSection active={selectedChannel}>`（`:1640`）。section 内 `wanted = active === '' ? ownActive : active`（`:1328`），`chosenEntry = entries.find(...) ?? entries[0]`（`:2537`）。注意空串 `??` 不回退曾导致右栏空白（`:1299-1304` 注释）。

## 4. 主要组件清单

所有 `POOL_*` 路径常量在 `src/status-paths.ts`（前缀 `/plugins/dsh-xdpool`）。

| 组件 | 职责 | 关键 HTTP / RPC |
|---|---|---|
| `shell.tsx:194` `PoolShell` | 三列外壳 + tabs + 浮层 + 宽度档位 | `POOL_UPDATE_CHECK_PATH`（`:261`） |
| `PoolCard.tsx:445` `PoolCard` | 总控：status、轮询、页面分发、账号操作 | STATUS / CHANNELS / USAGE / MODEL_PROBE / RESCAN / CHECKIN / ACCOUNT_PREFER / ACCOUNT_IGNORE / AUTOMATION_RUN / MODELS_SAVE / CREDIT_RESERVE 等（`:24-47` import）；status/channels/usage 均 30s 轮询（`:114`） |
| `ChannelPoolSection.tsx:1254` `ChannelPoolSection` | 渠道列表 + 选中渠道详情（账号/模型/登录/积分自动化） | 大量 wallet/session/checkin 路径（`:61-93`）+ `callPack` |
| `account-card.tsx:52` `AccountCard` | 单账号卡：昵称/徽章/到期/积分/四个操作 | 无（回调交给父） |
| `ChannelsPage.tsx:63` | 登录通道列表 + 登录引导 | CHANNELS（`:234`）、status?region（`:271-272`）、9 条 OWN_SESSION（`:124-134`）、开窗/粘贴登录；RPC `provider.status`/`account.list`/`login.poll`/`account.create` |
| `AggregatePage.tsx:56` | 聚合厂商 Key 配置/测试/发现模型 | MODEL_PROBE、AGGREGATE GET/SAVE/TEST/DISCOVER |
| `LedgerPage.tsx:46` | token 用量账本/趋势/榜单 | USAGE GET/DELETE；30s 轮询（`:439`） |
| `RoutingPage.tsx:41` | 路由链编辑 | COMBOS GET/COMBOS_SAVE POST |
| `GatewayPage.tsx:36` | 本地 relay 网关设置 | RELAY GET/POST；15s 轮询（`:50,:232`） |
| `BackupPanel.tsx` | 凭据备份导出/恢复（浏览器端加密） | RPC `backup.export`/`backup.status`/`backup.import` |
| `UpdatePanel.tsx:128` | 检查/安装更新 | UPDATE_CHECK、UPDATE_INSTALL POST（`:153-174`） |
| `region-card.tsx` | WorkBuddy 两区卡展示（**当前账号池页未挂载**，见 `PoolCard.tsx:1569-1578`） | 无 |
| `CreditDot.tsx` | composer 旁积分点 | STATUS、CREDITS_SPEND?days=1、USAGE、RPC `credits.balances`；45s 轮询 |
| `ChannelUsagePane.tsx:42` | 账号使用策略下拉 | CHANNEL_USAGE GET/POST |
| `rail-icons.ts` | 14 枚 SVG 图标（7 tab + star/group/sidebar/dock/sun/moon） | 无 |

### pack RPC 通道

`channel-rpc.ts`：
- `installPackRpc(ctx)`（`:42-53`）捕获 apply ctx；`resolvePackRpcBridge()`（`:69-106`）从 `ctx.connection` 取 `.rpc.call`，调 `bound('/api','channel-pack',{method,payload})`（90s 超时）。
- `callPack()`（`:118-170`）**每次调用都重解析 bridge**（sibling fiber 未就绪的修复），无 bridge 时降级 `POST /api/channel-pack`（裸 fetch 会被宿主 401）。
- 方法全集 `CHANNEL_PACK_METHODS` 在 `status-paths.ts:394-441`（account.*/credits.*/login.poll/model.*/backup.*/provider.status/usage.autoCheckin）。

## 5. 样式与主题

### 唯一运行时样式注入

`design-style.ts:20` `STYLE_ID='dsh-xdpool/design.css'`；`installDesignCss()`（`:36-51`）在 `<head>` 幂等建/替换单条 `<style data-plugin-css>`（原先 20 处 style 共 113KB，卡顿）。

`FULL_CSS` 拼接顺序（`design-style.ts:28`）：

```
DESIGN_TOKENS_CSS → DESIGN_DETAIL_CSS（来自 design-css.ts）
→ RESPONSIVE_CSS → CREDIT_DOT_CSS → ACCOUNT_CARD_CSS → LIGHT_THEME_CSS
```

### 设计稿是唯一来源

`design-css.ts` 是**生成产物**（头注释 `:1-6`），源头 `D:\dsh-home\xdpool-design/`（16 个 html + 6 个 css）。生成器 `scripts/extract-design-css.mjs` 读 tokens/app/channel-colors/icons/mobile.css 与各 build-*.mjs + html `<style>`，把 `:root` 重写成 `.app`、剥掉全局规则，输出 design-css.ts（`:321`）。**改样式先改设计稿再跑提取，不要手改 design-css.ts。**

类名体系：`.app` 三列 grid（`var(--rail-w) var(--list-w) minmax(0,1fr)`）、`.app-wide` 两栏、`.rail*` / `.list*` / `.main` / `.mhead` / `.mbody` / `.ch*` / `.sec*` / `.acct*` / `.vendors` / `.model` / `.table` / `.chart` / `.chip` / `.tiny`。

账号卡例外：自造 `xdp-acct*` 命名空间（`account-card.tsx:167-183`），已在 `tests/ui-design-source.test.ts` 白名单标为待迁移技术债。

### 亮色主题

`theme-css.ts:28-174` 的 `LIGHT_THEME_CSS` 只覆盖 `.app[data-theme="light"]`，定义完整色板（含 22 家渠道色 `--c-*`），与设计稿 `theme-light.css` 同值。`theme.ts`：`initialTheme() = storedTheme() ?? hostTheme() ?? systemTheme()`（`:87-89`），`hostTheme()` 读宿主变量 `--dsw-alias-bg-layer-0` 亮度；状态挂在 `.app` 上（不挂 `<html>`），切按钮写 localStorage，未存过时跟随 `matchMedia`。

### 响应式（按插件宽度）

`responsive-css.ts:15-148`：档位由 `shell.tsx:277-319` 的 ResizeObserver 量 `.app` 宽度写 `data-w`：≥1100 wide / ≥820 mid / ≥560 narrow / else phone。mid 三列 64/232/1fr，narrow 两行 + `.list` 横滑，phone 底部 52px dock。所有选择器以 `.app` 开头，不泄漏宿主。改 `mobile.css` 时这里要同步。

### 死代码

`styles.ts`（11 个 CSS 常量）、`pool-shell-styles.ts`、`detail-page-styles.ts` 无任何 import，运行时不生效。

### 双字典与图标

`locales.ts`：`en`（`:8-758`，as const）、`XdPoolSettingsKey = keyof typeof en`（`:759`）、`zh: Record<XdPoolSettingsKey,string>`（`:760-1503`）——类型保证中英键一一对应。`rail-icons.ts` 14 枚 SVG（`:13-37`）。

## 6. 踩过的坑（改 UI 前必读）

1. **`display:contents` 让新增 section 成为 grid item**：3.0.4 把账号卡挂在 `.app` 下，把 list/main 挤到第二行被裁掉（v3.0.7 修）。修复方式见 §3。
2. **不要用脚本拼接 JSX**：曾把 `accountCards=` 属性写进节点内容位置，页面把属性名当正文显示。要么手写整段，要么拆独立组件只加一行 prop。
3. **`exactOptionalPropertyTypes`**：`tsconfig.client.json:6` 开启，正确写法是条件展开 `...x === undefined ? {} : { x }`，不要 `{x: undefined}`。
4. **`active ?? ownActive` 对空串不回退**：导致右栏空白（`ChannelPoolSection.tsx:1299-1304`）。
5. **hook 不能写在提前 return 之后**（`ChannelPoolSection.tsx:2532-2535`）。
6. **2.x `AccountBlock` 类名污染 3.0**：已弃用但仍留在源码里，别复用。
