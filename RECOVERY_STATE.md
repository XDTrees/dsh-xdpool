# dsh-xdpool 工程资产接收与恢复状态（RECOVERY_STATE）

接收时间：2026-12-05（Asia/Shanghai）。接收者：本轮续接 Agent。
本文件只记录**实测核对结果**；与上轮交接记录不一致处单独标注，不修改已有文档与提交。

## 1. 结论摘要

| 项目 | 交接记录 | 本次实测 | 判定 |
|---|---|---|---|
| 仓库路径 | `dsh-xdpool` | `C:\Users\choka\AppData\Roaming\Croli\chat-sessions\2026-12-05\f951ddf457774cffb18a12bcab2548fc\dsh-xdpool` | 一致 |
| 当前分支 | `fix/openai-channel-tools` | 同名 | 一致 |
| HEAD | `ffc7b99` | `ffc7b99a0f94df868b0347c987da71c83e30c9ff` | 一致 |
| 工作区 | — | 仅 `?? baseline-artifacts/`（内含 1 个非日志文件 `generated-lib.patch`）；无暂存、无未暂存修改 | 干净 |
| 堆叠分支链 | 存在多分支堆叠 | 从 `main` 到 HEAD **线性 14 个提交**，无分叉、无 merge | 一致 |
| 提交范围 | 界面显示“14 文件 / +810 −104” | 相对 `main`：**22 文件 / +1344 −163** | 数字为界面局部统计，非全链总量 |
| 文档与测试资料 | 已保留在仓库中 | 文件在磁盘上存在，但**测试日志未被 Git 跟踪**（`.gitignore` 的 `*.log` 规则） | 部分偏差，见 §6 |
| 阶段 5 文档记录 | 未写入 | 确认 `WORKLOG.md` 最后记录停在阶段 4 | 一致 |
| 阶段 6 | 未启动 | 无任何阶段 6 提交或分支 | 一致 |

没有出现需要恢复的未提交源码修改，也没有发现被覆盖或丢失的历史成果。

## 2. Git 状态快照

- `git rev-parse HEAD`：`ffc7b99a0f94df868b0347c987da71c83e30c9ff`
- 分支：`fix/openai-channel-tools`（非 detached HEAD）
- `git status --short`：仅 `?? baseline-artifacts/`
- `git diff --stat`：空；`git diff --cached --stat`：空
- 未跟踪：`baseline-artifacts/`（`repair-artifacts/` 整体被忽略，不显示）
- 本地分支：`main`、`repair/records`、8 个 `fix/*` 修复分支（见 §3）
- 本地 `origin/pr/*` refs：82 个（历史快照，未联网刷新）
- 远端：未 fetch/pull/push；`origin/main` 仍为 `81cb4e0`

### 与上轮报告不同、需留意的两点

1. **提交总量**：上轮界面显示的“14 文件 +810/−104”并非当前全链相对 main 的统计。实测 `main..HEAD` 为 22 文件、+1344/−163。该数字不影响代码状态，但交接文档中不能沿用旧数字。
2. **测试日志未入库**：`repair-artifacts/` 全部为 `.log`，被仓库 `.gitignore` 的 `*.log` 忽略；`baseline-artifacts/` 中除 0 字节的 `generated-lib.patch` 外也全部被忽略。二者**仅存在于当前工作区磁盘**，不会被普通提交或 `git clone` 带走。交接时必须以目录形式整体保留，或按 §7 处置。

## 3. 分支与提交依赖链

链为线性堆叠：`main → repair/records → 阶段3 → 阶段4 → 阶段5`。后一个提交直接以前一个为父，**不能单独发布中间未验证提交，也不能 rebase/squash/重排**。

