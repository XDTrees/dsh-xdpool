# 降权、分叉与暂缓清单（DEFERRED_AND_FORKED）

日期：2026-12-05。本文件记录**本轮没有实施**的项：为什么不做、有哪些方案、缺什么证据、什么条件可以恢复。
原则：根因明确、风险可控、有测试依据的已直接修复（见 `CORE_BIG_REPAIR_REPORT.md`）；剩下的不猜。

---

## 1. `#233` 缺省 `stream` 的默认值：文档已记录的分叉（未改）

**现状**：`wantsNonStreaming()` 只在显式 `stream === false` 时为真；缺省与 `true` 都走 SSE。
**为什么这样**：Harness 发请求时省略 `stream` 且读 SSE，`non-streaming.ts` 的注释与 `non-streaming.test.ts` 的“byte for byte”用例都固定了这一点。

**分叉**：

| 方案 | 依据 | 影响 |
|---|---|---|
| A. 保持缺省=SSE（现状） | DSH Harness 契约 | 符合现有宿主；不符合 OpenAI 规范的字面默认（缺省=false） |
| B. 缺省=非流式（OpenAI 规范） | OpenAI API 文档语义 | 会让 Harness 的每次请求都变成 JSON，流式体验与适配器都会坏 |
| C. 按 `Accept` 头协商（`application/json` → JSON，`text/event-stream` 或无 → SSE） | HTTP 内容协商 | 可能同时满足两者，但**没有证据表明宿主发什么 Accept**；若宿主发 `application/json` 又读 SSE，会直接坏掉 |

**缺的证据**：真实宿主对插件网关发出的 `Accept` 头；外部 OpenAI 客户端在 `stream` 缺省时实际发送的头。
**恢复条件**：拿到一份真实请求头样本后，可按方案 C 实施，并补三态 × Accept 的矩阵测试。
**风险**：改错方向会让所有现有客户端失效，因此不做。

---

## 2. `#223` AutoClaw 的 HTTP Token 续期（未实现）

**现状**：多账号、稳定 id、过期回退、轮换时原子替换已实现（`6929b6d`）。`expiresAt` 记录但没有任何续期调用。
**缺的证据**：refresh 端点路径、请求/响应字段、是否轮换 refresh token、失败语义。本地只有 `agent-login` / `agent-send-code` 两个端点；issue 原文的端点描述不在本地快照里。
**为什么不做**：臆造端点会向上游发错误请求，可能触发风控或让用户误以为“续期失败=账号坏了”。
**恢复条件**：拿到端点与协议（真实抓包或官方文档）后，实现“过期前刷新 → 原子持久化 access+refresh → 失败保留旧 token 并给出可行动错误”，并补失败回滚测试。

---

## 3. `#239` `requestImageBudgetCount`（已补：宿主 0.2.x 契约，2026-12-05 实测确认）

**原先的结论**：宿主 `@deepseek-ai/dsh-llm-pi-ai@0.1.5-rc.2` 的 `config.d.ts`、zod schema、消费代码都只有 `maxRequestImageBytes` / `requestImagePixelBudget` / `requestImageMaxBytes`，因此判定“不是插件缺陷，补字段就是死配置”。
**这条结论的适用范围仅限 0.1.5**：真实档案安装的宿主是 `0.2.3`，它的 `resolveImageRequestBudget()` 是

```
allocatedBytes = floor(profile.maxRequestImageBytes / profile.requestImageBudgetCount / 4) * 3
maxImageBytes  = min(allocatedBytes, profile.maxImageBytes ?? catalogBytes ?? 1048576)
```

缺少 `requestImageBudgetCount` 时整个表达式为 `NaN`，`dsh-attachment-local` 的 `validateTarget()` 随即以
`INVALID_ATTACHMENT_REF: Image request maxImageBytes must be a positive integer.` 拒绝请求 —— 表现为“图片能力校验已经通过，但发图仍失败”。

**当前实现**（`9eb9ab1`）：`REQUEST_IMAGE_BUDGETS` 增加 `requestImageBudgetCount: 8`（20 MiB 请求预算分摊到 8 张图）与显式 `maxImageBytes: 1 MiB`（维持插件此前的每图上限，不放宽）；`requestImageMaxBytes()` 复刻宿主公式，`tests/image-request-budget.test.ts` 会在字段缺失时直接因 `NaN` 失败。
**仍需注意**：`peerDependencies` 允许 `<0.3.0`，覆盖了 0.1.5 与 0.2.x 两条线；0.1.5 会忽略新字段，因此这组默认值对两条线都安全。
**恢复条件（已满足）**：目标宿主版本明确字段名与消费公式后补齐；后续宿主若再加必填图像字段，同一条自检日志（`capability probe`）与预算测试是两道早期报警。

---

## 4. `#244` CodeArts 国际站（未实现）

