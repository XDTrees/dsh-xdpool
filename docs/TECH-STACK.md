# 技术栈与构建

> 这份文档回答：用什么写的、怎么构建、怎么测试、怎么发布、版本号在哪、client bundle 怎么进宿主。

## 1. 语言与运行时

| 项 | 值 | 位置 |
|---|---|---|
| 语言 | TypeScript（宿主）/ TSX（客户端） | `src/**/*.ts`、`src/client/*.tsx` |
| 模块系统 | ESM（`"type": "module"`） | `package.json:25` |
| Node | `^22.19.0 \|\| >=24.0.0` | `package.json:26-29`（engines） |
| DSH 宿主 | `>=0.1.5-rc.1 <0.5.0 \|\| ^0.4.0-rc.1`（含 0.4.0-rc.1） | 同上 |
| 包管理器 | pnpm 11（**无 `packageManager` 字段**，CI 显式指定） | `pnpm-lock.yaml`、`pnpm-workspace.yaml:1-6`、`.npmrc:1-2` |

`.npmrc` 关掉了 `auto-install-peers` 和 `strict-peer-dependencies`：宿主提供的 peer 不能被 pnpm 擅自安装第二份。

## 2. 依赖

### devDependencies（22 个，`package.json:80-103`）

| 类别 | 包 | 用途 |
|---|---|---|
| 核心 | `@deepseek-ai/cordis` 4.0.2、`@deepseek-ai/schemastery` 3.18.2 | 插件框架、配置 schema |
| 宿主客户端契约 | `dsh-client-locale`、`dsh-client-runtime`、`dsh-client-ui-primitives`、`dsh-client-ui-settings-plugins`、`dsh-client-ui-slots`（0.1.5-rc.2） | 客户端 bundle 的类型与注入契约 |
| 宿主服务契约 | `dsh-credentials`、`dsh-host-webserver`、`dsh-launch-environment`、`dsh-llm`、`dsh-llm-pi-ai`、`dsh-settings`（0.1.5-rc.2） | 宿主注入服务的类型与本地解析 |
| AI 上游 | `@earendil-works/pi-ai` 0.85.1 | pi-ai 代际对齐参考（ESM-only） |
| 类型 | `@types/node` ^26.4.1、`@types/react` ~18.3.31、`@types/react-dom` ~18.3.0 | 类型声明 |
| UI 运行时 | `react` ^18.2.0 | 客户端组件（**没有 react-dom 本体**，只有类型，靠宿主提供） |
| 工具链 | `tsdown` ^0.23.0、`typescript` ^7.0.2、`vite` 8.3.0、`vitest` ^5.0.0 | 构建与测试 |

### peerDependencies（7 个，全部 optional）

`@deepseek-ai/cordis`、`dsh-llm`、`dsh-llm-pi-ai`、`dsh-credentials`、`dsh-settings`、`schemastery`、`@earendil-works/pi-ai`（`package.json:104-135`）。

**全部由宿主在运行时提供**，插件不打包它们。原因：
- 打包后的宿主把依赖放在 `app.asar`，普通 Node 探测不到，`scripts/link-host-peers.mjs` 用 `import.meta.resolve`（而非 `require.resolve`，pi-ai 是 ESM-only）把宿主树里的 peer symlink 进来；
- 两份 pi-ai 会在 adapter 接缝抛 `Cannot read properties of undefined (reading 'length')`（#208），所以宁可 optional 也不让 pnpm 装第二份。

### scripts（`package.json:57-64`）

| 命令 | 做什么 |
|---|---|
| `build` | `tsdown` |
| `prepublishOnly` | `tsdown`（publish 前自动构建） |
| `test` | `vitest run` |
| `typecheck` | `tsc -p tsconfig.json --noEmit`（宿主侧） |
| `typecheck:client` | `tsc -p tsconfig.client.json --noEmit`（客户端，CI 中已知有 exactOptionalPropertyTypes 报红，`ci.yml:64-74` continue-on-error） |
| `probe` | `node scripts/probe-channels.mjs`（渠道登录页可达性实测） |

## 3. 构建（tsdown.config.ts）

三个 entry，产出 `lib/` 下 4 个文件（全部随仓库提交，安装时不需要构建）：

| entry | 输出 | 格式 | 说明 |
|---|---|---|---|
| `src/index.ts` | `lib/index.js` + `lib/index.d.ts` | ESM / node / node22 | 宿主入口，唯一发布类型的产物（`tsdown.config.ts:23-35`） |
| `src/bin.ts` | `lib/bin.js` | ESM / node / node22 | CLI；`neverBundle` 了 pi-ai / dsh-llm / dsh-llm-pi-ai（`:37-58`） |
| `src/client/index.tsx` | `lib/client.js` | **CJS** / neutral | 浏览器 bundle，`comments:false`（源码 160KB 注释不进产物），包成 `window.__ModuleLoader__.load({ id:'dsh-xdpool', factory })`（`:72-84`） |

client 的 `neverBundle`（`tsdown.config.ts:10-19`）共 8 项，由宿主 `window.__ModuleLoader__` 注入：`react`、`react/jsx-runtime`、`@deepseek-ai/cordis`、`dsh-client-runtime/client`、`dsh-client-ui-slots`、`dsh-client-locale/client`、`dsh-client-ui-settings-plugins/client`、`dsh-client-ui-primitives`。

