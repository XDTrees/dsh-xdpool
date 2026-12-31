# HTTP 接口文档

> 这份文档列出插件注册的所有同源 HTTP 路由。路径常量集中在 `src/status-paths.ts`，
> 大多数路由实现在 `src/web-status.ts` 的 `registerPoolStatusRoute`（32 条），
> 其余在 `src/channel-usage-route.ts`、`src/doubao-routes.ts` 和各 `src/*-routes.ts`。
> 下文路径省略 `/dsh-xdpool` 前缀；`tests/api-doc-routes.test.ts` 保证每条已注册路由都在本文列出。

## 0. 通用约定（先读）

- 所有路由用 `ctx.webServer.register({ kind:'exact', path, handler })` 挂在 DSH 同源 Web 服务上；headless profile 没有 `webServer` 服务时整组路由不注册（web-status.ts:1-14）。
- **来源校验**：所有路由都调 `originTrusted(req, trustedHosts)`（`src/origin-trust.ts:82-114`）。规则：无 `Origin` 头放行；loopback（localhost / 127.* / ::1）放行；命中宿主 `trustedHosts` 放行；`Origin.hostname === Host.hostname` 放行。失败 → `403 {error:'origin-not-trusted'}`。**这不是用户认证**，只是来源校验；不要把 DSH Web 服务暴露到公网。
- **方法错误**：`405 {error:'method not allowed'}`（MagiCrew 系列写的是 `method-not-allowed`，连字符）。
- **业务失败常用 `200 + ok:false`**：登录 / 额度 / 签到 / 领任务等路由的失败是正常业务答复，不是 HTTP 错误；调用方必须读 `ok` 和 `reason`。
- **请求体**：`readJsonBody`（web-status.ts:345-376）最多 64KB，空体 = `{}`，非法 JSON → 500。其它渠道路由的 `readBody` 非法 JSON 静默当 `{}`。
- **错误脱敏**：`safeMessage()`（web-status.ts:332-337）会把 JWT / `token=` / `access_token=` 等替换为 `[redacted ...]` 并截断 500 字符。

## 1. 状态查询（只读）

