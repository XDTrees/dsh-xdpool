# P0 Step 0 吸收与契约来源

- Step 0 报告已完整落盘并只读吸收，无 `STEP0_PENDING`。
- 保守边界：桥连接/配对/只读额度与模型 lane 接管解耦；签到按全局 WorkBuddy 语义；真实 `auth.set` 多账号导入默认禁用（非作用域写 providerId 会覆盖）。
- 包 A 契约来源：`D:\Personal\Temp\xdpool-bridge-pkg-a`，commit `03fe7bb4b697b5944db99b2f057178cc41d7e264`，原样复制到 `src/shared/quota-contract/`，SHA-256 见 `CONTRACT-PROVENANCE.json`。
- 依赖物化：经典 Node `v26.15.1`（`D:\Scoop\apps\nodejs\current\node.exe`）+ DSH 内置 `pnpm 11.7.0`，`--offline --frozen-lockfile --config.auto-install-peers=false --prefer-offline`；`pnpm-lock.yaml` SHA-256 前后一致，`external_junctions=0`。
