# vendor/channel-pack 来源清单（R6d）

本清单只记录“当前仓库里的渠道包是什么、从哪来、被改过什么”，**不替换现有渠道包，也不执行任何历史补丁**。再构建的前提（上游源码树与补丁顺序）在当前检出中不可得，见文末“不能照此重建”。

## 上游与版本

| 项 | 值 |
| --- | --- |
| 上游仓库 | `https://gitee.com/iJetLi/deepseek-harness-codearts` |
| 吸收的提交 | `345f0a07b22713c0ae189ca7d8b97ec4f64626c6`（2026-10-06，见 `NOTICE.md`） |
| 许可证 | MIT（`LICENSE`） |

## 当前文件与摘要（SHA-256）

| 文件 | 字节数 | SHA-256 |
| --- | ---: | --- |
| `pack.js` | 3156546 | `fd543b2ae7838e639b1bfd94cbaea0de718a82abc0592ba3c1bc59c8f490e892` |
| `qoder-auth-wasm.wasm` | 298606 | `6419471effa631519def7797d76d7ede38b9fcfa9a83c2148c8ef5d43355b43d` |
| `NOTICE.md` | 4385 | `a3cfd53dde32eb54bd4063e2e4889da5c14ab37fb81536c3e8f50a1464ab5141` |
| `LICENSE` | 1081 | `a8f900ad112a64743a0fbf8a567c34d1d421270e75380383891dba97298f2050` |

`tests/channel-pack-provenance.test.ts` 核对以上摘要；渠道包任何变动都必须同时更新本表并经人工验收，不能只改测试。

## 本地补丁

`pack.js` 中带 `[xdpool-local]` 标记的位置共 108 处（当前文件实测）= 既有 72 处 + 2026-12 那一轮 **五个**脚本写入的 14 处（`patch-pack-store-selection.mjs` 1 处、`patch-pack-buddy-refresh.mjs` 1 处、`patch-pack-trae-4011.mjs` 4 处、`patch-pack-trae-v3.mjs` 6 处、`patch-pack-buddy-refresh-token-guard.mjs` 2 处）+ 2026-12-26 `access_rejected [U002]` 由 `patch-pack-trae-v3.mjs` 追加的 5 处（准入常量、端点级拒绝分类、stream 分支、403 刷新守卫、排查开关）+ Qoder 专项（3.5.9 隔离分支）`patch-pack-qoder-transport-errors.mjs` 写入的 8 处 + 2026-12-26 代码审查返工由 `patch-pack-trae-v3.mjs` 追加的 2 处（`Task` 参数 fail-closed、凭据脱敏 scrubber）+ 2026-12-27 `access_rejected` 换号重试由 `patch-pack-trae-v3.mjs` 追加的 2 处（换号开关、403 分支重试块）+ 2026-12-28 图片能力纠偏由 `patch-pack-trae-v3.mjs` 追加的 4 处（纯文本覆盖表、`inputModalitiesFor` 覆盖分支、历史图占位、最后一条 user 消息定位）。历史标记由 `tools/patch-pack-*.mjs` 写入与直接修改两部分组成（PR #296、PR #317、PR #318 等，见下）。`collectOrphanAccounts` 僵尸会话去重（#308）同为原地补丁，未使用 `[xdpool-local]` 标记，不计入上述总数。TRAE 专项与 Qoder 专项改的是互不重叠的区域，两支合流后按各自脚本重跑都不会互相覆盖（各自仍有唯一锚点断言）。按用途分组：

> 2026-12-26 补充：`tools/patch-pack-*.mjs` 曾被 `730095d`（清理临时与历史过程文件）一并删除，而 `tests/patch-pack-scripts.test.ts`、`tests/trae-agent-v3.test.ts`、`tests/pack-refresh-token-guard-359.test.ts` 仍直接复跑它们 —— 那一版有 9 条用例因此失败。本次按测试引用的清单从 `730095d^` 原样恢复这 4 个脚本（`trae-v3` / `buddy-refresh` / `store-selection` / `buddy-refresh-token-guard`），未改动其既有逻辑，只在 `trae-v3` 末尾追加本轮补丁。其余被删的 `patch-pack-*` 仍按「不可重建」处理，见文末。

**应用顺序**：TRAE 三脚本有依赖，必须按 `patch-pack-trae-device.mjs` → `patch-pack-trae-4011.mjs` → `patch-pack-trae-v3.mjs` 执行 —— 后者依赖前者提供的 `randomBytesTrae` / `randomIntTrae` 别名、15/64 设备形状与共用的 `isTrae4011`；顺序颠倒会因锚点缺失直接报错。其余脚本彼此独立，历史执行顺序**不可恢复**。

除上述三条已记录的依赖外，本清单**不是**完整的可重建清单：各补丁的先后关系与全文上下文无法从当前检出还原，条目只描述「改了什么」，不描述「按什么顺序重放」。升级渠道包时仍须逐个核对锚点，不能据此批量重跑。

