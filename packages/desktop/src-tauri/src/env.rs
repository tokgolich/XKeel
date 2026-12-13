//! 从 Finder 启动的 App 只有极简 PATH，找不到 claude / codex / node。
//! 这里跑一次登录 Shell 取 PATH / HOME / LANG（白名单，不读取也不打印其他变量），再补上常见安装目录。

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellEnv {
    pub path: String,
    pub home: String,
    pub lang: Option<String>,
    /// 登录 Shell 解析失败时为 Some(原因)，界面上提示
    pub warning: Option<String>,
}

const FALLBACK_DIRS: [&str; 3] = ["~/.local/bin", "/opt/homebrew/bin", "/usr/local/bin"];

/// 合并 PATH：保留原顺序去重，再补上常见安装目录（不存在的也补，无害）
pub fn merge_path(base: &str, home: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    let extra = FALLBACK_DIRS.iter().map(|d| d.replacen('~', home, 1));
    for p in base.split(':').map(str::to_owned).chain(extra) {
        if !p.is_empty() && !out.contains(&p) {
            out.push(p);
        }
    }
    out.join(":")
}

/// 解析 `printf '%s\0%s\0%s\0'` 的输出
pub fn parse_printf(out: &[u8]) -> Option<(String, String, String)> {
    let s = std::str::from_utf8(out).ok()?;
    let mut it = s.split('\0');
    let path = it.next()?.to_owned();
    let home = it.next()?.to_owned();
    let lang = it.next()?.to_owned();
    if path.is_empty() || home.is_empty() {
        return None;
    }
    Some((path, home, lang))
}

pub fn resolve(timeout: Duration) -> ShellEnv {
    let home = std::env::var("HOME").unwrap_or_default();
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| s.starts_with('/'))
        .unwrap_or_else(|| "/bin/zsh".into());
    let base_path = std::env::var("PATH").unwrap_or_default();
    match run_login_shell(&shell, timeout) {
        Ok((path, h, lang)) => ShellEnv {
            path: merge_path(&path, &h),
            home: h,
            lang: Some(lang).filter(|l| !l.is_empty()),
            warning: None,
        },
        Err(why) => ShellEnv {
            path: merge_path(&base_path, &home),
            home,
            lang: std::env::var("LANG").ok(),
            warning: Some(why),
        },
    }
}

fn run_login_shell(shell: &str, timeout: Duration) -> Result<(String, String, String), String> {
    let mut child = Command::new(shell)
        .args([
            "-l",
            "-c",
            r#"printf '%s\0%s\0%s\0' "$PATH" "$HOME" "$LANG""#,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("无法启动登录 Shell {shell}：{e}"))?;
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("登录 Shell 超过 {} 秒没有返回", timeout.as_secs()));
            }
        }
    }
    let mut out = Vec::new();
    child
        .stdout
        .take()
        .ok_or("没有输出")?
        .read_to_end(&mut out)
        .map_err(|e| e.to_string())?;
    parse_printf(&out).ok_or_else(|| "登录 Shell 输出无法解析".into())
}

/// 在 PATH 里找可执行文件
pub fn which(name: &str, path: &str) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    path.split(':')
        .filter(|d| !d.is_empty())
        .map(|d| Path::new(d).join(name))
        .find(|p| {
            p.metadata()
                .map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
                .unwrap_or(false)
        })
}

/// `node --version` 的主版本号（如 "v26.13.0" → 26）
pub fn node_major(version_output: &str) -> Option<u32> {
    version_output
        .trim()
        .strip_prefix('v')?
        .split('.')
        .next()?
        .parse()
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_and_dedups() {
        assert_eq!(
            merge_path("/usr/bin:/opt/homebrew/bin:/usr/bin:", "/Users/a"),
            "/usr/bin:/opt/homebrew/bin:/Users/a/.local/bin:/usr/local/bin"
        );
    }

    #[test]
    fn parses_shell_output() {
        assert_eq!(
            parse_printf(b"/a:/b\0/Users/x\0zh_CN.UTF-8\0"),
            Some(("/a:/b".into(), "/Users/x".into(), "zh_CN.UTF-8".into()))
        );
        assert_eq!(
            parse_printf(b"/a\0/h\0\0").map(|t| t.2),
            Some(String::new())
        );
        assert_eq!(parse_printf(b"\0/h\0x\0"), None, "PATH 为空不可信");
        assert_eq!(parse_printf(b"only-one"), None);
        assert_eq!(parse_printf(&[0xff, 0xfe, 0]), None);
    }

    #[test]
    fn node_versions() {
        assert_eq!(node_major("v26.13.0\n"), Some(26));
        assert_eq!(node_major("v8.0.0"), Some(8));
        assert_eq!(node_major("26.1"), None);
    }

    #[test]
    fn resolves_real_login_shell() {
        let env = resolve(Duration::from_secs(10));
        assert!(env.path.contains("/usr/bin"), "{env:?}");
        assert!(!env.home.is_empty());
    }

    #[test]
    fn which_finds_sh() {
        assert!(which("sh", "/nonexistent:/bin").is_some());
        assert!(which("definitely-not-a-binary-xyz", "/bin:/usr/bin").is_none());
    }
}
