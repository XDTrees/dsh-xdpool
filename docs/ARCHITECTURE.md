# 系统架构

> 这份文档回答：系统分几层、账号和请求怎么流、启动顺序、两个池的关系、数据落在哪。

## 0. 一句话总览

dsh-xdpool 是一个 Cordis 插件（`name='llm-xdpool'`，`inject=['llm','settings']`，`src/index.ts:391-393`）。它把 WorkBuddy 账号池和十几个第三方渠道聚合成若干 pi-ai provider，全部指向本机 loopback shim（OpenAI 兼容网关）；shim 按 model id 前缀分流到不同 lane。另有 vendored channel-pack（13 渠道扫码）、积分自动化 scheduler、更新备份/回退机制。

## 1. 数据流

### 1.1 账号：来源 → 池 → 选择 → adapter → 选择器

1. **来源**：桌面凭据导入快照（`~/.dsh/.xdpool/<md5>.json`）、`accounts.json` 种子、`authDirs`（显式时）、channel-pack 扫码账号并入（`pack-accounts.ts:207+`、`accounts.ts:1312-1329`）。
2. **解析**：`readCredential` 支持 at-rest 加密（accounts.ts:283+），identity 用 `uin` 哈希做稳定 id（`:429+`）。
3. **池**：`WorkBuddyAccountPool`（accounts.ts:868-2613）持有 accounts / cooldown / reserve / ignored / pinned / affinity。`scan()`（`:1211`）重建。
4. **选择**：`acquire(modelId, region, conversationKey)`（`:2013-2129`）：先把账号分层 ready / limited / resting，**只有 ready 进入策略**（`:2027-2052`）；策略 `priority/round-robin/balanced/sticky/expiry`（`:2109-2115`）；pinned 优先但仍过 gate；sticky 用 conversationKey 绑定；每请求最多换 8 次号（shim.ts:459）。
5. **adapter**：`createWorkBuddyAdapter`（adapter.ts:361-488）把 `catalog.visible()` 转成 pi-ai Model；所有 model 的 `baseUrl = shim.baseUrl()/v1`，`apiKey = shim.token()`（进程密钥）。
6. **宿主选择器**：`ctx.llm.registerAdapter` 的 handle 带 `replace()`，是触发宿主 `llm/adapters-updated` 的唯一途径（adapter.ts:160-171）。`invalidate()` 必须**新建 profiles map / provider 对象**才能清掉宿主缓存（`:404-419`、`:481-486`）——这是「取消勾选模型后选择器还是老样子」的根因。

### 1.2 请求：宿主 → shim → lane → 上游

shim 监听 `127.0.0.1:<随机端口>`（shim.ts:918-929），入口校验 Host/Origin 为 loopback + Bearer == SHARED_SECRET（`:1051-1100`）。路由只有 `/healthz`、`GET /v1/models`、`POST /v1/chat/completions`。

`chatCompletions`（shim.ts:1485-1611）按 model id 分流：

| 前缀/形状 | lane |
|---|---|
| LAN relay（带 `x-xdpool-relay-hop`） | 共享白名单过滤后回主池 |
| `combo:<slug>` | 链路（成员可为 pool/aggregate/free/channel） |
| `providerId/modelId`（含 `/`） | aggregate（用户自有 key） |
| `free:` | 免密共享额度（默认关） |
| `<channel>:<model>` | 渠道 lane（CodeArts / Doubao / …） |
| `buddy:` | 剥前缀，走主池 |
| 其它 | 主池（cn/global） |

主池失败语义：429 按模型冷却账号（`:1480-1483`）；dead session 每请求只刷新一次 token（`:1621-1636`）；成功后后台刷余额/到期（`:935-957`）。

## 2. 两个池

| | 主池 pool | 渠道池 channel-pack |
|---|---|---|
| 类 | `WorkBuddyAccountPool`（accounts.ts:868） | vendored `AccountPool`（pack.js:68784） |
| 文件 | `~/.dsh/.xdpool/accounts.json` | `<state-dir>/channel-pack/state.json` |
| 账号来源 | 导入快照 + accounts.json + pack 并入 | 13 渠道扫码登录 |
| 挂载 | apply 同步构造 | `ctx.inject(['credentials','commands'], ...)` 子 fiber（index.ts:2283） |
| provider id | `xdpool` / `xdpool-global` | `buddy` / `workbuddy` / `codearts` / … |