| 用途 | 脚本 |
| --- | --- |
| 把池卡片的模型选择接入渠道包，并修正“允许集合/禁用集合”极性 | `patch-pack-lane-selection.mjs`、`patch-pack-lane-polarity.mjs`、`patch-pack-lane-name.mjs` |
| CodeArts 请求约定与错误分类（403、过期状态、续期复用、轮换、客户端标识） | `patch-pack-codearts-403.mjs`、`patch-pack-codearts-detail.mjs`、`patch-pack-codearts-heal.mjs`、`patch-pack-codearts-refresh-reuse.mjs`、`patch-pack-codearts-rotate.mjs`、`patch-pack-codearts-ua.mjs` |
| 权益缺失与 Qoder 嵌套错误的分类文案 | `patch-pack-error-kinds.mjs` |
| TRAE 国内站设备字段兼容 | `patch-pack-trae-device.mjs` |
| TRAE 回退通道表与 4011 限流映射（回退单凭据前的全池限流检查、通道顺序、HTTP 穷尽分支） | `patch-pack-trae-4011.mjs` |
| TRAE CN Agent V3 回退（`create_agent_task` 封包、准入、粘性、请求级 vs 账号级拒绝分流、已输出后不换号） | `patch-pack-trae-v3.mjs` |
| TRAE 僵尸会话去重（按 uid/user_id/phone 跳过已被真号接管的旧 cred-* 凭证） | `collectOrphanAccounts` 原地补丁 |
| 系统提示文本的兼容改写 | `patch-pack-codex-banner.mjs` |
| WorkBuddy 定时 `refreshAll` 抑制（仅 WB，其它渠道与手动刷新保留） | `patch-pack-buddy-refresh.mjs` |
| Buddy 续期空值保护（`refreshToken` / 过期字段缺失或空白时保留旧值） | `patch-pack-buddy-refresh-token-guard.mjs` |
| 账号状态后端选择：单一权威后端、不迁移、不双写（#336 / #344） | `patch-pack-store-selection.mjs` |
| Qoder 传输层失败分类（429 / 5xx / 非额度 401/403 换号与冷却）、10605 排队退避、等待响应头超时、错误文案脱敏 | `patch-pack-qoder-transport-errors.mjs` |

### Qoder 传输层失败分类（3.5.9 隔离分支 `fix/qoder-agent-v359`）

由 `tools/patch-pack-qoder-transport-errors.mjs` 写入（幂等、带锚点唯一性断言、只改
`QoderAdapter` 区域；ZCode 适配器里同名方法的同形代码不受影响）：

- 新增 `classifyQoderFailure()` / `shouldRotateQoderFailure()` / `recordsQoderRateLimit()` /
  `qoderCooldownUntilMs()` / `parseQoderRetryAfterMs()` / `redactQoderSecret()`，按
  「quota / rate / auth / upstream / other」分类决定是否换号与写多长冷却（与
  `dsh-providers-hub` 的语义表逐格对齐）；
- `switchAccountOnQuota()` 增加类别与 `Retry-After` 入参：额度写「UTC+8 当日 24:00」，
  限流写 1h（`Retry-After` 可抬高，上限 6h），`auth` / `upstream` / `transport` 一律不写；
  记账失败用 `try/catch` 隔离且 `tried` 无条件记录；
- HTTP 401/403 在续期一次后仍失败时换号（此前直接抛 `AUTH`）；429 / 5xx 走分类换号
  （此前直接抛，池内第二个账号从未被尝试）；
- `QUEUE_MAX_DELAY_MS` 10s → 300s、排队总预算默认 30min → 5min（`10605` 的
  `retryAfterSeconds` 实测 30/60，10s 上限会把一次等待切成 6 轮重发）；
- `sendEncrypted()` 增加头阶段超时（复用 `DSH_QODER_SSE_FIRST_TOKEN_TIMEOUT_MS`，
  默认 120s），超时归为 `TIMEOUT` 且**不**换号；计时器在 `finally` 清除，避免掐断长回复。

回归由 `tests/qoder-359-transport-errors.test.ts` 执行 bundle 内的真实
`QoderAdapter`（假 fetch + 假账号池）与分类函数守护。

每份脚本都是按文本锚点直接改写打包后的 `pack.js`，依赖各自当时的内容位置；上游版本变化后锚点可能不再唯一，**升级渠道包时必须逐个核对，不能盲目重跑**。

### PR #296 直接补丁（26 处 `[xdpool-local]` 标记）

以下三组修复由 PR #296 直接修改 `pack.js` 写入（未新增 `tools/patch-pack-*.mjs` 脚本）；回归由 `tests/codearts-tool-result-270.test.ts`、`tests/raccoon-headers-280.test.ts`、`tests/trae-rotation-271.test.ts`、`tests/qoder-rotation-271.test.ts` 守护：

