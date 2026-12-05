# dsh-xdpool 社区修复整合工程工作记录

## 当前检查点

- 日期：2026-12-05，Asia/Shanghai。
- 当前阶段：**核心 BIG 集中修复轮已完成**：账号账本恢复、金额量纲、stream 三态覆盖已提交并通过全量（174 文件 / 1838 项）。上一轮的阶段 8/9 记录保留在下方。 用户授权“直接到阶段9，无需批准，但是限制保留，交付标准不变”，取代下文历史逐阶段暂停门禁；禁止远端操作等边界继续有效。
- 阶段 5 之后的断点恢复核对见 [RECOVERY_STATE.md](RECOVERY_STATE.md)：HEAD `ffc7b99`、分支 `fix/openai-channel-tools`、工作区无未提交源码修改、`main..HEAD` 为 14 个线性提交 / 22 文件 / +1344 −163。
- 身份：独立贡献者。本地修复与交接，不承担维护者权限，不发布远端 PR。
- 阶段 0 仅核对资料与环境；下文阶段 0 的环境表和准备计划保留为历史快照，当前结果以本节及阶段 1 记录为准。
- 阶段 1 已用局部 Node 24.23.0 / pnpm 11.29.0 安装依赖；主/客户端类型检查、构建、Vitest 均退出 0，161 个文件 / 1753 项测试通过。详见 [BASELINE_TEST_REPORT.md](BASELINE_TEST_REPORT.md)。
- 未修改源码、测试、配置或锁文件；重建 lib 的 Git 归一化内容与 HEAD 相同。未执行真实宿主/渠道验证或重跑前期隔离脚本。
- 阶段 2 已交付 [PR_INTEGRATION_PLAN.md](PR_INTEGRATION_PLAN.md)，定向核对六个重点 PR、#191/#144 相关差异和指定 Bug；没有合并、修复或运行社区分支测试。
- 未切换分支、未创建 worktree、未产生 Git 提交；未接触真实宿主配置和账号数据。

## 必须持续遵守的执行边界

- 禁止 GitHub MCP、gh CLI、GitHub API；禁止 git fetch/pull/push，禁止远端 Issue/PR 写入、评论、关闭或合并。本阶段未执行上述操作。
- 后续只能使用已有本地 Git 对象和 PR refs。缺失的来源必须记为缺失，不能擅自联网补齐。
- 不得丢弃或覆盖用户修改。每阶段开始重新检查 Git 状态；基线差异只记录，不能自行重置。
- **每个阶段交付后立即停止，等待用户明确授权下一阶段。** 当前授权仅覆盖已完成的阶段 2，不覆盖阶段 3。
- 后续每项独立修复先复现，再最小改动、行为回归和本地提交；独立问题使用独立分支。社区改动必须保留来源和本地来源 SHA。
- 自动测试、模拟测试、真实宿主验收、真实上游账号验证分别记录；未执行不能写成通过。真实付费账号未经授权不得测试。
- 进度依靠本文件、阶段报告和 Git 保存。按当前任务定向读文件，不重做前期全量调查；上下文接近 65%–70% 时完成安全边界内工作并交接。

## 已继承的资料

### 1. 已有 Issue / PR 分析

- 文件：[`../dsh-xdpool-review.md`](../dsh-xdpool-review.md)。已完整阅读，原文保留，未重新生成。
- SHA256：`9BE286FC9C9CD3A4EAFB89A0FF900B3C93CF305B505A7DE768203FE196BF4A89`。
- 前期盘点为 242 条 Issue/PR，54 条开放 issue、37 条开放 PR；本阶段仅继承这份历史快照，**未联网刷新状态**。
- 审查基线：`81cb4e0fa08d4ee46eac9d9308c09a13844cf7ae`，3.0.7。
- 已包含重点故障定位、七个近期 PR 的实际 diff 审查、其余 PR 分流、问题簇对应及六项隔离检查。
- 继承的主要风险：账号主账本过滤/覆盖与恢复不足；旧 live 凭据优先级；图片默认值、图像预算及 CodeArts 真实传输为不同缺陷；路由目录源与成员 ID；Tools 边界；AutoClaw 续期；Magicrew 组织码；stream 缺省语义。
- PR 注意事项：#235 需区分未配置与主动全关；#237 需保留上游 ID/容量但不能等同图片通路完成；#238 不可直接吸收 Origin:null 无条件放行，另需检查区域设置和补扫生命周期；#232 存在跨实例同 slot 同偏移；#227 应先修改设计源再生成 CSS；#224 需要按功能拆分。
- 旧 PR open 不等于尚未修复；源代码、已提交 lib 与安装运行行为必须分别核对。

### 2. 测试流程调查

- **未发现单独的测试流程调查 Markdown 文件。** 已从当前对话继承，未因此重做全量调查；关键结论在此落盘。
- 当前本地 `.github/workflows/ci.yml` 增量核对结果与此前调查一致：Node 24、pnpm 11；frozen lockfile；明确官方 npm registry；禁止自动安装 peer。
- 顺序：安装依赖 → 主配置类型检查 → 客户端类型检查 → tsdown 构建 → Vitest。构建必须先于 Vitest，部分用例读取 lib。
- CI 直接执行本地工具，避免 `pnpm run` 触发额外依赖解析。
- 客户端类型检查在 CI 中存在 `continue-on-error: true`。这是工作流现状，**不是本次已运行并确认失败**；阶段 1 必须独立保存其真实退出码。
- `vitest.config.ts` 使用 node 环境，收集 `tests/**/*.test.ts`；本阶段统计仍为 **161 个测试文件**，未加载全部内容。
- README 仍标注“814 项测试”，属于文档历史数字，不能作为当前运行结果或断言数量。
- 渠道探针只检查入口网页/登录特征，不等于登录成功或模型调用成功；局部组件探针不等于真实宿主 UI 验收。
- 前期远端 CI 等待批准的状态仅作为历史记录，本阶段未访问或刷新；作者自报测试和机器人检查均不能当成本次基线。

### 3. 已有隔离脚本

- 文件：[`../review-sanity.mjs`](../review-sanity.mjs)。存在且保留。
- SHA256：`7250B1B6E81C09724F6F61D3E5AA8F06E375B7200B661213246BD9F84A2DC77A`。
- 前期报告记录六项检查通过：预算 NaN、旧凭据优先、CodeArts 解析差异、Origin:null、路由源未赋值、调度 offset 一致。
- **本阶段未重跑**，该结果不替代阶段 1 基线与后续修复的回归测试。

### 4. 项目指令

- 已阅读仓库 `AGENTS.md` 及全局工程约定。
- UI 外观以 `xdpool-design/` 为唯一来源；先改设计稿，再运行 `scripts/extract-design-css.mjs`，禁止手改生成的 `src/client/design-css.ts`。
- UI 交付须检查 1280 与 390 宽度的真实渲染；现有类名/布局应复用。

## 本地仓库现状

