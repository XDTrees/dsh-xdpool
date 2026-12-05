# dsh-xdpool 社区 PR 本地整合计划

日期：2026-12-05（Asia/Shanghai）。阶段 2 交付；独立贡献者，仅本地工作。

## 基线、证据与执行边界

- 基线及当前 HEAD：`81cb4e0fa08d4ee46eac9d9308c09a13844cf7ae`，`main`，3.0.7，未产生修复提交。
- 继承 [前期审查](../dsh-xdpool-review.md)、[阶段 1 基线](BASELINE_TEST_REPORT.md) 和 [工作记录](WORKLOG.md)。不重新盘点 GitHub；远端状态仍是前期快照，不能据此判断现在是否开放/合并。
- 本地共有 82 个 `origin/pr/*` refs。本阶段定向读取六个重点 PR 的差异，并核对 #191 路由补丁和 #144 显式非流式实现；没有全量审计其他 refs。
- 六个重点 PR 的 merge-base 均为上述基线，head 均不是 main 的祖先。这个事实不证明补丁尚未被等价吸收，以下分类依据实际代码。
- 工作区延续阶段 1：四个 lib 文件显示 M，但内容 diff 为空，归一化 blob 与 HEAD 一致；已有两个报告及日志未提交。未发现新增用户源码修改。本阶段仅新增本计划、更新 WORKLOG。
- 未切换分支、创建 worktree、cherry-pick、merge、改源码或测试；未执行社区分支测试。阶段 1 的 161 文件 / 1753 测试通过仅属于 main，不能转写为这些 PR 已验证。
- 未调用 GitHub MCP、gh/API、fetch/pull/push 或远端写接口。下文 PR 链接仅为来源标识，未联网访问。

分类：A＝当前已解决，不重复处理；B＝本地补丁核心可复用，仍需本工程回归验证；C＝部分有效，提取并补足；D＝当前整包存在阻断缺陷，不直接吸收；E＝目前没有已确认有效的对应本地修复，独立实现。E 不表示已经穷尽所有历史分支。分类按问题/子改动给出，同一个 PR 可以同时含 B、C、D 项。

## 社区来源登记

后续复用代码或测试时，提交正文记录 `Source-PR` URL、`Source-Commit` 完整 SHA 和提取范围；按实际贡献保留作者归属。整提交复用保留原作者，改写/拆分时在正文说明来源，必要时使用经本地提交元数据核实的 Co-authored-by，不把本地提交者代称为维护者。

