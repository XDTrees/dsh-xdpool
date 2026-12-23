# 运维与故障定位

> 这份文档回答：数据在哪、日志在哪、怎么升级回滚、常见现象到哪里查。

## 1. 关键路径

| 项 | 路径 |
|---|---|
| DSH home | 环境变量 `DSH_HOME`（本机 `D:\dsh-home`），缺省 `~/.dsh` |
| 插件数据目录 | `<DSH_HOME>/.xdpool/` |
| 插件启动日志 | `<DSH_HOME>/.xdpool/startup.log`（追加，上限 512KB） |
| 主账号池 | `<DSH_HOME>/.xdpool/accounts.json` |
| 更新前备份 | `<DSH_HOME>/.xdpool/pre-update/<旧版本>-<时间戳>/`（含 `restore.json` + `回退说明.txt`，保留 5 份） |
| 渠道池 | `<DSH_HOME>/channel-pack/state.json`（可由 `DSH_CHANNEL_PACK_STATE_DIR` 覆盖） |
| 宿主 profile | `<DSH_HOME>/profiles/desktop/`（package.json / pnpm-lock.yaml / node_modules） |
| 构建产物 | `<仓库>/lib/{index.js,index.d.ts,bin.js,client.js}` |

完整数据文件清单见 [ARCHITECTURE.md](ARCHITECTURE.md) 第 4 节。

## 2. 启动日志怎么看

`startup.log` 由 `src/diagnostics.ts:recordStartupNote` 写，每行带 ISO 时间戳。健康启动应看到：

```
apply entered host=function settings=undefined/function
both shims ready cn=http://127.0.0.1:<port> global=http://127.0.0.1:<port>; entering registration
providers registered … directory=mounted
routes: webCtx callback entered
routes: doubao ok
routes: channel-usage ok
routes: status family ok
pi-ai generation: aligned at <X>       ← 或 mismatch / unknown
free lane ready rows=N live=true
```

关键信号：

| 日志 | 含义 / 处理 |
|---|---|
| `routes: … FAILED: <原因>` | 该层路由注册失败；对应功能的按钮会 404（见故障矩阵） |
| `pi-ai generation: mismatched` | 插件与宿主 pi-ai 不同代 → 切 xdpool 模型第一条就崩；需在 profile 加 `pnpm.overrides`（见 README 的「π-ai 代际对齐」） |
| `pi-ai generation: unknown` | 只读到一份 pi-ai（宿主可能打进 bundle），插件继续工作但无法自动核对 |
| 只有 `apply entered` 没有 `providers registered` | apply 中途抛错；查宿主日志（Electron / DSH 主进程） |
| `directory REJECTED` | configurable-provider 目录被宿主拒绝；模型可能仍能服务 |

日志里**不写凭据**；`safeMessage()` 会把 JWT 和 token 查询参数打码。

## 3. 升级与回滚

### 正常升级（自动 / 手动）

1. 插件面板「检查更新 → 安装」：下载 tgz → 校验 gzip → 备份数据 → 写 profile 的 `package.json` → **pnpm install 同步 lockfile + node_modules**（`src/update-install.ts`）。
2. 返回 `restartRequired:true` → 必须重启 DSH 才加载新代码（已加载的 node 模块不能热替换）。
3. 版本号显示来自 bundle 里的 `POOL_VERSION` 常量，所以**不重启永远显示旧版本** —— 这不是更新失败，是设计。

### 更新前备份

`pre-update/<版本>-<时间>/` 包含：全部 `.xdpool` 数据文件、宿主 settings 文档、channel-pack 状态目录（跳过 `login-profiles/` 临时目录），以及 `restore.json`（原 spec + 旧版本号 + 时间）。任何一步失败 → 中止更新，`package.json` 不动。

### 手工回滚

1. 关掉 DSH。
2. 打开 `<DSH_HOME>/.xdpool/pre-update/<目标备份>/restore.json`，看 `rollbackSpec` / `previousSpec`。
3. 在 `<DSH_HOME>/profiles/desktop/package.json` 把 `dsh-xdpool` 的 spec 改回去，跑 `pnpm install`（或恢复备份里的整个 profile 快照）。
4. 需要恢复数据：把该备份目录里的文件复制回 `<DSH_HOME>/.xdpool/`（注意先备份当前状态）。

**注意**：一键更新失败时会自动回滚 `package.json`（pnpm 同步失败场景），所以半更新状态不会留存。

## 4. 故障矩阵

