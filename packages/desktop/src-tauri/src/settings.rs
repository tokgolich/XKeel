//! 桌面壳设置：`<app_config_dir>/desktop.json`（macOS 为 ~/Library/Application Support/dev.xkeel.desktop/）。
//! 3a 不提供设置界面：默认值即可自用，需要时手改该文件。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// XKeel 仓库根目录（用它的 packages/daemon 与 packages/web/dist）；默认取编译时的仓库位置
    pub repo_dir: Option<PathBuf>,
    /// 固定端口，保证 localStorage（主题、栏位开关）不丢
    pub port: u16,
    /// 公司目录；不填沿用 Daemon 自己的规则（XKEEL_COMPANY_DIR → 指针文件 → ~/XKeel/company）
    pub company_dir: Option<PathBuf>,
    /// 3b 才用：IDE 白名单里的一项；默认不设（老板 2026-12-03 决定）
    pub ide: Option<String>,
    /// 是否自动后台检查 GitHub Release 新版本（缺省 true，兼容旧 desktop.json）
    #[serde(default = "default_true")]
    pub check_updates: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            repo_dir: None,
            port: 3737,
            company_dir: None,
            ide: None,
            check_updates: true,
        }
    }
}

/// 编译时的仓库根（packages/desktop/src-tauri → ../../..）
pub fn compiled_repo_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..")
}

pub fn is_repo(dir: &Path) -> bool {
    dir.join("packages/daemon/src/main.ts").is_file()
}

impl Settings {
    pub fn load(file: &Path) -> Result<Self, String> {
        match std::fs::read_to_string(file) {
            Ok(s) => {
                serde_json::from_str(&s).map_err(|e| format!("{} 格式错误：{e}", file.display()))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(format!("读取 {} 失败：{e}", file.display())),
        }
    }

    /// 实际使用的仓库目录：设置里的优先，否则编译时位置；规范化后必须真的是 XKeel 仓库
    pub fn repo(&self) -> Result<PathBuf, String> {
        let dir = self.repo_dir.clone().unwrap_or_else(compiled_repo_dir);
        let dir = dir
            .canonicalize()
            .map_err(|_| format!("仓库目录不存在：{}", dir.display()))?;
        let dir = crate::platform::strip_verbatim_prefix(&dir);
        if is_repo(&dir) {
            Ok(dir)
        } else {
            Err(format!(
                "{} 不是 XKeel 仓库（缺少 packages/daemon/src/main.ts）",
                dir.display()
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_and_partial_json() {
        let s: Settings = serde_json::from_str(r#"{"port":4000}"#).unwrap();
        assert_eq!(
            s,
            Settings {
                port: 4000,
                ..Settings::default()
            }
        );
        assert_eq!(Settings::default().port, 3737);
        assert_eq!(Settings::default().ide, None, "默认不设 IDE");
        assert!(Settings::default().check_updates, "默认启用后台更新检查");
        assert!(
            s.check_updates,
            "缺少 checkUpdates 字段时兼容旧配置默认 true"
        );
        let disabled: Settings = serde_json::from_str(r#"{"checkUpdates":false}"#).unwrap();
        assert!(!disabled.check_updates);
        let serialized = serde_json::to_string(&disabled).unwrap();
        assert!(serialized.contains(r#""checkUpdates":false"#));
    }

    #[test]
    fn missing_file_is_default_and_bad_json_errors() {
        let dir = std::env::temp_dir().join(format!("xkeel-settings-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(
            Settings::load(&dir.join("nope.json")).unwrap(),
            Settings::default()
        );
        let bad = dir.join("bad.json");
        std::fs::write(&bad, "{port:").unwrap();
        assert!(Settings::load(&bad).unwrap_err().contains("格式错误"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn compiled_repo_is_this_repo() {
        assert!(Settings::default().repo().is_ok());
        let s = Settings {
            repo_dir: Some(std::env::temp_dir()),
            ..Settings::default()
        };
        assert!(s.repo().unwrap_err().contains("不是 XKeel 仓库"));
    }
}