| 方法 | 路径 | 查询/请求 | 成功响应要点 | 位置 |
|---|---|---|---|---|
| GET | `/status` | `?region=global` 切国际，否则 cn；`?cache=1` 允许命中 90 秒缓存，`?refresh=1` 强制立即探测 | `PoolWebStatus`：`ok, accounts[], activeAccountId?, cooling, models[], selection, distribution, automation, creditReserves, ignored[], shim{...}, unreadable?`；另含 `cachedAt?`、`stale?`、`lastSuccessAt?`；token-free。缓存只存上游探测结果，按 `region + 池签名` 分键（TTL 90s）；池状态、冷却、自动化与模型选择每次现取。普通请求共用 in-flight，`refresh=1` 另起一条并按代次仲裁（旧请求晚返回不得覆盖新结果，失效会作废在飞请求并解除其 Promise 复用）；探测失败时缓存本次失败状态并标 `stale`，不复用旧文档；命中缓存不写任何冷却；账号增删/忽略/停用/首选/手动刷新/签到/自动化/模型选择/rescan 后由 `invalidatePoolStatus()` 失效 | `poolWebStatus()` / `invalidatePoolStatus()`（web-status.ts） |
| GET | `/channels` | — | `PoolWebChannelsStatus`：`state:'pending'|'ready'|'unavailable'`, `channels[]`；pack 未挂载时返回 unavailable + reason | web-status.ts:1080-1095 |
| GET | `/aggregate` | — | `PoolWebAggregateStatus`：`enabled, configured, modelCount, models[], providers[]`；不回显 key，只给 `keyCount` | web-status.ts:1432-1447 |
| GET | `/combos` | — | `PoolWebCombosStatus`：`combos[], candidates[]` | web-status.ts:1622-1638 |
| GET | `/usage` | — | `UsageSummary`（计数、耗时、token-free） | web-status.ts:1121-1136 |
| GET | `/credits/spend?days=N` | `days` 可选，非有限数忽略 | 每渠道估算消耗（纯账本算术，无上游请求） | web-status.ts:1646-1666 |
| GET | `/relay` | — | `PoolWebRelayStatus`：`enabled, listening, host, port, endpoint, key, modelsMode?, stats?, candidates[]`；key 是 relay 自己的 key（卡片要用来复制），不是 shim 进程密钥 | web-status.ts:1718-1740 |
| POST | `/channels/models` | `{providers:string[] ≤32, ids?:Record<provider,string[]>}` | `{models:Record<provider,PoolWebChannelModel[]>, imageOverrides:Record<provider,{on:string[],off:string[]}>}`；从宿主 adapter registry 读模型事实，不发上游网络；`imageOverrides` 是用户给出的答案（不是解析后的能力） | web-status.ts:2572-2599 |
| GET | `/credits/today` | — | 当天渠道消耗估算；未记录时 `{available:false}`，构建不含记账时 503 | web-status.ts（`POOL_CREDITS_TODAY_PATH`） |
| GET | `/spend/report?days=N&refresh=1` | `days`、`refresh` 可选 | 额度面板的积分历史；`refresh=1` 绕过缓存直接问计费接口；构建不含时 503 | web-status.ts（`POOL_SPEND_REPORT_PATH`） |
| GET | `/route-trace?limit=N` | `limit` 默认 8 | `{seq, routes[]}`：最近的路由决策（模型 id、失败类型、状态码），不含凭据 | web-status.ts（`POOL_ROUTE_TRACE_PATH`） |
| GET | `/groups` | — | `{groups:[...]}`：当前路由组文档 | web-status.ts（`POOL_GROUPS_PATH`） |
| GET | `/session?sessionId=` | `sessionId` 必填 | `PoolWebSessionRoute`：该会话最近实际服务的渠道/账号与是否被固定；无记录簿时 503 | session-route-handler.ts |
| GET | `/login-preferences` | — | `{autoOpen:boolean}`：登录时是否自动打开浏览器 | web-status.ts（`POOL_LOGIN_PREFERENCES_PATH`） |
| GET | `/mode` | — | `{ok, mode:'local'|'magpie', controlUrl, paired}` | backend/mode-controller.ts |

## 2. 账号与模型选择（写）

