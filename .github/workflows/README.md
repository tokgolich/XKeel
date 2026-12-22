# XKeel 桌面端工作流说明

本目录包含两个彼此隔离、面向多平台矩阵扩展的桌面端 GitHub Actions 工作流（首批启用 **macOS Apple Silicon `arm64`** 与 **macOS Intel `x64`**，结构已预留后续 `T029` 追加 **Linux `x64`** 与 **Windows `x64`**）：

| 工作流文件 | 名称 | 触发方式 | 最高权限 | 用途 |
| --- | --- | --- | --- | --- |
| [desktop.yml](./desktop.yml) | `XKeel Desktop Build` | 仅手动 `workflow_dispatch` | 顶层 `{}`；`build` 矩阵仅 `contents: read` | 分支多平台矩阵构建与 Artifact 测试下载，不创建 Release |
| [release-desktop.yml](./release-desktop.yml) | `XKeel Desktop Release` | 推送 `vX.Y.Z` 标签，或手动 `workflow_dispatch` 指定已有标签 | 顶层 `{}`；`prepare` 与 `build` 仅 `contents: read`；独立 `publish` 才持 `contents: write` | 三段式矩阵构建、统一校验合并与正式 GitHub Release 发布 |

---

## 1. 当前启用的构建矩阵

| `target_id` | 平台 / 架构 | GitHub Runner | 预期 `uname -m` | 安装包产物 | 单平台校验碎片 |
| --- | --- | --- | --- | --- | --- |
| `macos-arm64` | macOS Apple Silicon (`arm64`) | `macos-15` | `arm64` | `XKeel_<version>_aarch64.dmg` | `SHA256SUMS.macos-arm64` |
| `macos-x64` | macOS Intel (`x64`) | `macos-15-intel` | `x86_64` | `XKeel_<version>_x64.dmg` | `SHA256SUMS.macos-x64` |

两个工作流的 `build` 矩阵均启用 `strategy.fail-fast: false`，单一目标失败不会提前取消其他目标，便于一次看全所有平台的测试与构建结果。

---

## 2. 手动测试构建（`desktop.yml`）

在 GitHub 的 **Actions → XKeel Desktop Build → Run workflow** 选择已审核的分支（通常为 `main`），再点击 **Run workflow**。提交、拉取请求和标签不会触发此工作流。单目标最长 60 分钟，同一分支串行执行。

每个矩阵目标依次执行：

1. 校验 runner 架构（`uname -m` 严格匹配 `expected_arch`），安装 Rust stable（含 `rustfmt`、`clippy`）与 `npm ci`。
2. 运行 `npm run check`（TypeScript 类型检查 + 全量单测，含多包版本一致性校验）与 `npm run desktop:check`（Rust `fmt` + `clippy` + `cargo test`）。
3. 安装固定版本 Tauri CLI（`2.13.0 --locked`）并执行 `npm run desktop:build`（经 [cargo.ts](../../packages/desktop/scripts/cargo.ts) 自动准备对应架构官方 Node 26.13.0 运行时、执行 `cargo tauri build`、`codesign --verify --deep --strict` 与 [bundle-check.ts](../../packages/desktop/scripts/bundle-check.ts)）。
4. 校验对应架构的唯一非空非符号链接 DMG、运行 `hdiutil verify`，在干净的 `dist-artifacts/` 中生成单平台校验文件 `SHA256SUMS.<target_id>` 并自验通过。
5. 上传带目标名与重跑次数的 Artifact：`XKeel-<target_id>-<sha>-<run_attempt>`（保存 7 天，零压缩直传）。

下载解压目标 Artifact 后，可在所在目录执行对应校验命令（应输出 `OK`）：

```sh
# Apple Silicon
shasum -a 256 -c SHA256SUMS.macos-arm64

# Intel Mac
shasum -a 256 -c SHA256SUMS.macos-x64
```

升级内嵌 Node.js 时须同步核对 [prepare-bundle.ts](../../packages/desktop/scripts/prepare-bundle.ts) 中的版本号与全平台官方 SHA-256 哈希表。工作流不需要自定义密钥，不调用付费 Agent，不创建 Release。安装限制见[桌面端说明](../../packages/desktop/README.md)。

---

## 3. 正式版本三段式矩阵发布（`release-desktop.yml`）

### 触发方式

1. **推送正式标签（推荐）**：确认仓库版本号已统一更新后，推送严格匹配无前导零 `v<major>.<minor>.<patch>` 的标签（例如 `v0.1.2`），工作流自动触发。不支持 `-alpha`、`-beta`、`-rc` 等预发布后缀。
   ```sh
   git tag v0.1.2
   git push origin v0.1.2
   ```
2. **手动补发已有标签**：在 GitHub 的 **Actions → XKeel Desktop Release → Run workflow** 中填写必填参数 `tag`（已推送到仓库的正式标签）。工作流严格按 `refs/tags/<tag>` 检出并锁定提交 SHA，不会误用 `main` 分支代码。

### 三段式架构与最小权限隔离

