//! 跨平台系统集成抽象（多平台规格 AC-6 / design.md §3.4）：
//! - 统一导出编译期平台与架构标识（`CURRENT_PLATFORM` / `CURRENT_ARCH`）；
//! - 清洗 Windows `canonicalize()` 产生的 `\\?\` 与 `\\?\UNC\` 逐字路径前缀；
//! - 原生目录选择框（网页不能传起始路径或选项）与退出确认对话框（`tauri-plugin-dialog`，替代 macOS 专属 `/usr/bin/osascript`）；
//! - 三端文件定位（macOS `open -R` / Linux `dbus-send`→`xdg-open` / Windows `explorer.exe /select,`）；
//! - 三端外部链接打开（macOS `open` / Linux `xdg-open` / Windows `rundll32.exe`，严禁 `cmd /c start`）；
//! - 三端白名单 IDE 启动（全参数数组，绝不经 Shell）。

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;
#[cfg(any(target_os = "linux", target_os = "windows"))]
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

/// 编译期宿主平台标识，注入前端 `data-platform` 与 `window.__XKEEL_HOST__.platform`
#[cfg(target_os = "macos")]
pub const CURRENT_PLATFORM: &str = "macos";
#[cfg(target_os = "linux")]
pub const CURRENT_PLATFORM: &str = "linux";
#[cfg(target_os = "windows")]
pub const CURRENT_PLATFORM: &str = "windows";
#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
pub const CURRENT_PLATFORM: &str = std::env::consts::OS;

/// 编译期 CPU 架构标识，注入前端 `window.__XKEEL_HOST__.arch`
#[cfg(target_arch = "aarch64")]
pub const CURRENT_ARCH: &str = "arm64";
#[cfg(target_arch = "x86_64")]
pub const CURRENT_ARCH: &str = "x64";
#[cfg(not(any(target_arch = "aarch64", target_arch = "x86_64")))]
pub const CURRENT_ARCH: &str = std::env::consts::ARCH;

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
pub const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;

/// 将 `std::env::consts::ARCH` 归一化为宿主桥接架构名（`arm64` / `x64`）
#[cfg_attr(not(test), allow(dead_code))]
pub fn normalize_arch(raw: &str) -> &str {
    match raw {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    }
}

/// Windows 下为后台子进程附加 `CREATE_NO_WINDOW` 标志隐藏黑窗；其他平台为空操作。
pub fn hide_console_window(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// 剥离 Windows `std::fs::canonicalize()` 产生的 `\\?\` 与 `\\?\UNC\` 逐字路径前缀：
/// - `\\?\C:\Users\boss\repo` → `C:\Users\boss\repo`
/// - `\\?\UNC\server\share\dir` → `\\server\share\dir`
/// - 非 Windows 路径、普通路径或 `\\?\Volume{...}` 等设备路径保持原样。
pub fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let Some(raw) = path.to_str() else {
        return path.to_path_buf();
    };
    let Some(rest) = raw.strip_prefix(r"\\?\") else {
        return path.to_path_buf();
    };
    if rest.len() > 4 && rest[..4].eq_ignore_ascii_case(r"UNC\") {
        return PathBuf::from(format!(r"\\{}", &rest[4..]));
    }
    let bytes = rest.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

/// 跨平台阻塞式退出确认弹窗（必须在非主线程调用，`quit_flow` 已运行在后台线程中）。
pub fn confirm_quit(app: &AppHandle, message: &str) -> bool {
    confirm(app, "退出 XKeel", message, "退出")
}

pub fn confirm_update(app: &AppHandle, message: &str) -> bool {
    confirm(app, "更新 XKeel", message, "重启更新")
}

fn confirm(app: &AppHandle, title: &str, message: &str, ok: &str) -> bool {
    app.dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            ok.into(),
            "取消".into(),
        ))
        .blocking_show()
}

static PICKING: AtomicBool = AtomicBool::new(false);

/// 同一时刻只开一个目录选择框，离开作用域时自动放开
struct PickGuard;

