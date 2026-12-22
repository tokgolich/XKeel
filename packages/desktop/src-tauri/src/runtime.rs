//! Daemon 从哪来（Phase 3c 独立安装包设计 §7.1 + 多平台规格 AC-6/AC-7）：
//! - release：安装包内的官方 Node + 打包后的 Daemon（`<Resources>/runtime/`），与本机 Node、仓库无关；
//!   Windows 安装包还必须包含 `xkeel-win-sandbox.exe`，缺失即报错 fail-closed；
//! - dev（`cargo run` / `desktop:dev`）：本机 Node 跑仓库里的 TS 源码，改了立即生效。
//!
//! 包内文件缺失时报错，不回退到本机 Node（避免悄悄跑另一个版本）。

use std::path::{Path, PathBuf};

#[cfg(windows)]
pub const NODE_BIN: &str = "node.exe";
#[cfg(not(windows))]
pub const NODE_BIN: &str = "node";

pub const WIN_SANDBOX_BIN: &str = "xkeel-win-sandbox.exe";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Runtime {
    pub node: PathBuf,
    pub entry: PathBuf,
    pub cwd: PathBuf,
    /// 设了就作为 XKEEL_WEB_DIR 传给 Daemon；dev 模式由 Daemon 自己找仓库里的产物
    pub web_dir: Option<PathBuf>,
    /// Windows release 随附原生沙箱辅助程序；设了就作为 XKEEL_WIN_SANDBOX_BIN 传给 Daemon
    pub win_sandbox: Option<PathBuf>,
}

/// 安装包必须带齐的文件（与 scripts/prepare-bundle.ts 的白名单一致）
#[cfg(windows)]
pub const BUNDLED_FILES: [&str; 5] = [
    NODE_BIN,
    WIN_SANDBOX_BIN,
    "daemon/main.mjs",
    "daemon/claude-hook.mjs",
    "web/index.html",
];

#[cfg(not(windows))]
pub const BUNDLED_FILES: [&str; 4] = [
    NODE_BIN,
    "daemon/main.mjs",
    "daemon/claude-hook.mjs",
    "web/index.html",
];

#[cfg(test)]
const UNIX_BUNDLED_FILES: [&str; 4] = [
    "node",
    "daemon/main.mjs",
    "daemon/claude-hook.mjs",
    "web/index.html",
];

#[cfg(test)]
const WINDOWS_BUNDLED_FILES: [&str; 5] = [
    "node.exe",
    WIN_SANDBOX_BIN,
    "daemon/main.mjs",
    "daemon/claude-hook.mjs",
    "web/index.html",
];

fn build_packaged_runtime(
    runtime_dir: &Path,
    home: &Path,
    node_bin: &str,
    is_windows: bool,
) -> Runtime {
    let runtime_dir = crate::platform::strip_verbatim_prefix(runtime_dir);
    let home = crate::platform::strip_verbatim_prefix(home);
    let win_sandbox = is_windows.then(|| runtime_dir.join(WIN_SANDBOX_BIN));
    Runtime {
        node: runtime_dir.join(node_bin),
        entry: runtime_dir.join("daemon/main.mjs"),
        cwd: home,
        web_dir: Some(runtime_dir.join("web")),
        win_sandbox,
    }
}

fn packaged_with_files(
    runtime_dir: &Path,
    home: &Path,
    required: &[&str],
    node_bin: &str,
    is_windows: bool,
) -> Result<Runtime, String> {
    let runtime_dir = crate::platform::strip_verbatim_prefix(runtime_dir);
    let home = crate::platform::strip_verbatim_prefix(home);
    if let Some(missing) = required.iter().find(|f| !runtime_dir.join(f).is_file()) {
        return Err(format!("安装包不完整：缺少 runtime/{missing}"));
    }
    Ok(build_packaged_runtime(
        &runtime_dir,
        &home,
        node_bin,
        is_windows,
    ))
}

/// 按目标平台校验安装包运行时目录（供跨平台单测直接覆盖 Windows fail-closed 与 Unix 路径）。
#[cfg(test)]
pub fn packaged_for(runtime_dir: &Path, home: &Path, is_windows: bool) -> Result<Runtime, String> {
    if is_windows {
        packaged_with_files(runtime_dir, home, &WINDOWS_BUNDLED_FILES, "node.exe", true)
    } else {
        packaged_with_files(runtime_dir, home, &UNIX_BUNDLED_FILES, "node", false)
    }
}

/// release：`runtime_dir` 是 `<Resources>/runtime`；工作目录用 HOME/USERPROFILE（不在 App 包里写任何东西）
pub fn packaged(runtime_dir: &Path, home: &Path) -> Result<Runtime, String> {
    packaged_with_files(runtime_dir, home, &BUNDLED_FILES, NODE_BIN, cfg!(windows))
}