| 项目 | 核对结果 |
|---|---|
| 仓库绝对路径 | `C:\Users\choka\AppData\Roaming\Croli\chat-sessions\2026-12-05\f951ddf457774cffb18a12bcab2548fc\dsh-xdpool` |
| 原始基线 SHA / 当前 HEAD | `81cb4e0fa08d4ee46eac9d9308c09a13844cf7ae` |
| 当前分支 | `main`，不是 detached HEAD |
| 基线提交时间 | `2026-11-24T19:29:03+08:00` |
| 基线标题 | `release: 3.0.7 — UI 错位、一键更新、代际守卫` |
| package 版本 | `dsh-xdpool@3.0.7` |
| 初始工作区 | `git status --porcelain=v1 --untracked-files=all` 无输出；无暂存、未暂存或未跟踪修改 |
| 初始 diff | `git diff --stat` 与 `git diff --cached --stat` 均为空 |
| 用户未提交修改 | 阶段 0 开始时未发现 |
| 本地分支/worktree | 仅 `main`；仅当前主 worktree |
| 本地 PR refs | `refs/remotes/origin/pr/*` 共 **82** 个；此数字包含历史/关闭 PR，不是开放 PR 数量 |
| 仓库与前期报告的差异 | HEAD、版本、测试文件数均一致；未做全量源码重审 |
| 阶段 0 新增内容 | 仅 `WORKLOG.md`，保留为未跟踪文件；未自动提交 |

已有重点 PR head（阶段 0 只核对 ref 存在及 SHA，未重审 diff）：

| PR | 本地 ref | head SHA |
|---|---|---|
| #235 | `origin/pr/235` | `2dc5854fade6edee01502bcc366c812b10dcab2e` |
| #237 | `origin/pr/237` | `e413bc7e4fe4eea037fb5df485493d159d2acad3` |
| #238 | `origin/pr/238` | `a460507333e4e07e5ebeb4b689ddfb1e778ed937` |
| #232 | `origin/pr/232` | `457f68ddbaf9ab5c515d3f70000916a5123cca7a` |
| #227 | `origin/pr/227` | `1a8816d4f720ec64dd436b8eca53939426d07eac` |
| #224 | `origin/pr/224` | `742c55907b87a39159b7735be5224947ffedc00e` |
| #191 | `origin/pr/191` | `1260021777d3ca2f060550c022dc25fb2ea006fb` |
| #229 | `origin/pr/229` | `0fd715560b42fb2f508dfa10faf61d7ded901ead` |

## 环境与依赖

| 项目 | 本次实际结果 | CI / 下一阶段影响 |
|---|---|---|
| Node | `v26.14.0`；路径 `D:\Scoop\apps\nodejs\current\node.exe`；版本查询退出码 0 | CI 使用 Node 24，当前版本虽符合 package engines，但不能称为 CI 等价环境 |
| pnpm | `12.16.1`；PATH 优先 `D:\Scoop\apps\nodejs\current\bin\pnpm.ps1`；版本查询退出码 0 | CI 指定 pnpm 11，应使用项目局部工具链对齐，避免修改全局工具或宿主安装 |
| Git | `2.56.1.windows.2`；版本查询退出码 0 | 本地 Git 只读核对正常 |
| Node engines | `^22.19.0 || >=24.0.0` | 对支持范围的声明，不代表已验证各版本行为 |
| packageManager 字段 | 未设置 | 不依赖自动选中正确 pnpm 主版本 |
| lockfile | `pnpm-lock.yaml`，lockfileVersion `9.0` | 下一阶段 frozen-lockfile 安装，不能擅自改锁 |
| 项目 .npmrc | `auto-install-peers=false`、`strict-peer-dependencies=false` | 安装时保留并显式传入 CI 所用参数 |
| node_modules | 不存在 | 主/客户端 tsc、tsdown、vitest 的本地 `.cmd` 均不存在，目前尚不能直接运行全套检查 |
| PATH 额外入口 | deepseek-harness 的 node/pnpm 包装入口也存在，但优先级较低 | 后续保存实际解析路径和版本，避免混用 |
| 已知独立 Node 24 | 本次未在 `D:\Scoop\apps` 的 Node 安装项发现，也未在两个常见 nodejs-lts/nodejs24 路径发现 | 只检查已知位置，未全盘搜索；不能据此断言整机没有 Node 24 |

阶段 0 未下载或切换工具链，也未执行依赖安装。依赖可安装性、锁文件一致性、实际类型检查和测试结果均待阶段 1 验证。

## 阶段 0 资料缺失与待核验项（历史）

1. 测试流程调查无独立原始文档；现已在本工作记录中承接对话结论，无需重做。
2. 工作区没有独立的全部 242 条 GitHub 原始 JSON/评论快照。本地审查报告与 PR refs 可用；后续若某个细节没有本地证据，只记录缺失，不得访问 GitHub 补查。
3. 尚无 `BASELINE_TEST_REPORT.md`，因为阶段 1 未获授权、未执行；同样尚无整合计划、修复提交和 integration 分支。
4. Node/pnpm 主版本与 CI 不一致，依赖未安装。这是下一阶段的准备问题，不是已确认的项目测试失败。
5. 前期发现源码与 lib 某些路径不一致；阶段 1 的构建可能改变已提交产物，应记录这些差异，不能误记为本次 Bug 修复，也不能擅自清除用户后续修改。

## 阶段 0 制定的阶段 1 计划（现已执行，结果见下）

用户明确授权阶段 1 后：

1. 重新记录 HEAD 与工作区，区分本工作记录和任何新增用户修改。
2. 优先在工作区内准备 Node 24 + pnpm 11，不切换全局 Node/pnpm，不改真实 DSH；记录工具链精确版本和来源。所需依赖安装已列入工程许可，但须等阶段 1 开始。
3. 复用当前 CI 参数执行 frozen-lockfile 安装，保存真实退出码和必要日志；环境问题单独归类，不能为安装成功改源码/锁文件或升级依赖。
4. 按主配置类型检查 → 客户端类型检查 → tsdown → Vitest 执行；每项保存退出码、失败名称和必要片段。客户端检查独立报告，即使 CI 容错也不能写成通过。
5. 记录构建造成的 lib 差异，维持“源码未修复”基线；不跳过/删除失败用例。若环境前置失败，明确写后续未执行及原因。
6. 生成 `BASELINE_TEST_REPORT.md` 并更新本文件，交付后立即停止。

后续阶段门禁：阶段 2 才制定 `PR_INTEGRATION_PLAN.md`；阶段 3 数据与账号；阶段 4 模型/多模态；阶段 5 路由/协议；阶段 6 渠道生命周期；阶段 7 其他/UI；阶段 8 本地 integration 全量验收；阶段 9 `LOCAL_REPAIR_HANDOFF.md`。每阶段均需用户单独指示，不得连跑。

## 阶段记录

