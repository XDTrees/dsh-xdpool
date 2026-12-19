# XDPool 仓库的 AOCI 工具

此目录保存 [AOCI-CODE v0.2.0 官方发行版](https://github.com/aoci-spec/aoci-code/releases/tag/v0.2.0) 的 Windows x64 程序和声明，仅用于仓库研发。XDPool 的启动、构建、安装和 npm 发布均不依赖它。其他平台按[发行方安装说明](https://github.com/aoci-spec/aoci-code/blob/v0.2.0/docs/install.md)使用同版本对应平台的程序。

**程序本体不入库。** `bin/aoci.exe` 是 31 MB 二进制，提交进 Git 会让它永久留在历史里；
本目录只保留来源声明、许可与 `VERSION` 里的 SHA256。首次使用前按下面任一方式取得，
并用 `VERSION` 的 `binary_sha256` 校验：

```powershell
$version = Get-Content tools/aoci/VERSION | Select-String '^version' -ErrorAction SilentlyContinue
gh release download v0.2.0 --repo aoci-spec/aoci-code --pattern 'aoci_0.2.0_windows_amd64.zip'
Expand-Archive aoci_0.2.0_windows_amd64.zip -DestinationPath tools/aoci/bin -Force
(Get-FileHash tools/aoci/bin/aoci.exe -Algorithm SHA256).Hash.ToLower()
```

最后一行必须等于 `VERSION` 里的 `binary_sha256`；不一致就不要运行。

## 来源和许可

- [VERSION](VERSION) 记录源提交及 SHA256。原 ZIP 和相应 SBOM 已比对发行 SHA256SUMS、清单和 GitHub 构建证明。程序摘要对解压后的文件计算。SBOM 使用发行方原名。
- 程序和随附文件适用 [FSL-1.1-MIT](LICENSE) 及相应第三方许可。版权归 Liu JinShi 等各权利人。仓库根目录的 MIT 许可不替代本目录的许可。按 [NOTICE](NOTICE) 记录，本版本首次公开日期为 2026-12-14，未来 MIT 授权在该日的第二个周年生效。
- 在许可允许的用途内复制和再分发，保留许可文本、版权、[第三方声明](THIRD-PARTY-NOTICES)、[专利](PATENTS)和[商标](TRADEMARKS)说明。不得据此提供构成竞争性用途的商业产品或服务。名称仅标明来源，不暗示背书。公开分发前复核上游两份边界说明的法律审阅提示。
- 组件版本见 [SPDX SBOM](aoci_0.2.0_windows_amd64.zip.sbom.json)。对应源代码见[构建提交](https://github.com/aoci-spec/aoci-code/tree/93f3e5ab17256c4fe3c5e8f908cd33fca03b2409)及 [go.mod](https://github.com/aoci-spec/aoci-code/blob/v0.2.0/go.mod)。其中 MPL-2.0 的 MySQL 驱动源码可从 [go-sql-driver/mysql v1.10.2](https://github.com/go-sql-driver/mysql/tree/v1.10.2) 获取。

## 新工作副本

在目标工作副本内执行，先核对仓库、提交与程序摘要。配置文件使用本机绝对路径，不要跨工作副本复制。如果已有同名 MCP，先检查它指向的路径。已有 Baseline 的克隆只接入宿主，不重复 scan。

```powershell
$root = git rev-parse --show-toplevel
if ($LASTEXITCODE -ne 0) { throw 'Expected a Git checkout' }
$aoci = Join-Path $root 'tools/aoci/bin/aoci.exe'
if ((Get-FileHash -LiteralPath $aoci -Algorithm SHA256).Hash -ne 'e23a2e17b3421e35c81c8e14d65e8bcc620f3d6e71179027ee860f4ae4b54d45') {
    throw 'Unexpected AOCI binary'
}
& $aoci --version
& $aoci --repo $root init --agent codex
& $aoci --repo $root index agent guide --agent codex --json
& $aoci --repo $root verify
& $aoci --repo $root check
```

在受信任项目中刷新 MCP 后确认工具清单与根目录。遵循本版 Guide 和 AGENTS.md 加载完整索引，包括所有续页和所需确认。以实际源码和测试核实任务假设。一个工作副本由一位写入者收尾。修改完成、验证并审查差异后，用无参数的 `aoci_maintain` 取得当前批次，逐项阅读后通过 `aoci_update_entry` 提交完整语义。遇到冲突回到官方指引，禁止手改正式资产、重用旧计划或强制扫描。检查 `terminal_proof.aligned`、verify、check 及 scope 状态。

共享根清单、Meta 与 Code 卷、.aoci 下受版本管理的配置、基线和适用的治理文件。机器路径、缓存、事务和日志留在本机。发布前运行 `npm pack --dry-run --json`，检查无 tools/aoci、索引或宿主配置。升级时先完成旧版待处理工作，核对新版本许可、证明和摘要，统一所有写入端的版本并复验。详情见[接入决策](../../docs/architecture/aoci-integration-decision.md)。
