# packages/desktop — XKeel 桌面壳（Tauri v2，macOS / Linux / Windows）

设计与决策：[Phase 3：Tauri v2 桌面壳设计](../../docs/20261203-Phase3-Tauri桌面壳设计.md)、[Phase 3c：独立安装包设计](../../docs/20261203-Phase3c-独立安装包设计.md)（3c-1 为 macOS arm64 独立包，3c-3 经 `ADR-0002` 扩展至全 4 平台）。

桌面壳**不复制任何业务逻辑**：它把 Daemon 作为子进程拉起（宿主模式），用原生窗口加载 Daemon 同源提供的控制台，并自动登录。浏览器模式照常可用。

Daemon 从哪来（`src-tauri/src/runtime.rs`）：
- **安装包（release）**：用包内 `<Resources>/runtime/` 里的官方 Node（Unix 为 `node`、Windows 为 `node.exe` + `xkeel-win-sandbox.exe`）、打包后的 Daemon 和控制台，不依赖本机 Node 和仓库。缺了任何一个文件，就显示「安装包不完整」，不会回退到本机 Node。
- **开发（`desktop:dev`）**：用本机 Node 运行仓库里的 TS 源码，改完立即生效。

## 安装（全 4 平台）

所有平台均请先用 Release 附带的 `SHA256SUMS` 校验完整性；`claude` / `codex` / `agy` 需另外安装并登录，XKeel 不带这些工具。

### macOS（Apple Silicon `aarch64` & Intel `x64`）
1. Apple Silicon 下载 `XKeel_<版本>_aarch64.dmg`，Intel Mac 下载 `XKeel_<版本>_x64.dmg`，打开后将 **XKeel.app** 拖入「应用程序」。
2. 当前为 ad-hoc 签名，未经 Apple 公证（设计 E5）。首次从外部下载打开会被 Gatekeeper 拦截，前往「系统设置 → 隐私与安全性」点击 **仍要打开** 即可放行。
3. 升级：先退出 XKeel，再用新版 App 覆盖；若有数据库迁移，Daemon 会自动备份原库至 `<运行态目录>/backups/`。

### Linux（`x86_64`，预留 `arm64`）
1. 提供 `XKeel_<版本>_amd64.AppImage`（`chmod +x` 后直接运行）与 `XKeel_<版本>_amd64.deb`（`sudo apt install ./XKeel_<版本>_amd64.deb`，已声明 `Recommends: bubblewrap`）。
2. **OS 沙箱运行前提**：Linux 默认 `guarded` / `auto_in_sandbox` 模式强制使用系统 `bubblewrap`（`bwrap`）隔离（缺失或被 AppArmor 限制非特权 userns 时严格 fail-closed 报错并给出修复指引，绝不静默裸奔）；请先安装 `sudo apt install bubblewrap`（或对应发行版包管理器）。

### Windows（`x86_64`）
1. 下载并运行 NSIS 安装包 `XKeel_<版本>_x64-setup.exe`（默认当前用户目录安装，无需管理员权限），随包内嵌官方 `node.exe` 与原生 Rust 沙箱辅助程序 `xkeel-win-sandbox.exe`（Restricted Token + Low Integrity + Job Object 进程树隔离 + 防休眠/电源检测）。
2. 当前安装包未购买付费 EV 代码签名证书，首次运行会被 Windows SmartScreen 拦截；请先使用 `Get-FileHash XKeel_<版本>_x64-setup.exe -Algorithm SHA256` 核对 `SHA256SUMS`，再点击「更多信息 → 仍要运行」放行。

## 环境

- Rust stable（`rustup`；`scripts/cargo.ts` 会自动探测 `PATH` 与 `~/.cargo/bin` / `%USERPROFILE%\.cargo\bin`）
- Tauri CLI：`cargo install tauri-cli --version '=2.13.0' --locked`（不进 npm 依赖、不动锁文件）
- Linux 构建系统依赖：`libwebkit2gtk-4.1-dev`、`libayatana-appindicator3-dev`、`librsvg2-dev`、`patchelf`、`libssl-dev`、`libgtk-3-dev` 与 `bubblewrap`
- Node.js ≥ 26（全平台随包统一 `v26.13.0`）：构建与开发模式运行 Daemon
- 开发模式要先在仓库根目录运行 `npm run build`；`desktop:build` 会自己构建 Web
- 打包时会从 nodejs.org 下载官方 Node（`.tar.xz` 或 Windows `.zip`），用写死在 `scripts/prepare-bundle.ts` 全 5 目标表中的 SHA-256 校验，之后缓存在 `packages/desktop/.cache/`

