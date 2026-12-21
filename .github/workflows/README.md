# XKeel macOS 工作流说明

本目录包含两个彼此隔离的 macOS 桌面端工作流：

| 工作流文件 | 名称 | 触发方式 | 最高权限 | 用途 |
| --- | --- | --- | --- | --- |
| [desktop.yml](./desktop.yml) | `XKeel macOS DMG` | 仅手动 `workflow_dispatch` | `contents: read` | 分支构建与 Artifact 测试下载，不创建 Release |
| [release-desktop.yml](./release-desktop.yml) | `XKeel macOS Release` | 推送 `vX.Y.Z` 标签，或手动 `workflow_dispatch` 指定已有标签 | 顶层 `{}`；`build` 仅 `contents: read`；`publish` 仅 `contents: write` | 版本强校验、打包并发布正式 GitHub Release |

---

## 1. 手动测试构建（`desktop.yml`）

在 GitHub 的 **Actions → XKeel macOS DMG → Run workflow** 选择已审核的分支（通常为 `main`），再点击 **Run workflow**。提交、拉取请求和标签不会触发此工作流。单次任务最长 60 分钟，同一分支串行执行。

运行通过后，在该次运行的 **Artifacts** 下载 `XKeel-macOS-arm64-…` 压缩包。解压后，在包含 DMG 的目录执行 `shasum -a 256 -c SHA256SUMS`，应显示 `OK`。制品保存 7 天，公开仓库的制品可由有读取权限的登录用户下载。

构建环境为 Apple Silicon、Node.js 26.13.0、Rust stable 和 Tauri CLI 2.13.0。先执行项目检查与桌面壳检查，再调用[桌面构建脚本](../../packages/desktop/cargo.sh)生成应用、校验签名和运行时，最后验证磁盘映像。升级 Node.js 时同步核对 [prepare-bundle.ts](../../packages/desktop/scripts/prepare-bundle.ts) 的版本和哈希。

仅用于 Apple Silicon Mac 测试，使用 ad-hoc 签名，未经 Apple 公证。工作流不需要自定义密钥，不调用付费 Agent，不创建 Release。安装限制见[桌面端说明](../../packages/desktop/README.md)。如需停用，在该工作流菜单中选择 **Disable workflow**。

---

## 2. 正式版本 Release 构建与发布（`release-desktop.yml`）

### 触发方式

1. **推送正式标签（推荐）**：确认仓库版本号已统一更新后，推送严格匹配 `v<major>.<minor>.<patch>` 的标签（例如 `v0.1.0`），工作流自动触发。不支持 `-alpha`、`-beta`、`-rc` 等预发布后缀。
   ```sh
   git tag v0.1.0
   git push origin v0.1.0
   ```
2. **手动补发已有标签**：在 GitHub 的 **Actions → XKeel macOS Release → Run workflow** 中填写必填参数 `tag`（已推送到仓库的正式标签，如 `v0.1.0`）。工作流会先严格校验 `tag` 格式，再精确检出 `refs/tags/<tag>` 构建并发布，不会误用 `main` 分支代码。

### 版本号强校验

在真正进入发布前，工作流依次执行三道门禁，任一失败立即中止且绝不创建 Release：

1. **标签格式门禁**：校验 `TAG` 精确匹配 `^v[0-9]+\.[0-9]+\.[0-9]+$`，防止非法标签或 ref/Shell 注入。
2. **代码版本一致门禁**：检出 `refs/tags/<tag>` 后，立即校验去掉 `v` 前缀的版本号与根 [package.json](../../package.json) 的 `version` 完全一致；随后 `npm run check` 会运行 [packaging.test.ts](../../packages/daemon/test/packaging.test.ts)，自动校验全部 6 处子包/壳/配置版本号与根 `package.json` 一致。
3. **产物与校验和门禁**：在 `npm run desktop:check` 与 `npm run desktop:build` 通过后，校验 DMG 目录仅存在唯一非空安装包 `XKeel_<version>_aarch64.dmg`，执行 `hdiutil verify` 并生成/验证 `SHA256SUMS`。

### 权限隔离与防覆盖

- **顶层零权限**：顶层声明 `permissions: {}`，所有官方 Action 均固定完整 40 位 commit SHA，零第三方 Action、零自定义密钥。
- **`build` job（`macos-15` / arm64，`contents: read`）**：承担全部源码检出、依赖安装、测试与打包工作，完成后上传仅含 DMG 与 `SHA256SUMS` 的临时 Artifact（保留 7 天）。
- **`publish` job（`ubuntu-latest`，`needs: [build]`，`contents: write`）**：**不检出仓库代码**，仅下载 `build` 产物（启用 `digest-mismatch: error`），复验文件清单与 `sha256sum -c --strict SHA256SUMS`；先用 `gh release view` 确认同名 Release 尚不存在，再调用 `gh release create --verify-tag` 一次性发布正式版（附带 `XKeel_<version>_aarch64.dmg`、`SHA256SUMS` 与安装说明）。若同名 Release 已存在则直接失败中止，拒绝静默覆盖。

### 安装校验与 ad-hoc 签名提醒

- 下载 Release 页面的 `XKeel_<version>_aarch64.dmg` 与 `SHA256SUMS` 到同一目录，执行以下命令校验完整性（应输出 `OK`）：
  ```sh
  shasum -a 256 -c SHA256SUMS
  ```
- 仅支持 Apple Silicon（arm64）Mac。安装包沿用免费 ad-hoc 签名，未经 Apple 公证；首次从外部下载打开被 Gatekeeper 拦截时，请先完成 SHA-256 校验，再前往 **系统设置 → 隐私与安全性** 点击 **仍要打开**（详见[桌面端说明](../../packages/desktop/README.md)）。
- 升级时请先退出正在运行的 XKeel 再拖入覆盖；若新版包含数据库迁移，Daemon 会在迁移前自动备份原数据库到运行态目录的 `backups/` 下。

### 停用与回滚

- **临时停用**：在 GitHub 的 **Actions → XKeel macOS Release** 菜单选择 **Disable workflow**。
- **代码回滚**：使用 `git revert` 撤销涉及 [release-desktop.yml](./release-desktop.yml) 的提交。
- **误发 Release 处理**：在 GitHub 的 **Releases** 页面手工删除误发布的 Release；若问题源自标签本身，应删除错误标签并修正代码后发布新版本标签，避免覆盖用户已下载的既有版本。