| 方法 | 路径 | 请求体 | 响应 / 副作用 | 位置 |
|---|---|---|---|---|
| POST | `/accounts/rescan` | — | `{accounts:number}`；重新扫账号 | web-status.ts:1166-1179 |
| POST | `/models/refresh` | — | `{ok:true, regions:{cn,global:{source,models,error?}}}`；抓上游目录写缓存 | web-status.ts:1149-1165 |
| POST | `/cooldowns/reset` | — | `{ok:true}`；清所有 429 冷却 | web-status.ts:1180-1189 |
| POST | `/models/save` | `{enabledModelIds?, imageModelIds?, imageOffModelIds?, contextBudgets?:Record<string,int≥1000>, region?:'cn'|'global'}`；空 id 数组有效；图像能力三档为「显式开 → 显式关 → 上游 `supportsImages`」，只提交一侧时另一侧保留，同一 id 出现在两侧时按「开」归一 | `{ok:true,region,selection}`；写 settings，分区域隔离 | web-status.ts:1251-1273 |
| POST | `/model/image` | `{provider:string, modelId:string, images:'on'|'off'|'default'}`；`default` 是有效答案（收回意见），不是缺省 | `{ok:true,provider,modelId,images}`；按渠道分流持久化：`buddy`/`workbuddy` 转写该区域选择的 `imageModelIds` / `imageOffModelIds`（同一 id 永不同时留在两张表），其余渠道写插件级 `channelImageOn` / `channelImageOff`；`trae` 额外经 `syncTraeVisionEnv()` 落成 `DSH_XDPOOL_TRAE_VISION_ON` / `_OFF` 供 channel-pack 的附件闸门读取。写成功即 `invalidatePoolStatus()`，下一次 `/status` 与 `/channels/models` 反映新能力 | web-status.ts:2064-2084（`POOL_MODEL_IMAGE_PATH`） |
| POST | `/accounts/disabled` | `{accountId, disabled:boolean}` | `{ok:true,accountId,disabled}`；影响轮换 | web-status.ts:1276-1296 |
| POST | `/accounts/ignored` | `{accountId, ignored:boolean}` | `{ok:true,accountId,ignored}`；永久忽略（保留凭据文件） | web-status.ts:1310-1335 |
| POST | `/accounts/purge` | `{accountId}` | `{ok:true,accountId,purged:true,note,rewritten?,deleted?,unresolved?}`；彻底删除：清本机凭据（`accounts.json` 各世代 + 插件快照副本）并留 `purgedAt` 墓碑阻断回扫；不动桌面端 live 凭据、不撤销上游登录态 | web-status.ts |
| POST | `/accounts/adopt` | `{provider:'buddy'\|'workbuddy', accountId}`（`accountId` 为 pack 侧那次登录返回的 id） | `{ok:true,provider,signInId,adopted,accountId?,hadTombstone?}`；**显式**重新登录/导入成功后解除该账号的「已移出」与 `purgedAt` 墓碑并重扫入池。被动 `scan()`、桌面端凭据自动回读都不会走这条路由 | web-status.ts |
| POST | `/accounts/refresh` | `{accountId}` | `{ok:true,accountId,refreshed:boolean}`；强制刷新单个账号登录态 | web-status.ts |
| POST | `/accounts/preferred` | `{accountId:string|null}`；`null` 清 pin（不校验），空串 400 | `{ok:true,accountId}`；立即对 pool 生效 | web-status.ts:1336-1360 |
| POST | `/accounts/credit-reserve` | `{accountId, reserve:number≥0}`（floor） | `{ok:true,accountId,reserve}`；0 = 清除 | web-status.ts:1398-1418 |
| GET/POST | `/channels/usage` | POST `{channel, strategy?}`；`strategy` 缺省/空 = 清除覆盖；可选 `priority/round-robin/balanced/sticky/expiry` | `{pool,channels}`；写 `channel-usage.json` 并 publish 给 pack，点击即时生效 | channel-usage-route.ts:64-104 |
| POST | `/groups/save` | 只接受 `{groups:[...]}`（不接受裸数组）。保存前整表校验：循环或自引用、引用不存在的组、嵌套超过一层、引用已停用或隐藏的组均 400 且不覆盖原表；`groups: []` 为清空全部组 | 返回保存后的路由组文档 | web-status.ts（`POOL_GROUPS_SAVE_PATH`）、group-routing.ts `validateGroupSubmission` |
| POST | `/session/pin?sessionId=` | `{accountId:string}` 固定，`{accountId:null}` 取消 | `{ok,sessionId,accountId}`；只信本机来源，`sessionId` 必填 | session-route-handler.ts |
| POST | `/login-preferences` | `{autoOpen:boolean}`，其他类型 400 | `{autoOpen}` | web-status.ts（`POOL_LOGIN_PREFERENCES_PATH`） |
| GET/POST | `/verbose-log` | POST `{enabled:boolean}`（必填布尔，否则 400） | `{enabled,path,maxBytes}`：默认关闭的强制脱敏上游详细日志开关，写入 `<DSH_HOME>/.xdpool/verbose.log`（5 MiB 滚动到 `.2`，含 `.1`/`.2` 共 3 份文件、最多约 15 MiB；env `DSH_XDPOOL_VERBOSE` 可覆盖），记录上游 chat（含流结束事件）、Marvis 出站与改写计数、WorkBuddy 积分/目录/签到/token 刷新探测，以及请求形态/白名单头/耗时/状态与 512 字脱敏错误摘要，不记 token、凭据、完整 UID 或对话正文 | web-status.ts（`POOL_VERBOSE_LOG_PATH`）、verbose-log.ts |

## 3. 签到与自动化