## 命令（仓库根目录）

| 命令 | 作用 |
| --- | --- |
| `npm run desktop:check` | 经跨平台 `scripts/cargo.ts check` 对 `src-tauri` 与 `win-sandbox` 双 crate 执行 `cargo fmt --check` + `clippy --all-targets -- -D warnings` + `cargo test`（不进默认 `npm run check`） |
| `npm run desktop:dev` | 编译并直接运行（debug） |
| `npm run desktop:build` | 构建 Web → Windows 先编译 `win-sandbox`（`--release --locked`）→ `scripts/prepare-bundle.ts`（按目标校验官方 Node、rolldown 打包 Daemon、拷贝控制台与许可证）→ 按平台配置打包（macOS `.app`+`.dmg` / Linux `.AppImage`+`.deb` / Windows NSIS `setup.exe`）→ macOS 验签 / Linux `dpkg-deb` 核验 → `bundle-check` |
| `npm run desktop:bundle-check` | 不开窗口，检查安装包资源：跨平台文件白名单（无 sourcemap / 凭据 / `node_modules`）、包内 Node 版本与 macOS 原签名、Windows `xkeel-win-sandbox.exe --version`/`--power-status`、Hook fail-closed、宿主协议全套子进程测试与控制台冒烟测试 |

调试时可以在启动前设置 `XKEEL_DATA_DIR`、`XKEEL_COMPANY_DIR`、`XKEEL_ADAPTERS` 等变量，壳会原样传给 Daemon（例如指向临时目录、`XKEEL_ADAPTERS=none` 不用真实工具）。

## 结构

