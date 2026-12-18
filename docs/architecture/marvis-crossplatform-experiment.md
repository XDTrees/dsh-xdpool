# Marvis 跨平台兼容性实验分支交付说明

**分支**：`marvis-crossplatform`
**基线**：`origin/main` @ `71c02558b07210cf050bba655a257cfb52c053dc`（dsh-xdpool 3.4.4）
**时间**：2026-12-18
**性质**：实验分支；未创建 PR、未合并 main、未操作用户手机、未修改 XDPool 正式版本之外的仓库。

---

## 1. 本轮目标与结论

把 Marvis 渠道的**认证后端选择**从"Windows 原生 SDK 或随机占位"扩展为跨平台的三后端模型：

- `native`：官方 Windows Beacon SDK（保留原有 DLL/NAPI 能力）；
- `external`：运维方提供的外部签名服务 `MARVIS_USKEY_URL`（Windows/Linux/macOS/Android 通用）；
- `local`：原有的显式实验性随机占位票（不推荐，仍可能被 4100404 拒绝）。

`auto` 的顺序是 **native → external → 失败闭合**，既不会在原生不可用时悄悄发随机票，也不会在失败后换一种出票方式重试。Android 登录/续期/额度链路不需要 Windows 组件；真实模型调用需要一个**获授权的外部签名服务**，本实验包不内置、不伪造。

**未在本轮完成**：真实 Android 真机、真实上游、真实外部签名服务的端到端验收。本轮所有测试均为离线/本机运行时测试；真实上游成功与否必须由实机验收确认，不能由本地出票成功推断。

---

## 2. 代码变更

### 2.1 新增模块

| 文件 | 作用 |
|---|---|
| `src/marvis-platform.ts` | 跨平台事实集中层：Windows/Android 检测、原生后端可用性、外部签名配置、设备 guid 覆盖、平台摘要。 |
| `src/marvis-uskkey-backends.ts` | 后端选择与外部签名客户端：`auto/native/external/local` 选择、`MARVIS_USKEY_URL` POST 协议、失败闭合、URL 脱敏。 |

### 2.2 主要修改

- `src/marvis-protocol.ts`
  - `MarvisUskeyMode` 扩展为 `auto | native | local | external`；
  - 新增异步出票入口 `marvisUskeyTicketAsync`、`marvisExtAsync`、`chatHeadersAsync`；
  - 聊天路径改用异步头部构造，外部签名服务可用；
  - `auto` 优先 native，原生不可用时使用 `MARVIS_USKEY_URL`，否则中止；
  - 顶层 `node:child_process` 改为函数内懒加载；非 Windows 不加载、不扫描原生组件；
  - 协议默认值对齐 2026-12-18 参考实现：`reqScene=0`、`osVersion=Windows-10-10.0.26200`、`clientVersion=1.60.3800.870`、`clientPlatformVersion=1.60.3800.92`、不再发送 `Marvis-Model-Level`；全部可用环境变量覆盖；
  - 原生 SDK 默认版本更新为 `1.60.3800.92`；旧客户端可用 `MARVIS_APP_VERSION=1.60.3400.35` 覆盖；
  - 支持文件回退：`~/.dsh/.xdpool/marvis-uskey-url.txt`（环境变量优先）。
- `src/marvis-device.ts`
  - `node:child_process` 懒加载；非 Windows 不加载；
  - 支持 `MARVIS_DEVICE_GUID`（32 hex）显式覆盖；否则保持"注册表 svid → host/user 派生"的既有行为。
- `src/marvis-login.ts`
  - `isAndroidRuntime` 移到平台层并保持兼容导出；
  - 桌面浏览器发现改为动态导入；Android 路径完全不加载 `default-browser` / `child_process`；
  - `taskkill` 仅在 Windows 执行；非 Windows 用 `child.kill()`。
- `src/marvis-upstream.ts`
  - 聊天请求使用 `chatHeadersAsync`；
  - 4100404 归因增加 `external` 来源。
- `src/index.ts` / `src/client/ChannelPoolSection.tsx` / `src/client/locales.ts`
  - 配置和卡片新增 `external` 模式（一个下拉选项，不做 UI 重构）。
- 测试与脚本
  - `tests/marvis-crossplatform-backends.test.ts`（新增，12 项）
  - `tests/marvis-android-node-compat.test.ts`（新增，6 项）
  - `tests/marvis-android-login.test.ts`（新增微信系统浏览器/回调用例）
  - `tests/marvis-uskkey-modes.test.ts`（模式清单与配置断言更新）
  - `scripts/marvis-android-compat.mjs`（真机运行时的离线兼容探针）

