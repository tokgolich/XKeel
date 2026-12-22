//! 桌面壳启动环境解析（多平台规格 AC-6 / design.md §3.4）：
//! - macOS / Linux：GUI 启动的 App 往往只有极简 PATH，跑一次登录 Shell 读白名单变量（PATH / HOME / LANG），再补常见目录；
//! - Windows：跳过登录 Shell，直接读取进程合并后的 PATH / USERPROFILE / PATHEXT，用 `split_paths` + `PATHEXT` 查找可执行文件。

#[cfg(unix)]
use std::io::Read;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::{Command, Stdio};
use std::time::Duration;
#[cfg(unix)]
use std::time::Instant;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellEnv {
    pub path: String,
    pub home: String,
    pub lang: Option<String>,
    /// 登录 Shell 解析失败时为 Some(原因)，界面上提示（Windows 跳过登录 Shell，固定 None）
    pub warning: Option<String>,
}

#[cfg(target_os = "macos")]
const FALLBACK_DIRS: &[&str] = &["~/.local/bin", "/opt/homebrew/bin", "/usr/local/bin"];
#[cfg(all(unix, not(target_os = "macos")))]
const FALLBACK_DIRS: &[&str] = &["~/.local/bin", "/usr/local/bin", "/usr/bin", "/bin"];

#[cfg(windows)]
const DEFAULT_PATHEXT: &str = ".COM;.EXE;.BAT;.CMD";

/// 合并 PATH：使用原生路径分隔符保留原顺序去重，再补上常见安装目录（不存在的也补，无害）
pub fn merge_path(base: &str, home: &str) -> String {
    #[cfg(unix)]
    {
        let extra: Vec<PathBuf> = FALLBACK_DIRS
            .iter()
            .map(|d| PathBuf::from(d.replacen('~', home, 1)))
            .collect();
        merge_path_native(base, &extra, false)
    }

    #[cfg(windows)]
    {
        let mut extra = Vec::new();
        if !home.is_empty() {
            extra.push(PathBuf::from(format!(r"{home}\AppData\Roaming\npm")));
        }
        if let Ok(pf) = std::env::var("ProgramFiles") {
            let trimmed = pf.trim().trim_end_matches(['\\', '/']);
            if !trimmed.is_empty() {
                extra.push(PathBuf::from(format!(r"{trimmed}\nodejs")));
            }
        }
        merge_path_native(base, &extra, true)
    }
}

fn merge_path_native(base: &str, extra: &[PathBuf], case_insensitive: bool) -> String {
    let mut out: Vec<PathBuf> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for p in std::env::split_paths(base).chain(extra.iter().cloned()) {
        if p.as_os_str().is_empty() {
            continue;
        }
        let key = if case_insensitive {
            p.to_string_lossy().to_ascii_lowercase()
        } else {
            p.to_string_lossy().into_owned()
        };
        if !seen.contains(&key) {
            seen.push(key);
            out.push(p);
        }
    }
    std::env::join_paths(&out)
        .ok()
        .and_then(|s| s.into_string().ok())
        .unwrap_or_else(|| {
            let sep = if cfg!(windows) { ";" } else { ":" };
            out.iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join(sep)
        })
}

/// 解析 Unix 登录 Shell `printf '%s\0%s\0%s\0'` 的输出
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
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

/// 选择 Unix 登录 Shell：优先 `$SHELL`（需为存在的绝对路径），macOS 回退 `/bin/zsh`，Linux 兼容 `/bin/bash` 与 `/bin/sh`。
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
pub fn choose_login_shell(
    env_shell: Option<&str>,
    is_macos: bool,
    exists: impl Fn(&str) -> bool,
) -> String {
    if let Some(s) = env_shell
        .map(str::trim)
        .filter(|s| s.starts_with('/') && exists(s))
    {
        return s.to_owned();
    }
    let fallbacks: &[&str] = if is_macos {
        &["/bin/zsh", "/bin/bash", "/bin/sh"]
    } else {
        &["/bin/bash", "/usr/bin/bash", "/bin/sh"]
    };
    fallbacks
        .iter()
        .copied()
        .find(|s| exists(s))
        .unwrap_or("/bin/sh")
        .to_owned()
}

#[cfg(unix)]
pub fn resolve(timeout: Duration) -> ShellEnv {
    let home = std::env::var("HOME").unwrap_or_default();
    let env_shell = std::env::var("SHELL").ok();
    let shell = choose_login_shell(env_shell.as_deref(), cfg!(target_os = "macos"), |p| {
        Path::new(p).is_file()
    });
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

#[cfg(windows)]
pub fn resolve(_timeout: Duration) -> ShellEnv {
    let home = std::env::var("USERPROFILE")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| std::env::var("HOME").ok())
        .unwrap_or_default();
    let base_path = std::env::var("PATH").unwrap_or_default();
    ShellEnv {
        path: merge_path(&base_path, &home),
        home,
        lang: std::env::var("LANG").ok().filter(|l| !l.is_empty()),
        warning: None,
    }
}

#[cfg(unix)]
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

/// 在 PATH 里找可执行文件（Unix 检查执行权限位；Windows 按 `split_paths` + `PATHEXT` 查找）
#[cfg(unix)]
pub fn which(name: &str, path: &str) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    if name.is_empty() {
        return None;
    }
    std::env::split_paths(path)
        .filter(|d| !d.as_os_str().is_empty())
        .map(|d| d.join(name))
        .find(|p| {
            p.metadata()
                .map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
                .unwrap_or(false)
        })
}