**两个坑**：
1. `react-dom` 不在 `neverBundle` 里，但 `src/client/CreditDot.tsx:34` 用了 `createPortal from 'react-dom'`；产物里有 `require("react-dom")`，靠宿主运行时提供。
2. CLI bundle 会把 optional peer 的副作用 import 提到 `bin.js` 顶部，导致任何 CLI 命令在 `main()` 前就 `ERR_MODULE_NOT_FOUND`（`tsdown.config.ts:46-51`、`src/bin.ts:1-12`）。

`package.json` exports（`:35-44`）：`.` → `lib/index.js`；`./client` → `lib/client.js`；另有 `./vendor/channel-pack/pack.js`、`./cordis.patch.yml`、`./package.json`。bin：`dsh-xdpool` → `lib/bin.js`。files 白名单见 `package.json:45-56`。

## 4. 测试

`vitest.config.ts:3-9`：environment `node`，include `tests/**/*.test.ts`，exclude node_modules/dist/lib，**未配 testTimeout**（默认 5000ms，个别测试自己传 timeout）。

实际约 161 个测试文件，归类：

| 类别 | 例子 |
|---|---|
| 渠道/供应商 | `accio-*`、`astudio-*`、`doubao-*`、`codearts-*`、`marvis-*`、`monkeycode-*`、`pack-*` |
| 账号池/故障转移 | `pool-*`、`failover`、`sticky-affinity`、`multi-account`、`channel-usage-*` |
| 聚合/网关 | `aggregate-*`、`gateway-*`、`relay-*`、`models-endpoint-regression` |
| 客户端/UI | `card-shell`、`design-parity`、`style-structure`、`theme-switch`、`*-layout` |
| 构建/契约 | `bundle-contract`、`client-bundle-purity`（断言 client bundle 不含 `require("node:*")`）、`route-contract`、`compatibility-declaration` |
| 积分/预算 | `credit-*`、`context-budget-*`、`reserve-*` |
| 自动化/任务 | `checkin-*`、`automation-schedule`、`task-events` |
| 发布回归 | `release-265/267-regressions` |

**版本同步断言**在 `tests/card-shell.test.ts:30-36`（`POOL_VERSION` 必须等于 `package.json` 的 version）。`src/version.ts:9` 注释指向的 `tests/version-sync.test.ts` 并不存在，是过时注释。

## 5. 运行时加载

### 宿主侧

`package.json:65-79` 的 `dsh` 字段：
- `dsh.bundle.patch = "./cordis.patch.yml"`（`:4-24` 把 `llm-xdpool` 插进宿主 bundle）
- `dsh.client.inject` = 5 个宿主客户端包
- `dsh.client.platform = "web"`

`src/index.ts:391` 导出 `name='llm-xdpool'`，`inject=['llm','settings']`（`:393`），`apply(ctx, config)`（`:860`）启动顺序见 ARCHITECTURE.md。

### 客户端

`src/client/index.tsx`：
- `name='dsh-xdpool-client'`（`:94`），`inject=['slots','locale']`（`:106`），刻意只取两条宿主线共有的服务
- `apply`（`:119`）注册：locale（`:122`）、设计样式（`:139`）、pack RPC（`:140`）、设置 section 槽（`:142-156`，order 440）、侧栏行（`:183-209`，order 20）、main 页（`:225-231`，key `xdpool`）、会话编辑器积分点（`:250-255`）；每步 try/catch 降级（`:232-263`）
- `resolveSettingsScope`（`:418-451`）软探测 0.1.7 的 `configForms` 与 0.1.5 的 `settingsScope`

样式由 `src/client/design-style.ts` 合并 6 份 CSS（tokens + detail + responsive + credit-dot + account-card + light-theme），`installDesignCss()`（`:36-51`）幂等插一条 `<style data-plugin-css="dsh-xdpool/design.css">`，避免原先 20 处 style 共 113KB 的卡顿。

## 6. 版本与发布

**版本号手写两处**：`package.json:5` 和 `src/version.ts:14`（`POOL_VERSION`）。后者供浏览器 bundle 用（读不到 package.json），由测试兜底。改版本时两处都要改。

`POOL_VERSION` 消费者：`src/client/PoolCard.tsx:70,1520`、`src/update-check.ts:26,150-165`、`src/update-install.ts:65,203,356`。

**OIDC 发布**（`.github/workflows/release.yml`）：
1. 推 tag `vX.Y.Z` 触发（`:15-18`）；`workflow_dispatch` 默认只构建测试，勾 `publish` 才发
2. permissions `id-token: write` + `contents: write`（`:32-33`），用 npm Trusted Publisher，**无 token / 无 2FA**
3. pnpm 11 + node 24，registry 指向官方，`package-manager-cache:false`（`:56-63`）
4. `pnpm install --frozen-lockfile --config.auto-install-peers=false`（`:73-76`）
5. 校验 tag 版本 == package.json 版本（`:84-96`）
6. 直接调 `./node_modules/.bin/tsdown` 和 `vitest run`（绕过 pnpm 自动 install，`:101-103`）
7. `npm publish --ignore-scripts --access public`（`:107`）
8. GitHub Release 默认不建（bot 作者问题），需 `inputs.create_release`，标题/正文从 CHANGELOG 抽（`:108-147`）

npm 绑定细节在 `.github/workflows/README.md`：Trusted Publisher = `XDTrees/dsh-xdpool`，workflow filename = `release.yml`。

**完整链路**：`release-please.yml`（main push，PAT）→ bump PR 带 `automerge` → `auto-merge.yml`（CI 绿后 squash 合并）→ release-please 打 tag → `release.yml` OIDC 发布。注意 `.release-please-manifest.json:2` 仍写 `2.7.1`（滞后，由 release-please 自管，不必手改）。
