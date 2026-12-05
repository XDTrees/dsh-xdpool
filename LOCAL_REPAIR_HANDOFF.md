# dsh-xdpool 本地修复工程交接书（LOCAL_REPAIR_HANDOFF）

生成时间：2026-12-05（Asia/Shanghai）。
读者：接手的 Agent / 维护者。**本文件自成一体；不需要重新调查项目即可发布或继续。**
边界（仍然有效）：本轮没有 `git push`、没有创建/评论/合并任何远端 PR、没有访问 GitHub、没有使用真实账号。

## 0. 一句话状态

从 `81cb4e0`（3.0.7）起，本地 `integration` 分支已整合 26 个提交（相对基线的全链，含文档与集成修复）；全量验收 **172 文件 / 1822 项测试通过，主/客户端 tsc 与 tsdown 均退出 0**。仍有 8 项因缺端点、缺设计源或缺真实环境而**未实现**，逐项列在 §11，不得当作已修复。

## 1. 原始基线

| 项目 | 值 |
|---|---|
| 基线提交 | `81cb4e0fa08d4ee46eac9d9308c09a13844cf7ae` |
| 基线版本 | `dsh-xdpool@3.0.7`，`release: 3.0.7 — UI 错位、一键更新、代际守卫` |
| 基线测试 | 161 文件 / 1753 项通过（`baseline-artifacts/vitest.log`） |
| 远端 | `origin/main` 仍指向 `81cb4e0`；未 fetch |

## 2. 最终 integration

| 项目 | 值 |
|---|---|
| 分支 | `integration` |
| 验收提交 | `24ad6d2ae77769308ac7ff3a9292c5610a9c5823`（全量四步验收就是在这个提交上跑的） |
| 其后提交 | 只改 Markdown（本交接书、`WORKLOG.md` 阶段 8/9、证据分支说明），不触碰源码/测试/产物，因此不重跑构建与测试。取最新 SHA 用 `git log -1 --format=%H integration` |
| 工作区 | 仅 `baseline-artifacts/` 未跟踪；无暂存、无未提交源码修改 |
| 分支性质 | 线性堆叠，无 merge、无 rebase、无 squash |

## 3–5. 分支、提交与依赖关系

所有分支从 `main` 起**线性堆叠**，后一个提交以前一个为父。**不要 rebase、不要 squash、不要重排**：每个 `fix/*` 分支的提交都依赖它下面的全部提交。

```
main 81cb4e0
└─ repair/records                      31cbbed  docs: preserve local review, baseline and repair plan
   └─ fix/account-store-safety         ac32c08  fix(accounts): preserve damaged ledgers… (#183 #200 #206)
      └─ fix/credential-priority      60a34c5  fix(accounts): rank only credentials… (#240)
         └─ fix/account-availability  a8202ea  fix(accounts): report healthy capacity… (#240)
            └─ (same branch, 2nd)     af87dbf  fix(accounts): reconcile concurrent… (no ref)
               └─ fix/account-store-reconcile  b5a1775  docs: record continuous authorization…
                  └─ fix/image-selection-semantics  e79dd94  fix(models): legacy image defaults… (#212 #235)
                     └─ (same branch, 1st)  1206309  fix(codearts): preserve published IDs… (#237)
                        └─ fix/codearts-model-catalog  0c54e67  fix(codearts): keep catalog metadata…
                           └─ (same branch, 1st)  0bd7910  fix(codearts): serialize durable user image… (#215)
                              └─ fix/codearts-image-transport  e2ff701  docs: record multimodal repairs…
                                 └─ (same branch, 1st)  15cc0a0  fix(routing): wire host chain rows… (#177 #191 #219)
                                    └─ fix/chain-channel-members  ee0f6db  fix(routing): retain channel identity…
                                       └─ fix/openai-channel-tools  ffc7b99  fix(protocol): translate function tools… (#234)
                                          └─ docs/recovery-phase5  cb4d0aa  docs: recover asset state…
                                             └─ fix/browser-discovery  c61eba6  fix(browser): macOS/Linux discovery (#242)
                                                └─ fix/magicrew-org-code  c117eea  fix(magicrew): organization-code header (#230)
                                                   └─ fix/autoclaw-accounts  6929b6d  fix(autoclaw): several accounts per site (#223)
                                                      └─ docs/phase6  5f0db74  docs: record phase 6…
                                                         └─ fix/automation-job-dispatch  8f2a04e  fix(automation): named job + force (#222)
                                                            └─ fix/status-probe-concurrency  07e90e9  perf(status): bounded concurrency (#220)
                                                               └─ docs/phase7  83aa439  docs: record phase 7…
                                                                  └─ integration  3b9aab5  fix(autoclaw): nickname contract (integration-only)
                                                                     └─ integration  24ad6d2  docs: integration acceptance report
                                                                        └─ evidence  de15ce6  chore(evidence): 日志强制入库（不参与发布）
```