| 文件 | 职责 |
| --- | --- |
| `src-tauri/src/main.rs` | 窗口（macOS 条件透明标题栏、`data-host`/`data-platform` 与 HostBridge 注入）、HostBridge 7 个命令、角标与通知、托盘菜单、关窗口隐藏 / 退出确认、Daemon 监管与自动重启上限（10 分钟 2 次） |
| `src-tauri/src/platform.rs` | 跨平台系统集成：`tauri-plugin-dialog` 退出确认与目录选择框（网页不能指定起始路径或选项，同一时刻只开一个）、三端定位目录（`open -R` / D-Bus & `xdg-open` / `explorer.exe /select,`）、安全外链打开（Windows 走 `rundll32 url.dll,FileProtocolHandler`，禁 `cmd /c start`）、三端 IDE 白名单与 Windows `\\?\` 逐字前缀清理 |
| `src-tauri/src/updater.rs` | 轻量更新检查器（方案 A，零 HTTP crate）：三端调用系统 `curl` / `System32\curl.exe` 只读查 `tokgolich/XKeel` 最新正式 Release（HTTPS + ETag/304 + 256KB 上限 + 数值 SemVer + **按 `(target_os, target_arch)` 精确资产匹配** + 固定官方 URL 白名单 + 单飞与 30 秒冷却） |
| `src-tauri/src/bridge.rs` | HostBridge 校验：taskId 必须是 UUID；工作区路径查 Daemon 并规范化（含剥离 `\\?\`）必须在 `<dataDir>/worktrees/` 下；外链只放行 http/https；IDE 白名单 |
| `src-tauri/src/watcher.rs` | 只读密钥订阅 SSE（只当变化信号）→ 节流 2 秒拉收件箱 → 比较差异：角标、新审批 / 新问题的系统通知 |
| `src-tauri/src/daemon.rs` | 拉起 / 监管 Daemon 子进程：私有 stdin/stdout、Windows `CREATE_NO_WINDOW` 与 `XKEEL_WIN_SANDBOX_BIN` 注入、Unix `--disable-sigusr1`、跨平台优雅关闭 |
| `src-tauri/src/protocol.rs` | 宿主协议行解析与校验、日志打码 |
| `src-tauri/src/runtime.rs` | Daemon 运行时解析：安装包内运行时（Windows 必查 `node.exe` 与 `xkeel-win-sandbox.exe` fail-closed）或开发模式源码 |
| `src-tauri/src/env.rs` | macOS/Linux 登录 Shell 解析 PATH / HOME / LANG；Windows 直接读原生 `PATH` / `USERPROFILE` / `PATHEXT` |
| `src-tauri/tauri.bundle.{macos,linux,windows}.conf.json` | 按平台拆分的打包增量配置（保留 `tauri.bundle.conf.json` 为 macOS 兼容别名） |
| `win-sandbox/` | Windows 独立原生 Rust Helper Crate（`xkeel-win-sandbox.exe`，`windows-sys`）：Restricted Token + Low Integrity + RAII 标签恢复 + Job Object `KILL_ON_JOB_CLOSE` + `--sleep-guard` + `--power-status` |
| `scripts/{cargo,prepare-bundle,bundle-check}.ts` | 跨平台 Cargo 入口 / 全 5 目标打包资源准备 / 跨平台安装包验收 |
| `src-tauri/src/settings.rs` | `desktop.json` 设置 |
| `src-tauri/src/http.rs` | 只连 127.0.0.1 的极简 GET（只读密钥查 overview / inbox / tasks） |
| `src-tauri/src/logs.rs` | Daemon 日志（打码、保留 7 天） |
| `ui/` | 壳自带的本地页面：启动中、错误页（只认固定错误码，跨平台文案） |

## 设置与日志

- 设置文件（`desktop.json`，可选）：
  - macOS：`~/Library/Application Support/dev.xkeel.desktop/desktop.json`
  - Linux：`${XDG_CONFIG_HOME:-~/.config}/dev.xkeel.desktop/desktop.json`
  - Windows：`%APPDATA%\dev.xkeel.desktop\desktop.json`
  ```json
  { "repoDir": "/path/to/XKeel", "port": 3737, "companyDir": "/path/to/company", "ide": null, "checkUpdates": true }
  ```
  `repoDir` 只在开发模式下使用；`port` 固定才能保住主题与栏位偏好；`ide` 默认不设，可选 `vscode` / `cursor` / `zed` / `xcode` / `terminal`；`checkUpdates` 缺省为 `true`（环境变量 `XKEEL_UPDATE_CHECK=off` 可彻底急停关闭）。
- 日志目录（`daemon-<启动时间>.log`，登录 nonce 已打码；托盘「查看日志」在系统文件管理器中定位）：
  - macOS：`~/Library/Logs/dev.xkeel.desktop/`
  - Linux：`${XDG_DATA_HOME:-~/.local/share}/dev.xkeel.desktop/logs/`
  - Windows：`%LOCALAPPDATA%\dev.xkeel.desktop\logs\`

## 安全要点

- 窗口直接加载 `http://127.0.0.1:<port>`：Cookie、CSP、Host / Origin 校验与浏览器模式完全一致。
- 远程源（Daemon 页面）只拿到拖动窗口的两个内置权限 + `reveal_task` / `open_task_in_ide` / `open_external` / `get_update_state` / `check_for_updates` / `open_update_page` 六个命令；`tauri-plugin-dialog` 仅限宿主 Rust 侧退出确认调用，绝不向远程页面开放插件权限。
- 网页只能传 taskId 或 http(s) URL；所有外部进程调用严格走参数数组不经 Shell；更新检查由 Rust 壳通过系统 `curl` / `System32\curl.exe` 只读访问固定 GitHub Release API，`open_update_page` 不接受网页传入 URL，仅打开壳内校验过的官方 Release 页面。
- 通知只写员工名和工具名，不放命令参数与员工原文（会出现在锁屏上）。
- macOS 不开 App Sandbox（会让 Daemon 的 `sandbox-exec` 失效）。

## 行为

- 关窗口 = 隐藏，Daemon 继续干活；点击托盘图标 / Dock 图标或「打开 XKeel」恢复。
- 退出（托盘「退出 XKeel」或 ⌘Q / Alt+F4）：有员工在跑任务或对话时弹出跨平台原生确认框；之后优雅关闭 Daemon。
- 壳被强杀：Daemon 发现 stdin 关闭后自行退出。
- 端口被占用：显示错误页，不自动重试。
- 会话过期（12 小时）：托盘「重新登录」。
- 收件箱有待办时显示角标与「收件箱（N）」；新的待审批 / 待回答在窗口不在前台时弹系统通知，点通知跳到该任务。
- 更新提醒（方案 A，仅检查不静默替换）：安装包模式下启动 15 秒后首查、之后每 6 小时自动检查 GitHub 最新正式 Release（**仅当远端包含匹配本机 `(os, arch)` 的安装包资产时才上报 `available`**，开发模式默认不后台轮询）；发现新版本时，托盘菜单切换为可点击的「发现新版本 vX.Y.Z — 前往下载」、侧栏底脚更新胶囊高亮，且窗口未聚焦时同版本最多弹 1 次系统通知。