```text
prepare (ubuntu-latest, contents: read)
   ├─ 校验 tag 严格符合无前导零 vX.Y.Z
   ├─ 前置检查 gh release view（同名 Release 已存在则立即中止）
   ├─ 检出 refs/tags/<tag>，核验与根 package.json 版本一致
   └─ 输出 tag / version / commit_sha
        │
        ▼
build 矩阵 (needs: [prepare], fail-fast: false, contents: read)
   ├─ macos-arm64 (macos-15)        ─► XKeel_<v>_aarch64.dmg + SHA256SUMS.macos-arm64
   └─ macos-x64   (macos-15-intel)  ─► XKeel_<v>_x64.dmg     + SHA256SUMS.macos-x64
   （均复验 HEAD == commit_sha 与 uname -m，全量测试、打包、hdiutil verify 后独立上传 Artifact）
        │
        ▼
publish (needs: [prepare, build], ubuntu-latest, contents: write)
   ├─ 不检出仓库代码，仅按目标子目录下载本轮 Artifact（启用 digest-mismatch: error）
   ├─ 拒绝未知目录/多余文件/符号链接/空文件；重跑时按目标自动选取最新 attempt
   ├─ 逐目标执行 sha256sum -c --strict，按文件名排序合并生成统一 SHA256SUMS
   ├─ 复验统一 SHA256SUMS 行数、格式、文件清单及 sha256sum -c --strict SHA256SUMS
   ├─ 最终执行 gh release view 防覆盖门禁
   └─ 一次性 gh release create --verify-tag 上传全部安装包 + 统一 SHA256SUMS（绝不上传 SHA256SUMS.* 碎片）
```

### 安全红线

- **零浮动依赖**：所有 GitHub Actions 均固定完整 40 位 commit SHA（`actions/checkout`、`actions/setup-node`、`actions/upload-artifact`、`actions/download-artifact`），零第三方 Action、零自定义密钥。
- **权限最小化**：顶层强制 `permissions: {}`；所有拉代码、装依赖、跑测试与打包步骤都限制在 `contents: read`；仅独立、不检出代码的 `publish` job 拥有 `contents: write`。
- **防表达式注入**：所有 `${{ ... }}` 变量均通过 `env:` 传递并在 Shell 中加双引号引用，严禁直接拼接到 `run:` 脚本。
- **防 TOCTOU 与防覆盖**：`prepare` 锁定标签对应的 40 位 `commit_sha`，各 `build` 节点二次核对 `git rev-parse HEAD`；`prepare` 提前快检且 `publish` 再次通过 `gh release view` 阻止同名 Release 被静默覆盖。

### 安装校验与 ad-hoc 签名提醒

- 从 Release 页面下载对应芯片的 DMG（Apple Silicon 用 `XKeel_<version>_aarch64.dmg`，Intel Mac 用 `XKeel_<version>_x64.dmg`）与统一校验文件 `SHA256SUMS` 到同一目录，执行：
  ```sh
  shasum -a 256 -c --ignore-missing SHA256SUMS
  ```
  应输出 `<所下载的 DMG 文件名>: OK`（若同时下载了全部安装包，可直接执行 `shasum -a 256 -c SHA256SUMS`）。
- 当前 macOS 安装包沿用免费 ad-hoc 签名，未经 Apple 公证；首次从外部下载打开被 Gatekeeper 拦截时，请先完成 SHA-256 校验，再前往 **系统设置 → 隐私与安全性** 点击 **仍要打开**（详见[桌面端说明](../../packages/desktop/README.md)）。
- 升级前请先退出正在运行的 XKeel；若新版包含数据库迁移，Daemon 启动前会自动备份原 SQLite 数据库到运行态目录的 `backups/` 下。

---

## 4. 后续 T029 扩展 Linux / Windows 矩阵的结构位置

两个工作流已按平台无关的 `target_id` / `os` / `dist-artifacts/` 模式组织，后续 `T029` 接入 **Linux (`linux-x64`)** 与 **Windows (`windows-x64`)** 时只需做增量追加，无需重构核心框架：

1. **矩阵定义（`desktop.yml` 与 `release-desktop.yml` 的 `jobs.build.strategy.matrix.include`）**：取消/追加 `linux-x64`（`runs_on: ubuntu-24.04`, `os: linux`）与 `windows-x64`（`runs_on: windows-latest`, `os: windows`）条目。
2. **平台前置依赖与打包收集（`jobs.build.steps`）**：
   - 追加 `if: matrix.os == 'linux'` 步骤安装 Tauri v2 系统依赖与 `bubblewrap`，并在构建后将 `XKeel_<v>_amd64.AppImage`、`XKeel_<v>_amd64.deb` 与 `SHA256SUMS.linux-x64` 收集至 `dist-artifacts/`；
   - 追加 `if: matrix.os == 'windows'` 步骤在构建后将 `XKeel_<v>_x64-setup.exe` 与 `SHA256SUMS.windows-x64` 收集至 `dist-artifacts/`（`upload-artifact` 步骤保持零改动复用）。
3. **发布汇总清单（`release-desktop.yml` 的 `jobs.publish`）**：
   - 在 `Verify downloaded assets and merge checksums` 的 `EXPECTED_TARGETS` 与 `expected_assets_for_target` 中登记 `linux-x64`、`windows-x64` 及对应安装包文件名；
   - 在 `Create GitHub Release` 的 `UPLOAD_FILES` 白名单数组与 Release Notes 中补齐 Linux / Windows 安装包、校验命令与 SmartScreen / `bubblewrap` 说明。

---

## 5. 停用与回滚

- **临时停用**：在 GitHub 的 **Actions** 对应工作流菜单中选择 **Disable workflow**。
- **单目标摘除或回滚**：若某平台 runner 出现上游故障，可仅从矩阵与发布目标清单中临时移除该目标，或通过 `git revert` 撤销涉及 `.github/workflows/` 的提交，不影响其余平台发版。
- **误发 Release 处理**：在 GitHub 的 **Releases** 页面手工删除误发布的 Release；若问题源自标签本身，应删除错误标签并修正代码后发布新版本标签，避免覆盖用户已下载的既有版本。
