# 用户实际验收清单（USER_ACCEPTANCE_CHECKLIST）

日期：2026-12-05。本轮自动化已全部通过（174 文件 / 1838 项），但下面这些行为**只有真实宿主、真实账号或真实界面能证明**。
每项都设计成最小操作，且**不要求你在唯一一份真实数据上制造破坏**。

## 实测结果（2026-12-05，真实档案 desktop）

| 项 | 结果 | 证据 |
|---|---|---|
| 3 图片传输（CodeArts） | ✅ 通过 | 用户实测：选支持图片的 CodeArts 模型发送图片并提问，模型正确读图。会话 `session-a6a3351a-a51b-4946-bba5-2cdeebd209b7`（会话日志为多帧 zstd，未另行解析，以用户实测为准） |
| 6 金额显示 | ✅ 通过 | CodeArts 卡片：总积分包 `551.18 / 600`、基础 `452.09 / 500`、赠送 `99.09 / 100`；分项之和等于总包（452.09 + 99.09 = 551.18），不再出现“绝对值按百分比放大” |
| 4 图片能力：池通道读图 | ✅ 通过 | 模型 `xdpool / hy4flash-free`（免费），图片 `image/jpeg 1080x2400` 149698 字节；会话 `session-e40ab37c-2667-4f81-9d6a-fbd56bc3b826` 第 2 轮 `turn/end {"turn":2,"reason":{"kind":"completed"}}`，回复准确描述画面（JK 制服、蓝天、头戴耳机、银色数码相机、矿泉水瓶、冷蓝调）。这一项先后暴露两个真 bug，见下文“图片链路”一节 |
| 4b 图片三态：显式全关 / 非空允许 | ◐ 语义已改并测 | “空数组 = 跟随上游”由 `image-selection-semantics.test.ts`、`image-request-budget.test.ts` 覆盖；非空列表的“只允许这些模型看图”未在真实界面逐一切换验收 |
| 1/2 账号账本 | ✅ **真实档案实测通过** | 用真实 `~/.dsh/.xdpool` 走了一遍：先备份并校验哈希 → 把 `accounts.json` 截断成坏 JSON → 生产代码路径把损坏文件隔离为 `accounts.json.corrupt-2026-12-05T07-02-21-880Z`（1744 字节，与改坏内容**逐字节一致**，SHA256 `A86B838D…D65914`）→ 主文件重建为合法 JSON（1 个账号 `Chillpaw#2cfa5833`）→ `.bak` 哈希与修复前一致（未被污染）→ 随后 CLI 事务正常加锁/释放。过程中还发现并修复了“孤儿锁永久阻塞写入”，见下节 | 
| 5 Stream 三态 | ◐ 部分 | `false`/`true` 需要网关密钥（每进程随机、只有宿主持有），无法手工发请求；由 `non-streaming.test.ts` 12 项覆盖。缺省态（SSE）由“用 XD Pool 模型正常聊天”实际走过 |
| 1 账号池为空 | 说明 | `没有账号` 属预期：主池只收 WorkBuddy 账号，而这次只登录了 CodeArts（独立渠道，卡片里能看到 `CodeArts 1 …42ee`） |

> 第 5 项结论：**不需要退出 DSH**。真实宿主上要走到“隔离并重建”分支，前提是账本里已有 WorkBuddy 账号；当前主池为空，真实数据只会走到“拒绝覆盖并告警”分支。等有 WorkBuddy 账号时，可在卡片点“重新检测账号”触发，无需重启。

> 通用前提：先关闭卡片页面、备份你愿意测试的那份配置；测试结束把备份放回去即可。
> 反馈时只需要说明：哪一项、哪个渠道/模型、看到什么、错误原文（不要发账号凭据）。

---

## 1. 账号账本损坏后的自动恢复（#183 / #200 / #206）

