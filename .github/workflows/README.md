# XKeel macOS 手动构建

在 GitHub 的 **Actions → XKeel macOS DMG → Run workflow** 选择已审核的分支（通常为 `main`），再点击 **Run workflow**。提交、拉取请求和标签不会触发此工作流。单次任务最长 60 分钟，同一分支串行执行。

运行通过后，在该次运行的 **Artifacts** 下载 `XKeel-macOS-arm64-…` 压缩包。解压后，在包含 DMG 的目录执行 `shasum -a 256 -c SHA256SUMS`，应显示 `OK`。制品保存 7 天，公开仓库的制品可由有读取权限的登录用户下载。

构建环境为 Apple Silicon、Node.js 26.13.0、Rust stable 和 Tauri CLI 2.13.0。先执行项目检查与桌面壳检查，再调用[桌面构建脚本](../../packages/desktop/cargo.sh)生成应用、校验签名和运行时，最后验证磁盘映像。升级 Node.js 时同步核对 [prepare-bundle.ts](../../packages/desktop/scripts/prepare-bundle.ts) 的版本和哈希。

仅用于 Apple Silicon Mac 测试，使用 ad-hoc 签名，未经 Apple 公证。工作流不需要自定义密钥，不调用付费 Agent，不创建 Release。安装限制见[桌面端说明](../../packages/desktop/README.md)。如需停用，在该工作流菜单中选择 **Disable workflow**。