impl PickGuard {
    fn acquire() -> Result<Self, String> {
        if PICKING.swap(true, Ordering::SeqCst) {
            return Err("目录选择框已经打开".into());
        }
        Ok(Self)
    }
}

impl Drop for PickGuard {
    fn drop(&mut self) {
        PICKING.store(false, Ordering::SeqCst);
    }
}

/// 选中的目录 → 交给网页的路径：去掉 Windows 逐字前缀；不是 UTF-8 的路径 Daemon 用不了，直接说明
fn picked_path(path: &Path) -> Result<String, String> {
    strip_verbatim_prefix(path)
        .to_str()
        .map(str::to_owned)
        .ok_or_else(|| "目录名含有无法识别的字符，请换一个目录".into())
}

/// 阻塞式系统目录选择框（必须在非主线程调用）；用户取消返回 None
pub fn pick_directory(
    app: &AppHandle,
    parent: Option<&tauri::WebviewWindow>,
) -> Result<Option<String>, String> {
    let _guard = PickGuard::acquire()?;
    let mut dialog = app.dialog().file().set_title("选择 Git 仓库");
    if let Some(w) = parent {
        dialog = dialog.set_parent(w);
    }
    match dialog.blocking_pick_folder() {
        None => Ok(None),
        Some(picked) => {
            let path = picked
                .into_path()
                .map_err(|_| "没能读取选中的目录".to_string())?;
            picked_path(&path).map(Some)
        }
    }
}

/// 校验外部 URL：只允许含非空主机名、无控制字符/空白符的 `http://` 或 `https://` 链接。
pub fn validate_open_url(url: &str) -> Result<String, String> {
    if url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("链接包含非法控制字符或空白符".into());
    }
    let parsed: tauri::Url = url.parse().map_err(|_| "链接格式不对".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none_or(str::is_empty) {
        return Err("只能打开 http / https 链接".into());
    }
    Ok(parsed.to_string())
}

/// 将绝对路径编码为符合 RFC 8089 的 `file://` URI（对逗号、空格、百分号与非 ASCII 做百分号转义，
/// 避免 `dbus-send` 解析 `array:string:` 时被逗号拆分）。
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub fn path_to_file_uri(path: &Path) -> Option<String> {
    let raw = path.to_str()?;
    if !raw.starts_with('/') || raw.bytes().any(|b| b == 0 || b == b'\r' || b == b'\n') {
        return None;
    }
    let mut out = String::with_capacity(raw.len() + 16);
    out.push_str("file://");
    for &b in raw.as_bytes() {
        let safe = b.is_ascii_alphanumeric() || matches!(b, b'/' | b'-' | b'.' | b'_' | b'~');
        if safe {
            out.push(b as char);
        } else {
            out.push('%');
            const HEX: &[u8; 16] = b"0123456789ABCDEF";
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    Some(out)
}

/// 构造 Linux `dbus-send` 调用 `org.freedesktop.FileManager1.ShowItems` 的参数数组。
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub fn build_linux_dbus_reveal_args(file_uri: &str) -> Vec<String> {
    vec![
        "--session".into(),
        "--print-reply".into(),
        "--reply-timeout=2000".into(),
        "--dest=org.freedesktop.FileManager1".into(),
        "/org/freedesktop/FileManager1".into(),
        "org.freedesktop.FileManager1.ShowItems".into(),
        format!("array:string:{file_uri}"),
        "string:".into(),
    ]
}

/// Linux `dbus-send` 失败回退 `xdg-open` 时的目标父目录。
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub fn reveal_fallback_dir(path: &Path) -> &Path {
    path.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(path)
}

/// 构造 Windows `explorer.exe` 绝对路径（`%SystemRoot%\explorer.exe`）。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub fn windows_explorer_path(system_root: Option<&str>) -> PathBuf {
    let root = normalize_windows_system_root(system_root);
    PathBuf::from(format!(r"{root}\explorer.exe"))
}

/// 构造 Windows `explorer.exe` 原始参数 `/select,"<stripped_path>"`（配合 `CommandExt::raw_arg` 使用）：
/// 仅包裹路径部分以正确支持含空格路径，并严格拒绝 `"`、`\r`、`\n`、`\0`、其他控制字符及以 `\` 结尾的路径（防引号逃逸与注入）。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub fn windows_reveal_raw_arg(path: &Path) -> Result<OsString, String> {
    let clean = strip_verbatim_prefix(path);
    let raw = clean
        .to_str()
        .ok_or_else(|| "路径包含无法编码的字符".to_string())?;
    if raw.is_empty()
        || raw.contains(['"', '\r', '\n', '\0'])
        || raw.chars().any(char::is_control)
        || raw.ends_with('\\')
    {
        return Err("路径包含非法字符或以反斜杠结尾，已拒绝定位".into());
    }
    Ok(OsString::from(format!("/select,\"{raw}\"")))
}