**现状**：vendor bundle 里与 CodeArts/华为相关的地址只有中国站（`auth.huaweicloud.com`、`codearts.huaweicloud.com`、`devcloud.cn-north-4.huaweicloud.com`、`opengw.developer.huaweicloud.com`、`snap-access.cn-north-4.myhuaweicloud.com`、`sts.cn-north-4.myhuaweicloud.com`）；bundle 内检索 `codeartsIntl`/`codearts-intl`/`intl.*codearts` 无命中；`src/channels.ts`、`channel-roster.ts`、`providers-registry.json` 也没有国际站条目。
**为什么不做**：没有国际端点与能力契约，只替换域名等于把未实测的协议写成实现；且本次范围明确不增加国际站功能。
**恢复条件**：提供国际站门户/网关/统计端点与各功能（登录、目录、调用、统计、签到）可用性实测。

---

## 5. `#227` 布局部分（未做）

**现状**：金额量纲已修（`23793a3`）。明细区的限高/换行必须改设计源 `xdpool-design/` 再重新提取 `design-css.ts`，而设计源在本机不存在（`scripts/extract-design-css.mjs` 硬编码的 `D:/dsh-home/xdpool-design` 与父目录都不存在）。
**为什么不做**：手改生成文件会被下一次提取冲掉，AGENTS.md 明确禁止。
**恢复条件**：取回设计源；在 `xdpool-design/` 里给明细行加限高/换行规则，再 `node scripts/extract-design-css.mjs`，然后在 1280/390 两档真实验收。

---

## 6. `#236` reduced-motion 作用域（未做）

**现状**：`src/client/design-css.ts` 第 140、2042 行各一处 `@media (prefers-reduced-motion: reduce)` 使用裸 `*`，会把整个宿主（不只插件）的动效压到 1ms。
**为什么不做**：同上，生成产物不可手改；缺设计源。
**恢复条件**：设计源恢复后，把选择器收敛到插件根（例如 `:where(.xdpool-root) *`），重新提取；验收要覆盖“插件内动效仍遵守系统设置”和“宿主其它区域不受影响”。

---

## 7. `#238` WorkBuddy Lane / 账号状态 / 来源信任（部分核对，主体暂缓）

**已核对并保持**：

- `src/origin-trust.ts` 维持 4 条规则，**没有** `Origin: null` 全局放行；本轮未放宽任何边界。
- 区域设置键独立、保存后回读校验；legacy 扁平键只作读取回退。

**暂缓部分**：

1. **pool-owned lane 的权威账号源**：把主池与 pack 的数据源重新划界，涉及账号状态、余额、签到状态的来源统一，改动面跨 `channels.ts` / `web-status.ts` / `index.ts` 与 pack 挂载时序。
2. **pack 就绪后的扫描生命周期与卸载取消**：旧实例可能继续 scan/写盘，需要 effect 绑定与取消；无法在没有真实宿主的情况下证明“卸载后真的不再写”。
3. **共享 legacy 键的无条件镜像**：现行代码已不镜像；若将来恢复该写法会污染另一区域，需保持现状。

**为什么暂缓**：属于“改造数据所有权”的架构级改动，不是单点 Bug；且验收必须依赖真实宿主（两个区域、多标签页、卸载重挂）。
**恢复条件**：真实宿主可复现“账号状态来自错误数据源”的具体现象；先写失败测试，再按数据源逐个切换。

---

## 8. `#224` 会话账号归属 / 固定账号 / 自动切换（不实现）

**现状**：PR 涉及 23 文件、+3856 行；其 `acquireForRequest` 的 pin 分支绕过主池 `ensureFresh()` 与额度门槛，文案承诺“固定不切换”而实现会 fail-open。
**为什么不做**：这是新增功能，不是修现有 Bug；本次范围明确排除新的会话选号功能。
**恢复条件**：先完成“pin 复用主池资格判断”的设计与测试，再分功能迁移（归属表、UI 展示、切换提醒），并做真实宿主的会话头验证。

---

## 9. `#221` 外部签到收益记账：语义分叉（未改）

**现状**：`fetchCheckinStatus().todayCheckedIn === true` 时只记日志、不补收益；`claimDailyCheckin` 成功则 `recordEarnings(+credit)`。
**分叉点**：`runAll()` 的“本轮收益”用 before/after 快照做差。若在“已签到”分支补记 `todayCredit`，这笔**外部**收益会被算成“本次运行赚到的”，与 issue 要的“不重复累计”冲突。

| 方案 | 做法 | 问题 |
|---|---|---|
| A. 现状（不补记） | 账本只记插件自己领到的 | 卡片“今日收益”少于实际到账 |
| B. 补记到 `checkinCredit` | 显示完整 | 会污染“本轮收益”，且与我们自己早先领取的记录重复 |
| C. 新增“已观测外部收益”字段，不计入本轮增量 | 显示与增量分开 | 需要改卡片展示契约（新字段、新文案） |

**为什么不做**：C 是唯一同时满足“显示完整”和“不重复累计”的，但会改变数据结构与卡片语义，属于产品决策；A 至少不会错记。
**恢复条件**：确认卡片是否要展示“外部已到账”，并接受新增字段；再实现 C 并补三类测试（外部签到、本插件领取、同日重复运行）。

