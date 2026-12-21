# packages/desktop — XKeel 桌面壳（Tauri v2，macOS）

设计与决策：[Phase 3：Tauri v2 桌面壳设计](../../docs/20261203-Phase3-Tauri桌面壳设计.md)、[Phase 3c：独立安装包设计](../../docs/20261203-Phase3c-独立安装包设计.md)（均为 A 档，老板 2026-12-03 确认）。

桌面壳**不复制任何业务逻辑**：它把 Daemon 作为子进程拉起（宿主模式），用原生窗口加载 Daemon 同源提供的控制台，并自动登录。浏览器模式照常可用。

Daemon 从哪来（`src-tauri/src/runtime.rs`）：
- **安装包（release）**：用包内 `Contents/Resources/runtime/` 里的官方 Node、打包后的 Daemon 和控制台，不依赖本机 Node 和仓库。缺了任何一个文件，就显示「安装包不完整」，不会回退到本机 Node。
- **开发（`desktop:dev`）**：用本机 Node 运行仓库里的 TS 源码，改完立即生效。

## 安装（dmg）

1. 打开 `XKeel_<版本>_aarch64.dmg`，把 XKeel 拖进「应用程序」。只支持 Apple 芯片的 Mac。
2. 现在是 ad-hoc 签名，没有经过 Apple 公证（设计 E5）。在本机构建的包可以直接打开。拷到别的 Mac 上，第一次打开会被系统拦下，需要到「系统设置 → 隐私与安全性」点「仍要打开」。
3. claude / codex / agy 要另外安装并登录，XKeel 不带这些工具。
4. 升级：退出 XKeel，用新版 App 替换旧版。如果新版带有数据库迁移，Daemon 会先把数据库备份到 `<运行态目录>/backups/`（详见 Daemon README）。

## 环境

- Rust stable（`rustup`；安装时用了 `--no-modify-path`，命令在 `~/.cargo/bin`，`cargo.sh` 会自动找到）
- Tauri CLI：`cargo install tauri-cli --version '^2' --locked`（不进 npm 依赖、不动锁文件）
- Node.js ≥ 26：用来构建；开发模式下也用它运行 Daemon（从登录 Shell 的 PATH 里找 `node`，并补上 `~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin`）
- 开发模式要先在仓库根目录运行 `npm run build`；`desktop:build` 会自己构建 Web
- 打包时会从 nodejs.org 下载一次官方 Node（约 31MB），用写死在 `scripts/prepare-bundle.ts` 里的 SHA256 校验，之后缓存在 `packages/desktop/.cache/`

## 命令（仓库根目录）

| 命令 | 作用 |
| --- | --- |
| `npm run desktop:check` | `cargo fmt --check` + `clippy -D warnings` + `cargo test`（不进默认 `npm run check`，没装 Rust 的机器照样全绿） |
| `npm run desktop:dev` | 编译并直接运行（debug） |
| `npm run desktop:build` | 构建 Web → `scripts/prepare-bundle.ts`（下载并校验 Node、用 rolldown 打包 Daemon、拷贝控制台、生成第三方许可证）→ 打出 `XKeel.app` 和 `XKeel_<版本>_aarch64.dmg`（ad-hoc 签名）→ `codesign --verify --deep --strict` → 对 `.app` 里的运行时跑 bundle-check |
| `npm run desktop:bundle-check` | 不开窗口，检查安装包资源：文件白名单（不能有 sourcemap、凭据、node_modules）、Node 版本和原签名、Hook 遇错拒绝、用包内运行时跑全套宿主协议测试、控制台冒烟测试。设 `XKEEL_BUNDLE_DIR` 可以检查别处的运行时目录 |

调试时可以在启动前设置 `XKEEL_DATA_DIR`、`XKEEL_COMPANY_DIR`、`XKEEL_ADAPTERS` 等变量，壳会原样传给 Daemon（例如指向临时目录、`XKEEL_ADAPTERS=none` 不用真实工具）。

## 结构

