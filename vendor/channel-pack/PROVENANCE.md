# vendor/channel-pack 来源清单（R6d / Step 3 B4b 全量源码化版）

本清单记录当前仓库 `vendor/channel-pack/` 的来源、本地 TS 迁入、构建参数与受管文件摘要。自 Step 3 B4b 起，`pack.js` 完全由本目录受版本管理的 TypeScript 源码（`src/*.ts`）经 `scripts/build-channel-pack.mjs` 构建生成，不再依赖任何文本补丁脚本。

## 当前文件与摘要（SHA-256）

| 文件 | 字节数 | SHA-256 |
| --- | ---: | --- |
| `pack.js` | 3066470 | `4971a246812d02726d9f174a426c5172229f99a57a49ab942884eadb48dd6917` |
| `qoder-auth-wasm.wasm` | 298606 | `6419471effa631519def7797d76d7ede38b9fcfa9a83c2148c8ef5d43355b43d` |
| `NOTICE.md` | 7340 | `9c8cd3aeaf1c9706fc4241ce98e97db49f86a90e0cb29de3687666af5e930436` |
| `LICENSE` | 1081 | `a8f900ad112a64743a0fbf8a567c34d1d421270e75380383891dba97298f2050` |

`scripts/lib/channel-pack-gate.mjs`（构建门禁与 `check:pack`）与 `tests/channel-pack-provenance.test.ts` 都会逐行核对上述四项的 SHA-256（测试另核对字节数）与 `vendor/channel-pack/` 磁盘文件一致。修改 `src/` 后须执行 `pnpm build:pack` 重建 `pack.js` 并同步更新本表 `pack.js` 行的字节数与 SHA-256。

## TS 源码基座来源

- 上游仓库：`https://gitee.com/iJetLi/deepseek-harness-codearts`（`dsh-codearts-auth`，许可证 MIT，见 `LICENSE` 与 `NOTICE.md`）。
- 原 OFM 包 `NOTICE.md` 记录的吸收基线：`hub@345f0a07b22713c0ae189ca7d8b97ec4f64626c6`（2026-10-06）。在 Step 2 B1 之前，shipped `pack.js` 是在该历史包基础上原地叠加本地文本补丁演进而来。
- 本仓库当前 `src/*.ts` 的 **TS 源码基座**为 OFM（`dsh-our-free-model`）**`ofm@8d6db2f8724f59b8d1915f5cfcc49ad8dedbc219`**（短哈希 `ofm@8d6db2f`）的 channel-pack TypeScript 源码树，目录名与内部标识统一为 `channel-pack`，并叠加下节列出的本仓本地 TS 迁入与后续采纳的 `hub` / `ofm` 提交。
- 干净基线构建产物（`ofm@8d6db2f` 源码直接构建）实测为 2,885,226 字节、SHA-256 `5a57a21bdfff1ceaf1b7d1269738db9ad81b8aed3b9adf346645c065004eaebb`，不含任何本地迁移标记；所有 `MIGRATED_MARKERS` 的 bundle 子串在该干净基线中的命中均为 0。

## 后续采纳的上游 commit（在 TS 基座之上）

| 上游 commit | 内容 | 对应 TS 迁移 tag（`[xdpool-migrated: <id>]`） | 许可 / 备注 |
| --- | --- | --- | --- |
| `hub@38387b4` | CodeArts 异常业务码不误报签到成功（严格信封业务码判定） | `codearts-snap-envelope-strict` | 同源上游 MIT 代码树 |
| `hub@6defdf0`（`origin/fix/codearts-error-code`） | CodeArts SSE `error_code` 透传（小改无冲突，审阅后采纳） | `codearts-sse-error-code` | 同源上游 MIT 代码树 |
| `ofm@cf0d658f` | ZCode HTTP 405 `Unsupported client. Please use the official ZCode client.` 纯分类 | `zcode-405-unsupported-client` | 含 `src/zcode-magpie-license.txt`（1,177 B）MIT 许可文本，已同步内嵌到 `NOTICE.md` |
| `ofm@884ff843` | Raccoon 积分接口失败不误显 `0` 余额（严格信封判定，严格字段 non-enumerable 挂载以兼容既有四键对象断言） | `raccoon-credit-envelope-strict` | 同源上游 MIT 代码树 |
| `ofm@6786b235` / `hub@be1ac74` | Raccoon `200109` 账号受限止损（clean-room 按本地已缓存上游契约重写：`code = ACCOUNT_RESTRICTED`，不换号、不刷新、不写冷却、无编造 `retryAfterMs`；普通 401/403 仍刷新重试一次） | `raccoon-200109-policy`、`raccoon-account-policy-200109`、`raccoon-sse-throw-if-error` | `ofm@6786b235` / `hub@be1ac74` 的 pack blob 未在本地缓存且禁懒拉，未联网拉取；按本地缓存的测试契约与相邻 `.after` 文件核对契约后 clean-room 实现。`[200109]` 识别短语参考社区 Magpie，对应 `loomy-magpie-license.txt` MIT 文本已内嵌 `NOTICE.md` |
| `hub@dd297abd`（B2 合并）、`hub@7673488` / `2488d94`（B3 序列化边界） | 队列预算 / 超时行为合并、TRAE 半截 reasoning 与历史图序列化边界 | 见对应模块源码 tag（`channel-pack-b2-guards.test.ts`、`channel-pack-b3-guards.test.ts` 守护） | 同源上游 MIT 代码树 |