| 字段 | 内容 |
|---|---|
| Issue | #183 #200 #206 |
| 功能 | 账号池持久化账本（`.xdpool/accounts.json`） |
| 自动化结果 | `tests/account-store-recovery.test.ts` 5 项 + `account-store-safety.test.ts` 6 项通过：损坏+有效备份→隔离并重建、隔离文件逐字节保留、备份不被污染、无备份仍拒绝、备份也坏仍拒绝 |
| 无法验证的原因 | 需要真实宿主在启动/重扫时走完整流程；自动化用的是临时目录与直接函数调用 |
| 用户操作 | ① 备份 `accounts.json` 与 `accounts.json.bak`；② 把 `accounts.json` 的内容改成半截 JSON（例如删掉最后 20 个字符）；③ 重启宿主并打开账号池；④ 再登录一个新账号（或切一下已有账号的开关） |
| 测试数据 | 用你已有的账号列表即可；建议先只有 1–2 个账号时试 |
| 预期结果 | 账号池仍显示原来的账号；目录下多出 `accounts.json.corrupt-<时间戳>`（内容就是你改坏的那份）；刷新后新登录的账号也在列表里，重启后仍在 |
| 失败表现 | 账号池变空、账号数量减少、`accounts.json` 仍是坏的、或没有产生隔离文件 |
| 风险等级 | 高 |
| 对应 Commit | `faa8179` |

## 2. 部分记录损坏时不覆盖原文件（#200 / #206）

| 字段 | 内容 |
|---|---|
| Issue | #200 #206 |
| 功能 | 账本里只有个别记录格式不认识时的保护 |
| 自动化结果 | `account-store-safety.test.ts` “preserves a partly invalid raw ledger…” 通过：文件逐字节不变，日志出现 invalid/preserving 警告 |
| 无法验证的原因 | 需要在真实宿主日志里看到警告，并确认重启后没有被改写 |
| 用户操作 | ① 备份账本；② **删除** `accounts.json.bak`（保证没有可用备份）；③ 在 `accounts.json` 的 `accounts` 数组里加一条 `{"id":"broken","credential":{"futureFormat":"x"}}`；④ 重启宿主；⑤ 查看插件日志与文件 |
| 测试数据 | 用副本做，或先确认 `.bak` 已备份 |
| 预期结果 | 账号池正常显示有效账号；`accounts.json` 保持你改过的内容不变；日志有“invalid entries / preserving”类警告 |
| 失败表现 | 文件被重写、账号消失、或完全没有任何提示地忽略该文件 |
| 风险等级 | 中 |
| 对应 Commit | 前序 `ac32c08`；本轮 `faa8179` 保证此分支行为不变 |

## 3. 图片传输：CodeArts 是否真的看到图（#215）

| 字段 | 内容 |
|---|---|
| Issue | #215 |
| 功能 | CodeArts 渠道把用户图片附件序列化后发给上游 |
| 自动化结果 | `tests/codearts-images.behavior.test.ts` 等 7 项通过（VM 内执行 bundle 的真实函数，附件用夹具） |
| 无法验证的原因 | 需要真实 CodeArts 账号与上游真实看图能力 |
| 用户操作 | ① 打开 CodeArts 卡片，确认已登录；② 选择该渠道里已声明支持图片的模型；③ 发送一张有明显内容的普通图片（例如一张写着大号数字的纸）；④ 提问“图里写的是什么数字” |
| 测试数据 | 任意一张本地 PNG/JPG，建议 < 1 MB；模型选列表里带图片标记的那个 |
| 预期结果 | 模型准确说出图片内容；若渠道不支持，则请求明确报错（例如“图片附件桥接不可用”），而不是把图片静默丢掉后编答案 |
| 失败表现 | 模型说“看不到图片/没有收到图片”、回答与图片无关、或请求成功后假装看过 |
| 风险等级 | 高 |
| 对应 Commit | `0bd7910`（前序） |

## 4. 图片能力开关：未配置 / 显式全关 / 跟随上游（#212 / #235）

