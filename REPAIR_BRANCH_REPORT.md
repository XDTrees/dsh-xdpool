# 修复分支与提交报告（REPAIR_BRANCH_REPORT）

日期：2026-12-05。仓库：`dsh-xdpool`（本地）。基线 `81cb4e0`；验收提交 `3bdb0aa`；相对基线 **31 个提交**（其后还有本轮文档提交，只改 Markdown，不参与构建与测试）。
所有分支为**线性堆叠**：后一个分支以前一个分支的提交为父。**不要 rebase / squash / 重排 / 删除**。

## 1. 完整提交链（从基线到 integration）

| # | 提交 | 分支指向 | 主题 |
|---|---|---|---|
| 1 | `31cbbed` | `repair/records` | docs: preserve local review, baseline and repair plan |
| 2 | `ac32c08` | `fix/account-store-safety` | 账号账本：保留损坏文件 + 扫描事务 + 跨进程锁 (#183 #200 #206) |
| 3 | `60a34c5` | `fix/credential-priority` | 只有本次读到的 live 凭据享优先级 (#240) |
| 4 | `a8202ea` | `fix/account-availability` | 有健康账号时不误报整池失效 (#240) |
| 5 | `af87dbf` | （无独立 ref，属 reconcile 组） | 并发持久化三方比较，不覆盖磁盘轮换 |
| 6 | `b5a1775` | `fix/account-store-reconcile` | docs: 账号修复证据 |
| 7 | `e79dd94` | `fix/image-selection-semantics` | 图片三态：未配置 / 显式全关 / 跟随上游 (#212 #235) |
| 8 | `1206309` | （catalog 组第 1 个） | CodeArts 保留发布 ID、容量、显式模态 (#237，源自 PR #237) |
| 9 | `0c54e67` | `fix/codearts-model-catalog` | 目录元数据与 65536 硬上限一致 |
| 10 | `0bd7910` | （image-transport 组第 1 个） | CodeArts 图片附件序列化 (#215) |
| 11 | `e2ff701` | `fix/codearts-image-transport` | docs: 多模态修复与宿主契约限制 |
| 12 | `15cc0a0` | （chain 组第 1 个） | 链目录接线 / 完整 ID / 内容变更发布 (#177 #191 #219) |
| 13 | `ee0f6db` | `fix/chain-channel-members` | 分组成链保留渠道身份 |
| 14 | `ffc7b99` | `fix/openai-channel-tools` | OpenAI tools / tool_calls / tool 消息转换 (#234) |
| 15 | `cb4d0aa` | `docs/recovery-phase5` | 资产恢复 + 阶段 5 证据 |
| 16 | `c61eba6` | `fix/browser-discovery` | macOS/Linux 浏览器发现 (#242) |
| 17 | `c117eea` | `fix/magicrew-org-code` | 组织码请求头透传 (#230) |
| 18 | `6929b6d` | `fix/autoclaw-accounts` | AutoClaw 同站多账号 + 稳定 id + 过期回退 (#223) |
| 19 | `5f0db74` | `docs/phase6` | 阶段 6 记录与两个阻塞项 |
| 20 | `8f2a04e` | `fix/automation-job-dispatch` | 按任务名执行并尊重 force (#222) |
| 21 | `07e90e9` | `fix/status-probe-concurrency` | 状态卡账号探测有界并发 (#220) |
| 22 | `83aa439` | `docs/phase7` | 阶段 7 记录与六项未改原因 |
| 23 | `3b9aab5` | （仅 integration） | AutoClaw 昵称契约回归修复（integration 全量测试发现） |
| 24 | `24ad6d2` | （仅 integration） | 阶段 8 验收报告 |
| 25 | `039eac2` | （仅 integration） | 最终交接书（上一轮） |
| 26 | `08ec0d4` | （仅 integration） | 证据位置说明修正 |
| 27 | `20b4229` | （仅 integration） | 提交数修正 |
| 28 | `faa8179` | `fix/account-store-recovery` | **本轮**：损坏账本隔离并从有效备份重建 (#183 #200 #206) |
| 29 | `23793a3` | `fix/credit-package-units` | **本轮**：金额量纲——包的绝对值不再按百分比换算 (#227) |
| 30 | `c40ead1` | `fix/stream-three-state` | **本轮**：stream 三态补齐显式 `true` 用例 (#233) |
| 31 | `3bdb0aa` | `integration` | **本轮**：重建 host 产物（`lib/bin.js`、`lib/index.js`） |

## 2. 本轮新增分支

| 分支 | 提交 | 依赖（父） | 内容 | 验收 |
|---|---|---|---|---|
| `fix/account-store-recovery` | `faa8179` | `20b4229` | `src/account-store.ts` + 2 个测试文件 | 11 项通过；host tsc 0 |
| `fix/credit-package-units` | `23793a3` | `faa8179` | `src/client/channel-rpc.ts`、`ChannelPoolSection.tsx`、新测试、`lib/client.js` | 10 项新增；相关 31 项通过；客户端 tsc 0 |
| `fix/stream-three-state` | `c40ead1` | `23793a3` | 仅 `tests/non-streaming.test.ts` | 12 项通过 |

`integration` 从 `20b4229` **fast-forward** 到 `c40ead1`，再补一个产物提交 `3bdb0aa`；没有 merge 提交，历史保持线性。

## 3. 依赖关系（发布时必须遵守）

- 每个 `fix/*` 分支包含它下面的**全部**提交；单独复制某一个分支会把它的前置一起带走，这是设计行为。
- 有 3 组修复由“组内多个提交 + 末提交”构成，**必须整组发布**：`fix/account-store-reconcile`（`af87dbf`+`b5a1775`）、`fix/codearts-model-catalog`（`1206309`+`0c54e67`）、`fix/codearts-image-transport`（`0bd7910`+`e2ff701`）、`fix/chain-channel-members`（`15cc0a0`+`ee0f6db`）。
- `fix/autoclaw-accounts` 发布时必须带上 `3b9aab5`（它在 integration 上，不在该分支上）。
- 本轮的 `fix/credit-package-units` 改变了客户端渲染口径，`fix/account-store-recovery` 改变了账本恢复行为，二者都建议随本轮一起发布。
- `evidence` 分支（`de15ce6`）不是发布链的一部分，只保存日志证据；它基于 `039eac2`，不包含本轮新日志（本轮日志在 `repair-artifacts/` 工作区，可再次 `git add -f` 更新）。

## 4. 证据文件

- `repair-artifacts/exit-codes.log`：退出码汇总（历史 + 本轮 `s10-*`）。
- `repair-artifacts/s10-store-test.log`、`s10-store-types.log`
- `repair-artifacts/s10-amount-build.log`、`s10-integration-build.log`
- `repair-artifacts/s10-host-types.log`、`s10-client-types.log`、`s10-build.log`、`s10-vitest.log`
- 这些日志被 `.gitignore` 的 `*.log` 规则忽略，**不在 `integration` 分支的提交里**；需要随仓库迁移时用 `git add -f` 更新 `evidence` 分支。

## 5. 工作区状态

- 当前分支 `integration`，HEAD `3bdb0aa`。
- 仅有未跟踪的 `baseline-artifacts/`（与上一轮一致）和 `lib/client.js` 的时间戳/换行归一化标记（内容 diff 为空）。
- 未 push、未创建/合并任何远端 PR、未删除任何分支。
