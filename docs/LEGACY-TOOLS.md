# 历史工具清单（R8d / F24）

本清单是**只读核对**的结果：列出仓库里带历史机器路径或副作用、容易与当前开发流程混淆的脚本，说明各自做什么、会不会改东西。除渠道包文本补丁脚本 `tools/patch-pack-*.mjs` 已在 Step 3 B4b 全量源码化到 `vendor/channel-pack/src/` 后全部退役删除外，**其余脚本都没有被执行，也没有被删除或归档**；归档需另行申请。

## 仓库根目录的 `_*` 文件

| 文件 | 用途 | 副作用 | 引用情况 |
| --- | --- | --- | --- |
| `_clean-all.mjs` | 按映射表批量改写旧客户端组件的 `className` | **会原地改写旧客户端目录的源码**（写死历史机器路径） | 无 |
| `_extract-app.mjs` | 从旧安装包提取应用壳片段并打印层次 | 只读，但输入指向历史机器目录 | 无 |
| `_map-design.mjs` | 向旧详情页样式文件注入带标记的类名映射 | 会改写旧目录的样式文件 | 无 |
| `_quick-check.cmd` | 旧机器上的类型检查 + 测试 + 构建，满足条件后复制到桌面安装目录 | **会改安装副本**；只在旧机器目录下成立 | 无 |
| `_redo-shell.mjs` | 按标记重写应用壳的返回结构与品牌区 | 会改旧目录的 `shell.tsx` | 无 |
| `_remap-final.mjs` / `_remap.mjs` | 批量替换客户端静态类名 | `_remap.mjs` 发现变化时会逐文件 `git add` 并用固定身份提交 | 无 |
| `_remap-pool.mjs` | 迁移旧 `PoolCard` 的类名 | 写死旧环境路径 | 无 |
| `_restore-shell.mjs` | 用旧产物片段重写页面壳 | 依赖旧目录 | 无 |
| `_rewrite-detail.mjs` / `_rewrite-shell.mjs` | 按字符串锚点重写详情页头部与页面壳 | 依赖闭合锚点，缺失即退出 | 无 |
| `_group-pop.txt`、`_map-design.mjs` 之外的 `_*.txt` | 旧对话框 JSX 草稿、映射表等文本片段 | 无 | 无 |

这些文件全部来自 3.0 之前的一次迁移，当前构建、测试、CI 与文档都不引用它们。其中 `_remap.mjs` 会做 Git 提交，**任何时候都不应作为日常工具运行**。

## `tools/` 与 `scripts/` 下的历史脚本

路径按实际位置标注（`tools/` 与 `scripts/` 混用是历史原因，下面逐个写清）：

| 分组 | 脚本（实际路径） | 副作用 |
| --- | --- | --- |
| 渠道包补丁（历史工具，已全部退役删除） | `tools/patch-pack-*.mjs`（原登记 12 个，退役前共 5 个现存） | **已全部删除，当前 `tools/` 下数量为 0**：所有本地逻辑已迁入 `vendor/channel-pack/src/*.ts` 并在 `MIGRATED_MARKERS` 注册，`pack.js` 由 `scripts/build-channel-pack.mjs` 从 TS 重建，`pnpm check:pack` 做严格字节复现校验 |
| 资产生成（当前流程仍在用） | `tools/make-community-qr.mjs`（需 Pillow）、`scripts/make-rail-icons.mjs`（写入路径写死旧机器目录） | 生成内嵌资源模块 |
| 验证脚本 | `tools/verify-release-body.mjs`、`tools/probe-card-render.mjs` | 只读或只写 `.probe-shell` 临时目录 |
| 豆包历史实验（`tools/doubao-*.mjs`，约 40 个） | 对真实豆包页面做抓取、对话、签到、领取等实验 | **会访问真实账号、可能改变活动状态，并把原始响应写入仓库根目录的 `_doubao-*.json` 文件**；不纳入自动测试 |
| 安装辅助 | `scripts/link-host-peers.mjs` | 用 Windows junction 链接宿主依赖 |
| 探测 | `scripts/probe-channels.mjs` | 只读 HTTP 探测，输出 JSON 报告 |

## 引用核对结果

- `package.json` 的脚本与打包清单、`.github/workflows/*`、`scripts/*`、`docs/*` 均不引用根目录的 `_*` 文件。
- `tools/patch-pack-*.mjs` 已随 B4b 源码化全部退役删除，代码、活跃测试、`package.json` 与 `.github` 工作流均无引用（历史 CHANGELOG / 审计快照中的提及仅为历史记录）；`tools/make-community-qr.mjs` 仍为手工生成二维码资源的工具。
- **人工使用情况无法从仓库内核实**：如果你本机仍在用某个 `_*` 或 `doubao-*.mjs` 脚本，请在归档前告知。

## 建议的处理（均需另行批准）

1. 把根目录的 `_*` 文件移入 `_archive/`（不删除）。
2. 把 `tools/doubao-*.mjs` 实验脚本单独归档，并在 README 标明它们会访问真实账号。
3. `_remap.mjs` 因会做 Git 提交，归档时优先处理。