/// 构造 Windows `rundll32.exe` 绝对路径（`%SystemRoot%\System32\rundll32.exe`）。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub fn windows_rundll32_path(system_root: Option<&str>) -> PathBuf {
    let root = normalize_windows_system_root(system_root);
    PathBuf::from(format!(r"{root}\System32\rundll32.exe"))
}

/// 构造 Windows `rundll32.exe` 打开外部链接的参数数组（严禁经 `cmd /c start`）。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub fn windows_open_url_args(url: &str) -> Result<[String; 2], String> {
    let safe_url = validate_open_url(url)?;
    Ok(["url.dll,FileProtocolHandler".into(), safe_url])
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn normalize_windows_system_root(system_root: Option<&str>) -> &str {
    system_root
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(r"C:\Windows")
        .trim_end_matches(['\\', '/'])
}

/// 在系统文件管理器中定位并显示目标路径（不经 Shell）。
pub fn reveal_path(path: &Path) -> Result<(), String> {
    let clean = strip_verbatim_prefix(path);

    #[cfg(target_os = "macos")]
    {
        run_status(
            Command::new("/usr/bin/open").arg("-R").arg(&clean),
            "在 Finder 中显示失败",
        )
    }

    #[cfg(target_os = "linux")]
    {
        if let Some(uri) = path_to_file_uri(&clean) {
            let dbus_bin = resolve_linux_bin("/usr/bin/dbus-send", "dbus-send");
            let ok = Command::new(dbus_bin)
                .args(build_linux_dbus_reveal_args(&uri))
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
            if ok {
                return Ok(());
            }
        }
        let parent = reveal_fallback_dir(&clean);
        let xdg_bin = resolve_linux_bin("/usr/bin/xdg-open", "xdg-open");
        run_status(
            Command::new(xdg_bin)
                .arg(parent)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null()),
            "在文件管理器中显示失败（需要 dbus-send 或 xdg-open）",
        )
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let raw_arg = windows_reveal_raw_arg(&clean)?;
        let sys_root = std::env::var("SystemRoot").ok();
        let explorer = windows_explorer_path(sys_root.as_deref());
        let mut cmd = Command::new(explorer);
        cmd.raw_arg(raw_arg)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // explorer.exe 委托给已有资源管理器进程时可能返回退出码 1，因此以成功拉起进程为准
        cmd.spawn()
            .map(|_| ())
            .map_err(|e| format!("无法在资源管理器中显示：{e}"))
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = clean;
        Err("当前系统不支持定位本地路径".into())
    }
}

/// 在系统默认浏览器中打开已校验的外部链接（严禁经 Shell）。
pub fn open_url(url: &str) -> Result<(), String> {
    let safe_url = validate_open_url(url)?;

    #[cfg(target_os = "macos")]
    {
        run_status(
            Command::new("/usr/bin/open").arg(&safe_url),
            "无法打开外部链接",
        )
    }

    #[cfg(target_os = "linux")]
    {
        let xdg_bin = resolve_linux_bin("/usr/bin/xdg-open", "xdg-open");
        run_status(
            Command::new(xdg_bin)
                .arg(&safe_url)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null()),
            "无法打开外部链接（需要 xdg-open）",
        )
    }

    #[cfg(target_os = "windows")]
    {
        let sys_root = std::env::var("SystemRoot").ok();
        let rundll32 = windows_rundll32_path(sys_root.as_deref());
        let args = windows_open_url_args(&safe_url)?;
        let mut cmd = Command::new(rundll32);
        cmd.args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        hide_console_window(&mut cmd);
        cmd.spawn()
            .map(|_| ())
            .map_err(|e| format!("无法通过系统浏览器打开链接：{e}"))
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = safe_url;
        Err("当前系统不支持打开外部链接".into())
    }
}

