# dsh-xdpool 文档地图

> 这份文档是给「以后要改这个插件的人（包括 AI）」看的。先在这里找到你要改的东西属于哪一层，
> 再进对应的文档，按里面的文件清单去改 —— 不要靠猜。

## 一句话说清这个程序是什么

dsh-xdpool 是一个跑在 DSH（DeepSeek Harness）里的插件：把 WorkBuddy 国内/国际版的账号池，
以及十几个第三方渠道，变成 DSH 能用的模型 provider；同时提供一个设置面板（账号池、登录通道、
聚合渠道、数据看板、路由、网关、备份）和一套积分自动化。

## 地图

| 文档 | 什么时候看 |
|---|---|
| [TECH-STACK.md](TECH-STACK.md) | 构建、依赖、测试、发布、版本号写在哪、client bundle 怎么注入宿主 |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 系统怎么分层、数据从哪来、请求怎么走、启动顺序、两个池的关系 |
| [API.md](API.md) | 要加/改一个 HTTP 接口，或者要查某个前端请求打到哪里 |
| [FRONTEND.md](FRONTEND.md) | 改设置面板/账号池 UI、主题、样式、文案 |
| [OPERATIONS.md](OPERATIONS.md) | 数据文件在哪、日志在哪、怎么升级回滚、常见故障怎么定位 |
| [MAGPIE-PORT-PLAN.md](MAGPIE-PORT-PLAN.md) | 待办：把 magpie 的路由组/登录引导/浏览器自动化搬过来，分阶段施工图 |

## 最短路径（常见任务 → 去哪改）

| 任务 | 路径 |
|---|---|
| 加一个渠道的登录/额度/模型目录 | `ARCHITECTURE.md` 的「渠道 lane」+ `src/*-routes.ts` / `src/doubao-*.ts`，参考 `API.md` 的渠道路由分组 |
| 加一个设置页按钮 | `FRONTEND.md` 的页面结构 + `API.md` 找对应路由；**UI 必须先改设计稿**（见 `AGENTS.md`） |
| 改自动签到逻辑 | `ARCHITECTURE.md` 的 scheduler 与 task-events；上游调用在 `src/upstream.ts` |
| 排查「模型点了没反应」 | `OPERATIONS.md` 的故障矩阵 + `ARCHITECTURE.md` 的模型链路 |
| 升级/发版 | `TECH-STACK.md` 的版本与 OIDC 发布流程 |
| 加接口 | `API.md` 的路由约定（POST + originTrusted + 明确 id），再补测试与文档 |

## 硬规则（踩过坑的）

1. **界面外观只有一个来源**：`D:\dsh-home\xdpool-design/` 的设计稿，改完跑 `node scripts/extract-design-css.mjs`；不要手改 `src/client/design-css.ts`，不要自造一套布局类名（详见 `../AGENTS.md`）。
2. **`.app` 是三列 grid**：`nav.rail / aside.list / main.main` 三个子元素，多一个就会挤成第四列；`display:contents` 容器的子元素会直接成为 grid item（PR #209 的事故）。
3. **版本号手写两处**：`package.json` 和 `src/version.ts`，由 `tests/card-shell.test.ts` 兜底。
4. **pi-ai 必须与宿主同代**：profile 需要 `pnpm.overrides`，否则切 xdpool 模型第一条就崩（#208，见 `TECH-STACK.md`）。
5. **一键更新必须同步 lockfile**：只写 `package.json` 会被 DSH 启动时装回旧版（3.0.7 修）。