`evidence` 不是发布链的一部分：它等于 `integration` 的 `039eac2` 加一个日志提交，只用于仓库级证据备份。

依赖关系（发布时必须遵守）：每个分支必须连它下面的所有提交一起发布，或先发布下层。`integration` 只比 `docs/phase7` 多两个提交：`3b9aab5` 是**只在 integration 上**的回归修复（见 §9），单独发布 `fix/autoclaw-accounts` 时必须一并带上。

## 6. 已吸收的社区 PR

| PR | 来源 SHA | 吸收方式 | 归属 |
|---|---|---|---|
| #237 CodeArts 模型目录 | `e413bc7e4fe4eea037fb5df485493d159d2acad3` | vendor bundle 补丁按原提交移植，再由 `0c54e67` 补 metadata/上限一致性 | 提交正文含 `Source-PR`、`Source-Commit`、`Co-authored-by: Icdi-YHY`；**作者记录是本地贡献者，原作者以 Co-authored-by 保留** |
| #235 图片空数组 | 实质提交 `d3b764815f5ea80480c3413a887d78135c6de9ee`（head `2dc5854` 是空 CI 提交） | 只继承“空默认值清理 + catalog 行为测试”的思路，语义独立实现（未配置 vs 显式全关） | WORKLOG 记录“继承并标明来源”，但**提交正文没有 Source/Co-authored trailer**；发布前请复核是否有逐字代码，若有请补归属 |
| #191 链目录刷新 | 核心 `0d0f63c203e9cbe117ebf7416c9f61505f604a0c`（head `1260021`） | 只取“目录内容变化才重新发布”的思想；接线与完整 ID 往返是独立实现 | 无 trailer；同上复核 |
| #215 CodeArts 图片 | 无成熟 PR（issue） | 独立实现 | — |
| #234 / #242 / #230 / #223 / #222 / #220 / #239 / #244 | 无可用 PR | 独立实现或仅登记 | — |

**未吸收**：`#238`（整包含 `Origin: null` 放行等阻断缺陷）、`#232`（slot 哈希不含实例/任务种类）、`#227`（直接手改生成 CSS）、`#224`（大功能，pin 分支绕过主池校验）。理由见 `WORKLOG.md` 阶段 7。

## 7. 独立实现的修复（一览）

| Issue | 分支 | 结论 |
|---|---|---|
| #183/#200/#206 | `fix/account-store-safety` | 已修：损坏账本保留、有效备份恢复、扫描事务与跨进程锁 |
| #240（凭据优先） | `fix/credential-priority` | 已修：只有本次读到的 live 凭据享 live 优先级 |
| #240（可用性诊断） | `fix/account-availability` | 已修：有健康账号时不误报其它账号的 session_dead/cooling/disabled |
| （并发对账） | `fix/account-store-reconcile` | 已修：内存旧 token 不再覆盖磁盘轮换 token |
| #212/#235 | `fix/image-selection-semantics` | 已修：legacy `[]` 迁移为“未配置”，区域显式 `[]` 仍全关 |
| #237 | `fix/codearts-model-catalog` | 已修：保留发布 ID、远端容量、显式模态，65536 硬上限一致 |
| #215 | `fix/codearts-image-transport` | 已修：用户图片附件序列化进请求；非法/缺桥接报错而不是静默发文本 |
| #177/#191/#219 | `fix/chain-channel-members` | 已修：`channelLaneForChains` 接线、完整 ID 往返、内容变化才重发布 |
| #234 | `fix/openai-channel-tools` | 已修：OpenAI tools/tool_calls/tool 消息双向转换，强制 tool_choice 明确报错 |
| #242 | `fix/browser-discovery` | 已修：macOS/Linux 默认浏览器与候选集（PATH、`/Applications`、`/usr/bin`、snap、`/opt`） |
| #230 | `fix/magicrew-org-code` | 已修：`organization-code` 头随每个带凭据的调用透传 |
| #223（多账号） | `fix/autoclaw-accounts` | 已修：同站多账号、稳定 id、按 id 删除、过期回退到兄弟账号 |
| #222 | `fix/automation-job-dispatch` | 已修：按卡片指定的 job 执行并尊重 force |
| #220 | `fix/status-probe-concurrency` | 部分修复：账号探测限并发 4、保序；TTL 缓存未做 |
| #239 | 无（分析） | 宿主契约缺失，未改 |
| #223（续期） | 无 | 端点证据缺失，未实现 |
| #244 | 无 | 国际站端点与能力证据缺失，未实现 |

