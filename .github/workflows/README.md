# XKeel 桌面端工作流说明

本目录包含两个彼此隔离的全 4 平台桌面端 GitHub Actions 工作流（已全面启用 **macOS Apple Silicon `arm64`**、**macOS Intel `x64`**、**Linux `x64`** 与 **Windows `x64`**，单次发版统一产出 5 个安装包、2 个 macOS 更新包、更新清单 `latest.json` 与 1 份 7 行 `SHA256SUMS`）：

| 工作流文件 | 名称 | 触发方式 | 最高权限 | 用途 |
| --- | --- | --- | --- | --- |
| [desktop.yml](./desktop.yml) | `XKeel Desktop Build` | 仅手动 `workflow_dispatch` | 顶层 `{}`；`build` 矩阵仅 `contents: read` | 分支全 4 平台矩阵构建、真机沙箱实测与 Artifact 测试下载，不创建 Release |
| [release-desktop.yml](./release-desktop.yml) | `XKeel Desktop Release` | 推送 `vX.Y.Z` 标签，或手动 `workflow_dispatch` 指定已有标签 | 顶层 `{}`；`prepare`、`build` 与 `sign` 仅 `contents: read`；独立 `publish` 才持 `contents: write` | 四段式：全 4 平台矩阵构建、统一校验合并、更新包签名与正式 GitHub Release 发布 |

---

## 1. 全 4 平台构建矩阵

| `target_id` | 平台 / 架构 | GitHub Runner | 预期 `uname -m` | 安装包产物（共 5 个） | 单平台校验碎片 |
| --- | --- | --- | --- | --- | --- |
| `macos-arm64` | macOS Apple Silicon (`arm64`) | `macos-15` | `arm64` | `XKeel_<version>_aarch64.dmg` | `SHA256SUMS.macos-arm64` |
| `macos-x64` | macOS Intel (`x64`) | `macos-15-intel` | `x86_64` | `XKeel_<version>_x64.dmg` | `SHA256SUMS.macos-x64` |
| `linux-x64` | Linux x64 (`amd64`) | `ubuntu-24.04` | `x86_64` | `XKeel_<version>_amd64.AppImage`、`XKeel_<version>_amd64.deb` | `SHA256SUMS.linux-x64` |
| `windows-x64` | Windows x64 (`x64`) | `windows-latest`（Git Bash） | `x86_64` | `XKeel_<version>_x64-setup.exe` | `SHA256SUMS.windows-x64` |

两个工作流的 `build` 矩阵均启用 `strategy.fail-fast: false` 且统一 `defaults.run.shell: bash`（Windows runner 走内置 Git Bash，规避 PowerShell 引号转义陷阱）；单一目标失败不会提前取消其他目标，便于一次看全全部 4 平台的测试与构建结果。

---

## 2. 手动测试构建（`desktop.yml`）

在 GitHub 的 **Actions → XKeel Desktop Build → Run workflow** 选择已审核的分支（通常为 `main`），再点击 **Run workflow**。提交、拉取请求和标签不会触发此工作流。单目标最长 60 分钟，同一分支串行执行。

每个矩阵目标依次执行：

1. **工具链与架构核验**：校验 runner 架构（`uname -m` 严格匹配 `expected_arch`），安装 Rust stable（含 `rustfmt`、`clippy`）与 `npm ci --no-audit --no-fund`。
2. **平台专属前置准备与真机沙箱实测环境**：
   - **Linux (`ubuntu-24.04`)**：安装 Tauri v2 系统依赖（`build-essential`、`pkg-config`、`libwebkit2gtk-4.1-dev`、`libayatana-appindicator3-dev`、`librsvg2-dev`、`patchelf`、`libssl-dev`、`libgtk-3-dev`、`libxdo-dev`、`file`、`curl`、`wget`）与 `bubblewrap`；打印 `bwrap --version` 及 `kernel.apparmor_restrict_unprivileged_userns` 状态，若 runner 默认拦截非特权 userns 则经官方 `sysctl` 放开并复验 `bwrap --ro-bind / / --unshare-pid -- /bin/true`，确保 `packages/core/test/bubblewrap-live.test.ts` 真实执行内核隔离测试。
   - **Windows (`windows-latest`)**：先以 `cargo build --release --locked` 编译 `packages/desktop/win-sandbox` 产出 `xkeel-win-sandbox.exe`，将原生 Windows 路径导出为 `XKEEL_WIN_SANDBOX_BIN` 并实跑 `--version` / `--power-status`，确保 `packages/core/test/windows-sandbox-live.test.ts` 的 5 项真机内核拦截、Job Object 进程树清理与电源/防休眠实测全部运行。
3. **测试与双 Rust Crate 门禁**：
   - `npm run check`（TypeScript 类型检查 + 全量单测，含 7 处版本号一致性、`icon.ico` 魔数校验与当前平台真机沙箱测试）；
   - `npm run desktop:check`（依次对 `packages/desktop/src-tauri` 与 `packages/desktop/win-sandbox` 两个 crate 跑 `cargo fmt --check`、`cargo clippy --all-targets -- -D warnings` 与 `cargo test`）。