| Issue | 改动 |
| --- | --- |
| #270 | CodeArts `serializeMessages` 删除引用未声明 `imageUrls` 与不存在的 `codeArtsContentParts` 的不可达分支；含 `tool-result` 的历史不再抛 `ReferenceError`，工具结果回退纯文本 |
| #280 | Raccoon 对话、积分、`user_info`、模型目录统一请求头构造器，补齐 `User-Agent`、`X-Client-Platform`、`X-Client-Version`；`X-Client-Device-ID` 按账号稳定字段派生 |
| #271 | TRAE 换号按 `tried` 集合自然收敛，HTTP 与 SSE 共用一套轮转；Qoder 解包保留信封 `statusCodeValue`，业务码 `110` / `112` 触发换号；两者换号全部失败时列出已试账号与各自原因 |

### PR #317（Issue #277） 直接补丁（1 处 `[xdpool-local]` 标记）

`AccountPool.getAvailableAccount` 现在真正消费宿主发布的 `DSH_XDPOOL_CHANNEL_USAGE` 与 `DSH_XDPOOL_CHANNEL_USAGE_POOL`：显式 per-channel override 优先，缺失 override 时与 UI 一样继承池默认；`priority` 保持池顺序，`round-robin` 按 provider 稳定账号顺序轮换并在成功选中后推进游标（排除/禁用候选只跳过，不因过滤后下标偏移），`balanced` 随机洗牌，`sticky` 粘住最近成功账号直到被排除/失败后切换，`expiry` 按真实账号条目的毫秒 `expiresAt` 最快到期优先（未知到期排最后）；未知/非法配置安全降级。回归由 `tests/channel-usage-consumer-277.test.ts` 与 `tests/channel-usage-r2-runtime-317.test.ts` 守护。

### PR #318（Issue #307） 直接补丁（5 处 `[xdpool-local]` 标记）

- `sanitizeAccounts` 按 `credentialRef` 去重，保留 `createdAt` 最新的一条，清除历史累积的重复 `cred-*`；
- `writeAccounts` 永不持久化未落盘的合成孤儿（只把其限流等内存更新反映回 `orphanCache`）；持久行变化后重建合成视图，真号以同 id 或同 `credentialRef` 接管后立即移除过时 synthetic；
- `addAccount` 基于持久 `cache` 并按 id / `credentialRef` 合并替换，不再追加重复行；真号复用 synthetic 的 id/ref 时提升为真实持久行并保留真号 id；
- `ensureOrphansLoaded` 让冷启动或缓存失效后的 `updateAccount` / `removeAccount` / `writeAccounts` 与 `readAccounts` 看到同一合成视图；`updateAccount` 对孤儿只更新内存；`removeAccount` 只写回持久账号并清理孤儿缓存，且共享 `credentialRef` 仍有真号时绝不 `unset` 真号凭据；`replaceAll` 同步失效合成缓存；
- R2 续修：`collectOrphanAccounts` 为每条 synthetic 记录仅驻内存的 provider / `credentialRef` / 凭据源摘要；`writeAccounts` 在持久行变更重建视图时，仅当 fresh synthetic 仍是同 id/provider/ref 且摘要一致才继承旧内存元数据，并在同一门槛内应用本次 mutation；真号接管、孤儿删除、凭据真实变更或源不可读时使用 fresh 默认值，元数据与摘要从不写入 `state.json`；
- 回归：`tests/pack-account-persistence-307.test.ts`、`tests/pack-account-cache-r2-318.test.ts`。

### Issue #281-A 既有本地补丁内修正（不新增 `[xdpool-local]` 标记）

`remoteModelsStale` 对 `DSH_XDPOOL_CATALOG_TTL_MS` 的解析现在把未设置、空串或纯空白视为未配置，使用默认 `600000ms`；显式 `0`（含前后空白）保持立即过期。仅修正该 TTL 解析，不改变缓存失效后的刷新、回退或其他语义。回归由 `tests/pack-catalog-ttl.test.ts` 直接执行 `pack.js` 中的真实 `remoteModelsStale` 守护。

### Issue #339 TRAE 三处修复（4 处新增 `[xdpool-local]` 标记）

由 `tools/patch-pack-trae-4011.mjs` 写入，脚本幂等且带锚点唯一性断言：

- `registerTraeLlm` 的 `resolveCredential` 在回退读取 `TRAE.defaultCredentialRef`（`TRAE_ACCESS_TOKEN`）之前调用 `throwIfAllAccountsRateLimited(TRAE, modelId)`；池内 TRAE 账号全限流时直接报限流，不再误报「未配置凭据 / 登录失效」。池为空、只用单凭据时不拦截。
- `resolveChannelList()` 的 fallback 表剔除 `solo_agent` 与 `builder_v3`，按 `solo_work_remote`、`solo_work_lite`、`solo_agent_remote`、`chat_v3`、`solo_coder`、`solo_agent_lite`、`solo_design_lite`、`solo_design_remote`、`git_ai`、`code_reviewer`、`code_review_summary`、`multimodal`、`system_diagnosis` 排序；`DSH_TRAE_CHANNELS` 覆盖逻辑不变。
- 新增共用 `isTrae4011(raw)`：正文是合法 JSON 时只认顶层业务码字段（`code === 4011` 或 `"4011"`，JSON 解析成功但业务码不符时绝不回退正则）；只有非 JSON 正文才用排除连字符的词边界正则兜底（`req-4011-x`、`40110`、`14011` 不算）。`classifyTraeError()` 与 `TraeAdapter.stream()` 的 HTTP 穷尽分支都用它替换宽松的 `.includes("4011")` / 正则；穷尽命中时统一映射为 `QUOTA_EXCEEDED`，并注明「上游 4011 限流/风控，非登录态失效」，不再按 HTTP 状态码把 401 报成 `AUTH`。