## 8. 修改文件与根因

| 提交 | 文件 | 根因（一句话） |
|---|---|---|
| `ac32c08` | `src/account-store.ts`、`src/accounts.ts`、`tests/account-store-safety.test.ts` | 读取失败退化成空表后被 tmp 覆盖，扫描未串行整个读改写 |
| `60a34c5` | `src/accounts.ts`、`tests/credential-source-current.test.ts` | `compareFreshness` 按 live 文件名判新旧，未验证内容仍是本次来源 |
| `a8202ea` | `src/accounts.ts`、同测试 | `unavailableReason` 在 usable>0 时仍可因 dead>0 报 session_dead |
| `af87dbf` | `src/accounts.ts`、`tests/account-store-safety.test.ts` | 多实例内存旧 token 覆盖磁盘轮换后的新 token |
| `e79dd94` | `src/catalog.ts`、`src/index.ts`、`tests/image-selection-semantics.test.ts` | `imageModelIds: []` 建空 Set 覆盖上游图片能力；legacy 默认 `[]` 无法区分“未配置” |
| `1206309` | `vendor/channel-pack/pack.js`、`tests/codearts-catalog.behavior.test.ts` | `normalizeModelId()` 剥掉 `-NNNN` build tag，`parseModelInfo()` 丢远端容量与 `supports_images:false` |
| `0c54e67` | 同 vendor、`tests/codearts-max-tokens.test.ts` | 目录中间层丢元数据；list/resolve/request 的 max_tokens 与 65536 硬上限不一致 |
| `0bd7910` | `vendor/channel-pack/pack.js`、`tests/codearts-images.behavior.test.ts` | `contentToText`/`serializeMessages` 丢图片，stream 未读附件 |
| `15cc0a0` | `src/aggregate.ts`、`src/combos.ts`、`src/index.ts`、`tests/combo-platforms.test.ts` | `channelLaneForChains` 从未赋值；`flattenPlatforms` 给完整 ID 再加前缀；刷新只比 id |
| `ee0f6db` | `src/combos.ts` | 分组成链时丢渠道身份 |
| `ffc7b99` | `src/channel-lane.ts`、`tests/channel-tools.behavior.test.ts` | 把 OpenAI 扁平 tools 直交宿主；assistant `tool_calls` 与 `role:tool` 未转换，配对丢失 |
| `c61eba6` | `src/default-browser.ts`、`tests/default-browser-discovery.test.ts` | 发现逻辑只在 Windows，非 Windows 返回 undefined |
| `c117eea` | `src/magicrew-upstream.ts`、`tests/magicrew-org-code.test.ts` | `organizationCode` 只在续 key body 里，`call()` 不带头 |
| `6929b6d` | `src/autoclaw-{protocol,store,routes}.ts`、`src/index.ts`、`tests/autoclaw-{accounts,routes}.test.ts` | 以 site 为键：二次登录覆盖、只读第一条、登出删整站；`expiresAt` 只写不读 |
| `8f2a04e` | `src/scheduler.ts`、`src/index.ts`、`tests/scheduler.test.ts` | 路由接线 `(_job,_force)=>startRunAll()` 丢掉 job 与 force |
| `07e90e9` | `src/web-status.ts`、`tests/web-status-concurrency.test.ts` | 账号环里串行 `await` 余额与签到 |
| `3b9aab5` | `src/autoclaw-routes.ts`、`tests/account-nickname.test.ts` | integration 发现的回归：userId 从 nickname 移走后没有昵称；断言此前靠 `strip()` 误命中 |

