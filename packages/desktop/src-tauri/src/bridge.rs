//! HostBridge（设计 §7）：网页能调的命令只收 taskId 或 http(s) URL，其余不收参数（如选择目录）。
//! 路径一律由壳用只读密钥向 Daemon 查，再校验必须在 `<dataDir>/worktrees/` 下——网页没法指定任意路径。

use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::http;
use crate::platform;
use crate::protocol::Ready;

/// IDE 白名单：设置里的 key → macOS `open -a` 的 App 名、界面上的名字。默认不设（老板 2026-12-03 决定）
pub const IDE_APPS: [(&str, &str, &str); 5] = [
    ("vscode", "Visual Studio Code", "VS Code"),
    ("cursor", "Cursor", "Cursor"),
    ("zed", "Zed", "Zed"),
    ("xcode", "Xcode", "Xcode"),
    ("terminal", "Terminal", "终端"),
];

pub fn ide(key: &str) -> Option<(&'static str, &'static str)> {
    IDE_APPS
        .iter()
        .find(|(k, _, _)| *k == key)
        .map(|(_, app, label)| (*app, *label))
}

/// Daemon 的任务 id 是 UUID
pub fn valid_task_id(id: &str) -> bool {
    id.len() == 36
        && id.char_indices().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_hexdigit(),
        })
}

/// 规范化后（解开符号链接、.. 与 Windows `\\?\` 前缀）必须是 `<dataDir>/worktrees/` 下的已存在目录
pub fn check_worktree(path: &Path, data_dir: &Path) -> Result<PathBuf, String> {
    let root = platform::strip_verbatim_prefix(
        &data_dir
            .join("worktrees")
            .canonicalize()
            .map_err(|_| "还没有任何工作区".to_string())?,
    );
    let p = platform::strip_verbatim_prefix(
        &path
            .canonicalize()
            .map_err(|_| "工作区目录已不存在（任务可能已清理）".to_string())?,
    );
    if p == root || !p.starts_with(&root) {
        return Err("工作区不在 XKeel 的 worktrees 目录下，已拒绝".into());
    }
    if !p.is_dir() {
        return Err("工作区不是目录".into());
    }
    Ok(p)
}

/// 只放行 http / https，且必须有主机名
pub fn check_external(url: &str) -> Result<String, String> {
    platform::validate_open_url(url)
}

/// 用只读密钥查任务的工作区路径并校验
pub fn task_worktree(ready: &Ready, task_id: &str) -> Result<PathBuf, String> {
    if !valid_task_id(task_id) {
        return Err("任务 id 不合法".into());
    }
    let key_file = Path::new(&ready.read_key_file);
    let key =
        std::fs::read_to_string(key_file).map_err(|_| "读不到 Daemon 只读密钥".to_string())?;
    let (status, body) = http::get(
        ready.port,
        &format!("/api/tasks/{task_id}"),
        key.trim(),
        Duration::from_secs(3),
    )?;
    if status != 200 {
        return Err(format!("查询任务失败（HTTP {status}）"));
    }
    let v: serde_json::Value =
        serde_json::from_str(&body).map_err(|_| "Daemon 返回格式不对".to_string())?;
    let wt = v["task"]["worktreePath"]
        .as_str()
        .ok_or("这个任务还没有工作区")?;
    let data_dir = key_file.parent().ok_or("只读密钥路径不对")?;
    check_worktree(Path::new(wt), data_dir)
}

pub fn reveal(path: &Path) -> Result<(), String> {
    platform::reveal_path(path)
}

pub fn open_in(ide_key: &str, path: &Path) -> Result<(), String> {
    platform::open_in_ide(ide_key, path)
}

pub fn open_url(url: &str) -> Result<(), String> {
    platform::open_url(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_ids() {
        assert!(valid_task_id("0b9a7c1e-3f2d-4c5b-9a8e-1d2c3b4a5f60"));
        assert!(!valid_task_id("0b9a7c1e-3f2d-4c5b-9a8e-1d2c3b4a5f6"));
        assert!(!valid_task_id("../../../../etc/passwd-aaaaaaaaaaaaaaaa"));
        assert!(!valid_task_id("0b9a7c1e_3f2d-4c5b-9a8e-1d2c3b4a5f60"));
        assert!(!valid_task_id("0b9a7c1e-3f2d-4c5b-9a8e-1d2c3b4a5f6g"));
    }

    #[test]
    fn worktree_must_stay_inside_root() {
        let base = std::env::temp_dir().join(format!("xkeel-bridge-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let data = base.join("data");
        let wt = data.join("worktrees/plan1/task1");
        let outside = base.join("outside");
        std::fs::create_dir_all(&wt).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(data.join("worktrees/plan1/file.txt"), "x").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, data.join("worktrees/plan1/escape")).unwrap();

        let ok_path = check_worktree(&wt, &data).unwrap();
        assert!(
            !ok_path.to_string_lossy().starts_with(r"\\?\"),
            "返回路径必须剥离 Windows 逐字前缀"
        );
        assert!(check_worktree(&data.join("worktrees/plan1/task1/../task1"), &data).is_ok());
        assert!(
            check_worktree(&data.join("worktrees"), &data)
                .unwrap_err()
                .contains("已拒绝"),
            "根目录本身不行"
        );
        assert!(
            check_worktree(&data.join("worktrees/../"), &data)
                .unwrap_err()
                .contains("已拒绝"),
            ".. 逃逸"
        );
        #[cfg(unix)]
        assert!(
            check_worktree(&data.join("worktrees/plan1/escape"), &data)
                .unwrap_err()
                .contains("已拒绝"),
            "符号链接逃逸"
        );
        assert!(
            check_worktree(&data.join("worktrees/plan1/file.txt"), &data)
                .unwrap_err()
                .contains("不是目录")
        );
        assert!(check_worktree(&data.join("worktrees/nope"), &data)
            .unwrap_err()
            .contains("不存在"));
        assert!(check_worktree(&outside, &data)
            .unwrap_err()
            .contains("已拒绝"));
        #[cfg(unix)]
        assert!(check_worktree(Path::new("/etc"), &data)
            .unwrap_err()
            .contains("已拒绝"));
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn external_links() {
        assert_eq!(
            check_external("https://example.com/a?b=1").unwrap(),
            "https://example.com/a?b=1"
        );
        assert!(check_external("http://127.0.0.1:3737/").is_ok());
        for bad in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "ftp://x.com",
            "-a Calculator",
            "x-apple.systempreferences:",
            "https://",
            "vscode://file/etc",
        ] {
            assert!(check_external(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn ide_whitelist() {
        assert_eq!(ide("vscode"), Some(("Visual Studio Code", "VS Code")));
        assert_eq!(ide("/Applications/Calculator.app"), None);
        assert_eq!(ide(""), None);
    }
}