/// Linux 白名单 IDE 可执行文件名探测表（固定字面量，绝不经 Shell）。
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub fn linux_ide_candidates(ide_key: &str) -> Result<&'static [&'static str], String> {
    match ide_key {
        "vscode" => Ok(&["code", "code-insiders", "codium"]),
        "cursor" => Ok(&["cursor"]),
        "zed" => Ok(&["zed", "zeditor"]),
        "terminal" => Ok(&[
            "x-terminal-emulator",
            "gnome-terminal",
            "konsole",
            "xfce4-terminal",
            "alacritty",
            "kitty",
            "wezterm",
            "foot",
            "xterm",
        ]),
        "xcode" => Err("Xcode 仅支持 macOS".into()),
        _ => Err("不支持的 IDE（不在白名单内）".into()),
    }
}

/// Windows 白名单 IDE 候选安装绝对路径（仅 `.exe`，不调 `.cmd` 防 Shell 注入）。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub fn windows_ide_candidate_paths(
    ide_key: &str,
    local_app_data: Option<&str>,
    program_files: Option<&str>,
    program_files_x86: Option<&str>,
    system_root: Option<&str>,
) -> Result<(Vec<PathBuf>, &'static [&'static str]), String> {
    let join_win = |base: Option<&str>, rel: &str| -> Option<PathBuf> {
        let root = base
            .map(str::trim)
            .filter(|s| !s.is_empty())?
            .trim_end_matches(['\\', '/']);
        Some(PathBuf::from(format!(r"{root}\{rel}")))
    };
    let mut paths = Vec::new();
    match ide_key {
        "vscode" => {
            if let Some(p) = join_win(local_app_data, r"Programs\Microsoft VS Code\Code.exe") {
                paths.push(p);
            }
            if let Some(p) = join_win(program_files, r"Microsoft VS Code\Code.exe") {
                paths.push(p);
            }
            if let Some(p) = join_win(program_files_x86, r"Microsoft VS Code\Code.exe") {
                paths.push(p);
            }
            Ok((paths, &["Code.exe"]))
        }
        "cursor" => {
            if let Some(p) = join_win(local_app_data, r"Programs\cursor\Cursor.exe") {
                paths.push(p);
            }
            if let Some(p) = join_win(local_app_data, r"Programs\Cursor\Cursor.exe") {
                paths.push(p);
            }
            if let Some(p) = join_win(program_files, r"cursor\Cursor.exe") {
                paths.push(p);
            }
            if let Some(p) = join_win(program_files, r"Cursor\Cursor.exe") {
                paths.push(p);
            }
            Ok((paths, &["Cursor.exe"]))
        }
        "zed" => {
            if let Some(p) = join_win(local_app_data, r"Programs\Zed\Zed.exe") {
                paths.push(p);
            }
            if let Some(p) = join_win(program_files, r"Zed\Zed.exe") {
                paths.push(p);
            }
            Ok((paths, &["Zed.exe", "zed.exe"]))
        }
        "terminal" => {
            if let Some(p) = join_win(local_app_data, r"Microsoft\WindowsApps\wt.exe") {
                paths.push(p);
            }
            let sys = normalize_windows_system_root(system_root);
            paths.push(PathBuf::from(format!(
                r"{sys}\System32\WindowsPowerShell\v1.0\powershell.exe"
            )));
            Ok((paths, &["wt.exe", "pwsh.exe"]))
        }
        "xcode" => Err("Xcode 仅支持 macOS".into()),
        _ => Err("不支持的 IDE（不在白名单内）".into()),
    }
}