| PR 来源 | 本地 ref / head | 提交及作者（本地元数据） | 相对 merge-base 的范围 |
|---|---|---|---|
| [#235](https://github.com/XDTrees/dsh-xdpool/pull/235) | `origin/pr/235`；`2dc5854fade6edee01502bcc366c812b10dcab2e` | 实质修复 `d3b764815f5ea80480c3413a887d78135c6de9ee`，zhaolanbaobao；head 为 zhaoqianguo 的空 CI 提交 | 3 文件，+146/-15；catalog、入口、6 个新测试 |
| [#237](https://github.com/XDTrees/dsh-xdpool/pull/237) | `origin/pr/237`；`e413bc7e4fe4eea037fb5df485493d159d2acad3` | 同 head，Icdi-YHY | 仅 `vendor/channel-pack/pack.js`，+66/-18；无新测试 |
| [#238](https://github.com/XDTrees/dsh-xdpool/pull/238) | `origin/pr/238`；`a460507333e4e07e5ebeb4b689ddfb1e778ed937` | `ecb5af1fe74515437d44cd2f43d22262c6f85dc4`、head，lrc | 13 文件，+847/-199；含 lib、UI、设置、来源信任、启动扫描 |
| [#232](https://github.com/XDTrees/dsh-xdpool/pull/232) | `origin/pr/232`；`457f68ddbaf9ab5c515d3f70000916a5123cca7a` | 同 head，Bubble8620 | 仅 scheduler，+91/-12；无测试 |
| [#227](https://github.com/XDTrees/dsh-xdpool/pull/227) | `origin/pr/227`；`1a8816d4f720ec64dd436b8eca53939426d07eac` | 计算 `e4836c4fe0df10ca546a9dca87a18d310471fc99`；布局为 head，cheng1nuo | 2 文件，+55/-20；组件及直接修改生成 CSS，无测试 |
| [#224](https://github.com/XDTrees/dsh-xdpool/pull/224) | `origin/pr/224`；`742c55907b87a39159b7735be5224947ffedc00e` | 下表七个提交，作者元数据均为 `admin <admin@local>`，不能据此推断其 GitHub 身份 | 23 文件，+3856/-176；含 lib、会话归属、选号、恢复提醒及测试 |
| [#191](https://github.com/XDTrees/dsh-xdpool/pull/191) | `origin/pr/191`；`1260021777d3ca2f060550c022dc25fb2ea006fb` | 核心 `0d0f63c203e9cbe117ebf7416c9f61505f604a0c`、head | 旧 merge-base `1a0e51bf98e03f9fe6630971afdcba2b38778b52`；三点 diff 含旧发布等 18 文件，不能整体套用 |

#224 的提取索引（按原提交顺序）：

| 提交 | 功能 | 处理 |
|---|---|---|
| `ce855b2d0e64e44de9df302a2bd52896f38b6d1d` | 6004 限流分类 | 与会话 UI 分离，先复现状态码和业务码优先级后决定是否单独提取 |
| `6ef0d273d18a4aef68da1b6745ef8663fc923c3a` | 会话归属表、传递和记录 | 第一组候选；核查写入时点与会话标识 |
| `9e49869dfb9660d3370a2e9f719c2536563869a1` | 输入框归属展示 | 归属服务验证后再迁移 UI |
| `3bf1cb16a7d4b8a0a0451643f355176cfee0efab` | 构建产物 | 不复制旧产物，基于最终源码重建 |
| `a9c12880fdd45fa08d97ea6a198a2bc91143319b` | 强制账号与常驻归属 | 选号新行为，单独设计、回归 |
| `6bdeec43cd1d44f17920965d076ff7d884cc9ae9` | 固定/解固定与取消自动切换 | 须先消除绕过池校验与提示不一致 |
| `742c55907b87a39159b7735be5224947ffedc00e` | 免费额度恢复提醒、一键切回 | 最后处理，不作为核心 Bug 修复的前置 |

## 六个重点 PR 的吸收决策

### #235：图片模型空数组，整体 C，局部 B

对应 #212 / #235。当前 `src/catalog.ts:241` 对任何已存在的 `imageModelIds` 建 Set，`[]` 会覆盖上游全部图片能力；`src/index.ts:713` 仍默认 `[]`，legacy fallback 保留该空值，核心缺陷未消失。

可复用 `d3b7648…` 中空默认值清理、catalog 行为测试与 fallback 思路；不直接把“所有 [] 均跟随上游”当作最终完整契约。PR 的 6 个用例中，3 个是 catalog 行为测试，另 3 个主要检查入口源码字符串，不能代替配置回读和迁移行为测试。

阶段 4 先明确未配置、显式关闭、上游 true/false 三者的表示。建议通过最小显式状态表达主动关闭，历史默认空数组迁移为跟随上游；历史 [] 无法可靠辨别是默认还是主动全关，须在迁移说明及测试里明确这一行为影响，不能声称无损恢复历史意图。非空选择和分区域配置应保持。若最终不用新字段，也必须有可区分全关的表达，不能只换注释。

依赖：阶段 3 数据可靠性；#238 的部分设置保存必须沿用此语义。风险：高，影响用户已保存选择。验收包括 schema→保存→回读→catalog/adapter，区域间隔离、重启、全关、上游显式 false；与 #239、#215 分别测试。

### #237：CodeArts ID/容量核心 B，完整适配 C

当前 `normalizeModelId()` 仍剥离 `-NNNN`，`parseModelInfo()` 丢弃远端容量；PR 正好命中。计划以 `e413bc7…` 的原始 ID 和有效远端容量优先逻辑为基础，新增行为测试后复用。

需要补足：`listModels.maxTokens` 仍用常量而 `resolveModel.defaultMaxTokens` 读远端；stream 发送端仍有常量上限，三者须核对一致；上游显式 `supports_images:false` 被丢弃、静态表可继续宣布支持，不能只保存 true；benefit 分类沿用数字后缀启发式，只能保持兼容并说明依据，不能当真实权益证明。

依赖：目录与输出容量契约；无需等 #215 才能独立修 ID/容量。风险：中；vendor 仅有 bundle，参见下方缺失资源。测试覆盖 tagged ID、不带 tag、重复 ID、无效/有效容量、离线 fallback、list/resolve/实际请求 ID 与 max_tokens 一致。真实上游鉴权未测。PR 不解决图片附件传输，也不解决国际站。

### #238：整包 D，可信的子改动按 C 提取

对应 #205/#214/#218/#243 的账号状态问题簇，以及 WorkBuddy lane 开关。当前 UI 仍对 pool-owned lane 使用 pack 数据，而 pack 挂载时让出这些 lane；读写插件自身 status/save 路由方向有价值。

建议独立拆分：① pool-owned lane 的账号/模型权威数据源；② 部分设置保存与异步回读；③ label、签到和余额展示；④ pack 就绪后的扫描生命周期。阶段 3 只处理确有必要的数据源边界，视觉及剩余生命周期在阶段 7 处理，避免两个阶段重复管理一份账号表。

阻断与修正要求：

1. `src/origin-trust.ts` 的 `if (origin === 'null') return true` **不吸收**。opaque origin 不能证明来自桌面宿主；普通页面可产生相同字符串。自定义 `dsh-app://app` 的分支也须核实宿主来源与鉴权，不能仅凭 PR 注释视为安全保证。保留当前拒绝边界，若确需桌面支持，独立实现可验证来源/认证及反例测试。
2. 每次保存区域选择都镜像覆盖三个共享 legacy 键，会污染另一尚走 fallback 的区域；去掉无条件镜像，测试国内/国际交错保存、未初始化区域、重挂载及部分失败。
3. `imageModelIds: []` 的默认合并必须与 #235 的最终契约一致；客户端模块级缓存不能在旧快照上回写已由另一页面更新的图片选择/容量。部分更新应由服务端在明确事务边界内合并。
4. 等待 pack 的轮询及 4 秒补扫缺少卸载取消，旧实例可能继续 scan/写盘，补扫异常被吞；须绑定 effect/取消机制，并与阶段 3 持久化事务配合。
5. 不接受把“未取得余额”统一显示为 0。PR 对缺少豆包窗口也直接造 `{total:0}`，须区分已知为零、加载中、错误与未上报。`credits.total` 是否代表可用余额，也要按契约核对。
6. 按账号 ID 而非 nickname 去重方向合理，但必须明确 ID 的 provider/region 作用域，不能合并不同地区或不同账号；CreditDot 两区域合并与 #224 的会话状态须组合测试。

测试事实修正：本地 diff 中 `tests/pack-accounts.test.ts` 仅修改 3 行（增加 waitMs=0 及调整断言文字），没有新增延迟挂载场景。前期报告“新增测试主要是 pack 账号等待场景”的表述不精确，以本次实际 diff 为准。lane 保存、跨区域、来源信任和卸载均需补回归。风险：高，不允许整包 cherry-pick。

### #232：调度节奏 C

对应 #231，关联 #221/#222。当前账号间隔默认 800ms；PR 增加 6–12 秒间距与 slot 偏移，可提取为缓解措施。slot 哈希仅含日期小时，未含实例或任务种类，不能宣称跨实例分散。

阶段 7 在现调度生命周期下重做小补丁：明确稳定实例标识的持久化/作用域与时区，随机源和时钟可控，零值配置、上限、错过槽补跑、busy、手动任务、停止/重启均有行为测试。另核验注释所谓“jitter=0 恢复原节奏”：实际 base 仍为 6000ms，不能沿用该表述；如要恢复 800ms 需要明确 base 参数。不得把抖动当作已证明的封禁解决方案。

依赖：阶段 3 账号一致性；与精确执行 job/force 的 #222 分开提交后组合验证。风险：中高，延长调度周期，可能影响追赶及停止响应。PR 无新增测试。

### #227：金额核心 B，整体 C；直接 CSS 不吸收

当前组件仍将 `remaining` 按百分比乘 total，绝对值 1748/1900 会错成 33212/1900。复用 `e4836c4…` 的量纲区分思路，先核验各渠道 unit/amount/remaining 的契约，并补无 total、零 total、非有限值及真正为零的行为测试；不默认把 `quota` 等模糊单位都视为百分比。

`1a8816d…` 的限高/换行须在设计源中重做，再提取；不能直接复用对 `src/client/design-css.ts` 的手改。是否隐藏已耗尽分包与修金额分离，不用过滤掩盖异常。阶段 7 可先独立提交计算修复，布局待设计源恢复后做 1280 / 390 真实渲染。依赖：统一余额契约，避免和 #238 的“未知=0”混入。风险：金额中，布局中；缺设计源见下文。

### #224：整体 C；选号分支目前存在 D 级阻断

不以原 PR 标题概括其七次提交，按来源索引拆成限流分类、只读归属、选号、恢复提醒。可提取有界归属表、会话头传递和真实服务者展示；不引入第二套凭据持久化，也不把 label 当稳定账号标识。

增量发现需在吸收前处理：

- `acquireForRequest` 的 pin 分支直接返回 `pool.list()` 中的账号，未经过主池 `acquire()` 的 `ensureFresh()`、余额保留门槛等检查；注释称与主池可用性一致并不成立。须复用主池的统一资格/刷新边界，验证刷新失败回退、禁用、移除、低余额、过期及跨区域情况。
- UI 写“固定，不会自动切换”，实现却在 pin 不可用时 fail-open 自动选号，必须先确定并统一用户行为。不能承诺锁号同时暗中切号。
- session header 允许 `x-client-request-id` 回退，需实测不同宿主是否把它当稳定会话 ID，不能把每请求 ID 当会话 ID。渠道链成员同样要验证标识贯穿全路径。
- 部分归属记录发生在 result.ok 或缓冲返回后；取消、流中失败、重试的实际归属与“成功服务”定义须统一，不把仅建立连接当完成。
- pin body 上限确有 1024 字节，但超限与非法 JSON 均返回 undefined，handler 实际统一回 400，**并非注释所称 413**；补明确状态码/流读取测试。
- `switchToFreeAccount()` 未等待 pin POST 就设置“已固定”成功提示；先显示成功再报告失败不可接受。切回按钮当前只固定账号，没有切换 model；文案不能承诺已切到免费模型。会话切换与迟到 poll/POST 也要防止旧结果覆盖新会话状态。

阶段 7 后置处理；依赖阶段 3 账号选择、阶段 5 路由/工具/stream 契约及 #238 状态源。已附测试可按功能迁移，但本阶段未运行该分支；宿主头传递、插槽、两种主题和取消状态仍待真实验收。风险：高。大功能不是完成核心修复的硬依赖，无必要部分可保持不吸收。

## 指定 Bug 的当前状态与执行映射

以下文件是定向增量核对位置，计划文件名/分支名为建议，尚未创建。每行问题独立提交；同一个问题的内部步骤可在其分支完成，不能把不同 Issue 的功能捆成一次提交。

| 阶段/顺序 | Issue / 对应 PR | 当前实现与分类 | 复用或实现范围 | 依赖、主要风险及验收 |
|---|---|---|---|---|
| 3.1 | #183/#200/#206；未确认对应成熟 PR | E；account-store 读取失败/无效项→空/过滤，随后固定 tmp 覆盖，主池 scan 未串行整个读改写 | `src/account-store.ts`、`src/accounts.ts`；先验证保留原始数据、上一代恢复、异常隔离及诊断，再建立完整写事务 | 首先执行；损坏 JSON、部分非法/重复项、非空缩表、权限/rename 失败、两个池/进程陈旧写入；锁不能仅包 save；删除语义不能复活已删账号 |
| 3.2 | #240 凭据优先；未确认对应 PR | E；accounts 的 compareFreshness 按 live 文件名最高，未验证来源快照仍有效 | 独立分支修当前扫描事实与凭据选择，区分路径存在、内容匹配和签发新旧；避免在每次比较中做阻塞 IO | 3.1；不存在/内容已变 live 路径、扫码新 token、重登清 dead、轮换；不得把 exists=true 当登录有效证明 |
| 3.3 | #240 可用性诊断；同上 | E；unavailableReason 在 usable>0 时仍可因 dead>0 返回 session_dead | 与优先级独立提交，统一诊断与真实选号资格，覆盖混合 blocked/ready | 3.2；全部 disabled、dead、cooling、reserve 和健康混合；不以任一坏账号概括整个池 |
| 3.4 | #205/#214/#218/#243 数据源；#238 | C；主池已有 pack externalSource，但 pool-owned UI 仍可读错源 | 仅必要的权威账号源和扫描一致性；复用 #238 有效思路，视觉/补扫在阶段 7 | 3.1–3.3；同 uid 不同昵称、不同账号同昵称、跨区域、pack 未就绪和恢复；不能新建平行主账本 |
| 4.1 | #212/#235；PR #235 | C/B 核心；空数组覆盖图片能力 | catalog/schema/fallback 及迁移行为；详见 #235 决策 | 3；保存、回读、重启、显式全关和上游 true/false，不只源码字符串 |
| 4.2 | CodeArts ID/容量；PR #237 | B 核心/C 补足；远端值被截断或丢弃 | vendor 中 parser/list/resolve/request 一致性及定向行为测试 | 4.1 之后按阶段顺序；vendor 补丁可复现；不冒充 #215 已修 |
| 4.3 | #239；未确认对应 PR | E；adapter REQUEST_IMAGE_BUDGETS 缺 requestImageBudgetCount | 按已安装宿主类型/消费公式核对默认契约，补预算值及有限性行为测试 | 4.1；不得只照前期示例填常量，验证消费方无 NaN、边界大小和 lib 同步 |
| 4.4 | #215；#237 不包含修复 | E；CodeArts contentToText/serializeMessages 丢图，stream 未读附件 | 补宿主 attachment 读取到上游请求的真实图像序列化，保留文本和工具历史 | 4.2、4.3；mock 检查发送字节/结构、无附件报错，真实上游看图单列待验收 |
| 5.1 | #177/#191/#219；PR #191 | C；AggregateCatalog 已接异步 hostRows，但 index 的 channelLaneForChains 从未赋值；flattenPlatforms 又拼 owner/ | 从旧 #191 提取链目录刷新思想及行为用例，按现实现独立修接线、完整 ID 往返、内容变化发布；按根因分提交 | 4；纯渠道链、混合链、含斜杠/冒号 ID、同 ID 改成员/容量、登录后刷新及失败回退；主目录/UI/执行一致 |
| 5.2 | #234；未确认对应 PR | E；channel-lane 仅 sanitize OpenAI tools 后直交 host；Loomy 读 tool.description.length 等扁平字段 | 显式 OpenAI↔宿主 tools、tool_choice、assistant tool calls、tool result 双向转换；保留 schema 清理 | 5.1；Loomy/CodeArts/另一适配器模拟、缺描述、多并行工具及第二轮；不靠可选链掩盖形状错误 |
| 5.3 | #233 缺省 stream；#144 仅覆盖显式 false | E 的兼容设计；代码/测试明确要求 absent→SSE，false→JSON，true→SSE | 按入口区分 OpenAI 兼容默认和宿主既有默认；先追踪所有入口/adapter 是否显式传 stream，再最小变更 | 5.2；各 lane/组合链的 absent/false/true、工具及错误/取消；不能统一翻转或删除原断言求绿 |
| 6.1a | #223 续期；未确认对应 PR | E；已保存 refreshToken，但本地未见完整续期生命周期 | AutoClaw 协议/上游/路由刷新；轮换 access+refresh 原子持久化与失败保留 | 3；本地缺 issue 原始端点细节，不臆造，先从已有资料核实契约；mock 与真实账号验收分开 |
| 6.1b | #223 多账号；同上 | E；保存按 site+accessToken，读取 .find(site)，删除按 site 删整站 | 独立于续期设计稳定账号标识/选择/删除语义，保留旧记录并兼容读取 | 6.1a 组合验证；token 轮换不是新账号、同站两账号不互删；写/删均需完整事务 |
| 6.2 | #230；未确认对应 PR | E；组织码已在凭据和续 key body 中，通用 call 未传 header | magicrew 上游目录/余额/签到等按凭据透传 organization-code，修正“仅国际站”提示 | 3；有/无组织码、不同站不同凭据无串用、body code 2182，禁止改写丢字段 |
| 6.3 | #242；未确认对应 PR | E；default-browser 的发现集中在 Windows 注册表/exe | 分平台候选/PATH 与可执行性，保留现 Windows 优先行为 | 独立分支；模拟 win/mac/linux、空候选、路径空格；本机 Windows 结果不能算跨平台真实验收 |
| 6.4 | #244；#237 无国际站修复 | E；vendor 中门户、网关和统计地址仍为中国站 | 每凭据站点选择贯穿登录/刷新/目录/调用/统计，保留旧凭据默认值 | 3、4.2；不全局改域名或 env；国际端点和功能契约待核实，无实测不宣布完整支持 |
| 7.1 | WorkBuddy lane/展示；#238 | D 整包/C 拆分 | 接续 3.4，只补余下设置、展示及生命周期；不放行 null | 4.1、3.4；跨标签页、区域、卸载、已知零/未知余额，且与 #224 组合 |
| 7.2 | #220；未确认对应 PR | E；web-status 的账号 loop 串行 await 余额/签到 | 本地状态与慢上游分开、缓存/TTL/有限并发/同请求去重，独立修复 | 3.4；慢/失败账号不能拖整个状态；不以无限并发冒充性能修复 |
| 7.3 | #221/#222；#232 不解决 | E；runAutomation 忽略 job/force；外部已签到收益仍待复现 | 按根因分别修任务分派/busy 与收益来源口径 | 3；不因一次外部签到重复累计，不把执行所有任务当执行指定任务 |
| 7.4 | #231；PR #232 | C | 调度抖动独立提取、补实例/任务边界 | 7.3 组合验证；可控时钟/随机源、不承诺防封禁 |
| 7.5 | 金额明细；PR #227 | B 计算/C 布局 | 先量纲计算，后设计源布局 | 7.1 余额契约；计算可先做，CSS 受缺失设计源限制 |
| 7.6 | #236；未确认对应 PR | E；design-css 两处 reduced-motion 裸 * 影响宿主 | 先设计源修作用域再生成，保留用户动效设置 | 设计源可用后；验证插件内生效、宿主其他区域不受影响，不关闭系统动效 |
| 7.7 | 会话功能；PR #224 | C 整体/D 当前选号 | 按前述索引拆分，只吸收有实际必要且验证充分的部分 | 3、5、7.1；数据安全/刷新/保留额度门槛、会话竞争及真实宿主；可延后新增功能 |

建议分支名：`fix/account-store-safety`、`fix/credential-priority`、`fix/account-availability-reason`、`fix/pool-account-source`；阶段 4 分别用 `fix/image-selection`、`fix/codearts-model-metadata`、`fix/request-image-budget`、`fix/codearts-image-transport`；其他问题按单一根因命名。每个独立修复从记录的基线或明确依赖提交出发，记录父分支和依赖 SHA；不把所有修复提前堆到 main。

### A 类：已覆盖部分，不重复处理

- #144 显式 `stream:false`：当前 `src/non-streaming.ts`、shim 各 lane 和行为测试已存在，main 历史中 `7b70de0da489fd030bc6a3af5983e48cb566eb3a` 发布 2.6.6。分类 A 仅针对显式 false，不覆盖 #233 缺省值。
- #219 的部分前置：当前 AggregateCatalog 已接受异步 hostRows，shim 已有 channels/hostRows 调用，不能照 #191 再引入一套旧同步缓存；只修剩余接线、ID 与刷新缺陷。完整 #219 仍未解决。
- #223 的部分前置：当前存储已能保留多条同站不同 token 记录、已有 refreshToken 读取；不重写成“现在只能存一条”，也不把这些已存在代码误认为续期和多号选择已完成。
- #230 的部分前置：凭据已含 organizationCode，续 gateway key 的 body 已传该字段；缺口是其他请求与 header，不重复添加平行凭据字段。

未发现六个重点 PR 的全部目标已在当前基线完整解决，因此不把任何一个整体标 A，也不为凑类别而声称可整包吸收。

## 资源缺失与新增差异

1. **设计源缺失**：HEAD 根目录与工作区均无 `xdpool-design/`；`scripts/extract-design-css.mjs:18` 硬编码 `D:/dsh-home/xdpool-design`，该路径只读检查也不存在。AGENTS 要求先改设计源，现有测试仅检查生成文件/规则文字，不能证明可重生成。#227 CSS/#236 后续须先获得真实设计源并记录来源，或在对应阶段形成可审查的恢复方案；不能绕过约定手改 design-css。此项不阻止阶段 3，也不要求现在扩大范围找遍磁盘或联网取回。
2. **vendor 源码缺失**：`vendor/channel-pack/NOTICE.md` 称包含 src、locale、scripts、package 等，但当前 HEAD 仅跟踪 LICENSE、NOTICE、pack.js、wasm。NOTICE 记载上游为 gitee iJetLi/deepseek-harness-codearts、提交 `345f0a07b22713c0ae189ca7d8b97ec4f64626c6`，仅作历史来源，未联网核实。后续必须将 bundle 修改作为明确的本地 vendor 补丁，保留精确前像 hash、来源 SHA、受控的补丁/检查方法和行为测试，确保后续 pack 同步不会静默抹掉修改；不能宣称已由不存在的 TS 源重建。保留 MIT 归属。
3. #238 测试只有既有用例小改，修正前期“新增等待测试”的表述；#235 实质提交加空 CI 提交共两次，复用时引用实质提交。
4. #233 现行为具有明确兼容理由和现有测试，不能把 absent→SSE 仅当无意笔误；需入口级方案。
5. 各 Issue 的完整原始评论/端点说明并未在本地独立存档。没有对应有效 diff 或端点细节的事项明确记为未知；后续若不能从已有本地资料确定安全实现，单独记录待验收/未解决，不臆造协议。

## 后续执行与验收门禁

严格按用户阶段顺序：阶段 3 数据与账号 → 4 模型/多模态 → 5 路由/协议 → 6 生命周期 → 7 其余/UI。上表阶段内顺序是建议；不能因某个 PR 较小就在阶段 3 提前改图片、CSS 或调度。

每项实施时先构造实际失败场景，再最小修改与有意义的行为回归。账号写入/恢复只操作测试夹具和临时目录，恢复机制未验证前不写用户数据；新增备份/隔离文件需防止被 snapshot 扫描器当凭据导入，删除操作也要防恢复流程意外复活账号。跨进程竞争不能被进程内 withStoreLock 的通过测试代替。

单项修复完成后保存命令、退出码、失败/通过证据、修改文件、来源、commit SHA；源码与必要 lib 重建产物同提交，vendor/设计源按上文保留可重现性。复用社区测试时修正不足，不把字符串断言当端到端；不得删除或跳过原失败用例。若合理的新行为与既有测试契约冲突，解释契约迁移并验证兼容，不能只改断言求绿。

阶段 8 才建立本地 integration，按依赖顺序整合已经单项验证的提交，再执行主/客户端类型检查 → 构建 → Vitest；客户端独立保存退出码。阶段 1 的 react-dom external 警告仍待宿主验收。渠道真实鉴权、图片理解、跨系统浏览器、会话头传递、国际站能力及 1280/390 宿主 UI 验收单独列出，模拟结果不得替代。

本阶段未实际复现新的失败、运行 PR 测试或实现修复；上述验收项均是后续计划。阶段 2 到此完成，下一步仅在用户明确授权后开始阶段 3。