| 方法 | 路径 | 请求体 | 响应 / 副作用 | 位置 |
|---|---|---|---|---|
| POST | `/checkin` | `{accountId}` | 已领：`{ok:true,alreadyCheckedIn:true,claim:{credit:0,...}}`；领取：`{ok:true,claim:{credit,streakDays,isStreakDay}}`。**先 `freshCredential` 刷新凭据**；凭据过期/上游 401 返回 409 + 中文提示；活动未开放 409 | web-status.ts:1194-1246 |
| POST | `/automation/run` | `{job:'all'|'checkin'|'report'|'tasks'|'streak'|'travel'|'compensation', force?:boolean}` | `{ok:true,job,started:boolean}`；**启动后台任务不等待结果**，卡片轮询 status | web-status.ts:1368-1390 |
| POST | `/automation/set` | `{enabled:boolean, hours?:{checkin?,report?,tasks?,streak?,travel?,compensation?}}`，小时为 0–23 整数数组，每项最多 24 个 | `{ok:true,enabled,automation}`；写入后核对调度器是否真的采用，未采用返回 500 | web-status.ts:1644-1666 |
| POST | `/mode` | `{mode:'local'|'magpie'}` | `{ok,mode,prevMode?}`；切到 Magpie 前先在线预检与配对检查；**等目标目录就绪才返回成功**，未就绪或挂载失败回滚到原模式；切换进行中返回 `busy`，离线/未配对返回 `magpie_offline` / `not_paired`，双失败返回 `switch_failed` 或 `recover_failed` | backend/mode-controller.ts |
| GET/POST | `/update` | POST 强制跳过缓存；按已持久化通道（默认 `stable`）解析 | `UpdateStatus`：`current,latest?,newer,publishedAt?,notes?,notesTitle?,error?,checkedAt`，以及 `channel`、`currentSha?`、`remoteSha?`、`targetSpec?`、`updateAvailable?`；`stable` 查 npm 官方 `latest`，`dev` 查 GitHub `commits/dev.atom`（不调 api.github.com）+ 该 SHA 的 `package.json`；异常返回 200 + error | web-status.ts、update-check.ts、update-install.ts |
| GET/POST | `/update/channel` | POST `{channel:'stable'|'dev'}`（其他值 400） | `{channel}`：读写 `<DSH_HOME>/.xdpool/update-preferences.json`（默认 `stable`），切换后清空检查缓存 | web-status.ts（`POOL_UPDATE_CHANNEL_PATH`）、update-store.ts |
| POST | `/update/install` | 可选 `{reinstall?:boolean}`（只读布尔，版本/URL 一律由服务端按当前通道重新解析，绝不接收调用方给的版本号或下载地址） | `InstallResult`：`ok,version?,sha?,channel?,restartRequired,alreadyUpToDate?,steps?:[download,verify,backup,write,sync],backupPath?`。下载到唯一临时目录（`.part` + 大小上限）→ gzip 完整解压 + tar 结构 + `package.json` 版本一致 + 预构建 `lib/index.js`/`lib/client.js` 校验 → 备份数据 → 原子写 `package.json`（`dev` pin `github:XDTrees/dsh-xdpool#<40位sha>`，`stable` 写官方版本号）→ 带超时/进程树终止与 pnpm 11 参数的 `pnpm install --no-frozen-lockfile`（不跑本机 build）→ 核对 `node_modules` 实际落地版本与 `lib/`。失败同时回滚 `package.json` 与 `pnpm-lock.yaml`；本地 `link:`/`file:` 开发 spec 拒绝覆盖 | web-status.ts、update-install.ts、update-store.ts |

## 4. 聚合 / 探测 / 链路

