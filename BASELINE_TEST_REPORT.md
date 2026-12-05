# dsh-xdpool 阶段 1：测试基线报告

日期：2026-12-05，Asia/Shanghai。身份：独立贡献者；仅本地验证，未发布或修改远端。

## 结论

在未修改源码、测试、配置和锁文件的情况下，依赖安装、主配置类型检查、客户端类型检查、构建和 Vitest 均成功。Vitest 为 **161 个文件、1753 项测试全部通过**，无失败或跳过。阶段 1 完成；阶段 2 未开始，须等待用户明确指示。

## 基线与环境

- 仓库：当前文档所在的 `dsh-xdpool/`。
- 分支：`main`；执行前后 HEAD 均为 `81cb4e0fa08d4ee46eac9d9308c09a13844cf7ae`；项目 3.0.7。
- 开始时仅存在阶段 0 新增、未跟踪的 `WORKLOG.md`；无用户源码修改。
- Windows `10.0.26300.0`；PowerShell `7.7.0 Core`（继承阶段 0 实测）。本次是 Windows 验证，并非对 Ubuntu CI 的实际重跑。
- 原全局工具为 Node `26.14.0`、pnpm `12.16.1`；未更改全局安装或持久 PATH。
- 本次进程局部使用 Node **24.23.0**、pnpm **11.29.0**，与 CI 指定的主版本一致。
- 项目解析工具：TypeScript `7.0.2`、tsdown `0.23.0`、rolldown `1.2.7`、Vitest `5.0.0`。

局部工具链位于仓库外 `../baseline-toolchain/`：

- Node 下载自 `https://nodejs.org/dist/v24.23.0/win-x64/node.exe`，已对照官方 `SHASUMS256.txt` 验证。
- Node SHA256：`1A86B01B32F129527AAF4226C334A8F75A0D318FD021C9F05112F3B8BAC08C25`。
- pnpm 从官方 npm registry 安装 `pnpm@11.29.0`，工具链安装退出码 0。
- 项目依赖缓存使用 `C:\Users\choka\AppData\Local\pnpm\store\v11`；未改项目 `.npmrc`。

## 执行结果与证据

命令复用 `.github/workflows/ci.yml`，仅将可执行入口适配为 Windows `.cmd`。先构建再运行 Vitest。

| 项目 | 退出码 | 结果 | 日志 |
|---|---:|---|---|
| frozen-lockfile 安装 | 0 | 成功，锁文件无需更新，196 packages；耗时约 9.5 秒 | [install.log](baseline-artifacts/install.log) |
| 主配置 TypeScript | 0 | 通过，02:41:43.327–02:41:44.471 | [typecheck-host.log](baseline-artifacts/typecheck-host.log) |
| 客户端 TypeScript | 0 | 通过，02:41:44.476–02:41:45.305 | [typecheck-client.log](baseline-artifacts/typecheck-client.log) |
| tsdown 构建 | 0 | 通过，02:41:45.309–02:41:47.022；有下列警告 | [build.log](baseline-artifacts/build.log) |
| Vitest | 0 | 161 files / 1753 tests passed；02:41:47.026–02:42:12.121；Vitest 报告 24.39 秒 | [vitest.log](baseline-artifacts/vitest.log) |

失败测试名称列表为空；无需失败片段。上述正式检查均已执行，未删除、跳过测试，未改造测试体系。客户端检查独立执行并通过，没有依赖 CI 的 `continue-on-error`。

CI 注释称客户端存在 6 处既有类型错误，但本次实际退出码为 0；这是注释与本次观测的差异，不据此修改工作流，也不推断其他环境一定通过。

## 环境问题与警告

1. 首次尝试直接用 PowerShell `&` 启动 `pnpm.cjs` 时，报“无法在管道中间运行文档”，pnpm 未执行。这是启动方式错误，随后改用 `node .../pnpm.cjs` 完成安装，不属于项目测试失败。安装日志中较早的 `INSTALL_EXIT=0` 是遗留的上一次进程退出码，**无效**；日志已追加 CORRECTION，真实安装结果以最后的 `PNPM_INSTALL_EXIT=0` 为准。
2. pnpm 提示不再读取 package.json 的 `pnpm.onlyBuiltDependencies`；本次未修改依赖政策或配置。
3. 构建提示推荐 ESM、TypeScript 7 API 尚属实验性质，构建仍成功。
4. `src/client/CreditDot.tsx:34` 的 `react-dom` 无法解析，构建器将其作为 external。自动化通过不能证明真实宿主能正确提供该模块；宿主运行验收仍待后续授权。
5. 环境同时存在 `NO_COLOR` 与 `FORCE_COLOR`，产生告警；未为隐藏输出更改它们。

