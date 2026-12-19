# AOCI 接入位置决策

**采用仓库级 Codex stdio。** 在受信任的 XDPool 工作区内，Codex 直接启动仓库内的 AOCI。用绝对路径绑定程序及 `--repo`。项目知识随 Git 共享，主机配置留在本机。保留 Magpie 的现有工具入口。不开可选 hooks、数据库连接或模型代理。

## 完成情况与比较

| 维度 | 本项目 Codex 直连 | 通过 Magpie |
|---|---|---|
| 部署复杂度 | 官方 init 支持，一份本机配置 | 先登记 Library 服务，再按目录和 Agent 分配，另选 shared/direct |
| 项目隔离 | 仅从受信任项目读取，进程绑定此工作副本 | 有项目键和 Agent 列表。共享路由还存在无项目的入口，绝对路径可能指回另一工作副本 |
| 多 Agent 使用 | 共同读 Git 索引，其他客户端按各自路径初始化 | 可分配给多个受支持 Agent。DSH profile 没有这类项目文件 |
| 写入安全 | 每个进程有确定的根，团队约定同一工作树一位写入者 | direct 可得到类似效果，Hub 复用进程无法替团队决定谁编辑同一语义 |
| 环境兼容性 | Windows amd64，Codex CLI 0.177.4，沿用现有登录与模型 | 0.1.6446 支持自定义 command、args、env、stdio 及直连 |
| 维护成本 | 换机器或工作副本时本地重新初始化 | 每台机器确认路径、Library、项目分配、直连、工作树继承和客户端配置 |
| 对现有配置影响 | 增加被忽略的 .codex/config.toml，AGENTS 仅追加官方块 | 要改全局 Library 记录，保存还会同步配置。无需修改核心 |

## 验证依据

1. 本机 Scoop 中的 magpie.exe 版本 0.1.6446 与[官方发行件](https://github.com/yetone/magpie-releases/releases/tag/v0.1.6446)的 SHA256 一致，值为 `5ee3d39abbeb71cfd18c1007c7bfc68a0f9fd88b7a9ac8fa81cb838a960ecde5`。Go 构建信息为 `d4ac6cbfb02321df7bcb1f2f4dc88d2eca110bcf`、modified=false。已通过 GitHub CLI 核实同名源标签。以下判断来自这个提交。
2. [Server](https://github.com/yetone/magpie/blob/d4ac6cbfb02321df7bcb1f2f4dc88d2eca110bcf/internal/library/mcp.go#L38-L104) 提供自定义命令、参数、环境、Agents、禁用工具、Local 和 Hub。Local 约束跨机同步，不限制哪一个仓库能调用。[项目 CLI](https://github.com/yetone/magpie/blob/d4ac6cbfb02321df7bcb1f2f4dc88d2eca110bcf/internal/cli/library_project_cli.go#L24-L30) 有 main-only 和 agents 参数，缺省可能发给多个宿主。
3. [项目文件映射与同步](https://github.com/yetone/magpie/blob/d4ac6cbfb02321df7bcb1f2f4dc88d2eca110bcf/internal/library/project_mcp.go) 将 codex 映射至 .codex/config.toml，校验写入位置，保留非托管重名项。ProjectServer 必须找到全局已有服务。项目目录约束配置写到哪里，实际启动根仍须单独绑定。
4. [Hub 选择逻辑](https://github.com/yetone/magpie/blob/d4ac6cbfb02321df7bcb1f2f4dc88d2eca110bcf/internal/library/mcp_hub.go#L330-L360) 按 agent 和 project key 合并可见集合，对无 agent 的入口也有非隐藏服务分支。[direct](https://github.com/yetone/magpie/blob/d4ac6cbfb02321df7bcb1f2f4dc88d2eca110bcf/internal/library/mcp_hub.go#L82-L108) 可排除共享。Hub 的 [dialStdio](https://github.com/yetone/magpie/blob/d4ac6cbfb02321df7bcb1f2f4dc88d2eca110bcf/internal/library/mcp_hub.go#L1347-L1368) 复用服务启动逻辑，并未在每次调用时重绑项目。参见[官方路由说明](https://usemagpie.ai/docs/mcp-router)。本机无须新增此暴露面，未测试对外授权或访问其他账户。
5. [AOCI 跨进程提交锁](https://github.com/aoci-spec/aoci-code/blob/v0.2.0/internal/fs/lock.go#L1-L25) 串行化提交临界区，规划阶段仍可能过期。[并发约定](https://github.com/aoci-spec/aoci-code/blob/v0.2.0/docs/cognition-volumes.md) 要求收到 write_conflict 后按提示重新 Maintain，禁止手工移锁或重放过期计划。跨工作副本通过 Git 审核，不能共享绝对配置或直接复制另一副本的本地状态。
6. 按[Codex 项目配置](https://learn.chatgpt.com/docs/config-file/config-basic)和 [MCP 字段](https://learn.chatgpt.com/docs/config-file/config-reference)核实信任条件。接入前项目无 .codex/config.toml。CLI 只筛选名称和开关，magpie、cua_repl、node_repl 启用，无 aoci 重名。当前会话列出了 Magpie 的 GitHub、Memory、Web Search 等工具，Memory 已实际返回结果。LayerFS 无独立可见测试工具，原状态未核实，未改其设置。

## 实施范围、风险和下一阶段

- 在 `fix/ui-mode-segmented-control` @ `2ab1164`（#291 已合并）按选择保留 3.4.2。本阶段新增本文，未改任一客户端配置或 Git 引用。
- 按[官方接入流程](https://github.com/aoci-spec/aoci-code/blob/v0.2.0/docs/agent-integrations.md)核验发行件后放入 tools/aoci，先备份 AGENTS.md 与 .gitignore，再执行 `aoci --repo <本工作副本绝对路径> init --agent codex --locale zh-CN`。核对配置、忽略规则、原有规则和打包边界后再 scan。用实际 MCP Guide 驱动后续建档。
- 若工具未出现在当前宿主，先请求[官方 MCP 刷新](https://learn.chatgpt.com/docs/app-server)，再验证根目录和工具清单。独立进程测试和当前聊天可见性分开报告。不得重启他人的进程。
- 不改 Codex 用户配置、模型、授权或请求路径。不修改 Magpie 核心或 Library，不把 ChatGPT 登录转交给第三方。若以后需要统一分发，另行批准并备份 Library，使用本机专用服务、direct、无全局 Agent、显式项目与 Agent 名单，限制继承并逐工作副本验证绝对路径。使用前做其他项目不可见的反向验证。