## 9. 自动化测试结果（真实退出码）

| 步骤 | 退出码 | 结果 | 日志 |
|---|---:|---|---|
| 主 tsc | 0 | 通过 | `repair-artifacts/s8-host-types.log` |
| 客户端 tsc | 0 | 通过 | `repair-artifacts/s8-client-types.log` |
| tsdown | 0 | 通过（react-dom external、TS7 API 警告，与基线一致） | `repair-artifacts/s8-build.log` |
| Vitest 全量 | 0 | **172 文件 / 1822 项通过**，24s | `repair-artifacts/s8-vitest.log` |

各修复分支的定向测试与构建日志在 `repair-artifacts/`（`s3-*`、`s4-*`、`s5-*`、`s6-*`、`s7-*`、`s8-*`），汇总在 `repair-artifacts/exit-codes.log`。上轮报告的 18/7/27/40 项均已在日志中逐条对账。

**重要**：`repair-artifacts/` 与 `baseline-artifacts/` 被仓库 `.gitignore` 的 `*.log` 规则忽略，**不在 `integration` 分支里**（这样发布 PR 不会夹带 400 KB 日志）。它们已用 `git add -f` 提交到独立分支 `evidence`（`de15ce6`，父提交是 `039eac2`），工作区也保留一份。迁移仓库时请连同 `evidence` 分支一起复制，或整目录复制这两个目录；只复制 `integration` 分支会丢证据。

| 证据分支 | 提交 | 内容 |
|---|---|---|
| `evidence` | `de15ce6` | `repair-artifacts/`（52 个文件）与 `baseline-artifacts/`（8 个文件），共 60 个日志/记录 |

## 10. 真实宿主与真实渠道：待验收事项

以下全部**未执行**，不得写成通过：

1. 真实 DSH 宿主加载插件、入口出现、账号池卡片渲染；1280 与 390 两档真实布局。
2. 真实渠道登录与模型调用：CodeArts、MagicRew（国内外）、AutoClaw（国内外）、WorkBuddy、Loomy 等。
3. CodeArts 图片理解端到端（附件读取 → 上游看图）。
4. AutoClaw 真实 Token 过期与续期；多账号在真实卡片上的逐个删除。
5. CodeArts 国际站（无端点证据）。
6. 真实 macOS/Linux 上的浏览器启动（本轮为注入夹具）。
7. 状态卡在真实账号数下的耗时；issue 所述 12.6 秒未复现。
8. `src/client/CreditDot.tsx` 的 `react-dom` 在真实宿主中能否解析（构建期按 external 处理）。
9. 会话账号归属（#224）若将来引入，需要真实宿主的会话头传递与插槽验证。

## 11. 尚未解决的问题（按阻塞原因分类）

| 项 | 阻塞点 | 缺少的具体证据 |
|---|---|---|
| #223 AutoClaw 续期 | 本地无 refresh 端点与请求格式；只有 `agent-login`/`agent-send-code` | refresh 路径、字段、是否轮换 refresh token、失败语义 |
| #244 CodeArts 国际站 | vendor 只有中国站地址（`auth.huaweicloud.com`、`codearts.huaweicloud.com`、`devcloud.cn-north-4…` 等），bundle 内无 intl 常量 | 国际站门户/网关/统计端点与各功能可用性 |
| #239 `requestImageBudgetCount` | 安装宿主 `@deepseek-ai/dsh-llm-pi-ai@0.1.5-rc.2` 的 schema/类型/消费代码都没有该字段，`maxImages` 也从不被赋值 | 目标宿主版本明确该契约 |
| #227 金额显示 | 各渠道 `remaining` 量纲不一致（MagicRew 是 0–100 比例，WorkBuddy 是绝对值）；`src/client/ChannelPoolSection.tsx:3172` 一律按百分比乘 | 每个渠道余额的显式量纲字段 |
| #236 reduced-motion | `design-css.ts` 是生成产物，`xdpool-design/` 不存在 | 设计源 |
| #238 lane/账号源 | pool-owned lane 的权威数据源需要重排主池与 pack 关系；整包含 `Origin: null` 放行，必须拒绝 | 真实宿主下的数据源与扫描生命周期验证 |
| #224 会话归属 | 23 文件功能包；pin 分支绕过 `ensureFresh()`/额度门槛等问题需先设计 | 真实宿主的会话标识与取消/重试语义 |
| #221 外部签到记账 | `fetchCheckinStatus()` 只回布尔，不告金额 | 已签到收益的金额来源 |
| #220 剩余部分 | TTL 缓存会让刚改的余额显示旧值，失效规则未定 | 产品语义 |

