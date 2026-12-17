# DSH-XDPool 架构审计

**建议先处理三项可复现的风险。** 聚合配置的两次成功保存会互相覆盖，损坏原文的救援失败仍允许覆盖，会话固定账号可以越过积分保留额。三项应独立验收。先给真实入口补回归，再收窄写入和选号边界。当前没有证据支持一次性改写插件或替换存储格式。

## 审计范围与依据

- 时间为 2026-12-15，工作树 `fix/ui-mode-segmented-control`、HEAD `2ab116431eb55bdaf9448cdb308f7e5c72fec5ef`、源码 3.4.2。以下路径和行号按此版本。未改产品源码、配置格式、版本、测试、依赖、lib 或 vendor。
- [Git 与 PR 审计](git-pr-audit.md)中的 #291 已合入，合入点与当前 HEAD 树相同。北京时间 18:50–18:51 经 gh 复查，main 仍为 `168a964`，开放 12 项，5 项 DIRTY、7 项 BEHIND，头提交和检查结论未变。此时本地 main 落后 5。HEAD 到 origin/main 仍仅有 4 个发布文件差异。没有重新合并、变基或切分支的必要。
- 先完成[首次建档验收](aoci-acceptance.md)，再对照实际源码、注册点、测试和构建件。渠道包按装配点、相关片段、测试与基线指纹复核。未阅读用户账号数据。数值和实验条件见[验证记录](audit-evidence.md)。文中的“复现”均指隔离条件下的行为，“静态”指源码路径，“未核实”表示证据尚不足以断言线上影响。
- 本次 Magpie **产品后端**与 Codex 的 **研发 MCP** 分开验证。AOCI 由 Codex 直连。本会话已成功使用 AOCI、Magpie GitHub 分支查询、Memory 检索和 Web Search 公开查询。Magpie 0.1.6446 对应源码树的路径名、已列工具和按名称查询均未定位到独立 LayerFS 入口。其实际运行情况未核实。未调整 Magpie、Codex 登录、模型或请求路径。见[接入决策](aoci-integration-decision.md)和[部署](aoci-deployment.md)。

## 运行架构地图

箭头表示调用、数据请求或装配方向。三处入口由 [tsdown](../../tsdown.config.ts) 分别打包。下图不包含研发工具，动态注入和跨进程通信与下节的静态依赖分开看。

```mermaid
flowchart TB
    Browser["浏览器入口 client/index.tsx"] --> UI["模式感知的设置页与聊天额度浮层"]
    UI -->|同源管理接口| Mode["父级模式路由 / mode-controller"]
    UI -->|local| Web["web-status、专项路由"]
    UI -->|宿主 RPC| Pack["渠道包与宿主渠道服务"]
    UI -->|magpie| Proxy["magpie-mode 管理代理"]
    Host["Cordis / src/index.ts"] --> Mode
    Mode -->|local| Local["applyLocalLane"]
    Mode -->|magpie| Proxy
    Proxy --> Control["Magpie 控制面和网关"]
    Proxy -->|自有或复用| LLM["宿主 LLM 服务"]
    CLI["独立 bin.ts"] --> Core["createCore"]
    CLI -->|配对和迁移预演| Control
    Local --> Core
    Local --> Web
    Local --> Pack
    Local --> Jobs["scheduler"]
    Local --> Adapter["区域 adapter 与独立渠道适配器"]
    LLM --> Adapter
    Web -->|设置和查询| Core
    Web -->|写入后刷新| Store["aggregate.json"]
    Store --> Catalog["aggregate / combos / group-catalog"]
    Catalog --> Adapter
    Adapter -->|区域模型| Shim["分区 shim"]
    Adapter -->|独立渠道| Channel["各渠道上游"]
    External["外部兼容客户端"] --> Relay["relay"]
    Relay -->|国内回环| Shim
    Shim -->|池请求| Core
    Shim -->|组合及组成员| Catalog
    Shim -->|聚合或免费通道| Other["协议转换与各自上游"]
    Shim -->|宿主渠道| Pack
    Pack -->|账号源| Core
    Jobs --> Core
    Core --> Pool["账号池、目录、快照与分区上游"]
    Shim --> Book["实际会话路由与本次用量"]
    Book --> Web
```

### 模块、状态所有者及关键调用