4. **自包含打包与验收**：安装固定版本 Tauri CLI（`2.13.0 --locked`）并执行 `npm run desktop:build`（经 [cargo.ts](../../packages/desktop/scripts/cargo.ts) 自动下载校验对应平台 Node 26.13.0 官方包、打入 Daemon/Web/许可证与 Windows `xkeel-win-sandbox.exe`、执行 `cargo tauri build`（macOS 拆为编译与打包两步，DMG 制作偶发失败时自动重试打包，最多 3 次）与 [bundle-check.ts](../../packages/desktop/scripts/bundle-check.ts)）：
   - **macOS**：`codesign --verify --deep --strict` + 包内 `runtime/` 验收；
   - **Linux**：设置 `APPIMAGE_EXTRACT_AND_RUN=1`（兼容无 FUSE 的 Ubuntu CI，避免 `libfuse.so.2` 报错）与 `NO_STRIP=true`（规避 Ubuntu 24.04 `.relr.dyn` strip 兼容问题），构建后复核 `bundle-resources` 及 `dpkg-deb -c` 核验 `.deb` 内含 `runtime/node`、`runtime/daemon/{main,claude-hook}.mjs`、`runtime/web/index.html`；
   - **Windows**：按序编译 `win-sandbox --release --locked` → 准备含 `node.exe` + `xkeel-win-sandbox.exe` 的资源目录 → NSIS 打包 → `bundle-check` 强制校验两份二进制并实跑 `xkeel-win-sandbox.exe --version` 与 `--power-status` 合法 JSON。
5. **单平台成品校验与 Artifact 上传**：校验唯一非空非符号链接安装包（macOS `hdiutil verify` / Linux `dpkg-deb --info` / Windows NSIS `.exe`），在干净的 `dist-artifacts/` 中生成严格 `<64-hex>  <basename>\n`（LF、无路径）的单平台校验碎片 `SHA256SUMS.<target_id>` 并自验通过，上传 `XKeel-<target_id>-<sha>-<run_attempt>`（保存 7 天，零压缩直传）。

下载解压目标 Artifact 后，可在所在目录执行对应校验命令（应输出 `OK`）：

```sh
# macOS (Apple Silicon / Intel)
shasum -a 256 -c SHA256SUMS.macos-arm64
shasum -a 256 -c SHA256SUMS.macos-x64

# Linux x64
sha256sum -c --strict SHA256SUMS.linux-x64
```

```powershell
# Windows x64 (PowerShell)
Get-FileHash .\XKeel_<version>_x64-setup.exe -Algorithm SHA256
Get-Content .\SHA256SUMS.windows-x64
```

升级内嵌 Node.js 时须同步核对 [prepare-bundle.ts](../../packages/desktop/scripts/prepare-bundle.ts) 中的版本号与全 5 目标官方 SHA-256 哈希表。工作流不需要自定义密钥，不调用付费 Agent，不创建 Release。安装限制见[桌面端说明](../../packages/desktop/README.md)。

---

## 3. 正式版本四段式全平台发布（`release-desktop.yml`）

### 触发方式

1. **推送正式标签（推荐）**：确认仓库 7 处版本号已统一更新后，推送严格匹配无前导零 `v<major>.<minor>.<patch>` 的标签（例如 `v0.1.2`），工作流自动触发。不支持 `-alpha`、`-beta`、`-rc` 等预发布后缀。
   ```sh
   git tag v0.1.2
   git push origin v0.1.2
   ```
2. **手动补发已有标签**：在 GitHub 的 **Actions → XKeel Desktop Release → Run workflow** 中填写必填参数 `tag`（已推送到仓库的正式标签）。工作流严格按 `refs/tags/<tag>` 检出并锁定提交 SHA，不会误用 `main` 分支代码。**「Use workflow from」必须选同一个标签**：签名密钥所在的 `release-signing` 环境只允许 `v*` 标签读取，选分支会在签名任务失败。

### 四段式架构与最小权限隔离