| 字段 | 内容 |
|---|---|
| Issue | #212 #235 |
| 功能 | 模型选择器里的图片能力三态 |
| 自动化结果 | `tests/image-selection-semantics.test.ts`、`tests/workbuddy-catalog.test.ts` 等通过（9 项） |
| 无法验证的原因 | 需要真实宿主保存设置、重启、回读，并观察模型选择器的图片标记 |
| 用户操作 | ① 打开模型选择器，记下哪些模型带图片标记；② 不动图片开关保存一次（保持未配置）；③ 重启宿主，确认标记与上游一致；④ 再把某个模型的图片开关**全部关掉**并保存，确认该渠道模型都不再声明支持图片；⑤ 重新打开其中一个 |
| 测试数据 | WorkBuddy 任一区域；用带图片能力与非图片能力的两个模型对照 |
| 预期结果 | 未配置 = 跟随上游；显式全关 = 全部不声明图片；重新打开 = 只有该模型恢复 |
| 失败表现 | 没动过开关却全部失去图片能力、或全关后仍声明支持图片 |
| 风险等级 | 中 |
| 对应 Commit | `e79dd94`、`1206309`（前序） |

## 5. Stream 三态：缺省 / false / true（#233）

| 字段 | 内容 |
|---|---|
| Issue | #233 |
| 功能 | OpenAI 兼容接口的流式与非流式 |
| 自动化结果 | `tests/non-streaming.test.ts` 12 项：缺省→SSE、`false`→单个 JSON、`true`→SSE；另有 `wantsNonStreaming` 单元用例 |
| 无法验证的原因 | 需要真实客户端/宿主发起请求并观察响应体 |
| 用户操作 | 用一个 OpenAI 兼容客户端（或宿主）对插件网关发三次相同的对话请求：① 不带 `stream` 字段；② `stream:false`；③ `stream:true` |
| 测试数据 | 任一可用模型（建议限免或低成本模型），同一个问题即可 |
| 预期结果 | ① 与 ③ 看到逐字流式输出并以 `[DONE]` 结束；② 收到一个完整的 `chat.completion` JSON（没有 `data:` 前缀），客户端能正常解析 |
| 失败表现 | ② 收到 SSE 导致客户端报 JSON 解析错误；①/③ 被截断、重复输出或没有结束标记 |
| 风险等级 | 中 |
| 对应 Commit | `c40ead1`（本轮补测）；实现见前序 `7b70de0` 与 `non-streaming.ts` |

## 6. 金额显示：剩余/总量是否合理（#227）

| 字段 | 内容 |
|---|---|
| Issue | #227 |
| 功能 | 渠道账号卡“积分明细”里的「剩余 / 总量」与进度条 |
| 自动化结果 | `tests/credit-package-semantics.test.ts` 10 项通过：1748/1900 不再变成 33212/1900，百分比渠道仍按百分比，零值与不可读值不编造 |
| 无法验证的原因 | 需要真实渠道返回的真实余额结构 |
| 用户操作 | ① 打开任意有余额的渠道卡片；② 展开某个账号的「积分明细」；③ 对照该渠道网页/客户端里的余额；④ 再看进度条宽度是否大致等于 剩余/总量 |
| 测试数据 | 优先选余额是“绝对值”的渠道（WorkBuddy、CodeArts、Cline 类）；再对照豆包这类按百分比显示的渠道 |
| 预期结果 | 绝对值渠道显示成 “1748 / 1900” 这种量级；百分比渠道仍显示 “剩余 37%”；进度条与比例一致 |
| 失败表现 | 剩余数远大于总量（例如 33212 / 1900）、进度条永远 100%、或百分比渠道变成了绝对数字 |
| 风险等级 | 中 |
| 对应 Commit | `23793a3`（本轮） |

## 7. 凭据优先级：新扫码的账号要压过旧文件（#240）

| 字段 | 内容 |
|---|---|
| Issue | #240 |
| 功能 | 同一账号有多份凭据来源时的选择 |
| 自动化结果 | `tests/credential-source-current.test.ts`、`pool-availability.test.ts` 等通过 |
| 无法验证的原因 | 需要真实登录产生新凭据，并观察实际请求用的是哪一份 |
| 用户操作 | ① 记下当前账号池状态；② 在 WorkBuddy 里重新登录同一账号（产生新 token）；③ 回到账号池刷新；④ 发一条消息并看日志里“served by …” |
| 测试数据 | 一个你自己的 WorkBuddy 账号；不要求提供凭据 |
| 预期结果 | 刷新后账号仍只有一个（不重复），实际服务的是新登录态；旧路径存在也不会被优先选中 |
| 失败表现 | 出现两个同账号、或请求一直用旧 token 失败（401/失效） |
| 风险等级 | 中 |
| 对应 Commit | `60a34c5`、`a8202ea`（前序） |