| 阶段 | 状态 | 交付 / 说明 |
|---|---|---|
| 0 | 已完成 | 本文件；继承调查、本地状态与工具链核对 |
| 1 | 已完成 | `BASELINE_TEST_REPORT.md`、`baseline-artifacts/`；全套自动化通过 |
| 2 | 已完成，等待指示 | `PR_INTEGRATION_PLAN.md`；本地来源、分类、依赖、风险及验收计划 |
| 3 | 已完成 | 6 个提交，账号数据可靠性、凭据优先级与可用性诊断 |
| 4 | 已完成 | 5 个提交，图片三态、CodeArts 目录与图片传输；#239 记录为宿主契约缺失 |
| 5 | 已完成 | 3 个提交，路由链接线/完整 ID/内容变更发布、OpenAI tools 转换与 tool result 配对 |
| 6 | 已完成 | 3 个提交，跨平台浏览器发现、MagicRew 组织码、AutoClaw 多账号；#223 续期与 #244 国际站记录为阻塞 |
| 7 | 已完成 | 2 个提交（任务分派、状态并发）；#227/#232/#236/#238/#224/#221 逐项记录未修改原因 |
| 8 | 已完成 | integration 分支；主/客户端 tsc、构建均 0，Vitest 172 文件 / 1822 项通过 |
| 9 | 已完成 | INTEGRATION_TEST_REPORT.md、LOCAL_REPAIR_HANDOFF.md、vidence 分支 |

## 阶段 1 执行记录

- 日期：2026-12-05；HEAD 与分支仍为 `81cb4e0fa08d4ee46eac9d9308c09a13844cf7ae` / `main`。
- 仓库外 `../baseline-toolchain/` 保存 Node 24.23.0 和 pnpm 11.29.0；Node 已核验官方 SHA256；未改全局工具。项目依赖 frozen-lockfile 安装退出 0，锁文件不变。
- 主配置 tsc：0；客户端 tsc：0；tsdown：0；Vitest：0，161 文件 / 1753 测试全通过，无失败/跳过。正式检查开始 02:41:43、结束 02:42:12（+08:00）。
- 客户端本次通过，与 CI 中“既有 6 处错误”的注释不同；未修改 CI。构建存在 react-dom external、TS7 API、CJS 格式提示，详见报告；真实宿主依赖提供情况未验收。
- 初次 pnpm.cjs 直接启动失败，改用 node 启动后安装成功。已在日志纠正误用遗留退出码的记录；真实结果为 `PNPM_INSTALL_EXIT=0`，不将启动错误算作项目测试失败。
- 构建后四个 lib 文件状态为 M，但 diff 为空且逐个归一化 blob SHA 与 HEAD 一致；未发现产物内容修改，未重置或覆盖文件。空 `generated-lib.patch` 仅表示空 diff。
- 新增基线报告、日志目录，更新本工作记录；日志被 `*.log` 忽略，交接时需保留目录。未创建分支/提交；未修改源码、测试、manifest、锁文件或 CI。
- 未执行真实宿主/渠道/付费账号测试，不把自动化结果当作上游验收。未使用 GitHub MCP、gh/API、fetch/pull/push 或远端写入。

## 阶段 1 制定的阶段 2 计划（现已执行）

1. 重新核对工作区，以本报告保存的状态区分新增用户修改。
2. 沿用前期审查和已有本地 refs，定向检查 #235、#237、#238、#232、#227、#224 及用户指定 Bug 的相关 diff，不重盘点 GitHub。
3. 按 A–E 分类记录当前实现、可复用范围、来源 SHA、依赖、风险、建议顺序；缺失 diff 明确记录，不联网补齐。特别审查 #238 的 Origin:null 放行。
4. 仅生成 `PR_INTEGRATION_PLAN.md` 并更新本工作记录，不提前合并或修复；交付后停止。

## 阶段 2 执行记录

- 基线、分支与工作区源码状态未变，未丢弃已有资料。只新增 `PR_INTEGRATION_PLAN.md`，更新本文件；未创建分支、worktree 或提交。
- 沿用原审查报告，定向查看 #235/#237/#238/#232/#227/#224 的本地提交与 diff；六者 merge-base 均为当前基线。补查 #191 的旧路由实现/测试、#144 显式 false 与当前代码，不重新盘点 242 条记录或全面审计其他 refs。
- 计划按子改动区分 A–E：#235/#237/#227 核心可复用，但完整方案需补语义/测试；#238 整包不接受，明确不吸收 Origin:null 放行；#224 的 pin 分支绕过 ensureFresh/保留额度等校验，功能须拆分后重做边界。
- #233 的 absent→SSE 是现代码及测试的明确兼容契约，后续不能统一改默认值破坏宿主；#191 旧同步目录不能替换现异步 hostRows，应修接线、完整 ID 及内容变更发布。
- 新增资源缺失记录：`xdpool-design/` 不在 HEAD/相邻目录，提取脚本的 `D:/dsh-home/xdpool-design` 也不存在；vendor NOTICE 所称 TS 源/构建资源并未跟踪入库，现只有 bundle 等四文件。后续分别处理设计源与可重复 vendor 补丁，当前不绕过、不扩展到全盘搜索。
- 纠正前期表述：#238 测试仅改既有用例 3 行，没有新增延迟挂载测试；#235 head 是空 CI 提交，实质来源为 `d3b764815f5ea80480c3413a887d78135c6de9ee`。
- 阶段 1 自动化结果仍为基线证据；本阶段只读增量核对，没有重跑全套、声称 PR 测试通过或进行真实账号验证。未访问 GitHub/API/MCP 或 fetch/pull/push。

## 阶段 2 制定的阶段 3 计划（历史，现已执行）

1. 再核对 Git 状态，从记录基线建立独立修复分支，保存与本阶段资料的关系，不覆盖已有修改。
2. 首先处理 #183/#200/#206：用临时夹具复现部分过滤/损坏/并发写入等数据丢失，设计原始数据保护、备份恢复与完整事务；验证恢复后才进行会写数据的实现。
3. 单项修复测试、记录并提交后，再独立处理 #240 凭据选择与可用性诊断，随后处理有必要的账号数据源一致性；不提前处理阶段 4 的模型/图片。
4. 逐项记录根因、修改文件、真实测试退出码和 commit SHA，更新 WORKLOG；阶段 3 完成交付后立即停止。

## 阶段 3 执行记录（最新连续授权）

- 所有修复分支有序堆叠；独立提交，不声称均直接基于 main。原始基线不变。
- `ac32c08` / `fix/account-store-safety`：#183/#200/#206 原始损坏账本保留、有效备份内存恢复、备份失败保护主文件、完整扫描事务加进程内及跨进程锁。修复前 3 项失败；修复后扩展 13 项通过。锁遗留时拒绝写入，需停掉写入者、人工检查再恢复；不承诺断电级持久性。
- `60a34c5` / `fix/credential-priority`：#240 只有本次实际读取到的 live 凭据享受 live 优先级，旧路径不构成证据。2 项先失败，相关 35 项后通过。
- `a8202ea` / `fix/account-availability`：#240 有健康账号时不误报其他账号的 session_dead/cooling/disabled；修复前断言失败，后 12 项通过。首次测试夹具误用了不存在的 constructor externalSource 参数，已纠正并单独保留失败日志，不将夹具错误作为缺陷证据。
- `af87dbf` / `fix/account-store-reconcile`：多实例内存旧 token 覆盖磁盘轮换 token 已复现；以成功持久化凭据为三方比较锚点，未变内存接收磁盘变化，两端同时变化拒绝覆盖。相关 17 项通过，host tsc/build 退出 0。无 logger 时损坏账本也会 emitWarning。
- 日志在 `repair-artifacts/s3-*.log`，真实退出码汇总 `repair-artifacts/exit-codes.log`。没有使用真实账号、宿主或远端。
- 下一步：阶段 4 图片配置三态、CodeArts 目录/图片通路、图像预算。仅在可证据支持范围内修改；缺少真实上游、设计源和 vendor TS 源的边界保留。