**让位机制**（#201）：mount 时 `poolHoldsAccounts()`（channels.ts:182-194）读主池，有账号则写环境变量 `DSH_XDPOOL_OWNS_POOL_LANES='buddy,workbuddy'`（`:304-305`）；pack 的 `registerAdapterIdempotent` 见到该变量就跳过自己的 register（pack.js:32810-32830），避免选择器里 WorkBuddy 出现两份。池空时删掉变量，pack 照常提供目录。

## 3. 启动顺序（index.ts apply）

1. 重置 slot、`createCore()`（`:862-863`）
2. pi-ai 代际守卫 `warnOnPiAiGenerationMismatch`（`:864-874`，只告警不阻断）
3. 迁移旧数据目录 + 兼容迁移（`:875-902`）
4. 读 ignore / preferred 灌入 pool（`:903-929`）
5. 定义 `seedCatalog`（`:943-972`）与 `applyConfigFromSource`（`:1006-1116`）
6. 注册 settings（0.1.5/0.1.7 双线 `:1169-1194`）、监听 volatile-update、首次 apply（`:1217`）
7. `setSetting`（写后校验 `:1276-1306`）、scheduler ledger 钩子（`:1315-1319`）
8. 构造 shims、relay、doubao session/adapter、channelLane、AggregateCatalog、FreeCatalog（`:1326-1550`）
9. `ctx.effect` 注册 teardown（`:1575-1588`）
10. `ctx.inject(['webServer'], ...)` 注册 HTTP 路由（`:1701-2235`，三段独立 try/catch）
11. `api = {...core, shim, ...}`（`:2236-2263`）
12. `core.scheduler.start()`（`:2267`，所有 runtime 对象就绪后才启动）
13. 挂载 pack 并 adopt 账号（`:2283-2324`）
14. shim ready 后注册 provider / model discovery / 首次 catalog 播种（`:2327-2852`）

**清理**：`ctx.effect` 按序 relay.close → shims.close → scheduler.stop → doubaoAutomation.stop（`:1575-1588`）；provider handle 单独 effect 释放（`:2726-2730`）；`stopped` 标志（`:1561`）防止 teardown 后异步回调复活状态。

## 4. 持久化文件

全部在 `<DSH_HOME>/.xdpool/`（DSH_HOME 缺省 `~/.dsh`）。宿主 settings 文档另存 xdpool 命名空间。

| 文件 | 写者 | 内容 / 保护 |
|---|---|---|
| `accounts.json` | pool scan | `{version:1,accounts:[{id,label,credential,savedAtMs}]}`；`.tmp`+rename、owner-only 权限 |
| `ignored.json` / `preferred.json` | card/CLI | 忽略表 / pin id；原子写 |
| `sticky-affinity.json` | pool | conversationKey→accountId；延迟批量 + tmp rename |
| `channel-usage.json` | `writeChannelUsage` | `{channel:strategy}`；原子写 + publish 环境变量给 pack |
| `aggregate.json` | store.ts | `{enabled,providers,combos,relay{...}}`；**API key 明文在此文件** |
| `doubao-session.json(s)` | doubao-store | 会话 cookie jar / 多账号 |
| 其它渠道 `*-accounts.json` | 各 `*-store.ts` | 统一 `withStoreLock()`（store-lock.ts:26-55，每路径一条 promise 链防 read-modify-write 交错） |
| `backups/` | backup-store（**未接线**：`handleBackupsRequest` 没有被任何入口注册，该路径实际 404；现行备份面板用浏览器 IndexedDB，见 `src/client/backup-history.ts`，两者互不相通） | `{format:'dsh-xdpool/backup-encrypted',salt,iv,data}`；浏览器端加解密，Node 只存密文 |
| `startup.log` | diagnostics.ts | 追加日志，上限 512KB（约一个月重启量） |
| `pre-update/<版本>-<时间>/` | update-install | 更新前全量备份 + `restore.json` + 回退说明；保留 5 份；失败即中止更新 |