#[cfg(windows)]
pub fn which(name: &str, path: &str) -> Option<PathBuf> {
    let pathext = std::env::var("PATHEXT").unwrap_or_else(|_| DEFAULT_PATHEXT.into());
    which_with_pathext(name, path, &pathext)
}

/// 按 Windows `PATH`（`;` 分隔 / 原生 `split_paths`）与 `PATHEXT` 顺序查找可执行文件（全平台可单测）。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub fn which_with_pathext(name: &str, path: &str, pathext: &str) -> Option<PathBuf> {
    if name.is_empty() {
        return None;
    }
    let dirs: Vec<PathBuf> = if cfg!(windows) {
        std::env::split_paths(path)
            .filter(|d| !d.as_os_str().is_empty())
            .collect()
    } else {
        path.split(';')
            .filter(|d| !d.is_empty())
            .map(PathBuf::from)
            .collect()
    };
    let has_ext = Path::new(name).extension().is_some();
    let exts: Vec<String> = pathext
        .split(';')
        .map(str::trim)
        .filter(|e| !e.is_empty())
        .map(|e| {
            if e.starts_with('.') {
                e.to_owned()
            } else {
                format!(".{e}")
            }
        })
        .collect();

    for dir in dirs {
        if has_ext {
            let exact = dir.join(name);
            if exact.is_file() {
                return Some(exact);
            }
            continue;
        }
        for ext in &exts {
            let lower = dir.join(format!("{name}{}", ext.to_ascii_lowercase()));
            if lower.is_file() {
                return Some(lower);
            }
            let candidate = dir.join(format!("{name}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        let bare = dir.join(name);
        if bare.is_file() {
            return Some(bare);
        }
    }
    None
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
        #[cfg(target_os = "macos")]
        assert_eq!(
            merge_path("/usr/bin:/opt/homebrew/bin:/usr/bin:", "/Users/a"),
            "/usr/bin:/opt/homebrew/bin:/Users/a/.local/bin:/usr/local/bin"
        );
        #[cfg(all(unix, not(target_os = "macos")))]
        assert_eq!(
            merge_path("/usr/bin:/usr/local/bin:/usr/bin:", "/home/a"),
            "/usr/bin:/usr/local/bin:/home/a/.local/bin:/bin"
        );
        #[cfg(windows)]
        {
            let merged = merge_path(r"C:\Windows\System32;c:\windows\system32;", r"C:\Users\a");
            let parts: Vec<PathBuf> = std::env::split_paths(&merged).collect();
            assert_eq!(parts[0], PathBuf::from(r"C:\Windows\System32"));
            assert_eq!(
                parts
                    .iter()
                    .filter(|p| p
                        .to_string_lossy()
                        .eq_ignore_ascii_case(r"C:\Windows\System32"))
                    .count(),
                1
            );
            assert!(parts
                .iter()
                .any(|p| p == Path::new(r"C:\Users\a\AppData\Roaming\npm")));
        }
    }

    #[test]
    fn chooses_login_shell_across_unix_platforms() {
        assert_eq!(
            choose_login_shell(Some("/bin/zsh"), true, |p| p == "/bin/zsh"),
            "/bin/zsh"
        );
        assert_eq!(
            choose_login_shell(Some("/nonexistent/shell"), false, |p| p == "/bin/bash"),
            "/bin/bash"
        );
        assert_eq!(
            choose_login_shell(None, false, |p| p == "/bin/sh"),
            "/bin/sh"
        );
        assert_eq!(
            choose_login_shell(Some("relative-sh"), false, |_| true),
            "/bin/bash"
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
    fn resolves_host_environment() {
        let env = resolve(Duration::from_secs(10));
        #[cfg(unix)]
        {
            assert!(
                env.path.contains("/usr/bin") || env.path.contains("/bin"),
                "{env:?}"
            );
            assert!(!env.home.is_empty());
        }
        #[cfg(windows)]
        {
            assert!(!env.path.is_empty(), "{env:?}");
            assert!(env.warning.is_none());
        }
    }

    #[cfg(unix)]
    #[test]
    fn which_finds_sh() {
        assert!(which("sh", "/nonexistent:/bin:/usr/bin").is_some());
        assert!(which("definitely-not-a-binary-xyz", "/bin:/usr/bin").is_none());
    }

    #[test]
    fn which_with_pathext_resolves_windows_executables() {
        let base = std::env::temp_dir().join(format!("xkeel-pathext-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let dir1 = base.join("bin1");
        let dir2 = base.join("bin2");
        std::fs::create_dir_all(&dir1).unwrap();
        std::fs::create_dir_all(&dir2).unwrap();
        std::fs::write(dir1.join("tool.cmd"), "echo hi").unwrap();
        std::fs::write(dir2.join("node.exe"), "mz").unwrap();
        let path_env = format!("{};{}", dir1.display(), dir2.display());

        assert_eq!(
            which_with_pathext("node", &path_env, ".COM;.EXE;.BAT;.CMD"),
            Some(dir2.join("node.exe"))
        );
        assert_eq!(
            which_with_pathext("node.exe", &path_env, ".COM;.EXE;.BAT;.CMD"),
            Some(dir2.join("node.exe"))
        );
        assert_eq!(
            which_with_pathext("tool", &path_env, ".COM;.EXE;.BAT;.CMD"),
            Some(dir1.join("tool.cmd"))
        );
        assert_eq!(
            which_with_pathext("missing", &path_env, ".COM;.EXE;.BAT;.CMD"),
            None
        );
        std::fs::remove_dir_all(&base).unwrap();
    }
}