## 阶段 4 执行记录

- `e79dd94` / `fix/image-selection-semantics`：#212/#235 legacy 默认 [] 迁移为未配置，区域显式 [] 仍全部关闭，删除 legacy schema 默认 []。继承 #235 思想并标明来源，未整包吸收；9 项通过、build 0。首次失败为新 helper 未实现，不等同端到端配置复现；行为契约在 catalog 层验证，真实宿主待验收。
- `1206309` + `0c54e67` / `fix/codearts-model-catalog`：复用 #237 完整来源 `e413bc7e4fe4eea037fb5df485493d159d2acad3`，保留作者；补 false 模态、目录中间层丢元数据、远端输出值与 65536 硬上限一致性。初次整合有 2 项旧字符串契约失败，已纠正并加执行实际 listing 函数的行为测试，18 项通过。两个提交必须一起交接，不单独发布未通过的中间提交。
- `0bd7910` / `fix/codearts-image-transport`：#215 用户图片附件读取并序列化为 data URL，缺桥接/非法图片拒绝，不静默发纯文本；先 2 项失败，后相关 7 项通过。VM 执行 bundle 实际函数，依赖用夹具；不是完整 adapter/真实端点验收。
- #239 未改：当前安装 `dsh-llm-pi-ai/lib/types/config.d.ts`、配置 schema 与消费者只有 maxRequestImageBytes/requestImagePixelBudget/requestImageMaxBytes，没有 requestImageBudgetCount；不能凭 Issue 名称添加未消费字段。需目标宿主版本/协议后继续。
- vendor 只有 bundle，未声称从缺失 TS 源重建。重放方式为按顺序 cherry-pick 两项目录提交与图片提交；前像为原始基线 vendor blob，可从 Git 精确校验。最终交接补完整 blob/hash。
- 阶段 4 自动化边界已记录，进入阶段 5；所有真实上游图片验收仍未执行。

## 阶段 5 执行记录（路由 / 协议）

阶段 5 只处理渠道链目录与 OpenAI 兼容工具协议两组问题；#237/#215 属阶段 4，随后复核引用，不重复实现。

### 5.1 #177 / #191 / #219 渠道链路由

分三个根因提交，必须按顺序保留：

| 提交 | 分支 | 根因与修改 |
|---|---|---|
| `15cc0a0`（`fix/chain-channel-members` 内） | 同上 | ① `src/index.ts`：`channelLaneForChains` 声明后**从未赋值**，链目录刷新拿不到 lane，属接线缺失；补 `channelLaneForChains = channelLane`。② `src/combos.ts` `flattenPlatforms()`：对已带 `owner:` 前缀的完整宿主渠道 ID 又拼一次 `owner/`，`trae:vendor/model` 被还原成 `trae/vendor/model`；改为已含 `owner:` 前缀时不加前缀。③ `src/aggregate.ts` 刷新判定原来只比 `row.id`，成员、容量、模态变化不会重新发布；改为比较完整行内容（#191 的“内容变化才发布”思想）。 |
| `ee0f6db` / `fix/chain-channel-members` | 独立分支末提交 | `src/combos.ts` 分组成链时保留渠道身份，避免同 ID 跨渠道被合并。 |

- 证据：[`repair-artifacts/s5-chains-before.log`](repair-artifacts/s5-chains-before.log)（14 项中 1 项失败）、[`s5-chains-after.log`](repair-artifacts/s5-chains-after.log)（27 项中 1 项失败，仍为 `trae:vendor/model` ↔ `trae/vendor/model`）、[`s5-chains-corrected.log`](repair-artifacts/s5-chains-corrected.log)（3 文件 **27 项通过**，`EXIT_CODE=0`）。
- 中间失败是真实失败，由 `15cc0a0` 的 `flattenPlatforms` 修复消除，不是夹具噪声；`s5-chains-after.log` 保留以便复核。
- 构建：[`s5-chains-build.log`](repair-artifacts/s5-chains-build.log)、[`s5-chains-corrected-build.log`](repair-artifacts/s5-chains-corrected-build.log) 均为 0。
- 未验证：真实宿主里链目录刷新后 UI 是否即时更新、登录后刷新与失败回退、主目录/UI/执行三处一致性，均无真实宿主证据。

### 5.2 #234 OpenAI Tools 兼容

`ffc7b99` / `fix/openai-channel-tools`，修改 `src/channel-lane.ts` 并重建 `lib/index.js`，四类边界：

1. **assistant tool calls**：把 OpenAI `tool_calls[]` 转成宿主 `tool-call` 内容块（校验 `type==='function'`、`id`、`function.name`、`arguments` 为字符串），非法结构返回 `ChannelRequestError`，不再静默丢弃。
2. **tool 结果配对**：`role:'tool'` 消息必须带非空 `tool_call_id`，转成 `tool-result` 块并保留内部内容；缺 ID 直接报错，避免宿主侧出现孤立工具结果。
3. **tools 形状**：原来把 OpenAI 扁平工具对象 sanitize 后直交宿主，宿主读到的是错误形状；改为显式映射为 `{ name, description, parameters }`，`description` 缺省补空串、`parameters` 缺省补空对象 schema，再走原有 `sanitizeToolSchemas`。
4. **tool_choice**：`none` 不下发工具；`auto` 正常；强制工具（`required`/指定函数）宿主无法表达，明确报错而不是假装支持。

- 证据：[`repair-artifacts/s5-tools-before.log`](repair-artifacts/s5-tools-before.log)（失败）、[`s5-tools-after.log`](repair-artifacts/s5-tools-after.log)（4 文件 **40 项通过**，`EXIT_CODE=0`）、[`s5-tools-build.log`](repair-artifacts/s5-tools-build.log) 构建 0。
- 覆盖范围：`tests/channel-tools.behavior.test.ts` 为新增行为测试，另 3 个为既有工具/车道/非流式用例。
- 未验证：真实 Loomy/CodeArts 上游的第二轮工具往返、并行工具、缺描述真实响应；测试均为模拟。

### 5.3 阶段 4 成果复核（不重复实现）

- #237：`fix/codearts-model-catalog`，`1206309` + `0c54e67`，来源 PR #237 `e413bc7e4fe4eea037fb5df485493d159d2acad3`（保留作者）；`repair-artifacts/s4-codearts-corrected.log` 实测 3 文件 **18 项通过**、`EXIT_CODE=0`，构建 0。中间 `s4-codearts-after.log` 退出码 1，已由 corrected 运行取代并保留。
- #215：`fix/codearts-image-transport`，`0bd7910`（末提交 `e2ff701` 为文档）；`s4-transport-after.log` 实测 2 文件 **7 项通过**、`EXIT_CODE=0`。均为 VM 内模拟 bundle 行为，**不是真实端点/真实看图验收**。
- 与上轮报告数字一致：18 / 7 / 27 / 40 均能在日志中找到原始行，不是转述。

### 5.4 #239 `requestImageBudgetCount`：核实结论为宿主契约缺失（保持不改）