回归由 `tests/trae-4011-339.test.ts` 执行 bundle 中的真实 `resolveChannelList`、`allAccountsRateLimitedForModel`、`isTrae4011`、`classifyTraeError` 与穷尽分支守护。

### TRAE CN Agent V3 回退（`create_agent_task`）

由 `tools/patch-pack-trae-v3.mjs` 写入（排在 `patch-pack-trae-device.mjs` 与 `patch-pack-trae-4011.mjs` 之后执行），移植 `@magpie-community/opencode-trae-auth@0.2.85` 的 `agentv3.mjs`：

- 准入只对 `agentHost === TRAE_AGENT_HOST` 的 CN 站点；凭据明确带企业 `console.enterprise.trae.cn` host 时跳过。**不因 `enterprise_id` 跳过**：实测带 `enterprise_id`、无企业 host 的 CN 账号与其它账号一样 `llm_utils_chat=4011` / `create_agent_task=200`（A/B 已核）。最后一轮用户消息带图片时不走 V3，早前轮次图片替换为占位符。
- AES-256-GCM 封包（客户端 key 前 8 字节与随机 salt 异或、`X-Request-Pin` / `X-Requested-At` 作 AAD 与时间戳），15 位 `device_id` / 64 hex `machine_id` 原样使用，旧 16/32 只在请求时派生（不回写磁盘）。
- 模型名只在不是目录条目时剥离 `-max`；`mcp_tool_list` 单 `client` server、`mcp_tool_name` 是 map，`run_mcp` 拆包剥离 `client_`。
- `llm_utils_chat` 以业务码 4011 拒绝该账号时（HTTP 或 SSE 层），先问一次 task 再判定冷却 / 换号；SSE 层的判定按 `String(error.upstreamCode) === "4011"` 比较，数字 `4011` 与字符串 `"4011"` 两种 JSON 形态都触发 V3（旧实现只认数字，字符串形态会静默跳过回退）。task 成功后该账号进入 1 小时有界内存粘性（键为账号 id 或 token 的 SHA-256，不写 `state.json`）。
- task 的拒绝按 0.2.85 `taskRefusedRequest` 分流：请求级拒绝写/保留粘性并原样返回 task 错误，不冷却账号；4011 / 鉴权类则清粘性并回到既有轮换 / 冷却 / `QUOTA_EXCEEDED`。错误与日志只带业务码与 Trae 的 message，不含 token、封包体、pin、uid、设备号。
- 只要 task 已经向调用方交出块（正文 / 思考 / 工具调用），之后任何错误都原样抛出（错误上带 `agentV3Emitted`），三处回退点据此停止换号与回退 chat —— 与 chat SSE 的 `emittedAnyOutput` 保护等价，避免已输出的半截内容与新账号的输出以同一块索引拼在一起。未输出任何内容时仍按账号级分类轮换。

回归由 `tests/trae-agent-v3.test.ts` 执行 bundle 中的真实封包、准入、工具拆包、SSE 解析与 `TraeAdapter.stream()` 状态机（`fetch` 与 chat `send` 为 mock）守护；另有脚本幂等性用例直接复跑两次并校验 `pack.js` 字节不变。

### TRAE Agent V3 2026-12-26 准入加严（`access_rejected [U002]`）

同一轮由 `tools/patch-pack-trae-v3.mjs` 追加（脚本仍是幂等 + 锚点唯一），对应上游三个变化：