| # | 提交 | 分支指向 | 父提交 | 主题 | 主要文件 |
|---|---|---|---|---|---|
| 1 | `31cbbeddc25df661856b91b8794e723ae525ee85` | `repair/records` | `81cb4e0` | docs: preserve local review, baseline and repair plan | 3 个文档 |
| 2 | `ac32c087b5e831ed9f17def868eef37d3cfd1b9d` | `fix/account-store-safety` | `31cbbed` | 账本损坏保留 + 扫描事务化（#183 #200 #206） | account-store、accounts、lib |
| 3 | `60a34c5f779f01e08b18475b55591506a1a3d41f` | `fix/credential-priority` | `ac32c08` | 仅当前 live 文件中的凭据享 live 优先级（#240） | accounts、lib |
| 4 | `a8202eac38edc299e04f3cc1f2e047f8f512ae60` | `fix/account-availability` | `60a34c5` | 有健康账号时优先报告健康容量（#240） | accounts、lib |
| 5 | `af87dbf` | （无独立分支名，属 `fix/account-store-reconcile` 范围） | `a8202ea` | 并发持久化凭据变更的三方比较 | accounts、lib |
| 6 | `b5a1775f361dca51998dc28c800a07952488d380` | `fix/account-store-reconcile` | `af87dbf` | docs: 记录持续授权与账号修复证据 | WORKLOG |
| 7 | `e79dd9482f4ebcb945847c944bed7842d1535283` | `fix/image-selection-semantics` | `b5a1775` | 旧默认 `[]` 迁移为未配置，区域显式全关保留（#212 #235） | catalog、index、lib |
| 8 | `1206309` | （`fix/codearts-model-catalog` 内） | `e79dd94` | CodeArts 保留发布 ID、远端容量与显式模态（#237，源自 PR #237 `e413bc7`） | vendor pack、测试 |
| 9 | `0c54e6774f87ec3d100c106c5638d395daf725f8` | `fix/codearts-model-catalog` | `1206309` | 目录元数据不丢、远端限制不越 65536 硬上限 | vendor pack、测试 |
| 10 | `0bd7910` | （`fix/codearts-image-transport` 内） | `0c54e67` | 用户图片附件序列化为请求内容（#215） | vendor pack、测试 |
| 11 | `e2ff70102bd801ec801d1f7b8146074467075f85` | `fix/codearts-image-transport` | `0bd7910` | docs: 记录多模态修复与宿主契约限制 | WORKLOG |
| 12 | `15cc0a0` | （`fix/chain-channel-members` 内） | `e2ff701` | 接线上游链目录行、保留完整渠道 ID（#177 #191 #219） | aggregate、combos、index、lib |
| 13 | `ee0f6db44039e8dbe4c85434b540ad0cf888ac24` | `fix/chain-channel-members` | `15cc0a0` | 分组成员时保留渠道身份 | combos、lib |
| 14 | `ffc7b99a0f94df868b0347c987da71c83e30c9ff` | `fix/openai-channel-tools` | `ee0f6db` | 转换 function tools 并保持 tool result 配对（#234） | channel-lane、lib |

说明：第 5、8、10 号提交没有单独分支 ref，它们是相邻分支内的中间提交，`fix/account-store-reconcile`、`fix/codearts-model-catalog`、`fix/codearts-image-transport` 分别指向该组最后一个提交。按上轮记录，这些组内中间提交与末提交必须一起交接。

## 4. 已完成修复与可找到的证据

证据均在 `repair-artifacts/`（日志尾部含 `START=`、命令、通过计数、`EXIT_CODE=`），`repair-artifacts/exit-codes.log` 为汇总。以下退出码与计数为**日志原文**，非转述。