## 8. 区域设置互不污染 + `Origin: null` 仍被拒绝（#238 相关）

| 字段 | 内容 |
|---|---|
| Issue | #238 #205 #214 #218 #243（仅这两点） |
| 功能 | 国内/国际两套模型选择互不影响；来源信任边界 |
| 自动化结果 | 代码核对：`saveSelection()` 只写本区域键并回读校验；`origin-trust.ts` 无 `Origin: null` 放行。相关路由测试 25 项通过 |
| 无法验证的原因 | 需要真实宿主两个区域都登录；null origin 需要实际构造请求 |
| 用户操作 | ① 国内侧保存一个只启用 1 个模型的列表；② 切到国际侧，保存一个不同的列表；③ 切回国内确认还是第 1 步那份；④ 若你会用 curl：对插件任一写接口加 `-H "Origin: null"` 发一次 |
| 测试数据 | 两个区域的任意模型；curl 用本机地址即可 |
| 预期结果 | 两个区域各自保持；带 `Origin: null` 的写请求返回 403 `origin-not-trusted` |
| 失败表现 | 保存一个区域把另一个也改了；或 `Origin: null` 被放行（成功写入） |
| 风险等级 | 中（安全相关） |
| 对应 Commit | 前序 `8f2a04e` 一系；本轮未改 |

## 9. AutoClaw 同站多账号（#223 多账号部分）

| 字段 | 内容 |
|---|---|
| Issue | #223 |
| 功能 | 同一站点保存并显示多个账号，且只删除选中的那个 |
| 自动化结果 | `tests/autoclaw-accounts.test.ts` 16 项、`autoclaw-routes.test.ts` 4 项通过 |
| 无法验证的原因 | 需要两个真实 AutoClaw 账号（或同一账号重登 + 另一个账号）在真实卡片上操作 |
| 用户操作 | ① 用账号 A 登录 AutoClaw 卡片；② 用账号 B 再登录一次；③ 看卡片是否出现两行；④ 删除 B，确认 A 还在；⑤ 重启宿主确认 A 仍可用 |
| 测试数据 | 两个 AutoClaw 账号；若只有一个，可跳过本项 |
| 预期结果 | 两行、可分别删除；删除 B 不影响 A；同一账号重复登录只会更新那一行 |
| 失败表现 | 第二次登录把第一个账号顶掉、删除一个把整站清空、或出现重复行 |
| 风险等级 | 中 |
| 对应 Commit | `6929b6d` + `3b9aab5`（前序） |

## 10. 自动化“执行指定任务”（#222）

### 真实档案实测（2026-12-05，HTTP 直调，1 个 WorkBuddy 账号）

| 步骤 | 结果 |
|---|---|
| 只跑「签到」 | ✅ `POST /dsh-xdpool/automation/run {"job":"checkin"}` → `started:true`；1 秒完成，`jobs.checkin` 由 0 变 `ok:1`，`lastFiredHour=2026-12-05T17`；`jobs.report` 计数保持 0（没有跑别的任务） |
| 同小时再点一次 | ✅ 没有重复上游调用（`lastRunAtMs` 未变，仍为第一次的时间）；⚠️ 但接口当时返回 `started:true`，卡片会闪「已开始」——已修（见下） |
| force 重跑 | ✅ `{"job":"checkin","force":true}` → `started:true`，`lastRunAtMs` 前移，确认重跑 |

**修复**（`scheduler.startRun`）：单任务在「本小时已执行」且未 force 时直接返回 `false`，不再谎报 started；卡片文案改为「已有一次执行正在进行，或本小时已执行过 —— 未重复执行」。`tests/scheduler.test.ts` 57 项全过。