本轮补做三层核对，取代阶段 4 的单行记录：

1. **安装宿主类型**：`node_modules/@deepseek-ai/dsh-llm-pi-ai@0.1.5-rc.2` 的 `lib/types/config.d.ts` 只有 `maxRequestImageBytes`、`requestImagePixelBudget`、`requestImageMaxBytes`；`ResolvedPiAiProviderProfile` 同样只有这三个。
2. **宿主 schema 与消费代码**：同包 `lib/index.js` 约 1011–1013 行的 zod schema 只声明这三个键，1063–1068 行只解析这三个；1286–1299 行构造 `offloadRequestImagesWithPolicy` 的策略只有 `representation`、`maxBytes`、`byteQuantum:1`、`byteLength`、`placeholder`，**没有图像计数预算**。
3. **协议层是否预留**：`@deepseek-ai/dsh-llm` 的 `RequestImageOffloadPolicy` 定义了可选 `maxImages`，但安装宿主适配器从不赋值；在 `node_modules/@deepseek-ai/` 全量检索 `requestImageBudgetCount`、`imageBudgetCount`、`budgetCount` 均无命中。

结论：`requestImageBudgetCount` 不属于当前安装宿主的消费契约，属**宿主版本/契约差异，不是插件实现缺陷**。本项目 `src/adapter.ts` 的 `REQUEST_IMAGE_BUDGETS`（20971520 / 4194304 / 1048576）与宿主默认值一致，无需修改；强行补字段会写入既不校验也不读取的死配置。待目标宿主版本明确 `maxImages` 传动契约后再实现，并补计数边界与有限性测试。

### 5.5 阶段 5 结束状态

- 提交：`15cc0a0`、`ee0f6db`、`ffc7b99`（另阶段 4 的 5 个提交在前）；`lib/` 已随每个源码提交重建并同提交，vendor 补丁单独提交。
- 当前 HEAD `ffc7b99`，分支 `fix/openai-channel-tools`，工作区无未提交源码修改。
- 测试文件数由基线 161 增至 167：新增 `account-store-safety`、`credential-source-current`、`image-selection-semantics`、`codearts-catalog.behavior`、`codearts-images.behavior`、`channel-tools.behavior` 共 6 个，另修改 `codearts-max-tokens`、`combo-platforms` 2 个既有文件。
- 仍未执行：全量 Vitest 回归（留待阶段 8 integration）、真实宿主、真实上游渠道。阶段 5 到此完成，进入阶段 6。

## 阶段 6 执行记录（渠道生命周期）

### 6.1 #242 跨平台浏览器发现（已修）

`c61eba6` / `fix/browser-discovery`。根因：`src/default-browser.ts` 只在 Windows 实现——候选集来自注册表与 `%PROGRAMFILES%`，`defaultBrowser()` 在非 Windows 直接返回 `undefined`。macOS/Linux 上登录窗口因此退回到各 lane 自带的硬编码列表。

修改：按平台分支候选集（macOS `/Applications` 与用户 Applications，Linux 发行版/snap/`/opt` 路径，三者都补 PATH 查找）；默认浏览器分别从 Windows `UrlAssociations`、macOS LaunchServices plist（`plutil -convert json`）、Linux `xdg-settings` 与 `$BROWSER` 读取；新增可注入的 `DiscoveryHost`，未知平台返回空集而不是 Linux 列表。

- 测试：`tests/default-browser-discovery.test.ts` 13 项（三平台分支、Firefox 排除、PATH 兜底、未知平台），连同既有 `browser-login`(10) 与 `default-browser`(3) 共 **26 项通过**；host tsc 0；tsdown 0。日志 `repair-artifacts/s6-browser-*.log`。
- 未验证：真实 macOS/Linux 机器上的实际启动（本机 Windows）；跨平台结果来自注入夹具，不是真实运行。

### 6.2 #230 MagicRew 组织码透传（已修）

`c117eea` / `fix/magicrew-org-code`。根因：`organizationCode` 只出现在续 gateway key 的 body 里，`call()` 不带该参数，余额/目录/签到都只带 api_key。国际站因此回 `{"code":2182}`，卡片表现为“账号坏了”。

修改：`call()` 增加 `organizationCode` 参数并设置 `organization-code` 请求头；四处带凭据的调用（余额、目录、签到、续 key）全部透传；2182 的提示改为“组织码缺失或与 API key 不配套（上游 2182）”，不再声称“国际站必需”。是否发送取决于凭据本身，两站一致。

- 测试：`tests/magicrew-org-code.test.ts` 7 项（四个调用点、CN 带码、无码时不发空头、2182 文案），连同 `signin-verification`(6) 共 **13 项通过**；host tsc 0；构建 0。日志 `repair-artifacts/s6-org-*.log`。
- 未验证：真实国际站账号的实际 2182 消失（无真实账号）。

### 6.3 #223 AutoClaw 多账号（已修）与 Token 续期（阻塞）

`6929b6d` / `fix/autoclaw-accounts`。根因分两层：

1. **多账号**：存储以 site 为键——`save` 覆盖同站记录、`find(site)` 只读第一条、删除按 site 删整站。浏览器登录读到的 `autoglm/userId` 被当作 `nickname` 存下，没有作为稳定标识。
2. **续期**：`expiresAt` 只写不读，没有任何续期路径；凭据过期后仍去调上游，得到的 401 被显示成账号故障。

修改（多账号）：记录新增 `id`/`accountId`；id 由厂商身份派生（站点 userId → JWT subject → refresh token → access token），轮换保留原 id，因此“同一人重登/换 token”替换原行、“另一个人”新增一行；旧记录读取时派生 id，下次保存写入。GET 会列出该站全部账号（各自 id），`DELETE ?id=` 只删一个，不带 id 时保持旧的整站登出语义。lane 选取时优先未过期的凭据，全部过期仍返回第一条（不因过期判断阻断可用配置）。删除与保存同用 store 锁。

**续期未实现（阻塞）**：本地证据里只有登录端点（`agent-login`/`agent-send-code`），没有 AutoClaw refresh 端点或请求格式；issue 原文评论不在本地快照中。按“不得臆造协议”原则不发明端点，也不做只写不发的死代码。已具备的前置：`expiresAt` 记录、轮换时可原子替换同一 id 的凭据。待补齐：目标宿主/端点契约（refresh 路径、字段、轮换规则），再实现并补轮换失败保留旧 token 的测试。

- 测试：`tests/autoclaw-accounts.test.ts` 16 项（同站两号、同人重登、refresh 轮换、旧记录兼容、按 id/整站删除、跨站隔离、过期回退），`tests/autoclaw-routes.test.ts` 4 项（GET 全量、按 id 删除、旧语义、跨站不串）；连同既有 `autoclaw`(12)、`channels`(10) 共 **42 项通过**；host tsc 0；构建 0。日志 `repair-artifacts/s6-autoclaw-*.log`。
- 未验证：真实宿主卡片上的多账号渲染与逐个删除（客户端未改，仍按 accounts 数组渲染）；真实 token 过期的续期行为。

### 6.4 #244 国际站与每凭据站点（阻塞，未修改）

定向核对结论：CodeArts 的站点地址全部硬编码在中国站，且**本地没有任何国际站点证据**。

