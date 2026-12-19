# AOCI 部署与隔离验收

**结论**　2026-12-15 在 `fix/ui-mode-segmented-control` 的 3.4.2 工作区部署了仅供仓库研发使用的 Windows x64 AOCI-CODE 0.2.0。HEAD 为 `2ab1164`，对应 #291 已合并。未变更产品源码、宿主、版本或依赖。未提交或发布。

## 发行来源和变更

[发行页](https://github.com/aoci-spec/aoci-code/releases/tag/v0.2.0) 标记为稳定版，源提交 `93f3e5ab17256c4fe3c5e8f908cd33fca03b2409`。发行清单的 source_dirty 为 false。用 gh 下载官方 ZIP、SPDX、SHA256SUMS、清单及证明。对前四件逐一运行 `gh attestation verify`，绑定上游仓库、release.yml、refs/tags/v0.2.0 和完整提交，均各有一个验证成功的匹配。核对 GitHub 摘要、SHA256SUMS、解压后 `--version` 及文件 SHA256，详见 [VERSION](../../tools/aoci/VERSION)。未另行运行 Cosign。

将原始 aoci.exe、LICENSE、NOTICE、PATENTS、TRADEMARKS、THIRD-PARTY-NOTICES 与对应 SBOM 放入 [tools/aoci](../../tools/aoci/README.md)。五份许可和声明与上游标签中的文件逐字节一致。当前授权为 [FSL-1.1-MIT](https://github.com/aoci-spec/aoci-code/blob/v0.2.0/LICENSE)，用作本仓研发工具，保留所附声明和第三方组件来源。本次仅准备本地版本化文件。公开发布前仍应复核 PATENTS、TRADEMARKS 的法律审阅提示，不宣称已经获得单独法律意见。

## 主机与项目边界

- 初始化前在系统临时目录保留原 AGENTS.md、.gitignore。执行项目级 `init --agent codex --locale zh-CN`，核实两份原文件的完整字节序列仍为新文件前缀，新增 AOCI 指引与忽略项。没有添加 hooks。新 .gitattributes 仅管 AOCI 资产，避免改变业务文件换行。
- .codex/config.toml 由本机生成并被 Git 忽略。子目录 src/client 中 `codex mcp list --json` 仍显示根目录的可执行文件和 --repo。临时目录中 AOCI 数量为 0，Magpie 数量为 1。未修改用户级配置、Magpie Library、登录、模型或路由。
- 桌面已有控制通道连接返回 OS 10050。新建无模型请求的临时项目会话，执行 `config/mcpServer/reload` 并用带 threadId 的 `mcpServerStatus/list` 核实 AOCI 9 个工具及 Magpie 192 个工具，包含 GitHub、Memory 和 Web Search。当前既有聊天未自动增加同名原生工具，因此建档用相同配置的 stdio 连接。实际 initialize 返回 aoci-code 0.2.0，工具列举和 aoci_rules 均成功。此证据不代表所有第三方服务或 LayerFS 都通过了端到端调用。
- 预览发现 full 会纳入被 Git 忽略的主机设置，默认 root 排除项又会漏掉 vendor。首次 scan 前改用 production 加显式 tests 索引规则，从 root 排除项中移出 vendor，硬排除 .codex 和 .tmp。保留内置敏感路径防护。将历史副本、旧日志、产品编译件、媒体、锁文件、WASM 和第三方清单设为 observe，变化需审查。单写入会话，批次最多 16 个对象。规则保存在 .aoci/config.json。

## 包验收和后续条件

对比部署前后的 `npm pack --dry-run --json --ignore-scripts`，3.4.2 均为 30 项、7,995,455 字节、SHA1 `64f5767b66b135be8c6c11e2afe9be73b2221394`。包中没有 tools、宿主配置、项目文档或 AOCI 资产。package.json.files 已有限定清单，tsdown 只从 src 的三个入口构建。npm 提示两项现有 pnpm 配置不能识别，不影响此结果。

项目准备就绪后按 Guide 完成 Baseline 和逐文件语义。scan 或握手成功都无法单独证明建档成功。索引完成和文档落盘后应再次检查包与治理状态。