- **准入头**：`create_agent_task` 的请求头必须**同时**带非空的 `X-Helios` 与 `X-Medusa`，缺一个或空串都是 `HTTP 403 {"code":4011,"message":"access_rejected [U002]"}`。取值形状 `1:<trace>:<span>` / `m<trace 前缀>` 来自 `magpie-community/plugins#2998`，与 `X-Custom-Trace-Id` **同源**生成（参考 `dsh-providers-hub` 的 `buildAgentTaskHeaders`）。`App-Version` / `X-Ide-Version` 仍为 `3.4.38`，`DSH_TRAE_ROTATE_MACHINE_ID` 默认关闭这两条都未改动。
- **`available_tool_list`**：少于 16 项会被上游拒绝。真实宿主工具以 `client_<name>`（与 `mcp_tool_list` 的 `full_label` 一致）原样保留，不足的槽位用唯一占位名 `__trae_client_tool_slot_<i>` 补满（做法参考 `dsh-connect-trae@4.20.2` 的 `availableToolListForUpstream`）。占位名**不**进入 `mcp_tool_list` / `mcp_tool_name`，响应侧也一律拦截。
- **回包工具白名单**：`agentV3Events` 维护 `declared_host_tools`（来自 `options.tools`），只转发真实声明过的工具名 —— `run_mcp` 仅允许 `server_name === "client"` 且还原后的工具名在名单内；裸工具名同样必须在名单内。`ToolSearch` / `DeferExecuteTool` / `Agent` / `SendMessage` / `new_context`、带 `parent_agent_run_id` 的子代理事件与 `require_local_execution: false` 的远端执行调用全部过滤。`Task` / `task` 只在白名单里**恰好**有一个 `subagent`、且参数与它的 schema 兼容（`required` 齐备、无未知字段）时映射为 `subagent`，否则直接拦截。工具调用在还原出真实宿主工具名之前不向宿主 emit（`block-start` / `tool-call-delta` / `block-end` 一起在收尾时发），因此宿主永远不会看到 `run_mcp` / `Task` / 占位名，也不会留下没有 `block-end` 的悬挂块；纯工具分片后出错时宿主尚未收到任何块，仍可安全换号。
- **端点级拒绝分类**：`classifyTraeError` 新增 `access-rejected`（判据同时要求 `403` + JSON 正文 + `access_rejected`，裸 `4011` 子串不算），`shouldRotateTraeAccount` / `recordsTraeRateLimit` 都排除它 —— 不换号、不写冷却、不刷新 token（`stream()` 的 403 刷新分支只看正文决定**跳过**刷新，不再就地抛错），错误映射为 `INVALID_REQUEST` + `status 422`（参考 `dsh-providers-hub` PR #293）。上游**真的**给了 `Retry-After` 才解析并写进错误（`error.retryAfterMs`），没有就留空，不拿本地 1 小时兜底冷却冒充上游解禁时间。agent task 端点的 403 同样按请求级拒绝处理（保留粘性、不冷却）。
- **回退顺序（补丁执行顺序 bug）**：`llm_utils_chat` 返回 `403 / 4011 / access_rejected [U002]` 时**不**再当场判终态 —— chat 与 task 是两条各自校验请求头与 `available_tool_list` 的路径，前者被拒不代表后者也被拒。现在的顺序是：先发一次 `create_agent_task`（准入头与 16 槽已补齐）；task 200 即整体成功；task 也拒绝（`agentV3RequestRefused`）时保留粘性并抛出该拒绝；准入不满足（非 CN / 企业 console host / 带图 / `DSH_TRAE_AGENT_V3=0`）或回退本身失败，才收口为 `access-rejected`。两条路径都不刷新 token、不换号、不写冷却。
- **脱敏诊断**：`traeAgentV3LastFailure` 只在内存留最近一条失败摘要 —— endpoint、HTTP 状态、正文摘要、`available_tool_list.length`、`X-Helios` / `X-Medusa` 是否存在；token / cookie / Authorization / pin / 封包体一律不入内，不落盘。

- **排查开关**：`DSH_TRAE_AGENT_V3=0` 只跳过 Agent V3 回退（默认开启 —— `llm_utils_chat` 现在存在端点级拒绝，默认关掉会让这些账号彻底不可用）。

回归新增于 `tests/trae-agent-v3.test.ts`：准入头、16 槽补位（0 / 3 / 20 个工具）、占位名与内部工具过滤、`run_mcp` 白名单、`Task → subagent` 映射与拦截、403 `access_rejected` 分类与「不刷新、不冷却」（换号语义见下节「2026-12-27 `access_rejected` 换号重试」），以及回退顺序（chat 403 U002 必先发一次 task；task 200 → 成功；task 也 403 → 才收口；回退关闭 → 直接收口并遵守 `Retry-After`）。

### TRAE Agent V3 代码审查返工（2 处新增 `[xdpool-local]` 标记）

同一轮由 `tools/patch-pack-trae-v3.mjs` 第 18 / 19 / 20 / 21 / 22 / 23 步追加（仍是幂等 + 锚点唯一，
回跑输出 `already applied`；`pack.js` 字节与摘要随该轮重算）：

- **`Task` 参数校验改为严格 fail-closed**：`traeAgentV3ArgsFit` 原先在「宿主没给
  schema」时直接 `return true`（放行），等于把没校验过的上游参数塞给宿主的
  `subagent`。第 18 步先补上「缺 schema / 未知字段 / 缺 `required` / 类型不符」，
  第 20 步（第二轮审查）把剩下的默认放行也去掉：`required` 缺失**或形状不对**（不是
  字符串数组）、`type` 名未识别（含 `type` 不是字符串）、出现**未实现的约束关键字**
  （`pattern` / `format` / `$ref` / `minimum` …）、`enum` 不是非空数组、
  `properties` 不是对象、`additionalProperties` 取值非法、`items` 与 `type` 冲突，
  以及「既无 `type` 也无 `enum`/`const`/`anyOf`/`allOf`」的空 schema，**全部判为不
  兼容**。对象按 `properties` / `required` / `additionalProperties`、数组按 `items`
  递归校验；`{type:"object"}` 这类没声明 `properties` 的 schema 带任何字段都拒绝。
  该调用在 emit 阶段被丢弃（`name` 为空），宿主收不到未校验的 tool-call，也不会留下
  悬挂块。上一节「参数与 schema 兼容」的判据按此节为准。