| 方法 | 路径 | 请求体 | 响应 / 副作用 | 位置 |
|---|---|---|---|---|
| POST | `/aggregate/save` | 三种 kind：`{kind:'lane',enabled}` / `{kind:'clear',providerId}` / `{kind:'provider',providerId,enabled?,apiKey?,apiKeys?,appendApiKey?,distribution?,baseUrl?,models?}` | 返回完整 aggregate status；key 永不回显；保存后刷新 catalog | web-status.ts:1460-1477 |
| POST | `/aggregate/test` | `{providerId}` | `PoolWebAggregateProbe`；发轻量上游请求，消耗速率限额；key 脱敏 | web-status.ts:1492-1510 |
| POST | `/aggregate/discover` | `{providerId}` | 含 `modelIds?,committed?`；拉上游模型列表并写回 discovered set，失败保留旧 roster | web-status.ts:1592-1610 |
| POST | `/model/test` | `{provider,model}` | `PoolWebModelProbeResult`。**唯一会真实计费的路由**：发一次流式调用并监听 `req.on('aborted')` | web-status.ts:1524-1546 |
| POST | `/combos/save` | `{combos:[...]}` 或裸数组；**拒绝空表整体覆盖** | 原子替换链路表并刷新 catalog | web-status.ts:1674-1708 |
| POST | `/relay` | `PoolWebRelayPatch`：`enabled?,host?,port?,key?,models?,modelsMode?`；`key:''` = 轮换 key | 返回新 `PoolWebRelayStatus`；启停 LAN 监听器 | web-status.ts:1718-1740 |

## 5. 渠道登录 / 额度（通用模式）

除 Doubao 外，各渠道路由结构相似，注册在 `src/{doubao,marvis,astudio,accio,monkeycode,baizhi,autoclaw,magicrew}-routes.ts`，路径前缀 `/dsh-xdpool/<channel>/`（没有 `/plugins` 段；双站点渠道另有 `-intl` / `-cn` 后缀）：

| 子路径 | 方法 | 典型请求/响应 | 副作用 |
|---|---|---|---|
| `/session` | GET | `{ok:true,signedIn,accounts[],models?}`；`strip()` 不返回 token/cookie | 只读（Doubao 的 GET 例外：发现浏览器有效会话时会采纳） |
| `/session` | POST | `{credential}` / `{apiKey}` / `{jwt}` 等 → `{ok:true,signedIn:true,modelCount,models}`；凭据验证不通过是 `200 {ok:false,reason}`（业务答复），路由内部异常才是 `500 {error}` | 上游验证凭据 → 写渠道 store → `adopted()` 让目录缓存失效并刷新 adapter |
| `/session` | DELETE | 可带 `{accountId}` / `{openid}` / `{region}`；缺省删全部 | 删 store 中账号 |
| `/browser-login` `/login` | POST | 无 body → `200 {ok:true,signedIn:true,...}` 或 `200 {ok:false,reason}` | **打开真实浏览器窗口**登录，读 cookie/token |
| `/send-code` | POST | `{phone}` → `{ok:true}` | **发短信** |
| `/code-login` | POST | 无 → 登录结果 | 浏览器窗口读 token 对 |
| `/paste` | POST | `{callback}` → 从 URL 提取 `code` 换 token | 上游 `exchangeCode` |
| `/wallet` `/quota` | GET | `{ok,signedIn,...balance}`；异常也 `200 {ok:false,error}` | 发上游余额请求（Magicrew/AutoClaw 并发多账号） |
| `/checkin` `/claim` `/campaign` | POST/GET | `{ok,...result}` | 领积分/任务（发上游请求） |

### 5.1 账号渠道的完整路由清单

下表由 `src/status-paths.ts` 的常量逐条核对（`tests/api-doc-routes.test.ts` 守护）。双站点渠道各自独立注册：

| 渠道 | 已注册子路径 |
|---|---|
| `accio` | `/oauth-login` `/quota` `/session` |
| `astudio` | `/browser-login` `/checkin` `/login` `/session` `/wallet` |
| `autoclaw` | `/code-login` `/send-code` `/session` `/wallet` |
| `autoclaw-cn` | `/code-login` `/send-code` `/session` `/wallet` |
| `baizhi` | `/browser-login` `/checkin` `/session` `/wallet` |
| `doubao` | `/automation` `/campaign` `/claim` `/models` `/quota` `/session` |
| `magicrew` | `/accounts` `/checkin` `/login` `/session` `/wallet` |
| `magicrew-intl` | `/accounts` `/checkin` `/login` `/session` `/wallet` |
| `marvis` | `/login` `/native` `/options` `/paste` `/refresh` `/session` `/wallet` |
| `monkeycode` | `/browser-login` `/session` `/wallet` |
| `monkeycode-intl` | `/browser-login` `/session` `/wallet` |