另有 `~/.dsh/channel-pack/` 由 pack 自己管（state.json / token-ledger / dead-models / permanent-locks / auto-checkin / ui-preferences）。

## 5. 定时任务

`scheduler.ts` 唯一的循环：`AUTOMATION_TICK_MS=60_000`（`:115`），时区固定 `Asia/Shanghai`（`:445`）。6 个 job：

| job | 默认小时 | 说明 |
|---|---|---|
| checkin | 09:00 | cn + global 签到 |
| report | 10:00 | 活动上报（必须早于 tasks） |
| tasks | 11:00 | 两阶段：先事件打分，再按账号领奖 |
| streak | 12:00 | 连登奖励 |
| travel | 09:00 / 21:00 | 出发 + 回收两趟 |
| compensation | 13:00 | 停服补偿 |

`tick()`（`:959-990`）是 catch-up 语义：`dueSlot` 找已过且未消费的最早 slot（`:922-935`），`consumeSlot` 记录。手动：`runNow(kind, force)`（`:781-796`）和 `startRunAll()`（`:817-870`，跑全部但不消费 slot）。Doubao 另有独立 `createDoubaoAutomation`（doubao-automation.ts:51）。

**更新检查不是定时任务**：`checkForUpdate` 由卡片触发 + 10 分钟内存 TTL（update-check.ts:133-135）。

## 6. 保护模式（为什么要这样写）

1. **pi-ai 代际守卫**（index.ts:824-844、864-874）：两份 pi-ai 混用会在 adapter seam 抛 `reading 'length'`，宿主报 PI_AI_ERROR。只告警不阻断（"mismatch 可能无害，硬失败更糟"）。
2. **空表保护**：无账号的区域 `buildModels()` 返回 `[]`（adapter.ts:373，#204）；`enabledModelIds: []` 不清空 catalog（index.ts:1056-1071，#122）；channel lane 从 rows 中排除 pool-owned（shim.ts:129-134）。
3. **路由三段隔离**：webCtx 里 doubao / channel-usage / status 家族各自 try/catch（index.ts:1748-1802），一段失败只写日志，后面的照常注册 —— 否则「模型能用但按钮全 404」。
4. **installFailLoud**：DSH 把未处理 rejection 变成 exit(1)，所以所有 `void promise.then()` 都要挂 rejection handler（index.ts:2815-2827、2840-2849）。
5. **选择器缓存**：adapter `invalidate()` 换 provider 对象 + `handle.replace()`（adapter.ts:404-419、index.ts:2658-2680）。
6. **原子写 vs 锁**：tmp+rename 保证文件一致，`withStoreLock` 保证 read-modify-write 一致；两者都要。

### 6.1 空列表在各边界的含义（模型选择转换对照表）

同一个“空数组”在不同边界含义不同，这是历史兼容的结果，**禁止把任一边界统一改成“空即全关”**。回归守护见 `tests/model-selection-conversion.test.ts`。

| 边界 | 缺省（未设置） | 空数组 `[]` | 非空 | 显式全关 |
|---|---|---|---|---|
| 主池目录 `catalog.applySelection({ enabledModelIds })` | 全部可见 | 全部可见（兼容旧配置，#122） | 只显示所列 | — |
| 图像勾选 `imageModelIds` | 跟随上游 | 规范化为跟随上游 | 只启用所列 | 列表非空但不含某模型 = 该模型关闭 |
| 宿主选择器桥接 `laneSelectionFrom`（`model-switch-bridge.ts`） | 不限制 | 全部禁用（选择器为空） | 只允许所列 | — |
| 渠道包禁用集 `laneAllowedIds`（pack.js 内，极性相反：返回禁用集合） | 不禁用 | 全部禁用 | 禁用未列出的 | — |
| 局域网共享 `relay.models`（`modelsMode: 'custom'`） | 共享全部 | 不共享任何模型 | 只共享所列 | — |
| 豆包启用列表 `enabledDoubaoModelIds` | 不限制 | 不限制（空表按未限制规范化） | 只启用所列 | 页面用 `__none__` 表示主动全关 |

主池与桥接之间的差异是有意保留的：卡片写出的 `enabledModelIds: []` 对本插件的目录表示“没有改动”，而桥接把显式空数组如实传给渠道包，所以两者只在“用户主动全部取消勾选”时表现不同，该场景由页面用非空列表或 `__none__` 表达。

