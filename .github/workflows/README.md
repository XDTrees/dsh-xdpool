> 这份说明同时给人和 npm 的绑定页面看：npm 的 Trusted Publisher 表单要求填
> 「workflow filename」，必须与下方 `name` 所在文件的文件名完全一致 —— 也就是
> `release.yml`（只填文件名，不带路径，但要带 `.yml`）。
>
> 分支与发布通道的判定逻辑只有一份：`tools/release-channel.mjs`。
> 改通道规则先改它，再同步本文件与 `release.yml`。

## 分支职责

| 分支 | 职责 | 允许的发布 |
| --- | --- | --- |
| `main` | 稳定主线。`dev` 验证通过后经 PR 合入，正式版从这里发布。 | Stable → npm `latest` |
| `dev` | 日常开发与集成测试。`feature/*`、`fix/*` 经 PR 合入。 | Pre-dev → npm `predev` |
| `feature/*`、`fix/*` | 短生命周期工作分支，目标分支是 `dev`（紧急修复也可直接对 `main` 开 PR）。 | 不发布 |

PR 规则：

- 日常功能 / 修复 → PR 目标 `dev`。
- 热修与发版准备 → PR 目标 `main`（只放已经验证过的内容）。
- `main` 与 `dev` 都受 `CI / verify` 检查约束；`dev` 的保护规则与 `main` 一致
  （禁止删除 / 禁止非快进 / 必须走 PR / required check = `verify`）。
- 自动合并只接受目标为 `main` 或 `dev` 的 PR，且仍然等 required checks 全绿。

## 两条发布通道

版本号写法决定通道，写错分支或写错版本都会在发布前被拦下：

| 版本类型 | 例子 | npm dist-tag | tag 必须位于 |
| --- | --- | --- | --- |
| 正式版 | `3.0.9` | `latest` | `main` 的历史中 |
| 预发布 | `3.0.9-predev.1` | `predev` | `dev` 的历史中 |

- `npm publish` 永远带 `--tag`：npm 的默认 dist-tag 是 `latest`，预发布版本一旦
  漏掉这个参数，所有稳定用户的下一次「检查更新」都会指向它。
- `predev` 是**唯一**接受的预发布标识（`-rc`、`-beta` 等一律拒绝）：客户端的更新
  检查只读 `dist-tags.latest`，多一套标识只会制造「发了但没人能装」的版本。
- 预发布版本号的规范写法是 `X.Y.Z-predev.N`，N 从 1 开始递增；同一个版本重发要
  递增 N，不能复用已经发布过的编号。
- Pre-dev 的 GitHub Release 会标记 `prerelease: true` 且不会占据 Latest；
  Stable 保持正式版语义。

## 这个工作流做什么

打一个 `v*` 的 tag 并推送，GitHub 就会自动把**当前 `package.json` 版本**发布到 npm，
并按版本号分流到 `latest` 或 `predev`：

1. 校验 tag 与 `package.json` 版本完全一致；
2. 用 `tools/release-channel.mjs` 判定通道；
3. 校验 tag 的提交确实在该通道所属分支的历史里（`git merge-base --is-ancestor`）；
4. 构建 + 全量测试；
5. `npm publish --tag <latest|predev>`。

**它不需要任何 npm token、也不需要 2FA 验证码。** npm 通过 OIDC 信任这个
workflow，等效于「本人亲自发布」，这正是它绕开两步验证的原因。

## 为什么用它（而不是 `npm publish --otp=`）

本机账号的 2FA 绑的是**安全密钥（passkey）**，而 npm 命令行的 `--otp`
只接受认证器 6 位数字码，两者不通用；npm 的暂存批准页面又没有网页入口。
Trusted Publishing 因此成为唯一无码可用的官方通道，也是 npm 自己推荐的替代方案。

## 首次启用要做的两件事