- `vendor/channel-pack/pack.js` 中与 CodeArts/Huawei 相关的地址只有 `auth.huaweicloud.com`、`codearts.huaweicloud.com`、`devcloud.cn-north-4.huaweicloud.com`、`opengw.developer.huaweicloud.com`、`snap-access.cn-north-4.myhuaweicloud.com`、`sts.cn-north-4.huaweicloud.com`。
- 检索 bundle 内 `codeartsIntl`/`codearts-intl`/`intl.*codearts` 均无命中；`src/channels.ts`、`src/channel-roster.ts`、`src/providers-registry.json` 也没有国际站条目。
- vendor 只有 bundle（无 TS 源），无法从源码判断是否存在可配置的站点字段。

因此不按 issue 描述替换域名、也不新增“站点”字段充数：那会把未实测的端点写成实现，且违反“不要只替换域名或全进程环境变量”。需要国际站的真实门户/网关/统计端点与功能契约后再实现，并逐项区分登录、目录、调用、统计、签到能力。记录为**未解决**，进入最终交接。

### 6.5 阶段 6 结束状态

- 新增提交：`c61eba6`（#242）、`c117eea`（#230）、`6929b6d`（#223 多账号）。
- 每项均独立分支、独立提交、独立日志；`lib/index.js` 随源码重建并同提交。
- 未解决：#223 的 HTTP 续期（缺端点证据）、#244 国际站（缺端点与能力证据）。两项都写明缺少什么，不以占位实现掩盖。

## 阶段 7 执行记录（其余遗留问题）

按“优先真实影响稳定性的缺陷”处理，不为了清单完整做无意义修改。

### 7.1 #222 自动化任务分派（已修）

`8f2a04e` / `fix/automation-job-dispatch`。根因：`src/index.ts` 的路由接线写死 `runAutomation: (_job, _force) => core.scheduler.startRunAll()`——路由层已经解析并校验了 job 与 force，接线却把两者丢掉。

修改：调度器新增 `startRun(kind: 'all' | AutomationJobKind, force)`，单任务走 `runNow(kind, force)`，`'all'` 走整轮；两者共用同一个 in-flight 守卫，避免两轮交错。`startRunAll()` 收敛为 `startRun('all')`。接线把校验后的 job/force 透传，未识别的名字仍按整轮处理。

- 测试：`scheduler.test.ts` 新增 4 项（只跑指定任务、同小时无 force 不重跑、force 重跑、'all' 仍是整轮、在跑时拒绝第二次启动）；连同 `automation-schedule`(11)、`routes`(25) 共 **93 项通过**；host tsc 0；构建 0。日志 `repair-artifacts/s7-job-*.log`。
- 未验证：真实宿主点卡片按钮的端到端效果。

### 7.2 #220 状态查询性能（部分修复：有界并发）

`07e90e9` / `fix/status-probe-concurrency`。根因：`poolWebStatus()` 在账号环里串行 `await` 余额、再串行 `await` 签到，文档耗时 = 账号数 × 2 次上游往返。

修改：新增 `mapWithConcurrency`（结果按下标回填，保持顺序），账号探测改为**最多 4 个并发**；账号内部两次调用仍串行（死号不能再去探签到）。并发上限刻意取 4 而非无上限：网关与请求共用，去掉上限只是把停顿转移到上游。

- 测试：`web-status-concurrency.test.ts` 5 项（8 账号确实并发但不超过上限、文档顺序与 pool 一致、乱序完成仍保序、上限小于条目数、limit 为 0 不死锁）；连同 `routes`(25) 共 **30 项通过**；host tsc 0；构建 0。日志 `repair-artifacts/s7-status-*.log`。
- **未做**：TTL 缓存与“本地状态先返回”。缓存会让用户刚改的余额显示成旧值，且失效规则 issue 未定；这一半记录为未完成，不冒充已解决。
- 未验证：真实账号数下的实际耗时（issue 报告的 12.6 秒非本次实测）。

### 7.3 #227 金额显示：未修改（契约未核实 + 设计源缺失）

定位到具体缺陷：`src/client/ChannelPoolSection.tsx:3172` 在存在 `b.total` 时按 `total * remaining / 100` 计算绝对值，即把 `remaining` 一律当作百分比。对 `remaining` 为绝对值（如 1748 / 1900）的渠道会显示成 33212 / 1900。

不改的理由：
1. 各渠道 `remaining` 的契约不一致——`src/magicrew-upstream.ts` 明确把 `remaining` 注释为“剩余比例 0-100”，而 WorkBuddy 等渠道给的是绝对值。按阈值猜（`remaining <= 100` 视为百分比）会在总包很小（如 total 50、remaining 40）时判错，等于用一个 bug 换另一个。
2. 正确做法是在余额聚合层给每个包加明确的量纲字段，并逐渠道核对——涉及 `credits.ts`、`credit-report.ts` 与十余个渠道的余额解析，本轮上下文与证据不足，不冒险改。
3. 同一 issue 的布局部分（限高/换行）必须改设计源再提取，而 `xdpool-design/` 不存在（见 §资源缺失）。

建议下一步：先定义 `PackageBalance { remaining: number; total?: number; amount?: number; unit?: 'percent' | 'absolute' }`，各渠道解析时显式标注，再改渲染。

### 7.4 #236 reduced-motion 作用域：未修改（设计源缺失）

`src/client/design-css.ts` 第 140、2042 行各有一处 `@media (prefers-reduced-motion: reduce)` 规则，选择器为裸 `*`，会把整个宿主的动效压到 1ms。该文件是 `scripts/extract-design-css.mjs` 的**生成产物**，AGENTS.md 明确禁止手改；正确做法是在 `xdpool-design/` 的设计稿里把选择器收敛到插件根，再重新提取。设计源不存在，因此不做手改，记录为阻塞。

### 7.5 #232 调度抖动：未修改（收益不确定，风险明确）

`src/scheduler.ts` 的账号间隔仍为固定 `AUTOMATION_ACCOUNT_DELAY_MS = 800`。PR #232 的 jitter 可提取，但：

- 其 slot 哈希只含“日期+小时”，未含实例或任务种类，PR 自称的“跨实例分散”不成立；
- 改变默认节奏会影响错过槽补跑、停止响应与既有测试假设；
- “抖动=防封禁”没有证据。

按“不能把随机间隔等同于解决封禁”的要求，本轮不改默认值，建议先补稳定实例标识与时区语义再单独提交。

### 7.6 #238 WorkBuddy lane / 账号状态 / origin trust：未修改（需拆分，风险最高）

核对当前实现：`src/origin-trust.ts` 已按 4 条规则放行（无 Origin、回环、`trustedHosts`、Host 同源），**没有** `Origin: null` 的全局放行——这是必须保持的边界。PR #238 整包含 null 放行、共享 legacy 键镜像、`{total:0}` 兜底等缺陷，按计划只能按子改动拆分；其中“pool-owned lane 的权威账号源”要重排主池与 pack 的数据源，涉及 #224 的会话归属，改动面大且当前无真实宿主可验收。本轮不动，保留现状（现状不放行 null，是安全的）。