已评估但未采纳（留 Step 4 / B5 专项或用户明确暂缓）：

- ZCode 空确认三件套 `0388f8c6` / `5e623802` / `9e6a370d`：非基座 `ofm@8d6db2f` 祖先，shipped 对应符号计数全 0，依赖 `consumeAnthropicSse` 不具备的 `onPayload` / `allowJsonResponse`，并反转现有 `<3s` 秒回空换号与 UTC+8 冷却策略。
- `hub@bce0444`（WB `11133` 三档分流）：目标 `historyCorruptFailure` 等在本仓 `src` 与旧 shipped 中均不存在，blob 未本地缓存（禁懒拉）。
- `hub@a783d35`（401/403 `WWW-Authenticate` 可行动文案）：只改 `buddy-compensation.ts`（补偿子系统未 vendored 到本仓）。
- 用户明确暂缓：`hub@52a269f`、`ofm` ZCode 4.0 `da71c019`。

## 本地 TS 迁入说明与旧产物替换记录

- **全量源码化**：原 shipped `pack.js` 中 **108** 处本地补丁标记（编号 1–108）及无标记本地补丁（含 `#73` 空正文剔除、`#226` minimax 工具名、`#281-A` 目录 TTL 空串回退，以及额度识别、benefit 分类、`#150` 不发 benefit header、auth 换号、WB `developer→system` 与 `11128` 短语清洗对齐 `src/upstream.ts` `BANNED_SYSTEM_PHRASES`、Codex banner 清洗、国际站网关适配、`#154` 池内兜底选号、无 code 风控识别、`#140` fetch 只捕获一次等散点）已全部迁入 `vendor/channel-pack/src/*.ts`。
- **源码标记约定与门禁**：所有迁入逻辑在源码旁标注 `// [xdpool-migrated: <id>]`，并全部在 `scripts/lib/channel-pack-gate.mjs` 的 `MIGRATED_MARKERS` 中登记（**共 101 条**注册项；`src/` 下源码 tag 实际出现 **187** 处；基线干净构建产物中各 bundle 子串命中为 0）。门禁同时拦截「源码有 tag 但未注册」「注册 tag 在源码中次数不足下限」「bundle 持久子串不足下限」三类漂移。
- **差集核销结论（B4a 闭环，tag `step3-b4a-reconciled`，commit `5f634784c988f69e7f980848dd631bcc6bf062a9`）**：
  - 分桶：B2/B3 已迁 43 项；`B4-01` 11 项（CodeArts）；`B4-02` 8 项（Lane 选择）；`B4-09` 8 项（Raccoon，全部迁回 TS 不转桶 1）；`B4-10` 17 项（Qoder + TRAE `#271` 统一换号与信封归因）；`B4-11` 1 项（`#270`，**唯一真正转桶 1 核销项**：上游基座已覆盖，`codeArtsContentParts` / `imageUrls` 计数为 0，无需补丁）；`B4-16` 14 项；其余 6 个编号中 `{39}`（`bili` 重签头）源码化为 `codearts-resign-headers` 且**默认关闭**（`codeartsResignHeaders === true` 才启用，由 `tests/codearts-resign-headers.test.ts` 守护），`{51,54,56,57,59}`（`qoder-failure-classes`）亦已迁 TS。108 项全部销号，零未解释逻辑缺口。
  - 旧 shipped `pack.js` 相对基线新增的 162 个顶层符号 100% 销号（154 同名进 bundle、4 个 tree-shake 未 re-export、2 个同物异 key、2 个改名实现，未解释 0）；`pack.baseline.js → shipped` 的 138 项仅 shipped 有差异中 135 项为 esbuild `nm:` 模块路径字符串差异，3 项已解释（见 B4 报告）。
