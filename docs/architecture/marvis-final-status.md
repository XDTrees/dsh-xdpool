# Marvis 渠道最终技术状态（Windows 优先）

**更新时间**：2026-12-19
**适用对象**：XDPool 主线 Marvis 渠道（腾讯 Marvis TENCENT）
**维护目标**：Windows 桌面宿主（Magpie / DSH Desktop 上的官方 Windows Beacon 组件）
**历史调查**：此前的 Marvis 专项报告保留在原工作区 `docs/architecture/`，作为历史研究资料；本文件是当前实现状态的权威说明。

---

## 1. 当前结论

- **Windows 是 Marvis 渠道的当前维护目标。**
- **唯一支持的模型出票后端是 Windows 官方 Beacon SDK（native）**，通过官方组件按本次请求上下文现签 uskey。
- **Android 独立模型调用暂不支持。** Android/DSH-Go 上的 QQ/微信登录、回调、账号持久化、额度查询继续保留且可用；但独立调用模型所需的 qimei36 获取路径目前没有受支持、获授权的方案。
- **不将 UNVERIFIED 描述为技术上不可能。** 纯 JS 算法在 Android ARM64/Node 24 的本地计算已验证可行；未解决的是 qimei36 的受支持来源、设备身份一致性与授权，而不是算法或 Node 能力。
- **不引入、不分发**未经授权的认证算法、设备身份模拟逻辑或私有二进制。

---

## 2. 已移除的实现

| 项 | 移除原因 |
|---|---|
| `local` uskey 模式（376 字节随机数 base64，504 字符） | 不包含官方签名，上游收紧校验后不可靠；属于未验证的实验性认证路径。 |
| 聊天路径的随机占位/自动回退 | 认证失败必须明确报错，不能静默降级或换一种票重试。 |
| 卡片上的“仅本地生成（实验性）”选项、相关中英文案与提示 | 不再提供已移除的模式。 |
| `local` 模式的错误归因文案与测试断言 | 不再有本地随机票来源；4100404 归因只按原生组件。 |
| 仅 `local` 使用的诊断字段（如 `localTicketLength`） | 随模式移除，减少诊断接口的无效字段。 |

**保留的例外**：登录窗口在拿到 openid 前没有 busInfo，登录页所需的 `Ual-Access-MarvisExt` 仍使用一个随机占位值（`loginPlaceholderUskey()`）。它**只用于登录页**，不参与聊天鉴权，也不会作为聊天出票失败后的回退。

---

## 3. 保留的实现

| 能力 | 状态 | 说明 |
|---|---|---|
| Windows 官方 Beacon SDK 出票（`auto` / `native`） | **保留** | 合法使用条件：用户本机安装/缓存官方 Marvis Windows 客户端组件；按请求 busInfo 现签，不缓存票据。 |
| 原生组件发现、缓存、验签 | 保留 | 不因版本较旧而盲目删除；仅 Windows 加载，非 Windows 不扫描文件系统。 |
| `auto` 默认失败闭合 | 保留 | 原生不可用时在发出请求前抛出明确诊断；不退回随机票，不重试、不换签名方式。 |
| QQ / 微信 OAuth 登录 | 保留 | 浏览器驱动 + 手动粘贴回调（Android/无桌面 Chromium 也走已验证的手动路径）。 |
| 登录态续期、账号持久化、额度查询 | 保留 | 与 uskey 无关的通用能力；Android 已实测登录/额度/重启保留。 |
| 模型目录、旧路由/旧显示名归一 | 保留 | 配置兼容需要，避免旧路由因升级失效。 |
| `MARVIS_NATIVE_DIR` / `MARVIS_APP_VERSION` / `MARVIS_QIMEI36` 等既有环境变量 | 保留 | 均为原生组件/登录配置的真实可选项，不属于已废弃的随机模式。 |

---

## 4. 配置向后兼容

- `marvisUskeyMode` 的旧值 `local` **仍可被配置 schema 读取**，不会导致旧 profile 解析失败。
- 运行时 `normalizeMarvisUskeyMode('local')` 返回 `auto`：原生可用则原生，否则失败闭合；**不再生成随机票**。
- 缺少该键或未知值同样按 `auto` 处理。
- 卡片读取旧 `local` 值时显示 `auto`；下拉框不再提供 `local`。
- 配置兼容测试见 `tests/marvis-config-compat.test.ts` 与 `tests/marvis-uskkey-modes.test.ts`。

---

## 5. 失败行为

- 原生组件不可用：在 `fetch` 之前抛出 `MarvisSignatureError`，文案明确说明平台/组件问题与修复方向。
- 原生 `getUskey` 抛错或返回空票：立即中止，不切换后端、不回退随机票。
- 上游 4100404：按风控拦截处理，不自动重试、不换账号、不换签名方式。
- 登录窗口占位票不是聊天回退路径；聊天路径不会调用它。

---

## 6. 平台状态

| 平台 | 登录/回调/持久化/额度 | 独立模型调用 |
|---|---|---|
| Windows（Desktop / Magpie） | 支持 | **支持**（官方 Windows Beacon native） |
| Android / DSH-Go | 支持（已验证微信登录、额度、重启后账号保留） | **暂不支持**（无受支持 qimei36 获取路径；不采用随机票、P2 纯 JS、P3、Wine、WebSocket 或外部签名服务） |
| 其他非 Windows | 仅通用 HTTP 登录能力按既有代码可用 | 不支持（原生组件仅 Windows） |

说明：Android 独立模型调用是“暂不支持/未验证”，不是“技术上不可能”。若未来腾讯提供受支持且获授权的 qimei36 接口/SDK，或明确授权相应测试资产，可再评估；当前不纳入主线。

---

## 7. 验证记录

- `tsc -p tsconfig.json --noEmit`：通过。
- `tsc -p tsconfig.client.json --noEmit`：通过。
- Marvis 专项测试：**111 项通过**（含配置兼容 3 项、认证模式/原生/签名/登录/续期/首行改写）。
- 全量测试：**270 文件 / 2673 通过 / 2 跳过 / 0 失败**。
- `tsdown` 构建：通过（`lib/index.js`、`lib/index.d.ts` 已随分支更新）。
- 以上均为离线/本地测试；**不代表真实上游调用成功**，也未改变此前 Windows 实测与 Android 实测各自的范围。

---

## 8. 非目标

本轮不研究、不实现、不引入 Android 独立认证、Wine、P3 原生组件、WebSocket、外部签名服务或其他跨平台认证方案；不做全项目 UI 重构。