### 7.7 #224 会话账号归属：未修改（大功能，前置未满足）

23 文件、+3856 行的功能包，计划已列明其 `acquireForRequest` pin 分支绕过主池 `ensureFresh()`/额度门槛、文案承诺“固定不切换”而实现会 fail-open、会话头稳定性未验证等问题。这些问题必须先有阶段 3 账号资格边界的复用设计，不是单点 Bug；本轮不引入，避免在无法真实验收的情况下改动会话路径。

### 7.8 #221 签到与自动化记账：未修改（缺金额来源，现状是安全方向）

`fetchCheckinStatus()` 只回 `todayCheckedIn` 布尔，不告诉外部签到已经得了多少；调度器对“上游已签到”按成功处理并跳过领取，因此不会重复累计——这正是计划要求的“不因一次外部签到重复累计”。要“补记收益”必须有金额来源，本地没有该契约。当前行为保持不动，记录为待真实账号复现。

### 7.9 阶段 7 结束状态

- 新增提交：`8f2a04e`（#222 任务分派）、`07e90e9`（#220 有界并发）。
- 明确未解决：#220 的 TTL 缓存部分、#227、#232、#236（设计源）、#238、#224、#221。每条都记录了根因位置与下一步所需证据，不以“看起来差不多”的改动替代。
- 下一步：阶段 8 integration 全量验收。

## 阶段 8 执行记录（integration 全量验收）

- 新建本地 `integration` 分支，从 `83aa439` 起整合全链（线性，无 merge/rebase/squash）。原始 `fix/*` 与 `repair/records` 分支全部保留。
- 执行顺序：主 tsc → 客户端 tsc → tsdown → Vitest 全量。**第一次全量不是全绿**：`1 failed | 1821 passed`，失败项 `account-nickname.test.ts > autoclaw 构造凭据时带上 nickname`。
- 根因两层：① 阶段 6 的 #223 把 `userId` 从 `nickname` 移到 `accountId`，破坏“登录写昵称”契约（真实回归）；② 该断言此前命中的是 `strip()` 里的 `credential.nickname`，不是登录写入——测试注释警告过这个反模式，但模式里包含 `credential` 让防护失效。
- 处理：源码恢复 `nickname` 与 `accountId` 同时写入；测试通用模式移除 `credential` 来源，AutoClaw 单独钉 `nickname: result.userId`。未删除用例、未放宽断言。修复提交 `3b9aab5` 只在 `integration` 上，交接文档已标注发布 #223 时必须一并带上。
- 最终结果：主 tsc 0、客户端 tsc 0、构建 0、**Vitest 172 文件 / 1822 项通过 0**（用时 23.73 秒）。详细报告见 [INTEGRATION_TEST_REPORT.md](INTEGRATION_TEST_REPORT.md)，日志 `repair-artifacts/s8-*.log`。
- 与基线对比：161 → 172 文件、1753 → 1822 项，失败/跳过均为 0。
- 未执行：真实宿主、真实渠道、真实图片端到端、真实 macOS/Linux、真实续期/国际站。报告已逐项标注。

## 阶段 9 执行记录（最终交接）

- 生成 [LOCAL_REPAIR_HANDOFF.md](LOCAL_REPAIR_HANDOFF.md)：基线/最终 SHA、全部分支与提交、依赖图、已吸收 PR 与归属、根因与文件、测试结果、待验收事项、未解决问题、每个修复的建议 PR 标题与正文、发布顺序、复现命令。
- 证据保留：`repair-artifacts/`、`baseline-artifacts/` 被 `*.log` 忽略，**不在 Git 中**；另建 `evidence` 分支以 `git add -f` 强制纳入日志，供仓库级备份/迁移，该分支不用于发布 PR。
- 边界遵守：未 push、未建 PR、未访问 GitHub、未用真实账号；未 rebase/reset/clean/删分支；未覆盖 `WORKLOG.md`、`BASELINE_TEST_REPORT.md`、`PR_INTEGRATION_PLAN.md` 的历史记录。
- 工程在本文件、`RECOVERY_STATE.md`、`INTEGRATION_TEST_REPORT.md`、`LOCAL_REPAIR_HANDOFF.md` 与 Git 分支中完整落盘，可在新会话直接续接。




## 核心 BIG 集中修复轮（2026-12-05，第二轮追加）

用户要求在不新增渠道/功能的前提下，集中完成现有渠道的稳定性、数据可靠性与实际调用能力修复，并产出用户验收清单。本轮先核对既有成果，未重复实现已完成项。

### 核对结论（未改动）

- A 账号存储：#183/#200/#206 的加固大多已到位（唯一临时名、跨进程锁、拒绝覆盖损坏主文件、只把有效记录并入内存），但发现**损坏后永久不可写**的缺口，见下。
- B 凭据优先级：#240 的优先级只授予本次读到的 live 凭据、诊断与选号资格统一、并发三方比较；测试在全量中通过。
- C 图片：`catalog.ts` 的三态语义正确；CodeArts 的 vendor 补丁经 `git show 0bd7910` 确认是真实传输（`readImage` → 校验 MIME → 20 MiB 预算 → data URL），不是只加类型声明。
- D Stream：三态实现已齐（缺省 SSE、显式 false → JSON、显式 true → SSE），只缺显式 true 的端到端用例。
- E：`origin-trust.ts` 仍拒绝 `Origin: null`；`saveSelection()` 只写本区域键并回读校验，未发现区域污染。
- `#222` 的任务分派修复未被回退。

### 本轮实际修复

1. **`faa8179` / `fix/account-store-recovery`**（#183 #200 #206）
   问题：主账本损坏时 `saveStoredAccounts()` 永久拒绝写入——池子靠内存里的备份数据继续跑，但新登录的账号重启即丢，且没有任何修复路径。
   修改：主文件损坏且 `.bak` 存在、合法、非空时，把损坏文件移到 `accounts.json.corrupt-<时间戳>`（绝不删除），用合并后的有效列表重建主文件；损坏文本不写入 `.bak`（不把一份坏变成两份）；备份缺失/损坏/为空仍拒绝。
   测试：`tests/account-store-recovery.test.ts` 5 项 + 既有 safety 6 项 = 11 项通过；host tsc 0。
   契约迁移：`account-store-safety.test.ts` 中原断言“扫描后主文件仍是损坏内容”改为“损坏字节保存在隔离文件、`.bak` 未被改写”，保证的核心仍是“不丢用户数据”。

2. **`23793a3` / `fix/credit-package-units`**（#227 金额部分）
   问题：明细行用 `total * remaining / 100`，把通道包的**绝对值**当百分比。证据：vendor pack 里 12 处 `remaining` 全是绝对量（`CycleCapacityRemain`、`creditsLimit - used`、`balance.total`…），只有豆包窗口按百分比。
   修改：`balancePackages()` 把包值归入 `amount`；新增纯函数 `packageFigures()` 统一“绝对值优先”；豆包窗口同时给 `amount`；进度条按 `amount/total` 折算；缓存快照版本 2 → 3。
   测试：`tests/credit-package-semantics.test.ts` 10 项通过；客户端 tsc 0。
   未做：明细区的限高/换行仍缺设计源。