## 12–13. 建议的 PR 标题与正文

发布顺序见 §14。每条 PR 都以它所在的 `fix/*` 分支为目标分支，**predecessor 必须先合**。正文按下面的模板，已按各分支事实填好。

### 12.1 `fix/account-store-safety`（`ac32c08`）

**标题**：`fix(accounts): 保住损坏的账号账本，并把扫描写成一次事务 (#183 #200 #206)`

**正文**：
> **根因**：账本读取失败时返回空表，随后一次保存用 tmp 覆盖主文件，用户的账号一次性消失；主池 `scan()` 的读-改-写没有整体串行，两个实例可互相覆盖。
>
> **修改**：解析失败时保留原始文件、改用有效备份并在内存恢复；备份失败不再触碰主文件；扫描包成完整事务，加进程内与跨进程锁。
>
> **测试**：`tests/account-store-safety.test.ts`，修复前 3 项失败，修复后 13 项通过（含跨进程用例）。
>
> **未覆盖**：断电级持久性；锁遗留时需要人工介入，已在错误信息里说明。

### 12.2 `fix/credential-priority`（`60a34c5`）

**标题**：`fix(accounts): 只有本次真读到的 live 凭据才算“最新” (#240)`

**正文**：
> **根因**：`compareFreshness` 按 live 文件名判新旧，文件存在即视为新，即使内容已被替换或从未读到。
>
> **修改**：记录本次扫描实际读取的来源；路径存在、内容匹配、签发新旧三者分开判定；不在每次比较里做阻塞 IO。
>
> **测试**：先失败后通过；相关 35 项通过。

### 12.3 `fix/account-availability`（`a8202ea`）

**标题**：`fix(accounts): 池里还有健康账号时，不要报成整池失效 (#240)`

**正文**：
> **根因**：`unavailableReason` 只看“有没有 dead”，`usable > 0` 时仍可能返回 `session_dead`。
>
> **修改**：诊断改用与真实选号一致的资格判断；混合 blocked/ready 时报告健康容量。
>
> **测试**：修复前断言失败，修复后 12 项通过。

### 12.4 `fix/account-store-reconcile`（`af87dbf` + `b5a1775`）

**标题**：`fix(accounts): 并发持久化时不要用内存旧 token 回写磁盘 (#240)`

**正文**：
> **根因**：多实例下内存里的旧凭据会覆盖磁盘上刚轮换的新 token。
>
> **修改**：以“成功持久化的凭据”为三方比较锚点；内存未变则接受磁盘变化；两端都变则拒绝覆盖并保留双方。无 logger 时损坏账本也会 `emitWarning`。
>
> **测试**：复现后 17 项通过；host tsc 与 build 退出 0。

### 12.5 `fix/image-selection-semantics`（`e79dd94`）

**标题**：`fix(models): 区分“未配置图片模型”和“显式全关” (#212 #235)`

**正文**：
> **根因**：`imageModelIds: []` 会被建成空 Set 并覆盖上游全部图片能力；legacy 默认值 `[]` 无法区分“没配过”和“主动全关”。
>
> **修改**：legacy 默认 `[]` 迁移为“未配置”（跟随上游）；区域显式 `[]` 仍表示全部关闭；删除 legacy schema 的 `[]` 默认值。
>
> **兼容性**：历史 `[]` 无法可靠恢复用户原意，迁移说明已写明这一影响；非空选择与分区域配置保持不变。
>
> **测试**：9 项通过；catalog 层行为契约，真实宿主配置回读待验收。