## 工作区与产物

执行后 HEAD 未变。`git diff --exit-code -- package.json pnpm-lock.yaml src tests vendor .github` 返回 0；未修改源码、测试、manifest、锁文件或 CI，也未创建修复分支、提交或 integration 分支。

重建触碰了 `lib/bin.js`、`lib/client.js`、`lib/index.d.ts`、`lib/index.js`，`git status` 显示 M，但 `git diff --raw`、内容 diff 均为空。逐个执行 `git hash-object --path=<file> <file>` 与 `git rev-parse HEAD:<file>` 比对，四者完全相同，`git ls-files --eol lib` 显示索引和工作文件均为 LF。结论是 **Git 归一化内容与 HEAD 一致，未发现可提交的产物内容差异**；不能把状态标记当作 Bug 修复。未重置文件、改 Git 配置或覆盖产物来消除标记。

`baseline-artifacts/generated-lib.patch` 为 0 字节，与空 diff 一致；它不是修复补丁。Git 提示下次触碰可能将 LF 改为 CRLF，供后续交接时留意。

新增工程资料为本报告、更新后的 `WORKLOG.md`、`baseline-artifacts/` 及仓库外工具链。日志文件受仓库 `*.log` 忽略规则影响，普通 Git 提交不会自动包含它们；本地交接须一并保留该目录。汇总退出码见 [exit-codes.log](baseline-artifacts/exit-codes.log)，工具链准备见 [toolchain.log](baseline-artifacts/toolchain.log)。

## 可复现命令

保留本工作区的 `../baseline-toolchain/` 和锁文件，在仓库根执行。每条命令后立即保存退出码；复跑会更新构建产物。

```powershell
$env:PATH=(Resolve-Path '..\baseline-toolchain').Path+[IO.Path]::PathSeparator+$env:PATH
$env:npm_config_auto_install_peers='false'
$env:npm_config_registry='https://registry.npmjs.org'
$env:CI='true'
node --version
node '..\baseline-toolchain\node_modules\pnpm\bin\pnpm.cjs' --version
node '..\baseline-toolchain\node_modules\pnpm\bin\pnpm.cjs' install --frozen-lockfile --registry=https://registry.npmjs.org --config.auto-install-peers=false
$installExit=$LASTEXITCODE
.\node_modules\.bin\tsc.cmd -p tsconfig.json --noEmit
$hostTypecheckExit=$LASTEXITCODE
.\node_modules\.bin\tsc.cmd -p tsconfig.client.json --noEmit
$clientTypecheckExit=$LASTEXITCODE
.\node_modules\.bin\tsdown.cmd
$buildExit=$LASTEXITCODE
.\node_modules\.bin\vitest.cmd run
$vitestExit=$LASTEXITCODE
[pscustomobject]@{Install=$installExit;HostTypecheck=$hostTypecheckExit;ClientTypecheck=$clientTypecheckExit;Build=$buildExit;Vitest=$vitestExit}
```

若需重建局部工具链，使用上述官方 Node 地址并校验官方 SHA256，pnpm 安装命令为：

```powershell
npm install --prefix '..\baseline-toolchain' --no-save --package-lock=false --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org pnpm@11.29.0
```

## 未执行与下一阶段边界

未执行真实 DSH 宿主 UI、真实渠道登录/模型调用、账号持久化实机恢复、真实图片端到端、付费账号验证、浏览器探针及前期六项隔离脚本重跑。这些均不标为通过。本次结果只是现有自动化基线，不代表已修复前期审查的问题。

下一步仅在用户授权阶段 2 后，基于已有报告和本地 PR refs 制定 `PR_INTEGRATION_PLAN.md`，记录复用范围、来源、依赖与风险；当前未进行该阶段工作。
