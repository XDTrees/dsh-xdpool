# 核心 BIG 修复报告（CORE_BIG_REPAIR_REPORT）

日期：2026-12-05（Asia/Shanghai）。本轮在 `integration` 分支上继续核心 BIG 的确定性修复。
基线：`81cb4e0`（3.0.7）。本轮验收提交：`3bdb0aa`。全量：**174 文件 / 1838 项通过**。

## A. 账号存储安全（#183 / #200 / #206）——已加强

### 本轮核对结论（对照任务清单）

| 检查项 | 现状 | 结论 |
|---|---|---|
| 不合格记录是否被静默过滤 | `inspectStore()` 逐条校验，发现不合格即 `safe=false`，并通过 `warn` 报告“保留原文件、阻止替换” | 不是静默 |
| 保存时部分数据丢失后覆盖原文件 | `saveStoredAccounts()` 在 primary 不安全时拒绝写入 | 已防住 |
| 原始数据与校验失败记录能否保留 | 原文件保留；本轮新增**隔离副本**：`accounts.json.corrupt-<ISO>`，逐字节保存 | 已加强 |
| 临时文件替换是否有可靠恢复 | `.bak` 保存上一代已验证内容；临时文件用 `randomUUID()` 唯一名 | 已具备 |
| 固定临时文件名并发竞争 | 账号账本已用 uuid 临时名；**其它 10 个渠道 store 仍是固定 `.tmp`** | 见 DEFERRED |
| 锁外读旧快照 / 锁内覆盖新数据 | `scan()` 在 persistent 模式下把整个 `scanTransaction()` 包进 `withAccountStoreTransaction`（跨进程锁文件 + 进程内链） | 已具备 |
| 多进程/多窗口写竞争 | 锁文件 `wx` 独占创建、5 秒超时、失败封闭；旧锁不按时间盗取 | 已具备 |
| 异常恢复是否把坏记录用于请求 | `loadStoredAccounts()` 只把通过 `isStoredAccount` 校验的记录并入内存 | 已具备 |

### 本轮补的真实缺口

原设计“损坏即拒绝写入”保护了原文件，但让 store **永久不可写**：进程重启后新登录的账号全部丢失，且没有任何修复路径。

修复（`faa8179`）：

1. primary 损坏、且 `.bak` **存在、合法、非空**时：把损坏文件移到 `accounts.json.corrupt-<时间戳>`（绝不删除），用合并后的有效列表重建 primary。
2. 损坏文本**不会**写入 `.bak`——`.bak` 是上一代已验证内容，用坏文本覆盖等于把一份损坏变成两份。
3. 备份缺失、损坏或为空时**仍拒绝**：此时“修复”等于“用内存里的列表覆盖用户数据”，而损坏文件仍可能人工恢复。
4. 隔离文件名不以 `.json` 结尾，快照扫描器不会把它当作凭据导入。

### 测试

`tests/account-store-recovery.test.ts` 新增 5 项：损坏+有效备份→重建且备份未被污染、隔离文件逐字节一致、修复后普通保存继续可用、无备份仍拒绝且原文件不变、备份也损坏仍拒绝；`tests/account-store-safety.test.ts` 原有 6 项保留，其中一项按新契约更新（见 §契约迁移）。合计 11 项通过。

### 契约迁移声明

`tests/account-store-safety.test.ts` 原断言“扫描后 primary 仍是 `{ broken`”。修复后 primary 会被重建，**但字节仍保存在隔离文件中**，同一条用例改为断言隔离文件的内容等于原损坏文本、`.bak` 未被改写。这不是放宽断言：它把“不覆盖用户数据”的保证从“就地保留”改为“隔离保留”，并额外要求 store 恢复可写。

## B. 凭据优先级与可用性（#240）——前轮已修，本轮核对

- 优先级只授予**本次扫描真正读到的 live 凭据**（`60a34c5`），路径存在本身不再构成证据。
- 诊断与真实选号资格统一（`a8202ea`），`usable > 0` 时不会因其它账号 dead 而报 `session_dead`。
- 并发持久化以“成功持久化的凭据”为三方比较锚点（`af87dbf`），内存旧 token 不再回滚磁盘轮换。
- 证据：`tests/credential-source-current.test.ts`、`tests/pool-availability.test.ts`、`tests/account-store-safety.test.ts` 均在 174 文件全量中通过。

本轮未发现需要新增修改的缺陷；未验证部分（真实账号轮换、真实冷却）在验收清单。

## C. 图片能力与图片传输（#212 / #235 / #215）——前轮已修，本轮核对

逐条核对任务清单：