/// dev：本机 Node + 仓库源码
pub fn from_repo(repo: &Path, node: PathBuf) -> Runtime {
    let repo = crate::platform::strip_verbatim_prefix(repo);
    let node = crate::platform::strip_verbatim_prefix(&node);
    Runtime {
        node,
        entry: repo.join("packages/daemon/src/main.ts"),
        cwd: repo,
        web_dir: None,
        win_sandbox: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("xkeel-rt-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn packaged_requires_every_bundled_file() {
        let dir = tmp("full");
        for f in BUNDLED_FILES {
            let p = dir.join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, "x").unwrap();
        }
        let rt = packaged(&dir, Path::new("/Users/boss")).unwrap();
        assert_eq!(rt.node, dir.join(NODE_BIN));
        assert_eq!(rt.entry, dir.join("daemon/main.mjs"));
        assert_eq!(rt.cwd, PathBuf::from("/Users/boss"));
        assert_eq!(rt.web_dir, Some(dir.join("web")));
        if cfg!(windows) {
            assert_eq!(rt.win_sandbox, Some(dir.join(WIN_SANDBOX_BIN)));
        } else {
            assert_eq!(rt.win_sandbox, None);
        }

        // 逐个删掉：每一个缺失都要报出来（Hook 与 Windows 沙箱缺失尤其不能放过）
        for f in BUNDLED_FILES {
            let p = dir.join(f);
            std::fs::rename(&p, dir.join("moved")).unwrap();
            let err = packaged(&dir, Path::new("/tmp")).unwrap_err();
            assert!(err.contains(f), "{err}");
            std::fs::rename(dir.join("moved"), &p).unwrap();
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn windows_packaged_requires_node_exe_and_win_sandbox_fail_closed() {
        let dir = tmp("win-pkg");
        for f in WINDOWS_BUNDLED_FILES {
            let p = dir.join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, "x").unwrap();
        }
        let rt = packaged_for(&dir, Path::new(r"C:\Users\boss"), true).unwrap();
        assert_eq!(rt.node, dir.join("node.exe"));
        assert_eq!(rt.win_sandbox, Some(dir.join(WIN_SANDBOX_BIN)));

        // 缺少 xkeel-win-sandbox.exe 必须 fail-closed 报错
        std::fs::remove_file(dir.join(WIN_SANDBOX_BIN)).unwrap();
        let err = packaged_for(&dir, Path::new(r"C:\Users\boss"), true).unwrap_err();
        assert!(err.contains(WIN_SANDBOX_BIN), "{err}");

        // 恢复沙箱但缺 node.exe 同样报错
        std::fs::write(dir.join(WIN_SANDBOX_BIN), "x").unwrap();
        std::fs::remove_file(dir.join("node.exe")).unwrap();
        let err = packaged_for(&dir, Path::new(r"C:\Users\boss"), true).unwrap_err();
        assert!(err.contains("node.exe"), "{err}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn packaged_runtime_strips_windows_verbatim_prefix_from_resource_dir_and_home() {
        let rt = build_packaged_runtime(
            Path::new(r"\\?\C:\Program Files\XKeel\runtime"),
            Path::new(r"\\?\C:\Users\boss"),
            "node.exe",
            true,
        );
        assert_eq!(
            rt.node,
            PathBuf::from(r"C:\Program Files\XKeel\runtime").join("node.exe")
        );
        assert_eq!(
            rt.entry,
            PathBuf::from(r"C:\Program Files\XKeel\runtime").join("daemon/main.mjs")
        );
        assert_eq!(rt.cwd, PathBuf::from(r"C:\Users\boss"));
        assert_eq!(
            rt.web_dir,
            Some(PathBuf::from(r"C:\Program Files\XKeel\runtime").join("web"))
        );
        assert_eq!(
            rt.win_sandbox,
            Some(PathBuf::from(r"C:\Program Files\XKeel\runtime").join(WIN_SANDBOX_BIN))
        );
        for p in [
            rt.node.as_path(),
            rt.entry.as_path(),
            rt.cwd.as_path(),
            rt.web_dir.as_deref().unwrap(),
            rt.win_sandbox.as_deref().unwrap(),
        ] {
            assert!(
                !p.to_string_lossy().starts_with(r"\\?\"),
                "Runtime 路径不得携带 \\\\?\\ 前缀：{p:?}"
            );
        }

        let unc = build_packaged_runtime(
            Path::new(r"\\?\UNC\fileserver\share\XKeel\runtime"),
            Path::new(r"\\?\UNC\fileserver\home\boss"),
            "node.exe",
            true,
        );
        assert_eq!(
            unc.node,
            PathBuf::from(r"\\fileserver\share\XKeel\runtime").join("node.exe")
        );
        assert_eq!(unc.cwd, PathBuf::from(r"\\fileserver\home\boss"));
    }

    #[test]
    fn repo_runtime_uses_source_and_lets_daemon_find_web() {
        let rt = from_repo(Path::new("/repo"), PathBuf::from("/opt/homebrew/bin/node"));
        assert_eq!(rt.entry, PathBuf::from("/repo/packages/daemon/src/main.ts"));
        assert_eq!(rt.cwd, PathBuf::from("/repo"));
        assert_eq!(rt.web_dir, None);
        assert_eq!(rt.win_sandbox, None);
    }
}