- **第 21 步（第三轮审查）的三处语义修正**：
  - `required` 由独立 `traeAgentV3RequiredFits` 在类型分支**之前**判定，不再依赖
    「值恰好被判成 object」；顶层与嵌套对象的必填缺失都会在这里拦下；
  - `oneOf` 改成**恰好一个**分支通过（原先用 `some()`，两个分支都命中的情况会被放过），
    `allOf` 仍要求全部分支通过、`anyOf` 仍要求至少一个；
  - `nullable` 挪到「`type` 名白名单 + 约束 / 类型一致性」之后才放宽 `null` —— 未识别的
    `type` 名、`properties` 与 `type` 冲突这类声明错误，不会再因为带 `nullable` 而被
    放行；`enum` / `const` 对 `null` 仍然生效。
- **第 22 步（第四轮审查）**：对象类 schema **必须显式声明 `required`**。缺这个键时
  无从判断哪些字段必填，按 fail-closed 直接拒绝，而不是当成「全都可选」放行；
  `required: []` 表示「确实没有必填字段」，属于已声明，照常放行。顶层与嵌套对象共用
  `traeAgentV3ObjectFits`，因此两层都要求显式声明。
- **第 23 步（第五轮审查）**：`traeAgentV3ValueFits` 里 `nullable` 的 `null` 快速返回
  原先排在「对象类 schema 必须显式声明合法 `required`」之前，导致
  `{type:["object","null"], nullable:true, properties:{…}}` 缺 `required` 时传 `null`
  会直接放行。现在这道**只看 schema 本身**的检查（`traeAgentV3IsObjectSchema` +
  `traeAgentV3RequiredDeclared`）提前到 `nullable` 之前：口径与 `traeAgentV3ObjectFits`
  一致（`type` 含 `object`，或带 `properties` / `additionalProperties`），不因
  `value === null` 而跳过；`required: []` 仍视为已声明放行。
- **凭据脱敏统一到 `traeAgentV3Scrub`**：字段名大小写不敏感，`camelCase` /
  `snake_case` / `kebab-case` 都算（`accessToken` / `refreshToken` / `idToken` /
  `sessionToken` / `apiKey` / `clientSecret` / `password` / `cookie` /
  `authorization` / `x-request-pin` / `pin` / `token` / `signature` / `credential` …），
  值一律 `<redacted>`；上游正文里回显的 `Authorization: Bearer <value>` 与裸 JWT 同样
  抹掉。失败摘要、`traeAgentV3WhyOf`、`traeAgentV3Error` 三条出口共用同一个 scrubber
  （`whyOf` 与错误消息仍保留业务码与 300 字上限）。键本身直接写进正则，而不是「先抓
  任意键再判断」—— 否则外层 `message` 字段会把整段引号值吞掉，嵌在正文里的
  `accessToken=...` 就再也扫不到。

回归新增于 `tests/trae-agent-v3.test.ts`：目标工具缺 schema 拦截、参数类型 / 未知字段 /
缺 `required` / `required` 形状不对 / 无 `properties` 拦截、未识别的 `type` 名与未实现
的约束关键字拦截、递归结构（`items` / 嵌套对象 / `additionalProperties`）按声明校验、
`required` 缺失的独立用例（顶层 / 嵌套 / 只给可选字段）、`oneOf` 恰好一个分支、
`schema` 本身缺 `required`（顶层与嵌套，参数齐备也拒绝；`required: []` 放行）、
`nullable` + `type:["object","null"]` 缺 `required` 时传 `null` 也不得放行（顶层与嵌套 +
事件级）、
`nullable` 不绕过类型与结构检查（含 `enum`），以及合法参数（含 `enum` 与可选字段省略）放行、
camelCase / snake_case 凭据、`Authorization` 值、裸 JWT 在失败摘要与错误消息里均被抹掉、
诊断字段（endpoint / 状态 / 槽位数 / 两个准入头）不受影响。

### 2026-12-27 `access_rejected` 换号重试与档位防御（2 处新增 `[xdpool-local]` 标记）

由 `tools/patch-pack-trae-v3.mjs` 第 24 / 25 / 26 步追加（幂等 + 锚点唯一，回跑输出
`already applied`；`pack.js` 字节与摘要随该轮重算）：

- **文案不再单一归因**：`traeAccessRejectedError` 增加可选 `note` 参数，正文改为
  「可能是账号侧（该账号被上游判为 `access_rejected`）也可能是端点侧（请求形状不符）
  拒绝，两者在响应上无法区分」。错误码仍是 `INVALID_REQUEST` + `status 422`
  （不在宿主默认重试表内），`retryAfterMs` / `traeAccessRejected` 标记不变。
