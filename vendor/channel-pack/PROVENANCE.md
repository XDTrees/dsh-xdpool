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
| `pack.js` | 3056508 | `77ee3e6ad26946c35e293539c6b8aa64d37e30956b1567509a8466cbad7606ae` |
| `qoder-auth-wasm.wasm` | 298606 | `6419471effa631519def7797d76d7ede38b9fcfa9a83c2148c8ef5d43355b43d` |
| `NOTICE.md` | 4385 | `a3cfd53dde32eb54bd4063e2e4889da5c14ab37fb81536c3e8f50a1464ab5141` |
| `LICENSE` | 1081 | `a8f900ad112a64743a0fbf8a567c34d1d421270e75380383891dba97298f2050` |

`tests/channel-pack-provenance.test.ts` 核对以上摘要；渠道包任何变动都必须同时更新本表并经人工验收，不能只改测试。

## 本地补丁

`pack.js` 中带 `[xdpool-local]` 标记的位置共 40 处，均由 `tools/patch-pack-*.mjs` 写入。按用途分组（**应用顺序没有记录，无法从当前检出恢复**）：

| 用途 | 脚本 |
| --- | --- |
| 把池卡片的模型选择接入渠道包，并修正“允许集合/禁用集合”极性 | `patch-pack-lane-selection.mjs`、`patch-pack-lane-polarity.mjs`、`patch-pack-lane-name.mjs` |
| CodeArts 请求约定与错误分类（403、过期状态、续期复用、轮换、客户端标识） | `patch-pack-codearts-403.mjs`、`patch-pack-codearts-detail.mjs`、`patch-pack-codearts-heal.mjs`、`patch-pack-codearts-refresh-reuse.mjs`、`patch-pack-codearts-rotate.mjs`、`patch-pack-codearts-ua.mjs` |
| 权益缺失与 Qoder 嵌套错误的分类文案 | `patch-pack-error-kinds.mjs` |
| TRAE 国内站设备字段兼容 | `patch-pack-trae-device.mjs` |
| TRAE 僵尸会话去重（按 uid/user_id/phone 跳过已被真号接管的旧 cred-* 凭证） | `collectOrphanAccounts` 原地补丁 |
| 系统提示文本的兼容改写 | `patch-pack-codex-banner.mjs` |

每份脚本都是按文本锚点直接改写打包后的 `pack.js`，依赖各自当时的内容位置；上游版本变化后锚点可能不再唯一，**升级渠道包时必须逐个核对，不能盲目重跑**。

## 宿主依赖

`pack.js` 运行时由宿主提供 `@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-credentials`、`@deepseek-ai/cordis`、`@deepseek-ai/schemastery`，不在此目录内。

## 不能照此重建

`NOTICE.md` 描述的 `src/`、`scripts/`、`locale/`、`tsconfig.json`、`package.json` 在当前检出中都不存在，只有 `pack.js`、`qoder-auth-wasm.wasm`、`NOTICE.md` 与 `LICENSE`。因此：

- 无法从本目录重新生成 `pack.js`；
- 替换渠道包必须另获批准，并以匹配的上游源码、同版 WASM 与完整补丁顺序记录为前提；
- 在此之前，本清单加摘要就是渠道包的全部可核实来源。