## 7. vendored channel-pack

### 7.1 管理接口专项回归清单（R7b 只读梳理）

拆分 `registerPoolStatusRoute` 之前，以下 16 个测试文件直接挂载或调用管理路由，是“相关专项”的现有范围（2026-12-17 核对，172 项全部通过）：

`routes`、`pool-routes-release`、`groups-save-validation`、`channel-usage-route`、`channel-usage-write-failure`、`session-route-route`、`session-pin`、`checkin`、`automation-switch-apply`、`preferred-account`、`web-status-concurrency`、`custom-provider`、`pool-expiry`、`credential-dead`、`gateway-rejection`、`api-doc-routes`。

另有只做静态核对的 `route-contract`、`channel-wiring`、`http-404-hint`、`signin-verification`，以及渠道各自的 `*-routes.test.ts`。任何一次路由迁出都应在迁出前后各跑一遍以上集合，并逐条比对方法、路径、成功与失败响应。

`vendor/channel-pack/pack.js` 由 `scripts/build-channel-pack.mjs` 生成，导出 `name/inject/apply` 供动态 import（channels.ts:41-46、276）。`apply(ctx, {disableOpencode:true})` 提供 13 渠道注册、`/api/channel-pack` RPC、本地 OpenAI 网关、`ctx.provide('accountPool')`、token ledger、dead-model 黑名单、auto-checkin 等。本插件的本地增强逻辑已全部迁入 `vendor/channel-pack/src/*.ts`（保留迁移 tag，并在 `scripts/lib/channel-pack-gate.mjs` 的 `MIGRATED_MARKERS` 注册，如 lane 让位、空表保护等），不再通过补丁脚本改写 `pack.js`。其中 Trae CN 的登录设备形状（15 位非 0 `device_id` + 64 hex `machine_id`）在 `src/trae.ts` 实现，由 `tests/trae-cn-device-shape.test.ts` 钉住；旧形状凭证不在刷新时原地改绑。Trae CN 的 Agent V3 回退（`create_agent_task`）在 `src/trae-agent-v3.ts` 与 `src/trae-adapter.ts` 实现，准入 / 封包 / 1 小时粘性 / 请求级与账号级拒绝分流 / 已输出后不换号由 `tests/trae-agent-v3.test.ts` 守护。

Agent V3（`create_agent_task`）2026-12-26 上游加严后的约定：请求头必须同时带非空的 `X-Helios` / `X-Medusa`，`available_tool_list` 不得少于 16 项（真实工具按 `client_<name>` 原样保留，不足的槽位用唯一占位名补齐；占位名不注册成 MCP 工具，响应侧一律拦截）。回包侧只放行 `options.tools` 里声明过的工具名：`run_mcp` 仅允许 `server_name === "client"` 且还原后的工具名在白名单内，`ToolSearch` / `DeferExecuteTool` / `Agent` / `SendMessage` / `new_context` 与 `require_local_execution: false` 的远端调用全部过滤，`Task` 仅在宿主声明了唯一 `subagent` 且参数兼容时映射。缺头或缺槽位时上游回 `HTTP 403 {"code":4011,"message":"access_rejected [U002]"}`，该类别在 `classifyTraeError` 里单独成 `access-rejected`，不换号、不写冷却、不刷新 token，只在上游真的给了 `Retry-After` 时才把它带进错误。

回退**顺序**（补丁执行顺序）同样是对外契约：`llm_utils_chat` 返回 `403 / 4011 / access_rejected [U002]` 时不得当场判终态，必须先发一次 `create_agent_task`（准入头与 16 槽已补齐）—— 两条路径各自校验请求头与 `available_tool_list`，chat 被拒不代表 task 也被拒。task 200 即整体成功；task 也拒绝则保留 1 小时粘性并抛出该拒绝；只有准入不满足（非 CN 站点、企业 console host、末轮带图、`DSH_TRAE_AGENT_V3=0`）或回退本身失败，才收口为 `access-rejected`。`pack.js` 是宿主启动时直接加载的产物，改动后必须完全重启 DSH 宿主，热重载不会重新读取它。