1. **未配置 `imageModelIds`**：`WorkBuddyCatalog.visible()` 中 `images === undefined` 时保留上游 `supportsImages`，不会误判为不支持。
2. **空数组语义**：`legacyModelSelection()` 把 legacy 的空数组视为“没有意见”，区域保存后的 `[]` 仍表示“显式全关”。
3. **主动关闭 vs 跟随上游**：`imageSet !== undefined` 时才覆盖上游能力；因此 `[]`（人存过）＝全关，未保存＝跟随。
4. **上游 `supports_images:false`**：#237 的 vendor 补丁保留显式模态，不再被静态表覆盖（`1206309`）。
5. **CodeArts 是否真的读图**：`git show 0bd7910` 显示补丁把 `serializeMessages` 改为异步、通过 `readImage(block.attachment)` 读取附件，校验 `image/(png|jpeg|webp|gif)`、累计 20 MiB 预算、序列化为 `image_url` data URL；缺桥接时抛错而不是退回纯文本；`apply()` 里注入 `readImage: makeReadImage(ctx)`。**是真实传输实现，不是只加 MIME 声明**。
6. **注册能力与发送能力一致**：能力来自目录；发送端对缺桥接/非法图片显式报错，不会让用户误以为模型看过了图。
7. **错误声明风险**：保留上轮的“拒绝静默降级”行为。

本轮未改代码；7 项图片模拟测试与 #237 的 18 项测试仍在全量中通过。真实看图验收在清单。

## D. OpenAI 兼容 Stream 三态（#233）——实现已齐，补齐缺失用例

核对结论：三态在 HTTP 层是一致的。

| 状态 | 行为 | 证据 |
|---|---|---|
| 未提供 `stream` | SSE（有意为之：Harness 省略该字段并读 SSE） | `non-streaming.test.ts` “keeps the SSE body byte for byte” |
| `stream:false` | 单个 `chat.completion` JSON，无 SSE 结束符 | 同文件 “answers stream:false with one chat.completion document” |
| `stream:true` | SSE，`data:` 帧 + `[DONE]` | **本轮新增** “keeps SSE for an explicit stream:true” |

判定入口集中在 `wantsNonStreaming()`（仅显式 `false` 为真），shim 内 7 处调用 + channel lane 的 `body.stream === false`，覆盖 pool、extra、aggregate、free、channel 各 lane。

**未改默认值**：把“缺省”改为非流式符合 OpenAI 规范，但会破坏 Harness（它的请求不带 `stream` 且读 SSE）。这是方案分叉，记录在 `DEFERRED_AND_FORKED.md`，不猜测。

## E. WorkBuddy Lane 与账号状态一致性（#238 等）——部分核对，主体仍暂缓

- **源信任**：`src/origin-trust.ts` 仍是 4 条规则（无 Origin / 回环 / `trustedHosts` / Host 同源），**没有** `Origin: null` 全局放行；本轮未放宽任何信任边界。
- **区域设置污染**：已核对 `saveSelection()` 只写 `modelSelectionKeyFor(region)` 一个键，并用 `setSetting(key, value, expected)` 做写入后回读校验；legacy 扁平键只在**读取**时作为未保存区域的回退，不会被保存镜像覆盖。未发现污染缺陷。
- **模型开关回读**：`setSetting` 在写入后重读并比较，不一致即抛错，卡片不会“看着保存成功其实没存”。
- **主池 vs pack 池的权威数据源**、**扫描生命周期与卸载取消**：属于 #238 的大改，仍按 `DEFERRED_AND_FORKED.md` 暂缓。

## F. 签到与收益记账（#221 / #222）——#222 已有实现，记账分叉记录

- `#222`：`startRun(kind, force)` 已在 `8f2a04e` 实现，本轮复核未被回退，`tests/scheduler.test.ts` 的 4 项仍在全量中通过。
- `#221`：核对到“上游已签到”分支（`fetchCheckinStatus().todayCheckedIn === true`）只记日志、不补记收益；而 `runAll()` 的“本轮收益”是用 before/after 快照做差，所以**补记外部签到收益会被算成“本次运行赚到的”**——这正是 issue 警告的重复/错记方向。语义需要产品决策（见分叉文档），本轮不改，避免用猜测的数字污染账本。

## G. 金额与余额显示（#227）——已修（金额部分）

### 定性证据

- 通道包的 `remaining` 全部是**绝对值**：`vendor/channel-pack/pack.js` 里 12 处写入分别是 `CycleCapacityRemain`、`CycleCapacitySize`、`creditsLimit - used`、`balance.total`、`available` 等，没有一处是百分比。
- 客户端唯一按百分比产出 `remaining` 的是豆包窗口（由 `remainingPercent` 推导）。