### 5.2 Magpie 控制面代理（不属于账号渠道）

Magpie 模式在 `/dsh-xdpool/magpie/` 下代理控制面请求，由 `src/backend/magpie-mode.ts` 注册，路径常量在 `src/status-paths.ts` 的 `POOL_MAGPIE_*`：

`/status` · `/pair/start` · `/pair/status` · `/unpair` · `/usage` · `/quotas` · `/accounts` · `/catalog` · `/providers` · `/provider/models` · `/groups` · `/plugins` · `/gateway-keys` · `/provider/<id>/test` · `/action`

这些路由只在 Magpie 模式挂载；`local` 模式下访问返回 404。

### 5.2.1 本地 Magpie 融合桥接（`local` 模式可用）

本地 Magpie 融合管理页挂载在独立前缀 `/dsh-xdpool/magpie-fusion/` 下，由 `src/magpie-fusion.ts` 注册，路径常量在 `src/status-paths.ts` 的 `POOL_MAGPIE_FUSION_*`：

`/status`, `/action`, `/config`, `/market`, `/plugin-action`, `/icon`

与 `/dsh-xdpool/magpie/*` 互相隔离，不占用上游 Magpie 模式路径。

### 5.3 渠道登录/额度路由的通用行为

- 每条路由都先过来源校验（见第 0 节），失败 `403 {error:'origin-not-trusted'}`。
- **业务失败与程序失败分开**：凭据验证不通过、会话已失效、上游明确拒绝等属于业务答复，返回 `200 {ok:false,reason}`；路由内部异常（读文件失败、未预期错误）才是 `500 {error}`。
- 写账号成功后调用该渠道的 `adopted()`：让渠道目录缓存立即失效（R4h），需要时再刷新 adapter。

**逐渠道细节**（请求字段名、站点变体）见源码：Doubao `doubao-routes.ts:94-344`；Marvis `marvis-routes.ts:69-213`；AStudio `astudio-routes.ts:139-329`；Accio `accio-routes.ts:69-158`；MonkeyCode `monkeycode-routes.ts:69-197`（`monkeycode` / `monkeycode-intl` 双站点同一实现）；百智云 `baizhi-routes.ts:71-204`；AutoClaw `autoclaw-routes.ts:65-227`（`autoclaw` / `autoclaw-cn`）；MagiCrew `magicrew-routes.ts:101-406`（`magicrew` / `magicrew-intl`）。

Doubao 额外有两条例外：
- `GET/POST /doubao/models`：POST `{disabledModelIds:string[],hideAll?:boolean}` 写模型勾选（本插件自有实现，#196），GET 返回 live catalog（`doubao-routes.ts:220-291`）。
- `GET/POST /doubao/automation`：POST `{enabled}` 切开关，**空 body = 立即跑一轮**（`:316-344`）。

## 6. 注意事项

1. `POOL_ACCIO_OAUTH_LOGIN_PATH`（`status-paths.ts:94`）**常量存在但未注册**，实际访问 404；`accio-oauth.ts` 的 start/finish 已实现，HTTP 入口是预留。
2. `/model/test` 计费；`/aggregate/test` 只耗速率限额。
3. `/update/install` 只从 body 读取布尔 `reinstall`（强制重装/修复），目标版本与下载 URL 全部由服务端按当前通道解析；`dev` 用提交 SHA 判定更新而非仅比 semver，切回 `stable` 会从 GitHub 源重装官方 npm 正式版；`restartRequired:true` 表示需要重启 DSH 宿主加载新 `lib/`。
4. `ctx.effect` 管理路由生命周期，reload 时自动 dispose（channel-usage-route.ts:69-71 注释：重复注册会让两个 handler 回答第一个请求、第二个死掉）。
5. 客户端还有一条 pack RPC 通道：`POST /api/channel-pack`（`status-paths.ts:367`），由 vendored pack 注册；客户端用 `channel-rpc.ts:callPack` 通过宿主 `ctx.connection.rpc.call` 调用（方法白名单 `status-paths.ts:394-441`），裸 fetch 会被宿主 401。