```text
prepare (ubuntu-latest, contents: read)
   ├─ 校验 tag 严格符合无前导零 vX.Y.Z
   ├─ 前置检查 gh release view（同名 Release 已存在则立即中止）
   ├─ 检出 refs/tags/<tag>，核验与根 package.json 版本一致
   └─ 输出 tag / version / commit_sha
        │
        ▼
build 矩阵 (needs: [prepare], fail-fast: false, contents: read)
   ├─ macos-arm64 (macos-15)        ─► XKeel_<v>_aarch64.dmg + XKeel_<v>_aarch64.app.tar.gz   + SHA256SUMS.macos-arm64
   ├─ macos-x64   (macos-15-intel)  ─► XKeel_<v>_x64.dmg + XKeel_<v>_x64.app.tar.gz           + SHA256SUMS.macos-x64
   ├─ linux-x64   (ubuntu-24.04)    ─► XKeel_<v>_amd64.AppImage + XKeel_<v>_amd64.deb         + SHA256SUMS.linux-x64
   └─ windows-x64 (windows-latest)  ─► XKeel_<v>_x64-setup.exe                                + SHA256SUMS.windows-x64
   （全员复验 HEAD == commit_sha 与 uname -m，跑全量真机沙箱测试、双 crate 门禁与自包含验包后独立上传 Artifact）
        │
        ▼
sign (needs: [prepare, build], ubuntu-latest, contents: read, environment: release-signing)
   ├─ 按 4 个目标子目录下载本轮 Artifact（启用 digest-mismatch: error）
   ├─ 拒绝未知目录/多余文件/符号链接/空文件/CR 换行；重跑时按目标自动选取最新 attempt
   ├─ 逐目标执行 sha256sum -c --strict，按文件名排序合并生成并复验 7 行统一 SHA256SUMS
   ├─ 下载固定 SHA-256 的官方预编译 tauri-cli，签名 4 个更新包并绑定版本号（不安装依赖、不编译代码）
   └─ 用应用内置公钥逐个核对签名后写出 latest.json，上传唯一的最终 Artifact
        │
        ▼
publish (needs: [prepare, build, sign], ubuntu-latest, contents: write)
   ├─ 不检出仓库代码，只下载 sign 产出的最终 Artifact，复验文件清单、SHA256SUMS 与 latest.json
   ├─ 最终执行 gh release view 防覆盖门禁
   └─ 一次性 gh release create --verify-tag 严格白名单上传 9 个文件（绝不上传 SHA256SUMS.* 碎片）
```

### 安全红线

- **零浮动依赖**：所有 GitHub Actions 均固定完整 40 位 commit SHA（`actions/checkout`、`actions/setup-node`、`actions/upload-artifact`、`actions/download-artifact`），零第三方 Action。
- **更新签名密钥**：唯一的自定义密钥 `TAURI_SIGNING_PRIVATE_KEY`（及其密码）存在 `release-signing` 环境，仅 `v*` 标签可用，且只注入 `sign` 任务的签名步骤。更换密钥须同步改 `tauri.conf.json` 的 `pubkey`，且旧版本将无法自动更新到新密钥签的版本。
- **权限最小化**：顶层强制 `permissions: {}`；所有拉代码、装依赖、跑测试与打包步骤都限制在 `contents: read`；仅独立、不检出代码的 `publish` job 拥有 `contents: write`。
- **防表达式注入**：所有 `${{ ... }}` 变量均通过 `env:` 传递并在 Shell 中加双引号引用，严禁直接拼接到 `run:` 脚本。
- **防 TOCTOU 与防覆盖**：`prepare` 锁定标签对应的 40 位 `commit_sha`，各 `build` 节点二次核对 `git rev-parse HEAD`；`prepare` 提前快检且 `publish` 再次通过 `gh release view` 阻止同名 Release 被静默覆盖。

### 三端安装校验与安全提示

- **SHA-256 校验**：将所下载安装包与统一 `SHA256SUMS` 置于同一目录：
  - macOS：`shasum -a 256 -c --ignore-missing SHA256SUMS`
  - Linux：`sha256sum -c --ignore-missing SHA256SUMS`
  - Windows（PowerShell）：`Get-FileHash .\XKeel_<version>_x64-setup.exe -Algorithm SHA256` 并比对 `SHA256SUMS` 对应行
- **Linux `bubblewrap` 前提**：Linux 端默认沙箱依赖系统 `bubblewrap`（`.deb` 已声明 `Recommends: bubblewrap`），缺失或被 AppArmor 限制时 fail-closed 并输出安装指引。
- **未签名系统拦截说明**：当前维持免费分发方案（无 Apple 公证 / 无 Windows EV 商业证书），首次打开被 macOS Gatekeeper 或 Windows SmartScreen 拦截时，请先核对 `SHA256SUMS` 确认一致，再分别通过 **系统设置 → 隐私与安全性 → 仍要打开** 或 **更多信息 → 仍要运行** 放行。
- **升级与备份**：v0.4.0 起可在应用内更新（`.deb` 除外）；手动升级前请先退出正在运行的 XKeel；若新版包含数据库迁移，Daemon 启动前会自动备份原 SQLite 数据库到运行态目录的 `backups/` 下。

---

## 4. 停用与回滚

- **临时停用**：在 GitHub 的 **Actions** 对应工作流菜单中选择 **Disable workflow**。
- **单目标摘除或回滚**：若某平台 runner（如 `macos-15-intel` 未来退役迁移或上游镜像异常）出现故障，须同时从矩阵、`sign` 的 `EXPECTED_TARGETS` 与签名文件列表、`publish` 的 `UPLOAD_FILES` 与平台数量检查、`packages/desktop/scripts/update-package.ts` 的 `updatePackages()` 及其测试中移除该目标（只改一处会在签名或发布时失败；移除后该平台用户暂时无法在应用内更新），或通过 `git revert` 撤销涉及 `.github/workflows/` 的提交，不影响其余平台发版。
- **误发 Release 处理**：在 GitHub 的 **Releases** 页面手工删除误发布的 Release；若问题源自标签本身，应删除错误标签并修正代码后发布新版本标签，避免覆盖用户已下载的既有版本。