### 修复（`23793a3`）

1. `balancePackages()` 把包的 `remaining` 归入 `amount`（绝对值），不再产出 `remaining`；显式 `amount` 优先；保留数值型 `expiresAt`。
2. 新增纯函数 `packageFigures()`：有绝对值就用绝对值，只有生产者声明百分比时才走百分比分支；进度条在只有绝对值时按 `amount/total` 折算宽度。
3. 豆包窗口同时给出 `amount`，明细行直接显示精确值，不再从四舍五入过的百分比反算。
4. 快照缓存版本 2 → 3，旧的“绝对值塞在 remaining 里”的快照被丢弃，而不是继续按错误口径渲染。

### 测试

`tests/credit-package-semantics.test.ts` 10 项：绝对值的 1748/1900 不再变成 33212/1900、显式 amount 优先、百分比分支仍正确、零值、不可读数值不编造、envelope 往返、以及一条防回归的源码断言。

**未做**：布局（限高/换行）仍缺设计源，留在分叉文档。

## H. reduced-motion（#236）——未改，阻塞在生成约定

`src/client/design-css.ts` 第 140、2042 行各有一处裸 `*` 的 reduced-motion 规则；该文件是 `scripts/extract-design-css.mjs` 的产物，AGENTS.md 禁止手改，而设计源 `xdpool-design/` 在本机不存在。本轮不改，记录恢复条件。

## 本轮实际改动汇总

| 提交 | 内容 | 测试 |
|---|---|---|
| `faa8179` | 账号 store 损坏后隔离并重建 | 5 新增 + 6 既有 = 11 |
| `23793a3` | 金额量纲：绝对值不再按百分比换算 | 10 新增 |
| `c40ead1` | stream 三态补齐显式 `true` 用例 | 12（该文件） |
| `3bdb0aa` | 重建 host 产物（`lib/bin.js`、`lib/index.js`） | 构建 0 |

全量回归：主 tsc 0、客户端 tsc 0、tsdown 0、Vitest **174 文件 / 1838 项通过**（`repair-artifacts/s10-*.log`）。

## 追加：池通道图片链路（2026-12-05 实测驱动）

用户实测反馈“WB 池通道发图被拒”后，实测与会话记录确认是**三个独立缺陷叠加**，全部修复并有测试/日志兜底：

1. **适配器快照不随账号扫描刷新**（`2da98b6`）。注册发生在扫描之前，池里 0 账号时 `buildModels()` 返回空列表，宿主 `resolveModelInfo` 便一直按纯文本回答，即使目录早已列出模型。修复：扫描回调调用 `invalidateCatalog()` 重建四条池路由。
2. **空图片列表被当成“全部关闭”**（`e30abb1`）。卡片保存时无条件写 `imageModelIds`，真实设置里是 `[]`，于是 34 个模型全被判纯文本。修复：设置在进入目录前归一化——空数组 = 跟随上游；目录层仍保留显式全关能力。
3. **缺宿主 0.2.x 必需的 `requestImageBudgetCount`**（`9eb9ab1`）。宿主用 `floor(maxRequestImageBytes / count / 4) * 3` 算每图预算，缺字段得到 `NaN`，附件层报 `INVALID_ATTACHMENT_REF`。修复：补齐 `requestImageBudgetCount: 8` 与 `maxImageBytes: 1 MiB`，并新增复刻宿主公式的回归测试。

配套诊断（`9cc5647`）：每次启动写 `capability probe`，把“目录 / 适配器发布 / 宿主解析”三份能力放在一行，同类问题先看日志再猜。端到端结果：`xdpool / hy4flash-free` 对 1080x2400 JPEG 给出准确描述，`turn/end` 为 `completed`。

全量回归：主 tsc 0、客户端 tsc 0、tsdown 0、Vitest **175 文件 / 1845 项通过**（`repair-artifacts/s12-*`、`s13-*`）。

## 追加：账号账本真实档案验收（2026-12-05）

真实档案上完整走了一遍“损坏 → 隔离 → 重建”：隔离文件 `accounts.json.corrupt-2026-12-05T07-02-21-880Z` 与改坏内容逐字节一致，主文件重建后账号仍在，`.bak` 未被污染。

同一次验收暴露了第二个缺陷：`accounts.json.lock` 的孤儿锁会让写入路径永久 fail-closed（原设计“绝不抢锁”），已改为“仅回收记录为同主机且 PID 确实不存在的锁”，并新增 `dsh-xdpool unlock` 手动兜底（`3098b77`）。全量 176 文件 / 1849 项通过。
