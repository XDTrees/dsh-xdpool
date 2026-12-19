# Git 与 PR 状态审计报告

**结论**　保留 `fix/ui-mode-segmented-control` @ `2ab1164` 建档。该分支的 [#291](https://github.com/XDTrees/dsh-xdpool/pull/291) 已合入主线，文件树完全一致。无需向任何方向再合并，不需要 rebase。按维护者选择，当前工作区保留 3.4.2 的版本文件。

## 完成情况和 Git 状态

北京时间 2026-12-15 00:27–00:31 的快照。工作根目录 `E:/Repositories/dsh-xdpool`，非浅克隆。首次检查有 629 个受跟踪文件，未暂存、暂存和未跟踪均为空。没有 merge、rebase、cherry-pick、revert、sequencer 或 bisect 状态。

[GitHub 仓库](https://github.com/XDTrees/dsh-xdpool) 为 public，`fork=false`，无 parent/source。唯一远端 `origin` 的拉取与推送地址均为 `https://github.com/XDTrees/dsh-xdpool.git`。GitHub 默认分支和远端 HEAD 均指向 main。没有第二个 upstream 远端。渠道包来源和 README 鸣谢的参考项目不构成该仓库的 Git 上游。

| 本地分支（均跟踪 origin 同名分支） | 本地 | 远端 | 本地独有 / 落后 | 处理 |
|---|---|---|---|---|
| main | 0c8547c | 168a964 | 0 / 5 | 3.4.1 可快进到 3.4.3，本轮不动 |
| fix/ui-mode-segmented-control | 2ab1164 | 2ab1164 | 0 / 0 | 当前，#291 已合并 |
| fix/accent-button-contrast-and-phone-gap | af2d90f | af2d90f | 0 / 0 | #286 已合并，后加的补丁与 #291 相同 |
| fix/trae-checkin-prefer-and-quota-sync | 5ab8e4f | 9891524 | 0 / 2 | #289 已合并，9891524 和 0fbf32d 无树差异 |

`git ls-remote --symref origin HEAD 'refs/heads/*'` 返回 49 个分支，和本地 49 个远程跟踪分支对应，另有符号引用 origin/HEAD。含 7 个 dependabot 分支、各版本 release 分支、历史修复和发布自动化分支。原始名称可用 `git branch -rvv` 复查。没有清理旧分支。

## 验证结果和变更

- 检查 `git status --short --branch -uall`、`branch -vv`、`remote -v`、`log --oneline --decorate -15`、`diff`、`diff --cached` 及 Git 操作标记。核对远端后执行关闭 prune 的 fetch。初次受沙箱限制，普通用户重新执行成功。随后仅取五个外部 PR 的 Git 对象（无标签，无新引用，不写 FETCH_HEAD），未检出或运行外部代码。
- fetch 将 origin/main 从 904407d 更新到 [168a964e6040c6ed64ebc2d92a3322819a54637e](https://github.com/XDTrees/dsh-xdpool/commit/168a964e6040c6ed64ebc2d92a3322819a54637e)，获取已有远端标签 dsh-xdpool-v3.4.3。发布机器人分支的远程跟踪引用从 b38ff05 变为 eaea09e，Git 报告远端已改写。没有在本机改写工作分支或推送。
- 本地 main 之后的五次变更依次为 #286（a21b7b1，强调色和手机布局）、#289（0fbf32d，签到日期、自动化开关、首选及额度）、#290（904407d，3.4.2）、#291（f669867，分段控件、抽屉、账号头）、#292（168a964，3.4.3）。前两项在当前分支祖先中。新控件使用 #286 的 `--accent-fg` 和 #289 后的卡片结构。
- [#291](https://github.com/XDTrees/dsh-xdpool/pull/291) 的 head 为 `2ab116431eb55bdaf9448cdb308f7e5c72fec5ef`，base 为 main @ 904407d。北京时间 12 月 14 日 18:05 创建，21:33 合并。[verify 成功](https://github.com/XDTrees/dsh-xdpool/actions/runs/49261124374/job/151555088160)，无正式 review 或待审请求的证据。自创建至合并没有别的主线提交插入。该 PR 改过 MagpieAwareCard、三份样式、mobile-shell-css 测试及 lib/client.js。
- `git rev-list --left-right --count HEAD...origin/main` 为 1 / 2。共同祖先 904407d，`git log --cherry-mark` 判两个 UI 提交等价。HEAD 和 f669867 的 tree 都为 `557c15a19b6abf439c7297972641c05f602ae9e0`。旧分支 af2d90f 与当前 HEAD 的 stable patch-id 同为 `2aee917d257841febd4b56e9c5861ed14d6e3082`。不应重复应用。
- [#292](https://github.com/XDTrees/dsh-xdpool/pull/292) 的 verify 成功。与当前 HEAD 相比，主线仅改变 `.release-please-manifest.json`、`CHANGELOG.md`、`package.json`、`src/version.ts` 的版本与发布记录。无新增业务依赖或需消解的代码冲突。未执行试合并。
- 用 gh 的 repo API、pr list/view、run list 核对所有开放 PR。下表中“主线”表示创建时刻之后按当前 main 第一父链的提交时间计数，括号内是从真实 merge-base 起的 main 独有提交数。老分支后来有更新或历史分叉，这两列不能互换。均以 main 为目标，非草稿，未看到 formal review、review 请求或对 #291 的显式依赖。不能排除未公开协作。历史 CI 绿灯不证明当前可合并。

## 开放 PR 明细

| PR 和 head（所有者 / 分支） | SHA | 主线 | GitHub / 检查 | 代码对照与建议 |
|---|---|---|---|---|
| [276](https://github.com/XDTrees/dsh-xdpool/pull/276) WuWuoooo/fix/panel-and-resilience-c1-c5 | e72f906 | 11 (11) | 冲突，无检查 | PoolCard 和两份 lib 交叠。scheduler:893 仍仅检查 runInFlight，926 为双检查，1266 仍调用余额探测。界面旧 toggleAccountDisabled 仅见定义，需确认实际调用方。分拆调度、界面、失败策略，勿整包覆盖。 |
| [272](https://github.com/XDTrees/dsh-xdpool/pull/272) erma0/fix/channel-pack-yield-loses-models | fbc11bf | 11 (11) | BEHIND，无检查 | 未见 pack-fallback.ts。channels:304、index:2592 仍走原逻辑。index 与 web-status 有交叠。PR 的空列表分支和抛错路径需分别测试，还应补生成产物核验。 |
| [174](https://github.com/XDTrees/dsh-xdpool/pull/174) tsddts/fix/doubao-multi-account | 36f72ad | 184 (212) | 冲突，仅 auto-merge 成功 | a77644d 已移植部分，多账号存储和列表在 doubao-store、doubao-routes。未见相同 roster 文件与恢复竞态测试，须独立验证恢复语义。 |
| [172](https://github.com/XDTrees/dsh-xdpool/pull/172) tsddts/fix/doubao-login-window-closes | 033364e | 184 (212) | 冲突，仅 auto-merge 成功 | a77644d 已移植登录态判断，doubao-auth:183、693、778。未见同名验收测试。与 #174 共享 ccd4db3，彼此无头提交祖先关系。 |
| [110](https://github.com/XDTrees/dsh-xdpool/pull/110) wangyuanchuan2022/fix/automation-unreachable-experts | 4624c79 | 201 (229) | 冲突，仅 auto-merge 成功 | scheduler:1689、1752 已有专家名回退。主线 :580 允许 global checkin，PR 主张 report、streak，行为不同。需单独定规则。 |
| [104](https://github.com/XDTrees/dsh-xdpool/pull/104) XDTrees/dependabot/npm_and_yarn/npm-minor-patch-2780f13cfd | e2282b6 | 202 (11) | BEHIND，verify 失败 | 6 项工具依赖和锁文件，主线仍保留旧版本。定位失败再评估。 |
| [93](https://github.com/XDTrees/dsh-xdpool/pull/93) XDTrees/dependabot/npm_and_yarn/earendil-works/pi-ai-1.4.0 | 69c72e7 | 204 (67) | BEHIND，verify 失败，auto-merge 成功 | 实际从 0.85.1 升 1.6.0，须单测适配契约。 |
| [92](https://github.com/XDTrees/dsh-xdpool/pull/92) XDTrees/dependabot/npm_and_yarn/deepseek-ai/dsh-llm-0.1.5-rc.3 | 7d2a491 | 204 (67) | BEHIND，verify 与 auto-merge 失败 | llm 仍为 rc.2。与宿主接口一起验证。 |
| [91](https://github.com/XDTrees/dsh-xdpool/pull/91) XDTrees/dependabot/npm_and_yarn/deepseek-ai/dsh-client-locale-0.1.5-rc.3 | 10c9c51 | 204 (67) | BEHIND，两项失败 | locale 仍为 rc.2。 |
| [90](https://github.com/XDTrees/dsh-xdpool/pull/90) XDTrees/dependabot/npm_and_yarn/deepseek-ai/dsh-launch-environment-0.1.5-rc.3 | d3e15a4 | 204 (67) | BEHIND，两项失败 | launch-environment 仍为 rc.2。 |
| [88](https://github.com/XDTrees/dsh-xdpool/pull/88) XDTrees/dependabot/github_actions/googleapis/release-please-action-5 | 3aa2212 | 204 (232) | BEHIND，verify 和 auto-merge 成功 | release-please.yml 仍用 v4，后续发布流程改动较多。独立验证 v5。 |
| [87](https://github.com/XDTrees/dsh-xdpool/pull/87) XDTrees/dependabot/github_actions/dependabot/fetch-metadata-3 | 33bffc4 | 204 (232) | 冲突，verify 和 auto-merge 成功 | auto-merge.yml:78 仍用 v2。按现行工作流重做单点变更再测。 |

## 同步决策、风险和下一阶段

| 操作 | 结论 | 依据 |
|---|---|---|
| upstream → origin/main | 不适用 | 无 GitHub 父仓及 upstream 远端 |
| 更新本地 main | 日后使用前可单独快进 | 落后 5，当前建档不依赖本地 main |
| main → 当前开发分支 | 不做 | #291 内容已全量吸收，保留 3.4.2 |
| main → PR 分支 | 不批量合并 | #291 已结束，其他 PR 按检查失败、冲突、重叠分别处置 |
| PR rebase main | 不做 | 共享提交 SHA 会改变，可能使审阅失效，要求重新发布分支 |
| 保持当前分支 | 是 | 维护者已选择，源码具备所需修复 |

对仍需维护的共享分支，merge 可保留现有提交和协作者基线，会多出合并节点且重跑 CI。rebase 仅适合作者确认无人依赖并接受改写的场景。更新分支与批准合入 main 是两项独立决策。本轮都没有执行。下一步仅评估项目级 AOCI 接入。将来移到新主线需重验四个版本文件对应的索引及 npm 包清单。