### 12.6 `fix/codearts-model-catalog`（`1206309` + `0c54e67`）

**标题**：`fix(codearts): 保留发布 ID、远端容量与显式模态，限制不越 65536 (#237)`

**正文**：
> **来源**：社区 PR #237（Icdi-YHY），`Source-Commit e413bc7e4fe4eea037fb5df485493d159d2acad3`，以 Co-authored-by 保留原作者。
>
> **根因**：`normalizeModelId()` 剥掉 `-NNNN` build tag；`parseModelInfo()` 丢远端容量与 `supports_images:false`；目录中间层丢元数据；list/resolve/request 三处 `max_tokens` 口径不一。
>
> **修改**：原 ID 与显式模态保真；远端容量优先但不越 65536 硬上限；三处口径一致。
>
> **测试**：3 文件 18 项通过。
>
> **未覆盖**：vendor 只有 bundle、无 TS 源，补丁以前像 blob 校验；真实上游鉴权未测。

### 12.7 `fix/codearts-image-transport`（`0bd7910` + `e2ff701`）

**标题**：`fix(codearts): 把用户图片附件真正序列化进请求 (#215)`

**正文**：
> **根因**：`contentToText`/`serializeMessages` 丢图片，stream 路径不读附件，导致看图请求实际只发了文字。
>
> **修改**：读取宿主附件并序列化为 data URL；缺桥接或非法图片明确报错，不静默降级成纯文本；保留文本与工具历史。
>
> **测试**：修复前 2 项失败，修复后 7 项通过（VM 内执行 bundle 函数，依赖用夹具）。
>
> **未覆盖**：真实端点看图，单列待验收。

### 12.8 `fix/chain-channel-members`（`15cc0a0` + `ee0f6db`）

**标题**：`fix(routing): 接通渠道链目录，完整保留渠道 ID 与内容变更 (#177 #191 #219)`

**正文**：
> **根因**：① `channelLaneForChains` 声明后从未赋值，链目录刷新拿不到 lane；② `flattenPlatforms()` 给已含 `owner:` 的完整 ID 又加前缀（`trae:vendor/model` → `trae/vendor/model`）；③ 目录刷新只比 `row.id`，成员、容量、模态变化不重新发布；④ 分组成链时丢渠道身份。
>
> **修改**：补接线；已含前缀不再拼接；改比完整行内容；分组成员保留渠道身份。
>
> **测试**：3 文件 27 项通过（中间一次真实失败由本系列修复消除）。
>
> **未覆盖**：真实宿主里刷新后 UI 即时性、登录后刷新与失败回退。

### 12.9 `fix/openai-channel-tools`（`ffc7b99`）

**标题**：`fix(protocol): 在 OpenAI 工具协议与宿主工具块之间双向转换 (#234)`

**正文**：
> **根因**：OpenAI 扁平 `tools` 被 sanitize 后直交宿主，宿主读到错误形状；assistant `tool_calls` 与 `role:'tool'` 消息未转换，工具结果与调用失去配对。
>
> **修改**：显式映射 `{name, description, parameters}`；`tool_calls` → `tool-call` 内容块并校验字段；`role:'tool'` 必须带 `tool_call_id`，转成 `tool-result`；`tool_choice: none` 不下发工具，强制工具明确报错。
>
> **测试**：4 文件 40 项通过。
>
> **未覆盖**：真实 Loomy/CodeArts 的第二轮工具往返与并行工具。

### 12.10 `fix/browser-discovery`（`c61eba6`）

**标题**：`fix(browser): macOS 与 Linux 也要发现默认浏览器 (#242)`

**正文**：
> **根因**：`defaultBrowser()` 与 `chromiumCandidates()` 只在 Windows 实现，其它平台直接返回空，登录窗口退回各 lane 的硬编码列表。
>
> **修改**：按平台分支候选集（`/Applications`、用户 Applications、`/usr/bin`、`/opt`、snap、PATH）；默认浏览器分别读 Windows `UrlAssociations`、macOS LaunchServices plist（`plutil`）、Linux `xdg-settings` 与 `$BROWSER`；新增可注入 `DiscoveryHost`，未知平台返回空集而非 Linux 列表。
>
> **测试**：新增 13 项，连同既有浏览器用例 26 项通过。
>
> **未覆盖**：真实 macOS/Linux 机器上的启动。