| 修复 | 分支 / 提交 | 证据文件 | 退出码 | 通过计数 |
|---|---|---|---|---|
| #183/#200/#206 账本安全 | `fix/account-store-safety` @ `ac32c08` | `s3-store-before.log` / `s3-store-after.log` / `s3-store-extended.log` | 1 → 0 / 0 | 修复前失败；修复后 0 失败 |
| #240 凭据优先级 | `fix/credential-priority` @ `60a34c5` | `s3-priority-before.log` / `-after.log` | 1 → 0 | 修复前失败；后通过 |
| #240 可用性诊断 | `fix/account-availability` @ `a8202ea` | `s3-availability-before*.log` / `-after.log` | 1 → 0 | 含一次夹具错误（`-before-corrected`） |
| 持久化并发对账 | `fix/account-store-reconcile` @ `af87dbf`+`b5a1775` | `s3-reconcile-before.log` / `-after.log` / `-types.log` | 1 → 0 | host tsc 0 |
| #212/#235 图片三态 | `fix/image-selection-semantics` @ `e79dd94` | `s4-images-after.log` | 0 | 9 passed (2 files) |
| #237 CodeArts 目录 | `fix/codearts-model-catalog` @ `1206309`+`0c54e67` | `s4-codearts-before.log` / `-after.log`(1) / `-corrected.log` | 1 → 1 → 0 | **18 passed (3 files)** |
| #215 图片传输 | `fix/codearts-image-transport` @ `0bd7910` | `s4-transport-after.log` | 0 | 7 passed (2 files) |
| #177/#191/#219 路由链 | `fix/chain-channel-members` @ `15cc0a0`+`ee0f6db` | `s5-chains-before.log` / `-after.log`(1) / `-corrected.log` | 1 → 1 → 0 | **27 passed (3 files)** |
| #234 OpenAI Tools | `fix/openai-channel-tools` @ `ffc7b99` | `s5-tools-after.log` | 0 | **40 passed (4 files)** |

各阶段 `*-build.log` 均为构建日志（2611 字节，与基线 `baseline-artifacts/build.log` 同尺寸，含相同的 react-dom external、TS7 API 提示）。

与上轮报告数字的核对结论：

- #237 的“18 项”来自 `s4-codearts-corrected.log`（3 文件 / 18 通过），**成立**；但同一修复的 `s4-codearts-after.log` 退出码为 1，说明中间有一次失败运行，最终以 corrected 日志为准。
- #215 的“7 项”成立（`s4-transport-after.log`）。
- 路由链的“27 项”来自 `s5-chains-corrected.log`，**成立**；`s5-chains-after.log` 退出码为 1（`trae:vendor/model` 被拆成 `trae/vendor/model`），属于修复过程中被后续提交`ee0f6db` 修正的真实失败，不是噪声。
- #234 的“40 项”成立（`s5-tools-after.log`，4 文件）。
- 上述均为**定向测试**，不是全量回归；全量回归尚未在本轮执行（见 §8）。

## 5. 已验证 / 未验证边界（继承并核实）

已由日志证实的：定向 Vitest 通过、各修复分支的 host tsc 与 tsdown 构建退出 0、基线全量 161 文件 / 1753 测试通过（`baseline-artifacts/vitest.log`）。

**没有任何证据**支持以下项目，交接继续标注为未验证：

- 真实 DSH 宿主加载与 UI 渲染（含 1280 / 390 两档）。
- 真实渠道鉴权、真实模型调用、真实图片理解端到端。
- 真实账号持久化损坏恢复与跨进程竞争。
- 跨平台浏览器发现（本机仅 Windows）。
- 国际站（global）真实端点、AutoClaw Token 续期、MagicRew 组织码透传。
- 付费/真实账号的任何测试。

## 6. 缺失资产（不伪造，不联网补齐）

| 资产 | 状态 | 影响 |
|---|---|---|
| `xdpool-design/` 设计源 | **不存在**。HEAD 与工作区均无；`scripts/extract-design-css.mjs` 硬编码的 `D:/dsh-home/xdpool-design` 及其父目录 `D:\dsh-home` 均不存在 | #227 布局与 #236 reduced-motion 作用域修改必须先有设计源；当前不能按 AGENTS 约定“先改设计稿再提取” |
| vendor 的 TypeScript 源 | **不存在**。`vendor/channel-pack/` 只有 `LICENSE`、`NOTICE.md`、`pack.js`、`qoder-auth-wasm.wasm` | 目录/图片修复只能以 bundle 补丁形式维护，无法从 TS 源重建 |
| 242 条 Issue/PR 的原始 JSON/评论快照 | 不存在独立存档；只有 `../dsh-xdpool-review.md` 快照 | 端点级细节缺失时只能记“未知”，不得臆造协议 |
| 单独的测试流程调查文档 | 不存在；结论已并入 `WORKLOG.md` | 无影响 |
| 阶段 5 的 WORKLOG 记录 | 不存在（本次补齐） | 见 §7 |
| `INTEGRATION_TEST_REPORT.md`、`LOCAL_REPAIR_HANDOFF.md` | 不存在 | 本轮待产出 |
| 测试日志的 Git 跟踪 | 不存在（被 `.gitignore` 忽略） | 若按分支交接会丢失证据 |