| 现象 | 先查 | 常见原因 / 处理 |
|---|---|---|
| 左栏版本号不变 | 有没有重启 DSH | `POOL_VERSION` 是 bundle 常量；重启前不变是正常的 |
| 一键更新后还是旧版 | profile 的 `package.json` + `pnpm-lock.yaml` spec | 两者必须一致；3.0.7 起更新会自动 pnpm 同步，旧版只改 package.json 会被启动时装回旧版 |
| 模型选择器里没有 xdpool | startup.log 的 `providers registered` / `routes: … FAILED` | apply 中断或路由层没注册；看对应 FAILED 行 |
| 按钮点了报 `HTTP 404` | startup.log 的 `routes:` 五条 | 某段注册失败；3.0.7 已做三段隔离，但被隔离的那段功能会 404 |
| 切 xdpool 模型第一条就失败，宿主报 `PI_AI_ERROR … reading 'length'` | startup.log 的 `pi-ai generation` | 插件与宿主 pi-ai 不同代；profile 加 `pnpm.overrides` 钉到宿主版本后重装重启 |
| 账号池页整页错乱（窄列 + 空白） | 客户端版本是否 ≥3.0.7 | `display:contents` 容器里多挂了 grid item；3.0.7 已修（见 FRONTEND.md） |
| 点 WorkBuddy 以外渠道还显示 WorkBuddy 账号卡 | 客户端版本 | 3.0.7 加了 `showPoolAccounts` 门控 |
| 签到失败「登录失效 / 401」 | 该账号的 `expiresAtMs` / `refreshExpiresAtMs` | refresh 也过期 → 在账号池卡片点「重新登录」或「添加账号」重新授权，再点「重新检测账号」 |
| 领取显示「今日已签」但连登不涨 | 是否只做了 checkin、没做 report | 连登需要 activity report；自动化 10:00 的 report 必须成功（scheduler 顺序：report 早于 tasks） |
| 账号表突然空了 | `channel-pack/state.json` 与备份 | 3.0.7 的 pack.js 有空表覆盖保护；若已发生，从 pre-update 备份恢复 |
| 某一渠道登录失败 | 对应 `/dsh-xdpool/<channel>/session` POST 的 `reason` | 路由用 `200 {ok:false,reason}` 表业务失败；看 reason 原文 |
| TRAE CN 模型一直失败，上游 `4011`（界面显示 429） | 这个账号是不是在修复前登录的 | 旧设备形状（16 位 `device_id` / 32 hex `machine_id`）会被 `llm_utils_chat` 拒绝；修复后新登录为 15 位 / 64 hex。旧凭证不会自动登出、也不会原地改绑，**重新登录该账号一次**即可。`4011` 也可能对应账号级风控 `ABNORMAL_ACCOUNT_LIMIT`，与设备形状无关 |
| 更新面板「连不上插件后台」 | `GET /update` 是否 200 | headless profile 没有 webServer，或路由层 404；看 startup.log |

## 5. 快速自检命令（本机）

```bash
# 看启动日志
tail -30 "$DSH_HOME/.xdpool/startup.log"

# 看插件状态（端口从 startup.log 的 shim 端口附近或宿主 GUI 端口取）
curl -s "http://127.0.0.1:<GUI_PORT>/dsh-xdpool/status?region=cn" | head -c 500

# 看 profile 的版本约束
grep '"dsh-xdpool"' "$DSH_HOME/profiles/desktop/package.json"
grep -A1 '^      dsh-xdpool:' "$DSH_HOME/profiles/desktop/pnpm-lock.yaml"

# 实测某个账号签到（accountId 从 status 的 accounts[].id 取）
curl -s -X POST -H 'Content-Type: application/json' \
  -d '{"accountId":"<id>"}' \
  "http://127.0.0.1:<GUI_PORT>/dsh-xdpool/checkin"
```

## 6. 数据安全

- 所有账号凭据存盘时 owner-only 权限（`writeSecretFile`），但 `aggregate.json` 里的第三方 API key 是明文。
- 备份面板走浏览器 IndexedDB（`src/client/backup-history.ts`）。服务端 `src/backup-store.ts` 里的
  `backups/` 实现**没有接线**：`handleBackupsRequest` 未被任何入口注册，`/dsh-xdpool/backups` 实际返回 404。
  两者互不相通，不要以为删掉浏览器数据还能从 Node 侧找回。
- HTTP 路由没有用户认证，只有 `originTrusted` 来源检查，且无 `Origin` 头的请求默认放行 —— **DSH Web 服务仅应在可信本机/代理环境使用，不要暴露到公网**。