**UI 已恢复**（`d8ce4d0`）：卡片「积分自动化」块内新增 6 行任务（每日签到 / 活跃上报 / 任务奖励 / 连登奖励 / 猫猫旅行 / 停机补偿），每行显示今日结果 chip、计划小时、上次执行时间，并有「立即运行」「强制重跑」两个按钮；底部保留「立即执行全部任务」整轮入口。真机核对过请求体：普通运行为 `{"job":"checkin"}`（不带 force），强制重跑为 `{"job":"report","force":true}`；本小时已执行时接口返回 `started:false` 且卡片显示「已有一次执行正在进行，或本小时已执行过 —— 未重复执行」，不会被当成成功启动。窄窗实测（700px）：所有行 `scrollWidth == clientWidth`，页面无横向溢出。

| 字段 | 内容 |
|---|---|
| Issue | #222 |
| 功能 | 卡片上按任务执行 + 强制重跑 |
| 自动化结果 | `tests/scheduler.test.ts` 新增 4 项通过（只跑指定任务、force 重跑、`all` 整轮、在跑时拒绝） |
| 无法验证的原因 | 需要真实账号与真实上游调用 |
| 用户操作 | ① 在自动化面板只点“签到”那一行；② 观察日志/收益只出现签到相关调用；③ 同一小时内再点一次，确认没有重复调用；④ 打开 force 再点一次，确认确实重跑 |
| 测试数据 | 任一已登录 WorkBuddy 账号 |
| 预期结果 | 只执行所选任务；无 force 的重复点击不重跑；force 会重跑；任务结果写入当日收益 |
| 失败表现 | 点签到却跑了全部任务、或第二次点击没有任何效果且日志也没有提示 |
| 风险等级 | 中 |
| 对应 Commit | `8f2a04e`（前序） |

## 11. 状态卡在真实账号数下的耗时（#220）

| 字段 | 内容 |
|---|---|
| Issue | #220 |
| 功能 | 账号池卡片刷新耗时 |
| 自动化结果 | `tests/web-status-concurrency.test.ts` 5 项：8 个账号并发但不超过上限、文档保序、limit=0 不死锁 |
| 无法验证的原因 | 需要真实账号数与真实上游延迟；issue 报告的 12.6 秒未复现 |
| 用户操作 | ① 账号数 ≥ 6 时打开账号池；② 观察从打开到余额全部出现的时间；③ 对比“刷新”一次 |
| 测试数据 | 你现有的账号；越多越能说明问题 |
| 预期结果 | 明显快于“账号数 × 2 次往返”的串行耗时；列表顺序不因完成先后跳动 |
| 失败表现 | 仍然要等十几秒、账号顺序反复变动、或个别账号一直显示“…” |
| 风险等级 | 低 |
| 对应 Commit | `07e90e9`（前序） |

---

## 不需要你测试的项

- `#239 requestImageBudgetCount`：**已实测确认宿主 0.2.x 会读这个字段**（0.1.5 不读，之前的“无此契约”结论只对那条线成立）。插件已补齐，无需你操作。
- `#244` 国际站、`#223` 的 HTTP 续期、`#236` reduced-motion、`#227` 的布局：目前缺端点或设计源，已在分叉文档说明，**无需**你操作。

---

## 图片链路（2026-12-05 实测定论）

一句话：**池通道（WorkBuddy 国内版）的图片从“被判定不支持”到“真正读图”，一共是三个独立缺陷叠在一起**，三个都已修复。

| 序 | 现象 | 根因 | 修复 |
|---|---|---|---|
| ① | 发图被拦：“当前模型不支持图片” | 启动时先注册适配器、后扫描账号，`buildModels()` 在 0 账号时返回空；账号扫描完成后没有重建快照，宿主 `resolveModelInfo` 一直按纯文本回答 | 账号扫描回调里 `invalidateCatalog()` 重建并重新提交四条池路由（`2da98b6`） |
| ② | 仍被拦（自检显示 `catalogImages=false`） | 设置里存着 `imageModelIds: []`。卡片保存时无条件写这个数组，“没动过图片开关”和“全部关闭”无法区分，空数组被当成“全部关掉” | 设置边界把空数组归一化为“跟随上游”；卡片草稿同样理解（`e30abb1`） |
| ③ | 通过校验后报 `INVALID_ATTACHMENT_REF: Image request maxImageBytes must be a positive integer.` | 宿主 0.2.x 用 `floor(maxRequestImageBytes / requestImageBudgetCount / 4) * 3` 算每图预算，插件没给 `requestImageBudgetCount` → `NaN` | 补 `requestImageBudgetCount: 8` 与 `maxImageBytes: 1 MiB`，并加复刻宿主公式的回归测试（`9eb9ab1`） |