## 7. 中断位置与已知未完成项

上轮最后一次“更新文档并启动阶段 6”的操作未生效。实测确认：

1. 阶段 4 记录之后的 `WORKLOG.md` 没有阶段 5 段落 —— **阶段 5 代码完成、文档未归档**。
2. 阶段 5 的代码成果已全部提交（#237/#215/#177/#191/#219/#234 共 7 个提交），未提交修改为零。
3. 阶段 6 完全未启动：没有 `autoclaw`/`magicrew`/`browser`/`region` 相关的修复提交。
4. #239 未改，本文件 §9 记录本次核实结论。
5. 全量 Integration 验收与两份最终文档未做。

## 8. 本轮已确认的关键判定

### 8.1 #239 `requestImageBudgetCount` 宿主契约（已核实，结论：当前宿主不存在该契约）

核对三层证据：

1. **安装的宿主类型**：`node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/types/config.d.ts` 只有 `maxRequestImageBytes`、`requestImagePixelBudget`、`requestImageMaxBytes` 三个图像预算字段；`ResolvedPiAiProviderProfile` 同样只有这三个解析后字段。
2. **宿主配置 schema 与消费点**：同包 `lib/index.js` 的 zod schema（约 1011–1013 行）只声明上述三个键；解析逻辑（1063–1068）只读取这三个；发给 `offloadRequestImagesWithPolicy` 的策略对象（1286–1299 行）只包含 `representation`、`maxBytes`、`byteQuantum: 1`、`byteLength`、`placeholder`，**没有 `maxImages`/计数预算**。
3. **协议类型是否预留**：`@deepseek-ai/dsh-llm/lib/types/content.d.ts` 的 `RequestImageOffloadPolicy` 确实定义了可选 `maxImages`（“Image count accepted by the route”），但安装的宿主适配器从不设置它；在整个 `node_modules/@deepseek-ai/` 中检索 `requestImageBudgetCount`、`imageBudgetCount`、`budgetCount` 均无命中。

结论：`requestImageBudgetCount` 不是本机安装宿主（`@deepseek-ai/dsh-llm-pi-ai@0.1.5-rc.2`，项目 `package.json` 声明 `^0.1.5-rc.2` 区间）的消费契约。这是**宿主版本/契约差异，不是插件实现缺陷**；在本版本强行补字段会写入宿主既不校验也不读取的死配置。保持不改，等目标宿主版本明确后再实现。

### 8.2 分支链完整性

`main..HEAD` 线性，无 merge 提交、无悬空提交。8 个 `fix/*` 分支全部指向链上的提交，`repair/records` 指向链首文档提交。未发现未归档提交。

## 9. 下一步执行任务（本轮）

1. 补齐 `WORKLOG.md` 阶段 5 记录，并写入 §8.1 的 #239 结论。
2. 阶段 6（渠道生命周期）：#223 AutoClaw 续期与多账号、#230 MagicRew 组织码透传、#242 跨平台浏览器发现、#244 每凭据站点配置。每项独立分支 + 回归测试 + 提交 + WORKLOG。
3. 阶段 7（遗留问题）：按 `PR_INTEGRATION_PLAN.md` 的顺序，优先真实稳定性 Bug；设计源缺失的 #227 布局与 #236 只做可验证部分，其余明确标未解决。
4. Integration：新建 `integration` 分支整合全链，执行 主 tsc → 客户端 tsc → tsdown → Vitest 全量，生成 `INTEGRATION_TEST_REPORT.md`。
5. 生成 `LOCAL_REPAIR_HANDOFF.md`。

边界继续有效：不 push、不建 PR、不访问 GitHub、不 rebase/reset/squash、不删分支、不使用真实账号。