### 2.3 行为矩阵

| 模式 | 原生可用 | 外部签名 | 行为 |
|---|---|---|---|
| `auto` | 是 | 任意 | 原生现签 |
| `auto` | 否 | 已配置 | 外部签名服务现签 |
| `auto` | 否 | 未配置 | 发出前中止，明确诊断 |
| `native` | 是 | 任意 | 原生现签 |
| `native` | 否 | 任意 | 中止，绝不随机票 |
| `external` | 任意 | 已配置 | 外部现签 |
| `external` | 任意 | 未配置 | 中止并提示配置 |
| `local` | 任意 | 任意 | 显式随机占位（实验性） |

---

## 3. 验证结果

### 3.1 本机离线验证（Windows，Node v26）

| 项 | 结果 |
|---|---|
| `tsc -p tsconfig.json --noEmit` | **通过** |
| `tsc -p tsconfig.client.json --noEmit` | **通过** |
| `tsdown` 构建 | **通过**（`lib/index.js` 1.83 MB，`lib/index.d.ts` 243.96 kB） |
| 全量测试 | **271 个测试文件 / 2689 通过 / 2 跳过 / 0 失败** |
| Marvis 专项 | **127 项通过**（含新增外部后端隔离 12 项、Android 兼容 6 项、微信系统浏览器/回调用例） |
| Android 兼容探针（本机模拟 `ANDROID_ROOT`/`ANDROID_DATA`） | **通过**：Node API、AES/MD5/SHA-256、`fetch`、`AbortSignal.timeout`、构建产物存在、`lib/index.js` 88 个导出可加载 |

说明：本机为 Windows x64 / Node v26，不是 Android ARM64。`ANDROID_ROOT` 仅用于触发平台分支，**不能替代真机 ARM64 验证**。前序报告已在 ARM64 真机 DSH-Go 1.8.1 guest Node 24.22.1 内验证通用 Node/crypto/fetch/子进程能力；本包只使用这些已确认的能力。

### 3.2 未执行（必须实机验收）

- 真实 Android ARM64 上的 DSH-Go 插件安装与加载；
- Android 微信/QQ 系统浏览器授权 + 回调兑换；
- 真实登录态续期；
- 真实外部签名服务；
- 真实 `/v1/chat/completions` 普通对话与工具调用。

**离线测试通过 ≠ 真实上游调用成功。** 本报告不会把本地出票、单测或模拟平台标记为上游可用。

### 3.3 真实上游验证建议

若已有**获授权**的外部签名服务（例如运维方自建的 `MARVIS_USKEY_URL` 签名端），按第 4 节配置后做最小化验证：

1. 先发一条普通对话（如「请只回复：ok」）；
2. 成功后再发一条带 `get_weather` 工具的请求；
3. 记录 HTTP 状态、`finish_reason`、`tool_calls` 与错误体；
4. 不要在失败后连续重试，不要换账号/换签名方式规避上游限制。

---

## 4. 测试产物与 DSH-Go 安装

**产物**：`artifacts/dsh-xdpool-3.4.4-marvis-crossplatform.tgz`
**大小**：8,021,224 bytes
**SHA-256**：`965edc2591a891142207207dc05ed3aabaff3f1878899735c3f1afa3bef7c49e`

> 产物由 `npm pack --ignore-scripts` 生成，包含 `lib/`、`vendor/`、`cordis.patch.yml`、`scripts/marvis-android-compat.mjs` 与元数据；不包含 `src/`、测试与设计稿。

### 4.1 安装（DSH-Go Android）

1. 把 tgz 传到手机可访问目录。
2. 在 DSH-Go 终端里确认当前 profile：
   ```sh
   ls ~/.dsh/profiles
   ```
3. 安装到实际 profile（把 `<profile>` 换成上一步看到的目录名）：
   ```sh
   dsh plugin --profile <profile> add /path/to/dsh-xdpool-3.4.4-marvis-crossplatform.tgz
   ```
4. 重启 DSH-Go 引擎（或在插件面板重载），确认插件列表出现 `dsh-xdpool`。
5. 在插件目录运行离线探针：
   ```sh
   cd ~/.dsh/profiles/<profile>/node_modules/dsh-xdpool
   node scripts/marvis-android-compat.mjs
   ```
   期望 `ok: true`、`arch: arm64`、`index module loads: true`。