**自检日志**（`.xdpool/startup.log`，每次启动写两行）现在应长这样：

```
capability probe [after-scan]  accounts=1 catalogRows=21 catalogImages=true adapterList=["text","image"] resolved=["text","image"]
capability probe [after-seed]  accounts=1 catalogRows=34 catalogImages=true adapterList=["text","image"] resolved=["text","image"]
```

三处不一致时这条日志会先于用户报错指出是哪一层：`catalogImages` 是插件目录、`adapterList` 是适配器发布给宿主的快照、`resolved` 是宿主图片校验实际读到的那一份。

**残留语义**：空的 `imageModelIds` 现在一律视为“跟随上游”，“显式全关”暂时不可表达（卡片无法区分两种意图）。要做真正的“全关”开关，需要给选择项加一个显式的 touched 标记，已记入 `DEFERRED_AND_FORKED.md`。

---

## 孤儿锁（2026-12-05 实测发现并修复）

**现象**：账本修复完成后，插件 CLI 的 `accounts` 命令持续报
`Account store is locked; preserve it and inspect the lock owner before recovery`，
而 `.xdpool/accounts.json.lock` 是一个 0 字节、无任何进程持有的残留文件。用 .NET 独占打开 + 改名两步验证确认：**没有进程持有它，但插件永久拒绝写入**。

**根因**：`withAccountStoreTransaction()` 对“任何已存在的锁”都 fail-closed，且按设计“不按年龄抢锁”。一旦进程在 `open(lock,'wx')` 与 `finally` 的 unlink 之间崩溃（或旧版本遗留），账本从此不可写——连插件自己的修复路径也过不去。

**修复**（`3098b77`）：

1. 加锁时把 owner（`pid` / `host` / `startedAt`）写进锁文件；
2. 等待超时后只在**记录的主机相同、且该 PID 已确定不存在**（`process.kill(pid,0)` 得到 `ESRCH`）时回收一次；
3. 活进程、别的机器、或没有 owner 记录的锁仍然 fail-closed，错误信息会打印锁文件路径与记录到的 owner；
4. 新增 `dsh-xdpool unlock` 命令作为兜底：先打印 owner，再删除锁；不会删除当前进程自己的锁。

**自动化**：`tests/account-store-lock-recovery.test.ts` 4 项（死 owner 回收、活 owner 保留、无 owner 保留、持锁期间写入 owner 记录），全量 **176 文件 / 1849 项通过**。

---

## 路由前缀（2026-12-05 实测发现并修复：/plugins/ 被宿主占用）

**现象**：用户在设置里找不到「XD Pool 卡片」、设置里的「重新检测账号」没反应。用无头浏览器登录真实 Web 界面确认：**设置 → XD Pool 一直存在**（设置导航最后一项、左侧栏也有同名入口）。但卡片界面出现「池状态不可用：HTTP 404」「读取扫码渠道失败：HTTP 404」。

**根因**：宿主 0.2.x 把 **`/plugins/` 前缀整体让给了客户端资源服务**（`/plugins/??@scope/pkg/client.js`），该服务先于插件路由应答：未知资源路径返回无 body 的 404，非 GET 一律 `405 Allow: GET, HEAD`。插件把 72 条路由都注册在 `/plugins/dsh-xdpool/...` 下，在 0.2.3 上**全部不可达**——而注册本身成功，日志还写着 `routes ... ok`，毫无报错。

**实测对照**（0.2.3-alpha.3、已认证会话）：