- **`access_rejected` 允许换号重试一次**：原实现一律按端点级拒绝收口，理由是
  「请求形状不对，换号只会把请求放大到全池」。2026-12-27 实测推翻了单因结论 ——
  同一台机器、同一模型（`deepseek-v4.1-flash-1214`）、声明过的档位连打 20 余次全部
  200，而报障账号在桌面端稳定 403，故同一报文也可能来自账号侧。现在的顺序是：
  chat 403 U002 → 先试一次 agent task（既有逻辑）→ task 也拒绝或不可用时，
  若池里还有未试过的账号且未达 `DSH_TRAE_MAX_ROTATE`，换一个号重发**一次**；
  备号也拒（或无备号）才按端点拒绝抛出，并把「已换号重试一次」与各账号失败原因写进
  消息。**只换一次**、`recordsTraeRateLimit` 对 `access-rejected` 仍为 false（不写
  冷却、不刷新 token），`shouldRotateTraeAccount` 的既有判定不变 —— 重试由分支自己
  用 `accessRejectedRotated` 控制，不会演变成全池轮转。
- **档位防御性校验**：`options.reasoningEffort` 只在该模型 `reasoningFor(model).efforts`
  声明过的集合内才写进 `openaiBody`（实测该模型声明的是 `light / high / extra_high`，
  **没有** `low`；与 `pack.js` 里另一家适配器 `efforts.includes(...)` 的写法对齐）。
  声明未知（远端元数据未加载）时保持原行为，不擅自省略用户选的档位。`max_mode` 与
  `function` 字段不动。

回归在 `tests/trae-agent-v3.test.ts`：`access_rejected` 换号一次（备号 200 → 成功、
全拒 → 抛原错误并带上各账号原因、不写冷却、不刷新 token）、`Retry-After` 仍被遵守、
非法档位被省略而声明档位原样发出、声明未知时不省略。

### 2026-12-28 图片能力纠偏（4 处新增 `[xdpool-local]` 标记）

由 `tools/patch-pack-trae-v3.mjs` 第 28 / 29 步追加（幂等 + 锚点唯一；`pack.js` 字节与
摘要随该轮重算）。

**触发事实**（本机回环网关实测，`trae/deepseek-v4.1-flash-1214`）：

- 单轮纯文字 200；**当前轮带任意 PNG（1×1 与 64×64 一致）必 422**，内层是上游
  `HTTP 403 code=4011 access_rejected [U002]`；
- 同一张图放在**更早轮次**（后面隔着一条 assistant 再问纯文字）→ 200；把 assistant
  去掉、图片仍属于「当前轮」→ 403；
- 对照组 `glm-5.2` / `DeepSeek-V4-Pro` / `qwen-3.7-plus` 带图 200，但那几个模型在
  目录里没有多模态声明，DSH 在附件准入阶段就把图换成占位文本 —— 即**只有 1214 拿到
  了真图，也只有 1214 被上游拒**。结论：`display_config.multimodal` 对 1214 说了谎，
  不是 `pack.js` 拼装 `image_url` 的形状问题（同一段装配代码在其它模型上不报错）。

- **纯文本覆盖表**：`TRAE_TEXT_ONLY_MODELS` 默认含 `deepseek-v4.1-flash` 与
  `deepseek-v4.1-flash-1214`（真实报障用的是不带后缀的那个 id，只钉一个等于没钉）。
  `traeBareModelId()` 大小写不敏感、取 id 最后一段比较，`DSH_TRAE_TEXT_ONLY=a,b` 可追加。
  **优先级三档**（第 30 步补刀）：`DSH_TRAE_VISION_MODELS=a,b`（显式开）>
  `DSH_TRAE_TEXT_ONLY` + 默认表（显式/默认关）> 远端 `multimodal`。`inputModalitiesFor()`
  先查 `traeModalityOverride()`；`off` 时 DSH 在附件准入阶段把图换成占位文本，用户看到
  「当前模型不支持图片」，而不是整轮 403；`on` 时即使命中了默认表也照样发图 ——
  上游恢复视觉后必须有办法开回来。
- **历史图剥离**：`userContentParts4` 增加 `keepImages`，`serializeTraeMessages` 只对
  **最后一条人类 user 消息**（tool 结果转换出来的 user 不算）保留图片块，更早轮次的图
  替换为 `TRAE_AGENT_V3_OLD_IMAGE` 占位文本。这治的是「会话中毒」：失败的一轮没有
  assistant 收尾，用户接着打的字仍属于同一轮，那张老图就一直是「当前轮」的图，于是
  每条纯文字都继续 403。

回归在 `tests/trae-agent-v3.test.ts`：覆盖表命中（远端 `multimodal: true` 也返回
`['text']`）、`DSH_TRAE_TEXT_ONLY` 追加与大小写/前缀容错、多轮含图时仅最后一条 user
消息保留 `image_url`、更早轮次变成占位文本。

### 2026-12-29 卡片逐模型视觉开关透传（1 处新增 `[xdpool-local]` 标记）

由 `tools/patch-pack-trae-v3.mjs` 第 31 步追加（幂等 + 锚点唯一，回跑输出
`already applied` / `nothing to do`）。

`inputModalitiesFor()` 是**宿主的附件准入闸门**：不声明 `image` 时图片在入库阶段就
被拒，请求根本到不了上游。这个判定住在 channel-pack 的 bundle 里，插件设置传不进来，
唯一的同进程通道是 `process.env`。因此新增两个只由插件写入的变量：