/// 通过固定白名单在对应 IDE 或终端中打开工作区目录（全参数数组，绝不经 Shell）。
pub fn open_in_ide(ide_key: &str, path: &Path) -> Result<(), String> {
    let (macos_app, label) =
        crate::bridge::ide(ide_key).ok_or_else(|| "不支持的 IDE（不在白名单内）".to_string())?;
    let clean = strip_verbatim_prefix(path);

    #[cfg(target_os = "macos")]
    {
        let _ = label;
        run_status(
            Command::new("/usr/bin/open")
                .args(["-a", macos_app])
                .arg(&clean),
            "系统没能打开（App 可能没装）",
        )
    }

    #[cfg(target_os = "linux")]
    {
        let _ = macos_app;
        let candidates = linux_ide_candidates(ide_key)?;
        let raw_path = std::env::var("PATH").unwrap_or_default();
        let home = std::env::var("HOME").unwrap_or_default();
        let search_path = crate::env::merge_path(&raw_path, &home);
        let bin = candidates
            .iter()
            .find_map(|name| crate::env::which(name, &search_path))
            .ok_or_else(|| format!("未在 PATH 中找到 {label}（请确认已安装）"))?;
        let mut cmd = Command::new(bin);
        if ide_key == "terminal" {
            cmd.current_dir(&clean);
        } else {
            cmd.arg(&clean);
        }
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("无法启动 {label}：{e}"))
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let _ = macos_app;
        let local_app_data = std::env::var("LOCALAPPDATA").ok();
        let program_files = std::env::var("ProgramFiles").ok();
        let program_files_x86 = std::env::var("ProgramFiles(x86)").ok();
        let sys_root = std::env::var("SystemRoot").ok();
        let (candidate_paths, path_exes) = windows_ide_candidate_paths(
            ide_key,
            local_app_data.as_deref(),
            program_files.as_deref(),
            program_files_x86.as_deref(),
            sys_root.as_deref(),
        )?;
        let path_env = std::env::var("PATH").unwrap_or_default();
        let bin = candidate_paths
            .into_iter()
            .find(|p| p.is_file())
            .or_else(|| {
                path_exes
                    .iter()
                    .find_map(|exe| crate::env::which_with_pathext(exe, &path_env, ".EXE"))
            })
            .ok_or_else(|| format!("未找到 {label} 可执行文件（请确认已安装）"))?;

        let mut cmd = Command::new(&bin);
        let mut interactive_console = false;
        if ide_key == "terminal" {
            let is_wt = bin
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case("wt.exe"));
            if is_wt {
                cmd.arg("-d").arg(&clean);
            } else {
                cmd.current_dir(&clean);
                cmd.creation_flags(CREATE_NEW_CONSOLE);
                interactive_console = true;
            }
        } else {
            cmd.arg(&clean);
        }
        if !interactive_console {
            cmd.stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
        }
        cmd.spawn()
            .map(|_| ())
            .map_err(|e| format!("无法启动 {label}：{e}"))
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = (macos_app, label, clean);
        Err("当前系统不支持打开 IDE".into())
    }
}