### 12.11 `fix/magicrew-org-code`（`c117eea`）

**标题**：`fix(magicrew): 组织码随每个带凭据的调用透传 (#230)`

**正文**：
> **根因**：`organizationCode` 只出现在续 gateway key 的 body；余额/目录/签到只带 api_key，国际站回 `{"code":2182}`，卡片显示成账号故障。
>
> **修改**：`call()` 支持 `organizationCode` 并设置 `organization-code` 头，四个调用点全部透传；2182 文案改为“组织码缺失或与 API key 不配套”，不再声称仅国际站需要。
>
> **测试**：7 项通过（含无码时不发空头）。
>
> **未覆盖**：真实国际站账号。

### 12.12 `fix/autoclaw-accounts`（`6929b6d` **+ `3b9aab5`**）

**标题**：`fix(autoclaw): 同站多账号、稳定账号 id 与过期回退 (#223)`

**正文**：
> **根因**：存储以 site 为键——二次登录覆盖第一条、`find(site)` 只读第一条、登出删整站；浏览器登录读到的 `autoglm/userId` 被当昵称，没有稳定标识；`expiresAt` 只写不读。
>
> **修改**：记录增加 `id`/`accountId`，id 由厂商身份派生（站点 userId → JWT subject → refresh token → access token），轮换保留 id；同一人重登替换、不同人新增；GET 列出全部、`DELETE ?id=` 只删一个、不带 id 保持整站登出；lane 优先未过期凭据，全部过期仍用第一条；删除与保存同用 store 锁。
>
> **测试**：16 项 store + 4 项路由通过。**必须同时带上 `3b9aab5`**（integration 上发现：登录仍要写 `nickname`，否则违反既有契约）。
>
> **未实现**：HTTP 续期（本地无 refresh 端点证据，拒绝臆造）；多账号在宿主模型选择器里的切换。

### 12.13 `fix/automation-job-dispatch`（`8f2a04e`）

**标题**：`fix(automation): 按卡片指定的任务执行，并尊重 force (#222)`

**正文**：
> **根因**：路由接线写死 `(_job, _force) => startRunAll()`，job 与 force 在校验后又被丢掉——点“执行签到”会跑全部任务，同小时第二次点击静默无效。
>
> **修改**：新增 `startRun(kind, force)`，`'all'` 走整轮，单任务走 `runNow`，共用 in-flight 守卫；`startRunAll()` 收敛为 `startRun('all')`；接线透传校验后的值。
>
> **测试**：scheduler 新增 4 项，连同相关 93 项通过。

### 12.14 `fix/status-probe-concurrency`（`07e90e9`）

**标题**：`perf(status): 账号探测改为有界并发，避免状态卡随账号数线性变慢 (#220)`

**正文**：
> **根因**：`poolWebStatus()` 在账号环里串行 `await` 余额再串行 `await` 签到，耗时 = 账号数 × 2 次上游往返。
>
> **修改**：`mapWithConcurrency` 按输入下标回填结果（不乱序），账号探测最多 4 并发；账号内部两次调用仍串行（死号不再探签到）。
>
> **测试**：5 项通过（8 账号并发不超上限、文档保序、乱序完成仍保序、limit=0 不死锁）。
>
> **未做**：TTL 缓存（会让刚改的余额显示旧值，失效规则未定）。

## 14. 建议的上游发布顺序

按“依赖 → 风险 → 独立可回滚”排序，每一步都可单独 revert：