3. **`c40ead1` / `fix/stream-three-state`**（#233）
   只补测试：显式 `stream:true` 的端到端用例（原先只测了缺省与 false）。缺省默认值**未改**，因为改成 OpenAI 规范的“缺省=false”会破坏 Harness，属方案分叉，记录在 `DEFERRED_AND_FORKED.md`。

4. **`3bdb0aa`**：重建 `lib/bin.js`、`lib/index.js`（`lib/client.js` 已在金额修复提交中重建；重建后仅时间戳/换行标记，内容 diff 为空）。

### 全量验收

主 tsc 0、客户端 tsc 0、tsdown 0、Vitest **174 文件 / 1838 项通过**（`repair-artifacts/s10-*.log`，`exit-codes.log` 已追加）。

### 交付文档

`CORE_BIG_REPAIR_REPORT.md`、`REPAIR_BRANCH_REPORT.md`、`USER_ACCEPTANCE_CHECKLIST.md`、`DEFERRED_AND_FORKED.md`；本文件与 `INTEGRATION_TEST_REPORT.md`、`LOCAL_REPAIR_HANDOFF.md` 已更新。

## 实机验收记录（2026-12-05，desktop 档案，安装 integration 构建）

安装：快照 `C:\Users\choka\AppData\Local\xdpool-plugin` → profile `dsh-xdpool`（link）+ bundles；宿主侧路由探测为 401（存在）而伪造路径 404，确认已挂载；`plugin-errors.json` 为空。

| 项 | 结果 | 证据 |
|---|---|---|
| 账号池 | 符合预期 | 用户未登录 WorkBuddy 桌面 App，主池为空；登录了 CodeArts，卡片显示 `CodeArts 1 …42ee`（独立渠道，不进主池） |
| #227 金额 | ✅ 通过 | CodeArts 明细：总包 551.18/600、基础 452.09/500、赠送 99.09/100，分项和 = 总包；不再出现百分比放大 |
| #215 图片 | ✅ 通过 | 用户实测 CodeArts 读图成功；会话 `session-a6a3351a-a51b-4946-bba5-2cdeebd209b7`（会话日志多帧 zstd，未解析，以实测为准） |
| #233 Stream | ◐ 部分 | `false`/`true` 需每进程随机网关密钥（只有宿主持有），无法手工发请求；自动化 12 项覆盖；缺省态由正常聊天实际走过 |
| #183/#200/#206 账本恢复 | ✅ 隔离验证 8/8 | 以与安装包逐字节一致的 `lib/index.js` + 临时 `DSH_HOME` 走真实代码路径：备份生成 → 损坏 → 隔离 → 重建 → 恢复后可写；日志 `repair-artifacts/s10-*`（自动化） |
| 图片能力三态 | ⏳ 未做 | 需切换图片开关并重启宿主 |

结论：金额与图片两项在真实渠道上得到确认；账本恢复的代码路径已在安装构建上验证，宿主级“隔离并重建”分支要等主池有 Workbuddy 账号后、由卡片“重新检测账号”触发，无需重启。

## 图片链路修复（2026-12-05 下午，用户第二次实测反馈）

用户在 WorkBuddy 池通道（`xdpool / hy4flash-free`、`xdpool / deepseek-v4.1-flash`）发图报“当前模型不支持图片”。逐个排除后确认是三个独立缺陷叠加：

| 提交 | 缺陷 | 证据 | 测试 |
|---|---|---|---|
| `2da98b6` | 启动先注册适配器、后扫账号，`buildModels()` 在 0 账号时返回空且扫描后未重建快照；宿主 `resolveModelInfo` 一直按纯文本回答 | 上游目录实测这两个模型 `supportsImages: true`（38 个里 25 个支持）；失败会话 `session-e40ab37c…` 记录 `provider: xdpool` | 新增 2 项注册顺序契约测试 |
| `9cc5647` | 诊断：启动写 `capability probe` 三行对照（目录 / 适配器发布 / 宿主解析） | 首跑即显示 `catalogImages=false`，把责任从宿主移回插件 | — |
| `e30abb1` | 真实设置里存着 `imageModelIds: []`；卡片保存无条件写该数组，空数组被当作“全部关闭” | 实时设置文档 `sync-profiles/desktop/work/latest/config/settings.json` 含两处 `"imageModelIds": []` | 新增 2 项归一化测试 |
| `9eb9ab1` | 宿主 0.2.x 用 `maxRequestImageBytes / requestImageBudgetCount` 算每图预算，插件缺该字段 → `NaN` → `INVALID_ATTACHMENT_REF` | 失败会话 `turn/end` 明确带该错误 | 新增 3 项（复刻宿主公式） |

**端到端通过**：同会话第 2 轮 `turn/end {"turn":2,"reason":{"kind":"completed"}}`，模型对 1080x2400 JPEG 给出准确描述（JK 制服、蓝天、头戴耳机、银色数码相机、矿泉水瓶、冷蓝调）。

自检日志（每次启动两行）成为后续同类问题的第一诊断入口：

```
capability probe [after-seed] accounts=1 catalogRows=34 catalogImages=true adapterList=["text","image"] resolved=["text","image"]
```

全量回归：主 tsc 0、客户端 tsc 0、构建 0、Vitest **175 文件 / 1845 项通过**（`repair-artifacts/s12-*`、`s13-*`）。

## 账号账本真实档案验收 + 孤儿锁修复（2026-12-05 下午）

**账本恢复实测（#183/#200/#206）**：先把真实 `~/.dsh/.xdpool/accounts.json`（3875 字节，1 个账号）与 `.bak` 备份到独立目录并校验 SHA256；再把主文件截断成 1744 字节坏 JSON。生产路径随后把它隔离为 `accounts.json.corrupt-2026-12-05T07-02-21-880Z`，隔离文件与改坏内容逐字节一致，主文件重建为合法 JSON（账号 `Chillpaw#2cfa5833` 保留），`.bak` 哈希与修复前一致。

**顺带发现的缺陷（`3098b77`）**：`.xdpool/accounts.json.lock` 残留 0 字节孤儿锁，导致 CLI 与所有写入路径永久 fail-closed（用 .NET 独占打开与改名双重验证：无进程持有）。修复：锁文件记录 owner，等待超时后仅当“同主机 + PID 已不存在”时回收一次；另加 `dsh-xdpool unlock` 兜底命令。`tests/account-store-lock-recovery.test.ts` 4 项覆盖。

全量：主 tsc 0、构建 0、Vitest **176 文件 / 1849 项通过**（`repair-artifacts/s14-*`）。

## 路由前缀被宿主占用（2026-12-05 下午，dfc03bc）

用户反馈「设置里找不到 XD Pool 卡片」→ 无头浏览器登录真实界面确认卡片一直存在，但卡片报「池状态不可用：HTTP 404」。排查到宿主 0.2.x 把 /plugins/ 前缀整体让给客户端资源服务，插件 72 条路由全部不可达（404/405），注册却成功、日志无错。

修复：路由前缀改为 /dsh-xdpool/；渠道页按钮改名「刷新余额」；manifest 去掉已改名的包。验证：重启后 GET /dsh-xdpool/status 200、POST rescan 200、models/refresh 200；无头浏览器账号池 2/2 已连、无 404。
