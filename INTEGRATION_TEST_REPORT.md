# dsh-xdpool 阶段 8：Integration 全量验收报告

日期：2026-12-05（Asia/Shanghai）。身份：独立贡献者；仅本地验证，未推送、未建 PR、未访问 GitHub。
分支：`integration`。本文件记录两次验收：**最新一次（核心 BIG 轮）在 `3bdb0aa` 上**；下面 §1–§7 是阶段 8 的历史记录（`24ad6d2`，172 文件 / 1822 项），保留以便追溯。

## 0. 最新一次验收（核心 BIG 轮，`3bdb0aa`）

| 步骤 | 命令 | 退出码 | 结果 | 日志 |
|---|---|---:|---|---|
| 主 TypeScript | `tsc -p tsconfig.json --noEmit` | 0 | 通过 | `repair-artifacts/s10-host-types.log` |
| 客户端 TypeScript | `tsc -p tsconfig.client.json --noEmit` | 0 | 通过 | `repair-artifacts/s10-client-types.log` |
| 构建 | `tsdown` | 0 | 通过 | `repair-artifacts/s10-build.log` |
| Vitest | `vitest run`（全量） | 0 | **174 文件 / 1838 项通过**，22.48 秒 | `repair-artifacts/s10-vitest.log` |

与基线的对比：161 → **174** 文件、1753 → **1838** 项；失败/跳过均为 0。
本轮新增 2 个测试文件（`account-store-recovery` 5 项、`credit-package-semantics` 10 项），并在 `non-streaming` 增补 1 项。
**没有失败项需要处理；第一次全量运行即为全绿**（历史那次的回归见 §3）。

首次全量之后只增加了 Markdown 文档与一份 `chore(build)` 产物提交，未再改源码或测试。

## 1. 结论

在整合全部阶段 3–7 修复后的 `integration` 分支上，**主配置类型检查、客户端类型检查、tsdown 构建、Vitest 全量测试全部退出 0**：

| 步骤 | 命令 | 退出码 | 结果 | 日志 |
|---|---|---:|---|---|
| 主 TypeScript | `tsc -p tsconfig.json --noEmit` | 0 | 通过 | `repair-artifacts/s8-host-types.log` |
| 客户端 TypeScript | `tsc -p tsconfig.client.json --noEmit` | 0 | 通过 | `repair-artifacts/s8-client-types.log` |
| 构建 | `tsdown` | 0 | 通过（见 §5 警告） | `repair-artifacts/s8-build.log` |
| Vitest | `vitest run`（全量） | 0 | **172 文件 / 1822 项通过** | `repair-artifacts/s8-vitest.log` |

执行顺序严格按要求：**主 tsc → 客户端 tsc → 构建 → Vitest**（构建先于测试，因为部分用例读取 `lib/`）。
客户端类型检查**独立执行并单独保存退出码**，没有依赖 CI 的 `continue-on-error`。

## 2. 与基线的对比

| 项目 | 阶段 1 基线（`81cb4e0`） | 本次 integration | 差值 |
|---|---|---|---|
| 测试文件 | 161 | 172 | +11 |
| 测试项 | 1753 | 1822 | +69 |
| 失败 / 跳过 | 0 / 0 | 0 / 0 | — |
| 主 tsc | 0 | 0 | — |
| 客户端 tsc | 0 | 0 | — |
| 构建 | 0 | 0 | — |

新增的 11 个测试文件：阶段 3–5 的 6 个（`account-store-safety`、`credential-source-current`、`image-selection-semantics`、`codearts-catalog.behavior`、`codearts-images.behavior`、`channel-tools.behavior`），本轮 5 个（`default-browser-discovery`、`magicrew-org-code`、`autoclaw-accounts`、`autoclaw-routes`、`web-status-concurrency`）。

## 3. 验收中发现并修复的真实回归

**第一次全量运行不是全绿**，如实记录：

- 结果：`1 failed | 1821 passed (1822)`，失败项 `tests/account-nickname.test.ts > autoclaw 构造凭据时带上 nickname`。
- 根因（两层）：
  1. 阶段 6 的 #223 修改把浏览器登录读到的 `autoglm/userId` 从 `nickname` 移到了 `accountId`，破坏了“登录时写入昵称”的既有契约——这是**本轮改动引出的真实回归**。
  2. 该断言此前其实**命中了错误的位置**：模式的可选来源里包含 `credential`，于是 `strip()` 中 `...(credential.nickname === undefined ? {} : { nickname: ... })` 满足了它，而 `strip()` 是从已存记录读给前端、不是登录写入。测试文件自己的注释就警告过这一点，但 `credential` 这个来源让防护失效。