1. **npm 侧绑定**：npmjs.com → 该包 → Settings → **Trusted Publisher** →
   选 **GitHub Actions**，填：
   - Organization or user：`XDTrees`
   - Repository：`dsh-xdpool`
   - Workflow filename：`release.yml`
   - Environment name：留空
   - Allowed actions：按需勾选（**至少保留 `npm stage publish`**；
     勾上 direct publish 才能一步到位发布）
2. **GitHub 侧**：确认仓库的 Actions 有写权限（默认有），然后推送一个 tag 即可。

## Stable 发布（main → latest）

```powershell
git switch main
git pull --ff-only
git switch -c release/3.0.9
# 1. 改 package.json 的 version（3.0.9），并在 CHANGELOG.md 写 "## 3.0.9 — 副标题"
# 2. 提交并开 PR 到 main，等 CI / verify 全绿后合并
git commit -am "release: 3.0.9 — 副标题"
# 3. 合入 main 后，在 main 上打 tag 并推送 —— 这一步就会触发发布
git switch main && git pull --ff-only
git tag v3.0.9
git push origin main
git push origin v3.0.9
```

发布完成后，用维护者本人凭据建 GitHub Release：

```powershell
node tools/create-release.mjs v3.0.9 _release-3.0.9.md
```

（`release.yml` 的 `workflow_dispatch` 里也有一个 `create_release` 开关，但它建出来的
Release 作者是 `github-actions[bot]`，只作兜底。）

## Pre-dev 发布（dev → predev）

```powershell
git switch dev
git pull --ff-only
# 1. 改 package.json 的 version 为 3.0.9-predev.1，
#    并在 CHANGELOG.md 写 "## 3.0.9-predev.1 — 副标题"
git commit -am "release: 3.0.9-predev.1 — 副标题"
git push origin dev
# 2. 打 tag 并推送
git tag v3.0.9-predev.1
git push origin v3.0.9-predev.1
```

要点：

- tag 必须来自 `dev` 的历史，否则 workflow 直接失败；
- 发布只会写 `dist-tags.predev`，**不会动 `latest`**；
- GitHub Release 同样由 `node tools/create-release.mjs v3.0.9-predev.1 <body>`
  创建（自动带 `--prerelease`，不会占 Latest）。

## 用户怎么安装预发布版

```powershell
# 最新一个 predev
dsh plugin add dsh-xdpool@predev
# 或者钉死某个版本
dsh plugin add dsh-xdpool@3.0.9-predev.1
```

旧版宿主只认 profile 依赖写法时，等价的写法是在 profile 的 `package.json` 里写
`"dsh-xdpool": "3.0.9-predev.1"`（相当于 `npm install dsh-xdpool@3.0.9-predev.1`）。
确认通道内容可以用：

```powershell
npm view dsh-xdpool dist-tags          # latest / predev 各自指向哪个版本
npm view dsh-xdpool@predev version     # 预发布通道当前版本
```

客户端的「一键更新 / 检查更新」只读 `dist-tags.latest`，所以预发布用户不会被
Stable 用户打扰，Stable 用户也不会被自动升级到 predev。

## 从 dev 合入 main

1. `dev` 上功能与修复经 PR 合入并验证（CI 全绿、必要的人工验收完成）；
2. 开一个 `dev → main` 的 PR，标题写清楚这次要发什么；
3. `CI / verify` 全绿后合并（规则要求分支与 main 同步，必要时先 `git merge origin/main`）；
4. 按上面的 Stable 步骤 bump 版本、写 CHANGELOG、打 tag。

## 发布之后

- npm：<https://www.npmjs.com/package/dsh-xdpool>
- dist-tag 检查：`npm view dsh-xdpool dist-tags`
- 工作流入口：仓库 **Actions** → `Release`（手动触发默认只跑构建和测试，不发版；
  勾选 `publish` 才会真的发布）

> 注意：npm 的 staged publishing 策略下，若绑定页面只勾了 `npm stage publish`，
> 发布仍会停在暂存区等待批准 —— 那种情况下这条通道也帮不上忙，所以**建议把
> direct publish 一并勾上**，让 workflow 直接正式发布。