- **旧脚本全部退役**：`tools/` 下现存 5 个文本补丁脚本（`buddy-refresh-token-guard`、`buddy-refresh`、`qoder-transport-errors`、`store-selection`、`trae-v3`）已在核对 TS 覆盖且全仓代码与活跃测试零引用后**全部删除**（加上更早退役的 13 个，共 18 个补丁脚本不再存在、不恢复）。所有原测旧 `pack.js` 文本或调用补丁脚本的测试已改为直测 `vendor/channel-pack/src/*.ts` 或新构建产物。
- **首次替换 `pack.js` 记录（Step 3 B4b，快照 tag `step3-b4-snapshot`）**：
  - 替换前（B4b 之前）旧 `vendor/channel-pack/pack.js`：3,156,546 字节，SHA-256 `fd543b2ae7838e639b1bfd94cbaea0de718a82abc0592ba3c1bc59c8f490e892`，含 108 处本地补丁标记。
  - 首次替换命令：`node scripts/build-channel-pack.mjs --force-overwrite-shipped`（执行前已验证无参 `pnpm build:pack` 在旧包仍含本地标记时被护栏拒绝且不改动旧包）。
  - 替换后新 `vendor/channel-pack/pack.js`：**3,019,172 字节**，SHA-256 **`9409c28429602eab6601b1040d7b79a3c148799affc5e9ed421f9dec155afaa7`**，**`[xdpool-local]` 计数为 0**，与 B4a 验收产物 `.tmp/pack.b4.js` 字节完全一致。
  - 后续热修重建备注：上方 L52 为 `step3-b4-snapshot` 首次替换时的历史快照值；当前第 9 行表格摘要对应 **TRAE `Agent` / `Task` 别名解包至唯一宿主 `subagent` 并剥离未声明多余键的热修**（`fix(trae): map Agent/Task alias to unique subagent and strip extra keys`，`pack.js` **3,020,451 字节**，SHA-256 `78fe31d69dc991774ac409d85619c4bdfb4c50e12764ddc0b7b05a00797be8bf`）。
  - 后续热修重建备注（2026-12-30）：TRAE 无唯一顶层 `subagent` 且模型误调原生 `Agent`/`Task` 时不再静默空完成，改为抛出 `INVALID_REQUEST` 可读诊断；重建后 `pack.js` **3,021,637 字节**，SHA-256 `1ef15fb1e8eeb237667eb1fb400f5a53dc213ba41cb773b4eebd3f8450125655`。
  - 后续热修重建备注（2026-12-31）：TRAE B1——`system` 超过 64,000 字符阈值时不再走会被上游整段丢弃的 `raw_rules[0]`，改为按 `opencode-trae-auth` 0.2.114 的 `variablesOf(..., prompt, ...)` 约定把组合后的主提示写入 `render_context.variables.raw_input` / `input`（`query` / `user_input` 保持原始用户提示），同时清空 `raw_rules` 与 `custom_agent_prompt`；重建后 `pack.js` **3,021,962 字节**，SHA-256 `73a404321688d2734d1b985c9b3cfdf3854e24debbf21b9d893a2fa20e5901d5`。
  - 后续热修重建备注（2027-01-02）：修复 Raccoon 循环依赖导致的 `RACCOON_API_BASE` / `RACCOON_PHONE_CIPHER_SECRET` 早于赋值读取 —— 常量抽到零依赖 `raccoon-constants.ts`，`raccoon-product.ts` 改为从它导入，`raccoon.ts` 导入并重导出保持导出面；重建后 `pack.js` **3,022,011 字节**，SHA-256 `795d7b901d063a1d37db3cb974344be2ae3e4173699b5defd3176ae39f709966`。
  - 后续热修重建备注（2027-01-02）：Raccoon 登录修复 —— 扫码迁到 IAM 签发/轮询并识别 `AUTH_QRCODE_INVALID`/`AUTH_QRCODE_EXPIRED`，登录页新增默认「浏览器登录」（`/authorize` + 回环回调 + 换码），补 IAM 业务会话确认与按寿命比例续期，轮询网络/未知状态改为显式 error；重建后 `pack.js` **3,066,470 字节**，SHA-256 `4971a246812d02726d9f174a426c5172229f99a57a49ab942884eadb48dd6917`。