---

## 10. `#232` 调度抖动（未改）

**现状**：账号间隔固定 800ms。
**为什么不做**：PR 的 slot 哈希只含“日期+小时”，不含实例或任务种类，PR 自称的跨实例分散不成立；改变默认节奏会影响错过槽补跑与停止响应；“抖动=防封禁”没有证据。
**恢复条件**：先定稳定实例标识（持久化、作用域、时区语义），再用可控时钟/随机源实现，并把“缓解”与“解决封禁”分开表述。

---

## 11. 其余 10 个渠道 store 的固定 `.tmp` 文件名（系统性风险，未改）

**现状**：账号账本用 `randomUUID()` 临时名；但 `accio`、`astudio`、`autoclaw`、`backup-store`、`baizhi`、`channel-usage`、`doubao`、`ignored`、`marvis`、`monkeycode`、`preferred`、`store` 等仍是 `${target}.tmp`。进程内有 `withStoreLock` 串行，但**跨进程/多窗口**同时写同一文件时，两个写者会共用同一个临时文件，可能出现“半截内容被 rename 成正式文件”。
**为什么本轮不改**：涉及约 12 处、跨多个渠道，属于系统性加固而非单点 Bug；一次改完无法逐个渠道做行为验收，风险高于收益。
**建议方案**：把写临时文件 + rename 收敛到一个共享 helper（唯一临时名 + owner-only 权限 + 失败清理），再逐 store 替换并补“两进程同写”的回归测试。
**恢复条件**：允许一次跨渠道的加固发布；优先 `autoclaw`（本工程刚改过）与 `doubao`（用户量最大）。

---

## 12. `#220` 的 TTL 缓存部分（未做）

**现状**：已实现账号探测有界并发 4、保序（`07e90e9`）。
**为什么不做缓存**：会让用户刚改的余额显示成旧值，失效规则（手动刷新、写操作后失效、跨账号失效）issue 未定；宁慢勿错。
**恢复条件**：明确缓存失效语义后，再加 TTL + 请求去重，并补“写后立即生效”的测试。

---

## 13. 全局资源缺失（影响多个待办）

| 缺失 | 影响 | 现状 |
|---|---|---|
| `xdpool-design/` 设计源 | #227 布局、#236 reduced-motion 无法按约定修复 | 不存在；提取脚本硬编码路径也不存在 |
| `vendor/channel-pack` 的 TS 源 | 只能以 bundle 补丁维护 CodeArts 修改，无法从源码重建 | 只有 `LICENSE`、`NOTICE.md`、`pack.js`、`qoder-auth-wasm.wasm` |
| 242 条 Issue/PR 的原始 JSON/评论快照 | 端点级细节缺失时只能记“未知” | 仅有 `../dsh-xdpool-review.md` 快照 |
| 真实宿主与真实账号 | 本清单大部分验收无法自动化 | 见 `USER_ACCEPTANCE_CHECKLIST.md` |

---

## 14. 本轮明确“不因为清单完整而做”的项

- 没有为了关闭 issue 而改无关代码。
- 没有新增渠道、国际站、模型供应商、账号管理功能。
- 没有整包吸收 #238 / #224。
- 没有为了让测试变绿而删除或放宽既有断言（唯一改动的既有断言见 `CORE_BIG_REPAIR_REPORT.md` 的契约迁移声明）。

## 13. `#222` 的按任务 UI 与 force 开关（已恢复：2026-12-05，d8ce4d0）

**已实现**（`d8ce4d0`）：用户明确批准「在没有 xdpool-design 的前提下复用现有 `.sec`/`.facts`/`.row`/`.tiny`/`.chip` 结构补一段」，于是按任务行与每行的「立即运行 / 强制重跑」按钮已恢复；整轮「立即执行全部任务」保留在底部。真机核对请求体与状态显示，700px 窄窗无溢出。本节保留作为“当时的阻塞条件与授权过程”的记录。

**现状**：API 完整支持 `{"job":"checkin"|"report"|"tasks"|"streak"|"travel"|"compensation"}` 与 `force`（本轮已实测：只跑指定任务、重复点击不重跑、force 重跑）。卡片上只保留「立即执行」（整轮 `all`）。

**为什么不做**：3.0 重做时按任务的行连同 force 开关一起被删；locale 键（`row.autoJob_*`、`row.autoRun`、`row.autoItem.*`）仍在但无人引用。按本仓库 AGENTS.md 的界面规则，恢复页面级 UI 必须照 `xdpool-design/` 的设计稿搭类名，而设计稿在本机不存在——自造一套会重演 3.0.4/3.0.6 的排版事故。

**恢复条件**：拿到 `xdpool-design/`（或明确允许按现有 `.sec`/`.facts`/`.tiny` 结构补一段）后，加回六行任务（名称、今日状态、上次执行时间、计划小时）+「运行」按钮 + force 开关，并补一条渲染/接线测试。