#[cfg(target_os = "linux")]
fn resolve_linux_bin(abs: &'static str, fallback: &'static str) -> &'static str {
    if Path::new(abs).is_file() {
        abs
    } else {
        fallback
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn run_status(cmd: &mut Command, fail_msg: &str) -> Result<(), String> {
    match cmd.status() {
        Ok(s) if s.success() => Ok(()),
        Ok(_) => Err(fail_msg.into()),
        Err(e) => Err(format!("{fail_msg}：{e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_one_directory_dialog_at_a_time() {
        let first = PickGuard::acquire().unwrap();
        assert!(PickGuard::acquire().is_err());
        drop(first);
        assert!(PickGuard::acquire().is_ok(), "关掉后可以再开");
    }

    #[test]
    fn picked_path_is_clean_utf8() {
        assert_eq!(
            picked_path(Path::new("/tmp/我的 项目")).unwrap(),
            "/tmp/我的 项目"
        );
        assert_eq!(
            picked_path(Path::new(r"\\?\C:\code\app")).unwrap(),
            r"C:\code\app"
        );
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::ffi::OsStrExt;
            let bad = std::ffi::OsStr::from_bytes(b"/tmp/\xff");
            assert!(picked_path(Path::new(bad)).is_err());
        }
    }

    #[test]
    fn current_platform_and_arch_are_canonical() {
        assert!(
            matches!(CURRENT_PLATFORM, "macos" | "linux" | "windows"),
            "意外平台值：{CURRENT_PLATFORM}"
        );
        assert!(
            matches!(CURRENT_ARCH, "arm64" | "x64"),
            "意外架构值：{CURRENT_ARCH}"
        );
        assert_eq!(normalize_arch("aarch64"), "arm64");
        assert_eq!(normalize_arch("x86_64"), "x64");
        assert_eq!(normalize_arch("riscv64"), "riscv64");
    }

    #[test]
    fn strip_verbatim_prefix_handles_drive_unc_and_regular_paths() {
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\C:\Users\boss\repo")),
            PathBuf::from(r"C:\Users\boss\repo")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\d:\work\space dir")),
            PathBuf::from(r"d:\work\space dir")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\UNC\fileserver\share\worktrees\t1")),
            PathBuf::from(r"\\fileserver\share\worktrees\t1")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\unc\srv\shr")),
            PathBuf::from(r"\\srv\shr")
        );
        // 普通路径与设备命名空间保持原样
        assert_eq!(
            strip_verbatim_prefix(Path::new("/Users/boss/repo")),
            PathBuf::from("/Users/boss/repo")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"C:\Users\boss\repo")),
            PathBuf::from(r"C:\Users\boss\repo")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\server\share\dir")),
            PathBuf::from(r"\\server\share\dir")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\Volume{1234}\foo")),
            PathBuf::from(r"\\?\Volume{1234}\foo")
        );
    }

    #[test]
    fn file_uri_encodes_spaces_commas_percent_and_utf8() {
        assert_eq!(
            path_to_file_uri(Path::new("/home/boss/my repo,100%/中文/task-1")).as_deref(),
            Some("file:///home/boss/my%20repo%2C100%25/%E4%B8%AD%E6%96%87/task-1")
        );
        assert_eq!(path_to_file_uri(Path::new("relative/path")), None);
        assert_eq!(path_to_file_uri(Path::new("/bad\npath")), None);
    }

    #[test]
    fn linux_dbus_reveal_and_fallback_dir() {
        let uri = path_to_file_uri(Path::new("/tmp/xkeel/worktrees/p1/t1")).unwrap();
        let args = build_linux_dbus_reveal_args(&uri);
        assert_eq!(args[0], "--session");
        assert!(args.iter().any(|a| a == "--print-reply"));
        assert!(args
            .iter()
            .any(|a| a == "org.freedesktop.FileManager1.ShowItems"));
        assert!(args
            .iter()
            .any(|a| a == "array:string:file:///tmp/xkeel/worktrees/p1/t1"));

        assert_eq!(
            reveal_fallback_dir(Path::new("/var/log/xkeel/daemon.log")),
            Path::new("/var/log/xkeel")
        );
        assert_eq!(reveal_fallback_dir(Path::new("/")), Path::new("/"));
        assert_eq!(reveal_fallback_dir(Path::new("solo")), Path::new("solo"));
    }

    #[test]
    fn windows_reveal_and_open_url_never_use_shell() {
        assert_eq!(
            windows_explorer_path(Some(r"D:\Windows\")),
            PathBuf::from(r"D:\Windows\explorer.exe")
        );
        assert_eq!(
            windows_explorer_path(None),
            PathBuf::from(r"C:\Windows\explorer.exe")
        );
        assert_eq!(
            windows_reveal_raw_arg(Path::new(r"\\?\C:\Users\boss\repo")).unwrap(),
            OsString::from(r#"/select,"C:\Users\boss\repo""#)
        );
        assert_eq!(
            windows_reveal_raw_arg(Path::new(r"\\?\C:\Users\John Doe\my repo")).unwrap(),
            OsString::from(r#"/select,"C:\Users\John Doe\my repo""#)
        );
        assert_eq!(
            windows_reveal_raw_arg(Path::new(r"\\?\UNC\srv\share\dir name")).unwrap(),
            OsString::from(r#"/select,"\\srv\share\dir name""#)
        );
        for bad_path in [
            "",
            r#"C:\Users\boss\"evil"#,
            "C:\\Users\\boss\rcalc",
            "C:\\Users\\boss\ncalc",
            "C:\\Users\\boss\0calc",
            r"C:\Users\boss\repo\",
            r"C:\",
        ] {
            assert!(
                windows_reveal_raw_arg(Path::new(bad_path)).is_err(),
                "必须拒绝非法或尾反斜杠定位路径：{bad_path:?}"
            );
        }

        assert_eq!(
            windows_rundll32_path(Some(r"C:\Windows")),
            PathBuf::from(r"C:\Windows\System32\rundll32.exe")
        );
        let url_with_meta = "https://github.com/tokgolich/XKeel/releases/tag/v0.2.0?a=1&b=2";
        let args = windows_open_url_args(url_with_meta).unwrap();
        assert_eq!(args[0], "url.dll,FileProtocolHandler");
        assert_eq!(args[1], url_with_meta);
        assert!(!args.iter().any(|a| a.to_ascii_lowercase().contains("cmd")));

        for bad in [
            "javascript:alert(1)",
            "file:///C:/Windows/win.ini",
            "ms-msdt:/id",
            "https://example.com\r\n&calc",
            "https://example.com/a b",
            "https://",
        ] {
            assert!(validate_open_url(bad).is_err(), "必须拒绝非法链接：{bad}");
        }
        assert!(validate_open_url("http://127.0.0.1:3737/").is_ok());
    }

    #[test]
    fn ide_whitelist_candidates_cover_linux_and_windows_and_reject_unknown() {
        assert!(linux_ide_candidates("vscode").unwrap().contains(&"code"));
        assert!(linux_ide_candidates("cursor").unwrap().contains(&"cursor"));
        assert!(linux_ide_candidates("zed").unwrap().contains(&"zed"));
        assert!(!linux_ide_candidates("terminal").unwrap().is_empty());
        assert!(linux_ide_candidates("xcode").is_err());
        assert!(linux_ide_candidates("/bin/sh").is_err());

        let (vs_paths, vs_exes) = windows_ide_candidate_paths(
            "vscode",
            Some(r"C:\Users\boss\AppData\Local"),
            Some(r"C:\Program Files"),
            Some(r"C:\Program Files (x86)"),
            Some(r"C:\Windows"),
        )
        .unwrap();
        assert!(vs_paths.contains(&PathBuf::from(
            r"C:\Users\boss\AppData\Local\Programs\Microsoft VS Code\Code.exe"
        )));
        assert_eq!(vs_exes, &["Code.exe"]);
        assert!(
            vs_exes.iter().all(|e| e.ends_with(".exe")),
            "Windows IDE 不得调用 .cmd 防 Shell 注入"
        );

        let (cur_paths, cur_exes) = windows_ide_candidate_paths(
            "cursor",
            Some(r"C:\Users\boss\AppData\Local"),
            None,
            None,
            None,
        )
        .unwrap();
        assert!(!cur_paths.is_empty());
        assert_eq!(cur_exes, &["Cursor.exe"]);

        let (zed_paths, zed_exes) = windows_ide_candidate_paths(
            "zed",
            Some(r"C:\Users\boss\AppData\Local"),
            None,
            None,
            None,
        )
        .unwrap();
        assert!(!zed_paths.is_empty());
        assert!(zed_exes.contains(&"Zed.exe"));

        assert!(windows_ide_candidate_paths("xcode", None, None, None, None).is_err());
        assert!(windows_ide_candidate_paths("cmd.exe", None, None, None, None).is_err());
        assert!(open_in_ide("/bin/sh", Path::new("/tmp")).is_err());
    }
}