| 边界 | 主责及代码证据 | 向外提供的行为与需保持的约束 |
|---|---|---|
| 装配和生命周期 | [apply](../../src/index.ts#L948)、[applyLocalLane](../../src/index.ts#L991)、[mode-controller](../../src/backend/mode-controller.ts#L117) | 父级保留模式接口，子级挂载实际服务。先展开运行配置，再决定模式。停止时释放本实例拥有的资源 |
| 程序入口与复用 | [bin](../../src/bin.ts#L48)、[命令分派](../../src/bin.ts#L842)、[createCore](../../src/index.ts#L870) | CLI 复用核心并单独应用忽略项。构建核心不自动起调度、网页和网关。维持可选宿主依赖和命令退出码 |
| 主账号池 | [accounts.scan](../../src/accounts.ts#L1249)、[acquire](../../src/accounts.ts#L2092)、[account-store](../../src/account-store.ts#L180)、[pack-accounts](../../src/pack-accounts.ts) | 合并发现、持久化及外部来源，按身份去重、分区。主档事务含队列和文件锁，遇损坏不能把空结果当作允许清空 |
| 渠道包与自有渠道 | [channels](../../src/channels.ts#L276)、[装配](../../src/index.ts#L2868)、[channel-lane](../../src/channel-lane.ts#L175)、[渠道名录](../../src/channel-roster.ts) | 区分名录、实际挂载、另一插件接管和真实在线。自有渠道有独立目录、存储、站点、额度和流式协议，不能用同一默认账号规则替换 |
| 模型与供应商 | [catalog](../../src/catalog.ts#L239)、[providers](../../src/providers.ts)、[aggregate](../../src/aggregate.ts#L494)、[adapter](../../src/adapter.ts#L422) | 分区目录叠加选择、图片能力及预算。适配器对宿主投影，刷新需同步更新 [profile 容器、对象与 provider 身份](../../src/adapter.ts#L543)。列表可见性与已知 ID 的执行能力分别判断 |
| 请求分流 | [国内回环](../../src/index.ts#L1793)、[国际回环](../../src/index.ts#L1832)、[relay](../../src/index.ts#L1853)、[shim](../../src/shim.ts#L1631) | 两区共享账号池与会话记录。relay 转向国内回环，聚合、免费和宿主渠道也在国内侧接线。外部共享范围单独控制，不能改变宿主目录 |
| 会话、用量及积分 | [session-route](../../src/session-route.ts)、[stats](../../src/stats.ts#L381)、[credit-today](../../src/credit-today.ts#L321)、[spend-report](../../src/spend-report.ts) | 固定意图、亲和和实际服务者分开。分开记录尝试和回合、实测与估价、分账号的支出和发放，缺失数据保留未知 |
| 自动化 | [启动](../../src/index.ts#L2841)、[scheduler](../../src/scheduler.ts#L522)、[task-events](../../src/task-events.ts)、[豆包任务](../../src/doubao-automation.ts) | 主池有六类任务、单独的计划槽和小时限制。任务事件与结果分开，手动、定时和各渠道活动的执行条件不同 |
| 本地管理 | [status-paths](../../src/status-paths.ts#L119)、[web-status](../../src/web-status.ts#L1298)、[路由组保存](../../src/index.ts#L2735) | 共享类型和路径、服务端参数检查、应用并回读设置、发布新快照。HTTP 成功后仍须检查业务状态及生效值 |
| 客户端 | [入口](../../src/client/index.tsx#L120)、[模式卡片](../../src/client/MagpieAwareCard.tsx)、[本地卡片](../../src/client/PoolCard.tsx)、[渠道详情](../../src/client/ChannelPoolSection.tsx)、[RPC](../../src/client/channel-rpc.ts#L120) | 设置页与聊天额度图标根据后端选择视图。渠道包桥可能延后就绪，保留完整响应封套。轮询须隔离过时请求，表单草稿不能被刷新覆盖 |
| Magpie 后端 | [magpie-mode](../../src/backend/magpie-mode.ts#L126)、[适配器](../../src/backend/magpie-adapter.ts)、[迁移计划](../../src/backend/migration.ts#L162)、[回退](../../src/backend/migration.ts#L236) | 区分 auto、own、reuse，网关健康和配对分开判断。预演先行，回滚仅处理本次成功导入项。不能释放外部所有者的 provider |

### 修改前要冻结的行为

1. **请求和模型名。** [外部 relay](../../src/relay.ts#L51) 只转发 `/v1/models` 与 `/v1/chat/completions`，省略 stream 时[补入 false](../../src/relay.ts#L465)。[内部直连](../../src/non-streaming.ts#L27)省略时仍走 SSE。保留显式布尔值、工具分片、纯工具回合、附件、取消和用量。对照 [流式](../../src/shim.ts#L2165)、[单文档](../../src/shim.ts#L2292)和[超窗恢复](../../src/shim.ts#L2408)。
2. **路由顺序。** [分发](../../src/shim.ts#L1631)先识别组或组合，再分辨聚合 `provider/model`、额外通道、宿主 `channel:model` 和区域池。失效组合不能回落到普通池。保留旧裸名、限定名和模型本身的斜线，向目标只传它需要的标识。预览不能推进轮转，已发正文的请求不能无条件换路重放。
3. **账号和积分。** 国内与国际的账号、冷却作用域及模型限制分开。首选、粘性和固定的优先级不能削弱账号资格。余额未知与已知余额为零分开，零价按当前账号和模型实时判定。按[上海日期](../../src/scheduler.ts#L522)的计划任务与[本地日期](../../src/credit-today.ts#L353)的日消耗各有语义。相同账号取观测扣减和非负余额差中的较大值。[积分、令牌、次数和其他单位](../../src/client/quota-aggregate.ts#L30)不混加。
4. **旧数据和界面。** 区分未设置、清空、零、空列表、从父级继承。保留未知顶层项、未知供应商、显式删除和多版本兼容读取。UI 以 [AGENTS.md](../../AGENTS.md) 为准，`.app` 只有侧栏、列表、主区三个直接子项，账号卡放在主区详情。不可把旧卡片直接挂回，不手改生成样式。
5. **变更的完成条件。** 依次检查持久化结果、运行时快照、模型目录通知、宿主和客户端重新读取。切换或卸载按所有权逆序释放。保留历史 #177 渠道成员、#191/#219 等量目录替换、#208 宿主依赖代际、#209 栅格和 #291 移动布局等回归场景。

## 依赖关系与耦合

以下以文件为单位。值边含本地字面量动态导入，类型边按声明或全部说明符的类型标记判定。图中选取关键边，实线为值依赖，虚线为类型依赖。

```mermaid
flowchart LR
    B["bin.ts"] --> I["index.ts"]
    I --> Ac["accounts.ts"]
    I --> Sh["shim.ts"]
    I --> Ag["aggregate.ts"]
    I --> We["web-status.ts"]
    We --> Sp["status-paths.ts"]
    Sh --> Ag
    Ac --> Up["upstream.ts"]
    Ac --> As["account-store.ts"]
    As -.-> Ac
    Up -.-> Ac
    Up -.-> Ta["task-events.ts"]
    Ta --> Up
    Ta -.-> Ac
    Ag --> St["store.ts"]
    St --> Co["combos.ts"]
    Ag --> Co
    Ag --> Gc["group-catalog.ts"]
    Gc --> Co
    Co -.-> Ag
    Ui["client/index.tsx"] --> Ma["MagpieAwareCard.tsx"]
    Ma --> Pc["PoolCard.tsx"]
    Pc --> Ch["ChannelPoolSection.tsx"]
    Pc --> Ap["AggregatePage.tsx"]
    Ch --> Sp
    Ap --> Fc["free-catalog.ts"]
    Fc --> Fu["free-upstream.ts"]
    Fu --> Ag
```

| 观测 | 结果及解释 |
|---|---|
| 产品节点 | src 中 217 个文件加根级 pi-ai-generation.ts，共 218 个。值图 483 条唯一有向边，未发现静态值循环。计入类型后 584 条，出现两个各四文件的强连通分量 |
| 类型耦合 | [accounts](../../src/accounts.ts#L18)、[account-store](../../src/account-store.ts#L20)、[upstream](../../src/upstream.ts#L15)、[task-events](../../src/task-events.ts#L16) 一组。[aggregate](../../src/aggregate.ts#L43)、[store](../../src/store.ts#L35)、[combos](../../src/combos.ts#L37)、[group-catalog](../../src/group-catalog.ts#L11) 一组。双向类型约束影响修改范围，未证实模块运行时初始化成环 |
| 入口可达 | 宿主 137、CLI 138、浏览器 84，均含自身，有重叠。客户端触及 22 个 client 目录外节点。三入口值图并集缺 17 项。动态渠道包、Electron 以及宿主注入另查，不能按不可达直接删除 |
| 高扇入 | status-paths 36、ignored 16、origin-trust 12。共享契约及路径的微小修改影响众多调用方，先冻结输入和输出示例 |
| 高扇出 | index 69 个直接值依赖、3,520 行。PoolCard 21 个、2,568 行。ChannelPoolSection 17 个、4,854 行。web-status 14 个、2,239 行。shim 12 个、2,552 行。另有 upstream 3,153 行、accounts 2,733 行、scheduler 2,065 行。按变更原因拆分，行数只用于定位 |
| 测试 | 235 文件、38,717 行。179 文件直接导入产品值。56 文件没有直接值导入，其中 55 个含读文件调用文本。不能据此换算行为或行覆盖率 |

## 风险与技术债

编号供[路线](refactoring-roadmap.md)和以后独立修复引用。E01–E08 对应[隔离实验](audit-evidence.md)。各条的验证是修复后应满足的条件，当前未实施修复。

### P0　数据完整性与严重行为偏差

#### F01　并发保存可丢字段或破坏整个聚合文件 · 复现 E01

- **证据与成因。** [组合](../../src/store.ts#L430)和[组](../../src/store.ts#L444)各自读旧快照再整体写回。[供应商变更](../../src/store.ts#L319)、[清除](../../src/store.ts#L405)、[总开关](../../src/store.ts#L415)及[网关](../../src/store.ts#L471)操作共用此文档。[写入](../../src/store.ts#L274)使用相同临时路径，重命名只保护单次换档。先读后改没有互斥，写入者还会争用同一临时文件。
- **影响。** 两次成功回执可能只保留一个修改。晚间复核 12 轮中有 1 轮磁盘 JSON 无法解析，另外 11 轮只保留一个字段。实验只写入虚构组和组合，未观察真实用户数据。其他字段有共同风险，未逐类复现。
- **建议与验证。** 让同一路径的所有局部更新在同一事务中重读最新快照、变更、保留未知项、写独立临时文件并发布。显式全量替换保持原语义。先证明同进程，再单独证明跨进程。测试并发异字段、同字段顺序、失败后下一写入、不同目录互不阻塞。成功后须能独立解析，两个异字段同时保留，串行对照不变。

#### F02　损坏原文尚未救援就允许覆盖 · 复现 E02

- **证据与成因。** [读取](../../src/store.ts#L171)容错返回空配置，[保护函数](../../src/data-guard.ts#L22)在无需备份或复制失败时均可能返回空值，同名文件存在即复用。[写入者](../../src/store.ts#L287)未核对救援是否成功。
- **影响。** 下一次保存可能替换唯一原文。原有未知字段和其他配置失去恢复依据，F01 产生的坏文件也可能触发此路径。
- **建议与验证。** 写前区分不存在、可读、损坏、系统读失败。确需救援时用不覆盖的唯一副本并比对原字节。无法证明已保存则拒绝改写并反馈，避免日志包含内容。测试正常、丢尾、同名碰撞、复制失败与读取失败，失败前后原件逐字节一致，正常兼容迁移不退化。

#### F03　固定账号不遵守积分保留额 · 复现 E03

- **证据与成因。** [固定选号](../../src/shim.ts#L547)独立检查停用、失效和冷却后提前返回，未复用[主池可用性](../../src/accounts.ts#L1650)与[保留额判断](../../src/accounts.ts#L2448)。[普通分支](../../src/shim.ts#L561)才有本次零价确认。[组合成员](../../src/shim.ts#L1444)、[直连](../../src/shim.ts#L1796)与[重选](../../src/shim.ts#L2023)共用该函数。
- **影响。** 余额 5、保留额 10、正价模型，未固定时 402、模拟推理 0 次，固定后 200、未查价且模拟推理 1 次。存在超出用户预期消耗的风险，未发生真实扣费测试。
- **建议与验证。** 固定只影响合格候选的顺序。复用可用性和当前账号实时零价判断，固定项不合格时按原有规则回退，不清空固定意图。覆盖无余额读数、等于下限、正价、变化、未知、取消、零价、冷却、跨区、备选可用和全池受限。断言真实命中、查价次数、模拟调用次数及状态码。

### P1　核心功能、生命周期和高风险耦合

#### F04　各账号文件的更新边界不一致 · 讯飞复现 E02，其余静态

- [讯飞保存](../../src/astudio-store.ts#L59)持有路径锁，移除和局部更新未走同一入口。持锁时保存阻塞而删除已完成。[百智云](../../src/baizhi-store.ts#L55)、[MonkeyCode](../../src/monkeycode-store.ts#L56)的移除和保存、[Marvis](../../src/marvis-store.ts#L70)以及[豆包](../../src/doubao-store.ts#L154)多处读改写也需分别检查。共同风险是交错写入导致旧记录复现或另一项更新消失。只证实讯飞互斥范围不同。
- 每次仅收紧一个渠道的一份存储。按当前站点、身份和默认次序制定保存、删除、更新并发矩阵。用受控屏障和独立读取断言结果，保留旧版兼容目录。区分 [进程内串行](../../src/store-lock.ts)和跨进程保护，禁止推断其他渠道都已损坏。

#### F05　注册与释放不成对 · 部分复现 E06

- [今日消耗](../../src/web-status.ts#L1365)与[支出](../../src/web-status.ts#L1389)注册后未进入[清理表](../../src/web-status.ts#L2206)。模拟释放后 32 条剩 2 条，再注册被拒。[MagiCrew](../../src/magicrew-routes.ts#L387)返回双站清理函数，[调用方](../../src/index.ts#L2195)未接收。10 条路由需显式清理才归零，模式重挂可能遇到重复路由。
- [失败清理](../../src/index.ts#L3183)比[正常清理](../../src/index.ts#L3323)多六个适配器释放句柄。[聚合订阅](../../src/index.ts#L3294)和[免费订阅](../../src/index.ts#L3319)丢弃解除函数。已安装的 dsh-llm 0.1.5-rc.2 在 lib/index.js 1780–1792 自行登记 effect。真实宿主是否残留适配器或订阅未核实，不宜盲目二次释放。
- 先补对应路由回收，再逐项记录资源所有者及自主释放情况。在真实注册器和隔离宿主中分别重复挂载、卸载、半途失败和切换，要求路由回到初始集合，旧监听不响应，外部资源保留。

#### F06　模式切换回执可能与运行实例脱节 · 复现 E06，异步就绪未实测

- [控制器](../../src/backend/mode-controller.ts#L117)重挂失败后仍报告已回滚，同模式短路只看 mode。双挂载失败后测试中活跃实例为 0，重选原模式仍返回 unchanged。[入口](../../src/index.ts#L960)异步启动 [Magpie 服务](../../src/backend/magpie-mode.ts#L508)时没有等待就绪。[客户端](../../src/client/mode-switch.ts#L55)保存偏好失败仍按运行切换成功处理。用户可能见到空面板或重启后模式变化。
- 分开追踪目标、活跃句柄、就绪、偏好落盘。只有实存实例满足条件才允许 unchanged，失败走原有错误通道。先测双失败及重试，再分开测延迟失败、释放中重入、预检失败、旧后端 404 和偏好拒写。禁止静默回落到另一后端。

#### F07　路由组保存成功但目录没有更新 · 复现 E04

- [保存](../../src/index.ts#L2735)会等待刷新，[刷新](../../src/aggregate.ts#L494)比较普通 chains，却保存包含 groups 的 allChains。只有组变化时可能漏发，已有组时又可能重复发。[轮转清理](../../src/combos.ts#L610)使用普通组合列表。目录读取还会等待[宿主列表](../../src/index.ts#L1730)，晚到的旧刷新能覆盖新快照。影响选择器、网关和轮转次序。
- 先统一比较与发布的完整快照，再单独处理并发次序和有效轮转键。用实际保存路由验证仅增改删组、同数替换、无变化、重叠刷新。新组应立即可查，变化只通知一次，未变不通知，预览与刷新不能重置或推进有效游标。

#### F08　组输入校验与嵌套执行不一致 · 复现 E04/E05

- [通用读体](../../src/web-status.ts#L401)排除数组，[组路由](../../src/web-status.ts#L1989)却提示支持裸数组。[存储](../../src/store.ts#L444)规范化后能保存环，直到[目录校验](../../src/group-routing.ts#L147)才拒绝发布。[子组展开](../../src/group-catalog.ts#L39)直接取下一层原始成员，停用或 off 项仍可被父组包含。隐藏是否仅指列表展示未核实。
- 保持对象封套可用，先明确数组兼容范围。按编辑和执行分别校验，拒绝无效变更时保留原文，旧无效数据仍允许查看修正。覆盖缺失引用、空组、环、自引用、停用子组、单项停用、隐藏和超过一层嵌套。深度及隐藏语义须先裁决。

#### F09　组策略展示与执行顺序不同 · 复现 E05

- [声明与排序函数](../../src/group-routing.ts#L20)支持五种策略，[目录映射](../../src/group-catalog.ts#L66)只保留 round-robin，其余落入 fallback，经[组合执行](../../src/shim.ts#L1238)。[界面](../../src/client/RoutingPage.tsx#L458)把非轮转项显示为额度优先，旁边组开关没有写入回调。给定价格时 free-first 函数和实际成员顺序可相反。
- 先如实标识已生效的行为，记录只读状态。价格来源、未知值处理及选择策略影响费用，须独立审批后才能启用。用同一组有价、免费、未知和不可用成员核对标签、预览、实际首选和回退顺序，不以排序函数测试替代整条链。

#### F10　空列表在不同模型选择路径含义不同 · 复现 E05

- [主池规范化](../../src/catalog.ts#L384)与[配置应用](../../src/index.ts#L1216)令兼容空列表表示全选。[桥接](../../src/model-switch-bridge.ts#L87)和[渠道包](../../vendor/channel-pack/pack.js#L29905)保留显式全关语义。两模型样例空数组显示 2 比 0。[当前页面](../../src/client/ChannelPoolSection.tsx#L2511)已用 `__none__` 表示主动全关。旧配置和直接调用者有差异风险。
- 保留各边界含义，列出按区域、版本和调用方的转换表。分别测试缺省、空数组、单选、全选、全关哨兵、图片空值、豆包禁用集与外部共享空表，往返重启后验证宿主、页面与网关。禁止把所有字段统一改成空即全关。

#### F11　手动入口和计划任务可以重叠 · 复现 E07

- [实际 HTTP 接线](../../src/index.ts#L2346)调用 [startRun](../../src/scheduler.ts#L892)，仅检查手动在途状态。另一入口 [startRunNow](../../src/scheduler.ts#L926)还检查定时 busy。暂停的模拟定时任务中，两种入口分别接受和拒绝手动任务，前者出现同时进入同一工作函数的现象。可能重复执行、覆盖收益状态。
- 用同一准入规则覆盖两种进入顺序，保留强制、全部任务与同小时处理语义。固定时钟，用可暂停替身测试手动先到、计划先到、异常和取消，重叠时最多一个工作函数，回执符合真实启动状态。#276 只对照这一点，界面和其他失败策略另审。

#### F12　异步账本回填覆盖实时样本 · 复现 E07

- [启动回填](../../src/index.ts#L3423)异步读取，[回填函数](../../src/credit-report.ts#L290)读取后重置并重新写入[记录器](../../src/stats.ts#L381)。中途插入的不同模型实时样本消失。汇总行和真实回合粒度不同，直接拼接容易重复统计。确认的是内存统计窗口，未发现磁盘账本被此路径删除。
- 明确历史截止点、重叠区间、实时记录来源与去重依据。先验证可区分性，再选分层查询或受控合并。不够区分时保留实时记录并显式说明历史不完整。测试慢读取、空历史、重入、跨午夜、失败、同一回合重试和不同渠道同名。实时样本不丢，已计部分不重复。

#### F13　渠道临时失败被当成空目录缓存 · 复现 E08

- [fetchRows](../../src/channel-lane.ts#L219)把查询异常转为空列表并按正常 TTL 缓存。[宿主名录汇集](../../src/index.ts#L1774)接不到此类单渠道异常。模拟上游已恢复，59,999 ms 仍无模型，可能使组合暂时失去成员。#272 讨论的渠道包让位是另一个触发点。
- 区分成功空表、未登录、卸载、短时失败和渠道接管。只在归属和可用状态可证实时考虑短期复用，不得在退出后继续展示旧账号模型。用可控时钟和并发请求核验失效、恢复、去重、退避与重挂。

#### F14　免构建安装的版本与源版本不同 · 已对照构建

- [Git 约定](../../.gitignore#L3)保留 lib 供免构建安装。源码 [POOL_VERSION](../../src/version.ts) 为 3.4.2，仓库内三份 JS 为 3.4.1，临时构建为 3.4.2。[发布流程](../../.github/workflows/release.yml#L104)会重建，不能据此断言 npm 发行物版本错误。直接使用 Git 产物可能显示旧版本，影响更新判断。
- 在隔离构建后比较清单、声明、三入口常量与实际打包内容。分别验证 Git 安装和发布包。修复时另开版本或产物维护单元，先选定发布基线。本轮按要求保留现有文件。

### P2　维护成本与回归风险

| 编号和性质 | 代码证据、原因和影响 | 修改建议与验证 |
|---|---|---|
| F15　渠道策略保存失败不提示，复现 E07 | [写入](../../src/channel-usage.ts#L93)吞掉异常，[路由](../../src/channel-usage-route.ts#L101)仍返回 HTTP 200 和旧状态，[客户端](../../src/client/ChannelPoolSection.tsx#L2012)只按 HTTP 判断。实际策略和刚选择的策略可能不同 | 保持成功响应形状，使用已有失败通道，回读持久值和运行值。分别测试不可写、清除覆盖、空串、继承和重启，失败时界面显示旧值和原因 |
| F16　历史数据根分叉，复现 E07 | [主目录](../../src/ignored.ts#L43)默认使用用户目录下的 .dsh/.xdpool，[聚合目录](../../src/store.ts#L107)默认在 .xdpool，空串还会返回无路径。[升级备份](../../src/pre-update-backup.ts#L164)已考虑双根。简单合并会令旧设置消失 | 先固定查找、写回、备份三张路径表。用临时家目录覆盖未设、空串、显式、两个目录同时存在和回滚。沿用已有路径，任何搬迁须另行审批 |
| F17　客户端导入链越过运行环境，静态及构建 | [聚合页](../../src/client/AggregatePage.tsx#L51)为两个纯函数引用 [free-catalog](../../src/free-catalog.ts#L18)，再到 [free-upstream](../../src/free-upstream.ts#L41)、aggregate 与 store。摇树后当前纯度测试通过。另有 [CreditDot](../../src/client/CreditDot.tsx#L34) 及 [MagpieAwareCreditDot](../../src/client/MagpieAwareCreditDot.tsx#L9) 引用 react-dom，包未直接声明，构建保留外部 require。实际宿主解析未核实 | 先独立验证宿主加载器，不能贸然打包第二份 React。将浏览器确需的两个纯函数及最小数据移到无 Node 依赖的共享文件。比较构建前后导入链、客户端纯度、双端类型、宿主真实加载和浮层挂卸 |
| F18　装配与状态逻辑集中，静态 | [index](../../src/index.ts#L991)兼顾配置、装配、回调、清理，[web-status](../../src/web-status.ts#L1298)同时解析请求和编排操作。[PoolCard](../../src/client/PoolCard.tsx)与[渠道面板](../../src/client/ChannelPoolSection.tsx)跨越轮询、快照、表单与展示。多处维护同一生命周期，F05、F07、F15 是具体交界处 | 仅在相应行为测试齐全后，分别提取一组路由、一个资源所有者或一个查询状态。旧入口转发，保留调用签名和注册顺序。比较注册集合、请求次数、实体归属、过期响应、卸载和重挂，类型环只在改到该契约时顺带复核 |
| F19　设计稿链无法在本检出重现，静态 | 检出缺 xdpool-design。[提取脚本](../../scripts/extract-design-css.mjs#L13)只导入读写却[调用目录枚举](../../scripts/extract-design-css.mjs#L72)，异常被捕获。输入及[输出](../../scripts/extract-design-css.mjs#L321)、[图标工具](../../scripts/make-rail-icons.mjs#L45)写死旧机器目录。存在漏提取或误写其他副本风险，未运行 | 先确认同版设计源及归属。工具在临时目录验证路径、缺输入报错、内联样式和二次生成一致性。UI 修改前再验 1280 / 390、亮暗、抽屉、焦点、三列和单列，无溢出、重叠或固定栏遮挡 |
| F20　渠道包来源与补丁不可完全复建，静态 | [声明](../../vendor/channel-pack/NOTICE.md)列出的源码和构建命令缺失。[旧选择补丁](../../tools/patch-pack-lane-selection.mjs)与[极性修正](../../tools/patch-pack-lane-polarity.mjs)有顺序依赖，[当前消费者](../../vendor/channel-pack/pack.js#L29894)使用禁用集。只重放前者有反选风险。整包超过 AOCI 单文件上限 | 不执行历史补丁，不直接替换 vendor。先取得精确上游、WASM 与可复建输入、补丁顺序。隔离比较指纹和行为，验证十处消费者、去重挂载、缺包和旧选择兼容。维护策略见[首次验收](aoci-acceptance.md) |
| F21　部分测试复写逻辑，静态及 E04/E08 | [设置核验](../../tests/settings-write-verification.test.ts#L45)、[豆包选择](../../tests/doubao-model-selection.test.ts#L32)在测试内模拟关键逻辑。[备份测试](../../tests/backup-encryption.test.ts)偏文本检查。[CI](../../.github/workflows/ci.yml#L73)允许客户端类型失败。现有单项通过仍遗漏组合行为 | 保留有价值的结构约束，新增调用实际产品入口的回归，先覆盖 F01–F03 和 E04。备份往返还须覆盖浏览器存储和交互取消。CI 门槛单独评审，先证明干净环境双端稳定 |
| F22　接口资料与真实注册偏离，静态及 E06/E07 | [API 概览](../API.md#L4)写约 27 条，E06 的本地注册器为 32 条。[任务表](../API.md#L48)漏 travel、compensation，[渠道前缀](../API.md#L65)及 [Magpie 提示](../../src/backend/magpie-mode.ts#L509)仍用旧路径。实际见[常量](../../src/status-paths.ts#L33)和[任务枚举](../../src/status-paths.ts#L1551)。可能导致 404 或误读启动回执 | 按父级、本地、Magpie、各渠道和 RPC 拆开核验，在文档列动词、入参、错误、版本和例外。用捕获注册、实际请求流及 `ok=false` 回包对照。先修文档，产品提示另列，不新增旧前缀别名 |

### P3　低优先级整理

| 编号 | 证据、成因及影响 | 建议与验证 |
|---|---|---|
| F23　未接线实现容易误导维护 | [服务端备份存储](../../src/backup-store.ts)提供实现，未在三入口值依赖中发现挂载。现行 [备份面板](../../src/client/BackupPanel.tsx#L37)走浏览器 [IndexedDB](../../src/client/backup-history.ts)。两个位置的保留策略不能证明数据互通 | 先给出真实入口和存储归属。逐个复查其余不可达项的动态引用、宿主扩展点、测试与历史消费者，确认无依赖后再单独申请归档。当前不删除、不自动挂载 |
| F24　旧辅助脚本可能误操作其他检出 | [迁移脚本](../../_remap.mjs)和[旧验证入口](../../_quick-check.cmd)带历史机器目录或 Git、复制副作用，容易与当前工作流混淆 | 在开发说明列出只读检查与具有副作用的工具，先查 CI、包清单和人工使用方。仅静态核对，不执行或删除历史脚本 |

## 审计结论与交接

- 24 项中 P0 三项、P1 十一项、P2 八项、P3 两项。高优先级来自数据和行为证据。大文件、类型环和不可达项本身不构成重写或删除理由。
- 两端类型检查通过，隔离构建成功并保留两条警告。现有选测 192/235 个文件、2,118 项通过，首轮临时观察 19/20，路由组可见性断言失败。晚间小样本另计，四组观察均可重现异常行为。未运行全量、真实登录、真实宿主全流程、线上计费、实际更新和双宽度渲染。
- 本阶段仅新增本文和[验证记录](audit-evidence.md)。本机检查点属于临时证据。Git、PR 和索引治理分别核验，测试通过不能替代其余验收。下一阶段仅制定[重构路线](refactoring-roadmap.md)，待维护者确认后才实施。