- `DSH_XDPOOL_TRAE_VISION_ON` —— 卡片上「手动开启」的模型；
- `DSH_XDPOOL_TRAE_VISION_OFF` —— 卡片上「手动关闭」的模型。

`traeModalityOverride()` 改为五档优先级，与 `src/model-visibility.ts` 完全一致：
运维环境变量（`DSH_TRAE_VISION_MODELS` > `DSH_TRAE_TEXT_ONLY`）> 卡片手动开启 >
卡片手动关闭 > 默认覆盖表 `TRAE_TEXT_ONLY_MODELS` > 远端 `multimodal`。刻意不复用
运维那两个变量：它们的优先级必须高于卡片，把 UI 的值写进去等于悄悄覆盖用户的设置。

### Issue #336 / #344 账号状态后端选择（1 处新增 `[xdpool-local]` 标记）

由 `tools/patch-pack-store-selection.mjs` 重写 `createChannelPackStore`，脚本幂等、带锚点唯一性断言并支持 `--check`：

- 不再以 `typeof settings.register` 推断宿主代际。DSH 0.3 原生与 gen-n 兼容层都暴露 `register`，但内嵌挂载的 `channel-pack` 没有 profile 条目，命名空间恒为空、真正的索引在 `state.json` 里 —— 池子因此恒空。
- 新增 `probeChannelPackStateFile` 与纯决策函数 `decideChannelPackBackend`，按可观测事实选**一个**权威后端：① 显式 `DSH_CHANNEL_PACK_STATE_DIR` 优先 `FileStore`，完全不触碰 settings 命名空间；② `SettingsStore` 读到账号则保留（`state.json` 也非空时只告警双份，不合并）；③ `register` 命中但 `SettingsStore` 为空、`state.json` 非空 → 回退锁定 `FileStore` 并告警；④ `state.json` 损坏或不可读 → 告警并改用内存后端，原文件保留不覆盖；⑤ 两者都空 → `SettingsStore`（真旧版宿主）；⑥ 无 `register` → `FileStore` / `MemoryStore`（原生新版，行为与升级前一致）。
- 不做自动迁移、不写 `settings-legacy.yaml`、不双写；诊断只输出后端类型、路径与账号数，不含 token、账号 ID、昵称或邮箱。
- 回归由 `tests/pack-store-selection-336.test.ts`（从 bundle 抽取真实代码执行，覆盖上述矩阵与「只构造返回的那一个后端」）与 `tests/patch-pack-scripts.test.ts`（幂等、`--check`、锚点缺失即拒绝）守护。

### WorkBuddy 定时 `refreshAll` 抑制（1 处新增 `[xdpool-local]` 标记）

由 `tools/patch-pack-buddy-refresh.mjs` 从 `refreshTargets` 注释掉 `["workbuddy", (p) => workbuddy.refreshAll(p)]`。只停 WB 的 30 分钟批量续期；`codearts` / `buddy` / `lobsterai` / `qoder` / `qodercn` / `trae` / `cline` / `loomy` / `raccoon` / `minimax` / `zcode` / `gemini` 的定时器与登录、手动 `refresh` / `refreshCredential` 路径不变。脚本幂等、`--check` 只读，回归同上。

### Buddy 续期空值保护（2 处新增 `[xdpool-local]` 标记）

由 `tools/patch-pack-buddy-refresh-token-guard.mjs` 改写 `BuddyAuth.refreshCredential()`：

- `refreshToken` 缺失、空串或纯空白时**保留旧值**。`parseTokenData()` 对响应里没有的字段返回 `""`，原实现直接写回，等于把可用凭据换成一把单向门（旧 token 已花、新的不能续，只能重新登录）。
- `expires_at` / `refresh_expires_at` 为空或不可解析时保留旧值：`""` 不代表「没有有效期」，写回会让 `shouldRefreshNow()` 每轮都成立，也会让宿主把健康账号当作已过期。
- `access_token` 为空则直接抛错，不写回半条凭据。
- 脚本幂等、带锚点唯一性与相邻性断言、支持 `--check`，回归由 `tests/patch-pack-scripts.test.ts` 与 `tests/pack-refresh-token-guard-359.test.ts` 守护。

## 宿主依赖

`pack.js` 运行时由宿主提供 `@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-credentials`、`@deepseek-ai/cordis`、`@deepseek-ai/schemastery`，不在此目录内。

## 不能照此重建

`NOTICE.md` 描述的 `src/`、`scripts/`、`locale/`、`tsconfig.json`、`package.json` 在当前检出中都不存在，只有 `pack.js`、`qoder-auth-wasm.wasm`、`NOTICE.md` 与 `LICENSE`。因此：

- 无法从本目录重新生成 `pack.js`；
- 替换渠道包必须另获批准，并以匹配的上游源码、同版 WASM 与完整补丁顺序记录为前提；
- 在此之前，本清单加摘要就是渠道包的全部可核实来源。