## esbuild 构建参数（与 `scripts/build-channel-pack.mjs` 一致）

- esbuild 版本：**`esbuild@0.24.2`**；内联依赖版本：`jose@6.2.9`、`undici@8.11.2`（构建期 `devDependencies`，被内联进单文件 `pack.js`，运行时无需外部 `jose` / `undici`）；外部依赖：`@deepseek-ai/*` 与 `node:*`。
- 入口：`vendor/channel-pack/src/index.ts`；工作目录 `absWorkingDir` = 仓库根目录。
- `ESBUILD_OPTIONS`：

```js
{
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: ['node22'],
  external: ['@deepseek-ai/*', 'node:*'],
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'warning',
  splitting: false,
}
```

- `banner`（`BUNDLE_BANNER` 四行原样注入）：

```js
// Generated by scripts/build-channel-pack.mjs — do not edit.
// Source: vendor/channel-pack/src (the absorbed free-channel pack; see NOTICE.md).
import { createRequire as __ofmCreateRequire } from 'node:module'
const require = __ofmCreateRequire(import.meta.url)
```

- 安全写入：先写目标同目录 staging 文件（`.<name>.build-<pid>.tmp.js`），门禁通过后再 `renameSync` 原子替换；任何失败均清理 staging，不触碰目标文件。

## 门禁与发布清单（`package.json` `files`）

- `pnpm check:pack`（`node scripts/build-channel-pack.mjs --check`）为**严格复现模式**：
  1. 从 `vendor/channel-pack/src/` 重建到临时 staging 文件，断言与仓库提交的 `vendor/channel-pack/pack.js` **字节完全一致**（`byteIdentical === true`），且产物不含本地旧补丁标记；
  2. `MIGRATED_MARKERS` 全过（101 项）且源码 tag 无未注册项；
  3. `PROVENANCE.md` 四个受管文件 SHA-256 与磁盘文件全部一致；
  4. 封网 `smoke-import` 通过（独立子进程禁 `fetch`、禁定时器、隔离 HOME，验证 9 项导出、`Config({ providers: {} })` 不抛 `TypeError`、`disableOpencode: true` 时恰注册 13 个 provider 且不含 `opencode`）；
  5. 全程只读，不修改仓库 `pack.js`。
- 日常覆盖护栏：`pnpm build:pack` 只在现有 `pack.js` 仍包含旧补丁标记时拒绝无参覆盖（须显式 `--force-overwrite-shipped`）；完成首次替换后（标记数为 0），日常 `pnpm build:pack` 可直接从 `src/` 重建覆盖 `pack.js`，`pnpm build:all`（`tsdown` + `build:pack`）完整跑通。
- `package.json` `files` 包含 `vendor`，排除 `!vendor/channel-pack/PROVENANCE.md`、`!vendor/channel-pack/src` 以及本轮新增的 `!vendor/channel-pack/tsconfig.json`；`vendor/channel-pack/pack.js` 与 `vendor/channel-pack/qoder-auth-wasm.wasm` 保持在发布范围内。

## 许可与 `qoder-auth-wasm.wasm` 分发依据未决注记

- `NOTICE.md` 的 `## Magpie community channel adaptations` 段已用 `~~~text` 代码块完整内嵌 `zcode-magpie-license.txt` 与 `loomy-magpie-license.txt` 两份 MIT 许可全文（因发布清单排除了 `src/` 与本文件，`NOTICE.md` 内嵌全文是随 npm 包分发的合规依据，必须保留）。B4b 没有采纳其他需要新增许可文本的上游改动，故 `NOTICE.md` 本轮字节与 SHA-256 保持不变。
- **`qoder-auth-wasm.wasm` 分发依据未决注记**：`qoder-auth-wasm.wasm`（298,606 字节，SHA-256 `6419471effa631519def7797d76d7ede38b9fcfa9a83c2148c8ef5d43355b43d`）是 Qoder 加密推理所需的预编译 WASM 二进制，沿用自原 vendored 渠道包，不随 `src/` 的 esbuild 构建生成，构建脚本与测试均不修改其字节。其精确的上游 Rust/WASM 编译来源、可复现构建链与再分发授权依据**尚未完全确证（未决项）**，留待后续 Step 4（B5）/ 专项合规核查确认；在确认前维持原包既有分发方式、保持字节与哈希锁定，并在发布前清单中单独复核。