| 文件 | 职责 |
| --- | --- |
| `src-tauri/src/main.rs` | 窗口（透明标题栏、`data-host` 与 HostBridge 注入）、HostBridge 6 个命令（工作区 3 项 + 更新检查 3 项）、角标与通知、菜单栏图标菜单、关窗口隐藏 / 退出确认、Daemon 事件处理与自动重启上限（10 分钟 2 次） |
| `src-tauri/src/updater.rs` | 轻量更新检查器（方案 A）：调用系统 `/usr/bin/curl` 只读查 `tokgolich/XKeel` 最新正式 Release（HTTPS + ETag/304 + 256KB 上限 + 数值 SemVer + `.dmg` 资产过滤 + 固定官方 URL 白名单 + 单飞与 30 秒冷却） |
| `src-tauri/src/bridge.rs` | HostBridge 校验：taskId 必须是 UUID；工作区路径由壳用只读密钥查 Daemon，规范化后必须在 `<dataDir>/worktrees/` 下；外链只放行 http/https；IDE 白名单 |
| `src-tauri/src/watcher.rs` | 只读密钥订阅 SSE（只当变化信号）→ 节流 2 秒拉收件箱 → 比较差异：Dock 角标、新审批 / 新问题的系统通知 |
| `src-tauri/src/daemon.rs` | 拉起 / 监管 Daemon 子进程：私有 stdin/stdout、日志、优雅关闭（shutdown → SIGTERM → SIGKILL） |
| `src-tauri/src/protocol.rs` | 宿主协议行解析与校验、日志打码 |
| `src-tauri/src/runtime.rs` | Daemon 从哪来：安装包内的运行时，或开发模式下的本机 Node + 仓库源码 |
| `src-tauri/src/env.rs` | 解析登录 Shell 的 PATH / HOME / LANG（Daemon 要靠它找到 claude 等工具）；开发模式下找 `node` |
| `src-tauri/tauri.bundle.conf.json` | 只在打包时合并进配置：`bundle-resources/` → `runtime/`、app + dmg、ad-hoc 签名（不影响 dev / check） |
| `scripts/prepare-bundle.ts` / `scripts/bundle-check.ts` | 准备安装包资源 / 验收安装包资源 |
| `src-tauri/src/settings.rs` | `desktop.json` 设置 |
| `src-tauri/src/http.rs` | 只连 127.0.0.1 的极简 GET（只读密钥查 overview / inbox / tasks） |
| `src-tauri/src/logs.rs` | Daemon 日志（打码、保留 7 天） |
| `ui/` | 壳自带的本地页面：启动中、错误页（只认固定错误码，文案写死） |

## 设置与日志

- 设置：`~/Library/Application Support/dev.xkeel.desktop/desktop.json`（可选；3a 没有设置界面）：
  ```json
  { "repoDir": "/path/to/XKeel", "port": 3737, "companyDir": "/path/to/company", "ide": null, "checkUpdates": true }
  ```
  `repoDir` 只在开发模式下使用，默认取编译时的仓库位置；`port` 固定才能保住主题与栏位偏好；`ide` 默认不设，可选 `vscode` / `cursor` / `zed` / `xcode` / `terminal`，设了才出现「在 IDE 打开」（白名单外的值当作没设）；`checkUpdates` 缺省为 `true`（设为 `false` 关闭后台自动检查，仍可在托盘/状态条手动检查；设置环境变量 `XKEEL_UPDATE_CHECK=off` 可彻底关闭更新检查）。
- 日志：`~/Library/Logs/dev.xkeel.desktop/daemon-<启动时间>.log`，登录 nonce 已打码；菜单栏「查看日志」会在 Finder 中定位。

## 安全要点

- 窗口直接加载 `http://127.0.0.1:<port>`：Cookie、CSP、Host / Origin 校验与浏览器模式完全一致。
- 远程源（Daemon 页面）只拿到拖动窗口的两个内置权限 + `reveal_task` / `open_task_in_ide` / `open_external` / `get_update_state` / `check_for_updates` / `open_update_page` 六个命令（`build.rs` 登记 + 能力 `allow-*`，spike 实测不登记会被拒）；不给通知、fs、shell 等插件权限，也不放宽网页外网 CSP。
- 网页只能传 taskId 或 http(s) URL；路径由壳查 Daemon 再校验，打开用 `open` 的参数数组，不经 Shell；更新检查由 Rust 壳通过 `/usr/bin/curl` 参数数组只读访问固定 GitHub Release API，不上传本机信息或凭据，`open_update_page` 不接受网页传入 URL，仅打开壳内校验过的 `https://github.com/tokgolich/XKeel/releases/tag/vX.Y.Z` 官方页面。
- 通知只写员工名和工具名，不放命令参数与员工原文（会出现在锁屏上）。
- 不开 App Sandbox（会让 Daemon 的 `sandbox-exec` 失效）。

## 行为

- 关窗口 = 隐藏，Daemon 继续干活；点 Dock 图标或菜单栏「打开 XKeel」恢复。
- 退出（菜单栏「退出 XKeel」或 ⌘Q）：有员工在跑任务或对话时弹原生确认框；之后优雅关闭 Daemon。
- 壳被强杀：Daemon 发现 stdin 关闭后自行退出。
- 端口被占用：显示错误页，不自动重试。
- 会话过期（12 小时）：菜单栏「重新登录」。
- 收件箱有待办时 Dock 显示角标，菜单栏显示「收件箱（N）」；新的待审批 / 待回答在窗口不在前台时弹系统通知，点通知跳到该任务。
- 更新提醒（方案 A，仅检查不静默替换）：安装包模式下启动 15 秒后首查、之后每 6 小时自动检查 GitHub 最新正式 Release（须含 `.dmg` 资产，开发模式默认不后台轮询）；发现新版本时，托盘菜单切换为可点击的「发现新版本 vX.Y.Z — 前往下载」、工作台底部状态条高亮更新胶囊（点击弹出升级指引弹窗，确认「前往 GitHub 下载」才开浏览器），且窗口未聚焦时同版本最多弹 1 次系统通知。