### 4.2 外部签名服务配置

二选一（环境变量优先）：

```sh
export MARVIS_USKEY_URL=http://127.0.0.1:4617/uskey
```

或写入文件：

```sh
mkdir -p ~/.dsh/.xdpool
printf '%s\n' 'http://127.0.0.1:4617/uskey' > ~/.dsh/.xdpool/marvis-uskey-url.txt
```

签名服务需由运维方提供并获授权；本实验包**不内置**任何签名算法、DLL、qimei 生成或设备身份伪造逻辑。没有签名服务时，Android 上的 `auto/native/external` 聊天会在发出前失败闭合（登录/续期/额度仍可用）。

### 4.3 实机验收清单

- [ ] 安装后 DSH-Go 插件列表出现 `dsh-xdpool`，引擎无启动错误。
- [ ] `scripts/marvis-android-compat.mjs` 输出 `ok: true`。
- [ ] 打开「账号池 → 腾讯 Marvis」，平台/后端状态显示 Android 与非 Windows 原生不可用。
- [ ] QQ 登录：系统浏览器授权 → 复制回调地址 → 粘贴 → 账号出现。
- [ ] 微信登录：系统浏览器打开微信扫码页（`appid=wxb650708317d56f88`，`login_type=WX`）→ 粘贴回调 → 账号出现。
- [ ] 回调只可提交一次；过期/不匹配 state 被拒绝（重启后需重新发起）。
- [ ] 登录态过期后能通过续期恢复，或明确提示重新登录。
- [ ] 配置外部签名服务后，`auto`/`external` 模式能发出聊天；未配置时明确中止。
- [ ] 普通对话返回 200；带工具调用返回 `finish_reason=tool_calls` 且参数正确。
- [ ] 失败时记录完整错误（HTTP 状态、业务码、模式、来源），不连续重试。
- [ ] Windows 桌面 profile 安装同一 tgz，原生模式仍可用（可选回归项）；旧客户端如初始化失败，设 `MARVIS_APP_VERSION=1.60.3400.35` 后重试。

### 4.4 回滚

实验包与正式版同版本号 `3.4.4`，安装前请备份 profile 的 `package.json`、`cordis.patch.yml` 与现有 `dsh-xdpool` 目录。回滚时恢复备份并重启 DSH-Go。

---

## 5. 剩余风险与边界

1. **无内置授权签名后端**：Android 本地真实模型调用仍取决于运维方是否提供 `MARVIS_USKEY_URL` 签名服务；本包只提供接入能力与失败闭合。
2. **真实上游未验证**：本轮没有任何真实 `/v1` 请求；不能声称 Android/Windows 上游成功。
3. **协议默认值变化**：已对齐 2026-12-18 参考实现；旧 Windows 客户端可能需要 `MARVIS_APP_VERSION` / `MARVIS_CLIENT_PLATFORM_VERSION` 覆盖。
4. **非官方实现风险**：Marvis 第三方接入本身未经腾讯授权；ToS/账号风险与既定调查结论一致，未因本实验改变。
5. **`local` 仍是实验性随机票**：不作为推荐路径，可能被 4100404 拒绝。
6. **构建提示**：`tsdown` 报 `default-browser.ts` 动态导入无效（其他渠道静态导入了同一模块）；不影响构建与功能，未做无关重构。

---

## 6. 关键提交与文件索引

- 基线：`71c02558b07210cf050bba655a257cfb52c053dc`（3.4.4）
- 分支：`marvis-crossplatform`
- 新增：`src/marvis-platform.ts`、`src/marvis-uskkey-backends.ts`、`tests/marvis-crossplatform-backends.test.ts`、`tests/marvis-android-node-compat.test.ts`、`scripts/marvis-android-compat.mjs`
- 修改：`src/marvis-protocol.ts`、`src/marvis-device.ts`、`src/marvis-login.ts`、`src/marvis-upstream.ts`、`src/index.ts`、`src/client/ChannelPoolSection.tsx`、`src/client/locales.ts`、`tests/marvis-android-login.test.ts`、`tests/marvis-uskkey-modes.test.ts`、`lib/*`
- 产物：`artifacts/dsh-xdpool-3.4.4-marvis-crossplatform.tgz`（SHA-256 见 §4）