1. `repair/records`（文档：审查、基线、计划）
2. `fix/account-store-safety` — 数据安全，最高优先
3. `fix/credential-priority`
4. `fix/account-availability`
5. `fix/account-store-reconcile`（含 `af87dbf`）
6. `fix/image-selection-semantics` — 影响已保存选择，需发布说明
7. `fix/codearts-model-catalog`（两个 vendor 提交必须一起）
8. `fix/codearts-image-transport`
9. `fix/chain-channel-members`（两个提交）
10. `fix/openai-channel-tools`
11. `fix/browser-discovery`
12. `fix/magicrew-org-code`
13. `fix/autoclaw-accounts` **+ `3b9aab5`**
14. `fix/automation-job-dispatch`
15. `fix/status-probe-concurrency`
16. 文档：`docs/recovery-phase5`、`docs/phase6`、`docs/phase7`、`INTEGRATION_TEST_REPORT.md`、本交接书

建议：1–5 作为一个发布（数据可靠性），6–10 作为模型/多模态/路由发布，11–15 作为渠道生命周期与性能发布；每组合并后跑一次 §9 的四步验收。

## 15. 复现命令

```powershell
cd <仓库根>
$env:PATH = (Resolve-Path '..\baseline-toolchain').Path + [IO.Path]::PathSeparator + $env:PATH
$env:CI = 'true'
node --version                                          # v24.23.0
node '..\baseline-toolchain\node_modules\pnpm\bin\pnpm.cjs' --version   # 11.29.0
node '..\baseline-toolchain\node_modules\pnpm\bin\pnpm.cjs' install --frozen-lockfile
.\node_modules\.bin\tsc.cmd -p tsconfig.json --noEmit
.\node_modules\.bin\tsc.cmd -p tsconfig.client.json --noEmit
.\node_modules\.bin\tsdown.cmd
.\node_modules\.bin\vitest.cmd run
```

## 16. 接手者必须知道的三条

1. **不要 rebase / squash / 重排**：分支是线性堆叠，每个 `fix/*` 依赖下层全部提交。
2. **证据不在 Git 里**：`repair-artifacts/`、`baseline-artifacts/` 被 `*.log` 忽略，必须整目录保存。
3. **未验证的不要写成通过**：§10 的九项、§11 的九项都以本文件为准；`#239`、`#244`、`#223` 续期是“有明确证据的未实现”，不是遗漏。

---

## 附：核心 BIG 集中修复轮（2026-12-05，本文件之后的增量）

本节的 SHA 与数字覆盖前面各处提到的 `20b4229` / 26 提交 / 172 文件，其余结论不变。

| 项目 | 最新值 |
|---|---|
| 基线 | `81cb4e0fa08d4ee46eac9d9308c09a13844cf7ae`（不变） |
| `integration` 验收提交 | `3bdb0aa78da72e9e0be95cc2bd12238d7df7c3f0` |
| 相对基线提交数 | **31** |
| 全量结果 | 主 tsc 0、客户端 tsc 0、tsdown 0、Vitest **174 文件 / 1838 项通过** |
| 本地分支数 | 24 |

新增分支与提交：

| 分支 | 提交 | 依赖 | 内容 |
|---|---|---|---|
| `fix/account-store-recovery` | `faa8179` | `20b4229` | 损坏账本隔离 + 从有效备份重建（#183 #200 #206） |
| `fix/credit-package-units` | `23793a3` | `faa8179` | 包金额量纲：绝对值不再按百分比换算（#227 金额部分） |
| `fix/stream-three-state` | `c40ead1` | `23793a3` | 补齐 `stream:true` 端到端用例（#233） |
| `integration` | `3bdb0aa` | `c40ead1` | 重建 host 产物 |

发布注意：

1. `fix/autoclaw-accounts` 仍需带 `3b9aab5`（integration-only）。
2. `fix/credit-package-units` 同时改了客户端渲染与缓存版本（v3），必须与 `lib/client.js` 一起发布。
3. `faa8179` 改变了账本恢复契约：损坏主文件会被移到 `accounts.json.corrupt-*` 并重建；`.bak` 不被污染。发布说明里应写明这条行为变化与回滚方式（把隔离文件改回 `accounts.json`）。
4. 仍未实现/未改的项与恢复条件见 `DEFERRED_AND_FORKED.md`；需要真人操作的验收见 `USER_ACCEPTANCE_CHECKLIST.md`。
5. 本轮的构建/测试日志在 `repair-artifacts/s10-*.log`，同样被 `*.log` 忽略；需要随仓库迁移时更新 `evidence` 分支（`git add -f`）。