- 处理：源码恢复“`nickname` 与 `accountId` 同时写入”；测试的通用模式移除 `credential` 来源，并为 AutoClaw 单独钉 `/nickname:\s*result\.userId/`（其登录结果只有 `userId`）。**没有删除用例、没有放宽到“文件里出现过 nickname”**。
- 修复后重跑：`172 passed (172)` / `1822 passed (1822)`，退出码 0。
- 提交：`3b9aab5`，只存在于 `integration` 分支，交接文档标注为发布 #223 时必须一并带上。

## 4. 测试类型的分层说明

| 层次 | 本次状态 | 说明 |
|---|---|---|
| 全量自动化测试 | ✅ 已执行 | 172 文件 / 1822 项，真实退出码 0 |
| 行为模拟测试 | ✅ 已包含在上面的全量里 | 各修复分支新增的用例用夹具/假上游验证行为，如 `channel-tools.behavior`、`codearts-images.behavior`、`magicrew-org-code`、`autoclaw-accounts`、`web-status-concurrency`、`default-browser-discovery` |
| 构建检查 | ✅ 已执行 | tsdown 退出 0；产物 `lib/bin.js`、`lib/index.js`、`lib/index.d.ts` 已随源码重建并提交 |
| 真实宿主验证 | ❌ **未执行** | 未在真实 DSH 宿主加载插件、未看 UI 渲染、未做 1280/390 两档真实布局检查 |
| 真实渠道验证 | ❌ **未执行** | 未登录任何真实账号、未调用真实上游模型/图片/签到接口 |
| 付费账号验证 | ❌ **未执行** | 未使用任何真实付费账号 |

自动化通过**不能**替代后三项；本报告不把它们写成通过。

## 5. 环境与警告

- Node `v24.23.0`、pnpm `11.29.0`，来自仓库外 `../baseline-toolchain/`；未修改全局工具链。
- Windows 环境，非 Ubuntu CI 的等价重跑。
- 构建警告（与基线一致，未新增）：`react-dom` 被当作 external、TypeScript 7 API 为实验特性、CJS/ESM 提示。`src/client/CreditDot.tsx` 的 `react-dom` 解析问题说明**宿主能否提供该模块仍待真实验收**。
- Vitest 提示 `NO_COLOR` 与 `FORCE_COLOR` 同时存在；以及 transform 未持久化缓存。均不影响结果。
- pnpm 警告 `package.json` 的 `pnpm` 字段不再被读取；未修改依赖政策。

## 6. 构建产物状态

- 每个源码提交都同提交了重建后的 `lib/`（`lib/bin.js`、`lib/index.js`、`lib/index.d.ts`），满足 `.gitignore` 中“改源码必须重建产物”的约定。
- vendor 补丁（#237/#215）只改 `vendor/channel-pack/pack.js`，不进入 `lib/`；bundle 无 TS 源，无法从源码重建（见阶段 2 的资源缺失记录）。
- `baseline-artifacts/` 与 `repair-artifacts/` 被 `.gitignore` 的 `*.log` 规则忽略，**不在** `integration` 分支里（避免发布 PR 时夹带日志）。它们已用 `git add -f` 提交到独立的 `evidence` 分支（`de15ce6`），并在工作区保留一份；取证时可任选其一。详见 `LOCAL_REPAIR_HANDOFF.md`。

## 7. 尚未验证的项目（不得当作已通过）

1. 真实 DSH 宿主加载、插件入口出现、卡片渲染、1280 与 390 两档布局。
2. 真实渠道登录与模型调用：CodeArts、MagicRew、AutoClaw、WorkBuddy、Loomy 等。
3. 真实图片理解端到端（CodeArts 附件读取 → 上游看图）。
4. AutoClaw Token 真实过期与续期（端点缺失，见阶段 6 记录）。
5. CodeArts 国际站（端点与能力均无证据，见阶段 6 记录）。
6. 真实 macOS/Linux 上的浏览器发现（本轮只有注入夹具验证）。
7. 真实多账号切换与删除在宿主卡片上的表现（客户端未改，仍按 `accounts` 数组渲染）。
8. 状态卡在真实账号数下的耗时（未复现 issue 的 12.6 秒，也未声称已消除）。
9. 跨进程并发写 `autoclaw-accounts.json` 的实机竞争（仅做了 store 锁单元级验证，历史阶段 3 有一项跨进程用例覆盖 account-store，不是本渠道）。
10. `#239` 的 `requestImageBudgetCount`：当前宿主契约不存在该字段（详见 `WORKLOG.md` 阶段 5 与 `RECOVERY_STATE.md` §8.1）。