```
GET  /plugins/dsh-xdpool/status           -> 404（资源服务）
POST /plugins/dsh-xdpool/accounts/rescan  -> 405 Allow: GET, HEAD
GET  /dsh-prompt-optimizer/optimize       -> 405（来自 handler，说明此类前缀才能挂路由）
```

**修复**（`dfc03bc`）：72 条路由常量全部改到插件独立前缀 `/dsh-xdpool/…`（宿主自家插件用的就是这种顶层前缀）；渠道页的本地刷新按钮改名「刷新余额」并加提示，与设置卡片的真重扫区分；manifest 去掉已改名的 `dsh-client-ui-settings-plugins`；新增 `tests/route-prefix.test.ts` 锁死（常量必须以 `/dsh-xdpool/` 开头、代码中不得再出现 `/plugins/dsh-xdpool`、manifest 不得引用已改名包）。

**验证**（重启后、认证会话）：

```
GET  /dsh-xdpool/status           -> 200，account 与模型齐全
POST /dsh-xdpool/accounts/rescan  -> 200 {"accounts":1}
POST /dsh-xdpool/models/refresh   -> 200 cn=34 模型 live
```

无头浏览器复核：账号池显示 **2 总数 / 2 已连**（CodeArts 1 + WorkBuddy 国内版 1），404 横幅全部消失。卡片的「重新检测账号」现在真正触发服务端重扫。

**说明**：中途某次截图显示「0 账号」是页面切换的中间态（路由修复后接口恢复、数据未受影响）；账号文件 `accounts.json` 始终有 1 个 WorkBuddy 账号，`channel-pack/state.json` 有 CodeArts 与 buddy 各 1。

## 账号区块停产（2026-12-05 补充，1276461）

上一节修好路由后用户仍看不到「重新检测账号」。原因不是按钮文案，而是**整块插件池账号区从未渲染**：`PoolCard` 用自身的 `selectedChannel` state 做开关，而这个 state 没有任何写入路径（中栏没有 onSelect 回传），永远为空串 → `showPoolAccounts` 恒为 false → `regionCards` 恒为 undefined。3.0 重做时这块连同账号卡一起消失，属于同一处改动的连带损失。

修复：`regionCards` 改成按「中栏实际选中渠道」渲染的回调，由 `ChannelPoolSection` 用自身的 `chosen` 调用；region 映射移进回调，只产出匹配区域且该区域有账号时的卡片。

真实界面复核（无头 CDP，设置 → XD Pool → 账号池 → WorkBuddy 国内版）：标题「国内版 · 1」右侧出现「重新检测账号」，账号卡（Chillpaw / 当前使用 / 4,263 合计）、账号 1、模型 26/26、剩余积分 4263.95 均正常；渠道分区的「刷新余额 / 全部领取」保持不变。

### 真实档案实测（2026-12-05，认证会话直测）

| 请求 | 耗时 | 说明 |
|---|---|---|
| `GET /dsh-xdpool/status?region=cn`（1 个账号，含积分） | 883 / 530 / 558 ms（三次） | 时间几乎全在账号探测的上游往返上 |
| `GET /dsh-xdpool/status?region=global`（0 个账号） | 4 / 5 ms | 空池基线 |
| `GET /dsh-xdpool/channels`（24 家渠道） | 7 / 9 ms | 列表来自缓存，无扇出 |

**结论**：本机只有 1 个 WorkBuddy 账号，无法复现 issue 的 12.6 秒（那需要 ≥6 个账号）；单账号一次刷新的成本就是一次上游往返。并发与保序由 `tests/web-status-concurrency.test.ts` 5 项锁定（8 账号并发不超过上限、文档保序、limit=0 不死锁）。TTL 缓存按分叉文档不做。

**重启后复测（2026-12-05 17:19）**：同一小时、空闲状态下再点「签到」→ `started:false`，`lastRunAtMs` 不变（没有重复上游调用）；紧接着 `force:true` → `started:true`，`lastRunAtMs` 前移（确实重跑）；两次运行重叠时接口返回 `started:false`（拒绝重叠，行为正确）；单独跑 `report` 时 `checkin` 的 `lastRunAtMs` 保持不变（只跑指定任务）。#222 真机验收完成。
