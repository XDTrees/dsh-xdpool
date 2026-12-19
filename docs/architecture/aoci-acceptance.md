# 首次 AOCI 建档验收

**通过当前版本的建档门槛，可以进入架构审计。** 首次可创作的 582 个对象全部有正式条目。渠道包的单文件构建件超过机器上限，保留基线指纹，另作人工核对。下列数量是 2026-12-15 北京时间首次验收时的快照，未计入本文及后续审计、路线文档。每次更新以实时 Guide 和检查结果为准。

## 完成情况与变更

- 根目录为 `E:/Repositories/dsh-xdpool`，分支 `fix/ui-mode-segmented-control`，HEAD `2ab116431eb55bdaf9448cdb308f7e5c72fec5ef`，版本 3.4.2。依[同步结论](git-pr-audit.md)保留 #291 的工作副本，未改 Git 历史、产品、版本和依赖。
- 项目内 AOCI-CODE 0.2.0 通过 stdio 握手。后续本聊天也已能直接调用原生 MCP 工具。整卷收据的服务版本、检出根和 `scope=all` 均匹配。接入和包隔离证据见[部署记录](aoci-deployment.md)。
- 首次 scan 建立 642 份基线记录。按当前 Guide 读取目标及关联证据，由模型撰写语义并提交完整批次。36 批各 16 项，末批 6 项，合计 37 批。再按 Guide 完成根概览并绑定基线。账本可按 `update_entries_batch`、`applied_count` 和正式写入结果复核，后续纠错单列。
- 共享资产为 [Root](../../aoci.txt)、[Meta](../../aoci.meta.txt)、[Code](../../aoci.code.txt)、[范围策略](../../.aoci/config.json)、[基线](../../.aoci/baseline.json)、[本地状态忽略规则](../../.aoci/.gitignore)。另有部署阶段的工具、换行规则、Git 忽略项和 AGENTS 追加块。主机配置、运行记录与备份留在本机。未删除文件，未暂存、提交或推送。

## 范围与完整性

| 首次范围 | 结果 | 解释 |
|---|---:|---|
| index | 586 | 3 个正式卷文件及 583 个代码域对象，含当前 src 217 个、tests 235 个 |
| code entries | 582 | 583 个对象扣除 1 个超限构建件。无待创作目标 |
| observe | 56 | 历史快照 33、旧日志 4、媒体 11、lib 4、锁文件 1、第三方声明及 SBOM 2、WASM 1。改动需复核 |
| exclude | 17 | 含运行资产、依赖、工具二进制和本机配置。两项内置敏感路径提示仅核对排除状态，未读内容，继续保留排除 |
| database | 未启用 | 当前无数据库证据绑定，未作数据库实测 |

`scope status --json` 报告策略与预算身份一致，`authoring_targets=0`、`observed_pending_review=0`、`requires_human_review=2`。后者对应内置排除的 `.npmrc` 和 `.github/secret_scanning.yml`，未解除防护。Observe 与 Exclude 不计入语义覆盖率。

## 验证结果

1. 首次完整批次收尾的 `terminal_proof` 给出 `aligned=true`、`structure_valid=true`、`check_passed=true`、`guide_complete=true`、`guide_next_action=none`。根概览完成后的 CLI 组合身份为 `41713b05acf2cdb921de046f369c5f8c3fed985fdbacd674370c5d76aa57b771`。
2. 12:32 首次整卷交付，13 段、8 块、582/582 条、估算 50,140 tokens，收到尾标并确认交付。Challenge 10/10，严格验证及治理对齐，系统框架掌握度自评 91%。12:37 因上下文压缩重新完整交付，独立验证 10/10。两次交付的范围摘要均为 `d5460708b8b7ef6bc3531d0b658d23c745d73e99f6ed4fe17d695cde6d7ce617`。100% 指这份正式索引的交付覆盖，不能外推到全部文件或所有运行时场景。
3. 额外将关系目标逐一对照磁盘与基线。发现版本注释引用的测试已由 [card-shell.test.ts](../../tests/card-shell.test.ts#L29) 承担，设计稿两个输入属于检出外路径。通过 MCP 定向修订两条语义，正式批次写入 2/2，未改源码。复核 254 个不同关系目标，缺失 0。纠错后的组合身份为 `34ce5de7e5965622a7e29bac00e387544c3e88684ed6eb16c4102290b1c8a98a`。前述交付收据只证明修订前快照。
4. 初次及纠错后 `verify --json`、`check --json`、`index agent guide --agent codex --json` 均退出 0。Guide 为 aligned / complete / none，结构与治理通过，重要度对应的规模检查 582 项、错配 0。缺失、陈旧、孤儿、无基线、仅换行、观察项新增或变删、关系问题列表均为空。无未决事务、恢复或第三方冲突。唯一检查提示是下述 oversize。尝试的 `status --deep` 在本版 Volumes v1 返回配置错误 3，不用于验收，以 `scope status --json` 和 verify 中的治理事实为准。

## 超限对象及后续维护

[渠道包](../../vendor/channel-pack/pack.js) 大小 3,040,643 字节。AOCI 记录 `code_skipped / oversize`，基线保留 `role=index`，文件 SHA256 与基线均为 `58e3b31f628efd110ca3fe733d77ecadb12b0c949fd32afa33b2b8077dbe7382`。未将该文件移出范围，未伪造条目。

- [宿主装配](../../src/index.ts#L2868) 经 [channels.ts](../../src/channels.ts#L266) 挂载，须连同相邻 WASM 和宿主 peer 验证。缺包、挂载失败、已有另一份服务接管分别检查。
- 包内第 29894 行的模型选择辅助函数向十处适配器提供禁用集合。旧选择补丁与后续极性修正有先后关系，更新包时应按[回归测试](../../tests/pack-lane-allowed-polarity.test.ts)和实际目录行为共同核验。
- [渠道包声明](../../vendor/channel-pack/NOTICE.md) 所列源码、构建脚本和 `npm run channel-pack` 在当前检出缺失。仅核实装配、若干行为与指纹，完整重建和真实平台运行未核实。后续变更先比对来源、声明、配套文件及补丁，再用新基线复验。

新工作副本按[工具说明](../../tools/aoci/README.md)绑定本机路径。后续受管文档稳定后统一增量维护，以新的终态证明和 CLI 复核为准。不要把历史交付摘要作为新工作副本的认知收据。
