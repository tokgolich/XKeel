//! Daemon 从哪来（Phase 3c 独立安装包设计 §7.1）：
//! - release：安装包内的官方 Node + 打包后的 Daemon（`Contents/Resources/runtime/`），与本机 Node、仓库无关；
//! - dev（`cargo run` / `desktop:dev`）：本机 Node 跑仓库里的 TS 源码，改了立即生效。
//!
//! 包内文件缺失时报错，不回退到本机 Node（避免悄悄跑另一个版本）。

use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Runtime {
    pub node: PathBuf,
    pub entry: PathBuf,
    pub cwd: PathBuf,
    /// 设了就作为 MINKGO_WEB_DIR 传给 Daemon；dev 模式由 Daemon 自己找仓库里的产物
    pub web_dir: Option<PathBuf>,
}

/// 安装包必须带齐的文件（与 scripts/prepare-bundle.ts 的白名单一致）
pub const BUNDLED_FILES: [&str; 4] = [
    "node",
    "daemon/main.mjs",
    "daemon/claude-hook.mjs",
    "web/index.html",
];

/// release：`runtime_dir` 是 `<Resources>/runtime`；工作目录用 HOME（不在 App 包里写任何东西）
pub fn packaged(runtime_dir: &Path, home: &Path) -> Result<Runtime, String> {
    if let Some(missing) = BUNDLED_FILES
        .iter()
        .find(|f| !runtime_dir.join(f).is_file())
    {
        return Err(format!("安装包不完整：缺少 runtime/{missing}"));
    }
    Ok(Runtime {
        node: runtime_dir.join("node"),
        entry: runtime_dir.join("daemon/main.mjs"),
        cwd: home.to_path_buf(),
        web_dir: Some(runtime_dir.join("web")),
    })
}

/// dev：本机 Node + 仓库源码
pub fn from_repo(repo: &Path, node: PathBuf) -> Runtime {
    Runtime {
        node,
        entry: repo.join("packages/daemon/src/main.ts"),
        cwd: repo.to_path_buf(),
        web_dir: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("minkgo-rt-{}-{name}", std::process::id()));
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
        assert_eq!(rt.node, dir.join("node"));
        assert_eq!(rt.entry, dir.join("daemon/main.mjs"));
        assert_eq!(rt.cwd, PathBuf::from("/Users/boss"));
        assert_eq!(rt.web_dir, Some(dir.join("web")));

        // 逐个删掉：每一个缺失都要报出来（Hook 缺失尤其不能放过）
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
    fn repo_runtime_uses_source_and_lets_daemon_find_web() {
        let rt = from_repo(Path::new("/repo"), PathBuf::from("/opt/homebrew/bin/node"));
        assert_eq!(rt.entry, PathBuf::from("/repo/packages/daemon/src/main.ts"));
        assert_eq!(rt.cwd, PathBuf::from("/repo"));
        assert_eq!(rt.web_dir, None);
    }
}
